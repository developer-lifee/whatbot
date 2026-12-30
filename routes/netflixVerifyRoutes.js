/**
 * Ruta pública de verificación / códigos de hogar Netflix (/actualizar).
 * Extraída de index.js siguiendo el patrón Strangler Fig.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT_DIR = path.resolve(__dirname, '..');

function registerNetflixVerifyRoutes(app, ctx = {}) {
    const getClient = typeof ctx.getClient === 'function' ? ctx.getClient : () => null;
    void fs; void path; void os; void ROOT_DIR; void getClient;

app.post('/api/netflix/verify', async (req, res) => {
    try {
        const { phone, email } = req.body;
        let clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';

        // Clean IP (remove ipv6 wrapper if present)
        if (clientIp.includes('::ffff:')) {
            clientIp = clientIp.replace('::ffff:', '');
        }

        const { getAccountsByPhone, updateExcelData } = require('../apiService');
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
            const { findRecentCodes } = require('../gmailService');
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
                const { shortenUrl } = require('../urlShortenerService');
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
}

module.exports = {
    registerNetflixVerifyRoutes
};
