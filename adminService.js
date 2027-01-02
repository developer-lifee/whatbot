const { fetchRawData, updateExcelData } = require('./apiService');
const { recordNewSale } = require('./salesRegistryService');
const GROUP_ID = process.env.GROUP_ID || '120363102144405222@g.us';
const processedGmailMatchIds = new Set();

function syncUserStateAcrossKeys(userStates, userId, targetJid, userState, nextState) {
    if (!userStates) return;
    const keys = new Set();
    if (userId) keys.add(userId);
    if (targetJid) keys.add(targetJid);
    if (userState && userState.chatJid) keys.add(userState.chatJid);
    if (userState && userState.realPhone) {
        const cleanPhone = String(userState.realPhone).trim();
        if (cleanPhone) {
            keys.add(cleanPhone);
            if (!cleanPhone.includes('@')) {
                keys.add(`${cleanPhone}@c.us`);
            }
        }
    }

    for (const key of keys) {
        if (nextState === null) {
            userStates.delete(key);
        } else {
            userStates.set(key, nextState);
        }
    }
}

function isCriticalBrowserError(err) {
    if (!err || !err.message) return false;
    const msg = err.message.toLowerCase();
    return msg.includes('detached frame') ||
        msg.includes('execution context was destroyed') ||
        msg.includes('navigation failed') ||
        msg.includes('connection closed') ||
        msg.includes('cannot read properties of undefined') ||
        msg.includes('getchats') ||
        msg.trim() === 'r' ||
        msg.includes('evaluate');
}

function formatRenewalConfirmationBody(items) {
    if (!Array.isArray(items) || items.length === 0) {
        return 'Tu suscripción ha sido renovada exitosamente.';
    }
    if (items.length === 1) {
        const plat = (items[0].name || '').toUpperCase() || 'tu servicio';
        const venc = items[0].vencimiento ? formatVencimientoDate(items[0].vencimiento) : '';
        const vencLine = venc ? `\n📅 *Nueva fecha de vencimiento:* ${venc}` : '';
        return `Tu suscripción de *${plat}* ha sido renovada exitosamente.${vencLine}`;
    }
    const lines = items.map(item => {
        const plat = (item.name || '').toUpperCase() || 'SERVICIO';
        const venc = item.vencimiento ? formatVencimientoDate(item.vencimiento) : '';
        return venc ? `• *${plat}*: vence el *${venc}*` : `• *${plat}*`;
    });
    return `Tus suscripciones han sido renovadas exitosamente:\n${lines.join('\n')}`;
}

function formatVencimientoDate(vencimiento) {
    if (!vencimiento) return "";
    try {
        const { getJsDateFromExcel } = require('./apiService');
        const jsDate = getJsDateFromExcel(vencimiento);
        if (jsDate && !isNaN(jsDate.getTime())) {
            const day = jsDate.getDate();
            const monthMatch = jsDate.toLocaleDateString('es-ES', { month: 'long' });
            const month = monthMatch.charAt(0).toUpperCase() + monthMatch.slice(1);
            return `${day} de ${month}`;
        }
    } catch (e) {
        console.error("Error formatting date:", e);
    }
    return vencimiento;
}

/**
 * Función central para procesar chats con mensajes sin leer.
 * Puede ser llamada por un comando o por un proceso automático.
 */
async function processPendingChats(client, userStates, processIncomingMessage, isStartup = false) {
    let count = 0;
    try {
        if (!client || !client.info) {
            console.log('[BATCH] Escaneo omitido: El cliente de WhatsApp no está listo.');
            return count;
        }
        let chats = null;
        let attempts = 0;
        const maxAttempts = 2;

        while (attempts < maxAttempts) {
            try {
                if (client.pupPage) {
                    const isReady = await client.pupPage.evaluate(() => {
                        return typeof window.Store !== 'undefined' && typeof window.WWebJS !== 'undefined';
                    }).catch(() => false);

                    if (!isReady) {
                        console.warn('[BATCH] ⚠️ Inyección WWebJS ausente en la página de WhatsApp Web. Esperando calentamiento...');
                        await new Promise(r => setTimeout(r, 3000));
                    }
                }
                chats = await client.getChats();
                if (chats && Array.isArray(chats)) {
                    const withErrors = chats.filter(c => c.serializationError);
                    if (withErrors.length > 0) {
                        console.warn(`[BATCH] ⚠️ ${withErrors.length} chats fallaron al serializarse por completo (se usará fallback básico):`);
                        withErrors.forEach(c => {
                            console.warn(`  - ID: ${c.id?._serialized} | Nombre: ${c.name || 'Sin Nombre'} | Error: ${c.serializationError}`);
                        });
                    }
                }
                break;
            } catch (evalErr) {
                attempts++;
                console.warn(`[BATCH] ⚠️ Fallo en intento ${attempts} de obtener chats: ${evalErr.message}`);
                if (attempts >= maxAttempts) {
                    throw evalErr;
                }
                await new Promise(r => setTimeout(r, 4000));
            }
        }
        console.log(`[BATCH] Escaneo iniciado. Total chats recuperados: ${chats ? chats.length : 0}`);

        const pendingChats = chats.filter(chat => {
            if (!chat || !chat.id || !chat.id._serialized) return false;

            const chatId = chat.id._serialized;
            if (chat.isGroup || chatId.includes('@broadcast')) return false;

            // Chats @lid: incluirlos si tienen mensajes no leídos (se resolverá realPhone al procesar)
            // Ya NO los excluimos en el BATCH: ahora safeSend puede manejarlos con fallback @c.us

            // Criterio estricto: Solo mensajes no leídos (> 0)
            if (!chat.unreadCount || chat.unreadCount <= 0) return false;

            // Permitir que chats en waiting_human con mensajes no leídos pasen a evaluación de bypass de códigos
            return true;
        });

        console.log(`[BATCH] Chats pendientes no leídos detectados: ${pendingChats.length}`);

        for (const chat of pendingChats) {
            try {
                const { safeFetchMessages } = require('./salesService');
                const unreadCount = chat.unreadCount || 0;
                const fetchLimit = Math.max(unreadCount, 10);
                const messages = await safeFetchMessages(chat, fetchLimit);

                if (messages.length > 0) {
                    const chatId = chat.id._serialized;
                    const currentState = userStates.get(chatId);
                    const currentStateStr = typeof currentState === 'object' ? currentState.state : currentState;
                    const isSilenced = currentStateStr === 'waiting_human';

                    // Verificar si el ÚLTIMO mensaje fue enviado por nosotros (asesor humano). Si es así, ya fue atendido.
                    const lastMsg = messages[messages.length - 1];
                    if (lastMsg && (lastMsg.fromMe || (lastMsg.id && lastMsg.id.fromMe))) {
                        console.log(`[BATCH] ⏩ Omitiendo ${chatId}: el último mensaje fue enviado por el asesor humano. Marcando como leído.`);
                        await chat.sendSeen().catch(() => {});
                        continue;
                    }

                    // Recopilar todos los mensajes consecutivos del cliente posteriores al último mensaje saliente (fromMe)
                    let lastFromMeIdx = -1;
                    for (let i = messages.length - 1; i >= 0; i--) {
                        const m = messages[i];
                        if (m && (m.fromMe || (m.id && m.id.fromMe))) {
                            lastFromMeIdx = i;
                            break;
                        }
                    }
                    const filteredMessages = messages.slice(lastFromMeIdx + 1).filter(Boolean);

                    if (isSilenced) {
                        const wantsCodeKeywords = [
                            'código', 'codigo', 'actualizar hogar', 'mi codigo', 'mi código',
                            'enviar código', 'enviar codigo', 'el código', 'el codigo',
                            'pide codigo', 'pide código', 'authenticator', 'token', 'verificacion', 'verificación',
                            'claude', 'claucode', 'claudecode', 'magic link', 'enlace temporal', 'enlace de hogar', 'hogar'
                        ];
                        const combinedText = filteredMessages.map(m => (m.body || '').trim().toLowerCase()).join(' ');
                        const isNegatedCodeMsg = /\b(no\s+(envi[eé]|ped[ií]|solicit[eé]|quiero|necesito|mande|mand[eé]|estoy\s+pidiendo|me\s+pide)\s+(el\s+|un\s+|ning[uú]n\s+)?c[oó]digo|c[oó]digo\s+de\s+error|error[\s-]*code|error\s+\d+)\b/i.test(combinedText);
                        const isCodeRequestInWaiting = !isNegatedCodeMsg && ((wantsCodeKeywords.some(kw => combinedText.includes(kw)) && !combinedText.includes('qr') && !combinedText.includes('barras') && !combinedText.includes('pago')) || combinedText.trim() === '?');

                        if (!isCodeRequestInWaiting) {
                            console.log(`[BATCH] ⏩ Omitiendo ${chatId}: chat silenciado en waiting_human.`);
                            continue;
                        }
                        console.log(`[BATCH] 🔑 Solicitud de código detectada en chat silenciado ${chatId}. Permitiendo procesamiento automático.`);
                    }

                    if (filteredMessages.length > 0) {
                        console.log(`[BATCH] 🚀 Procesando ${filteredMessages.length} mensaje(s) del cliente para ${chatId}`);
                        await processIncomingMessage(filteredMessages);
                        await chat.sendSeen().catch(() => {});
                        count++;
                    } else {
                        console.log(`[BATCH] ⏩ Omitiendo ${chatId}: no se encontraron mensajes no leídos del cliente.`);
                    }
                }
            } catch (err) {

                if (isCriticalBrowserError(err)) throw err; // Re-lanzar para que index.js reinicie
                const chatId = (chat && chat.id && chat.id._serialized) ? chat.id._serialized : 'ID DESCONOCIDO';
                if (!err.message.includes('waitForChatLoading')) {
                    console.error(`Error procesando chat ${chatId} en batch:`, err.message);
                }
            }
            // Delay dinámico aleatorio. Si es arranque inicial, usamos un delay mayor (12-22 segundos)
            const minDelay = isStartup ? 12000 : 4000;
            const extraRange = isStartup ? 10000 : 4000;
            const humanDelay = Math.floor(Math.random() * extraRange) + minDelay;
            console.log(`[BATCH] Esperando delay de seguridad anti-spam de ${(humanDelay/1000).toFixed(1)} segundos...`);
            await new Promise(r => setTimeout(r, humanDelay));
        }
    } catch (err) {
        if (isCriticalBrowserError(err)) {
            console.error('❌ CRITICAL BROWSER FAILURE IN BATCH SCAN:', err.message);
            throw err; // El caller en index.js debe forzar process.exit()
        }
        console.error('Error en processPendingChats:', err);
    }
    return count;
}

/**
 * Busca todos los chats individuales con mensajes sin leer o en estado waiting_human y los procesa.
 */
async function handleBatchUnanswered(adminMessage, client, userStates, processIncomingMessage) {
    await adminMessage.reply('⏳ Escaneando todos tus chats en busca de mensajes no leídos o casos pendientes...');
    const count = await processPendingChats(client, userStates, processIncomingMessage);

    if (count === 0) {
        await adminMessage.reply('🤖 No encontré ningún chat sin leer ni clientes marcados en "espera de asesor" que requirieran acción inmediata.');
    } else {
        await adminMessage.reply(`✅ *Proceso Finalizado*\nSe atendieron exitosamente ${count} chats que estaban pendientes.`);
    }
}

/**
 * Muestra el menú corto de comandos administrativos.
 */
async function showAdminFunctions(message) {
    const funciones = `🤖 *CENTRO DE MANDO (Dashboard Conversacional)*

1. *Simulación:* \`@bot simula cliente\` (Prueba flujos)
2. *Búsqueda:* \`@bot busca a [nombre]\` (Fuzzy: Nombre/WA/Email)
3. *Ventas:* \`@bot haz una venta de [netflix] a [nombre]\`
4. *Pausar:* \`@bot duermete / despiertate\`
5. *Liberar:* \`@bot libera a [nombre]\` o \`liberar [tel]\`
6. *Pagar:* \`confirmar [tel]\` o \`si me llego [tel]\`
7. *Cobros:* \`@bot cobros automáticos\`
8. *Salud / Conexión:* \`@bot estado\` o \`@bot renovar-onedrive\`

✨ *Tip:* Puedes preguntarme cosas como:
- "¿Qué acabaste de hacer?"
- "¿A quién le toca pagar mañana?"
- "Cambia el correo de Juan por pedro@mail.com"

Escribe *@bot ayuda* para el manual detallado.`;
    await message.reply(funciones);
}


/**
 * Muestra el manual detallado de funciones inteligentes.
 */
