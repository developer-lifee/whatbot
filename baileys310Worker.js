require('dotenv').config();
if (!globalThis.crypto) {
  globalThis.crypto = require('crypto').webcrypto;
}
const fs = require('fs');
const path = require('path');
const express = require('express');
const pino = require('pino');
const qrcode = require('qrcode');
const baileys = require('@whiskeysockets/baileys');

const makeWASocket = baileys.default || baileys.makeWASocket;
const {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage
} = baileys;

const { saveMessage } = require('./messageLogger');
const { pool } = require('./database');
const apiService = require('./apiService');
const aiService = require('./aiService');
const billingService = require('./billingService');
const gmailService = require('./gmailService');
const totpService = require('./totpService');
const { logValidatedPayment } = require('./paymentLogService');
const { recordNewSale } = require('./salesRegistryService');
const { isAiLimitedPlatform, checkAndIncrementUsage, registerDeviceRequest } = require('./deviceLimitService');

const baileysUserStates = new Map();
const baileysPendingConfirmations = new Map();
const ADMIN_GROUP_IDS = new Set([
  '120363102144405222@g.us', // Sheer-it general
  '120363161345379149@g.us', // Junta principal sheerit
  '120363427163636523@g.us'  // Errors bot
]);

const PORT = Number(process.env.PORT || 3005);
const WHATBOT_INTERNAL_URL = process.env.WA_WORKER_URL || 'http://127.0.0.1:3001';
const MAIN_LINE_NUMBER = '573118587974';
const MAIN_LINE_DISPLAY = '311 858 7974';
const LINE_310_DISPLAY = '310 794 6794';
const AUTH_DIR = path.join(__dirname, 'baileys_310_auth');
const MIGRATION_NOTICE_TTL_MS = 24 * 60 * 60 * 1000;

let sock = null;
let waStatus = 'DISCONNECTED'; // DISCONNECTED | QR_READY | CONNECTED
let latestQrText = null;
let latestQrDataUrl = null;
let connectedPhone = null;
let connectedPushname = null;
let reconnectTimer = null;
let isShuttingDown = false;

// Evita repetir el aviso de regreso al 311 más de 1 vez cada 24h por cliente
const lastMigrationNoticeAt = new Map();
const processedMsgIds = new Set();
const phoneToLidMap = new Map();
const lidToPhoneMap = new Map();
const pendingBaileysBatches = new Map();
const BAILEYS_BATCH_DEBOUNCE_MS = 6000;

async function getRecentChatHistory(storageChatId, remoteJid, limit = 8) {
  const keys = [...new Set([storageChatId, remoteJid].filter(Boolean))];
  if (keys.length === 0) return '';
  try {
    const placeholders = keys.map(() => '?').join(', ');
    const [rows] = await pool.query(
      `SELECT is_from_me, body FROM messages WHERE chat_id IN (${placeholders}) AND body IS NOT NULL AND body != '' ORDER BY id DESC LIMIT ?`,
      [...keys, limit]
    );
    if (!rows || rows.length === 0) return '';
    return rows
      .slice()
      .reverse()
      .map(r => `${r.is_from_me ? 'Bot' : 'Cliente'}: ${String(r.body || '').trim()}`)
      .join('\n');
  } catch (err) {
    console.warn('[Baileys-310] Error leyendo historial reciente:', err.message);
    return '';
  }
}

