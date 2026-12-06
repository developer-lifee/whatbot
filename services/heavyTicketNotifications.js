let schemaReady = false;
let schemaReadyPromise = null;

async function ensureHeavyTicketNotificationSchema(pool) {
  if (schemaReady) return;
  if (schemaReadyPromise) return schemaReadyPromise;

  schemaReadyPromise = (async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS agent_notifications (
        id INT AUTO_INCREMENT PRIMARY KEY,
        agent_email VARCHAR(160) NOT NULL,
        type VARCHAR(40) NOT NULL DEFAULT 'info',
        title VARCHAR(255) NOT NULL,
        message TEXT NOT NULL,
        metadata JSON NULL,
        is_read TINYINT(1) NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_agent_read (agent_email, is_read),
        INDEX idx_created_at (created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    const [cols] = await pool.query(`SHOW COLUMNS FROM heavy_tickets LIKE 'created_by_email'`);
    if (!Array.isArray(cols) || cols.length === 0) {
      await pool.query(
        'ALTER TABLE heavy_tickets ADD COLUMN created_by_email VARCHAR(160) NULL, ADD COLUMN created_by_name VARCHAR(120) NULL'
      ).catch(() => {});
    }
    schemaReady = true;
  })().finally(() => {
    schemaReadyPromise = null;
  });

  return schemaReadyPromise;
}

async function resolveAgentEmail(pool, identifier) {
  const raw = String(identifier || '').trim();
  if (!raw) return null;
  if (raw.includes('@')) return raw.toLowerCase();

  try {
    const [agents] = await pool.query(
      "SELECT fullname, email FROM agents WHERE email IS NOT NULL AND email LIKE '%@%' AND email NOT LIKE 'legacy_%@sheerit.local'"
    );
    const needle = raw.toLowerCase();
    const firstWord = needle.split(/\s+/)[0];

    const exact = agents.find(a =>
      String(a.fullname || '').trim().toLowerCase() === needle ||
      String(a.email || '').trim().toLowerCase() === needle
    );
    if (exact) return String(exact.email).trim().toLowerCase();

    const partial = agents.find(a => {
      const fn = String(a.fullname || '').trim().toLowerCase();
      return fn && (fn.startsWith(needle) || needle.startsWith(fn) || (firstWord.length >= 3 && fn.split(/\s+/)[0] === firstWord));
    });
    return partial ? String(partial.email).trim().toLowerCase() : null;
  } catch (err) {
    console.warn('[HeavyTicketNotifications] Error resolviendo correo de agente:', err.message);
    return null;
  }
}

async function notifyHeavyTicketStakeholders(pool, {
  ticket,
  actorEmail = '',
  actorName = '',
  type = 'heavy_comment',
  title = '',
  message = '',
  metadata = {},
  extraEmails = []
}) {
  if (!pool || !ticket) return { notified: [] };
  await ensureHeavyTicketNotificationSchema(pool);

  const recipients = new Set();

  if (ticket.created_by_email && String(ticket.created_by_email).includes('@')) {
    recipients.add(String(ticket.created_by_email).trim().toLowerCase());
  }

  if (ticket.assigned_agent) {
    const assignedEmail = await resolveAgentEmail(pool, ticket.assigned_agent);
    if (assignedEmail) recipients.add(assignedEmail);
  }

  if (ticket.id) {
    try {
      const [commenters] = await pool.query(
        'SELECT DISTINCT agent_name FROM heavy_ticket_comments WHERE ticket_id = ?',
        [ticket.id]
      );
      for (const row of commenters || []) {
        const cEmail = await resolveAgentEmail(pool, row.agent_name);
        if (cEmail) recipients.add(cEmail);
      }
    } catch (_) {}
  }

  // Para labores heredadas sin creador registrado o sin asignar, notificar a admins activos reales
  if (!ticket.created_by_email || !ticket.assigned_agent) {
    try {
      const [admins] = await pool.query(
        "SELECT email FROM agents WHERE role = 'admin' AND email LIKE '%@%' AND email NOT LIKE 'legacy_%@sheerit.local'"
      );
      for (const a of admins || []) {
        if (a.email) recipients.add(String(a.email).trim().toLowerCase());
      }
    } catch (_) {}
  }

  for (const extra of Array.isArray(extraEmails) ? extraEmails : []) {
    if (extra && String(extra).includes('@')) {
      recipients.add(String(extra).trim().toLowerCase());
    }
  }

  const actorResolved = (actorEmail && String(actorEmail).includes('@'))
    ? String(actorEmail).trim().toLowerCase()
    : await resolveAgentEmail(pool, actorName);

  if (actorResolved) {
    recipients.delete(actorResolved);
  }

  const notified = [];
  const metaJson = JSON.stringify(metadata || {});
  const safeTitle = String(title || 'Actualización en Labor').slice(0, 250);
  const safeMessage = String(message || '').slice(0, 1000);

  for (const email of recipients) {
    try {
      await pool.query(
        'INSERT INTO agent_notifications (agent_email, type, title, message, metadata) VALUES (?, ?, ?, ?, ?)',
        [email, type, safeTitle, safeMessage, metaJson]
      );
      notified.push(email);
    } catch (err) {
      console.warn(`[HeavyTicketNotifications] No se pudo insertar notificación para ${email}:`, err.message);
    }
  }

  return { notified };
}

module.exports = {
  ensureHeavyTicketNotificationSchema,
  resolveAgentEmail,
  notifyHeavyTicketStakeholders
};
