const { pool, saveLidPhoneMapping, getLidByPhone } = require('../database');
const { fetchRawData } = require('../apiService');

let tablesReady = false;
let schedulerStarted = false;
let isTickRunning = false;
let isSyncRunning = false;
let consecutiveNumberLookupFailures = 0;
const MAX_CONSECUTIVE_LOOKUP_FAILURES = 3;
const ADMIN_ALERT_GROUP_ID = '120363427163636523@g.us';

const TARGET_PLATFORM_REGEX = /\b(chatgpt|gpt|claude|canva|platzi|microsoft|office|gemini)\b/i;

// Los 5 clientes a los que Carol ya les envió el Lote #1 manualmente el 2026-12-08
const KNOWN_MANUAL_SENT_TAILS = new Set([
  '3114441301', // Andres
  '3192396152', // fabian
  '3126898819', // Hernán
  '3012882767', // Karen
  '3175323888'  // German
]);

const TEMPLATE_VARIANTS = [
  {
    id: 'A',
    template:
      'Hola {nombre} 😊 te escribo de Sheerit. Como ya has visto cómo te atiende nuestro bot en segundos, te cuento que ahora también instalamos ese mismo bot en el WhatsApp de cualquier negocio (responde preguntas, catálogo y notas de voz 24/7) y también tenemos versión personal para recordatorios. Si tienes algún negocio o conoces a alguien que venda por WhatsApp, aquí lo puedes probar gratis: https://sheerit.co/software'
  },
  {
    id: 'B',
    template:
      'Hola {nombre} 👋 ¿cómo vas? Te saludo de Sheerit. Como eres cliente de {plataforma} con nosotros, quería contarte rápido que ya estamos instalando nuestro bot de WhatsApp con IA para negocios (atiende clientes, envía precios y entiende audios 24/7) y también en versión personal. Si tienes emprendimiento o conoces a alguien que venda por WhatsApp, aquí pueden probarlo gratis: https://sheerit.co/software'
  },
  {
    id: 'C',
    template:
      'Hola {nombre} 🙌 un saludo de Sheerit. Aprovechando que ya nos conoces por {plataforma}, te cuento que lanzamos el mismo asistente de WhatsApp con IA que te atiende aquí, pero listo para ponerlo en el WhatsApp de cualquier negocio o tienda (responde al instante y trabaja 24/7). Si te sirve para algún proyecto o conoces a alguien que venda por WhatsApp, aquí está la prueba gratis: https://sheerit.co/software'
  },
  {
    id: 'D',
    template:
      'Hola {nombre} 😊 te escribo de Sheerit. Varios clientes de {plataforma} nos preguntaban cómo funciona nuestro bot de WhatsApp, y ya lo abrimos al público: se instala en el WhatsApp de cualquier negocio para responder clientes y notas de voz 24/7 (y también hay plan personal para recordatorios). Si tienes negocio o alguien a quien le sirva, aquí lo pueden ensayar gratis: https://sheerit.co/software'
  }
];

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

function getBogotaNowParts(referenceDate = null) {
  const baseMs = referenceDate ? new Date(referenceDate).getTime() : Date.now();
  const bogota = new Date(baseMs - 5 * 3600 * 1000);
  const year = bogota.getUTCFullYear();
  const month = String(bogota.getUTCMonth() + 1).padStart(2, '0');
  const dayNum = String(bogota.getUTCDate()).padStart(2, '0');
  const dayOfWeek = bogota.getUTCDay(); // 0 = Sun, 6 = Sat
  const hour = bogota.getUTCHours();
  const minute = bogota.getUTCMinutes();

  const dayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  const monday = new Date(bogota.getTime() + dayOffset * 86400 * 1000);
  const mondayStr = `${monday.getUTCFullYear()}-${String(monday.getUTCMonth() + 1).padStart(2, '0')}-${String(monday.getUTCDate()).padStart(2, '0')}`;

  return {
    dateStr: `${year}-${month}-${dayNum}`,
    dayOfWeek,
    hour,
    minute,
    currentMinutes: hour * 60 + minute,
    currentWeekStart: mondayStr
  };
}

