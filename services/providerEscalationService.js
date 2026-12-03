const { getAccountsByPhone } = require('../apiService');

const NET_PROVIDER_PHONE = '573027892574';
const DEDUP_TTL_MS = 6 * 60 * 60 * 1000; // 6 horas

// Cache en memoria para no reenviar la misma cuenta al proveedor repetidas veces en <6h
const recentNetProviderReports = new Map();

const UNPAID_PROVIDER_REGEX = /(confirmar el plan|sin pago|error de pago|actualizar pago|m[eé]todo de pago|pago del proveedor|cuenta suspendida|reactivar la cuenta|reactivaci[oó]n|tus beneficios terminaron|renovar tu suscripci[oó]n|membres[ií]a pausada|problema con el pago|sigue viendo tus historias|reactivar)/i;

const PLATFORM_KEYWORDS = [
    { key: 'DISNEY', regex: /\bdisney\b/i },
    { key: 'NETFLIX', regex: /\bnetflix\b/i },
    { key: 'HBO', regex: /\b(hbo|max)\b/i },
    { key: 'PRIME', regex: /\b(prime|amazon)\b/i },
    { key: 'SPOTIFY', regex: /\bspotify\b/i },
    { key: 'YOUTUBE', regex: /\b(youtube|you tube)\b/i },
    { key: 'PARAMOUNT', regex: /\bparamount\b/i },
    { key: 'CRUNCHYROLL', regex: /\bcrunchy/i },
    { key: 'VIX', regex: /\bvix\b/i },
    { key: 'APPLE', regex: /\b(apple|icloud)\b/i },
    { key: 'GEMINI', regex: /\bgemini\b/i },
    { key: 'CLAUDE', regex: /\b(claude|claucode)\b/i },
    { key: 'GPT', regex: /\b(gpt|chatgpt)\b/i }
];

/**
 * Parsea fechas habituales de Excel ('YYYY-MM-DD', 'DD/MM/YYYY', 'M/D/YYYY') a Date UTC (inicio del día).
 * @param {string} rawDate
 * @returns {Date|null}
 */
function parseFlexibleDate(rawDate) {
    const str = String(rawDate || '').trim();
    if (!str) return null;

    const isoMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (isoMatch) {
        const d = new Date(Date.UTC(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3])));
        return isNaN(d.getTime()) ? null : d;
    }

    const slashMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
    if (slashMatch) {
        const first = Number(slashMatch[1]);
        const second = Number(slashMatch[2]);
        let year = Number(slashMatch[3]);
        if (year < 100) year += 2000;
        // Si el primer número > 12 es DD/MM/YYYY; de lo contrario asumimos DD/MM/YYYY salvo month/day obvio
        let day = first;
        let month = second;
        if (second > 12 && first <= 12) {
            month = first;
            day = second;
        }
        const d = new Date(Date.UTC(year, month - 1, day));
        return isNaN(d.getTime()) ? null : d;
    }

    const parsed = new Date(str);
    return isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Verifica si la cuenta del cliente está vigente (tolerancia de 1 día o confirmación explícita en el texto).
 * @param {object} acc
 * @param {string} replyText
 * @returns {boolean}
 */
function isClientAccountActive(acc, replyText = '') {
    if (/\b(vigente|garant[ií]a)\b/i.test(replyText || '')) {
        return true;
    }
    const rawDeben = (acc && (acc.deben || acc.Columna4 || '')) || '';
    if (!String(rawDeben).trim()) {
        // Si no tiene fecha deben, validar que tampoco tenga vencimiento antiguo
        const rawVenc = (acc && acc.vencimiento) || '';
        if (!String(rawVenc).trim()) return true;
        const vencDate = parseFlexibleDate(rawVenc);
        if (!vencDate) return true;
        return vencDate.getTime() >= (Date.now() - 36 * 60 * 60 * 1000);
    }
    const expDate = parseFlexibleDate(rawDeben);
    if (!expDate) return true;
    // Vigente si vence hoy, mañana o en adelante (tolerancia de 36h por husos horarios)
    return expDate.getTime() >= (Date.now() - 36 * 60 * 60 * 1000);
}

