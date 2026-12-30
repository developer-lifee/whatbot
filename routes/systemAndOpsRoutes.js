/**
 * Rutas de salud del sistema, puente Baileys línea 310 y renovación OneDrive.
 * Extraídas de index.js siguiendo el patrón Strangler Fig.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const express = require('express');

const ROOT_DIR = path.resolve(__dirname, '..');

function registerSystemAndOpsRoutes(app, ctx = {}) {
    const {
        getClient,
        getCurrentWhatsappStatus,
        getLatestQrCode,
        isAdminAuthorized,
        userStates,
        saveUserStates
    } = ctx;
    void fs; void path; void os; void ROOT_DIR; void getClient;

app.get('/api/admin/system-health', async (req, res) => {
    try {
        const { getOneDriveHealth } = require('../apiService');
        const { getOneDriveTokenInfo } = require('../oneDriveAuthService');
        const health = getOneDriveHealth();
        const tokenInfo = getOneDriveTokenInfo();
        let waStatusLive = (typeof getCurrentWhatsappStatus() !== 'undefined' && getCurrentWhatsappStatus()) ? getCurrentWhatsappStatus() : 'DISCONNECTED';
        if (IS_API_ONLY) {
            try {
                const bridgeHealth = await callWorkerBridge('/internal/wa/health', null, 2500);
                waStatusLive = bridgeHealth.state || bridgeHealth.status || 'DISCONNECTED';
            } catch {
                waStatusLive = 'RESTARTING';
            }
        }
        res.json({
            success: true,
            timestamp: new Date().toISOString(),
            architecture: { decoupled: IS_API_ONLY || IS_WORKER_ONLY, processRole: PROCESS_ROLE },
            oneDrive: {
                ...health,
                ...tokenInfo
            },
            whatsapp: {
                status: waStatusLive,
                isConnected: waStatusLive === 'CONNECTED',
                hasQr: (typeof getLatestQrCode() !== 'undefined') && Boolean(getLatestQrCode()),
                sessionBackupAt: (typeof getSessionBackupMeta === 'function' && getSessionBackupMeta()?.savedAt) || null
            },
            agyCli: {
                installed: true,
                path: '/usr/local/bin/agy'
            }
        });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// Proxy ligero hacia worker Baileys de la línea 310 (127.0.0.1:3005)
app.get('/api/admin/baileys-310/status', async (req, res) => {
    try {
        const r = await fetch('http://127.0.0.1:3005/status', { signal: AbortSignal.timeout(4000) });
        const d = await r.json();
        res.json(d);
    } catch (e) {
        res.status(503).json({ success: false, status: 'OFFLINE', error: e.message });
    }
});

app.get('/api/admin/baileys-310/qr', async (req, res) => {
    const pass = String(req.query.password || req.headers['x-admin-password'] || '').trim();
    if (!isAdminAuthorized(req)) {
        return res.status(401).send('Unauthorized');
    }
    try {
        const r = await fetch('http://127.0.0.1:3005/qr', { signal: AbortSignal.timeout(4000) });
        const html = await r.text();
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(html);
    } catch (e) {
        res.status(503).send(`<h3>Worker Baileys 310 no disponible: ${e.message}</h3>`);
    }
});

app.post('/internal/baileys-310/mark-ticket', express.json(), (req, res) => {
    try {
        const { phone, jid, lastMessage, name, state } = req.body || {};
        const key = String(jid || (phone ? `${String(phone).replace(/\D/g, '')}@c.us` : '')).trim();
        if (!key) return res.status(400).json({ success: false, message: 'phone o jid requerido' });
        const prev = userStates.get(key) || {};
        const nextState = {
            ...prev,
            realPhone: phone ? String(phone).replace(/\D/g, '') : prev.realPhone,
            nombre: name || prev.nombre,
            sourceLine: '310',
            lastMessage: lastMessage ? String(lastMessage).slice(0, 500) : prev.lastMessage,
            lastMessageTime: Date.now()
        };
        if (state === 'waiting_human') {
            nextState.state = 'waiting_human';
            nextState.waiting_human_mode = prev.waiting_human_mode || 'bot';
            if (!nextState.clientWaitingSince) nextState.clientWaitingSince = Date.now();
        } else if (!nextState.state) {
            nextState.state = 'bot_active';
        }
        userStates.set(key, nextState);
        if (typeof saveUserStates === 'function') saveUserStates();
        res.json({ success: true, key, sourceLine: '310' });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/admin/onedrive/renew', async (req, res) => {
    try {
        const { startOneDriveRenewal } = require('../oneDriveAuthService');
        let codeInfo = null;

        startOneDriveRenewal(async (info) => {
            codeInfo = info;
            const activeClient = getClient() || (typeof global !== 'undefined' ? global.client : null);
            if (activeClient) {
                const alertMsg = `🔗 *VINCULACIÓN ONEDRIVE SOLICITADA DESDE PANEL WEB*\n\n` +
                    `1️⃣ Abre este enlace:\n👉 ${info.verificationUri}\n\n` +
                    `2️⃣ Introduce este código:\n👉 *${info.userCode}*`;
                for (const gid of ['120363102144405222@g.us', '120363427163636523@g.us']) {
                    activeClient.sendMessage(gid, alertMsg).catch(() => {});
                }
            }
        }).catch(err => {
            console.error('[Web Admin] Error en renovación OneDrive:', err.message);
        });

        let elapsed = 0;
        while (!codeInfo && elapsed < 4000) {
            await new Promise(r => setTimeout(r, 200));
            elapsed += 200;
        }

        if (codeInfo) {
            res.json({ success: true, ...codeInfo });
        } else {
            res.json({ success: true, message: "Proceso de renovación iniciado. Revisa los logs o WhatsApp." });
        }
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});
}

module.exports = {
    registerSystemAndOpsRoutes
};
