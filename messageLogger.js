const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { pool } = require('./database');
const { downloadMediaDirect } = require('./mediaDecryptService');

const NON_CONVERSATIONAL_TYPES = new Set([
    'e2e_notification',
    'notification_template',
    'ciphertext',
    'protocol',
    'revoked',
    'reaction',
    'call_log',
    'gp2'
]);

async function saveMessage(message, botIntent = null) {
    if (!message) return;

    const msgType = typeof message.type === 'string' ? message.type.toLowerCase() : '';
    const body = message.body || "";

    if (NON_CONVERSATIONAL_TYPES.has(msgType) || message.isStatus) {
        return;
    }
    if (body.trim() === '' && !message.hasMedia) {
        return;
    }

    const messageId = message.id 
        ? (message.id._serialized || `${message.id.fromMe ? 'true' : 'false'}_${(typeof message.id.remote === 'object' && message.id.remote) ? message.id.remote._serialized : message.id.remote}_${message.id.id}`) 
        : null;
    const chatId = message.fromMe ? message.to : message.from;
    const senderId = message.fromMe ? (message.from || 'me') : (message.author || message.from);
    const isFromMe = message.fromMe ? 1 : 0;
    
    let mediaPath = null;
    let mediaMime = null;
    let senderName = null;

    try {
        if (message.id && typeof message.getContact === 'function') {
            const contact = await Promise.race([
                message.getContact(),
                new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout (2s)")), 2000))
            ]).catch(() => null);
            senderName = contact ? (contact.name || contact.pushname || null) : null;
        }
    } catch (e) {
        console.log("[Message Logger] Info: No se pudo obtener el nombre de contacto:", e.message);
    }

    if (message.hasMedia) {
        try {
            // 1. Intento primario: descifrado nativo directo desde CDN de WhatsApp (inmune a fallos de navegador)
            let media = null;
            try {
                media = await downloadMediaDirect(message);
            } catch (dirErr) {
                // Silencioso
            }

            // 2. Fallback secundario: descarga a través de whatsapp-web.js
            if (!media || !media.data) {
                media = await Promise.race([
                    message.downloadMedia(),
                    new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout de descarga de media (15s)")), 15000))
                ]).catch((err) => {
                    const errMsg = (err && err.message) ? err.message : String(err);
                    console.warn(`[Message Logger] Descarga fallback omitida o no disponible: ${errMsg}`);
                    return null;
                });
            }

            if (media && media.data && media.mimetype) {
                mediaMime = media.mimetype.split(';')[0];
                const buffer = Buffer.from(media.data, 'base64');
                const fileExt = mediaMime.split('/')[1] || 'bin';
                const fileName = `${Date.now()}_${Math.random().toString(36).substring(7)}.${fileExt}`;
                const destFolder = path.join(__dirname, 'uploads', 'media');
                
                if (!fs.existsSync(destFolder)) {
                    fs.mkdirSync(destFolder, { recursive: true });
                }
                
                const finalPath = path.join(destFolder, fileName);

                // Si es una imagen y es de tipo comprimible
                if (mediaMime.startsWith('image/') && !mediaMime.includes('gif') && !mediaMime.includes('svg')) {
                    try {
                        await sharp(buffer)
                            .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
                            .jpeg({ quality: 80 })
                            .toFile(finalPath);
                        mediaPath = `uploads/media/${fileName}`;
                        console.log(`[Message Logger] Imagen comprimida guardada en: ${finalPath}`);
                    } catch (sharpErr) {
                        console.error("[Message Logger] Error al comprimir con sharp, guardando raw:", sharpErr.message);
                        fs.writeFileSync(finalPath, buffer);
                        mediaPath = `uploads/media/${fileName}`;
                    }
                } else {
                    // Guardar otros archivos (videos, pdfs, gifs, etc.) tal cual
                    fs.writeFileSync(finalPath, buffer);
                    mediaPath = `uploads/media/${fileName}`;
                    console.log(`[Message Logger] Archivo guardado en: ${finalPath}`);
                }
            }
        } catch (mediaErr) {
            console.warn("[Message Logger] Advertencia al procesar media:", mediaErr.message);
        }
    }

    try {
        let customerPhone = null;
        if (chatId && chatId.endsWith('@c.us')) {
            customerPhone = chatId.replace('@c.us', '');
        } else if (chatId && (chatId.includes('@lid') || chatId.replace(/\D/g, '').length > 13)) {
            try {
                if (message.id && typeof message.getContact === 'function') {
                    const contact = await Promise.race([
                        message.getContact(),
                        new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout (2s)")), 2000))
                    ]).catch(() => null);
                    if (contact) {
                        const pNum = contact.number || (typeof contact.phoneNumber === 'string' ? contact.phoneNumber : (contact.phoneNumber?.user || contact.phoneNumber?._serialized)) || (contact.id && !contact.id._serialized.includes('@lid') ? contact.id.user : null);
                        if (pNum && String(pNum).replace(/\D/g, '').length <= 13) {
                            customerPhone = String(pNum).replace(/\D/g, '');
                        }
                    }
                }
            } catch (e) {
                console.warn("[Message Logger] Error resolviendo teléfono para LID:", e.message);
            }
        }

        const originalTimestamp = message.timestamp ? new Date(message.timestamp * 1000) : new Date();

        // Ensure customer and chat exist to avoid foreign key errors
        // FIX Bug #35: preservar el orden cronológico real cuando un mensaje se inserta tarde (GREATEST)
        if (customerPhone) {
            const contactName = senderName || customerPhone;
            await pool.query(
                `INSERT IGNORE INTO customers (phone, fullname) VALUES (?, ?)`,
                [customerPhone, contactName]
            );
            
            await pool.query(
                `INSERT INTO chats (chat_id, customer_phone, status, last_message_text, last_message_time)
                 VALUES (?, ?, 'bot', ?, ?)
                 ON DUPLICATE KEY UPDATE
                   last_message_text = IF(? >= COALESCE(last_message_time, '1970-01-01'), VALUES(last_message_text), last_message_text),
                   last_message_time = GREATEST(COALESCE(last_message_time, '1970-01-01'), ?),
                   customer_phone = VALUES(customer_phone)`,
                [chatId, customerPhone, body.substring(0, 500), originalTimestamp, originalTimestamp, originalTimestamp]
            );
        } else if (chatId) {
            await pool.query(
                `INSERT INTO chats (chat_id, status, last_message_text, last_message_time)
                 VALUES (?, 'bot', ?, ?)
                 ON DUPLICATE KEY UPDATE
                   last_message_text = IF(? >= COALESCE(last_message_time, '1970-01-01'), VALUES(last_message_text), last_message_text),
                   last_message_time = GREATEST(COALESCE(last_message_time, '1970-01-01'), ?)`,
                [chatId, body.substring(0, 500), originalTimestamp, originalTimestamp, originalTimestamp]
            );
        }

        const columns = await getMessagesTableColumns();
        
        let queryFields = ['message_id', 'chat_id', 'sender_id', 'sender_name', 'body', 'media_path', 'media_mime', 'bot_intent', 'created_at'];
        let queryValues = [messageId, chatId, senderId, senderName, body, mediaPath, mediaMime, botIntent, originalTimestamp];
        
        if (columns.includes('direction')) {
            queryFields.push('direction');
            queryValues.push(isFromMe ? 'outbound' : 'inbound');
        } else if (columns.includes('is_from_me')) {
            queryFields.push('is_from_me');
            queryValues.push(isFromMe);
        } else if (columns.includes('isFromMe')) {
            queryFields.push('isFromMe');
            queryValues.push(isFromMe);
        }

        const placeholders = queryFields.map(() => '?').join(', ');
        const fieldsStr = queryFields.join(', ');
        
        await pool.query(
            `INSERT INTO messages (${fieldsStr})
             VALUES (${placeholders})
             ON DUPLICATE KEY UPDATE body = VALUES(body), media_path = VALUES(media_path), bot_intent = VALUES(bot_intent), created_at = VALUES(created_at)`,
            queryValues
        );
        console.log(`[Message Logger] Mensaje ${messageId || ''} guardado en BD.`);
    } catch (dbErr) {
        console.error("[Message Logger] Error inserting message into DB:", dbErr.message);
    }
}

let messagesTableColumns = null;

async function getMessagesTableColumns() {
    if (messagesTableColumns) return messagesTableColumns;
    try {
        const [rows] = await pool.query("DESCRIBE messages");
        messagesTableColumns = rows.map(r => r.Field);
    } catch (e) {
        console.warn("[Message Logger] Error describing table, falling back to defaults:", e.message);
        messagesTableColumns = ['message_id', 'chat_id', 'sender_id', 'sender_name', 'body', 'media_path', 'media_mime', 'direction', 'bot_intent'];
    }
    return messagesTableColumns;
}

module.exports = {
    saveMessage
};