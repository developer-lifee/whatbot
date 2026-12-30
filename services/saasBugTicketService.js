/**
 * Gestión de tickets de bugs SaaS, comentarios con reapertura automática y
 * diagnóstico interno privado (internal_diagnosis).
 * Extraído de services/saasBotManager.js siguiendo el patrón Strangler Fig.
 */
const { pool } = require('../database');

function createSaasBugTicketService(ctx = {}) {
  const {
    ensureSaasBotTables,
    getTenantById,
    ERRORS_BOT_GROUP_ID
  } = ctx;

async function createSaasBugTicket(tenantId, payload = {}, waClient = null) {
  await ensureSaasBotTables();
  const title = String(payload.title || '').trim().slice(0, 180);
  const category = String(payload.category || 'bug').trim().slice(0, 40) || 'bug';
  const description = String(payload.description || '').trim();
  const stepsToReproduce = String(payload.steps_to_reproduce || '').trim() || null;

  if (!title || !description) {
    throw new Error('Debes indicar un título y una descripción del bug.');
  }

  const tenant = await getTenantById(tenantId);
  const isPersonal = isPersonalSelfServiceTenant(tenant);
  const diagnosis = await diagnoseSaasBugWithResolvedHistory(tenant, {
    title,
    category,
    description,
    stepsToReproduce
  }).catch(() => null);

  let initialStatus = 'reported';
  let initialNotes = null;
  let autoResolved = false;
  let autoSuggestion = null;
  const matchedTicketId = (diagnosis && diagnosis.matched_ticket_id) || null;

  if (isPersonal) {
    if (diagnosis && diagnosis.matched_known_issue && diagnosis.confidence >= 0.75 && diagnosis.client_guidance) {
      initialStatus = 'resolved';
      initialNotes = diagnosis.client_guidance;
      autoResolved = true;
      autoSuggestion = diagnosis.client_guidance;
    } else {
      initialNotes = (diagnosis && diagnosis.client_guidance) ||
        'Tu reporte quedó registrado en modo autoservicio. Revisa las guías de reconexión y configuración en tu panel.';
      autoSuggestion = initialNotes;
    }
  } else if (diagnosis && diagnosis.matched_known_issue && diagnosis.confidence >= 0.7 && diagnosis.client_guidance) {
    autoSuggestion = diagnosis.client_guidance;
  }

  const [insRes] = await pool.query(
    `INSERT INTO saas_bot_bug_tickets (tenant_id, title, category, description, steps_to_reproduce, status, admin_notes, resolved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ${autoResolved ? 'NOW()' : 'NULL'})`,
    [tenantId, title, category, description, stepsToReproduce, initialStatus, initialNotes]
  );

  let whatsappNotified = false;
  if (!isPersonal) {
    try {
      const sendToErrorsBot = async (text) => {
        if (waClient && typeof waClient.sendMessage === 'function') {
          await waClient.sendMessage(ERRORS_BOT_GROUP_ID, text);
          return true;
        }
        // Fallback cuando el ticket se crea desde sheerit-api (sin Chromium): delegar a worker whatbot
        try {
          const { signSessionToken } = require('../authService');
          const tok = signSessionToken({ id: 1, email: 'estebanavila182@outlook.com', role: 'owner', fullname: 'System' });
          const r = await fetch('http://127.0.0.1:3001/api/admin/chat-messages/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${tok}` },
            body: JSON.stringify({ phone: ERRORS_BOT_GROUP_ID, message: text, agentName: 'Bot', fromLine: '311' }),
            signal: AbortSignal.timeout(12000)
          });
          const j = await r.json().catch(() => ({}));
          return Boolean(r.ok && j.success);
        } catch (proxyErr) {
          console.warn(`[SaaS BugTicket #${insRes.insertId}] Fallo puente HTTP hacia whatbot:`, proxyErr.message);
          return false;
        }
      };

      const catLabels = {
        bug: '🐛 Bug de plataforma',
        simulator: '🧪 Modo Prueba / Simulador',
        whatsapp: '📱 Conexión WhatsApp',
        audios: '🎙️ Audios / Flujos',
        feature: '✨ Solicitud técnica'
      };
      const diagBlock = autoSuggestion
        ? `\n\n💡 *Posible antecedente resuelto:* ${matchedTicketId ? `Ticket #${matchedTicketId}` : 'Guía conocida'}\n${autoSuggestion}`
        : '';
      const waMsg =
        `🐛 *NUEVO TICKET DE BUG SAAS (#${insRes.insertId})*\n\n` +
        `🏢 *Negocio:* ${tenant?.business_name || `Tenant #${tenantId}`} (ID #${tenantId})\n` +
        `👤 *Cliente:* ${tenant?.owner_name || 'N/A'}${tenant?.wa_phone ? ` (+${tenant.wa_phone})` : ''}\n` +
        `📂 *Categoría:* ${catLabels[category] || category}\n` +
        `📌 *Título:* ${title}\n\n` +
        `📝 *Descripción:*\n${description}` +
        (stepsToReproduce ? `\n\n🔁 *Pasos para reproducir:*\n${stepsToReproduce}` : '') +
        diagBlock +
        `\n\n📊 *Estado inicial:* Reportado (visible en /mi-bot → Soporte & Bugs)`;

      whatsappNotified = await sendToErrorsBot(waMsg);
      if (whatsappNotified) {
        await pool.query('UPDATE saas_bot_bug_tickets SET whatsapp_notified = 1 WHERE id = ?', [insRes.insertId]);
      }

      // Disparar diagnóstico automático en segundo plano con Antigravity CLI (funciona también desde sheerit-api)
      setImmediate(async () => {
        try {
          const { callAgyCli } = require('../cliAgentService');
          const diagPrompt =
            `Diagnostica de forma concisa este bug SaaS recién reportado (Ticket #${insRes.insertId}).\n` +
            `Negocio: ${tenant?.business_name || `Tenant #${tenantId}`}\n` +
            `Categoría: ${category}\n` +
            `Título: ${title}\n` +
            `Descripción: ${description}\n` +
            (stepsToReproduce ? `Pasos: ${stepsToReproduce}\n` : '') +
            `\nResponde en español con máximo 8 líneas:\n` +
            `1) Causa raíz probable\n2) Archivo/módulo a revisar\n3) Plan de solución recomendado.`;
          const cliDiag = await callAgyCli(
            diagPrompt,
            'Eres Antigravity CLI diagnosticando tickets de bugs SaaS.',
            null,
            { timeoutMs: 120000 }
          );
          const cleanDiag = String(cliDiag || '').trim().slice(0, 1800);
          if (cleanDiag) {
            await sendToErrorsBot(
              `🤖 *[AUTO-DIAGNÓSTICO CLI — Ticket SaaS #${insRes.insertId}]*\n\n${cleanDiag}`
            ).catch(() => { });
            await pool.query(
              `UPDATE saas_bot_bug_tickets
               SET internal_diagnosis = ?,
                   status = IF(status = 'reported', 'in_review', status)
               WHERE id = ?`,
              [`[Auto-diagnóstico CLI]\n${cleanDiag}`, insRes.insertId]
            ).catch(() => { });
          }
        } catch (diagErr) {
          console.warn(`[SaaS BugTicket #${insRes.insertId}] Auto-diagnóstico CLI omitido:`, diagErr.message);
        }
      });
    } catch (err) {
      console.warn(`[SaaS BugTicket #${insRes.insertId}] No se pudo notificar a Errors bot:`, err.message);
    }
  }

  const [[ticket]] = await pool.query('SELECT * FROM saas_bot_bug_tickets WHERE id = ? LIMIT 1', [insRes.insertId]);
  return {
    ticket,
    whatsapp_notified: whatsappNotified,
    auto_resolved: autoResolved,
    auto_suggestion: autoSuggestion,
    matched_ticket_id: matchedTicketId
  };
}

