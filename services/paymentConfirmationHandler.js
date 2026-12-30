/**
 * Manejador del estado awaiting_payment_confirmation (OCR, validación Gmail,
 * pagos cortos/parciales/múltiples y escalación a asesor).
 * Extraído de index.js siguiendo el patrón Strangler Fig.
 */
const { applyLabelToChat, executePaymentValidation } = require('../adminService');
const { detectPaymentMethod, isPaymentReceipt } = require('../aiService');
const { findMatchingPayment, markPaymentReferenceUsed } = require('../gmailService');
const { getAccountsByPhone } = require('../apiService');
const { getChatHistoryText, handleSubscriptionInterest } = require('../salesService');
const paymentDecisionService = require('./paymentDecisionService');
const paymentReceiptFlowService = require('./paymentReceiptFlowService');

function createPaymentConfirmationHandler(ctx = {}) {
    const {
        getClient,
        userStates,
        GROUP_ID,
        handleRenewalModification,
        handleMainMenuSelection,
        processPaymentSelection,
        processFallbackWithEscalation,
        downloadMediaWithRetry,
        safeReply,
        validatePaymentReceiptFreshnessAndRef,
        getDurationMonths
    } = ctx;
    void applyLabelToChat; void executePaymentValidation; void detectPaymentMethod;
    void isPaymentReceipt; void findMatchingPayment; void markPaymentReferenceUsed;
    void getAccountsByPhone; void getChatHistoryText; void handleSubscriptionInterest;
    void paymentDecisionService; void paymentReceiptFlowService;

async function handleAwaitingPaymentConfirmation(message, userId, isMedia = false, singleMediaData = null, precomputedCheck = null) {
    const body = (message.body || '').toLowerCase().trim();

    // --- EVITAR DUPLICADO SI SE ACABA DE VALIDAR EL PAGO ---
    const stateData = userStates.get(userId) || {};

    if (stateData.isRenewal && stateData.items && stateData.items.length > 0 && body && !message.hasMedia) {
        const wasModified = await handleRenewalModification(message, userId, message.body, stateData);
        if (wasModified) return;
    }

    if ((message.hasMedia || isMedia || (precomputedCheck && precomputedCheck.isReceipt)) && stateData.isRenewal && Array.isArray(stateData.items) && stateData.items.length > 1 && body) {
        const inferredPlat = ((precomputedCheck && precomputedCheck.inferredPlatform) || '').toLowerCase().trim();
        const isPartialRenewalCaption = /\b(solo|únicamente|unicamente|no\s+voy\s+a\s+seguir|no\s+sigo|no\s+renovar|sin\s+)\b/i.test(body);
        if (isPartialRenewalCaption) {
            const filtered = stateData.items.filter(item => {
                const itemName = (item.Streaming || item.name || (item.platform && item.platform.name) || '').toLowerCase().trim();
                if (!itemName) return false;
                const baseWord = itemName.split(/[\s+(]/)[0].replace(/[^a-z0-9]/g, '');
                if (inferredPlat && (itemName.includes(inferredPlat) || inferredPlat.includes(itemName) || (baseWord.length >= 3 && inferredPlat.includes(baseWord)))) {
                    return true;
                }
                return baseWord.length >= 3 && body.includes(baseWord) && !new RegExp(`(no\\s+voy\\s+a\\s+seguir|no\\s+sigo|no\\s+renovar|sin)\\s+(con\\s+)?${baseWord}`, 'i').test(body);
            });
            if (filtered.length > 0 && filtered.length < stateData.items.length) {
                stateData.items = filtered;
                if (precomputedCheck && Number(precomputedCheck.amount) > 0) {
                    stateData.total = Number(precomputedCheck.amount);
                }
                userStates.set(userId, stateData);
                console.log(`[Awaiting Payment Confirmation] 🔄 Renovación parcial ajustada por caption con comprobante para @${userId}: ${filtered.map(i => i.Streaming || i.name || i.platform?.name).join(', ')}`);
            }
        }
    }

    const lastValidated = stateData.lastPaymentValidated || 0;
    const timeSinceValidation = Date.now() - lastValidated;

    if (timeSinceValidation < 1000 * 60 * 5) { // 5 minutos de gracia
        await message.reply("🤖 ¡Así es! Ya registré tu pago al instante y te entregué tu cuenta. ¡Es un hecho! A disfrutar de tus pantallas. 😎🎬");
        userStates.set(userId, { ...stateData, state: 'main_menu' });
        return;
    }

    // 1. Breakout inmediato si el usuario presiona una opción del menú numérico (1, 2, 3, 4, 5)
    const trimmedInput = (message.body || '').trim();
    if (['1', '2', '3', '4', '5'].includes(trimmedInput)) {
        console.log(`[Awaiting Payment Confirmation] Breakout por opción numérica de menú: ${trimmedInput} para @${userId}`);
        userStates.delete(userId);
        userStates.set(userId, { state: 'main_menu', nombre: stateData.nombre });
        await handleMainMenuSelection(message, userId, null, message.hasMedia, singleMediaData);
        return;
    }

    // 2. Si el usuario re-envía la llave de pago o número de cuenta recién entregado (ej: 0087387259, 1032936324, 46772753713, 3118587974)
    const rawDigits = trimmedInput.replace(/\D/g, '');
    const knownKeys = ['0087387259', '1032936324', '46772753713', '3118587974'];
    const isPaymentKeyEcho = knownKeys.some(k => k === rawDigits || (rawDigits.length >= 8 && k.includes(rawDigits)));
    if (isPaymentKeyEcho && !message.hasMedia && !isMedia && !(precomputedCheck && precomputedCheck.isReceipt)) {
        const calculatedTotal = (stateData.items && stateData.items.length > 0)
            ? stateData.items.reduce((sum, item) => sum + (Number(item.price || item.precio || 0) * Number(item.quantity || item.cantidad || 1)), 0)
            : Number(stateData.total || 0);
        const expectedTotal = calculatedTotal > 0 ? `${calculatedTotal.toLocaleString('es-CO')} COP` : '';
        const nextActionText = stateData.isRenewal ? 'para renovar tu servicio de inmediato' : 'para entregarte tus credenciales de inmediato';
        await message.reply(`🤖 ¡Exacto! Esa es nuestra llave/cuenta oficial. Transfiere ${expectedTotal ? `*${expectedTotal}*` : 'el valor acordado'} a ese número y envíame aquí la captura del comprobante ${nextActionText}. ⚡😊`);
        return;
    }

    // 3. Breakout si el usuario escribe el nombre de una plataforma (ej: "Crunchyroll", "Netflix", "Disney+") o pide comprar otro servicio
    // NUNCA hacer breakout si el mensaje trae media/comprobante o está en flujo de renovación
    const isRenewalOrExclusion = stateData.isRenewal || /\b(renovar|renovaci[oó]n|no\s+voy\s+a\s+seguir|no\s+sigo|solo\s+voy\s+a)\b/i.test(body);
    if (!message.hasMedia && !isMedia && !(precomputedCheck && precomputedCheck.isReceipt) && !isRenewalOrExclusion) {
        const { getPlatforms } = require('../salesService');
        const allPlatforms = await getPlatforms();
        const platMatch = allPlatforms.find(p => {
            const cleanP = p.name.toLowerCase().replace(/[^a-z0-9]/g, '');
            const cleanMsg = body.replace(/[^a-z0-9]/g, '');
            return cleanMsg === cleanP || (cleanP.length >= 4 && cleanMsg.includes(cleanP));
        });
        if (platMatch) {
            console.log(`[Awaiting Payment Confirmation] Breakout por selección de plataforma '${platMatch.name}' para @${userId}`);
            userStates.delete(userId);
            userStates.set(userId, { state: 'awaiting_purchase_platforms', nombre: stateData.nombre });
            await handleSubscriptionInterest(message, userId, userStates, getClient(), GROUP_ID);
            return;
        }
    }

    // Check if user is trying to switch payment method
    const newMethodCheck = await detectPaymentMethod(message.body);
    console.log(`[DEBUG] Payment switch check for '${message.body}': ${newMethodCheck}`);

    // Evitar falsos positivos en preguntas o frases largas (más de 2 palabras)
    const isQuestionOrLongPhrase = body.split(/\s+/).length > 2;

    if (newMethodCheck && !isQuestionOrLongPhrase) {
        await message.reply("🤖 Entendido, cambiamos el método de pago.");
        await processPaymentSelection(message, userId, message.body, isMedia, singleMediaData);
        return;
    }

    const explicitPaymentPhrases = [
        "ya pagu", "ya realice el pago", "ya realice pago", "ya hice el pago", "ya hice pago",
        "ya transferi", "ya deposite", "ya envie el pago", "ya mande el pago", "ya consigne",
        "comprobante de pago", "comprobante", "pantallazo del pago", "aqui esta el pago",
        "ya qued", "ya quedó", "ya quedo", "listo el pago", "listo ya", "ya cancele", "ya cancelé",
        "pagado", "ya pase", "ya pasé", "ya se pago", "ya se pagó", "ya mande", "ya mandé",
        "ya envie", "ya envié", "acabo de pagar", "acabo de transferir", "acabo de enviar",
        "ya deposité", "ya consigné", "consignado", "transferido"
    ];
    const isExplicitPaymentText = explicitPaymentPhrases.some(phrase => body.includes(phrase)) ||
        body === 'listo' || body.startsWith('listo ') ||
        body === 'ya' || body.startsWith('ya ') ||
        body === 'hecho' || body === 'ok listo';

    const isUnsupportedReceiptType = ['video', 'ptt', 'audio', 'sticker'].includes(message.type);
    const singleMimeLower = String((singleMediaData && (singleMediaData.mimeType || singleMediaData.mimetype)) || '').split(';')[0].trim().toLowerCase();
    const isSingleMediaReceiptMime = !singleMimeLower || singleMimeLower.startsWith('image/') || singleMimeLower === 'application/pdf';
    let hasReceiptMedia = Boolean(
        (precomputedCheck && precomputedCheck.isReceipt) ||
        (!isUnsupportedReceiptType && ((message.hasMedia && (!singleMediaData || isSingleMediaReceiptMime)) || (isMedia && singleMediaData && isSingleMediaReceiptMime)))
    );

    // Si el cliente afirma haber pagado pero NO envió imagen/comprobante, solicitar el comprobante de inmediato
    if (!hasReceiptMedia && isExplicitPaymentText) {
        console.log(`[Awaiting Payment Confirmation] Cliente @${userId} afirma haber pagado por texto sin comprobante: "${message.body}". Solicitando comprobante.`);
        await message.reply("🤖 ¡Hola! Para poder verificar tu pago y proceder con la entrega/renovación de inmediato, por favor envíanos la *captura de pantalla o foto del comprobante de transferencia* 📸. ¡Quedo muy atento! 😊");
        userStates.set(userId, { ...stateData, state: 'awaiting_payment_confirmation' });
        return;
    }

    if (hasReceiptMedia) {
        if (!singleMediaData && message.hasMedia) {
            try {
                const downloaded = await downloadMediaWithRetry(message);
                const dlMime = String((downloaded && downloaded.mimetype) || '').split(';')[0].trim().toLowerCase();
                if (downloaded && downloaded.data && (dlMime.startsWith('image/') || dlMime === 'application/pdf')) {
                    singleMediaData = {
                        data: downloaded.data,
                        mimeType: dlMime,
                        mimetype: dlMime
                    };
                } else if (downloaded && dlMime) {
                    console.log(`[AUTO-VALIDATE] Media ignorado por tipo no válido para comprobante (${dlMime}) en ${userId}.`);
                    hasReceiptMedia = false;
                }
            } catch (dlErr) {
                console.warn(`[AUTO-VALIDATE] No se pudo descargar media en awaiting_payment_confirmation:`, dlErr.message);
            }
        }
        if (!hasReceiptMedia) {
            const { getChatHistoryText } = require('../salesService');
            const historyText = await getChatHistoryText(message);
            await processFallbackWithEscalation(message, userId, isMedia, singleMediaData, historyText);
            return;
        }

        // --- INTENTO DE VALIDACIÓN AUTOMÁTICA POR IMAGEN ---
        if (hasReceiptMedia && (singleMediaData || (precomputedCheck && precomputedCheck.isReceipt))) {
            console.log(`[AUTO-VALIDATE] Imagen recibida en awaiting_payment_confirmation para ${userId}. Intentando OCR automático...`);
            try {
                const { isPaymentReceipt } = require('../aiService');

                const check = (precomputedCheck && precomputedCheck.isReceipt)
                    ? precomputedCheck
                    : await isPaymentReceipt(singleMediaData, `El usuario está en estado de confirmación de pago. Carrito: ${JSON.stringify(stateData.items || [])}. Total esperado: ${stateData.total || 'desconocido'}`);
                console.log(`[AUTO-VALIDATE] OCR result: isReceipt=${check.isReceipt}, amount=${check.amount}, bank=${check.bank}, destinationKey=${check.destinationKey}, destinationName=${check.destinationName}`);

                if (check.isReceipt) {
                    if (stateData) stateData._lastOcrCheck = check;
                    const receiptCheck = await validatePaymentReceiptFreshnessAndRef(check, userId);
                    if (!receiptCheck.valid) {
                        if (receiptCheck.reason === 'already_received_same_user') {
                            await message.reply(
                                `¡Tranquilo! 😊 Ya recibimos este mismo comprobante (Ref. *${receiptCheck.ref}*) hace un momento y quedó registrado en nuestro sistema. ` +
                                `Ya avisé a un asesor para verificar que tu renovación/servicio haya quedado aplicado correctamente.`
                            );
                            userStates.set(userId, {
                                ...stateData,
                                state: 'waiting_human',
                                waiting_human_mode: 'advisor',
                                advisorReason: `Cliente reenvió comprobante reciente (Ref ${receiptCheck.ref}) — verificar aplicación`,
                                clientWaitingSince: Date.now()
                            });
                            try {
                                const groupChat = await getClient().getChatById(GROUP_ID);
                                if (groupChat) {
                                    await groupChat.sendMessage(`🔁 *REENVÍO DE COMPROBANTE RECIENTE* (@${userId.replace(/\D/g, '')})\nRef: \`${receiptCheck.ref}\` ($${check.amount || '?'})\n⚠️ El cliente volvió a enviar el mismo comprobante reciente; revisar si su renovación/venta quedó aplicada.`);
                                }
                            } catch (_) {}
                            return;
                        }
                        const rejectText = receiptCheck.reason === 'duplicate_ref'
                            ? `🤖 Revisé tu comprobante y la referencia *${receiptCheck.ref}* ya fue utilizada anteriormente en nuestro sistema. Por favor envía un comprobante de un pago nuevo para procesar tu solicitud. 😊`
                            : `🤖 Revisé tu comprobante y detecté que tiene fecha del *${receiptCheck.receiptDateISO}* (hace ${receiptCheck.diffDays} días). Para renovaciones o compras actuales solo podemos aceptar comprobantes recientes. Por favor envía el comprobante del pago actual. 😊`;
                        await message.reply(rejectText);
                        userStates.set(userId, { ...stateData, state: 'awaiting_payment_confirmation' });
                        return;
                    }

                    const {
                        rawKey,
                        rawName,
                        keyFound,
                        isAutoKey,
                        isManualKey,
                        isQrMatch,
                        isInvalidKey,
                        isKeylessGmailCandidate,
                        isAutoValidate
                    } = paymentReceiptFlowService.classifyReceiptDestination(check);

                    console.log(`[AUTO-VALIDATE] key="${rawKey}" name="${rawName}" isAutoKey=${isAutoKey} isQrMatch=${isQrMatch} isManualKey=${isManualKey} isKeylessGmailCandidate=${isKeylessGmailCandidate}`);
                    if (!isAutoValidate && !isManualKey && (!keyFound || !check.amount || Number(check.amount) <= 0)) {
                        console.warn(`[AUTO-VALIDATE] ⚠️ Comprobante OCR incompleto para ${userId}: amount=${check.amount}, bank=${check.bank || 'N/A'}, ref=${check.transactionReference || 'N/A'}, destinationKey=${check.destinationKey || 'null'}, destinationName=${check.destinationName || 'null'}. Escalando a flujo manual.`);
                    }

                    if (isInvalidKey) {
                        // Llave detectada pero NO es la nuestra y no es QR del negocio → decirle al cliente directamente
                        console.log(`[AUTO-VALIDATE] ❌ Llave destino inválida: ${rawKey}`);
                        await message.reply(
                            `🤖 Revisé tu comprobante y encontré que el pago fue enviado a la llave *${check.destinationKey}*, que no corresponde a nuestra cuenta oficial de cobro.\n\n` +
                            `✅ *Nuestro medio oficial automático es:*\n` +
                            `⭐ *Llave Bre-V (Nequi / Daviplata / Bancolombia / Cualquier banco):* \`0087387259\`\n\n` +
                            `Por favor realiza la transferencia a esa llave y envía nuevamente el comprobante. 😊`
                        );
                        userStates.set(userId, { ...stateData, state: 'awaiting_payment_confirmation' });
                        return;
                    }

                    if (isManualKey && !isAutoValidate) {
                        // Llave válida pero de validación MANUAL → notificar al grupo y esperar asesor
                        console.log(`[AUTO-VALIDATE] ✅ Llave manual detectada (${rawKey}). Notificando al grupo para validación manual.`);
                        try {
                            let contact;
                            try { contact = await message.getContact(); } catch (e) { contact = { number: userId.replace(/\D/g, '') }; }
                            const realPhone = (contact && contact.number) ? contact.number : userId.replace(/\D/g, '');
                            const renewalEmails = (stateData.items || []).map(i => i.correo || i.Correo || i.email).filter(Boolean);
                            const emailLine = renewalEmails.length > 0 ? `📧 *Cuenta:* \`${renewalEmails.join(', ')}\`\n` : '';
                            const manualMsg = `📸 *COMPROBANTE VALIDADO - REVISIÓN MANUAL* (@${realPhone})\n` +
                                `Monto: $${check.amount || '?'}\n` +
                                `Banco: ${check.bank || 'Desconocido'}\n` +
                                `Llave destino: ${check.destinationKey}\n` +
                                `${emailLine}\n` +
                                `⚠️ Es una de nuestras cuentas (manual). Para aprobar: *@bot confirmar ${realPhone}*`;

                            await paymentReceiptFlowService.forwardReceiptToAdminGroup({
                                client: getClient(),
                                groupId: GROUP_ID,
                                caption: manualMsg,
                                singleMediaData,
                                message,
                                downloadMediaWithRetry
                            });
                        } catch (e) { }
                        if (stateData.isRenewal) {
                            await message.reply("🤖 ¡Gracias! He recibido tu comprobante y lo he enviado a nuestro equipo para validación. En breve un asesor confirmará tu pago y renovará tu suscripción. 😊");
                        } else {
                            await message.reply("🤖 ¡Gracias! He recibido tu comprobante y lo he enviado a nuestro equipo para validación. En breve un asesor confirmará tu pago y te entregará tus accesos. 😊");
                        }
                        userStates.set(userId, { ...stateData, state: 'waiting_admin_confirmation' });
                        await applyLabelToChat(userId, getClient(), ['pago', 'revisión', 'manual']);
                        return;
                    }

                    if (isAutoValidate) {
                        if (!check.amount || Number(check.amount) <= 0) {
                            console.warn(`[AUTO-VALIDATE] ⚠️ Comprobante válido sin monto legible (amount=${check.amount}). Escalando a revisión manual para ${userId}.`);
                            try {
                                let contact;
                                try { contact = await message.getContact(); } catch (e) { contact = { number: userId.replace(/\D/g, '') }; }
                                const realPhone = (contact && contact.number) ? contact.number : userId.replace(/\D/g, '');
                                const renewalEmails = (stateData.items || []).map(i => i.correo || i.Correo || i.email).filter(Boolean);
                                const emailLine = renewalEmails.length > 0 ? `📧 *Cuenta:* \`${renewalEmails.join(', ')}\`\n` : '';
                                const manualMsg = `📸 *COMPROBANTE SIN MONTO LEGIBLE - REVISIÓN MANUAL* (@${realPhone})\n` +
                                    `Banco: ${check.bank || 'Desconocido'}\n` +
                                    `Llave/Destino: ${check.destinationKey || check.destinationName || 'No detectado'}\n` +
                                    `${emailLine}\n` +
                                    `⚠️ El OCR no pudo leer el monto exacto. Para aprobar: *@bot confirmar ${realPhone}*`;
                                await paymentReceiptFlowService.forwardReceiptToAdminGroup({
                                    client: getClient(),
                                    groupId: GROUP_ID,
                                    caption: manualMsg,
                                    singleMediaData,
                                    message,
                                    downloadMediaWithRetry
                                });
                            } catch (e) { }
                            if (stateData.isRenewal) {
                                await message.reply("🤖 ¡Gracias! He recibido tu comprobante y lo he enviado a nuestro equipo para validación. En breve un asesor confirmará tu pago y renovará tu suscripción. 😊");
                            } else {
                                await message.reply("🤖 ¡Gracias! He recibido tu comprobante y lo he enviado a nuestro equipo para validación. En breve un asesor confirmará tu pago y te entregará tus accesos. 😊");
                            }
                            userStates.set(userId, { ...stateData, state: 'waiting_admin_confirmation' });
                            await applyLabelToChat(userId, getClient(), ['pago', 'revisión', 'manual']);
                            return;
                        }

                        // ✅ Llave Bre-V correcta o QR del negocio: validar monto y proceder
                        const { adjustDurationToMatchAmount, getPlatformPriceFromExcel } = require('../billingService');
                        const currentAmount = Number(check.amount);
                        const previousPaid = (stateData.checkAmount && stateData.checkAmount !== currentAmount) ? stateData.checkAmount : 0;
                        const totalPaidSoFar = previousPaid + currentAmount;

                        const reconstructMissingCartItems = async () => {
                            if (Array.isArray(stateData.items) && stateData.items.length > 0) return;
                            const recentHist = await getChatHistoryText(message).catch(() => '');
                            const statePlat = (stateData.platform || '').toLowerCase().trim();
                            const inferredPlat = (check.inferredPlatform || '').toLowerCase().trim();
                            const sourceText = `${statePlat} ${inferredPlat} ${recentHist || ''}`.toLowerCase();

                            if (stateData.isRenewal !== false) {
                            try {
                                const { getAccountsByPhone } = require('../apiService');
                                const activeAccounts = await getAccountsByPhone(stateData.realPhone || userId);
                                if (Array.isArray(activeAccounts) && activeAccounts.length > 0) {
                                    const matchedActive = activeAccounts.filter(acc => {
                                        const stName = (acc.Streaming || '').toLowerCase().trim();
                                        if (!stName) return false;
                                        const stBase = stName.split(/[\s+(]/)[0].replace(/[^a-z0-9]/g, '');
                                        if (statePlat && !stName.includes(statePlat) && !statePlat.includes(stBase)) return false;
                                        if (inferredPlat && (stName.includes(inferredPlat) || inferredPlat.includes(stName))) return true;
                                        return stBase.length >= 3 && sourceText.includes(stBase);
                                    });
                                    if (matchedActive.length > 0) {
                                        stateData.isRenewal = true;
                                        stateData.items = matchedActive;
                                        if (!(Number(stateData.durationMonths) > 1)) {
                                            try {
                                                const histDuration = (typeof getDurationMonths === 'function')
                                                    ? getDurationMonths({ metadata: {} }, `${recentHist || ''} ${(check && check.extractedDetails) || ''}`)
                                                    : 1;
                                                if (histDuration > 1) {
                                                    stateData.durationMonths = histDuration;
                                                }
                                            } catch (_) { }
                                        }
                                        console.log(`[AUTO-VALIDATE] 🔄 Renovación reconstruida antes de validar precio para ${userId}: ${matchedActive.map(a => a.Streaming).join(', ')}${stateData.durationMonths > 1 ? ` (${stateData.durationMonths} meses)` : ''}`);
                                        return;
                                    }
                                }
                            } catch (renRecErr) {
                                console.warn('[AUTO-VALIDATE] Advertencia reconstruyendo renovación previa:', renRecErr.message);
                            }
                            }

                            try {
                                const catalogList = (typeof allPlatforms !== 'undefined' && Array.isArray(allPlatforms) && allPlatforms.length > 0)
                                    ? allPlatforms
                                    : await require('../salesService').getPlatforms().catch(() => []);
                                const recoveredItems = [];
                                for (const p of catalogList) {
                                    const pNameLower = (p.name || '').toLowerCase();
                                    const baseWord = pNameLower.split(/[\s+(]/)[0].replace(/[^a-z0-9]/g, '');
                                    if (baseWord && baseWord.length >= 3 && sourceText.includes(baseWord)) {
                                        const defaultPlan = (Array.isArray(p.plans) && p.plans.length > 0) ? p.plans[0] : { name: 'Estándar', price: p.price || 0 };
                                        recoveredItems.push({
                                            name: p.name,
                                            Streaming: p.name,
                                            platform: p,
                                            chosenPlan: defaultPlan,
                                            price: Number(defaultPlan.price || p.price || 0),
                                            quantity: 1
                                        });
                                    }
                                }
                                if (recoveredItems.length > 0) {
                                    const sumAll = recoveredItems.reduce((acc, it) => acc + (it.price || 0), 0);
                                    if (Math.abs(sumAll - totalPaidSoFar) <= 2000) {
                                        stateData.items = recoveredItems;
                                    } else {
                                        const exactSingle = recoveredItems.filter(it => Math.abs((it.price || 0) - totalPaidSoFar) <= 1500);
                                        if (exactSingle.length === 1) {
                                            stateData.items = exactSingle;
                                        } else {
                                            for (let i = 0; i < recoveredItems.length; i++) {
                                                for (let j = i + 1; j < recoveredItems.length; j++) {
                                                    if (Math.abs((recoveredItems[i].price || 0) + (recoveredItems[j].price || 0) - totalPaidSoFar) <= 1500) {
                                                        stateData.items = [recoveredItems[i], recoveredItems[j]];
                                                        break;
                                                    }
                                                }
                                                if (stateData.items && stateData.items.length > 0) break;
                                            }
                                        }
                                    }
                                    if (stateData.items && stateData.items.length > 0) {
                                        console.log(`[AUTO-VALIDATE] 🛒 Carrito reconstruido antes de validar precio para ${userId}: ${stateData.items.map(i => i.name || i.Streaming).join(', ')}`);
                                    }
                                }
                            } catch (cartRecErr) {
                                console.warn('[AUTO-VALIDATE] Advertencia reconstruyendo carrito previo:', cartRecErr.message);
                            }
                        };

                        await reconstructMissingCartItems();

                        if (!stateData.total || Number(stateData.total) <= 0) {
                            if (Array.isArray(stateData.items) && stateData.items.length > 0) {
                                try {
                                    const { getPlatforms } = require('../apiService');
                                    const catalogPlats = await getPlatforms().catch(() => []);
                                    const recalcTotal = stateData.items.reduce((sum, item) => {
                                        const itemPrice = Number(item.price || item.precio) || Number(getPlatformPriceFromExcel(item, catalogPlats)) || 0;
                                        return sum + itemPrice;
                                    }, 0);
                                    if (recalcTotal > 0) stateData.total = recalcTotal;
                                } catch (recalcErr) { }
                            }
                        }

                        await adjustDurationToMatchAmount(stateData, check.amount, userId);

                        if ((!stateData.saldo || Number(stateData.saldo) <= 0) && stateData.isRenewal) {
                            try {
                                const { getAvailableCredit } = require('../services/customerCreditsService');
                                const creditInfo = await getAvailableCredit(stateData.realPhone || userId);
                                if (creditInfo && creditInfo.totalAvailable > 0 && Number(stateData.total) > 0) {
                                    stateData.saldo = Math.min(Number(stateData.total), Number(creditInfo.totalAvailable));
                                    console.log(`[AUTO-VALIDATE] 🎁 Saldo a favor recuperado como respaldo para ${userId}: ${stateData.saldo}`);
                                }
                            } catch (credErr) {
                                console.warn('[AUTO-VALIDATE] Advertencia consultando saldo a favor de respaldo:', credErr.message);
                            }
                        }

                        const expectedTotal = Math.max(0, (stateData.total || 0) - (stateData.saldo || 0));
                        if (expectedTotal <= 0 && (!isAutoValidate || currentAmount <= 0)) {
                            console.warn(`[AUTO-VALIDATE] ⚠️ No se pudo determinar el precio esperado (expectedTotal=${expectedTotal}) para ${userId}. Escalando a revisión manual.`);
                            try {
                                const groupChat = await getClient().getChatById(GROUP_ID);
                                if (groupChat) {
                                    const realPhoneClean = (stateData.realPhone || userId).replace(/\D/g, '');
                                    await groupChat.sendMessage(`📸 *COMPROBANTE SIN PRECIO ESPERADO - REVISIÓN MANUAL* (@${realPhoneClean})\nMonto OCR: ${Number(check.amount).toLocaleString('es-CO')}\nBanco: ${check.bank || 'Desconocido'}\nLlave: ${check.destinationKey || 'N/A'}\n\n⚠️ No se pudo determinar el valor real del servicio. Para aprobar: *@bot confirmar ${realPhoneClean}*`);
                                }
                            } catch (e) { }
                            await message.reply("🤖 ¡Gracias! He recibido tu comprobante y lo he enviado a nuestro equipo para validación. En breve un asesor confirmará tu pago. 😊");
                            userStates.set(userId, { ...stateData, state: 'waiting_admin_confirmation' });
                            await applyLabelToChat(userId, getClient(), ['pago', 'revisión', 'manual']);
                            return;
                        }

                        const amountEval = paymentDecisionService.evaluatePaymentAmountMatch({
                            currentAmount,
                            previousPaid,
                            expectedTotal,
                            tolerance: 500
                        });
                        const amountMatches = amountEval.matches;

                        if (!amountMatches) {
                            if (amountEval.isShortPayment) {
                                console.log(`[AUTO-VALIDATE] ❌ Monto acumulado ${totalPaidSoFar} es menor a esperado ${expectedTotal}. Guardando pago corto.`);
                                userStates.set(userId, paymentReceiptFlowService.buildShortPaymentState({
                                    stateData,
                                    totalPaidSoFar,
                                    rawAmount: currentAmount,
                                    check,
                                    receiptCheck
                                }));
                                const diff = expectedTotal - totalPaidSoFar;
                                await safeReply(
                                    message,
                                    `🤖 Revisé tu comprobante: detecté un pago de *$${currentAmount.toLocaleString('es-CO')}* a la llave correcta.\n\n` +
                                    `Con esto, has pagado un total de *$${totalPaidSoFar.toLocaleString('es-CO')}* COP de un total de *$${expectedTotal.toLocaleString('es-CO')}* COP. ` +
                                    `Aún hace falta un pago por el valor restante de *$${diff.toLocaleString('es-CO')}* COP. ⚠️\n\n` +
                                    `Por favor realiza la transferencia del monto restante y envía nuevamente el comprobante. 😊`,
                                    userId
                                );
                                await applyLabelToChat(userId, getClient(), ['pago', 'revisión', 'manual']);
                            } else {
                                console.log(`[AUTO-VALIDATE] ❌ Monto ${currentAmount} no coincide con esperado ${expectedTotal}.`);
                                await safeReply(
                                    message,
                                    `🤖 Revisé tu comprobante: detecté un pago de *$${currentAmount.toLocaleString('es-CO')}* a la llave correcta, ` +
                                    `pero el total de tu pedido es *$${expectedTotal.toLocaleString('es-CO')}*. ` +
                                    `Por favor verifica el monto y envía nuevamente el comprobante correcto. 😊`,
                                    userId
                                );
                            }
                            return;
                        }

                        // Seguridad estricta: exigir confirmación real en Gmail (Gmail Match por monto, fecha y referencia única)
                        let gmailMatch = null;
                        try {
                            const { findMatchingPayment } = require('../gmailService');
                            const gmailSearchOpts = paymentReceiptFlowService.buildGmailSearchMeta({
                                check,
                                receiptCheck,
                                stateData,
                                message
                            });
                            const lookup = await paymentReceiptFlowService.findGmailMatchWithRetry({
                                findMatchingPayment,
                                currentAmount,
                                totalPaidSoFar,
                                previousPaid,
                                userId,
                                check,
                                gmailSearchOpts,
                                logPrefix: '[AUTO-VALIDATE]'
                            });
                            gmailMatch = lookup.match;
                        } catch (gmErr) {
                            console.warn('[AUTO-VALIDATE] Error consultando Gmail Match:', gmErr.message);
                        }

                        if (!gmailMatch || !gmailMatch.id) {
                            console.log(`[AUTO-VALIDATE] ⚠️ Comprobante con llave/QR detectado por OCR (${currentAmount} / acumulado ${totalPaidSoFar}), pero SIN confirmación en Gmail. Pasando a revisión manual de asesores.`);
                        } else {
                            console.log(`[AUTO-VALIDATE] ✅ Llave, monto y Gmail Match válidos (ID: ${gmailMatch.id}). Ejecutando entrega automática...`);
                            await markPaymentReferenceUsed(receiptCheck.ref, userId, check.amount);

                            // Si el carrito items se perdió de memoria, intentar primero reconstruir renovación desde cuentas activas en Excel (solo si no es venta nueva)
                            if ((!stateData.items || stateData.items.length === 0) && stateData.isRenewal !== false) {
                                try {
                                    const { getAccountsByPhone } = require('../apiService');
                                    const activeAccounts = await getAccountsByPhone(stateData.realPhone || userId);
                                    const recentHistForRenewal = await getChatHistoryText(message).catch(() => '');
                                    const statePlat = (stateData.platform || '').toLowerCase().trim();
                                    const inferredPlat = (check.inferredPlatform || '').toLowerCase().trim();
                                    const renewalSource = `${statePlat} ${inferredPlat} ${recentHistForRenewal || ''}`.toLowerCase();
                                    if (Array.isArray(activeAccounts) && activeAccounts.length > 0) {
                                        const matchedActive = activeAccounts.filter(acc => {
                                            const stName = (acc.Streaming || '').toLowerCase().trim();
                                            if (!stName) return false;
                                            const stBase = stName.split(/[\s+(]/)[0].replace(/[^a-z0-9]/g, '');
                                            if (statePlat && !stName.includes(statePlat) && !statePlat.includes(stBase)) return false;
                                            if (inferredPlat && (stName.includes(inferredPlat) || inferredPlat.includes(stName))) return true;
                                            return stBase.length >= 3 && renewalSource.includes(stBase);
                                        });
                                        if (matchedActive.length > 0) {
                                            stateData.isRenewal = true;
                                            stateData.items = matchedActive;
                                            if (!(Number(stateData.durationMonths) > 1)) {
                                                try {
                                                    const histDuration = (typeof getDurationMonths === 'function')
                                                        ? getDurationMonths({ metadata: {} }, `${recentHistForRenewal || ''} ${(check && check.extractedDetails) || ''}`)
                                                        : 1;
                                                    if (histDuration > 1) {
                                                        stateData.durationMonths = histDuration;
                                                    }
                                                } catch (_) { }
                                            }
                                            console.log(`[AUTO-VALIDATE] 🔄 Renovación reconstruida desde Excel para ${userId}: ${matchedActive.map(a => a.Streaming).join(', ')}${stateData.durationMonths > 1 ? ` (${stateData.durationMonths} meses)` : ''}`);
                                        }
                                    }
                                } catch (renRecErr) {
                                    console.warn('[AUTO-VALIDATE] Advertencia reconstruyendo renovación desde Excel:', renRecErr.message);
                                }
                            }

                            // Si el carrito items se perdió de memoria pero stateData.platform, el OCR o el historial reciente menciona las plataformas cotizadas, reconstruirlo
                            if (!stateData.items || stateData.items.length === 0) {
                                try {
                                    const recentHist = await getChatHistoryText(message).catch(() => '');
                                    const sourceText = `${stateData.platform || ''} ${check.inferredPlatform || ''} ${recentHist || ''}`.toLowerCase();
                                    const recoveredItems = [];
                                    for (const p of allPlatforms) {
                                        const pNameLower = (p.name || '').toLowerCase();
                                        const baseWord = pNameLower.split(/[\s+(]/)[0].replace(/[^a-z0-9]/g, '');
                                        if (baseWord && baseWord.length >= 3 && sourceText.includes(baseWord)) {
                                            const defaultPlan = (Array.isArray(p.plans) && p.plans.length > 0) ? p.plans[0] : { name: 'Estándar', price: p.price || 0 };
                                            recoveredItems.push({
                                                name: p.name,
                                                Streaming: p.name,
                                                platform: p,
                                                chosenPlan: defaultPlan,
                                                price: Number(defaultPlan.price || p.price || 0),
                                                quantity: 1
                                            });
                                        }
                                    }
                                    if (recoveredItems.length > 0) {
                                        // Filtrar combinación de items que sume el monto pagado (o todos los detectados si coinciden)
                                        const sumAll = recoveredItems.reduce((acc, it) => acc + (it.price || 0), 0);
                                        if (Math.abs(sumAll - totalPaidSoFar) <= 2000) {
                                            stateData.items = recoveredItems;
                                        } else {
                                            const exactSingle = recoveredItems.filter(it => Math.abs((it.price || 0) - totalPaidSoFar) <= 1500);
                                            if (exactSingle.length === 1) {
                                                stateData.items = exactSingle;
                                            } else {
                                                // Buscar par de items que sumen totalPaidSoFar
                                                for (let i = 0; i < recoveredItems.length; i++) {
                                                    for (let j = i + 1; j < recoveredItems.length; j++) {
                                                        if (Math.abs((recoveredItems[i].price || 0) + (recoveredItems[j].price || 0) - totalPaidSoFar) <= 1500) {
                                                            stateData.items = [recoveredItems[i], recoveredItems[j]];
                                                            break;
                                                        }
                                                    }
                                                    if (stateData.items && stateData.items.length > 0) break;
                                                }
                                            }
                                        }
                                        if (stateData.items && stateData.items.length > 0) {
                                            console.log(`[AUTO-VALIDATE] 🔄 Carrito reconstruido desde contexto para ${userId}:`, stateData.items.map(i => i.name).join(', '));
                                        }
                                    }
                                } catch (recErr) {
                                    console.warn('[AUTO-VALIDATE] Advertencia reconstruyendo carrito:', recErr.message);
                                }
                            }

                            let hasNetflix = false;
                            if (stateData.items && Array.isArray(stateData.items)) {
                                hasNetflix = stateData.items.some(item => {
                                    if (!item) return false;
                                    const name = (item.Streaming || (item.platform ? item.platform.name : "") || item.name || "").toLowerCase();
                                    if (!name.includes('netflix') || name.includes('extra')) return false;
                                    const planName = ((item.chosenPlan && item.chosenPlan.name) || item.planName || "").toLowerCase();
                                    if (planName.includes('extra')) return false;
                                    if (item.chosenPlan && item.chosenPlan.isPersonalEmail === true) return false;
                                    const itemPrice = Number((item.chosenPlan && item.chosenPlan.price) || item.price || 0);
                                    if (itemPrice === 18000 || Number(stateData.total) === 18000 || Number(totalPaidSoFar) === 18000) return false;
                                    return true;
                                });
                            }

                            if (hasNetflix && !stateData.isRenewal) {
                                await message.reply("🤖 ¡Gracias! He verificado tu pago ✅\n\nListo, me confirmas por favor localidad o municipio donde se va a usar y operador de internet\n\nEj. suba-movistar");
                                const postPayNow = Date.now();
                                const postPayState = {
                                    ...stateData,
                                    state: 'awaiting_netflix_operator_post_payment',
                                    timestamp: postPayNow,
                                    paymentReceivedAt: postPayNow,
                                    lastPaymentValidated: null,
                                    paymentMethod: check.bank || 'Transferencia',
                                    checkAmount: totalPaidSoFar,
                                    gmailMatchId: gmailMatch.id,
                                    ocrBank: check.bank || null,
                                    ocrDestinationKey: check.destinationKey || null,
                                    ocrDestinationName: check.destinationName || null,
                                    ocrReference: (receiptCheck && receiptCheck.ref) || check.transactionReference || null,
                                    ocrReceiptDate: (receiptCheck && receiptCheck.receiptDateISO) || check.receiptDate || null,
                                    ocrExtractedDetails: check.extractedDetails || null
                                };
                                userStates.set(userId, postPayState);
                                const syncPhone = String(stateData.realPhone || '').replace(/\D/g, '');
                                if (syncPhone) {
                                    userStates.set(syncPhone, postPayState);
                                    userStates.set(`${syncPhone}@c.us`, postPayState);
                                }
                                return;
                            }

                            const validationResult = await executePaymentValidation(
                                userId,
                                {
                                    ...stateData,
                                    total: totalPaidSoFar,
                                    paymentMethod: `Gmail Match (${check.bank || 'Bre-B'})`,
                                    gmailMatchId: gmailMatch.id,
                                    ocrBank: check.bank || null,
                                    ocrDestinationKey: check.destinationKey || null,
                                    ocrDestinationName: check.destinationName || null,
                                    ocrReference: (receiptCheck && receiptCheck.ref) || check.transactionReference || null,
                                    ocrReceiptDate: (receiptCheck && receiptCheck.receiptDateISO) || check.receiptDate || null,
                                    ocrExtractedDetails: check.extractedDetails || null
                                }, getClient(), userStates, null, gmailMatch.id
                            );

                            if (validationResult.success) {
                                console.log(`[AUTO-VALIDATE] ✅ Pago auto-validado (Gmail Match) para ${userId} ($${check.amount} · ${check.bank || 'Desconocido'} · Llave: ${check.destinationKey} · Gmail ID: ${gmailMatch.id}).`);
                                return;
                            }
                        }
                    }

                    // Si la llave no fue leída (OCR no la encontró), caer al flujo manual
                    if (!keyFound) {
                        console.log(`[AUTO-VALIDATE] No se pudo leer la llave destino en el comprobante. Flujo manual.`);
                    }

                } else {
                    const rejectInfo = paymentReceiptFlowService.classifyNonReceiptImage(check);
                    if (rejectInfo.shouldEscalateManual) {
                        console.warn(`[AUTO-VALIDATE] Error técnico de OCR en IA (${check.errorDetails || 'Error desconocido'}). Pasando a flujo de revisión manual de asesores.`);
                    } else {
                        console.log(`[AUTO-VALIDATE] ❌ Imagen rechazada (${rejectInfo.rejectCategory}). details="${check.extractedDetails || ''}"`);
                        await message.reply(rejectInfo.replyText);
                        userStates.set(userId, { ...stateData, state: 'awaiting_payment_confirmation' });
                        return;
                    }
                }
            } catch (autoErr) {
                console.error(`[AUTO-VALIDATE] Error durante validación automática:`, autoErr.message);
            }
        }

        // --- FALLBACK MANUAL: AVISO AL GRUPO ---
        try {
            const type = message.hasMedia ? "📸 Comprobante de pago" : "✅ Confirmación de pago por texto";
            const { getClientDisplayInfo } = require('../billingService');
            const clientInfo = await getClientDisplayInfo(userId, getClient(), message, stateData);
            
            let confirmOptions = `*@bot confirmar ${clientInfo.primaryId}*`;
            if (clientInfo.secondaryId) {
                confirmOptions += ` o *@bot confirmar ${clientInfo.secondaryId}*`;
            }

            const ocrCheck = stateData && stateData._lastOcrCheck ? stateData._lastOcrCheck : null;
            const ocrLines = ocrCheck ? (
                `\n💰 *Monto OCR:* ${ocrCheck.amount || '?'}` +
                `\n🏦 *Banco:* ${ocrCheck.bank || 'Desconocido'}` +
                (ocrCheck.destinationKey || ocrCheck.destinationName ? `\n🔑 *Destino:* ${ocrCheck.destinationKey || ocrCheck.destinationName}` : '') +
                (ocrCheck.transactionReference ? `\n🧾 *Ref:* ${ocrCheck.transactionReference}` : '')
            ) : '';
            const fallbackMsg = `🚨 ${type} recibido de ${clientInfo.userTag}. Por favor revisar.${ocrLines}\n\nPara validar: ${confirmOptions} o *si me llegó ${clientInfo.primaryId}*`;

            await paymentReceiptFlowService.forwardReceiptToAdminGroup({
                client: getClient(),
                groupId: GROUP_ID,
                caption: fallbackMsg,
                singleMediaData,
                message,
                downloadMediaWithRetry
            });
        } catch (error) {
            console.error('Error enviando notificación al grupo:', error);
        }
        await applyLabelToChat(userId, getClient(), ['pago', 'revisión', 'manual']);

        // Revisar Netflix para pedir operador
        const hasNetflix = paymentReceiptFlowService.hasStandardNetflixItem(stateData.items);

        if (hasNetflix && !stateData.isRenewal) {
            await message.reply("🤖 ¡Gracias! He recibido tu comprobante de pago. 🎉\n\nListo, me confirmas por favor localidad o municipio donde se va a usar y operador de internet\n\nEj. suba-movistar");
            const nextFallbackNetflixState = {
                ...stateData,
                state: 'awaiting_netflix_operator_post_payment',
                paymentMethod: (typeof check !== 'undefined' && check && check.bank) || stateData.paymentMethod || 'Transferencia',
                checkAmount: (typeof check !== 'undefined' && check && check.amount) || stateData.checkAmount || stateData.total || null,
                transactionReference: (typeof receiptCheck !== 'undefined' && receiptCheck && receiptCheck.ref) || (typeof check !== 'undefined' && check && check.transactionReference) || stateData.transactionReference || null,
                receiptDate: (typeof receiptCheck !== 'undefined' && receiptCheck && receiptCheck.receiptDateISO) || (typeof check !== 'undefined' && check && check.receiptDate) || stateData.receiptDate || null,
                payerName: (typeof check !== 'undefined' && check && check.payerName) || stateData.payerName || null,
                ocrBank: (typeof check !== 'undefined' && check && check.bank) || stateData.ocrBank || null,
                ocrDestinationKey: (typeof check !== 'undefined' && check && check.destinationKey) || stateData.ocrDestinationKey || null,
                ocrDestinationName: (typeof check !== 'undefined' && check && check.destinationName) || stateData.ocrDestinationName || null,
                ocrReference: (typeof receiptCheck !== 'undefined' && receiptCheck && receiptCheck.ref) || (typeof check !== 'undefined' && check && check.transactionReference) || stateData.ocrReference || null,
                ocrReceiptDate: (typeof receiptCheck !== 'undefined' && receiptCheck && receiptCheck.receiptDateISO) || (typeof check !== 'undefined' && check && check.receiptDate) || stateData.ocrReceiptDate || null,
                isRenewal: stateData.isRenewal === true,
                timestamp: Date.now()
            };
            userStates.set(userId, nextFallbackNetflixState);
            const syncPhoneFallback = String(stateData.realPhone || realPhone || '').replace(/\D/g, '');
            if (syncPhoneFallback) {
                userStates.set(syncPhoneFallback, nextFallbackNetflixState);
                userStates.set(`${syncPhoneFallback}@c.us`, nextFallbackNetflixState);
            }
            return;
        }

        const { getPlatformAvailability } = require('../availabilityService');
        let nonImmediatePlats = [];
        if (stateData.items && Array.isArray(stateData.items)) {
            for (const item of stateData.items) {
                const name = (item.Streaming || (item.platform ? item.platform.name : "") || item.name || "");
                if (name) {
                    const avail = await getPlatformAvailability(name);
                    if (!avail.immediate) {
                        nonImmediatePlats.push(name);
                    }
                }
            }
        }

        if (nonImmediatePlats.length > 0) {
            const uniquePlats = [...new Set(nonImmediatePlats)];
            if (stateData.isRenewal) {
                if (message.hasMedia) {
                    await message.reply(`🤖 Hemos recibido tu comprobante para la renovación de *${uniquePlats.join(', ')}*. Un asesor validará tu pago y renovará tu suscripción lo antes posible. ¡Gracias por tu preferencia! 😊`);
                } else {
                    await message.reply(`🤖 Hemos recibido tu confirmación para la renovación de *${uniquePlats.join(', ')}*. Un asesor validará que el dinero esté en la cuenta para renovar tu suscripción. ¡Gracias por tu preferencia! 😊`);
                }
            } else {
                if (message.hasMedia) {
                    await message.reply(`🤖 Hemos recibido tu comprobante. Ten en cuenta que para *${uniquePlats.join(', ')}* la entrega/activación tomará un poco más de lo habitual y no será de inmediato. Un asesor validará tu pago y te entregará tus accesos lo antes posible. ¡Gracias por tu paciencia! 😊`);
                } else {
                    await message.reply(`🤖 Hemos recibido tu confirmación. Ten en cuenta que para *${uniquePlats.join(', ')}* la entrega/activación tomará un poco más de lo habitual y no será de inmediato. Un asesor validará que el dinero esté en la cuenta para procesar tu pedido. ¡Gracias por tu paciencia! 😊`);
                }
            }
        } else {
            if (stateData.isRenewal) {
                if (message.hasMedia) {
                    await message.reply("🤖 Hemos recibido tu comprobante. Un asesor validará el pago en un momento para renovar tu suscripción.");
                } else {
                    await message.reply("🤖 Hemos recibido tu confirmación. Un asesor validará el pago para renovar tu suscripción.");
                }
            } else {
                if (message.hasMedia) {
                    await message.reply("🤖 Hemos recibido tu comprobante. Un asesor validará el pago en un momento para entregarte tus accesos.");
                } else {
                    await message.reply("🤖 Hemos recibido tu confirmación. Un asesor validará que el dinero esté en la cuenta para procesar tu pedido.");
                }
            }
        }

        // No registramos todavía. Guardamos el estado para que el admin lo confirme manualmente.
        const newState = { ...stateData, state: 'waiting_admin_confirmation' };
        userStates.set(userId, newState);
    } else {
        // En vez de repetir robóticamente, usamos IA para responder dudas si el usuario pregunta algo
        const { getChatHistoryText } = require('../salesService');
        const historyText = await getChatHistoryText(message);
        await processFallbackWithEscalation(message, userId, isMedia, singleMediaData, historyText);
    }
}

    return { handleAwaitingPaymentConfirmation };
}

module.exports = {
    createPaymentConfirmationHandler
};
