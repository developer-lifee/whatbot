const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const { pool } = require('../database');
const elevenLabsService = require('./elevenLabsService');
const { callAgyCli, extractJsonFromAgyOutput } = require('../cliAgentService');
const {
  withTimeout,
  cleanSessionLocks,
  downloadMediaWithRetry,
  bootstrapWWebJsClientReady
} = require('./waTransportHelper');
const {
  isLidJid,
  detectExplicitHumanHandoffRequest,
  createScopedSessionCore
} = require('./waSessionCore');

const SESSIONS_ROOT = path.join(__dirname, '..', 'saas_wa_sessions');
if (!fs.existsSync(SESSIONS_ROOT)) {
  fs.mkdirSync(SESSIONS_ROOT, { recursive: true });
}

const sessionCore = createScopedSessionCore();
const sessions = new Map(); // tenantId -> { client, status, qrDataUrl, phone, lastError, isStarting, manualStop }
const chatHistories = new Map(); // `${tenantId}:${chatId}` -> [{ role, content }]
const chatBatchVersions = new Map(); // `${tenantId}:${chatId}` -> incrementing version counter
const incomingBatches = new Map(); // `${tenantId}:${chatId}` -> { items: [], timer: Timeout }
const tenantQueues = new Map(); // tenantId -> Promise chain

const WELCOME_AUDIO_PATTERN = /\b(bienvenid\w*|saludo\s*inicial|primer\s*contacto|presentaci[oó]n)\b/i;

function isWelcomeAudio(audio) {
  if (!audio) return false;
  return WELCOME_AUDIO_PATTERN.test(String(audio.title || '')) || WELCOME_AUDIO_PATTERN.test(String(audio.trigger_description || ''));
}

function userExplicitlyAsksToRepeat(text = '') {
  return /\b(repite|repetir|otra vez|de nuevo|reenv[ií]a|manda(?:me)? de nuevo|no escuch[eé]|no me lleg[oó])\b/i.test(String(text || ''));
}

/**
 * Hidrata el historial reciente desde saas_bot_messages_log y extrae hechos persistentes
 * (si ya hubo atención previa incluso manual, y qué audio_ids ya fueron enviados).
 */
async function loadHydratedChatContext(tenantId, remoteJid, historyLimit = 24) {
  const histKey = `${tenantId}:${remoteJid}`;
  let history = chatHistories.get(histKey) || [];
  let hasPriorOutbound = false;
  const sentAudioIds = new Set();

  try {
    const [rows] = await pool.query(
      `SELECT direction, message_type, body, decision_meta
       FROM saas_bot_messages_log
       WHERE tenant_id = ? AND customer_jid = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 60`,
      [tenantId, remoteJid]
    );
    if (Array.isArray(rows) && rows.length > 0) {
      const ordered = [...rows].reverse();
      for (const r of ordered) {
        if (r.direction === 'out') {
          hasPriorOutbound = true;
          if (r.decision_meta) {
            try {
              const meta = typeof r.decision_meta === 'string' ? JSON.parse(r.decision_meta) : r.decision_meta;
              if (Array.isArray(meta?.audioIds)) {
                for (const id of meta.audioIds) {
                  const n = Number(id);
                  if (Number.isInteger(n) && n > 0) sentAudioIds.add(n);
                }
              }
            } catch (_) { }
          }
        }
      }
      // Re-hidratar memoria si está vacía o tras reinicio/reconexión/pausa
      if (history.length === 0) {
        history = ordered.slice(-historyLimit).map(r => ({
          role: r.direction === 'out' ? 'assistant' : 'user',
          content: String(r.body || '').slice(0, 1200)
        })).filter(m => m.content.trim().length > 0);
        chatHistories.set(histKey, history);
      }
    }
  } catch (err) {
    console.warn(`[SaaS Bot #${tenantId}] Error hidratando historial de ${remoteJid}:`, err.message);
  }

  return { history, hasPriorOutbound, sentAudioIds };
}

function hasNewerIncomingMessage(batchKey, batchVersion) {
  if ((chatBatchVersions.get(batchKey) || 0) > Number(batchVersion || 0)) return true;
  if (incomingBatches.has(batchKey)) return true;
  return false;
}
const humanPausedChats = sessionCore.humanPausedChats;
const botSentMessageIds = sessionCore.botSentMessageIds;
const canonicalToReplyJidCache = sessionCore.canonicalToReplyJidCache;
const recentOutboundLogDedup = new Map(); // `${tenantId}:${chatId}:${bodyPrefix}` -> expiresAt

const markBotSentMessage = (sentMsg) => sessionCore.markBotSentMessage(sentMsg);
const markProgrammaticOutbound = (tenantId, chatId, ttlMs = 15000) =>
  sessionCore.markProgrammaticOutbound(Number(tenantId), chatId, ttlMs);
const isProgrammaticOutboundActive = (tenantId, chatId) =>
  sessionCore.isProgrammaticOutboundActive(Number(tenantId), chatId);

function buildRichAudioHistorySummary(pickedAudios = [], mode = 'audio', replyText = '', reason = '') {
  const parts = [];
  if (Array.isArray(pickedAudios) && pickedAudios.length > 0) {
    const ids = pickedAudios.map(a => Number(a.id)).join(', ');
    const titles = pickedAudios.map(a => a.title).join(' + ');
    const audioItems = pickedAudios.filter(a => a.hasAudio !== false && (!('file_path' in a) || Boolean(a.file_path && fs.existsSync(a.file_path))));
    const totalDur = audioItems.reduce((acc, a) => acc + (Number(a.duration_sec) || 5), 0);
    const triggers = pickedAudios
      .map(a => {
        const desc = String(a.trigger_description || '').replace(/\s+/g, ' ').trim();
        return desc ? `${a.title}: ${desc.slice(0, 220)}` : '';
      })
      .filter(Boolean)
      .join(' | ');

    let header = audioItems.length > 0
      ? `[Nota de voz enviada - IDs: ${ids} | ${titles} (${totalDur}s)`
      : `[Flujo de respuesta enviado - IDs: ${ids} | ${titles}`;
    if (triggers) header += ` | Contexto/Pregunta: ${triggers}`;
    header += ']';
    parts.push(header);

    const sentFollowups = new Set();
    for (const picked of pickedAudios) {
      const followup = picked.followup_text ? String(picked.followup_text).trim() : '';
      if (picked.hasImage || (picked.image_path && fs.existsSync(picked.image_path))) {
        parts.push(`[Imagen: ${picked.image_filename || 'adjunta'}]`);
        if (followup) {
          parts.push(followup);
          sentFollowups.add(followup);
        }
      } else if (followup && !sentFollowups.has(followup)) {
        parts.push(followup);
        sentFollowups.add(followup);
      }
    }

    const cleanReply = String(replyText || '').trim();
    if (mode === 'audio_and_text' && cleanReply && !sentFollowups.has(cleanReply)) {
      parts.push(cleanReply);
    }
  } else if (String(replyText || '').trim()) {
    parts.push(String(replyText).trim());
  }

  if (reason && parts.length > 0) {
    parts.push(`[Decisión previa: ${String(reason).trim().slice(0, 180)}]`);
  }
  return parts.join('\n');
}

const markHumanMsgProcessed = (msgId) => sessionCore.markHumanMsgProcessed(msgId);

async function resolveCanonicalChatJid(tenantId, client, rawJid, msg = null) {
  return sessionCore.resolveCanonicalChatJid(Number(tenantId), client, rawJid, msg, {
    onResolved: async ({ canonical, original }) => {
      // Migrar filas previas de ese @lid en segundo plano para unificar el historial en Chats en Vivo
      pool.query(
        'UPDATE saas_bot_messages_log SET customer_jid = ? WHERE tenant_id = ? AND customer_jid = ?',
        [canonical, Number(tenantId), original]
      ).catch(() => { });
    }
  });
}

async function resolveStoredChatLid(tenantId, chatId) {
  const str = String(chatId || '').trim();
  if (!isLidJid(str)) return { chatId: str, phone: str.replace(/@.*/, ''), isLid: false };
  const sess = sessions.get(Number(tenantId));
  const client = sess?.status === 'CONNECTED' ? sess.client : null;
  const resolved = await resolveCanonicalChatJid(tenantId, client, str, null);
  const stillLid = isLidJid(resolved);
  return {
    chatId: resolved,
    phone: resolved.replace(/@.*/, ''),
    isLid: stillLid
  };
}

let chatPausesHydrated = false;

async function persistChatPauseState(tenantId, chatId, pauseMinutes = 30, reason = 'manual', opts = {}) {
  try {
    const tId = Number(tenantId);
    const jid = String(chatId || '').trim();
    if (!Number.isInteger(tId) || tId <= 0 || !jid) return;
    const isIndef = Boolean(opts?.indefinite);
    const mins = Number(pauseMinutes || 0);
    if (!isIndef && mins <= 0) {
      await pool.query('DELETE FROM saas_bot_chat_pauses WHERE tenant_id = ? AND customer_jid = ?', [tId, jid]);
      return;
    }
    const pausedUntil = isIndef ? null : Date.now() + mins * 60 * 1000;
    await pool.query(
      `INSERT INTO saas_bot_chat_pauses (tenant_id, customer_jid, paused_until, is_indefinite, reason)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         paused_until = VALUES(paused_until),
         is_indefinite = VALUES(is_indefinite),
         reason = VALUES(reason)`,
      [tId, jid, pausedUntil, isIndef ? 1 : 0, String(reason || 'manual').slice(0, 40)]
    );
  } catch (err) {
    console.warn(`[SaaS Bot #${tenantId}] No se pudo persistir pausa de chat:`, err.message);
  }
}

async function hydrateChatPausesFromDb() {
  if (chatPausesHydrated) return;
  try {
    const now = Date.now();
    await pool.query(
      'DELETE FROM saas_bot_chat_pauses WHERE is_indefinite = 0 AND paused_until IS NOT NULL AND paused_until <= ?',
      [now]
    ).catch(() => { });
    const [rows] = await pool.query(
      'SELECT tenant_id, customer_jid, paused_until, is_indefinite, reason FROM saas_bot_chat_pauses'
    );
    let restored = 0;
    for (const r of rows || []) {
      const tId = Number(r.tenant_id);
      const jid = String(r.customer_jid || '').trim();
      if (!tId || !jid) continue;
      if (Number(r.is_indefinite) === 1) {
        sessionCore.setChatPauseState(tId, jid, 0, r.reason || 'handoff', { indefinite: true });
        restored++;
      } else {
        const remMs = Number(r.paused_until || 0) - now;
        if (remMs > 5000) {
          sessionCore.setChatPauseState(tId, jid, remMs / 60000, r.reason || 'manual');
          restored++;
        }
      }
    }
    chatPausesHydrated = true;
    if (restored > 0) {
      console.log(`[SaaS Bot] 🔄 Restauradas ${restored} pausas/handoffs de chat desde MariaDB.`);
    }
  } catch (err) {
    console.warn('[SaaS Bot] Error hidratando pausas de chat:', err.message);
  }
}

const getChatPauseState = (tenantId, chatId) => sessionCore.getChatPauseState(Number(tenantId), chatId);
const setChatPauseState = (tenantId, chatId, pauseMinutes = 30, reason = 'manual', opts = {}) => {
  const res = sessionCore.setChatPauseState(Number(tenantId), chatId, pauseMinutes, reason, opts);
  // Persistencia asíncrona en MariaDB para sobrevivir reinicios de sheerit-saas-worker
  persistChatPauseState(tenantId, chatId, pauseMinutes, reason, opts).catch(() => { });
  return res;
};

// Registra pausas humanas en chats fríos (sin entrante reciente) para revertirlas si llega un mensaje CTWA en <30s
const recentColdHumanPauses = new Map();

function hasCtwaOrAutomatedMetadata(msg) {
  if (!msg) return false;
  const sysTypes = new Set(['e2e_notification', 'notification_template', 'gp2', 'call_log', 'protocol', 'ciphertext']);
  if (msg.type && sysTypes.has(String(msg.type).toLowerCase())) return true;
  const d = msg._data || {};
  if (
    d.ctwaContext ||
    d.adContext ||
    d.entryPointConversionSource ||
    d.entryPointConversionApp ||
    d.isFromTemplate === true ||
    d.bizAutomated === true ||
    d.isAutomated === true ||
    d.isAutoReply === true ||
    d.automatedGreetingMessageShown === true ||
    d.greetingMessage === true
  ) {
    return true;
  }
  const subtype = String(d.subtype || '').toLowerCase();
  if (/ctwa|greeting|welcome|biz_intro|ad_/.test(subtype)) return true;
  return false;
}

function looksLikeAutomatedAdGreetingText(text) {
  const norm = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s¿?¡!]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm || norm.length > 280) return false;
  const startsWithGreeting = /^(?:[¡!¿?\s]*)(?:hola|bienvenid[oa]s?|buen(?:os|as)?\s+(?:dias|tardes|noches)|gracias\s+por)/.test(norm);
  if (!startsWithGreeting) return false;
  const hasAutoPrompt = /(te interesa|estas interesad|escribenos|te ayudamos|como podemos ayudarte|como te podemos ayudar|en que te podemos ayudar|gracias por comunicarte|gracias por escribirnos|gracias por contactarnos|mensaje automatico|cuentanos como podemos|dejanos tu mensaje)/.test(norm);
  return hasAutoPrompt;
}

async function detectAutomatedOutboundGreeting(tenantId, targetChat, msg, manualBody) {
  if (hasCtwaOrAutomatedMetadata(msg)) {
    return { isAutomated: true, reason: 'wa_metadata', hasRecentInbound: false };
  }
  const [[recentIn]] = await pool.query(
    `SELECT id FROM saas_bot_messages_log
     WHERE tenant_id = ? AND customer_jid = ? AND direction = 'in'
       AND created_at >= NOW() - INTERVAL 12 HOUR
     ORDER BY id DESC LIMIT 1`,
    [Number(tenantId), targetChat]
  ).catch(() => [[]]);

  const hasRecentInbound = Boolean(recentIn?.id);
  const rawText = String(msg?.body || '').trim();
  const isSyntheticPlaceholder = !rawText || /^\[[^\]]+\]$/.test(String(manualBody || '').trim());
  if (isSyntheticPlaceholder) {
    // Nunca clasificar adjuntos/audios/mensajes manuales sin texto ([Archivo enviado manualmente], [Mensaje manual]) como saludo de anuncio
    return { isAutomated: false, reason: null, hasRecentInbound };
  }

  if (!hasRecentInbound && looksLikeAutomatedAdGreetingText(manualBody)) {
    return { isAutomated: true, reason: 'cold_chat_ad_greeting', hasRecentInbound: false };
  }

  // Si es un chat frío y exactamente el mismo texto ya se disparó en otro chat distinto en los últimos 7 días,
  // verificar además que parezca un saludo/plantilla automática de anuncio (no una respuesta humana de atención o cierre).
  if (!hasRecentInbound && rawText.length >= 15 && looksLikeAutomatedAdGreetingText(rawText)) {
    const [[repeated]] = await pool.query(
      `SELECT id FROM saas_bot_messages_log
       WHERE tenant_id = ? AND direction = 'out' AND message_type IN ('human', 'ad_greeting')
         AND customer_jid != ? AND body = ?
         AND created_at >= NOW() - INTERVAL 7 DAY
       LIMIT 1`,
      [Number(tenantId), targetChat, rawText]
    ).catch(() => [[]]);
    if (repeated?.id) {
      return { isAutomated: true, reason: 'repeated_ad_greeting', hasRecentInbound: false };
    }
  }

  return { isAutomated: false, reason: null, hasRecentInbound };
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const randomBetween = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