/**
 * Adjunta el hilo de comentarios (saas_bot_bug_ticket_comments) a una lista de tickets.
 */
async function attachCommentsToBugTickets(tickets = []) {
  if (!Array.isArray(tickets) || tickets.length === 0) return tickets;
  const ids = tickets.map(t => Number(t.id)).filter(n => Number.isInteger(n) && n > 0);
  if (ids.length === 0) return tickets;
  const [commentRows] = await pool.query(
    `SELECT id, ticket_id, tenant_id, author_role, author_name, comment, created_at
     FROM saas_bot_bug_ticket_comments
     WHERE ticket_id IN (?)
     ORDER BY created_at ASC, id ASC`,
    [ids]
  );
  const map = new Map();
  for (const c of commentRows || []) {
    const key = Number(c.ticket_id);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(c);
  }
  return tickets.map(t => ({
    ...t,
    comments: map.get(Number(t.id)) || []
  }));
}

/**
 * Lista tickets de bugs de un tenant o todos para el panel administrativo.
 */
async function listSaasBugTickets(tenantId = null) {
  await ensureSaasBotTables();
  let rows;
  if (tenantId) {
    // Nunca exponer internal_diagnosis al cliente/tenant; admin_notes queda solo para notas limpias
    [rows] = await pool.query(
      `SELECT id, tenant_id, title, category, description, steps_to_reproduce, status,
              CASE WHEN admin_notes LIKE '[Auto-diagnóstico CLI]%' THEN NULL ELSE admin_notes END AS admin_notes,
              whatsapp_notified, created_at, updated_at, resolved_at
       FROM saas_bot_bug_tickets
       WHERE tenant_id = ?
       ORDER BY id DESC
       LIMIT 100`,
      [tenantId]
    );
  } else {
    [rows] = await pool.query(
      `SELECT b.*, t.business_name, t.owner_name, t.wa_phone, t.slug
       FROM saas_bot_bug_tickets b
       LEFT JOIN saas_bot_tenants t ON t.id = b.tenant_id
       ORDER BY b.id DESC
       LIMIT 150`
    );
  }
  return attachCommentsToBugTickets(rows);
}