async function showDetailedHelp(message) {
    const manual = `📖 *MANUAL DE INTELIGENCIA ADMINISTRATIVA*

*1. MODO SIMULACIÓN* 🎭
- Di \`@bot simula que soy un cliente\`. El bot te tratará como usuario nuevo durante 5 mensajes. Ideal para probar menús y precios sin salir de tu chat.

*2. BÚSQUEDA Y EDICIÓN INTELIGENTE* 📝
- *Búsqueda:* Busca por nombre real o por nombre de WhatsApp.
- *Edición:* "Ponle de correo x@y.com a Maria", "Cambia la clave de netflix de Pedro".
- *Transparencia:* Si algo cambia, puedes preguntar "¿Qué hiciste?" para ver el detalle de filas y columnas.

*3. VENTAS AUTOMATIZADAS* 🚀
- "Registra una venta de Disney a Carlos". El bot buscará cupos libres en el Excel y los asignará solo.

*4. BROADCASTING (ENVÍO MASIVO)* 📡
- "Avisa a todos los de Disney que les toca cambiar de cuenta".
- "Manda credenciales a los de Netflix".

*5. CONTROL DE FLUJO* ⏳
- \`atiende a [tel]\`: Silencia al bot para ese cliente.
- \`@bot atiende pendientes\`: Escanea y procesa todos los chats sin leer.

_Versión 2.5 - Abril 2026_`;
    await message.reply(manual);
}

/**
 * Maneja comandos de envío/búsqueda de credenciales directas desde el grupo o chats de admin (ej: @bot envia credenciales de HBO para estebanavila182@gmail.com)
 */
async function handleSendCredentialsCommand(message, command, client, getAccountsByPhone, userStates) {
    const cleanCmd = (command || message.body || '').toLowerCase().replace('@bot', '').trim();
    
    // Extraer correo si existe en el comando (ej: estebanavila182@gmail.com)
    const emailMatch = cleanCmd.match(/[\w.-]+@[\w.-]+\.\w+/);
    const targetEmail = emailMatch ? emailMatch[0].toLowerCase() : null;

    // Extraer teléfono si existe (ej: 573181742462 o 3181742462)
    const phoneMatch = cleanCmd.match(/57\s*3\d{2}\s*\d{7}|3\d{9}/);
    const targetPhone = phoneMatch ? phoneMatch[0].replace(/\s+/g, '') : null;

    // Extraer plataforma solicitada
    const knownPlatforms = [
        { key: 'crunchyroll', aliases: ['crunchyroll', 'crunchy roll', 'crunchy'] },
        { key: 'apple one', aliases: ['apple one', 'appleone'] },
        { key: 'apple tv', aliases: ['apple tv', 'appletv'] },
        { key: 'apple', aliases: ['apple'] },
        { key: 'hbo', aliases: ['hbo', 'max', 'hbo max', 'hbo platino'] },
        { key: 'netflix', aliases: ['netflix', 'netflis', 'netfli'] },
        { key: 'disney', aliases: ['disney', 'disney+', 'disney plus'] },
        { key: 'amazon', aliases: ['amazon', 'prime', 'prime video'] },
        { key: 'spotify', aliases: ['spotify', 'spoty'] },
        { key: 'paramount', aliases: ['paramount', 'paramount+'] },
        { key: 'youtube', aliases: ['youtube', 'yt'] },
        { key: 'canva', aliases: ['canva'] },
        { key: 'plex', aliases: ['plex'] },
        { key: 'iptv', aliases: ['iptv'] },
        { key: 'magis', aliases: ['magis', 'magis tv'] },
        { key: 'vix', aliases: ['vix'] },
        { key: 'claude', aliases: ['claude'] },
        { key: 'gpt', aliases: ['chatgpt', 'gpt', 'chat gpt', 'openai'] },
        { key: 'gemini', aliases: ['gemini'] },
        { key: 'platzi', aliases: ['platzi'] }
    ];
    let requestedPlatform = null;
    for (const kp of knownPlatforms) {
        if (kp.aliases.some(alias => cleanCmd.includes(alias))) {
            requestedPlatform = kp.key;
            break;
        }
    }

    const cleanPlat = (str) => (str || '').toString().toLowerCase().replace(/[^a-z0-9]/g, '');
    const reqPlatNorm = cleanPlat(requestedPlatform);

    const isPlatMatch = (accPlat) => {
        if (!reqPlatNorm) return true;
        const aNorm = cleanPlat(accPlat);
        if (!aNorm) return false;
        if (reqPlatNorm.includes('hbo') || reqPlatNorm.includes('max')) {
            return (aNorm.includes('hbo') || aNorm.includes('max')) && !aNorm.includes('claude');
        }
        if (reqPlatNorm.includes('crunchy')) {
            return aNorm.includes('crunchy');
        }
        if (reqPlatNorm === 'appleone') {
            return aNorm.includes('appleone') || (aNorm.includes('apple') && aNorm.includes('one'));
        }
        if (reqPlatNorm === 'appletv') {
            return aNorm.includes('appletv') || (aNorm.includes('apple') && aNorm.includes('tv'));
        }
        if (reqPlatNorm === 'apple') {
            return aNorm.includes('apple');
        }
        if (reqPlatNorm.includes('amazon') || reqPlatNorm.includes('prime')) {
            return aNorm.includes('amazon') || aNorm.includes('prime');
        }
        return aNorm.includes(reqPlatNorm) || reqPlatNorm.includes(aNorm);
    };

    const { fetchCustomersData } = require('./apiService');
    const allAccounts = await fetchCustomersData(true).catch(() => []);

    let matchingAccount = null;

    if (targetEmail) {
        matchingAccount = allAccounts.find(acc => {
            const accMail = String(acc.correo || acc.email || '').trim().toLowerCase();
            const accPlat = String(acc.Streaming || acc.Plataforma || '');
            return accMail === targetEmail && isPlatMatch(accPlat);
        });
        if (!matchingAccount && !requestedPlatform) {
            matchingAccount = allAccounts.find(acc => String(acc.correo || acc.email || '').trim().toLowerCase() === targetEmail);
        }
    } else if (targetPhone) {
        const cleanP = targetPhone.length === 10 ? '57' + targetPhone : targetPhone;
        const userAccs = await getAccountsByPhone(cleanP, null, true).catch(() => []);
        if (userAccs && userAccs.length > 0) {
            matchingAccount = userAccs.find(acc => {
                const accPlat = String(acc.Streaming || acc.Plataforma || '');
                return isPlatMatch(accPlat);
            }) || (!requestedPlatform ? userAccs[0] : null);
        }
    }

    if (matchingAccount) {
        const platName = (matchingAccount.Streaming || requestedPlatform || 'Servicio').toUpperCase();
        const mail = matchingAccount.correo || matchingAccount.email || 'N/A';
        const pass = matchingAccount.contraseña || matchingAccount.password || 'N/A';
        const profile = matchingAccount['pin perfil'] || matchingAccount.perfil || '';
        const rawP = (matchingAccount.numero || matchingAccount.Numero || matchingAccount.telefono || matchingAccount.whatsapp || '').toString().replace(/\D/g, '');
        const validP = (rawP.length >= 10 && rawP.length <= 15) ? (rawP.length === 10 ? '57' + rawP : rawP) : null;
        const custName = (matchingAccount.Nombre || matchingAccount.nombre || matchingAccount.whatsapp || '').toString().trim();

        let replyMsg = `🤖 🔑 *CREDENCIALES ENCONTRADAS (${platName})*\n\n` +
            `📧 *Correo:* \`${mail}\`\n` +
            `🔒 *Clave:* \`${pass}\``;
        if (profile) replyMsg += `\n👤 *Perfil/PIN:* ${profile}`;
        if (validP) replyMsg += `\n📱 *Cliente:* +${validP}${custName && custName !== validP ? ` (${custName})` : ''}`;
        else if (custName) replyMsg += `\n👤 *Cliente:* ${custName}`;

        await message.reply(replyMsg);

        // Si el asesor especificó explícitamente un teléfono de destino, enviarle las credenciales por chat privado
        if (targetPhone && validP) {
            const clientJid = validP + '@c.us';
            const clientCredsMsg = `🤖 *Tus credenciales de ${platName}:*\n\n📧 Correo: ${mail}\n🔒 Clave: ${pass}${profile ? `\n👤 Perfil/PIN: ${profile}` : ''}`;
            await client.sendMessage(clientJid, clientCredsMsg).catch(err => console.error("[Admin Cmd] Error enviando a cliente:", err.message));
        }
    } else {
        await message.reply(`🤖 ❌ No encontré credenciales activas para *${targetEmail || targetPhone || 'el criterio indicado'}* ${requestedPlatform ? `en la plataforma *${requestedPlatform.toUpperCase()}*` : ''}. Por favor verifica el correo o número.`);
    }
}

/**
 * Maneja el envío de credenciales masivo desde el grupo de administración.
 */
async function handleSendBulkCredentials(message, command, client, getAccountsByPhone, userStates, isReply = false) {
    const knownPlatforms = ['disney', 'netflix', 'amazon', 'spotify', 'max', 'paramount', 'crunchyroll', 'vix', 'youtube', 'canva', 'apple', 'plex', 'iptv', 'magis'];
    let requestedPlatform = null;
    for (const plat of knownPlatforms) {
        if (command.includes(plat)) { requestedPlatform = plat; break; }
    }

    let listText = command;
    if (!isReply && message.body.split('\n').length > 1) {
        listText = message.body.split('\n').slice(1).join('\n');
    }
    const regex = /57\s*3\d{2}\s*\d{7}|57\s*3\d{9}/g;
    const phones = listText.match(regex);

    if (!requestedPlatform) {
        await message.reply('❌ No identifiqué la plataforma (netflix, disney, etc.)');
        return;
    }

    if (!phones || phones.length === 0) {
        if (!isReply) {
            userStates.set(GROUP_ID, { state: 'awaiting_target_for_credentials', platform: requestedPlatform });
            await message.reply(`🔍 No detecté números de teléfono en el mensaje.\n\n*Responde a este mensaje con los números o nombres de los clientes a los que quieres enviar las credenciales de ${requestedPlatform.toUpperCase()}.*`);
        } else {
            await message.reply('❌ No detecté números válidos para enviar.');
        }
        return;
    }

    await message.reply(`📡 Iniciando envío masivo de credenciales de *${requestedPlatform.toUpperCase()}* a ${phones.length} números...`);

    let success = 0;
    for (const phone of phones) {
        try {
            const cleanPhone = phone.replace(/\s+/g, '');
            const { isStreamingMatch } = require('./billingService');
            const targetAccount = accounts.find(a => isStreamingMatch(a.Streaming, requestedPlatform));

            if (targetAccount) {
                const creds = `🔐 *CREDENCIALES ${requestedPlatform.toUpperCase()}*\n\n📧 Correo: ${targetAccount.correo}\n🔒 Clave: ${targetAccount.contraseña}${targetAccount['pin perfil'] ? `\n🔢 PIN: ${targetAccount['pin perfil']}` : ''}`;
                await client.sendMessage(cleanPhone + '@c.us', creds);
                success++;
            }
        } catch (e) {
            console.error(`Error enviando a ${phone}:`, e.message);
        }
        await new Promise(r => setTimeout(r, 2000));
    }
    await message.reply(`✅ Envío finalizado. Se entregaron ${success} de ${phones.length} credenciales.`);
}

