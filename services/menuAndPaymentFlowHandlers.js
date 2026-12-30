/**
 * Handlers de menú principal, modificación de renovaciones y selección de método de pago.
 * Extraídos de index.js siguiendo el patrón Strangler Fig.
 */
const { detectPaymentMethod, isPaymentReceipt, generateEmpatheticFallback } = require('../aiService');
const { getAccountsByPhone } = require('../apiService');
const { processCheckCredentials, processCheckPrices } = require('../billingService');
const { getChatHistoryText, handleSubscriptionInterest, startPurchaseProcess } = require('../salesService');
const { isExplicitPaymentMessage } = require('./messageClassificationService');

function createMenuAndPaymentFlowHandlers(ctx = {}) {
    const {
        getClient,
        userStates,
        GROUP_ID,
        handleAwaitingPaymentConfirmation,
        processFallbackWithEscalation,
        downloadMediaWithRetry,
        safeReply,
        hasRecentHumanMessage,
        tryHandlePaymentPromise,
        getDurationMonths
    } = ctx;
    void detectPaymentMethod; void isPaymentReceipt; void generateEmpatheticFallback;
    void getAccountsByPhone; void processCheckCredentials; void processCheckPrices;
    void getChatHistoryText; void handleSubscriptionInterest; void startPurchaseProcess;
    void isExplicitPaymentMessage;

async function handleMainMenuSelection(message, userId, detection, isMedia = false, singleMediaData = null) {
    const inputToUse = message.body || "";
    const existingState = userStates.get(userId) || {};
    const foundName = existingState.nombre || null;
    const userSelection = message.body.trim();
    switch (userSelection) {
        case '1':
            const existing = userStates.get(userId) || {};
            if (detection && detection.detectedPlatform) {
                console.log(`[Menu Context] Usuario seleccionó 1 pero ya había mencionado: ${detection.detectedPlatform}`);
                userStates.set(userId, { ...existing, state: 'awaiting_purchase_platforms', nombre: foundName });
                await handleSubscriptionInterest(message, userId, userStates, getClient(), GROUP_ID);
            } else {
                await startPurchaseProcess(message, userId, userStates);
            }
            return;
        case '2':
            await processCheckCredentials(userId, getClient(), message.body, "", userStates);
            return;
        case '3':
            await processCheckPrices(message, userId, userStates, inputToUse, detection ? detection.detectedPlatform : null, 1);
            return;
        case '4':
            await message.reply("🤖 *Soporte Técnico Sheerit*\n\nPor favor describe tu problema detalladamente o envíame una captura de pantalla del error que estás experimentando. Te guiaré paso a paso para solucionarlo.\n\n⚠️ *Nota:* Nuestra atención es **exclusivamente por chat**, no atendemos llamadas.\n\nSi el problema es complejo, escribe *5* en cualquier momento para hablar con un asesor humano.");
            return;
        case '5':
            await message.reply("🤖 Para poder ayudarte mejor y resolver tu solicitud lo antes posible, por favor escribe detalladamente qué necesitas consultar con el asesor (ej. dudas sobre un pago, cambio de plan, soporte técnico, etc.).\n\nEl bot analizará tu respuesta y, si es necesario, te comunicará con un asesor de inmediato.");
            userStates.set(userId, { state: 'awaiting_advisor_reason', nombre: foundName });
            return;
        default:
            if (detection) {
                if (detection.intent === 'comprar') {
                    userStates.set(userId, { state: 'awaiting_purchase_platforms' });
                    await handleSubscriptionInterest(message, userId, userStates, getClient(), GROUP_ID);
                    return;
                } else if (detection.intent === 'pagar' || detection.intent === 'renovar') {
                    const lastValidated = existingState.lastPaymentValidated || 
                                          (userStates.get(userId) && userStates.get(userId).lastPaymentValidated) || 0;
                    if (lastValidated && (Date.now() - lastValidated < 1000 * 60 * 20)) {
                        console.log(`[Menu Intent ${detection.intent}] Pago recién validado para @${userId} (<20m).`);
                        await message.reply("🤖 ¡Tu pago ya fue recibido y verificado con éxito! 🎉 Nuestro equipo ya tiene tu servicio en proceso de entrega/activación. ¡Muchas gracias por tu paciencia! 😊");
                        return;
                    }
                    if (!message.hasMedia && isExplicitPaymentMessage(inputToUse || message.body)) {
                        console.log(`[Menu Intent ${detection.intent}] Cliente @${userId} afirma haber pagado sin comprobante: "${inputToUse || message.body}".`);
                        await message.reply("🤖 ¡Hola! Para poder verificar tu pago y proceder con la entrega/renovación de inmediato, por favor envíanos la *captura de pantalla o foto del comprobante de transferencia* 📸. ¡Quedo muy atento! 😊");
                        userStates.set(userId, { ...existingState, state: 'awaiting_payment_confirmation' });
                        return;
                    }
                    if (await tryHandlePaymentPromise(message, userId, userStates, inputToUse || message.body, null)) return;
                    const durationMonths = getDurationMonths(detection, inputToUse);
                    await processCheckPrices(message, userId, userStates, inputToUse, detection.detectedPlatform, durationMonths);
                    return;
                } else if (detection.intent === 'credenciales') {
                    await processCheckCredentials(userId, getClient(), message.body, "", userStates);
                    return;
                } else if (detection.intent === 'duda_contexto') {
                    // Limpiar estado de menú para permitir conversación fluida
                    userStates.delete(userId);
                    const history = await getChatHistoryText(message);
                    const phoneForAccounts = existingState.realPhone || userId.replace(/@.*/, '').replace(/\D/g, '');
                    let accounts = [];
                    try { accounts = await getAccountsByPhone(phoneForAccounts, foundName); } catch (e) { }
                    const fallback = await generateEmpatheticFallback(message.body || "", isMedia, history, singleMediaData, accounts, userId, userStates);
                    if (fallback && fallback.replyMessage) {
                        await message.reply(fallback.replyMessage);
                    }
                    return;
                } else if (detection.intent === 'soporte') {
                    if (await hasRecentHumanMessage(message)) {
                        console.log(`[Bypass Bot Reply] Silenciando respuesta 'soporte' por conversación humana activa reciente.`);
                        userStates.set(userId, { state: 'waiting_human', waiting_human_mode: 'advisor', lastHumanInteraction: Date.now() });
                        return;
                    }
                    const cleanMenuSupport = (message.body || '').toLowerCase().trim();
                    const isExplicitHuman = cleanMenuSupport.includes('asesor') || cleanMenuSupport.includes('humano') || cleanMenuSupport === '5';

                    if (!isExplicitHuman || isMedia || message.hasMedia) {
                        const history = await getChatHistoryText(message);
                        const phoneForAccounts = existingState.realPhone || userId.replace(/@.*/, '').replace(/\D/g, '');
                        let accounts = [];
                        try { accounts = await getAccountsByPhone(phoneForAccounts, foundName); } catch (e) { }
                        const fallback = await generateEmpatheticFallback(message.body || "", isMedia || Boolean(message.hasMedia), history, singleMediaData, accounts, userId, userStates);
                        if (fallback && fallback.replyMessage) {
                            await safeReply(message, fallback.replyMessage, userId);
                            if (fallback.needsEscalation) {
                                userStates.set(userId, { ...existingState, state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot', advisorReason: (message.body || '').trim() || 'Soporte técnico' });
                            }
                            return;
                        }
                        await safeReply(message, `🤖 ¡Hola! Para poder ayudarte a resolverlo de inmediato, por favor **cuéntame qué plataforma es y qué te aparece en pantalla, o envíame una foto o captura de pantalla del error**. 📸`, userId);
                        userStates.set(userId, { ...existingState, state: 'awaiting_support_details', timestamp: Date.now(), nombre: foundName });
                        return;
                    }

                    const { isSupportOpen, getSupportScheduleConfig, getQueuePosition } = require('../supportScheduleService');
                    const supportStatus = await isSupportOpen();

                    userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });

                    if (!supportStatus.open) {
                        const { getOfflineReplyMessage } = require('../supportScheduleService');
                        const offlineMsg = await getOfflineReplyMessage(userId, userStates);
                        await safeReply(message, offlineMsg, userId);
                    } else {
                        const queuePos = getQueuePosition(userId, userStates);
                        let replyText = "🤖 Entendido. He transferido tu caso a soporte técnico. Un asesor humano te atenderá lo antes posible.";
                        if (queuePos) {
                            replyText += `\n\n📌 *Tu turno en la cola de espera:* #${queuePos}. ¡Gracias por tu paciencia!`;
                        }
                        await safeReply(message, replyText, userId);
                    }
                    return;
                }
            }

            if (await hasRecentHumanMessage(message)) {
                console.log(`[Bypass Bot Reply] Silenciando respuesta general/fallback por mensaje humano reciente en las últimas 6 horas.`);
                return;
            }
            const history = await getChatHistoryText(message);

            const phoneForAccounts = existingState.realPhone || userId.replace(/@.*/, '').replace(/\D/g, '');
            let accounts = [];
            try { accounts = await getAccountsByPhone(phoneForAccounts, foundName); } catch (e) { }

            const fallbackStart = Date.now();
            const fallback = await generateEmpatheticFallback(message.body || "", isMedia, history, singleMediaData, accounts, userId, userStates);
            const latestState = userStates.get(userId);
            if (latestState && (latestState.botMuted === true || (latestState.lastHumanInteraction && latestState.lastHumanInteraction >= fallbackStart))) {
                console.log(`[Bypass Bot Reply] Abortando respuesta fallback para ${userId}: asesor intervino durante el procesamiento.`);
                return;
            }

            if (fallback.replyMessage && !fallback.replyMessage.includes("Por favor, selecciona una opción válida")) {
                await safeReply(message, fallback.replyMessage, userId);

                if (fallback.needsEscalation) {
                    const chat = await getClient().getChatById(GROUP_ID);
                    if (chat) {
                        const { getClientDisplayInfo } = require('../billingService');
                        const clientInfo = await getClientDisplayInfo(userId, getClient(), message, userStates.get(userId));
                        await chat.sendMessage(`🚨 *ESCALACIÓN DESDE EL MENÚ* (${clientInfo.userTag})\nResumen: ${fallback.escalationSummary}`);
                    }
                    userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot', advisorReason: fallback.escalationSummary }); // No seteamos lastHumanInteraction para permitir reactivación por IA si el cliente pide otra cosa
                }
            } else {
                await message.reply("🤖 Por favor, selecciona una opción válida del menú (1-5), o escribe tu duda para ayudarte.");
            }
            break;
    }
}


async function handleRenewalModification(message, userId, textToUse, stateData) {
    if (!stateData.isRenewal || !stateData.items || stateData.items.length === 0) return false;

    const cleanText = (textToUse || '').trim().toLowerCase();
    if (!cleanText) return false;

    // Si el texto es un número aislado (como "1", "2", "3", "4", "5"), JAMÁS es una modificación de renovación
    if (/^\d+$/.test(cleanText)) {
        return false;
    }

    try {
        const { analyzeRenewalModification } = require('../aiService');
        const modification = await analyzeRenewalModification(textToUse, stateData.items);
        if (modification && modification.shouldModify) {
            console.log(`[Renewal Mod] User requested modification for @${userId}:`, modification);

            const originalItems = stateData.items;
            let updatedItems = [];

            if (modification.rowsToRenew && Array.isArray(modification.rowsToRenew) && modification.rowsToRenew.length > 0) {
                const targetRows = modification.rowsToRenew.map(r => String(r));
                updatedItems = originalItems.filter(item => {
                    const row = String(item._rowNumber || item.index || '');
                    return targetRows.includes(row);
                });
            }

            if (updatedItems.length === 0 && modification.platformsToRenew && modification.platformsToRenew.length > 0) {
                updatedItems = originalItems.filter(item => {
                    const name = (item.Streaming || (item.platform ? item.platform.name : '') || item.name || '').toLowerCase();
                    return modification.platformsToRenew.some(p => name.includes(p.toLowerCase()) || p.toLowerCase().includes(name));
                });
            }

            const excludedItems = originalItems.filter(item => !updatedItems.includes(item));
            const churnRows = excludedItems.map(item => item._rowNumber || item.index).filter(Boolean);
            if (excludedItems.length > 0) {
                const { updateExcelData } = require('../apiService');
                const dateStr = new Date().toLocaleDateString('es-CO');
                for (const row of churnRows) {
                    try {
                        await updateExcelData(row, { "observaciones": `cortar (bot ${dateStr})` });
                        console.log(`[Renewal Mod] Fila ${row} marcada como cortar (bot)`);
                    } catch (e) {
                        console.error(`[Renewal Mod] Error al marcar cortar para fila ${row}:`, e.message);
                    }
                }
            }

            if (updatedItems.length === 0) {
                const excludedNames = excludedItems.map(item => (item.Streaming || item.name || '').toUpperCase()).join(', ');
                await message.reply(`🤖 Entendido, he marcado tu renovación para no continuar con los servicios: *${excludedNames}*. Lamento mucho que hoy no podamos continuar con tu servicio. 😔\n\n¿Podrías contarnos brevemente la razón de tu decisión? Tu opinión nos ayuda mucho a ser mejores.`);
                userStates.set(userId, {
                    ...stateData,
                    state: 'awaiting_churn_reason',
                    rowNumber: churnRows[0],
                    churnPlatforms: churnRows
                });
                return true;
            }

            const { getPlatformKnowledge, getTodayInBogota } = require('../apiService');
            const platforms = await getPlatformKnowledge();
            const today = getTodayInBogota();
            const duration = stateData.durationMonths || 1;

            let total = 0;
            let finalItems = [];
            updatedItems.forEach(item => {
                const streaming = (item.Streaming || "").toUpperCase();
                let price = 0;
                let mappedStreaming = streaming;
                const aliasMap = {
                    'AMAZON': 'PRIME VIDEO', 'PRIME': 'PRIME VIDEO', 'APPLE TV': 'APPLE TV+',
                    'HBO': 'HBOMAX', 'MAX': 'HBOMAX', 'DISNEY': 'DISNEY+ PREMIUM',
                    'STAR': 'DISNEY+ PREMIUM', 'YOUTUBE': 'YOUTUBE PREMIUM', 'MICROSOFT': 'MICROSOFT 365'
                };
                for (const [alias, real] of Object.entries(aliasMap)) {
                    if (mappedStreaming.includes(alias)) {
                        mappedStreaming = mappedStreaming.replace(alias, real);
                        break;
                    }
                }
                const cleanExcel = mappedStreaming.replace(/[^A-Z0-9]/g, '');
                const platInfo = platforms.find(p => {
                    const cleanPlat = p.name.toUpperCase().replace(/[^A-Z0-9]/g, '');
                    return cleanExcel.includes(cleanPlat) || cleanPlat.includes(cleanExcel);
                });
                if (platInfo) {
                    price = platInfo.price || 0;
                    if (platInfo.name.toUpperCase() === 'SPOTIFY' && !cleanExcel.includes('PROPORCIONADO') && !cleanExcel.includes('OWNER')) {
                        const personalPlan = platInfo.plans.find(p => p.name.toUpperCase().includes('PERSONAL'));
                        if (personalPlan) price = personalPlan.price;
                    } else if (platInfo.plans && platInfo.plans.length > 0) {
                        const specificPlan = platInfo.plans.find(plan => {
                            const cleanPlan = plan.name.toUpperCase().replace(/[^A-Z0-9]/g, '');
                            return cleanExcel.includes(cleanPlan) || cleanPlan.includes(cleanExcel);
                        });
                        if (specificPlan) price = specificPlan.price;
                    }
                }
                const itemPrice = price * duration;
                total += itemPrice;
                finalItems.push({ ...item, price: itemPrice });
            });

            const imminentRenewals = finalItems.filter(item => {
                const expDate = require('../apiService').getJsDateFromExcel(item.deben || item.vencimiento);
                if (!expDate) return false;
                const diffDays = Math.floor((expDate - today) / (1000 * 60 * 60 * 24));
                return diffDays <= 1;
            });
            if (total > 0 && imminentRenewals.length > 1) {
                const discount = (imminentRenewals.length - 1) * 1000 * duration;
                total -= discount;
            }

            userStates.set(userId, {
                ...stateData,
                state: 'awaiting_payment_method',
                total: total,
                items: finalItems,
                checkAmount: 0,
                churnPlatforms: churnRows.length > 0 ? churnRows : null
            });

            let newMsg = '';
            if (excludedItems.length > 0) {
                const excludedNames = excludedItems.map(item => (item.Streaming || item.name || '').toUpperCase()).join(', ');
                newMsg = `🤖 Entendido. He quitado *${excludedNames}* de tu lista de renovación. Lamento mucho que hoy no podamos continuar con ese servicio. 😔 ¿Podrías contarnos brevemente la razón de tu decisión? Tu opinión nos ayuda mucho a mejorar.\n\n`;
            } else {
                newMsg = `${modification.reply}\n\n`;
            }

            newMsg += `💰 *NUEVO TOTAL A PAGAR: $${total}*\n\n` +
                `Puedes transferir por nuestro medio automático:\n` +
                `🔑 *Llave Bre-V:* \`0087387259\` (AUTOMÁTICA ⚡)\n\n` +
                `Una vez realizado el pago, envíame la captura del comprobante por aquí. 🤖`;
            await message.reply(newMsg);
            return true;
        }
    } catch (err) {
        console.error("Error in handleRenewalModification interceptor:", err.message);
    }
    return false;
}

async function handleAwaitingPaymentMethod(message, userId, isMedia = false, singleMediaData = null, text = null) {
    const textToUse = text || message.body || '';
    const stateData = userStates.get(userId) || {};

    const hasMediaFlag = Boolean(isMedia || message.hasMedia || singleMediaData);

    // 0. Breakout inmediato si el usuario presiona una opción del menú numérico (1, 2, 3, 4, 5)
    const trimmedInput = (textToUse || '').trim();
    if (['1', '2', '3', '4', '5'].includes(trimmedInput)) {
        console.log(`[Awaiting Payment Method] Breakout por opción numérica de menú: ${trimmedInput} para @${userId}`);
        userStates.delete(userId);
        userStates.set(userId, { state: 'main_menu', nombre: stateData.nombre });
        await handleMainMenuSelection(message, userId, null, hasMediaFlag, singleMediaData);
        return;
    }

    // 1. Si el usuario envió comprobante o afirma explícitamente que ya pagó/transfirió
    const isPaymentAffirmation = /aqu[ií]\s*pagu[eé]|ya\s*pagu[eé]|ya\s*pague|\bpagu[eé]\b|ya\s*transfer[ií]|ya\s*hice\s*el\s*pago|te\s*pagu[eé]|te\s*transfer[ií]|adjunto\s*comprobante|ah[ií]\s*est[aá]\s*el\s*pago|\bcomprobante\b|\brecibo\b/i.test(textToUse) ||
        /^(ya|listo|hecho|ok\s*listo)(\s|$)/i.test((textToUse || '').trim());

    if (hasMediaFlag) {
        let mediaToVerify = singleMediaData;
        if (!mediaToVerify && message.hasMedia) {
            try {
                const downloaded = await downloadMediaWithRetry(message);
                if (downloaded && downloaded.data) {
                    mediaToVerify = {
                        data: downloaded.data,
                        mimeType: downloaded.mimetype || 'image/jpeg',
                        mimetype: downloaded.mimetype || 'image/jpeg'
                    };
                }
            } catch (dlErr) {
                console.warn(`[Awaiting Payment Method] Error descargando media para validar OCR:`, dlErr.message);
            }
        }

        if (mediaToVerify && mediaToVerify.data) {
            try {
                const { isPaymentReceipt } = require('../aiService');
                const ocrCheck = await isPaymentReceipt(mediaToVerify, `El usuario está en awaiting_payment_method. Texto: "${textToUse}". Carrito: ${JSON.stringify(stateData.items || [])}.`);
                if (ocrCheck && !ocrCheck.isReceipt && !ocrCheck.ocrError) {
                    console.log(`[Awaiting Payment Method] Imagen recibida NO es comprobante de pago (${ocrCheck.extractedDetails || 'sin detalles'}). Evitando flujo de comprobante.`);
                    if (ocrCheck.isCodeScreen) {
                        await message.reply("🤖 La imagen que enviaste corresponde a una pantalla de inicio de sesión o código de verificación, no a un comprobante de pago. Si deseas continuar con tu compra, indícanos por cuál medio deseas pagar (Nequi, Daviplata, Bancolombia o Llave Bre-V). 😊");
                        return;
                    }
                } else {
                    return await handleAwaitingPaymentConfirmation(message, userId, true, mediaToVerify);
                }
            } catch (ocrErr) {
                console.warn(`[Awaiting Payment Method] Error en OCR previo, delegando a confirmación:`, ocrErr.message);
                return await handleAwaitingPaymentConfirmation(message, userId, true, mediaToVerify);
            }
        } else {
            return await handleAwaitingPaymentConfirmation(message, userId, true, singleMediaData);
        }
    }

    if (isPaymentAffirmation) {
        await message.reply("🤖 ¡Hola! Para poder verificar tu pago y proceder con la entrega/renovación de inmediato, por favor envíanos la *captura de pantalla o foto del comprobante de transferencia* 📸. ¡Quedo muy atento! 😊");
        userStates.set(userId, { ...stateData, state: 'awaiting_payment_confirmation' });
        return;
    }

    // 2. Si tenemos plataformas de churn pendientes de razón y el cliente da una razón EXPLÍCITA de cancelación
    const hasChurnPlatforms = stateData.churnPlatforms && stateData.churnPlatforms.length > 0;
    const isExplicitChurnFeedback = /\b(no\s*(la|lo|los|las)?\s*(uso|utilizo|veo|quiero|deseo|puedo|tengo)|muy\s*car[oa]|costos[oa]|mala|falla|cancelo|cancelar|no\s*me\s*gust[oó]|aburrid[oa]|tiempo)\b/i.test(textToUse);

    if (hasChurnPlatforms && isExplicitChurnFeedback && !isPaymentAffirmation && textToUse.trim().length > 3) {
        const { updateExcelData } = require('../apiService');
        const cleanReason = textToUse.trim();
        console.log(`[Churn Auto-Collector] Recibida razón de churn legítima de @${userId}: "${cleanReason}" para filas:`, stateData.churnPlatforms);
        for (const row of stateData.churnPlatforms) {
            await updateExcelData(row, { observaciones: `cortar - ${cleanReason} (bot)` }).catch(e => { });
        }
        await message.reply("🤖 Muchas gracias por tu retroalimentación, la tendremos en cuenta para mejorar. 😊 ¿Por cuál de los medios mencionados anteriormente deseas realizar el pago de tu renovación?");

        stateData.churnPlatforms = null;
        userStates.set(userId, stateData);
        return;
    }

    const wasModified = await handleRenewalModification(message, userId, textToUse, stateData);
    if (wasModified) return;

    // 3. Si el usuario está en proceso de compra nueva y menciona o cambia de plan (ej: "compartido", "personal", "1", "2")
    if (!stateData.isRenewal && stateData.items && stateData.items.length > 0 && !hasMediaFlag && !isPaymentAffirmation) {
        const lower = textToUse.toLowerCase().trim();
        const singleItem = stateData.items[0];
        const plat = singleItem.platform;
        if (plat && Array.isArray(plat.plans)) {
            let matchedPlan = plat.plans.find(p => {
                const pName = p.name.toLowerCase().trim();
                return lower.includes(pName) || (pName === 'compartida' && lower.includes('compartid')) || (pName === 'personal' && lower.includes('personal'));
            });

            if (!matchedPlan && /^[1-9]$/.test(lower)) {
                const planIdx = parseInt(lower) - 1;
                if (planIdx >= 0 && planIdx < plat.plans.length) {
                    matchedPlan = plat.plans[planIdx];
                }
            }

            if (matchedPlan) {
                console.log(`[Sales Service] 🔄 Cliente cambió/seleccionó plan "${matchedPlan.name}" ($${matchedPlan.price}) para ${plat.name} en awaiting_payment_method.`);
                singleItem.chosenPlan = matchedPlan;
                stateData.selected = stateData.items;
                const { calculateAndShowPrice } = require('../salesService');
                await calculateAndShowPrice(message, userId, userStates);
                return;
            }
        }
    }

    await processPaymentSelection(message, userId, textToUse, hasMediaFlag, singleMediaData);
}

async function processPaymentSelection(message, userId, text, isMedia = false, singleMediaData = null) {
    // Usar AI para detectar método de pago
    const method = await detectPaymentMethod(text);

    // Cargar config dinámica de pagos
    let paymentDetails = {
        'nequi': "🤖 *Nequi (AUTOMÁTICA ⚡)*\n\nPor favor realiza tu transferencia usando nuestra *Llave Bre-V* o *QR de Negocios* para recibir entrega inmediata. ⚡\n\n🔑 *Llave Bre-V:* `0087387259` (AUTOMÁTICA ⚡)",
        'daviplata': "🤖 *Daviplata (AUTOMÁTICA ⚡)*\n\nPor favor realiza tu transferencia usando nuestra *Llave Bre-V* o *QR de Negocios* para recibir entrega inmediata. ⚡\n\n🔑 *Llave Bre-V:* `0087387259` (AUTOMÁTICA ⚡)",
        'bancolombia': "🤖 *Bancolombia (Verificación Manual ⏳)*\n\nSi deseas entrega **automática inmediata**, te recomendamos transferir desde tu app Bancolombia por Bre-B usando nuestra *Llave Bre-V*: `0087387259` ⚡.\n\nSi transfieres directo a Bancolombia Ahorros (`46772753713`), ten en cuenta que la validación queda sujeta a revisión manual por un asesor en horario de atención.",
        'llave': "🤖 *LLAVE Bre-V (ENTREGA INMEDIATA ⚡)*\n\n🔑 *Llave Bre-V:* `0087387259` (AUTOMÁTICA ⚡)",
        'qr negocios': "🤖 *QR Negocios (RECOMENDADO - ENTREGA INMEDIATA ⚡)*\n\nPor favor, escanea el código que te envío a continuación para la **activación automática** inmediata. ⚡"
    };

    let enabledDetails = {};
    try {
        const { getPaymentConfig } = require('../paymentConfigService');
        const config = getPaymentConfig();

        // Map keys
        const keyMap = {
            'nequi': 'nequi',
            'daviplata': 'daviplata',
            'bancolombia': 'bancolombia',
            'llave': 'llave',
            'qr negocios': 'qr_negocios'
        };

        for (const key of Object.keys(paymentDetails)) {
            const configKey = keyMap[key];
            if (config[configKey] && config[configKey].enabled) {
                let desc = config[configKey].description || paymentDetails[key];

                if (config[configKey].sub_methods) {
                    const activeSubs = config[configKey].sub_methods.filter(s => s.enabled);
                    if (activeSubs.length > 0) {
                        const keysMsg = "\n\n🔑 *Llave Bre-V:* " + activeSubs.map(s => {
                            const tag = s.automatic ? " (AUTOMÁTICA ⚡)" : " (VERIFICACIÓN MANUAL)";
                            return `\`${s.value}\` (${s.label})${tag}`;
                        }).join(' o ');
                        desc = desc + keysMsg;
                    }
                }
                enabledDetails[key] = desc;
            }
        }
    } catch (e) {
        console.error("Error loading payment config in processPaymentSelection:", e.message);
        enabledDetails = paymentDetails;
    }

    const lowerText = text.toLowerCase();
    const normalizedPaymentText = lowerText
        .replace(/\bneki\b/g, 'nequi')
        .replace(/\bdabiplata\b/g, 'daviplata')
        .replace(/\bbancolobia\b/g, 'bancolombia');
    const isQrRequest = /\bqr\b/.test(lowerText) || lowerText.includes('código qr') || lowerText.includes('codigo qr');

    if (isQrRequest && enabledDetails['qr negocios']) {
        const { MessageMedia } = require('whatsapp-web.js');
        const qrPath = path.join(__dirname, 'uploads', 'qr_pago.jpeg');
        if (fs.existsSync(qrPath)) {
            try {
                const media = MessageMedia.fromFilePath(qrPath);
                await message.reply(media, undefined, { caption: "🤖 Aquí tienes nuestro *QR de Negocios* oficial. Si pagas con este QR, tu pago será validado por el bot haciendo la entrega o renovación inmediata. ⚡" });
            } catch (e) {
                console.error("Error enviando QR:", e.message);
                await message.reply("🤖 No pude enviar la imagen del QR en este momento, pero puedes usar los datos de texto abajo.");
            }
        } else {
            await message.reply("🤖 Aún no tengo configurada la imagen del QR oficial, pero puedes usar estos datos para transferir (recuerda que el QR agiliza tu entrega):");
        }
    } else if (isQrRequest && !enabledDetails['qr negocios']) {
        const hasActiveMethodMention = Object.keys(enabledDetails).some(k => k !== 'qr negocios' && normalizedPaymentText.includes(k)) ||
            (method && method !== 'qr negocios' && enabledDetails[method]);
        if (!hasActiveMethodMention) {
            const activeLabels = Object.keys(enabledDetails).map(k => k.toUpperCase());
            await message.reply(`🤖 El *QR de Negocios* no está activo en este momento. Por favor utiliza uno de los siguientes medios activos: *${activeLabels.join(', ')}*.`);
        }
    }

    // Mapeo dinámico para manejar 'llave', 'llaves' y alias ortográficos
    let methodToUse = method;
    if (!methodToUse && (normalizedPaymentText.includes('llave') || normalizedPaymentText.includes('bre-v') || normalizedPaymentText.includes('brev') || normalizedPaymentText.includes('bre v') || normalizedPaymentText.includes('bre-b') || normalizedPaymentText.includes('breb') || normalizedPaymentText.includes('bre b'))) {
        methodToUse = 'llave';
    } else if (!methodToUse) {
        methodToUse = Object.keys(enabledDetails).find(key => normalizedPaymentText.includes(key)) || null;
    }

    if (methodToUse && enabledDetails[methodToUse]) {
        const state = userStates.get(userId) || {};
        let finalMsg = enabledDetails[methodToUse];
        if (state.isRenewal) {
            finalMsg += "\n\n💡 *Tip de Renovación:* Si pagas con un método automático (como el QR, la Llave Bre-V o Bancolombia), tu renovación se procesará al instante. **¡Así no se te volverá a repetir este recordatorio de cobro ni un solo día más, ya que tu fecha de vencimiento se actualiza de inmediato!** ⚡🤖";
        }
        await message.reply(finalMsg);
        userStates.set(userId, typeof state === 'string' ? { state: 'awaiting_payment_confirmation' } : { ...state, state: 'awaiting_payment_confirmation' });
    } else if (methodToUse && !enabledDetails[methodToUse]) {
        const activeLabels = Object.keys(enabledDetails).map(k => k.toUpperCase());
        await message.reply(`🤖 El método de pago *${methodToUse.toUpperCase()}* no está disponible temporalmente. Puedes realizar la transferencia por: *${activeLabels.join(', ')}*.`);
    } else {
        // Fallback manual check
        let foundKey = Object.keys(enabledDetails).find(key => normalizedPaymentText.includes(key));
        if (foundKey) {
            const state = userStates.get(userId) || {};
            let finalMsg = enabledDetails[foundKey];
            if (state.isRenewal) {
                finalMsg += "\n\n💡 *Tip de Renovación:* Si pagas con un método automático (como el QR, la Llave Bre-V o Bancolombia), tu renovación se procesará al instante. **¡Así no se te volverá a repetir este recordatorio de cobro ni un solo día más, ya que tu fecha de vencimiento se actualiza de inmediato!** ⚡🤖";
            }
            await message.reply(finalMsg);
            userStates.set(userId, typeof state === 'string' ? { state: 'awaiting_payment_confirmation' } : { ...state, state: 'awaiting_payment_confirmation' });
        } else if (/(a\s+)?d[oó]nde\s+(te\s+|se\s+)?(los\s+|las\s+|lo\s+|la\s+|el\s+dinero\s+|la\s+plata\s+)?(transfiero|pago|paso|env[ií]o|mando|consigno|deposito|giro)|a\s+qu[eé]\s+(n[uú]mero|llave|cuenta)|medios?\s*de\s*pago|datos?\s*de\s*pago|c[oó]mo\s+(te\s+)?pago/i.test(lowerText)) {
            const state = userStates.get(userId) || {};
            await sendPaymentMethodDetails(message, userId, null);
            userStates.set(userId, typeof state === 'string' ? { state: 'awaiting_payment_confirmation' } : { ...state, state: 'awaiting_payment_confirmation' });
        } else {
            // Usar la IA en vez del mensaje genérico terco (esto responde precios exactos gracias a aiService)
            const historyTextForFallback = await getChatHistoryText(message);
            await processFallbackWithEscalation(message, userId, isMedia, singleMediaData, historyTextForFallback);
        }
    }
}

    return {
        handleMainMenuSelection,
        handleRenewalModification,
        handleAwaitingPaymentMethod,
        processPaymentSelection
    };
}

module.exports = {
    createMenuAndPaymentFlowHandlers
};
