const { pool } = require('../database');

const ADMIN_GROUP_ID = '120363102144405222@g.us';
const WA_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
const UNDELIVERED_MIN_WAIT_MS = 60 * 60 * 1000;
const UNDELIVERED_THRESHOLD = 2;

let tableReady = false;

async function ensureContactHealthTable() {
  if (tableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS contact_delivery_health (
      phone VARCHAR(30) PRIMARY KEY,
      status ENUM('active','no_whatsapp','undeliverable_blocked') NOT NULL DEFAULT 'active',
      consecutive_undelivered INT NOT NULL DEFAULT 0,
      last_outbound_msg_id VARCHAR(160) NULL,
      last_outbound_at DATETIME NULL,
      last_delivered_at DATETIME NULL,
      last_inbound_at DATETIME NULL,
      last_wa_check_at DATETIME NULL,
      blocked_reason VARCHAR(255) NULL,
      admin_notified TINYINT(1) NOT NULL DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_cdh_status (status),
      INDEX idx_cdh_msg (last_outbound_msg_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  tableReady = true;
}

function normalizePhoneKey(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s || s.includes('@g.us') || s.includes('@lid') || s.includes('status@broadcast')) {
    return null;
  }
  const digits = s.split('@')[0].replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  if (digits.length === 10 && digits.startsWith('3')) {
    return `57${digits}`;
  }
  return digits;
}

async function notifyAdminOnce(client, phone, status, customerName, reason) {
  if (!client || typeof client.sendMessage !== 'function') return false;
  try {
    const label = status === 'no_whatsapp' ? 'SIN WHATSAPP ACTIVO' : 'POSIBLE BLOQUEO / SIN ENTREGA (ACK=1)';
    const msg =
      `🛡️ *[PROTECCIÓN ANTI-BANEO — ENVÍOS PAUSADOS]*\n\n` +
      `👤 *Cliente:* ${customerName || 'Sin nombre'} (+${phone})\n` +
      `🚫 *Estado:* ${label}\n` +
      `📌 *Motivo:* ${reason}\n\n` +
      `El bot dejará de enviarle cobros y avisos automáticos para proteger la línea. Si el cliente vuelve a escribir o reactiva su WhatsApp, se desbloqueará solo.`;
    await client.sendMessage(ADMIN_GROUP_ID, msg, { sendSeen: false });
    await pool.query('UPDATE contact_delivery_health SET admin_notified = 1 WHERE phone = ?', [phone]);
    return true;
  } catch (e) {
    console.warn('[ContactGuard] No se pudo notificar al grupo:', e.message);
    return false;
  }
}

async function markNumberNoWhatsApp(phoneOrJid, reason = 'Sin WhatsApp activo (getNumberId = null)') {
  const phone = normalizePhoneKey(phoneOrJid);
  if (!phone) return null;
  await ensureContactHealthTable();
  const safeReason = String(reason || '').slice(0, 255);
  await pool.query(
    `INSERT INTO contact_delivery_health (phone, status, last_wa_check_at, blocked_reason)
     VALUES (?, 'no_whatsapp', NOW(), ?)
     ON DUPLICATE KEY UPDATE
       status = 'no_whatsapp',
       last_wa_check_at = NOW(),
       blocked_reason = VALUES(blocked_reason)`,
    [phone, safeReason]
  );
  return phone;
}

async function checkBeforeProactiveSend(client, phoneOrJid, { customerName = '', notifyGroup = true } = {}) {
  const phone = normalizePhoneKey(phoneOrJid);
  if (!phone) return { allowed: true, phone: null };

  await ensureContactHealthTable();

  const [rows] = await pool.query('SELECT * FROM contact_delivery_health WHERE phone = ? LIMIT 1', [phone]);
  const row = rows && rows[0] ? rows[0] : null;

  if (row && (row.status === 'no_whatsapp' || row.status === 'undeliverable_blocked')) {
    return {
      allowed: false,
      phone,
      status: row.status,
      reason: row.blocked_reason || `Contacto marcado como ${row.status}`
    };
  }

  if (row && Number(row.consecutive_undelivered || 0) >= UNDELIVERED_THRESHOLD && row.last_outbound_at) {
    const lastOutMs = new Date(row.last_outbound_at).getTime();
    if (!isNaN(lastOutMs) && (Date.now() - lastOutMs) >= UNDELIVERED_MIN_WAIT_MS) {
      const reason = '2+ envíos consecutivos sin entrega (ACK=1 — posible bloqueo o sin WhatsApp)';
      await pool.query(
        `UPDATE contact_delivery_health
         SET status = 'undeliverable_blocked', blocked_reason = ?
         WHERE phone = ?`,
        [reason, phone]
      );
      if (notifyGroup && !row.admin_notified) {
        await notifyAdminOnce(client, phone, 'undeliverable_blocked', customerName, reason);
      }
      return { allowed: false, phone, status: 'undeliverable_blocked', reason };
    }
  }

  const lastCheckMs = row && row.last_wa_check_at ? new Date(row.last_wa_check_at).getTime() : 0;
  const needsWaCheck = !lastCheckMs || (Date.now() - lastCheckMs) >= WA_CHECK_TTL_MS;

  if (needsWaCheck && client && typeof client.getNumberId === 'function') {
    const checkResult = await client.getNumberId(phone).catch(() => 'CHECK_ERROR');
    if (checkResult === null) {
      const reason = 'Número sin WhatsApp activo (getNumberId = null)';
      await markNumberNoWhatsApp(phone, reason);
      if (notifyGroup && !(row && row.admin_notified)) {
        await notifyAdminOnce(client, phone, 'no_whatsapp', customerName, reason);
      }
      return { allowed: false, phone, status: 'no_whatsapp', reason };
    }
    if (checkResult && checkResult !== 'CHECK_ERROR') {
      await pool.query(
        `INSERT INTO contact_delivery_health (phone, status, last_wa_check_at)
         VALUES (?, 'active', NOW())
         ON DUPLICATE KEY UPDATE last_wa_check_at = NOW()`,
        [phone]
      );
    }
  }

  return { allowed: true, phone };
}

async function recordProactiveOutbound(phoneOrJid, sentMsg) {
  const phone = normalizePhoneKey(phoneOrJid);
  if (!phone) return;
  await ensureContactHealthTable();
  const msgId = sentMsg && sentMsg.id && sentMsg.id._serialized ? String(sentMsg.id._serialized).slice(0, 160) : null;
  await pool.query(
    `INSERT INTO contact_delivery_health (phone, status, consecutive_undelivered, last_outbound_msg_id, last_outbound_at)
     VALUES (?, 'active', 1, ?, NOW())
     ON DUPLICATE KEY UPDATE
       consecutive_undelivered = consecutive_undelivered + 1,
       last_outbound_msg_id = COALESCE(VALUES(last_outbound_msg_id), last_outbound_msg_id),
       last_outbound_at = NOW()`,
    [phone, msgId]
  );
}

async function recordDeliveryAck(msg, ack) {
  if (Number(ack) < 2) return;
  await ensureContactHealthTable();
  const waId = msg && msg.id && msg.id._serialized ? String(msg.id._serialized).slice(0, 160) : null;
  const phone = normalizePhoneKey(msg && msg.to);

  if (waId) {
    const [res] = await pool.query(
      `UPDATE contact_delivery_health
       SET consecutive_undelivered = 0,
           status = 'active',
           blocked_reason = NULL,
           admin_notified = 0,
           last_delivered_at = NOW()
       WHERE last_outbound_msg_id = ?`,
      [waId]
    );
    if (res && res.affectedRows > 0) return;
  }

  if (phone) {
    await pool.query(
      `UPDATE contact_delivery_health
       SET consecutive_undelivered = 0,
           status = 'active',
           blocked_reason = NULL,
           admin_notified = 0,
           last_delivered_at = NOW()
       WHERE phone = ?`,
      [phone]
    );
  }
}

async function recordInboundFromContact(phoneOrJid) {
  const phone = normalizePhoneKey(phoneOrJid);
  if (!phone) return;
  await ensureContactHealthTable();
  await pool.query(
    `INSERT INTO contact_delivery_health (phone, status, consecutive_undelivered, last_inbound_at, last_wa_check_at)
     VALUES (?, 'active', 0, NOW(), NOW())
     ON DUPLICATE KEY UPDATE
       status = 'active',
       consecutive_undelivered = 0,
       blocked_reason = NULL,
       admin_notified = 0,
       last_inbound_at = NOW(),
       last_wa_check_at = NOW()`,
    [phone]
  );
}

module.exports = {
  ensureContactHealthTable,
  normalizePhoneKey,
  checkBeforeProactiveSend,
  recordProactiveOutbound,
  recordDeliveryAck,
  recordInboundFromContact,
  markNumberNoWhatsApp
};