let saasTablesReady = false;
async function ensureSaasBotTables() {
  if (saasTablesReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS saas_bot_tenants (
      id INT AUTO_INCREMENT PRIMARY KEY,
      slug VARCHAR(100) UNIQUE NOT NULL,
      owner_name VARCHAR(150) NOT NULL,
      business_name VARCHAR(200) NOT NULL,
      email VARCHAR(190) UNIQUE NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      plan_name VARCHAR(80) DEFAULT 'Plan Básico 30K',
      monthly_message_limit INT DEFAULT 500,
      amount_paid DECIMAL(12,2) DEFAULT 0,
      expires_at DATETIME NULL,
      messages_used_month INT DEFAULT 0,
      usage_reset_month VARCHAR(7) DEFAULT '',
      status VARCHAR(30) DEFAULT 'active',
      is_bot_active TINYINT(1) DEFAULT 1,
      business_description TEXT,
      system_prompt MEDIUMTEXT,
      knowledge_base MEDIUMTEXT,
      bot_tone VARCHAR(40) DEFAULT 'amigable',
      elevenlabs_enabled TINYINT(1) DEFAULT 0,
      elevenlabs_api_key VARCHAR(255) NULL,
      elevenlabs_voice_id VARCHAR(120) NULL,
      elevenlabs_model_id VARCHAR(80) DEFAULT 'eleven_multilingual_v2',
      reply_mode VARCHAR(30) DEFAULT 'text',
      wa_status VARCHAR(30) DEFAULT 'DISCONNECTED',
      wa_phone VARCHAR(40) NULL,
      last_connected_at DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS saas_bot_messages_log (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      customer_jid VARCHAR(120) NOT NULL,
      direction ENUM('in','out') NOT NULL,
      message_type VARCHAR(20) DEFAULT 'text',
      body TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_tenant_created (tenant_id, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS saas_bot_audios (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      title VARCHAR(150) NOT NULL,
      trigger_description TEXT NOT NULL,
      file_path VARCHAR(500) NOT NULL,
      original_filename VARCHAR(255) NULL,
      duration_sec INT DEFAULT 5,
      is_active TINYINT(1) DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_tenant_audio (tenant_id, is_active)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS saas_bot_invite_codes (
      id INT AUTO_INCREMENT PRIMARY KEY,
      code VARCHAR(60) UNIQUE NOT NULL,
      plan_name VARCHAR(80) DEFAULT 'Plan Básico 30K',
      amount_paid DECIMAL(12,2) DEFAULT 30000,
      monthly_message_limit INT DEFAULT 500,
      duration_days INT DEFAULT 30,
      client_hint VARCHAR(150) NULL,
      used_by_tenant_id INT NULL,
      used_at DATETIME NULL,
      cash_flow_entry_id INT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_code_used (code, used_by_tenant_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  const [cols] = await pool.query('SHOW COLUMNS FROM saas_bot_tenants');
  const colNames = new Set(cols.map(c => c.Field));
  if (!colNames.has('amount_paid')) {
    await pool.query('ALTER TABLE saas_bot_tenants ADD COLUMN amount_paid DECIMAL(12,2) DEFAULT 0 AFTER monthly_message_limit');
  }
  if (!colNames.has('expires_at')) {
    await pool.query('ALTER TABLE saas_bot_tenants ADD COLUMN expires_at DATETIME NULL AFTER amount_paid');
  }
  if (!colNames.has('human_pause_minutes')) {
    await pool.query('ALTER TABLE saas_bot_tenants ADD COLUMN human_pause_minutes INT DEFAULT 30 AFTER is_bot_active');
  }
  if (!colNames.has('allowed_phones')) {
    await pool.query('ALTER TABLE saas_bot_tenants ADD COLUMN allowed_phones TEXT NULL AFTER human_pause_minutes').catch(() => { });
  }
  if (!colNames.has('dashboard_prefs')) {
    await pool.query('ALTER TABLE saas_bot_tenants ADD COLUMN dashboard_prefs LONGTEXT NULL');
  }
  if (!colNames.has('enabled_modules')) {
    await pool.query('ALTER TABLE saas_bot_tenants ADD COLUMN enabled_modules LONGTEXT NULL');
  }
  if (!colNames.has('store_slug')) {
    await pool.query('ALTER TABLE saas_bot_tenants ADD COLUMN store_slug VARCHAR(120) NULL AFTER enabled_modules').catch(() => { });
  }

  const [audioCols] = await pool.query('SHOW COLUMNS FROM saas_bot_audios');
  const audioColNames = new Set(audioCols.map(c => c.Field));
  if (!audioColNames.has('image_path')) {
    await pool.query('ALTER TABLE saas_bot_audios ADD COLUMN image_path VARCHAR(500) NULL AFTER original_filename');
  }
  if (!audioColNames.has('image_filename')) {
    await pool.query('ALTER TABLE saas_bot_audios ADD COLUMN image_filename VARCHAR(255) NULL AFTER image_path');
  }
  if (!audioColNames.has('followup_text')) {
    await pool.query('ALTER TABLE saas_bot_audios ADD COLUMN followup_text TEXT NULL AFTER image_filename');
  }

  const [logCols] = await pool.query('SHOW COLUMNS FROM saas_bot_messages_log');
  const logColNames = new Set(logCols.map(c => c.Field));
  if (!logColNames.has('decision_meta')) {
    await pool.query('ALTER TABLE saas_bot_messages_log ADD COLUMN decision_meta TEXT NULL AFTER body');
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS saas_bot_improvements (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      message_log_id INT NULL,
      customer_jid VARCHAR(120) NULL,
      incoming_text TEXT NULL,
      bot_reply TEXT NULL,
      client_question TEXT NOT NULL,
      explanation_plain TEXT NULL,
      scope ENUM('tenant_config','core_engine') DEFAULT 'tenant_config',
      practical_proposal TEXT NULL,
      proposed_prompt_addition TEXT NULL,
      proposed_audio_id INT NULL,
      proposed_audio_trigger TEXT NULL,
      technical_summary TEXT NULL,
      agy_conversation_id VARCHAR(120) NULL,
      status ENUM('proposed','accepted','applied','reverted','escalated_core','queued_restart','dismissed') DEFAULT 'proposed',
      previous_snapshot MEDIUMTEXT NULL,
      applied_at DATETIME NULL,
      reverted_at DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_imp_tenant (tenant_id, status, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(
    "ALTER TABLE saas_bot_improvements MODIFY COLUMN status ENUM('proposed','accepted','applied','reverted','escalated_core','queued_restart','dismissed') DEFAULT 'proposed'"
  ).catch(() => { });

  // Migraciones seguras para Bolsa de Automejoras y Cotizaciones CLI
  await pool.query('ALTER TABLE saas_bot_tenants ADD COLUMN improvement_credits_cop DECIMAL(12,2) NOT NULL DEFAULT 0').catch(() => { });
  await pool.query('ALTER TABLE saas_bot_improvements ADD COLUMN quoted_price_cop DECIMAL(12,2) NOT NULL DEFAULT 0').catch(() => { });
  await pool.query('ALTER TABLE saas_bot_improvements ADD COLUMN quote_tier VARCHAR(16) NULL').catch(() => { });
  await pool.query('ALTER TABLE saas_bot_improvements ADD COLUMN quote_reason VARCHAR(255) NULL').catch(() => { });
  await pool.query("ALTER TABLE saas_bot_improvements ADD COLUMN billing_status ENUM('free','quoted','paid','refunded') NOT NULL DEFAULT 'free'").catch(() => { });
  await pool.query('ALTER TABLE saas_bot_improvements ADD COLUMN paid_at DATETIME NULL').catch(() => { });
  await pool.query('ALTER TABLE saas_bot_improvements ADD COLUMN quote_visible_at DATETIME NULL').catch(() => { });
  await pool.query('ALTER TABLE saas_bot_improvements ADD COLUMN estimated_delivery_at DATETIME NULL').catch(() => { });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS saas_bot_credit_ledger (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      type ENUM('recharge','deduction','refund','bonus','direct_payment') NOT NULL,
      amount_cop DECIMAL(12,2) NOT NULL,
      balance_after DECIMAL(12,2) NOT NULL,
      improvement_id INT NULL,
      description VARCHAR(255) NOT NULL,
      created_by VARCHAR(120) DEFAULT 'admin',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_scl_tenant (tenant_id, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await pool.query("ALTER TABLE saas_bot_credit_ledger MODIFY COLUMN type ENUM('recharge','deduction','refund','bonus','direct_payment') NOT NULL").catch(() => { });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS saas_bot_data_sources (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      name VARCHAR(140) NOT NULL,
      source_type ENUM('google_sheets','uploaded_table','retailer_store') DEFAULT 'google_sheets',
      sheet_url VARCHAR(600) NULL,
      headers_json LONGTEXT NULL,
      rows_json LONGTEXT NULL,
      row_count INT DEFAULT 0,
      last_synced_at DATETIME NULL,
      is_active TINYINT(1) DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_ds_tenant (tenant_id, is_active)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(
    "ALTER TABLE saas_bot_data_sources MODIFY COLUMN source_type ENUM('google_sheets','uploaded_table','retailer_store') DEFAULT 'google_sheets'"
  ).catch(() => { });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS saas_bot_bug_tickets (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      title VARCHAR(180) NOT NULL,
      category VARCHAR(40) NOT NULL DEFAULT 'bug',
      description TEXT NOT NULL,
      steps_to_reproduce TEXT NULL,
      status ENUM('reported','in_review','in_progress','resolved','closed') NOT NULL DEFAULT 'reported',
      admin_notes TEXT NULL,
      internal_diagnosis TEXT NULL,
      whatsapp_notified TINYINT(1) NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      resolved_at DATETIME NULL,
      INDEX idx_tenant_status (tenant_id, status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(
    'ALTER TABLE saas_bot_bug_tickets ADD COLUMN internal_diagnosis TEXT NULL AFTER admin_notes'
  ).catch(() => { });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS saas_bot_chat_pauses (
      tenant_id INT NOT NULL,
      customer_jid VARCHAR(120) NOT NULL,
      paused_until BIGINT NULL,
      is_indefinite TINYINT(1) NOT NULL DEFAULT 0,
      reason VARCHAR(40) NOT NULL DEFAULT 'manual',
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (tenant_id, customer_jid)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS saas_bot_bug_ticket_comments (
      id INT AUTO_INCREMENT PRIMARY KEY,
      ticket_id INT NOT NULL,
      tenant_id INT NOT NULL,
      author_role ENUM('tenant','admin') NOT NULL DEFAULT 'tenant',
      author_name VARCHAR(120) NOT NULL,
      comment TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ticket_created (ticket_id, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS saas_bot_ai_usage_log (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      source VARCHAR(30) NOT NULL DEFAULT 'whatsapp',
      provider VARCHAR(20) NOT NULL DEFAULT 'deepseek',
      model VARCHAR(60) NOT NULL DEFAULT 'deepseek-chat',
      prompt_tokens INT NOT NULL DEFAULT 0,
      cached_tokens INT NOT NULL DEFAULT 0,
      completion_tokens INT NOT NULL DEFAULT 0,
      total_tokens INT NOT NULL DEFAULT 0,
      cost_usd DECIMAL(12, 6) NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ai_usage_tenant_date (tenant_id, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  saasTablesReady = true;
  await hydrateChatPausesFromDb().catch(() => { });
}

function getCurrentMonthKey() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

async function getTenantById(tenantId) {
  await ensureSaasBotTables();
  const [rows] = await pool.query('SELECT * FROM saas_bot_tenants WHERE id = ? LIMIT 1', [tenantId]);
  if (rows.length === 0) return null;
  // La cuota de mensajes dura todo el ciclo de facturación (created_at -> expires_at) y solo se reinicia al renovar el mes.
  return rows[0];
}

function parseDashboardPrefs(raw) {
  let obj = {};
  if (raw && typeof raw === 'object') {
    obj = { ...raw };
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed;
      }
    } catch { }
  }
  const favs = Array.isArray(obj.favoriteAudioIds)
    ? Array.from(new Set(obj.favoriteAudioIds.map(n => Number(n)).filter(n => Number.isInteger(n) && n > 0)))
    : [];
  return {
    ...obj,
    favoriteAudioIds: favs
  };
}

async function updateTenantDashboardPrefs(tenantId, patch = {}) {
  await ensureSaasBotTables();
  const [[row]] = await pool.query('SELECT dashboard_prefs FROM saas_bot_tenants WHERE id = ? LIMIT 1', [Number(tenantId)]);
  if (!row) throw new Error('Cuenta no encontrada.');
  const current = parseDashboardPrefs(row.dashboard_prefs);
  const safePatch = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const merged = parseDashboardPrefs({ ...current, ...safePatch });
  await pool.query('UPDATE saas_bot_tenants SET dashboard_prefs = ? WHERE id = ?', [
    JSON.stringify(merged),
    Number(tenantId)
  ]);
  return merged;
}

function parseEnabledModules(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch { }
  }
  return Array.from(new Set(list.map(x => String(x || '').trim().toLowerCase()).filter(Boolean)));
}

async function setTenantEnabledModules(tenantId, modulesArray = []) {
  await ensureSaasBotTables();
  const normalized = parseEnabledModules(modulesArray);
  await pool.query('UPDATE saas_bot_tenants SET enabled_modules = ? WHERE id = ?', [
    JSON.stringify(normalized),
    Number(tenantId)
  ]);
  return normalized;
}

function toGoogleSheetsCsvUrl(rawUrl) {
  const input = String(rawUrl || '').trim();
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error('Ingresa una URL válida de Google Sheets o CSV.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('La URL debe empezar por http:// o https://');
  }

  if (parsed.hostname.includes('docs.google.com') && parsed.pathname.includes('/spreadsheets/d/')) {
    if (parsed.pathname.includes('/export') && parsed.searchParams.get('format') === 'csv') {
      return parsed.toString();
    }
    if (parsed.pathname.includes('/pub') && parsed.searchParams.get('output') === 'csv') {
      return parsed.toString();
    }
    const match = parsed.pathname.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
    if (!match) throw new Error('No se encontró el ID del documento de Google Sheets.');
    const sheetId = match[1];
    let gid = parsed.searchParams.get('gid') || '';
    if (!gid && parsed.hash && parsed.hash.includes('gid=')) {
      const hMatch = parsed.hash.match(/gid=(\d+)/);
      if (hMatch) gid = hMatch[1];
    }
    return `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv${gid ? `&gid=${gid}` : ''}`;
  }

  return parsed.toString();
}

function parseCsvTable(csvText) {
  const text = String(csvText || '').replace(/^\uFEFF/, '');
  const firstLine = (text.split(/\r?\n/)[0] || '');
  const delimiter = !firstLine.includes(',') && firstLine.includes(';') ? ';' : ',';

  const matrix = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some(c => c !== '')) matrix.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some(c => c !== '')) matrix.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some(c => c !== '')) matrix.push(row);

  if (matrix.length === 0) return { headers: [], rows: [] };

  const headers = matrix[0].map((h, idx) => h || `Columna_${idx + 1}`);
  const rows = [];
  for (let r = 1; r < matrix.length && rows.length < 1500; r++) {
    const rawRow = matrix[r];
    if (!rawRow.some(c => c !== '')) continue;
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = rawRow[idx] !== undefined ? String(rawRow[idx]).trim() : '';
    });
    rows.push(obj);
  }
  return { headers, rows };
}

function formatDataSourceSummary(row) {
  let headers = [];
  let rows = [];
  try { headers = JSON.parse(row.headers_json || '[]'); } catch { }
  try { rows = JSON.parse(row.rows_json || '[]'); } catch { }
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    name: row.name,
    source_type: row.source_type,
    sheet_url: row.sheet_url,
    headers: Array.isArray(headers) ? headers : [],
    previewRows: Array.isArray(rows) ? rows.slice(0, 15) : [],
    row_count: Number(row.row_count || rows.length || 0),
    last_synced_at: row.last_synced_at,
    is_active: Boolean(row.is_active)
  };
}

async function listTenantDataSources(tenantId) {
  await ensureSaasBotTables();
  const [rows] = await pool.query(
    'SELECT * FROM saas_bot_data_sources WHERE tenant_id = ? AND is_active = 1 ORDER BY id DESC',
    [Number(tenantId)]
  );
  return rows.map(formatDataSourceSummary);
}

async function syncGoogleSheetSource(tenantId, { id = null, name = '', sheetUrl = '' } = {}) {
  await ensureSaasBotTables();
  let targetId = id ? Number(id) : null;
  let finalName = String(name || '').trim();
  let finalUrl = String(sheetUrl || '').trim();

  if (targetId) {
    const [[existing]] = await pool.query(
      'SELECT * FROM saas_bot_data_sources WHERE id = ? AND tenant_id = ? LIMIT 1',
      [targetId, Number(tenantId)]
    );
    if (!existing) throw new Error('Fuente de datos no encontrada.');
    if (!finalName) finalName = existing.name;
    if (!finalUrl) finalUrl = existing.sheet_url || '';
  }

  if (!finalUrl) throw new Error('Ingresa el enlace de tu Google Sheets.');
  const csvUrl = toGoogleSheetsCsvUrl(finalUrl);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  let csvText = '';
  try {
    const res = await fetch(csvUrl, { redirect: 'follow', signal: controller.signal });
    if (!res.ok) {
      throw new Error(`Google Sheets respondió HTTP ${res.status}. Verifica que sea pública en lectura.`);
    }
    csvText = await res.text();
  } finally {
    clearTimeout(timer);
  }

  const lowerHead = csvText.slice(0, 400).toLowerCase();
  if (lowerHead.includes('<!doctype html') || lowerHead.includes('<html') || lowerHead.includes('servicelogin')) {
    throw new Error("Asegúrate de que tu hoja esté compartida como 'Cualquier persona con el enlace (Lector)' o 'Publicada en la web'.");
  }

  const { headers, rows } = parseCsvTable(csvText);
  if (headers.length === 0) {
    throw new Error('La hoja está vacía o no tiene encabezados válidos.');
  }

  const safeName = finalName || 'Hoja Google Sheets';
  if (targetId) {
    await pool.query(
      'UPDATE saas_bot_data_sources SET name = ?, sheet_url = ?, headers_json = ?, rows_json = ?, row_count = ?, last_synced_at = NOW() WHERE id = ? AND tenant_id = ?',
      [safeName, finalUrl, JSON.stringify(headers), JSON.stringify(rows), rows.length, targetId, Number(tenantId)]
    );
  } else {
    const [ins] = await pool.query(
      `INSERT INTO saas_bot_data_sources
       (tenant_id, name, source_type, sheet_url, headers_json, rows_json, row_count, last_synced_at, is_active)
       VALUES (?, ?, 'google_sheets', ?, ?, ?, ?, NOW(), 1)`,
      [Number(tenantId), safeName, finalUrl, JSON.stringify(headers), JSON.stringify(rows), rows.length]
    );
    targetId = ins.insertId;
  }

  const [[saved]] = await pool.query('SELECT * FROM saas_bot_data_sources WHERE id = ? LIMIT 1', [targetId]);
  return formatDataSourceSummary(saved);
}

async function importUploadedTableSource(tenantId, { name = '', headers = [], rows = [] } = {}) {
  await ensureSaasBotTables();
  const safeName = String(name || '').trim() || 'Tabla Excel / CSV';
  if (!Array.isArray(headers) || headers.length === 0 || !Array.isArray(rows) || rows.length === 0) {
    throw new Error('La tabla no contiene encabezados o filas válidas.');
  }
  const cleanHeaders = headers.map((h, idx) => String(h || '').trim() || `Columna_${idx + 1}`).slice(0, 40);
  const cleanRows = [];
  for (const r of rows) {
    if (cleanRows.length >= 1500) break;
    if (!r || typeof r !== 'object') continue;
    const obj = {};
    let hasVal = false;
    for (const h of cleanHeaders) {
      const v = r[h] !== undefined && r[h] !== null ? String(r[h]).trim() : '';
      if (v) hasVal = true;
      obj[h] = v;
    }
    if (hasVal) cleanRows.push(obj);
  }
  if (cleanRows.length === 0) {
    throw new Error('No se encontraron filas con contenido válido en el archivo.');
  }

  const [ins] = await pool.query(
    `INSERT INTO saas_bot_data_sources
     (tenant_id, name, source_type, sheet_url, headers_json, rows_json, row_count, last_synced_at, is_active)
     VALUES (?, ?, 'uploaded_table', NULL, ?, ?, ?, NOW(), 1)`,
    [Number(tenantId), safeName, JSON.stringify(cleanHeaders), JSON.stringify(cleanRows), cleanRows.length]
  );
  const [[saved]] = await pool.query('SELECT * FROM saas_bot_data_sources WHERE id = ? LIMIT 1', [ins.insertId]);
  return formatDataSourceSummary(saved);
}

async function deleteTenantDataSource(tenantId, sourceId) {
  await ensureSaasBotTables();
  const [res] = await pool.query('DELETE FROM saas_bot_data_sources WHERE id = ? AND tenant_id = ?', [
    Number(sourceId),
    Number(tenantId)
  ]);
  if (!res.affectedRows) throw new Error('Fuente de datos no encontrada.');
  return { deleted: true };
}

function parseStoreProductsArray(rawProducts) {
  let list = [];
  if (Array.isArray(rawProducts)) {
    list = rawProducts;
  } else if (typeof rawProducts === 'string' && rawProducts.trim()) {
    try {
      const parsed = JSON.parse(rawProducts);
      if (Array.isArray(parsed)) list = parsed;
    } catch { }
  }
  return list.filter(p => p && String(p.name || '').trim() !== '');
}

async function syncRetailerStoreToTenant(tenantId, storeRow) {
  await ensureSaasBotTables();
  if (!storeRow || !storeRow.slug) throw new Error('Tienda inválida para sincronizar.');
  const id = Number(tenantId);
  const products = parseStoreProductsArray(storeRow.products_json ?? storeRow.products);
  const headers = ['Producto', 'Categoría', 'Precio COP', 'Descripción'];
  const rows = products.map((p) => ({
    Producto: String(p.name || '').trim(),
    'Categoría': String(p.category || 'General').trim(),
    'Precio COP': `$${Number(p.price || 0).toLocaleString('es-CO')}`,
    'Descripción': String(p.description || '').trim()
  }));

  const storeUrl = `https://sheerit.co/tienda/${storeRow.slug}`;
  const dsName = `Catálogo Tienda: ${String(storeRow.store_name || storeRow.slug).trim()}`.slice(0, 140);

  const [existingDs] = await pool.query(
    "SELECT id FROM saas_bot_data_sources WHERE tenant_id = ? AND source_type = 'retailer_store' ORDER BY id DESC LIMIT 1",
    [id]
  );

  if (existingDs.length > 0) {
    await pool.query(
      `UPDATE saas_bot_data_sources
       SET name = ?, sheet_url = ?, headers_json = ?, rows_json = ?, row_count = ?, last_synced_at = NOW(), is_active = 1
       WHERE id = ?`,
      [dsName, storeUrl, JSON.stringify(headers), JSON.stringify(rows), rows.length, existingDs[0].id]
    );
  } else {
    await pool.query(
      `INSERT INTO saas_bot_data_sources
       (tenant_id, name, source_type, sheet_url, headers_json, rows_json, row_count, last_synced_at, is_active)
       VALUES (?, ?, 'retailer_store', ?, ?, ?, ?, NOW(), 1)`,
      [id, dsName, storeUrl, JSON.stringify(headers), JSON.stringify(rows), rows.length]
    );
  }

  const [[tenantRow]] = await pool.query('SELECT knowledge_base FROM saas_bot_tenants WHERE id = ? LIMIT 1', [id]);
  if (tenantRow) {
    const existingKb = String(tenantRow.knowledge_base || '')
      .replace(/\[TIENDA WEB CONECTADA\][\s\S]*?\[\/TIENDA WEB CONECTADA\]\s*/g, '')
      .trim();

    const productSummaryLines = products.slice(0, 40).map((p) => {
      const cat = p.category ? ` (${p.category})` : '';
      const desc = p.description ? ` — ${String(p.description).trim()}` : '';
      return `- ${String(p.name || '').trim()}${cat}: $${Number(p.price || 0).toLocaleString('es-CO')} COP${desc}`;
    });

    const storeBlock = [
      '[TIENDA WEB CONECTADA]',
      `Tienda: ${storeRow.store_name || storeRow.slug}${storeRow.city ? ` | Ciudad: ${storeRow.city}` : ''}`,
      `Catálogo y compras online: ${storeUrl}`,
      productSummaryLines.length > 0
        ? `Productos actuales:\n${productSummaryLines.join('\n')}`
        : 'Productos actuales: revisa el catálogo en el enlace de la tienda.',
      '[/TIENDA WEB CONECTADA]'
    ].join('\n');

    const nextKb = existingKb ? `${existingKb}\n\n${storeBlock}` : storeBlock;
    await pool.query('UPDATE saas_bot_tenants SET knowledge_base = ? WHERE id = ?', [nextKb, id]);
  }

  const tenantPrefix = `${id}:`;
  for (const key of chatHistories.keys()) {
    if (String(key).startsWith(tenantPrefix)) {
      chatHistories.delete(key);
    }
  }

  return { syncedProductsCount: rows.length };
}

async function getLinkedStoreForTenant(tenantId) {
  await ensureSaasBotTables();
  const [[tenantRow]] = await pool.query('SELECT store_slug FROM saas_bot_tenants WHERE id = ? LIMIT 1', [Number(tenantId)]);
  const slug = tenantRow?.store_slug ? String(tenantRow.store_slug).trim() : '';
  if (!slug) return null;

  const [rows] = await pool.query(
    'SELECT slug, store_name, business_type, owner_phone, city, products_json, status, updated_at FROM retailer_stores WHERE slug = ? LIMIT 1',
    [slug]
  ).catch(() => [[]]);
  if (!rows || rows.length === 0) return null;

  const s = rows[0];
  const products = parseStoreProductsArray(s.products_json);
  return {
    slug: s.slug,
    storeName: s.store_name,
    businessType: s.business_type,
    ownerPhone: s.owner_phone,
    city: s.city,
    url: `https://sheerit.co/tienda/${s.slug}`,
    productsCount: products.length,
    status: s.status,
    updatedAt: s.updated_at
  };
}

async function linkRetailerStoreToTenant(tenantId, rawSlug) {
  await ensureSaasBotTables();
  const id = Number(tenantId);
  const cleanSlug = String(rawSlug || '')
    .toLowerCase()
    .trim()
    .replace(/^https?:\/\/[^/]+\/tienda\//i, '')
    .replace(/^\/?tienda\//i, '')
    .replace(/[^a-z0-9-]/g, '');

  if (!cleanSlug) {
    throw new Error('Ingresa el identificador (slug) o enlace de tu tienda, ej: cafe-de-la-sierra.');
  }

  const [rows] = await pool.query('SELECT * FROM retailer_stores WHERE slug = ? LIMIT 1', [cleanSlug]);
  if (!rows || rows.length === 0) {
    throw new Error('No encontramos ninguna tienda con ese identificador (slug). Verifica el enlace de tu tienda.');
  }

  const storeRow = rows[0];
  await pool.query('UPDATE saas_bot_tenants SET store_slug = ? WHERE id = ?', [storeRow.slug, id]);
  const { syncedProductsCount } = await syncRetailerStoreToTenant(id, storeRow);
  const linkedStore = await getLinkedStoreForTenant(id);
  return { linkedStore, syncedProductsCount };
}

async function unlinkRetailerStoreFromTenant(tenantId) {
  await ensureSaasBotTables();
  const id = Number(tenantId);
  await pool.query('UPDATE saas_bot_tenants SET store_slug = NULL WHERE id = ?', [id]);
  await pool.query("UPDATE saas_bot_data_sources SET is_active = 0 WHERE tenant_id = ? AND source_type = 'retailer_store'", [id]);
  return { unlinked: true };
}

const normDataText = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

async function buildLiveDataContextForMessage(tenant, incomingText) {
  if (!tenant) return '';
  const hasCrmSheets = parseEnabledModules(tenant.enabled_modules).includes('crm_sheets');
  const [sources] = hasCrmSheets
    ? await pool.query(
      'SELECT * FROM saas_bot_data_sources WHERE tenant_id = ? AND is_active = 1 ORDER BY id DESC',
      [Number(tenant.id)]
    )
    : await pool.query(
      "SELECT * FROM saas_bot_data_sources WHERE tenant_id = ? AND is_active = 1 AND source_type = 'retailer_store' ORDER BY id DESC",
      [Number(tenant.id)]
    );
  if (!sources || sources.length === 0) return '';

  const fiveMinAgo = Date.now() - 5 * 60 * 1000;
  for (let i = 0; i < sources.length; i++) {
    const src = sources[i];
    if (src.source_type === 'google_sheets' && src.sheet_url) {
      const syncedMs = src.last_synced_at ? new Date(src.last_synced_at).getTime() : 0;
      if (!syncedMs || syncedMs < fiveMinAgo) {
        try {
          await syncGoogleSheetSource(tenant.id, { id: src.id });
          const [[refreshed]] = await pool.query('SELECT * FROM saas_bot_data_sources WHERE id = ? LIMIT 1', [src.id]);
          if (refreshed) sources[i] = refreshed;
        } catch { }
      }
    }
  }

  const tokens = Array.from(
    new Set(
      normDataText(incomingText)
        .split(/[^a-z0-9]+/)
        .filter(t => t.length >= 3)
    )
  );

  const scoredRows = [];
  const fallbackRows = [];

  for (const src of sources) {
    let rows = [];
    try { rows = JSON.parse(src.rows_json || '[]'); } catch { }
    if (!Array.isArray(rows) || rows.length === 0) continue;

    for (let idx = 0; idx < rows.length; idx++) {
      const r = rows[idx];
      if (fallbackRows.length < 5) fallbackRows.push({ sourceName: src.name, row: r });
      if (tokens.length === 0) continue;

      const rowVals = Object.values(r).map(normDataText);
      const joined = rowVals.join(' ');
      let score = 0;
      for (const tok of tokens) {
        if (rowVals.some(v => v === tok || v.split(/\s+/).includes(tok))) {
          score += 3;
        } else if (joined.includes(tok)) {
          score += 1;
        }
      }
      if (score > 0) {
        scoredRows.push({ score, sourceName: src.name, row: r });
      }
    }
  }

  scoredRows.sort((a, b) => b.score - a.score);
  const picked = scoredRows.length > 0 ? scoredRows.slice(0, 8) : fallbackRows.slice(0, 5);
  if (picked.length === 0) return '';

  const lines = picked.map((item, i) => {
    const kv = Object.entries(item.row)
      .filter(([, v]) => String(v || '').trim() !== '')
      .map(([k, v]) => `${k}: ${v}`)
      .join(' | ');
    return `${i + 1}. [${item.sourceName}] ${kv}`;
  });

  return `DATOS EN VIVO DE TU HOJA / TABLA CONECTADA (ÚSALOS COMO FUENTE VERIFICADA DE VERDAD):\n${lines.join('\n')}`;
}

function sanitizeTenant(tenant) {
  if (!tenant) return null;
  const { password_hash, elevenlabs_api_key, dashboard_prefs, enabled_modules, ...rest } = tenant;
  return {
    ...rest,
    improvement_credits_cop: Math.round(Number(tenant.improvement_credits_cop || 0)),
    dashboard_prefs: parseDashboardPrefs(dashboard_prefs),
    enabled_modules: parseEnabledModules(enabled_modules),
    billingBreakdown: getTenantBillingBreakdown(tenant),
    has_elevenlabs_key: Boolean(elevenlabs_api_key && String(elevenlabs_api_key).trim()),
    elevenlabs_api_key_masked: elevenlabs_api_key
      ? `${String(elevenlabs_api_key).slice(0, 6)}...${String(elevenlabs_api_key).slice(-4)}`
      : ''
  };
}

function getGeminiKeys() {
  return Array.from(new Set(
    Object.entries(process.env)
      .filter(([key, val]) => (key.startsWith('GEMINI_API_KEY') || key.startsWith('GOOGLE_API_KEY')) && val && val.trim().length > 10)
      .map(([, val]) => val.trim())
  ));
}

const DEEPSEEK_PRICE_INPUT_MISS_PER_M = 0.27;
const DEEPSEEK_PRICE_INPUT_HIT_PER_M = 0.07;
const DEEPSEEK_PRICE_OUTPUT_PER_M = 1.10;
const DEFAULT_USD_TO_COP = 3475;

function computeAiCostUsd(provider, promptTokens, cachedTokens, completionTokens) {
  const p = Math.max(0, Number(promptTokens) || 0);
  const hit = Math.min(p, Math.max(0, Number(cachedTokens) || 0));
  const miss = Math.max(0, p - hit);
  const comp = Math.max(0, Number(completionTokens) || 0);
  if (provider === 'deepseek') {
    return (
      (miss * DEEPSEEK_PRICE_INPUT_MISS_PER_M +
        hit * DEEPSEEK_PRICE_INPUT_HIT_PER_M +
        comp * DEEPSEEK_PRICE_OUTPUT_PER_M) / 1_000_000
    );
  }
  // Gemini Flash estimado conservador
  return ((p * 0.10) + (comp * 0.40)) / 1_000_000;
}

function recordTenantAiUsage({ tenantId, source = 'whatsapp', provider = 'deepseek', model = 'deepseek-chat', promptTokens = 0, cachedTokens = 0, completionTokens = 0 }) {
  const tid = Number(tenantId);
  if (!tid) return;
  const p = Math.max(0, Number(promptTokens) || 0);
  const hit = Math.min(p, Math.max(0, Number(cachedTokens) || 0));
  const comp = Math.max(0, Number(completionTokens) || 0);
  const total = p + comp;
  const costUsd = Number(computeAiCostUsd(provider, p, hit, comp).toFixed(6));
  pool.query(
    `INSERT INTO saas_bot_ai_usage_log
     (tenant_id, source, provider, model, prompt_tokens, cached_tokens, completion_tokens, total_tokens, cost_usd)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [tid, String(source || 'whatsapp').slice(0, 30), provider, String(model || '').slice(0, 60), p, hit, comp, total, costUsd]
  ).catch((err) => {
    console.warn(`[SaaS Bot #${tid}] Error registrando consumo IA:`, err.message);
  });
}

async function getTenantsAiUsageSummary() {
  await ensureSaasBotTables();
  const [rows] = await pool.query(`
    SELECT
      tenant_id,
      COUNT(*) AS total_calls,
      SUM(CASE WHEN source = 'whatsapp' THEN 1 ELSE 0 END) AS whatsapp_calls,
      SUM(CASE WHEN source = 'simulator' THEN 1 ELSE 0 END) AS simulator_calls,
      SUM(prompt_tokens) AS prompt_tokens,
      SUM(cached_tokens) AS cached_tokens,
      SUM(completion_tokens) AS completion_tokens,
      SUM(total_tokens) AS total_tokens,
      SUM(cost_usd) AS cost_usd
    FROM saas_bot_ai_usage_log
    GROUP BY tenant_id
  `);
  const map = new Map();
  for (const r of rows) {
    const costUsd = Number(r.cost_usd || 0);
    map.set(Number(r.tenant_id), {
      total_calls: Number(r.total_calls || 0),
      whatsapp_calls: Number(r.whatsapp_calls || 0),
      simulator_calls: Number(r.simulator_calls || 0),
      prompt_tokens: Number(r.prompt_tokens || 0),
      cached_tokens: Number(r.cached_tokens || 0),
      completion_tokens: Number(r.completion_tokens || 0),
      total_tokens: Number(r.total_tokens || 0),
      cost_usd: Number(costUsd.toFixed(6)),
      cost_cop: Math.round(costUsd * DEFAULT_USD_TO_COP)
    });
  }
  return map;
}

async function callLlmCompletion(messages, { temperature = 0.5, maxTokens = 700, jsonMode = false, tenantId = null, source = 'whatsapp' } = {}) {
  const deepseekKey = (process.env.DEEPSEEK_API_KEY || '').trim();
  if (deepseekKey) {
    try {
      const res = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${deepseekKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages,
          temperature,
          max_tokens: maxTokens,
          ...(jsonMode ? { response_format: { type: 'json_object' } } : {})
        }),
        signal: AbortSignal.timeout(25000)
      });
      if (res.ok) {
        const data = await res.json();
        if (tenantId && data?.usage) {
          recordTenantAiUsage({
            tenantId,
            source,
            provider: 'deepseek',
            model: data.model || 'deepseek-chat',
            promptTokens: data.usage.prompt_tokens || 0,
            cachedTokens: data.usage.prompt_cache_hit_tokens || data.usage.prompt_tokens_details?.cached_tokens || 0,
            completionTokens: data.usage.completion_tokens || 0
          });
        }
        const text = data?.choices?.[0]?.message?.content;
        if (text && text.trim()) return text.trim();
      } else {
        console.warn('[SaaS Bot LLM] DeepSeek HTTP', res.status);
      }
    } catch (err) {
      console.warn('[SaaS Bot LLM] DeepSeek fallo:', err.message);
    }
  }

  const geminiKeys = getGeminiKeys();
  const sysText = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const contents = messages
    .filter(m => m.role !== 'system')
    .map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }]
    }));

  for (const key of geminiKeys) {
    for (const model of ['gemini-flash-lite-latest', 'gemini-3.8-flash']) {
      try {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(sysText ? { systemInstruction: { parts: [{ text: sysText }] } } : {}),
            contents,
            generationConfig: {
              temperature,
              maxOutputTokens: maxTokens,
              ...(jsonMode ? { responseMimeType: 'application/json' } : {})
            }
          }),
          signal: AbortSignal.timeout(25000)
        });
        if (res.ok) {
          const data = await res.json();
          if (tenantId && data?.usageMetadata) {
            recordTenantAiUsage({
              tenantId,
              source,
              provider: 'gemini',
              model,
              promptTokens: data.usageMetadata.promptTokenCount || 0,
              cachedTokens: data.usageMetadata.cachedContentTokenCount || 0,
              completionTokens: data.usageMetadata.candidatesTokenCount || 0
            });
          }
          const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (text && text.trim()) return text.trim();
        } else {
          const errPreview = await res.text().catch(() => '');
          console.warn(`[SaaS Bot LLM] Gemini (${model}) HTTP ${res.status}: ${String(errPreview).slice(0, 180)}`);
        }
      } catch (err) {
        console.warn(`[SaaS Bot LLM] Gemini (${model}) fallo:`, err.message);
      }
    }
  }

  throw new Error('No hay proveedor de IA disponible para responder en este momento.');
}

/**
 * Genera automáticamente system_prompt y knowledge_base a partir de la descripción del negocio del cliente.
 */
async function generateSaasBotConfig({ businessName, businessDescription, productsOrServices = '', tone = 'amigable' }) {
  const prompt = `Eres un arquitecto experto en bots de atención al cliente y ventas por WhatsApp en Latinoamérica.
Con base en los datos del negocio, genera un JSON válido con exactamente dos claves string: "system_prompt" y "knowledge_base".

Datos del negocio:
- Nombre del negocio: ${businessName || 'Mi Negocio'}
- Tono deseado: ${tone || 'amigable'}
- Descripción del negocio: ${businessDescription || ''}
- Productos, servicios, precios u horarios: ${productsOrServices || 'No especificados aún'}

Reglas para "system_prompt":
- Escríbelo en segunda persona para guiar al asistente ("Eres el asistente virtual oficial de...").
- Mantén respuestas cortas, claras y naturales para WhatsApp (máximo 2-3 párrafos).
- Indica nunca inventar precios ni políticas que no estén en la base de conocimiento; si falta un dato, pedir amablemente un momento para confirmar con el equipo.

Reglas para "knowledge_base":
- Organízala con viñetas claras: Qué ofrece, Precios/Planes (si fueron provistos), Medios de pago/Entrega, Preguntas Frecuentes (FAQ) sugeridas para este tipo de negocio y Políticas de atención.

Responde ÚNICAMENTE con el objeto JSON.`;

  const raw = await callLlmCompletion(
    [{ role: 'user', content: prompt }],
    { temperature: 0.4, maxTokens: 1200, jsonMode: true }
  );

  const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  const parsed = JSON.parse(cleaned);
  return {
    system_prompt: String(parsed.system_prompt || '').trim(),
    knowledge_base: String(parsed.knowledge_base || '').trim()
  };
}

/**
 * Decididor IA: evalúa si debe responder con 1 o más audios pregrabados (unidos en una sola nota de voz),
 * con texto, o con audio + dato puntual en texto.
 */
function getColombiaDateTimeContext() {
  try {
    const now = new Date();
    const fmtFull = new Intl.DateTimeFormat('es-CO', {
      timeZone: 'America/Bogota',
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    });
    const fmtDay = new Intl.DateTimeFormat('es-CO', {
      timeZone: 'America/Bogota',
      weekday: 'long',
      day: 'numeric',
      month: 'long'
    });
    const tomorrow = new Date(now.getTime() + 86400000);
    const dayAfter = new Date(now.getTime() + 2 * 86400000);
    return (
      `FECHA Y HORA ACTUAL EN COLOMBIA (America/Bogota): ${fmtFull.format(now)}.\n` +
      `REFERENCIA DE CALENDARIO RELATIVO:\n` +
      `- HOY = ${fmtDay.format(now)}\n` +
      `- MAÑANA = ${fmtDay.format(tomorrow)}\n` +
      `- PASADO MAÑANA = ${fmtDay.format(dayAfter)}`
    );
  } catch {
    return '';
  }
}

function safeParseLlmJson(raw) {
  const cleaned = String(raw || '')
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```\s*$/i, '')
    .trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const candidate = cleaned.slice(firstBrace, lastBrace + 1);
      try {
        return JSON.parse(candidate);
      } catch (_) {
        // Último intento: limpiar comas finales inválidas antes de } o ]
        try {
          return JSON.parse(candidate.replace(/,\s*([}\]])/g, '$1'));
        } catch (_) { }
      }
    }
    return null;
  }
}

async function decideTenantReplyWithAudioLibrary(tenant, activeAudios, history, incomingText, liveDataContext = '', usageSource = 'whatsapp', chatFacts = null) {
  const audioCatalog = activeAudios.map(a => (
    `- ID ${a.id} | Título: "${a.title}" (${a.duration_sec || 5}s) | Cuándo usarlo: ${a.trigger_description}`
  )).join('\n');

  const priorSentIds = chatFacts?.sentAudioIds ? Array.from(chatFacts.sentAudioIds) : [];
  const persistentContextBlock = chatFacts ? [
    chatFacts.hasPriorOutbound ? '- ATENCIÓN PREVIA: ESTA CONVERSACIÓN YA FUE ATENDIDA ANTES (por el bot o un asesor manual). NO envíes audios de bienvenida, saludo inicial ni presentación nuevamente aunque el cliente solo salude.' : '',
    priorSentIds.length > 0 ? `- AUDIOS YA ENVIADOS EN ESTA CONVERSACIÓN (NO REPETIR salvo solicitud explícita): [${priorSentIds.join(', ')}].` : ''
  ].filter(Boolean).join('\n') : '';

  const systemInstruction = [
    tenant.system_prompt || `Eres el asistente virtual oficial de ${tenant.business_name}.`,
    `Tono de atención: ${tenant.bot_tone || 'amigable'}.`,
    getColombiaDateTimeContext(),
    tenant.business_description ? `Descripción del negocio: ${tenant.business_description}` : '',
    tenant.knowledge_base ? `BASE DE CONOCIMIENTO:\n${tenant.knowledge_base}` : '',
    liveDataContext || '',
    persistentContextBlock ? `\nESTADO PERSISTENTE DEL CHAT (OBLIGATORIO RESPETAR):\n${persistentContextBlock}` : '',
    `\nBIBLIOTECA DE AUDIOS PREGRABADOS DISPONIBLES:\n${audioCatalog}`,
    `\nINSTRUCCIONES DEL DECIDIDOR DE RESPUESTA (OBLIGATORIO):
Responde ÚNICAMENTE con un JSON válido con este formato exacto:
{
  "mode": "audio" | "text" | "audio_and_text" | "handoff",
  "audio_ids": [1, 2],
  "reply_text": "",
  "reason": "Explicación breve en español sencillo (1 frase) de por qué elegiste este audio o respuesta."
}
Reglas para decidir:
1. Si la intención del cliente encaja con uno o más audios disponibles (ej. saludo + precios, o explicación + medios de pago), elige "mode": "audio" y pon en "audio_ids" los IDs en el orden lógico en que deben unirse en una sola nota de voz fluida (máximo 4 audios).
2. Usa "mode": "audio_and_text" solo si además del audio hace falta dejar por escrito un dato puntual (un número de cuenta, un enlace o un valor exacto que esté en la base de conocimiento).
3. Si ningún audio aplica a lo que preguntó el cliente, usa "mode": "text", deja "audio_ids": [] y redacta en "reply_text" una respuesta humana, natural y breve para WhatsApp.
4. Si el cliente responde de forma breve afirmativa o negativa ("Sí", "Dale", "Sí, porfa", "Claro", "No"), interprétalo como respuesta directa a la pregunta o invitación descrita en la última nota de voz del historial y avanza al siguiente paso del flujo.
5. No repitas un audio_id que ya haya sido enviado antes en ESTA conversación (ni siquiera si hubo mensajes intermedios sobre pagos o dudas), salvo que el cliente pida explícitamente repetirlo. Si la descripción de un audio exige una condición (ej. ciudad conocida o dato ya entregado) y ese dato NO aparece en el historial, NO elijas ese audio.
6. Si el cliente pide hablar con un asesor humano o el caso debe derivarse a revisión humana sin respuesta automática, usa "mode": "handoff", deja "audio_ids": [] y "reply_text": "".
7. Conserva en memoria la cantidad o promoción elegida por el cliente en turnos anteriores (ej. "la promoción de los tres" = 3 unidades) y cotízala directamente sin reenviar audios de cobertura si no preguntó por cobertura. Si el precio/total ya fue informado y el cliente confirma la compra, pide únicamente los datos pendientes.
8. VALIDACIÓN ESTRICTA DE CALENDARIO Y DÍAS SIN REPARTO: Antes de seleccionar un audio, contrasta lo que dice su título/descripción con la REFERENCIA DE CALENDARIO RELATIVO (HOY, MAÑANA, PASADO MAÑANA) y las reglas de operación del negocio. Si un audio dice "mañana", "pasado mañana", "hoy" o un día específico que coincida con un día NO hábil o sin reparto (ej. domingo), NO elijas ese audio: usa "mode": "text", deja "audio_ids": [] y responde aclarando con precisión el siguiente día hábil de entrega.`
  ].filter(Boolean).join('\n\n');

  const llmMessages = [
    { role: 'system', content: systemInstruction },
    ...history.slice(-16),
    { role: 'user', content: incomingText }
  ];

  const raw = await callLlmCompletion(llmMessages, { temperature: 0.2, maxTokens: 1000, jsonMode: true, tenantId: tenant.id, source: usageSource });
  let parsed = safeParseLlmJson(raw);

  if (!parsed || typeof parsed !== 'object') {
    console.warn(`[SaaS Bot #${tenant.id}] ⚠️ JSON inválido del decididor IA, reintentando con temperatura baja...`);
    const retryRaw = await callLlmCompletion(
      [
        ...llmMessages,
        { role: 'user', content: 'Devuelve únicamente el objeto JSON válido con las claves mode, audio_ids, reply_text y reason, sin texto adicional.' }
      ],
      { temperature: 0.1, maxTokens: 1000, jsonMode: true, tenantId: tenant.id, source: usageSource }
    );
    parsed = safeParseLlmJson(retryRaw);
  }

  if (!parsed || typeof parsed !== 'object') {
    const fallbackText = String(raw || '').replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    const looksLikeBrokenJson = fallbackText.startsWith('{') || fallbackText.includes('"audio_ids"');
    return {
      mode: 'text',
      pickedAudios: [],
      replyText: looksLikeBrokenJson ? '' : fallbackText.slice(0, 600),
      reason: 'El motor de IA devolvió una respuesta malformada en este turno; se derivó a revisión sin bloquear el chat.'
    };
  }

  const validMap = new Map(activeAudios.map(a => [Number(a.id), a]));
  const pickedIds = Array.isArray(parsed.audio_ids)
    ? parsed.audio_ids.map(n => Number(n)).filter(id => validMap.has(id)).slice(0, 4)
    : [];

  let mode = parsed.mode;
  if (mode === 'handoff') {
    return {
      mode: 'handoff',
      pickedAudios: [],
      replyText: '',
      reason: String(parsed.reason || 'Derivado a revisión de asesor humano.').trim()
    };
  }
  if (pickedIds.length === 0) mode = 'text';
  else if (mode !== 'audio' && mode !== 'audio_and_text') mode = 'audio';

  return {
    mode,
    pickedAudios: pickedIds.map(id => validMap.get(id)),
    replyText: String(parsed.reply_text || '').trim(),
    reason: String(parsed.reason || '').trim()
  };
}

async function transcribeIncomingVoiceMessage(tenantId, msg) {
  try {
    const media = await downloadMediaWithRetry(msg, {
      retries: 2,
      delayMs: 1200,
      timeoutMs: 15000,
      requireHasMedia: false
    });

    if (!media || !media.data) {
      console.warn(`[SaaS Bot #${tenantId}] ⚠️ No se pudo descargar la nota de voz entrante.`);
      return { ok: false, transcript: '', reason: 'download_failed' };
    }

    const cleanMime = String(media.mimetype || 'audio/ogg').split(';')[0].trim() || 'audio/ogg';
    const { transcribeAudioWithGemini } = require('../aiService');
    const transcript = await withTimeout(
      transcribeAudioWithGemini({ data: media.data, mimeType: cleanMime }),
      65000,
      'Timeout transcribiendo nota de voz'
    );
    const cleanTranscript = String(transcript || '').trim();
    if (!cleanTranscript || cleanTranscript.toLowerCase() === '[inaudible]') {
      return { ok: false, transcript: '', reason: 'inaudible' };
    }
    return { ok: true, transcript: cleanTranscript };
  } catch (err) {
    console.warn(`[SaaS Bot #${tenantId}] ⚠️ Error transcribiendo nota de voz entrante: ${err.message}`);
    return { ok: false, transcript: '', reason: err.message };
  }
}

/**
 * Verifica si una nota de voz/audio ya quedó entregada recientemente en WhatsApp Web
 * (para resolver timeouts PTT sin duplicar entregas — Bug #28/#29/#36).
 */
function findRecentlyDeliveredAudio(recentMsgs, sentAfterSec) {
  if (!Array.isArray(recentMsgs) || recentMsgs.length === 0) return null;
  const threshold = (Number(sentAfterSec) || 0) - 3;
  for (let i = recentMsgs.length - 1; i >= 0; i--) {
    const m = recentMsgs[i];
    if (!m || !m.fromMe) continue;
    const mType = String(m.type || '').toLowerCase();
    if (mType !== 'ptt' && mType !== 'audio') continue;
    if (Number(m.timestamp || 0) >= threshold) {
      return m;
    }
  }
  return null;
}

/**
 * Envía nota de voz nativa PTT simulando grabación humana proporcional a la duración (sin marca de reenviado).
 */
async function sendHumanVoiceNote(client, chatId, oggBuffer, durationSec = 5) {
  const recMs = Math.min(Math.max(3500, (Number(durationSec) || 5) * 650), 14000) + randomBetween(200, 900);
  const chat = await withTimeout(client.getChatById(chatId), 6000, 'Timeout getChatById').catch(() => null);
  try {
    if (chat) {
      await withTimeout(chat.sendStateRecording(), 3000, 'Timeout sendStateRecording').catch(() => { });
    }
    await sleep(recMs);
    const media = new MessageMedia('audio/ogg; codecs=opus', oggBuffer.toString('base64'), 'voice.ogg');
    const sentAfterSec = Math.floor(Date.now() / 1000);
    let sent;
    try {
      sent = await withTimeout(
        client.sendMessage(chatId, media, { sendAudioAsVoice: true, sendSeen: false }),
        35000,
        'Timeout enviando nota de voz PTT (35s)'
      );
    } catch (pttErr) {
      const errMsg = String(pttErr?.message || '');
      // FIX Bug #28/#29/#36: ante timeout, verificar primero si la nota YA llegó al chat antes de reportar fallo
      if (/timeout/i.test(errMsg)) {
        if (chat && typeof chat.fetchMessages === 'function') {
          const recent = await withTimeout(chat.fetchMessages({ limit: 5 }), 5000, 'Timeout verificando PTT').catch(() => []);
          const delivered = findRecentlyDeliveredAudio(recent, sentAfterSec);
          if (delivered && delivered.id) {
            console.log(`[SaaS Bot] ✅ Nota PTT confirmada como entregada tras timeout (${delivered.id._serialized || 'OK'}).`);
            markBotSentMessage(delivered);
            return delivered;
          }
        }
        console.error(`[SaaS Bot] Timeout enviando PTT (${errMsg}); no se confirmó entrega y se omite reintento automático para evitar duplicados.`);
        throw pttErr;
      }
      console.warn(`[SaaS Bot] Falló envío PTT (${errMsg}), reintentando como audio estándar...`);
      try {
        sent = await withTimeout(
          client.sendMessage(chatId, media, { sendAudioAsVoice: false, sendSeen: false }),
          20000,
          'Timeout reintento como audio estándar (20s)'
        );
      } catch (stdErr) {
        console.error(`[SaaS Bot] Falló también reintento como audio estándar (${stdErr.message})`);
        throw stdErr;
      }
    }
    if (!sent || !sent.id) {
      throw new Error('WhatsApp Web no devolvió ID de mensaje al enviar la nota de voz.');
    }
    markBotSentMessage(sent);
    return sent;
  } finally {
    if (chat) await withTimeout(chat.clearState(), 3000, 'Timeout clearState').catch(() => { });
  }
}

/**
 * Envía imagen adjunta (por flujo de producto/oferta) con pausa natural y caption opcional.
 */
async function sendHumanImage(client, chatId, imagePath, caption = '') {
  if (!imagePath || !fs.existsSync(imagePath)) return false;
  await sleep(randomBetween(1100, 2100));
  const media = MessageMedia.fromFilePath(imagePath);
  const sent = await client.sendMessage(chatId, media, caption ? { caption, sendSeen: false } : { sendSeen: false });
  markBotSentMessage(sent);
  return true;
}

/**
 * Envía texto simulando escritura humana proporcional al largo del mensaje.
 */
async function sendHumanText(client, chatId, text) {
  const typeMs = Math.min(Math.max(1500, String(text || '').length * 38), 7500) + randomBetween(200, 700);
  const chat = await client.getChatById(chatId).catch(() => null);
  try {
    if (chat) await chat.sendStateTyping().catch(() => { });
    await sleep(typeMs);
    const sent = await client.sendMessage(chatId, text, { sendSeen: false });
    markBotSentMessage(sent);
  } finally {
    if (chat) await chat.clearState().catch(() => { });
  }
}

function getTenantSessionDir(tenantId) {
  return path.join(SESSIONS_ROOT, `session-saas-tenant-${tenantId}`);
}

function cleanChromiumLocks(dir) {
  return cleanSessionLocks(dir, '[SaaS WA]');
}

function getTenantSessionState(tenantId) {
  const mem = sessions.get(Number(tenantId));
  if (!mem) {
    return { status: 'DISCONNECTED', qrDataUrl: null, pairingCode: null, qrUpdatedAt: null, phone: null, lastError: null };
  }
  let liveStatus = mem.status || 'DISCONNECTED';
  let lastError = mem.lastError || null;
  if (liveStatus === 'CONNECTED' && (!mem.client || !mem.client.pupPage || mem.client.pupPage.isClosed())) {
    liveStatus = 'CONNECTING';
    lastError = lastError || 'Verificando o reconectando sesión de WhatsApp Web...';
  }
  return {
    status: liveStatus,
    qrDataUrl: mem.qrDataUrl || null,
    pairingCode: mem.pairingCode || null,
    qrUpdatedAt: mem.qrUpdatedAt || null,
    phone: mem.phone || null,
    lastError
  };
}

function parseDecisionMeta(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function logTenantMessage(tenantId, customerJid, direction, messageType, body, decisionMeta = null, options = null) {
  try {
    const cleanBody = String(body || '').slice(0, 4000);
    if (direction === 'out') {
      const dedupKey = `${Number(tenantId)}:${customerJid}:${cleanBody.trim().slice(0, 200)}`;
      const exp = recentOutboundLogDedup.get(dedupKey);
      if (exp && Date.now() < exp) {
        return;
      }
      recentOutboundLogDedup.set(dedupKey, Date.now() + 10000);
      setTimeout(() => {
        if ((recentOutboundLogDedup.get(dedupKey) || 0) <= Date.now()) {
          recentOutboundLogDedup.delete(dedupKey);
        }
      }, 10500);
    }
    const metaJson = decisionMeta ? JSON.stringify(decisionMeta).slice(0, 4000) : null;
    const rawTs = options?.createdAt;
    const validTs = rawTs ? new Date(rawTs) : null;
    if (validTs && !Number.isNaN(validTs.getTime())) {
      await pool.query(
        'INSERT INTO saas_bot_messages_log (tenant_id, customer_jid, direction, message_type, body, decision_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [tenantId, customerJid, direction, messageType, cleanBody, metaJson, validTs]
      );
    } else {
      await pool.query(
        'INSERT INTO saas_bot_messages_log (tenant_id, customer_jid, direction, message_type, body, decision_meta) VALUES (?, ?, ?, ?, ?, ?)',
        [tenantId, customerJid, direction, messageType, cleanBody, metaJson]
      );
    }
  } catch (err) {
    console.warn(`[SaaS Bot #${tenantId}] Error guardando log:`, err.message);
  }
}

function enqueueTenantBatch(tenantId, remoteJid, items, batchVersion = 0) {
  const prev = tenantQueues.get(tenantId) || Promise.resolve();
  const next = prev
    .then(() => processHumanTenantBatch(tenantId, remoteJid, items, batchVersion))
    .catch(err => {
      console.error(`[SaaS Bot #${tenantId}] Error en cola humana:`, err.message);
    })
    .then(() => sleep(randomBetween(2500, 5500)));

  tenantQueues.set(tenantId, next);
}

async function processHumanTenantBatch(tenantId, remoteJid, batchItems, batchVersion = 0) {
  const tenant = await getTenantById(tenantId);
  if (!tenant) return;

  const sess = sessions.get(Number(tenantId));
  const resolvedItems = await Promise.all(
    batchItems.map(async item => {
      if (item.voicePromise) {
        const res = await item.voicePromise.catch(() => ({ ok: false, transcript: '' }));
        return { ...item, voiceTranscript: res?.ok ? res.transcript : '', voiceFailed: !res?.ok };
      }
      return item;
    })
  );

  const isVoiceMsg = resolvedItems.some(x => x.isVoice);
  const voiceTranscripts = resolvedItems.map(x => x.voiceTranscript).filter(Boolean);
  const voiceFailedOnly = isVoiceMsg && voiceTranscripts.length === 0 && !resolvedItems.some(x => x.text);
  const combinedText = resolvedItems
    .map(x => x.text || (x.voiceTranscript ? `[Nota de voz]: "${x.voiceTranscript}"` : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
  const incomingText = combinedText || (isVoiceMsg ? '[Nota de voz recibida (no se pudo transcribir)]' : '');
  if (!incomingText) return;

  // FIX Bug #37: conservar el timestamp real de llegada de WhatsApp para el orden cronológico en Chats en Vivo
  const arrivalTimestamps = resolvedItems
    .map(x => Number(x.timestampMs || 0))
    .filter(n => Number.isFinite(n) && n > 0);
  const earliestArrivalMs = arrivalTimestamps.length > 0 ? Math.min(...arrivalTimestamps) : null;

  // Registrar SIEMPRE el mensaje entrante en Chats en Vivo, incluso si el bot está en pausa global o por chat
  await logTenantMessage(
    tenantId,
    remoteJid,
    'in',
    isVoiceMsg ? 'audio' : 'text',
    incomingText,
    null,
    earliestArrivalMs ? { createdAt: earliestArrivalMs } : null
  );

  if (tenant.status !== 'active' || !tenant.is_bot_active) {
    console.log(`[SaaS Bot #${tenantId}] ⏸️ Bot pausado globalmente — mensaje de ${remoteJid} registrado en Chats en Vivo sin respuesta automática.`);
    return;
  }

  // Lista blanca opcional (modo pareja / VIP): si está configurada, SOLO responde a esos números (últimos 10 dígitos)
  const rawAllowed = String(tenant.allowed_phones || '').trim();
  if (rawAllowed) {
    const allowedSet = new Set(
      rawAllowed
        .split(/[\s,;\n]+/)
        .map(p => String(p || '').replace(/\D/g, '').slice(-10))
        .filter(p => p.length === 10)
    );
    if (allowedSet.size > 0) {
      let senderDigits = String(remoteJid || '').split('@')[0].replace(/\D/g, '');
      if (String(remoteJid || '').endsWith('@lid')) {
        try {
          const [lmRows] = await pool.query('SELECT phone FROM lid_phone_map WHERE lid = ? LIMIT 1', [remoteJid]);
          if (lmRows && lmRows[0] && lmRows[0].phone) {
            senderDigits = String(lmRows[0].phone).replace(/\D/g, '');
          }
        } catch (_) { }
      }
      const senderTail10 = senderDigits.slice(-10);
      if (!senderTail10 || !allowedSet.has(senderTail10)) {
        console.log(`[SaaS Bot #${tenantId}] 🛡️ Omitido por lista blanca (allowed_phones): ${remoteJid} (tail10=${senderTail10 || 'N/A'}).`);
        return;
      }
    }
  }

  if (tenant.expires_at && new Date(tenant.expires_at).getTime() < Date.now()) {
    console.warn(`[SaaS Bot #${tenantId}] Suscripción vencida (${tenant.expires_at}).`);
    return;
  }

  if (tenant.monthly_message_limit > 0 && tenant.messages_used_month >= tenant.monthly_message_limit) {
    console.warn(`[SaaS Bot #${tenantId}] Límite mensual alcanzado (${tenant.messages_used_month}/${tenant.monthly_message_limit}).`);
    return;
  }

  if (!sess || !sess.client || sess.status !== 'CONNECTED') return;

  const pauseState = getChatPauseState(tenantId, remoteJid);
  if (pauseState.isPaused) {
    console.log(`[SaaS Bot #${tenantId}] ⏸️ Chat ${remoteJid} en control manual hasta ${new Date(pauseState.pausedUntil).toLocaleTimeString('es-CO')} — bot pausado.`);
    return;
  }

  const sendTargetJid = canonicalToReplyJidCache.get(`${Number(tenantId)}:${remoteJid}`) || remoteJid;

  if (voiceFailedOnly) {
    const fallbackReply = 'Disculpa, es que no me carga el audio. ¿Será que me lo puede volver a enviar, por favor?';
    await sleep(randomBetween(1200, 2200));
    await sendHumanText(sess.client, sendTargetJid, fallbackReply);
    const histKey = `${tenantId}:${remoteJid}`;
    const history = chatHistories.get(histKey) || [];
    history.push({ role: 'user', content: '[Nota de voz recibida - no audible]' });
    history.push({ role: 'assistant', content: fallbackReply });
    chatHistories.set(histKey, history.slice(-14));
    await logTenantMessage(tenantId, remoteJid, 'out', 'text', fallbackReply, { reason: 'voice_transcription_failed' });
    return;
  }

  const aiIncomingText = combinedText;

  if (detectExplicitHumanHandoffRequest(aiIncomingText)) {
    const pauseMins = tenant.human_pause_minutes !== undefined ? Number(tenant.human_pause_minutes) : 30;
    setChatPauseState(tenantId, remoteJid, pauseMins > 0 ? pauseMins : 30, 'handoff');
    console.log(`[SaaS Bot #${tenantId}] 🤝 Solicitud explícita de asesor humano en ${remoteJid} — chat pausado.`);
    return;
  }

  // Pausa humana antes de marcar mensajes como leídos en WhatsApp Web
  await sleep(randomBetween(1200, 2800));
  const chat = await sess.client.getChatById(sendTargetJid).catch(() => sess.client.getChatById(remoteJid).catch(() => null));
  if (chat) {
    await chat.sendSeen().catch(() => { });
  }

  const histKey = `${tenantId}:${remoteJid}`;
  // FIX Bug #38 / #39: hidratar historial persistente desde MariaDB y detectar atención previa + audios enviados
  const chatCtx = await loadHydratedChatContext(tenantId, remoteJid, 24);
  const history = chatCtx.history;

  const [activeAudios] = await pool.query(
    'SELECT id, title, trigger_description, file_path, image_path, image_filename, followup_text, duration_sec FROM saas_bot_audios WHERE tenant_id = ? AND is_active = 1 ORDER BY id ASC',
    [tenantId]
  );

  const liveDataContext = await buildLiveDataContextForMessage(tenant, aiIncomingText).catch(() => '');

  let sentType = 'text';
  let logSummary = '';
  let decisionMeta = null;
  const markAutoSending = (ttlMs = 45000) => {
    markProgrammaticOutbound(tenantId, remoteJid, ttlMs);
    if (sendTargetJid !== remoteJid) {
      markProgrammaticOutbound(tenantId, sendTargetJid, ttlMs);
    }
  };

  if (activeAudios.length > 0) {
    let decision;
    try {
      decision = await decideTenantReplyWithAudioLibrary(tenant, activeAudios, history, aiIncomingText, liveDataContext, 'whatsapp', chatCtx);
    } catch (err) {
      console.error(`[SaaS Bot #${tenantId}] Error en decididor de audios:`, err.message);
      return;
    }

    // FIX Bug #38: si llegaron mensajes nuevos mientras la IA decidía, descartar respuesta obsoleta
    if (hasNewerIncomingMessage(histKey, batchVersion)) {
      console.log(`[SaaS Bot #${tenantId}] ⏭️ Respuesta obsoleta descartada en ${remoteJid} porque llegaron mensajes nuevos durante la preparación.`);
      return;
    }

    // FIX Bug #39 / #37: bloqueo duro de bienvenida si ya hubo atención previa (incluso manual)
    // y deduplicación de audios ya enviados en la conversación salvo pedido explícito.
    if (Array.isArray(decision.pickedAudios) && decision.pickedAudios.length > 0 && !userExplicitlyAsksToRepeat(aiIncomingText)) {
      const filtered = decision.pickedAudios.filter(a => {
        if (chatCtx.hasPriorOutbound && isWelcomeAudio(a)) {
          console.log(`[SaaS Bot #${tenantId}] 🛡️ Bloqueado audio de bienvenida #${a.id} (${a.title}) en ${remoteJid} por atención previa existente.`);
          return false;
        }
        if (chatCtx.sentAudioIds.has(Number(a.id))) {
          console.log(`[SaaS Bot #${tenantId}] 🛡️ Omitido audio repetido #${a.id} (${a.title}) en ${remoteJid}.`);
          return false;
        }
        return true;
      });
      if (filtered.length !== decision.pickedAudios.length) {
        decision.pickedAudios = filtered;
        if (filtered.length === 0) {
          decision.mode = decision.replyText ? 'text' : 'handoff';
        }
      }
    }

    decisionMeta = {
      mode: decision.mode,
      audioIds: decision.pickedAudios.map(a => Number(a.id)),
      audioTitles: decision.pickedAudios.map(a => a.title),
      reason: decision.reason || ''
    };

    if ((decision.mode === 'audio' || decision.mode === 'audio_and_text') && decision.pickedAudios.length > 0) {
      markAutoSending();
      let audioFailed = false;
      let audioErrorMsg = null;
      const validAudioPaths = decision.pickedAudios
        .map(a => a.file_path)
        .filter(p => p && fs.existsSync(p));

      if (validAudioPaths.length > 0) {
        try {
          const built = await elevenLabsService.buildFreshWhatsAppVoiceNoteFromFiles(validAudioPaths, { pauseMs: 350 });
          await sendHumanVoiceNote(sess.client, sendTargetJid, built.oggBuffer, built.durationSec);
          const titles = decision.pickedAudios
            .filter(a => a.file_path && fs.existsSync(a.file_path))
            .map(a => a.title)
            .join(' + ');
          sentType = 'audio';
          logSummary = `[Nota de voz: ${titles} (${built.durationSec}s)]`;
        } catch (audioErr) {
          audioFailed = true;
          audioErrorMsg = String(audioErr?.message || 'Error enviando audio');
          console.warn(`[SaaS Bot #${tenantId}] Error armando/enviando nota de voz de biblioteca:`, audioErrorMsg);
          if (decisionMeta) {
            decisionMeta.audioFailed = true;
            decisionMeta.audioError = audioErrorMsg.slice(0, 200);
            decisionMeta.deliveryStatus = 'partial';
          }
          logSummary = `[⚠️ Audio no entregado: ${audioErrorMsg.slice(0, 140)}]`;
        }
      }

      const sentFollowups = new Set();
      for (const picked of decision.pickedAudios) {
        const cleanFollowup = picked.followup_text ? String(picked.followup_text).trim() : '';
        if (picked.image_path && fs.existsSync(picked.image_path)) {
          markAutoSending();
          await sendHumanImage(sess.client, sendTargetJid, picked.image_path, cleanFollowup).catch(imgErr => {
            console.warn(`[SaaS Bot #${tenantId}] Error enviando imagen:`, imgErr.message);
          });
          sentType = audioFailed ? 'partial' : 'flow';
          logSummary += `${logSummary ? '\n' : ''}[Imagen: ${picked.image_filename || 'adjunta'}]`;
          if (cleanFollowup) {
            logSummary += `\n${cleanFollowup}`;
            sentFollowups.add(cleanFollowup);
          }
        } else if (cleanFollowup && !sentFollowups.has(cleanFollowup)) {
          markAutoSending();
          await sleep(randomBetween(900, 1800));
          markAutoSending();
          await sendHumanText(sess.client, sendTargetJid, cleanFollowup);
          sentType = audioFailed ? 'partial' : 'audio+text';
          logSummary += `${logSummary ? '\n' : ''}${cleanFollowup}`;
          sentFollowups.add(cleanFollowup);
        }
      }

      if ((decision.mode === 'audio_and_text' || audioFailed) && decision.replyText && !sentFollowups.has(decision.replyText.trim())) {
        markAutoSending();
        await sleep(randomBetween(1000, 2200));
        markAutoSending();
        await sendHumanText(sess.client, sendTargetJid, decision.replyText);
        sentType = audioFailed ? 'partial' : (sentType === 'flow' ? 'flow' : 'audio+text');
        logSummary += `${logSummary ? '\n' : ''}${decision.replyText}`;
      }

      if (!logSummary) {
        return;
      }
    } else if (decision.mode === 'handoff') {
      setChatPauseState(tenantId, remoteJid, 0, 'handoff', { indefinite: true });
      console.log(`[SaaS Bot #${tenantId}] 🤝 Handoff automático en ${remoteJid} (${decision.reason || 'derivación a asesor'}) — chat cambiado a Manual.`);
      return;
    } else if (decision.replyText) {
      markAutoSending();
      await sendHumanText(sess.client, sendTargetJid, decision.replyText);
      logSummary = decision.replyText;
    } else {
      return;
    }

    const richHistoryContent = buildRichAudioHistorySummary(decision.pickedAudios, decision.mode, decision.replyText, decision.reason) || logSummary;
    history.push({ role: 'user', content: aiIncomingText });
    history.push({ role: 'assistant', content: richHistoryContent });
    chatHistories.set(histKey, history.slice(-24));
  } else {
    // Flujo clásico (texto o ElevenLabs TTS) si el cliente no ha subido audios pregrabados
    const systemInstruction = [
      tenant.system_prompt || `Eres el asistente virtual oficial de ${tenant.business_name}.`,
      `Tono de atención: ${tenant.bot_tone || 'amigable'}.`,
      getColombiaDateTimeContext(),
      tenant.business_description ? `Descripción del negocio: ${tenant.business_description}` : '',
      tenant.knowledge_base ? `BASE DE CONOCIMIENTO:\n${tenant.knowledge_base}` : '',
      liveDataContext || '',
      chatCtx.hasPriorOutbound ? 'Regla de continuidad: ESTA conversación ya fue atendida anteriormente; NO repitas el saludo de bienvenida ni la presentación inicial.' : '',
      'Regla de WhatsApp: responde claro, conciso y natural en español sin inventar datos no confirmados.'
    ].filter(Boolean).join('\n\n');

    let replyText;
    try {
      replyText = await callLlmCompletion([
        { role: 'system', content: systemInstruction },
        ...history.slice(-16),
        { role: 'user', content: aiIncomingText }
      ], { temperature: 0.5, maxTokens: 550, tenantId: tenant.id, source: 'whatsapp' });
    } catch (err) {
      console.error(`[SaaS Bot #${tenantId}] Error generando respuesta IA:`, err.message);
      return;
    }

    if (hasNewerIncomingMessage(histKey, batchVersion)) {
      console.log(`[SaaS Bot #${tenantId}] ⏭️ Respuesta de texto obsoleta descartada en ${remoteJid} porque llegaron mensajes nuevos durante la preparación.`);
      return;
    }

    history.push({ role: 'user', content: aiIncomingText });
    history.push({ role: 'assistant', content: replyText });
    chatHistories.set(histKey, history.slice(-24));

    const shouldReplyVoice = Boolean(
      tenant.elevenlabs_enabled &&
      tenant.elevenlabs_api_key &&
      tenant.elevenlabs_voice_id &&
      (tenant.reply_mode === 'voice' || (tenant.reply_mode === 'auto_match' && isVoiceMsg))
    );

    markAutoSending();
    if (shouldReplyVoice) {
      try {
        const mp3Buf = await elevenLabsService.textToSpeechMp3(replyText, {
          apiKey: tenant.elevenlabs_api_key,
          voiceId: tenant.elevenlabs_voice_id,
          modelId: tenant.elevenlabs_model_id || 'eleven_multilingual_v2'
        });
        const oggBuf = await elevenLabsService.convertMp3ToWhatsAppOgg(mp3Buf);
        const approxSec = Math.max(4, Math.round(replyText.length / 15));
        await sendHumanVoiceNote(sess.client, sendTargetJid, oggBuf, approxSec);
        sentType = 'audio';
      } catch (voiceErr) {
        console.warn(`[SaaS Bot #${tenantId}] Falló voz ElevenLabs, enviando texto:`, voiceErr.message);
        await sendHumanText(sess.client, sendTargetJid, replyText);
      }
    } else {
      await sendHumanText(sess.client, sendTargetJid, replyText);
    }
    logSummary = replyText;
  }

  await pool.query(
    'UPDATE saas_bot_tenants SET messages_used_month = messages_used_month + 1, usage_reset_month = ? WHERE id = ?',
    [getCurrentMonthKey(), tenantId]
  );
  await logTenantMessage(tenantId, remoteJid, 'out', sentType, logSummary, decisionMeta);
}

const pendingCiphertextBackfills = new Set();
const CIPHERTEXT_RETRY_DELAYS_MS = [15000, 45000, 120000, 300000];

/**
 * FIX Bug #35: Cuando el primer mensaje de un chat de anuncio llega como ciphertext
 * ("Esperando el mensaje" por negociación E2EE), programa reintentos pasivos para
 * recuperarlo con su timestamp real en saas_bot_messages_log SIN re-disparar saludos.
 */
function scheduleCiphertextBackfill(tenantId, rawJid, msgId, originalTs, attempt = 0) {
  if (!msgId || pendingCiphertextBackfills.has(msgId) || attempt >= CIPHERTEXT_RETRY_DELAYS_MS.length) {
    return;
  }
  const delayMs = CIPHERTEXT_RETRY_DELAYS_MS[attempt];
  pendingCiphertextBackfills.add(msgId);
  const timer = setTimeout(async () => {
    pendingCiphertextBackfills.delete(msgId);
    const id = Number(tenantId);
    const sess = sessions.get(id);
    if (!sess || !sess.client || typeof sess.client.getChatById !== 'function') return;
    try {
      const chat = await withTimeout(sess.client.getChatById(rawJid), 8000, 'Timeout getChatById backfill').catch(() => null);
      if (!chat || typeof chat.fetchMessages !== 'function') {
        scheduleCiphertextBackfill(id, rawJid, msgId, originalTs, attempt + 1);
        return;
      }
      const msgs = await withTimeout(chat.fetchMessages({ limit: 15 }), 8000, 'Timeout fetchMessages backfill').catch(() => []);
      const found = (Array.isArray(msgs) ? msgs : []).find(m => m?.id?._serialized === msgId);
      const recoveredBody = String(found?.body || '').trim();
      const recoveredType = String(found?.type || '').toLowerCase();

      if (!found || recoveredType === 'ciphertext' || (!recoveredBody && !found.hasMedia)) {
        scheduleCiphertextBackfill(id, rawJid, msgId, originalTs, attempt + 1);
        return;
      }

      const customerJid = await resolveCanonicalChatJid(id, sess.client, rawJid, found).catch(() => rawJid);
      const [existing] = await pool.query(
        `SELECT id FROM saas_bot_messages_log
         WHERE tenant_id = ? AND customer_jid IN (?, ?) AND decision_meta LIKE ? LIMIT 1`,
        [id, customerJid, rawJid, `%${msgId}%`]
      );
      if (existing.length > 0) return;

      const msgTs = Number(found.timestamp || originalTs || Math.floor(Date.now() / 1000));
      const logType = (recoveredType === 'ptt' || recoveredType === 'audio') ? 'audio' : (found.hasMedia ? 'media' : 'text');
      const finalBody = recoveredBody || '[Archivo multimedia]';
      const metaJson = JSON.stringify({
        syncedFromHistory: true,
        recoveredFromCiphertext: true,
        waMessageId: msgId
      });

      await pool.query(
        `INSERT INTO saas_bot_messages_log (tenant_id, customer_jid, direction, message_type, body, decision_meta, created_at)
         VALUES (?, ?, 'in', ?, ?, ?, FROM_UNIXTIME(?))`,
        [id, customerJid, logType, finalBody.slice(0, 4000), metaJson, msgTs]
      );
      console.log(`[SaaS Bot #${id}] 🧩 Mensaje ciphertext recuperado pasivamente en ${customerJid} (${msgId}, sin reactivar bienvenida).`);
    } catch (err) {
      console.warn(`[SaaS Bot #${id}] ⚠️ Error en backfill ciphertext (${msgId}):`, err.message);
    }
  }, delayMs);
  if (typeof timer.unref === 'function') timer.unref();
}

async function handleIncomingTenantMessage(tenantId, msg) {
  const rawJid = msg?.from;
  if (!rawJid || rawJid.endsWith('@g.us') || rawJid === 'status@broadcast' || rawJid.includes('@newsletter') || msg.fromMe) {
    return;
  }

  const msgId = msg.id?._serialized;
  const msgType = String(msg.type || '').toLowerCase();
  const isVoiceMsg = msgType === 'ptt' || msgType === 'audio';
  const rawText = String(msg.body || '').trim();

  // FIX Bug #35: no descartar para siempre mensajes ciphertext ("Esperando el mensaje")
  if (msgType === 'ciphertext' || (!rawText && !isVoiceMsg && !msg.hasMedia && msgId)) {
    console.log(`[SaaS Bot #${tenantId}] ⏳ Mensaje sin descifrar/vacío recibido (rawJid=${rawJid}, type=${msgType || 'unknown'}, id=${msgId || 'n/a'}). Programando backfill pasivo.`);
    scheduleCiphertextBackfill(tenantId, rawJid, msgId, msg.timestamp);
    return;
  }

  if (msgId && markHumanMsgProcessed(`in:${msgId}`)) return;

  if (!rawText && !isVoiceMsg) return;

  const sess = sessions.get(Number(tenantId));
  const remoteJid = await resolveCanonicalChatJid(tenantId, sess?.client, rawJid, msg).catch(() => rawJid);

  // FIX Bug #34: logging diagnóstico explícito para contactos @lid sin teléfono visible o chats archivados
  if (isLidJid(remoteJid)) {
    console.log(`[SaaS Bot #${tenantId}] 📩 Entrante @lid sin teléfono visible: rawJid=${rawJid}, thread=${remoteJid}, type=${msgType || 'text'}, archived=${Boolean(msg?._data?.archive)}`);
  }

  // Capa 2 CTWA: si el mensaje entrante viene de un anuncio CTWA o llega <30s tras un saludo saliente en chat frío, revertir pausa falsa
  const coldKey = `${Number(tenantId)}:${remoteJid}`;
  const coldPausedAt = recentColdHumanPauses.get(coldKey);
  const incomingIsCtwa = Boolean(msg?._data?.ctwaContext || msg?._data?.entryPointConversionSource);
  if (coldPausedAt && (Date.now() - coldPausedAt <= 30000 || incomingIsCtwa)) {
    const curPause = getChatPauseState(tenantId, remoteJid);
    if (curPause.isPaused && curPause.reason === 'human') {
      setChatPauseState(tenantId, remoteJid, 0);
      recentColdHumanPauses.delete(coldKey);
      console.log(`[SaaS Bot #${tenantId}] 📣 Anuncio CTWA / mensaje inicial en ${remoteJid}: se revirtió pausa falsa del saludo previo.`);
    }
  }

  // Agrupa ráfagas de mensajes del mismo cliente durante 5.5s antes de procesar en la cola humana
  const batchKey = `${tenantId}:${remoteJid}`;
  const nextVersion = (chatBatchVersions.get(batchKey) || 0) + 1;
  chatBatchVersions.set(batchKey, nextVersion);

  let batch = incomingBatches.get(batchKey);
  if (!batch) {
    batch = { items: [], timer: null, version: nextVersion };
    incomingBatches.set(batchKey, batch);
  }
  batch.version = nextVersion;
  const timestampMs = msg?.timestamp ? Number(msg.timestamp) * 1000 : Date.now();
  const voicePromise = isVoiceMsg ? transcribeIncomingVoiceMessage(tenantId, msg) : null;
  batch.items.push({ text: rawText, isVoice: isVoiceMsg, voicePromise, timestampMs });

  if (batch.timer) clearTimeout(batch.timer);
  batch.timer = setTimeout(() => {
    const done = incomingBatches.get(batchKey);
    incomingBatches.delete(batchKey);
    if (done && done.items.length > 0) {
      enqueueTenantBatch(tenantId, remoteJid, done.items, done.version);
    }
  }, 5500);
}

/**
 * Fuerza la inicialización completa de WhatsApp Web (Store, WWebJS, ClientInfo, listeners y evento ready)
 * para evitar sesiones autenticadas en 1.34.6 que no emiten 'ready' tras vincular.
 */
async function ensureTenantClientReady(id, client, stateObj) {
  if (!client || !client.pupPage || stateObj?.manualStop) return false;
  try {
    const ok = await bootstrapWWebJsClientReady(client, {
      logPrefix: `[SaaS Bot #${id}]`,
      onReady: () => {
        console.log(`[SaaS Bot #${id}] 🎉 Conexión completada tras autenticación. Emitiendo ready...`);
        client.emit('ready');
      }
    });
    if (!ok) return false;

    if (client._readyEmitted && stateObj && stateObj.status !== 'CONNECTED') {
      const phone = client.info?.wid?.user ? String(client.info.wid.user).replace(/\D/g, '') : stateObj.phone;
      stateObj.status = 'CONNECTED';
      stateObj.isStarting = false;
      stateObj.phone = phone;
      stateObj.lastError = null;
      await pool.query(
        'UPDATE saas_bot_tenants SET wa_status = ?, wa_phone = COALESCE(?, wa_phone), last_connected_at = NOW() WHERE id = ?',
        ['CONNECTED', phone, id]
      ).catch(() => { });
      console.log(`[SaaS Bot #${id}] 🔄 Estado restaurado a CONNECTED tras reautenticación interna (${phone || 'OK'}).`);
    }
    return true;
  } catch (err) {
    console.warn(`[SaaS Bot #${id}] ⚠️ Error en ensureTenantClientReady:`, err.message);
    return false;
  }
}

const missedSyncLocks = new Map();

/**
 * Recupera mensajes entrantes/salientes de las últimas 18h perdidos por desconexión o suspensión
 * nocturna y los registra en saas_bot_messages_log con su fecha real sin re-disparar respuestas.
 */
async function syncMissedTenantMessages(tenantId, client) {
  const id = Number(tenantId);
  if (!client || typeof client.getChats !== 'function') return { inserted: 0, chats: 0 };

  const nowMs = Date.now();
  const lastRun = missedSyncLocks.get(id) || 0;
  if (nowMs - lastRun < 60000) return { inserted: 0, chats: 0 };
  missedSyncLocks.set(id, nowMs);

  let insertedCount = 0;
  let chatsTouched = 0;
  try {
    const cutoffSec = Math.floor(nowMs / 1000) - (18 * 3600);
    const chats = await client.getChats();
    const recentChats = (Array.isArray(chats) ? chats : [])
      .filter(c => {
        const jid = c?.id?._serialized || '';
        return !c?.isGroup && jid && !jid.includes('status@broadcast') && !jid.includes('@newsletter') && Number(c.timestamp || 0) >= cutoffSec;
      })
      .sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0))
      .slice(0, 25);

    for (const chat of recentChats) {
      const rawCustomerJid = chat.id._serialized;
      // FIX Bug #34: unificar @lid -> @c.us cuando sea posible, manteniendo @lid como hilo válido si no hay teléfono visible
      const customerJid = await resolveCanonicalChatJid(id, client, rawCustomerJid).catch(() => rawCustomerJid);
      let msgs = [];
      try {
        msgs = await chat.fetchMessages({ limit: 15 });
      } catch {
        continue;
      }
      const windowMsgs = (Array.isArray(msgs) ? msgs : [])
        .filter(m => Number(m?.timestamp || 0) >= cutoffSec && (m.body || m.hasMedia));
      if (windowMsgs.length === 0) continue;

      const [existingRows] = await pool.query(
        `SELECT direction, body, decision_meta, UNIX_TIMESTAMP(created_at) AS ts
         FROM saas_bot_messages_log
         WHERE tenant_id = ? AND customer_jid IN (?, ?) AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)`,
        [id, customerJid, rawCustomerJid]
      );

      let chatHadInsert = false;
      for (const m of windowMsgs) {
        const waMsgId = m?.id?._serialized || null;
        const direction = m.fromMe ? 'out' : 'in';
        const rawBody = String(m.body || (m.hasMedia ? '[Archivo multimedia]' : '')).trim();
        if (!rawBody) continue;
        const bodyPrefix = rawBody.slice(0, 60);
        const msgTs = Number(m.timestamp || Math.floor(Date.now() / 1000));
        const messageType = (m.type === 'ptt' || m.type === 'audio') ? 'audio' : (m.hasMedia ? 'media' : 'text');

        const isDuplicate = existingRows.some(row => {
          if (waMsgId && row.decision_meta && String(row.decision_meta).includes(waMsgId)) {
            return true;
          }
          const sameDir = row.direction === direction;
          const samePrefix = String(row.body || '').trim().slice(0, 60) === bodyPrefix;
          const nearTs = Math.abs(Number(row.ts || 0) - msgTs) <= 120;
          return sameDir && samePrefix && nearTs;
        });
        if (isDuplicate) continue;

        const metaJson = JSON.stringify({ syncedFromHistory: true, waMessageId: waMsgId });
        await pool.query(
          `INSERT INTO saas_bot_messages_log (tenant_id, customer_jid, direction, message_type, body, decision_meta, created_at)
           VALUES (?, ?, ?, ?, ?, ?, FROM_UNIXTIME(?))`,
          [id, customerJid, direction, messageType, rawBody.slice(0, 4000), metaJson, msgTs]
        );
        existingRows.push({ direction, body: rawBody, decision_meta: metaJson, ts: msgTs });
        insertedCount++;
        chatHadInsert = true;
      }
      if (chatHadInsert) chatsTouched++;
    }

    if (insertedCount > 0) {
      console.log(`[SaaS Bot #${id}] 🔄 Catch-up nocturno completado: ${insertedCount} mensaje(s) recuperado(s) en ${chatsTouched} chat(s).`);
    }
  } catch (err) {
    console.warn(`[SaaS Bot #${id}] ⚠️ Error en catch-up nocturno de mensajes:`, err.message);
  }
  return { inserted: insertedCount, chats: chatsTouched };
}

/**
 * Inicia o recupera la sesión WhatsApp Web real (whatsapp-web.js + LocalAuth) de un cliente SaaS.
 */
async function startTenantSession(tenantId, options = {}) {
  await ensureSaasBotTables();
  const id = Number(tenantId);
  const attempt = Number(options.attempt || 1);
  const forceRestart = Boolean(options.forceRestart);
  const existing = sessions.get(id);
  if (!forceRestart && existing && (existing.isStarting || existing.status === 'CONNECTED' || existing.status === 'QR_READY' || existing.status === 'PAIRING_CODE_READY')) {
    return getTenantSessionState(id);
  }

  if (existing) {
    if (existing.startupWatchdog) {
      clearTimeout(existing.startupWatchdog);
      existing.startupWatchdog = null;
    }
    if (existing.authReadyInterval) {
      clearInterval(existing.authReadyInterval);
      existing.authReadyInterval = null;
    }
    if (existing.healthInterval) {
      clearInterval(existing.healthInterval);
      existing.healthInterval = null;
    }
    if (existing.client) {
      try { await existing.client.destroy(); } catch { }
    }
  }

  const sessionDir = getTenantSessionDir(id);
  cleanChromiumLocks(sessionDir);

  const stateObj = {
    client: null,
    status: 'CONNECTING',
    qrDataUrl: null,
    pairingCode: null,
    qrUpdatedAt: null,
    phone: null,
    lastError: null,
    isStarting: true,
    manualStop: false,
    startupWatchdog: null,
    authReadyInterval: null,
    healthInterval: null,
    healthFailures: 0
  };
  const clearStartupWatchdog = () => {
    if (stateObj.startupWatchdog) {
      clearTimeout(stateObj.startupWatchdog);
      stateObj.startupWatchdog = null;
    }
  };
  const clearAuthReadyInterval = () => {
    if (stateObj.authReadyInterval) {
      clearInterval(stateObj.authReadyInterval);
      stateObj.authReadyInterval = null;
    }
  };
  const clearHealthInterval = () => {
    if (stateObj.healthInterval) {
      clearInterval(stateObj.healthInterval);
      stateObj.healthInterval = null;
    }
  };
  sessions.set(id, stateObj);

  try {
    const client = new Client({
      authStrategy: new LocalAuth({
        clientId: `saas-tenant-${id}`,
        dataPath: SESSIONS_ROOT
      }),
      puppeteer: {
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-accelerated-2d-canvas',
          '--no-first-run',
          '--disable-gpu',
          '--disable-extensions',
          '--disable-blink-features=AutomationControlled',
          '--disable-features=IsolateOrigins,site-per-process,AudioServiceOutOfProcess',
          '--disable-site-isolation-trials',
          '--disable-software-rasterizer',
          '--js-flags=--max-old-space-size=384'
        ],
        timeout: 60000,
        protocolTimeout: 180000
      },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36',
      webVersionCache: {
        type: 'none'
      },
      markOnlineAvailable: false,
      takeoverOnConflict: true,
      takeoverTimeoutMs: 15000
    });

    stateObj.client = client;

    client.on('qr', async (qr) => {
      try {
        clearStartupWatchdog();
        stateObj.qrUpdatedAt = Date.now();
        stateObj.isStarting = false;
        stateObj.lastError = null;
        if (stateObj.status === 'PAIRING_CODE_READY' && stateObj.pairingCode) {
          return;
        }
        stateObj.qrDataUrl = await qrcode.toDataURL(qr);
        stateObj.status = 'QR_READY';
        await pool.query('UPDATE saas_bot_tenants SET wa_status = ? WHERE id = ?', ['QR_READY', id]).catch(() => { });
        console.log(`[SaaS Bot #${id}] 📷 QR de WhatsApp Web generado`);
      } catch (qrErr) {
        stateObj.lastError = qrErr.message;
      }
    });

    client.on('code', async (code) => {
      try {
        clearStartupWatchdog();
        const cleanCode = String(code || '').trim();
        if (!cleanCode) return;
        stateObj.pairingCode = cleanCode;
        stateObj.qrDataUrl = null;
        stateObj.qrUpdatedAt = Date.now();
        stateObj.isStarting = false;
        stateObj.status = 'PAIRING_CODE_READY';
        stateObj.lastError = null;
        await pool.query('UPDATE saas_bot_tenants SET wa_status = ? WHERE id = ?', ['PAIRING_CODE_READY', id]).catch(() => { });
        console.log(`[SaaS Bot #${id}] 🔢 Código de vinculación actualizado: ${cleanCode}`);
      } catch (codeErr) {
        stateObj.lastError = codeErr.message;
      }
    });

    client.on('loading_screen', (percent, message) => {
      clearStartupWatchdog();
      console.log(`[SaaS Bot #${id}] ⏳ Sincronizando chats (${percent}%${message ? ` - ${message}` : ''})...`);
      if (stateObj.status !== 'CONNECTED') {
        stateObj.lastError = `Sincronizando chats (${percent}%)...`;
      }
    });

    client.on('authenticated', () => {
      clearStartupWatchdog();
      clearAuthReadyInterval();
      stateObj.qrDataUrl = null;
      stateObj.pairingCode = null;
      if (stateObj.status === 'CONNECTED' && client._readyEmitted) {
        console.log(`[SaaS Bot #${id}] 🔄 Reautenticación interna de WhatsApp Web mientras ya estaba CONNECTED (manteniendo estado).`);
        ensureTenantClientReady(id, client, stateObj).catch(() => { });
        return;
      }
      stateObj.status = 'CONNECTING';
      stateObj.isStarting = true;
      stateObj.lastError = 'Sesión vinculada en el celular. Sincronizando chats...';
      console.log(`[SaaS Bot #${id}] ✅ [AUTENTICADO] Sesión validada en WhatsApp Web. Verificando estado ready...`);

      let checks = 0;
      stateObj.authReadyInterval = setInterval(async () => {
        checks++;
        if (checks > 60 || stateObj.manualStop) {
          clearAuthReadyInterval();
          return;
        }
        try {
          const ready = await ensureTenantClientReady(id, client, stateObj);
          if (ready && client._eventsAttached) {
            clearAuthReadyInterval();
          }
        } catch (_) { }
      }, 2000);
    });

    client.on('ready', async () => {
      clearStartupWatchdog();
      clearAuthReadyInterval();
      clearHealthInterval();
      client._readyEmitted = true;
      const phone = client.info?.wid?.user ? String(client.info.wid.user).replace(/\D/g, '') : null;
      stateObj.status = 'CONNECTED';
      stateObj.isStarting = false;
      stateObj.qrDataUrl = null;
      stateObj.pairingCode = null;
      stateObj.qrUpdatedAt = null;
      stateObj.phone = phone;
      stateObj.lastError = null;
      stateObj.healthFailures = 0;
      await pool.query(
        'UPDATE saas_bot_tenants SET wa_status = ?, wa_phone = ?, last_connected_at = NOW() WHERE id = ?',
        ['CONNECTED', phone, id]
      ).catch(() => { });
      console.log(`[SaaS Bot #${id}] ✅ WhatsApp Web conectado (${phone || 'OK'})`);
      setTimeout(() => {
        syncMissedTenantMessages(id, client).catch(() => { });
      }, 8000);

      // Watchdog de salud cada 45s: detecta sesiones zombie sin listeners (ej. recarga interna de WA Web) o página cerrada
      stateObj.healthInterval = setInterval(async () => {
        if (stateObj.manualStop || stateObj.status !== 'CONNECTED') return;
        try {
          if (!client || !client.pupPage || client.pupPage.isClosed()) {
            console.warn(`[SaaS Bot #${id}] ⚠️ Página Chromium cerrada en sesión CONNECTED. Reconectando automáticamente...`);
            clearHealthInterval();
            stateObj.status = 'CONNECTING';
            stateObj.lastError = 'Sesión interrumpida. Reconectando automáticamente...';
            await pool.query('UPDATE saas_bot_tenants SET wa_status = ? WHERE id = ?', ['CONNECTING', id]).catch(() => { });
            startTenantSession(id, { forceRestart: true }).catch(() => { });
            return;
          }

          const health = await client.pupPage.evaluate(() => ({
            hasStore: typeof window.Store !== 'undefined' && typeof window.Store.Msg !== 'undefined',
            hasBinding: typeof window.onAddMessageEvent === 'function',
            hasMsgAddHook: Boolean(window.__whatbotMsgAddAttached),
            attachedFlag: Boolean(window.__whatbotListenersAttached)
          }));

          stateObj.healthFailures = 0;
          if (health.hasStore && (!health.hasMsgAddHook || !health.attachedFlag || !health.hasBinding)) {
            console.warn(`[SaaS Bot #${id}] 🩹 Detectada pérdida de listeners en WhatsApp Web (sesión zombie). Re-inyectando automáticamente...`);
            await ensureTenantClientReady(id, client, stateObj);
            syncMissedTenantMessages(id, client).catch(() => { });
          }
        } catch (err) {
          stateObj.healthFailures = (stateObj.healthFailures || 0) + 1;
          console.warn(`[SaaS Bot #${id}] ⚠️ Healthcheck fallido (${stateObj.healthFailures}/2):`, err.message);
          if (stateObj.healthFailures >= 2 && !stateObj.manualStop) {
            clearHealthInterval();
            stateObj.status = 'CONNECTING';
            stateObj.lastError = 'Reiniciando sesión de WhatsApp Web por bloqueo...';
            await pool.query('UPDATE saas_bot_tenants SET wa_status = ? WHERE id = ?', ['CONNECTING', id]).catch(() => { });
            startTenantSession(id, { forceRestart: true }).catch(() => { });
          }
        }
      }, 45000);
    });

    client.on('auth_failure', async (msg) => {
      clearStartupWatchdog();
      clearAuthReadyInterval();
      clearHealthInterval();
      stateObj.isStarting = false;
      stateObj.status = 'DISCONNECTED';
      stateObj.qrDataUrl = null;
      stateObj.lastError = msg || 'Error de autenticación de WhatsApp Web';
      await pool.query('UPDATE saas_bot_tenants SET wa_status = ? WHERE id = ?', ['DISCONNECTED', id]).catch(() => { });
      console.error(`[SaaS Bot #${id}] Error auth_failure:`, msg);
    });

    client.on('disconnected', async (reason) => {
      clearStartupWatchdog();
      clearAuthReadyInterval();
      clearHealthInterval();
      stateObj.isStarting = false;
      stateObj.qrDataUrl = null;
      const loggedOut = String(reason || '').toUpperCase().includes('LOGOUT');
      if (stateObj.manualStop || loggedOut) {
        stateObj.status = 'DISCONNECTED';
        stateObj.phone = null;
        if (loggedOut) {
          try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch { }
        }
        await pool.query('UPDATE saas_bot_tenants SET wa_status = ?, wa_phone = NULL WHERE id = ?', ['DISCONNECTED', id]).catch(() => { });
        console.log(`[SaaS Bot #${id}] Sesión cerrada (${reason || 'manual'}).`);
      } else {
        stateObj.status = 'CONNECTING';
        stateObj.lastError = `Reconectando (${reason || 'desconexión'})...`;
        await pool.query('UPDATE saas_bot_tenants SET wa_status = ? WHERE id = ?', ['CONNECTING', id]).catch(() => { });
        setTimeout(() => {
          const cur = sessions.get(id);
          if (cur && !cur.manualStop) {
            cur.status = 'CONNECTING';
            cur.isStarting = false;
            startTenantSession(id, { forceRestart: true }).catch(() => { });
          }
        }, 5000);
      }
    });

    client.on('message', (msg) => {
      handleIncomingTenantMessage(id, msg);
    });

    client.on('message_create', async (msg) => {
      try {
        if (!msg) return;
        // FIX Bug #33: capturar mensajes entrantes (ej. primer mensaje de anuncio CTWA) que a veces no disparan 'message'
        if (!msg.fromMe) {
          handleIncomingTenantMessage(id, msg);
          return;
        }
        const msgId = msg.id?._serialized;
        if (msgId && botSentMessageIds.has(msgId)) return;
        if (msgId && markHumanMsgProcessed(`out:${msgId}`)) return;

        const rawTargetChat = msg.to || msg.from;
        if (!rawTargetChat || rawTargetChat.endsWith('@g.us') || rawTargetChat === 'status@broadcast' || rawTargetChat.includes('@newsletter')) {
          return;
        }

        const targetChat = await resolveCanonicalChatJid(id, client, rawTargetChat, msg).catch(() => rawTargetChat);
        if (isProgrammaticOutboundActive(id, targetChat) || isProgrammaticOutboundActive(id, rawTargetChat)) {
          return;
        }

        const manualBody = String(msg.body || '').trim() || (msg.hasMedia ? '[Archivo enviado manualmente]' : '[Mensaje manual]');

        // Capa 1 CTWA: ignorar saludos automáticos de anuncios Clic a WhatsApp o mensajes de bienvenida automáticos
        const greetingCheck = await detectAutomatedOutboundGreeting(id, targetChat, msg, manualBody);
        if (greetingCheck.isAutomated) {
          console.log(`[SaaS Bot #${id}] 📣 Saludo automático de anuncio/bienvenida detectado en ${targetChat} (${greetingCheck.reason}) -> chat permanece en Auto.`);
          await logTenantMessage(id, targetChat, 'out', 'ad_greeting', manualBody);
          return;
        }

        const tenant = await getTenantById(id).catch(() => null);
        const pauseMins = tenant && tenant.human_pause_minutes !== undefined ? Number(tenant.human_pause_minutes) : 30;
        if (pauseMins > 0) {
          setChatPauseState(id, targetChat, pauseMins, 'human');
          if (!greetingCheck.hasRecentInbound) {
            recentColdHumanPauses.set(`${id}:${targetChat}`, Date.now());
          }
          console.log(`[SaaS Bot #${id}] 👤 Intervención humana detectada en ${targetChat} -> bot pausado ${pauseMins} min.`);
        }

        await logTenantMessage(id, targetChat, 'out', 'human', manualBody);
        if (manualBody && !manualBody.startsWith('[') && manualBody.length >= 18) {
          proposeLearningFromManualReply(id, { customerJid: targetChat, manualText: manualBody }).catch((learnErr) => {
            console.warn(`[SaaS Bot #${id}] Error en aprendizaje automático desde WhatsApp manual:`, learnErr.message);
          });
        }
      } catch (e) {
        console.warn(`[SaaS Bot #${id}] Error en listener message_create:`, e.message);
      }
    });

    await pool.query('UPDATE saas_bot_tenants SET wa_status = ? WHERE id = ?', ['CONNECTING', id]).catch(() => { });
    clearStartupWatchdog();
    const hasSavedSession = fs.existsSync(sessionDir);
    const watchdogMs = hasSavedSession ? 120000 : 75000;
    stateObj.startupWatchdog = setTimeout(async () => {
      stateObj.startupWatchdog = null;
      if (stateObj.manualStop || !stateObj.isStarting || stateObj.status !== 'CONNECTING') return;
      console.warn(`[SaaS Bot #${id}] ⏱️ Timeout iniciando WhatsApp Web (${Math.round(watchdogMs / 1000)}s sin QR/ready, intento ${attempt}/3). Limpiando bloqueos y reintentando...`);
      try { await client.destroy(); } catch { }
      cleanChromiumLocks(sessionDir);
      try {
        const [[tRow]] = await pool.query('SELECT last_connected_at FROM saas_bot_tenants WHERE id = ? LIMIT 1', [id]);
        if (!tRow?.last_connected_at) {
          fs.rmSync(sessionDir, { recursive: true, force: true });
        }
      } catch { }
      if (attempt < 3 && !stateObj.manualStop) {
        startTenantSession(id, { attempt: attempt + 1, forceRestart: true }).catch(() => { });
      } else {
        stateObj.isStarting = false;
        stateObj.status = 'DISCONNECTED';
        stateObj.lastError = 'No se pudo completar el arranque de WhatsApp Web a tiempo. Pulsa "Reiniciar conexión" e intenta de nuevo.';
        await pool.query('UPDATE saas_bot_tenants SET wa_status = ? WHERE id = ?', ['DISCONNECTED', id]).catch(() => { });
      }
    }, watchdogMs);

    client.initialize().catch(async (initErr) => {
      clearStartupWatchdog();
      clearAuthReadyInterval();
      const errMsg = initErr?.message || 'No se pudo iniciar WhatsApp Web';
      if (!stateObj.manualStop && attempt < 4 && !/auth_failure|LOGOUT/i.test(errMsg)) {
        console.warn(`[SaaS Bot #${id}] ⚠️ Error transitorio al iniciar (intento ${attempt}/4): ${errMsg}. Reintentando en 4s...`);
        stateObj.status = 'CONNECTING';
        stateObj.isStarting = true;
        stateObj.lastError = 'Reiniciando conexión con WhatsApp Web...';
        try { await client.destroy(); } catch { }
        await sleep(4000);
        if (!stateObj.manualStop) {
          startTenantSession(id, { attempt: attempt + 1, forceRestart: true }).catch(() => { });
        }
        return;
      }
      stateObj.isStarting = false;
      stateObj.status = 'DISCONNECTED';
      stateObj.lastError = errMsg;
      await pool.query('UPDATE saas_bot_tenants SET wa_status = ? WHERE id = ?', ['DISCONNECTED', id]).catch(() => { });
      console.error(`[SaaS Bot #${id}] Error en client.initialize():`, errMsg);
    });
  } catch (err) {
    clearStartupWatchdog();
    clearAuthReadyInterval();
    clearHealthInterval();
    stateObj.isStarting = false;
    stateObj.status = 'DISCONNECTED';
    stateObj.lastError = err.message;
    console.error(`[SaaS Bot #${id}] Error iniciando sesión whatsapp-web.js:`, err.message);
  }

  return getTenantSessionState(id);
}

async function disconnectTenantSession(tenantId) {
  const id = Number(tenantId);
  const mem = sessions.get(id);
  const sessionDir = getTenantSessionDir(id);
  const legacyDir = path.join(SESSIONS_ROOT, `tenant_${id}`);

  if (mem) {
    mem.manualStop = true;
    if (mem.startupWatchdog) {
      clearTimeout(mem.startupWatchdog);
      mem.startupWatchdog = null;
    }
    if (mem.authReadyInterval) {
      clearInterval(mem.authReadyInterval);
      mem.authReadyInterval = null;
    }
    if (mem.healthInterval) {
      clearInterval(mem.healthInterval);
      mem.healthInterval = null;
    }
    mem.status = 'DISCONNECTED';
    mem.qrDataUrl = null;
    if (mem.client) {
      try { await mem.client.logout(); } catch { }
      try { await mem.client.destroy(); } catch { }
    }
    sessions.delete(id);
  }

  try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch { }
  try { fs.rmSync(legacyDir, { recursive: true, force: true }); } catch { }
  await ensureSaasBotTables();
  await pool.query('UPDATE saas_bot_tenants SET wa_status = ?, wa_phone = NULL WHERE id = ?', ['DISCONNECTED', id]);
  return { status: 'DISCONNECTED', qrDataUrl: null, pairingCode: null, qrUpdatedAt: null, phone: null };
}

async function requestTenantPairingCode(tenantId, rawPhone) {
  const id = Number(tenantId);
  let cleanPhone = String(rawPhone || '').replace(/\D/g, '');
  if (cleanPhone.length === 10 && cleanPhone.startsWith('3')) {
    cleanPhone = `57${cleanPhone}`;
  }
  if (cleanPhone.length < 10) {
    throw new Error('Ingresa un número de WhatsApp válido (mínimo 10 dígitos, ej. 3001234567 o 573001234567).');
  }

  let mem = sessions.get(id);
  if (!mem || mem.status === 'DISCONNECTED' || !mem.client) {
    await startTenantSession(id);
    mem = sessions.get(id);
  }

  if (mem && mem.status === 'CONNECTED') {
    throw new Error('Tu WhatsApp ya está conectado.');
  }

  // Esperar hasta 45s a que WhatsApp Web alcance la pantalla de autenticación (QR_READY / PAIRING_CODE_READY)
  // antes de invocar requestPairingCode, evitando condiciones de carrera con Store/MasterKey (#56367).
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    mem = sessions.get(id);
    if (mem && mem.status === 'CONNECTED') {
      throw new Error('Tu WhatsApp ya está conectado.');
    }
    if (mem && mem.client && (mem.status === 'QR_READY' || mem.status === 'PAIRING_CODE_READY')) {
      break;
    }
    if (mem && mem.status === 'DISCONNECTED' && !mem.isStarting) {
      break;
    }
    await sleep(500);
  }

  mem = sessions.get(id);
  if (!mem || !mem.client || (mem.status !== 'QR_READY' && mem.status !== 'PAIRING_CODE_READY')) {
    throw new Error(mem?.lastError || 'WhatsApp Web aún está terminando de cargar. Espera unos segundos e intenta nuevamente.');
  }

  try {
    let code;
    try {
      code = await mem.client.requestPairingCode(cleanPhone);
    } catch (firstErr) {
      const firstMsg = firstErr?.message || String(firstErr);
      if (/Minified invariant|56367|Cannot read properties of undefined/i.test(firstMsg)) {
        await sleep(2500);
        code = await mem.client.requestPairingCode(cleanPhone);
      } else {
        throw firstErr;
      }
    }
    if (!code) {
      throw new Error('WhatsApp no devolvió código numérico en este intento.');
    }
    mem.pairingCode = String(code).trim();
    mem.qrDataUrl = null;
    mem.qrUpdatedAt = Date.now();
    mem.status = 'PAIRING_CODE_READY';
    mem.isStarting = false;
    mem.lastError = null;
    await pool.query('UPDATE saas_bot_tenants SET wa_status = ? WHERE id = ?', ['PAIRING_CODE_READY', id]).catch(() => { });
    console.log(`[SaaS Bot #${id}] 🔢 Código de vinculación generado para ${cleanPhone}: ${mem.pairingCode}`);
    return { pairingCode: mem.pairingCode, session: getTenantSessionState(id) };
  } catch (err) {
    let msg = err?.message || String(err);
    let serialized = '';
    try { serialized = JSON.stringify(err); } catch { }
    if (/Minified invariant|56367/i.test(msg)) {
      msg = 'WhatsApp Web todavía estaba terminando de iniciar (error interno temporal). Espera 5 segundos e intenta de nuevo, o usa el código QR.';
    } else if (msg === 't' || serialized.includes('rate-overlimit') || serialized.includes('429') || err?.name === 'CompanionHelloError') {
      msg = 'WhatsApp limitó temporalmente las solicitudes para este número (429). Espera 3 a 5 minutos o intenta con el código QR.';
    }
    mem.lastError = msg;
    throw new Error(msg);
  }
}

