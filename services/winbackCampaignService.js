const { pool } = require('../database');
const { extractAllHistoricalPhoneProfiles } = require('./historicalRescueService');

let tablesReady = false;
let schedulerStarted = false;
let isTickRunning = false;

const DEFAULT_TEMPLATE =
  'Hola {nombre} 👋 hace un tiempo tuviste {plataforma} con nosotros en Sheer IT.\n' +
  '¿Sigues usando plataformas de streaming o estás buscando renovar alguna? Si quieres te paso los precios nuevos 🙌';

const DEFAULT_TEMPLATE_VARIANTS = [
  {
    id: 'A',
    label: 'Conversacional corto',
    enabled: true,
    template:
      'Hola {nombre} 👋 hace un tiempo tuviste {plataforma} con nosotros en Sheer IT.\n' +
      '¿Sigues usando plataformas de streaming o estás buscando renovar alguna? Si quieres te paso los precios nuevos 🙌'
  },
  {
    id: 'B',
    label: 'Bono $2.000 directo',
    enabled: true,
    template:
      'Hola {nombre} 👋 te escribimos de Sheer IT. Como ya fuiste cliente de {plataforma}, esta semana te activamos un bono de $2.000 de descuento en cualquier servicio (Netflix, Disney+, Spotify, ChatGPT, Claude y más).\n' +
      '¿Te paso el precio con tu bono aplicado? 🎁'
  },
  {
    id: 'C',
    label: 'Gancho IA + Streaming',
    enabled: true,
    template:
      'Hola {nombre} 👋 en Sheer IT nos renovamos: además de Netflix, Disney+ y Spotify ahora tenemos ChatGPT Plus, Claude y Gemini a menos de la mitad de precio y entrega automática ⚡\n' +
      '¿Alguna de esas te serviría este mes?'
  },
  {
    id: 'D',
    label: 'Ultra-humano (2 líneas)',
    enabled: true,
    template:
      'Hola {nombre}, ¿cómo vas? 👋 Te escribo de Sheer IT, hace un tiempo manejabas {plataforma} con nosotros.\n' +
      'Esta semana sacamos unas promos buenas para ex-clientes, ¿te paso la lista por aquí?'
  }
];

function prettyPlatformName(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return 'streaming';
  const u = clean.toUpperCase();
  const map = {
    'NETFLIX': 'Netflix',
    'NETFLIX EXTRA': 'Netflix',
    'DISNEY': 'Disney+',
    'STAR+': 'Disney+ / Star+',
    'AMAZON': 'Prime Video',
    'PRIME': 'Prime Video',
    'HBO': 'Max (HBO)',
    'HBO PLATINO': 'Max Platino',
    'SPOTIFY': 'Spotify',
    'SPOTIFY OWNER': 'Spotify',
    'YOUTUBE': 'YouTube Premium',
    'YOUTUBE OWNER': 'YouTube Premium',
    'GPT': 'ChatGPT Plus',
    'CHATGPT': 'ChatGPT Plus',
    'GEMINI': 'Gemini',
    'CLAUDE PRO': 'Claude',
    'CLAUDE PRO X2': 'Claude',
    'CLAUDE MAX': 'Claude',
    'CLAUDE ULTRA': 'Claude',
    'CRUNCHY ROLL': 'Crunchyroll',
    'PARAMOUNT': 'Paramount+',
    'APPLE TV': 'Apple TV+',
    'APPLE ONE': 'Apple One',
    'MICROSOFT': 'Microsoft 365',
    'MICROSOFT COMPARTIDA': 'Microsoft 365',
    'PLATZI': 'Platzi',
    'PLATZI COMPARTIDA': 'Platzi',
    'VIX': 'ViX',
    'CANVA': 'Canva Pro',
    'IPTV': 'IPTV',
    'XBOX': 'Xbox'
  };
  if (map[u]) return map[u];
  return clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase();
}

