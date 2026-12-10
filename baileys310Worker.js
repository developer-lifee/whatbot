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
    await fetch(`${WHATBOT_INTERNAL_URL}/internal/baileys-310/mark-ticket`, {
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
  } catch (err) {
    console.warn('[Baileys-310] No se pudo marcar ticket en whatbot:', err.message);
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

async function handleIncomingBaileysMessage(msg) {
  try {
    if (!msg || !msg.key) return;
    const remoteJid = String(msg.key.remoteJid || '');
    if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@g.us')) return;

    const rawId = String(msg.key.id || '');
    if (rawId) {
      if (processedMsgIds.has(rawId)) return;
      processedMsgIds.add(rawId);
      if (processedMsgIds.size > 2000) {
        const first = processedMsgIds.values().next().value;
        processedMsgIds.delete(first);
      }
    }

    const altPhoneRaw = msg.key.remoteJidAlt || msg.key.senderPn || (!remoteJid.endsWith('@lid') ? remoteJid : '');
    const cleanPhone = normalizeColombianPhone(altPhoneRaw);
    if (cleanPhone && remoteJid.endsWith('@lid')) {
      phoneToLidMap.set(cleanPhone, remoteJid);
    }
    const storageChatId = cleanPhone ? `${cleanPhone}@c.us` : remoteJid;
    const senderName = String(msg.pushName || '').trim() || null;

    const { text: rawText, mediaKind } = extractMessageText(msg);
    const displayBody = rawText || (mediaKind === 'audio' ? '[Nota de voz recibida en línea 310]' : mediaKind === 'image' ? '[Imagen/Comprobante recibido en línea 310]' : mediaKind ? `[Archivo ${mediaKind} recibido]` : '');
    if (!displayBody.trim()) return;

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

    let replyText = '';
    let needsEscalation = false;

    try {
      const fb = await aiService.generateEmpatheticFallback(
        rawText || displayBody,
        isMedia,
        '',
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
        await handleIncomingBaileysMessage(m);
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