/**
 * Determina si una cuenta pertenece al proveedor 'net' según Metodo de pago / metodo / provider.
 * @param {object} acc
 * @returns {boolean}
 */
function isNetProviderAccount(acc) {
    if (!acc || typeof acc !== 'object') return false;
    const rawMethod = `${acc['Metodo de pago'] || ''} ${acc.metodo || ''} ${acc.provider || ''}`.trim();
    return /\bnet\b/i.test(rawMethod);
}

/**
 * Selecciona la cuenta de proveedor net que coincide con la plataforma mencionada en el reporte.
 * @param {Array<object>} accounts
 * @param {string} combinedText
 * @param {string} replyText
 * @returns {object|null}
 */
function pickEligibleNetAccount(accounts, combinedText, replyText) {
    const netAccounts = (accounts || []).filter(acc => isNetProviderAccount(acc) && isClientAccountActive(acc, replyText));
    if (netAccounts.length === 0) return null;

    const mentionedPlatforms = PLATFORM_KEYWORDS
        .filter(p => p.regex.test(combinedText))
        .map(p => p.key);

    if (mentionedPlatforms.length > 0) {
        const matched = netAccounts.find(acc => {
            const streamingUpper = String(acc.Streaming || acc.servicio || '').toUpperCase();
            return mentionedPlatforms.some(pKey => {
                if (pKey === 'HBO') return (streamingUpper.includes('HBO') || streamingUpper.includes('MAX')) && !streamingUpper.includes('CLAUDE');
                if (pKey === 'PRIME') return streamingUpper.includes('PRIME') || streamingUpper.includes('AMAZON');
                return streamingUpper.includes(pKey);
            });
        });
        if (matched) return matched;
        // Si se mencionó explícitamente otra plataforma que no corresponde a sus cuentas net, no arriesgar
        if (netAccounts.length > 1) return null;
        return null;
    }

    return netAccounts.length === 1 ? netAccounts[0] : netAccounts[0];
}

/**
 * Construye MessageMedia desde mediaData o descargando el adjunto del mensaje si existe.
 */
async function resolveAttachmentMedia(mediaData, message) {
    let mediaToSend = null;
    try {
        if (mediaData) {
            const single = Array.isArray(mediaData) ? mediaData[0] : mediaData;
            if (single && single.data) {
                const { MessageMedia } = require('whatsapp-web.js');
                const mime = single.mimeType || single.mimetype || 'image/jpeg';
                mediaToSend = new MessageMedia(mime, single.data, 'captura-proveedor.jpg');
            }
        }
        if (!mediaToSend && message && message.hasMedia && typeof message.downloadMedia === 'function') {
            const downloaded = await message.downloadMedia();
            if (downloaded && downloaded.data) {
                const { MessageMedia } = require('whatsapp-web.js');
                mediaToSend = new MessageMedia(downloaded.mimetype || 'image/jpeg', downloaded.data, downloaded.filename || 'captura-proveedor.jpg');
            }
        }
    } catch (err) {
        console.warn('[ProviderEscalation] No se pudo adjuntar media al proveedor net:', err.message);
    }
    return mediaToSend;
}

/**
 * Limpia entradas expiradas del mapa de deduplicación.
 */
function pruneExpiredReports(now = Date.now()) {
    for (const [k, ts] of recentNetProviderReports.entries()) {
        if (now - ts >= DEDUP_TTL_MS) {
            recentNetProviderReports.delete(k);
        }
    }
}

/**
 * Reenvía automáticamente al proveedor net (573027892574) cuando una cuenta vigente de ese proveedor
 * aparece sin pago / pidiendo confirmar plan, evitando duplicados durante 6 horas y avisando al grupo admin.
 */
