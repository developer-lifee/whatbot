const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Supported API Keys array for automated rotation and failover
const GEMINI_KEYS = Array.from(new Set(
  Object.entries(process.env)
    .filter(([key, val]) => (key.startsWith('GEMINI_API_KEY') || key.startsWith('GOOGLE_API_KEY')) && val && val.trim().length > 10)
    .map(([_, val]) => val.trim())
));

let currentKeyIndex = 0;

function getActiveGeminiKey() {
  if (GEMINI_KEYS.length === 0) return null;
  return GEMINI_KEYS[currentKeyIndex % GEMINI_KEYS.length];
}

function rotateGeminiKey() {
  if (GEMINI_KEYS.length > 1) {
    currentKeyIndex = (currentKeyIndex + 1) % GEMINI_KEYS.length;
    const activeKey = getActiveGeminiKey() || "";
    console.log(`[RAG Gemini Failover] Rotando clave a índice ${currentKeyIndex}. Clave activa ahora termina en: ...${activeKey.slice(-6)}`);
  }
}

// In-memory vector store
let vectorStore = [];
let isInitialized = false;

const CACHE_FILE_PATH = path.join(__dirname, 'knowledge_embeddings_cache.json');

/**
 * Calculates cosine similarity between two float vectors.
 */
function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB || vecA.length !== vecB.length) return 0;
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    dotProduct += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

const EMBEDDING_MODELS = [
  "gemini-embedding-001"
];

/**
 * Generates an embedding vector using Google Gemini gemini-embedding-001.
 */
