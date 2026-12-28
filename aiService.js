const { getJsDateFromExcel, getTodayInBogota, getPlatformKnowledge, getWisdomKnowledge, getSupportKnowledge } = require('./apiService');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const util = require('util');
const execFileAsync = util.promisify(execFile);

let agyAudioInFlight = 0;
let agyPdfInFlight = 0;

let cachedSystemPrompt = null;
let lastPromptFetchTime = 0;
const PROMPT_CACHE_TTL = 30000; // 30 seconds

function clearCachedSystemPrompt() {
  cachedSystemPrompt = null;
  lastPromptFetchTime = 0;
}

async function getSystemPromptTemplate() {
  const now = Date.now();
  if (cachedSystemPrompt && (now - lastPromptFetchTime < PROMPT_CACHE_TTL)) {
    return cachedSystemPrompt;
  }

  try {
    const templatePath = path.join(__dirname, 'prompts', 'fallback_template.txt');
    if (fs.existsSync(templatePath)) {
      const promptContent = fs.readFileSync(templatePath, 'utf8');
      cachedSystemPrompt = promptContent;
      lastPromptFetchTime = now;
      return cachedSystemPrompt;
    }
  } catch (e) {
    console.warn("No se pudo cargar la plantilla de archivo local, intentando BD...");
  }

  try {
    const { pool } = require('./database');
    const [rows] = await pool.query('SELECT cfg_value FROM system_configs WHERE cfg_key = "fallback_template"');
    if (rows && rows.length > 0) {
      cachedSystemPrompt = rows[0].cfg_value;
      lastPromptFetchTime = now;
      return cachedSystemPrompt;
    }
  } catch (err) {
    console.warn("[aiService] Error al leer prompt de la base de datos:", err.message);
  }

  return "Responde de forma amable a: {{MESSAGE_CONTENT}}";
}

// Supported API Keys array for automated rotation and failover (detecta dinámicamente cualquier GEMINI_API_KEY* o GOOGLE_API_KEY*)
let activeGeminiKeys = Array.from(new Set(
  Object.entries(process.env)
    .filter(([key, val]) => (key.startsWith('GEMINI_API_KEY') || key.startsWith('GOOGLE_API_KEY')) && val && val.trim().length > 10)
    .map(([_, val]) => val.trim())
));

let currentKeyIndex = 0;

function getActiveGeminiKey() {
  if (activeGeminiKeys.length === 0) return null;
  return activeGeminiKeys[currentKeyIndex % activeGeminiKeys.length];
}

function rotateGeminiKey() {
  if (activeGeminiKeys.length > 1) {
    currentKeyIndex = (currentKeyIndex + 1) % activeGeminiKeys.length;
    const activeKey = getActiveGeminiKey() || "";
    console.log(`[Gemini Failover] Rotando clave a índice ${currentKeyIndex}. Clave activa ahora termina en: ...${activeKey.slice(-6)}`);
  }
}

function disableGeminiKey(keyToDisable) {
  if (activeGeminiKeys.length > 1) {
    activeGeminiKeys = activeGeminiKeys.filter(k => k !== keyToDisable);
    currentKeyIndex = currentKeyIndex % activeGeminiKeys.length;
    console.warn(`[Gemini Failover] 🚫 Clave permanentemente inhabilitada (...${keyToDisable.slice(-6)}). Claves activas restantes: ${activeGeminiKeys.length}`);
  }
}

const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY;
const DEEPSEEK_API_BASE = process.env.DEEPSEEK_API_BASE || "https://api.deepseek.com";

/**
 * Convierte el JSON de sabiduría en un texto legible para el prompt de la IA.
 */
function summarizeWisdom(wisdom, dynamicSchedule = null) {
  if (!wisdom) return "";
  let summary = "";

  if (wisdom.company_info) {
    summary += `EMPRESA: ${wisdom.company_info.name}\nMISIÓN: ${wisdom.company_info.mission}\n`;
    if (wisdom.company_info.owner) {
      summary += `TITULAR / DUEÑO: ${wisdom.company_info.owner}\n`;
    }
    summary += "\n";
  }

  if (dynamicSchedule && dynamicSchedule.fullScheduleSummary) {
    summary += "HORARIOS DE ATENCIÓN HUMANA (DINÁMICOS - TURNOS EN VIVO):\n";
    summary += `- Horario Oficial: ${dynamicSchedule.fullScheduleSummary}\n`;
    summary += `- Horario de Hoy: ${dynamicSchedule.todaySchedule}\n`;
    summary += `- Asesores del equipo esta semana: ${dynamicSchedule.activeAdvisorsText || 'Equipo de Asesores'}\n`;
    summary += `- Asesores programados para hoy: ${dynamicSchedule.todayAdvisorsText || 'Equipo de Asesores'}\n\n`;
  }

  if (wisdom.platform_rules) {
    summary += "REGLAS ESPECÍFICAS DE PLATAFORMAS:\n";
    for (const [plat, rule] of Object.entries(wisdom.platform_rules)) {
      summary += `- ${plat}: ${rule}\n`;
    }
    summary += "\n";
  }

  if (wisdom.general_policies) {
    summary += "POLÍTICAS GENERALES:\n";
    for (const [key, val] of Object.entries(wisdom.general_policies)) {
      summary += `- ${key.toUpperCase()}: ${val}\n`;
    }
    summary += "\n";
  }

  if (wisdom.support_protocol) {
    summary += `PROTOCOLO DE SOPORTE: ${wisdom.support_protocol.first_step} (${wisdom.support_protocol.rationale})\n`;
  }

  return summary;
}

/**
 * Determina si una cuenta es de tipo "Familiar" o "Extra" según su nombre.
 * Estas cuentas NUNCA deben mostrar el correo/clave principal del administrador.
 */
function isFamilyPlan(streamingName) {
  if (!streamingName) return false;
  const name = streamingName.toLowerCase();
  const familyKeywords = [
    'youtube', 'microsoft', 'office', 'appleone', 'spotify',
    'apple one', 'extra', 'familiar', 'personal (tu correo)',
    'correo propio', 'tu correo', 'canje', 'invitacion', 'invitación'
  ];

  const isMatched = familyKeywords.some(kw => name.includes(kw));

  // Si contiene "owner", "dueño" o "proporcionado", NO es un plan tipo invitación para el cliente final, sino administrativo/proporcionado
  if (name.includes('owner') || name.includes('dueño') || name.includes('proporcionado')) {
    return false;
  }

  return isMatched;
}

function extractIptvAccessUrl(acc, streamingName = '') {
  const plat = String(streamingName || acc?.Streaming || acc?.streaming || acc?.name || '').toUpperCase();
  if (!plat.includes('IPTV')) return '';
  const rawCustomerMail = String(acc?.["customer mail"] || acc?.["Customer Mail"] || acc?.customerMail || acc?.customer_mail || '').trim();
  if (!rawCustomerMail) return '';
  if (/^https?:\/\//i.test(rawCustomerMail) || (rawCustomerMail.includes('.') && !rawCustomerMail.includes('@'))) {
    return rawCustomerMail;
  }
  return '';
}

/**
 * Obtiene los datos de acceso formateados para una cuenta, aplicando reglas de privacidad.
 * @param {object} acc - El objeto de la cuenta del Excel.
 * @returns {object} { streamingName, isFamily, isIptv, correo, clave, customerMail, accessUrl }
 */
function getMaskedAccessData(acc) {
  const streamingName = (acc.Streaming || acc.streaming || acc.name || "Servicio").toUpperCase();
  const isFamily = isFamilyPlan(streamingName);
  const isIptv = streamingName.includes('IPTV');

  const correoOriginal = acc.correo || acc.Correo || acc["E-mail"] || "N/A";
  let clave = acc["contraseña"] || acc["Clave"] || acc["clave"] || acc["password"] || acc["Password"] || "N/A";
  const rawCustomerMail = (acc["customer mail"] || acc["Customer Mail"] || acc.customerMail || acc.customer_mail || "").trim();
  const isValidCustomer = rawCustomerMail.includes('@') && rawCustomerMail.includes('.') && !rawCustomerMail.toLowerCase().includes('sheerit') && !rawCustomerMail.toLowerCase().includes('dediagama') && !/^[.\-_/\\*]+$/.test(rawCustomerMail);
  const customerMail = isValidCustomer ? rawCustomerMail : "";
  const accessUrl = acc.accessUrl || extractIptvAccessUrl(acc, streamingName);

  let displayCorreo = correoOriginal;
  let displayClave = clave;

  if (isFamily) {
    displayClave = "(Acceso por invitación/perfil propio)";
    if (customerMail) {
      displayCorreo = customerMail;
    } else {
      // Si es familiar pero no tiene customer mail, probablemente sea una invitación pendiente
      displayCorreo = "(Tu correo personal)";
    }
  }

  return {
    streamingName,
    isFamily,
    isIptv,
    correo: displayCorreo,
    clave: displayClave,
    customerMail: customerMail,
    accessUrl
  };
}

const MODELS = [
  "gemini-4-helium",           // Modelo principal familia Gemini 4 (reemplaza a hydrogen al mismo precio)
  "gemini-flash-lite-latest",  // Respaldo inmediato de alta disponibilidad (verificado 200 OK)
  "gemini-3.8-flash",          // Respaldo Flash 3.8
  "gemini-3.7-flash",          // Respaldo Flash 3.7
  "gemini-flash-latest"        // Alias dinámico oficial Flash
];

// Estados de Circuit Breaker y Auto-Recovery para DeepSeek
let isDeepSeekDisabled = false;
let deepSeekDisableUntil = 0;

/**
 * Extrae y valida partes image_url para APIs compatibles con OpenAI/DeepSeek Vision.
 * Rechaza explícitamente medios no visuales (audio/*, application/pdf, video/*).
 */
function extractImageUrlsForOpenAICompat(mediaData) {
  const result = { imageParts: [], hasUnsupportedMedia: false, unsupportedMime: null };
  if (!mediaData) return result;

  const mediaArray = Array.isArray(mediaData) ? mediaData : [mediaData];
  for (const m of mediaArray) {
    if (!m) continue;
    const directUrl = (typeof m.url === 'string' && m.url.trim())
      ? m.url.trim()
      : (typeof m.imageUrl === 'string' && m.imageUrl.trim() ? m.imageUrl.trim() : '');
    if (directUrl && (/^https?:\/\//i.test(directUrl) || /^data:image\//i.test(directUrl))) {
      result.imageParts.push({
        type: "image_url",
        image_url: { url: directUrl }
      });
      continue;
    }

    if (m.data && m.mimeType) {
      const cleanMime = String(m.mimeType).split(';')[0].trim().toLowerCase();
      if (!cleanMime.startsWith('image/')) {
        result.hasUnsupportedMedia = true;
        result.unsupportedMime = cleanMime;
        continue;
      }
      const cleanData = String(m.data).replace(/^data:[^;]+;base64,/i, '').trim();
      if (cleanData) {
        result.imageParts.push({
          type: "image_url",
          image_url: {
            url: `data:${cleanMime};base64,${cleanData}`
          }
        });
      }
    }
  }
  return result;
}

/**
 * Fallback a OpenAI si Gemini y DeepSeek fallan por completo.
 */
async function callOpenAIFallback(prompt, systemInstruction, isJson, mediaData) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("No OpenAI API Key available for fallback");

  const { imageParts, hasUnsupportedMedia, unsupportedMime } = extractImageUrlsForOpenAICompat(mediaData);
  if (hasUnsupportedMedia) {
    throw new Error(`OpenAI Vision fallback solo soporta imágenes, no ${unsupportedMime}`);
  }

  const messages = [
    { role: "system", content: systemInstruction }
  ];

  const userContent = imageParts.length > 0
    ? [{ type: "text", text: prompt }, ...imageParts]
    : prompt;
  messages.push({ role: "user", content: userContent });

  const payload = {
    model: "gpt-4o-mini",
    messages: messages
  };
  if (isJson) {
    payload.response_format = { type: "json_object" };
  }

  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(25000)
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`OpenAI Fallback Error: ${response.status} - ${errText}`);
  }

  const data = await response.json();
  return data.choices?.[0]?.message?.content || "";
}

/**
 * Fallback a DeepSeek (deepseek-flash con image_url para imágenes; deepseek-chat para texto) si Gemini falla.
 */
async function callDeepSeekFallback(prompt, systemInstruction, isJson, mediaData) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("No DeepSeek API Key available for fallback");

  if (isDeepSeekDisabled && Date.now() < deepSeekDisableUntil) {
    throw new Error("DeepSeek Circuit Breaker activo temporalmente (saldo insuficiente / 402)");
  }

  const { imageParts, hasUnsupportedMedia, unsupportedMime } = extractImageUrlsForOpenAICompat(mediaData);
  if (hasUnsupportedMedia) {
    throw new Error(`DeepSeek Vision (deepseek-flash) solo soporta imágenes (image_url), no ${unsupportedMime}`);
  }

  const isMultimodal = imageParts.length > 0;
  const userContent = isMultimodal
    ? [{ type: "text", text: prompt }, ...imageParts]
    : prompt;

  let finalSystemInstruction = String(systemInstruction || "");
  if (isJson && !finalSystemInstruction.toLowerCase().includes("json") && !String(prompt || "").toLowerCase().includes("json")) {
    finalSystemInstruction += "\nResponde estrictamente en formato JSON válido.";
  }

  const messages = [
    { role: "system", content: finalSystemInstruction },
    { role: "user", content: userContent }
  ];

  const model = isMultimodal
    ? (process.env.DEEPSEEK_VISION_MODEL || "deepseek-flash")
    : (process.env.DEEPSEEK_MODEL || "deepseek-chat");

  const payload = {
    model,
    messages,
    temperature: 0.1
  };
  if (isJson) {
    payload.response_format = { type: "json_object" };
  }

  const API_URL = `${DEEPSEEK_API_BASE.replace(/\/$/, '')}/chat/completions`;
  const response = await fetch(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000)
  });

  if (!response.ok) {
    const errText = await response.text();
    if (response.status === 402 || errText.includes("Insufficient Balance")) {
      isDeepSeekDisabled = true;
      deepSeekDisableUntil = Date.now() + 10 * 60 * 1000;
      console.warn("🚫 [DeepSeek Vision Circuit] Saldo insuficiente (402). Activando failover temporal 10m.");
      const nowMs = Date.now();
      if (!global.__lastDeepSeek402AlertAt || (nowMs - global.__lastDeepSeek402AlertAt) > 4 * 60 * 60 * 1000) {
        global.__lastDeepSeek402AlertAt = nowMs;
        if (global.client && typeof global.client.sendMessage === 'function') {
          const alertMsg = `🚨 *ALERTA DE SALDO DEEPSEEK (402)*\n\nLa cuenta de DeepSeek se quedó sin saldo (*Insufficient Balance*). El bot activó el failover temporal a Gemini, pero si Gemini llega a cuota (429) las respuestas pueden fallar.\n\n💳 Por favor recarga saldo en https://platform.deepseek.com (el bot retomará DeepSeek automáticamente).`;
          global.client.sendMessage('120363427163636523@g.us', alertMsg, { sendSeen: false }).catch(() => {});
        }
      }
    }
    throw new Error(`DeepSeek Fallback Error: ${response.status} - ${errText}`);
  }

  isDeepSeekDisabled = false;
  const data = await response.json();
  const content = data.choices?.[0]?.message?.content || "";
  if (isMultimodal) {
    console.log(`[DeepSeek Vision Fallback] ✅ Respuesta generada con ${model} (${imageParts.length} imagen(es) via image_url)`);
  }
  return content;
}

/**
 * Orquestador de fallbacks de visión y texto (prioriza DeepSeek image_url primero, OpenAI después).
 */
async function callFallbackVisionOrText(prompt, systemInstruction, isJson, mediaData) {
  if (process.env.DEEPSEEK_API_KEY) {
    try {
      console.log("[Fallback] Intentando con DeepSeek (deepseek-flash image_url / chat)...");
      return await callDeepSeekFallback(prompt, systemInstruction, isJson, mediaData);
    } catch (err) {
      console.error("[Fallback] Error en DeepSeek Fallback:", err.message);
    }
  }
  if (process.env.OPENAI_API_KEY) {
    try {
      console.log("[Fallback] Intentando con OpenAI (gpt-4o-mini)...");
      return await callOpenAIFallback(prompt, systemInstruction, isJson, mediaData);
    } catch (err) {
      console.error("[Fallback] Error en OpenAI Fallback:", err.message);
    }
  }
  throw new Error("Todos los proveedores de IA de respaldo (DeepSeek, OpenAI) fallaron o no están configurados.");
}

/**
 * Detecta la intención de un administrador basándose en sus facultades.
 */
async function detectAdminIntent(messageContent) {
  const prompt = `
    Eres el asistente personal del JEFE y de los ASESORES de la plataforma Sheerit. 
    Tu tarea es identificar qué acción administrativa quiere realizar el asesor/jefe basándose en su mensaje natural: "${messageContent}"

    FACULTADES Y ACCIONES:
    - "enviar_credenciales": El asesor pide enviar credenciales/cuenta/acceso de una plataforma a un correo o número (ej: "@bot envia credenciales de Amazon para dazaolivia43@gmail.com", "@bot pásale la cuenta de Disney a 3101234567", "@bot mándale el acceso de Netflix a este cliente").
    - "dame_cuenta": El asesor pide credenciales para él mismo en el grupo (ej: "@bot dame una de Netflix", "pásame un Disney", "pasa cuenta de HBO").
    - "confirmar_pago": El asesor confirma o valida el pago de un cliente (ej: "@bot confirmar 3162733503", "si me llegó 3162733503", "@bot confirmar Isabella").
    - "confirm_action": Confirma una acción pendiente ("sí", "si", "dale", "proceder", "confirmar", "hazlo").
    - "liberar_bot": Retomar la atención automática para un cliente ("liberar", "atiende", "vuelve", "contesta", "reactivar").
    - "dormir_bot": Apagar las respuestas automáticas globales ("duérmete", "apágate").
    - "despertar_bot": Reactivar el bot globalmente ("despiértate", "actívate").
    - "programar_mensaje": Enviar un mensaje programado o directo a un cliente ("dile a Juan...", "envía a 573...").
    - "desconocido": Consultas casuales u otras dudas.
 
    Salida esperada JSON:
    {
      "intent": "enviar_credenciales" | "dame_cuenta" | "confirmar_pago" | "confirm_action" | "liberar_bot" | "dormir_bot" | "despertar_bot" | "programar_mensaje" | "desconocido",
      "target_platform": string | null, // Ej: "Amazon", "Netflix", "Disney", "Spotify", "HBO"
      "target_user": string | null, // Ej: "57304...", "3162733503", "dazaolivia43@gmail.com", o "Isabella Alvarez"
      "target_email": string | null, // Si menciona un correo electrónico (ej: "dazaolivia43@gmail.com")
      "message_text": string | null,
      "scheduled_time": string | null,
      "months": number | null
    }
  `;

  try {
    const jsonString = await callDeepSeek(prompt, "Eres un analista de comandos administrativos. Responde solo con JSON.", true);
    return JSON.parse(jsonString);
  } catch (error) {
    return { intent: "desconocido", target: null, months: null };
  }
}

/**
 * Genera un saludo de reactivación contextual ("Lectura Prematura").
 * Analiza el historial para llegar ayudando de una vez.
 */
async function generateReactivationResponse(chatHistory) {
  let promptTemplate = `Eres el Asistente Virtual de Sheerit Store. Acabas de ser RE-ACTIVADO por un administrador en este chat.
Tu objetivo es saludar al cliente amablemente y addressar (abordar) de inmediato lo último que estaba preguntando o reportando mientras tú estabas silenciado.

HISTORIAL RECIENTE:
{{CHAT_HISTORY}}

INSTRUCCIONES:
1. Saluda cordialmente (Ej: "¡Hola! He vuelto para ayudarte...").
2. Menciona que un asesor te pidió retomar la atención.
3. Analiza los mensajes del CLIENTE en el historial:
   - Si preguntó por precios, dale una pincelada de lo que buscaba.
   - Si reportó una falla, dile que ya estás revisando su caso.
   - Si pidió credenciales de una cuenta ya existente, dile que con gusto le ayudas a consultarlas. Si se trata de una compra nueva recién pagada, dile que nuestro equipo ya está procesando sus accesos para entregárselos a la mayor brevedad.
4. Sé conciso y empático. No repitas todo el historial, solo demuestra que lo "leíste" y estás listo para ayudar.
5. Usa emojis amigables 🤖.

Responde solo con el texto del mensaje para el cliente.`;

  try {
    const { pool } = require('./database');
    const [rows] = await pool.query('SELECT cfg_value FROM system_configs WHERE cfg_key = "reactivation_prompt"');
    if (rows && rows.length > 0) {
      promptTemplate = rows[0].cfg_value;
    }
  } catch (err) {
    console.warn("[aiService] Error al leer reactivation_prompt de la base de datos:", err.message);
  }

  const prompt = promptTemplate.replace('{{CHAT_HISTORY}}', chatHistory);

  try {
    return await callDeepSeek(prompt, "Eres un asistente de atención al cliente empático y eficiente.", false);
  } catch (error) {
    return "🤖 ¡Hola! He vuelto para ayudarte. Un asesor me ha pedido retomar la atención automática en este chat. ¿En qué puedo ayudarte hoy?";
  }
}

/**
 * Convierte el JSON de plataformas (con planes y detalles) en un resumen de texto para el prompt.
 */
function summarizePlatformKnowledge(platforms) {
  if (!platforms || platforms.length === 0) return "No hay documentación detallada disponible.";
  const { getAvailabilityConfig } = require('./availabilityService');
  const availConfig = getAvailabilityConfig();

  let summaryText = platforms.map(p => {
    const pKey = p.name;
    const pOverride = availConfig[pKey] || {};
    const isPlatformAvail = pOverride.immediate !== false;

    let text = `PLATAFORMA: ${p.name}`;
    if (!isPlatformAvail) {
      text += ` ⚠️ [AGOTADO / NO DISPONIBLE EN ESTE MOMENTO - ${pOverride.reason || 'Sin cupos disponibles'}]`;
    }
    text += '\n';

    if (p.plans && p.plans.length > 0) {
      p.plans.forEach(plan => {
        const planKey = `${p.name} ${plan.name}`;
        const planOverride = availConfig[planKey] || {};
        const isPlanAvail = isPlatformAvail && (planOverride.immediate !== false);

        text += `- Plan ${plan.name}: $${plan.price}. `;
        if (!isPlanAvail) {
          text += `⚠️ [AGOTADO / NO DISPONIBLE EN ESTE MOMENTO - NO VENDER NI COTIZAR PARA COMPRAS NUEVAS (${planOverride.reason || pOverride.reason || 'Sin stock'})] `;
        }
        if (plan.detalles) text += `Info: ${plan.detalles} `;
        if (plan.characteristics && plan.characteristics.length > 0) {
          text += `Características: ${plan.characteristics.join(', ')}`;
        }
        text += '\n';
      });
    } else {
      text += `- Precio base: $${p.price}\n`;
    }
    return text;
  }).join('\n---\n');

  summaryText += `\n\n⚠️ REGLAS ESTRICTAS DE STOCK Y DISPONIBILIDAD (OBLIGATORIO):
- REGLA DE NO VENDER SERVICIOS O PLANES AGOTADOS (CRÍTICO): Si un plan o plataforma figura arriba como [AGOTADO / NO DISPONIBLE EN ESTE MOMENTO] (por ejemplo, Netflix Extra, YouTube Premium o cualquier servicio sin disponibilidad en el catálogo), queda TERMINANTEMENTE PROHIBIDO cotizarlo como disponible, venderlo o enviar medios de pago para compras nuevas. Si un cliente pregunta por un plan agotado, infórmale con total amabilidad y claridad que en este momento no hay disponibilidad / cupos libres para compras nuevas de ese plan, y ofrécele las alternativas que SÍ estén disponibles en el catálogo (por ejemplo: si pide Netflix Extra pero está agotado, ofrécele el perfil compartido de Netflix 4K a $14.000 COP si está disponible). NUNCA confirmes ventas ni cobres por servicios agotados.
- YOUTUBE PREMIUM (VENTA SUSPENDIDA INDEFINIDAMENTE): Actualmente NO tenemos cuentas nuevas de YouTube Premium disponibles para la venta ni manejaremos stock por un largo tiempo. Queda TERMINANTEMENTE PROHIBIDO ofrecer, cotizar o vender cuentas o membresías nuevas de YouTube Premium a cualquier cliente. Si un cliente solicita comprar o cotizar YouTube Premium, infórmale con amabilidad y transparencia que por el momento no tenemos cuentas disponibles para la venta y no manejaremos stock por un largo tiempo. Mantén ÚNICAMENTE el soporte técnico, garantías y renovaciones para clientes antiguos que ya cuenten con este servicio activo en su historial.
- DISNEY+ PREMIUM: ÚNICAMENTE vendemos el perfil estándar compartido de Disney+ Premium a $14.000 COP al mes. Queda TERMINANTEMENTE PROHIBIDO inventar o cotizar "perfiles privados exclusivos", "cuentas completas privadas" o "planes 4K sin compartir" de Disney a $28.000 COP (ni a ningún otro valor inventado). Si el usuario pide cuenta privada o no compartir perfiles de Disney, infórmale con total transparencia que únicamente manejamos el perfil individual estándar a $14.000 COP, o deriva con [ESCALAR]. NUNCA inventes precios ni cierres ventas de planes inexistentes.
- PROHIBICIÓN ABSOLUTA DE INVENTAR PLANES O PRECIOS: Promociona y cotiza ÚNICAMENTE los planes y precios exactos que figuran en el catálogo arriba. Si un cliente pide una modalidad que no existe (ej. cuentas privadas completas de servicios por perfil, o planes especiales), aclara cuál es el plan oficial y NUNCA inventes tarifas ni confirmes que "unificaste" un servicio que no existe.
- NETFLIX: ÚNICAMENTE vendemos el perfil en cuenta compartida (Netflix 4K a $14.000 COP al mes) y el perfil individual propio (Netflix Extra a $18.000 COP al mes). Queda TERMINANTEMENTE PROHIBIDO inventar o cotizar "Pantalla Completa" a $26.000 COP, cuentas completas o planes ficticios que no estén en el catálogo. Si Netflix Extra figura como [AGOTADO / NO DISPONIBLE EN ESTE MOMENTO], NO lo vendas y ofrece ÚNICAMENTE el perfil de Netflix 4K a $14.000 COP.
- AJUSTE DE PRECIO NETFLIX 4K COMPARTIDO ($13.000 → $14.000 COP) VS NETFLIX EXTRA ($18.000 COP) — NUNCA LOS MEZCLES:
  * **Netflix 4K (perfil compartido):** pasó de $13.000 a **$14.000 COP/mes**. Esta explicación de $13.000 → $14.000 aplica ÚNICAMENTE a clientes de **Netflix 4K compartido**, NUNCA a clientes de Netflix Extra.
  * **Netflix Extra (Miembro Extra / correo propio):** es un producto y precio distinto cuya tarifa actual es **$18.000 COP/mes** (antes $16.500 / $17.000 en clientes antiguos). Si un cliente con **Netflix Extra** pregunta qué subió o de dónde sale su total (ej. Netflix Extra $18.000 + YouTube $15.000 = $33.000 - $1.000 de descuento combo = $32.000 COP), explícale con claridad que el ajuste oficial de Netflix aplica a **$18.000 COP para Netflix Extra** (y jamás digas que Netflix Extra vale $14.000).
  * Si aplica, recuérdale que armando combo de 2 o más plataformas o pagando varios meses juntos tiene descuento automático. PROHIBIDO inventar excusas falsas como "pago anticipado", "recargo por mora" o "tarifa vencida".
- RENOVACIONES VS COMPRAS NUEVAS (CRÍTICO): Si un usuario ya tiene una plataforma contratada (aparece en sus servicios activos) o envía un comprobante de pago por su mensualidad, SE TRATA DE UNA RENOVACIÓN de su misma cuenta. En renovaciones el cliente conserva su misma cuenta y se extiende la vigencia (no aplica restricción de stock nuevo).
- DURACIONES Y RENOVACIONES: Todos los precios y renovaciones de todas las plataformas (incluyendo Crunchyroll, Netflix, Disney, Spotify, etc.) son SIEMPRE por una duración de 1 MES (mensual), a menos que el plan diga explícitamente "Anual" en su NOMBRE. Características en la descripción como "Cuenta estable 12 meses" o "Garantía de 12 meses" significan que la cuenta física dura o se garantiza por ese tiempo, pero la facturación y renovación del pago es SIEMPRE mensual (1 mes). NUNCA le digas al cliente que un pago mensual (ej. Crunchyroll a $7.000) le cubre una duración de 12 meses. Siempre es de 1 mes.`;

  return summaryText;
}