function normalizePersonName(raw) {
  return String(raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function registerContactLidMapping(contacts) {
  if (!Array.isArray(contacts)) return;
  for (const c of contacts) {
    if (!c || typeof c !== 'object') continue;
    const idStr = String(c.id || '').trim();
    const lidStr = String(c.lid || (idStr.endsWith('@lid') ? idStr : '')).trim();
    if (!lidStr || !lidStr.endsWith('@lid')) continue;
    const pnCandidate = c.phoneNumber || c.pn || c.jid || (!idStr.endsWith('@lid') ? idStr : '');
    const phone = normalizeColombianPhone(pnCandidate);
    if (phone && phone.length >= 10) {
      lidToPhoneMap.set(lidStr, phone);
      phoneToLidMap.set(phone, lidStr);
    }
  }
}

async function resolvePhoneForLid(remoteJid, senderName = '') {
  if (!remoteJid || !remoteJid.endsWith('@lid')) return '';
  if (lidToPhoneMap.has(remoteJid)) {
    return lidToPhoneMap.get(remoteJid);
  }
  try {
    const [rows] = await pool.query(
      "SELECT customer_phone FROM chats WHERE chat_id = ? AND customer_phone IS NOT NULL AND customer_phone != '' LIMIT 1",
      [remoteJid]
    );
    const rawDbPhone = String(rows?.[0]?.customer_phone || '');
    const dbPhone = !rawDbPhone.includes('@lid') ? normalizeColombianPhone(rawDbPhone) : '';
    if (dbPhone && dbPhone.length >= 10) {
      lidToPhoneMap.set(remoteJid, dbPhone);
      phoneToLidMap.set(dbPhone, remoteJid);
      return dbPhone;
    }
  } catch (_) {}

  const cleanSender = normalizePersonName(senderName);
  if (cleanSender.length >= 4 && typeof apiService.fetchRawData === 'function') {
    try {
      const allRows = (await apiService.fetchRawData()) || [];
      const matchedPhones = new Set();
      for (const r of allRows) {
        const rowPhone = normalizeColombianPhone(r.numero || r.Numero || '');
        if (!rowPhone || rowPhone.length < 10) continue;
        const rowWa = normalizePersonName(r.whatsapp || '');
        const rowFullName = normalizePersonName(`${r.Nombre || r.nombre || ''} ${r.apellido || r.Apellido || ''}`);
        if ((rowWa && rowWa === cleanSender) || (rowFullName && rowFullName === cleanSender)) {
          matchedPhones.add(rowPhone);
        }
      }
      if (matchedPhones.size === 1) {
        const resolved = [...matchedPhones][0];
        lidToPhoneMap.set(remoteJid, resolved);
        phoneToLidMap.set(resolved, remoteJid);
        try {
          await pool.query(
            "UPDATE chats SET customer_phone = ? WHERE chat_id = ? AND (customer_phone IS NULL OR customer_phone = '')",
            [resolved, remoteJid]
          );
        } catch (_) {}
        return resolved;
      }
    } catch (_) {}
  }

  return '';
}

async function resolveFallbackLidForPhone(rawPhone) {
  const clean = normalizeColombianPhone(rawPhone);
  if (!clean) return null;
  if (phoneToLidMap.has(clean)) return phoneToLidMap.get(clean);
  const last10 = clean.slice(-10);
  try {
    const [rows] = await pool.query(
      "SELECT chat_id FROM chats WHERE chat_id LIKE '%@lid' AND (customer_phone = ? OR customer_phone LIKE ?) ORDER BY last_message_time DESC LIMIT 1",
      [clean, `%${last10}`]
    );
    if (rows && rows[0]?.chat_id) {
      phoneToLidMap.set(clean, rows[0].chat_id);
      return rows[0].chat_id;
    }
  } catch (_) {}
  return null;
}

function normalizeColombianPhone(raw) {
  const digits = String(raw || '').replace(/@.*$/, '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10 && digits.startsWith('3')) return `57${digits}`;
  return digits;
}

function toStorageChatId(rawPhoneOrJid) {
  const s = String(rawPhoneOrJid || '').trim();
  if (!s) return '';
  if (s.endsWith('@lid')) return s;
  const clean = normalizeColombianPhone(s);
  return clean ? `${clean}@c.us` : s;
}

function toBaileysJid(rawPhoneOrJid) {
  const s = String(rawPhoneOrJid || '').trim();
  if (!s) return '';
  if (s.endsWith('@lid')) return s;
  if (s.endsWith('@s.whatsapp.net')) return s;
  if (s.endsWith('@c.us')) return s.replace(/@c\.us$/, '@s.whatsapp.net');
  const clean = normalizeColombianPhone(s);
  return clean ? `${clean}@s.whatsapp.net` : '';
}

function extractMessageText(msg) {
  const m = msg?.message;
  if (!m) return { text: '', mediaKind: null };
  const inner =
    m.ephemeralMessage?.message ||
    m.viewOnceMessage?.message ||
    m.viewOnceMessageV2?.message ||
    m.documentWithCaptionMessage?.message ||
    m;

  if (inner.conversation) return { text: inner.conversation, mediaKind: null };
  if (inner.extendedTextMessage?.text) return { text: inner.extendedTextMessage.text, mediaKind: null };
  if (inner.imageMessage) return { text: inner.imageMessage.caption || '', mediaKind: 'image' };
  if (inner.audioMessage) return { text: '', mediaKind: 'audio' };
  if (inner.videoMessage) return { text: inner.videoMessage.caption || '', mediaKind: 'video' };
  if (inner.documentMessage) return { text: inner.documentMessage.caption || inner.documentMessage.fileName || '', mediaKind: 'document' };
  return { text: '', mediaKind: null };
}

async function logToMariaDb({ msgId, chatId, fromMe, body, senderName }) {
  try {
    await saveMessage({
      id: { _serialized: msgId || `${fromMe ? 'true' : 'false'}_${chatId}_b310_${Date.now()}_${Math.random().toString(36).slice(2, 7)}` },
      from: fromMe ? `${connectedPhone || '573107946794'}@c.us` : chatId,
      to: fromMe ? chatId : `${connectedPhone || '573107946794'}@c.us`,
      fromMe: Boolean(fromMe),
      body: String(body || ''),
      type: 'chat',
      hasMedia: false,
      getContact: async () => ({ pushname: senderName || null, name: senderName || null })
    });
  } catch (err) {
    console.warn('[Baileys-310] Error guardando mensaje en BD:', err.message);
  }
}

async function notifyWhatbotTicket({ phone, jid, lastMessage, name, state }) {
  try {
    const resp = await fetch(`${WHATBOT_INTERNAL_URL}/internal/baileys-310/mark-ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone,
        jid,
        lastMessage,
        name,
        state: state || 'bot_active',
        sourceLine: '310'
      }),
      signal: AbortSignal.timeout(4000)
    });
    if (resp.ok) return;
  } catch (err) {
    console.warn('[Baileys-310] Puerto 3001 no disponible, guardando ticket directo en MariaDB:', err.message);
  }

  // FASE 5: Fallback autónomo directo a MariaDB si whatbot (311) está caído o detenido
  try {
    const chatId = String(jid || (phone ? `${String(phone).replace(/\D/g, '')}@c.us` : '')).trim();
    if (!chatId) return;
    const cleanP = String(phone || '').replace(/\D/g, '') || null;
    const mappedChatStatus = state === 'waiting_human' ? 'waiting_human' : (state === 'resolved' ? 'bot' : 'bot');
    await pool.query(
      `INSERT INTO chats (chat_id, customer_phone, status, last_message_text, last_message_time, updated_at)
       VALUES (?, ?, ?, ?, NOW(), NOW())
       ON DUPLICATE KEY UPDATE
         customer_phone = COALESCE(VALUES(customer_phone), customer_phone),
         status = VALUES(status),
         last_message_text = VALUES(last_message_text),
         last_message_time = NOW(),
         updated_at = NOW()`,
      [chatId, cleanP, mappedChatStatus, String(lastMessage || '').slice(0, 500)]
    );
    if (state === 'waiting_human') {
      const [openRows] = await pool.query(
        'SELECT id FROM tickets WHERE chat_id = ? AND status IN ("open", "pending") LIMIT 1',
        [chatId]
      );
      if (!openRows || openRows.length === 0) {
        await pool.query(
          'INSERT INTO tickets (chat_id, status, category, summary, created_at, updated_at) VALUES (?, "open", "Soporte 310", ?, NOW(), NOW())',
          [chatId, String(lastMessage || 'Escalado desde Baileys 310').slice(0, 300)]
        ).catch(() => {});
      }
    } else if (state === 'resolved') {
      await pool.query(
        'UPDATE tickets SET status = "resolved", updated_at = NOW() WHERE chat_id = ? AND status IN ("open", "pending")',
        [chatId]
      ).catch(() => {});
    }
  } catch (dbErr) {
    console.warn('[Baileys-310] Error en fallback directo a MariaDB:', dbErr.message);
  }
}

function maybeAppendMigrationNotice(phoneKey, replyText) {
  const now = Date.now();
  const prev = lastMigrationNoticeAt.get(phoneKey) || 0;
  if (now - prev < MIGRATION_NOTICE_TTL_MS) {
    return replyText;
  }
  lastMigrationNoticeAt.set(phoneKey, now);
  return (
    `${replyText}\n\n` +
    `📌 _Nota: ya reactivamos nuestra línea principal *${MAIN_LINE_DISPLAY}* (también puedes escribirnos directo aquí 👉 https://wa.me/${MAIN_LINE_NUMBER})._`
  );
}

function createBaileysClientShim(remoteJid, cleanPhone, storageChatId, senderName) {
  const shim = { sentCount: 0 };
  const sendText = async (text) => {
    const body = String(text || '').trim();
    if (!body || !sock) return null;
    const finalReply = maybeAppendMigrationNotice(cleanPhone || remoteJid, body);
    const sent = await sock.sendMessage(remoteJid, { text: finalReply });
    shim.sentCount += 1;
    await logToMariaDb({
      msgId: `true_${storageChatId}_b310_${Date.now()}_${shim.sentCount}`,
      chatId: storageChatId,
      fromMe: true,
      body: finalReply,
      senderName: 'Bot 310 (Baileys)'
    });
    return sent;
  };
  shim.sendMessage = async (_jid, content) => {
    const text = typeof content === 'string' ? content : String(content?.text || content?.caption || '');
    return sendText(text);
  };
  shim.getChatById = async () => ({
    sendStateTyping: async () => {},
    sendMessage: async (content) => sendText(typeof content === 'string' ? content : String(content?.text || ''))
  });
  shim.getContactById = async () => ({
    name: senderName || '',
    pushname: senderName || '',
    number: cleanPhone || ''
  });
  return shim;
}

async function handleBaileysCodeRequest({ rawText, remoteJid, cleanPhone, storageChatId, senderName, userAccounts }) {
  const sendAndLog = async (replyBody, escalate = false) => {
    if (escalate) {
      await notifyWhatbotTicket({
        phone: cleanPhone || remoteJid,
        jid: storageChatId,
        lastMessage: rawText,
        name: senderName,
        state: 'waiting_human'
      });
    }
    const finalReply = maybeAppendMigrationNotice(cleanPhone || remoteJid, replyBody);
    await sock.sendMessage(remoteJid, { text: finalReply });
    await logToMariaDb({
      msgId: `true_${storageChatId}_b310_otp_${Date.now()}`,
      chatId: storageChatId,
      fromMe: true,
      body: finalReply,
      senderName: 'Bot 310 (Baileys)'
    });
  };

  if (!userAccounts || userAccounts.length === 0) {
    await sendAndLog(
      '🤖 No encontré servicios activos vinculados a este número para buscar el código.\n\n' +
      'Si la cuenta está a nombre de *otro número o persona*, ¿el titular de ese número *ya te autorizó como número invitado*? 🤔\n' +
      '• El titular puede autorizarte en segundos entrando con su número en https://sheerit.co/actualizar/ (botón *"Agregar número invitado"*) o escribiéndonos desde su WhatsApp.\n' +
      '• Si nos compartes ese número o ya te autorizó, también pasé tu solicitud a un asesor en la ticketera.',
      true
    );
    return true;
  }

  let detectedPlatform = billingService.extractPlatformFromText(rawText);
  if (!detectedPlatform && /\b(claucode|claudecode|claude\s*code)\b/i.test(rawText)) {
    detectedPlatform = 'CLAUDE';
  }

  let matchingAccounts = detectedPlatform
    ? userAccounts.filter(acc => billingService.isStreamingMatch(acc.Streaming || acc.streaming || '', detectedPlatform))
    : [...userAccounts];

  if (matchingAccounts.length === 0) {
    const plats = [...new Set(userAccounts.map(a => String(a.Streaming || a.streaming || '').trim()).filter(Boolean))];
    await sendAndLog(
      `🤖 No encontré *${detectedPlatform}* activo en este número. Tus servicios activos son: *${plats.join(', ')}*.\n\n` +
      `Si la cuenta de *${detectedPlatform}* está a nombre de *otro número o persona*, ¿el titular *ya te autorizó como número invitado*? Puede agregarte en https://sheerit.co/actualizar/ (*"Agregar número invitado"*) o dime para cuál de tus servicios activos necesitas el código.`,
      false
    );
    return true;
  }

  const distinctPlatforms = [...new Set(matchingAccounts.map(a => String(a.Streaming || a.streaming || '').trim().toUpperCase()).filter(Boolean))];
  if (!detectedPlatform && distinctPlatforms.length > 1) {
    await sendAndLog(
      `🤖 Tienes varias plataformas activas en tu cuenta:\n${distinctPlatforms.map(p => `• *${p}*`).join('\n')}\n\nEscríbeme el nombre de la plataforma para buscarte el código de inmediato (ej: *"código de Netflix"* o *"código de ChatGPT"*).`,
      false
    );
    return true;
  }

  const targetAccount = matchingAccounts[0];
  const streamingName = String(targetAccount.Streaming || targetAccount.streaming || detectedPlatform || 'SERVICIO').trim();
  const nameUpper = streamingName.toUpperCase();
  const nameLower = streamingName.toLowerCase();
  const accountEmail = String(targetAccount.correo || targetAccount.Correo || '').trim().toLowerCase();

  if (!accountEmail || !accountEmail.includes('@')) {
    await sendAndLog(
      `🤖 Tu servicio de *${streamingName}* no tiene correo configurado para extraer códigos automáticos. Ya lo pasé a un asesor para ayudarte.`,
      true
    );
    return true;
  }

  const isChatGpt = nameUpper.includes('GPT') || nameUpper.includes('CHATGPT');
  const isClaude = nameLower.includes('claude');

  // 1. Intentar TOTP primero para ChatGPT / OpenAI (si tiene secreto guardado)
  if (isChatGpt || totpService.loadSecrets()[accountEmail]) {
    const secrets = totpService.loadSecrets();
    const secretEntry = secrets[accountEmail];
    if (secretEntry) {
      const secretService = String(secretEntry.service || '').toUpperCase();
      if (nameUpper.includes(secretService) || secretService.includes(nameUpper) || isChatGpt) {
        const isAi = isAiLimitedPlatform(streamingName);
        let deviceStatus = null;
        if (isAi) {
          const profileIdent = targetAccount.Nombre || targetAccount.nombre || targetAccount['pin perfil'] || '';
          deviceStatus = checkAndIncrementUsage(cleanPhone || storageChatId, accountEmail, 3, 3 * 60 * 1000, profileIdent, null, 'WhatsApp 310');
          if (!deviceStatus.canRequest) {
            await sendAndLog(
              `🤖 *Límite de dispositivos alcanzado (3/3)*\n\nHas alcanzado el límite de *3 dispositivos permitidos* para tu perfil de *${streamingName}*.\n\nPor políticas del servicio y seguridad, comunícate con un asesor para transferir tu acceso. 😊`,
              true
            );
            return true;
          }
        }
        const code = totpService.generateGPTCode(accountEmail);
        if (code) {
          const remMsg = isAi && deviceStatus
            ? `\n\n📱 *Dispositivos:* Te queda(n) *${deviceStatus.devicesRemaining}* dispositivo(s) disponible(s) (${deviceStatus.devicesUsed}/${deviceStatus.maxDevices} usados).`
            : '';
          const gptHint = isChatGpt
            ? `\n\n🔐 *Por seguridad:* Ingresa con *correo + contraseña* ("Continuar con contraseña") para que ChatGPT te pida este código *2FA*.`
            : '';
          await sendAndLog(
            `🤖 🔐 *Tu código de acceso (2FA) para ${streamingName}:* 🚀\n\n🔢 Código: *${code}*${remMsg}\n\n_Este código cambia cada 30 segundos. Úsalo pronto._${gptHint}`,
            false
          );
          return true;
        }
      }
    }
  }

  // 2. Buscar en Gmail (si existe token_correo.json)
  const tokenExists = fs.existsSync(path.join(__dirname, 'tokens', `token_${accountEmail}.json`));
  if (!tokenExists) {
    await sendAndLog(
      `🤖 Esta cuenta de *${streamingName}* (\`${accountEmail}\`) aún no tiene extracción automática de correo habilitada. Ya notifiqué a un asesor para entregarte el código manualmente.`,
      true
    );
    return true;
  }

  let searchFilter = '';
  if (isClaude) searchFilter = '(claude OR anthropic)';
  else if (nameLower.includes('youtube')) searchFilter = '(youtube OR google)';
  else if (nameLower.includes('netflix')) searchFilter = 'netflix';
  else if (nameLower.includes('disney') || nameLower.includes('star')) searchFilter = '(disney OR star)';
  else if (nameLower.includes('amazon') || nameLower.includes('prime')) searchFilter = '(amazon OR prime)';
  else if (nameLower.includes('hbo') || nameLower.includes('max')) searchFilter = '(max OR hbo)';
  else if (nameLower.includes('paramount')) searchFilter = 'paramount';
  else if (isChatGpt) searchFilter = '(openai OR chatgpt)';
  else if (nameLower.includes('canva')) searchFilter = 'canva';
  else if (nameLower.includes('apple')) searchFilter = 'apple';

  let codes = await gmailService.findRecentCodes(accountEmail, isChatGpt ? 15 : 10, searchFilter, streamingName);

  if (codes && codes.length > 0 && isChatGpt) {
    codes = codes
      .map(c => ({ ...c, link: null, code: (c.code && /^\d{6}$/.test(String(c.code).trim())) ? String(c.code).trim() : null }))
      .filter(c => Boolean(c.code));
  }

  if (codes && codes.length > 0 && nameLower.includes('netflix')) {
    const isPasswordReset = (url) => {
      const l = String(url || '').toLowerCase();
      return l.includes('/password') || l.includes('lkid=url_password') || l.includes('password-reset') || l.includes('forgot-password') || l.includes('reset-password') || l.includes('reset_password');
    };
    codes = codes
      .map(c => ({ ...c, link: isPasswordReset(c.link) ? null : c.link }))
      .filter(c => Boolean(c.link) || Boolean(c.code && /^\d{4}$/.test(String(c.code).trim())));
  }

  if (codes && codes.length > 0 && isClaude) {
    const invalidStaticCodes = new Set(['90375', '94104', '94105', '94107', '94108', '548']);
    codes = codes.map(c => {
      const cleanCode = c.code ? String(c.code).trim() : null;
      return { ...c, code: cleanCode && !invalidStaticCodes.has(cleanCode) && /^\d{6}$/.test(cleanCode) ? cleanCode : null };
    }).filter(c => c.link || c.code || /claude|anthropic/i.test(`${c.subject || ''} ${c.snippet || ''}`));
  }

  if (codes && codes.length > 0) {
    const isAi = isAiLimitedPlatform(streamingName);
    let deviceStatus = null;
    if (isAi) {
      const profileIdent = targetAccount.Nombre || targetAccount.nombre || targetAccount['pin perfil'] || '';
      deviceStatus = registerDeviceRequest(cleanPhone || storageChatId, accountEmail || streamingName, null, 3, 3 * 60 * 1000, profileIdent, null, 'WhatsApp 310');
      if (!deviceStatus.canRequest) {
        await sendAndLog(
          `🤖 *Límite de dispositivos alcanzado (3/3)*\n\nHas alcanzado el límite de *3 dispositivos permitidos* para tu perfil de *${streamingName}*.\n\nPor políticas del servicio y seguridad, comunícate con un asesor para ayudarte. 😊`,
          true
        );
        return true;
      }
    }

    const latest = codes[0];
    const remMsg = isAi && deviceStatus
      ? `\n\n📱 *Dispositivos:* Te queda(n) *${deviceStatus.devicesRemaining}* dispositivo(s) disponible(s) (${deviceStatus.devicesUsed}/${deviceStatus.maxDevices} usados).`
      : '';
    let msgText = `🤖 *Acceso / Código encontrado para ${streamingName}* (${accountEmail}):\n\n`;
    if (latest.code) msgText += `🔢 *Código:* *${latest.code}*\n`;
    if (latest.link) msgText += `🔗 *Enlace de verificación:* ${latest.link}\n`;
    if (!latest.code && !latest.link && latest.subject) msgText += `📩 *Asunto:* ${latest.subject}\n`;
    msgText += `${remMsg}\n_Presiona el enlace o ingresa el código de inmediato en tu pantalla._`;
    await sendAndLog(msgText.trim(), false);
    return true;
  }

  const isFailure = totpService.isCodeFailureReport(rawText);
  await sendAndLog(
    isFailure
      ? `🤖 No encontré un código nuevo reciente en *${accountEmail}* para *${streamingName}*. Como me indicas que te está fallando, ya pasé tu caso a un asesor para revisarlo de inmediato.`
      : `🤖 No encontré códigos recientes en *${accountEmail}* para *${streamingName}*. Por favor, asegúrate de presionar *"Enviar código"* o *"Actualizar hogar"* en tu pantalla y vuelve a escribirme *"ya envié el código"*.`,
    isFailure
  );
  return true;
}

async function handleIncomingBaileysMessage(msg, batchOverride = null) {
  try {
    if (!msg || !msg.key) return;
    const remoteJid = String(msg.key.remoteJid || '');
    if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@g.us')) return;

    const rawId = String(msg.key.id || '');
    if (!batchOverride && rawId) {
      if (processedMsgIds.has(rawId)) return;
      processedMsgIds.add(rawId);
      if (processedMsgIds.size > 2000) {
        const first = processedMsgIds.values().next().value;
        processedMsgIds.delete(first);
      }
    }

    const senderName = String(msg.pushName || '').trim() || null;
    const altPhoneRaw = msg.key.remoteJidAlt || msg.key.senderPn || (!remoteJid.endsWith('@lid') ? remoteJid : '');
    let cleanPhone = normalizeColombianPhone(altPhoneRaw);
    if (!cleanPhone && remoteJid.endsWith('@lid')) {
      cleanPhone = await resolvePhoneForLid(remoteJid, senderName);
    }
    if (cleanPhone && remoteJid.endsWith('@lid')) {
      lidToPhoneMap.set(remoteJid, cleanPhone);
      phoneToLidMap.set(cleanPhone, remoteJid);
    }
    const storageChatId = cleanPhone ? `${cleanPhone}@c.us` : remoteJid;

    const extracted = extractMessageText(msg);
    const rawText = batchOverride ? batchOverride.rawText : extracted.text;
    const mediaKind = batchOverride ? batchOverride.mediaKind : extracted.mediaKind;
    const displayBody = batchOverride
      ? batchOverride.displayBody
      : (rawText || (mediaKind === 'audio' ? '[Nota de voz recibida en línea 310]' : mediaKind === 'image' ? '[Imagen/Comprobante recibido en línea 310]' : mediaKind ? `[Archivo ${mediaKind} recibido]` : ''));
    if (!String(displayBody || '').trim()) return;

    if (msg.key.fromMe) {
      await logToMariaDb({
        msgId: `true_${storageChatId}_${rawId || Date.now()}`,
        chatId: storageChatId,
        fromMe: true,
        body: displayBody,
        senderName: connectedPushname || 'Sheerit 310'
      });
      return;
    }

    const recentChatHistory = await getRecentChatHistory(storageChatId, remoteJid, 8);

    console.log(`📩 [Baileys-310] Mensaje de ${senderName || cleanPhone || remoteJid}: ${displayBody.slice(0, 120)}`);
    await logToMariaDb({
      msgId: `false_${storageChatId}_${rawId || Date.now()}`,
      chatId: storageChatId,
      fromMe: false,
      body: displayBody,
      senderName
    });

    // Sincronizar presencia básica en userStates de whatbot marcada como Línea 310
    await notifyWhatbotTicket({
      phone: cleanPhone || remoteJid,
      jid: storageChatId,
      lastMessage: displayBody,
      name: senderName,
      state: 'bot_active'
    });

    let userAccounts = [];
    if (cleanPhone && typeof apiService.getAccountsByPhone === 'function') {
      try {
        userAccounts = (await apiService.getAccountsByPhone(cleanPhone)) || [];
      } catch {}
    }

    if (cleanPhone) {
      baileysUserStates.set(storageChatId, { realPhone: cleanPhone, nombre: senderName || '' });
    }

    let mediaData = null;
    let isMedia = false;
    if ((mediaKind === 'image' || mediaKind === 'audio') && sock) {
      try {
        const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }) });
        if (buf && Buffer.isBuffer(buf)) {
          isMedia = true;
          const mime =
            mediaKind === 'audio'
              ? (msg.message?.audioMessage?.mimetype || 'audio/ogg')
              : (msg.message?.imageMessage?.mimetype || 'image/jpeg');
          mediaData = { data: buf.toString('base64'), mimeType: mime, mimetype: mime };
        }
      } catch (dlErr) {
        console.warn('[Baileys-310] No se pudo descargar media:', dlErr.message);
      }
    }

    const trimmedText = String(rawText || '').trim();
    if (trimmedText) {
      // A. Interceptor directo de códigos OTP / 2FA / enlace hogar
      const wantsCode = totpService.isCodeRequest(trimmedText) ||
        /\b(c[oó]digo|otp|2fa|token|hogar|verificaci[oó]n|enlace|link|pin|claucode|claudecode|ya\s+env[ií]e)\b/i.test(trimmedText);
      if (wantsCode) {
        const handledCode = await handleBaileysCodeRequest({
          rawText: trimmedText,
          remoteJid,
          cleanPhone,
          storageChatId,
          senderName,
          userAccounts
        });
        if (handledCode) return;
      }

      // B. Interceptor directo de entrega de credenciales / datos de cuenta / vencimiento
      const wantsCredentials = /\b(credencial|credenciales|contrase[ñn]a|clave|correo|datos\s+de\s+(?:mi\s+)?cuenta|acceso|accesos|mi\s+cuenta|mis\s+cuentas|cu[aá]ndo\s+vence|vencimiento|fecha\s+de\s+pago)\b/i.test(trimmedText);
      if (wantsCredentials && typeof billingService.processCheckCredentials === 'function') {
        try {
          const clientShim = createBaileysClientShim(remoteJid, cleanPhone, storageChatId, senderName);
          await billingService.processCheckCredentials(storageChatId, clientShim, trimmedText, '', baileysUserStates, userAccounts);
          if (clientShim.sentCount > 0) return;
        } catch (credErr) {
          console.warn('[Baileys-310] Error en processCheckCredentials:', credErr.message);
        }
      }
    }

    // C. Interceptor de comprobantes de pago (OCR IA: Nequi, Bancolombia claro/oscuro, Daviplata, Bre-V)
    if (mediaKind === 'image' && mediaData && typeof aiService.isPaymentReceipt === 'function') {
      try {
        const ocrCheck = await aiService.isPaymentReceipt(mediaData, recentChatHistory);
        if (ocrCheck && (ocrCheck.isReceipt || ocrCheck.ocrError)) {
          const clientShim = createBaileysClientShim(remoteJid, cleanPhone, storageChatId, senderName);
          if (ocrCheck.ocrError) {
            const fallbackMsg = '🤖 Recibimos tu imagen, pero en este momento no pudimos leerla automáticamente por un fallo técnico. Ya la pasé a nuestro equipo en la ticketera para validarla manualmente en segundos. 😊';
            await notifyWhatbotTicket({
              phone: cleanPhone || remoteJid,
              jid: storageChatId,
              lastMessage: `[Imagen de pago - Fallback manual por error OCR] ${displayBody}`.slice(0, 300),
              name: senderName,
              state: 'waiting_human'
            });
            await clientShim.sendMessage(remoteJid, fallbackMsg);
            return;
          }

          const refRaw = String(ocrCheck.reference || ocrCheck.transactionReference || '').trim();
          const amountNum = Number(ocrCheck.amount || 0);
          const amountStr = amountNum > 0 ? `$${amountNum.toLocaleString('es-CO')} COP` : 'no especificado';
          const bankStr = String(ocrCheck.bank || ocrCheck.paymentMethod || 'Transferencia').trim();
          const destStr = String(ocrCheck.destinationName || ocrCheck.destinationKey || '').trim();
          const platStr = String(ocrCheck.inferredPlatform || ocrCheck.platform || '').trim();

          let isDuplicateRef = false;
          if (refRaw && refRaw.length >= 4) {
            try {
              const [dupRows] = await pool.query(
                'SELECT id, user_id, amount FROM used_payment_references WHERE ref_code = ? LIMIT 1',
                [refRaw]
              );
              isDuplicateRef = Boolean(dupRows && dupRows.length > 0);
            } catch {}
          }

          // FASE 2: Validación cruzada en vivo con notificaciones bancarias en Gmail (Bre-B, Bancolombia, DaviPlata/Redeban)
          let gmailMatch = null;
          if (!isDuplicateRef && amountNum > 0 && typeof gmailService.findMatchingPayment === 'function') {
            try {
              gmailMatch = await gmailService.findMatchingPayment(amountNum, 180, cleanPhone || null, {
                reference: refRaw || null,
                receiptDateISO: ocrCheck.receiptDateISO || ocrCheck.date || null
              });
            } catch (gmErr) {
              console.warn('[Baileys-310] Error cruzando pago en Gmail:', gmErr.message);
            }
          }

          const isBankVerified = Boolean(gmailMatch && !isDuplicateRef);
          if (isBankVerified) {
            if (refRaw && refRaw.length >= 4) {
              try {
                await pool.query(
                  'INSERT IGNORE INTO used_payment_references (ref_code, user_id, amount) VALUES (?, ?, ?)',
                  [refRaw, storageChatId, amountNum]
                );
              } catch {}
            }
            if (typeof logValidatedPayment === 'function') {
              try {
                await logValidatedPayment({
                  phone: cleanPhone || remoteJid,
                  userId: storageChatId,
                  clientName: senderName || 'Cliente 310',
                  paymentType: 'baileys_310_ocr_verified',
                  platform: platStr || 'Por confirmar',
                  amount: amountNum,
                  paymentMethod: bankStr,
                  bank: bankStr,
                  destinationKey: ocrCheck.destinationKey || null,
                  destinationName: destStr || null,
                  transactionReference: refRaw || null,
                  gmailMatchId: gmailMatch.id || gmailMatch.messageId || null,
                  validationSource: 'baileys_310_gmail_match',
                  details: `Verificado en Gmail (${gmailMatch.subject || gmailMatch.account || 'banco'})`
                });
              } catch (logErr) {
                console.warn('[Baileys-310] Error registrando pago validado:', logErr.message);
              }
            }
          }

          // FASE 4: Auto-entrega / auto-renovación automática en Excel cuando el pago ya fue confirmado en Gmail/banco
          let autoDeliveredRows = [];
          if (isBankVerified && (platStr || (Array.isArray(userAccounts) && userAccounts.length === 1))) {
            try {
              const targetPlatformName = platStr || String(userAccounts[0].Streaming || userAccounts[0].plataforma || userAccounts[0].Plataforma || '').trim();
              if (targetPlatformName) {
                const saleState = {
                  nombre: senderName || 'Cliente WhatsApp',
                  realPhone: cleanPhone || null,
                  items: [{ platform: { name: targetPlatformName }, name: targetPlatformName, quantity: 1, price: amountNum }],
                  total: amountNum,
                  durationMonths: 1,
                  subscriptionType: 'mensual',
                  isRenewal: Array.isArray(userAccounts) && userAccounts.some(a =>
                    String(a.Streaming || a.plataforma || '').toLowerCase().includes(targetPlatformName.toLowerCase().split(' ')[0])
                  )
                };
                const results = await recordNewSale(storageChatId, saleState, bankStr, 1, clientShim);
                if (Array.isArray(results)) {
                  autoDeliveredRows = results.filter(r => r && r.status === 'success' && !r.manualActivationRequired && r.correo);
                }
              }
            } catch (autoErr) {
              console.warn('[Baileys-310] Error en auto-entrega Fase 4 (fallback a ticketera):', autoErr.message);
            }
          }

          if (autoDeliveredRows.length > 0) {
            const credsBlocks = autoDeliveredRows.map(r => {
              const lines = [
                `📺 *${r.name || platStr || 'SERVICIO'}*`,
                `📧 Correo: \`${r.correo}\``,
                r['contraseña'] ? `🔑 Clave: \`${r['contraseña']}\`` : null,
                r.pin ? `🔒 PIN: \`${r.pin}\`` : null,
                r.vencimiento ? `📅 Vence: *${r.vencimiento}*` : null
              ].filter(Boolean);
              return lines.join('\n');
            }).join('\n\n');

            await notifyWhatbotTicket({
              phone: cleanPhone || remoteJid,
              jid: storageChatId,
              lastMessage: `[PAGO OCR 310 - ✅ AUTO-ENTREGADO] ${amountStr} | ${bankStr} | Fila(s): ${autoDeliveredRows.map(r => r.rowNumber).join(',')}`.slice(0, 300),
              name: senderName,
              state: 'resolved'
            });

            const deliveredMsg =
              `🤖 *¡Pago verificado en banco y servicio activado al instante! 🎉*\n\n` +
              `• *Valor:* ${amountStr}\n` +
              `• *Medio:* ${bankStr}\n` +
              (refRaw ? `• *Referencia:* ${refRaw}\n` : '') +
              `\nAquí tienes tus accesos actualizados:\n\n${credsBlocks}\n\n` +
              `¡Gracias por tu compra! Si necesitas código de verificación o soporte, escríbenos por aquí. 😊`;

            await clientShim.sendMessage(remoteJid, deliveredMsg);
            return;
          }

          const summaryParts = [
            `[PAGO OCR 310${isDuplicateRef ? ' - ⚠️ REF DUPLICADA' : isBankVerified ? ' - ✅ CONFIRMADO EN BANCO/GMAIL' : ' - PENDIENTE VERIF'}]`,
            `Monto: ${amountStr}`,
            `Banco: ${bankStr}`,
            refRaw ? `Ref: ${refRaw}` : null,
            destStr ? `Destino: ${destStr}` : null,
            platStr ? `Plat: ${platStr}` : null
          ].filter(Boolean);
          const ticketSummary = summaryParts.join(' | ');

          await notifyWhatbotTicket({
            phone: cleanPhone || remoteJid,
            jid: storageChatId,
            lastMessage: ticketSummary.slice(0, 300),
            name: senderName,
            state: 'waiting_human'
          });

          const replyMsg = isDuplicateRef
            ? `⚠️ Recibimos tu comprobante (${amountStr}, ${bankStr}, Ref: *${refRaw}*), pero esa referencia ya aparece registrada anteriormente en nuestro sistema. Ya lo escalé a un asesor humano para revisarlo contigo. 😊`
            : isBankVerified
              ? `🤖 *¡Pago confirmado en nuestro banco! ✅*\n\n` +
                `• *Valor:* ${amountStr}\n` +
                `• *Medio:* ${bankStr}\n` +
                (refRaw ? `• *Referencia:* ${refRaw}\n` : '') +
                (platStr ? `• *Servicio detectado:* ${platStr}\n` : '') +
                `\nYa quedó registrado como *verificado* y un asesor prioritario en esta línea te activa/entrega tus accesos enseguida. ¡Gracias por tu compra! 🎉`
              : `🤖 ¡Comprobante recibido! ✅\n\n` +
                `• *Valor:* ${amountStr}\n` +
                `• *Medio:* ${bankStr}\n` +
                (refRaw ? `• *Referencia:* ${refRaw}\n` : '') +
                (platStr ? `• *Servicio detectado:* ${platStr}\n` : '') +
                `\nYa lo pasé a validación prioritaria con un asesor en esta línea para activar/renovar tu servicio enseguida. ¡Gracias por tu pago! 😊`;

          await clientShim.sendMessage(remoteJid, replyMsg);
          return;
        }
      } catch (ocrErr) {
        console.warn('[Baileys-310] Error en interceptor OCR de pago:', ocrErr.message);
      }
    }

    let replyText = '';
    let needsEscalation = false;

    try {
      const fb = await aiService.generateEmpatheticFallback(
        rawText || displayBody,
        isMedia,
        recentChatHistory,
        mediaData,
        userAccounts,
        storageChatId,
        null,
        null,
        { channel: 'baileys_310_bilateral', customerName: senderName }
      );
      replyText = String(fb?.replyMessage || '').trim();
      needsEscalation = Boolean(fb?.needsEscalation);
    } catch (aiErr) {
      console.warn('[Baileys-310] Error en respuesta IA:', aiErr.message);
      needsEscalation = true;
    }

    if (!replyText) {
      needsEscalation = true;
      replyText =
        `🤖 ¡Hola${senderName ? ` *${senderName}*` : ''}! Recibimos tu mensaje en esta línea temporal (${LINE_310_DISPLAY}). Ya lo pasé a nuestro equipo en la ticketera para atenderte de inmediato.`;
    }

    if (needsEscalation) {
      await notifyWhatbotTicket({
        phone: cleanPhone || remoteJid,
        jid: storageChatId,
        lastMessage: displayBody,
        name: senderName,
        state: 'waiting_human'
      });
    }

    const finalReply = maybeAppendMigrationNotice(cleanPhone || remoteJid, replyText);
    await sock.sendMessage(remoteJid, { text: finalReply });
    await logToMariaDb({
      msgId: `true_${storageChatId}_b310_${Date.now()}`,
      chatId: storageChatId,
      fromMe: true,
      body: finalReply,
      senderName: 'Bot 310 (Baileys)'
    });
  } catch (err) {
    console.error('[Baileys-310] Error procesando mensaje entrante:', err.message);
  }
}

async function flushBaileysBatch(remoteJid) {
  const batch = pendingBaileysBatches.get(remoteJid);
  if (!batch) return;
  pendingBaileysBatches.delete(remoteJid);
  clearTimeout(batch.timer);
  const items = batch.items || [];
  if (items.length === 0) return;

  const mediaItem = items.find(i => i.mediaKind === 'image' || i.mediaKind === 'audio');
  const primaryItem = mediaItem || items[items.length - 1];
  const combinedRawText = items.map(i => String(i.text || '').trim()).filter(Boolean).join('\n');
  const combinedDisplayBody = items.map(i => String(i.displayBody || '').trim()).filter(Boolean).join('\n');

  await handleIncomingBaileysMessage(primaryItem.msg, {
    rawText: combinedRawText,
    displayBody: combinedDisplayBody,
    mediaKind: primaryItem.mediaKind
  });
}

// FASE 3: Comandos administrativos @bot en grupos oficiales (cuando el 311 está offline)
async function handleBaileysGroupCommand(msg, groupJid, rawText) {
  const text = String(rawText || '').trim();
  const lower = text.toLowerCase();
  const sendGroup = async (body) => {
    if (!sock || waStatus !== 'CONNECTED') return;
    await sock.sendMessage(groupJid, { text: String(body) });
  };

  try {
    if (lower === '@restart' || lower === '!restart' || lower.startsWith('@bot restart') || lower.startsWith('@bot reiniciar')) {
      const { exec } = require('child_process');
      await sendGroup('🔄 *Reiniciando servicios PM2 desde Línea 310...* En unos segundos vuelven en línea.');
      setTimeout(() => {
        exec('pm2 restart sheerit-api whatbot whatbot-310-baileys', (err) => {
          if (err) console.error('[Baileys-310 Group Restart] Error:', err.message);
        });
      }, 1500);
      return;
    }

    if (lower === '@bot estado' || lower === '@bot status') {
      const odHealth = typeof apiService.getOneDriveHealth === 'function' ? apiService.getOneDriveHealth() : null;
      let memTxt = 'N/D';
      try {
        const sysMon = require('./systemMonitorService');
        const m = typeof sysMon.getMemorySnapshot === 'function' ? sysMon.getMemorySnapshot() : null;
        if (m) memTxt = `RAM ${m.ramUsedPct}% | Swap ${m.swapUsedPct}%`;
      } catch {}
      await sendGroup(
        `📊 *ESTADO DEL SISTEMA (Línea 310 - Baileys)*\n\n` +
        `• *Línea 310:* ${waStatus} (${connectedPhone || '573107946794'})\n` +
        `• *OneDrive:* ${odHealth ? (odHealth.ok ? '✅ OK' : `⚠️ ${odHealth.lastError || 'Con fallos'}`) : 'N/D'}\n` +
        `• *Memoria VPS:* ${memTxt}\n` +
        `• *OCR Pagos + Gmail:* ✅ Activo\n` +
        `• *Grupos @bot:* ✅ Activo`
      );
      return;
    }

    if (lower === '@bot renovar-onedrive' || lower === '@bot renovar onedrive') {
      const { startDeviceCodeAuth } = require('./oneDriveAuthService');
      await sendGroup('⏳ Generando código de dispositivo de Microsoft OneDrive...');
      startDeviceCodeAuth((info) => {
        sendGroup(`🔐 *AUTORIZACIÓN ONEDRIVE*\n\n${info.message || `Abre ${info.verificationUri} e ingresa el código: *${info.userCode}*`}`).catch(() => {});
      }).then(() => {
        sendGroup('✅ *OneDrive renovado y sincronizado correctamente.*').catch(() => {});
      }).catch((err) => {
        sendGroup(`❌ Error renovando OneDrive: ${err.message}`).catch(() => {});
      });
      return;
    }

    const fakeGroupMsg = {
      from: groupJid,
      body: text,
      reply: async (replyBody) => sendGroup(replyBody)
    };
    const groupClientShim = {
      sendMessage: async (dest, content) => {
        const jid = toBaileysJid(dest) || dest;
        if (!jid) return;
        const body = typeof content === 'string' ? content : String(content?.text || '');
        return sock.sendMessage(jid, { text: body });
      }
    };

    const isAutoCobros = [
      '@bot cobros automáticos', '@bot cobros automaticos',
      '@bot haz los cobros', '@bot porfa haz los cobros',
      '@bot inicia cobranza', '@bot cobros'
    ].includes(lower);
    if (isAutoCobros && typeof billingService.handleAutoCobros === 'function') {
      await billingService.handleAutoCobros(fakeGroupMsg, groupJid, baileysUserStates, baileysPendingConfirmations, groupClientShim);
      return;
    }

    const isCobrosConfirm = /^@bot\s+(confirmar|confirma|cancelar|cancela)\s+cobros?(\s+(forzar|force|repetir|pendientes))?$/i.test(lower);
    if (isCobrosConfirm && typeof billingService.handleAwaitingCobrosConfirmation === 'function') {
      await billingService.handleAwaitingCobrosConfirmation(fakeGroupMsg, groupJid, baileysUserStates, baileysPendingConfirmations, groupClientShim);
      return;
    }

    // FASE 6: Fallback analítico a adminQueries.processAdminQuery para otras consultas @bot en grupos
    if (lower.startsWith('@bot ')) {
      const queryText = text.replace(/^@bot\s+/i, '').trim();
      if (queryText) {
        const { processAdminQuery } = require('./adminQueries');
        await processAdminQuery(fakeGroupMsg, queryText, baileysUserStates, groupClientShim);
      }
      return;
    }
  } catch (gErr) {
    console.error('[Baileys-310 Group Cmd] Error:', gErr.message);
    await sendGroup(`❌ Error ejecutando comando en 310: ${gErr.message}`).catch(() => {});
  }
}

function enqueueBaileysIncomingMessage(msg) {
  if (!msg || !msg.key) return;
  const remoteJid = String(msg.key.remoteJid || '');
  if (!remoteJid || remoteJid === 'status@broadcast') return;

  const rawId = String(msg.key.id || '');
  if (rawId) {
    if (processedMsgIds.has(rawId)) return;
    processedMsgIds.add(rawId);
    if (processedMsgIds.size > 2000) {
      const first = processedMsgIds.values().next().value;
      processedMsgIds.delete(first);
    }
  }

  // FASE 3: Atender solo comandos explícitos @bot / @restart en grupos administrativos autorizados
  if (remoteJid.endsWith('@g.us')) {
    if (!ADMIN_GROUP_IDS.has(remoteJid)) return;
    const { text } = extractMessageText(msg);
    const trimmed = String(text || '').trim();
    if (!trimmed) return;
    if (/^(@bot\b|@restart\b|!restart\b)/i.test(trimmed)) {
      handleBaileysGroupCommand(msg, remoteJid, trimmed).catch(() => {});
    }
    return;
  }

  if (msg.key.fromMe) {
    handleIncomingBaileysMessage(msg, null).catch(() => {});
    return;
  }

  const { text, mediaKind } = extractMessageText(msg);
  const displayBody = text || (mediaKind === 'audio' ? '[Nota de voz recibida en línea 310]' : mediaKind === 'image' ? '[Imagen/Comprobante recibido en línea 310]' : mediaKind ? `[Archivo ${mediaKind} recibido]` : '');
  if (!String(displayBody || '').trim()) return;

  let entry = pendingBaileysBatches.get(remoteJid);
  if (!entry) {
    entry = { items: [], timer: null };
    pendingBaileysBatches.set(remoteJid, entry);
  }
  entry.items.push({ msg, text, mediaKind, displayBody });
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    flushBaileysBatch(remoteJid).catch(err => {
      console.error('[Baileys-310] Error en flushBaileysBatch:', err.message);
    });
  }, BAILEYS_BATCH_DEBOUNCE_MS);
}