function getDynamicSupportExpectationMessage() {
    const { getSupportScheduleConfig } = require('./supportScheduleService');
    const config = getSupportScheduleConfig();
    const dateStr = new Date().toLocaleString("en-US", { timeZone: "America/Bogota" });
    const now = new Date(dateStr);
    const day = now.getDay(); // 0 is Sunday, 6 is Saturday
    const hours = now.getHours();
    const mins = now.getMinutes();
    const timeValue = hours + mins / 60;

    const isWeekend = (day === 0 || day === 6);
    const startStr = isWeekend ? (config.weekend_start || "09:00") : (config.weekday_start || "09:00");
    const endStr = isWeekend ? (config.weekend_end || "21:00") : (config.weekday_end || "22:00");

    const [startHour, startMin] = startStr.split(':').map(Number);
    const [endHour, endMin] = endStr.split(':').map(Number);
    const startVal = startHour + (startMin || 0) / 60;
    const endVal = endHour + (endMin || 0) / 60;

    const format12 = (h, m) => {
        const ampm = h >= 12 ? 'PM' : 'AM';
        const h12 = h % 12 || 12;
        return (m === 0 || !m) ? `${h12}:00 ${ampm}` : `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
    };

    let isWorking = false;
    let nextShift = "en el próximo turno de soporte";

    if (timeValue >= startVal && timeValue < endVal) {
        isWorking = true;
    } else {
        if (timeValue < startVal) {
            nextShift = `hoy a partir de las ${format12(startHour, startMin)}`;
        } else {
            const nextDay = (day + 1) % 7;
            const nextIsWeekend = (nextDay === 0 || nextDay === 6);
            const nextStartStr = nextIsWeekend ? (config.weekend_start || "09:00") : (config.weekday_start || "09:00");
            const [nxtH, nxtM] = nextStartStr.split(':').map(Number);
            nextShift = `mañana a partir de las ${format12(nxtH, nxtM)}`;
        }
    }

    if (isWorking) {
        return "Un asesor está activo en este momento y te atenderá por este chat en unos minutos. ¡Gracias por tu paciencia! 😊";
    } else {
        const [wdSH, wdSM] = (config.weekday_start || "09:00").split(':').map(Number);
        const [wdEH, wdEM] = (config.weekday_end || "22:00").split(':').map(Number);
        const [weSH, weSM] = (config.weekend_start || "09:00").split(':').map(Number);
        const [weEH, weEM] = (config.weekend_end || "21:00").split(':').map(Number);
        const scheduleSummary = `Lunes a Viernes de ${format12(wdSH, wdSM)} a ${format12(wdEH, wdEM)}, y Sábados y Domingos de ${format12(weSH, weSM)} a ${format12(weEH, weEM)}`;
        return `Ten en cuenta que nuestro horario de soporte es de ${scheduleSummary}. Un asesor te atenderá ${nextShift}. ¡Muchas gracias por tu comprensión! 😊`;
    }
}

/**
 * Valida un pago comparándolo con Gmail y registrando la venta.
 */
async function executePaymentValidation(userId, userState, client, userStates, adminMessage = null, preMatchedId = null) {
    const { findMatchingPayment } = require('./gmailService');
    const { recordNewSale } = require('./salesRegistryService');

    const amount = userState.total || 0;
    if (amount <= 0) return { success: false, message: "Monto no válido" };

    const targetJid = userState.chatJid || userId;
    const candidateMatchId = preMatchedId || userState.gmailMatchId || null;
    if (candidateMatchId && processedGmailMatchIds.has(String(candidateMatchId))) {
        console.warn(`[Payment Auto-Validate] ⛔ Pago Gmail ${candidateMatchId} ya fue procesado anteriormente para evitar doble entrega (${userId}).`);
        syncUserStateAcrossKeys(userStates, userId, targetJid, userState, {
            state: 'main_menu',
            nombre: userState.nombre,
            chatJid: targetJid,
            lastPaymentValidated: Date.now()
        });
        return { success: false, duplicate: true, message: "Este pago de Gmail ya fue validado anteriormente" };
    }

    let matchId = preMatchedId;
    if (!matchId && !userState.autoValidatedByKey) {
        const match = await findMatchingPayment(amount, 60);
        if (!match) return { success: false, message: "No se encontró el pago en Gmail" };
        matchId = match.id;
    }

    if (matchId) {
        if (processedGmailMatchIds.has(String(matchId))) {
            console.warn(`[Payment Auto-Validate] ⛔ Pago Gmail ${matchId} ya fue procesado anteriormente para evitar doble entrega (${userId}).`);
            syncUserStateAcrossKeys(userStates, userId, targetJid, userState, {
                state: 'main_menu',
                nombre: userState.nombre,
                chatJid: targetJid,
                lastPaymentValidated: Date.now()
            });
            return { success: false, duplicate: true, message: "Este pago de Gmail ya fue validado anteriormente" };
        }
        processedGmailMatchIds.add(String(matchId));
    }

    const paymentLabel = matchId
        ? `Gmail Match (${matchId})`
        : (userState.paymentMethod || 'Auto-OCR Llave');
    let enrichedState = { ...userState, gmailMatchId: userState.gmailMatchId || matchId || null };
    let results;
    console.log(`[Payment Auto-Validate] ▶️ Iniciando recordNewSale para ${userId} (monto: $${amount}, método: ${paymentLabel})...`);
    try {
        results = await recordNewSale(userId, enrichedState, paymentLabel);
        console.log(`[Payment Auto-Validate] ✅ recordNewSale finalizado para ${userId} (${Array.isArray(results) ? results.length : 0} ítem(s)).`);
    } catch (saleErr) {
        console.error(`[Payment Auto-Validate] ❌ Error en recordNewSale para ${userId}:`, saleErr.message);
        if (matchId) processedGmailMatchIds.delete(String(matchId));
        throw saleErr;
    }

    // Respaldo de renovación: solo ejecutar si NO está marcado como venta nueva y hay coincidencia real de plataforma y monto
    if ((!Array.isArray(results) || results.length === 0) && amount > 0 && userState.isRenewal !== false) {
        try {
            const { getAccountsByPhone } = require('./apiService');
            const activeAccounts = await getAccountsByPhone(enrichedState.realPhone || userId);
            if (Array.isArray(activeAccounts) && activeAccounts.length > 0) {
                const hintText = `${enrichedState.platform || ''} ${enrichedState.ocrExtractedDetails || ''}`.toLowerCase();
                let matchedAccounts = activeAccounts.filter(acc => {
                    const stName = (acc.Streaming || '').toLowerCase().trim();
                    if (!stName) return false;
                    const baseWord = stName.split(/[\s+(]/)[0].replace(/[^a-z0-9]/g, '');
                    return baseWord.length >= 3 && hintText.includes(baseWord);
                });
                // Nunca asumir renovación de cuenta única si existe una plataforma solicitada distinta o no hay intención explícita de renovación
                if (matchedAccounts.length === 0 && activeAccounts.length === 1 && userState.isRenewal === true && !enrichedState.platform) {
                    matchedAccounts = activeAccounts;
                }
                if (matchedAccounts.length > 0) {
                    let priceCoherent = true;
                    try {
                        const { getPlatformPriceFromExcel } = require('./billingService');
                        const unitSum = matchedAccounts.reduce((acc, item) => acc + Number(getPlatformPriceFromExcel(item.Streaming || '') || 0), 0);
                        const expectedRenew = unitSum * (Number(enrichedState.durationMonths) > 0 ? Number(enrichedState.durationMonths) : 1);
                        if (expectedRenew > 0 && Math.abs(amount - expectedRenew) > 2000 && (unitSum <= 0 || amount % unitSum > 2000)) {
                            priceCoherent = false;
                            console.warn(`[Payment Auto-Validate] ⚠️ Monto ${amount} no coincide con renovación de ${matchedAccounts.map(a => a.Streaming).join(', ')} (esperado ~${expectedRenew}). Escalando a revisión manual.`);
                        }
                    } catch (_) { }
                    if (priceCoherent) {
                        console.log(`[Payment Auto-Validate] 🔄 Results vacío; recuperando renovación desde Excel para ${userId}: ${matchedAccounts.map(a => a.Streaming).join(', ')}`);
                        userState.isRenewal = true;
                        enrichedState = { ...enrichedState, isRenewal: true, items: matchedAccounts };
                        results = await recordNewSale(userId, enrichedState, paymentLabel);
                    }
                }
            }
        } catch (renFallbackErr) {
            console.warn('[Payment Auto-Validate] Error en respaldo de renovación desde Excel:', renFallbackErr.message);
        }
    }

    // Respaldo: si ningún ítem quedó registrado en Excel automáticamente (ej. activación manual / sin stock),
    // registrar igual el pago validado en validated_payments_log para que aparezca en Contabilidad y BD.
    const anySuccess = Array.isArray(results) && results.some(r => r && r.status === 'success');
    if (!anySuccess && amount > 0) {
        try {
            const { logValidatedPayment } = require('./paymentLogService');
            const platSummary = (results && results.length > 0)
                ? results.map(r => r.name).filter(Boolean).join(', ')
                : (userState.platform || 'SERVICIO (ACTIVACIÓN MANUAL)');
            const effectivePaymentType = (userState.isRenewal && !userState.fromOcrReconstruction) ? 'renewal' : 'new_sale';
            await logValidatedPayment({
                phone: userState.realPhone || userId,
                user_id: userId,
                client_name: userState.nombre || null,
                payment_type: effectivePaymentType,
                platform: platSummary,
                account_email: null,
                excel_row: null,
                amount: amount,
                duration_months: userState.durationMonths || 1,
                payment_method: paymentLabel,
                bank: userState.ocrBank || null,
                destination_key: userState.ocrDestinationKey || null,
                destination_name: userState.ocrDestinationName || null,
                transaction_reference: userState.ocrReference || null,
                receipt_date: userState.ocrReceiptDate || null,
                gmail_match_id: enrichedState.gmailMatchId,
                new_expiration: null,
                auto_validated_by_key: !!userState.autoValidatedByKey,
                details: userState.ocrExtractedDetails || 'Validado (pendiente activación manual / sin cupo automático)'
            });
        } catch (logErr) {
            console.warn('[Payment Auto-Validate] Error en respaldo de validated_payments_log:', logErr.message);
        }
    }

    try {
        const { checkPendingWebSaleForPhone } = require('./billingService');
        const pendingSale = await checkPendingWebSaleForPhone(userState.realPhone || userId, userState.nombre || '');
        if (pendingSale && pendingSale.order_id) {
            const { pool } = require('./database');
            const [existingApproved] = await pool.query('SELECT order_id FROM web_sales_approved WHERE order_id = ? LIMIT 1', [pendingSale.order_id]);
            if (existingApproved.length === 0) {
                await pool.query(
                    'INSERT INTO web_sales_approved (order_id, firstName, lastName, email, whatsapp, platformName, amount, numbersStr, createdAt, payment_link) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                    [
                        pendingSale.order_id,
                        pendingSale.firstName || '',
                        pendingSale.lastName || '',
                        pendingSale.email || '',
                        pendingSale.whatsapp || '',
                        pendingSale.platformName || '',
                        pendingSale.amount || amount || 0,
                        pendingSale.numbersStr || '',
                        pendingSale.createdAt ? new Date(pendingSale.createdAt) : null,
                        pendingSale.payment_link || null
                    ]
                );
            }
            await pool.query('DELETE FROM web_sales_pending WHERE order_id = ?', [pendingSale.order_id]);
            console.log(`[Payment Auto-Validate] 🌐 Orden web pendiente ${pendingSale.order_id} sincronizada a web_sales_approved.`);
        }
    } catch (webSyncErr) {
        console.warn('[Payment Auto-Validate] Error sincronizando web_sales_pending -> web_sales_approved:', webSyncErr.message);
    }

    let report = `✅ *PAGO VALIDADO AUTOMÁTICAMENTE*\n\n`;
    results.forEach(res => {
        report += `- *${res.name || 'Sin plataforma'}*: ${res.status === 'success' ? 'Asignada ✅' : 'Manual ⚠️'}\n`;
    });
    if (userState.isRenewal && !anySuccess) {
        report += `\n⚠️ *ATENCIÓN:* Excel NO fue actualizado automáticamente para esta renovación. Por favor actualiza la fecha en Excel manualmente.`;
    }
    console.log(`[Payment Auto-Validate] ✅ Registro local/cola completado para ${userId}`);

    if (adminMessage) {
        await adminMessage.reply(report);
    } else {
        try {
            const isRenewalSuccess = (res) => res.status === 'success' && (res.type === 'renewal' || res.isRenewal || userState.isRenewal);
            const renewalItems = results.filter(isRenewalSuccess);
            const newSaleItems = results.filter(res => !isRenewalSuccess(res));

            if (renewalItems.length > 0 && newSaleItems.length === 0) {
                const renewalSummary = formatRenewalConfirmationBody(renewalItems);
                let renewalMsg = `🤖 ¡Tu pago ha sido verificado con éxito! 🎉\n\n${renewalSummary}\n\nPuedes seguir disfrutando de tu servicio con tus mismas credenciales y perfil habitual. ¡Muchas gracias por tu fidelidad! 😊🎬`;
                if (userState.leftoverAmount && userState.leftoverAmount >= 2000) {
                    renewalMsg += `\n\n💰 *Nota:* Tienes un saldo a favor de *$${userState.leftoverAmount.toLocaleString('es-CO')}* COP. Un asesor lo revisará con calma. 😊`;
                }
                console.log(`[Payment Auto-Validate] 📤 Enviando confirmación de renovación inmediata a ${targetJid}...`);
                await client.sendMessage(targetJid, renewalMsg);
                console.log(`[Payment Auto-Validate] ✅ Confirmación de renovación enviada a ${targetJid}.`);
                const renewalResolvedAt = Date.now();
                syncUserStateAcrossKeys(userStates, userId, targetJid, userState, { state: 'resolved', resolvedAt: renewalResolvedAt, nombre: userState.nombre, chatJid: targetJid, lastPaymentValidated: renewalResolvedAt, lastPaymentWasRenewal: true });
                return { success: true };
            }

            let credentialsMsg = "🤖 ¡Tu pago ha sido verificado! Tus servicios han sido activados. 🎉\n\n";
            if (userState.leftoverAmount && userState.leftoverAmount >= 2000) {
                const totalPaid = userState.total || 0;
                const originalTotal = Math.max(0, totalPaid - userState.leftoverAmount);
                credentialsMsg += `💰 *Nota:* Tu transferencia fue por *$${totalPaid.toLocaleString('es-CO')}*, superando el total del pedido que era de *$${originalTotal.toLocaleString('es-CO')}*. Te quedó un *saldo a favor de *$${userState.leftoverAmount.toLocaleString('es-CO')}* COP*. Un asesor revisará esto más tarde. 😊\n\n`;
            }
            credentialsMsg += "Aquí tienes tus credenciales:\n\n";
            let hasAnyCredentials = false;
            const { getMaskedAccessData } = require('./aiService');
            results.forEach(res => {
                if (res.status === 'success' && res.correo) {
                    hasAnyCredentials = true;
                    // res contiene la fila/datos de la cuenta en Excel. getMaskedAccessData espera los mismos campos.
                    const masked = getMaskedAccessData(res);
                    
                    const labelPin = (res.name || "").toLowerCase().includes('spotify') ? "DIRECCIÓN/LINK" : "PIN";
                    const pinLine = res.pin ? `📌 ${labelPin}: \`${res.pin}\`\n` : "";
                    const urlLine = masked.accessUrl ? `🌐 Link/Servidor: ${masked.accessUrl}\n` : "";
                    const vencStr = formatVencimientoDate(res.vencimiento);
                    const vencLine = vencStr ? `📅 Vence: *${vencStr}*\n` : "";
                    const overdueLine = res.overdueAdjustment && res.overdueAdjustment.daysDeducted > 0
                        ? `⚖️ _Ajuste: se descontaron ${res.overdueAdjustment.daysDeducted} día(s) por saldo prorrateado pendiente ($${Number(res.overdueAdjustment.totalDebtAmount || 0).toLocaleString('es-CO')}) de días disfrutados anteriormente._\n`
                        : "";
                    
                    credentialsMsg += `📺 *${masked.streamingName}*\n📧 Usuario: \`${masked.correo}\`\n🔑 Contraseña: \`${masked.clave}\`\n${urlLine}${pinLine}${vencLine}${overdueLine}\n`;
                }
            });

            const manualItems = results.filter(res => res.status !== 'success');

            if (hasAnyCredentials) {
                const deliveredSuccess = results.filter(res => res.status === 'success' && res.correo);
                const hasClaudeWorkspace = deliveredSuccess.some(res => res.isClaudeWorkspace);
                const onlyClaudeWorkspace = deliveredSuccess.length > 0 && deliveredSuccess.every(res => res.isClaudeWorkspace);
                const customerName = userState.nombre ? userState.nombre.split(' ')[0] : "";
                const profileTip = customerName ? `\n💡 *Importante:* Por favor crea tu perfil usando exactamente el nombre *${customerName}* (como está registrado en nuestro sistema) para poder llevar el control de tu cuenta. 😊` : `\n💡 *Importante:* Por favor crea tu perfil usando tu nombre registrado en nuestro sistema para poder llevar el control de tu cuenta. 😊`;
                const claudeTip = `\n💡 *Tip:* Ingresa en https://sheerit.co/claude con tu usuario y contraseña. Incluye *$100.000 COP en créditos reales* ($23.81 USD/mes) con *Claude Sonnet 5.5* y *Claude Haiku 5.5* + saldo en tiempo real. Puedes cambiar tu contraseña desde el ícono 🔑.`;

                if (onlyClaudeWorkspace) {
                    credentialsMsg += claudeTip;
                } else {
                    credentialsMsg += profileTip;
                    if (hasClaudeWorkspace) credentialsMsg += claudeTip;
                }

                if (manualItems.length > 0) {
                    const manualPlats = manualItems.map(item => (item.name || '').toUpperCase()).filter(Boolean).join(', ') || 'tu servicio';
                    const expectation = getDynamicSupportExpectationMessage();
                    credentialsMsg += `\n\n⚠️ *Nota:* Tu servicio de *${manualPlats}* requiere activación manual o invitación familiar. ${expectation}`;
                    // Notificar al grupo de administración de la parte manual
                    try {
                        const groupChat = await client.getChatById(GROUP_ID);
                        if (groupChat) {
                            await groupChat.sendMessage(`🚨 *ACTIVACIÓN MANUAL PARCIAL REQUERIDA* (@${userId.replace('@c.us', '')})\n` +
                                `Servicios manuales: ${manualPlats}\n` +
                                `Por favor, envíale la invitación manualmente.`);
                        }
                    } catch (e) { }
                }

                console.log(`[Payment Auto-Validate] 📤 Enviando credenciales inmediatas a ${targetJid}...`);
                await client.sendMessage(targetJid, credentialsMsg);
                console.log(`[Payment Auto-Validate] ✅ Credenciales enviadas exitosamente a ${targetJid}.`);

                if (manualItems.length > 0) {
                    const newManualItems = manualItems.filter(item => item.type !== 'renewal');
                    const hasAppleOne = newManualItems.some(item => (item.name || "").toLowerCase().includes('apple one'));
                    if (hasAppleOne) {
                        const appleMsg = `🤖 ¡Tu pago de *Apple One* ha sido verificado con éxito! 🎉\n\n` +
                            `Para poder enviarte la invitación familiar, por favor envíame el *correo electrónico de tu Apple ID* (el que usas en tu iPhone/iPad/iCloud).\n\n` +
                            `*(Ejemplo: miusuario@icloud.com o miusuario@gmail.com)*`;
                        await client.sendMessage(targetJid, appleMsg);

                        const otherManuals = newManualItems.filter(item => !(item.name || "").toLowerCase().includes('apple one'));
                        if (otherManuals.length > 0) {
                            const otherPlats = otherManuals.map(item => (item.name || '').toUpperCase()).filter(Boolean).join(', ') || 'tu servicio';
                            const expectation = getDynamicSupportExpectationMessage();
                            await client.sendMessage(targetJid, `⚠️ *Nota:* Tus otros servicios (*${otherPlats}*) requieren activación manual por parte de un asesor. ${expectation}`);
                        }

                        syncUserStateAcrossKeys(userStates, userId, targetJid, userState, { state: 'awaiting_apple_one_details', chatJid: targetJid, lastPaymentValidated: Date.now() });
                    } else if (newManualItems.length > 0) {
                        syncUserStateAcrossKeys(userStates, userId, targetJid, userState, { state: 'waiting_human', waitingCount: 1, chatJid: targetJid, lastPaymentValidated: Date.now() });
                    }
                    await applyLabelToChat(userId, client, ['pago', 'revisión', 'manual']);
                    if (!hasAppleOne) {
                        syncUserStateAcrossKeys(userStates, userId, targetJid, userState, null);
                    }
                    return { success: true };
                }
            } else {
                if (userState.isRenewal && !userState.fromOcrReconstruction && renewalItems.length === 0) {
                    const expectation = getDynamicSupportExpectationMessage();
                    const manualRenewalMsg = `🤖 ¡Tu pago ha sido verificado con éxito! 🎉\n\n` +
                        `Un asesor completará la actualización de tu renovación manualmente en breve. ${expectation}`;
                    await client.sendMessage(targetJid, manualRenewalMsg);
                    try {
                        const groupChat = await client.getChatById(GROUP_ID);
                        if (groupChat) {
                            await groupChat.sendMessage(`⚠️ *RENOVACIÓN MANUAL REQUERIDA (EXCEL NO ACTUALIZADO)* (@${userId.replace('@c.us', '').replace('@lid', '')})\n` +
                                `Monto: $${amount}\n` +
                                `No se pudo actualizar automáticamente la fila en Excel. Por favor, renueva la fecha manualmente.`);
                        }
                    } catch (e) { }
                    syncUserStateAcrossKeys(userStates, userId, targetJid, userState, { state: 'waiting_human', waitingCount: 1, chatJid: targetJid, lastPaymentValidated: Date.now() });
                    await applyLabelToChat(userId, client, ['pago', 'revisión', 'manual']);
                    return { success: true };
                }

                const newManualItems = manualItems.filter(item => item.type !== 'renewal');
                const successfulRenewals = results.filter(item => item.status === 'success' && item.type === 'renewal');

                if (newManualItems.length > 0) {
                    const hasAppleOne = newManualItems.some(item => (item.name || "").toLowerCase().includes('apple one'));
                    if (hasAppleOne) {
                        const appleMsg = `🤖 ¡Tu pago de *Apple One* ha sido verificado con éxito! 🎉\n\n` +
                            `Para poder enviarte la invitación familiar, por favor envíame el *correo electrónico de tu Apple ID* (el que usas en tu iPhone/iPad/iCloud).\n\n` +
                            `*(Ejemplo: miusuario@icloud.com o miusuario@gmail.com)*`;
                        await client.sendMessage(targetJid, appleMsg);

                        const formatCleanPlatformTitle = (rawName) => {
                            if (!rawName) return "tu servicio";
                            let str = rawName.toString().replace(/^COMBO\s*\([^)]*\)\s*:\s*/i, '').trim();
                            if (str.toUpperCase().includes('CLAUDE')) {
                                const { normalizeStreamingName } = require('./availabilityService');
                                const normClaude = normalizeStreamingName(str);
                                if (normClaude === 'claude_max_x5') return 'Claude Max x5';
                                if (normClaude === 'claude_max') return 'Claude Max';
                                if (normClaude === 'claude_pro_x2') return 'Claude Pro x2';
                                return 'Claude Pro';
                            }
                            if (str.includes(' - ')) {
                                const parts = str.split(' - ');
                                const platform = parts[0].trim();
                                const plan = parts[1] ? parts[1].trim() : "";
                                if (plan.toLowerCase().includes('correo') || plan.toLowerCase().includes('familiar') || plan.toLowerCase().includes('invitaci')) {
                                    return `${platform} (${plan})`;
                                }
                                return platform;
                            }
                            return str;
                        };

                        const otherManuals = newManualItems.filter(item => !(item.name || "").toLowerCase().includes('apple one'));
                        if (otherManuals.length > 0) {
                            const otherPlats = otherManuals.map(item => formatCleanPlatformTitle(item.name)).filter(Boolean).join(', ') || 'tu servicio';
                            const expectation = getDynamicSupportExpectationMessage();
                            await client.sendMessage(targetJid, `⚠️ *Nota:* Tus otros servicios (*${otherPlats}*) requieren de una activación personalizada. ${expectation}`);
                        }

                        syncUserStateAcrossKeys(userStates, userId, targetJid, userState, { state: 'awaiting_apple_one_details', chatJid: targetJid, lastPaymentValidated: Date.now() });
                    } else {
                        let manualMsg = `🤖 ¡Tu pago ha sido verificado con éxito! 🎉\n\n`;
                        const formatCleanPlatformTitle = (rawName) => {
                            if (!rawName) return "tu servicio";
                            let str = rawName.toString().replace(/^COMBO\s*\([^)]*\)\s*:\s*/i, '').trim();
                            if (str.toUpperCase().includes('CLAUDE')) {
                                const { normalizeStreamingName } = require('./availabilityService');
                                const normClaude = normalizeStreamingName(str);
                                if (normClaude === 'claude_max_x5') return 'Claude Max x5';
                                if (normClaude === 'claude_max') return 'Claude Max';
                                if (normClaude === 'claude_pro_x2') return 'Claude Pro x2';
                                return 'Claude Pro';
                            }
                            if (str.includes(' - ')) {
                                const parts = str.split(' - ');
                                const platform = parts[0].trim();
                                const plan = parts[1] ? parts[1].trim() : "";
                                if (plan.toLowerCase().includes('correo') || plan.toLowerCase().includes('familiar') || plan.toLowerCase().includes('invitaci')) {
                                    return `${platform} (${plan})`;
                                }
                                return platform;
                            }
                            return str;
                        };
                        const platformsStr = newManualItems.map(item => formatCleanPlatformTitle(item.name)).filter(Boolean).join(', ') || 'tu servicio';
                        const expectation = getDynamicSupportExpectationMessage();
                        manualMsg += `Noté que tu servicio de *${platformsStr}* requiere de una activación personalizada, invitación de plan familiar o asignación manual.\n\n` +
                            `${expectation}`;
                        await client.sendMessage(targetJid, manualMsg);

                        // Notificar al grupo de administración de la venta manual
                        try {
                            const groupChat = await client.getChatById(GROUP_ID);
                            if (groupChat) {
                                await groupChat.sendMessage(`🚨 *ACTIVACIÓN MANUAL REQUERIDA* (@${userId.replace('@c.us', '')})\n` +
                                    `Servicios: ${platformsStr}\n` +
                                    `Monto: $${amount}\n` +
                                    `Por favor, un asesor debe enviarle la invitación o acceso manualmente.`);
                            }
                        } catch (e) { }

                        syncUserStateAcrossKeys(userStates, userId, targetJid, userState, { state: 'waiting_human', waitingCount: 1, chatJid: targetJid, lastPaymentValidated: Date.now() });
                    }
                    await applyLabelToChat(userId, client, ['pago', 'revisión', 'manual']);
                    return { success: true };
                } else if (successfulRenewals.length > 0) {
                    const renewalSummary = formatRenewalConfirmationBody(successfulRenewals);
                    const successMsg = `🤖 ¡Tu pago ha sido verificado con éxito! 🎉\n\n${renewalSummary}\n\n¡Gracias por renovar con Sheerit! 😊`;
                    console.log(`[Payment Auto-Validate] 📤 Enviando confirmación de renovación inmediata a ${targetJid}...`);
                    await client.sendMessage(targetJid, successMsg);
                    console.log(`[Payment Auto-Validate] ✅ Confirmación de renovación enviada a ${targetJid}.`);
                    await removeLabelFromChat(userId, client, ['pago', 'revisión', 'manual']);
                    syncUserStateAcrossKeys(userStates, userId, targetJid, userState, { state: 'main_menu', nombre: userState.nombre, chatJid: targetJid, lastPaymentValidated: Date.now() });
                    return { success: true };
                }

                if (!results || results.length === 0) {
                    const amtFmt = amount ? `$${Number(amount).toLocaleString('es-CO')} COP` : '';
                    const expectation = getDynamicSupportExpectationMessage();
                    const manualMsg = `🤖 ¡Tu pago ${amtFmt ? `de *${amtFmt}* ` : ''}ha sido verificado con éxito! 🎉\n\n` +
                        `Un asesor revisará tu chat en breve para asignarte y entregarte tus credenciales. ${expectation}`;
                    await client.sendMessage(targetJid, manualMsg);
                    syncUserStateAcrossKeys(userStates, userId, targetJid, userState, { state: 'waiting_human', waitingCount: 1, chatJid: targetJid, lastPaymentValidated: Date.now() });
                    await applyLabelToChat(userId, client, ['pago', 'revisión', 'manual']);
                    return { success: true };
                }

                const successMsg = "🤖 ¡Tu pago ha sido verificado! Tus servicios han sido activados. 🎉\n\n" +
                    "Aquí tienes tus credenciales actualizadas:";
                await client.sendMessage(targetJid, successMsg);

                // --- ENTREGA AUTOMÁTICA (con delay de gracia de 6 segundos para permitir la sincronización de Azure/Excel) ---
                await new Promise(r => setTimeout(r, 6000));
                const { processCheckCredentials } = require('./billingService');
                await processCheckCredentials(targetJid, client, "Entrega automática tras pago", "");
            }
        } catch (deliveryErr) {
            console.error(`[Payment Auto-Validate] ❌ Error entregando credenciales a ${targetJid}:`, deliveryErr.message);
            await client.sendMessage(targetJid, "🤖 Tu pago fue validado con éxito, pero tuve un problema al enviarte las credenciales automáticamente. Por favor escribe *credenciales* en unos minutos o espera a que un asesor te ayude. 😊");
        }
    }

    await removeLabelFromChat(userId, client, ['pago', 'revisión', 'manual']);
    syncUserStateAcrossKeys(userStates, userId, targetJid, userState, { state: 'main_menu', nombre: userState.nombre, chatJid: targetJid, lastPaymentValidated: Date.now() });
    return { success: true };
}

