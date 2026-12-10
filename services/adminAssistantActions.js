const fs = require('fs');
const path = require('path');
const os = require('os');
const { pool } = require('../database');
const { logAdminAction } = require('../auditService');
const {
  executeManageAiDevices,
  executeClientSlotOperation,
  executeCheckStockAvailability,
  executeSaveEmailVault,
  executeManageWinback,
  executeManageTasks,
  executeManageSaasBots,
  executeCheckEmailInbox,
  executeSaveAccountFamilyInfo
} = require('./adminAssistantModuleActions');

const PENDING_DISPATCH_TTL_MS = 10 * 60 * 1000; // 10 minutos
const MAX_WHATSAPP_BATCH = 25;
const pendingWhatsappDispatches = new Map();

function getDispatchKey(agentEmail, agentName) {
  return String(agentEmail || agentName || 'default').trim().toLowerCase();
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function normalizeWaPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10 && digits.startsWith('3')) return `57${digits}`;
  if (digits.length >= 10 && digits.length <= 15) return digits;
  return '';
}

function getBogotaDateIso(addDays = 0) {
  const bogotaNow = new Date(Date.now() - 5 * 3600 * 1000);
  if (addDays) {
    bogotaNow.setUTCDate(bogotaNow.getUTCDate() + addDays);
  }
  return bogotaNow.toISOString().slice(0, 10);
}

function addDaysToIso(isoDate, days) {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(String(isoDate || ''))
    ? new Date(`${isoDate}T12:00:00Z`)
    : new Date(Date.now() - 5 * 3600 * 1000);
  base.setUTCDate(base.getUTCDate() + Number(days || 30));
  return base.toISOString().slice(0, 10);
}

function parseJsonSafe(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) return null;
  try {
    return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
  } catch {
    return null;
  }
}

/**
 * Invoca Antigravity CLI (callAgyCli) como motor principal del Asistente del Panel,
 * con protección de tamaño para argv y fallback automático a Gemini HTTP.
 */
async function callPanelCliWithFallback(prompt, systemInstruction, { expectJson = false, timeoutMs = 45000, images = [] } = {}) {
  const { callAgyCli, extractJsonFromAgyOutput } = require('../cliAgentService');
  const { callGemini } = require('../aiService');
  const validImages = Array.isArray(images) ? images.filter(img => img && img.data && img.mimeType) : [];
  const totalLen = String(prompt || '').length + String(systemInstruction || '').length;

  if (totalLen < 85000) {
    const tempPaths = [];
    try {
      let cliPrompt = prompt;
      let effectiveTimeout = timeoutMs;
      if (validImages.length > 0) {
        validImages.forEach((img, idx) => {
          const rawExt = String(img.mimeType.split('/')[1] || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '');
          const ext = rawExt === 'jpeg' ? 'jpg' : (rawExt || 'jpg');
          const tmpFile = path.join(os.tmpdir(), `sheerit_panel_img_${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${idx}.${ext}`);
          fs.writeFileSync(tmpFile, Buffer.from(img.data, 'base64'));
          tempPaths.push(tmpFile);
        });
        cliPrompt = `${prompt}\n\n[IMÁGENES ADJUNTAS POR EL ASESOR]: Usa tu herramienta de lectura de archivos (read_file) para inspeccionar directamente estas rutas antes de responder: ${tempPaths.join(', ')}. NO generes imágenes nuevas ni devuelvas rutas file:// en tu respuesta.`;
        effectiveTimeout = Math.max(timeoutMs, 75000);
      }

      const cliRaw = await callAgyCli(cliPrompt, systemInstruction, null, { timeoutMs: effectiveTimeout });
      if (cliRaw && cliRaw.trim()) {
        if (expectJson) {
          const parsed = extractJsonFromAgyOutput(cliRaw) || parseJsonSafe(cliRaw);
          if (parsed) return parsed;
        } else {
          try {
            const outer = JSON.parse(cliRaw);
            if (outer && typeof outer.response === 'string' && outer.response.trim()) {
              return outer.response.trim();
            }
          } catch (_) {}
          return cliRaw.trim();
        }
      }
    } catch (cliErr) {
      console.warn('[AdminAssistant] callAgyCli falló, usando fallback a Gemini:', cliErr.message);
    } finally {
      for (const p of tempPaths) {
        try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
      }
    }
  } else {
    console.warn(`[AdminAssistant] Prompt excede límite seguro para CLI (${totalLen} chars), usando fallback a Gemini.`);
  }

  const mediaData = validImages.map(img => ({
    data: img.data,
    mimeType: img.mimeType === 'image/jpg' ? 'image/jpeg' : img.mimeType
  }));
  const raw = await callGemini(prompt, systemInstruction, expectJson, mediaData.length > 0 ? mediaData : null);
  if (expectJson) {
    return parseJsonSafe(raw);
  }
  return raw;
}

function looksLikeActionIntent(query) {
  const text = String(query || '').trim();
  return text.length >= 3;
}

