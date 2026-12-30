/**
 * Rutas de gestión de tickets, métricas de agentes e ingeniería/coaching.
 * Extraídas de index.js siguiendo el patrón Strangler Fig.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const { pool } = require('../database');

const ROOT_DIR = path.resolve(__dirname, '..');
const { getQueuePosition } = require('../supportScheduleService');
const { getAccountsByPhone, fetchRawData, updateExcelData, getJsDateFromExcel, getTodayInBogota } = require('../apiService');
const { resolveRealPhoneFromJid } = require('../billingService');
const { saveLidPhoneMapping } = require('../database');
const { searchContactByPhone } = require('../googleContactsService');

function registerAdminTicketRoutes(app, ctx = {}) {
    const {
        getClient,
        userStates,
        saveUserStates,
        findUserStateKeys,
        resolveClaimedTimestamp,
        isAdminAuthorized,
        updateAiTicketsClassification,
        probablyFinishedTickets,
        aiTicketsSummaries,
        processIncomingMessage,
        activeProcessingUsers
    } = ctx;

    // Getter seguro para referencias directas a 'client' que se reasignan al reconectar WhatsApp
    const _getClientSafe = typeof getClient === 'function' ? getClient : () => null;
    void _getClientSafe;

app.get('/api/admin/tickets', async (req, res) => {
    try {
        // Run classification asynchronously in background
        updateAiTicketsClassification().catch(err => console.error("[AI Classification Async]", err));

        // Prevent resolved tickets from being automatically reopened during ticket list fetch
        const isTicketPermanentlyResolved = (st) => {
            if (!st || typeof st !== 'object') return false;
            if (st.state === 'resolved') return true;
            if (st.resolvedAt && (!st.lastMessageTime || st.resolvedAt >= st.lastMessageTime)) return true;
            return false;
        };

        const showAllChats = req.query.allChats === 'true';
        let targetEntries = [];

        const botWidUser = (getClient() && getClient().info && getClient().info.wid) ? getClient().info.wid.user : '3118587974';
        const isBotSender = (id) => {
            if (!id) return true;
            return id.includes('3118587974') || 
                   id.includes('269285859545110') || 
                   id.includes(':') || 
                   id.includes('@broadcast') || 
                   id.includes('@g.us') ||
                   (botWidUser && id.includes(botWidUser));
        };

        if (showAllChats) {
            let dbChats = [];
            try {
                const [rows] = await pool.query(`
                    SELECT chat_id, customer_phone, last_message_text, last_message_time 
                    FROM chats 
                    WHERE chat_id NOT LIKE '%3118587974%'
                      AND chat_id NOT LIKE '%269285859545110%'
                      AND chat_id NOT LIKE '%:%'
                      AND chat_id NOT LIKE '%@g.us'
                    ORDER BY last_message_time DESC 
                    LIMIT 150
                `);
                dbChats = rows;
            } catch (dbErr) {
                console.error("Error querying db chats:", dbErr.message);
            }

            targetEntries = dbChats.filter(row => !isBotSender(row.chat_id)).map(row => {
                const userId = row.chat_id;
                const state = userStates.get(userId) || { state: 'bot_active', lastMessage: row.last_message_text, lastMessageTime: row.last_message_time ? new Date(row.last_message_time).getTime() : null };
                return [userId, state];
            });
        } else {
            targetEntries = Array.from(userStates.entries()).map(([userId, state]) => {
                if (!state || isBotSender(userId)) return null;
                const stateStr = typeof state === 'object' ? state.state : state;
                const pendingStates = ['waiting_human', 'waiting_admin_confirmation'];
                if (!pendingStates.includes(stateStr)) return null;

                // Si el estado fue puesto por mensaje saliente del asesor (recordatorio/cobro manual)
                // y el cliente aun NO ha respondido (clientWaitingSince es null), SOLO se excluye si NO está asignado a un asesor
                // y tampoco tiene un mensaje reciente del cliente sin resolver.
                // Si ya está asignado a un asesor (state.agent), debe verse en "Mis Tickets" del asesor correspondiente.
                const hasRecentClientMsg = typeof state === 'object' && state.lastMessageTime && !String(state.lastMessage || '').startsWith('🤖');
                if (typeof state === 'object' && state.waiting_human_mode === 'advisor' && !state.clientWaitingSince && !state.agent && !hasRecentClientMsg) {
                    return null;
                }

                return [userId, state];
            }).filter(Boolean);
        }

        // 1. Obtener dump de contactos de WhatsApp Web en UNA sola llamada Puppeteer
        const contactMap = new Map();
        if (getClient() && getClient().pupPage) {
            try {
                const contacts = await Promise.race([
                    getClient().pupPage.evaluate(() => {
                        if (!window.Store || !window.Store.Contact) return [];
                        const all = window.Store.Contact._models || (window.Store.Contact.getModelsArray ? window.Store.Contact.getModelsArray() : []);
                        return all.map(c => {
                            const id = (c.id && (c.id._serialized || c.id.user || c.id)) || '';
                            const lid = (c.lid && (c.lid._serialized || c.lid.user || c.lid)) || '';
                            
                            let pn = '';
                            if (c.phoneNumber) pn = typeof c.phoneNumber === 'object' ? (c.phoneNumber.user || c.phoneNumber._serialized || '') : c.phoneNumber;
                            else if (c.pn) pn = typeof c.pn === 'object' ? (c.pn.user || c.pn._serialized || '') : c.pn;
                            else if (c.number) pn = c.number;
                            else if (c.formattedNumber) pn = c.formattedNumber;
                            else if (c.userid && !String(c.userid).includes('lid') && String(c.userid).length <= 12) pn = c.userid;
                            else if (c.__x_phoneNumber) pn = typeof c.__x_phoneNumber === 'object' ? (c.__x_phoneNumber.user || c.__x_phoneNumber._serialized || '') : c.__x_phoneNumber;
                            else if (c.__x_pn) pn = typeof c.__x_pn === 'object' ? (c.__x_pn.user || c.__x_pn._serialized || '') : c.__x_pn;
                            
                            if (!pn && window.Store.Lid && typeof window.Store.Lid.getPhoneNumber === 'function') {
                                try {
                                    const lidObj = c.lid || c.id;
                                    const resLid = window.Store.Lid.getPhoneNumber(lidObj);
                                    if (resLid) pn = typeof resLid === 'object' ? (resLid.user || resLid._serialized || '') : resLid;
                                } catch(e) {}
                            }

                            const name = c.name || c.pushname || c.shortName || '';
                            return { id, lid, pn: String(pn || ''), name };
                        });
                    }),
                    new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout contacts dump")), 2000))
                ]).catch(() => []);

                for (const c of contacts) {
                    const cleanLid = c.lid ? c.lid.split('@')[0].replace(/\D/g, '') : '';
                    const cleanId = c.id ? c.id.split('@')[0].replace(/\D/g, '') : '';
                    if (cleanLid) contactMap.set(cleanLid, c);
                    if (cleanId) contactMap.set(cleanId, c);
                }
            } catch(e) {}
        }

        // 2. Obtener datos de Excel en memoria UNA sola vez
        const { fetchRawData } = require('../apiService');
        const excelRows = await fetchRawData().catch(() => []);

        // 2.1 Sincronizar cuentas marcadas para "cortar" en Excel o con mora >= 3 días para que aparezcan SIEMPRE como tickets
        if (!showAllChats && Array.isArray(excelRows) && excelRows.length > 0) {
            const { getJsDateFromExcel, getTodayInBogota } = require('../apiService');
            const todayBogota = getTodayInBogota ? getTodayInBogota() : new Date();

            for (const row of excelRows) {
                const obs = String(row.observaciones || row.Observaciones || '').toLowerCase();
                const isAlreadyHandledObs = ['cortado', 'cancelado', 'no renovo', 'no renovó', 'retirado', 'baja', 'casilla virgen', 'libre'].some(k => obs.includes(k));
                const isExplicitCut = !isAlreadyHandledObs && (obs.includes('cortar') || obs.includes('corte'));

                // Verificar si tiene >= 3 días y <= 15 días de mora en columna 'deben' / 'vencimiento' sin promesa de pago
                let isOverdueCut = false;
                const clientDueDate = row.deben || row.Deben || row.Columna4 || row.vencimiento;
                if (clientDueDate && getJsDateFromExcel && !isAlreadyHandledObs) {
                    const jsDate = getJsDateFromExcel(clientDueDate);
                    if (jsDate && !isNaN(jsDate.getTime())) {
                        const diffDays = Math.floor((todayBogota.getTime() - jsDate.getTime()) / (1000 * 3600 * 24));
                        const isPaymentPromise = [
                            'paga el', 'pagara el', 'pagará el', 'cancela el', 'cancelará el',
                            'esperar', 'acuerdo', 'promesa', 'convenio', 'hasta el', 'hablar con',
                            'lunes', 'martes', 'miercoles', 'miércoles', 'jueves', 'viernes', 'sabado', 'sábado', 'domingo',
                            'quincena', 'fin de mes'
                        ].some(keyword => obs.includes(keyword)) || /\b(30|31|01|02|03|04|05|15)\b/.test(obs);

                        if (diffDays >= 3 && diffDays <= 15 && !isPaymentPromise) {
                            isOverdueCut = true;
                        }
                    }
                }

                if (isExplicitCut || isOverdueCut) {
                    const rawPhone = String(row.numero || row.Numero || row.telefono || row.Telefono || row.celular || '').replace(/\D/g, '');
                    if (rawPhone.length >= 10) {
                        const cleanP = rawPhone.length === 10 ? '57' + rawPhone : rawPhone;
                        const last10 = cleanP.slice(-10);
                        const destId = `${cleanP}@c.us`;

                        const curState = userStates.get(destId) || userStates.get(last10 + '@c.us') || userStates.get(cleanP) || {};
                        const curStateStr = curState ? (typeof curState === 'object' ? curState.state : curState) : null;

                        // Si ya está en 'resolved' o marcado como resuelto permanentemente, NUNCA reabrirlo durante un poll de GET /api/admin/tickets
                        // (solo un mensaje entrante real del cliente en el handler 'message' puede reabrir un ticket cerrado).
                        const isResolved = curStateStr === 'resolved' || isTicketPermanentlyResolved(curState);
                        let isAwaitingChurnReason = curStateStr === 'awaiting_churn_reason';
                        if (!isAwaitingChurnReason && typeof userStates.entries === 'function') {
                            for (const [, val] of userStates.entries()) {
                                if (val && typeof val === 'object' && val.state === 'awaiting_churn_reason') {
                                    const vPhone = String(val.realPhone || '').replace(/\D/g, '').slice(-10);
                                    const sameRow = val.rowNumber && (val.rowNumber === row._rowNumber || val.rowNumber === row.rowNumber);
                                    if (sameRow || (vPhone && vPhone === last10) || (curState && curState.chatJid && val.chatJid === curState.chatJid)) {
                                        isAwaitingChurnReason = true;
                                        break;
                                    }
                                }
                            }
                        }

                        if (!isResolved && !isAwaitingChurnReason) {
                            const serviceName = row.Streaming || row.streaming || 'Servicio';
                            const clientName = row.Nombre || row.nombre || 'Cliente';
                            const st = (typeof curState === 'object' ? curState : {}) || {};
                            const existingPlatforms = Array.isArray(st.churnPlatforms) ? st.churnPlatforms : (st.churnPlatforms ? [st.churnPlatforms] : []);
                            const updatedPlatforms = Array.from(new Set([...existingPlatforms, serviceName].filter(Boolean)));

                            const updatedState = {
                                ...st,
                                state: 'waiting_human',
                                category: 'Corte / Churn',
                                nombre: (st.nombre && st.nombre !== 'Cliente') ? st.nombre : clientName,
                                advisorReason: isExplicitCut 
                                    ? `${String(row.observaciones || row.Observaciones || '').toLowerCase().includes('no renueva') ? 'No renovación voluntaria' : 'Corte de Servicio'}: ${updatedPlatforms.join(', ')} (Nota: ${row.observaciones || row.Observaciones || 'cortar'})`
                                    : `Corte de Servicio: ${updatedPlatforms.join(', ')} (Mora >= 3 días)`,
                                churnPlatforms: updatedPlatforms,
                                clientWaitingSince: st.clientWaitingSince || Date.now()
                            };
                            userStates.set(destId, updatedState);

                            const existingIdx = targetEntries.findIndex(([id]) => id === destId);
                            if (existingIdx === -1) {
                                targetEntries.push([destId, updatedState]);
                            } else {
                                targetEntries[existingIdx] = [destId, updatedState];
                            }
                        }
                    }
                }
            }
        }

        const INVALID_NAME_WORDS = new Set([
            'cliente', 'cliente whatsapp', 'puedo', 'pueden', 'quiero', 'quisiera', 'necesito', 'tengo',
            'como', 'cómo', 'cuando', 'cuándo', 'donde', 'dónde', 'quien', 'quién', 'cual', 'cuál',
            'para', 'por', 'favor', 'porfa', 'buenas', 'buenos', 'tardes', 'dias', 'días', 'noches',
            'hola', 'holi', 'gracias', 'muchas', 'ayuda', 'codigo', 'código', 'godigo', 'codigos', 'totp', '2fa', 'disculpa', 'disculpe',
            'una', 'un', 'el', 'la', 'los', 'las', 'mi', 'mis', 'tu', 'tus', 'su', 'sus', 'me', 'te', 'se',
            'pregunta', 'consulta', 'info', 'informacion', 'información', 'saber', 'ver', 'hacer',
            'cambiar', 'renovar', 'pagar', 'comprar', 'adquirir', 'tienes', 'tienen', 'hay', 'esta', 'está',
            'este', 'ese', 'esa', 'esto', 'eso', 'amigo', 'amiga', 'bro', 'compa', 'admin', 'asesor',
            'bot', 'soporte', 'servicio', 'cuenta', 'perfil', 'clave', 'contraseña', 'correo', 'pago',
            'ya', 'no', 'si', 'sí', 'ok', 'vale', 'listo', 'bien', 'mal', 'mas', 'más', 'pero', 'porque',
            'netflix', 'disney', 'spotify', 'max', 'hbo', 'amazon', 'prime', 'crunchyroll', 'youtube',
            'canva', 'gpt', 'chatgpt', 'claude', 'gemini', 'microsoft', 'paramount', 'vix', 'apple', 'iptv', 'plex'
        ]);

        const isInvalidName = (name) => {
            if (!name) return true;
            const clean = String(name).trim();
            if (clean.length < 2) return true;
            const lower = clean.toLowerCase();
            if (INVALID_NAME_WORDS.has(lower)) return true;
            const firstWord = lower.split(/\s+/)[0];
            if (clean.split(/\s+/).length === 1 && INVALID_NAME_WORDS.has(firstWord)) return true;
            if (clean.startsWith("Cliente ") && /^\d+$/.test(clean.substring(8).trim())) return true;
            if (/^\+?\d[\d\s\-]+$/.test(clean)) return true;
            return false;
        };

        const ticketsPromises = targetEntries.map(async ([userId, state]) => {
            const cleanDigits = userId.replace(/\D/g, '');
            const isLid = userId.includes('@lid') || (!cleanDigits.startsWith('57') && cleanDigits.length > 10) || cleanDigits.length > 12;

            // 1. Obtener nombre inicial de estado (solo si es válido) y datos de contactMap
            let resolvedName = (typeof state === 'object' && !isInvalidName(state.nombre)) ? state.nombre : null;
            let resolvedPhoneFromLid = null;
            const contactInfo = contactMap.get(cleanDigits);

            if (contactInfo) {
                const nameCand = contactInfo.name || contactInfo.pushname || contactInfo.shortName;
                if (!isInvalidName(nameCand)) resolvedName = nameCand;
                if (contactInfo.pn) {
                    const cleanPn = contactInfo.pn.replace(/\D/g, '');
                    if (cleanPn.length >= 7 && cleanPn.length <= 12 && cleanPn !== cleanDigits) {
                        resolvedPhoneFromLid = cleanPn;
                    }
                }
            }

            if (getClient() && getClient().info && (isInvalidName(resolvedName) || !resolvedPhoneFromLid)) {
                try {
                    const contact = await Promise.race([
                        getClient().getContactById(userId),
                        new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), 1000))
                    ]).catch(() => null);
                    if (contact) {
                        const nameCandidate = contact.name || contact.pushname;
                        if (!isInvalidName(nameCandidate)) {
                            resolvedName = nameCandidate;
                        }
                        if (!resolvedPhoneFromLid && contact.number) {
                            const cleanCNum = String(contact.number).replace(/\D/g, '');
                            if (cleanCNum.length >= 7 && cleanCNum.length <= 12 && cleanCNum !== cleanDigits) {
                                resolvedPhoneFromLid = cleanCNum;
                            }
                        }
                        if (!resolvedPhoneFromLid && typeof contact.getFormattedNumber === 'function') {
                            try {
                                const formatted = await contact.getFormattedNumber();
                                const cleanFNum = String(formatted).replace(/\D/g, '');
                                if (cleanFNum.length >= 7 && cleanFNum.length <= 12 && cleanFNum !== cleanDigits) {
                                    resolvedPhoneFromLid = cleanFNum;
                                }
                            } catch (e) { }
                        }
                    }
                } catch (e) { }
            }

            // 2. === Resolver LID a teléfono real PRIMERO (para poder buscar el nombre en Excel y BD por teléfono) ===
            let phone = userId.replace('@c.us', '').replace('@lid', '');

            if (isLid) {
                // A. Buscar en userStates por si ya tiene un teléfono mapeado valido (no LID)
                const stObj = typeof state === 'object' ? state : null;
                if (stObj && stObj.realPhone) {
                    const cleanRP = String(stObj.realPhone).replace(/\D/g, '');
                    if (cleanRP.length >= 7 && cleanRP.length <= 12 && cleanRP !== cleanDigits) {
                        resolvedPhoneFromLid = cleanRP;
                    }
                }
                // B. Buscar en la tabla chats
                if (!resolvedPhoneFromLid) {
                    try {
                        const [chatMapRows] = await pool.query(
                            'SELECT customer_phone FROM chats WHERE (chat_id = ? OR chat_id LIKE ?) AND customer_phone IS NOT NULL LIMIT 1',
                            [userId, `%${cleanDigits}%`]
                        );
                        if (chatMapRows.length > 0 && chatMapRows[0].customer_phone) {
                            const cp = chatMapRows[0].customer_phone.replace(/\D/g, '');
                            if (cp && cp.length >= 7 && cp.length <= 12 && cp !== cleanDigits) {
                                resolvedPhoneFromLid = cp;
                            }
                        }
                    } catch (e) { }
                }
                // C. Buscar en contactMap de WhatsApp Web
                if (!resolvedPhoneFromLid && contactInfo) {
                    if (contactInfo.pn) {
                        const cleanPn = contactInfo.pn.replace(/\D/g, '');
                        if (cleanPn.length >= 7 && cleanPn.length <= 12) {
                            resolvedPhoneFromLid = cleanPn;
                        }
                    }
                    if (!resolvedPhoneFromLid && contactInfo.id && !contactInfo.id.includes('lid')) {
                        const cleanId = contactInfo.id.replace(/\D/g, '');
                        if (cleanId.length >= 7 && cleanId.length <= 12) {
                            resolvedPhoneFromLid = cleanId;
                        }
                    }
                }


                // E.2 Extraer teléfono de 10 dígitos (ej: 3227922392) directamente del texto de los mensajes recientes en BD
                if (!resolvedPhoneFromLid) {
                    try {
                        const [msgTextRows] = await pool.query(
                            "SELECT body FROM messages WHERE (chat_id = ? OR sender_id = ?) AND body REGEXP '3[0-9]{9}' ORDER BY created_at DESC LIMIT 5",
                            [userId, userId]
                        );
                        if (msgTextRows && msgTextRows.length > 0) {
                            for (const mRow of msgTextRows) {
                                const pMatch = (mRow.body || '').match(/3\d{9}/);
                                if (pMatch) {
                                    const extracted = '57' + pMatch[0];
                                    console.log(`[LID Resolution API] 📱 Número +${extracted} extraído del texto de los mensajes para ${userId}`);
                                    resolvedPhoneFromLid = extracted;
                                    break;
                                }
                            }
                        }
                    } catch (e) {}
                }

                // E.3 Intentar resolver con API interna de Puppeteer de WhatsApp Web
                if (!resolvedPhoneFromLid) {
                    try {
                        const { resolveRealPhoneFromJid } = require('../billingService');
                        const pFound = await resolveRealPhoneFromJid(userId, getClient(), resolvedName);
                        if (pFound && pFound.replace(/\D/g, '').length >= 7 && pFound.replace(/\D/g, '').length <= 13 && !pFound.includes('3118587974')) {
                            resolvedPhoneFromLid = pFound.replace(/\D/g, '');
                        }
                    } catch(e) {}
                }

                // E. Guardar en base de datos para futuras consultas
                if (resolvedPhoneFromLid) {
                    pool.query('UPDATE chats SET customer_phone = ? WHERE chat_id = ?', [resolvedPhoneFromLid, userId]).catch(() => {});
                    if (userId && userId.endsWith('@lid')) {
                        const { saveLidPhoneMapping } = require('../database');
                        saveLidPhoneMapping(userId, resolvedPhoneFromLid, 'index_tickets').catch(() => {});
                    }
                }

                const botNum = (getClient() && getClient().info && getClient().info.wid) ? getClient().info.wid.user : '3118587974';
                if (resolvedPhoneFromLid && resolvedPhoneFromLid !== '573118587974' && resolvedPhoneFromLid !== botNum) {
                    phone = String(resolvedPhoneFromLid).replace(/\D/g, '');
                    if (typeof state === 'object') {
                        state.realPhone = phone;
                    }
                } else {
                    phone = userId.replace('@c.us', '').replace('@lid', '');
                }
            }

            const displayPhone = phone; // Este es el número limpio para mostrar
            const stateStr = typeof state === 'object' ? state?.state : state;
            let lastMessage = typeof state === 'object' ? (state.lastMessage || "") : "";
            let lastMessageTime = typeof state === 'object' ? (state.lastMessageTime || null) : null;
            let lastMessageFromMe = false;

            // Try to fetch last message from Puppeteer, but with a very short timeout and in parallel
            try {
                if (getClient() && getClient().info) {
                    const chat = await Promise.race([
                        getClient().getChatById(userId),
                        new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout getClient().getChatById")), 1500))
                    ]);
                    const messages = await Promise.race([
                        chat.fetchMessages({ limit: 1 }),
                        new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout chat.fetchMessages")), 1000))
                    ]);
                    if (messages && messages.length > 0) {
                        lastMessage = messages[0].body || "";
                        lastMessageTime = messages[0].timestamp * 1000;
                        lastMessageFromMe = messages[0].fromMe;
                    }
                }
            } catch (err) {
                // Keep the cached values on timeout
            }

            let accounts = [];

            // 3. Buscar nombre en Excel usando el displayPhone ya resuelto
            if (isInvalidName(resolvedName)) {
                try {
                    const { getAccountsByPhone } = require('../apiService');
                    accounts = await getAccountsByPhone(displayPhone);
                    if (accounts && accounts.length > 0) {
                        const firstAcc = accounts[0];
                        const first = (typeof (firstAcc.Nombre || firstAcc.nombre) === 'string') ? (firstAcc.Nombre || firstAcc.nombre) : "";
                        const last = (typeof (firstAcc.apellido || firstAcc.Apellido) === 'string') ? (firstAcc.apellido || firstAcc.Apellido) : "";
                        const candidate = `${first} ${last}`.trim();
                        if (!isInvalidName(candidate)) {
                            resolvedName = candidate;
                        }
                    }
                } catch (err) { }
            }

            // 4. Buscar nombre en la tabla oficial `customers` usando displayPhone
            if (isInvalidName(resolvedName)) {
                try {
                    const [custRows] = await pool.query("SELECT fullname FROM customers WHERE phone = ? OR phone LIKE ?", [displayPhone, `%${displayPhone.slice(-10)}`]);
                    if (custRows.length > 0 && custRows[0].fullname) {
                        const fn = custRows[0].fullname;
                        if (!isInvalidName(fn)) {
                            resolvedName = fn;
                        }
                    }
                } catch (err) { }
            }

            // 5. Fallback final: buscar en mensajes SALIENTES del bot/asesor (is_from_me = 1) donde se saluda al cliente por su nombre (ej. "Hola sharay,")
            if (isInvalidName(resolvedName)) {
                try {
                    const [nameMsgRows] = await pool.query(
                        'SELECT body FROM messages WHERE chat_id = ? AND is_from_me = 1 ORDER BY id ASC LIMIT 15',
                        [userId]
                    );
                    for (const row of nameMsgRows) {
                        const txt = row.body || '';
                        const mMatch = txt.match(/(?:hola|buen d[ií]a|buenas tardes|buenas noches)\s+([A-Za-zÁÉÍÓÚáéíóúñÑ]{3,20})/i);
                        if (mMatch && !isInvalidName(mMatch[1])) {
                            resolvedName = mMatch[1].charAt(0).toUpperCase() + mMatch[1].slice(1).toLowerCase();
                            break;
                        }
                    }
                } catch(e) {}
            }

            if (isInvalidName(resolvedName)) {
                resolvedName = "Cliente";
            }

            if (typeof state === 'object') {
                state.nombre = resolvedName;
                userStates.set(userId, state);
            }

            let summary = "";
            if (typeof state === 'object') {
                if (state.state === 'awaiting_payment_confirmation') {
                    summary = `💰 Pago: ${state.bank || 'N/A'} - $${state.amount || 'N/A'}`;
                } else if (state.advisorReason) {
                    summary = `🚨 Motivo: "${state.advisorReason}"`;
                } else if (state.items && state.items.length > 0) {
                    const itemNames = state.items.map(it => {
                        const platName = it.platform?.name || it.platformName || '';
                        const planName = it.chosenPlan?.name || '';
                        return planName ? `${platName} (${planName})` : platName;
                    }).filter(Boolean).join(', ');
                    summary = `🛒 Interés: ${itemNames} - Total: $${state.total || 'N/A'}`;
                }
            }

            // Fallback: If no manual summary exists, use the dynamic AI summary generated by Gemini
            if (!summary && aiTicketsSummaries.has(displayPhone)) {
                summary = `🤖 AI: ${aiTicketsSummaries.get(displayPhone)}`;
            }

            const { getQueuePosition } = require('../supportScheduleService');
            const queuePosition = getQueuePosition(userId, userStates);

            const isProbablyFinished = probablyFinishedTickets.has(displayPhone);

            return {
                userId,
                phone: displayPhone,
                nombre: resolvedName,
                state: stateStr,
                total: typeof state === 'object' ? state.total : null,
                saldo: typeof state === 'object' ? state.saldo : null,
                lastHumanInteraction: typeof state === 'object' ? state.lastHumanInteraction : null,
                agent: typeof state === 'object' ? state.agent : null,
                lastMessage,
                lastMessageTime,
                lastMessageFromMe,
                isProbablyFinished,
                summary,
                waitingHumanMode: typeof state === 'object' ? (state.waiting_human_mode || 'bot') : 'bot',
                sourceLine: (typeof state === 'object' && state.sourceLine === '310') ? '310' : '311',
                queuePosition,
                accounts: accounts.map(a => ({
                    streaming: a.Streaming || a.streaming || '',
                    correo: a.correo || a.Correo || '',
                    nombrePerfil: a.Nombre || a.nombre || ''
                }))
            };
        });

        const resolvedTickets = await Promise.all(ticketsPromises);

        // Deduplicar tarjetas por teléfono y por nombre exacto del cliente
        const uniqueMap = new Map();
        const nameToPhoneMap = new Map();

        // 1. Mapear nombres a números de teléfono reales
        for (const t of resolvedTickets.filter(Boolean)) {
            const cleanP = t.phone ? t.phone.replace(/\D/g, '') : '';
            if (cleanP && !t.userId.includes('@lid') && cleanP.length >= 10 && t.nombre && t.nombre !== 'Cliente') {
                nameToPhoneMap.set(t.nombre.toLowerCase().trim(), cleanP);
            }
        }

        // 2. Deduplicar
        for (const t of resolvedTickets.filter(Boolean)) {
            let cleanP = t.phone ? t.phone.replace(/\D/g, '') : t.userId;
            const normName = (t.nombre || '').toLowerCase().trim();

            if (t.userId.includes('@lid') && normName && nameToPhoneMap.has(normName)) {
                cleanP = nameToPhoneMap.get(normName);
                t.phone = cleanP;
                pool.query('UPDATE chats SET customer_phone = ? WHERE chat_id = ?', [cleanP, t.userId]).catch(() => {});
            }

            if (!uniqueMap.has(cleanP)) {
                uniqueMap.set(cleanP, t);
            } else {
                const prev = uniqueMap.get(cleanP);
                if ((prev.userId.includes('@lid') || prev.nombre === 'Cliente') && (!t.userId.includes('@lid') || t.nombre !== 'Cliente')) {
                    uniqueMap.set(cleanP, t);
                }
            }
        }

        res.json(Array.from(uniqueMap.values()));
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/admin/tickets/claim', async (req, res) => {
    try {
        const { phone, agent, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const keys = findUserStateKeys(phone);
        const newMode = agent ? 'advisor' : 'bot';
        let foundAny = false;

        for (const k of keys) {
            const currentState = userStates.get(k);
            if (currentState) {
                foundAny = true;
                let updatedState = {};
                if (typeof currentState === 'string') {
                    updatedState = { state: currentState, agent: agent || null, waiting_human_mode: newMode, claimedAt: agent ? Date.now() : null };
                } else {
                    updatedState = { ...currentState, agent: agent || null, waiting_human_mode: newMode, claimedAt: agent ? resolveClaimedTimestamp(currentState) : null };
                }
                userStates.set(k, updatedState);
            }
        }

        if (!foundAny && agent) {
            const primaryKey = keys[0];
            userStates.set(primaryKey, {
                state: 'waiting_human',
                agent: agent,
                waiting_human_mode: 'advisor',
                claimedAt: Date.now(),
                realPhone: String(phone).replace(/\D/g, '')
            });
        }

        saveUserStates();
        res.json({ success: true, message: agent ? `Ticket asignado a ${agent}` : 'Ticket liberado' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/admin/tickets/update-mode', async (req, res) => {
    try {
        const { phone, mode, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const keys = findUserStateKeys(phone);

        if (mode === 'bot') {
            for (const k of keys) {
                userStates.delete(k);
            }
            saveUserStates();
            return res.json({ success: true, message: 'Modo actualizado a bot (chat liberado y bot reactivado)' });
        }

        let foundAny = false;
        for (const k of keys) {
            const currentState = userStates.get(k);
            if (currentState) {
                foundAny = true;
                let updatedState = {};
                if (typeof currentState === 'string') {
                    updatedState = { state: currentState, waiting_human_mode: mode, claimedAt: mode === 'advisor' ? Date.now() : null };
                } else {
                    updatedState = { ...currentState, waiting_human_mode: mode, claimedAt: mode === 'advisor' ? resolveClaimedTimestamp(currentState) : null };
                }
                if (mode === 'advisor') {
                    updatedState.lastHumanInteraction = Date.now();
                }
                userStates.set(k, updatedState);
            }
        }

        if (!foundAny) {
            const primaryKey = keys[0];
            userStates.set(primaryKey, {
                state: 'waiting_human',
                waitingCount: 0,
                waiting_human_mode: mode,
                claimedAt: mode === 'advisor' ? Date.now() : null,
                realPhone: String(phone).replace(/\D/g, '')
            });
        }

        saveUserStates();
        res.json({ success: true, message: `Modo actualizado a ${mode}` });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/admin/tickets/update-state', async (req, res) => {
    try {
        const { phone, state, total, saldo, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
        if (!phone) return res.status(400).json({ success: false, message: 'Falta el teléfono' });

        const keys = findUserStateKeys(phone);
        let updatedState = null;

        for (const k of keys) {
            const currentState = userStates.get(k) || {};
            let curr = { ...currentState };
            if (state !== undefined) curr.state = state;
            if (total !== undefined) curr.total = total === null ? null : parseInt(total) || 0;
            if (saldo !== undefined) curr.saldo = saldo === null ? null : parseInt(saldo) || 0;
            userStates.set(k, curr);
            if (!updatedState) updatedState = curr;
        }

        saveUserStates();
        res.json({ success: true, message: 'Estado del ticket actualizado con éxito', state: updatedState });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/admin/tickets/release', async (req, res) => {
    try {
        const { phone, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const keys = findUserStateKeys(phone);
        for (const k of keys) {
            userStates.delete(k);
        }
        saveUserStates();
        res.json({ success: true, message: 'Bot reactivado y chat liberado' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/admin/tickets/force-bot-reply', async (req, res) => {
    try {
        const { phone, userId: reqUserId, chatId: reqChatId, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const cleanPhone = (phone || '').replace(/\D/g, '').slice(-10);
        const { pool } = require('../database');

        // 1. Resolver el JID real de la conversación (priorizando LID si existe en la BD o viene en la petición)
        let targetChatId = null;
        if (reqUserId && reqUserId.includes('@')) {
            targetChatId = reqUserId;
        } else if (reqChatId && reqChatId.includes('@')) {
            targetChatId = reqChatId;
        } else if (phone && phone.includes('@')) {
            targetChatId = phone;
        }

        if (!targetChatId || !targetChatId.includes('@lid')) {
            try {
                const [chatDbRows] = await pool.query(
                    "SELECT chat_id FROM chats WHERE (customer_phone = ? OR customer_phone LIKE ?) ORDER BY updated_at DESC LIMIT 1",
                    [phone ? phone.replace(/\D/g, '') : cleanPhone, `%${cleanPhone}%`]
                );
                if (chatDbRows && chatDbRows.length > 0 && chatDbRows[0].chat_id) {
                    targetChatId = chatDbRows[0].chat_id;
                }
            } catch (dbErr) {
                console.error("[Force Bot Reply] Error buscando en tabla chats:", dbErr.message);
            }
        }

        if (!targetChatId && cleanPhone) {
            try {
                const [msgDbRows] = await pool.query(
                    "SELECT chat_id FROM messages WHERE chat_id LIKE ? OR sender_id LIKE ? ORDER BY created_at DESC LIMIT 1",
                    [`%${cleanPhone}%`, `%${cleanPhone}%`]
                );
                if (msgDbRows && msgDbRows.length > 0 && msgDbRows[0].chat_id) {
                    targetChatId = msgDbRows[0].chat_id;
                }
            } catch (msgErr) {
                console.error("[Force Bot Reply] Error buscando en tabla messages:", msgErr.message);
            }
        }

        if (!targetChatId) {
            targetChatId = cleanPhone ? (cleanPhone.length === 10 ? '57' + cleanPhone : cleanPhone) + '@c.us' : phone;
        }

        console.log(`[Force Bot Reply] 🎯 Target chat resuelto para @${phone}: ${targetChatId}`);

        // 2. Resetear estados en userStates y chats para permitir que el bot responda sin bloqueos por asesor ni horario
        const forceState = { 
            state: 'idle', 
            isForceBot: true, 
            waiting_human_mode: 'bot', 
            agent: null, 
            lastHumanInteraction: 0,
            realPhone: cleanPhone ? ('57' + cleanPhone) : ''
        };

        userStates.set(targetChatId, forceState);
        activeProcessingUsers.delete(targetChatId);

        if (cleanPhone) {
            userStates.set(`57${cleanPhone}@c.us`, forceState);
            userStates.set(`${cleanPhone}@c.us`, forceState);
            userStates.set(`57${cleanPhone}@lid`, forceState);
            activeProcessingUsers.delete(`57${cleanPhone}@c.us`);
            activeProcessingUsers.delete(`${cleanPhone}@c.us`);
            activeProcessingUsers.delete(`57${cleanPhone}@lid`);
        }

        pool.query('UPDATE chats SET status = "bot", updated_at = NOW() WHERE chat_id = ? OR customer_phone LIKE ?', [targetChatId, `%${cleanPhone}%`]).catch(() => {});

        // 3. Obtener mensajes recientes del chat
        let rawMessages = [];
        let chat = await getClient().getChatById(targetChatId).catch(() => null);
        if (!chat && cleanPhone) {
            chat = await getClient().getChatById(`57${cleanPhone}@c.us`).catch(() => null);
        }

        if (chat) {
            await chat.syncHistory().catch(() => { });
            rawMessages = await chat.fetchMessages({ limit: 15 }).catch(() => []);
        }

        // Fallback a Base de Datos MariaDB si Puppeteer no tiene mensajes en caché o está vacío
        if (!rawMessages || rawMessages.length === 0) {
            const [dbMsgs] = await pool.query(
                "SELECT * FROM messages WHERE chat_id = ? ORDER BY created_at DESC LIMIT 15",
                [targetChatId]
            );

            if (dbMsgs && dbMsgs.length > 0) {
                rawMessages = dbMsgs.reverse().map(m => ({
                    id: { _serialized: `force_${Date.now()}_${m.id}`, id: `force_${Date.now()}_${m.id}` },
                    from: targetChatId,
                    to: (getClient() && getClient().info) ? getClient().info.wid._serialized : '',
                    body: m.body || '',
                    fromMe: m.is_from_me === 1,
                    hasMedia: !!m.media_path,
                    type: m.media_path ? 'image' : 'chat',
                    timestamp: Math.floor(new Date(m.created_at).getTime() / 1000),
                    reply: async (text) => getClient().sendMessage(targetChatId, text),
                    getChat: async () => getClient().getChatById(targetChatId),
                    getContact: async () => ({ number: cleanPhone, name: m.sender_name || cleanPhone })
                }));
            }
        }

        // 4. Buscar últimos mensajes pendientes del cliente (filtrando mensajes del bot o nuestros)
        let clientMessages = [];
        if (rawMessages && rawMessages.length > 0) {
            for (let i = rawMessages.length - 1; i >= 0; i--) {
                const m = rawMessages[i];
                if (!m.fromMe && !(m.body && m.body.includes('🤖'))) {
                    clientMessages.unshift(m);
                } else if (clientMessages.length > 0) {
                    break;
                }
            }

            // Si el último mensaje fue del asesor, pero se presionó Forzar Bot, buscar el mensaje más reciente del cliente
            if (clientMessages.length === 0) {
                for (let i = rawMessages.length - 1; i >= 0; i--) {
                    const m = rawMessages[i];
                    if (!m.fromMe && !(m.body && m.body.includes('🤖'))) {
                        clientMessages.unshift(m);
                        for (let j = i - 1; j >= 0; j--) {
                            if (!rawMessages[j].fromMe && !(rawMessages[j].body && rawMessages[j].body.includes('🤖'))) {
                                clientMessages.unshift(rawMessages[j]);
                            } else {
                                break;
                            }
                        }
                        break;
                    }
                }
            }
        }

        const messagesToProcess = clientMessages.length > 0 ? clientMessages : (rawMessages.length > 0 ? [rawMessages[rawMessages.length - 1]] : []);

        if (messagesToProcess.length > 0) {
            console.log(`[Force Bot Reply] 🚀 Procesando ${messagesToProcess.length} mensajes para @${targetChatId} (${cleanPhone || phone})`);
            
            // Asignar IDs frescos y asegurar getChat para que no sean bloqueados por deduplicación ni causen fallas
            messagesToProcess.forEach(m => {
                m.from = targetChatId;
                if (typeof m.getChat !== 'function') {
                    m.getChat = async () => getClient().getChatById(targetChatId);
                }
                m.id = { _serialized: `force_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, id: `force_${Date.now()}` };
            });

            processIncomingMessage(messagesToProcess).catch(err => {
                console.error('[Force Bot Reply] Error en procesamiento:', err.message);
            });
        } else {
            // Si no hay mensajes en ningún lado, enviar saludo/ayuda inicial del bot
            console.log(`[Force Bot Reply] Enviando respuesta inicial por defecto para @${targetChatId}`);
            await getClient().sendMessage(targetChatId, `🤖 ¡Hola! 👋 ¿En qué te puedo colaborar el día de hoy? Cuéntame tu duda o envíame foto de lo que necesitas. 😊`);
        }

        res.json({ success: true, message: 'Respuesta del bot forzada y reactivada con éxito' });
    } catch (e) {
        console.error('[Force Bot Reply Error]', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/admin/tickets/resolve', async (req, res) => {
    try {
        const { phone, password, resolveAll, agentName: bodyAgentName } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const cleanPhone = phone.replace('@c.us', '').replace('@lid', '').replace(/\D/g, '');
        const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
        const normalized57 = last10.length === 10 ? '57' + last10 : cleanPhone;
        const userId = cleanPhone + '@c.us';

        // 1. Obtener estado previo del ticket que se está resolviendo
        const targetState = userStates.get(userId) || userStates.get(cleanPhone + '@lid') || userStates.get(cleanPhone) || userStates.get(normalized57 + '@c.us') || userStates.get(last10 + '@c.us') || {};
        const targetRealPhone = targetState.realPhone ? String(targetState.realPhone).replace(/\D/g, '') : '';
        const targetNombre = (targetState.nombre || '').toLowerCase().trim();
        const targetChatJid = targetState.chatJid ? String(targetState.chatJid).trim() : '';

        // Obtener todos los posibles JIDs asociados a este teléfono (LID y teléfono real con o sin prefijo 57)
        const keysToClean = new Set([
            cleanPhone,
            cleanPhone + '@c.us',
            cleanPhone + '@lid',
            normalized57,
            normalized57 + '@c.us',
            normalized57 + '@lid',
            last10,
            last10 + '@c.us',
            last10 + '@lid'
        ]);
        if (targetChatJid) keysToClean.add(targetChatJid);

        const possibleJids = Array.from(keysToClean).filter(Boolean);
        if (targetRealPhone) {
            const realLast10 = targetRealPhone.slice(-10);
            const realVars = [targetRealPhone, targetRealPhone + '@c.us', targetRealPhone + '@lid', `57${realLast10}`, `57${realLast10}@c.us`, `${realLast10}`, `${realLast10}@c.us`];
            realVars.forEach(v => {
                keysToClean.add(v);
                possibleJids.push(v);
            });
        }

        let resolvedDbPhone = '';
        const isLid = cleanPhone.length > 12 || (!cleanPhone.startsWith('57') && cleanPhone.length > 10);
        if (isLid) {
            try {
                const [chatRows] = await pool.query(
                    'SELECT customer_phone FROM chats WHERE chat_id = ? OR chat_id = ? LIMIT 1',
                    [cleanPhone + '@lid', cleanPhone + '@c.us']
                );
                if (chatRows.length > 0 && chatRows[0].customer_phone) {
                    resolvedDbPhone = chatRows[0].customer_phone.replace(/\D/g, '');
                    keysToClean.add(resolvedDbPhone + '@c.us');
                    keysToClean.add(resolvedDbPhone + '@lid');
                    possibleJids.push(resolvedDbPhone + '@c.us', resolvedDbPhone + '@lid');
                }
            } catch (e) { }
        } else {
            try {
                const [chatRows] = await pool.query(
                    'SELECT chat_id FROM chats WHERE customer_phone = ? OR customer_phone LIKE ?',
                    [cleanPhone, `%${cleanPhone.slice(-10)}%`]
                );
                chatRows.forEach(row => {
                    if (row.chat_id) {
                        keysToClean.add(row.chat_id);
                        possibleJids.push(row.chat_id);
                    }
                });
            } catch (e) { }
        }

        const canonicalPhone = resolvedDbPhone || (targetRealPhone.length >= 10 && targetRealPhone.length <= 12 ? targetRealPhone : '') || (cleanPhone.length >= 10 && cleanPhone.length <= 12 ? cleanPhone : '') || normalized57;

        const phoneVariants = new Set([cleanPhone, targetRealPhone, resolvedDbPhone, canonicalPhone, normalized57].filter(Boolean));
        phoneVariants.forEach(p => {
            if (p.length >= 10) phoneVariants.add(p.slice(-10));
        });

        const matchedStates = [];
        // Emparejar todos los JIDs, LIDs y claves huérfanas en userStates que correspondan a este cliente
        for (const [sKey, sVal] of Array.from(userStates.entries())) {
            if (!sVal) continue;
            const sClean = sKey.replace(/\D/g, '');
            const sReal = sVal.realPhone ? String(sVal.realPhone).replace(/\D/g, '') : '';
            const sPhone = sVal.phone ? String(sVal.phone).replace(/\D/g, '') : '';
            const sChatJid = sVal.chatJid ? String(sVal.chatJid).trim() : '';
            const sChatJidDigits = sChatJid.replace(/\D/g, '');
            const sNombre = (sVal.nombre || '').toLowerCase().trim();

            let matched = Boolean(targetChatJid && (sKey === targetChatJid || sChatJid === targetChatJid));
            if (!matched) {
                for (const pVar of phoneVariants) {
                    if (
                        sClean === pVar ||
                        sReal === pVar ||
                        sPhone === pVar ||
                        sChatJidDigits === pVar ||
                        (pVar.length >= 7 && (sClean.includes(pVar) || sReal.includes(pVar) || sPhone.includes(pVar) || sChatJidDigits.includes(pVar)))
                    ) {
                        matched = true;
                        break;
                    }
                }
            }

            // Coincidencia por nombre exacto si el nombre no es genérico
            if (!matched && targetNombre && targetNombre !== 'cliente' && targetNombre !== 'cliente whatsapp') {
                if (sNombre === targetNombre) {
                    matched = true;
                }
            }

            if (matched) {
                possibleJids.push(sKey);
                keysToClean.add(sKey);
                if (sChatJid) {
                    possibleJids.push(sChatJid);
                    keysToClean.add(sChatJid);
                }
                if (typeof sVal === 'object') {
                    matchedStates.push(sVal);
                }
            }
        }
        if (canonicalPhone) {
            possibleJids.push(canonicalPhone + '@c.us');
        }
        const uniqueJids = Array.from(new Set(possibleJids));

        // Obtener correos asociados a este teléfono
        let targetEmails = [];
        try {
            const { getAccountsByPhone } = require('../apiService');
            const userAccs = await getAccountsByPhone(cleanPhone);
            targetEmails = userAccs.map(a => String(a.correo || a.Correo || '').toLowerCase().trim()).filter(Boolean);
        } catch (e) {
            console.error('[Tickets Resolve] Error obteniendo cuentas para:', cleanPhone, e.message);
        }

        // Helper para resolver el nombre real del cliente
        const getRealCustomerName = async (tgtPhone, defaultName) => {
            if (defaultName && defaultName !== 'Cliente WhatsApp') return defaultName;
            try {
                const { searchContactByPhone } = require('../googleContactsService');
                const matchedContactName = await searchContactByPhone(tgtPhone).catch(() => null);
                if (matchedContactName) return matchedContactName;

                const { getAccountsByPhone } = require('../apiService');
                const userAccs = await getAccountsByPhone(tgtPhone);
                if (userAccs.length > 0) {
                    const rowWithName = userAccs.find(a => a.Nombre || a.nombre);
                    if (rowWithName) return rowWithName.Nombre || rowWithName.nombre;
                }
            } catch (e) {
                console.error('[Resolve Name Helper] Error:', e.message);
            }
            return 'Cliente WhatsApp';
        };

        // Resolver el ticket actual (fusionar metadatos de todas las claves asociadas, incluido @lid)
        const canonicalKey = (canonicalPhone || normalized57 || cleanPhone) + '@c.us';
        const directState = userStates.get(userId) || {};
        const mergedMeta = Object.assign(
            {},
            ...matchedStates,
            (typeof targetState === 'object' ? targetState : {}),
            directState,
            userStates.get(canonicalKey) || {}
        );
        const agentName = bodyAgentName || mergedMeta.agent || 'Bot / Sistema';
        const customerName = await getRealCustomerName(cleanPhone, mergedMeta.nombre);
        const category = mergedMeta.category || (mergedMeta.churnPlatforms ? 'Corte / Churn' : (mergedMeta.isRenewal ? 'Renovación / Cobro' : 'Atención General'));

        // Buscar el claimedAt más temprano válido de esta sesión abierta (máx. 48h de antigüedad)
        const maxClaimAgeMs = 48 * 3600 * 1000;
        const candidateClaims = [targetState, directState, ...matchedStates]
            .filter(s => s && typeof s === 'object' && s.state !== 'resolved' && s.claimedAt)
            .map(s => Number(s.claimedAt))
            .filter(ts => Number.isFinite(ts) && ts > 0 && (Date.now() - ts) <= maxClaimAgeMs);
        const effectiveClaimedMs = candidateClaims.length > 0 ? Math.min(...candidateClaims) : null;
        const claimedAtDate = effectiveClaimedMs ? new Date(effectiveClaimedMs) : null;
        const durationSeconds = effectiveClaimedMs ? Math.max(0, Math.round((Date.now() - effectiveClaimedMs) / 1000)) : 0;

        // Log resolved ticket con categoría y tiempo de resolución (de-duplicado en ventana de 2 horas)
        try {
            const [existingRows] = await pool.query(
                `SELECT id FROM resolved_tickets_log 
                 WHERE (phone = ? OR phone LIKE ?) 
                   AND agent = ? 
                   AND resolvedAt >= NOW() - INTERVAL 2 HOUR 
                 ORDER BY id DESC LIMIT 1`,
                [cleanPhone, `%${last10}%`, agentName]
            );

            if (existingRows && existingRows.length > 0) {
                await pool.query(
                    `UPDATE resolved_tickets_log 
                     SET resolvedAt = NOW(),
                         claimedAt = COALESCE(claimedAt, ?),
                         durationSeconds = CASE WHEN ? > 0 THEN ? ELSE durationSeconds END,
                         category = ?,
                         customerName = ? 
                     WHERE id = ?`,
                    [claimedAtDate, durationSeconds, durationSeconds, category, customerName, existingRows[0].id]
                );
            } else {
                await pool.query(
                    'INSERT INTO resolved_tickets_log (phone, customerName, agent, category, claimedAt, durationSeconds, resolvedAt) VALUES (?, ?, ?, ?, ?, ?, NOW())',
                    [cleanPhone, customerName, agentName, category, claimedAtDate, durationSeconds]
                );
            }
        } catch (logErr) {
            console.error('[Resolved Log] Error logging resolved ticket:', logErr.message);
        }

        // Actualizar el estado de los tickets en la base de datos MariaDB
        try {
            await pool.query(
                'UPDATE tickets SET status = "resolved", updated_at = NOW() WHERE chat_id IN (?) OR chat_id LIKE ?',
                [uniqueJids, `%${last10}%`]
            );
            await pool.query(
                'UPDATE chats SET status = "bot", updated_at = NOW() WHERE chat_id IN (?) OR customer_phone LIKE ?',
                [uniqueJids, `%${last10}%`]
            );
        } catch (dbErr) {
            console.error('[Tickets DB Resolve] Error actualizando tabla tickets en MariaDB:', dbErr.message);
        }

        // Guardar UNA sola entrada canónica en resolved y eliminar todas las claves duplicadas/huérfanas (@lid, 10 dígitos, sin @c.us)
        const preservedChatJid = targetChatJid || (matchedStates.find(s => s.chatJid && String(s.chatJid).includes('@lid'))?.chatJid) || mergedMeta.chatJid || null;

        for (const k of keysToClean) {
            if (!k || k === canonicalKey) continue;
            userStates.delete(k);
        }

        userStates.set(canonicalKey, {
            ...mergedMeta,
            state: 'resolved',
            agent: agentName,
            claimedAt: null,
            resolvedAt: Date.now(),
            botMuted: false,
            realPhone: canonicalPhone || normalized57 || cleanPhone,
            ...(preservedChatJid ? { chatJid: preservedChatJid } : {})
        });

        for (const targetJid of uniqueJids) {
            const cleanTarget = targetJid.replace('@c.us', '').replace('@lid', '');
            probablyFinishedTickets.delete(cleanTarget);
        }
        probablyFinishedTickets.delete(cleanPhone);
        if (last10) probablyFinishedTickets.delete(last10);
        if (normalized57) probablyFinishedTickets.delete(normalized57);

        // Si el ticket resuelto corresponde a un corte o el cliente tiene filas con 'cortar' en Excel,
        // actualizar la observación a 'cortado (agente fecha)' para evitar re-aperturas automáticas futuras
        if (category === 'Corte / Churn' || (mergedMeta?.advisorReason && mergedMeta.advisorReason.includes('Corte'))) {
            try {
                const { fetchRawData, updateExcelData, getTodayInBogota } = require('../apiService');
                const allRows = await fetchRawData().catch(() => []);
                const todayB = getTodayInBogota ? getTodayInBogota() : new Date();
                const dStr = todayB.toLocaleDateString('es-CO');

                const cutoffDate = new Date(todayB.getFullYear(), todayB.getMonth(), todayB.getDate());
                cutoffDate.setDate(cutoffDate.getDate() + 2);
                const normalizedTargetEmails = Array.isArray(targetEmails)
                    ? targetEmails.map(e => String(e || '').toLowerCase().trim()).filter(Boolean)
                    : [];

                const clientRowsToUpdate = allRows.filter(r => {
                    const rP = String(r.numero || r.Numero || r.whatsapp || '').replace(/\D/g, '');
                    const obs = String(r.observaciones || '').toLowerCase();
                    if (!(last10 && rP.includes(last10) && (obs.includes('cortar') || obs.includes('corte')) && !obs.includes('cortado'))) {
                        return false;
                    }
                    const rowEmail = String(r.correo || r.Correo || '').toLowerCase().trim();
                    if (normalizedTargetEmails.length > 0 && rowEmail && !normalizedTargetEmails.includes(rowEmail)) {
                        return false;
                    }
                    const expRaw = String(r.deben || r.Columna4 || '').trim();
                    if (expRaw) {
                        const isoMatch = expRaw.match(/^(\d{4})-(\d{2})-(\d{2})/);
                        const dmyMatch = expRaw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
                        let expDate = null;
                        if (isoMatch) {
                            expDate = new Date(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]));
                        } else if (dmyMatch) {
                            const yr = dmyMatch[3].length === 2 ? 2000 + Number(dmyMatch[3]) : Number(dmyMatch[3]);
                            expDate = new Date(yr, Number(dmyMatch[2]) - 1, Number(dmyMatch[1]));
                        }
                        if (expDate && !isNaN(expDate.getTime()) && expDate > cutoffDate) {
                            console.log(`[Tickets Resolve] Omitiendo marca 'cortado' en fila ${r.rowNumber || r._rowNumber} (${cleanPhone}): vencimiento vigente (${expRaw})`);
                            return false;
                        }
                    }
                    return true;
                });

                for (const cr of clientRowsToUpdate) {
                    const rowNum = cr.rowNumber || cr._rowNumber;
                    if (rowNum) {
                        const newObs = `cortado (${agentName} ${dStr})`;
                        updateExcelData(rowNum, { "observaciones": newObs })
                            .then(() => console.log(`[Tickets Resolve] Fila ${rowNum} (${cleanPhone}) actualizada en Excel a: "${newObs}"`))
                            .catch(err => console.error(`[Tickets Resolve] Error actualizando fila ${rowNum} en Excel:`, err.message));
                    }
                }
            } catch (cutSyncErr) {
                console.warn('[Tickets Resolve] Error sincronizando corte en Excel:', cutSyncErr.message);
            }
        }

        // Auto-resolver tickets de otras personas que tengan las mismas cuentas/correos
        let resolvedOthersCount = 0;
        if (resolveAll && targetEmails.length > 0) {
            const { getAccountsByPhone } = require('../apiService');
            for (const [otherUserId, otherState] of userStates.entries()) {
                if (!otherState) continue;
                const otherStateStr = typeof otherState === 'object' ? otherState.state : otherState;
                if (otherStateStr === 'waiting_human' && otherUserId !== userId) {
                    const otherPhone = otherUserId.replace('@c.us', '');
                    try {
                        const otherAccs = await getAccountsByPhone(otherPhone);
                        const hasSharedEmail = otherAccs.some(a => {
                            const email = (a.correo || a.Correo || '').toLowerCase().trim();
                            return email && targetEmails.includes(email);
                        });
                        if (hasSharedEmail) {
                            const otherStateData = typeof otherState === 'object' ? otherState : { state: otherState };
                            const otherAgentName = bodyAgentName || otherStateData.agent || 'Bot / Sistema';
                            const otherCustomerName = await getRealCustomerName(otherPhone, otherStateData.nombre);

                            try {
                                const [existingOther] = await pool.query(
                                    `SELECT id FROM resolved_tickets_log 
                                     WHERE (phone = ? OR phone LIKE ?) 
                                       AND agent = ? 
                                       AND resolvedAt >= NOW() - INTERVAL 2 HOUR 
                                     LIMIT 1`,
                                    [otherPhone, `%${otherPhone.slice(-10)}%`, otherAgentName]
                                );
                                if (!existingOther || existingOther.length === 0) {
                                    await pool.query(
                                        'INSERT INTO resolved_tickets_log (phone, customerName, agent, category, resolvedAt) VALUES (?, ?, ?, ?, NOW())',
                                        [otherPhone, otherCustomerName, otherAgentName, category]
                                    );
                                }
                            } catch (logErr) { }

                            userStates.set(otherUserId, {
                                ...otherStateData,
                                state: 'resolved',
                                agent: otherAgentName,
                                resolvedAt: Date.now(),
                                botMuted: false
                            });
                            resolvedOthersCount++;
                        }
                    } catch (e) {
                        console.error('[Tickets Resolve] Error al emparejar otro teléfono:', otherPhone, e.message);
                    }
                }
            }
        }

        saveUserStates();
        console.log(`[Tickets Resolve] ✅ Ticket para ${cleanPhone} (y ${uniqueJids.length} JIDs asociados) resuelto exitosamente.`);

        let message = 'Ticket resuelto y bot reactivado';
        if (resolvedOthersCount > 0) {
            message += `. También se resolvieron automáticamente ${resolvedOthersCount} ticket(s) con la misma cuenta compartida.`;
        }

        res.json({ success: true, message });
    } catch (e) {
        console.error('[Tickets Resolve] Error resolviendo ticket:', e);
        res.status(500).json({ success: false, message: e.message || 'Error interno al resolver el ticket', error: e.message });
    }
});

// === ENDPOINT DE MÉTRICAS DE PRODUCTIVIDAD Y DESEMPEÑO DE ASESORES ===
app.get('/api/admin/metrics/agent-performance', async (req, res) => {
    try {
        const { startDate, endDate } = req.query;

        let query = `SELECT id, phone, customerName, agent, category, claimedAt, durationSeconds, resolvedAt FROM resolved_tickets_log`;
        let params = [];

        if (startDate && endDate) {
            query += ` WHERE resolvedAt BETWEEN ? AND ?`;
            params.push(startDate + ' 00:00:00', endDate + ' 23:59:59');
        }

        query += ` ORDER BY resolvedAt DESC LIMIT 500`;

        const [rows] = await pool.query(query, params);

        const agentStats = {};
        rows.forEach(r => {
            const agent = r.agent || 'Sin Asesor';
            if (!agentStats[agent]) {
                agentStats[agent] = {
                    agentName: agent,
                    totalResolved: 0,
                    categories: {},
                    totalDurationSeconds: 0,
                    avgDurationSeconds: 0
                };
            }

            agentStats[agent].totalResolved++;
            const cat = r.category || 'Atención General';
            agentStats[agent].categories[cat] = (agentStats[agent].categories[cat] || 0) + 1;

            if (r.durationSeconds > 0) {
                agentStats[agent].totalDurationSeconds += r.durationSeconds;
            }
        });

        Object.values(agentStats).forEach(stat => {
            if (stat.totalResolved > 0 && stat.totalDurationSeconds > 0) {
                stat.avgDurationSeconds = Math.round(stat.totalDurationSeconds / stat.totalResolved);
            }
        });

        res.json({
            success: true,
            totalLogs: rows.length,
            agentStats: Object.values(agentStats),
            logs: rows
        });
    } catch (e) {
        console.error('[Metrics Error]', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/admin/tickets/archive', async (req, res) => {
    try {
        const { phone, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const userId = phone.includes('@') ? phone : phone + '@c.us';
        userStates.delete(userId);
        return res.json({ success: true, message: 'Ticket archivado' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/admin/tickets/create', express.json(), async (req, res) => {
    try {
        const { phone, name, reason, agentName, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
        if (!phone) return res.status(400).json({ success: false, message: 'Falta el número de teléfono' });

        // Clean and format phone number to JID format
        const cleanPhone = phone.replace(/\D/g, '');
        const jid = `${cleanPhone}@c.us`;

        // Check if there is already a state, or create one
        const existingState = userStates.get(jid) || {};

        // Try to resolve name from accounts or contacts if not provided
        let resolvedName = name || existingState.nombre;
        if (!resolvedName || resolvedName === 'Cliente' || resolvedName === 'Cliente WhatsApp') {
            try {
                const { getAccountsByPhone } = require('../apiService');
                const accounts = await getAccountsByPhone(cleanPhone);
                if (accounts && accounts.length > 0) {
                    const first = accounts[0].Nombre || accounts[0].nombre || "";
                    const last = accounts[0].apellido || accounts[0].Apellido || "";
                    resolvedName = `${first} ${last}`.trim();
                }
            } catch (err) { }
            if (!resolvedName) {
                try {
                    const { searchContactByPhone } = require('../googleContactsService');
                    resolvedName = await searchContactByPhone(cleanPhone).catch(() => null);
                } catch (e) { }
            }
        }
        if (!resolvedName) {
            resolvedName = `Cliente ${cleanPhone}`;
        }

        const newState = {
            ...existingState,
            state: 'waiting_human',
            agent: agentName || null,
            nombre: resolvedName,
            lastMessage: 'Chat iniciado por asesor',
            lastMessageTime: Date.now(),
            advisorReason: reason || 'Contacto directo'
        };

        userStates.set(jid, newState);

        // Intenta silenciar las respuestas del bot
        try {
            await pool.query('INSERT INTO user_modes (phone, mode) VALUES (?, ?) ON DUPLICATE KEY UPDATE mode = ?', [cleanPhone, 'human', 'human']);
        } catch (e) { }

        res.json({
            success: true,
            message: 'Ticket creado y chat iniciado correctamente',
            ticket: {
                userId: jid,
                phone: cleanPhone,
                nombre: resolvedName,
                state: 'waiting_human',
                agent: agentName || null,
                lastMessage: 'Chat iniciado por asesor',
                lastMessageTime: Date.now(),
                summary: `🚨 Motivo: "${reason || 'Contacto directo'}"`,
                accounts: []
            }
        });
    } catch (e) {
        console.error('[Create Ticket] Error:', e.message);
        res.status(500).json({ success: false, message: e.message });
    }
});

let engineeringMetricsCache = { expiresAt: 0, data: null };

async function getEngineeringActivityMetrics() {
    if (engineeringMetricsCache.data && Date.now() < engineeringMetricsCache.expiresAt) {
        return engineeringMetricsCache.data;
    }
    const { execFileSync } = require('child_process');
    const colDateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' });
    const todayStr = colDateFmt.format(new Date());
    const monthPrefix = todayStr.slice(0, 7);
    const monthStartStr = `${monthPrefix}-01`;
    const since35dDate = colDateFmt.format(new Date(Date.now() - 35 * 86400000));
    const sevenDaysAgoMs = Date.now() - 7 * 86400000;

    const readLocalRepoCommits = (repoDir, repoName, sinceDateStr) => {
        try {
            if (!fs.existsSync(path.join(repoDir, '.git'))) return [];
            const raw = execFileSync(
                'git',
                ['-C', repoDir, 'log', `--since=${sinceDateStr} 00:00:00 -0500`, '--pretty=format:%h|%aI|%an|%s'],
                { encoding: 'utf8', timeout: 4000 }
            );
            return String(raw || '')
                .split('\n')
                .map(line => line.trim())
                .filter(Boolean)
                .map(line => {
                    const firstSep = line.indexOf('|');
                    const secondSep = line.indexOf('|', firstSep + 1);
                    const thirdSep = line.indexOf('|', secondSep + 1);
                    if (firstSep === -1 || secondSep === -1 || thirdSep === -1) return null;
                    return {
                        repo: repoName,
                        hash: line.slice(0, firstSep),
                        dateIso: line.slice(firstSep + 1, secondSep),
                        author: line.slice(secondSep + 1, thirdSep),
                        subject: line.slice(thirdSep + 1)
                    };
                })
                .filter(Boolean);
        } catch (err) {
            console.warn(`[Engineering Metrics] No se pudo leer git log de ${repoName}:`, err.message);
            return [];
        }
    };

    const whatbotCommits = readLocalRepoCommits(ROOT_DIR, 'whatbot', since35dDate);
    let sheeritpageCommits = readLocalRepoCommits(path.resolve(ROOT_DIR, '../sheeritpage'), 'sheeritpage', since35dDate);

    if (sheeritpageCommits.length === 0) {
        try {
            const headers = { 'Accept': 'application/vnd.github+json', 'User-Agent': 'whatbot-metrics' };
            if (process.env.GITHUB_TOKEN) {
                headers['Authorization'] = `Bearer ${process.env.GITHUB_TOKEN}`;
            }
            const ghRes = await fetch(
                `https://api.github.com/repos/developer-lifee/sheeritpage/commits?per_page=100&since=${encodeURIComponent(monthStartStr + 'T00:00:00-05:00')}`,
                { headers, signal: AbortSignal.timeout(4000) }
            );
            if (ghRes.ok) {
                const ghData = await ghRes.json();
                if (Array.isArray(ghData)) {
                    sheeritpageCommits = ghData.map(item => ({
                        repo: 'sheeritpage',
                        hash: String(item.sha || '').slice(0, 7),
                        dateIso: item.commit?.author?.date || item.commit?.committer?.date || '',
                        author: item.commit?.author?.name || '',
                        subject: String(item.commit?.message || '').split('\n')[0]
                    })).filter(c => c.dateIso);
                }
            }
        } catch (ghErr) {
            console.warn('[Engineering Metrics] Fallback GitHub API sheeritpage omitido:', ghErr.message);
        }
    }

    // Separar commits automáticos de Errors bot (Antigravity CLI, originados en reportes del equipo) de los commits propios de Esteban
    const isAutomatedCommit = (c) => /antigravity cli/i.test(String(c.author || ''));
    const sortedAll = [...whatbotCommits, ...sheeritpageCommits].sort(
        (a, b) => new Date(b.dateIso).getTime() - new Date(a.dateIso).getTime()
    );
    const allCommits = sortedAll.filter(c => !isAutomatedCommit(c));
    const errorsBotCommits = sortedAll.filter(isAutomatedCommit);
    let errorsBotToday = 0;
    let errorsBot7d = 0;
    let errorsBot30d = 0;
    let errorsBotMonth = 0;
    const thirtyDaysAgoMs = Date.now() - 30 * 86400000;
    for (const c of errorsBotCommits) {
        const dt = new Date(c.dateIso);
        if (isNaN(dt.getTime())) continue;
        const cDay = colDateFmt.format(dt);
        if (cDay === todayStr) errorsBotToday++;
        if (dt.getTime() >= sevenDaysAgoMs) errorsBot7d++;
        if (dt.getTime() >= thirtyDaysAgoMs) errorsBot30d++;
        if (cDay.slice(0, 7) === monthPrefix) errorsBotMonth++;
    }
    let firstCommitTodayAt = null;
    let lastCommitTodayAt = null;

    const byRepo = {
        whatbotToday: 0, sheeritpageToday: 0,
        whatbot7d: 0, sheeritpage7d: 0,
        whatbot30d: 0, sheeritpage30d: 0,
        whatbotMonth: 0, sheeritpageMonth: 0
    };
    let commitsToday = 0;
    let commits7d = 0;
    let commits30d = 0;
    let commitsMonth = 0;

    for (const c of allCommits) {
        const dt = new Date(c.dateIso);
        if (isNaN(dt.getTime())) continue;
        const cDay = colDateFmt.format(dt);
        const cMonth = cDay.slice(0, 7);
        const isWhatbot = c.repo === 'whatbot';

        if (cDay === todayStr) {
            commitsToday++;
            if (!firstCommitTodayAt || dt < new Date(firstCommitTodayAt)) firstCommitTodayAt = dt.toISOString();
            if (!lastCommitTodayAt || dt > new Date(lastCommitTodayAt)) lastCommitTodayAt = dt.toISOString();
            if (isWhatbot) byRepo.whatbotToday++; else byRepo.sheeritpageToday++;
        }
        if (dt.getTime() >= sevenDaysAgoMs) {
            commits7d++;
            if (isWhatbot) byRepo.whatbot7d++; else byRepo.sheeritpage7d++;
        }
        if (dt.getTime() >= thirtyDaysAgoMs) {
            commits30d++;
            if (isWhatbot) byRepo.whatbot30d++; else byRepo.sheeritpage30d++;
        }
        if (cMonth === monthPrefix) {
            commitsMonth++;
            if (isWhatbot) byRepo.whatbotMonth++; else byRepo.sheeritpageMonth++;
        }
    }

    const payload = {
        owner: 'Esteban',
        commitsToday,
        commits7d,
        commits30d,
        commitsMonth,
        byRepo,
        firstCommitTodayAt,
        lastCommitTodayAt,
        errorsBotToday,
        errorsBot7d,
        errorsBot30d,
        errorsBotMonth,
        recentCommits: allCommits.slice(0, 25)
    };
    engineeringMetricsCache = { expiresAt: Date.now() + 5 * 60 * 1000, data: payload };
    return payload;
}

let coachingMetricsCache = { expiresAt: 0, data: null };
async function getCoachingActivityMetrics() {
    if (coachingMetricsCache.data && Date.now() < coachingMetricsCache.expiresAt) {
        return coachingMetricsCache.data;
    }
    const GROUP_LABELS = {
        '120363161345379149@g.us': 'Junta / Operación',
        '120363427163636523@g.us': 'Errors bot',
        '120363102144405222@g.us': 'Admin Sheerit',
        '120363427611461110@g.us': 'Reembolsos'
    };
    const ownerFilter = `(
        sender_id = '267091416482023@lid'
        OR LOWER(COALESCE(sender_name, '')) LIKE '%esteban%'
        OR LOWER(COALESCE(sender_name, '')) LIKE '%david avila%'
        OR LOWER(COALESCE(sender_name, '')) LIKE '%homopasivo%'
    )`;
    const [totalsRows] = await pool.query(`
        SELECT
            SUM(DATE(DATE_SUB(created_at, INTERVAL 5 HOUR)) = DATE(DATE_SUB(NOW(), INTERVAL 5 HOUR))) AS today_cnt,
            SUM(created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)) AS d7_cnt,
            SUM(created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)) AS d30_cnt,
            SUM(DATE_FORMAT(DATE_SUB(created_at, INTERVAL 5 HOUR), '%Y-%m') = DATE_FORMAT(DATE_SUB(NOW(), INTERVAL 5 HOUR), '%Y-%m')) AS month_cnt
        FROM messages
        WHERE chat_id LIKE '%@g.us'
          AND ${ownerFilter}
    `);
    const [groupRows] = await pool.query(`
        SELECT chat_id, COUNT(*) AS month_cnt,
               SUM(DATE(DATE_SUB(created_at, INTERVAL 5 HOUR)) = DATE(DATE_SUB(NOW(), INTERVAL 5 HOUR))) AS today_cnt
        FROM messages
        WHERE chat_id LIKE '%@g.us'
          AND ${ownerFilter}
          AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)
        GROUP BY chat_id
        ORDER BY month_cnt DESC
    `);
    const t = (totalsRows && totalsRows[0]) || {};
    const payload = {
        owner: 'Esteban',
        messagesToday: Number(t.today_cnt || 0),
        messages7d: Number(t.d7_cnt || 0),
        messages30d: Number(t.d30_cnt || 0),
        messagesMonth: Number(t.month_cnt || 0),
        byGroup: (groupRows || []).map(g => ({
            chatId: g.chat_id,
            label: GROUP_LABELS[g.chat_id] || g.chat_id,
            today: Number(g.today_cnt || 0),
            last30d: Number(g.month_cnt || 0)
        }))
    };
    coachingMetricsCache = { expiresAt: Date.now() + 5 * 60 * 1000, data: payload };
    return payload;
}

app.get('/api/admin/tickets/metrics', async (req, res) => {
    try {
        const [summary] = await pool.query(`
            SELECT agent, COUNT(DISTINCT phone) as count 
            FROM resolved_tickets_log 
            GROUP BY agent 
            ORDER BY count DESC
        `);

        const [summaryToday] = await pool.query(`
            SELECT agent, COUNT(DISTINCT phone) as count 
            FROM resolved_tickets_log 
            WHERE DATE(DATE_SUB(resolvedAt, INTERVAL 5 HOUR)) = DATE(DATE_SUB(NOW(), INTERVAL 5 HOUR))
            GROUP BY agent 
            ORDER BY count DESC
        `);

        const [weeklyFlow] = await pool.query(`
            SELECT 
                DATE_FORMAT(DATE_SUB(resolvedAt, INTERVAL 5 HOUR), '%d/%m') as day_label, 
                agent,
                COUNT(DISTINCT phone) as count 
            FROM resolved_tickets_log 
            WHERE resolvedAt >= DATE_SUB(NOW(), INTERVAL 7 DAY)
            GROUP BY DATE(DATE_SUB(resolvedAt, INTERVAL 5 HOUR)), day_label, agent
            ORDER BY DATE(DATE_SUB(resolvedAt, INTERVAL 5 HOUR)) ASC, count DESC
        `);

        const [recent] = await pool.query(`
            SELECT id, phone, customerName, agent, COALESCE(category, 'Atención General') as category, durationSeconds, claimedAt, resolvedAt 
            FROM resolved_tickets_log 
            ORDER BY resolvedAt DESC 
            LIMIT 100
        `);

        // Actividad real en Base de Datos (cortes, renovaciones, ediciones) registrada en system_activity_logs
        let dbActivityToday = [];
        let dbActivity7d = [];
        try {
            const [todayDbRows] = await pool.query(`
                SELECT
                    COALESCE(NULLIF(TRIM(agent_name), ''), agent_email) AS agent,
                    COUNT(*) AS db_actions,
                    SUM(action_type = 'CLIENT_CUT_SERVICE') AS cuts,
                    SUM(action_type = 'CLIENT_UPDATE_EXPIRATION') AS renewals,
                    SUM(action_type = 'CLIENT_UPDATE_FIELDS') AS edits,
                    MIN(created_at) AS first_at,
                    MAX(created_at) AS last_at
                FROM system_activity_logs
                WHERE DATE(created_at) = CURDATE()
                  AND COALESCE(NULLIF(TRIM(agent_name), ''), agent_email) IS NOT NULL
                GROUP BY agent
                ORDER BY db_actions DESC
            `);
            dbActivityToday = todayDbRows || [];

            const [rows7d] = await pool.query(`
                SELECT
                    COALESCE(NULLIF(TRIM(agent_name), ''), agent_email) AS agent,
                    COUNT(*) AS db_actions,
                    SUM(action_type = 'CLIENT_CUT_SERVICE') AS cuts,
                    SUM(action_type = 'CLIENT_UPDATE_EXPIRATION') AS renewals,
                    SUM(action_type = 'CLIENT_UPDATE_FIELDS') AS edits
                FROM system_activity_logs
                WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
                  AND COALESCE(NULLIF(TRIM(agent_name), ''), agent_email) IS NOT NULL
                GROUP BY agent
                ORDER BY db_actions DESC
            `);
            dbActivity7d = (rows7d || []).map(r => ({
                agent: r.agent,
                dbActions: Number(r.db_actions || 0),
                cuts: Number(r.cuts || 0),
                renewals: Number(r.renewals || 0),
                edits: Number(r.edits || 0)
            }));
        } catch (dbActErr) {
            console.warn('[Tickets Metrics] No se pudo consultar system_activity_logs:', dbActErr.message);
        }

        const engineeringActivity = await getEngineeringActivityMetrics().catch(() => ({
            owner: 'Esteban',
            commitsToday: 0,
            commits7d: 0,
            commitsMonth: 0,
            byRepo: { whatbotToday: 0, sheeritpageToday: 0, whatbot7d: 0, sheeritpage7d: 0, whatbotMonth: 0, sheeritpageMonth: 0 },
            recentCommits: []
        }));

        const coachingActivity = await getCoachingActivityMetrics().catch(() => ({
            owner: 'Esteban',
            messagesToday: 0,
            messages7d: 0,
            messages30d: 0,
            messagesMonth: 0,
            byGroup: []
        }));

        const { getContentActivityMetrics } = require('../services/contentTrackingService');
        const contentActivity = await getContentActivityMetrics().catch(() => ({
            owner: 'Carol Cubillos',
            contentToday: 0,
            content7d: 0,
            contentMonth: 0,
            byAgentToday: [],
            recentItems: []
        }));

        const normalizeAgentBucket = (raw) => {
            const trimmed = String(raw || '').trim();
            const low = trimmed.toLowerCase();
            if (
                low === 'esteban' ||
                low === 'esteban (admin)' ||
                low === 'esteban (cli)' ||
                low === 'estebanavila182@outlook.com' ||
                low === 'admin@sheerit.co' ||
                low === 'admin@sheerit.com' ||
                low === 'admin'
            ) {
                return { key: 'esteban', displayName: 'Esteban', isSystem: false };
            }
            if (low === 'bot / sistema' || low === 'sistema') {
                return { key: 'system', displayName: 'Bot / Automatización', isSystem: true };
            }
            return { key: low, displayName: trimmed, isSystem: false };
        };

        const isTestAgentName = (name) => {
            const low = String(name || '').trim().toLowerCase();
            return low === 'test' || low === 'testagent';
        };

        const summaryMap = new Map();
        for (const r of summary) {
            if (isTestAgentName(r.agent)) continue;
            const bucket = normalizeAgentBucket(r.agent);
            if (!bucket.key) continue;
            const cur = summaryMap.get(bucket.key) || { agent: bucket.displayName, count: 0 };
            cur.count += Number(r.count || 0);
            summaryMap.set(bucket.key, cur);
        }
        const normalizedSummary = Array.from(summaryMap.values()).sort((a, b) => b.count - a.count);

        const weeklyFlowMap = new Map();
        for (const r of weeklyFlow) {
            if (isTestAgentName(r.agent)) continue;
            const bucket = normalizeAgentBucket(r.agent);
            if (!bucket.key) continue;
            const mapKey = `${r.day_label}__${bucket.key}`;
            const cur = weeklyFlowMap.get(mapKey) || { day_label: r.day_label, agent: bucket.displayName, count: 0 };
            cur.count += Number(r.count || 0);
            weeklyFlowMap.set(mapKey, cur);
        }
        const normalizedWeeklyFlow = Array.from(weeklyFlowMap.values());

        const db7dMap = new Map();
        for (const r of dbActivity7d) {
            const bucket = normalizeAgentBucket(r.agent);
            if (!bucket.key) continue;
            const cur = db7dMap.get(bucket.key) || {
                agent: bucket.displayName,
                isSystem: bucket.isSystem,
                dbActions: 0,
                cuts: 0,
                renewals: 0,
                edits: 0
            };
            cur.dbActions += Number(r.dbActions || 0);
            cur.cuts += Number(r.cuts || 0);
            cur.renewals += Number(r.renewals || 0);
            cur.edits += Number(r.edits || 0);
            db7dMap.set(bucket.key, cur);
        }
        const normalizedDbActivity7d = Array.from(db7dMap.values())
            .sort((a, b) => Number(a.isSystem) - Number(b.isSystem) || b.dbActions - a.dbActions);

        const mergedTodayMap = new Map();
        for (const r of summaryToday) {
            if (isTestAgentName(r.agent)) continue;
            const { key, displayName, isSystem } = normalizeAgentBucket(r.agent);
            if (!key) continue;
            const existing = mergedTodayMap.get(key) || {
                agent: displayName,
                isSystem,
                ticketsResolved: 0,
                dbActions: 0,
                cuts: 0,
                renewals: 0,
                edits: 0,
                commits: 0,
                contentCount: 0,
                totalRealActions: 0,
                firstActionAt: null,
                lastActionAt: null
            };
            existing.ticketsResolved += Number(r.count || 0);
            existing.totalRealActions = existing.ticketsResolved + existing.dbActions + existing.commits + (existing.contentCount || 0);
            mergedTodayMap.set(key, existing);
        }
        for (const r of dbActivityToday) {
            const { key, displayName, isSystem } = normalizeAgentBucket(r.agent);
            if (!key) continue;
            const existing = mergedTodayMap.get(key) || {
                agent: displayName,
                isSystem,
                ticketsResolved: 0,
                dbActions: 0,
                cuts: 0,
                renewals: 0,
                edits: 0,
                commits: 0,
                contentCount: 0,
                totalRealActions: 0,
                firstActionAt: null,
                lastActionAt: null
            };
            const dbActions = Number(r.db_actions || 0);
            existing.dbActions += dbActions;
            existing.cuts += Number(r.cuts || 0);
            existing.renewals += Number(r.renewals || 0);
            existing.edits += Number(r.edits || 0);
            existing.totalRealActions = existing.ticketsResolved + existing.dbActions + existing.commits + (existing.contentCount || 0);
            existing.firstActionAt = !existing.firstActionAt || (r.first_at && new Date(r.first_at) < new Date(existing.firstActionAt)) ? r.first_at : existing.firstActionAt;
            existing.lastActionAt = !existing.lastActionAt || (r.last_at && new Date(r.last_at) > new Date(existing.lastActionAt)) ? r.last_at : existing.lastActionAt;
            mergedTodayMap.set(key, existing);
        }
        for (const r of (contentActivity.byAgentToday || [])) {
            const { key, displayName, isSystem } = normalizeAgentBucket(r.agent_name);
            if (!key) continue;
            const existing = mergedTodayMap.get(key) || {
                agent: displayName,
                isSystem,
                ticketsResolved: 0,
                dbActions: 0,
                cuts: 0,
                renewals: 0,
                edits: 0,
                commits: 0,
                contentCount: 0,
                totalRealActions: 0,
                firstActionAt: null,
                lastActionAt: null
            };
            existing.contentCount = (existing.contentCount || 0) + Number(r.count || 0);
            existing.totalRealActions = existing.ticketsResolved + existing.dbActions + existing.commits + existing.contentCount;
            existing.firstActionAt = !existing.firstActionAt || (r.first_at && new Date(r.first_at) < new Date(existing.firstActionAt)) ? r.first_at : existing.firstActionAt;
            existing.lastActionAt = !existing.lastActionAt || (r.last_at && new Date(r.last_at) > new Date(existing.lastActionAt)) ? r.last_at : existing.lastActionAt;
            mergedTodayMap.set(key, existing);
        }
        if (engineeringActivity.commitsToday > 0) {
            const existingEst = mergedTodayMap.get('esteban') || {
                agent: 'Esteban',
                isSystem: false,
                ticketsResolved: 0,
                dbActions: 0,
                cuts: 0,
                renewals: 0,
                edits: 0,
                commits: 0,
                contentCount: 0,
                totalRealActions: 0,
                firstActionAt: null,
                lastActionAt: null
            };
            existingEst.commits = engineeringActivity.commitsToday;
            const fc = engineeringActivity.firstCommitTodayAt;
            const lc = engineeringActivity.lastCommitTodayAt;
            if (fc && (!existingEst.firstActionAt || new Date(fc) < new Date(existingEst.firstActionAt))) existingEst.firstActionAt = fc;
            if (lc && (!existingEst.lastActionAt || new Date(lc) > new Date(existingEst.lastActionAt))) existingEst.lastActionAt = lc;
            existingEst.totalRealActions = existingEst.ticketsResolved + existingEst.dbActions + existingEst.commits + (existingEst.contentCount || 0);
            mergedTodayMap.set('esteban', existingEst);
        }
        const realActivityToday = Array.from(mergedTodayMap.values())
            .sort((a, b) => Number(Boolean(a.isSystem)) - Number(Boolean(b.isSystem)) || b.totalRealActions - a.totalRealActions);

        // Métricas automáticas de velocidad y atención real calculadas directo desde timestamps de messages (sin depender de clics en "Resolver")
        let realMessageMetrics = {
            today: { chats: 0, avgFirstResponseSec: null, avgHandlingSec: null },
            last7d: { chats: 0, avgFirstResponseSec: null, avgHandlingSec: null },
            byDay7d: []
        };
        try {
            const [msgMetricRows] = await pool.query(`
                SELECT
                    DATE(DATE_SUB(m.created_at, INTERVAL 5 HOUR)) AS day_col,
                    DATE_FORMAT(DATE_SUB(m.created_at, INTERVAL 5 HOUR), '%d/%m') AS day_label,
                    m.chat_id,
                    MIN(CASE WHEN m.is_from_me = 0 THEN m.created_at END) AS first_in_at,
                    MIN(CASE WHEN m.is_from_me = 1 AND (m.bot_intent IS NULL OR m.bot_intent = '') AND COALESCE(m.body, '') NOT LIKE '%🤖%' THEN m.created_at END) AS first_out_at,
                    MAX(CASE WHEN m.is_from_me = 1 AND (m.bot_intent IS NULL OR m.bot_intent = '') AND COALESCE(m.body, '') NOT LIKE '%🤖%' THEN m.created_at END) AS last_out_at
                FROM messages m
                WHERE m.created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
                  AND m.chat_id NOT LIKE '%@g.us'
                GROUP BY day_col, day_label, m.chat_id
                HAVING first_in_at IS NOT NULL AND first_out_at IS NOT NULL
            `);

            const todayCol = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
            const agg = (arr) => {
                if (!arr.length) return { chats: 0, avgFirstResponseSec: null, avgHandlingSec: null };
                const frs = arr.map(x => x.frSec).filter(v => v !== null && v >= 0 && v <= 86400);
                const hds = arr.map(x => x.hdSec).filter(v => v !== null && v >= 0 && v <= 86400);
                return {
                    chats: arr.length,
                    avgFirstResponseSec: frs.length ? Math.round(frs.reduce((a, b) => a + b, 0) / frs.length) : null,
                    avgHandlingSec: hds.length ? Math.round(hds.reduce((a, b) => a + b, 0) / hds.length) : null
                };
            };

            const allParsed = (msgMetricRows || []).map(r => {
                const tIn = new Date(r.first_in_at).getTime();
                const tFirstOut = new Date(r.first_out_at).getTime();
                const tLastOut = new Date(r.last_out_at).getTime();
                return {
                    dayCol: r.day_col instanceof Date ? r.day_col.toISOString().slice(0, 10) : String(r.day_col).slice(0, 10),
                    dayLabel: r.day_label,
                    frSec: tFirstOut >= tIn ? Math.round((tFirstOut - tIn) / 1000) : null,
                    hdSec: tLastOut >= tIn ? Math.round((tLastOut - tIn) / 1000) : null
                };
            });

            const todayItems = allParsed.filter(x => x.dayCol === todayCol);
            const byDayMap = new Map();
            for (const x of allParsed) {
                if (!byDayMap.has(x.dayCol)) byDayMap.set(x.dayCol, { label: x.dayLabel, items: [] });
                byDayMap.get(x.dayCol).items.push(x);
            }
            const byDay7d = Array.from(byDayMap.entries())
                .sort((a, b) => a[0].localeCompare(b[0]))
                .map(([dayCol, obj]) => ({ day: dayCol, day_label: obj.label, ...agg(obj.items) }));

            realMessageMetrics = {
                today: agg(todayItems),
                last7d: agg(allParsed),
                byDay7d
            };
        } catch (msgMetErr) {
            console.warn('[Tickets Metrics] Error calculando realMessageMetrics:', msgMetErr.message);
        }

        res.json({
            success: true,
            summary: normalizedSummary,
            summaryToday,
            recent,
            weeklyFlow: normalizedWeeklyFlow,
            realActivityToday,
            dbActivity7d: normalizedDbActivity7d,
            engineeringActivity,
            coachingActivity,
            contentActivity,
            realMessageMetrics
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});
}

module.exports = {
    registerAdminTicketRoutes
};