/**
 * Realiza una prueba de escritura en el Excel.
 */
async function executeTestMode(message, client) {
    const { updateExcelData } = require('./apiService');
    const now = new Date().toLocaleString('es-CO');
    const testData = { "operador": `TEST EXITOSO: ${now}` };

    try {
        await updateExcelData(2, testData);
        await message.reply(`✅ *Prueba de Escritura Realizada*\n\nHe inyectado un timestamp en la *Fila 2, Columna Operador*. Por favor revisa tu Excel para confirmar que el cambio es visible.`);
    } catch (e) {
        await message.reply(`❌ *Error en la prueba de escritura:* ${e.message}`);
    }
}

/**
 * Maneja el reporte de próximas expiraciones.
 */
async function getUpcomingExpirationsReport(targetEmailsArray = null) {
    const { fetchCustomersData, getTodayInBogota, getJsDateFromExcel } = require('./apiService');
    const today = getTodayInBogota();

    // Ventana: Desde hace 2 días (ayer y antier) hasta dentro de 3 días
    const startDate = new Date(today);
    startDate.setDate(today.getDate() - 2);

    const endDate = new Date(today);
    endDate.setDate(today.getDate() + 3);

    const fs = require('fs');
    const path = require('path');
    let managedEmails = [];

    // Cargar desde managed_emails.json (el listado completo de correos propios)
    const managedEmailsPath = path.join(__dirname, 'managed_emails.json');
    if (fs.existsSync(managedEmailsPath)) {
        try {
            const content = fs.readFileSync(managedEmailsPath, 'utf8');
            const data = JSON.parse(content);
            if (Array.isArray(data)) {
                managedEmails = data.map(email => email.toLowerCase().trim());
            }
        } catch (err) {
            console.error("Error reading managed_emails.json for report:", err.message);
        }
    }

    // Cargar también desde la carpeta tokens/ (tokens de bandejas activas)
    const tokensDir = path.join(__dirname, 'tokens');
    if (fs.existsSync(tokensDir)) {
        try {
            const files = fs.readdirSync(tokensDir);
            files
                .filter(f => f.startsWith('token_') && f.endsWith('.json'))
                .map(f => f.replace('token_', '').replace('.json', '').toLowerCase().trim())
                .filter(email => email.includes('@') && email !== 'contacts')
                .forEach(email => {
                    if (!managedEmails.includes(email)) {
                        managedEmails.push(email);
                    }
                });
        } catch (err) {
            console.error("Error reading managed emails tokens for report:", err.message);
        }
    }

    try {
        const data = await fetchCustomersData();

        const normalizePlatform = (raw) => {
            const upper = (raw || "Servicio").toString().toUpperCase().trim();
            return upper.includes('SPOTIFY') ? 'SPOTIFY' : upper;
        };

        const formatDateYMD = (d) => {
            const y = d.getFullYear();
            const m = String(d.getMonth() + 1).padStart(2, '0');
            const day = String(d.getDate()).padStart(2, '0');
            return `${y}-${m}-${day}`;
        };

        // 1. Calcular fecha máxima de vencimiento por cuenta y plataforma normalizada sobre TODO Excel
        const accountMap = new Map();
        data.forEach(c => {
            const emailRaw = (c.correo || "Sin Correo").toString().trim();
            const emailLower = emailRaw.toLowerCase();
            const displayStreaming = normalizePlatform(c.Streaming || c.Plataforma);
            const key = `${emailLower}|${displayStreaming}`;
            const expDate = getJsDateFromExcel(c.vencimiento);
            if (!expDate) return;

            const existing = accountMap.get(key);
            if (!existing || expDate > existing.expDate) {
                accountMap.set(key, {
                    email: emailRaw,
                    emailLower,
                    streaming: displayStreaming,
                    expDate,
                    vencimiento: formatDateYMD(expDate)
                });
            }
        });

        // 2. Cruzar con account_renewals en MariaDB para descartar cuentas ya renovadas
        try {
            const { pool } = require('./database');
            const [renewals] = await pool.query(
                `SELECT LOWER(TRIM(account_email)) AS email, UPPER(TRIM(platform)) AS platform, MAX(expiration_date) AS max_exp
                 FROM account_renewals
                 WHERE expiration_date IS NOT NULL
                 GROUP BY LOWER(TRIM(account_email)), UPPER(TRIM(platform))`
            );
            renewals.forEach(r => {
                const emailLower = (r.email || '').toLowerCase().trim();
                if (!emailLower || !r.max_exp) return;
                const displayStreaming = normalizePlatform(r.platform);
                const key = `${emailLower}|${displayStreaming}`;
                const dbDateRaw = r.max_exp instanceof Date ? formatDateYMD(r.max_exp) : String(r.max_exp).slice(0, 10);
                const dbExpDate = getJsDateFromExcel(dbDateRaw);
                if (!dbExpDate) return;

                const existing = accountMap.get(key);
                if (existing && dbExpDate > existing.expDate) {
                    existing.expDate = dbExpDate;
                    existing.vencimiento = formatDateYMD(dbExpDate);
                }
            });
        } catch (dbErr) {
            console.error("Warning: no se pudo consultar account_renewals para filtrar vencimientos:", dbErr.message);
        }

        // 3. Filtrar usando únicamente la fecha de vencimiento efectiva más reciente
        const uniqueAccounts = new Map();
        accountMap.forEach((acc, key) => {
            const isWithinWindow = acc.expDate >= startDate && acc.expDate <= endDate;
            if (!isWithinWindow) return;

            const isSpotify = acc.streaming.includes('SPOTIFY');

            // En reporte interno (targetEmailsArray === null), incluir siempre cuentas de Spotify aunque el correo esté en managedEmails
            if (managedEmails.includes(acc.emailLower) && !(!targetEmailsArray && isSpotify)) return;

            // If a specific list of provider emails is requested, restrict strictly to it
            if (targetEmailsArray && !targetEmailsArray.includes(acc.emailLower)) return;

            uniqueAccounts.set(key, {
                email: acc.email,
                streaming: acc.streaming,
                vencimiento: acc.vencimiento
            });
        });

        if (uniqueAccounts.size === 0) return "No hay vencimientos programados para el periodo reportado. ✅";

        let report = `📅 *VENCIMIENTOS PRÓXIMOS (Ventana extendida)*\n\n`;
        uniqueAccounts.forEach(acc => {
            const icon = acc.streaming === 'SPOTIFY' ? '🎵 ' : '';
            report += `• ${icon}${acc.email} (${acc.streaming}): ${acc.vencimiento}\n`;
        });

        return report;
    } catch (e) {
        console.error("Error generating expiration report:", e);
        return "Error generando reporte de vencimientos.";
    }
}

