/**
 * Resolución canónica de JID (@c.us / @lid) a partir de un teléfono usando
 * userStates, MariaDB (chats) y client.getChats().
 * Extraído de index.js siguiendo el patrón Strangler Fig.
 */
const { pool } = require('../database');

function createJidResolver(ctx = {}) {
    const { getClient, userStates } = ctx;
    void pool;

async function resolveJidForPhone(phone) {
    if (!phone) return '';
    if (String(phone).includes('@g.us')) return String(phone).trim();
    const cleanPhone = phone.replace(/\D/g, '').slice(-10);
    const fullClean = phone.replace(/\D/g, '');

    // 1. Si es un LID explícito pero existe un mapeo en chats
    if (phone.includes('@lid')) {
        try {
            const [chatRows] = await pool.query(
                `SELECT chat_id FROM chats WHERE chat_id = ? OR customer_phone LIKE ? LIMIT 1`,
                [phone.trim().toLowerCase(), `%${cleanPhone}%`]
            );
            if (chatRows.length > 0 && chatRows[0].chat_id) return chatRows[0].chat_id;
        } catch (e) { }
        return phone.trim().toLowerCase();
    }

    // 2. Validar primero en la base de datos chats por customer_phone o chat_id
    if (cleanPhone) {
        try {
            const [chatRows] = await pool.query(
                `SELECT chat_id FROM chats WHERE customer_phone = ? OR customer_phone = ? OR customer_phone LIKE ? OR chat_id LIKE ? ORDER BY updated_at DESC LIMIT 1`,
                [fullClean, cleanPhone, `%${cleanPhone}%`, `%${cleanPhone}%`]
            );
            if (chatRows.length > 0 && chatRows[0].chat_id) {
                return chatRows[0].chat_id;
            }
        } catch (err) {
            console.error("[resolveJidForPhone] Error en DB query:", err.message);
        }
    }

    if (phone.includes('@c.us')) {
        return phone.trim().toLowerCase();
    }

    const userId = (fullClean || cleanPhone) + '@c.us';

    // 3. Validar en userStates en memoria
    const state = userStates.get(userId) || userStates.get(cleanPhone + '@lid');
    if (state && state.chatJid) {
        return state.chatJid;
    }

    // 4. Fallback: Buscar en getClient().getChats() del navegador de Puppeteer
    if (getClient() && getClient().info) {
        try {
            const chats = await getClient().getChats();
            for (const chat of chats) {
                if (chat.isGroup) continue;
                let matchFound = chat.id.user.includes(cleanPhone) || cleanPhone.includes(chat.id.user);
                
                // Búsqueda inteligente por número de contacto real en chats tipo @lid
                if (!matchFound && chat.id._serialized.endsWith('@lid')) {
                    try {
                        const contact = await Promise.race([
                            chat.getContact(),
                            new Promise((_, r) => setTimeout(() => r(new Error("Timeout")), 800))
                        ]).catch(() => null);
                        if (contact && contact.number && (contact.number.includes(cleanPhone) || cleanPhone.includes(contact.number))) {
                            matchFound = true;
                        }
                    } catch (e) { }
                }

                if (matchFound) {
                    // Actualizar mapeo en base de datos previniendo violación de FK
                    const [custExists] = await pool.query('SELECT phone FROM customers WHERE phone = ?', [cleanPhone]);
                    if (custExists.length > 0) {
                        await pool.query(
                            `INSERT INTO chats (chat_id, customer_phone, last_message_time) 
                              VALUES (?, ?, NOW()) 
                              ON DUPLICATE KEY UPDATE customer_phone = VALUES(customer_phone)`,
                            [chat.id._serialized, cleanPhone]
                        );
                    } else {
                        await pool.query(
                            `INSERT INTO chats (chat_id, last_message_time) 
                              VALUES (?, NOW()) 
                              ON DUPLICATE KEY UPDATE last_message_time = NOW()`,
                            [chat.id._serialized]
                        );
                    }

                    // Actualizar en userStates
                    const rawState = userStates.get(userId) || userStates.get(chat.id._serialized);
                    if (rawState && typeof rawState === 'object') {
                        rawState.chatJid = chat.id._serialized;
                        userStates.set(chat.id._serialized, rawState);
                    } else {
                        userStates.set(chat.id._serialized, { chatJid: chat.id._serialized });
                    }
                    return chat.id._serialized;
                }
            }
        } catch (chatsErr) {
            console.error("[resolveJidForPhone] Error en getClient().getChats:", chatsErr.message);
        }
    }

    return userId; // Fallback final
}

    return { resolveJidForPhone };
}

module.exports = {
    createJidResolver
};
