const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SHORT_URLS_FILE = path.join(__dirname, 'short_urls.json');
const BASE_DOMAIN = process.env.BASE_URL || 'https://sheerit.co';

let urlStore = {};

function loadStore() {
    try {
        if (fs.existsSync(SHORT_URLS_FILE)) {
            const data = fs.readFileSync(SHORT_URLS_FILE, 'utf8');
            urlStore = JSON.parse(data);
        }
    } catch (e) {
        console.error('[urlShortener] Error cargando short_urls.json:', e.message);
        urlStore = {};
    }
}

function saveStore() {
    try {
        fs.writeFileSync(SHORT_URLS_FILE, JSON.stringify(urlStore, null, 2), 'utf8');
    } catch (e) {
        console.error('[urlShortener] Error guardando short_urls.json:', e.message);
    }
}

loadStore();

function generateSlug(length = 6) {
    const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let slug = '';
    const bytes = crypto.randomBytes(length);
    for (let i = 0; i < length; i++) {
        slug += chars[bytes[i] % chars.length];
    }
    return slug;
}

function findUrlRecordByTarget(targetUrl) {
    if (!targetUrl || typeof targetUrl !== 'string') return null;
    const trimmed = targetUrl.trim();
    if (!trimmed) return null;

    for (const item of Object.values(urlStore)) {
        if (item && item.targetUrl === trimmed) return item;
    }

    loadStore();
    for (const item of Object.values(urlStore)) {
        if (item && item.targetUrl === trimmed) return item;
    }

    return null;
}

function resolveRecord(targetUrlOrCode) {
    if (!targetUrlOrCode || typeof targetUrlOrCode !== 'string') return null;
    const trimmed = targetUrlOrCode.trim();
    if (!trimmed) return null;

    if (trimmed.includes('/l/')) {
        const slug = trimmed.split('/l/')[1]?.split(/[?#]/)[0];
        if (slug) return getUrlRecord(slug);
    }

    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        return findUrlRecordByTarget(trimmed);
    }

    return getUrlRecord(trimmed);
}

function hasHits(targetUrlOrCode) {
    const rec = resolveRecord(targetUrlOrCode);
    return Boolean(rec && Array.isArray(rec.hits) && rec.hits.length > 0);
}

function isUrlConsumed(targetUrlOrCode) {
    const rec = resolveRecord(targetUrlOrCode);
    if (!rec) return false;
    return Boolean(rec.consumedAt || (Array.isArray(rec.hits) && rec.hits.length > 0));
}

function getUrlUsageStatus(targetUrlOrCode) {
    const rec = resolveRecord(targetUrlOrCode);
    if (!rec) {
        return {
            exists: false,
            code: null,
            targetUrl: null,
            createdAt: null,
            hitsCount: 0,
            consumed: false,
            consumedAt: null,
            lastHitAt: null,
            meta: null
        };
    }

    const hits = Array.isArray(rec.hits) ? rec.hits : [];
    const lastHitAt = hits.length > 0 ? (hits[hits.length - 1]?.at || null) : null;

    return {
        exists: true,
        code: rec.code || null,
        targetUrl: rec.targetUrl || null,
        createdAt: rec.createdAt || null,
        hitsCount: hits.length,
        consumed: Boolean(rec.consumedAt || hits.length > 0),
        consumedAt: rec.consumedAt || null,
        lastHitAt,
        meta: rec.meta || null
    };
}

async function shortenUrl(originalUrl, meta = null) {
    if (!originalUrl || typeof originalUrl !== 'string') return originalUrl;
    const trimmed = originalUrl.trim();
    if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) return trimmed;
    if (trimmed.includes('/l/')) return trimmed;

    // Verificar si la URL ya existe en el almacén
    for (const [code, item] of Object.entries(urlStore)) {
        if (item && item.targetUrl === trimmed) {
            if (meta && !item.meta) {
                item.meta = meta;
                saveStore();
            }
            return `${BASE_DOMAIN}/l/${code}`;
        }
    }

    let code = generateSlug(6);
    while (urlStore[code]) {
        code = generateSlug(6);
    }

    urlStore[code] = {
        code,
        targetUrl: trimmed,
        createdAt: new Date().toISOString(),
        ...(meta ? { meta } : {}),
        hits: []
    };
    saveStore();

    return `${BASE_DOMAIN}/l/${code}`;
}

function getUrlRecord(code) {
    if (!code) return null;
    if (urlStore[code]) return urlStore[code];
    loadStore();
    return urlStore[code] || null;
}

function getTargetUrl(code) {
    const rec = getUrlRecord(code);
    return rec ? rec.targetUrl : null;
}

function recordShortUrlHit(code, hitInfo = {}) {
    const rec = getUrlRecord(code);
    if (!rec) return null;
    if (!Array.isArray(rec.hits)) rec.hits = [];
    const hitAt = new Date().toISOString();
    rec.hits.push({
        at: hitAt,
        ip: hitInfo.ip || 'unknown',
        deviceLabel: hitInfo.deviceLabel || 'Desconocido'
    });
    if (!rec.consumedAt) {
        rec.consumedAt = hitAt;
    }
    if (rec.hits.length > 10) {
        rec.hits = rec.hits.slice(-10);
    }
    saveStore();
    return rec;
}

module.exports = {
    shortenUrl,
    getTargetUrl,
    getUrlRecord,
    findUrlRecordByTarget,
    hasHits,
    isUrlConsumed,
    getUrlUsageStatus,
    recordShortUrlHit,
    generateSlug
};