function parseBreakDurationMinutes(breakType) {
  const raw = String(breakType || '').trim().toLowerCase();
  if (!raw || raw === 'none') return 0;
  const match = raw.match(/(\d+)/);
  if (match) {
    const mins = Number(match[1]);
    if (Number.isFinite(mins) && mins > 0 && mins <= 240) return mins;
  }
  return raw.includes('break') ? 30 : 60;
}

function evaluateShiftSlotNow(slot, currentMinutes, endBufferMinutes = 5) {
  if (!slot || !slot.start_time || !slot.end_time) {
    return { active: false, reason: 'Sin turno configurado para hoy' };
  }
  const [sh, sm] = String(slot.start_time).split(':').map(Number);
  const [eh, em] = String(slot.end_time).split(':').map(Number);
  if (!Number.isFinite(sh) || !Number.isFinite(sm) || !Number.isFinite(eh) || !Number.isFinite(em)) {
    return { active: false, reason: 'Formato de turno inválido' };
  }

  const slotStartMin = sh * 60 + sm;
  const slotEndMin = eh * 60 + em;
  const effectiveEndMin = Math.max(slotStartMin, slotEndMin - Math.max(0, Number(endBufferMinutes) || 0));

  if (currentMinutes < slotStartMin || currentMinutes >= effectiveEndMin) {
    return {
      active: false,
      reason: `Fuera de turno (${slot.start_time}-${slot.end_time})`
    };
  }

  const breakDur = parseBreakDurationMinutes(slot.break_type);
  if (breakDur > 0 && slot.break_start) {
    const [bh, bm] = String(slot.break_start).split(':').map(Number);
    if (Number.isFinite(bh) && Number.isFinite(bm)) {
      const breakStartMin = bh * 60 + bm;
      const breakEndMin = breakStartMin + breakDur;
      if (currentMinutes >= breakStartMin && currentMinutes < breakEndMin) {
        return {
          active: false,
          reason: `En descanso (${slot.break_start}, ${breakDur} min)`
        };
      }
    }
  }

  return {
    active: true,
    reason: `En turno activo (${slot.start_time}-${slot.end_time})`
  };
}

function parseExpirationDaysRemaining(row) {
  const candidates = [row.vencimiento, row.Vencimiento, row.Columna4, row.deben, row.Deben];
  const nowMs = Date.now();
  let bestDays = -9999;

  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === '') continue;
    let d = null;
    if (typeof raw === 'number' && raw > 30000 && raw < 80000) {
      d = new Date((raw - 25569) * 86400 * 1000);
    } else {
      const str = String(raw).trim();
      if (!str) continue;
      if (/^\d{5}$/.test(str)) {
        d = new Date((Number(str) - 25569) * 86400 * 1000);
      } else {
        const dmy = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
        if (dmy) {
          const yr = dmy[3].length === 2 ? 2000 + Number(dmy[3]) : Number(dmy[3]);
          d = new Date(Date.UTC(yr, Number(dmy[2]) - 1, Number(dmy[1]), 12, 0, 0));
        } else {
          const parsed = new Date(str);
          if (!Number.isNaN(parsed.getTime())) d = parsed;
        }
      }
    }
    if (d && !Number.isNaN(d.getTime())) {
      const diffDays = Math.floor((d.getTime() - nowMs) / 86400000);
      if (diffDays > bestDays) bestDays = diffDays;
    }
  }

  return bestDays;
}