/**
 * Agrega un comentario al hilo de un ticket de bug SaaS.
 * Si comenta el cliente sobre un ticket resuelto/cerrado, lo reabre en 'in_review'
 * y notifica al grupo Errors bot.
 */
async function addSaasBugTicketComment(ticketId, { tenantId = null, authorRole = 'tenant', authorName = null, comment = '' } = {}, waClient = null) {
  await ensureSaasBotTables();
  const cleanTicketId = Number(ticketId);
  if (!Number.isInteger(cleanTicketId) || cleanTicketId <= 0) {
    throw new Error('ID de ticket inválido.');
  }
  const cleanComment = String(comment || '').trim();
  if (cleanComment.length < 2) {
    throw new Error('Escribe un comentario de al menos 2 caracteres.');
  }
  if (cleanComment.length > 2000) {
    throw new Error('El comentario no puede superar los 2000 caracteres.');
  }

  const [[ticket]] = await pool.query(
    `SELECT b.*, t.business_name, t.owner_name, t.wa_phone
     FROM saas_bot_bug_tickets b
     LEFT JOIN saas_bot_tenants t ON t.id = b.tenant_id
     WHERE b.id = ? LIMIT 1`,
    [cleanTicketId]
  );
  if (!ticket) {
    throw new Error('Ticket no encontrado.');
  }
  if (authorRole === 'tenant' && Number(ticket.tenant_id) !== Number(tenantId)) {
    throw new Error('No tienes permiso para comentar en este ticket.');
  }

  const resolvedRole = authorRole === 'admin' ? 'admin' : 'tenant';
  const resolvedAuthorName = String(
    authorName ||
    (resolvedRole === 'admin' ? 'Equipo Sheerit' : (ticket.owner_name || ticket.business_name || 'Cliente'))
  ).trim().slice(0, 120);

  const [ins] = await pool.query(
    `INSERT INTO saas_bot_bug_ticket_comments (ticket_id, tenant_id, author_role, author_name, comment)
     VALUES (?, ?, ?, ?, ?)`,
    [cleanTicketId, Number(ticket.tenant_id), resolvedRole, resolvedAuthorName, cleanComment]
  );

  let nextStatus = ticket.status;
  let reopened = false;
  if (resolvedRole === 'tenant' && (ticket.status === 'resolved' || ticket.status === 'closed')) {
    nextStatus = 'in_review';
    reopened = true;
    await pool.query(
      `UPDATE saas_bot_bug_tickets SET status = 'in_review', resolved_at = NULL WHERE id = ?`,
      [cleanTicketId]
    );
  }

  if (resolvedRole === 'tenant' && waClient && typeof waClient.sendMessage === 'function') {
    const waText =
      `💬 *NUEVO COMENTARIO EN TICKET SAAS (#${cleanTicketId})*\n` +
      `🏢 *Negocio:* ${ticket.business_name || `Tenant #${ticket.tenant_id}`} (${resolvedAuthorName})\n` +
      `📌 *Ticket:* ${ticket.title}${reopened ? '\n🔄 _Reabierto automáticamente a En revisión._' : ''}\n` +
      `📝 *Comentario:* "${cleanComment.slice(0, 600)}"`;
    await waClient.sendMessage(ERRORS_BOT_GROUP_ID, waText).catch(() => { });
  }

  const [[createdComment]] = await pool.query(
    `SELECT id, ticket_id, tenant_id, author_role, author_name, comment, created_at
     FROM saas_bot_bug_ticket_comments WHERE id = ? LIMIT 1`,
    [ins.insertId]
  );

  return {
    comment: createdComment,
    ticketStatus: nextStatus,
    reopened
  };
}

