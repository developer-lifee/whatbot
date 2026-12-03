const fs = require('fs');
const path = require('path');
const { getAccountsByPhone, fetchRawData, updateExcelData } = require('../apiService');
const { pool } = require('../database');

const NET_PROVIDER_PHONE = '573027892574';
const DEDUP_TTL_MS = 6 * 60 * 60 * 1000; // 6 horas
const WARRANTY_TTL_MS = 24 * 60 * 60 * 1000; // 24 horas para esperar respuesta de net
const DEFAULT_WARRANTIES_PATH = path.join(__dirname, '..', 'net_provider_warranties.json');

let warrantiesFilePath = DEFAULT_WARRANTIES_PATH;

// Cache en memoria para no reenviar la misma cuenta al proveedor repetidas veces en <6h
const recentNetProviderReports = new Map();

const UNPAID_PROVIDER_REGEX = /(confirmar el plan|sin pago|error de pago|actualizar pago|m[eé]todo de pago|pago del proveedor|cuenta suspendida|reactivar la cuenta|reactivaci[oó]n|tus beneficios terminaron|renovar tu suscripci[oó]n|membres[ií]a pausada|problema con el pago|sigue viendo tus historias|reactivar|sin premium|no tiene premium|plan gratuito|suscr[ií]bete a premium|hazte premium|contenido premium|no me deja ver|cuenta sin suscripci[oó]n|activar suscripci[oó]n|suscripci[oó]n inactiva)/i;

const NO_WARRANTY_REGEX = /(no tengo.*garant|sin garant|te la quedo debiendo|saldo a favor|no hay stock|agotad|no tengo para pasar|reembolso|no cuento con)/i;

const PLATFORM_KEYWORDS = [
    { key: 'DISNEY', regex: /\bdisney\b/i },
    { key: 'VIX', regex: /\bvix\b/i },
    { key: 'NETFLIX', regex: /\bnetflix\b/i },
    { key: 'HBO', regex: /\b(hbo|max)\b/i },
    { key: 'PRIME', regex: /\b(prime|amazon)\b/i },
    { key: 'SPOTIFY', regex: /\bspotify\b/i },
    { key: 'YOUTUBE', regex: /\b(youtube|you tube)\b/i },
    { key: 'PARAMOUNT', regex: /\bparamount\b/i },
    { key: 'CRUNCHYROLL', regex: /\bcrunchy/i },
    { key: 'APPLE', regex: /\b(apple|icloud)\b/i },
    { key: 'GEMINI', regex: /\bgemini\b/i },
    { key: 'CLAUDE', regex: /\b(claude|claucode)\b/i },
    { key: 'GPT', regex: /\b(gpt|chatgpt)\b/i }
];

function getTodayISO() {
    return new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
}

function normalizePhoneDigits(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.length === 10 && digits.startsWith('3')) return `57${digits}`;
    return digits;
}

function loadWarranties() {
    try {
        if (!fs.existsSync(warrantiesFilePath)) return [];
        const raw = fs.readFileSync(warrantiesFilePath, 'utf8');
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
        console.warn('[ProviderEscalation] Error leyendo garantías net:', e.message);
        return [];
    }
}

function saveWarranties(list) {
    try {
        // Conservar los últimos 100 registros históricos
        const trimmed = Array.isArray(list) ? list.slice(-100) : [];
        fs.writeFileSync(warrantiesFilePath, JSON.stringify(trimmed, null, 2), 'utf8');
    } catch (e) {
        console.warn('[ProviderEscalation] Error guardando garantías net:', e.message);
    }
}

