const fs = require('fs');
const path = require('path');
const { fetchRawData } = require('./apiService');

const AVAILABILITY_FILE = path.join(__dirname, 'platform_availability.json');

function getAvailabilityConfig() {
    if (!fs.existsSync(AVAILABILITY_FILE)) {
        return {};
    }
    try {
        const content = fs.readFileSync(AVAILABILITY_FILE, 'utf8');
        return JSON.parse(content);
    } catch (e) {
        console.error("[Availability Service] Error reading platform_availability.json:", e.message);
        return {};
    }
}

function saveAvailabilityConfig(config) {
    try {
        fs.writeFileSync(AVAILABILITY_FILE, JSON.stringify(config, null, 2), 'utf8');
    } catch (e) {
        console.error("[Availability Service] Error writing platform_availability.json:", e.message);
    }
}

function normalizeStreamingName(name) {
    if (!name) return "";
    let clean = name.replace(/claude\s*pro\s*(&|y)\s*claude\s*max/gi, "claude");
    let normalized = clean.toLowerCase().replace(/[^a-z0-9]/g, '');
    
    // Mapear aliases comunes a sus nombres en Excel/Sistema
    if (normalized.includes('prime') || normalized.includes('amazon')) {
        return 'amazon';
    }
    if (clean.toLowerCase().includes('claude')) {
        const lower = clean.toLowerCase();
        // 0. Claude Personal / Espacio Privado ($60.000 - $100k en créditos)
        if (/personal|privad|espacio\s*privado|workspace|60\s*k|60\.?000/i.test(lower)) {
            return 'claude_personal';
        }
        // Si viene con formato 'Combo - Plan Específico', tomar la parte después del guión
        const specificPart = lower.includes('-') ? lower.split('-').slice(1).join('-') : lower;
        const withoutDecimals = specificPart.replace(/\b[0-9]+\.[0-9]+x\b/gi, '');

        // 1. Claude Ultra / Max x5 / Scale / $200 USD (sheeritdediagama@gmail.com - 5 cupos)
        if (/(?:^|[^0-9.])(?:ultra|x\s*5|5\s*x|scale|100x)(?:$|[^0-9])/i.test(withoutDecimals) || withoutDecimals.includes('pesado')) {
            return 'claude_max_x5';
        }

        // 2. Claude Pro Max / Pro x2 (4x a 6x - $35.000) — evaluar ANTES de 'max' genérico
        if (/pro\s*max|promax/i.test(withoutDecimals) || /(?:^|[^0-9.])(?:x\s*2|2\s*x|4x|6x)(?:$|[^0-9])/i.test(withoutDecimals) || specificPart.includes('altouso') || specificPart.includes('alto uso')) {
            return 'claude_pro_x2';
        }

        // 3. Claude Max / Pro 5x / $100 USD (jordimemesmomazosdick@gmail.com - 8 cupos)
        if (withoutDecimals.includes('max') || withoutDecimals.includes('20x') || withoutDecimals.includes('25x') || withoutDecimals.includes('50x') || withoutDecimals.includes('intensivo')) {
            return 'claude_max';
        }

        // 4. Claude Pro Estándar (1.5x a 2.5x - $20.000)
        return 'claude_pro';
    }
    if ((normalized.includes('hbo') || normalized.includes('max')) && !normalized.includes('claude')) {
        if (normalized.includes('platino') || normalized.includes('platinum')) {
            return 'hbo_platino';
        }
        return 'hbo';
    }
    if (normalized.includes('disney')) {
        return 'disney';
    }
    if (normalized.includes('netflix') || normalized.includes('extra')) {
        if (normalized.includes('extra')) return 'netflix_extra';
        return 'netflix';
    }
    if (normalized.includes('spotify')) {
        if (normalized.includes('owner')) return 'spotify_owner';
        if (normalized.includes('individual') || normalized.includes('personal') || normalized.includes('propia') || normalized.includes('tucorreo')) {
            return 'spotify_individual';
        }
        return 'spotify';
    }
    if (normalized.includes('youtube')) {
        if (normalized.includes('owner')) return 'youtube_owner';
        return 'youtube';
    }
    if (normalized.includes('microsoft') || normalized.includes('office')) {
        return 'microsoft';
    }
    if (normalized.includes('chatgpt') || normalized.includes('gpt')) {
        return 'gpt';
    }
    if (normalized.includes('crunchy')) {
        return 'crunchyroll';
    }
    if (normalized.includes('vix')) {
        return 'vix';
    }
    if (normalized.includes('canva')) {
        return 'canva';
    }
    if (normalized.includes('apple')) {
        if (normalized.includes('tv')) return 'appletv';
        if (normalized.includes('owner')) return 'appleowner';
        return 'appleone';
    }
    if (normalized.includes('gemini')) {
        const hasUltra = normalized.includes('ultra');
        const hasCompartida = normalized.includes('compartida') || normalized.includes('nuestrocorreo');
        if (hasUltra && hasCompartida) return 'gemini_ultra_compartida';
        if (hasUltra) return 'gemini_ultra';
        if (hasCompartida) return 'gemini_compartida';
        return 'gemini';
    }
    if (normalized.includes('paramount')) {
        return 'paramount';
    }
    if (normalized.includes('platzi')) {
        if (normalized.includes('compartida')) return 'platzi_compartida';
        return 'platzi';
    }
    if (normalized.includes('iptv')) {
        return 'iptv';
    }
    return normalized;
}

