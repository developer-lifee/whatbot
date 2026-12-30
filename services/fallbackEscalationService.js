/**
 * Fallback empático con IA y escalación automática a asesor/proveedor.
 * Extraído de index.js siguiendo el patrón Strangler Fig.
 */
const { pool } = require('../database');
const { generateEmpatheticFallback } = require('../aiService');
const { getQueuePosition } = require('../supportScheduleService');

function createFallbackEscalationHandler(ctx = {}) {
    const {
        getClient,
        userStates,
        GROUP_ID,
        safeReply,
        applyLabelToChat,
        isNameIncomplete,
        saveUserStates
    } = ctx;
    void pool; void generateEmpatheticFallback; void getQueuePosition;
    void safeReply; void applyLabelToChat; void isNameIncomplete; void saveUserStates;

async function processFallbackWithEscalation(message, userId, isMedia, mediaData, historyText) {
    const phoneNumber = userId.replace('@c.us', '').replace(/\D/g, '');
    let userAccounts = [];
    try { userAccounts = await getAccountsByPhone(phoneNumber); } catch (e) { }

    // --- NUEVO: DETECTAR PROMESA DE PAGO Y DEPOSITAR OBSERVACIÓN EN EXCEL ---
    try {
        const { detectPaymentPromise } = require('../aiService');
        const promiseResult = await detectPaymentPromise(message.body || "", historyText);
        if (promiseResult && promiseResult.isPromise && userAccounts.length > 0) {
            let targetAccount = null;
            if (userAccounts.length === 1) {
                targetAccount = userAccounts[0];
            } else if (userAccounts.length > 1) {
                if (promiseResult.platform) {
                    const term = promiseResult.platform.toLowerCase();
                    targetAccount = userAccounts.find(acc => (acc.Streaming || "").toLowerCase().includes(term));
                }
                if (!targetAccount) {
                    const { getJsDateFromExcel } = require('../apiService');
                    const sortedAccounts = [...userAccounts].sort((a, b) => {
                        const dA = getJsDateFromExcel(a.deben || a.vencimiento) || new Date(0);
                        const dB = getJsDateFromExcel(b.deben || b.vencimiento) || new Date(0);
                        return dA - dB;
                    });
                    targetAccount = sortedAccounts[0];
                }
            }

            if (targetAccount && targetAccount._rowNumber && promiseResult.dateStr) {
                const { updateExcelData } = require('../apiService');

                // Validar límite máximo de 14 días
                let withinLimit = true;
                let promiseDiffDays = 0;
                let formattedNoteDate = promiseResult.dateStr;
                try {
                    const promiseDate = new Date(promiseResult.dateStr + 'T12:00:00');
                    const today = new Date();
                    today.setHours(0, 0, 0, 0);

                    const diffTime = promiseDate - today;
                    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

                    if (diffDays > 14 || diffDays < 0) {
                        withinLimit = false;
                        console.log(`[Promesa de Pago] Ignorada para fila ${targetAccount._rowNumber} por superar el límite de 14 días: ${diffDays} días.`);
                    } else {
                        promiseDiffDays = diffDays;
                        // Formatear a DD/MM para que sea más legible y estético en el Excel
                        const day = String(promiseDate.getDate()).padStart(2, '0');
                        const month = String(promiseDate.getMonth() + 1).padStart(2, '0');
                        formattedNoteDate = `${day}/${month}`;
                    }
                } catch (parseErr) {
                    console.error("Error al calcular diferencia de fecha para promesa de pago:", parseErr.message);
                }

                if (withinLimit) {
                    const finalObservation = `paga el ${formattedNoteDate} (bot)`;
                    await updateExcelData(targetAccount._rowNumber, { "observaciones": finalObservation });
                    console.log(`[Promesa de Pago] Auto-guardada en Excel fila ${targetAccount._rowNumber}: ${finalObservation}`);
                    const hasExplicitHour = /\b\d{1,2}(:\d{2})?\s*(am|pm|a\.m\.|p\.m\.)\b|\ba\s+las\s+\d{1,2}\b/i.test(message.body || '');
                    if (!message.hasMedia && !hasExplicitHour) {
                        const existingState = userStates.get(userId) || {};
                        userStates.set(userId, {
                            ...existingState,
                            state: 'awaiting_payment_schedule',
                            scheduleRowNumber: targetAccount._rowNumber,
                            scheduleDateStr: formattedNoteDate,
                            schedulePlatform: targetAccount.Streaming || 'tu servicio',
                            timestamp: Date.now()
                        });
                        const dateLabel = promiseDiffDays === 0 ? 'de hoy' : `del ${formattedNoteDate}`;
                        await message.reply(`🤖 ¡Listo! ¿A qué hora deseas agendar el pago ${dateLabel} para tenerlo en cuenta? 😊`);
                        return;
                    }
                }
            }
        }
    } catch (err) {
        console.error("Error en interceptor de promesa de pago:", err.message);
    }

    // Si isMedia y no hay texto, body podría estar vacío, igual se pasa.
    const fallbackResult = await generateEmpatheticFallback(message.body || "", isMedia, historyText, mediaData, userAccounts, userId, userStates);

    // Puede que devuelva solo string si algo falló gravemente, por precaución validamos
    if (typeof fallbackResult === 'string') {
        await safeReply(message, fallbackResult, userId);
        return;
    }

    if (fallbackResult.needsEscalation) {
        const { maybeForwardUnpaidNetAccountToProvider } = require('../services/providerEscalationService');
        maybeForwardUnpaidNetAccountToProvider({
            client: getClient(),
            message,
            userId,
            userAccounts,
            replyText: fallbackResult.replyMessage || '',
            captionText: message.body || '',
            mediaData,
            resolveJidForPhone,
            adminGroupId: GROUP_ID
        }).catch(err => console.error('[ProviderEscalation fallback] Error:', err.message));

        const { isSupportOpen, getSupportScheduleConfig, getQueuePosition } = require('../supportScheduleService');
        const supportStatus = await isSupportOpen();

        // Registrar primero la espera humana para que el usuario sea contado en la cola
        userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });

        const existingSt = userStates.get(userId) || {};
        const isForced = existingSt.isForceBot;
        let replyText = fallbackResult.replyMessage || "";

        if (!supportStatus.open && !isForced) {
            if (!replyText) {
                const { getOfflineReplyMessage } = require('../supportScheduleService');
                replyText = await getOfflineReplyMessage(userId, userStates);
            } else if (!/horario|asesor|descans|turno|mañana/i.test(replyText)) {
                replyText += `\n\n📌 _Nota: en este momento no hay asesores humanos en turno, pero dejé tu caso registrado para revisión apenas iniciemos._`;
            }
        } else {
            const queuePos = getQueuePosition(userId, userStates);
            if (queuePos && !replyText.includes('turno') && !replyText.includes('cola')) {
                replyText += `\n\n📌 *Tu turno en la cola de espera:* #${queuePos}. Te atenderemos lo antes posible. ¡Gracias por tu paciencia!`;
            }
        }

        if (replyText) {
            await safeReply(message, replyText, userId);
        }

        try {
            const chat = await getClient().getChatById(GROUP_ID);
            if (chat) {
                // Resolver contacto y número real para el reporte (LID fix)
                let contact = null;
                try {
                    contact = await message.getContact();
                } catch (e) { }

                let phoneNum = null;
                if (contact) {
                    phoneNum = contact.number || (typeof contact.phoneNumber === 'string' ? contact.phoneNumber : (contact.phoneNumber?.user || contact.phoneNumber?._serialized)) || (contact.id && !contact.id._serialized.includes('@lid') ? contact.id.user : null);
                }
                if (!phoneNum || String(phoneNum).replace(/\D/g, '').length > 13) {
                    const { resolveRealPhoneFromJid } = require('../billingService');
                    phoneNum = await resolveRealPhoneFromJid(userId, getClient());
                }

                const cleanNum = (phoneNum && String(phoneNum).replace(/\D/g, '').length <= 13) ? String(phoneNum).replace(/\D/g, '') : null;
                const contactName = (contact && (contact.name || contact.pushname || contact.shortName)) || null;

                let userTag = "";
                if (contactName && cleanNum) {
                    userTag = `${contactName} (+${cleanNum})`;
                } else if (contactName) {
                    userTag = `${contactName}`;
                } else if (cleanNum) {
                    userTag = `@${cleanNum}`;
                } else {
                    userTag = `Cliente (@${userId.split('@')[0]})`;
                }

                let ticketTag = "";
                const { pool } = require('../database');

                // 1. Upsert del chat en DB (falla silenciosa — no bloquea el ticket)
                try {
                    await pool.query(
                        'INSERT INTO chats (chat_id, customer_phone, last_message_text, updated_at) VALUES (?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE last_message_text = VALUES(last_message_text), updated_at = NOW()',
                        [userId, cleanNum || null, (message.body || '').substring(0, 500)]
                    );
                } catch (chatErr) {
                    console.warn("[Escalamiento] Error actualizando chat en DB (no crítico):", chatErr.message);
                }

                // 2. Crear o actualizar ticket — try/catch propio para que siempre se ejecute
                try {
                    // Evitar duplicar tickets abiertos para la misma conversación
                    const [existingTickets] = await pool.query(
                        'SELECT id FROM tickets WHERE chat_id = ? AND status = "open" LIMIT 1',
                        [userId]
                    );

                    let tRes = null;
                    if (existingTickets && existingTickets.length > 0) {
                        const existingId = existingTickets[0].id;
                        await pool.query(
                            'UPDATE tickets SET description = ?, updated_at = NOW() WHERE id = ?',
                            [(message.body || 'Revisión de soporte requerida').substring(0, 500), existingId]
                        );
                        tRes = { insertId: existingId };
                        console.log(`[Escalamiento] Ticket existente actualizado: TK-${existingId}`);
                    } else {
                        const [insRes] = await pool.query(
                            'INSERT INTO tickets (chat_id, title, description, status, priority) VALUES (?, ?, ?, ?, ?)',
                            [
                                userId,
                                `Escalamiento IA: ${fallbackResult.escalationSummary || 'Atención de Asesor'}`,
                                (message.body || 'Revisión de soporte requerida').substring(0, 500),
                                'open',
                                'high'
                            ]
                        );
                        tRes = insRes;
                        console.log(`[Escalamiento] ✅ Nuevo ticket creado: TK-${insRes.insertId}`);
                    }
                    if (tRes && tRes.insertId) {
                        ticketTag = ` (#TK-${tRes.insertId})`;
                    }
                } catch (tErr) {
                    console.error("[Escalamiento] ❌ Error guardando ticket en DB:", tErr.message);
                }


                let accountsInfo = '';
                if (userAccounts && userAccounts.length > 0) {
                    const activeAccs = userAccounts.slice(0, 3).map(a => `• *${a.Streaming || 'Servicio'}*: \`${a.correo || 'N/A'}\``).join('\n');
                    accountsInfo = `\n📺 *Cuentas registradas:*\n${activeAccs}\n`;
                }

                const escalationMsg = `🚨 *ESCALAMIENTO IA SOPORTE*${ticketTag} de ${userTag}\n${accountsInfo}\n${fallbackResult.escalationSummary || 'Revisión manual requerida.'}`;

                let mediaToSend = null;
                if (mediaData) {
                    const singleMedia = Array.isArray(mediaData) ? mediaData[0] : mediaData;
                    if (singleMedia && singleMedia.data) {
                        const { MessageMedia } = require('whatsapp-web.js');
                        const mime = singleMedia.mimeType || singleMedia.mimetype || 'image/jpeg';
                        mediaToSend = new MessageMedia(mime, singleMedia.data);
                    }
                }
                if (!mediaToSend && message && message.hasMedia) {
                    const downloaded = await downloadMediaWithRetry(message);
                    if (downloaded && downloaded.data) {
                        const { MessageMedia } = require('whatsapp-web.js');
                        mediaToSend = new MessageMedia(downloaded.mimetype || 'image/jpeg', downloaded.data);
                    }
                }

                if (mediaToSend) {
                    try {
                        await chat.sendMessage(mediaToSend, { caption: escalationMsg });
                    } catch (captionErr) {
                        await chat.sendMessage(escalationMsg);
                        await chat.sendMessage(mediaToSend);
                    }
                } else {
                    await chat.sendMessage(escalationMsg);
                }
            }
        } catch (e) { console.error('Error enviando escalamiento:', e); }
        globalLastPaymentUserId = userId;
    } else {
        if (fallbackResult.replyMessage) {
            await safeReply(message, fallbackResult.replyMessage, userId);
        }
    }
}

    return { processFallbackWithEscalation };
}

module.exports = {
    createFallbackEscalationHandler
};
