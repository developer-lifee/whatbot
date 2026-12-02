const { pool } = require('../database');
const { extractAllHistoricalPhoneProfiles } = require('./historicalRescueService');

let tablesReady = false;
let schedulerStarted = false;
let isTickRunning = false;

const DEFAULT_TEMPLATE =
  '¡Hola {nombre}! 👋 Te escribimos de *Sheer IT*. Vimos que anteriormente disfrutaste de *{plataforma}* con nosotros.\n\n' +
  'Queríamos contarte que ya contamos con acceso directo, soporte automático y los mejores precios actualizados en Netflix, Disney+, Spotify, ChatGPT, Claude y más.\n\n' +
  'Si te gustaría volver o conocer las promos de hoy, respóndenos por aquí y te atendemos de una 🙌\n\n' +
  '_(Si prefieres no recibir novedades, solo respóndenos "no gracias")_';

function normalizeTail10(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function normalizeWaPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10 && digits.startsWith('3')) return `57${digits}`;
  return digits;
}

function getBogotaDateParts() {
  const bogota = new Date(Date.now() - 5 * 3600 * 1000);
  return {
    hour: bogota.getUTCHours(),
    dateStr: bogota.toISOString().slice(0, 10)
  };
}

function formatWinbackMessage(template, { fullname, last_platform }) {
  const tpl = String(template || DEFAULT_TEMPLATE);
  let cleanName = String(fullname || '').trim();
  if (!cleanName || /^cliente\s+\d+/i.test(cleanName) || /^\d+$/.test(cleanName)) {
    cleanName = '';
  } else {
    cleanName = cleanName.split(/\s+/)[0];
    if (/^\d+$/.test(cleanName)) cleanName = '';
    else cleanName = cleanName.charAt(0).toUpperCase() + cleanName.slice(1).toLowerCase();
  }

  const cleanPlatform = String(last_platform || '').trim() || 'streaming';

  let out = tpl.replace(/\{plataforma\}/gi, cleanPlatform);
  if (cleanName) {
    out = out.replace(/\{nombre\}/gi, cleanName);
  } else {
    out = out.replace(/\s*\{nombre\}/gi, '');
  }
  return out;
}

