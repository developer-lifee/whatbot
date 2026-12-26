process.env.TZ = 'America/Bogota'; // Forzamos la zona horaria de Colombia a nivel global

const http = require('http');
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { buildTurnContext } = require('./pipeline/contextBuilder');
const { orchestrateDecision } = require('./pipeline/intentOrchestrator');
const { dispatchOpenOrSupportTurn } = require('./pipeline/actionDispatcher');

// Sobrescribir consola para añadir timestamps y desacoplar los logs por origen
const fs = require('fs');
const path = require('path');
const util = require('util');

const originalLog = console.log;
const originalError = console.error;

let logsEnabled = true;
const logsDir = path.join(__dirname, 'logs');
try {
    if (!fs.existsSync(logsDir)) {
        fs.mkdirSync(logsDir, { recursive: true });
    }
} catch (err) {
    originalError.call(console, "Failed to create logs directory:", err.message);
    logsEnabled = false;
}

const botLogPath = path.join(logsDir, 'bot.log');
const apiLogPath = path.join(logsDir, 'api.log');
const errorLogPath = path.join(logsDir, 'error.log');
const generalLogPath = path.join(logsDir, 'general.log');

function writeLog(filePath, text) {
    if (!logsEnabled) return;
    try {
        fs.appendFileSync(filePath, text + '\n', 'utf8');
    } catch (e) {
        originalError.call(console, "Failed writing to log file:", filePath, e.message);
    }
}

const partialPaymentsByUser = new Map();
const PARTIAL_PAYMENT_TTL_MS = 24 * 60 * 60 * 1000;

function getPartialPaymentKeys(userId, realPhone) {
    const keys = [];
    if (userId) keys.push(String(userId).trim());
    const cleanPhone = String(realPhone || '').replace(/\D/g, '');
    if (cleanPhone.length >= 7) keys.push(cleanPhone);
    return [...new Set(keys)];
}

function getPartialPaymentsTotal(userId, realPhone) {
    const now = Date.now();
    for (const key of getPartialPaymentKeys(userId, realPhone)) {
        const list = partialPaymentsByUser.get(key);
        if (!Array.isArray(list) || list.length === 0) continue;
        const valid = list.filter(p => (now - p.ts) <= PARTIAL_PAYMENT_TTL_MS && Number(p.amount) > 0);
        if (valid.length !== list.length) {
            if (valid.length > 0) partialPaymentsByUser.set(key, valid);
            else partialPaymentsByUser.delete(key);
        }
        if (valid.length > 0) {
            return valid.reduce((sum, p) => sum + Number(p.amount), 0);
        }
    }
    return 0;
}

function isAutomatedOrBroadcastMessage(msg) {
    if (!msg) return false;
    const rawBody = String(msg.body || '');
    const body = rawBody.toLowerCase();
    const isTrackedBotMsg = Boolean(global.botSentMessageIds && msg.id && msg.id._serialized && global.botSentMessageIds.has(msg.id._serialized));
    return (
        isTrackedBotMsg ||
        body.includes('¡he despertado, jefe!') ||
        body.includes('modo dormido activado, jefe') ||
        body.includes('bot reactivado') ||
        rawBody.includes('🔐 *Tu código de acceso') ||
        body.includes('este código cambia cada 30 segundos') ||
        body.includes('código de verificación') ||
        body.includes('enlace temporal de hogar') ||
        body.includes('te informo que tu cuenta vence') ||
        body.includes('sheerit te informa que tu cuenta vence') ||
        body.includes('sheerit te informa realizar el pago') ||
        body.includes('te recomiendo usar la llave') ||
        body.includes('¿en qué plataforma o servicio estás interesad@ hoy?') ||
        body.includes('estoy listo para ayudarte con tu servicio de streaming') ||
        body.includes('qué plataforma te gustaría activar hoy') ||
        body.includes('¿en qué plataforma estás interesad@ hoy?') ||
        body.includes('¿por cuál medio deseas realizar la transferencia?')
    );
}

function recordPartialPayment(userId, realPhone, amount, ref) {
    const numAmount = Number(amount) || 0;
    if (numAmount <= 0) return;
    const now = Date.now();
    const cleanRef = ref ? String(ref).trim().toUpperCase() : null;
    for (const key of getPartialPaymentKeys(userId, realPhone)) {
        const existing = (partialPaymentsByUser.get(key) || []).filter(p => (now - p.ts) <= PARTIAL_PAYMENT_TTL_MS);
        const isDup = cleanRef && existing.some(p => p.ref && p.ref === cleanRef);
        if (!isDup) {
            existing.push({ amount: numAmount, ref: cleanRef, ts: now });
            partialPaymentsByUser.set(key, existing);
        }
    }
}

function clearPartialPayments(userId, realPhone) {
    for (const key of getPartialPaymentKeys(userId, realPhone)) {
        partialPaymentsByUser.delete(key);
    }
}

function parseReceiptDateISO(check) {
    if (!check) return null;
    if (check.receiptDate && /^\d{4}-\d{2}-\d{2}$/.test(String(check.receiptDate).trim())) {
        return String(check.receiptDate).trim();
    }
    const details = String(check.extractedDetails || '');
    const isoMatch = details.match(/\b(20\d{2})-(0?[1-9]|1[0-2])-(0?[1-9]|[12]\d|3[01])\b/);
    if (isoMatch) {
        return `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`;
    }
    const months = {
        enero: '01', ene: '01', febrero: '02', feb: '02', marzo: '03', mar: '03',
        abril: '04', abr: '04', mayo: '05', may: '05', junio: '06', jun: '06',
        julio: '07', jul: '07', agosto: '08', ago: '08', septiembre: '09', sep: '09', set: '09',
        octubre: '10', oct: '10', noviembre: '11', nov: '11', diciembre: '12', dic: '12'
    };
    const esMatch = details.toLowerCase().match(/(\d{1,2})\s+(?:de\s+)?([a-záéíóú]+)(?:\s+(?:de\s+)?)?(20\d{2})/i);
    if (esMatch && months[esMatch[2]]) {
        return `${esMatch[3]}-${months[esMatch[2]]}-${esMatch[1].padStart(2, '0')}`;
    }
    const slashMatch = details.match(/\b(0?[1-9]|[12]\d|3[01])[\/-](0?[1-9]|1[0-2])[\/-](20\d{2})\b/);
    if (slashMatch) {
        return `${slashMatch[3]}-${slashMatch[2].padStart(2, '0')}-${slashMatch[1].padStart(2, '0')}`;
    }
    return null;
}

function normalizeValidReceiptReference(rawRef) {
    if (!rawRef) return null;
    const clean = String(rawRef).trim().toUpperCase();
    if (clean.length < 5 || !/\d/.test(clean)) return null;
    const INVALID_REF_WORDS = new Set([
        'ERENCIA', 'REFERENCIA', 'COMPROBANTE', 'AUTORIZACION', 'AUTORIZACIÓN',
        'CODIGO', 'CÓDIGO', 'NINGUNA', 'NINGUNO', 'NULL', 'NONE', 'N/A', 'NA',
        'NO_VISIBLE', 'NOVISIBLE', 'DESCONOCIDA', 'DESCONOCIDO'
    ]);
    if (INVALID_REF_WORDS.has(clean)) return null;
    return clean;
}

function extractReceiptReference(check) {
    if (!check) return null;
    const directRef = normalizeValidReceiptReference(check.transactionReference);
    if (directRef) return directRef;
    const details = String(check.extractedDetails || '');
    const refMatch = details.match(/(?:referencia|ref|comprobante|autorizaci[oó]n|codigo)\s*[:#]?\s*([A-Z0-9_-]{5,})/i);
    return refMatch ? normalizeValidReceiptReference(refMatch[1]) : null;
}

async function validatePaymentReceiptFreshnessAndRef(check, userId) {
    const MAX_RECEIPT_AGE_DAYS = 3;
    const receiptDateISO = parseReceiptDateISO(check);
    const ref = extractReceiptReference(check);

    if (receiptDateISO) {
        const nowBogota = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Bogota' }));
        const todayStart = new Date(nowBogota.getFullYear(), nowBogota.getMonth(), nowBogota.getDate());
        const [y, m, d] = receiptDateISO.split('-').map(Number);
        const receiptDay = new Date(y, m - 1, d);
        const diffDays = Math.floor((todayStart.getTime() - receiptDay.getTime()) / (1000 * 60 * 60 * 24));
        if (diffDays > MAX_RECEIPT_AGE_DAYS) {
            const boldLink = String(check.destinationKey || '').trim();
            let boldPendingApproved = false;
            if (/^LNK_[A-Z0-9]+$/i.test(boldLink)) {
                try {
                    const { pool } = require('./database');
                    const [pendingBold] = await pool.query('SELECT order_id, payment_link FROM web_sales_pending WHERE payment_link = ? LIMIT 1', [boldLink]);
                    if (pendingBold && pendingBold.length > 0 && process.env.BOLD_IDENTITY_KEY) {
                        const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
                        const boldRes = await fetch(`https://integrations.api.bold.co/online/link/v1/${boldLink}`, {
                            method: 'GET',
                            headers: { 'Authorization': `x-api-key ${process.env.BOLD_IDENTITY_KEY}`, 'Content-Type': 'application/json' }
                        });
                        if (boldRes.ok) {
                            const boldData = await boldRes.json();
                            const bState = (boldData.status || boldData.data?.status || '').toUpperCase();
                            if (bState === 'PAID' || bState === 'APPROVED' || bState === 'SUCCESS') {
                                console.log(`[PAYMENT VALIDATION] ✅ Link Bold antiguo ${boldLink} confirmado como ${bState} en Bold API. Aprobando orden ${pendingBold[0].order_id}...`);
                                await approveBoldOrder(pendingBold[0].order_id);
                                boldPendingApproved = true;
                            }
                        }
                    }
                } catch (boldCheckErr) {
                    console.warn('[PAYMENT VALIDATION] Error verificando link Bold pendiente:', boldCheckErr.message);
                }
            }
            if (boldPendingApproved) {
                return { valid: false, reason: 'already_received_same_user', receiptDateISO, ref: boldLink };
            }
            console.log(`[PAYMENT VALIDATION] ❌ Comprobante antiguo rechazado para @${userId}: fecha=${receiptDateISO} (${diffDays} días de antigüedad)`);
            return { valid: false, reason: 'expired_date', receiptDateISO, diffDays, ref };
        }
    }

    if (ref) {
        try {
            const { pool } = require('./database');
            await pool.query(`CREATE TABLE IF NOT EXISTS used_payment_references (id INT AUTO_INCREMENT PRIMARY KEY, ref_code VARCHAR(100) NOT NULL UNIQUE, user_id VARCHAR(100), amount DECIMAL(12,2), created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
            const [rows] = await pool.query('SELECT user_id, created_at FROM used_payment_references WHERE ref_code = ? LIMIT 1', [ref]);
            if (rows && rows.length > 0) {
                const usedUser = String(rows[0].user_id || '');
                const curUser = String(userId || '');
                const usedDigits = usedUser.replace(/\D/g, '');
                const curDigits = curUser.replace(/\D/g, '');
                const sameUser = (usedUser && curUser && usedUser === curUser) ||
                    (usedDigits.length >= 10 && curDigits.length >= 10 && usedDigits.slice(-10) === curDigits.slice(-10));
                const ageMs = rows[0].created_at ? (Date.now() - new Date(rows[0].created_at).getTime()) : Infinity;
                if (sameUser && ageMs <= 4 * 60 * 60 * 1000) {
                    console.log(`[PAYMENT VALIDATION] ℹ️ Reenvío reciente del mismo cliente para @${userId}: ref=${ref} (${Math.round(ageMs / 60000)}m)`);
                    return { valid: false, reason: 'already_received_same_user', receiptDateISO, ref };
                }
                console.log(`[PAYMENT VALIDATION] ❌ Referencia duplicada rechazada para @${userId}: ref=${ref}`);
                return { valid: false, reason: 'duplicate_ref', receiptDateISO, ref };
            }
        } catch (dbErr) {
            console.warn('[PAYMENT VALIDATION] Error consultando used_payment_references:', dbErr.message);
        }
    }

    return { valid: true, receiptDateISO, ref };
}

async function markPaymentReferenceUsed(ref, userId, amount) {
    const validRef = normalizeValidReceiptReference(ref);
    if (!validRef) return;
    try {
        const { pool } = require('./database');
        await pool.query(`CREATE TABLE IF NOT EXISTS used_payment_references (id INT AUTO_INCREMENT PRIMARY KEY, ref_code VARCHAR(100) NOT NULL UNIQUE, user_id VARCHAR(100), amount DECIMAL(12,2), created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
        await pool.query('INSERT IGNORE INTO used_payment_references (ref_code, user_id, amount) VALUES (?, ?, ?)', [validRef, String(userId || ''), Number(amount || 0)]);
    } catch (dbErr) {
        console.warn('[PAYMENT VALIDATION] Error guardando used_payment_references:', dbErr.message);
    }
}

console.log = function (...args) {
    const now = new Date();
    const timestamp = `[${now.toLocaleString('es-CO')}]`;

    // Log to console (stdout) for PM2 compatibility
    originalLog.apply(console, [timestamp, ...args]);

    // Format text representation
    const textRepresentation = args.map(arg => typeof arg === 'object' ? util.inspect(arg, { depth: null }) : String(arg)).join(' ');
    const logLine = `${timestamp} ${textRepresentation}`;

    const lowerText = textRepresentation.toLowerCase();

    // Routing logic
    if (
        lowerText.includes('[bot') ||
        lowerText.includes('[ai') ||
        lowerText.includes('[message') ||
        lowerText.includes('[auto')
    ) {
        writeLog(botLogPath, logLine);
    } else if (
        lowerText.includes('[database') ||
        lowerText.includes('[rpa') ||
        lowerText.includes('[gmail') ||
        lowerText.includes('[google') ||
        lowerText.includes('[client') ||
        lowerText.includes('/api/')
    ) {
        writeLog(apiLogPath, logLine);
    } else {
        writeLog(generalLogPath, logLine);
    }
};

console.error = function (...args) {
    const now = new Date();
    const timestamp = `[${now.toLocaleString('es-CO')}]`;

    // Log to console (stderr) for PM2 compatibility
    originalError.apply(console, [timestamp, ...args]);

    const textRepresentation = args.map(arg => arg instanceof Error ? arg.stack : (typeof arg === 'object' ? util.inspect(arg, { depth: null }) : String(arg))).join(' ');
    const logLine = `${timestamp} ${textRepresentation}`;

    writeLog(errorLogPath, logLine);
};
const qrcode = require('qrcode-terminal');
const { Client, LocalAuth } = require('whatsapp-web.js');

// Funciones auxiliares de estabilidad
const { saveMessage } = require('./messageLogger');
const { isAdminAuthorized } = require('./middleware/requireAdminAuth');
function isCriticalBrowserError(err) {
    if (!err || !err.message) return false;
    const msg = err.message.toLowerCase();
    // Navegación normal o cambio de frame no son caídas críticas del navegador
    if (msg.includes('detached frame') || msg.includes('execution context was destroyed')) {
        return false;
    }
    return msg.includes('target closed') ||
        msg.includes('session closed') ||
        msg.includes('browser has disconnected') ||
        msg.includes('target crashed') ||
        msg.includes('unresponsive');
}

function classifyNetflixIspInput(rawText) {
    const cleaned = String(rawText || '').trim();
    if (!cleaned || cleaned.length < 2) return { status: 'empty', cleaned };
    const normalized = cleaned
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
    const foreignCountryRegex = /\b(estados\s+unidos|ee\s*\.?\s*uu|usa|u\.s\.a|extranjero|exterior|fuera\s+de\s+colombia|otro\s+pais|espana|mexico|chile|peru|argentina|ecuador|venezuela|panama|canada|europa|miami|florida|nueva\s+york|new\s+york|california|texas)\b/;
    if (foreignCountryRegex.test(normalized)) return { status: 'foreign', cleaned };
    const knownIspRegex = /\b(claro|movistar|tigo|etb|wom|somos|starlink|une|directv|hv|netpais|win|celernet|cablemas|legon|fibramax|hvtv|telebucaramanga|metrotel|emcali|fibra|internet)\b/;
    const hasKnownIsp = knownIspRegex.test(normalized);
    const hasSeparator = /[-/,]/.test(normalized) && normalized.split(/[-/,]+/).filter(p => p.trim().length >= 2).length >= 2;
    const words = normalized.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 2);
    if (hasKnownIsp && words.length >= 2) return { status: 'valid', cleaned };
    if (hasSeparator && words.length >= 2) return { status: 'valid', cleaned };
    if (hasKnownIsp && words.length === 1) return { status: 'operator_only', cleaned };
    if (words.length >= 1) return { status: 'location_only', cleaned };
    return { status: 'empty', cleaned };
}

function isValidNetflixIspInput(rawText) {
    return classifyNetflixIspInput(rawText).status === 'valid';
}
const { pool } = require('./database');

async function initTrackingTables() {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS page_visits (
                id INT AUTO_INCREMENT PRIMARY KEY,
                page_path VARCHAR(255) NOT NULL,
                referrer VARCHAR(512) NULL,
                user_agent TEXT NULL,
                device_type VARCHAR(50) NULL,
                ip_address VARCHAR(45) NULL,
                visited_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS page_clicks (
                id INT AUTO_INCREMENT PRIMARY KEY,
                page_path VARCHAR(255) NOT NULL,
                x_pct DECIMAL(5, 2) NOT NULL,
                y_pct DECIMAL(5, 2) NOT NULL,
                element_selector VARCHAR(255) NULL,
                screen_width INT NULL,
                screen_height INT NULL,
                clicked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        console.log("✅ Tracking tables initialized successfully");
    } catch (err) {
        console.error("❌ Failed to initialize tracking tables:", err.message);
    }
}
initTrackingTables();

const { initDailyAutomation } = require('./scheduledTasks');
const { detectPaymentMethod, generateCredentialsResponse, generateEmpatheticFallback, detectInitialIntent, isPaymentReceipt } = require('./aiService');
const { getAccountsByPhone } = require('./apiService');
const { searchContactByPhone, addNewContact } = require('./googleContactsService');
const { getChatHistoryText } = require('./salesService');
const { checkNewPayments, findMatchingPayment } = require('./gmailService');
const { processCheckCredentials } = require('./billingService');
const { initKnowledgeVectors } = require('./ragKnowledgeService');

// Inicialización de la base de conocimiento vectorial RAG
initKnowledgeVectors().catch(e => console.error('[RAG Startup Error]:', e.message));

const PENDING_SALES_FILE = path.join(__dirname, 'pending_sales.json');

function loadPendingSales() {
    try {
        if (fs.existsSync(PENDING_SALES_FILE)) {
            const data = fs.readFileSync(PENDING_SALES_FILE, 'utf8');
            return new Map(Object.entries(JSON.parse(data)));
        }
    } catch (e) {
        console.error("Error loading pending sales:", e);
    }
    return new Map();
}

function savePendingSales(map) {
    try {
        const obj = Object.fromEntries(map);
        fs.writeFileSync(PENDING_SALES_FILE, JSON.stringify(obj, null, 2), 'utf8');
    } catch (e) {
        console.error("Error saving pending sales:", e);
    }
}

// --- CONSTANTES Y ESTADOS GLOBALES ---
const USER_STATES_FILE = path.join(__dirname, 'user_states.json');

function decorateMap(mapInstance) {
    const originalSet = mapInstance.set;
    mapInstance.set = function (key, value) {
        if (value && typeof value === 'object') {
            const stateStr = value.state;
            if (stateStr === 'waiting_human') {
                const existing = mapInstance.get(key);
                if (!value.waitingTimestamp) {
                    if (existing && typeof existing === 'object' && existing.state === 'waiting_human' && existing.waitingTimestamp) {
                        value.waitingTimestamp = existing.waitingTimestamp;
                    } else {
                        value.waitingTimestamp = Date.now();
                    }
                }
            }
        }
        return originalSet.call(this, key, value);
    };
    return mapInstance;
}

let userStates = decorateMap(new Map());

// Deduplicador de mensajes para evitar doble procesamiento (Batch vs PendingChats)
const processedMessageIds = new Set();
setInterval(() => processedMessageIds.clear(), 5 * 60 * 1000); // Limpiar cada 5 min

// Control de usuarios en procesamiento activo para evitar ejecuciones simultáneas / duplicadas
const activeProcessingUsers = new Set();

// Cargar estados al iniciar
try {
    if (fs.existsSync(USER_STATES_FILE)) {
        const data = fs.readFileSync(USER_STATES_FILE, 'utf8');
        const parsed = JSON.parse(data);
        userStates = decorateMap(new Map(Object.entries(parsed)));
        console.log(`[System] ${userStates.size} estados de usuario cargados desde el disco.`);

        const roleNow = (process.env.PROCESS_ROLE || 'all').toLowerCase();
        if (roleNow !== 'api') {
            const purgeNow = Date.now();
            const MAX_PENDING_AGE_MS = 48 * 60 * 60 * 1000;
            const MAX_PAYMENT_AGE_MS = 4 * 60 * 60 * 1000;
            const pendingSet = new Set(['waiting_human', 'awaiting_payment_confirmation', 'waiting_admin_confirmation']);
            let purgedCount = 0;
            let remainingPending = 0;

            for (const [uid, st] of userStates.entries()) {
                if (!st) continue;
                const stateStr = typeof st === 'object' ? st.state : st;
                if (!pendingSet.has(stateStr)) continue;

                const ts = typeof st === 'object'
                    ? Number(st.lastMessageTime || st.lastUpdated || st.updatedAt || st.timestamp || st.mutedAt || 0)
                    : 0;
                const isBareDuplicate = !String(uid).includes('@') && userStates.has(`${uid}@c.us`);
                const isExpiredGeneral = !ts || (purgeNow - ts) > MAX_PENDING_AGE_MS;
                const isExpiredPayment = stateStr === 'awaiting_payment_confirmation' && (purgeNow - ts) > MAX_PAYMENT_AGE_MS;

                if (isBareDuplicate || isExpiredGeneral || isExpiredPayment) {
                    const baseObj = (typeof st === 'object' && st) ? { ...st } : {};
                    userStates.set(uid, {
                        ...baseObj,
                        state: 'resolved',
                        assignedAgent: null,
                        resolvedAt: purgeNow,
                        purgedReason: 'stale_auto_purge'
                    });
                    purgedCount++;
                } else {
                    remainingPending++;
                }
            }

            if (purgedCount > 0) {
                const serialized = JSON.stringify(Object.fromEntries(userStates), null, 2);
                if (purgedCount >= 20) {
                    try {
                        fs.writeFileSync(path.join(__dirname, 'user_states.backup_pre_purge.json'), data, 'utf8');
                    } catch (_) {}
                }
                const tmpFile = `${USER_STATES_FILE}.tmp`;
                fs.writeFileSync(tmpFile, serialized, 'utf8');
                fs.renameSync(tmpFile, USER_STATES_FILE);
                console.log(`🧹 [Stale Purge] ${purgedCount} tickets obsoletos marcados como 'resolved' (restantes pendientes recientes: ${remainingPending}).`);
            }
        }
    }
} catch (e) {
    console.error("[System] Error cargando user_states.json:", e.message);
}

/**
 * Guarda los estados actuales en el disco de forma atómica y segura.
 */
let _saveUserStatesTimer = null;
let _isSavingUserStates = false;
let _pendingSaveUserStates = false;

async function _flushUserStatesToDisk() {
    if (_isSavingUserStates) {
        _pendingSaveUserStates = true;
        return;
    }
    _isSavingUserStates = true;
    try {
        const obj = Object.fromEntries(userStates);
        const tmpFile = `${USER_STATES_FILE}.${process.pid}.tmp`;
        await fs.promises.writeFile(tmpFile, JSON.stringify(obj), 'utf8');
        await fs.promises.rename(tmpFile, USER_STATES_FILE);
    } catch (e) {
        console.error("[System] Error guardando user_states.json:", e.message);
    } finally {
        _isSavingUserStates = false;
        if (_pendingSaveUserStates) {
            _pendingSaveUserStates = false;
            setImmediate(_flushUserStatesToDisk);
        }
    }
}

function saveUserStates() {
    if (_saveUserStatesTimer) return;
    _saveUserStatesTimer = setTimeout(() => {
        _saveUserStatesTimer = null;
        _flushUserStatesToDisk();
    }, 1000);
}

/**
 * Consolida todos los registros LID en una sola identidad canónica (número real @c.us).
 * Elimina duplicados de memoria y de disco usando la tabla chats de MariaDB y userStates.
 */
async function consolidateCanonicalUserStates() {
    let mergedCount = 0;
    const lidToPhoneMap = new Map();

    // 1. Obtener mapeos desde MariaDB
    try {
        const [rows] = await pool.query("SELECT chat_id, customer_phone FROM chats WHERE customer_phone IS NOT NULL AND customer_phone != ''");
        rows.forEach(r => {
            const cleanPhone = r.customer_phone.replace(/\D/g, '');
            if (cleanPhone && cleanPhone.length >= 10) {
                const cleanLid = r.chat_id.replace(/\D/g, '');
                lidToPhoneMap.set(cleanLid, cleanPhone);
                lidToPhoneMap.set(r.chat_id, cleanPhone);
            }
        });
    } catch (e) { }

    // 2. Obtener mapeos desde userStates existentes
    for (const [key, state] of userStates.entries()) {
        if (!state) continue;
        const cleanKey = key.replace(/\D/g, '');
        const realPhone = state.realPhone ? String(state.realPhone).replace(/\D/g, '') : '';
        const chatJid = state.chatJid ? String(state.chatJid).replace(/\D/g, '') : '';
        
        if (cleanKey.length >= 10 && cleanKey.length <= 12 && chatJid && chatJid.length > 12) {
            lidToPhoneMap.set(chatJid, cleanKey);
        }
        if (realPhone && realPhone.length >= 10 && realPhone.length <= 12 && cleanKey.length > 12) {
            lidToPhoneMap.set(cleanKey, realPhone);
        }
    }

    // 3. Consolidar todas las entradas de userStates
    for (const [key, state] of Array.from(userStates.entries())) {
        if (!state) continue;
        const cleanKey = key.replace(/\D/g, '');
        const isLidKey = key.includes('@lid') || cleanKey.length > 12;

        let realPhone = state.realPhone ? String(state.realPhone).replace(/\D/g, '') : '';
        if ((!realPhone || realPhone === cleanKey) && isLidKey) {
            realPhone = lidToPhoneMap.get(cleanKey) || lidToPhoneMap.get(key) || '';
        }

        if (isLidKey && realPhone && realPhone !== cleanKey) {
            const canonicalKey = realPhone + '@c.us';
            const existingCanonical = userStates.get(canonicalKey) || {};
            const canonObj = typeof existingCanonical === 'object' ? existingCanonical : { state: existingCanonical };
            const lidObj = typeof state === 'object' ? state : { state };

            const canonResolved = canonObj.state === 'resolved';
            const lidResolved = lidObj.state === 'resolved';
            const canonResolvedAt = Number(canonObj.resolvedAt || 0);
            const lidMsgTs = Number(lidObj.lastMessageTime || lidObj.lastHumanInteraction || lidObj.waitingTimestamp || lidObj.timestamp || 0);
            const canonTs = Math.max(canonResolvedAt, Number(canonObj.lastMessageTime || 0), Number(canonObj.waitingTimestamp || 0), Number(canonObj.timestamp || 0));

            let mergedState;
            if (canonResolved && (!lidMsgTs || lidMsgTs <= canonResolvedAt)) {
                // Preservar el estado resolved canónico si el LID no trae un mensaje entrante más reciente
                mergedState = {
                    ...lidObj,
                    ...canonObj,
                    state: 'resolved',
                    resolvedAt: canonResolvedAt || Date.now(),
                    realPhone,
                    chatJid: key.includes('@lid') ? key : (canonObj.chatJid || lidObj.chatJid || `${cleanKey}@lid`)
                };
            } else if (lidResolved && !canonResolved && Number(lidObj.resolvedAt || 0) >= canonTs) {
                mergedState = {
                    ...canonObj,
                    ...lidObj,
                    state: 'resolved',
                    realPhone,
                    chatJid: key.includes('@lid') ? key : (lidObj.chatJid || canonObj.chatJid || `${cleanKey}@lid`)
                };
            } else if (canonTs > lidMsgTs && canonObj.state) {
                mergedState = {
                    ...lidObj,
                    ...canonObj,
                    realPhone,
                    chatJid: key.includes('@lid') ? key : (canonObj.chatJid || lidObj.chatJid || `${cleanKey}@lid`)
                };
            } else {
                mergedState = {
                    ...canonObj,
                    ...lidObj,
                    realPhone,
                    chatJid: key.includes('@lid') ? key : (lidObj.chatJid || canonObj.chatJid || `${cleanKey}@lid`)
                };
            }

            userStates.set(canonicalKey, mergedState);
            userStates.delete(key);
            mergedCount++;
        }
    }

    if (mergedCount > 0) {
        console.log(`[Canonical Identity] 🔄 Consolidados ${mergedCount} estados LID duplicados en sus identidades canónicas reales.`);
        saveUserStates();
    }
}

// Ejecutar consolidación inicial
consolidateCanonicalUserStates().catch(err => console.error("[Canonical Identity Init]", err));

// Sobrescribir Map.set y Map.delete para auto-guardar
const originalSet = userStates.set.bind(userStates);
userStates.set = function (key, value) {
    if (value && typeof value === 'object' && value.state === 'waiting_human') {
        if (!value.waitingTimestamp) {
            value.waitingTimestamp = Date.now();
        }
        // Si entra en waiting_human y no tiene clientWaitingSince explicitamente en null (marcado por intervencion saliente manual del asesor),
        // asegurar que clientWaitingSince esté activo para que aparezca de inmediato en Tickets Libres del panel
        if (!value.clientWaitingSince && value.clientWaitingSince !== null) {
            value.clientWaitingSince = Date.now();
        }
    }
    const result = originalSet(key, value);
    saveUserStates();
    return result;
};

const originalDelete = userStates.delete.bind(userStates);
userStates.delete = function (key) {
    const result = originalDelete(key);
    saveUserStates();
    return result;
};

const pendingConfirmations = new Map();
global.pendingConfirmations = pendingConfirmations;
const GROUP_ID = '120363102144405222@g.us';
const ADMIN_GROUP_IDS = ['120363102144405222@g.us', '120363161345379149@g.us', '120363427163636523@g.us'];
const OPERATOR_NUMBER = (process.env.OPERATOR_NUMBER || '573133890800') + '@c.us';
const ADMIN_RAW_PHONE = OPERATOR_NUMBER.replace('@c.us', '');
const BOT_SLEEP_STATE_FILE = path.join(__dirname, 'bot_sleep_state.json');
let globalBotSleep = false;
let lastBotSleepReadAt = 0;

function getGlobalBotSleepState(forceRead = false) {
    const now = Date.now();
    if (!forceRead && (now - lastBotSleepReadAt) < 1500) {
        return globalBotSleep;
    }
    lastBotSleepReadAt = now;
    try {
        if (fs.existsSync(BOT_SLEEP_STATE_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(BOT_SLEEP_STATE_FILE, 'utf8'));
            if (parsed && typeof parsed.isSleeping === 'boolean') {
                globalBotSleep = parsed.isSleeping;
            }
        }
    } catch (_) {}
    return globalBotSleep;
}

function setGlobalBotSleepState(val, source = 'unknown') {
    globalBotSleep = Boolean(val);
    lastBotSleepReadAt = Date.now();
    try {
        fs.writeFileSync(
            BOT_SLEEP_STATE_FILE,
            JSON.stringify({ isSleeping: globalBotSleep, updatedAt: new Date().toISOString(), source }, null, 2)
        );
    } catch (err) {
        console.warn('[Bot Sleep State] No se pudo persistir bot_sleep_state.json:', err.message);
    }
    return globalBotSleep;
}

getGlobalBotSleepState(true);
let cachedProviderPhones = new Set();
let lastProviderFetch = 0;

async function isProviderSender(userId) {
    if (!userId) return false;
    
    // 1. Obtener número limpio y buscar teléfono real si es un @lid
    let clean = userId.replace('@c.us', '').replace('@lid', '').replace(/\D/g, '');
    let realPhone = clean;

    if (userId.includes('@lid') || clean.length > 12) {
        try {
            const { pool } = require('./database');
            const [rows] = await pool.query('SELECT customer_phone FROM chats WHERE chat_id = ? AND customer_phone IS NOT NULL LIMIT 1', [userId]);
            if (rows && rows.length > 0 && rows[0].customer_phone) {
                realPhone = rows[0].customer_phone.replace(/\D/g, '');
            }
        } catch (e) {}
    }

    // 2. Refrescar caché de proveedores cada 30s
    if (Date.now() - lastProviderFetch > 30000) {
        try {
            const { pool } = require('./database');
            const [rows] = await pool.query("SELECT DISTINCT phone FROM provider_credentials WHERE phone IS NOT NULL AND phone != ''");
            const newSet = new Set();
            for (const r of rows) {
                const p = (r.phone || '').replace(/\D/g, '');
                if (p) {
                    newSet.add(p);
                    if (p.startsWith('57') && p.length > 10) newSet.add(p.substring(2));
                }
            }
            // Agregar identificadores conocidos de proveedores principales
            newSet.add('573027892574');
            newSet.add('3027892574');
            newSet.add('249723021713571'); // JID @lid de Spotinet Shop
            cachedProviderPhones = newSet;
            lastProviderFetch = Date.now();
        } catch (e) {
            console.error('[Provider Check Error]:', e.message);
        }
    }
    
    for (const provPhone of cachedProviderPhones) {
        if (clean === provPhone || clean.endsWith(provPhone) || provPhone.endsWith(clean) ||
            realPhone === provPhone || realPhone.endsWith(provPhone) || provPhone.endsWith(realPhone)) {
            return true;
        }
    }
    return false;
}

function isExplicitPaymentMessage(text) {
    if (!text) return false;
    const clean = text.toLowerCase().trim();
    // Nunca interpretar solicitudes de código, acceso, hogar o soporte como "ya pagué"
    if (/\b(c[oó]digo|godigo|code|2fa|totp|otp|pin|hogar|enlace|link|contrase[nñ]a|clave|correo|perfil|usuario|sesi[oó]n)\b/i.test(clean)) {
        return false;
    }
    const explicitPaymentPhrases = [
        "ya pagu", "ya realice el pago", "ya realice pago", "ya hice el pago", "ya hice pago",
        "ya transferi", "ya transferí", "ya deposite", "ya deposité", "ya envie el pago", "ya envié el pago",
        "ya mande el pago", "ya mandé el pago", "ya consigne", "ya consigné",
        "comprobante de pago", "comprobante", "pantallazo del pago", "aqui esta el pago", "aquí está el pago",
        "listo el pago", "ya cancele", "ya cancelé", "pagado", "ya se pago", "ya se pagó",
        "acabo de pagar", "acabo de transferir", "consignado", "transferido"
    ];
    return explicitPaymentPhrases.some(phrase => clean.includes(phrase));
}

let globalLastPaymentUserId = null; // Memoria del último usuario que envió un comprobante o pidió ayuda
const messageQueues = new Map(); // Cola para agrupar mensajes por usuario
const lastResponseTimestamps = new Map(); // Para evitar múltiples respuestas seguidas
const faultAlertCooldowns = new Map(); // Evita alertas repetitivas de fallos prematuros (cooldown de 6h)
const BATCH_INTERVAL = 12000; // 12 segundos para agrupar mensajes
const RESPONSE_COOLDOWN = 15000; // 15 segundos entre respuestas automáticas (evita ráfagas separadas)
global.supportQueue = []; // Cola global de soporte anti-spam
const {
    startPurchaseProcess,
    handleSubscriptionInterest,
    handleAwaitingPurchasePlatforms,
    handleSelectingPlans,
    handleAddingPlatform
} = require('./salesService');

const {
    handleCobrosParser,
    handleAwaitingCobrosConfirmation,
    processCheckPrices,
    handleAutoCobros
} = require('./billingService');

const { recordNewSale, suggestFreeSlotsForManualItems } = require('./salesRegistryService');
const {
    handleBatchUnanswered,
    showAdminFunctions,
    handleAdminPaymentConfirmation,
    processPendingChats,
    handleSendManualPaymentMethods,
    showDetailedHelp,
    getUpcomingExpirationsReport,
    getNetflixMatchReport,
    handleAdminSuggestions,
    executeTestMode,
    executePaymentValidation,
    applyLabelToChat,
    removeLabelFromChat
} = require('./adminService');


// Crear servidor Express
const PROCESS_ROLE = (process.env.PROCESS_ROLE || 'all').toLowerCase(); // 'api' | 'worker' | 'all'
const IS_API_ONLY = PROCESS_ROLE === 'api';
const IS_WORKER_ONLY = PROCESS_ROLE === 'worker';
const {
    createWaWorkerProxyMiddleware,
    createRemoteWaClientProxy,
    registerInternalWaBridgeRoutes,
    callWorkerBridge
} = require('./services/waBridgeProxy');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
const { securityHeadersMiddleware, createRateLimiter } = require('./securityMiddleware');
app.use(securityHeadersMiddleware);

const loginRateLimiter = createRateLimiter({
    name: 'admin-login',
    windowMs: 15 * 60 * 1000,
    maxAttempts: 6,
    message: 'Demasiados intentos de inicio de sesión fallidos.'
});
const forgotPasswordRateLimiter = createRateLimiter({
    name: 'admin-forgot-password',
    windowMs: 15 * 60 * 1000,
    maxAttempts: 3,
    message: 'Demasiadas solicitudes de código de recuperación.'
});
const resetPasswordRateLimiter = createRateLimiter({
    name: 'admin-reset-password',
    windowMs: 15 * 60 * 1000,
    maxAttempts: 5,
    message: 'Demasiados intentos de verificación de código.'
});
const changePasswordRateLimiter = createRateLimiter({
    name: 'admin-change-password',
    windowMs: 15 * 60 * 1000,
    maxAttempts: 5,
    message: 'Demasiados intentos de cambio de contraseña.'
});
app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin']
}));
if (IS_API_ONLY) {
    app.use(createWaWorkerProxyMiddleware());
}
app.use(express.json({
    limit: '20mb',
    verify: (req, res, buf) => {
        req.rawBody = buf;
    }
}));
if (!IS_API_ONLY) {
    registerInternalWaBridgeRoutes(app, () => client, () => currentWhatsappStatus);
}
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Configure Multer for images
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, 'uploads/')
    },
    filename: function (req, file, cb) {
        cb(null, Date.now() + '_' + file.originalname)
    }
});
const upload = multer({ storage: storage });

// Main App Routes
const soundboxRouter = require("./soundboxService");
app.use("/api/soundbox", soundboxRouter);

app.get('/', (req, res) => {
    res.send('Hola, mundo! This is Sheerit Whatbot Express Server.');
});

// Helper interno para resolver la intención por IA + Link directo de YouTube/Music/Spotify
async function resolveMusicLink(query) {
    let aiResult = null;
    try {
        const { callDeepSeek } = require('./aiService');
        const systemPrompt = 'Eres un asistente musical para iOS Shortcuts y Siri. El usuario te dará un comando de voz como "oye siri reproduce X" o "pon la canción Y". Extrae el título exacto de la canción, el artista y genera el término ideal de búsqueda para encontrar el video o audio oficial. Responde ÚNICAMENTE un objeto JSON válido con los campos: "song" (título de la canción), "artist" (nombre del artista), "searchTerm" (término de búsqueda limpio).';
        const rawContent = await callDeepSeek(query, systemPrompt, true);
        if (rawContent) {
            aiResult = typeof rawContent === 'object' ? rawContent : JSON.parse(rawContent.replace(/```json/g, '').replace(/```/g, '').trim());
        }
    } catch (aiErr) {
        console.warn("[Music API] ⚠️ Error en consulta de IA, continuando con búsqueda limpia:", aiErr.message);
    }

    const songTitle = aiResult?.song || query.replace(/^(oye\s+siri\s+)?reproduce\s+/i, '').trim();
    const artistName = aiResult?.artist || "";
    const searchTerm = aiResult?.searchTerm || `${songTitle} ${artistName}`.trim();

    let ytData = null;
    try {
        const ytUrl = 'https://www.youtube.com/results?search_query=' + encodeURIComponent(searchTerm);
        const ytRes = await fetch(ytUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8'
            }
        });
        const html = await ytRes.text();
        const match = html.match(/"videoId":"([a-zA-Z0-9_-]{11})"/);
        if (match && match[1]) {
            ytData = {
                videoId: match[1],
                url: `https://www.youtube.com/watch?v=${match[1]}`,
                musicUrl: `https://music.youtube.com/watch?v=${match[1]}`
            };
        }
    } catch (ytErr) {
        console.warn("[Music API] ⚠️ Error extrayendo link de YouTube:", ytErr.message);
    }

    const directUrl = ytData?.url || `https://www.youtube.com/results?search_query=${encodeURIComponent(searchTerm)}`;
    const musicUrl = ytData?.musicUrl || directUrl;
    const spotifyUrl = `https://open.spotify.com/search/${encodeURIComponent(searchTerm)}`;

    return {
        query,
        song: songTitle,
        artist: artistName,
        searchTerm,
        url: directUrl,
        musicUrl,
        spotifyUrl,
        youtubeVideoId: ytData?.videoId || null
    };
}

// 1. Endpoint JSON Completo (/api/music/search)
app.all('/api/music/search', express.json(), async (req, res) => {
    try {
        const query = req.query.q || req.query.query || req.body?.q || req.body?.query || req.body?.prompt || "";
        if (!query || !query.trim()) {
            return res.status(400).json({ success: false, message: "Proporciona el comando en el parámetro 'q' o 'query'." });
        }

        const data = await resolveMusicLink(query);

        if (req.query.format === 'text' || req.query.raw === 'true' || req.headers.accept?.includes('text/plain')) {
            res.setHeader('Content-Type', 'text/plain');
            return res.send(data.url);
        }

        return res.json({
            success: true,
            ...data,
            shortcutAction: "open_url",
            message: `Coincidencia encontrada para "${data.song}"${data.artist ? ' de ' + data.artist : ''}`
        });
    } catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
});

// 2. Endpoint Texto Plano (/api/music/link) -> Devuelve ÚNICAMENTE la URL en texto plano
app.all('/api/music/link', express.json(), async (req, res) => {
    try {
        const query = req.query.q || req.query.query || req.body?.q || req.body?.query || req.body?.prompt || "";
        if (!query || !query.trim()) {
            return res.status(400).send("Falta parámetro q");
        }
        const data = await resolveMusicLink(query);
        res.setHeader('Content-Type', 'text/plain');
        return res.send(data.url);
    } catch (error) {
        return res.status(500).send("Error procesando link");
    }
});

// 3. Endpoint Redirección HTTP 302 (/api/music/play) -> Redirecciona directamente a la URL
app.get('/api/music/play', async (req, res) => {
    try {
        const query = req.query.q || req.query.query || "";
        if (!query.trim()) {
            return res.status(400).send("Por favor proporciona el parámetro 'q'.");
        }
        const data = await resolveMusicLink(query);
        return res.redirect(302, data.url);
    } catch (err) {
        return res.status(500).send("Error procesando redirección.");
    }
});

// Netflix Verification Endpoint
app.post('/api/netflix/verify', async (req, res) => {
    try {
        const { phone, email } = req.body;
        let clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';

        // Clean IP (remove ipv6 wrapper if present)
        if (clientIp.includes('::ffff:')) {
            clientIp = clientIp.replace('::ffff:', '');
        }

        const { getAccountsByPhone, updateExcelData } = require('./apiService');
        let userAccounts = [];
        const isDemo = (typeof isDemoClientPhone === 'function') ? isDemoClientPhone(phone) : (phone === '000' || phone === '57000');
        if (isDemo && typeof DEMO_ACCOUNTS_LIST !== 'undefined') {
            userAccounts = DEMO_ACCOUNTS_LIST.filter(a => (a.Streaming || '').toUpperCase().includes('NETFLIX'));
        } else {
            userAccounts = await getAccountsByPhone(phone);
        }

        // All netflix accounts for this user
        const allNetflixAccounts = userAccounts.filter(c => {
            const streamingName = (c.Streaming || "").toLowerCase();
            return streamingName.includes('netflix');
        });

        if (allNetflixAccounts.length === 0 && userAccounts.length === 0) {
            return res.status(404).json({ success: false, message: "No se encontró cuenta de Netflix asociada a este número." });
        }

        // Selected account: if email provided, match by email, otherwise default to first
        let netflixAcct = null;
        if (email) {
            const cleanTargetEmail = String(email).trim().toLowerCase();
            netflixAcct = allNetflixAccounts.find(c => (c.correo || "").trim().toLowerCase() === cleanTargetEmail)
                       || userAccounts.find(c => (c.correo || "").trim().toLowerCase() === cleanTargetEmail);
        }

        if (!netflixAcct) {
            netflixAcct = allNetflixAccounts.find(c => !(c.Streaming || "").toLowerCase().includes('extra'))
                       || allNetflixAccounts[0]
                       || userAccounts[0];
        }

        if (!netflixAcct) {
            return res.status(404).json({ success: false, message: "No se encontró cuenta de Netflix asociada a este número." });
        }

        const formattedAccountsList = allNetflixAccounts.map(a => ({
            email: a.correo || '',
            profile: a.Nombre || a.Perfil || a.perfil || 'Perfil',
            platform: (a.Streaming || 'NETFLIX').toUpperCase()
        }));

        // Capture the IP in the background into Microsoft Graph Excels (without technical text for the client)
        if (netflixAcct._rowNumber && clientIp) {
            try {
                const oldOperador = (netflixAcct.operador || netflixAcct.Operador || "").toString();
                let newOperadorRecord = oldOperador;

                if (!oldOperador.includes(clientIp)) {
                    newOperadorRecord = oldOperador ? `${oldOperador} | IP: ${clientIp}` : `IP: ${clientIp}`;
                    await updateExcelData(netflixAcct._rowNumber, { "operador": newOperadorRecord });
                    console.log(`[NETFLIX API] Saved IP ${clientIp} for @${phone} (Row ${netflixAcct._rowNumber})`);
                }
            } catch (err) {
                console.warn('[NETFLIX API] Failed to update IP in excel:', err.message);
            }
        }

        // Automated Netflix code/link extraction with retry loop
        let code = null;
        let link = null;
        let isConfirmed = false;
        try {
            const { findRecentCodes } = require('./gmailService');
            // Intentar hasta 4 veces con pausa de 2s para dar tiempo a que Netflix entregue el email
            for (let attempt = 0; attempt < 4; attempt++) {
                console.log(`[NETFLIX API] Checking recent codes for ${netflixAcct.correo} (Attempt ${attempt + 1})...`);
                // Tolerancia de 45 minutos para enlaces de Hogar / códigos (ordenados del más reciente al más antiguo)
                const rawRecentCodes = await findRecentCodes(netflixAcct.correo, 45, 'netflix');
                const recentCodes = Array.isArray(rawRecentCodes)
                    ? [...rawRecentCodes].sort((a, b) => (a.time ?? 999) - (b.time ?? 999))
                    : [];
                
                // 1. Buscar enlace prioritario de actualización de hogar o código temporal de viaje
                const updateMail = recentCodes.find(item => item.link && (
                    item.link.includes('update-primary-location') ||
                    item.link.includes('update_household') ||
                    item.link.includes('update-household') ||
                    item.link.includes('travel/verify')
                ));

                // 2. Buscar si ya se confirmó el hogar recientemente
                const forceRefresh = Boolean(req.body?.forceRefresh || req.query?.forceRefresh);
                const confirmedMail = !forceRefresh ? recentCodes.find(item =>
                    (item.subject || "").toLowerCase().includes('se ha confirmado tu hogar') ||
                    (item.snippet || "").toLowerCase().includes('se ha confirmado tu hogar')
                ) : null;

                // Priorizar enlace de actualización si existe o si no hay confirmación posterior
                // NOTA: item.time son MINUTOS transcurridos desde que llegó el correo (menor = más reciente)
                if (updateMail && confirmedMail) {
                    const updateMins = typeof updateMail.time === 'number' ? updateMail.time : 9999;
                    const confirmedMins = typeof confirmedMail.time === 'number' ? confirmedMail.time : 9999;
                    if (updateMins <= confirmedMins || forceRefresh) {
                        link = updateMail.link;
                        code = updateMail.code;
                        console.log(`[NETFLIX API] Found newer Netflix Hogar link for ${netflixAcct.correo} (${updateMins}m vs ${confirmedMins}m): Link=${link}`);
                        break;
                    } else {
                        isConfirmed = true;
                        link = updateMail.link;
                        console.log(`[NETFLIX API] Netflix household confirmed, preserving link fallback for ${netflixAcct.correo}`);
                        break;
                    }
                } else if (updateMail) {
                    link = updateMail.link;
                    code = updateMail.code;
                    console.log(`[NETFLIX API] Found Netflix Hogar link for ${netflixAcct.correo}: Link=${link}`);
                    break;
                } else if (confirmedMail && !forceRefresh) {
                    isConfirmed = true;
                    console.log(`[NETFLIX API] Netflix household already confirmed for ${netflixAcct.correo}`);
                    break;
                }

                // 3. Fallback a cualquier código o enlace válido de Netflix (excluyendo enlaces de cambio de contraseña)
                const isPasswordUrl = (url) => {
                    if (!url) return false;
                    const lowerUrl = String(url).toLowerCase();
                    return lowerUrl.includes('/password') || lowerUrl.includes('lkid=url_password') || lowerUrl.includes('password-reset') || lowerUrl.includes('forgot-password') || lowerUrl.includes('reset-password') || lowerUrl.includes('reset_password');
                };
                const isValidNetflixFallbackLink = (url) => {
                    if (!url || isPasswordUrl(url)) return false;
                    const lowerUrl = String(url).toLowerCase();
                    return lowerUrl.includes('update-primary-location') || lowerUrl.includes('update_household') || lowerUrl.includes('update-household') || lowerUrl.includes('travel/verify') || lowerUrl.includes('manageaccountaccess') || lowerUrl.includes('nftoken=') || lowerUrl.includes('verify');
                };
                const netflixMail = recentCodes.find(item => {
                    const isNetflixItem = (item.subject || "").toLowerCase().includes('netflix') ||
                        (item.snippet || "").toLowerCase().includes('netflix');
                    if (!isNetflixItem) return false;
                    const hasValidLink = isValidNetflixFallbackLink(item.link);
                    // Para códigos de 4 dígitos sin enlace, exigir que sean recientes (<= 15 min) para no repetir el mismo código viejo
                    const hasRecentFourDigitCode = item.code && /^\d{4}$/.test(String(item.code).trim()) && (item.time === undefined || item.time <= 15);
                    return hasValidLink || hasRecentFourDigitCode;
                });

                if (netflixMail) {
                    code = (netflixMail.code && /^\d{4}$/.test(String(netflixMail.code).trim())) ? netflixMail.code : null;
                    link = isValidNetflixFallbackLink(netflixMail.link) ? netflixMail.link : null;
                    if (code || link) {
                        console.log(`[NETFLIX API] Found Netflix code/link for ${netflixAcct.correo}: Code=${code}, Link=${link}`);
                        break;
                    }
                }

                if (attempt < 3) {
                    await new Promise(r => setTimeout(r, 2000));
                }
            }
        } catch (mailErr) {
            console.error(`[NETFLIX API] Failed to search Netflix codes for ${netflixAcct.correo}:`, mailErr.message);
        }

        if (isConfirmed) {
            return res.json({
                success: true,
                message: "¡Tu hogar de Netflix ya se encuentra confirmado y activo! Si tu televisor aún solicita confirmación, genera un nuevo enlace desde la TV y pulsa 'Reintentar'.",
                account: netflixAcct.correo,
                accounts: formattedAccountsList,
                link: link || null,
                isConfirmed: true,
                canRequestNewLink: true
            });
        }

        if (!code && !link) {
            const tokenPath = path.resolve(__dirname, 'tokens', `token_${netflixAcct.correo.toLowerCase().trim()}.json`);
            if (!fs.existsSync(tokenPath)) {
                return res.json({
                    success: false,
                    message: `La bandeja de correo de la cuenta (${netflixAcct.correo}) requiere atención de un asesor. Por favor solicita el código al soporte técnico para recibirlo manualmente.`,
                    account: netflixAcct.correo,
                    accounts: formattedAccountsList
                });
            } else {
                return res.json({
                    success: false,
                    message: `Aún no detectamos el correo de Netflix para ${netflixAcct.correo}. Asegúrate de haber presionado "Actualizar Hogar" o "Enviar correo" en tu TV y pulsa "Consultar Código" de nuevo en 10 segundos.`,
                    account: netflixAcct.correo,
                    accounts: formattedAccountsList
                });
            }
        }

        let shortLink = null;
        if (link) {
            try {
                const { shortenUrl } = require('./urlShortenerService');
                shortLink = await shortenUrl(link);
            } catch (shortErr) {
                shortLink = link;
            }
        }
        const isTempAccessLink = link && String(link).toLowerCase().includes('travel/verify');

        res.json({
            success: true,
            message: link
                ? (isTempAccessLink
                    ? `¡Enlace de Código Temporal encontrado! Haz clic en el botón rojo de abajo para abrir Netflix y ver tu código de 4 dígitos.`
                    : `¡Enlace de Hogar encontrado! Haz clic en el botón rojo de abajo para autorizar este dispositivo en tu televisor.`)
                : `¡Código generado con éxito! Ingresa el código mostrado a continuación en tu pantalla de Netflix.`,
            account: netflixAcct.correo,
            accounts: formattedAccountsList,
            code,
            link,
            shortLink
        });
    } catch (e) {
        console.error("[NETFLIX API Error]:", e);
        res.status(500).json({ error: e.message });
    }
});

// Public Endpoint to get recommended combo based on high stock (libres)
const COMBO_CACHE_FILE = path.join(__dirname, 'recommended_combo.json');

async function updateRecommendedComboCache() {
    console.log('[COMBO CACHE] 🔄 Actualizando caché de combo recomendado...');
    try {
        const { fetchRawData } = require('./apiService');
        const rawData = await fetchRawData();

        const stockMap = {};
        rawData.forEach(row => {
            const streaming = (row.Streaming || '').trim();
            if (!streaming) return;

            const name = (row.Nombre || '').toLowerCase().trim();
            const wa = (row.whatsapp || '').trim();
            const isLibre = !wa && (name === 'libre' || name === '');

            if (isLibre) {
                stockMap[streaming] = (stockMap[streaming] || 0) + 1;
            }
        });

        // Sort platforms by count of free spots descending
        const sortedPlatforms = Object.entries(stockMap)
            .sort((a, b) => b[1] - a[1])
            .map(entry => entry[0]);

        const data = {
            success: true,
            sortedPlatforms,
            stockMap,
            updatedAt: new Date().toISOString()
        };

        fs.writeFileSync(COMBO_CACHE_FILE, JSON.stringify(data, null, 2));
        console.log('[COMBO CACHE] ✅ Caché de combo recomendado actualizada con éxito.');
        return data;
    } catch (e) {
        console.error('[COMBO CACHE] ❌ Error actualizando caché:', e.message);
        return null;
    }
}

// Programar actualización cada hora
setInterval(() => {
    updateRecommendedComboCache().catch(console.error);
}, 60 * 60 * 1000);

// Ejecutar una vez al arrancar de forma asíncrona
setTimeout(() => {
    updateRecommendedComboCache().catch(console.error);
}, 10000);

app.get('/api/public/recommended-combo', async (req, res) => {
    try {
        if (fs.existsSync(COMBO_CACHE_FILE)) {
            const cached = JSON.parse(fs.readFileSync(COMBO_CACHE_FILE, 'utf8'));
            // Si la caché tiene más de 1 hora, disparar actualización silenciosa en segundo plano
            const ageMs = Date.now() - new Date(cached.updatedAt).getTime();
            if (ageMs > 60 * 60 * 1000) {
                updateRecommendedComboCache().catch(console.error);
            }
            return res.json(cached);
        }

        // Fallback si no existe la caché
        const data = await updateRecommendedComboCache();
        if (data) {
            return res.json(data);
        }
        res.status(500).json({ error: 'No se pudo generar el combo' });
    } catch (e) {
        console.error("[Recommended Combo API Error]:", e);
        res.status(500).json({ error: e.message });
    }
});


// Admin Dashboard Endpoints
app.get('/api/admin/clients', async (req, res) => {
    const localCachePath = require('path').join(__dirname, 'excel_cache.json');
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
        const { fetchCustomersData } = require('./apiService');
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

app.get('/api/admin/web-sales/pending', async (req, res) => {
    try {
        const { pool } = require('./database');
        const [rows] = await pool.query('SELECT * FROM web_sales_pending ORDER BY createdAt DESC');
        res.json({ success: true, sales: rows });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/admin/web-sales/approved', async (req, res) => {
    try {
        const { pool } = require('./database');
        const [rows] = await pool.query('SELECT * FROM web_sales_approved ORDER BY approvedAt DESC');
        res.json({ success: true, sales: rows });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/admin/system-health', async (req, res) => {
    try {
        const { getOneDriveHealth } = require('./apiService');
        const { getOneDriveTokenInfo } = require('./oneDriveAuthService');
        const health = getOneDriveHealth();
        const tokenInfo = getOneDriveTokenInfo();
        let waStatusLive = (typeof currentWhatsappStatus !== 'undefined' && currentWhatsappStatus) ? currentWhatsappStatus : 'DISCONNECTED';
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
                hasQr: (typeof latestQrCode !== 'undefined') && Boolean(latestQrCode),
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
        const { startOneDriveRenewal } = require('./oneDriveAuthService');
        let codeInfo = null;

        startOneDriveRenewal(async (info) => {
            codeInfo = info;
            const activeClient = (typeof global !== 'undefined' ? global.client : null) || (typeof client !== 'undefined' ? client : null);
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

app.post('/api/admin/web-sales/pending/approve', express.json(), async (req, res) => {
    try {
        const { orderId } = req.body;
        if (!orderId) return res.status(400).json({ success: false, error: 'OrderId is required' });
        const result = await approveBoldOrder(orderId);
        if (result.status === 'APPROVED') {
            return res.json({ success: true, message: 'Venta pendiente aprobada exitosamente y notificada por WhatsApp', sale: result.sale });
        }
        res.status(404).json({ success: false, error: 'Venta no encontrada en pendientes' });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/admin/web-sales/pending/delete', express.json(), async (req, res) => {
    try {
        const { orderId } = req.body;
        if (!orderId) return res.status(400).json({ success: false, error: 'OrderId is required' });
        const { pool } = require('./database');
        const [result] = await pool.query('DELETE FROM web_sales_pending WHERE order_id = ?', [orderId]);
        if (result.affectedRows > 0) {
            return res.json({ success: true, message: 'Venta pendiente eliminada' });
        }
        res.status(404).json({ success: false, error: 'Venta no encontrada' });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

const crypto = require('crypto');

app.post('/api/bold/generate-token', async (req, res) => {
    try {
        let { platform, customer, numbers, amount, description, customerPhone, customerName, tenantSlug } = req.body;

        // Soporte para Retailer OS / StoreBuilder (envía amount, description, customerPhone, customerName, tenantSlug)
        if (!platform && amount && tenantSlug) {
            platform = {
                name: description || `Retailer OS: ${tenantSlug}`,
                price: amount
            };
            customer = {
                firstName: customerName || tenantSlug,
                lastName: 'RetailerOS',
                email: `${tenantSlug}@sheerit.co`,
                whatsapp: customerPhone || ''
            };
            numbers = [String(tenantSlug)];
        }

        if (!platform || !customer || !numbers) {
            return res.status(400).json({ error: 'Faltan campos obligatorios' });
        }

        const apiKey = process.env.BOLD_IDENTITY_KEY;
        const secretKey = process.env.BOLD_SECRET_KEY;
        if (!apiKey) throw new Error("Llave BOLD_IDENTITY_KEY no configurada en .env");

        const tsPart = Date.now().toString(36).toUpperCase();
        const random = Math.floor(1000 + Math.random() * 9000);
        const orderId = `inv${tsPart}${random}`;
        const amountNum = Math.round(Number(String(platform.price).replace(/\D/g, '')));
        const currency = 'COP';

        // Guardar estado pendiente en base de datos.
        const { pool } = require('./database');
        await pool.query(
            'INSERT INTO web_sales_pending (order_id, firstName, lastName, email, whatsapp, platformName, amount, numbersStr) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [
                orderId,
                customer.firstName || '',
                customer.lastName || '',
                customer.email || '',
                customer.whatsapp || '',
                platform.name,
                amountNum,
                numbers.join(',')
            ]
        );

        // Crear Link de Pago oficial de Bold vía API v1
        let paymentUrl = null;
        try {
            const cleanDescription = `Suscripcion a ${platform.name}`.replace(/[^\w\s-]/gi, '').substring(0, 50);
            const boldRes = await fetch('https://integrations.api.bold.co/online/link/v1', {
                method: 'POST',
                headers: {
                    'Authorization': `x-api-key ${apiKey}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    amount_type: 'CLOSE',
                    reference_id: orderId,
                    amount: {
                        total_amount: amountNum,
                        currency: currency
                    },
                    description: cleanDescription,
                    callback_url: `https://sheerit.co/?orderId=${orderId}&payment=success`
                })
            });

            const boldData = await boldRes.json();
            if (boldData && boldData.payload && boldData.payload.url) {
                paymentUrl = boldData.payload.url;
                const paymentLink = boldData.payload.payment_link || null;
                console.log(`[Bold API] ✅ Link de pago creado exitosamente para orden ${orderId}: ${paymentUrl} (link: ${paymentLink})`);
                if (paymentLink) {
                    try {
                        await pool.query('UPDATE web_sales_pending SET payment_link = ? WHERE order_id = ?', [paymentLink, orderId]);
                    } catch (pLinkErr) {
                        console.error('[Bold API] Error guardando payment_link:', pLinkErr.message);
                    }
                }
            } else {
                console.error("[Bold API] Error en respuesta de Bold:", boldData);
            }
        } catch (boldErr) {
            console.error("[Bold API] Error conectando con API de Bold:", boldErr.message);
        }

        const concatenated = `${orderId}${amountNum}${currency}${secretKey || ''}`;
        const integritySignature = secretKey ? crypto.createHash('sha256').update(concatenated).digest('hex') : '';

        res.json({
            orderId,
            apiKey,
            amount: amountNum.toString(),
            currency,
            description: `Suscripción a ${platform.name}`,
            tax: 'vat-19',
            integritySignature,
            paymentUrl,
            url: paymentUrl,
            redirectionUrl: `https://sheerit.co/?orderId=${orderId}&payment=success`
        });
    } catch (e) {
        console.error("Bold Generate Token Error:", e);
        res.status(500).json({ error: e.message });
    }
});

// ==================== MULTITENANT RETAILER OS STORES ====================
let retailerStoresTableReady = false;
async function ensureRetailerStoresTable(pool) {
    if (retailerStoresTableReady) return;
    await pool.query(`
        CREATE TABLE IF NOT EXISTS retailer_stores (
            slug VARCHAR(120) PRIMARY KEY,
            store_name VARCHAR(200) NOT NULL,
            business_type VARCHAR(60) DEFAULT 'general',
            owner_phone VARCHAR(40) DEFAULT '',
            city VARCHAR(100) DEFAULT '',
            logo_url MEDIUMTEXT,
            accent_color VARCHAR(30) DEFAULT '#0d9488',
            modules_json LONGTEXT,
            products_json LONGTEXT,
            status VARCHAR(30) DEFAULT 'active',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    retailerStoresTableReady = true;
}

app.post('/api/public/stores', express.json({ limit: '5mb' }), async (req, res) => {
    try {
        const {
            slug,
            storeName,
            businessType = 'general',
            ownerPhone = '',
            city = '',
            logoUrl = '',
            accentColor = '#0d9488',
            modules = {},
            products = [],
            status = 'active',
        } = req.body || {};

        const cleanSlug = String(slug || '')
            .toLowerCase()
            .trim()
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/^-+|-+$/g, '');

        if (!cleanSlug || !storeName) {
            return res.status(400).json({ success: false, error: 'Nombre de tienda y slug son obligatorios' });
        }

        const { pool } = require('./database');
        await ensureRetailerStoresTable(pool);

        await pool.query(
            `INSERT INTO retailer_stores (slug, store_name, business_type, owner_phone, city, logo_url, accent_color, modules_json, products_json, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                store_name = VALUES(store_name),
                business_type = VALUES(business_type),
                owner_phone = VALUES(owner_phone),
                city = VALUES(city),
                logo_url = VALUES(logo_url),
                accent_color = VALUES(accent_color),
                modules_json = VALUES(modules_json),
                products_json = VALUES(products_json),
                status = VALUES(status)`,
            [
                cleanSlug,
                String(storeName).trim(),
                String(businessType),
                String(ownerPhone).trim(),
                String(city).trim(),
                String(logoUrl || ''),
                String(accentColor || '#0d9488'),
                JSON.stringify(modules || {}),
                JSON.stringify(Array.isArray(products) ? products : []),
                String(status || 'active'),
            ]
        );

        // Sincronizar catálogo actualizado con cualquier Bot Studio vinculado a esta tienda
        try {
            const [linkedTenants] = await pool.query(
                'SELECT id FROM saas_bot_tenants WHERE store_slug = ?',
                [cleanSlug]
            ).catch(() => [[]]);
            if (Array.isArray(linkedTenants) && linkedTenants.length > 0) {
                const saasBotManager = require('./services/saasBotManager');
                const storePayload = {
                    slug: cleanSlug,
                    store_name: String(storeName).trim(),
                    business_type: String(businessType),
                    owner_phone: String(ownerPhone).trim(),
                    city: String(city).trim(),
                    products_json: Array.isArray(products) ? products : []
                };
                for (const tRow of linkedTenants) {
                    saasBotManager.syncRetailerStoreToTenant(tRow.id, storePayload).catch(() => {});
                }
            }
        } catch (_) {}

        res.json({
            success: true,
            slug: cleanSlug,
            url: `/tienda/${cleanSlug}`,
        });
    } catch (e) {
        console.error('[Retailer Stores] Error guardando tienda:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/public/stores/:slug', async (req, res) => {
    try {
        const cleanSlug = String(req.params.slug || '').toLowerCase().trim();
        const { pool } = require('./database');
        await ensureRetailerStoresTable(pool);

        const [rows] = await pool.query('SELECT * FROM retailer_stores WHERE slug = ? LIMIT 1', [cleanSlug]);
        if (!rows || rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Tienda no encontrada' });
        }
        const row = rows[0];
        let modules = {};
        let products = [];
        try { modules = row.modules_json ? JSON.parse(row.modules_json) : {}; } catch {}
        try { products = row.products_json ? JSON.parse(row.products_json) : []; } catch {}

        res.json({
            success: true,
            store: {
                slug: row.slug,
                storeName: row.store_name,
                businessType: row.business_type,
                ownerPhone: row.owner_phone,
                city: row.city,
                logoUrl: row.logo_url || '',
                accentColor: row.accent_color || '#0d9488',
                modules,
                products,
                status: row.status,
                updatedAt: row.updated_at,
            },
        });
    } catch (e) {
        console.error('[Retailer Stores] Error obteniendo tienda:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

app.put('/api/public/stores/:slug/products', express.json({ limit: '5mb' }), async (req, res) => {
    try {
        const cleanSlug = String(req.params.slug || '').toLowerCase().trim();
        const { products, logoUrl, accentColor, storeName, ownerPhone, city } = req.body || {};
        const { pool } = require('./database');
        await ensureRetailerStoresTable(pool);

        const [rows] = await pool.query('SELECT * FROM retailer_stores WHERE slug = ? LIMIT 1', [cleanSlug]);
        if (!rows || rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Tienda no encontrada' });
        }

        const current = rows[0];
        const nextProducts = Array.isArray(products) ? JSON.stringify(products) : current.products_json;
        const nextLogo = logoUrl !== undefined ? String(logoUrl || '') : current.logo_url;
        const nextColor = accentColor !== undefined ? String(accentColor || '#0d9488') : current.accent_color;
        const nextName = storeName !== undefined ? String(storeName).trim() : current.store_name;
        const nextPhone = ownerPhone !== undefined ? String(ownerPhone).trim() : current.owner_phone;
        const nextCity = city !== undefined ? String(city).trim() : current.city;

        await pool.query(
            `UPDATE retailer_stores SET products_json = ?, logo_url = ?, accent_color = ?, store_name = ?, owner_phone = ?, city = ? WHERE slug = ?`,
            [nextProducts, nextLogo, nextColor, nextName, nextPhone, nextCity, cleanSlug]
        );

        res.json({ success: true, slug: cleanSlug });
    } catch (e) {
        console.error('[Retailer Stores] Error actualizando catalogo:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/bold/webhook', async (req, res) => {
    try {
        const signatureHeader = req.headers['x-bold-signature'] || req.headers['x-signature'] || req.headers['bold-signature'] || '';
        const secretKey = process.env.BOLD_SECRET_KEY;

        if (secretKey && signatureHeader && req.rawBody) {
            try {
                const computedSignature = crypto.createHmac('sha256', secretKey).update(req.rawBody).digest('hex');
                if (computedSignature !== signatureHeader && computedSignature.toLowerCase() !== signatureHeader.toLowerCase()) {
                    console.log(`[Bold Webhook] Advertencia de firma. Recibida: ${signatureHeader} Calculada: ${computedSignature}`);
                }
            } catch (sigErr) {
                console.error("[Bold Webhook] Error comprobando firma:", sigErr.message);
            }
        }

        const data = req.body || {};
        const eventType = (data.type || data.event || data.event_type || '').toUpperCase();
        const status = (data.data?.status || data.status || '').toUpperCase();

        let orderId = null;
        if (data.data?.metadata?.reference) orderId = data.data.metadata.reference;
        else if (data.data?.reference) orderId = data.data.reference;
        else if (data.subject) orderId = data.subject;
        else if (data.orderId) orderId = data.orderId;
        else if (data.reference) orderId = data.reference;

        console.log(`[Bold Webhook] Evento: ${eventType}, Status: ${status}, OrderId: ${orderId}`);

        const isApproved = eventType === 'SALE_APPROVED' || eventType === 'SALE.APPROVED' || eventType === 'PAYMENT_SUCCESS' || status === 'APPROVED' || status === 'SUCCESS' || status === 'PAID';

        if (isApproved && orderId) {
            const result = await approveBoldOrder(orderId);
            if (result.status === 'APPROVED') {
                return res.json({ message: 'Compra aprobada y proceso iniciado' });
            } else {
                return res.status(404).json({ message: 'No hay datos en cache para esta orden' });
            }
        } else {
            return res.json({ message: 'Evento recibido: ' + eventType });
        }

    } catch (e) {
        console.error("Webhook Error:", e);
        res.status(500).json({ error: e.message });
    }
});

async function ensureWWebJSInjected(clientInstance) {
    if (!clientInstance || !clientInstance.pupPage) return false;
    try {
        const isOk = await clientInstance.pupPage.evaluate(() => {
            return typeof window.WWebJS !== 'undefined' && typeof window.WWebJS.getChat === 'function';
        }).catch(() => false);
        if (!isOk) {
            console.warn('[WWebJS] ⚠️ Inyección WWebJS ausente en WhatsApp Web. Re-inyectando LoadUtils...');
            try {
                const { ExposeStore } = require('whatsapp-web.js/src/util/Injected/Store');
                await clientInstance.pupPage.evaluate(ExposeStore).catch(() => {});
            } catch(e) {}
            const { LoadUtils } = require('whatsapp-web.js/src/util/Injected/Utils');
            await clientInstance.pupPage.evaluate(LoadUtils).catch(() => {});
            return true;
        }
        return true;
    } catch (e) {
        console.error('[WWebJS] Error asegurando inyección:', e.message);
        return false;
    }
}

let webSalesRenewalColumnsEnsured = false;
async function ensureWebSalesRenewalColumns(dbPool) {
    if (webSalesRenewalColumnsEnsured || !dbPool) return;
    const alterStatements = [
        'ALTER TABLE web_sales_pending ADD COLUMN payment_link VARCHAR(255) NULL',
        'ALTER TABLE web_sales_pending ADD COLUMN is_renewal TINYINT(1) DEFAULT 0',
        'ALTER TABLE web_sales_pending ADD COLUMN target_row INT NULL',
        'ALTER TABLE web_sales_pending ADD COLUMN duration_months INT DEFAULT 1'
    ];
    for (const sql of alterStatements) {
        try {
            await dbPool.query(sql);
        } catch (err) {
            if (err && err.code !== 'ER_DUP_FIELDNAME' && !String(err.message || '').includes('Duplicate column')) {
                console.warn('[Migration] Error agregando columna a web_sales_pending:', err.message);
            }
        }
    }
    webSalesRenewalColumnsEnsured = true;
}

async function approveBoldOrder(orderId) {
    const { pool } = require('./database');
    await ensureWebSalesRenewalColumns(pool);
    const [approvedRows] = await pool.query('SELECT * FROM web_sales_approved WHERE order_id = ?', [orderId]);
    if (approvedRows.length > 0) {
        return { status: 'APPROVED', sale: approvedRows[0] };
    }

    const [rows] = await pool.query('SELECT * FROM web_sales_pending WHERE order_id = ?', [orderId]);
    const customerData = rows[0];
    if (!customerData) {
        return { status: 'NOT_FOUND' };
    }

    console.log(`[Bold Approve] Procesando venta aprobada para orden ${orderId} (${customerData.firstName} ${customerData.lastName})`);

    const { recordNewSale, suggestFreeSlotsForManualItems } = require('./salesRegistryService');

    const rawWaInput = String(customerData.whatsapp || '').trim();
    let formattedPhone = rawWaInput.replace(/\D/g, '');
    // Solo anteponer 57 si es un celular colombiano de 10 dígitos (3XX...) y no trae prefijo +52 explícito
    if (formattedPhone.startsWith('52') && /^523[0-5]\d{8}$/.test(formattedPhone) && !rawWaInput.startsWith('+52')) {
        console.log(`[Bold Approve] 🇨🇴 Corrigiendo prefijo erróneo 52 a 57 para celular colombiano: ${formattedPhone}`);
        formattedPhone = '57' + formattedPhone.slice(2);
    } else if (/^3\d{9}$/.test(formattedPhone)) {
        formattedPhone = '57' + formattedPhone;
    }
    const numericPhone = parseInt(formattedPhone) || 0;

    // Flujo dedicado para planes SaaS del Bot WhatsApp IA (sheerit.co/software y /modulos)
    const isSaasBotOrder = /bot\s+whatsapp\s+ia/i.test(customerData.platformName || '') && !/bot\s+personal/i.test(customerData.platformName || '');
    if (isSaasBotOrder) {
        const saasBotManager = require('./services/saasBotManager');
        await saasBotManager.ensureSaasBotTables();

        const platText = String(customerData.platformName || 'Bot WhatsApp IA');
        const platLowerSaas = platText.toLowerCase();
        const monthlyLimit = platLowerSaas.includes('scale') ? 3000 : (platLowerSaas.includes('pro') ? 1200 : 500);
        let saasDurationMonths = 1;
        if (platLowerSaas.includes('12 meses') || platLowerSaas.includes('anual')) saasDurationMonths = 12;
        else if (platLowerSaas.includes('6 meses') || platLowerSaas.includes('semestral')) saasDurationMonths = 6;
        else if (platLowerSaas.includes('3 meses') || platLowerSaas.includes('trimestral')) saasDurationMonths = 3;
        const durationDays = 30 * saasDurationMonths;

        const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        const pickBlock = (len) => Array.from(crypto.randomBytes(len), (b) => alphabet[b % alphabet.length]).join('');
        let inviteCode = `SH-${pickBlock(4)}-${pickBlock(4)}`;
        const [dupCode] = await pool.query('SELECT id FROM saas_bot_invite_codes WHERE code = ? LIMIT 1', [inviteCode]);
        if (dupCode.length > 0) inviteCode = `SH-${pickBlock(4)}-${pickBlock(4)}`;

        const amountPaid = Number(customerData.amount) || 0;
        const clientFullName = `${customerData.firstName || ''} ${customerData.lastName || ''}`.trim() || 'Cliente Web';
        const todayBogota = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
        let cashFlowEntryId = null;
        if (amountPaid > 0) {
            const desc = `Pago Web Bold Bot WhatsApp SaaS (${platText}) - ${clientFullName} (${formattedPhone || customerData.email || orderId}) [Código: ${inviteCode}]`;
            const [cfRes] = await pool.query(
                'INSERT INTO cash_flow_entries (type, platform, amount, description, entry_date, is_automated) VALUES (?, ?, ?, ?, ?, ?)',
                ['income', 'BOT SAAS', amountPaid, desc, todayBogota, 1]
            );
            cashFlowEntryId = cfRes.insertId;
        }

        await pool.query(
            `INSERT INTO saas_bot_invite_codes
             (code, plan_name, amount_paid, monthly_message_limit, duration_days, client_hint, cash_flow_entry_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [inviteCode, platText.slice(0, 80), amountPaid, monthlyLimit, durationDays, `${clientFullName} (${formattedPhone || customerData.email || ''})`.slice(0, 150), cashFlowEntryId]
        );

        await pool.query(
            'INSERT INTO web_sales_approved (order_id, firstName, lastName, email, whatsapp, platformName, amount, numbersStr, createdAt, payment_link) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
                orderId,
                customerData.firstName || '',
                customerData.lastName || '',
                customerData.email || '',
                customerData.whatsapp || '',
                customerData.platformName || '',
                amountPaid,
                customerData.numbersStr || '',
                customerData.createdAt ? new Date(customerData.createdAt) : null,
                customerData.payment_link || null
            ]
        );
        await pool.query('DELETE FROM web_sales_pending WHERE order_id = ?', [orderId]);

        try {
            if (client && client.pupPage) {
                await ensureWWebJSInjected(client);
            }
            const last10 = formattedPhone.slice(-10);
            let targetJid = formattedPhone ? `${formattedPhone}@c.us` : null;
            if (last10.length >= 10) {
                const [lidRows] = await pool.query(
                    "SELECT chat_id FROM chats WHERE (customer_phone = ? OR customer_phone LIKE ?) ORDER BY last_message_time DESC LIMIT 1",
                    [formattedPhone, `%${last10}`]
                ).catch(() => [[]]);
                if (lidRows && lidRows[0]?.chat_id) {
                    targetJid = lidRows[0].chat_id;
                }
            }
            const welcomeMsg =
                `¡Hola ${customerData.firstName || clientFullName}! 👋🎉\n\n` +
                `Confirmamos tu pago exitoso por *${platText}*.\n\n` +
                `🔑 *Tu Código de Activación:* \`${inviteCode}\`\n` +
                `📅 *Vigencia:* ${durationDays} días (${monthlyLimit.toLocaleString('es-CO')} mensajes IA/mes)\n\n` +
                `🚀 *Cómo activar tu bot ahora mismo:*\n` +
                `1. Ingresa a 👉 https://sheerit.co/mi-bot\n` +
                `2. Pulsa *"Crear Cuenta"* e introduce tu código \`${inviteCode}\`\n` +
                `3. Escanea el código QR (o código de 8 dígitos) desde tu WhatsApp\n\n` +
                `Si necesitas ayuda configurando tus flujos o instrucciones, escríbenos por aquí. ¡Bienvenido a Sheerit! 🤖✨`;

            if (targetJid && client && client.sendMessage) {
                await client.sendMessage(targetJid, welcomeMsg).catch(async (err) => {
                    if (formattedPhone && targetJid !== `${formattedPhone}@c.us`) {
                        await client.sendMessage(`${formattedPhone}@c.us`, welcomeMsg).catch(() => {});
                    } else {
                        console.warn(`[Bold Approve SaaS] No se pudo enviar WhatsApp a ${targetJid}:`, err.message);
                    }
                });
            }
            if (GROUP_ID && client && client.sendMessage) {
                const adminMsg =
                    `🎉 *NUEVA VENTA BOT WHATSAPP IA SAAS (BOLD)*\n` +
                    `👤 Cliente: ${clientFullName}\n` +
                    `📱 WhatsApp: +${formattedPhone || 'N/A'}\n` +
                    `📧 Correo: ${customerData.email || 'N/A'}\n` +
                    `📦 Plan: *${platText}*\n` +
                    `💰 Total pagado: *$${amountPaid.toLocaleString('es-CO')} COP*\n` +
                    `🔑 Código generado: \`${inviteCode}\` (${monthlyLimit} msgs / ${durationDays}d)\n` +
                    `✅ Ya quedó registrado en Flujo de Caja y enviado para activación en https://sheerit.co/mi-bot.`;
                await client.sendMessage(GROUP_ID, adminMsg).catch(() => {});
            }
        } catch (saasNotifyErr) {
            console.warn(`[Bold Approve SaaS] Error notificando compra ${orderId}:`, saasNotifyErr.message);
        }

        return { status: 'APPROVED', sale: customerData, deliveryResults: [{ status: 'success', name: platText, inviteCode }] };
    }

    const isRenewalOrder = Boolean(Number(customerData.is_renewal));
    const parsedTargetRow = parseInt(customerData.target_row, 10);
    const explicitMonths = parseInt(customerData.duration_months, 10);

    let durationMonths = 1;
    let subscriptionType = 'mensual';
    if (!isNaN(explicitMonths) && explicitMonths >= 1) {
        durationMonths = explicitMonths;
        if (durationMonths === 12) subscriptionType = 'anual';
        else if (durationMonths === 6) subscriptionType = 'semestral';
        else if (durationMonths === 3) subscriptionType = 'trimestral';
    } else {
        const platLower = (customerData.platformName || '').toLowerCase();
        if (platLower.includes('3 meses') || platLower.includes('3 mes') || platLower.includes('trimestral')) {
            durationMonths = 3;
            subscriptionType = 'trimestral';
        } else if (platLower.includes('6 meses') || platLower.includes('6 mes') || platLower.includes('semestral')) {
            durationMonths = 6;
            subscriptionType = 'semestral';
        } else if (platLower.includes('12 meses') || platLower.includes('1 año') || platLower.includes('anual') || platLower.includes('ano')) {
            durationMonths = 12;
            subscriptionType = 'anual';
        }
    }

    const baseOrderItem = {
        platform: { name: customerData.platformName },
        months: durationMonths,
        ...(!isNaN(parsedTargetRow) && parsedTargetRow > 0 ? { rowNumber: parsedTargetRow, _rowNumber: parsedTargetRow } : {})
    };

    const userState = {
        items: [baseOrderItem],
        isRenewal: isRenewalOrder,
        total: Number(customerData.amount) || 0,
        subscriptionType: subscriptionType,
        durationMonths: durationMonths,
        nombre: `${customerData.firstName} ${customerData.lastName}`,
        phoneData: {
            raw: formattedPhone,
            numeric: numericPhone,
            excelFormatted: `'${formattedPhone}`
        }
    };

    const phoneId = `${formattedPhone}@c.us`;
    const results = await recordNewSale(phoneId, userState, "Bold Pagos", durationMonths);
    console.log("[Bold Approve] Resultados guardado en Excel via Bold:", results);

    let credentialsMsg = `¡Hola ${customerData.firstName}! 👋\n\nHemos recibido tu pago exitosamente. 🎉\n\n`;
    let hasAnyCredentials = false;
    const { getMaskedAccessData } = require('./aiService');
    const { getDynamicSupportExpectationMessage } = require('./adminService');

    results.forEach(res => {
        if (res.status === 'success' && res.correo) {
            hasAnyCredentials = true;
            const masked = getMaskedAccessData(res);

            const labelPin = (res.name || "").toLowerCase().includes('spotify') ? "DIRECCIÓN/LINK" : "PIN";
            const pinLine = res.pin ? `📌 ${labelPin}: \`${res.pin}\`\n` : "";
            const urlLine = masked.accessUrl ? `🌐 Link/Servidor: ${masked.accessUrl}\n` : "";
            const vencStr = res.vencimiento || "";
            const vencLine = vencStr ? `📅 Vence: *${vencStr}*\n` : "";

            credentialsMsg += `📺 *${masked.streamingName}*\n📧 Usuario: \`${masked.correo}\`\n🔑 Contraseña: \`${masked.clave}\`\n${urlLine}${pinLine}${vencLine}\n`;
        }
    });

    const manualItems = results.filter(res => res.status !== 'success');

    const buildManualSlotsAlertDetail = async (itemsList = []) => {
        const reservedItems = itemsList.filter(i => i.reservedInExcel);
        const unreservedItems = itemsList.filter(i => !i.reservedInExcel);
        const parts = [];
        if (reservedItems.length > 0) {
            const lines = reservedItems.map(item =>
                `• *${(item.name || '').toUpperCase()}:* ${item.correo || 'Sin correo'} (Fila ${item.rowIndex} · vence ${item.vencimiento || 'N/A'})`
            );
            parts.push(`✅ *Ya registrado en Excel (solo falta tu activación/invitación manual):*\n${lines.join('\n')}`);
        }
        if (unreservedItems.length > 0) {
            const suggested = await suggestFreeSlotsForManualItems(unreservedItems).catch(() => '');
            if (suggested) parts.push(suggested);
        }
        return parts.join('\n\n');
    };

    const isAllRenewals = isRenewalOrder || (results.length > 0 && results.every(r => r.type === 'renewal'));

    // Intentar entrega por WhatsApp de forma segura sin abortar la aprobación en BD si falla el socket
    try {
        if (client && client.pupPage) {
            await ensureWWebJSInjected(client);
        }

        if (hasAnyCredentials && !(isAllRenewals && manualItems.length === 0)) {
            const deliveredSuccess = results.filter(res => res.status === 'success' && res.correo);
            const hasClaudeWorkspace = deliveredSuccess.some(res => res.isClaudeWorkspace);
            const onlyClaudeWorkspace = deliveredSuccess.length > 0 && deliveredSuccess.every(res => res.isClaudeWorkspace);
            const customerName = customerData.firstName || "";
            const profileTip = customerName ? `\n💡 *Importante:* Por favor crea tu perfil usando exactamente el nombre *${customerName}* (como está registrado en nuestro sistema) para poder llevar el control de tu cuenta. 😊` : `\n💡 *Importante:* Por favor crea tu perfil usando tu nombre registrado en nuestro sistema para poder llevar el control de tu cuenta. 😊`;
            const claudeTip = `\n💡 *Tip:* Ingresa en https://sheerit.co/claude con tu usuario y contraseña. Incluye *$100.000 COP en créditos reales* ($23.81 USD/mes) con *Claude Sonnet 5.5* y *Claude Haiku 5.5* + saldo en tiempo real. Puedes cambiar tu contraseña desde el ícono 🔑.`;

            if (onlyClaudeWorkspace) {
                credentialsMsg += claudeTip;
            } else {
                credentialsMsg += profileTip;
                if (hasClaudeWorkspace) credentialsMsg += claudeTip;
            }

            if (manualItems.length > 0) {
                const manualPlats = manualItems.map(item => item.name.toUpperCase()).join(', ');
                const expectation = getDynamicSupportExpectationMessage();
                credentialsMsg += `\n\n⚠️ *Nota:* Tu servicio de *${manualPlats}* requiere activación manual o invitación familiar. ${expectation}`;
                try {
                    const groupChat = await client.getChatById(GROUP_ID);
                    if (groupChat) {
                        const slotsDetail = await buildManualSlotsAlertDetail(manualItems);
                        await groupChat.sendMessage(`🚨 *ACTIVACIÓN MANUAL PARCIAL REQUERIDA* (@${phoneId.replace('@c.us', '')})\n` +
                            `Servicios manuales: ${manualPlats}\n` +
                            `Por favor, envíale la invitación manualmente.${slotsDetail ? `\n\n${slotsDetail}` : ''}`);
                    }
                } catch (e) { }
            }

            await client.sendMessage(phoneId, credentialsMsg);

            if (manualItems.length > 0) {
                const hasAppleOne = manualItems.some(item => {
                    const n = (item.name || "").toLowerCase();
                    return n.includes('apple one') || n.includes('appleone');
                });
                if (hasAppleOne) {
                    const appleMsg = `🤖 ¡Tu pago de *Apple One* ha sido verificado con éxito! 🎉\n\n` +
                        `Para poder enviarte la invitación familiar, por favor envíame el *correo electrónico de tu Apple ID* (el que usas en tu iPhone/iPad/iCloud).\n\n` +
                        `*(Ejemplo: miusuario@icloud.com o miusuario@gmail.com)*`;
                    await client.sendMessage(phoneId, appleMsg);
                    userStates.set(phoneId, { state: 'awaiting_apple_one_details', chatJid: phoneId, nombre: `${customerData.firstName} ${customerData.lastName}`, lastPaymentValidated: Date.now() });
                } else {
                    userStates.set(phoneId, { state: 'waiting_human', waitingCount: 1, chatJid: phoneId, nombre: `${customerData.firstName} ${customerData.lastName}`, lastPaymentValidated: Date.now() });
                }
                await applyLabelToChat(phoneId, client, ['pago', 'revisión', 'manual']).catch(() => { });
            } else {
                userStates.set(phoneId, { state: 'main_menu', nombre: `${customerData.firstName} ${customerData.lastName}`, chatJid: phoneId, lastPaymentValidated: Date.now() });
            }
        } else {
            const newManualItems = manualItems.filter(item => item.type !== 'renewal');
            const renewalItems = results.filter(item => item.type === 'renewal' || item.status === 'success');

            if (newManualItems.length > 0) {
                const hasAppleOne = newManualItems.some(item => {
                    const n = (item.name || "").toLowerCase();
                    return n.includes('apple one') || n.includes('appleone');
                });
                if (hasAppleOne) {
                    const appleMsg = `🤖 ¡Tu pago de *Apple One* ha sido verificado con éxito! 🎉\n\n` +
                        `Para poder enviarte la invitación familiar, por favor envíame el *correo electrónico de tu Apple ID* (el que usas en tu iPhone/iPad/iCloud).\n\n` +
                        `*(Ejemplo: miusuario@icloud.com o miusuario@gmail.com)*`;
                    await client.sendMessage(phoneId, appleMsg);
                    userStates.set(phoneId, { state: 'awaiting_apple_one_details', chatJid: phoneId, nombre: `${customerData.firstName} ${customerData.lastName}`, lastPaymentValidated: Date.now() });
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
                    const platformsStr = newManualItems.map(item => formatCleanPlatformTitle(item.name)).join(', ');
                    const hasOutOfStock = newManualItems.some(item => item.status === 'out_of_stock' || item.status === 'no_slots_found');
                    const allOutOfStock = newManualItems.every(item => item.status === 'out_of_stock' || item.status === 'no_slots_found');
                    const expectation = getDynamicSupportExpectationMessage();
                    if (allOutOfStock) {
                        manualMsg += `En este momento estamos aprovisionando un nuevo cupo para tu servicio de *${platformsStr}* para entregarte tus credenciales.\n\n` +
                            `${expectation}`;
                    } else {
                        manualMsg += `Noté que tu servicio de *${platformsStr}* requiere de una activación personalizada, invitación de plan familiar o asignación manual.\n\n` +
                            `${expectation}`;
                    }
                    await client.sendMessage(phoneId, manualMsg);

                    try {
                        const groupChat = await client.getChatById(GROUP_ID);
                        if (groupChat) {
                            let ticketTag = "";
                            try {
                                const ticketPrefix = hasOutOfStock ? 'Stock Agotado' : 'Activación Manual';
                                await pool.query(
                                    'INSERT INTO chats (chat_id, customer_phone, last_message_text, updated_at) VALUES (?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE updated_at = NOW()',
                                    [phoneId, phoneId.replace(/\D/g, ''), `${ticketPrefix} Bold: ${platformsStr}`]
                                );
                                const [tRes] = await pool.query(
                                    'INSERT INTO tickets (chat_id, title, description, status, priority) VALUES (?, ?, ?, ?, ?)',
                                    [
                                        phoneId,
                                        `${ticketPrefix}: ${platformsStr}`,
                                        `Pago Web Bold de ${customerData.amount || ''} para ${platformsStr}`,
                                        'open',
                                        'high'
                                    ]
                                );
                                if (tRes && tRes.insertId) ticketTag = ` (#TK-${tRes.insertId})`;
                            } catch (tErr) { }

                            const alertHeader = hasOutOfStock ? '🚨 *STOCK AGOTADO - REPONER CUENTA*' : '🚨 *ACTIVACIÓN MANUAL REQUERIDA*';
                            const alertFooter = hasOutOfStock
                                ? `No hay cupos libres en Excel para *${platformsStr}*. Por favor, repón una cuenta en Excel y envía las credenciales al cliente.`
                                : `Por favor, un asesor debe enviarle la invitación o acceso manualmente.`;
                            const slotsDetail = !hasOutOfStock
                                ? await buildManualSlotsAlertDetail(newManualItems)
                                : '';
                            await groupChat.sendMessage(`${alertHeader}${ticketTag} (@${phoneId.replace('@c.us', '')})\n` +
                                `Servicios: ${platformsStr}\n` +
                                `Monto: ${customerData.amount || ''}\n` +
                                `${alertFooter}${slotsDetail ? `\n\n${slotsDetail}` : ''}`);
                        }
                    } catch (e) { }

                    userStates.set(phoneId, { state: 'waiting_human', waitingCount: 1, chatJid: phoneId, nombre: `${customerData.firstName} ${customerData.lastName}`, lastPaymentValidated: Date.now() });
                }
                await applyLabelToChat(phoneId, client, ['pago', 'revisión', 'manual']).catch(() => { });
            } else if (renewalItems.length > 0) {
                const targetPhoneId = (renewalItems[0].targetPhoneId && renewalItems[0].targetPhoneId.includes('@')) ? renewalItems[0].targetPhoneId : phoneId;
                const renewalPlats = renewalItems.map(item => {
                    const pName = (item.name || customerData.platformName || '').toUpperCase();
                    return item.correo ? `${pName} (${item.correo})` : pName;
                }).join(', ');
                const venc = renewalItems[0].vencimiento || "";
                const vencLine = venc ? `\n📅 *Nueva fecha de vencimiento:* ${venc}` : "";
                const successMsg = `🤖 ¡Tu pago ha sido verificado con éxito! 🎉\n\nTu suscripción de *${renewalPlats}* ha sido renovada exitosamente.${vencLine}\n\n¡Gracias por renovar con Sheerit! 😊`;
                await client.sendMessage(targetPhoneId, successMsg);
                userStates.set(targetPhoneId, { state: 'main_menu', nombre: `${customerData.firstName} ${customerData.lastName}`, chatJid: targetPhoneId, lastPaymentValidated: Date.now() });
            } else {
                const successMsg = `¡Hola ${customerData.firstName}! 👋\n\nHemos recibido tu pago exitosamente y tu pedido ya está registrado en nuestro sistema. En breve te enviaremos tus credenciales.`;
                await client.sendMessage(phoneId, successMsg);
                userStates.set(phoneId, { state: 'main_menu', nombre: `${customerData.firstName} ${customerData.lastName}`, chatJid: phoneId, lastPaymentValidated: Date.now() });
            }
        }
    } catch (msgErr) {
        console.error(`[Bold Approve] ⚠️ No se pudo enviar notificación de WhatsApp para orden ${orderId} (@${phoneId}):`, msgErr.message);
    }

    try {
        await pool.query(
            'INSERT INTO web_sales_approved (order_id, firstName, lastName, email, whatsapp, platformName, amount, numbersStr, createdAt, payment_link) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
                orderId,
                customerData.firstName || '',
                customerData.lastName || '',
                customerData.email || '',
                customerData.whatsapp || '',
                customerData.platformName || '',
                customerData.amount || 0,
                customerData.numbersStr || '',
                customerData.createdAt ? new Date(customerData.createdAt) : null,
                customerData.payment_link || null
            ]
        );
        await pool.query('DELETE FROM web_sales_pending WHERE order_id = ?', [orderId]);
    } catch (dbErr) {
        console.error("Error inserting approved web sale into DB:", dbErr.message);
    }
    return { status: 'APPROVED', sale: customerData, deliveryResults: results };
}

async function reconcilePendingBoldOrders() {
    const apiKey = process.env.BOLD_IDENTITY_KEY;
    if (!apiKey) return;
    try {
        const { pool } = require('./database');
        const [pendingRows] = await pool.query(
            "SELECT order_id, payment_link FROM web_sales_pending WHERE payment_link IS NOT NULL AND payment_link != '' AND createdAt >= NOW() - INTERVAL 48 HOUR ORDER BY createdAt DESC LIMIT 20"
        );
        if (!pendingRows || pendingRows.length === 0) return;
        const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
        for (const row of pendingRows) {
            try {
                const boldRes = await fetch(`https://integrations.api.bold.co/online/link/v1/${row.payment_link}`, {
                    method: 'GET',
                    headers: { 'Authorization': `x-api-key ${apiKey}`, 'Content-Type': 'application/json' }
                });
                if (!boldRes.ok) continue;
                const boldData = await boldRes.json();
                const bState = (boldData.status || boldData.data?.status || '').toUpperCase();
                if (bState === 'PAID' || bState === 'APPROVED' || bState === 'SUCCESS') {
                    console.log(`[Bold Reconciler] 🚀 Orden pendiente ${row.order_id} (${row.payment_link}) confirmada en Bold API (${bState}). Aprobando...`);
                    await approveBoldOrder(row.order_id);
                }
            } catch (itemErr) {
                console.warn(`[Bold Reconciler] Error consultando orden ${row.order_id}:`, itemErr.message);
            }
        }
    } catch (e) {
        console.error('[Bold Reconciler] Error general:', e.message);
    }
}

setInterval(() => {
    reconcilePendingBoldOrders().catch(() => {});
}, 5 * 60 * 1000);

app.get('/api/bold/check-status/:orderId', async (req, res) => {
    try {
        const { orderId } = req.params;
        const { pool } = require('./database');

        // 1. Verificar si ya fue aprobada en MariaDB
        const [approvedRows] = await pool.query('SELECT * FROM web_sales_approved WHERE order_id = ?', [orderId]);
        if (approvedRows.length > 0) {
            return res.json({
                success: true,
                status: 'APPROVED',
                sale: approvedRows[0]
            });
        }

        // 2. Verificar si está pendiente en MariaDB
        const [pendingRows] = await pool.query('SELECT * FROM web_sales_pending WHERE order_id = ?', [orderId]);
        if (pendingRows.length === 0) {
            return res.status(404).json({ success: false, message: 'Orden no encontrada' });
        }
        const pendingSale = pendingRows[0];

        // 3. Consultar estado en tiempo real a la API de Bold o verificar parámetro de redirección exitosa
        const apiKey = process.env.BOLD_IDENTITY_KEY;
        let boldStatus = 'PENDING';
        const isSuccessRedirect = req.query.payment === 'success' || req.query.status === 'APPROVED' || req.query.status === 'success';

        if (apiKey && pendingSale.payment_link) {
            try {
                const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
                const boldRes = await fetch(`https://integrations.api.bold.co/online/link/v1/${pendingSale.payment_link}`, {
                    method: 'GET',
                    headers: {
                        'Authorization': `x-api-key ${apiKey}`,
                        'Content-Type': 'application/json'
                    }
                });

                if (boldRes.ok) {
                    const boldData = await boldRes.json();
                    const bState = (boldData.status || boldData.data?.status || '').toUpperCase();
                    if (bState === 'PAID' || bState === 'APPROVED' || bState === 'SUCCESS') {
                        boldStatus = 'APPROVED';
                    }
                }
            } catch (boldApiErr) {
                console.error("[Bold Check Status API Error]:", boldApiErr.message);
            }
        }

        // 4. Si el estado en Bold es APROBADO o viene redirigido con pago exitoso, procesar la orden inmediatamente
        if (boldStatus === 'APPROVED' || isSuccessRedirect) {
            console.log(`[Bold Check Status] 🚀 Aprobando orden ${orderId} al instante (boldStatus: ${boldStatus}, isSuccessRedirect: ${isSuccessRedirect})`);
            const approveRes = await approveBoldOrder(orderId);
            return res.json({
                success: true,
                status: 'APPROVED',
                sale: approveRes.sale
            });
        }

        return res.json({
            success: true,
            status: 'PENDING',
            message: 'Esperando confirmación del banco o Nequi...'
        });

    } catch (e) {
        console.error("Error checking Bold order status:", e);
        res.status(500).json({ success: false, error: e.message });
    }
});

// Contexto compartido en vivo para módulos de rutas HTTP desacopladas
const { registerAdminClientsRoutes } = require('./routes/adminClientsRoutes');
const { registerAdminCatalogAndAccountingRoutes, checkAccountAutomationStatus } = require('./routes/adminCatalogAndAccountingRoutes');
const { registerAdminAgentsAndPayrollRoutes, runRpaRecipe } = require('./routes/adminAgentsAndPayrollRoutes');
const { registerClientPortalRoutes, DEMO_ACCOUNTS_LIST, isDemoClientPhone, ADMIN_DEMO_RECIPIENT_PHONE } = require('./routes/clientPortalRoutes');
const { registerSaasBotRoutes } = require('./routes/saasBotRoutes');
const { registerClaudeWorkspaceRoutes } = require('./routes/claudeWorkspaceRoutes');

const routeContext = {
    getClient: () => (typeof client !== 'undefined' ? client : null),
    getGlobalBotSleep: () => getGlobalBotSleepState(true),
    setGlobalBotSleep: (val) => setGlobalBotSleepState(val, 'admin_panel'),
    getCurrentWhatsappStatus: () => (typeof currentWhatsappStatus !== 'undefined' ? currentWhatsappStatus : 'INITIALIZING'),
    getLiveWhatsappStatus: async () => {
        const localStatus = typeof currentWhatsappStatus !== 'undefined' ? currentWhatsappStatus : 'INITIALIZING';
        if (!IS_API_ONLY) return localStatus;
        try {
            const bridgeHealth = await callWorkerBridge('/internal/wa/health', null, 2500);
            return bridgeHealth.state || bridgeHealth.status || 'DISCONNECTED';
        } catch {
            return 'DISCONNECTED';
        }
    },
    processAccountVerificationCode: (...args) => processAccountVerificationCode(...args),
    ensureWebSalesRenewalColumns: (dbPool) => ensureWebSalesRenewalColumns(dbPool || require('./database').pool),
    userStates,
    pendingConfirmations,
    GROUP_ID,
    upload,
    loginRateLimiter,
    forgotPasswordRateLimiter,
    resetPasswordRateLimiter,
    changePasswordRateLimiter
};

registerAdminClientsRoutes(app, routeContext);

let probablyFinishedTickets = new Set();
let aiTicketsSummaries = new Map();
let classifiedTicketsCache = new Map(); // phone -> { lastMessage, state, summary }
let lastAiClassificationTime = 0;
const AI_CLASSIFICATION_INTERVAL = 10 * 60 * 1000; // run classification every 10 minutes to protect LLM quotas

const AI_CACHE_FILE = path.join(__dirname, 'ticket_ai_cache.json');

function loadAiClassificationCache() {
    try {
        if (fs.existsSync(AI_CACHE_FILE)) {
            const raw = fs.readFileSync(AI_CACHE_FILE, 'utf8');
            const data = JSON.parse(raw);
            if (Array.isArray(data.probablyFinished)) {
                probablyFinishedTickets = new Set(data.probablyFinished);
            }
            if (data.summaries && typeof data.summaries === 'object') {
                aiTicketsSummaries = new Map(Object.entries(data.summaries));
            }
            if (data.cache && typeof data.cache === 'object') {
                classifiedTicketsCache = new Map(Object.entries(data.cache));
            }
            console.log(`[AI Cache] 💾 ${classifiedTicketsCache.size} tickets cargados desde memoria persistente (disco).`);
        }
    } catch (err) {
        console.error('[AI Cache] Error cargando caché desde disco:', err.message);
    }
}

function saveAiClassificationCache() {
    try {
        const payload = {
            probablyFinished: Array.from(probablyFinishedTickets),
            summaries: Object.fromEntries(aiTicketsSummaries),
            cache: Object.fromEntries(classifiedTicketsCache)
        };
        fs.writeFileSync(AI_CACHE_FILE, JSON.stringify(payload, null, 2), 'utf8');
    } catch (err) {
        console.error('[AI Cache] Error guardando caché en disco:', err.message);
    }
}

// Cargar caché de tickets al inicializar el servidor
loadAiClassificationCache();

async function updateAiTicketsClassification() {
    try {
        if (!client || currentWhatsappStatus !== 'CONNECTED') {
            // Omitir clasificacion por IA si el bot no esta activo en WhatsApp
            return;
        }
        const now = Date.now();
        if (now - lastAiClassificationTime < AI_CLASSIFICATION_INTERVAL) return;
        lastAiClassificationTime = now;

        // Build list of active tickets and determine delta
        const activeTickets = [];
        const ticketsToClassify = [];
        const currentActivePhones = new Set();

        const MAX_CLASSIFY_AGE_MS = 48 * 60 * 60 * 1000;
        const MAX_PAYMENT_CLASSIFY_AGE_MS = 4 * 60 * 60 * 1000;

        for (const [userId, state] of userStates.entries()) {
            if (!state) continue;
            const stateStr = typeof state === 'object' ? state.state : state;
            const pendingStates = ['waiting_human', 'awaiting_payment_confirmation', 'waiting_admin_confirmation'];
            if (!pendingStates.includes(stateStr)) continue;

            const stateTs = typeof state === 'object'
                ? Number(state.lastMessageTime || state.lastUpdated || state.updatedAt || state.timestamp || state.mutedAt || 0)
                : 0;
            if (!stateTs || (now - stateTs) > MAX_CLASSIFY_AGE_MS) continue;
            if (stateStr === 'awaiting_payment_confirmation' && (now - stateTs) > MAX_PAYMENT_CLASSIFY_AGE_MS) continue;

            const phone = userId.replace('@c.us', '');
            currentActivePhones.add(phone);

            let lastMessage = typeof state === 'object' ? (state.lastMessage || "") : "";
            let lastMessageTime = typeof state === 'object' ? (state.lastMessageTime || null) : null;
            let summary = "";

            if (typeof state === 'object') {
                if (state.state === 'awaiting_payment_confirmation') {
                    summary = "💸 Validando Pago";
                } else if (state.state === 'waiting_human' && state.advisorReason) {
                    summary = `🚨 Motivo: "${state.advisorReason}"`;
                } else if (state.items && state.items.length > 0) {
                    const itemNames = state.items.map(it => it.platform?.name || it.platformName || '').filter(Boolean).join(', ');
                    summary = `🛒 Interés: ${itemNames}`;
                }
            }

            const timeDiff = lastMessageTime ? `${Math.round((now - lastMessageTime) / 60000)}m ago` : "unknown";
            const ticketData = {
                phone,
                nombre: (typeof state === 'object' ? state.nombre : 'Cliente') || 'Cliente',
                lastMessage: lastMessage.substring(0, 200),
                summary,
                state: stateStr,
                time: timeDiff
            };

            activeTickets.push(ticketData);

            // Compare with cache
            const cached = classifiedTicketsCache.get(phone);
            if (!cached || cached.lastMessage !== ticketData.lastMessage || cached.state !== ticketData.state || cached.summary !== ticketData.summary) {
                ticketsToClassify.push(ticketData);
            }
        }

        // Clean up stale cache items
        let cacheDirty = false;
        for (const cachedPhone of classifiedTicketsCache.keys()) {
            if (!currentActivePhones.has(cachedPhone)) {
                classifiedTicketsCache.delete(cachedPhone);
                probablyFinishedTickets.delete(cachedPhone);
                aiTicketsSummaries.delete(cachedPhone);
                cacheDirty = true;
            }
        }

        if (ticketsToClassify.length === 0) {
            if (cacheDirty) saveAiClassificationCache();
            console.log(`[AI Classification Cache] No changes in active tickets. Skipping LLM classification call.`);
            return;
        }

        const batchToClassify = ticketsToClassify.slice(0, 20);
        console.log(`[AI Classification Cache] Classifying ${batchToClassify.length} of ${ticketsToClassify.length} pending tickets (${activeTickets.length} total active).`);

        const { callDeepSeek } = require('./aiService');
        const prompt = `Analiza la siguiente lista de tickets de soporte técnico y ventas en formato JSON:
${JSON.stringify(batchToClassify, null, 2)}

Realiza dos tareas:
1. Determina cuáles de ellos están **probablemente terminados o solucionados** y ya no requieren atención inmediata de un asesor (ej. agradecimientos rápidos, respuestas afirmativas simples o inactividad tras resolver).
   *REGLAS MUY IMPORTANTES PARA DETERMINAR SI UN TICKET ESTÁ TERMINADO:*
   - Si un ticket tiene state "waiting_human" (en cola de espera de asesor humano), "awaiting_payment_confirmation" (esperando validación de pago) o "waiting_admin_confirmation", y el último mensaje es del cliente pidiendo ayuda, reclamando, saludando o consultando, NUNCA lo consideres como terminado. Estos tickets requieren atención obligatoria.
   - Solo puedes marcar como terminados (probablyFinished) aquellos tickets donde el cliente dice gracias, se despide, confirma que ya quedó solucionado, o tras una resolución explícita no ha vuelto a escribir nada relevante.
2. Genera para **CADA ticket** un resumen descriptivo en español de 3 a 5 palabras explicando el motivo real o falla técnica reportada basándote en su "lastMessage" o "summary" (ej. "Pide código de Disney", "Netflix caída de hogar", "Actualizar hogar Netflix", "Problema de facturación", "Pregunta por catálogo"). Si el cliente menciona hogar, televisión, smart tv o actualización de red en Netflix, prioriza guiar con el paso a paso de actualizar hogar. Si el "summary" ya contiene un motivo manual claro (como Pago o Interés), consérvalo.

Devuelve **únicamente** un objeto JSON estructurado así (sin marcas markdown de bloque):
{
  "probablyFinished": [],
  "summaries": {
    "573166568300": "Falla Netflix Hogar",
    "573185160611": "Solicita código Disney"
  }
}`;

        let responseJson = null;
        try {
            responseJson = await callDeepSeek(prompt, "Eres un analista experto de soporte técnico que resume problemas en 3 a 5 palabras. Responde exclusivamente con el JSON solicitado.", true);
        } catch (dsErr) {
            console.warn('[AI Classification] Error invocando DeepSeek:', dsErr.message);
        }
        const parsed = typeof responseJson === 'object' ? responseJson : JSON.parse(responseJson.replace(/```json/g, '').replace(/```/g, '').trim());

        if (parsed) {
            // Remove previous finished status for reclassified tickets before merging new results
            ticketsToClassify.forEach(t => {
                probablyFinishedTickets.delete(t.phone);
            });

            if (Array.isArray(parsed.probablyFinished)) {
                parsed.probablyFinished.forEach(p => probablyFinishedTickets.add(String(p)));
            }
            if (parsed.summaries && typeof parsed.summaries === 'object') {
                for (const [phone, sum] of Object.entries(parsed.summaries)) {
                    aiTicketsSummaries.set(phone, sum);
                }
            }

            // Update cache for these tickets
            ticketsToClassify.forEach(t => {
                classifiedTicketsCache.set(t.phone, {
                    lastMessage: t.lastMessage,
                    state: t.state,
                    summary: t.summary
                });
            });

            saveAiClassificationCache();
            console.log(`[AI Classification Cache] Re-classified ${ticketsToClassify.length} tickets. Cache size: ${classifiedTicketsCache.size}. Probably finished total: ${probablyFinishedTickets.size}`);
        }
    } catch (err) {
        console.error("[AI Classification] Error running AI batch classification:", err.message);
    }
}

app.get('/api/admin/tickets', async (req, res) => {
    try {
        // Run classification asynchronously in background
        updateAiTicketsClassification().catch(err => console.error("[AI Classification Async]", err));

        // Prevent resolved tickets from being automatically reopened during ticket list fetch
        const isTicketPermanentlyResolved = (st) => {
            if (!st || typeof st !== 'object') return false;
            if (st.state === 'resolved') return true;
            if (st.resolvedAt && (!st.lastMessageTime || st.resolvedAt >= st.lastMessageTime)) return true;
            return false;
        };

        const showAllChats = req.query.allChats === 'true';
        let targetEntries = [];

        const botWidUser = (client && client.info && client.info.wid) ? client.info.wid.user : '3118587974';
        const isBotSender = (id) => {
            if (!id) return true;
            return id.includes('3118587974') || 
                   id.includes('269285859545110') || 
                   id.includes(':') || 
                   id.includes('@broadcast') || 
                   id.includes('@g.us') ||
                   (botWidUser && id.includes(botWidUser));
        };

        if (showAllChats) {
            let dbChats = [];
            try {
                const [rows] = await pool.query(`
                    SELECT chat_id, customer_phone, last_message_text, last_message_time 
                    FROM chats 
                    WHERE chat_id NOT LIKE '%3118587974%'
                      AND chat_id NOT LIKE '%269285859545110%'
                      AND chat_id NOT LIKE '%:%'
                      AND chat_id NOT LIKE '%@g.us'
                    ORDER BY last_message_time DESC 
                    LIMIT 150
                `);
                dbChats = rows;
            } catch (dbErr) {
                console.error("Error querying db chats:", dbErr.message);
            }

            targetEntries = dbChats.filter(row => !isBotSender(row.chat_id)).map(row => {
                const userId = row.chat_id;
                const state = userStates.get(userId) || { state: 'bot_active', lastMessage: row.last_message_text, lastMessageTime: row.last_message_time ? new Date(row.last_message_time).getTime() : null };
                return [userId, state];
            });
        } else {
            targetEntries = Array.from(userStates.entries()).map(([userId, state]) => {
                if (!state || isBotSender(userId)) return null;
                const stateStr = typeof state === 'object' ? state.state : state;
                const pendingStates = ['waiting_human', 'waiting_admin_confirmation'];
                if (!pendingStates.includes(stateStr)) return null;

                // Si el estado fue puesto por mensaje saliente del asesor (recordatorio/cobro manual)
                // y el cliente aun NO ha respondido (clientWaitingSince es null), SOLO se excluye si NO está asignado a un asesor
                // y tampoco tiene un mensaje reciente del cliente sin resolver.
                // Si ya está asignado a un asesor (state.agent), debe verse en "Mis Tickets" del asesor correspondiente.
                const hasRecentClientMsg = typeof state === 'object' && state.lastMessageTime && !String(state.lastMessage || '').startsWith('🤖');
                if (typeof state === 'object' && state.waiting_human_mode === 'advisor' && !state.clientWaitingSince && !state.agent && !hasRecentClientMsg) {
                    return null;
                }

                return [userId, state];
            }).filter(Boolean);
        }

        // 1. Obtener dump de contactos de WhatsApp Web en UNA sola llamada Puppeteer
        const contactMap = new Map();
        if (client && client.pupPage) {
            try {
                const contacts = await Promise.race([
                    client.pupPage.evaluate(() => {
                        if (!window.Store || !window.Store.Contact) return [];
                        const all = window.Store.Contact._models || (window.Store.Contact.getModelsArray ? window.Store.Contact.getModelsArray() : []);
                        return all.map(c => {
                            const id = (c.id && (c.id._serialized || c.id.user || c.id)) || '';
                            const lid = (c.lid && (c.lid._serialized || c.lid.user || c.lid)) || '';
                            
                            let pn = '';
                            if (c.phoneNumber) pn = typeof c.phoneNumber === 'object' ? (c.phoneNumber.user || c.phoneNumber._serialized || '') : c.phoneNumber;
                            else if (c.pn) pn = typeof c.pn === 'object' ? (c.pn.user || c.pn._serialized || '') : c.pn;
                            else if (c.number) pn = c.number;
                            else if (c.formattedNumber) pn = c.formattedNumber;
                            else if (c.userid && !String(c.userid).includes('lid') && String(c.userid).length <= 12) pn = c.userid;
                            else if (c.__x_phoneNumber) pn = typeof c.__x_phoneNumber === 'object' ? (c.__x_phoneNumber.user || c.__x_phoneNumber._serialized || '') : c.__x_phoneNumber;
                            else if (c.__x_pn) pn = typeof c.__x_pn === 'object' ? (c.__x_pn.user || c.__x_pn._serialized || '') : c.__x_pn;
                            
                            if (!pn && window.Store.Lid && typeof window.Store.Lid.getPhoneNumber === 'function') {
                                try {
                                    const lidObj = c.lid || c.id;
                                    const resLid = window.Store.Lid.getPhoneNumber(lidObj);
                                    if (resLid) pn = typeof resLid === 'object' ? (resLid.user || resLid._serialized || '') : resLid;
                                } catch(e) {}
                            }

                            const name = c.name || c.pushname || c.shortName || '';
                            return { id, lid, pn: String(pn || ''), name };
                        });
                    }),
                    new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout contacts dump")), 2000))
                ]).catch(() => []);

                for (const c of contacts) {
                    const cleanLid = c.lid ? c.lid.split('@')[0].replace(/\D/g, '') : '';
                    const cleanId = c.id ? c.id.split('@')[0].replace(/\D/g, '') : '';
                    if (cleanLid) contactMap.set(cleanLid, c);
                    if (cleanId) contactMap.set(cleanId, c);
                }
            } catch(e) {}
        }

        // 2. Obtener datos de Excel en memoria UNA sola vez
        const { fetchRawData } = require('./apiService');
        const excelRows = await fetchRawData().catch(() => []);

        // 2.1 Sincronizar cuentas marcadas para "cortar" en Excel o con mora >= 3 días para que aparezcan SIEMPRE como tickets
        if (!showAllChats && Array.isArray(excelRows) && excelRows.length > 0) {
            const { getJsDateFromExcel, getTodayInBogota } = require('./apiService');
            const todayBogota = getTodayInBogota ? getTodayInBogota() : new Date();

            for (const row of excelRows) {
                const obs = String(row.observaciones || row.Observaciones || '').toLowerCase();
                const isAlreadyHandledObs = ['cortado', 'cancelado', 'no renovo', 'no renovó', 'retirado', 'baja', 'casilla virgen', 'libre'].some(k => obs.includes(k));
                const isExplicitCut = !isAlreadyHandledObs && (obs.includes('cortar') || obs.includes('corte'));

                // Verificar si tiene >= 3 días y <= 15 días de mora en columna 'deben' / 'vencimiento' sin promesa de pago
                let isOverdueCut = false;
                const clientDueDate = row.deben || row.Deben || row.Columna4 || row.vencimiento;
                if (clientDueDate && getJsDateFromExcel && !isAlreadyHandledObs) {
                    const jsDate = getJsDateFromExcel(clientDueDate);
                    if (jsDate && !isNaN(jsDate.getTime())) {
                        const diffDays = Math.floor((todayBogota.getTime() - jsDate.getTime()) / (1000 * 3600 * 24));
                        const isPaymentPromise = [
                            'paga el', 'pagara el', 'pagará el', 'cancela el', 'cancelará el',
                            'esperar', 'acuerdo', 'promesa', 'convenio', 'hasta el', 'hablar con',
                            'lunes', 'martes', 'miercoles', 'miércoles', 'jueves', 'viernes', 'sabado', 'sábado', 'domingo',
                            'quincena', 'fin de mes'
                        ].some(keyword => obs.includes(keyword)) || /\b(30|31|01|02|03|04|05|15)\b/.test(obs);

                        if (diffDays >= 3 && diffDays <= 15 && !isPaymentPromise) {
                            isOverdueCut = true;
                        }
                    }
                }

                if (isExplicitCut || isOverdueCut) {
                    const rawPhone = String(row.numero || row.Numero || row.telefono || row.Telefono || row.celular || '').replace(/\D/g, '');
                    if (rawPhone.length >= 10) {
                        const cleanP = rawPhone.length === 10 ? '57' + rawPhone : rawPhone;
                        const last10 = cleanP.slice(-10);
                        const destId = `${cleanP}@c.us`;

                        const curState = userStates.get(destId) || userStates.get(last10 + '@c.us') || userStates.get(cleanP) || {};
                        const curStateStr = curState ? (typeof curState === 'object' ? curState.state : curState) : null;

                        // Si ya está en 'resolved' o marcado como resuelto permanentemente, NUNCA reabrirlo durante un poll de GET /api/admin/tickets
                        // (solo un mensaje entrante real del cliente en el handler 'message' puede reabrir un ticket cerrado).
                        const isResolved = curStateStr === 'resolved' || isTicketPermanentlyResolved(curState);
                        let isAwaitingChurnReason = curStateStr === 'awaiting_churn_reason';
                        if (!isAwaitingChurnReason && typeof userStates.entries === 'function') {
                            for (const [, val] of userStates.entries()) {
                                if (val && typeof val === 'object' && val.state === 'awaiting_churn_reason') {
                                    const vPhone = String(val.realPhone || '').replace(/\D/g, '').slice(-10);
                                    const sameRow = val.rowNumber && (val.rowNumber === row._rowNumber || val.rowNumber === row.rowNumber);
                                    if (sameRow || (vPhone && vPhone === last10) || (curState && curState.chatJid && val.chatJid === curState.chatJid)) {
                                        isAwaitingChurnReason = true;
                                        break;
                                    }
                                }
                            }
                        }

                        if (!isResolved && !isAwaitingChurnReason) {
                            const serviceName = row.Streaming || row.streaming || 'Servicio';
                            const clientName = row.Nombre || row.nombre || 'Cliente';
                            const st = (typeof curState === 'object' ? curState : {}) || {};
                            const existingPlatforms = Array.isArray(st.churnPlatforms) ? st.churnPlatforms : (st.churnPlatforms ? [st.churnPlatforms] : []);
                            const updatedPlatforms = Array.from(new Set([...existingPlatforms, serviceName].filter(Boolean)));

                            const updatedState = {
                                ...st,
                                state: 'waiting_human',
                                category: 'Corte / Churn',
                                nombre: (st.nombre && st.nombre !== 'Cliente') ? st.nombre : clientName,
                                advisorReason: isExplicitCut 
                                    ? `${String(row.observaciones || row.Observaciones || '').toLowerCase().includes('no renueva') ? 'No renovación voluntaria' : 'Corte de Servicio'}: ${updatedPlatforms.join(', ')} (Nota: ${row.observaciones || row.Observaciones || 'cortar'})`
                                    : `Corte de Servicio: ${updatedPlatforms.join(', ')} (Mora >= 3 días)`,
                                churnPlatforms: updatedPlatforms,
                                clientWaitingSince: st.clientWaitingSince || Date.now()
                            };
                            userStates.set(destId, updatedState);

                            const existingIdx = targetEntries.findIndex(([id]) => id === destId);
                            if (existingIdx === -1) {
                                targetEntries.push([destId, updatedState]);
                            } else {
                                targetEntries[existingIdx] = [destId, updatedState];
                            }
                        }
                    }
                }
            }
        }

        const INVALID_NAME_WORDS = new Set([
            'cliente', 'cliente whatsapp', 'puedo', 'pueden', 'quiero', 'quisiera', 'necesito', 'tengo',
            'como', 'cómo', 'cuando', 'cuándo', 'donde', 'dónde', 'quien', 'quién', 'cual', 'cuál',
            'para', 'por', 'favor', 'porfa', 'buenas', 'buenos', 'tardes', 'dias', 'días', 'noches',
            'hola', 'holi', 'gracias', 'muchas', 'ayuda', 'codigo', 'código', 'godigo', 'codigos', 'totp', '2fa', 'disculpa', 'disculpe',
            'una', 'un', 'el', 'la', 'los', 'las', 'mi', 'mis', 'tu', 'tus', 'su', 'sus', 'me', 'te', 'se',
            'pregunta', 'consulta', 'info', 'informacion', 'información', 'saber', 'ver', 'hacer',
            'cambiar', 'renovar', 'pagar', 'comprar', 'adquirir', 'tienes', 'tienen', 'hay', 'esta', 'está',
            'este', 'ese', 'esa', 'esto', 'eso', 'amigo', 'amiga', 'bro', 'compa', 'admin', 'asesor',
            'bot', 'soporte', 'servicio', 'cuenta', 'perfil', 'clave', 'contraseña', 'correo', 'pago',
            'ya', 'no', 'si', 'sí', 'ok', 'vale', 'listo', 'bien', 'mal', 'mas', 'más', 'pero', 'porque',
            'netflix', 'disney', 'spotify', 'max', 'hbo', 'amazon', 'prime', 'crunchyroll', 'youtube',
            'canva', 'gpt', 'chatgpt', 'claude', 'gemini', 'microsoft', 'paramount', 'vix', 'apple', 'iptv', 'plex'
        ]);

        const isInvalidName = (name) => {
            if (!name) return true;
            const clean = String(name).trim();
            if (clean.length < 2) return true;
            const lower = clean.toLowerCase();
            if (INVALID_NAME_WORDS.has(lower)) return true;
            const firstWord = lower.split(/\s+/)[0];
            if (clean.split(/\s+/).length === 1 && INVALID_NAME_WORDS.has(firstWord)) return true;
            if (clean.startsWith("Cliente ") && /^\d+$/.test(clean.substring(8).trim())) return true;
            if (/^\+?\d[\d\s\-]+$/.test(clean)) return true;
            return false;
        };

        const ticketsPromises = targetEntries.map(async ([userId, state]) => {
            const cleanDigits = userId.replace(/\D/g, '');
            const isLid = userId.includes('@lid') || (!cleanDigits.startsWith('57') && cleanDigits.length > 10) || cleanDigits.length > 12;

            // 1. Obtener nombre inicial de estado (solo si es válido) y datos de contactMap
            let resolvedName = (typeof state === 'object' && !isInvalidName(state.nombre)) ? state.nombre : null;
            let resolvedPhoneFromLid = null;
            const contactInfo = contactMap.get(cleanDigits);

            if (contactInfo) {
                const nameCand = contactInfo.name || contactInfo.pushname || contactInfo.shortName;
                if (!isInvalidName(nameCand)) resolvedName = nameCand;
                if (contactInfo.pn) {
                    const cleanPn = contactInfo.pn.replace(/\D/g, '');
                    if (cleanPn.length >= 7 && cleanPn.length <= 12 && cleanPn !== cleanDigits) {
                        resolvedPhoneFromLid = cleanPn;
                    }
                }
            }

            if (client && client.info && (isInvalidName(resolvedName) || !resolvedPhoneFromLid)) {
                try {
                    const contact = await Promise.race([
                        client.getContactById(userId),
                        new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), 1000))
                    ]).catch(() => null);
                    if (contact) {
                        const nameCandidate = contact.name || contact.pushname;
                        if (!isInvalidName(nameCandidate)) {
                            resolvedName = nameCandidate;
                        }
                        if (!resolvedPhoneFromLid && contact.number) {
                            const cleanCNum = String(contact.number).replace(/\D/g, '');
                            if (cleanCNum.length >= 7 && cleanCNum.length <= 12 && cleanCNum !== cleanDigits) {
                                resolvedPhoneFromLid = cleanCNum;
                            }
                        }
                        if (!resolvedPhoneFromLid && typeof contact.getFormattedNumber === 'function') {
                            try {
                                const formatted = await contact.getFormattedNumber();
                                const cleanFNum = String(formatted).replace(/\D/g, '');
                                if (cleanFNum.length >= 7 && cleanFNum.length <= 12 && cleanFNum !== cleanDigits) {
                                    resolvedPhoneFromLid = cleanFNum;
                                }
                            } catch (e) { }
                        }
                    }
                } catch (e) { }
            }

            // 2. === Resolver LID a teléfono real PRIMERO (para poder buscar el nombre en Excel y BD por teléfono) ===
            let phone = userId.replace('@c.us', '').replace('@lid', '');

            if (isLid) {
                // A. Buscar en userStates por si ya tiene un teléfono mapeado valido (no LID)
                const stObj = typeof state === 'object' ? state : null;
                if (stObj && stObj.realPhone) {
                    const cleanRP = String(stObj.realPhone).replace(/\D/g, '');
                    if (cleanRP.length >= 7 && cleanRP.length <= 12 && cleanRP !== cleanDigits) {
                        resolvedPhoneFromLid = cleanRP;
                    }
                }
                // B. Buscar en la tabla chats
                if (!resolvedPhoneFromLid) {
                    try {
                        const [chatMapRows] = await pool.query(
                            'SELECT customer_phone FROM chats WHERE (chat_id = ? OR chat_id LIKE ?) AND customer_phone IS NOT NULL LIMIT 1',
                            [userId, `%${cleanDigits}%`]
                        );
                        if (chatMapRows.length > 0 && chatMapRows[0].customer_phone) {
                            const cp = chatMapRows[0].customer_phone.replace(/\D/g, '');
                            if (cp && cp.length >= 7 && cp.length <= 12 && cp !== cleanDigits) {
                                resolvedPhoneFromLid = cp;
                            }
                        }
                    } catch (e) { }
                }
                // C. Buscar en contactMap de WhatsApp Web
                if (!resolvedPhoneFromLid && contactInfo) {
                    if (contactInfo.pn) {
                        const cleanPn = contactInfo.pn.replace(/\D/g, '');
                        if (cleanPn.length >= 7 && cleanPn.length <= 12) {
                            resolvedPhoneFromLid = cleanPn;
                        }
                    }
                    if (!resolvedPhoneFromLid && contactInfo.id && !contactInfo.id.includes('lid')) {
                        const cleanId = contactInfo.id.replace(/\D/g, '');
                        if (cleanId.length >= 7 && cleanId.length <= 12) {
                            resolvedPhoneFromLid = cleanId;
                        }
                    }
                }


                // E.2 Extraer teléfono de 10 dígitos (ej: 3227922392) directamente del texto de los mensajes recientes en BD
                if (!resolvedPhoneFromLid) {
                    try {
                        const [msgTextRows] = await pool.query(
                            "SELECT body FROM messages WHERE (chat_id = ? OR sender_id = ?) AND body REGEXP '3[0-9]{9}' ORDER BY created_at DESC LIMIT 5",
                            [userId, userId]
                        );
                        if (msgTextRows && msgTextRows.length > 0) {
                            for (const mRow of msgTextRows) {
                                const pMatch = (mRow.body || '').match(/3\d{9}/);
                                if (pMatch) {
                                    const extracted = '57' + pMatch[0];
                                    console.log(`[LID Resolution API] 📱 Número +${extracted} extraído del texto de los mensajes para ${userId}`);
                                    resolvedPhoneFromLid = extracted;
                                    break;
                                }
                            }
                        }
                    } catch (e) {}
                }

                // E.3 Intentar resolver con API interna de Puppeteer de WhatsApp Web
                if (!resolvedPhoneFromLid) {
                    try {
                        const { resolveRealPhoneFromJid } = require('./billingService');
                        const pFound = await resolveRealPhoneFromJid(userId, client, resolvedName);
                        if (pFound && pFound.replace(/\D/g, '').length >= 7 && pFound.replace(/\D/g, '').length <= 13 && !pFound.includes('3118587974')) {
                            resolvedPhoneFromLid = pFound.replace(/\D/g, '');
                        }
                    } catch(e) {}
                }

                // E. Guardar en base de datos para futuras consultas
                if (resolvedPhoneFromLid) {
                    pool.query('UPDATE chats SET customer_phone = ? WHERE chat_id = ?', [resolvedPhoneFromLid, userId]).catch(() => {});
                    if (userId && userId.endsWith('@lid')) {
                        const { saveLidPhoneMapping } = require('./database');
                        saveLidPhoneMapping(userId, resolvedPhoneFromLid, 'index_tickets').catch(() => {});
                    }
                }

                const botNum = (client && client.info && client.info.wid) ? client.info.wid.user : '3118587974';
                if (resolvedPhoneFromLid && resolvedPhoneFromLid !== '573118587974' && resolvedPhoneFromLid !== botNum) {
                    phone = String(resolvedPhoneFromLid).replace(/\D/g, '');
                    if (typeof state === 'object') {
                        state.realPhone = phone;
                    }
                } else {
                    phone = userId.replace('@c.us', '').replace('@lid', '');
                }
            }

            const displayPhone = phone; // Este es el número limpio para mostrar
            const stateStr = typeof state === 'object' ? state?.state : state;
            let lastMessage = typeof state === 'object' ? (state.lastMessage || "") : "";
            let lastMessageTime = typeof state === 'object' ? (state.lastMessageTime || null) : null;
            let lastMessageFromMe = false;

            // Try to fetch last message from Puppeteer, but with a very short timeout and in parallel
            try {
                if (client && client.info) {
                    const chat = await Promise.race([
                        client.getChatById(userId),
                        new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout client.getChatById")), 1500))
                    ]);
                    const messages = await Promise.race([
                        chat.fetchMessages({ limit: 1 }),
                        new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout chat.fetchMessages")), 1000))
                    ]);
                    if (messages && messages.length > 0) {
                        lastMessage = messages[0].body || "";
                        lastMessageTime = messages[0].timestamp * 1000;
                        lastMessageFromMe = messages[0].fromMe;
                    }
                }
            } catch (err) {
                // Keep the cached values on timeout
            }

            let accounts = [];

            // 3. Buscar nombre en Excel usando el displayPhone ya resuelto
            if (isInvalidName(resolvedName)) {
                try {
                    const { getAccountsByPhone } = require('./apiService');
                    accounts = await getAccountsByPhone(displayPhone);
                    if (accounts && accounts.length > 0) {
                        const firstAcc = accounts[0];
                        const first = (typeof (firstAcc.Nombre || firstAcc.nombre) === 'string') ? (firstAcc.Nombre || firstAcc.nombre) : "";
                        const last = (typeof (firstAcc.apellido || firstAcc.Apellido) === 'string') ? (firstAcc.apellido || firstAcc.Apellido) : "";
                        const candidate = `${first} ${last}`.trim();
                        if (!isInvalidName(candidate)) {
                            resolvedName = candidate;
                        }
                    }
                } catch (err) { }
            }

            // 4. Buscar nombre en la tabla oficial `customers` usando displayPhone
            if (isInvalidName(resolvedName)) {
                try {
                    const [custRows] = await pool.query("SELECT fullname FROM customers WHERE phone = ? OR phone LIKE ?", [displayPhone, `%${displayPhone.slice(-10)}`]);
                    if (custRows.length > 0 && custRows[0].fullname) {
                        const fn = custRows[0].fullname;
                        if (!isInvalidName(fn)) {
                            resolvedName = fn;
                        }
                    }
                } catch (err) { }
            }

            // 5. Fallback final: buscar en mensajes SALIENTES del bot/asesor (is_from_me = 1) donde se saluda al cliente por su nombre (ej. "Hola sharay,")
            if (isInvalidName(resolvedName)) {
                try {
                    const [nameMsgRows] = await pool.query(
                        'SELECT body FROM messages WHERE chat_id = ? AND is_from_me = 1 ORDER BY id ASC LIMIT 15',
                        [userId]
                    );
                    for (const row of nameMsgRows) {
                        const txt = row.body || '';
                        const mMatch = txt.match(/(?:hola|buen d[ií]a|buenas tardes|buenas noches)\s+([A-Za-zÁÉÍÓÚáéíóúñÑ]{3,20})/i);
                        if (mMatch && !isInvalidName(mMatch[1])) {
                            resolvedName = mMatch[1].charAt(0).toUpperCase() + mMatch[1].slice(1).toLowerCase();
                            break;
                        }
                    }
                } catch(e) {}
            }

            if (isInvalidName(resolvedName)) {
                resolvedName = "Cliente";
            }

            if (typeof state === 'object') {
                state.nombre = resolvedName;
                userStates.set(userId, state);
            }

            let summary = "";
            if (typeof state === 'object') {
                if (state.state === 'awaiting_payment_confirmation') {
                    summary = `💰 Pago: ${state.bank || 'N/A'} - $${state.amount || 'N/A'}`;
                } else if (state.advisorReason) {
                    summary = `🚨 Motivo: "${state.advisorReason}"`;
                } else if (state.items && state.items.length > 0) {
                    const itemNames = state.items.map(it => {
                        const platName = it.platform?.name || it.platformName || '';
                        const planName = it.chosenPlan?.name || '';
                        return planName ? `${platName} (${planName})` : platName;
                    }).filter(Boolean).join(', ');
                    summary = `🛒 Interés: ${itemNames} - Total: $${state.total || 'N/A'}`;
                }
            }

            // Fallback: If no manual summary exists, use the dynamic AI summary generated by Gemini
            if (!summary && aiTicketsSummaries.has(displayPhone)) {
                summary = `🤖 AI: ${aiTicketsSummaries.get(displayPhone)}`;
            }

            const { getQueuePosition } = require('./supportScheduleService');
            const queuePosition = getQueuePosition(userId, userStates);

            const isProbablyFinished = probablyFinishedTickets.has(displayPhone);

            return {
                userId,
                phone: displayPhone,
                nombre: resolvedName,
                state: stateStr,
                total: typeof state === 'object' ? state.total : null,
                saldo: typeof state === 'object' ? state.saldo : null,
                lastHumanInteraction: typeof state === 'object' ? state.lastHumanInteraction : null,
                agent: typeof state === 'object' ? state.agent : null,
                lastMessage,
                lastMessageTime,
                lastMessageFromMe,
                isProbablyFinished,
                summary,
                waitingHumanMode: typeof state === 'object' ? (state.waiting_human_mode || 'bot') : 'bot',
                sourceLine: (typeof state === 'object' && state.sourceLine === '310') ? '310' : '311',
                queuePosition,
                accounts: accounts.map(a => ({
                    streaming: a.Streaming || a.streaming || '',
                    correo: a.correo || a.Correo || '',
                    nombrePerfil: a.Nombre || a.nombre || ''
                }))
            };
        });

        const resolvedTickets = await Promise.all(ticketsPromises);

        // Deduplicar tarjetas por teléfono y por nombre exacto del cliente
        const uniqueMap = new Map();
        const nameToPhoneMap = new Map();

        // 1. Mapear nombres a números de teléfono reales
        for (const t of resolvedTickets.filter(Boolean)) {
            const cleanP = t.phone ? t.phone.replace(/\D/g, '') : '';
            if (cleanP && !t.userId.includes('@lid') && cleanP.length >= 10 && t.nombre && t.nombre !== 'Cliente') {
                nameToPhoneMap.set(t.nombre.toLowerCase().trim(), cleanP);
            }
        }

        // 2. Deduplicar
        for (const t of resolvedTickets.filter(Boolean)) {
            let cleanP = t.phone ? t.phone.replace(/\D/g, '') : t.userId;
            const normName = (t.nombre || '').toLowerCase().trim();

            if (t.userId.includes('@lid') && normName && nameToPhoneMap.has(normName)) {
                cleanP = nameToPhoneMap.get(normName);
                t.phone = cleanP;
                pool.query('UPDATE chats SET customer_phone = ? WHERE chat_id = ?', [cleanP, t.userId]).catch(() => {});
            }

            if (!uniqueMap.has(cleanP)) {
                uniqueMap.set(cleanP, t);
            } else {
                const prev = uniqueMap.get(cleanP);
                if ((prev.userId.includes('@lid') || prev.nombre === 'Cliente') && (!t.userId.includes('@lid') || t.nombre !== 'Cliente')) {
                    uniqueMap.set(cleanP, t);
                }
            }
        }

        res.json(Array.from(uniqueMap.values()));
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

/**
 * Encuentra todas las claves existentes en userStates asociadas a un teléfono dado,
 * manejando variantes con o sin '+', '@c.us', '@lid', números de 10 dígitos o con prefijo de país.
 */
function findUserStateKeys(phone) {
    if (!phone) return [];
    const raw = String(phone).trim();
    const cleanPhone = raw.replace(/@c\.us|@lid/g, '').replace(/\D/g, '');
    const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
    const normalized57 = last10.length === 10 ? '57' + last10 : cleanPhone;

    const matchedKeys = new Set();

    // 1. Coincidencias directas con variantes estándar
    const directCandidates = [
        raw,
        cleanPhone + '@c.us',
        cleanPhone + '@lid',
        normalized57 + '@c.us',
        normalized57 + '@lid',
        last10 + '@c.us'
    ];
    for (const c of directCandidates) {
        if (userStates.has(c)) {
            matchedKeys.add(c);
        }
    }

    // 2. Búsqueda exhaustiva en userStates por realPhone, phone, chatJid o dígitos de la clave
    const targetVariants = [cleanPhone, normalized57, last10].filter(v => v && v.length >= 7);
    for (const [sKey, sVal] of userStates.entries()) {
        if (matchedKeys.has(sKey)) continue;
        const sClean = sKey.replace(/\D/g, '');
        const sReal = sVal && sVal.realPhone ? String(sVal.realPhone).replace(/\D/g, '') : '';
        const sPhone = sVal && sVal.phone ? String(sVal.phone).replace(/\D/g, '') : '';
        const sChatJid = sVal && sVal.chatJid ? String(sVal.chatJid).replace(/\D/g, '') : '';

        for (const v of targetVariants) {
            if (
                sClean === v ||
                sReal === v ||
                sPhone === v ||
                sChatJid === v ||
                (v.length >= 10 && (sClean.endsWith(v.slice(-10)) || sReal.endsWith(v.slice(-10)) || sPhone.endsWith(v.slice(-10))))
            ) {
                matchedKeys.add(sKey);
                break;
            }
        }
    }

    // 3. Fallback canónico si no existía ninguna clave previa
    if (matchedKeys.size === 0) {
        matchedKeys.add(normalized57 ? normalized57 + '@c.us' : (cleanPhone ? cleanPhone + '@c.us' : raw));
    }

    return Array.from(matchedKeys);
}

function resolveClaimedTimestamp(prevState) {
    if (prevState && typeof prevState === 'object' && prevState.state !== 'resolved' && prevState.claimedAt) {
        const ts = Number(prevState.claimedAt);
        if (Number.isFinite(ts) && ts > 0) return ts;
    }
    return Date.now();
}

app.post('/api/admin/tickets/claim', async (req, res) => {
    try {
        const { phone, agent, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const keys = findUserStateKeys(phone);
        const newMode = agent ? 'advisor' : 'bot';
        let foundAny = false;

        for (const k of keys) {
            const currentState = userStates.get(k);
            if (currentState) {
                foundAny = true;
                let updatedState = {};
                if (typeof currentState === 'string') {
                    updatedState = { state: currentState, agent: agent || null, waiting_human_mode: newMode, claimedAt: agent ? Date.now() : null };
                } else {
                    updatedState = { ...currentState, agent: agent || null, waiting_human_mode: newMode, claimedAt: agent ? resolveClaimedTimestamp(currentState) : null };
                }
                userStates.set(k, updatedState);
            }
        }

        if (!foundAny && agent) {
            const primaryKey = keys[0];
            userStates.set(primaryKey, {
                state: 'waiting_human',
                agent: agent,
                waiting_human_mode: 'advisor',
                claimedAt: Date.now(),
                realPhone: String(phone).replace(/\D/g, '')
            });
        }

        saveUserStates();
        res.json({ success: true, message: agent ? `Ticket asignado a ${agent}` : 'Ticket liberado' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/admin/tickets/update-mode', async (req, res) => {
    try {
        const { phone, mode, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const keys = findUserStateKeys(phone);

        if (mode === 'bot') {
            for (const k of keys) {
                userStates.delete(k);
            }
            saveUserStates();
            return res.json({ success: true, message: 'Modo actualizado a bot (chat liberado y bot reactivado)' });
        }

        let foundAny = false;
        for (const k of keys) {
            const currentState = userStates.get(k);
            if (currentState) {
                foundAny = true;
                let updatedState = {};
                if (typeof currentState === 'string') {
                    updatedState = { state: currentState, waiting_human_mode: mode, claimedAt: mode === 'advisor' ? Date.now() : null };
                } else {
                    updatedState = { ...currentState, waiting_human_mode: mode, claimedAt: mode === 'advisor' ? resolveClaimedTimestamp(currentState) : null };
                }
                if (mode === 'advisor') {
                    updatedState.lastHumanInteraction = Date.now();
                }
                userStates.set(k, updatedState);
            }
        }

        if (!foundAny) {
            const primaryKey = keys[0];
            userStates.set(primaryKey, {
                state: 'waiting_human',
                waitingCount: 0,
                waiting_human_mode: mode,
                claimedAt: mode === 'advisor' ? Date.now() : null,
                realPhone: String(phone).replace(/\D/g, '')
            });
        }

        saveUserStates();
        res.json({ success: true, message: `Modo actualizado a ${mode}` });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/admin/tickets/update-state', async (req, res) => {
    try {
        const { phone, state, total, saldo, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
        if (!phone) return res.status(400).json({ success: false, message: 'Falta el teléfono' });

        const keys = findUserStateKeys(phone);
        let updatedState = null;

        for (const k of keys) {
            const currentState = userStates.get(k) || {};
            let curr = { ...currentState };
            if (state !== undefined) curr.state = state;
            if (total !== undefined) curr.total = total === null ? null : parseInt(total) || 0;
            if (saldo !== undefined) curr.saldo = saldo === null ? null : parseInt(saldo) || 0;
            userStates.set(k, curr);
            if (!updatedState) updatedState = curr;
        }

        saveUserStates();
        res.json({ success: true, message: 'Estado del ticket actualizado con éxito', state: updatedState });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/admin/tickets/release', async (req, res) => {
    try {
        const { phone, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const keys = findUserStateKeys(phone);
        for (const k of keys) {
            userStates.delete(k);
        }
        saveUserStates();
        res.json({ success: true, message: 'Bot reactivado y chat liberado' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/admin/tickets/force-bot-reply', async (req, res) => {
    try {
        const { phone, userId: reqUserId, chatId: reqChatId, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const cleanPhone = (phone || '').replace(/\D/g, '').slice(-10);
        const { pool } = require('./database');

        // 1. Resolver el JID real de la conversación (priorizando LID si existe en la BD o viene en la petición)
        let targetChatId = null;
        if (reqUserId && reqUserId.includes('@')) {
            targetChatId = reqUserId;
        } else if (reqChatId && reqChatId.includes('@')) {
            targetChatId = reqChatId;
        } else if (phone && phone.includes('@')) {
            targetChatId = phone;
        }

        if (!targetChatId || !targetChatId.includes('@lid')) {
            try {
                const [chatDbRows] = await pool.query(
                    "SELECT chat_id FROM chats WHERE (customer_phone = ? OR customer_phone LIKE ?) ORDER BY updated_at DESC LIMIT 1",
                    [phone ? phone.replace(/\D/g, '') : cleanPhone, `%${cleanPhone}%`]
                );
                if (chatDbRows && chatDbRows.length > 0 && chatDbRows[0].chat_id) {
                    targetChatId = chatDbRows[0].chat_id;
                }
            } catch (dbErr) {
                console.error("[Force Bot Reply] Error buscando en tabla chats:", dbErr.message);
            }
        }

        if (!targetChatId && cleanPhone) {
            try {
                const [msgDbRows] = await pool.query(
                    "SELECT chat_id FROM messages WHERE chat_id LIKE ? OR sender_id LIKE ? ORDER BY created_at DESC LIMIT 1",
                    [`%${cleanPhone}%`, `%${cleanPhone}%`]
                );
                if (msgDbRows && msgDbRows.length > 0 && msgDbRows[0].chat_id) {
                    targetChatId = msgDbRows[0].chat_id;
                }
            } catch (msgErr) {
                console.error("[Force Bot Reply] Error buscando en tabla messages:", msgErr.message);
            }
        }

        if (!targetChatId) {
            targetChatId = cleanPhone ? (cleanPhone.length === 10 ? '57' + cleanPhone : cleanPhone) + '@c.us' : phone;
        }

        console.log(`[Force Bot Reply] 🎯 Target chat resuelto para @${phone}: ${targetChatId}`);

        // 2. Resetear estados en userStates y chats para permitir que el bot responda sin bloqueos por asesor ni horario
        const forceState = { 
            state: 'idle', 
            isForceBot: true, 
            waiting_human_mode: 'bot', 
            agent: null, 
            lastHumanInteraction: 0,
            realPhone: cleanPhone ? ('57' + cleanPhone) : ''
        };

        userStates.set(targetChatId, forceState);
        activeProcessingUsers.delete(targetChatId);

        if (cleanPhone) {
            userStates.set(`57${cleanPhone}@c.us`, forceState);
            userStates.set(`${cleanPhone}@c.us`, forceState);
            userStates.set(`57${cleanPhone}@lid`, forceState);
            activeProcessingUsers.delete(`57${cleanPhone}@c.us`);
            activeProcessingUsers.delete(`${cleanPhone}@c.us`);
            activeProcessingUsers.delete(`57${cleanPhone}@lid`);
        }

        pool.query('UPDATE chats SET status = "bot", updated_at = NOW() WHERE chat_id = ? OR customer_phone LIKE ?', [targetChatId, `%${cleanPhone}%`]).catch(() => {});

        // 3. Obtener mensajes recientes del chat
        let rawMessages = [];
        let chat = await client.getChatById(targetChatId).catch(() => null);
        if (!chat && cleanPhone) {
            chat = await client.getChatById(`57${cleanPhone}@c.us`).catch(() => null);
        }

        if (chat) {
            await chat.syncHistory().catch(() => { });
            rawMessages = await chat.fetchMessages({ limit: 15 }).catch(() => []);
        }

        // Fallback a Base de Datos MariaDB si Puppeteer no tiene mensajes en caché o está vacío
        if (!rawMessages || rawMessages.length === 0) {
            const [dbMsgs] = await pool.query(
                "SELECT * FROM messages WHERE chat_id = ? ORDER BY created_at DESC LIMIT 15",
                [targetChatId]
            );

            if (dbMsgs && dbMsgs.length > 0) {
                rawMessages = dbMsgs.reverse().map(m => ({
                    id: { _serialized: `force_${Date.now()}_${m.id}`, id: `force_${Date.now()}_${m.id}` },
                    from: targetChatId,
                    to: (client && client.info) ? client.info.wid._serialized : '',
                    body: m.body || '',
                    fromMe: m.is_from_me === 1,
                    hasMedia: !!m.media_path,
                    type: m.media_path ? 'image' : 'chat',
                    timestamp: Math.floor(new Date(m.created_at).getTime() / 1000),
                    reply: async (text) => client.sendMessage(targetChatId, text),
                    getChat: async () => client.getChatById(targetChatId),
                    getContact: async () => ({ number: cleanPhone, name: m.sender_name || cleanPhone })
                }));
            }
        }

        // 4. Buscar últimos mensajes pendientes del cliente (filtrando mensajes del bot o nuestros)
        let clientMessages = [];
        if (rawMessages && rawMessages.length > 0) {
            for (let i = rawMessages.length - 1; i >= 0; i--) {
                const m = rawMessages[i];
                if (!m.fromMe && !(m.body && m.body.includes('🤖'))) {
                    clientMessages.unshift(m);
                } else if (clientMessages.length > 0) {
                    break;
                }
            }

            // Si el último mensaje fue del asesor, pero se presionó Forzar Bot, buscar el mensaje más reciente del cliente
            if (clientMessages.length === 0) {
                for (let i = rawMessages.length - 1; i >= 0; i--) {
                    const m = rawMessages[i];
                    if (!m.fromMe && !(m.body && m.body.includes('🤖'))) {
                        clientMessages.unshift(m);
                        for (let j = i - 1; j >= 0; j--) {
                            if (!rawMessages[j].fromMe && !(rawMessages[j].body && rawMessages[j].body.includes('🤖'))) {
                                clientMessages.unshift(rawMessages[j]);
                            } else {
                                break;
                            }
                        }
                        break;
                    }
                }
            }
        }

        const messagesToProcess = clientMessages.length > 0 ? clientMessages : (rawMessages.length > 0 ? [rawMessages[rawMessages.length - 1]] : []);

        if (messagesToProcess.length > 0) {
            console.log(`[Force Bot Reply] 🚀 Procesando ${messagesToProcess.length} mensajes para @${targetChatId} (${cleanPhone || phone})`);
            
            // Asignar IDs frescos y asegurar getChat para que no sean bloqueados por deduplicación ni causen fallas
            messagesToProcess.forEach(m => {
                m.from = targetChatId;
                if (typeof m.getChat !== 'function') {
                    m.getChat = async () => client.getChatById(targetChatId);
                }
                m.id = { _serialized: `force_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, id: `force_${Date.now()}` };
            });

            processIncomingMessage(messagesToProcess).catch(err => {
                console.error('[Force Bot Reply] Error en procesamiento:', err.message);
            });
        } else {
            // Si no hay mensajes en ningún lado, enviar saludo/ayuda inicial del bot
            console.log(`[Force Bot Reply] Enviando respuesta inicial por defecto para @${targetChatId}`);
            await client.sendMessage(targetChatId, `🤖 ¡Hola! 👋 ¿En qué te puedo colaborar el día de hoy? Cuéntame tu duda o envíame foto de lo que necesitas. 😊`);
        }

        res.json({ success: true, message: 'Respuesta del bot forzada y reactivada con éxito' });
    } catch (e) {
        console.error('[Force Bot Reply Error]', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/admin/tickets/resolve', async (req, res) => {
    try {
        const { phone, password, resolveAll, agentName: bodyAgentName } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const cleanPhone = phone.replace('@c.us', '').replace('@lid', '').replace(/\D/g, '');
        const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
        const normalized57 = last10.length === 10 ? '57' + last10 : cleanPhone;
        const userId = cleanPhone + '@c.us';

        // 1. Obtener estado previo del ticket que se está resolviendo
        const targetState = userStates.get(userId) || userStates.get(cleanPhone + '@lid') || userStates.get(cleanPhone) || userStates.get(normalized57 + '@c.us') || userStates.get(last10 + '@c.us') || {};
        const targetRealPhone = targetState.realPhone ? String(targetState.realPhone).replace(/\D/g, '') : '';
        const targetNombre = (targetState.nombre || '').toLowerCase().trim();
        const targetChatJid = targetState.chatJid ? String(targetState.chatJid).trim() : '';

        // Obtener todos los posibles JIDs asociados a este teléfono (LID y teléfono real con o sin prefijo 57)
        const keysToClean = new Set([
            cleanPhone,
            cleanPhone + '@c.us',
            cleanPhone + '@lid',
            normalized57,
            normalized57 + '@c.us',
            normalized57 + '@lid',
            last10,
            last10 + '@c.us',
            last10 + '@lid'
        ]);
        if (targetChatJid) keysToClean.add(targetChatJid);

        const possibleJids = Array.from(keysToClean).filter(Boolean);
        if (targetRealPhone) {
            const realLast10 = targetRealPhone.slice(-10);
            const realVars = [targetRealPhone, targetRealPhone + '@c.us', targetRealPhone + '@lid', `57${realLast10}`, `57${realLast10}@c.us`, `${realLast10}`, `${realLast10}@c.us`];
            realVars.forEach(v => {
                keysToClean.add(v);
                possibleJids.push(v);
            });
        }

        let resolvedDbPhone = '';
        const isLid = cleanPhone.length > 12 || (!cleanPhone.startsWith('57') && cleanPhone.length > 10);
        if (isLid) {
            try {
                const [chatRows] = await pool.query(
                    'SELECT customer_phone FROM chats WHERE chat_id = ? OR chat_id = ? LIMIT 1',
                    [cleanPhone + '@lid', cleanPhone + '@c.us']
                );
                if (chatRows.length > 0 && chatRows[0].customer_phone) {
                    resolvedDbPhone = chatRows[0].customer_phone.replace(/\D/g, '');
                    keysToClean.add(resolvedDbPhone + '@c.us');
                    keysToClean.add(resolvedDbPhone + '@lid');
                    possibleJids.push(resolvedDbPhone + '@c.us', resolvedDbPhone + '@lid');
                }
            } catch (e) { }
        } else {
            try {
                const [chatRows] = await pool.query(
                    'SELECT chat_id FROM chats WHERE customer_phone = ? OR customer_phone LIKE ?',
                    [cleanPhone, `%${cleanPhone.slice(-10)}%`]
                );
                chatRows.forEach(row => {
                    if (row.chat_id) {
                        keysToClean.add(row.chat_id);
                        possibleJids.push(row.chat_id);
                    }
                });
            } catch (e) { }
        }

        const canonicalPhone = resolvedDbPhone || (targetRealPhone.length >= 10 && targetRealPhone.length <= 12 ? targetRealPhone : '') || (cleanPhone.length >= 10 && cleanPhone.length <= 12 ? cleanPhone : '') || normalized57;

        const phoneVariants = new Set([cleanPhone, targetRealPhone, resolvedDbPhone, canonicalPhone, normalized57].filter(Boolean));
        phoneVariants.forEach(p => {
            if (p.length >= 10) phoneVariants.add(p.slice(-10));
        });

        const matchedStates = [];
        // Emparejar todos los JIDs, LIDs y claves huérfanas en userStates que correspondan a este cliente
        for (const [sKey, sVal] of Array.from(userStates.entries())) {
            if (!sVal) continue;
            const sClean = sKey.replace(/\D/g, '');
            const sReal = sVal.realPhone ? String(sVal.realPhone).replace(/\D/g, '') : '';
            const sPhone = sVal.phone ? String(sVal.phone).replace(/\D/g, '') : '';
            const sChatJid = sVal.chatJid ? String(sVal.chatJid).trim() : '';
            const sChatJidDigits = sChatJid.replace(/\D/g, '');
            const sNombre = (sVal.nombre || '').toLowerCase().trim();

            let matched = Boolean(targetChatJid && (sKey === targetChatJid || sChatJid === targetChatJid));
            if (!matched) {
                for (const pVar of phoneVariants) {
                    if (
                        sClean === pVar ||
                        sReal === pVar ||
                        sPhone === pVar ||
                        sChatJidDigits === pVar ||
                        (pVar.length >= 7 && (sClean.includes(pVar) || sReal.includes(pVar) || sPhone.includes(pVar) || sChatJidDigits.includes(pVar)))
                    ) {
                        matched = true;
                        break;
                    }
                }
            }

            // Coincidencia por nombre exacto si el nombre no es genérico
            if (!matched && targetNombre && targetNombre !== 'cliente' && targetNombre !== 'cliente whatsapp') {
                if (sNombre === targetNombre) {
                    matched = true;
                }
            }

            if (matched) {
                possibleJids.push(sKey);
                keysToClean.add(sKey);
                if (sChatJid) {
                    possibleJids.push(sChatJid);
                    keysToClean.add(sChatJid);
                }
                if (typeof sVal === 'object') {
                    matchedStates.push(sVal);
                }
            }
        }
        if (canonicalPhone) {
            possibleJids.push(canonicalPhone + '@c.us');
        }
        const uniqueJids = Array.from(new Set(possibleJids));

        // Obtener correos asociados a este teléfono
        let targetEmails = [];
        try {
            const { getAccountsByPhone } = require('./apiService');
            const userAccs = await getAccountsByPhone(cleanPhone);
            targetEmails = userAccs.map(a => String(a.correo || a.Correo || '').toLowerCase().trim()).filter(Boolean);
        } catch (e) {
            console.error('[Tickets Resolve] Error obteniendo cuentas para:', cleanPhone, e.message);
        }

        // Helper para resolver el nombre real del cliente
        const getRealCustomerName = async (tgtPhone, defaultName) => {
            if (defaultName && defaultName !== 'Cliente WhatsApp') return defaultName;
            try {
                const { searchContactByPhone } = require('./googleContactsService');
                const matchedContactName = await searchContactByPhone(tgtPhone).catch(() => null);
                if (matchedContactName) return matchedContactName;

                const { getAccountsByPhone } = require('./apiService');
                const userAccs = await getAccountsByPhone(tgtPhone);
                if (userAccs.length > 0) {
                    const rowWithName = userAccs.find(a => a.Nombre || a.nombre);
                    if (rowWithName) return rowWithName.Nombre || rowWithName.nombre;
                }
            } catch (e) {
                console.error('[Resolve Name Helper] Error:', e.message);
            }
            return 'Cliente WhatsApp';
        };

        // Resolver el ticket actual (fusionar metadatos de todas las claves asociadas, incluido @lid)
        const canonicalKey = (canonicalPhone || normalized57 || cleanPhone) + '@c.us';
        const directState = userStates.get(userId) || {};
        const mergedMeta = Object.assign(
            {},
            ...matchedStates,
            (typeof targetState === 'object' ? targetState : {}),
            directState,
            userStates.get(canonicalKey) || {}
        );
        const agentName = bodyAgentName || mergedMeta.agent || 'Bot / Sistema';
        const customerName = await getRealCustomerName(cleanPhone, mergedMeta.nombre);
        const category = mergedMeta.category || (mergedMeta.churnPlatforms ? 'Corte / Churn' : (mergedMeta.isRenewal ? 'Renovación / Cobro' : 'Atención General'));

        // Buscar el claimedAt más temprano válido de esta sesión abierta (máx. 48h de antigüedad)
        const maxClaimAgeMs = 48 * 3600 * 1000;
        const candidateClaims = [targetState, directState, ...matchedStates]
            .filter(s => s && typeof s === 'object' && s.state !== 'resolved' && s.claimedAt)
            .map(s => Number(s.claimedAt))
            .filter(ts => Number.isFinite(ts) && ts > 0 && (Date.now() - ts) <= maxClaimAgeMs);
        const effectiveClaimedMs = candidateClaims.length > 0 ? Math.min(...candidateClaims) : null;
        const claimedAtDate = effectiveClaimedMs ? new Date(effectiveClaimedMs) : null;
        const durationSeconds = effectiveClaimedMs ? Math.max(0, Math.round((Date.now() - effectiveClaimedMs) / 1000)) : 0;

        // Log resolved ticket con categoría y tiempo de resolución (de-duplicado en ventana de 2 horas)
        try {
            const [existingRows] = await pool.query(
                `SELECT id FROM resolved_tickets_log 
                 WHERE (phone = ? OR phone LIKE ?) 
                   AND agent = ? 
                   AND resolvedAt >= NOW() - INTERVAL 2 HOUR 
                 ORDER BY id DESC LIMIT 1`,
                [cleanPhone, `%${last10}%`, agentName]
            );

            if (existingRows && existingRows.length > 0) {
                await pool.query(
                    `UPDATE resolved_tickets_log 
                     SET resolvedAt = NOW(),
                         claimedAt = COALESCE(claimedAt, ?),
                         durationSeconds = CASE WHEN ? > 0 THEN ? ELSE durationSeconds END,
                         category = ?,
                         customerName = ? 
                     WHERE id = ?`,
                    [claimedAtDate, durationSeconds, durationSeconds, category, customerName, existingRows[0].id]
                );
            } else {
                await pool.query(
                    'INSERT INTO resolved_tickets_log (phone, customerName, agent, category, claimedAt, durationSeconds, resolvedAt) VALUES (?, ?, ?, ?, ?, ?, NOW())',
                    [cleanPhone, customerName, agentName, category, claimedAtDate, durationSeconds]
                );
            }
        } catch (logErr) {
            console.error('[Resolved Log] Error logging resolved ticket:', logErr.message);
        }

        // Actualizar el estado de los tickets en la base de datos MariaDB
        try {
            await pool.query(
                'UPDATE tickets SET status = "resolved", updated_at = NOW() WHERE chat_id IN (?) OR chat_id LIKE ?',
                [uniqueJids, `%${last10}%`]
            );
            await pool.query(
                'UPDATE chats SET status = "bot", updated_at = NOW() WHERE chat_id IN (?) OR customer_phone LIKE ?',
                [uniqueJids, `%${last10}%`]
            );
        } catch (dbErr) {
            console.error('[Tickets DB Resolve] Error actualizando tabla tickets en MariaDB:', dbErr.message);
        }

        // Guardar UNA sola entrada canónica en resolved y eliminar todas las claves duplicadas/huérfanas (@lid, 10 dígitos, sin @c.us)
        const preservedChatJid = targetChatJid || (matchedStates.find(s => s.chatJid && String(s.chatJid).includes('@lid'))?.chatJid) || mergedMeta.chatJid || null;

        for (const k of keysToClean) {
            if (!k || k === canonicalKey) continue;
            originalDelete(k);
        }

        originalSet(canonicalKey, {
            ...mergedMeta,
            state: 'resolved',
            agent: agentName,
            claimedAt: null,
            resolvedAt: Date.now(),
            botMuted: false,
            realPhone: canonicalPhone || normalized57 || cleanPhone,
            ...(preservedChatJid ? { chatJid: preservedChatJid } : {})
        });

        for (const targetJid of uniqueJids) {
            const cleanTarget = targetJid.replace('@c.us', '').replace('@lid', '');
            probablyFinishedTickets.delete(cleanTarget);
        }
        probablyFinishedTickets.delete(cleanPhone);
        if (last10) probablyFinishedTickets.delete(last10);
        if (normalized57) probablyFinishedTickets.delete(normalized57);

        // Si el ticket resuelto corresponde a un corte o el cliente tiene filas con 'cortar' en Excel,
        // actualizar la observación a 'cortado (agente fecha)' para evitar re-aperturas automáticas futuras
        if (category === 'Corte / Churn' || (mergedMeta?.advisorReason && mergedMeta.advisorReason.includes('Corte'))) {
            try {
                const { fetchRawData, updateExcelData, getTodayInBogota } = require('./apiService');
                const allRows = await fetchRawData().catch(() => []);
                const todayB = getTodayInBogota ? getTodayInBogota() : new Date();
                const dStr = todayB.toLocaleDateString('es-CO');

                const cutoffDate = new Date(todayB.getFullYear(), todayB.getMonth(), todayB.getDate());
                cutoffDate.setDate(cutoffDate.getDate() + 2);
                const normalizedTargetEmails = Array.isArray(targetEmails)
                    ? targetEmails.map(e => String(e || '').toLowerCase().trim()).filter(Boolean)
                    : [];

                const clientRowsToUpdate = allRows.filter(r => {
                    const rP = String(r.numero || r.Numero || r.whatsapp || '').replace(/\D/g, '');
                    const obs = String(r.observaciones || '').toLowerCase();
                    if (!(last10 && rP.includes(last10) && (obs.includes('cortar') || obs.includes('corte')) && !obs.includes('cortado'))) {
                        return false;
                    }
                    const rowEmail = String(r.correo || r.Correo || '').toLowerCase().trim();
                    if (normalizedTargetEmails.length > 0 && rowEmail && !normalizedTargetEmails.includes(rowEmail)) {
                        return false;
                    }
                    const expRaw = String(r.deben || r.Columna4 || '').trim();
                    if (expRaw) {
                        const isoMatch = expRaw.match(/^(\d{4})-(\d{2})-(\d{2})/);
                        const dmyMatch = expRaw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
                        let expDate = null;
                        if (isoMatch) {
                            expDate = new Date(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]));
                        } else if (dmyMatch) {
                            const yr = dmyMatch[3].length === 2 ? 2000 + Number(dmyMatch[3]) : Number(dmyMatch[3]);
                            expDate = new Date(yr, Number(dmyMatch[2]) - 1, Number(dmyMatch[1]));
                        }
                        if (expDate && !isNaN(expDate.getTime()) && expDate > cutoffDate) {
                            console.log(`[Tickets Resolve] Omitiendo marca 'cortado' en fila ${r.rowNumber || r._rowNumber} (${cleanPhone}): vencimiento vigente (${expRaw})`);
                            return false;
                        }
                    }
                    return true;
                });

                for (const cr of clientRowsToUpdate) {
                    const rowNum = cr.rowNumber || cr._rowNumber;
                    if (rowNum) {
                        const newObs = `cortado (${agentName} ${dStr})`;
                        updateExcelData(rowNum, { "observaciones": newObs })
                            .then(() => console.log(`[Tickets Resolve] Fila ${rowNum} (${cleanPhone}) actualizada en Excel a: "${newObs}"`))
                            .catch(err => console.error(`[Tickets Resolve] Error actualizando fila ${rowNum} en Excel:`, err.message));
                    }
                }
            } catch (cutSyncErr) {
                console.warn('[Tickets Resolve] Error sincronizando corte en Excel:', cutSyncErr.message);
            }
        }

        // Auto-resolver tickets de otras personas que tengan las mismas cuentas/correos
        let resolvedOthersCount = 0;
        if (resolveAll && targetEmails.length > 0) {
            const { getAccountsByPhone } = require('./apiService');
            for (const [otherUserId, otherState] of userStates.entries()) {
                if (!otherState) continue;
                const otherStateStr = typeof otherState === 'object' ? otherState.state : otherState;
                if (otherStateStr === 'waiting_human' && otherUserId !== userId) {
                    const otherPhone = otherUserId.replace('@c.us', '');
                    try {
                        const otherAccs = await getAccountsByPhone(otherPhone);
                        const hasSharedEmail = otherAccs.some(a => {
                            const email = (a.correo || a.Correo || '').toLowerCase().trim();
                            return email && targetEmails.includes(email);
                        });
                        if (hasSharedEmail) {
                            const otherStateData = typeof otherState === 'object' ? otherState : { state: otherState };
                            const otherAgentName = bodyAgentName || otherStateData.agent || 'Bot / Sistema';
                            const otherCustomerName = await getRealCustomerName(otherPhone, otherStateData.nombre);

                            try {
                                const [existingOther] = await pool.query(
                                    `SELECT id FROM resolved_tickets_log 
                                     WHERE (phone = ? OR phone LIKE ?) 
                                       AND agent = ? 
                                       AND resolvedAt >= NOW() - INTERVAL 2 HOUR 
                                     LIMIT 1`,
                                    [otherPhone, `%${otherPhone.slice(-10)}%`, otherAgentName]
                                );
                                if (!existingOther || existingOther.length === 0) {
                                    await pool.query(
                                        'INSERT INTO resolved_tickets_log (phone, customerName, agent, category, resolvedAt) VALUES (?, ?, ?, ?, NOW())',
                                        [otherPhone, otherCustomerName, otherAgentName, category]
                                    );
                                }
                            } catch (logErr) { }

                            userStates.set(otherUserId, {
                                ...otherStateData,
                                state: 'resolved',
                                agent: otherAgentName,
                                resolvedAt: Date.now(),
                                botMuted: false
                            });
                            resolvedOthersCount++;
                        }
                    } catch (e) {
                        console.error('[Tickets Resolve] Error al emparejar otro teléfono:', otherPhone, e.message);
                    }
                }
            }
        }

        saveUserStates();
        console.log(`[Tickets Resolve] ✅ Ticket para ${cleanPhone} (y ${uniqueJids.length} JIDs asociados) resuelto exitosamente.`);

        let message = 'Ticket resuelto y bot reactivado';
        if (resolvedOthersCount > 0) {
            message += `. También se resolvieron automáticamente ${resolvedOthersCount} ticket(s) con la misma cuenta compartida.`;
        }

        res.json({ success: true, message });
    } catch (e) {
        console.error('[Tickets Resolve] Error resolviendo ticket:', e);
        res.status(500).json({ success: false, message: e.message || 'Error interno al resolver el ticket', error: e.message });
    }
});

// === ENDPOINT DE MÉTRICAS DE PRODUCTIVIDAD Y DESEMPEÑO DE ASESORES ===
app.get('/api/admin/metrics/agent-performance', async (req, res) => {
    try {
        const { startDate, endDate } = req.query;

        let query = `SELECT id, phone, customerName, agent, category, claimedAt, durationSeconds, resolvedAt FROM resolved_tickets_log`;
        let params = [];

        if (startDate && endDate) {
            query += ` WHERE resolvedAt BETWEEN ? AND ?`;
            params.push(startDate + ' 00:00:00', endDate + ' 23:59:59');
        }

        query += ` ORDER BY resolvedAt DESC LIMIT 500`;

        const [rows] = await pool.query(query, params);

        const agentStats = {};
        rows.forEach(r => {
            const agent = r.agent || 'Sin Asesor';
            if (!agentStats[agent]) {
                agentStats[agent] = {
                    agentName: agent,
                    totalResolved: 0,
                    categories: {},
                    totalDurationSeconds: 0,
                    avgDurationSeconds: 0
                };
            }

            agentStats[agent].totalResolved++;
            const cat = r.category || 'Atención General';
            agentStats[agent].categories[cat] = (agentStats[agent].categories[cat] || 0) + 1;

            if (r.durationSeconds > 0) {
                agentStats[agent].totalDurationSeconds += r.durationSeconds;
            }
        });

        Object.values(agentStats).forEach(stat => {
            if (stat.totalResolved > 0 && stat.totalDurationSeconds > 0) {
                stat.avgDurationSeconds = Math.round(stat.totalDurationSeconds / stat.totalResolved);
            }
        });

        res.json({
            success: true,
            totalLogs: rows.length,
            agentStats: Object.values(agentStats),
            logs: rows
        });
    } catch (e) {
        console.error('[Metrics Error]', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/admin/tickets/archive', async (req, res) => {
    try {
        const { phone, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const userId = phone.includes('@') ? phone : phone + '@c.us';
        userStates.delete(userId);
        return res.json({ success: true, message: 'Ticket archivado' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/admin/tickets/create', express.json(), async (req, res) => {
    try {
        const { phone, name, reason, agentName, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
        if (!phone) return res.status(400).json({ success: false, message: 'Falta el número de teléfono' });

        // Clean and format phone number to JID format
        const cleanPhone = phone.replace(/\D/g, '');
        const jid = `${cleanPhone}@c.us`;

        // Check if there is already a state, or create one
        const existingState = userStates.get(jid) || {};

        // Try to resolve name from accounts or contacts if not provided
        let resolvedName = name || existingState.nombre;
        if (!resolvedName || resolvedName === 'Cliente' || resolvedName === 'Cliente WhatsApp') {
            try {
                const { getAccountsByPhone } = require('./apiService');
                const accounts = await getAccountsByPhone(cleanPhone);
                if (accounts && accounts.length > 0) {
                    const first = accounts[0].Nombre || accounts[0].nombre || "";
                    const last = accounts[0].apellido || accounts[0].Apellido || "";
                    resolvedName = `${first} ${last}`.trim();
                }
            } catch (err) { }
            if (!resolvedName) {
                try {
                    const { searchContactByPhone } = require('./googleContactsService');
                    resolvedName = await searchContactByPhone(cleanPhone).catch(() => null);
                } catch (e) { }
            }
        }
        if (!resolvedName) {
            resolvedName = `Cliente ${cleanPhone}`;
        }

        const newState = {
            ...existingState,
            state: 'waiting_human',
            agent: agentName || null,
            nombre: resolvedName,
            lastMessage: 'Chat iniciado por asesor',
            lastMessageTime: Date.now(),
            advisorReason: reason || 'Contacto directo'
        };

        userStates.set(jid, newState);

        // Intenta silenciar las respuestas del bot
        try {
            await pool.query('INSERT INTO user_modes (phone, mode) VALUES (?, ?) ON DUPLICATE KEY UPDATE mode = ?', [cleanPhone, 'human', 'human']);
        } catch (e) { }

        res.json({
            success: true,
            message: 'Ticket creado y chat iniciado correctamente',
            ticket: {
                userId: jid,
                phone: cleanPhone,
                nombre: resolvedName,
                state: 'waiting_human',
                agent: agentName || null,
                lastMessage: 'Chat iniciado por asesor',
                lastMessageTime: Date.now(),
                summary: `🚨 Motivo: "${reason || 'Contacto directo'}"`,
                accounts: []
            }
        });
    } catch (e) {
        console.error('[Create Ticket] Error:', e.message);
        res.status(500).json({ success: false, message: e.message });
    }
});

let engineeringMetricsCache = { expiresAt: 0, data: null };

async function getEngineeringActivityMetrics() {
    if (engineeringMetricsCache.data && Date.now() < engineeringMetricsCache.expiresAt) {
        return engineeringMetricsCache.data;
    }
    const { execFileSync } = require('child_process');
    const colDateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' });
    const todayStr = colDateFmt.format(new Date());
    const monthPrefix = todayStr.slice(0, 7);
    const monthStartStr = `${monthPrefix}-01`;
    const since35dDate = colDateFmt.format(new Date(Date.now() - 35 * 86400000));
    const sevenDaysAgoMs = Date.now() - 7 * 86400000;

    const readLocalRepoCommits = (repoDir, repoName, sinceDateStr) => {
        try {
            if (!fs.existsSync(path.join(repoDir, '.git'))) return [];
            const raw = execFileSync(
                'git',
                ['-C', repoDir, 'log', `--since=${sinceDateStr} 00:00:00 -0500`, '--pretty=format:%h|%aI|%an|%s'],
                { encoding: 'utf8', timeout: 4000 }
            );
            return String(raw || '')
                .split('\n')
                .map(line => line.trim())
                .filter(Boolean)
                .map(line => {
                    const firstSep = line.indexOf('|');
                    const secondSep = line.indexOf('|', firstSep + 1);
                    const thirdSep = line.indexOf('|', secondSep + 1);
                    if (firstSep === -1 || secondSep === -1 || thirdSep === -1) return null;
                    return {
                        repo: repoName,
                        hash: line.slice(0, firstSep),
                        dateIso: line.slice(firstSep + 1, secondSep),
                        author: line.slice(secondSep + 1, thirdSep),
                        subject: line.slice(thirdSep + 1)
                    };
                })
                .filter(Boolean);
        } catch (err) {
            console.warn(`[Engineering Metrics] No se pudo leer git log de ${repoName}:`, err.message);
            return [];
        }
    };

    const whatbotCommits = readLocalRepoCommits(__dirname, 'whatbot', since35dDate);
    let sheeritpageCommits = readLocalRepoCommits(path.resolve(__dirname, '../sheeritpage'), 'sheeritpage', since35dDate);

    if (sheeritpageCommits.length === 0) {
        try {
            const headers = { 'Accept': 'application/vnd.github+json', 'User-Agent': 'whatbot-metrics' };
            if (process.env.GITHUB_TOKEN) {
                headers['Authorization'] = `Bearer ${process.env.GITHUB_TOKEN}`;
            }
            const ghRes = await fetch(
                `https://api.github.com/repos/developer-lifee/sheeritpage/commits?per_page=100&since=${encodeURIComponent(monthStartStr + 'T00:00:00-05:00')}`,
                { headers, signal: AbortSignal.timeout(4000) }
            );
            if (ghRes.ok) {
                const ghData = await ghRes.json();
                if (Array.isArray(ghData)) {
                    sheeritpageCommits = ghData.map(item => ({
                        repo: 'sheeritpage',
                        hash: String(item.sha || '').slice(0, 7),
                        dateIso: item.commit?.author?.date || item.commit?.committer?.date || '',
                        author: item.commit?.author?.name || '',
                        subject: String(item.commit?.message || '').split('\n')[0]
                    })).filter(c => c.dateIso);
                }
            }
        } catch (ghErr) {
            console.warn('[Engineering Metrics] Fallback GitHub API sheeritpage omitido:', ghErr.message);
        }
    }

    // Separar commits automáticos de Errors bot (Antigravity CLI, originados en reportes del equipo) de los commits propios de Esteban
    const isAutomatedCommit = (c) => /antigravity cli/i.test(String(c.author || ''));
    const sortedAll = [...whatbotCommits, ...sheeritpageCommits].sort(
        (a, b) => new Date(b.dateIso).getTime() - new Date(a.dateIso).getTime()
    );
    const allCommits = sortedAll.filter(c => !isAutomatedCommit(c));
    const errorsBotCommits = sortedAll.filter(isAutomatedCommit);
    let errorsBotToday = 0;
    let errorsBot7d = 0;
    let errorsBot30d = 0;
    let errorsBotMonth = 0;
    const thirtyDaysAgoMs = Date.now() - 30 * 86400000;
    for (const c of errorsBotCommits) {
        const dt = new Date(c.dateIso);
        if (isNaN(dt.getTime())) continue;
        const cDay = colDateFmt.format(dt);
        if (cDay === todayStr) errorsBotToday++;
        if (dt.getTime() >= sevenDaysAgoMs) errorsBot7d++;
        if (dt.getTime() >= thirtyDaysAgoMs) errorsBot30d++;
        if (cDay.slice(0, 7) === monthPrefix) errorsBotMonth++;
    }
    let firstCommitTodayAt = null;
    let lastCommitTodayAt = null;

    const byRepo = {
        whatbotToday: 0, sheeritpageToday: 0,
        whatbot7d: 0, sheeritpage7d: 0,
        whatbot30d: 0, sheeritpage30d: 0,
        whatbotMonth: 0, sheeritpageMonth: 0
    };
    let commitsToday = 0;
    let commits7d = 0;
    let commits30d = 0;
    let commitsMonth = 0;

    for (const c of allCommits) {
        const dt = new Date(c.dateIso);
        if (isNaN(dt.getTime())) continue;
        const cDay = colDateFmt.format(dt);
        const cMonth = cDay.slice(0, 7);
        const isWhatbot = c.repo === 'whatbot';

        if (cDay === todayStr) {
            commitsToday++;
            if (!firstCommitTodayAt || dt < new Date(firstCommitTodayAt)) firstCommitTodayAt = dt.toISOString();
            if (!lastCommitTodayAt || dt > new Date(lastCommitTodayAt)) lastCommitTodayAt = dt.toISOString();
            if (isWhatbot) byRepo.whatbotToday++; else byRepo.sheeritpageToday++;
        }
        if (dt.getTime() >= sevenDaysAgoMs) {
            commits7d++;
            if (isWhatbot) byRepo.whatbot7d++; else byRepo.sheeritpage7d++;
        }
        if (dt.getTime() >= thirtyDaysAgoMs) {
            commits30d++;
            if (isWhatbot) byRepo.whatbot30d++; else byRepo.sheeritpage30d++;
        }
        if (cMonth === monthPrefix) {
            commitsMonth++;
            if (isWhatbot) byRepo.whatbotMonth++; else byRepo.sheeritpageMonth++;
        }
    }

    const payload = {
        owner: 'Esteban',
        commitsToday,
        commits7d,
        commits30d,
        commitsMonth,
        byRepo,
        firstCommitTodayAt,
        lastCommitTodayAt,
        errorsBotToday,
        errorsBot7d,
        errorsBot30d,
        errorsBotMonth,
        recentCommits: allCommits.slice(0, 25)
    };
    engineeringMetricsCache = { expiresAt: Date.now() + 5 * 60 * 1000, data: payload };
    return payload;
}

let coachingMetricsCache = { expiresAt: 0, data: null };
async function getCoachingActivityMetrics() {
    if (coachingMetricsCache.data && Date.now() < coachingMetricsCache.expiresAt) {
        return coachingMetricsCache.data;
    }
    const GROUP_LABELS = {
        '120363161345379149@g.us': 'Junta / Operación',
        '120363427163636523@g.us': 'Errors bot',
        '120363102144405222@g.us': 'Admin Sheerit',
        '120363427611461110@g.us': 'Reembolsos'
    };
    const ownerFilter = `(
        sender_id = '267091416482023@lid'
        OR LOWER(COALESCE(sender_name, '')) LIKE '%esteban%'
        OR LOWER(COALESCE(sender_name, '')) LIKE '%david avila%'
        OR LOWER(COALESCE(sender_name, '')) LIKE '%homopasivo%'
    )`;
    const [totalsRows] = await pool.query(`
        SELECT
            SUM(DATE(DATE_SUB(created_at, INTERVAL 5 HOUR)) = DATE(DATE_SUB(NOW(), INTERVAL 5 HOUR))) AS today_cnt,
            SUM(created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)) AS d7_cnt,
            SUM(created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)) AS d30_cnt,
            SUM(DATE_FORMAT(DATE_SUB(created_at, INTERVAL 5 HOUR), '%Y-%m') = DATE_FORMAT(DATE_SUB(NOW(), INTERVAL 5 HOUR), '%Y-%m')) AS month_cnt
        FROM messages
        WHERE chat_id LIKE '%@g.us'
          AND ${ownerFilter}
    `);
    const [groupRows] = await pool.query(`
        SELECT chat_id, COUNT(*) AS month_cnt,
               SUM(DATE(DATE_SUB(created_at, INTERVAL 5 HOUR)) = DATE(DATE_SUB(NOW(), INTERVAL 5 HOUR))) AS today_cnt
        FROM messages
        WHERE chat_id LIKE '%@g.us'
          AND ${ownerFilter}
          AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)
        GROUP BY chat_id
        ORDER BY month_cnt DESC
    `);
    const t = (totalsRows && totalsRows[0]) || {};
    const payload = {
        owner: 'Esteban',
        messagesToday: Number(t.today_cnt || 0),
        messages7d: Number(t.d7_cnt || 0),
        messages30d: Number(t.d30_cnt || 0),
        messagesMonth: Number(t.month_cnt || 0),
        byGroup: (groupRows || []).map(g => ({
            chatId: g.chat_id,
            label: GROUP_LABELS[g.chat_id] || g.chat_id,
            today: Number(g.today_cnt || 0),
            last30d: Number(g.month_cnt || 0)
        }))
    };
    coachingMetricsCache = { expiresAt: Date.now() + 5 * 60 * 1000, data: payload };
    return payload;
}

app.get('/api/admin/tickets/metrics', async (req, res) => {
    try {
        const [summary] = await pool.query(`
            SELECT agent, COUNT(DISTINCT phone) as count 
            FROM resolved_tickets_log 
            GROUP BY agent 
            ORDER BY count DESC
        `);

        const [summaryToday] = await pool.query(`
            SELECT agent, COUNT(DISTINCT phone) as count 
            FROM resolved_tickets_log 
            WHERE DATE(DATE_SUB(resolvedAt, INTERVAL 5 HOUR)) = DATE(DATE_SUB(NOW(), INTERVAL 5 HOUR))
            GROUP BY agent 
            ORDER BY count DESC
        `);

        const [weeklyFlow] = await pool.query(`
            SELECT 
                DATE_FORMAT(DATE_SUB(resolvedAt, INTERVAL 5 HOUR), '%d/%m') as day_label, 
                agent,
                COUNT(DISTINCT phone) as count 
            FROM resolved_tickets_log 
            WHERE resolvedAt >= DATE_SUB(NOW(), INTERVAL 7 DAY)
            GROUP BY DATE(DATE_SUB(resolvedAt, INTERVAL 5 HOUR)), day_label, agent
            ORDER BY DATE(DATE_SUB(resolvedAt, INTERVAL 5 HOUR)) ASC, count DESC
        `);

        const [recent] = await pool.query(`
            SELECT id, phone, customerName, agent, COALESCE(category, 'Atención General') as category, durationSeconds, claimedAt, resolvedAt 
            FROM resolved_tickets_log 
            ORDER BY resolvedAt DESC 
            LIMIT 100
        `);

        // Actividad real en Base de Datos (cortes, renovaciones, ediciones) registrada en system_activity_logs
        let dbActivityToday = [];
        let dbActivity7d = [];
        try {
            const [todayDbRows] = await pool.query(`
                SELECT
                    COALESCE(NULLIF(TRIM(agent_name), ''), agent_email) AS agent,
                    COUNT(*) AS db_actions,
                    SUM(action_type = 'CLIENT_CUT_SERVICE') AS cuts,
                    SUM(action_type = 'CLIENT_UPDATE_EXPIRATION') AS renewals,
                    SUM(action_type = 'CLIENT_UPDATE_FIELDS') AS edits,
                    MIN(created_at) AS first_at,
                    MAX(created_at) AS last_at
                FROM system_activity_logs
                WHERE DATE(created_at) = CURDATE()
                  AND COALESCE(NULLIF(TRIM(agent_name), ''), agent_email) IS NOT NULL
                GROUP BY agent
                ORDER BY db_actions DESC
            `);
            dbActivityToday = todayDbRows || [];

            const [rows7d] = await pool.query(`
                SELECT
                    COALESCE(NULLIF(TRIM(agent_name), ''), agent_email) AS agent,
                    COUNT(*) AS db_actions,
                    SUM(action_type = 'CLIENT_CUT_SERVICE') AS cuts,
                    SUM(action_type = 'CLIENT_UPDATE_EXPIRATION') AS renewals,
                    SUM(action_type = 'CLIENT_UPDATE_FIELDS') AS edits
                FROM system_activity_logs
                WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
                  AND COALESCE(NULLIF(TRIM(agent_name), ''), agent_email) IS NOT NULL
                GROUP BY agent
                ORDER BY db_actions DESC
            `);
            dbActivity7d = (rows7d || []).map(r => ({
                agent: r.agent,
                dbActions: Number(r.db_actions || 0),
                cuts: Number(r.cuts || 0),
                renewals: Number(r.renewals || 0),
                edits: Number(r.edits || 0)
            }));
        } catch (dbActErr) {
            console.warn('[Tickets Metrics] No se pudo consultar system_activity_logs:', dbActErr.message);
        }

        const engineeringActivity = await getEngineeringActivityMetrics().catch(() => ({
            owner: 'Esteban',
            commitsToday: 0,
            commits7d: 0,
            commitsMonth: 0,
            byRepo: { whatbotToday: 0, sheeritpageToday: 0, whatbot7d: 0, sheeritpage7d: 0, whatbotMonth: 0, sheeritpageMonth: 0 },
            recentCommits: []
        }));

        const coachingActivity = await getCoachingActivityMetrics().catch(() => ({
            owner: 'Esteban',
            messagesToday: 0,
            messages7d: 0,
            messages30d: 0,
            messagesMonth: 0,
            byGroup: []
        }));

        const { getContentActivityMetrics } = require('./services/contentTrackingService');
        const contentActivity = await getContentActivityMetrics().catch(() => ({
            owner: 'Carol Cubillos',
            contentToday: 0,
            content7d: 0,
            contentMonth: 0,
            byAgentToday: [],
            recentItems: []
        }));

        const normalizeAgentBucket = (raw) => {
            const trimmed = String(raw || '').trim();
            const low = trimmed.toLowerCase();
            if (
                low === 'esteban' ||
                low === 'esteban (admin)' ||
                low === 'esteban (cli)' ||
                low === 'estebanavila182@outlook.com' ||
                low === 'admin@sheerit.co' ||
                low === 'admin@sheerit.com' ||
                low === 'admin'
            ) {
                return { key: 'esteban', displayName: 'Esteban', isSystem: false };
            }
            if (low === 'bot / sistema' || low === 'sistema') {
                return { key: 'system', displayName: 'Bot / Automatización', isSystem: true };
            }
            return { key: low, displayName: trimmed, isSystem: false };
        };

        const isTestAgentName = (name) => {
            const low = String(name || '').trim().toLowerCase();
            return low === 'test' || low === 'testagent';
        };

        const summaryMap = new Map();
        for (const r of summary) {
            if (isTestAgentName(r.agent)) continue;
            const bucket = normalizeAgentBucket(r.agent);
            if (!bucket.key) continue;
            const cur = summaryMap.get(bucket.key) || { agent: bucket.displayName, count: 0 };
            cur.count += Number(r.count || 0);
            summaryMap.set(bucket.key, cur);
        }
        const normalizedSummary = Array.from(summaryMap.values()).sort((a, b) => b.count - a.count);

        const weeklyFlowMap = new Map();
        for (const r of weeklyFlow) {
            if (isTestAgentName(r.agent)) continue;
            const bucket = normalizeAgentBucket(r.agent);
            if (!bucket.key) continue;
            const mapKey = `${r.day_label}__${bucket.key}`;
            const cur = weeklyFlowMap.get(mapKey) || { day_label: r.day_label, agent: bucket.displayName, count: 0 };
            cur.count += Number(r.count || 0);
            weeklyFlowMap.set(mapKey, cur);
        }
        const normalizedWeeklyFlow = Array.from(weeklyFlowMap.values());

        const db7dMap = new Map();
        for (const r of dbActivity7d) {
            const bucket = normalizeAgentBucket(r.agent);
            if (!bucket.key) continue;
            const cur = db7dMap.get(bucket.key) || {
                agent: bucket.displayName,
                isSystem: bucket.isSystem,
                dbActions: 0,
                cuts: 0,
                renewals: 0,
                edits: 0
            };
            cur.dbActions += Number(r.dbActions || 0);
            cur.cuts += Number(r.cuts || 0);
            cur.renewals += Number(r.renewals || 0);
            cur.edits += Number(r.edits || 0);
            db7dMap.set(bucket.key, cur);
        }
        const normalizedDbActivity7d = Array.from(db7dMap.values())
            .sort((a, b) => Number(a.isSystem) - Number(b.isSystem) || b.dbActions - a.dbActions);

        const mergedTodayMap = new Map();
        for (const r of summaryToday) {
            if (isTestAgentName(r.agent)) continue;
            const { key, displayName, isSystem } = normalizeAgentBucket(r.agent);
            if (!key) continue;
            const existing = mergedTodayMap.get(key) || {
                agent: displayName,
                isSystem,
                ticketsResolved: 0,
                dbActions: 0,
                cuts: 0,
                renewals: 0,
                edits: 0,
                commits: 0,
                contentCount: 0,
                totalRealActions: 0,
                firstActionAt: null,
                lastActionAt: null
            };
            existing.ticketsResolved += Number(r.count || 0);
            existing.totalRealActions = existing.ticketsResolved + existing.dbActions + existing.commits + (existing.contentCount || 0);
            mergedTodayMap.set(key, existing);
        }
        for (const r of dbActivityToday) {
            const { key, displayName, isSystem } = normalizeAgentBucket(r.agent);
            if (!key) continue;
            const existing = mergedTodayMap.get(key) || {
                agent: displayName,
                isSystem,
                ticketsResolved: 0,
                dbActions: 0,
                cuts: 0,
                renewals: 0,
                edits: 0,
                commits: 0,
                contentCount: 0,
                totalRealActions: 0,
                firstActionAt: null,
                lastActionAt: null
            };
            const dbActions = Number(r.db_actions || 0);
            existing.dbActions += dbActions;
            existing.cuts += Number(r.cuts || 0);
            existing.renewals += Number(r.renewals || 0);
            existing.edits += Number(r.edits || 0);
            existing.totalRealActions = existing.ticketsResolved + existing.dbActions + existing.commits + (existing.contentCount || 0);
            existing.firstActionAt = !existing.firstActionAt || (r.first_at && new Date(r.first_at) < new Date(existing.firstActionAt)) ? r.first_at : existing.firstActionAt;
            existing.lastActionAt = !existing.lastActionAt || (r.last_at && new Date(r.last_at) > new Date(existing.lastActionAt)) ? r.last_at : existing.lastActionAt;
            mergedTodayMap.set(key, existing);
        }
        for (const r of (contentActivity.byAgentToday || [])) {
            const { key, displayName, isSystem } = normalizeAgentBucket(r.agent_name);
            if (!key) continue;
            const existing = mergedTodayMap.get(key) || {
                agent: displayName,
                isSystem,
                ticketsResolved: 0,
                dbActions: 0,
                cuts: 0,
                renewals: 0,
                edits: 0,
                commits: 0,
                contentCount: 0,
                totalRealActions: 0,
                firstActionAt: null,
                lastActionAt: null
            };
            existing.contentCount = (existing.contentCount || 0) + Number(r.count || 0);
            existing.totalRealActions = existing.ticketsResolved + existing.dbActions + existing.commits + existing.contentCount;
            existing.firstActionAt = !existing.firstActionAt || (r.first_at && new Date(r.first_at) < new Date(existing.firstActionAt)) ? r.first_at : existing.firstActionAt;
            existing.lastActionAt = !existing.lastActionAt || (r.last_at && new Date(r.last_at) > new Date(existing.lastActionAt)) ? r.last_at : existing.lastActionAt;
            mergedTodayMap.set(key, existing);
        }
        if (engineeringActivity.commitsToday > 0) {
            const existingEst = mergedTodayMap.get('esteban') || {
                agent: 'Esteban',
                isSystem: false,
                ticketsResolved: 0,
                dbActions: 0,
                cuts: 0,
                renewals: 0,
                edits: 0,
                commits: 0,
                contentCount: 0,
                totalRealActions: 0,
                firstActionAt: null,
                lastActionAt: null
            };
            existingEst.commits = engineeringActivity.commitsToday;
            const fc = engineeringActivity.firstCommitTodayAt;
            const lc = engineeringActivity.lastCommitTodayAt;
            if (fc && (!existingEst.firstActionAt || new Date(fc) < new Date(existingEst.firstActionAt))) existingEst.firstActionAt = fc;
            if (lc && (!existingEst.lastActionAt || new Date(lc) > new Date(existingEst.lastActionAt))) existingEst.lastActionAt = lc;
            existingEst.totalRealActions = existingEst.ticketsResolved + existingEst.dbActions + existingEst.commits + (existingEst.contentCount || 0);
            mergedTodayMap.set('esteban', existingEst);
        }
        const realActivityToday = Array.from(mergedTodayMap.values())
            .sort((a, b) => Number(Boolean(a.isSystem)) - Number(Boolean(b.isSystem)) || b.totalRealActions - a.totalRealActions);

        // Métricas automáticas de velocidad y atención real calculadas directo desde timestamps de messages (sin depender de clics en "Resolver")
        let realMessageMetrics = {
            today: { chats: 0, avgFirstResponseSec: null, avgHandlingSec: null },
            last7d: { chats: 0, avgFirstResponseSec: null, avgHandlingSec: null },
            byDay7d: []
        };
        try {
            const [msgMetricRows] = await pool.query(`
                SELECT
                    DATE(DATE_SUB(m.created_at, INTERVAL 5 HOUR)) AS day_col,
                    DATE_FORMAT(DATE_SUB(m.created_at, INTERVAL 5 HOUR), '%d/%m') AS day_label,
                    m.chat_id,
                    MIN(CASE WHEN m.is_from_me = 0 THEN m.created_at END) AS first_in_at,
                    MIN(CASE WHEN m.is_from_me = 1 AND (m.bot_intent IS NULL OR m.bot_intent = '') AND COALESCE(m.body, '') NOT LIKE '%🤖%' THEN m.created_at END) AS first_out_at,
                    MAX(CASE WHEN m.is_from_me = 1 AND (m.bot_intent IS NULL OR m.bot_intent = '') AND COALESCE(m.body, '') NOT LIKE '%🤖%' THEN m.created_at END) AS last_out_at
                FROM messages m
                WHERE m.created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
                  AND m.chat_id NOT LIKE '%@g.us'
                GROUP BY day_col, day_label, m.chat_id
                HAVING first_in_at IS NOT NULL AND first_out_at IS NOT NULL
            `);

            const todayCol = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
            const agg = (arr) => {
                if (!arr.length) return { chats: 0, avgFirstResponseSec: null, avgHandlingSec: null };
                const frs = arr.map(x => x.frSec).filter(v => v !== null && v >= 0 && v <= 86400);
                const hds = arr.map(x => x.hdSec).filter(v => v !== null && v >= 0 && v <= 86400);
                return {
                    chats: arr.length,
                    avgFirstResponseSec: frs.length ? Math.round(frs.reduce((a, b) => a + b, 0) / frs.length) : null,
                    avgHandlingSec: hds.length ? Math.round(hds.reduce((a, b) => a + b, 0) / hds.length) : null
                };
            };

            const allParsed = (msgMetricRows || []).map(r => {
                const tIn = new Date(r.first_in_at).getTime();
                const tFirstOut = new Date(r.first_out_at).getTime();
                const tLastOut = new Date(r.last_out_at).getTime();
                return {
                    dayCol: r.day_col instanceof Date ? r.day_col.toISOString().slice(0, 10) : String(r.day_col).slice(0, 10),
                    dayLabel: r.day_label,
                    frSec: tFirstOut >= tIn ? Math.round((tFirstOut - tIn) / 1000) : null,
                    hdSec: tLastOut >= tIn ? Math.round((tLastOut - tIn) / 1000) : null
                };
            });

            const todayItems = allParsed.filter(x => x.dayCol === todayCol);
            const byDayMap = new Map();
            for (const x of allParsed) {
                if (!byDayMap.has(x.dayCol)) byDayMap.set(x.dayCol, { label: x.dayLabel, items: [] });
                byDayMap.get(x.dayCol).items.push(x);
            }
            const byDay7d = Array.from(byDayMap.entries())
                .sort((a, b) => a[0].localeCompare(b[0]))
                .map(([dayCol, obj]) => ({ day: dayCol, day_label: obj.label, ...agg(obj.items) }));

            realMessageMetrics = {
                today: agg(todayItems),
                last7d: agg(allParsed),
                byDay7d
            };
        } catch (msgMetErr) {
            console.warn('[Tickets Metrics] Error calculando realMessageMetrics:', msgMetErr.message);
        }

        res.json({
            success: true,
            summary: normalizedSummary,
            summaryToday,
            recent,
            weeklyFlow: normalizedWeeklyFlow,
            realActivityToday,
            dbActivity7d: normalizedDbActivity7d,
            engineeringActivity,
            coachingActivity,
            contentActivity,
            realMessageMetrics
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Rutas de catálogo, disponibilidad, analítica, contabilidad y streaming desacopladas
registerAdminCatalogAndAccountingRoutes(app, routeContext);

const { downloadMediaWithRetry: sharedDownloadMediaWithRetry, bootstrapWWebJsClientReady, cleanSessionLocks } = require('./services/waTransportHelper');

async function downloadMediaWithRetry(msg, retries = 3, delay = 1500) {
    return sharedDownloadMediaWithRetry(msg, { retries, delayMs: delay, timeoutMs: 25000, requireHasMedia: true });
}

async function resolveJidForPhone(phone) {
    if (!phone) return '';
    if (String(phone).includes('@g.us')) return String(phone).trim();
    const cleanPhone = phone.replace(/\D/g, '').slice(-10);
    const fullClean = phone.replace(/\D/g, '');

    // 1. Si es un LID explícito pero existe un mapeo en chats
    if (phone.includes('@lid')) {
        try {
            const [chatRows] = await pool.query(
                `SELECT chat_id FROM chats WHERE chat_id = ? OR customer_phone LIKE ? LIMIT 1`,
                [phone.trim().toLowerCase(), `%${cleanPhone}%`]
            );
            if (chatRows.length > 0 && chatRows[0].chat_id) return chatRows[0].chat_id;
        } catch (e) { }
        return phone.trim().toLowerCase();
    }

    // 2. Validar primero en la base de datos chats por customer_phone o chat_id
    if (cleanPhone) {
        try {
            const [chatRows] = await pool.query(
                `SELECT chat_id FROM chats WHERE customer_phone = ? OR customer_phone = ? OR customer_phone LIKE ? OR chat_id LIKE ? ORDER BY updated_at DESC LIMIT 1`,
                [fullClean, cleanPhone, `%${cleanPhone}%`, `%${cleanPhone}%`]
            );
            if (chatRows.length > 0 && chatRows[0].chat_id) {
                return chatRows[0].chat_id;
            }
        } catch (err) {
            console.error("[resolveJidForPhone] Error en DB query:", err.message);
        }
    }

    if (phone.includes('@c.us')) {
        return phone.trim().toLowerCase();
    }

    const userId = (fullClean || cleanPhone) + '@c.us';

    // 3. Validar en userStates en memoria
    const state = userStates.get(userId) || userStates.get(cleanPhone + '@lid');
    if (state && state.chatJid) {
        return state.chatJid;
    }

    // 4. Fallback: Buscar en client.getChats() del navegador de Puppeteer
    if (client && client.info) {
        try {
            const chats = await client.getChats();
            for (const chat of chats) {
                if (chat.isGroup) continue;
                let matchFound = chat.id.user.includes(cleanPhone) || cleanPhone.includes(chat.id.user);
                
                // Búsqueda inteligente por número de contacto real en chats tipo @lid
                if (!matchFound && chat.id._serialized.endsWith('@lid')) {
                    try {
                        const contact = await Promise.race([
                            chat.getContact(),
                            new Promise((_, r) => setTimeout(() => r(new Error("Timeout")), 800))
                        ]).catch(() => null);
                        if (contact && contact.number && (contact.number.includes(cleanPhone) || cleanPhone.includes(contact.number))) {
                            matchFound = true;
                        }
                    } catch (e) { }
                }

                if (matchFound) {
                    // Actualizar mapeo en base de datos previniendo violación de FK
                    const [custExists] = await pool.query('SELECT phone FROM customers WHERE phone = ?', [cleanPhone]);
                    if (custExists.length > 0) {
                        await pool.query(
                            `INSERT INTO chats (chat_id, customer_phone, last_message_time) 
                              VALUES (?, ?, NOW()) 
                              ON DUPLICATE KEY UPDATE customer_phone = VALUES(customer_phone)`,
                            [chat.id._serialized, cleanPhone]
                        );
                    } else {
                        await pool.query(
                            `INSERT INTO chats (chat_id, last_message_time) 
                              VALUES (?, NOW()) 
                              ON DUPLICATE KEY UPDATE last_message_time = NOW()`,
                            [chat.id._serialized]
                        );
                    }

                    // Actualizar en userStates
                    const rawState = userStates.get(userId) || userStates.get(chat.id._serialized);
                    if (rawState && typeof rawState === 'object') {
                        rawState.chatJid = chat.id._serialized;
                        userStates.set(chat.id._serialized, rawState);
                    } else {
                        userStates.set(chat.id._serialized, { chatJid: chat.id._serialized });
                    }
                    return chat.id._serialized;
                }
            }
        } catch (chatsErr) {
            console.error("[resolveJidForPhone] Error en client.getChats:", chatsErr.message);
        }
    }

    return userId; // Fallback final
}

app.get('/api/admin/chat-messages', async (req, res) => {
    try {
        const { phone } = req.query;
        if (!phone) return res.status(400).json({ error: 'Falta el número de teléfono' });

        const rawPhone = phone.trim();
        const targetChatId = await resolveJidForPhone(rawPhone);
        const cleanDigits = rawPhone.replace(/\D/g, '');
        const clean10 = cleanDigits.slice(-10);

        // 1. Obtener el historial de la base de datos buscando por todos los posibles identificadores del chat
        let [rows] = await pool.query(
            `SELECT * FROM messages 
             WHERE (chat_id = ? 
                OR chat_id = ? 
                OR chat_id = ? 
                OR chat_id = ?
                OR (LENGTH(?) >= 10 AND (chat_id LIKE ? OR sender_id LIKE ?)))
                AND ((body IS NOT NULL AND TRIM(body) <> '') OR media_path IS NOT NULL)
             ORDER BY created_at DESC LIMIT 60`,
            [
                rawPhone,
                targetChatId,
                `${cleanDigits}@lid`,
                `${cleanDigits}@c.us`,
                clean10,
                `%${clean10}%`,
                `%${clean10}%`
            ]
        );

        // 2. REGLA MULTIVERSAL: Auto-sincronización en vivo con WhatsApp Puppeteer si la BD no tiene mensajes
        if ((!rows || rows.length === 0) && client && client.info) {
            try {
                console.log(`[Auto-Sync Universal] 🔄 Sincronizando historial en vivo para @${phone} (JID: ${targetChatId})...`);
                let liveChat = null;
                const candidates = [targetChatId, rawPhone, `${cleanDigits}@lid`, `57${clean10}@c.us`, `${clean10}@c.us`].filter(Boolean);
                for (const cId of candidates) {
                    try {
                        liveChat = await client.getChatById(cId);
                        if (liveChat) break;
                    } catch (e) {}
                }

                if (liveChat) {
                    await liveChat.syncHistory().catch(() => { });
                    const liveMsgs = await liveChat.fetchMessages({ limit: 60 }).catch(() => []);

                    for (const m of liveMsgs) {
                        try {
                            await saveMessage(m);
                        } catch (sErr) { }
                    }

                    // Vincular customer_phone en tabla chats si es un chat LID
                    if (clean10 && liveChat.id && liveChat.id._serialized) {
                        try {
                            await pool.query(
                                `INSERT INTO chats (chat_id, customer_phone, last_message_time) 
                                  VALUES (?, ?, NOW()) 
                                  ON DUPLICATE KEY UPDATE customer_phone = VALUES(customer_phone)`,
                                [liveChat.id._serialized, clean10.length === 10 ? '57' + clean10 : clean10]
                            );
                        } catch (e) { }
                    }

                    // Re-consultar la base de datos recién actualizada
                    [rows] = await pool.query(
                        `SELECT * FROM messages 
                         WHERE (chat_id = ? 
                            OR chat_id = ? 
                            OR chat_id = ? 
                            OR (LENGTH(?) >= 10 AND chat_id LIKE ?))
                            AND ((body IS NOT NULL AND TRIM(body) <> '') OR media_path IS NOT NULL)
                         ORDER BY created_at DESC LIMIT 60`,
                        [rawPhone, targetChatId, liveChat.id._serialized, clean10, `%${clean10}%`]
                    );
                }
            } catch (syncErr) {
                console.error("[Auto-Sync Universal] Error durante sincronización en vivo:", syncErr.message);
            }
        }

        const formatted = (rows || []).filter(m => (m.body && m.body.trim() !== '') || !!m.media_path).map(m => ({
            id: m.message_id || `msg_${m.id}`,
            body: m.body || (m.media_path ? '📷 Foto / Archivo' : ''),
            fromMe: m.is_from_me === 1 || m.direction === 'outbound',
            timestamp: new Date(m.created_at).getTime(),
            type: m.message_type || (m.media_path ? 'media' : 'text'),
            hasMedia: !!m.media_path,
            mediaPath: m.media_path,
            mediaMime: m.media_mime,
            reactions: []
        })).reverse();

        // Adjuntar reacciones de WhatsApp si existen
        const msgIds = formatted.map(m => m.id).filter(id => id && !String(id).startsWith('msg_'));
        if (msgIds.length > 0) {
            try {
                await ensureMessageReactionsTable();
                const [reactRows] = await pool.query(
                    `SELECT message_id, emoji, is_from_me FROM message_reactions WHERE message_id IN (?)`,
                    [msgIds]
                );
                if (reactRows && reactRows.length > 0) {
                    const reactMap = new Map();
                    for (const rr of reactRows) {
                        if (!rr.emoji) continue;
                        if (!reactMap.has(rr.message_id)) reactMap.set(rr.message_id, new Map());
                        const emMap = reactMap.get(rr.message_id);
                        const prev = emMap.get(rr.emoji) || { emoji: rr.emoji, count: 0, fromMe: false };
                        prev.count += 1;
                        if (rr.is_from_me === 1) prev.fromMe = true;
                        emMap.set(rr.emoji, prev);
                    }
                    for (const fm of formatted) {
                        const emMap = reactMap.get(fm.id);
                        if (emMap) fm.reactions = Array.from(emMap.values());
                    }
                }
            } catch (reactErr) {
                console.warn('[Reactions] Error cargando reacciones:', reactErr.message);
            }
        }

        return res.json(formatted);
    } catch (err) {
        console.error("Error fetching chat messages from DB:", err.message);
        return res.status(500).json({ error: 'Error interno al obtener los mensajes del chat' });
    }
});

app.post('/api/admin/chat-messages/sync', async (req, res) => {
    try {
        const { phone } = req.body;
        if (!phone) return res.status(400).json({ error: 'Falta el número de teléfono' });

        if (!client || !client.info) {
            return res.status(503).json({ error: 'WhatsApp client is not ready' });
        }

        const targetChatId = await resolveJidForPhone(phone);

        const chat = await client.getChatById(targetChatId);
        await chat.syncHistory().catch(() => { });
        const messages = await chat.fetchMessages({ limit: 50 });

        // Guardar/actualizar en base de datos de manera secuencial para no saturar
        for (const msg of messages) {
            try {
                await saveMessage(msg);
            } catch (err) {
                console.error("Error guardando mensaje en sincronización:", err.message);
            }
        }

        // Recuperar historial actualizado desde la base de datos usando el ID resuelto
        const [rows] = await pool.query(
            `SELECT * FROM messages WHERE chat_id = ? AND ((body IS NOT NULL AND TRIM(body) <> '') OR media_path IS NOT NULL) ORDER BY created_at DESC LIMIT 40`,
            [targetChatId]
        );

        const formatted = rows.filter(m => (m.body && m.body.trim() !== '') || !!m.media_path).map(m => ({
            id: m.message_id,
            body: m.body || "",
            fromMe: m.direction ? (m.direction === 'outbound') : (m.is_from_me === 1 || m.isFromMe === 1),
            timestamp: new Date(m.created_at).getTime(),
            type: m.message_type || 'text',
            hasMedia: !!m.media_path,
            mediaPath: m.media_path,
            mediaMime: m.media_mime
        }));

        formatted.reverse();
        res.json({ success: true, messages: formatted });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/admin/chat-messages/send', async (req, res) => {
    try {
        const { phone, message, emoji, agentName, password, fromLine, overrideCartTotal, clearCart } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
        if (!phone || !message) return res.status(400).json({ success: false, message: 'Faltan campos obligatorios' });

        // Concatenar el emoji del asesor si está presente
        const prefix = emoji ? `${emoji.trim()} ` : "";
        const finalMessage = prefix + message;

        // Extraer total si el mensaje contiene una nueva cotización/combo explícita
        const extractQuotedTotal = (text) => {
            const raw = String(text || '');
            const looksLikeQuote = /(llave\s*bre-?v|0087387259|descuento\s*(?:de\s*)?combo|total\s*a\s*(?:pagar|transferir))/i.test(raw);
            if (!looksLikeQuote) return null;
            const totalMatch = raw.match(/(?:\*\s*)?total(?:\s*(?:a\s*pagar|a\s*transferir|mensual))?\s*:?\s*(?:\*\s*)*\$?\s*([\d.]{4,9})/i);
            if (!totalMatch) return null;
            const parsed = Number(totalMatch[1].replace(/\./g, '').replace(/,/g, ''));
            return Number.isFinite(parsed) && parsed >= 1000 ? parsed : null;
        };

        const applyCartUpdate = (baseState) => {
            const quotedTotal = extractQuotedTotal(finalMessage);
            const explicitTotal = Number(overrideCartTotal);
            const hasExplicitTotal = Number.isFinite(explicitTotal) && explicitTotal > 0;
            const shouldResetCart = Boolean(clearCart) || hasExplicitTotal || quotedTotal !== null;
            if (!shouldResetCart) return baseState;
            const resolvedTotal = hasExplicitTotal ? explicitTotal : (quotedTotal !== null ? quotedTotal : 0);
            console.log(`[ChatSend] 🔄 Actualizando carrito para ${phone}: total=${resolvedTotal} (clearCart=${Boolean(clearCart)}, explicit=${hasExplicitTotal}, quoted=${quotedTotal})`);
            return {
                ...baseState,
                items: [],
                selected: [],
                currentIndex: 0,
                checkAmount: 0,
                total: resolvedTotal,
                cartResetAt: Date.now()
            };
        };

        let targetChatId = String(phone).trim();
        if (client && client.info) {
            try {
                targetChatId = await resolveJidForPhone(phone);
            } catch (_) {}
        }
        const currentState = userStates.get(targetChatId) || userStates.get(phone) || {};
        const effectiveLine = fromLine === '310'
            ? '310'
            : (fromLine === '311' ? '311' : (currentState.sourceLine === '310' ? '310' : '311'));

        const isBotManagedMessage = finalMessage.includes('🤖');

        if (effectiveLine === '310') {
            const targetPhoneOrJid = currentState.realPhone || targetChatId || phone;
            const bRes = await fetch('http://127.0.0.1:3005/send', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone: targetPhoneOrJid, message: finalMessage }),
                signal: AbortSignal.timeout(12000)
            });
            const bData = await bRes.json().catch(() => null);
            if (!bRes.ok || !bData?.success) {
                return res.status(bRes.status || 503).json({
                    success: false,
                    message: bData?.message || 'Error enviando mensaje por Línea 310 (Baileys).'
                });
            }

            if (isBotManagedMessage) {
                // Mensaje marcado con 🤖: mantener gestión automática del bot sin pasar a waiting_human/advisor
                userStates.set(targetChatId, applyCartUpdate({
                    ...currentState,
                    sourceLine: '310',
                    lastMessage: finalMessage,
                    lastMessageTime: Date.now()
                }));
            } else {
                userStates.set(targetChatId, applyCartUpdate({
                    ...currentState,
                    state: 'waiting_human',
                    waitingCount: 0,
                    claimedAt: resolveClaimedTimestamp(currentState),
                    lastHumanInteraction: Date.now(),
                    waiting_human_mode: 'advisor',
                    sourceLine: '310',
                    agent: agentName || currentState.agent || null,
                    lastMessage: finalMessage,
                    lastMessageTime: Date.now()
                }));
                if (global.supportQueue) {
                    const qIdx = global.supportQueue.indexOf(targetChatId);
                    if (qIdx !== -1) global.supportQueue.splice(qIdx, 1);
                }
            }
            if (typeof saveUserStates === 'function') saveUserStates();
            return res.json({
                success: true,
                message: 'Mensaje enviado por Línea 310 (Baileys)',
                sentFromLine: '310',
                sentFromPhone: bData.sentFromPhone || '573107946794'
            });
        }

        if (!client || !client.info) {
            return res.status(503).json({ success: false, message: 'WhatsApp client (311) is not ready' });
        }

        await client.sendMessage(targetChatId, finalMessage);

        if (isBotManagedMessage) {
            // Mensaje marcado con 🤖: no silenciar el bot ni forzar estado waiting_human/advisor
            userStates.set(targetChatId, applyCartUpdate({
                ...currentState,
                sourceLine: '311',
                lastMessage: finalMessage,
                lastMessageTime: Date.now()
            }));
        } else {
            // Silenciar el bot para este usuario (modo advisor) ya que hay interacción manual
            userStates.set(targetChatId, applyCartUpdate({
                ...currentState,
                state: 'waiting_human',
                waitingCount: 0,
                claimedAt: resolveClaimedTimestamp(currentState),
                lastHumanInteraction: Date.now(),
                waiting_human_mode: 'advisor',
                sourceLine: '311',
                agent: agentName || currentState.agent || null,
                lastMessage: finalMessage,
                lastMessageTime: Date.now()
            }));

            // Remover de la cola de soporte activo si está en ella
            if (global.supportQueue) {
                const qIdx = global.supportQueue.indexOf(targetChatId);
                if (qIdx !== -1) global.supportQueue.splice(qIdx, 1);
            }
        }

        res.json({
            success: true,
            message: 'Mensaje enviado correctamente',
            sentFromLine: '311',
            sentFromPhone: '573118587974'
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/admin/chat-messages/send-media', express.json({ limit: '10mb' }), async (req, res) => {
    try {
        const { phone, mediaPath, caption } = req.body || {};
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
        if (!phone || !mediaPath) return res.status(400).json({ success: false, message: 'Faltan phone o mediaPath' });
        if (!client || !client.info) return res.status(503).json({ success: false, message: 'WhatsApp client (311) is not ready' });

        const uploadsRoot = path.resolve(__dirname, 'uploads', 'media');
        const absPath = path.resolve(__dirname, String(mediaPath));
        if (!absPath.startsWith(uploadsRoot + path.sep) || !fs.existsSync(absPath)) {
            return res.status(400).json({ success: false, message: 'Archivo media inválido o no encontrado' });
        }

        const targetChatId = await resolveJidForPhone(phone);
        const { MessageMedia } = require('whatsapp-web.js');
        const media = MessageMedia.fromFilePath(absPath);
        await client.sendMessage(targetChatId, media, caption ? { caption: String(caption) } : undefined);

        return res.json({
            success: true,
            message: 'Media enviado correctamente',
            sentTo: targetChatId,
            sentFromLine: '311'
        });
    } catch (e) {
        console.error('[send-media] Error:', e.message);
        return res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/admin/chat-messages/send-audio', express.json({ limit: '10mb' }), async (req, res) => {
    try {
        const { phone, audio, mimetype, agentName, password, fromLine } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
        if (!phone || !audio || !mimetype) return res.status(400).json({ success: false, message: 'Faltan campos obligatorios' });

        const userId = phone.includes('@') ? phone : phone + '@c.us';
        const currentAudioState = userStates.get(userId) || userStates.get(phone) || {};
        const use310Audio = fromLine === '310' || currentAudioState.sourceLine === '310' || (!client || !client.info);
        if (use310Audio) {
            const bRes = await fetch('http://127.0.0.1:3005/send-audio', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    phone: currentAudioState.realPhone || userId || phone,
                    audio,
                    mimetype,
                    agentName
                }),
                signal: AbortSignal.timeout(15000)
            });
            const bData = await bRes.json().catch(() => null);
            if (!bRes.ok || !bData?.success) {
                return res.status(bRes.status || 503).json({
                    success: false,
                    message: bData?.message || 'Error enviando nota de voz por Línea 310 (Baileys).'
                });
            }
            userStates.set(userId, {
                ...currentAudioState,
                state: 'waiting_human',
                waitingCount: 0,
                claimedAt: resolveClaimedTimestamp(currentAudioState),
                lastHumanInteraction: Date.now(),
                waiting_human_mode: 'advisor',
                sourceLine: '310',
                agent: agentName || currentAudioState.agent || null,
                lastMessage: '🎙️ Nota de voz',
                lastMessageTime: Date.now()
            });
            if (typeof saveUserStates === 'function') saveUserStates();
            return res.json({
                success: true,
                message: 'Nota de voz enviada por Línea 310 (Baileys)',
                sentFromLine: '310',
                sentFromPhone: bData.sentFromPhone || '573107946794'
            });
        }
        if (!client || !client.info) {
            return res.status(503).json({ success: false, message: 'WhatsApp client is not ready' });
        }

        // Parse base64
        let base64Data = audio;
        if (audio.includes('base64,')) {
            base64Data = audio.split('base64,')[1];
        }

        const fs = require('fs');
        const path = require('path');
        const { exec } = require('child_process');
        const uploadDir = path.join(__dirname, 'uploads', 'media');
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }

        const tempId = Date.now();
        const tempRawPath = path.join(uploadDir, `temp_raw_${tempId}`);
        const tempOpusPath = path.join(uploadDir, `temp_opus_${tempId}.ogg`);

        // Write raw WebM/audio data to temporary file
        fs.writeFileSync(tempRawPath, Buffer.from(base64Data, 'base64'));

        // Convert raw WebM to proper Ogg/Opus voice note
        await new Promise((resolve, reject) => {
            exec(`ffmpeg -y -i "${tempRawPath}" -c:a libopus -b:a 64k "${tempOpusPath}"`, (err, stdout, stderr) => {
                if (err) {
                    console.error("[send-audio] ffmpeg error:", stderr);
                    reject(err);
                } else {
                    resolve();
                }
            });
        });

        // Read the proper Opus Ogg file
        const opusBuffer = fs.readFileSync(tempOpusPath);
        const base64Opus = opusBuffer.toString('base64');

        // Delete temporary files
        try {
            if (fs.existsSync(tempRawPath)) fs.unlinkSync(tempRawPath);
            if (fs.existsSync(tempOpusPath)) fs.unlinkSync(tempOpusPath);
        } catch (delErr) {
            console.error("[send-audio] Error cleaning temp files:", delErr);
        }

        const { MessageMedia } = require('whatsapp-web.js');
        const media = new MessageMedia('audio/ogg; codecs=opus', base64Opus, 'voice.ogg');

        const targetChatId = await resolveJidForPhone(phone);

        // Send audio as voice note
        const msg = await client.sendMessage(targetChatId, media, { sendAudioAsVoice: true });

        // Save proper audio file in uploads directory
        const fileName = `${Date.now()}_voice.ogg`;
        const filePath = path.join(uploadDir, fileName);
        fs.writeFileSync(filePath, opusBuffer);

        // Save message to MySQL using targetChatId
        try {
            await pool.query(
                `INSERT INTO messages (message_id, chat_id, body, is_from_me, created_at, message_type, media_path, media_mime)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    msg.id ? msg.id._serialized : `voice_${Date.now()}`,
                    targetChatId,
                    "",
                    1,
                    new Date(),
                    'audio',
                    `uploads/media/${fileName}`,
                    mimetype
                ]
            );
        } catch (dbErr) {
            console.error("Error guardando nota de voz enviada en DB:", dbErr.message);
        }

        // Silenciar bot para este usuario (modo advisor)
        const currentState = userStates.get(userId) || {};
        userStates.set(userId, {
            ...currentState,
            state: 'waiting_human',
            waitingCount: 0,
            claimedAt: resolveClaimedTimestamp(currentState),
            lastHumanInteraction: Date.now(),
            waiting_human_mode: 'advisor',
            agent: agentName || currentState.agent || null,
            lastMessage: "🎙️ Nota de voz",
            lastMessageTime: Date.now()
        });

        if (global.supportQueue) {
            const qIdx = global.supportQueue.indexOf(userId);
            if (qIdx !== -1) global.supportQueue.splice(qIdx, 1);
        }

        res.json({ success: true, message: 'Nota de voz enviada correctamente' });
    } catch (e) {
        console.error("[send-audio] Error sending voice note:", e);
        res.status(500).json({ success: false, message: e.message || String(e) });
    }
});

app.post('/api/admin/chat-messages/delete', express.json(), async (req, res) => {
    try {
        const { messageId, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
        if (!messageId) return res.status(400).json({ success: false, message: 'Falta el id del mensaje' });

        // Intentar eliminar para todos (revoke) en WhatsApp Web
        try {
            const msg = await client.getMessageById(messageId);
            if (msg) {
                await msg.delete(true);
            }
        } catch (waErr) {
            console.error('[Delete Message WA] No se pudo borrar el mensaje en WhatsApp:', waErr.message);
        }

        await pool.query('DELETE FROM messages WHERE message_id = ?', [messageId]);
        res.json({ success: true, message: 'Mensaje eliminado correctamente de WhatsApp y la base de datos' });
    } catch (e) {
        console.error('[Delete Message] Error:', e.message);
        res.status(500).json({ success: false, message: e.message });
    }
});

let __reactionsTableReady = false;
async function ensureMessageReactionsTable() {
    if (__reactionsTableReady) return;
    await pool.query(`
        CREATE TABLE IF NOT EXISTS message_reactions (
            message_id VARCHAR(191) NOT NULL,
            sender_id VARCHAR(128) NOT NULL,
            emoji VARCHAR(32) NOT NULL,
            is_from_me TINYINT(1) NOT NULL DEFAULT 0,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (message_id, sender_id),
            KEY idx_msg_react_id (message_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    __reactionsTableReady = true;
}

app.post('/api/admin/chat-messages/react', express.json(), async (req, res) => {
    try {
        const { messageId, emoji } = req.body || {};
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
        if (!messageId) return res.status(400).json({ success: false, message: 'Falta el id del mensaje' });

        const cleanEmoji = typeof emoji === 'string' ? emoji.trim() : '';

        // Enviar reacción en WhatsApp Web (cadena vacía quita la reacción)
        let waReacted = false;
        try {
            if (client && client.info) {
                const msg = await client.getMessageById(messageId);
                if (msg && typeof msg.react === 'function') {
                    await msg.react(cleanEmoji);
                    waReacted = true;
                }
            }
        } catch (waErr) {
            console.error('[React Message WA] Error reaccionando en WhatsApp:', waErr.message);
        }

        await ensureMessageReactionsTable();
        if (!cleanEmoji) {
            await pool.query(
                'DELETE FROM message_reactions WHERE message_id = ? AND sender_id = ?',
                [messageId, 'me']
            );
        } else {
            await pool.query(
                `INSERT INTO message_reactions (message_id, sender_id, emoji, is_from_me)
                 VALUES (?, 'me', ?, 1)
                 ON DUPLICATE KEY UPDATE emoji = VALUES(emoji), is_from_me = 1, updated_at = NOW()`,
                [messageId, cleanEmoji]
            );
        }

        res.json({ success: true, waReacted, emoji: cleanEmoji });
    } catch (e) {
        console.error('[React Message] Error:', e.message);
        res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/admin/chat-messages/edit', express.json(), async (req, res) => {
    try {
        const { messageId, newBody, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
        if (!messageId || !newBody) return res.status(400).json({ success: false, message: 'Faltan parámetros' });

        // Intentar editar en WhatsApp Web
        try {
            const msg = await client.getMessageById(messageId);
            if (msg) {
                await msg.edit(newBody);
            }
        } catch (waErr) {
            console.error('[Edit Message WA] No se pudo editar el mensaje en WhatsApp:', waErr.message);
        }

        await pool.query('UPDATE messages SET body = ? WHERE message_id = ?', [newBody, messageId]);
        res.json({ success: true, message: 'Mensaje editado correctamente en WhatsApp y la base de datos' });
    } catch (e) {
        console.error('[Edit Message] Error:', e.message);
        res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/admin/chat-messages/improve', express.json(), async (req, res) => {
    try {
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });
        const rawText = String((req.body && req.body.text) || '').trim();
        if (rawText.length < 2) return res.status(400).json({ success: false, message: 'Escribe un mensaje antes de mejorarlo.' });
        if (rawText.length > 2000) return res.status(400).json({ success: false, message: 'El mensaje es demasiado largo (máx. 2000 caracteres).' });

        const { callDeepSeek } = require('./aiService');
        const prompt = `Eres editor de mensajes de soporte y ventas de Sheerit en WhatsApp.
Reescribe el siguiente borrador en español colombiano claro, amable, directo y profesional:
- Corrige ortografía, tildes, puntuación y redacción.
- Usa frases cortas y una idea por línea si hay varios puntos.
- CONSERVA EXACTAMENTE todos los precios, números, correos, enlaces, fechas, nombres y emojis originales (no los inventes ni los cambies).
- No agregues promesas nuevas ni cambies el sentido del mensaje.
- Devuelve ÚNICAMENTE el texto final mejorado, sin comillas ni explicaciones.

Borrador:
${rawText}`;

        const improved = await callDeepSeek(prompt);
        const cleaned = String(improved || '').trim().replace(/^["«]|["»]$/g, '').trim();
        if (!cleaned) return res.status(500).json({ success: false, message: 'No se pudo generar una versión mejorada.' });
        res.json({ success: true, improved: cleaned });
    } catch (e) {
        console.error('[Improve Message] Error:', e.message);
        res.status(500).json({ success: false, message: e.message || 'Error mejorando redacción' });
    }
});


// ==========================================
// WHATSAPP SAAS CONNECTION SYSTEM (QR / OTP)
// ==========================================

let currentWhatsappStatus = 'DISCONNECTED'; // DISCONNECTED, CONNECTING, QR_READY, PAIRING_CODE_READY, CONNECTED
let latestQrCode = null;
let latestQrDataUrl = null;
const QRCodeImage = require('qrcode');
let latestQrTimestamp = 0;
let qrReadyHeartbeatCount = 0;
let latestPairingCode = null;
let activeSseClients = [];

function broadcastSseEvent(type, data) {
    activeSseClients.forEach(client => {
        try {
            client.write(`event: ${type}\n`);
            client.write(`data: ${JSON.stringify(data)}\n\n`);
        } catch (err) {
            console.error('Error enviando datos SSE:', err.message);
        }
    });
}

let _lastEventLoopTick = Date.now();
setInterval(() => {
    const now = Date.now();
    const lag = now - _lastEventLoopTick - 5000;
    _lastEventLoopTick = now;
    if (lag > 2000) {
        console.warn(`[EventLoop Watchdog] ⚠️ Bloqueo detectado en ${PROCESS_ROLE}: lag de ${lag}ms`);
    }
}, 5000).unref();

app.get('/api/whatsapp/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
        status: currentWhatsappStatus,
        qr: latestQrCode,
        qrDataUrl: latestQrCode ? latestQrDataUrl : null,
        pairingCode: latestPairingCode
    });
});

app.get('/api/whatsapp/debug', async (req, res) => {
    try {
        if (!client) return res.json({ error: 'No client' });
        let pupInfo = null;
        if (client.pupPage) {
            pupInfo = await client.pupPage.evaluate(() => {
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
            status: currentWhatsappStatus,
            hasPupPage: !!client.pupPage,
            pupInfo
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/whatsapp/screenshot', async (req, res) => {
    try {
        if (!client || !client.pupPage) return res.status(503).send('No pupPage');
        const buffer = await client.pupPage.screenshot();
        res.setHeader('Content-Type', 'image/png');
        res.send(buffer);
    } catch (err) {
        res.status(500).send(err.message);
    }
});







app.post('/api/whatsapp/sync', async (req, res) => {
    try {
        if (!client || !client.pupPage) return res.status(503).json({ success: false, error: 'No pupPage' });
        const ready = await ensureClientReady();
        res.json({ success: true, ready, status: currentWhatsappStatus, info: client.info ? client.info.wid : null });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.all('/api/whatsapp/scan-unread', async (req, res) => {
    try {
        if (!client || !client.info) {
            await ensureClientReady();
        }
        const { processPendingChats } = require('./adminService');
        const count = await processPendingChats(client, userStates, processIncomingMessage, true);
        res.json({ success: true, processedCount: count, status: currentWhatsappStatus });
    } catch (err) {
        console.error('Error al forzar escaneo de no leídos:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/whatsapp/eval', express.json(), async (req, res) => {
    try {
        if (!client || !client.pupPage) return res.status(503).json({ error: 'No pupPage' });
        const { code } = req.body;
        const result = await client.pupPage.evaluate(async (codeStr) => {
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
        status: currentWhatsappStatus,
        qr: latestQrCode,
        qrDataUrl: latestQrCode ? latestQrDataUrl : null,
        pairingCode: latestPairingCode
    };
    res.write(`event: status\n`);
    res.write(`data: ${JSON.stringify(initialState)}\n\n`);

    activeSseClients.push(res);

    req.on('close', () => {
        activeSseClients = activeSseClients.filter(c => c !== res);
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

        if (!client) {
            return res.status(503).json({ success: false, message: 'El cliente de WhatsApp no está inicializado' });
        }

        if (!client.pupPage || (currentWhatsappStatus !== 'QR_READY' && !latestQrCode)) {
            return res.status(409).json({
                success: false,
                error: 'WhatsApp Web aún está cargando la pantalla de inicio de sesión. Espera unos segundos hasta que aparezca el código QR antes de solicitar el código de vinculación.'
            });
        }

        console.log(`[Pairing Code] Solicitando código de vinculación para: ${cleanPhone}`);
        currentWhatsappStatus = 'CONNECTING';
        broadcastSseEvent('status', { status: currentWhatsappStatus });

    try {
        const { startObservabilityMonitor } = require('./services/observabilityService');
        startObservabilityMonitor(() => client);
    } catch (obsInitErr) {
        console.warn('[Observability] No se pudo iniciar monitor:', obsInitErr.message);
    }
    try {
        const { startReceiptCollectorCron } = require('./services/gmailReceiptCollectorService');
        startReceiptCollectorCron();
    } catch (rcInitErr) {
        console.warn('[ReceiptCollector] No se pudo iniciar cron:', rcInitErr.message);
    }
    try {
        const { startWeeklyCroCron } = require('./services/croWeeklyReportService');
        startWeeklyCroCron(pool, () => global.client || client);
    } catch (croInitErr) {
        console.warn('[CRO Cron] No se pudo iniciar cron:', croInitErr.message);
    }

        const code = await client.requestPairingCode(cleanPhone);
        if (code) {
            latestPairingCode = code;
            latestQrCode = null;
            currentWhatsappStatus = 'PAIRING_CODE_READY';
            broadcastSseEvent('status', { status: currentWhatsappStatus, pairingCode: code });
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
            fs.mkdirSync(SESSION_BACKUP_ROOT, { recursive: true });
            fs.writeFileSync(EXPLICIT_LOGOUT_FLAG, JSON.stringify({ at: Date.now(), reason: 'admin_reset_session' }, null, 2));
        } catch (_) {}
        if (client) {
            await Promise.race([
                client.logout().catch(() => {}),
                new Promise(resolve => setTimeout(resolve, 2500))
            ]);
            await Promise.race([
                client.destroy().catch(() => {}),
                new Promise(resolve => setTimeout(resolve, 2000))
            ]);
        }

        const authDir = path.join(__dirname, 'wwebjs_auth');
        if (fs.existsSync(authDir)) {
            const backupDir = path.join(__dirname, `wwebjs_auth_backup_${Date.now()}`);
            try {
                fs.renameSync(authDir, backupDir);
                console.log(`✅ [WhatsApp Reset] Sesión anterior respaldada en ${backupDir}`);
            } catch (mvErr) {
                console.warn('⚠️ [WhatsApp Reset] No se pudo renombrar wwebjs_auth:', mvErr.message);
                fs.rmSync(authDir, { recursive: true, force: true });
            }
        }

        currentWhatsappStatus = 'DISCONNECTED';
        latestQrCode = null;
        latestPairingCode = null;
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

// Inicialización de la base de datos para SaaS
(async () => {
    try {
        const { pool } = require('./database');
        await pool.query(`
            CREATE TABLE IF NOT EXISTS system_configs (
                cfg_key VARCHAR(50) PRIMARY KEY,
                cfg_value TEXT NOT NULL,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            )
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS rpa_recipes (
                id INT AUTO_INCREMENT PRIMARY KEY,
                name VARCHAR(100) NOT NULL,
                platform VARCHAR(50) NOT NULL,
                recipe_json JSON NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS agents (
                id INT AUTO_INCREMENT PRIMARY KEY,
                username VARCHAR(100) UNIQUE NOT NULL,
                fullname VARCHAR(255) NOT NULL,
                email VARCHAR(255) UNIQUE NULL,
                role ENUM('admin', 'agent', 'supervisor', 'trial') DEFAULT 'agent',
                status ENUM('active', 'inactive', 'busy') DEFAULT 'active',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        for (const colDef of [
            'password_hash VARCHAR(255) NULL',
            'phone VARCHAR(30) NULL',
            'reset_code VARCHAR(255) NULL',
            'reset_code_expires DATETIME NULL'
        ]) {
            try {
                await pool.query(`ALTER TABLE agents ADD COLUMN ${colDef}`);
            } catch (colErr) {
                // La columna ya existe
            }
        }
        await pool.query(`
            INSERT INTO agents (username, fullname, email, role) VALUES 
            ('estebanavila182', 'Esteban', 'estebanavila182@outlook.com', 'admin'),
            ('esclepiades', 'Esclepiades', 'esclepiades@hotmail.com', 'agent'),
            ('camilo', 'Camilo', 'camco08@hotmail.com', 'agent'),
            ('carolcubillos03', 'Carol Cubillos', 'carolcubillos03@outlook.es', 'agent')
            ON DUPLICATE KEY UPDATE 
                fullname = VALUES(fullname),
                email = VALUES(email)
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS provider_credentials (
                id INT AUTO_INCREMENT PRIMARY KEY,
                platform VARCHAR(50) NOT NULL,
                provider_name VARCHAR(100) NOT NULL,
                username VARCHAR(255) NOT NULL,
                password VARCHAR(255) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS agent_schedules (
                id INT AUTO_INCREMENT PRIMARY KEY,
                agent_id INT NOT NULL,
                day_of_week TINYINT NOT NULL,
                start_time VARCHAR(10) NOT NULL,
                end_time VARCHAR(10) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
            )
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS web_sales_pending (
                order_id VARCHAR(50) PRIMARY KEY,
                firstName VARCHAR(100) NOT NULL,
                lastName VARCHAR(100) NOT NULL,
                email VARCHAR(255) NOT NULL,
                whatsapp VARCHAR(50) NOT NULL,
                platformName VARCHAR(100) NOT NULL,
                amount INT NOT NULL,
                numbersStr TEXT NOT NULL,
                payment_link VARCHAR(255) NULL,
                is_renewal TINYINT(1) DEFAULT 0,
                target_row INT NULL,
                duration_months INT DEFAULT 1,
                createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await ensureWebSalesRenewalColumns(pool);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS web_sales_approved (
                order_id VARCHAR(50) PRIMARY KEY,
                firstName VARCHAR(100) NOT NULL,
                lastName VARCHAR(100) NOT NULL,
                email VARCHAR(255) NOT NULL,
                whatsapp VARCHAR(50) NOT NULL,
                platformName VARCHAR(100) NOT NULL,
                amount INT NOT NULL,
                numbersStr TEXT NOT NULL,
                createdAt TIMESTAMP NULL,
                approvedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS resolved_tickets_log (
                id INT AUTO_INCREMENT PRIMARY KEY,
                phone VARCHAR(50) NOT NULL,
                customerName VARCHAR(150) NOT NULL,
                agent VARCHAR(100) NOT NULL,
                resolvedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS heavy_tickets (
                id INT AUTO_INCREMENT PRIMARY KEY,
                title VARCHAR(255) NOT NULL,
                description TEXT NULL,
                status ENUM('pending', 'in_progress', 'completed', 'cancelled') DEFAULT 'pending',
                priority ENUM('low', 'medium', 'high', 'critical') DEFAULT 'medium',
                assigned_agent VARCHAR(100) NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS heavy_ticket_comments (
                id INT AUTO_INCREMENT PRIMARY KEY,
                ticket_id INT NOT NULL,
                agent_name VARCHAR(100) NOT NULL,
                comment TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (ticket_id) REFERENCES heavy_tickets(id) ON DELETE CASCADE
            )
        `);

        // Check and add phone column to provider_credentials if it doesn't exist
        try {
            const [cols] = await pool.query("SHOW COLUMNS FROM provider_credentials");
            const hasPhone = cols.some(c => c.Field === 'phone');
            if (!hasPhone) {
                console.log("[Migration] Adding phone column to provider_credentials...");
                await pool.query("ALTER TABLE provider_credentials ADD COLUMN phone VARCHAR(50) NULL");
            }
        } catch (err) {
            console.error("[Migration] Error checking/altering provider_credentials table:", err.message);
        }

        // Check and add break columns to agent_schedules if they don't exist
        try {
            const [cols] = await pool.query("SHOW COLUMNS FROM agent_schedules");
            const hasBreakType = cols.some(c => c.Field === 'break_type');
            if (!hasBreakType) {
                console.log("[Migration] Adding break_type and break_start to agent_schedules...");
                await pool.query("ALTER TABLE agent_schedules ADD COLUMN break_type ENUM('none', 'break_30', 'lunch_60', 'lunch_120') DEFAULT 'none'");
                await pool.query("ALTER TABLE agent_schedules ADD COLUMN break_start VARCHAR(10) NULL");
            }
        } catch (err) {
            console.error("[Migration] Error checking/altering agent_schedules table for break columns:", err.message);
        }

        // Check and add week_start column and constraints to agent_schedules if it doesn't exist
        try {
            const [cols] = await pool.query("SHOW COLUMNS FROM agent_schedules");
            const hasWeekStart = cols.some(c => c.Field === 'week_start');
            if (!hasWeekStart) {
                console.log("[Migration] Adding week_start column to agent_schedules...");
                await pool.query("ALTER TABLE agent_schedules ADD COLUMN week_start VARCHAR(20) NOT NULL DEFAULT 'default'");

                // Drop unique key unique_agent_day_slot if exists
                try {
                    await pool.query("ALTER TABLE agent_schedules DROP INDEX unique_agent_day_slot");
                } catch (e) {
                    console.log("[Migration] Old index unique_agent_day_slot not found or couldn't drop:", e.message);
                }

                // Add unique key unique_agent_week_day_slot
                await pool.query("ALTER TABLE agent_schedules ADD UNIQUE KEY unique_agent_week_day_slot (agent_id, week_start, day_of_week, start_time, end_time)");
            }
        } catch (err) {
            console.error("[Migration] Error checking/altering agent_schedules table for week_start:", err.message);
        }

        // Check and add exclude_from_payroll & password_hash columns to agents if they don't exist
        try {
            const [cols] = await pool.query("SHOW COLUMNS FROM agents");
            const hasExcludePayroll = cols.some(c => c.Field === 'exclude_from_payroll');
            if (!hasExcludePayroll) {
                console.log("[Migration] Adding exclude_from_payroll column to agents...");
                await pool.query("ALTER TABLE agents ADD COLUMN exclude_from_payroll TINYINT(1) NOT NULL DEFAULT 0");
            }
            const hasPasswordHash = cols.some(c => c.Field === 'password_hash');
            if (!hasPasswordHash) {
                console.log("[Migration] Adding password_hash column to agents...");
                await pool.query("ALTER TABLE agents ADD COLUMN password_hash VARCHAR(255) NULL");
            }
        } catch (err) {
            console.error("[Migration] Error adding columns to agents:", err.message);
        }

        // Create agent_bonuses and monthly_payroll tables
        try {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS agent_bonuses (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    agent_id INT NOT NULL,
                    bonus_month VARCHAR(7) NOT NULL,
                    amount DECIMAL(10,2) NOT NULL,
                    reason VARCHAR(255) NOT NULL,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
                )
            `);
            await pool.query(`
                CREATE TABLE IF NOT EXISTS agent_contract_history (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    agent_id INT NOT NULL,
                    action ENUM('terminated', 'reactivated', 'role_change', 'updated') NOT NULL,
                    status VARCHAR(50) NOT NULL,
                    reason TEXT NULL,
                    performed_by VARCHAR(255) DEFAULT 'admin',
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
                )
            `);
            await pool.query(`
                CREATE TABLE IF NOT EXISTS system_activity_logs (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    agent_email VARCHAR(255) NOT NULL,
                    agent_name VARCHAR(255) NULL,
                    action_type VARCHAR(100) NOT NULL,
                    description TEXT NOT NULL,
                    metadata JSON NULL,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await pool.query(`
                CREATE TABLE IF NOT EXISTS monthly_payroll (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    agent_id INT NOT NULL,
                    payroll_month VARCHAR(7) NOT NULL,
                    start_date DATE NULL,
                    end_date DATE NULL,
                    total_hours DECIMAL(10,2) NOT NULL,
                    trial_hours DECIMAL(10,2) DEFAULT 0,
                    normal_hours DECIMAL(10,2) DEFAULT 0,
                    hourly_rate DECIMAL(10,2) NOT NULL,
                    total_bonuses DECIMAL(10,2) NOT NULL,
                    total_payment DECIMAL(10,2) NOT NULL,
                    period_label VARCHAR(100) NULL,
                    status VARCHAR(20) NOT NULL DEFAULT 'draft',
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                    FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
                )
            `);
            const [mpCols] = await pool.query("SHOW COLUMNS FROM monthly_payroll");
            const hasStartDate = mpCols.some(c => c.Field === 'start_date');
            if (!hasStartDate) {
                console.log("[Migration] Adding start_date, end_date, trial_hours, normal_hours, period_label to monthly_payroll...");
                await pool.query("ALTER TABLE monthly_payroll ADD COLUMN start_date DATE NULL");
                await pool.query("ALTER TABLE monthly_payroll ADD COLUMN end_date DATE NULL");
                await pool.query("ALTER TABLE monthly_payroll ADD COLUMN trial_hours DECIMAL(10,2) DEFAULT 0");
                await pool.query("ALTER TABLE monthly_payroll ADD COLUMN normal_hours DECIMAL(10,2) DEFAULT 0");
                await pool.query("ALTER TABLE monthly_payroll ADD COLUMN period_label VARCHAR(100) NULL");
                try {
                    await pool.query("ALTER TABLE monthly_payroll DROP INDEX unique_agent_month");
                } catch (e) {}
            }
        } catch (err) {
            console.error("[Migration] Error creating/altering payroll and bonuses tables:", err.message);
        }

        // Check and add max_weekly_hours column to agents table if it doesn't exist
        try {
            const [cols] = await pool.query("SHOW COLUMNS FROM agents");
            const hasMaxHours = cols.some(c => c.Field === 'max_weekly_hours');
            if (!hasMaxHours) {
                console.log("[Migration] Adding max_weekly_hours column to agents...");
                await pool.query("ALTER TABLE agents ADD COLUMN max_weekly_hours DECIMAL(5,2) NOT NULL DEFAULT 40.00");
                await pool.query("UPDATE agents SET max_weekly_hours = 18.00 WHERE username LIKE '%camilo%' OR email LIKE '%camilo%'");
            }
        } catch (err) {
            console.error("[Migration] Error checking/altering agents table for max_weekly_hours:", err.message);
        }


        // --- MIGRACIÓN ÚNICA DE JSON A SQL ---
        const pendingFile = path.join(__dirname, 'pending_sales.json');
        if (fs.existsSync(pendingFile)) {
            try {
                const data = fs.readFileSync(pendingFile, 'utf8');
                const salesMap = new Map(Object.entries(JSON.parse(data || '{}')));
                for (const [orderId, customerData] of salesMap.entries()) {
                    await pool.query(
                        'INSERT INTO web_sales_pending (order_id, firstName, lastName, email, whatsapp, platformName, amount, numbersStr) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE order_id=order_id',
                        [
                            orderId,
                            customerData.firstName || '',
                            customerData.lastName || '',
                            customerData.email || '',
                            customerData.whatsapp || '',
                            customerData.platformName || '',
                            customerData.amount || 0,
                            customerData.numbersStr || ''
                        ]
                    );
                }
                fs.renameSync(pendingFile, pendingFile + '.bak');
                console.log("✅ Migración de pending_sales.json a MySQL completada con éxito.");
            } catch (e) {
                console.error("Error migrating pending_sales.json:", e.message);
            }
        }

        const approvedFile = path.join(__dirname, 'approved_sales.json');
        if (fs.existsSync(approvedFile)) {
            try {
                const list = JSON.parse(fs.readFileSync(approvedFile, 'utf8') || '[]');
                for (const sale of list) {
                    await pool.query(
                        'INSERT INTO web_sales_approved (order_id, firstName, lastName, email, whatsapp, platformName, amount, numbersStr, createdAt, approvedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE order_id=order_id',
                        [
                            sale.orderId,
                            sale.firstName || '',
                            sale.lastName || '',
                            sale.email || '',
                            sale.whatsapp || '',
                            sale.platformName || '',
                            sale.amount || 0,
                            sale.numbersStr || '',
                            sale.createdAt ? new Date(sale.createdAt) : null,
                            sale.approvedAt ? new Date(sale.approvedAt) : new Date()
                        ]
                    );
                }
                fs.renameSync(approvedFile, approvedFile + '.bak');
                console.log("✅ Migración de approved_sales.json a MySQL completada con éxito.");
            } catch (e) {
                console.error("Error migrating approved_sales.json:", e.message);
            }
        }

        console.log('✅ Base de datos: Tablas de configuración SaaS, agentes, horarios, proveedores y transacciones web verificados.');
    } catch (err) {
        console.error('❌ Base de datos: Error al verificar/crear tablas SaaS:', err.message);
    }
})();

// Rutas de asesores, autenticación, nómina, RPA y control de bot desacopladas
registerAdminAgentsAndPayrollRoutes(app, routeContext);

// Rutas del portal de clientes (OTP, auto-sesión, 2FA web y diagnóstico WWebJS) desacopladas
registerClientPortalRoutes(app, routeContext);

// Rutas SaaS Bot Multi-Tenant (QR propio, generador IA, Ajustes de Mejora y ElevenLabs TTS)
registerSaasBotRoutes(app, routeContext);

// Rutas Claude Workspace ($60k/mes: login con BD, sesiones, streaming Anthropic y API Key cifrada)
registerClaudeWorkspaceRoutes(app);

async function ensureClientReady() {
    if (!client || !client.pupPage) return false;
    try {
        return await bootstrapWWebJsClientReady(client, {
            logPrefix: '[WhatsApp Fix]',
            onReady: () => {
                currentWhatsappStatus = 'CONNECTED';
                console.log('🎉 [WhatsApp Fix] Conexión completada. Emitiendo ready...');
                client.emit('ready');
                broadcastSseEvent('status', { status: currentWhatsappStatus });

    try {
        const { startObservabilityMonitor } = require('./services/observabilityService');
        startObservabilityMonitor(() => client);
    } catch (obsInitErr) {
        console.warn('[Observability] No se pudo iniciar monitor:', obsInitErr.message);
    }
    try {
        const { startReceiptCollectorCron } = require('./services/gmailReceiptCollectorService');
        startReceiptCollectorCron();
    } catch (rcInitErr) {
        console.warn('[ReceiptCollector] No se pudo iniciar cron:', rcInitErr.message);
    }
    try {
        const { startWeeklyCroCron } = require('./services/croWeeklyReportService');
        startWeeklyCroCron(pool, () => global.client || client);
    } catch (croInitErr) {
        console.warn('[CRO Cron] No se pudo iniciar cron:', croInitErr.message);
    }
            }
        });
    } catch (err) {
        console.error('⚠️ [WhatsApp Fix] Error en ensureClientReady:', err.message);
        return false;
    }
}

const server = http.createServer(app);
const port = Number(process.env.PORT) || (IS_WORKER_ONLY ? 3001 : 3000);
const listenHost = IS_WORKER_ONLY ? '127.0.0.1' : undefined;

server.listen(port, listenHost, () => {
    console.log(`Servidor Express [${PROCESS_ROLE}] corriendo en ${listenHost || '0.0.0.0'}:${port}`);
    if (IS_API_ONLY) {
        console.log('⚡ [sheerit-api] Modo API desacoplado listo: sirviendo peticiones web sin Chromium/Puppeteer.');
        return;
    }
    if (PROCESS_ROLE === 'all') {
        setTimeout(() => {
            require('./services/saasBotManager').autoRestoreSavedSessions().catch(() => {});
        }, 8000);
    } else {
        console.log('ℹ️ [whatbot] Sesiones Bots SaaS (/mi-bot) delegadas al proceso dedicado sheerit-saas-worker (127.0.0.1:3002).');
    }

    // Heartbeat cada 2 minutos (con detector anti-zombie de estados atascados OPENING / DISCONNECTED)
    let nonConnectedHeartbeatCount = 0;
    let criticalErrorCount = 0;
    const botProcessStartTime = Date.now();

    setInterval(async () => {
        try {
            if (!client) return;

            // Si el navegador ya no está conectado, no hay recuperación posible dentro del proceso: reiniciar de inmediato (incluso en calentamiento)
            if (client.pupBrowser && typeof client.pupBrowser.isConnected === 'function' && !client.pupBrowser.isConnected()) {
                await safeAntiZombieExit('Heartbeat detectó Chromium desconectado (browserConnected=false).');
                return;
            }

            const isWarmingUp = (Date.now() - botProcessStartTime) < (10 * 60 * 1000);

            let state = null;
            try {
                state = await Promise.race([
                    client.getState(),
                    new Promise((_, reject) => setTimeout(() => reject(new Error("getState Timeout (15s)")), 15000))
                ]);
            } catch (e) {
                if (isWarmingUp) {
                    console.log(`⏳ Heartbeat: Esperando conexión inicial de WhatsApp Web (${Math.round((Date.now() - botProcessStartTime)/1000)}s)... Detalle:`, e.message);
                    return;
                }
                console.error('⚠️ Heartbeat: client.getState() falló o dio timeout:', e.message);
                throw e;
            }

            console.log(`💓 Heartbeat: Proceso vivo. Estado en WWebJS: ${state} | Estado interno: ${currentWhatsappStatus}`);

            // Si aún no está en CONNECTED, verificar si WhatsApp está descargando mensajes legítimamente
            if (state !== 'CONNECTED') {
                let isSyncing = false;
                if (currentWhatsappStatus === 'AUTHENTICATED' || currentWhatsappStatus === 'SYNCING') {
                    isSyncing = true;
                }
                try {
                    if (!isSyncing && client.pupPage) {
                        isSyncing = await client.pupPage.evaluate(() => {
                            const body = document.body ? document.body.innerText.toLowerCase() : '';
                            return body.includes('descargando') || 
                                   body.includes('sincronizando') || 
                                   body.includes('cargando') || 
                                   body.includes('loading') || 
                                   body.includes('chats') || 
                                   body.includes('no cierres esta ventana') ||
                                   !!document.querySelector('progress') || 
                                   !!document.querySelector('[role="progressbar"]');
                        }).catch(() => false);
                    }
                } catch (e) { isSyncing = false; }

                if (isSyncing) {
                    console.log('⏳ [SYNC ACTIVO] WhatsApp Web está descargando mensajes/historial legítimamente. Manteniendo proceso vivo...');
                    nonConnectedHeartbeatCount = 0;
                    criticalErrorCount = 0;
                    return;
                }

                if (isWarmingUp) {
                    console.log(`⏳ Heartbeat: Calentamiento en progreso (${Math.round((Date.now() - botProcessStartTime)/1000)}s). Estado: ${state || 'null'}`);
                    return;
                }

                if (currentWhatsappStatus === 'QR_READY' || currentWhatsappStatus === 'PAIRING_CODE_READY') {
                    qrReadyHeartbeatCount++;
                    console.log(`⏳ [ESPERANDO VINCULACIÓN] Cliente esperando escaneo de QR o código en el panel (${qrReadyHeartbeatCount * 2} min). Manteniendo proceso vivo...`);
                    nonConnectedHeartbeatCount = 0;

                    // Si lleva más de 30 minutos en espera sin vincular, forzar reinicio limpio para regenerar una sesión fresca
                    if (qrReadyHeartbeatCount >= 15) {
                        await safeAntiZombieExit('El proceso lleva más de 30 minutos en espera de vinculación. Regenerando sesión fresca...');
                    }
                    return;
                } else {
                    qrReadyHeartbeatCount = 0;
                }

                nonConnectedHeartbeatCount++;
                console.warn(`⚠️ Heartbeat: Cliente en estado NO-CONECTADO ('${state}'). Intento sin conexión #${nonConnectedHeartbeatCount}`);

                // Si lleva 4 heartbeats seguidos (8 minutos) sin estar en CONNECTED tras el calentamiento y sin estar descargando, forzar reinicio
                if (nonConnectedHeartbeatCount >= 4) {
                    await safeAntiZombieExit(`El cliente WhatsApp lleva ${nonConnectedHeartbeatCount * 2} minutos sin estar en estado CONNECTED ni sincronizando (estado actual: '${state}').`);
                }
                return;
            }

            nonConnectedHeartbeatCount = 0;
            if (state === 'CONNECTED' && currentWhatsappStatus !== 'CONNECTED') {
                currentWhatsappStatus = 'CONNECTED';
                broadcastSseEvent('status', { status: currentWhatsappStatus });

    try {
        const { startObservabilityMonitor } = require('./services/observabilityService');
        startObservabilityMonitor(() => client);
    } catch (obsInitErr) {
        console.warn('[Observability] No se pudo iniciar monitor:', obsInitErr.message);
    }
    try {
        const { startReceiptCollectorCron } = require('./services/gmailReceiptCollectorService');
        startReceiptCollectorCron();
    } catch (rcInitErr) {
        console.warn('[ReceiptCollector] No se pudo iniciar cron:', rcInitErr.message);
    }
    try {
        const { startWeeklyCroCron } = require('./services/croWeeklyReportService');
        startWeeklyCroCron(pool, () => global.client || client);
    } catch (croInitErr) {
        console.warn('[CRO Cron] No se pudo iniciar cron:', croInitErr.message);
    }
            }

            // Asegurar que WhatsApp Web tenga modales cerrados, LoadUtils inyectado y listeners activos
            await ensureClientReady();

            // Verificación de salud profunda: ¿Sigue respondiendo el navegador?
            if (client.info && client.info.wid) {
                const info = await Promise.race([
                    client.getContactById(client.info.wid._serialized),
                    new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout (20s)")), 20000))
                ]);
                if (!info) throw new Error("Browser unresponsive (Deep check failed)");
            }
            criticalErrorCount = 0;
        } catch (err) {
            console.error('⚠️ Heartbeat: Error de salud detectado:', err.message);
            const isWarmingUp = (Date.now() - botProcessStartTime) < (10 * 60 * 1000);
            if (!isWarmingUp && (isCriticalBrowserError(err) || err.message.toLowerCase().includes("detached") || err.message.toLowerCase().includes("unresponsive") || err.message.toLowerCase().includes("protocol error") || err.message.toLowerCase().includes("timeout"))) {
                criticalErrorCount++;
                console.warn(`⚠️ [ANTI-ZOMBIE] Fallo crítico detectado en heartbeat (${criticalErrorCount}/3): ${err.message}`);
                if (criticalErrorCount >= 3) {
                    await safeAntiZombieExit('Detectado estado crítico persistente de Puppeteer (3 fallos seguidos).');
                }
            } else {
                criticalErrorCount = 0;
            }
        }
    }, 2 * 60 * 1000);
}).on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        console.error(`🔥 ERROR: El puerto ${port} ya está en uso.`);
        console.error(`Intenta matar el proceso ejecutando: lsof -i :${port} y luego kill -9 <PID>`);
        process.exit(1);
    } else {
        console.error('Error al iniciar el servidor Express:', err);
    }
});

// Nota: usamos `./database.js` que expone `pool` (mysql2/promise pool)

// Configuración del cliente de WhatsApp
// Detectamos si estamos en Mac (darwin)
const isMac = process.platform === 'darwin';

const client = IS_API_ONLY
    ? createRemoteWaClientProxy()
    : new Client({
    puppeteer: {
        headless: true,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--disable-gpu',
            '--disable-extensions',
            '--disable-blink-features=AutomationControlled', // Oculta navigator.webdriver
            '--disable-features=IsolateOrigins,site-per-process,AudioServiceOutOfProcess',
            '--disable-site-isolation-trials',
            '--disable-software-rasterizer',
            '--js-flags=--max-old-space-size=512'
        ],
        timeout: 60000,
        protocolTimeout: 45000,
    },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', // User-Agent real
    authStrategy: new LocalAuth({ dataPath: path.join(__dirname, 'wwebjs_auth') }),
    webVersionCache: {
        type: 'none'
    },
    markOnlineAvailable: false,
    takeoverOnConflict: true,
    takeoverTimeoutMs: 15000
});
global.client = client;

// Manejo de cierres limpios
let isAntiZombieExiting = false;
async function safeAntiZombieExit(reason) {
    if (isAntiZombieExiting) return;
    isAntiZombieExiting = true;
    console.error(`🔥 [ANTI-ZOMBIE] ${reason} Cerrando Chromium de forma segura antes de reiniciar para no corromper IndexedDB...`);
    try {
        if (client && typeof client.destroy === 'function') {
            await Promise.race([
                client.destroy().catch(() => {}),
                new Promise(resolve => setTimeout(resolve, 8000))
            ]);
            await new Promise(resolve => setTimeout(resolve, 1500));
        }
    } catch (e) {
        console.warn('[ANTI-ZOMBIE] Advertencia cerrando cliente:', e.message);
    }
    process.exit(1);
}

let lastExternalQrAlertAt = 0;
async function notifyExternalSessionAlert(reason) {
    const now = Date.now();
    if (now - lastExternalQrAlertAt < 30 * 60 * 1000) return;
    lastExternalQrAlertAt = now;

    const text = `🚨 [Whatbot Sheerit] Sesión de WhatsApp desconectada (${reason}). Escanea el código QR en el panel web para reconectar.`;
    try {
        if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
            await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text })
            });
            console.log('📨 [Session Alert] Alerta de sesión caída enviada por Telegram.');
        }
        if (process.env.ALERT_WEBHOOK_URL) {
            await fetch(process.env.ALERT_WEBHOOK_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ event: 'whatsapp_session_lost', reason, text, timestamp: new Date().toISOString() })
            });
            console.log('📨 [Session Alert] Alerta de sesión caída enviada al webhook externo.');
        }
    } catch (err) {
        console.error('[Session Alert] Error enviando notificación externa:', err.message);
    }
}

let isShuttingDown = false;
async function shutdown() {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log('Cerrando bot de forma limpia...');
    try {
        // Dar tiempo a Chromium para cerrar y vaciar el perfil (IndexedDB) antes de salir.
        // Requiere kill_timeout >= 15000 en PM2 (ver ecosystem.config.js); con el valor por defecto (1.6s) PM2 lo mata con SIGKILL a mitad de escritura.
        if (client) {
            await Promise.race([
                client.destroy().catch(() => {}),
                new Promise(resolve => setTimeout(resolve, 12000))
            ]);
            await new Promise(resolve => setTimeout(resolve, 1500));
        }
        if (server) server.close();
    } catch (e) {
        console.warn('[Shutdown] Advertencia cerrando cliente:', e.message);
    }
    process.exit(0);
}

// Vigilante de Chromium: si el navegador muere o se desconecta, reiniciar de inmediato en vez de quedar zombie con "detached Frame"
function attachBrowserWatchdog() {
    const browser = client && client.pupBrowser;
    if (!browser || browser.__whatbotWatchdog) return;
    browser.__whatbotWatchdog = true;

    try {
        const proc = typeof browser.process === 'function' ? browser.process() : null;
        if (proc) {
            proc.once('exit', (code, signal) => {
                console.error(`🔥 [Chromium Watchdog] El proceso de Chromium (pid ${proc.pid}) terminó. code=${code} signal=${signal}`);
            });
        }
    } catch (e) { }

    browser.once('disconnected', () => {
        if (isShuttingDown || isAntiZombieExiting) return;
        currentWhatsappStatus = 'DISCONNECTED';
        safeAntiZombieExit('Chromium se desconectó inesperadamente (navegador cerrado o caído). Reiniciando de inmediato para evitar el estado zombie con "detached Frame".');
    });
    console.log('🛡️ [Chromium Watchdog] Vigilancia de desconexión del navegador activada.');
}

// Matar procesos Chromium huérfanos que sigan usando el perfil de sesión (p. ej. tras un SIGKILL de PM2) antes de borrar los Singleton locks
function killOrphanChromiumForProfile() {
    if (process.platform !== 'linux') return 0;
    try {
        const { execSync } = require('child_process');
        const authDir = path.join(__dirname, 'wwebjs_auth');
        // El patrón usa [x] para que la propia línea de comando del shell no coincida consigo misma
        const pattern = `user-data-dir=[${authDir[0]}]${authDir.slice(1)}`;
        const out = execSync(`pgrep -f '${pattern}' || true`, { encoding: 'utf8' }).trim();
        const pids = out.split('\n').map(s => parseInt(s, 10)).filter(p => p && p !== process.pid);
        pids.forEach(pid => { try { process.kill(pid, 'SIGKILL'); } catch (_) { } });
        if (pids.length > 0) {
            console.log(`🧹 [Startup Clean] ${pids.length} proceso(s) Chromium huérfano(s) del perfil de sesión terminados: ${pids.join(', ')}`);
        }
        return pids.length;
    } catch (e) {
        console.warn('[Startup Clean] No se pudo verificar Chromium huérfano:', e.message);
        return 0;
    }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Respaldo rodante y auto-restauración de sesión de WhatsApp Web ante caídas/corrupción de IndexedDB
const SESSION_LIVE_DIR = path.join(__dirname, 'wwebjs_auth', 'session');
const SESSION_BACKUP_ROOT = path.join(__dirname, 'wwebjs_auth_backup');
const SESSION_BACKUP_DIR = path.join(SESSION_BACKUP_ROOT, 'session');
const SESSION_BACKUP_META = path.join(SESSION_BACKUP_ROOT, 'backup_meta.json');
const SESSION_RESTORE_GUARD = path.join(SESSION_BACKUP_ROOT, 'last_restore_attempt.json');
const EXPLICIT_LOGOUT_FLAG = path.join(SESSION_BACKUP_ROOT, 'explicit_logout.json');
let sessionBackupIntervalStarted = false;
let isAutoRestoringSession = false;

function getSessionBackupMeta() {
    try {
        if (!fs.existsSync(SESSION_BACKUP_META)) return null;
        return JSON.parse(fs.readFileSync(SESSION_BACKUP_META, 'utf8'));
    } catch (_) {
        return null;
    }
}

function shouldCopySessionEntry(src) {
    const base = path.basename(src);
    if (
        base === 'SingletonLock' ||
        base === 'SingletonSocket' ||
        base === 'SingletonCookie' ||
        base === 'Cache' ||
        base === 'Code Cache' ||
        base === 'GPUCache' ||
        base === 'GrShaderCache' ||
        base === 'ShaderCache'
    ) {
        return false;
    }
    const normalized = src.replace(/\\/g, '/');
    if (normalized.endsWith('/Service Worker/CacheStorage') || normalized.includes('/Service Worker/CacheStorage/')) {
        return false;
    }
    return true;
}

function backupHealthyWhatsappSession() {
    if (currentWhatsappStatus !== 'CONNECTED' || isShuttingDown || isAntiZombieExiting) return false;
    if (!fs.existsSync(SESSION_LIVE_DIR)) return false;

    const tempDir = path.join(SESSION_BACKUP_ROOT, 'session_tmp');
    try {
        fs.mkdirSync(SESSION_BACKUP_ROOT, { recursive: true });
        if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });

        fs.cpSync(SESSION_LIVE_DIR, tempDir, {
            recursive: true,
            force: true,
            filter: shouldCopySessionEntry
        });

        if (fs.existsSync(SESSION_BACKUP_DIR)) fs.rmSync(SESSION_BACKUP_DIR, { recursive: true, force: true });
        fs.renameSync(tempDir, SESSION_BACKUP_DIR);

        const meta = {
            savedAt: new Date().toISOString(),
            wid: (client && client.info && client.info.wid && client.info.wid._serialized) || null
        };
        fs.writeFileSync(SESSION_BACKUP_META, JSON.stringify(meta, null, 2));
        if (fs.existsSync(EXPLICIT_LOGOUT_FLAG)) {
            try { fs.unlinkSync(EXPLICIT_LOGOUT_FLAG); } catch (_) {}
        }
        console.log(`💾 [Session Backup] Respaldo saludable de sesión WhatsApp guardado (${meta.savedAt}).`);
        return true;
    } catch (err) {
        console.warn('[Session Backup] No se pudo respaldar la sesión:', err.message);
        try {
            if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
        } catch (_) {}
        return false;
    }
}

async function tryAutoRestoreSessionOnUnexpectedQr() {
    if (isAutoRestoringSession || isShuttingDown || isAntiZombieExiting) return false;
    isAutoRestoringSession = true;

    try {
        if (!fs.existsSync(SESSION_BACKUP_DIR)) return false;
        const meta = getSessionBackupMeta();
        if (!meta || !meta.savedAt) return false;

        const savedMs = new Date(meta.savedAt).getTime();
        if (!savedMs || isNaN(savedMs) || (Date.now() - savedMs) > 7 * 24 * 60 * 60 * 1000) {
            return false;
        }

        if (fs.existsSync(EXPLICIT_LOGOUT_FLAG)) {
            try {
                const logoutInfo = JSON.parse(fs.readFileSync(EXPLICIT_LOGOUT_FLAG, 'utf8'));
                if (logoutInfo && logoutInfo.at && (Date.now() - logoutInfo.at) < 15 * 60 * 1000) {
                    console.log('ℹ️ [Session Restore] Omitiendo auto-restauración porque hubo cierre de sesión explícito (LOGOUT) reciente.');
                    return false;
                }
            } catch (_) {}
        }

        if (fs.existsSync(SESSION_RESTORE_GUARD)) {
            try {
                const guard = JSON.parse(fs.readFileSync(SESSION_RESTORE_GUARD, 'utf8'));
                if (guard && guard.backupSavedAt && guard.backupSavedAt === meta.savedAt) {
                    console.log(`ℹ️ [Session Restore] Este respaldo (${meta.savedAt}) ya se intentó restaurar sin éxito. Manteniendo QR_READY.`);
                    return false;
                }
                if (guard && guard.attemptedAt && (Date.now() - guard.attemptedAt) < 15 * 60 * 1000) {
                    console.log('ℹ️ [Session Restore] Ya se intentó restaurar la sesión en los últimos 15 min. Manteniendo QR_READY.');
                    return false;
                }
            } catch (_) {}
        }

        console.warn(`🛟 [Session Restore] QR inesperado detectado con respaldo saludable de ${meta.savedAt}. Restaurando sesión antes de pedir escaneo...`);
        fs.mkdirSync(SESSION_BACKUP_ROOT, { recursive: true });
        fs.writeFileSync(SESSION_RESTORE_GUARD, JSON.stringify({ attemptedAt: Date.now(), backupSavedAt: meta.savedAt }, null, 2));

        isAntiZombieExiting = true;
        try {
            if (client && typeof client.destroy === 'function') {
                await Promise.race([
                    client.destroy().catch(() => {}),
                    new Promise(resolve => setTimeout(resolve, 8000))
                ]);
                await new Promise(resolve => setTimeout(resolve, 1500));
            }
        } catch (_) {}

        if (fs.existsSync(SESSION_LIVE_DIR)) fs.rmSync(SESSION_LIVE_DIR, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(SESSION_LIVE_DIR), { recursive: true });
        fs.cpSync(SESSION_BACKUP_DIR, SESSION_LIVE_DIR, {
            recursive: true,
            force: true,
            filter: shouldCopySessionEntry
        });

        console.log('🔄 [Session Restore] Sesión restaurada desde respaldo saludable. Reiniciando proceso para reconectar...');
        process.exit(1);
        return true;
    } catch (err) {
        console.warn('[Session Restore] Error intentando auto-restaurar sesión:', err.message);
        isAntiZombieExiting = false;
        return false;
    }
}

// Generar y publicar QR normalizado (sin prefijo wa.me) + imagen DataURL local instantánea
async function publishFreshQr(rawQr, { printTerminal = false, source = 'wwebjs' } = {}) {
    const cleanQr = String(rawQr || '').replace(/^https?:\/\/wa\.me\/settings\/linked_devices#/i, '').trim();
    if (!cleanQr || cleanQr === latestQrCode) return false;
    latestQrTimestamp = Date.now();
    latestQrCode = cleanQr;
    latestPairingCode = null;
    currentWhatsappStatus = 'QR_READY';
    if (printTerminal) {
        qrcode.generate(cleanQr, { small: true });
    }
    try {
        latestQrDataUrl = await QRCodeImage.toDataURL(cleanQr, {
            width: 320,
            margin: 2,
            errorCorrectionLevel: 'M'
        });
    } catch (qrErr) {
        console.warn(`[QR Image] Error generando DataURL (${source}):`, qrErr.message);
        latestQrDataUrl = null;
    }
    broadcastSseEvent('status', {
        status: currentWhatsappStatus,
        qr: cleanQr,
        qrDataUrl: latestQrDataUrl
    });
    return true;
}

// Generar QR para conexión
client.on('qr', (qr) => {
    publishFreshQr(qr, { printTerminal: true, source: 'wwebjs' }).then((published) => {
        if (published) {
            notifyExternalSessionAlert('QR_READY - Se requiere escanear QR').catch(() => {});
            tryAutoRestoreSessionOnUnexpectedQr().catch(() => {});
        }
    }).catch(() => {});
});

// Auto-recargador de código QR si expira en WhatsApp Web (WhatsApp Web detiene la rotación y muestra botón de recargar tras ~120s)
setInterval(async () => {
    try {
        if (!client || !client.pupPage) return;

        if (currentWhatsappStatus === 'DISCONNECTED' || currentWhatsappStatus === 'QR_READY') {
            const domQr = await client.pupPage.evaluate(() => {
                if (document.querySelector('#pane-side')) return null;
                const el = document.querySelector('div[data-ref]');
                return el ? el.getAttribute('data-ref') : null;
            }).catch(() => null);

            const cleanDomQr = domQr ? domQr.replace(/^https?:\/\/wa\.me\/settings\/linked_devices#/i, '').trim() : null;
            if (cleanDomQr && cleanDomQr.length > 20 && cleanDomQr !== latestQrCode) {
                console.log('📲 [QR DOM Sync] QR detectado directamente en WhatsApp Web. Publicando al panel...');
                await publishFreshQr(cleanDomQr, { printTerminal: false, source: 'dom-sync' });
            }
        }

        // Si el estado ya no es QR_READY (ej: AUTHENTICATED, SYNCING, CONNECTED), no tocar absolutamente nada
        if (currentWhatsappStatus !== 'QR_READY') return;

        const ageSeconds = Math.floor((Date.now() - latestQrTimestamp) / 1000);
        // Esperar al menos 90 segundos antes de buscar botón de recarga caducado
        if (ageSeconds >= 90) {
            const refreshed = await client.pupPage.evaluate(() => {
                // Si AuthStore indica que ya está emparejando, conectando o en sesión, ABORTAR
                if (window.AuthStore && window.AuthStore.AppState) {
                    const st = window.AuthStore.AppState.state;
                    if (st === 'PAIRING' || st === 'CONNECTED' || st === 'RESUMING' || st === 'LOGGED_IN') {
                        return false;
                    }
                }

                // Si el contenedor del QR ya no está, significa que se escaneó y está cargando la interfaz
                const qrContainer = document.querySelector('div[data-ref]');
                if (!qrContainer) {
                    return false;
                }

                // Buscar ÚNICAMENTE el botón explícito de recarga cuando WhatsApp oscurece el QR por inactividad
                const refreshBtn = qrContainer.querySelector('button, [role="button"]') ||
                                   document.querySelector('span[data-icon="refresh"]')?.closest('button, [role="button"]') ||
                                   Array.from(document.querySelectorAll('button, div[role="button"]')).find(b => {
                                       const t = (b.innerText || '').toLowerCase();
                                       return t.includes('recargar') || t.includes('reload') || t.includes('volver a cargar') || t.includes('click to reload');
                                   });
                if (refreshBtn) {
                    refreshBtn.click();
                    return true;
                }

                if (window.AuthStore && window.AuthStore.AppState && window.AuthStore.AppState.state === 'UNPAIRED_IDLE') {
                    if (window.Store && window.Store.Cmd && typeof window.Store.Cmd.refreshQR === 'function') {
                        window.Store.Cmd.refreshQR();
                        return true;
                    }
                }
                return false;
            }).catch(() => false);

            if (refreshed) {
                console.log('🔄 [QR AUTO-REFRESH] Código QR caducado detectado en WhatsApp Web. Haciendo clic automático para recargar...');
                latestQrTimestamp = Date.now();
            }
        }
    } catch (_) {}
}, 30000);

// Código de vinculación (Pairing code)
client.on('code', (code) => {
    console.log('[Pairing Code] Código recibido del cliente:', code);
    latestPairingCode = code;
    latestQrCode = null;
    currentWhatsappStatus = 'PAIRING_CODE_READY';
    broadcastSseEvent('status', { status: currentWhatsappStatus, pairingCode: code });
});

client.on('ready', () => {
    client._readyEmitted = true;
    console.log('✅ Conexión establecida correctamente. ¡Bot listo!');
    currentWhatsappStatus = 'CONNECTED';
    latestQrCode = null;
    latestPairingCode = null;
    latestQrTimestamp = 0;
    qrReadyHeartbeatCount = 0;
    broadcastSseEvent('status', { status: currentWhatsappStatus });

    try {
        const { startObservabilityMonitor } = require('./services/observabilityService');
        startObservabilityMonitor(() => client);
    } catch (obsInitErr) {
        console.warn('[Observability] No se pudo iniciar monitor:', obsInitErr.message);
    }
    try {
        const { startReceiptCollectorCron } = require('./services/gmailReceiptCollectorService');
        startReceiptCollectorCron();
    } catch (rcInitErr) {
        console.warn('[ReceiptCollector] No se pudo iniciar cron:', rcInitErr.message);
    }
    try {
        const { startWeeklyCroCron } = require('./services/croWeeklyReportService');
        startWeeklyCroCron(pool, () => global.client || client);
    } catch (croInitErr) {
        console.warn('[CRO Cron] No se pudo iniciar cron:', croInitErr.message);
    }

    const syncLiveConnectedNumber = (tag) => {
        try {
            const wid = client && client.info && client.info.wid;
            if (!wid || !wid.user || wid.server === 'lid') return false;
            const { syncConnectedWhatsAppNumber } = require('./supportScheduleService');
            const syncRes = syncConnectedWhatsAppNumber(wid.user, tag);
            if (syncRes && syncRes.number) {
                broadcastSseEvent('status', { status: currentWhatsappStatus, phone: syncRes.number });
                return true;
            }
        } catch (syncErr) {
            console.warn('⚠️ [WhatsApp Global] Error sincronizando número conectado:', syncErr.message);
        }
        return false;
    };

    if (!syncLiveConnectedNumber('client.ready')) {
        setTimeout(() => syncLiveConnectedNumber('client.ready.delayed'), 3000);
    }

    const { setAlertCallback } = require('./googleAuthService');
    setAlertCallback(async (serviceName, authUrl) => {
        try {
            const adminPhone = OPERATOR_NUMBER;
            const msg = `⚠️ *ALERTA DE SISTEMA (Sheer IT)* ⚠️\n\nFalta el token de autorización para el servicio: *${serviceName}*\n\n*Paso a paso para autorizar:*\n1. Abre este enlace desde tu navegador:\n${authUrl}\n\n2. Inicia sesión con la cuenta de Google correspondiente.\n3. Otorga los permisos solicitados.\n4. Serás redirigido a una página de error o a \`localhost\`.\n5. Copia el parámetro \`code=\` de la URL de esa página.\n6. Envíame un mensaje con el formato: \`@bot autorizar ${serviceName.toLowerCase()} [tu_codigo_aqui]\``;
            await client.sendMessage(adminPhone, msg);
            console.log(`[ALERTA ENVIADA] Se notificó al admin sobre el token faltante de ${serviceName}.`);
        } catch (err) {
            console.error("Error enviando alerta de auth al admin:", err);
        }
    });

    // Iniciar Automatización Diaria (9am y 2pm)
    initDailyAutomation(client, userStates, pendingConfirmations, GROUP_ID, () => getGlobalBotSleepState(true));

    // Iniciar Motor de Recordatorios de WhatsApp
    try {
        const { initReminders } = require('./whatsappRemindersService');
        initReminders(client);
    } catch (remErr) {
        console.error('❌ Error inicializando motor de recordatorios:', remErr.message);
    }

    // Iniciar Motor de Reactivación Paulatina (Win-Back ex-clientes)
    try {
        const { initWinbackScheduler } = require('./services/winbackCampaignService');
        initWinbackScheduler(() => client, () => currentWhatsappStatus, () => getGlobalBotSleepState(true));
    } catch (wbErr) {
        console.error('❌ Error inicializando scheduler winback:', wbErr.message);
    }

    // Iniciar Motor Automático de Prospección Software IA (Labor #23, solo en turno de Carol)
    try {
        const { initSoftwareUpsellScheduler } = require('./services/softwareUpsellCampaignService');
        initSoftwareUpsellScheduler(() => client, () => currentWhatsappStatus, () => getGlobalBotSleepState(true));
    } catch (suErr) {
        console.error('❌ Error inicializando scheduler software-upsell:', suErr.message);
    }

    // Iniciar Auto-Liquidación de Nómina (3 días de gracia después de fin de mes)
    try {
        const { initAutoPayrollScheduler } = require('./services/autoPayrollService');
        initAutoPayrollScheduler(() => client, () => currentWhatsappStatus, OPERATOR_NUMBER);
        const { initMonthlyBonusReportScheduler } = require('./services/monthlyBonusEvaluatorService');
        initMonthlyBonusReportScheduler(() => client, () => currentWhatsappStatus, OPERATOR_NUMBER);
    } catch (apErr) {
        console.error('❌ Error inicializando auto-liquidación de nómina:', apErr.message);
    }

    // Respaldo rodante de sesión saludable (90s después de conectar y luego cada 6 horas)
    setTimeout(() => backupHealthyWhatsappSession(), 90000);
    if (!sessionBackupIntervalStarted) {
        sessionBackupIntervalStarted = true;
        setInterval(() => backupHealthyWhatsappSession(), 6 * 60 * 60 * 1000);
    }

    // Procesar chats que quedaron sin leer mientras el bot estuvo apagado (25s de gracia para estabilizar IndexedDB y Chromium)
    setTimeout(async () => {
        if (currentWhatsappStatus !== 'CONNECTED' || isShuttingDown || isAntiZombieExiting) return;
        console.log('⏳ Escaneando chats con mensajes no leídos desde el arranque inicial...');
        try {
            const { processPendingChats } = require('./adminService');
            const count = await processPendingChats(client, userStates, processIncomingMessage, true);
            console.log(`✅ Escaneo inicial completado. Se procesaron ${count} chats pendientes (sendSeen aplicado solo tras procesar el lote completo sin errores).`);
        } catch (err) {
            console.error('Error en escaneo inicial de chats pendientes:', err);
            const uptimeSeconds = Math.floor(Date.now() / 1000) - BOT_START_TIME;
            if (isCriticalBrowserError(err) && uptimeSeconds > 120) {
                console.error('🔥 [ANTI-ZOMBIE] Error crítico detectado en escaneo inicial. Forzando reinicio para PM2...');
                process.exit(1);
            } else if (isCriticalBrowserError(err)) {
                console.warn('⚠️ [ANTI-ZOMBIE] Ignorando error de escaneo durante el período de calentamiento inicial (primeros 2 min). El bot seguirá corriendo.');
            }
        }
    }, 25000);
});

client.on('disconnected', async (reason) => {
    console.error('❌ El cliente se desconectó. Razón:', reason);
    const wasConnected = currentWhatsappStatus === 'CONNECTED';
    if (String(reason || '').toUpperCase().includes('LOGOUT')) {
        try {
            fs.mkdirSync(SESSION_BACKUP_ROOT, { recursive: true });
            fs.writeFileSync(EXPLICIT_LOGOUT_FLAG, JSON.stringify({ at: Date.now(), reason: String(reason) }, null, 2));
        } catch (_) {}
    }
    currentWhatsappStatus = 'DISCONNECTED';
    latestQrCode = null;
    latestPairingCode = null;
    broadcastSseEvent('status', { status: currentWhatsappStatus, reason: reason });

    if (wasConnected) {
        console.log('⚠️ Cerrando Puppeteer limpiamente...');
        try { await client.destroy(); } catch (e) { console.error('Error al cerrar cliente:', e.message); }
        console.log('🔄 El bot estaba conectado previamente. Forzando reinicio inmediato para PM2...');
        process.exit(1);
    } else {
        console.log('⏳ Desconexión recibida durante fase no-conectada. Se mantendrá el proceso vivo para reintento de vinculación.');
    }
});

client.on('auth_failure', async (msg) => {
    console.error('❌ FALLO DE AUTENTICACIÓN:', msg);
    currentWhatsappStatus = 'DISCONNECTED';
    latestQrCode = null;
    latestPairingCode = null;
    broadcastSseEvent('status', { status: currentWhatsappStatus, reason: 'auth_failure', message: msg });
    // Cierre limpio antes de reiniciar
    try { await client.destroy(); } catch (e) { console.error('Error al cerrar cliente:', e.message); }
    process.exit(1);
});

// Manejo de llamadas automáticas
client.on('call', async (call) => {
    console.log(`[CALL] ✨ Llamada entrante detectada. ID: ${call.id}, De: ${call.from}`);
    try {
        try {
            await call.reject();
            console.log(`[CALL] 🚫 Llamada ${call.id} rechazada con éxito.`);
        } catch (rejectErr) {
            console.error(`[CALL] ⚠️ No se pudo rechazar la llamada activamente (error de wwebjs):`, rejectErr.message);
        }

        // Determinar el JID de destino correcto (debe incluir @c.us)
        let destJid = call.from;
        if (destJid && !destJid.includes('@')) {
            destJid = destJid.replace(/\D/g, '') + '@c.us';
        }

        // Pausa de 1.5s para permitir que Puppeteer se desature tras colgar
        await new Promise(res => setTimeout(res, 1500));

        await client.sendMessage(destJid, "🤖 *AVISO DE SOPORTE*: Hola, gracias por contactar a Sheerit. Te informamos que nuestro soporte y atención es **exclusivamente por CHAT**.\n\nPor favor, deja tu mensaje aquí y un asesor te atenderá lo antes posible. ¡Gracias por tu comprensión! 😊");
        console.log(`[CALL] ✉️ Aviso de chat enviado a ${destJid}`);
    } catch (e) {
        console.error('Error al procesar evento call:', e);
    }
});

// Implement incoming_call para compatibilidad con diferentes versiones
client.on('incoming_call', async (call) => {
    console.log(`[INCOMING_CALL] ✨ Llamada entrante detectada. ID: ${call.id}, De: ${call.from}`);
    try {
        try {
            await call.reject();
            console.log(`[INCOMING_CALL] 🚫 Llamada ${call.id} rechazada con éxito.`);
        } catch (rejectErr) {
            console.error(`[INCOMING_CALL] ⚠️ No se pudo rechazar la llamada activamente (error de wwebjs):`, rejectErr.message);
        }

        let destJid = call.from;
        if (destJid && !destJid.includes('@')) {
            destJid = destJid.replace(/\D/g, '') + '@c.us';
        }

        // Pausa de 1.5s para permitir que Puppeteer se desature tras colgar
        await new Promise(res => setTimeout(res, 1500));

        await client.sendMessage(destJid, "🤖 *AVISO DE SOPORTE*: Hola, gracias por contactar a Sheerit. Te informamos que nuestro soporte y atención es **exclusivamente por CHAT**.\n\nPor favor, deja tu mensaje aquí y un asesor te atenderá lo antes posible. ¡Gracias por tu comprensión! 😊");
        console.log(`[INCOMING_CALL] ✉️ Aviso de chat enviado a ${destJid}`);
    } catch (e) {
        console.error('Error al procesar evento incoming_call:', e);
    }
});

client.on('message_ack', (msg, ack) => {
    try {
        if (Number(ack) >= 2) {
            const { recordDeliveryAck } = require('./services/contactDeliveryGuardService');
            recordDeliveryAck(msg, ack).catch(() => {});
        }
        const waId = msg && msg.id && msg.id._serialized ? msg.id._serialized : null;
        if (waId && Number(ack) >= 3) {
            const { recordWinbackMessageAck } = require('./services/winbackCampaignService');
            recordWinbackMessageAck(waId, ack).catch(() => {});
        }
    } catch (_) {}
});

client.on('message_reaction', async (reaction) => {
    try {
        if (!reaction) return;
        const messageId = reaction.msgId && reaction.msgId._serialized
            ? reaction.msgId._serialized
            : (typeof reaction.msgId === 'string' ? reaction.msgId : null);
        if (!messageId) return;
        const isFromMe = Boolean(reaction.id && reaction.id.fromMe);
        const senderId = isFromMe ? 'me' : String(reaction.senderId || 'unknown');
        const cleanEmoji = typeof reaction.reaction === 'string' ? reaction.reaction.trim() : '';

        await ensureMessageReactionsTable();
        if (!cleanEmoji) {
            await pool.query(
                'DELETE FROM message_reactions WHERE message_id = ? AND sender_id = ?',
                [messageId, senderId]
            );
        } else {
            await pool.query(
                `INSERT INTO message_reactions (message_id, sender_id, emoji, is_from_me)
                 VALUES (?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE emoji = VALUES(emoji), is_from_me = VALUES(is_from_me), updated_at = NOW()`,
                [messageId, senderId, cleanEmoji, isFromMe ? 1 : 0]
            );
        }
    } catch (reactErr) {
        console.warn('[WA Reaction Event] Error guardando reacción:', reactErr.message);
    }
});

client.on('change_state', (state) => {
    console.log('🔄 Cambio de estado detectado:', state);
});

client.on('loading_screen', (percent, message) => {
    console.log(`⏳ [SINCRONIZANDO CHATS] ${percent}% - ${message || ''}`);
    currentWhatsappStatus = 'SYNCING';
    latestQrCode = null;
    broadcastSseEvent('status', { status: currentWhatsappStatus, percent, message });
});

let activeAuthReadyCheck = null;
client.on('authenticated', () => {
    console.log('✅ [AUTENTICADO] Sesión validada en WhatsApp Web. Descargando chats e historial...');
    currentWhatsappStatus = 'AUTHENTICATED';
    latestQrCode = null;
    latestPairingCode = null;
    // Resetear bandera para forzar re-verificación de listeners si WhatsApp Web recargó la página
    client._eventsAttached = false;
    broadcastSseEvent('status', { status: currentWhatsappStatus });

    try {
        const { startObservabilityMonitor } = require('./services/observabilityService');
        startObservabilityMonitor(() => client);
    } catch (obsInitErr) {
        console.warn('[Observability] No se pudo iniciar monitor:', obsInitErr.message);
    }
    try {
        const { startReceiptCollectorCron } = require('./services/gmailReceiptCollectorService');
        startReceiptCollectorCron();
    } catch (rcInitErr) {
        console.warn('[ReceiptCollector] No se pudo iniciar cron:', rcInitErr.message);
    }
    try {
        const { startWeeklyCroCron } = require('./services/croWeeklyReportService');
        startWeeklyCroCron(pool, () => global.client || client);
    } catch (croInitErr) {
        console.warn('[CRO Cron] No se pudo iniciar cron:', croInitErr.message);
    }
    if (activeAuthReadyCheck) {
        clearInterval(activeAuthReadyCheck);
        activeAuthReadyCheck = null;
    }
    // Iniciar verificación activa post-autenticación (incluso en re-autenticaciones en caliente)
    let checks = 0;
    activeAuthReadyCheck = setInterval(async () => {
        checks++;
        if (checks > 40) {
            clearInterval(activeAuthReadyCheck);
            activeAuthReadyCheck = null;
            return;
        }
        try {
            const ready = await ensureClientReady();
            if (ready && client._eventsAttached) {
                clearInterval(activeAuthReadyCheck);
                activeAuthReadyCheck = null;
            }
        } catch (_) {}
    }, 2000);
});

// [REMOVIDO] Handlers duplicados de auth_failure y disconnected eliminados
// para evitar conflictos con los handlers principales (líneas ~5589-5607)

// DETECTAR INTERVENCIÓN HUMANA

function isAdvisorAwaitingReplyQuestion(rawText) {
    const txt = String(rawText || '').trim();
    if (!txt || txt.length < 6) return false;
    const lower = txt.toLowerCase();
    if (txt.includes('?') || txt.includes('¿')) return true;
    return /\b(una consulta|quiz[aá]s\s+t[uú]|tienes\s+abiert[ao]|me\s+confirmas?|puedes\s+confirmar|conf[ií]rmame|me\s+avisas?|me\s+dices?|me\s+regalas?|puedes\s+revisar|ya\s+te\s+dej[oó]|ya\s+pudiste|te\s+lleg[oó]|te\s+sirvi[oó]|te\s+funcion[oó]|me\s+env[ií]as?|env[ií]ame|cu[aá]l\s+es|en\s+qu[eé]\s+dispositivo|nos\s+pide\s+mensaje\s+de\s+verificaci[oó]n|quedo\s+atento\s+a\s+tu\s+respuesta)\b/i.test(lower);
}

client.on('message_create', async (msg) => {
    // Ignorar si el mensaje es antiguo
    if (msg.timestamp < BOT_START_TIME) return;

    // Persistir mensaje en base de datos (chats directos y todos los grupos de la línea oficial de Sheerit)
    const targetChatId = msg.fromMe ? msg.to : msg.from;
    if (targetChatId && (targetChatId.includes('3118587974') || targetChatId.includes('573118587974'))) return;
    if (targetChatId && !targetChatId.includes('status@broadcast')) {
        const msgType = typeof msg.type === 'string' ? msg.type.toLowerCase() : '';
        const ignoredTypes = new Set(['e2e_notification', 'notification_template', 'ciphertext', 'protocol', 'revoked', 'reaction', 'call_log', 'gp2']);
        const hasContent = (typeof msg.body === 'string' && msg.body.trim() !== '') || !!msg.hasMedia;
        if (!ignoredTypes.has(msgType) && !msg.isStatus && hasContent) {
            saveMessage(msg).catch(err => console.error("[DB Save Error] message_create:", err.message));
        }
    }

    // Si el mensaje lo envío yo mismo (fromMe) a un grupo con comando @bot, @restart o reporte en grupo de errores
    const groupJid = (msg.to && msg.to.includes('@g.us')) ? msg.to : ((msg.from && msg.from.includes('@g.us')) ? msg.from : null);
    if (msg.fromMe) {
        const effectiveMsgText = (msg.caption || (msg._data && msg._data.caption) || msg.body || '').trim();
        const lowerBody = effectiveMsgText.toLowerCase().replace(/^[*_~`\s]+|[*_~`\s]+$/g, '');
        if (lowerBody === '@restart' || lowerBody === '!restart' || lowerBody === '@reiniciar' || lowerBody === '!reiniciar' || lowerBody.startsWith('@bot restart') || lowerBody.startsWith('@bot reiniciar')) {
            const { exec } = require('child_process');
            console.log('[RESTART fromMe] Reiniciando PM2 por comando propio...');
            const restartNotice = '🔄 *REINICIANDO SERVICIO DEL BOT...*\n\nAplicando cambios y reiniciando proceso en PM2. En unos segundos el bot estará activo nuevamente.';
            try {
                await msg.reply(restartNotice);
            } catch (e) {
                const targetDest = groupJid || msg.to || msg.from;
                if (targetDest && client && client.sendMessage) {
                    await client.sendMessage(targetDest, restartNotice).catch(() => {});
                }
            }
            setTimeout(() => {
                exec('pm2 restart sheerit-api whatbot', (err) => {
                    if (err) console.error('[RESTART fromMe] Error:', err);
                });
            }, 1000);
            return;
        }

        if (groupJid) {
            if (groupJid === GROUP_ID) {
                const { isContentTagText, handleContentTagMessage } = require('./services/contentTrackingService');
                if (isContentTagText(effectiveMsgText)) {
                    handleContentTagMessage(msg, effectiveMsgText).catch(err => console.error('[ContentTracking fromMe] Error:', err.message));
                    return;
                }
            }
            const escalateMatch = effectiveMsgText.match(/^@escalar-madre\s+#?(\d+)/i);
            if (escalateMatch) {
                const { handleEscalateCoreCommand } = require('./services/saasBotManager');
                handleEscalateCoreCommand(escalateMatch[1], client, (txt) => msg.reply(txt)).catch(err => console.error('[Escalate Core fromMe] Error:', err.message));
                return;
            }
            const hasGroupCobrosPending = pendingConfirmations.has(groupJid) && (Date.now() - (pendingConfirmations.get(groupJid)?.timestamp || 0) < 2 * 60 * 60 * 1000);
            const isDirectCobrosChoice = hasGroupCobrosPending && /^(1|2|s[ií]|no|cancelar(\s+cobros?)?|anular(\s+cobros?)?|confirmar\s+cobros?(\s+(forzar|force|repetir|reintentar|todos))?)$/i.test(lowerBody);
            if (effectiveMsgText && (lowerBody.includes('@bot') || lowerBody.startsWith('!bot') || isDirectCobrosChoice)) {
                processIncomingMessage([msg]).catch(err => console.error('Error procesando comando @bot de grupo en message_create:', err));
                return;
            }

            // Diagnóstico en grupo de errores (incluso si fue enviado por el administrador / dueño fromMe)
            const { isErrorDiagnosticGroup, handleAdvisorErrorReport } = require('./errorDiagnosticService');
            let chat = null;
            try { chat = await msg.getChat(); } catch (e) {}
            const isErrGroup = isErrorDiagnosticGroup(groupJid, chat ? chat.name : '');
            if (isErrGroup) {
                // Ignorar respuestas generadas por el propio bot para no entrar en bucle
                const isBotSelfMessage = effectiveMsgText && (
                    effectiveMsgText.includes('🤖') ||
                    effectiveMsgText.includes('INCIDENTE CLAUDE PERSONAL') ||
                    effectiveMsgText.includes('DIAGNÓSTICO CLI NEON') ||
                    effectiveMsgText.includes('CLI NEON') ||
                    effectiveMsgText.includes('[AGY / CLI]') ||
                    effectiveMsgText.includes('PROPUESTA DE RESOLUCIÓN') ||
                    effectiveMsgText.includes('[SOLUCIÓN APLICADA') ||
                    effectiveMsgText.includes('[SOLUCIÓN IMPLEMENTADA') ||
                    effectiveMsgText.includes('[PROPUESTA AJUSTADA') ||
                    effectiveMsgText.includes('[DIAGNÓSTICO') ||
                    effectiveMsgText.includes('[REVISIÓN DE ERROR]') ||
                    effectiveMsgText.includes('[REVISIÓN PRELIMINAR]') ||
                    effectiveMsgText.includes('[BLINDAJE ONEDRIVE') ||
                    effectiveMsgText.includes('[AUDITORÍA AUTOMÁTICA') ||
                    effectiveMsgText.includes('IDENTITY_MISMATCH') ||
                    effectiveMsgText.includes('CASO YA RESUELTO Y ACTIVO') ||
                    effectiveMsgText.includes('DIAGNÓSTICO Y RESPUESTA') ||
                    effectiveMsgText.includes('Ticket #ERR-') ||
                    effectiveMsgText.includes('Ticket: #ERR-') ||
                    effectiveMsgText.includes('#ERR-') ||
                    effectiveMsgText.includes('AUDITORÍA PRELIMINAR') ||
                    effectiveMsgText.includes('Por favor especifica qué cambio') ||
                    effectiveMsgText.includes('REAJUSTANDO PROPUESTA') ||
                    effectiveMsgText.includes('APLICANDO CAMBIOS EN CÓDIGO') ||
                    effectiveMsgText.includes('ERROR AL APLICAR SOLUCIÓN') ||
                    effectiveMsgText.includes('Antigravity CLI') ||
                    effectiveMsgText.includes('@cambio <indica') ||
                    effectiveMsgText.includes('@cambio <nueva') ||
                    effectiveMsgText.includes('@cambio validar') ||
                    effectiveMsgText.includes('🛠️') ||
                    effectiveMsgText.includes('REINICIANDO SERVICIO')
                );
                if (!isBotSelfMessage) {
                    const cleanFromMeText = effectiveMsgText.replace(/^[*_~`\s]+|[*_~`\s]+$/g, '').trim();
                    const isExplicitErrCmd = /^@?(com+[im]*t+|acept(ar|o)|continuar|revalidar|seguir|deje\s*as[ií]|cancelar|descartar|olvidar|rechazar|devolver|revert(?:ir)?|deshacer|rollback|cambio)\b/i.test(cleanFromMeText);
                    const isShortOptionOnly = /^@?opci[oó]n\s+[a-z0-9]\b[.!:*_~`\s]*$/i.test(cleanFromMeText);
                    if (isShortOptionOnly && !msg.hasMedia && !msg.hasQuotedMsg) {
                        console.log(`[ErrorDiagnostic fromMe] ℹ️ Ignorando selección corta sin cita ni media en ${groupJid}: "${effectiveMsgText}"`);
                        return;
                    }
                    if (msg.hasMedia || msg.hasQuotedMsg || cleanFromMeText.length > 10 || isExplicitErrCmd) {
                        console.log(`[ErrorDiagnostic fromMe] 🚨 Detectado reporte/comando en ${groupJid}: "${effectiveMsgText || '[Media]'}"`);
                        handleAdvisorErrorReport(msg, client, userStates).catch(err => console.error('[ErrorDiagnostic fromMe] Error:', err.message));
                        return;
                    }
                }
            }
        }
    }

    // DETECTAR INTERVENCIÓN HUMANA: Si el mensaje lo envío yo manualmente
    // a un chat que NO es un grupo y NO tiene el emoji del bot.
    if (msg.fromMe && !msg.to.includes('@g.us') && !msg.to.includes('@broadcast')) {
        let targetId = msg.to;

        // Traducción de LID a @c.us para consistencia en el estado (evita pisar charlas humanas)
        const cleanTarget = targetId.replace(/\D/g, '');
        const isLid = targetId.includes('@lid') || (targetId.includes('@c.us') && !cleanTarget.startsWith('57') && cleanTarget.length > 10) || cleanTarget.length > 12;
        if (isLid) {
            try {
                const { resolveRealPhoneFromJid } = require('./billingService');
                const resolved = await resolveRealPhoneFromJid(targetId);
                if (resolved && resolved.length >= 7) {
                    targetId = resolved + '@c.us';
                }
            } catch (e) {
                if (msg && msg.body) console.warn("[LID Fix message_create] Error traduciendo contacto:", e.message);
            }
        }

        if (targetId && targetId.includes('3027892574')) {
            const msgTxt = msg.body || '';
            const capTxt = msg.caption || (msg._data && msg._data.caption) || '';
            if (!msgTxt.startsWith('Hola, buenas. Esta cuenta de *')) {
                const { registerManualNetWarrantyFromAdmin } = require('./services/providerEscalationService');
                registerManualNetWarrantyFromAdmin({ text: msgTxt, caption: capTxt })
                    .catch(err => console.error('[ProviderEscalation manual] Error:', err.message));
            }
            return;
        }

        // Comando o mención en el chat para reactivar el bot o confirmar pagos
        const cleanDirectBody = (msg.body || '').replace(/[`*_~]/g, '').toLowerCase().trim();
        const hasDirectCobrosPending = targetId && pendingConfirmations.has(targetId) && (Date.now() - (pendingConfirmations.get(targetId)?.timestamp || 0) < 2 * 60 * 60 * 1000);
        const isDirectChatCobrosChoice = hasDirectCobrosPending && /^(1|2|s[ií]|no|cancelar(\s+cobros?)?|anular(\s+cobros?)?|confirmar\s+cobros?(\s+(forzar|force|repetir|reintentar|todos))?)$/i.test(cleanDirectBody);

        if (isDirectChatCobrosChoice) {
            processIncomingMessage([msg])
                .catch(err => console.error('Error procesando respuesta de cobros en message_create:', err));
            return;
        }

        if (msg.body.toLowerCase().includes('@bot')) {
            const command = msg.body.toLowerCase();

            // Los comandos de cobros masivos no deben desviarse a confirmacion de pago individual
            if (/\b(cobros?|cobranza|cobra\s+estos)\b/i.test(command)) {
                processIncomingMessage([msg])
                    .catch(err => console.error('Error procesando comando @bot de cobros en message_create:', err));
                return;
            }

            // NUEVO: Manejo directo de confirmación en el chat del cliente
            if (command.includes('confirmar')) {
                const { handleAdminPaymentConfirmation } = require('./adminService');
                // Pasamos targetId como overridePhone para que no tenga que buscarlo
                handleAdminPaymentConfirmation(msg, command, client, userStates, targetId)
                    .catch(err => console.error('Error en confirmación directa:', err));
                return;
            }

            // NUEVO: Manejo directo de programar/enviar mensaje en el chat del cliente
            if (command.startsWith('@bot dile') || command.startsWith('@bot envia') || command.startsWith('@bot envía')) {
                processIncomingMessage([msg])
                    .catch(err => console.error('Error procesando comando @bot en message_create:', err));
                return;
            }

            // Manejo de liberar
            if (command.includes('libera')) {
                userStates.delete(targetId);
                console.log(`[BOT UNMUTE] Reactivado por comando liberar en el chat ${targetId} de forma silenciosa.`);
                return;
            }

            userStates.delete(targetId);
            console.log(`[BOT UNMUTE] Reactivado silenciosamente por mención en el chat ${targetId}.`);
            return;
        }

        // Si el mensaje NO contiene el emoji 🤖 ni @bot, asumimos que fue enviado manualmente.
        const NON_HUMAN_MSG_TYPES = new Set([
            'e2e_notification', 'notification', 'notification_template', 'gp2',
            'protocol', 'disappearing_mode', 'ciphertext', 'revoked', 'call_log',
            'reaction', 'broadcast_notification', 'group_notification'
        ]);
        const rawMsgType = String(msg.type || '').toLowerCase();
        const hasRealHumanContent = Boolean((msg.body || '').trim() || msg.hasMedia || (msg._data && msg._data.caption));
        if (NON_HUMAN_MSG_TYPES.has(rawMsgType) || !hasRealHumanContent) {
            return;
        }

        const body = msg.body.toLowerCase();
        const isTestCommand = body === 'pruebas' || body.includes('prueba de escritura');
        const isBotCommand = body.includes('@bot');
        const isSystemResponse = isAutomatedOrBroadcastMessage(msg);

        if (!msg.body.includes('🤖') && !isTestCommand && !isBotCommand && !isSystemResponse) {
            const cleanTargetJid = targetId.split('@')[0].split(':')[0].replace(/\D/g, '') + '@c.us';
            const existingSt = userStates.get(targetId) || userStates.get(cleanTargetJid) || (msg.to ? userStates.get(msg.to) : null) || {};
            const isQuestionForClient = isAdvisorAwaitingReplyQuestion(msg.body);
            const isAdvisorFarewell = !isQuestionForClient && /\b(con mucho gusto|con gusto|feliz d[ií]a|feliz tarde|feliz noche|que tengas buen d[ií]a|un placer ayudarte|muchas gracias a ti por preferirnos|esperamos poder servirte nuevamente)\b/i.test(body);

            let pendingAdvisorQuestion = existingSt.pendingAdvisorQuestion && !existingSt.pendingAdvisorQuestion.notified && (Date.now() - (existingSt.pendingAdvisorQuestion.askedAt || 0) < 24 * 60 * 60 * 1000)
                ? existingSt.pendingAdvisorQuestion
                : null;

            if (isQuestionForClient) {
                pendingAdvisorQuestion = {
                    text: String(msg.body || '').trim().slice(0, 350),
                    askedAt: Date.now(),
                    notified: false
                };
                console.log(`[Advisor Follow-Up] 📌 Pregunta de asesor registrada para ${targetId}: "${pendingAdvisorQuestion.text.slice(0, 80)}"`);
            } else if (isAdvisorFarewell) {
                pendingAdvisorQuestion = null;
            }

            const isRecentlyResolved = (typeof existingSt === 'string' && existingSt === 'resolved') ||
                (existingSt && typeof existingSt === 'object' && (
                    existingSt.state === 'resolved' ||
                    (existingSt.resolvedAt && (Date.now() - existingSt.resolvedAt < 4 * 3600 * 1000))
                ));

            if (isRecentlyResolved) {
                console.log(`[BOT MUTE] Mensaje saliente de asesor para chat resuelto recientemente (${targetId}). Manteniendo estado 'resolved'.`);
                if (existingSt && typeof existingSt === 'object') {
                    const resolvedObj = {
                        ...existingSt,
                        state: 'resolved',
                        lastHumanInteraction: Date.now(),
                        pendingAdvisorQuestion: null
                    };
                    userStates.set(targetId, resolvedObj);
                    userStates.set(cleanTargetJid, resolvedObj);
                    if (msg.to) userStates.set(msg.to, resolvedObj);
                }
                return;
            }

            const muteObj = {
                ...(typeof existingSt === 'object' ? existingSt : {}),
                state: 'waiting_human',
                waitingCount: 0,
                lastHumanInteraction: Date.now(),
                waiting_human_mode: 'advisor',
                clientWaitingSince: null,
                pendingAdvisorQuestion
            };

            console.log(`[BOT MUTE] Detectada intervención manual para ${targetId}. Silenciando bot estrictamente.`);
            userStates.set(targetId, muteObj);
            userStates.set(cleanTargetJid, muteObj);
            if (msg.to) userStates.set(msg.to, muteObj);

            // Si el asesor intervino manualmente, lo sacamos de la cola de espera
            if (global.supportQueue) {
                const qIdx = global.supportQueue.indexOf(targetId);
                if (qIdx !== -1) global.supportQueue.splice(qIdx, 1);
                const qIdx2 = global.supportQueue.indexOf(cleanTargetJid);
                if (qIdx2 !== -1) global.supportQueue.splice(qIdx2, 1);
            }
        }
    }
});

client.on('change_state', state => {
    console.log('CAMBIO DE ESTADO:', state);
});



const BOT_START_TIME = Math.floor(Date.now() / 1000);

let startupLock = Promise.resolve();

async function tryHandlePaymentPromise(message, userId, userStates, inputText, userAccounts = null) {
    if (!inputText || message.hasMedia) return false;
    try {
        const { detectPaymentPromise } = require('./aiService');
        const promiseResult = await detectPaymentPromise(inputText, "");
        if (!promiseResult || !promiseResult.isPromise || !promiseResult.dateStr) return false;

        let accounts = userAccounts;
        if (!Array.isArray(accounts)) {
            const phoneNumber = userId.replace('@c.us', '').replace(/\D/g, '');
            try { accounts = await getAccountsByPhone(phoneNumber); } catch (e) { accounts = []; }
        }
        if (!accounts || accounts.length === 0) return false;

        let targetAccount = null;
        if (accounts.length === 1) {
            targetAccount = accounts[0];
        } else {
            if (promiseResult.platform) {
                const term = promiseResult.platform.toLowerCase();
                targetAccount = accounts.find(acc => (acc.Streaming || "").toLowerCase().includes(term));
            }
            if (!targetAccount) {
                const { getJsDateFromExcel } = require('./apiService');
                targetAccount = [...accounts].sort((a, b) => {
                    const dA = getJsDateFromExcel(a.deben || a.vencimiento) || new Date(0);
                    const dB = getJsDateFromExcel(b.deben || b.vencimiento) || new Date(0);
                    return dA - dB;
                })[0];
            }
        }
        if (!targetAccount || !targetAccount._rowNumber) return false;

        const promiseDate = new Date(promiseResult.dateStr + 'T12:00:00');
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const diffDays = Math.ceil((promiseDate - today) / (1000 * 60 * 60 * 24));
        if (diffDays > 14 || diffDays < 0) return false;

        const day = String(promiseDate.getDate()).padStart(2, '0');
        const month = String(promiseDate.getMonth() + 1).padStart(2, '0');
        const formattedNoteDate = `${day}/${month}`;

        const { updateExcelData } = require('./apiService');
        await updateExcelData(targetAccount._rowNumber, { "observaciones": `paga el ${formattedNoteDate} (bot)` });

        const existingState = userStates.get(userId) || {};
        userStates.set(userId, {
            ...existingState,
            state: 'awaiting_payment_schedule',
            scheduleRowNumber: targetAccount._rowNumber,
            scheduleDateStr: formattedNoteDate,
            schedulePlatform: targetAccount.Streaming || 'tu servicio',
            timestamp: Date.now()
        });

        const dateLabel = diffDays === 0 ? 'de hoy' : `del ${formattedNoteDate}`;
        await message.reply(`🤖 ¡Listo! ¿A qué hora deseas agendar el pago ${dateLabel} para tenerlo en cuenta? 😊`);
        return true;
    } catch (err) {
        console.error('[Promesa de Pago] Error en tryHandlePaymentPromise:', err.message);
        return false;
    }
}

async function processFallbackWithEscalation(message, userId, isMedia, mediaData, historyText) {
    const phoneNumber = userId.replace('@c.us', '').replace(/\D/g, '');
    let userAccounts = [];
    try { userAccounts = await getAccountsByPhone(phoneNumber); } catch (e) { }

    // --- NUEVO: DETECTAR PROMESA DE PAGO Y DEPOSITAR OBSERVACIÓN EN EXCEL ---
    try {
        const { detectPaymentPromise } = require('./aiService');
        const promiseResult = await detectPaymentPromise(message.body || "", historyText);
        if (promiseResult && promiseResult.isPromise && userAccounts.length > 0) {
            let targetAccount = null;
            if (userAccounts.length === 1) {
                targetAccount = userAccounts[0];
            } else if (userAccounts.length > 1) {
                if (promiseResult.platform) {
                    const term = promiseResult.platform.toLowerCase();
                    targetAccount = userAccounts.find(acc => (acc.Streaming || "").toLowerCase().includes(term));
                }
                if (!targetAccount) {
                    const { getJsDateFromExcel } = require('./apiService');
                    const sortedAccounts = [...userAccounts].sort((a, b) => {
                        const dA = getJsDateFromExcel(a.deben || a.vencimiento) || new Date(0);
                        const dB = getJsDateFromExcel(b.deben || b.vencimiento) || new Date(0);
                        return dA - dB;
                    });
                    targetAccount = sortedAccounts[0];
                }
            }

            if (targetAccount && targetAccount._rowNumber && promiseResult.dateStr) {
                const { updateExcelData } = require('./apiService');

                // Validar límite máximo de 14 días
                let withinLimit = true;
                let promiseDiffDays = 0;
                let formattedNoteDate = promiseResult.dateStr;
                try {
                    const promiseDate = new Date(promiseResult.dateStr + 'T12:00:00');
                    const today = new Date();
                    today.setHours(0, 0, 0, 0);

                    const diffTime = promiseDate - today;
                    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

                    if (diffDays > 14 || diffDays < 0) {
                        withinLimit = false;
                        console.log(`[Promesa de Pago] Ignorada para fila ${targetAccount._rowNumber} por superar el límite de 14 días: ${diffDays} días.`);
                    } else {
                        promiseDiffDays = diffDays;
                        // Formatear a DD/MM para que sea más legible y estético en el Excel
                        const day = String(promiseDate.getDate()).padStart(2, '0');
                        const month = String(promiseDate.getMonth() + 1).padStart(2, '0');
                        formattedNoteDate = `${day}/${month}`;
                    }
                } catch (parseErr) {
                    console.error("Error al calcular diferencia de fecha para promesa de pago:", parseErr.message);
                }

                if (withinLimit) {
                    const finalObservation = `paga el ${formattedNoteDate} (bot)`;
                    await updateExcelData(targetAccount._rowNumber, { "observaciones": finalObservation });
                    console.log(`[Promesa de Pago] Auto-guardada en Excel fila ${targetAccount._rowNumber}: ${finalObservation}`);
                    const hasExplicitHour = /\b\d{1,2}(:\d{2})?\s*(am|pm|a\.m\.|p\.m\.)\b|\ba\s+las\s+\d{1,2}\b/i.test(message.body || '');
                    if (!message.hasMedia && !hasExplicitHour) {
                        const existingState = userStates.get(userId) || {};
                        userStates.set(userId, {
                            ...existingState,
                            state: 'awaiting_payment_schedule',
                            scheduleRowNumber: targetAccount._rowNumber,
                            scheduleDateStr: formattedNoteDate,
                            schedulePlatform: targetAccount.Streaming || 'tu servicio',
                            timestamp: Date.now()
                        });
                        const dateLabel = promiseDiffDays === 0 ? 'de hoy' : `del ${formattedNoteDate}`;
                        await message.reply(`🤖 ¡Listo! ¿A qué hora deseas agendar el pago ${dateLabel} para tenerlo en cuenta? 😊`);
                        return;
                    }
                }
            }
        }
    } catch (err) {
        console.error("Error en interceptor de promesa de pago:", err.message);
    }

    // Si isMedia y no hay texto, body podría estar vacío, igual se pasa.
    const fallbackResult = await generateEmpatheticFallback(message.body || "", isMedia, historyText, mediaData, userAccounts, userId, userStates);

    // Puede que devuelva solo string si algo falló gravemente, por precaución validamos
    if (typeof fallbackResult === 'string') {
        await safeReply(message, fallbackResult, userId);
        return;
    }

    if (fallbackResult.needsEscalation) {
        const { maybeForwardUnpaidNetAccountToProvider } = require('./services/providerEscalationService');
        maybeForwardUnpaidNetAccountToProvider({
            client,
            message,
            userId,
            userAccounts,
            replyText: fallbackResult.replyMessage || '',
            captionText: message.body || '',
            mediaData,
            resolveJidForPhone,
            adminGroupId: GROUP_ID
        }).catch(err => console.error('[ProviderEscalation fallback] Error:', err.message));

        const { isSupportOpen, getSupportScheduleConfig, getQueuePosition } = require('./supportScheduleService');
        const supportStatus = await isSupportOpen();

        // Registrar primero la espera humana para que el usuario sea contado en la cola
        userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });

        const existingSt = userStates.get(userId) || {};
        const isForced = existingSt.isForceBot;
        let replyText = fallbackResult.replyMessage || "";

        if (!supportStatus.open && !isForced) {
            if (!replyText) {
                const { getOfflineReplyMessage } = require('./supportScheduleService');
                replyText = await getOfflineReplyMessage(userId, userStates);
            } else if (!/horario|asesor|descans|turno|mañana/i.test(replyText)) {
                replyText += `\n\n📌 _Nota: en este momento no hay asesores humanos en turno, pero dejé tu caso registrado para revisión apenas iniciemos._`;
            }
        } else {
            const queuePos = getQueuePosition(userId, userStates);
            if (queuePos && !replyText.includes('turno') && !replyText.includes('cola')) {
                replyText += `\n\n📌 *Tu turno en la cola de espera:* #${queuePos}. Te atenderemos lo antes posible. ¡Gracias por tu paciencia!`;
            }
        }

        if (replyText) {
            await safeReply(message, replyText, userId);
        }

        try {
            const chat = await client.getChatById(GROUP_ID);
            if (chat) {
                // Resolver contacto y número real para el reporte (LID fix)
                let contact = null;
                try {
                    contact = await message.getContact();
                } catch (e) { }

                let phoneNum = null;
                if (contact) {
                    phoneNum = contact.number || (typeof contact.phoneNumber === 'string' ? contact.phoneNumber : (contact.phoneNumber?.user || contact.phoneNumber?._serialized)) || (contact.id && !contact.id._serialized.includes('@lid') ? contact.id.user : null);
                }
                if (!phoneNum || String(phoneNum).replace(/\D/g, '').length > 13) {
                    const { resolveRealPhoneFromJid } = require('./billingService');
                    phoneNum = await resolveRealPhoneFromJid(userId, client);
                }

                const cleanNum = (phoneNum && String(phoneNum).replace(/\D/g, '').length <= 13) ? String(phoneNum).replace(/\D/g, '') : null;
                const contactName = (contact && (contact.name || contact.pushname || contact.shortName)) || null;

                let userTag = "";
                if (contactName && cleanNum) {
                    userTag = `${contactName} (+${cleanNum})`;
                } else if (contactName) {
                    userTag = `${contactName}`;
                } else if (cleanNum) {
                    userTag = `@${cleanNum}`;
                } else {
                    userTag = `Cliente (@${userId.split('@')[0]})`;
                }

                let ticketTag = "";
                const { pool } = require('./database');

                // 1. Upsert del chat en DB (falla silenciosa — no bloquea el ticket)
                try {
                    await pool.query(
                        'INSERT INTO chats (chat_id, customer_phone, last_message_text, updated_at) VALUES (?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE last_message_text = VALUES(last_message_text), updated_at = NOW()',
                        [userId, cleanNum || null, (message.body || '').substring(0, 500)]
                    );
                } catch (chatErr) {
                    console.warn("[Escalamiento] Error actualizando chat en DB (no crítico):", chatErr.message);
                }

                // 2. Crear o actualizar ticket — try/catch propio para que siempre se ejecute
                try {
                    // Evitar duplicar tickets abiertos para la misma conversación
                    const [existingTickets] = await pool.query(
                        'SELECT id FROM tickets WHERE chat_id = ? AND status = "open" LIMIT 1',
                        [userId]
                    );

                    let tRes = null;
                    if (existingTickets && existingTickets.length > 0) {
                        const existingId = existingTickets[0].id;
                        await pool.query(
                            'UPDATE tickets SET description = ?, updated_at = NOW() WHERE id = ?',
                            [(message.body || 'Revisión de soporte requerida').substring(0, 500), existingId]
                        );
                        tRes = { insertId: existingId };
                        console.log(`[Escalamiento] Ticket existente actualizado: TK-${existingId}`);
                    } else {
                        const [insRes] = await pool.query(
                            'INSERT INTO tickets (chat_id, title, description, status, priority) VALUES (?, ?, ?, ?, ?)',
                            [
                                userId,
                                `Escalamiento IA: ${fallbackResult.escalationSummary || 'Atención de Asesor'}`,
                                (message.body || 'Revisión de soporte requerida').substring(0, 500),
                                'open',
                                'high'
                            ]
                        );
                        tRes = insRes;
                        console.log(`[Escalamiento] ✅ Nuevo ticket creado: TK-${insRes.insertId}`);
                    }
                    if (tRes && tRes.insertId) {
                        ticketTag = ` (#TK-${tRes.insertId})`;
                    }
                } catch (tErr) {
                    console.error("[Escalamiento] ❌ Error guardando ticket en DB:", tErr.message);
                }


                let accountsInfo = '';
                if (userAccounts && userAccounts.length > 0) {
                    const activeAccs = userAccounts.slice(0, 3).map(a => `• *${a.Streaming || 'Servicio'}*: \`${a.correo || 'N/A'}\``).join('\n');
                    accountsInfo = `\n📺 *Cuentas registradas:*\n${activeAccs}\n`;
                }

                const escalationMsg = `🚨 *ESCALAMIENTO IA SOPORTE*${ticketTag} de ${userTag}\n${accountsInfo}\n${fallbackResult.escalationSummary || 'Revisión manual requerida.'}`;

                let mediaToSend = null;
                if (mediaData) {
                    const singleMedia = Array.isArray(mediaData) ? mediaData[0] : mediaData;
                    if (singleMedia && singleMedia.data) {
                        const { MessageMedia } = require('whatsapp-web.js');
                        const mime = singleMedia.mimeType || singleMedia.mimetype || 'image/jpeg';
                        mediaToSend = new MessageMedia(mime, singleMedia.data);
                    }
                }
                if (!mediaToSend && message && message.hasMedia) {
                    const downloaded = await downloadMediaWithRetry(message);
                    if (downloaded && downloaded.data) {
                        const { MessageMedia } = require('whatsapp-web.js');
                        mediaToSend = new MessageMedia(downloaded.mimetype || 'image/jpeg', downloaded.data);
                    }
                }

                if (mediaToSend) {
                    try {
                        await chat.sendMessage(mediaToSend, { caption: escalationMsg });
                    } catch (captionErr) {
                        await chat.sendMessage(escalationMsg);
                        await chat.sendMessage(mediaToSend);
                    }
                } else {
                    await chat.sendMessage(escalationMsg);
                }
            }
        } catch (e) { console.error('Error enviando escalamiento:', e); }
        globalLastPaymentUserId = userId;
    } else {
        if (fallbackResult.replyMessage) {
            await safeReply(message, fallbackResult.replyMessage, userId);
        }
    }
}

// Eliminamos isNameIncomplete anterior para delegar a la IA

// Mapa para evitar spam de notificaciones de "no encontré códigos" en ráfaga (TTL 45s)
const recentNotFoundNotices = new Map();
// Mapa para evitar envío duplicado del mismo código/enlace en ráfaga (TTL 90s)
const recentlySentCodes = new Map();
const RECENT_CODE_TTL_MS = 90000;
const totpFailureAlertCooldowns = new Map();

/**
 * Procesa el envío del código 2FA o manual para una cuenta seleccionada
 */
async function processAccountVerificationCode(message, userId, targetAccount, realPhone, client, userStates, options = {}) {
    const accountEmail = (targetAccount.correo || "").trim().toLowerCase();
    const streamingName = (targetAccount.Streaming || "").toUpperCase();
    const isChatGpt = streamingName.includes('GPT') || streamingName.includes('CHATGPT');
    const isNetflixExtra = streamingName.includes('NETFLIX') && streamingName.includes('EXTRA');
    const { isCodeFailureReport, isEmailOtpScreenOrRequest } = require('./totpService');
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
        const gptSecrets = fs.existsSync(path.join(__dirname, 'tokens', 'gpt_secrets.json'))
            ? JSON.parse(fs.readFileSync(path.join(__dirname, 'tokens', 'gpt_secrets.json'), 'utf8'))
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
                const { generateGPTCode, checkAndIncrementUsage } = require('./totpService');
                const { isAiLimitedPlatform } = require('./deviceLimitService');
                const isAi = isAiLimitedPlatform(streamingName);
                let deviceStatus = null;

                if (isAi) {
                    const profileIdent = targetAccount ? (targetAccount.Nombre || targetAccount.nombre || targetAccount["pin perfil"] || targetAccount.perfil || "") : "";
                    deviceStatus = checkAndIncrementUsage(realPhone, accountEmail, 3, 3 * 60 * 1000, profileIdent, clientIp, deviceInfo);
                    if (!deviceStatus.canRequest) {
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
        const tokenExists = fs.existsSync(path.join(__dirname, 'tokens', `token_${accountEmail}.json`));

        if (tokenExists) {
            const { findRecentCodes } = require('./gmailService');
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

                    codes.sort((a, b) => {
                        const aScore = (a.link ? 2 : 0) + (a.code ? 1 : 0);
                        const bScore = (b.link ? 2 : 0) + (b.code ? 1 : 0);
                        if (bScore !== aScore) return bScore - aScore;
                        return (a.time || 0) - (b.time || 0);
                    });
                }

                if (codes && codes.length > 0) {
                    const { isAiLimitedPlatform, registerDeviceRequest } = require('./deviceLimitService');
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
                                const { shortenUrl } = require('./urlShortenerService');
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
                                const { shortenUrl } = require('./urlShortenerService');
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
                                hintMsg = `🤖 Tu código de 6 dígitos de *${streamingName}* está dentro del enlace que te acabamos de enviar:\n👉 ${deliveredLink}\n\nÁbrelo en tu navegador para ver el código o iniciar sesión. Si ya venció, presiona *"Reenviar código"* en Claude y vuelve a escribirme.`;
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
                const { pool } = require('./database');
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

                    const { getRpaProviderVariables } = require('./routes/adminAgentsAndPayrollRoutes');
                    const recipePlatform = (recipeJson && recipeJson.platform) || streamingName;
                    const rpaVariables = await getRpaProviderVariables(recipePlatform, { CUSTOMER_EMAIL: accountEmail });
                    console.log(`[RPA Auto] Ejecutando receta #${subRows[0].rpa_recipe_id} ("${subRows[0].recipe_name}") para ${accountEmail}`);

                    const rpaResult = await Promise.race([
                        runRpaRecipe(recipeJson, rpaVariables),
                        new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout ejecutando receta RPA (75s)')), 75000))
                    ]);

                    if (rpaResult && rpaResult.success && rpaResult.data) {
                        const extractedCode = Object.values(rpaResult.data).find(v => v && v.toString().trim().length >= 4);
                        if (extractedCode) {
                            const sent = await safeReply(message, `🤖 🔐 *Tu código de acceso para ${streamingName}:* 🚀\n\n🔢 Código: *${extractedCode.toString().trim()}*\n\n_Úsalo pronto para iniciar sesión en tu dispositivo._`, userId);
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
                    const { getClientDisplayInfo } = require('./billingService');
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

// Endpoint de redirección pública HTTP 302 para enlaces acortados
app.get('/l/:code', (req, res) => {
    try {
        const { getUrlRecord, recordShortUrlHit } = require('./urlShortenerService');
        const { parseDeviceLabelFromUserAgent } = require('./deviceLimitService');
        const rec = getUrlRecord(req.params.code);
        if (rec && rec.targetUrl) {
            const rawIp = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').toString();
            const clientIp = rawIp.split(',')[0].replace('::ffff:', '').trim();
            const deviceLabel = parseDeviceLabelFromUserAgent(req.headers['user-agent'] || '') || 'Navegador';
            recordShortUrlHit(req.params.code, { ip: clientIp, deviceLabel });

            if (rec.meta && rec.meta.phone) {
                const { pool } = require('./database');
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


/**
 * Determina si hay algún mensaje reciente enviado por un humano (asesor) en las últimas 6 horas.
 */
async function hasRecentHumanMessage(message, limit = 15) {
    try {
        const chat = await message.getChat();
        const msgs = await chat.fetchMessages({ limit });
        const nowSec = Math.floor(Date.now() / 1000);
        const closingKeywords = ['oki', 'ok', 'con gusto', 'a la orden', 'listo', 'de nada', 'feliz dia', 'feliz noche', 'hasta luego', 'que disfrutes', 'perfecto', 'dale', 'vale'];

        for (const m of msgs) {
            if (m.fromMe && !m.body.includes('🤖')) {
                const diffHours = (nowSec - m.timestamp) / 3600;
                // Si pasaron más de 30 minutos, ya no hay una conversación humana activa en tiempo real
                if (diffHours > 0.5) continue;

                // Mensajes de despedida o confirmación corta ("oki", "listo", etc.) no deben silenciar el bot
                const cleanBody = (m.body || '').trim().toLowerCase();
                const isClosing = closingKeywords.some(k => cleanBody === k || cleanBody === `${k}.` || cleanBody === `${k}!`);
                if (isClosing) continue;

                return true;
            }
        }
    } catch (e) {}
    return false;
}


/**
 * Procesa un lote de mensajes de un mismo usuario con bloqueo a nivel de usuario.
 */
async function processIncomingMessage(messages) {
    if (messages.length === 0) return;

    const firstMsg = messages[0];
    let userId = firstMsg.from;

    if (firstMsg.fromMe && firstMsg.to && firstMsg.to !== (client.info ? client.info.wid._serialized : '')) {
        userId = firstMsg.to;
    }

    // Auto-expirar estados de espera humana antiguos de más de 1.5 horas
    const existingSt = userStates.get(userId);
    if (existingSt && (existingSt.state === 'waiting_human' || existingSt.state === 'awaiting_support_details')) {
        const lastTime = existingSt.lastHumanInteraction || existingSt.timestamp || existingSt.waitingTimestamp || 0;
        const ageHours = lastTime ? (Date.now() - lastTime) / (1000 * 3600) : 999;
        if (ageHours > 1.5) {
            console.log(`[Auto-Expire] Limpiado estado de espera humano antiguo (${ageHours.toFixed(1)}h) para @${userId}.`);
            userStates.delete(userId);
        }
    }

    try {
        if (await isProviderSender(userId)) {
            console.log(`[Provider Bypass] Ignorando procesamiento de mensaje del proveedor: ${userId}`);
            userStates.set(userId, { state: 'waiting_human', waiting_human_mode: 'advisor', is_provider: true });
            return;
        }
    } catch (e) {}

    if (!global.activeProcessingTimestamps) global.activeProcessingTimestamps = new Map();
    const lockTs = global.activeProcessingTimestamps.get(userId) || 0;
    if (activeProcessingUsers.has(userId)) {
        if (lockTs && (Date.now() - lockTs) > 65000) {
            console.log(`[Deduplicator] 🔓 Liberando bloqueo expirado (>65s) para @${userId.replace('@c.us', '')}.`);
            activeProcessingUsers.delete(userId);
            global.activeProcessingTimestamps.delete(userId);
        } else {
            console.log(`[Deduplicator] ⏳ El usuario @${userId.replace('@c.us', '')} ya tiene una petición en proceso activo. Omitiendo lote duplicado.`);
            return;
        }
    }

    global.activeProcessingTimestamps.set(userId, Date.now());
    activeProcessingUsers.add(userId);
    try {
        await baseProcessIncomingMessage(messages);
    } finally {
        activeProcessingUsers.delete(userId);
        global.activeProcessingTimestamps.delete(userId);
    }
}

/**
 * Procesa un lote de mensajes de un mismo usuario.
 * @param {Message[]} messages 
 */
async function baseProcessIncomingMessage(messages) {
    if (messages.length === 0) return;

    const batchId = messages.map(m => {
        if (!m.id) return '';
        if (m.id._serialized) return m.id._serialized;
        const remoteStr = (typeof m.id.remote === 'object' && m.id.remote) ? m.id.remote._serialized : m.id.remote;
        return `${m.id.fromMe ? 'true' : 'false'}_${remoteStr}_${m.id.id}`;
    }).join(',');
    if (processedMessageIds.has(batchId)) {
        console.log(`[Deduplicator] Ignorando lote ya procesado simultáneamente: ${batchId}`);
        return;
    }
    processedMessageIds.add(batchId);

    const firstMsg = messages[0];
    let userId = firstMsg.from;

    // Extraemos el autor real del mensaje (especialmente en grupos o dispositivos vinculados)
    const authorId = firstMsg.author || firstMsg.from;
    const authorPhone = authorId.replace('@c.us', '').replace(/\D/g, '');
    const chatPhone = userId.replace('@c.us', '').replace(/\D/g, '');

    // Reconocimiento blindado del jefe (por su número personal, incluso en grupos o vía LID)
    const isFromAdmin = authorPhone.includes(ADMIN_RAW_PHONE) || authorPhone.includes('3133890800') || authorPhone.includes('573133890800') || authorId.includes('267091416482023') || firstMsg.fromMe;

    // --- CORRECCIÓN DE CONTEXTO ---
    // Si el mensaje es enviado por el jefe (fromMe), el ID de la conversación (userId) es el destinatario (to)
    if (firstMsg.fromMe && firstMsg.to && firstMsg.to !== (client.info ? client.info.wid._serialized : '')) {
        userId = firstMsg.to;
    }

    // realPhone se mantiene como el ID del chat para búsqueda de cuentas etc.
    let realPhone = userId.replace('@c.us', '').replace(/\D/g, '');

    const combinedAdminBody = messages.map(m => m.body || "").join(' ').trim();
    const hasExplicitBotCall = combinedAdminBody.toLowerCase().includes('@bot');
    const isAdminPrivateChat = userId.replace('@c.us', '') === ADMIN_RAW_PHONE || userId.replace('@c.us', '') === '573133890800' || userId.replace('@c.us', '') === '3133890800';

    // --- PRIORIDAD JEFE (SOLO SI ES EN CHAT PRIVADO DEL JEFE O SI INVOCA EXPLÍCITAMENTE @bot) ---
    const cleanAdminCheck = combinedAdminBody.toLowerCase().replace(/[`*_~]/g, '').trim();
    const hasDirectPendingCobros = (pendingConfirmations.has(userId) && (Date.now() - (pendingConfirmations.get(userId)?.timestamp || 0) < 2 * 60 * 60 * 1000)) ||
        (firstMsg.from && pendingConfirmations.has(firstMsg.from) && (Date.now() - (pendingConfirmations.get(firstMsg.from)?.timestamp || 0) < 2 * 60 * 60 * 1000));
    const isCobrosRelatedAdminCmd = /\b(cobros?|cobranza|cobra\s+estos)\b/i.test(cleanAdminCheck) ||
        (hasDirectPendingCobros && /^([@!]bot\s+)?(1|2|s[ií]|no|cancelar(\s+cobros?)?|anular(\s+cobros?)?|confirmar(\s+cobros?)?(\s+(forzar|force|repetir|reintentar|todos))?)$/i.test(cleanAdminCheck));
    if (!isCobrosRelatedAdminCmd && isFromAdmin && !userId.includes('@g.us') && (hasExplicitBotCall || isAdminPrivateChat)) {
        const { detectAdminIntent } = require('./aiService');
        const adminAI = await detectAdminIntent(combinedAdminBody);

        console.log(`[Chief Mode] Intención detectada: ${adminAI.intent} para ${adminAI.target_user || adminAI.target}`);

        if (adminAI.intent === 'dame_cuenta' && (adminAI.target_platform || adminAI.target_user)) {
            const { handleAdminForceRetrieve } = require('./adminService');
            await handleAdminForceRetrieve(firstMsg, adminAI.target_platform || adminAI.target_user, client, adminAI.target_user);
            return;
        } else if (adminAI.intent === 'confirmar_pago') {
            const { handleAdminPaymentConfirmation } = require('./adminService');
            await handleAdminPaymentConfirmation(firstMsg, firstMsg.body, client, userStates, null);
            return;
        } else if (adminAI.intent === 'liberar_bot' && hasExplicitBotCall) {
            userStates.delete(userId);
            const isAdminPrivate = userId.replace('@c.us', '') === ADMIN_RAW_PHONE;
            if (isAdminPrivate) {
                await firstMsg.reply(`✅ Bot reactivado para ti, jefe.`);
            } else {
                // Lectura prematura del chat para llegar ayudando
                const { generateReactivationResponse } = require('./aiService');
                const chatHistory = await getChatHistoryText(firstMsg, 10);
                const reactivationMsg = await generateReactivationResponse(chatHistory);
                await firstMsg.reply(reactivationMsg);
            }
            return;
        }
    }

    // Filtrar stickers, reacciones y estados del lote
    const validMessages = messages.filter(m => m.type !== 'sticker' && m.type !== 'reaction' && !m.isStatus);

    if (validMessages.length === 0) {
        console.log(`[Batch Processor] Ignorando lote porque solo contiene stickers, reacciones o estados para @${userId.replace('@c.us', '')}`);
        return;
    }

    // Evitar que un evento vacío adicional de WhatsApp oculte una imagen o mensaje válido dentro del mismo lote
    const nonEmptyMessages = validMessages.filter(m =>
        (m.body && m.body.trim() !== '') ||
        m.hasMedia ||
        m.type === 'image' ||
        m.type === 'document' ||
        m.type === 'audio' ||
        m.type === 'ptt'
    );
    const effectiveMessages = nonEmptyMessages.length > 0 ? nonEmptyMessages : validMessages;

    const isOnlyEmojiText = (txt) => {
        const clean = String(txt || '').trim();
        return clean !== '' && /^[\p{Emoji}\s]+$/u.test(clean) && !/[a-zA-Z0-9]/.test(clean);
    };
    const mediaMessages = effectiveMessages.filter(m => m.hasMedia || m.type === 'image' || m.type === 'document');
    const nonEmojiMessages = effectiveMessages.filter(m => m.body && m.body.trim() !== '' && !isOnlyEmojiText(m.body));
    const message = mediaMessages.length > 0
        ? mediaMessages[mediaMessages.length - 1]
        : (nonEmojiMessages.length > 0 ? nonEmojiMessages[nonEmojiMessages.length - 1] : effectiveMessages[effectiveMessages.length - 1]);
    let isMedia = mediaMessages.length > 0;
    const combinedBody = effectiveMessages.map(m => m.body || "").filter(b => b !== "").join("\n");
    message.combinedBody = combinedBody;

    // --- REINICIO DIRECTO ULTRA RÁPIDO PARA ADMINS ---
    const rawBodyLower = (message.body || '').toLowerCase().trim();
    const isRestartRequested = (message.from === GROUP_ID || ADMIN_GROUP_IDS.includes(message.from) || isFromAdmin) && (
        rawBodyLower === '@restart' ||
        rawBodyLower === '!restart' ||
        rawBodyLower === '@reiniciar' ||
        rawBodyLower === '!reiniciar' ||
        rawBodyLower.startsWith('@bot restart') ||
        rawBodyLower.startsWith('@bot reiniciar')
    );

    if (isRestartRequested) {
        console.log(`[RESTART Fast-Path] 🔄 Comando de reinicio recibido de ${message.author || message.from}: "${message.body}"`);
        const confirmMsg = '🔄 *REINICIANDO SERVICIO DEL BOT...*\n\nAplicando cambios y reiniciando proceso en PM2. En unos segundos el bot estará activo nuevamente.';
        try {
            await message.reply(confirmMsg);
        } catch (e) {
            await client.sendMessage(message.from, confirmMsg).catch(() => {});
        }
        const { exec } = require('child_process');
        setTimeout(() => {
            exec('pm2 restart sheerit-api whatbot', (err, stdout, stderr) => {
                if (err) console.error('[RESTART Fast-Path] Error ejecutando pm2 restart:', err);
                else console.log('[RESTART Fast-Path] pm2 restart ejecutado:', stdout);
            });
        }, 1000);
        return;
    }

    if (message.from === GROUP_ID) {
        const { isContentTagText, handleContentTagMessage } = require('./services/contentTrackingService');
        const contentCandidateText = message.caption || (message._data && message._data.caption) || combinedBody || message.body || '';
        if (isContentTagText(contentCandidateText)) {
            await handleContentTagMessage(message, contentCandidateText).catch(err => console.error('[ContentTracking] Error:', err.message));
            return;
        }
    }

    // --- INTERCEPTOR ESPECIAL ADMINISTRADOR ---
    if (isFromAdmin) {
        const adminStateData = userStates.get(userId) || {};
        const cleanBody = (message.body || "").trim().toLowerCase();
        const isSimulating = adminStateData.state === 'simulating_client';

        if (!cleanBody.startsWith("@") && !cleanBody.startsWith("!") && !message.fromMe && !message.hasMedia && !isSimulating) {
            try {
                if (typeof handleAdminSuggestions === 'function') {
                    await handleAdminSuggestions(message, userStates);
                }
            } catch (err) {
                console.error('[AdminSuggestions] Error procesando sugerencias admin:', err.message);
            }
        }
    }

    let contact = null;
    let resolvedPhoneFromLid = null;

    // Fast-path 1: si el estado ya tiene guardado el realPhone
    const cachedState = userStates.get(userId);
    if (cachedState && cachedState.realPhone) {
        resolvedPhoneFromLid = cachedState.realPhone;
    }

    // Fast-path 2: si es LID (o JID de LID), buscar en la BD (tabla chats)
    const isLidJid = userId.includes('@lid') || (userId.includes('@c.us') && !userId.replace(/\D/g, '').startsWith('57') && userId.replace(/\D/g, '').length > 10) || userId.replace(/\D/g, '').length > 12;
    if (!resolvedPhoneFromLid && isLidJid) {
        try {
            const { pool } = require('./database');
            const [chatRows] = await pool.query(
                'SELECT customer_phone FROM chats WHERE chat_id = ? AND customer_phone IS NOT NULL LIMIT 1',
                [userId]
            );
            if (chatRows.length > 0 && chatRows[0].customer_phone) {
                resolvedPhoneFromLid = chatRows[0].customer_phone;
            }
        } catch (e) { }
    }

    // Fast-path 2.5: si es LID y no está en la BD, consultar Puppeteer Store en tiempo real
    if (!resolvedPhoneFromLid && isLidJid) {
        try {
            const { resolveRealPhoneFromJid } = require('./billingService');
            const resolved = await resolveRealPhoneFromJid(userId);
            if (resolved && resolved.length >= 7) {
                resolvedPhoneFromLid = resolved;
            }
        } catch (e) {
            console.warn("[LID Fix index.js] Error consultando Puppeteer Store:", e.message);
        }
    }

    // Fast-path 3: consultar getContact con timeout estricto de 2000ms
    try {
        if (message && message.id && message.id._serialized) {
            if (message.fromMe) {
                contact = await Promise.race([
                    client.getContactById(userId),
                    new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout getContactById (2s)")), 2000))
                ]).catch(() => null);
            } else if (typeof message.getContact === 'function') {
                contact = await Promise.race([
                    message.getContact(),
                    new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout getContact (2s)")), 2000))
                ]).catch(() => null);
            }

            if (contact) {
                let extractedNum = null;
                if (contact.phoneNumber) {
                    if (typeof contact.phoneNumber === 'string') {
                        extractedNum = contact.phoneNumber.replace(/\D/g, '');
                    } else if (typeof contact.phoneNumber === 'object' && contact.phoneNumber.user) {
                        extractedNum = contact.phoneNumber.user;
                    } else if (typeof contact.phoneNumber === 'object' && contact.phoneNumber._serialized) {
                        extractedNum = contact.phoneNumber._serialized.replace(/\D/g, '');
                    }
                }
                
                if (!extractedNum && contact.number) {
                    const cleanCNum = String(contact.number).replace(/\D/g, '');
                    // Si el número tiene entre 7 y 12 dígitos y no parece un LID (más de 12 dígitos), lo usamos
                    if (cleanCNum.length >= 7 && cleanCNum.length <= 12) {
                        extractedNum = cleanCNum;
                    }
                }

                const botNum = (client.info && client.info.wid) ? client.info.wid.user : '3118587974';
                if (extractedNum && extractedNum !== botNum && extractedNum !== '573118587974' && extractedNum.length <= 12) {
                    resolvedPhoneFromLid = extractedNum;
                }
            }
        }

        // Fallback rápido vía Store.Contact si es un LID y getContact() no trajo el número telefónico
        if (!resolvedPhoneFromLid && userId.includes('@lid') && client && client.pupPage) {
            try {
                const storeContact = await client.pupPage.evaluate((targetLid) => {
                    if (!window.Store || !window.Store.Contact) return null;
                    const c = window.Store.Contact.get(targetLid);
                    if (!c) return null;
                    let pn = '';
                    if (c.phoneNumber) pn = typeof c.phoneNumber === 'object' ? (c.phoneNumber.user || c.phoneNumber._serialized) : c.phoneNumber;
                    else if (c.pn) pn = typeof c.pn === 'object' ? (c.pn.user || c.pn._serialized) : c.pn;
                    else if (c.number) pn = c.number;
                    return { pn: String(pn || '').replace(/\D/g, ''), name: c.name || c.pushname || '' };
                }, userId).catch(() => null);

                if (storeContact && storeContact.pn) {
                    const cleanP = storeContact.pn;
                    const botNum = (client.info && client.info.wid) ? client.info.wid.user : '3118587974';
                    if (cleanP.length >= 7 && cleanP.length <= 13 && cleanP !== botNum && cleanP !== '573118587974') {
                        resolvedPhoneFromLid = cleanP;
                        if (!contact) contact = {};
                        if (storeContact.name && !contact.name) contact.name = storeContact.name;
                        console.log(`[LID Fast-Resolve] 📱 Teléfono resuelto vía Store.Contact para @${userId}: +${resolvedPhoneFromLid} (${storeContact.name})`);
                    }
                }
            } catch (e) { }
        }
    } catch (err) {
        console.warn("No se pudo obtener contacto del mensaje:", err.message);
    }

    if (resolvedPhoneFromLid) {
        const cleanResolved = String(resolvedPhoneFromLid).replace(/\D/g, '');
        if (cleanResolved.length >= 7 && cleanResolved !== '573118587974') {
            realPhone = cleanResolved;

            // Persistir mapeo en DB chats, lid_phone_map y userStates
            try {
                const { pool, saveLidPhoneMapping } = require('./database');
                await pool.query(
                    'UPDATE chats SET customer_phone = ? WHERE chat_id = ?',
                    [realPhone, userId]
                );
                if (userId && userId.endsWith('@lid')) {
                    await saveLidPhoneMapping(userId, realPhone, 'index_msg_resolve');
                }
            } catch (e) { }

            const targetState = userStates.get(userId);
            if (targetState && typeof targetState === 'object') {
                targetState.realPhone = realPhone;
                userStates.set(userId, targetState);
            }
        }
    }

    // Asegurar que el estado tenga guardado el chatJid original para envíos directos sin LID mismatch
    const originalChatJid = firstMsg.fromMe && firstMsg.to ? firstMsg.to : firstMsg.from;
    let rawState = userStates.get(userId);
    if (rawState && typeof rawState === 'object') {
        rawState.chatJid = originalChatJid;
        userStates.set(userId, rawState);
    } else if (!rawState) {
        userStates.set(userId, { chatJid: originalChatJid });
    }

    // --- MUTE ABSOLUTO PROVEEDORES ---
    if (realPhone.includes('3027892534') || realPhone.includes('3027892574')) {
        if (realPhone.includes('3027892574') && !firstMsg.fromMe) {
            const { handleNetProviderReply } = require('./services/providerEscalationService');
            handleNetProviderReply({
                client,
                message: message || firstMsg,
                text: combinedBody || (message && message.body) || (firstMsg && firstMsg.body) || '',
                resolveJidForPhone,
                adminGroupId: GROUP_ID
            }).catch(err => console.error('[ProviderEscalation Net Reply] Error:', err.message));
        }
        console.log(`[Mute] Chat con proveedor @${realPhone} ignorado.`);
        return;
    }

    let rawPushName = contact ? (contact.name || contact.pushname) : null;
    let foundName = null;
    if (rawPushName && typeof rawPushName === 'string') {
        const cleanName = rawPushName.trim();
        if (cleanName.length >= 2 && /[a-zA-ZáéíóúÁÉÍÓÚñÑ]/.test(cleanName) && !/^[\.\-_,\s\d*~+!#%&/()=?]+$/.test(cleanName)) {
            foundName = cleanName;
        }
    }
    if (!foundName) {
        try {
            const { searchContactByPhone } = require('./googleContactsService');
            foundName = await searchContactByPhone(realPhone || userId).catch(() => null);
        } catch (err) {
            console.warn('[Google Contacts Bypass] Error al buscar contacto:', err.message);
        }

        // Fallback: buscar nombre en userStates o en la tabla customers de MariaDB
        if (!foundName) {
            const memState = userStates.get(userId) || (realPhone ? userStates.get(`${realPhone}@c.us`) : null);
            if (memState && memState.nombre && memState.nombre !== 'Cliente') {
                foundName = memState.nombre;
            }
        }
        if (!foundName && realPhone) {
            try {
                const { pool } = require('./database');
                const cleanDigits = String(realPhone).replace(/\D/g, '');
                if (cleanDigits.length >= 10) {
                    const [custRows] = await pool.query(
                        'SELECT fullname FROM customers WHERE phone = ? OR RIGHT(phone, 10) = ? LIMIT 1',
                        [cleanDigits, cleanDigits.slice(-10)]
                    );
                    if (custRows && custRows.length > 0 && custRows[0].fullname) {
                        foundName = custRows[0].fullname;
                    }
                }
            } catch (dbErr) {
                console.warn('[Database] Error buscando nombre en customers:', dbErr.message);
            }
        }

        // Si aún no hay nombre, buscar en la base de datos de Excel por el número
        if (!foundName) {
            const { getAccountsByPhone } = require('./apiService');
            const userAccounts = await getAccountsByPhone(realPhone);
            if (userAccounts && userAccounts.length > 0) {
                foundName = userAccounts[0].Nombre || userAccounts[0].nombre;
            }
        }
    }

    // RESOLUCIÓN LID POR NOMBRE: Si el número es un LID (>12 dígitos) y tenemos nombre completo (>=2 palabras), buscar en BD sin colisionar con otro @lid ya vinculado
    if (foundName && foundName.trim().split(/\s+/).length >= 2 && (userId.includes('@lid') || (realPhone && realPhone.length > 12))) {
        try {
            const { getAccountsByPhone } = require('./apiService');
            let userAccounts = await getAccountsByPhone(realPhone, foundName);
            const lidPlatformsSupported = [
                'netflix', 'disney', 'claude', 'claucode', 'claudecode', 'cloud', 'max', 'hbo', 'prime', 'amazon',
                'gpt', 'chatgpt', 'openai', 'youtube', 'spotify', 'paramount', 'apple', 'canva',
                'crunchyroll', 'vix', 'gamma', 'microsoft', 'platzi'
            ];
            const lidLowerBody = String(combinedBody || (message && message.body) || '').toLowerCase();
            const requestedPlatCheck = lidPlatformsSupported.find(p => lidLowerBody.includes(p));
            if (requestedPlatCheck) {
                const normalizedPlatCheck = (requestedPlatCheck === 'claucode' || requestedPlatCheck === 'claudecode' || requestedPlatCheck === 'cloud') ? 'claude' : ((requestedPlatCheck === 'openai' || requestedPlatCheck === 'chatgpt') ? 'gpt' : requestedPlatCheck);
                const hasPlatInCache = userAccounts.some(a => (a.Streaming || '').toLowerCase().includes(normalizedPlatCheck));
                if (!hasPlatInCache) {
                    userAccounts = await getAccountsByPhone(realPhone, foundName, true);
                }
            }
            if (userAccounts && userAccounts.length > 0) {
                const candidateTails = new Set();
                let candidateFullPhone = '';
                for (const acc of userAccounts) {
                    const p = (acc.numero || acc.Numero || acc.whatsapp || acc.WhatsApp || '').toString().replace(/\D/g, '');
                    if (p.length >= 10 && p.length <= 13) {
                        candidateTails.add(p.slice(-10));
                        if (!candidateFullPhone) candidateFullPhone = p;
                    }
                }
                if (candidateTails.size === 1 && candidateFullPhone) {
                    const { pool } = require('./database');
                    const tail = Array.from(candidateTails)[0];
                    const [existingLidRows] = await pool.query(
                        `SELECT chat_id FROM chats WHERE customer_phone LIKE ? AND chat_id LIKE '%@lid' AND chat_id != ? LIMIT 1`,
                        [`%${tail}`, userId]
                    );
                    if (existingLidRows && existingLidRows.length > 0) {
                        console.warn(`[LID Resolution] ⚠️ Bloqueada colisión por nombre "${foundName}": ${candidateFullPhone} ya pertenece a ${existingLidRows[0].chat_id} (no se asigna a ${userId}).`);
                    } else {
                        realPhone = candidateFullPhone;
                        console.log(`[LID Resolution by Name/Sheet] @${userId} resuelto a teléfono real ${realPhone} (${foundName})`);
                        try {
                            await pool.query(
                                'UPDATE chats SET customer_phone = ? WHERE chat_id = ?',
                                [realPhone, userId]
                            );
                        } catch (e) { }
                    }
                } else if (candidateTails.size > 1) {
                    console.warn(`[LID Resolution] ⚠️ Nombre "${foundName}" coincide con múltiples teléfonos (${candidateTails.size}); omitiendo vinculación automática para ${userId}.`);
                }
            }
        } catch (e) {
            console.warn('[LID Resolution] Error:', e.message);
        }
    }


    // 2. ESTADO ACTUAL (Sincronizado entre LID y número de teléfono real)
    const cleanPhoneJid = realPhone ? (realPhone + '@c.us') : userId.split('@')[0].split(':')[0].replace(/\D/g, '') + '@c.us';
    const stateByUserId = userStates.get(userId);
    const stateByPhone = cleanPhoneJid ? userStates.get(cleanPhoneJid) : null;
    const stateByRawPhone = realPhone ? userStates.get(realPhone) : null;

    // Priorizar el estado que tenga intervención humana activa si existe
    let currentStateData = stateByUserId || stateByPhone || stateByRawPhone;
    if (currentStateData && (currentStateData.state === 'waiting_human' || currentStateData.state === 'awaiting_support_details')) {
        const lastTime = currentStateData.lastHumanInteraction || currentStateData.timestamp || currentStateData.waitingTimestamp || 0;
        const ageHours = lastTime ? (Date.now() - lastTime) / (1000 * 3600) : 999;
        if (ageHours > 1.5) {
            console.log(`[Auto-Expire Synced] Limpiado estado de espera humano antiguo (${ageHours.toFixed(1)}h) para @${userId} / @${cleanPhoneJid}.`);
            userStates.delete(userId);
            if (cleanPhoneJid) userStates.delete(cleanPhoneJid);
            if (realPhone) userStates.delete(realPhone);
            currentStateData = null;
        }
    }

    const interactiveActiveStates = [
        'awaiting_code_account_selection',
        'selecting_plans',
        'selecting_subscription_type',
        'awaiting_payment_method',
        'awaiting_payment_confirmation',
        'awaiting_netflix_operator_post_payment',
        'awaiting_payment_renewal_confirmation',
        'awaiting_payment_multi_renewal_confirmation',
        'awaiting_payment_multi_renewal_selection',
        'awaiting_payment_autofill_confirmation',
        'awaiting_churn_account_selection',
        'awaiting_churn_reason'
    ];

    const getInteractiveStateTTL = (st) => {
        if (!st) return 4;
        if (st.state === 'awaiting_payment_confirmation' && (st.isRenewal || Number(st.total) > 0 || message.hasMedia)) {
            return 48;
        }
        return 4;
    };

    // Limpiar estados interactivos/pago obsoletos (> 4 horas, o > 48 horas si es cobro/renovación)
    for (const candState of [stateByUserId, stateByPhone, stateByRawPhone]) {
        if (candState && interactiveActiveStates.includes(candState.state)) {
            const lastTime = candState.timestamp || candState.lastMessageTime || 0;
            const ageHours = lastTime ? (Date.now() - lastTime) / (1000 * 3600) : 999;
            const maxTtl = getInteractiveStateTTL(candState);
            if (ageHours > maxTtl) {
                console.log(`[Auto-Expire Synced] Limpiado estado interactivo/pago antiguo (${candState.state}, ${ageHours.toFixed(1)}h) para @${userId} / @${cleanPhoneJid}.`);
                userStates.delete(userId);
                if (cleanPhoneJid) userStates.delete(cleanPhoneJid);
                if (realPhone) userStates.delete(realPhone);
            }
        }
    }

    const latestValidationTs = Math.max(
        (stateByUserId && stateByUserId.lastPaymentValidated) || 0,
        (stateByPhone && stateByPhone.lastPaymentValidated) || 0,
        (stateByRawPhone && stateByRawPhone.lastPaymentValidated) || 0
    );
    const activeInteractiveState = [stateByUserId, stateByPhone, stateByRawPhone].find(s => {
        if (!s || !interactiveActiveStates.includes(s.state)) return false;
        const lastTime = s.timestamp || s.lastMessageTime || 0;
        if (latestValidationTs && lastTime && latestValidationTs >= lastTime) return false;
        const ageHours = lastTime ? (Date.now() - lastTime) / (1000 * 3600) : 999;
        return ageHours <= getInteractiveStateTTL(s);
    });

    if (activeInteractiveState) {
        currentStateData = activeInteractiveState;
        userStates.set(userId, { ...activeInteractiveState, chatJid: userId });
        if (cleanPhoneJid) userStates.set(cleanPhoneJid, { ...activeInteractiveState, chatJid: userId });
        if (realPhone) userStates.set(realPhone, { ...activeInteractiveState, chatJid: userId });
    } else if (currentStateData) {
        if (stateByPhone && stateByPhone.state === 'waiting_human' && (!stateByUserId || !interactiveActiveStates.includes(stateByUserId.state))) {
            currentStateData = stateByPhone;
            userStates.set(userId, { ...stateByPhone, chatJid: userId });
        } else if (stateByUserId && stateByUserId.state === 'waiting_human' && cleanPhoneJid && (!stateByPhone || !interactiveActiveStates.includes(stateByPhone.state))) {
            currentStateData = stateByUserId;
            userStates.set(cleanPhoneJid, { ...stateByUserId, chatJid: userId });
        }
    }

    let currentState = undefined;
    if (currentStateData && typeof currentStateData === 'object') {
        currentState = currentStateData.state;
    }

    // --- ANTI-AUTO-CONTESTAR (Loop Protection) ---
    // Si el mensaje contiene el emoji del bot (🤖), es una respuesta automática.
    // Ignoramos COMPLETAMENTE para no entrar en bucles de autocontestación.
    if (message.body && message.body.includes('🤖')) {
        console.log(`[Auto] Ignorando mensaje automático (🤖) para @${userId.replace('@c.us', '')}`);
        return;
    }

    // --- FILTRO DE MENSAJES PROPIOS (ADMIN) ---
    const cleanBodyText = message.body ? message.body.trim() : "";
    const isAdminCommand = cleanBodyText.toLowerCase().startsWith("@bot ");
    const hasBotMention = cleanBodyText.toLowerCase().includes("@bot");

    if (message.fromMe) {
        // Excepción: Permitir comandos de @bot para el admin dashboard
        if (isAdminCommand || cleanBodyText.toLowerCase() === "@bot" || hasBotMention) {
            console.log(`[Admin] Comando o mención detectada de la propia cuenta: ${cleanBodyText}`);
            // Reactivar si estaba en waiting_human
            if (currentState === 'waiting_human' && !isAdminGroupChat && !hasPendingCobrosConfirmation && !message.body?.toLowerCase().includes('@bot')) {
                console.log(`[BOT MUTE] Reactivado por comando administrativo @bot.`);
                userStates.delete(userId);
                if (cleanPhoneJid) userStates.delete(cleanPhoneJid);
                currentState = undefined;
            }
            if (!isAdminCommand) return; // Si fue una mención para reactivar el chat con cliente, ignorar para la IA.
        } else {
            // Si el chat fue resuelto recientemente (últimas 4 horas) y el cliente no ha enviado un nuevo mensaje,
            // un mensaje saliente del asesor (despedida, confirmación) NO debe revivir el ticket como 'waiting_human'.
            const isRecentlyResolved = currentState === 'resolved' || 
                (currentStateData && currentStateData.state === 'resolved') ||
                (currentStateData && currentStateData.resolvedAt && (Date.now() - currentStateData.resolvedAt < 4 * 3600 * 1000));

            if (isRecentlyResolved) {
                console.log(`[BOT MUTE] Mensaje saliente de asesor para chat resuelto recientemente (${userId}). Manteniendo estado 'resolved'.`);
                if (currentStateData && typeof currentStateData === 'object') {
                    currentStateData.lastHumanInteraction = Date.now();
                    currentStateData.state = 'resolved';
                    userStates.set(userId, currentStateData);
                    if (cleanPhoneJid && cleanPhoneJid !== userId) {
                        userStates.set(cleanPhoneJid, currentStateData);
                    }
                }
                return;
            }

            if (currentState !== 'waiting_human') {
                console.log(`[BOT MUTE] Detectada intervención manual para ${userId}. Silenciando bot.`);
            }
            const existingData = typeof currentStateData === 'object' ? currentStateData : {};
            const preservedWaitingSince = existingData.clientWaitingSince || (
                !existingData.agent && existingData.lastMessageTime && !String(existingData.lastMessage || '').startsWith('🤖')
                    ? existingData.lastMessageTime
                    : null
            );
            const muteObj = {
                ...existingData,
                state: 'waiting_human',
                nombre: foundName,
                waitingCount: 0,
                claimedAt: resolveClaimedTimestamp(existingData),
                lastHumanInteraction: Date.now(),
                waiting_human_mode: 'advisor',
                clientWaitingSince: preservedWaitingSince,
                chatJid: userId,
                realPhone: realPhone
            };
            userStates.set(userId, muteObj);
            if (cleanPhoneJid && cleanPhoneJid !== userId) {
                userStates.set(cleanPhoneJid, muteObj);
            }
            return;
        }
    }

    // Ignorar mensajes vacíos (sin texto ni archivos multimedia en todo el lote) para evitar clasificar intenciones inexistentes y responder spam
    const hasText = (combinedBody && combinedBody.trim() !== "") || (message.body && message.body.trim() !== "");
    if (!hasText && !isMedia && !message.hasMedia) {
        console.log(`[Ignorado] Mensaje vacío (sin texto ni multimedia) de ${userId}.`);
        return;
    }

    console.log(`[DEBUG] Procesando mensaje de: ${userId} Contenido: ${message.body || "[Sin texto]"}`);

    // Ignorar stickers, reacciones, y estados
    if (message.type === 'sticker' || message.type === 'reaction' || message.isStatus) {
        console.log(`[Ignorado] Mensaje tipo ${message.type} de ${userId}.`);
        return;
    }

    // Ignorar mensajes que son exclusivamente emojis (pero PERMITIMOS números, letras y lotes con multimedia)
    const textForEmojiCheck = (combinedBody && combinedBody.trim() !== "") ? combinedBody.trim() : cleanBodyText;
    const isEmojiOnly = /^[\p{Emoji}\s]+$/u.test(textForEmojiCheck);
    const hasAlphaNumeric = /[a-zA-Z0-9]/.test(textForEmojiCheck);

    if (!isMedia && !message.hasMedia && isEmojiOnly && !hasAlphaNumeric) {
        console.log(`[Ignorado] Mensaje solo contiene emojis de ${userId}.`);
        return;
    }

    // Marcar chat como leído para limpiar notificaciones y bucles de atendido
    try {
        if (!message.fromMe) {
            const chat = await Promise.race([
                message.getChat(),
                new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout getChat')), 8000))
            ]);
            if (chat && chat.unreadCount > 0) {
                await Promise.race([
                    chat.sendSeen(),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout sendSeen')), 8000))
                ]);
            }
        }
    } catch (err) { }

    // Sincronizar con Google Contacts si tenemos un nombre válido y es un chat individual
    const isLidPhone = realPhone.length > 12 || (!realPhone.startsWith('57') && realPhone.length > 10);
    if (!message.fromMe && foundName && !realPhone.includes(ADMIN_RAW_PHONE) && !userId.includes('@g.us') && !isLidPhone) {
        try {
            const { addNewContact } = require('./googleContactsService');
            await addNewContact(foundName, realPhone).catch(() => null);
        } catch (e) {
            console.warn('[Google Contacts Bypass] Error agregando contacto, omitiendo:', e.message);
        }

        try {
            const { pool } = require('./database');
            await pool.query(
                `INSERT INTO customers (phone, fullname) VALUES (?, ?)
                 ON DUPLICATE KEY UPDATE fullname = VALUES(fullname)`,
                [realPhone, foundName]
            );
            console.log(`[Database] Cliente ${foundName} guardado/actualizado en la base de datos.`);
        } catch (dbErr) {
            console.error("[Database] Error al guardar cliente en BD:", dbErr.message);
        }
    }

    // --- DEMO LEAD WHATSAPP TRIAL INTERCEPTOR ---
    try {
        const cleanSender = (realPhone || userId.replace(/\D/g, '')).trim();
        if (cleanSender && !userId.includes('@g.us')) {
            const leadsFile = path.join(__dirname, 'demo_leads.json');
            if (fs.existsSync(leadsFile)) {
                let leads = [];
                try { leads = JSON.parse(fs.readFileSync(leadsFile, 'utf8')); } catch (e) { leads = []; }
                const leadIndex = leads.findIndex(l => {
                    const lp = String(l.phone || '').replace(/\D/g, '');
                    return lp === cleanSender || cleanSender.endsWith(lp) || lp.endsWith(cleanSender);
                });

                if (leadIndex !== -1 && leads[leadIndex].remaining > 0) {
                    const lead = leads[leadIndex];
                    const DEMO_TTL_MS = 2 * 60 * 60 * 1000; // 2 horas de vigencia máxima
                    const lastUpdateMs = new Date(lead.updatedAt || lead.createdAt || 0).getTime();
                    const isExpired = !lastUpdateMs || (Date.now() - lastUpdateMs > DEMO_TTL_MS);

                    const lowerMsg = String(message.body || '').toLowerCase();
                    const streamingOrSupportRegex = /\b(netflix|disney|max|hbo|prime|amazon|spotify|youtube|crunchyroll|paramount|vix|chatgpt|gpt|canva|usuario|contraseñ|contrasen|clave|correo|credencial|codigo|código|pin|pantalla|perfil|hogar|pago|renovar|cuenta|acceso|servicio)\b/i;
                    const hasBusinessIntent = streamingOrSupportRegex.test(lowerMsg);

                    let isExistingStreamingClient = false;
                    if (!isExpired && !hasBusinessIntent) {
                        try {
                            const clientAccounts = await getAccountsByPhone(cleanSender);
                            if (Array.isArray(clientAccounts) && clientAccounts.length > 0) {
                                isExistingStreamingClient = true;
                            }
                        } catch (accErr) {}
                    }

                    if (isExpired || hasBusinessIntent || isExistingStreamingClient || cleanSender.includes('3107946794')) {
                        console.log(`[Bot Demo WhatsApp] ⏭️ Omitiendo y desactivando demo para ${lead.phone} (expirado=${isExpired}, intentNegocio=${hasBusinessIntent}, clienteActivo=${isExistingStreamingClient}). Continuando flujo normal de Sheerit.`);
                        lead.remaining = 0;
                        lead.updatedAt = new Date().toISOString();
                        leads[leadIndex] = lead;
                        fs.writeFileSync(leadsFile, JSON.stringify(leads, null, 2), 'utf8');
                    } else {
                        console.log(`[Bot Demo WhatsApp] 🤖 Mensaje de lead ${lead.phone} (${lead.botName}): "${message.body}". Créditos restantes: ${lead.remaining}`);

                        const { callDeepSeek } = require('./aiService');
                        const systemInstruction = `Eres el bot de WhatsApp configurado para la prueba gratuita de "${lead.botName}".
Tipo de bot: ${lead.botType}.
Instrucciones del negocio / usuario:
"${lead.instructions}"
REGLAS:
1. Responde de forma muy natural, corta y directa (máximo 2 a 3 líneas).
2. Si es negocio, atiende dudas, da precios y sé muy cordial.
3. No salgas del personaje.`;

                        let reply = null;
                        try {
                            reply = await Promise.race([
                                callDeepSeek(`Cliente: ${message.body}\nBot:`, systemInstruction, false),
                                new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout DeepSeek/IA')), 8500))
                            ]);
                        } catch (e) {
                            reply = `¡Hola! Con gusto te colaboro en ${lead.botName}. ¿En qué producto o servicio te gustaría que te asesoremos hoy?`;
                        }

                        lead.remaining = Math.max(0, lead.remaining - 1);
                        lead.lastMessage = message.body;
                        lead.updatedAt = new Date().toISOString();
                        leads[leadIndex] = lead;
                        fs.writeFileSync(leadsFile, JSON.stringify(leads, null, 2), 'utf8');

                        let finalReply = reply ? reply.trim() : "¡Hola! Estoy listo para ayudarte.";
                        if (lead.remaining === 0) {
                            finalReply += `\n\n🎉 *¡Has completado tus 20 mensajes de prueba gratuita!*\n\nTu bot está listo para trabajar 24/7 en tu propio número oficial por solo *$10.000 COP al mes*.\n\nPuedes activarlo y generar tu código QR aquí: https://sheerit.co/servicios?phone=${lead.phone}&vincular=whatsapp o respondiendo a este chat.`;
                        } else {
                            finalReply += `\n\n_(Te quedan ${lead.remaining} msgs de prueba gratis)_`;
                        }

                        await message.reply(finalReply);
                        return;
                    }
                }
            }
        }
    } catch (demoErr) {
        console.error("[Bot Demo WhatsApp] Error en interceptor de lead:", demoErr.message);
    }

    // --- INTERCEPTOR SOPORTE TÉCNICO CLAUDE PERSONAL → CLI NEON (nice -n 10) ---
    if (!message.fromMe && !userId.includes('@g.us') && !isFromAdmin) {
        try {
            const {
                findActiveClaudePersonalUserByPhone,
                isClaudePersonalTechnicalError,
                dispatchClaudeIncidentToNeonCli
            } = require('./services/claudeSupportAutoCliService');
            const candidateText = (combinedBody || message.body || '').trim();
            if (candidateText && isClaudePersonalTechnicalError(candidateText)) {
                const claudeUser = await findActiveClaudePersonalUserByPhone(realPhone || userId);
                if (claudeUser) {
                    console.log(`[ClaudeAutoCLI] 🛠️ Reporte técnico detectado de cliente Claude Personal ${claudeUser.display_name} (${realPhone || userId}). Enviando a CLI Neon...`);
                    const recentHist = await getChatHistoryText(message, 8).catch(() => '');
                    await dispatchClaudeIncidentToNeonCli({
                        claudeUser,
                        phone: realPhone || userId.replace(/@.*/, ''),
                        chatId: originalChatJid || userId,
                        messageText: candidateText,
                        recentHistory: recentHist,
                        client,
                        adminGroupId: GROUP_ID
                    });
                    return;
                }
            }
        } catch (claudeAutoErr) {
            console.error('[ClaudeAutoCLI] Error en interceptor:', claudeAutoErr.message);
        }
    }


    // --- IDENTIFICADOR DE ESTADO INICIAL ---
    if (currentStateData && typeof currentStateData === 'object') {
        currentState = currentStateData.state;
    }

    // --- DETECCIÓN DIRECTA DE ASESOR HUMANO EN EL HISTORIAL DEL CHAT (ANTI-INTERRUPCIÓN) ---
    // Si un asesor humano habló en el chat en los últimos 45 minutos (sin emoji 🤖), verificar antes de silenciar
    let hasRecentHuman = false;
    let lastHumanAdvisorTimestamp = 0;
    try {
        const chat = await Promise.race([
            message.getChat().catch(() => null),
            new Promise((resolve) => setTimeout(() => resolve(null), 8000))
        ]);
        if (chat) {
            const recentMsgs = await Promise.race([
                chat.fetchMessages({ limit: 8 }).catch(() => []),
                new Promise((resolve) => setTimeout(() => resolve([]), 8000))
            ]);
            const nowSec = Math.floor(Date.now() / 1000);
            for (const m of recentMsgs) {
                if (m.fromMe && m.body && !m.body.includes('🤖') && !isAutomatedOrBroadcastMessage(m)) {
                    const ageMinutes = (nowSec - m.timestamp) / 60;
                    if (ageMinutes <= 45) {
                        hasRecentHuman = true;
                        lastHumanAdvisorTimestamp = m.timestamp * 1000;
                        break;
                    }
                }
            }
        }
    } catch (e) { }

    async function sendPaymentMethodDetails(msgObj, targetUserId, preferredMethod = null) {
        const text =
            `🤖 *Medios de Pago Oficiales Sheerit*\n\n` +
            `🔑 *Llave Bre-V (Nequi / Daviplata / Bancos - Entrega inmediata ⚡):* \`0087387259\`\n\n` +
            `Una vez realices la transferencia, envíame la captura del comprobante por este mismo chat para validar tu pago de inmediato. 🙌`;
        await msgObj.reply(text);
    }

    // 0. BYPASS UNIVERSAL DE COMPROBANTE DE PAGO:
    // Si el cliente envía una imagen de comprobante bancario (ej: respondiendo a un cobro de corte manual de asesor),
    // el bot NUNCA debe silenciarse. Debe validar y procesar el pago de inmediato.
    const isAllowedReceiptMsg = (m) => m && !['video', 'ptt', 'audio', 'sticker'].includes(m.type) && (m.type === 'image' || m.type === 'document' || m.hasMedia);
    let receiptMediaMessage = (isMedia || message.hasMedia)
        ? (effectiveMessages.find(m => isAllowedReceiptMsg(m)) || (isAllowedReceiptMsg(message) ? message : null))
        : null;
    if (!receiptMediaMessage && message.hasQuotedMsg && /^[?¿!¡\s\-_.,*#@]+$/.test((message.body || '').trim())) {
        try {
            const quotedMsg = await message.getQuotedMessage();
            if (isAllowedReceiptMsg(quotedMsg)) {
                receiptMediaMessage = quotedMsg;
            }
        } catch (_) {}
    }
    if (receiptMediaMessage) {
        try {
            const media = await downloadMediaWithRetry(receiptMediaMessage);
            if (media && media.data && media.mimetype) {
                const cleanMime = media.mimetype.split(';')[0].trim().toLowerCase();
                const isExcludedType = ['video', 'ptt', 'audio', 'sticker'].includes(receiptMediaMessage.type);
                const isAllowedReceiptMime = cleanMime.startsWith('image/') || cleanMime === 'application/pdf';
                if (!isExcludedType && isAllowedReceiptMime) {
                    const { isPaymentReceipt } = require('./aiService');
                    const hist = await getChatHistoryText(message, 10);
                    const singleMediaObj = { data: media.data, mimeType: cleanMime };
                    const check = await isPaymentReceipt(singleMediaObj, hist);
                    if (check && check.isReceipt) {
                        const curState = (currentStateData && typeof currentStateData === 'object') ? { ...currentStateData } : {};
                        const isKnownStreamingInferred = /netflix|gpt|chatgpt|amazon|prime|disney|spotify|max|hbo|youtube|canva|crunchyroll|paramount|vix|claude|plex|iptv|apple|capcut|office|microsoft/i.test(String(check.inferredPlatform || ''));
                        const hasBillingNotice = /aviso de cobro/i.test(hist || '');
                        const clientOnlyHist = String(hist || '')
                            .split('\n')
                            .filter(l => !/^\s*(bot|asistente|sheerit|t[uú]|yo)\s*:/i.test(l))
                            .join('\n');
                        const isCustomServiceHist = !isKnownStreamingInferred && !hasBillingNotice &&
                            /\b(bot\s+de\s+whatsapp|bot\s+con\s+ia|bot\s+studio|mi-bot|eleven\s*labs|elevenlabs|desarrollo\s+de\s+software|retailer\s+os|webhook|mensajes\s+del\s+bot)\b/i.test(clientOnlyHist);

                        if (isCustomServiceHist) {
                            console.log(`[Payment Receipt Universal Bypass] ⚠️ Comprobante (${check.amount || 'N/A'}) recibido para servicio personalizado (@${userId}). Escalando a asesor.`);
                            try {
                                const groupChat = await client.getChatById(GROUP_ID);
                                if (groupChat) {
                                    const { MessageMedia } = require('whatsapp-web.js');
                                    const mediaToForward = new MessageMedia(singleMediaObj.mimeType || 'image/jpeg', singleMediaObj.data);
                                    const alertText = `📸 *COMPROBANTE EN SERVICIO PERSONALIZADO* (@${userId.replace(/@.*/, '')})\n` +
                                        `Monto OCR: ${check.amount || '?'}\n` +
                                        `Banco: ${check.bank || 'Desconocido'}\n` +
                                        `⚠️ No se auto-validó como streaming porque el cliente viene cotizando desarrollo/servicio personalizado.`;
                                    await groupChat.sendMessage(mediaToForward, { caption: alertText }).catch(() => groupChat.sendMessage(alertText));
                                }
                            } catch (e) { }
                            await message.reply('🤖 ¡Recibimos tu comprobante! Un asesor ya está validando tu pago y te confirma en unos minutos. 🙌').catch(() => {});
                            const holdState = { ...curState, state: 'waiting_human', waiting_human_mode: 'advisor', lastPaymentReceiptAt: Date.now() };
                            userStates.set(userId, holdState);
                            if (cleanPhoneJid) userStates.set(cleanPhoneJid, holdState);
                            await applyLabelToChat(userId, client, ['pago', 'revisión', 'manual']).catch(() => {});
                            return;
                        }

                        console.log(`[Payment Receipt Universal Bypass] 💳 Comprobante de pago detectado para @${userId} (${check.amount || 'N/A'}). Saltando bloqueo de asesor humano.`);
                        const receiptContextText = `${combinedBody || ''} ${message.body || ''} ${hist || ''}`.toLowerCase();
                        const monthsMatch = receiptContextText.match(/\b(\d{1,2})\s*mes(?:es)?\b/i);
                        if (monthsMatch) {
                            const parsedM = parseInt(monthsMatch[1], 10);
                            if (parsedM >= 2 && parsedM <= 12) curState.durationMonths = parsedM;
                        }
                        const hasThirdPartyIndicators = /(?:correo\s*:|contrase[nñ]a\s*:|perfil\s*:|\bes\s+de\s+[a-záéíóúñ]+|\bpara\s+otra\s+persona\b)/i.test(receiptContextText);
                        if (hasThirdPartyIndicators) curState.thirdPartyAccount = true;
                        if (check.inferredPlatform) curState.explicitPlatformFromText = check.inferredPlatform;
                        curState.lastMessage = receiptContextText;
                        if (/\b(otra\s+cuenta|cuenta\s+nueva|cuenta\s+adicional|nueva\s+cuenta|la\s+otra\s+cuenta|quiero\s+comprar)\b/i.test(receiptContextText)) {
                            curState.isMixedPaymentIntent = true;
                        }
                        if (!curState.items || curState.items.length === 0 || !curState.isRenewal) {
                            try {
                                const { getAccountsByPhone } = require('./apiService');
                                const lookupPhone = curState.realPhone || realPhone || cleanPhoneJid || userId;
                                const inferred = (check.inferredPlatform || '').toLowerCase().trim();
                                const inferredTokens = inferred
                                    .split(/[,+/]|\s+y\s+/i)
                                    .map(t => t.trim())
                                    .filter(Boolean);
                                const histLower = (hist || '').toLowerCase();
                                const isExplicitAdditionalNew = /\b(otra\s+cuenta|cuenta\s+nueva|cuenta\s+adicional|nueva\s+cuenta|para\s+otra\s+persona|volver\s+a\s+comprar|comprar\s+de\s+nuevo|me\s+la\s+cortaron|cuenta\s+cortada)\b/i.test(histLower) && !/\b(renovar|renovaci[oó]n)\b/i.test(histLower);
                                const activeAccounts = !isExplicitAdditionalNew ? await getAccountsByPhone(lookupPhone) : [];
                                let matchedRenewalAccounts = [];
                                if (Array.isArray(activeAccounts) && activeAccounts.length > 0) {
                                    matchedRenewalAccounts = activeAccounts.filter(acc => {
                                        const stName = (acc.Streaming || '').toLowerCase().trim();
                                        if (!stName) return false;
                                        if (inferredTokens.length > 0) {
                                            return inferredTokens.some(tok => {
                                                const tokBase = tok.split(/[\s+(]/)[0].replace(/[^a-z0-9]/g, '');
                                                return stName.includes(tok) || tok.includes(stName) || (tokBase.length >= 3 && stName.includes(tokBase));
                                            });
                                        }
                                        const baseWord = stName.split(/[\s+(]/)[0].replace(/[^a-z0-9]/g, '');
                                        return baseWord.length >= 3 && histLower.includes(baseWord);
                                    });
                                }
                                if (matchedRenewalAccounts.length > 0) {
                                    const { getPlatformPriceFromExcel } = require('./billingService');
                                    const { getPlatformKnowledge } = require('./apiService');
                                    const catalogPlatforms = await getPlatformKnowledge().catch(() => []);
                                    const ocrAmt = Number(check.amount) || 0;
                                    const matchedSum = matchedRenewalAccounts.reduce((sum, acc) => sum + (Number(getPlatformPriceFromExcel(acc, catalogPlatforms)) || 0), 0);
                                    if (Array.isArray(activeAccounts) && activeAccounts.length > matchedRenewalAccounts.length && ocrAmt > matchedSum + 2500) {
                                        const allSum = activeAccounts.reduce((sum, acc) => sum + (Number(getPlatformPriceFromExcel(acc, catalogPlatforms)) || 0), 0);
                                        const allSumDisc = Math.max(0, allSum - ((activeAccounts.length - 1) * 1000));
                                        const negotiatedMatchesOcr = Number(curState.total) > 0 && Math.abs(Number(curState.total) - ocrAmt) <= 2000;
                                        if (Math.abs(allSum - ocrAmt) <= 2500 || Math.abs(allSumDisc - ocrAmt) <= 2500 || negotiatedMatchesOcr) {
                                            matchedRenewalAccounts = activeAccounts;
                                        }
                                    }
                                    if (matchedRenewalAccounts.length > 1 && ocrAmt > 0) {
                                        const sumAllMatched = matchedRenewalAccounts.reduce((sum, acc) => sum + (Number(getPlatformPriceFromExcel(acc, catalogPlatforms)) || 0), 0);
                                        const sumAllMatchedDisc = Math.max(0, sumAllMatched - ((matchedRenewalAccounts.length - 1) * 1000));
                                        const negotiatedMatches = Number(curState.total) > 0 && Math.abs(Number(curState.total) - ocrAmt) <= 2000;
                                        if (Math.abs(sumAllMatched - ocrAmt) > 1500 && Math.abs(sumAllMatchedDisc - ocrAmt) > 2500 && !negotiatedMatches) {
                                            const exactAcc = matchedRenewalAccounts.find(acc => {
                                                const p = Number(getPlatformPriceFromExcel(acc, catalogPlatforms)) || 0;
                                                const rawIng = parseFloat(acc['Ingreso Mensual2'] || acc['ingreso mensual'] || acc.precio || 0) || 0;
                                                return (p > 0 && Math.abs(p - ocrAmt) <= 2000) || (rawIng > 0 && Math.abs(rawIng - ocrAmt) <= 2000);
                                            });
                                            if (exactAcc) matchedRenewalAccounts = [exactAcc];
                                        }
                                    }
                                    const calculatedRenewalTotal = matchedRenewalAccounts.reduce((sum, acc) => sum + (Number(getPlatformPriceFromExcel(acc, catalogPlatforms)) || 0), 0);
                                    const preservedTotal = (Number(curState.total) > 0 && ocrAmt > 0 && Math.abs(Number(curState.total) - ocrAmt) <= 2000) ? Number(curState.total) : 0;
                                    curState.isRenewal = true;
                                    curState.items = matchedRenewalAccounts;
                                    curState.total = preservedTotal || (calculatedRenewalTotal > 0 ? calculatedRenewalTotal : (curState.total || 0));
                                    curState.realPhone = curState.realPhone || realPhone || String(lookupPhone).replace(/\D/g, '');
                                    console.log(`[Payment Receipt Universal Bypass] 🔄 Contexto de renovación reconstruido desde Excel para @${userId}: ${matchedRenewalAccounts.map(a => a.Streaming).join(', ')} (Total esperado: ${curState.total})`);
                                } else if (check.inferredPlatform && (!curState.items || curState.items.length === 0)) {
                                    const { getPlatformKnowledge } = require('./apiService');
                                    const catalogPlatforms = await getPlatformKnowledge().catch(() => []);
                                    const inferredLower = String(check.inferredPlatform || '').toLowerCase().trim();
                                    const matchedPlat = (catalogPlatforms || []).find(p => {
                                        const pName = String(p.name || '').toLowerCase().trim();
                                        return pName && (pName === inferredLower || pName.includes(inferredLower) || inferredLower.includes(pName));
                                    });
                                    let inferredPrice = 0;
                                    let matchedPlan = null;
                                    if (matchedPlat) {
                                        if (Array.isArray(matchedPlat.plans) && matchedPlat.plans.length > 0) {
                                            const ocrAmt = Number(check.amount) || 0;
                                            matchedPlan = matchedPlat.plans.find(pl => Number(pl.price) === ocrAmt) || null;
                                            inferredPrice = matchedPlan ? Number(matchedPlan.price) : (Number(matchedPlat.plans[0].price) || Number(matchedPlat.price) || 0);
                                        } else {
                                            inferredPrice = Number(matchedPlat.price) || 0;
                                        }
                                    }
                                    const itemName = matchedPlat
                                        ? (matchedPlan && matchedPlan.name && !String(matchedPlat.name).toLowerCase().includes(String(matchedPlan.name).toLowerCase()) ? `${matchedPlat.name} - ${matchedPlan.name}` : matchedPlat.name)
                                        : check.inferredPlatform;
                                    const durationMult = (Number(curState.durationMonths) > 1) ? Number(curState.durationMonths) : 1;
                                    const currentReceiptText = `${combinedBody || ''} ${message.body || ''}`.toLowerCase();
                                    const hasExplicitRenewalIntent = /\b(renovar|renovaci[oó]n|saldo|restante|faltante)\b/i.test(currentReceiptText) && !isExplicitAdditionalNew;
                                    curState.isRenewal = Boolean(hasExplicitRenewalIntent && !isExplicitAdditionalNew && !curState.thirdPartyAccount);
                                    if (!curState.isRenewal) {
                                        delete curState.isRenewal;
                                        curState.isRenewal = false;
                                    }
                                    curState.fromOcrReconstruction = true;
                                    curState.explicitPlatformFromText = check.inferredPlatform;
                                    curState.items = [{ name: itemName, platform: matchedPlat || { name: check.inferredPlatform }, chosenPlan: matchedPlan || undefined, price: inferredPrice, quantity: 1 }];
                                    curState.total = inferredPrice > 0 ? (inferredPrice * durationMult) : (curState.total || 0);
                                    curState.realPhone = curState.realPhone || realPhone || String(lookupPhone).replace(/\D/g, '');
                                    console.log(`[Payment Receipt Universal Bypass] 🛒 Contexto de ${curState.isRenewal ? 'renovación' : 'compra nueva'} reconstruido desde OCR para @${userId}: ${itemName} (${durationMult} mes(es), Total esperado: ${curState.total})`);
                                    if (curState.thirdPartyAccount) {
                                        console.log(`[Payment Receipt Universal Bypass] 👤 Pago de cuenta de tercero o credenciales explícitas detectadas para @${userId} (${itemName}). Escalando a revisión manual para evitar renovación cruzada.`);
                                        const holdThirdParty = { ...curState, state: 'waiting_human', waiting_human_mode: 'advisor', lastPaymentReceiptAt: Date.now() };
                                        userStates.set(userId, holdThirdParty);
                                        if (cleanPhoneJid) userStates.set(cleanPhoneJid, holdThirdParty);
                                        await message.reply(`🤖 ¡Recibimos tu comprobante para *${itemName}* (${durationMult} mes(es))! Como corresponde a una cuenta con datos específicos o de otra persona, un asesor lo aplicará manualmente en un momento. 🙌`).catch(() => {});
                                        return;
                                    }
                                }
                            } catch (accErr) {
                                console.warn('[Payment Receipt Universal Bypass] Error reconstruyendo renovación desde Excel:', accErr.message);
                            }
                        }
                        const persistedPartial = getPartialPaymentsTotal(userId, curState.realPhone || realPhone);
                        const currentOcrAmt = Number(check && check.amount) || 0;
                        const expectedTotalForPartial = Math.max(0, Number(curState.total || 0) - Number(curState.saldo || 0));
                        const restoredCheckAmount = persistedPartial > 0 ? persistedPartial : (Number(curState.checkAmount) || 0);
                        if (restoredCheckAmount > 0 && !curState.checkAmount) {
                            curState.checkAmount = restoredCheckAmount;
                        }
                        const nextState = { ...curState, checkAmount: restoredCheckAmount || curState.checkAmount || 0, state: 'awaiting_payment_confirmation', timestamp: Date.now() };
                        userStates.set(userId, nextState);
                        if (cleanPhoneJid) userStates.set(cleanPhoneJid, nextState);
                        await handleAwaitingPaymentConfirmation(message, userId, true, singleMediaObj, check);
                        if (expectedTotalForPartial > 0 && currentOcrAmt > 0) {
                            if ((restoredCheckAmount + currentOcrAmt) < (expectedTotalForPartial - 500)) {
                                recordPartialPayment(userId, curState.realPhone || realPhone, currentOcrAmt, check && check.transactionReference);
                            } else {
                                clearPartialPayments(userId, curState.realPhone || realPhone);
                            }
                        }
                        return;
                    }
                }
            }
        } catch (mediaErr) {
            console.warn('[Payment Receipt Universal Bypass] Error comprobando media:', mediaErr.message);
        }
    }

    // BYPASS DE LLAVE O SOLICITUD DE CUENTA DE PAGO:
    // Si el cliente pide la llave, número de cuenta o medios de pago (ej. "Me confirma porfa el número", "a qué cuenta pago")
    const cleanInputBody = (combinedBody || message.body || '').trim().toLowerCase();
    const isAlreadyPaidStatement = /\b(te\s+cancel[eé]|ya\s+pagu[eé]|ya\s+transfer[ií]|te\s+transfer[ií]|te\s+consign[eé]|ya\s+consign[eé]|ah[ií]\s+te\s+mand[eé]|ya\s+te\s+mand[eé]|listo\s+el\s+pago)\b/i.test(cleanInputBody);
    const isPaymentAccountRequest = /me\s*confirma.*(n[uú]mero|cuenta|llave)|n[uú]mero\s*de\s*(cuenta|nequi|bancolombia|daviplata)|cu[aá]l\s*es\s*la\s*llave|(a\s+)?d[oó]nde\s+(te\s+|se\s+)?(los\s+|las\s+|lo\s+|la\s+|el\s+dinero\s+|la\s+plata\s+)?(transfiero|pago|paso|env[ií]o|mando|consigno|deposito|giro)|a\s+qu[eé]\s+(n[uú]mero|llave|cuenta)(\s+(te\s+|se\s+)?(los\s+|las\s+|lo\s+|la\s+)?(transfiero|pago|paso|env[ií]o|mando|consigno|deposito))?|p[aá]same\s*la\s*llave|datos?\s*de\s*pago|medios?\s*de\s*pago|\bnequi\b|\bdaviplata\b|\bbancolombia\b|\bllave\b|\bbre-v\b|\bbrev\b/i.test(cleanInputBody) && !cleanInputBody.includes('falla') && !cleanInputBody.includes('caida') && !cleanInputBody.includes('pantalla');
    if (isPaymentAccountRequest && !isMedia && !message.hasMedia && !isAlreadyPaidStatement) {
        console.log(`[Payment Request Universal Bypass] @${userId} solicita llave o datos de pago ("${message.body}"). Entregando medios de pago de inmediato.`);
        await sendPaymentMethodDetails(message, userId, null);
        return;
    }

    // Delegar validación estricta de localidad + operador al case 'awaiting_netflix_operator_post_payment' sin marcar mensajes inválidos como registrados
    const isAwaitingNetflixOperator = currentState === 'awaiting_netflix_operator_post_payment' && !message.hasMedia && Boolean((message.body || '').trim());
    let isSupportCurrentlyOpen = true;
    try {
        const { isSupportOpen } = require('./supportScheduleService');
        const supSt = await isSupportOpen();
        isSupportCurrentlyOpen = Boolean(supSt && supSt.open);
    } catch (_) {}

    const minsSinceHumanRaw = lastHumanAdvisorTimestamp ? ((Date.now() - lastHumanAdvisorTimestamp) / (1000 * 60)) : 999;
    const effectiveHasRecentHuman = hasRecentHuman && (isSupportCurrentlyOpen || minsSinceHumanRaw < 5);

    if (hasRecentHuman && !effectiveHasRecentHuman) {
        console.log(`[BOT MUTE BYPASS - OFFLINE] Fuera de horario de asesores y última intervención humana hace ${minsSinceHumanRaw.toFixed(1)} min para @${userId}. Dejando que el bot atienda el chat.`);
    }

    const isAdminGroupChat = String(originalChatJid || userId || '').includes('@g.us');
    const cobrosLookupKey = originalChatJid || userId;
    const hasPendingCobrosConfirmation = Boolean(
        (pendingConfirmations.has(cobrosLookupKey) && (Date.now() - (pendingConfirmations.get(cobrosLookupKey)?.timestamp || 0) < 2 * 60 * 60 * 1000)) ||
        (pendingConfirmations.has(userId) && (Date.now() - (pendingConfirmations.get(userId)?.timestamp || 0) < 2 * 60 * 60 * 1000))
    );

    if (effectiveHasRecentHuman && !isAdminGroupChat && !hasPendingCobrosConfirmation && !isAwaitingNetflixOperator && currentState !== 'awaiting_code_account_selection' && !message.body?.toLowerCase().includes('@bot') && message.body?.trim().toLowerCase() !== 'menu') {
        // En lugar de una lista de keywords frágil, usamos la IA para decidir si el mensaje
        // es algo que el bot puede resolver solo (credenciales, código 2FA, etc.)
        // Si la intención es claramente resoluble, el bot responde aunque haya un asesor activo.
        let isBotSolvable = false;
        const isNonAudioMedia = Boolean(message.hasMedia && message.type !== 'ptt' && message.type !== 'audio');
        if (isNonAudioMedia) {
            isBotSolvable = true;
            console.log(`[BOT MUTE BYPASS] Imagen/media detectada para @${userId}. Permitiendo análisis visual del bot aunque haya asesor activo.`);
        } else {
            try {
                const { detectInitialIntent } = require('./aiService');
                const quickHist = await Promise.race([
                    getChatHistoryText(message, 5).catch(() => ''),
                    new Promise((resolve) => setTimeout(() => resolve(''), 8000))
                ]);
                const quickDetection = await detectInitialIntent(message.body || '', quickHist, null, []);
                const solvableByBot = ['credenciales', 'codigo', 'pagar', 'renovar', 'cancelar'];
                const isHogarSupport = quickDetection && quickDetection.intent === 'soporte' && /(hogar|household|\btv\b|televisor|pantalla|actualizar|vota|bota|saca|tu tv esta lista)/i.test(message.body || '');
                if ((quickDetection && solvableByBot.includes(quickDetection.intent)) || isHogarSupport) {
                    isBotSolvable = true;
                    console.log(`[BOT MUTE BYPASS] IA detectó intención resoluble '${quickDetection.intent}' para @${userId}. Permitiendo respuesta del bot aunque haya asesor activo.`);
                }
            } catch (e) {
                console.warn('[BOT MUTE BYPASS] Error en detección de intención rápida:', e.message);
            }
        }

        if (!isBotSolvable) {
            console.log(`[BOT MUTE ACTIVE] Intervención humana reciente (<45 min) detectada en el chat de @${userId}. Bot silenciado estrictamente.`);
            const muteObj = {
                ...(typeof currentStateData === 'object' ? currentStateData : {}),
                state: 'waiting_human',
                waitingCount: 0,
                lastHumanInteraction: lastHumanAdvisorTimestamp || (currentStateData && currentStateData.lastHumanInteraction) || Date.now() - (15 * 60 * 1000),
                waiting_human_mode: 'advisor',
                nombre: foundName,
                clientWaitingSince: (currentStateData && currentStateData.clientWaitingSince) ? currentStateData.clientWaitingSince : Date.now()
            };
            userStates.set(userId, muteObj);
            userStates.set(cleanPhoneJid, muteObj);
            return;
        } else if (currentState === 'waiting_human') {
            const cleanState = { ...(typeof currentStateData === 'object' ? currentStateData : {}), state: 'authenticated' };
            userStates.set(userId, cleanState);
            if (cleanPhoneJid) userStates.set(cleanPhoneJid, cleanState);
            currentState = 'authenticated';
            currentStateData = cleanState;
        }
    }

    if (currentState === 'waiting_human' && !isAdminGroupChat && !hasPendingCobrosConfirmation && !message.body?.toLowerCase().includes('@bot')) {
        const mode = (currentStateData && typeof currentStateData === 'object') ? (currentStateData.waiting_human_mode || 'bot') : 'bot';
        const cleanInput = (message.body || '').trim().toLowerCase();

        // 0. BYPASS DE COMPROBANTE DE PAGO O CAPTURA DE LOGIN/2FA EN WAITING_HUMAN:
        // Si el cliente envía una imagen o comprobante bancario, permitir que el validador automático de pagos
        // procese la transacción inmediatamente; si es pantalla de login/2FA, permitir entrega automática de código.
        let isLoginOrCodeScreenshot = false;
        if (message.hasMedia) {
            try {
                const media = await downloadMediaWithRetry(message);
                if (media && media.data && media.mimetype) {
                    const cleanMime = media.mimetype.split(';')[0].trim();
                    const isAudio = message.type === 'ptt' || message.type === 'audio' || cleanMime.startsWith('audio/');
                    if (!isAudio) {
                        const { isPaymentReceipt } = require('./aiService');
                        const hist = await getChatHistoryText(message, 10);
                        const singleMedia = { data: media.data, mimeType: cleanMime };
                        const check = await isPaymentReceipt(singleMedia, hist);
                        if (check && check.isReceipt) {
                            console.log(`[Waiting Human Bypass] 💳 Comprobante de pago detectado en chat silenciado de @${userId} ($${check.amount || 'N/A'}). Transicionando a awaiting_payment_confirmation.`);
                            const curState = (typeof currentStateData === 'object') ? currentStateData : {};
                            const nextAwaitState = { ...curState, state: 'awaiting_payment_confirmation', timestamp: Date.now() };
                            userStates.set(userId, nextAwaitState);
                            if (cleanPhoneJid) userStates.set(cleanPhoneJid, nextAwaitState);
                            await handleAwaitingPaymentConfirmation(message, userId, true, singleMedia);
                            return;
                        }
                        const reasonLower = String(check?.reason || check?.explanation || '').toLowerCase();
                        if (/login|2fa|c[oó]digo|verificaci[oó]n|inicio\s+de\s+sesi[oó]n|authenticator|otp|hogar/i.test(reasonLower)) {
                            isLoginOrCodeScreenshot = true;
                            console.log(`[Waiting Human Bypass] 🔑 Captura de login/2FA detectada en chat de @${userId}. Habilitando entrega automática de código.`);
                        }
                    }
                }
            } catch (mediaErr) {
                console.warn('[Waiting Human Bypass] Error comprobando media de pago:', mediaErr.message);
            }
        }

        const isExplicitPayment = /aqu[ií]\s*pagu[eé]|ya\s*pagu[eé]|ya\s*pague|\bpagu[eé]\b|ya\s*transfer[ií]|ya\s*hice\s*el\s*pago|te\s*pagu[eé]|te\s*transfer[ií]|adjunto\s*comprobante|ah[ií]\s*est[aá]\s*el\s*pago|\bcomprobante\b|\brecibo\b/i.test(cleanInput);
        if (isExplicitPayment && !message.hasMedia) {
            console.log(`[Waiting Human Bypass] @${userId} afirma haber pagado sin comprobante en waiting_human. Solicitando comprobante.`);
            await message.reply("🤖 ¡Hola! Para poder verificar tu pago y proceder con la renovación o entrega de inmediato, por favor envíanos la *captura de pantalla o foto del comprobante de transferencia* 📸. ¡Quedo muy atento! 😊");
            return;
        }

        // BYPASS DE LLAVE O MEDIOS DE PAGO EN WAITING_HUMAN:
        // Si el cliente pide la llave o medios de pago (ej. "Puedes enviarme la llave porfa", "cual es la llave", "a que cuenta pago")
        const isPaymentDetailsRequest = /llave|bre-v|brev|bre v|bre-b|breb|medios?\s*de\s*pago|datos?\s*de\s*pago|donde\s*(te\s*)?(transfiero|pago)|a\s*qu[eé]\s*cuenta|numero\s*de\s*cuenta|n[uú]mero\s*de\s*nequi|\bnequi\b|\bdaviplata\b|\bbancolombia\b/i.test(cleanInput) && !cleanInput.includes('falla') && !cleanInput.includes('caida') && !cleanInput.includes('pantalla');
        if (isPaymentDetailsRequest && !message.hasMedia) {
            console.log(`[Waiting Human Bypass] @${userId} solicita llave o datos de pago ("${message.body}"). Entregando medios de pago.`);
            await sendPaymentMethodDetails(message, userId, null);
            return;
        }

        // 1. FORCED SILENCE RULE: Si el asesor interactuó en las últimas 2 horas, mantener el bot estrictamente silenciado.
        // Pero si ya transcurrieron más de 2 horas (120 min), el silencio caduca y el bot debe volver a atender al cliente.
        const lastInteraction = Math.max(
            (currentStateData && currentStateData.lastHumanInteraction) || 0,
            (userStates.get(userId) && userStates.get(userId).lastHumanInteraction) || 0,
            (userStates.get(cleanPhoneJid) && userStates.get(cleanPhoneJid).lastHumanInteraction) || 0
        );
        const timeSinceLastHumanMs = Date.now() - lastInteraction;
        const minutesSinceLastHuman = timeSinceLastHumanMs / (1000 * 60);

        const wantsCodeKeywords = [
            'código', 'codigo', 'actualizar hogar', 'mi codigo', 'mi código',
            'enviar código', 'enviar codigo', 'el código', 'el codigo',
            'pide codigo', 'pide código', 'authenticator', 'token', 'verificacion', 'verificación',
            'claude', 'claucode', 'claudecode', 'magic link', 'enlace temporal', 'enlace de hogar', 'hogar'
        ];
        const isNegatedCodeMsg = /\b(no\s+(envi[eé]|ped[ií]|solicit[eé]|quiero|necesito|mande|mand[eé]|estoy\s+pidiendo|me\s+pide)\s+(el\s+|un\s+|ning[uú]n\s+)?c[oó]digo|c[oó]digo\s+de\s+error|error[\s-]*code|error\s+\d+)\b/i.test(cleanInput);
        const isCodeRequestInWaiting = !isNegatedCodeMsg && ((wantsCodeKeywords.some(kw => cleanInput.includes(kw)) && !cleanInput.includes('qr') && !cleanInput.includes('barras') && !cleanInput.includes('pago')) || cleanInput === '?');
        const isExpirationQueryInWaiting = /(?:qu[eé]\s+(?:se\s+me\s+vence|cuenta\s+(?:se\s+)?vence)|cu[aá]l\s+(?:cuenta|servicio)(?:\s+se\s+(?:me\s+)?vence)?|se\s+me\s+vence)/i.test(cleanInput);

        if (isCodeRequestInWaiting || isLoginOrCodeScreenshot || isExpirationQueryInWaiting) {
            console.log(`[Waiting Human Bypass] 🔑 Solicitud/consulta resoluble detectada en chat de @${userId} ("${cleanInput}"). Desactivando waiting_human para entrega automática.`);
            const cleanState = { ...(typeof currentStateData === 'object' ? currentStateData : {}), state: 'authenticated' };
            userStates.set(userId, cleanState);
            if (cleanPhoneJid) userStates.set(cleanPhoneJid, cleanState);
            currentState = 'authenticated';
            currentStateData = cleanState;
        } else if (!isSupportCurrentlyOpen && minutesSinceLastHuman >= 5) {
            console.log(`[Waiting Human Bypass - OFFLINE] 🌙 Sin asesores de turno y última intervención humana hace ${minutesSinceLastHuman.toFixed(1)} min para @${userId}. Dejando que el bot maneje la conversación.`);
            const cleanState = { ...(typeof currentStateData === 'object' ? currentStateData : {}), state: 'authenticated' };
            userStates.set(userId, cleanState);
            if (cleanPhoneJid) userStates.set(cleanPhoneJid, cleanState);
            currentState = 'authenticated';
            currentStateData = cleanState;
        } else {
            const isRecentlyActive = minutesSinceLastHuman < 120;
            if (isRecentlyActive && ((currentStateData && currentStateData.agent) || mode === 'advisor' || minutesSinceLastHuman < 45)) {
                console.log(`[BOT MUTE ACTIVE] Silenciando bot para @${userId} (Asesor activo hace ${minutesSinceLastHuman.toFixed(1)} mins o asignado a ${currentStateData ? currentStateData.agent : 'humano'}).`);

                const isLiveAdvisorChat = minutesSinceLastHuman < 30;
                const isShortCourtesyOrAck = !message.hasMedia && cleanInput.length > 0 && cleanInput.length <= 60 && /^(hola[\s,!.]*)?(s[ií][\s,!.]*)?(muchas\s+gracias|mil\s+gracias|gracias|ok|okay|listo|perfecto|dale|vale|genial|excelente|entendido|de\s+acuerdo|s[ií]\s+se[ñn]or|s[ií]\s+se[ñn]ora|claro|super|s[uú]per|bien|todo\s+bien|ya\s+qued[oó]|ya\s+funcion[oó]|ya\s+entr[eé]|ya\s+pude|bendiciones|feliz\s+(d[ií]a|tarde|noche))[\s!.,❤️🙏👍👌😊]*$/iu.test(cleanInput);

                // Si el soporte o asesores se encuentran en horario de descanso/almuerzo o fuera de horario, avisar al cliente para no dejarlo sin respuesta
                // NUNCA enviar este aviso si un asesor acaba de hablar en vivo (<30 min) o si el cliente solo envió un agradecimiento/confirmación corta.
                try {
                    if (isLiveAdvisorChat || isShortCourtesyOrAck) {
                        console.log(`[Support Schedule Notice] Aviso de horario suprimido para @${userId} (liveAdvisorChat=${isLiveAdvisorChat}, shortCourtesy=${isShortCourtesyOrAck}).`);
                    } else {
                        const { isSupportOpen, getOfflineReplyMessage } = require('./supportScheduleService');
                        const supportStatus = await isSupportOpen();
                        const now = Date.now();
                        const lastNotice = (currentStateData && currentStateData.lastRestNoticeSent) || 0;
                        // Cooldown de 2 horas para no repetir el aviso en cada mensaje
                        if (!supportStatus.open && (now - lastNotice > 1000 * 60 * 120)) {
                            const offlineMsg = await getOfflineReplyMessage(userId, userStates);
                            if (offlineMsg) {
                                await message.reply(offlineMsg);
                                if (currentStateData) currentStateData.lastRestNoticeSent = now;
                            }
                        }
                    }
                } catch (schedErr) {
                    console.warn('[Support Schedule Notice] Error verificando horario:', schedErr.message);
                }

                // Registrar que el cliente respondió para que aparezca en el panel de tickets (excepto cortesías puras tras respuesta humana)
                if (!currentStateData.clientWaitingSince && !isShortCourtesyOrAck) {
                    const updatedState = { ...currentStateData, clientWaitingSince: Date.now() };
                    userStates.set(userId, updatedState);
                    if (cleanPhoneJid) userStates.set(cleanPhoneJid, updatedState);
                    console.log(`[Tickets Panel] clientWaitingSince registrado para @${userId} — aparecerá en panel de asesores.`);
                }
                return;
            }
        }

        // 1. Evaluar si es una intención resoluble para reactivar el bot solo si NO hay asesor asignado ni charla reciente
        let isSolvable = false;
        let mediaData = null;
        if (message.hasMedia) {
            try {
                const media = await downloadMediaWithRetry(message);
                if (media && media.data && media.mimetype) {
                    const cleanMime = media.mimetype.split(';')[0].trim();
                    const isAudio = message.type === 'ptt' || message.type === 'audio' || cleanMime.startsWith('audio/');
                    if (isAudio) {
                        const { transcribeAudioWithGemini } = require('./aiService');
                        const transcript = await transcribeAudioWithGemini({ data: media.data, mimeType: cleanMime });
                        if (transcript) {
                            message.body = transcript;
                        }
                    } else {
                        mediaData = { data: media.data, mimeType: cleanMime };
                    }
                }
            } catch (e) { }
        }

        let userAccounts = [];
        try {
            const { getAccountsByPhone } = require('./apiService');
            userAccounts = await getAccountsByPhone(realPhone, foundName);
        } catch (e) { }

        let detection = null;
        try {
            const { detectInitialIntent } = require('./aiService');
            const hist = await getChatHistoryText(message, 15);
            detection = await detectInitialIntent(message.body, hist, mediaData, userAccounts);

            const cleanBody = (message.body || "").trim();
            const solvableIntents = ["comprar", "pagar", "credenciales", "catalogo", "renovar"];
            const isMenuSelection = ['1', '2', '3', '4', '5'].includes(cleanBody);

            const wantsCodeKeywords = [
                'código', 'codigo', 'actualizar hogar', 'mi codigo', 'mi código',
                'enviar código', 'enviar codigo', 'el código', 'el codigo',
                'pide codigo', 'pide código', 'authenticator', 'token', 'verificacion', 'verificación'
            ];

            const { isCodeFailureReport, isEmailOtpScreenOrRequest } = require('./totpService');
            const isNegatedCodeInBodyW = /\b(no\s+(?:(?:he|eh|hab[ií]a|estoy)\s+)?(?:enviado|pedido|solicitado|pidiendo|solicitando|envi[eé]|ped[ií]|solicit[eé]|quiero|necesito|mande|mand[eé]|me\s+pide)\s+(?:el\s+|un\s+|ning[uú]n\s+)?c[oó]digo|nunca\s+(?:ped[ií]|solicit[eé]|he\s+pedido|eh\s+pedido)\s+(?:el\s+|un\s+|ning[uú]n\s+)?c[oó]digo|c[oó]digo\s+de\s+error|error[\s-]*code|error\s+\d+)\b/i.test(cleanBody);
            let isCodeRequest = !isNegatedCodeInBodyW && (((wantsCodeKeywords.some(kw => cleanBody.toLowerCase().includes(kw)) || isCodeFailureReport(cleanBody)) && !cleanBody.toLowerCase().includes('qr') && !cleanBody.toLowerCase().includes('barras') && !cleanBody.toLowerCase().includes('pago')) || cleanBody === '?');

            const isProv = await isProviderSender(userId);
            if (isProv) {
                console.log(`[PROVIDER MSG] @${userId.replace('@c.us', '')} es un proveedor. No se reactiva el bot.`);
                userStates.set(userId, { state: 'waiting_human', waiting_human_mode: 'advisor', is_provider: true });
                return;
            }

            const lastValidated = (currentStateData && currentStateData.lastPaymentValidated) || 
                                  (userStates.get(userId) && userStates.get(userId).lastPaymentValidated) || 
                                  (cleanPhoneJid && userStates.get(cleanPhoneJid) && userStates.get(cleanPhoneJid).lastPaymentValidated) || 0;
            const isRecentlyPaid = lastValidated && (Date.now() - lastValidated < 1000 * 60 * 20);

            // Si el cliente tiene un pago recién validado (<20 min) y está en waiting_human (esperando entrega/activación)
            if (isRecentlyPaid) {
                console.log(`[BOT MUTE] @${userId} tiene pago reciente (<20m) y está en waiting_human. Mensaje: "${cleanBody}"`);
                await message.reply("🤖 ¡Hola! Ya tenemos registrado tu pago con éxito. 🎉 Tu servicio se encuentra en proceso de entrega/activación por parte de un asesor. ¡Muchas gracias por tu paciencia! 😊");
                return;
            }

            // Si el cliente afirma haber pagado por texto sin comprobante mientras está en waiting_human
            // (nunca interceptar si está pidiendo código/credenciales o si la IA ya detectó credenciales)
            if (!isCodeRequest && (!detection || detection.intent !== 'credenciales') && isExplicitPaymentMessage(cleanBody) && !message.hasMedia) {
                console.log(`[BOT MUTE] @${userId} afirma haber pagado sin comprobante en waiting_human. Solicitando comprobante.`);
                await message.reply("🤖 ¡Hola! Para poder verificar tu pago y proceder con la entrega/activación de inmediato, por favor envíanos la *captura de pantalla o foto del comprobante de transferencia* 📸. ¡Quedo muy atento! 😊");
                return;
            }

            if (isMenuSelection || isCodeRequest || (detection && solvableIntents.includes(detection.intent))) {
                console.log(`[BOT MUTE REACTIVATE IMMEDIATE] Reactivando bot para @${userId} por intención resoluble.`);
                userStates.delete(userId);
                currentState = undefined;
                currentStateData = undefined;
                isSolvable = true;
            }
        } catch (err) {
            console.error("Error en reactivación inmediata por intenciones:", err.message);
        }

        if (!isSolvable) {
            const altPhoneState = cleanPhoneJid ? userStates.get(cleanPhoneJid) : null;
            const pendingQ = (currentStateData && currentStateData.pendingAdvisorQuestion) ||
                (altPhoneState && altPhoneState.pendingAdvisorQuestion) || null;

            if (pendingQ && !pendingQ.notified && (Date.now() - (pendingQ.askedAt || 0)) < 24 * 60 * 60 * 1000) {
                const elapsedMin = Math.max(1, Math.round((Date.now() - pendingQ.askedAt) / 60000));
                const elapsedStr = elapsedMin >= 60
                    ? `${Math.floor(elapsedMin / 60)}h ${elapsedMin % 60}m`
                    : `${elapsedMin} min`;

                pendingQ.notified = true;
                const updatedSt = {
                    ...(typeof currentStateData === 'object' ? currentStateData : {}),
                    state: 'waiting_human',
                    waiting_human_mode: 'advisor',
                    lastHumanInteraction: Date.now(),
                    advisorReason: 'Respondió pregunta de asesor',
                    pendingAdvisorQuestion: pendingQ
                };
                userStates.set(userId, updatedSt);
                if (cleanPhoneJid && cleanPhoneJid !== userId) {
                    userStates.set(cleanPhoneJid, updatedSt);
                }

                try {
                    const { getClientDisplayInfo } = require('./billingService');
                    const cInfo = await getClientDisplayInfo(userId, client, message, updatedSt);
                    const clientTag = (cInfo && cInfo.userTag) || `${foundName || 'Cliente'} (+${realPhone || String(userId).replace(/\D/g, '')})`;
                    const replySnippet = (message.combinedBody || message.body || '').trim() || (message.hasMedia ? '[Imagen / Archivo adjunto]' : '[Mensaje]');
                    const groupChat = await client.getChatById(GROUP_ID);
                    if (groupChat) {
                        await groupChat.sendMessage(
                            `📩 *RESPUESTA DE CLIENTE A PREGUNTA DE ASESOR*\n` +
                            `👤 *Cliente:* ${clientTag}\n` +
                            `⏱️ *Pregunta enviada hace:* ${elapsedStr}\n\n` +
                            `❓ *Pregunta del asesor:*\n_"${pendingQ.text}"_\n\n` +
                            `💬 *Respuesta del cliente:*\n"${replySnippet.slice(0, 400)}"`
                        );
                        console.log(`[Advisor Follow-Up] 📩 Reportada respuesta de @${userId} al grupo (${GROUP_ID}).`);
                    }
                } catch (followErr) {
                    console.error('[Advisor Follow-Up] Error reportando respuesta al grupo:', followErr.message);
                }
                return;
            }

            const lastInteraction = (currentStateData && currentStateData.lastHumanInteraction) || 0;
            const timeSinceLastHumanMs = lastInteraction ? (Date.now() - lastInteraction) : Infinity;
            const minutesSinceLastHuman = timeSinceLastHumanMs / (1000 * 60);

            let isAdvisorExpired = false;
            if (minutesSinceLastHuman > 120) {
                console.log(`[BOT MUTE EXPIRE] El asesor no ha interactuado en ${minutesSinceLastHuman.toFixed(1)} minutos con @${userId}. Expirando modo advisor.`);
                isAdvisorExpired = true;
            }

            // Reactivación rápida explícita para ambos modos o si el modo advisor expiró
            if (cleanInput === 'menu' || cleanInput === 'menú' || cleanInput.includes('@bot') || isAdvisorExpired) {
                console.log(`[DEBUG] Reactivando bot desde waiting_human para @${userId} (expirado o explícito).`);
                userStates.delete(userId);
                currentState = undefined;
                currentStateData = undefined;
            } else {
                // BYPASS INTELIGENTE: Si el usuario pide un código de verificación/2FA o sus credenciales, lo asistimos automáticamente
                const txt = (message.body || "").toLowerCase();
                const salesInquiryKeywords = ['interesa', 'precio', 'cuanto', 'cuánto', 'vale', 'cuesta', 'como funciona', 'cómo funciona', 'se cae', 'tengo que estar', 'comprar', 'dudas', 'informacion', 'información'];
                const isSalesQuestion = salesInquiryKeywords.some(kw => txt.includes(kw));
                const codeActionKeywords = [
                    'dame el codigo', 'dame codigo', 'dame el código', 'necesito el codigo', 'necesito el código',
                    'mandame el codigo', 'mi codigo', 'codigo porfa', 'el codigo', 'sacar codigo', 'solicito codigo',
                    'claucode', 'claudecode', 'claude code', 'codigo claude', 'código claude',
                    'codigo de inicio', 'código de inicio', 'codigo inicio', 'código inicio', 'iniciar sesion', 'iniciar sesión'
                ];
                const isExplicitCodeAction = codeActionKeywords.some(kw => txt.includes(kw));
                const isShortCodeMsg = txt.split(/\s+/).length <= 4 && (txt.includes('codigo') || txt.includes('código') || txt.includes('2fa') || txt.includes('verificacion') || txt.includes('verificación') || txt.includes('claucode') || txt.includes('claudecode') || /\bcode\b/i.test(txt));
                const isCodeFollowUpPhrase = /^(ya\s*(lo\s*)?(envi[eé]|ped[ií]|solicit[eé]|mand[eé])|ya|listo|no\s*(me\s*)?llega|no\s+lo\s+tengo|a[uú]n\s+no|todav[ií]a\s+no)[\s?!.]*$/i.test(txt.trim()) || (txt.split(/\s+/).length <= 6 && (txt.includes('ya lo envie') || txt.includes('ya lo envié') || txt.includes('ya lo pedi') || txt.includes('ya lo pedí') || txt.includes('no lo tengo') || txt.includes('no me llega')));
                let isContextualCodeFollowUp = false;
                if (!isExplicitCodeAction && !isShortCodeMsg && !isSalesQuestion && isCodeFollowUpPhrase) {
                    const recentHist = (await getChatHistoryText(message).catch(() => '')).toLowerCase();
                    isContextualCodeFollowUp = ['código', 'codigo', 'continuar con correo', 'claucode', 'claude.ai', 'enviar código', 'enviar codigo', '2fa'].some(kw => recentHist.includes(kw));
                }

                const isNegatedCodeShort = /\b(no\s+(envi[eé]|ped[ií]|solicit[eé]|quiero|necesito|mande|mand[eé]|estoy\s+pidiendo|me\s+pide)\s+(el\s+|un\s+|ning[uú]n\s+)?c[oó]digo|c[oó]digo\s+de\s+error|error[\s-]*code|error\s+\d+)\b/i.test(txt);
                const isCodeRequest = !isSalesQuestion && !isNegatedCodeShort && (isExplicitCodeAction || isShortCodeMsg || isContextualCodeFollowUp);
                const isCredentialsRequest = (detection && detection.intent === 'credenciales') || cleanInput === '2' || txt.includes('credenciales') || txt.includes('datos de acceso') || txt.includes('mis datos');

                if (isCredentialsRequest) {
                    console.log(`[Bypass Waiting Human] 🔑 El usuario @${userId.replace('@c.us', '')} pidió credenciales. Procesando de forma automática.`);
                    const { processCheckCredentials } = require('./billingService');
                    await processCheckCredentials(userId, client, message.body, "", userStates);
                    return;
                }

                if (isCodeRequest) {
                    console.log(`[Bypass Waiting Human] 🔑 El usuario @${userId.replace('@c.us', '')} pidió código de verificación/2FA. Continuando al interceptor de códigos.`);
                    currentState = undefined;
                    currentStateData = undefined;
                } else if (minutesSinceLastHuman <= 15) {
                    console.log(`[BOT MUTE ACTIVE THREAD] Asesor interactuó hace ${minutesSinceLastHuman.toFixed(1)} mins con @${userId}. Manteniendo silencio absoluto por hilo activo con asesor.`);
                    return;
                }

                // HILO ABANDONADO / EN ESPERA (> 15 MINUTOS SIN RESPUESTA DEL ASESOR):
                // Si pasaron más de 15 min desde que el asesor habló y el cliente vuelve a escribir, le damos aviso de turno en cola.
                const lastWarning = (currentStateData && currentStateData.lastWarningTime) || 0;
                const isClosingMsg = detection && detection.intent === 'cierre';
                if (!isClosingMsg && (Date.now() - lastWarning > 15 * 60 * 1000)) {
                    const { getQueuePosition } = require('./supportScheduleService');
                    const queuePos = getQueuePosition(userId, userStates);
                    if (queuePos) {
                        await safeReply(message, `🤖 Hola, lamentamos la demora. Tu caso sigue en proceso de atención por soporte.\n\n📌 *Tu turno actual en la cola:* #${queuePos}.\n\nUn asesor te atenderá a la brevedad. ¡Gracias por tu paciencia! 😊`, userId);
                    } else {
                        await safeReply(message, `🤖 Hola, lamentamos la demora. Tu caso sigue en proceso de atención por soporte. Un asesor te atenderá a la brevedad. ¡Gracias por tu paciencia! 😊`, userId);
                    }
                    userStates.set(userId, {
                        ...currentStateData,
                        lastWarningTime: Date.now()
                    });
                }
                return;
            }
        }
    }

    // Log de procesamiento movido arriba


    // --- Cobros parser: mensaje especial flexible ---
    const cobrosChatId = originalChatJid || userId;
    const isManualChargesCommand = message.body && (
        message.body.toLowerCase().startsWith('@bot porfa haz los cobros para hoy de:') ||
        message.body.toLowerCase().startsWith('@bot cobra estos:') ||
        message.body.toLowerCase().startsWith('@bot cobra estos') ||
        message.body.toLowerCase().startsWith('@bot haz los cobros de:')
    );
    if (isManualChargesCommand) {
        // Usar cobrosChatId (el JID del chat del grupo o el chat directo) para evitar discrepancias con userId
        await handleCobrosParser(message, cobrosChatId, userStates, pendingConfirmations);
        return;
    }

    // --- Cobros automáticos: mensaje especial ---
    const checkCobros = message.body ? message.body.toLowerCase().trim() : '';
    const isAutoCobrosCommand = checkCobros === '@bot cobros automáticos' || 
        checkCobros === '@bot cobros automaticos' ||
        checkCobros === '@bot haz los cobros' ||
        checkCobros === '@bot porfa haz los cobros' ||
        checkCobros === '@bot inicia cobranza' ||
        checkCobros === '@bot cobros' ||
        checkCobros === '@bot pasa los recibos' ||
        checkCobros === '@bot manda avisos';

    if (isAutoCobrosCommand) {
        await handleAutoCobros(message, cobrosChatId, userStates, pendingConfirmations, client);
        return;
    }

    // --- Confirmación o cancelación prioritaria de cobros masivos (antes del router IA de pagos) ---
    const normalizedCobrosReply = (message.body || '').replace(/[`*_~]/g, '').trim().toLowerCase();
    const isExplicitCobrosDecision = /^[@!]bot\s+(porfa\s+)?(confirmar|confirma|aprobar|aprueba|enviar|envia|envía|cancelar|cancela|anular|anula)\s+(los\s+)?cobros?(\s+(pendientes|forzar|force|repetir|reintentar|todos))?$/i.test(normalizedCobrosReply);
    const pendingCobrosKey = pendingConfirmations.has(cobrosChatId)
        ? cobrosChatId
        : (pendingConfirmations.has(userId) ? userId : null);
    const isPendingCobrosFresh = pendingCobrosKey && (Date.now() - (pendingConfirmations.get(pendingCobrosKey)?.timestamp || 0) < 2 * 60 * 60 * 1000);
    const isContextualCobrosDecision = Boolean(isPendingCobrosFresh) &&
        /^([@!]bot\s+)?(1|2|s[ií]|no|cancelar(\s+cobros?)?|anular(\s+cobros?)?|confirmar(\s+cobros?)?(\s+(forzar|force|repetir|reintentar|todos))?|forzar(\s+cobros?)?)$/i.test(normalizedCobrosReply);

    if (isExplicitCobrosDecision || isContextualCobrosDecision) {
        await handleAwaitingCobrosConfirmation(message, pendingCobrosKey || cobrosChatId, userStates, pendingConfirmations, client);
        return;
    }


    /**
     * Procesa el resultado de un comando administrativo (Dashboard)
     */
    async function handleAdminResultLogic(data, userId, userStates, message, isAwaitingAdminConfirm, adminState) {
        console.log(`[Admin Dashboard DEBUG] handleAdminResultLogic: status=${data.status}, userId=${userId}, isAwaitingConfirm=${!!isAwaitingAdminConfirm}, hasState=${!!adminState}, state=${adminState ? adminState.state : 'none'}`);

        if (!adminState || (adminState.state !== 'awaiting_admin_broadcast_confirmation' && adminState.state !== 'awaiting_admin_suggestion_selection')) {
            // Intento de recuperación: Si no hay estado en el ID actual, buscar en el ID del admin directo
            const contact = await message.getContact();
            if (contact && contact.number) {
                const adminId = contact.number + '@c.us';
                const recoveredState = userStates.get(adminId);
                if (recoveredState && (recoveredState.state === 'awaiting_admin_broadcast_confirmation' || recoveredState.state === 'awaiting_admin_suggestion_selection')) {
                    console.log(`[Admin Dashboard] Recuperado estado desde ID de admin: ${adminId}`);
                    adminState = recoveredState;
                    isAwaitingAdminConfirm = adminState.state === 'awaiting_admin_broadcast_confirmation';
                }
            }
        }

        console.log(`[Admin Dashboard DEBUG AFTER RECOVERY] userId=${userId}, isAwaitingConfirm=${!!isAwaitingAdminConfirm}, state=${adminState ? adminState.state : 'none'}`);

        if (data.status === 'pending_confirmation') {
            userStates.set(userId, { state: 'awaiting_admin_broadcast_confirmation', payload: data, timestamp: Date.now() });
        } else if (data.status === 'suggestion') {
            userStates.set(userId, {
                state: 'awaiting_admin_suggestion_selection',
                originalFilters: data.originalFilters,
                payload: { options: data.options }, // Guardamos las opciones para el "si"
                timestamp: Date.now()
            });
        } else if (data.status === 'ready_to_confirm') {
            if (isAwaitingAdminConfirm && adminState.payload) {
                const payload = adminState.payload;

                // Si es un envío masivo de credenciales, reseteamos contadores de GPT
                if (payload.action_type === 'broadcast') {
                    try {
                        const { resetAllUsage } = require('./totpService');
                        resetAllUsage();
                    } catch (e) { console.error("Error reseteando uso GPT:", e.message); }
                }

                if (payload.count > 5) {
                    try {
                        await client.sendMessage(userId, `🚀 *Iniciando envío masivo...* (${payload.count} destinatarios)`);
                    } catch (e) { console.error('Error enviando mensaje inicio masivo:', e.message); }
                }

                let exitosos = 0;
                for (const r of payload.recipients) {
                    const telRaw = (r.tel || r.phone || '').toString().replace(/\D/g, '');
                    if (telRaw.length < 8) {
                        console.warn(`[Admin Broadcast] Saltando destinatario ${r.nombre} por falta de número válido.`);
                        continue;
                    }
                    // Formateo robusto (respeta códigos internacionales)
                    let cleanNumber = telRaw;
                    if (!cleanNumber.startsWith('57') && cleanNumber.length === 10) {
                        cleanNumber = '57' + cleanNumber;
                    }
                    const targetUser = `${cleanNumber}@c.us`;

                    const only = (payload.only_fields || []).map(f => f.toLowerCase());
                    const showAll = only.length === 0;
                    const platformLower = (payload.platform || "").toLowerCase();
                    const isSharedPlatform = platformLower.includes('spotify') ||
                        platformLower.includes('youtube') ||
                        platformLower.includes('microsoft') ||
                        platformLower.includes('office') ||
                        platformLower.includes('apple one') ||
                        platformLower.includes('appleone') ||
                        platformLower.includes('extra');

                    // Detección flexible de campos
                    const wantClave = only.some(f => f.includes('clave') || f.includes('password') || f.includes('contraseña'));
                    const wantPin = only.some(f => f.includes('pin'));
                    const wantPerfil = only.some(f => f.includes('perfil'));
                    const wantVencimiento = only.some(f => f.includes('vencimiento') || f.includes('fecha') || f.includes('deben'));

                    const isClave = r.is_owner || (showAll && !isSharedPlatform) || wantClave;
                    const isPinPerfil = !r.is_owner && (showAll || (wantPin && wantPerfil) || only.some(f => f.includes('pin perfil') || f.includes('pin de perfil')));
                    const isPinOnly = !isPinPerfil && !r.is_owner && wantPin;
                    const isPerfilOnly = !isPinPerfil && !r.is_owner && wantPerfil;
                    const isVencimiento = showAll || wantVencimiento;

                    // --- NUEVO: OCULTAR CREDENCIALES A EXTRAS O VENCIDOS ---
                    const isExtra = r.streaming && r.streaming.toLowerCase().includes('extra');
                    const { getTodayInBogota, getJsDateFromExcel } = require('./apiService');
                    const expDate = r.vencimiento ? getJsDateFromExcel(r.vencimiento) : null;
                    const isExpired = expDate && expDate < getTodayInBogota();

                    const shouldHide = isExtra || isExpired;
                    const hideReason = isExtra ? "[Exclusivo Cuenta Principal]" : "[Oculto por falta de pago]";

                    const finalClave = shouldHide ? hideReason : (payload.new_password && payload.new_password !== 'La actual' ? payload.new_password : (r.password || payload.new_password));
                    const finalPin = shouldHide ? hideReason : r.pin_perfil;

                    const pinPerfilLine = (r.pin_perfil && isPinPerfil) ? `\n📍 *Pin Perfil:* ${finalPin}` : "";
                    const pinLine = (r.pin_perfil && isPinOnly) ? `\n📌 *Pin:* ${finalPin}` : "";
                    const perfilLine = (r.pin_perfil && isPerfilOnly) ? `\n👤 *Perfil:* ${finalPin}` : "";
                    const claveLine = (finalClave && isClave) ? `\n🔑 *Clave:* ${finalClave}` : "";

                    let vencimientoLine = "";
                    if (isVencimiento && r.vencimiento) {
                        try {
                            const { getJsDateFromExcel } = require('./apiService');
                            const jsDate = getJsDateFromExcel(r.vencimiento);
                            const day = jsDate.getDate();
                            const monthMatch = jsDate.toLocaleDateString('es-ES', { month: 'long' });
                            const month = monthMatch.charAt(0).toUpperCase() + monthMatch.slice(1);
                            vencimientoLine = `\n📅 *Vence:* ${day} de ${month}`;
                        } catch (e) {
                            vencimientoLine = `\n📅 *Vence:* ${r.vencimiento}`;
                        }
                    }

                    let title = "ACTUALIZACIÓN DE CREDENCIALES";
                    if (!showAll && only.length === 1) {
                        if (isPinPerfil) title = "ACTUALIZACIÓN DE PIN PERFIL";
                        if (isClave) title = "ACTUALIZACIÓN DE CLAVE";
                    }

                    const displayEmail = r.account_email || (isSharedPlatform ? (r.customer_mail || payload.target_account) : (payload.target_account || r.customer_mail));

                    let msg = payload.is_prerendered
                        ? (r.pin_perfil || payload.custom_message)
                        : (payload.custom_message
                            ? `🚨 *NOTIFICACIÓN DE SHEERIT*\n\n${payload.custom_message}\n\n📧 *Cuenta:* ${displayEmail}${claveLine}${pinPerfilLine}${pinLine}${perfilLine}${vencimientoLine}`
                            : `🚨 *${title}*\n\nHola 👋, te contactamos de Sheerit para informarte que los datos de acceso de tu cuenta de *${payload.platform}* han sido actualizados.\n\n📧 *Cuenta:* ${displayEmail}${claveLine}${pinPerfilLine}${pinLine}${perfilLine}${vencimientoLine}\n\nSi tienes inconvenientes, acude a nuestro soporte o escribe "ayuda". ¡Gracias por confiar en nosotros!`);
                    try {
                        await client.sendMessage(targetUser, msg);
                        exitosos++;
                        await new Promise(res => setTimeout(res, 500));
                    } catch (e) { console.error(`[Admin Broadcast] Error enviando a ${targetUser}:`, e.message); }
                }
                try {
                    await client.sendMessage(userId, `✅ *Envío completado exitosamente.*\n- Total: ${payload.count}\n- Enviados: ${exitosos}`);
                    userStates.delete(userId);
                } catch (e) { console.error('Error enviando mensaje completado:', e.message); }
            } else {
                try {
                    console.log(`[Admin State DEBUG] No se halló estado para ${userId}. Contenido de userStates:`, Array.from(userStates.keys()));
                    await client.sendMessage(userId, "❌ No tengo ninguna acción pendiente para confirmar.");
                } catch (e) { console.error('Error respondiendo acción pendiente:', e.message); }
            }
        } else if (data.status === 'success' || data.status === 'error' || data.status === 'warning') {
            // Ya se envió un reporte detallado en processAdminQuery, no duplicamos.
            return;
        } else {
            const { generateAdminReport } = require('./aiService');
            const report = await generateAdminReport(message.body, data);
            await client.sendMessage(userId, report);
        }
    }

    // Comandos de operador/administrador
    if (message.from === OPERATOR_NUMBER || message.from === GROUP_ID || ADMIN_GROUP_IDS.includes(message.from)) {
        const adminState = userStates.get(message.from) || {};
        const bodyLower = (message.body || '').trim().toLowerCase();

        // Activar simulación (solo desde chat privado con el bot para evitar ruidos en grupos)
        if (bodyLower.includes('@bot simula cliente') && message.from === OPERATOR_NUMBER) {
            userStates.set(message.from, { ...adminState, state: 'simulating_client', simulationCount: 6 }); // 6 para que el primer mensaje cuente
            await message.reply("🎭 *MODO SIMULACIÓN ACTIVADO*\n\nA partir de ahora, te trataré como si fueras un cliente nuevo. El bot responderá a tus mensajes sin necesidad de usar @bot.\n\n_Este modo durará 5 mensajes o hasta que digas '@bot detener'._ 🤖");
            return;
        } else if (bodyLower.includes('@bot codigos')) {
            const { findRecentCodes } = require('./gmailService');
            const codes = await findRecentCodes('jordimemesmomazosdick@gmail.com', 10);
            if (codes.length === 0) {
                await message.reply("🤖 No encontré códigos recientes en los últimos 10 minutos.");
            } else {
                let reply = "🤖 *CÓDIGOS RECIENTES (GMAIL)*:\n\n";
                codes.forEach(c => {
                    reply += `📧 *${c.subject}*\n🔢 *Código:* ${c.code || 'Ver snippet'}\n📝 ${c.snippet}...\n⏰ Hace ${c.time} min\n\n`;
                });
                await message.reply(reply);
            }
            return;
        } else if (bodyLower.includes('@bot pendientes')) {
            const { getPendientesReport } = require('./adminService');
            const report = await getPendientesReport(userStates);
            await message.reply(report);
            return;
        } else if (bodyLower.includes('@bot cola') || bodyLower.includes('@bot soporte')) {
            if (!global.supportQueue || global.supportQueue.length === 0) {
                await message.reply("📋 *COLA DE ESPERA*\n\nActualmente no hay usuarios en cola de espera (0 pendientes).");
            } else {
                let reply = `📋 *COLA DE ESPERA (${global.supportQueue.length} casos):*\n\n`;
                for (let i = 0; i < global.supportQueue.length; i++) {
                    const qId = global.supportQueue[i];
                    const st = userStates.get(qId) || {};
                    const name = st.nombre || "Cliente";
                    reply += `${i + 1}. ${name} - Tel: +${qId.replace('@c.us', '')}\n`;
                }
                reply += "\n_Nota: Los clientes que envían nuevos mensajes se mueven automáticamente al final de esta lista._";
                await message.reply(reply);
            }
            return;
        }

        if (bodyLower === '@bot stats') {
            const stats = {
                totalStates: userStates.size,
                states: Array.from(userStates.entries()).map(([k, v]) => `${k}: ${v.state}`),
                queues: messageQueues.size
            };
            await message.reply(`📊 *ESTADÍSTICAS DEL SISTEMA*\n\n- Estados en memoria: ${stats.totalStates}\n- Colas activas: ${stats.queues}\n\n*Estados:* \n${stats.states.slice(-10).join('\n')}`);
            return;
        }

        // COMANDO DE PRUEBA DE ESCRITURA
        if (bodyLower.startsWith('@bot test de numero')) {
            const parts = message.body.split(' ');
            const targetRow = parts[4];
            const testNum = parts[5] || "123456789";

            if (!targetRow) {
                await message.reply("❌ Uso: @bot test de numero [fila] [numero]");
                return;
            }

            await message.reply(`🧪 Iniciando diagnóstico profundo en fila ${targetRow}...`);
            try {
                const { updateExcelData, fetchRawData } = require('./apiService');

                // Forzamos lectura para ver encabezados reales en consola
                const rawData = await fetchRawData();
                if (rawData && rawData.length > 0) {
                    console.log(`[TEST DEBUG] Encabezados detectados en este momento:`, Object.keys(rawData[0]).map(k => `[${k}]`).join(', '));
                }

                const alphabet = "ABCDEFGHIJKLMNOPQRST".split("");
                const bombUpdates = {};
                const numericTest = parseInt(testNum.replace(/\D/g, '')) || 0;

                alphabet.forEach((letter, index) => {
                    // Por defecto texto
                    bombUpdates[letter] = `TEST_${letter}_${index}`;
                });

                // CASOS ESPECIALES DE TIPO DE DATO
                bombUpdates["E"] = numericTest;           // Columna E como NÚMERO puro
                bombUpdates["F"] = `'${testNum}`;         // Columna F con COMILLA (Texto)
                bombUpdates["G"] = parseFloat(testNum);   // Columna G como FLOAT

                bombUpdates["numero"] = testNum;          // Como texto
                bombUpdates["Numero"] = numericTest;      // Como número
                bombUpdates["whatsapp"] = testNum;
                bombUpdates["observaciones"] = "BOMBARDEO TIPOS " + new Date().toLocaleTimeString();

                await message.reply(`💣 Iniciando bombardeo de tipos de datos en fila ${targetRow}...`);

                const res = await updateExcelData(parseInt(targetRow), bombUpdates);
                await message.reply(`✅ Bombardeo de tipos completado. Revisa el resultado: ${JSON.stringify(res, null, 2)}`);
            } catch (err) {
                await message.reply(`❌ Error en el diagnóstico: ${err.message}`);
            }
            return;
        }

        // Interceptor de Simulación
        if (adminState.state === 'simulating_client' && message.from === OPERATOR_NUMBER) {
            if (bodyLower.includes('@bot detener')) {
                userStates.set(message.from, { ...adminState, state: 'main_menu', simulationCount: 0 });
                await message.reply("🎭 *MODO SIMULACIÓN DESACTIVADO* 🤖");
                return;
            }

            const newCount = (adminState.simulationCount || 1) - 1;
            if (newCount <= 0) {
                userStates.set(message.from, { ...adminState, state: 'main_menu', simulationCount: 0 });
                console.log(`[Simulación] Finalizada para ${message.from}`);
            } else {
                userStates.set(message.from, { ...adminState, simulationCount: newCount });
                console.log(`[Simulación] Procesando mensaje de admin como cliente (${newCount} restantes)`);
                await processIncomingMessage(message);
                return;
            }
        }

        const body = (message.body || '').trim().toLowerCase();

        if (body === '!liberar masivo' || body === 'liberar masivo') {
            let count = 0;
            for (const [key, val] of userStates.entries()) {
                let stateStr = typeof val === 'object' ? val.state : val;
                if (stateStr === 'waiting_human') {
                    userStates.delete(key);
                    count++;
                }
            }
            await message.reply(`✅ *Liberación masiva completada!*\nSe reactivó el bot para ${count} clientes que estaban en espera.`);
            return;
        }

        if (body.startsWith('!bot') || body.startsWith('!liberar') || body.startsWith('liberar ')) {
            let targetPhone = body.replace('!bot', '').replace('!liberar', '').replace('liberar', '').trim().replace(/\D/g, '');
            if (!targetPhone && !message.from.includes('@g.us')) {
                targetPhone = userId.replace(/\D/g, '');
            }

            if (targetPhone) {
                const targetId = targetPhone + '@c.us';
                userStates.delete(targetId);
                await client.sendMessage(targetId, '🤖 *BOT REACTIVADO*: Un asesor me ha pedido retomar la atención automática. ¿En qué puedo ayudarte?');
                await message.reply(`✅ Bot reactivado para ${targetPhone}`);
            } else {
                await message.reply('❌ Por favor especifica el número (ej: !bot 57311...)');
            }
            return;
        }

        if (body.toLowerCase().startsWith('confirmar_cobros ')) {
            const phone = body.split(' ')[1].replace(/\D/g, '');
            const targetId = phone + '@c.us';
            if (pendingConfirmations.has(targetId)) {
                const records = pendingConfirmations.get(targetId);
                const fs = require('fs');
                const path = require('path');
                const file = path.join(__dirname, 'pending_charges.json');
                let existing = [];
                try { existing = JSON.parse(fs.readFileSync(file, 'utf8') || '[]'); } catch (e) { }
                const entry = { requester: targetId, records, timestamp: new Date().toISOString() };
                existing.push(entry);
                fs.writeFileSync(file, JSON.stringify(existing, null, 2));
                for (const r of records) {
                    const dest = r.phone + '@c.us';
                    await client.sendMessage(dest, `Se ha generado un cobro para *${r.name}* solicitado por ${targetId}. Por favor, responde si este pago fue procesado.`);
                }
                pendingConfirmations.delete(targetId);
                await message.reply('Cobros confirmados y enviados.');
            } else {
                await message.reply('No encontré cobros pendientes para ese usuario.');
            }
        }
    }

    // Comandos de Grupo / Admin
    const cleanLowerBody = (message.body || '').toLowerCase().trim();
    const isRestartCommand = (message.from === GROUP_ID || ADMIN_GROUP_IDS.includes(message.from) || isFromAdmin) && (
        cleanLowerBody === '@restart' ||
        cleanLowerBody === '!restart' ||
        cleanLowerBody === '@reiniciar' ||
        cleanLowerBody === '!reiniciar' ||
        cleanLowerBody.startsWith('@bot restart') ||
        cleanLowerBody.startsWith('@bot reiniciar')
    );

    if (isRestartCommand) {
        console.log(`[RESTART] 🔄 Comando de reinicio recibido de ${message.author || message.from}: "${message.body}"`);
        const confirmMsg = '🔄 *REINICIANDO SERVICIO DEL BOT...*\n\nAplicando cambios y reiniciando proceso en PM2. En unos segundos el bot estará activo nuevamente con la última versión.';
        try {
            await message.reply(confirmMsg);
        } catch (e) {
            await client.sendMessage(message.from, confirmMsg).catch(() => {});
        }
        const { exec } = require('child_process');
        setTimeout(() => {
            exec('pm2 restart sheerit-api whatbot', (err, stdout, stderr) => {
                if (err) console.error('[RESTART] Error ejecutando pm2 restart:', err);
                else console.log('[RESTART] pm2 restart ejecutado:', stdout);
            });
        }, 1200);
        return;
    }

    const isBotCommand = (message.from === GROUP_ID || ADMIN_GROUP_IDS.includes(message.from) || isFromAdmin) && message.body && message.body.toLowerCase().startsWith('@bot');
    const isReplyConfirmation = (message.from === GROUP_ID || ADMIN_GROUP_IDS.includes(message.from)) && message.hasQuotedMsg && (
        ['si', 'ya', 'listo', 'confirmado', 'vale', 'ok', 'claro'].includes(message.body.toLowerCase().trim()) ||
        message.body.toLowerCase().includes('confirmar') ||
        message.body.toLowerCase().includes('si me llego')
    );

    if (isBotCommand || isReplyConfirmation) {
        // Comandos de sistema directos sin delay de IA
        if (isBotCommand) {
            const rawCmd = message.body ? message.body.toLowerCase().replace('@bot', '').trim() : '';
            if (rawCmd === 'renovar-onedrive' || rawCmd === 'renovar onedrive' || rawCmd === 'vincular-onedrive' || rawCmd === 'conectar-onedrive') {
                const { startOneDriveRenewal } = require('./oneDriveAuthService');
                await message.reply('⏳ Generando código de vinculación para Microsoft OneDrive / Excel Online...');
                try {
                    const renewalPromise = startOneDriveRenewal(async (info) => {
                        const authMsg = `🔗 *VINCULACIÓN DE ONEDRIVE / EXCEL ONLINE*\n\n` +
                            `Para restaurar o renovar la sincronización directa con OneDrive, sigue estos 2 pasos:\n\n` +
                            `1️⃣ Abre el enlace en tu navegador o celular:\n👉 ${info.verificationUri}\n\n` +
                            `2️⃣ Introduce este código de verificación:\n👉 *${info.userCode}*\n\n` +
                            `⚠️ *Nota:* Tienes unos minutos para ingresar el código y otorgar los permisos. Una vez completado, el bot guardará las credenciales y reanudará el sync automáticamente.`;
                        await message.reply(authMsg);
                    });

                    const result = await renewalPromise;
                    if (result && result.success) {
                        await message.reply('✅ *¡ONEDRIVE CONECTADO CON ÉXITO!*\nEl nuevo token ha sido guardado y la sincronización en vivo con "neflis_negro.xlsx" está activa.');
                    }
                } catch (err) {
                    await message.reply(`❌ Error en la vinculación de OneDrive: ${err.message}`);
                }
                return;
            }

            if (rawCmd === 'estado' || rawCmd === 'salud' || rawCmd === 'status') {
                const { getOneDriveHealth } = require('./apiService');
                const { getOneDriveTokenInfo } = require('./oneDriveAuthService');
                const tokenInfo = getOneDriveTokenInfo();
                const health = getOneDriveHealth();

                let statusText = `📊 *ESTADO Y SALUD DEL SISTEMA* 📊\n\n`;
                statusText += `☁️ *OneDrive / Excel Online:* ${health.status === 'ONLINE' ? '🟢 ONLINE' : '🔴 CON PROBLEMAS'}\n`;
                statusText += `• Último sync exitoso: ${health.lastSyncSuccess ? new Date(health.lastSyncSuccess).toLocaleString('es-CO', { timeZone: 'America/Bogota' }) : 'N/A'}\n`;
                if (health.lastError) {
                    statusText += `• Último error: ${health.lastError}\n`;
                }
                statusText += `• Token configurado: ${tokenInfo.exists ? '✅ Sí' : '❌ No'}\n`;
                if (tokenInfo.updatedAt) {
                    statusText += `• Token actualizado: ${new Date(tokenInfo.updatedAt).toLocaleString('es-CO', { timeZone: 'America/Bogota' })}\n`;
                }
                statusText += `\n🤖 *Antigravity CLI (agy):* 🟢 ACTIVO\n`;
                statusText += `📱 *WhatsApp Web:* 🟢 CONECTADO\n`;
                statusText += `\n_Para renovar OneDrive usa: *@bot renovar-onedrive*_`;

                await message.reply(statusText);
                return;
            }
        }

        const { detectAdminIntent } = require('./aiService');
        const adminAI = await detectAdminIntent(message.body);
        console.log(`[Admin AI] Intención detectada: ${adminAI.intent} para ${adminAI.target_user || adminAI.target}`);

        if (adminAI.intent === 'dormir_bot') {
            setGlobalBotSleepState(true, 'whatsapp_admin');
            await message.reply('😴 Modo dormido activado, jefe.');
            return;
        } else if (adminAI.intent === 'despertar_bot') {
            setGlobalBotSleepState(false, 'whatsapp_admin');
            await message.reply('😃 ¡He despertado, jefe! Vuelvo a atender a los clientes.');
            return;
        } else if (adminAI.intent === 'liberar_bot') {
            const { handleBatchUnanswered } = require('./adminService');
            if (message.body.toLowerCase().includes('masivo') || message.body.toLowerCase().includes('pendientes')) {
                await handleBatchUnanswered(message, client, userStates, processIncomingMessage);
            } else {
                // Liberar a uno solo
                let targetPhone = (adminAI.target_user || adminAI.target) ? (adminAI.target_user || adminAI.target).replace(/\D/g, '') : null;
                let targetId = targetPhone ? targetPhone + '@c.us' : (isFromAdmin && !message.from.includes('@g.us') ? message.to : null);

                if (targetId) {
                    userStates.delete(targetId);
                    await client.sendMessage(targetId, '🤖 *BOT REACTIVADO*: Un asesor me ha pedido retomar la atención automática. ¿En qué puedo ayudarte?');
                    await message.reply(`✅ Bot reactivado para ${targetId.replace('@c.us', '')}`);
                } else {
                    await message.reply('❌ No pude saber a quién liberar, jefe.');
                }
            }
            return;
        } else if (adminAI.intent === 'enviar_credenciales') {
            let targetPlat = (adminAI.target_platform || '').trim();
            const bodyLower = (message.body || '').toLowerCase();

            // Fallback para extraer plataforma si el AI no la detectó o viene vacía
            const platKeywords = [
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

            if (!targetPlat) {
                for (const pk of platKeywords) {
                    if (pk.aliases.some(alias => bodyLower.includes(alias))) {
                        targetPlat = pk.key;
                        break;
                    }
                }
            }

            const cleanPlat = (str) => (str || '').toString().toLowerCase().replace(/[^a-z0-9]/g, '');
            const targetPlatNorm = cleanPlat(targetPlat);

            const isPlatMatch = (rowPlat) => {
                if (!targetPlatNorm) return true;
                const rNorm = cleanPlat(rowPlat);
                if (!rNorm) return false;

                if (targetPlatNorm.includes('hbo') || targetPlatNorm.includes('max')) {
                    return (rNorm.includes('hbo') || rNorm.includes('max')) && !rNorm.includes('claude');
                }
                if (targetPlatNorm.includes('crunchy')) {
                    return rNorm.includes('crunchy');
                }
                if (targetPlatNorm === 'appleone') {
                    return rNorm.includes('appleone') || (rNorm.includes('apple') && rNorm.includes('one'));
                }
                if (targetPlatNorm === 'appletv') {
                    return rNorm.includes('appletv') || (rNorm.includes('apple') && rNorm.includes('tv'));
                }
                if (targetPlatNorm === 'apple') {
                    return rNorm.includes('apple');
                }
                if (targetPlatNorm.includes('amazon') || targetPlatNorm.includes('prime')) {
                    return rNorm.includes('amazon') || rNorm.includes('prime');
                }
                return rNorm.includes(targetPlatNorm) || targetPlatNorm.includes(rNorm);
            };

            let targetEmail = adminAI.target_email || (adminAI.target_user && adminAI.target_user.includes('@') ? adminAI.target_user.trim() : null);
            if (!targetEmail) {
                const emailMatch = message.body.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
                if (emailMatch) targetEmail = emailMatch[0].trim();
            }

            let targetPhone = null;
            if (adminAI.target_user && !adminAI.target_user.includes('@')) {
                const digits = adminAI.target_user.replace(/\D/g, '');
                if (digits.length >= 10 && digits.length <= 15) {
                    targetPhone = digits.length === 10 ? '57' + digits : digits;
                }
            }
            if (!targetPhone) {
                const phoneMatch = message.body.match(/57\s*3\d{2}\s*\d{7}|3\d{9}/);
                if (phoneMatch) {
                    const digits = phoneMatch[0].replace(/\D/g, '');
                    if (digits.length === 10) targetPhone = '57' + digits;
                    else if (digits.length > 10) targetPhone = digits;
                }
            }

            try {
                const { fetchRawData } = require('./apiService');
                const allRows = await fetchRawData(3, 2500, true);
                
                let targetRow = null;
                const cleanEmail = targetEmail ? targetEmail.toLowerCase().trim() : null;

                if (cleanEmail) {
                    if (targetPlatNorm) {
                        // 1. Coincidencia exacta con correo de la cuenta + plataforma requerida
                        targetRow = allRows.find(r => {
                            const m = String(r.correo || r.Correo || '').toLowerCase().trim();
                            const s = String(r.Streaming || r.Plataforma || '');
                            return m === cleanEmail && isPlatMatch(s);
                        });

                        // 2. Coincidencia con customer mail + plataforma requerida
                        if (!targetRow) {
                            targetRow = allRows.find(r => {
                                const cm = String(r['customer mail'] || r['Customer Mail'] || r.customerMail || '').toLowerCase().trim();
                                const s = String(r.Streaming || r.Plataforma || '');
                                return cm === cleanEmail && isPlatMatch(s);
                            });
                        }

                        // 3. Coincidencia parcial con plataforma requerida
                        if (!targetRow) {
                            targetRow = allRows.find(r => {
                                const m = String(r.correo || r.Correo || '').toLowerCase().trim();
                                const cm = String(r['customer mail'] || r['Customer Mail'] || r.customerMail || '').toLowerCase().trim();
                                const s = String(r.Streaming || r.Plataforma || '');
                                return (m.includes(cleanEmail) || cm.includes(cleanEmail)) && isPlatMatch(s);
                            });
                        }
                    } else {
                        // Sin plataforma especificada en el comando:
                        // 1. Coincidencia exacta con correo de la cuenta
                        targetRow = allRows.find(r => {
                            const m = String(r.correo || r.Correo || '').toLowerCase().trim();
                            return m === cleanEmail;
                        });

                        // 2. Coincidencia con customer mail (correo personal del cliente)
                        if (!targetRow) {
                            targetRow = allRows.find(r => {
                                const cm = String(r['customer mail'] || r['Customer Mail'] || r.customerMail || '').toLowerCase().trim();
                                return cm === cleanEmail;
                            });
                        }

                        // 3. Coincidencia parcial
                        if (!targetRow) {
                            targetRow = allRows.find(r => {
                                const m = String(r.correo || r.Correo || r['customer mail'] || r['Customer Mail'] || '').toLowerCase().trim();
                                return m.includes(cleanEmail);
                            });
                        }
                    }
                }

                if (!targetRow && targetPhone) {
                    targetRow = allRows.find(r => {
                        const numDigits = String(r.numero || r.Numero || '').replace(/\D/g, '');
                        const waDigits = String(r.whatsapp || r.Whatsapp || '').replace(/\D/g, '');
                        const phoneMatch = (numDigits && (numDigits === targetPhone || ('57' + numDigits) === targetPhone || numDigits.endsWith(targetPhone.slice(-10)))) ||
                                           (waDigits && (waDigits === targetPhone || ('57' + waDigits) === targetPhone || waDigits.endsWith(targetPhone.slice(-10))));
                        const s = String(r.Streaming || r.Plataforma || '');
                        return phoneMatch && isPlatMatch(s);
                    });
                }
                
                if (!targetRow && targetPlatNorm) {
                    targetRow = allRows.find(r => {
                        const s = String(r.Streaming || r.Plataforma || '');
                        const w = String(r.whatsapp || '').trim();
                        const num = String(r.numero || '').trim();
                        const n = String(r.Nombre || r.nombre || '').toLowerCase().trim();
                        const isFree = (!w || w.length < 5) && (!num || num.length < 5) && (!n || n === 'libre' || n.includes('libre'));
                        return isPlatMatch(s) && isFree;
                    });
                }

                if (targetRow) {
                    const { extractIptvAccessUrl } = require('./aiService');
                    const finalPlat = (targetRow.Streaming || targetRow.Plataforma || targetPlat || 'Servicio').toUpperCase();
                    const accountEmail = (targetRow.correo || targetRow.Correo || targetRow['E-mail'] || '').toString().trim();
                    const accountPass = (targetRow.contraseña || targetRow.Contraseña || targetRow.clave || targetRow.Clave || targetRow.password || targetRow.Password || '').toString().trim();
                    const accountPin = (targetRow['pin perfil'] || targetRow.pin || targetRow.PIN || targetRow.Pin || '').toString().trim();
                    const accountVenc = (targetRow.vencimiento || targetRow.Vencimiento || '').toString().trim();
                    const accessUrl = extractIptvAccessUrl(targetRow, finalPlat);

                    const urlLine = accessUrl ? `\n🌐 *Link/Servidor:* ${accessUrl}` : '';
                    const pinLine = accountPin ? `\n📌 *PIN:* \`${accountPin}\`` : '';
                    const vencStr = accountVenc ? `\n📅 *Vence:* ${accountVenc}` : '';

                    let sent = false;
                    let recipientDesc = "";

                    if (targetPhone) {
                        const targetJid = targetPhone + '@c.us';
                        const credMsg = `🤖 ¡Hola! Un asesor de nuestro equipo te envía las credenciales de acceso de *${finalPlat}*:\n\n` +
                            `📺 *Plataforma:* ${finalPlat}\n` +
                            `📧 *Usuario:* \`${accountEmail}\`\n` +
                            `🔑 *Contraseña:* \`${accountPass}\`${urlLine}${pinLine}${vencStr}\n\n` +
                            `¡Que disfrutes tu servicio! 😊`;
                        try {
                            await client.sendMessage(targetJid, credMsg);
                            sent = true;
                            recipientDesc = `+${targetPhone}`;
                        } catch (sendErr) {
                            console.error(`[enviar_credenciales] Error enviando WhatsApp a ${targetJid}:`, sendErr.message);
                        }
                    } else if (cleanEmail) {
                        // Solo enviar por WhatsApp si cleanEmail es el correo personal de un cliente (customer mail)
                        // y NO la cuenta maestra
                        const isMasterAccountEmail = (accountEmail.toLowerCase() === cleanEmail);
                        if (!isMasterAccountEmail) {
                            const custRow = allRows.find(r => {
                                const cm = String(r['customer mail'] || r['Customer Mail'] || r.customerMail || '').toLowerCase().trim();
                                const s = String(r.Streaming || r.Plataforma || '');
                                return cm === cleanEmail && isPlatMatch(s);
                            });
                            if (custRow) {
                                const cNum = String(custRow.numero || custRow.Numero || '').replace(/\D/g, '');
                                const cWa = String(custRow.whatsapp || custRow.Whatsapp || '').replace(/\D/g, '');
                                const rawPhone = (cNum.length >= 10 && cNum.length <= 15) ? cNum : ((cWa.length >= 10 && cWa.length <= 15) ? cWa : null);
                                if (rawPhone) {
                                    const custPhone = rawPhone.length === 10 ? '57' + rawPhone : rawPhone;
                                    const targetJid = custPhone + '@c.us';
                                    const credMsg = `🤖 ¡Hola! Un asesor de nuestro equipo te envía las credenciales de acceso de *${finalPlat}*:\n\n` +
                                        `📺 *Plataforma:* ${finalPlat}\n` +
                                        `📧 *Usuario:* \`${accountEmail}\`\n` +
                                        `🔑 *Contraseña:* \`${accountPass}\`${urlLine}${pinLine}${vencStr}\n\n` +
                                        `¡Que disfrutes tu servicio! 😊`;
                                    try {
                                        await client.sendMessage(targetJid, credMsg);
                                        sent = true;
                                        recipientDesc = `${targetEmail} (+${custPhone})`;
                                    } catch (sendErr) {
                                        console.error(`[enviar_credenciales] Error enviando WhatsApp a ${targetJid}:`, sendErr.message);
                                    }
                                }
                            }
                        }
                    }

                    if (sent) {
                        await message.reply(`✅ Credenciales de *${finalPlat}* enviadas con éxito a *${recipientDesc}* 🚀\n\n📧 Cuenta: \`${accountEmail}\``);
                    } else {
                        // Responder en el grupo con los datos completos de la cuenta
                        const targetRowPlat = String(targetRow.Streaming || targetRow.Plataforma || targetPlat || '');
                        const allProfileRows = allRows.filter(r => {
                            const m = String(r.correo || r.Correo || '').toLowerCase().trim();
                            const s = String(r.Streaming || r.Plataforma || '');
                            const isEmailMatch = accountEmail && m === accountEmail.toLowerCase();
                            // Filtrar estrictamente perfiles pertenecientes a la plataforma de esta cuenta
                            const isRowPlatMatch = targetRowPlat ? isPlatMatch(s) : true;
                            return isEmailMatch && isRowPlatMatch;
                        });

                        let detailsMsg = `✅ Credenciales de *${finalPlat}* localizadas:\n\n` +
                            `📧 *Correo:* \`${accountEmail}\`\n` +
                            `🔑 *Contraseña:* \`${accountPass}\`` +
                            `${urlLine}${pinLine}${vencStr}`;

                        if (allProfileRows.length > 1) {
                            detailsMsg += `\n\n👥 *Perfiles asignados (${allProfileRows.length}):*`;
                            allProfileRows.forEach((r, idx) => {
                                const pName = r.Nombre || r.nombre || `Perfil ${idx + 1}`;
                                const pPin = (r['pin perfil'] || r.pin) ? ` (PIN: ${r['pin perfil'] || r.pin})` : '';
                                const pCust = (r.whatsapp || r.numero) ? ` - ${r.whatsapp || r.numero}` : ' (Libre)';
                                detailsMsg += `\n  • ${pName}${pPin}${pCust}`;
                            });
                        }

                        await message.reply(detailsMsg);
                    }
                } else {
                    await message.reply(`⚠️ No encontré una cuenta libre o registrada de *${targetPlat || 'la plataforma solicitada'}* para *${targetEmail || targetPhone || 'ese criterio'}*.`);
                }
            } catch (err) {
                console.error("Error en enviar_credenciales admin:", err);
                await message.reply(`❌ Ocurrió un error al procesar el envío de credenciales: ${err.message}`);
            }
            return;
        } else if (adminAI.intent === 'dame_cuenta') {
            const { handleAdminForceRetrieve } = require('./adminService');
            await handleAdminForceRetrieve(message, adminAI.target_platform || adminAI.target_user || message.body, client, adminAI.target_user);
            return;
        } else if ((adminAI.intent === 'confirmar_pago' || isReplyConfirmation) && !/\bcobros?\b/i.test(message.body || '')) {
            const { handleAdminPaymentConfirmation } = require('./adminService');
            let targetPhone = adminAI.target_user ? adminAI.target_user.replace(/\D/g, '') : null;

            // Fallback manual si la IA no detectó el número pero está en el texto (soporta LIDs de 14 dígitos y celulares de 10-12 dígitos)
            if (!targetPhone) {
                const regex = /6\d{13}|9\d{13}|57\s*3\d{2}\s*\d{7}|3\d{9}/;
                const match = message.body.match(regex);
                if (match) targetPhone = match[0].replace(/\s+/g, '');
            }

            let targetId = null;
            if (targetPhone) {
                if (targetPhone.includes('@')) {
                    targetId = targetPhone;
                } else if (targetPhone.length > 12) {
                    // Es un LID
                    targetId = targetPhone + '@lid';
                    if (!userStates.has(targetId)) {
                        const matchingKey = Array.from(userStates.keys()).find(k => k.includes(targetPhone));
                        if (matchingKey) targetId = matchingKey;
                    }
                } else {
                    targetId = (targetPhone.length === 10 ? '57' + targetPhone : targetPhone) + '@c.us';
                }
            }

            // Prioridad: 1. Quoted Message, 2. Target Phone, 3. globalLastPaymentUserId
            if (isReplyConfirmation) {
                const quotedMsg = await message.getQuotedMessage();
                const phoneRegex = /(6\d{13})|(9\d{13})|(57\d{10})|(\d{10})/;
                const match = quotedMsg.body.match(phoneRegex);
                if (match) {
                    let num = match[0];
                    if (num.length > 12) {
                        targetId = num + '@lid';
                    } else {
                        if (num.length === 10) num = '57' + num;
                        targetId = num + '@c.us';
                    }
                } else if (quotedMsg.from !== client.info.wid._serialized) {
                    targetId = quotedMsg.from;
                }
            }

            if (!targetId && globalLastPaymentUserId) {
                console.log(`[Admin Logic] No se halló ID en comando, usando memoria global: ${globalLastPaymentUserId}`);
                targetId = globalLastPaymentUserId;
            }

            if (targetId) {
                const cmd = adminAI.months ? `confirmar ${adminAI.months} meses` : "confirmar";
                await handleAdminPaymentConfirmation(message, cmd, client, userStates, targetId);
            } else {
                await message.reply('❌ No pude identificar al cliente para confirmar el pago, jefe. Intenta poniendo el número o respondiendo al reporte del cliente.');
            }
            return;
        } else if (adminAI.intent === 'programar_mensaje') {
            let recipients = [];
            const isCredentialsRequest = message.body.toLowerCase().includes('credenciales') ||
                message.body.toLowerCase().includes('cuenta');

            const isPinOnlyRequest = message.body.toLowerCase().includes('pin') &&
                (message.body.toLowerCase().includes('unicamente') ||
                    message.body.toLowerCase().includes('únicamente') ||
                    message.body.toLowerCase().includes('solo') ||
                    message.body.toLowerCase().includes('solamente'));

            // Intentar detectar lista de destinatarios (Nombre + Teléfono) en el cuerpo del mensaje
            const lines = message.body.split('\n');
            const parsedRecipients = [];
            const otherLines = [];

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                // Expresión regular para detectar un Nombre seguido de un Teléfono de 10 a 20 caracteres (dígitos, espacios, etc)
                // Ejemplo: Wilson Garcia  57 313 3495828
                const match = trimmed.match(/^([a-zA-ZáéíóúÁÉÍÓÚñÑ\s]+)\s+([\d\s+-]{10,20})$/);
                if (match) {
                    const name = match[1].trim();
                    const phone = match[2].replace(/\D/g, '');
                    if (phone.length >= 10 && phone.length <= 15) {
                        parsedRecipients.push({ name, phone });
                        continue;
                    }
                }
                otherLines.push(line);
            }

            if (parsedRecipients.length > 0) {
                const otherText = otherLines.join('\n');
                const quoteMatch = otherText.match(/[“"«]([^”"»]+)[”"»]/s);
                let msgToSend = '';
                if (quoteMatch) {
                    msgToSend = quoteMatch[1].trim();
                } else {
                    msgToSend = otherText
                        .replace(/@bot\s+envia\s+un\s+mensaje\s+a\s+estos\s+destinatarios\s+diciendo/gi, '')
                        .replace(/@bot\s+envia\s+mensaje/gi, '')
                        .trim();
                    msgToSend = msgToSend.replace(/^[“"«]/, '').replace(/[”"»]$/, '').trim();
                }

                parsedRecipients.forEach(rec => {
                    const targetId = rec.phone + '@c.us';
                    recipients.push({
                        targetId,
                        targetName: rec.name,
                        messageText: msgToSend
                    });
                });
            }

            if (recipients.length === 0) {

                // Caso A: El destinatario es una o varias cuentas de correo/plataformas (ej: sheerpremium@gmail.com, elizabetdiagama, sheerit6)
                let isEmailOrAccountTarget = false;
                let targetUserStr = (adminAI.target_user || '').toLowerCase().trim();
                let targetAccounts = targetUserStr.replace(/\by\b/g, ',').split(',').map(t => t.trim()).filter(t => t.length > 0);

                const { fetchRawData } = require('./apiService');
                let rawData = [];
                try {
                    rawData = await fetchRawData();
                } catch (err) {
                    console.error('Error fetching raw data for programar_mensaje:', err.message);
                }

                if (targetAccounts.length > 0 && rawData.length > 0) {
                    isEmailOrAccountTarget = targetAccounts.some(acc => {
                        if (acc.includes('@')) return true;
                        return rawData.some(row => {
                            const email = (row.correo || row.Correo || '').toString().toLowerCase();
                            return email.includes(acc) && acc.length >= 4;
                        });
                    });
                }

                if (isEmailOrAccountTarget) {
                    try {
                        const matchingRows = rawData.filter(row => {
                            const rowEmail = (row.correo || row.Correo || '').toString().toLowerCase().trim();
                            const rowPlat = (row.Streaming || row.streaming || '').toString().toLowerCase();
                            const platFilter = adminAI.target_platform ? adminAI.target_platform.toLowerCase().trim() : '';

                            const emailMatch = targetAccounts.some(acc => {
                                if (acc.includes('@') && acc.includes('.')) {
                                    return rowEmail === acc;
                                }
                                return rowEmail.includes(acc) && acc.length >= 4;
                            });
                            const platMatch = platFilter ? rowPlat.includes(platFilter) : true;
                            const hasPhone = row.numero || row.whatsapp;

                            const isExtra = rowPlat.includes('extra');
                            if (isCredentialsRequest && isExtra) return false;

                            return emailMatch && platMatch && hasPhone;
                        });

                        if (matchingRows.length === 0) {
                            await message.reply(`❌ Jefe, no encontré a ningún cliente asignado a las cuentas *${targetAccounts.join(', ')}* en el Excel.`);
                            return;
                        }

                        matchingRows.forEach(row => {
                            const tel = (row.numero || row.whatsapp).toString().replace(/\D/g, '');
                            const targetId = (tel.startsWith('57') ? tel : '57' + tel) + '@c.us';
                            const targetName = row.Nombre || row.nombre || 'Cliente';

                            let msgToSend = adminAI.message_text || '';
                            if (isPinOnlyRequest) {
                                const streamingName = (row.Streaming || 'Streaming').toUpperCase();
                                const pin = row['pin perfil'] || row['pin'] || 'Sin PIN';
                                msgToSend = `📍 *PIN / INVITACIÓN DE PERFIL ${streamingName}*\n\n${pin}`;
                            } else if (isCredentialsRequest || msgToSend.toLowerCase().includes('credenciales') || msgToSend.trim().length <= 5) {
                                const { extractIptvAccessUrl } = require('./aiService');
                                const streamingName = (row.Streaming || 'Streaming').toUpperCase();
                                const pin = row['pin perfil'] || row['pin'] || '';
                                const iptvUrl = extractIptvAccessUrl(row, streamingName);
                                msgToSend = `🔐 *CREDENCIALES ${streamingName}*\n\n📧 Correo: ${row.correo}\n🔒 Clave: ${row.contraseña}${iptvUrl ? `\n🌐 Link/Servidor: ${iptvUrl}` : ''}${pin ? `\n🔢 PIN: ${pin}` : ''}`;
                            }

                            recipients.push({
                                targetId,
                                targetName,
                                messageText: msgToSend
                            });
                        });
                    } catch (err) {
                        console.error('Error buscando destinatarios por email:', err.message);
                        await message.reply(`❌ Error al consultar los clientes de esa cuenta en Excel: ${err.message}`);
                        return;
                    }
                } else {
                    // Caso B: Destinatario único (nombre, teléfono o "este cliente")
                    let targetId = null;
                    let targetName = null;

                    if (adminAI.target_user === 'este cliente' || (!adminAI.target_user && !message.from.includes('@g.us'))) {
                        targetId = userId;
                        targetName = 'este cliente';
                    } else if (adminAI.target_user) {
                        const cleanTarget = adminAI.target_user.replace(/\D/g, '');
                        if (cleanTarget.length >= 8) {
                            targetId = (cleanTarget.startsWith('57') ? cleanTarget : '57' + cleanTarget) + '@c.us';
                            targetName = cleanTarget;
                        } else {
                            // Buscar por nombre
                            const { searchContactByName } = require('./googleContactsService');
                            let foundPhone = await searchContactByName(adminAI.target_user);

                            if (!foundPhone) {
                                const { fetchRawData } = require('./apiService');
                                try {
                                    const rawData = await fetchRawData();
                                    const userRow = rawData.find(r => {
                                        const rowName = (r.Nombre || r['Nombre Completo'] || "").toString().toLowerCase();
                                        return rowName.includes(adminAI.target_user.toLowerCase());
                                    });
                                    if (userRow && userRow.numero) {
                                        const tel = userRow.numero.toString().replace(/\D/g, '');
                                        foundPhone = tel.startsWith('57') ? tel : '57' + tel;
                                    }
                                } catch (e) {
                                    console.error('Error buscando nombre en Excel para programar:', e.message);
                                }
                            }

                            if (foundPhone) {
                                targetId = foundPhone.includes('@') ? foundPhone : foundPhone + '@c.us';
                                targetName = adminAI.target_user;
                            }
                        }
                    }

                    if (!targetId) {
                        await message.reply('❌ Jefe, no pude identificar al cliente al que deseas enviarle el mensaje. Por favor especifica su nombre o número.');
                        return;
                    }

                    // Generar credenciales si fue solicitado
                    let msgToSend = adminAI.message_text || '';
                    if (isPinOnlyRequest) {
                        const { getAccountsByPhone } = require('./apiService');
                        try {
                            const phoneNumber = targetId.replace('@c.us', '').replace(/\D/g, '');
                            const userAccounts = await getAccountsByPhone(phoneNumber);
                            const platFilter = adminAI.target_platform || '';
                            const targetAccount = userAccounts.find(a => (a.Streaming || '').toLowerCase().includes(platFilter.toLowerCase()));
                            if (targetAccount) {
                                const streamingName = (targetAccount.Streaming || 'Streaming').toUpperCase();
                                const pin = targetAccount['pin perfil'] || targetAccount['pin'] || 'Sin PIN';
                                msgToSend = `📍 *PIN / INVITACIÓN DE PERFIL ${streamingName}*\n\n${pin}`;
                            } else {
                                await message.reply(`❌ Jefe, no encontré ninguna cuenta de *${platFilter.toUpperCase() || 'Streaming'}* activa para el cliente.`);
                                return;
                            }
                        } catch (err) {
                            console.error('Error buscando PIN único para programar:', err.message);
                        }
                    } else if (isCredentialsRequest || msgToSend.toLowerCase().includes('credenciales') || msgToSend.trim().length <= 5) {
                        const { getAccountsByPhone } = require('./apiService');
                        const { formatDirectCredentials } = require('./aiService');
                        try {
                            const phoneNumber = targetId.replace('@c.us', '').replace(/\D/g, '');
                            const userAccounts = await getAccountsByPhone(phoneNumber, null, true);
                            const platFilter = adminAI.target_platform || '';

                            const formatted = formatDirectCredentials(userAccounts, platFilter);
                            if (formatted) {
                                msgToSend = formatted;
                            } else if (msgToSend.trim().length === 0) {
                                await message.reply(`❌ Jefe, no encontré ninguna cuenta activa de *${platFilter.toUpperCase() || 'Streaming'}* para el cliente.`);
                                return;
                            }
                        } catch (err) {
                            console.error('Error buscando credenciales para programar:', err.message);
                        }
                    }

                    if (!msgToSend || msgToSend.trim().length === 0) {
                        await message.reply('❌ Jefe, no detecté el contenido del mensaje que quieres enviar.');
                        return;
                    }

                    recipients.push({
                        targetId,
                        targetName,
                        messageText: msgToSend
                    });
                }
            }

            // 3. Procesar envíos (programados o con confirmación obligatoria previa)
            if (adminAI.scheduled_time) {
                const { scheduleNewMessage } = require('./scheduledMessageService');
                let successCount = 0;
                let lastFormattedTime = '';

                for (const rec of recipients) {
                    try {
                        const result = await scheduleNewMessage(client, rec.targetId, rec.messageText, adminAI.scheduled_time);
                        lastFormattedTime = result.formattedTime;
                        successCount++;
                    } catch (err) {
                        console.error(`Error programando a ${rec.targetId}:`, err.message);
                    }
                }

                if (successCount === 0) {
                    await message.reply('❌ Jefe, no se pudo programar el envío a ningún destinatario.');
                } else if (recipients.length === 1) {
                    await message.reply(`📅 *MENSAJE PROGRAMADO CON ÉXITO*\n\n👤 *Cliente:* ${recipients[0].targetName} (@${recipients[0].targetId.replace('@c.us', '')})\n🕒 *Envío:* ${lastFormattedTime}\n📝 *Mensaje:* "${recipients[0].messageText.substring(0, 100)}..."`);
                } else {
                    await message.reply(`📅 *DIFUSIÓN PROGRAMADA CON ÉXITO*\n\n📧 *Cuenta:* ${adminAI.target_user}\n👥 *Destinatarios:* ${successCount} clientes programados.\n🕒 *Envío:* ${lastFormattedTime}`);
                }
            } else {
                // ENVIOS INMEDIATOS: Pedir confirmación OBLIGATORIA al jefe para evitar desastres
                userStates.set(userId, {
                    state: 'awaiting_admin_broadcast_confirmation',
                    payload: {
                        status: 'pending_confirmation',
                        action_type: 'broadcast',
                        is_prerendered: true, // Indica que el mensaje ya está pre-renderizado y no debe alterarse
                        target_account: adminAI.target_user,
                        platform: adminAI.target_platform || 'Streaming',
                        new_password: '',
                        custom_message: recipients[0].messageText,
                        only_fields: isPinOnlyRequest ? ['pin perfil'] : [],
                        count: recipients.length,
                        recipients: recipients.map(r => ({
                            tel: r.targetId.replace('@c.us', ''),
                            nombre: r.targetName,
                            pin_perfil: r.messageText // Mensaje pre-renderizado individual
                        }))
                    },
                    timestamp: Date.now()
                });

                const preview = recipients[0].messageText;
                await message.reply(`📢 *PREPARANDO ENVÍO INMEDIATO DE DIFUSIÓN*\n\n📧 *Cuenta:* ${adminAI.target_user}\n👥 *Destinatarios:* ${recipients.length} clientes.\n\n📝 *Vista previa del mensaje a enviar:*\n---\n${preview}\n---\n\n¿Deseas proceder con el envío masivo inmediato a los ${recipients.length} clientes? Responde *sí* para confirmar o *no* para cancelar.`);
            }
            return;
        }

        // Fallback a lógica antigua para comandos específicos no manejados por IA
        let command = "";
        if (isBotCommand) {
            command = message.body.toLowerCase().replace('@bot', '').trim();
        }

        if (command.startsWith('autorizar')) {
            const parts = command.split(' ');
            if (parts.length < 3) {
                await message.reply('❌ Formato: @bot autorizar [contacts/gmail] [codigo] [email_opcional]');
            } else {
                const service = parts[1].toLowerCase();
                const code = parts[2];
                const email = parts[3] ? parts[3].toLowerCase().trim() : null;
                const { getOAuth2Client, clearCachedClient } = require('./googleAuthService');
                if (email) clearCachedClient(service, email);
                await message.reply(`⏳ Intentando autorizar servicio ${service}${email ? ' para ' + email : ''} con el código proporcionado...`);
                try {
                    const auth = await getOAuth2Client(service, code, email);
                    if (auth) {
                        await message.reply(`✅ Servicio ${service}${email ? ' (' + email + ')' : ''} autorizado y token guardado correctamente.`);
                    } else {
                        await message.reply(`❌ No se pudo autorizar el servicio ${service}. Revisa los logs.`);
                    }
                } catch (e) {
                    await message.reply(`❌ Error al autorizar: ${e.message}`);
                }
            }
            return;
        } else if (command === 'pruebas' || command === 'prueba de escritura') {
            const { executeTestMode } = require('./adminService');
            await executeTestMode(message, client);
            return;
        } else if (command === 'si, prueba de escritura' || command === 'sí, prueba de escritura') {
            await message.reply('🧪 Iniciando prueba de escritura verificada...');
            const { recordNewSale, suggestFreeSlotsForManualItems } = require('./salesRegistryService');
            const { fetchRawData } = require('./apiService');

            // Dummy state para forzar escritura en una fila de Netflix
            const dummyState = {
                nombre: "TEST_IA_VERIFICADO",
                items: [{ platform: { name: "Netflix" } }],
                subscriptionType: 'mensual'
            };

            // Intentar escribir
            const results = await recordNewSale(userId, dummyState, "TEST_VERIFICACION_API");

            if (results && results.some(r => r.status === 'success')) {
                const successMatch = results.find(r => r.status === 'success');
                const targetRow = successMatch.index;
                await message.reply(`⏳ Escritura enviada a la fila ${targetRow}. Verificando persistencia con la API de lectura...`);

                // Esperar un momento para que Azure procese el cambio
                await new Promise(r => setTimeout(r, 3000));

                // Volver a leer para confirmar
                const freshData = await fetchRawData();
                const verifiedRow = freshData[targetRow - 2]; // 0-indexed in array

                if (verifiedRow && (verifiedRow.Nombre === "TEST_IA_VERIFICADO" || verifiedRow.nombre === "TEST_IA_VERIFICADO")) {
                    await message.reply(`✅ *¡CONFIRMADO!*\nLa API de lectura detectó el cambio en la fila ${targetRow}. La comunicación Escritura -> Excel -> Lectura es 100% correcta.`);
                } else {
                    await message.reply(`⚠️ *AVISO*: La escritura se envió con éxito, pero la API de lectura aún no muestra el cambio (puede ser delay de sincronización de OneDrive). Por favor revisa el Excel manualmente en unos segundos.`);
                }
            } else {
                await message.reply(`❌ *FALLO EN PRUEBA*\nNo se encontró cupo disponible para probar o la API de Azure devolvió un error.`);
            }
            return;
        } else if (command.includes('confirmar') || command.includes('si me llego') || command.includes('si la recibi')) {
            await handleAdminPaymentConfirmation(message, command, client, userStates, null);
            return;
        } else if (command === '' || command === 'funciones' || command === 'comandos') {
            await showAdminFunctions(message);
            return;
        } else if (command === 'ayuda' || command === 'manual' || command === 'help') {
            await showDetailedHelp(message);
            return;
        } else if (command.startsWith('enviale medios') || command.startsWith('medios')) {
            await handleSendManualPaymentMethods(message, command, client, userStates);
            return;
        } else if (command.includes('credencial') || command.includes('credenciales')) {
            const { handleSendCredentialsCommand, handleSendBulkCredentials } = require('./adminService');
            const { getAccountsByPhone } = require('./apiService');
            const isEmailOrPhone = command.includes('@') || /573\d{9}|3\d{9}/.test(command);
            if (isEmailOrPhone) {
                await handleSendCredentialsCommand(message, command, client, getAccountsByPhone, userStates);
            } else {
                await handleSendBulkCredentials(message, command, client, getAccountsByPhone, userStates);
            }
            return;
        } else {
            // --- Admin Data Queries (Dashboard Conversacional) ---
            // Si el comando @bot no coincide con nada rígido, usar IA para consultar datos o conversar
            const { processAdminQuery } = require('./adminQueries');

            // Resolución de texto de consulta
            let queryText = command; // Usamos el comando ya limpio
            const isAffirmative = ['si', 'sí', 'dale', 'ok', 'yes', 'proceder', 'confirmar'].includes(queryText.toLowerCase());

            // Recalcular estados para asegurar frescura
            const freshAdminState = userStates.get(userId);
            const freshIsAwaitingConfirm = freshAdminState && freshAdminState.state === 'awaiting_admin_broadcast_confirmation';
            const freshIsAwaitingSuggestion = freshAdminState && freshAdminState.state === 'awaiting_admin_suggestion_selection';

            if (queryText.length > 0) {
                // --- CASO 1: Respuesta afirmativa ("si", "dale") ---
                if (isAffirmative && (freshIsAwaitingConfirm || freshIsAwaitingSuggestion)) {
                    if (freshIsAwaitingSuggestion) {
                        if (freshAdminState.payload && freshAdminState.payload.options && freshAdminState.payload.options.length === 1) {
                            const selectedPlatform = freshAdminState.payload.options[0];
                            const { fetchRawData } = require('./apiService');
                            const rawData = await fetchRawData();
                            const resultDirect = await processAdminQuery(message, selectedPlatform, userStates, client, freshAdminState.originalFilters, rawData);
                            if (resultDirect && resultDirect.filteredData) await handleAdminResultLogic(resultDirect.filteredData, userId, userStates, message, freshIsAwaitingConfirm, freshAdminState);
                            return;
                        }
                    }
                    const result = await processAdminQuery(message, queryText, userStates, client, freshAdminState);
                    if (result && result.filteredData) await handleAdminResultLogic(result.filteredData, userId, userStates, message, freshIsAwaitingConfirm, freshAdminState);
                    return;
                }

                // --- CASO 1.5: Cancelar Broadcast ---
                if (freshIsAwaitingConfirm && !isAffirmative) {
                    const isNegative = ['no', 'cancelar', 'abortar', 'detener'].includes(queryText.toLowerCase());
                    if (isNegative) {
                        userStates.delete(userId);
                        await message.reply("🚫 *Envío masivo cancelado.*");
                        return;
                    }
                    // Si no es negativo ni afirmativo, dejamos que pase a Caso 3 para que processAdminQuery
                    // lo trate como un refinamiento contextual (ej. "descarta los extra").
                }

                // --- CASO 2: Selección directa de plataforma en estado de sugerencia ---
                if (freshIsAwaitingSuggestion && !isAffirmative) {
                    const { fetchRawData } = require('./apiService');
                    const rawData = await fetchRawData();
                    const resultDirect = await processAdminQuery(message, queryText, userStates, client, freshAdminState.originalFilters, rawData);
                    if (resultDirect && resultDirect.filteredData) await handleAdminResultLogic(resultDirect.filteredData, userId, userStates, message, freshIsAwaitingConfirm, freshAdminState);
                    return;
                }

                // --- CASO 3: Consulta general (Data o Conversación) ---
                const result = await processAdminQuery(message, queryText, userStates, client, freshAdminState);
                if (result && result.filteredData) {
                    await handleAdminResultLogic(result.filteredData, userId, userStates, message, freshIsAwaitingConfirm, freshAdminState);
                }
                return;
            }
        }
        return;
    }

    // MANEJO CONVERSACIONAL DEL GRUPO ADMIN (Respuestas)
    if (message.from === GROUP_ID || ADMIN_GROUP_IDS.includes(message.from)) {
        const groupStateData = userStates.get(message.from) || userStates.get(GROUP_ID);
        if (groupStateData && typeof groupStateData === 'object') {
            const gState = groupStateData.state;
            const targetResponse = message.body.trim();

            if (gState === 'awaiting_target_for_credentials') {
                const { handleSendBulkCredentials } = require('./adminService');
                const { getAccountsByPhone } = require('./apiService');
                await handleSendBulkCredentials(message, `${groupStateData.platform} ${targetResponse}`, client, getAccountsByPhone, userStates, true);
                userStates.delete(GROUP_ID);
                return;
            } else if (gState === 'awaiting_target_for_payment_methods') {
                await handleSendManualPaymentMethods(message, `medios ${targetResponse}`, client, userStates, true);
                userStates.delete(GROUP_ID);
                return;
            } else if (gState === 'awaiting_admin_broadcast_confirmation' || gState === 'awaiting_admin_suggestion_selection') {
                const isAffirmative = ['si', 'sí', 'dale', 'ok', 'yes', 'proceder', 'confirmar'].includes(targetResponse.toLowerCase());
                if (isAffirmative) {
                    const { processAdminQuery } = require('./adminQueries');
                    const result = await processAdminQuery(message, targetResponse, userStates, client);
                    const isAwaitingConfirm = gState === 'awaiting_admin_broadcast_confirmation';
                    if (result && result.filteredData) {
                        await handleAdminResultLogic(result.filteredData, GROUP_ID, userStates, message, isAwaitingConfirm, groupStateData);
                    }
                    return;
                }
            }
        }
    }

    let cleanBody = combinedBody;
    if (cleanBody.startsWith('"') && cleanBody.endsWith('"')) {
        cleanBody = cleanBody.slice(1, -1).trim();
    }

    // --- GENERAL CODE INTERCEPTOR (Netflix, Disney+, Max, Amazon, GPT, Apple, etc.) ---
    async function tryHandleVerificationCodeRequest(rawInputText, hasVisualMedia = false, isCodeScreenFromImage = false, codeScreenMeta = null) {
        const lowerBody = String(rawInputText || '').trim().toLowerCase();
        const hasConfirmedCodeScreen = Boolean(isCodeScreenFromImage && codeScreenMeta && (codeScreenMeta.screenStage === 'pre_otp_action' || codeScreenMeta.screenStage === 'awaiting_code_input'));
        if (!lowerBody && !hasConfirmedCodeScreen) return false;

        // Si la imagen muestra una pantalla PREVIA a generar el código/enlace (ej. Netflix "Ver temporalmente" / "Actualizar Hogar",
        // Disney+ "Estoy fuera de casa", botón "Enviar código/correo" aún sin presionar), indicar PRIMERO el paso a paso
        // antes de consultar el buzón o preguntar genéricamente de qué cuenta necesita el código.
        if (isCodeScreenFromImage && codeScreenMeta && codeScreenMeta.screenStage === 'pre_otp_action') {
            const prePlat = String(codeScreenMeta.inferredPlatform || '').toLowerCase();
            const preDesc = String(codeScreenMeta.ocrDescription || '').toLowerCase();
            try {
                const { getAccountsByPhone } = require('./apiService');
                const preAccounts = await getAccountsByPhone(realPhone, foundName).catch(() => []);
                const matchedAcc = prePlat
                    ? (preAccounts || []).find(a => (a.Streaming || '').toLowerCase().includes(prePlat))
                    : null;
                const mailHint = matchedAcc && matchedAcc.correo
                    ? `\n📧 *Tu cuenta registrada:* \`${String(matchedAcc.correo).trim().toLowerCase()}\``
                    : '';

                if (prePlat === 'netflix' || preDesc.includes('netflix') || preDesc.includes('ver temporalmente') || preDesc.includes('hogar')) {
                    const phoneDigits = String(realPhone || '').replace(/\D/g, '');
                    const portalLink = phoneDigits ? `https://sheerit.co/actualizar?tel=${phoneDigits}` : 'https://sheerit.co/actualizar';
                    await message.reply(
                        `🤖 ¡Hola! Veo en tu captura que todavía falta solicitar el código/enlace en pantalla (no es que tu clave esté mal 😉).${mailHint}\n\n` +
                        `Sigue estos pasos primero:\n` +
                        `1️⃣ En tu TV o pantalla, presiona *"Ver temporalmente"* (o *"Actualizar Hogar"* / *"Esta es mi cuenta"*).\n` +
                        `2️⃣ En la siguiente pantalla, elige *"Enviar email"* o *"Enviar código"*.\n` +
                        `3️⃣ Apenas lo envíes, entra aquí para recibir tu código/enlace al instante: ${portalLink} (o escríbeme *"ya lo envié"* / *"código"*). 📲✨`
                    );
                    return true;
                }

                if (prePlat === 'disney' || preDesc.includes('disney') || preDesc.includes('fuera de casa')) {
                    await message.reply(
                        `🤖 ¡Hola! Veo en tu captura que primero debes solicitar el código desde tu pantalla.${mailHint}\n\n` +
                        `1️⃣ Selecciona *"Estoy fuera de casa"* o *"Actualizar Hogar"*.\n` +
                        `2️⃣ Presiona *"Enviar código"* al correo.\n` +
                        `3️⃣ Apenas te muestre la casilla para digitar el código, escríbeme *"código disney"* (o *"ya lo envié"*) y te lo entrego al instante. 📲✨`
                    );
                    return true;
                }

                const platTitle = prePlat ? prePlat.toUpperCase() : 'tu plataforma';
                await message.reply(
                    `🤖 ¡Hola! Veo en tu pantalla de *${platTitle}* que primero debes presionar el botón para enviar el código o enlace al correo.${mailHint}\n\n` +
                    `1️⃣ Presiona *"Enviar código"* / *"Enviar correo"* / *"Continuar"* en tu pantalla.\n` +
                    `2️⃣ Apenas lo presiones, escríbeme aquí *"código${prePlat ? ' ' + prePlat : ''}"* y validamos el buzón al instante para entregártelo. 📲✨`
                );
                return true;
            } catch (preErr) {
                console.warn('[Code Interceptor pre_otp_action] Error guiando paso a paso:', preErr.message);
            }
        }

        const wantsCodeKeywords = [
            'código', 'codigo', 'codigoo', 'codigooo', 'actualizar hogar', 'mi codigo', 'mi código',
            'enviar código', 'enviar codigo', 'el código', 'el codigo', 'code',
            'pide codigo', 'pide código', 'authenticator', 'token', 'verificacion', 'verificación',
            'envia el codigo', 'envía el código', 'mandar codigo', 'mandar código',
            'claucode', 'claudecode', 'claude code', 'codigo claude', 'código claude',
            'inicio de sesion', 'inicio de sesión', 'iniciar sesion', 'iniciar sesión'
        ];
        const platformsSupported = [
            'netflix', 'disney', 'claude', 'claucode', 'claudecode', 'cloud', 'max', 'hbo', 'prime', 'amazon', 'gpt', 'chatgpt', 'openai',
            'youtube', 'spotify', 'paramount', 'apple', 'canva',
            'crunchyroll', 'vix', 'gamma', 'microsoft'
        ];
        const paymentConfirmationStatesList = [
            'awaiting_payment_confirmation',
            'waiting_admin_confirmation',
            'awaiting_payment_autofill_confirmation',
            'awaiting_payment_renewal_confirmation',
            'awaiting_payment_multi_renewal_selection',
            'awaiting_netflix_operator_post_payment'
        ];
        const isRecentPaymentState = currentStateData && paymentConfirmationStatesList.includes(currentStateData.state) && (!currentStateData.timestamp || (Date.now() - currentStateData.timestamp < 4 * 3600 * 1000));
        const hasPaymentWord = lowerBody.includes('qr') || lowerBody.includes('barras') || lowerBody.includes('pago') || lowerBody.includes('comprobante') || lowerBody.includes('recibo') || lowerBody.includes('abono') || lowerBody.includes('transferencia');
        const isPurchaseOrPriceQuery = /\b(comprar|precio|valor|cu[aá]nto\s+cuesta|cotizar|renovar|renovaci[oó]n|pagu[eé]|pagar|pago|anticipad[oa]|adelantad[oa]|vence|vencimiento|cuentas?\s+bancarias?)\b/i.test(lowerBody);
        const hasExplicit2faWord = /\b(c[oó]dig[oó]+|code|2fa|token)\b/i.test(lowerBody);
        const isPasswordIssueReport = /\b(contrase[nñ]a|contrasena|clave)\b/i.test(lowerBody) && !hasExplicit2faWord;
        const isAccessLossOrSupportComplaint = isPasswordIssueReport || /\b(no\s+(tengo|tendr[eé]|voy\s+a\s+tener)\s+acceso|no\s+he\s+tenido\s+acceso|sin\s+acceso|no\s+funciona|ni\s+ayer|desactivad[oa]|suspendid[oa]|vencid[oa]|no\s+me\s+deja\s+entrar|(?:pasaron|pas[oó]|volvi[oó]|cambi[oó])\s+a\s+gratis|en\s+gratis|plan\s+gratis|cuenta\s+gratis|versi[oó]n\s+gratuita)\b/i.test(lowerBody);
        const isBankingOrNonStreamingContext = /\b(cuentas?\s+bancarias?|banco|nequi|bancolombia|daviplata|tarjeta|salir\s+del\s+pa[ií]s)\b/i.test(lowerBody);
        const hasAccessRequestKeyword = !isPurchaseOrPriceQuery && !isAccessLossOrSupportComplaint && !isBankingOrNonStreamingContext && (lowerBody.includes('necesito acceso') || lowerBody.includes('dame acceso') || lowerBody.includes('quiero acceso') || /\bacceso\s+a\s+(la\s+|mi\s+)?(cuenta|plataforma|netflix|disney|amazon|prime|claude|max|hbo|spotify|youtube|gpt|chatgpt)\b/i.test(lowerBody));
        const isNegatedCodeInBody = /\b(no\s+(?:(?:he|eh|hab[ií]a|estoy)\s+)?(?:enviado|pedido|solicitado|pidiendo|solicitando|envi[eé]|ped[ií]|solicit[eé]|quiero|necesito|mande|mand[eé]|me\s+pide)\s+(?:el\s+|un\s+|ning[uú]n\s+)?c[oó]digo|nunca\s+(?:ped[ií]|solicit[eé]|he\s+pedido|eh\s+pedido)\s+(?:el\s+|un\s+|ning[uú]n\s+)?c[oó]digo|c[oó]digo\s+de\s+error|error[\s-]*code|error\s+\d+)\b/i.test(lowerBody);
        const hasExplicitCodeKeyword = !isNegatedCodeInBody && (wantsCodeKeywords.some(kw => lowerBody.includes(kw)) || hasAccessRequestKeyword || /\b(c[oó]dig[oó]+|code)\b/i.test(lowerBody) || /clau(de)?\s*code/i.test(lowerBody));
        const isWaitingHumanWithMediaOnly = Boolean(currentStateData && currentStateData.state === 'waiting_human' && hasVisualMedia && !hasExplicitCodeKeyword);
        const allowImageCodeInHumanChat = !isWaitingHumanWithMediaOnly || (hasConfirmedCodeScreen && Boolean(codeScreenMeta && codeScreenMeta.inferredPlatform));
        const isPaymentOrReceipt = (isRecentPaymentState && (hasPaymentWord || (!hasExplicitCodeKeyword && !hasConfirmedCodeScreen))) || (hasVisualMedia && hasPaymentWord);
        let hasCodeKeyword = (hasExplicitCodeKeyword || (hasConfirmedCodeScreen && allowImageCodeInHumanChat)) && !isPaymentOrReceipt && !(isAccessLossOrSupportComplaint && !hasExplicit2faWord) && !isNegatedCodeInBody;
        const { isCodeFailureReport, isEmailOtpScreenOrRequest } = require('./totpService');
        const isGenericAckOnly = /^(ya|listo)[\s?!.]*$/i.test(lowerBody.trim());
        const isExpiredLinkReport = /(?:enlace|link)\s+(?:de\s+(?:acceso|inicio|claude|canva)\s+)?(?:se\s+)?(?:ha\s+|a\s+|est[aá]\s+)?(?:expir[oó]|espir[oó]|expirad[oa]|espirad[oa]|venci[oó]|vencid[oa]|caduc[oó]|caducad[oa]|no\s+(?:sirve|funciona))/i.test(lowerBody);
        const isCodeFollowUpMsg = !isPasswordIssueReport && (isCodeFailureReport(lowerBody) || isExpiredLinkReport || /^(ya\s*(lo\s*)?(envi[eé]|ped[ií]|solicit[eé]|mand[eé])|ya|listo|no\s*(me\s*)?llega|no\s+lo\s+tengo|a[uú]n\s+no|todav[ií]a\s+no)[\s?!.]*$/i.test(lowerBody.trim()) || (lowerBody.split(/\s+/).length <= 6 && (lowerBody.includes('ya lo envie') || lowerBody.includes('ya lo envié') || lowerBody.includes('ya lo pedi') || lowerBody.includes('ya lo pedí') || lowerBody.includes('no lo tengo') || lowerBody.includes('no me llega'))));
        if (!hasCodeKeyword && !isPaymentOrReceipt && !isRecentPaymentState && isCodeFollowUpMsg) {
            const recentHist = (await getChatHistoryText(message).catch(() => '')).toLowerCase();
            const histLines = recentHist.split('\n').map(l => l.trim()).filter(Boolean);
            const lastBotLine = [...histLines].reverse().find(l => l.startsWith('bot:') || l.startsWith('🤖') || l.includes('🤖')) || '';
            const codePromptKeywords = ['código', 'codigo', 'continuar con correo', 'claucode', 'claude.ai', 'claude', 'enlace', 'link', 'sheerit.co/l/', 'enviar código', 'enviar codigo', '2fa'];
            const paymentPromptKeywords = ['comprobante', 'activar tu servicio', 'renovar tu servicio', 'operador de internet', 'localidad o municipio'];
            const isLastBotPayment = paymentPromptKeywords.some(kw => lastBotLine.includes(kw));
            const isLastBotCode = codePromptKeywords.some(kw => lastBotLine.includes(kw));
            if (!isLastBotPayment && (isGenericAckOnly ? isLastBotCode : codePromptKeywords.some(kw => recentHist.includes(kw)))) {
                hasCodeKeyword = true;
            }
        }
        const hasPlatformKeyword = platformsSupported.some(p => lowerBody.includes(p));
        const isQuestionOrCode = (lowerBody === '?' || wantsCodeKeywords.some(kw => lowerBody === kw) || /\b(c[oó]dig[oó]+|code)\b/i.test(lowerBody) || /clau(de)?\s*code/i.test(lowerBody)) && !isPaymentOrReceipt && !isNegatedCodeInBody;

        if (!hasCodeKeyword && !(isQuestionOrCode && hasPlatformKeyword)) {
            return false;
        }

        try {
            const { getAccountsByPhone } = require('./apiService');
            const userAccounts = await getAccountsByPhone(realPhone, foundName);

            // Si el cliente está preguntando procedimentalmente CÓMO pedir el código o cómo iniciar sesión
            const isCodeHowToQuestion = /\b(c[oó]mo\s+(hago\s+para\s+|puedo\s+|se\s+hace\s+para\s+)?(pido|pedir|solicito|solicitar|obtener|consigo|conseguir|pide|solicita)\s+(el\s+|un\s+)?c[oó]digo)\b/i.test(lowerBody) ||
                /\b(c[oó]mo\s+(es\s+(eso\s+|lo\s+)?del\s+|funciona\s+(el\s+)?|obtengo\s+(el\s+)?|llega\s+el\s+)c[oó]digo)\b/i.test(lowerBody) ||
                /\b(d[oó]nde\s+(pongo|ingreso|digito|meto|coloco)\s+(el\s+)?c[oó]digo)\b/i.test(lowerBody) ||
                /\b(para\s+qu[eé]\s+es\s+el\s+c[oó]digo)\b/i.test(lowerBody) ||
                /\b(c[oó]mo\s+(hago\s+para\s+|puedo\s+)?(inicio|iniciar)\s+sesi[oó]n)\b/i.test(lowerBody);

            if (isCodeHowToQuestion) {
                let howToMsg = `🤖 *¿Cómo ingresar a tu cuenta y pedir el código de verificación?*\n\n` +
                    `Para acceder a tu servicio, sigue estos sencillos pasos:\n\n` +
                    `1️⃣ *Abre la app o página web* de tu plataforma.\n` +
                    `2️⃣ *Ingresa con tu correo asignado*:\n`;

                if (userAccounts && userAccounts.length > 0) {
                    userAccounts.forEach(acc => {
                        const plat = (acc.Streaming || 'Servicio').toUpperCase();
                        const mail = (acc.correo || '').trim().toLowerCase();
                        const pin = acc['pin perfil'] || acc['Nombre'] || '';
                        howToMsg += `   • *${plat}*: \`${mail}\`${pin ? ` (Perfil: ${pin})` : ''}\n`;
                    });
                } else {
                    howToMsg += `   • Ingresa el correo electrónico que te asignamos en tu compra.\n`;
                }

                howToMsg += `\n3️⃣ Presiona *'Continuar'*, *'Iniciar sesión'* o *'Enviar código'*. En ese momento la plataforma enviará el código temporal a nuestro buzón seguro.\n` +
                    `4️⃣ Tan pronto tu pantalla te pida el código temporal de verificación, me escribes aquí: *'código'* (o por ejemplo *'código claude'*) y te lo entregaré al instante. 📲✨`;

                await message.reply(howToMsg);
                return true;
            }

            if (userAccounts.length > 0) {
                let targetAccount = null;

                // 0. Si el usuario envió un correo explícito en su mensaje, buscar por ese correo directamente
                const emailInMsg = lowerBody.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
                if (emailInMsg) {
                    const directEmail = emailInMsg[0].toLowerCase().trim();
                    const accByEmail = userAccounts.find(a => (a.correo || "").toLowerCase().trim() === directEmail);
                    if (accByEmail) {
                        targetAccount = accByEmail;
                    } else {
                        targetAccount = {
                            correo: directEmail,
                            Streaming: userAccounts[0] ? userAccounts[0].Streaming : 'AMAZON'
                        };
                    }
                }

                // 1. Intentar buscar coincidencia directa por plataforma si no se especificó correo
                if (!targetAccount) {
                    const matchedPlatform = platformsSupported.find(p => lowerBody.includes(p));
                    if (matchedPlatform) {
                        targetAccount = userAccounts.find(c => {
                            const streamingName = (c.Streaming || "").toLowerCase();
                            if (matchedPlatform === 'hbo' || matchedPlatform === 'max') {
                                return (streamingName.includes('hbo') || streamingName.includes('max')) && !streamingName.includes('claude');
                            }
                            if (matchedPlatform === 'amazon' || matchedPlatform === 'prime') {
                                return streamingName.includes('amazon') || streamingName.includes('prime');
                            }
                            if (matchedPlatform === 'claude' || matchedPlatform === 'claucode' || matchedPlatform === 'claudecode' || matchedPlatform === 'cloud') {
                                return streamingName.includes('claude');
                            }
                            if (matchedPlatform === 'openai' || matchedPlatform === 'gpt' || matchedPlatform === 'chatgpt') {
                                return streamingName.includes('gpt') || streamingName.includes('chatgpt');
                            }
                            return streamingName.includes(matchedPlatform);
                        });
                    }

                    // Si especificó una plataforma pero no está entre sus cuentas activas, no usar fallbacks
                    if (matchedPlatform && !targetAccount) {
                        const activePlats = Array.from(new Set(userAccounts.map(a => (a.Streaming || "").toUpperCase()).filter(Boolean))).join(', ');
                        const platDisplayName = (matchedPlatform === 'claucode' || matchedPlatform === 'claudecode' || matchedPlatform === 'cloud') ? 'CLAUDE' : matchedPlatform.toUpperCase();
                        await message.reply(
                            `🤖 Veo que solicitas un código para *${platDisplayName}*, pero no tienes una cuenta activa de esa plataforma vinculada a tu número de WhatsApp. ${activePlats ? `Actualmente solo tienes activo: *${activePlats}*` : 'No tienes servicios activos con nosotros'}.\n\n` +
                            `Si esa cuenta está registrada a nombre de *otro número o persona*, ¿el titular de ese otro número *ya te autorizó como número invitado*? 🤔\n` +
                            `• Si aún no te ha autorizado, el titular puede agregarte en segundos entrando con su número en https://sheerit.co/actualizar/ (botón *"Agregar número invitado"*) o escribiéndonos desde su WhatsApp.\n` +
                            `• Si ya te autorizó o deseas adquirir/renovar *${platDisplayName}*, indícamelo por aquí para ayudarte. 😊`
                        );
                        return true;
                    }
                }

                const isExplicitNonOtpPlatformCode = hasExplicit2faWord && /\b(iptv|magis)\b/i.test(lowerBody);
                const validCodeAccounts = userAccounts.filter(acc => {
                    const streamLower = (acc.Streaming || "").trim().toLowerCase();
                    if (!streamLower || !(acc.correo || "").trim()) return false;
                    if (!isExplicitNonOtpPlatformCode && (streamLower.includes('iptv') || streamLower.includes('magis'))) return false;
                    return true;
                });

                // 2. Si no hay coincidencia directa (y no se especificó plataforma ajena), pero solo tiene 1 cuenta, usar esa
                if (!targetAccount && validCodeAccounts.length === 1) {
                    targetAccount = validCodeAccounts[0];
                }

                const codeOptions = {
                    ocrText: String(rawInputText || ''),
                    isEmailCodeScreen: isEmailOtpScreenOrRequest(rawInputText)
                };

                // 3. Si tiene varias, presentar opciones para evitar errores o falsos supuestos
                if (!targetAccount && validCodeAccounts.length > 1) {
                    let msg = `🤖 Veo que tienes registradas múltiples cuentas activas. ¿De cuál de ellas necesitas el código de verificación?\n\n`;
                    validCodeAccounts.forEach((acc, idx) => {
                        const platName = (acc.Streaming || "").toUpperCase();
                        const email = (acc.correo || "").trim().toLowerCase();
                        const profile = acc['pin perfil'] || acc['Nombre'] || "";
                        const profileStr = profile ? ` (Perfil: ${profile})` : "";
                        msg += `${idx + 1} - *${platName}* - ${email}${profileStr}\n`;
                    });
                    msg += `\n*Responde únicamente con el número de la opción que deseas.* 📲`;

                    await message.reply(msg);

                    userStates.set(userId, {
                        state: 'awaiting_code_account_selection',
                        candidates: validCodeAccounts,
                        timestamp: Date.now(),
                        nombre: foundName,
                        codeOptions
                    });
                    return true;
                }

                if (targetAccount) {
                    await processAccountVerificationCode(message, userId, targetAccount, realPhone, client, userStates, codeOptions);
                    return true;
                }
            }
        } catch (e) {
            console.error("Error en interceptor general de códigos:", e);
        }
        return false;
    }

    const activePaymentStates = [
        'awaiting_payment_autofill_confirmation',
        'awaiting_payment_renewal_confirmation',
        'awaiting_payment_multi_renewal_selection',
        'awaiting_netflix_operator_post_payment',
        'awaiting_payment_confirmation',
        'waiting_admin_confirmation'
    ];
    const inActivePaymentState = currentStateData && activePaymentStates.includes(currentStateData.state) && (!currentStateData.timestamp || (Date.now() - currentStateData.timestamp < 4 * 3600 * 1000));
    if (!isMedia && !inActivePaymentState && await tryHandleVerificationCodeRequest(cleanBody, Boolean(message.hasMedia))) {
        return;
    }

    if (cleanBody.toLowerCase().startsWith("hola, estoy interesado en")) {
        message.body = cleanBody;
        await handleSubscriptionInterest(message, userId, userStates, client, GROUP_ID);
        return;
    }

    let mediaData = [];
    if (isMedia) {
        // --- MANEJO DE MULTIMEDIA (LOTE) ---
        const history = await getChatHistoryText(message);

        try {
            const crypto = require('crypto');
            const seenMsgIds = new Set();
            const seenMediaHashes = new Set();
            for (const m of messages) {
                const mId = m && m.id && m.id._serialized ? String(m.id._serialized) : null;
                if (mId) {
                    if (seenMsgIds.has(mId)) continue;
                    seenMsgIds.add(mId);
                }
                const media = await downloadMediaWithRetry(m);
                if (media && media.data && media.mimetype) {
                    const cleanMime = media.mimetype.split(';')[0].trim();
                    const isAudio = m.type === 'ptt' || m.type === 'audio' || cleanMime.startsWith('audio/');
                    if (isAudio) {
                        try {
                            const { transcribeAudioWithGemini } = require('./aiService');
                            console.log(`[AUDIO DETECTED] 🎙️ Nota de voz de @${userId}. Transcribiendo con Gemini...`);
                            const audioText = await transcribeAudioWithGemini({ data: media.data, mimeType: cleanMime });
                            if (audioText) {
                                console.log(`[AUDIO TRANSCRIBED] 🎙️ Transcripción: "${audioText}"`);
                                m.body = audioText;
                                m.isAudioNote = true;
                                if (!message.body) message.body = audioText;
                                else message.body += `\n${audioText}`;
                            }
                        } catch (audioErr) {
                            console.error("[AUDIO ERROR] Error transcribiendo audio:", audioErr.message);
                        }
                    } else {
                        const mediaHash = crypto.createHash('sha256').update(String(media.data)).digest('hex');
                        if (seenMediaHashes.has(mediaHash)) {
                            console.log(`[MEDIA DEDUP] ♻️ Imagen duplicada omitida en el lote para @${userId} (hash=${mediaHash.slice(0, 12)})`);
                            continue;
                        }
                        seenMediaHashes.add(mediaHash);
                        mediaData.push({ data: media.data, mimeType: cleanMime });
                    }
                }
            }
        } catch (err) {
            console.error("Error descargando multimedia del lote:", err.message);
        }

        // Si solo se enviaron notas de voz (sin fotos/imágenes adjuntas), desactivar isMedia para no confundir al bot
        if (mediaData.length === 0 && messages.some(m => m.isAudioNote)) {
            isMedia = false;
        }

        // Ejecutar también el interceptor general de códigos sobre transcripciones de notas de voz
        if (messages.some(m => m.isAudioNote) && (message.body || '').trim()) {
            const audioHandledAsCode = await tryHandleVerificationCodeRequest(message.body, mediaData.length > 0);
            if (audioHandledAsCode) {
                console.log(`[Audio Code Interceptor] 🎙️ Solicitud de código en nota de voz atendida automáticamente para @${userId}.`);
                return;
            }
        }

        if (mediaData.length === 0 && !messages.some(m => m.isAudioNote) && cleanBody) {
            if (await tryHandleVerificationCodeRequest(cleanBody, false)) {
                return;
            }
        }

        // --- INTERCEPTOR GLOBAL DE PAGOS ---
        if (mediaData.length > 0) {
            const batchText = messages.map(m => m.body).filter(b => b).join('\n');
            const receiptContext = `[TEXTO EN ESTE LOTE: ${batchText}]\n\n${history}`;
            const checks = [];
            for (const img of mediaData) {
                const singleCheck = await isPaymentReceipt(img, receiptContext);
                if (singleCheck) checks.push(singleCheck);
            }
            const validChecks = checks.filter(c => c.isReceipt);
            let check = checks[0] || { isReceipt: false, amount: null, bank: null, destinationKey: null, destinationName: null };
            if (validChecks.length > 0) {
                const rawReceipts = validChecks.flatMap(c => Array.isArray(c.receipts) && c.receipts.length > 0 ? c.receipts : [{ amount: c.amount, bank: c.bank, transactionReference: c.transactionReference, receiptDate: c.receiptDate }]);
                const seenReceiptKeys = new Set();
                const allReceipts = [];
                for (const r of rawReceipts) {
                    const refNorm = String(r && r.transactionReference ? r.transactionReference : '').trim().toUpperCase();
                    if (refNorm) {
                        const key = `${refNorm}|${Number(r.amount) || 0}|${String(r.receiptDate || '').trim()}`;
                        if (seenReceiptKeys.has(key)) continue;
                        seenReceiptKeys.add(key);
                    }
                    allReceipts.push(r);
                }
                const totalAmount = allReceipts.reduce((sum, r) => sum + (Number(r && r.amount) || 0), 0);
                check = {
                    ...validChecks[0],
                    isReceipt: true,
                    amount: totalAmount > 0 ? totalAmount : validChecks[0].amount,
                    receipts: allReceipts,
                    inferredPlatform: validChecks.map(c => c.inferredPlatform).find(Boolean) || validChecks[0].inferredPlatform || null
                };
            }
            const rawCodeScreenCheck = checks.find(c => c && c.isCodeScreen === true) || null;
            const credentialErrorCheck = checks.find(c => c && c.isCredentialError === true) || null;
            const codeScreenPlatform = (rawCodeScreenCheck && rawCodeScreenCheck.inferredPlatform) || (credentialErrorCheck && credentialErrorCheck.inferredPlatform) || checks.map(c => c && c.inferredPlatform).find(Boolean) || check.inferredPlatform || '';
            const combinedProfileOcrText = `${cleanBody || ''} ${rawCodeScreenCheck?.ocrDescription || ''} ${check?.ocrDescription || ''}`.toLowerCase();
            const isProfileSelectionScreen = [
                'quién anda ahí', 'quien anda ahi', 'quién está ahí', 'quien esta ahi',
                'editar perfiles', 'añadir perfil', 'anadir perfil', 'agregar perfil',
                'selecciona tu perfil', 'pantalla de perfiles', 'perfiles de usuario',
                'cuál es el mío', 'cual es el mio', 'cuál es mi perfil', 'cual es mi perfil'
            ].some(kw => combinedProfileOcrText.includes(kw));
            const isCredentialOrNonOtpScreen = Boolean(credentialErrorCheck) || isProfileSelectionScreen || ['iptv', 'magis'].includes(String(codeScreenPlatform || '').toLowerCase());
            const codeScreenCheck = !isCredentialOrNonOtpScreen ? rawCodeScreenCheck : null;
            const confirmedStage = codeScreenCheck && (codeScreenCheck.screenStage === 'pre_otp_action' || codeScreenCheck.screenStage === 'awaiting_code_input') ? codeScreenCheck.screenStage : null;
            const hasCodeScreenImage = Boolean(codeScreenCheck && confirmedStage);
            const codeScreenMeta = hasCodeScreenImage ? {
                inferredPlatform: codeScreenPlatform,
                ocrDescription: codeScreenCheck.ocrDescription || '',
                screenStage: confirmedStage
            } : null;
            console.log(`[PAYMENT INTERCEPTOR DEBUG] Result check: isReceipt=${check.isReceipt}, isCodeScreen=${hasCodeScreenImage}, isCredentialError=${Boolean(credentialErrorCheck)}, stage=${codeScreenMeta?.screenStage || 'n/a'}, amount=${check.amount}, bank=${check.bank}, platform=${codeScreenPlatform || check.inferredPlatform}, receipts=${Array.isArray(check.receipts) ? check.receipts.length : 1}`);

            if (!check.isReceipt && !isCredentialOrNonOtpScreen && (cleanBody || hasCodeScreenImage)) {
                const codeInputText = [cleanBody, codeScreenPlatform].filter(Boolean).join(' ').trim();
                if (await tryHandleVerificationCodeRequest(codeInputText, true, hasCodeScreenImage, codeScreenMeta)) {
                    return;
                }
            }

            if (check.isReceipt) {
                const receiptCheck = await validatePaymentReceiptFreshnessAndRef(check, userId);
                if (!receiptCheck.valid) {
                    if (receiptCheck.reason === 'already_received_same_user') {
                        await message.reply(
                            `¡Tranquilo! 😊 Ya recibimos este mismo comprobante (Ref. *${receiptCheck.ref}*) hace un momento y quedó registrado en nuestro sistema. ` +
                            `Ya avisé a un asesor para verificar que tu renovación/servicio haya quedado aplicado correctamente.`
                        );
                        userStates.set(userId, {
                            ...(userStates.get(userId) || {}),
                            state: 'waiting_human',
                            waiting_human_mode: 'advisor',
                            advisorReason: `Cliente reenvió comprobante reciente (Ref ${receiptCheck.ref}) — verificar aplicación`,
                            clientWaitingSince: Date.now()
                        });
                        try {
                            const groupChat = await client.getChatById(GROUP_ID);
                            if (groupChat) {
                                await groupChat.sendMessage(`🔁 *REENVÍO DE COMPROBANTE RECIENTE* (@${realPhone || userId})\nRef: \`${receiptCheck.ref}\` ($${check.amount || '?'})\n⚠️ El cliente volvió a enviar el mismo comprobante reciente; revisar si su renovación/venta quedó aplicada.`);
                            }
                        } catch (_) {}
                        return;
                    }
                    const rejectText = receiptCheck.reason === 'duplicate_ref'
                        ? `🤖 Revisé tu comprobante y la referencia *${receiptCheck.ref}* ya fue utilizada anteriormente en nuestro sistema. Por favor envía un comprobante de un pago nuevo para procesar tu solicitud. 😊`
                        : `🤖 Revisé tu comprobante y detecté que tiene fecha del *${receiptCheck.receiptDateISO}* (hace ${receiptCheck.diffDays} días). Para renovaciones o compras actuales solo podemos aceptar comprobantes recientes. Por favor envía el comprobante del pago actual. 😊`;
                    await message.reply(rejectText);
                    return;
                }
                console.log(`[PAYMENT INTERCEPTOR] ✅ Comprobante detectado (${check.bank || 'Banco'}) para @${userId}`);

                if (cleanBody && cleanBody.trim()) {
                    setTimeout(() => {
                        tryHandleVerificationCodeRequest(cleanBody, false).catch(e =>
                            console.error('[PAYMENT + CODE] Error atendiendo solicitud de código en el mismo lote:', e.message)
                        );
                    }, 3500);
                }

                const cleanPhoneDigits = realPhone ? String(realPhone).replace(/\D/g, '') : '';
                const realPhoneJid = cleanPhoneDigits ? `${cleanPhoneDigits}@c.us` : null;
                const existing = userStates.get(userId) || 
                                 (realPhoneJid ? userStates.get(realPhoneJid) : null) || 
                                 (cleanPhoneDigits ? userStates.get(cleanPhoneDigits) : null) ||
                                 (userId.includes('@lid') ? userStates.get(userId.replace('@lid', '@c.us')) : null);
                const stateData = typeof existing === 'object' ? { ...existing } : { nombre: foundName };

                const { getAccountsByPhone } = require('./apiService');
                let userAccounts = [];
                try { userAccounts = await getAccountsByPhone(realPhone, foundName); } catch (e) { }

                // Extraer únicamente los mensajes del CLIENTE en el historial (ignorando respuestas del bot como "ver otros medios", "de nuevo", etc.)
                const clientMessagesHistory = (history || "")
                    .split('\n')
                    .filter(line => /^(Cliente|Usuario):/i.test(line.trim()))
                    .map(line => line.replace(/^(Cliente|Usuario):\s*/i, '').trim())
                    .join(' ')
                    .toLowerCase();

                const combinedClientText = `${clientMessagesHistory} ${(batchText || "").toLowerCase()}`;
                
                // Cargar catálogo de plataformas y reglas de familias de plataformas
                const { getPlatforms, findPlatformByName } = require('./salesService');
                let platforms = [];
                try { platforms = await getPlatforms(); } catch (e) { }
                const { isSamePlatformFamily } = require('./salesRegistryService');
                const { getPlatformPriceFromExcel } = require('./billingService');

                // Expresión regular estricta para frases de solicitud explícita de cuenta NUEVA o ADICIONAL
                const explicitNewRegex = /\b(cuenta nueva|servicio nuevo|comprar otra|adquirir otra|otra cuenta|cuenta adicional|pantalla adicional|nueva cuenta|nuevo servicio|adquirir nueva|adquirir nuevo)\b/i;
                const explicitlyWantsNew = explicitNewRegex.test(combinedClientText);

                // Detectar si hay una plataforma objetivo mencionada o inferida (en OCR o en chat)
                let candidateTargetPlatform = check.inferredPlatform ? String(check.inferredPlatform).trim() : null;

                // Si no vino inferredPlatform en el check, buscar si se cotizó o habló en el historial reciente
                if (!candidateTargetPlatform && platforms && platforms.length > 0) {
                    const quoteMatch = (history || "").match(/Entendido,\s*buscas:\s*[\r\n]+(?:-\s*([^\r\n:]+):\s*\$?(\d+))/i);
                    if (quoteMatch) {
                        candidateTargetPlatform = quoteMatch[1].trim();
                    } else {
                        const textToSearch = `${combinedClientText} ${(history || '').slice(-1500)}`.toLowerCase();
                        // 1. Buscar primero plataformas cuyo precio coincida con check.amount
                        for (const p of platforms) {
                            const pName = p.name.toLowerCase();
                            const cleanPName = pName.replace(/[^a-z0-9]/g, '');
                            const matchesName = cleanPName.length >= 3 && (textToSearch.includes(cleanPName) || (cleanPName.includes('chatgpt') && (textToSearch.includes('gpt') || textToSearch.includes('chat gpt'))));
                            if (matchesName) {
                                const matchesPrice = (p.price === check.amount) || (p.plans && p.plans.some(pl => pl.price === check.amount));
                                if (matchesPrice) {
                                    candidateTargetPlatform = p.name;
                                    break;
                                }
                            }
                        }
                        // 2. Si aún no hay candidateTargetPlatform pero se mencionó una plataforma en los mensajes recientes del cliente
                        if (!candidateTargetPlatform) {
                            for (const p of platforms) {
                                const pName = p.name.toLowerCase();
                                const cleanPName = pName.replace(/[^a-z0-9]/g, '');
                                const matchesName = cleanPName.length >= 3 && (combinedClientText.includes(cleanPName) || (cleanPName.includes('chatgpt') && (combinedClientText.includes('gpt') || combinedClientText.includes('chat gpt'))));
                                if (matchesName) {
                                    candidateTargetPlatform = p.name;
                                    break;
                                }
                            }
                        }
                    }
                }

                // Verificar si la plataforma candidata coincide con alguna cuenta activa que el usuario YA tenga en Excel
                let matchedUserAccount = null;
                if (candidateTargetPlatform && userAccounts && userAccounts.length > 0) {
                    matchedUserAccount = userAccounts.find(acc => {
                        const accStr = (acc.Streaming || "").toLowerCase();
                        const candStr = candidateTargetPlatform.toLowerCase();
                        return isSamePlatformFamily(accStr, candStr) ||
                               accStr.replace(/[^a-z0-9]/g, '').includes(candStr.replace(/[^a-z0-9]/g, '')) ||
                               candStr.replace(/[^a-z0-9]/g, '').includes(accStr.replace(/[^a-z0-9]/g, ''));
                    }) || null;
                }

                const accountsWithPrices = (userAccounts && userAccounts.length > 0) ? userAccounts.map(acc => ({
                    ...acc,
                    calculatedPrice: getPlatformPriceFromExcel(acc, platforms)
                })) : [];

                // Propagar plataforma inferida por OCR y contexto reciente del chat hacia stateData
                if (check && check.inferredPlatform) {
                    stateData.inferredPlatform = String(check.inferredPlatform).trim();
                }
                if (combinedClientText) {
                    stateData.recentChatContext = combinedClientText;
                }

                // RESOLVER CENTRALIZADO DE INTENCIÓN DE PAGO Y CARRITO (Renovación vs Compra Nueva / Mixto)
                const { resolvePaymentCartAndIntent } = require('./paymentIntentResolver');
                await resolvePaymentCartAndIntent({
                    stateData,
                    userAccounts,
                    accountsWithPrices,
                    platforms,
                    check,
                    candidateTargetPlatform,
                    matchedUserAccount,
                    explicitlyWantsNew,
                    combinedClientText,
                    batchText,
                    history,
                    userId
                });
                userStates.set(userId, stateData);
                if (realPhoneJid) userStates.set(realPhoneJid, stateData);

                // SI DESPUÉS DE TODAS LAS EVALUACIONES NO HAY SERVICIOS EN EL PEDIDO:
                // No se puede auto-activar una cuenta fantasma. Notificar que el pago fue recibido y transferir a un asesor.
                if (!stateData.items || stateData.items.length === 0) {
                    console.log(`[PAYMENT AUTO-VALIDATE] ⚠️ Comprobante recibido ($${check.amount}) para @${userId} pero NO hay plataforma identificada ni cuentas activas. Pasando a revisión manual.`);
                    const amtFmt = check.amount ? `$${check.amount.toLocaleString('es-CO')} COP` : '';
                    await message.reply(`🤖 ¡Hola! He recibido tu comprobante de pago ${amtFmt ? `por valor de *${amtFmt}*` : ''}. 🎉\n\n` +
                        `Un asesor humano revisará tu chat en breve para asignarte y entregarte tus credenciales. ¡Muchas gracias por tu compra! 😊`);
                    
                    userStates.set(userId, {
                        ...stateData,
                        state: 'waiting_human',
                        waitingCount: 1,
                        waiting_human_mode: 'advisor',
                        advisorReason: `Pago de ${amtFmt} recibido sin plataforma identificada`,
                        lastPaymentValidated: Date.now(),
                        lastValidatedGmailMatchId: stateData.gmailMatchId || null
                    });
                    if (realPhoneJid) {
                        userStates.set(realPhoneJid, userStates.get(userId));
                    }
                    await applyLabelToChat(userId, client, ['pago', 'revisión', 'manual']);

                    try {
                        const groupChat = await client.getChatById(GROUP_ID);
                        if (groupChat) {
                            const displayTarget = realPhone || userId.replace('@c.us', '').replace('@lid', '');
                            let adminMsg = `🚨 *PAGO RECIBIDO SIN PLATAFORMA IDENTIFICADA* (@${displayTarget})\n` +
                                `Monto: ${amtFmt}\n` +
                                `Banco: ${check.bank || 'No identificado'}\n` +
                                `Por favor, un asesor debe revisar qué servicio solicitó el cliente y entregarlo.`;
                            await groupChat.sendMessage(adminMsg);
                            const mediaToForward = await message.downloadMedia();
                            if (mediaToForward) await groupChat.sendMessage(mediaToForward);
                        }
                    } catch (adminErr) {
                        console.error("Error notificando al grupo sobre pago sin plataforma:", adminErr.message);
                    }
                    return;
                }

                // --- NUEVO: VALIDACIÓN AUTOMÁTICA GMAIL ---
                // Purgar estado residual contaminado ANTES de ajustar duración/combo para no borrar renovaciones recién resueltas
                const isStaleStatePre = stateData.state === 'waiting_human' || stateData.state === 'main_menu' || (stateData.timestamp && (Date.now() - stateData.timestamp > 4 * 60 * 60 * 1000));
                if (isStaleStatePre && !stateData.isRenewal) {
                    console.log(`[PAYMENT AUTO-VALIDATE] 🧹 Purgando estado residual (${stateData.state}) para @${userId}`);
                    delete stateData.items;
                    delete stateData.isRenewal;
                    delete stateData.total;
                }

                const { adjustDurationToMatchAmount } = require('./billingService');
                await adjustDurationToMatchAmount(stateData, check.amount, userId);

                if (userAccounts && userAccounts.length >= 2 && stateData.isRenewal && stateData.items && stateData.items.length === 1 && Number(stateData.durationMonths) > 1) {
                    stateData.forceMultiRenewalSelection = true;
                    stateData.items = userAccounts.map(acc => ({ ...acc, isRenewal: true, type: 'renewal' }));
                    stateData.durationMonths = 1;
                }

                let currentCheckAmount = check.amount || 0;
                let persistedPartialPaid = getPartialPaymentsTotal(userId, realPhone);
                let previousCheckPaid = Math.max(Number(stateData.checkAmount || 0), persistedPartialPaid);
                let totalPaidSoFar = previousCheckPaid + currentCheckAmount;
                let leftoverAmount = 0;
                let walletCreditAvailable = 0;
                try {
                    const { getAvailableCredit } = require('./services/customerCreditsService');
                    const creditInfo = await getAvailableCredit(realPhone || userId);
                    walletCreditAvailable = Number(creditInfo?.totalAvailable || 0);
                } catch (credErr) {
                    console.warn('[PAYMENT AUTO-VALIDATE] Error consultando customer_credits:', credErr.message);
                }
                if (check.amount && check.amount > 0) {
                    const effectiveSaldo = Math.max(Number(stateData.saldo || 0), walletCreditAvailable);
                    const rawStateTotal = Number(stateData.total || 0);
                    const expectedTotal = Math.max(0, rawStateTotal - effectiveSaldo);
                    if (walletCreditAvailable > 0 && rawStateTotal > totalPaidSoFar) {
                        stateData.creditToConsume = Math.min(walletCreditAvailable, rawStateTotal - totalPaidSoFar);
                    }
                    leftoverAmount = (expectedTotal > 0 && totalPaidSoFar > expectedTotal) ? (totalPaidSoFar - expectedTotal) : 0;
                    try {
                        const isShortPayment = expectedTotal > 0 && totalPaidSoFar < expectedTotal;

                        if (isShortPayment) {
                            console.log(`[PAYMENT AUTO-VALIDATE] ❌ Monto del comprobante ($${check.amount}) + anterior ($${stateData.checkAmount || 0}) es menor al total esperado ($${expectedTotal}) para @${userId}. No se auto-validará.`);

                            userStates.set(userId, {
                                ...stateData,
                                state: 'awaiting_payment_confirmation',
                                paymentMethod: check.bank || 'Transferencia',
                                checkAmount: totalPaidSoFar,
                                lastUnmatchedReceipt: {
                                    amount: totalPaidSoFar,
                                    rawAmount: check.amount,
                                    bank: check.bank || 'Transferencia',
                                    destinationKey: check.destinationKey || null,
                                    destinationName: check.destinationName || null,
                                    reference: check.transactionReference || null,
                                    receiptDateISO: check.receiptDate || null,
                                    extractedDetails: check.extractedDetails || null,
                                    payerName: check.payerName || null,
                                    receivedAt: Date.now()
                                }
                            });
                            globalLastPaymentUserId = userId;

                            const diff = expectedTotal - totalPaidSoFar;
                            const replyText = `🤖 ¡Hola! He recibido tu comprobante por valor de *$${check.amount.toLocaleString('es-CO')}*.\n\n` +
                                `Con esto, has pagado un total acumulado de *$${totalPaidSoFar.toLocaleString('es-CO')}* COP. Sin embargo, el total de tu pedido es de *$${expectedTotal.toLocaleString('es-CO')}* COP. Aún hace falta un pago por el valor restante de *$${diff.toLocaleString('es-CO')}* COP. ⚠️\n\n` +
                                `Por favor realiza la transferencia del monto restante y envía el nuevo comprobante para poder completar tu pedido y entregar/activar tu servicio. ¡Muchas gracias! 😊`;

                            await message.reply(replyText);
                            await applyLabelToChat(userId, client, ['pago', 'revisión', 'manual']);

                            try {
                                const groupChat = await client.getChatById(GROUP_ID);
                                if (groupChat) {
                                    const displayTarget = realPhone || userId.replace('@c.us', '').replace('@lid', '');
                                    const targetEmails = (stateData.items && stateData.items.length > 0)
                                        ? stateData.items.map(i => i.correo || i.Correo || i.email).filter(Boolean)
                                        : (userAccounts && userAccounts.length > 0)
                                            ? userAccounts.map(i => i.correo || i.Correo || i.email).filter(Boolean)
                                            : [];
                                    const emailLine = targetEmails.length > 0 ? `📧 *Cuenta(s):* \`${targetEmails.join(', ')}\`\n` : '';

                                    let adminMsg = `🚨 *COMPROBANTE DETECTADO INCOMPLETO* (@${displayTarget})\n` +
                                        `⚠️ *PAGO INCOMPLETO ACUMULADO* (Faltan $${diff})\n` +
                                        `${emailLine}` +
                                        `Banco: ${check.bank || 'No identificado'}\n` +
                                        `Monto Recibido: $${check.amount}\n` +
                                        `Total Acumulado: $${totalPaidSoFar}\n` +
                                        `Monto Esperado: $${expectedTotal}\n\n` +
                                        `Valida el pago y confirma usando:\n*confirmar ${displayTarget}*`;

                                    let textSentToGroup = false;
                                    try {
                                        let mediaToForward = null;
                                        const mediaMsg = (typeof messages !== 'undefined' && Array.isArray(messages))
                                            ? messages.find(m => m && m.hasMedia)
                                            : (message && message.hasMedia ? message : null);
                                        if (mediaMsg) {
                                            const downloaded = await downloadMediaWithRetry(mediaMsg);
                                            if (downloaded && downloaded.data) {
                                                const { MessageMedia } = require('whatsapp-web.js');
                                                const mime = downloaded.mimetype || 'image/jpeg';
                                                const ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg');
                                                mediaToForward = new MessageMedia(mime, downloaded.data, downloaded.filename || `comprobante.${ext}`);
                                            }
                                        }
                                        if (!mediaToForward && mediaData.length > 0 && mediaData[0].data) {
                                            const { MessageMedia } = require('whatsapp-web.js');
                                            const mime = mediaData[0].mimeType || mediaData[0].mimetype || 'image/jpeg';
                                            const ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg');
                                            mediaToForward = new MessageMedia(mime, mediaData[0].data, `comprobante.${ext}`);
                                        }

                                        if (mediaToForward) {
                                            try {
                                                await groupChat.sendMessage(mediaToForward, { caption: adminMsg, sendSeen: false });
                                                textSentToGroup = true;
                                            } catch (captionErr) {
                                                await groupChat.sendMessage(adminMsg, { sendSeen: false });
                                                textSentToGroup = true;
                                                let forwarded = false;
                                                if (mediaMsg && typeof mediaMsg.forward === 'function') {
                                                    try {
                                                        await mediaMsg.forward(groupChat.id._serialized);
                                                        forwarded = true;
                                                    } catch (fwdErr) { }
                                                }
                                                if (!forwarded) {
                                                    await groupChat.sendMessage(mediaToForward, { sendMediaAsDocument: true, sendSeen: false }).catch(e => {
                                                        console.warn("No se pudo adjuntar imagen del comprobante incompleto al grupo (texto ya enviado):", e.message);
                                                    });
                                                }
                                            }
                                        } else {
                                            await groupChat.sendMessage(adminMsg, { sendSeen: false });
                                            textSentToGroup = true;
                                        }
                                    } catch (mediaSendErr) {
                                        console.warn("No se pudo adjuntar imagen del comprobante incompleto al grupo:", mediaSendErr.message);
                                        if (!textSentToGroup) {
                                            await groupChat.sendMessage(adminMsg, { sendSeen: false });
                                        }
                                    }
                                }
                            } catch (adminErr) {
                                console.error("Error notificando al grupo sobre pago incompleto:", adminErr.message);
                            }
                            return;
                        } else {
                            // Re-sincronizar consistencia de ítems tras adjustDurationToMatchAmount (sin sobrescribir renovaciones ni carritos mixtos)
                            const { resolvePaymentCartAndIntent } = require('./paymentIntentResolver');
                            await resolvePaymentCartAndIntent({
                                stateData,
                                userAccounts,
                                accountsWithPrices,
                                platforms,
                                check,
                                candidateTargetPlatform,
                                matchedUserAccount,
                                explicitlyWantsNew,
                                combinedClientText,
                                batchText,
                                history,
                                userId
                            });

                            const paymentMatchMeta = {
                                reference: (typeof receiptCheck !== 'undefined' && receiptCheck && receiptCheck.ref) || check.transactionReference || null,
                                receiptDateISO: (typeof receiptCheck !== 'undefined' && receiptCheck && receiptCheck.receiptDateISO) || check.receiptDate || null,
                                bank: check.bank || null,
                                payerName: check.payerName || (typeof foundName !== 'undefined' ? foundName : null) || null
                            };
                            let match = await findMatchingPayment(check.amount, 60, userId, paymentMatchMeta); // Ventana de 60 min
                            // Si es Bre-V / QR Negocios / Bancolombia y el correo del banco viene retrasado unos segundos,
                            // esperar 8s y reintentar silenciosamente ANTES de responder con el aviso manual.
                            if (!match) {
                                const rawKeyQuick = String(check.destinationKey || '').replace(/[\s\-\.]/g, '');
                                const rawNameQuick = String(check.destinationName || '').toUpperCase();
                                const rawBankQuick = String(check.bank || '').toLowerCase();
                                const isFastAutoPayment = ['0087387259', '46772753713', '1032936324'].some(k => rawKeyQuick.includes(k)) ||
                                    rawNameQuick.includes('SHEERIT') || rawNameQuick.includes('ESTEBAN AVILA') ||
                                    /bancolombia|bre-?b|bre-?v/.test(rawBankQuick);
                                if (isFastAutoPayment && check.amount) {
                                    console.log(`[PAYMENT AUTO-VALIDATE] ⏳ Primer intento sin match para Bre-V/QR ($${check.amount}). Esperando 8s y reintentando antes de escalar...`);
                                    await new Promise(r => setTimeout(r, 8000));
                                    match = await findMatchingPayment(check.amount, 60, userId, paymentMatchMeta);
                                }
                            }
                            if (match) {
                                console.log(`[PAYMENT AUTO-VALIDATE] ✅ Match encontrado en Gmail para @${userId} (${check.amount})`);

                                // INTELIGENCIA DE RENOVACIÓN DE COMBOS Y MÚLTIPLES CUENTAS:
                                if (stateData.isRenewal && stateData.items && stateData.items.length > 1 && check.amount) {
                                    try {
                                        const { getJsDateFromExcel } = require('./apiService');
                                        const { getPlatformPriceFromExcel } = require('./billingService');
                                        const now = new Date();
                                        now.setHours(0, 0, 0, 0);

                                        const validItems = stateData.items.filter(item => {
                                            const str = (item.Streaming || item.Plataforma || "").toString().trim().toLowerCase();
                                            return str && str !== 'gmail.com' && !str.includes('@') && !str.endsWith('.com');
                                        });

                                        // Calcular el precio total esperado para renovar todas las cuentas
                                        let totalExpectedAll = 0;
                                        for (const item of validItems) {
                                            const price = getPlatformPriceFromExcel(item.Streaming || item.Plataforma, []);
                                            totalExpectedAll += (price || 7500);
                                        }

                                        const stateTotal = stateData.total || stateData.checkAmount || 0;
                                        const effectivePaid = check.amount + walletCreditAvailable;
                                        // Si el monto pagado (+ saldo a favor) cubre el total de todas las cuentas o coincide con stateData.total:
                                        if (!stateData.forceMultiRenewalSelection && (check.amount === stateTotal || effectivePaid === stateTotal || (totalExpectedAll > 0 && (Math.abs(check.amount - totalExpectedAll) <= 1000 || (walletCreditAvailable > 0 && Math.abs(effectivePaid - totalExpectedAll) <= 1000))) || (stateTotal > 0 && (Math.abs(check.amount - stateTotal) <= 1000 || (walletCreditAvailable > 0 && Math.abs(effectivePaid - stateTotal) <= 1000))))) {
                                            if (walletCreditAvailable > 0 && check.amount < (totalExpectedAll || stateTotal)) {
                                                stateData.creditToConsume = Math.min(walletCreditAvailable, Math.max(0, (totalExpectedAll || stateTotal) - check.amount));
                                            }
                                            console.log(`[PAYMENT AUTO-RENEW ALL] ✅ El monto de ${check.amount} (+ saldo ${stateData.creditToConsume || 0}) coincide con el total de todas las cuentas (${validItems.length} cuentas). Auto-renovando todas sin preguntar.`);
                                            stateData.items = validItems;
                                            // Continuar directamente a la validación y entrega automática de todas
                                        } else {
                                            const urgentItems = validItems.filter(item => {
                                                const d = getJsDateFromExcel(item.deben || item.vencimiento);
                                                if (!d) return true;
                                                const diffDays = (d - now) / (1000 * 60 * 60 * 24);
                                                return diffDays <= 7;
                                            });

                                            const candidateList = (!stateData.forceMultiRenewalSelection && urgentItems.length > 0) ? urgentItems : validItems;
                                            const formatDateForDisplay = (rawVal) => {
                                                if (!rawVal) return "N/A";
                                                const d = getJsDateFromExcel(rawVal);
                                                if (!d || isNaN(d.getTime())) return String(rawVal);
                                                const day = String(d.getDate()).padStart(2, '0');
                                                const month = String(d.getMonth() + 1).padStart(2, '0');
                                                const year = d.getFullYear();
                                                return `${day}/${month}/${year}`;
                                            };

                                            const allPlatsNames = [...new Set(candidateList.map(acc => (acc.Streaming || acc.Plataforma || "Servicio").toUpperCase()))].join(', ');
                                            
                                            
                                            candidateList.forEach((acc, idx) => {
                                                const platName = (acc.Streaming || acc.Plataforma || "Servicio").toUpperCase();
                                                const vencStr = formatDateForDisplay(acc.deben || acc.vencimiento);
                                                const profileOrName = acc.Nombre || acc.nombre || acc.whatsapp || acc["Customer Mail"] || "";
                                                const detailStr = (profileOrName && profileOrName.toLowerCase() !== 'libre') ? ` (Para: ${profileOrName})` : '';
                                                promptMsg += `${idx + 2} - Renovar solo *${platName}*${detailStr} (Vence: ${vencStr})\n`;
                                            });
                                            promptMsg += `${candidateList.length + 2} - Es para un servicio nuevo u otro motivo ❌`;

                                            await message.reply(promptMsg);

                                            userStates.set(userId, {
                                                state: 'awaiting_payment_multi_renewal_selection',
                                                candidateAccounts: candidateList,
                                                amount: check.amount,
                                                bank: check.bank,
                                                matchId: match.id,
                                                subject: match.subject,
                                                chatJid: originalChatJid,
                                                nombre: foundName,
                                                leftoverAmount: leftoverAmount
                                            });
                                            return;
                                        }
                                    } catch (err) {
                                        console.error("Error en Smart Combo Filter:", err.message);
                                    }
                                }

                                // EN CASO DE MÚLTIPLES CUENTAS ACTIVAS: Si el pago cubre la totalidad del cobro, renovar automáticamente sin preguntar
                                if (stateData.isRenewal && stateData.items && stateData.items.length > 1) {
                                    const itemsSum = stateData.items.reduce((sum, item) => {
                                        const itemPrice = item.price || (item.platform ? item.platform.price : 0) || 0;
                                        return sum + itemPrice;
                                    }, 0);

                                    const targetTotal = stateData.total || itemsSum;
                                    const isFullPayment = targetTotal > 0 ? (check.amount >= (targetTotal - 1000)) : true;

                                    if (isFullPayment) {
                                        console.log(`[PAYMENT AUTO-RENEW] 🚀 El pago ($${check.amount}) cubre la totalidad del cobro ($${targetTotal}) para @${userId}. Renovando todas las cuentas automáticamente sin preguntar.`);
                                        // Continúa el flujo directo a executePaymentValidation
                                    } else {
                                        // Si el pago es parcial (menor al total de todas las cuentas), preguntar a cuáles aplicarlo
                                        const allPlatsStr = stateData.items.map(item => (item.Streaming || item.name || "Servicio").toUpperCase()).join(', ');
                                        let msg = `🤖 ¡Hola! He recibido tu comprobante de pago por *$${check.amount.toLocaleString('es-CO')}* COP.\n\n` +
                                            `Veo que tienes varias cuentas activas (*${allPlatsStr}*). Tu pago cubre parcialmente algunas de tus cuentas. Por favor indica a cuáles deseas aplicar tu pago: 😊\n\n` +
                                            `1 - Renovar TODAS mis cuentas activas (${allPlatsStr}) ✅\n`;

                                        stateData.items.forEach((acc, idx) => {
                                            const platName = (acc.Streaming || acc.name || "Servicio").toUpperCase();
                                            const mail = (acc.correo || "").trim().toLowerCase();
                                            const profileStr = acc['pin perfil'] ? ` (Perfil: ${acc['pin perfil']})` : "";
                                            msg += `${idx + 2} - Renovar solo ${platName}${mail ? ` [${mail}]` : ''}${profileStr}\n`;
                                        });

                                        const otherOptIdx = stateData.items.length + 2;
                                        msg += `${otherOptIdx} - Servicio nuevo u otro motivo ❌\n\n` +
                                            `*Responde únicamente con el número de la opción elegida.* 📲`;

                                        await message.reply(msg);

                                        userStates.set(userId, {
                                            state: 'awaiting_payment_multi_renewal_selection',
                                            candidateAccounts: stateData.items,
                                            amount: check.amount,
                                            bank: check.bank,
                                            matchId: match.id,
                                            subject: match.subject,
                                            chatJid: originalChatJid,
                                            nombre: foundName,
                                            leftoverAmount: leftoverAmount
                                        });
                                        return;
                                    }
                                }

                                // SI LA PLATAFORMA FUE AUTO-RELLENADA DE FORMA IMPLÍCITA (PORQUE EL RECIBO NO TENÍA LA PLATAFORMA), PEDIR CONFIRMACIÓN
                                if (stateData.isImplicitFallback && stateData.items && stateData.items.length > 0) {
                                    const targetPlat = (stateData.items[0].Streaming || "Servicio").toUpperCase();
                                    let msg = `🤖 ¡Hola! He recibido tu comprobante de Nequi/Abono de *$${check.amount}*.\n\n` +
                                        `Veo que tienes una cuenta activa de *${targetPlat}*. ¿Este pago es para renovar tu servicio de *${targetPlat}* por un valor de *${check.amount}*? ¿Esta información es correcta para poder proceder? 😊\n\n` +
                                        `1 - Sí, renovar ${targetPlat} ✅\n` +
                                        `2 - No, es para un servicio nuevo u otro motivo ❌`;
                                    await message.reply(msg);

                                    userStates.set(userId, {
                                        state: 'awaiting_payment_renewal_confirmation',
                                        matchedAccount: stateData.items[0],
                                        amount: check.amount,
                                        bank: check.bank,
                                        matchId: match.id,
                                        subject: match.subject,
                                        chatJid: originalChatJid,
                                        nombre: foundName,
                                        leftoverAmount: leftoverAmount
                                    });
                                    return;
                                }

                                // Si el usuario ya tiene una cuenta activa en Excel/DB para este teléfono en la plataforma comprada, es una RENOVACIÓN
                                const { isSamePlatformFamily } = require('./salesRegistryService');
                                const item0 = stateData.items && stateData.items[0];
                                const rawPlan0 = item0 && (item0.chosenPlan || item0.plan);
                                const rawPlan0Text = typeof rawPlan0 === 'string'
                                    ? rawPlan0
                                    : (rawPlan0 && typeof rawPlan0 === 'object'
                                        ? (typeof rawPlan0.name === 'string' ? rawPlan0.name : (typeof rawPlan0.label === 'string' ? rawPlan0.label : ''))
                                        : '');
                                const planName0 = rawPlan0Text.trim();
                                const baseName0 = (item0 ? (item0.Streaming || (item0.platform ? item0.platform.name : "") || item0.name || "") : "").toLowerCase();
                                const targetPlatformName = (planName0 && !/^\d+\s*mes(es)?$/i.test(planName0)) ? `${baseName0} ${planName0}`.toLowerCase().trim() : baseName0.trim();

                                const userHasActiveAccount = userAccounts && Array.isArray(userAccounts) && userAccounts.some(acc => {
                                    const s = (acc.Streaming || "").toLowerCase();
                                    if (!s) return false;
                                    if (!targetPlatformName) return true;
                                    return isSamePlatformFamily(s, targetPlatformName);
                                });

                                const hasNewSaleItem = Array.isArray(stateData.items) && stateData.items.some(i => i && (i.isRenewal === false || i.type === 'new_sale'));
                                if (userHasActiveAccount && !stateData.hasMixedCart && !hasNewSaleItem) {
                                    stateData.isRenewal = true;
                                }

                                const shouldAskNetflixOperator = (st, accs, explicitNew) => {
                                    if (!st || st.isRenewal) return false;
                                    const itemsList = Array.isArray(st.items) ? st.items : [];
                                    const isNetflixStandardItem = (item) => {
                                        if (!item) return false;
                                        const name = (item.Streaming || (item.platform ? item.platform.name : "") || item.name || "").toLowerCase();
                                        if (!name.includes('netflix') || name.includes('extra')) return false;
                                        const planName = ((item.chosenPlan && item.chosenPlan.name) || item.planName || "").toLowerCase();
                                        if (planName.includes('extra')) return false;
                                        if (item.chosenPlan && item.chosenPlan.isPersonalEmail === true) return false;
                                        const itemPrice = Number((item.chosenPlan && item.chosenPlan.price) || item.price || 0);
                                        if (itemPrice === 18000 || Number(st.total) === 18000 || Number(st.checkAmount) === 18000) return false;
                                        return true;
                                    };
                                    const hasNetflixItem = itemsList.some(isNetflixStandardItem);
                                    if (!hasNetflixItem) return false;
                                    const hasExistingNetflixRow = itemsList.some(item => isNetflixStandardItem(item) && (item.rowNumber || item._rowNumber || item.correo));
                                    if (hasExistingNetflixRow && !explicitNew) return false;
                                    const hasActiveNetflixAcc = Array.isArray(accs) && accs.some(acc => {
                                        const s = (acc.Streaming || acc.Plataforma || "").toLowerCase();
                                        return s.includes('netflix') && !s.includes('extra');
                                    });
                                    if (hasActiveNetflixAcc && !explicitNew) return false;
                                    return true;
                                };

                                if (shouldAskNetflixOperator(stateData, userAccounts, explicitlyWantsNew)) {
                                    await message.reply("🤖 ¡Gracias! He recibido tu comprobante de pago. 🎉\n\nListo, me confirmas por favor localidad o municipio donde se va a usar y operador de internet\n\nEj. suba-movistar");

                                    const nextNetflixState = {
                                        ...stateData,
                                        state: 'awaiting_netflix_operator_post_payment',
                                        paymentMethod: check.bank || 'Transferencia',
                                        checkAmount: check.amount,
                                        gmailMatchId: match.id,
                                        leftoverAmount: leftoverAmount,
                                        timestamp: Date.now()
                                    };
                                    userStates.set(userId, nextNetflixState);
                                    if (stateData.realPhone) {
                                        userStates.set(stateData.realPhone, nextNetflixState);
                                        userStates.set(`${stateData.realPhone}@c.us`, nextNetflixState);
                                    }

                                    return;
                                }

                                // SI EL CARRITO FUE AUTO-RELLENADO DESDE LA IA / HISTORIAL (CARRITO VACÍO PREVIO PARA VENTA NUEVA O MIXTA), CONFIRMAR CON EL USUARIO ANTES DE ENTREGAR
                                if ((stateData.hasMixedCart || !stateData.isRenewal) && stateData.isAutoFilled && stateData.items && stateData.items.length > 0) {
                                    const targetPlat = stateData.items.map(i => (i.Streaming || (i.platform ? i.platform.name : "") || i.name || "Servicio").toUpperCase()).join(' + ');
                                    const actionWord = "activar tu";
                                    const buttonWord = "activar";

                                    let msg = `🤖 ¡Hola! He recibido tu comprobante de pago por *$${check.amount.toLocaleString('es-CO')}* COP.\n\n` +
                                        `Veo que deseas ${actionWord} servicio de *${targetPlat}*, ¿es correcto para proceder con la entrega de tus credenciales? 😊\n\n` +
                                        `1 - Sí, ${buttonWord} ${targetPlat} ✅\n` +
                                        `2 - No, es para otra plataforma u otro motivo ❌`;
                                    await message.reply(msg);

                                    userStates.set(userId, {
                                        state: 'awaiting_payment_autofill_confirmation',
                                        pendingStateData: { ...stateData, total: check.amount, leftoverAmount: leftoverAmount, paymentMethod: `Gmail Match (${check.bank || 'Bre-B'})` },
                                        amount: check.amount,
                                        bank: check.bank,
                                        matchId: match.id,
                                        chatJid: originalChatJid,
                                        nombre: foundName,
                                        targetPlat: targetPlat
                                    });
                                    return;
                                }

                                // Ejecutar validación automática directa si todo coincide perfectamente
                                try {
                                    const validationResult = await executePaymentValidation(
                                        userId,
                                        {
                                            ...stateData,
                                            total: check.amount,
                                            leftoverAmount: leftoverAmount,
                                            paymentMethod: `Gmail Match (${check.bank || 'Bre-B'})`,
                                            ocrBank: check.bank || null,
                                            ocrDestinationKey: check.destinationKey || null,
                                            ocrDestinationName: check.destinationName || null,
                                            ocrReference: (receiptCheck && receiptCheck.ref) || check.transactionReference || null,
                                            ocrReceiptDate: (receiptCheck && receiptCheck.receiptDateISO) || check.receiptDate || null,
                                            ocrExtractedDetails: check.extractedDetails || null,
                                            gmailMatchId: match.id || null
                                        },
                                        client,
                                        userStates,
                                        null,
                                        match.id
                                    );

                                    if (validationResult && validationResult.success) {
                                        await markPaymentReferenceUsed(receiptCheck.ref, userId, check.amount);
                                        if (stateData && stateData.creditToConsume > 0) {
                                            try {
                                                const { consumeCustomerCredit } = require('./services/customerCreditsService');
                                                await consumeCustomerCredit(realPhone || userId, stateData.creditToConsume, 'Aplicado automáticamente en renovación');
                                            } catch (consErr) {
                                                console.error('[CustomerCredits] Error al consumir saldo tras validación:', consErr.message);
                                            }
                                        }
                                        // Notificar al grupo administrativo del éxito automático
                                        try {
                                            const groupChat = await client.getChatById(GROUP_ID);
                                            if (false && groupChat) {
                                                let successMsg = `✅ *PAGO AUTO-VALIDADO* (@${userId.replace('@c.us', '')})\n` +
                                                    `Monto: ${check.amount}\n` +
                                                    `Banco: ${check.bank || 'Bre-B'}\n`;

                                                if (leftoverAmount > 0) {
                                                    const originalPrice = check.amount - leftoverAmount;
                                                    successMsg += `💰 *EXCEDENTE DETECTADO:* Se cobraron ${check.amount} pero el total era ${originalPrice}. Quedó un saldo a favor de *${leftoverAmount}* COP.\n`;
                                                }

                                                successMsg += `Asunto: ${match.subject}\n` +
                                                    `ID Gmail: ${match.id}\n\n` +
                                                    `El bot ya entregó el servicio automáticamente.`;
                                                await groupChat.sendMessage(successMsg);
                                            }
                                        } catch (e) { }
                                        return;
                                    }
                                } catch (valErr) {
                                    console.error(`[PAYMENT AUTO-VALIDATE] ❌ Error crítico durante validación automática para ${userId} (Gmail ID: ${match.id}):`, valErr.message);
                                    await message.reply("🤖 ¡Gracias! Recibimos tu comprobante y confirmamos tu transferencia en el banco. Un asesor finalizará la activación o renovación de tu servicio en breve. 😊");
                                    try {
                                        const groupChat = await client.getChatById(GROUP_ID);
                                        if (groupChat) {
                                            const displayTarget = realPhone || userId.replace('@c.us', '').replace('@lid', '');
                                            await groupChat.sendMessage(`⚠️ *PAGO DETECTADO EN GMAIL CON ERROR EN AUTO-ENTREGA* (@${displayTarget})\nMonto: ${check.amount}\nGmail ID: ${match.id}\nError: ${valErr.message}\nPor favor revisar/entregar manualmente.`);
                                        }
                                    } catch (e) { }
                                    return;
                                }
                            }
                        }
                    } catch (autoErr) {
                        console.error(`[PAYMENT AUTO-VALIDATE] ❌ Error crítico durante validación automática para ${userId}:`, autoErr.message);
                    }
                }

                // Si no hubo match automático, seguimos con el flujo manual
                // Revisamos si en el carrito (items) hay un servicio de Netflix
                const shouldAskNetflixOperatorManual = (st, accs, explicitNew) => {
                    if (!st || st.isRenewal) return false;
                    const itemsList = Array.isArray(st.items) ? st.items : [];
                    const hasNetflixItem = itemsList.some(item => {
                        const name = (item.Streaming || (item.platform ? item.platform.name : "") || item.name || "").toLowerCase();
                        // Solo pedir operador si es Netflix pero NO es Extra
                        return name.includes('netflix') && !name.includes('extra');
                    });
                    if (!hasNetflixItem) return false;
                    const hasExistingNetflixRow = itemsList.some(item => {
                        const name = (item.Streaming || (item.platform ? item.platform.name : "") || item.name || "").toLowerCase();
                        return name.includes('netflix') && !name.includes('extra') && (item.rowNumber || item._rowNumber || item.correo);
                    });
                    if (hasExistingNetflixRow && !explicitNew) return false;
                    const hasActiveNetflixAcc = Array.isArray(accs) && accs.some(acc => {
                        const s = (acc.Streaming || acc.Plataforma || "").toLowerCase();
                        return s.includes('netflix') && !s.includes('extra');
                    });
                    if (hasActiveNetflixAcc && !explicitNew) return false;
                    return true;
                };

                if (shouldAskNetflixOperatorManual(stateData, userAccounts, explicitlyWantsNew)) {
                    await message.reply("🤖 ¡Gracias! He recibido tu comprobante de pago. 🎉\n\nListo, me confirmas por favor localidad o municipio donde se va a usar y operador de internet\n\nEj. suba-movistar");

                    const nextManualNetflixState = {
                        ...stateData,
                        state: 'awaiting_netflix_operator_post_payment',
                        paymentMethod: check.bank || stateData.paymentMethod || 'Transferencia',
                        checkAmount: check.amount || stateData.total || null,
                        transactionReference: (typeof receiptCheck !== 'undefined' && receiptCheck && receiptCheck.ref) || check.transactionReference || stateData.transactionReference || null,
                        receiptDate: (typeof receiptCheck !== 'undefined' && receiptCheck && receiptCheck.receiptDateISO) || check.receiptDate || stateData.receiptDate || null,
                        payerName: check.payerName || (typeof foundName !== 'undefined' ? foundName : null) || stateData.payerName || null,
                        leftoverAmount: leftoverAmount,
                        isRenewal: stateData.isRenewal === true,
                        timestamp: Date.now()
                    };
                    userStates.set(userId, nextManualNetflixState);
                    const syncPhoneManual = String(stateData.realPhone || realPhone || '').replace(/\D/g, '');
                    if (syncPhoneManual) {
                        userStates.set(syncPhoneManual, nextManualNetflixState);
                        userStates.set(`${syncPhoneManual}@c.us`, nextManualNetflixState);
                    }

                    return;
                }

                userStates.set(userId, {
                    ...stateData,
                    state: 'awaiting_payment_confirmation',
                    paymentMethod: check.bank || 'Transferencia',
                    checkAmount: check.amount,
                    leftoverAmount: leftoverAmount
                });

                globalLastPaymentUserId = userId; // Guardamos en memoria para que el admin solo diga "@bot confirmar"

                const AUTO_KEYS = ['0087387259', '46772753713', '1032936324'];
                const normalizeKey = (k) => (k || '').replace(/[\s\-\.]/g, '');
                const rawKey = normalizeKey(check.destinationKey);
                const rawName = (check.destinationName || '').toUpperCase();
                const QR_NAMES = ['SHEERIT', 'ESTEBAN AVILA'];
                const isQrMatch = QR_NAMES.some(n => rawName.includes(n));
                const isAutoKey = rawKey && AUTO_KEYS.some(vk => rawKey.includes(vk) || vk.includes(rawKey));

                const isAutoMethod = isAutoKey || isQrMatch || (check.bank && ['bancolombia', 'bre-b', 'breb'].includes(check.bank.toLowerCase()));

                let methodUsedName = 'el medio de pago';
                if (isAutoKey) methodUsedName = 'el pago mediante Llave Bre-V';
                else if (isQrMatch) methodUsedName = 'el pago mediante QR Negocios';
                else if (check.bank && ['bancolombia', 'bre-b', 'breb'].includes(check.bank.toLowerCase())) {
                    methodUsedName = `el pago mediante ${check.bank}`;
                }

                const notaTexto = isAutoMethod
                    ? `Aunque ${methodUsedName} cuenta con validación automática, no logramos detectar la notificación de tu transferencia en nuestro sistema (a veces el banco tarda en notificar). Por esta razón, nuestro equipo validará tu comprobante de forma manual. Esto puede demorar un poco más. ⏳`
                    : `Como enviaste el comprobante por un medio manual (Nequi/Daviplata tradicional), nuestro equipo humano tendrá que verificarlo de forma manual. Esto puede demorar un poco más. ⏳`;

                const replyText = `🤖 He recibido tu comprobante de pago. ¡Muchas gracias! 🎉

⚠️ *Nota:* ${notaTexto}

💡 *Recomendación para la próxima:* Si realizas tus transferencias utilizando nuestro *QR Negocios* o la *Llave Bre-V / Bre-B*, el bot validará tu pago automáticamente y te entregará el servicio en segundos sin esperar por humanos. ⚡🤖

Un asesor ya está notificado y revisará tu transferencia lo más pronto posible. ¡Gracias por tu paciencia! 😊`;

                await message.reply(replyText);

                // Si el comprobante era de un método automático (Bre-V, QR, Bancolombia),
                // programar reintentos en segundo plano (20s, 45s, 90s, 150s) por si el correo del banco viene con retraso
                if (isAutoMethod && check.amount) {
                    const retryMeta = {
                        reference: (typeof receiptCheck !== 'undefined' && receiptCheck && receiptCheck.ref) || check.transactionReference || null,
                        receiptDateISO: (typeof receiptCheck !== 'undefined' && receiptCheck && receiptCheck.receiptDateISO) || check.receiptDate || null,
                        bank: check.bank || null,
                        payerName: check.payerName || (typeof foundName !== 'undefined' ? foundName : null) || null
                    };
                    const retryDelays = [20000, 45000, 90000, 150000];
                    retryDelays.forEach(delayMs => {
                        setTimeout(async () => {
                            try {
                                const currSt = userStates.get(userId);
                                if (!currSt || currSt.state !== 'awaiting_payment_confirmation') return;

                                const { findMatchingPayment } = require('./gmailService');
                                const match = await findMatchingPayment(check.amount, 90, userId, retryMeta);
                                if (match && match.id) {
                                    console.log(`[PAYMENT AUTO-RETRY] 🎉 ¡Pago encontrado en Gmail tras ${delayMs/1000}s para ${userId}!`);
                                    const valRes = await executePaymentValidation(
                                        userId,
                                        { ...stateData, total: check.amount, leftoverAmount: leftoverAmount, paymentMethod: `Gmail Match (${check.bank || 'Bre-B'})` },
                                        client,
                                        userStates,
                                        null,
                                        match.id
                                    );
                                    if (valRes && valRes.success) {
                                        await safeSend(null, `🤖 ¡Excelente noticia! 🎉 Tu pago de *$${check.amount.toLocaleString('es-CO')}* COP acaba de ser verificado con éxito por el banco. Procedo a renovar tu cuenta. ¡Muchas gracias por tu compra! 😊`, originalChatJid || userId, client);
                                        const displayTarget = realPhone || userId.replace('@c.us', '').replace('@lid', '');
                                        console.log(`[PAYMENT AUTO-RETRY] ✅ Pago auto-validado para ${displayTarget} ($${check.amount} · ${check.bank || 'Bre-B'} · Gmail ID: ${match.id}).`);
                                    }
                                }
                            } catch (rErr) {
                                console.error(`[PAYMENT AUTO-RETRY Error ${delayMs/1000}s]:`, rErr.message);
                            }
                        }, delayMs);
                    });
                }

                // Notificar al grupo administrativo
                try {
                    const groupChat = await client.getChatById(GROUP_ID);
                    if (groupChat) {
                        const displayTarget = realPhone || userId.replace('@c.us', '').replace('@lid', '');
                        const isRenewal = stateData.isRenewal === true;
                        const serviceNames = (stateData.items && stateData.items.length > 0)
                            ? stateData.items.map(i => i.Streaming || (i.platform ? i.platform.name : '') || i.name).filter(Boolean).join(', ')
                            : (check.inferredPlatform || 'No especificado');

                        const targetEmails = (stateData.items && stateData.items.length > 0)
                            ? stateData.items.map(i => i.correo || i.Correo || i.email).filter(Boolean)
                            : (userAccounts && userAccounts.length > 0)
                                ? userAccounts.map(i => i.correo || i.Correo || i.email).filter(Boolean)
                                : [];
                        const emailLine = targetEmails.length > 0 ? `📧 *Cuenta(s):* \`${targetEmails.join(', ')}\`\n` : '';

                        let adminMsg = `🚨 *COMPROBANTE DETECTADO - ${isRenewal ? 'RENOVACIÓN' : 'VENTA NUEVA'}* (@${displayTarget})\n` +
                            `Servicio: *${serviceNames}*\n` +
                            `${emailLine}` +
                            `Banco: ${check.bank || 'No identificado'}\n` +
                            `Monto: ${check.amount ? `$${Number(check.amount).toLocaleString('es-CO')} COP` : 'No legible'}\n\n`;

                        if (leftoverAmount > 0) {
                            adminMsg += `💰 *EXCEDENTE DETECTADO:* Sobran *$${leftoverAmount.toLocaleString('es-CO')}* COP.\n\n`;
                        }

                        adminMsg += `Valida el pago y confirma usando:\n*confirmar ${displayTarget}*`;

                        let textSentToGroup = false;
                        try {
                            let mediaToForward = null;
                            const mediaMsg = (typeof messages !== 'undefined' && Array.isArray(messages))
                                ? messages.find(m => m && m.hasMedia)
                                : (message && message.hasMedia ? message : null);
                            if (mediaMsg) {
                                const downloaded = await downloadMediaWithRetry(mediaMsg);
                                if (downloaded && downloaded.data) {
                                    const { MessageMedia } = require('whatsapp-web.js');
                                    const mime = downloaded.mimetype || 'image/jpeg';
                                    const ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg');
                                    mediaToForward = new MessageMedia(mime, downloaded.data, downloaded.filename || `comprobante.${ext}`);
                                }
                            }
                            if (!mediaToForward && mediaData.length > 0 && mediaData[0].data) {
                                const { MessageMedia } = require('whatsapp-web.js');
                                const mime = mediaData[0].mimeType || mediaData[0].mimetype || 'image/jpeg';
                                const ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg');
                                mediaToForward = new MessageMedia(mime, mediaData[0].data, `comprobante.${ext}`);
                            }

                            if (mediaToForward) {
                                try {
                                    await groupChat.sendMessage(mediaToForward, { caption: adminMsg, sendSeen: false });
                                    textSentToGroup = true;
                                } catch (captionErr) {
                                    await groupChat.sendMessage(adminMsg, { sendSeen: false });
                                    textSentToGroup = true;
                                    let forwarded = false;
                                    if (mediaMsg && typeof mediaMsg.forward === 'function') {
                                        try {
                                            await mediaMsg.forward(groupChat.id._serialized);
                                            forwarded = true;
                                        } catch (fwdErr) { }
                                    }
                                    if (!forwarded) {
                                        await groupChat.sendMessage(mediaToForward, { sendMediaAsDocument: true, sendSeen: false }).catch(e => {
                                            console.warn("No se pudo adjuntar imagen del comprobante al grupo (texto ya enviado):", e.message);
                                        });
                                    }
                                }
                            } else {
                                await groupChat.sendMessage(adminMsg, { sendSeen: false });
                                textSentToGroup = true;
                            }
                        } catch (mediaSendErr) {
                            console.warn("No se pudo adjuntar imagen del comprobante al grupo:", mediaSendErr.message);
                            if (!textSentToGroup) {
                                await groupChat.sendMessage(adminMsg, { sendSeen: false });
                            }
                        }
                    }

                    if (stateData.isRenewal && stateData.items && stateData.items.length > 0) {
                        const { updateExcelData } = require('./apiService');
                        for (const item of stateData.items) {
                            const rNum = item._rowNumber || item.rowNumber;
                            if (rNum) {
                                try {
                                    await updateExcelData(rNum, { observaciones: "⚠️ REVISAR COMPROBANTE EN CHAT" });
                                    console.log(`[PAYMENT] Excel actualizado con nota de revisión para la fila ${rNum}`);
                                } catch (err) {
                                    console.error("Error actualizando observaciones en Excel para comprobante:", err.message);
                                }
                            }
                        }
                    }

                } catch (adminErr) {
                    console.error("Error notificando al grupo sobre pago interceptado:", adminErr.message);
                }

                // El comprobante ya fue notificado y respondido al cliente.
                // IMPORTANTE: Terminar la ejecución para no caer en el fallback genérico/escalamiento con cola de espera.
                return;
            }
        }

        // --- INTERCEPTOR DE TEXTO PARA PAGOS (Sin media) ---
        // Si el usuario dice algo como "ya pagué" o "aquí el soporte" sin la imagen aún (nunca pasar texto plano a isPaymentReceipt)
        const textLowerForPayment = String(combinedBody || '').trim().toLowerCase();
        const isExplicitTextPaymentClaim = /\b(ya\s*(te\s*)?(pagu[eé]|transfer[ií]|consign[eé]|envi[eé]\s*(el\s*)?(pago|comprobante|soporte))|acabo\s+de\s+(pagar|transferir|consignar)|ah[ií]\s+(va|est[aá])\s+(el\s+)?(comprobante|soporte|pago)|pago\s+(realizado|hecho|listo))\b/i.test(textLowerForPayment);
        const isAccessOrCodeIntent = /\b(c[oó]digo|code|acceso|verificaci[oó]n|iniciar\s+sesi[oó]n)\b/i.test(textLowerForPayment);
        if (isExplicitTextPaymentClaim && !isAccessOrCodeIntent) {
            console.log(`[PAYMENT INTERCEPTOR] 📝 Texto de pago detectado para @${userId}`);

            let replyText = "🤖 ¡Entendido! Quedo a la espera de la imagen de tu comprobante para que un asesor pueda validarlo rápidamente. 😊";

            // Solo preguntar operador si es Netflix
            const state = userStates.get(userId);
            const isNetflix = state && state.items && state.items.some(it => (it.Streaming || "").toLowerCase().includes('netflix'));
            if (isNetflix) {
                replyText += "\n\nPor cierto, como es para Netflix, ¿podrías decirme tu localidad y operador de internet? Esto nos ayuda a asegurar la estabilidad de tu cuenta. 🏠";
            }

            await message.reply(replyText);
            userStates.set(userId, { ...(state || {}), state: 'awaiting_payment_confirmation', timestamp: Date.now() });
            return;
        }
    }

    // Si no hay media, o no fue interceptado como pago, evaluamos el texto combinado
    const inputToUse = combinedBody || message.body || "";

    // Extraer contexto de mensaje o Estado de WhatsApp citado (para identificar plataforma en respuestas a estados)
    let quotedContextText = "";
    let quotedMediaItem = null;
    if (message && message.hasQuotedMsg) {
        try {
            const quotedMsg = await message.getQuotedMessage();
            if (quotedMsg) {
                const qFrom = String(quotedMsg.from || (quotedMsg.id && quotedMsg.id.remote) || "");
                const isStatusReply = qFrom.includes("status@broadcast") || Boolean(quotedMsg.isStatus);
                const qBody = String(quotedMsg.body || quotedMsg.caption || "").trim();
                const qLabel = isStatusReply ? "Estado de WhatsApp" : (quotedMsg.fromMe ? "mensaje anterior del bot/asesor" : "mensaje citado");
                if (qBody) {
                    quotedContextText = `[Respondiendo a ${qLabel}: "${qBody.slice(0, 600)}"]`;
                } else if (quotedMsg.hasMedia) {
                    quotedContextText = `[Respondiendo a imagen/publicación de ${qLabel}]`;
                }
                if (quotedMsg.hasMedia && !(mediaData && mediaData.length > 0)) {
                    const qMedia = await quotedMsg.downloadMedia().catch(() => null);
                    if (qMedia && qMedia.data && qMedia.mimetype && qMedia.mimetype.startsWith("image/")) {
                        quotedMediaItem = { data: qMedia.data, mimeType: qMedia.mimetype };
                    }
                }
                if (quotedContextText) {
                    console.log(`[Quoted Context] ${quotedContextText}`);
                }
            }
        } catch (qErr) {
            console.warn("[Quoted Context] Error leyendo mensaje/estado citado:", qErr.message);
        }
    }

    // --- CONTEXTO DE CLIENTE ---
    const phoneNumber = (realPhone || userId).replace('@c.us', '').replace('@lid', '').replace(/\D/g, '');
    try {
        userAccounts = await getAccountsByPhone(realPhone || phoneNumber, foundName);
        if (userAccounts && userAccounts.length > 0) {
            const accPhone = (userAccounts[0].numero || userAccounts[0].Numero || userAccounts[0].whatsapp || userAccounts[0].WhatsApp || '').toString().replace(/\D/g, '');
            if (accPhone && accPhone.length >= 10 && accPhone.length <= 13) {
                realPhone = accPhone;
            }
        }
    } catch (e) {
        console.warn("[Context] Error fetching accounts for AI context:", e.message);
    }

    const getDisplayPhone = (targetAccount = null) => {
        if (targetAccount) {
            const accPhone = (targetAccount.numero || targetAccount.Numero || targetAccount.whatsapp || targetAccount.WhatsApp || '').toString().replace(/\D/g, '');
            if (accPhone && accPhone.length >= 10 && accPhone.length <= 13) return accPhone;
        }
        if (userAccounts && userAccounts.length > 0) {
            const accPhone = (userAccounts[0].numero || userAccounts[0].Numero || userAccounts[0].whatsapp || userAccounts[0].WhatsApp || '').toString().replace(/\D/g, '');
            if (accPhone && accPhone.length >= 10 && accPhone.length <= 13) return accPhone;
        }
        if (realPhone && realPhone.length >= 10 && realPhone.length <= 13 && !realPhone.includes('@')) {
            return realPhone;
        }
        return (phoneNumber || userId).replace('@c.us', '').replace('@lid', '');
    };

    // 2. DETECCIÓN DE INTENCIÓN Y NOMBRE (Global para todos los estados)
    const hist = await getChatHistoryText(message, 25);
    const messageAgeMinutes = Math.floor((Date.now() / 1000 - message.timestamp) / 60);

    // --- INTERCEPTOR RÁPIDO PARA CLAVE/CONTRASEÑA/PERFIL ---
    const inputLower = (inputToUse || "").toLowerCase().trim();
    
    const isPasswordQuery = [
        'no entra la clave', 'no entra la contraseña', 'no me sirve la clave', 'no me sirve la contraseña',
        'no funciona la clave', 'no funciona la contraseña', 'clave no funciona', 'contraseña no funciona',
        'contraseña no es correcta', 'cual es la clave', 'cuál es la clave', 'cual es la contraseña', 'cuál es la contraseña',
        'olvide la clave', 'olvidé la clave', 'olvide la contraseña', 'olvidé la contraseña',
        'contraseña incorrecta', 'contraseñas incorrectas', 'clave incorrecta', 'claves incorrectas',
        'contraseña invalida', 'contraseña inválida', 'clave invalida', 'clave inválida',
        'error de contraseña', 'error de clave', 'no da la clave', 'no da la contraseña'
    ].some(kw => inputLower.includes(kw)) || /\b(contrase[nñ]a|contrasena|clave)\b[\s\S]{0,40}\b(no\s+funciona|no\s+sirve|no\s+entra|incorrecta|inv[aá]lida|no\s+es\s+correcta)\b/i.test(inputLower);

    if (isPasswordQuery) {
        console.log(`[Fast-Track Password] Interceptado reporte de clave/contraseña para @${userId}`);
        const { processCheckCredentials } = require('./billingService');
        await processCheckCredentials(userId, client, inputToUse, "", userStates);
        return;
    }

    const isProfileQuery = [
        'no hay perfil', 'no hay perfiles', 'no está mi perfil', 'no esta mi perfil', 'no sale mi perfil',
        'no sale mi nombre', 'no encuentro mi perfil', 'a cual puedo ingresar', 'a cuál puedo ingresar',
        'a que perfil entro', 'a qué perfil entro', 'cuál es mi perfil', 'cual es mi perfil', 'en cual perfil entro',
        'cual perfil', 'cuál perfil'
    ].some(kw => inputLower.includes(kw));

    if (isProfileQuery && !isMedia && !message.hasMedia) {
        console.log(`[Fast-Track Profile Query] Interceptada duda de perfil por texto para @${userId}`);
        await message.reply(`🤖 ¡Hola! En tu pantalla puedes seleccionar la opción **"Añadir perfil"** (o el botón **"+"**). 📺\n\n` +
            `Crea tu perfil colocándole **tu nombre** para que tengas tu propio espacio y lista personal. 😊\n\n` +
            `⚠️ *Recuerda:* No modifiques los perfiles de otros usuarios para evitar confusiones.`);
        return;
    }

    const isProfilePinQuery = [
        'puedes poner clave', 'puedo poner clave', 'puedes poner pin', 'puedo poner pin',
        'ponerle clave', 'ponerle pin', 'se puede poner clave', 'se puede poner pin',
        'poner clave al perfil', 'poner pin al perfil', 'ponerle clave a mi perfil', 'ponerle pin a mi perfil',
        'le puedo poner clave', 'le puedo poner pin', 'puedo colocarle clave', 'puedo colocarle pin',
        'colocarle clave', 'colocarle pin', 'puedes colocarle clave', 'puedes colocarle pin',
        'puedes poner contrasena', 'puedes poner contraseña', 'puedo poner contrasena', 'puedo poner contraseña',
        'bloquear perfil', 'bloqueo de perfil', 'bloquear mi perfil', 'pin al perfil', 'clave al perfil'
    ].some(kw => inputLower.includes(kw));

    if (isProfilePinQuery) {
        console.log(`[Fast-Track Profile PIN] Interceptada duda de PIN/clave para perfil en @${userId}`);
        await message.reply(`🤖 ¡Hola! Sí, claro, puedes colocarle un PIN de 4 dígitos a tu perfil para que sea privado. 🔒\n\n` +
            `👉 *Para colocarle PIN a tu perfil:*\n` +
            `1️⃣ Ingresa a la cuenta desde la app o un navegador.\n` +
            `2️⃣ Ve a la sección de configuración de perfiles y selecciona tu perfil.\n` +
            `3️⃣ Activa la opción **"Bloqueo de perfil"** (o "PIN de perfil") e ingresa la contraseña de la cuenta para configurar tu PIN personal de 4 dígitos. ¡Listo! ✨\n\n` +
            `⚠️ *Recuerda:* No cambies la contraseña principal de la cuenta para mantener tu servicio y garantía activos.`);
        return;
    }

    // Construimos el contexto del lote actual para que la IA entienda la ráfaga de mensajes
    const batchContext = messages.length > 1
        ? `\n[MENSAJES EN ESTA RÁFAGA RECIENTE]:\n${messages.map(m => `- ${m.body || '[Media]'}`).join('\n')}\n`
        : "";

    // Añadimos el contexto de antigüedad al historial para que la IA se disculpe si es necesario
    // --- CONTROL ANTI-DUPLICADOS (Evita procesar el MISMO mensaje idéntico si WhatsApp lo reenvía en <4s) ---
    const now = Date.now();
    const cleanDigits = userId.replace(/\D/g, '');
    const lastEntry = lastResponseTimestamps.get(userId) || (cleanDigits ? lastResponseTimestamps.get(cleanDigits) : null);
    const incomingText = (inputToUse || "").trim().toLowerCase();
    const isExactDuplicate = lastEntry && lastEntry.text && incomingText && (lastEntry.text === incomingText) && (now - lastEntry.timestamp < 4000);
    if (!isFromAdmin && isExactDuplicate) {
        console.log(`[Anti-Duplicate] Ignorando mensaje idéntico duplicado en ráfaga para ${userId} ("${incomingText.slice(0, 30)}")`);
        return;
    }
    const entryData = { timestamp: now, text: incomingText };
    lastResponseTimestamps.set(userId, entryData);
    if (cleanDigits) lastResponseTimestamps.set(cleanDigits, entryData);
    if (originalChatJid) lastResponseTimestamps.set(originalChatJid, entryData);

    const timedHist = `[ESTE MENSAJE LLEGÓ HACE ${messageAgeMinutes} MINUTOS]${quotedContextText ? `\n${quotedContextText}` : ''}\n${hist}`;
    const inputWithQuotedContext = quotedContextText ? `${quotedContextText}\n${inputToUse}` : inputToUse;
    const mediaForIntent = (mediaData && mediaData.length > 0) ? mediaData[0] : quotedMediaItem;
    const detection = await detectInitialIntent(inputWithQuotedContext, timedHist, mediaForIntent, userAccounts);

    // CAPA 1 + CAPA 2: Contexto unificado (texto completo + media + historial + cuentas + perfiles hermanos) y Decisor abierto
    const turnContext = await buildTurnContext({
        userId,
        realPhone,
        foundName,
        message,
        validMessages,
        isMedia,
        mediaData,
        userStates,
        existingAccounts: userAccounts,
        existingHistory: hist
    });
    const turnDecision = orchestrateDecision(turnContext, detection);
    if (turnDecision && turnDecision.isUnmeasuredScenario) {
        console.log(`[Pipeline Capa 2] Escenario abierto/no medido detectado (${turnDecision.unmeasuredTag}) para @${userId}`);
    }

    // --- OCR/IMAGE CODE REQUEST INTERCEPTOR via Gemini ---
    // Solo intercepta pantallas donde YA se envió un código 2FA/verificación y el usuario necesita extraerlo de Gmail.
    // Todas las demás capturas (errores de contraseña, Disney+/Netflix Hogar, perfiles, vencimientos, fallas técnicas)
    // pasan al cerebro unificado (RAG + Visión + Sentido Común) en generateEmpatheticFallback.
    let isCodeRequestFromImage = false;
    const imageMediaData = (mediaData || []).filter(m => m.mimeType && m.mimeType.startsWith('image/'));
    if (detection && imageMediaData.length > 0) {
        const explanationLower = (detection.explanation || "").toLowerCase();
        const mediaDescLower = (detection.mediaDescription || "").toLowerCase();
        const extractedDetailsLower = (detection.extractedDetails || "").toLowerCase();
        const bodyLower = inputToUse.toLowerCase();
        const fullOcrContext = `${bodyLower} ${explanationLower} ${mediaDescLower} ${extractedDetailsLower}`;

        const isEmailOrOtpCodeScreen = [
            'busca en tu bandeja de entrada', 'check your inbox', 'ingrese el código de verificación',
            'ingrese el codigo de verificacion', 'reenviar correo electrónico', 'reenviar correo electronico',
            'código de verificación', 'codigo de verificacion', 'código incorrecto', 'codigo incorrecto'
        ].some(kw => fullOcrContext.includes(kw));

        const isIncorrectPassword = !isEmailOrOtpCodeScreen && [
            'incorrecta', 'incorrecto', 'no son correctos', 'contraseña incorrecta', 'clave incorrecta', 'credenciales incorrectas',
            'datos de acceso', 'datos anteriores', 'clave antigua', 'contraseña antigua', 'no me permite el ingreso', 'no permite el ingreso',
            'ocurrió un error al iniciar sesión', 'ocurrio un error al iniciar sesion',
            'verifiques tu correo y contraseña', 'verifiques tu correo y contrasena',
            'problemas para iniciar sesión', 'problemas para iniciar sesion'
        ].some(kw => fullOcrContext.includes(kw));

        const isDateOrAccountQuery = [
            'va hasta', 'vence', 'vencimiento', 'cuando vence', 'cuándo vence',
            'fecha de corte', 'hasta cuando', 'hasta cuándo', 'hasta que dia', 'hasta qué día',
            'cuanto me queda', 'cuánto me queda', 'renov', 'hasta el 11', 'hasta el'
        ].some(kw => bodyLower.includes(kw) || fullOcrContext.includes(kw));

        const isExpiredOrRenewalScreen = [
            'renovar ahora', 'tus beneficios terminaron', 'renueva tu suscripción', 'renueva tu membresia',
            'renueva tu membresía', 'suscripción ha expirado', 'suscripcion ha expirado', 'suscripción expirada',
            'suscripcion expirada', 'suscripción ha caducado', 'suscripcion ha caducado', 'suscripción finalizada',
            'suscripcion finalizada', 'membresía caducada', 'membresia caducada', 'tu suscripción terminó',
            'tu suscripcion termino', 'tu membresía venció', 'tu membresia vencio', 'beneficios terminaron',
            'no renovar', 'reactivar suscripción', 'reactivar suscripcion', 'plan expirado', 'cuenta vencida',
            'se te acabó el premium', 'se te acabo el premium', 'sin anuncios y sin conexión'
        ].some(kw => fullOcrContext.includes(kw));

        const isSalesOrCatalogInquiry = [
            'como funciona', 'cómo funciona', 'este plan', 'este servicio', 'de que trata', 'de qué trata',
            'informacion', 'información', 'precio', 'costo', 'valor', 'quiero comprar', 'me interesa',
            'agregar al combo', 'agregar', 'comprar', 'cotizar', 'promo', 'promocion', 'promoción',
            'cuanto vale', 'cuánto vale', 'que incluye', 'qué incluye', 'sirve para'
        ].some(kw => bodyLower.includes(kw)) || fullOcrContext.includes('agregar al combo') || fullOcrContext.includes('se entrega correo y clave');

        const isPreCodeOptionsScreen = [
            'entendimos mal', 'varias opciones', 'actualizar hogar con netflix', 'actualizar hogar',
            'actualización de hogar', 'actualizacion de hogar', 'hogar de netflix', 'confirmar tu hogar', 'confirma tu hogar',
            'estoy de viaje', 'no forma parte del hogar', 'tu tv no forma parte', 'no forma parte', 'ver temporalmente',
            'si estás de viaje', 'si estas de viaje', 'fuera de casa', 'código para ver netflix temporalmente',
            'obtén un código para ver contenido', 'de manera temporal', 'en este dispositivo de manera temporal',
            'enviar email', 'red wifi de tu hogar', 'esta es mi cuenta',
            'crea tu propia cuenta para disfrutar de netflix'
        ].some(kw => fullOcrContext.includes(kw));

        const isBillingOrPaymentErrorScreen = [
            'no pudimos cobrarte', 'no se pudo hacer el cobro', 'reintentar pago',
            'actualizar la información de pago', 'actualizar la informacion de pago',
            'actualiza la información de pago', 'actualiza la informacion de pago',
            'método de pago', 'metodo de pago', 'problema de facturación', 'problema de facturacion',
            'fallo de cobro', 'pago rechazado'
        ].some(kw => fullOcrContext.includes(kw));

        const isGeoOrVpnOrAppErrorScreen = [
            'código de error', 'codigo de error', 'error-code-', 'error code',
            'error 73', 'error 83', 'error 42', 'error 41', 'error 39', 'error 142',
            'no está disponible para ver en tu ubicación', 'no esta disponible para ver en tu ubicacion',
            'tu ubicación actual', 'tu ubicacion actual', 'usar una vpn', 'desactívala y reinicia',
            'desactivala y reinicia', 'no disponible en tu región', 'no disponible en tu region',
            'no disponible en tu país', 'no disponible en tu pais'
        ].some(kw => fullOcrContext.includes(kw));

        const isNegatedCodeInBody = /\b(no\s+(?:(?:he|eh|hab[ií]a|estoy)\s+)?(?:enviado|pedido|solicitado|pidiendo|solicitando|envi[eé]|ped[ií]|solicit[eé]|quiero|necesito|mande|mand[eé]|me\s+pide)\s+(?:el\s+|un\s+|ning[uú]n\s+)?c[oó]digo|nunca\s+(?:ped[ií]|solicit[eé]|he\s+pedido|eh\s+pedido)\s+(?:el\s+|un\s+|ning[uú]n\s+)?c[oó]digo|c[oó]digo\s+de\s+error|error[\s-]*code|error\s+\d+)\b/i.test(bodyLower);

        const isExplicitlyNot2fa = (
            (detection.metadata && detection.metadata.is2faScreen === false) ||
            [
                'no es una pantalla 2fa', 'ni una pantalla 2fa',
                'ni una solicitud de 2fa', 'no una solicitud de 2fa',
                'no es un código 2fa', 'no es un codigo 2fa'
            ].some(kw => explanationLower.includes(kw))
        );

        const aiHasExplicit2faDecision = detection.metadata && typeof detection.metadata.is2faScreen === 'boolean';
        const isActive2faCodeEntry = aiHasExplicit2faDecision
            ? detection.metadata.is2faScreen === true
            : [
                'ingresa el código', 'ingresa el codigo', 'enviamos un código', 'enviamos un codigo',
                'enviamos a tu email', 'código vence en 15', 'codigo vence en 15',
                'código de 4 dígitos', 'código de 6 dígitos', 'codigo de 6', 'codigo de 4',
                '6-digit', 'authenticating', 'authenticator', 'google authenticator',
                'código de verificación', 'codigo de verificacion', 'código de inicio', 'codigo de inicio'
            ].some(kw => fullOcrContext.includes(kw));

        const isProfileSelectionOcr = [
            'quién anda ahí', 'quien anda ahi', 'quién está ahí', 'quien esta ahi',
            'editar perfiles', 'añadir perfil', 'anadir perfil', 'agregar perfil',
            'selecciona tu perfil', 'pantalla de perfiles', 'perfiles de usuario',
            'cuál es el mío', 'cual es el mio', 'cuál es mi perfil', 'cual es mi perfil'
        ].some(kw => fullOcrContext.includes(kw));

        if (isActive2faCodeEntry && !isExplicitlyNot2fa && !isProfileSelectionOcr && !isBillingOrPaymentErrorScreen && !isGeoOrVpnOrAppErrorScreen && !isNegatedCodeInBody && !isIncorrectPassword && !isPreCodeOptionsScreen && !isSalesOrCatalogInquiry && !isExpiredOrRenewalScreen && !isDateOrAccountQuery) {
            isCodeRequestFromImage = true;
            console.log(`[BOT MEDIA OCR DETECTED IN FLOW] Pantalla activa de ingreso de código 2FA detectada. Enrutando a extractor Gmail.`);
        }
    }

    if (isCodeRequestFromImage) {
        try {
            if (userAccounts.length > 0) {
                let targetAccount = null;
                const platformsSupported = ['netflix', 'disney', 'claude', 'max', 'hbo', 'prime', 'amazon', 'gpt', 'chatgpt', 'openai', 'youtube', 'spotify'];

                // 0. Si la imagen contiene un correo explícito (ej: yulisadiagama@gmail.com), buscar primero por ese correo
                const textForDetection = (inputToUse + " " + (detection.explanation || "") + " " + (detection.mediaDescription || "")).toLowerCase();
                const { isEmailOtpScreenOrRequest } = require('./totpService');
                const ocrCodeOptions = {
                    ocrText: textForDetection,
                    isEmailCodeScreen: isEmailOtpScreenOrRequest(textForDetection)
                };
                const emailInImage = textForDetection.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
                if (emailInImage) {
                    const extractedMail = emailInImage[0].trim();
                    targetAccount = userAccounts.find(c => (c.correo || "").toLowerCase().trim() === extractedMail);
                    if (targetAccount) {
                        console.log(`[BOT MEDIA OCR MATCH EMAIL] Cuenta encontrada por correo extraído de la imagen: ${extractedMail}`);
                    }
                }

                // 1. Filtrar todas las cuentas de la plataforma solicitada
                if (!targetAccount) {
                    const matchedPlatform = platformsSupported.find(p => textForDetection.includes(p));
                    if (matchedPlatform) {
                        const matchingAccounts = userAccounts.filter(c => {
                            const streamingName = (c.Streaming || "").toLowerCase();
                            if (matchedPlatform === 'hbo' || matchedPlatform === 'max') {
                                return (streamingName.includes('hbo') || streamingName.includes('max')) && !streamingName.includes('claude');
                            }
                            if (matchedPlatform === 'amazon' || matchedPlatform === 'prime') {
                                return streamingName.includes('amazon') || streamingName.includes('prime');
                            }
                            if (matchedPlatform === 'openai' || matchedPlatform === 'gpt' || matchedPlatform === 'chatgpt') {
                                return streamingName.includes('gpt') || streamingName.includes('chatgpt');
                            }
                            return streamingName.includes(matchedPlatform);
                        });

                        if (matchingAccounts.length === 1) {
                            targetAccount = matchingAccounts[0];
                        } else if (matchingAccounts.length > 1) {
                            // Si el usuario mencionó parte del correo en el mensaje o imagen (ej: sheerit6)
                            const specificMatch = matchingAccounts.find(c => {
                                const mail = (c.correo || "").toLowerCase().trim();
                                const mailUser = mail.split('@')[0];
                                return textForDetection.includes(mail) || (mailUser.length > 3 && textForDetection.includes(mailUser));
                            });

                            if (specificMatch) {
                                targetAccount = specificMatch;
                            } else {
                                let msg = `🤖 Veo que tienes registradas múltiples cuentas activas de *${matchedPlatform.toUpperCase()}*. ¿De cuál de ellas necesitas el código?\n\n`;
                                matchingAccounts.forEach((acc, idx) => {
                                    const email = (acc.correo || "").trim().toLowerCase();
                                    const profile = acc['pin perfil'] || acc['Nombre'] || "";
                                    const profileStr = profile ? ` (Perfil: ${profile})` : "";
                                    msg += `${idx + 1} - ${email}${profileStr}\n`;
                                });
                                msg += `\n*Responde únicamente con el número de la opción que deseas.* 📲`;

                                await message.reply(msg);

                                userStates.set(userId, {
                                    state: 'awaiting_code_account_selection',
                                    candidates: matchingAccounts,
                                    timestamp: Date.now(),
                                    nombre: foundName,
                                    codeOptions: ocrCodeOptions
                                });
                                return;
                            }
                        }
                    }
                }

                // 2. Si no hay coincidencia por plataforma, pero solo tiene 1 cuenta en total, usar esa
                if (!targetAccount && userAccounts.length === 1) {
                    targetAccount = userAccounts[0];
                }

                // 3. Si tiene varias cuentas de plataformas diferentes y no especificó cuál
                if (!targetAccount && userAccounts.length > 1) {
                    let msg = `🤖 Veo que tienes registradas múltiples cuentas activas. ¿De cuál de ellas necesitas el código de verificación?\n\n`;
                    userAccounts.forEach((acc, idx) => {
                        const platName = (acc.Streaming || "").toUpperCase();
                        const email = (acc.correo || "").trim().toLowerCase();
                        const profile = acc['pin perfil'] || acc['Nombre'] || "";
                        const profileStr = profile ? ` (Perfil: ${profile})` : "";
                        msg += `${idx + 1} - *${platName}* - ${email}${profileStr}\n`;
                    });
                    msg += `\n*Responde únicamente con el número de la opción que deseas.* 📲`;

                    await message.reply(msg);

                    userStates.set(userId, {
                        state: 'awaiting_code_account_selection',
                        candidates: userAccounts,
                        timestamp: Date.now(),
                        nombre: foundName,
                        codeOptions: ocrCodeOptions
                    });
                    return;
                }

                if (targetAccount) {
                    await processAccountVerificationCode(message, userId, targetAccount, phoneNumber, client, userStates, ocrCodeOptions);
                    return;
                }
            }
        } catch (e) {
            console.error("Error en interceptor OCR de códigos:", e);
        }
    }

    // --- DETECCIÓN INTELIGENTE DE FALLO PREMATURO (Solo para reportes legítimos de soporte técnico con imágenes de fallas reales) ---
    if (detection && detection.intent === 'soporte' && mediaData && mediaData.length > 0 && !isCodeRequestFromImage && !detection.isCodeScreen) {
        const explanationLower = (detection.explanation || "").toLowerCase();
        const bodyLower = inputToUse.toLowerCase();
        const isHouseholdRestriction = [
            'tu tv no forma parte', 'no forma parte del hogar', 'hogar con netflix', 'actualizar hogar',
            'actualización de hogar', 'actualizacion de hogar', 'esta es mi cuenta', 'ver temporalmente', 'estoy fuera de casa'
        ].some(k => bodyLower.includes(k) || explanationLower.includes(k));
        const errorKeywords = [
            'no me deja', 'no funciona', 'se cayó', 'se cayo', 'cuenta suspendida', 'suspendida',
            'pantalla de error', 'contraseña incorrecta', 'clave incorrecta', 'error al reproducir',
            'no sirve', 'bloqueada', 'sacó de la cuenta', 'saco de la cuenta', 'cerró sesión',
            'cerro sesion', 'error técnico', 'falla técnica', 'no puedo ingresar', 'no me permite ingresar'
        ];
        const hasErrorText = errorKeywords.some(k => bodyLower.includes(k) || explanationLower.includes(k));

        if (hasErrorText && !isHouseholdRestriction) {
            const { isSamePlatformFamily } = require('./salesRegistryService');
            const { getTodayInBogota, getJsDateFromExcel } = require('./apiService');

            const fullText = explanationLower + " " + bodyLower;
            const activeAccountWithProblem = userAccounts.find(acc => {
                const streamName = (acc.Streaming || "").toLowerCase();
                const expDate = getJsDateFromExcel(acc.deben);
                const today = getTodayInBogota();
                const isActive = expDate && expDate > today;
                if (!isActive) return false;

                return fullText.includes(streamName) || isSamePlatformFamily(acc.Streaming, detection.detectedPlatform || "");
            });

            if (activeAccountWithProblem) {
                const cooldownKey = `${userId}_${activeAccountWithProblem.Streaming}`;
                const lastAlertTime = faultAlertCooldowns.get(cooldownKey) || 0;
                const SIX_HOURS = 6 * 60 * 60 * 1000;
                if (Date.now() - lastAlertTime < SIX_HOURS) {
                    console.log(`[FAULT DETECTOR] ⏳ Alerta en cooldown para @${userId} en ${activeAccountWithProblem.Streaming}. No se duplica alerta.`);
                } else {
                    faultAlertCooldowns.set(cooldownKey, Date.now());
                    const expD = getJsDateFromExcel(activeAccountWithProblem.deben);
                const dateStr = expD ? expD.toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' }) : activeAccountWithProblem.deben;
                console.log(`[FAULT DETECTOR] 🚨 Posible fallo prematuro detectado para @${userId} en ${activeAccountWithProblem.Streaming}`);
                try {
                    const groupChat = await client.getChatById(GROUP_ID);
                    if (groupChat) {
                        const clientTag = getDisplayPhone(activeAccountWithProblem);
                        const accountEmail = (activeAccountWithProblem.correo || activeAccountWithProblem.Correo || activeAccountWithProblem.email || '').trim();
                        const accountProfile = (activeAccountWithProblem.perfil || activeAccountWithProblem['Pin perfil'] || activeAccountWithProblem.Perfil || '').trim();
                        const accountProvider = (activeAccountWithProblem.proveedor || activeAccountWithProblem.Proveedor || activeAccountWithProblem['operador '] || '').trim();

                        const emailLine = accountEmail ? `📧 *Cuenta:* \`${accountEmail}\`\n` : '';
                        const profileLine = accountProfile ? `👤 *Perfil / PIN:* \`${accountProfile}\`\n` : '';
                        const providerLine = accountProvider ? `🏢 *Proveedor:* \`${accountProvider}\`\n` : '';

                        const adminMsg = `🚨 *POSIBLE FALLO PREMATURO* (@${clientTag})\n` +
                            `📺 *Plataforma:* *${activeAccountWithProblem.Streaming}*\n` +
                            `${emailLine}` +
                            `${profileLine}` +
                            `${providerLine}` +
                            `📅 *Vence:* ${dateStr}\n\n` +
                            `⚠️ El cliente reporta un error antes de su fecha de vencimiento.\n` +
                            `📸 Adjunto la captura del cliente para reporte de fallo/garantía.`;

                        let mediaToSend = null;
                        if (mediaData && mediaData.length > 0 && mediaData[0].data) {
                            const { MessageMedia } = require('whatsapp-web.js');
                            const mime = mediaData[0].mimeType || mediaData[0].mimetype || 'image/jpeg';
                            mediaToSend = new MessageMedia(mime, mediaData[0].data, 'captura.jpg');
                        } else {
                            const mediaMsg = (typeof messages !== 'undefined' && Array.isArray(messages))
                                ? messages.find(m => m && m.hasMedia)
                                : (message && message.hasMedia ? message : null);
                            if (mediaMsg) {
                                const downloaded = await downloadMediaWithRetry(mediaMsg);
                                if (downloaded && downloaded.data) {
                                    const { MessageMedia } = require('whatsapp-web.js');
                                    mediaToSend = new MessageMedia(downloaded.mimetype || 'image/jpeg', downloaded.data, 'captura.jpg');
                                }
                            }
                        }

                        if (mediaToSend) {
                            try {
                                await groupChat.sendMessage(mediaToSend, { caption: adminMsg });
                            } catch (captionErr) {
                                console.warn("[FAULT DETECTOR] Error enviando imagen con caption, enviando por separado:", captionErr.message);
                                await groupChat.sendMessage(adminMsg);
                                try {
                                    await groupChat.sendMessage(mediaToSend);
                                } catch (mErr) {
                                    console.warn("[FAULT DETECTOR] No se pudo enviar el archivo multimedia adjunto:", mErr.message);
                                }
                            }
                        } else {
                            await groupChat.sendMessage(adminMsg);
                        }
                    }
                } catch (e) {
                    console.error("[FAULT DETECTOR] Error notificando fallo prematuro:", e.message);
                }
                }
            }
        }
    }

    // 3. IDENTIDAD TERCERO: IA revisando historial o mensaje actual
    if ((!foundName || foundName === 'Cliente') && detection.userName) {
        foundName = detection.userName;
        console.log(`[AI Discovery] Nombre hallado para @${userId.replace('@c.us', '')}: ${foundName}`);

        // Actualizar estado en memoria si ya existe
        if (currentStateData) {
            userStates.set(userId, { ...currentStateData, nombre: foundName });
        }
    }

    // --- NUEVO: INTERCEPTAR SUBINTENCIONES / FLUJOS DE PARÉNTESIS ---
    const bypassDudaForNetflixIsp = currentState === 'awaiting_netflix_operator_post_payment' && !isMedia && isValidNetflixIspInput(inputToUse);
    if (detection.intent === 'duda_contexto' && !bypassDudaForNetflixIsp) {
        console.log(`[Sub-Intent / Parentesis] Duda de contexto detectada para @${userId.replace('@c.us', '')} en estado '${currentState || 'undefined'}'. Respondiendo con fallback sin alterar estado.`);
        const fallbackInput = quotedContextText ? `${quotedContextText}\n${inputToUse}` : inputToUse;
        const fallbackHist = quotedContextText ? `${hist}\n${quotedContextText}` : hist;
        const fallbackMedia = (mediaData && mediaData.length > 0) ? mediaData[0] : quotedMediaItem;
        const fallbackResult = await generateEmpatheticFallback(fallbackInput, isMedia || Boolean(quotedMediaItem), fallbackHist, fallbackMedia, userAccounts, userId, userStates);
        if (typeof fallbackResult === 'string') {
            await safeReply(message, fallbackResult, userId);
        } else {
            await safeReply(message, fallbackResult.replyMessage, userId);
            if (fallbackResult.needsEscalation) {
                userStates.set(userId, { ...currentStateData, state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });
            }
        }
        return;
    }

    // 4.6 BREAKOUT DE FLUJOS (Si el usuario cambia de tema bruscamente o está frustrado)
    const flowsRequiringBreakout = ['selecting_plans', 'awaiting_purchase_platforms', 'waiting_stock', 'adding_platform', 'awaiting_payment_method', 'awaiting_name_for_contact', 'awaiting_churn_reason', 'awaiting_payment_confirmation', 'waiting_admin_confirmation'];

    if (['awaiting_purchase_platforms', 'waiting_stock'].includes(currentState)) {
        const cleanClosingText = (inputToUse || '').toLowerCase().trim();
        const isClosingAck = detection.intent === 'cierre' || /^(ok|okay|listo|vale|gracias|muchas gracias|mil gracias|bueno|esta bien|est[aá] bien|entendido|perfecto|dale)(\s+(muchas gracias|gracias|mil gracias|bueno|listo|vale|ok))*[!.,😊🙏👍]*$/i.test(cleanClosingText);
        if (isClosingAck && !detection.detectedPlatform) {
            await message.reply('🤖 ¡Con mucho gusto! Quedamos muy pendientes para avisarte apenas tengamos cupos disponibles. 😊');
            userStates.delete(userId);
            return;
        }
        if (currentState === 'waiting_stock') {
            userStates.delete(userId);
            currentState = undefined;
            currentStateData = undefined;
        }
    }

    // Pivotar si detecta una plataforma distinta a la que estamos configurando
    let isPivottingPlatform = false;
    if (currentState === 'selecting_plans' && currentStateData.selected && currentStateData.currentIndex !== undefined) {
        const currentPlatformName = currentStateData.selected[currentStateData.currentIndex].platform.name.toLowerCase();
        if (detection.detectedPlatform && !currentPlatformName.includes(detection.detectedPlatform.toLowerCase())) {
            isPivottingPlatform = true;
            console.log(`[Flow Breakout] Pivotando plataforma: ${currentPlatformName} -> ${detection.detectedPlatform}`);
        }
    } else if (['awaiting_payment_method', 'awaiting_payment_confirmation'].includes(currentState) && currentStateData.items && currentStateData.items.length > 0) {
        const existingItemNames = currentStateData.items
            .map(it => (it?.Streaming || it?.platform?.name || it?.name || '').toLowerCase().trim())
            .filter(Boolean);
        const currentPlatformName = existingItemNames.join(', ');
        const detectedTokens = (detection.detectedPlatform || '')
            .split(',')
            .map(s => s.toLowerCase().trim())
            .filter(Boolean);
        const hasNewOrDifferentPlatform = detectedTokens.some(tok =>
            !existingItemNames.some(ex => ex.includes(tok) || tok.includes(ex))
        );
        const isSwitchingFromRenewalToNewPurchase = currentStateData.isRenewal === true && detection.intent === 'comprar' && detectedTokens.length > 0;
        if ((hasNewOrDifferentPlatform || isSwitchingFromRenewalToNewPurchase) && detection.intent === 'comprar') {
            console.log(`[Flow Breakout] Pivotando de ${currentState} a compra de nueva plataforma: ${currentPlatformName} -> ${detection.detectedPlatform}`);
            if (userId) {
                userStates.delete(userId);
                const cleanKey = userId.replace('@c.us', '').replace('@lid', '').replace(/\D/g, '');
                if (cleanKey) {
                    userStates.delete(cleanKey);
                    userStates.delete(`${cleanKey}@c.us`);
                }
            }
            if (typeof cleanPhoneJid !== 'undefined' && cleanPhoneJid) {
                userStates.delete(cleanPhoneJid);
            }
            if (typeof realPhone !== 'undefined' && realPhone) {
                userStates.delete(realPhone);
                userStates.delete(`${realPhone}@c.us`);
            }
            if (currentStateData.realPhone) {
                userStates.delete(currentStateData.realPhone);
                userStates.delete(`${currentStateData.realPhone}@c.us`);
            }
            currentState = undefined;
            currentStateData = undefined;
        }
    }

    const isSingleDigit = /^\d+$/.test(inputToUse.trim());
    const statesExpectingNumbers = ['selecting_plans', 'adding_platform', 'awaiting_code_account_selection', 'awaiting_payment_renewal_confirmation', 'awaiting_payment_multi_renewal_confirmation', 'awaiting_payment_autofill_confirmation', 'awaiting_payment_confirmation', 'awaiting_payment_method'];
    const isMenuDigit = ['1', '2', '3', '4', '5'].includes(inputToUse.trim());
    let isForcedMenuBreakout = false;
    if (isMenuDigit && currentState && !statesExpectingNumbers.includes(currentState)) {
        isForcedMenuBreakout = true;
    }

    const isChangingTopic = detection.intent &&
        !['desconocido', 'comprar', 'pagar', 'cierre', 'renovar', 'duda_contexto'].includes(detection.intent) &&
        !(currentState === 'awaiting_churn_reason' && detection.intent === 'cancelar') &&
        !(isSingleDigit && statesExpectingNumbers.includes(currentState));
    const isVeryFrustrated = detection.frustrationLevel >= 7;

    // NUEVO breakout específico para awaiting_churn_reason cuando el usuario explícitamente NO quiere cancelar o quiere comprar/otra acción
    let isChurnRefusal = false;
    let isChurnSwitchToPurchase = false;
    if (currentState === 'awaiting_churn_reason') {
        const lowerBody = inputToUse.toLowerCase();
        const hasRefusalText = lowerBody.includes('no quiero cancelar') ||
            lowerBody.includes('no cancel') ||
            lowerBody.includes('no voy a cancelar') ||
            lowerBody.includes('me arrepenti') ||
            lowerBody.includes('me arrepentí') ||
            lowerBody.includes('error') ||
            lowerBody.includes('solo preguntaba') ||
            lowerBody.includes('solo estoy preguntando') ||
            lowerBody.includes('cuanto me saldria') ||
            lowerBody.includes('cuánto me saldría');
        const isExplicitOtherAction = lowerBody.startsWith('quiero comprar') ||
            lowerBody.startsWith('quiero renovar') ||
            lowerBody.startsWith('comprar ') ||
            lowerBody.startsWith('renovar ');

        // Si menciona otra plataforma solo como motivo de cancelación (ej. 'tengo chatgpt y con ese es suficiente'), no romper el flujo
        const isMentioningExistingService = /\b(tengo|ya tengo|ya uso|estoy usando|con ese|con esa|es suficiente|me quedo con)\b/i.test(lowerBody);
        // Detectar si el usuario quiere comprar otro servicio, cambiar de plataforma o preguntar por otra
        const isPurchaseOrOtherIntent = !isMentioningExistingService && (
            ['comprar', 'pagar', 'renovar', 'soporte'].includes(detection.intent) ||
            (detection.detectedPlatform && detection.intent !== 'cancelar') ||
            lowerBody.includes('quiero') ||
            lowerBody.includes('tienen') ||
            lowerBody.includes('tiene') ||
            lowerBody.includes('precio') ||
            lowerBody.includes('venden') ||
            lowerBody.includes('cambiar') ||
            lowerBody.includes('amazon') ||
            lowerBody.includes('disney') ||
            lowerBody.includes('spotify') ||
            lowerBody.includes('youtube') ||
            lowerBody.includes('hbo') ||
            lowerBody.includes('max') ||
            lowerBody.includes('apple') ||
            lowerBody.includes('paramount') ||
            lowerBody.includes('crunchyroll')
        );

        if (hasRefusalText || isExplicitOtherAction) {
            isChurnRefusal = true;
            console.log(`[Churn Breakout] El cliente rechaza la cancelación o solicita otra acción explícita. Intent: ${detection.intent}, Texto: "${inputToUse}"`);
        } else if (isPurchaseOrOtherIntent) {
            isChurnSwitchToPurchase = true;
            console.log(`[Churn Breakout] El cliente en awaiting_churn_reason quiere comprar/cambiar de servicio. Intent: ${detection.intent}, Plataforma: ${detection.detectedPlatform}, Texto: "${inputToUse}"`);
        }
    }

    const paymentConfirmationStates = ['awaiting_payment_renewal_confirmation', 'awaiting_payment_multi_renewal_confirmation', 'awaiting_payment_autofill_confirmation'];
    let isNumericSelectionBreakout = false;
    if (statesExpectingNumbers.includes(currentState) && !isSingleDigit && !paymentConfirmationStates.includes(currentState)) {
        // Si el usuario ya está en awaiting_payment_method y su intent es 'pagar' (ej. dice "Ya", "Listo", "Nequi"), NO romper ni borrar su carrito
        const isAlreadyInPaymentFlow = (currentState === 'awaiting_payment_method' && detection.intent === 'pagar');
        if (!isAlreadyInPaymentFlow && ['comprar', 'pagar', 'renovar', 'soporte'].includes(detection.intent)) {
            isNumericSelectionBreakout = true;
            console.log(`[Flow Breakout] Rompiendo selección numérica '${currentState}' por intent de texto: ${detection.intent}`);
        }
    }

    // Preservar carrito activo si el usuario sigue en intención de pago/compra para evitar que Flow Recovery lo deje vacío
    const preservedCartData = (currentStateData && Array.isArray(currentStateData.items) && currentStateData.items.length > 0 && ['pagar', 'confirmar'].includes(detection.intent))
        ? {
            items: currentStateData.items,
            selected: currentStateData.selected || currentStateData.items,
            total: currentStateData.total,
            isRenewal: currentStateData.isRenewal,
            durationMonths: currentStateData.durationMonths
        }
        : {};

    if ((flowsRequiringBreakout.includes(currentState) && (isChangingTopic || isVeryFrustrated || isPivottingPlatform || isForcedMenuBreakout)) || isChurnRefusal || isChurnSwitchToPurchase || isNumericSelectionBreakout) {
        console.log(`[Flow Breakout] Rompiendo flujo '${currentState}' para @${userId}. Razón: ${isChurnRefusal ? 'Rechazo de cancelación' : (isChurnSwitchToPurchase ? 'Cambio a compra/nuevo servicio' : (isNumericSelectionBreakout ? 'Breakout selección numérica' : (isForcedMenuBreakout ? 'Fuerza de menú numérico' : (isPivottingPlatform ? 'Pivot plataforma' : (isChangingTopic ? 'Cambio de tema (' + detection.intent + ')' : 'Alta frustración')))))}`);

        if (isVeryFrustrated) {
            userStates.set(userId, { ...currentStateData, state: 'waiting_human', waitingCount: 1, waiting_human_mode: 'bot' });
            await message.reply("🤖 Hola, he detectado que necesitas soporte personalizado. Ya le dejé un recordatorio a un asesor humano para que revise tu caso personalmente. Recuerda que de forma automática puedo ayudarte a **vender cuentas, revisar tus credenciales, registrar pagos y extraer códigos de acceso (2FA/Hogar/TV de Netflix, Disney+, Max, etc. escribiendo 'código de ...')**. En un momento te atenderemos. ¡Gracias por tu paciencia! 😊");
            return;
        }

        if (isChurnRefusal && currentStateData.rowNumber) {
            // Limpiar el preventivo "cortar (bot ...)" que escribimos en Excel
            const { updateExcelData } = require('./apiService');
            updateExcelData(currentStateData.rowNumber, { "observaciones": "" })
                .then(() => console.log(`[Churn Breakout] Observaciones limpiadas en fila ${currentStateData.rowNumber} (Rechazo de cancelación)`))
                .catch(e => console.error("[Churn Breakout] Error al limpiar observaciones:", e.message));

            await message.reply("🤖 ¡Ah, entiendo perfectamente! Qué alegría que quieras continuar con nosotros. Permíteme ayudarte con eso...");
        } else if (isChurnSwitchToPurchase) {
            // El cliente efectivamente cancela o pausa la cuenta anterior, pero desea comprar o cambiar a otra plataforma
            console.log(`[Churn Breakout] Cliente pasa de cancelar a comprar/consultar: ${detection.detectedPlatform || inputToUse}`);
            userStates.delete(userId);
        }

        // Si el usuario simplemente cambió de tema o plataforma
        // Limpiamos el estado actual para que el mensaje sea procesado por la lógica global (case undefined)
        currentState = undefined;
        currentStateData = undefined;
        if (userId) {
            userStates.delete(userId);
            const cleanKey = userId.replace('@c.us', '').replace('@lid', '').replace(/\D/g, '');
            if (cleanKey) {
                userStates.delete(cleanKey);
                userStates.delete(`${cleanKey}@c.us`);
            }
        }
        if (typeof cleanPhoneJid !== 'undefined' && cleanPhoneJid) {
            userStates.delete(cleanPhoneJid);
        }
        if (typeof realPhone !== 'undefined' && realPhone) {
            userStates.delete(realPhone);
        }
    }

    // Si el cliente está en main_menu pero envía lenguaje natural (no 1-5), o viene de awaiting_support_details / authenticated,
    // delegar al enrutador contextual (case undefined) preservando nombre, realPhone y lastPaymentValidated.
    if (currentState === 'main_menu' && !['1', '2', '3', '4', '5'].includes(inputToUse.trim())) {
        currentState = undefined;
    } else if (currentState === 'awaiting_support_details' || currentState === 'authenticated' || currentState === 'bot_active' || currentState === 'resolved') {
        if (currentStateData && currentStateData.state === 'awaiting_support_details') {
            const preservedState = { ...currentStateData };
            delete preservedState.state;
            userStates.set(userId, preservedState);
            if (cleanPhoneJid) userStates.set(cleanPhoneJid, preservedState);
            if (realPhone) userStates.set(realPhone, preservedState);
        }
        currentState = undefined;
    }

    switch (currentState) {
        case undefined:
            const cleanInput = inputToUse.trim();
            if (['1', '2', '3', '4', '5'].includes(cleanInput)) {
                userStates.set(userId, { state: 'main_menu' });
                await handleMainMenuSelection(message, userId, detection, message.hasMedia, (mediaData && mediaData.length > 0) ? mediaData[0] : null);
                return;
            }

            // 3. IDENTIDAD TERCERO movido arriba

            // 3.5 INTERCEPCIÓN TEMPRANA DE PANTALLA DE HOGAR (NETFLIX / DISNEY+) POR IMAGEN O TEXTO OCR
            const lowerInputHogar = inputToUse.toLowerCase();
            const isSheeritVerifierScreen = (
                lowerInputHogar.includes('confirmar hogar en netflix') ||
                lowerInputHogar.includes('código de acceso de 4 dígitos') ||
                lowerInputHogar.includes('codigo de acceso de 4 digitos') ||
                (lowerInputHogar.includes('verificación completada') && lowerInputHogar.includes('netflix'))
            );
            const isHogarLockDetected = (
                lowerInputHogar.includes('no forma parte del hogar') ||
                lowerInputHogar.includes('no es parte de tu hogar') ||
                lowerInputHogar.includes('actualizar el hogar') ||
                lowerInputHogar.includes('actualizar hogar') ||
                lowerInputHogar.includes('estoy de viaje') ||
                lowerInputHogar.includes('ver temporalmente') ||
                lowerInputHogar.includes('confirmar cambio de hogar') ||
                lowerInputHogar.includes('tu tv no está conectado al hogar') ||
                isSheeritVerifierScreen
            ) && !lowerInputHogar.includes('ya envi') && !lowerInputHogar.includes('ya le di') && !lowerInputHogar.includes('envié el correo');

            if (isSheeritVerifierScreen && message.hasMedia) {
                await message.reply(
                    `🤖 ¡Veo que ya estás en nuestro portal de verificación de **Netflix**! 📺✨\n\n` +
                    `Aquí tienes cómo completar el acceso según lo que aparezca en tu pantalla de Netflix:\n\n` +
                    `🔴 **Opción 1: Si estás en un TV y elegiste "Actualizar Hogar -> Enviar correo"**\n` +
                    `• En tu televisor **NO** se ingresa ningún código numérico.\n` +
                    `• Solo debes tocar el **botón rojo** de esa página (*"Confirmar Hogar en Netflix"* / *"Sí, la envié yo"*) desde tu celular y tu TV se desbloqueará automáticamente en unos segundos.\n\n` +
                    `🔢 **Opción 2: Si tu pantalla de Netflix te pide ingresar un código de 4 dígitos**\n` +
                    `• En tu TV o celular debes seleccionar primero **"Ver temporalmente"** (o **"Estoy de viaje"**) y darle a **"Enviar correo"**.\n` +
                    `• Espera 15 segundos, vuelve a presionar **"Verificar ahora"** en el portal web y te aparecerá el **código exacto de 4 dígitos** para digitarlo en tu pantalla.`
                );
                return;
            }

            if (isHogarLockDetected) {
                let platHogar = (detection.detectedPlatform || '').toLowerCase();
                if (!platHogar) {
                    if (lowerInputHogar.includes('disney')) platHogar = 'disney';
                    else if (lowerInputHogar.includes('netflix') || lowerInputHogar.includes('estoy de viaje') || isSheeritVerifierScreen) platHogar = 'netflix';
                }
                if (!platHogar) {
                    try {
                        const { getClientServices } = require('./apiService');
                        const clientRows = await getClientServices(userId);
                        if (Array.isArray(clientRows) && clientRows.length > 0) {
                            const hasDisney = clientRows.some(r => (r.servicio || r.plataforma || '').toLowerCase().includes('disney'));
                            const hasNetflix = clientRows.some(r => (r.servicio || r.plataforma || '').toLowerCase().includes('netflix'));
                            if (hasDisney && !hasNetflix) platHogar = 'disney';
                            else if (hasNetflix) platHogar = 'netflix';
                        }
                    } catch (errH) {
                        console.error('[Hogar Interceptor] Error consultando servicios del cliente:', errH.message);
                    }
                }

                if (platHogar.includes('disney')) {
                    await message.reply(
                        "🤖 Veo que tu televisor muestra el bloqueo de *Hogar de Disney+*. ¡No te preocupes! Para solucionarlo en segundos, sigue estos pasos:\n\n" +
                        "1️⃣ En tu TV, selecciona la opción *\"Actualizar Hogar\"* o *\"Estoy fuera de casa\"*.\n" +
                        "2️⃣ En la siguiente pantalla, dale clic a *\"Enviar correo electrónico\"* (te pedirá un código de acceso único).\n" +
                        "3️⃣ Apenas te salga que el correo fue enviado, escríbeme por aquí *\"código de Disney\"* (o ingresa a *https://sheerit.co/actualizar/* con tu número de celular) y te entregaré el código de inmediato. ✨"
                    );
                    return;
                } else {
                    await message.reply(
                        "🤖 Veo que tu televisor muestra el aviso de *Hogar con Netflix*. ¡Es muy fácil solucionarlo! Sigue estos pasos:\n\n" +
                        "1️⃣ En la pantalla de tu TV, selecciona *\"Actualizar el Hogar con Netflix\"* o *\"Estoy de viaje / Ver temporalmente\"*.\n" +
                        "2️⃣ Luego selecciona la opción *\"Enviar correo electrónico\"*.\n" +
                        "3️⃣ En cuanto el TV te indique que el correo fue enviado, escríbeme por aquí *\"ya envié el correo\"* (o entra a *https://sheerit.co/actualizar/*) para aprobarte el enlace o darte el código al instante. 🍿"
                    );
                    return;
                }
            }

            // Determinar si el nombre es completo según la IA o si ya lo teníamos validado
            const nameIsComplete = detection.isNameComplete || false;

            // 4. RECUPERACIÓN DE ESTADO (Stateless Recovery)
            if (detection.recoveredState) {
                if (detection.recoveredState === 'waiting_human') {
                    try {
                        const chat = await message.getChat();
                        const recentMsgs = await chat.fetchMessages({ limit: 15 });
                        const lastHumanMsg = [...recentMsgs].reverse().find(m => m.fromMe && m.body && !m.body.includes('🤖'));
                        if (lastHumanMsg) {
                            const lastHumanTimeMs = lastHumanMsg.timestamp * 1000;
                            const timeSinceLastHumanMs = Date.now() - lastHumanTimeMs;
                            const hoursSinceLastHuman = timeSinceLastHumanMs / (1000 * 60 * 60);
                            const cleanRecoveryText = String(message.body || '').trim();
                            const isQuotedReply = Boolean(message.hasQuotedMsg);
                            const isShortCourtesyOrAck = cleanRecoveryText.split(/\s+/).filter(Boolean).length <= 4 &&
                                /^(si|s[ií](\s+se[nñ]or[a]?)?|ok|okay|okey|ah\s+okey(\s+gracias)?|gracias|muchas\s+gracias|listo|claro|dale|bueno|perfecto|entendido)[!.,🙏😊👍\s]*$/i.test(cleanRecoveryText);

                            console.log(`[Flow Recovery Debug] Último mensaje humano detectado hace ${hoursSinceLastHuman.toFixed(2)} horas (quoted=${isQuotedReply}, shortAck=${isShortCourtesyOrAck}).`);
                            if (hoursSinceLastHuman > 2) {
                                if ((isQuotedReply || isShortCourtesyOrAck) && hoursSinceLastHuman <= 12) {
                                    console.log(`[Flow Recovery] 🤫 Respuesta directa/citada o cortesía corta hacia asesor del mismo día (${hoursSinceLastHuman.toFixed(2)}h). Manteniendo 'waiting_human' para no interrumpir.`);
                                } else {
                                    console.log(`[Flow Recovery] 🕒 El último mensaje del asesor fue hace más de 2 horas. Ignorando 'waiting_human' recuperado por la IA.`);
                                    detection.recoveredState = null;
                                    if (detection.intent === 'soporte' && isShortCourtesyOrAck) {
                                        console.log(`[Flow Recovery] 🤫 Evitando 'intent=soporte' huérfano para afirmación/cortesía corta ("${cleanRecoveryText}").`);
                                        detection.intent = 'cierre';
                                    }
                                }
                            }
                        } else {
                            console.log(`[Flow Recovery Debug] No se encontró mensaje humano previo en los últimos 15 mensajes. Ignorando 'waiting_human'.`);
                            detection.recoveredState = null;
                        }
                    } catch (e) {
                        console.error("[Flow Recovery Error] Error al verificar último mensaje humano:", e.message);
                    }
                }
            }

            const recentPaymentValidatedTs = (currentStateData && currentStateData.lastPaymentValidated) ||
                (cachedState && cachedState.lastPaymentValidated) || 0;
            const hasRecentPaymentValidation = Boolean(recentPaymentValidatedTs && (Date.now() - recentPaymentValidatedTs < 1000 * 60 * 20));
            const isReplyingLocationOrIspQuestion = Boolean(
                quotedContextText &&
                /localidad\s+o\s+municipio|operador\s+de\s+internet|suba-movistar/i.test(quotedContextText)
            );

            if (isReplyingLocationOrIspQuestion || (hasRecentPaymentValidation && (detection.intent === 'pagar' || detection.recoveredState === 'awaiting_payment_confirmation'))) {
                console.log(`[Flow Recovery Guard] 🛡️ Respuesta de localidad/operador o pago recién validado para @${userId.replace('@c.us', '')}. Evitando reenviar resumen de cobro.`);
                detection.recoveredState = 'waiting_human';
                detection.intent = 'soporte';
            }

            if (detection.recoveredState) {
                console.log(`[Flow Recovery] Recuperando estado: ${detection.recoveredState} para @${userId.replace('@c.us', '')}`);
                const metadata = detection.metadata || {};
                const prevAdvisorMeta = (currentStateData && typeof currentStateData === 'object') ? {
                    ...(currentStateData.waiting_human_mode ? { waiting_human_mode: currentStateData.waiting_human_mode } : {}),
                    ...(currentStateData.lastHumanInteraction ? { lastHumanInteraction: currentStateData.lastHumanInteraction } : {}),
                    ...(currentStateData.agent ? { agent: currentStateData.agent } : {}),
                    ...(recentPaymentValidatedTs ? { lastPaymentValidated: recentPaymentValidatedTs } : {})
                } : {
                    ...(recentPaymentValidatedTs ? { lastPaymentValidated: recentPaymentValidatedTs } : {})
                };
                const recoveredName = foundName || (preservedCartData && preservedCartData.nombre) || (currentStateData && currentStateData.nombre) || null;
                userStates.set(userId, { ...preservedCartData, ...prevAdvisorMeta, state: detection.recoveredState, nombre: recoveredName, ...metadata });

                if (detection.recoveredState === 'waiting_human') {
                    if (['renovar', 'pagar'].includes(detection.intent) && !message.hasMedia) {
                        if (await tryHandlePaymentPromise(message, userId, userStates, inputToUse || message.body, userAccounts)) {
                            return;
                        }
                    }
                    // Si la intención es soporte o compra con frustración y NO hay asesor humano activo reciente, NO nos quedamos callados.
                    // Esto evita que el bot ignore fallas reales si un humano habló hace días, pero respeta si un asesor atiende ahora mismo.
                    const isCritical = ['soporte', 'comprar', 'pagar'].includes(detection.intent);
                    if (isCritical && (detection.frustrationLevel >= 4) && !hasRecentHuman) {
                        console.log(`[Flow Recovery] 🚨 Detectada intención crítica (${detection.intent}) con frustración (${detection.frustrationLevel}). Rompiendo silencio para @${userId}.`);
                    } else {
                        console.log(`[Flow Recovery] 🤫 Silenciando bot para @${userId.replace('@c.us', '')} por intervención humana detectada en historial.`);
                        return; // Silencio absoluto si un humano estaba hablando y no hay urgencia
                    }
                }

                if (detection.recoveredState === 'awaiting_payment_method') {
                    if (['pagar', 'comprar', 'renovar'].includes(detection.intent) || (detection.metadata && detection.metadata.paymentMethod)) {
                        const recoveryMedia = (typeof mediaData !== 'undefined' && Array.isArray(mediaData) && mediaData.length > 0) ? mediaData[0] : null;
                        await handleAwaitingPaymentMethod(message, userId, Boolean(message.hasMedia || recoveryMedia), recoveryMedia, inputToUse);
                    } else {
                        await message.reply(`🤖 ¡Hola${foundName ? ' ' + foundName : ''}! Veo que estábamos en proceso de pago. ¿Por cuál medio deseas realizar la transferencia? (Nequi, Daviplata, Bancolombia, etc.)`);
                    }
                    return;
                }
            }

            // --- VERIFICACIÓN INTELIGENTE DE VENTAS WEB PENDIENTES (TEMPORALES) ---
            try {
                const { checkPendingWebSaleForPhone } = require('./billingService');
                const pendingSale = await checkPendingWebSaleForPhone(realPhone, foundName);
                if (pendingSale) {
                    console.log(`[Web Sale Check] Detectada venta pendiente en BD para ${realPhone}: Orden ${pendingSale.order_id}`);
                    const apiKey = process.env.BOLD_IDENTITY_KEY;
                    let isApprovedInBold = false;
                    if (apiKey && pendingSale.payment_link) {
                        try {
                            const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
                            const boldRes = await fetch(`https://integrations.api.bold.co/online/link/v1/${pendingSale.payment_link}`, {
                                method: 'GET',
                                headers: { 'Authorization': `x-api-key ${apiKey}`, 'Content-Type': 'application/json' }
                            });
                            if (boldRes.ok) {
                                const boldData = await boldRes.json();
                                const bState = (boldData.status || boldData.data?.status || '').toUpperCase();
                                if (bState === 'PAID' || bState === 'APPROVED' || bState === 'SUCCESS') {
                                    isApprovedInBold = true;
                                }
                            }
                        } catch (e) { }
                    }

                    const lowerInput = (inputToUse || '').toLowerCase();
                    const isRejectingOrder = /no he pedido|no ped[ií]|no compr[eé]|error|no es m[ií]o/i.test(lowerInput);
                    const isPaymentQuery = message.hasMedia || 
                        /ya pagu[eé]|comprobante|mi pedido|mis claves|mi orden|mi cuenta|compr[eé]|pagu[eé]|no me lleg[oó]|no me ha llegado|no recib[ií]|no me aparece|qu[eé] debo hacer|haciendo mal/i.test(lowerInput) ||
                        (pendingSale.platformName && lowerInput.includes(pendingSale.platformName.toLowerCase().split(' ')[0]));

                    if (isApprovedInBold) {
                        console.log(`[Web Sale Check] ✅ ¡Orden ${pendingSale.order_id} aprobada en Bold API! Ejecutando entrega inmediata...`);
                        await approveBoldOrder(pendingSale.order_id);
                        return;
                    } else if (isPaymentQuery && !isRejectingOrder) {
                        const amountFmt = pendingSale.amount ? `$${Number(pendingSale.amount).toLocaleString('es-CO')} COP` : '';
                        await message.reply(
                            `🤖 ¡Hola ${pendingSale.firstName || ''}! 👋 Veo que registraste una compra de *${pendingSale.platformName}* (${amountFmt}) en nuestra página web (Orden \`${pendingSale.order_id}\`). 🎉\n\n` +
                            `En este momento estamos monitoreando la confirmación de tu pago en la pasarela (Bold / PSE / Tarjeta). Si ya realizaste el pago y se debitó de tu cuenta, por favor envíanos la foto o captura del comprobante aquí para validarlo y entregarte tus credenciales de inmediato. 😊`
                        );
                        return;
                    }
                }
            } catch (pErr) {
                console.error("[Web Sale Check Error]:", pErr.message);
            }

            // 4.5 DETECCIÓN DE FRUSTRACIÓN / INSISTENCIA (Startup/Unread handle)
            const frustration = detection.frustrationLevel || 0;
            const unreads = message._unreadCount || 0;

            const solvableIntents = ["comprar", "pagar", "credenciales", "catalogo", "renovar", "soporte"];
            const cleanText = (message.body || "").toLowerCase().trim();
            const isExplicitHumanRequest = cleanText.includes('asesor') || cleanText.includes('humano') || cleanText === '5';
            const shouldForceHuman = isExplicitHumanRequest || (!message.hasMedia && unreads >= 10);

            if (shouldForceHuman && (isExplicitHumanRequest || !solvableIntents.includes(detection.intent))) {
                console.log(`[Flow Recovery] 🚨 Detectada alta frustración/insistencia para @${userId}. Pasando a waiting_human.`);

                const { isSupportOpen, getSupportScheduleConfig, getQueuePosition } = require('./supportScheduleService');
                const supportStatus = await isSupportOpen();

                userStates.set(userId, {
                    state: 'waiting_human',
                    nombre: foundName,
                    waitingCount: 1,
                    waiting_human_mode: 'bot'
                });

                if (!supportStatus.open) {
                    const { getOfflineReplyMessage } = require('./supportScheduleService');
                    const offlineMsg = await getOfflineReplyMessage(userId, userStates);
                    await message.reply(offlineMsg);
                } else {
                    const queuePos = getQueuePosition(userId, userStates);
                    let replyText = "🤖 Hola, he detectado que necesitas soporte personalizado. Ya le dejé un recordatorio a un asesor humano para que revise tu caso personalmente. Recuerda que de forma automática puedo ayudarte a **vender cuentas, revisar tus credenciales, registrar pagos y extraer códigos de acceso (2FA/Hogar/TV de Netflix, Disney+, Max, etc. escribiendo 'código de ...')**.";
                    if (queuePos) {
                        replyText += `\n\n📌 *Tu turno en la cola de espera:* #${queuePos}. En un momento te atenderemos. ¡Gracias por tu paciencia! 😊`;
                    } else {
                        replyText += "\n\nEn un momento te atenderemos. ¡Gracias por tu paciencia! 😊";
                    }
                    await message.reply(replyText);
                }
                return;
            }

            // 5. MANEJO DE INTENCIONES
            if (detection.intent === 'cancelar') {
                console.log(`[Cierre] Intent 'cancelar' detectado para ${userId}. Pidiendo razón de churn.`);

                let rowsToCancel = [];
                if (userAccounts && userAccounts.length > 0) {
                    let targetAccounts = [];
                    if (detection.detectedPlatform) {
                        const tokens = String(detection.detectedPlatform)
                            .split(/\s*(?:,|\/|;|\by\b|\be\b)\s*/i)
                            .map(t => t.toLowerCase().replace(/[^a-z0-9]/g, ''))
                            .filter(Boolean);
                        targetAccounts = userAccounts.filter(a => {
                            const st = (a.Streaming || "").toLowerCase().replace(/[^a-z0-9]/g, '');
                            return st && tokens.some(tok => st.includes(tok) || tok.includes(st));
                        });
                    } else if (userAccounts.length === 1) {
                        targetAccounts = [userAccounts[0]];
                    } else {
                        const parseExpMs = (acc) => {
                            const raw = String(acc.vencimiento || acc.Columna4 || acc.deben || '').trim();
                            if (!raw) return Infinity;
                            const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
                            if (iso) return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])).getTime();
                            const dmy = raw.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})/);
                            if (dmy) {
                                const yr = dmy[3].length === 2 ? 2000 + Number(dmy[3]) : Number(dmy[3]);
                                return new Date(yr, Number(dmy[2]) - 1, Number(dmy[1])).getTime();
                            }
                            const parsed = Date.parse(raw);
                            return Number.isNaN(parsed) ? Infinity : parsed;
                        };
                        const nowMs = Date.now();
                        const threeDaysMs = 3 * 24 * 60 * 60 * 1000;
                        const dueAccounts = userAccounts.filter(acc => (parseExpMs(acc) - nowMs) <= threeDaysMs);
                        if (dueAccounts.length === 1) {
                            targetAccounts = [dueAccounts[0]];
                        } else if (dueAccounts.length > 1) {
                            const duePlatList = Array.from(new Set(dueAccounts.map(a => a.Streaming || 'Servicio').filter(Boolean))).join(', ');
                            userStates.set(userId, {
                                state: 'awaiting_churn_account_selection',
                                nombre: foundName,
                                candidateAccounts: dueAccounts
                            });
                            await message.reply(`🤖 Veo que tienes varias cuentas próximas a vencer o vencidas (*${duePlatList}*). ¿Me confirmas por favor cuál o cuáles de ellas no deseas renovar? 😊`);
                            return;
                        }
                    }
                    if (targetAccounts.length === 0 && userAccounts.length > 1) {
                        const platList = Array.from(new Set(userAccounts.map(a => a.Streaming || 'Servicio').filter(Boolean))).join(', ');
                        userStates.set(userId, {
                            state: 'awaiting_churn_account_selection',
                            nombre: foundName,
                            candidateAccounts: userAccounts
                        });
                        await message.reply(`🤖 Veo que tienes varias cuentas registradas (*${platList}*). ¿Me confirmas por favor cuál o cuáles de ellas no deseas renovar o deseas cancelar? 😊`);
                        return;
                    }
                    if (targetAccounts.length === 0) {
                        targetAccounts = [userAccounts[0]];
                    }
                    rowsToCancel = Array.from(new Set(targetAccounts.map(a => a._rowNumber).filter(Boolean)));
                }

                if (rowsToCancel.length > 0) {
                    await message.reply("🤖 Oh, entiendo perfectamente. Lamento mucho que hoy no podamos continuar con tu servicio. 😔\n\nEn Sheerit siempre buscamos mejorar: ¿podrías contarnos brevemente la razón de tu decisión? Tu opinión nos ayuda mucho a ser mejores.");
                    userStates.set(userId, {
                        state: 'awaiting_churn_reason',
                        nombre: foundName,
                        rowNumber: rowsToCancel[0],
                        churnPlatforms: rowsToCancel
                    });
                    // Guardado inmediato preventivo ("no renueva - cortar") en caso de que el cliente no responda a la pregunta.
                    const { updateExcelData } = require('./apiService');
                    const dateStr = new Date().toLocaleDateString('es-CO');
                    for (const rowNum of rowsToCancel) {
                        updateExcelData(rowNum, { "observaciones": `no renueva - cortar (bot ${dateStr})` }).catch(e => console.error("[Churn] Error guardado preventivo:", e.message));
                    }

                } else {
                    await message.reply("🤖 Entiendo. ¡Aquí tienes tu casa para cuando decidas volver! 👋");
                    userStates.set(userId, {
                        state: 'waiting_human',
                        waiting_human_mode: 'advisor',
                        nombre: foundName,
                        advisorReason: `No renovación voluntaria${detection.detectedPlatform ? ` (${detection.detectedPlatform})` : ''}: ${inputToUse || 'Cliente reportó no renovar'}`,
                        lastMessage: inputToUse || 'Cliente reportó no renovar',
                        lastMessageTime: Date.now(),
                        clientWaitingSince: Date.now()
                    });
                }
                return;
            }

            if (detection.intent === 'cierre') {
                console.log(`[Cierre] Intent 'cierre' detectado para ${userId}. Fin de charla natural.`);
                // Si el usuario simplemente dice gracias, listo, ok, no necesitamos contestar ni asustarlo con la cancelación.
                return;
            }

            if (detection.intent === 'comprar' || /m[aá]s\s+plataformas|otros\s+servicios|qu[eé]\s+m[aá]s\s+tienen|qu[eé]\s+otros\s+servicios|otra\s+cuenta|agregar\s+otra|cat[aá]logo|qu[eé]\s+plataformas\s+tienen|qu[eé]\s+servicios\s+manejan/i.test(inputToUse)) {
                const existingState = userStates.get(userId) || {};
                const isAskingForMorePlatforms = /m[aá]s\s+plataformas|otros\s+servicios|qu[eé]\s+m[aá]s\s+tienen|qu[eé]\s+otros\s+servicios|otra\s+cuenta|agregar\s+otra|cat[aá]logo|qu[eé]\s+plataformas\s+tienen|qu[eé]\s+servicios\s+manejan|adicional/i.test(inputToUse);

                // SI EL USUARIO TIENE CUENTAS Y NO MENCIONA UNA PLATAFORMA NUEVA, ASUMIMOS QUE ES RENOVACIÓN/PAGO
                const isExplicitPurchase = isAskingForMorePlatforms || ['comprar', 'nueva', 'nuevo', 'interesado', 'interesada', 'adquirir', 'quiero', 'venden', 'precio', 'cotizar', 'cuenta de', 'cuentas de'].some(kw => inputToUse.toLowerCase().includes(kw));

                const requestedPlatLower = (detection.detectedPlatform || "").toLowerCase().trim();
                const userHasRequestedPlat = requestedPlatLower && userAccounts.some(acc => {
                    const plat = (acc.Streaming || "").toLowerCase();
                    return plat.includes(requestedPlatLower) || requestedPlatLower.includes(plat);
                });

                // Solo redirigir a processCheckPrices si NO mencionó una plataforma nueva, Y (ya tiene contratada esa plataforma o no especificó ninguna)
                if (userAccounts.length > 0 && !isExplicitPurchase && (!requestedPlatLower || userHasRequestedPlat)) {
                    const durationMonths = getDurationMonths(detection, inputToUse);
                    await processCheckPrices(message, userId, userStates, inputToUse, detection.detectedPlatform, durationMonths);
                    return;
                }

                // Limpiar siempre estado de renovación heredado cuando inicia compra nueva o pide más plataformas
                existingState.isRenewal = false;
                existingState.items = [];
                existingState.total = 0;

                // Priorizamos la venta: Si ya tenemos algún nombre (venga de contactos o de la IA), seguimos adelante.
                if (!foundName) {
                    await message.reply(`🤖 ¡Hola! Con gusto te ayudo con tu compra. ¿Me podrías regalar tu nombre y apellido completo para registrarte oficialmente? 😊`);
                    userStates.set(userId, { ...existingState, state: 'awaiting_name_for_contact', nextFlow: 'comprar', detectedPlatform: detection.detectedPlatform || null, isRenewal: false, items: [], total: 0 });
                    return;
                }

                // OPTIMIZACIÓN: Si el usuario ya especificó qué quiere desde el saludo (ej. "Hola, Netflix")
                // Validamos que la plataforma pertenezca estrictamente a nuestro catálogo oficial antes de cotizar.
                if (detection.detectedPlatform) {
                    const { getPlatforms } = require('./salesService');
                    const catalogPlatforms = await getPlatforms();
                    const reqClean = detection.detectedPlatform.toLowerCase().replace(/[^a-z0-9]/g, '');
                    const isSupportedPlatform = catalogPlatforms.some(p => {
                        const pClean = (p.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                        return pClean && (pClean.includes(reqClean) || reqClean.includes(pClean));
                    }) || ['amazon', 'prime', 'hbo', 'max', 'disney', 'star', 'office', 'm365', 'microsoft', 'apple', 'netflix', 'spotify', 'youtube', 'crunchyroll', 'paramount', 'vix', 'canva', 'chatgpt', 'gpt', 'claude', 'capcut', 'duolingo'].some(alias => reqClean.includes(alias));

                    if (!isSupportedPlatform) {
                        const isLiveTvRequest = /^win$|directv|dgo|winsport|winplus|magis|telelatino|clarovideo|movistartv|espn|foxsport|tvenvivo|canales/i.test(reqClean);
                        const iptvPlatform = catalogPlatforms.find(p => (p.name || '').toLowerCase().includes('iptv'));
                        if (isLiveTvRequest && iptvPlatform && iptvPlatform.isAvailable !== false) {
                            const iptvPrice = Number(iptvPlatform.price) || 10000;
                            console.log(`[Catalog Guard] Solicitud de TV en vivo (${detection.detectedPlatform}) puenteada proactivamente a IPTV ($${iptvPrice}) para @${userId}.`);
                            const nextState = { ...existingState, state: 'awaiting_purchase_platforms', nombre: foundName, isRenewal: false, items: [], total: 0 };
                            userStates.set(userId, nextState);
                            if (cleanPhoneJid) userStates.set(cleanPhoneJid, nextState);
                            await message.reply(
                                `🤖 ¡Hola ${foundName}! No vendemos *${detection.detectedPlatform}* directamente como cuenta oficial, pero con nuestro servicio de *IPTV* (*$${iptvPrice.toLocaleString('es-CO')} COP/mes*) sí puedes ver canales en vivo de TV, deportes y gran parte de esa programación (+10.000 canales, películas y series VOD en HD/FHD/4K, multi-dispositivo). 📺⚽\n\n¿Te gustaría activar *IPTV* hoy por *$${iptvPrice.toLocaleString('es-CO')} COP/mes*, o prefieres ver el catálogo completo en https://sheerit.co? 😊`
                            );
                            return;
                        }

                        console.log(`[Catalog Guard] Servicio no comercializado detectado (${detection.detectedPlatform}) para @${userId}. Mostrando catálogo oficial e iniciando proceso de venta.`);
                        const nextState = { ...existingState, state: 'awaiting_purchase_platforms', nombre: foundName, isRenewal: false, items: [], total: 0 };
                        userStates.set(userId, nextState);
                        if (cleanPhoneJid) userStates.set(cleanPhoneJid, nextState);
                        await message.reply(`🤖 ¡Hola ${foundName}! Te informamos que actualmente no comercializamos *${detection.detectedPlatform}*. Sin embargo, te comparto nuestro catálogo oficial de servicios disponibles con entrega inmediata para que elijas el que más te guste:`);
                        await startPurchaseProcess(message, userId, userStates);
                        return;
                    }

                    console.log(`[Flow Optimization] Saltando menú de plataformas para @${userId}. Plataforma detectada: ${detection.detectedPlatform}`);

                    const rawMsgForFlow = (message.combinedBody || message.body || '').trim();
                    const isShortGreetingOnly = /^(hola|buenas|buenos d[ií]as|buenas tardes|buenas noches|hey|que tal|qué tal)\b/i.test(rawMsgForFlow) && rawMsgForFlow.length < 25;
                    if (isShortGreetingOnly && detection.detectedPlatform && !rawMsgForFlow.toLowerCase().includes(String(detection.detectedPlatform).toLowerCase())) {
                        message.combinedBody = `${rawMsgForFlow} ${detection.detectedPlatform}`;
                    }

                    const nextState = { ...existingState, state: 'awaiting_purchase_platforms', nombre: foundName, isRenewal: false, items: [], total: 0 };
                    userStates.set(userId, nextState);
                    if (cleanPhoneJid) userStates.set(cleanPhoneJid, nextState);
                    await handleSubscriptionInterest(message, userId, userStates, client, GROUP_ID);
                    return;
                }

                // Flujo estándar con menú
                const nextState = { ...existingState, state: 'awaiting_purchase_platforms', nombre: foundName, isRenewal: false, items: [], total: 0 };
                userStates.set(userId, nextState);
                if (cleanPhoneJid) userStates.set(cleanPhoneJid, nextState);
                await message.reply(`🤖 ¡Perfecto ${foundName}! Con gusto te ayudo con tu compra.`);
                await startPurchaseProcess(message, userId, userStates);
                return;
            } else if (detection.intent === 'renovar') {
                const stateData = userStates.get(userId) || {};
                const rawRenText = String(inputToUse || message.body || '').trim();
                const wantsToPayNow = rawRenText === '3' || /\b(quiero\s+renovar|voy\s+a\s+renovar|quiero\s+pagar|ya\s+pagu[eé]|cu[aá]nto\s+(es|vale|cuesta|debo|ser[ií]a)|dame\s+(el\s+)?total|medios?\s+de\s+pago)\b/i.test(rawRenText);
                const isExpiryTimeOrNonRenewalQuery = !message.hasMedia && !wantsToPayNow && (
                    /\b(a\s+qu[eé]\s+horas?|qu[eé]\s+hora|hasta\s+qu[eé]\s+hora)\b.*\b(vence|caduca|termina|corta|corte|acaba|sirve|funciona)\b/i.test(rawRenText) ||
                    /\b(vence|caduca|corta|corte)\b.*\b(hora|horas)\b/i.test(rawRenText) ||
                    /\b(no\s+(lo\s+|la\s+)?voy\s+a\s+(necesitar|renovar|usar)|no\s+renovar|solo\s+(lo\s+|la\s+)?necesito\s+(para|hasta)|sino\s+hasta\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre|el\s+otro\s+mes|la\s+pr[oó]xima)|hasta\s+en\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre))\b/i.test(rawRenText)
                );
                if (isExpiryTimeOrNonRenewalQuery) {
                    console.log(`[Intent Renovar Guard] 💬 Consulta sobre hora de vencimiento o pausa temporal detectada para @${userId}. Respondiendo conversacionalmente sin TU RESUMEN DE PAGO.`);
                    const fallbackInput = quotedContextText ? `${quotedContextText}\n${inputToUse}` : inputToUse;
                    const fallbackHist = quotedContextText ? `${hist}\n${quotedContextText}` : hist;
                    const fallbackMedia = (mediaData && mediaData.length > 0) ? mediaData[0] : quotedMediaItem;
                    const fallbackResult = await generateEmpatheticFallback(fallbackInput, isMedia || Boolean(quotedMediaItem), fallbackHist, fallbackMedia, userAccounts, userId, userStates);
                    if (typeof fallbackResult === 'string') {
                        await safeReply(message, fallbackResult, userId);
                    } else {
                        await safeReply(message, fallbackResult.replyMessage, userId);
                        if (fallbackResult.needsEscalation) {
                            userStates.set(userId, { ...stateData, state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });
                        }
                    }
                    return;
                }
                const lastValidated = stateData.lastPaymentValidated || 
                                      (userStates.get(userId) && userStates.get(userId).lastPaymentValidated) ||
                                      (cleanPhoneJid && userStates.get(cleanPhoneJid) && userStates.get(cleanPhoneJid).lastPaymentValidated) ||
                                      (cachedState && cachedState.lastPaymentValidated) || 0;
                if (lastValidated && (Date.now() - lastValidated < 1000 * 60 * 20)) {
                    console.log(`[Intent Renovar] Pago recién validado para @${userId} (<20m). Confirmando recepción.`);
                    await message.reply("🤖 ¡Tu pago ya fue recibido y verificado con éxito! 🎉 Nuestro equipo ya tiene tu servicio en proceso de entrega/activación. ¡Muchas gracias por tu paciencia! 😊");
                    return;
                }
                if (!message.hasMedia && isExplicitPaymentMessage(inputToUse || message.body)) {
                    console.log(`[Intent Renovar] Cliente @${userId} afirma haber pagado sin comprobante: "${inputToUse || message.body}". Solicitando comprobante.`);
                    await message.reply("🤖 ¡Hola! Para poder verificar tu pago y proceder con la entrega/renovación de inmediato, por favor envíanos la *captura de pantalla o foto del comprobante de transferencia* 📸. ¡Quedo muy atento! 😊");
                    userStates.set(userId, { ...stateData, state: 'awaiting_payment_confirmation' });
                    return;
                }
                if (await tryHandlePaymentPromise(message, userId, userStates, inputToUse || message.body, userAccounts)) return;
                const durationMonths = getDurationMonths(detection, inputToUse);
                await processCheckPrices(message, userId, userStates, inputToUse, detection.detectedPlatform, durationMonths);
                return;
            } else if (detection.intent === 'credenciales') {
                const { processCheckCredentials } = require('./billingService');
                await processCheckCredentials(userId, client, message.body, "", userStates, userAccounts);
                return;
            } else if (detection.intent === 'catalogo') {
                await message.reply("🤖 ¡Claro! Puedes ver nuestro catálogo actualizado con todos los precios y realizar tu compra directamente en nuestra página web: https://sheerit.co/ 🌐\n\nSi tienes alguna duda específica sobre un servicio, ¡cuéntame!");
                return;
            } else if (detection.intent === 'pagar') {
                const stateData = userStates.get(userId) || {};
                const lastValidated = stateData.lastPaymentValidated || 
                                      (userStates.get(userId) && userStates.get(userId).lastPaymentValidated) ||
                                      (cleanPhoneJid && userStates.get(cleanPhoneJid) && userStates.get(cleanPhoneJid).lastPaymentValidated) ||
                                      (cachedState && cachedState.lastPaymentValidated) || 0;
                if (lastValidated && (Date.now() - lastValidated < 1000 * 60 * 20)) {
                    console.log(`[Intent Pagar] Pago recién validado para @${userId} (<20m). Confirmando recepción.`);
                    await message.reply("🤖 ¡Tu pago ya fue recibido y verificado con éxito! 🎉 Nuestro equipo ya tiene tu servicio en proceso de entrega/activación. ¡Muchas gracias por tu paciencia! 😊");
                    return;
                }
                if (!message.hasMedia && isExplicitPaymentMessage(inputToUse || message.body)) {
                    console.log(`[Intent Pagar] Cliente @${userId} afirma haber pagado sin comprobante: "${inputToUse || message.body}". Solicitando comprobante.`);
                    await message.reply("🤖 ¡Hola! Para poder verificar tu pago y proceder con la entrega/renovación de inmediato, por favor envíanos la *captura de pantalla o foto del comprobante de transferencia* 📸. ¡Quedo muy atento! 😊");
                    userStates.set(userId, { ...stateData, state: 'awaiting_payment_confirmation' });
                    return;
                }

                if (message.hasMedia && mediaData && mediaData.length > 0) {
                    console.log(`[Intent Pagar Media] Cliente @${userId} envió comprobante de pago. Delegando a handleAwaitingPaymentConfirmation.`);
                    userStates.set(userId, { ...stateData, state: 'awaiting_payment_confirmation' });
                    await handleAwaitingPaymentConfirmation(message, userId, true, mediaData[0]);
                    return;
                }

                if (userAccounts.length === 0 && stateData.items && stateData.items.length > 0) {
                    await handleAwaitingPaymentMethod(message, userId, false, null, inputToUse);
                } else {
                    if (await tryHandlePaymentPromise(message, userId, userStates, inputToUse || message.body, userAccounts)) return;
                    const durationMonths = getDurationMonths(detection, inputToUse);
                    await processCheckPrices(message, userId, userStates, inputToUse, detection.detectedPlatform, durationMonths);
                }
                return;
            } else if (detection.intent === 'soporte') {
                const ocrSummaryLower = `${(message.body || '')} ${(detection.explanation || '')} ${(detection.mediaDescription || '')}`.toLowerCase();
                const isPasswordErrorInOcr = [
                    'contraseña incorrecta', 'clave incorrecta', 'ocurrió un error al iniciar sesión', 'ocurrio un error al iniciar sesion',
                    'verifiques tu correo y contraseña', 'verifiques tu correo y contrasena', 'problemas para iniciar sesión', 'problemas para iniciar sesion',
                    'escribir contraseña', 'escribir contrasena'
                ].some(kw => ocrSummaryLower.includes(kw)) && !ocrSummaryLower.includes('ingresa el código') && !ocrSummaryLower.includes('ingresa el codigo') && !ocrSummaryLower.includes('enviamos un código') && !ocrSummaryLower.includes('enviamos un codigo');
                const is2fa = detection.metadata && detection.metadata.is2faScreen && !isPasswordErrorInOcr;
                const platform = detection.detectedPlatform;
                const isHboMaxPlatform = platform && (platform.toLowerCase().includes('hbo') || platform.toLowerCase().includes('max')) && !platform.toLowerCase().includes('claude');
                const isHboHouseholdPrompt = isHboMaxPlatform && [
                    'estoy en casa', 'estoy de viaje', 'pertenece a otra persona',
                    'desde dónde estás intentando', 'desde donde estas intentando'
                ].some(kw => ocrSummaryLower.includes(kw)) && !ocrSummaryLower.includes('ingresa el código') && !ocrSummaryLower.includes('ingresa el codigo');

                if (isHboHouseholdPrompt) {
                    console.log(`[HBO Hogar/Viaje] Detectada pantalla de ubicación en ${platform} para @${userId}. Enviando guía paso a paso.`);
                    await message.reply(
                        `🤖 ¡Hola! Esa pantalla es una verificación de ubicación de *HBO Max*.\n\n` +
                        `Para solucionarlo, sigue estos pasos en tu televisor:\n` +
                        `1️⃣ Selecciona *"Estoy en casa"* (si es tu TV principal) o *"Estoy de viaje"*.\n` +
                        `2️⃣ En la siguiente pantalla, HBO Max te pedirá un *código de verificación*.\n` +
                        `3️⃣ Apenas te aparezca esa pantalla pidiendo el código, escríbeme aquí *"ya pedí el código"* (o envíame la foto) y te lo envío de inmediato. 🚀`
                    );
                    return;
                }

                if (is2fa && platform) {
                    console.log(`[2FA Screen Interceptor] Detectado pantallazo de 2FA para la plataforma: ${platform}`);
                    const { getAccountsByPhone } = require('./apiService');
                    const userAccounts = await getAccountsByPhone(realPhone, foundName);

                    if (userAccounts.length > 0) {
                        const targetPlatformLower = platform.toLowerCase();
                        const { isEmailOtpScreenOrRequest } = require('./totpService');
                        const support2faCodeOptions = {
                            ocrText: ocrSummaryLower,
                            isEmailCodeScreen: isEmailOtpScreenOrRequest(ocrSummaryLower)
                        };
                        const matchingAccounts = userAccounts.filter(c => {
                            const streamingName = (c.Streaming || "").toLowerCase();
                            if ((targetPlatformLower.includes('hbo') || targetPlatformLower.includes('max')) && !targetPlatformLower.includes('claude')) {
                                return (streamingName.includes('hbo') || streamingName.includes('max')) && !streamingName.includes('claude');
                            }
                            if (targetPlatformLower.includes('amazon') || targetPlatformLower.includes('prime')) {
                                return streamingName.includes('amazon') || streamingName.includes('prime');
                            }
                            if (targetPlatformLower.includes('openai') || targetPlatformLower.includes('gpt')) {
                                return streamingName.includes('gpt') || streamingName.includes('chatgpt');
                            }
                            return streamingName.includes(targetPlatformLower) || targetPlatformLower.includes(streamingName);
                        });

                        let targetAccount = null;
                        const fullText = ((message.body || "") + " " + (detection.explanation || "")).toLowerCase();

                        if (matchingAccounts.length === 1) {
                            targetAccount = matchingAccounts[0];
                        } else if (matchingAccounts.length > 1) {
                            // Buscar si mencionó el correo o fragmento del correo
                            const specificMatch = matchingAccounts.find(c => {
                                const mail = (c.correo || "").toLowerCase().trim();
                                const mailUser = mail.split('@')[0];
                                return fullText.includes(mail) || (mailUser.length > 3 && fullText.includes(mailUser));
                            });

                            if (specificMatch) {
                                targetAccount = specificMatch;
                            } else {
                                let msg = `🤖 Hola, detecté que necesitas un código para *${platform.toUpperCase()}*.\n\nVeo que tienes registradas múltiples cuentas de esta plataforma. ¿Para cuál de ellas lo necesitas?\n\n`;
                                matchingAccounts.forEach((acc, idx) => {
                                    const email = (acc.correo || "").trim().toLowerCase();
                                    const profile = acc['pin perfil'] || acc['Nombre'] || "";
                                    const profileStr = profile ? ` (Perfil: ${profile})` : "";
                                    msg += `${idx + 1} - ${email}${profileStr}\n`;
                                });
                                msg += `\n*Responde únicamente con el número de la opción que deseas.* 📲`;

                                await message.reply(msg);

                                userStates.set(userId, {
                                    state: 'awaiting_code_account_selection',
                                    candidates: matchingAccounts,
                                    timestamp: Date.now(),
                                    nombre: foundName,
                                    codeOptions: support2faCodeOptions
                                });
                                return;
                            }
                        }

                        // Si no hay coincidencia directa pero solo tiene 1 cuenta, usar esa
                        if (!targetAccount && userAccounts.length === 1) {
                            targetAccount = userAccounts[0];
                        }

                        // Si tiene varias de otras plataformas y no especificó
                        if (!targetAccount && userAccounts.length > 1) {
                            let msg = `🤖 Hola, detecté que necesitas un código para *${platform.toUpperCase()}*.\n\nVeo que tienes registradas múltiples cuentas activas. ¿De cuál de ellas necesitas el código de verificación?\n\n`;
                            userAccounts.forEach((acc, idx) => {
                                const platName = (acc.Streaming || "").toUpperCase();
                                const email = (acc.correo || "").trim().toLowerCase();
                                const profile = acc['pin perfil'] || acc['Nombre'] || "";
                                const profileStr = profile ? ` (Perfil: ${profile})` : "";
                                msg += `${idx + 1} - *${platName}* - ${email}${profileStr}\n`;
                            });
                            msg += `\n*Responde únicamente con el número de la opción que deseas.* 📲`;

                            await message.reply(msg);

                            userStates.set(userId, {
                                state: 'awaiting_code_account_selection',
                                candidates: userAccounts,
                                timestamp: Date.now(),
                                nombre: foundName,
                                codeOptions: support2faCodeOptions
                            });
                            return;
                        }

                        if (targetAccount) {
                            await processAccountVerificationCode(message, userId, targetAccount, realPhone, client, userStates, support2faCodeOptions);
                            return;
                        }
                    } else {
                        // No tiene cuentas activas
                        await message.reply(`🤖 ¡Hola! Veo que enviaste una captura de pantalla para obtener el código de *${platform.toUpperCase()}*, pero no encontré ninguna cuenta activa de esa plataforma vinculada a tu número de WhatsApp. Si deseas renovar o adquirir una, por favor indícalo. 😊`);
                        return;
                    }
                }

                // Si no es un caso de 2FA/código con imagen, revisamos si pide código/enlace por texto antes de tratarlo como soporte o pago
                const wasAwaitingDetails = currentStateData && currentStateData.state === 'awaiting_support_details';
                const cleanText = (message.body || "").toLowerCase().trim();
                const hasIncomingImage = Boolean(message.hasMedia || (mediaData && mediaData.length > 0));
                const isIssueOrActivationReport = ['desactivado', 'desactivada', 'no está activado', 'no esta activado', 'suspendido', 'suspendida', 'vencido', 'vencida', 'error', 'no funciona', 'caído', 'caido', 'no me deja', 'no puedo', 'contraseña', 'contrasena', 'clave'].some(kw => cleanText.includes(kw));
                const isCodeTextRequest = !hasIncomingImage && !isIssueOrActivationReport && ['código', 'codigo', 'solicité', 'solicite', 'pedí', 'pedi', 'enlace', 'link', 'token', '2fa'].some(kw => cleanText.includes(kw));
                if (isCodeTextRequest && userAccounts && userAccounts.length > 0) {
                    const textPlatformHint = ['claude', 'apple', 'netflix', 'chatgpt', 'gpt', 'disney', 'amazon', 'prime', 'hbo', 'max', 'spotify', 'canva', 'youtube', 'paramount', 'crunchyroll'].find(p => cleanText.includes(p));
                    const effectivePlatform = (platform || textPlatformHint || '').toLowerCase().trim();
                    const matchingAccounts = effectivePlatform
                        ? userAccounts.filter(acc => {
                            const accStream = (acc.Streaming || acc.servicio || '').toLowerCase();
                            if (effectivePlatform.includes('gpt')) return accStream.includes('gpt');
                            if (effectivePlatform.includes('amazon') || effectivePlatform.includes('prime')) return accStream.includes('amazon') || accStream.includes('prime');
                            if ((effectivePlatform.includes('hbo') || effectivePlatform.includes('max')) && !effectivePlatform.includes('claude')) return (accStream.includes('hbo') || accStream.includes('max')) && !accStream.includes('claude');
                            return accStream.includes(effectivePlatform) || (accStream && effectivePlatform.includes(accStream));
                        })
                        : [];
                    const targetAccount = matchingAccounts.length === 1
                        ? matchingAccounts[0]
                        : (!effectivePlatform && userAccounts.length === 1 ? userAccounts[0] : null);
                    if (targetAccount) {
                        const { isEmailOtpScreenOrRequest } = require('./totpService');
                        const textCodeOptions = {
                            ocrText: cleanText,
                            isEmailCodeScreen: isEmailOtpScreenOrRequest(cleanText)
                        };
                        userStates.delete(userId);
                        await processAccountVerificationCode(message, userId, targetAccount, realPhone, client, userStates, textCodeOptions);
                        return;
                    }
                }
                const isExplicitHumanRequest = cleanText.includes('asesor') || cleanText.includes('humano') || cleanText === '5';

                if (isExplicitHumanRequest && !hasIncomingImage) {
                    const { isSupportOpen, getSupportScheduleConfig, getQueuePosition } = require('./supportScheduleService');
                    const supportStatus = await isSupportOpen();

                    const prevSt = userStates.get(userId) || {};
                    userStates.set(userId, {
                        ...prevSt,
                        state: 'waiting_human',
                        waitingCount: 0,
                        waiting_human_mode: 'bot',
                        nombre: foundName || prevSt.nombre,
                        realPhone: realPhone || prevSt.realPhone,
                        chatJid: message.from,
                        advisorReason: (message.body || '').trim() || 'Solicitud de asesor / soporte',
                        waitingTimestamp: Date.now(),
                        clientWaitingSince: Date.now()
                    });

                    try {
                        const groupChat = await client.getChatById(GROUP_ID);
                        if (groupChat) {
                            const { getClientDisplayInfo } = require('./billingService');
                            const cInfo = await getClientDisplayInfo(userId, client, message, userStates.get(userId));
                            await groupChat.sendMessage(`🚨 *Soporte Técnico / Asesor Requerido* (${cInfo.userTag})\n\nMotivo: "${(message.body || 'Solicitud de asesor').trim()}"`);
                        }
                    } catch (gErr) {
                        console.error('Error notificando soporte al grupo:', gErr.message);
                    }

                    if (!supportStatus.open) {
                        const { getOfflineReplyMessage } = require('./supportScheduleService');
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
                } else if (isMedia || message.hasMedia || (mediaData && mediaData.length > 0)) {
                    // Flujo unificado (Capa 3): analizar la captura con Visión + RAG + Mapa de Perfiles Hermanos
                    const precomputedDesc = (detection && detection.mediaDescription) ? detection.mediaDescription : null;
                    const dispatchRes = await dispatchOpenOrSupportTurn({
                        turnContext,
                        decision: turnDecision,
                        message,
                        userId,
                        userStates,
                        generateEmpatheticFallback,
                        safeReply,
                        precomputedDesc,
                        branch: 'support_media',
                        sendReply: false
                    });
                    const fallbackMsg = dispatchRes.replyMessage || "";
                    const needsEscalation = dispatchRes.needsEscalation;

                    if (fallbackMsg && fallbackMsg.replace(/🤖|👍|👋|\s/g, '').length >= 3) {
                        console.log(`[Support Media RAG] Respondiendo captura de pantalla con Visión+RAG a @${userId} (needsEscalation=${needsEscalation})`);
                        await safeReply(message, fallbackMsg, userId);
                        if (!needsEscalation) {
                            return;
                        }
                    } else {
                        await safeReply(message, `🤖 ¡Hola! He recibido la captura de pantalla del error que me enviaste. 📺\n\nYa notifiqué a nuestro equipo de soporte técnico para revisar la falla y darte solución lo antes posible. ¡Gracias por tu paciencia! 😊`, userId);
                    }

                    const { maybeForwardUnpaidNetAccountToProvider } = require('./services/providerEscalationService');
                    maybeForwardUnpaidNetAccountToProvider({
                        client,
                        message,
                        userId,
                        userAccounts: (turnContext && (turnContext.accounts || turnContext.userAccounts)) || userAccounts || [],
                        replyText: fallbackMsg,
                        captionText: [message.body || '', precomputedDesc || ''].filter(Boolean).join(' '),
                        mediaData,
                        resolveJidForPhone,
                        adminGroupId: GROUP_ID
                    }).catch(err => console.error('[ProviderEscalation support_media] Error:', err.message));

                    const prevSt = userStates.get(userId) || {};
                    const rawCaption = String((message._data && message._data.caption) || message.body || '').trim();
                    const looksLikeBase64 = /^(\/9j\/|iVBOR|R0lGOD|UklGR|data:image\/)/i.test(rawCaption) || (rawCaption.length > 120 && !/\s/.test(rawCaption.slice(0, 120)));
                    const cleanCaption = looksLikeBase64 ? '' : rawCaption;
                    const captionReason = cleanCaption || 'Captura de pantalla de error enviada por el cliente';
                    userStates.set(userId, {
                        ...prevSt,
                        state: 'waiting_human',
                        waitingCount: 0,
                        waiting_human_mode: 'bot',
                        nombre: foundName || prevSt.nombre,
                        realPhone: realPhone || prevSt.realPhone,
                        chatJid: message.from,
                        advisorReason: captionReason,
                        waitingTimestamp: Date.now(),
                        clientWaitingSince: Date.now()
                    });
                    if (!global.lastGroupSupportAlertByUser) {
                        global.lastGroupSupportAlertByUser = new Map();
                    }
                    const alertUserKey = String(realPhone || prevSt.realPhone || userId || '').replace(/@.*$/, '').replace(/\D/g, '') || String(userId);
                    const lastMemAlertAt = global.lastGroupSupportAlertByUser.get(alertUserKey) || 0;
                    const alreadyNotifiedRecently = (
                        (lastMemAlertAt && (Date.now() - lastMemAlertAt) < 30 * 60 * 1000) ||
                        (prevSt.lastGroupSupportAlertAt && (Date.now() - prevSt.lastGroupSupportAlertAt) < 30 * 60 * 1000) ||
                        (prevSt.state === 'waiting_human' && prevSt.waitingTimestamp && (Date.now() - prevSt.waitingTimestamp) < 15 * 60 * 1000)
                    );
                    if (!alreadyNotifiedRecently) {
                        global.lastGroupSupportAlertByUser.set(alertUserKey, Date.now());
                        try {
                            const groupChat = await client.getChatById(GROUP_ID);
                            if (groupChat) {
                                const { getClientDisplayInfo } = require('./billingService');
                                const cInfo = await getClientDisplayInfo(userId, client, message, userStates.get(userId));
                                const accountsList = (turnContext && (turnContext.accounts || turnContext.userAccounts)) || userAccounts || [];
                                const detectedPlatLower = String((detection && detection.detectedPlatform) || '').toLowerCase();
                                const detectedPlats = detectedPlatLower.split(',').map(s => s.trim()).filter(Boolean);
                                const prioritizedAccounts = detectedPlats.length > 0
                                    ? accountsList.filter(acc => {
                                        const stName = String(acc.Streaming || acc.Plataforma || acc.plataforma || '').toLowerCase();
                                        return detectedPlats.some(dp => stName.includes(dp) || dp.includes(stName));
                                    })
                                    : [];
                                const accountsToShow = (prioritizedAccounts.length > 0 ? prioritizedAccounts : accountsList).slice(0, 3);
                                const accountsText = accountsToShow.length > 0
                                    ? accountsToShow.map(acc => {
                                        const plat = acc.Streaming || acc.Plataforma || acc.plataforma || 'Servicio';
                                        const mail = acc.Correo || acc.correo || acc.usuario || 'sin correo';
                                        const vence = acc.Vencimiento || acc.vencimiento || acc.deben || acc.Deben || 'sin fecha';
                                        return `• ${plat} — ${mail} (vence ${vence})`;
                                    }).join('\n')
                                    : '• Sin cuentas activas registradas en Excel';

                                const ocrRaw = String(precomputedDesc || (detection && detection.explanation) || '').replace(/\s+/g, ' ').trim();
                                const botRaw = String(fallbackMsg || '').replace(/\s+/g, ' ').trim();
                                const alertLines = [
                                    `🚨 *Captura de Error / Soporte Técnico* (${cInfo.userTag})`,
                                    '',
                                    `📺 *Cuenta(s):*\n${accountsText}`
                                ];
                                if (cleanCaption) {
                                    alertLines.push(`\n💬 *Cliente:* "${cleanCaption.slice(0, 200)}"`);
                                }
                                if (ocrRaw) {
                                    alertLines.push(`\n🔎 *Qué muestra la captura:* ${ocrRaw.slice(0, 280)}`);
                                }
                                if (botRaw) {
                                    alertLines.push(`\n🤖 *Bot respondió:* ${botRaw.slice(0, 220)}`);
                                }
                                const alertText = alertLines.join('\n');

                                const firstMedia = Array.isArray(mediaData) && mediaData[0] ? mediaData[0] : null;
                                if (firstMedia && firstMedia.data && firstMedia.mimeType) {
                                    try {
                                        const { MessageMedia } = require('whatsapp-web.js');
                                        const mediaToSend = new MessageMedia(firstMedia.mimeType, firstMedia.data);
                                        await groupChat.sendMessage(mediaToSend, { caption: alertText });
                                    } catch (mediaSendErr) {
                                        console.warn('[Support Alert Media Fallback] Error enviando imagen al grupo, enviando solo texto:', mediaSendErr.message);
                                        await groupChat.sendMessage(alertText);
                                    }
                                } else {
                                    await groupChat.sendMessage(alertText);
                                }
                                const curSt = userStates.get(userId) || {};
                                userStates.set(userId, { ...curSt, lastGroupSupportAlertAt: Date.now() });
                            }
                        } catch (gErr) {
                            console.error('Error notificando captura de error al grupo:', gErr.message);
                        }
                    }
                } else {
                    // El usuario envió texto describiendo un problema o preguntando algo (ej: "por qué sale actualización de hogar")
                    const hasDescriptiveContent = cleanText.length > 12 || [
                        'hogar', 'actualizar', 'pantalla', 'error', 'clave', 'contraseña', 'correo', 'perfil', 'anuncio',
                        'publicidad', 'caido', 'caído', 'pausado', 'netflix', 'disney', 'youtube', 'spotify', 'max', 'prime',
                        'por que', 'por qué', 'como', 'cómo', 'ayuda con', 'no me deja', 'no puedo', 'cerró', 'cerro', 'acceso',
                        'tiempo', 'siempre', 'pide'
                    ].some(kw => cleanText.includes(kw));

                    if (hasDescriptiveContent || (turnDecision && turnDecision.isUnmeasuredScenario)) {
                        const dispatchRes = await dispatchOpenOrSupportTurn({
                            turnContext,
                            decision: turnDecision,
                            message,
                            userId,
                            userStates,
                            generateEmpatheticFallback,
                            safeReply,
                            branch: 'support_text',
                            sendReply: false
                        });
                        if (dispatchRes.silent) {
                            console.log(`[Support Direct Answer] 🤫 Fallback IA solicitó silencio intencional por asesor humano activo para @${userId}.`);
                            return;
                        }
                        const fallbackMsg = dispatchRes.replyMessage || "";

                        if (fallbackMsg && fallbackMsg.replace(/🤖|👍|👋|\s/g, '').length >= 3) {
                            console.log(`[Support Direct Answer] Respondiendo duda técnica/soporte directamente con IA a @${userId}`);
                            await safeReply(message, fallbackMsg, userId);
                            if (dispatchRes.needsEscalation) {
                                const { maybeForwardUnpaidNetAccountToProvider } = require('./services/providerEscalationService');
                                maybeForwardUnpaidNetAccountToProvider({
                                    client,
                                    message,
                                    userId,
                                    userAccounts: (turnContext && (turnContext.accounts || turnContext.userAccounts)) || userAccounts || [],
                                    replyText: fallbackMsg,
                                    captionText: message.body || '',
                                    resolveJidForPhone,
                                    adminGroupId: GROUP_ID
                                }).catch(err => console.error('[ProviderEscalation support_text] Error:', err.message));
                                userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot', nombre: foundName });
                            }
                            return;
                        }
                    }

                    const liveStateData = userStates.get(userId);
                    if (hasRecentHuman || (liveStateData && liveStateData.state === 'waiting_human' && liveStateData.waiting_human_mode === 'advisor')) {
                        console.log(`[Support Direct Answer] 🤫 Asesor humano activo para @${userId}. Omitiendo prompt genérico de soporte para no interrumpir.`);
                        return;
                    }

                    const isResolutionConfirm = /^(ya\s+me\s+dej[oó]|ya\s+pude|ya\s+funcion[oó]|ya\s+qued[oó]|ya\s+se\s+conect[oó]|ya\s+sirve|ya\s+entr[oó]|ya\s+est[aá](\s+listo)?|listo\s+ya\s+(me\s+dej[oó]|funcion[oó]|pude|qued[oó]))[!.,🙏😊👍\s]*$/i.test(cleanText);
                    if (isResolutionConfirm) {
                        console.log(`[Support Direct Answer] ✅ Cliente confirmó resolución ("${cleanText}") para @${userId}. Respondiendo cierre cordial.`);
                        await safeReply(message, `¡Qué buena noticia! 😊 Cualquier otra cosa que necesites me escribes por aquí. 🙌`, userId);
                        return;
                    }

                    const isPureAckOrCourtesy = /^(si|s[ií]\s+se[nñ]or[a]?|ok|okay|okey|ah\s+okey(\s+gracias)?|gracias|muchas\s+gracias|listo|dale|claro|bueno|perfecto|entendido)[!.,🙏😊👍\s]*$/i.test(cleanText);
                    if (isPureAckOrCourtesy) {
                        console.log(`[Support Direct Answer] 🤫 Afirmación/cortesía corta ("${cleanText}") sin descripción de falla para @${userId}. Omitiendo prompt genérico de soporte.`);
                        return;
                    }

                    await safeReply(message, `🤖 ¡Hola! Entiendo que tienes un inconveniente con tu cuenta. Para poder ayudarte a resolverlo de inmediato, por favor **cuéntame qué plataforma es y qué te aparece en pantalla, o envíame una foto del error**. 📲`, userId);
                    userStates.set(userId, { state: 'awaiting_support_details', timestamp: Date.now(), platform: platform, nombre: foundName });
                }
                return;
            }

            // 6. FLUJO POR DEFECTO Y ESCENARIOS NO MEDIDOS (Capa 3)
            const historyForFallback = turnContext.chatHistory || await getChatHistoryText(message);

            // Si el cliente envió una imagen en el flujo libre/por defecto, verificar si es un comprobante de pago antes de hacer fallback
            if ((isMedia || message.hasMedia) && mediaData && mediaData.length > 0) {
                try {
                    const { isPaymentReceipt } = require('./aiService');
                    const check = await isPaymentReceipt(mediaData[0], historyForFallback);
                    if (check && check.isReceipt) {
                        console.log(`[Auto-Intercept Receipt] Imagen identificada como comprobante de pago (${check.amount}). Redirigiendo a handleAwaitingPaymentConfirmation para @${userId}`);
                        const currentStateData = userStates.get(userId) || {};
                        userStates.set(userId, { ...currentStateData, state: 'awaiting_payment_confirmation' });
                        await handleAwaitingPaymentConfirmation(message, userId, true, mediaData[0]);
                        return;
                    } else if (check && check.ocrError) {
                        const currentStateData = userStates.get(userId) || {};
                        if (currentStateData.state === 'awaiting_payment_confirmation' || currentStateData.isRenewal || (userAccounts && userAccounts.length > 0)) {
                            console.warn(`[Auto-Intercept Receipt] OCR falló temporalmente (${check.errorDetails || '429/503'}). Derivando a confirmación manual.`);
                            userStates.set(userId, { ...currentStateData, state: 'awaiting_payment_confirmation' });
                            await handleAwaitingPaymentConfirmation(message, userId, true, mediaData[0]);
                            return;
                        }
                    }
                } catch (receiptErr) {
                    console.error("[Auto-Intercept Receipt Error]:", receiptErr.message);
                    const currentStateData = userStates.get(userId) || {};
                    if (currentStateData.state === 'awaiting_payment_confirmation' || currentStateData.isRenewal || (userAccounts && userAccounts.length > 0)) {
                        userStates.set(userId, { ...currentStateData, state: 'awaiting_payment_confirmation' });
                        await handleAwaitingPaymentConfirmation(message, userId, true, mediaData[0]);
                        return;
                    }
                }
            }

            const precomputedDefaultDesc = (detection && detection.mediaDescription) ? detection.mediaDescription : null;
            const dispatchDefault = await dispatchOpenOrSupportTurn({
                turnContext,
                decision: turnDecision,
                message,
                userId,
                userStates,
                generateEmpatheticFallback,
                safeReply,
                precomputedDesc: precomputedDefaultDesc,
                branch: turnDecision?.isUnmeasuredScenario ? 'unmeasured_open_case' : 'default_fallback',
                sendReply: false
            });
            const fallbackMsg = dispatchDefault.replyMessage || "";
            const cleanFallback = fallbackMsg ? fallbackMsg.replace(/🤖|👍|👋|\s/g, '') : "";

            if (cleanFallback.length >= 3) {
                console.log(`[Fallback Conversacional] Enviando respuesta empática de Gemini a @${userId}`);
                await safeReply(message, fallbackMsg, userId);
                if (dispatchDefault.needsEscalation) {
                    userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot', nombre: foundName });
                }
            } else {
                console.log(`[Fallback Menú] Enviando menú de bienvenida estándar a @${userId} porque la respuesta empática no tuvo texto real`);
                const currentData = userStates.get(userId) || {};
                if (foundName) {
                    userStates.set(userId, { ...currentData, state: 'main_menu', nombre: foundName });
                    await safeReply(message, `🤖 ¡Hola de nuevo${!nameIsComplete ? '' : ', *' + foundName + '*'}! Qué gusto saludarte.\n\nEscoge una opción:\n1 - Comprar cuenta nueva\n2 - Revisar mis credenciales\n3 - Pagar o renovar mis cuentas\n4 - Soporte Técnico\n5 - Hablar con un asesor (Otro)`, userId);
                } else {
                    const welcomeMsg = "🤖 ¡Hola! Soy el asistente virtual de *Sheerit*.\n\nPara poder ayudarte mejor, ¿cómo te llamas? O si lo prefieres, escoge una opción del menú:\n1 - Comprar cuenta nueva\n2 - Revisar mis credenciales\n3 - Pagar o renovar mis cuentas\n4 - Soporte Técnico\n5 - Hablar con un asesor (Otro)";
                    await safeReply(message, welcomeMsg, userId);
                    userStates.set(userId, { ...currentData, state: 'main_menu' });
                }
            }
            break;
        case 'awaiting_payment_renewal_confirmation':
            const responseOption = (message.body || "").trim();
            if (responseOption === '1') {
                const stateInfo = currentStateData;
                await message.reply("🤖 ¡Excelente! Estoy registrando tu renovación en el Excel y generando tus credenciales. Dame un momento... ⏳");
                const tempState = {
                    nombre: stateInfo.nombre,
                    items: [stateInfo.matchedAccount],
                    total: stateInfo.amount,
                    chatJid: stateInfo.chatJid || userId
                };
                const valResult = await executePaymentValidation(userId, tempState, client, userStates, null, stateInfo.matchId);
                if (!valResult.success) {
                    await message.reply("🤖 Hubo un problema al renovar automáticamente tu cuenta. Un asesor revisará tu caso en un momento. ¡Gracias por tu paciencia! 😊");
                    userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });
                }
            } else {
                const textLower = responseOption.toLowerCase();
                const platformsSupported = ['netflix', 'disney', 'max', 'hbo', 'prime', 'amazon', 'spotify', 'youtube', 'apple', 'crunchyroll', 'vix', 'paramount', 'canva', 'chatgpt', 'gpt', 'claude', 'gemini', 'microsoft'];
                const targetPlatform = platformsSupported.find(p => textLower.includes(p));

                if (targetPlatform) {
                    const platformName = targetPlatform.toUpperCase();
                    const otherActiveAccount = userAccounts && userAccounts.find(acc => {
                        const s = (acc.Streaming || "").toLowerCase();
                        return s.includes(targetPlatform);
                    });

                    if (otherActiveAccount) {
                        await message.reply(`🤖 ¡Entendido! Registrando la renovación de tu servicio de *${platformName}* con tu pago verificado de *$${currentStateData.amount}*... ⏳`);
                        const tempState = {
                            nombre: currentStateData.nombre,
                            items: [otherActiveAccount],
                            total: currentStateData.amount,
                            chatJid: currentStateData.chatJid || userId
                        };
                        await executePaymentValidation(userId, tempState, client, userStates, null, currentStateData.matchId);
                    } else {
                        const formattedAmount = (currentStateData.amount != null && !isNaN(Number(currentStateData.amount))) ? Number(currentStateData.amount).toLocaleString('es-CO') : (currentStateData.amount || '0');
                        await message.reply(`🤖 ¡Entendido! He registrado tu pago verificado de *${formattedAmount}* COP para el servicio de *${platformName}*. 🚀\n\nUn asesor validará los detalles y te entregará tus credenciales de *${platformName}* lo más pronto posible. ¡Gracias por tu compra! 😊`);
                        userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });
                        try {
                            const groupChat = await client.getChatById(GROUP_ID);
                            if (groupChat) {
                                await groupChat.sendMessage(`🚨 *PAGO VERIFICADO ($${currentStateData.amount}) PARA NUEVO SERVICIO (${platformName})* de @${getDisplayPhone()}\n` +
                                    `Monto: $${currentStateData.amount}\n` +
                                    `Banco: ${currentStateData.bank || 'Nequi'}\n` +
                                    `Plataforma solicitada: ${platformName}\n` +
                                    `Asunto: ${currentStateData.subject}`);
                            }
                        } catch (e) { }
                    }
                } else if (responseOption === '2') {
                    const reqPlatform = currentStateData.requestedPlatform || currentStateData.selectedPlatform || currentStateData.platform || '';
                    const platformStr = reqPlatform ? ` de *${reqPlatform.toUpperCase()}*` : '';
                    await message.reply(`🤖 Entendido. He pausado el registro automático para que un asesor de soporte revise tu comprobante y te entregue tu nuevo servicio${platformStr} manualmente. ¡Gracias por tu paciencia! 😊`);
                    userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });
                    try {
                        const groupChat = await client.getChatById(GROUP_ID);
                        if (groupChat) {
                            await groupChat.sendMessage(`🚨 *PAGO MANUAL REQUERIDO (NUEVO SERVICIO${reqPlatform ? ': ' + reqPlatform.toUpperCase() : ''})* de @${getDisplayPhone()}\n` +
                                `Monto: ${currentStateData.amount}\n` +
                                `Banco: ${currentStateData.bank || 'Nequi'}\n` +
                                `Asunto: ${currentStateData.subject}\n` +
                                `Plataforma solicitada: ${reqPlatform ? reqPlatform.toUpperCase() : 'No especificada'}\n` +
                                `El cliente indicó que el pago NO es para renovar su cuenta actual de ${(currentStateData.matchedAccount.Streaming || "Servicio").toUpperCase()}.`);
                        }
                    } catch (e) { }
                } else {
                    await message.reply("🤖 Por favor, responde únicamente con *1* (Sí, renovar) o *2* (No, servicio nuevo), o especifícame qué servicio deseas activar con tu pago verificado. 😊");
                }
            }
            break;
        case 'awaiting_payment_multi_renewal_confirmation':
            const multiResponseOption = (message.body || "").trim();
            if (multiResponseOption === '1') {
                const stateInfo = currentStateData;
                await message.reply("🤖 ¡Excelente! Estoy registrando la renovación de tus servicios en el Excel y preparando tus credenciales. Dame un momento... ⏳");
                const tempState = {
                    nombre: stateInfo.nombre,
                    items: stateInfo.matchedAccounts,
                    total: stateInfo.amount,
                    chatJid: stateInfo.chatJid || userId
                };
                const valResult = await executePaymentValidation(userId, tempState, client, userStates, null, stateInfo.matchId);
                if (!valResult.success) {
                    await message.reply("🤖 Hubo un problema al renovar automáticamente tus cuentas. Un asesor revisará tu caso en un momento. ¡Gracias por tu paciencia! 😊");
                    userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });
                }
            } else {
                const textLower = multiResponseOption.toLowerCase();
                const platformsSupported = ['netflix', 'disney', 'max', 'hbo', 'prime', 'amazon', 'spotify', 'youtube', 'apple', 'crunchyroll', 'vix', 'paramount', 'canva', 'chatgpt', 'gpt', 'claude', 'gemini', 'microsoft'];
                const targetPlatform = platformsSupported.find(p => textLower.includes(p));

                if (targetPlatform) {
                    const platformName = targetPlatform.toUpperCase();
                    const otherActiveAccount = userAccounts && userAccounts.find(acc => {
                        const s = (acc.Streaming || "").toLowerCase();
                        return s.includes(targetPlatform);
                    });

                    if (otherActiveAccount) {
                        await message.reply(`🤖 ¡Entendido! Registrando la renovación de tu servicio de *${platformName}* con tu pago verificado de *$${currentStateData.amount}*... ⏳`);
                        const tempState = {
                            nombre: currentStateData.nombre,
                            items: [otherActiveAccount],
                            total: currentStateData.amount,
                            chatJid: currentStateData.chatJid || userId
                        };
                        await executePaymentValidation(userId, tempState, client, userStates, null, currentStateData.matchId);
                    } else {
                        await message.reply(`🤖 ¡Entendido! He registrado tu pago verificado de *$${currentStateData.amount.toLocaleString('es-CO')}* COP para el servicio de *${platformName}*. 🚀\n\nUn asesor validará los detalles y te entregará tus credenciales de *${platformName}* lo más pronto posible. ¡Gracias por tu compra! 😊`);
                        userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });
                        try {
                            const groupChat = await client.getChatById(GROUP_ID);
                            if (groupChat) {
                                await groupChat.sendMessage(`🚨 *PAGO VERIFICADO ($${currentStateData.amount}) PARA NUEVO SERVICIO (${platformName})* de @${getDisplayPhone()}\n` +
                                    `Monto: $${currentStateData.amount}\n` +
                                    `Banco: ${currentStateData.bank || 'Nequi'}\n` +
                                    `Plataforma solicitada: ${platformName}\n` +
                                    `Asunto: ${currentStateData.subject}`);
                            }
                        } catch (e) { }
                    }
                } else if (multiResponseOption === '2') {
                    await message.reply("🤖 Entendido. He pausado el registro automático para que un asesor de soporte revise tu comprobante y te entregue tu nuevo servicio manualmente. ¡Gracias por tu paciencia! 😊");
                    userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });
                    try {
                        const groupChat = await client.getChatById(GROUP_ID);
                        if (groupChat) {
                            const platformsList = currentStateData.matchedAccounts.map(item => (item.Streaming || item.name || "Servicio").toUpperCase());
                            const uniquePlats = [...new Set(platformsList)];
                            const platformsStr = uniquePlats.join(', ');
                            await groupChat.sendMessage(`🚨 *PAGO MANUAL REQUERIDO (NUEVO SERVICIO)* de @${getDisplayPhone()}\n` +
                                `Monto: $${currentStateData.amount}\n` +
                                `Banco: ${currentStateData.bank || 'Nequi'}\n` +
                                `Asunto: ${currentStateData.subject}\n` +
                                `El cliente indicó que el pago NO es para renovar sus cuentas actuales de ${platformsStr}.`);
                        }
                    } catch (e) { }
                } else {
                    await message.reply("🤖 Por favor, responde únicamente con *1* (Sí, renovar) o *2* (No, servicio nuevo), o especifícame qué servicio deseas activar con tu pago verificado. 😊");
                }
            }
            break;
        case 'awaiting_payment_multi_renewal_selection': {
            const selChoice = parseInt((message.body || "").trim());
            const multiCandidates = currentStateData.candidateAccounts || [];
            
            if (selChoice === 1) {
                const allPlatsNames = [...new Set(multiCandidates.map(acc => (acc.Streaming || acc.Plataforma || "Servicio").toUpperCase()))].join(', ');
                await message.reply(`🤖 ¡Entendido! Estoy registrando la renovación de *TODAS* tus cuentas (*${allPlatsNames}*) y preparando tus credenciales. Dame un momento... ⏳`);
                const tempState = {
                    nombre: currentStateData.nombre,
                    items: multiCandidates,
                    total: currentStateData.amount,
                    chatJid: currentStateData.chatJid || userId
                };
                const valResult = await executePaymentValidation(userId, tempState, client, userStates, null, currentStateData.matchId);
                if (!valResult.success) {
                    await message.reply("🤖 Hubo un problema al renovar automáticamente tus cuentas. Un asesor revisará tu caso en un momento. ¡Gracias por tu paciencia! 😊");
                    userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });
                }
            } else if (!isNaN(selChoice) && selChoice >= 2 && selChoice <= multiCandidates.length + 1) {
                const chosenAccount = multiCandidates[selChoice - 2];
                const platName = (chosenAccount.Streaming || "Servicio").toUpperCase();
                await message.reply(`🤖 ¡Entendido! Estoy registrando la renovación de tu cuenta de *${platName}* y preparando tus credenciales. Dame un momento... ⏳`);
                const tempState = {
                    nombre: currentStateData.nombre,
                    items: [chosenAccount],
                    total: currentStateData.amount,
                    chatJid: currentStateData.chatJid || userId
                };
                const valResult = await executePaymentValidation(userId, tempState, client, userStates, null, currentStateData.matchId);
                if (!valResult.success) {
                    await message.reply("🤖 Hubo un problema al renovar automáticamente tu cuenta. Un asesor revisará tu caso en un momento. ¡Gracias por tu paciencia! 😊");
                    userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });
                }
            } else if (!isNaN(selChoice) && selChoice === multiCandidates.length + 2) {
                await message.reply("🤖 Entendido. He pausado el registro automático para que un asesor de soporte revise tu comprobante y te entregue tu nuevo servicio manualmente. ¡Gracias por tu paciencia! 😊");
                userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });
            } else {
                await message.reply(`🤖 Por favor, responde únicamente con el número de la opción que deseas (1 a ${multiCandidates.length + 2}).`);
            }
            break;
        }
        case 'awaiting_payment_autofill_confirmation':
            const autofillOption = (message.body || "").trim().toLowerCase();
            const isAffirmative = autofillOption === '1' || /^(si|sí|correcto|claro|dale|por favor|confirmo|ok|vale)\b/i.test(autofillOption);
            const isNegative = autofillOption === '2' || /^(no|otra|otro|ninguno)\b/i.test(autofillOption);
            if (isAffirmative) {
                const stateInfo = currentStateData;
                await message.reply("🤖 ¡Excelente! Procediendo a la asignación y entrega de tu servicio... ⏳");
                const valResult = await executePaymentValidation(
                    userId,
                    stateInfo.pendingStateData,
                    client,
                    userStates,
                    null,
                    stateInfo.matchId
                );
                if (!valResult.success) {
                    await message.reply("🤖 Hubo un inconveniente al asignar automáticamente tu cuenta. Un asesor revisará tu caso en un momento. ¡Gracias por tu paciencia! 😊");
                    userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });
                }
            } else if (isNegative) {
                await message.reply("🤖 Entendido. He pausado la asignación automática para que un asesor te colabore. Por favor, escríbeme cuál plataforma deseas activar. 😊");
                userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });
                try {
                    const groupChat = await client.getChatById(GROUP_ID);
                    if (groupChat) {
                        await groupChat.sendMessage(`🚨 *PAGO MANUAL REQUERIDO (PLATAFORMA ERRÓNEA)* de @${getDisplayPhone()}\n` +
                            `Monto: $${currentStateData.amount}\n` +
                            `Banco: ${currentStateData.bank || 'Nequi'}\n` +
                            `El cliente indicó que el pago NO era para ${currentStateData.targetPlat || 'la plataforma inferida'}.`);
                    }
                } catch (e) { }
            } else {
                await message.reply("🤖 Por favor, responde únicamente con *1* (Sí, activar) o *2* (No, otra plataforma).");
            }
            break;
        case 'awaiting_code_account_selection':
            const cleanTxt = (message.body || "").toLowerCase().trim();
            const isClosingMsg = ['gracias', 'muchas gracias', 'listo', 'ok', 'vale', 'todo bien', 'ya pude', 'perfecto', 'excelente', 'chao', 'adios'].some(k => cleanTxt.includes(k));
            if (isClosingMsg) {
                await message.reply("¡Con mucho gusto! Me alegra que todo esté funcionando bien. ¡Que disfrutes tu servicio! 😊🎬");
                userStates.delete(userId);
                return;
            }
            const candidates = currentStateData.candidates || [];
            const numMatch = cleanTxt.match(/^\s*(\d+)\s*$/);
            const selectionIdx = numMatch ? (parseInt(numMatch[1], 10) - 1) : -1;
            let selectedAccount = (selectionIdx >= 0 && selectionIdx < candidates.length) ? candidates[selectionIdx] : null;
            if (!selectedAccount && cleanTxt) {
                const textMatches = candidates.filter(acc => {
                    const plat = (acc.Streaming || "").toLowerCase().trim();
                    const mail = (acc.correo || "").toLowerCase().trim();
                    const mailUser = mail.split('@')[0];
                    const baseWord = plat.split(/[\s+(]/)[0].replace(/[^a-z0-9]/g, '');
                    return (plat && cleanTxt.includes(plat)) ||
                        (baseWord.length >= 3 && cleanTxt.includes(baseWord)) ||
                        (mail && cleanTxt.includes(mail)) ||
                        (mailUser.length > 3 && cleanTxt.includes(mailUser));
                });
                if (textMatches.length === 1) {
                    selectedAccount = textMatches[0];
                }
            }
            if (!selectedAccount) {
                await message.reply(`🤖 Por favor, responde con el número de la cuenta que deseas (1 a ${candidates.length}).`);
                return;
            }
            await processAccountVerificationCode(message, userId, selectedAccount, realPhone, client, userStates, currentStateData.codeOptions || {});
            break;
        case 'main_menu':
            await handleMainMenuSelection(message, userId, detection, message.hasMedia, (mediaData && mediaData.length > 0) ? mediaData[0] : null);
            break;
        case 'awaiting_apple_one_details':
            const text = (message.body || "").trim();
            const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
            const phoneRegex = /(?:57)?\s*3\d{2}\s*\d{7}|\d{10}/;

            const emailMatch = text.match(emailRegex);
            const phoneMatch = text.match(phoneRegex);

            if (emailMatch || phoneMatch) {
                const appleId = emailMatch ? emailMatch[0].trim() : "No especificado";
                const rawUserPhone = userId.split('@')[0].split(':')[0].replace(/\D/g, '');
                const phoneNumber = phoneMatch ? phoneMatch[0].replace(/\s+/g, '') : rawUserPhone;

                await message.reply(`🤖 ¡Perfecto! He recibido tus datos:\n📱 *Número:* ${phoneNumber}\n📧 *Apple ID:* ${appleId}\n\nYa reporté la información al área encargada. Por favor, está al tanto de tu correo electrónico o de tus mensajes de texto, ya que por ahí recibirás las instrucciones e invitación para unerte. ¡Muchas gracias! 😊`);

                let freeAccountMsg = "";
                try {
                    const { fetchRawData } = require('./apiService');
                    const allRows = await fetchRawData(3, 2000, true);
                    const freeIndex = allRows.findIndex(row => {
                        const stream = (row.Streaming || row.Plataforma || "").toString().toLowerCase();
                        if (stream.includes('apple')) {
                            const whatsapp = (row.whatsapp || "").toString().trim();
                            const nombre = (row.Nombre || row.nombre || "").toString().trim();
                            return !whatsapp && (!nombre || nombre.toLowerCase() === 'libre');
                        }
                        return false;
                    });
                    if (freeIndex !== -1) {
                        const freeRow = allRows[freeIndex];
                        freeAccountMsg = `📧 *Cuenta Libre:* ${freeRow.correo || freeRow.Correo || 'Sin correo'}\n📍 *Fila en sistema:* Fila ${freeIndex + 2}\n\n`;
                    } else {
                        freeAccountMsg = `⚠️ *Cuenta Libre:* No se encontró ninguna cuenta Apple con cupo libre en el sistema.\n\n`;
                    }
                } catch (err) {
                    console.error("Error finding free Apple account:", err);
                    freeAccountMsg = `⚠️ *Cuenta Libre:* Error al consultar base de datos (${err.message}).\n\n`;
                }

                try {
                    let appleGroup = null;
                    try {
                        appleGroup = await client.getChatById('120363401686024541@g.us');
                    } catch (chatErr) {
                        console.warn("No se pudo obtener el grupo por ID, buscando por nombre...", chatErr.message);
                        const chats = await client.getChats();
                        appleGroup = chats.find(c => c.isGroup && c.name.toLowerCase().includes('usuarios apple'));
                    }

                    const clientDisplayId = (realPhone || userId).toString().replace('@c.us', '').replace('@lid', '');
                    if (appleGroup) {
                        const groupMsg = `🚨 *NUEVO REGISTRO APPLE ONE* 🚨\n\n` +
                            `👤 *Cliente:* @${clientDisplayId}\n` +
                            `📱 *Celular:* ${phoneNumber}\n` +
                            `📧 *Apple ID:* ${appleId}\n\n` +
                            freeAccountMsg +
                            `Por favor, envíale la invitación familiar.`;
                        await appleGroup.sendMessage(groupMsg);
                    } else {
                        console.warn("No se encontró el grupo 'usuarios apple'. Notificando al grupo admin por defecto.");
                        const adminGroup = await client.getChatById(GROUP_ID);
                        if (adminGroup) {
                            await adminGroup.sendMessage(`🚨 *NUEVO REGISTRO APPLE ONE* (Grupo 'usuarios apple' no encontrado)\n\n` +
                                `👤 *Cliente:* @${clientDisplayId}\n` +
                                `📱 *Celular:* ${phoneNumber}\n` +
                                `📧 *Apple ID:* ${appleId}\n\n` +
                                freeAccountMsg);
                        }
                    }
                } catch (e) {
                    console.error("Error forwarding Apple One details to group:", e.message);
                }
                userStates.set(userId, { state: 'main_menu', nombre: foundName });
            } else {
                await message.reply("🤖 Para la activación de tu servicio de *Apple One*, por favor envíame el correo electrónico de tu Apple ID (ejemplo: miusuario@icloud.com).");
            }
            break;
        case 'awaiting_netflix_operator_post_payment':
            const ispInfo = (message.body || "").trim();
            const st = userStates.get(userId) || {};

            const paymentReceivedAt = st.paymentReceivedAt || st.timestamp || 0;
            const isSameMatchValidated = Boolean(st.lastValidatedGmailMatchId && st.gmailMatchId && st.lastValidatedGmailMatchId === st.gmailMatchId);
            const isCurrentPaymentAlreadyValidated = Boolean(
                st.lastPaymentValidated &&
                (Date.now() - st.lastPaymentValidated) < 2 * 60 * 60 * 1000 &&
                (isSameMatchValidated || (paymentReceivedAt > 0 && st.lastPaymentValidated >= paymentReceivedAt))
            );
            if (isCurrentPaymentAlreadyValidated) {
                userStates.set(userId, { state: 'main_menu', nombre: st.nombre, chatJid: userId, lastPaymentValidated: st.lastPaymentValidated, lastValidatedGmailMatchId: st.lastValidatedGmailMatchId || st.gmailMatchId || null });
                if (realPhone) {
                    userStates.set(realPhone, { state: 'main_menu', nombre: st.nombre, chatJid: userId, lastPaymentValidated: st.lastPaymentValidated, lastValidatedGmailMatchId: st.lastValidatedGmailMatchId || st.gmailMatchId || null });
                    userStates.set(`${realPhone}@c.us`, { state: 'main_menu', nombre: st.nombre, chatJid: userId, lastPaymentValidated: st.lastPaymentValidated, lastValidatedGmailMatchId: st.lastValidatedGmailMatchId || st.gmailMatchId || null });
                }
                await message.reply("🤖 Tu pago ya fue validado y tus credenciales fueron entregadas. Si tienes algún inconveniente con tu cuenta o perfiles, un asesor te ayudará en breve. 😊");
                break;
            }

            const ispSyncPhone = String(st.realPhone || realPhone || '').replace(/\D/g, '');
            const ispClassification = message.hasMedia ? { status: 'empty', cleaned: '' } : classifyNetflixIspInput(ispInfo);
            let resolvedIspInfo = ispInfo;

            if (ispClassification.status === 'foreign') {
                const foreignState = {
                    ...st,
                    state: 'waiting_human',
                    waiting_human_mode: 'bot',
                    waitingCount: 0,
                    netflixIsp: ispInfo,
                    timestamp: Date.now()
                };
                userStates.set(userId, foreignState);
                if (ispSyncPhone) {
                    userStates.set(ispSyncPhone, foreignState);
                    userStates.set(`${ispSyncPhone}@c.us`, foreignState);
                }
                try {
                    const adminGroupForeign = await client.getChatById(GROUP_ID);
                    if (adminGroupForeign) {
                        await adminGroupForeign.sendMessage(`🌍 *NETFLIX USO EN EL EXTERIOR*\n\n👤 *Cliente:* ${st.nombre || 'Cliente'} (${ispSyncPhone || userId})\n💬 *Mensaje:* "${ispInfo}"\n\nRequiere validación/activación manual por asesor.`);
                    }
                } catch (errForeign) {
                    console.error('Error notificando caso Netflix exterior:', errForeign.message);
                }
                await message.reply("🤖 ¡Gracias por avisarnos! Como indicas uso fuera de Colombia, un asesor de nuestro equipo te ayudará manualmente a confirmar y activar tu cuenta de Netflix en breve. 😊");
                break;
            }

            if (ispClassification.status !== 'valid') {
                if (st.partialNetflixLocation && ispClassification.status === 'operator_only') {
                    resolvedIspInfo = `${st.partialNetflixLocation}-${ispInfo}`;
                } else if (st.partialNetflixOperator && ispClassification.status === 'location_only') {
                    resolvedIspInfo = `${ispInfo}-${st.partialNetflixOperator}`;
                } else {
                    const ispAttempts = (Number(st.ispAttempts) || 0) + 1;
                    const partialLoc = ispClassification.status === 'location_only' ? ispInfo : (st.partialNetflixLocation || null);
                    const partialOp = ispClassification.status === 'operator_only' ? ispInfo : (st.partialNetflixOperator || null);
                    const combinedRaw = [partialLoc, partialOp].filter(Boolean).join('-') || ispInfo || 'No especificado';

                    if (ispAttempts >= 2) {
                        const escalatedIspState = {
                            ...st,
                            state: 'waiting_human',
                            waiting_human_mode: 'bot',
                            waitingCount: 0,
                            netflixIsp: combinedRaw,
                            ispAttempts,
                            timestamp: Date.now()
                        };
                        userStates.set(userId, escalatedIspState);
                        if (ispSyncPhone) {
                            userStates.set(ispSyncPhone, escalatedIspState);
                            userStates.set(`${ispSyncPhone}@c.us`, escalatedIspState);
                        }
                        try {
                            const adminGroupIsp = await client.getChatById(GROUP_ID);
                            if (adminGroupIsp) {
                                await adminGroupIsp.sendMessage(`⚠️ *NETFLIX - UBICACIÓN/OPERADOR PARA REVISIÓN MANUAL*\n\n👤 *Cliente:* ${st.nombre || 'Cliente'} (${ispSyncPhone || userId})\n📍 *Dato recibido:* "${combinedRaw}"\n\nSe escaló tras ${ispAttempts} intentos para evitar repetir el mismo mensaje.`);
                            }
                        } catch (errIsp) {
                            console.error('Error notificando escalamiento Netflix ISP:', errIsp.message);
                        }
                        await message.reply("🤖 ¡Gracias por la información! Ya la registré y se la pasé a un asesor para finalizar la activación de tu Netflix manualmente en breve. 😊");
                        break;
                    }

                    const retryIspState = {
                        ...st,
                        ispAttempts,
                        partialNetflixLocation: partialLoc,
                        partialNetflixOperator: partialOp,
                        timestamp: Date.now()
                    };
                    userStates.set(userId, retryIspState);
                    if (ispSyncPhone) {
                        userStates.set(ispSyncPhone, retryIspState);
                        userStates.set(`${ispSyncPhone}@c.us`, retryIspState);
                    }

                    if (ispClassification.status === 'location_only') {
                        await message.reply(`🤖 ¡Gracias! Ya anoté tu ubicación (*${ispInfo}*). Ahora indícame solo tu *operador de internet* (ejemplo: *movistar*, *claro*, *tigo* o *etb*). 😊`);
                    } else if (ispClassification.status === 'operator_only') {
                        await message.reply(`🤖 ¡Gracias! Ya anoté tu operador (*${ispInfo}*). Ahora indícame solo tu *localidad o municipio* donde usarás la cuenta. 😊`);
                    } else {
                        await message.reply("🤖 Para continuar con la activación de tu Netflix, por favor escríbeme en texto tu *localidad/municipio* y *operador de internet* juntos (ejemplo: *suba-movistar*). 😊");
                    }
                    break;
                }
            }

            const updatedPostOpState = {
                ...st,
                state: 'awaiting_payment_confirmation',
                netflixIsp: resolvedIspInfo,
                ispAttempts: 0,
                partialNetflixLocation: null,
                partialNetflixOperator: null,
                isRenewal: st.isRenewal === true,
                timestamp: Date.now()
            };
            userStates.set(userId, updatedPostOpState);
            const syncPhonePost = String(st.realPhone || realPhone || '').replace(/\D/g, '');
            if (syncPhonePost) {
                userStates.set(syncPhonePost, updatedPostOpState);
                userStates.set(`${syncPhonePost}@c.us`, updatedPostOpState);
            }

            // Si tenemos un matchId de Gmail precargado o auto-validación por llave/OCR, autovalidar y entregar credenciales inmediatamente!
            const retryAmount = st.checkAmount || st.total || null;
            const retryReceiptMeta = {
                reference: st.transactionReference || st.ocrReference || null,
                receiptDateISO: st.receiptDate || st.ocrReceiptDate || null,
                bank: st.ocrBank || st.paymentMethod || null,
                payerName: st.payerName || st.nombre || null
            };
            const retryToleranceMinutes = st.timestamp
                ? Math.max(60, Math.min(240, Math.ceil((Date.now() - st.timestamp) / 60000) + 30))
                : 120;
            let activeMatchId = st.gmailMatchId || null;
            if (!activeMatchId && retryAmount) {
                try {
                    const { findMatchingPayment } = require('./gmailService');
                    let lateMatch = await findMatchingPayment(retryAmount, retryToleranceMinutes, userId, retryReceiptMeta);
                    if ((!lateMatch || !lateMatch.id) && (st.ocrDestinationKey || retryReceiptMeta.reference)) {
                        console.log(`[PAYMENT AUTO-RETRY NETFLIX] ⏳ Primer intento sin match para ${userId}. Esperando 8s antes de escalar...`);
                        await new Promise(resolve => setTimeout(resolve, 8000));
                        lateMatch = await findMatchingPayment(retryAmount, retryToleranceMinutes, userId, retryReceiptMeta);
                    }
                    if (lateMatch && lateMatch.id) activeMatchId = lateMatch.id;
                } catch (e) { }
            }

            if (activeMatchId) {
                await message.reply("🤖 ¡Excelente! He validado tu comprobante y registrado tu información de operador. Estoy generando tus credenciales, dame un momento... ⏳");
                const methodLabel = activeMatchId
                    ? `Gmail Match (${st.paymentMethod || 'Bre-B'})`
                    : `Auto-OCR Llave (${st.paymentMethod || 'Transferencia'})`;
                const validationResult = await executePaymentValidation(
                    userId,
                    { ...st, isRenewal: st.isRenewal === true, netflixIsp: ispInfo, total: retryAmount, paymentMethod: methodLabel },
                    client,
                    userStates,
                    null,
                    activeMatchId
                );

                if (validationResult.success) {
                    try {
                        const groupChat = await client.getChatById(GROUP_ID);
                        if (false && groupChat) {
                            await groupChat.sendMessage(`✅ *PAGO AUTO-VALIDADO CON OPERADOR* (@${userId.replace('@c.us', '')})\n` +
                                `Monto: ${retryAmount}\n` +
                                `Banco: ${st.paymentMethod || 'Bre-B'}\n` +
                                `Operador: ${ispInfo}\n` +
                                `ID Gmail: ${activeMatchId}\n\n` +
                                `El bot ya entregó el servicio automáticamente.`);
                        }
                    } catch (e) { }
                    return;
                }
            } else if (retryAmount) {
                const retryDelays = [15000, 35000, 60000];
                retryDelays.forEach(delayMs => {
                    setTimeout(async () => {
                        try {
                            const currSt = userStates.get(userId);
                            if (!currSt || currSt.state !== 'awaiting_payment_confirmation') return;

                            const { findMatchingPayment } = require('./gmailService');
                            const match = await findMatchingPayment(retryAmount, retryToleranceMinutes, userId, retryReceiptMeta);
                            if (match && match.id) {
                                console.log(`[PAYMENT AUTO-RETRY NETFLIX] 🎉 ¡Pago encontrado en Gmail tras ${delayMs / 1000}s para ${userId}!`);
                                const valRes = await executePaymentValidation(
                                    userId,
                                    {
                                        ...currSt,
                                        isRenewal: currSt.isRenewal === true,
                                        netflixIsp: ispInfo,
                                        total: retryAmount,
                                        paymentMethod: `Gmail Match (${currSt.paymentMethod || 'Bre-B'})`
                                    },
                                    client,
                                    userStates,
                                    null,
                                    match.id
                                );
                                if (valRes && valRes.success) {
                                    await safeSend(null, `🤖 ¡Excelente noticia! 🎉 Tu pago de *${Number(retryAmount).toLocaleString('es-CO')}* COP acaba de ser verificado con éxito por el banco. Procedo a activar tu cuenta. ¡Muchas gracias por tu compra! 😊`, originalChatJid || userId, client);
                                    try {
                                        const groupChat = await client.getChatById(GROUP_ID);
                                        if (groupChat) {
                                            const displayTarget = syncPhonePost || userId.replace('@c.us', '').replace('@lid', '');
                                            await groupChat.sendMessage(`✅ *PAGO NETFLIX AUTO-VALIDADO TRAS REINTENTO* (@${displayTarget})\nMonto: ${retryAmount}\nBanco: ${currSt.paymentMethod || 'Bre-B'}\nOperador: ${ispInfo}\nGmail ID: ${match.id}\nServicio entregado automáticamente.`);
                                        }
                                    } catch (e) { }
                                }
                            }
                        } catch (rErr) {
                            console.error(`[PAYMENT AUTO-RETRY NETFLIX Error ${delayMs / 1000}s]:`, rErr.message);
                        }
                    }, delayMs);
                });
            }

            try {
                const groupChat = await client.getChatById(GROUP_ID);
                const matchData = await getNetflixMatchReport(ispInfo); // ahora retorna { rawReport, hasStock }

                if (!matchData.hasStock) {
                    await message.reply("🤖 En este momento no hay stock inmediato en tu misma red sugerido en el sistema, por lo que un asesor humano se encargará personalmente de crear la cuenta nueva para ti desde cero y validará tu comprobante. ¡Gracias por tu paciencia! 😊");
                } else {
                    await message.reply("🤖 ¡Gracias por la información! Un asesor validará tu pago en un momento y te entregará tu cuenta. ¡Gracias por tu paciencia! 😊");
                }

                if (groupChat) {
                    const checkBank = st.paymentMethod || 'No identificado';
                    const checkAmount = st.checkAmount || 'No legible';
                    let adminMsg = `🚨 *COMPROBANTE DETECTADO* (@${userId.replace('@c.us', '')})\n` +
                        `Banco: ${checkBank}\n` +
                        `Monto: ${checkAmount}\n\n` +
                        `Valida el pago y confirma usando:\n*confirmar ${userId.replace('@c.us', '')}*`;

                    adminMsg += `\n${matchData.rawReport}`;
                    await groupChat.sendMessage(adminMsg);
                }
            } catch (adminErr) {
                await message.reply("🤖 ¡Gracias por la información! Un asesor validará tu pago en un momento y te entregará tu cuenta. ¡Gracias por tu paciencia! 😊");
                console.error("Error notificando al grupo sobre operador de Netflix:", adminErr.message);
            }
            break;
        case 'awaiting_payment_method':
            await handleAwaitingPaymentMethod(message, userId, message.hasMedia, (mediaData && mediaData.length > 0) ? mediaData[0] : null, inputToUse);
            break;
        case 'awaiting_cobros_confirmation':
            await handleAwaitingCobrosConfirmation(message, originalChatJid || userId, userStates, pendingConfirmations, client);
            break;
        case 'awaiting_payment_schedule':
            try {
                const scheduleText = (inputToUse || message.body || '').trim();
                const stData = userStates.get(userId) || {};
                if (stData.scheduleRowNumber && scheduleText) {
                    const { updateExcelData } = require('./apiService');
                    const obsNote = `paga el ${stData.scheduleDateStr || ''} a las ${scheduleText} (bot)`.trim();
                    await updateExcelData(stData.scheduleRowNumber, { "observaciones": obsNote });
                }
                userStates.delete(userId);
                await message.reply(`🤖 ¡Perfecto! Queda agendado tu pago${scheduleText ? ` para las *${scheduleText}*` : ''}. Cuando realices la transferencia nos envías el comprobante por aquí. ¡Gracias! 😊`);
            } catch (schedErr) {
                console.error('[Promesa de Pago] Error guardando hora agendada:', schedErr.message);
                userStates.delete(userId);
                await message.reply("🤖 ¡Listo! Quedamos muy pendientes de tu pago. Cuando lo realices nos envías el comprobante por aquí. 😊");
            }
            break;
        case 'awaiting_payment_confirmation':
            await handleAwaitingPaymentConfirmation(message, userId, message.hasMedia, (mediaData && mediaData.length > 0) ? mediaData[0] : null);
            break;
        case 'awaiting_advisor_reason':
            try {
                const reason = inputToUse.trim();
                console.log(`[Advisor Flow] El usuario dio la razón de soporte: "${reason}"`);

                const { analyzeAdvisorReason } = require('./aiService');
                const analysis = await analyzeAdvisorReason(reason, hist);

                console.log(`[Advisor Flow AI Analysis] Can resolve? ${analysis.canResolve}. Action: ${analysis.action}. Explanation: ${analysis.explanation}`);

                if (analysis.canResolve && analysis.action) {
                    if (analysis.action === 'duda') {
                        userStates.set(userId, { state: 'main_menu', nombre: foundName });
                        const { generateEmpatheticFallback } = require('./aiService');
                        const fallback = await generateEmpatheticFallback(reason, false, hist, null, userAccounts, userId, userStates);
                        if (fallback && fallback.replyMessage) {
                            await message.reply(fallback.replyMessage);
                            return;
                        }
                    } else if (analysis.action === 'comprar') {
                        userStates.set(userId, { state: 'awaiting_purchase_platforms', nombre: foundName });
                        const { handleSubscriptionInterest } = require('./salesService');
                        await handleSubscriptionInterest(message, userId, userStates, client, GROUP_ID);
                        return;
                    } else if (analysis.action === 'pagar' || analysis.action === 'renovar') {
                        userStates.set(userId, { state: 'main_menu', nombre: foundName });
                        await message.reply(`🤖 Veo que deseas realizar un pago o renovar tus cuentas. ¡Puedo ayudarte con eso ahora mismo!`);
                        const { processCheckPrices } = require('./billingService');
                        await processCheckPrices(message, userId, userStates, reason, analysis.detectedPlatform, 1);
                        return;
                    } else if (analysis.action === 'credenciales') {
                        userStates.set(userId, { state: 'main_menu', nombre: foundName });
                        await message.reply(`🤖 Veo que necesitas revisar tus credenciales o claves de acceso.`);
                        const { processCheckCredentials } = require('./billingService');
                        await processCheckCredentials(userId, client, reason, "");
                        return;
                    } else if (analysis.action === 'soporte') {
                        try {
                            const chat = await client.getChatById(GROUP_ID);
                            if (chat) {
                                const { getClientDisplayInfo } = require('./billingService');
                                const clientInfo = await getClientDisplayInfo(userId, client, message, stateData);
                                const platInfo = analysis.detectedPlatform ? ` (${analysis.detectedPlatform})` : '';
                                await chat.sendMessage(`🚨 *Soporte Técnico Requerido* (${clientInfo.userTag})${platInfo}\n\nMotivo del cliente: "${inputToUse}"`);
                            }
                        } catch (error) {
                            console.error('Error enviando mensaje de soporte al grupo:', error);
                        }
                        const platText = analysis.detectedPlatform ? ` sobre tu servicio de *${analysis.detectedPlatform}*` : '';
                        await message.reply(`🤖 Entendido. He transferido tu caso de soporte técnico${platText} a un asesor humano junto con el detalle que nos indicaste. Un asesor te responderá por este chat lo antes posible. He silenciado mis respuestas automáticas para no interrumpir.`);
                        userStates.set(userId, {
                            ...(stateData || {}),
                            state: 'waiting_human',
                            waitingCount: 0,
                            waiting_human_mode: 'bot',
                            nombre: foundName || (stateData && stateData.nombre),
                            realPhone: realPhone || (stateData && stateData.realPhone),
                            chatJid: message.from,
                            advisorReason: inputToUse.trim(),
                            waitingTimestamp: Date.now(),
                            clientWaitingSince: Date.now()
                        });
                        return;
                    }
                }
            } catch (err) {
                console.error("Error in awaiting_advisor_reason flow:", err.message);
            }

            // Fallback: comunicar con humano
            try {
                const chat = await client.getChatById(GROUP_ID);
                if (chat) {
                    const { getClientDisplayInfo } = require('./billingService');
                    const clientInfo = await getClientDisplayInfo(userId, client, message, stateData);
                    await chat.sendMessage(`🚨 *Atención Asesor Requerida* (${clientInfo.userTag})\n\nMotivo del cliente: "${inputToUse}"`);
                }
            } catch (error) {
                console.error('Error enviando mensaje al grupo:', error);
            }
            await message.reply("🤖 Entendido. He notificado a un asesor humano sobre tu solicitud. Un asesor te responderá por este chat lo más pronto posible. He silenciado mis respuestas automáticas de charla general para no interrumpir.");
            userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot', advisorReason: inputToUse.trim() });
            break;
        case 'waiting_human':
            console.log(`[DEBUG] Usuario ${userId} en modo waiting_human.`);
            const currentSt = userStates.get(userId) || {};
            const count = currentSt.waitingCount || 0;

            // Prioridad a comprobantes de pago multimedia o mensajes de pago adjuntos
            if (message.hasMedia || (currentSt && (currentSt.hasPaymentReceipt || currentSt.awaitingPayment))) {
                const { handleIncomingPaymentReceipt } = require('./billingService');
                if (typeof handleIncomingPaymentReceipt === 'function') {
                    console.log(`[Waiting Human Priority] Detectado pago multimedia o comprobante para @${userId}. Derivando a OCR.`);
                    await handleIncomingPaymentReceipt(message, userId, userStates, client, GROUP_ID);
                    break;
                }
            }

            // Filtro para detectar mensajes casuales, citas/versículos, agradecimientos o cierres
            const msgText = (message.body || "").toLowerCase().trim();
            const isCasualOrClosing = [
                'gracias', 'muchas gracias', 'dios te bendiga', 'dios los bendiga',
                'ok', 'vale', 'listo', 'perfecto', 'excelente', 'proverbios',
                'salmos', 'juan', 'mateo', 'lucas', 'amén', 'amen', 'bendiciones',
                'chao', 'hasta luego', 'buen dia', 'buen día', 'buenas noches'
            ].some(kw => msgText.includes(kw)) || msgText.startsWith('proverbios') || msgText.startsWith('salmos');

            const isTechnicalError = msgText.includes('error') || msgText.includes('fallo') || msgText.includes('falla') || msgText.includes('no me deja') || msgText.includes('no puedo') || msgText.includes('clave') || msgText.includes('contraseña') || msgText.includes('bloqueo') || msgText.includes('hogar') || msgText.includes('pantalla') || msgText.includes('no sirve') || message.hasMedia;

            if (isCasualOrClosing && !isTechnicalError) {
                userStates.delete(userId);
                console.log(`[Waiting Human Cleanup] Limpiado estado waiting_human para @${userId} por mensaje casual/cierre ("${msgText}").`);
                if (msgText.includes('dios') || msgText.includes('bendig') || msgText.includes('proverbios') || msgText.includes('salmos') || msgText.includes('amen')) {
                    await message.reply("¡Amén y muchas gracias! Que tengas un día muy bendecido. 🙏😊");
                } else if (msgText.includes('gracias') || msgText.includes('excelente') || msgText.includes('perfecto')) {
                    await message.reply("¡Con mucho gusto! Me alegra poder ayudarte. ¡Que disfrutes tu servicio! 😊🎬");
                }
                break;
            }

            // Update user state first preserving original waitingTimestamp if present so FIFO order is respected
            userStates.set(userId, { ...currentSt, waitingCount: count + 1, waitingTimestamp: currentSt.waitingTimestamp || Date.now() });

            const { getQueuePosition } = require('./supportScheduleService');
            const pos = getQueuePosition(userId, userStates) || 1;

            if (count > 0) {
                await message.reply(`🤖 ¡Claro que sí te vamos a solucionar! Tu mensaje ha sido recibido y sigues en nuestra cola de soporte.\n\nEn este momento aún no ha llegado tu turno, pero si estamos dentro del horario laboral, ¡estamos trabajando durísimo para llegar a atenderte lo más pronto posible! 💪✨\n\n⚠️ *Aviso automático:* Cada vez que envías un mensaje nuevo, el sistema te mueve al último lugar de la fila para dar prioridad a los chats que llevan más tiempo esperando (¡entre más mensajes envíes, más se retrasará tu atención y más difícil será llegar a tu turno!).\n\n📍 *Tu posición actual en la fila es la número ${pos}.*`);
            }
            break;
        case 'awaiting_purchase_platforms':
            await handleAwaitingPurchasePlatforms(message, userId, userStates, client, GROUP_ID, detection);
            break;
        case 'selecting_plans':
            await handleSelectingPlans(message, userId, userStates);
            break;
        case 'adding_platform':
            await handleAddingPlatform(message, userId, userStates);
            break;
        case 'awaiting_name_for_contact':
            const name = (message.body || "").trim();
            try {
                const { addNewContact } = require('./googleContactsService');
                await addNewContact(name, userId.replace('@c.us', '')).catch(() => null);
            } catch (e) { }
            
            const prev = userStates.get(userId) || {};
            const clientName = name;

            if (prev.detectedPlatform) {
                userStates.set(userId, { ...prev, state: 'awaiting_purchase_platforms', nombre: clientName });
                await message.reply(`🤖 ¡Un placer conocerte, *${clientName}*! Ya quedaste registrado en nuestra base de datos.`);
                await handleSubscriptionInterest(message, userId, userStates, client, GROUP_ID);
                break;
            }

            userStates.set(userId, { state: 'main_menu', nombre: clientName });
            await message.reply("🤖 ¡Un placer conocerte, *" + clientName + "*! Ya quedaste registrado en nuestra base de datos. Ahora sí, ¿en qué te puedo ayudar hoy?\n\n1 - Comprar cuenta nueva\n2 - Revisar mis credenciales\n3 - Pagar o renovar mis cuentas\n4 - Soporte Técnico\n5 - Hablar con un asesor (Otro)");
            break;
        case 'awaiting_churn_reason':
            const reason = (message.body || "").trim();
            const lowerReason = reason.toLowerCase();
            const cState = userStates.get(userId) || {};

            // Si la respuesta en realidad es una intención de compra o cambio a otra plataforma (ej: "Quiero Amazon prime video")
            const isPurchaseAttempt = ['comprar', 'pagar', 'renovar', 'soporte'].includes(detection.intent) ||
                detection.detectedPlatform ||
                lowerReason.includes('quiero') ||
                lowerReason.includes('tienen') ||
                lowerReason.includes('tiene') ||
                lowerReason.includes('precio') ||
                lowerReason.includes('venden') ||
                lowerReason.includes('cambiar') ||
                lowerReason.includes('amazon') ||
                lowerReason.includes('disney') ||
                lowerReason.includes('spotify') ||
                lowerReason.includes('youtube') ||
                lowerReason.includes('hbo') ||
                lowerReason.includes('max') ||
                lowerReason.includes('apple') ||
                lowerReason.includes('paramount') ||
                lowerReason.includes('crunchyroll');

            if (isPurchaseAttempt) {
                console.log(`[Churn Guard] Cliente en awaiting_churn_reason expresó intención de compra/cambio: "${reason}". Redirigiendo a compra.`);
                userStates.delete(userId);
                const targetPlatform = detection.detectedPlatform || (lowerReason.includes('amazon') || lowerReason.includes('prime') ? 'Amazon' : null);
                if (targetPlatform) {
                    const { processCheckPrices } = require('./billingService');
                    await processCheckPrices(message, userId, userStates, reason, targetPlatform, 1);
                } else {
                    const { handleSubscriptionInterest } = require('./salesService');
                    await handleSubscriptionInterest(message, userId, userStates, client, GROUP_ID);
                }
                break;
            }

            // Si la razón de cancelación es almacenamiento/espacio en Outlook/Microsoft/correo
            const isStorageIssue = lowerReason.includes('almacenamiento') ||
                lowerReason.includes('espacio') ||
                lowerReason.includes('15gb') ||
                lowerReason.includes('15 gb') ||
                lowerReason.includes('correo lleno') ||
                lowerReason.includes('capacidad') ||
                lowerReason.includes('disco') ||
                lowerReason.includes('memoria') ||
                lowerReason.includes('onedrive');

            if (isStorageIssue) {
                let storageMsg = `🤖 ¡Espera! Las cuentas de *Microsoft 365 / Outlook* que ofrecemos incluyen *1 TB (1.000 GB)* de almacenamiento. 💾\n\n` +
                    `¿Te aparece el aviso de límite de *15 GB* en tu correo? Por favor envíame un *pantallazo* (captura de pantalla) del aviso o error que ves para guiarte y ayudarte a solucionar el problema de inmediato. 😊`;
                await message.reply(storageMsg);
                userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });
                try {
                    const groupChat = await client.getChatById(GROUP_ID);
                    if (groupChat) {
                        await groupChat.sendMessage(`🚨 *SOPORTE ALMACENAMIENTO OUTLOOK/M365* de @${getDisplayPhone()}\n` +
                            `El cliente solicitó cancelar por almacenamiento: "${reason}".\n` +
                            `Se le ofreció soporte y pidió pantallazo del aviso de 15GB/espacio.`);
                    }
                } catch (e) { }
                break;
            }

            const churnRows = Array.isArray(cState.churnPlatforms) && cState.churnPlatforms.length > 0
                ? cState.churnPlatforms
                : (cState.rowNumber ? [cState.rowNumber] : []);
            if (churnRows.length > 0) {
                const { updateExcelData } = require('./apiService');
                const dateStr = new Date().toLocaleDateString('es-CO');
                const finalReason = `cortar ${reason} (bot ${dateStr})`;
                for (const rowNum of churnRows) {
                    try {
                        await updateExcelData(rowNum, { "observaciones": finalReason });
                        console.log(`[Churn] Razón guardada en fila ${rowNum}: ${finalReason}`);
                    } catch (e) {
                        console.error(`[Churn] Error guardando razón en Excel (fila ${rowNum}):`, e.message);
                    }
                }
            }
            await message.reply("🤖 ¡Muchas gracias por tu comentario! Lo tendré muy en cuenta. ¡Aquí tienes tu casa para cuando decidas volver! 👋");
            userStates.set(userId, {
                state: 'waiting_human',
                waiting_human_mode: 'advisor',
                nombre: cState.nombre || '',
                advisorReason: `No renovación voluntaria: ${reason}`,
                lastMessage: reason,
                lastMessageTime: Date.now(),
                clientWaitingSince: Date.now()
            });
            break;
        default:
            const historyText = await getChatHistoryText(message);
            await processFallbackWithEscalation(message, userId, isMedia, mediaData.length > 0 ? mediaData : null, historyText);
            break;
    }
}

/**
 * Envía una respuesta al cliente solo si no han llegado mensajes nuevos para el mismo usuario
 * durante el tiempo de procesamiento, evitando "pisar" al usuario con respuestas stale.
 */
async function safeReply(message, content, userId) {
    if (!content || typeof content !== 'string') {
        console.log(`[Safe Reply] 🛑 Omitiendo contenido no válido.`);
        return null;
    }
    const stripped = content.replace(/🤖|👍|👋|\s/g, '');
    if (stripped.length === 0) {
        console.log(`[Safe Reply] 🛑 Omitiendo respuesta vacía o emoji suelto: "${content}"`);
        return null;
    }
    if (userId && !String(userId).includes('@g.us') && typeof messageQueues !== 'undefined' && messageQueues.has(userId)) {
        const pendingQueue = messageQueues.get(userId);
        if (pendingQueue && Array.isArray(pendingQueue.messages) && pendingQueue.messages.length > 0) {
            console.log(`[Safe Reply] 🛑 Omitiendo respuesta tardía para @${String(userId).replace('@c.us', '')}: hay ${pendingQueue.messages.length} mensaje(s) nuevo(s) en cola.`);
            return null;
        }
    }
    const { safeSend } = require('./billingService');
    return await safeSend(message, content, userId);
}

// Cola global secuencial para procesar mensajes con delays anti-spam entre usuarios
const globalMessageQueue = [];
let isProcessingGlobalQueue = false;

async function addToGlobalProcessingQueue(userId, batch) {
    // Descartar lotes vacíos de sincronización/sistema antes de encolarlos para no trabar la cola con delays al cambiar de número
    const msgsArr = Array.isArray(batch) ? batch : (batch ? [batch] : []);
    const getMsgText = (m) => String((m && (m.body || (m._data && (m._data.body || m._data.caption)) || m.caption)) || '').trim();
    const actionableTypes = ['chat', 'image', 'video', 'ptt', 'audio', 'document', 'sticker', 'location', 'vcard'];
    for (const m of msgsArr) {
        if (m && !m.body && getMsgText(m)) m.body = getMsgText(m);
    }
    const hasActionableMsg = msgsArr.some(m => m && (getMsgText(m) !== '' || m.hasMedia || actionableTypes.includes(m.type)));
    if (!hasActionableMsg) {
        console.warn(`[Global Queue] ⚠️ Lote descartado sin contenido accionable para @${String(userId).replace('@c.us', '')} (tipos: ${msgsArr.map(m => m && m.type).join(',') || 'n/a'}).`);
        return;
    }
    globalMessageQueue.push({ userId, batch });
    triggerGlobalQueueProcessing();
}

let globalQueueLastTick = 0;
async function triggerGlobalQueueProcessing() {
    // Watchdog: si la bandera quedó trabada más de 3 minutos sin avanzar, liberarla para no dejar clientes sin respuesta
    if (isProcessingGlobalQueue && globalQueueLastTick && (Date.now() - globalQueueLastTick > 3 * 60 * 1000)) {
        console.warn('[Global Queue] ⚠️ Cola trabada >3 min. Liberando bandera isProcessingGlobalQueue.');
        isProcessingGlobalQueue = false;
    }
    if (isProcessingGlobalQueue) return;
    isProcessingGlobalQueue = true;
    globalQueueLastTick = Date.now();

    while (globalMessageQueue.length > 0) {
        const item = globalMessageQueue.shift();
        globalQueueLastTick = Date.now();
        try {
            console.log(`[Global Queue] Procesando lote para @${item.userId.replace('@c.us', '')}. Quedan en cola: ${globalMessageQueue.length}`);
            
            // Timeout de seguridad de 60s para que un mensaje trabado nunca bloquee al resto de clientes
            await Promise.race([
                processIncomingMessage(item.batch),
                new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout procesando lote (60s)")), 60000))
            ]);

            // Si quedan elementos en la cola, esperamos un delay humano de seguridad (2 a 5 segundos) antes del siguiente
            if (globalMessageQueue.length > 0) {
                const delay = Math.floor(Math.random() * 3000) + 2000;
                console.log(`[Global Queue] Esperando delay de seguridad de ${(delay / 1000).toFixed(1)}s antes de procesar el siguiente usuario...`);
                await new Promise(resolve => setTimeout(resolve, delay));
            }
        } catch (err) {
            console.error(`[Global Queue] Error procesando lote para @${item.userId}:`, err.message);
        }
    }

    isProcessingGlobalQueue = false;
}

/**
 * Event Listener principal
 */
client.on('message', async (message) => {
    // 0. IGNORAR ABSOLUTAMENTE TODOS LOS ESTADOS / HISTORIAS DE WHATSAPP
    if (!message || !message.from || message.from.includes('status@broadcast') || message.isStatus || message.type === 'status_v3' || message.type === 'status') {
        return;
    }

    if (!message.fromMe && !message.from.includes('@g.us')) {
        const { recordInboundFromContact } = require('./services/contactDeliveryGuardService');
        recordInboundFromContact(message.from).catch(() => {});
        try {
            const { recordInboundMessageActivity } = require('./services/observabilityService');
            recordInboundMessageActivity();
        } catch (_) {}
    }

    // Manejo de mensajes antiguos al iniciar el bot
    if (message.timestamp < BOT_START_TIME) {
        if (message.from.includes('@g.us') || message.from.includes('status@broadcast')) return;
        const shouldProcess = await new Promise(resolve => {
            startupLock = startupLock.then(async () => {
                try {
                    const chat = await message.getChat();
                    const msgs = await chat.fetchMessages({ limit: 5 });
                    let isRecentHuman = false;
                    let lastHumanTimestamp = 0;
                    const nowSec = Math.floor(Date.now() / 1000);

                    for (const m of msgs) {
                        if (m.fromMe && !m.body.includes('🤖')) {
                            // Solo considerar como conversación humana activa si ocurrió en los últimos 15 minutos
                            const ageMinutes = (nowSec - m.timestamp) / 60;
                            if (ageMinutes <= 15) {
                                isRecentHuman = true;
                                lastHumanTimestamp = m.timestamp * 1000;
                                break;
                            }
                        }
                    }

                    if (isRecentHuman) {
                        userStates.set(message.from, { state: 'waiting_human', waitingCount: 0, lastHumanInteraction: lastHumanTimestamp || Date.now(), waiting_human_mode: 'advisor' });
                        resolve(false);
                    } else {
                        resolve(true);
                    }
                } catch (e) { resolve(true); }
            });
        });
        if (!shouldProcess) return;
    }

    // Ignorar propios excepto si es un comando de bot/administración o respuesta a cobros pendiente
    if (message.fromMe) {
        const b = message.body ? message.body.replace(/[`*_~]/g, '').toLowerCase().trim() : '';
        const pendingTarget = message.to || message.from;
        const hasPendingForChat = pendingTarget && pendingConfirmations.has(pendingTarget) && (Date.now() - (pendingConfirmations.get(pendingTarget)?.timestamp || 0) < 2 * 60 * 60 * 1000);
        const isCobrosChoice = hasPendingForChat && /^(1|2|s[ií]|no|cancelar(\s+cobros?)?|anular(\s+cobros?)?|confirmar\s+cobros?(\s+(forzar|force|repetir|reintentar|todos))?)$/i.test(b);
        if (!b.startsWith('@bot') && !b.startsWith('!bot') && !b.includes('@bot') && !isCobrosChoice) {
            return;
        }
    }

    // Registrar respuestas entrantes a campaña paulatina de reactivación (Win-Back)
    if (!message.fromMe && message.from && !message.from.includes('@g.us') && message.body) {
        try {
            const { recordWinbackIncomingReply } = require('./services/winbackCampaignService');
            recordWinbackIncomingReply(message.from, message.body).catch(() => {});
        } catch (_) {}
    }

    // Guardar último mensaje en el estado del usuario para evitar llamadas lentas a Puppeteer en el dashboard
    if (!message.from.includes('@g.us') && !message.from.includes('status@broadcast')) {
        let st = userStates.get(message.from);
        if (st && typeof st === 'object') {
            st.lastMessage = message.body || "";
            st.lastMessageTime = message.timestamp * 1000;
            if (st.state === 'waiting_human') {
                st.clientWaitingSince = st.clientWaitingSince || Date.now();
            }
            userStates.set(message.from, st);
        }
    }

    // Filtros de grupo
    if (message.from.includes('@g.us')) {
        let chat = null;
        try {
            chat = await message.getChat();
            console.log(`[GROUP MSG] Grupo: "${chat ? chat.name : ''}" | ID: ${message.from} | De: ${message.author || message.from} | Mensaje: ${message.body || '[Sin texto]'}`);
        } catch (e) {
            console.log(`[GROUP MSG] ID: ${message.from} | De: ${message.author || message.from} | Mensaje: ${message.body || '[Sin texto]'}`);
        }

        const { isErrorDiagnosticGroup, handleAdvisorErrorReport } = require('./errorDiagnosticService');
        const isErrGroup = isErrorDiagnosticGroup(message.from, chat ? chat.name : '');

        // Si es el grupo de errores ("errors bot", etc.)
        if (isErrGroup) {
            if (!ADMIN_GROUP_IDS.includes(message.from)) {
                ADMIN_GROUP_IDS.push(message.from);
            }

            const b = (message.caption || (message._data && message._data.caption) || message.body || '').toLowerCase().replace(/^[*_~`\s]+|[*_~`\s]+$/g, '').trim();
            const isBotCommand = b.startsWith('@bot') || b.startsWith('!bot') || b.includes('@bot') || b === '@restart' || b === '!restart' || b === '@reiniciar' || b.startsWith('@bot restart') || b.startsWith('@bot reiniciar');

            if (isBotCommand) {
                await processIncomingMessage([message]);
                return;
            }

            // Diagnosticar reporte con imagen, texto descriptivo o comandos de resolución (@commit, @cambio, @aceptar)
            if (message.hasMedia || b.length > 5 || b.startsWith('@commit') || b.startsWith('@cambio') || b.startsWith('@aceptar')) {
                await handleAdvisorErrorReport(message, client, userStates);
                return;
            }
            return;
        }

        // Los mensajes de grupo se procesan si contienen comando @bot, @escalar-madre o confirmaciones
        const escalateMatch = (message.body || '').trim().match(/^@escalar-madre\s+#?(\d+)/i);
        if (escalateMatch && (message.from === GROUP_ID || ADMIN_GROUP_IDS.includes(message.from))) {
            const { handleEscalateCoreCommand } = require('./services/saasBotManager');
            await handleEscalateCoreCommand(escalateMatch[1], client, (txt) => message.reply(txt));
            return;
        }
        const b = message.body ? message.body.toLowerCase().trim() : '';
        const isBotCommand = b.startsWith('@bot') || b.startsWith('!bot') || b.includes('@bot') || b === '@restart' || b === '!restart' || b === '@reiniciar' || b.startsWith('@bot restart') || b.startsWith('@bot reiniciar');
        let groupState = userStates.get(message.from);
        if (groupState && typeof groupState === 'object') groupState = groupState.state;

        const hasActiveGroupCobros = pendingConfirmations.has(message.from) &&
            (Date.now() - (pendingConfirmations.get(message.from)?.timestamp || 0) < 2 * 60 * 60 * 1000);
        if (groupState === 'awaiting_cobros_confirmation' && !hasActiveGroupCobros) {
            userStates.delete(message.from);
            groupState = null;
        }
        const isDirectGroupCobrosReply = groupState === 'awaiting_cobros_confirmation' &&
            hasActiveGroupCobros &&
            /^(1|2|s[ií]|no|cancelar(\s+cobros?)?|anular(\s+cobros?)?|confirmar\s+cobros?(\s+(forzar|force|repetir|reintentar|todos))?)$/i.test(b);

        if (isBotCommand || isDirectGroupCobrosReply || b.includes('liberar masivo') || b.startsWith('!liberar') || b.startsWith('liberar ') || b.startsWith('confirmar_cobros ')) {
            await processIncomingMessage([message]);
        }
        return;
    }

    if (message.from.includes('status@broadcast')) return;
    if (getGlobalBotSleepState() && message.from !== OPERATOR_NUMBER && message.from !== GROUP_ID) return;

    // Verificar si el remitente es un proveedor registrado (no responder con bot de ventas)
    try {
        const isProv = await isProviderSender(message.from);
        if (isProv) {
            console.log(`[PROVIDER MSG IGNORED] Mensaje recibido de proveedor @${message.from.replace('@c.us', '')}. El bot no responderá automáticamente.`);
            userStates.set(message.from, { state: 'waiting_human', waiting_human_mode: 'advisor', is_provider: true });
            return;
        }
    } catch (e) { }

    // --- MECANISMO DE BATCHING PARA MENSAJES INDIVIDUALES ---
    const userId = message.from;
    const rawMsgType = String(message.type || '').toLowerCase();
    const rawMsgText = String(message.body || (message._data && (message._data.body || message._data.caption)) || message.caption || '').trim();
    const nonActionableTypes = new Set(['ciphertext', 'e2e_notification', 'notification', 'notification_template', 'protocol', 'disappearing_mode', 'revoked', 'call_log', 'reaction', 'gp2', 'broadcast_notification', 'group_notification']);
    if (nonActionableTypes.has(rawMsgType) && !rawMsgText && !message.hasMedia) {
        return;
    }

    const msgIdSerialized = message.id && message.id._serialized ? String(message.id._serialized) : null;
    if (msgIdSerialized) {
        if (!global.__recentBatchMsgIds) global.__recentBatchMsgIds = new Map();
        const nowTs = Date.now();
        if (global.__recentBatchMsgIds.size > 500) {
            for (const [k, ts] of global.__recentBatchMsgIds.entries()) {
                if (nowTs - ts > 5 * 60 * 1000) global.__recentBatchMsgIds.delete(k);
            }
        }
        const prevTs = global.__recentBatchMsgIds.get(msgIdSerialized);
        if (prevTs && (nowTs - prevTs) < 5 * 60 * 1000) {
            console.log(`[Batch Processor] ♻️ Mensaje duplicado ignorado (${msgIdSerialized}) para @${userId.replace('@c.us', '')}`);
            return;
        }
        global.__recentBatchMsgIds.set(msgIdSerialized, nowTs);
    }

    if (!messageQueues.has(userId)) {
        messageQueues.set(userId, { messages: [], timer: null });
    }

    const queue = messageQueues.get(userId);
    if (queue.timer) clearTimeout(queue.timer);

    const existingIdx = msgIdSerialized ? queue.messages.findIndex(m => m.id && m.id._serialized === msgIdSerialized) : -1;
    if (existingIdx === -1) {
        queue.messages.push(message);
    } else if (queue.messages[existingIdx] && String(queue.messages[existingIdx].type || '').toLowerCase() === 'ciphertext' && (rawMsgText || message.hasMedia)) {
        queue.messages[existingIdx] = message;
    }

    const hasAnyMedia = queue.messages.some(m => m.hasMedia || m.type === 'image' || m.type === 'document');
    const dynamicBatchInterval = hasAnyMedia ? 20000 : BATCH_INTERVAL;

    queue.timer = setTimeout(async () => {
        const batch = [...queue.messages];
        messageQueues.delete(userId);
        console.log(`[Batch Processor] Encolando lote de ${batch.length} mensajes (media: ${hasAnyMedia}, wait: ${dynamicBatchInterval}ms) para @${userId.replace('@c.us', '')}`);
        try {
            await addToGlobalProcessingQueue(userId, batch);
        } catch (enqueueErr) {
            console.error(`[Batch Processor] ❌ Error encolando lote para @${userId}:`, enqueueErr.message);
        }
    }, dynamicBatchInterval);
});


// Funciones de manejo de estados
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
                await handleSubscriptionInterest(message, userId, userStates, client, GROUP_ID);
            } else {
                await startPurchaseProcess(message, userId, userStates);
            }
            return;
        case '2':
            await processCheckCredentials(userId, client, message.body, "", userStates);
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
                    await handleSubscriptionInterest(message, userId, userStates, client, GROUP_ID);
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
                    await processCheckCredentials(userId, client, message.body, "", userStates);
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

                    const { isSupportOpen, getSupportScheduleConfig, getQueuePosition } = require('./supportScheduleService');
                    const supportStatus = await isSupportOpen();

                    userStates.set(userId, { state: 'waiting_human', waitingCount: 0, waiting_human_mode: 'bot' });

                    if (!supportStatus.open) {
                        const { getOfflineReplyMessage } = require('./supportScheduleService');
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
                    const chat = await client.getChatById(GROUP_ID);
                    if (chat) {
                        const { getClientDisplayInfo } = require('./billingService');
                        const clientInfo = await getClientDisplayInfo(userId, client, message, userStates.get(userId));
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
        const { analyzeRenewalModification } = require('./aiService');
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
                const { updateExcelData } = require('./apiService');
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

            const { getPlatformKnowledge, getTodayInBogota } = require('./apiService');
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
                const expDate = require('./apiService').getJsDateFromExcel(item.deben || item.vencimiento);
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
                const { isPaymentReceipt } = require('./aiService');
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
        const { updateExcelData } = require('./apiService');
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
                const { calculateAndShowPrice } = require('./salesService');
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
        const { getPaymentConfig } = require('./paymentConfigService');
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
    if (isPaymentKeyEcho) {
        const calculatedTotal = (stateData.items && stateData.items.length > 0)
            ? stateData.items.reduce((sum, item) => sum + (Number(item.price || item.precio || 0) * Number(item.quantity || item.cantidad || 1)), 0)
            : Number(stateData.total || 0);
        const expectedTotal = calculatedTotal > 0 ? `${calculatedTotal.toLocaleString('es-CO')} COP` : '';
        await message.reply(`🤖 ¡Exacto! Esa es nuestra llave/cuenta oficial. Transfiere ${expectedTotal ? `*${expectedTotal}*` : 'el valor acordado'} a ese número y envíame aquí la captura del comprobante para entregarte tus credenciales de inmediato. ⚡😊`);
        return;
    }

    // 3. Breakout si el usuario escribe el nombre de una plataforma (ej: "Crunchyroll", "Netflix", "Disney+") o pide comprar otro servicio
    // NUNCA hacer breakout si el mensaje trae media/comprobante o está en flujo de renovación
    const isRenewalOrExclusion = stateData.isRenewal || /\b(renovar|renovaci[oó]n|no\s+voy\s+a\s+seguir|no\s+sigo|solo\s+voy\s+a)\b/i.test(body);
    if (!message.hasMedia && !isMedia && !(precomputedCheck && precomputedCheck.isReceipt) && !isRenewalOrExclusion) {
        const { getPlatforms } = require('./salesService');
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
            await handleSubscriptionInterest(message, userId, userStates, client, GROUP_ID);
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
            const { getChatHistoryText } = require('./salesService');
            const historyText = await getChatHistoryText(message);
            await processFallbackWithEscalation(message, userId, isMedia, singleMediaData, historyText);
            return;
        }

        // --- INTENTO DE VALIDACIÓN AUTOMÁTICA POR IMAGEN ---
        if (hasReceiptMedia && (singleMediaData || (precomputedCheck && precomputedCheck.isReceipt))) {
            console.log(`[AUTO-VALIDATE] Imagen recibida en awaiting_payment_confirmation para ${userId}. Intentando OCR automático...`);
            try {
                const { isPaymentReceipt } = require('./aiService');

                // Llaves de validación AUTOMÁTICA (Bre-V 0087387259, CC 1032936324 y Bancolombia Ahorros 46772753713 -> alertas en Gmail)
                const AUTO_KEYS = ['0087387259', '46772753713', '1032936324'];
                // Llaves de validación MANUAL (requieren revisión de asesor)
                const MANUAL_KEYS = ['3118587974', '24111572331'];
                const ALL_VALID_KEYS = [...AUTO_KEYS, ...MANUAL_KEYS];
                const normalizeKey = (k) => (k || '').replace(/[\s\-\.]/g, '');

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
                                const groupChat = await client.getChatById(GROUP_ID);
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

                    const rawKey = normalizeKey(check.destinationKey);
                    const rawName = (check.destinationName || '').toUpperCase();

                    // QR de negocios: el nombre del negocio aparece en vez de la llave
                    const QR_NAMES = ['SHEERIT', 'ESTEBAN AVILA'];
                    const isQrMatch = QR_NAMES.some(n => rawName.includes(n));

                    const isAutoKey = rawKey && AUTO_KEYS.some(vk => rawKey.includes(vk) || vk.includes(rawKey));
                    const isManualKey = rawKey && !isAutoKey && MANUAL_KEYS.some(vk => rawKey.includes(vk) || vk.includes(rawKey));
                    const keyFound = !!rawKey;
                    const isOurKey = isAutoKey || isManualKey;
                    // Si el comprobante (ej. DaviPlata COMPRA CON QR EN COMERCIO) no imprime llave ni destinatario pero sí monto válido, consultar Gmail Match antes de escalar a manual
                    const isKeylessGmailCandidate = !keyFound && !rawName && Number(check.amount) > 0;
                    // Auto si es llave Bre-V, QR con nombre del negocio, o comprobante sin llave/nombre con monto legible para cruce en Gmail
                    const isAutoValidate = isAutoKey || isQrMatch || isKeylessGmailCandidate;

                    console.log(`[AUTO-VALIDATE] key="${rawKey}" name="${rawName}" isAutoKey=${isAutoKey} isQrMatch=${isQrMatch} isManualKey=${isManualKey} isKeylessGmailCandidate=${isKeylessGmailCandidate}`);
                    if (!isAutoValidate && !isManualKey && (!keyFound || !check.amount || Number(check.amount) <= 0)) {
                        console.warn(`[AUTO-VALIDATE] ⚠️ Comprobante OCR incompleto para ${userId}: amount=${check.amount}, bank=${check.bank || 'N/A'}, ref=${check.transactionReference || 'N/A'}, destinationKey=${check.destinationKey || 'null'}, destinationName=${check.destinationName || 'null'}. Escalando a flujo manual.`);
                    }

                    if (keyFound && !isOurKey && !isQrMatch) {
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
                            const groupChat = await client.getChatById(GROUP_ID);
                            if (groupChat) {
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

                                let mediaToForward = null;
                                if (singleMediaData && singleMediaData.data) {
                                    const { MessageMedia } = require('whatsapp-web.js');
                                    const mime = singleMediaData.mimeType || singleMediaData.mimetype || 'image/jpeg';
                                    mediaToForward = new MessageMedia(mime, singleMediaData.data);
                                } else if (message.hasMedia) {
                                    const downloaded = await downloadMediaWithRetry(message);
                                    if (downloaded && downloaded.data) {
                                        const { MessageMedia } = require('whatsapp-web.js');
                                        mediaToForward = new MessageMedia(downloaded.mimetype || 'image/jpeg', downloaded.data);
                                    }
                                }

                                if (mediaToForward) {
                                    try {
                                        await groupChat.sendMessage(mediaToForward, { caption: manualMsg });
                                    } catch (captionErr) {
                                        await groupChat.sendMessage(manualMsg);
                                        await groupChat.sendMessage(mediaToForward);
                                    }
                                } else {
                                    await groupChat.sendMessage(manualMsg);
                                }
                            }
                        } catch (e) { }
                        if (stateData.isRenewal) {
                            await message.reply("🤖 ¡Gracias! He recibido tu comprobante y lo he enviado a nuestro equipo para validación. En breve un asesor confirmará tu pago y renovará tu suscripción. 😊");
                        } else {
                            await message.reply("🤖 ¡Gracias! He recibido tu comprobante y lo he enviado a nuestro equipo para validación. En breve un asesor confirmará tu pago y te entregará tus accesos. 😊");
                        }
                        userStates.set(userId, { ...stateData, state: 'waiting_admin_confirmation' });
                        await applyLabelToChat(userId, client, ['pago', 'revisión', 'manual']);
                        return;
                    }

                    if (isAutoValidate) {
                        if (!check.amount || Number(check.amount) <= 0) {
                            console.warn(`[AUTO-VALIDATE] ⚠️ Comprobante válido sin monto legible (amount=${check.amount}). Escalando a revisión manual para ${userId}.`);
                            try {
                                const groupChat = await client.getChatById(GROUP_ID);
                                if (groupChat) {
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
                                    let mediaToForward = null;
                                    if (singleMediaData && singleMediaData.data) {
                                        const { MessageMedia } = require('whatsapp-web.js');
                                        const mime = singleMediaData.mimeType || singleMediaData.mimetype || 'image/jpeg';
                                        mediaToForward = new MessageMedia(mime, singleMediaData.data);
                                    } else if (message.hasMedia) {
                                        const downloaded = await downloadMediaWithRetry(message);
                                        if (downloaded && downloaded.data) {
                                            const { MessageMedia } = require('whatsapp-web.js');
                                            mediaToForward = new MessageMedia(downloaded.mimetype || 'image/jpeg', downloaded.data);
                                        }
                                    }
                                    if (mediaToForward) {
                                        try {
                                            await groupChat.sendMessage(mediaToForward, { caption: manualMsg });
                                        } catch (captionErr) {
                                            await groupChat.sendMessage(manualMsg);
                                            await groupChat.sendMessage(mediaToForward);
                                        }
                                    } else {
                                        await groupChat.sendMessage(manualMsg);
                                    }
                                }
                            } catch (e) { }
                            if (stateData.isRenewal) {
                                await message.reply("🤖 ¡Gracias! He recibido tu comprobante y lo he enviado a nuestro equipo para validación. En breve un asesor confirmará tu pago y renovará tu suscripción. 😊");
                            } else {
                                await message.reply("🤖 ¡Gracias! He recibido tu comprobante y lo he enviado a nuestro equipo para validación. En breve un asesor confirmará tu pago y te entregará tus accesos. 😊");
                            }
                            userStates.set(userId, { ...stateData, state: 'waiting_admin_confirmation' });
                            await applyLabelToChat(userId, client, ['pago', 'revisión', 'manual']);
                            return;
                        }

                        // ✅ Llave Bre-V correcta o QR del negocio: validar monto y proceder
                        const { adjustDurationToMatchAmount, getPlatformPriceFromExcel } = require('./billingService');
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
                                const { getAccountsByPhone } = require('./apiService');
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
                                    : await require('./salesService').getPlatforms().catch(() => []);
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
                                    const { getPlatforms } = require('./apiService');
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
                                const { getAvailableCredit } = require('./services/customerCreditsService');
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
                                const groupChat = await client.getChatById(GROUP_ID);
                                if (groupChat) {
                                    const realPhoneClean = (stateData.realPhone || userId).replace(/\D/g, '');
                                    await groupChat.sendMessage(`📸 *COMPROBANTE SIN PRECIO ESPERADO - REVISIÓN MANUAL* (@${realPhoneClean})\nMonto OCR: ${Number(check.amount).toLocaleString('es-CO')}\nBanco: ${check.bank || 'Desconocido'}\nLlave: ${check.destinationKey || 'N/A'}\n\n⚠️ No se pudo determinar el valor real del servicio. Para aprobar: *@bot confirmar ${realPhoneClean}*`);
                                }
                            } catch (e) { }
                            await message.reply("🤖 ¡Gracias! He recibido tu comprobante y lo he enviado a nuestro equipo para validación. En breve un asesor confirmará tu pago. 😊");
                            userStates.set(userId, { ...stateData, state: 'waiting_admin_confirmation' });
                            await applyLabelToChat(userId, client, ['pago', 'revisión', 'manual']);
                            return;
                        }

                        const amountMatches =
                            Math.abs(currentAmount - expectedTotal) < 500 ||
                            Math.abs(totalPaidSoFar - expectedTotal) < 500 ||
                            currentAmount >= (expectedTotal - 500) ||
                            totalPaidSoFar >= (expectedTotal - 500);

                        if (!amountMatches) {
                            if (expectedTotal > 0 && totalPaidSoFar < expectedTotal && currentAmount < expectedTotal) {
                                console.log(`[AUTO-VALIDATE] ❌ Monto acumulado ${totalPaidSoFar} es menor a esperado ${expectedTotal}. Guardando pago corto.`);
                                userStates.set(userId, {
                                    ...stateData,
                                    state: 'awaiting_payment_confirmation',
                                    paymentMethod: check.bank || 'Transferencia',
                                    checkAmount: totalPaidSoFar,
                                    lastUnmatchedReceipt: {
                                        amount: totalPaidSoFar,
                                        rawAmount: currentAmount,
                                        bank: check.bank || 'Transferencia',
                                        destinationKey: check.destinationKey || null,
                                        destinationName: check.destinationName || null,
                                        reference: (receiptCheck && receiptCheck.ref) || check.transactionReference || null,
                                        receiptDateISO: (receiptCheck && receiptCheck.receiptDateISO) || check.receiptDate || null,
                                        extractedDetails: check.extractedDetails || null,
                                        payerName: check.payerName || null,
                                        receivedAt: Date.now()
                                    }
                                });
                                const diff = expectedTotal - totalPaidSoFar;
                                await safeReply(
                                    message,
                                    `🤖 Revisé tu comprobante: detecté un pago de *$${currentAmount.toLocaleString('es-CO')}* a la llave correcta.\n\n` +
                                    `Con esto, has pagado un total de *$${totalPaidSoFar.toLocaleString('es-CO')}* COP de un total de *$${expectedTotal.toLocaleString('es-CO')}* COP. ` +
                                    `Aún hace falta un pago por el valor restante de *$${diff.toLocaleString('es-CO')}* COP. ⚠️\n\n` +
                                    `Por favor realiza la transferencia del monto restante y envía nuevamente el comprobante. 😊`,
                                    userId
                                );
                                await applyLabelToChat(userId, client, ['pago', 'revisión', 'manual']);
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
                            const { findMatchingPayment } = require('./gmailService');
                            const payerFromDetailsMatch = String(check.extractedDetails || '').match(/remitente\s+([^,\n]+)/i);
                            const payerName = (check && check.payerName) ||
                                (payerFromDetailsMatch ? payerFromDetailsMatch[1].trim() : null) ||
                                (stateData && (stateData.clientName || stateData.name)) ||
                                (message && message._data && message._data.notifyName) ||
                                null;
                            const gmailSearchOpts = {
                                reference: (receiptCheck && receiptCheck.ref) || check.transactionReference || null,
                                receiptDateISO: (receiptCheck && receiptCheck.receiptDateISO) || check.receiptDate || null,
                                bank: check.bank || null,
                                payerName
                            };
                            gmailMatch = await findMatchingPayment(currentAmount, 60, userId, gmailSearchOpts);
                            if ((!gmailMatch || !gmailMatch.id) && previousPaid > 0 && totalPaidSoFar !== currentAmount) {
                                gmailMatch = await findMatchingPayment(totalPaidSoFar, 60, userId, gmailSearchOpts);
                            }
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
                                    const { getAccountsByPhone } = require('./apiService');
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
                                },
                                client, userStates, null, gmailMatch.id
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
                    if (check.ocrError) {
                        console.warn(`[AUTO-VALIDATE] Error técnico de OCR en IA (${check.errorDetails || 'Error desconocido'}). Pasando a flujo de revisión manual de asesores.`);
                    } else {
                        const detailsLower = String(check.extractedDetails || '').toLowerCase();
                        const isPreTransfer = Boolean(check.isPreTransfer) || detailsLower.includes('previa') || detailsLower.includes('transferir plata') || detailsLower.includes('sin confirmar') || detailsLower.includes('no es comprobante final');
                        console.log(`[AUTO-VALIDATE] ❌ Imagen rechazada (no es comprobante final). isCodeScreen=${!!check.isCodeScreen}, isPreTransfer=${isPreTransfer}, details="${check.extractedDetails || ''}"`);
                        if (check.isCodeScreen) {
                            await message.reply("🤖 La imagen que enviaste corresponde a una pantalla de inicio de sesión o código de verificación, no a un comprobante de pago. Por favor envíanos la captura del comprobante de transferencia realizada para continuar. 😊");
                        } else if (isPreTransfer) {
                            await message.reply("🤖 La captura que enviaste corresponde a la pantalla previa a realizar la transferencia (aún aparece el botón *Transferir plata* sin confirmar). Por favor completa la transferencia y envíanos el comprobante final del pago realizado para validar tu suscripción. 😊");
                        } else {
                            await message.reply("🤖 La imagen que enviaste no corresponde a un comprobante de transferencia finalizada. Por favor asegúrate de completar el pago y envíanos la captura del comprobante final para poder validarlo. 😊");
                        }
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
            const chat = await client.getChatById(GROUP_ID);
            if (chat) {
                const type = message.hasMedia ? "📸 Comprobante de pago" : "✅ Confirmación de pago por texto";
                const { getClientDisplayInfo } = require('./billingService');
                const clientInfo = await getClientDisplayInfo(userId, client, message, stateData);
                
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

                let mediaToForward = null;
                if (singleMediaData && singleMediaData.data) {
                    const { MessageMedia } = require('whatsapp-web.js');
                    const mime = singleMediaData.mimeType || singleMediaData.mimetype || 'image/jpeg';
                    mediaToForward = new MessageMedia(mime, singleMediaData.data);
                } else if (message.hasMedia) {
                    const downloaded = await downloadMediaWithRetry(message);
                    if (downloaded && downloaded.data) {
                        const { MessageMedia } = require('whatsapp-web.js');
                        mediaToForward = new MessageMedia(downloaded.mimetype || 'image/jpeg', downloaded.data);
                    }
                }

                if (mediaToForward) {
                    try {
                        await chat.sendMessage(mediaToForward, { caption: fallbackMsg });
                    } catch (captionErr) {
                        await chat.sendMessage(fallbackMsg);
                        await chat.sendMessage(mediaToForward);
                    }
                } else {
                    await chat.sendMessage(fallbackMsg);
                }
            }
        } catch (error) {
            console.error('Error enviando notificación al grupo:', error);
        }
        await applyLabelToChat(userId, client, ['pago', 'revisión', 'manual']);

        // Revisar Netflix para pedir operador
        let hasNetflix = false;
        if (stateData.items && Array.isArray(stateData.items)) {
            hasNetflix = stateData.items.some(item => {
                const name = (item.Streaming || (item.platform ? item.platform.name : "") || item.name || "").toLowerCase();
                return name.includes('netflix') && !name.includes('extra');
            });
        }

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

        const { getPlatformAvailability } = require('./availabilityService');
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
        const { getChatHistoryText } = require('./salesService');
        const historyText = await getChatHistoryText(message);
        await processFallbackWithEscalation(message, userId, isMedia, singleMediaData, historyText);
    }
}




async function processCheckCredentialsLegacy(message, userId) {
    await processCheckCredentials(userId, client, message.body, "");
    userStates.delete(userId);
}



function getDurationMonths(detection, inputToUse) {
    let durationMonths = 1;
    if (detection && detection.metadata) {
        if (detection.metadata.duration_months) {
            durationMonths = parseInt(detection.metadata.duration_months) || 1;
        } else if (detection.metadata.duration) {
            const match = String(detection.metadata.duration).match(/\d+/);
            if (match) durationMonths = parseInt(match[0]) || 1;
        }
    }
    const lowerInput = (inputToUse || "").toLowerCase();
    const monthsMatch = lowerInput.match(/(\d+)\s*(mes|month)/i);
    if (monthsMatch && durationMonths === 1) {
        durationMonths = parseInt(monthsMatch[1]) || 1;
    }
    // Robust fallbacks for annual / years
    if (durationMonths === 1) {
        if (lowerInput.includes("anual") || lowerInput.includes("anualidad") || lowerInput.includes("año") || lowerInput.includes("year")) {
            durationMonths = 12;
        } else if (lowerInput.includes("semestral") || lowerInput.includes("semestre") || lowerInput.includes("6 meses")) {
            durationMonths = 6;
        } else if (lowerInput.includes("trimestral") || lowerInput.includes("trimestre") || lowerInput.includes("3 meses")) {
            durationMonths = 3;
        }
    }
    return durationMonths;
}



// --- AL FINAL DEL ARCHIVO index.js ---

// Esto evita que el bot se cierre si hay un error de código imprevisto
process.on('uncaughtException', (err) => {
    console.error('🔥 Error No Capturado (El bot sigue vivo):', err);
});

let isClientInitializing = false;

process.on('unhandledRejection', (reason, promise) => {
    const errObj = reason instanceof Error ? reason : new Error(String(reason));
    console.error('🔥 Promesa Rechazada sin manejo:', reason);
    const rawMsg = String((errObj && errObj.message) || reason || '');
    if (/Network\.getResponseBody/i.test(rawMsg)) {
        return;
    }
    if (isCriticalBrowserError(errObj)) {
        if (isClientInitializing || isShuttingDown || isAutoRestoringSession || isAntiZombieExiting) {
            console.warn('⚠️ [ANTI-ZOMBIE] Error de navegador durante arranque/cierre ignorado sin matar el proceso.');
            return;
        }
        safeAntiZombieExit('Error crítico de navegador detectado en unhandledRejection.');
    }
});

// Inicializar cliente de WhatsApp Web con reintentos inteligentes sin tumbar Express
async function startClientWithRetries(maxRetries = 5) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        isClientInitializing = true;
        try {
            console.log(`🤖 Inicializando cliente de WhatsApp Web (Intento ${attempt}/${maxRetries})...`);
            const fs = require('fs');
            const path = require('path');
            if (killOrphanChromiumForProfile() > 0) {
                await new Promise(r => setTimeout(r, 1500));
            }
            [
                path.join(__dirname, 'wwebjs_auth', 'session'),
                path.join(__dirname, '.wwebjs_auth', 'session')
            ].forEach(dir => cleanSessionLocks(dir, '[Startup Clean]'));

            await client.initialize();
            attachBrowserWatchdog();
            console.log('✅ Cliente de WhatsApp Web inicializado correctamente.');
            return;
        } catch (err) {
            console.error(`❌ Error al inicializar cliente (Intento ${attempt}/${maxRetries}):`, err.message);
            if (attempt < maxRetries) {
                console.log('⏳ Reintentando inicialización de WhatsApp en 6 segundos manteniendo el backend encendido...');
                try {
                    if (client.pupBrowser) {
                        await client.pupBrowser.close().catch(() => {});
                    }
                } catch(e) {}
                await new Promise(r => setTimeout(r, 6000));
            } else {
                console.error('🔥 Se agotaron los reintentos de inicio. Forzando reinicio para PM2...');
                process.exit(1);
            }
        } finally {
            isClientInitializing = false;
        }
    }
}

if (!IS_API_ONLY) {
    startClientWithRetries();
} else {
    console.log('⚡ [sheerit-api] Omitiendo inicio de Chromium/WhatsApp Web (delegado a worker whatbot en 127.0.0.1:3001).');
}

// Escáner Atiende Pendientes deshabilitado de bucle periódico para evitar duplicados y respuestas tardías
// Los mensajes entrantes se procesan en tiempo real por los eventos 'message' y 'message_create'
// if (typeof processPendingChats === 'function') { ... }

// Bloque de escaneo automático de pagos eliminado (redundante con validación push)