/**
 * Maneja el reporte de cuentas Netflix libres.
 */
async function getNetflixMatchReport(ispInfo = '') {
    const { fetchRawData } = require('./apiService');
    try {
        const data = await fetchRawData();
        const netflixLibres = data.filter((row, idx) => {
            const plat = (row['Streaming'] || '').toString().toLowerCase();
            const status = (row['Estado'] || row['estado'] || '').toString().toLowerCase();
            const nombre = (row['Nombre'] || '').toString().toLowerCase();
            row._rowNumber = idx + 2; // store row index
            return plat.includes('netflix') && (status.includes('libre') || nombre === 'libre' || nombre === '');
        });

        const hasStock = netflixLibres.length > 0;
        let report = "";

        if (!hasStock) {
            report = "No hay cuentas de Netflix libres en este momento. ❌";
            return { rawReport: report, hasStock: false };
        }

        report = `📺 *CUENTAS NETFLIX DISPONIBLES*\n\n`;
        if (ispInfo) {
            report += `*🔍 Referencia operador cliente buscado: ${ispInfo}*\n\n`;
        }

        netflixLibres.forEach(c => {
            const currentEmail = (c.correo || '').toString().trim().toLowerCase();
            report += `📧 *Cuenta: ${c.correo}* (PIN/Perfil Libre: ${c['pin perfil'] || c['perfil'] || 'Sin PIN'})\n`;
            
            // Find other active profiles in this same account
            const compañeros = data.filter((row, idx) => {
                const rowMail = (row['correo'] || row['Correo'] || '').toString().trim().toLowerCase();
                const rowPlat = (row['Streaming'] || row['streaming'] || '').toString().toLowerCase();
                const rowName = (row['Nombre'] || row['nombre'] || '').toString().trim().toLowerCase();
                const rowNum = idx + 2;
                return rowMail === currentEmail && 
                       rowPlat.includes('netflix') && 
                       rowName !== '' && 
                       rowName !== 'libre' &&
                       rowNum !== c._rowNumber;
            });
            
            if (compañeros.length > 0) {
                report += `   👥 *Compañeros activos en esta cuenta:*\n`;
                compañeros.forEach(comp => {
                    const compName = comp.Nombre || comp.nombre || 'Desconocido';
                    const compPhone = comp.numero || comp.Numero || 'Sin celular';
                    const compProfile = comp['pin perfil'] || comp['perfil'] || 'Sin Perfil';
                    const compIsp = comp.operador || comp.Operador || 'Sin operador/IP';
                    report += `   • Perfil: ${compProfile} | ${compName} (${compPhone}) | ISP: ${compIsp}\n`;
                });
            } else {
                report += `   👥 *Compañeros:* Ninguno activo aún en el Excel.\n`;
            }
            report += `\n`;
        });

        return { rawReport: report, hasStock: true };
    } catch (e) {
        return { rawReport: "Error buscando cuentas de Netflix: " + e.message, hasStock: false };
    }
}

/**
 * Maneja consultas genéricas del administrador usando IA y contexto del README.
 */
async function handleAdminSuggestions(message, userStates) {
    const fs = require('fs');
    const path = require('path');
    const { suggestAdminActions } = require('./aiService');

    // Leer arquitectura del README para darle "cerebro" técnico a la IA
    let readmeContext = "";
    try {
        const readmePath = path.join(__dirname, 'README.md');
        const readme = fs.readFileSync(readmePath, 'utf8');
        const start = readme.indexOf('# 🛠️ Arquitectura');
        if (start !== -1) readmeContext = readme.substring(start);
    } catch (e) { }

    const adminState = userStates.get(message.from) || {};
    const lastAction = adminState.lastAction ? JSON.stringify(adminState.lastAction, null, 2) : "No hay acciones recientes registradas.";

    const context = `
    ARQUITECTURA TÉCNICA:
    ${readmeContext}
    
    ÚLTIMA ACCIÓN REALIZADA:
    ${lastAction}
    
    INSTRUCCIÓN: Responde de forma conversacional (tipo Alexa/Asistente inteligente). 
    Si el usuario pide detalles técnicos o pregunta qué pasó, usa la información de ARQUITECTURA y ÚLTIMA ACCIÓN para explicar EXACTAMENTE qué filas o columnas se tocaron.
    Si algo no cambió, sugiere revisar los nombres de las columnas mencionados en el README.
    `;

    const result = await suggestAdminActions(message.body, context);

    if (result && result.replyMessage) {
        await message.reply(result.replyMessage + " 🤖");
    }
}

