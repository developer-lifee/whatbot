'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { pool } = require('../database');
const { isAdminAuthorized } = require('../middleware/requireAdminAuth');
const { saveMessage } = require('../messageLogger');
const paymentDecisionService = require('../services/paymentDecisionService');

const ROOT_DIR = path.resolve(__dirname, '..');

const _waAvatarCache = new Map();
const WA_AVATAR_TTL_FOUND_MS = 6 * 60 * 60 * 1000;
const WA_AVATAR_TTL_MISS_MS = 30 * 60 * 1000;

let __reactionsTableReady = false;
async function ensureMessageReactionsTable(dbPool = pool) {
    if (__reactionsTableReady) return;
    await dbPool.query(`
        CREATE TABLE IF NOT EXISTS message_reactions (
            message_id VARCHAR(191) NOT NULL,
            sender_id VARCHAR(128) NOT NULL,
            emoji VARCHAR(32) NOT NULL,
            is_from_me TINYINT(1) NOT NULL DEFAULT 0,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (message_id, sender_id),
            KEY idx_msg_react_id (message_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    __reactionsTableReady = true;
}

function registerAdminChatRoutes(app, ctx = {}) {
    const {
        getClient,
        userStates,
        saveUserStates,
        resolveJidForPhone,
        resolveClaimedTimestamp
    } = ctx;

    const getLiveClient = () => (typeof getClient === 'function' ? getClient() : null);

    app.get('/api/admin/chat-messages', async (req, res) => {
        try {
            const client = getLiveClient();
            const { phone } = req.query;
            if (!phone) return res.status(400).json({ error: 'Falta el número de teléfono' });

            const rawPhone = phone.trim();
            const targetChatId = await resolveJidForPhone(rawPhone);
            const cleanDigits = rawPhone.replace(/\D/g, '');
            const clean10 = cleanDigits.slice(-10);

            // 1. Obtener el historial de la base de datos buscando por todos los posibles identificadores del chat
            let [rows] = await pool.query(
                `SELECT * FROM messages 
                 WHERE (chat_id = ? 
                    OR chat_id = ? 
                    OR chat_id = ? 
                    OR chat_id = ?
                    OR (LENGTH(?) >= 10 AND (chat_id LIKE ? OR sender_id LIKE ?)))
                    AND ((body IS NOT NULL AND TRIM(body) <> '') OR media_path IS NOT NULL)
                 ORDER BY created_at DESC LIMIT 60`,
                [
                    rawPhone,
                    targetChatId,
                    `${cleanDigits}@lid`,
                    `${cleanDigits}@c.us`,
                    clean10,
                    `%${clean10}%`,
                    `%${clean10}%`
                ]
            );

            // 2. REGLA MULTIVERSAL: Auto-sincronización en vivo con WhatsApp Puppeteer si la BD no tiene mensajes
            if ((!rows || rows.length === 0) && client && client.info) {
                try {
                    console.log(`[Auto-Sync Universal] 🔄 Sincronizando historial en vivo para @${phone} (JID: ${targetChatId})...`);
                    let liveChat = null;
                    const candidates = [targetChatId, rawPhone, `${cleanDigits}@lid`, `57${clean10}@c.us`, `${clean10}@c.us`].filter(Boolean);
                    for (const cId of candidates) {
                        try {
                            liveChat = await client.getChatById(cId);
                            if (liveChat) break;
                        } catch (e) {}
                    }

                    if (liveChat) {
                        await liveChat.syncHistory().catch(() => { });
                        const liveMsgs = await liveChat.fetchMessages({ limit: 60 }).catch(() => []);

                        for (const m of liveMsgs) {
                            try {
                                await saveMessage(m);
                            } catch (sErr) { }
                        }

                        // Vincular customer_phone en tabla chats si es un chat LID
                        if (clean10 && liveChat.id && liveChat.id._serialized) {
                            try {
                                await pool.query(
                                    `INSERT INTO chats (chat_id, customer_phone, last_message_time) 
                                      VALUES (?, ?, NOW()) 
                                      ON DUPLICATE KEY UPDATE customer_phone = VALUES(customer_phone)`,
                                    [liveChat.id._serialized, clean10.length === 10 ? '57' + clean10 : clean10]
                                );
                            } catch (e) { }
                        }

                        // Re-consultar la base de datos recién actualizada
                        [rows] = await pool.query(
                            `SELECT * FROM messages 
                             WHERE (chat_id = ? 
                                OR chat_id = ? 
                                OR chat_id = ? 
                                OR (LENGTH(?) >= 10 AND chat_id LIKE ?))
                                AND ((body IS NOT NULL AND TRIM(body) <> '') OR media_path IS NOT NULL)
                             ORDER BY created_at DESC LIMIT 60`,
                            [rawPhone, targetChatId, liveChat.id._serialized, clean10, `%${clean10}%`]
                        );
                    }
                } catch (syncErr) {
                    console.error('[Auto-Sync Universal] Error durante sincronización en vivo:', syncErr.message);
                }
            }

            const formatted = (rows || []).filter(m => (m.body && m.body.trim() !== '') || !!m.media_path).map(m => ({
                id: m.message_id || `msg_${m.id}`,
                body: m.body || (m.media_path ? '📷 Foto / Archivo' : ''),
                fromMe: m.is_from_me === 1 || m.direction === 'outbound',
                timestamp: new Date(m.created_at).getTime(),
                type: m.message_type || (m.media_path ? 'media' : 'text'),
                hasMedia: !!m.media_path,
                mediaPath: m.media_path,
                mediaMime: m.media_mime,
                reactions: []
            })).reverse();

            // Adjuntar reacciones de WhatsApp si existen
            const msgIds = formatted.map(m => m.id).filter(id => id && !String(id).startsWith('msg_'));
            if (msgIds.length > 0) {
                try {
                    await ensureMessageReactionsTable(pool);
                    const [reactRows] = await pool.query(
                        `SELECT message_id, emoji, is_from_me FROM message_reactions WHERE message_id IN (?)`,
                        [msgIds]
                    );
                    if (reactRows && reactRows.length > 0) {
                        const reactMap = new Map();
                        for (const rr of reactRows) {
                            if (!rr.emoji) continue;
                            if (!reactMap.has(rr.message_id)) reactMap.set(rr.message_id, new Map());
                            const emMap = reactMap.get(rr.message_id);
                            const prev = emMap.get(rr.emoji) || { emoji: rr.emoji, count: 0, fromMe: false };
                            prev.count += 1;
                            if (rr.is_from_me === 1) prev.fromMe = true;
                            emMap.set(rr.emoji, prev);
                        }
                        for (const fm of formatted) {
                            const emMap = reactMap.get(fm.id);
                            if (emMap) fm.reactions = Array.from(emMap.values());
                        }
                    }
                } catch (reactErr) {
                    console.warn('[Reactions] Error cargando reacciones:', reactErr.message);
                }
            }

            return res.json(formatted);
        } catch (err) {
            console.error('Error fetching chat messages from DB:', err.message);
            return res.status(500).json({ error: 'Error interno al obtener los mensajes del chat' });
        }
    });

    app.get('/api/admin/chat-avatar', async (req, res) => {
        try {
            if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const phone = String(req.query.phone || '').trim();
            if (!phone) return res.status(400).json({ success: false, url: null });

            const cached = _waAvatarCache.get(phone);
            if (cached && cached.expiresAt > Date.now()) {
                return res.json({ success: true, url: cached.url, cached: true });
            }

            const client = getLiveClient();
            if (!client || !client.info) {
                return res.json({ success: true, url: null, ready: false });
            }

            let targetChatId = phone;
            if (!phone.includes('@')) {
                try {
                    targetChatId = await resolveJidForPhone(phone);
                } catch (_) {
                    const digits = phone.replace(/\D/g, '');
                    targetChatId = digits ? `${digits}@c.us` : phone;
                }
            }

            let url = null;
            try {
                url = (await client.getProfilePicUrl(targetChatId)) || null;
            } catch (_) {
                url = null;
            }

            _waAvatarCache.set(phone, {
                url,
                expiresAt: Date.now() + (url ? WA_AVATAR_TTL_FOUND_MS : WA_AVATAR_TTL_MISS_MS)
            });
            return res.json({ success: true, url });
        } catch (err) {
            return res.json({ success: true, url: null });
        }
    });

    app.post('/api/admin/chat-messages/sync', async (req, res) => {
        try {
            const client = getLiveClient();
            const { phone } = req.body;
            if (!phone) return res.status(400).json({ error: 'Falta el número de teléfono' });

            if (!client || !client.info) {
                return res.status(503).json({ error: 'WhatsApp client is not ready' });
            }

            const targetChatId = await resolveJidForPhone(phone);

            const chat = await client.getChatById(targetChatId);
            await chat.syncHistory().catch(() => { });
            const messages = await chat.fetchMessages({ limit: 50 });

            // Guardar/actualizar en base de datos de manera secuencial para no saturar
            for (const msg of messages) {
                try {
                    await saveMessage(msg);
                } catch (err) {
                    console.error('Error guardando mensaje en sincronización:', err.message);
                }
            }

            // Recuperar historial actualizado desde la base de datos usando el ID resuelto
            const [rows] = await pool.query(
                `SELECT * FROM messages WHERE chat_id = ? AND ((body IS NOT NULL AND TRIM(body) <> '') OR media_path IS NOT NULL) ORDER BY created_at DESC LIMIT 40`,
                [targetChatId]
            );

            const formatted = rows.filter(m => (m.body && m.body.trim() !== '') || !!m.media_path).map(m => ({
                id: m.message_id,
                body: m.body || '',
                fromMe: m.direction ? (m.direction === 'outbound') : (m.is_from_me === 1 || m.isFromMe === 1),
                timestamp: new Date(m.created_at).getTime(),
                type: m.message_type || 'text',
                hasMedia: !!m.media_path,
                mediaPath: m.media_path,
                mediaMime: m.media_mime
            }));

            formatted.reverse();
            res.json({ success: true, messages: formatted });
        } catch (e) {
            res.status(500).json({ success: false, error: e.message });
        }
    });

    app.post('/api/admin/chat-messages/send', async (req, res) => {
        try {
            const client = getLiveClient();
            const { phone, message, emoji, agentName, fromLine, overrideCartTotal, clearCart } = req.body;
            if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
            if (!phone || !message) return res.status(400).json({ success: false, message: 'Faltan campos obligatorios' });

            // Concatenar el emoji del asesor si está presente
            const prefix = emoji ? `${emoji.trim()} ` : '';
            const finalMessage = prefix + message;

            // Extraer total si el mensaje contiene una nueva cotización/combo explícita (regla centralizada)
            const applyCartUpdate = (baseState) => {
                const safeBase = baseState && typeof baseState === 'object' ? baseState : {};
                const updated = paymentDecisionService.applyCartUpdate(safeBase, {
                    finalMessage,
                    overrideCartTotal,
                    clearCart
                });
                if (updated !== safeBase && updated.cartResetAt !== safeBase.cartResetAt) {
                    console.log(`[ChatSend] 🔄 Actualizando carrito para ${phone}: total=${updated.total} (clearCart=${Boolean(clearCart)}, explicit=${overrideCartTotal !== undefined && overrideCartTotal !== null && Number(overrideCartTotal) > 0})`);
                }
                return updated;
            };

            let targetChatId = String(phone).trim();
            if (client && client.info) {
                try {
                    targetChatId = await resolveJidForPhone(phone);
                } catch (_) {}
            }
            const currentState = userStates.get(targetChatId) || userStates.get(phone) || {};
            const effectiveLine = fromLine === '310'
                ? '310'
                : (fromLine === '311' ? '311' : (currentState.sourceLine === '310' ? '310' : '311'));

            const isBotManagedMessage = !paymentDecisionService.shouldMuteBotOnAdminSend(finalMessage);

            if (effectiveLine === '310') {
                const targetPhoneOrJid = currentState.realPhone || targetChatId || phone;
                const bRes = await fetch('http://127.0.0.1:3005/send', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ phone: targetPhoneOrJid, message: finalMessage }),
                    signal: AbortSignal.timeout(12000)
                });
                const bData = await bRes.json().catch(() => null);
                if (!bRes.ok || !bData?.success) {
                    return res.status(bRes.status || 503).json({
                        success: false,
                        message: bData?.message || 'Error enviando mensaje por Línea 310 (Baileys).'
                    });
                }

                if (isBotManagedMessage) {
                    // Mensaje marcado con 🤖: mantener gestión automática del bot sin pasar a waiting_human/advisor
                    userStates.set(targetChatId, applyCartUpdate({
                        ...currentState,
                        sourceLine: '310',
                        lastMessage: finalMessage,
                        lastMessageTime: Date.now()
                    }));
                } else {
                    userStates.set(targetChatId, applyCartUpdate({
                        ...currentState,
                        state: 'waiting_human',
                        waitingCount: 0,
                        claimedAt: resolveClaimedTimestamp(currentState),
                        lastHumanInteraction: Date.now(),
                        waiting_human_mode: 'advisor',
                        sourceLine: '310',
                        agent: agentName || currentState.agent || null,
                        lastMessage: finalMessage,
                        lastMessageTime: Date.now()
                    }));
                    if (global.supportQueue) {
                        const qIdx = global.supportQueue.indexOf(targetChatId);
                        if (qIdx !== -1) global.supportQueue.splice(qIdx, 1);
                    }
                }
                if (typeof saveUserStates === 'function') saveUserStates();
                return res.json({
                    success: true,
                    message: 'Mensaje enviado por Línea 310 (Baileys)',
                    sentFromLine: '310',
                    sentFromPhone: bData.sentFromPhone || '573107946794'
                });
            }

            if (!client || !client.info) {
                return res.status(503).json({ success: false, message: 'WhatsApp client (311) is not ready' });
            }

            await client.sendMessage(targetChatId, finalMessage);

            if (isBotManagedMessage) {
                // Mensaje marcado con 🤖: no silenciar el bot ni forzar estado waiting_human/advisor
                userStates.set(targetChatId, applyCartUpdate({
                    ...currentState,
                    sourceLine: '311',
                    lastMessage: finalMessage,
                    lastMessageTime: Date.now()
                }));
            } else {
                // Silenciar el bot para este usuario (modo advisor) ya que hay interacción manual
                userStates.set(targetChatId, applyCartUpdate({
                    ...currentState,
                    state: 'waiting_human',
                    waitingCount: 0,
                    claimedAt: resolveClaimedTimestamp(currentState),
                    lastHumanInteraction: Date.now(),
                    waiting_human_mode: 'advisor',
                    sourceLine: '311',
                    agent: agentName || currentState.agent || null,
                    lastMessage: finalMessage,
                    lastMessageTime: Date.now()
                }));

                // Remover de la cola de soporte activo si está en ella
                if (global.supportQueue) {
                    const qIdx = global.supportQueue.indexOf(targetChatId);
                    if (qIdx !== -1) global.supportQueue.splice(qIdx, 1);
                }
            }

            res.json({
                success: true,
                message: 'Mensaje enviado correctamente',
                sentFromLine: '311',
                sentFromPhone: '573118587974'
            });
        } catch (e) {
            res.status(500).json({ success: false, message: e.message });
        }
    });

    app.post('/api/admin/chat-messages/send-media', express.json({ limit: '10mb' }), async (req, res) => {
        try {
            const client = getLiveClient();
            const { phone, mediaPath, caption } = req.body || {};
            if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
            if (!phone || !mediaPath) return res.status(400).json({ success: false, message: 'Faltan phone o mediaPath' });
            if (!client || !client.info) return res.status(503).json({ success: false, message: 'WhatsApp client (311) is not ready' });

            const uploadsRoot = path.resolve(ROOT_DIR, 'uploads', 'media');
            const absPath = path.resolve(ROOT_DIR, String(mediaPath));
            if (!absPath.startsWith(uploadsRoot + path.sep) || !fs.existsSync(absPath)) {
                return res.status(400).json({ success: false, message: 'Archivo media inválido o no encontrado' });
            }

            const targetChatId = await resolveJidForPhone(phone);
            const { MessageMedia } = require('whatsapp-web.js');
            const media = MessageMedia.fromFilePath(absPath);
            await client.sendMessage(targetChatId, media, caption ? { caption: String(caption) } : undefined);

            return res.json({
                success: true,
                message: 'Media enviado correctamente',
                sentTo: targetChatId,
                sentFromLine: '311'
            });
        } catch (e) {
            console.error('[send-media] Error:', e.message);
            return res.status(500).json({ success: false, message: e.message });
        }
    });

    app.post('/api/admin/chat-messages/send-audio', express.json({ limit: '10mb' }), async (req, res) => {
        try {
            const client = getLiveClient();
            const { phone, audio, mimetype, agentName, fromLine } = req.body;
            if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
            if (!phone || !audio || !mimetype) return res.status(400).json({ success: false, message: 'Faltan campos obligatorios' });

            const userId = phone.includes('@') ? phone : phone + '@c.us';
            const currentAudioState = userStates.get(userId) || userStates.get(phone) || {};
            const use310Audio = fromLine === '310' || currentAudioState.sourceLine === '310' || (!client || !client.info);
            if (use310Audio) {
                const bRes = await fetch('http://127.0.0.1:3005/send-audio', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        phone: currentAudioState.realPhone || userId || phone,
                        audio,
                        mimetype,
                        agentName
                    }),
                    signal: AbortSignal.timeout(15000)
                });
                const bData = await bRes.json().catch(() => null);
                if (!bRes.ok || !bData?.success) {
                    return res.status(bRes.status || 503).json({
                        success: false,
                        message: bData?.message || 'Error enviando nota de voz por Línea 310 (Baileys).'
                    });
                }
                userStates.set(userId, {
                    ...currentAudioState,
                    state: 'waiting_human',
                    waitingCount: 0,
                    claimedAt: resolveClaimedTimestamp(currentAudioState),
                    lastHumanInteraction: Date.now(),
                    waiting_human_mode: 'advisor',
                    sourceLine: '310',
                    agent: agentName || currentAudioState.agent || null,
                    lastMessage: '🎙️ Nota de voz',
                    lastMessageTime: Date.now()
                });
                if (typeof saveUserStates === 'function') saveUserStates();
                return res.json({
                    success: true,
                    message: 'Nota de voz enviada por Línea 310 (Baileys)',
                    sentFromLine: '310',
                    sentFromPhone: bData.sentFromPhone || '573107946794'
                });
            }
            if (!client || !client.info) {
                return res.status(503).json({ success: false, message: 'WhatsApp client is not ready' });
            }

            // Parse base64
            let base64Data = audio;
            if (audio.includes('base64,')) {
                base64Data = audio.split('base64,')[1];
            }

            const uploadDir = path.join(ROOT_DIR, 'uploads', 'media');
            if (!fs.existsSync(uploadDir)) {
                fs.mkdirSync(uploadDir, { recursive: true });
            }

            const tempId = Date.now();
            const tempRawPath = path.join(uploadDir, `temp_raw_${tempId}`);
            const tempOpusPath = path.join(uploadDir, `temp_opus_${tempId}.ogg`);

            // Write raw WebM/audio data to temporary file
            fs.writeFileSync(tempRawPath, Buffer.from(base64Data, 'base64'));

            // Convert raw WebM to proper Ogg/Opus voice note
            await new Promise((resolve, reject) => {
                exec(`ffmpeg -y -i "${tempRawPath}" -c:a libopus -b:a 64k "${tempOpusPath}"`, (err, stdout, stderr) => {
                    if (err) {
                        console.error('[send-audio] ffmpeg error:', stderr);
                        reject(err);
                    } else {
                        resolve();
                    }
                });
            });

            // Read the proper Opus Ogg file
            const opusBuffer = fs.readFileSync(tempOpusPath);
            const base64Opus = opusBuffer.toString('base64');

            // Delete temporary files
            try {
                if (fs.existsSync(tempRawPath)) fs.unlinkSync(tempRawPath);
                if (fs.existsSync(tempOpusPath)) fs.unlinkSync(tempOpusPath);
            } catch (delErr) {
                console.error('[send-audio] Error cleaning temp files:', delErr);
            }

            const { MessageMedia } = require('whatsapp-web.js');
            const media = new MessageMedia('audio/ogg; codecs=opus', base64Opus, 'voice.ogg');

            const targetChatId = await resolveJidForPhone(phone);

            // Send audio as voice note
            const msg = await client.sendMessage(targetChatId, media, { sendAudioAsVoice: true });

            // Save proper audio file in uploads directory
            const fileName = `${Date.now()}_voice.ogg`;
            const filePath = path.join(uploadDir, fileName);
            fs.writeFileSync(filePath, opusBuffer);

            // Save message to MySQL using targetChatId
            try {
                await pool.query(
                    `INSERT INTO messages (message_id, chat_id, body, is_from_me, created_at, message_type, media_path, media_mime)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        msg.id ? msg.id._serialized : `voice_${Date.now()}`,
                        targetChatId,
                        '',
                        1,
                        new Date(),
                        'audio',
                        `uploads/media/${fileName}`,
                        mimetype
                    ]
                );
            } catch (dbErr) {
                console.error('Error guardando nota de voz enviada en DB:', dbErr.message);
            }

            // Silenciar bot para este usuario (modo advisor)
            const currentState = userStates.get(userId) || {};
            userStates.set(userId, {
                ...currentState,
                state: 'waiting_human',
                waitingCount: 0,
                claimedAt: resolveClaimedTimestamp(currentState),
                lastHumanInteraction: Date.now(),
                waiting_human_mode: 'advisor',
                agent: agentName || currentState.agent || null,
                lastMessage: '🎙️ Nota de voz',
                lastMessageTime: Date.now()
            });

            if (global.supportQueue) {
                const qIdx = global.supportQueue.indexOf(userId);
                if (qIdx !== -1) global.supportQueue.splice(qIdx, 1);
            }

            res.json({ success: true, message: 'Nota de voz enviada correctamente' });
        } catch (e) {
            console.error('[send-audio] Error sending voice note:', e);
            res.status(500).json({ success: false, message: e.message || String(e) });
        }
    });

    app.post('/api/admin/chat-messages/delete', express.json(), async (req, res) => {
        try {
            const client = getLiveClient();
            const { messageId } = req.body;
            if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
            if (!messageId) return res.status(400).json({ success: false, message: 'Falta el id del mensaje' });

            // Intentar eliminar para todos (revoke) en WhatsApp Web
            try {
                if (client) {
                    const msg = await client.getMessageById(messageId);
                    if (msg) {
                        await msg.delete(true);
                    }
                }
            } catch (waErr) {
                console.error('[Delete Message WA] No se pudo borrar el mensaje en WhatsApp:', waErr.message);
            }

            await pool.query('DELETE FROM messages WHERE message_id = ?', [messageId]);
            res.json({ success: true, message: 'Mensaje eliminado correctamente de WhatsApp y la base de datos' });
        } catch (e) {
            console.error('[Delete Message] Error:', e.message);
            res.status(500).json({ success: false, message: e.message });
        }
    });

    app.post('/api/admin/chat-messages/react', express.json(), async (req, res) => {
        try {
            const client = getLiveClient();
            const { messageId, emoji } = req.body || {};
            if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
            if (!messageId) return res.status(400).json({ success: false, message: 'Falta el id del mensaje' });

            const cleanEmoji = typeof emoji === 'string' ? emoji.trim() : '';

            // Enviar reacción en WhatsApp Web (cadena vacía quita la reacción)
            let waReacted = false;
            try {
                if (client && client.info) {
                    const msg = await client.getMessageById(messageId);
                    if (msg && typeof msg.react === 'function') {
                        await msg.react(cleanEmoji);
                        waReacted = true;
                    }
                }
            } catch (waErr) {
                console.error('[React Message WA] Error reaccionando en WhatsApp:', waErr.message);
            }

            await ensureMessageReactionsTable(pool);
            if (!cleanEmoji) {
                await pool.query(
                    'DELETE FROM message_reactions WHERE message_id = ? AND sender_id = ?',
                    [messageId, 'me']
                );
            } else {
                await pool.query(
                    `INSERT INTO message_reactions (message_id, sender_id, emoji, is_from_me)
                     VALUES (?, 'me', ?, 1)
                     ON DUPLICATE KEY UPDATE emoji = VALUES(emoji), is_from_me = 1, updated_at = NOW()`,
                    [messageId, cleanEmoji]
                );
            }

            res.json({ success: true, waReacted, emoji: cleanEmoji });
        } catch (e) {
            console.error('[React Message] Error:', e.message);
            res.status(500).json({ success: false, message: e.message });
        }
    });

    app.post('/api/admin/chat-messages/edit', express.json(), async (req, res) => {
        try {
            const client = getLiveClient();
            const { messageId, newBody } = req.body;
            if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
            if (!messageId || !newBody) return res.status(400).json({ success: false, message: 'Faltan parámetros' });

            // Intentar editar en WhatsApp Web
            try {
                if (client) {
                    const msg = await client.getMessageById(messageId);
                    if (msg) {
                        await msg.edit(newBody);
                    }
                }
            } catch (waErr) {
                console.error('[Edit Message WA] No se pudo editar el mensaje en WhatsApp:', waErr.message);
            }

            await pool.query('UPDATE messages SET body = ? WHERE message_id = ?', [newBody, messageId]);
            res.json({ success: true, message: 'Mensaje editado correctamente en WhatsApp y la base de datos' });
        } catch (e) {
            console.error('[Edit Message] Error:', e.message);
            res.status(500).json({ success: false, message: e.message });
        }
    });

    app.post('/api/admin/chat-messages/improve', express.json(), async (req, res) => {
        try {
            if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const rawText = String((req.body && req.body.text) || '').trim();
            if (rawText.length < 2) return res.status(400).json({ success: false, message: 'Escribe un mensaje antes de mejorarlo.' });
            if (rawText.length > 2000) return res.status(400).json({ success: false, message: 'El mensaje es demasiado largo (máx. 2000 caracteres).' });

            const { callDeepSeek } = require('../aiService');
            const prompt = `Eres editor de mensajes de soporte y ventas de Sheerit en WhatsApp.
Reescribe el siguiente borrador en español colombiano claro, amable, directo y profesional:
- Corrige ortografía, tildes, puntuación y redacción.
- Usa frases cortas y una idea por línea si hay varios puntos.
- CONSERVA EXACTAMENTE todos los precios, números, correos, enlaces, fechas, nombres y emojis originales (no los inventes ni los cambies).
- No agregues promesas nuevas ni cambies el sentido del mensaje.
- Devuelve ÚNICAMENTE el texto final mejorado, sin comillas ni explicaciones.

Borrador:
${rawText}`;

            const improved = await callDeepSeek(prompt);
            const cleaned = String(improved || '').trim().replace(/^["«]|["»]$/g, '').trim();
            if (!cleaned) return res.status(500).json({ success: false, message: 'No se pudo generar una versión mejorada.' });
            res.json({ success: true, improved: cleaned });
        } catch (e) {
            console.error('[Improve Message] Error:', e.message);
            res.status(500).json({ success: false, message: e.message || 'Error mejorando redacción' });
        }
    });
}

module.exports = {
    registerAdminChatRoutes,
    ensureMessageReactionsTable,
    _waAvatarCache
};