/**
 * Actualiza el estado y respuesta técnica de un ticket de bug SaaS.
 */
async function updateSaasBugTicketStatus(ticketId, { status, admin_notes } = {}) {
  await ensureSaasBotTables();
  const validStatuses = ['reported', 'in_review', 'in_progress', 'resolved', 'closed'];
  const nextStatus = String(status || '').trim();
  if (!validStatuses.includes(nextStatus)) {
    throw new Error('Estado de ticket inválido.');
  }
  const cleanNotes = admin_notes !== undefined ? (String(admin_notes || '').trim() || null) : undefined;

  if (cleanNotes !== undefined) {
    await pool.query(
      `UPDATE saas_bot_bug_tickets
       SET status = ?,
           admin_notes = ?,
           resolved_at = CASE WHEN ? IN ('resolved','closed') THEN COALESCE(resolved_at, NOW()) ELSE NULL END
       WHERE id = ?`,
      [nextStatus, cleanNotes, nextStatus, ticketId]
    );
  } else {
    await pool.query(
      `UPDATE saas_bot_bug_tickets
       SET status = ?,
           resolved_at = CASE WHEN ? IN ('resolved','closed') THEN COALESCE(resolved_at, NOW()) ELSE NULL END
       WHERE id = ?`,
      [nextStatus, nextStatus, ticketId]
    );
  }

  const [[updated]] = await pool.query(
    `SELECT b.*, t.business_name, t.owner_name, t.wa_phone, t.slug
     FROM saas_bot_bug_tickets b
     LEFT JOIN saas_bot_tenants t ON t.id = b.tenant_id
     WHERE b.id = ? LIMIT 1`,
    [ticketId]
  );
  if (!updated) throw new Error('Ticket de bug no encontrado.');
  const [withComments] = await attachCommentsToBugTickets([updated]);
  return withComments;
}

  return {
    createSaasBugTicket,
    attachCommentsToBugTickets,
    listSaasBugTickets,
    addSaasBugTicketComment,
    updateSaasBugTicketStatus
  };
}

module.exports = {
  createSaasBugTicketService
};
