const { pool } = require('../database');

async function ensureAuditLogsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS system_activity_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      agent_email VARCHAR(255) NOT NULL DEFAULT 'admin@sheerit.co',
      agent_name VARCHAR(255) NOT NULL DEFAULT 'Admin',
      action_type VARCHAR(100) NOT NULL,
      description TEXT NOT NULL,
      metadata JSON NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_sal_created (created_at),
      INDEX idx_sal_action (action_type)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `).catch(() => {});
}

async function recordActivityLog({ agentEmail, agentName, actionType, description, metadata = null }) {
  try {
    await ensureAuditLogsTable();
    const email = String(agentEmail || 'admin@sheerit.co').trim().slice(0, 255);
    const name = String(agentName || email || 'Admin').trim().slice(0, 255);
    const action = String(actionType || 'ADMIN_ACTION').trim().toUpperCase().slice(0, 100);
    const desc = String(description || action).trim();
    const metaJson = metadata ? JSON.stringify(metadata) : null;

    await pool.query(
      `INSERT INTO system_activity_logs (agent_email, agent_name, action_type, description, metadata)
       VALUES (?, ?, ?, ?, ?)`,
      [email, name, action, desc, metaJson]
    );
  } catch (err) {
    console.warn('[AuditLog] Error guardando registro en system_activity_logs:', err.message);
  }
}

async function queryActivityLogs({ search = '', actionType = '', agent = '', limit = 60 } = {}) {
  await ensureAuditLogsTable();
  const clauses = [];
  const params = [];

  const cleanSearch = String(search || '').trim();
  if (cleanSearch) {
    const like = `%${cleanSearch}%`;
    clauses.push('(description LIKE ? OR CAST(metadata AS CHAR) LIKE ? OR agent_name LIKE ? OR agent_email LIKE ? OR action_type LIKE ?)');
    params.push(like, like, like, like, like);
  }

  const cleanAction = String(actionType || '').trim();
  if (cleanAction) {
    clauses.push('action_type = ?');
    params.push(cleanAction.toUpperCase());
  }

  const cleanAgent = String(agent || '').trim();
  if (cleanAgent) {
    const likeAg = `%${cleanAgent}%`;
    clauses.push('(agent_name LIKE ? OR agent_email LIKE ?)');
    params.push(likeAg, likeAg);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 60, 1), 200);
  params.push(safeLimit);

  const [rows] = await pool.query(
    `SELECT id, agent_email, agent_name, action_type, description, metadata, created_at
     FROM system_activity_logs
     ${whereSql}
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
    params
  );
  return rows;
}

function formatActivityLogsForWhatsApp(logs = [], searchTerm = '') {
  if (!Array.isArray(logs) || logs.length === 0) {
    return searchTerm
      ? `🔍 No encontré cambios registrados para *"${searchTerm}"* en la auditoría de Base de Datos.\n_(Nota: solo quedan registrados los cambios realizados desde el panel web después de activar la auditoría)._`
      : '🔍 Aún no hay cambios registrados en la auditoría de Base de Datos.';
  }

  const header = searchTerm
    ? `📜 *AUDITORÍA DE CAMBIOS (${searchTerm})* — últimos ${logs.length}:`
    : `📜 *ÚLTIMOS CAMBIOS EN BASE DE DATOS* (${logs.length}):`;

  const lines = logs.map((l, idx) => {
    const dt = l.created_at
      ? new Date(l.created_at).toLocaleString('es-CO', {
          timeZone: 'America/Bogota',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit'
        })
      : 'N/A';
    const who = l.agent_name && l.agent_email && l.agent_name !== l.agent_email
      ? `${l.agent_name} (${l.agent_email})`
      : (l.agent_name || l.agent_email || 'Admin');
    return `${idx + 1}. 🕒 *${dt}*\n   👤 *Asesor:* ${who}\n   🏷️ *Acción:* \`${l.action_type}\`\n   📝 ${l.description}`;
  });

  return `${header}\n\n${lines.join('\n\n')}`;
}

module.exports = {
  ensureAuditLogsTable,
  recordActivityLog,
  queryActivityLogs,
  formatActivityLogsForWhatsApp
};