async function sendTenantAudioOrText(tenantId, targetPhone, { text, oggBuffer, durationSec = 5 } = {}) {
  const id = Number(tenantId);
  const mem = sessions.get(id);
  if (!mem || !mem.client || mem.status !== 'CONNECTED') {
    throw new Error('Tu WhatsApp no está conectado. Escanea el código QR primero.');
  }

  const digits = String(targetPhone || '').replace(/\D/g, '');
  if (digits.length < 10) {
    throw new Error('Número de destino inválido (mínimo 10 dígitos).');
  }
  const normalized = digits.length === 10 && digits.startsWith('3') ? `57${digits}` : digits;
  const numberId = await mem.client.getNumberId(normalized).catch(() => null);
  const chatId = numberId?._serialized || `${normalized}@c.us`;

  if (oggBuffer) {
    await sendHumanVoiceNote(mem.client, chatId, oggBuffer, durationSec);
    await logTenantMessage(id, chatId, 'out', 'audio', text || '[Nota de voz enviada]');
  } else if (text) {
    await sendHumanText(mem.client, chatId, text);
    await logTenantMessage(id, chatId, 'out', 'text', text);
  }
}

const manualFlowInFlight = new Set();
const recentManualFlowSends = new Map();

async function sendManualFlowToChat(tenantId, chatId, { audioIds = [], text = '' } = {}) {
  const id = Number(tenantId);
  const mem = sessions.get(id);
  if (!mem || !mem.client || mem.status !== 'CONNECTED') {
    throw new Error('Tu WhatsApp no está conectado. Vincula tu línea primero.');
  }

  const cleanIds = Array.isArray(audioIds) ? audioIds.map(Number).filter(n => n > 0) : [];
  const cleanText = String(text || '').trim();
  if (cleanIds.length === 0 && !cleanText) {
    throw new Error('Selecciona un audio/flujo o escribe un mensaje.');
  }

  // FIX Bug #28/#29: lock de concurrencia + deduplicación de 12s para evitar doble envío por doble clic o reintento de red
  const dedupKey = `${id}:${chatId}:${cleanIds.join(',')}:${cleanText}`;
  if (manualFlowInFlight.has(dedupKey)) {
    throw new Error('Ya hay un envío idéntico en progreso para este chat. Espera unos segundos.');
  }
  const lastSentAt = recentManualFlowSends.get(dedupKey);
  if (lastSentAt && (Date.now() - lastSentAt) < 12000) {
    throw new Error('Este audio/mensaje ya se envió hace menos de 12 segundos.');
  }
  manualFlowInFlight.add(dedupKey);
  try {

    let logSummary = '';
    let msgType = 'human';

    markProgrammaticOutbound(id, chatId, 25000);
    const replyJid = canonicalToReplyJidCache.get(`${id}:${chatId}`) || chatId;
    if (replyJid !== chatId) {
      markProgrammaticOutbound(id, replyJid, 25000);
    }

    if (cleanIds.length > 0) {
      const [rows] = await pool.query(
        `SELECT id, title, file_path, image_path, image_filename, followup_text
       FROM saas_bot_audios
       WHERE tenant_id = ? AND id IN (${cleanIds.map(() => '?').join(',')})`,
        [id, ...cleanIds]
      );
      const byId = new Map(rows.map(r => [Number(r.id), r]));
      const ordered = cleanIds.map(aid => byId.get(aid)).filter(Boolean);
      if (ordered.length === 0) {
        throw new Error('Audio o flujo no encontrado.');
      }

      const validAudioPaths = ordered.map(r => r.file_path).filter(p => p && fs.existsSync(p));
      if (validAudioPaths.length > 0) {
        const built = await elevenLabsService.buildFreshWhatsAppVoiceNoteFromFiles(
          validAudioPaths,
          { pauseMs: 350 }
        );
        try {
          await sendHumanVoiceNote(mem.client, replyJid, built.oggBuffer, built.durationSec);
        } catch (voiceErr) {
          throw new Error(`No se pudo entregar la nota de voz por WhatsApp (${voiceErr.message}).`);
        }
        logSummary = `[Envío rápido: ${ordered.map(r => r.title).join(' + ')} (${built.durationSec}s)]`;
      } else {
        logSummary = `[Envío rápido: ${ordered.map(r => r.title).join(' + ')}]`;
      }
      msgType = 'manual_flow';

      const sentFollowups = new Set();
      for (const item of ordered) {
        const followup = item.followup_text ? String(item.followup_text).trim() : '';
        if (item.image_path && fs.existsSync(item.image_path)) {
          await sendHumanImage(mem.client, replyJid, item.image_path, followup);
          logSummary += `\n[Imagen: ${item.image_filename || 'adjunta'}]`;
          if (followup) {
            logSummary += `\n${followup}`;
            sentFollowups.add(followup);
          }
        } else if (followup && !sentFollowups.has(followup)) {
          await sleep(randomBetween(900, 1700));
          await sendHumanText(mem.client, replyJid, followup);
          logSummary += `\n${followup}`;
          sentFollowups.add(followup);
        }
      }
    }

    if (cleanText) {
      if (cleanIds.length > 0) await sleep(randomBetween(800, 1500));
      await sendHumanText(mem.client, replyJid, cleanText);
      logSummary = logSummary ? `${logSummary}\n${cleanText}` : cleanText;
    }

    const tenant = await getTenantById(id).catch(() => null);
    const pauseMins = tenant && tenant.human_pause_minutes !== undefined ? Number(tenant.human_pause_minutes) : 30;
    if (pauseMins > 0) {
      setChatPauseState(id, chatId, pauseMins, 'manual');
    }

    await logTenantMessage(id, chatId, 'out', msgType, logSummary);
    if (cleanText && cleanText.length >= 18) {
      proposeLearningFromManualReply(id, { customerJid: chatId, manualText: cleanText }).catch((learnErr) => {
        console.warn(`[SaaS Bot #${id}] Error en aprendizaje automático desde respuesta manual:`, learnErr.message);
      });
    }
    recentManualFlowSends.set(dedupKey, Date.now());
    return { sent: true, summary: logSummary, pauseState: getChatPauseState(id, chatId) };
  } finally {
    manualFlowInFlight.delete(dedupKey);
  }
}

