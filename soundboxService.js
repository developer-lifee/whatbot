const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { EventEmitter } = require('events');
const { execFile } = require('child_process');
const router = express.Router();
const QRCode = require('qrcode');
const { google } = require('googleapis');
const { pool } = require('./database');
const { getOAuth2Client, clearCachedClient } = require('./googleAuthService');

const PAYMENT_EMAIL = 'jordimemesmomazosdick@gmail.com';
let pollerStarted = false;
const lastSeenGmailIdByEmail = new Map();
const lastTelemetryLogByImei = new Map();
const soundboxEvents = new EventEmitter();
soundboxEvents.setMaxListeners(200);
const pendingDiagJobs = new Map();
const diagResults = new Map();

let powerSaveColumnPromise = null;
function ensurePowerSaveColumn() {
    if (!powerSaveColumnPromise) {
        powerSaveColumnPromise = pool.query(
            'ALTER TABLE soundbox_terminals ADD COLUMN power_save TINYINT(1) NOT NULL DEFAULT 0'
        ).catch(err => {
            if (err && (err.errno === 1060 || err.code === 'ER_DUP_FIELDNAME')) return;
            console.error('[Soundbox Migration Error]:', err.message);
            powerSaveColumnPromise = null;
        });
    }
    return powerSaveColumnPromise;
}
ensurePowerSaveColumn();

let backupTablePromise = null;
function ensureBackupTable() {
    if (!backupTablePromise) {
        backupTablePromise = pool.query(
            `CREATE TABLE IF NOT EXISTS soundbox_terminal_backups (
                id INT AUTO_INCREMENT PRIMARY KEY,
                imei VARCHAR(32) NOT NULL,
                business_name VARCHAR(255) NOT NULL DEFAULT '',
                phone_key VARCHAR(128) NOT NULL DEFAULT '',
                qr_data TEXT,
                gmail_email VARCHAR(255) NOT NULL DEFAULT '',
                power_save TINYINT(1) NOT NULL DEFAULT 0,
                reason VARCHAR(64) NOT NULL DEFAULT 'reset',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                INDEX idx_imei_created (imei, created_at)
            )`
        ).catch(err => {
            console.error('[Soundbox Backup Table Error]:', err.message);
            backupTablePromise = null;
        });
    }
    return backupTablePromise;
}
ensureBackupTable();

function formatBogotaHHMM(dt) {
    if (!dt) return '';
    try {
        const d = dt instanceof Date ? dt : new Date(dt);
        if (Number.isNaN(d.getTime())) return '';
        return new Intl.DateTimeFormat('es-CO', {
            timeZone: 'America/Bogota',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
            hourCycle: 'h23'
        }).format(d);
    } catch (_) {
        return '';
    }
}

function emitTerminalEvent(imei, reason = 'update') {
    const clean = String(imei || '').trim();
    if (!clean) return;
    soundboxEvents.emit(`terminal:${clean}`, { reason, ts: Date.now() });
}

function parseVerTuple(v) {
    return String(v || '')
        .split('.')
        .slice(0, 3)
        .map(p => {
            const m = String(p).match(/^(\d+)/);
            return m ? parseInt(m[1], 10) : 0;
        })
        .concat([0, 0, 0])
        .slice(0, 3);
}

function isNewerVersion(remoteVer, localVer) {
    if (!remoteVer) return false;
    const r = parseVerTuple(remoteVer);
    const l = parseVerTuple(localVer);
    for (let i = 0; i < 3; i++) {
        if (r[i] !== l[i]) return r[i] > l[i];
    }
    return false;
}

function computeConfigHash(isConfigured, businessName, phoneKey, qrStr) {
    const raw = [
        isConfigured ? '1' : '0',
        businessName || '',
        phoneKey || '',
        qrStr.length,
        qrStr.slice(-16)
    ].join('|');
    return crypto.createHash('md5').update(raw).digest('hex').slice(0, 12);
}

function createGmailOAuthClient() {
    const credFile = fs.existsSync(path.join(__dirname, 'credentials_pagos.json'))
        ? path.join(__dirname, 'credentials_pagos.json')
        : path.join(__dirname, 'credentials.json');

    if (!fs.existsSync(credFile)) {
        throw new Error('No se encontraron las credenciales de Google API en el servidor.');
    }
    const credentials = JSON.parse(fs.readFileSync(credFile, 'utf8'));
    const { client_secret, client_id, redirect_uris } = credentials.installed || credentials.web;
    const redirectUri = redirect_uris ? redirect_uris[0] : 'urn:ietf:wg:oauth:2.0:oob';
    return new google.auth.OAuth2(client_id, client_secret, redirectUri);
}

function parseEmvcoTlv(str) {
    const out = [];
    if (typeof str !== 'string') return out;
    let i = 0;
    while (i + 4 <= str.length) {
        const tag = str.slice(i, i + 2);
        const lenStr = str.slice(i + 2, i + 4);
        if (!/^\d{2}$/.test(lenStr)) break;
        const len = parseInt(lenStr, 10);
        if (Number.isNaN(len) || len <= 0 || i + 4 + len > str.length) break;
        const val = str.slice(i + 4, i + 4 + len);
        out.push({ tag, val });
        i += 4 + len;
    }
    return out;
}