/**
 * Resume la base de conocimientos de soporte técnico.
 */
function summarizeSupportKnowledge(supportData) {
  if (!supportData || supportData.length === 0) return "No hay guías de soporte técnico disponibles.";
  return supportData.map(plat => {
    let text = `PROBLEMAS CON ${plat.name.toUpperCase()}:\n`;
    plat.issues.forEach(issue => {
      text += `- Título: ${issue.title}\n`;
      text += `  Pasos de solución:\n`;
      issue.steps.forEach((step, i) => {
        text += `    ${i + 1}. ${step.text}\n`;
      });
    });
    return text;
  }).join('\n---\n');
}

/**
 * Call Gemini API with a given prompt and system instruction.
 * Implements a fallback mechanism rotating through available models in case of 429 Quota Exceeded.
 * @param {string} prompt 
 * @param {string} systemInstruction 
 * @param {boolean} isJson
 * @param {object|null} mediaData { data: 'base64', mimeType: 'image/jpeg' }
 * @returns {Promise<string>}
 */
let geminiMediaCooldownUntil = 0;
let geminiGlobalCooldownUntil = 0;
const GEMINI_MEDIA_COOLDOWN_MS = 90 * 1000;

async function callGemini(prompt, systemInstruction = "Eres un asistente de soporte y ventas amable y profesional de Sheerit, un servicio de cuentas de streaming. Tu tono es servicial, claro y directo. Siempre buscas ayudar al cliente a completar su compra o resolver su duda.", isJson = true, mediaData = null, options = {}) {
  const hasMedia = Array.isArray(mediaData)
    ? mediaData.some(m => m && m.data && m.mimeType)
    : Boolean(mediaData && mediaData.data && mediaData.mimeType);

  if (!hasMedia && !options.skipDeepSeekPrimary) {
    const now = Date.now();
    const canUseDeepSeek = Boolean(DEEPSEEK_API_KEY) && (!isDeepSeekDisabled || now >= deepSeekDisableUntil);
    if (canUseDeepSeek) {
      if (isDeepSeekDisabled) {
        console.log("🔄 [Auto-Recovery] Retomando DeepSeek como motor principal de texto.");
        isDeepSeekDisabled = false;
      }
      try {
        return await executeDirectDeepSeek(prompt, systemInstruction, isJson);
      } catch (dsErr) {
        console.warn(`⚠️ [Text AI Failover] DeepSeek falló (${dsErr.message}), usando Gemini como respaldo...`);
      }
    }
  }

  if ((hasMedia && !options.bypassMediaCooldown && Date.now() < geminiMediaCooldownUntil) || (!hasMedia && Date.now() < geminiGlobalCooldownUntil)) {
    console.log('[Gemini Fast-Failover] Cooldown activo por 429/503 reciente, usando respaldo directo...');
    if (!hasMedia && options.skipDeepSeekPrimary) {
      if (process.env.OPENAI_API_KEY) {
        return await callOpenAIFallback(prompt, systemInstruction, isJson, mediaData);
      }
      throw new Error('Gemini en cooldown rápido (429/503) y DeepSeek ya intentado');
    }
    return await callFallbackVisionOrText(prompt, systemInstruction, isJson, mediaData);
  }

  const parts = [{ text: prompt }];

  if (mediaData) {
    const mediaArray = Array.isArray(mediaData) ? mediaData : [mediaData];
    mediaArray.forEach(m => {
      if (m.data && m.mimeType) {
        parts.push({
          inlineData: {
            data: m.data,
            mimeType: m.mimeType
          }
        });
      }
    });
  }

  const payload = {
    contents: [{
      role: 'user',
      parts: parts
    }],
    systemInstruction: {
      parts: [{ text: systemInstruction }]
    }
  };

  if (isJson) {
    payload.generationConfig = {
      responseMimeType: "application/json"
    };
  }

  let lastError = null;
  let consecutiveTransientErrors = 0;
  let abortGeminiLoop = false;
  const mediaModelsLimit = Number(options.mediaModelsLimit) > 0 ? Number(options.mediaModelsLimit) : 2;
  const transientAbortThreshold = Number(options.transientAbortThreshold) > 0 ? Number(options.transientAbortThreshold) : 2;
  const modelsToTry = hasMedia ? MODELS.slice(0, mediaModelsLimit) : MODELS.slice(0, 3);

  for (const modelName of modelsToTry) {
    if (abortGeminiLoop) break;
    let attempts = 1; // 1 intento por modelo para failover rápido sin agotar cuota por ráfagas
    let delay = 1000;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      const activeKey = getActiveGeminiKey();
      if (!activeKey) {
        lastError = new Error("No hay claves de Gemini configuradas en el archivo .env");
        break;
      }

      try {
        const API_URL = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent`;
        // Timeout adaptativo: 25s para imágenes/OCR multimodal (o configurable en audio), 12s para texto
        const geminiTimeoutMs = hasMedia ? (Number(options.mediaTimeoutMs) > 0 ? Number(options.mediaTimeoutMs) : 25000) : 12000;
        const response = await fetch(`${API_URL}?key=${activeKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(geminiTimeoutMs)
        });

        // 429 Quota or 5xx temporary errors
        if (response.status === 429 || response.status === 503 || response.status === 502 || response.status === 504) {
          console.warn(`⚠️ [Gemini API] Error ${response.status} en intento ${attempt}/${attempts} (${modelName}). Aplicando backoff y rotando clave...`);
          rotateGeminiKey();
          consecutiveTransientErrors++;
          if (consecutiveTransientErrors >= transientAbortThreshold) {
            geminiGlobalCooldownUntil = Date.now() + GEMINI_MEDIA_COOLDOWN_MS;
            if (hasMedia) {
              geminiMediaCooldownUntil = Date.now() + GEMINI_MEDIA_COOLDOWN_MS;
            }
            console.warn(`⚡ [Gemini Fast-Failover] ${consecutiveTransientErrors} errores transitorios consecutivos (${response.status}). Activando cooldown 90s y saltando a respaldo...`);
            abortGeminiLoop = true;
            break;
          }
          if (attempt < attempts) {
            const backoffTime = Math.pow(2, attempt) * 1000 + Math.random() * 1000;
            await new Promise(r => setTimeout(r, backoffTime));
          }
          continue;
        }

        // If the key is blocked or auth fails (400/403/401)
        if (response.status === 400 || response.status === 403 || response.status === 401) {
          const errText = await response.text();
          console.warn(`⚠️ [Gemini API] Error de autenticación/clave ${response.status} en intento ${attempt}/${attempts}. Detalle: ${errText}`);
          if (response.status === 403 && (errText.includes('PERMISSION_DENIED') || errText.includes('denied access'))) {
            disableGeminiKey(activeKey);
          } else {
            rotateGeminiKey();
          }
          if (attempt < attempts) {
            const backoffTime = Math.pow(2, attempt) * 1000 + Math.random() * 1000;
            await new Promise(r => setTimeout(r, backoffTime));
          }
          continue;
        }

        if (response.status === 404) {
          console.warn(`⚠️ Model ${modelName} not found (404). Trying next model...`);
          break;
        }

        if (!response.ok) {
          const errText = await response.text();
          throw new Error(`Gemini API Error (${modelName}): ${response.status} - ${errText}`);
        }

        const data = await response.json();
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
        geminiMediaCooldownUntil = 0;
        geminiGlobalCooldownUntil = 0;

        if (!text) {
          return isJson ? "{}" : "";
        }

        return text;

      } catch (err) {
        console.warn(`⚠️ [Gemini API] Error/Timeout (${modelName} intento ${attempt}/${attempts}): ${err.message}.`);
        lastError = err;
        rotateGeminiKey();
        consecutiveTransientErrors++;
        if (consecutiveTransientErrors >= transientAbortThreshold) {
          geminiGlobalCooldownUntil = Date.now() + GEMINI_MEDIA_COOLDOWN_MS;
          if (hasMedia) {
            geminiMediaCooldownUntil = Date.now() + GEMINI_MEDIA_COOLDOWN_MS;
          }
          console.warn(`⚡ [Gemini Fast-Failover] ${consecutiveTransientErrors} errores transitorios consecutivos (timeout/red). Activando cooldown 90s y saltando a respaldo...`);
          abortGeminiLoop = true;
          break;
        }
        if (attempt < attempts) {
          const backoffTime = Math.pow(2, attempt) * 1000 + Math.random() * 1000;
          await new Promise(r => setTimeout(r, backoffTime));
        }
      }
    }
  }

  // Si todos los modelos de Gemini fallaron, intentamos el fallback a OpenAI/DeepSeek
  console.warn("🚨 Todos los modelos y claves de Gemini fallaron. Intentando fallback a OpenAI/DeepSeek...");
  if (!hasMedia && options.skipDeepSeekPrimary) {
    if (process.env.OPENAI_API_KEY) {
      try {
        return await callOpenAIFallback(prompt, systemInstruction, isJson, mediaData);
      } catch (openAiErr) {
        console.error("🚨 OpenAI fallback también falló:", openAiErr.message);
      }
    }
    throw lastError || new Error("Gemini falló tras intento previo con DeepSeek");
  }
  try {
    return await callFallbackVisionOrText(prompt, systemInstruction, isJson, mediaData);
  } catch (fallbackErr) {
    console.error("🚨 Fallback también falló:", fallbackErr.message);
    throw lastError || fallbackErr;
  }
}

async function executeDirectDeepSeek(prompt, systemInstruction, isJson) {
  if (!DEEPSEEK_API_KEY) {
    throw new Error("DEEPSEEK_API_KEY no está configurada en .env");
  }

  const messages = [
    { role: 'system', content: systemInstruction },
    { role: 'user', content: prompt }
  ];

  const payload = {
    model: process.env.DEEPSEEK_MODEL || "deepseek-chat",
    messages: messages,
    temperature: 0.1
  };

  if (isJson) {
    payload.response_format = { type: "json_object" };
  }

  const API_URL = `${DEEPSEEK_API_BASE.replace(/\/$/, '')}/chat/completions`;
  const response = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${DEEPSEEK_API_KEY}`
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(25000)
  });

  if (!response.ok) {
    const errText = await response.text();
    if (response.status === 402 || errText.includes("Insufficient Balance")) {
      isDeepSeekDisabled = true;
      deepSeekDisableUntil = Date.now() + 10 * 60 * 1000;
      console.warn("🚫 [DeepSeek Circuit] Saldo insuficiente (402). Activando failover temporal.");
      const nowMs = Date.now();
      if (!global.__lastDeepSeek402AlertAt || (nowMs - global.__lastDeepSeek402AlertAt) > 4 * 60 * 60 * 1000) {
        global.__lastDeepSeek402AlertAt = nowMs;
        if (global.client && typeof global.client.sendMessage === 'function') {
          const alertMsg = `🚨 *ALERTA DE SALDO DEEPSEEK (402)*\n\nLa cuenta de DeepSeek se quedó sin saldo (*Insufficient Balance*). El bot activó el failover temporal a Gemini, pero si Gemini llega a cuota (429) las respuestas pueden fallar.\n\n💳 Por favor recarga saldo en https://platform.deepseek.com (el bot retomará DeepSeek automáticamente).`;
          global.client.sendMessage('120363427163636523@g.us', alertMsg, { sendSeen: false }).catch(() => {});
        }
      }
    }
    throw new Error(`DeepSeek API Error: ${response.status} ${response.statusText} - ${errText}`);
  }

  const data = await response.json();
  const usage = data.usage;
  if (usage) {
    const hits = usage.prompt_cache_hit_tokens || 0;
    const miss = usage.prompt_cache_miss_tokens || 0;
    if (hits > 0) {
      console.log(`[DeepSeek Cache] ⚡ Cache HIT: ${hits} tokens (90% de ahorro) | Miss: ${miss} | Gen: ${usage.completion_tokens || 0}`);
    }
  }
  const text = data.choices?.[0]?.message?.content;
  return text || (isJson ? "{}" : "");
}

/**
 * Motor de IA para tareas del bot: intenciones de compra, respuestas y atención al cliente.
 * Utiliza DeepSeek como motor principal de alta velocidad y saldo activo.
 */
async function callDeepSeek(prompt, systemInstruction = "Eres un asistente de soporte y ventas amable y profesional de Sheerit, un servicio de cuentas de streaming. Tu tono es servicial, claro y directo. Siempre buscas ayudar al cliente a completar su compra o resolver su duda.", isJson = true) {
  const now = Date.now();
  const obs = (() => {
    try { return require('./services/observabilityService'); } catch { return null; }
  })();

  const canUseDeepSeek = !isDeepSeekDisabled || (now >= deepSeekDisableUntil);
  if (canUseDeepSeek) {
    if (isDeepSeekDisabled) {
      console.log("🔄 [Auto-Recovery] Retomando DeepSeek como motor principal.");
      isDeepSeekDisabled = false;
    }

    const t0 = Date.now();
    try {
      const result = await executeDirectDeepSeek(prompt, systemInstruction, isJson);
      const latencyMs = Date.now() - t0;
      if (obs) {
        obs.recordLlmCall({ provider: 'deepseek', model: process.env.DEEPSEEK_MODEL || 'deepseek-chat', tier: 'primary', latencyMs, ok: true });
        if (latencyMs >= 10000) {
          obs.recordHardCaseForCliReview({ source: 'whatbot', tier: 'slow', reason: `latency_${Math.round(latencyMs / 1000)}s`, summary: String(prompt || '').slice(0, 220) });
        }
      }
      return result;
    } catch (deepSeekError) {
      const latencyMs = Date.now() - t0;
      if (obs) {
        obs.recordLlmCall({ provider: 'deepseek', model: process.env.DEEPSEEK_MODEL || 'deepseek-chat', tier: 'primary', latencyMs, ok: false, error: deepSeekError.message });
        obs.recordHardCaseForCliReview({ source: 'whatbot', tier: 'failed', reason: 'deepseek_error', summary: `${deepSeekError.message} | ${String(prompt || '').slice(0, 160)}` });
      }
      console.warn(`⚠️ [AI Failover] DeepSeek no disponible (${deepSeekError.message}).`);
    }
  } else {
    const remainingSec = Math.round((deepSeekDisableUntil - now) / 1000);
    console.log(`⚡ [AI Failover Activo] DeepSeek en pausa temporal (${remainingSec}s restantes).`);
  }

  // Fallback si DeepSeek fallara momentáneamente
  const t1 = Date.now();
  try {
    const fallbackResult = await callGemini(prompt, systemInstruction, isJson, null, { skipDeepSeekPrimary: true });
    if (obs) {
      obs.recordLlmCall({ provider: 'gemini', model: 'gemini-fallback', tier: 'fallback', latencyMs: Date.now() - t1, ok: true });
    }
    return fallbackResult;
  } catch (geminiError) {
    if (obs) {
      obs.recordLlmCall({ provider: 'gemini', model: 'gemini-fallback', tier: 'fallback', latencyMs: Date.now() - t1, ok: false, error: geminiError.message });
    }
    console.error("❌ Ambos motores fallaron:", geminiError.message);
    throw geminiError;
  }
}

/**
 * Último respaldo local para transcribir notas de voz usando Antigravity CLI (agy) con nice -n 10
 * cuando todos los intentos por HTTP contra la API de Gemini fallan o agotan timeout.
 * @param {object} mediaData { data: base64, mimeType: string }
 * @returns {Promise<string>}
 */
async function transcribeAudioWithAgyCli(mediaData, options = {}) {
  if (!mediaData || !mediaData.data) return "";
  if (agyAudioInFlight >= 1) {
    console.warn("[Audio CLI Fallback] ⚠️ Ya hay una transcripción CLI en curso; omitiendo para proteger CPU.");
    return "";
  }

  const agyBin = fs.existsSync('/usr/local/bin/agy')
    ? '/usr/local/bin/agy'
    : (fs.existsSync('/root/.local/bin/agy') ? '/root/.local/bin/agy' : null);
  if (!agyBin) return "";

  const cleanMime = String(mediaData.mimeType || "audio/ogg").split(';')[0].trim().toLowerCase();
  let ext = 'ogg';
  if (cleanMime.includes('mpeg') || cleanMime.includes('mp3')) ext = 'mp3';
  else if (cleanMime.includes('mp4') || cleanMime.includes('m4a')) ext = 'm4a';
  else if (cleanMime.includes('wav')) ext = 'wav';
  else if (cleanMime.includes('webm')) ext = 'webm';
  else if (cleanMime.includes('ogg') || cleanMime.includes('opus')) ext = 'ogg';

  const tmpDir = path.join(__dirname, 'uploads', 'tmp_voice');
  const tmpFile = path.join(tmpDir, `voice_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`);

  agyAudioInFlight++;
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(tmpFile, Buffer.from(mediaData.data, 'base64'));

    const cliPrompt = `Lee el archivo de audio en ${tmpFile} usando tu herramienta de lectura de archivos y devuelve UNICAMENTE la transcripción literal en español de lo que dice el cliente, sin comentarios, sin comillas y sin introducciones. Si no hay voz o solo hay silencio/ruido ininteligible, responde exactamente: [inaudible].`;
    const cliModels = ['Gemini Hydrogen (Low)', 'Gemini Helium (Medium)', 'Claude Sonnet 5.5 (Low)'];
    const useNice = process.platform === 'linux' && fs.existsSync('/usr/bin/nice');

    for (const cliModel of cliModels) {
      try {
        const agyArgs = [
          '-p', cliPrompt,
          '--model', cliModel,
          '--output-format', 'json',
          '--print-timeout', '25s',
          '--disable-slash-commands',
          '--dangerously-skip-permissions'
        ];
        const execBin = useNice ? '/usr/bin/nice' : agyBin;
        const execArgs = useNice ? ['-n', '10', agyBin, ...agyArgs] : agyArgs;
        const { stdout } = await execFileAsync(execBin, execArgs, {
          cwd: __dirname,
          encoding: 'utf8',
          timeout: 28000,
          maxBuffer: 5 * 1024 * 1024,
          env: { ...process.env, PATH: `/usr/local/bin:/root/.local/bin:${process.env.PATH || ''}` }
        });

        const trimmedOut = String(stdout || '').trim();
        if (!trimmedOut) continue;
        const parsed = JSON.parse(trimmedOut);
        if (parsed && parsed.status === 'SUCCESS' && typeof parsed.response === 'string') {
          const cleanResp = parsed.response.trim();
          if (!cleanResp || cleanResp.toLowerCase().includes('[inaudible]')) {
            return "";
          }
          console.log(`[Audio CLI Fallback] ✅ Audio transcrito con agy (${cliModel}, nice -n 10)`);
          return cleanResp;
        }
      } catch (cliErr) {
        console.warn(`[Audio CLI Fallback] ⚠️ Fallo con modelo ${cliModel}:`, String(cliErr.message || cliErr).split('\n')[0]);
      }
    }
    return "";
  } catch (err) {
    console.warn("[Audio CLI Fallback] ⚠️ Error preparando archivo temporal de audio:", err.message);
    return "";
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch (_) {}
    agyAudioInFlight = Math.max(0, agyAudioInFlight - 1);
  }
}

/**
 * Último respaldo local para analizar archivos PDF usando Antigravity CLI (agy) con nice -n 10
 * cuando la API de Gemini falla (429/503) y los proveedores de respaldo HTTP no soportan application/pdf.
 * @param {Buffer} pdfBuffer
 * @param {string} prompt
 * @param {string} systemInstruction
 * @param {boolean} isJson
 * @returns {Promise<string>}
 */
async function analyzePdfWithAgyCli(pdfBuffer, prompt, systemInstruction, isJson = true) {
  if (!pdfBuffer || !pdfBuffer.length) {
    throw new Error("PDF buffer vacío para análisis con agy CLI");
  }
  if (agyPdfInFlight >= 1) {
    throw new Error("Ya hay un análisis de PDF en curso con la CLI; intenta de nuevo en unos segundos.");
  }

  const agyBin = fs.existsSync('/usr/local/bin/agy')
    ? '/usr/local/bin/agy'
    : (fs.existsSync('/root/.local/bin/agy') ? '/root/.local/bin/agy' : null);
  if (!agyBin) {
    throw new Error("Binario agy CLI no encontrado en el servidor.");
  }

  const tmpDir = path.join(__dirname, 'uploads', 'tmp_pdf');
  const tmpFile = path.join(tmpDir, `scribe_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.pdf`);

  agyPdfInFlight++;
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(tmpFile, pdfBuffer);

    const jsonNote = isJson
      ? "Devuelve ÚNICAMENTE un objeto JSON válido (sin markdown, sin bloques ```json, sin texto adicional antes ni después)."
      : "Devuelve únicamente la respuesta solicitada sin texto innecesario.";

    const cliPrompt = `${systemInstruction ? systemInstruction + "\n\n" : ""}Lee el archivo PDF ubicado en ${tmpFile} usando tu herramienta de lectura de archivos (revisa sus páginas y capturas) y cumple esta tarea:\n${prompt}\n\n${jsonNote}`;
    const cliModels = ['Gemini Hydrogen (Low)', 'Gemini Helium (Medium)', 'Claude Sonnet 5.5 (Low)'];
    const useNice = process.platform === 'linux' && fs.existsSync('/usr/bin/nice');

    let lastErr = null;
    for (const cliModel of cliModels) {
      try {
        const agyArgs = [
          '-p', cliPrompt,
          '--model', cliModel,
          '--output-format', 'json',
          '--print-timeout', '120s',
          '--disable-slash-commands',
          '--dangerously-skip-permissions'
        ];
        const execBin = useNice ? '/usr/bin/nice' : agyBin;
        const execArgs = useNice ? ['-n', '10', agyBin, ...agyArgs] : agyArgs;
        const { stdout } = await execFileAsync(execBin, execArgs, {
          cwd: __dirname,
          encoding: 'utf8',
          timeout: 130000,
          maxBuffer: 10 * 1024 * 1024,
          env: { ...process.env, PATH: `/usr/local/bin:/root/.local/bin:${process.env.PATH || ''}` }
        });

        const trimmedOut = String(stdout || '').trim();
        if (!trimmedOut) continue;
        const parsed = JSON.parse(trimmedOut);
        if (parsed && parsed.status === 'SUCCESS' && typeof parsed.response === 'string' && parsed.response.trim()) {
          let cleanResp = parsed.response.trim();
          cleanResp = cleanResp.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
          console.log(`[PDF CLI Fallback] ✅ PDF analizado exitosamente con agy (${cliModel}, nice -n 10)`);
          return cleanResp;
        }
        lastErr = new Error(parsed?.error || `Respuesta inválida de agy (${cliModel})`);
      } catch (cliErr) {
        lastErr = cliErr;
        console.warn(`[PDF CLI Fallback] ⚠️ Fallo con modelo ${cliModel}:`, String(cliErr.message || cliErr).split('\n')[0]);
      }
    }
    throw lastErr || new Error("Todos los modelos de agy CLI fallaron al analizar el PDF.");
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch (_) {}
    agyPdfInFlight = Math.max(0, agyPdfInFlight - 1);
  }
}