function upsertOpenWarranty({ platform, oldEmail, reportedPhone = '' }) {
    const list = loadWarranties();
    const now = Date.now();
    const emailLower = String(oldEmail || '').trim().toLowerCase();
    const platUpper = String(platform || 'SERVICIO').trim().toUpperCase();
    const cleanPhone = normalizePhoneDigits(reportedPhone);

    const existing = list.find(w =>
        w.status === 'pending_provider' &&
        String(w.oldEmail || '').toLowerCase() === emailLower &&
        (now - Number(w.reportedAt || 0)) < WARRANTY_TTL_MS
    );

    if (existing) {
        if (cleanPhone && Array.isArray(existing.reportedByPhones) && !existing.reportedByPhones.includes(cleanPhone)) {
            existing.reportedByPhones.push(cleanPhone);
        }
        existing.updatedAt = now;
        saveWarranties(list);
        return existing;
    }

    const ticket = {
        id: `NET-${now}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
        platform: platUpper,
        oldEmail: String(oldEmail || '').trim(),
        reportedAt: now,
        updatedAt: now,
        reportedByPhones: cleanPhone ? [cleanPhone] : [],
        status: 'pending_provider'
    };
    list.push(ticket);
    saveWarranties(list);
    return ticket;
}

/**
 * Parsea fechas habituales de Excel ('YYYY-MM-DD', 'DD/MM/YYYY', 'M/D/YYYY') a Date UTC (inicio del día).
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

function rowHasClient(row) {
    if (!row || typeof row !== 'object') return false;
    return Boolean(
        (row.Nombre && String(row.Nombre).trim()) ||
        (row.numero && String(row.numero).replace(/\D/g, '').length >= 7)
    );
}

/**
 * Verifica si la cuenta del cliente está vigente (tolerancia de 36h o confirmación explícita en el texto).
 */
function isClientAccountActive(acc, replyText = '') {
    if (/\b(vigente|garant[ií]a)\b/i.test(replyText || '')) {
        return true;
    }
    const rawDeben = (acc && (acc.deben || acc.Columna4 || '')) || '';
    if (!String(rawDeben).trim()) {
        const rawVenc = (acc && acc.vencimiento) || '';
        if (!String(rawVenc).trim()) return true;
        const vencDate = parseFlexibleDate(rawVenc);
        if (!vencDate) return true;
        return vencDate.getTime() >= (Date.now() - 36 * 60 * 60 * 1000);
    }
    const expDate = parseFlexibleDate(rawDeben);
    if (!expDate) return true;
    return expDate.getTime() >= (Date.now() - 36 * 60 * 60 * 1000);
}

function isMasterExpirationActive(row) {
    const rawVenc = String((row && row.vencimiento) || '').trim();
    if (!rawVenc) return true;
    const vencDate = parseFlexibleDate(rawVenc);
    if (!vencDate) return true;
    return vencDate.getTime() >= (Date.now() - 36 * 60 * 60 * 1000);
}

/**
 * Determina si una cuenta pertenece al proveedor 'net' según Metodo de pago / metodo / provider.
 */
function isNetProviderAccount(acc) {
    if (!acc || typeof acc !== 'object') return false;
    const rawMethod = `${acc['Metodo de pago'] || ''} ${acc.metodo || ''} ${acc.provider || ''}`.trim();
    return /\bnet\b/i.test(rawMethod);
}

function matchesPlatformFamily(rowStreaming, targetPlatform) {
    const r = String(rowStreaming || '').trim().toUpperCase();
    const t = String(targetPlatform || '').trim().toUpperCase();
    if (!r || !t) return false;
    if (r === t) return true;
    if (t.includes('DISNEY') && r.includes('DISNEY')) return true;
    if (t.includes('VIX') && r.includes('VIX')) return true;
    if (t.includes('NETFLIX') && r.includes('NETFLIX') && !r.includes('EXTRA') && !t.includes('EXTRA')) return true;
    if ((t.includes('HBO') || t.includes('MAX')) && !t.includes('CLAUDE')) {
        return (r.includes('HBO') || r.includes('MAX')) && !r.includes('CLAUDE');
    }
    if (t.includes('PRIME') || t.includes('AMAZON')) {
        return r.includes('PRIME') || r.includes('AMAZON');
    }
    return false;
}

/**
 * Selecciona la cuenta de proveedor net que coincide con la plataforma mencionada en el reporte.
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
        return null;
    }

    return netAccounts[0];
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

function pruneExpiredReports(now = Date.now()) {
    for (const [k, ts] of recentNetProviderReports.entries()) {
        if (now - ts >= DEDUP_TTL_MS) {
            recentNetProviderReports.delete(k);
        }
    }
}

async function sendMessageWithOptionalMedia(client, jid, text, mediaToSend = null) {
    if (mediaToSend) {
        try {
            await client.sendMessage(jid, mediaToSend, { caption: text });
            return;
        } catch (captionErr) {
            await client.sendMessage(jid, text);
            await client.sendMessage(jid, mediaToSend);
            return;
        }
    }
    await client.sendMessage(jid, text);
}

/**
 * Reenvía automáticamente al proveedor net (573027892574) cuando una cuenta vigente de ese proveedor
 * aparece sin pago / sin premium / pidiendo confirmar plan. Exige evidencia en imagen por defecto.
 */
async function maybeForwardUnpaidNetAccountToProvider({
    client,
    message = null,
    userId = '',
    userAccounts = [],
    replyText = '',
    captionText = '',
    mediaData = null,
    requireImageEvidence = true,
    resolveJidForPhone = null,
    adminGroupId = '120363102144405222@g.us'
} = {}) {
    try {
        const combinedText = `${replyText || ''}\n${captionText || ''}`.trim();
        if (!UNPAID_PROVIDER_REGEX.test(combinedText)) {
            return { forwarded: false, reason: 'not_unpaid_issue' };
        }

        const mediaToSend = await resolveAttachmentMedia(mediaData, message);
        if (requireImageEvidence && !mediaToSend) {
            return { forwarded: false, reason: 'missing_image_evidence' };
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
        const clientPhone = normalizePhoneDigits(targetAcc.numero || String(userId || '').replace(/@.*/, ''));
        const prevTs = recentNetProviderReports.get(dedupKey);
        if (prevTs && (now - prevTs) < DEDUP_TTL_MS) {
            upsertOpenWarranty({ platform, oldEmail: email, reportedPhone: clientPhone });
            return { forwarded: false, reason: 'deduplicated_6h', email, platform };
        }

        if (!client || typeof client.sendMessage !== 'function') {
            return { forwarded: false, reason: 'wa_client_unavailable' };
        }

        const targetJid = typeof resolveJidForPhone === 'function'
            ? await resolveJidForPhone(NET_PROVIDER_PHONE).catch(() => `${NET_PROVIDER_PHONE}@c.us`)
            : `${NET_PROVIDER_PHONE}@c.us`;

        const cleanIssueSource = String(captionText || replyText || 'Cuenta salió sin pago / sin plan activo')
            .replace(/\s+/g, ' ')
            .trim();
        const shortIssue = cleanIssueSource.slice(0, 220) + (cleanIssueSource.length > 220 ? '...' : '');

        const providerMsg =
            `Hola, buenas. Esta cuenta de *${platform}* nos salió sin pago / sin suscripción activa:\n\n` +
            `📧 *Cuenta:* ${email}\n` +
            `⚠️ *Reporte:* ${shortIssue}\n\n` +
            `¿Me ayudas a revisarla o pasar garantía por favor? 🙏`;

        await sendMessageWithOptionalMedia(client, targetJid, providerMsg, mediaToSend);

        recentNetProviderReports.set(dedupKey, now);
        const warrantyTicket = upsertOpenWarranty({ platform, oldEmail: email, reportedPhone: clientPhone });
        console.log(`[ProviderEscalation] 📤 Reenviado a proveedor net (${targetJid}) por ${platform} (${email}) | Ticket ${warrantyTicket.id}`);

        if (adminGroupId) {
            const adminNotice =
                `📤 *REENVÍO AUTOMÁTICO A PROVEEDOR NET (${NET_PROVIDER_PHONE})*\n` +
                `📺 *Plataforma:* ${platform}\n` +
                `📧 *Cuenta:* \`${email}\`\n` +
                `🎫 *Garantía abierta:* \`${warrantyTicket.id}\` (esperando respuesta de Net)`;
            await client.sendMessage(adminGroupId, adminNotice).catch(err => {
                console.warn('[ProviderEscalation] No se pudo notificar al grupo admin:', err.message);
            });
        }

        return { forwarded: true, email, platform, targetJid, warrantyId: warrantyTicket.id };
    } catch (err) {
        console.error('[ProviderEscalation] Error en maybeForwardUnpaidNetAccountToProvider:', err.message);
        return { forwarded: false, reason: 'error', error: err.message };
    }
}