async function classifyAdminAction({ query, history = [], agentName = 'Asesor' }) {
  const todayIso = getBogotaDateIso(0);
  const recentHistory = (Array.isArray(history) ? history : [])
    .slice(-4)
    .map(m => `${m.role === 'user' || m.sender === 'user' ? agentName : 'Asistente'}: ${String(m.content || m.text || '').slice(0, 260)}`)
    .join('\n');

  const systemPrompt = `Eres un clasificador estricto de ACCIONES ADMINISTRATIVAS para el panel de Sheerit.
Hoy en Colombia (Bogotá) es: ${todayIso}.
Responde ÚNICAMENTE con un objeto JSON válido, sin texto adicional.

REGLAS CLAVE:
- Si el usuario pide hacer algo usando cortesía en forma de pregunta ("puedes ponerlo en el sistema?", "me ayudas a renovar...", "puedes buscar la coincidencia exacta?", "y de enviarle a los que se quejaron?"), ESO SÍ ES UNA ACCIÓN, NO "none".
- Si el usuario está dando datos de seguimiento a un mensaje anterior del historial (ej. antes dijo "renové apple de estebansparrow" y ahora dice "fue por nu new generation 2 directo 86900"), COMBINA el contexto del historial con el mensaje actual para llenar todos los params de la acción.
- Devuelve {"action":"none","params":{}} SOLO cuando sea una consulta de auditoría histórica ("¿quién trabajó el 15 de julio?", "¿quién modificó X?"), nómina, política de Wiki, clave de la Bóveda o saludo genérico.

ACCIONES DISPONIBLES:

1. "record_account_renewal": Registrar renovación/compra O actualizar el vencimiento de una o varias cuentas maestras/proveedor (ej. "renové la de sparrow por 86900", "pagué alzap1479 de netflix 45000 con nequi", "pagué netflix con 9368 la de correo1@gmail.com correo2@gmail.com", "actualiza la cuenta de apple de jacksparrow de un mes para adelante").
   params: {
     "account_query": "texto o correo clave de la cuenta (ej. sparrow, jacksparrow, alzap1479@gmail.com)",
     "account_queries": ["opcional array de correos o cuentas si el usuario mencionó 2 o más cuentas en el mismo mensaje"],
     "platform": "opcional (NETFLIX, SPOTIFY, DISNEY, APPLE, APPLE ONE, CLAUDE, GPT, etc.)",
     "amount_paid": número en COP (0 si no mencionó monto),
     "provider": "opcional (Directo, Net, Proveedor, etc.)",
     "payment_method": "opcional (Nequi, Bancolombia, Nu, Tarjeta, Credito Facil Codensa, etc.)",
     "duration_days": número opcional (default 30; si dice "1 mes" = 30, "3 meses" = 90),
     "expiration_date": "opcional YYYY-MM-DD si la indicó explícitamente",
     "notes": "opcional"
   }

2. "assign_task": Crear y asignar una tarea/labor en el tablero de Labores (heavy_tickets) (ej. "asígnale a Carol revisar el pago de Juan", "crea una tarea urgente para Melissa: cambiar clave de Netflix").
   params: {
     "title": "título corto y claro de la tarea",
     "description": "detalle completo",
     "assigned_agent": "nombre del asesor o null si es general (ej. Carol, Melissa, Esteban)",
     "priority": "low | medium | high | urgent"
   }

3. "record_cash_flow": Registrar un gasto/egreso o ingreso manual en caja (ej. "registra un gasto de 35000 en publicidad", "ingresaron 120000 de venta directa").
   params: {
     "type": "expense | income",
     "amount": número en COP,
     "platform": "categoría o plataforma (ej. GENERAL, PUBLICIDAD, NETFLIX, NOMINA, etc.)",
     "description": "descripción clara del movimiento",
     "entry_date": "YYYY-MM-DD (default ${todayIso})"
   }

4. "update_client_expiration": Cambiar la fecha de vencimiento (deben) de un cliente específico en Base de Datos / Excel (ej. "cámbiale el vencimiento de Netflix al 3164602833 para el 2027-01-15").
   params: {
     "phone": "teléfono del cliente (solo dígitos)",
     "platform": "plataforma (ej. NETFLIX, SPOTIFY, APPLE TV)",
     "new_date": "YYYY-MM-DD"
   }

5. "create_reminder": Programar un recordatorio automático de WhatsApp en un grupo (ej. "pon un recordatorio todos los días a las 10am para revisar Spotify", "avísame mañana a las 3pm de pagar servidor").
   params: {
     "title": "título del recordatorio",
     "message": "texto del recordatorio",
     "type": "once | recurring",
     "time": "HH:MM en formato 24h (ej. 10:00, 15:00)",
     "datetime": "opcional ISO YYYY-MM-DDTHH:MM:00 si type es once",
     "days": [1,2,3,4,5,6,0],
     "target_group": "general | errors | cobros"
   }

6. "prepare_whatsapp_dispatch": Preparar un envío de mensaje de WhatsApp a clientes O listar quiénes se quejaron recientemente para enviarles mensaje (SIEMPRE muestra vista previa y pide confirmación antes de enviar).
   params: {
     "target_mode": "complaints | account_email | phones",
     "platform": "opcional (NETFLIX, SPOTIFY, DISNEY, CLAUDE, GPT, etc.)",
     "account_email": "opcional si target_mode es account_email",
     "phones": ["opcional array de teléfonos si target_mode es phones"],
     "hours_back": número opcional de horas hacia atrás (default 24, máx 168),
     "message_text": "texto del mensaje si el usuario lo dio, o '' si solo pidió ver quiénes se quejaron"
   }

7. "manage_ai_devices": Consultar cuántos dispositivos IA (Claude/GPT) lleva un cliente o resetear sus dispositivos a 0/3 (ej. "cuántos dispositivos lleva Nikolas Mendoza", "resetea los dispositivos de 3214747625").
   params: { "mode": "query | reset", "client_query": "nombre o teléfono", "phone": "opcional", "account_email": "opcional" }

8. "client_slot_operation": Consultar los servicios/credenciales de un cliente O listar todos los clientes de una cuenta matriz en Base de Datos, editar campos de su fila (contraseña, correo, PIN, customer_mail, observaciones) o cortar un servicio / liberar casilla virgen (ej. "busca a Hugo Avila", "57 310 7981477 cual es el apple id del cliente?", "quienes estan en sheerit 6 de apple?", "que clientes estan en esa cuenta?", "cambia la contraseña de alzap1479 a nueva123 en toda la cuenta", "corta el Netflix de 3164602833 y deja casilla virgen").
   params: {
     "subaction": "lookup | edit_fields | cut_service",
     "client_query": "OBLIGATORIO: nombre, teléfono o correo/alias de cuenta (ej. sheerit6, estebansparrow, 3107981477). Si preguntan por 'esa cuenta', tómala del historial.",
     "platform": "opcional",
     "row_number": número opcional,
     "fields": { "contraseña": "...", "correo": "...", "customer_mail": "...", "pin_perfil": "...", "observaciones": "..." },
     "apply_password_to_account": boolean opcional,
     "leave_virgin": boolean opcional (default true en cut_service),
     "reason": "motivo opcional en cut_service"
   }

9. "check_stock_availability": Consultar stock/cupos libres en tiempo real de una plataforma o de todo el inventario, incluyendo enlaces de invitación familiar y direcciones guardadas (ej. "cuántos cupos libres hay de Netflix", "cuáles son las libres de spotify", "tienes el enlace de alguna de spotify?", "qué plataformas están agotadas", "muéstrame el stock").
   params: { "platform": "opcional (vacío para resumen general; si preguntan por 'alguna' de Spotify/YouTube/etc., toma la plataforma del historial reciente)" }

10. "save_email_vault": Guardar o actualizar un correo y su contraseña/App Password/notas en la Bóveda Cifrada AES-256 (ej. "guarda en la bóveda nuevo@gmail.com con clave X").
    params: { "email": "correo@...", "email_password": "opcional", "app_password": "opcional", "provider": "opcional", "notes": "opcional" }

11. "manage_winback": Consultar estado de la campaña de reactivación Win-Back, pausarla, reanudarla o cambiar intervalo/tope/plantilla (ej. "cómo va el winback", "pausa la campaña de reactivación", "cambia el winback a cada 15 minutos").
    params: { "subaction": "status | pause | resume | update_config", "interval_minutes": número opcional, "daily_cap": número opcional, "message_template": "opcional" }

12. "manage_tasks": Ver tareas pendientes en el tablero de Labores (todas o de un asesor) o marcar una tarea #ID como completada (ej. "qué tareas pendientes tiene Carol", "completa la tarea #14").
    params: { "subaction": "list | complete", "assigned_agent": "opcional", "task_id": número opcional }

13. "manage_saas_bots": Consultar estado de los clientes de Bots SaaS (/mi-bot, como Kromex/Johann) y tickets de bugs abiertos, o marcar un ticket SaaS #ID como resuelto (ej. "cómo va Johann / Kromex", "marca el ticket saas #22 como resuelto").
    params: { "subaction": "status | resolve_ticket", "ticket_id": número opcional, "admin_notes": "opcional" }

14. "check_email_inbox": Leer en vivo la bandeja de entrada de Gmail de una cuenta matriz para ver los últimos correos, códigos OTP/verificación o enlaces de inicio de sesión que llegaron (ej. "código que llegó a sheeritdediagama?", "código que llegó a la bandeja", "últimos correos de alzap1479", "enlace de claude en sheeritdediagama", "a la bandeja de correo"). SIEMPRE usa esta acción (y NO client_slot_operation) cuando pidan un código, link o mensaje que llegó al correo/bandeja. Si el usuario no repite el correo en el mensaje actual ("a la bandeja de correo"), toma el correo del historial reciente.
    params: { "email_query": "correo o alias de la bandeja (ej. sheeritdediagama, alzap1479@gmail.com)", "platform": "opcional (claude, netflix, disney, gpt, apple, etc.)", "limit": número opcional (default 6) }

15. "save_account_family_info": Guardar o actualizar el enlace de invitación familiar (Spotify/YouTube/Apple/Gemini) y/o la dirección de una cuenta matriz (ej. "guarda el enlace https://spotify.com/... de sheerit6@gmail.com", "guarda la dirección Cl. 85... en celulardiagama").
    params: { "account_email": "correo de la cuenta matriz", "platform": "opcional (ej. SPOTIFY)", "invite_link": "opcional URL de invitación", "family_address": "opcional dirección familiar" }

16. "list_overdue_clients": Listar clientes vencidos, en mora o pendientes de corte en Base de Datos (ej. "qn hay pa cortar?", "quién hay para cortar", "cuáles de apple one están vencidas?", "clientes vencidos hoy", "quién está vencido de netflix"). NUNCA uses client_slot_operation para preguntas generales de quién está vencido o para cortar.
    params: { "platform": "opcional (ej. APPLE ONE, NETFLIX, SPOTIFY, GPT — vacío para todas)", "days_overdue_min": número opcional (default 0 para incluir vencidos hoy y días anteriores; usa 3 si piden explícitamente >3 días o corte estricto), "limit": número opcional (default 35) }

17. "create_and_deliver_sale": Crear y asignar una cuenta nueva de streaming a un cliente (tomando un cupo libre del inventario en MariaDB/Excel) y enviarle sus credenciales por WhatsApp (ej. "enviale una de disney a 57 314 3974813 se llama luisa y haz la cuenta", "creale una cuenta de netflix a Juan 3101234567 y enviasela"). Si en el historial pidieron crear/enviar una cuenta y en el mensaje actual dan el número y nombre, usa esta acción. NUNCA uses prepare_whatsapp_dispatch para crear y entregar cuentas nuevas.
    params: { "phone": "teléfono del cliente (solo dígitos)", "name": "nombre del cliente", "platform": "plataforma (DISNEY, NETFLIX, SPOTIFY, AMAZON, HBO, etc.)", "duration_months": número opcional (default 1), "total": número opcional (default 0), "payment_method": "opcional (default Asistente IA)", "send_whatsapp": boolean opcional (default true) }

18. "manage_claude_workspace": Consultar usuarios/saldos, crear usuario nuevo, recargar saldo/presupuesto o renovar/extender días de Claude Personal (sheerit.co/claude, tabla claude_workspace_users en MariaDB). Úsala cuando pregunten por usuarios de Claude Personal/Workspace, su saldo, consumo o vencimiento, o pidan crear, recargar saldo o renovar un usuario de sheerit.co/claude.
    params: {
      "subaction": "query | create | recharge | renew",
      "user_query": "opcional: username, nombre, teléfono o 'all' para listar todos",
      "username": "opcional para create (si no se da, se autogenera)",
      "display_name": "nombre del cliente (para create)",
      "phone": "teléfono del cliente (opcional)",
      "password": "opcional para create (si no se da, se autogenera)",
      "plan_name": "opcional (default 'Claude Personal 60K')",
      "monthly_price": número opcional en COP (default 60000),
      "days": número opcional de días para create o renew (default 30),
      "amount_cop": número opcional en COP para recargar saldo (ej. 30000, 70000),
      "amount_usd": número opcional en USD para recargar saldo (ej. 5, 10),
      "notes": "opcional"
    }

19. "adjust_master_account_slots": Agregar o quitar cupos libres a una cuenta matriz existente (ej. "agregale un cupo a la cuenta de claude max jordimemesmomazosdick@gmail.com porque se vendió por fuera", "sumale 1 cupo a sheerit08 de netflix para...", "quitale 1 cupo libre a correo@gmail.com"). Úsala cuando pidan crear/agregar/sumar/quitar un cupo adicional en una cuenta matriz existente. IMPORTANTE: si piden agregar cupos (delta > 0) pero NO explicaron el motivo / para qué, deja "reason": "" para que el sistema se lo pregunte obligatoriamente antes de crearlo.
    params: {
      "account_query": "correo o parte del correo de la cuenta matriz",
      "platform": "opcional (CLAUDE MAX, NETFLIX, SPOTIFY, DISNEY, etc.)",
      "delta": número entero (+1, +2, -1; default 1),
      "reason": "motivo explícito dado por el asesor sobre para qué se necesita el cupo adicional (vacío si no lo dijo)"
    }`;

  const prompt = `${recentHistory ? `Historial reciente:\n${recentHistory}\n\n` : ''}Mensaje actual de ${agentName}: "${query}"\n\nDevuelve únicamente el JSON:`;
  return await callPanelCliWithFallback(prompt, systemPrompt, { expectJson: true, timeoutMs: 45000 });
}

async function resolveDefaultPlatformCost(email, platform) {
  try {
    if (email) {
      const [histRows] = await pool.query(
        `SELECT amount_paid FROM account_renewals WHERE LOWER(account_email) = LOWER(?) AND amount_paid > 0 ORDER BY id DESC LIMIT 1`,
        [email]
      );
      if (histRows.length > 0 && Number(histRows[0].amount_paid) > 0) {
        return Number(histRows[0].amount_paid);
      }
      const [costByEmail] = await pool.query(
        `SELECT total_cost FROM streaming_costs WHERE LOWER(email) = LOWER(?) AND total_cost > 0 ORDER BY id DESC LIMIT 1`,
        [email]
      );
      if (costByEmail.length > 0 && Number(costByEmail[0].total_cost) > 0) {
        return Number(costByEmail[0].total_cost);
      }
    }
    if (platform) {
      const [costByPlatform] = await pool.query(
        `SELECT total_cost FROM streaming_costs WHERE UPPER(TRIM(platform)) = UPPER(TRIM(?)) AND total_cost > 0 ORDER BY id DESC LIMIT 1`,
        [platform]
      );
      if (costByPlatform.length > 0 && Number(costByPlatform[0].total_cost) > 0) {
        return Number(costByPlatform[0].total_cost);
      }
    }
  } catch (_) {}
  return 0;
}