async function maybeForwardUnpaidNetAccountToProvider({
    client,
    message = null,
    userId = '',
    userAccounts = [],
    replyText = '',
    captionText = '',
    mediaData = null,
    resolveJidForPhone = null,
    adminGroupId = '120363102144405222@g.us'
} = {}) {
    try {
        const combinedText = `${replyText || ''}\n${captionText || ''}`.trim();
        if (!UNPAID_PROVIDER_REGEX.test(combinedText)) {
            return { forwarded: false, reason: 'not_unpaid_issue' };
        }

        let accounts = Array.isArray(userAccounts) && userAccounts.length > 0 ? userAccounts : [];
        if (accounts.length === 0 && userId) {
            const cleanPhone = String(userId).replace(/@.*/, '');
            if (cleanPhone) {
                accounts = await getAccountsByPhone(cleanPhone).catch(() => []);
            }
        }

        const targetAcc = pickEligibleNetAccount(accounts, combinedText, replyText);
        if (!targetAcc) {
            return { forwarded: false, reason: 'no_net_account' };
        }

        const platform = String(targetAcc.Streaming || targetAcc.servicio || 'SERVICIO').trim().toUpperCase();
        const email = String(targetAcc.correo || targetAcc.Correo || targetAcc.email || '').trim();
        if (!email) {
            return { forwarded: false, reason: 'no_account_email' };
        }

        const now = Date.now();
        pruneExpiredReports(now);
        const dedupKey = `${platform}:${email.toLowerCase()}`;
        const prevTs = recentNetProviderReports.get(dedupKey);
        if (prevTs && (now - prevTs) < DEDUP_TTL_MS) {
            return { forwarded: false, reason: 'deduplicated_6h', email, platform };
        }

        if (!client || typeof client.sendMessage !== 'function') {
            return { forwarded: false, reason: 'wa_client_unavailable' };
        }

        const targetJid = typeof resolveJidForPhone === 'function'
            ? await resolveJidForPhone(NET_PROVIDER_PHONE).catch(() => `${NET_PROVIDER_PHONE}@c.us`)
            : `${NET_PROVIDER_PHONE}@c.us`;

        const cleanIssueSource = String(captionText || replyText || 'Cuenta salió sin pago / pidiendo confirmar plan')
            .replace(/\s+/g, ' ')
            .trim();
        const shortIssue = cleanIssueSource.slice(0, 220) + (cleanIssueSource.length > 220 ? '...' : '');

        const providerMsg =
            `Hola, buenas. Esta cuenta de *${platform}* nos salió sin pago / pidiendo confirmar plan:\n\n` +
            `📧 *Cuenta:* ${email}\n` +
            `⚠️ *Reporte:* ${shortIssue}\n\n` +
            `¿Me ayudas a revisarla y reactivarla por favor? 🙏`;

        const mediaToSend = await resolveAttachmentMedia(mediaData, message);
        if (mediaToSend) {
            try {
                await client.sendMessage(targetJid, mediaToSend, { caption: providerMsg });
            } catch (captionErr) {
                await client.sendMessage(targetJid, providerMsg);
                await client.sendMessage(targetJid, mediaToSend);
            }
        } else {
            await client.sendMessage(targetJid, providerMsg);
        }

        recentNetProviderReports.set(dedupKey, now);
        console.log(`[ProviderEscalation] 📤 Reenviado a proveedor net (${targetJid}) por ${platform} (${email})`);

        if (adminGroupId) {
            const adminNotice =
                `📤 *REENVÍO AUTOMÁTICO A PROVEEDOR NET (${NET_PROVIDER_PHONE})*\n` +
                `📺 *Plataforma:* ${platform}\n` +
                `📧 *Cuenta:* \`${email}\`\n` +
                `✅ Se reenvió automáticamente el reporte de cuenta sin pago al proveedor.`;
            try {
                await client.sendMessage(adminGroupId, adminNotice);
            } catch (adminErr) {
                console.warn('[ProviderEscalation] No se pudo notificar al grupo admin:', adminErr.message);
            }
        }

        return { forwarded: true, email, platform, targetJid };
    } catch (err) {
        console.error('[ProviderEscalation] Error en maybeForwardUnpaidNetAccountToProvider:', err.message);
        return { forwarded: false, reason: 'error', error: err.message };
    }
}

module.exports = {
    NET_PROVIDER_PHONE,
    maybeForwardUnpaidNetAccountToProvider,
    _internal: {
        recentNetProviderReports,
        isNetProviderAccount,
        isClientAccountActive,
        pickEligibleNetAccount,
        UNPAID_PROVIDER_REGEX
    }
};
