/**
 * Rutas de control, diagnóstico, SSE y vinculación de la sesión WhatsApp principal.
 * Extraídas de index.js siguiendo el patrón Strangler Fig.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');

const ROOT_DIR = path.resolve(__dirname, '..');

function registerWhatsappControlRoutes(app, ctx = {}) {
    const {
        getClient,
        isAdminAuthorized,
        getCurrentWhatsappStatus,
        setCurrentWhatsappStatus,
        getLatestQrCode,
        setLatestQrCode,
        getLatestQrDataUrl,
        getLatestPairingCode,
        setLatestPairingCode,
        addSseClient,
        removeSseClient,
        broadcastSseEvent,
        getSessionBackupRoot,
        getExplicitLogoutFlag,
        userStates
    } = ctx;

app.get('/api/whatsapp/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
        status: getCurrentWhatsappStatus(),
        qr: getLatestQrCode(),
        qrDataUrl: getLatestQrCode() ? getLatestQrDataUrl() : null,
        pairingCode: getLatestPairingCode()
    });
});

app.get('/api/whatsapp/debug', async (req, res) => {
    try {
        if (!getClient()) return res.json({ error: 'No client' });
        let pupInfo = null;
        if (getClient().pupPage) {
            pupInfo = await getClient().pupPage.evaluate(() => {
                let modalDismissed = false;
                // Buscar y hacer clic en botones de modales como "Continuar", "Aceptar", etc.
                const buttons = Array.from(document.querySelectorAll('button, div[role="button"]'));
                const continueBtn = buttons.find(b => b.innerText && (
                    b.innerText.toLowerCase().includes('continuar') || 
                    b.innerText.toLowerCase().includes('aceptar') ||
                    b.innerText.toLowerCase().includes('entendido')
                ));
                if (continueBtn) {
                    continueBtn.click();
                    modalDismissed = true;
                }

                return {
                    url: window.location.href,
                    hasStore: typeof window.Store !== 'undefined',
                    hasWWebJS: typeof window.WWebJS !== 'undefined',
                    hasConn: typeof window.Store !== 'undefined' && !!window.Store.Conn,
                    hasUser: typeof window.Store !== 'undefined' && !!window.Store.User,
                    userWid: typeof window.Store !== 'undefined' && window.Store.User ? (
                        (typeof window.Store.User.getMaybeMePnUser === 'function' && window.Store.User.getMaybeMePnUser()) ||
                        (typeof window.Store.User.getMaybeMeLidUser === 'function' && window.Store.User.getMaybeMeLidUser()) ||
                        null
                    ) : null,
                    modalDismissed,
                    bodyText: (document.body ? document.body.innerText : '').slice(0, 1000)
                };
            }).catch(e => ({ evalError: e.message }));
        }
        res.json({
            status: getCurrentWhatsappStatus(),
            hasPupPage: !!getClient().pupPage,
            pupInfo
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/whatsapp/screenshot', async (req, res) => {
    try {
        if (!getClient()|| !getClient().pupPage) return res.status(503).send('No pupPage');
        const buffer = await getClient().pupPage.screenshot();
        res.setHeader('Content-Type', 'image/png');
        res.send(buffer);
    } catch (err) {
        res.status(500).send(err.message);
    }
});







app.post('/api/whatsapp/sync', async (req, res) => {
    try {
        if (!getClient()|| !getClient().pupPage) return res.status(503).json({ success: false, error: 'No pupPage' });
        const ready = await ensureClientReady();
        res.json({ success: true, ready, status: getCurrentWhatsappStatus(), info: getClient().info ? getClient().info.wid : null });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.all('/api/whatsapp/scan-unread', async (req, res) => {
    try {
        if (!getClient()|| !getClient().info) {
            await ensureClientReady();
        }
        const { processPendingChats } = require('../adminService');
        const count = await processPendingChats(client, userStates, processIncomingMessage, true);
        res.json({ success: true, processedCount: count, status: getCurrentWhatsappStatus() });
    } catch (err) {
        console.error('Error al forzar escaneo de no leídos:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/whatsapp/eval', express.json(), async (req, res) => {
    try {
        if (!getClient()|| !getClient().pupPage) return res.status(503).json({ error: 'No pupPage' });
        const { code } = req.body;
        const result = await getClient().pupPage.evaluate(async (codeStr) => {
            try {
                const evaluated = await eval(codeStr);
                return { ok: true, val: evaluated };
            } catch (err) {
                return { ok: false, err: err.message, stack: err.stack };
            }
        }, code);
        res.json(result);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/whatsapp/node-eval', express.json(), async (req, res) => {
    try {
        const { code } = req.body;
        const fn = new Function('client', 'userStates', 'processIncomingMessage', 'require', code);
        const result = await fn(client, userStates, processIncomingMessage, require);
        res.json({ ok: true, val: result });
    } catch (e) {
        res.status(500).json({ ok: false, err: e.message, stack: e.stack });
    }
});

app.get('/api/whatsapp/status-stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.flushHeaders();

    const initialState = {
        status: getCurrentWhatsappStatus(),
        qr: getLatestQrCode(),
        qrDataUrl: getLatestQrCode() ? getLatestQrDataUrl() : null,
        pairingCode: getLatestPairingCode()
    };
    res.write(`event: status\n`);
    res.write(`data: ${JSON.stringify(initialState)}\n\n`);

    addSseClient(res);

    req.on('close', () => {
        removeSseClient(res);
    });
});

app.post('/api/whatsapp/request-pairing-code', express.json(), async (req, res) => {
    try {
        const { phone, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Contraseña incorrecta' });
        if (!phone) return res.status(400).json({ success: false, message: 'Falta el número de teléfono' });

        let cleanPhone = phone.replace(/\D/g, '');
        // Si es número celular colombiano de 10 dígitos (empieza por 3), anteponer prefijo internacional 57
        if (cleanPhone.length === 10 && cleanPhone.startsWith('3')) {
            cleanPhone = '57' + cleanPhone;
        }

        if (!getClient()) {
            return res.status(503).json({ success: false, message: 'El cliente de WhatsApp no está inicializado' });
        }

        if (!getClient().pupPage || (getCurrentWhatsappStatus() !== 'QR_READY' && !getLatestQrCode())) {
            return res.status(409).json({
                success: false,
                error: 'WhatsApp Web aún está cargando la pantalla de inicio de sesión. Espera unos segundos hasta que aparezca el código QR antes de solicitar el código de vinculación.'
            });
        }

        console.log(`[Pairing Code] Solicitando código de vinculación para: ${cleanPhone}`);
        setCurrentWhatsappStatus('CONNECTING');
        broadcastSseEvent('status', { status: getCurrentWhatsappStatus() });

    try {
        const { startObservabilityMonitor } = require('../services/observabilityService');
        startObservabilityMonitor(() => client);
    } catch (obsInitErr) {
        console.warn('[Observability] No se pudo iniciar monitor:', obsInitErr.message);
    }
    try {
        const { startReceiptCollectorCron } = require('../services/gmailReceiptCollectorService');
        startReceiptCollectorCron();
    } catch (rcInitErr) {
        console.warn('[ReceiptCollector] No se pudo iniciar cron:', rcInitErr.message);
    }
    try {
        const { startWeeklyCroCron } = require('../services/croWeeklyReportService');
        startWeeklyCroCron(pool, () => global.getClient() || client);
    } catch (croInitErr) {
        console.warn('[CRO Cron] No se pudo iniciar cron:', croInitErr.message);
    }

        const code = await getClient().requestPairingCode(cleanPhone);
        if (code) {
            setLatestPairingCode(code);
            setLatestQrCode(null);
            setCurrentWhatsappStatus('PAIRING_CODE_READY');
            broadcastSseEvent('status', { status: getCurrentWhatsappStatus(), pairingCode: code });
            return res.json({ success: true, pairingCode: code });
        }

        res.json({ success: true, message: 'Solicitud enviada al servidor de WhatsApp...' });
    } catch (e) {
        let errStr = e.message || String(e);
        let serialized = '';
        try { serialized = JSON.stringify(e); } catch (_) {}
        if (errStr.includes('56367') || errStr.includes('Invariant Violation') || errStr.includes("reading 'evaluate'")) {
            errStr = 'WhatsApp Web aún no está listo para generar código por teléfono (error interno #56367). Espera unos segundos a que aparezca el código QR y vincula escaneando el QR.';
        } else if (errStr === 't' || serialized.includes('rate-overlimit') || serialized.includes('429') || e.name === 'CompanionHelloError') {
            errStr = 'WhatsApp limitó temporalmente las solicitudes para este número (Demasiados intentos seguidos / Límite 429). Espera 3-5 minutos o vincula escaneando el código QR.';
        }
        console.error('Error al solicitar código de vinculación:', errStr);
        res.status(500).json({ success: false, error: errStr });
    }
});

app.post('/api/whatsapp/restart', express.json(), async (req, res) => {
    try {
        const { password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Contraseña incorrecta' });

        console.log('🔄 Reinicio del bot solicitado desde la interfaz web...');
        res.json({ success: true, message: 'Reiniciando el bot para regenerar el código QR...' });

        setTimeout(() => {
            process.exit(1);
        }, 1000);
    } catch (e) {
        console.error('Error al procesar reinicio del bot:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/whatsapp/reset-session', express.json(), async (req, res) => {
    try {
        const { password } = req.body || {};
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Contraseña incorrecta' });

        console.log('🔄 [WhatsApp Reset] Desvinculando y respaldando sesión anterior...');
        try {
            fs.mkdirSync(getSessionBackupRoot(), { recursive: true });
            fs.writeFileSync(getExplicitLogoutFlag(), JSON.stringify({ at: Date.now(), reason: 'admin_reset_session' }, null, 2));
        } catch (_) {}
        if (getClient()) {
            await Promise.race([
                getClient().logout().catch(() => {}),
                new Promise(resolve => setTimeout(resolve, 2500))
            ]);
            await Promise.race([
                getClient().destroy().catch(() => {}),
                new Promise(resolve => setTimeout(resolve, 2000))
            ]);
        }

        const authDir = path.join(ROOT_DIR, 'wwebjs_auth');
        if (fs.existsSync(authDir)) {
            const backupDir = path.join(ROOT_DIR, `wwebjs_auth_backup_${Date.now()}`);
            try {
                fs.renameSync(authDir, backupDir);
                console.log(`✅ [WhatsApp Reset] Sesión anterior respaldada en ${backupDir}`);
            } catch (mvErr) {
                console.warn('⚠️ [WhatsApp Reset] No se pudo renombrar wwebjs_auth:', mvErr.message);
                fs.rmSync(authDir, { recursive: true, force: true });
            }
        }

        setCurrentWhatsappStatus('DISCONNECTED');
        setLatestQrCode(null);
        setLatestPairingCode(null);
        broadcastSseEvent('status', { status: 'DISCONNECTED', qr: null, pairingCode: null });

        res.json({
            success: true,
            message: 'Sesión anterior respaldada y desvinculada. Reiniciando para generar un nuevo QR / código de vinculación...'
        });

        setTimeout(() => {
            process.exit(1);
        }, 1000);
    } catch (e) {
        console.error('Error al resetear sesión de WhatsApp:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});
}

module.exports = {
    registerWhatsappControlRoutes
};