function extractEmvcoMetadata(qrData) {
    const tags = parseEmvcoTlv(String(qrData || '').trim());
    let merchantName = '';
    let key = '';

    for (const { tag, val } of tags) {
        if (tag === '59' && !merchantName) {
            merchantName = val.trim();
        }
    }

    // 1. Scan Tags 26-48 for key templates (.LLA, NEQUI, BREB, BANREP, ACH, CRB)
    for (const { tag, val } of tags) {
        const num = parseInt(tag, 10);
        if (num >= 26 && num <= 48) {
            const sub = parseEmvcoTlv(val);
            if (sub.length === 0) continue;
            const gui = (sub.find(s => s.tag === '00')?.val || '').toUpperCase();
            if (/\.LLA|NEQUI|BREB|BANREP|ACH|CRB/.test(gui)) {
                const candidate = sub.find(s => s.tag !== '00' && s.val.trim().length > 0);
                if (candidate) {
                    key = candidate.val.trim();
                    break;
                }
            }
        }
    }

    // 2. Fallback: Tag 50 with .CU
    if (!key) {
        const tag50 = tags.find(t => t.tag === '50');
        if (tag50) {
            const sub = parseEmvcoTlv(tag50.val);
            const gui = (sub.find(s => s.tag === '00')?.val || '').toUpperCase();
            if (gui.includes('.CU')) {
                const sub01 = sub.find(s => s.tag === '01');
                if (sub01 && sub01.val.trim()) key = sub01.val.trim();
            }
        }
    }

    // 3. Second fallback: any Tag 26-48 with nested non-00 subtag value length >= 5
    if (!key) {
        for (const { tag, val } of tags) {
            const num = parseInt(tag, 10);
            if (num >= 26 && num <= 48) {
                const sub = parseEmvcoTlv(val);
                const candidate = sub.find(s => s.tag !== '00' && s.val.trim().length >= 5);
                if (candidate) {
                    key = candidate.val.trim();
                    break;
                }
            }
        }
    }

    return { key, merchantName };
}

function encodeQrToHexRows(text) {
    if (!text) return { size: 0, rows: [] };
    try {
        const qr = QRCode.create(String(text), { errorCorrectionLevel: 'L' });
        const size = qr.modules.size;
        const data = qr.modules.data;
        const rows = [];
        for (let y = 0; y < size; y++) {
            let hex = '';
            let nibble = 0;
            let bitCount = 0;
            for (let x = 0; x < size; x++) {
                nibble = (nibble << 1) | (data[y * size + x] ? 1 : 0);
                bitCount++;
                if (bitCount === 4) {
                    hex += nibble.toString(16);
                    nibble = 0;
                    bitCount = 0;
                }
            }
            if (bitCount > 0) {
                nibble <<= (4 - bitCount);
                hex += nibble.toString(16);
            }
            rows.push(hex);
        }
        return { size, rows };
    } catch (e) {
        console.error('[Soundbox QR Encode Error]:', e.message);
        return { size: 0, rows: [] };
    }
}

const FIRMWARE_FILE_PATH = '/var/www/sheerit.com.co/soundbox/main.py';
const FIRMWARE_PUBLIC_URL = 'https://sheerit.co/soundbox/main.py';

function getLatestFirmwareInfo() {
    try {
        if (!fs.existsSync(FIRMWARE_FILE_PATH)) {
            return { fw_version: '', fw_size: 0, fw_sha256: '', fw_url: '' };
        }
        const buf = fs.readFileSync(FIRMWARE_FILE_PATH);
        const content = buf.toString('utf8');
        const m = content.match(/FW_VERSION\s*=\s*["']([^"']+)["']/);
        const fwVersion = m ? m[1].trim() : '';
        const fwSha256 = crypto.createHash('sha256').update(buf).digest('hex');
        return {
            fw_version: fwVersion,
            fw_size: Number(buf.length || 0),
            fw_sha256: fwSha256,
            fw_url: fwVersion ? FIRMWARE_PUBLIC_URL : ''
        };
    } catch (e) {
        console.error('[Soundbox FW Info Error]:', e.message);
        return { fw_version: '', fw_size: 0, fw_sha256: '', fw_url: '' };
    }
}

async function notifySoundboxesForEmail(email, amount, paymentId) {
    try {
        const cleanEmail = String(email || '').toLowerCase().trim();
        const amt = parseInt(amount, 10) || 0;
        if (cleanEmail === PAYMENT_EMAIL) {
            await pool.query(
                `UPDATE soundbox_terminals
                 SET last_payment_id = ?, last_payment_amount = ?, last_payment_at = NOW()
                 WHERE configured = TRUE AND (gmail_email = ? OR gmail_email = '' OR gmail_email IS NULL)`,
                [String(paymentId), amt, cleanEmail]
            );
        } else {
            await pool.query(
                `UPDATE soundbox_terminals
                 SET last_payment_id = ?, last_payment_amount = ?, last_payment_at = NOW()
                 WHERE configured = TRUE AND gmail_email = ?`,
                [String(paymentId), amt, cleanEmail]
            );
        }
        const [affected] = await pool.query(
            'SELECT imei FROM soundbox_terminals WHERE last_payment_id = ?',
            [String(paymentId)]
        );
        for (const r of affected) {
            emitTerminalEvent(r.imei, 'payment');
        }
        console.log(`[Soundbox Gmail] Notificado pago $${amt} (${cleanEmail}, ID ${paymentId}) a terminales activos.`);
    } catch (err) {
        console.error('[Soundbox Notify Error]:', err.message);
    }
}

