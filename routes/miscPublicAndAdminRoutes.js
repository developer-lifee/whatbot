/**
 * Últimas 3 rutas HTTP sueltas (/, /api/admin/clients, /l/:code).
 * Extraídas de index.js para dejar 0 rutas inline en el monolito.
 */
const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');

function registerMiscPublicAndAdminRoutes(app) {
app.get('/', (req, res) => {
    res.send('Hola, mundo! This is Sheerit Whatbot Express Server.');
});

app.get('/api/admin/clients', async (req, res) => {
    const localCachePath = path.join(ROOT_DIR, 'excel_cache.json');
    const readClientsFallback = () => {
        if (!fs.existsSync(localCachePath)) return null;
        try {
            const parsed = JSON.parse(fs.readFileSync(localCachePath, 'utf8'));
            return Array.isArray(parsed) ? parsed : null;
        } catch (_) {
            return null;
        }
    };
    try {
        const { fetchCustomersData } = require('../apiService');
        const force = req.query.force === 'true';
        let timeoutId;
        const clients = await Promise.race([
            fetchCustomersData(3, 2000, force),
            new Promise((_, reject) => {
                timeoutId = setTimeout(() => reject(new Error('Timeout consultando clientes (5000ms)')), 5000);
            })
        ]);
        clearTimeout(timeoutId);
        res.json(clients);
    } catch (e) {
        const fallback = readClientsFallback();
        if (fallback) {
            console.warn(`[Admin Clients] Sirviendo excel_cache.json por fallback (${e.message})`);
            return res.json(fallback);
        }
        res.status(500).json({ error: e.message });
    }
});

app.get('/l/:code', (req, res) => {
    try {
        const { getUrlRecord, recordShortUrlHit } = require('../urlShortenerService');
        const { parseDeviceLabelFromUserAgent } = require('../deviceLimitService');
        const rec = getUrlRecord(req.params.code);
        if (rec && rec.targetUrl) {
            const rawIp = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').toString();
            const clientIp = rawIp.split(',')[0].replace('::ffff:', '').trim();
            const deviceLabel = parseDeviceLabelFromUserAgent(req.headers['user-agent'] || '') || 'Navegador';
            recordShortUrlHit(req.params.code, { ip: clientIp, deviceLabel });

            if (rec.meta && rec.meta.phone) {
                const { pool } = require('../database');
                pool.query(
                    `INSERT INTO client_2fa_logs (phone, client_name, platform, account_email, request_source, status, code_or_link, message) VALUES (?, '', ?, ?, 'web_link', 'link_opened', ?, ?)`,
                    [
                        String(rec.meta.phone).replace(/\D/g, ''),
                        String(rec.meta.platform || '').toUpperCase(),
                        String(rec.meta.accountEmail || ''),
                        `/l/${req.params.code}`,
                        `Enlace abierto en ${deviceLabel} (IP: ${clientIp})`
                    ]
                ).catch(() => {});
            }

            return res.redirect(302, rec.targetUrl);
        }
        return res.status(404).send('Enlace no encontrado o expirado');
    } catch (err) {
        console.error('[urlShortener] Error en redirección:', err.message);
        return res.status(500).send('Error interno del servidor');
    }
});
}

module.exports = {
    registerMiscPublicAndAdminRoutes
};