async function getEmbedding(text, retryCount = 0) {
  const cleanText = (text || '').trim();
  if (!cleanText) return null;

  if (retryCount >= GEMINI_KEYS.length) {
    console.warn('[RAG Embeddings] Se agotaron los reintentos con todas las claves de Gemini.');
    return null;
  }

  const apiKey = getActiveGeminiKey();
  if (!apiKey) {
    console.warn('[RAG Embeddings] No hay clave de Gemini disponible.');
    return null;
  }

  const modelName = EMBEDDING_MODELS[0];
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:embedContent?key=${apiKey}`;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: `models/${modelName}`,
        content: {
          parts: [{ text: cleanText }]
        }
      }),
      signal: controller.signal
    });

    clearTimeout(timeoutId);

    if (response.status === 429 || response.status === 403 || response.status === 404) {
      rotateGeminiKey();
      return await getEmbedding(text, retryCount + 1);
    }

    if (!response.ok) {
      const errText = await response.text();
      console.warn(`[RAG Embeddings] Error de API (${response.status}):`, errText);
      rotateGeminiKey();
      return await getEmbedding(text, retryCount + 1);
    }

    const data = await response.json();
    if (data.embedding && data.embedding.values) {
      return data.embedding.values;
    }
    return null;
  } catch (err) {
    rotateGeminiKey();
    return await getEmbedding(text, retryCount + 1);
  }
}

/**
 * Collects knowledge documents from support.json, knowledge_base.json, policies.json, and platforms.json.
 */
function loadSourceDocuments() {
  const chunks = [];

  // 1. support.json (Plataformas y sus problemas comunes detallados)
  const supportPath = path.join(__dirname, 'support.json');
  if (fs.existsSync(supportPath)) {
    try {
      const supportData = JSON.parse(fs.readFileSync(supportPath, 'utf8'));
      if (Array.isArray(supportData)) {
        supportData.forEach(platform => {
          const platName = platform.name || platform.id;
          if (Array.isArray(platform.issues)) {
            platform.issues.forEach(issue => {
              const issueTitle = issue.title || issue.id;
              const steps = (issue.steps || []).map(s => typeof s === 'string' ? s : s.text || '').join('\n');
              chunks.push({
                id: `support_${platform.id}_${issue.id}`,
                source: 'support.json',
                category: `Soporte: ${platName}`,
                title: `${platName} - ${issueTitle}`,
                content: `PLATAFORMA: ${platName}\nPROBLEMA: ${issueTitle}\nPASOS DE SOLUCIÓN:\n${steps}`
              });
            });
          }
        });
      }
    } catch (e) {
      console.warn('[RAG Loader] Error leyendo support.json:', e.message);
    }
  }

  // 2. knowledge_base.json
  const kbPath = path.join(__dirname, 'knowledge_base.json');
  if (fs.existsSync(kbPath)) {
    try {
      const kbData = JSON.parse(fs.readFileSync(kbPath, 'utf8'));
      if (kbData.streaming_general_rules) {
        for (const [key, val] of Object.entries(kbData.streaming_general_rules)) {
          chunks.push({
            id: `kb_rule_${key}`,
            source: 'knowledge_base.json',
            category: 'Reglas de Streaming',
            title: `Regla: ${key}`,
            content: typeof val === 'string' ? val : JSON.stringify(val)
          });
        }
      }
      if (kbData.platform_rules) {
        for (const [plat, rule] of Object.entries(kbData.platform_rules)) {
          chunks.push({
            id: `kb_platform_${plat}`,
            source: 'knowledge_base.json',
            category: 'Reglas por Plataforma',
            title: `Plataforma ${plat}`,
            content: `PLATAFORMA: ${plat}\nREGLAS:\n${typeof rule === 'string' ? rule : JSON.stringify(rule)}`
          });
        }
      }
      if (kbData.general_policies) {
        for (const [key, val] of Object.entries(kbData.general_policies)) {
          chunks.push({
            id: `kb_general_policy_${key}`,
            source: 'knowledge_base.json',
            category: 'Políticas Generales',
            title: `Política general: ${key}`,
            content: typeof val === 'string' ? val : JSON.stringify(val)
          });
        }
      }
      if (kbData.support_protocol) {
        const sp = kbData.support_protocol;
        const content = typeof sp === 'string' ? sp : Object.entries(sp).map(([k, v]) => `${k}: ${v}`).join('\n');
        chunks.push({
          id: 'kb_support_protocol',
          source: 'knowledge_base.json',
          category: 'Protocolo de Soporte',
          title: 'Protocolo de atención en fallas y credenciales',
          content
        });
      }
    } catch (e) {
      console.warn('[RAG Loader] Error leyendo knowledge_base.json:', e.message);
    }
  }

  // 3. policies.json
  const policiesPath = path.join(__dirname, 'policies.json');
  if (fs.existsSync(policiesPath)) {
    try {
      const polData = JSON.parse(fs.readFileSync(policiesPath, 'utf8'));
      if (polData.terminos_y_condiciones) {
        for (const [key, val] of Object.entries(polData.terminos_y_condiciones)) {
          const content = Array.isArray(val) ? val.join('\n') : (typeof val === 'string' ? val : JSON.stringify(val));
          chunks.push({
            id: `policy_${key}`,
            source: 'policies.json',
            category: 'Términos y Políticas',
            title: `Política: ${key}`,
            content: `POLÍTICA (${key}):\n${content}`
          });
        }
      }
      if (Array.isArray(polData.terms_and_conditions)) {
        polData.terms_and_conditions.forEach((item, idx) => {
          const paragraphs = Array.isArray(item.paragraphs) ? item.paragraphs.join('\n') : '';
          chunks.push({
            id: `policy_tc_${idx}`,
            source: 'policies.json',
            category: 'Términos y Condiciones',
            title: item.title || `Términos ${idx + 1}`,
            content: `${item.title || ''}\n${paragraphs}`.trim()
          });
        });
      }
      if (Array.isArray(polData.refund_policy)) {
        polData.refund_policy.forEach((item, idx) => {
          const paragraphs = Array.isArray(item.paragraphs) ? item.paragraphs.join('\n') : '';
          chunks.push({
            id: `policy_refund_${idx}`,
            source: 'policies.json',
            category: 'Política de Reembolsos',
            title: item.title || `Reembolso ${idx + 1}`,
            content: `${item.title || ''}\n${paragraphs}`.trim()
          });
        });
      }
    } catch (e) {
      console.warn('[RAG Loader] Error leyendo policies.json:', e.message);
    }
  }

  // 4. Guías maestras de negocio críticas
  chunks.push({
    id: 'master_netflix_household',
    source: 'system',
    category: 'Soporte Crítico',
    title: 'Netflix: Pantalla de Hogar / Ver temporalmente / Código de Viaje',
    content: `GUÍA NETFLIX HOGAR EN TELEVISORES:
1. Si en el TV sale el aviso "¿Entendimos mal? Si estás de viaje o fuera de casa, puedes obtener un código para ver Netflix temporalmente en este dispositivo", NO significa que la sesión se cerró ni que la clave esté mal.
2. El usuario debe seleccionar "Ver temporalmente" (o "Actualizar Hogar") con el control de su TV.
3. En la siguiente pantalla debe seleccionar "Enviar correo" o "Enviar código".
4. En cuanto le dé enviar, el usuario escribe la palabra "código" o entra a https://sheerit.co/actualizar y el sistema le entrega su código de 4 dígitos en segundos.`
  });

  chunks.push({
    id: 'master_profiles_creation',
    source: 'system',
    category: 'Soporte Crítico',
    title: 'Creación y Asignación de Perfiles',
    content: `GUÍA DE PERFILES:
1. Si en pantalla aparece un perfil llamado "DISPONIBLE" o "LIBRE", el cliente puede entrar a ese y renombrarlo con su nombre exacto registrado.
2. Si no aparece "DISPONIBLE" o "LIBRE" y no ve su nombre, debe presionar "Añadir perfil" (o "+") y crearlo con su nombre exacto registrado. Está estrictamente PROHIBIDO tomar o modificar perfiles de otros clientes activos.
3. Si la cuenta ya alcanzó el límite máximo de perfiles y no deja crear uno nuevo, NO prometer cambio de cuenta nueva: pedirle una foto de la pantalla de perfiles para identificar qué perfil de un ex-cliente ya inactivo puede editar y renombrar con su nombre.`
  });

  chunks.push({
    id: 'master_warranty_guarantee',
    source: 'system',
    category: 'Garantía y Políticas',
    title: 'Garantía por Caída Prematura de Servicios',
    content: `POLÍTICA DE GARANTÍA SHEERIT:
1. Si un servicio se cae o muestra publicidad (ej: YouTube Premium, Canva, etc.) y la suscripción está dentro de su fecha de vencimiento contratada, el cliente tiene garantía 100% activa.
2. Queda ESTRICTAMENTE PROHIBIDO cobrar dinero, pedir renovaciones o solicitar pagos si la cuenta aún está vigente. La reactivación o invitación de reemplazo es $0 COP (gratis).`
  });

  chunks.push({
    id: 'master_payment_methods',
    source: 'system',
    category: 'Pagos',
    title: 'Medios de Pago Oficiales (Colombia e Internacional / Tarjetas)',
    content: `MEDIOS DE PAGO OFICIALES DE SHEERIT STORE:
1. Colombia (sin recargo):
   - Llave Bre-V: 0087387259 (Nequi, Daviplata, Bancolombia, dale!, Lulo, apps bancarias con Bre-V). Entrega y validación automática inmediata ⚡.
   - Transferencias Nequi / Bancolombia por QR.
2. Pagos Online y desde el Extranjero (México, EE. UU., España, Chile, Perú, etc.) o con Tarjeta Crédito/Débito / PSE:
   - Pasarela Web Oficial Bold: disponible directamente en https://sheerit.co/software (botón "Pagar en Línea (Tarjeta / PSE)" para planes del Bot WhatsApp IA) y en https://sheerit.co/ (para streaming e IA).
   - Acepta Visa/Mastercard internacionales convirtiendo automáticamente desde moneda extranjera (MXN, USD, EUR, etc.) a COP con entrega automática ⚡.
   - NUNCA ofrezcas Nequi, Daviplata ni Llave Bre-V a clientes fuera de Colombia cuando ya indicaron otro país, ni inventes transferencias SWIFT.`
  });

  chunks.push({
    id: 'master_claude_plans',
    source: 'system',
    category: 'Plataformas e IA',
    title: 'Planes Compartidos de Claude Pro y Claude Max en claude.ai (Diferencia frente a Claude Personal)',
    content: `MODALIDAD, ACCESO Y CARACTERÍSTICAS DE CLAUDE PRO & CLAUDE MAX (CUENTAS COMPARTIDAS EN CLAUDE.AI):
1. Modalidad de cuenta: Los planes Claude Pro Estándar, Claude Pro x2 / 4x-6x, Claude Max y Claude Max x5 son CUENTAS COMPARTIDAS en la plataforma oficial claude.ai (con app móvil oficial y extensión oficial de Chrome). En cambio, el plan "Claude Personal (Espacio Privado)" NO es compartido: es un espacio 100% privado e individual en https://sheerit.co/claude. Consulta siempre los precios vigentes en el catálogo dinámico del sistema.
2. Capacidad y Distribución de uso en cuentas compartidas (claude.ai):
   - Claude Pro Estándar: Cuenta compartida estándar para uso moderado (15% a 25% de uso).
   - Claude Pro x2 (grupo reducido): Cuenta compartida con grupo reducido para mayor rendimiento (40% a 60% de uso).
   - Claude Max: Cuenta compartida de alto rendimiento con grupo reducido y acceso prioritario a modelos avanzados.
   - Claude Max x5: Cuenta compartida con grupo muy reducido para trabajo pesado / intensivo con amplia disponibilidad de uso continuo.
3. Inicio de sesión y código de 6 dígitos (solo cuentas compartidas de claude.ai): Anthropic envía un enlace de acceso al correo; si la app o pantalla del cliente pide un código de 6 dígitos, al abrir el enlace que envía el bot en el navegador se muestra el código temporal (o inicia sesión directamente).
4. Respuesta ante preguntas sobre si es compartida o individual: Aclarar siempre que Pro/Pro x2/Max/Max x5 son cuentas compartidas en claude.ai con grupos controlados, y que si busca total privacidad e historial propio ofrecemos "Claude Personal (Espacio Privado)" en https://sheerit.co/claude.`
  });

  chunks.push({
    id: 'master_claude_personal_workspace',
    source: 'system',
    category: 'Plataformas e IA',
    title: 'Claude Personal (Espacio Privado en sheerit.co/claude): Capacidades Reales, Conectar PC, Web, CLI y Soporte',
    content: `GUÍA REAL Y TÉCNICA DE CLAUDE PERSONAL (ESPACIO PRIVADO — https://sheerit.co/claude):
1. PROHIBIDO DECIR QUE ES "SOLO CHAT Y TEXTO": Queda estrictamente prohibido responder a un cliente que Claude Personal es "solo API de chat y texto" o que "no puede controlar archivos/navegador". Eso es FALSO.
2. QUÉ SÍ INCLUYE REALMENTE (FUNCIONES ACTIVAS EN CÓDIGO):
   - Espacio 100% privado e individual en https://sheerit.co/claude con usuario y contraseña propios (nadie ve tus conversaciones, carpetas ni archivos).
   - Modelos oficiales de Anthropic: Claude Sonnet 5.5, Claude Haiku 5.5, Claude Opus 5.5 y Claude Fable 5.2 (con razonamiento extendido adaptativo, visión de imágenes, lectura de PDFs/documentos y Artifacts HTML/SVG/código en vivo).
   - Navegación e internet en tiempo real (INCLUSO DESDE EL CELULAR sin PC): Tiene búsqueda web (web_search) y lectura de páginas/URLs públicas (web_fetch) integradas directamente en el chat.
   - Botón "Conectar PC" (Windows, Mac y Linux — configuración de 1 solo comando): Una vez vinculada la computadora ("Mi PC" en verde), Claude tiene herramientas reales sobre el equipo del cliente:
     * Archivos y código local: listar carpetas, leer, crear y editar archivos (pc_list_files, pc_read_file, pc_write_file, pc_edit_file).
     * Terminal local: ejecutar comandos directamente en el PC (pc_run_command).
     * Control de pantalla y navegador en el PC: ver capturas de pantalla (pc_screenshot), mover/hacer clic/doble clic/scroll con el mouse (pc_mouse) y escribir o usar atajos de teclado (pc_keyboard) para interactuar con el navegador y cualquier aplicación abierta en el PC.
   - Claude Code CLI oficial: Incluye llave personal (sk-sheerit-...) para conectar Claude Code en la terminal o editor del usuario usando el mismo saldo del plan.
   - Organización y extensiones: Carpetas con instrucciones por proyecto, Skills reutilizables y conexión a servidores MCP remotos por HTTPS.
   - Saldo y planes: ¡PROMOCIÓN VIGENTE! Plan mensual $60.000 COP recibiendo EL DOBLE: $120.000 COP en créditos reales (~$28.58 USD), hasta 2.000 mensajes/día, ventanas suaves de 5 horas ($3 USD, con continuidad en Haiku 5.5) y 7 días ($7.50 USD) para administrar el saldo todo el mes, además de botón "Deslimitar consumo (Modo Libre)" si el usuario prefiere gastar sin pausas. También hay prueba de 48 horas con usuario propio por $4.000 COP (ideal para probar y luego pasarse al plan de $60.000 recibiendo los $120.000 COP en créditos).
3. LIMITACIÓN REAL (SER SIEMPRE HONESTO Y TRANSPARENTE):
   - Claude Personal funciona desde https://sheerit.co/claude (navegador web de PC o celular) y Claude Code CLI; NO incluye acceso a la app móvil oficial de claude.ai ni a la extensión oficial de Chrome de claude.ai.
   - Para que Claude controle el navegador o modifique archivos locales de la computadora, el cliente debe tener su PC encendida y conectada con el botón "Conectar PC" (con el permiso de control de pantalla activado). Desde el celular sin PC encendido sí puede buscar en internet y leer URLs públicas, pero no entrar a paneles privados con sesión iniciada en su PC.
4. SOPORTE ANTE QUEJAS DE "NO PUEDE ENTRAR AL NAVEGADOR / SOLO TOMA CAPTURAS / NO HACE CLIC":
   - Primero pregunta si ya vinculó su PC con el botón "Conectar PC" en la barra superior de sheerit.co/claude y tiene el control de pantalla activado.
   - Si el cliente usa Windows y reporta que solo tomaba capturas o fallaba al hacer clic, indícale que ya se actualizó el puente de Windows (v1.1.1): solo debe abrir "Conectar PC" en sheerit.co/claude y pegar de nuevo el comando en PowerShell una sola vez para actualizarlo y que los clics funcionen perfecto.
   - Si el cliente confirma que específicamente necesita la app oficial de claude.ai o su extensión oficial de Chrome sin usar su PC, entonces sí ofrecerle con amabilidad usar su saldo a favor para cambiarse a una cuenta compartida de Claude Pro / Pro x2 / Max.`
  });

  chunks.push({
    id: 'master_individual_slots_policy',
    source: 'system',
    category: 'Plataformas y Modalidades',
    title: 'Modalidad de Cupo Individual en Cuentas Familiares (Apple One, Gemini, YouTube, Spotify)',
    content: `POLÍTICA DE CUPOS INDIVIDUALES EN GRUPOS FAMILIARES:
1. En todos los servicios que se activan mediante invitación familiar a correo propio o Apple ID (Apple One, Gemini Correo Propio, YouTube Premium, Spotify Personal, Microsoft 365, etc.), el cliente adquiere ÚNICAMENTE UN CUPO INDIVIDUAL PARA 1 SOLA PERSONA al precio vigente del catálogo.
2. Sheerit Store administra el grupo familiar y agrega al cliente como miembro invitado individual.
3. El cliente NO es el administrador del grupo familiar y NO puede agregar a sus familiares, ni invitar a 6 personas, ni compartir el plan con otros por ese mismo valor.
4. Si el cliente pregunta si puede compartirlo con su grupo familiar o meter a sus familiares sin costo adicional, la respuesta debe ser:
   "No, el valor del catálogo corresponde a 1 cupo individual para tu cuenta personal. Te unimos a nuestro grupo mediante invitación para que disfrutes de todos los beneficios con total privacidad e independencia en tu propio correo/Apple ID, pero no incluye cupos adicionales para compartir con familiares. Si algún familiar también desea el servicio, debe adquirir su propio cupo individual."`
  });

  chunks.push({
    id: 'master_youtube_sales_suspended',
    source: 'system',
    category: 'Plataformas y Disponibilidad',
    title: 'YouTube Premium: Ventas Nuevas Suspendidas (Solo Garantías y Renovaciones)',
    content: `POLÍTICA ACTUAL DE YOUTUBE PREMIUM:
1. Actualmente las ventas nuevas de YouTube Premium están SUSPENDIDAS indefinidamente (no hay stock para clientes nuevos).
2. Queda prohibido cotizar, prometer o enviar medios de pago para compras nuevas de YouTube Premium.
3. Únicamente se brinda soporte técnico, garantías (reposición gratis si está vigente) y renovaciones a clientes antiguos que ya tengan YouTube Premium activo.`
  });

  chunks.push({
    id: 'master_whatsapp_business_bot_saas',
    source: 'system',
    category: 'Software y Bots IA',
    title: 'Bot WhatsApp IA para Negocios y Tiendas (sheerit.co/software): Planes, API/QR, CRM y Pago Internacional',
    content: `BOT WHATSAPP IA PARA NEGOCIOS Y TIENDAS (https://sheerit.co/software):
1. REGLA PRIORITARIA: Ante preguntas generales como "¿cómo funciona el bot?", "¿quién amarra la API?", "CRM", "riesgo de baneo" o ventas/tiendas, presenta SIEMPRE este Bot para Negocios (NO ofrezcas el Bot Personal de $10.000/$20.000 salvo que pidan solo recordatorios personales).
2. PLANES MENSUALES FIJOS (sin costos ocultos de Meta por conversación):
   - Negocio Esencial ($60.000 COP/mes): 500 mensajes IA/mes, detección de anuncios Clic a WhatsApp, Modo Semiautomático y Módulo Automejorable con IA.
   - Pro Tiendas & Audios ($90.000 COP/mes - Más elegido): 1.200 mensajes IA/mes, Flujos Audio+Imagen (envía notas de voz humanas sin "Reenviado" + fotos de catálogo), transcripción de notas de voz de clientes y 1 módulo avanzado GRATIS a elección (Pagos OCR IA, Cobros Automáticos, Ticketera, CRM/Sheets, Contabilidad o RPA 2FA).
   - Scale & Multiagente ($140.000 COP/mes): 3.000 mensajes IA/mes, panel multiagente y 3 módulos avanzados GRATIS a elección.
   - Prueba gratis de 20 mensajes IA disponible en https://sheerit.co/software.
3. FAQ TÉCNICA (API, AMARRE DE NÚMERO, BANEO, CRM):
   - Conexión por QR o código de 8 dígitos sobre tu propio WhatsApp Web real. El número NUNCA queda amarrado a Meta Business API ni a ningún CRM: si cancelas, cierras sesión y sigues usando tu WhatsApp normal.
   - Riesgo de baneo bajo porque responde conversaciones reales entrantes sin hacer spam masivo; además incluye soporte técnico y migración sin perder datos.
   - Conectable a Google Sheets, Excel, catálogo web y CRM.
4. COMPRA EN LÍNEA (COLOMBIA E INTERNACIONAL):
   - En https://sheerit.co/software el cliente puede armar su plan y pagar directo con "Pagar en Línea (Tarjeta / PSE)" vía Bold (acepta tarjetas internacionales Visa/Mastercard de México y otros países) o activar con Llave Bre-V 0087387259 en Colombia.`
  });

  return chunks;
}