async function pollSingleGmailInbox(email) {
    try {
        const auth = await getOAuth2Client('gmail', null, email);
        if (!auth) return;
        const gmail = google.gmail({ version: 'v1', auth });
        const res = await gmail.users.messages.list({
            userId: 'me',
            q: 'subject:"Detalle de tu venta por Bre-B" OR from:nequi',
            maxResults: 5
        });
        const messages = res.data.messages || [];
        if (messages.length === 0) return;

        const prevId = lastSeenGmailIdByEmail.get(email) || null;
        if (prevId === null) {
            lastSeenGmailIdByEmail.set(email, messages[0].id);
            console.log(`[Soundbox Gmail] Monitor iniciado en ${email} (último ID: ${messages[0].id})`);
            return;
        }

        for (const msg of messages) {
            if (msg.id === prevId) break;
            const fullMsg = await gmail.users.messages.get({ userId: 'me', id: msg.id });
            const internalMs = Number(fullMsg.data.internalDate || 0);
            if (Date.now() - internalMs > 10 * 60 * 1000) continue;

            const snippet = fullMsg.data.snippet || '';
            let bodyData = '';
            if (fullMsg.data.payload && fullMsg.data.payload.body && fullMsg.data.payload.body.data) {
                bodyData = Buffer.from(fullMsg.data.payload.body.data, 'base64').toString('utf8');
            }
            const body = snippet + ' ' + bodyData;
            const isApproved = /Estado:\s*(?:Aprobada|Exitosa)/i.test(body) || /Venta exitosa|recibiste|te envi[oó]/i.test(body);
            if (!isApproved) continue;

            const amountMatch = body.match(/(?:Monto|Valor|por):\s*(?:\$)?\s*([0-9]{1,3}(?:\.[0-9]{3})*(?:,[0-9]{2})?)/i);
            if (amountMatch) {
                const cleanValue = parseInt(amountMatch[1].replace(/\./g, '').split(',')[0], 10);
                if (cleanValue > 0) {
                    await notifySoundboxesForEmail(email, cleanValue, msg.id);
                    break;
                }
            }
        }
        lastSeenGmailIdByEmail.set(email, messages[0].id);
    } catch (err) {
        console.error(`[Soundbox Gmail Poll Error - ${email}]:`, err.message);
    }
}

let isPollingGmail = false;

async function pollGmailForSoundbox() {
    if (isPollingGmail) return;
    isPollingGmail = true;
    try {
        const [rows] = await pool.query('SELECT DISTINCT gmail_email FROM soundbox_terminals WHERE configured = TRUE');
        const emailsToPoll = new Set();
        let needsDefault = false;

        for (const r of rows) {
            const em = String(r.gmail_email || '').toLowerCase().trim();
            if (em) {
                emailsToPoll.add(em);
            } else {
                needsDefault = true;
            }
        }
        if (needsDefault || emailsToPoll.size === 0) {
            emailsToPoll.add(PAYMENT_EMAIL);
        }

        for (const email of emailsToPoll) {
            await pollSingleGmailInbox(email);
        }
    } catch (err) {
        console.error('[Soundbox Gmail Poll Error]:', err.message);
    } finally {
        isPollingGmail = false;
    }
}

if (!pollerStarted) {
    pollerStarted = true;
    setTimeout(pollGmailForSoundbox, 5000);
    setInterval(pollGmailForSoundbox, 6000);
}

const TTS_CACHE_DIR = '/tmp/soundbox_tts_cache';

function formatAmountSpanish(amount) {
    const n = parseInt(amount, 10) || 0;
    if (n >= 1000 && n % 1000 === 0) {
        return `Recibiste un pago de ${n / 1000} mil pesos`;
    }
    if (n > 0) {
        return `Recibiste un pago de ${n} pesos`;
    }
    return 'SheerIT listo para recibir pagos';
}

function downloadBufferHttps(url) {
    return new Promise((resolve, reject) => {
        https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (resp) => {
            if (resp.statusCode !== 200) {
                resp.resume();
                return reject(new Error(`TTS HTTP ${resp.statusCode}`));
            }
            const chunks = [];
            resp.on('data', c => chunks.push(c));
            resp.on('end', () => resolve(Buffer.concat(chunks)));
            resp.on('error', reject);
        }).on('error', reject);
    });
}