async function executeRecordAccountRenewal(params, ctx) {
  const { agentName, agentEmail } = ctx;
  const { recordAccountRenewal } = require('../accountingService');
  const accountQuery = String(params.account_query || '').trim();

  // Soportar múltiples correos/cuentas en un solo mensaje
  let accountList = [];
  if (Array.isArray(params.account_queries) && params.account_queries.length > 0) {
    accountList = params.account_queries.map(q => String(q || '').trim()).filter(Boolean);
  } else {
    const emailMatches = accountQuery.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || [];
    if (emailMatches.length >= 2) {
      accountList = [...new Set(emailMatches.map(e => e.trim()))];
    }
  }

  if (accountList.length > 1) {
    const results = [];
    for (const singleQuery of accountList) {
      const res = await executeRecordAccountRenewal({ ...params, account_query: singleQuery, account_queries: undefined }, ctx);
      results.push({ query: singleQuery, res });
    }
    const succeeded = results.filter(r => r.res && r.res.executed);
    const lines = results.map(r => {
      if (r.res && r.res.executed && r.res.summaryLine) return `✅ ${r.res.summaryLine}`;
      return `⚠️ \`${r.query}\`: ${(r.res?.answer || 'No se pudo procesar').split('\n')[0]}`;
    });
    return {
      executed: succeeded.length > 0,
      action: 'record_account_renewal',
      answer: `📋 **Resultado de renovaciones (${succeeded.length}/${results.length} registradas)**\n\n${lines.join('\n')}\n\n• **Registrado por:** ${agentName}`,
      buttons: [{ label: '📊 Ver en Contabilidad & Renovaciones', tab: 'accounting' }]
    };
  }

  const platformFilter = String(params.platform || '').trim().toUpperCase();
  let amountPaid = Number(params.amount_paid || 0);

  if (!accountQuery) {
    return {
      executed: false,
      answer: '⚠️ Para registrar la renovación necesito saber a qué **cuenta o correo** corresponde (por ejemplo: *"renové alzap1479@gmail.com de Netflix por 45000"*).',
      buttons: [{ label: '📊 Ir a Contabilidad & Renovaciones', tab: 'accounting' }]
    };
  }

  const buildSearchTerms = (raw) => {
    const clean = raw.toLowerCase().trim();
    const terms = [clean];
    const parts = clean.split(/[\s._-]+/).filter(p => p.length >= 4);
    parts.forEach(p => { if (!terms.includes(p)) terms.push(p); });
    // Si es una palabra compuesta tipo "jacksparrow", probar sufijo/prefijo de 5-7 letras (ej. "sparrow")
    if (clean.length >= 8 && !clean.includes('@')) {
      for (const len of [7, 6, 5]) {
        const suffix = clean.slice(-len);
        if (!terms.includes(suffix)) terms.push(suffix);
      }
    }
    return terms;
  };

  const searchTerms = buildSearchTerms(accountQuery);
  let rows = [];
  for (const term of searchTerms) {
    const like = `%${term}%`;
    const [found] = await pool.query(
      `SELECT streaming, correo, MAX(vencimiento) AS vencimiento, MAX(metodo_pago) AS metodo_pago, COUNT(*) AS slots
       FROM inventory_slots
       WHERE (LOWER(correo) LIKE LOWER(?) OR LOWER(customer_mail) LIKE LOWER(?) OR LOWER(observaciones) LIKE LOWER(?) OR LOWER(nombre) LIKE LOWER(?))
         AND correo IS NOT NULL AND TRIM(correo) != ''
       GROUP BY streaming, correo
       ORDER BY slots DESC
       LIMIT 12`,
      [like, like, like, like]
    );
    if (found.length > 0) {
      rows = found;
      break;
    }
  }

  // También buscar en account_renewals si no apareció en inventory_slots
  let candidates = rows.map(r => ({
    platform: String(r.streaming || '').trim().toUpperCase(),
    email: String(r.correo || '').trim(),
    vencimiento: r.vencimiento || '',
    payment_method: r.metodo_pago || '',
    slots: Number(r.slots || 5)
  }));

  if (candidates.length === 0) {
    for (const term of searchTerms) {
      const like = `%${term}%`;
      const [histRows] = await pool.query(
        `SELECT platform, account_email AS email, MAX(provider) AS provider, MAX(payment_method) AS payment_method, MAX(profile_slots) AS slots
         FROM account_renewals
         WHERE LOWER(account_email) LIKE LOWER(?) OR LOWER(notes) LIKE LOWER(?) OR LOWER(provider) LIKE LOWER(?)
         GROUP BY platform, account_email
         LIMIT 8`,
        [like, like, like]
      );
      if (histRows.length > 0) {
        candidates = histRows.map(r => ({
          platform: String(r.platform || '').trim().toUpperCase(),
          email: String(r.email || '').trim(),
          provider: r.provider || '',
          payment_method: r.payment_method || '',
          slots: Number(r.slots || 5)
        }));
        break;
      }
    }
  }

  if (platformFilter) {
    const narrowed = candidates.filter(c => c.platform.includes(platformFilter) || platformFilter.includes(c.platform));
    if (narrowed.length > 0) candidates = narrowed;
  }

  // Si todas las coincidencias comparten el MISMO correo (ej. APPLE ONE + APPLE TV en Estebansparrow3@icloud.com),
  // elegir la plataforma principal (la de mayor cantidad de cupos, excluyendo compañeras implícitas como APPLE TV)
  const uniqueEmails = new Set(candidates.map(c => c.email.toLowerCase()));
  if (candidates.length > 1 && uniqueEmails.size === 1) {
    const primary = candidates.find(c => !['APPLE TV', 'SPOTIFY OWNER', 'YOUTUBE OWNER'].includes(c.platform)) || candidates[0];
    candidates = [primary];
  }

  if (candidates.length === 0) {
    // Si el usuario dio un correo explícito con @ y plataforma, registrarlo directo aunque no exista aún en inventory_slots
    if (accountQuery.includes('@') && platformFilter) {
      candidates = [{ platform: platformFilter, email: accountQuery, slots: 5, payment_method: '' }];
    } else {
      return {
        executed: false,
        answer: `🔍 Busqué **"${accountQuery}"** en \`inventory_slots\` y en el historial de renovaciones, pero **no encontré ninguna cuenta con ese nombre/correo**.\n\nDime el **correo exacto** y la **plataforma** (ej: *"renové correo@gmail.com de Netflix por $${amountPaid ? amountPaid.toLocaleString('es-CO') : '86.900'}"*) y la registro de inmediato.`,
        buttons: [{ label: '📊 Ir a Contabilidad & Renovaciones', tab: 'accounting' }]
      };
    }
  }

  if (candidates.length > 1) {
    const listText = candidates
      .slice(0, 8)
      .map((c, idx) => `${idx + 1}. **${c.platform}** — \`${c.email}\` (${c.slots} cupos)`)
      .join('\n');
    return {
      executed: false,
      answer: `Encontré **${candidates.length} cuentas** que coinciden con **"${accountQuery}"**:\n\n${listText}\n\nIndícame **cuál de estas** renovaste${amountPaid ? ` por **$${amountPaid.toLocaleString('es-CO')} COP**` : ''} (dime la plataforma o el correo exacto) y la registro al instante.`,
      buttons: [{ label: '📊 Ir a Contabilidad & Renovaciones', tab: 'accounting' }]
    };
  }

  const target = candidates[0];
  let inferredCostNote = '';
  if (amountPaid <= 0) {
    const inferredAmount = await resolveDefaultPlatformCost(target.email, target.platform);
    if (inferredAmount > 0) {
      amountPaid = inferredAmount;
      inferredCostNote = ' *(costo base inferido del historial/catálogo)*';
    }
  }
  const todayIso = getBogotaDateIso(0);
  const durationDays = Number(params.duration_days) > 0 ? Number(params.duration_days) : 30;
  const expirationDate = /^\d{4}-\d{2}-\d{2}$/.test(String(params.expiration_date || ''))
    ? String(params.expiration_date)
    : addDaysToIso(todayIso, durationDays);

  const result = await recordAccountRenewal({
    platform: target.platform,
    account_email: target.email,
    provider: params.provider || target.provider || 'Directo',
    payment_method: params.payment_method || target.payment_method || 'Registrado vía Asistente IA',
    amount_paid: amountPaid,
    renewal_date: todayIso,
    expiration_date: expirationDate,
    duration_days: durationDays,
    profile_slots: target.slots || 5,
    notes: params.notes || `Registrado por ${agentName} desde Asistente Sheerit`,
    registered_by: agentName || 'Admin',
    sync_to_cash_flow: amountPaid > 0,
    sync_to_excel: true
  });

  // Sincronizar también filas compañeras de la misma cuenta matriz (ej. APPLE TV cuando se renueva APPLE ONE, SPOTIFY OWNER con SPOTIFY, etc.)
  const companionMap = {
    'APPLE ONE': ['APPLE TV'],
    'SPOTIFY': ['SPOTIFY OWNER'],
    'YOUTUBE': ['YOUTUBE OWNER'],
    'NETFLIX': ['NETFLIX EXTRA']
  };
  const companions = companionMap[target.platform] || [];
  let companionSyncedCount = 0;
  if (companions.length > 0) {
    try {
      const { updateExcelData } = require('../apiService');
      const [compRows] = await pool.query(
        `SELECT slot_row_num FROM inventory_slots WHERE LOWER(correo) = LOWER(?) AND UPPER(TRIM(streaming)) IN (?)`,
        [target.email, companions]
      );
      for (const cr of compRows) {
        await updateExcelData(cr.slot_row_num, { vencimiento: expirationDate });
        companionSyncedCount++;
      }
    } catch (_) {}
  }

  logAdminAction({
    agentEmail,
    agentName,
    action: 'AI_ASSISTANT_RECORD_RENEWAL',
    target: target.email,
    details: { platform: target.platform, amount_paid: amountPaid, renewal_date: todayIso, expiration_date: expirationDate, id: result?.id }
  });

  const dupNote = result?.deduplicated ? '\n\n*(Nota: ya existía un registro idéntico creado en los últimos 10 minutos, así que se evitó duplicarlo).*': '';
  return {
    executed: true,
    action: 'record_account_renewal',
    summaryLine: `\`${target.email}\` (**${target.platform}**) — **$${amountPaid.toLocaleString('es-CO')} COP**${inferredCostNote} · vence **${expirationDate}**${result?.deduplicated ? ' *(ya existía reciente)*' : ''}`,
    answer: `✅ **Renovación maestra registrada exitosamente**\n\n` +
      `• **Cuenta:** \`${target.email}\`\n` +
      `• **Plataforma:** **${target.platform}**\n` +
      `• **Monto registrado:** **$${amountPaid.toLocaleString('es-CO')} COP** *(descontado en Flujo de Caja)*${inferredCostNote}\n` +
      `• **Fecha renovación:** ${todayIso}\n` +
      `• **Nuevo vencimiento matriz:** **${expirationDate}** *(sincronizado con MariaDB y Excel)*\n` +
      `• **Registrado por:** ${agentName}${dupNote}`,
    buttons: [{ label: '📊 Ver en Contabilidad & Renovaciones', tab: 'accounting' }]
  };
}