/**
 * Calculates hash of all source knowledge files and built-in system guides to detect changes.
 */
function getKnowledgeSourceHash() {
  const docsPayload = JSON.stringify(loadSourceDocuments());
  const platformsPath = path.join(__dirname, 'platforms.json');
  const platformsRaw = fs.existsSync(platformsPath) ? fs.readFileSync(platformsPath, 'utf8') : '';
  return crypto.createHash('md5').update(docsPayload + platformsRaw).digest('hex');
}

/**
 * Initializes or loads the vector knowledge base in memory.
 */
async function initKnowledgeVectors(forceRefresh = false) {
  console.log('[RAG Service] Inicializando base de conocimiento vectorial...');
  const currentHash = getKnowledgeSourceHash();

  if (!forceRefresh && fs.existsSync(CACHE_FILE_PATH)) {
    try {
      const cached = JSON.parse(fs.readFileSync(CACHE_FILE_PATH, 'utf8'));
      if (cached && cached.hash === currentHash && Array.isArray(cached.vectors) && cached.vectors.length > 0) {
        vectorStore = cached.vectors;
        isInitialized = true;
        console.log(`[RAG Service] ✅ Base de conocimiento cargada desde caché (${vectorStore.length} vectores listos en memoria).`);
        return;
      }
    } catch (e) {
      console.warn('[RAG Service] Caché inválido o corrupto, regenerando vectores...');
    }
  }

  const docs = loadSourceDocuments();
  console.log(`[RAG Service] Generando embeddings para ${docs.length} fragmentos de conocimiento con Gemini gemini-embedding-001...`);

  const vectors = [];
  for (const doc of docs) {
    const textToEmbed = `${doc.title}\n${doc.content}`;
    const embedding = await getEmbedding(textToEmbed);
    if (embedding) {
      vectors.push({
        id: doc.id,
        source: doc.source,
        category: doc.category,
        title: doc.title,
        content: doc.content,
        embedding: embedding
      });
    }
  }

  vectorStore = vectors;
  isInitialized = true;

  try {
    fs.writeFileSync(CACHE_FILE_PATH, JSON.stringify({ hash: currentHash, updatedAt: new Date().toISOString(), vectors }, null, 2), 'utf8');
    console.log(`[RAG Service] ✅ ${vectors.length} vectores indexados y guardados en caché local con éxito.`);
  } catch (err) {
    console.error('[RAG Service] Error guardando caché de vectores:', err.message);
  }
}