function parseTemplateVariants(rawJson, fallbackTemplate = DEFAULT_TEMPLATE) {
  let list = [];
  if (rawJson) {
    try {
      const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
      if (Array.isArray(parsed)) list = parsed;
    } catch (_) {}
  }
  const normalized = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i++) {
    const item = list[i] || {};
    const id = String(item.id || String.fromCharCode(65 + i)).trim().slice(0, 24);
    const tpl = String(item.template || '').trim();
    if (!id || !tpl || seen.has(id)) continue;
    seen.add(id);
    normalized.push({
      id,
      label: String(item.label || `Variante ${id}`).trim().slice(0, 60),
      enabled: item.enabled !== false,
      template: tpl
    });
  }
  if (normalized.length > 0) return normalized;
  return DEFAULT_TEMPLATE_VARIANTS.map((v) => ({ ...v }));
}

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

  const cleanPlatform = prettyPlatformName(last_platform);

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
      wa_message_id VARCHAR(180) NULL,
      outcome ENUM('sin_respuesta','visto','interesado','compro','no_interesado','trato_mal','bloqueado') NOT NULL DEFAULT 'sin_respuesta',
      reply_text TEXT NULL,
      replied_at DATETIME NULL,
      read_at DATETIME NULL,
      outcome_notes VARCHAR(255) NULL,
      outcome_updated_by VARCHAR(120) NULL,
      sent_message TEXT NULL,
      error_message TEXT NULL,
      processed_at DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_wb_status (status, id),
      INDEX idx_wb_msg_id (wa_message_id),
      INDEX idx_wb_outcome (outcome)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  const alterColumns = [
    'ALTER TABLE winback_campaign_config ADD COLUMN ab_testing_enabled TINYINT(1) NOT NULL DEFAULT 1 AFTER message_template',
    'ALTER TABLE winback_campaign_config ADD COLUMN template_variants_json LONGTEXT NULL AFTER ab_testing_enabled',
    'ALTER TABLE winback_queue ADD COLUMN wa_message_id VARCHAR(180) NULL AFTER status',
    "ALTER TABLE winback_queue ADD COLUMN outcome ENUM('sin_respuesta','visto','interesado','compro','no_interesado','trato_mal','bloqueado') NOT NULL DEFAULT 'sin_respuesta' AFTER wa_message_id",
    'ALTER TABLE winback_queue ADD COLUMN reply_text TEXT NULL AFTER outcome',
    'ALTER TABLE winback_queue ADD COLUMN replied_at DATETIME NULL AFTER reply_text',
    'ALTER TABLE winback_queue ADD COLUMN read_at DATETIME NULL AFTER replied_at',
    'ALTER TABLE winback_queue ADD COLUMN outcome_notes VARCHAR(255) NULL AFTER read_at',
    'ALTER TABLE winback_queue ADD COLUMN outcome_updated_by VARCHAR(120) NULL AFTER outcome_notes',
    'ALTER TABLE winback_queue ADD COLUMN template_variant VARCHAR(32) NULL AFTER outcome_updated_by',
    'ALTER TABLE winback_queue ADD INDEX idx_wb_msg_id (wa_message_id)',
    'ALTER TABLE winback_queue ADD INDEX idx_wb_outcome (outcome)',
    'ALTER TABLE winback_queue ADD INDEX idx_wb_variant (template_variant)'
  ];
  for (const ddl of alterColumns) {
    await pool.query(ddl).catch(() => {});
  }

  // Sembrar las 4 variantes A/B/C/D si aún no existen en config
  await pool.query(
    `UPDATE winback_campaign_config
     SET template_variants_json = ?, ab_testing_enabled = 1
     WHERE id = 1 AND (template_variants_json IS NULL OR TRIM(template_variants_json) = '')`,
    [JSON.stringify(DEFAULT_TEMPLATE_VARIANTS)]
  ).catch(() => {});

  // Etiquetar envíos previos sin variante como 'legacy' para compararlos contra A/B/C/D
  await pool.query(
    `UPDATE winback_queue
     SET template_variant = 'legacy'
     WHERE status IN ('sent', 'opted_out') AND (template_variant IS NULL OR template_variant = '')`
  ).catch(() => {});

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

function getOneYearCutoffMonth() {
  const bogota = new Date(Date.now() - 5 * 3600 * 1000);
  const cutoff = new Date(Date.UTC(bogota.getUTCFullYear(), bogota.getUTCMonth() - 13, 1));
  return cutoff.toISOString().slice(0, 7);
}