// GET /api/soundbox/tts
router.get('/tts', async (req, res) => {
    try {
        const amount = parseInt(req.query.amount || '0', 10) || 0;
        const text = String(req.query.text || '').trim().slice(0, 120);
        const phrase = text || formatAmountSpanish(amount);

        fs.mkdirSync(TTS_CACHE_DIR, { recursive: true });
        const key = crypto.createHash('md5').update(phrase).digest('hex');
        const wavPath = path.join(TTS_CACHE_DIR, `${key}.wav`);
        const mp3Path = path.join(TTS_CACHE_DIR, `${key}.mp3`);

        if (fs.existsSync(wavPath) && fs.statSync(wavPath).size > 1000) {
            const wavBuf = fs.readFileSync(wavPath);
            res.setHeader('Content-Type', 'audio/wav');
            res.setHeader('Content-Length', wavBuf.length);
            return res.send(wavBuf);
        }

        const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&tl=es&client=tw-ob&q=${encodeURIComponent(phrase)}`;
        const mp3Buf = await downloadBufferHttps(ttsUrl);
        fs.writeFileSync(mp3Path, mp3Buf);

        await new Promise((resolve, reject) => {
            execFile(
                'ffmpeg',
                ['-y', '-loglevel', 'error', '-i', mp3Path, '-af', 'volume=1.5', '-ar', '8000', '-ac', '1', '-c:a', 'pcm_s16le', wavPath],
                (err) => (err ? reject(err) : resolve())
            );
        });

        try { fs.unlinkSync(mp3Path); } catch (_) {}

        const wavBuf = fs.readFileSync(wavPath);
        res.setHeader('Content-Type', 'audio/wav');
        res.setHeader('Content-Length', wavBuf.length);
        return res.send(wavBuf);
    } catch (err) {
        console.error('[Soundbox TTS Error]:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// GET /api/soundbox/fleet
router.get('/fleet', async (req, res) => {
    try {
        await ensurePowerSaveColumn();
        await ensureBackupTable();
        const [rows] = await pool.query(
            `SELECT imei, serial_number, business_name, phone_key, qr_data, gmail_email,
                    configured, last_payment_id, last_payment_amount, last_payment_at,
                    fw_version, battery_pct, signal_csq, vbatt_mv, mem_free, boot_reason, power_save, last_seen
             FROM soundbox_terminals
             ORDER BY last_seen DESC`
        );
        const [backupRows] = await pool.query(
            `SELECT b.imei, b.business_name, b.created_at
             FROM soundbox_terminal_backups b
             INNER JOIN (
                 SELECT imei, MAX(id) AS max_id
                 FROM soundbox_terminal_backups
                 GROUP BY imei
             ) latest ON b.id = latest.max_id`
        );
        const backupByImei = new Map();
        for (const b of backupRows) {
            backupByImei.set(b.imei, {
                business_name: b.business_name || '',
                created_at: b.created_at
            });
        }

        const nowMs = Date.now();
        const terminals = rows.map(r => {
            const gmailEmail = String(r.gmail_email || '').toLowerCase().trim();
            const tokenExists = Boolean(
                gmailEmail && fs.existsSync(path.join(__dirname, 'tokens', `token_${gmailEmail}.json`))
            );
            const lastSeenMs = r.last_seen ? new Date(r.last_seen).getTime() : 0;
            return {
                imei: r.imei,
                business_name: r.business_name || 'SIN VINCULAR',
                phone_key: r.phone_key || '',
                configured: Boolean(r.configured),
                has_qr: Boolean(r.qr_data),
                gmail_email: gmailEmail,
                gmail_connected: tokenExists,
                fw_version: r.fw_version || '',
                battery_pct: r.battery_pct !== null && r.battery_pct !== undefined ? Number(r.battery_pct) : -1,
                signal_csq: r.signal_csq !== null && r.signal_csq !== undefined ? Number(r.signal_csq) : -1,
                vbatt_mv: r.vbatt_mv !== null && r.vbatt_mv !== undefined ? Number(r.vbatt_mv) : -1,
                mem_free: r.mem_free !== null && r.mem_free !== undefined ? Number(r.mem_free) : -1,
                boot_reason: r.boot_reason || '',
                power_save: Boolean(r.power_save),
                last_backup: backupByImei.get(r.imei) || null,
                last_payment_amount: Number(r.last_payment_amount || 0),
                last_payment_at: r.last_payment_at,
                last_seen: r.last_seen,
                online: lastSeenMs > 0 && (nowMs - lastSeenMs) < 90000
            };
        });

        return res.json({
            firmware: getLatestFirmwareInfo(),
            terminals
        });
    } catch (err) {
        console.error('[Soundbox Fleet Error]:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// GET /api/soundbox/:imei/logs
router.get('/:imei/logs', async (req, res) => {
    const imei = String(req.params.imei || '').trim();
    if (!imei) return res.status(400).json({ error: 'IMEI requerido' });
    try {
        const [logs] = await pool.query(
            `SELECT id, event_type, fw_version, vbatt_mv, battery_pct, signal_csq, mem_free, boot_reason, created_at
             FROM soundbox_telemetry_logs
             WHERE imei = ?
             ORDER BY id DESC
             LIMIT 60`,
            [imei]
        );
        return res.json({ imei, logs });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// POST /api/soundbox/:imei/force-ota
router.post('/:imei/force-ota', async (req, res) => {
    const imei = String(req.params.imei || '').trim();
    if (!imei) return res.status(400).json({ error: 'IMEI requerido' });
    try {
        await pool.query('UPDATE soundbox_terminals SET force_ota = 1 WHERE imei = ?', [imei]);
        emitTerminalEvent(imei, 'ota');
        return res.json({ success: true, message: 'OTA forzado programado' });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// POST /api/soundbox/:imei/reboot
router.post('/:imei/reboot', async (req, res) => {
    const imei = String(req.params.imei || '').trim();
    if (!imei) return res.status(400).json({ error: 'IMEI requerido' });
    try {
        await pool.query('UPDATE soundbox_terminals SET force_reboot = 1 WHERE imei = ?', [imei]);
        emitTerminalEvent(imei, 'reboot');
        return res.json({ success: true, message: 'Reinicio programado' });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// POST /api/soundbox/:imei/diag
router.post('/:imei/diag', express.json(), (req, res) => {
    const imei = String(req.params.imei || '').trim();
    const code = String(req.body?.code || '').slice(0, 4000);
    if (!imei || !code) return res.status(400).json({ error: 'IMEI y code requeridos' });
    const job = { id: String(req.body?.id || Date.now()), code };
    pendingDiagJobs.set(imei, job);
    emitTerminalEvent(imei, 'diag');
    return res.json({ success: true, id: job.id });
});

// GET /api/soundbox/:imei/diag-report
router.get('/:imei/diag-report', (req, res) => {
    const imei = String(req.params.imei || '').trim();
    if (!imei) return res.status(400).json({ error: 'IMEI requerido' });
    let raw = String(req.query.b64 || '').replace(/-/g, '+').replace(/_/g, '/');
    while (raw.length % 4) raw += '=';
    const output = raw ? Buffer.from(raw, 'base64').toString('utf8') : '';
    diagResults.set(imei, {
        id: String(req.query.id || ''),
        ok: String(req.query.ok || '') === '1',
        output,
        ts: new Date().toISOString()
    });
    return res.json({ success: true });
});

// GET /api/soundbox/:imei/diag-result
router.get('/:imei/diag-result', (req, res) => {
    const imei = String(req.params.imei || '').trim();
    if (!imei) return res.status(400).json({ error: 'IMEI requerido' });
    return res.json({
        pending: pendingDiagJobs.has(imei),
        result: diagResults.get(imei) || null
    });
});

async function buildStatusPayload(imei, query, opts = {}) {
    const touchLastSeen = opts.touchLastSeen !== false;
    const clearFlags = opts.clearFlags !== false;

    const reqFw = String(query.fw || '').trim().slice(0, 32);
    const parsedBatt = query.batt !== undefined ? parseInt(query.batt, 10) : -1;
    const reqBatt = Number.isNaN(parsedBatt) ? -1 : parsedBatt;
    const parsedCsq = query.csq !== undefined ? parseInt(query.csq, 10) : -1;
    const reqCsq = Number.isNaN(parsedCsq) ? -1 : parsedCsq;
    const parsedVbatt = query.vbatt !== undefined ? parseInt(query.vbatt, 10) : -1;
    const reqVbatt = Number.isNaN(parsedVbatt) ? -1 : parsedVbatt;
    const parsedMem = query.mem !== undefined ? parseInt(query.mem, 10) : -1;
    const reqMem = Number.isNaN(parsedMem) ? -1 : parsedMem;
    const reqReason = String(query.reason || '').trim().slice(0, 32);
    const reqBoot = query.boot === '1';
    const reqHash = String(query.hash || '').trim();

    await ensurePowerSaveColumn();
    const [rows] = await pool.query(
        `SELECT imei, serial_number, business_name, phone_key, qr_data, gmail_email,
                configured, last_payment_id, last_payment_amount, last_payment_at, fw_version, battery_pct,
                signal_csq, vbatt_mv, mem_free, boot_reason, power_save, force_ota, force_reboot, last_seen
         FROM soundbox_terminals WHERE imei = ?`,
        [imei]
    );

    const fwInfo = getLatestFirmwareInfo();

    if (rows.length === 0) {
        await pool.query(
            `INSERT INTO soundbox_terminals (imei, configured, fw_version, battery_pct, signal_csq, vbatt_mv, mem_free, boot_reason)
             VALUES (?, FALSE, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE last_seen=NOW()`,
            [imei, reqFw, reqBatt, reqCsq, reqVbatt, reqMem, reqReason]
        );
        const actQr = encodeQrToHexRows('https://sheerit.co/activar/?imei=' + encodeURIComponent(imei));
        const configHash = computeConfigHash(false, 'SIN VINCULAR', '', '');
        const hashUnchanged = Boolean(reqHash && reqHash === configHash);
        return {
            imei,
            configured: false,
            business_name: 'SIN VINCULAR',
            phone_key: '',
            qr_data: '',
            qr_size: 0,
            qr_rows_hex: [],
            activation_qr_size: hashUnchanged ? 0 : actQr.size,
            activation_qr_rows_hex: hashUnchanged ? [] : actQr.rows,
            qr_unchanged: hashUnchanged,
            config_hash: configHash,
            gmail_email: '',
            gmail_connected: false,
            last_payment_id: '',
            last_payment_amount: 0,
            last_payment_hhmm: '',
            power_save: false,
            fw_version: fwInfo.fw_version,
            fw_size: fwInfo.fw_size,
            fw_sha256: fwInfo.fw_sha256,
            fw_url: fwInfo.fw_url,
            force_ota: false,
            force_reboot: false
        };
    }

    const terminal = rows[0];
    if (touchLastSeen) {
        const setParts = ['last_seen = NOW()'];
        const setVals = [];
        if (reqFw) {
            setParts.push('fw_version = ?');
            setVals.push(reqFw);
        }
        if (reqBatt >= 0) {
            setParts.push('battery_pct = ?');
            setVals.push(reqBatt);
        }
        if (reqCsq >= -1 && query.csq !== undefined) {
            setParts.push('signal_csq = ?');
            setVals.push(reqCsq);
        }
        if (reqVbatt >= 0) {
            setParts.push('vbatt_mv = ?');
            setVals.push(reqVbatt);
        }
        if (reqMem >= 0) {
            setParts.push('mem_free = ?');
            setVals.push(reqMem);
        }
        if (reqReason) {
            setParts.push('boot_reason = ?');
            setVals.push(reqReason);
        }
        if (clearFlags && terminal.force_ota) setParts.push('force_ota = 0');
        if (clearFlags && terminal.force_reboot) setParts.push('force_reboot = 0');
        setVals.push(imei);

        await pool.query(`UPDATE soundbox_terminals SET ${setParts.join(', ')} WHERE imei = ?`, setVals);

        if (reqFw || reqBatt >= 0 || reqVbatt >= 0 || reqMem >= 0 || reqBoot) {
            const nowMs = Date.now();
            const prevLog = lastTelemetryLogByImei.get(imei);
            const isVoltageDrop = Boolean(
                prevLog && reqVbatt >= 0 && prevLog.vbatt >= 0 && (prevLog.vbatt - reqVbatt) >= 40
            );
            const shouldLog = reqBoot || !prevLog || isVoltageDrop || (nowMs - prevLog.ts) >= 60000;
            if (shouldLog) {
                const eventType = reqBoot ? 'BOOT' : (isVoltageDrop ? 'VOLTAGE_DROP' : 'HEARTBEAT');
                lastTelemetryLogByImei.set(imei, { ts: nowMs, vbatt: reqVbatt, mem: reqMem, boot: reqBoot });
                pool.query(
                    `INSERT INTO soundbox_telemetry_logs (imei, event_type, fw_version, vbatt_mv, battery_pct, signal_csq, mem_free, boot_reason)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [imei, eventType, reqFw, reqVbatt, reqBatt, reqCsq, reqMem, reqReason]
                ).catch(e => console.error('[Soundbox Telemetry Log Error]:', e.message));
                if (reqBoot) {
                    pool.query('DELETE FROM soundbox_telemetry_logs WHERE created_at < NOW() - INTERVAL 7 DAY').catch(() => {});
                }
            }
        }
    }

    const isConfigured = Boolean(terminal.configured);
    const qrStr = String(terminal.qr_data || '');
    const configHash = computeConfigHash(isConfigured, terminal.business_name, terminal.phone_key, qrStr);
    const hashUnchanged = Boolean(reqHash && reqHash === configHash);

    const qrMatrix = (!hashUnchanged && qrStr) ? encodeQrToHexRows(qrStr) : { size: 0, rows: [] };
    const actQr = (!hashUnchanged && !isConfigured)
        ? encodeQrToHexRows('https://sheerit.co/activar/?imei=' + encodeURIComponent(imei))
        : { size: 0, rows: [] };
    const gmailEmail = String(terminal.gmail_email || '').toLowerCase().trim();
    const tokenExists = Boolean(
        gmailEmail && fs.existsSync(path.join(__dirname, 'tokens', `token_${gmailEmail}.json`))
    );

    let diagJob = null;
    if (clearFlags && pendingDiagJobs.has(imei)) {
        diagJob = pendingDiagJobs.get(imei);
        pendingDiagJobs.delete(imei);
    }

    return {
        imei: terminal.imei,
        serial_number: terminal.serial_number,
        configured: isConfigured,
        business_name: terminal.business_name || 'SIN VINCULAR',
        phone_key: terminal.phone_key || '',
        qr_data: hashUnchanged ? '' : qrStr,
        qr_size: qrMatrix.size,
        qr_rows_hex: qrMatrix.rows,
        activation_qr_size: actQr.size,
        activation_qr_rows_hex: actQr.rows,
        qr_unchanged: hashUnchanged,
        config_hash: configHash,
        gmail_email: gmailEmail,
        gmail_connected: tokenExists,
        last_payment_id: terminal.last_payment_id || '',
        last_payment_amount: Number(terminal.last_payment_amount || 0),
        last_payment_hhmm: formatBogotaHHMM(terminal.last_payment_at),
        power_save: Boolean(terminal.power_save),
        fw_version: fwInfo.fw_version,
        fw_size: fwInfo.fw_size,
        fw_sha256: fwInfo.fw_sha256,
        fw_url: fwInfo.fw_url,
        force_ota: Boolean(terminal.force_ota),
        force_reboot: Boolean(terminal.force_reboot),
        diag_job: diagJob
    };
}