async function autoRestoreSavedSessions() {
  try {
    await ensureSaasBotTables();
    const [rows] = await pool.query(
      "SELECT id FROM saas_bot_tenants WHERE status = 'active' AND (wa_status = 'CONNECTED' OR (wa_status = 'CONNECTING' AND last_connected_at IS NOT NULL)) ORDER BY id ASC"
    );
    if (!rows || rows.length === 0) return;

    // Esperar 20s para que el navegador principal de Whatbot estabilice su arranque antes de restaurar clientes SaaS
    await sleep(20000);

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const sessionDir = getTenantSessionDir(row.id);
      if (fs.existsSync(sessionDir)) {
        console.log(`[SaaS Bot] 🔄 Restaurando sesión WhatsApp Web guardada del cliente #${row.id}...`);
        startTenantSession(row.id).catch(err => {
          console.warn(`[SaaS Bot] No se pudo restaurar cliente #${row.id}:`, err.message);
        });
        if (i < rows.length - 1) {
          await sleep(15000);
        }
      } else {
        console.warn(`[SaaS Bot] ⚠️ Cliente #${row.id} sin carpeta de sesión en disco; marcando DISCONNECTED para evitar bloqueo en CONNECTING.`);
        await pool.query('UPDATE saas_bot_tenants SET wa_status = ? WHERE id = ?', ['DISCONNECTED', row.id]).catch(() => { });
      }
    }
  } catch (err) {
    console.warn('[SaaS Bot] Error restaurando sesiones guardadas:', err.message);
  }
}