async function hasRecentActivityWithinOneYear(rawPhone) {
  const tail = normalizeTail10(rawPhone);
  if (tail.length < 10) return { recent: false, reason: null };
  const like = `%${tail}%`;

  const [msgRes, payRes, subRes] = await Promise.all([
    pool.query(
      `SELECT id, created_at FROM messages
       WHERE (chat_id LIKE ? OR sender_id LIKE ?)
         AND created_at >= DATE_SUB(NOW(), INTERVAL 365 DAY)
       LIMIT 1`,
      [like, like]
    ).catch(() => [[]]),
    pool.query(
      `SELECT id, created_at FROM validated_payments_log
       WHERE phone LIKE ?
         AND created_at >= DATE_SUB(NOW(), INTERVAL 365 DAY)
       LIMIT 1`,
      [like]
    ).catch(() => [[]]),
    pool.query(
      `SELECT id, expiration_date FROM subscriptions
       WHERE customer_phone LIKE ?
         AND (status = 'active' OR expiration_date >= DATE_SUB(CURDATE(), INTERVAL 365 DAY))
       LIMIT 1`,
      [like]
    ).catch(() => [[]])
  ]);

  if (msgRes[0] && msgRes[0].length > 0) {
    return { recent: true, reason: 'Chat reciente (< 1 año)' };
  }
  if (payRes[0] && payRes[0].length > 0) {
    return { recent: true, reason: 'Pago reciente (< 1 año)' };
  }
  if (subRes[0] && subRes[0].length > 0) {
    return { recent: true, reason: 'Suscripción reciente (< 1 año)' };
  }
  return { recent: false, reason: null };
}

async function populateWinbackQueue() {
  await ensureWinbackTables();
  const activeTails = await getActiveInventoryTails();
  const profiles = await extractAllHistoricalPhoneProfiles();
  const cutoffMonth = getOneYearCutoffMonth();

  let activeExcluded = 0;
  let recentExcluded = 0;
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

    if (!p.lastSeenMonth || p.lastSeenMonth > cutoffMonth) {
      recentExcluded++;
      continue;
    }

    const [qRes] = await pool.query(
      `INSERT IGNORE INTO winback_queue (phone, fullname, last_platform, last_seen_month, status)
       VALUES (?, ?, ?, ?, 'pending')`,
      [p.phone, p.fullname || null, p.lastPlatform || null, p.lastSeenMonth || null]
    );
    newlyQueued += Number(qRes.affectedRows || 0);
  }

  // Depurar en cola los pendientes cuyo último servicio sea más reciente que el corte de 1 año
  await pool.query(
    `UPDATE winback_queue
     SET status = 'skipped_active',
         error_message = 'Excluido: último servicio hace menos de 1 año',
         processed_at = NOW()
     WHERE status = 'pending'
       AND (last_seen_month IS NULL OR last_seen_month = '' OR last_seen_month > ?)`,
    [cutoffMonth]
  );

  const [[pendingRow]] = await pool.query(
    `SELECT COUNT(*) AS cnt FROM winback_queue WHERE status = 'pending'`
  );

  return {
    success: true,
    totalHistoricalPhones: profiles.length,
    rescuedCustomers,
    activeExcluded,
    recentExcluded,
    cutoffMonth,
    newlyQueued,
    totalPending: Number(pendingRow?.cnt || 0)
  };
}