async function executeListOverdueClients(params) {
  const todayIso = getBogotaDateIso(0);
  const platformFilter = String(params.platform || '').trim().toUpperCase();
  const daysMin = Math.max(0, Number(params.days_overdue_min || 0));
  const limit = Math.min(60, Math.max(5, Number(params.limit || 35)));

  const sql = `SELECT slot_row_num, streaming, correo, nombre, apellido, numero, whatsapp, deben
    FROM inventory_slots
    WHERE nombre IS NOT NULL AND TRIM(nombre) != ''
      AND deben IS NOT NULL AND TRIM(deben) != ''
      AND deben REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      AND deben <= ?
      ${platformFilter ? 'AND UPPER(streaming) LIKE ?' : ''}
    ORDER BY deben ASC, slot_row_num ASC
    LIMIT 200`;
  const sqlParams = platformFilter ? [todayIso, `%${platformFilter}%`] : [todayIso];
  const [rows] = await pool.query(sql, sqlParams);

  const todayMs = new Date(`${todayIso}T12:00:00Z`).getTime();
  const matched = rows
    .map(row => {
      const dueMs = new Date(`${row.deben}T12:00:00Z`).getTime();
      const daysOverdue = Math.floor((todayMs - dueMs) / 86400000);
      return { ...row, daysOverdue };
    })
    .filter(r => r.daysOverdue >= daysMin);

  if (matched.length === 0) {
    return {
      executed: true,
      action: 'list_overdue_clients',
      answer: `✅ No hay clientes vencidos${platformFilter ? ` en **${platformFilter}**` : ''} con fecha de corte \`<= ${todayIso}\`${daysMin > 0 ? ` (mínimo ${daysMin} día(s) de mora)` : ''}.`,
      buttons: [{ label: '🗂️ Ir a Base de Datos', tab: 'db' }]
    };
  }

  const lines = matched.slice(0, limit).map(r => {
    const icon = r.daysOverdue >= 3
      ? `🔴 Corte (${r.daysOverdue}d)`
      : (r.daysOverdue >= 1 ? `🟠 Mora (${r.daysOverdue}d)` : '🟡 Vence hoy');
    const fullName = `${r.nombre || ''} ${r.apellido || ''}`.trim() || r.whatsapp || 'Sin nombre';
    const phone = r.numero || 'Sin teléfono';
    return `• ${icon} | **${r.streaming}** — **${fullName}** (\`${phone}\`) · Cuenta: \`${r.correo || 'N/A'}\` · Fila #${r.slot_row_num} · Deben: \`${r.deben}\``;
  });

  const extraNote = matched.length > limit ? `\n\n*(Mostrando ${limit} de ${matched.length} registros vencidos).*` : '';
  return {
    executed: true,
    action: 'list_overdue_clients',
    answer: `⏰ **Clientes vencidos / pendientes de corte${platformFilter ? ` (${platformFilter})` : ''} (${matched.length})**\n*Corte calculado a hoy \`${todayIso}\`*\n\n${lines.join('\n')}${extraNote}`,
    buttons: [{ label: '🗂️ Ir a Base de Datos', tab: 'db' }]
  };
}

async function executeCreateAndDeliverSale(params, { agentName, agentEmail, waClient }) {
  const phone = normalizeWaPhone(params.phone);
  const clientName = String(params.name || '').trim() || 'Cliente';
  const platform = String(params.platform || '').trim().toUpperCase();
  const durationMonths = Number(params.duration_months || 1) || 1;
  const total = Number(params.total || 0) || 0;
  const paymentMethod = String(params.payment_method || 'Asistente IA').trim();
  const shouldSendWhatsapp = params.send_whatsapp !== false;

  if (!phone || !platform) {
    return {
      executed: false,
      answer: `⚠️ Para crear y entregar la cuenta necesito **teléfono válido** y **plataforma** (por ejemplo: *"creale una de Disney a Luisa 573143974813"*).`,
      buttons: [{ label: '🗂️ Ir a Base de Datos', tab: 'db' }]
    };
  }

  let subscriptionType = 'mensual';
  if (durationMonths === 3) subscriptionType = 'trimestral';
  else if (durationMonths === 6) subscriptionType = 'semestral';
  else if (durationMonths === 12) subscriptionType = 'anual';

  const { recordNewSale } = require('../salesRegistryService');
  const userState = {
    isRenewal: false,
    items: [{
      platform: { name: platform },
      platformName: platform
    }],
    subscriptionType,
    nombre: clientName,
    total
  };

  const results = await recordNewSale(`${phone}@c.us`, userState, paymentMethod, durationMonths);
  const assigned = Array.isArray(results) ? results[0] : null;
  const passwordVal = assigned?.contraseña || assigned?.contrasena || assigned?.password || '';
  const expirationVal = assigned?.vencimiento || assigned?.newExpiration || assigned?.deben || getBogotaDateIso(30 * durationMonths);

  if (!assigned || !assigned.correo || assigned.status === 'failed') {
    return {
      executed: false,
      action: 'create_and_deliver_sale',
      answer: `❌ No pude asignar un cupo libre de **${platform}** para **${clientName}** (\`${phone}\`). Es posible que no haya stock libre disponible en este momento.`,
      buttons: [{ label: '📦 Ver Stock Libre', tab: 'analytics' }]
    };
  }

  let waSent = false;
  let waError = '';
  if (shouldSendWhatsapp) {
    if (!waClient) {
      waError = 'Cliente de WhatsApp no inicializado en el servidor';
    } else {
      try {
        const numId = await waClient.getNumberId(phone);
        if (!numId) {
          waError = `El número \`${phone}\` no tiene WhatsApp activo`;
        } else {
          const pinLine = assigned.pin ? `\n🔐 *PIN:* ${assigned.pin}` : '';
          const waMsg = `¡Hola ${clientName}! 🎉 Aquí tienes los accesos de tu cuenta de *${platform}*:\n\n` +
            `📧 *Correo:* ${assigned.correo}\n` +
            `🔑 *Contraseña:* ${passwordVal || 'Consultar con soporte'}${pinLine}\n` +
            `📅 *Vencimiento:* ${expirationVal}\n\n` +
            `Cualquier duda o si necesitas código de inicio de sesión, escríbenos por aquí. ¡Que la disfrutes! ✨`;
          await waClient.sendMessage(numId._serialized, waMsg);
          waSent = true;
        }
      } catch (e) {
        waError = e.message;
      }
    }
  }

  logAdminAction({
    agentEmail,
    agentName,
    action: 'AI_ASSISTANT_CREATE_AND_DELIVER_SALE',
    target: phone,
    details: {
      clientName,
      platform,
      correo: assigned.correo,
      rowNumber: assigned.rowNumber,
      vencimiento: expirationVal,
      waSent,
      waError: waError || null
    }
  });

  const waStatusLine = shouldSendWhatsapp
    ? (waSent ? '✅ **WhatsApp:** Credenciales enviadas al cliente' : `⚠️ **WhatsApp no enviado:** ${waError}`)
    : 'ℹ️ **WhatsApp:** No solicitado (solo registrada en BD)';

  return {
    executed: true,
    action: 'create_and_deliver_sale',
    answer: `✅ **Cuenta creada y asignada exitosamente**\n\n` +
      `• **Cliente:** ${clientName} (\`${phone}\`)\n` +
      `• **Plataforma:** **${platform}** (Fila #${assigned.rowNumber || 'N/A'})\n` +
      `• **Correo:** \`${assigned.correo}\`\n` +
      `• **Contraseña:** \`${passwordVal || 'N/A'}\`${assigned.pin ? `\n• **PIN:** \`${assigned.pin}\`` : ''}\n` +
      `• **Vencimiento:** **${expirationVal}**\n` +
      `• ${waStatusLine}\n` +
      `• **Autorizado por:** ${agentName}`,
    buttons: [{ label: '🗂️ Ir a Base de Datos', tab: 'db' }]
  };
}

async function executeAssignTask(params, { agentName, agentEmail }) {
  const title = String(params.title || '').trim();
  if (!title) {
    return {
      executed: false,
      answer: '⚠️ Dime qué tarea quieres crear y a quién asignársela (ej: *"asígnale a Carol revisar el pago de Juan"*).',
      buttons: [{ label: '🎫 Ir a Tickets y Labores', tab: 'tickets' }]
    };
  }

  const validPriorities = new Set(['low', 'medium', 'high', 'urgent']);
  const priority = validPriorities.has(String(params.priority || '').toLowerCase())
    ? String(params.priority).toLowerCase()
    : 'medium';

  let assignedAgent = params.assigned_agent ? String(params.assigned_agent).trim() : null;
  if (assignedAgent) {
    try {
      const [agents] = await pool.query(
        `SELECT fullname, username FROM agents WHERE status != 'inactive' OR status IS NULL`
      );
      const needle = assignedAgent.toLowerCase();
      const matched = agents.find(a =>
        String(a.fullname || '').toLowerCase().includes(needle) ||
        String(a.username || '').toLowerCase().includes(needle)
      );
      if (matched && matched.fullname) {
        assignedAgent = matched.fullname;
      }
    } catch (_) {}
  }

  const { ensureHeavyTicketNotificationSchema, notifyHeavyTicketStakeholders } = require('./heavyTicketNotifications');
  await ensureHeavyTicketNotificationSchema(pool);

  const description = String(params.description || title).trim();
  const [res] = await pool.query(
    'INSERT INTO heavy_tickets (title, description, priority, assigned_agent, created_by_email, created_by_name) VALUES (?, ?, ?, ?, ?, ?)',
    [title.slice(0, 255), description, priority, assignedAgent, agentEmail || null, agentName || null]
  );
  const ticketId = res.insertId;

  await pool.query(
    'INSERT INTO heavy_ticket_comments (ticket_id, agent_name, comment) VALUES (?, ?, ?)',
    [ticketId, agentName || 'Admin', `Tarea creada y asignada vía Asistente Sheerit por ${agentName || 'Admin'}.`]
  ).catch(() => {});

  if (assignedAgent) {
    await notifyHeavyTicketStakeholders(pool, {
      ticket: { id: ticketId, title, assigned_agent: assignedAgent, created_by_email: agentEmail || null },
      actorEmail: agentEmail || '',
      actorName: agentName || '',
      type: 'info',
      title: `📋 Nueva labor asignada (#${ticketId}): ${title.slice(0, 70)}`,
      message: description.slice(0, 220),
      metadata: { heavy_ticket_id: ticketId, action: 'created_via_ai' }
    }).catch(() => {});
  }

  logAdminAction({
    agentEmail,
    agentName,
    action: 'AI_ASSISTANT_ASSIGN_TASK',
    target: `heavy_ticket#${ticketId}`,
    details: { ticketId, title, assignedAgent, priority }
  });

  return {
    executed: true,
    action: 'assign_task',
    answer: `✅ **Tarea creada y asignada (#${ticketId})**\n\n` +
      `• **Título:** ${title}\n` +
      `• **Asignada a:** **${assignedAgent || 'Sin asignar (General)'}**\n` +
      `• **Prioridad:** \`${priority.toUpperCase()}\`\n` +
      `• **Detalle:** ${description}\n` +
      `• **Creada por:** ${agentName}`,
    buttons: [{ label: '📋 Ver en Labores / Tickets', tab: 'tickets' }]
  };
}

