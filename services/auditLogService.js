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
    const subClauses = [
      'description LIKE ?',
      'CAST(metadata AS CHAR) LIKE ?',
      'agent_name LIKE ?',
      'agent_email LIKE ?',
      'action_type LIKE ?'
    ];
    params.push(like, like, like, like, like);

    const digitsOnly = cleanSearch.replace(/\D/g, '');
    if (digitsOnly.length >= 7) {
      const normExpr = (col) => `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${col}, ' ', ''), '-', ''), '+', ''), '(', ''), ')', '')`;
      const normDesc = normExpr('description');
      const normMeta = normExpr('CAST(metadata AS CHAR)');
      subClauses.push(`${normDesc} LIKE ?`, `${normMeta} LIKE ?`);
      params.push(`%${digitsOnly}%`, `%${digitsOnly}%`);

      if (digitsOnly.length > 10) {
        const last10 = digitsOnly.slice(-10);
        subClauses.push(`${normDesc} LIKE ?`, `${normMeta} LIKE ?`);
        params.push(`%${last10}%`, `%${last10}%`);
      }
    }

    clauses.push(`(${subClauses.join(' OR ')})`);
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

    let extraEmailLine = '';
    if (l.action_type === 'CLIENT_CUT_SERVICE' && l.metadata) {
      let meta = null;
      if (typeof l.metadata === 'string') {
        try {
          meta = JSON.parse(l.metadata);
        } catch {
          meta = null;
        }
      } else if (typeof l.metadata === 'object') {
        meta = l.metadata;
      }
      const metaCorreo = String(meta?.correo || meta?.email || '').trim();
      const descText = String(l.description || '');
      if (metaCorreo && !descText.toLowerCase().includes(metaCorreo.toLowerCase())) {
        extraEmailLine = `\n   📧 *Correo:* ${metaCorreo}`;
      }
    }

    return `${idx + 1}. 🕒 *${dt}*\n   👤 *Asesor:* ${who}\n   🏷️ *Acción:* \`${l.action_type}\`\n   📝 ${l.description}${extraEmailLine}`;
  });

  return `${header}\n\n${lines.join('\n\n')}`;
}

module.exports = {
  ensureAuditLogsTable,
  recordActivityLog,
  queryActivityLogs,
  formatActivityLogsForWhatsApp
};