async function startBaileysSocket() {
  if (isShuttingDown) return;
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version;
    try {
      const v = await fetchLatestBaileysVersion();
      version = v?.version;
    } catch {}

    sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: baileys.Browsers ? baileys.Browsers.ubuntu('Chrome') : ['Ubuntu', 'Chrome', '22.04.4'],
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('contacts.upsert', (contacts) => registerContactLidMapping(contacts));
    sock.ev.on('contacts.update', (contacts) => registerContactLidMapping(contacts));
    sock.ev.on('messaging-history.set', ({ contacts }) => {
      if (Array.isArray(contacts)) registerContactLidMapping(contacts);
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        waStatus = 'QR_READY';
        latestQrText = qr;
        try {
          latestQrDataUrl = await qrcode.toDataURL(qr, { width: 320, margin: 2 });
        } catch {}
        console.log('📲 [Baileys-310] Código QR listo para escanear en /api/admin/baileys-310/qr');
      }
      if (connection === 'open') {
        waStatus = 'CONNECTED';
        latestQrText = null;
        latestQrDataUrl = null;
        const meId = sock?.user?.id || '';
        connectedPhone = normalizeColombianPhone(meId.split(':')[0]);
        connectedPushname = sock?.user?.name || 'Sheerit 310';
        console.log(`✅ [Baileys-310] Conectado con ${connectedPhone || meId} (${connectedPushname})`);
      } else if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errMsg = lastDisconnect?.error?.message || '';
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        waStatus = 'DISCONNECTED';
        console.warn(`⚠️ [Baileys-310] Conexión cerrada (code=${statusCode}, loggedOut=${loggedOut}): ${errMsg}`);
        if (loggedOut) {
          try {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          } catch {}
        }
        if (!isShuttingDown) {
          clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => startBaileysSocket(), loggedOut ? 2500 : 4000);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' || !Array.isArray(messages)) return;
      for (const m of messages) {
        enqueueBaileysIncomingMessage(m);
      }
    });
  } catch (err) {
    console.error('[Baileys-310] Error iniciando socket Baileys:', err.message);
    if (!isShuttingDown) {
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => startBaileysSocket(), 5000);
    }
  }
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '10mb' }));