/**
 * Confirma manualmente un pago desde el grupo administrativo.
 */
async function handleAdminPaymentConfirmation(message, command, client, userStates, overridePhone = null) {
    let phone = overridePhone;
    if (!phone) {
        // 1. Buscar primero número celular colombiano estándar
        const regexStandard = /57\s*3\d{2}\s*\d{7}|3\d{9}/g;
        const standardMatches = command.match(regexStandard);
        if (standardMatches && standardMatches.length > 0) {
            phone = standardMatches[0].replace(/\s+/g, '');
            if (!phone.startsWith('57') && phone.length === 10) phone = '57' + phone;
        } else {
            // 2. Si no hay celular estándar, capturar cualquier ID numérico largo (LID de 10 a 16 dígitos)
            const regexLid = /\b\d{10,16}\b/g;
            const lidMatches = command.match(regexLid);
            if (lidMatches && lidMatches.length > 0) {
                phone = lidMatches[0].trim();
            }
        }
    }

    if (!phone) {
        await message.reply('❌ No pude identificar el número de teléfono o ID en el comando.');
        return;
    }

    // Resolver LID si aplica
    let realPhoneResolved = null;
    const cleanPhoneDigits = phone.replace(/\D/g, '');
    const isLid = phone.includes('@lid') || (!cleanPhoneDigits.startsWith('57') && cleanPhoneDigits.length > 10) || cleanPhoneDigits.length > 12;
    if (isLid) {
        try {
            const { resolveRealPhoneFromJid } = require('./billingService');
            realPhoneResolved = await resolveRealPhoneFromJid(phone.includes('@') ? phone : phone + '@lid');
        } catch (e) { }
    }

    let userId = phone.includes('@') ? phone : (isLid ? phone + '@lid' : phone + '@c.us');
    const realPhoneJid = realPhoneResolved ? (realPhoneResolved + '@c.us') : null;
    const displayPhone = (realPhoneResolved || userId.replace('@c.us', '').replace('@lid', ''));
    let stateData = userStates.get(userId) || (realPhoneJid ? userStates.get(realPhoneJid) : null) || userStates.get(cleanPhoneDigits);

    // Búsqueda cruzada en userStates si el cliente usó LID y el admin pasó el teléfono real (o viceversa)
    if (!stateData) {
        for (const [k, v] of userStates.entries()) {
            if (!v) continue;
            const vPhone = (v.realPhone || v.phone || v.numero || '').toString().replace(/\D/g, '');
            if (vPhone && (vPhone === cleanPhoneDigits || (realPhoneResolved && vPhone === realPhoneResolved))) {
                stateData = v;
                userId = k;
                break;
            }
        }
    }

    // Detectar si el admin especificó una plataforma en el comando (ej: "confirmar 57... netflix")
    const platformWords = ['netflix', 'spotify', 'amazon', 'prime', 'hbo', 'max', 'disney', 'star', 'microsoft', 'crunchyroll', 'paramount', 'vix', 'apple', 'youtube', 'canva', 'magis', 'iptv', 'plex'];
    const mentionedPlatform = platformWords.find(p => command.toLowerCase().includes(p));

    let activeStateData = stateData;

    if (activeStateData && !activeStateData.webOrderId) {
        try {
            const { checkPendingWebSaleForPhone } = require('./billingService');
            const pendingWebSale = await checkPendingWebSaleForPhone(realPhoneResolved || phone, activeStateData.nombre || '');
            if (pendingWebSale && pendingWebSale.order_id) {
                const { pool } = require('./database');
                const [alreadyApproved] = await pool.query('SELECT order_id FROM web_sales_approved WHERE order_id = ? LIMIT 1', [pendingWebSale.order_id]);
                if (alreadyApproved.length === 0) {
                    activeStateData.webOrderId = pendingWebSale.order_id;
                    activeStateData.webSaleData = pendingWebSale;
                } else {
                    await pool.query('DELETE FROM web_sales_pending WHERE order_id = ?', [pendingWebSale.order_id]);
                }
            }
        } catch (webLookupErr) {
            console.warn('[Admin Confirm] Error verificando web_sales_pending:', webLookupErr.message);
        }
    }

    if (!activeStateData || !activeStateData.items || activeStateData.items.length === 0) {
        if (mentionedPlatform) {
            const newItem = { Streaming: mentionedPlatform, platform: { name: mentionedPlatform } };
            if (!activeStateData) {
                activeStateData = { state: 'awaiting_payment_confirmation', nombre: "Cliente", items: [newItem] };
            } else {
                activeStateData.items = [newItem];
            }
            if (!activeStateData.webOrderId) {
                try {
                    const { checkPendingWebSaleForPhone } = require('./billingService');
                    const pendingWebSale = await checkPendingWebSaleForPhone(realPhoneResolved || phone, activeStateData.nombre || '');
                    if (pendingWebSale && pendingWebSale.order_id) {
                        const { pool } = require('./database');
                        const [alreadyApproved] = await pool.query('SELECT order_id FROM web_sales_approved WHERE order_id = ? LIMIT 1', [pendingWebSale.order_id]);
                        if (alreadyApproved.length === 0) {
                            activeStateData.webOrderId = pendingWebSale.order_id;
                            activeStateData.webSaleData = pendingWebSale;
                        } else {
                            await pool.query('DELETE FROM web_sales_pending WHERE order_id = ?', [pendingWebSale.order_id]);
                        }
                    }
                } catch (webLookupErr) {
                    console.warn('[Admin Confirm] Error verificando web_sales_pending (con plataforma):', webLookupErr.message);
                }
            }
            userStates.set(userId, activeStateData);
        } else {
            let foundWebSale = false;
            try {
                const { pool } = require('./database');
                const cleanPhone = phone.replace(/\D/g, '');
                const [pendingRows] = await pool.query(
                    "SELECT * FROM web_sales_pending WHERE whatsapp LIKE ? OR whatsapp = ?",
                    [`%${cleanPhone}%`, cleanPhone]
                );
                if (pendingRows && pendingRows.length > 0) {
                    const webSale = pendingRows[0];
                    const cleanPlat = webSale.platformName;
                    const newItem = { Streaming: cleanPlat, platform: { name: cleanPlat } };
                    
                    await message.reply(`ℹ️ El cliente no tenía pedido activo, pero detecté una compra web pendiente de *${cleanPlat}* por $${webSale.amount} en el panel. Procediendo a confirmar...`);

                    if (!activeStateData) {
                        activeStateData = { 
                            state: 'awaiting_payment_confirmation', 
                            nombre: `${webSale.firstName} ${webSale.lastName}`.trim() || "Cliente", 
                            items: [newItem],
                            total: webSale.amount
                        };
                    } else {
                        activeStateData.items = [newItem];
                        activeStateData.nombre = `${webSale.firstName} ${webSale.lastName}`.trim() || activeStateData.nombre;
                        activeStateData.total = webSale.amount;
                    }
                    userStates.set(userId, activeStateData);
                    
                    activeStateData.webOrderId = webSale.order_id;
                    activeStateData.webSaleData = webSale;
                    foundWebSale = true;
                }
            } catch (webErr) {
                console.error('Error buscando venta web pendiente para confirmación:', webErr.message);
            }

            if (!foundWebSale) {
                // 1. INTENTO INTELIGENTE 1: Leer el historial del chat para ver qué plataforma solicitaba
                let fetchedItems = [];
                try {
                    const chat = await client.getChatById(userId);
                    await chat.syncHistory().catch(() => {});
                    const messages = await chat.fetchMessages({ limit: 15 });

                    if (messages && messages.length > 0) {
                        const chatHistory = messages.map(m => `${m.fromMe ? 'Bot' : 'Cliente'}: ${m.body}`).join('\n');
                        const lastClientMsg = [...messages].reverse().find(m => !m.fromMe && m.body);

                        if (lastClientMsg) {
                            const { parsePurchaseIntent } = require('./aiService');
                            const intent = await parsePurchaseIntent(lastClientMsg.body, chatHistory);

                            if (intent && intent.items && intent.items.length > 0) {
                                fetchedItems = intent.items.map(item => ({
                                    Streaming: item.platform,
                                    platform: { name: item.platform },
                                    plan: item.plan ? { name: item.plan } : null
                                }));
                                console.log(`[Admin Payment Auto-Recover] Recuperados items desde historial:`, fetchedItems);
                            }
                        }
                    }
                } catch (chatErr) {
                    console.error('Error recuperando historial del chat para confirmación:', chatErr.message);
                }

                if (fetchedItems.length > 0) {
                    const plist = fetchedItems.map(i => i.Streaming.toUpperCase()).join(', ');
                    await message.reply(`ℹ️ El cliente no tenía un pedido activo en memoria, pero leí su historial de conversación y detecté que estaba intentando adquirir *${plist}*. Procediendo a confirmar el pago...`);

                    if (!activeStateData) {
                        activeStateData = { state: 'awaiting_payment_confirmation', nombre: "Cliente", items: fetchedItems };
                    } else {
                        activeStateData.items = fetchedItems;
                    }
                    userStates.set(userId, activeStateData);
                } else {
                    // 2. INTENTO INTELIGENTE 2: Buscar en Excel las cuentas de este cliente
                    const { fetchRawData, getJsDateFromExcel, getTodayInBogota } = require('./apiService');
                    try {
                        const rawData = await fetchRawData();
                        const cleanPhone = phone.replace(/\D/g, '');

                        // Filtrar las cuentas de este número de teléfono
                        const clientRows = rawData.filter(row => {
                            const rowNum = (row.numero || row.whatsapp || '').toString().replace(/\D/g, '');
                            return rowNum.includes(cleanPhone) || cleanPhone.includes(rowNum);
                        });

                        if (clientRows.length > 0) {
                            const today = getTodayInBogota();

                            // Buscar cuentas vencidas o próximas a vencer (3 días)
                            const expiredOrExpiring = clientRows.filter(row => {
                                if (!row.deben && !row.vencimiento) return false;
                                const expDate = getJsDateFromExcel(row.deben || row.vencimiento);
                                if (!expDate) return false;
                                const diffDays = (expDate - today) / (1000 * 60 * 60 * 24);
                                return diffDays <= 3; // Vencida o vence en los próximos 3 días
                            });

                            if (expiredOrExpiring.length === 1) {
                                // Caso A: Hay exactamente UNA cuenta vencida o por vencer, ¡asumimos que pagó esa!
                                const targetRow = expiredOrExpiring[0];
                                const platName = (targetRow.Streaming || 'Streaming');
                                const newItem = { Streaming: platName, platform: { name: platName } };

                                await message.reply(`ℹ️ El cliente no tenía un pedido activo en memoria, pero detecté en Excel que su cuenta de *${platName.toUpperCase()}* está vencida o por vencer. Procediendo a confirmar pago para ese servicio...`);

                                if (!activeStateData) {
                                    activeStateData = { state: 'awaiting_payment_confirmation', nombre: targetRow.Nombre || "Cliente", items: [newItem] };
                                } else {
                                    activeStateData.items = [newItem];
                                }
                                userStates.set(userId, activeStateData);
                            } else if (expiredOrExpiring.length > 1) {
                                // Caso B: Múltiples cuentas vencidas
                                const list = expiredOrExpiring.map((r, i) => `${i + 1}. *${(r.Streaming || '').toUpperCase()}* (Vence: ${r.deben || r.vencimiento})`).join('\n');
                                await message.reply(`⚠️ El cliente no tiene un pedido activo y tiene múltiples cuentas vencidas o por vencer en Excel:\n\n${list}\n\nPor favor, especifica cuál pagó repitiendo el comando. Ej:\n*@bot confirmar ${displayPhone} ${(expiredOrExpiring[0].Streaming || 'Netflix')}*`);
                                return;
                            } else {
                                // Caso C: No hay vencidas, pero tiene activas
                                const list = clientRows.map((r, i) => `${i + 1}. *${(r.Streaming || '').toUpperCase()}* (Vence: ${r.deben || r.vencimiento})`).join('\n');
                                await message.reply(`⚠️ El cliente no tiene un pedido activo en el bot, pero tiene estas cuentas activas en Excel:\n\n${list}\n\nPor favor, repite el comando especificando la plataforma. Ej:\n*@bot confirmar ${displayPhone} ${(clientRows[0].Streaming || 'Netflix')}*`);
                                return;
                            }
                        } else {
                            // Sin cuentas en Excel
                            await message.reply(`⚠️ El cliente ${displayPhone} no tiene un pedido activo y no encontramos ninguna cuenta a su nombre en Excel.\n\nPor favor, especifica qué plataforma pagó agregando el nombre al final. Ej: *@bot confirmar ${displayPhone} Netflix*`);
                            return;
                        }
                    } catch (err) {
                        console.error('Error en búsqueda inteligente de confirmación:', err.message);
                        await message.reply(`⚠️ El cliente ${displayPhone} no tiene un pedido activo y falló la búsqueda en Excel. Por favor especifica la plataforma. Ej: *@bot confirmar ${displayPhone} Netflix*`);
                        return;
                    }
                }
            }
        }
    } else if (mentionedPlatform) {
        // Si el cliente tiene varios pendientes pero el admin solo menciona uno, filtramos
        const filtered = activeStateData.items.filter(item => {
            const name = (item.Streaming || item.name || "").toLowerCase();
            return name.includes(mentionedPlatform);
        });
        if (filtered.length > 0) {
            activeStateData.items = filtered;
            console.log(`[Admin Service] Filtrando confirmación solo para: ${mentionedPlatform}`);
        }
    }


    // Detectar meses si se especifican (ej: "2 meses", "3 mes")
    let overrideMonths = null;
    const monthsMatch = command.match(/(\d+)\s*mes/i);
    if (monthsMatch) {
        overrideMonths = parseInt(monthsMatch[1]);
    }

    try {
        const results = await recordNewSale(userId, activeStateData, "Confirmado por Admin", overrideMonths);

        if (!results || !Array.isArray(results) || results.length === 0) {
            throw new Error("No se obtuvieron resultados válidos del registro de venta.");
        }

        if (activeStateData && activeStateData.webOrderId) {
            try {
                const { pool } = require('./database');
                const orderId = activeStateData.webOrderId;
                const customerData = activeStateData.webSaleData;
                await pool.query(
                    'INSERT INTO web_sales_approved (order_id, firstName, lastName, email, whatsapp, platformName, amount, numbersStr, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                    [
                        orderId,
                        customerData.firstName || '',
                        customerData.lastName || '',
                        customerData.email || '',
                        customerData.whatsapp || '',
                        customerData.platformName || '',
                        customerData.amount || 0,
                        customerData.numbersStr || '',
                        customerData.createdAt ? new Date(customerData.createdAt) : null
                    ]
                );
                await pool.query('DELETE FROM web_sales_pending WHERE order_id = ?', [orderId]);
                console.log(`[Admin Confirm] Venta web ${orderId} marcada como aprobada en DB.`);
            } catch (dbErr) {
                console.error("Error al aprobar venta web desde confirmación manual:", dbErr.message);
            }
        }

        let report = `✅ *PAGO PROCESADO*\nCliente: ${(activeStateData && activeStateData.nombre) || displayPhone}\n\n`;
        results.forEach(res => {
            if (res.status === 'success') {
                report += `- *${res.name || 'Servicio'}*: Fila ${res.rowNumber} ✅\n`;
            } else {
                report += `- *${res.name || 'Sin plataforma'}*: MANUAL ⚠️\n`;
            }
        });

        const manualItems = results.filter(res => res.status !== 'success');
        const isRenewalSuccess = (res) => res.status === 'success' && (res.type === 'renewal' || res.isRenewal || (activeStateData && activeStateData.isRenewal));
        const renewalItems = results.filter(isRenewalSuccess);
        const newSaleItems = results.filter(res => !isRenewalSuccess(res));

        if (activeStateData && activeStateData.isRenewal && renewalItems.length === 0) {
            report += `\n⚠️ *ATENCIÓN:* Excel NO fue actualizado automáticamente para esta renovación. Por favor actualiza la fecha en Excel manualmente.`;
        }
        await message.reply(report);

        if (renewalItems.length > 0 && newSaleItems.length === 0) {
            const renewalPlats = renewalItems.map(item => (item.name || '').toUpperCase()).filter(Boolean).join(', ') || 'tu servicio';
            const venc = renewalItems[0].vencimiento ? formatVencimientoDate(renewalItems[0].vencimiento) : "";
            const vencLine = venc ? `\n📅 *Nueva fecha de vencimiento:* ${venc}` : "";
            const renewalMsg = `🤖 ¡Tu pago ha sido verificado con éxito! 🎉\n\nTu suscripción de *${renewalPlats}* ha sido renovada exitosamente.${vencLine}\n\nPuedes seguir disfrutando de tu servicio con tus mismas credenciales y perfil habitual. ¡Muchas gracias por tu fidelidad! 😊🎬`;
            await client.sendMessage(userId, renewalMsg);
            userStates.set(userId, { state: 'main_menu', nombre: (activeStateData && activeStateData.nombre) || "Cliente", lastPaymentValidated: Date.now() });
            return;
        }

        const hasAnyCredentials = results.some(res => res.status === 'success' && res.correo);
        let isAwaitingAppleOne = false;

        if (hasAnyCredentials) {
            let credentialsMsg = "🤖 ¡Tu pago ha sido verificado! Tus servicios han sido activados. 🎉\n\nAquí tienes tus credenciales:\n\n";
            const { getMaskedAccessData } = require('./aiService');
            results.forEach(res => {
                if (res.status === 'success' && res.correo) {
                    const masked = getMaskedAccessData(res);
                    
                    const labelPin = (res.name || "").toLowerCase().includes('spotify') ? "DIRECCIÓN/LINK" : "PIN";
                    const pinLine = res.pin ? `📌 ${labelPin}: \`${res.pin}\`\n` : "";
                    const urlLine = masked.accessUrl ? `🌐 Link/Servidor: ${masked.accessUrl}\n` : "";
                    const vencStr = formatVencimientoDate(res.vencimiento);
                    const vencLine = vencStr ? `📅 Vence: *${vencStr}*\n` : "";
                    const overdueLine = res.overdueAdjustment && res.overdueAdjustment.daysDeducted > 0
                        ? `⚖️ _Ajuste: se descontaron ${res.overdueAdjustment.daysDeducted} día(s) por saldo prorrateado pendiente ($${Number(res.overdueAdjustment.totalDebtAmount || 0).toLocaleString('es-CO')}) de días disfrutados anteriormente._\n`
                        : "";
                    
                    credentialsMsg += `📺 *${masked.streamingName}*\n📧 Usuario: \`${masked.correo}\`\n🔑 Contraseña: \`${masked.clave}\`\n${urlLine}${pinLine}${vencLine}${overdueLine}\n`;
                }
            });

            let customerName = "";
            if (activeStateData && activeStateData.nombre && activeStateData.nombre !== "Cliente" && activeStateData.nombre !== "Cliente WhatsApp") {
                customerName = activeStateData.nombre.split(' ')[0];
            } else {
                try {
                    const { searchContactByPhone } = require('./googleContactsService');
                    const contactName = await searchContactByPhone(phone.replace(/\D/g, ''));
                    if (contactName && contactName !== "Cliente WhatsApp") {
                        customerName = contactName.split(' ')[0];
                    }
                } catch (e) { }
            }
            const profileTip = customerName ? `\n💡 *Importante:* Por favor crea tu perfil usando exactamente el nombre *${customerName}* (como está registrado en nuestro sistema) para poder llevar el control de tu cuenta. 😊` : `\n💡 *Importante:* Por favor crea tu perfil usando tu nombre registrado en nuestro sistema para poder llevar el control de tu cuenta. 😊`;
            credentialsMsg += profileTip;

            if (manualItems.length > 0) {
                const manualPlats = manualItems.map(item => (item.name || '').toUpperCase()).filter(Boolean).join(', ') || 'tu servicio';
                credentialsMsg += `\n\n⚠️ *Nota:* Para tu servicio de *${manualPlats}*, estamos preparando una cuenta nueva para ti. *Por favor danos unos 20 minutos*. 😊`;
            }

            await client.sendMessage(userId, credentialsMsg);

            const appleOneItem = manualItems.find(item => (item.name || '').toLowerCase().includes('apple one'));
            if (appleOneItem) {
                const appleMsg = `🤖 Para poder enviarte la invitación familiar de *Apple One*, por favor envíame el *correo electrónico de tu Apple ID* (el que usas en tu iPhone/iPad/iCloud).\n\n` +
                    `*(Ejemplo: miusuario@icloud.com o miusuario@gmail.com)*`;
                await client.sendMessage(userId, appleMsg);
                syncUserStateAcrossKeys(userStates, userId, realPhoneJid || userId, activeStateData, { state: 'awaiting_apple_one_details', chatJid: userId, realPhone: realPhoneResolved || (activeStateData && activeStateData.realPhone) || undefined, nombre: (activeStateData && activeStateData.nombre) || "Cliente", lastPaymentValidated: Date.now() });
                isAwaitingAppleOne = true;
            } else {
                userStates.set(userId, { state: 'main_menu', nombre: (activeStateData && activeStateData.nombre) || "Cliente", lastPaymentValidated: Date.now() });
            }
        } else if (activeStateData && activeStateData.isRenewal && !activeStateData.fromOcrReconstruction && renewalItems.length === 0) {
            const expectation = getDynamicSupportExpectationMessage();
            await client.sendMessage(userId, `🤖 ¡Tu pago ha sido verificado con éxito! 🎉\n\nUn asesor completará la actualización de tu renovación manualmente en breve. ${expectation}`);
            userStates.set(userId, { state: 'waiting_human', waitingCount: 1, chatJid: userId, nombre: (activeStateData && activeStateData.nombre) || "Cliente", lastPaymentValidated: Date.now() });
        } else {
            // No credentials delivered (all manual or failed)
            const appleOneItem = manualItems.find(item => (item.name || '').toLowerCase().includes('apple one'));
            if (appleOneItem) {
                const appleMsg = `🤖 ¡Tu pago de *Apple One* ha sido verificado con éxito! 🎉\n\n` +
                    `Para poder enviarte la invitación familiar, por favor envíame el *correo electrónico de tu Apple ID* (el que usas en tu iPhone/iPad/iCloud).\n\n` +
                    `*(Ejemplo: miusuario@icloud.com o miusuario@gmail.com)*`;
                await client.sendMessage(userId, appleMsg);

                const otherFailed = manualItems.filter(item => !(item.name || '').toLowerCase().includes('apple one'));
                if (otherFailed.length > 0) {
                    const manualPlats = otherFailed.map(item => (item.name || '').toUpperCase()).filter(Boolean).join(', ') || 'tu servicio';
                    await client.sendMessage(userId, `🤖 Para tus otros servicios (*${manualPlats}*), estamos preparando una cuenta nueva para ti. *Por favor danos unos 20 minutos*. 😊`);
                }

                syncUserStateAcrossKeys(userStates, userId, realPhoneJid || userId, activeStateData, { state: 'awaiting_apple_one_details', chatJid: userId, realPhone: realPhoneResolved || (activeStateData && activeStateData.realPhone) || undefined, nombre: (activeStateData && activeStateData.nombre) || "Cliente", lastPaymentValidated: Date.now() });
                isAwaitingAppleOne = true;
            } else {
                const manualPlats = manualItems.map(item => (item.name || '').toUpperCase()).filter(Boolean).join(', ') || 'tu servicio';
                await client.sendMessage(userId, `🤖 ¡Tu pago ha sido verificado! 🎉\n\nSin embargo, para tu servicio de *${manualPlats}* estamos preparando una cuenta nueva para ti. *Por favor danos unos 20 minutos*. 😊`);
                userStates.set(userId, { state: 'main_menu', nombre: (activeStateData && activeStateData.nombre) || "Cliente", lastPaymentValidated: Date.now() });
            }
        }

        // Limpiar estado (preservando awaiting_apple_one_details cuando se solicitó el Apple ID)
        if (!isAwaitingAppleOne && !(activeStateData && activeStateData.isRenewal && renewalItems.length === 0 && !hasAnyCredentials)) {
            userStates.set(userId, { state: 'main_menu', nombre: (activeStateData && activeStateData.nombre) || "Cliente" });
        }
    } catch (error) {
        console.error("[Admin Service] Error en confirmación manual:", error.message);
        await message.reply(`❌ Error al registrar: ${error.message}`);
    }
}