// GET /api/soundbox/:imei/status
router.get('/:imei/status', async (req, res) => {
    const imei = String(req.params.imei || '').trim();
    if (!imei) {
        return res.status(400).json({ error: 'IMEI requerido' });
    }
    try {
        const payload = await buildStatusPayload(imei, req.query, { touchLastSeen: true, clearFlags: true });
        return res.json(payload);
    } catch (err) {
        console.error('[Soundbox API Error]:', err);
        return res.status(500).json({ error: 'Error interno del servidor', details: err.message });
    }
});

// GET /api/soundbox/:imei/wait (Event-driven long-poll push for instant alerts)
router.get('/:imei/wait', async (req, res) => {
    const imei = String(req.params.imei || '').trim();
    if (!imei) {
        return res.status(400).json({ error: 'IMEI requerido' });
    }

    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('X-Accel-Buffering', 'no');

    const reqFw = String(req.query.fw || '').trim().slice(0, 32);
    const reqHash = String(req.query.hash || '').trim();
    const since = String(req.query.since || '').trim();
    const parsedWait = parseInt(req.query.wait || '45', 10);
    const waitSec = Math.min(45, Math.max(5, Number.isNaN(parsedWait) ? 45 : parsedWait));
    const eventName = `terminal:${imei}`;

    let earlyTriggered = false;
    const earlyListener = () => { earlyTriggered = true; };
    soundboxEvents.once(eventName, earlyListener);

    try {
        const payload = await buildStatusPayload(imei, req.query, { touchLastSeen: true, clearFlags: false });
        soundboxEvents.removeListener(eventName, earlyListener);

        const hasNewPayment = Boolean(payload.last_payment_id && payload.last_payment_id !== since && payload.last_payment_amount > 0);
        const hasOta = Boolean(payload.force_ota || (reqFw && isNewerVersion(payload.fw_version, reqFw)));
        const hasConfig = Boolean(reqHash && !payload.qr_unchanged && payload.config_hash !== reqHash);
        const hasDiag = pendingDiagJobs.has(imei);
        const immediate = earlyTriggered || payload.force_reboot || hasOta || hasConfig || hasNewPayment || hasDiag;

        if (immediate) {
            if (earlyTriggered) {
                const fresh = await buildStatusPayload(imei, req.query, { touchLastSeen: true, clearFlags: true });
                return res.json(fresh);
            }
            if (hasDiag) {
                payload.diag_job = pendingDiagJobs.get(imei);
                pendingDiagJobs.delete(imei);
            }
            if (payload.force_ota || payload.force_reboot) {
                await pool.query('UPDATE soundbox_terminals SET force_ota = 0, force_reboot = 0 WHERE imei = ?', [imei]);
            }
            return res.json(payload);
        }

        let settled = false;
        let timer = null;

        const cleanup = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            soundboxEvents.removeListener(eventName, onEvent);
            req.removeListener('close', onClose);
        };

        const onEvent = async () => {
            if (settled) return;
            settled = true;
            cleanup();
            try {
                const fresh = await buildStatusPayload(imei, req.query, { touchLastSeen: true, clearFlags: true });
                if (!res.headersSent) res.json(fresh);
            } catch (err) {
                console.error('[Soundbox Wait Event Error]:', err.message);
                if (!res.headersSent) res.status(500).json({ error: err.message });
            }
        };

        const onTimeout = async () => {
            if (settled) return;
            settled = true;
            cleanup();
            try {
                await pool.query('UPDATE soundbox_terminals SET last_seen = NOW() WHERE imei = ?', [imei]);
            } catch (_) {}
            if (!res.headersSent) {
                res.json({
                    idle: true,
                    imei,
                    fw_version: payload.fw_version,
                    fw_size: payload.fw_size,
                    fw_sha256: payload.fw_sha256,
                    fw_url: payload.fw_url,
                    power_save: payload.power_save,
                    config_hash: payload.config_hash,
                    last_payment_id: payload.last_payment_id,
                    last_payment_amount: payload.last_payment_amount
                });
            }
        };

        const onClose = () => {
            if (settled) return;
            settled = true;
            cleanup();
        };

        soundboxEvents.once(eventName, onEvent);
        req.once('close', onClose);
        timer = setTimeout(onTimeout, waitSec * 1000);
    } catch (err) {
        soundboxEvents.removeListener(eventName, earlyListener);
        console.error('[Soundbox Wait Error]:', err);
        if (!res.headersSent) {
            return res.status(500).json({ error: 'Error interno del servidor', details: err.message });
        }
    }
});

