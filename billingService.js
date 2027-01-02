const { getAccountsByPhone, fetchCustomersData, getJsDateFromExcel, getTodayInBogota } = require('./apiService');
const { normalizeStreamingName } = require('./availabilityService');
const { generateCredentialsResponse } = require('./aiService');
const { getPlatformKnowledge } = require('./apiService');
const {
    resolveCandidateUnitPrices,
    canReuseRecentReceipt,
    resolveGmailToleranceMinutes
} = require('./services/paymentDecisionService');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

// Ventana corta de deduplicación para evitar envíos exactamente idénticos en ráfaga al mismo destinatario
const recentSafeSends = new Map();
const SAFE_SEND_DEDUP_TTL_MS = 20000;

async function trySendVia310Line(phone, message) {
    try {
        const cleanDigits = String(phone || '').replace(/\D/g, '');
        if (!cleanDigits || !message) return { success: false, reason: 'datos_invalidos' };
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 8000);
        const res = await fetch('http://127.0.0.1:3005/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone: cleanDigits, message: String(message) }),
            signal: controller.signal
        });
        clearTimeout(timeoutId);
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success) {
            return { success: true, targetJid: data.targetJid || null };
        }
        return { success: false, reason: data.message || `HTTP ${res.status}` };
    } catch (err) {
        return { success: false, reason: err.message || 'error_310' };
    }
}

async function safeSend(message, text, userId = null, clientInstance = null) {
    if (!text || typeof text !== 'string' || text.replace(/🤖|👍|👋|\s/g, '').length === 0) {
        console.log(`[safeSend] 🛑 Cancelado envío de mensaje vacío o solo emojis: "${text}"`);
        return null;
    }
    const activeClient = clientInstance || (message && message._client) || (typeof global !== 'undefined' ? global.client : null);
    
    // Si el mensaje es en un grupo, responder DIRECTAMENTE al grupo
    if (message && message.from && message.from.includes('@g.us')) {
        if (activeClient) {
            const res = await activeClient.sendMessage(message.from, text).catch(() => null);
            if (res) return res;
        }
        if (typeof message.reply === 'function') {
            return await message.reply(text).catch(() => null);
        }
    }

    let realPhoneJid = null;
    let lidJid = null;

    if (userId && typeof userId === 'string' && userId.includes('@c.us')) {
        realPhoneJid = userId;
    } else if (userId && typeof userId === 'string' && userId.includes('@lid')) {
        lidJid = userId;
    }

    if (message && message.from && message.from !== 'status@broadcast') {
        if (message.from.includes('@c.us') && !realPhoneJid) {
            realPhoneJid = message.from;
        } else if (message.from.includes('@lid') && !lidJid) {
            lidJid = message.from;
        }
    }

    if (message && message.author && message.author !== 'status@broadcast') {
        if (message.author.includes('@c.us') && !realPhoneJid) {
            realPhoneJid = message.author;
        } else if (message.author.includes('@lid') && !lidJid) {
            lidJid = message.author;
        }
    }

    // 1. Buscar primero en Puppeteer window.Store (fuente autoritativa de WhatsApp Web para @lid -> teléfono real)
    if (!realPhoneJid && lidJid && activeClient && activeClient.pupPage) {
        try {
            const phone = await activeClient.pupPage.evaluate((lid) => {
                try {
                    const c = window.Store.Contact.get(lid);
                    if (c && c.phoneNumber) return c.phoneNumber;
                    if (c && c.id && c.id.user && !c.id.user.includes('lid')) return c.id.user;
                    const chat = window.Store.Chat.get(lid);
                    if (chat && chat.phoneNumber) return chat.phoneNumber;
                } catch(e) {}
                return null;
            }, lidJid).catch(() => null);
            if (phone) {
                const storePhone = phone.replace(/\D/g, '');
                if (storePhone.length >= 7 && storePhone.length <= 13 && !storePhone.includes('3118587974') && !storePhone.includes('3107946794')) {
                    realPhoneJid = storePhone + '@c.us';
                }
            }
        } catch(e) {}
    }

    // 2. Fallback en userStates si aún no tenemos realPhoneJid
    if (!realPhoneJid && lidJid && typeof userStates !== 'undefined' && userStates) {
        const st = userStates.get(lidJid);
        if (st && st.realPhone) {
            realPhoneJid = st.realPhone.replace(/\D/g, '') + '@c.us';
        }
    }

    // 3. Fallback en base de datos chats SOLO si customer_phone es único entre chats @lid (evita desviar respuestas por mapeos duplicados)
    if (!realPhoneJid && lidJid) {
        try {
            const { pool } = require('./database');
            const [chatRows] = await pool.query(
                `SELECT c.customer_phone,
                        (SELECT COUNT(*) FROM chats c2 WHERE c2.customer_phone = c.customer_phone AND c2.chat_id LIKE '%@lid') AS lid_count
                 FROM chats c
                 WHERE c.chat_id = ? AND c.customer_phone IS NOT NULL
                 LIMIT 1`,
                [lidJid]
            );
            if (chatRows.length > 0 && chatRows[0].customer_phone && Number(chatRows[0].lid_count || 0) <= 1) {
                const dbPhone = chatRows[0].customer_phone.replace(/\D/g, '');
                if (dbPhone.length >= 7 && dbPhone.length <= 13 && !dbPhone.includes('3118587974') && !dbPhone.includes('3107946794')) {
                    realPhoneJid = dbPhone + '@c.us';
                }
            } else if (chatRows.length > 0 && Number(chatRows[0].lid_count || 0) > 1) {
                console.warn(`[safeSend] ⚠️ customer_phone "${chatRows[0].customer_phone}" duplicado en ${chatRows[0].lid_count} chats @lid; respondiendo directo a ${lidJid}.`);
            }
        } catch (e) {}
    }

    // Si el cliente escribió desde un hilo @lid, responder PRIMERO al mismo @lid (evita hilos fantasma @c.us que no aparecen en el chat del cliente)
    const isIncomingLid = Boolean(message && message.from && String(message.from).includes('@lid'));
    const botNum = (activeClient && activeClient.info && activeClient.info.wid) ? activeClient.info.wid.user : '3118587974';
    const orderedJids = isIncomingLid
        ? [lidJid, realPhoneJid, (userId && userId.includes('@c.us')) ? userId : null]
        : [realPhoneJid, lidJid, (userId && userId.includes('@c.us')) ? userId : null];
    const jidsToTry = orderedJids
        .filter((j, idx, self) => Boolean(j) && self.indexOf(j) === idx)
        .filter(j => !j.includes(botNum) && !j.includes('573118587974') && !j.includes('573107946794'));

    const dedupRecipient = jidsToTry[0] || userId || (message && message.from) || '';
    if (dedupRecipient && !String(dedupRecipient).includes('@g.us')) {
        const textHash = crypto.createHash('sha256').update(text.trim()).digest('hex').slice(0, 16);
        const dedupKey = `${dedupRecipient}:${textHash}`;
        const nowMs = Date.now();
        const lastSentMs = recentSafeSends.get(dedupKey) || 0;
        if (nowMs - lastSentMs < SAFE_SEND_DEDUP_TTL_MS) {
            console.log(`[safeSend Dedup] 🛑 Bloqueado envío duplicado en ráfaga para ${dedupRecipient} (hace ${Math.round((nowMs - lastSentMs) / 1000)}s).`);
            return null;
        }
        recentSafeSends.set(dedupKey, nowMs);
        if (recentSafeSends.size > 200) {
            for (const [k, ts] of recentSafeSends.entries()) {
                if (nowMs - ts >= SAFE_SEND_DEDUP_TTL_MS) recentSafeSends.delete(k);
            }
        }
    }

    if (activeClient) {
        const sendOpts = { linkPreview: false };
        for (const jid of jidsToTry) {
            try {
                const res = await activeClient.sendMessage(jid, text, sendOpts).catch((err) => {
                    console.error(`[safeSend activeClient error] for ${jid}:`, err ? err.message : 'null');
                    return null;
                });
                if (res) {
                    if (!message && jid && !String(jid).includes('@g.us')) {
                        const { recordProactiveOutbound } = require('./services/contactDeliveryGuardService');
                        recordProactiveOutbound(jid, res).catch(() => {});
                    }
                    return res;
                }

                if (typeof activeClient.getChatById === 'function') {
                    const chat = await activeClient.getChatById(jid).catch((err) => {
                        console.error(`[safeSend getChatById error] for ${jid}:`, err ? err.message : 'null');
                        return null;
                    });
                    if (chat && typeof chat.sendMessage === 'function') {
                        const resChat = await chat.sendMessage(text, sendOpts).catch((err) => {
                            console.error(`[safeSend chat.sendMessage error] for ${jid}:`, err ? err.message : 'null');
                            return null;
                        });
                        if (resChat) {
                            if (!message && jid && !String(jid).includes('@g.us')) {
                                const { recordProactiveOutbound } = require('./services/contactDeliveryGuardService');
                                recordProactiveOutbound(jid, resChat).catch(() => {});
                            }
                            return resChat;
                        }
                    }
                }
            } catch (e) {
                console.warn(`[safeSend] activeClient attempt failed for ${jid}:`, e.message);
            }
        }
    }

    if (message && typeof message.reply === 'function') {
        try {
            return await message.reply(text, undefined, { linkPreview: false });
        } catch (e) {
            console.error(`[safeSend] message.reply error:`, e.message);
        }
    }
}

function isNameMatch(strA, strB) {
    if (!strA || !strB) return false;
    const normalize = (s) => (typeof s === 'string' ? s : String(s || '')).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, ' ').trim();
    const cleanA = normalize(strA);
    const cleanB = normalize(strB);
    if (!cleanA || !cleanB || cleanA.length < 3 || cleanB.length < 3) return false;
    if (cleanA === cleanB) return true;

    const tokensA = cleanA.split(/\s+/).filter(w => w.length >= 3);
    const tokensB = cleanB.split(/\s+/).filter(w => w.length >= 3);
    if (tokensA.length === 0 || tokensB.length === 0) return false;

    // Si alguno solo tiene 1 token (ej: "Diego", "Carlos"), NO hacer match con nombres compuestos ("Diego Abril", "Diego Tn")
    if (tokensA.length === 1 || tokensB.length === 1) {
        return cleanA === cleanB;
    }

    const tokenMatch = (tA, tB) => {
        if (tA === tB) return true;
        if (tA.length >= 4 && tB.length >= 4 && (tA.startsWith(tB) || tB.startsWith(tA))) return true;
        if (Math.abs(tA.length - tB.length) <= 1 && tA.slice(0, 3) === tB.slice(0, 3) && tA.length >= 4) {
            let diff = 0;
            for (let i = 0; i < Math.min(tA.length, tB.length); i++) {
                if (tA[i] !== tB[i]) diff++;
            }
            if (diff <= 1) return true;
        }
        return false;
    };

    // Coincidencia de al menos 2 tokens correspondientes (ej: Nombre + Apellido)
    let matchingTokens = 0;
    for (const tA of tokensA) {
        if (tokensB.some(tB => tokenMatch(tA, tB))) {
            matchingTokens++;
        }
    }

    return matchingTokens >= 2;
}

async function resolveRealPhoneFromJid(jid, client = null, knownName = null) {
    if (!jid) return null;
    const clean = jid.replace(/\D/g, '');
    const isLid = jid.includes('@lid') || (jid.includes('@c.us') && !clean.startsWith('57') && clean.length > 10) || clean.length > 12;
    if (!isLid && jid.includes('@c.us') && clean.length <= 13) return clean;

    // 0. Búsqueda directa en tabla chats de la base de datos (si ya fue resuelto previamente)
    if (isLid || jid.includes('@lid')) {
        try {
            const { pool } = require('./database');
            const [chatRows] = await pool.query('SELECT customer_phone FROM chats WHERE chat_id = ? AND customer_phone IS NOT NULL LIMIT 1', [jid]);
            if (chatRows.length > 0 && chatRows[0].customer_phone) {
                const dbPhone = chatRows[0].customer_phone.replace(/\D/g, '');
                if (dbPhone.length >= 7 && dbPhone.length <= 13 && !dbPhone.includes('3118587974') && !dbPhone.includes('3107946794')) {
                    return dbPhone;
                }
            }
        } catch (e) {}
    }

    const activeClient = client || (typeof global !== 'undefined' ? global.client : null);
    if (activeClient && activeClient.pupPage) {
        try {
            const result = await activeClient.pupPage.evaluate((targetJid) => {
                try {
                    const cleanJid = targetJid.split('@')[0];
                    let wid = null;
                    if (window.Store && window.Store.WidFactory && typeof window.Store.WidFactory.createWid === 'function') {
                        try { wid = window.Store.WidFactory.createWid(targetJid); } catch(e) {}
                    }
                    
                    // 1. API nativa window.Store.Lid de WhatsApp Web
                    if (window.Store && window.Store.Lid) {
                        if (typeof window.Store.Lid.getPnForLid === 'function') {
                            const res = (wid && window.Store.Lid.getPnForLid(wid)) || window.Store.Lid.getPnForLid(targetJid) || window.Store.Lid.getPnForLid(cleanJid + '@lid');
                            if (res) {
                                const pStr = typeof res === 'string' ? res : (res.user || res._serialized || '');
                                if (pStr && pStr.replace(/\D/g, '').length <= 13 && pStr.replace(/\D/g, '').length >= 7) return { phone: pStr };
                            }
                        }
                        if (typeof window.Store.Lid.getLidForPn === 'function' && typeof window.Store.Lid.getPhoneNumber === 'function') {
                            const res = window.Store.Lid.getPhoneNumber(wid || targetJid);
                            if (res) {
                                const pStr = typeof res === 'string' ? res : (res.user || res._serialized || '');
                                if (pStr && pStr.replace(/\D/g, '').length <= 13 && pStr.replace(/\D/g, '').length >= 7) return { phone: pStr };
                            }
                        }
                    }

                    // 2. window.Store.Contact
                    let contactName = null;
                    if (window.Store && window.Store.Contact) {
                        const jidsToTry = [wid, targetJid, cleanJid + '@lid', cleanJid + '@c.us', cleanJid + '@s.whatsapp.net'].filter(Boolean);
                        for (const tryJid of jidsToTry) {
                            const c = window.Store.Contact.get(tryJid);
                            if (c) {
                                if (!contactName) contactName = c.name || c.pushname || c.shortName || c.formattedTitle;
                                if (c.phoneNumber) {
                                    const pNum = typeof c.phoneNumber === 'string' ? c.phoneNumber : (c.phoneNumber.user || c.phoneNumber._serialized);
                                    if (pNum && pNum.replace(/\D/g, '').length <= 13 && pNum.replace(/\D/g, '').length >= 7 && !pNum.includes('lid')) return { phone: pNum };
                                }
                                if (c.pn) {
                                    const pNum = typeof c.pn === 'string' ? c.pn : (c.pn.user || c.pn._serialized);
                                    if (pNum && pNum.replace(/\D/g, '').length <= 13 && pNum.replace(/\D/g, '').length >= 7 && !pNum.includes('lid')) return { phone: pNum };
                                }
                                if (c.number && !String(c.number).includes('lid') && String(c.number).replace(/\D/g, '').length <= 13 && String(c.number).replace(/\D/g, '').length >= 7) return { phone: c.number };
                                if (c.id && c.id.user && !c.id._serialized.includes('@lid') && c.id.user.replace(/\D/g, '').length <= 13 && c.id.user.replace(/\D/g, '').length >= 7) return { phone: c.id.user };
                            }
                        }

                        // 3. Recorrer array de contactos en memoria
                        const allContacts = window.Store.Contact._models || (window.Store.Contact.getModelsArray ? window.Store.Contact.getModelsArray() : (window.Store.Contact.models || []));
                        const match = allContacts.find(c => {
                            if (!c) return false;
                            const cLid = (c.lid && c.lid._serialized) || c.lid || (c.id && c.id._serialized) || '';
                            return String(cLid).includes(cleanJid) || (c.id && c.id.user === cleanJid);
                        });
                        if (match) {
                            if (!contactName) contactName = match.name || match.pushname || match.shortName || match.formattedTitle;
                            if (match.phoneNumber) {
                                const pNum = typeof match.phoneNumber === 'string' ? match.phoneNumber : (match.phoneNumber.user || match.phoneNumber._serialized);
                                if (pNum && pNum.replace(/\D/g, '').length <= 13 && pNum.replace(/\D/g, '').length >= 7 && !pNum.includes('lid')) return { phone: pNum };
                            }
                            if (match.pn) {
                                const pNum = typeof match.pn === 'string' ? match.pn : (match.pn.user || match.pn._serialized);
                                if (pNum && pNum.replace(/\D/g, '').length <= 13 && pNum.replace(/\D/g, '').length >= 7 && !pNum.includes('lid')) return { phone: pNum };
                            }
                            if (match.id && match.id.user && !match.id._serialized.includes('@lid') && match.id.user.replace(/\D/g, '').length <= 13 && match.id.user.replace(/\D/g, '').length >= 7) return { phone: match.id.user };
                        }
                    }

                    // 4. window.Store.Chat
                    if (window.Store && window.Store.Chat) {
                        const chat = (wid && window.Store.Chat.get(wid)) || window.Store.Chat.get(targetJid) || window.Store.Chat.get(cleanJid + '@c.us');
                        if (chat) {
                            if (chat.phoneNumber && chat.phoneNumber.replace(/\D/g, '').length <= 13 && chat.phoneNumber.replace(/\D/g, '').length >= 7) return { phone: chat.phoneNumber };
                            if (chat.contact && chat.contact.phoneNumber) {
                                const pNum = typeof chat.contact.phoneNumber === 'string' ? chat.contact.phoneNumber : (chat.contact.phoneNumber.user || chat.contact.phoneNumber._serialized);
                                if (pNum && pNum.replace(/\D/g, '').length <= 13 && pNum.replace(/\D/g, '').length >= 7 && !pNum.includes('lid')) return { phone: pNum };
                            }
                            if (chat.id && chat.id.user && !chat.id._serialized.includes('@lid') && chat.id.user.replace(/\D/g, '').length <= 13 && chat.id.user.replace(/\D/g, '').length >= 7) return { phone: chat.id.user };
                        }
                    }

                    return { name: contactName };
                } catch(e) {}
                return null;
            }, jid).catch(() => null);

            if (result && result.phone) {
                const cleanPhone = result.phone.replace(/\D/g, '');
                if (cleanPhone.length >= 7 && cleanPhone.length <= 13) {
                    return cleanPhone;
                }
            }
            if (result && result.name && !knownName) {
                knownName = result.name;
            }
        } catch(e) {}
    }

    // 5. Fallback por nombre conocido en Excel y Base de Datos (con coincidencia flexible de nombres y apellidos)
    if (knownName && typeof knownName === 'string' && knownName.trim().length >= 3 && knownName !== 'Cliente WhatsApp' && knownName !== 'Cliente') {
        try {
            const { fetchRawData } = require('./apiService');
            const allRows = await fetchRawData().catch(() => []);
            const matchRow = allRows.find(r => {
                const rowName = `${r.Nombre || r.nombre || ''} ${r.apellido || r.Apellido || ''}`.trim();
                const rowWhatsapp = (r.whatsapp || r.WhatsApp || '').toString().trim();
                const rowEmail = (r['customer mail'] || r.correo || '').toString().trim();
                return isNameMatch(knownName, rowName) || isNameMatch(knownName, rowWhatsapp) || (knownName.startsWith('@') && rowEmail.toLowerCase().includes(knownName.replace('@', '').toLowerCase()));
            });
            if (matchRow) {
                const rawNum = (matchRow.numero || matchRow.Numero || matchRow.whatsapp || '').toString().replace(/\D/g, '');
                if (rawNum && rawNum.length >= 7 && rawNum.length <= 13) {
                    return rawNum;
                }
            }
        } catch (e) {}
    }

    // 6. Extraer número de teléfono de 10 dígitos directamente del texto de mensajes del cliente en MariaDB
    // (EXCLUYENDO números del bot y cuentas de pago oficiales del negocio)
    try {
        const { pool } = require('./database');
        const KNOWN_STORE_NUMS = ['3118587974', '573118587974', '0087387259', '1032936324', '46772753713', '24111572331'];
        const [msgs] = await pool.query(
            "SELECT body FROM messages WHERE chat_id = ? AND sender_id = ? AND is_from_me = 0 AND body REGEXP '3[0-9]{9}' ORDER BY created_at DESC LIMIT 10",
            [jid, jid]
        );
        if (msgs && msgs.length > 0) {
            for (const m of msgs) {
                const phoneMatches = (m.body || '').match(/3\d{9}/g) || [];
                for (const match of phoneMatches) {
                    if (!KNOWN_STORE_NUMS.some(sn => sn.includes(match))) {
                        const extracted = '57' + match;
                        console.log(`[LID Resolver] 📱 Número +${extracted} extraído del texto de los mensajes en BD para LID ${jid}`);
                        return extracted;
                    }
                }
            }
        }
    } catch (dbErr) {}

    if (clean.length >= 7 && clean.length <= 13 && !isLid) return clean;

    return null;
}