async function gracefulShutdownAllSessions() {
  const tasks = [];
  for (const [id, stateObj] of sessions.entries()) {
    if (!stateObj) continue;
    stateObj.manualStop = true;
    try { if (stateObj.authReadyInterval) clearInterval(stateObj.authReadyInterval); } catch (_) { }
    try { if (stateObj.healthInterval) clearInterval(stateObj.healthInterval); } catch (_) { }
    stateObj.authReadyInterval = null;
    stateObj.healthInterval = null;

    if (stateObj.client && typeof stateObj.client.destroy === 'function') {
      tasks.push(
        Promise.race([
          stateObj.client.destroy().catch(() => { }),
          new Promise(resolve => setTimeout(resolve, 9000))
        ]).then(() => {
          console.log(`🛑 [SaaS Bot #${id}] Chromium cerrado ordenadamente (IndexedDB preservada).`);
        })
      );
    }
  }
  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

/**
 * Analiza una duda o propuesta de ajuste de mejora usando la sesión oficial de Antigravity CLI (agy),
 * respondiendo al cliente en lenguaje cercano y práctico (sin tecnicismos) y clasificando internamente
 * si aplica solo a la capa del cliente o a la clase madre.
 */
async function analyzeTenantImprovement(tenant, { messageLog = null, previousInMsg = null, activeAudios = [], clientQuestion = '' } = {}) {
  const audioCatalog = activeAudios.length > 0
    ? activeAudios.map(a => `- ID ${a.id} | "${a.title}" (${a.duration_sec || 5}s) | Cuándo usarlo: ${a.trigger_description}`).join('\n')
    : '(El cliente aún no tiene audios pregrabados configurados)';

  const [lastConvRows] = await pool.query(
    "SELECT agy_conversation_id FROM saas_bot_improvements WHERE tenant_id = ? AND agy_conversation_id IS NOT NULL ORDER BY id DESC LIMIT 1",
    [tenant.id]
  );
  const prevAgyConvId = lastConvRows.length > 0 ? lastConvRows[0].agy_conversation_id : null;

  const systemInstruction = 'Eres el asistente consultor de Sheerit Bot Studio conectado con el motor de mejora continua. Analizas comportamientos de bots de WhatsApp para explicar de forma amable y CERO técnica por qué el bot actuó así y qué ajuste práctico conviene hacer.';

  const prompt = `Analiza esta duda o solicitud de ajuste de mejora de un cliente de Sheerit Bot Studio.

DATOS DEL NEGOCIO:
- Negocio: ${tenant.business_name} (${tenant.owner_name})
- Descripción: ${tenant.business_description || 'No especificada'}
- Instrucciones actuales (system_prompt): ${tenant.system_prompt || '(vacío)'}
- Base de conocimiento: ${tenant.knowledge_base || '(vacía)'}

BIBLIOTECA DE AUDIOS DEL CLIENTE:
${audioCatalog}

CONVERSACIÓN ESPECÍFICA CONSULTADA:
- Mensaje del cliente final: ${previousInMsg?.body || '(consulta general sin mensaje específico)'}
- Respuesta enviada por el bot: ${messageLog?.body || '(no aplica)'}
- Motivo interno registrado: ${messageLog?.decision_meta ? JSON.stringify(messageLog.decision_meta) : 'sin traza previa'}

PREGUNTA O MEJORA QUE PIDE EL DUEÑO DEL BOT:
"${clientQuestion}"

REGLAS CRÍTICAS DE RESPUESTA:
1. "explanation_plain" y "practical_proposal" son PARA EL CLIENTE FINAL (dueño del negocio):
   - Tono positivo, cercano, práctico y **100% libre de palabras técnicas** (prohibido hablar de prompts, JSON, regex, tokens, Baileys, Puppeteer, API, backend, base de datos, etc.).
   - Si el cliente preguntó "¿por qué envió este audio o esta respuesta?", explica claramente qué frase o contexto del cliente activó ese audio/respuesta y cómo evitar confusiones si quiere cambiarlo.
2. Clasifica "scope":
   - "tenant_config": si se resuelve ajustando las reglas del negocio o cuándo usar un audio específico de su biblioteca.
   - "core_engine": solo si requiere cambiar el motor general del sistema para todos los clientes (por ejemplo: reproducir o transcribir notas de voz entrantes de clientes finales, manejo global de tiempos de espera, formato de archivos o fallos del motor).
3. Si "scope" es "tenant_config" y aplica un ajuste:
   - Pon en "proposed_prompt_addition" una regla breve y clara en español para agregar a las instrucciones de su bot (si es solo una pregunta explicativa sin cambios necesarios, déjalo vacío "").
   - Si conviene ajustar la descripción de cuándo usar uno de sus audios, indica "proposed_audio_id" (número exacto del ID de su lista, o null) y "proposed_audio_trigger" (la nueva descripción clara de cuándo usarlo).
4. Si "scope" es "core_engine" (automejora de código/motor en el servidor):
   - TÚ (Antigravity CLI, quien desarrolla estas mejoras con el administrador) debes cotizarla en pesos colombianos (COP) de forma justa y accesible para que el cliente la cubra con su Bolsa de Automejoras prepagada (recarga mínima $50.000 COP; la mejora queda permanente en su bot sin subir su mensualidad):
     * "quote_tier": "S" ($10.000 - $15.000 COP: ajuste visual, filtro o botón simple), "M" ($20.000 - $25.000 COP: nueva función interna como multi-audio o reglas de UI), "L" ($30.000 - $45.000 COP: integración externa como bot de Telegram, webhooks o flujos complejos).
     * "quoted_price_cop": entero múltiplo de 5000 entre 10000 y 45000 (pon 0 si scope es "tenant_config").
     * "quote_reason": 1 frase clara en español sencillo explicando qué se desarrolla y aclarando que queda permanente en su software sin aumentar su plan mensual.

Responde ÚNICAMENTE con un objeto JSON válido con esta estructura exacta:
{
  "explanation_plain": "...",
  "scope": "tenant_config",
  "practical_proposal": "...",
  "proposed_prompt_addition": "...",
  "proposed_audio_id": null,
  "proposed_audio_trigger": "",
  "quote_tier": null,
  "quoted_price_cop": 0,
  "quote_reason": "",
  "technical_summary": "Resumen técnico breve para el equipo de Sheerit General."
}`;

  let parsed = null;
  let agyConvId = prevAgyConvId || null;

  try {
    const rawAgy = await callAgyCli(prompt, systemInstruction, prevAgyConvId, { timeoutMs: 45000 });
    if (rawAgy) {
      const extracted = extractJsonFromAgyOutput(rawAgy);
      if (extracted && (extracted.explanation_plain || extracted.practical_proposal)) {
        parsed = extracted;
        if (extracted.conversationId) agyConvId = extracted.conversationId;
      }
    }
  } catch (agyErr) {
    console.warn('[SaaS Improvement] Falló llamada a agy, usando fallback LLM:', agyErr.message);
  }

  if (!parsed) {
    const rawLlm = await callLlmCompletion(
      [
        { role: 'system', content: systemInstruction },
        { role: 'user', content: prompt }
      ],
      { temperature: 0.3, maxTokens: 900, jsonMode: true, tenantId: tenant.id, source: 'improvement' }
    );
    const cleaned = rawLlm.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    parsed = JSON.parse(cleaned);
  }

  const validAudioIds = new Set(activeAudios.map(a => Number(a.id)));
  const candidateAudioId = parsed.proposed_audio_id ? Number(parsed.proposed_audio_id) : null;
  const safeAudioId = candidateAudioId && validAudioIds.has(candidateAudioId) ? candidateAudioId : null;
  const finalScope = parsed.scope === 'core_engine' ? 'core_engine' : 'tenant_config';
  let quotedPriceCop = finalScope === 'core_engine' ? Math.round(Number(parsed.quoted_price_cop || 0)) : 0;
  let quoteTier = finalScope === 'core_engine' && parsed.quote_tier ? String(parsed.quote_tier).trim().toUpperCase().slice(0, 16) : null;
  let quoteReason = finalScope === 'core_engine' ? String(parsed.quote_reason || '').trim().slice(0, 255) : '';
  if (finalScope === 'core_engine' && quotedPriceCop <= 0) {
    quotedPriceCop = 20000;
    quoteTier = quoteTier || 'M';
    quoteReason = quoteReason || 'Desarrollo de automejora a medida en el motor de tu bot; queda permanente sin subir tu mensualidad.';
  }

  return {
    explanation_plain: String(parsed.explanation_plain || 'Revisamos tu consulta y analizamos cómo respondió tu bot según tus instrucciones actuales.').trim(),
    scope: finalScope,
    practical_proposal: String(parsed.practical_proposal || 'Podemos reforzar esta indicación en la configuración de tu bot para mayor precisión.').trim(),
    proposed_prompt_addition: String(parsed.proposed_prompt_addition || '').trim(),
    proposed_audio_id: safeAudioId,
    proposed_audio_trigger: safeAudioId ? String(parsed.proposed_audio_trigger || '').trim() : '',
    quoted_price_cop: quotedPriceCop,
    quote_tier: quoteTier,
    quote_reason: quoteReason,
    technical_summary: String(parsed.technical_summary || '').trim(),
    agy_conversation_id: agyConvId
  };
}

const MIN_IMPROVEMENT_RECHARGE_COP = 0;
const COT_OFFSET_MS = 5 * 60 * 60 * 1000;

function toBogotaClock(date = new Date()) {
  const shifted = new Date(date.getTime() - COT_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    dayOfMonth: shifted.getUTCDate(),
    dayOfWeek: shifted.getUTCDay(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes()
  };
}

function fromBogotaClock({ year, month, dayOfMonth, hour, minute }) {
  return new Date(Date.UTC(year, month, dayOfMonth, hour, minute, 0, 0) + COT_OFFSET_MS);
}

function computeHumanQuoteVisibleAt(now = new Date()) {
  const bog = toBogotaClock(now);
  const totalMin = bog.hour * 60 + bog.minute;
  const isWorkDay = bog.dayOfWeek >= 1 && bog.dayOfWeek <= 6; // Lun-Sáb

  // En horario hábil (08:00 a 18:35 COT): demora natural de 15 a 28 min
  if (isWorkDay && totalMin >= 8 * 60 && totalMin <= 18 * 60 + 35) {
    const delayMin = 15 + Math.floor(Math.random() * 14);
    return new Date(now.getTime() + delayMin * 60 * 1000);
  }

  // Fuera de horario hábil: revelar el siguiente bloque hábil (08:25 a 09:05 COT)
  let cursor = new Date(Date.UTC(bog.year, bog.month, bog.dayOfMonth, 0, 0, 0, 0));
  if (!(isWorkDay && totalMin < 8 * 60)) {
    cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000);
  }
  while (cursor.getUTCDay() === 0) {
    cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000);
  }
  const extraMin = Math.floor(Math.random() * 41);
  return fromBogotaClock({
    year: cursor.getUTCFullYear(),
    month: cursor.getUTCMonth(),
    dayOfMonth: cursor.getUTCDate(),
    hour: 8,
    minute: 25 + extraMin
  });
}