app.get('/status', (req, res) => {
  res.json({
    success: true,
    line: '310',
    status: waStatus,
    phone: connectedPhone,
    pushname: connectedPushname,
    hasQr: Boolean(latestQrDataUrl),
    qrDataUrl: latestQrDataUrl
  });
});

app.get('/qr', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (waStatus === 'CONNECTED') {
    return res.send(`<!doctype html><html><head><meta charset="utf-8"><title>Sheerit Baileys 310</title><style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}.card{background:#1e293b;border:1px solid #334155;border-radius:18px;padding:32px;text-align:center;max-width:420px}h2{color:#34d399;margin-top:0}</style></head><body><div class="card"><h2>✅ Línea 310 Conectada en Baileys</h2><p>Número activo: <b>+${connectedPhone || '573107946794'}</b></p><p style="color:#94a3b8;font-size:13px">Sin Chromium · Consumo ~60MB RAM · Solo entrantes + Ticketera.</p></div></body></html>`);
  }
  return res.send(`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="8"><title>QR Línea 310 - Baileys</title><style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}.card{background:#1e293b;border:1px solid #334155;border-radius:18px;padding:28px;text-align:center;max-width:420px}img{border-radius:12px;background:#fff;padding:8px;max-width:280px}</style></head><body><div class="card"><h2 style="margin-top:0;color:#c084fc">📱 Conectar Línea 310 (Baileys)</h2>${
    latestQrDataUrl
      ? `<p style="font-size:13px;color:#cbd5e1">Escanea este QR desde WhatsApp del <b>310 794 6794</b>:</p><img src="${latestQrDataUrl}" alt="QR Baileys 310"/><p style="font-size:12px;color:#94a3b8;margin-top:12px">Se actualiza automáticamente cada 8s...</p>`
      : `<p style="color:#fbbf24">Generando código QR Baileys... recargando en 8s.</p>`
  }</div></body></html>`);
});