function calculateInternationalPrice(basePriceCOP, trm = 4000) {
    if (!basePriceCOP || isNaN(basePriceCOP)) return { grossCOP: 0, priceUSD: 0 };
    // Gross COP to guarantee merchant receives 100% net basePriceCOP after Bold fees (3.49% + $900 + 19% IVA)
    const grossCOP = Math.ceil(((Number(basePriceCOP) + 1100) / 0.945) / 100) * 100;
    const priceUSD = Number((grossCOP / trm).toFixed(2));
    return { grossCOP, priceUSD };
}

function isValidCustomerEmail(email) {
    if (!email || typeof email !== 'string') return false;
    const clean = email.trim().toLowerCase();
    if (!clean.includes('@') || !clean.includes('.')) return false;
    if (clean.includes('sheerit') || clean.includes('dediagama') || clean.includes('sheerpremium') || clean.includes('jordimemes')) return false;
    if (/^[.\-_/\\*]+$/.test(clean)) return false;
    return true;
}

function getPlatformPriceFromExcel(accountOrStreaming, platforms = [], inputToUse = "") {
    if (!accountOrStreaming) return 0;
    let streamingName = "";
    let isPersonal = false;
    let fallbackExcelPrice = 0;
    let obsText = "";
    let cMail = "";

    if (typeof accountOrStreaming === 'object' && accountOrStreaming !== null) {
        const rawP = accountOrStreaming['Ingreso Mensual2'] || accountOrStreaming['ingreso mensual'] || accountOrStreaming.precio || accountOrStreaming.Precio || accountOrStreaming['precio cobrado'];
        if (rawP && !isNaN(Number(rawP)) && Number(rawP) >= 4000) {
            fallbackExcelPrice = Number(rawP);
        }
        cMail = (accountOrStreaming['customer mail'] || accountOrStreaming['Customer Mail'] || '').toString().trim();
        const pinText = (accountOrStreaming['pin perfil'] || accountOrStreaming.pin || '').toString().toLowerCase();
        obsText = (accountOrStreaming.observaciones || accountOrStreaming.Observaciones || '').toString().toLowerCase();
        const extraCols = (accountOrStreaming['Columna3'] || accountOrStreaming['columna3'] || accountOrStreaming['Columna2'] || accountOrStreaming['pin perfil'] || accountOrStreaming.pin || accountOrStreaming.link || accountOrStreaming['#VALUE!'] || '').toString().toLowerCase();
        const hasSpotifyInvite = extraCols.includes('spotify.com') || extraCols.includes('family/join') || extraCols.includes('/invite/');
        if (isValidCustomerEmail(cMail) || hasSpotifyInvite ||
            obsText.includes('propia') || obsText.includes('personal') || obsText.includes('correo propio') || obsText.includes('tu correo') || obsText.includes('invitacion') || obsText.includes('invitación')) {
            isPersonal = true;
        }
        streamingName = accountOrStreaming.Streaming || accountOrStreaming.Plataforma || accountOrStreaming.name || "";
    } else {
        streamingName = String(accountOrStreaming || "");
    }

    if (!streamingName && fallbackExcelPrice > 0) return fallbackExcelPrice;
    const cleanName = streamingName.toString().trim().toUpperCase();
    if ((cleanName.includes('PERSONAL') || cleanName.includes('PROPIA') || cleanName.includes('PROPIO') || cleanName.includes('TU CORREO') || cleanName.includes('CORREO PROPIO')) && !cleanName.includes('OWNER')) {
        isPersonal = true;
    }

    const inputClean = (inputToUse || "").toString().toLowerCase();

    // Microsoft / Office logic:
    // En la base de datos de Sheerit, "MICROSOFT COMPARTIDA" es compartida ($5.000).
    // "MICROSOFT" a secas, con precio >= 10.000, o si el usuario pide personal, es Microsoft Personal ($12.000 / $13.000).
    if (cleanName.includes('MICROSOFT') || cleanName.includes('OFFICE')) {
        if (cleanName.includes('COMPARTIDA') || obsText.includes('compartida')) {
            isPersonal = false;
        } else if (fallbackExcelPrice >= 10000 || cleanName.includes('PERSONAL') || inputClean.includes('microsoft personal') || inputClean.includes('office personal') || (!cleanName.includes('COMPARTIDA') && !cleanName.includes('PERFIL'))) {
            isPersonal = true;
        }
    }

    // Spotify logic:
    if (cleanName.includes('SPOTIFY')) {
        const extraCols = typeof accountOrStreaming === 'object' && accountOrStreaming !== null
            ? (accountOrStreaming['Columna3'] || accountOrStreaming['columna3'] || accountOrStreaming['Columna2'] || accountOrStreaming['pin perfil'] || accountOrStreaming.pin || accountOrStreaming.link || accountOrStreaming['#VALUE!'] || '').toString().toLowerCase()
            : '';
        const hasInviteLink = extraCols.includes('spotify.com') || extraCols.includes('family/join') || extraCols.includes('/invite/');

        if (cleanName.includes('OWNER') || obsText.includes('owner') || obsText.includes('cuenta completa')) {
            isPersonal = false;
        } else if (hasInviteLink || fallbackExcelPrice >= 9000 || cleanName.includes('PERSONAL') || inputClean.includes('spotify personal') || inputClean.includes('correo personal') || inputClean.includes('personal')) {
            isPersonal = true;
        } else if (fallbackExcelPrice > 0 && fallbackExcelPrice <= 8500 && !isValidCustomerEmail(cMail)) {
            isPersonal = false;
        }
    }

    // Gemini logic:
    if (cleanName.includes('GEMINI')) {
        if (cleanName.includes('COMPARTIDA')) {
            isPersonal = false;
        } else if (fallbackExcelPrice >= 18000 || inputClean.includes('gemini personal') || inputClean.includes('propio')) {
            isPersonal = true;
        }
    }
    
    // High-priority alias detection (Specific names before generic)
    let targetName = cleanName;
    if (cleanName.includes('SPOTIFY OWNER') || (cleanName.includes('SPOTIFY') && cleanName.includes('OWNER'))) {
        targetName = 'SPOTIFY OWNER';
        isPersonal = false;
    } else if (cleanName.includes('APPLE ONE') || cleanName.includes('APPLE_ONE') || (cleanName.includes('APPLE') && cleanName.includes('ONE'))) {
        targetName = 'APPLE ONE';
    } else if (cleanName.includes('APPLE TV') || cleanName === 'APPLE' || cleanName === 'APPLETV') {
        targetName = 'APPLE TV+';
    } else if (cleanName.includes('NETFLIX EXTRA') || cleanName.includes('MIEMBRO EXTRA') || (cleanName.includes('NETFLIX') && cleanName.includes('EXTRA'))) {
        targetName = 'NETFLIX EXTRA';
    } else if (cleanName.includes('CLAUDE')) {
        const { normalizeStreamingName } = require('./availabilityService');
        const normClaude = normalizeStreamingName(cleanName);
        if (normClaude === 'claude_max_x5') targetName = 'CLAUDE MAX X5';
        else if (normClaude === 'claude_max') targetName = 'CLAUDE MAX';
        else if (normClaude === 'claude_pro_x2') targetName = 'CLAUDE PRO X2';
        else targetName = 'CLAUDE PRO';
    } else if (cleanName.includes('AMAZON') || cleanName.includes('PRIME')) {
        targetName = 'PRIME VIDEO';
    } else if (cleanName.includes('HBO PLATINO') || cleanName.includes('MAX PLATINO') || cleanName.includes('PLATINUM')) {
        targetName = 'MAX PLATINO';
    } else if (cleanName.includes('HBO') || cleanName.includes('MAX')) {
        targetName = 'HBOMAX';
    }

    if (Array.isArray(platforms) && platforms.length > 0) {
        // 1. Buscar coincidencia exacta en el nombre de la plataforma y seleccionar plan según tipo
        for (const p of platforms) {
            const pName = (p.name || '').toUpperCase();
            const pNameNorm = pName.replace(/[^A-Z0-9]/g, '');
            const targetNorm = targetName.replace(/[^A-Z0-9]/g, '');

            const isMatch = pName === targetName || pNameNorm === targetNorm || pName.includes(targetName) || targetName.includes(pName) ||
                            (targetNorm.includes('CLAUDE') && pNameNorm.includes('CLAUDE')) ||
                            (targetNorm.includes('CRUNCHY') && pNameNorm.includes('CRUNCHY')) ||
                            (targetNorm.includes('APPLE') && pNameNorm.includes('APPLE')) ||
                            (targetNorm.includes('MICROSOFT') && pNameNorm.includes('MICROSOFT')) ||
                            (targetNorm.includes('PLATZI') && pNameNorm.includes('PLATZI'));

            if (isMatch) {
                if (Array.isArray(p.plans) && p.plans.length > 0) {
                    if (targetName === 'SPOTIFY OWNER') {
                        const ownerPlan = p.plans.find(pl => !pl.isPersonalEmail || (pl.name && (pl.name.toUpperCase().includes('CUENTA NUEVA') || pl.name.toUpperCase().includes('RENOVACION') || pl.name.toUpperCase().includes('RENOVACIÓN'))));
                        if (ownerPlan && ownerPlan.price) return ownerPlan.price;
                        return 8000;
                    }

                    // Si el cliente tiene un precio registrado en Excel que coincide exactamente con uno de los planes oficiales de esta plataforma, priorizar ese plan
                    if (fallbackExcelPrice > 0) {
                        const exactPlan = p.plans.find(pl => Number(pl.price) === fallbackExcelPrice);
                        if (exactPlan && exactPlan.price) return exactPlan.price;
                    }

                    if (targetName === 'MICROSOFT 365') {
                        if (isPersonal) {
                            const persPlan = p.plans.find(pl => pl.isPersonalEmail || (pl.name && pl.name.toLowerCase().includes('personal')));
                            if (persPlan && persPlan.price) return persPlan.price;
                            return 13000;
                        } else {
                            const sharedPlan = p.plans.find(pl => !pl.isPersonalEmail);
                            if (sharedPlan && sharedPlan.price) return sharedPlan.price;
                            return 5000;
                        }
                    }

                    if (targetName === 'APPLE ONE') {
                        const appleOnePlan = p.plans.find(pl => (pl.name || '').toUpperCase().includes('ONE'));
                        if (appleOnePlan && appleOnePlan.price) return appleOnePlan.price;
                    }
                    if (targetName === 'APPLE TV+') {
                        const appleTvPlan = p.plans.find(pl => (pl.name || '').toUpperCase().includes('TV'));
                        if (appleTvPlan && appleTvPlan.price) return appleTvPlan.price;
                    }
                    if (targetName === 'NETFLIX EXTRA') {
                        const extraPlan = p.plans.find(pl => (pl.name || '').toUpperCase().includes('EXTRA'));
                        if (extraPlan && extraPlan.price) return extraPlan.price;
                    }
                    if (targetName === 'CLAUDE MAX X5') {
                        const planX5 = p.plans.find(pl => {
                            const n = (pl.name || '').toUpperCase();
                            if (pl.id === 2304 || n.includes('SCALE') || n.includes('100X')) return true;
                            if (n.includes('PESADO')) return true;
                            return false;
                        }) || p.plans.find(pl => pl.id === 2303);
                        if (planX5 && planX5.price) return planX5.price;
                        return 190000;
                    }
                    if (targetName === 'CLAUDE MAX') {
                        const planMax = p.plans.find(pl => {
                            const n = (pl.name || '').toUpperCase();
                            if (pl.id === 2303 || n.includes('20X') || n.includes('25X') || n.includes('INTENSIVO')) return true;
                            return (n.includes('MAX') && !n.includes('SCALE') && !n.includes('1.5') && !n.includes('2.5')) || pl.id === 2304;
                        });
                        if (planMax && planMax.price) return planMax.price;
                        return 120000;
                    }
                    if (targetName === 'CLAUDE PRO X2') {
                        const planX2 = p.plans.find(pl => {
                            const n = (pl.name || '').toUpperCase();
                            return pl.id === 2302 || /(?:^|[^0-9.])(?:x\s*2|2\s*x|4x|6x)(?:$|[^0-9])/i.test(n);
                        });
                        if (planX2 && planX2.price) return planX2.price;
                        return 35000;
                    }
                    if (targetName === 'PLATZI EXPERT') {
                        if (isPersonal) {
                            const persPlan = p.plans.find(pl => (pl.name || '').toUpperCase().includes('PERSONAL') || (pl.name || '').toUpperCase().includes('TRIMESTRAL'));
                            if (persPlan && persPlan.price) return persPlan.price;
                            return 150000;
                        } else {
                            const compPlan = p.plans.find(pl => (pl.name || '').toUpperCase().includes('COMPARTIDA'));
                            if (compPlan && compPlan.price) return compPlan.price;
                            return 20000;
                        }
                    }

                    if (targetName === 'CLAUDE PRO') {
                        const planPro = p.plans.find(pl => {
                            const n = (pl.name || '').toUpperCase();
                            return pl.id === 2301 || (n.includes('ESTÁNDAR') || n.includes('ESTANDAR') || n.includes('1.5X') || (n.includes('PRO') && !n.includes('X2') && !n.includes('2X') && !n.includes('5X') && !n.includes('MAX')));
                        });
                        if (planPro && planPro.price) return planPro.price;
                        return 20000;
                    }

                    if (isPersonal) {
                        const persPlan = p.plans.find(pl => pl.isPersonalEmail || (pl.name && (pl.name.toLowerCase().includes('personal') || pl.name.toLowerCase().includes('tu correo') || pl.name.toLowerCase().includes('extra'))));
                        if (persPlan && persPlan.price) return persPlan.price;
                        // Si la plataforma solo tiene 1 plan oficial (ej. YouTube Premium = $15.000) o precio base vigente en catálogo, priorizar el catálogo sobre Ingreso Mensual2 histórico de Excel
                        if (p.plans.length === 1 && p.plans[0].price) return Number(p.plans[0].price);
                        if (p.price) return Number(p.price);
                        if (fallbackExcelPrice > 0) return fallbackExcelPrice;
                    } else {
                        const sharedPlan = p.plans.find(pl => !pl.isPersonalEmail && (pl.name && (
                            pl.name.toLowerCase().includes('compartida') ||
                            pl.name.toLowerCase().includes('cuenta nueva') ||
                            pl.name.toLowerCase().includes('1 pantalla') ||
                            pl.name.toLowerCase().includes('perfil') ||
                            pl.name.toLowerCase().includes('4k') ||
                            pl.name.toLowerCase().includes('estándar') ||
                            pl.name.toLowerCase().includes('estandar') ||
                            pl.name.toLowerCase().includes('suscripción') ||
                            pl.name.toLowerCase().includes('suscripcion')
                        ))) || p.plans.find(pl => !pl.isPersonalEmail);
                        if (sharedPlan && sharedPlan.price) return sharedPlan.price;
                    }
                }
                if (p.price) return p.price;
            }
        }

        // 2. Buscar coincidencia en planes de todas las plataformas
        // (Evitar que nombres genéricos de plan como 'COMPARTIDA' o 'PERSONAL' hagan match cruzado con plataformas incorrectas)
        const GENERIC_PLAN_NAMES = ['COMPARTIDA', 'PERSONAL', 'PERFIL', 'PANTALLA', 'ESTANDAR', 'ESTÁNDAR', 'BASICO', 'BÁSICO', 'PREMIUM', 'ANUAL', 'MENSUAL', 'TRIMESTRAL'];
        for (const p of platforms) {
            if (Array.isArray(p.plans)) {
                const platNameUpper = (p.name || '').toUpperCase();
                for (const pl of p.plans) {
                    const plName = (pl.name || '').toUpperCase().trim();
                    if (!plName) continue;
                    if (plName === targetName) {
                        if (pl.price) return pl.price;
                    }
                    if (targetName.includes(plName) || plName.includes(targetName)) {
                        const isGeneric = GENERIC_PLAN_NAMES.includes(plName);
                        if (!isGeneric || targetName.includes(platNameUpper) || platNameUpper.includes(targetName)) {
                            if (pl.price) return pl.price;
                        }
                    }
                }
            }
        }
    }

    // 3. Diccionario de respaldo por si platforms no cargó o hay variantes (PRIORIDAD SOBRE VALORES RESIDUALES DE EXCEL)
    const fallbackPrices = {
        'crunchyroll': 7000,
        'crunchy_roll': 7000,
        'crunchy': 7000,
        'spotify': 8000,
        'spotify_owner': 8000,
        'spotify owner': 8000,
        'spotify_personal': 10000,
        'spotify personal': 10000,
        'amazon': 10000,
        'prime': 10000,
        'netflix': 14000,
        'netflix_extra': 18000,
        'disney': 14000,
        'hbo': 8000,
        'hbo_platino': 11000,
        'max_platino': 11000,
        'youtube': 15000,
        'gpt': 20000,
        'canva': 7000,
        'vix': 7000,
        'appletv': 8000,
        'apple_tv': 8000,
        'appleone': 22000,
        'apple_one': 22000,
        'apple': 8000,
        'apple tv': 8000,
        'apple one': 22000,
        'microsoft': 13000,
        'microsoft_compartida': 5000,
        'claude_pro': 20000,
        'claude_pro_x2': 35000,
        'claude_max': 130000,
        'claude_max_x5': 200000,
        'claude': 20000,
        'gemini': 22000,
        'gemini_compartida': 10000,
        'gemini_ultra': 100000,
        'gemini_ultra_compartida': 80000,
        'platzi': 150000,
        'platzi_compartida': 20000,
        'iptv': 10000,
        'paramount': 8000
    };

    if (isPersonal && (cleanName.includes('SPOTIFY') || targetName.includes('SPOTIFY'))) {
        return (fallbackExcelPrice >= 9500) ? fallbackExcelPrice : 10000;
    }

    const targetNorm = normalizeStreamingName(streamingName);
    if (targetNorm && fallbackPrices[targetNorm]) {
        return fallbackPrices[targetNorm];
    }

    // 4. Último recurso: usar el precio de Excel solo si es un valor limpio y no se encontró en catálogo
    if (fallbackExcelPrice > 0) {
        return fallbackExcelPrice;
    }

    return 0;
}

function isStreamingMatch(accStreaming, reqPlatform) {
    if (!reqPlatform) return true;
    const s1 = (accStreaming || "").toString().toUpperCase().trim();
    const s2 = (reqPlatform || "").toString().toUpperCase().trim();
    if (!s1) return false;
    if (s1.includes(s2) || s2.includes(s1)) return true;

    // Normalización de availabilityService (crunchyroll, amazon, hbo, disney, etc.)
    const norm1 = normalizeStreamingName(s1);
    const norm2 = normalizeStreamingName(s2);
    if (norm1 && norm2 && (norm1 === norm2 || norm1.includes(norm2) || norm2.includes(norm1))) return true;

    // Comparación limpia eliminando espacios y caracteres no alfanuméricos
    const clean1 = s1.replace(/[^A-Z0-9]/g, '');
    const clean2 = s2.replace(/[^A-Z0-9]/g, '');
    if (clean1 && clean2 && (clean1.includes(clean2) || clean2.includes(clean1))) return true;

    return false;
}

