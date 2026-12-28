const fs = require('fs');
const path = require('path');
const schedule = require('node-schedule');
const { handleAutoCobros } = require('./billingService');
const { getUpcomingExpirationsReport, notifyProviderExpiringAccounts } = require('./adminService');
const { shortenUrl } = require('./urlShortenerService');

const AUTO_COBROS_LAST_RUN_CONFIG_KEY = 'auto_cobros_last_run_date';
const BILLING_SENT_TODAY_FILE = path.join(__dirname, 'billing_sent_today.json');
const CATCHUP_CUTOFF_MINUTES = 18 * 60; // 6:00 PM Bogotá: evita cobros automáticos nocturnos
const CATCHUP_DELAY_MS = 20 * 1000; // Espera 20s tras ready para estabilizar sincronización inicial

let automationInitialized = false;
let cobrosJob = null;
let cobrosCatchupTimer = null;
let lastCobrosExecutionDate = null;
let isBotSleepingFn = () => false;

function formatBogotaDateStr(nowBogota) {
    const year = nowBogota.getFullYear();
    const month = String(nowBogota.getMonth() + 1).padStart(2, '0');
    const day = String(nowBogota.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

async function hasCobrosAlreadyRunToday(todayStr) {
    if (lastCobrosExecutionDate === todayStr) {
        return { alreadyRun: true, source: 'memory' };
    }

    try {
        const { pool } = require('./database');
        const [rows] = await pool.query(
            'SELECT cfg_value FROM system_configs WHERE cfg_key = ? LIMIT 1',
            [AUTO_COBROS_LAST_RUN_CONFIG_KEY]
        );
        if (rows && rows.length > 0 && String(rows[0].cfg_value || '').trim() === todayStr) {
            lastCobrosExecutionDate = todayStr;
            return { alreadyRun: true, source: 'db:system_configs' };
        }
    } catch (err) {
        console.warn('[AUTOMATION] Advertencia consultando system_configs para cobros:', err.message);
    }

    try {
        if (fs.existsSync(BILLING_SENT_TODAY_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(BILLING_SENT_TODAY_FILE, 'utf8'));
            if (parsed && parsed.date === todayStr && Array.isArray(parsed.phones) && parsed.phones.length > 0) {
                lastCobrosExecutionDate = todayStr;
                return { alreadyRun: true, source: 'file:billing_sent_today.json' };
            }
        }
    } catch (err) {
        console.warn('[AUTOMATION] Advertencia leyendo billing_sent_today.json:', err.message);
    }

    return { alreadyRun: false, source: null };
}

async function markCobrosExecutedToday(todayStr) {
    lastCobrosExecutionDate = todayStr;
    try {
        const { pool } = require('./database');
        await pool.query(
            'INSERT INTO system_configs (cfg_key, cfg_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE cfg_value = VALUES(cfg_value)',
            [AUTO_COBROS_LAST_RUN_CONFIG_KEY, todayStr]
        );
    } catch (err) {
        console.warn('[AUTOMATION] Advertencia guardando fecha de cobros en system_configs:', err.message);
    }
}

async function executeDailyCobros({ client, userStates, pendingConfirmations, groupId, isBotSleeping, cobrosInfo, reason = 'cron' }) {
    const { getNowInBogota } = require('./supportScheduleService');
    const todayStr = formatBogotaDateStr(getNowInBogota());

    if (typeof isBotSleeping === 'function' && isBotSleeping()) {
        console.log(`⏸️ [AUTOMATION] Bot en modo dormido (en pausa). Se omiten los cobros automáticos (${reason}) de hoy (${todayStr}).`);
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

    if (reason !== 'auto-resume') {
        const runCheck = await hasCobrosAlreadyRunToday(todayStr);
        if (runCheck.alreadyRun) {
            console.log(`[AUTOMATION] Los cobros de hoy (${todayStr}) ya fueron ejecutados previamente (${runCheck.source}).`);
            return;
        }
    }

    await markCobrosExecutedToday(todayStr);

    const triggerLabel = reason === 'auto-resume'
        ? `AUTO-RESUME tras reinicio (sin repetir ya cobrados)`
        : reason === 'catch-up'
            ? `CATCH-UP tras reinicio (hora programada ${cobrosInfo.timeStr})`
            : `${cobrosInfo.timeStr} (hora exacta de entrada ${cobrosInfo.openingTimeStr})`;
    console.log(`🚀 [${triggerLabel}] Iniciando proceso automático de cobros...`);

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
        console.error(`❌ Error en tarea automática de cobros (${triggerLabel}):`, err);
    }
}

/**
 * Programa dinámicamente la tarea de cobros para el día actual:
 * siempre exactamente 45 minutos después de la hora de entrada del soporte,
 * y dispara recuperación automática (catch-up) si el bot arranca después de esa hora sin haberlos ejecutado hoy.
 */
async function scheduleDailyCobros(client, userStates, pendingConfirmations, groupId, isBotSleeping = isBotSleepingFn) {
    try {
        const { getTodayAutoCobrosTime, getNowInBogota } = require('./supportScheduleService');
        const cobrosInfo = await getTodayAutoCobrosTime();
        
        console.log(`⏰ [AUTOMATION] Cobros automáticos para hoy calculados: ${cobrosInfo.timeStr} (Hora de entrada soporte: ${cobrosInfo.openingTimeStr}, rondas de ~30 min)`);

        if (cobrosJob) {
            cobrosJob.cancel();
            cobrosJob = null;
        }
        if (cobrosCatchupTimer) {
            clearTimeout(cobrosCatchupTimer);
            cobrosCatchupTimer = null;
        }

        // Programar cron para el minuto y hora calculados
        cobrosJob = schedule.scheduleJob(`${cobrosInfo.minute} ${cobrosInfo.hour} * * *`, async () => {
            await executeDailyCobros({
                client,
                userStates,
                pendingConfirmations,
                groupId,
                isBotSleeping,
                cobrosInfo,
                reason: 'cron'
            });
        });

        // Verificar si la hora de hoy ya pasó al iniciar y aún no se ejecutan los cobros
        const nowBogota = getNowInBogota();
        const todayStr = formatBogotaDateStr(nowBogota);
        const nowMinutes = nowBogota.getHours() * 60 + nowBogota.getMinutes();
        const targetMinutes = cobrosInfo.hour * 60 + cobrosInfo.minute;

        // 0. AUTO-RESUME: si un reinicio de PM2 cortó una corrida de cobros en curso hoy,
        // reanudar automáticamente respetando la pausa anti-ban pendiente (sin repetir los ya en billing_sent_today.json).
        try {
            const { getPendingBillingResumeState } = require('./billingService');
            const resumeState = getPendingBillingResumeState();
            if (resumeState && resumeState.active) {
                if (typeof isBotSleeping === 'function' && isBotSleeping()) {
                    console.log(`⏸️ [AUTOMATION] Corrida de cobros pendiente detectada (${todayStr}), pero el bot está en pausa.`);
                } else {
                    const waitSec = Math.round((resumeState.remainingWaitMs || 15000) / 1000);
                    console.log(`🔄 [AUTOMATION] Corrida de cobros interrumpida detectada (${todayStr}, enviados en tanda previa: ${resumeState.sentInRun || 0}). Reanudando automáticamente en ${waitSec}s (sin repetir ya cobrados)...`);
                    cobrosCatchupTimer = setTimeout(async () => {
                        cobrosCatchupTimer = null;
                        await executeDailyCobros({
                            client,
                            userStates,
                            pendingConfirmations,
                            groupId,
                            isBotSleeping,
                            cobrosInfo,
                            reason: 'auto-resume'
                        });
                    }, Math.max(15000, resumeState.remainingWaitMs || 15000));
                    return;
                }
            }
        } catch (resumeErr) {
            console.warn('[AUTOMATION] Error verificando auto-resume de cobros:', resumeErr.message);
        }

        if (nowMinutes >= targetMinutes && nowMinutes < CATCHUP_CUTOFF_MINUTES) {
            const runCheck = await hasCobrosAlreadyRunToday(todayStr);
            if (runCheck.alreadyRun) {
                console.log(`✅ [AUTOMATION] Cobros de hoy (${todayStr}) ya registrados (${runCheck.source}). No requiere catch-up.`);
            } else if (typeof isBotSleeping === 'function' && isBotSleeping()) {
                console.log(`⏸️ [AUTOMATION] Bot en pausa al iniciar; se omite catch-up de cobros de hoy (${todayStr}).`);
            } else {
                console.log(`⏳ [AUTOMATION] Hora de cobros (${cobrosInfo.timeStr}) ya pasó hoy (${todayStr}) sin ejecución previa. Programando catch-up en ${Math.round(CATCHUP_DELAY_MS / 1000)}s...`);
                cobrosCatchupTimer = setTimeout(async () => {
                    cobrosCatchupTimer = null;
                    await executeDailyCobros({
                        client,
                        userStates,
                        pendingConfirmations,
                        groupId,
                        isBotSleeping,
                        cobrosInfo,
                        reason: 'catch-up'
                    });
                }, CATCHUP_DELAY_MS);
            }
        }
    } catch (e) {
        console.error('❌ Error programando cobros dinámicos:', e.message);
    }
}

/**
 * Concilia órdenes web pendientes en Bold API que no recibieron webhook ni redirección.
 */
async function reconcilePendingBoldOrders() {
    if (!process.env.BOLD_IDENTITY_KEY) return;
    try {
        const { pool } = require('./database');
        const [pendingRows] = await pool.query(
            "SELECT order_id, payment_link FROM web_sales_pending WHERE payment_link IS NOT NULL AND payment_link != '' AND createdAt >= NOW() - INTERVAL 48 HOUR ORDER BY createdAt DESC LIMIT 20"
        );
        if (!pendingRows || pendingRows.length === 0) return;

        const port = process.env.PORT || 3000;
        const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));

        for (const row of pendingRows) {
            try {
                const res = await fetch(`http://127.0.0.1:${port}/api/bold/check-status/${encodeURIComponent(row.order_id)}`, {
                    method: 'GET',
                    headers: { 'Content-Type': 'application/json' }
                });
                if (res.ok) {
                    const data = await res.json();
                    if (data && data.status === 'APPROVED') {
                        console.log(`✅ [Bold Reconciler] Orden web pendiente ${row.order_id} (${row.payment_link}) conciliada y aprobada automáticamente.`);
                    }
                }
            } catch (orderErr) {
                console.warn(`[Bold Reconciler] Error conciliando orden ${row.order_id}:`, orderErr.message);
            }
        }
    } catch (err) {
        console.error('❌ [Bold Reconciler] Error consultando web_sales_pending:', err.message);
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

            // Notificamos al proveedor reutilizando el cruce contra account_renewals y fecha máxima en getUpcomingExpirationsReport
            await notifyProviderExpiringAccounts(client);

        } catch (err) {
            console.error('❌ Error en tarea automática de las 12:00 PM:', err);
        }
    });

    // 3. REENVÍO DE CÓDIGOS GMAIL AL GRUPO: Desactivado para evitar ruido en el grupo general (la consulta bajo demanda para clientes sigue activa).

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

    // 6. CONCILIACIÓN PERIÓDICA DE ÓRDENES WEB BOLD PENDIENTES (cada 5 minutos)
    schedule.scheduleJob('*/5 * * * *', async () => {
        await reconcilePendingBoldOrders();
    });

    console.log('✅ [AUTOMATION] Tareas programadas con éxito.');
}

module.exports = {
    initDailyAutomation,
    scheduleDailyCobros,
    reconcilePendingBoldOrders
};