function formatSoftwareUpsellMessage(template, { fullname, platforms }) {
  let cleanName = String(fullname || '').trim();
  if (!cleanName || /^cliente\s+\d+/i.test(cleanName) || /^\d+$/.test(cleanName)) {
    cleanName = '';
  } else {
    cleanName = cleanName.split(/\s+/)[0].replace(/[^a-zA-ZáéíóúÁÉÍÓÚñÑ]/g, '');
    if (cleanName.length < 2) cleanName = '';
    else cleanName = cleanName.charAt(0).toUpperCase() + cleanName.slice(1).toLowerCase();
  }

  const rawPlats = String(platforms || '').split('+').map(s => s.trim()).filter(Boolean);
  let prettyPlat = 'herramientas IA';
  if (rawPlats.length > 0) {
    const p0 = rawPlats[0].toUpperCase();
    if (p0.includes('CLAUDE')) prettyPlat = 'Claude';
    else if (p0.includes('GPT') || p0.includes('CHATGPT')) prettyPlat = 'ChatGPT';
    else if (p0.includes('CANVA')) prettyPlat = 'Canva';
    else if (p0.includes('GEMINI')) prettyPlat = 'Gemini';
    else if (p0.includes('PLATZI')) prettyPlat = 'Platzi';
    else if (p0.includes('MICROSOFT') || p0.includes('OFFICE')) prettyPlat = 'Microsoft';
    else prettyPlat = rawPlats[0];
  }

  let out = String(template || TEMPLATE_VARIANTS[0].template).replace(/\{plataforma\}/gi, prettyPlat);
  if (cleanName) {
    out = out.replace(/\{nombre\}/gi, cleanName);
  } else {
    out = out.replace(/\s*\{nombre\}/gi, '');
  }
  return out;
}