function extractPlatformFromText(text) {
    if (!text) return null;
    const txt = text.toLowerCase().trim();
    if (txt === "2") return null; // Ignorar si es solo la opción del menú
    if (/\bnetflix\b/i.test(txt)) return 'NETFLIX';
    if (/\bspotify\b/i.test(txt)) return 'SPOTIFY';
    if (/\b(disney\+?|star\+?|star\s*plus)\b/i.test(txt)) return 'DISNEY';
    if (/\b(prime|amazon|prime\s*video)\b/i.test(txt)) return 'AMAZON PRIME';
    if (/\b(hbo|max|hbo\s*max)\b/i.test(txt)) return 'MAX';
    if (/\bparamount(\+?|\s*plus)?\b/i.test(txt)) return 'PARAMOUNT';
    if (/\b(youtube|yt)\b/i.test(txt)) return 'YOUTUBE';
    if (/\bplex\b/i.test(txt)) return 'PLEX';
    if (/\b(crunchyroll|crunchy)\b/i.test(txt)) return 'CRUNCHYROLL';
    if (/\b(apple|apple\s*one|apple\s*tv|apple\s*music)\b/i.test(txt)) return 'APPLE ONE';
    if (/\b(claude|claud|anthropic)\b/i.test(txt) || /clau(de)?\s*code/i.test(txt) || /\bclaucode\b/i.test(txt) || /\bclaudecode\b/i.test(txt)) return 'CLAUDE';
    if (/\b(chatgpt|gpt)\b/i.test(txt)) return 'CHATGPT';
    if (/\bcanva\b/i.test(txt)) return 'CANVA';
    return null;
}

async function checkPendingWebSaleForPhone(phone, name = '', options = {}) {
    const clean = (phone || '').replace(/\D/g, '');
    const last10 = clean.length >= 10 ? clean.slice(-10) : clean;
    const email = options && options.email ? String(options.email).trim().toLowerCase() : '';
    const paymentLink = options && options.paymentLink ? String(options.paymentLink).trim() : '';

    if ((!last10 || last10.length !== 10) && !email && !paymentLink) return null;

    const { pool } = require('./database');
    try {
        if (paymentLink) {
            const [linkRows] = await pool.query(
                "SELECT * FROM web_sales_pending WHERE payment_link = ? ORDER BY createdAt DESC LIMIT 1",
                [paymentLink]
            );
            if (linkRows.length > 0) return linkRows[0];
        }

        if (last10 && last10.length === 10) {
            // Priorizar ventas web pendientes recientes (últimas 4 horas)
            const [recentRows] = await pool.query(
                "SELECT * FROM web_sales_pending WHERE (whatsapp LIKE ? OR whatsapp = ?) AND createdAt IS NOT NULL AND createdAt >= NOW() - INTERVAL 4 HOUR ORDER BY createdAt DESC LIMIT 1",
                [`%${last10}`, clean]
            );
            if (recentRows.length > 0) return recentRows[0];

            // Fallback para órdenes Bold con payment_link que no recibieron webhook (hasta 30 días)
            const [olderBoldRows] = await pool.query(
                "SELECT * FROM web_sales_pending WHERE (whatsapp LIKE ? OR whatsapp = ?) AND payment_link IS NOT NULL AND payment_link != '' AND createdAt IS NOT NULL AND createdAt >= NOW() - INTERVAL 30 DAY ORDER BY createdAt DESC LIMIT 1",
                [`%${last10}`, clean]
            );
            if (olderBoldRows.length > 0) return olderBoldRows[0];
        }

        if (email) {
            const [emailRows] = await pool.query(
                "SELECT * FROM web_sales_pending WHERE LOWER(email) = ? AND createdAt IS NOT NULL AND createdAt >= NOW() - INTERVAL 30 DAY ORDER BY createdAt DESC LIMIT 1",
                [email]
            );
            if (emailRows.length > 0) return emailRows[0];
        }

        return null;
    } catch (e) {
        console.error('[checkPendingWebSaleForPhone] Error:', e.message);
        return null;
    }
}

// Cooldown para evitar que el bot envíe las mismas credenciales varias veces seguidas al mismo usuario
const credentialsCooldown = new Map();

/**
 * Procesa la solicitud de credenciales de un usuario.
 */
async function processCheckCredentials(userId, client, triggerMessage = "", history = "", userStates = null, preloadedAccounts = null, detectedPlatform = null) {
    try {
        if (!userId || userId.endsWith('@newsletter')) return;

        // Evitar que el bot envíe el mensaje de credenciales múltiples veces seguidas (cooldown de 25s)
        const lastSent = credentialsCooldown.get(userId) || 0;
        if (Date.now() - lastSent < 25000) {
            console.log(`[Billing Service] 🔒 Cooldown activo para @${userId}: credenciales enviadas hace ${((Date.now() - lastSent)/1000).toFixed(1)}s. Evitando reenvío duplicado.`);
            return;
        }
        credentialsCooldown.set(userId, Date.now());

        let phoneNumber = null;
        let contactName = null;

        if (userStates) {
            const st = userStates.get(userId);
            if (st && st.realPhone) {
                phoneNumber = st.realPhone;
            }
            if (st && (st.nombre || st.userName)) {
                contactName = st.nombre || st.userName;
            }
        }

        if (!phoneNumber) {
            phoneNumber = await resolveRealPhoneFromJid(userId, client);
        }
        if (userId.includes('@lid')) {
            if (!phoneNumber) {
                try {
                    const { pool } = require('./database');
                    const [chatRows] = await pool.query('SELECT customer_phone FROM chats WHERE chat_id = ? AND customer_phone IS NOT NULL LIMIT 1', [userId]);
                    if (chatRows.length > 0 && chatRows[0].customer_phone) {
                        phoneNumber = chatRows[0].customer_phone.replace(/\D/g, '');
                    }
                } catch (e) { }
            }

            if (!contactName) {
                try {
                    const contact = await Promise.race([
                        client.getContactById(userId),
                        new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout getContactById")), 1500))
                    ]).catch(() => null);

                    if (contact) {
                        contactName = contact.name || contact.pushname;
                    }
                } catch (e) { }
            }
        }

        // Pre-cargar cuentas del usuario para verificar si ya tiene la plataforma activa
        let userAccounts = (preloadedAccounts && Array.isArray(preloadedAccounts) && preloadedAccounts.length > 0)
            ? preloadedAccounts
            : await getAccountsByPhone(phoneNumber, contactName);

        const detectedPlatClean = detectedPlatform ? (extractPlatformFromText(detectedPlatform) || String(detectedPlatform).trim()) : null;
        const requestedPlatform = extractPlatformFromText(triggerMessage) || detectedPlatClean || extractPlatformFromText(history);
        if (requestedPlatform && (!userAccounts || !userAccounts.some(acc => isStreamingMatch(acc.Streaming || acc.streaming || "", requestedPlatform)))) {
            userAccounts = await getAccountsByPhone(phoneNumber, contactName, true);
        }
        const isCodeRequestMsg = /\b(codigo|código|code|pin|2fa|otp|verificacion|verificación|abrirlo)\b/i.test(triggerMessage || '');
        const hasActiveRequestedPlatform = Boolean(
            userAccounts && userAccounts.length > 0 && (
                !requestedPlatform ||
                isCodeRequestMsg ||
                userAccounts.some(acc => {
                    const streaming = acc.Streaming || acc.streaming || "";
                    return isStreamingMatch(streaming, requestedPlatform);
                })
            )
        );

        // Validar si tiene un pago en proceso de validación humana RECIENTE (máximo 4 horas)
        let isPendingValidation = false;
        const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;
        if (userStates) {
            const stateData = userStates.get(userId);
            if (stateData && (stateData.state === 'waiting_admin_confirmation' || stateData.state === 'awaiting_payment_confirmation')) {
                const stateAge = Date.now() - (stateData.timestamp || 0);
                if (stateData.timestamp && stateAge < FOUR_HOURS_MS) {
                    isPendingValidation = true;
                }
            }
        }

        if (!isPendingValidation && phoneNumber) {
            try {
                const { pool } = require('./database');
                const [pendingSales] = await pool.query(
                    "SELECT * FROM web_sales_pending WHERE (whatsapp LIKE ? OR whatsapp = ?) AND createdAt IS NOT NULL AND createdAt >= NOW() - INTERVAL 4 HOUR ORDER BY createdAt DESC LIMIT 1",
                    [`%${phoneNumber}%`, phoneNumber]
                );
                if (pendingSales && pendingSales.length > 0) {
                    isPendingValidation = true;
                }
            } catch (dbErr) {
                console.error('[Billing Service] Error buscando ventas pendientes:', dbErr.message);
            }
        }

        // Si el cliente solicita credenciales de un servicio que YA TIENE ACTIVO en Excel,
        // no bloquearlo con mensaje de pago pendiente
        if (isPendingValidation && !hasActiveRequestedPlatform) {
            const pendingSale = await checkPendingWebSaleForPhone(phoneNumber);
            if (pendingSale) {
                const amountFmt = pendingSale.amount ? `$${Number(pendingSale.amount).toLocaleString('es-CO')} COP` : '';
                await safeSend(null, `🤖 ¡Hola ${pendingSale.firstName || ''}! 👋 Veo que tu pedido de *${pendingSale.platformName}* (${amountFmt}) está registrado en nuestro sistema (Orden \`${pendingSale.order_id}\`). 🎉\n\nEstamos monitoreando la confirmación de tu banco (Nequi/PSE) en tiempo real. Tan pronto como el banco confirme la transacción, te entregaremos tus claves automáticamente por aquí. 😊`, userId, client);
            } else {
                await safeSend(null, "🤖 Tu pago está registrado en nuestro sistema y está en proceso de validación. En breve te entregaremos tus accesos automáticamente. ¡Gracias por tu paciencia! 😊", userId, client);
            }
            return;
        }

        const cleanPhone = (phoneNumber || "").toString().replace(/\D/g, '');
        const canonicalJid = cleanPhone ? `${cleanPhone}@c.us` : null;
        const existingState = userStates ? (
            userStates.get(userId) || 
            (canonicalJid ? userStates.get(canonicalJid) : null) || 
            (cleanPhone ? userStates.get(cleanPhone) : null) ||
            (userId && userId.includes('@lid') ? userStates.get(userId.replace('@lid', '@c.us')) : null)
        ) : null;
        const hasRecentPayment = existingState && (
            (existingState.lastPaymentValidated && Date.now() - existingState.lastPaymentValidated < 1000 * 60 * 30) ||
            ((existingState.state === 'awaiting_payment_confirmation' || existingState.state === 'waiting_admin_confirmation') &&
             existingState.timestamp && (Date.now() - existingState.timestamp < FOUR_HOURS_MS))
        );

        if (hasRecentPayment && !hasActiveRequestedPlatform) {
            await safeSend(null, "🤖 ¡Hola! Tu pago ha sido recibido y registrado con éxito. 🎉 En este momento nuestro equipo está procesando la asignación de tu servicio. Te enviaremos tus credenciales de acceso directamente por aquí a la mayor brevedad. ¡Muchas gracias por tu compra! 😊", userId, client);
            return;
        }

        if (userAccounts.length === 0) {
            await safeSend(null, "🤖 No encontré servicios activos vinculados a este número. Si compraste desde otro número, por favor dímelo para ayudarte a buscar o contacta a un asesor.", userId, client);
            return;
        }

        // --- VALIDACIÓN DE PLATAFORMA ESPECÍFICA ---
        if (requestedPlatform) {
            const hasPlatform = userAccounts.some(acc => {
                const streaming = acc.Streaming || acc.streaming || "";
                return isStreamingMatch(streaming, requestedPlatform);
            });

            if (!hasPlatform) {
                const hadRecentPayment24h = existingState && existingState.lastPaymentValidated && (Date.now() - existingState.lastPaymentValidated < 1000 * 60 * 60 * 24);
                if (hadRecentPayment24h) {
                    await safeSend(null, `🤖 ¡Hola! Veo que registraste un pago recientemente con nosotros. 📝\n\nUn asesor humano ya tiene tu solicitud de *${requestedPlatform}* y te entregará tus credenciales por aquí en breve. ¡Muchas gracias por tu paciencia! 😊⏳`, userId, client);
                    try {
                        const activeClient = client || (typeof global !== 'undefined' ? global.client : null);
                        if (activeClient) {
                            const groupId = process.env.GROUP_ID || '120363102144405222@g.us';
                            const groupMsg = `🚨 *CLIENTE SOLICITA CREDENCIALES DE PAGO RECIENTE* (@${(phoneNumber || userId || '').replace('@c.us', '').replace('@lid', '')})\n` +
                                `👤 Nombre: ${existingState.nombre || 'Cliente'}\n` +
                                `📺 Servicio solicitado: *${requestedPlatform}*\n` +
                                `⚠️ El cliente realizó un pago en las últimas 24 horas pero aún no tiene la cuenta entregada en Excel. Por favor entregar accesos a la brevedad.`;
                            if (typeof activeClient.getChatById === 'function') {
                                const groupChat = await activeClient.getChatById(groupId);
                                if (groupChat) await groupChat.sendMessage(groupMsg);
                            } else if (typeof activeClient.sendMessage === 'function') {
                                await activeClient.sendMessage(groupId, groupMsg);
                            }
                        }
                    } catch (groupErr) {
                        console.error('[Billing Service] Error notificando al grupo sobre credenciales pendientes:', groupErr.message);
                    }
                } else {
                    await safeSend(null, `🤖 Veo que actualmente no tienes una suscripción activa de *${requestedPlatform}* con nosotros.\n\n¿Te gustaría adquirir un plan? Escribe *1* para ver nuestro catálogo y comprar. 🛒\n\nSi crees que esto es un error, no te preocupes, en un momento un asesor humano revisará este chat para ayudarte. 🧑💻`, userId, client);
                }
                // Activar modo humano para que el asesor pueda revisar el error si el cliente responde
                if (userStates) {
                    const existing = userStates.get(userId);
                    userStates.set(userId, {
                        ...(existing || {}),
                        state: 'waiting_human',
                        waiting_human_mode: 'advisor',
                        advisorReason: `Solicitó credenciales de ${requestedPlatform} pero no la tiene adquirida`,
                        waitingTimestamp: Date.now()
                    });
                }
                const { applyLabelToChat } = require('./adminService');
                try {
                    await applyLabelToChat(userId, client, ['revisión', 'manual']);
                } catch (e) {}
                return;
            } else {
                // Filtrar las cuentas de usuario para enviar únicamente las de la plataforma solicitada
                userAccounts = userAccounts.filter(acc => {
                    const streaming = acc.Streaming || acc.streaming || "";
                    return isStreamingMatch(streaming, requestedPlatform);
                });
            }
        }

        // Detectar si alguna de las cuentas no tiene credenciales asignadas aún
        const pendingAccounts = userAccounts.filter(acc => {
            const correoOriginal = (acc.correo || acc.Correo || acc["E-mail"] || "").toString().trim().toLowerCase();
            const claveOriginal = (acc["contraseña"] || acc["Clave"] || acc["clave"] || acc["password"] || acc["Password"] || "").toString().trim().toLowerCase();
            
            return !correoOriginal || !claveOriginal || 
                   correoOriginal === "n/a" || claveOriginal === "n/a" ||
                   correoOriginal.includes("pendiente") || claveOriginal.includes("pendiente") ||
                   correoOriginal.includes("por asignar") || claveOriginal.includes("por asignar") ||
                   correoOriginal.includes("por_asignar") || claveOriginal.includes("por_asignar");
        });

        const assignedAccounts = userAccounts.filter(acc => !pendingAccounts.includes(acc));

        let waitingTimeText = "";
        if (existingState && existingState.waitingTimestamp) {
            const diffMs = Date.now() - existingState.waitingTimestamp;
            const diffMins = Math.floor(diffMs / (1000 * 60));
            if (diffMins < 60) {
                waitingTimeText = ` por más de ${diffMins} minutos`;
            } else {
                const diffHours = Math.floor(diffMins / 60);
                const remainingMins = diffMins % 60;
                waitingTimeText = ` por más de ${diffHours} horas y ${remainingMins} minutos`;
            }
        }

        if (assignedAccounts.length === 0) {
            // Todas las cuentas están pendientes de asignar
            const platformsStr = userAccounts.map(a => (a.Streaming || "Servicio").toUpperCase()).join(", ");
            await safeSend(null, `🤖 Veo que tus credenciales de *${platformsStr}* aún no se han asignado. Ya le recordé a un asesor humano que has estado esperando${waitingTimeText} para que te las entregue lo antes posible. ¡Gracias por tu paciencia! 😊`, userId, client);
            return;
        }

        let aiResponse = await generateCredentialsResponse(assignedAccounts, triggerMessage, history);
        if (aiResponse && !aiResponse.includes('🤖')) {
            aiResponse += '\n\n🤖';
        }

        // Si además tiene cuentas pendientes, le agregamos una aclaración al final de la respuesta
        if (pendingAccounts.length > 0) {
            const pendingPlatformsStr = pendingAccounts.map(a => (a.Streaming || "Servicio").toUpperCase()).join(", ");
            aiResponse += `\n\n⚠️ *Nota:* Tus credenciales de *${pendingPlatformsStr}* aún no se han asignado. Ya le recordé a un asesor que has estado esperando${waitingTimeText} para que te las entregue.`;
        }

        await safeSend(null, aiResponse, userId, client);

    } catch (error) {
        console.error('[Billing Service] Error al procesar credenciales:', error);
        await safeSend(null, "🤖 Hubo un error al recuperar tus credenciales. Por favor, inténtalo de nuevo en un momento o contacta a un asesor.", userId);
    }
}

/**
 * Intenta ajustar la duración y el total de la renovación en stateData si el monto pagado coincide con múltiples meses o cuentas.
 */
