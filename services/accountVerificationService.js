/**
 * Entrega y verificación de códigos de acceso (TOTP offline, Gmail OTP, enlaces de hogar Netflix/Disney/Claude/GPT).
 * Extraído de index.js siguiendo el patrón Strangler Fig.
 */
const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const GROUP_ID = '120363102144405222@g.us';

// Mapas de deduplicación y enfriamiento compartidos a nivel de módulo
const RECENT_CODE_TTL_MS = 90 * 1000;
const recentlySentCodes = new Map();
const recentNotFoundNotices = new Map();
const totpFailureAlertCooldowns = new Map();

async function defaultSafeReply(message, text, targetUserId = null, client = null) {
    try {
        if (message && !message.isWebRequest && typeof message.reply === 'function') {
            await message.reply(text);
            return true;
        }
    } catch (replyErr) {
        console.warn('[accountVerificationService] message.reply falló, intentando fallback client.sendMessage:', replyErr.message);
    }
    const activeClient = client || (typeof global !== 'undefined' ? global.client : null);
    const fallbackTarget = targetUserId || (message && message.from) || null;
    if (activeClient && typeof activeClient.sendMessage === 'function' && fallbackTarget && !String(fallbackTarget).startsWith('web_')) {
        try {
            await activeClient.sendMessage(fallbackTarget, text, { sendSeen: false });
            return true;
        } catch (sendErr) {
            console.error('[accountVerificationService] Fallback client.sendMessage falló:', sendErr.message);
            return false;
        }
    }
    return false;
}