// POST /api/soundbox/:imei/activate
router.post('/:imei/activate', express.json(), async (req, res) => {
    const imei = String(req.params.imei || '').trim();
    const { business_name, phone_key, qr_data } = req.body || {};

    if (!imei) {
        return res.status(400).json({ error: 'IMEI requerido' });
    }

    try {
        const [existingRows] = await pool.query(
            'SELECT business_name, phone_key, qr_data FROM soundbox_terminals WHERE imei = ?',
            [imei]
        );
        const existing = existingRows[0] || {};
        const finalQrData = String(qr_data || '').trim() || String(existing.qr_data || '').trim();

        if (!finalQrData) {
            return res.status(400).json({ error: 'Debes subir la imagen del código QR de Bre-B o Nequi' });
        }

        const extracted = extractEmvcoMetadata(finalQrData);
        const finalKey = extracted.key || String(phone_key || '').trim() || String(existing.phone_key || '').trim() || '';
        const rawBizName = String(business_name || '').trim() || extracted.merchantName || (existing.business_name !== 'SIN VINCULAR' ? existing.business_name : '');
        const finalBusinessName = String(rawBizName || '').trim().toUpperCase();

        if (!finalBusinessName) {
            return res.status(400).json({ error: 'Nombre del comercio requerido' });
        }

        await pool.query(
            `INSERT INTO soundbox_terminals (imei, business_name, phone_key, qr_data, configured, last_seen)
             VALUES (?, ?, ?, ?, TRUE, NOW())
             ON DUPLICATE KEY UPDATE
                business_name = VALUES(business_name),
                phone_key = VALUES(phone_key),
                qr_data = VALUES(qr_data),
                configured = TRUE,
                last_seen = NOW()`,
            [imei, finalBusinessName, finalKey, finalQrData]
        );
        emitTerminalEvent(imei, 'config');

        return res.json({
            success: true,
            message: 'Soundbox activado exitosamente',
            imei,
            business_name: finalBusinessName,
            phone_key: finalKey,
            has_qr: true
        });
    } catch (err) {
        console.error('[Soundbox Activate Error]:', err);
        return res.status(500).json({ error: 'Error al activar terminal', details: err.message });
    }
});