async function adjustDurationToMatchAmount(stateData, paidAmount, userId) {
    if (!stateData || !paidAmount) return;
    try {
        // 0. Si el usuario YA seleccionó ítems específicos en el contexto de la conversación (stateData.items)
        // y el monto pagado coincide con el total esperado de esa selección:
        if (stateData.items && Array.isArray(stateData.items) && stateData.items.length > 0) {
            let currentTotal = Number(stateData.total) || 0;
            const platformsForItems = await getPlatformKnowledge().catch(() => []);
            if (currentTotal <= 0) {
                currentTotal = stateData.items.reduce((sum, item) => {
                    const itemPrice = Number(item.price || item.precio) || Number(getPlatformPriceFromExcel(item, platformsForItems)) || 0;
                    return sum + itemPrice;
                }, 0);
                if (currentTotal > 0) {
                    stateData.total = currentTotal;
                }
            }
            if (currentTotal > 0 && Math.abs(currentTotal - paidAmount) < 500) {
                // Si es renovación y durationMonths aún no es > 1, verificar si paidAmount corresponde a un múltiplo de meses
                if (stateData.isRenewal && !(Number(stateData.durationMonths) > 1)) {
                    let unitMonthlySum = 0;
                    let excelMonthlySum = 0;
                    stateData.items.forEach(item => {
                        const catP = Number(getPlatformPriceFromExcel(item, platformsForItems)) || 0;
                        const rawIng = parseFloat(item["Ingreso Mensual2"] || item["ingreso mensual"] || item.precio || item.Precio || 0);
                        unitMonthlySum += catP;
                        excelMonthlySum += (!isNaN(rawIng) && rawIng >= 4000) ? rawIng : catP;
                    });
                    const comboDiscPerMonth = stateData.items.length > 1 ? ((stateData.items.length - 1) * 1000) : 0;
                    const baseCandidates = [unitMonthlySum, excelMonthlySum].filter((v, idx, arr) => v > 0 && arr.indexOf(v) === idx);

                    for (let m = 2; m <= 12; m++) {
                        let matchedM = false;
                        for (const baseUnit of baseCandidates) {
                            const expectedFull = baseUnit * m;
                            const expectedWithCombo = Math.max(0, expectedFull - (comboDiscPerMonth * m));
                            const tol = Math.min(3000, Math.max(1000, Math.round(expectedFull * 0.06)));
                            if (Math.abs(paidAmount - expectedFull) <= tol || (comboDiscPerMonth > 0 && Math.abs(paidAmount - expectedWithCombo) <= tol)) {
                                stateData.durationMonths = m;
                                matchedM = true;
                                console.log(`[Duration Adjuster] ✅ Renovación previa ajustada a ${m} meses por monto pagado $${paidAmount} (base mensual $${baseUnit}).`);
                                break;
                            }
                        }
                        if (matchedM) break;
                    }
                }
                let shouldSkipEarlyReturnForRenewal = false;
                if (stateData.fromOcrReconstruction && !stateData.isRenewal) {
                    try {
                        const phoneCheck = await resolveRealPhoneFromJid(userId);
                        const accsCheck = await getAccountsByPhone(phoneCheck);
                        if (Array.isArray(accsCheck) && accsCheck.length > 0) {
                            const itemNames = stateData.items.map(i => String(i.Streaming || (i.platform && i.platform.name) || i.name || '').toLowerCase());
                            const hasMatchingActive = accsCheck.some(acc => {
                                const st = String(acc.Streaming || '').toLowerCase().trim();
                                const base = st.split(/[\s+(]/)[0].replace(/[^a-z0-9]/g, '');
                                return base.length >= 3 && itemNames.some(n => n.includes(base) || st.includes(n));
                            });
                            if (hasMatchingActive) {
                                shouldSkipEarlyReturnForRenewal = true;
                                console.log(`[Duration Adjuster] 🔄 Reconstrucción OCR coincide con cuenta activa en Excel para @${userId}; evaluando renovación.`);
                            }
                        }
                    } catch (_) { }
                }
                if (!shouldSkipEarlyReturnForRenewal) {
                    console.log(`[Duration Adjuster] 🎯 Respetando selección previa del contexto del chat: ${stateData.items.map(i => i.Streaming || i.name).join(', ')} (${paidAmount}${stateData.durationMonths > 1 ? `, ${stateData.durationMonths} meses` : ''}).`);
                    stateData.total = paidAmount;
                    stateData.leftoverAmount = 0;
                    return;
                }
            } else if (stateData.fromOcrReconstruction && !stateData.isRenewal && currentTotal > 0) {
                for (let m = 2; m <= 12; m++) {
                    if (Math.abs((currentTotal * m) - paidAmount) <= 1500) {
                        let hasMatchingActiveForOcr = false;
                        try {
                            const phoneCheck = await resolveRealPhoneFromJid(userId);
                            const accsCheck = await getAccountsByPhone(phoneCheck);
                            if (Array.isArray(accsCheck) && accsCheck.length > 0) {
                                const itemNames = stateData.items.map(i => String(i.Streaming || (i.platform && i.platform.name) || i.name || '').toLowerCase());
                                hasMatchingActiveForOcr = accsCheck.some(acc => {
                                    const st = String(acc.Streaming || '').toLowerCase().trim();
                                    const base = st.split(/[\s+(]/)[0].replace(/[^a-z0-9]/g, '');
                                    return base.length >= 3 && itemNames.some(n => n.includes(base) || st.includes(n));
                                });
                            }
                        } catch (_) { }
                        if (!hasMatchingActiveForOcr) {
                            stateData.durationMonths = m;
                            stateData.total = paidAmount;
                            stateData.leftoverAmount = 0;
                            console.log(`[Duration Adjuster] 🎯 Compra reconstruida por OCR ajustada a ${m} meses por monto pagado ${paidAmount} (base ${currentTotal}): ${stateData.items.map(i => i.Streaming || i.name).join(', ')}.`);
                            return;
                        }
                        break;
                    }
                }
            }

            // Si es una COMPRA NUEVA (1 ítem) y el monto pagado coincide con otro plan válido de la misma plataforma (ej: $5.000 para Microsoft Compartida, $150.000 para Platzi Trimestral)
            if (!stateData.isRenewal && !stateData.fromOcrReconstruction && stateData.items.length === 1) {
                const singleItem = stateData.items[0];
                const platformObj = singleItem.platform;
                if (platformObj && Array.isArray(platformObj.plans)) {
                    const matchedPlan = platformObj.plans.find(p => p.price === paidAmount);
                    if (matchedPlan) {
                        console.log(`[Duration Adjuster] 🎯 Monto pagado ($${paidAmount}) coincide exactamente con el plan "${matchedPlan.name}" de ${platformObj.name}. Reajustando pedido a "${matchedPlan.name}".`);
                        singleItem.chosenPlan = matchedPlan;
                        stateData.total = matchedPlan.price;
                        stateData.leftoverAmount = 0;
                        if (matchedPlan.name.toLowerCase().includes('trimestral') || (platformObj.name.toLowerCase().includes('platzi') && matchedPlan.price === 150000)) {
                            stateData.durationMonths = 3;
                            stateData.subscriptionType = 'trimestral';
                        }
                        return;
                    }
                }
            }
        }

        const phoneNumber = await resolveRealPhoneFromJid(userId);
        const userAccounts = await getAccountsByPhone(phoneNumber);
        if (!userAccounts || userAccounts.length === 0) return;

        const platforms = await getPlatformKnowledge();

        // 1. REGLA ESTRICTA DE COMBO: Agrupar por fecha de vencimiento
        const dateGroups = {};
        userAccounts.forEach(acc => {
            const dateKey = (acc.deben || acc.vencimiento || '').toString().trim();
            if (!dateGroups[dateKey]) dateGroups[dateKey] = [];
            dateGroups[dateKey].push(acc);
        });

        // Revisar cada grupo que tenga 2 o más cuentas con la misma fecha de corte
        for (const dateKey of Object.keys(dateGroups)) {
            const comboAccs = dateGroups[dateKey];
            if (comboAccs.length > 1) {
                let comboBase = 0;
                let excelSum = 0;
                comboAccs.forEach(acc => {
                    comboBase += getPlatformPriceFromExcel(acc, platforms);
                    const rawIng = parseFloat(acc["Ingreso Mensual2"] || acc.precio || 0);
                    if (!isNaN(rawIng) && rawIng > 0) excelSum += rawIng;
                });
                const comboWithDiscount = Math.max(0, comboBase - ((comboAccs.length - 1) * 1000));

                // 1.1 Coincidencia mensual (exacta o fuzzy ± 1500) para el combo de misma fecha
                const matches1m = (Math.abs(paidAmount - comboWithDiscount) <= 1500) ||
                                  (Math.abs(paidAmount - comboBase) <= 1500) ||
                                  (excelSum > 0 && Math.abs(paidAmount - excelSum) <= 1500);

                if (matches1m) {
                    console.log(`[Duration Adjuster] ✅ Cliente tiene combo de ${comboAccs.length} cuentas en la misma fecha (${dateKey}) y pagó monto coincidente $${paidAmount}. Renovando combo.`);
                    stateData.durationMonths = 1;
                    stateData.total = paidAmount;
                    stateData.items = comboAccs;
                    stateData.isRenewal = true;
                    stateData.leftoverAmount = 0;
                    return;
                }

                // 1.2 Múltiples meses para el combo
                for (let m = 2; m <= 12; m++) {
                    const multiDiscount = Math.max(0, (comboBase * m) - ((comboAccs.length - 1) * 1000 * m));
                    const multiBase = comboBase * m;
                    const multiExcel = excelSum * m;
                    const matchesMm = (Math.abs(paidAmount - multiDiscount) <= 1500) ||
                                      (Math.abs(paidAmount - multiBase) <= 1500) ||
                                      (excelSum > 0 && Math.abs(paidAmount - multiExcel) <= 1500);
                    if (matchesMm) {
                        console.log(`[Duration Adjuster] ✅ Monto pagado $${paidAmount} coincide con renovación de ${m} meses para combo de ${comboAccs.length} cuentas.`);
                        stateData.durationMonths = m;
                        stateData.total = paidAmount;
                        stateData.items = comboAccs;
                        stateData.isRenewal = true;
                        stateData.leftoverAmount = 0;
                        return;
                    }
                }
            }
        }

        // 1.3 Combo multi-cuenta por ventana de vencimiento cercana (dentro de 10 días o ya vencidas)
        const expiringAccounts = userAccounts.filter(acc => {
            const d = acc.deben || acc.vencimiento;
            if (!d) return true;
            const jsD = getJsDateFromExcel(d);
            if (!jsD || isNaN(jsD.getTime())) return true;
            const diffDays = Math.round((jsD.getTime() - Date.now()) / (86400 * 1000));
            return diffDays <= 10;
        });

        if (expiringAccounts.length > 1) {
            let totalExpBase = 0;
            let totalExpExcel = 0;
            expiringAccounts.forEach(acc => {
                totalExpBase += getPlatformPriceFromExcel(acc, platforms);
                const rawIng = parseFloat(acc["Ingreso Mensual2"] || acc.precio || 0);
                if (!isNaN(rawIng) && rawIng > 0) totalExpExcel += rawIng;
            });
            const expWithDiscount = Math.max(0, totalExpBase - ((expiringAccounts.length - 1) * 1000));
            if (Math.abs(paidAmount - expWithDiscount) <= 2000 || Math.abs(paidAmount - totalExpBase) <= 2000 || (totalExpExcel > 0 && Math.abs(paidAmount - totalExpExcel) <= 2000)) {
                console.log(`[Duration Adjuster] ✅ Cliente tiene ${expiringAccounts.length} cuentas por vencer y el monto $${paidAmount} cubre la totalidad. Renovando cuentas.`);
                stateData.durationMonths = 1;
                stateData.total = paidAmount;
                stateData.items = expiringAccounts;
                stateData.isRenewal = true;
                stateData.leftoverAmount = 0;
                return;
            }
        }

        // 1.3b Validar suma total de TODAS las cuentas activas de userAccounts (1 mes y múltiplos de meses, con y sin descuento de combo)
        // Incluso si tienen fechas de corte distintas o más de 10 días de vigencia
        let maxSingleUnitPrice = 0;
        userAccounts.forEach(acc => {
            const catP = getPlatformPriceFromExcel(acc, platforms);
            const rawIng = parseFloat(acc["Ingreso Mensual2"] || acc["ingreso mensual"] || acc.precio || acc.Precio || 0);
            const candidateMax = Math.max(catP || 0, (!isNaN(rawIng) && rawIng >= 4000) ? rawIng : 0);
            if (candidateMax > maxSingleUnitPrice) maxSingleUnitPrice = candidateMax;
        });

        const explicitPlat = String(stateData.explicitPlatformFromText || (stateData.fromOcrReconstruction && stateData.items && stateData.items[0] && (stateData.items[0].name || (stateData.items[0].platform && stateData.items[0].platform.name))) || '').toLowerCase().trim();
        const explicitBase = explicitPlat.split(/[\s+(]/)[0].replace(/[^a-z0-9]/g, '');
        const hasExplicitPlatInAccounts = !explicitBase || explicitBase.length < 3 || userAccounts.some(acc => {
            const st = String(acc.Streaming || '').toLowerCase().trim();
            const stBase = st.split(/[\s+(]/)[0].replace(/[^a-z0-9]/g, '');
            return st.includes(explicitBase) || (stBase.length >= 3 && explicitBase.includes(stBase));
        });
        if (!hasExplicitPlatInAccounts) {
            console.log(`[Duration Adjuster] 🛡️ Bloqueada renovación masiva de cuentas activas para @${userId}: el cliente/OCR especificó "${explicitPlat}", que no coincide con sus cuentas activas.`);
            return;
        }

        if (userAccounts.length > 1) {
            let totalAllBase = 0;
            let totalAllExcel = 0;
            userAccounts.forEach(acc => {
                const catP = getPlatformPriceFromExcel(acc, platforms);
                const rawIng = parseFloat(acc["Ingreso Mensual2"] || acc["ingreso mensual"] || acc.precio || acc.Precio || 0);
                totalAllBase += catP;
                totalAllExcel += (!isNaN(rawIng) && rawIng >= 4000) ? rawIng : catP;
            });

            const allWithDiscount = Math.max(0, totalAllBase - ((userAccounts.length - 1) * 1000));
            const allExcelWithDiscount = Math.max(0, totalAllExcel - ((userAccounts.length - 1) * 1000));

            if (Math.abs(paidAmount - allWithDiscount) <= 2000 ||
                Math.abs(paidAmount - totalAllBase) <= 2000 ||
                (totalAllExcel > 0 && (Math.abs(paidAmount - totalAllExcel) <= 2000 || Math.abs(paidAmount - allExcelWithDiscount) <= 2000))) {
                console.log(`[Duration Adjuster] ✅ Cliente tiene ${userAccounts.length} cuentas activas totales y el monto $${paidAmount} cubre la renovación completa (1 mes). Renovando todas.`);
                stateData.durationMonths = 1;
                stateData.total = paidAmount;
                stateData.items = userAccounts;
                stateData.isRenewal = true;
                stateData.leftoverAmount = 0;
                return;
            }

            for (let m = 2; m <= 12; m++) {
                const multiAllDisc = Math.max(0, (totalAllBase * m) - ((userAccounts.length - 1) * 1000 * m));
                const multiAllBase = totalAllBase * m;
                const multiAllExcel = totalAllExcel * m;
                const multiAllExcelDisc = Math.max(0, (totalAllExcel * m) - ((userAccounts.length - 1) * 1000 * m));
                if (Math.abs(paidAmount - multiAllDisc) <= 2000 ||
                    Math.abs(paidAmount - multiAllBase) <= 2000 ||
                    (totalAllExcel > 0 && (Math.abs(paidAmount - multiAllExcel) <= 2000 || Math.abs(paidAmount - multiAllExcelDisc) <= 2000))) {
                    console.log(`[Duration Adjuster] ✅ Monto pagado $${paidAmount} coincide con renovación de ${m} meses para TODAS las ${userAccounts.length} cuentas activas.`);
                    stateData.durationMonths = m;
                    stateData.total = paidAmount;
                    stateData.items = userAccounts;
                    stateData.isRenewal = true;
                    stateData.leftoverAmount = 0;
                    return;
                }
            }
        }

        // 2. Probar si paidAmount coincide con la renovación de 1 sola cuenta por M meses (evaluar ANTES de combos mixtos para evitar falsos combos en pagos multimensuales)
        // ¡REGLA DE SEGURIDAD ESTRICTA!: Si el cliente tiene múltiples cuentas activas (>= 2) y están venciendo en ciclo cercano,
        // o si el monto pagado supera 1 mes de la cuenta individual más cara, o si mencionó múltiples plataformas / renovar todas,
        // NUNCA debemos asignar arbitrariamente el pago completo a N meses adelantados de 1 sola cuenta ignorando las demás sin confirmación!
        const hasMultipleExpiring = userAccounts.filter(acc => {
            const d = acc.deben || acc.vencimiento;
            if (!d) return false;
            const jsD = getJsDateFromExcel(d);
            if (!jsD || isNaN(jsD.getTime())) return false;
            return Math.round((jsD.getTime() - Date.now()) / (86400 * 1000)) <= 10;
        }).length >= 2;

        const contextText = `${(stateData._lastOcrCheck && stateData._lastOcrCheck.inferredPlatform) || ''} ${stateData.inferredPlatform || ''} ${stateData.platform || ''} ${stateData.lastMessage || ''}`.toLowerCase();
        const platMentionPatterns = ['netflix', 'disney', 'max', 'hbo', 'prime', 'amazon', 'spotify', 'youtube', 'apple', 'crunchyroll', 'vix', 'paramount', 'canva', 'chatgpt', 'gpt', 'claude', 'gemini', 'microsoft', 'platzi'];
        const mentionedPlatsCount = platMentionPatterns.filter(kw => contextText.includes(kw)).length;
        const mentionedMultiOrAll = mentionedPlatsCount >= 2 || /\b(todas|todos|ambas|ambos|todo|completa|completas|juntas|juntos|renovar\s+todo)\b/i.test(contextText);
        const isMixedOrAdditionalIntent = /\b(otra\s+cuenta|cuenta\s+nueva|cuenta\s+adicional|nueva\s+cuenta|para\s+otra\s+persona|la\s+otra\s+cuenta|quiero\s+comprar)\b/i.test(contextText);
        const exceedsSingleAccountOneMonth = maxSingleUnitPrice > 0 && paidAmount > maxSingleUnitPrice + 500;
        const blockSingleAccountMultiMonth = isMixedOrAdditionalIntent || (userAccounts.length >= 2 && (hasMultipleExpiring || exceedsSingleAccountOneMonth || mentionedMultiOrAll));
        const candidateSingleAccounts = (explicitBase && explicitBase.length >= 3)
            ? userAccounts.filter(acc => {
                const st = String(acc.Streaming || '').toLowerCase().trim();
                const stBase = st.split(/[\s+(]/)[0].replace(/[^a-z0-9]/g, '');
                return st.includes(explicitBase) || (stBase.length >= 3 && explicitBase.includes(stBase));
            })
            : userAccounts;

        if (!blockSingleAccountMultiMonth) {
            for (const acc of candidateSingleAccounts) {
                const accStream = (acc.Streaming || "").toUpperCase();
                const isPlatziPersonal = accStream.includes('PLATZI') && !accStream.includes('COMPARTIDA');
                if (isPlatziPersonal && Math.abs(paidAmount - 150000) < 500) {
                    console.log(`[Duration Adjuster] ✅ Monto pagado $${paidAmount} coincide con Platzi Trimestral Personal (3 meses).`);
                    stateData.durationMonths = 3;
                    stateData.subscriptionType = 'trimestral';
                    stateData.total = paidAmount;
                    stateData.items = [acc];
                    stateData.isRenewal = true;
                    stateData.leftoverAmount = 0;
                    return;
                }

                const catalogPrice = getPlatformPriceFromExcel(acc, platforms);
                const rawExcelPrice = parseFloat(acc["Ingreso Mensual2"] || acc["ingreso mensual"] || acc.precio || acc.Precio || 0);
                const candidatePrices = resolveCandidateUnitPrices({ catalogPrice, rawExcelPrice });

                const maxMonthsToCheck = userAccounts.length >= 2 ? 1 : 12;
                for (let m = 1; m <= maxMonthsToCheck; m++) {
                    for (const unitPrice of candidatePrices) {
                        const expectedTotal = unitPrice * m;
                        const tolerance = m === 1
                            ? 500
                            : Math.min(3000, Math.max(1000, Math.round(expectedTotal * 0.06)));
                        if (Math.abs(expectedTotal - paidAmount) <= tolerance) {
                            console.log(`[Duration Adjuster] ✅ Monto pagado $${paidAmount} coincide con renovación individual de ${acc.Streaming} por ${m} mes(es) (base $${unitPrice}).`);
                            stateData.durationMonths = m;
                            stateData.total = paidAmount;
                            stateData.items = [acc];
                            stateData.isRenewal = true;
                            stateData.leftoverAmount = 0;
                            return;
                        }
                    }
                }
            }
        } else {
            console.log(`[Duration Adjuster] 🛡️ Bloqueada auto-asignación individual multimensual para @${userId} (${userAccounts.length} cuentas activas, pago $${paidAmount}, maxIndividual $${maxSingleUnitPrice}).`);
        }

        // 1.4 DETECCIÓN MIXTA: 1 Renovación + 1 Compra Nueva (ej. Caso Julian Rodríguez: Amazon + Netflix = $22.000)
        // Solo permitir detección mixta si la plataforma nueva aparece explícitamente en inferredPlatform o en el historial reciente del chat.
        const mixedBaseAccounts = candidateSingleAccounts.length === 1 ? candidateSingleAccounts : userAccounts;
        if (mixedBaseAccounts.length === 1 && platforms && platforms.length > 0) {
            const singleAcc = mixedBaseAccounts[0];
            const singlePrice = getPlatformPriceFromExcel(singleAcc, platforms);
            if (paidAmount > singlePrice * 1.3) {
                let recentChatContext = `${(stateData._lastOcrCheck && stateData._lastOcrCheck.inferredPlatform) || ''} ${stateData.inferredPlatform || ''} ${stateData.platform || ''} ${stateData.lastMessage || ''}`.toLowerCase();
                try {
                    const { pool } = require('./database');
                    const cleanP = String(phoneNumber || userId || '').replace(/\D/g, '').slice(-10);
                    const [histRows] = await pool.query(
                        'SELECT body FROM messages WHERE (chat_id = ? OR chat_id LIKE ?) AND body IS NOT NULL ORDER BY created_at DESC LIMIT 10',
                        [userId, `%${cleanP}%`]
                    );
                    if (Array.isArray(histRows) && histRows.length > 0) {
                        recentChatContext += ' ' + histRows.map(r => r.body || '').join(' ').toLowerCase();
                    }
                } catch (e) { }

                // Probar qué plataforma del catálogo complementa este pago
                for (const plat of platforms) {
                    const platNameLower = (plat.name || '').toLowerCase().trim();
                    const platWords = platNameLower.split(/[\s+/()-]+/).filter(w => w.length >= 3);
                    const isExplicitlyMentioned = Boolean(
                        (platNameLower && recentChatContext.includes(platNameLower)) ||
                        platWords.some(w => recentChatContext.includes(w)) ||
                        (platNameLower.includes('max') && /\b(hbo|max)\b/i.test(recentChatContext)) ||
                        (platNameLower.includes('prime') && /\b(amazon|prime)\b/i.test(recentChatContext)) ||
                        (platNameLower.includes('chatgpt') && /\b(chatgpt|gpt)\b/i.test(recentChatContext))
                    );
                    if (!isExplicitlyMentioned) continue;

                    const candidatePrices = [];
                    if (plat.price) candidatePrices.push({ name: plat.name, price: plat.price, plan: null });
                    if (Array.isArray(plat.plans)) {
                        plat.plans.forEach(plan => {
                            if (plan.price) candidatePrices.push({ name: `${plat.name} - ${plan.name}`, price: plan.price, plan });
                        });
                    }

                    for (const cand of candidatePrices) {
                        const expectedCombo = (singlePrice + cand.price) - 1000;
                        const expectedRegular = singlePrice + cand.price;
                        if (Math.abs(paidAmount - expectedCombo) <= 1000 || Math.abs(paidAmount - expectedRegular) <= 1000) {
                            console.log(`[Duration Adjuster] 🎯 Detección mixta: Renovación de ${singleAcc.Streaming} + Compra nueva de ${cand.name} por $${paidAmount}.`);
                            stateData.items = [
                                { ...singleAcc, isRenewal: true },
                                { Streaming: cand.name, platform: plat, chosenPlan: cand.plan, price: cand.price, isRenewal: false }
                            ];
                            stateData.durationMonths = 1;
                            stateData.total = paidAmount;
                            stateData.isRenewal = false;
                            stateData.leftoverAmount = 0;
                            return;
                        }
                    }
                }
            }
        }

        // 3. Si el monto NO coincide con ninguna renovación ni plan del catálogo, NO marcar arbitrariamente como renovación ni asumir NETFLIX EXTRA.
        console.log(`[Duration Adjuster] ⚠️ Monto pagado $${paidAmount} no coincide con renovación exacta del usuario.`);
    } catch (e) {
        console.error('[Duration Adjuster] Error en ajuste de duración:', e.message);
    }
}

/**
 * Procesa la solicitud de precios/deudas de un usuario (Opción 3 del menú).
 */
async function processCheckPrices(message, userId, userStates, inputToUse = "", detectedPlatform = null, durationMonths = 1) {
    try {
        const client = (message && message._client) || (typeof global !== 'undefined' ? global.client : null);
        let phoneNumber = await resolveRealPhoneFromJid(userId, client);
        let contactName = null;
        try {
            if (message && typeof message.getContact === 'function') {
                const contact = await message.getContact();
                if (contact) {
                    contactName = contact.name || contact.pushname;
                }
            }
        } catch (contactErr) {
            console.warn("[processCheckPrices] No se pudo obtener contacto del mensaje:", contactErr.message);
        }

        const currentState = userStates ? (userStates.get(userId) || {}) : {};
        const lastVal = currentState.lastPaymentValidated || 0;
        if (lastVal && (Date.now() - lastVal < 1000 * 60 * 20)) {
            console.log(`[processCheckPrices] Omitiendo resumen de cobro para @${userId}: Pago recién validado hace ${Math.round((Date.now() - lastVal) / 1000)}s.`);
            await safeSend(message, "🤖 ¡Tu pago ya fue recibido y verificado con éxito! 🎉 Nuestro equipo ya tiene tu servicio en proceso de entrega/activación. ¡Muchas gracias por tu paciencia! 😊", userId);
            return;
        }

        const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;
        const hasPendingReceiptValidation = (
            (currentState.state === 'waiting_admin_confirmation' || currentState.state === 'awaiting_payment_confirmation') &&
            currentState.timestamp &&
            (Date.now() - currentState.timestamp < FOUR_HOURS_MS)
        );

        const userAccounts = await getAccountsByPhone(phoneNumber, contactName);

        if (userAccounts.length === 0) {
            if (hasPendingReceiptValidation) {
                await safeSend(message, "🤖 Tu comprobante de pago ya fue recibido y está en proceso de validación para entregarte tus accesos lo antes posible. ¡Gracias por tu paciencia! 😊", userId);
                return;
            }
            await safeSend(message, "🤖 No encontré servicios activos vinculados a este número para renovar. Si deseas comprar algo nuevo, escribe *1*.", userId);
            return;
        }

        const platforms = await getPlatformKnowledge();
        const today = getTodayInBogota();
        
        let response = `💰 *TU RESUMEN DE PAGO${durationMonths > 1 ? ` (${durationMonths} MESES)` : ''}*\n\n`;
        let total = 0;
        let itemsForRenewal = [];

        let hasZeroPrice = false;
        
        // 0. Filtrar filas de Excel malformadas o inválidas (como 'gmail.com', dominios o vacías)
        let validUserAccounts = userAccounts.filter(acc => {
            const str = (acc.Streaming || "").toString().trim().toLowerCase();
            if (!str) return false;
            if (str === 'gmail.com' || str === 'hotmail.com' || str === 'outlook.com' || str.includes('@') || str.endsWith('.com') || str.endsWith('.net')) return false;
            return true;
        });

        if (validUserAccounts.length === 0) {
            validUserAccounts = userAccounts;
        }

        let accountsToProcess = validUserAccounts;

        // Detección de múltiples plataformas en la entrada del usuario (ej: "disney y spotify")
        const platformKeywords = ['netflix', 'disney', 'max', 'hbo', 'prime', 'amazon', 'spotify', 'youtube', 'apple', 'crunchyroll', 'crunchy', 'vix', 'paramount', 'canva', 'chatgpt', 'gpt', 'claude', 'gemini', 'microsoft'];
        const inputLower = (inputToUse || "").toLowerCase();
        const matchedKeywords = platformKeywords.filter(p => inputLower.includes(p) || (detectedPlatform && detectedPlatform.toLowerCase().includes(p)));

        if (matchedKeywords.length > 0) {
            const filtered = validUserAccounts.filter(acc => {
                const current = (acc.Streaming || "").toLowerCase().replace(/[^a-z0-9]/g, '');
                return matchedKeywords.some(p => current.includes(p) || p.includes(current));
            });
            if (filtered.length > 0) {
                accountsToProcess = filtered;
            } else {
                const platNames = matchedKeywords.map(k => k.toUpperCase()).join(', ');
                if (hasPendingReceiptValidation) {
                    await safeSend(message, `🤖 Tu comprobante de pago para la compra nueva de *${platNames}* ya fue recibido y está en proceso de validación. En breve recibirás tus credenciales por aquí. ¡Gracias por tu paciencia! 😊`, userId);
                    return;
                }
                const matchedPlatform = platforms.find(p => {
                    const pName = (p.name || '').toLowerCase();
                    return matchedKeywords.some(k => pName.includes(k) || (k === 'prime' && pName.includes('prime')) || (k === 'amazon' && pName.includes('prime')));
                });
                if (matchedPlatform) {
                    const priceVal = matchedPlatform.price || (Array.isArray(matchedPlatform.plans) && matchedPlatform.plans[0] ? matchedPlatform.plans[0].price : 0);
                    const priceTxt = priceVal ? ` por *$${Number(priceVal).toLocaleString('es-CO')} COP*` : '';
                    await safeSend(message, `🤖 Veo que aún no tienes una cuenta activa de *${matchedPlatform.name}* registrada para renovar. Si deseas adquirirla como *compra nueva*${priceTxt}, escribe *1* o indícanos el nombre del servicio (ej: *"quiero comprar ${matchedPlatform.name}"*) y te procesamos tu pedido de inmediato. 😊`, userId);
                    return;
                }
                await safeSend(message, `🤖 No encontré una cuenta activa de *${platNames}* registrada a tu nombre para renovar. Si deseas adquirir este servicio como una compra nueva, por favor escribe *1* o indícanos y con gusto te colaboramos. 😊`, userId);
                return;
            }
        } else {
            // Si no hay plataforma específica, filtramos para renovar solo servicios vencidos o por vencer pronto (próximos 5 días)
            const expiredOrExpiring = validUserAccounts.filter(acc => {
                const vencimientoRaw = acc.deben || acc.vencimiento;
                const vencimientoDate = getJsDateFromExcel(vencimientoRaw);
                if (!vencimientoDate) return false;
                
                const isExpired = vencimientoDate < today;
                const diffTime = vencimientoDate.getTime() - today.getTime();
                const diffDays = Math.ceil(diffTime / (1000 * 3600 * 24));
                
                return isExpired || diffDays <= 5;
            });
            
            if (expiredOrExpiring.length > 0) {
                accountsToProcess = expiredOrExpiring;
            }
        }

        // Si después del filtro no hay cuentas aplicables
        if (accountsToProcess.length === 0) {
            await safeSend(message, "🤖 Todas tus cuentas se encuentran actualmente al día y vigentes. Si deseas consultar tus credenciales escribe *credenciales*, o para un servicio nuevo escribe *1*.", userId);
            return;
        }

        // Buscar si el cliente tiene un correo personal conocido en cualquiera de sus cuentas activas
        const knownCustomerEmail = validUserAccounts
            .map(a => (a['customer mail'] || a['Customer Mail'] || "").toString().trim())
            .find(m => isValidCustomerEmail(m)) || "";

        const { getCustomBillingRulesByPhone, findMatchingCustomRule } = require('./customBillingService');
        const customRules = await getCustomBillingRulesByPhone(phoneNumber || userId);

        accountsToProcess.forEach((acc, index) => {
            const vencimientoRaw = acc.deben || acc.vencimiento;
            const vencimientoDate = getJsDateFromExcel(vencimientoRaw);
            
            let status = "✅ Vigente";
            let dateStr = "Fecha no disponible";
            
            if (vencimientoDate) {
                dateStr = `${vencimientoDate.getDate()}/${vencimientoDate.getMonth() + 1}/${vencimientoDate.getFullYear()}`;
                const diffTime = vencimientoDate.getTime() - today.getTime();
                const diffDays = Math.ceil(diffTime / (1000 * 3600 * 24));
                
                if (diffDays < 0) {
                    status = `❌ Venció hace ${Math.abs(diffDays)} día(s)`;
                } else if (diffDays === 0) {
                    status = "⚠️ VENCE HOY";
                } else if (diffDays <= 3) {
                    status = `⚠️ Vence en ${diffDays} día(s)`;
                }
            }

            const accStreamUpper = String(acc.Streaming || '').trim().toUpperCase();
            const accMailStr = String(acc.correo || acc.Correo || '').trim();
            const matchedRule = findMatchingCustomRule(customRules, acc.Streaming || '', accMailStr);
            const isManualAgreement = matchedRule && (matchedRule.mode === 'manual_only' || matchedRule.mode === 'owner_settlement');
            const ruleEmailMatchesAcc = Boolean(
                matchedRule && matchedRule.account_email &&
                String(matchedRule.account_email).trim().toLowerCase() === accMailStr.toLowerCase()
            );
            const isOwnerCoveredByRule = accStreamUpper.includes('OWNER') && matchedRule && matchedRule.mode === 'custom_price' && !String(matchedRule.platform || '').toUpperCase().includes('OWNER') && !ruleEmailMatchesAcc;
            let price = isOwnerCoveredByRule ? 0 : getPlatformPriceFromExcel(acc, platforms, inputToUse);
            if (!isOwnerCoveredByRule && matchedRule && matchedRule.mode === 'custom_price' && Number(matchedRule.custom_amount) > 0) {
                price = Number(matchedRule.custom_amount);
            }
            if (!isManualAgreement && !isOwnerCoveredByRule && price === 0) hasZeroPrice = true;
            
            const profile = acc['pin perfil'] || acc['Nombre'] || "";
            const profileStr = profile ? ` (Perfil: ${profile})` : "";
            
            const rawStreaming = (acc.Streaming || 'SERVICIO').toString().trim().toUpperCase();
            const rawCustomerMail = (acc['customer mail'] || acc['Customer Mail'] || "").toString().trim();
            const email = (acc.correo || "").toString().trim();

            // Detectar si esta cuenta específica es Personal
            const isMicrosoft = rawStreaming.includes('MICROSOFT') || rawStreaming.includes('OFFICE');
            const isMicrosoftPersonal = isMicrosoft && 
                !rawStreaming.includes('COMPARTIDA') && 
                (price >= 10000 || inputLower.includes('microsoft personal') || inputLower.includes('personal') || !rawStreaming.includes('COMPARTIDA'));

            const isSpotify = rawStreaming.includes('SPOTIFY');
            const isSpotifyPersonal = isSpotify && !rawStreaming.includes('OWNER') && (price >= 9500 || rawStreaming.includes('PERSONAL'));
                
            let displayStreaming = rawStreaming;
            if (isMicrosoftPersonal && !displayStreaming.includes('PERSONAL')) {
                displayStreaming = `${displayStreaming} (PERSONAL)`;
            } else if (isSpotifyPersonal && !displayStreaming.includes('PERSONAL')) {
                displayStreaming = `${displayStreaming} (PERSONAL / TU CORREO)`;
            }

            let emailToShow = "";
            if (isValidCustomerEmail(rawCustomerMail)) {
                emailToShow = rawCustomerMail;
            } else if ((isMicrosoftPersonal || isSpotifyPersonal) && knownCustomerEmail) {
                emailToShow = knownCustomerEmail;
            } else if (isValidCustomerEmail(email)) {
                emailToShow = email;
            } else if (isMicrosoftPersonal || isSpotifyPersonal) {
                emailToShow = "(Plan Personal / Tu Correo)";
            } else if (email && email.includes('@')) {
                emailToShow = email;
            }

            const shouldShowProfile = profile && (!isMicrosoftPersonal || acc['pin perfil']);
            const emailStr = emailToShow ? `\n📧 ${emailToShow}${shouldShowProfile ? ` (Perfil: ${profile})` : ''}` : profileStr;

            response += `📺 *${displayStreaming}*${emailStr}\n`;
            response += `📅 Vence: ${dateStr} (${status})\n`;
            if (isManualAgreement) {
                response += `⚖️ Valor: *Acuerdo especial / Liquidación manual con asesor*\n\n`;
            } else if (durationMonths > 1) {
                const multiPrice = price * durationMonths;
                response += `💵 Valor: $${price}/mes x ${durationMonths} meses = *$${multiPrice}*\n\n`;
                total += multiPrice;
                itemsForRenewal.push({ ...acc, price: multiPrice, platform: { name: (acc.Streaming || 'Servicio') } });
            } else {
                response += `💵 Valor: $${price}\n\n`;
                total += price;
                itemsForRenewal.push({ ...acc, price, platform: { name: (acc.Streaming || 'Servicio') } });
            }
        });

        // Si todas las cuentas del cliente tienen acuerdo manual, enviar mensaje claro sin fallback de error
        if (itemsForRenewal.length === 0 && accountsToProcess.length > 0 && !hasZeroPrice) {
            await safeSend(message, "🤖 Tus servicios cuentan con un *acuerdo especial / liquidación personalizada*. Un asesor humano revisará tu corte y te enviará el detalle exacto manualmente. 😊", userId);
            return;
        }

        // FALLBACK: Si algún precio es cero o el total es cero, no enviar resumen automático
        if (hasZeroPrice || total === 0) {
            console.log(`[Billing Service] Fallback activado: Precio cero detectado para el usuario ${userId}`);
            await safeSend(message, "🤖 No pude calcular automáticamente el valor total de tu renovación debido a una discrepancia en los nombres de los servicios registrados. \n\nPor favor, espera un momento a que un asesor humano revise tu caso y te envíe el valor correcto manualmente. ¡Gracias por tu paciencia! 😊", userId);
            return;
        }

        // Lógica de descuento por combo: El combo SOLO aplica a cuentas que comparten la MISMA fecha de corte/vencimiento ($1.000 COP de descuento por cada servicio adicional en la misma fecha)
        const dateGroups = {};
        itemsForRenewal.forEach(item => {
            const rawDate = item.deben || item.vencimiento;
            const jsDate = getJsDateFromExcel(rawDate);
            const dateKey = jsDate && !isNaN(jsDate.getTime()) ? jsDate.toISOString().split('T')[0] : (rawDate ? String(rawDate).trim() : 'sin_fecha');
            if (!dateGroups[dateKey]) dateGroups[dateKey] = [];
            dateGroups[dateKey].push(item);
        });

        let totalComboDiscount = 0;
        const comboDetails = [];
        for (const [dateKey, group] of Object.entries(dateGroups)) {
            if (group.length > 1) {
                const groupDiscount = (group.length - 1) * 1000 * durationMonths;
                totalComboDiscount += groupDiscount;
                const formattedDate = dateKey !== 'sin_fecha' ? new Date(dateKey + 'T12:00:00Z').toLocaleDateString('es-CO') : '';
                comboDetails.push(`${group.length} servicios${formattedDate ? ` vence ${formattedDate}` : ''}`);
            }
        }

        if (totalComboDiscount > 0) {
            total = Math.max(0, total - totalComboDiscount);
            response += `✨ *Descuento por combo (${comboDetails.join(' + ')}):* -$${totalComboDiscount.toLocaleString('es-CO')} COP\n`;
        }

        // Detección automática de Churn (si renueva una plataforma pero deja vencer otras)
        const churnPlatforms = [];
        let churnText = "";
        if (detectedPlatform) {
            const notRenewed = userAccounts.filter(acc => !accountsToProcess.includes(acc));
            const expiredOrExpiringSoon = notRenewed.filter(acc => {
                const venc = acc.deben || acc.vencimiento;
                const vencDate = getJsDateFromExcel(venc);
                if (!vencDate) return false;
                const isExpired = vencDate < today;
                const diffTime = vencDate.getTime() - today.getTime();
                const diffDays = Math.ceil(diffTime / (1000 * 3600 * 24));
                return isExpired || diffDays <= 3;
            });
            
            if (expiredOrExpiringSoon.length > 0) {
                const { updateExcelData } = require('./apiService');
                const dateStr = new Date().toLocaleDateString('es-CO');
                for (const acc of expiredOrExpiringSoon) {
                    const rowNum = acc._rowNumber || acc.index;
                    if (rowNum) {
                        churnPlatforms.push(rowNum);
                        await updateExcelData(rowNum, { "observaciones": `cortar (bot ${dateStr})` }).catch(e => {});
                    }
                }
                const platformNames = expiredOrExpiringSoon.map(acc => (acc.Streaming || "Servicio").toUpperCase()).join(', ');
                churnText = `\n\n😔 *Nota:* Veo que decidiste no continuar con tu servicio de *${platformNames}*. Nos encantaría seguir mejorando: ¿podrías contarnos brevemente la razón de tu decisión? Tu opinión nos ayuda mucho.`;
            }
        }

        response += `*TOTAL A PAGAR: $${total}*\n\n`;

        response += "🤖 ¿Por cuál medio deseas realizar la transferencia?\n\n⭐ *QR Negocios (RECOMENDADO - ENTREGA INMEDIATA ⚡)*\n⭐ *Llave Bre-V (AUTOMÁTICA ⚡)*:\n   • Celular: *0087387259*\n\n💡 *Tip de Renovación:* Si pagas por *QR Negocios* o nuestra *Llave Bre-V* (`0087387259`), tu servicio se renovará al instante. **¡Así no se te volverá a repetir este recordatorio de cobro ya que tu fecha de vencimiento se actualiza de inmediato!** ⚡🤖";
        
        if (churnText) {
            response += churnText;
        }

        const targetDestination = (phoneNumber && phoneNumber.length >= 7 && phoneNumber.length <= 13) 
            ? `${phoneNumber}@c.us` 
            : userId;

        await safeSend(message, response, targetDestination);
        
        const existingUserState = userStates ? (userStates.get(userId) || userStates.get(targetDestination) || null) : null;
        const recentReceipt = existingUserState && existingUserState.lastUnmatchedReceipt ? existingUserState.lastUnmatchedReceipt : null;

        if (canReuseRecentReceipt({ recentReceipt, targetTotal: total })) {
            try {
                const { findMatchingPayment } = require('./gmailService');
                const { executePaymentValidation } = require('./adminService');
                const gmOpts = {
                    reference: recentReceipt.reference || null,
                    receiptDateISO: recentReceipt.receiptDateISO || null,
                    bank: recentReceipt.bank || null,
                    payerName: recentReceipt.payerName || null
                };
                const gmailTolerance = resolveGmailToleranceMinutes({ receiptDateISO: recentReceipt.receiptDateISO });
                const gmailMatch = await findMatchingPayment(Number(recentReceipt.amount), gmailTolerance, userId, gmOpts);
                if (gmailMatch && gmailMatch.id && message && message.client) {
                    console.log(`[BillingService] ♻️ Reusando comprobante reciente ($${recentReceipt.amount}, Gmail ID ${gmailMatch.id}) para ${userId} tras ajustar renovación a $${total}.`);
                    await safeSend(
                        message,
                        `🤖 ¡Listo! Detecté que ya nos enviaste tu comprobante de *$${Number(recentReceipt.amount).toLocaleString('es-CO')}* hace un momento y coincide con tu renovación actualizada (*$${Number(total).toLocaleString('es-CO')}*). Validando y renovando de inmediato... ⚡`,
                        targetDestination
                    );
                    const nextState = {
                        ...(typeof existingUserState === 'object' ? existingUserState : {}),
                        state: 'awaiting_payment_confirmation',
                        total: total,
                        items: itemsForRenewal,
                        isRenewal: true,
                        category: churnPlatforms.length > 0 ? 'Corte / Churn' : 'Aviso de Cobro / Renovación',
                        durationMonths: durationMonths,
                        churnPlatforms: churnPlatforms.length > 0 ? churnPlatforms : null,
                        realPhone: phoneNumber,
                        paymentMethod: `Gmail Match (${recentReceipt.bank || 'Bre-B'})`,
                        gmailMatchId: gmailMatch.id,
                        ocrBank: recentReceipt.bank || null,
                        ocrDestinationKey: recentReceipt.destinationKey || null,
                        ocrDestinationName: recentReceipt.destinationName || null,
                        ocrReference: recentReceipt.reference || null,
                        ocrReceiptDate: recentReceipt.receiptDateISO || null,
                        ocrExtractedDetails: recentReceipt.extractedDetails || null,
                        lastUnmatchedReceipt: null
                    };
                    if (userStates) {
                        userStates.set(userId, nextState);
                        if (targetDestination !== userId) {
                            userStates.set(targetDestination, nextState);
                        }
                    }
                    const valRes = await executePaymentValidation(userId, nextState, message.client, userStates, null, gmailMatch.id);
                    if (valRes && valRes.success) return;
                }
            } catch (reuseErr) {
                console.warn('[BillingService] Advertencia reusando comprobante reciente en renovación:', reuseErr.message);
            }
        }

        // Actualizar estado para esperar comprobante y registrar ticket de trabajo humano
        const stateObj = { 
            state: 'awaiting_payment_method', 
            total: total, 
            items: itemsForRenewal, 
            isRenewal: true,
            category: churnPlatforms.length > 0 ? 'Corte / Churn' : 'Aviso de Cobro / Renovación',
            durationMonths: durationMonths,
            churnPlatforms: churnPlatforms.length > 0 ? churnPlatforms : null,
            realPhone: phoneNumber,
            lastUnmatchedReceipt: recentReceipt
        };
        if (userStates) {
            userStates.set(userId, stateObj);
            if (targetDestination !== userId) {
                userStates.set(targetDestination, stateObj);
            }
        }

    } catch (error) {
        console.error('[Billing Service] Error en processCheckPrices:', error);
        await safeSend(message, "🤖 Tuve un problema al calcular tus precios. Por favor espera a que un asesor revise tu caso.", userId);
    }
}

/**
 * Maneja el proceso automático de cobros (Aviso de Cobro).
 */
const BOT_SLEEP_STATE_FILE = path.join(__dirname, 'bot_sleep_state.json');
const BILLING_SENT_TODAY_FILE = path.join(__dirname, 'billing_sent_today.json');
const BILLING_RUN_STATE_FILE = path.join(__dirname, 'billing_run_state.json');

function saveBillingRunState(stateObj) {
  try {
    fs.writeFileSync(
      BILLING_RUN_STATE_FILE,
      JSON.stringify({ ...stateObj, updatedAt: new Date().toISOString() }, null, 2)
    );
  } catch (err) {
    console.warn('[Auto-Billing] Error guardando billing_run_state.json:', err.message);
  }
}

function getPendingBillingResumeState() {
  try {
    if (!fs.existsSync(BILLING_RUN_STATE_FILE)) return null;
    const todayIso = getBogotaTodayIso();
    const parsed = JSON.parse(fs.readFileSync(BILLING_RUN_STATE_FILE, 'utf8'));
    if (parsed && parsed.date === todayIso && parsed.active === true) {
      const remainingWaitMs = Math.max(15000, Number(parsed.nextResumeAt || 0) - Date.now());
      return {
        ...parsed,
        remainingWaitMs
      };
    }
    return null;
  } catch (_) {
    return null;
  }
}

function getBogotaTodayIso(tsMs = Date.now()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date(tsMs));
  } catch {
    return new Date(tsMs - 5 * 3600 * 1000).toISOString().slice(0, 10);
  }
}

function isBotSleepingFromDisk() {
  try {
    if (!fs.existsSync(BOT_SLEEP_STATE_FILE)) return false;
    const parsed = JSON.parse(fs.readFileSync(BOT_SLEEP_STATE_FILE, 'utf8'));
    return Boolean(parsed && parsed.isSleeping);
  } catch {
    return false;
  }
}

function normalizePhone10(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : d;
}

function loadBillingSentTodaySet(todayIso) {
  try {
    if (!fs.existsSync(BILLING_SENT_TODAY_FILE)) return new Set();
    const parsed = JSON.parse(fs.readFileSync(BILLING_SENT_TODAY_FILE, 'utf8'));
    if (parsed && parsed.date === todayIso && Array.isArray(parsed.phones)) {
      return new Set(parsed.phones);
    }
  } catch {}
  return new Set();
}

function saveBillingSentTodaySet(todayIso, phoneSet) {
  try {
    fs.writeFileSync(
      BILLING_SENT_TODAY_FILE,
      JSON.stringify({ date: todayIso, phones: Array.from(phoneSet), updatedAt: new Date().toISOString() }, null, 2)
    );
  } catch (err) {
    console.warn('[Auto-Billing] Error guardando billing_sent_today.json:', err.message);
  }
}

function hasClientBeenBilledToday(phone, userStates, todayIso, sentTodaySet) {
  const p10 = normalizePhone10(phone);
  if (!p10) return false;
  if (sentTodaySet && sentTodaySet.has(p10)) return true;
  if (userStates) {
    const dest = `${String(phone).replace(/\D/g, '')}@c.us`;
    const stObj = userStates.get(dest);
    if (stObj && typeof stObj === 'object' && stObj.state === 'awaiting_payment_confirmation' && stObj.timestamp) {
      if (getBogotaTodayIso(stObj.timestamp) === todayIso) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Función auxiliar para enviar mensajes de cobro de forma masiva con delay anti-spam.
 */
async function sendBulkCharges(client, records, requesterId = null, userStates = null, options = {}) {
  const file = path.join(__dirname, 'pending_charges.json');
  let existing = [];
  try { existing = JSON.parse(fs.readFileSync(file, 'utf8') || '[]'); } catch (e) { }
  const entry = { requester: requesterId || 'SYSTEM_AUTO', records, timestamp: new Date().toISOString() };
  existing.push(entry);
  fs.writeFileSync(file, JSON.stringify(existing, null, 2));

  const forceResend = Boolean(options && options.forceResend);
  const todayIso = getBogotaTodayIso();
  const sentTodaySet = loadBillingSentTodaySet(todayIso);

  saveBillingRunState({
    date: todayIso,
    active: true,
    totalRecords: Array.isArray(records) ? records.length : 0,
    sentInRun: 0,
    nextResumeAt: Date.now()
  });

  // Load platform pricing definitions once to save DB/filesystem operations in the loop
  let platforms = [];
  try {
    platforms = await getPlatformKnowledge();
  } catch (err) {
    console.error("[Billing Auto] Error loading platform pricing for billing reminders:", err.message);
  }

  let exitosos = 0;
  let consecutiveFailures = 0;
  const MAX_CONSECUTIVE_FAILURES = 3;
  const greetingVariants = [
    (n, v) => `🤖 *Aviso de Cobro*\nHola ${n}, esperamos te encuentres muy bien.\nTe escribimos de Sheerit para recordarte que ${v}.`,
    (n, v) => `🤖 *Recordatorio de Renovación*\n¡Hola ${n}! Esperamos que estés teniendo un excelente día.\nPasamos por aquí de parte de Sheerit para recordarte que ${v}.`,
    (n, v) => `🤖 *Aviso de Renovación Sheerit*\nHola ${n}, ¿cómo estás?\nTe recordamos con cariño que ${v}.`,
    (n, v) => `🤖 *Recordatorio Sheerit*\n¡Hola ${n}! Te saludamos desde el equipo de Sheerit.\nQueríamos avisarte que ${v}.`
  ];
  for (const r of records) {
    if (!options?.ignoreSleep && isBotSleepingFromDisk()) {
      console.warn(`⏸️ [Auto-Billing] Bot puesto en pausa (bot_sleep_state.json). Deteniendo envío restante (${exitosos} enviado(s)).`);
      break;
    }

    // Circuit-breaker de salud: verificar que WhatsApp Web siga CONNECTED antes de enviar otro cobro
    try {
      const waState = await Promise.race([
        client.getState(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('getState_timeout')), 8000))
      ]).catch(() => null);
      if (waState !== 'CONNECTED') {
        console.error(`🛑 [Auto-Billing Circuit-Breaker] WhatsApp no está CONNECTED (estado=${waState}). Deteniendo lote tras ${exitosos} envío(s) para proteger la línea.`);
        break;
      }
    } catch (_) {}

    const dest = r.phone + '@c.us';
    const p10 = normalizePhone10(r.phone);

    if (!forceResend && hasClientBeenBilledToday(r.phone, userStates, todayIso, sentTodaySet)) {
      console.log(`⏭️ [Auto-Billing] Omitido ${r.phone}: ya recibió aviso de cobro hoy (${todayIso}).`);
      continue;
    }
    
    let vencimientoTxt = "tu suscripción está próxima a renovarse o ya venció";
    if (r.date || r.dateStr) {
        const d = r.date || r.dateStr;
        if (d === "MAÑANA") {
           vencimientoTxt = "el día de mañana se vence tu cuenta";
        } else {
           vencimientoTxt = `el día ${d} se venció tu cuenta`;
        }
    }
    
    const serviceName = r.textToShow || r.services?.join(', ') || r.service || 'tus servicios';
    let servicesToPrint = serviceName;
    
    // Dynamic total calculator for the initial reminder
    let totalText = "";
    let totalSum = 0;
    let targetAccounts = [];
    let billedServicesList = [];
    let manualBlockedAccounts = [];

    try {
      const {
        getCustomBillingRulesByPhone,
        findMatchingCustomRule,
        calculateOwnerAccountSummary
      } = require('./customBillingService');
      const customRules = await getCustomBillingRulesByPhone(r.phone);

      const userAccounts = await getAccountsByPhone(r.phone);
      let claudeWorkspaceDue = [];
      try {
        if (p10) {
          const { pool } = require('./database');
          const todayCheck = getTodayInBogota();
          const [cwRows] = await pool.query(
            `SELECT id, username, display_name, phone, plan_name, monthly_price, status, expires_at, notes
             FROM claude_workspace_users
             WHERE status IN ('active', 'expired')
               AND monthly_price > 0
               AND phone IS NOT NULL
               AND expires_at IS NOT NULL
               AND LOWER(COALESCE(plan_name, '')) NOT LIKE '%demo%'
               AND RIGHT(REGEXP_REPLACE(phone, '[^0-9]', ''), 10) = ?`,
            [p10]
          );
          claudeWorkspaceDue = (cwRows || []).filter(cu => {
            const obsLower = String(cu.notes || '').toLowerCase();
            if (['cortado', 'cancelado', 'no renovo', 'no renovó', 'retirado', 'baja', 'casilla virgen', 'libre'].some(k => obsLower.includes(k))) {
              return false;
            }
            const expDateRaw = cu.expires_at ? new Date(cu.expires_at) : null;
            if (!expDateRaw || isNaN(expDateRaw.getTime())) return false;
            const expIso = getBogotaTodayIso(expDateRaw.getTime());
            const expDate = getJsDateFromExcel(expIso);
            if (!expDate) return false;
            const isExpired = expDate < todayCheck;
            const diffDays = Math.ceil((expDate.getTime() - todayCheck.getTime()) / (1000 * 3600 * 24));
            return isExpired || diffDays <= 1;
          });
        }
      } catch (cwErr) {
        console.warn('[Billing Auto] Error cargando claude_workspace_users para total:', cwErr.message);
      }

      if ((userAccounts && userAccounts.length > 0) || claudeWorkspaceDue.length > 0) {
        // Match only services that are specifically due in this notice (from r.services)
        // or strictly expired / due tomorrow (diffDays <= 1). NEVER grab accounts 2-5 days in advance.
        const today = getTodayInBogota();
        const dueServicesRaw = (r.services || []).map(s => (s || '').toString().toLowerCase().split('(')[0].trim()).filter(Boolean);
        
        const expiredOrExpiring = (userAccounts || []).filter(acc => {
            const vencimientoRaw = acc.deben || acc.vencimiento;
            const vencimientoDate = getJsDateFromExcel(vencimientoRaw);
            if (!vencimientoDate) return false;
            
            const isExpired = vencimientoDate < today;
            const diffTime = vencimientoDate.getTime() - today.getTime();
            const diffDays = Math.ceil(diffTime / (1000 * 3600 * 24));
            const isDueNow = isExpired || diffDays <= 1;
            
            const accStream = (acc.Streaming || '').toString().toLowerCase().trim();
            const matchesNoticeService = dueServicesRaw.length === 0 || dueServicesRaw.some(ds => accStream.includes(ds) || ds.includes(accStream));
            
            return isDueNow && matchesNoticeService;
        });

        for (const acc of expiredOrExpiring) {
            const rule = findMatchingCustomRule(customRules, acc.Streaming || '');
            if (rule && (rule.mode === 'manual_only' || rule.mode === 'owner_settlement')) {
                manualBlockedAccounts.push({ acc, rule });
            } else {
                targetAccounts.push({ acc, rule });
            }
        }

        if (manualBlockedAccounts.length > 0) {
            try {
                const { pool } = require('./database');
                const adminLines = [];
                for (const item of manualBlockedAccounts) {
                    let ownerInfo = '';
                    const amountLabel = item.rule.custom_amount ? ` | Valor liquidación: $${Math.round(Number(item.rule.custom_amount)).toLocaleString('es-CO')}` : '';
                    if (item.rule.mode === 'owner_settlement') {
                        const accMail = item.rule.account_email || item.acc.correo || '';
                        const summary = await calculateOwnerAccountSummary(accMail, String(r.phone || '').slice(-10));
                        if (summary) {
                            ownerInfo = `\n   📊 Cuenta *${accMail}*: ${summary.ownerSlots} cupo(s) propietario, ${summary.otherOccupiedCount} otro(s) cliente(s) (${summary.otherClients.join(', ') || 'ninguno'})`;
                        }
                    }
                    adminLines.push(`• *${item.acc.Streaming}* (${item.rule.mode === 'owner_settlement' ? 'Propietario / Liquidación' : 'Cobro Manual'}${amountLabel})${item.rule.notes ? ` — _${item.rule.notes}_` : ''}${ownerInfo}`);

                    // Crear recordatorio en Labores (heavy_tickets) si no existe uno pendiente reciente para este cliente/plataforma
                    try {
                        const taskTitle = `⚖️ Liquidación/Cobro Manual: ${r.name} (${item.acc.Streaming})`;
                        const [existingTasks] = await pool.query(
                            `SELECT id FROM heavy_tickets WHERE status = 'pending' AND title LIKE ? AND created_at >= DATE_SUB(NOW(), INTERVAL 15 DAY) LIMIT 1`,
                            [`%${r.name}%${item.acc.Streaming}%`]
                        );
                        if (!existingTasks || existingTasks.length === 0) {
                            const taskDesc =
                                `Cliente: ${r.name} (+${r.phone})\n` +
                                `Servicio: ${item.acc.Streaming} (${item.rule.account_email || item.acc.correo || 'N/A'})\n` +
                                `Modo: ${item.rule.mode === 'owner_settlement' ? 'Propietario / Liquidación' : 'Cobro Manual'}${amountLabel}\n` +
                                `Notas: ${item.rule.notes || 'Gestionar pago/cobro manualmente sin bot.'}`;
                            await pool.query(
                                `INSERT INTO heavy_tickets (title, description, priority, status, assigned_agent) VALUES (?, ?, 'high', 'pending', 'Esteban')`,
                                [taskTitle.slice(0, 250), taskDesc]
                            );
                        }
                    } catch (taskErr) {
                        console.warn('[Billing Auto] Error creando labor de cobro manual:', taskErr.message);
                    }
                }
                const adminNotice =
                    `⚖️ *RECORDATORIO DE LIQUIDACIÓN / COBRO MANUAL*\n` +
                    `👤 Cliente: *${r.name}* (${r.phone})\n` +
                    `${adminLines.join('\n')}\n\n` +
                    `📌 Se creó tarea en *Labores* y el bot NO envió cobro automático al cliente.`;
                await client.sendMessage('120363102144405222@g.us', adminNotice).catch(() => {});
            } catch (notifyErr) {
                console.warn('[Billing Auto] Error notificando acuerdo manual al grupo:', notifyErr.message);
            }
        }

        if (manualBlockedAccounts.length > 0 && targetAccounts.length === 0 && claudeWorkspaceDue.length === 0) {
            console.log(`[Billing Auto] ⚖️ Cobro automático omitido para ${r.name} (${r.phone}) por acuerdo especial.`);
            continue;
        }

        targetAccounts.forEach(({ acc, rule }) => {
          const streaming = (acc.Streaming || "").toUpperCase();
          if (streaming) billedServicesList.push(streaming);
          const effectiveRule = rule || findMatchingCustomRule(customRules, acc.Streaming || '', acc.correo || acc.Correo || '');
          const accEmailLower = String(acc.correo || acc.Correo || '').trim().toLowerCase();
          const ruleEmailMatchesAcc = Boolean(
              effectiveRule && effectiveRule.account_email &&
              String(effectiveRule.account_email).trim().toLowerCase() === accEmailLower
          );
          const isOwnerCoveredByRule = streaming.includes('OWNER') && effectiveRule && effectiveRule.mode === 'custom_price' && !String(effectiveRule.platform || '').toUpperCase().includes('OWNER') && !ruleEmailMatchesAcc;
          let price = isOwnerCoveredByRule ? 0 : getPlatformPriceFromExcel(acc, platforms);
          if (!isOwnerCoveredByRule && effectiveRule && effectiveRule.mode === 'custom_price' && Number(effectiveRule.custom_amount) > 0) {
              price = Number(effectiveRule.custom_amount);
          }
          totalSum += price;
        });

        claudeWorkspaceDue.forEach(cu => {
          const planLabel = String(cu.plan_name || 'CLAUDE PERSONAL').trim().toUpperCase();
          billedServicesList.push(`${planLabel} (${cu.username || 'PERSONAL'})`);
          totalSum += Number(cu.monthly_price || 0);
        });

        // Apply combo discount in automatic charging notice ONLY if accounts share the same expiration cycle (excluding custom_price agreements)
        const imminentRenewals = targetAccounts.filter(({ acc, rule }) => {
            const effectiveRule = rule || findMatchingCustomRule(customRules, acc.Streaming || '', acc.correo || acc.Correo || '');
            if (effectiveRule && effectiveRule.mode === 'custom_price') return false;
            const expDate = getJsDateFromExcel(acc.deben || acc.vencimiento);
            if (!expDate) return false;
            const diffDays = Math.floor((expDate - today) / (1000 * 60 * 60 * 24));
            return diffDays <= 1;
        });
        if (totalSum > 0 && imminentRenewals.length > 1) {
            const discount = (imminentRenewals.length - 1) * 1000;
            totalSum -= discount;
        }

        if (totalSum > 0) {
          let appliedCredit = 0;
          let netTotal = totalSum;
          try {
              const { getAvailableCredit } = require('./services/customerCreditsService');
              const creditInfo = await getAvailableCredit(r.phone || dest);
              if (creditInfo && creditInfo.totalAvailable > 0) {
                  appliedCredit = Math.min(totalSum, creditInfo.totalAvailable);
                  netTotal = Math.max(0, totalSum - appliedCredit);
              }
          } catch (credErr) {
              console.warn('[Billing Auto] Error consultando saldo a favor:', credErr.message);
          }

          if (appliedCredit > 0) {
              if (netTotal === 0) {
                  totalText = `\n\n*Subtotal:* $${totalSum.toLocaleString('es-CO')} COP\n*Saldo a favor aplicado:* -$${appliedCredit.toLocaleString('es-CO')} COP 🎁\n*Total neto a transferir:* $0 COP ✅\n\n¡Tu saldo a favor cubre el 100% de esta renovación! Escríbenos aquí para confirmarla sin transferir nada. 🎉`;
              } else {
                  totalText = `\n\n*Subtotal:* $${totalSum.toLocaleString('es-CO')} COP\n*Saldo a favor aplicado:* -$${appliedCredit.toLocaleString('es-CO')} COP 🎁\n*Total neto a transferir:* $${netTotal.toLocaleString('es-CO')} COP 💰\n*Medio de Pago:* Llave Bre-V: \`0087387259\` 🔑 (Entrega inmediata ⚡)`;
              }
          } else {
              totalText = `\n\n*Total a transferir:* $${totalSum.toLocaleString('es-CO')} COP 💰\n*Medio de Pago:* Llave Bre-V: \`0087387259\` 🔑 (Entrega inmediata ⚡)`;
          }
          if (billedServicesList.length > 0) {
              const uniqueBilled = Array.from(new Set(billedServicesList));
              servicesToPrint = uniqueBilled.join(', ');
          }
        }
      }
    } catch (calcErr) {
      console.error("[Billing Auto] Error calculating total for initial message:", calcErr.message);
    }

    try {
        const { checkBeforeProactiveSend } = require('./services/contactDeliveryGuardService');
        const deliverCheck = await checkBeforeProactiveSend(client, r.phone || dest, { customerName: r.name });
        if (!deliverCheck.allowed) {
            if (deliverCheck.status === 'undeliverable_blocked') {
                const greetingFn310 = greetingVariants[exitosos % greetingVariants.length];
                const fallbackMsg310 = `${greetingFn310(r.name, vencimientoTxt)}\n\nServicio(s): ${servicesToPrint}${totalText}\n\nTe escribimos desde nuestra línea alterna porque no recibiste nuestros avisos en la línea principal. Por favor confírmanos si deseas renovar o cancelar. ¡Gracias por preferirnos!`;
                const res310 = await trySendVia310Line(r.phone || dest, fallbackMsg310);
                if (res310.success) {
                    console.log(`[Billing Fallback 310] ✅ Cobro enviado por línea 310 a ${r.name} (${r.phone}) -> ${res310.targetJid || 'ok'}`);
                    exitosos++;
                    try { recordBillingSentToday(r.phone); } catch (_) {}
                    await new Promise(resolve => setTimeout(resolve, 4000));
                    continue;
                }
                console.warn(`[Billing Fallback 310] ⚠️ Falló envío por 310 a ${r.name} (${r.phone}): ${res310.reason}`);
            }
            console.log(`[Billing Anti-Ban] 🛑 Omitido cobro a ${r.name} (${r.phone}): ${deliverCheck.reason}`);
            continue;
        }

        // Opt-out automático: si el cliente dijo "no quiero renovar" / "no me escriban" / "no me cobren" en los últimos 14 días
        try {
            const { pool, getInboundRepliesByPhone } = require('./database');
            await pool.query(`
                CREATE TABLE IF NOT EXISTS billing_opt_outs (
                    phone VARCHAR(32) NOT NULL PRIMARY KEY,
                    reason VARCHAR(200) NULL,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
            `);
            const optTail = String(r.phone || '').replace(/\D/g, '').slice(-10);
            if (optTail.length === 10) {
                const [optRows] = await pool.query('SELECT phone, reason FROM billing_opt_outs WHERE phone LIKE ? LIMIT 1', [`%${optTail}`]);
                if (optRows && optRows.length > 0) {
                    console.log(`[Billing Opt-Out] ⏭️ Omitido cobro a ${r.name} (${r.phone}): opt-out activo (${optRows[0].reason || 'previo'}).`);
                    continue;
                }
                const since14d = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
                const recentReplies = await getInboundRepliesByPhone(r.phone, since14d, 10);
                const optOutRegex = /\b(no\s+quiero\s+renovar|no\s+me\s+escrib[ae]n?|dejen?\s+de\s+escribir|no\s+me\s+cobr[ae]n?|no\s+voy\s+a\s+renovar|no\s+gracias\s+no\s+quiero)\b/i;
                const matchedOptOut = (recentReplies || []).find(m => optOutRegex.test(String(m.body || '')));
                if (matchedOptOut) {
                    const reasonTxt = String(matchedOptOut.body || '').slice(0, 180);
                    await pool.query(
                        'INSERT IGNORE INTO billing_opt_outs (phone, reason) VALUES (?, ?)',
                        [String(r.phone).replace(/\D/g, ''), reasonTxt]
                    ).catch(() => {});
                    console.log(`[Billing Opt-Out] 🛑 Cliente ${r.name} (${r.phone}) marcado opt-out automáticamente por: "${reasonTxt.slice(0, 60)}"`);
                    continue;
                }
            }
        } catch (optErr) {
            console.warn('[Billing Opt-Out] Warning verificando opt-out:', optErr.message);
        }

        // Si el cliente ya tiene un hilo único @lid activo en chats, enviar directamente a ese @lid
        // para evitar crear sesiones Signal paralelas @c.us que producen "Esperando mensaje. Esto puede tomar tiempo".
        let preferredSendJid = dest;
        let resolvedLidJid = null;
        try {
            const { pool } = require('./database');
            const cleanDigits = String(r.phone || '').replace(/\D/g, '');
            const [chatRows] = await pool.query(
                `SELECT chat_id FROM chats
                 WHERE (customer_phone = ? OR customer_phone = ?)
                   AND chat_id LIKE '%@lid'
                 ORDER BY last_message_time DESC
                 LIMIT 2`,
                [cleanDigits, cleanDigits.startsWith('57') ? cleanDigits.slice(2) : `57${cleanDigits}`]
            );
            if (chatRows && chatRows.length === 1 && chatRows[0].chat_id) {
                resolvedLidJid = chatRows[0].chat_id;
                preferredSendJid = resolvedLidJid;
            }
        } catch (_) {}

        const greetingFn = greetingVariants[exitosos % greetingVariants.length];
        const customMessage = `${greetingFn(r.name, vencimientoTxt)}\n\nServicio(s): ${servicesToPrint}${totalText}\n\nEscribe *3* en este chat para conocer el desglose detallado (precios, combos y correos) o ver otros medios. ¡Gracias por preferirnos!`;
        const sendResult = await safeSend(null, customMessage, preferredSendJid, client);
        if (!sendResult) {
            consecutiveFailures++;
            console.warn(`[Billing Anti-Ban] ⚠️ Envío fallido/timeout para ${r.phone} (fallos seguidos: ${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}).`);
            if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
                console.error(`🛑 [Auto-Billing Circuit-Breaker] ${consecutiveFailures} fallos consecutivos de envío. Abortando lote tras ${exitosos} cobro(s) exitoso(s) para proteger la línea.`);
                break;
            }
            await new Promise(resolve => setTimeout(resolve, 15000));
            continue;
        }
        consecutiveFailures = 0;

        if (userStates) {
            const st = userStates.get(dest);
            const stateStr = (typeof st === 'object') ? st.state : st;
            if (stateStr === 'waiting_human') {
                userStates.delete(dest);
                console.log(`[Auto-Billing] Cleared waiting_human state for ${dest} to allow automated interactions.`);
            }

            const cobroStateObj = {
                state: 'awaiting_payment_confirmation',
                total: totalSum || 0,
                isRenewal: true,
                items: (targetAccounts || []).map(t => (t && t.acc) ? t.acc : t),
                timestamp: Date.now(),
                realPhone: r.phone
            };

            userStates.set(dest, cobroStateObj);
            console.log(`[Auto-Billing] Persisted cobro total $${totalSum} for ${dest} in userStates.`);

            // Sincronizar también con el JID tipo LID (@lid) si este cliente se comunica por privacidad LID
            if (resolvedLidJid) {
                userStates.set(resolvedLidJid, cobroStateObj);
                console.log(`[Auto-Billing] Synchronized cobro state to LID chat: ${resolvedLidJid}`);
            }
        }
        exitosos++;
        if (p10) {
            sentTodaySet.add(p10);
            saveBillingSentTodaySet(todayIso, sentTodaySet);
        }
    } catch(e) {
        consecutiveFailures++;
        console.error(`[Billing] Error enviando cobro a ${dest} (fallos seguidos: ${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}):`, e.message);
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            console.error(`🛑 [Auto-Billing Circuit-Breaker] Abortando lote por ${consecutiveFailures} errores consecutivos.`);
            break;
        }
    }

    // Ritmo humano anti-ban en rondas de ~30 minutos:
    // - Entre cada cobro de la ronda: 20 a 45 s aleatorios (~5–7 min por ronda de 10).
    // - Al completar cada ronda de 10 cobros: pausa aleatoria de 22 a 28 min (total ~30 min por ronda).
    if (exitosos > 0 && exitosos % 10 === 0) {
        const batchCooldownMs = Math.round((22 + Math.random() * 6) * 60 * 1000);
        const minsLabel = (batchCooldownMs / 60000).toFixed(1);
        saveBillingRunState({
            date: todayIso,
            active: true,
            totalRecords: Array.isArray(records) ? records.length : 0,
            sentInRun: exitosos,
            nextResumeAt: Date.now() + batchCooldownMs
        });
        console.log(`🛡️ [Billing Anti-Ban] Ronda de ${exitosos} cobros completada. Siguiente ronda en ~${minsLabel} min (aleatorio dentro de la media hora)...`);
        await new Promise(resolve => setTimeout(resolve, batchCooldownMs));
    } else {
        saveBillingRunState({
            date: todayIso,
            active: true,
            totalRecords: Array.isArray(records) ? records.length : 0,
            sentInRun: exitosos,
            nextResumeAt: Date.now() + 30000
        });
        const humanDelayMs = 20000 + Math.floor(Math.random() * 25000);
        await new Promise(resolve => setTimeout(resolve, humanDelayMs));
    }
  }
  saveBillingRunState({
    date: todayIso,
    active: false,
    totalRecords: Array.isArray(records) ? records.length : 0,
    sentInRun: exitosos,
    completedAt: new Date().toISOString()
  });
  return exitosos;
}

async function handleCobrosParser(message, userId, userStates, pendingConfirmations) {
  // Obtener todo el texto que va después de la llamada al bot
  const bodyText = message.body || '';
  let payload = '';
  
  if (bodyText.includes(':')) {
    payload = bodyText.substring(bodyText.indexOf(':') + 1);
  } else {
    const commandRegex = /^@bot\s+(cobra\s+estos|porfa\s+haz\s+los\s+cobros\s+para\s+hoy\s+de|haz\s+los\s+cobros\s+de)\s*/i;
    payload = bodyText.replace(commandRegex, '');
  }

  const lines = payload.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  const parsedLines = [];
  
  for (let line of lines) {
    line = line.replace(/\t/g, ' ').trim();
    line = line.replace(/^[\*\-\•]\s*/, '').trim();
    
    let name = '';
    let phone = '';

    const telIndicatorRegex = /(?:tel|celular|telefono|teléfono):\s*(\d+)/i;
    const telMatch = line.match(telIndicatorRegex);
    
    if (telMatch) {
      phone = telMatch[1].trim();
      const namePart = line.split(telIndicatorRegex)[0].replace(/[\-,\s]+$/, '').trim();
      name = namePart;
    } else {
      const parts = line.includes(',') ? line.split(',') : line.split('-');
      name = (parts[0] || '').trim();
      const rest = (parts.slice(1).join(',') || '').trim();
      phone = (rest.match(/\d+/g) || []).join('');
    }

    if (name && phone) {
      if (!phone.startsWith('57') && !phone.startsWith('52')) {
        if (phone.length === 10) phone = '57' + phone;
      }
      parsedLines.push({ name, phone });
    }
  }

  if (parsedLines.length === 0) {
    await safeSend(message, '🤖 No pude parsear ninguna línea de números de la lista. Verifica el formato e intenta nuevamente.', userId);
    return;
  }

  // Si no hay parámetro de ejecución o es análisis
  const finalRecords = [];
  const skippedList = [];

  for (const { name, phone } of parsedLines) {
    const destId = phone + '@c.us';
    const currentState = userStates ? userStates.get(destId) : null;
    const stateStr = (typeof currentState === 'object') ? currentState.state : currentState;

    if (stateStr === 'waiting_admin_confirmation') {
      skippedList.push({ name, phone, reason: `Actividad o pago en proceso (${stateStr})` });
      continue;
    }

    const { getAccountsByPhone } = require('./apiService');
    const userAccounts = await getAccountsByPhone(phone, name);

    if (!userAccounts || userAccounts.length === 0) {
      skippedList.push({ name, phone, reason: 'Sin servicios registrados en la base de datos' });
      continue;
    }

    finalRecords.push({
      name: userAccounts[0].Nombre || name,
      phone,
      services: userAccounts.map(a => a.Streaming || a.streaming || 'Servicio')
    });
  }

  let report = `📋 *REPORTE DE COBROS MANUALES DETECTADOS*\n\n`;
  report += `✅ *Cuentas a cobrar (${finalRecords.length}):*\n`;
  finalRecords.forEach(r => {
    report += `• ${r.name} - Tel: ${r.phone} (${r.services.join(', ')})\n`;
  });

  if (skippedList.length > 0) {
    report += `\n⚠️ *Omitidos de seguridad (${skippedList.length}):*\n`;
    skippedList.forEach(s => {
      report += `• ${s.name} - Tel: ${s.phone} (${s.reason})\n`;
    });
  }

  report += `\n¿Deseas enviar los cobros a estas cuentas ahora mismo?\nResponde *@bot confirmar cobros* para proceder o *@bot cancelar cobros* para anular.`;

  pendingConfirmations.set(userId, {
    timestamp: Date.now(),
    records: finalRecords
  });
  if (userStates) {
    userStates.set(userId, { state: 'awaiting_cobros_confirmation', timestamp: Date.now() });
  }

  await safeSend(message, report, userId);
}

async function handleAwaitingCobrosConfirmation(message, userId, userStates, pendingConfirmations, client = null) {
  const activeClient = client || (message && message._client) || null;
  const text = (message.body || '').replace(/[`*_~]/g, '').toLowerCase().replace(/^[@!]bot\s+/i, '').trim();
  const pendingData = pendingConfirmations.get(userId);

  const clearConfirmState = () => {
    pendingConfirmations.delete(userId);
    if (userStates && userStates.get(userId)?.state === 'awaiting_cobros_confirmation') {
      userStates.delete(userId);
    }
  };

  if (!pendingData) {
    clearConfirmState();
    const rawMsgBody = String((message && message.body) || '').toLowerCase();
    const isGroupChat = String(userId || '').includes('@g.us');
    const hasExplicitCall = /[@!]bot\b/i.test(rawMsgBody);
    if (isGroupChat && !hasExplicitCall) {
      return;
    }
    await safeSend(message, '🤖 No hay cobros pendientes para confirmar.', userId, activeClient);
    return;
  }

  const isCancelOption = text === 'no' || /\b(cancelar|cancela|anular|anula)\b/i.test(text);
  const isForceOption = !isCancelOption && (text === '2' || /\b(forzar|force|repetir|reintentar|todos)\b/i.test(text));
  const isConfirmOption = !isCancelOption && (isForceOption || text === '1' || /\b(confirmar|confirma|aprobar|aprueba|enviar|envia|envía)\b/i.test(text) || text === 'si' || text === 'sí');

  if (isConfirmOption) {
    const { records } = pendingData;
    clearConfirmState();
    const forceResend = isForceOption;

    const modeLabel = forceResend ? ' _(re-cobrando a TODOS por 2ª vez hoy)_' : ' _(solo pendientes de hoy, sin repetir)_';
    await safeSend(message, `🚀 *Iniciando envío de cobros confirmados...*${modeLabel}`, userId, activeClient);

    const exitosos = await sendBulkCharges(activeClient, records, userId, userStates, { forceResend });

    await safeSend(message, `🤖 He finalizado el proceso.\n- Lista evaluada: ${records.length}\n- Enviados con éxito: ${exitosos}\n- Omitidos (ya cobrados hoy) / fallidos: ${records.length - exitosos}`, userId, activeClient);
  } else if (isCancelOption) {
    clearConfirmState();
    await safeSend(message, '🤖 Operación cancelada. No se enviaron cobros.', userId, activeClient);
  } else {
    await safeSend(message, '🤖 Responde *1* para cobrar solo a los pendientes, *2* para volver a cobrar a todos hoy, o *cancelar* para anular.', userId, activeClient);
  }
}

async function handleAutoCobros(message, userId, userStates, pendingConfirmations, client) {
  try {
    const { fetchCustomersData } = require('./apiService');
    const clientes = await fetchCustomersData();
    
    const today = getTodayInBogota();
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);
    
    let records = [];
    const { updateExcelData } = require('./apiService');
    
    for (const account of clientes) {
      let isTargetDate = false;
      let accountDate = null;
      let diffDays = 0;
      
      const clientDueDate = account.deben || account.Deben || account.Columna4;
      accountDate = getJsDateFromExcel(clientDueDate);

      if (accountDate) {
        if (accountDate.getTime() <= tomorrow.getTime()) {
           isTargetDate = true;
        }
        const diffTime = today.getTime() - accountDate.getTime();
        diffDays = Math.floor(diffTime / (1000 * 3600 * 24));
      }
      
      if (isTargetDate && account.numero) {
        let phone = account.numero.toString().replace(/\D/g, '');
        if (!phone.startsWith('57')) {
          if (phone.length === 10) phone = '57' + phone;
        }
        
        const destId = phone + '@c.us';
        const currentState = userStates.get(destId);
        const stateStr = (typeof currentState === 'object') ? currentState.state : currentState;

        let observacion = (account.observaciones || '').toString().trim();
        let dateStr = accountDate ? accountDate.toLocaleDateString('es-ES') : '';
        if (accountDate && accountDate.getTime() === tomorrow.getTime()) {
            dateStr = "MAÑANA";
        }

        // LÓGICA DE SUSPENSIÓN (CORTAR)
        let wasSuspendedNow = false;
        const isAlreadyHandled = [
            'cortado', 'cancelado', 'no renovo', 'no renovó', 'retirado', 'baja', 'casilla virgen', 'libre'
        ].some(keyword => observacion.toLowerCase().includes(keyword));

        const obsWithoutSystemDates = observacion
            .toLowerCase()
            .replace(/\b\d{4}[\/-]\d{1,2}[\/-]\d{1,2}\b/g, ' ')
            .replace(/\b\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}\b/g, ' ')
            .replace(/\$\s*\d[\d.,]*/g, ' ');

        const isPaymentPromise = [
            'paga el', 'pagara el', 'pagará el', 'cancela el', 'cancelará el',
            'esperar', 'acuerdo', 'promesa', 'convenio', 'hasta el', 'hablar con',
            'lunes', 'martes', 'miercoles', 'miércoles', 'jueves', 'viernes', 'sabado', 'sábado', 'domingo',
            'quincena', 'fin de mes'
        ].some(keyword => obsWithoutSystemDates.includes(keyword)) ||
            /\b(?:paga|pagar[aá]|cancela|cancelar[aá]|consigna|transfiere|abona|hasta\s+el|para\s+el|el\s+d[ií]a)\s+(?:el\s+)?(?:0?[1-9]|[12]\d|3[01])\b/i.test(obsWithoutSystemDates);

        if (diffDays >= 3 && diffDays <= 15 && !observacion.toLowerCase().includes('cortar') && !isAlreadyHandled && !isPaymentPromise) {
            observacion = observacion ? observacion + " - cortar" : "cortar";
            if (account.rowNumber) {
                updateExcelData(account.rowNumber, { "observaciones": observacion })
                    .then(() => console.log(`[SUSPENSIÓN] Se agregó 'cortar' a fila ${account.rowNumber} (${account.Nombre}) por >3 días de mora.`))
                    .catch(err => console.error(`Error auto-suspendiendo fila ${account.rowNumber}:`, err.message));
                wasSuspendedNow = true;
            }
        }

        // --- FILTRO DE SEGURIDAD ---
        if (stateStr === 'waiting_admin_confirmation') {
          records.push({ 
            name: account.Nombre || 'Cliente', 
            phone, 
            service: account.Streaming || 'Servicio',
            dateStr,
            observacion: `Ya hay actividad o pago en este chat (${stateStr}).`,
            isSkip: true
          });
          continue;
        }
        
        records.push({ 
          name: account.Nombre || 'Cliente', 
          phone, 
          service: account.Streaming || 'Servicio',
          dateStr,
          observacion,
          wasSuspendedNow // Bandera para enviar mensaje de corte hoy
        });
      }
    }

    // Incluir suscripciones de Claude Personal (MariaDB claude_workspace_users)
    try {
      const { pool } = require('./database');
      const [claudeRows] = await pool.query(
        `SELECT id, username, display_name, phone, plan_name, monthly_price, status, expires_at, notes
         FROM claude_workspace_users
         WHERE status IN ('active', 'expired')
           AND monthly_price > 0
           AND phone IS NOT NULL
           AND TRIM(phone) <> ''
           AND expires_at IS NOT NULL
           AND LOWER(COALESCE(plan_name, '')) NOT LIKE '%demo%'`
      );
      for (const cu of (claudeRows || [])) {
        const expDateRaw = cu.expires_at ? new Date(cu.expires_at) : null;
        if (!expDateRaw || isNaN(expDateRaw.getTime())) continue;
        const expIso = getBogotaTodayIso(expDateRaw.getTime());
        const accountDate = getJsDateFromExcel(expIso);
        if (!accountDate || accountDate.getTime() > tomorrow.getTime()) continue;

        let phone = String(cu.phone || '').replace(/\D/g, '');
        if (!phone) continue;
        if (!phone.startsWith('57') && phone.length === 10) phone = '57' + phone;

        const obsText = String(cu.notes || '').trim();
        const obsLower = obsText.toLowerCase();
        const isAlreadyHandled = [
          'cortado', 'cancelado', 'no renovo', 'no renovó', 'retirado', 'baja', 'casilla virgen', 'libre'
        ].some(keyword => obsLower.includes(keyword));
        if (isAlreadyHandled) continue;

        const destId = phone + '@c.us';
        const currentState = userStates.get(destId);
        const stateStr = (typeof currentState === 'object') ? currentState.state : currentState;

        let dateStr = accountDate.toLocaleDateString('es-ES');
        if (accountDate.getTime() === tomorrow.getTime()) {
          dateStr = "MAÑANA";
        }
        const planLabel = String(cu.plan_name || 'Claude Personal').trim();
        const serviceLabel = `${planLabel} (${cu.username || 'Claude Personal'})`;

        if (stateStr === 'waiting_admin_confirmation') {
          records.push({
            name: cu.display_name || cu.username || 'Cliente',
            phone,
            service: serviceLabel,
            dateStr,
            observacion: `Ya hay actividad o pago en este chat (${stateStr}).`,
            isSkip: true,
            isClaudeWorkspace: true,
            monthlyPrice: Number(cu.monthly_price || 0),
            claudeUserId: cu.id
          });
          continue;
        }

        records.push({
          name: cu.display_name || cu.username || 'Cliente',
          phone,
          service: serviceLabel,
          dateStr,
          observacion: obsText,
          wasSuspendedNow: false,
          isClaudeWorkspace: true,
          monthlyPrice: Number(cu.monthly_price || 0),
          claudeUserId: cu.id
        });
      }
    } catch (claudeErr) {
      console.warn('[Auto-Billing] Error consultando claude_workspace_users:', claudeErr.message);
    }

    if (records.length === 0) {
      await safeSend(message, '🤖 Revisé la base de datos y no encontré cobros pendientes para hoy o fechas anteriores en la columna "deben".', userId, client);
      return;
    }

    const toChargeUsers = new Map();
    const toReviewUsers = new Map();
    const toNotifyAdminUsers = new Map();
    const toSuspendUsers = new Map();
    
    records.forEach(r => {
      if (r.isSkip) {
        if (!toNotifyAdminUsers.has(r.phone)) {
            toNotifyAdminUsers.set(r.phone, { name: r.name, phone: r.phone, services: [], reason: r.observacion });
        }
        toNotifyAdminUsers.get(r.phone).services.push(r.service);
        return;
      }

      if (r.wasSuspendedNow) {
          if (!toSuspendUsers.has(r.phone)) {
              toSuspendUsers.set(r.phone, { name: r.name, phone: r.phone, services: [] });
          }
          toSuspendUsers.get(r.phone).services.push(r.service);
          return;
      }

      const lowerObs = r.observacion ? r.observacion.toLowerCase() : '';
      const isAlreadyResolvedObs = ['cortado', 'cancelado', 'no renovo', 'no renovó', 'retirado', 'baja', 'casilla virgen', 'libre'].some(k => lowerObs.includes(k));
      const hasCorte = !isAlreadyResolvedObs && (lowerObs.includes('cortar') || lowerObs.includes('corte'));
      
      if (r.observacion && hasCorte) {
         // Va a revisión manual, SÓLO este servicio específico
         if (!toReviewUsers.has(r.phone)) {
           toReviewUsers.set(r.phone, { name: r.name, phone: r.phone, services: [] });
         }
         toReviewUsers.get(r.phone).services.push(`${r.service} (Nota: ${r.observacion})`);
      } else {
         // Va a cobrar (incluso si hay notas, si no son de corte, se adjuntan)
         if (!toChargeUsers.has(r.phone)) {
           toChargeUsers.set(r.phone, { name: r.name, phone: r.phone, services: [], date: r.dateStr });
         }
         let serviceDisplay = r.service;
         if (r.observacion) {
           serviceDisplay += ` (Nota del asesor: ${r.observacion})`;
         }
         toChargeUsers.get(r.phone).services.push(serviceDisplay);
      }
    });

    const toCharge = Array.from(toChargeUsers.values());
    const toReview = Array.from(toReviewUsers.values());
    const toNotify = Array.from(toNotifyAdminUsers.values());
    const toSuspend = Array.from(toSuspendUsers.values());

    if (toCharge.length === 0 && toReview.length === 0 && toNotify.length === 0 && toSuspend.length === 0) {
      await safeSend(message, '🤖 No se encontraron cobros, revisiones ni pagos pendientes para procesar.', userId, client);
      return;
    }

    const forceResend = /\b(forzar|force|repetir)\b/i.test(String(message?.body || ''));
    if (!forceResend && !message?.isScheduledCron && toCharge.length > 0 && pendingConfirmations && typeof pendingConfirmations.set === 'function') {
      const todayIso = getBogotaTodayIso();
      const sentTodaySet = loadBillingSentTodaySet(todayIso);
      const alreadyBilledCount = toCharge.filter(r => hasClientBeenBilledToday(r.phone, userStates, todayIso, sentTodaySet)).length;
      if (alreadyBilledCount > 0) {
        const pendingCount = toCharge.length - alreadyBilledCount;
        pendingConfirmations.set(userId, {
          timestamp: Date.now(),
          records: toCharge,
          alreadyBilledCount,
          pendingCount
        });
        if (userStates) {
          userStates.set(userId, { state: 'awaiting_cobros_confirmation', timestamp: Date.now() });
        }
        const promptMsg = `⚠️ *YA SE ENVIARON COBROS HOY (${todayIso})*\n\n` +
          `De **${toCharge.length}** cliente(s) en la lista de cobro:\n` +
          `• Ya cobrados hoy: **${alreadyBilledCount}**\n` +
          `• Pendientes por cobrar hoy: **${pendingCount}**\n\n` +
          `¿Qué deseas hacer?\n` +
          `1️⃣ Responde *1* (o \`@bot confirmar cobros\`) → Cobrar **solo a los ${pendingCount} pendiente(s)** (sin repetir).\n` +
          `2️⃣ Responde *2* (o \`@bot confirmar cobros forzar\`) → Volver a cobrar a **TODOS (${toCharge.length})** por segunda vez hoy.\n` +
          `❌ Responde *@bot cancelar cobros* para cancelar.`;
        await safeSend(message, promptMsg, userId, client);
        return;
      }
    }

    // AVISAR QUE INICIAMOS
    await safeSend(message, `🤖 *PROCESO AUTOMÁTICO DE COBROS INICIADO*\n\nHe encontrado ${toCharge.length} para cobrar, ${toSuspend.length} para corte inminente, ${toReview.length} para revisión y ${toNotify.length} con pagos/actividad pendiente. Procedo con el envío...`, userId, client);

    // EJECUCIÓN DIRECTA
    let exitosos = 0;
    if (toCharge.length > 0) {
        exitosos = await sendBulkCharges(client || message._client, toCharge, userId, userStates, { forceResend });
    }
    
    // ENVIAR AVISO DE CORTE
    let exitososCorte = 0;
    for (const r of toSuspend) {
        if (isBotSleepingFromDisk()) {
            console.warn('⏸️ [Auto-Billing] Bot en pausa (bot_sleep_state.json). Deteniendo avisos de corte restantes.');
            break;
        }
        try {
            const activeCl = client || (message && message._client);
            const { checkBeforeProactiveSend } = require('./services/contactDeliveryGuardService');
            const suspendMsg = `⚠️ *AVISO DE CORTE INMINENTE* ⚠️\n\nHola ${r.name}, te informamos que por falta de respuesta, tus cuentas de *${r.services.join(', ')}* serán suspendidas el día de hoy a menos de que envíes el comprobante de pago en el transcurso del día.\n\nPor favor envíanos tu comprobante lo antes posible para evitar la interrupción del servicio.`;
            const deliverCheck = await checkBeforeProactiveSend(activeCl, r.phone, { customerName: r.name });
            if (!deliverCheck.allowed) {
                if (deliverCheck.status === 'undeliverable_blocked') {
                    const res310 = await trySendVia310Line(r.phone, `${suspendMsg}\n\n_(Te escribimos desde nuestra línea alterna porque la principal no registró entrega.)_`);
                    if (res310.success) {
                        console.log(`[Billing Fallback 310] ✅ Aviso de corte enviado por línea 310 a ${r.name} (${r.phone})`);
                        exitososCorte++;
                        await new Promise(res => setTimeout(res, 1500));
                        continue;
                    }
                    console.warn(`[Billing Fallback 310] ⚠️ Falló aviso de corte por 310 a ${r.name} (${r.phone}): ${res310.reason}`);
                }
                console.log(`[Billing Anti-Ban] 🛑 Omitido aviso de corte a ${r.name} (${r.phone}): ${deliverCheck.reason}`);
                continue;
            }
            const destId = r.phone + '@c.us';
            await safeSend(null, suspendMsg, destId, activeCl);
            exitososCorte++;
            await new Promise(res => setTimeout(res, 1000));
        } catch (e) {
            console.error(`Error enviando aviso de corte a ${r.phone}:`, e);
        }
    }

    // CREAR TICKETS EN MARIADB PARA TODOS LOS CLIENTES DE CORTE (Avisos de hoy y revisiones pendientes)
    const allCutoffClients = [...toSuspend, ...toReview];
    if (allCutoffClients.length > 0) {
        try {
            const { pool } = require('./database');
            for (const r of allCutoffClients) {
                const cleanP = String(r.phone || '').replace(/\D/g, '');
                const last10 = cleanP.slice(-10);
                const destId = (cleanP.length === 10 ? '57' + cleanP : cleanP) + '@c.us';

                // 1. Verificar si ya fue resuelto previamente en resolved_tickets_log o userStates
                let wasRecentlyResolved = false;
                try {
                    const [resolvedRows] = await pool.query(
                        `SELECT id, resolvedAt FROM resolved_tickets_log 
                         WHERE (phone = ? OR phone LIKE ?) 
                         ORDER BY resolvedAt DESC LIMIT 1`,
                        [cleanP, `%${last10}%`]
                    );
                    if (resolvedRows && resolvedRows.length > 0 && resolvedRows[0].resolvedAt) {
                        const resTime = new Date(resolvedRows[0].resolvedAt).getTime();
                        // Verificar si el cliente ha enviado algún mensaje entrante DESPUÉS de la resolución
                        const [msgsAfter] = await pool.query(
                            `SELECT id FROM messages 
                             WHERE (chat_id = ? OR chat_id LIKE ?) 
                               AND is_from_me = 0 
                               AND created_at > ? 
                             LIMIT 1`,
                            [destId, `%${last10}%`, new Date(resTime)]
                        );
                        if (!msgsAfter || msgsAfter.length === 0) {
                            wasRecentlyResolved = true;
                        }
                    }
                } catch (chkErr) {
                    console.warn('[Auto-Billing] Advertencia verificando resolved_tickets_log:', chkErr.message);
                }

                // 2. Verificar en userStates si ya está marcado como resolved y el cliente no ha vuelto a escribir
                if (userStates) {
                    const st = userStates.get(destId) || userStates.get(last10 + '@c.us') || {};
                    if (st.state === 'resolved' && st.resolvedAt) {
                        const lastMsg = st.lastMessageTime || 0;
                        if (lastMsg <= st.resolvedAt) {
                            wasRecentlyResolved = true;
                        }
                    }
                }

                if (wasRecentlyResolved) {
                    console.log(`[Auto-Billing] Omitiendo re-creación de ticket de corte para ${r.name} (${cleanP}) — Ya resuelto previamente por asesor y sin mensajes nuevos del cliente.`);
                    continue;
                }

                await pool.query(
                    'INSERT IGNORE INTO chats (chat_id, customer_phone, last_message_text, last_message_time) VALUES (?, ?, ?, NOW())',
                    [destId, r.phone, `Corte de Servicio: ${r.name}`]
                );
                await pool.query(
                    `INSERT INTO tickets (chat_id, title, description, status, priority) 
                     VALUES (?, ?, ?, 'open', 'high')
                     ON DUPLICATE KEY UPDATE status = 'open', priority = 'high'`,
                    [
                        destId,
                        `Corte de Servicio: ${r.name}`,
                        `Corte requerido por mora persistente (>3 días). Servicios: ${r.services.join(' | ')}`
                    ]
                );
                if (userStates) {
                    const st = userStates.get(destId) || {};
                    userStates.set(destId, {
                        ...st,
                        state: 'waiting_human',
                        category: 'Corte / Churn',
                        nombre: r.name,
                        churnPlatforms: r.services,
                        clientWaitingSince: Date.now()
                    });
                }
            }
        } catch (ticketErr) {
            console.error('Error creando tickets de corte en MariaDB:', ticketErr.message);
        }
    }

    let finalReport = `✅ *REPORTE DE EJECUCIÓN FINALIZADO*\n\n`;
    finalReport += `- Cobros enviados: ${exitosos}/${toCharge.length}\n`;
    finalReport += `- Avisos de corte enviados: ${exitososCorte}/${toSuspend.length}\n`;
    
    if (toSuspend.length > 0) {
      finalReport += `\n🚨 *CUENTAS MARCADAS PARA CORTE HOY:*\n`;
      toSuspend.forEach(r => {
        finalReport += `• ${r.name} - Tel: ${r.phone}\n  Servicios: ${r.services.join(', ')}\n`;
      });
    }

    if (toReview.length > 0) {
      finalReport += `\n⚠️ *PENDIENTES PARA REVISIÓN MANUAL (Cortes antiguos):*\n`;
      toReview.forEach(r => {
        finalReport += `• ${r.name} - Tel: ${r.phone}\n  Notas: ${r.services.join(' | ')}\n`;
      });
    }

    if (toNotify.length > 0) {
      finalReport += `\n📥 *PAGOS/CHATS POR VALIDAR (Bot saltó el cobro):*\n`;
      toNotify.forEach(r => {
        finalReport += `• ${r.name} - Tel: ${r.phone} (${r.services.join(', ')}) - Motivo: ${r.reason || 'Sin especificar'}\n`;
      });
    }

    finalReport += `\n_El bot ha terminado su tarea programada de la mañana._`;
    await safeSend(message, finalReport, userId, client);

  } catch (err) {
    console.error('Error calculando cobros automáticos:', err);
    await safeSend(message, 'Ocurrió un error al procesar los cobros automáticos. Intenta nuevamente.', userId, client);
  }
}

/**
 * Obtiene la información de identificación visual y comandos para el cliente (LID fix, WhatsApp username/pushname, teléfono real).
 */
async function getClientDisplayInfo(userId, client = null, message = null, stateData = null) {
  let contact = null;
  if (message && typeof message.getContact === 'function') {
    try { contact = await message.getContact(); } catch (e) { }
  }
  if (!contact && client && typeof client.getContactById === 'function') {
    try { contact = await client.getContactById(userId); } catch (e) { }
  }

  const rawDigits = (contact && contact.number) ? String(contact.number).replace(/\D/g, '') : String(userId || '').replace(/\D/g, '');
  const isLid = String(userId || '').includes('@lid') || (!rawDigits.startsWith('57') && rawDigits.length > 10) || rawDigits.length > 12;

  // 1. Nombre de contacto
  let name = (stateData && stateData.nombre && stateData.nombre !== 'Cliente' && stateData.nombre !== 'Cliente WhatsApp')
    ? stateData.nombre
    : ((contact && (contact.name || contact.pushname || contact.shortName)) || (message && message._data && message._data.notifyName) || '');

  // 2. Handle / pushname de WhatsApp (lo que el usuario tiene de @ o nombre público)
  let handle = (contact && (contact.pushname || contact.shortName)) || (message && message._data && message._data.notifyName) || '';
  if (handle) {
    handle = handle.trim().replace(/^@+/, '');
  }

  // 3. Teléfono real
  let resolvedPhone = null;
  if (stateData && stateData.realPhone) {
    resolvedPhone = String(stateData.realPhone).replace(/\D/g, '');
  }
  if (!resolvedPhone && !isLid && rawDigits.startsWith('57') && rawDigits.length <= 13) {
    resolvedPhone = rawDigits;
  }
  if (!resolvedPhone) {
    try {
      resolvedPhone = await resolveRealPhoneFromJid(userId, client, name);
    } catch (e) { }
  }
  if (resolvedPhone) {
    resolvedPhone = String(resolvedPhone).replace(/\D/g, '');
  }

  // 4. Etiqueta amigable para asesores (userTag)
  let userTag = '';
  const namePart = name ? `*${name}*` : '';
  const handlePart = (handle && handle.toLowerCase() !== (name || '').toLowerCase()) ? `@${handle}` : '';

  if (resolvedPhone) {
    if (namePart && handlePart) {
      userTag = `${namePart} (${handlePart} · +${resolvedPhone})`;
    } else if (namePart) {
      userTag = `${namePart} (+${resolvedPhone})`;
    } else if (handlePart) {
      userTag = `${handlePart} (+${resolvedPhone})`;
    } else {
      userTag = `+${resolvedPhone}`;
    }
  } else if (isLid) {
    if (namePart && handlePart) {
      userTag = `${namePart} (${handlePart} · LID: ${rawDigits})`;
    } else if (namePart || handle) {
      const showName = namePart || `*${handle}*`;
      userTag = `${showName} (@${(handle || rawDigits).replace(/^@/, '')} · LID: ${rawDigits})`;
    } else {
      userTag = `@${rawDigits}`;
    }
  } else {
    userTag = namePart ? `${namePart} (+${rawDigits})` : `+${rawDigits}`;
  }

  const primaryId = resolvedPhone || rawDigits;
  const secondaryId = (isLid && resolvedPhone && rawDigits !== resolvedPhone) ? rawDigits : null;

  return {
    contact,
    name,
    handle,
    resolvedPhone,
    rawDigits,
    isLid,
    userTag,
    primaryId,
    secondaryId
  };
}

module.exports = {
  safeSend,
  getPlatformPriceFromExcel,
  calculateInternationalPrice,
  processCheckCredentials,
  processCheckPrices,
  handleAutoCobros,
  handleCobrosParser,
  handleAwaitingCobrosConfirmation,
  adjustDurationToMatchAmount,
  checkPendingWebSaleForPhone,
  resolveRealPhoneFromJid,
  getClientDisplayInfo,
  isNameMatch,
  isStreamingMatch,
  extractPlatformFromText,
  getPendingBillingResumeState,
  saveBillingRunState
};