function computeHumanEstimatedDeliveryAt(tier = 'M', now = new Date()) {
  const normTier = String(tier || 'M').trim().toUpperCase();
  const workHours = normTier === 'S' ? 3 : normTier === 'L' ? 14 : 6;
  let remainingMinutes = workHours * 60;

  let cursor = new Date(now.getTime());
  let guard = 0;
  while (remainingMinutes > 0 && guard < 2000) {
    guard++;
    const c = toBogotaClock(cursor);
    const mins = c.hour * 60 + c.minute;
    const isWorkDay = c.dayOfWeek >= 1 && c.dayOfWeek <= 6;

    if (!isWorkDay || mins >= 19 * 60) {
      const nextDay = new Date(Date.UTC(c.year, c.month, c.dayOfMonth, 0, 0, 0, 0) + 24 * 60 * 60 * 1000);
      cursor = fromBogotaClock({
        year: nextDay.getUTCFullYear(),
        month: nextDay.getUTCMonth(),
        dayOfMonth: nextDay.getUTCDate(),
        hour: 8,
        minute: 0
      });
      continue;
    }

    if (mins < 8 * 60) {
      cursor = fromBogotaClock({
        year: c.year,
        month: c.month,
        dayOfMonth: c.dayOfMonth,
        hour: 8,
        minute: 0
      });
      continue;
    }

    const step = Math.min(15, remainingMinutes, 19 * 60 - mins);
    cursor = new Date(cursor.getTime() + step * 60 * 1000);
    remainingMinutes -= step;
  }

  return cursor;
}

function sanitizeImprovementForTenant(imp) {
  if (!imp) return imp;
  const visibleAtMs = imp.quote_visible_at ? new Date(imp.quote_visible_at).getTime() : 0;
  const isHiddenPendingQuote =
    (imp.scope === 'core_engine' || imp.status === 'escalated_core') &&
    imp.status === 'proposed' &&
    imp.billing_status !== 'paid' &&
    visibleAtMs > Date.now();

  if (isHiddenPendingQuote) {
    return {
      ...imp,
      quote_pending_review: true,
      quoted_price_cop: 0,
      quote_tier: null,
      quote_reason: null,
      practical_proposal: null,
      explanation_plain:
        'Hemos recibido tu solicitud en el equipo de ingeniería de Sheerit. Estamos revisando la viabilidad técnica y preparando tu cotización.'
    };
  }
  return {
    ...imp,
    quote_pending_review: false
  };
}

async function rechargeTenantImprovementCredits(tenantId, amountCop, description = '', createdBy = 'admin', allowBelowMin = true) {
  await ensureSaasBotTables();
  const numAmount = Math.round(Number(amountCop || 0));
  if (!numAmount || numAmount <= 0) {
    throw new Error('El monto de recarga debe ser mayor a $0 COP.');
  }
  if (!allowBelowMin && MIN_IMPROVEMENT_RECHARGE_COP > 0 && numAmount < MIN_IMPROVEMENT_RECHARGE_COP) {
    throw new Error(`El monto mínimo de recarga es $${MIN_IMPROVEMENT_RECHARGE_COP.toLocaleString('es-CO')} COP.`);
  }

  const tenant = await getTenantById(tenantId);
  if (!tenant) throw new Error('Cuenta SaaS no encontrada.');

  await pool.query(
    'UPDATE saas_bot_tenants SET improvement_credits_cop = COALESCE(improvement_credits_cop, 0) + ? WHERE id = ?',
    [numAmount, tenant.id]
  );

  const updated = await getTenantById(tenant.id);
  const newBalance = Math.round(Number(updated?.improvement_credits_cop || 0));
  const ledgerType = 'recharge';
  const desc = String(description || '').trim() || `Saldo opcional para mejoras (+$${numAmount.toLocaleString('es-CO')} COP)`;

  const [ledIns] = await pool.query(
    `INSERT INTO saas_bot_credit_ledger (tenant_id, type, amount_cop, balance_after, improvement_id, description, created_by)
     VALUES (?, ?, ?, ?, NULL, ?, ?)`,
    [tenant.id, ledgerType, numAmount, newBalance, desc.slice(0, 255), String(createdBy || 'admin').slice(0, 120)]
  );

  return {
    tenant: sanitizeTenant(updated),
    balance: newBalance,
    amount_cop: numAmount,
    ledger_id: ledIns.insertId
  };
}