/**
 * Envía los métodos de pago de forma manual a un cliente.
 */
async function handleSendManualPaymentMethods(message, command, client, userStates) {
    const regex = /57\s*3\d{2}\s*\d{7}|3\d{9}/g;
    const matches = command.match(regex);
    if (!matches || matches.length === 0) {
        await message.reply('❌ No identifiqué el número del cliente.');
        return;
    }
    const phone = matches[0].replace(/\s+/g, '');
    const dest = (phone.startsWith('57') ? phone : '57' + phone) + '@c.us';

    const msg = `🤖 Hola, aquí tienes nuestros métodos de pago oficiales:\n\n⚡ *METODOS DE VALIDACIÓN AUTOMÁTICA (Entrega Inmediata):*\n⭐ *QR de Negocios (RECOMENDADO)*\n⭐ *Llave Bre-V (Recomendada - Nequi/Daviplata/Ahorro):* *0087387259*\n\n⏳ *OTRAS OPCIONES (Verificación Manual por Asesor):*\n⭐ *Llave Bre-B alternativa:* *3118587974*\n⭐ *Banco Caja Social:* Ahorros *24111572331* (CC: *1032936324*)\n\n💡 *Tip:* Si pagas por los métodos automáticos (QR o Llave Bre-V *0087387259*), ¡el bot validará tu transferencia en segundos y te entregará la cuenta al instante! 🤖`;
    await client.sendMessage(dest, msg);
    await message.reply(`✅ Métodos de pago enviados a ${phone}.`);
}