/**
 * Si Esteban/asesor reenvía manualmente (fromMe) un correo de una cuenta 'net' al chat de 573027892574,
 * abre la garantía en net_provider_warranties.json para procesar automáticamente cuando Net responda.
 */
async function registerManualNetWarrantyFromAdmin({ text = '', caption = '', fetchRawDataFn = fetchRawData } = {}) {
    try {
        const combined = `${text || ''}\n${caption || ''}`.trim();
        if (!combined) return { registered: false, reason: 'empty' };
        const emails = combined.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
        if (emails.length === 0) return { registered: false, reason: 'no_email_in_message' };

        const allRows = await fetchRawDataFn().catch(() => []);
        const emailSet = new Set(emails.map(e => e.toLowerCase()));
        const matchRow = (allRows || []).find(r =>
            emailSet.has(String(r.correo || '').trim().toLowerCase()) && isNetProviderAccount(r)
        );
        if (!matchRow) return { registered: false, reason: 'not_net_inventory_email' };

        const platform = String(matchRow.Streaming || 'SERVICIO').trim().toUpperCase();
        const oldEmail = String(matchRow.correo || '').trim();
        const ticket = upsertOpenWarranty({ platform, oldEmail });
        console.log(`[ProviderEscalation] 🎫 Garantía manual registrada para ${platform} (${oldEmail}) -> ${ticket.id}`);
        return { registered: true, ticket };
    } catch (err) {
        console.warn('[ProviderEscalation] Error en registerManualNetWarrantyFromAdmin:', err.message);
        return { registered: false, reason: 'error', error: err.message };
    }
}

