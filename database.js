const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_CONNECTION_LIMIT || 10),
  queueLimit: 0
});

async function getExpiredAccounts(date) {
  const [results] = await pool.query('SELECT correo, streaming FROM datoscuenta WHERE fechaCuenta = ?', [date]);
  return results;
}

let lidPhoneMapReady = false;
async function ensureLidPhoneMapTable() {
  if (lidPhoneMapReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS lid_phone_map (
      lid VARCHAR(120) NOT NULL PRIMARY KEY,
      phone VARCHAR(40) NOT NULL,
      source VARCHAR(50) NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_phone (phone)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  lidPhoneMapReady = true;
}

async function saveLidPhoneMapping(lid, phone, source = 'runtime') {
  const cleanLid = String(lid || '').trim();
  const cleanPhone = String(phone || '').replace(/\D/g, '');
  if (!cleanLid.endsWith('@lid') || cleanPhone.length < 10) return false;
  try {
    await ensureLidPhoneMapTable();
    await pool.query(
      `INSERT INTO lid_phone_map (lid, phone, source)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE phone = VALUES(phone), source = VALUES(source), updated_at = NOW()`,
      [cleanLid, cleanPhone, String(source || 'runtime').slice(0, 50)]
    );
    return true;
  } catch (e) {
    console.warn('[lid_phone_map] Error guardando mapeo:', e.message);
    return false;
  }
}

async function getPhoneByLid(lid) {
  const cleanLid = String(lid || '').trim();
  if (!cleanLid.endsWith('@lid')) return null;
  try {
    await ensureLidPhoneMapTable();
    const [rows] = await pool.query('SELECT phone FROM lid_phone_map WHERE lid = ? LIMIT 1', [cleanLid]);
    return rows && rows.length > 0 ? rows[0].phone : null;
  } catch {
    return null;
  }
}

async function getLidByPhone(phone) {
  const tail10 = String(phone || '').replace(/\D/g, '').slice(-10);
  if (tail10.length < 10) return null;
  try {
    await ensureLidPhoneMapTable();
    const [rows] = await pool.query(
      'SELECT lid FROM lid_phone_map WHERE phone LIKE ? ORDER BY updated_at DESC LIMIT 1',
      [`%${tail10}`]
    );
    return rows && rows.length > 0 ? rows[0].lid : null;
  } catch {
    return null;
  }
}

/**
 * Consulta respuestas entrantes uniendo messages con chats por c.customer_phone (nunca por chat_id LIKE '%tel%').
 */
async function getInboundRepliesByPhone(phone, sinceDate = null, limit = 20) {
  const tail10 = String(phone || '').replace(/\D/g, '').slice(-10);
  if (tail10.length < 10) return [];
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 20));
  const params = [`%${tail10}`];
  let sinceClause = '';
  if (sinceDate) {
    sinceClause = ' AND m.created_at > ?';
    params.push(sinceDate);
  }
  params.push(safeLimit);
  const [rows] = await pool.query(
    `SELECT m.id, m.chat_id, m.sender_name, m.body, m.created_at, c.customer_phone
     FROM messages m
     INNER JOIN chats c ON m.chat_id = c.chat_id
     WHERE m.is_from_me = 0
       AND REPLACE(REPLACE(REPLACE(COALESCE(c.customer_phone, ''), '+', ''), ' ', ''), '-', '') LIKE ?
       ${sinceClause}
     ORDER BY m.created_at DESC
     LIMIT ?`,
    params
  );
  return rows;
}

module.exports = {
  pool,
  getExpiredAccounts,
  ensureLidPhoneMapTable,
  saveLidPhoneMapping,
  getPhoneByLid,
  getLidByPhone,
  getInboundRepliesByPhone
};