/**
 * Recupera forzosamente una cuenta para el administrador, sin importar el stock.
 */
/**
 * Notifica al proveedor sobre las cuentas que están próximas a vencer.
 */
async function notifyProviderExpiringAccounts(client) {
    try {
        const { pool } = require('./database');
        
        // 1. Get all unique providers that have a phone number registered
        const [providers] = await pool.query(
            "SELECT DISTINCT provider_name, phone FROM provider_credentials WHERE phone IS NOT NULL AND phone != ''"
        );

        if (!providers || providers.length === 0) {
            console.log("[Automation] No se encontraron proveedores con número de WhatsApp registrado para notificaciones.");
            return;
        }

        // 2. Group by phone number (in case a provider has multiple platform accounts under different credentials)
        const groupedProviders = new Map();
        providers.forEach(p => {
            const cleanPhone = p.phone.replace(/\D/g, '');
            if (cleanPhone.length >= 8) {
                const jid = `${cleanPhone.startsWith('57') ? cleanPhone : '57' + cleanPhone}@c.us`;
                if (!groupedProviders.has(jid)) {
                    groupedProviders.set(jid, new Set());
                }
                groupedProviders.get(jid).add(p.provider_name);
            }
        });

        // 3. Process each provider phone number
        for (const [providerJid, providerNamesSet] of groupedProviders.entries()) {
            const providerNames = Array.from(providerNamesSet);
            const normalizedAliases = new Set(providerNames.map(n => String(n || '').toLowerCase().trim()).filter(Boolean));
            const isNetOrSpotinet = providerNames.some(n => /net|spotinet/i.test(String(n || '')));
            if (isNetOrSpotinet) {
                normalizedAliases.add('net');
                normalizedAliases.add('spotinet');
                normalizedAliases.add('spotinet shop');
            }
            const aliasList = Array.from(normalizedAliases);
            console.log(`[Automation] Generando reporte de vencimientos para proveedores: [${aliasList.join(', ')}] -> ${providerJid}`);

            // Fetch all account emails assigned to these provider names
            const [accounts] = await pool.query(
                "SELECT DISTINCT LOWER(TRIM(account_email)) AS account_email FROM stream_accounts WHERE LOWER(TRIM(provider_name)) IN (?)",
                [aliasList]
            );

            const targetEmailSet = new Set(
                (accounts || [])
                    .map(a => String(a.account_email || '').toLowerCase().trim())
                    .filter(Boolean)
            );

            // Incluir cuentas de inventory_slots cuyo metodo_pago mencione net o spotinet (evitando netflix/internet)
            if (isNetOrSpotinet) {
                try {
                    const [slotRows] = await pool.query(
                        `SELECT DISTINCT LOWER(TRIM(correo)) AS account_email
                         FROM inventory_slots
                         WHERE correo IS NOT NULL AND TRIM(correo) != ''
                           AND LOWER(metodo_pago) REGEXP '(^|[^a-z])(net|spotinet)([^a-z]|$)'`
                    );
                    (slotRows || []).forEach(r => {
                        const em = String(r.account_email || '').toLowerCase().trim();
                        if (em) targetEmailSet.add(em);
                    });
                } catch (slotErr) {
                    console.warn('[Automation] No se pudo consultar inventory_slots para Spotinet/Net:', slotErr.message);
                }
            }

            if (targetEmailSet.size === 0) {
                console.log(`[Automation] Proveedores [${aliasList.join(', ')}] no tienen cuentas asociadas activas.`);
                continue;
            }

            const targetEmails = Array.from(targetEmailSet);

            // Generate targeted report containing only this provider's emails
            const report = await getUpcomingExpirationsReport(targetEmails);
            if (report.includes("No hay vencimientos programados") || report.includes("Error generando reporte")) {
                console.log(`[Automation] No hay vencimientos próximos para el proveedor ${providerJid}.`);
                continue;
            }

            const msg = `🤖 *AVISO DE RENOVACIONES PRÓXIMAS*\n\nHola, te paso el reporte de las cuentas que vencen pronto para gestionar las renovaciones:\n\n${report}`;

            await client.sendMessage(providerJid, msg);
            console.log(`[Automation] Reporte de vencimientos enviado con éxito a ${providerJid} (${aliasList.join(', ')}).`);
        }
    } catch (error) {
        console.error("Error en notifyProviderExpiringAccounts:", error);
    }
}

async function handleAdminForceRetrieve(message, command, client, targetUser = null) {
    const { safeSend } = require('./billingService');
    const platformMatch = (command || '').match(/(?:dame una de|pásame|pasa cuenta de|pasa la de|cuenta de|dame la de)\s+([a-zA-Z0-9\s.]+)/i);
    const platformName = platformMatch ? platformMatch[1].trim().toLowerCase() : (command || '').replace('@bot', '').trim().toLowerCase();

    if (!platformName || platformName.length > 30) {
        return;
    }

    try {
        await safeSend(message, `🤖 Buscando cualquier cuenta disponible de *${platformName}* para ${targetUser || 'ti'}, jefe...`, message.from, client);

        const { fetchRawData } = require('./apiService');
        const allRows = await fetchRawData();
        const targetSearch = platformName.toLowerCase().replace(/[^a-z0-9]/g, '');

        // 1. BUSCAR CUENTA DISPONIBLE
        let match = null;
        const rows = allRows.filter(r => {
            const rowStreaming = (r.Streaming || r.Plataforma || "").toString().toLowerCase().replace(/[^a-z0-9]/g, '');
            const hasEmail = (r.correo || r.Correo || r["E-mail"] || "").toString().trim().length > 3;
            return hasEmail && (rowStreaming.includes(targetSearch) || targetSearch.includes(rowStreaming));
        });

        if (rows.length === 0) {
            await safeSend(message, `❌ Jefe, no encontré ninguna cuenta con correo que coincida con "${platformName}" en el Excel.`, message.from, client);
            return;
        }

        // Prioridad: 1. Libre (sin whatsapp o con valor de libre), 2. Vencida, 3. Cualquiera disponible
        match = rows.find(r => {
            const w = (r.whatsapp || "").toString().trim().toLowerCase();
            const n = (r.Nombre || r.nombre || "").toString().trim().toLowerCase();
            return !w || w === 'libre' || w === 'vacio' || w === 'disponible' || n === 'libre' || n === 'disponible';
        });

        if (!match) {
            const { parseExcelDate } = require('./salesRegistryService');
            const now = new Date();
            match = rows.find(r => {
                const date = parseExcelDate(r.deben || r.Deben);
                return date && date < now;
            });
        }
        if (!match) match = rows[0];

        // 2. IDENTIFICAR DESTINATARIO
        let recipientId = message.from; // Por defecto el chat actual (grupo o privado)
        let recipientDisplay = "ti, jefe";

        if (targetUser) {
            const cleanTarget = targetUser.toString().replace(/\D/g, '');
            if (cleanTarget.length >= 8) {
                recipientId = (cleanTarget.startsWith('57') ? cleanTarget : '57' + cleanTarget) + '@c.us';
                recipientDisplay = `el número ${cleanTarget}`;
            } else {
                // Es un nombre, buscamos en el Excel
                const userRow = allRows.find(r => {
                    const rowName = (r.Nombre || r['Nombre Completo'] || "").toString().toLowerCase();
                    return rowName.includes(targetUser.toLowerCase());
                });
                if (userRow && userRow.numero) {
                    const tel = userRow.numero.toString().replace(/\D/g, '');
                    recipientId = (tel.startsWith('57') ? tel : '57' + tel) + '@c.us';
                    recipientDisplay = `*${userRow.Nombre || targetUser}*`;
                } else {
                    await safeSend(message, `⚠️ Jefe, no encontré a nadie llamado "${targetUser}" en la base de datos para enviarle la cuenta. Te la paso a ti:`, message.from, client);
                }
            }
        }

        // 3. FORMATEAR Y ENVIAR
        const correo = match.correo || match.Correo || match["E-mail"] || "N/A";
        const clave = match.contraseña || match.Clave || match.clave || "N/A";
        const pin = match["pin perfil"] || match.pin || "";
        const perfil = match.Nombre || match.nombre || match.Perfil || "";

        let response = `✅ *AQUÍ TIENES TU CUENTA*\n\n`;
        response += `*Plataforma:* ${platformName.toUpperCase()}\n`;
        response += `*Correo:* ${correo}\n`;
        response += `*Clave:* ${clave}\n`;
        if (perfil && perfil.toLowerCase() !== 'libre') response += `*Perfil:* ${perfil}\n`;
        if (pin) response += `*PIN:* ${pin}\n`;

        console.log(`[Admin Force] Entregando cuenta de ${platformName} a ${recipientId}: ${correo}`);
        await safeSend(message, response, recipientId, client);

        if (recipientId !== message.from) {
            await safeSend(message, `✅ Cuenta de ${platformName.toUpperCase()} enviada exitosamente a ${recipientDisplay}.`, message.from, client);
        }

    } catch (error) {
        console.error("[Admin Force] Error:", error);
        await safeSend(message, "❌ Error interno buscando la cuenta jefe: " + error.message, message.from, client);
    }
}

/**
 * Genera un reporte de chats con estados pendientes (esperando humano, etc.)
 */
async function getPendientesReport(userStates) {
    let report = "📝 *CHATS PENDIENTES DE ATENCIÓN*:\n\n";
    let count = 0;

    for (const [userId, state] of userStates.entries()) {
        if (state && (state.state === 'waiting_human' || state.state === 'awaiting_payment_confirmation')) {
            count++;
            const status = state.state === 'waiting_human' ? '🆘 Esperando Asesor' : '💰 Esperando Pago';
            report += `• @${userId.replace('@c.us', '')} [${status}]\n`;
        }
    }

    if (count === 0) return "✅ No hay chats pendientes de atención en este momento.";
    return report + `\nTotal: ${count} pendientes.`;
}

async function applyLabelToChat(userId, client, labelSearchNames = ['pago', 'revisión', 'manual']) {
    try {
        const chat = await client.getChatById(userId);
        const allLabels = await client.getLabels();
        
        let targetLabel = null;
        for (const searchName of labelSearchNames) {
            targetLabel = allLabels.find(l => (l.name || '').toLowerCase().trim() === searchName.toLowerCase().trim());
            if (targetLabel) break;
        }

        if (targetLabel) {
            let currentLabelIds = [];
            try {
                const currentLabels = await chat.getLabels();
                currentLabelIds = (currentLabels || []).map(l => l.id);
            } catch (e) {
                console.warn("[Label Helper] No se pudieron obtener etiquetas actuales del chat, usando array vacío:", e.message);
            }

            if (!currentLabelIds.includes(targetLabel.id)) {
                currentLabelIds.push(targetLabel.id);
                await chat.changeLabels(currentLabelIds);
                console.log(`[Label Helper] Etiqueta "${targetLabel.name}" aplicada con éxito al chat ${userId}`);
            } else {
                console.log(`[Label Helper] El chat ${userId} ya tiene la etiqueta "${targetLabel.name}"`);
            }
        } else {
            console.log(`[Label Helper] No se encontró ninguna etiqueta en WhatsApp Business que coincida exactamente con: ${labelSearchNames.join(', ')}`);
        }
    } catch (err) {
        console.error("[Label Helper] Error al aplicar etiqueta al chat:", err.message);
    }
}

async function removeLabelFromChat(userId, client, labelSearchNames = ['pago', 'revisión', 'manual']) {
    try {
         const chat = await client.getChatById(userId);
         const allLabels = await client.getLabels();
         
         let targetLabel = null;
         for (const searchName of labelSearchNames) {
             targetLabel = allLabels.find(l => (l.name || '').toLowerCase().trim() === searchName.toLowerCase().trim());
             if (targetLabel) break;
         }

         if (targetLabel) {
            let currentLabels = [];
            try {
                currentLabels = await chat.getLabels();
            } catch (e) {
                return;
            }
            const currentLabelIds = (currentLabels || []).map(l => l.id);

            if (currentLabelIds.includes(targetLabel.id)) {
                const updatedLabelIds = currentLabelIds.filter(id => id !== targetLabel.id);
                await chat.changeLabels(updatedLabelIds);
                console.log(`[Label Helper] Etiqueta "${targetLabel.name}" removida con éxito del chat ${userId}`);
            }
        }
    } catch (err) {
        console.error("[Label Helper] Error al remover etiqueta del chat:", err.message);
    }
}

module.exports = {
    processPendingChats,
    handleBatchUnanswered,
    showAdminFunctions,
    showDetailedHelp,
    handleSendCredentialsCommand,
    handleSendBulkCredentials,
    executePaymentValidation,
    executeTestMode,
    getUpcomingExpirationsReport,
    getNetflixMatchReport,
    handleAdminSuggestions,
    handleAdminPaymentConfirmation,
    handleSendManualPaymentMethods,
    handleAdminForceRetrieve,
    notifyProviderExpiringAccounts,
    getPendientesReport,
    getDynamicSupportExpectationMessage,
    applyLabelToChat,
    removeLabelFromChat
};