// POST /api/soundbox/:imei/test-payment
router.post('/:imei/test-payment', express.json(), async (req, res) => {
    const imei = String(req.params.imei || '').trim();
    const amount = parseInt((req.body && req.body.amount) || 30000, 10) || 30000;
    const paymentId = 'TEST_' + Date.now();
    try {
        await pool.query(
            'UPDATE soundbox_terminals SET last_payment_id = ?, last_payment_amount = ?, last_payment_at = NOW() WHERE imei = ?',
            [paymentId, amount, imei]
        );
        emitTerminalEvent(imei, 'payment');
        return res.json({ success: true, payment_id: paymentId, amount });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// POST /api/soundbox/:imei/settings
router.post('/:imei/settings', express.json(), async (req, res) => {
    const imei = String(req.params.imei || '').trim();
    if (!imei) return res.status(400).json({ error: 'IMEI requerido' });
    try {
        await ensurePowerSaveColumn();
        const ps = Boolean(req.body && req.body.power_save);
        await pool.query('UPDATE soundbox_terminals SET power_save = ? WHERE imei = ?', [ps ? 1 : 0, imei]);
        emitTerminalEvent(imei, 'config');
        return res.json({ ok: true, imei, power_save: ps });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// POST /api/soundbox/:imei/reset
router.post('/:imei/reset', async (req, res) => {
    const imei = String(req.params.imei || '').trim();
    if (!imei) return res.status(400).json({ error: 'IMEI requerido' });
    try {
        await ensurePowerSaveColumn();
        await ensureBackupTable();
        const [curRows] = await pool.query(
            'SELECT business_name, phone_key, qr_data, gmail_email, power_save, configured FROM soundbox_terminals WHERE imei = ?',
            [imei]
        );
        let didBackup = false;
        if (curRows.length > 0) {
            const cur = curRows[0];
            const biz = String(cur.business_name || '').trim();
            const hasMeaningful = Boolean(cur.configured) || Boolean(cur.qr_data) || Boolean(cur.gmail_email) || (biz && biz !== 'SIN VINCULAR');
            if (hasMeaningful) {
                await pool.query(
                    `INSERT INTO soundbox_terminal_backups (imei, business_name, phone_key, qr_data, gmail_email, power_save, reason)
                     VALUES (?, ?, ?, ?, ?, ?, 'reset')`,
                    [
                        imei,
                        biz,
                        String(cur.phone_key || ''),
                        String(cur.qr_data || ''),
                        String(cur.gmail_email || ''),
                        cur.power_save ? 1 : 0
                    ]
                );
                didBackup = true;
            }
        }
        await pool.query(
            'UPDATE soundbox_terminals SET business_name="SIN VINCULAR", phone_key="", qr_data="", configured=FALSE WHERE imei = ?',
            [imei]
        );
        emitTerminalEvent(imei, 'config');
        return res.json({
            success: true,
            backed_up: didBackup,
            message: didBackup ? 'Terminal reseteado (respaldo automático guardado)' : 'Terminal reseteado a modo fabrica'
        });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// POST /api/soundbox/:imei/restore
router.post('/:imei/restore', async (req, res) => {
    const imei = String(req.params.imei || '').trim();
    if (!imei) return res.status(400).json({ error: 'IMEI requerido' });
    try {
        await ensurePowerSaveColumn();
        await ensureBackupTable();
        const [rows] = await pool.query(
            'SELECT * FROM soundbox_terminal_backups WHERE imei = ? ORDER BY id DESC LIMIT 1',
            [imei]
        );
        if (!rows || rows.length === 0) {
            return res.status(404).json({ error: 'No hay respaldo previo disponible para este equipo' });
        }
        const b = rows[0];
        const biz = String(b.business_name || '').trim() || 'SIN VINCULAR';
        const isConfigured = Boolean(b.qr_data) || (biz !== '' && biz !== 'SIN VINCULAR');
        await pool.query(
            `UPDATE soundbox_terminals
             SET business_name = ?, phone_key = ?, qr_data = ?, gmail_email = ?, power_save = ?, configured = ?
             WHERE imei = ?`,
            [
                biz,
                String(b.phone_key || ''),
                String(b.qr_data || ''),
                String(b.gmail_email || ''),
                b.power_save ? 1 : 0,
                isConfigured ? 1 : 0,
                imei
            ]
        );
        emitTerminalEvent(imei, 'config');
        return res.json({
            success: true,
            message: 'Respaldo restaurado: ' + biz,
            restored: {
                business_name: biz,
                phone_key: String(b.phone_key || ''),
                gmail_email: String(b.gmail_email || ''),
                has_qr: Boolean(b.qr_data),
                created_at: b.created_at
            }
        });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// POST /api/soundbox/:imei/gmail/auth-url
router.post('/:imei/gmail/auth-url', express.json(), async (req, res) => {
    const imei = String(req.params.imei || '').trim();
    if (!imei) {
        return res.status(400).json({ error: 'IMEI requerido' });
    }
    try {
        const oAuth2Client = createGmailOAuthClient();
        const authOpts = {
            access_type: 'offline',
            scope: ['https://www.googleapis.com/auth/gmail.readonly'],
            prompt: 'consent'
        };
        if (req.body && req.body.email && String(req.body.email).includes('@')) {
            authOpts.login_hint = String(req.body.email).trim();
        }
        const authUrl = oAuth2Client.generateAuthUrl(authOpts);
        return res.json({ success: true, authUrl });
    } catch (err) {
        console.error('[Soundbox Gmail Auth URL Error]:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// POST /api/soundbox/:imei/gmail/confirm-code
router.post('/:imei/gmail/confirm-code', express.json(), async (req, res) => {
    const imei = String(req.params.imei || '').trim();
    const codeOrUrl = String((req.body && req.body.codeOrUrl) || '').trim();
    if (!imei || !codeOrUrl) {
        return res.status(400).json({ error: 'IMEI y código o URL de autorización requeridos' });
    }

    try {
        const oAuth2Client = createGmailOAuthClient();
        let code = codeOrUrl;
        if (codeOrUrl.includes('code=')) {
            const parsedUrl = new URL(codeOrUrl.startsWith('http') ? codeOrUrl : 'http://localhost/?' + codeOrUrl.split('?').pop());
            code = parsedUrl.searchParams.get('code') || '';
        }
        if (!code) {
            return res.status(400).json({ error: 'No se encontró el parámetro code en la URL.' });
        }

        const { tokens } = await oAuth2Client.getToken(code);
        oAuth2Client.setCredentials(tokens);

        const gmail = google.gmail({ version: 'v1', auth: oAuth2Client });
        const profile = await gmail.users.getProfile({ userId: 'me' });
        const safeEmail = String((profile.data && profile.data.emailAddress) || '').toLowerCase().trim();
        if (!safeEmail) {
            return res.status(500).json({ error: 'No se pudo obtener el correo de la cuenta de Google.' });
        }

        const tokensDir = path.join(__dirname, 'tokens');
        fs.mkdirSync(tokensDir, { recursive: true });
        const tokenPath = path.join(tokensDir, `token_${safeEmail}.json`);
        fs.writeFileSync(tokenPath, JSON.stringify(tokens));
        clearCachedClient('gmail', safeEmail);

        await pool.query(
            `INSERT INTO soundbox_terminals (imei, gmail_email, last_seen)
             VALUES (?, ?, NOW())
             ON DUPLICATE KEY UPDATE
                gmail_email = VALUES(gmail_email),
                last_seen = NOW()`,
            [imei, safeEmail]
        );

        return res.json({
            success: true,
            email: safeEmail,
            message: 'Bandeja de Gmail vinculada con éxito'
        });
    } catch (err) {
        console.error('[Soundbox Gmail Confirm Error]:', err.message);
        return res.status(500).json({ error: 'Error al verificar el código de Google: ' + err.message });
    }
});

// POST /api/soundbox/:imei/gmail/unlink
router.post('/:imei/gmail/unlink', async (req, res) => {
    const imei = String(req.params.imei || '').trim();
    if (!imei) {
        return res.status(400).json({ error: 'IMEI requerido' });
    }
    try {
        await pool.query('UPDATE soundbox_terminals SET gmail_email = "" WHERE imei = ?', [imei]);
        return res.json({ success: true, message: 'Bandeja desvinculada del Soundbox' });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

router.extractEmvcoMetadata = extractEmvcoMetadata;
module.exports = router;