async function executeRecordCashFlow(params, { agentName, agentEmail }) {
  const type = String(params.type || '').toLowerCase() === 'income' ? 'income' : 'expense';
  const amount = Number(params.amount || 0);
  if (!Number.isFinite(amount) || amount <= 0) {
    return {
      executed: false,
      answer: '⚠️ Indícame un monto válido mayor a `$0` para registrar el movimiento en caja.',
      buttons: [{ label: '📊 Ir a Contabilidad', tab: 'accounting' }]
    };
  }

  const platform = String(params.platform || 'GENERAL').trim().toUpperCase().slice(0, 80);
  const entryDate = /^\d{4}-\d{2}-\d{2}$/.test(String(params.entry_date || ''))
    ? String(params.entry_date)
    : getBogotaDateIso(0);
  const description = `${String(params.description || (type === 'income' ? 'Ingreso manual' : 'Gasto manual')).trim()} (Asistente IA - ${agentName})`;

  const [res] = await pool.query(
    'INSERT INTO cash_flow_entries (type, platform, amount, description, entry_date, is_automated) VALUES (?, ?, ?, ?, ?, ?)',
    [type, platform, Math.round(amount), description, entryDate, 0]
  );

  logAdminAction({
    agentEmail,
    agentName,
    action: 'AI_ASSISTANT_RECORD_CASH_FLOW',
    target: `cash_flow#${res.insertId}`,
    details: { type, platform, amount: Math.round(amount), entryDate, description }
  });

  const label = type === 'income' ? 'Ingreso' : 'Egreso / Gasto';
  return {
    executed: true,
    action: 'record_cash_flow',
    answer: `✅ **${label} registrado en Flujo de Caja (#${res.insertId})**\n\n` +
      `• **Tipo:** ${label}\n` +
      `• **Categoría / Plataforma:** **${platform}**\n` +
      `• **Monto:** **$${Math.round(amount).toLocaleString('es-CO')} COP**\n` +
      `• **Fecha:** ${entryDate}\n` +
      `• **Descripción:** ${description}`,
    buttons: [{ label: '📊 Ver Flujo de Caja', tab: 'accounting' }]
  };
}

async function executeUpdateClientExpiration(params, { agentName, agentEmail }) {
  const { updateExcelData } = require('../apiService');
  const cleanPhone = String(params.phone || '').replace(/\D/g, '');
  const tail = cleanPhone.slice(-10);
  const platform = String(params.platform || '').trim().toUpperCase();
  const newDate = String(params.new_date || '').trim();

  if (tail.length < 7 || !/^\d{4}-\d{2}-\d{2}$/.test(newDate)) {
    return {
      executed: false,
      answer: '⚠️ Para actualizar un vencimiento necesito el **teléfono del cliente** y la **nueva fecha** (ej. *"cámbiale el vencimiento de Netflix al 3164602833 para el 2027-01-15"*).',
      buttons: [{ label: '🗂️ Ir a Base de Datos', tab: 'db' }]
    };
  }

  const [rows] = await pool.query(
    `SELECT slot_row_num, streaming, nombre, apellido, numero, correo, deben
     FROM inventory_slots
     WHERE REPLACE(REPLACE(REPLACE(numero, ' ', ''), '+', ''), '-', '') LIKE ?
     ORDER BY slot_row_num ASC`,
    [`%${tail}`]
  );

  let matches = rows;
  if (platform) {
    const filtered = rows.filter(r => String(r.streaming || '').toUpperCase().includes(platform));
    if (filtered.length > 0) matches = filtered;
  }

  if (matches.length === 0) {
    return {
      executed: false,
      answer: `🔍 No encontré ningún servicio activo en \`inventory_slots\` para el teléfono \`${tail}\`${platform ? ` en **${platform}**` : ''}.`,
      buttons: [{ label: '🗂️ Ir a Base de Datos', tab: 'db' }]
    };
  }

  if (matches.length > 1) {
    const list = matches.map(m => `• Fila **#${m.slot_row_num}**: **${m.streaming}** (\`${m.correo}\`, vence \`${m.deben || 'N/A'}\`)`).join('\n');
    return {
      executed: false,
      answer: `El cliente \`${tail}\` tiene **${matches.length} servicios**:\n\n${list}\n\nIndícame cuál plataforma quieres actualizar a **${newDate}**.`,
      buttons: [{ label: '🗂️ Ir a Base de Datos', tab: 'db' }]
    };
  }

  const target = matches[0];
  await updateExcelData(target.slot_row_num, {
    deben: newDate,
    observaciones: `Vencimiento editado vía Asistente IA por ${agentName} (${newDate})`
  });

  logAdminAction({
    agentEmail,
    agentName,
    action: 'AI_ASSISTANT_UPDATE_EXPIRATION',
    target: `row#${target.slot_row_num}`,
    details: { phone: tail, platform: target.streaming, prevDate: target.deben, newDate }
  });

  return {
    executed: true,
    action: 'update_client_expiration',
    answer: `✅ **Vencimiento de cliente actualizado**\n\n` +
      `• **Cliente:** ${`${target.nombre || ''} ${target.apellido || ''}`.trim() || tail} (\`${target.numero}\`)\n` +
      `• **Servicio:** **${target.streaming}** (Fila \`#${target.slot_row_num}\`)\n` +
      `• **Fecha anterior:** \`${target.deben || 'N/A'}\`\n` +
      `• **Nueva fecha:** **${newDate}** *(guardado en MariaDB y Excel Online)*`,
    buttons: [{ label: '🗂️ Ir a Base de Datos', tab: 'db' }]
  };
}

async function executeCreateReminder(params, { agentName, agentEmail, waClient }) {
  const { createReminder } = require('../whatsappRemindersService');
  const title = String(params.title || 'Recordatorio Asistente IA').trim();
  const message = String(params.message || title).trim();
  const targetMap = {
    general: '120363102144405222@g.us',
    errors: '120363427163636523@g.us',
    cobros: '120363161345379149@g.us'
  };
  const groupKey = String(params.target_group || 'general').toLowerCase();
  const target = targetMap[groupKey] || targetMap.general;
  const type = params.type === 'once' ? 'once' : 'recurring';
  const time = /^\d{1,2}:\d{2}$/.test(String(params.time || '')) ? String(params.time) : '10:00';

  const created = createReminder({
    title,
    message: `🔔 *RECORDATORIO (${agentName}):*\n\n${message}`,
    target,
    type,
    time,
    datetime: type === 'once' ? (params.datetime || `${getBogotaDateIso(0)}T${time}:00`) : null,
    days: Array.isArray(params.days) && params.days.length > 0 ? params.days : [1, 2, 3, 4, 5, 6, 0],
    enabled: true
  }, waClient || null);

  logAdminAction({
    agentEmail,
    agentName,
    action: 'AI_ASSISTANT_CREATE_REMINDER',
    target: created.id,
    details: { title, target, type, time }
  });

  return {
    executed: true,
    action: 'create_reminder',
    answer: `✅ **Recordatorio de WhatsApp programado**\n\n` +
      `• **Título:** ${created.title}\n` +
      `• **Destino:** ${created.targetLabel}\n` +
      `• **Frecuencia:** ${created.daysLabel} a las **${created.time}**\n` +
      `• **Mensaje:** ${message}`,
    buttons: [{ label: '⏰ Ir a Recordatorios WhatsApp', tab: 'reminders' }]
  };
}