/**
 * Checks if a platform has stock in the spreadsheet.
 * A platform has stock if there is at least one row where Status/Estado/Nombre is 'libre' or empty.
 */
async function checkSpreadsheetStock(platformName) {
    try {
        const data = await fetchRawData();
        const rawTarget = normalizeStreamingName(platformName);
        const targetSearch = rawTarget === 'spotify_individual' ? 'spotify' : rawTarget;
        const config = getAvailabilityConfig();
        
        const matchingLibres = data.filter(row => {
            const rowStreaming = normalizeStreamingName(row.Streaming || row.Plataforma);
            if (!rowStreaming) return false;
            
            if (rowStreaming === targetSearch) {
                const email = (row.correo || row.Correo || "").toString().toLowerCase().trim();
                if (email && config[email] && config[email].immediate === false) {
                    return false;
                }

                const whatsapp = (row.whatsapp || "").toString().trim();
                const nombre = (row.Nombre || "").toString().trim();
                const isFree = !whatsapp && (!nombre || nombre.toLowerCase() === 'libre');

                if (isFree && email) {
                    const accountRows = data.filter(r => {
                        const rEmail = (r.correo || r.Correo || "").toString().toLowerCase().trim();
                        const rStreaming = normalizeStreamingName(r.Streaming || r.Plataforma);
                        return rEmail === email && rStreaming === targetSearch;
                    });
                    const occupiedInAccount = accountRows.filter(r => {
                        const rWhatsapp = (r.whatsapp || "").toString().trim();
                        const rNombre = (r.Nombre || "").toString().trim();
                        return rWhatsapp !== "" || (rNombre !== "" && rNombre.toLowerCase() !== 'libre');
                    }).length;

                    let maxProfiles = 5;
                    if (targetSearch.includes('disney')) maxProfiles = 7;
                    else if (targetSearch.includes('prime') || targetSearch.includes('amazon') || targetSearch.includes('paramount') || targetSearch.includes('vix') || targetSearch.includes('hbo') || targetSearch.includes('max') || targetSearch.includes('spotify') || targetSearch.includes('apple') || targetSearch.includes('platzi')) maxProfiles = 6;
                    else if (targetSearch.includes('crunchy')) maxProfiles = 4;
                    else if (targetSearch.includes('extra')) maxProfiles = 1;

                    const effectiveMax = Math.max(maxProfiles, accountRows.length);
                    if (occupiedInAccount >= effectiveMax) {
                        return false;
                    }
                }

                return isFree;
            }
            return false;
        });
        
        return matchingLibres.length > 0;
    } catch (e) {
        console.error(`[Availability Service] Error checking spreadsheet stock for ${platformName}:`, e.message);
        return true; // Fallback optimista
    }
}

/**
 * Returns the availability status for a platform.
 * Supports options object or boolean flag for isRenewal.
 * Returns: { immediate: boolean, reason: string | null }
 */
