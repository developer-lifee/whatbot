const schedule = require('node-schedule');
const { handleAutoCobros } = require('./billingService');
const { getUpcomingExpirationsReport, notifyProviderExpiringAccounts } = require('./adminService');
const { shortenUrl } = require('./urlShortenerService');

let automationInitialized = false;
let cobrosJob = null;
let lastCobrosExecutionDate = null;
let isBotSleepingFn = () => false;

/**
 * Programa dinámicamente la tarea de cobros para el día actual:
 * siempre exactamente 45 minutos después de la hora de entrada del soporte.
 */
async function scheduleDailyCobros(client, userStates, pendingConfirmations, groupId, isBotSleeping = isBotSleepingFn) {
    try {
        const { getTodayAutoCobrosTime, getNowInBogota } = require('./supportScheduleService');
        const cobrosInfo = await getTodayAutoCobrosTime();
        
        console.log(`⏰ [AUTOMATION] Cobros automáticos para hoy calculados: ${cobrosInfo.timeStr} (Hora de entrada soporte: ${cobrosInfo.openingTimeStr} + 45 min)`);

        if (cobrosJob) {
            cobrosJob.cancel();
            cobrosJob = null;
        }

        // Programar cron para el minuto y hora calculados
        cobrosJob = schedule.scheduleJob(`${cobrosInfo.minute} ${cobrosInfo.hour} * * *`, async () => {
            const todayStr = getNowInBogota().toISOString().split('T')[0];

            if (typeof isBotSleeping === 'function' && isBotSleeping()) {
                console.log(`⏸️ [AUTOMATION] Bot en modo dormido (en pausa). Se omiten los cobros automáticos de hoy (${todayStr}).`);
                try {
                    const chat = await client.getChatById(groupId);
                    if (chat) {
                        await chat.sendMessage('😴 *COBROS AUTOMÁTICOS OMITIDOS*\n\nEl bot se encuentra en estado *EN PAUSA (DORMIDO)*, por lo que no se enviaron los cobros automáticos programados para hoy.');
                    }
                } catch (e) {
                    console.error('Error notificando omisión de cobros al grupo admin:', e.message);
                }
                return;
            }

            if (lastCobrosExecutionDate === todayStr) {
                console.log(`[AUTOMATION] Los cobros de hoy (${todayStr}) ya fueron ejecutados previamente.`);
                return;
            }
            lastCobrosExecutionDate = todayStr;

            console.log(`🚀 [${cobrosInfo.timeStr}] Iniciando proceso automático de cobros (45 min después de entrada ${cobrosInfo.openingTimeStr})...`);
            try {
                const fakeMessage = {
                    from: groupId,
                    body: '@bot cobros automáticos',
                    isScheduledCron: true,
                    _client: client,
                    reply: async (text) => {
                        try {
                            const chat = await client.getChatById(groupId);
                            if (chat) await chat.sendMessage(text);
                        } catch (e) {
                            console.error('Error enviando reporte de cobros al grupo:', e.message);
                        }
                    }
                };
                
                await handleAutoCobros(fakeMessage, groupId, userStates, pendingConfirmations, client);
            } catch (err) {
                console.error(`❌ Error en tarea automática de cobros (${cobrosInfo.timeStr}):`, err);
            }
        });
    } catch (e) {
        console.error('❌ Error programando cobros dinámicos:', e.message);
    }
}

/**
 * Inicializa las tareas automáticas del día.
 * @param {object} client - El cliente de WhatsApp.
 * @param {Map} userStates - Los estados actuales de los usuarios.
 * @param {Map} pendingConfirmations - Las confirmaciones de cobro pendientes.
 * @param {string} groupId - El ID del grupo de administración para reportes.
 * @param {Function} [isBotSleeping] - Getter que indica si el bot está en modo dormido (pausado).
 */
