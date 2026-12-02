const { pool } = require('../database');
const { logAdminAction } = require('../auditService');

const ACTION_INTENT_REGEX = /\b(renov[eéaoó]|pagu[eé]|compr[eé]|registr[aeo]|anot[aeo]|guard[aeo]|agreg[aeo]|asigna|asígn|asignar|tarea|labor|pendiente|gasto|egreso|ingreso|salida|caja|cambi[aeo]|actualiz[aeo]|modific[aeo]|vencimiento|recordatorio|alarma|avisa|avisar|programa|programar|pon\s+un|crea\s+un)\b/i;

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

function looksLikeActionIntent(query, history = []) {
  const text = String(query || '').trim();
  if (!text) return false;
  if (ACTION_INTENT_REGEX.test(text)) return true;

  // Si el mensaje anterior del asistente pedía confirmación/aclaración para una acción, permitir seguimiento corto
  if (Array.isArray(history) && history.length > 0) {
    const lastAssistant = [...history].reverse().find(h => h && (h.role === 'assistant' || h.sender === 'ai' || h.sender === 'bot'));
    const lastText = String(lastAssistant?.content || lastAssistant?.text || '').toLowerCase();
    if (
      lastText.includes('¿cuál de estas') ||
      lastText.includes('indícame cuál') ||
      lastText.includes('qué plataforma') ||
      lastText.includes('correo exacto')
    ) {
      return text.length <= 160;
    }
  }
  return false;
}

async function classifyAdminAction({ query, history = [], agentName = 'Asesor' }) {
  const { callGemini } = require('../aiService');
  const todayIso = getBogotaDateIso(0);
  const recentHistory = (Array.isArray(history) ? history : [])
    .slice(-4)
    .map(m => `${m.role === 'user' || m.sender === 'user' ? agentName : 'Asistente'}: ${String(m.content || m.text || '').slice(0, 260)}`)
    .join('\n');

  const systemPrompt = `Eres un clasificador estricto de ACCIONES ADMINISTRATIVAS para el panel de Sheerit.
Hoy en Colombia (Bogotá) es: ${todayIso}.
Responde ÚNICAMENTE con un objeto JSON válido, sin texto adicional.

Si el usuario solo está HACIENDO UNA PREGUNTA o CONSULTA (ej. "¿quién renovó X?", "¿cuánto vendimos?", "¿quién trabajó?", "¿cuál es la clave?"), responde:
{"action":"none","params":{}}

Solo devuelve una acción si el usuario está dando una ORDEN DE EJECUCIÓN o reportando que realizó algo para que el sistema lo REGISTRE ahora mismo:

1. "record_account_renewal": Registrar renovación/compra de una cuenta maestra/proveedor (ej. "renové la de sparrow por 86900", "pagué alzap1479 de netflix 45000 con nequi").
   params: {
     "account_query": "texto o correo clave de la cuenta (ej. sparrow, alzap1479@gmail.com)",
     "platform": "opcional (NETFLIX, SPOTIFY, DISNEY, CLAUDE, GPT, etc.)",
     "amount_paid": número en COP (ej. 86900),
     "provider": "opcional (Directo, Net, Proveedor, etc.)",
     "payment_method": "opcional (Nequi, Bancolombia, Nu, Tarjeta, etc.)",
     "duration_days": número opcional (default 30),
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
   }`;

  const prompt = `${recentHistory ? `Historial reciente:\n${recentHistory}\n\n` : ''}Mensaje actual de ${agentName}: "${query}"\n\nDevuelve únicamente el JSON:`;
  const raw = await callGemini(prompt, systemPrompt, true);
  return parseJsonSafe(raw);
}