async function executePrepareWhatsappDispatch(params, { agentName, agentEmail }) {
  const mode = ['complaints', 'account_email', 'phones'].includes(String(params.target_mode || '').toLowerCase())
    ? String(params.target_mode).toLowerCase()
    : 'complaints';
  const platformFilter = String(params.platform || '').trim().toUpperCase();
  const hoursBack = Math.min(168, Math.max(1, Number(params.hours_back) || 24));
  const rawMessage = String(params.message_text || '').trim();

  const recipientsMap = new Map(); // tail10 -> { name, phone, jid, reason }

  if (mode === 'phones' && Array.isArray(params.phones) && params.phones.length > 0) {
    for (const p of params.phones) {
      const normalized = normalizeWaPhone(p);
      if (!normalized) continue;
      const tail = normalized.slice(-10);
      if (!recipientsMap.has(tail)) {
        recipientsMap.set(tail, {
          name: 'Cliente',
          phone: normalized,
          jid: `${normalized}@c.us`,
          reason: 'Número indicado directamente'
        });
      }
    }
  } else if (mode === 'account_email' && params.account_email) {
    const emailLike = `%${String(params.account_email).trim()}%`;
    const [rows] = await pool.query(
      `SELECT streaming, nombre, apellido, numero, whatsapp, correo
       FROM inventory_slots
       WHERE LOWER(correo) LIKE LOWER(?)
         AND numero IS NOT NULL AND TRIM(numero) != ''
       LIMIT 30`,
      [emailLike]
    );
    for (const r of rows) {
      if (platformFilter && !String(r.streaming || '').toUpperCase().includes(platformFilter)) continue;
      const normalized = normalizeWaPhone(r.numero || r.whatsapp);
      if (!normalized) continue;
      const tail = normalized.slice(-10);
      if (!recipientsMap.has(tail)) {
        recipientsMap.set(tail, {
          name: `${r.nombre || ''} ${r.apellido || ''}`.trim() || 'Cliente',
          phone: normalized,
          jid: `${normalized}@c.us`,
          reason: `${r.streaming} (${r.correo})`
        });
      }
    }
  } else {
    // mode === 'complaints': buscar mensajes entrantes recientes con palabras de queja/falla
    const complaintRegex = '(falla|no sirve|no funciona|error|caid|caíd|queja|problema|sac[oó]|clave|contraseñ|bloque|hogar|cort[eao]|reclamo|ayuda|soporte|no deja|no puedo|no entra|no abre|incorrecta|invalida|inválida)';
    const [msgRows] = await pool.query(
      `SELECT chat_id, sender_id, sender_name, body, created_at
       FROM messages
       WHERE is_from_me = 0
         AND chat_id NOT LIKE '%@g.us'
         AND body IS NOT NULL
         AND created_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)
         AND LOWER(body) REGEXP ?
       ORDER BY created_at DESC
       LIMIT 120`,
      [hoursBack, complaintRegex]
    );

    // Si hay filtro de plataforma, cruzar con inventory_slots para identificar clientes de esa plataforma aunque no la hayan escrito en el mensaje
    let platformPhoneTails = null;
    if (platformFilter) {
      const [slotRows] = await pool.query(
        `SELECT numero, whatsapp FROM inventory_slots WHERE UPPER(streaming) LIKE ? AND numero IS NOT NULL AND TRIM(numero) != ''`,
        [`%${platformFilter}%`]
      );
      platformPhoneTails = new Set();
      for (const s of slotRows) {
        const n = normalizeWaPhone(s.numero || s.whatsapp);
        if (n.length >= 10) platformPhoneTails.add(n.slice(-10));
      }
    }

    for (const m of msgRows) {
      const jidCandidate = String(m.chat_id || '').trim();
      const normalized = normalizeWaPhone(jidCandidate.split('@')[0] || m.sender_id);
      if (!normalized) continue;
      const tail = normalized.slice(-10);
      if (recipientsMap.has(tail)) continue;

      if (platformFilter) {
        const bodyUpper = String(m.body || '').toUpperCase();
        const matchesPlatformText = bodyUpper.includes(platformFilter);
        const matchesPlatformSlot = platformPhoneTails && platformPhoneTails.has(tail);
        if (!matchesPlatformText && !matchesPlatformSlot) continue;
      }

      recipientsMap.set(tail, {
        name: String(m.sender_name || '').trim() || 'Cliente',
        phone: normalized,
        jid: jidCandidate.includes('@') ? jidCandidate : `${normalized}@c.us`,
        reason: `"${String(m.body || '').replace(/\s+/g, ' ').trim().slice(0, 70)}"`
      });

      if (recipientsMap.size >= MAX_WHATSAPP_BATCH) break;
    }
  }

  const recipients = Array.from(recipientsMap.values()).slice(0, MAX_WHATSAPP_BATCH);
  if (recipients.length === 0) {
    return {
      executed: false,
      answer: `🔍 No encontré destinatarios que coincidan (${mode === 'complaints' ? `quejas en las últimas ${hoursBack}h` : mode}${platformFilter ? ` para **${platformFilter}**` : ''}).\n\nPuedes ampliar el rango (ej. *"últimas 48 horas"*) o darme el correo de la cuenta afectada / los teléfonos exactos.`,
      buttons: [{ label: '🎫 Ver Tickets de Soporte', tab: 'tickets' }]
    };
  }

  const previewList = recipients
    .map((r, idx) => `${idx + 1}. **${r.name}** (\`${r.phone}\`) — ${r.reason}`)
    .join('\n');

  if (!rawMessage) {
    return {
      executed: false,
      action: 'list_whatsapp_recipients',
      answer: `📋 **Encontré ${recipients.length} cliente${recipients.length === 1 ? '' : 's'} con quejas/reportes en las últimas ${hoursBack}h${platformFilter ? ` (${platformFilter})` : ''}:**\n\n${previewList}\n\nDime **qué mensaje quieres enviarles** (por ejemplo: *"envíales que ya quedó solucionado el acceso"*) y te armo la vista previa para confirmar.`,
      buttons: [{ label: '🎫 Ver Tickets', tab: 'tickets' }]
    };
  }

  const key = getDispatchKey(agentEmail, agentName);
  pendingWhatsappDispatches.set(key, {
    recipients,
    messageText: rawMessage,
    mode,
    platformFilter,
    createdAt: Date.now()
  });

  return {
    executed: false,
    action: 'prepare_whatsapp_dispatch',
    answer: `📨 **Vista previa de envío de WhatsApp (${recipients.length} destinatario${recipients.length === 1 ? '' : 's'})**\n\n` +
      `**Destinatarios detectados:**\n${previewList}\n\n` +
      `**Mensaje a enviar:**\n> ${rawMessage.replace(/\n/g, '\n> ')}\n\n` +
      `⚠️ **No se ha enviado nada todavía.** Responde **\`sí, enviar\`** para despacharlo (con pausa anti-ban de 3–5s entre mensajes) o **\`cancelar\`** para descartarlo.`,
    buttons: [{ label: '🎫 Ver Tickets', tab: 'tickets' }]
  };
}

async function handlePendingWhatsappConfirmation(query, { agentName, agentEmail, waClient }) {
  const key = getDispatchKey(agentEmail, agentName);
  const pending = pendingWhatsappDispatches.get(key);
  if (!pending) return null;

  if (Date.now() - pending.createdAt > PENDING_DISPATCH_TTL_MS) {
    pendingWhatsappDispatches.delete(key);
    return null;
  }

  const norm = String(query || '').trim().toLowerCase();
  const isCancel = /^(cancelar|cancela|no enviar|no|descartar|detener)$/i.test(norm);
  const isConfirm = /^(s[ií],?\s*enviar|s[ií]|confirmar|confirmo|dale(\s+enviar)?|env[ií]alo|env[ií]alos|hazlo|proceder?)$/i.test(norm);

  if (isCancel) {
    pendingWhatsappDispatches.delete(key);
    return {
      executed: false,
      action: 'cancel_whatsapp_dispatch',
      answer: '🛑 **Envío de WhatsApp cancelado.** No se envió ningún mensaje.',
      buttons: []
    };
  }

  if (!isConfirm) return null;

  pendingWhatsappDispatches.delete(key);

  if (!waClient) {
    return {
      executed: false,
      action: 'send_whatsapp_dispatch',
      answer: '❌ No se pudo enviar porque el cliente de WhatsApp no está conectado en este momento.',
      buttons: [{ label: '📱 Ver Conexión WhatsApp', tab: 'whatsapp' }]
    };
  }

  let sent = 0;
  const failed = [];
  for (let i = 0; i < pending.recipients.length; i++) {
    const rec = pending.recipients[i];
    const firstName = (rec.name || 'Cliente').split(/\s+/)[0] || 'Cliente';
    const personalized = pending.messageText.replace(/\{nombre\}/gi, firstName);
    try {
      let targetJid = rec.jid;
      if (typeof waClient.getNumberId === 'function' && !targetJid.endsWith('@lid')) {
        const numberId = await waClient.getNumberId(rec.phone).catch(() => null);
        if (numberId && numberId._serialized) {
          targetJid = numberId._serialized;
        }
      }
      await waClient.sendMessage(targetJid, personalized);
      sent++;
    } catch (sendErr) {
      failed.push(`${rec.name} (${rec.phone}): ${sendErr.message}`);
    }
    if (i < pending.recipients.length - 1) {
      const jitterMs = 3000 + Math.floor(Math.random() * 2500);
      await sleepMs(jitterMs);
    }
  }

  logAdminAction({
    agentEmail,
    agentName,
    action: 'AI_ASSISTANT_SEND_WHATSAPP_BATCH',
    target: `${sent}/${pending.recipients.length} clientes`,
    details: {
      mode: pending.mode,
      platform: pending.platformFilter || null,
      sent,
      failedCount: failed.length,
      phones: pending.recipients.map(r => r.phone)
    }
  });

  const failedBlock = failed.length > 0
    ? `\n\n⚠️ **Fallidos (${failed.length}):**\n${failed.map(f => `• ${f}`).join('\n')}`
    : '';

  return {
    executed: true,
    action: 'send_whatsapp_dispatch',
    answer: `✅ **Envío de WhatsApp completado**\n\n` +
      `• **Enviados con éxito:** **${sent} / ${pending.recipients.length}**\n` +
      `• **Autorizado por:** ${agentName}${failedBlock}`,
    buttons: [{ label: '🎫 Ir a Tickets', tab: 'tickets' }]
  };
}

async function findClaudeWorkspaceUsers(userQuery, phone) {
  const rawQuery = String(userQuery || '').trim();
  const digits = String(phone || rawQuery).replace(/\D/g, '');
  const last10 = digits.length >= 7 ? digits.slice(-10) : '';

  let whereSql = '';
  const sqlParams = [];
  if (rawQuery && !['all', 'todos', 'todas', '*'].includes(rawQuery.toLowerCase())) {
    const clauses = ['u.username LIKE ?', 'u.display_name LIKE ?'];
    sqlParams.push(`%${rawQuery}%`, `%${rawQuery}%`);
    if (last10) {
      clauses.push("REPLACE(REPLACE(COALESCE(u.phone, ''), ' ', ''), '+', '') LIKE ?");
      sqlParams.push(`%${last10}`);
    }
    whereSql = `WHERE ${clauses.join(' OR ')}`;
  }

  const [rows] = await pool.query(
    `SELECT u.*,
      (
        SELECT COALESCE(SUM(l.cost_usd), 0)
        FROM claude_workspace_usage_logs l
        WHERE l.user_id = u.id
          AND YEAR(CONVERT_TZ(l.created_at, '+00:00', '-05:00')) = YEAR(CONVERT_TZ(NOW(), '+00:00', '-05:00'))
          AND MONTH(CONVERT_TZ(l.created_at, '+00:00', '-05:00')) = MONTH(CONVERT_TZ(NOW(), '+00:00', '-05:00'))
      ) AS cost_month_usd,
      (
        SELECT COUNT(*)
        FROM claude_workspace_usage_logs l
        WHERE l.user_id = u.id
          AND DATE(CONVERT_TZ(l.created_at, '+00:00', '-05:00')) = DATE(CONVERT_TZ(NOW(), '+00:00', '-05:00'))
      ) AS messages_today
     FROM claude_workspace_users u
     ${whereSql}
     ORDER BY (u.status = 'active') DESC, u.id DESC
     LIMIT 15`,
    sqlParams
  );
  return rows || [];
}

function computeClaudeBudgetStats(user) {
  const USD_TO_COP = 4200;
  const DEFAULT_USD = 23.81;
  const explicitUsd = Number(user.monthly_budget_usd || 0);
  const priceCop = Number(user.monthly_price || 0);
  const budgetUsd = (Number.isFinite(explicitUsd) && explicitUsd > 0)
    ? Number(explicitUsd.toFixed(2))
    : (priceCop <= 60000 ? DEFAULT_USD : Number((priceCop / USD_TO_COP).toFixed(2)));
  const budgetCop = budgetUsd === DEFAULT_USD ? 100000 : Math.round(budgetUsd * USD_TO_COP);
  const usedUsd = Number(user.cost_month_usd || 0);
  const remainingUsd = Math.max(0, Number((budgetUsd - usedUsd).toFixed(4)));
  const remainingCop = Math.min(budgetCop, Math.max(0, Math.round(remainingUsd * USD_TO_COP)));
  return { budgetUsd, budgetCop, usedUsd, remainingUsd, remainingCop };
}