/**
 * Searches the knowledge base for the most relevant documents for a user query.
 * @param {string} query The user query or message.
 * @param {number} topK Maximum number of results to return.
 * @param {number} minScore Minimum similarity score threshold (0.0 to 1.0).
 * @returns {Promise<Array<{id: string, title: string, category: string, content: string, score: number}>>}
 */
async function searchKnowledge(query, topK = 3, minScore = 0.45) {
  if (!isInitialized || vectorStore.length === 0) {
    await initKnowledgeVectors();
  }

  const cleanQuery = (query || '').trim();
  if (!cleanQuery) return [];

  const queryVec = await getEmbedding(cleanQuery);
  if (!queryVec) return [];

  const scored = vectorStore.map(doc => {
    const score = cosineSimilarity(queryVec, doc.embedding);
    return {
      id: doc.id,
      title: doc.title,
      category: doc.category,
      content: doc.content,
      score: Math.round(score * 100) / 100
    };
  });

  scored.sort((a, b) => b.score - a.score);

  return scored.filter(item => item.score >= minScore).slice(0, topK);
}

/**
 * Formats RAG search results into a clean string to be injected into system prompts.
 */
function formatRagContext(searchResults) {
  if (!searchResults || searchResults.length === 0) return '';
  let text = '📚 CONOCIMIENTO Y POLÍTICAS RELEVANTES RECUPERADAS (RAG):\n';
  searchResults.forEach((r, idx) => {
    text += `\n[DOCUMENTO ${idx + 1}: ${r.title} (Relevancia: ${Math.round(r.score * 100)}%)]\n${r.content}\n`;
  });
  return text;
}

module.exports = {
  initKnowledgeVectors,
  searchKnowledge,
  getEmbedding,
  cosineSimilarity,
  formatRagContext
};