async function executeRecordAccountRenewal(params, { agentName, agentEmail }) {
  const { recordAccountRenewal } = require('../accountingService');
  const accountQuery = String(params.account_query || '').trim();
  const platformFilter = String(params.platform || '').trim().toUpperCase();
  const amountPaid = Number(params.amount_paid || 0);

  if (!accountQuery) {
    return {
      executed: false,
      answer: '⚠️ Para registrar la renovación necesito saber a qué **cuenta o correo** corresponde (por ejemplo: *"renové alzap1479@gmail.com de Netflix por 45000"*).',
      buttons: [{ label: '📊 Ir a Contabilidad & Renovaciones', tab: 'accounting' }]
    };
  }

  const like = `%${accountQuery}%`;
  const [rows] = await pool.query(
    `SELECT streaming, correo, MAX(vencimiento) AS vencimiento, MAX(metodo_pago) AS metodo_pago, COUNT(*) AS slots
     FROM inventory_slots
     WHERE (LOWER(correo) LIKE LOWER(?) OR LOWER(customer_mail) LIKE LOWER(?) OR LOWER(observaciones) LIKE LOWER(?) OR LOWER(nombre) LIKE LOWER(?))
       AND correo IS NOT NULL AND TRIM(correo) != ''
     GROUP BY streaming, correo
     ORDER BY slots DESC
     LIMIT 12`,
    [like, like, like, like]
  );

  // También buscar en account_renewals si no apareció en inventory_slots
  let candidates = rows.map(r => ({
    platform: String(r.streaming || '').trim().toUpperCase(),
    email: String(r.correo || '').trim(),
    vencimiento: r.vencimiento || '',
    payment_method: r.metodo_pago || '',
    slots: Number(r.slots || 5)
  }));

  if (candidates.length === 0) {
    const [histRows] = await pool.query(
      `SELECT platform, account_email AS email, MAX(provider) AS provider, MAX(payment_method) AS payment_method, MAX(profile_slots) AS slots
       FROM account_renewals
       WHERE LOWER(account_email) LIKE LOWER(?) OR LOWER(notes) LIKE LOWER(?) OR LOWER(provider) LIKE LOWER(?)
       GROUP BY platform, account_email
       LIMIT 8`,
      [like, like, like]
    );
    candidates = histRows.map(r => ({
      platform: String(r.platform || '').trim().toUpperCase(),
      email: String(r.email || '').trim(),
      provider: r.provider || '',
      payment_method: r.payment_method || '',
      slots: Number(r.slots || 5)
    }));
  }

  if (platformFilter) {
    const narrowed = candidates.filter(c => c.platform.includes(platformFilter) || platformFilter.includes(c.platform));
    if (narrowed.length > 0) candidates = narrowed;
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
    answer: `✅ **Renovación maestra registrada exitosamente**\n\n` +
      `• **Cuenta:** \`${target.email}\`\n` +
      `• **Plataforma:** **${target.platform}**\n` +
      `• **Monto registrado:** **$${amountPaid.toLocaleString('es-CO')} COP** *(descontado en Flujo de Caja)*\n` +
      `• **Fecha renovación:** ${todayIso}\n` +
      `• **Nuevo vencimiento matriz:** **${expirationDate}** *(sincronizado con MariaDB y Excel)*\n` +
      `• **Registrado por:** ${agentName}${dupNote}`,
    buttons: [{ label: '📊 Ver en Contabilidad & Renovaciones', tab: 'accounting' }]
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

  const description = String(params.description || title).trim();
  const [res] = await pool.query(
    'INSERT INTO heavy_tickets (title, description, priority, assigned_agent) VALUES (?, ?, ?, ?)',
    [title.slice(0, 255), description, priority, assignedAgent]
  );
  const ticketId = res.insertId;

  await pool.query(
    'INSERT INTO heavy_ticket_comments (ticket_id, agent_name, comment) VALUES (?, ?, ?)',
    [ticketId, agentName || 'Admin', `Tarea creada y asignada vía Asistente Sheerit por ${agentName || 'Admin'}.`]
  ).catch(() => {});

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

async function tryExecuteAdminAction({ query, history = [], agentName = 'Asesor', agentEmail = '', agentRole = '', waClient = null }) {
  if (!looksLikeActionIntent(query, history)) return null;

  try {
    const classified = await classifyAdminAction({ query, history, agentName });
    if (!classified || !classified.action || classified.action === 'none') {
      return null;
    }

    const ctx = { agentName, agentEmail, agentRole, waClient };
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
      default:
        return null;
    }
  } catch (err) {
    console.error('[AdminAssistantActions] Error ejecutando acción:', err.message);
    return null;
  }
}

module.exports = {
  tryExecuteAdminAction,
  looksLikeActionIntent
};