app.post('/send', async (req, res) => {
  try {
    const { phone, message } = req.body || {};
    if (!phone || !message) {
      return res.status(400).json({ success: false, message: 'phone y message son obligatorios' });
    }
    if (!sock || waStatus !== 'CONNECTED') {
      return res.status(503).json({ success: false, message: 'Línea 310 (Baileys) aún no está conectada.' });
    }
    let targetJid = toBaileysJid(phone);
    if (!targetJid) {
      return res.status(400).json({ success: false, message: 'Número o JID inválido para enviar por Baileys 310.' });
    }
    try {
      await sock.sendMessage(targetJid, { text: String(message) });
    } catch (sendErr) {
      // Baileys 6.7.x puede responder "bad-request" con @s.whatsapp.net para contactos con sesión @lid activa
      if (targetJid.endsWith('@s.whatsapp.net') && /bad-request|not-authorized|item-not-found/i.test(String(sendErr?.message || ''))) {
        const lidFallback = await resolveFallbackLidForPhone(phone);
        if (lidFallback) {
          targetJid = lidFallback;
          await sock.sendMessage(targetJid, { text: String(message) });
        } else {
          throw sendErr;
        }
      } else {
        throw sendErr;
      }
    }
    const storageChatId = toStorageChatId(targetJid);
    await logToMariaDb({
      msgId: `true_${storageChatId}_b310_${Date.now()}`,
      chatId: storageChatId,
      fromMe: true,
      body: String(message),
      senderName: connectedPushname || 'Asesor 310'
    });
    res.json({
      success: true,
      sentFromLine: '310',
      sentFromPhone: connectedPhone || '573107946794',
      targetJid
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// FASE 5: Envío de notas de voz (PTT) desde el panel por Línea 310
app.post('/send-audio', async (req, res) => {
  try {
    const { phone, audio, mimetype, agentName } = req.body || {};
    if (!phone || !audio) {
      return res.status(400).json({ success: false, message: 'phone y audio son obligatorios' });
    }
    if (!sock || waStatus !== 'CONNECTED') {
      return res.status(503).json({ success: false, message: 'Línea 310 (Baileys) aún no está conectada.' });
    }
    let targetJid = toBaileysJid(phone);
    if (!targetJid) {
      return res.status(400).json({ success: false, message: 'Número o JID inválido para enviar audio por Baileys 310.' });
    }
    const cleanBase64 = String(audio).includes(',') ? String(audio).split(',')[1] : String(audio);
    const audioBuf = Buffer.from(cleanBase64, 'base64');
    const cleanMime = String(mimetype || 'audio/ogg; codecs=opus').split(';')[0].trim() === 'audio/ogg'
      ? 'audio/ogg; codecs=opus'
      : String(mimetype || 'audio/ogg; codecs=opus');

    await sock.sendMessage(targetJid, {
      audio: audioBuf,
      mimetype: cleanMime,
      ptt: true
    });

    const storageChatId = toStorageChatId(targetJid);
    await logToMariaDb({
      msgId: `true_${storageChatId}_b310_aud_${Date.now()}`,
      chatId: storageChatId,
      fromMe: true,
      body: '🎙️ Nota de voz',
      senderName: agentName || connectedPushname || 'Asesor 310'
    });
    res.json({
      success: true,
      sentFromLine: '310',
      sentFromPhone: connectedPhone || '573107946794',
      targetJid
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// FASE 6: Envío de alertas administrativas a grupos oficiales por Línea 310 cuando el 311 está offline
app.get('/groups', async (req, res) => {
  try {
    if (!sock || waStatus !== 'CONNECTED') {
      return res.status(503).json({ success: false, message: 'Línea 310 (Baileys) aún no está conectada.' });
    }
    const groupsObj = await sock.groupFetchAllParticipating();
    const groups = Object.values(groupsObj || {}).map(g => ({
      id: g.id,
      subject: g.subject,
      size: Array.isArray(g.participants) ? g.participants.length : 0,
      isAdminAllowed: ADMIN_GROUP_IDS.has(g.id)
    }));
    res.json({ success: true, count: groups.length, groups });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/send-group', async (req, res) => {
  try {
    const { groupId, message } = req.body || {};
    if (!groupId || !message) {
      return res.status(400).json({ success: false, message: 'groupId y message son obligatorios' });
    }
    if (!ADMIN_GROUP_IDS.has(String(groupId))) {
      return res.status(403).json({ success: false, message: 'Grupo no autorizado para alertas 310' });
    }
    if (!sock || waStatus !== 'CONNECTED') {
      return res.status(503).json({ success: false, message: 'Línea 310 (Baileys) aún no está conectada.' });
    }
    const gJid = String(groupId);
    try {
      await sock.groupMetadata(gJid);
    } catch (metaErr) {
      console.warn('[Baileys-310 /send-group] groupMetadata warning:', metaErr.message);
    }
    await sock.sendMessage(gJid, { text: String(message) });
    res.json({ success: true, sentFromLine: '310', groupId: gJid });
  } catch (err) {
    console.error('[Baileys-310 /send-group] Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/health', (req, res) => {
  res.json({
    success: true,
    service: 'whatbot-310-baileys',
    status: waStatus,
    phone: connectedPhone,
    uptimeSec: Math.round(process.uptime())
  });
});

const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`🟣 [whatbot-310-baileys] Worker Baileys 310 escuchando en 127.0.0.1:${PORT}`);
  startBaileysSocket();
});

function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n🛑 [whatbot-310-baileys] Señal ${signal} recibida. Cerrando...`);
  clearTimeout(reconnectTimer);
  try { sock?.end?.(); } catch {}
  try { server.close(() => process.exit(0)); } catch { process.exit(0); }
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