/**
 * Transcribe una nota de voz de WhatsApp en español usando Gemini API (y agy CLI como último respaldo).
 * @param {object} mediaData { data: base64, mimeType: string }
 * @returns {Promise<string>} Texto transcrito de la voz
 */
async function transcribeAudioWithGemini(mediaData) {
  if (!mediaData || !mediaData.data) return "";
  const cleanMime = (mediaData.mimeType || "audio/ogg").split(';')[0].trim();
  const prompt = "Escucha atentamente este audio / nota de voz de WhatsApp en español y transcribe con total exactitud cada palabra dicha por el cliente. Devuelve ÚNICAMENTE la transcripción literal de lo que dijo, sin comentarios, sin comillas and sin introducciones como 'El usuario dice:'. Si no hay voz o solo hay silencio/ruido ininteligible, responde: [inaudible].";

  let explicitInaudible = false;
  try {
    const text = await callGemini(
      prompt,
      "Eres un transcriptor de notas de voz de WhatsApp en español extremadamente fiel y exacto.",
      false,
      { data: mediaData.data, mimeType: cleanMime },
      {
        mediaTimeoutMs: 11000,
        mediaModelsLimit: 3,
        transientAbortThreshold: 3,
        bypassMediaCooldown: true
      }
    );
    if (text && text.toLowerCase().includes("[inaudible]")) {
      explicitInaudible = true;
      return "";
    }
    if (text && text.trim()) {
      return text.trim();
    }
  } catch (err) {
    console.error("❌ Error transcribiendo nota de voz con Gemini:", err.message);
  }

  if (explicitInaudible) return "";
  console.warn("⚠️ [Audio STT] API HTTP de Gemini falló o devolvió vacío; intentando último respaldo con agy CLI (nice -n 10)...");
  return await transcribeAudioWithAgyCli({ data: mediaData.data, mimeType: cleanMime });
}

/**
 * Utiliza Gemini para describir un comprobante de pago/imagen.
 * @param {object} mediaData
 * @param {string} chatHistory Historial reciente del chat para dar contexto a la imagen
 * @param {string} accountSummary Cuentas activas registradas del cliente
 * @returns {Promise<string>} La descripción de la imagen.
 */
async function describeImageWithGemini(mediaData, chatHistory = "", accountSummary = "") {
  if (!mediaData) return "";
  const mime = (mediaData.mimeType || "").toLowerCase();

  // Si es un audio/nota de voz, redirigir a transcripción de audio
  if (mime.startsWith('audio/')) {
    return await transcribeAudioWithGemini(mediaData);
  }

  let contextBlock = "";
  if (accountSummary || chatHistory) {
    contextBlock = `\n\nCONTEXTO PREVIO DEL CHAT Y PLATAFORMAS REGISTRADAS DEL CLIENTE:\n` +
      (accountSummary ? `${accountSummary}\n` : "") +
      (chatHistory ? `Historial reciente del chat:\n${chatHistory}\n` : "") +
      `\n⚠️ REGLA DE INTERPRETACIÓN COHERENTE: El contexto previo es SOLO una guía secundaria. NUNCA fuerces una plataforma del historial antiguo (ej. HBO/Max o YouTube) si la imagen muestra textos, colores o flujos propios de otra plataforma (ej. Netflix con "por email", "Enviar email", "Ver temporalmente", "Actualizar Hogar" o "Tu TV no forma parte"). Si la foto es parcial y no tiene logo visible de HBO/Max, NO la asumas como HBO/Max por mensajes anteriores.`;
  }

  const prompt = `Analiza detalladamente esta imagen. Puede ser un comprobante de pago, una captura de pantalla de un inicio de sesión/2FA, un mensaje de error o una consulta.${contextBlock}

Realiza una extracción precisa (OCR) y describe detalladamente lo que se ve en la imagen:

1. Si es un COMPROBANTE DE PAGO o transferencia:
   - Extrae el nombre del banco o medio (Nequi, Daviplata, Bancolombia, Bre-B, etc.).
   - Extrae el monto exacto de la transacción (ej: "$ 33.000,00" -> 33000, "$ 14.000" -> 14000), fecha, hora y número de referencia (ej: M17954814, TRHx9FqmAmEC).
   - Extrae el nombre del destinatario ("Para: Sheerit Esteban Avila", "Enviado a: SHEERIT ESTEBAN AVILA"), la Llave / Código de negocio ("Llave: 0087387259", "Código de negocio: 0087387259") o cuenta destino.
   - NOTA BANCOLOMBIA / BRE-B MODO OSCURO: Capturas de Bancolombia o Bre-B (incluyendo modo oscuro) que muestren "¡Transferencia exitosa!", "Comprobante No.", "Datos de la transferencia", "Valor de la transferencia", "¿A quién le llegó la plata?", "Enviado a", "Código de negocio" o "Producto destino" (ej: "Esteban David Avila Diagama", "SHEERIT ESTEBAN AVILA"): DEBES transcribir obligatoriamente el valor transferido, el nombre en "Enviado a" y el número en "Código de negocio" o "Llave".
   - NOTA NEQUI/BRE-V: Si la imagen muestra un encabezado "Pago realizado" y un código QR arriba con el texto "¡Escanea este QR con Nequi para verificar tu envio al instante!", es el comprobante oficial de transferencia exitosa de Nequi / Bre-V. Extrae todos sus datos como comprobante de pago exitoso.

2. Si es una pantalla de INICIO DE SESIÓN, CÓDIGO DE ACCESO o 2FA:
   - Identifica claramente la plataforma (Claude / Anthropic, Netflix, Disney+, Max/HBO, Prime Video, Spotify, ChatGPT / OpenAI, Google, etc.) basándote PRIMERO en lo visible en la imagen.
   - DIFERENCIACIÓN NETFLIX vs HBO MAX EN TV: Pantallas oscuras/moradas/negras de TV con opciones o textos como "Ver temporalmente", "Actualizar Hogar", "Tu TV no forma parte del hogar", "Esta es mi cuenta", "por email" o "Enviar email" corresponden a **Netflix** (a menos que aparezca explícitamente el logo de Max/HBO). Pantallas con "Estoy en casa", "Estoy de viaje" o "Desde dónde estás intentando" con marca Max/HBO corresponden a **Max / HBO**.
   - Extrae el correo o usuario mostrado en pantalla al que se envió el código (ej: "Hurkjua6554@outlook.com", correo de Claude/Anthropic o ChatGPT/OpenAI).
   - Especifica qué solicita la pantalla (ej: "Código de 6 dígitos que vencerá en 15 minutos", "Código de Claude / Anthropic", "Código de hogar / actualización por email", etc.).
   - IMPORTANTE PARA CHATGPT / OPENAI: Si la captura indica que OpenAI/ChatGPT envió el código temporal al correo electrónico (ej. "Revisa tu bandeja de entrada", "Busca en tu bandeja de entrada", "Check your inbox", "Check your email", "We sent a code to...", "Reenviar correo electrónico"), escribe literalmente en la descripción: "PANTALLA DE CÓDIGO ENVIADO AL CORREO (EMAIL OTP)". Si en cambio pide el código de una aplicación autenticadora (Authenticator app / Google Authenticator / código 2FA), escribe literalmente: "PANTALLA DE APP AUTENTICADORA (2FA TOTP)".
   - Aclara enfáticamente que es una pantalla de acceso / 2FA y NO un comprobante de pago bancario.

3. Si es una pantalla de ERROR, vencimiento o falla técnica:
   - Si la pantalla dice "Renovar ahora", "Tus beneficios terminaron", "Renueva tu suscripción", "Tu membresía ha caducado": descríbela explícitamente como pantalla de AVISO DE RENOVACIÓN / MEMBRESÍA VENCIDA, identificando claramente la plataforma (ej: YouTube Premium, Spotify). Aclara que NO es una pantalla de código de acceso ni de verificación de hogar.
   - Transcribe textualmente el mensaje de error o aviso que aparece (ej: "Contraseña incorrecta", "Demasiados dispositivos", "Tu suscripción ha expirado", "Este dispositivo no forma parte de tu hogar").
   - Detalla el contexto técnico del error para que podamos identificar cómo solucionarlo.

4. Si es una captura de pantalla de la PÁGINA WEB (sheerit.co), CATÁLOGO o TARJETA DE UN SERVICIO (ej: Spotify, Netflix, Disney+, YouTube, Claude, Apple, etc.):
   - Identifica explícitamente la plataforma que se muestra en la tarjeta (ej: "Spotify", "Netflix", "Claude Max", etc.), el plan y el precio (ej: "Spotify - $8.000/mes").
   - Especifica claramente: "El cliente está enviando una captura de la tarjeta de [PLATAFORMA] de la página web de Sheerit con la intención de cotizar o comprar este servicio."

Sé sumamente descriptivo y preciso. Transcribe textualmente los textos importantes. No inventes datos.`;

  return await callGemini(prompt, "Eres un analista de imágenes y lector OCR extremadamente preciso, capaz de procesar recibos de pago, pantallas de error y solicitudes de acceso/2FA.", false, mediaData);
}


/**
 * Parses a user's purchase intent using Gemini.
 * @param {string} messageContent The user's message.
 * @returns {Promise<{items: Array, statedPrice: number|null, subscriptionType: string}>}
 */
async function parsePurchaseIntent(messageContent, chatHistory = "") {
  const prompt = `
    Analiza el siguiente mensaje de un usuario interesado en servicios de streaming y extrae la información en formato JSON.
    Contexto de la conversación anterior (úsalo para entender mejor a qué se refiere el usuario): 
    ${chatHistory}

    El mensaje principal es: "${messageContent}"

    Salida esperada JSON:
    {
      "items": [
        { "platform": "NombrePlataforma", "plan": "NombrePlan" }
      ],
      "statedPrice": number | null, // Si el usuario menciona un precio total, inclúyelo (solo números).
      "subscriptionType": "mensual" | "trimestral" | "semestral" | "anual", // "mensual" por defecto.
      "empathyGreeting": string | null // Un saludo empático y MUY PERSUASIVO. Si el cliente pregunta por disponibilidad inmediata, dile que "Sí, tengo stock para entrega inmediata y yo mismo (el bot) puedo validar tu pago en segundos si usas el QR".
    }
    
    Reglas:
    - **REGLA DE ORO:** NO inventes productos. Si el usuario solo dice "Hola", "Buenas", o mensajes de saludo, "items" debe ser [].
    - **RELEVANCIA TEMPORAL:** Analiza las fechas y horas en el [Historial reciente]. Si hubo un pedido hace mucho tiempo (ej: más de 24 horas) y el usuario hoy solo envía un saludo inicial, usa el sentido común: lo más probable es que ese pedido ya no sea relevante. No lo incluyas in "items" a menos que el usuario lo mencione o confirme hoy.
    - **Hogar Netflix**: Si el problema es de "Hogar", indica que el bot puede intentar obtener el **enlace de actualización** o código de viaje directamente si el usuario lo solicita. No lo inventes. 🔗
    - **Precios**: Consulta siempre platforms.json. 🏷️
    - **Protocolo**: Si no hay datos claros, solicita la foto del error. 📸
    - Solo agrega plataformas si el mensaje actual ("${messageContent}") las menciona explícitamente o si el historial reciente indica una continuación lógica inmediata.
    - Normaliza los nombres de planes y plataformas (ej. "Netflix - Básico" -> platform: "Netflix", plan: "Básico").
    - **REGLA CRÍTICA PARA MICROSOFT:** 
        * Si el usuario dice explícitamente "personal", "propio", "en mi correo" o "correo propio", el plan es "Personal".
        * Si el usuario dice explícitamente "compartida", "compartido", "perfil" o menciona el precio de 5.000, el plan es "Compartida".
        * Si el usuario dice "Microsoft" u "Office" a secas (sin aclarar si es personal o compartida), pon null en "plan" para que el bot le muestre ambas opciones con sus precios.
    - **REGLA CRÍTICA PARA GEMINI:** 
        * Gemini Ultra tiene 2 opciones: "Ultra (Nuestro Correo / Compartida)" ($80.000 COP, cuenta entregada por nosotros/owner compartida) y "Ultra (Correo Propio)" ($100.000 COP, activado en el correo personal del cliente).
        * Si el usuario menciona "ultra" junto con "compartida", "owner", "nuestro correo", "cuenta de ustedes" o el precio $80.000 / 80000 / 80 mil, el plan DEBE ser "Ultra (Nuestro Correo / Compartida)".
        * Si el usuario menciona "ultra" junto con "personal", "propio", "mi correo", "correo propio" o el precio $100.000 / 100000 / 100 mil, el plan DEBE ser "Ultra (Correo Propio)".
        * Si el usuario dice "Gemini Ultra" o "Google AI Ultra" a secas (sin aclarar si es personal o compartida/owner), pon null en "plan" para que el bot le muestre ambas opciones Ultra ($80.000 nuestro correo/compartida vs $100.000 correo propio).
        * Si el usuario dice "Gemini" o "Gemini Pro" a secas (sin la palabra "compartida" ni "ultra"), el plan es "Correo Propio".
        * Si el usuario dice explícitamente "Gemini compartida" (sin "ultra"), el plan es "Compartida".
    - **REGLA CRÍTICA PARA APPLE:** 
        * Si el usuario dice "Apple one", el plan es "Apple One (345GB)".
        * Si el usuario dice "Apple tv", el plan es "Apple TV+".
    - **REGLA CRÍTICA PARA SPOTIFY:** 
        * Si el usuario dice "Spotify" a secas o "cuenta de spotify", el plan es "Cuenta Sheerit (Nuestro Correo)".
    - **REGLA CRÍTICA PARA CLAUDE:**
        * Si el usuario menciona "claude personal", "espacio privado", "claude privado", "claude workspace", "sheerit.co/claude", el precio $60.000 / 60000 / 60 mil, o los $100.000 en créditos, el plan DEBE ser "Claude Personal (Espacio Privado)".
    - **REGLA CRÍTICA PARA PLATZI:**
        * Platzi tiene 2 planes (ambos en PROMO activa): "Compartida" ($20.000 COP/mes; 🔥 promo $18.000 COP el primer mes) y "Trimestral Personal" ($150.000 COP/3 meses; 🔥 promo $135.000 COP).
        * Si el usuario pide "Platzi" a secas, "Platzi personal", "en mi correo", o menciona $135.000 / 135 mil / $150.000, el plan es "Trimestral Personal" y "subscriptionType" DEBE ser "trimestral".
        * Si el usuario pide "Platzi compartida" o menciona $18.000 / 18 mil / $20.000, el plan es "Compartida" y "subscriptionType" es "mensual".
    - Si no se especifica plan para otras plataformas, pon null en "plan".
    - Si detectas "ChatGPT", normalizalo como platform: "ChatGPT".
    - Revisa las fechas/horas en el contexto. Si ha pasado mucho tiempo (varias horas o 1 día) entre el último mensaje del usuario y la respuesta (Hora actual del sistema), genera un breve "empathyGreeting". Si no hay demora significativa, déjalo en null.
  `;

  try {
    const jsonString = await callDeepSeek(prompt, "Eres un asistente que extrae datos estructurados de pedidos.", true);
    return JSON.parse(jsonString);
  } catch (error) {
    console.error("Error parsing purchase intent:", error);
    return { items: [], statedPrice: null, subscriptionType: 'mensual' };
  }
}

/**
 * Detects the payment method from a user's message.
 * @param {string} messageContent 
 * @returns {Promise<string|null>} The detected payment method key or null.
 */
async function detectPaymentMethod(messageContent) {
  const prompt = `
    Identifica el método de pago mencionado en: "${messageContent}".
    Opciones válidas: "nequi", "daviplata", "bancolombia", "banco caja social", "transfiya", "llave", "qr negocios".
    
    Salida esperada JSON:
    {
        "method": "nombre_metodo" | null
    }
  `;

  try {
    const jsonString = await callDeepSeek(prompt, "Eres un clasificador de métodos de pago. Responde solo con JSON.", true);
    const result = JSON.parse(jsonString);
    return result.method; // Puede ser null
  } catch (error) {
    console.error("Error detecting payment method:", error);
    return null;
  }
}

/**
 * Generates a human-like response for delivering credentials to the user.
 * @param {Array} userAccounts - The accounts found for the user.
 * @returns {Promise<string>}
 */
function formatVencimientoDate(venceVal) {
  if (!venceVal) return "N/A";
  const strVal = venceVal.toString().trim();
  if (!isNaN(parseFloat(strVal))) {
    const jsDate = getJsDateFromExcel(parseFloat(strVal));
    if (jsDate) {
      return jsDate.toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' });
    }
  }

  if (typeof venceVal === 'string') {
    // Intentar limpiar espacios residuales
    const cleanVal = venceVal.trim();
    const parsed = new Date(cleanVal.includes('T') ? cleanVal : cleanVal + 'T12:00:00');
    if (!isNaN(parsed.getTime())) {
      return parsed.toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' });
    }
  }
  return venceVal;
}

let _familyInfoCache = { map: null, ts: 0 };
const FAMILY_INFO_CACHE_TTL_MS = 2 * 60 * 1000;

async function attachFamilyInfoToAccounts(userAccounts) {
  if (!Array.isArray(userAccounts) || userAccounts.length === 0) return userAccounts;
  try {
    const now = Date.now();
    if (!_familyInfoCache.map || (now - _familyInfoCache.ts) > FAMILY_INFO_CACHE_TTL_MS) {
      const { getAccountFamilyInfoMap } = require('./services/adminAssistantModuleActions');
      const map = await getAccountFamilyInfoMap();
      _familyInfoCache = { map, ts: now };
    }
    const { byExact, byEmail } = _familyInfoCache.map || {};
    if (!byExact && !byEmail) return userAccounts;

    for (const acc of userAccounts) {
      if (!acc || typeof acc !== 'object') continue;
      const rawEmail = String(acc.Correo || acc.correo || acc.account_email || acc.email || '').trim().toLowerCase();
      const rawPlat = String(acc.Streaming || acc.streaming_platform || acc.platform || '').trim().toUpperCase();
      if (!rawEmail) continue;
      const info = (rawPlat && byExact && byExact.get(`${rawPlat}__${rawEmail}`)) || (byEmail && byEmail.get(rawEmail)) || null;
      if (info) {
        if (info.inviteLink && !acc._inviteLink) acc._inviteLink = info.inviteLink;
        if (info.familyAddress && !acc._familyAddress) acc._familyAddress = info.familyAddress;
      }
    }
  } catch (e) {
    console.warn('[aiService] No se pudo adjuntar info familiar (stream_accounts):', e.message);
  }
  return userAccounts;
}

/**
 * Generates a text summary of the user's accounts for prompt context.
 */
function summarizeAccounts(userAccounts) {
  if (!userAccounts || userAccounts.length === 0) return "El usuario NO tiene servicios activos registrados.";

  return userAccounts.map(acc => {
    const { streamingName, correo, clave, accessUrl } = getMaskedAccessData(acc);
    const vence = formatVencimientoDate(acc.deben || acc.vencimiento);
    const urlPart = accessUrl ? ` - Link/Servidor: ${accessUrl}` : '';
    const familyParts = [];
    if (acc._inviteLink) familyParts.push(`Link invitación familiar: ${acc._inviteLink}`);
    if (acc._familyAddress) familyParts.push(`Dirección familiar: ${acc._familyAddress}`);
    const familyPart = familyParts.length > 0 ? ` - [${familyParts.join(' | ')}]` : '';
    return `- ${streamingName} (Usuario/Correo de acceso: ${correo}) - Vence: ${vence} - Contraseña/Método: ${clave}${urlPart}${familyPart}`;
  }).join("\n");
}

const CHATGPT_2FA_SECURITY_NOTE =
  `\n\n🔐 *IMPORTANTE PARA INGRESAR A CHATGPT (POR SEGURIDAD):*\n` +
  `1️⃣ Ingresa el *correo* de la cuenta y selecciona *"Continuar con contraseña"* (usa la clave de arriba).\n` +
  `2️⃣ Por seguridad, *NO* uses el acceso con código enviado al correo: al entrar con contraseña te pedirá el *código de autenticación en 2 pasos (2FA)*, que te entregamos aquí al instante escribiendo *"código gpt"*.`;

async function generateCredentialsResponse(userAccounts, userMessage = "", chatHistory = "") {
  await attachFamilyInfoToAccounts(userAccounts);
  let cuentasTexto = "";
  let hasActiveChatGpt = false;
  if (!userAccounts || userAccounts.length === 0) {
    cuentasTexto = "El usuario no tiene cuentas activas en este momento o no encontramos registros asociados a su número.";
  } else {
    userAccounts.forEach(acc => {
      const { streamingName, correo, clave, accessUrl } = getMaskedAccessData(acc);

      const pin = acc["pin perfil"] || acc["pin"] || acc["PIN"] || acc["Pin"] || "";
      const perfil = acc.Nombre || acc.nombre || acc.Perfil || acc.perfil || "";
      const perfilCompleto = pin ? `${perfil} (PIN: ${pin})` : perfil;

      let fechaVencimiento = "Fecha desconocida";
      let isExpired = false;

      const rawVencimiento = acc.deben || acc.Columna4 || acc.vencimiento;
      const jsDate = getJsDateFromExcel(rawVencimiento);

      if (jsDate) {
        fechaVencimiento = jsDate.toLocaleDateString('es-ES', { year: 'numeric', month: 'long', day: 'numeric' });

        const today = getTodayInBogota();
        const compareDate = new Date(jsDate);
        compareDate.setHours(0, 0, 0, 0);

        // Si la fecha de vencimiento es HOY o anterior, se considera vencida
        if (compareDate.getTime() <= today.getTime()) {
          isExpired = true;
        }
      } else if (rawVencimiento) {
        fechaVencimiento = rawVencimiento;
      }

      if (!isExpired && (streamingName.includes('GPT') || streamingName.includes('CHATGPT'))) {
        hasActiveChatGpt = true;
      }

      let displayClave = clave;
      if (isExpired) {
        displayClave = "(OCULTA PORQUE LA CUENTA ESTÁ VENCIDA)";
      }

      const urlTextLine = accessUrl ? `  Link/Servidor IPTV: ${accessUrl}\n` : '';
      const familyTextLine = (!isExpired && (acc._inviteLink || acc._familyAddress))
        ? `${acc._inviteLink ? `  Link invitación familiar: ${acc._inviteLink}\n` : ''}${acc._familyAddress ? `  Dirección familiar: ${acc._familyAddress}\n` : ''}`
        : '';
      cuentasTexto += `- Plataforma: ${streamingName}\n  Correo/Usuario: ${correo}\n  Clave: ${displayClave}\n${urlTextLine}${familyTextLine}  Perfil/PIN: ${perfilCompleto}\n  Vencimiento: ${fechaVencimiento}\n\n`;
    });

    if (cuentasTexto === "") {
      cuentasTexto = "El usuario no tiene cuentas activas o mostradas en este momento.";
    }
  }

  const { getActiveIncidentsText, getSpecificAccountsIncidentsText } = require('./availabilityService');
  const activeIncidents = getActiveIncidentsText();
  const specificAccountIncidents = getSpecificAccountsIncidentsText(userAccounts);

  let credentialsListText = cuentasTexto;
  if (activeIncidents) {
    credentialsListText += `\nALERTAS DE INCIDENTES / FALLAS ACTIVAS EN ESTE MOMENTO:\n${activeIncidents}\n(IMPORTANTE: Si el cliente tiene alguno de estos servicios o tiene problemas con ellos, infórmale de inmediato sobre esta falla general / incidente con amabilidad para que no se preocupe, y pídele que por favor tenga paciencia mientras lo resolvemos. No le ocultes la información, sé directo pero empático).\n`;
  }
  if (specificAccountIncidents) {
    credentialsListText += `\nALERTAS ESPECÍFICAS DE LAS CUENTAS DE ESTE CLIENTE:\n${specificAccountIncidents}\n(IMPORTANTE: Si la cuenta específica del cliente tiene un reporte / advertencia, infórmale inmediatamente con claridad para que entienda por qué no puede ingresar o qué ocurrió, y pídele paciencia mientras se resuelve).\n`;
  }

  let promptTemplate = `Eres un agente humano y empático de servicio al cliente de "Sheerit".
Un cliente nos ha pedido revisar sus credenciales de streaming.

Aquí están los datos de sus plataformas:
{{CREDENTIALS_LIST}}

HISTORIAL RECIENTE:
{{CHAT_HISTORY}}

MENSAJE DEL CLIENTE:
"{{MESSAGE_CONTENT}}"

INSTRUCCIONES:
1. Si el cliente tiene una duda específica (ej: "¿cambió la clave?", "¿cuál es mi pin?", "no puedo entrar"), RESPÓNDELA directamente usando los datos arriba.
2. Luego de responder la duda, entrega la información de sus cuentas de forma amable, clara y amigable.

⚠️ REGLAS CRÍTICAS:
1. Muestra SIEMPRE el Correo, la Clave y el Perfil/PIN para CADA cuenta de la lista. NUNCA resumas u omitas esta información.
2. **PROHIBIDO INVENTAR / ALUCINAR**: Transcribe EXACTAMENTE el Correo, la Clave y el Perfil proporcionados en la lista de arriba. Queda estrictamente prohibido inventar correos ficticios, nombres de usuario o contraseñas. Si el usuario te pide credenciales de una plataforma que NO está en la lista de arriba (por ejemplo, si pide Paramount+ pero en la lista solo hay YouTube), dile de forma muy amable que en este momento no encuentras esa plataforma activa en su registro y pídele esperar un momento a que un asesor humano la asigne o revise su caso. NUNCA inventes datos para plataformas ausentes. Si el dato dice "N/A" o está vacío, indícalo tal cual y pídele al usuario esperar a que el asesor lo asigne.
3. **IMPORTANTE (Cuentas Familiares/Extras)**: Si en los datos dice que la clave es "(Acceso por invitación/perfil propio)", explica amablemente al usuario que para ese servicio (ej. YouTube, Microsoft, Netflix Extra) no se usa una clave compartida, sino que él accede con su propio correo o mediante una invitación que le llegará.
4. Si la cuenta está vencida, mantén el aviso de que la clave está oculta por seguridad.
5. Si la lista está vacía, infórmale con tacto que no encontramos cuentas activas a su número.
6. **IGNORAR CONTEXTO INCORRECTO DEL HISTORIAL**: Si en el historial de chat o en los mensajes anteriores el bot o el usuario mencionaron por error otra plataforma o una contraseña que falló (ej: si el bot o el usuario hablaron de una clave incorrecta como 'Gomez15435' o mencionaron por error 'Netflix'), IGNORA por completo esa información. Concéntrate exclusivamente en las plataformas y claves reales especificadas en la sección 'Aquí están los datos de sus plataformas' de arriba. Nunca repitas contraseñas del historial que el cliente reportó como incorrectas, ni asumas plataformas que no están registradas.
7. **CHATGPT / GPT (SEGURIDAD 2FA)**: Si alguna cuenta activa del cliente es ChatGPT / GPT, explícale que por seguridad debe ingresar el correo, elegir *"Continuar con contraseña"* e introducir la clave para que le pida el código de autenticación en 2 pasos (2FA) y NO el código enviado al correo.
8. Al final de tu mensaje, incluye el emoji 🤖 para indicar que eres un asistente automatizado.

No incluyas saludos genéricos como "[Tu Nombre]". Puedes despedirte en nombre del equipo de Sheerit.`;

  try {
    const { pool } = require('./database');
    const [rows] = await pool.query('SELECT cfg_value FROM system_configs WHERE cfg_key = "credentials_delivery_prompt"');
    if (rows && rows.length > 0) {
      promptTemplate = rows[0].cfg_value;
    }
  } catch (err) {
    console.warn("[aiService] Error al leer credentials_delivery_prompt de la base de datos:", err.message);
  }

  const prompt = promptTemplate
    .replace('{{CREDENTIALS_LIST}}', credentialsListText)
    .replace('{{CHAT_HISTORY}}', chatHistory)
    .replace('{{MESSAGE_CONTENT}}', userMessage);

  const ensureChatGptNote = (txt) => {
    if (!hasActiveChatGpt) return txt;
    const lower = String(txt || '').toLowerCase();
    if (lower.includes('continuar con contraseña') || lower.includes('continuar con contrasena') || (lower.includes('2fa') && lower.includes('contrase'))) {
      return txt;
    }
    return `${txt}${CHATGPT_2FA_SECURITY_NOTE}`;
  };

  try {
    const responseText = await callDeepSeek(prompt, "Eres un asesor de servicio al cliente en WhatsApp para Sheerit. Escribe de forma humana, directa y empática.", false);
    return ensureChatGptNote(responseText.trim());
  } catch (error) {
    console.error("Error generating credentials response:", error);
    // Fallback humano si falla la IA para no dejar al cliente sin datos
    return ensureChatGptNote("👋 ¡Hola! Aquí tienes los datos de tus servicios actuales:\n\n" + cuentasTexto + "\n🤖 (Respuesta de respaldo automática)");
  }
}