async function quoteTenantImprovement(improvementId, { quoted_price_cop, quote_tier = 'M', quote_reason = '' } = {}) {
  await ensureSaasBotTables();
  const id = Number(improvementId);
  const [rows] = await pool.query('SELECT * FROM saas_bot_improvements WHERE id = ? LIMIT 1', [id]);
  if (rows.length === 0) throw new Error('Ajuste de mejora no encontrado.');
  const imp = rows[0];

  const price = Math.max(0, Math.round(Number(quoted_price_cop || 0)));
  const tier = price > 0 ? String(quote_tier || 'M').trim().toUpperCase().slice(0, 16) : null;
  const reason = String(quote_reason || '').trim().slice(0, 255);
  const nextBillingStatus = imp.billing_status === 'paid'
    ? 'paid'
    : (price > 0 ? 'quoted' : 'free');

  await pool.query(
    `UPDATE saas_bot_improvements
     SET quoted_price_cop = ?, quote_tier = ?, quote_reason = ?, billing_status = ?
     WHERE id = ?`,
    [price, tier, reason || null, nextBillingStatus, id]
  );

  const [updatedRows] = await pool.query(
    `SELECT id, tenant_id, message_log_id, customer_jid, incoming_text, bot_reply, client_question,
            explanation_plain, scope, practical_proposal, proposed_prompt_addition,
            proposed_audio_id, proposed_audio_trigger, quoted_price_cop, quote_tier, quote_reason,
            billing_status, paid_at, quote_visible_at, estimated_delivery_at, status, applied_at, reverted_at, created_at
     FROM saas_bot_improvements WHERE id = ? LIMIT 1`,
    [id]
  );
  return updatedRows[0];
}

async function acceptTenantImprovement(tenantId, improvementId) {
  await ensureSaasBotTables();
  const [rows] = await pool.query(
    'SELECT * FROM saas_bot_improvements WHERE id = ? AND tenant_id = ? LIMIT 1',
    [Number(improvementId), Number(tenantId)]
  );
  if (rows.length === 0) throw new Error('Ajuste de mejora no encontrado.');
  const imp = rows[0];

  if (imp.status === 'applied' || imp.status === 'queued_restart') {
    return { improvement: imp };
  }

  await pool.query(
    "UPDATE saas_bot_improvements SET status = 'accepted' WHERE id = ? AND tenant_id = ?",
    [imp.id, Number(tenantId)]
  );

  const [updatedRows] = await pool.query(
    `SELECT id, tenant_id, message_log_id, customer_jid, incoming_text, bot_reply, client_question,
            explanation_plain, scope, practical_proposal, proposed_prompt_addition,
            proposed_audio_id, proposed_audio_trigger, quoted_price_cop, quote_tier, quote_reason,
            billing_status, paid_at, quote_visible_at, estimated_delivery_at, status, applied_at, reverted_at, created_at
     FROM saas_bot_improvements WHERE id = ? LIMIT 1`,
    [imp.id]
  );
  return { improvement: sanitizeImprovementForTenant(updatedRows[0]) };
}

async function applyTenantImprovement(tenantId, improvementId, { waClient = null } = {}) {
  await ensureSaasBotTables();
  const [rows] = await pool.query(
    'SELECT * FROM saas_bot_improvements WHERE id = ? AND tenant_id = ? LIMIT 1',
    [Number(improvementId), Number(tenantId)]
  );
  if (rows.length === 0) throw new Error('Ajuste de mejora no encontrado.');
  const imp = rows[0];

  const tenant = await getTenantById(tenantId);
  if (!tenant) throw new Error('Cuenta no encontrada.');

  if (imp.scope === 'core_engine' || imp.status === 'escalated_core') {
    const price = Math.round(Number(imp.quoted_price_cop || 0));
    let paidNow = false;
    let newCreditBalance = Math.round(Number(tenant.improvement_credits_cop || 0));
    const estDelivery = computeHumanEstimatedDeliveryAt(imp.quote_tier || 'M');

    if (price > 0 && imp.billing_status !== 'paid') {
      if (newCreditBalance < price) {
        const err = new Error(
          `Tu saldo opcional actual es de $${newCreditBalance.toLocaleString('es-CO')} COP y esta mejora cuesta $${price.toLocaleString('es-CO')} COP. Puedes pagar directamente el valor exacto de esta mejora o cargar saldo opcional del monto que prefieras.`
        );
        err.code = 'INSUFFICIENT_CREDITS';
        err.availableCredits = newCreditBalance;
        err.requiredCredits = price;
        throw err;
      }

      newCreditBalance -= price;
      await pool.query(
        'UPDATE saas_bot_tenants SET improvement_credits_cop = ? WHERE id = ?',
        [newCreditBalance, tenant.id]
      );
      await pool.query(
        `INSERT INTO saas_bot_credit_ledger (tenant_id, type, amount_cop, balance_after, improvement_id, description, created_by)
         VALUES (?, 'deduction', ?, ?, ?, ?, ?)`,
        [
          tenant.id,
          -price,
          newCreditBalance,
          imp.id,
          `Automejora #${imp.id} (${imp.quote_tier || 'M'}): ${String(imp.client_question || '').slice(0, 140)}`,
          tenant.email
        ]
      );
      await pool.query(
        "UPDATE saas_bot_improvements SET billing_status = 'paid', paid_at = NOW(), status = 'queued_restart', applied_at = NOW(), estimated_delivery_at = ? WHERE id = ? AND tenant_id = ?",
        [estDelivery, imp.id, tenant.id]
      );
      paidNow = true;
    } else if (imp.status !== 'queued_restart') {
      await pool.query(
        "UPDATE saas_bot_improvements SET status = 'queued_restart', applied_at = NOW(), estimated_delivery_at = COALESCE(estimated_delivery_at, ?) WHERE id = ? AND tenant_id = ?",
        [estDelivery, imp.id, tenant.id]
      );
    }

    if (waClient && typeof waClient.sendMessage === 'function' && (paidNow || imp.status !== 'queued_restart')) {
      const estStr = estDelivery.toLocaleString('es-CO', { timeZone: 'America/Bogota', dateStyle: 'short', timeStyle: 'short' });
      const queueMsg = paidNow
        ? `💰✨ *[AUTOMEJORA PAGADA CON SALDO #${imp.id}]*\n\n` +
        `🏢 *Negocio:* ${tenant.business_name} (${tenant.owner_name})\n` +
        `💵 *Descontado de su saldo:* $${price.toLocaleString('es-CO')} COP (Nivel ${imp.quote_tier || 'M'})\n` +
        `💼 *Saldo restante:* $${newCreditBalance.toLocaleString('es-CO')} COP\n` +
        `🕒 *Entrega estimada cliente:* ${estStr}\n` +
        `💬 *Solicitud:* "${String(imp.client_question || '').slice(0, 220)}"\n` +
        `✅ *Estado:* ¡Pagada y aprobada por el cliente! En desarrollo.\n` +
        `🔗 *Sesión agy:* ${imp.agy_conversation_id || 'sin sesión'}`
        : `⏳ *[MEJORA EN FILA PARA DESARROLLO #${imp.id}]*\n\n` +
        `🏢 *Negocio:* ${tenant.business_name} (${tenant.owner_name})\n` +
        `🕒 *Entrega estimada:* ${estStr}\n` +
        `💬 *Solicitud:* "${String(imp.client_question || '').slice(0, 220)}"\n` +
        `⚙️ *Estado:* Aceptada por el cliente y puesta en fila (NO se reinició el servidor global).\n` +
        `🔗 *Sesión agy:* ${imp.agy_conversation_id || 'sin sesión'}`;
      waClient.sendMessage('120363102144405222@g.us', queueMsg, { sendSeen: false }).catch(() => { });
    }

    const updatedTenant = await getTenantById(tenant.id);
    const [updatedQueuedRows] = await pool.query(
      `SELECT id, tenant_id, message_log_id, customer_jid, incoming_text, bot_reply, client_question,
              explanation_plain, scope, practical_proposal, proposed_prompt_addition,
              proposed_audio_id, proposed_audio_trigger, quoted_price_cop, quote_tier, quote_reason,
              billing_status, paid_at, quote_visible_at, estimated_delivery_at, status, applied_at, reverted_at, created_at
       FROM saas_bot_improvements WHERE id = ? LIMIT 1`,
      [imp.id]
    );
    return {
      improvement: sanitizeImprovementForTenant(updatedQueuedRows[0]),
      tenant: updatedTenant,
      queuedForRestart: true,
      paidNow,
      paidPrice: paidNow ? price : 0,
      newCreditBalance
    };
  }

  if (imp.status === 'applied') {
    throw new Error('Este ajuste ya está aplicado en tu bot.');
  }

  let prevAudioTrigger = null;
  if (imp.proposed_audio_id) {
    const [aRows] = await pool.query(
      'SELECT id, trigger_description FROM saas_bot_audios WHERE id = ? AND tenant_id = ? LIMIT 1',
      [imp.proposed_audio_id, tenant.id]
    );
    if (aRows.length > 0) prevAudioTrigger = aRows[0].trigger_description;
  }

  const snapshot = {
    system_prompt: tenant.system_prompt || '',
    audio_id: imp.proposed_audio_id || null,
    audio_trigger_description: prevAudioTrigger
  };

  if (imp.proposed_prompt_addition && String(imp.proposed_prompt_addition).trim()) {
    const addition = `[Ajuste #${imp.id}] ${String(imp.proposed_prompt_addition).trim()}`;
    const nextPrompt = tenant.system_prompt && tenant.system_prompt.trim()
      ? `${tenant.system_prompt.trim()}\n\n${addition}`
      : addition;
    await pool.query('UPDATE saas_bot_tenants SET system_prompt = ? WHERE id = ?', [nextPrompt, tenant.id]);
  }

  if (imp.proposed_audio_id && imp.proposed_audio_trigger && String(imp.proposed_audio_trigger).trim()) {
    await pool.query(
      'UPDATE saas_bot_audios SET trigger_description = ? WHERE id = ? AND tenant_id = ?',
      [String(imp.proposed_audio_trigger).trim(), imp.proposed_audio_id, tenant.id]
    );
  }

  // Recargar únicamente la instancia de chats en memoria de este cliente sin reiniciar el servidor global
  const tenantPrefix = `${tenant.id}:`;
  for (const key of chatHistories.keys()) {
    if (String(key).startsWith(tenantPrefix)) {
      chatHistories.delete(key);
    }
  }

  await pool.query(
    "UPDATE saas_bot_improvements SET status = 'applied', applied_at = NOW(), previous_snapshot = ? WHERE id = ?",
    [JSON.stringify(snapshot), imp.id]
  );

  const [updatedImpRows] = await pool.query(
    `SELECT id, tenant_id, message_log_id, customer_jid, incoming_text, bot_reply, client_question,
            explanation_plain, scope, practical_proposal, proposed_prompt_addition,
            proposed_audio_id, proposed_audio_trigger, quoted_price_cop, quote_tier, quote_reason,
            billing_status, paid_at, quote_visible_at, estimated_delivery_at, status, applied_at, reverted_at, created_at
     FROM saas_bot_improvements WHERE id = ? LIMIT 1`,
    [imp.id]
  );
  const updatedTenant = await getTenantById(tenant.id);
  return { improvement: sanitizeImprovementForTenant(updatedImpRows[0]), tenant: updatedTenant, queuedForRestart: false };
}

async function markImprovementDirectPaid(improvementId, { amountCop, description = '', createdBy = 'admin', waClient = null } = {}) {
  await ensureSaasBotTables();
  const id = Number(improvementId);
  const [rows] = await pool.query('SELECT * FROM saas_bot_improvements WHERE id = ? LIMIT 1', [id]);
  if (rows.length === 0) throw new Error('Ajuste de mejora no encontrado.');
  const imp = rows[0];

  const tenant = await getTenantById(imp.tenant_id);
  if (!tenant) throw new Error('Cuenta SaaS no encontrada.');

  const price = Math.max(0, Math.round(Number(amountCop || imp.quoted_price_cop || 0)));
  const estDelivery = computeHumanEstimatedDeliveryAt(imp.quote_tier || 'M');
  const currentBalance = Math.round(Number(tenant.improvement_credits_cop || 0));

  await pool.query(
    `UPDATE saas_bot_improvements
     SET billing_status = 'paid',
         paid_at = NOW(),
         status = 'queued_restart',
         applied_at = NOW(),
         quote_visible_at = COALESCE(quote_visible_at, NOW()),
         estimated_delivery_at = ?
     WHERE id = ?`,
    [estDelivery, imp.id]
  );

  const desc = String(description || '').trim() || `Pago directo Automejora #${imp.id} (${imp.quote_tier || 'M'})`;
  await pool.query(
    `INSERT INTO saas_bot_credit_ledger (tenant_id, type, amount_cop, balance_after, improvement_id, description, created_by)
     VALUES (?, 'direct_payment', ?, ?, ?, ?, ?)`,
    [tenant.id, price, currentBalance, imp.id, desc.slice(0, 255), String(createdBy || 'admin').slice(0, 120)]
  );

  if (waClient && typeof waClient.sendMessage === 'function') {
    const estStr = estDelivery.toLocaleString('es-CO', { timeZone: 'America/Bogota', dateStyle: 'short', timeStyle: 'short' });
    const msg =
      `💳✅ *[PAGO DIRECTO AUTOMEJORA #${imp.id}]*\n\n` +
      `🏢 *Negocio:* ${tenant.business_name} (${tenant.owner_name})\n` +
      `💵 *Monto pagado:* $${price.toLocaleString('es-CO')} COP (Nivel ${imp.quote_tier || 'M'})\n` +
      `🕒 *Entrega estimada:* ${estStr} (Lun–Sáb 8 AM–7 PM)\n` +
      `💬 *Solicitud:* "${String(imp.client_question || '').slice(0, 220)}"\n` +
      `🔗 *Sesión agy:* ${imp.agy_conversation_id || 'sin sesión'}`;
    waClient.sendMessage('120363102144405222@g.us', msg, { sendSeen: false }).catch(() => { });
  }

  const [updatedRows] = await pool.query(
    `SELECT id, tenant_id, message_log_id, customer_jid, incoming_text, bot_reply, client_question,
            explanation_plain, scope, practical_proposal, proposed_prompt_addition,
            proposed_audio_id, proposed_audio_trigger, quoted_price_cop, quote_tier, quote_reason,
            billing_status, paid_at, quote_visible_at, estimated_delivery_at, status, applied_at, reverted_at, created_at
     FROM saas_bot_improvements WHERE id = ? LIMIT 1`,
    [imp.id]
  );
  return {
    improvement: updatedRows[0],
    tenant: sanitizeTenant(tenant),
    amount_cop: price,
    estimated_delivery_at: estDelivery
  };
}

async function publishImprovementQuoteNow(improvementId) {
  await ensureSaasBotTables();
  const id = Number(improvementId);
  const [rows] = await pool.query('SELECT * FROM saas_bot_improvements WHERE id = ? LIMIT 1', [id]);
  if (rows.length === 0) throw new Error('Ajuste de mejora no encontrado.');
  await pool.query('UPDATE saas_bot_improvements SET quote_visible_at = NOW() WHERE id = ?', [id]);
  const [updatedRows] = await pool.query(
    `SELECT id, tenant_id, message_log_id, customer_jid, incoming_text, bot_reply, client_question,
            explanation_plain, scope, practical_proposal, proposed_prompt_addition,
            proposed_audio_id, proposed_audio_trigger, quoted_price_cop, quote_tier, quote_reason,
            billing_status, paid_at, quote_visible_at, estimated_delivery_at, status, applied_at, reverted_at, created_at
     FROM saas_bot_improvements WHERE id = ? LIMIT 1`,
    [id]
  );
  return updatedRows[0];
}

async function revertTenantImprovement(tenantId, improvementId) {
  await ensureSaasBotTables();
  const [rows] = await pool.query(
    'SELECT * FROM saas_bot_improvements WHERE id = ? AND tenant_id = ? LIMIT 1',
    [Number(improvementId), Number(tenantId)]
  );
  if (rows.length === 0) throw new Error('Ajuste de mejora no encontrado.');
  const imp = rows[0];

  if (imp.status !== 'applied') {
    throw new Error('Solo puedes deshacer ajustes que estén actualmente aplicados.');
  }

  let snapshot = null;
  try {
    snapshot = imp.previous_snapshot ? JSON.parse(imp.previous_snapshot) : null;
  } catch { }

  if (!snapshot) {
    throw new Error('No se encontró el respaldo previo para deshacer este ajuste.');
  }

  if (typeof snapshot.system_prompt === 'string') {
    await pool.query('UPDATE saas_bot_tenants SET system_prompt = ? WHERE id = ?', [snapshot.system_prompt, tenantId]);
  }

  if (snapshot.audio_id && typeof snapshot.audio_trigger_description === 'string') {
    await pool.query(
      'UPDATE saas_bot_audios SET trigger_description = ? WHERE id = ? AND tenant_id = ?',
      [snapshot.audio_trigger_description, snapshot.audio_id, tenantId]
    );
  }

  await pool.query(
    "UPDATE saas_bot_improvements SET status = 'reverted', reverted_at = NOW() WHERE id = ?",
    [imp.id]
  );

  const [updatedImpRows] = await pool.query(
    `SELECT id, tenant_id, message_log_id, customer_jid, incoming_text, bot_reply, client_question,
            explanation_plain, scope, practical_proposal, proposed_prompt_addition,
            proposed_audio_id, proposed_audio_trigger, quoted_price_cop, quote_tier, quote_reason,
            billing_status, paid_at, quote_visible_at, estimated_delivery_at, status, applied_at, reverted_at, created_at
     FROM saas_bot_improvements WHERE id = ? LIMIT 1`,
    [imp.id]
  );
  const updatedTenant = await getTenantById(tenantId);
  return { improvement: sanitizeImprovementForTenant(updatedImpRows[0]), tenant: updatedTenant };
}

async function handleEscalateCoreCommand(improvementIdRaw, client, replyFn) {
  await ensureSaasBotTables();
  const improvementId = Number(improvementIdRaw);
  const [rows] = await pool.query(
    `SELECT i.*, t.business_name, t.owner_name, t.email
     FROM saas_bot_improvements i
     JOIN saas_bot_tenants t ON i.tenant_id = t.id
     WHERE i.id = ? LIMIT 1`,
    [improvementId]
  );

  if (rows.length === 0) {
    if (replyFn) await replyFn(`⚠️ No encontré el ajuste de mejora #${improvementId}.`).catch(() => { });
    return;
  }

  const imp = rows[0];
  await pool.query("UPDATE saas_bot_improvements SET status = 'escalated_core' WHERE id = ?", [imp.id]);

  const errorsGroupId = '120363427163636523@g.us';
  const msgForErrorsBot =
    `🧠 *[ESCALADO DESDE SHEERIT GENERAL — CLASE MADRE BOT SAAS #${imp.id}]*\n\n` +
    `🏢 *Negocio origen:* ${imp.business_name} (${imp.owner_name})\n` +
    `💬 *Solicitud del cliente:* "${imp.client_question}"\n` +
    (imp.incoming_text ? `📥 *Cliente final:* "${String(imp.incoming_text).slice(0, 220)}"\n` : '') +
    (imp.bot_reply ? `🤖 *Respuesta bot:* "${String(imp.bot_reply).slice(0, 220)}"\n` : '') +
    `⚙️ *Diagnóstico técnico (agy):* ${imp.technical_summary || imp.practical_proposal}\n` +
    (imp.agy_conversation_id ? `🔗 *Sesión agy:* ${imp.agy_conversation_id}\n` : '') +
    `\n📂 *Módulo objetivo:* \`services/saasBotManager.js\` / \`routes/saasBotRoutes.js\``;

  if (client && typeof client.sendMessage === 'function') {
    await client.sendMessage(errorsGroupId, msgForErrorsBot, { sendSeen: false }).catch(e => {
      console.error('[Escalate Core] Error enviando a Errors bot:', e.message);
    });
  }

  if (replyFn) {
    await replyFn(`✅ Ajuste *#${imp.id}* escalado a *Errors bot* para revisión e implementación en la clase madre.`).catch(() => { });
  }
}

/**
 * Simula un turno completo en el Modo Prueba usando el mismo decididor e instrucciones reales
 * sin requerir WhatsApp conectado ni escribir a clientes reales. Descuenta 1 mensaje de la cuota del ciclo por cada llamada IA.
 */
async function simulateTenantChatTurn(tenantId, { messages = [], history = [], humanPaused = false } = {}) {
  await ensureSaasBotTables();
  const tenant = await getTenantById(tenantId);
  if (!tenant) throw new Error('Cuenta de bot no encontrada.');

  const cleanMessages = (Array.isArray(messages) ? messages : [messages])
    .map(m => String(m || '').trim())
    .filter(Boolean);
  if (cleanMessages.length === 0) {
    throw new Error('Escribe al menos un mensaje de prueba.');
  }
  const incomingText = cleanMessages.join('\n');

  const debugTimeContext = getColombiaDateTimeContext();

  if (humanPaused) {
    return {
      pausedByHuman: true,
      mode: 'paused',
      incomingText,
      pickedAudios: [],
      replyText: '',
      reason: `Chat en control manual (${tenant.human_pause_minutes ?? 30} min): el bot permanece en silencio mientras el asesor atiende.`,
      assistantHistorySummary: '',
      debugTimeContext,
      messagesUsedMonth: Number(tenant.messages_used_month || 0),
      monthlyMessageLimit: Number(tenant.monthly_message_limit || 500)
    };
  }

  if (tenant.monthly_message_limit > 0 && Number(tenant.messages_used_month || 0) >= Number(tenant.monthly_message_limit)) {
    throw new Error(`Alcanzaste tu cuota de ${tenant.monthly_message_limit} mensajes de este ciclo de facturación. Renueva o amplía tu plan para seguir usando el bot y el simulador.`);
  }

  if (detectExplicitHumanHandoffRequest(incomingText)) {
    return {
      pausedByHuman: false,
      silentHandoff: true,
      mode: 'handoff',
      incomingText,
      pickedAudios: [],
      replyText: '',
      reason: 'El cliente solicitó atención con un asesor humano; el bot guarda silencio y deriva el chat.',
      assistantHistorySummary: '',
      debugTimeContext
    };
  }

  const safeHistory = (Array.isArray(history) ? history : [])
    .filter(h => h && (h.role === 'user' || h.role === 'assistant') && String(h.content || '').trim())
    .map(h => ({ role: h.role, content: String(h.content) }))
    .slice(-16);

  // Consolida mensajes previos del cliente enviados durante una pausa humana que quedaron sin turno assistant
  let effectiveHistory = [...safeHistory];
  const pendingPausedUserMsgs = [];
  while (effectiveHistory.length > 0 && effectiveHistory[effectiveHistory.length - 1].role === 'user') {
    const popped = effectiveHistory.pop();
    pendingPausedUserMsgs.unshift(popped.content);
  }
  const effectiveIncomingText = pendingPausedUserMsgs.length > 0
    ? `[Mensajes previos del cliente durante la pausa que aún no se respondieron]:\n${pendingPausedUserMsgs.join('\n')}\n\n[Nuevo mensaje del cliente]:\n${incomingText}`
    : incomingText;

  const [activeAudios] = await pool.query(
    'SELECT id, title, trigger_description, file_path, image_path, image_filename, followup_text, duration_sec FROM saas_bot_audios WHERE tenant_id = ? AND is_active = 1 ORDER BY id ASC',
    [tenant.id]
  );

  const liveDataContext = await buildLiveDataContextForMessage(tenant, effectiveIncomingText).catch(() => '');

  if (activeAudios.length > 0) {
    // Alinear Simulador con WhatsApp en vivo (#37/#38/#39): construir chatFacts desde effectiveHistory
    const simSentAudioIds = new Set();
    let simHasPriorOutbound = false;
    for (const h of effectiveHistory) {
      if (h.role === 'assistant') {
        simHasPriorOutbound = true;
        const idMatches = String(h.content || '').matchAll(/\bID\s*(\d+)\b/gi);
        for (const m of idMatches) {
          const n = Number(m[1]);
          if (Number.isInteger(n) && n > 0) simSentAudioIds.add(n);
        }
        // También inferir por título exacto si el resumen no incluyó "ID N"
        const lowContent = String(h.content || '').toLowerCase();
        for (const a of activeAudios) {
          const cleanTitle = String(a.title || '').trim().toLowerCase();
          if (cleanTitle.length >= 4 && lowContent.includes(cleanTitle)) {
            simSentAudioIds.add(Number(a.id));
          }
        }
      }
    }
    const simChatFacts = { hasPriorOutbound: simHasPriorOutbound, sentAudioIds: simSentAudioIds };

    const decision = await decideTenantReplyWithAudioLibrary(
      tenant,
      activeAudios,
      effectiveHistory,
      effectiveIncomingText,
      liveDataContext,
      'simulator',
      simChatFacts
    );

    if (Array.isArray(decision.pickedAudios) && decision.pickedAudios.length > 0 && !userExplicitlyAsksToRepeat(effectiveIncomingText)) {
      const filtered = decision.pickedAudios.filter(a => {
        if (simChatFacts.hasPriorOutbound && isWelcomeAudio(a)) return false;
        if (simChatFacts.sentAudioIds.has(Number(a.id))) return false;
        return true;
      });
      if (filtered.length !== decision.pickedAudios.length) {
        decision.pickedAudios = filtered;
        if (filtered.length === 0) {
          decision.mode = decision.replyText ? 'text' : 'handoff';
        }
      }
    }

    const pickedAudios = decision.pickedAudios.map(a => ({
      id: Number(a.id),
      title: a.title,
      trigger_description: a.trigger_description || '',
      hasAudio: Boolean(a.file_path && fs.existsSync(a.file_path)),
      duration_sec: a.file_path && fs.existsSync(a.file_path) ? Number(a.duration_sec || 5) : 0,
      hasImage: Boolean(a.image_path && fs.existsSync(a.image_path)),
      image_filename: a.image_filename || null,
      followup_text: a.followup_text ? String(a.followup_text).trim() : ''
    }));

    const cleanReply = String(decision.replyText || '').trim();
    const silentHandoff = decision.mode === 'handoff' || (pickedAudios.length === 0 && !cleanReply);

    let assistantHistorySummary = '';
    if (!silentHandoff) {
      assistantHistorySummary = buildRichAudioHistorySummary(pickedAudios, decision.mode, cleanReply, decision.reason);
    }

    await pool.query(
      'UPDATE saas_bot_tenants SET messages_used_month = messages_used_month + 1 WHERE id = ?',
      [tenant.id]
    );
    const updatedUsed = Number(tenant.messages_used_month || 0) + 1;

    return {
      pausedByHuman: false,
      silentHandoff,
      mode: silentHandoff ? 'handoff' : decision.mode,
      incomingText,
      pickedAudios: pickedAudios.map(({ trigger_description, ...rest }) => rest),
      replyText: cleanReply,
      reason: decision.reason || (silentHandoff ? 'Consulta reservada para asesor humano (el bot guardó silencio).' : ''),
      assistantHistorySummary,
      debugTimeContext,
      messagesUsedMonth: updatedUsed,
      monthlyMessageLimit: Number(tenant.monthly_message_limit || 500)
    };
  }

  const systemInstruction = [
    tenant.system_prompt || `Eres el asistente virtual oficial de ${tenant.business_name}.`,
    `Tono de atención: ${tenant.bot_tone || 'amigable'}.`,
    debugTimeContext,
    tenant.business_description ? `Descripción del negocio: ${tenant.business_description}` : '',
    tenant.knowledge_base ? `BASE DE CONOCIMIENTO:\n${tenant.knowledge_base}` : '',
    liveDataContext || '',
    'Regla de WhatsApp: responde claro, conciso y natural en español sin inventar datos no confirmados.'
  ].filter(Boolean).join('\n\n');

  const replyText = await callLlmCompletion(
    [
      { role: 'system', content: systemInstruction },
      ...effectiveHistory.slice(-12),
      { role: 'user', content: effectiveIncomingText }
    ],
    { temperature: 0.5, maxTokens: 550, tenantId: tenant.id, source: 'simulator' }
  );

  const trimmedReply = String(replyText || '').trim();
  const silentHandoff = !trimmedReply;

  await pool.query(
    'UPDATE saas_bot_tenants SET messages_used_month = messages_used_month + 1 WHERE id = ?',
    [tenant.id]
  );
  const updatedUsed = Number(tenant.messages_used_month || 0) + 1;

  return {
    pausedByHuman: false,
    silentHandoff,
    mode: silentHandoff ? 'handoff' : 'text',
    incomingText,
    pickedAudios: [],
    replyText: trimmedReply,
    reason: silentHandoff
      ? 'Consulta reservada para asesor humano (el bot guardó silencio).'
      : 'Respuesta en texto generada con tus instrucciones (sin audios activos).',
    assistantHistorySummary: trimmedReply,
    debugTimeContext,
    messagesUsedMonth: updatedUsed,
    monthlyMessageLimit: Number(tenant.monthly_message_limit || 500)
  };
}