async function syncAutoConversions() {
  try {
    const [sentRows] = await pool.query(
      `SELECT id, phone, processed_at, outcome
       FROM winback_queue
       WHERE status IN ('sent', 'opted_out')
         AND processed_at IS NOT NULL
         AND outcome != 'compro'`
    );
    if (!sentRows || sentRows.length === 0) return;

    const byTail = new Map();
    for (const r of sentRows) {
      const tail = normalizeTail10(r.phone);
      if (tail.length >= 10) byTail.set(tail, r);
    }
    if (byTail.size === 0) return;

    const minSent = sentRows.reduce((min, r) => {
      const t = new Date(r.processed_at).getTime();
      return t < min ? t : min;
    }, Date.now());
    const minIso = new Date(minSent).toISOString().slice(0, 19).replace('T', ' ');

    const [pays] = await pool.query(
      `SELECT phone, platform, amount, created_at FROM validated_payments_log WHERE created_at >= ?`,
      [minIso]
    ).catch(() => [[]]);
    const [webs] = await pool.query(
      `SELECT whatsapp AS phone, platformName AS platform, amount, createdAt AS created_at FROM web_sales_approved WHERE createdAt >= ?`,
      [minIso]
    ).catch(() => [[]]);

    const matchedIds = new Map();
    for (const p of [...(pays || []), ...(webs || [])]) {
      const tail = normalizeTail10(p.phone);
      if (!tail || !byTail.has(tail)) continue;
      const wb = byTail.get(tail);
      if (new Date(p.created_at).getTime() >= new Date(wb.processed_at).getTime()) {
        const note = `Auto-compra: ${p.platform || 'Servicio'} ($${Number(p.amount || 0).toLocaleString('es-CO')})`;
        matchedIds.set(wb.id, note);
      }
    }

    for (const [id, note] of matchedIds.entries()) {
      await pool.query(
        `UPDATE winback_queue
         SET outcome = 'compro',
             outcome_notes = COALESCE(NULLIF(outcome_notes, ''), ?),
             outcome_updated_by = 'auto_pago'
         WHERE id = ? AND outcome != 'compro'`,
        [note.slice(0, 255), id]
      ).catch(() => {});
    }
  } catch (_) {}
}

async function pickNextWinbackVariant(config) {
  const variants = parseTemplateVariants(config.template_variants_json, config.message_template);
  const enabled = variants.filter((v) => v.enabled !== false && v.template);
  if (!config.ab_testing_enabled || enabled.length === 0) {
    return {
      id: 'single',
      label: 'Plantilla única',
      template: config.message_template || DEFAULT_TEMPLATE
    };
  }
  const [sentCounts] = await pool.query(
    `SELECT template_variant, COUNT(*) AS cnt
     FROM winback_queue
     WHERE status IN ('sent', 'opted_out') AND template_variant IS NOT NULL
     GROUP BY template_variant`
  );
  const countMap = new Map();
  for (const r of sentCounts || []) {
    countMap.set(String(r.template_variant), Number(r.cnt || 0));
  }
  let chosen = enabled[0];
  let minCount = countMap.get(chosen.id) || 0;
  for (let i = 1; i < enabled.length; i++) {
    const c = countMap.get(enabled[i].id) || 0;
    if (c < minCount) {
      minCount = c;
      chosen = enabled[i];
    }
  }
  return chosen;
}