/**
 * Extrae el nuevo correo (distinto de oldEmail) y la contraseña si Net envió cuenta de reemplazo.
 */
function parseReplacementCredentials(text, oldEmail) {
    const raw = String(text || '');
    const allEmails = raw.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
    const oldLower = String(oldEmail || '').toLowerCase();
    const newEmail = allEmails.find(e => e.toLowerCase() !== oldLower) || null;
    if (!newEmail) return { newEmail: null, newPassword: null };

    let newPassword = null;
    const explicitPass = raw.match(/(?:contrase[ñn]a|clave|pass(?:word)?|pin)\s*[:=\-]?\s*([^\s\n]+)/i);
    if (explicitPass && explicitPass[1]) {
        newPassword = explicitPass[1].trim();
    } else {
        const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const emailLineIdx = lines.findIndex(l => l.toLowerCase().includes(newEmail.toLowerCase()));
        if (emailLineIdx !== -1 && lines[emailLineIdx + 1]) {
            const candidate = lines[emailLineIdx + 1];
            if (!candidate.includes('@') && candidate.length >= 4 && candidate.length <= 40 && !/\s{2,}/.test(candidate)) {
                const token = candidate.split(/\s+/)[0];
                if (!/^(hola|listo|esa|aqui|aquí|garantia|garantía|cuenta|nueva|disney|vix)$/i.test(token)) {
                    newPassword = token;
                }
            }
        }
    }
    return { newEmail, newPassword };
}

async function resolveTargetJid(resolveJidForPhone, rawPhone) {
    const clean = normalizePhoneDigits(rawPhone);
    if (!clean) return null;
    if (typeof resolveJidForPhone === 'function') {
        return await resolveJidForPhone(clean).catch(() => `${clean}@c.us`);
    }
    return `${clean}@c.us`;
}

/**
 * Procesa automáticamente la respuesta del proveedor Net (573027892574) en WhatsApp:
 * - Rama A: si Net entrega un correo/clave de reemplazo -> actualiza inventario + BD y notifica clientes.
 * - Rama B: si Net dice que no tiene garantías -> redistribuye vigentes a cupos libres propios, blanquea la caída y avisa al grupo admin con saldo a favor.
 */