async function processAccountVerificationCode(message, userId, targetAccount, realPhone, client, userStates, options = {}) {
    const safeReply = typeof options.safeReply === 'function'
        ? options.safeReply
        : (msg, text, targetId) => defaultSafeReply(msg, text, targetId || userId, client);
    const accountEmail = (targetAccount.correo || "").trim().toLowerCase();
    const streamingName = (targetAccount.Streaming || "").toUpperCase();
    const isChatGpt = streamingName.includes('GPT') || streamingName.includes('CHATGPT');
    const isNetflixExtra = streamingName.includes('NETFLIX') && streamingName.includes('EXTRA');
    const { isCodeFailureReport, isEmailOtpScreenOrRequest } = require('../totpService');
    const incomingText = (message && !message.isWebRequest && message.body) ? String(message.body) : '';
    const ocrContextText = `${incomingText} ${options.ocrText || ''}`;
    const isEmailCodeRequest = Boolean(options.isEmailCodeScreen) || isEmailOtpScreenOrRequest(ocrContextText);
    const isFailureReport = Boolean(options.forceGmailFallback) || isEmailCodeRequest || isCodeFailureReport(incomingText);
    const clientIp = options.clientIp || null;
    const deviceInfo = (options.deviceLabel || options.userAgent || options.deviceToken)
        ? { deviceLabel: options.deviceLabel || null, userAgent: options.userAgent || null, deviceToken: options.deviceToken || null }
        : null;

    if (accountEmail && !isNetflixExtra) {
        const fs = require('fs');
        const path = require('path');

        // A. Es una cuenta GPT o Amazon con TOTP offline
        const gptSecrets = fs.existsSync(path.join(ROOT_DIR, 'tokens', 'gpt_secrets.json'))
            ? JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'tokens', 'gpt_secrets.json'), 'utf8'))
            : {};
        const hasTotpSecret = gptSecrets[accountEmail];

        if (hasTotpSecret && isFailureReport) {
            console.warn(`[TOTP Fallback] ⚠️ Cliente @${realPhone || userId} reportó fallo o pantalla de código por correo para ${accountEmail} (${streamingName}). Saltando a respaldo de Gmail...`);
            if (isEmailCodeRequest && isChatGpt) {
                await message.reply(
                    `🔐 *Por seguridad, así debes iniciar sesión en ChatGPT:*\n\n` +
                    `1️⃣ Ingresa el *correo* de la cuenta.\n` +
                    `2️⃣ Elige *"Continuar con contraseña"* e ingresa la *clave* (para que te pida el código *2FA de autenticador* y no el del correo).\n\n` +
                    `⏳ Como veo que esta vez el código ya se envió a nuestra bandeja de correo, voy a buscarlo en Gmail para ayudarte a entrar...`
                ).catch(() => {});
            } else if (!isEmailCodeRequest) {
                const lastAlert = totpFailureAlertCooldowns.get(accountEmail) || 0;
                if (Date.now() - lastAlert > 4 * 60 * 60 * 1000 && client && client.sendMessage) {
                    totpFailureAlertCooldowns.set(accountEmail, Date.now());
                    const alertText = `⚠️ *[ALERTA SEMILLA 2FA RECHAZADA]*\n\n` +
                        `El cliente *+${realPhone || userId}* reportó que el código TOTP de *${streamingName}* (\`${accountEmail}\`) no funciona.\n` +
                        `El bot activó respaldo automático por Gmail. Por favor revisa si la semilla en *Cuentas 2FA* está desactualizada.`;
                    client.sendMessage('120363427163636523@g.us', alertText, { sendSeen: false }).catch(() => {});
                }
            }
        }

        if (hasTotpSecret && !isFailureReport) {
            let secretService = "CHATGPT";
            if (typeof hasTotpSecret === 'object' && hasTotpSecret.service) {
                secretService = hasTotpSecret.service.toUpperCase();
            } else {
                if (accountEmail.includes('amazon') || accountEmail.includes('prime')) {
                    secretService = 'AMAZON';
                } else if (accountEmail.includes('netflix')) {
                    secretService = 'NETFLIX';
                }
            }

            const matchesService = streamingName.includes(secretService) || secretService.includes(streamingName) || streamingName.includes('GPT') || streamingName.includes('CHATGPT');

            if (matchesService) {
                const { generateGPTCode, checkAndIncrementUsage } = require('../totpService');
                const { isAiLimitedPlatform } = require('../deviceLimitService');
                const isAi = isAiLimitedPlatform(streamingName);
                let deviceStatus = null;

                const totpDedupKey = `totp:${realPhone || userId}:${accountEmail}`;
                const totpNowMs = Date.now();
                const totpLastSentMs = recentlySentCodes.get(totpDedupKey) || 0;
                if (totpLastSentMs > 0 && (totpNowMs - totpLastSentMs) < RECENT_CODE_TTL_MS) {
                    const waitSecs = Math.max(1, Math.ceil((RECENT_CODE_TTL_MS - (totpNowMs - totpLastSentMs)) / 1000));
                    console.log(`[Code Dedup] 🛑 Omitiendo envío duplicado TOTP (${totpDedupKey}) para @${String(userId).replace('@c.us', '')} (enviado hace ${Math.round((totpNowMs - totpLastSentMs) / 1000)}s).`);
                    const cooldownMsg = `🤖 *Código 2FA enviado recientemente*\n\nPor seguridad, espera *${waitSecs} segundos* antes de solicitar un nuevo código para *${streamingName}*.\n\n_Usa el último código que te enviamos o comunícate con un asesor si necesitas ayuda._`;
                    await message.reply(cooldownMsg);
                    return {
                        success: false,
                        cooldownActive: true,
                        rateLimited: true,
                        retryAfterSeconds: waitSecs,
                        isLimitedPlatform: isAi,
                        message: `Por seguridad, espera ${waitSecs} segundos antes de solicitar un nuevo código para ${streamingName}.`
                    };
                }

                if (isAi) {
                    const profileIdent = targetAccount ? (targetAccount.Nombre || targetAccount.nombre || targetAccount["pin perfil"] || targetAccount.perfil || "") : "";
                    deviceStatus = checkAndIncrementUsage(realPhone, accountEmail, 3, 3 * 60 * 1000, profileIdent, clientIp, deviceInfo);
                    if (!deviceStatus.canRequest) {
                        if (deviceStatus.cooldownActive || deviceStatus.rateLimited) {
                            const rateMsg = `🤖 *Límite temporal de códigos alcanzado*\n\n${deviceStatus.message || 'Espera unos momentos antes de solicitar otro código.'}\n\n_Si no logras ingresar, por favor comunícate con un asesor para ayudarte._`;
                            await message.reply(rateMsg);
                            return {
                                success: false,
                                cooldownActive: Boolean(deviceStatus.cooldownActive),
                                rateLimited: true,
                                retryAfterSeconds: deviceStatus.retryAfterSeconds || 60,
                                isLimitedPlatform: true,
                                devicesUsed: deviceStatus.devicesUsed,
                                devicesRemaining: deviceStatus.devicesRemaining,
                                maxDevices: deviceStatus.maxDevices || 3,
                                registeredDevices: deviceStatus.registeredDevices || [],
                                message: deviceStatus.message || "Límite temporal de solicitudes alcanzado. Intenta nuevamente en unos momentos."
                            };
                        }
                        const webHint = !message.isWebRequest
                            ? `\n\n💡 *¿Estás en uno de tus equipos habituales?* Pide el código abriendo https://sheerit.co/mis-servicios desde ese mismo equipo para reconocerlo automáticamente sin descontar cupo.`
                            : '';
                        const limitMsg = `🤖 *Límite de dispositivos alcanzado (3/3)*\n\n` +
                            `Has alcanzado el límite de *3 dispositivos permitidos* para tu perfil de *${streamingName}*.\n\n` +
                            `Por políticas del servicio y seguridad, no es posible autorizar más dispositivos.\n\n` +
                            `Si cambiaste de equipo o necesitas transferir tu perfil, por favor comunícate con un asesor para ayudarte. 😊${webHint}`;
                        await message.reply(limitMsg);
                        return {
                            success: false,
                            limitReached: true,
                            isLimitedPlatform: true,
                            devicesUsed: deviceStatus.devicesUsed,
                            devicesRemaining: 0,
                            maxDevices: 3,
                            registeredDevices: deviceStatus.registeredDevices || [],
                            message: "Has alcanzado el límite de 3 dispositivos permitidos para este servicio. Contacta a soporte para transferir tu acceso."
                        };
                    }
                }

                const code = generateGPTCode(accountEmail);
                if (code) {
                    let remainingMsg = "";
                    if (isAi && deviceStatus) {
                        const remText = deviceStatus.devicesRemaining === 1
                            ? "Te queda *1 dispositivo disponible*"
                            : `Te quedan *${deviceStatus.devicesRemaining} dispositivos disponibles*`;
                        const devTag = deviceStatus.deviceAlreadyRegistered && deviceStatus.deviceLabel
                            ? `\n_Equipo ya registrado: ${deviceStatus.deviceLabel} (sin descontar cupo)_`
                            : (deviceStatus.isNewDevice && deviceStatus.deviceLabel && deviceStatus.deviceLabel !== 'WhatsApp'
                                ? `\n_Dispositivo vinculado: ${deviceStatus.deviceLabel}_`
                                : '');
                        remainingMsg = `\n\n📱 *Dispositivos:* ${remText} (${deviceStatus.devicesUsed}/${deviceStatus.maxDevices} usados).${devTag}`;
                    }
                    const chatGptTotpHint = isChatGpt
                        ? `\n\n🔐 *Por seguridad:* Ingresa con *correo + contraseña* ("Continuar con contraseña") para que ChatGPT te pida este código de *2FA* y no uno al correo.`
                        : '';
                    await message.reply(`🤖 🔐 *Tu código de acceso (2FA) para ${streamingName}:* 🚀\n\n🔢 Código: *${code}*${remainingMsg}\n\n_Este código cambia cada 30 segundos. Úsalo pronto._${chatGptTotpHint}`);
                    recentlySentCodes.set(totpDedupKey, Date.now());
                    userStates.delete(userId);
                    return {
                        success: true,
                        code: code,
                        type: 'totp',
                        isLimitedPlatform: isAi,
                        devicesUsed: isAi && deviceStatus ? deviceStatus.devicesUsed : null,
                        devicesRemaining: isAi && deviceStatus ? deviceStatus.devicesRemaining : null,
                        maxDevices: isAi && deviceStatus ? deviceStatus.maxDevices : null,
                        isNewDevice: isAi && deviceStatus ? Boolean(deviceStatus.isNewDevice) : false,
                        deviceAlreadyRegistered: isAi && deviceStatus ? Boolean(deviceStatus.deviceAlreadyRegistered) : false,
                        deviceLabel: isAi && deviceStatus ? (deviceStatus.deviceLabel || null) : null,
                        registeredDevices: isAi && deviceStatus ? (deviceStatus.registeredDevices || []) : [],
                        message: `Código 2FA generado: ${code}`
                    };
                }
            }
        }

        // B. Cuenta con token de Gmail configurado (Disney+, Max, Netflix 4K, YouTube, etc.)
        const tokenExists = fs.existsSync(path.join(ROOT_DIR, 'tokens', `token_${accountEmail}.json`));

        if (tokenExists) {
            const { findRecentCodes } = require('../gmailService');
            try {
                const nameLower = streamingName.toLowerCase();
                const isClaude = nameLower.includes('claude');
                let searchFilter = '';
                if (isClaude) searchFilter = '(claude OR anthropic)';
                else if (nameLower.includes('youtube')) searchFilter = '(youtube OR google)';
                else if (nameLower.includes('netflix')) searchFilter = 'netflix';
                else if (nameLower.includes('disney') || nameLower.includes('star')) searchFilter = '(disney OR star)';
                else if (nameLower.includes('amazon') || nameLower.includes('prime')) searchFilter = '(amazon OR prime)';
                else if (nameLower.includes('hbo') || nameLower.includes('max')) searchFilter = '(max OR hbo)';
                else if (nameLower.includes('paramount')) searchFilter = 'paramount';
                else if (nameLower.includes('gpt') || nameLower.includes('chatgpt')) searchFilter = '(openai OR chatgpt)';
                else if (nameLower.includes('canva')) searchFilter = 'canva';
                else if (nameLower.includes('apple')) searchFilter = 'apple';
                const gmailToleranceMinutes = isChatGpt ? 15 : 10;
                let codes = await findRecentCodes(accountEmail, gmailToleranceMinutes, searchFilter, streamingName);

                // Seguridad ChatGPT/OpenAI: entregar únicamente código OTP numérico de 6 dígitos; NUNCA exponer enlaces del correo (suelen ser enlaces de reset de contraseña)
                if (codes && codes.length > 0 && isChatGpt) {
                    codes = codes
                        .map(c => ({
                            ...c,
                            link: null,
                            code: (c.code && /^\d{6}$/.test(String(c.code).trim())) ? String(c.code).trim() : null
                        }))
                        .filter(c => Boolean(c.code));
                }

                if (codes && codes.length > 0 && nameLower.includes('netflix')) {
                    const isNetflixPasswordLink = (url) => {
                        if (!url) return false;
                        const lowerUrl = String(url).toLowerCase();
                        return lowerUrl.includes('/password') || lowerUrl.includes('lkid=url_password') || lowerUrl.includes('password-reset') || lowerUrl.includes('forgot-password') || lowerUrl.includes('reset-password') || lowerUrl.includes('reset_password');
                    };
                    codes = codes.map(c => ({
                        ...c,
                        link: isNetflixPasswordLink(c.link) ? null : c.link
                    })).filter(c => {
                        const hasFourDigitPin = c.code && /^\d{4}$/.test(String(c.code).trim());
                        return Boolean(c.link) || Boolean(hasFourDigitPin);
                    });
                }

                // Filtrar falsos códigos estáticos de dirección postal de Anthropic (90375, 94104, 548) y priorizar enlaces mágicos o códigos OTP reales de 6 dígitos
                if (codes && codes.length > 0 && isClaude) {
                    const invalidStaticCodes = new Set(['90375', '94104', '94105', '94107', '94108', '548']);
                    codes = codes.map(c => {
                        const cleanCode = c.code ? String(c.code).trim() : null;
                        const validClaudeCode = cleanCode && !invalidStaticCodes.has(cleanCode) && /^\d{6}$/.test(cleanCode) ? cleanCode : null;
                        return { ...c, code: validClaudeCode };
                    }).filter(c => c.link || c.code || /claude|anthropic/i.test(`${c.subject || ''} ${c.snippet || ''}`));

                    // Descartar enlaces mágicos de Claude ya abiertos/consumidos (hits > 0) para no entregar enlaces caducados
                    const totalClaudeCandidates = codes.length;
                    try {
                        const shortener = require('../urlShortenerService');
                        const checkConsumed = (targetUrl) => {
                            if (!targetUrl) return false;
                            if (typeof shortener.isUrlConsumed === 'function') return Boolean(shortener.isUrlConsumed(targetUrl));
                            if (typeof shortener.hasHits === 'function') return Boolean(shortener.hasHits(targetUrl));
                            return false;
                        };
                        codes = codes.filter(c => {
                            if (c.code) return true;
                            if (c.link && checkConsumed(c.link)) return false;
                            return true;
                        });
                    } catch (_) {}

                    if (totalClaudeCandidates > 0 && codes.length === 0) {
                        const usedLinkMsg = `⚠️ El último enlace de acceso de *${streamingName}* que llegó al correo ya fue abierto/usado y Claude solo permite usar cada enlace una vez.\n\nPor favor presiona *"Reenviar código"* en Claude, espera unos segundos y vuelve a escribirme *código* para enviarte un enlace nuevo. 😊`;
                        if (!message.isWebRequest) {
                            await safeReply(message, usedLinkMsg, userId);
                        }
                        userStates.delete(userId);
                        return {
                            success: false,
                            linkExpired: true,
                            message: `El último enlace de ${streamingName} ya fue usado. Solicita uno nuevo en Claude.`
                        };
                    }

                    codes.sort((a, b) => {
                        const aScore = (a.link ? 2 : 0) + (a.code ? 1 : 0);
                        const bScore = (b.link ? 2 : 0) + (b.code ? 1 : 0);
                        if (bScore !== aScore) return bScore - aScore;
                        return (a.time || 0) - (b.time || 0);
                    });
                }

                if (codes && codes.length > 0) {
                    const { isAiLimitedPlatform, registerDeviceRequest } = require('../deviceLimitService');
                    const isAi = isAiLimitedPlatform(streamingName);
                    let deviceStatus = null;

                    if (isAi) {
                        const profileIdent = targetAccount ? (targetAccount.Nombre || targetAccount.nombre || targetAccount["pin perfil"] || targetAccount.perfil || "") : "";
                        deviceStatus = registerDeviceRequest(realPhone, accountEmail || streamingName, clientIp, 3, 3 * 60 * 1000, profileIdent, null, deviceInfo);
                        if (!deviceStatus.canRequest) {
                            const webHint = !message.isWebRequest
                                ? `\n\n💡 *¿Estás en uno de tus equipos habituales?* Pide el código abriendo https://sheerit.co/mis-servicios desde ese mismo equipo para reconocerlo automáticamente sin descontar cupo.`
                                : '';
                            const limitMsg = `🤖 *Límite de dispositivos alcanzado (3/3)*\n\n` +
                                `Has alcanzado el límite de *3 dispositivos permitidos* para tu perfil de *${streamingName}*.\n\n` +
                                `Por políticas del servicio y seguridad, no es posible autorizar más dispositivos.\n\n` +
                                `Si cambiaste de equipo o necesitas transferir tu perfil, por favor comunícate con un asesor para ayudarte. 😊${webHint}`;
                            await safeReply(message, limitMsg, userId);
                            userStates.delete(userId);
                            return {
                                success: false,
                                limitReached: true,
                                isLimitedPlatform: true,
                                devicesUsed: deviceStatus.devicesUsed,
                                devicesRemaining: 0,
                                maxDevices: 3,
                                registeredDevices: deviceStatus.registeredDevices || [],
                                message: "Has alcanzado el límite de 3 dispositivos permitidos para este servicio. Contacta a soporte para transferir tu acceso."
                            };
                        }
                    }

                    // Plataformas basadas ÚNICAMENTE en Enlace Mágico / Magic Link (ej: Claude, Canva)
                    const isLinkOnlyPlatform = nameLower.includes('claude') || nameLower.includes('canva') || nameLower.includes('notion') || nameLower.includes('medium');

                    // Plataformas basadas ÚNICAMENTE en Código OTP (ej: Disney+, Max, Amazon, Paramount, VIX, ChatGPT Email OTP)
                    const isCodeOnlyPlatform = !isLinkOnlyPlatform && (nameLower.includes('disney') || nameLower.includes('star') || (nameLower.includes('max') && !nameLower.includes('claude')) || nameLower.includes('hbo') || nameLower.includes('prime') || nameLower.includes('amazon') || nameLower.includes('paramount') || nameLower.includes('vix') || nameLower.includes('gpt') || nameLower.includes('chatgpt'));

                    const latest = (isCodeOnlyPlatform && !codes[0]?.code)
                        ? (codes.find(c => c && c.code) || codes[0])
                        : codes[0];

                    let response = '';
                    let validVerificationLink = null;
                    let deliveredLink = latest.link || null;

                    if (isLinkOnlyPlatform) {
                        if (isClaude && latest.link) {
                            try {
                                const { shortenUrl } = require('../urlShortenerService');
                                deliveredLink = await shortenUrl(latest.link, {
                                    phone: realPhone || '',
                                    platform: streamingName,
                                    accountEmail,
                                    type: 'claude_magic_link'
                                });
                            } catch (_) {
                                deliveredLink = latest.link;
                            }
                        }
                        // 1. ENTREGA DE ENLACE MÁGICO O CÓDIGO EMAIL (CLAUDE, CANVA, CHATGPT, ETC.)
                        if (isClaude && deliveredLink) {
                            response = `🤖 *Acceso de ${streamingName}* 🚀\n\n`;
                            response += `👉 ${deliveredLink}\n\n`;
                            if (latest.code) {
                                response += `🔢 *Tu código de acceso es:* *${latest.code}*\n\n`;
                            }
                            response += `*¿Te pide código de 6 dígitos?* Abre ese enlace en tu celular o navegador: ahí te muestra el código (o te inicia sesión directo).\n`;
                            response += `⏰ Recibido hace ${latest.time} min (vence en 10 min).`;
                        } else {
                            const headerKind = deliveredLink ? 'Enlace de acceso' : 'Código de acceso';
                            response = `🤖 *${headerKind} de ${streamingName} Encontrado* 🚀\n\n`;
                            if (deliveredLink) {
                                response += `🔗 *Haz clic en este enlace para iniciar sesión / activar tu cuenta:*\n👉 ${deliveredLink}\n\n`;
                            }
                            if (latest.code) {
                                response += `🔢 *Tu código de acceso es:* *${latest.code}*\n\n`;
                            }
                            response += `📝 ${latest.snippet}\n⏰ Recibido hace ${latest.time} min.\n\n_Recuerda que este ${deliveredLink ? 'enlace' : 'código'} vence pronto._`;
                        }

                    } else if (nameLower.includes('netflix')) {
                        // 2. NETFLIX (CÓDIGO DE 4 DÍGITOS + ENLACE DE HOGAR SHEERIT)
                        let cleanPhone = realPhone ? String(realPhone).replace(/\D/g, '') : '';
                        if (!cleanPhone || cleanPhone.length > 13 || cleanPhone.length < 10) {
                            if (targetAccount && (targetAccount.numero || targetAccount.Numero || targetAccount.telefono || targetAccount.Telefono || targetAccount.celular)) {
                                cleanPhone = String(targetAccount.numero || targetAccount.Numero || targetAccount.telefono || targetAccount.Telefono || targetAccount.celular).replace(/\D/g, '');
                            }
                        }
                        const emailParam = accountEmail ? `&email=${encodeURIComponent(accountEmail)}` : '';
                        validVerificationLink = (cleanPhone && cleanPhone.length >= 10 && cleanPhone.length <= 13) 
                            ? `https://sheerit.co/verificar?tel=${cleanPhone}${emailParam}` 
                            : (accountEmail ? `https://sheerit.co/verificar?email=${encodeURIComponent(accountEmail)}` : `https://sheerit.co/verificar`);

                        const isFourDigitPin = latest.code && /^\d{4}$/.test(latest.code.toString().trim());
                        const lowerNetflixLink = latest.link ? String(latest.link).toLowerCase() : '';
                        const isTravelVerify = lowerNetflixLink.includes('travel/verify');
                        const isHouseholdAction = lowerNetflixLink.includes('update-primary-location') || lowerNetflixLink.includes('update_household') || lowerNetflixLink.includes('update-household') || lowerNetflixLink.includes('nftoken=');

                        let shortNetflixLink = null;
                        if (latest.link && (isTravelVerify || isHouseholdAction)) {
                            try {
                                const { shortenUrl } = require('../urlShortenerService');
                                shortNetflixLink = await shortenUrl(latest.link);
                            } catch (e) {
                                shortNetflixLink = latest.link;
                            }
                        }

                        response = `🤖 *${isFourDigitPin ? 'Código y Enlace' : (isTravelVerify ? 'Código Temporal' : 'Enlace de Hogar')} de NETFLIX (${accountEmail || 'Tu cuenta'}) Encontrado* 🚀\n\n`;
                        if (isFourDigitPin) {
                            response += `🔢 *Tu código de acceso es:* *${latest.code}*\n\n`;
                        }
                        if (isTravelVerify && shortNetflixLink) {
                            response += `🔑 *Haz clic aquí para ver tu código temporal de 4 dígitos en Netflix:*\n👉 ${shortNetflixLink}\n\n`;
                            response += `🌐 *O ábrelo desde el botón en nuestro portal:*\n👉 ${validVerificationLink}\n\n`;
                        } else if (shortNetflixLink) {
                            response += `🔗 *Ingresa a este enlace para confirmar el Hogar e IP en tu TV/celular:*\n👉 ${validVerificationLink}\n\n`;
                            response += `⚡ *Enlace directo de autorización rápida:*\n👉 ${shortNetflixLink}\n\n`;
                        } else {
                            response += `🔗 *Ingresa a este enlace para confirmar el acceso e IP de tu hogar en tu TV/celular:*\n👉 ${validVerificationLink}\n\n`;
                        }
                        response += `📝 ${latest.snippet}\n⏰ Recibido hace ${latest.time} min.\n\n_Recuerda que este enlace vence en 15 minutos._`;

                    } else if (isCodeOnlyPlatform || (!latest.link && latest.code)) {
                        // 3. ENTREGA EXCLUSIVA DE CÓDIGO (DISNEY, MAX, PRIME, ETC.)
                        if (!latest.code) {
                            const noCodeMsg = `⚠️ Encontré un correo reciente de *${streamingName}* en ${accountEmail || 'tu cuenta'}, pero no pude extraer el código numérico automáticamente.\n\nPor favor, intenta reenviar el código en tu pantalla o escribe *soporte* para que un asesor te ayude de inmediato.`;
                            if (!message.isWebRequest) {
                                await safeReply(message, noCodeMsg, userId);
                            }
                            userStates.delete(userId);
                            return {
                                success: false,
                                message: `No se pudo extraer el código numérico para ${streamingName}.`
                            };
                        }
                        response = `🤖 *Código de ${streamingName} Encontrado* 🚀\n\n`;
                        response += `🔢 *Tu código de acceso es:* *${latest.code}*\n\n`;
                        response += `⏰ Recibido hace ${latest.time} min.\n\n_Úsalo en tu pantalla o aplicación para iniciar sesión._`;
                        if (isChatGpt) {
                            response += `\n\n🔐 *Para la próxima vez (por seguridad):* Al entrar a ChatGPT elige *"Continuar con contraseña"* para que te pida el código *2FA* al instante.`;
                        }

                    } else {
                        // 4. CASO GENERAL RESTANTE
                        const hasLink = !!latest.link;
                        response = `🤖 *${hasLink ? 'Enlace de acceso' : 'Código'} de ${streamingName} Encontrado* 🚀\n\n`;
                        if (latest.code && !hasLink) {
                            response += `🔢 *Tu código de acceso es:* *${latest.code}*\n\n`;
                        }
                        if (hasLink) {
                            response += `🔗 *Haz clic en este enlace para iniciar sesión / activar tu cuenta:*\n👉 ${latest.link}\n\n`;
                        }
                        response += `📝 ${latest.snippet}\n⏰ Recibido hace ${latest.time} min.`;
                    }

                    if (isAi && deviceStatus) {
                        const remainingMsg = deviceStatus.devicesRemaining === 1
                            ? "Te queda *1 dispositivo disponible*"
                            : `Te quedan *${deviceStatus.devicesRemaining} dispositivos disponibles*`;
                        response += `\n\n📱 *Dispositivos:* ${remainingMsg} (${deviceStatus.devicesUsed}/${deviceStatus.maxDevices} usados).`;
                    }

                    const dedupToken = latest.code || latest.link || validVerificationLink || streamingName;
                    const dedupKey = `${userId}:${accountEmail}:${dedupToken}`;
                    const nowMs = Date.now();
                    const lastSentMs = recentlySentCodes.get(dedupKey) || 0;
                    const isDuplicateRecentCode = !message.isWebRequest && (nowMs - lastSentMs < RECENT_CODE_TTL_MS);

                    if (isDuplicateRecentCode) {
                        const hintKey = `${dedupKey}:hint`;
                        const lastHintMs = recentlySentCodes.get(hintKey) || 0;
                        console.log(`[Code Dedup] 🛑 Omitiendo envío duplicado de código/enlace (${dedupKey}) para @${String(userId).replace('@c.us', '')} (enviado hace ${Math.round((nowMs - lastSentMs) / 1000)}s).`);
                        if (nowMs - lastHintMs >= 20000) {
                            recentlySentCodes.set(hintKey, nowMs);
                            let hintMsg = '';
                            if (isClaude && deliveredLink) {
                                let wasAlreadyOpened = false;
                                try {
                                    const shortener = require('../urlShortenerService');
                                    const shortCode = String(deliveredLink).split('/l/')[1]?.split(/[?#]/)[0];
                                    const rec = shortCode && typeof shortener.getUrlRecord === 'function' ? shortener.getUrlRecord(shortCode) : null;
                                    wasAlreadyOpened = Boolean(rec && Array.isArray(rec.hits) && rec.hits.length > 0);
                                } catch (_) {}
                                hintMsg = wasAlreadyOpened
                                    ? `⚠️ El enlace anterior de *${streamingName}* ya fue abierto y Claude solo permite un único uso.\n\nPor favor presiona *"Reenviar código"* en Claude, espera unos segundos y vuelve a escribirme *código* para enviarte uno nuevo. 😊`
                                    : `🤖 El último enlace disponible de *${streamingName}* es el que te acabamos de enviar. Si no te deja ingresar o ya venció, presiona *"Reenviar código"* en Claude y vuelve a escribirme.`;
                            } else if (deliveredLink) {
                                hintMsg = `🤖 Ese enlace que te acabamos de enviar (${deliveredLink}) sigue siendo el más reciente para *${streamingName}*. Si necesitas uno nuevo, presiona *"Reenviar"* en tu pantalla y vuelve a escribirme.`;
                            } else if (latest.code) {
                                hintMsg = `🤖 El código más reciente recibido para *${streamingName}* sigue siendo *${latest.code}*. Si no te funciona o expiró, presiona *"Reenviar código"* en tu pantalla y vuelve a escribirme.`;
                            }
                            if (hintMsg) await safeReply(message, hintMsg, userId);
                        }
                    } else {
                        if (!message.isWebRequest) {
                            recentlySentCodes.set(dedupKey, nowMs);
                            for (const [k, ts] of recentlySentCodes.entries()) {
                                if (nowMs - ts >= RECENT_CODE_TTL_MS) recentlySentCodes.delete(k);
                            }
                        }
                        await safeReply(message, response, userId);
                    }
                    userStates.delete(userId);
                    return {
                        success: true,
                        code: latest.code || null,
                        link: deliveredLink || (nameLower.includes('netflix') ? validVerificationLink : null),
                        snippet: latest.snippet || null,
                        type: deliveredLink ? 'link' : (latest.code ? 'code' : 'general'),
                        isLimitedPlatform: isAi,
                        devicesUsed: isAi && deviceStatus ? deviceStatus.devicesUsed : null,
                        devicesRemaining: isAi && deviceStatus ? deviceStatus.devicesRemaining : null,
                        maxDevices: isAi && deviceStatus ? deviceStatus.maxDevices : null,
                        isNewDevice: isAi && deviceStatus ? Boolean(deviceStatus.isNewDevice) : false,
                        deviceAlreadyRegistered: isAi && deviceStatus ? Boolean(deviceStatus.deviceAlreadyRegistered) : false,
                        deviceLabel: isAi && deviceStatus ? (deviceStatus.deviceLabel || null) : null,
                        registeredDevices: isAi && deviceStatus ? (deviceStatus.registeredDevices || []) : [],
                        message: latest.code ? `Código encontrado: ${latest.code}` : (deliveredLink ? 'Enlace de acceso encontrado' : 'Código o enlace encontrado')
                    };
                } else {
                    const isHboMaxService = (nameLower.includes('hbo') || nameLower.includes('max')) && !isClaude;
                    const isNetflixService = nameLower.includes('netflix');
                    const isDisneyService = nameLower.includes('disney') || nameLower.includes('star');
                    const netflixPhoneDigits = (typeof realPhone !== 'undefined' && realPhone ? String(realPhone) : String(userId || '').split('@')[0]).replace(/\D/g, '');
                    const netflixPortalLink = netflixPhoneDigits ? `https://sheerit.co/actualizar?tel=${netflixPhoneDigits}` : 'https://sheerit.co/actualizar';
                    const notFoundText = (isChatGpt && isEmailCodeRequest)
                        ? `No encontré un código reciente de OpenAI en nuestra bandeja (${accountEmail}).\n\n🔐 *Forma recomendada (por seguridad):* Regresa al inicio de sesión, ingresa el correo, elige *"Continuar con contraseña"* e ingresa la clave; así te pedirá el código *2FA* y te lo entrego al instante escribiendo *"código gpt"*.\n\nSi prefieres usar el código al correo, presiona *"Reenviar correo electrónico"* en tu pantalla y escríbeme aquí en 15 segundos.`
                        : (isFailureReport
                            ? `Vi que el código anterior no te funcionó y aún no aparece un código nuevo en el correo de *${streamingName}* (${accountEmail}).\n\nPor favor selecciona en tu pantalla *'Enviar código al correo'* o *'Reenviar código'* y vuelve a escribirme aquí en unos segundos. También he notificado a un asesor por si requieres asistencia directa.`
                            : (isNetflixService
                                ? `No encontré códigos o enlaces recientes de *${streamingName}* en ${accountEmail}. Si estás actualizando el hogar o viendo temporalmente en tu TV:\n1️⃣ Selecciona *"Ver temporalmente"* o *"Actualizar Hogar"* (*"Esta es mi cuenta"*).\n2️⃣ Presiona *"Enviar email"* o *"Enviar código"*.\n3️⃣ Apenas lo envíes, entra aquí para obtener tu enlace o código al instante: ${netflixPortalLink} (o escríbeme *"ya lo envié"*).`
                                : (isDisneyService
                                    ? `No encontré códigos recientes en ${accountEmail} para ${streamingName}. Si te aparece la pantalla de hogar, selecciona *"Estoy fuera de casa"* o *"Actualizar Hogar"*, presiona *"Enviar código"* al correo y vuelve a escribirme apenas te pida el código.`
                                    : (isHboMaxService
                                        ? `No encontré códigos recientes en ${accountEmail} para ${streamingName}. Si te aparece la pantalla de verificación, primero selecciona *"Estoy en casa"* o *"Estoy de viaje"* para que te pida el código, y vuelve a escribirme apenas te aparezca la casilla del código.`
                                        : `No encontré códigos recientes en ${accountEmail} para ${streamingName}. Por favor, asegúrate de presionar 'Enviar código' en tu pantalla y vuelve a intentarlo.`))));
                    
                    // Si la solicitud provino de la web, no spamear por WhatsApp (la interfaz web ya recibe el resultado estructurado)
                    if (!message.isWebRequest) {
                        const now = Date.now();
                        const lastNotice = recentNotFoundNotices.get(userId) || 0;
                        if (isFailureReport || (now - lastNotice > 45000)) {
                            recentNotFoundNotices.set(userId, now);
                            await safeReply(message, `🤖 ${notFoundText}`, userId);
                        } else {
                            console.log(`[Anti-Spam 2FA] Omitiendo mensaje repetido de 'no encontré códigos' para ${userId} (cooldown activo de 45s)`);
                        }
                    }
                    if (isFailureReport && !(isChatGpt && isEmailCodeRequest) && !message.isWebRequest) {
                        userStates.set(userId, { state: 'waiting_human', waitingCount: 0, lastHumanInteraction: Date.now(), waiting_human_mode: 'bot' });
                        if (!global.supportQueue) global.supportQueue = [];
                        if (!global.supportQueue.includes(userId)) global.supportQueue.push(userId);
                    } else {
                        userStates.delete(userId);
                    }
                    return {
                        success: false,
                        message: notFoundText
                    };
                }
            } catch (err) {
                console.error(`Error al buscar códigos en Gmail para ${accountEmail}:`, err.message);
                if (err.message.includes('invalid_grant') || err.message.includes('auth') || err.message.includes('token') || err.message.includes('credential')) {
                    await safeReply(message, `⚠️ *Error de conexión con la cuenta* ⚠️\n\nEl buzón de correo de ${accountEmail} ha perdido la conexión de seguridad o requiere volver a vincularse.\n\nPor favor, contacta a soporte para que un administrador vincule la cuenta nuevamente.`, userId);
                } else {
                    await safeReply(message, `🤖 Hubo un inconveniente temporal al consultar los códigos en ${accountEmail}. Por favor, vuelve a intentarlo en un momento.`, userId);
                }
                userStates.delete(userId);
                return {
                    success: false,
                    message: `Error al consultar buzón: ${err.message}`
                };
            }
        }

        // C. Correo externo vinculado a una receta RPA — consulta directamente la BD
        let rpaAttemptedAndFailed = false;
        if (accountEmail) {
            try {
                const { pool } = require('../database');
                const [subRows] = await pool.query(
                    `SELECT sa.rpa_recipe_id, r.name as recipe_name, r.recipe_json
                     FROM stream_accounts sa
                     LEFT JOIN rpa_recipes r ON r.id = sa.rpa_recipe_id
                     WHERE sa.account_email = ? AND sa.is_provider = 1
                     LIMIT 1`,
                    [accountEmail.toLowerCase().trim()]
                );

                if (subRows.length > 0 && subRows[0].rpa_recipe_id && subRows[0].recipe_json) {
                    rpaAttemptedAndFailed = true;
                    await safeReply(message, `🤖 *Buscando tu código de acceso para ${streamingName}...* ⏳\n\nEsto puede tardar unos 30-45 segundos. Por favor espera en línea.`, userId);

                    const recipeJson = typeof subRows[0].recipe_json === 'string'
                        ? JSON.parse(subRows[0].recipe_json)
                        : subRows[0].recipe_json;

                    const { getRpaProviderVariables } = require('../routes/adminAgentsAndPayrollRoutes');
                    const { runRpaRecipe } = require('../rpaService');
                    const recipePlatform = (recipeJson && recipeJson.platform) || streamingName;
                    const rpaVariables = await getRpaProviderVariables(recipePlatform, { CUSTOMER_EMAIL: accountEmail });
                    console.log(`[RPA Auto] Ejecutando receta #${subRows[0].rpa_recipe_id} ("${subRows[0].recipe_name}") para ${accountEmail}`);

                    const rpaResult = await Promise.race([
                        runRpaRecipe(recipeJson, rpaVariables),
                        new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout ejecutando receta RPA (50s)')), 50000))
                    ]);

                    if (rpaResult && rpaResult.success && rpaResult.data) {
                        const rawValues = Object.values(rpaResult.data)
                            .filter(v => v !== null && v !== undefined)
                            .map(v => v.toString().trim())
                            .filter(Boolean);
                        const notRequestedMsg = rawValues.find(v => /no ha solicitado el c[oó]digo|[uú]ltimos 20 min/i.test(v));
                        if (notRequestedMsg) {
                            await safeReply(message, `🤖 Para obtener tu código de *${streamingName}* (${accountEmail}), primero solicita el código desde tu dispositivo y vuelve a escribirme en unos segundos.`, userId);
                            userStates.delete(userId);
                            return;
                        }
                        const codeCandidate = rawValues.find(v => !/⚠️|error|timeout|fall[oó]|no pediste/i.test(v) && /\b\d{4,8}\b/.test(v));
                        const extractedCode = codeCandidate ? codeCandidate.match(/\b\d{4,8}\b/)[0] : null;
                        if (extractedCode) {
                            const sent = await safeReply(message, `🤖 🔐 *Tu código de acceso para ${streamingName}:* 🚀\n\n🔢 Código: *${extractedCode}*\n\n_Úsalo pronto para iniciar sesión en tu dispositivo._`, userId);
                            if (sent !== false) {
                                userStates.delete(userId);
                                return;
                            }
                            console.warn(`[RPA Auto] Falló la entrega por WhatsApp del código para ${accountEmail}; escalando a asesores.`);
                        }
                    }
                    console.warn(`[RPA Auto] Receta #${subRows[0].rpa_recipe_id} no devolvió código válido para ${accountEmail}`);
                }
            } catch (rpaErr) {
                console.error('[RPA Auto Error]', rpaErr.message);
            }
        }

        // D. Es Netflix pero no tiene token (dar el verificador web)
        if (streamingName.includes('NETFLIX')) {
            await message.reply(`🤖 ¡Hola! Para generar tu código de hogar, ingresa a este enlace:\n\n👉 https://sheerit.co/verificar?tel=${realPhone}`);
            userStates.delete(userId);
            return;
        }

        // E. No tiene token (o falló extracción RPA) y no es Netflix (explicar amablemente y alertar al grupo admin)
        const fallbackManualMsg = rpaAttemptedAndFailed
            ? `🤖 ¡Hola! Intenté obtener automáticamente tu código de *${streamingName}* (${accountEmail}), pero ocurrió una demora o fallo temporal.\n\nHe notificado de inmediato a un asesor para que te envíe tu código manualmente en un momento. ¡Gracias por tu paciencia!`
            : `🤖 ¡Hola! Encontré tu cuenta de *${streamingName}* (${accountEmail}), pero aún no está vinculada a nuestro sistema de códigos automáticos 2FA.\n\nHe notificado a tu asesor para que te entregue tu código manualmente en un momento. Además, vincularemos tu cuenta para que en futuras ocasiones puedas obtener tus códigos en segundos de forma automática. ¡Gracias por tu paciencia!`;
        await safeReply(message, fallbackManualMsg, userId);

        // Silenciar bot para este cliente y poner en cola de espera humana
        userStates.set(userId, { state: 'waiting_human', waitingCount: 0, lastHumanInteraction: Date.now(), waiting_human_mode: 'bot' });
        if (!global.supportQueue) global.supportQueue = [];
        const qIdx = global.supportQueue.indexOf(userId);
        if (qIdx !== -1) global.supportQueue.splice(qIdx, 1);
        global.supportQueue.push(userId);

        const isWebOrigin = message && message.id && String(message.id._serialized || '').startsWith('web_request_');
        const originTag = isWebOrigin ? "\n🌐 _Origen: Solicitud desde la Web (sheerit.co/mis-servicios)_" : "\n💬 _Origen: WhatsApp_";

        // Anti-Spam: evitar alertar al grupo múltiples veces por el mismo usuario y cuenta en menos de 5 minutos
        if (!global.recentManualCodeAlerts) global.recentManualCodeAlerts = new Map();
        const alertKey = `${realPhone}_${accountEmail.toLowerCase()}`;
        const lastAlertTime = global.recentManualCodeAlerts.get(alertKey) || 0;
        const now = Date.now();

        if (now - lastAlertTime > 5 * 60 * 1000) {
            global.recentManualCodeAlerts.set(alertKey, now);
            try {
                const groupChat = await client.getChatById(GROUP_ID);
                if (groupChat) {
                    const { getClientDisplayInfo } = require('../billingService');
                    const clientInfo = await getClientDisplayInfo(userId, client, message, userStates ? userStates.get(userId) : null);
                    await groupChat.sendMessage(`🚨 *CÓDIGO MANUAL REQUERIDO* de ${clientInfo.userTag}\n📺 Plataforma: *${streamingName}*\n📧 Cuenta: *${accountEmail}*${originTag}\n\n_Por favor entrega el código manualmente y vincula su token de Gmail si aplica._`);
                }
            } catch (err) {
                console.error("Error notificando al grupo sobre código manual:", err.message);
            }
        } else {
            console.log(`[Manual Code Alert] 🛑 Ignorando alerta duplicada para ${alertKey} enviada hace menos de 5 min.`);
        }

        return {
            success: true,
            manualRequired: true,
            message: `Tu cuenta de ${streamingName} (${accountEmail}) requiere entrega manual. Ya notificamos a tu asesor para que te entregue el código por WhatsApp en breve.`
        };
    }
}

module.exports = {
    processAccountVerificationCode,
    safeReply: defaultSafeReply,
    recentlySentCodes,
    recentNotFoundNotices,
    totpFailureAlertCooldowns,
    RECENT_CODE_TTL_MS
};