async function getWinbackStatus() {
  await ensureWinbackTables();
  await syncAutoConversions();
  const [[config]] = await pool.query('SELECT * FROM winback_campaign_config WHERE id = 1');
  const templateVariants = parseTemplateVariants(config.template_variants_json, config.message_template);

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
    WHERE status IN ('sent', 'opted_out')
      AND DATE(DATE_SUB(processed_at, INTERVAL 5 HOUR)) = DATE(DATE_SUB(NOW(), INTERVAL 5 HOUR))
  `);
  const sentToday = Number(todayRow?.cnt || 0);

  const windowHours = Math.max(1, Number(config.window_end_hour) - Number(config.window_start_hour));
  const intervalMin = Math.max(5, Number(config.interval_minutes) || 20);
  const theoreticalPerDay = Math.floor((windowHours * 60) / intervalMin);
  const effectiveDailyRate = Math.max(1, Math.min(Number(config.daily_cap) || 35, theoreticalPerDay));
  const estimatedDaysRemaining = counts.pending > 0 ? Math.ceil(counts.pending / effectiveDailyRate) : 0;

  const [outcomeRows] = await pool.query(`
    SELECT outcome, COUNT(*) AS cnt
    FROM winback_queue
    WHERE status IN ('sent', 'opted_out')
    GROUP BY outcome
  `);
  const outcomeCounts = {
    sin_respuesta: 0,
    visto: 0,
    interesado: 0,
    compro: 0,
    no_interesado: 0,
    trato_mal: 0,
    bloqueado: 0
  };
  for (const r of outcomeRows) {
    if (r.outcome && outcomeCounts[r.outcome] !== undefined) {
      outcomeCounts[r.outcome] = Number(r.cnt || 0);
    }
  }

  const [variantRows] = await pool.query(`
    SELECT
      COALESCE(NULLIF(template_variant, ''), 'legacy') AS variant_id,
      COUNT(*) AS sent,
      SUM(CASE WHEN read_at IS NOT NULL OR outcome IN ('visto','interesado','compro','no_interesado','trato_mal') THEN 1 ELSE 0 END) AS seen,
      SUM(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END) AS replied,
      SUM(CASE WHEN outcome IN ('interesado','compro') THEN 1 ELSE 0 END) AS interested,
      SUM(CASE WHEN outcome = 'compro' THEN 1 ELSE 0 END) AS bought,
      SUM(CASE WHEN outcome IN ('no_interesado','trato_mal','bloqueado') THEN 1 ELSE 0 END) AS opted_out
    FROM winback_queue
    WHERE status IN ('sent', 'opted_out')
    GROUP BY variant_id
  `);

  const variantMetaMap = new Map(templateVariants.map((v) => [v.id, v]));
  const statsMap = new Map();
  for (const r of variantRows || []) {
    const vid = String(r.variant_id || 'legacy');
    const sent = Number(r.sent || 0);
    const seen = Number(r.seen || 0);
    const replied = Number(r.replied || 0);
    const interested = Number(r.interested || 0);
    const bought = Number(r.bought || 0);
    const optedOut = Number(r.opted_out || 0);
    const meta = variantMetaMap.get(vid);
    statsMap.set(vid, {
      id: vid,
      label: meta ? meta.label : (vid === 'legacy' ? 'Anterior (larga con link)' : vid === 'single' ? 'Plantilla única' : `Variante ${vid}`),
      enabled: meta ? meta.enabled !== false : false,
      sent,
      seen,
      replied,
      interested,
      bought,
      optedOut,
      seenRate: sent > 0 ? Number(((seen / sent) * 100).toFixed(1)) : 0,
      replyRate: sent > 0 ? Number(((replied / sent) * 100).toFixed(1)) : 0,
      interestRate: sent > 0 ? Number(((interested / sent) * 100).toFixed(1)) : 0,
      buyRate: sent > 0 ? Number(((bought / sent) * 100).toFixed(1)) : 0,
      isWinner: false
    });
  }

  for (const v of templateVariants) {
    if (!statsMap.has(v.id)) {
      statsMap.set(v.id, {
        id: v.id,
        label: v.label,
        enabled: v.enabled !== false,
        sent: 0,
        seen: 0,
        replied: 0,
        interested: 0,
        bought: 0,
        optedOut: 0,
        seenRate: 0,
        replyRate: 0,
        interestRate: 0,
        buyRate: 0,
        isWinner: false
      });
    }
  }

  const orderedIds = [...templateVariants.map((v) => v.id), ...Array.from(statsMap.keys()).filter((k) => !variantMetaMap.has(k))];
  const variantStats = orderedIds.map((id) => statsMap.get(id)).filter(Boolean);

  // Marcar ganadora (entre variantes con >= 5 envíos, priorizando compras -> interesados -> respuestas)
  let best = null;
  for (const vs of variantStats) {
    if (vs.id === 'legacy' || vs.sent < 5) continue;
    if (
      !best ||
      vs.buyRate > best.buyRate ||
      (vs.buyRate === best.buyRate && vs.interestRate > best.interestRate) ||
      (vs.buyRate === best.buyRate && vs.interestRate === best.interestRate && vs.replyRate > best.replyRate)
    ) {
      best = vs;
    }
  }
  if (best && (best.bought > 0 || best.interested > 0 || best.replied > 0)) {
    best.isWinner = true;
  }

  const [recent] = await pool.query(`
    SELECT id, phone, fullname, last_platform, last_seen_month, status, wa_message_id,
           outcome, reply_text, replied_at, read_at, outcome_notes, outcome_updated_by,
           template_variant, sent_message, error_message, processed_at, created_at
    FROM winback_queue
    ORDER BY COALESCE(replied_at, read_at, processed_at, created_at) DESC, id DESC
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
      ab_testing_enabled: Boolean(config.ab_testing_enabled),
      template_variants: templateVariants,
      next_run_at: config.next_run_at,
      last_sent_at: config.last_sent_at
    },
    counts,
    outcomeCounts,
    variantStats,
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
  const abTestingEnabled = patch.ab_testing_enabled !== undefined
    ? (patch.ab_testing_enabled ? 1 : 0)
    : Number(current.ab_testing_enabled ?? 1);

  let variantsJson = current.template_variants_json;
  if (Array.isArray(patch.template_variants)) {
    const cleaned = parseTemplateVariants(patch.template_variants, messageTemplate);
    variantsJson = JSON.stringify(cleaned);
  }

  let nextRunAt = current.next_run_at;
  if (isActive === 1 && (!nextRunAt || new Date(nextRunAt).getTime() < Date.now())) {
    nextRunAt = new Date(Date.now() + 60 * 1000);
  }

  await pool.query(
    `UPDATE winback_campaign_config
     SET is_active = ?, interval_minutes = ?, jitter_minutes = ?, window_start_hour = ?, window_end_hour = ?, daily_cap = ?, message_template = ?, ab_testing_enabled = ?, template_variants_json = ?, next_run_at = ?
     WHERE id = 1`,
    [isActive, intervalMinutes, jitterMinutes, windowStartHour, windowEndHour, dailyCap, messageTemplate, abTestingEnabled, variantsJson, nextRunAt]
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
    `SELECT * FROM winback_queue
     WHERE status = 'pending'
     ORDER BY COALESCE(NULLIF(last_seen_month, ''), '9999-99') ASC, id ASC
     LIMIT 1`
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
      `UPDATE winback_queue SET status = 'skipped_active', error_message = 'Activo actualmente en inventario', processed_at = NOW() WHERE id = ?`,
      [item.id]
    );
    const nextRun = new Date(Date.now() + 15 * 1000);
    await pool.query('UPDATE winback_campaign_config SET next_run_at = ? WHERE id = 1', [nextRun]);
    return { processed: true, status: 'skipped_active', phone: item.phone };
  }

  const cutoffMonth = getOneYearCutoffMonth();
  if (!item.last_seen_month || item.last_seen_month > cutoffMonth) {
    await pool.query(
      `UPDATE winback_queue SET status = 'skipped_active', error_message = 'Excluido: último servicio hace menos de 1 año', processed_at = NOW() WHERE id = ?`,
      [item.id]
    );
    const nextRun = new Date(Date.now() + 15 * 1000);
    await pool.query('UPDATE winback_campaign_config SET next_run_at = ? WHERE id = 1', [nextRun]);
    return { processed: true, status: 'skipped_active', reason: 'recent_month', phone: item.phone };
  }

  const recentCheck = await hasRecentActivityWithinOneYear(item.phone);
  if (recentCheck.recent) {
    await pool.query(
      `UPDATE winback_queue SET status = 'skipped_active', error_message = ?, processed_at = NOW() WHERE id = ?`,
      [recentCheck.reason, item.id]
    );
    const nextRun = new Date(Date.now() + 15 * 1000);
    await pool.query('UPDATE winback_campaign_config SET next_run_at = ? WHERE id = 1', [nextRun]);
    return { processed: true, status: 'skipped_active', reason: recentCheck.reason, phone: item.phone };
  }

  const normalized = normalizeWaPhone(item.phone);
  const numberId = await client.getNumberId(normalized).catch(() => null);
  if (!numberId || !numberId._serialized) {
    const { markNumberNoWhatsApp } = require('./contactDeliveryGuardService');
    markNumberNoWhatsApp(normalized, 'Detectado sin WhatsApp en campaña Win-Back').catch(() => {});
    await pool.query(
      `UPDATE winback_queue SET status = 'skipped_invalid_wa', error_message = 'Sin WhatsApp registrado', processed_at = NOW() WHERE id = ?`,
      [item.id]
    );
    const nextRun = new Date(Date.now() + 3 * 60 * 1000);
    await pool.query('UPDATE winback_campaign_config SET next_run_at = ? WHERE id = 1', [nextRun]);
    return { processed: true, status: 'skipped_invalid_wa', phone: item.phone };
  }

  const chosenVariant = await pickNextWinbackVariant(config);
  const msg = formatWinbackMessage(chosenVariant.template, item);
  try {
    const sentMsg = await client.sendMessage(numberId._serialized, msg);
    const waMessageId = sentMsg?.id?._serialized || null;
    const baseMin = Math.max(5, Number(config.interval_minutes) || 20);
    const jitter = Math.max(0, Number(config.jitter_minutes) || 0);
    const offset = jitter > 0 ? Math.floor((Math.random() * 2 - 1) * jitter) : 0;
    const waitMinutes = Math.max(5, baseMin + offset);
    const nextRun = new Date(Date.now() + waitMinutes * 60 * 1000);

    await pool.query(
      `UPDATE winback_queue SET status = 'sent', wa_message_id = ?, outcome = 'sin_respuesta', template_variant = ?, sent_message = ?, error_message = NULL, processed_at = NOW() WHERE id = ?`,
      [waMessageId, chosenVariant.id, msg, item.id]
    );
    await pool.query(
      'UPDATE winback_campaign_config SET next_run_at = ?, last_sent_at = NOW() WHERE id = 1',
      [nextRun]
    );
    console.log(`[Winback] ✅ Mensaje [${chosenVariant.id}] enviado a ${item.phone} (${item.last_platform || 'streaming'}). Próximo envío en ${waitMinutes} min.`);
    return { processed: true, status: 'sent', variant: chosenVariant.id, phone: item.phone, waitMinutes };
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

const ALLOWED_OUTCOMES = new Set([
  'sin_respuesta',
  'visto',
  'interesado',
  'compro',
  'no_interesado',
  'trato_mal',
  'bloqueado'
]);

function classifyWinbackReply(text) {
  const s = String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
  if (!s) return 'interesado';

  const hostileRegex = /(estafa|spam|\bhp\b|\bhpta\b|gonorrea|malparid|fastidi|acoso|mierda|no joda|dejen de joder|denunciar|bloquear|reportar|pesad|molesten|ladron)/i;
  if (hostileRegex.test(s)) return 'trato_mal';

  const optOutRegex = /(no gracias|no, gracias|no me interesa|retiren|eliminar|eliminen|dar de baja|\bbaja\b|no quiero|por ahora no|no necesito|\bstop\b|cancelar|no escribir|no me escriban|dejen de escribir|equivocad|no soy\b|numero equivocado|se equivoco|no conozco)/i;
  if (optOutRegex.test(s)) return 'no_interesado';

  return 'interesado';
}

async function recordWinbackMessageAck(waMessageId, ack) {
  if (!waMessageId || Number(ack) < 3) return;
  await ensureWinbackTables();
  await pool.query(
    `UPDATE winback_queue
     SET read_at = COALESCE(read_at, NOW()),
         outcome = CASE WHEN outcome = 'sin_respuesta' THEN 'visto' ELSE outcome END
     WHERE wa_message_id = ?`,
    [String(waMessageId)]
  );
}

async function recordWinbackIncomingReply(fromJid, body) {
  if (!fromJid || String(fromJid).includes('@g.us') || !String(body || '').trim()) return;
  await ensureWinbackTables();

  let cleanDigits = String(fromJid).replace('@c.us', '').replace('@lid', '').replace(/\D/g, '');
  if (String(fromJid).includes('@lid') || cleanDigits.length > 12) {
    try {
      const [rows] = await pool.query(
        'SELECT customer_phone FROM chats WHERE chat_id = ? AND customer_phone IS NOT NULL LIMIT 1',
        [String(fromJid)]
      );
      if (rows.length > 0 && rows[0].customer_phone) {
        cleanDigits = String(rows[0].customer_phone).replace(/\D/g, '');
      }
    } catch (_) {}
  }

  const tail = normalizeTail10(cleanDigits);
  if (tail.length < 10) return;

  const [candidates] = await pool.query(
    `SELECT id, outcome, outcome_updated_by
     FROM winback_queue
     WHERE status IN ('sent', 'opted_out')
       AND phone LIKE ?
       AND processed_at >= NOW() - INTERVAL 30 DAY
     ORDER BY processed_at DESC
     LIMIT 1`,
    [`%${tail}`]
  );
  if (!candidates || candidates.length === 0) return;

  const row = candidates[0];
  const classified = classifyWinbackReply(body);
  const canAutoOverwriteOutcome = !row.outcome_updated_by || row.outcome_updated_by === 'auto';
  const nextOutcome = canAutoOverwriteOutcome ? classified : row.outcome;
  const nextUpdatedBy = canAutoOverwriteOutcome ? 'auto' : row.outcome_updated_by;
  const shouldOptOut = classified === 'no_interesado' && /(no gracias|retiren|eliminar|baja|no escribir|no me escriban|stop)/i.test(String(body || '').normalize('NFD').replace(/[\u0300-\u036f]/g, ''));

  await pool.query(
    `UPDATE winback_queue
     SET reply_text = ?,
         replied_at = NOW(),
         outcome = ?,
         outcome_updated_by = ?,
         status = CASE WHEN ? THEN 'opted_out' ELSE status END
     WHERE id = ?`,
    [String(body).slice(0, 1500), nextOutcome, nextUpdatedBy, shouldOptOut ? 1 : 0, row.id]
  );
}

async function updateWinbackOutcome(id, { outcome, outcome_notes, agentName } = {}) {
  await ensureWinbackTables();
  const cleanId = Number(id);
  if (!cleanId) throw new Error('ID de registro inválido.');
  const cleanOutcome = String(outcome || '').trim();
  if (!ALLOWED_OUTCOMES.has(cleanOutcome)) {
    throw new Error(`Resultado inválido: ${cleanOutcome}`);
  }

  const nextStatus = cleanOutcome === 'bloqueado' || cleanOutcome === 'no_interesado' ? 'opted_out' : undefined;
  if (nextStatus) {
    await pool.query(
      `UPDATE winback_queue SET outcome = ?, outcome_notes = ?, outcome_updated_by = ?, status = CASE WHEN status = 'sent' THEN ? ELSE status END WHERE id = ?`,
      [cleanOutcome, outcome_notes !== undefined ? String(outcome_notes || '').slice(0, 255) : null, String(agentName || 'Admin').slice(0, 120), nextStatus, cleanId]
    );
  } else {
    await pool.query(
      `UPDATE winback_queue SET outcome = ?, outcome_notes = ?, outcome_updated_by = ? WHERE id = ?`,
      [cleanOutcome, outcome_notes !== undefined ? String(outcome_notes || '').slice(0, 255) : null, String(agentName || 'Admin').slice(0, 120), cleanId]
    );
  }

  return { success: true };
}

async function getWinbackResults({ outcome = 'all', status = 'sent_or_opted', search = '', limit = 200 } = {}) {
  await ensureWinbackTables();
  const where = [];
  const params = [];

  if (status === 'sent_or_opted') {
    where.push(`status IN ('sent', 'opted_out')`);
  } else if (status && status !== 'all') {
    where.push('status = ?');
    params.push(status);
  }

  if (outcome && outcome !== 'all' && ALLOWED_OUTCOMES.has(outcome)) {
    where.push('outcome = ?');
    params.push(outcome);
  }

  if (search && String(search).trim()) {
    const q = `%${String(search).trim()}%`;
    where.push('(phone LIKE ? OR fullname LIKE ? OR last_platform LIKE ? OR reply_text LIKE ? OR outcome_notes LIKE ?)');
    params.push(q, q, q, q, q);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const safeLimit = Math.max(10, Math.min(200, Number(limit) || 200));

  const [rows] = await pool.query(
    `SELECT id, phone, fullname, last_platform, last_seen_month, status, wa_message_id,
            outcome, reply_text, replied_at, read_at, outcome_notes, outcome_updated_by,
            template_variant, sent_message, error_message, processed_at, created_at
     FROM winback_queue
     ${whereSql}
     ORDER BY COALESCE(replied_at, read_at, processed_at, created_at) DESC, id DESC
     LIMIT ?`,
    [...params, safeLimit]
  );

  return { success: true, results: rows };
}

module.exports = {
  ensureWinbackTables,
  populateWinbackQueue,
  getWinbackStatus,
  updateWinbackConfig,
  sendWinbackTest,
  processNextWinbackItem,
  initWinbackScheduler,
  formatWinbackMessage,
  recordWinbackMessageAck,
  recordWinbackIncomingReply,
  updateWinbackOutcome,
  getWinbackResults
};