const saasBillingLastReminderDate = new Map();

const SAAS_ADDON_CATALOG = {
  crm_sheets: { key: 'crm_sheets', label: 'Datos & Sheets en Vivo', price: 25000 },
  voice_stt: { key: 'voice_stt', label: 'Transcripción de Audios Entrantes (STT)', price: 15000 },
  lead_crm: { key: 'lead_crm', label: 'Calificación de Leads IA (CRM)', price: 20000 },
  scheduled_followups: { key: 'scheduled_followups', label: 'Seguimientos Programados por Chat', price: 20000 },
  custom_debounce: { key: 'custom_debounce', label: 'Ventana de Agrupación Configurable (30s)', price: 10000 }
};

function isPersonalSelfServiceTenant(tenant) {
  if (!tenant) return false;
  const paid = Number(tenant.amount_paid || 0);
  const pName = String(tenant.plan_name || '').toLowerCase();
  const looksPersonalName = /personal|starter|10k|20k|esencial\s*\(150|plus\s*\(400/i.test(pName)
    && !/negocio|pro|scale|30k|60k|90k|140k/i.test(pName);
  if (looksPersonalName) return true;
  return paid > 0 && paid <= 25000;
}

/**
 * Capa 1 de autoaprendizaje: analiza respuestas manuales del dueño para detectar reglas reutilizables.
 * En planes personales ($10k-$20k) auto-aplica con confianza >= 0.85 (siempre reversible en 1 clic).
 * En planes de negocio ($30k/$60k+) las deja propuestas para aprobación manual.
 */
async function proposeLearningFromManualReply(tenantId, { customerJid, manualText, incomingText = null, forceProposeOnly = false } = {}) {
  await ensureSaasBotTables();
  const cleanManual = String(manualText || '').trim();
  if (cleanManual.length < 18) {
    return { learned: false, reason: 'too_short' };
  }
  const trivialRegex = /^(ok|okay|listo|gracias|hola|buenas|dale|perfecto|claro|si|sí|no|vale|genial|excelente|\d+|https?:\/\/\S+)[!.,?\s]*$/i;
  if (trivialRegex.test(cleanManual)) {
    return { learned: false, reason: 'trivial' };
  }

  const tenant = await getTenantById(tenantId);
  if (!tenant) return { learned: false, reason: 'tenant_not_found' };

  const cleanJid = String(customerJid || '').trim();
  let lastInbound = incomingText ? String(incomingText).trim() : '';
  if (!lastInbound && cleanJid) {
    const [inRows] = await pool.query(
      `SELECT body FROM saas_bot_messages_log
       WHERE tenant_id = ? AND customer_jid = ? AND direction = 'in'
       ORDER BY id DESC LIMIT 1`,
      [tenant.id, cleanJid]
    );
    if (inRows.length > 0) lastInbound = String(inRows[0].body || '').trim();
  }

  const [dupRows] = await pool.query(
    `SELECT id FROM saas_bot_improvements
     WHERE tenant_id = ?
       AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
       AND (bot_reply = ? OR (customer_jid = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 2 MINUTE)))
     LIMIT 1`,
    [tenant.id, cleanManual, cleanJid]
  );
  if (dupRows.length > 0) {
    return { learned: false, reason: 'duplicate' };
  }

  const { callDeepSeek } = require('../aiService');
  const systemInstruction =
    'Eres un analizador de aprendizaje automático para bots de WhatsApp. Responde ÚNICAMENTE con JSON válido.';
  const prompt =
    `Negocio/Asistente: "${tenant.business_name || tenant.owner_name}" (Tipo: ${isPersonalSelfServiceTenant(tenant) ? 'Asistente Personal' : 'Negocio'})\n` +
    (lastInbound ? `Mensaje previo del contacto: "${lastInbound.slice(0, 400)}"\n` : '') +
    `Respuesta manual del dueño: "${cleanManual.slice(0, 800)}"\n\n` +
    `Evalúa si la respuesta manual contiene una regla REUTILIZABLE (ej: precio, horario, política, pregunta frecuente, preferencia de trato o recordatorio útil para futuras conversaciones) o si es un dato único/temporal (ej: número de guía, dirección puntual de alguien, saludo sin regla).\n` +
    `Responde exactamente en JSON:\n` +
    `{\n` +
    `  "is_reusable": boolean,\n` +
    `  "confidence": number (0.0 a 1.0),\n` +
    `  "explanation_plain": "Explicación corta en español claro de qué aprendió el bot",\n` +
    `  "practical_proposal": "Resumen corto de cómo ayudará esto en futuras respuestas",\n` +
    `  "proposed_prompt_addition": "Regla breve y directa (máximo 2 líneas) para agregar a las instrucciones del bot"\n` +
    `}`;

  let parsed = null;
  try {
    const raw = await withTimeout(
      callDeepSeek(prompt, systemInstruction, true),
      10000,
      'Timeout analizando aprendizaje manual'
    );
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (err) {
    console.warn(`[SaaS Bot #${tenant.id}] No se pudo evaluar aprendizaje manual:`, err.message);
    return { learned: false, reason: 'ai_error' };
  }

  if (!parsed || !parsed.is_reusable || Number(parsed.confidence || 0) < 0.7 || !String(parsed.proposed_prompt_addition || '').trim()) {
    return { learned: false, reason: 'not_reusable' };
  }

  const explanation = String(parsed.explanation_plain || 'Regla aprendida automáticamente de tu respuesta manual.').trim().slice(0, 500);
  const proposal = String(parsed.practical_proposal || 'El bot aplicará esta respuesta en consultas similares futuras.').trim().slice(0, 500);
  const addition = String(parsed.proposed_prompt_addition || '').trim().slice(0, 600);

  const [ins] = await pool.query(
    `INSERT INTO saas_bot_improvements
     (tenant_id, message_log_id, customer_jid, incoming_text, bot_reply, client_question,
      explanation_plain, scope, practical_proposal, proposed_prompt_addition,
      quoted_price_cop, billing_status, status)
     VALUES (?, NULL, ?, ?, ?, '[Aprendizaje automático desde respuesta manual]', ?, 'tenant_config', ?, ?, 0, 'free', 'proposed')`,
    [tenant.id, cleanJid || null, lastInbound || null, cleanManual, explanation, proposal, addition]
  );

  const isPersonal = isPersonalSelfServiceTenant(tenant);
  if (isPersonal && !forceProposeOnly && Number(parsed.confidence) >= 0.85) {
    try {
      await applyTenantImprovement(tenant.id, ins.insertId);
      console.log(`[SaaS Bot #${tenant.id}] 🧠 Autoaprendizaje aplicado automáticamente (#${ins.insertId}).`);
      return { learned: true, autoApplied: true, improvementId: ins.insertId };
    } catch (applyErr) {
      console.warn(`[SaaS Bot #${tenant.id}] No se pudo auto-aplicar mejora #${ins.insertId}:`, applyErr.message);
    }
  }

  console.log(`[SaaS Bot #${tenant.id}] 💡 Aprendizaje #${ins.insertId} propuesto para revisión en panel.`);
  return { learned: true, autoApplied: false, improvementId: ins.insertId };
}

function getTenantBillingBreakdown(tenant) {
  const plan = String(tenant?.plan_name || '').toLowerCase();
  let base = Number(tenant?.amount_paid || 0);
  if (!base || base <= 0) {
    if (plan.includes('scale') || plan.includes('60')) base = 60000;
    else if (plan.includes('starter') || plan.includes('10')) base = 10000;
    else base = 30000;
  }

  let includedSlots = 0;
  if (plan.includes('scale') || plan.includes('60')) includedSlots = 3;
  else if (plan.includes('pro') || plan.includes('básico') || plan.includes('basico') || plan.includes('30') || plan.includes('retailer')) includedSlots = 1;

  const rawModules = parseEnabledModules(tenant?.enabled_modules);
  // Garantizar que crm_sheets ocupe primero el cupo incluido si está activo
  const orderedModules = [
    ...rawModules.filter(m => m === 'crm_sheets'),
    ...rawModules.filter(m => m !== 'crm_sheets')
  ];

  const items = orderedModules.map((modKey, idx) => {
    const entry = SAAS_ADDON_CATALOG[modKey] || { key: modKey, label: modKey, price: 25000 };
    const included = idx < includedSlots;
    return {
      key: entry.key,
      label: entry.label,
      unitPrice: entry.price,
      included,
      charge: included ? 0 : entry.price
    };
  });

  const addonCost = items.reduce((acc, it) => acc + it.charge, 0);
  return {
    planName: tenant?.plan_name || 'Plan Básico 30K',
    basePrice: base,
    includedSlots,
    modules: items,
    addonCost,
    totalMonthly: base + addonCost
  };
}

function calculateTenantMonthlyTotal(tenant) {
  return getTenantBillingBreakdown(tenant).totalMonthly;
}

function formatBotBillingMessage(tenant, daysLeft) {
  const breakdown = getTenantBillingBreakdown(tenant);
  const totalMonthly = breakdown.totalMonthly;
  const expStr = tenant.expires_at
    ? new Date(tenant.expires_at).toLocaleDateString('es-CO', { day: '2-digit', month: 'short', year: 'numeric' })
    : 'hoy';
  const statusLine = daysLeft > 0
    ? `tu plan *${breakdown.planName}* vence en *${daysLeft} día(s)* (${expStr}).`
    : daysLeft === 0
      ? `tu plan *${breakdown.planName}* vence *hoy* (${expStr}).`
      : `tu plan *${breakdown.planName}* venció el *${expStr}*.`;

  const breakdownLines = [
    `• ${breakdown.planName}: $${breakdown.basePrice.toLocaleString('es-CO')} COP`
  ];
  for (const mod of breakdown.modules) {
    if (mod.included) {
      breakdownLines.push(`• ${mod.label}: Incluido ($0)`);
    } else {
      breakdownLines.push(`• ${mod.label}: +$${mod.charge.toLocaleString('es-CO')} COP`);
    }
  }

  const isFounderTenant = Number(tenant.id) === 1;
  const referralBlock = isFounderTenant
    ? (daysLeft === 0
      ? `\n\nℹ️ *Info adicional (por si renuevas o subes de plan):*\n` +
      `• 🌟 *Tarifa Cliente Fundador:* Si continúas con tu plan actual, conservas tu valor preferencial de *$${totalMonthly.toLocaleString('es-CO')} COP/mes* (los planes nuevos para negocios ya inician en $60.000 COP/mes).\n` +
      `• 🚀 *¿Pensando en subir de plan?* Si este mes quieres ampliar capacidad o activar más módulos, avísanos por aquí y te lo ajustamos con beneficio preferencial de cliente fundador.\n` +
      `• 🎁 *Referidos:* Por cada negocio que nos recomiendes y active su plan ($60.000+/mes), recibes *$15.000 COP de descuento* (50% sobre el plan base de $30k o saldo a favor si subes de plan) en tu próxima renovación.`
      : '')
    : `\n\n🎁 *Programa de Referidos:* Por cada tienda o negocio que nos recomiendes y active su bot, recibes un descuento especial en tu próxima renovación.`;

  return (
    `🤖 *Aviso de Renovación — Sheerit Bot Studio*\n\n` +
    `Hola ${tenant.owner_name || tenant.business_name}! 👋 Te recordamos que ${statusLine}\n\n` +
    `📦 *Desglose de tu factura mensual:*\n${breakdownLines.join('\n')}\n\n` +
    `💰 *Total a transferir:* $${totalMonthly.toLocaleString('es-CO')} COP\n` +
    `🔑 *Llave Bre-V (Nequi / Daviplata / Bancos):* \`0087387259\`\n` +
    `🏦 *Bancolombia Ahorros:* \`46772753713\` (CC: \`1032936324\`)${referralBlock}\n\n` +
    `Envíanos el comprobante por aquí para renovar tus 30 días de inmediato sin interrumpir tu bot de WhatsApp. 🙌`
  );
}

async function resetTenantChatContext(tenantId, chatId) {
  const id = Number(tenantId);
  const cleanChatId = String(chatId || '').trim();
  if (!id || !cleanChatId) throw new Error('Chat inválido para reiniciar.');

  const variants = new Set([cleanChatId]);
  const replyJid = canonicalToReplyJidCache.get(`${id}:${cleanChatId}`);
  if (replyJid) variants.add(replyJid);

  for (const jid of variants) {
    const key = `${id}:${jid}`;
    chatHistories.delete(key);
    humanPausedChats.delete(key);
    const batch = incomingBatches.get(key);
    if (batch?.timer) clearTimeout(batch.timer);
    incomingBatches.delete(key);
  }

  await pool.query(
    'DELETE FROM saas_bot_messages_log WHERE tenant_id = ? AND customer_jid = ?',
    [id, cleanChatId]
  );

  return { reset: true, chatId: cleanChatId };
}

async function runSaasBillingCheck(waClient = null) {
  await ensureSaasBotTables();
  const [tenants] = await pool.query(
    "SELECT * FROM saas_bot_tenants WHERE status = 'active' AND expires_at IS NOT NULL"
  );
  const now = new Date();
  const bogotaTodayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(now);
  const todayMidnight = new Date(`${bogotaTodayStr}T00:00:00-05:00`).getTime();

  let reminded = 0;
  let paused = 0;

  for (const t of tenants) {
    if (!t.expires_at) continue;
    const expDayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date(t.expires_at));
    const expMidnight = new Date(`${expDayStr}T00:00:00-05:00`).getTime();
    const daysLeft = Math.round((expMidnight - todayMidnight) / 86400000);

    // Auto-pausar bot si lleva más de 3 días vencido
    if (daysLeft < -3 && Number(t.is_bot_active) === 1) {
      await pool.query('UPDATE saas_bot_tenants SET is_bot_active = 0 WHERE id = ?', [t.id]);
      paused++;
      console.log(`[SaaS Billing] ⏸️ Bot SaaS #${t.id} (${t.business_name}) pausado por mora (${Math.abs(daysLeft)} días vencido).`);
    }

    // Enviar aviso automático cuando falten exactamente 2 días o el día de corte (0);
    // para Johann (tenant #1) enviar todo consolidado únicamente el día de corte (daysLeft === 0, 27 de dic).
    const shouldRemindToday = Number(t.id) === 1 ? daysLeft === 0 : (daysLeft === 2 || daysLeft === 0);
    if (shouldRemindToday && waClient && typeof waClient.sendMessage === 'function') {
      const lastSent = saasBillingLastReminderDate.get(t.id);
      if (lastSent === bogotaTodayStr) continue;
      const rawPhone = String(t.wa_phone || '').replace(/\D/g, '');
      if (rawPhone.length < 10) continue;
      const targetJid = rawPhone.length === 10 && rawPhone.startsWith('3') ? `57${rawPhone}@c.us` : `${rawPhone}@c.us`;
      try {
        await waClient.sendMessage(targetJid, formatBotBillingMessage(t, daysLeft));
        saasBillingLastReminderDate.set(t.id, bogotaTodayStr);
        reminded++;
        console.log(`[SaaS Billing] 📩 Recordatorio enviado a Tenant #${t.id} (${targetJid}, daysLeft=${daysLeft}).`);
      } catch (err) {
        console.warn(`[SaaS Billing] Error enviando recordatorio a Tenant #${t.id}:`, err.message);
      }
    }
  }

  return { checked: tenants.length, reminded, paused };
}

const ERRORS_BOT_GROUP_ID = '120363427163636523@g.us';

/**
 * Capa 2 de autodiagnóstico: contrasta un ticket recién reportado contra tickets resueltos previos y guías de plataforma.
 */
async function diagnoseSaasBugWithResolvedHistory(tenant, { title, category, description, stepsToReproduce } = {}) {
  await ensureSaasBotTables();
  const [resolvedRows] = await pool.query(
    `SELECT id, category, title, admin_notes
     FROM saas_bot_bug_tickets
     WHERE status IN ('resolved', 'closed') AND admin_notes IS NOT NULL AND TRIM(admin_notes) != ''
     ORDER BY id DESC LIMIT 25`
  );

  const resolvedContext = resolvedRows
    .map(r => `#${r.id} [${r.category}] ${String(r.title || '').slice(0, 90)} -> Solución: ${String(r.admin_notes || '').slice(0, 240)}`)
    .join('\n');

  const { callDeepSeek } = require('../aiService');
  const systemInstruction =
    'Eres un asistente de soporte técnico de Sheerit Bot Studio. Responde ÚNICAMENTE con JSON válido y siempre en español profesional orientado al cliente (SIN nombres de archivos, commits, funciones, modelos de IA ni detalles internos de servidor).';
  const prompt =
    `Nuevo reporte (Plan: ${isPersonalSelfServiceTenant(tenant) ? 'Personal Autoservicio' : 'Negocio'}):\n` +
    `Categoría: ${category || 'bug'}\n` +
    `Título: ${String(title || '').slice(0, 180)}\n` +
    `Descripción: ${String(description || '').slice(0, 600)}\n` +
    (stepsToReproduce ? `Pasos: ${String(stepsToReproduce).slice(0, 300)}\n` : '') +
    `\nGuías base verificadas de la plataforma:\n` +
    `- Conexión/QR/código 8 dígitos: si cambió a Conectando o desconectado, refrescar QR o usar código de 8 dígitos desde el panel; mensajes previos mientras estuvo desconectado no se importan retroactivamente.\n` +
    `- Chat en Manual / no responde: cuando escribes desde tu celular el bot pausa el chat 30 min (configurable); reactívalo en 1 clic en Chats en Vivo.\n` +
    `- Anuncios Clic a WhatsApp: los saludos iniciales automáticos del anuncio no pausan el bot y se marcan como Saludo anuncio.\n` +
    `- Notas de voz: ya hay respaldo automático de transcripción y envío sin etiqueta de reenviado.\n` +
    `- Cuota mensual: verifica que el bot esté activo en el panel y que no haya alcanzado el límite mensual de mensajes IA.\n\n` +
    `Historial de casos resueltos:\n${resolvedContext || '(sin casos previos)'}\n\n` +
    `Responde exactamente en JSON:\n` +
    `{\n` +
    `  "matched_known_issue": boolean,\n` +
    `  "matched_ticket_id": number | null,\n` +
    `  "confidence": number (0.0 a 1.0),\n` +
    `  "client_guidance": "Explicación clara, amable y accionable para el cliente (máximo 350 caracteres, cero tecnicismos internos)"\n` +
    `}`;

  try {
    const raw = await withTimeout(
      callDeepSeek(prompt, systemInstruction, true),
      10000,
      'Timeout en autodiagnóstico de ticket'
    );
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      matched_known_issue: Boolean(parsed.matched_known_issue),
      matched_ticket_id: parsed.matched_ticket_id ? Number(parsed.matched_ticket_id) : null,
      confidence: Number(parsed.confidence || 0),
      client_guidance: String(parsed.client_guidance || '').trim()
    };
  } catch (err) {
    console.warn('[SaaS BugTicket AutoDiag] Error en diagnóstico:', err.message);
    return null;
  }
}

/**
 * Crea un ticket de soporte técnico / bug reportado por un cliente SaaS y aplica Capa 2 de autodiagnóstico.
 */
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

module.exports = {
  ensureSaasBotTables,
  getTenantById,
  sanitizeTenant,
  parseDashboardPrefs,
  updateTenantDashboardPrefs,
  parseEnabledModules,
  setTenantEnabledModules,
  syncGoogleSheetSource,
  importUploadedTableSource,
  listTenantDataSources,
  deleteTenantDataSource,
  syncRetailerStoreToTenant,
  linkRetailerStoreToTenant,
  unlinkRetailerStoreFromTenant,
  getLinkedStoreForTenant,
  generateSaasBotConfig,
  startTenantSession,
  disconnectTenantSession,
  requestTenantPairingCode,
  getTenantSessionState,
  sendTenantAudioOrText,
  sendManualFlowToChat,
  simulateTenantChatTurn,
  getChatPauseState,
  setChatPauseState,
  resolveStoredChatLid,
  detectExplicitHumanHandoffRequest,
  buildRichAudioHistorySummary,
  autoRestoreSavedSessions,
  gracefulShutdownAllSessions,
  getCurrentMonthKey,
  parseDecisionMeta,
  analyzeTenantImprovement,
  acceptTenantImprovement,
  applyTenantImprovement,
  revertTenantImprovement,
  rechargeTenantImprovementCredits,
  quoteTenantImprovement,
  markImprovementDirectPaid,
  publishImprovementQuoteNow,
  computeHumanQuoteVisibleAt,
  computeHumanEstimatedDeliveryAt,
  sanitizeImprovementForTenant,
  MIN_IMPROVEMENT_RECHARGE_COP,
  handleEscalateCoreCommand,
  calculateTenantMonthlyTotal,
  getTenantBillingBreakdown,
  isPersonalSelfServiceTenant,
  proposeLearningFromManualReply,
  diagnoseSaasBugWithResolvedHistory,
  SAAS_ADDON_CATALOG,
  resetTenantChatContext,
  formatBotBillingMessage,
  runSaasBillingCheck,
  createSaasBugTicket,
  listSaasBugTickets,
  addSaasBugTicketComment,
  updateSaasBugTicketStatus,
  getTenantsAiUsageSummary,
  findRecentlyDeliveredAudio
};