/**
 * Formats credentials in a direct, plain-text format for mass sending without AI conversation.
 * @param {Array} userAccounts - The accounts found for the user.
 * @param {string} requestedPlatform - Optional. If provided, filters by this platform name.
 * @returns {string|null}
 */
function formatDirectCredentials(userAccounts, requestedPlatform = null, options = {}) {
  if (!userAccounts || userAccounts.length === 0) return null;

  let accountsToFormat = userAccounts;
  if (requestedPlatform) {
    const { isStreamingMatch } = require('./billingService');
    accountsToFormat = userAccounts.filter(acc => isStreamingMatch(acc.Streaming, requestedPlatform));
  }

  if (accountsToFormat.length === 0) return null;

  const formattedAccounts = [];
  accountsToFormat.forEach(acc => {
    const { streamingName, isFamily, correo, clave, customerMail } = getMaskedAccessData(acc);

    const pin = acc["pin perfil"] || acc["pin"] || acc["PIN"] || acc["Pin"] || "";
    const perfil = acc.Nombre || acc.nombre || acc.Perfil || acc.perfil || "N/A";

    const isSpotify = streamingName.toLowerCase().includes('spotify');

    const labelPin = isSpotify ? "DIRECCIÓN/LINK" : "PIN";
    const perfilDisplay = pin ? `${perfil} - ${labelPin}: ${pin}` : perfil;

    let fechaVencimiento = "Fecha desconocida";
    let isExpired = false;

    const rawVencimiento = acc.deben || acc.Columna4 || acc.vencimiento;
    const jsDate = getJsDateFromExcel(rawVencimiento);

    if (jsDate) {
      const day = jsDate.getDate();
      const monthMatch = jsDate.toLocaleDateString('es-ES', { month: 'long' });
      const month = monthMatch.charAt(0).toUpperCase() + monthMatch.slice(1);
      const year = jsDate.getFullYear();
      fechaVencimiento = `${day} de ${month} de ${year}`;

      const today = getTodayInBogota();
      const compareDate = new Date(jsDate);
      compareDate.setHours(0, 0, 0, 0);
      if (compareDate.getTime() <= today.getTime()) {
        isExpired = true;
      }
    } else if (rawVencimiento) {
      fechaVencimiento = rawVencimiento;
    }

    const isConcise = options.concise || (requestedPlatform && (requestedPlatform.includes('solo pin') || requestedPlatform.includes('unicamente pin')));

    if (isConcise) {
      let conciseMsg = `🚨 *ACTUALIZACIÓN ${streamingName}*\n\n📧 Cuenta: ${correo}`;
      if (!isFamily) conciseMsg += `\n🔑 Clave: ${isExpired ? '(Vencida)' : clave}`;
      if (pin) conciseMsg += `\n📍 ${labelPin}: ${pin}`;
      conciseMsg += `\n\nSi tienes inconvenientes, escribe "ayuda". 🤖`;
      formattedAccounts.push(conciseMsg);
      return;
    }

    const customPrice = acc['Ingreso Mensual2'] || acc['ingreso mensual'] || acc.precio || acc.Precio || '';
    const priceStr = (customPrice && !isNaN(Number(customPrice)) && Number(customPrice) > 0)
      ? `\nPRECIO MENSUAL / RENOVACIÓN REGISTRADO: $${Number(customPrice).toLocaleString('es-CO')} COP`
      : '';

    if (isFamily) {
      const msgFamily = isExpired
        ? `⚠️ *SERVICIO VENCIDO*: Este servicio (${streamingName}) requiere renovación para seguir funcionando.`
        : `ℹ️ *NOTA*: Para este servicio, recibirás una invitación por correo o usarás tu perfil propio. La contraseña la manejas tú mismo. Un asesor te contactará si necesitas ayuda adicional.`;

      formattedAccounts.push(`*${streamingName}*\n\nCORREO: ${correo}\nPERFIL: ${perfilDisplay}${priceStr}\n\n${msgFamily}\n\nEL SERVICIO VENCERÁ EL DÍA: ${fechaVencimiento}`);
      return;
    }

    let displayClave = clave;
    // LÓGICA YOPMAIL: Si el correo de cliente es yopmail, damos pasos de recuperación
    if (customerMail.toLowerCase().includes("@yopmail.com")) {
      displayClave = "(La configuras tú mismo siguiendo los pasos abajo)";
      const yopInstructions = `\n\n🔑 *PASOS PARA CONFIGURAR TU CLAVE:*\n1. Ve a www.yopmail.com\n2. Ingresa el correo: *${customerMail}*\n3. En la app de ${streamingName}, pide 'Olvidé mi contraseña' a ese correo.\n4. Revisa el código en Yopmail y activa tu cuenta. 📝`;
      formattedAccounts.push(`*${streamingName}*\n\nCORREO: ${correo}\nCONTRASEÑA: ${displayClave}\nPERFIL: ${perfilDisplay}${priceStr}${yopInstructions}\n\nEL SERVICIO VENCERÁ EL DÍA: ${fechaVencimiento}`);
      return;
    }

    if (isExpired) {
      displayClave = "(OCULTA PORQUE LA CUENTA ESTÁ VENCIDA)";
    }

    const isChatGptAccount = streamingName.includes('GPT') || streamingName.includes('CHATGPT');
    const chatGptSecurityNote = (isChatGptAccount && !isExpired) ? CHATGPT_2FA_SECURITY_NOTE : '';

    formattedAccounts.push(`*${streamingName}*\n\nCORREO: ${correo}\nCONTRASEÑA: ${displayClave}\nPERFIL: ${perfilDisplay}${priceStr}${chatGptSecurityNote}\n\nEL SERVICIO VENCERÁ EL DÍA: ${fechaVencimiento}`);
  });

  return formattedAccounts.join('\n\n-------------------\n\n');
}

/**
 * Identifies the selected plan from a user's natural language message.
 * @param {string} messageContent 
 * @param {Array} availablePlans 
 * @returns {Promise<number|null>} The 1-based index of the plan or null.
 */
async function parsePlanSelection(messageContent, availablePlans, currentPlatformName = '', selectedItems = []) {
  const plansText = availablePlans.map((p, i) => {
    const details = p.characteristics ? p.characteristics.join(', ') : '';
    return `${i + 1}. ${p.name} ($${p.price}): ${details}`;
  }).join('\n');

  let cartText = "";
  if (selectedItems && selectedItems.length > 0) {
    cartText = "El usuario tiene en su combo/interés actual las siguientes plataformas:\n" +
      selectedItems.map(item => {
        const planName = item.chosenPlan ? item.chosenPlan.name : "Plan por definir";
        const priceText = item.chosenPlan ? `($${item.chosenPlan.price})` : "";
        return `- ${item.platform.name}: ${planName} ${priceText}`;
      }).join('\n');
  }

  let promptTemplate = `El usuario está en el proceso de elegir un plan de la siguiente lista de opciones disponibles para la plataforma "{{PLATFORM_NAME}}":
{{PLANS_LIST}}

{{CART_LIST}}

El mensaje actual del usuario es: "{{MESSAGE_CONTENT}}"

Analiza la intención del usuario y clasifícala en uno de los siguientes sub-intents:
1. "plan_selection": El usuario está eligiendo o confirmando uno de los planes (ej. dice "la 1", "netflix 4k", "el de 18000", "el de 18 mil" o escribe un número directamente).
2. "service_doubt_or_ignorance": El usuario tiene dudas sobre los servicios, pantallas simultáneas, precios, características, expresa desconocimiento o tiene inquietudes sobre su combo/pedido (por ejemplo, si pregunta "¿Cuántas pantallas son?", "¿Las 4?", "¿Este plan incluye ambos?", "¿Qué diferencia hay?", etc.). Responde directo, claro y vendedor en 1-2 párrafos máximo.
3. "deferral_or_pause": El usuario indica que lo va a pensar, consultar con alguien (su esposa/socio/familia) o avisar después (ej. "Déjame consulto y te aviso", "Voy a consultar con mi esposa", "Luego te escribo"). Responde amablemente dejándole la puerta abierta sin presionarlo ni pedirle números de menú.
4. "other": Cualquier otro tipo de mensaje conversacional.

Si el sub-intent es "service_doubt_or_ignorance":
- Escribe una respuesta comercial (salesReply) sumamente amable, persuasiva, vendedora y directa al grano (1-2 párrafos máximo).
- Aclara de entrada la duda concreta (ej. si pregunta por pantallas de Netflix, explica claramente si es 1 pantalla/perfil a la vez) y destaca por qué le conviene activarlo con Sheerit.

Si el sub-intent es "deferral_or_pause":
- Escribe una respuesta amable (salesReply) confirmando que puede consultarlo tranquilo y escribir cuando decida para activarle el servicio al instante.

Salida esperada en formato JSON estricto:
{
    "subIntent": "plan_selection" | "service_doubt_or_ignorance" | "deferral_or_pause" | "other",
    "salesReply": string | null, // Respuesta natural para service_doubt_or_ignorance, deferral_or_pause u other. null solo en plan_selection.
    "selectedIndex": number | null // Si subIntent es "plan_selection", indica el número de la opción elegida (1, 2, 3...) o null.
}`;

  try {
    const { pool } = require('./database');
    const [rows] = await pool.query('SELECT cfg_value FROM system_configs WHERE cfg_key = "plan_selection_prompt"');
    if (rows && rows.length > 0 && rows[0].cfg_value && rows[0].cfg_value.includes('deferral_or_pause')) {
      promptTemplate = rows[0].cfg_value;
    }
  } catch (dbErr) {
    console.warn("[aiService] Error querying plan_selection_prompt from database, using default.");
  }

  const prompt = promptTemplate
    .replace(/{{PLATFORM_NAME}}/g, currentPlatformName)
    .replace('{{PLANS_LIST}}', plansText)
    .replace('{{CART_LIST}}', cartText)
    .replace('{{MESSAGE_CONTENT}}', messageContent);

  try {
    const jsonString = await callDeepSeek(prompt, "Eres un asistente de ventas de Sheerit que ayuda a resolver dudas de planes. Responde solo con JSON.", true);
    const result = JSON.parse(jsonString);
    return {
      selectedIndex: result.selectedIndex || null,
      isDeferral: result.subIntent === 'deferral_or_pause',
      isQuestion: result.subIntent === 'service_doubt_or_ignorance' || result.subIntent === 'other',
      salesReply: result.salesReply || null
    };
  } catch (error) {
    console.error("Error parsing plan selection:", error);
    return { selectedIndex: null, isDeferral: false, isQuestion: false, salesReply: null };
  }
}

/**
 * Determina si una imagen es un comprobante de pago de un banco (Nequi, Daviplata, Bancolombia, etc.)
 * @param {object} mediaData 
 * @param {string} chatHistory 
 * @returns {Promise<{isReceipt: boolean, amount: number|null, bank: string|null}>}
 */
async function isPaymentReceipt(mediaData, chatHistory = "") {
  if (!mediaData) return { isReceipt: false, amount: null, bank: null, destinationKey: null, destinationName: null };
  const mime = String(mediaData.mimeType || mediaData.mimetype || "").split(';')[0].trim().toLowerCase();
  // Solo se aceptan imágenes o documentos PDF como comprobantes de pago (excluye videos, audios, stickers, etc.)
  if (!mime.startsWith('image/') && mime !== 'application/pdf') {
    return { isReceipt: false, amount: null, bank: null, destinationKey: null, destinationName: null };
  }

  try {
    // 1. Pre-procesar la imagen con Gemini / DeepSeek Vision para extraer la descripción visual / OCR
    const imageDescription = await describeImageWithGemini(mediaData, chatHistory);
    if (!imageDescription || imageDescription.trim().length === 0) {
      console.warn("[isPaymentReceipt] ⚠️ No se pudo obtener descripción visual de la imagen (motores de visión inaccesibles).");
      return { isReceipt: false, amount: null, bank: null, destinationKey: null, destinationName: null, ocrError: true };
    }

    // Guardián inmediato: Descartar si es una pantalla de inicio de sesión, 2FA, código de verificación o Claude
    const descLower = (imageDescription || "").toLowerCase();
    const isLoginOrCodeScreen = [
      'código de inicio', 'codigo de inicio', 'código de verificación', 'codigo de verificacion',
      'código de 6 dígitos', 'codigo de 6 digitos', 'código de 4 dígitos', 'codigo de 4 digitos',
      'login code', 'verification code', 'enter the code', 'enter code', 'ingresa el código', 'ingresa el codigo',
      'enviamos un código', 'enviamos un codigo', 'enviamos a tu email', 'enviamos a tu correo',
      'por email', 'enviar email', 'ver temporalmente', 'estoy en casa', 'estoy de viaje',
      'claude', 'anthropic', 'hogar con netflix', 'actualizar hogar', 'tu tv no forma parte', 'no forma parte del hogar',
      'iniciar sesión', 'inicio de sesión', 'two-factor', '2fa', 'authenticator'
    ].some(term => descLower.includes(term));

    const hasExplicitBankPayment = ['pago realizado', 'transferencia exitosa', 'comprobante de transferencia', 'bold', 'nequi', 'daviplata', 'bancolombia'].some(term => descLower.includes(term));
    if (isLoginOrCodeScreen && !hasExplicitBankPayment) {
      let inferredCodePlatform = null;
      const hasExplicitHboBrand = descLower.includes('hbo') || descLower.includes('hbo max') || (/\bmax\b/.test(descLower) && !descLower.includes('claude'));
      const hasNetflixHouseholdCue = descLower.includes('netflix') || descLower.includes('hogar con netflix') || descLower.includes('ver temporalmente') || descLower.includes('tu tv no forma parte') || descLower.includes('no forma parte del hogar') || (descLower.includes('actualizar hogar') && !hasExplicitHboBrand) || ((descLower.includes('por email') || descLower.includes('enviar email')) && !hasExplicitHboBrand);
      if (hasNetflixHouseholdCue) {
        inferredCodePlatform = 'netflix';
      } else if (descLower.includes('disney') || descLower.includes('star+') || descLower.includes('estoy fuera de casa')) {
        inferredCodePlatform = 'disney';
      } else if (descLower.includes('claude') || descLower.includes('anthropic')) {
        inferredCodePlatform = 'claude';
      } else if (descLower.includes('prime video') || descLower.includes('amazon')) {
        inferredCodePlatform = 'amazon';
      } else if (descLower.includes('chatgpt') || descLower.includes('openai')) {
        inferredCodePlatform = 'chatgpt';
      } else if (descLower.includes('hbo') || /\bmax\b/.test(descLower)) {
        inferredCodePlatform = 'max';
      } else if (descLower.includes('apple')) {
        inferredCodePlatform = 'apple';
      } else if (descLower.includes('spotify')) {
        inferredCodePlatform = 'spotify';
      } else if (descLower.includes('youtube')) {
        inferredCodePlatform = 'youtube';
      } else if (descLower.includes('canva')) {
        inferredCodePlatform = 'canva';
      } else if (descLower.includes('paramount')) {
        inferredCodePlatform = 'paramount';
      } else if (descLower.includes('crunchyroll')) {
        inferredCodePlatform = 'crunchyroll';
      } else if (descLower.includes('vix')) {
        inferredCodePlatform = 'vix';
      } else if (descLower.includes('microsoft')) {
        inferredCodePlatform = 'microsoft';
      }

      const hasPreOtpTrigger = [
        'ver temporalmente', 'estoy de viaje', 'fuera de casa', 'actualizar hogar',
        'tu tv no forma parte', 'no forma parte del hogar', 'esta es mi cuenta',
        'puedes obtener un código', 'puedes obtener un codigo', 'obtener código', 'obtener codigo',
        'enviar código', 'enviar codigo', 'enviar correo', 'enviar email', 'por email', 'send email', 'send code'
      ].some(t => descLower.includes(t));
      const hasAwaitingCodeInput = [
        'ingresa el código', 'ingresa el codigo', 'introduce el código', 'introduce el codigo',
        'enter the code', 'enter code', 'te enviamos un código', 'te enviamos un codigo',
        'enviamos un código', 'enviamos un codigo', 'enviamos un enlace', 'código de 6 dígitos',
        'codigo de 6 digitos', 'código de 4 dígitos', 'codigo de 4 digitos', 'casilla', 'campos para'
      ].some(t => descLower.includes(t));
      const isNonOtpErrorOrPlanScreen = [
        'error', 'restricción', 'restriccion', 'no puedes unirte', 'unirte a este plan',
        'plan familiar', 'límite', 'limite', 'invitación', 'invitacion',
        'cuenta suspendida', 'suspendida', 'bloqueada',
        'gratis', 'free', 'mejorar', 'upgrade', 'cuenta vencida', 'plan expirado',
        'versión gratuita', 'version gratuita', 'aviso de cuenta vencida', 'renovar',
        'quién anda ahí', 'quien anda ahi', 'quién está ahí', 'quien esta ahi',
        'editar perfiles', 'añadir perfil', 'anadir perfil', 'agregar perfil',
        'selección de perfil', 'seleccion de perfil', 'selecciona tu perfil',
        'pantalla de perfiles', 'perfiles de usuario'
      ].some(t => descLower.includes(t));
      const hasExplicitOtpTerms = [
        'código de inicio', 'codigo de inicio', 'código de verificación', 'codigo de verificacion',
        'login code', 'verification code', 'two-factor', '2fa', 'authenticator'
      ].some(t => descLower.includes(t));
      const isConfirmedCodeScreen = (hasPreOtpTrigger || hasAwaitingCodeInput || hasExplicitOtpTerms) && !isNonOtpErrorOrPlanScreen;
      const screenStage = !isConfirmedCodeScreen ? null : ((hasPreOtpTrigger && !hasAwaitingCodeInput) ? 'pre_otp_action' : 'awaiting_code_input');

      console.log(`[isPaymentReceipt] 🛡️ Imagen descartada como comprobante (pantalla=${inferredCodePlatform || 'desconocida'}, isCodeScreen=${isConfirmedCodeScreen}, etapa=${screenStage || 'n/a'}): "${descLower.slice(0, 100)}..."`);
      return {
        isReceipt: false,
        amount: null,
        bank: null,
        destinationKey: null,
        destinationName: null,
        isCodeScreen: isConfirmedCodeScreen,
        inferredPlatform: inferredCodePlatform,
        ocrDescription: imageDescription,
        screenStage
      };
    }

    // 2. Pasar la descripción a DeepSeek para la clasificación estructurada
    let promptTemplate = `Analiza la siguiente descripción textual de una imagen/comprobante y determina si corresponde a un COMPROBANTE DE PAGO, RECIBO DE TRANSFERENCIA o CAPTURA DE PANTALLA DE UNA TRANSACCIÓN EXITOSA.
Contexto de la charla: {{CHAT_HISTORY}}

DESCRIPCIÓN DE LA IMAGEN DE PAGO:
"""
{{IMAGE_DESCRIPTION}}
"""

Debes responder en formato JSON:
{
  "isReceipt": boolean, // true si la descripción detalla claramente un recibo de banco con una transferencia exitosa.
  "isPreTransfer": boolean, // true si es una pantalla PREVIA a confirmar la transferencia (ej: "¿Cuánto vas a transferir?", botón "Transferir plata", resumen antes de enviar) y NO un comprobante final.
  "amount": number | null, // El valor numérico NETO transferido al destinatario (SIN impuesto 4x1.000 ni comisiones). En bancos como Nu que muestran "Monto total" ($22.088) + "Monto" ($22.000) + "Impuesto 4x1.000" ($88), extrae SIEMPRE el "Monto" neto (22000), NUNCA el "Monto total". Si es en COP, pon el entero (ej: 33000). Si es en USD o dólares (ej: $4.88 USD), pon 4.88 (con decimales).
  "currency": string | null, // "COP" si es en pesos colombianos, "USD" si es en dólares, etc.
  "bank": string | null, // Nombre del banco o medio detectado (Nequi, Daviplata, Bancolombia, Bre-B, Bold, etc.)
  "confidence": number, // Confianza de que es un recibo real y válido (0 a 1)
  "destinationKey": string | null, // Número exacto de la llave, cuenta, CVU, referencia de compra (ej: LNK_NZ1FCLVDYI), o destino al que se envió el dinero.
  "destinationName": string | null, // Nombre del destinatario/negocio si aparece en lugar de la llave. Ej: "SHEERIT ESTEBAN AVILA", "sheerit".
  "receiptDate": string | null, // Fecha de la transacción en formato estricto YYYY-MM-DD (ej: "2026-11-17"). null si no es legible.
  "transactionReference": string | null, // Número o código de referencia/comprobante/autorización (ej: "M27463286"). null si no aparece.
  "extractedDetails": string | null, // Detalles extra como ID de transacción o fecha/hora.
  "inferredPlatform": string | null // ¿Qué plataforma está pagando según el historial? Extrae la plataforma exacta discutida en el historial (ej: "HBO", "Netflix", "Disney", "Microsoft 365"). null si no es evidente.
}

Reglas:
- Solo marca isReceipt: true si indica una confirmación de envío/transferencia exitosa (ej: "Payment Completed", "Pago exitoso", "Transferencia realizada").
- REGLA CRÍTICA (PANTALLAS PREVIAS A TRANSFERIR): Si la captura muestra una pantalla previa antes de ejecutar el envío (ej: "¿Cuánto vas a transferir?", botón "Transferir plata", "Verifica los datos antes de enviar", "Confirmar envío" sin mensaje de "Pago realizado" / "Transferencia exitosa"), DEBES marcar "isReceipt": false, "isPreTransfer": true y "confidence": 0.
- REGLA DE MONEDA (DÓLARES / USD): Si el comprobante indica un pago en dólares o tarjeta internacional (ej: "$4.88 USD", "USD", pasarela Bold con orden en USD):
  - Pon "currency": "USD"
  - Pon "amount": el valor numérico en dólares (ej: 4.88). Queda ESTRICTAMENTE PROHIBIDO redondear 4.88 USD a 4 o 5 pesos colombianos (COP).
- REGLA CRÍTICA (PASARELA BOLD): Si el recibo muestra "Bold", "sheerit", "Payment Completed", "Purchase reference: LNK_..." o "Authorization code":
  - "isReceipt": true, "bank": "Bold", "confidence": 1.0. Es un pago 100% aprobado por pasarela.
- REGLA CRÍTICA (BANCOLOMBIA): Capturas de la app Bancolombia (incluyendo modo oscuro) que muestren "Datos de la transferencia", "Valor de la transferencia", "Producto destino" (ej: "Esteban David Avila Diagama", "Esteban Avila") corresponden a una transferencia confirmada:
  - "isReceipt": true, "bank": "Bancolombia", "confidence": 1.0.
- REGLA CRÍTICA (COMPROBANTES MODERNOS NEQUI / BRE-V CON QR): Los comprobantes de Nequi y Bre-V incluyen un código QR en la parte superior con el texto "¡Escanea este QR con Nequi para verificar tu envio al instante!" junto con "Pago realizado", "Para: Sheerit Esteban Avila", "Llave: 0087387259", "¿Cuánto?: $ ...", "Referencia: M...". ESTO ES UN COMPROBANTE DE PAGO EXITOSO Y VÁLIDO (isReceipt: true, confidence: 1.0). NUNCA lo consideres como factura pendiente ni como QR de cobro.
- REGLA CRÍTICA (IMPUESTO 4x1.000 / NU / COMISIONES): Si el comprobante desglosa "Monto total" (o "Total debitado"), "Monto" (o "Valor transferencia") e "Impuesto 4x1.000" / GMF / comisión (muy común en Nu / Nubank vía Bre-B), el campo "amount" DEBE ser estrictamente el **Monto neto transferido** (el que recibe el destinatario, ej. 22000) y NUNCA el "Monto total" con el 4x1.000 sumado (ej. 22088).
- Si indica ERROR, TRANSACCIÓN RECHAZADA o CUENTA SUSPENDIDA, marca isReceipt: false.
- REGLA CRÍTICA DE EXCLUSIÓN (LOGIN / 2FA / PANTALLA DE ACCESO O CLAUDE): Si la imagen describe un inicio de sesión, pantalla de verificación en 2 pasos (2FA), solicitud de código temporal de 6 dígitos, código enviado al email (ej: Claude, Anthropic, Netflix, Disney+, Google, OpenAI), o pantalla de error/actualizar hogar, DEBES responder con isReceipt: false, amount: null, bank: null, confidence: 0. Bajo NINGUNA circunstancia clasifiques una pantalla de login de Claude o código como comprobante de pago.
- Para 'inferredPlatform': Examina el [Historial reciente] o texto adjunto. Si el cliente menciona "office", "office 365", pon "Microsoft 365". Si el cliente habla de HBO, Netflix, Disney, pon esa plataforma exacta.`;

    try {
      const { pool } = require('./database');
      const [rows] = await pool.query('SELECT cfg_value FROM system_configs WHERE cfg_key = "payment_receipt_prompt"');
      if (rows && rows.length > 0) {
        promptTemplate = rows[0].cfg_value;
        if (!promptTemplate.includes('4x1.000')) {
          promptTemplate += `\n- REGLA CRÍTICA (IMPUESTO 4x1.000 / NU / COMISIONES): Si el comprobante desglosa "Monto total", "Monto" e "Impuesto 4x1.000" / GMF, el campo "amount" DEBE ser el Monto neto transferido (ej: 22000), NUNCA el "Monto total" con el 4x1.000 sumado (ej: 22088).`;
        }
      }
    } catch (dbErr) {
      console.warn("[aiService] Error querying payment_receipt_prompt from database, using default.");
    }

    const prompt = promptTemplate
      .replace('{{CHAT_HISTORY}}', chatHistory)
      .replace('{{IMAGE_DESCRIPTION}}', imageDescription);

    const jsonString = await callDeepSeek(prompt, "Eres un validador de comprobantes de pago bancarios.", true);
    const result = JSON.parse(jsonString);
    console.log("[PAYMENT RECEIPT DEBUG] Resultado IA (DeepSeek + Gemini) Raw:", JSON.stringify(result, null, 2));

    if (result && result.isReceipt && (!result.amount || Number(result.amount) <= 0 || (!result.destinationKey && !result.destinationName))) {
      try {
        const focusedPrompt = `Lee directamente esta imagen de comprobante de pago y extrae UNICAMENTE en JSON los campos faltantes (si algun dato no es visible, usa null):
{
  "amount": number | null,
  "currency": "COP" | "USD" | null,
  "bank": string | null,
  "destinationKey": string | null,
  "destinationName": string | null,
  "transactionReference": string | null
}
Presta especial atencion a "Valor de la transferencia", "¿Cuánto?", "Monto", "Enviado a", "Para", "Llave" y "Código de negocio" (ej: 0087387259).`;
        const retryRaw = await callGemini(focusedPrompt, "Eres un lector OCR bancario de alta precision. Responde solo JSON valido.", true, mediaData, { bypassMediaCooldown: true });
        const retryParsed = JSON.parse(retryRaw);
        console.log("[PAYMENT RECEIPT DEBUG] Reintento OCR focalizado:", JSON.stringify(retryParsed));
        if ((!result.amount || Number(result.amount) <= 0) && retryParsed.amount && Number(retryParsed.amount) > 0) {
          result.amount = Number(retryParsed.amount);
        }
        if (!result.currency && retryParsed.currency) result.currency = retryParsed.currency;
        if (!result.bank && retryParsed.bank) result.bank = retryParsed.bank;
        if (!result.destinationKey && retryParsed.destinationKey) result.destinationKey = String(retryParsed.destinationKey).trim();
        if (!result.destinationName && retryParsed.destinationName) result.destinationName = String(retryParsed.destinationName).trim();
        if (!result.transactionReference && retryParsed.transactionReference) result.transactionReference = String(retryParsed.transactionReference).trim();
      } catch (retryErr) {
        console.warn("[PAYMENT RECEIPT DEBUG] Fallo en reintento OCR focalizado:", retryErr.message);
      }
    }

    let inferred = result.inferredPlatform || null;
    if (inferred) {
      const lower = inferred.toLowerCase();
      const forbidden = ['sheerit', 'esteban', 'avila', 'store', 'nequi', 'daviplata', 'bancolombia', 'transfiya', 'ahorros', 'corriente', 'transferencia', 'pago', 'comprobante'];
      if (forbidden.some(word => lower.includes(word))) {
        inferred = null;
      }
    }

    let currency = (result.currency || 'COP').toUpperCase();
    let rawAmount = result.amount;
    let finalAmount = rawAmount;

    const detailsLower = `${result.extractedDetails || ''} ${imageDescription || ''}`.toLowerCase();
    if (currency !== 'USD' && (detailsLower.includes('usd') || detailsLower.includes('dólar') || detailsLower.includes('dolar') || detailsLower.includes('u.s. dollar'))) {
      currency = 'USD';
    }

    // En Colombia ningún pago es de menos de 100 pesos. Si un recibo dice 4, 5, 4.88, etc., es DÓLARES (USD)
    if (finalAmount !== null && finalAmount > 0 && finalAmount < 100) {
      currency = 'USD';
      // Si la IA lo redondeó a 4 o 5 pero en el texto decía $4.88
      const usdMatch = detailsLower.match(/\$?\s*(\d+[.,]\d{2})\s*usd/i) || detailsLower.match(/usd\s*\$?\s*(\d+[.,]\d{2})/i);
      if (usdMatch) {
        rawAmount = parseFloat(usdMatch[1].replace(',', '.'));
      }
    }

    // Conversión de USD a COP
    if (currency === 'USD' && rawAmount !== null) {
      finalAmount = Math.round(Number(rawAmount) * 4100);
      console.log(`[PAYMENT INTERCEPTOR] 💵 Pago en USD detectado ($${rawAmount} USD). Convertido a ~$${finalAmount} COP.`);
    }

    const isPreTransfer = result.isPreTransfer === true || (
      detailsLower.includes('transferir plata') && !detailsLower.includes('pago realizado') && !detailsLower.includes('transferencia exitosa')
    );
    const isVal = !isPreTransfer && result.isReceipt === true && ((result.confidence && result.confidence >= 0.5) || (finalAmount && finalAmount > 0));

    return {
      isReceipt: !!isVal,
      isPreTransfer: !!isPreTransfer,
      amount: finalAmount,
      rawAmount: rawAmount,
      currency: currency,
      bank: result.bank,
      destinationKey: result.destinationKey || null,
      destinationName: result.destinationName || null,
      receiptDate: result.receiptDate || null,
      transactionReference: result.transactionReference || null,
      extractedDetails: result.extractedDetails || null,
      inferredPlatform: inferred
    };
  } catch (error) {
    console.error("Error recognizing payment proof:", error);
    return { isReceipt: false, amount: null, bank: null, destinationKey: null, destinationName: null, ocrError: true, errorDetails: error.message };
  }
}