async function getPlatformAvailability(platformName, options = {}) {
    const config = getAvailabilityConfig();
    const isRenewal = typeof options === 'boolean' ? options : !!(options && options.isRenewal);
    
    // Normalizar nombre de búsqueda
    const normalizedQuery = (platformName || "").toLowerCase().trim();
    const targetNormalized = normalizeStreamingName(platformName);

    // 1. Coincidencia exacta de texto
    let configKey = Object.keys(config).find(key => key.toLowerCase().trim() === normalizedQuery);
    
    // 2. Coincidencia exacta por nombre de plataforma normalizado (evita que 'Netflix Extra' bloquee 'Netflix')
    if (!configKey) {
        configKey = Object.keys(config).find(key => {
            const kLower = key.toLowerCase().trim();
            // Evitar que claves de planes específicos de Spotify (ej. 'Spotify Cuenta Sheerit (Nuestro Correo)') bloqueen consultas genéricas u otros planes
            if (kLower.includes('spotify') && kLower !== 'spotify' && normalizedQuery === 'spotify') {
                return false;
            }
            const kNorm = normalizeStreamingName(key);
            return kNorm && targetNormalized && kNorm === targetNormalized;
        });
    }
    
    // Si está deshabilitado manualmente en la configuración
    if (configKey && config[configKey].immediate === false) {
        return {
            immediate: false,
            available: false,
            reason: config[configKey].reason || "Deshabilitado manualmente por administración."
        };
    }

    if (targetNormalized === 'claude_personal') {
        return {
            immediate: true,
            available: true,
            reason: null
        };
    }
    
    // Si no es renovación, verificar el stock en el Excel
    // Si es renovación de un cupo ya asignado, el cliente ya posee su cuenta activa
    if (!isRenewal) {
        const hasStock = await checkSpreadsheetStock(platformName);
        if (!hasStock) {
            return {
                immediate: false,
                available: false,
                reason: "No hay cupos libres disponibles en este momento en el sistema para entrega automática."
            };
        }
    }
    
    // Si es renovación para planes 'extra' / 'netflix extra', el cupo ya existe y no requiere activación manual
    const isExtraPlan = normalizedQuery.includes('extra') || targetNormalized === 'netflix_extra';
    if (isRenewal && isExtraPlan) {
        return {
            immediate: true,
            available: true,
            reason: null
        };
    }

    // Si es cuenta nueva o plan familiar que requiere invitación, requiere activación manual
    const FAMILY_KEYWORDS = ['youtube', 'apple one', 'appleone', 'microsoft', 'google', 'spotify individual', 'spotify personal', 'spotify familiar', 'familiar', 'family', 'xbox', 'netflix extra', 'extra', 'individual', 'personal', 'correo propio', 'tu correo'];
    const isFamily = FAMILY_KEYWORDS.some(key => normalizedQuery.includes(key));
    if (isFamily) {
        return {
            immediate: false,
            available: true,
            reason: "Este tipo de plan requiere de una invitación o activación personalizada por un asesor."
        };
    }
    
    return {
        immediate: true,
        available: true,
        reason: null
    };
}

async function isPlatformAvailable(platformName, options = {}) {
    const res = await getPlatformAvailability(platformName, options);
    return res && res.available !== false;
}

function getActiveIncidentsText() {
    const config = getAvailabilityConfig();
    const incidents = [];
    for (const [platform, value] of Object.entries(config)) {
        if (!platform.includes('@') && value && value.incident && value.incident.trim() !== '') {
            incidents.push(`- **${platform}**: ${value.incident.trim()}`);
        }
    }
    if (incidents.length === 0) {
        return "";
    }
    return "\n⚠️ SITUACIÓN / INCIDENTES DE PLATAFORMAS EN ESTE MOMENTO:\n" + incidents.join("\n") + "\n(Informa amablemente al usuario sobre este incidente si pregunta por este servicio o tiene fallas relacionadas, para que esté al tanto y no se preocupe ni intente reiniciar o reclamar repetidamente. Pide su paciencia mientras se soluciona).";
}

function getSpecificAccountsIncidentsText(userAccounts) {
    if (!userAccounts || !Array.isArray(userAccounts) || userAccounts.length === 0) {
        return "";
    }
    const config = getAvailabilityConfig();
    const clientEmails = [];
    userAccounts.forEach(acc => {
        const email = String(acc.correo || acc.Correo || acc["E-mail"] || "");
        if (email.trim()) clientEmails.push(email.toLowerCase().trim());
        const customerMail = String(acc["customer mail"] || acc["Customer Mail"] || "");
        if (customerMail.trim()) clientEmails.push(customerMail.toLowerCase().trim());
    });

    const matchAlerts = [];
    for (const [key, value] of Object.entries(config)) {
        if (key.includes('@')) {
            const normalizedKey = key.toLowerCase().trim();
            if (clientEmails.includes(normalizedKey) && value && value.incident && value.incident.trim() !== '') {
                matchAlerts.push(`- **Cuenta (${key})**: ${value.incident.trim()}`);
            }
        }
    }

    if (matchAlerts.length === 0) {
        return "";
    }
    return "\n⚠️ SITUACIÓN / FALLA CON LA(S) CUENTA(S) DE ESTE CLIENTE:\n" + matchAlerts.join("\n") + "\n(IMPORTANTE: Explícale al cliente sobre este problema con su cuenta/correo específico para que esté enterado de la situación y no se desespere. Sé directo pero muy empático).";
}

module.exports = {
    getAvailabilityConfig,
    saveAvailabilityConfig,
    getPlatformAvailability,
    isPlatformAvailable,
    checkSpreadsheetStock,
    getActiveIncidentsText,
    getSpecificAccountsIncidentsText,
    normalizeStreamingName
};