async function ensureWinbackTables() {
  if (tablesReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS winback_campaign_config (
      id INT PRIMARY KEY DEFAULT 1,
      is_active TINYINT(1) NOT NULL DEFAULT 0,
      interval_minutes INT NOT NULL DEFAULT 20,
      jitter_minutes INT NOT NULL DEFAULT 4,
      window_start_hour INT NOT NULL DEFAULT 9,
      window_end_hour INT NOT NULL DEFAULT 20,
      daily_cap INT NOT NULL DEFAULT 35,
      message_template TEXT NOT NULL,
      next_run_at DATETIME NULL,
      last_sent_at DATETIME NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(
    `INSERT IGNORE INTO winback_campaign_config
     (id, is_active, interval_minutes, jitter_minutes, window_start_hour, window_end_hour, daily_cap, message_template)
     VALUES (1, 0, 20, 4, 9, 20, 35, ?)`,
    [DEFAULT_TEMPLATE]
  );

  await pool.query(`
    CREATE TABLE IF NOT EXISTS winback_queue (
      id INT AUTO_INCREMENT PRIMARY KEY,
      phone VARCHAR(30) NOT NULL UNIQUE,
      fullname VARCHAR(255) NULL,
      last_platform VARCHAR(120) NULL,
      last_seen_month VARCHAR(20) NULL,
      status ENUM('pending','sent','skipped_active','skipped_invalid_wa','failed','opted_out') NOT NULL DEFAULT 'pending',
      sent_message TEXT NULL,
      error_message TEXT NULL,
      processed_at DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_wb_status (status, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  tablesReady = true;
}

async function getActiveInventoryTails() {
  const [rows] = await pool.query(`
    SELECT DISTINCT numero, whatsapp
    FROM inventory_slots
    WHERE (numero IS NOT NULL AND TRIM(numero) != '')
      AND ((nombre IS NOT NULL AND TRIM(nombre) != '') OR (whatsapp IS NOT NULL AND TRIM(whatsapp) != ''))
  `);
  const tails = new Set();
  for (const r of rows) {
    const t1 = normalizeTail10(r.numero);
    const t2 = normalizeTail10(r.whatsapp);
    if (t1.length >= 10) tails.add(t1);
    if (t2.length >= 10) tails.add(t2);
  }
  return tails;
}

async function populateWinbackQueue() {
  await ensureWinbackTables();
  const activeTails = await getActiveInventoryTails();
  const profiles = await extractAllHistoricalPhoneProfiles();

  let activeExcluded = 0;
  let newlyQueued = 0;
  let rescuedCustomers = 0;

  for (const p of profiles) {
    const [custRes] = await pool.query(
      'INSERT IGNORE INTO customers (phone, fullname, email, notes) VALUES (?, ?, ?, ?)',
      [p.phone, p.fullname, p.email, `Rescatado de histórico (${p.lastPlatform || 'Historial'})`]
    );
    rescuedCustomers += Number(custRes.affectedRows || 0);

    const tail = normalizeTail10(p.phone);
    if (tail && activeTails.has(tail)) {
      activeExcluded++;
      continue;
    }

    const [qRes] = await pool.query(
      `INSERT IGNORE INTO winback_queue (phone, fullname, last_platform, last_seen_month, status)
       VALUES (?, ?, ?, ?, 'pending')`,
      [p.phone, p.fullname || null, p.lastPlatform || null, p.lastSeenMonth || null]
    );
    newlyQueued += Number(qRes.affectedRows || 0);
  }

  const [[pendingRow]] = await pool.query(
    `SELECT COUNT(*) AS cnt FROM winback_queue WHERE status = 'pending'`
  );

  return {
    success: true,
    totalHistoricalPhones: profiles.length,
    rescuedCustomers,
    activeExcluded,
    newlyQueued,
    totalPending: Number(pendingRow?.cnt || 0)
  };
}

async function getWinbackStatus() {
  await ensureWinbackTables();
  const [[config]] = await pool.query('SELECT * FROM winback_campaign_config WHERE id = 1');

  const [countsRows] = await pool.query(
    `SELECT status, COUNT(*) AS cnt FROM winback_queue GROUP BY status`
  );
  const counts = {
    pending: 0,
    sent: 0,
    skipped_active: 0,
    skipped_invalid_wa: 0,
    failed: 0,
    opted_out: 0
  };
  for (const r of countsRows) {
    counts[r.status] = Number(r.cnt || 0);
  }

  const [[todayRow]] = await pool.query(`
    SELECT COUNT(*) AS cnt
    FROM winback_queue
    WHERE status = 'sent'
      AND DATE(DATE_SUB(processed_at, INTERVAL 5 HOUR)) = DATE(DATE_SUB(NOW(), INTERVAL 5 HOUR))
  `);
  const sentToday = Number(todayRow?.cnt || 0);

  const windowHours = Math.max(1, Number(config.window_end_hour) - Number(config.window_start_hour));
  const intervalMin = Math.max(5, Number(config.interval_minutes) || 20);
  const theoreticalPerDay = Math.floor((windowHours * 60) / intervalMin);
  const effectiveDailyRate = Math.max(1, Math.min(Number(config.daily_cap) || 35, theoreticalPerDay));
  const estimatedDaysRemaining = counts.pending > 0 ? Math.ceil(counts.pending / effectiveDailyRate) : 0;

  const [recent] = await pool.query(`
    SELECT id, phone, fullname, last_platform, last_seen_month, status, sent_message, error_message, processed_at, created_at
    FROM winback_queue
    ORDER BY COALESCE(processed_at, created_at) DESC, id DESC
    LIMIT 30
  `);

  return {
    success: true,
    config: {
      is_active: Boolean(config.is_active),
      interval_minutes: Number(config.interval_minutes),
      jitter_minutes: Number(config.jitter_minutes),
      window_start_hour: Number(config.window_start_hour),
      window_end_hour: Number(config.window_end_hour),
      daily_cap: Number(config.daily_cap),
      message_template: config.message_template,
      next_run_at: config.next_run_at,
      last_sent_at: config.last_sent_at
    },
    counts,
    sentToday,
    effectiveDailyRate,
    estimatedDaysRemaining,
    recent
  };
}

async function updateWinbackConfig(patch = {}) {
  await ensureWinbackTables();
  const [[current]] = await pool.query('SELECT * FROM winback_campaign_config WHERE id = 1');

  const isActive = patch.is_active !== undefined ? (patch.is_active ? 1 : 0) : Number(current.is_active);
  const intervalMinutes = patch.interval_minutes !== undefined
    ? Math.max(5, Math.min(180, Math.round(Number(patch.interval_minutes) || 20)))
    : Number(current.interval_minutes);
  const jitterMinutes = patch.jitter_minutes !== undefined
    ? Math.max(0, Math.min(15, Math.round(Number(patch.jitter_minutes) || 0)))
    : Number(current.jitter_minutes);
  const windowStartHour = patch.window_start_hour !== undefined
    ? Math.max(0, Math.min(23, Math.round(Number(patch.window_start_hour) || 0)))
    : Number(current.window_start_hour);
  const windowEndHour = patch.window_end_hour !== undefined
    ? Math.max(windowStartHour + 1, Math.min(24, Math.round(Number(patch.window_end_hour) || 20)))
    : Math.max(windowStartHour + 1, Number(current.window_end_hour));
  const dailyCap = patch.daily_cap !== undefined
    ? Math.max(1, Math.min(150, Math.round(Number(patch.daily_cap) || 35)))
    : Number(current.daily_cap);
  const messageTemplate = patch.message_template !== undefined && String(patch.message_template).trim()
    ? String(patch.message_template).trim()
    : current.message_template;

  let nextRunAt = current.next_run_at;
  if (isActive === 1 && (!nextRunAt || new Date(nextRunAt).getTime() < Date.now())) {
    nextRunAt = new Date(Date.now() + 60 * 1000);
  }

  await pool.query(
    `UPDATE winback_campaign_config
     SET is_active = ?, interval_minutes = ?, jitter_minutes = ?, window_start_hour = ?, window_end_hour = ?, daily_cap = ?, message_template = ?, next_run_at = ?
     WHERE id = 1`,
    [isActive, intervalMinutes, jitterMinutes, windowStartHour, windowEndHour, dailyCap, messageTemplate, nextRunAt]
  );

  return getWinbackStatus();
}

async function sendWinbackTest(client, testPhone, customTemplate) {
  await ensureWinbackTables();
  if (!client) throw new Error('WhatsApp Web no está conectado todavía.');
  const normalized = normalizeWaPhone(testPhone);
  if (!normalized || normalized.length < 10) {
    throw new Error('Ingresa un número de WhatsApp válido para la prueba (ej. 3001234567).');
  }

  const numberId = await client.getNumberId(normalized).catch(() => null);
  if (!numberId || !numberId._serialized) {
    throw new Error(`El número ${normalized} no tiene WhatsApp activo.`);
  }

  const [[config]] = await pool.query('SELECT message_template FROM winback_campaign_config WHERE id = 1');
  const tpl = customTemplate && String(customTemplate).trim() ? String(customTemplate).trim() : (config?.message_template || DEFAULT_TEMPLATE);
  const msg = formatWinbackMessage(tpl, { fullname: 'Cliente Prueba', last_platform: 'Netflix' });

  await client.sendMessage(numberId._serialized, msg);
  return { success: true, sentTo: numberId._serialized, previewMessage: msg };
}

async function processNextWinbackItem(client) {
  await ensureWinbackTables();
  const [[config]] = await pool.query('SELECT * FROM winback_campaign_config WHERE id = 1');
  if (!config || !config.is_active) return { processed: false, reason: 'paused' };

  const { hour } = getBogotaDateParts();
  if (hour < Number(config.window_start_hour) || hour >= Number(config.window_end_hour)) {
    return { processed: false, reason: 'outside_window' };
  }

  const [[todayRow]] = await pool.query(`
    SELECT COUNT(*) AS cnt
    FROM winback_queue
    WHERE status = 'sent'
      AND DATE(DATE_SUB(processed_at, INTERVAL 5 HOUR)) = DATE(DATE_SUB(NOW(), INTERVAL 5 HOUR))
  `);
  if (Number(todayRow?.cnt || 0) >= Number(config.daily_cap)) {
    return { processed: false, reason: 'daily_cap_reached' };
  }

  if (config.next_run_at && Date.now() < new Date(config.next_run_at).getTime()) {
    return { processed: false, reason: 'waiting_next_run' };
  }

  const [[item]] = await pool.query(
    `SELECT * FROM winback_queue WHERE status = 'pending' ORDER BY id ASC LIMIT 1`
  );
  if (!item) {
    await pool.query('UPDATE winback_campaign_config SET is_active = 0 WHERE id = 1');
    console.log('[Winback] 🎉 Cola de ex-clientes completada. Campaña pausada automáticamente.');
    return { processed: false, reason: 'queue_empty' };
  }

  const activeTails = await getActiveInventoryTails();
  const tail = normalizeTail10(item.phone);
  if (tail && activeTails.has(tail)) {
    await pool.query(
      `UPDATE winback_queue SET status = 'skipped_active', processed_at = NOW() WHERE id = ?`,
      [item.id]
    );
    const nextRun = new Date(Date.now() + 60 * 1000);
    await pool.query('UPDATE winback_campaign_config SET next_run_at = ? WHERE id = 1', [nextRun]);
    return { processed: true, status: 'skipped_active', phone: item.phone };
  }

  const normalized = normalizeWaPhone(item.phone);
  const numberId = await client.getNumberId(normalized).catch(() => null);
  if (!numberId || !numberId._serialized) {
    await pool.query(
      `UPDATE winback_queue SET status = 'skipped_invalid_wa', error_message = 'Sin WhatsApp registrado', processed_at = NOW() WHERE id = ?`,
      [item.id]
    );
    const nextRun = new Date(Date.now() + 3 * 60 * 1000);
    await pool.query('UPDATE winback_campaign_config SET next_run_at = ? WHERE id = 1', [nextRun]);
    return { processed: true, status: 'skipped_invalid_wa', phone: item.phone };
  }

  const msg = formatWinbackMessage(config.message_template, item);
  try {
    await client.sendMessage(numberId._serialized, msg);
    const baseMin = Math.max(5, Number(config.interval_minutes) || 20);
    const jitter = Math.max(0, Number(config.jitter_minutes) || 0);
    const offset = jitter > 0 ? Math.floor((Math.random() * 2 - 1) * jitter) : 0;
    const waitMinutes = Math.max(5, baseMin + offset);
    const nextRun = new Date(Date.now() + waitMinutes * 60 * 1000);

    await pool.query(
      `UPDATE winback_queue SET status = 'sent', sent_message = ?, error_message = NULL, processed_at = NOW() WHERE id = ?`,
      [msg, item.id]
    );
    await pool.query(
      'UPDATE winback_campaign_config SET next_run_at = ?, last_sent_at = NOW() WHERE id = 1',
      [nextRun]
    );
    console.log(`[Winback] ✅ Mensaje enviado a ${item.phone} (${item.last_platform || 'streaming'}). Próximo envío en ${waitMinutes} min.`);
    return { processed: true, status: 'sent', phone: item.phone, waitMinutes };
  } catch (err) {
    const waitMinutes = Math.max(5, Number(config.interval_minutes) || 20);
    const nextRun = new Date(Date.now() + waitMinutes * 60 * 1000);
    await pool.query(
      `UPDATE winback_queue SET status = 'failed', error_message = ?, processed_at = NOW() WHERE id = ?`,
      [String(err?.message || err).slice(0, 500), item.id]
    );
    await pool.query('UPDATE winback_campaign_config SET next_run_at = ? WHERE id = 1', [nextRun]);
    console.error(`[Winback] ❌ Error enviando a ${item.phone}:`, err?.message || err);
    return { processed: true, status: 'failed', phone: item.phone, error: err?.message };
  }
}

function initWinbackScheduler(getClient, getStatus, getGlobalBotSleep) {
  if (schedulerStarted) return;
  schedulerStarted = true;
  ensureWinbackTables().catch(err => console.error('[Winback] Error inicializando tablas:', err.message));

  setInterval(async () => {
    if (isTickRunning) return;
    isTickRunning = true;
    try {
      const client = typeof getClient === 'function' ? getClient() : null;
      const status = typeof getStatus === 'function' ? getStatus() : '';
      const sleeping = typeof getGlobalBotSleep === 'function' ? getGlobalBotSleep() : false;
      if (!client || status !== 'CONNECTED' || sleeping) return;
      await processNextWinbackItem(client);
    } catch (err) {
      console.error('[Winback Scheduler Error]:', err?.message || err);
    } finally {
      isTickRunning = false;
    }
  }, 60 * 1000);

  console.log('🌱 [WINBACK] Scheduler de reactivación paulatina inicializado (ciclo 60s).');
}

module.exports = {
  ensureWinbackTables,
  populateWinbackQueue,
  getWinbackStatus,
  updateWinbackConfig,
  sendWinbackTest,
  processNextWinbackItem,
  initWinbackScheduler,
  formatWinbackMessage
};