function cleanWhatsAppFormatting(text) {
  if (!text) return text;
  let formatted = text;

  // 1. Limpiar asteriscos o formato Markdown alrededor de URLs
  // e.g. **https://sheerit.co/verificar** -> https://sheerit.co/verificar
  // e.g. *https://sheerit.co/verificar* -> https://sheerit.co/verificar
  formatted = formatted.replace(/\*+(https?:\/\/[^\s*]+)\*+/gi, '$1');

  // 2. Limpiar enlaces markdown [Texto](url) -> Texto: url
  formatted = formatted.replace(/\[([^\]]+)\]\((https?:\/\/[^\)]+)\)/gi, '$1: $2');

  // 3. Convertir negrita estándar de Markdown (**texto**) a negrita de WhatsApp (*texto*)
  formatted = formatted.replace(/\**([^*]+)\*\*/g, '*$1*');

  // 4. Limpiar cualquier asterisco residual antes o después de emojis con links
  formatted = formatted.replace(/(👉\s*)\*+(https?:\/\/[^\s*]+)\*+/gi, '$1$2');

  return formatted;
}

async function generateEmpatheticFallback(messageContent, isMedia, chatHistory = "", mediaData = null, userAccounts = [], userId = null, userStates = null, precomputedMediaDescription = null, extraContext = null) {
  const quotedContextMatch = (messageContent || "").match(/\[Respondiendo a ([^\]]+)\]/i);
  if (quotedContextMatch) {
    const quotedRule = `\n[REGLA OBLIGATORIA DE CONTEXTO CITADO: El cliente está respondiendo directamente a (${quotedContextMatch[1]}). DEBES identificar la plataforma mencionada en ese estado/mensaje citado o en la imagen adjunta y responder EXCLUSIVAMENTE sobre esa plataforma, nunca asumas otra plataforma diferente como Claude.]`;
    messageContent = `${messageContent}${quotedRule}`;
    extraContext = extraContext ? `${extraContext}\n${quotedRule}` : quotedRule;
  }
  const trimmedMsg = (messageContent || "").trim();
  const lowerMsg = (messageContent || "").toLowerCase();
  const hasVisualOrMedia = Boolean(
    isMedia ||
    (mediaData && (Array.isArray(mediaData) ? mediaData.length > 0 : mediaData.data)) ||
    precomputedMediaDescription
  );
  const isOnlySymbols = trimmedMsg.length > 0 && /^[?¿!¡\s\-_.,*#@]+$/.test(trimmedMsg);
  const hasPriorHistory = Boolean(chatHistory && chatHistory.trim().length > 20 && /(Cliente|Bot|Asesor Humano)/i.test(chatHistory));

  if (isOnlySymbols && !hasVisualOrMedia && !hasPriorHistory) {
    let namePrompt = "";
    if (userStates && userId) {
      const stateData = userStates.get(userId);
      if (stateData && stateData.nombre) {
        namePrompt = ` *${stateData.nombre}*`;
      }
    }
    return {
      replyMessage: `🤖 ¡Hola${namePrompt}! Veo que respondiste con signos de pregunta o símbolos.\n\n¿Me podrías detallar en qué consiste tu duda o consulta? O si lo prefieres, elige una opción escribiendo el número correspondiente:\n\n1️⃣ *Comprar cuenta nueva*\n2️⃣ *Revisar mis credenciales*\n3️⃣ *Pagar o renovar mis cuentas*\n4️⃣ *Soporte Técnico*\n5️⃣ *Hablar con un asesor*`,
      needsEscalation: false
    };
  }

  // Si en el historial reciente aparece un Asesor Humano hablando activamente, NO interrumpir la conversación a menos que se haya forzado el bot
  const isForced = userStates && userId && (
    userStates.get(userId)?.isForceBot ||
    userStates.get(String(userId).replace('@lid', '@c.us'))?.isForceBot ||
    (userStates.get(userId)?.realPhone && userStates.get(userStates.get(userId).realPhone + '@c.us')?.isForceBot)
  );

  const isCommercialReactivation = ['tienen', 'disponible', 'precios', 'precio', 'catalogo', 'catálogo', 'comprar', 'netflix', 'disney', 'cuanto vale', 'cuánto vale'].some(kw => lowerMsg.includes(kw));
  const isPaymentMethodInquiry = /(a\s+)?d[oó]nde\s+(te\s+|se\s+)?(los\s+|las\s+|lo\s+|la\s+|el\s+dinero\s+|la\s+plata\s+)?(transfiero|pago|paso|env[ií]o|mando|consigno|deposito|giro)|a\s+qu[eé]\s+(n[uú]mero|llave|cuenta)|medios?\s*de\s*pago|datos?\s*de\s*pago|\bllave\b|\bbre-?v\b|\bbre-?b\b/i.test(lowerMsg);
  const isPaymentPromiseOrRenewal = /\b(m[aá]s\s+tarde|en\s+la\s+(tarde|noche)|ma[nñ]ana|luego|despu[eé]s|quincena|fin\s+de\s+mes)\b/i.test(lowerMsg) && /\b(renovar|renovaci[oó]n|pagar|pago|transfiero|consigno|env[ií]o|hago)\b/i.test(lowerMsg);

  if (!isForced && !isCommercialReactivation && !isPaymentMethodInquiry && !isPaymentPromiseOrRenewal && chatHistory && chatHistory.includes('Asesor Humano (Atención Manual)')) {
    const lines = chatHistory.split('\n').filter(l => l.trim().length > 0);
    const lastLinesArr = lines.slice(-5);
    const advisorLines = lastLinesArr.filter(l => l.includes('Asesor Humano (Atención Manual)'));

    if (advisorLines.length > 0 && !messageContent?.toLowerCase()?.includes('@bot') && messageContent?.trim()?.toLowerCase() !== 'menu') {
      // Verificar que el mensaje del asesor sea realmente reciente (de hoy y dentro de 120 min),
      // evitando silenciar al bot por conversaciones antiguas de días anteriores.
      const todayTag = new Date().toLocaleDateString('es-ES', { day: 'numeric', month: 'short' }).toLowerCase();
      const hasTodayAdvisorLine = advisorLines.some(l => {
        const m = l.match(/^\[([^,\]]+),/);
        return m && m[1].trim().toLowerCase() === todayTag;
      });
      const st = userStates && userId ? userStates.get(userId) : null;
      const lastHumanMs = st && st.lastHumanInteraction ? (Date.now() - st.lastHumanInteraction) : null;
      const isActiveAdvisorState = Boolean(st && st.state === 'waiting_human' && st.waiting_human_mode === 'advisor' && (lastHumanMs === null || lastHumanMs <= 120 * 60 * 1000));

      if (hasTodayAdvisorLine && (lastHumanMs === null || lastHumanMs <= 120 * 60 * 1000 || isActiveAdvisorState)) {
        console.log(`[AI Empathetic Fallback] Asesor humano reciente detectado en el historial de hoy. Silenciando bot para no interrumpir.`);
        return { replyMessage: null, needsEscalation: false, silent: true };
      } else {
        console.log(`[AI Empathetic Fallback] ℹ️ Mensaje de asesor humano en historial es antiguo (no reciente). Permitiendo respuesta del bot.`);
      }
    }
  }

  // Si no se pasaron cuentas del cliente (o llegaron vacías), intentar cargarlas en tiempo real
  // para evitar que el LLM diga incorrectamente que "no encontramos tu servicio".
  if ((!userAccounts || userAccounts.length === 0) && userId) {
    try {
      const { getAccountsByPhone } = require('./apiService');
      let resolvedPhone = null;

      // Intentar obtener el teléfono real del userState
      if (userStates) {
        const stateData = userStates.get(userId);
        if (stateData && stateData.realPhone) {
          resolvedPhone = String(stateData.realPhone).replace(/\D/g, '');
        }
      }

      // Fallback: extraer dígitos del userId
      if (!resolvedPhone) {
        const digitsFromId = String(userId).replace(/\D/g, '');
        if (digitsFromId.length >= 10 && digitsFromId.length <= 13) {
          resolvedPhone = digitsFromId;
        }
      }

      if (resolvedPhone) {
        const fetched = await getAccountsByPhone(resolvedPhone).catch(() => []);
        if (fetched && fetched.length > 0) {
          userAccounts = fetched;
          console.log(`[AI Empathetic Fallback] ✅ Cuentas cargadas en tiempo real para @${userId}: ${fetched.map(a => a.Streaming || '?').join(', ')}`);
        }
      }
    } catch (e) {
      console.warn('[AI Empathetic Fallback] No se pudieron cargar cuentas en tiempo real:', e.message);
    }
  }

  await attachFamilyInfoToAccounts(userAccounts);
  let accountSummary = summarizeAccounts(userAccounts);

  if (extraContext && extraContext.siblingProfilesText) {
    accountSummary += `\n\n${extraContext.siblingProfilesText}\n` +
      `⚠️ REGLA ESTRICTA DE PERFILES EN PANTALLA: Nunca recomiendes al cliente entrar a un perfil con nombre de otro usuario activo listado arriba (aunque no tenga candado). ` +
      `Si el perfil asignado del cliente no aparece en la foto, o el perfil DISPONIBLE/Nuevo tiene candado sin PIN registrado en el sistema, indica exactamente lo que ves en la foto y marca needsEscalation: true para que un asesor confirme el PIN o qué perfil renombrar.`;
  }

  if (userAccounts && userAccounts.length > 0) {
    const platNames = userAccounts.map(a => a.Streaming || a.streaming_platform || a.platform || '').filter(Boolean);
    if (platNames.length > 0) {
      const activeListStr = platNames.join(', ');
      accountSummary = `🎯 PLATAFORMAS CONTRATADAS PREVIAMENTE POR ESTE CLIENTE: [ ${activeListStr.toUpperCase()} ]\n` +
        `⚠️ (REGLA DE COHERENCIA Y NUEVAS COMPRAS: Las plataformas listadas arriba son servicios previamente registrados en el historial del cliente. Si el cliente consulta o reporta fallas sobre sus cuentas existentes, habla de esas cuentas. SIN EMBARGO, si el cliente menciona que acaba de comprar, pagar o adquirir una plataforma DIFERENTE (o si tiene una orden web en curso), Queda TERMINANTEMENTE PROHIBIDO decirle "en nuestro sistema tu cuenta solo tiene X servicio" o invalidar su compra. Un cliente puede comprar productos nuevos en cualquier momento. Tampoco digas "no vendemos planes de 3 meses", ya que en la tienda web de Sheerit los clientes pueden adquirir combos y trimestres pagados por adelantado).\n\n` +
        accountSummary;
    }
  }

  // Inyectar compras web pendientes si existen
  try {
    const rawId = userId ? String(userId) : "";
    const cleanPhone = rawId.replace(/\D/g, "");
    if (cleanPhone.length >= 10) {
      const { checkPendingWebSaleForPhone } = require('./billingService');
      const pendingSale = await checkPendingWebSaleForPhone(cleanPhone);
      if (pendingSale) {
        const pendingWebSaleText = `🛒 ORDEN DE COMPRA WEB RECIENTE DETECTADA (sheerit.co):
- Orden: ${pendingSale.order_id}
- Plataforma comprada: ${pendingSale.platformName}
- Valor: $${Number(pendingSale.amount || 0).toLocaleString('es-CO')} COP
- Fecha: ${pendingSale.createdAt}
⚠️ ATENCIÓN: El cliente acaba de registrar esta compra en la web de Sheerit. Si pregunta por su compra, entrega, activación o comprobante, RECONOCE DE INMEDIATO este pedido. Queda TERMINANTEMENTE PROHIBIDO decirle que no existe o limitarlo a sus servicios anteriores.\n\n`;
        accountSummary = pendingWebSaleText + accountSummary;
      }
    }
  } catch (pErr) { }
  const platformDocs = await getPlatformKnowledge();
  const wisdomData = await getWisdomKnowledge();
  const supportDocs = await getSupportKnowledge();

  const { isSupportOpen, getSupportScheduleConfig, getQueuePosition, getDynamicSupportSchedule } = require('./supportScheduleService');
  const supportStatus = await isSupportOpen();
  const queuePos = (userId && userStates) ? getQueuePosition(userId, userStates) : null;
  const supportScheduleConfig = getSupportScheduleConfig();
  const dynamicSchedule = await getDynamicSupportSchedule();

  const platformContext = summarizePlatformKnowledge(platformDocs);
  const wisdomContext = summarizeWisdom(wisdomData, dynamicSchedule);
  const supportContext = summarizeSupportKnowledge(supportDocs);

  const { getActiveIncidentsText, getSpecificAccountsIncidentsText } = require('./availabilityService');
  const activeIncidents = getActiveIncidentsText();
  const specificAccountIncidents = getSpecificAccountsIncidentsText(userAccounts);

  const supportStatusText = `
ESTADO ACTUAL DEL SOPORTE HUMANO EN ESTE MOMENTO (según Turnos Reales en Pagos y Horarios):
- Horario Oficial de Atención de Asesores: ${dynamicSchedule.fullScheduleSummary}.
- Horario de Atención de Hoy: ${dynamicSchedule.todaySchedule}.
- Asesores programados para hoy: ${dynamicSchedule.todayAdvisorsText}${dynamicSchedule.todayShiftsDetail ? ' [' + dynamicSchedule.todayShiftsDetail + ']' : ''}.
- Asesor(es) actualmente en turno en este momento: ${dynamicSchedule.currentAdvisorsText}.
- Próximo turno de atención si está cerrado: ${dynamicSchedule.nextOpeningText}.
- Estado del Canal de Soporte Humano: ${supportStatus.open ? 'ONLINE / ABIERTO' : 'OFFLINE / CERRADO'}
- Contexto del Estado: ${supportStatus.reason}
- Mensaje Fuera de Horario: "${supportScheduleConfig.offline_message}"
${queuePos ? `- Turno actual del cliente en la cola de espera: #${queuePos}\n` : ''}

REGLAS DE ATENCIÓN DE SOPORTE HUMANO:
1. Cuando menciones o recuerdes el horario de atención humana a un cliente, usa OBLIGATORIAMENTE el Horario Oficial de Atención (${dynamicSchedule.fullScheduleSummary}) y los asesores reales programados. Si el cliente escribe antes de que abra el soporte, infórmale con amabilidad que un asesor lo atenderá ${dynamicSchedule.nextOpeningText}. Queda TERMINANTEMENTE PROHIBIDO inventar o mencionar horarios fijos u obsoletos (como "10:00 AM" o "4:00 PM") que no coincidan con la programación real de turnos.
2. Si mencionas o te refieres al asesor o equipo de soporte, refiérete al equipo de asesores o menciona únicamente los asesores reales programados para hoy (${dynamicSchedule.todayAdvisorsText}). Queda TERMINANTEMENTE PROHIBIDO inventar nombres de personas que no estén en la lista de asesores programados.
3. Incluso si el soporte humano está OFFLINE/CERRADO, **NUNCA** abras ni bloquees una consulta de soporte recitando el horario de atención. Intenta SIEMPRE resolver primero el problema (guía paso a paso, credenciales, instrucciones de Hogar/2FA, o pide una foto/captura de pantalla si aún no la envió). Menciona brevemente en una sola frase al final cuándo regresan los asesores (${dynamicSchedule.nextOpeningText}) ÚNICAMENTE si el usuario preguntó explícitamente por el horario/un humano o si estás escalando (\`[ESCALAR]\`) tras confirmar que requiere intervención manual.
4. Si el soporte está ONLINE/ABIERTO y el cliente SOLICITÓ explícitamente hablar con un asesor, menciónale amablemente que un asesor lo atenderá muy pronto (${dynamicSchedule.currentAdvisorsText !== 'Ninguno en este momento' ? 'asesor en turno: ' + dynamicSchedule.currentAdvisorsText : 'un asesor se conectará en unos minutos'}).
5. ⛔ PROHIBICIÓN DE IMPONER TURNOS O ESCALAMIENTOS EN VENTAS O CONSULTAS: En preguntas comerciales, dudas de catálogo o preguntas generales sobre plataformas, NUNCA digas "dejo tu caso con un asesor" ni impongas turnos de cola (#1, #2...). Ofrece la opción de hablar con un asesor únicamente como una ALTERNATIVA OPCIONAL si el cliente así lo desea.
6. Nunca listes turnos pasados ni horas de almuerzo/descanso individuales de los asesores salvo que el usuario pregunte explícitamente por el detalle de turnos de hoy.
`;

  const template = await getSystemPromptTemplate();

  let paymentLines = [];
  try {
    const { getPaymentConfig } = require('./paymentConfigService');
    const config = getPaymentConfig();
    for (const [key, method] of Object.entries(config)) {
      if (method.enabled) {
        if (method.sub_methods) {
          const activeSubs = method.sub_methods.filter(s => s.enabled);
          activeSubs.forEach(sub => {
            paymentLines.push(`- ${method.label} (${sub.label}): Valor/Número \`${sub.value}\` (${sub.automatic ? 'AUTOMÁTICO ⚡' : 'VERIFICACIÓN MANUAL'})`);
          });
        } else {
          paymentLines.push(`- ${method.label}: ${method.description.replace(/\n/g, ' ')} (${method.automatic ? 'AUTOMÁTICO ⚡' : 'VERIFICACIÓN MANUAL'})`);
        }
      }
    }
  } catch (err) {
    console.error("Error building dynamic paymentContext for AI fallback:", err.message);
  }

  const paymentContext = `
MÉTODOS DE PAGO DE LA EMPRESA (Reales y Oficiales actualmente ACTIVOS):
${paymentLines.length > 0 ? paymentLines.join('\n') : '- Llave Bre-V: 0087387259'}
- Pasarela Web Oficial Bold (Tarjeta de Crédito/Débito Internacional Visa/Mastercard, PSE y Nequi): Pago directo en línea en https://sheerit.co/ (para streaming/IA) o pulsando el botón "Pagar en Línea (Tarjeta / PSE)" en https://sheerit.co/software (para planes Bot WhatsApp IA). Convierte automáticamente desde cualquier moneda (MXN, USD, EUR, CLP, PEN, etc.) a COP con activación inmediata ⚡.

INSTRUCCIÓN DE SEGURIDAD ABSOLUTA:
Promociona ÚNICAMENTE los métodos de pago listados arriba que estén ACTIVOS. Queda estrictamente prohibido inventar o sugerir otros números de cuenta, transferencias SWIFT/remesas o Llaves no listadas. Para pagos desde el extranjero (México, EE. UU., España, Chile, Perú, etc.) o con tarjeta de crédito/débito, ofrece SIEMPRE la Pasarela Web Oficial Bold (https://sheerit.co/software para el Bot o https://sheerit.co/ para streaming) y NUNCA ofrezcas Nequi, Daviplata, Bancolombia ni Bre-V como si funcionaran fuera de Colombia.
`;

  let mediaDescription = (precomputedMediaDescription && typeof precomputedMediaDescription === 'string') ? precomputedMediaDescription.trim() : "";
  let isAudioMedia = false;
  if (isMedia && mediaData) {
    try {
      const mime = (mediaData.mimeType || "").toLowerCase();
      if (mime.startsWith('audio/')) {
        isAudioMedia = true;
        if (!mediaDescription) {
          mediaDescription = await transcribeAudioWithGemini(mediaData);
        }
        if (mediaDescription) {
          console.log(`[AI Fallback Audio] Transcripción de nota de voz: "${mediaDescription}"`);
          messageContent = messageContent ? `${messageContent} (Nota de voz: ${mediaDescription})` : mediaDescription;
        }
      } else if (!mediaDescription) {
        mediaDescription = await describeImageWithGemini(mediaData, chatHistory, accountSummary);
      }
    } catch (e) {
      console.error("Error generating media description in fallback:", e);
    }

    // Si el usuario envió una imagen pero falló su procesamiento visual en todos los modelos (Gemini y DeepSeek)
    if (!isAudioMedia && (!mediaDescription || mediaDescription.trim().length === 0)) {
      console.warn(`[AI Fallback Media] ⚠️ No se pudo procesar la imagen enviada por @${userId || 'cliente'}. Solicitando descripción en texto.`);
      return {
        replyMessage: "🤖 En este momento no pude visualizar tu imagen correctamente. ¿Podrías indicarme por texto qué mensaje o error te aparece en pantalla o qué necesitas? Con gusto te ayudo de inmediato. 😊",
        needsEscalation: false
      };
    }
  }

  // Detección de reclamo sobre cuenta aún en garantía (vigente)
  const isDropReport = ['publicidad', 'anuncio', 'anuncios', 'se cayo', 'se cayó', 'cancelada', 'cancelaron', 'me saco', 'me sacó'].some(k => lowerMsg.includes(k));
  const isAdOrYoutubeReport = ['publicidad', 'anuncio', 'anuncios', 'youtube'].some(k => lowerMsg.includes(k));

  let warrantyNotice = "";
  if ((isDropReport || isAdOrYoutubeReport) && userAccounts && userAccounts.length > 0) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const validAccounts = userAccounts.filter(acc => {
      const vencStr = acc.Vencimiento || acc.vencimiento || acc.deben || acc.Deben || "";
      if (!vencStr) return false;
      const parsedDate = new Date(vencStr);
      return !isNaN(parsedDate.getTime()) && parsedDate >= today;
    });

    if (validAccounts.length > 0) {
      const hasValidYoutubeOwner = validAccounts.some(acc =>
        String(acc.Streaming || acc.Plataforma || acc.plataforma || '').toUpperCase().includes('YOUTUBE OWNER')
      );
      if (hasValidYoutubeOwner && isAdOrYoutubeReport) {
        warrantyNotice = `\n⚠️ *ALERTA DE GARANTÍA VIGENTE (YOUTUBE OWNER):* El cliente reporta anuncios en una cuenta *YOUTUBE OWNER* que está VIGENTE y PAGADA ($0 COP, prohibido cobrarle o venderle renovaciones). NUNCA asumas que la suscripción se venció ni hables de "nueva invitación" solo por ver un anuncio: en Smart TV o celular casi siempre ocurre porque se cerró sesión o quedó otro correo abierto. PRIMERO entrégale su correo y contraseña exactos de \`SERVICIOS ACTUALES DEL CLIENTE\`, indícale entrar en YouTube (*Perfil / Cambiar cuenta / Cerrar sesión y volver a iniciar con ese correo Owner*) y pídele foto de *Cuentas / Membresías* mostrando el correo conectado ANTES de usar [ESCALAR].\n`;
      } else {
        warrantyNotice = `\n⚠️ *ALERTA DE GARANTÍA VIGENTE:* El cliente está reportando una caída/anuncios en un servicio que aún está VIGENTE y PAGADO (su fecha de vencimiento es posterior a hoy). Queda ESTRICTAMENTE PROHIBIDO pedirle dinero o venderle renovaciones. Su servicio está en garantía ($0 COP). Primero verifica/confirma qué correo tiene conectado en la app/TV antes de afirmar una caída definitiva; si confirma el correo correcto y persiste la falla del proveedor, discúlpate, agrega OBLIGATORIAMENTE la etiqueta [ESCALAR] al final de tu respuesta y confirma que soporte lo revisará gratis.\n`;
      }
    }
  }

  let customerPhone = "";
  if (userId) {
    const cleanDigits = userId.replace(/\D/g, '');
    const isLid = userId.includes('@lid') || cleanDigits.length > 12 || (!cleanDigits.startsWith('57') && cleanDigits.length > 10);
    if (userStates && userStates.get(userId) && userStates.get(userId).realPhone) {
      customerPhone = String(userStates.get(userId).realPhone).replace(/\D/g, '');
    } else if (userAccounts && userAccounts.length > 0) {
      for (const acc of userAccounts) {
        const p = String(acc.numero || acc.Numero || acc.telefono || acc.Telefono || acc.celular || '').replace(/\D/g, '');
        if (p && p.length >= 10 && p.length <= 13) {
          customerPhone = p;
          break;
        }
      }
    } else if (!isLid && cleanDigits.length >= 10 && cleanDigits.length <= 12) {
      customerPhone = cleanDigits;
    }
  }

  const isValidPhone = customerPhone && customerPhone.length >= 10 && customerPhone.length <= 13;
  const verificationLink = isValidPhone
    ? `https://sheerit.co/verificar?tel=${customerPhone}`
    : `https://sheerit.co/verificar`;

  const combinedForRouting = `${messageContent || ''} ${chatHistory || ''}`.toLowerCase();
  const isForeignPhone = Boolean(
    customerPhone &&
    !customerPhone.startsWith('57') &&
    !/^3\d{9}$/.test(customerPhone) &&
    customerPhone.length >= 10
  );
  const mentionsForeignCountry = /\b(m[eé]xico|mexican[oa]s?|ecuador|per[uú]|chile|argentina|espa[nñ]a|usa|estados\s+unidos|panam[aá]|costa\s+rica|rep[uú]blica\s+dominicana|otro\s+pa[ií]s|fuera\s+de\s+colombia|extranjero|no\s+existe\s+esa\s+opci[oó]n|pesos\s+mexicanos|mxn|d[oó]lares|usd|tarjeta\s+de\s+cr[eé]dito|tarjeta\s+internacional)\b/i.test(combinedForRouting);
  const isInternationalPaymentContext = isForeignPhone || mentionsForeignCountry;

  const isSaasBotInquiry = /\b(sheerit\.co\/software|configur[eé]\s+mi\s+plan|pro\s+tiendas|negocio\s+esencial|scale\s*&?\s*multiagente|amarra\w*\s+la\s+api|amarrado\s+a\s+ustedes|crm|riesgo\s+de\s+baneo|instalar\s+(?:un|el|ese)\s+bot|c[oó]mo\s+funciona\s+(?:lo\s+del\s+|el\s+)?bot|bot\s+(?:para\s+|de\s+)?(?:negocios?|tiendas?|ventas?|whatsapp\s+ia))\b/i.test(combinedForRouting)
    || (/\b(bot|bog)\b/i.test(lowerMsg) && /\b(funciona|precio|plan|api|crm|qr|baneo|demo|instalar|comprar|adquirir)\b/i.test(combinedForRouting));

  let contextualDirectives = "";
  if (isSaasBotInquiry) {
    contextualDirectives += `\n\n🚨 ALERTA CONTEXTUAL PRIORITARIA (CONSULTA DE BOT WHATSAPP IA): El cliente pregunta por el funcionamiento/compra de nuestro Bot de WhatsApp IA. Responde SIEMPRE presentando primero el **Bot WhatsApp IA para Negocios y Tiendas** en https://sheerit.co/software (Negocio Esencial $60.000/mes, Pro Tiendas & Audios $90.000/mes con audios humanos + imágenes + 1 módulo gratis, Scale & Multiagente $140.000/mes; conexión por QR en su propio número sin amarrar la API a Meta ni a ningún CRM, demo gratis de 20 mensajes y pago en línea con Tarjeta/PSE o Bre-V en https://sheerit.co/software). NO ofrezcas el Bot Personal ($10.000/$20.000) salvo que pida explícitamente solo recordatorios personales propios.`;
  }
  if (isInternationalPaymentContext) {
    contextualDirectives += `\n\n🌎 ALERTA CONTEXTUAL DE PAGO INTERNACIONAL / TARJETA: El cliente está fuera de Colombia (ej. México) o solicita pago con tarjeta. QUEDA TERMINANTEMENTE PROHIBIDO sugerirle Llave Bre-V, Nequi, Daviplata o transferencias SWIFT. Indícale pagar directamente en línea con **Tarjeta de Crédito/Débito Internacional (Visa/Mastercard)** pulsando el botón **"Pagar en Línea (Tarjeta / PSE)"** en https://sheerit.co/software (si es plan del Bot) o en https://sheerit.co/ (si es streaming/IA); Bold convierte automáticamente desde su moneda local a COP y recibe su activación al instante.`;
  }

  let ragContext = "";
  try {
    const { searchKnowledge, formatRagContext } = require('./ragKnowledgeService');
    const queryForRag = `${messageContent || ''} ${mediaDescription || ''}`.trim();
    if (queryForRag) {
      const ragResults = await searchKnowledge(queryForRag, 3);
      ragContext = formatRagContext(ragResults);
    }
  } catch (ragErr) {
    console.error("[RAG Fallback Error]:", ragErr.message);
  }

  // 1. Instrucción de sistema invariante (Optimizado para DeepSeek y Gemini Prompt Caching con 90% de descuento)
  const systemInstruction = `Eres "${wisdomData?.company_info?.assistant_name || "Asistente"}", el experto de "${wisdomData?.company_info?.name || "Sheerit Store"}".
Tu objetivo es ser un vendedor servicial, empático y resolutivo.

SABIDURÍA Y POLÍTICAS DE LA EMPRESA:
${wisdomContext}
${paymentContext}${activeIncidents ? "\n" + activeIncidents : ""}${supportStatusText}

GUÍA DE FUNCIONAMIENTO Y PRECIOS:
${platformContext}

CONTEXTO DE SOPORTE TÉCNICO (PROBLEMAS COMUNES):
${supportContext}

INSTRUCCIONES DE RESPUESTA:
1. **Brevedad Extrema (REGLA DE ORO)**: Tus respuestas deben ser MUY CORTAS y directas al grano (1 o 2 párrafos máximo). A los clientes no les gusta leer textos largos.
2. **Personalidad**: Sé amable, usa emojis. NUNCA uses frases excesivamente positivas si hay problemas. No seas exageradamente empático ni pidas disculpas una y otra vez en el mismo párrafo.
3. **Manejo de Fechas**: Fíjate bien en la FECHA ACTUAL DEL SISTEMA (Día, Mes, Año). No confundas meses ni calcules mal si una suscripción está vencida.
4. **Agrupación de Mensajes**: Si el usuario envió varios mensajes seguidos como "Hola", "Me sacó", "¿Por qué?", respóndele a TODOS ellos en una sola respuesta unificada y concisa. NO copies ni pegues lo que el usuario dijo al principio de tu respuesta.
5. **Spotify y Precios**:
    - Las cuentas que proveemos nosotros (cuenta nueva, renovación estándar y Spotify Owner) valen **$8.000 COP**.
    - ÚNICAMENTE si el cliente tiene o solicita 'Personal (Tu Correo)' (activación sobre su propio correo personal), vale **$10.000 COP**.
6. **Soporte Técnico e Imágenes (REGLA OBLIGATORIA)**:
    - Queda ESTRICTAMENTE PROHIBIDO pedir una foto o captura de pantalla si el usuario YA envió una imagen o foto. Si el usuario ya envió foto o si se niega, NUNCA se la pidas de nuevo.
    - Si el cliente reporta un inconveniente técnico (ej: no puede crear un perfil, no puede entrar, le sale un error) y aún NO ha enviado foto ni detalle de qué aparece en pantalla, y no es resoluble en 1 paso directo: SIEMPRE intenta guiarlo y pídele amablemente una **foto o captura de pantalla** de lo que le aparece en pantalla para ayudarle a resolverlo de inmediato (SIN escalar con \`[ESCALAR]\` y SIN recitar horarios de atención).
    - Si el usuario indica que su sesión se cerró, o pide sus datos de ingreso, o reporta una duda de credenciales: PROPORCIÓNALE sus credenciales activas del inventario para que vuelva a iniciar sesión. Resuelve el caso de forma inteligente. Únicamente si el cliente indica explícitamente que ya probó los datos y persisten las fallas o requiere reasignación manual, agrega la etiqueta [ESCALAR] al final de tu mensaje.
7. **Códigos y Verificación de Hogar Netflix (REGLA OBLIGATORIA)**:
    - Si el cliente solicita su código de verificación o envía una foto de la pantalla de "Actualizar Hogar con Netflix", "Confirmar Hogar" o "Código de acceso":
    - Indícale de forma directa y clara ingresar a nuestro portal oficial: https://sheerit.co/actualizar (o https://sheerit.co/verificar).
    - NUNCA inventes códigos de ejemplo, ni des enlaces rotos, ni le digas al cliente que busque en páginas externas.
8. **Credenciales**: Si el usuario pregunta por sus datos, correo, clave o dice "no me han llegado las cuentas", recuérdale amablemente que siempre puede pedirlas poniendo el número 2 o diciéndolo directamente (ej: "regálame mis credenciales").
9. **Catálogo y Precios**: Si el usuario pide el catálogo completo, el listado de precios, o preguntar "qué servicios tienen", NO le escribas una lista larga. Dile amablemente que puede ver todos nuestros servicios y precios actualizados en nuestra página web oficial: https://sheerit.co/ 🌐
10. **ANÁLISIS VISUAL INTELIGENTE + RAG + SENTIDO COMÚN (CAPTURAS DE PANTALLA)**:
    - Cuando el cliente envíe una imagen/captura de pantalla, analiza con **sentido común práctico** lo que muestra la descripción OCR, compáralo con sus datos reales en \`SERVICIOS ACTUALES DEL CLIENTE\` y combínalo con el \`CONTEXTO DE SOPORTE TÉCNICO\` / RAG, incluso si la pantalla exacta no aparece literal en el RAG.
    - **Error de contraseña o inicio de sesión (Disney+, Netflix, Max, Prime, etc.)**: Compara el correo/contraseña que se ve en la captura contra sus credenciales vigentes en \`SERVICIOS ACTUALES DEL CLIENTE\`. Si hay diferencia o posible error de tipeo (mayúsculas/espacios), indícale su correo y contraseña vigentes. Además, **fíjate en las opciones visibles en la misma pantalla**: si la app ofrece un enlace o botón como *"¿Problemas para iniciar sesión? Enviar un código de acceso único"* / *"Iniciar con código"*, explícale el paso a paso claro (1. Verificar clave exacta, 2. Si persiste, tocar esa opción para enviar código, 3. Escribir aquí *"ya envié el código"* para entregárselo al instante). NO escales a humano todavía salvo que el cliente confirme que ya lo intentó y sigue fallando.
    - **Pantallas de Hogar / Viaje / Ver temporalmente en TV (Netflix, Disney+)**: No es que la clave esté mal. Guía paso a paso qué botón presionar con el control remoto (Disney+: *"Estoy fuera de casa"* / *"Actualizar Hogar"* -> *"Enviar código"*; Netflix: *"Ver temporalmente"* / *"Esta es mi cuenta"* / *"Actualizar Hogar"* -> *"Enviar correo/código"*) y dile que apenas envíe el código nos escriba *"código"* (o use https://sheerit.co/actualizar en Netflix). NO escales.
    - **Pantallas de selección de perfil**: Si ves un perfil llamado *DISPONIBLE* o *LIBRE*, indícale usar y renombrar ese con su nombre. Si no hay *DISPONIBLE*/*LIBRE*, indícale crear un perfil con su nombre (botón *"+"* / *"Añadir perfil"*) sin tocar perfiles de otros clientes activos. Si reporta límite máximo de perfiles y no le deja crear uno nuevo, **NO le prometas cambio de cuenta nueva**: pídele una foto de los perfiles (si aún no la envió) para indicarle cuál perfil de un ex-cliente puede editar y renombrar, y solo agrega \`[ESCALAR]\` si ya envió la foto y no es obvio cuál usar.
    - **Pantallas de "Renovar / Tus beneficios terminaron / Error de pago del proveedor / Cuenta suspendida"**: Revisa la vigencia en \`SERVICIOS ACTUALES DEL CLIENTE\`. Si su cuenta está **VIGENTE**, tranquilízalo (tiene garantía total $0 COP), adviértele **NO ingresar ninguna tarjeta personal ni presionar actualizar pago**, y agrega \`[ESCALAR]\` al final para que soporte lo reactive/reasigne. Si su cuenta está **VENCIDA**, infórmale amablemente que su suscripción venció y puede renovarla escribiendo *"renovar"* o en https://sheerit.co/.
    - **Cuándo escalar (\`[ESCALAR]\`)**: Agrega \`[ESCALAR]\` al final SOLO cuando el problema realmente requiera intervención manual (cuenta caída/suspendida en garantía, fallo de pago del proveedor en cuenta vigente, límite de pantallas/perfiles, o si el cliente ya intentó el paso a paso y sigue fallando). Si el cliente puede resolverlo siguiendo tus pasos, NO agregues \`[ESCALAR]\`.
11. **Bot WhatsApp IA para Negocios vs. Bot Personal (REGLA ESTRICTA)**:
    - Ante **CUALQUIER** pregunta general o técnica sobre *"el bot"*, *"cómo funciona el bot"*, *"API"*, *"amarrar el número"*, *"QR"*, *"CRM"*, *"baneo"*, *"catálogo"*, *"audios"* o *"tiendas"*, presenta **SIEMPRE PRIMERO** el **Bot WhatsApp IA para Negocios y Tiendas** (https://sheerit.co/software): **Negocio Esencial** ($60.000/mes · 500 msgs IA), **Pro Tiendas & Audios** ($90.000/mes · 1.200 msgs, audios humanos + imágenes + 1 módulo gratis como Pagos OCR) y **Scale & Multiagente** ($140.000/mes · 3.000 msgs + 3 módulos gratis).
    - Explica claramente que se conecta escaneando QR con su propio WhatsApp, **nunca amarra el número a Meta API ni a un CRM** (si cancela sigue usando su WhatsApp normal), e incluye demo gratis de 20 mensajes y botón directo para pagar en línea con Tarjeta/PSE en https://sheerit.co/software.
    - **PROHIBIDO** asumir u ofrecer el Bot Personal ($10.000/$20.000 solo texto) cuando pregunten cómo funciona el bot o mencionen API/CRM/negocio/clientes, salvo que el cliente pida explícitamente recordatorios personales propios. En consultas ambiguas, explica el Bot para Negocios y menciona máximo en 1 frase corta al final que también hay versión personal solo para recordatorios propios desde $10.000.
12. **YouTube / YouTube Owner en Smart TV (Anuncios y No-Bucle)**:
    - Si un cliente con **YouTube Owner** reporta anuncios en un TV o celular (incluso si envía foto de un anuncio donde NO se vea el correo conectado), **NUNCA** asumas que la suscripción venció ni hables de "nueva invitación". Primero entrégale su correo y contraseña vigentes de \`SERVICIOS ACTUALES DEL CLIENTE\` para que verifique en *Perfil / Cambiar cuenta* del Smart TV (o cierre sesión y vuelva a ingresar con ese correo Owner). Solo escala con \`[ESCALAR]\` si confirma con foto de *Cuentas / Membresías* que sí está en ese correo exacto y sigue viendo anuncios.
    - Queda **TERMINANTEMENTE PROHIBIDO** ofrecer Netflix, Disney+, Prime Video o Spotify como reemplazo provisional de YouTube, **PROHIBIDO** inventar que "las ventas de YouTube están suspendidas", y **PROHIBIDO** repetir en bucle el mismo horario ("mañana a las 9:00 AM") cuando el cliente ya expresó frustración.
13. **Prime Video (Prohibido inventar activación manual)**:
    - **Prime Video (Amazon)** es una cuenta con correo y contraseña de entrega automática/inmediata (con código OTP por correo si lo pide). Queda **TERMINANTEMENTE PROHIBIDO** decir que "el acceso de Prime Video lo gestiona directamente un asesor" o que "requiere vincular tu dispositivo manualmente". Si el cliente reporta que le falta el acceso de Prime Video, entrégale sus credenciales activas de \`SERVICIOS ACTUALES DEL CLIENTE\` o, si pagó un combo y no figura entre sus cuentas activas, agrega \`[ESCALAR]\` indicando que falta entregar Prime Video de su combo pagado sin inventar requisitos técnicos falsos.
14. **Pagos desde el Exterior (México u otros países) y Planes de Bot SaaS (\`sheerit.co/software\`)**:
    - Si el cliente está **fuera de Colombia** (número distinto de \`+57\` como México \`+52\`, EE. UU., Chile, España, Perú, etc., o dice ser de otro país) o pide pagar con **tarjeta de crédito/débito**: **QUEDA TERMINANTEMENTE PROHIBIDO** ofrecer \`Llave Bre-V\`, \`Nequi\`, \`Daviplata\`, \`Bancolombia\` o inventar transferencias SWIFT/remesas. Indícale siempre pagar en línea con **Tarjeta Internacional (Visa/Mastercard)** pulsando el botón **"Pagar en Línea (Tarjeta / PSE)"** dentro de https://sheerit.co/software (planes del Bot) o en https://sheerit.co/ (streaming/IA), explicando que el cobro convierte automáticamente desde su moneda local y recibe su activación/código al instante por WhatsApp.
    - Si el cliente envía *"Configuré mi plan en https://sheerit.co/software"* desde Colombia, dale 2 opciones claras: 1) **Llave Bre-V \`0087387259\`** (sin recargo de pasarela, enviando el comprobante aquí) o 2) Botón **"Pagar en Línea (Tarjeta / PSE)"** directamente en https://sheerit.co/software.`;

  // 2. Prompt dinámico del usuario (variables únicas por cliente/mensaje)
  const userPrompt = `SERVICIOS ACTUALES DEL CLIENTE:
${accountSummary || "Ninguno registrado actualmente."}${specificAccountIncidents ? "\n" + specificAccountIncidents : ""}${warrantyNotice ? "\n" + warrantyNotice : ""}${contextualDirectives}

ENLACE DE VERIFICACIÓN PERSONALIZADO:
${verificationLink}${ragContext ? "\n\nCONOCIMIENTO RAG RELEVANTE PARA ESTE CASO:\n" + ragContext : ""}

CONTEXTO DE LA CONVERSACIÓN:
${chatHistory || "No hay mensajes previos."}

MENSAJE ACTUAL DEL CLIENTE:
"${messageContent}"
${isMedia ? (isAudioMedia ? `[El cliente envió una NOTA DE VOZ (audio). Lo que dijo fue: "${mediaDescription}". Responde directamente a lo que dice el cliente en su audio. Queda TERMINANTEMENTE PROHIBIDO decir "veo que adjuntaste una imagen" o asumir que es una foto.]` : `[El usuario envió una imagen/archivo. Descripción visual de la imagen extraída por OCR: ${mediaDescription}]`) : ""}`;

  try {
    const response = await callDeepSeek(userPrompt, systemInstruction, false);
    let replyText = cleanWhatsAppFormatting(response.trim());

    if (isValidPhone) {
      replyText = replyText.replace(/https:\/\/sheerit\.co\/(verificar|actualizar|hogar)(?:\?tel=[^\s\)\*\"'>]*)?/g, `https://sheerit.co/verificar?tel=${customerPhone}`);
    } else {
      replyText = replyText.replace(/https:\/\/sheerit\.co\/(verificar|actualizar|hogar)(?:\?tel=[^\s\)\*\"'>]*)?/g, `https://sheerit.co/verificar`);
    }

    replyText = cleanWhatsAppFormatting(replyText);

    // Si la IA devolvió una respuesta vacía o insuficiente, evitar enviar únicamente el emoji 🤖
    const textWithoutBot = replyText.replace(/🤖/g, '').trim();
    if (!textWithoutBot || textWithoutBot.length < 3) {
      console.warn("[AI Fallback] ⚠️ DeepSeek/Gemini devolvió respuesta vacía o insuficiente:", response);
      const nameStr = (userStates && userId && userStates.get(userId)?.nombre) ? ` *${userStates.get(userId).nombre}*` : "";
      return {
        replyMessage: `🤖 ¡Hola${nameStr}! Qué gusto saludarte. ¿En qué te podemos colaborar hoy? Cuéntame qué servicio buscas o en qué te puedo ayudar. 😊🎬`,
        needsEscalation: false
      };
    }

    if (!replyText.includes('🤖')) {
      replyText += ' 🤖';
    }

    let needsEscalation = false;
    if (replyText.includes('[ESCALAR]')) {
      needsEscalation = true;
      replyText = replyText.replace(/\[ESCALAR\]/g, '').trim();
      if (!replyText.includes('🤖')) {
        replyText += ' 🤖';
      }
    }

    return {
      replyMessage: replyText,
      needsEscalation: needsEscalation
    };
  } catch (error) {
    console.error("Error in generateEmpatheticFallback:", error.message);
    const low = (messageContent || "").toLowerCase();
    const isCommercial = ['precio', 'precios', 'cuanto', 'cuánto', 'vale', 'cuesta', 'catalogo', 'catálogo', 'planes', 'comprar', 'netflix', 'disney', 'max', 'hbo', 'spotify', 'youtube', 'amazon', 'pantalla', 'pantallas', 'cuenta', 'cuentas'].some(k => low.includes(k));

    if (isCommercial) {
      return {
        replyMessage: "🤖 ¡Hola! Puedes consultar todos nuestros precios actualizados, disponibilidad de pantallas y realizar tu compra directamente en nuestra página web: https://sheerit.co/ 🌐\n\nSi deseas adquirir un servicio específico, por favor indícame cuál te interesa o escribe *1* para iniciar tu compra.",
        needsEscalation: false
      };
    }

    return {
      replyMessage: "¡Hola! He notificado a tu asesor para que te ayude con este caso específico. Dame unos minutos. 🤖",
      needsEscalation: true
    };
  }
}

async function detectInitialIntent(messageContent, chatHistory = "", mediaData = null, userAccounts = []) {
  await attachFamilyInfoToAccounts(userAccounts);
  const accountSummary = summarizeAccounts(userAccounts);
  const platformDocs = await getPlatformKnowledge();
  const platformContext = summarizePlatformKnowledge(platformDocs);

  let mediaDescription = "";
  if (mediaData) {
    try {
      mediaDescription = await describeImageWithGemini(mediaData, chatHistory, accountSummary);
    } catch (e) {
      console.error("Error generating media description in detectInitialIntent:", e);
    }
  }

  let promptTemplate = `Analiza el primer mensaje del usuario para identificar qué desea hacer.

{{MEDIA_DESCRIPTION}}

GUÍA DE FUNCIONAMIENTO DE PLATAFORMAS:
{{PLATFORM_CONTEXT}}

INFORMACIÓN DEL CLIENTE (Servicios actuales):
{{ACCOUNT_SUMMARY}}

Contexto previo: {{CHAT_HISTORY}}
Mensaje actual: "{{MESSAGE_CONTENT}}"

Categorías para "intent":
- "comprar": El usuario quiere adquirir un servicio nuevo o pregunta por disponibilidad/precios de algo que NO tiene (ej: "tienen netflix", "disponible netflix", "hay netflix", "precios", "quiero comprar").
  *IMPORTANTE*: Si el usuario solicita, pide o pregunta por una plataforma que YA TIENE contratada (según la INFORMACIÓN DEL CLIENTE), clasifícalo como "renovar", incluso si usa palabras como "adquirir", "comprar", "quiero", "necesito", etc. **EXCEPCIÓN**: Si el usuario pide de forma explícita una cuenta adicional, otra cuenta o una cuenta nueva (ej: "quiero otra cuenta", "adquirir otra", "necesito una cuenta nueva de X"), clasifícalo como "comprar" ya que desea un servicio nuevo adicional.
  *IMPORTANTE*: Si el usuario pregunta "¿tienes disponible?", "¿tienen netflix?", "¿entregas ya?", "¿qué tienes para entrega inmediata?", clasifícalo como "comprar" con frustración 0 y genera un mensaje que invite a la venta con total confianza.
- "credenciales": El usuario solicita las credenciales (correo/contraseña) de su cuenta actual, reporta explícitamente "la contraseña no corresponde", "clave incorrecta", pide recordar su pin de acceso, o pregunta cuándo se vence / fecha de vencimiento / fecha de pago de su cuenta actual. (*IMPORTANTE*: Si el usuario pregunta si se puede colocar o cambiar clave/PIN a su perfil, ej: "puedes poner clave", "puedo poner pin", "cómo le pongo pin al perfil", clasifícalo como "soporte" o "duda_contexto", NUNCA como "credenciales").
- "renovar": El usuario quiere pagar o renovar ahora mismo su servicio actual, o pregunta explícitamente el costo/total/medios de pago de su renovación. (**EXCEPCIÓN CRÍTICA**: si el usuario pregunta *a qué hora se vence / hasta qué hora le sirve* su cuenta, o indica que *por ahora no va a renovar / solo lo necesita hasta mañana / vuelve hasta enero o el próximo mes*, clasifícalo como "duda_contexto", NUNCA como "renovar").
- "pagar": El usuario pregunta cómo pagar, envía un comprobante o avisa que pagará más tarde. (**MODISMO COLOMBIANO**: en Colombia el verbo "cancelar" significa "pagar"; frases como "ahora cancelo", "ahorita cancelo", "ya cancelo", "más tarde cancelo", "luego cancelo", "en la tarde cancelo", "en la noche cancelo", "después cancelo", "le cancelo", "te cancelo" son promesas de pago y deben clasificarse como "pagar" o "cierre", NUNCA como "cancelar").
- "soporte": Problemas técnicos, fallas de conexión, errores en el cobro, perfiles caídos, o si pide explícitamente hablar con un humano/asesor. (NO usar si es explícitamente un error de clave).
- "cierre": El usuario se despide, da las gracias, confirma fin de charla o da un cierre natural (ej: "ok", "listo", "gracias", "vale", "chao", "adiós", "ahora cancelo gracias"). (**NO usar "cierre"** si el usuario aclara tras un cobro/recordatorio que no renovará o que solo renovó otra cuenta, incluso si incluye "gracias" al final).
- "cancelar": El usuario manifiesta EXPRESAMENTE que no quiere renovar, que quiere dar de baja el servicio o que no continuará (ej: "no quiero renovar", "no voy a renovar", "cancela mi cuenta", "dar de baja", "ya no la necesito"), O responde a un cobro/recordatorio indicando una **no renovación parcial** (ej: "solo renové Netflix", "únicamente sigo con X", "solo me quedo con X", incluso acompañadas de "Gracias"). En no renovación parcial, "detectedPlatform" debe corresponder a la cuenta NO renovada / a cortar (NO a la que sí renovó). **EXCEPCIÓN CRÍTICA (Colombia)**: NUNCA uses "cancelar" cuando el usuario diga "cancelo" en el sentido de pagar (ej: "ahora cancelo", "ahorita cancelo", "ya cancelo", "más tarde cancelo", "luego cancelo", "en la tarde/noche cancelo", "después cancelo", "le/te cancelo", "cancelo el viernes/quincena").
- "duda_contexto": El usuario tiene dudas o realiza preguntas sobre información recién discutida en el chat actual (por ejemplo: qué significa "manual", de quién es la cuenta de Nequi/Daviplata, cómo proceder, etc.) o realiza preguntas de consulta sobre características de las plataformas, precios de planes o detalles técnicos específicos que funcionan como un paréntesis en la charla actual.
- "desconocido": Cualquier otro mensaje, incluyendo saludos iniciales sin petición específica.

Regla de Intents (MÁXIMA PRIORIDAD):
1. **MENÚ NUMÉRICO:** Si el mensaje es exactamente "1", "2", "3", "4" o "5", clasifícalo según el menú: "1"->comprar, "2"->credenciales, "3"->renovar, "4"->soporte, "5"->soporte.
2. **CONTINUIDAD:** Si es una respuesta corta ("sí", "nequi") a una pregunta previa, usa el intent de esa charla.
3. **STOCK:** Si pregunta por "disponibilidad", "stock", "tienen", "hay", "entrega ya", el intent es "comprar".
4. **SOPORTE:** PRIORIDAD si hay errores o fallas.
5. **PAGAR:** Si pregunta cómo pagar o envía comprobante.

Lógica de recuperación ("recoveredState"):
- "awaiting_payment_method": 
    * Caso A: Si el mensaje menciona un medio de pago (Nequi, Daviplata, etc.) y en el historial el asistente ya dio un total a pagar.
    * Caso B (COLABORATIVO): Si el "Asistente" (humano, sin 🤖) negoció un precio (ej: "te queda en 21") y el usuario actual acepta (ej: "Listo", "Dale", "Vale"). EN ESTE CASO, el bot debe saltar aquí para dar los medios de pago. Si detectas el monto negociado, ponlo en metadata.total.
- "waiting_human": 
    * Caso A (CONVERSACIÓN ACTIVA RECIENTE): Si en el historial reciente (hace menos de 30 minutos en la misma conversación) aparece un mensaje del "Asistente" (humano, sin el emoji 🤖) hablando con el usuario. ES VITAL no interrumpir una conversación activa. SIN EMBARGO, si han pasado más de 30 minutos o es un nuevo día / nueva consulta de compra ("tienen netflix", "disponible", "precios"), NUNCA devuelvas "waiting_human".
    * Caso B (SILENCIO FORZADO): Si el usuario ha enviado múltiples mensajes de queja, insultos o insistencia extrema (ej: "hola???", "alguien??", "que pasa?") sin respuesta, y el bot no tiene una solución técnica inmediata. 
- "awaiting_purchase_platforms": Si el usuario está preguntando por precios de plataformas específicas, comparando planes o preguntando "cuánto cuesta".
- "awaiting_payment_confirmation": Si el mensaje es una imagen o texto indicando "ya pagué", "aquí el recibo", etc.
- Si no hay un flujo claro a medias, pon null. 

Regla de Frustración:
- Analiza si el usuario suena desesperado, enojado o ha insistido mucho en corto tiempo sin ser atendido. Púntualo del 0 al 10 en "frustrationLevel". 
- IMPORTANTE: Si el mensaje actual es un saludo (Hola, buenos días) o un ping (?, sigo esperando) y en el historial reciente (mensajes no leídos) hay una solicitud clara de **"credenciales", "comprar" o "pagar"** que NO fue respondida adecuadamente, PRIORIZA esa petición sobre el saludo. El intent debe ser el de la petición pendiente (ej: "comprar" si pidió Netflix).

REGLA DE DEDUCCIÓN DE CONTEXTO Y CONTINUIDAD (MÁXIMA PRIORIDAD):
Nunca analices el "Mensaje actual" de forma aislada. Debes deducir estrictamente a qué está respondiendo el cliente basándote en el historial:
1. Si el "Mensaje actual" contiene varios mensajes (separados por \n), analízalos como una ráfaga lógica. Si hay contradicciones, dale prioridad al último mensaje de la ráfaga o al que sea más específico (ej: si dice "Hola" y luego "Quiero Netflix", el intent es "comprar").
2. Si el Asistente (especialmente si es humano sin 🤖) acaba de hacer una pregunta o pedir un dato (ej: "¿Qué operador tienes?", "Confírmame tu correo", "Pásame el comprobante") y el cliente responde con ese dato (ej: "Claro", "Engativa", "Mi correo es..."), ES UNA CONTINUACIÓN DIRECTA.
3. En este caso de continuación directa de una charla humana (donde el humano acaba de preguntar algo hace poco), puedes devolver "recoveredState": "waiting_human" para no estorbar. Sin embargo, si el usuario reporta una falla técnica clara, prioriza ayudarlo si el humano no ha respondido en más de 20-30 minutos.
4. Si el bot 🤖 estaba a la mitad de un flujo (ej: esperando método de pago) y el cliente responde a eso, recupera el estado correspondiente. ¡El contexto manda!
5. **RELEVANCIA TEMPORAL Y REANUDACIÓN (MÁXIMA STRICTNESS):** 
   - Compara las fechas y horas (timestamps) de cada mensaje en el historial vs la hora actual del sistema.
   - Si la última intervención del "Asistente Humano" ocurrió HACE MÁS DE 30 MINUTOS o fue en una FECHA ANTERIOR (por ejemplo, el día de ayer) o si el cliente hace una nueva consulta comercial / catálogo ('tienen netflix', 'disponible', 'precios', 'comprar'), esa conversación humana anterior YA FINALIZÓ. Queda ESTRICTAMENTE PROHIBIDO devolver "waiting_human" o "recoveredState: waiting_human". El bot debe tomar el control y clasificar la intención comercial ('comprar' o 'catalogo') para atender al cliente inmediatamente.
   - Si el "Mensaje actual" es una solicitud de "credenciales", reporte de clave/contraseña, o una consulta de compra/disponibilidad ('tienen [plataforma]', 'precios', etc.), NUNCA devuelvas "waiting_human".

Salida esperada JSON:
{
    "intent": "comprar" | "credenciales" | "pagar" | "soporte" | "cierre" | "cancelar" | "catalogo" | "duda_contexto" | "desconocido",
    "recoveredState": string | null,
    "frustrationLevel": number,
    "userName": string | null,
    "isNameComplete": boolean,
    "detectedPlatform": string | null, 
    "explanation": string | null,
    "metadata": {
        "duration_months": number | null,
        "is2faScreen": boolean | null
    } | null 
}

En "explanation", escribe una breve explicación en español del contenido de la imagen (OCR, textos principales, errores detectados, códigos) o del mensaje del usuario.
Si el mensaje actual es una imagen o el texto menciona un pago, revisa si es un comprobante. Si lo es, pon intent: "pagar".
Regla estricta de "metadata.is2faScreen":
- Pon "is2faScreen": true ÚNICAMENTE si la imagen muestra una casilla/pantalla pidiendo ingresar un CÓDIGO DE VERIFICACIÓN / OTP / 2FA enviado al correo/SMS/autenticador, O si el usuario está solicitando activamente que le envíen su código de acceso/verificación.
- Pon "is2faScreen": false si la imagen muestra un ERROR TÉCNICO o "Código de error" de la app (ej. Error 73, VPN, ubicación no disponible, pantalla que solo pide escribir correo o contraseña sin pedir código), o si el usuario aclara que NO envió ni pidió ningún código (en todos esos casos pon intent: "soporte" e is2faScreen: false).`;

  try {
    const { pool } = require('./database');
    const [rows] = await pool.query('SELECT cfg_value FROM system_configs WHERE cfg_key = "initial_intent_prompt"');
    if (rows && rows.length > 0) {
      promptTemplate = rows[0].cfg_value;
    }
  } catch (err) {
    console.warn("[aiService] Error al leer initial_intent_prompt de la base de datos:", err.message);
  }

  const mediaSection = mediaDescription ? `DESCRIPCIÓN DE LA IMAGEN ENVIADA POR EL USUARIO (OCR/VISIÓN): \n"""\n${mediaDescription}\n"""\n` : "";
  const dynamicUserPrompt = `INFORMACIÓN DEL CLIENTE (Servicios actuales):
${accountSummary || "Ninguno registrado"}

${mediaSection}Contexto previo de la charla:
${chatHistory || "No hay mensajes previos"}

Mensaje actual del cliente:
"${messageContent}"`;

  const intentSystemInstruction = promptTemplate
    .replace('{{MEDIA_DESCRIPTION}}', '')
    .replace('{{ACCOUNT_SUMMARY}}', '[Consultar sección de cliente en mensaje del usuario]')
    .replace('{{CHAT_HISTORY}}', '[Consultar historial en mensaje del usuario]')
    .replace('{{MESSAGE_CONTENT}}', '[Consultar mensaje actual en mensaje del usuario]')
    .replace('{{PLATFORM_CONTEXT}}', platformContext);

  // --- FALLBACK BASADO EN PALABRAS CLAVE (Ante fallos de IA) ---
  const txt = (messageContent || "").toLowerCase();
  let keywordIntent = null;
  let detectedKeywordPlatform = null;

  const platformsMap = {
    'netflix': 'Netflix',
    'disney': 'Disney+',
    'max': 'Max',
    'hbo': 'Max',
    'prime': 'Prime Video',
    'amazon': 'Prime Video',
    'spotify': 'Spotify',
    'youtube': 'YouTube Premium',
    'crunchyroll': 'Crunchyroll',
    'paramount': 'Paramount+',
    'apple': 'Apple TV+',
    'chatgpt': 'ChatGPT',
    'deezer': 'Deezer',
    'vix': 'ViX Premium',
    'plex': 'Plex',
    'iptv': 'IPTV',
    'canva': 'Canva Pro',
    'office': 'Microsoft 365',
    'microsoft': 'Microsoft 365',
    'magis': 'Magis TV'
  };

  for (const [key, platName] of Object.entries(platformsMap)) {
    if (txt.includes(key)) {
      detectedKeywordPlatform = platName;
      break;
    }
  }

  const isSalesOrAvailability = txt.includes("tienen") || txt.includes("disponible") || txt.includes("hay disponible") ||
    txt.includes("venden") || txt.includes("comprar") || txt.includes("adquirir") ||
    txt.includes("catalogo") || txt.includes("catálogo") || txt.includes("precios") || txt.includes("precio") ||
    txt.includes("planes") || txt.includes("cuanto cuesta") || txt.includes("cuánto cuesta") || txt.includes("cuanto vale") || txt.includes("cuánto vale") ||
    (detectedKeywordPlatform && (txt.includes("tienen") || txt.includes("hay") || txt.includes("cuenta") || txt.includes("pantalla") || txt.includes("perfil") || txt.includes("mes") || txt.includes("?")));

  if (txt.includes("comprobante") || txt.includes("pagué") || txt.includes("pagado") || txt.includes("captura") || txt.includes("transferencia")) {
    keywordIntent = "pagar";
  } else if (txt.includes("cuando se vence") || txt.includes("cuándo se vence") || txt.includes("cuando vence") || txt.includes("cuándo vence") || txt.includes("fecha de vencimiento") || txt.includes("fecha de pago")) {
    keywordIntent = "credenciales";
  } else if (isSalesOrAvailability) {
    keywordIntent = (txt.includes("catalogo") || txt.includes("catálogo") || txt.includes("precios") || txt.includes("planes")) && !detectedKeywordPlatform ? "catalogo" : "comprar";
  } else if (txt.includes("vence") || txt.includes("debo") || (txt.includes("cuanto") && !isSalesOrAvailability) || (txt.includes("cuánto") && !isSalesOrAvailability) || (txt.includes("valor") && !isSalesOrAvailability)) {
    keywordIntent = "pagar"; // En este bot pagar/cobros es la opción 3
  } else if (txt.includes("clave") || txt.includes("correo") || txt.includes("entrar") || txt.includes("funciona") || txt.includes("fallando") || txt.includes("codigo") || txt.includes("código") || txt.includes("verificacion") || txt.includes("verificación") || txt.includes("digitos") || txt.includes("dígitos")) {
    keywordIntent = "credenciales";
  } else if (txt === "1") keywordIntent = "comprar";
  else if (txt === "2") keywordIntent = "credenciales";
  else if (txt === "3") keywordIntent = "pagar";
  else if (txt === "4" || txt === "5") keywordIntent = "soporte";

  // Prioridad a solicitudes explícitas de códigos de verificación 2FA (previniendo falsos positivos en preguntas de ventas)
  const salesInquiryKeywords = [
    'interesa', 'precio', 'cuanto', 'cuánto', 'vale', 'cuesta',
    'como funciona', 'cómo funciona', 'se cae', 'tengo que estar',
    'comprar', 'dudas', 'informacion', 'información', 'pregunta', 'consulta',
    'tienen', 'disponible', 'hay'
  ];
  const isSalesQuestion = salesInquiryKeywords.some(kw => txt.includes(kw));

  // Normalizar texto para eliminar acentos y facilitar la detección de errores tipográficos comunes
  const normalizedTxt = txt.normalize("NFD").replace(/[\u0300-\u036f]/g, "");

  const codeActionKeywords = [
    'dame el codigo', 'dame codigo', 'envia el codigo', 'necesito el codigo',
    'mande el codigo', 'mandame el codigo', 'mi codigo', 'codigo porfa', 'codigo por favor',
    'el codigo', 'sacar codigo', 'solicito codigo', 'pedir codigo', 'regalame el codigo',
    'regalame codigo', 'me regalas el codigo', 'me das el codigo', 'pasa el codigo',
    'pasa codigo', 'pasame el codigo', 'pasa el godigo', 'pasame el godigo', 'dame el godigo',
    'mandame el godigo', 'necesito el godigo', 'godigo porfa', 'godigo por favor',
    'el godigo', 'regalame el godigo', 'me regalas el godigo', 'me das el godigo',
    'codigo de acceso', 'codigo de verificacion', 'codigo de inicio', 'codigo de gpt',
    'codigo de chatgpt', 'codigo de netflix', 'codigo de disney', 'codigo de max',
    'codigo de hbo', 'codigo de spotify', 'codigo de youtube', 'codigo de amazon',
    'godigo de acceso', 'godigo de verificacion', 'godigo de inicio', 'godigo de gpt',
    'godigo de chatgpt', 'godigo de netflix', 'godigo de disney', 'godigo de max',
    'godigo de hbo', 'godigo de spotify', 'godigo de youtube', 'godigo de amazon',
    'codigo totp', 'codigo 2fa', 'codigo de seguridad', 'godigo totp', 'godigo 2fa',
    'godigo de seguridad', 'pasa el gódigo', 'pasa el gódigo', 'pasa gódigo', 'pasa godigo',
    'pasa el codigo', 'pasa el código', 'pasa codigo', 'pasa código', 'pasa el gódigo',
    'hola me regalas el codigo', 'hola me regalas el gódigo', 'hola me regalas el godigo',
    'me regalas el codigo', 'me regalas el gódigo', 'me regalas el godigo',
    'regalame el codigo', 'regalame el gódigo', 'regalame el godigo',
    'pásame el código', 'pasame el codigo', 'pásame el gódigo', 'pasame el godigo'
  ];

  const isExplicitCodeAction = codeActionKeywords.some(kw => normalizedTxt.includes(kw.normalize("NFD").replace(/[\u0300-\u036f]/g, ""))) ||
                               (normalizedTxt.includes('codigo') && (normalizedTxt.includes('porfa') || normalizedTxt.includes('por favor') || normalizedTxt.includes('regala') || normalizedTxt.includes('pasa') || normalizedTxt.includes('manda') || normalizedTxt.includes('envia') || normalizedTxt.includes('necesito') || normalizedTxt.includes('quiero') || normalizedTxt.includes('dame'))) ||
                               (normalizedTxt.includes('godigo') && (normalizedTxt.includes('porfa') || normalizedTxt.includes('por favor') || normalizedTxt.includes('regala') || normalizedTxt.includes('pasa') || normalizedTxt.includes('manda') || normalizedTxt.includes('envia') || normalizedTxt.includes('necesito') || normalizedTxt.includes('quiero') || normalizedTxt.includes('dame')));

  const isCredentialRequest = txt.includes('credenciales') ||
    ((txt.includes('correo') || txt.includes('usuario') || txt.includes('email')) && (txt.includes('contraseña') || txt.includes('contrasena') || txt.includes('clave') || txt.includes('password'))) ||
    txt.includes('como es el correo') || txt.includes('cuál es el correo') || txt.includes('cual es el correo') ||
    txt.includes('como es la clave') || txt.includes('como es la contraseña') || txt.includes('pasa la clave') || txt.includes('pasa el correo');

  const hasCodeWord = normalizedTxt.includes('codigo') || 
                      normalizedTxt.includes('godigo') || 
                      normalizedTxt.includes('2fa') || 
                      normalizedTxt.includes('totp') || 
                      normalizedTxt.includes('verificacion') || 
                      normalizedTxt.includes('verificasion') ||
                      normalizedTxt.includes('autenticador') ||
                      normalizedTxt.includes('token');

  const isNegatedCodeOrErrorCode =
    /\b(no\s+(envi[eé]|ped[ií]|solicit[eé]|quiero|necesito|mande|mand[eé]|estoy\s+pidiendo|me\s+pide)\s+(el\s+|un\s+|ning[uú]n\s+)?(codigo|godigo)|sin\s+(codigo|godigo)|codigo\s+de\s+error|error[\s-]*code|error\s+\d+)\b/i.test(normalizedTxt);

  const isShortCodeMsg = normalizedTxt.split(/\s+/).length <= 5 && hasCodeWord;

  const isCodeRequest = !isSalesQuestion && !isNegatedCodeOrErrorCode && (isExplicitCodeAction || isShortCodeMsg);

  // Todos los mensajes pasan por la IA con contexto completo (sin fast-path determinista a ciegas por palabras sueltas).
  try {
    const jsonString = await callDeepSeek(dynamicUserPrompt, intentSystemInstruction, true);
    const parsed = JSON.parse(jsonString);

    if (parsed && parsed.detectedPlatform) {
      const lowerPlat = parsed.detectedPlatform.toLowerCase();
      const forbidden = ['sheerit', 'esteban', 'avila', 'store'];
      if (forbidden.some(word => lowerPlat.includes(word))) {
        parsed.detectedPlatform = null;
      }
    }

    // Si la IA devuelve desconocido pero tenemos un keywordIntent, lo usamos solo como respaldo
    if (parsed.intent === "desconocido" && keywordIntent) {
      parsed.intent = keywordIntent;
    }

    // Inyectar plataforma detectada por palabras clave si la IA no la extrajo
    if (parsed && !parsed.detectedPlatform && detectedKeywordPlatform) {
      parsed.detectedPlatform = detectedKeywordPlatform;
    }

    // Si la IA devolvió recoveredState = waiting_human pero es una consulta comercial o de disponibilidad explícita, limpiamos recoveredState
    if (parsed && parsed.recoveredState === "waiting_human" && (isSalesOrAvailability || keywordIntent === "comprar" || keywordIntent === "catalogo")) {
      parsed.recoveredState = null;
      if (parsed.intent === "desconocido" || parsed.intent === "soporte") {
        parsed.intent = keywordIntent || "comprar";
      }
    }

    // Log debug explícito para afinar el prompt:
    console.log('\n--- [AI INTENT DEBUG] ---');
    console.log('Mensaje actual:', messageContent);
    console.log('Resultado IA:', JSON.stringify(parsed, null, 2));
    console.log('-------------------------\n');

    return { ...parsed, mediaDescription: mediaDescription || null };
  } catch (error) {
    console.error("Error detecting initial intent (DeepSeek fail):", error.message);

    // Devolvemos el intent detectado por palabras clave si la IA falló
    return {
      intent: keywordIntent || "desconocido",
      recoveredState: null,
      frustrationLevel: 0,
      userName: null,
      isNameComplete: false,
      detectedPlatform: detectedKeywordPlatform || null,
      metadata: null,
      mediaDescription: mediaDescription || null
    };
  }
}

/**
 * Analiza una consulta en lenguaje natural del administrador y extrae parámetros de búsqueda.
 * @param {string} query 
 * @returns {Promise<Object>} { action: string, filters: { name, platform, status, generic_search } }
 */
async function parseAdminQueryIntent(query, previousContext = "") {
  const prompt = `
    Eres un asistente analítico experto en extraer parámetros de búsqueda sobre una base de datos de streaming.
    
    ${previousContext ? "CONTEXTO PREVIO:\n" + previousContext + "\n" : ""}

    El administrador te ha pedido la siguiente consulta en lenguaje natural: "${query}"

    Salida esperada usando estricto JSON:
    {
      "action": "search_customer" | "get_available" | "check_history" | "summary_stats" | "liberate_user" | "broadcast_credentials" | "confirm_action" | "auto_cobros" | "list_functions" | "update_data" | "record_sale" | "get_gmail_code" | "get_totp_code" | "general_query",
      "filters": {
        "name": string | null, // Nombre de la persona o nombre específico de la cuenta/correo (ej: "sheerit102")
        "platform": string | null,
        "status": "libre" | "ocupado" | "vencido" | null,
        "phone": string | null,
        "generic_search": string | null, // Contexto adicional o destinatario masivo (ej: "todos los de spotify")
        "new_password": string | null,
        "custom_message": string | null,
        "only_fields": string[] | null,
        "target_field": string | null,
        "new_value": string | null,
        "exclude_keyword": string | null, // Si pide "descarta los extra", "quita los de disney", etc.
        "only_active": boolean // Si pide "solo los que no estén vencidos", "solo activos", "vigentes", etc.
      }
    }

    Regla de Refinamiento (IMPORTANTE):
    - Si hay un CONTEXTO PREVIO, úsalo para rellenar los filtros que falten en el mensaje actual. 
    - Por ejemplo, si se está preparando un envío masivo para "sheeritsbox@gmail.com" y el admin dice "descarta los extra", el JSON debe mantener 'action': "broadcast_credentials", 'name': "sheeritsbox@gmail.com" (extraído del contexto) y 'exclude_keyword': "extra".
    - Si el admin dice "solo los activos" o "solo los no vencidos", pon 'only_active': true.
    - Si el admin dice "cambia el mensaje a...", extrae el nuevo 'custom_message'.

    Reglas de 'action':
    - Si el mensaje pide "pasa la cuenta de X a todos los de Y", es "broadcast_credentials".
    - En "broadcast_credentials", 'name' debe ser el nombre/correo de la cuenta que se va a enviar (la fuente), y 'generic_search' debe ser el público objetivo (el destino).
    - Si el mensaje es una confirmación afirmativa o respuesta positiva como "sí", "si", "dale", "proceder", "adelante", "confirmar", "hazlo", "envíaselo", "enviaselo", es "confirm_action".
    - Si pide "haz los cobros", "inicia cobranza", "pasa los recibos", "manda avisos", "cobros automáticos", es "auto_cobros".
    - Si pide "funciones", "qué puedes hacer", "ayuda", "comandos", "que haces", es "list_functions".
    - Si pide "envía", "notifica", "pasa", "reparte", "manda", "avisa", "dile" a un grupo de personas, es "broadcast_credentials". Prioriza esta acción si hay un verbo de envío o acción hacia el cliente.
    - Si pide "registra una venta", "haz una venta", "vende", "asigna una cuenta de...", es "record_sale".
    - Si pide "cambia", "ponle", "edita", "actualiza", "corrige" un valor o campo (ej: "ponle laura fonseca", "cambia el correo a..."), es "update_data".
    - Si pide "dame la cuenta de...", "que cuentas tiene...", "tienes la cuenta de...", "busca a...", "busca el correo...", es "search_customer".
    - Si pide "cuantas hay libre", "traeme una cuenta libre de...", "hay disponibles de...", es "get_available".
    - Si pide "historico", "que cuentas ha tenido...", es "check_history".
    - Si pide "cuantas hay en total", "resumen de...", "cuentas totales", es "summary_stats".
    - Si pide "atiende a...", "libera a...", "atender el pendiente de...", "encárgate de...", "ayúdame a explicar", "explícale", "contéstale", es "liberate_user".
    - Si pide "qué acabaste de hacer", "qué pasó", "dame detalles de la última acción", "por qué se envió eso", es "explain_last_action". (NO usar para peticiones de ayuda con clientes).
    - Si pide "dame el código de...", "llegó correo de...", "busca el link de...", "que dice el gmail de...", es "get_gmail_code".
    - Si pide "dame el código 2fa de...", "dame the authenticator de...", "codigo de gpt de...", "codigo totp de...", es "get_totp_code".
    - Si no encaja, usa "general_query".

    Reglas de 'filters':
    - 'name': Extrae el nombre explícito que el admin busca (ej: "busca a laura fonseca" -> "laura fonseca"). Ignora palabras como "busca a", "dame la cuenta de".
    - 'target_field': Si es una actualización, identifica qué columna quiere cambiar (ej: "nombre", "correo", "clave", "vencimiento").
    - 'new_value': El nuevo valor que se debe escribir (ej: "laura bonita", "juan@gmail.com").
    - 'generic_search': Si el admin busca por cuenta/correo pero no está claro si es nombre o correo, ponlo aquí, pero NUNCA incluyas el nombre de la plataforma en este campo. Extrae SOLO la palabra clave o prefijo del correo (ej: "los de sheerit08 de disney" -> extrae solo "sheerit08"). También usa este campo para el destinatario de un broadcast.
    - 'custom_message': Si el admin pide enviar un broadcast, extrae el MENSAJE EXACTO que el bot debe enviar. Si el admin pone el mensaje entre comillas ("" o ''), DEBES extraer únicamente el texto literal que está dentro de las comillas sin alterarlo.
    - 'only_fields': Si el admin especifica qué partes de las credenciales enviar (ej: "solo la contraseña", "únicamente el pin", "no mandes el correo, solo clave y perfil", "pasa solo el vencimiento"), llena este arreglo con las palabras clave ("clave", "contraseña", "pin", "pin perfil", "perfil", "vencimiento", "fecha", "deben"). Si debe enviar todo, déjalo null o vacío.
  `;
  try {
    const jsonString = await callDeepSeek(prompt, "Eres un extractor de parámetros para consultas de base de datos JSON.", true);
    return JSON.parse(jsonString);
  } catch (error) {
    console.error("Error parsing admin query intent:", error);
    return { action: "general_query", filters: {} };
  }
}

/**
 * Genera el reporte final en texto plano amigable para el administrador usando los datos filtrados de la BD.
 * @param {string} query
 * @param {Array|Object} dataContext
 * @returns {Promise<string>}
 */
async function generateAdminReport(query, dataContext) {
  // Try to limit the size to avoid overloading the context, although Gemini flash can handle large contexts.
  let jsonContext = JSON.stringify(dataContext);
  if (jsonContext.length > 50000) {
    jsonContext = jsonContext.substring(0, 50000) + '... (Datos truncados por límite de tamaño)';
  }

  const prompt = `
    Eres el asistente personal de datos (Dashboard Conversacional) del administrador de Sheerit.
    El administrador te hizo la siguiente consulta: "${query}"

    Aquí están los resultados de la base de datos (filtrados) en formato JSON:
    ${jsonContext}

    Tu tarea es responder la pregunta del administrador basándote ESTRICTAMENTE en estos datos proporcionados.
    
    Reglas:
    - Sé directo, profesional, pero amigable. Usa formato de WhatsApp (*negrita*, emojis).
    - **IMPORTANTE (Mensajes del Sistema)**: Si el JSON contiene un campo "message" (especialmente si "status" es "error" o "success"), tu respuesta debe basarse y comunicar clara y literalmente la información de ese campo "message". NO la reemplaces por frases genéricas.
    - **IMPORTANTE (Confirmación)**: Si el JSON tiene status "pending_confirmation", informa al administrador que se han encontrado coincidencias (especifica cuántas y para qué cuenta). Pregúntale explícitamente si desea proceder con el envío. **Debes aclarar si el envío incluye la actualización de credenciales (correo/clave) o si es solo un mensaje personalizado.** Lista los perfiles involucrados. Usa la terminología exacta del JSON para referirte a los campos.
    - **IMPORTANTE (Sugerencia)**: Si el JSON tiene status "suggestion", explica amistosamente que no encontraste el correo en la plataforma pedida, pero sí en otras, y pregúntale si se refiere a alguna de esas.
    - Si te pide los datos de una o más cuentas libres, dáselos de forma organizada (correo, clave, pin perfil si aplica).
    - Si te pide un resumen ("cuántas hay libres"), dáselo de forma contada e inteligible agrupado por plataforma.
    - Si te pregunta por el histórico de alguien, resume las cuentas que ha tenido de forma clara.
    - Si el vector de datos está completamente vacío ([]), dile: "No encontré información en la base de datos para los parámetros solicitados sobre: ${query}".
    - NUNCA inventes correos o contraseñas que no estén en el JSON provisto.
  `;

  try {
    // Para esta tarea grande, si hay muchisimos datos forzamos modelo gemini-2.0-flash por si a caso.
    const responseText = await callDeepSeek(prompt, "Eres un asistente analítico para WhatsApp. Responde en texto legible y estético.", false);
    return responseText.trim();
  } catch (error) {
    console.error("Error generating admin report:", error);
    return "❌ Ocurrió un error al generar tu reporte de datos utilizando la inteligencia artificial.";
  }
}

/**
 * Identifica si un mensaje del administrador indica interés en un modo específico o sugiere acciones.
 * @param {string} query 
 * @returns {Promise<Object>}
 */
/**
 * Genera una respuesta proactiva o explicativa para el administrador usando contexto de arquitectura y logs.
 */
async function suggestAdminActions(query, context = "") {
  const prompt = `
    Eres el asistente personal de datos (Dashboard Conversacional) del administrador de Sheerit.
    El administrador te ha escrito: "${query}"
    
    CONTEXTO TÉCNICO Y ARQUITECTURA:
    ${context}

    Tu tarea es responder de forma proactiva y transparente.
    
    REGLAS DE RESPUESTA:
    1. Si el usuario pregunta "qué hiciste" o pide detalles, usa la sección ARQUITECTURA y ÚLTIMA ACCIÓN del contexto para explicar exactamente qué filas o columnas se tocaron.
    2. Sé extremadamente específico (ej: "Actualicé la columna 'deben' en la fila 466").
    3. Si algo no se ve reflejado en el Excel, sugiere revisar los nombres de columna del README vs el Excel real.
    4. Si no hay una acción reciente clara, sugiere acciones administrativas (cobros, validación de pagos, stock).
    
    Salida esperada JSON:
    {
      "replyMessage": "Tu respuesta conversacional aquí."
    }
  `;

  try {
    const jsonString = await callDeepSeek(prompt, "Eres un asistente administrativo transparente y proactivo. Responde solo con JSON.", true);
    return JSON.parse(jsonString);
  } catch (error) {
    console.error("Error in suggestAdminActions:", error);
    return { suggestedAction: "general_query", replyMessage: "No estoy seguro de qué deseas hacer, ¿puedes ser más específico? 🤖" };
  }
}

/**
 * Permite la edición interactiva de un payload de broadcast
 */
async function editBroadcastPayload(query, currentPayload) {
  const prompt = `
    El administrador está editando el borrador de un mensaje masivo (broadcast) antes de enviarlo.
    
    PAYLOAD ACTUAL (Borrador):
    ${JSON.stringify({
    custom_message: currentPayload.custom_message,
    only_fields: currentPayload.only_fields,
    platform: currentPayload.platform,
    target_account: currentPayload.target_account
  }, null, 2)}
    
    INSTRUCCIÓN DEL ADMINISTRADOR: "${query}"
    
    Tu tarea es aplicar los cambios solicitados por el administrador al payload actual.
    - Si pide "cambia el mensaje a X", actualiza 'custom_message' al texto X exacto. Si el mensaje está entre comillas ("" o ''), EXTRAE TEXTUALMENTE lo de las comillas.
    - Si pide "quita el mensaje" o "no mandes mensaje", pon 'custom_message' en null.
    - Si pide "solo manda el correo" o "quita la contraseña", ajusta el arreglo 'only_fields' agregando o quitando las palabras clave ("clave", "contraseña", "pin", "perfil", "correo"). Si debe mandar todo de nuevo, déjalo vacío o null.
    
    Responde ÚNICAMENTE con el JSON actualizado con esta estructura exacta:
    {
       "custom_message": string | null,
       "only_fields": string[] | null
    }
  `;

  try {
    const jsonString = await callDeepSeek(prompt, "Eres un editor JSON experto.", true);
    const result = JSON.parse(jsonString);

    return {
      ...currentPayload,
      custom_message: result.custom_message !== undefined ? result.custom_message : currentPayload.custom_message,
      only_fields: result.only_fields !== undefined ? result.only_fields : currentPayload.only_fields
    };
  } catch (error) {
    console.error("Error in editBroadcastPayload:", error);
    return currentPayload; // Devolver intacto si falla
  }
}

/**
 * Detecta si el mensaje del usuario expresa una promesa o fecha de pago futuro.
 */
async function detectPaymentPromise(messageContent, chatHistory = "") {
  const prompt = `
    Analiza el siguiente mensaje del usuario e identifica si expresa un compromiso, promesa o fecha de pago futuro (ej: "mañana pago", "consigno el 25", "el viernes pago", "más tarde transfiero").
    
    MENSAJE DEL USUARIO: "${messageContent}"
    CONTEXTO PREVIO:
    ${chatHistory}

    FECHA DE REFERENCIA DEL SISTEMA: ${new Date().toLocaleDateString('es-CO')} (Bogotá, Colombia)

    Salida esperada usando estricto JSON:
    {
      "isPromise": boolean, // true si promete pagar en el futuro
      "dateStr": string | null, // Ejemplo: "2026-05-25" (SIEMPRE en formato YYYY-MM-DD. Si dice "mañana" y la referencia es 24/5/2026, debe ser "2026-05-25". Calcula el día, mes y año correspondientes)
      "platform": string | null // Si se menciona o se infiere de qué servicio habla (ej: "HBO", "Netflix"), de lo contrario null.
    }
  `;

  try {
    const jsonString = await callDeepSeek(prompt, "Eres un analista de intenciones de pago. Responde solo con JSON.", true);
    return JSON.parse(jsonString);
  } catch (error) {
    console.error("Error en detectPaymentPromise:", error);
    return { isPromise: false, dateStr: null, platform: null };
  }
}

async function analyzeAdvisorReason(reason, chatHistory = "") {
  const prompt = `
    Analiza la siguiente explicación de un cliente sobre por qué desea hablar con un asesor humano:
    Explicación: "${reason}"
    
    Historial reciente de la conversación:
    ${chatHistory}
    
    Determina si la petición del cliente corresponde a un flujo que el bot de Sheerit puede resolver AUTOMÁTICAMENTE.
    El bot puede resolver automáticamente:
    1. Comprar un servicio nuevo ("comprar").
    2. Pagar, renovar o consultar el precio de su cuenta actual ("pagar" / "renovar").
    3. Solicitar credenciales, cambiar contraseña o consultar PIN ("credenciales").
    4. Preguntas generales o dudas sobre características, disponibilidad de planes o cómo funciona un servicio ("duda").
    
    CUALQUIER problema técnico, falla de reproducción, cuenta expirada o caída, problema con IPTV, error en pantalla o solicitud de soporte técnico ("soporte"), así como clientes molestos o quejas, el bot NO puede resolverlo automáticamente y DEBE ser atendido por un asesor humano (canResolve: false, action: null).
    
    Salida esperada JSON:
    {
      "canResolve": boolean, // true SOLO si el bot puede resolverlo automáticamente usando comprar, pagar/renovar, credenciales o duda.
      "action": "comprar" | "pagar" | "renovar" | "credenciales" | "duda" | null, // null si canResolve es false.
      "detectedPlatform": string | null, // Ej: "IPTV", "Claude", "Netflix", "Disney" si se menciona o se deduce del historial.
      "explanation": string // Una frase muy corta justificando la decisión (ej. "Problema técnico con IPTV expirado").
    }
  `;

  try {
    const jsonString = await callDeepSeek(prompt, "Eres un clasificador de intenciones de soporte. Responde solo con JSON.", true);
    return JSON.parse(jsonString);
  } catch (error) {
    console.error("Error en analyzeAdvisorReason:", error);
    return { canResolve: false, action: null, detectedPlatform: null, explanation: "Error de análisis" };
  }
}

async function parseScribePdfToRecipe(pdfBuffer) {
  const prompt = "Analiza detalladamente este PDF de Scribe y genera la receta JSON estructurada de pasos de Puppeteer para automatizar la acción descrita.";

  const systemInstruction = `Eres un experto en automatización web, RPA y scripting con Puppeteer.
Tu tarea es analizar un documento PDF de Scribe que contiene una guía paso a paso con capturas de pantalla y descripciones de cada paso para realizar una tarea en un sitio web externo (como iniciar sesión, solicitar códigos, etc.).
Debes interpretar cada paso e identificar las acciones correspondientes para automatizar ese flujo con Puppeteer.

Para cada paso, debes extraer:
1. La acción a realizar: 'navigate', 'type', 'click', 'wait_selector', 'wait_navigation', 'extract_text'.
2. El selector CSS exacto o sugerido (ej: "#user-email", ".btn-login", "input[type='password']", etc.). Si el selector no es evidente, deduce uno lógico basado en el texto y etiquetas HTML que describe el PDF.
3. El valor a rellenar si la acción es 'type'. Si se trata de ingresar la cuenta o correo del cliente, usa el marcador "{{CUSTOMER_EMAIL}}". Si es para ingresar el usuario administrador o contraseña del panel del proveedor, usa "ADMIN_USER" o "ADMIN_PASSWORD".
4. Una descripción corta del paso.

Salida esperada usando formato JSON estricto:
{
  "name": "Nombre descriptivo de la receta (ej: Extracción Disney+ Proveedor X)",
  "platform": "Nombre de la plataforma (ej: disney, netflix, max, etc.)",
  "steps": [
    {
      "action": "navigate" | "type" | "click" | "wait_selector" | "wait_navigation" | "extract_text",
      "url": "URL a navegar (solo si la acción es navigate)",
      "selector": "Selector CSS (para type, click, wait_selector, extract_text)",
      "value": "Valor a rellenar (para type)",
      "save_as": "Nombre de la variable (solo para extract_text, ej: 'otp_code')",
      "description": "Explicación breve del paso"
    }
  ]
}`;

  const mediaData = {
    data: pdfBuffer.toString('base64'),
    mimeType: 'application/pdf'
  };

  try {
    const jsonString = await callGemini(prompt, systemInstruction, true, mediaData);
    const cleaned = String(jsonString || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    return JSON.parse(cleaned);
  } catch (error) {
    console.warn("[parseScribePdfToRecipe] API falló, intentando fallback local con agy CLI:", error.message);
    try {
      const cliJson = await analyzePdfWithAgyCli(pdfBuffer, prompt, systemInstruction, true);
      return JSON.parse(cliJson);
    } catch (cliError) {
      console.error("Error en parseScribePdfToRecipe (Gemini + agy CLI):", cliError);
      throw new Error(`No se pudo analizar el PDF ni por API (${error.message}) ni por CLI (${cliError.message})`);
    }
  }
}

async function analyzeRenewalModification(messageContent, currentItems) {
  const itemsSummary = (currentItems || []).map(item => {
    const name = item.Streaming || (item.platform ? item.platform.name : '') || item.name || '';
    const email = (item.correo || item['customer mail'] || item.email || '').trim();
    const profile = (item['pin perfil'] || item.Nombre || item.nombre || '').trim();
    const row = item._rowNumber || item.index || 'N/A';
    return `- Fila ${row}: Plataforma=${name}, Correo=${email || 'N/A'}, Perfil/Nombre=${profile || 'N/A'}`;
  }).join('\n');

  const prompt = `Analiza el mensaje del cliente que está en proceso de renovación/pago de sus servicios.
Determina si el cliente desea MODIFICAR los servicios a renovar: ya sea excluyendo (no renovar, quitar, cancelar) o incluyendo (solo renovar ciertas plataformas/cuentas específicas) de la lista actual.

Lista de servicios actualmente en el carrito de renovación del cliente:
${itemsSummary}

Mensaje del cliente: "${messageContent}"

REGLAS DE CLASIFICACIÓN:
1. Si el cliente tiene MÚLTIPLES cuentas de una misma plataforma (por ejemplo, 2 cuentas de Disney) y especifica cuál conservar o cuál quitar (ej: "solo quiero la de correo X" o "conservar la cuenta Y" o "solo deseo 1 de Disney"), DEBES identificar exactamente los números de Fila (row) correspondientes en "rowsToRenew" y "rowsToExclude".
2. Identifica en "rowsToRenew" los números de Fila (ej: [10, 12]) de las cuentas exactas que el cliente SÍ desea conservar/renovar.
3. Identifica en "rowsToExclude" los números de Fila (ej: [11]) de las cuentas exactas que el cliente desea EXCLUIR/NO renovar/cancelar.
4. Identifica en "platformsToRenew" los nombres de las plataformas a conservar y en "platformsToExclude" las plataformas a excluir.
5. Genera una respuesta empática y clara en "reply" en español confirmando la modificación exacta. Sé muy directo y breve (máximo 2 líneas), informando el cambio y diciendo que recalculas el total. Firma con 🤖 al final.
6. Si el mensaje no indica ninguna intención de quitar o seleccionar un subconjunto de plataformas, pon "shouldModify": false.
7. MUY IMPORTANTE: Si el mensaje del cliente es solo un número (como "1", "2", "3", etc.) o una consulta sobre medios de pago/desglose, DEBES poner "shouldModify": false. NUNCA asumas que un número aislado representa la plataforma a conservar o quitar. Solo modifica si hay palabras explícitas de cancelación/exclusión.

Salida esperada JSON:
{
  "shouldModify": boolean,
  "rowsToRenew": number[], // Nombres/números de Fila exactos a conservar
  "rowsToExclude": number[], // Nombres/números de Fila exactos a quitar
  "platformsToRenew": string[],
  "platformsToExclude": string[],
  "reply": string
}
`;

  try {
    const jsonString = await callDeepSeek(prompt, "Eres un asistente de ventas experto. Responde strictly con JSON.", true);
    return JSON.parse(jsonString);
  } catch (error) {
    console.error("Error en analyzeRenewalModification:", error);
    return { shouldModify: false, rowsToRenew: [], rowsToExclude: [], platformsToRenew: [], platformsToExclude: [], reply: "" };
  }
}

module.exports = {
  parsePurchaseIntent,
  detectPaymentMethod,
  generateCredentialsResponse,
  CHATGPT_2FA_SECURITY_NOTE,
  parsePlanSelection,
  generateEmpatheticFallback,
  detectInitialIntent,
  detectAdminIntent,
  formatDirectCredentials,
  isPaymentReceipt,
  parseAdminQueryIntent,
  generateAdminReport,
  suggestAdminActions,
  editBroadcastPayload,
  generateReactivationResponse,
  isFamilyPlan,
  detectPaymentPromise,
  analyzeAdvisorReason,
  clearCachedSystemPrompt,
  parseScribePdfToRecipe,
  extractIptvAccessUrl,
  getMaskedAccessData,
  callGemini,
  describeImageWithGemini,
  callDeepSeek,
  callDeepSeekVision: callDeepSeekFallback,
  extractImageUrlsForOpenAICompat,
  transcribeAudioWithGemini,
  transcribeAudioWithAgyCli,
  analyzeRenewalModification,
  cleanWhatsAppFormatting
};