async function handleNetProviderReply({
    client,
    message = null,
    text = '',
    resolveJidForPhone = null,
    adminGroupId = '120363102144405222@g.us',
    deps = {}
} = {}) {
    try {
        const cleanText = String(text || (message && message.body) || '').trim();
        if (!cleanText) return { handled: false, reason: 'empty_reply' };

        const now = Date.now();
        const warranties = loadWarranties();
        const openTickets = warranties.filter(
            w => w.status === 'pending_provider' && (now - Number(w.reportedAt || 0)) <= WARRANTY_TTL_MS
        );
        if (openTickets.length === 0) {
            return { handled: false, reason: 'no_open_warranty' };
        }

        // Si Net citó un mensaje o mencionó alguno de los correos reportados, priorizar ese ticket
        let quotedText = '';
        if (message && message.hasQuotedMsg && typeof message.getQuotedMessage === 'function') {
            try {
                const qMsg = await message.getQuotedMessage();
                quotedText = `${(qMsg && qMsg.body) || ''} ${(qMsg && qMsg.caption) || ''}`;
            } catch (_) {}
        }
        const searchContext = `${cleanText}\n${quotedText}`.toLowerCase();
        const ticket = openTickets.slice().reverse().find(w => searchContext.includes(String(w.oldEmail || '').toLowerCase()))
            || openTickets[openTickets.length - 1];

        const fetchRaw = deps.fetchRawData || fetchRawData;
        const updateExcel = deps.updateExcelData || updateExcelData;
        const dbPool = deps.pool || pool;
        const todayISO = getTodayISO();

        // RAMA A: ¿Net envió un nuevo correo de reemplazo?
        const { newEmail, newPassword } = parseReplacementCredentials(cleanText, ticket.oldEmail);
        if (newEmail) {
            const allRows = await fetchRaw().catch(() => []);
            const oldLower = ticket.oldEmail.toLowerCase();
            const affectedRows = (allRows || []).filter(r =>
                String(r.correo || '').trim().toLowerCase() === oldLower &&
                matchesPlatformFamily(r.Streaming, ticket.platform)
            );

            let updatedRowsCount = 0;
            const clientsToNotify = new Map();
            const reportedSet = new Set((ticket.reportedByPhones || []).map(normalizePhoneDigits));

            for (const r of affectedRows) {
                const rowNumber = r._rowNumber || r.rowNumber;
                if (!rowNumber) continue;
                const updates = {
                    correo: newEmail,
                    observaciones: `Reemplazo garantía Net (${newEmail}) - ${todayISO}`
                };
                if (newPassword) updates['contraseña'] = newPassword;
                await updateExcel(rowNumber, updates);
                updatedRowsCount++;

                const phone = normalizePhoneDigits(r.numero);
                if (phone && (isClientAccountActive(r) || reportedSet.has(phone))) {
                    clientsToNotify.set(phone, {
                        name: String(r.Nombre || '').trim() || 'Hola',
                        phone,
                        deben: r.deben || r.Columna4 || '',
                        password: newPassword || r['contraseña'] || ''
                    });
                }
            }

            for (const repPhone of reportedSet) {
                if (repPhone && !clientsToNotify.has(repPhone)) {
                    clientsToNotify.set(repPhone, {
                        name: 'Hola',
                        phone: repPhone,
                        deben: '',
                        password: newPassword || ''
                    });
                }
            }

            if (dbPool && typeof dbPool.query === 'function') {
                await dbPool.query('UPDATE streaming_costs SET email = ? WHERE LOWER(email) = ?', [newEmail, oldLower]).catch(() => {});
                await dbPool.query('UPDATE stream_accounts SET account_email = ? WHERE LOWER(account_email) = ?', [newEmail, oldLower]).catch(() => {});
            }

            let notifiedCount = 0;
            for (const c of clientsToNotify.values()) {
                if (!client || typeof client.sendMessage !== 'function') continue;
                const jid = await resolveTargetJid(resolveJidForPhone, c.phone);
                if (!jid) continue;
                const passLine = c.password ? `\n🔑 *Contraseña:* \`${c.password}\`` : '';
                const vencLine = c.deben ? `\n📅 *Vence:* ${c.deben}` : '';
                const msg =
                    `¡Hola ${c.name}! 😊 Te pedimos disculpas por la falla anterior en tu cuenta de *${ticket.platform}*.\n\n` +
                    `Nuestro equipo ya gestionó la garantía sin costo. Aquí tienes tus nuevos accesos activos:\n\n` +
                    `📺 *${ticket.platform}*\n` +
                    `📧 *Correo:* \`${newEmail}\`${passLine}${vencLine}\n\n` +
                    `¡Gracias por tu paciencia! 🙌`;
                await client.sendMessage(jid, msg).then(() => { notifiedCount++; }).catch(() => {});
            }

            ticket.status = 'replaced_by_provider';
            ticket.newEmail = newEmail;
            ticket.newPassword = newPassword || null;
            ticket.resolvedAt = now;
            saveWarranties(warranties);

            if (adminGroupId && client && typeof client.sendMessage === 'function') {
                const adminMsg =
                    `✅ *GARANTÍA NET RECIBIDA Y APLICADA AUTOMÁTICAMENTE*\n` +
                    `📺 *Plataforma:* ${ticket.platform}\n` +
                    `🗑️ *Anterior:* \`${ticket.oldEmail}\`\n` +
                    `🆕 *Nueva:* \`${newEmail}\`${newPassword ? ` (clave: \`${newPassword}\`)` : ''}\n` +
                    `📋 *Filas actualizadas:* ${updatedRowsCount} · *Clientes notificados:* ${notifiedCount}`;
                await client.sendMessage(adminGroupId, adminMsg).catch(() => {});
            }

            return {
                handled: true,
                branch: 'replaced_by_provider',
                warrantyId: ticket.id,
                platform: ticket.platform,
                oldEmail: ticket.oldEmail,
                newEmail,
                updatedRowsCount,
                notifiedCount
            };
        }

        // RAMA B: ¿Net respondió que NO tiene garantías / queda debiendo?
        if (NO_WARRANTY_REGEX.test(cleanText)) {
            const allRows = await fetchRaw().catch(() => []);
            const oldLower = ticket.oldEmail.toLowerCase();
            const reportedSet = new Set((ticket.reportedByPhones || []).map(normalizePhoneDigits));

            const affectedRows = (allRows || []).filter(r =>
                String(r.correo || '').trim().toLowerCase() === oldLower &&
                matchesPlatformFamily(r.Streaming, ticket.platform)
            );

            const activeClients = affectedRows.filter(r => {
                if (!rowHasClient(r)) return false;
                const phone = normalizePhoneDigits(r.numero);
                return isClientAccountActive(r) || (phone && reportedSet.has(phone));
            });

            const freeSlots = (allRows || [])
                .filter(r => {
                    const correo = String(r.correo || '').trim();
                    if (!correo || correo.toLowerCase() === oldLower) return false;
                    if (!matchesPlatformFamily(r.Streaming, ticket.platform)) return false;
                    if (rowHasClient(r)) return false;
                    return isMasterExpirationActive(r);
                })
                .sort((a, b) => {
                    const da = parseFlexibleDate(a.vencimiento)?.getTime() || 0;
                    const db = parseFlexibleDate(b.vencimiento)?.getTime() || 0;
                    return db - da;
                });

            const reassigned = [];
            const unassignedNoStock = [];

            for (const cRow of activeClients) {
                const phone = normalizePhoneDigits(cRow.numero);
                const targetSlot = freeSlots.shift();
                if (!targetSlot) {
                    unassignedNoStock.push({
                        name: String(cRow.Nombre || '').trim(),
                        phone,
                        deben: cRow.deben || cRow.Columna4 || ''
                    });
                    continue;
                }

                const slotRowNumber = targetSlot._rowNumber || targetSlot.rowNumber;
                const expDate = cRow.deben || cRow.Columna4 || '';
                await updateExcel(slotRowNumber, {
                    Nombre: cRow.Nombre || '',
                    apellido: cRow.apellido || '',
                    whatsapp: cRow.whatsapp || cRow.Nombre || '',
                    numero: cRow.numero || '',
                    deben: expDate,
                    Columna4: expDate,
                    observaciones: `Reasignado por caída de ${ticket.oldEmail} (sin garantía Net) - ${todayISO}`
                });

                const targetEmail = String(targetSlot.correo || '').trim();
                const targetPass = String(targetSlot['contraseña'] || '').trim();
                let notified = false;
                if (phone && client && typeof client.sendMessage === 'function') {
                    const jid = await resolveTargetJid(resolveJidForPhone, phone);
                    if (jid) {
                        const isReporter = reportedSet.has(phone);
                        const intro = isReporter
                            ? `¡Hola ${String(cRow.Nombre || '').trim() || ''}! 😊 Te pedimos mil disculpas por los inconvenientes de hoy con tu cuenta de *${ticket.platform}* y por la espera.`
                            : `¡Hola ${String(cRow.Nombre || '').trim() || ''}! 😊 Te pedimos disculpas por un inconveniente técnico en la cuenta anterior de *${ticket.platform}*.`;
                        const clientMsg =
                            `${intro}\n\n` +
                            `Para garantizar tu servicio sin costo adicional, te reasignamos a una nueva cuenta activa manteniendo tu fecha de vigencia:\n\n` +
                            `📺 *${ticket.platform}*\n` +
                            `📧 *Correo:* \`${targetEmail}\`` +
                            `${targetPass ? `\n🔑 *Contraseña:* \`${targetPass}\`` : ''}` +
                            `${expDate ? `\n📅 *Vence:* ${expDate}` : ''}\n\n` +
                            `¡Gracias por tu comprensión! 🙌`;
                        await client.sendMessage(jid, clientMsg).then(() => { notified = true; }).catch(() => {});
                    }
                }

                reassigned.push({
                    name: String(cRow.Nombre || '').trim(),
                    phone,
                    fromRow: cRow._rowNumber || cRow.rowNumber,
                    toRow: slotRowNumber,
                    toEmail: targetEmail,
                    notified
                });
            }

            let oldAccountBlanked = false;
            if (unassignedNoStock.length === 0 && affectedRows.length > 0) {
                const blankFields = {
                    Streaming: '', Nombre: '', apellido: '', whatsapp: '', numero: '',
                    correo: '', 'contraseña': '', vencimiento: '', 'Metodo de pago': '',
                    'customer mail': '', 'Pin perfil': '', deben: '', Columna4: '', observaciones: ''
                };
                for (const r of affectedRows) {
                    const rn = r._rowNumber || r.rowNumber;
                    if (rn) await updateExcel(rn, blankFields);
                }
                if (dbPool && typeof dbPool.query === 'function') {
                    await dbPool.query('DELETE FROM streaming_costs WHERE LOWER(email) = ?', [oldLower]).catch(() => {});
                    await dbPool.query('DELETE FROM stream_accounts WHERE LOWER(account_email) = ?', [oldLower]).catch(() => {});
                }
                oldAccountBlanked = true;
            }

            ticket.status = 'redistributed_no_provider_warranty';
            ticket.resolvedAt = now;
            ticket.reassignedCount = reassigned.length;
            ticket.unassignedCount = unassignedNoStock.length;
            saveWarranties(warranties);

            if (adminGroupId && client && typeof client.sendMessage === 'function') {
                const lines = reassigned.map(x => `• ${x.name || x.phone} → \`${x.toEmail}\` (fila #${x.toRow})`).join('\n');
                const noStockLine = unassignedNoStock.length > 0
                    ? `\n⚠️ *Sin cupo propio para:* ${unassignedNoStock.map(x => `${x.name} (${x.phone})`).join(', ')}`
                    : `\n🗑️ *Cuenta caída eliminada de inventario/BD:* \`${ticket.oldEmail}\``;
                const adminMsg =
                    `🔄 *REDISTRIBUCIÓN AUTOMÁTICA POR FALTA DE GARANTÍA EN NET*\n` +
                    `📺 *Plataforma:* ${ticket.platform} · \`${ticket.oldEmail}\`\n` +
                    `💰 *Saldo a favor pendiente:* Net nos quedó debiendo garantía/saldo por esta cuenta.\n` +
                    `👥 *Reasignados (${reassigned.length}):*\n${lines || '• Sin clientes vigentes'}${noStockLine}`;
                await client.sendMessage(adminGroupId, adminMsg).catch(() => {});
            }

            return {
                handled: true,
                branch: 'redistributed_no_provider_warranty',
                warrantyId: ticket.id,
                platform: ticket.platform,
                oldEmail: ticket.oldEmail,
                reassignedCount: reassigned.length,
                unassignedCount: unassignedNoStock.length,
                oldAccountBlanked
            };
        }

        return { handled: false, reason: 'unrecognized_provider_reply' };
    } catch (err) {
        console.error('[ProviderEscalation] Error en handleNetProviderReply:', err.message);
        return { handled: false, reason: 'error', error: err.message };
    }
}

module.exports = {
    NET_PROVIDER_PHONE,
    maybeForwardUnpaidNetAccountToProvider,
    registerManualNetWarrantyFromAdmin,
    handleNetProviderReply,
    _internal: {
        recentNetProviderReports,
        isNetProviderAccount,
        isClientAccountActive,
        pickEligibleNetAccount,
        parseReplacementCredentials,
        loadWarranties,
        saveWarranties,
        setWarrantiesFilePath: (p) => { warrantiesFilePath = p || DEFAULT_WARRANTIES_PATH; },
        UNPAID_PROVIDER_REGEX,
        NO_WARRANTY_REGEX
    }
};