async function executeManageClaudeWorkspace(params, ctx) {
  const { agentName, agentEmail } = ctx;
  const {
    ensureClaudeWorkspaceTables,
    provisionClaudeWorkspaceAccount
  } = require('../routes/claudeWorkspaceRoutes');
  const { hashPassword } = require('../authService');
  const crypto = require('crypto');

  await ensureClaudeWorkspaceTables();

  const subaction = String(params.subaction || 'query').trim().toLowerCase();
  const userQuery = String(params.user_query || params.username || params.display_name || '').trim();
  const phone = String(params.phone || '').trim();
  const todayIso = getBogotaDateIso(0);

  if (subaction === 'query') {
    const users = await findClaudeWorkspaceUsers(userQuery, phone);
    if (users.length === 0) {
      return {
        executed: true,
        action: 'manage_claude_workspace',
        answer: userQuery || phone
          ? `🔍 No encontré usuarios en **Claude Personal (sheerit.co/claude)** que coincidan con "${userQuery || phone}".`
          : '📭 No hay usuarios registrados aún en **Claude Personal (sheerit.co/claude)**.',
        buttons: [{ label: '🤖 Ir a Claude Workspace', tab: 'claude-workspace' }]
      };
    }

    const lines = users.map(u => {
      const stats = computeClaudeBudgetStats(u);
      const expStr = u.expires_at ? new Date(u.expires_at).toLocaleDateString('es-CO', { timeZone: 'America/Bogota' }) : 'Sin vencimiento';
      const statusIcon = u.status === 'active' ? '🟢' : (u.status === 'suspended' ? '🟡' : '🔴');
      return `${statusIcon} **${u.display_name}** (\`${u.username}\`) — ${u.status.toUpperCase()}\n` +
        `   • Tel: ${u.phone || 'N/A'} | Plan: ${u.plan_name} | Vence: **${expStr}**\n` +
        `   • Saldo mes: **$${stats.remainingCop.toLocaleString('es-CO')} COP** ($${stats.remainingUsd.toFixed(2)} / $${stats.budgetUsd.toFixed(2)} USD) | Hoy: ${Number(u.messages_today || 0)} msgs | CLI: ${Number(u.cli_enabled ?? 1) ? 'Activo' : 'Off'}`;
    });

    return {
      executed: true,
      action: 'manage_claude_workspace',
      answer: `🤖 **Usuarios de Claude Personal (sheerit.co/claude)** (${users.length} encontrados):\n\n${lines.join('\n\n')}`,
      buttons: [{ label: '🤖 Abrir Claude Workspace', tab: 'claude-workspace' }]
    };
  }

  if (subaction === 'create') {
    const displayName = String(params.display_name || params.username || '').trim();
    const customUsername = String(params.username || '').trim().toLowerCase().replace(/\s+/g, '');
    const customPassword = String(params.password || '').trim();
    const days = Math.max(1, Math.min(3650, parseInt(params.days, 10) || 30));
    const monthlyPrice = Math.max(0, parseInt(params.monthly_price, 10) || 60000);
    const planName = String(params.plan_name || 'Claude Personal 60K').trim().slice(0, 80);
    const notes = String(params.notes || '').trim();

    if (!displayName && !phone) {
      return {
        executed: false,
        answer: '⚠️ Para crear un usuario en **Claude Personal (sheerit.co/claude)** necesito al menos el **nombre** del cliente (y opcionalmente su teléfono, usuario o contraseña).',
        buttons: [{ label: '🤖 Ir a Claude Workspace', tab: 'claude-workspace' }]
      };
    }

    if (customUsername || customPassword || days !== 30) {
      const finalUsername = customUsername || (displayName.toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '').slice(0, 40) || `claude.${Date.now().toString().slice(-4)}`);
      const [dup] = await pool.query('SELECT id FROM claude_workspace_users WHERE username = ? LIMIT 1', [finalUsername]);
      if (dup && dup.length > 0) {
        return {
          executed: false,
          answer: `⚠️ Ya existe un usuario en **Claude Personal** con el username \`${finalUsername}\`. Si deseas renovarlo o recargarle saldo, indícamelo.`,
          buttons: [{ label: '🤖 Ver Claude Workspace', tab: 'claude-workspace' }]
        };
      }

      const plainPassword = customPassword.length >= 6
        ? customPassword
        : crypto.randomBytes(6).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 10) + 'A1!';
      const passwordHash = await hashPassword(plainPassword);
      const expiresAt = new Date(Date.now() + days * 86400000);
      const budgetUsd = monthlyPrice <= 60000 ? 23.81 : Number((monthlyPrice / 4200).toFixed(2));
      const cleanPhone = normalizeWaPhone(phone) || (phone ? phone.slice(0, 32) : null);

      const [ins] = await pool.query(
        `INSERT INTO claude_workspace_users
         (username, display_name, phone, password_hash, plan_name, monthly_price, status, expires_at,
          daily_message_limit, monthly_token_budget, monthly_budget_usd, allowed_models, max_concurrent_sessions, cli_enabled, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, 300, 2000000, ?, ?, 2, 1, ?, ?)`,
        [
          finalUsername,
          (displayName || finalUsername).slice(0, 120),
          cleanPhone,
          passwordHash,
          planName,
          monthlyPrice,
          expiresAt,
          budgetUsd,
          JSON.stringify(['claude-sonnet-5-5', 'claude-haiku-5-5']),
          notes ? notes.slice(0, 1000) : `Creado por Asistente IA (${agentName}) ${todayIso}`,
          (agentEmail || agentName || 'Admin').slice(0, 120)
        ]
      );

      logAdminAction({
        agentEmail,
        agentName,
        action: 'AI_ASSISTANT_CLAUDE_CREATE',
        target: finalUsername,
        details: { userId: ins.insertId, phone: cleanPhone, days, monthlyPrice, budgetUsd }
      });

      return {
        executed: true,
        action: 'manage_claude_workspace',
        answer: `✅ **Usuario creado en Claude Personal (sheerit.co/claude)**\n\n` +
          `• **Cliente:** ${displayName || finalUsername}\n` +
          `• **URL:** https://sheerit.co/claude\n` +
          `• **Usuario:** \`${finalUsername}\`\n` +
          `• **Contraseña:** \`${plainPassword}\`\n` +
          `• **Plan:** ${planName} ($${monthlyPrice.toLocaleString('es-CO')} COP)\n` +
          `• **Presupuesto mensual:** $${budgetUsd.toFixed(2)} USD\n` +
          `• **Vencimiento:** ${expiresAt.toISOString().slice(0, 10)} (${days} días)`,
        buttons: [{ label: '🤖 Abrir Claude Workspace', tab: 'claude-workspace' }]
      };
    }

    const provisioned = await provisionClaudeWorkspaceAccount({
      phone: normalizeWaPhone(phone) || phone,
      displayName: displayName || 'Cliente Sheerit',
      months: 1,
      monthlyPrice,
      paymentMethod: `Asistente IA (${agentName})`,
      notes: notes || `Creado desde Asistente IA por ${agentName}`,
      createdBy: agentEmail || agentName
    });

    logAdminAction({
      agentEmail,
      agentName,
      action: provisioned.isRenewal ? 'AI_ASSISTANT_CLAUDE_RENEW' : 'AI_ASSISTANT_CLAUDE_CREATE',
      target: provisioned.username,
      details: { userId: provisioned.userId, phone, monthlyPrice }
    });

    return {
      executed: true,
      action: 'manage_claude_workspace',
      answer: provisioned.isRenewal
        ? `✅ **Usuario existente renovado automáticamente en Claude Personal**\n\n` +
          `• **Cliente:** ${provisioned.displayName} (\`${provisioned.username}\`)\n` +
          `• **URL:** ${provisioned.url}\n` +
          `• **Nuevo vencimiento:** ${provisioned.expiresIso}\n` +
          `• **Presupuesto mensual:** $${Number(provisioned.monthlyBudgetUsd || 23.81).toFixed(2)} USD`
        : `✅ **Usuario creado en Claude Personal (sheerit.co/claude)**\n\n` +
          `• **Cliente:** ${provisioned.displayName}\n` +
          `• **URL:** ${provisioned.url}\n` +
          `• **Usuario:** \`${provisioned.username}\`\n` +
          `• **Contraseña:** \`${provisioned.password}\`\n` +
          `• **Presupuesto mensual:** $${Number(provisioned.monthlyBudgetUsd || 23.81).toFixed(2)} USD ($100.000 COP)\n` +
          `• **Vencimiento:** ${provisioned.expiresIso}`,
      buttons: [{ label: '🤖 Abrir Claude Workspace', tab: 'claude-workspace' }]
    };
  }

  if (subaction === 'recharge' || subaction === 'renew') {
    if (!userQuery && !phone) {
      return {
        executed: false,
        answer: `⚠️ Indícame el **usuario, nombre o teléfono** del cliente en **Claude Personal** para ${subaction === 'recharge' ? 'recargarle saldo' : 'renovar su suscripción'}.`,
        buttons: [{ label: '🤖 Ir a Claude Workspace', tab: 'claude-workspace' }]
      };
    }

    const matches = await findClaudeWorkspaceUsers(userQuery, phone);
    if (matches.length === 0) {
      return {
        executed: false,
        answer: `⚠️ No encontré ningún usuario en **Claude Personal** que coincida con "${userQuery || phone}".`,
        buttons: [{ label: '🤖 Ver Claude Workspace', tab: 'claude-workspace' }]
      };
    }
    if (matches.length > 1) {
      const list = matches.slice(0, 6).map(m => `• \`${m.username}\` — ${m.display_name} (${m.phone || 'sin tel'})`).join('\n');
      return {
        executed: false,
        answer: `🔎 Encontré varios usuarios que coinciden con "${userQuery || phone}". Dime el **username exacto**:\n\n${list}`,
        buttons: [{ label: '🤖 Ver Claude Workspace', tab: 'claude-workspace' }]
      };
    }

    const target = matches[0];
    const stats = computeClaudeBudgetStats(target);

    if (subaction === 'recharge') {
      const amountUsdParam = Number(params.amount_usd || 0);
      const amountCopParam = Number(params.amount_cop || 0);
      const addUsd = amountUsdParam > 0
        ? Number(amountUsdParam.toFixed(2))
        : (amountCopParam > 0 ? Number((amountCopParam / 4200).toFixed(2)) : 0);

      if (addUsd <= 0) {
        return {
          executed: false,
          answer: `⚠️ Indícame cuánto saldo deseas recargarle a **${target.display_name}** (\`${target.username}\`) en COP o USD (ej. *"recarga 30000 COP a ${target.username}"* o *"recarga 10 USD a ${target.username}"*).`,
          buttons: [{ label: '🤖 Ver Claude Workspace', tab: 'claude-workspace' }]
        };
      }

      const newBudgetUsd = Number((stats.budgetUsd + addUsd).toFixed(2));
      const newBudgetCop = Math.round(newBudgetUsd * 4200);
      const newRemainingUsd = Math.max(0, Number((newBudgetUsd - stats.usedUsd).toFixed(2)));
      const newRemainingCop = Math.round(newRemainingUsd * 4200);
      const addCop = amountCopParam > 0 ? Math.round(amountCopParam) : Math.round(addUsd * 4200);
      const noteLine = `Recarga +$${addUsd.toFixed(2)} USD (~$${addCop.toLocaleString('es-CO')} COP) por ${agentName} (${todayIso})`;
      const mergedNotes = [target.notes, noteLine].filter(Boolean).join(' | ').slice(0, 1000);

      await pool.query(
        `UPDATE claude_workspace_users
         SET monthly_budget_usd = ?,
             status = IF(status = 'expired', 'active', status),
             notes = ?,
             updated_at = NOW()
         WHERE id = ?`,
        [newBudgetUsd, mergedNotes, target.id]
      );

      logAdminAction({
        agentEmail,
        agentName,
        action: 'AI_ASSISTANT_CLAUDE_RECHARGE',
        target: target.username,
        details: { userId: target.id, addUsd, addCop, prevBudgetUsd: stats.budgetUsd, newBudgetUsd }
      });

      return {
        executed: true,
        action: 'manage_claude_workspace',
        answer: `✅ **Saldo recargado en Claude Personal (sheerit.co/claude)**\n\n` +
          `• **Usuario:** ${target.display_name} (\`${target.username}\`)\n` +
          `• **Recarga aplicada:** +$${addUsd.toFixed(2)} USD (~$${addCop.toLocaleString('es-CO')} COP)\n` +
          `• **Presupuesto anterior:** $${stats.budgetUsd.toFixed(2)} USD\n` +
          `• **Nuevo presupuesto mensual:** **$${newBudgetUsd.toFixed(2)} USD** (~$${newBudgetCop.toLocaleString('es-CO')} COP)\n` +
          `• **Saldo disponible actual:** **$${newRemainingCop.toLocaleString('es-CO')} COP** ($${newRemainingUsd.toFixed(2)} USD)`,
        buttons: [{ label: '🤖 Abrir Claude Workspace', tab: 'claude-workspace' }]
      };
    }

    // subaction === 'renew'
    const extraDays = Math.max(1, Math.min(3650, parseInt(params.days, 10) || 30));
    const baseMs = target.expires_at && new Date(target.expires_at).getTime() > Date.now()
      ? new Date(target.expires_at).getTime()
      : Date.now();
    const newExpiresAt = new Date(baseMs + extraDays * 86400000);
    const noteLine = `Renovado +${extraDays} días por ${agentName} (${todayIso})`;
    const mergedNotes = [target.notes, noteLine].filter(Boolean).join(' | ').slice(0, 1000);

    await pool.query(
      `UPDATE claude_workspace_users
       SET expires_at = ?, status = 'active', notes = ?, updated_at = NOW()
       WHERE id = ?`,
      [newExpiresAt, mergedNotes, target.id]
    );

    logAdminAction({
      agentEmail,
      agentName,
      action: 'AI_ASSISTANT_CLAUDE_RENEW',
      target: target.username,
      details: { userId: target.id, extraDays, newExpiresAt: newExpiresAt.toISOString() }
    });

    return {
      executed: true,
      action: 'manage_claude_workspace',
      answer: `✅ **Suscripción renovada en Claude Personal (sheerit.co/claude)**\n\n` +
        `• **Usuario:** ${target.display_name} (\`${target.username}\`)\n` +
        `• **Días agregados:** +${extraDays} días\n` +
        `• **Estado:** 🟢 ACTIVO\n` +
        `• **Nuevo vencimiento:** **${newExpiresAt.toISOString().slice(0, 10)}**`,
      buttons: [{ label: '🤖 Abrir Claude Workspace', tab: 'claude-workspace' }]
    };
  }

  return {
    executed: false,
    answer: '⚠️ Subacción no reconocida para Claude Personal. Puedo **consultar** usuarios/saldos, **crear** un usuario, **recargar saldo** o **renovar** días.',
    buttons: [{ label: '🤖 Ir a Claude Workspace', tab: 'claude-workspace' }]
  };
}