function initDailyAutomation(client, userStates, pendingConfirmations, groupId, isBotSleeping) {
    if (typeof isBotSleeping === 'function') {
        isBotSleepingFn = isBotSleeping;
    }

    if (automationInitialized) {
        console.log('⏰ [AUTOMATION] Tareas ya inicializadas previamente. Ignorando reprogramación.');
        return;
    }
    automationInitialized = true;
    
    console.log('⏰ [AUTOMATION] Inicializando tareas automáticas diarias...');

    // Inicializar el gestor de mensajes programados
    try {
        const { initScheduledMessages } = require('./scheduledMessageService');
        initScheduledMessages(client);
    } catch (e) {
        console.error('❌ Error inicializando gestor de mensajes programados:', e.message);
    }

    // 1. COBROS AUTOMÁTICOS DINÁMICOS (Siempre media hora después de la hora de entrada)
    scheduleDailyCobros(client, userStates, pendingConfirmations, groupId, isBotSleepingFn);

    // Recalcular y reprogramar los cobros cada día a las 00:05 AM (Bogotá) según la entrada de ese día
    schedule.scheduleJob('5 0 * * *', async () => {
        console.log('🔄 [AUTOMATION] Recalculando hora dinámica de cobros para el nuevo día...');
        await scheduleDailyCobros(client, userStates, pendingConfirmations, groupId, isBotSleepingFn);
    });

    // 2. REPORTE DE VENCIMIENTOS (12:00 PM)
    // Se ejecuta de Lunes a Domingo a las 12:00 PM (Mediodía)
    schedule.scheduleJob('0 12 * * *', async () => {
        console.log('🚀 [12:00 PM] Generando reporte de vencimientos próximos...');
        try {
            const report = await getUpcomingExpirationsReport();
            const chat = await client.getChatById(groupId);
            if (chat) {
                await chat.sendMessage(`🤖 *REPORTE AUTOMÁTICO DE LAS 12:00 PM (MEDIODÍA)*\n\n${report}`);
            }
            
            // Notificamos al proveedor de forma automática
            await notifyProviderExpiringAccounts(client);
            
        } catch (err) {
            console.error('❌ Error en tarea automática de las 12:00 PM:', err);
        }
    });

    // 3. REENVÍO DE CÓDIGOS GMAIL (Cada 2 minutos)
    const sentGroupCodeIds = new Set();
    schedule.scheduleJob('*/2 * * * *', async () => {
        try {
            const { findRecentCodes } = require('./gmailService');
            const codes = await findRecentCodes('jordimemesmomazosdick@gmail.com', 3); // Buscar de los últimos 3 min
            
            if (codes.length > 0) {
                const chat = await client.getChatById(groupId);
                for (const c of codes) {
                    const uniqueKey = c.id || `${c.subject}_${c.code || ''}_${c.link || ''}`;
                    if (sentGroupCodeIds.has(uniqueKey)) continue;
                    sentGroupCodeIds.add(uniqueKey);
                    if (sentGroupCodeIds.size > 200) {
                        const first = sentGroupCodeIds.values().next().value;
                        sentGroupCodeIds.delete(first);
                    }

                    let message = `📧 *CÓDIGO DETECTADO EN GMAIL*\n\n*Asunto:* ${c.subject}\n*Código:* ${c.code || (c.link ? 'No requerido (Acceso por Enlace)' : 'No detectado en snippet')}`;
                    if (c.link) {
                        const shortLink = await shortenUrl(c.link);
                        message += `\n*Enlace de acceso:* ${shortLink}`;
                    }
                    message += `\n*Detalle:* ${c.snippet}...\n*Recibido hace:* ${c.time} min`;
                    await chat.sendMessage(message);
                }
            }
        } catch (err) {
            console.error('❌ Error en tarea de reenvío de códigos:', err);
        }
    });

    // 4. VERIFICACIÓN DE COBERTURA DE HORARIOS (6:00 PM)
    schedule.scheduleJob('0 18 * * *', async () => {
        console.log('🚀 [18:00 PM] Iniciando verificación de cobertura de horarios...');
        try {
            const { checkUpcomingDayCoverage } = require('./supportScheduleService');
            await checkUpcomingDayCoverage(client, groupId);
        } catch (err) {
            console.error('❌ Error en tarea de cobertura de horarios:', err);
        }
    });

    // 5. COBROS AUTOMÁTICOS BOT SAAS (/mi-bot) (10:00 AM)
    schedule.scheduleJob('0 10 * * *', async () => {
        console.log('🚀 [10:00 AM] Verificando vencimientos de clientes Bot SaaS (/mi-bot)...');
        try {
            const { runSaasBillingCheck } = require('./services/saasBotManager');
            await runSaasBillingCheck(client);
        } catch (err) {
            console.error('❌ Error en tarea de cobros Bot SaaS:', err.message);
        }
    });

    console.log('✅ [AUTOMATION] Tareas programadas con éxito.');
}

module.exports = {
    initDailyAutomation,
    scheduleDailyCobros
};