async function ensureSoftwareUpsellTables() {
  if (tablesReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS software_upsell_config (
      id TINYINT PRIMARY KEY,
      enabled TINYINT(1) NOT NULL DEFAULT 1,
      agent_name VARCHAR(120) NOT NULL DEFAULT 'Carol Cubillos',
      daily_limit INT NOT NULL DEFAULT 12,
      min_interval_minutes INT NOT NULL DEFAULT 18,
      max_interval_minutes INT NOT NULL DEFAULT 42,
      next_run_at DATETIME NULL,
      last_sent_at DATETIME NULL,
      completion_notified TINYINT(1) NOT NULL DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS software_upsell_queue (
      id INT AUTO_INCREMENT PRIMARY KEY,
      phone VARCHAR(32) NOT NULL UNIQUE,
      fullname VARCHAR(160) NULL,
      platforms VARCHAR(255) NULL,
      days_remaining INT NOT NULL DEFAULT 0,
      status ENUM('pending','sent','already_sent_manual','skipped_invalid_wa','skipped_guard','failed','opted_out') NOT NULL DEFAULT 'pending',
      template_variant VARCHAR(16) NULL,
      sent_message TEXT NULL,
      wa_message_id VARCHAR(128) NULL,
      wa_chat_id VARCHAR(120) NULL,
      error_message VARCHAR(255) NULL,
      processed_at DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_status (status),
      INDEX idx_processed_at (processed_at),
      INDEX idx_wa_chat_id (wa_chat_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  try {
    const [qCols] = await pool.query('SHOW COLUMNS FROM software_upsell_queue');
    if (!qCols.some(c => c.Field === 'wa_chat_id')) {
      await pool.query('ALTER TABLE software_upsell_queue ADD COLUMN wa_chat_id VARCHAR(120) NULL AFTER wa_message_id, ADD INDEX idx_wa_chat_id (wa_chat_id)');
    }
  } catch (_) {}

  await pool.query(`
    INSERT IGNORE INTO software_upsell_config (id, enabled, agent_name, daily_limit, min_interval_minutes, max_interval_minutes)
    VALUES (1, 1, 'Carol Cubillos', 12, 18, 42)
  `);

  tablesReady = true;
}

async function getSoftwareUpsellConfig() {
  await ensureSoftwareUpsellTables();
  const [rows] = await pool.query('SELECT * FROM software_upsell_config WHERE id = 1 LIMIT 1');
  return rows[0] || {
    id: 1,
    enabled: 1,
    agent_name: 'Carol Cubillos',
    daily_limit: 12,
    min_interval_minutes: 18,
    max_interval_minutes: 42,
    next_run_at: null,
    last_sent_at: null,
    completion_notified: 0
  };
}

async function isCarolOnShiftNow(agentName = 'Carol Cubillos', referenceDate = null) {
  const bogota = getBogotaNowParts(referenceDate);
  try {
    let agentId = 208;
    const searchTerm = `%${String(agentName || 'carol').trim().split(/\s+/)[0].toLowerCase()}%`;
    const [agentRows] = await pool.query(
      'SELECT id, fullname FROM agents WHERE LOWER(fullname) LIKE ? OR LOWER(email) LIKE ? LIMIT 1',
      [searchTerm, searchTerm]
    );
    if (agentRows && agentRows.length > 0 && agentRows[0].id) {
      agentId = Number(agentRows[0].id);
    }

    const [schedRows] = await pool.query(
      "SELECT * FROM agent_schedules WHERE agent_id = ? AND (week_start = ? OR week_start = 'default')",
      [agentId, bogota.currentWeekStart]
    );

    if (!schedRows || schedRows.length === 0) {
      return { active: false, reason: 'Sin horario registrado para Carol esta semana', agentId, bogota };
    }

    const hasCustomWeek = schedRows.some(s => s.week_start === bogota.currentWeekStart);
    const activeWeekRows = schedRows.filter(s =>
      hasCustomWeek ? s.week_start === bogota.currentWeekStart : s.week_start === 'default'
    );
    const todaySlots = activeWeekRows.filter(s => Number(s.day_of_week) === bogota.dayOfWeek);

    if (todaySlots.length === 0) {
      return { active: false, reason: 'Carol no tiene turno asignado hoy', agentId, bogota };
    }

    let lastReason = 'Fuera de turno';
    for (const slot of todaySlots) {
      const check = evaluateShiftSlotNow(slot, bogota.currentMinutes, 5);
      if (check.active) {
        return { active: true, reason: check.reason, agentId, slot, bogota };
      }
      lastReason = check.reason;
    }

    return { active: false, reason: lastReason, agentId, bogota };
  } catch (err) {
    return { active: false, reason: `Error consultando turno de Carol: ${err.message}`, bogota };
  }
}

async function loadAlreadySentSoftwarePromoTails() {
  const sentTails = new Set(KNOWN_MANUAL_SENT_TAILS);
  try {
    const [rows] = await pool.query(
      `SELECT m.chat_id, c.customer_phone
       FROM messages m
       LEFT JOIN chats c ON c.chat_id = m.chat_id
       WHERE m.is_from_me = 1
         AND (m.body LIKE '%sheerit.co/software%' OR m.body LIKE '%instalamos ese mismo bot%')
         AND m.created_at >= NOW() - INTERVAL 45 DAY`
    );
    for (const r of (rows || [])) {
      const t1 = normalizeTail10(r.customer_phone);
      if (t1.length === 10) sentTails.add(t1);
      if (r.chat_id && !String(r.chat_id).includes('@lid') && !String(r.chat_id).includes('@g.us')) {
        const t2 = normalizeTail10(r.chat_id);
        if (t2.length === 10) sentTails.add(t2);
      }
    }
  } catch (err) {
    console.warn('[SoftwareUpsell] Error leyendo mensajes previos en BD:', err.message);
  }
  return sentTails;
}

async function syncSoftwareUpsellQueue() {
  if (isSyncRunning) return { skipped: true };
  isSyncRunning = true;
  try {
    await ensureSoftwareUpsellTables();
    const rawRows = await fetchRawData().catch(() => []);
    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      return { synced: 0, alreadySent: 0 };
    }

    const alreadySentTails = await loadAlreadySentSoftwarePromoTails();
    const byPhone = new Map();

    for (const r of rawRows) {
      const rawPlat = String(r.Streaming || r.Plataforma || '').trim();
      if (!rawPlat || !TARGET_PLATFORM_REGEX.test(rawPlat)) continue;

      const phoneCandidates = [r.numero, r.Numero, r.telefono, r.Telefono, r.celular, r.Celular, r.whatsapp, r.WhatsApp];
      let phone = '';
      let tail = '';
      for (const cand of phoneCandidates) {
        const p = normalizeWaPhone(cand);
        const t = normalizeTail10(p);
        if (p && t.length >= 10) {
          phone = p;
          tail = t;
          break;
        }
      }
      if (!phone || tail.length < 10) continue;
      if (tail === '3118587974' || tail === '3133890800') continue;

      const daysRemaining = parseExpirationDaysRemaining(r);
      if (daysRemaining < 5) continue;

      const name = String(r.Nombre || r.nombre || '').trim();
      if (!byPhone.has(phone)) {
        byPhone.set(phone, {
          phone,
          tail,
          fullname: name,
          platforms: new Set([rawPlat.toUpperCase()]),
          daysRemaining
        });
      } else {
        const prev = byPhone.get(phone);
        prev.platforms.add(rawPlat.toUpperCase());
        if (!prev.fullname && name) prev.fullname = name;
        if (daysRemaining > prev.daysRemaining) prev.daysRemaining = daysRemaining;
      }
    }

    let inserted = 0;
    let markedManual = 0;

    for (const entry of byPhone.values()) {
      const isAlreadySent = alreadySentTails.has(entry.tail);
      const status = isAlreadySent ? 'already_sent_manual' : 'pending';
      const platStr = Array.from(entry.platforms).join(' + ').slice(0, 250);

      const [res] = await pool.query(
        `INSERT IGNORE INTO software_upsell_queue (phone, fullname, platforms, days_remaining, status, processed_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [entry.phone, entry.fullname || null, platStr, entry.daysRemaining, status, isAlreadySent ? new Date() : null]
      );
      if (res && res.affectedRows > 0) inserted++;

      if (isAlreadySent) {
        const [upd] = await pool.query(
          `UPDATE software_upsell_queue
           SET status = 'already_sent_manual', processed_at = COALESCE(processed_at, NOW())
           WHERE phone = ? AND status = 'pending'`,
          [entry.phone]
        );
        if (upd && upd.affectedRows > 0) markedManual++;
      }
    }

    return { eligible: byPhone.size, inserted, markedManual, alreadySentDetected: alreadySentTails.size };
  } finally {
    isSyncRunning = false;
  }
}

async function processNextSoftwareUpsellItem(client) {
  await ensureSoftwareUpsellTables();
  const config = await getSoftwareUpsellConfig();
  if (!config || Number(config.enabled) !== 1) {
    return { processed: false, reason: 'disabled' };
  }

  const shift = await isCarolOnShiftNow(config.agent_name);
  if (!shift.active) {
    return { processed: false, reason: `outside_carol_shift: ${shift.reason}` };
  }

  if (config.next_run_at && new Date(config.next_run_at).getTime() > Date.now()) {
    return { processed: false, reason: 'waiting_next_run_at' };
  }

  const bogota = getBogotaNowParts();

  // No mezclar campaña en frío (software_upsell) en días de cobros fuertes (>= 20 cobros enviados hoy)
  try {
    const fs = require('fs');
    const path = require('path');
    const billingTrackerPath = path.join(__dirname, '..', 'billing_sent_today.json');
    if (fs.existsSync(billingTrackerPath)) {
      const tracker = JSON.parse(fs.readFileSync(billingTrackerPath, 'utf8'));
      if (tracker && tracker.date === bogota.dateStr && Array.isArray(tracker.phones) && tracker.phones.length >= 20) {
        console.log(`[SoftwareUpsell] ⏸️ Pospuesto por hoy: ya salieron ${tracker.phones.length} cobros automáticos (regla anti-ban no mezclar campañas).`);
        return { processed: false, reason: `deferred_heavy_billing_day (${tracker.phones.length} cobros)` };
      }
    }
  } catch (_) {}

  const [todayCountRows] = await pool.query(
    `SELECT COUNT(*) AS cnt
     FROM software_upsell_queue
     WHERE status = 'sent'
       AND DATE(CONVERT_TZ(processed_at, '+00:00', '-05:00')) = ?`,
    [bogota.dateStr]
  );
  const sentToday = Number(todayCountRows?.[0]?.cnt || 0);
  const dailyLimit = Math.max(1, Number(config.daily_limit) || 12);
  if (sentToday >= dailyLimit) {
    return { processed: false, reason: `daily_limit_reached (${sentToday}/${dailyLimit})` };
  }

  const [pendingRows] = await pool.query(
    `SELECT * FROM software_upsell_queue WHERE status = 'pending' ORDER BY RAND() LIMIT 1`
  );
  if (!pendingRows || pendingRows.length === 0) {
    if (Number(config.completion_notified) !== 1) {
      await pool.query('UPDATE software_upsell_config SET completion_notified = 1 WHERE id = 1').catch(() => {});
      await pool.query(
        `INSERT INTO heavy_ticket_comments (ticket_id, agent_name, comment)
         VALUES (23, 'Bot Sheerit', '✅ Proceso automático completado: ya se contactó a todos los clientes elegibles de la lista de ChatGPT, Claude, Canva, Platzi, Microsoft y Gemini.')`
      ).catch(() => {});
    }
    return { processed: false, reason: 'queue_empty' };
  }

  const item = pendingRows[0];

  // Doble verificación contra mensajes enviados manualmente antes de disparar
  const alreadySentTails = await loadAlreadySentSoftwarePromoTails();
  if (alreadySentTails.has(normalizeTail10(item.phone))) {
    await pool.query(
      `UPDATE software_upsell_queue SET status = 'already_sent_manual', processed_at = NOW() WHERE id = ?`,
      [item.id]
    );
    return { processed: true, status: 'already_sent_manual', phone: item.phone };
  }

  const normalized = normalizeWaPhone(item.phone);
  try {
    const { checkBeforeProactiveSend } = require('./contactDeliveryGuardService');
    const guard = await checkBeforeProactiveSend(client, normalized, { customerName: item.fullname || '' });
    if (!guard.allowed) {
      await pool.query(
        `UPDATE software_upsell_queue SET status = 'skipped_guard', error_message = ?, processed_at = NOW() WHERE id = ?`,
        [String(guard.reason || 'Bloqueado por guard anti-ban').slice(0, 240), item.id]
      );
      const nextRun = new Date(Date.now() + 2 * 60 * 1000);
      await pool.query('UPDATE software_upsell_config SET next_run_at = ? WHERE id = 1', [nextRun]);
      return { processed: true, status: 'skipped_guard', phone: item.phone, reason: guard.reason };
    }
  } catch (guardErr) {
    console.warn('[SoftwareUpsell] Guard warning:', guardErr.message);
  }

  // 1. Verificar estado CONNECTED antes de validar números o marcarlos inválidos
  if (typeof client.getState === 'function') {
    const waState = await client.getState().catch(() => null);
    if (waState !== 'CONNECTED') {
      console.warn(`[SoftwareUpsell] ⏸️ Sesión WA no conectada (estado=${waState || 'unknown'}). Reintentando en 5 min sin marcar inválido a ${item.phone}.`);
      const retryAt = new Date(Date.now() + 5 * 60 * 1000);
      await pool.query('UPDATE software_upsell_config SET next_run_at = ? WHERE id = 1', [retryAt]).catch(() => {});
      return { processed: false, reason: 'client_not_connected', state: waState };
    }
  }

  // 2. Reutilizar @lid persistido en lid_phone_map o chat_id (@lid / @c.us) en chats antes de llamar a getNumberId()
  const tail10 = normalizeTail10(item.phone);
  let targetChatId = null;
  if (tail10.length === 10) {
    targetChatId = await getLidByPhone(item.phone).catch(() => null);
    if (!targetChatId) {
      try {
        const [existingChats] = await pool.query(
          `SELECT chat_id FROM chats
           WHERE (chat_id LIKE '%@lid' OR chat_id LIKE '%@c.us')
             AND REPLACE(REPLACE(REPLACE(COALESCE(customer_phone, ''), '+', ''), ' ', ''), '-', '') LIKE ?
           ORDER BY last_message_time DESC
           LIMIT 1`,
          [`%${tail10}`]
        );
        if (existingChats && existingChats.length > 0 && existingChats[0].chat_id) {
          targetChatId = existingChats[0].chat_id;
          if (targetChatId.endsWith('@lid')) {
            await saveLidPhoneMapping(targetChatId, normalized, 'chats_table');
          }
        }
      } catch (_) {}
    }
  }

  if (!targetChatId) {
    const numberId = await client.getNumberId(normalized).catch(() => null);
    if (!numberId || !numberId._serialized) {
      consecutiveNumberLookupFailures++;
      // Re-verificar que el cliente siga conectado antes de marcar inválido
      const postState = typeof client.getState === 'function' ? await client.getState().catch(() => null) : 'CONNECTED';
      if (postState !== 'CONNECTED') {
        console.warn(`[SoftwareUpsell] ⏸️ getNumberId falló porque la sesión cayó (${postState}). Reintentando en 5 min.`);
        const retryAt = new Date(Date.now() + 5 * 60 * 1000);
        await pool.query('UPDATE software_upsell_config SET next_run_at = ? WHERE id = 1', [retryAt]).catch(() => {});
        return { processed: false, reason: 'client_disconnected_during_lookup' };
      }

      // 3. Circuit breaker: tras 3 fallos seguidos de getNumberId(), pausar la cola y alertar
      if (consecutiveNumberLookupFailures >= MAX_CONSECUTIVE_LOOKUP_FAILURES) {
        const pauseUntil = new Date(Date.now() + 60 * 60 * 1000);
        await pool.query('UPDATE software_upsell_config SET enabled = 0, next_run_at = ? WHERE id = 1', [pauseUntil]).catch(() => {});
        const alertMsg =
          `⚠️ *[SoftwareUpsell] Cola pausada automáticamente (Circuit Breaker)*\n` +
          `Se detectaron *${consecutiveNumberLookupFailures} fallos seguidos* en \`getNumberId()\` (último: \`${item.phone}\`).\n` +
          `No se descartará este número para evitar falsos \`skipped_invalid_wa\`. Revisa la sesión de WhatsApp y reactiva la cola cuando esté estable.`;
        await client.sendMessage(ADMIN_ALERT_GROUP_ID, alertMsg).catch(() => {});
        console.error(`[SoftwareUpsell] 🛑 Circuit breaker activado tras ${consecutiveNumberLookupFailures} fallos seguidos de getNumberId(). Cola pausada.`);
        return { processed: false, reason: 'circuit_breaker_triggered', failures: consecutiveNumberLookupFailures };
      }

      await pool.query(
        `UPDATE software_upsell_queue SET status = 'skipped_invalid_wa', error_message = 'Sin WhatsApp registrado', processed_at = NOW() WHERE id = ?`,
        [item.id]
      );
      const nextRun = new Date(Date.now() + 2 * 60 * 1000);
      await pool.query('UPDATE software_upsell_config SET next_run_at = ? WHERE id = 1', [nextRun]);
      return { processed: true, status: 'skipped_invalid_wa', phone: item.phone };
    }
    targetChatId = numberId._serialized;
  }

  if (targetChatId && targetChatId.endsWith('@lid')) {
    await saveLidPhoneMapping(targetChatId, normalized, 'getNumberId');
  }
  consecutiveNumberLookupFailures = 0;

  const variant = TEMPLATE_VARIANTS[Math.floor(Math.random() * TEMPLATE_VARIANTS.length)];
  const msg = formatSoftwareUpsellMessage(variant.template, item);

  const minMin = Math.max(8, Number(config.min_interval_minutes) || 18);
  const maxMin = Math.max(minMin + 1, Number(config.max_interval_minutes) || 42);
  const waitMs = (minMin + Math.random() * (maxMin - minMin)) * 60 * 1000;
  const nextRun = new Date(Date.now() + waitMs);

  try {
    const sentMsg = await client.sendMessage(targetChatId, msg);
    const waMessageId = sentMsg?.id?._serialized || null;

    await pool.query(
      `UPDATE software_upsell_queue
       SET status = 'sent', template_variant = ?, sent_message = ?, wa_message_id = ?, wa_chat_id = ?, error_message = NULL, processed_at = NOW()
       WHERE id = ?`,
      [variant.id, msg, waMessageId, targetChatId, item.id]
    );
    await pool.query(
      'UPDATE software_upsell_config SET next_run_at = ?, last_sent_at = NOW() WHERE id = 1',
      [nextRun]
    );

    const waitMinRounded = Math.round(waitMs / 60000);
    console.log(`[SoftwareUpsell] ✅ [${variant.id}] Enviado a ${item.fullname || item.phone} (${item.phone}) en turno de Carol. Próximo envío aleatorio en ~${waitMinRounded} min.`);
    return { processed: true, status: 'sent', variant: variant.id, phone: item.phone, waitMinutes: waitMinRounded };
  } catch (err) {
    await pool.query(
      `UPDATE software_upsell_queue SET status = 'failed', error_message = ?, processed_at = NOW() WHERE id = ?`,
      [String(err?.message || err).slice(0, 240), item.id]
    );
    await pool.query('UPDATE software_upsell_config SET next_run_at = ? WHERE id = 1', [nextRun]);
    console.error(`[SoftwareUpsell] ❌ Error enviando a ${item.phone}:`, err?.message || err);
    return { processed: true, status: 'failed', phone: item.phone, error: err?.message };
  }
}

function initSoftwareUpsellScheduler(getClient, getStatus, getGlobalBotSleep) {
  if (schedulerStarted) return;
  schedulerStarted = true;

  ensureSoftwareUpsellTables()
    .then(() => {
      setTimeout(() => {
        syncSoftwareUpsellQueue()
          .then((res) => console.log('[SoftwareUpsell] 🔄 Cola sincronizada:', JSON.stringify(res)))
          .catch((err) => console.error('[SoftwareUpsell] Error en sync inicial:', err.message));
      }, 45 * 1000);
    })
    .catch((err) => console.error('[SoftwareUpsell] Error inicializando tablas:', err.message));

  // Re-sincronizar nuevos clientes elegibles cada 6 horas
  setInterval(() => {
    syncSoftwareUpsellQueue().catch((err) => console.error('[SoftwareUpsell] Error sync periódico:', err.message));
  }, 6 * 60 * 60 * 1000);

  // Ciclo de goteo aleatorio cada 60s (solo dispara en turno activo de Carol)
  setInterval(async () => {
    if (isTickRunning) return;
    isTickRunning = true;
    try {
      const client = typeof getClient === 'function' ? getClient() : null;
      const status = typeof getStatus === 'function' ? getStatus() : '';
      const sleeping = typeof getGlobalBotSleep === 'function' ? getGlobalBotSleep() : false;
      if (!client || status !== 'CONNECTED' || sleeping) return;
      await processNextSoftwareUpsellItem(client);
    } catch (err) {
      console.error('[SoftwareUpsell Scheduler Error]:', err?.message || err);
    } finally {
      isTickRunning = false;
    }
  }, 60 * 1000);

  console.log('🚀 [SOFTWARE-UPSELL] Scheduler automático en turno de Carol inicializado (ciclo 60s, goteo 18-42 min).');
}

module.exports = {
  ensureSoftwareUpsellTables,
  getSoftwareUpsellConfig,
  isCarolOnShiftNow,
  evaluateShiftSlotNow,
  parseBreakDurationMinutes,
  formatSoftwareUpsellMessage,
  syncSoftwareUpsellQueue,
  processNextSoftwareUpsellItem,
  initSoftwareUpsellScheduler,
  KNOWN_MANUAL_SENT_TAILS,
  TEMPLATE_VARIANTS
};