async function executeAdjustMasterAccountSlots(params, ctx) {
  const { agentName, agentEmail } = ctx;
  const { fetchRawData, adjustMasterAccountSlots } = require('../apiService');

  const accountQuery = String(params.account_query || '').trim().toLowerCase();
  const platformFilter = String(params.platform || '').trim().toUpperCase();
  const deltaInt = parseInt(params.delta !== undefined && params.delta !== null ? params.delta : 1, 10) || 1;
  const reason = String(params.reason || '').trim();

  if (!accountQuery && !platformFilter) {
    return {
      executed: false,
      answer: '⚠️ Indícame a qué **cuenta matriz (correo)** y **plataforma** quieres agregar o quitar cupos, y **para qué** lo necesitas.',
      buttons: [{ label: '📦 Ir a Agregar Stock', tab: 'inventory' }]
    };
  }

  const allRows = await fetchRawData(3, 2000, false);
  const grouped = new Map();

  for (const row of (allRows || [])) {
    const rPlat = String(row.Streaming || row.Plataforma || '').trim();
    const rEmail = String(row.correo || row.Correo || '').trim();
    if (!rPlat || !rEmail) continue;

    const rPlatUpper = rPlat.toUpperCase();
    const rEmailLower = rEmail.toLowerCase();

    if (accountQuery && !rEmailLower.includes(accountQuery)) continue;
    if (platformFilter && !rPlatUpper.includes(platformFilter)) continue;

    const key = `${rPlatUpper}::${rEmailLower}`;
    if (!grouped.has(key)) {
      grouped.set(key, { platform: rPlat, email: rEmail, total: 0 });
    }
    grouped.get(key).total += 1;
  }

  const matches = Array.from(grouped.values());
  if (matches.length === 0) {
    return {
      executed: false,
      answer: `🔍 No encontré ninguna cuenta matriz que coincida con \`${accountQuery || platformFilter}\`. Verifica el correo exacto e inténtalo de nuevo.`,
      buttons: [{ label: '📦 Ir a Agregar Stock', tab: 'inventory' }]
    };
  }

  if (matches.length > 1) {
    const listText = matches.slice(0, 8)
      .map(m => `• **${m.platform}** — \`${m.email}\` (${m.total} cupos actuales)`)
      .join('\n');
    return {
      executed: false,
      answer: `⚠️ Encontré varias cuentas matrices coincidentes. Especifícame la **plataforma** o el **correo exacto** de cuál deseas ajustar:\n\n${listText}`,
      buttons: [{ label: '📦 Ir a Agregar Stock', tab: 'inventory' }]
    };
  }

  const target = matches[0];

  if (deltaInt > 0 && reason.length < 5) {
    return {
      executed: false,
      answer: `🔒 **Motivo obligatorio requerido**\n\nAgregar cupos adicionales a **${target.platform}** (\`${target.email}\`, actualmente ${target.total} cupos) solo se permite en **casos específicos**.\n\n👉 **¿Para qué necesitas este cupo adicional?** (Responde indicando el caso/cliente y lo creo de inmediato).`,
      buttons: [{ label: '📦 Ir a Agregar Stock', tab: 'inventory' }]
    };
  }

  const result = await adjustMasterAccountSlots({
    pool,
    platform: target.platform,
    email: target.email,
    delta: deltaInt,
    reason,
    agentName,
    agentEmail
  });

  const rowsNote = Array.isArray(result.createdRowNumbers) && result.createdRowNumbers.length > 0
    ? `\n• **Fila(s) creada(s) en Excel:** ${result.createdRowNumbers.join(', ')}`
    : '';

  return {
    executed: true,
    action: 'adjust_master_account_slots',
    answer: `✅ **Cupos actualizados en ${target.platform}**\n\n` +
      `• **Cuenta:** \`${target.email}\`\n` +
      `• **Ajuste:** ${deltaInt > 0 ? `+${deltaInt}` : deltaInt} cupo(s)\n` +
      `• **Total actual de cupos:** ${result.newTotalSlots}` +
      rowsNote +
      (reason ? `\n• **Motivo registrado:** ${reason}` : '') +
      `\n• **Autorizado por:** ${agentName}`,
    buttons: [
      { label: '📦 Ver en Agregar Stock', tab: 'inventory' },
      { label: '🗂️ Ir a Base de Datos', tab: 'db' }
    ]
  };
}

async function tryExecuteAdminAction({ query, history = [], agentName = 'Asesor', agentEmail = '', agentRole = '', waClient = null }) {
  const ctx = { agentName, agentEmail, agentRole, waClient };

  // 1. Revisar primero si el usuario está confirmando o cancelando un envío de WhatsApp pendiente
  const pendingResult = await handlePendingWhatsappConfirmation(query, ctx);
  if (pendingResult) return pendingResult;

  if (!looksLikeActionIntent(query, history)) return null;

  try {
    const classified = await classifyAdminAction({ query, history, agentName });
    if (!classified || !classified.action || classified.action === 'none') {
      return null;
    }

    const params = classified.params || {};

    switch (classified.action) {
      case 'record_account_renewal':
        return await executeRecordAccountRenewal(params, ctx);
      case 'assign_task':
        return await executeAssignTask(params, ctx);
      case 'record_cash_flow':
        return await executeRecordCashFlow(params, ctx);
      case 'update_client_expiration':
        return await executeUpdateClientExpiration(params, ctx);
      case 'create_reminder':
        return await executeCreateReminder(params, ctx);
      case 'prepare_whatsapp_dispatch':
        return await executePrepareWhatsappDispatch(params, ctx);
      case 'manage_ai_devices':
        return await executeManageAiDevices(params, ctx);
      case 'client_slot_operation':
        return await executeClientSlotOperation(params, ctx);
      case 'check_stock_availability':
        return await executeCheckStockAvailability(params, ctx);
      case 'save_email_vault':
        return await executeSaveEmailVault(params, ctx);
      case 'manage_winback':
        return await executeManageWinback(params, ctx);
      case 'manage_tasks':
        return await executeManageTasks(params, ctx);
      case 'manage_saas_bots':
        return await executeManageSaasBots(params, ctx);
      case 'check_email_inbox':
        return await executeCheckEmailInbox(params, ctx);
      case 'save_account_family_info':
        return await executeSaveAccountFamilyInfo(params, ctx);
      case 'list_overdue_clients':
        return await executeListOverdueClients(params);
      case 'create_and_deliver_sale':
        return await executeCreateAndDeliverSale(params, ctx);
      case 'manage_claude_workspace':
        return await executeManageClaudeWorkspace(params, ctx);
      case 'adjust_master_account_slots':
        return await executeAdjustMasterAccountSlots(params, ctx);
      default:
        return null;
    }
  } catch (err) {
    console.error('[AdminAssistantActions] Error ejecutando acción:', err.message);
    return {
      executed: false,
      action: 'error',
      answer: `⚠️ Intenté ejecutar la acción automáticamente pero ocurrió un error técnico: \`${err.message}\`.`,
      buttons: []
    };
  }
}

module.exports = {
  tryExecuteAdminAction,
  looksLikeActionIntent,
  callPanelCliWithFallback
};
