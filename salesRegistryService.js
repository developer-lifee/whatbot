const { updateExcelData, fetchRawData } = require('./apiService');
const { getAvailabilityConfig, normalizeStreamingName } = require('./availabilityService');

function formatCurrency(amount) {
    if (amount === undefined || amount === null || amount === '') return '$';
    if (typeof amount === 'string') {
        const cleanStr = amount.trim();
        if (cleanStr.startsWith('$')) return cleanStr;
        const num = parseFloat(cleanStr.replace(/[^0-9.-]+/g, ''));
        if (!isNaN(num)) {
            return `$${Math.round(num).toLocaleString('es-CO')}`;
        }
        return `$${cleanStr}`;
    }
    const num = Number(amount);
    if (!isNaN(num)) {
        return `$${Math.round(num).toLocaleString('es-CO')}`;
    }
    return `$${amount}`;
}

function getLevenshteinDistance(a, b) {
    if (a.length === 0) return b.length;
    if (b.length === 0) return a.length;
    const matrix = [];
    for (let i = 0; i <= b.length; i++) matrix[i] = [i];
    for (let j = 0; j <= a.length; j++) matrix[0][j] = j;
    for (let i = 1; i <= b.length; i++) {
        for (let j = 1; j <= a.length; j++) {
            if (b.charAt(i - 1) === a.charAt(j - 1)) {
                matrix[i][j] = matrix[i - 1][j - 1];
            } else {
                matrix[i][j] = Math.min(
                    matrix[i - 1][j - 1] + 1, // substitution
                    matrix[i][j - 1] + 1,     // insertion
                    matrix[i - 1][j + 1]      // deletion
                );
            }
        }
    }
    return matrix[b.length][a.length];
}

const FAMILY_KEYWORDS = ['youtube', 'apple one', 'appleone', 'microsoft', 'google', 'spotify individual', 'spotify personal', 'spotify familiar', 'familiar', 'family', 'xbox', 'netflix extra', 'extra', 'individual', 'personal', 'correo propio', 'tu correo'];

function isSamePlatformFamily(name1, name2) {
    if (!name1 || !name2) return false;
    const n1 = normalizeStreamingName(name1);
    const n2 = normalizeStreamingName(name2);

    // REGLA CRÍTICA 1: Cuentas OWNER / PROPORCIONADO no deben emparejarse con cuentas PERSONAL / INDIVIDUAL / FAMILIAR
    const isOwner1 = n1.includes('owner') || name1.toLowerCase().includes('owner') || name1.toLowerCase().includes('proporcionado');
    const isOwner2 = n2.includes('owner') || name2.toLowerCase().includes('owner') || name2.toLowerCase().includes('proporcionado');
    if (isOwner1 !== isOwner2) return false;

    // REGLA CRÍTICA 2: Planes PLATINO / PLATINUM no deben emparejarse con planes ESTÁNDAR / NORMALES
    const isPlatino1 = n1.includes('platino') || name1.toLowerCase().includes('platino') || name1.toLowerCase().includes('platinum');
    const isPlatino2 = n2.includes('platino') || name2.toLowerCase().includes('platino') || name2.toLowerCase().includes('platinum');
    if (isPlatino1 !== isPlatino2) return false;

    // REGLA CRÍTICA 3: Cuentas EXTRA no deben emparejarse con cuentas normales
    const isExtra1 = n1.includes('extra') || name1.toLowerCase().includes('extra');
    const isExtra2 = n2.includes('extra') || name2.toLowerCase().includes('extra');
    if (isExtra1 !== isExtra2) return false;

    // REGLA CRÍTICA 5: Compartida vs Personal/Correo Propio/Familiar NUNCA deben mezclarse
    const low1 = name1.toLowerCase();
    const low2 = name2.toLowerCase();
    const isCompartida1 = n1.includes('compartida') || low1.includes('compartida') || low1.includes('nuestro correo');
    const isCompartida2 = n2.includes('compartida') || low2.includes('compartida') || low2.includes('nuestro correo');
    if (isCompartida1 !== isCompartida2) {
        return false;
    }

    // REGLA CRÍTICA GEMINI ULTRA vs NORMAL: Ultra y Estándar NUNCA deben mezclarse
    const isUltra1 = n1.includes('ultra') || low1.includes('ultra');
    const isUltra2 = n2.includes('ultra') || low2.includes('ultra');
    if (isUltra1 !== isUltra2) {
        return false;
    }

    // REGLA CRÍTICA PLATZI: 'platzi' (Trimestral Personal) y 'platzi_compartida' NUNCA deben mezclarse
    if ((n1.startsWith('platzi') || n2.startsWith('platzi')) && n1 !== n2) {
        return false;
    }

    // REGLA CRÍTICA 6: ChatGPT Plus (4x a 6x) / Alta Capacidad NUNCA debe cruzarse con ChatGPT Estándar / Normal
    const isGptHigh1 = n1.includes('4x') || n1.includes('6x') || name1.toLowerCase().includes('4x') || name1.toLowerCase().includes('6x');
    const isGptHigh2 = n2.includes('4x') || n2.includes('6x') || name2.toLowerCase().includes('4x') || name2.toLowerCase().includes('6x');
    if (isGptHigh1 !== isGptHigh2) {
        return false;
    }

    if (n1 === n2) return true;

    // REGLA CRÍTICA CLAUDE: Los tiers de Claude (Pro, Pro x2, Max, Max x5) NUNCA deben mezclarse entre sí
    const isClaude1 = n1.startsWith('claude');
    const isClaude2 = n2.startsWith('claude');
    if (isClaude1 || isClaude2) {
        if (!isClaude1 || !isClaude2) return false;
        // Solo pueden coincidir si el tier normalizado es exactamente idéntico
        return n1 === n2;
    }

    // Equivalencias directas de alias
    if ((n1 === 'disney' && n2 === 'disney_premium') || (n1 === 'disney_premium' && n2 === 'disney')) return true;
    if ((n1 === 'appleone' && n2 === 'apple_one') || (n1 === 'apple_one' && n2 === 'appleone')) return true;
    if ((n1 === 'crunchyroll' && n2 === 'crunchy_roll') || (n1 === 'crunchy_roll' && n2 === 'crunchyroll')) return true;

    // REGLA CRÍTICA 4: Tiers específicos que NO deben cruzarse con planes estándar
    const specificTiers = ['hbo_platino', 'netflix_extra', 'spotify_owner', 'youtube_owner', 'appletv', 'appleone'];
    if (specificTiers.includes(n1) || specificTiers.includes(n2)) {
        return false;
    }

    const mainRoots = ['gemini', 'apple', 'youtube', 'spotify', 'disney', 'hbo', 'netflix', 'microsoft', 'office', 'prime', 'vix', 'crunchyroll', 'crunchy', 'chatgpt', 'gpt', 'paramount'];
    for (const root of mainRoots) {
        let normalizedN1 = n1.replace(/chatgpt|chat gpt/g, 'gpt');
        let normalizedN2 = n2.replace(/chatgpt|chat gpt/g, 'gpt');
        if (normalizedN1.includes(root) && normalizedN2.includes(root)) {
            return true;
        }
    }

    return false;
}

/**
 * Calcula la fecha del próximo pago sumando los meses correspondientes.
 * @param {string} subscriptionType - 'mensual', 'semestral', 'anual'
 * @param {number} overrideMonths - Opcional, cantidad de meses a sumar
 * @param {string|Date} baseDate - Opcional, fecha base desde la cual sumar (ej: vencimiento anterior)
 * @returns {string} Fecha en formato YYYY-MM-DD
 */
function calculateNextPaymentDate(subscriptionType, overrideMonths = null, baseDate = null, fixedBillingDay = null) {
    let now = new Date();

    if (baseDate) {
        const { getJsDateFromExcel } = require('./apiService');
        const parsedBase = (baseDate instanceof Date) ? baseDate : getJsDateFromExcel(baseDate);

        if (parsedBase && !isNaN(parsedBase.getTime())) {
            // Mantener siempre el ciclo original para prorratear/descontar cualquier día de retraso (incluso >= 15 días),
            // protegiendo solo contra fechas corruptas de años anteriores (> 90 días).
            const diffDays = (new Date() - parsedBase) / (1000 * 60 * 60 * 24);
            if (diffDays < 90) {
                now = new Date(parsedBase.getTime());
            }
        }
    }

    let monthsToAdd = 1;
    if (overrideMonths) {
        monthsToAdd = overrideMonths;
    } else {
        if (subscriptionType === 'trimestral') monthsToAdd = 3;
        else if (subscriptionType === 'semestral') monthsToAdd = 6;
        else if (subscriptionType === 'anual') monthsToAdd = 12;
    }

    now.setMonth(now.getMonth() + monthsToAdd);

    const day = String(now.getDate()).padStart(2, '0');
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const year = now.getFullYear();

    const baseIso = `${year}-${month}-${day}`;
    if (fixedBillingDay) {
        const { applyFixedBillingDay } = require('./customBillingService');
        return applyFixedBillingDay(baseIso, fixedBillingDay);
    }
    return baseIso;
}

/**
 * Formatea un número de teléfono al estilo Sheerit: "57 3XX XXXXXXX"
 * Asegura un espacio después del indicativo 57 para evitar formatos feos en Excel.
 */
function formatWhatsAppNumber(phone) {
    const clean = phone.replace(/\D/g, '');
    if (clean.startsWith('57') && clean.length === 12) {
        return `57 ${clean.slice(2, 5)} ${clean.slice(5)}`;
    }
    if (clean.length === 10 && clean.startsWith('3')) {
        return `57 ${clean.slice(0, 3)} ${clean.slice(3)}`;
    }
    return clean;
}

/**
 * Intenta convertir una cadena de fecha (DD/MM/YYYY o similar) a objeto Date.
 */
function parseExcelDate(dateStr) {
    if (!dateStr || dateStr.toString().trim() === "") return null;
    try {
        const parts = dateStr.toString().split('/');
        if (parts.length === 3) {
            // Asumimos DD/MM/YYYY
            return new Date(parts[2], parts[1] - 1, parts[0]);
        }
        return new Date(dateStr);
    } catch (e) {
        return null;
    }
}

const KNOWN_NETFLIX_ISPS = ['claro', 'movistar', 'tigo', 'etb', 'wom', 'somos', 'starlink', 'une', 'directv', 'hv', 'netpais', 'win', 'celernet', 'cablemas', 'legon', 'fibramax', 'hvtv', 'telebucaramanga', 'metrotel', 'emcali'];

function normalizeIspText(text) {
    return String(text || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function parseNetflixIspTokens(rawText) {
    const normalized = normalizeIspText(rawText);
    if (!normalized || /^ip\b/.test(normalized)) {
        return { isps: [], locations: [] };
    }
    const words = normalized.split(/\s+/).filter(Boolean);
    const isps = [];
    const locations = [];
    const ignored = new Set(['ip', 'de', 'del', 'la', 'el', 'en', 'con', 'por', 'internet', 'fibra', 'hogar']);
    for (const w of words) {
        if (KNOWN_NETFLIX_ISPS.includes(w)) {
            if (!isps.includes(w)) isps.push(w);
        } else if (w.length >= 3 && !/^\d+$/.test(w) && !ignored.has(w)) {
            if (!locations.includes(w)) locations.push(w);
        }
    }
    return { isps, locations };
}

function scoreNetflixAccountByIsp(accountRows, targetTokens) {
    if (!targetTokens || (targetTokens.isps.length === 0 && targetTokens.locations.length === 0)) return 0;
    let score = 0;
    for (const r of accountRows) {
        const rWhatsapp = (r.whatsapp || '').toString().trim();
        const rNombre = (r.Nombre || r.nombre || '').toString().trim();
        const isOccupied = rWhatsapp !== '' || (rNombre !== '' && rNombre.toLowerCase() !== 'libre');
        if (!isOccupied) continue;

        const rawOp = (r['operador '] || r.operador || r.Operador || '').toString().trim();
        if (!rawOp) continue;
        const rowTokens = parseNetflixIspTokens(rawOp);
        if (rowTokens.isps.length === 0 && rowTokens.locations.length === 0) continue;

        const hasIspMatch = targetTokens.isps.some(isp => rowTokens.isps.includes(isp));
        const hasLocMatch = targetTokens.locations.some(loc => rowTokens.locations.includes(loc));

        if (hasIspMatch && hasLocMatch) {
            score += 10;
        } else if (hasIspMatch) {
            score += 5;
        } else if (hasLocMatch) {
            score += 3;
        } else if (targetTokens.isps.length > 0 && rowTokens.isps.length > 0) {
            score -= 2;
        }
    }
    return score;
}

/**
 * Busca un cupo disponible para una plataforma específica.
 * Un cupo es "disponible" si la plataforma coincide y el campo 'whatsapp' o 'Nombre' está vacío.
 */
function findAvailableSlot(platformName, allRows, targetEmail = null, options = {}) {
    const config = getAvailabilityConfig();
    const cleanTargetEmail = targetEmail ? targetEmail.toString().toLowerCase().trim() : null;
    const allowManualImmediate = Boolean(options && options.allowManualImmediate);
    const targetIspRaw = (options && options.netflixIsp) ? String(options.netflixIsp).trim() : '';
    const useNetflixIspScoring = Boolean(!cleanTargetEmail && normalizeStreamingName(platformName) === 'netflix' && targetIspRaw);
    const targetIspTokens = useNetflixIspScoring ? parseNetflixIspTokens(targetIspRaw) : { isps: [], locations: [] };
    const { getJsDateFromExcel } = require('./apiService');
    const bogotaToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());

    const candidates = [];

    for (let i = 0; i < allRows.length; i++) {
        const row = allRows[i];
        const rawRowStreaming = (row.Streaming || row.Plataforma || row.streaming || "").toString().trim();
        const rowStreaming = normalizeStreamingName(rawRowStreaming);

        if (!rowStreaming) continue;

        // Si la plataforma coincide respetando reglas estrictas de tiers/compartida
        if (isSamePlatformFamily(rawRowStreaming, platformName)) {
            const email = (row.correo || row.Correo || "").toString().toLowerCase().trim();
            if (cleanTargetEmail && email !== cleanTargetEmail) {
                continue;
            }
            if (!allowManualImmediate && email && config[email] && config[email].immediate === false) {
                continue;
            }

            const whatsapp = (row.whatsapp || "").toString().trim();
            const nombre = (row.Nombre || row.nombre || "").toString().trim();

            // Solo usamos filas que están vacías o marcadas como 'libre' (STOCK real)
            if (!whatsapp && (!nombre || nombre.toLowerCase() === 'libre')) {
                // VERIFICACIÓN ESTRICTA CONTRA SOBREVENTA:
                // Si la fila tiene correo, verificar que esa cuenta NO haya alcanzado el número máximo de perfiles ocupados
                let ispScore = 0;
                if (email) {
                    const accountRows = allRows.filter(r => {
                        const rEmail = (r.correo || r.Correo || "").toString().toLowerCase().trim();
                        const rStreaming = normalizeStreamingName(r.Streaming || r.Plataforma);
                        return rEmail === email && rStreaming === rowStreaming;
                    });
                    const occupiedInAccount = accountRows.filter(r => {
                        const rWhatsapp = (r.whatsapp || "").toString().trim();
                        const rNombre = (r.Nombre || "").toString().trim();
                        return rWhatsapp !== "" || (rNombre !== "" && rNombre.toLowerCase() !== 'libre');
                    }).length;

                    let maxProfiles = 5;
                    if (rowStreaming.includes('disney')) maxProfiles = 7;
                    else if (rowStreaming.includes('prime') || rowStreaming.includes('amazon') || rowStreaming.includes('paramount') || rowStreaming.includes('vix') || rowStreaming.includes('hbo') || rowStreaming.includes('max') || rowStreaming.includes('spotify') || rowStreaming.includes('apple') || rowStreaming.includes('platzi')) maxProfiles = 6;
                    else if (rowStreaming.includes('crunchy')) maxProfiles = 4;
                    else if (rowStreaming.includes('extra')) maxProfiles = 1;

                    const effectiveMax = Math.max(maxProfiles, accountRows.length);
                    if (occupiedInAccount >= effectiveMax) {
                        console.warn(`[Sales Registry Anti-Sobreventa] ⚠️ Cuenta ${email} (${rowStreaming}) ya tiene ${occupiedInAccount}/${effectiveMax} cupos ocupados. Omitiendo fila vacía para evitar sobreventa.`);
                        continue;
                    }
                    if (useNetflixIspScoring) {
                        ispScore = scoreNetflixAccountByIsp(accountRows, targetIspTokens);
                    }
                }

                // Evaluar vigencia para priorizar cuentas vigentes sobre sin fecha o vencidas
                const rawExp = row.vencimiento ?? row.fechaCuenta ?? row.Columna4 ?? '';
                let expRank = 1; // 0 = vigente, 1 = sin fecha, 2 = vencida
                if (rawExp !== '' && rawExp !== null && rawExp !== undefined) {
                    const parsed = (rawExp instanceof Date) ? rawExp : getJsDateFromExcel(rawExp);
                    let expStr = '';
                    if (parsed && !isNaN(parsed.getTime())) {
                        expStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(parsed);
                    } else if (/^\d{4}-\d{2}-\d{2}$/.test(String(rawExp).trim())) {
                        expStr = String(rawExp).trim();
                    }
                    if (expStr) {
                        expRank = expStr >= bogotaToday ? 0 : 2;
                    }
                }

                const realRowNumber = Number(row._rowNumber || row.rowNumber) || (i + 2);
                const candidate = { rowData: row, index: realRowNumber, expRank, ispScore };
                if (expRank === 0 && !useNetflixIspScoring) {
                    const candidateStreaming = (candidate.rowData.Streaming || candidate.rowData.Plataforma || candidate.rowData.streaming || "").toString().trim();
                    if (!isSamePlatformFamily(candidateStreaming, platformName)) continue;
                    return { rowData: candidate.rowData, index: candidate.index };
                }
                candidates.push(candidate);
            }
        }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
        if (useNetflixIspScoring) {
            const aExpired = a.expRank === 2 ? 1 : 0;
            const bExpired = b.expRank === 2 ? 1 : 0;
            if (aExpired !== bExpired) return aExpired - bExpired;
            const aHasPositiveIsp = a.ispScore > 0 ? 1 : 0;
            const bHasPositiveIsp = b.ispScore > 0 ? 1 : 0;
            if (aHasPositiveIsp !== bHasPositiveIsp) return bHasPositiveIsp - aHasPositiveIsp;
        }
        return (a.expRank - b.expRank) || (b.ispScore - a.ispScore) || (a.index - b.index);
    });
    const selected = candidates[0];
    const selectedStreaming = (selected.rowData.Streaming || selected.rowData.Plataforma || selected.rowData.streaming || "").toString().trim();
    if (!isSamePlatformFamily(selectedStreaming, platformName)) {
        console.error(`[Sales Registry] ⛔ Bloqueado retorno de fila ${selected.index}: plataforma "${selectedStreaming}" no coincide con "${platformName}".`);
        return null;
    }
    if (useNetflixIspScoring) {
        console.log(`[Sales Registry Netflix ISP] 🎯 Asignando fila ${selected.index} (${selected.rowData.correo || 'sin correo'}) para "${targetIspRaw}" (expRank=${selected.expRank}, ispScore=${selected.ispScore}).`);
    }
    return { rowData: selected.rowData, index: selected.index };
}

/**
 * Registra una venta intentando llenar cupos existentes.
 */
async function recordNewSale(userId, userState, paymentMethod, overrideMonths = null, client = null) {
    const months = overrideMonths || userState.durationMonths || null;
    const activeClient = client || (typeof global !== 'undefined' ? global.client : null);
    console.log(`[Sales Registry] Procesando registro inteligente para ${userId} (${months || 'auto'} meses)...`);

    try {
        const items = userState.items || [];
        const subscriptionType = userState.subscriptionType || 'mensual';

        // 1. Resolver Teléfono Real (evitando guardar LIDs de 15 dígitos en Excel)
        const cleanDigits = userId.replace(/\D/g, '');
        const isLid = userId.includes('@lid') || (!cleanDigits.startsWith('57') && cleanDigits.length > 10) || cleanDigits.length > 12;
        let realPhone = userState.realPhone || null;
        let resolvedName = userState.nombre || null;

        const botNum = (activeClient && activeClient.info && activeClient.info.wid) ? activeClient.info.wid.user : '3118587974';
        const isBotNumber = (n) => {
            if (!n) return true;
            const c = String(n).replace(/\D/g, '');
            return c.includes('3118587974') || (botNum && c.includes(botNum));
        };

        if (isLid && !realPhone) {
            // A. Buscar en tabla chats
            try {
                const { pool } = require('./database');
                const [chatRows] = await pool.query(
                    'SELECT customer_phone FROM chats WHERE (chat_id = ? OR chat_id LIKE ?) AND customer_phone IS NOT NULL LIMIT 1',
                    [userId, `%${cleanDigits}%`]
                );
                if (chatRows.length > 0 && chatRows[0].customer_phone) {
                    const cp = chatRows[0].customer_phone.replace(/\D/g, '');
                    if (cp && cp.length >= 7 && cp.length <= 12 && cp !== cleanDigits && !isBotNumber(cp)) {
                        realPhone = cp;
                    }
                }
            } catch (e) { }

            // B. Buscar vía Puppeteer / WhatsApp Web Contact
            if (!realPhone && activeClient && activeClient.info) {
                try {
                    const contact = await Promise.race([
                        activeClient.getContactById(userId),
                        new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), 1200))
                    ]).catch(() => null);

                    if (contact) {
                        if (!resolvedName || resolvedName === 'Cliente WhatsApp' || resolvedName === 'Cliente') {
                            resolvedName = contact.name || contact.pushname || resolvedName;
                        }
                        if (contact.number) {
                            const cleanCNum = String(contact.number).replace(/\D/g, '');
                            if (cleanCNum.length >= 7 && cleanCNum.length <= 12 && cleanCNum !== cleanDigits && !isBotNumber(cleanCNum)) {
                                realPhone = cleanCNum;
                            }
                        }
                        if (!realPhone && typeof contact.getFormattedNumber === 'function') {
                            try {
                                const formatted = await contact.getFormattedNumber();
                                const cleanFNum = String(formatted).replace(/\D/g, '');
                                if (cleanFNum.length >= 7 && cleanFNum.length <= 12 && cleanFNum !== cleanDigits && !isBotNumber(cleanFNum)) {
                                    realPhone = cleanFNum;
                                }
                            } catch (e) { }
                        }
                    }
                } catch (e) { }
            }

            // C. Si tenemos pupPage, buscar en Store.Contact y Store.Lid
            if (!realPhone && activeClient && activeClient.pupPage) {
                try {
                    const storeInfo = await activeClient.pupPage.evaluate((targetId, cleanD) => {
                        if (!window.Store || !window.Store.Contact) return null;
                        const c = window.Store.Contact.get(targetId) || 
                                  (window.Store.Contact._models && window.Store.Contact._models.find(m => (m.id && (m.id.user === cleanD || m.id._serialized === targetId)) || (m.lid && m.lid.user === cleanD)));
                        if (!c) return null;
                        let pn = '';
                        if (c.phoneNumber) pn = typeof c.phoneNumber === 'object' ? (c.phoneNumber.user || c.phoneNumber._serialized) : c.phoneNumber;
                        else if (c.pn) pn = typeof c.pn === 'object' ? (c.pn.user || c.pn._serialized) : c.pn;
                        else if (c.number) pn = c.number;
                        else if (c.formattedNumber) pn = c.formattedNumber;
                        else if (c.userid && !String(c.userid).includes('lid') && String(c.userid).length <= 12) pn = c.userid;
                        
                        if (!pn && window.Store.Lid && typeof window.Store.Lid.getPhoneNumber === 'function') {
                            try {
                                const resL = window.Store.Lid.getPhoneNumber(c.lid || c.id);
                                if (resL) pn = typeof resL === 'object' ? (resL.user || resL._serialized) : resL;
                            } catch(e) {}
                        }
                        return { name: c.name || c.pushname || '', pn: String(pn || '') };
                    }, userId, cleanDigits).catch(() => null);

                    if (storeInfo) {
                        if (storeInfo.name && (!resolvedName || resolvedName === 'Cliente WhatsApp' || resolvedName === 'Cliente')) {
                            resolvedName = storeInfo.name;
                        }
                        if (storeInfo.pn) {
                            const cleanP = storeInfo.pn.replace(/\D/g, '');
                            if (cleanP.length >= 7 && cleanP.length <= 12 && cleanP !== cleanDigits && !isBotNumber(cleanP)) {
                                realPhone = cleanP;
                            }
                        }
                    }
                } catch (e) { }
            }

            // D. Fallback adicional con getContactLidAndPhone de whatsapp-web.js
            if (!realPhone && activeClient && typeof activeClient.getContactLidAndPhone === 'function') {
                try {
                    const lidRes = await Promise.race([
                        activeClient.getContactLidAndPhone([userId]),
                        new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), 1500))
                    ]).catch(() => null);
                    const entry = Array.isArray(lidRes) ? lidRes[0] : null;
                    const rawPn = entry && (entry.pn || entry.phoneNumber || entry.number || '');
                    const cleanPn = String(rawPn).replace(/\D/g, '');
                    if (cleanPn.length >= 7 && cleanPn.length <= 12 && cleanPn !== cleanDigits && !isBotNumber(cleanPn)) {
                        realPhone = cleanPn;
                    }
                } catch (e) { }
            }

            // Persistir teléfono real resuelto en tabla chats
            if (realPhone) {
                try {
                    const { pool } = require('./database');
                    await pool.query(
                        'UPDATE chats SET customer_phone = ? WHERE chat_id = ? AND (customer_phone IS NULL OR customer_phone = "")',
                        [realPhone, userId]
                    );
                } catch (e) { }
            }
        }

        if (isBotNumber(realPhone)) {
            realPhone = null;
        }

        const phoneToUse = realPhone || cleanDigits;
        if (realPhone) {
            userState.realPhone = realPhone;
        }

        // 2. Resolver Nombre Real (evitando nombres compuestos solo por emojis o símbolos)
        const hasReadableChars = (val) => Boolean(val && /[a-zA-Z0-9áéíóúÁÉÍÓÚñÑ]/.test(String(val)));
        let name = resolvedName || userState.nombre || userState.pushname;
        if (!name || name === "Cliente WhatsApp" || name === "Cliente" || !hasReadableChars(name)) {
            const fallbackLabel = (isLid && !realPhone)
                ? `Cliente sin nombre (LID ${cleanDigits.slice(-4)})`
                : "Cliente WhatsApp";
            try {
                const { searchContactByPhone } = require('./googleContactsService');
                const contactName = await searchContactByPhone(phoneToUse);
                if (contactName && hasReadableChars(contactName)) {
                    name = contactName;
                } else if (hasReadableChars(userState.pushname)) {
                    name = userState.pushname;
                } else {
                    name = fallbackLabel;
                }
            } catch (e) {
                name = hasReadableChars(userState.pushname) ? userState.pushname : fallbackLabel;
            }
        }

        console.log(`[Sales Registry] Nombre resuelto para el registro: ${name} (Tel: ${phoneToUse})`);
        const phone = phoneToUse;
        const formattedPhone = formatWhatsAppNumber(phone);

        // Obtener todos los datos crudos para buscar cupos o validar nombres reales en filas de Excel
        const allRows = await fetchRawData();

        const phoneDigitsForCount = (phone || "").toString().replace(/\D/g, '');
        const phoneLast10ForCount = phoneDigitsForCount.length >= 10 ? phoneDigitsForCount.slice(-10) : phoneDigitsForCount;
        const clientActiveAccountsCount = (phoneLast10ForCount && phoneLast10ForCount.length >= 7)
            ? allRows.filter(r => {
                const st = (r.Streaming || r.Plataforma || "").toString().trim();
                if (!st) return false;
                const rPhone = (r.numero || r.Numero || "").toString().replace(/\D/g, '');
                const rWa = (r.whatsapp || "").toString().replace(/\D/g, '');
                return (rPhone && rPhone.includes(phoneLast10ForCount)) || (rWa && rWa.includes(phoneLast10ForCount));
            }).length
            : 0;
        const hasExplicitDuration = Boolean(
            (overrideMonths && Number(overrideMonths) > 1) ||
            (userState.durationMonths && Number(userState.durationMonths) > 1) ||
            userState.customExpirationDate
        );

        // VALIDACIÓN DE SEGURIDAD / DISCREPANCIA:
        // Si el cliente tiene cuentas activas y el pago coincide exactamente con un plan individual distinto,
        // o si se detecta ambigüedad en los ítems a procesar, transferir a validación manual.
        if (userState.ambiguousPayment || userState.requiresManualValidation) {
            console.warn(`[Sales Registry] ⚠️ Discrepancia o ambigüedad detectada para ${phone}. Requiere validación manual.`);
            return [{
                name: items.map(i => i.Streaming || (i.platform ? i.platform.name : '') || i.name).filter(Boolean).join(', ') || 'Plan no especificado',
                status: 'manual_validation_required',
                reason: userState.ambiguityReason || 'Discrepancia entre cuenta registrada y monto pagado'
            }];
        }

        const expandedItems = [];
        for (const item of items) {
            let pName = (item.Streaming || (item.platform ? item.platform.name : "") || item.name || "");
            const cleanStr = pName.replace(/^combo\s*\([^)]*\)\s*:\s*/i, '').replace(/^combo\s*:\s*/i, '');
            if (cleanStr.includes(',') || cleanStr.includes(' + ')) {
                const parts = cleanStr.split(/,|\s\+\s/);
                for (const part of parts) {
                    const trimmed = part.replace(/-\s*suscripci[oó]n/i, '').trim();
                    if (trimmed) {
                        expandedItems.push({ ...item, platform: { name: trimmed }, Streaming: trimmed, name: trimmed, chosenPlan: null, plan: null });
                    }
                }
            } else {
                expandedItems.push(item);
            }
        }

        // Respaldo inteligente para pagos de Claude Personal (Prueba 48h $4k y Plan $60k) fuera del carrito
        // Ej: cliente preguntó en chat libre, pidió la Llave Bre-V y envió comprobante sin pasar por menú "1".
        if (expandedItems.length === 0) {
            const paidAmt = Number(userState.total || userState.checkAmount || userState.ocrAmount || 0);
            const isDemoAmt = paidAmt >= 3500 && paidAmt <= 4500;
            const isFullAmt = paidAmt >= 58000 && paidAmt <= 62000;
            if (isDemoAmt || isFullAmt) {
                try {
                    const { pool } = require('./database');
                    const p10 = String(phone || userId || '').replace(/\D/g, '').slice(-10);
                    const targetJid = String(userId || '').includes('@') ? String(userId) : '';
                    const [recentMsgs] = await pool.query(
                        `SELECT body FROM messages
                         WHERE ((? <> '' AND chat_id = ?) OR (? <> '' AND chat_id LIKE ?))
                           AND created_at >= NOW() - INTERVAL 24 HOUR
                         ORDER BY id DESC LIMIT 12`,
                        [targetJid, targetJid, p10, `%${p10}%`]
                    );
                    const recentText = (recentMsgs || []).map(m => String(m.body || '')).join(' \n ').toLowerCase();
                    if (isDemoAmt && /claude/.test(recentText) && /(prueba|demo|48\s*h|48\s*hora|4\.?000|4k)/.test(recentText)) {
                        console.log(`[Sales Registry] 🎁 Recuperado ítem Claude Personal Prueba 48h ($${paidAmt}) desde historial de chat para ${userId}.`);
                        expandedItems.push({
                            name: 'Claude Personal Prueba 48h',
                            Streaming: 'Claude Personal',
                            chosenPlan: 'Prueba 48h',
                            price: paidAmt,
                            months: 1
                        });
                    } else if (isFullAmt && /claude/.test(recentText) && /(personal|privad|espacio|workspace|60\.?000|60k)/.test(recentText)) {
                        console.log(`[Sales Registry] 🚀 Recuperado ítem Claude Personal 60K ($${paidAmt}) desde historial de chat para ${userId}.`);
                        expandedItems.push({
                            name: 'Claude Personal',
                            Streaming: 'Claude Personal',
                            chosenPlan: 'Personal 60K',
                            price: paidAmt,
                            months: 1
                        });
                    }
                } catch (recovErr) {
                    console.warn('[Sales Registry] Error recuperando intención Claude Personal desde chat:', recovErr.message);
                }
            }
        }

        const results = [];
        for (const item of expandedItems) {
            const rawPlan = item.chosenPlan || item.plan;
            const rawPlanText = typeof rawPlan === 'string'
                ? rawPlan
                : (rawPlan && typeof rawPlan === 'object'
                    ? (typeof rawPlan.name === 'string' ? rawPlan.name : (typeof rawPlan.label === 'string' ? rawPlan.label : ''))
                    : '');
            const planName = rawPlanText.trim();
            let platformName = (item.Streaming || (item.platform ? item.platform.name : "") || item.name || "").toString().trim();
            
            // Si hay un plan específico (como Platino, Extra, Claude X2/X5, Apple One/TV, etc.), lo concatenamos para la búsqueda exacta en Excel
            if (planName && !/^\d+\s*mes(es)?$/i.test(planName) && platformName) {
                platformName = `${platformName} ${planName}`;
            } else if (planName && !platformName) {
                platformName = planName;
            }
            let lowerName = platformName.toLowerCase();

            // Determinar duración y tipo de suscripción para el ítem (ej: Platzi Trimestral Personal = 3 meses, Platzi Compartida = 1 mes / $20.000)
            let itemSubscriptionType = subscriptionType;
            let itemMonths = months;
            const itemPriceNum = Number(item.price || (item.chosenPlan && item.chosenPlan.price) || (item.platform && item.platform.price) || 0);
            const totalPaidNum = Number(userState.total || 0);
            const effectivePlatziPrice = itemPriceNum > 0 ? itemPriceNum : (expandedItems.length === 1 ? totalPaidNum : 0);
            const isPlatziCompartidaByPrice = lowerName.includes('platzi') && (
                lowerName.includes('compartida') ||
                planName.toLowerCase().includes('compartida') ||
                (effectivePlatziPrice > 0 && Math.abs(effectivePlatziPrice - 20000) <= 1000 && itemSubscriptionType === 'mensual' && (!itemMonths || itemMonths === 1))
            );
            if (isPlatziCompartidaByPrice && !lowerName.includes('compartida')) {
                platformName = 'PLATZI COMPARTIDA';
                lowerName = platformName.toLowerCase();
            }
            const isPlatziPersonal = !isPlatziCompartidaByPrice && (
                (lowerName.includes('platzi') && !lowerName.includes('compartida')) ||
                planName.toLowerCase().includes('trimestral') ||
                itemPriceNum === 150000
            );
            if (isPlatziPersonal && (!itemMonths || itemMonths === 1) && itemSubscriptionType === 'mensual') {
                itemSubscriptionType = 'trimestral';
                itemMonths = 3;
            }

            // 0. CASO CLAUDE PERSONAL (ESPACIO PRIVADO - sheerit.co/claude): Provisión automática en MariaDB
            // Evaluar también totalPaidNum / checkAmount cuando expandedItems.length === 1 (ej. comprobante $60.000
            // sin item.price explícito) para evitar entregar por error credenciales compartidas de CLAUDE PRO.
            const effectiveClaudePrice = itemPriceNum > 0
                ? itemPriceNum
                : (expandedItems.length === 1 ? (totalPaidNum || Number(userState.checkAmount || userState.ocrAmount || 0)) : 0);
            const isExplicitSharedHighClaude = lowerName.includes('max') || lowerName.includes('x5') || lowerName.includes('5x') || lowerName.includes('ultra') || lowerName.includes('20x') || lowerName.includes('25x');
            const isClaudePersonalByPrice = !isExplicitSharedHighClaude && (
                (effectiveClaudePrice >= 58000 && effectiveClaudePrice <= 62000) ||
                (effectiveClaudePrice >= 3500 && effectiveClaudePrice <= 4500 && (lowerName.includes('prueba') || lowerName.includes('demo') || planName.toLowerCase().includes('prueba') || planName.toLowerCase().includes('demo')))
            );
            const isClaudePersonalItem = lowerName.includes('claude') && (
                lowerName.includes('personal') ||
                lowerName.includes('privad') ||
                lowerName.includes('espacio') ||
                lowerName.includes('workspace') ||
                planName.toLowerCase().includes('personal') ||
                planName.toLowerCase().includes('privad') ||
                planName.toLowerCase().includes('espacio') ||
                isClaudePersonalByPrice
            );

            if (isClaudePersonalItem) {
                const { provisionClaudeWorkspaceAccount } = require('./routes/claudeWorkspaceRoutes');
                const claudeMonths = Math.max(1, itemMonths || 1);
                const totalItemsCount = Math.max(1, expandedItems.length);
                let claudeTotalPrice = itemPriceNum > 0
                    ? itemPriceNum
                    : (Number(userState.total) > 0 ? Math.round(Number(userState.total) / totalItemsCount) : 60000 * claudeMonths);
                const claudeMonthlyUnit = Math.max(0, Math.round(claudeTotalPrice / claudeMonths));
                const isClaudeDemoOrder = (claudeTotalPrice >= 3000 && claudeTotalPrice <= 5000) || /demo|prueba/i.test(`${lowerName} ${planName}`);

                const provisioned = await provisionClaudeWorkspaceAccount({
                    phone,
                    displayName: name || userState.nombre || 'Cliente Sheerit',
                    months: claudeMonths,
                    monthlyPrice: claudeMonthlyUnit || 60000,
                    isDemo: isClaudeDemoOrder,
                    paymentMethod,
                    notes: `Auto ${isClaudeDemoOrder ? 'Demo 48h ' : ''}(${paymentMethod}): ${name}`,
                    createdBy: userState.isAdminPanelSale ? 'Admin Panel' : 'Bot Auto'
                });

                if (paymentMethod !== 'Bold Pagos' && !String(paymentMethod).toLowerCase().includes('bold') && claudeTotalPrice > 0) {
                    try {
                        const { addCashFlowEntry } = require('./accountingService');
                        await addCashFlowEntry('income', 'CLAUDE PERSONAL', claudeTotalPrice, `${provisioned.isRenewal ? 'Renovación' : 'Venta'} confirmada (${paymentMethod}): ${name}`, new Date(), true);
                    } catch (cashErr) {
                        console.warn('[Sales Registry] Error registrando flujo de caja Claude Personal:', cashErr.message);
                    }
                }

                try {
                    const { logValidatedPayment } = require('./paymentLogService');
                    await logValidatedPayment({
                        phone,
                        user_id: userId,
                        client_name: name,
                        payment_type: provisioned.isRenewal ? 'renewal' : 'new_sale',
                        platform: 'CLAUDE PERSONAL (ESPACIO PRIVADO)',
                        account_email: provisioned.username,
                        excel_row: null,
                        amount: claudeTotalPrice,
                        duration_months: claudeMonths,
                        payment_method: paymentMethod,
                        bank: userState.ocrBank || null,
                        destination_key: userState.ocrDestinationKey || null,
                        destination_name: userState.ocrDestinationName || null,
                        transaction_reference: userState.ocrReference || null,
                        receipt_date: userState.ocrReceiptDate || null,
                        gmail_match_id: userState.gmailMatchId || null,
                        new_expiration: provisioned.expiresIso,
                        auto_validated_by_key: !!userState.autoValidatedByKey,
                        details: userState.ocrExtractedDetails || `Claude Workspace ID #${provisioned.userId}`
                    });
                } catch (logErr) {
                    console.warn('[Sales Registry] Error registrando pago Claude Personal en validated_payments_log:', logErr.message);
                }

                results.push({
                    name: 'CLAUDE PERSONAL (ESPACIO PRIVADO)',
                    status: 'success',
                    type: provisioned.isRenewal ? 'renewal' : 'new_sale',
                    isRenewal: provisioned.isRenewal,
                    isClaudeWorkspace: true,
                    claudeUserId: provisioned.userId,
                    correo: provisioned.username,
                    contraseña: provisioned.password || '(Tu contraseña actual)',
                    accessUrl: provisioned.url,
                    vencimiento: provisioned.expiresIso
                });
                continue;
            }

            // 1. CASO RENOVACIÓN: Ya tenemos la fila
            const processedRowsInBatch = userState._processedRowsInBatch || (userState._processedRowsInBatch = new Set());
            let targetRow = null;
            let excelRow = null;
            const itemRow = item.rowNumber || item._rowNumber || item.index;
            if (userState.isRenewal && itemRow) {
                const tempRow = itemRow;
                const tempRowData = allRows.find(r => Number(r._rowNumber || r.rowNumber) === Number(tempRow)) || allRows[tempRow - 2];
                if (tempRowData) {
                    const rowPhone = (tempRowData.numero || tempRowData.Numero || "").toString().replace(/\D/g, '');
                    const whatsappVal = (tempRowData.whatsapp || "").toString().trim();
                    const whatsappDigits = whatsappVal.replace(/\D/g, '');
                    let isPhoneMatch = rowPhone && rowPhone.includes(phone.slice(-10));
                    if (!isPhoneMatch && whatsappDigits) {
                        isPhoneMatch = whatsappDigits.includes(phone.slice(-10));
                    }
                    
                    // Fallback para LIDs o teléfonos no resueltos: verificar coincidencia de nombre
                    if (!isPhoneMatch) {
                        const normalizeName = (s) => (s || "").toString().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, ' ').trim();
                        const clientName = normalizeName(userState.nombre || name);
                        const rowName = normalizeName(`${tempRowData.Nombre || ''} ${tempRowData.apellido || ''} ${tempRowData.whatsapp || ''}`);
                        const clientTokens = clientName.split(/\s+/).filter(t => t.length >= 3);
                        if (clientTokens.length >= 2 && clientTokens.every(t => rowName.includes(t))) {
                            isPhoneMatch = true;
                        } else if (clientTokens.length === 1 && rowName.includes(clientTokens[0])) {
                            isPhoneMatch = true;
                        }
                    }

                    if (isPhoneMatch) {
                        targetRow = tempRow;
                        excelRow = tempRowData;
                        // Si el cliente estaba en un LID y la fila de Excel tiene teléfono real, registrarlo
                        if (rowPhone && rowPhone.length >= 10 && (!userState.realPhone || userState.realPhone.includes('lid'))) {
                            userState.realPhone = rowPhone;
                            try {
                                const { pool } = require('./database');
                                pool.query('UPDATE chats SET customer_phone = ? WHERE chat_id = ?', [rowPhone, userId]).catch(() => null);
                            } catch (e) {}
                        }
                    } else {
                        console.log(`[Sales Registry] Advertencia: Desfase de fila detectado para ${platformName}. Fila sugerida ${tempRow} no coincide con el teléfono ${phone}. Buscando inteligentemente...`);
                    }
                }
            } else if (userState.isRenewal && !itemRow && platformName) {
                // Respaldo de renovación por teléfono y plataforma cuando falta itemRow
                const phoneDigits = (phone || "").toString().replace(/\D/g, '');
                const phoneLast10 = phoneDigits.length >= 10 ? phoneDigits.slice(-10) : phoneDigits;
                if (phoneLast10 && phoneLast10.length >= 7) {
                    const matchedByPhone = allRows.find(r => {
                        const rowNum = Number(r._rowNumber || r.rowNumber || (allRows.indexOf(r) + 2));
                        if (processedRowsInBatch.has(rowNum)) return false;
                        const rowStreaming = r.Streaming || r.Plataforma || '';
                        if (!rowStreaming) return false;
                        const rowPhone = (r.numero || r.Numero || "").toString().replace(/\D/g, '');
                        const whatsappDigits = (r.whatsapp || "").toString().replace(/\D/g, '');
                        const hasPhone = (rowPhone && rowPhone.includes(phoneLast10)) || (whatsappDigits && whatsappDigits.includes(phoneLast10));
                        if (!hasPhone) return false;
                        return isSamePlatformFamily(rowStreaming, platformName);
                    });
                    if (matchedByPhone) {
                        targetRow = matchedByPhone._rowNumber || (allRows.indexOf(matchedByPhone) + 2);
                        excelRow = matchedByPhone;
                        console.log(`[Sales Registry] Respaldo de renovación: Fila ${targetRow} resuelta por teléfono/plataforma (${matchedByPhone.Streaming || platformName}) para ${phone}.`);
                    }
                }
            }

            if (targetRow && excelRow) {
                processedRowsInBatch.add(Number(targetRow));
                const baseDate = item.deben || excelRow.deben || excelRow.Deben || null;
                const realStreamingName = excelRow.Streaming || excelRow.Plataforma || platformName;
                let fixedDay = null;
                try {
                    const { getCustomBillingRulesByPhone, findMatchingCustomRule } = require('./customBillingService');
                    const cRules = await getCustomBillingRulesByPhone(phone);
                    const mRule = findMatchingCustomRule(cRules, realStreamingName);
                    if (mRule && mRule.fixed_billing_day) fixedDay = mRule.fixed_billing_day;
                } catch (_) {}

                // Respaldo de duración multimensual: si itemMonths es null o 1 pero userState.total supera claramente el precio mensual de la fila, derivar meses proporcionales
                let blockedMultiMonthAmbiguity = false;
                if ((!itemMonths || itemMonths === 1) && Number(userState.total) > 0) {
                    try {
                        const { getPlatformPriceFromExcel } = require('./billingService');
                        const { getPlatformKnowledge } = require('./apiService');
                        const plats = await getPlatformKnowledge().catch(() => []);
                        const catalogUnit = Number(getPlatformPriceFromExcel(excelRow, plats)) || 0;
                        const rawExcelUnit = parseFloat(excelRow['Ingreso Mensual2'] || excelRow['ingreso mensual'] || excelRow.precio || excelRow.Precio || 0);
                        const unitCandidates = [
                            catalogUnit,
                            (!isNaN(rawExcelUnit) && rawExcelUnit >= 4000) ? rawExcelUnit : 0
                        ].filter((v, idx, arr) => v >= 4000 && arr.indexOf(v) === idx);
                        const itemsCount = Math.max(1, expandedItems.length);
                        const paidPerItem = Math.round(Number(userState.total) / itemsCount);

                        for (const monthlyUnit of unitCandidates) {
                            if (paidPerItem >= monthlyUnit * 1.8) {
                                if (!hasExplicitDuration && clientActiveAccountsCount >= 2 && itemsCount === 1) {
                                    blockedMultiMonthAmbiguity = true;
                                    console.warn(`[Sales Registry] 🛡️ Bloqueado respaldo multimensual automático para ${realStreamingName} (${phone}): cliente tiene ${clientActiveAccountsCount} cuentas activas y pagó $${paidPerItem} sin durationMonths explícito.`);
                                    break;
                                }
                                const approxMonths = Math.round(paidPerItem / monthlyUnit);
                                if (approxMonths >= 2 && approxMonths <= 12) {
                                    const expectedTotal = monthlyUnit * approxMonths;
                                    const tol = Math.min(3500, Math.max(1500, Math.round(expectedTotal * 0.12)));
                                    if (Math.abs(paidPerItem - expectedTotal) <= tol) {
                                        itemMonths = approxMonths;
                                        console.log(`[Sales Registry] 🔄 Respaldo multimensual: ${realStreamingName} ajustado a ${itemMonths} meses (pagado $${paidPerItem} vs mensual $${monthlyUnit}).`);
                                        break;
                                    }
                                }
                            }
                        }
                    } catch (_) {}
                }

                if (blockedMultiMonthAmbiguity) {
                    results.push({
                        name: realStreamingName,
                        status: 'manual_validation_required',
                        reason: `Cliente con ${clientActiveAccountsCount} cuentas activas pagó $${Number(userState.total)} sin confirmar qué plataformas o meses renovar`
                    });
                    continue;
                }

                const manualExpIso = (userState.customExpirationDate && /^\d{4}-\d{2}-\d{2}$/.test(String(userState.customExpirationDate).trim()))
                    ? String(userState.customExpirationDate).trim()
                    : null;
                let nextPaymentDate = manualExpIso || calculateNextPaymentDate(itemSubscriptionType, itemMonths, baseDate, fixedDay);

                // Descontar automáticamente días prorrateados de cualquier mora previa pendiente en client_overdue_debts (también en renovaciones)
                let renewalDebtAdj = null;
                if (!manualExpIso) {
                    try {
                        const { consumeOverdueDebtForSale } = require('./overdueDebtService');
                        const { getPlatformPriceFromExcel } = require('./billingService');
                        const { getPlatformKnowledge } = require('./apiService');
                        const platsForDebt = await getPlatformKnowledge().catch(() => []);
                        const renMonthlyPrice = Number(getPlatformPriceFromExcel(excelRow, platsForDebt)) || Number(userState.total) || 0;
                        renewalDebtAdj = await consumeOverdueDebtForSale(phone, realStreamingName, renMonthlyPrice, nextPaymentDate);
                        if (renewalDebtAdj && renewalDebtAdj.adjustedDate) {
                            nextPaymentDate = renewalDebtAdj.adjustedDate;
                        }
                    } catch (_) {}
                }
                const renDebtTag = renewalDebtAdj
                    ? ` | -${renewalDebtAdj.daysDeducted}d mora previa ($${renewalDebtAdj.totalDebtAmount})`
                    : '';

                console.log(`[Sales Registry] RENOVACIÓN detectada para ${realStreamingName} en fila ${targetRow}. Nueva fecha: ${nextPaymentDate}`);
                const updates = {
                    "deben": nextPaymentDate,
                    "Columna4": nextPaymentDate,
                    "observaciones": `Renovación Dashboard${renDebtTag} - ${new Date().toLocaleDateString()}`
                };
                await updateExcelData(targetRow, updates, { backgroundGraphSync: true });
                try {
                    const { resetDeviceUsage } = require('./deviceLimitService');
                    resetDeviceUsage(phone, excelRow.correo || excelRow.Correo || realStreamingName, excelRow.Nombre || excelRow.nombre || null);
                } catch (resetErr) { }

                const directRenewalEmail = excelRow.correo || excelRow.Correo || "";
                const itemsCount = Math.max(1, (userState.items || []).length);
                let directRenewalPrice = Number(item.price || (item.chosenPlan && item.chosenPlan.price) || (item.platform && item.platform.price) || excelRow.precio || 0);
                if (!directRenewalPrice && Number(userState.total) > 0) {
                    directRenewalPrice = Math.round(Number(userState.total) / itemsCount);
                }
                if (!directRenewalPrice) {
                    try {
                        const { getPlatformPriceFromExcel } = require('./billingService');
                        const { getPlatformKnowledge } = require('./aiService');
                        const plats = await getPlatformKnowledge().catch(() => []);
                        directRenewalPrice = getPlatformPriceFromExcel(excelRow, plats) * (itemMonths || 1);
                    } catch (pErr) { }
                }

                if (paymentMethod !== 'Bold Pagos' && !String(paymentMethod).toLowerCase().includes('bold') && directRenewalPrice > 0) {
                    try {
                        const { addCashFlowEntry } = require('./accountingService');
                        await addCashFlowEntry('income', realStreamingName, directRenewalPrice, `Renovación confirmada (${paymentMethod}): ${name}`, new Date(), true);
                    } catch (cashErr) {
                        console.warn("[Sales Registry] Error registrando renovación directa en flujo de caja:", cashErr.message);
                    }
                }

                try {
                    const { logValidatedPayment } = require('./paymentLogService');
                    await logValidatedPayment({
                        phone,
                        user_id: userId,
                        client_name: name,
                        payment_type: 'renewal',
                        platform: realStreamingName,
                        account_email: directRenewalEmail,
                        excel_row: targetRow,
                        amount: directRenewalPrice,
                        duration_months: itemMonths,
                        payment_method: paymentMethod,
                        bank: userState.ocrBank || null,
                        destination_key: userState.ocrDestinationKey || null,
                        destination_name: userState.ocrDestinationName || null,
                        transaction_reference: userState.ocrReference || null,
                        receipt_date: userState.ocrReceiptDate || null,
                        gmail_match_id: userState.gmailMatchId || null,
                        new_expiration: nextPaymentDate,
                        auto_validated_by_key: !!userState.autoValidatedByKey,
                        details: userState.ocrExtractedDetails || null
                    });
                } catch (logErr) {
                    console.warn("[Sales Registry] Error registrando renovación directa en validated_payments_log:", logErr.message);
                }

                results.push({ 
                    name: realStreamingName, 
                    status: 'success', 
                    rowNumber: targetRow, 
                    type: 'renewal',
                    correo: directRenewalEmail,
                    contraseña: excelRow.contraseña || excelRow.Contraseña || excelRow.password || "",
                    pin: excelRow["pin perfil"] || excelRow.pin || "",
                    vencimiento: nextPaymentDate,
                    "customer mail": excelRow["customer mail"] || excelRow["Customer Mail"] || "",
                    customerMail: excelRow["customer mail"] || excelRow["Customer Mail"] || ""
                });
                continue;
            }

            // 2. CASO INTELIGENTE: BUSCAR si el usuario YA TIENE esta plataforma en el Excel
            let finalRow = null;
            let matchedRow = null;
            let isAutoRenewal = false;

            const lastMsgText = userState.lastMessage || "";
            const isExplicitNewAccount = !userState.isRenewal && (userState.isNewSale || userState.forceNewSale || /nueva|otra|adicional|segunda|comprar otra/i.test(lastMsgText));

            if (!isExplicitNewAccount) {
                const userPhoneDigits = (phone || "").toString().replace(/\D/g, '');
                const userPhoneLast10 = userPhoneDigits.length >= 10 ? userPhoneDigits.slice(-10) : userPhoneDigits;

                // PASO 1: Búsqueda estricta por TELÉFONO (Prioridad Absoluta)
                let existingAccount = null;
                if (!platformName && userState.isRenewal && userPhoneLast10 && userPhoneLast10.length >= 7) {
                    const clientPhoneRows = allRows.filter(r => {
                        const rowPhone = (r.numero || r.Numero || "").toString().replace(/\D/g, '');
                        const whatsappDigits = (r.whatsapp || "").toString().replace(/\D/g, '');
                        return (rowPhone && rowPhone.includes(userPhoneLast10)) || (whatsappDigits && whatsappDigits.includes(userPhoneLast10));
                    });

                    if (clientPhoneRows.length === 1) {
                        existingAccount = clientPhoneRows[0];
                    } else if (clientPhoneRows.length > 1) {
                        try {
                            const { getJsDateFromExcel } = require('./apiService');
                            const expiringRows = clientPhoneRows.filter(r => {
                                const rawExp = r.deben || r.Columna4 || r.vencimiento;
                                const parsedExp = getJsDateFromExcel ? getJsDateFromExcel(rawExp) : parseExcelDate(rawExp);
                                if (!parsedExp || isNaN(parsedExp.getTime())) return false;
                                const daysUntilExpire = (parsedExp.getTime() - Date.now()) / (1000 * 60 * 60 * 24);
                                return daysUntilExpire <= 5;
                            });
                            if (expiringRows.length === 1) {
                                existingAccount = expiringRows[0];
                            }
                        } catch (expErr) { }
                    }

                    if (existingAccount) {
                        platformName = (existingAccount.Streaming || existingAccount.Plataforma || "").toString().trim();
                    }
                } else if (userPhoneLast10 && userPhoneLast10.length >= 7) {
                    existingAccount = allRows.find(r => {
                        if (!isSamePlatformFamily(r.Streaming, platformName)) return false;
                        const rowPhone = (r.numero || r.Numero || "").toString().replace(/\D/g, '');
                        const whatsappVal = (r.whatsapp || "").toString().trim();
                        const whatsappDigits = whatsappVal.replace(/\D/g, '');

                        if (rowPhone && rowPhone.includes(userPhoneLast10)) return true;
                        if (whatsappDigits && whatsappDigits.includes(userPhoneLast10)) return true;
                        return false;
                    });
                }

                // PASO 2: FALLBACK por NOMBRE (Únicamente si NO se encontró por teléfono)
                // Reglas estrictas de seguridad para evitar sobreventa / colisiones:
                // 1. La fila NO debe tener un teléfono registrado de otra persona (si tiene >= 10 dígitos y no es del cliente, se descarta).
                // 2. Nombres de 1 sola palabra NUNCA usan Levenshtein (en español Cristian != Cristina, Daniel != Daniela, Carlos != Carla, etc.). Deben coincidir exactamente.
                // 3. Nombres de 2+ palabras pueden permitir coincidencia si coinciden primer nombre y apellido.
                if (!existingAccount && platformName) {
                    const normalizeName = (s) => (s || "").toString().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, ' ').trim();
                    const cleanName = normalizeName(userState.nombre);
                    const cleanPush = normalizeName(userState.pushname);

                    const nameTokens = cleanName.split(/\s+/).filter(t => t.length >= 3);
                    const pushTokens = cleanPush.split(/\s+/).filter(t => t.length >= 3);
                    const effectiveTokens = nameTokens.length > 0 ? nameTokens : pushTokens;
                    const effectiveClean = nameTokens.length > 0 ? cleanName : cleanPush;

                    if (effectiveClean && effectiveClean.length >= 3) {
                        existingAccount = allRows.find(r => {
                            if (!isSamePlatformFamily(r.Streaming, platformName)) return false;

                            const rowPhone = (r.numero || r.Numero || "").toString().replace(/\D/g, '');
                            const whatsappVal = (r.whatsapp || "").toString().trim();
                            const whatsappDigits = whatsappVal.replace(/\D/g, '');

                            // Si el cliente tiene un teléfono real conocido y la fila tiene otro teléfono diferente, pertenece a otra persona
                            const userHasKnownPhone = Boolean(userPhoneLast10 && userPhoneLast10.length === 10 && (!isLid || realPhone));
                            if (userHasKnownPhone && ((rowPhone.length >= 10 && !rowPhone.includes(userPhoneLast10)) || (whatsappDigits.length >= 10 && !whatsappDigits.includes(userPhoneLast10)))) {
                                return false;
                            }

                            const cleanRowWhatsapp = normalizeName(whatsappVal);
                            const rowClientName = normalizeName(`${r.Nombre || r.nombre || ''} ${r.Apellido || r.apellido || ''}`);

                            if (cleanRowWhatsapp.includes('libre') || cleanRowWhatsapp.includes('vacio') || cleanRowWhatsapp.includes('disponible') || cleanRowWhatsapp.includes('reservado')) {
                                return false;
                            }
                            if (rowClientName.includes('libre') || rowClientName.includes('vacio') || rowClientName.includes('disponible') || rowClientName.includes('reservado')) {
                                return false;
                            }

                            // Si solo tiene 1 token (ej. "Cristian"): Coincidencia EXACTA únicamente
                            if (effectiveTokens.length === 1) {
                                const token = effectiveTokens[0];
                                if (cleanRowWhatsapp === token) return true;
                                if (rowClientName === token) return true;
                                return false;
                            }

                            // Si tiene 2 o más tokens (ej. "Hugo Avila"):
                            if (cleanRowWhatsapp && (cleanRowWhatsapp === effectiveClean || getLevenshteinDistance(cleanRowWhatsapp, effectiveClean) <= 1)) {
                                return true;
                            }

                            const rowTokens = (rowClientName || cleanRowWhatsapp).split(/\s+/).filter(t => t.length >= 3);
                            if (rowTokens.length >= 2 && effectiveTokens.length >= 2) {
                                const firstNameMatch = (effectiveTokens[0] === rowTokens[0]);
                                const lastNameMatch = effectiveTokens.slice(1).some(et => rowTokens.slice(1).includes(et));
                                if (firstNameMatch && lastNameMatch) {
                                    return true;
                                }
                            }

                            return false;
                        });
                    }
                }

                if (existingAccount) {
                    // Evitar fusionar una compra adicional como renovación si la cuenta existente aún tiene >10 días de vigencia
                    // y no se solicitó explícitamente una renovación.
                    let shouldTreatAsNewSlot = false;
                    if (!userState.isRenewal) {
                        try {
                            const { getJsDateFromExcel } = require('./apiService');
                            const rawExp = existingAccount.deben || existingAccount.Columna4 || existingAccount.vencimiento;
                            const parsedExp = getJsDateFromExcel ? getJsDateFromExcel(rawExp) : parseExcelDate(rawExp);
                            if (parsedExp && !isNaN(parsedExp.getTime())) {
                                const daysUntilExpire = (parsedExp.getTime() - Date.now()) / (1000 * 60 * 60 * 24);
                                if (daysUntilExpire > 10) {
                                    shouldTreatAsNewSlot = true;
                                    console.log(`[Sales Registry] Cuenta existente de ${platformName} aún tiene ${Math.round(daysUntilExpire)} días vigentes. Tratando nueva compra como cupo adicional.`);
                                }
                            }
                        } catch (expErr) { }
                    }

                    if (!shouldTreatAsNewSlot) {
                        finalRow = existingAccount._rowNumber || allRows.indexOf(existingAccount) + 2;
                        matchedRow = existingAccount;
                        isAutoRenewal = true;
                        console.log(`[Sales Registry] Auto-detección: El cliente ya tiene ${platformName} (vencida/por vencer). Procesando como RENOVACIÓN en fila ${finalRow}`);
                    }
                }
            }

            if (finalRow) {
                const baseDate = matchedRow ? (matchedRow.deben || matchedRow.Deben) : null;
                let fixedDayAuto = null;
                try {
                    const { getCustomBillingRulesByPhone, findMatchingCustomRule } = require('./customBillingService');
                    const cRules = await getCustomBillingRulesByPhone(phone);
                    const mRule = findMatchingCustomRule(cRules, (matchedRow && matchedRow.Streaming) || platformName);
                    if (mRule && mRule.fixed_billing_day) fixedDayAuto = mRule.fixed_billing_day;
                } catch (_) {}

                // Respaldo de duración multimensual para renovación auto-detectada
                let blockedAutoMultiMonthAmbiguity = false;
                if (matchedRow && (!itemMonths || itemMonths === 1) && Number(userState.total) > 0) {
                    try {
                        const { getPlatformPriceFromExcel } = require('./billingService');
                        const { getPlatformKnowledge } = require('./apiService');
                        const plats = await getPlatformKnowledge().catch(() => []);
                        const catalogUnit = Number(getPlatformPriceFromExcel(matchedRow, plats)) || 0;
                        const rawExcelUnit = parseFloat(matchedRow['Ingreso Mensual2'] || matchedRow['ingreso mensual'] || matchedRow.precio || matchedRow.Precio || 0);
                        const unitCandidates = [
                            catalogUnit,
                            (!isNaN(rawExcelUnit) && rawExcelUnit >= 4000) ? rawExcelUnit : 0
                        ].filter((v, idx, arr) => v >= 4000 && arr.indexOf(v) === idx);
                        const itemsCount = Math.max(1, expandedItems.length);
                        const paidPerItem = Math.round(Number(userState.total) / itemsCount);

                        for (const monthlyUnit of unitCandidates) {
                            if (paidPerItem >= monthlyUnit * 1.8) {
                                if (!hasExplicitDuration && clientActiveAccountsCount >= 2 && itemsCount === 1) {
                                    blockedAutoMultiMonthAmbiguity = true;
                                    console.warn(`[Sales Registry] 🛡️ Bloqueado respaldo multimensual automático (auto-detección) para ${(matchedRow && matchedRow.Streaming) || platformName} (${phone}): cliente tiene ${clientActiveAccountsCount} cuentas activas y pagó $${paidPerItem} sin durationMonths explícito.`);
                                    break;
                                }
                                const approxMonths = Math.round(paidPerItem / monthlyUnit);
                                if (approxMonths >= 2 && approxMonths <= 12) {
                                    const expectedTotal = monthlyUnit * approxMonths;
                                    const tol = Math.min(3500, Math.max(1500, Math.round(expectedTotal * 0.12)));
                                    if (Math.abs(paidPerItem - expectedTotal) <= tol) {
                                        itemMonths = approxMonths;
                                        console.log(`[Sales Registry] 🔄 Respaldo multimensual (auto-detección): ${(matchedRow && matchedRow.Streaming) || platformName} ajustado a ${itemMonths} meses (pagado $${paidPerItem} vs mensual $${monthlyUnit}).`);
                                        break;
                                    }
                                }
                            }
                        }
                    } catch (_) {}
                }

                if (blockedAutoMultiMonthAmbiguity) {
                    results.push({
                        name: (matchedRow && matchedRow.Streaming) || platformName,
                        status: 'manual_validation_required',
                        reason: `Cliente con ${clientActiveAccountsCount} cuentas activas pagó $${Number(userState.total)} sin confirmar qué plataformas o meses renovar`
                    });
                    continue;
                }

                const manualExpIsoAuto = (userState.customExpirationDate && /^\d{4}-\d{2}-\d{2}$/.test(String(userState.customExpirationDate).trim()))
                    ? String(userState.customExpirationDate).trim()
                    : null;
                let nextPaymentDate = manualExpIsoAuto || calculateNextPaymentDate(itemSubscriptionType, itemMonths, baseDate, fixedDayAuto);

                // Descontar automáticamente días prorrateados de mora previa también en renovaciones automáticas
                let autoRenDebtAdj = null;
                if (!manualExpIsoAuto) {
                    try {
                        const { consumeOverdueDebtForSale } = require('./overdueDebtService');
                        const { getPlatformPriceFromExcel } = require('./billingService');
                        const { getPlatformKnowledge } = require('./apiService');
                        const platsForAutoDebt = await getPlatformKnowledge().catch(() => []);
                        const autoRenPlat = matchedRow.Streaming || platformName;
                        const autoRenMonthlyPrice = Number(getPlatformPriceFromExcel(matchedRow, platsForAutoDebt)) || Number(userState.total) || 0;
                        autoRenDebtAdj = await consumeOverdueDebtForSale(phone, autoRenPlat, autoRenMonthlyPrice, nextPaymentDate);
                        if (autoRenDebtAdj && autoRenDebtAdj.adjustedDate) {
                            nextPaymentDate = autoRenDebtAdj.adjustedDate;
                        }
                    } catch (_) {}
                }
                const autoRenDebtTag = autoRenDebtAdj
                    ? ` | -${autoRenDebtAdj.daysDeducted}d mora previa ($${autoRenDebtAdj.totalDebtAmount})`
                    : '';

                const updates = {
                    "deben": nextPaymentDate,
                    "Columna4": nextPaymentDate,
                    "observaciones": `Renovación Auto${autoRenDebtTag} - ${new Date().toLocaleDateString()}`
                };
                await updateExcelData(finalRow, updates, { backgroundGraphSync: true });
                const renewalEmail = matchedRow.correo || matchedRow.Correo || "";
                const renewalPlatName = matchedRow.Streaming || platformName;
                const renewalItemsCount = Math.max(1, (userState.items || []).length);
                let renewalPrice = Number(item.price || (item.chosenPlan && item.chosenPlan.price) || (item.platform && item.platform.price) || matchedRow.precio || 0);
                if (!renewalPrice && Number(userState.total) > 0) {
                    renewalPrice = Math.round(Number(userState.total) / renewalItemsCount);
                }
                if (!renewalPrice) {
                    try {
                        const { getPlatformPriceFromExcel } = require('./billingService');
                        const { getPlatformKnowledge } = require('./aiService');
                        const plats = await getPlatformKnowledge().catch(() => []);
                        renewalPrice = getPlatformPriceFromExcel(matchedRow, plats) * (itemMonths || 1);
                    } catch (pErr) { }
                }

                try {
                    const { resetDeviceUsage } = require('./deviceLimitService');
                    resetDeviceUsage(phone, renewalEmail || renewalPlatName, matchedRow.Nombre || matchedRow.nombre || null);
                } catch (resetErr) { }

                if (paymentMethod !== 'Bold Pagos' && !String(paymentMethod).toLowerCase().includes('bold') && renewalPrice > 0) {
                    try {
                        const { addCashFlowEntry } = require('./accountingService');
                        await addCashFlowEntry('income', renewalPlatName, renewalPrice, `Renovación confirmada (${paymentMethod}): ${name}`, new Date(), true);
                    } catch (cashErr) {
                        console.warn("[Sales Registry] Error registrando renovación en flujo de caja:", cashErr.message);
                    }
                }

                try {
                    const { logValidatedPayment } = require('./paymentLogService');
                    await logValidatedPayment({
                        phone,
                        user_id: userId,
                        client_name: name,
                        payment_type: 'renewal',
                        platform: renewalPlatName,
                        account_email: renewalEmail,
                        excel_row: finalRow,
                        amount: renewalPrice,
                        duration_months: itemMonths,
                        payment_method: paymentMethod,
                        bank: userState.ocrBank || null,
                        destination_key: userState.ocrDestinationKey || null,
                        destination_name: userState.ocrDestinationName || null,
                        transaction_reference: userState.ocrReference || null,
                        receipt_date: userState.ocrReceiptDate || null,
                        gmail_match_id: userState.gmailMatchId || null,
                        new_expiration: nextPaymentDate,
                        auto_validated_by_key: !!userState.autoValidatedByKey,
                        details: userState.ocrExtractedDetails || null
                    });
                } catch (logErr) {
                    console.warn("[Sales Registry] Error registrando renovación en validated_payments_log:", logErr.message);
                }

                results.push({ 
                    name: renewalPlatName, 
                    status: 'success', 
                    rowNumber: finalRow, 
                    type: 'renewal',
                    correo: renewalEmail,
                    contraseña: matchedRow.contraseña || matchedRow.Contraseña || matchedRow.password || "",
                    pin: matchedRow["pin perfil"] || matchedRow.pin || "",
                    vencimiento: nextPaymentDate,
                    "customer mail": matchedRow["customer mail"] || matchedRow["Customer Mail"] || "",
                    customerMail: matchedRow["customer mail"] || matchedRow["Customer Mail"] || ""
                });
                continue;
            }

            if (userState.isRenewal) {
                console.warn(`[Sales Registry] ⚠️ Renovación solicitada para ${platformName || 'servicio'} (${phone}) pero no se encontró fila activa en Excel. Evitando asignar cupo nuevo.`);
                results.push({
                    name: platformName || 'Renovación pendiente',
                    status: 'manual_validation_required',
                    reason: 'No se encontró fila activa coincidente en Excel para renovar automáticamente'
                });
                continue;
            }

            if (!platformName || !platformName.trim()) {
                console.warn(`[Sales Registry] ⚠️ Ítem sin plataforma identificable para ${phone}. Evitando venta nueva y pasando a validación manual.`);
                results.push({
                    name: userState.isRenewal ? 'Renovación pendiente' : 'Plataforma no especificada',
                    status: 'manual_validation_required',
                    reason: 'No se pudo identificar la plataforma o fila para renovar automáticamente'
                });
                continue;
            }

            // 3. CASO VENTA NUEVA: Buscar cupo
            // Verificar disponibilidad manual o por stock (las ventas directas desde el Panel Admin omiten pausas públicas)
            const isAdminPanelSale = Boolean(userState && userState.isAdminPanelSale);
            const { getPlatformAvailability } = require('./availabilityService');
            const availability = await getPlatformAvailability(platformName);
            if (!isAdminPanelSale && !availability.immediate && availability.available === false) {
                console.log(`[Sales Registry] ${platformName} sin stock disponible (${availability.reason}). Saltando registro automático.`);
                results.push({ name: platformName, status: 'out_of_stock', reason: availability.reason });
                continue;
            }

            // Verificamos si es un PLAN FAMILIAR o de entrega manual (si hay cupo en Excel, se reserva automáticamente la fila)
            const isFamilyPlan = FAMILY_KEYWORDS.some(key => lowerName.includes(key));
            const isManualDelivery = isFamilyPlan || (!availability.immediate && availability.available !== false);

            const preferredEmail = item.preferredEmail || item.correo || null;
            const slot = findAvailableSlot(platformName, allRows, preferredEmail, {
                allowManualImmediate: isManualDelivery || isAdminPanelSale,
                netflixIsp: userState.netflixIsp || null
            });

            if (slot) {
                let fixedDayNew = null;
                try {
                    const { getCustomBillingRulesByPhone, findMatchingCustomRule } = require('./customBillingService');
                    const cRulesNew = await getCustomBillingRulesByPhone(phone);
                    const mRuleNew = findMatchingCustomRule(cRulesNew, slot.rowData.Streaming || platformName);
                    if (mRuleNew && mRuleNew.fixed_billing_day) fixedDayNew = mRuleNew.fixed_billing_day;
                } catch (_) {}
                const manualExpIsoNew = (userState.customExpirationDate && /^\d{4}-\d{2}-\d{2}$/.test(String(userState.customExpirationDate).trim()))
                    ? String(userState.customExpirationDate).trim()
                    : null;
                let nextPaymentDate = manualExpIsoNew || calculateNextPaymentDate(itemSubscriptionType, itemMonths, null, fixedDayNew);

                // Descontar automáticamente en días el valor prorrateado de mora previa (solo si el asesor no fijó fecha manual)
                let overdueAdjustment = null;
                if (!manualExpIsoNew) try {
                    const { consumeOverdueDebtForSale } = require('./overdueDebtService');
                    const newSalePlat = slot.rowData.Streaming || platformName;
                    let newSaleMonthlyPrice = Number(item.price || (item.chosenPlan && item.chosenPlan.price) || (item.platform && item.platform.price) || slot.rowData.precio || 0);
                    if (newSaleMonthlyPrice > 0 && itemMonths > 1) newSaleMonthlyPrice = Math.round(newSaleMonthlyPrice / itemMonths);
                    if (!newSaleMonthlyPrice) {
                        const { getPlatformPriceFromExcel } = require('./billingService');
                        const { getPlatformKnowledge } = require('./apiService');
                        const plats = await getPlatformKnowledge().catch(() => []);
                        newSaleMonthlyPrice = getPlatformPriceFromExcel(slot.rowData, plats);
                    }
                    overdueAdjustment = await consumeOverdueDebtForSale(phone, newSalePlat, newSaleMonthlyPrice, nextPaymentDate);
                    if (overdueAdjustment && overdueAdjustment.adjustedDate) {
                        nextPaymentDate = overdueAdjustment.adjustedDate;
                    }
                } catch (_) {}

                console.log(`[Sales Registry] Cupo encontrado para ${platformName} en fila ${slot.index} (Vence: ${nextPaymentDate})`);

                // Lógica de separación de nombres limpia
                let firstName = name;
                let lastName = "";
                const isNumericName = /^[\d\s\+\-\(\)]+$/.test(name.trim());
                if (!isNumericName) {
                    const nameParts = name.trim().split(/\s+/);
                    firstName = nameParts[0] || "";
                    lastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : "";
                }

                const cleanDigitsOnly = phone.replace(/\D/g, '');
                const isValidClientPhone = cleanDigitsOnly.length >= 7 && cleanDigitsOnly.length <= 12 && !isBotNumber(cleanDigitsOnly);
                const finalPhoneToWrite = isValidClientPhone ? formatWhatsAppNumber(phone) : "";
                const obsMissingPhoneTag = !isValidClientPhone
                    ? ` | LID: ${cleanDigits} | Sin teléfono`
                    : '';
                if (!isValidClientPhone) {
                    userState.missingClientContact = true;
                    console.warn(`[Sales Registry] ⚠️ Venta en fila ${slot.index} sin teléfono válido resuelto (LID: ${cleanDigits}).`);
                }

                const obsOverdueTag = overdueAdjustment
                    ? ` | -${overdueAdjustment.daysDeducted}d mora previa (${overdueAdjustment.totalDebtAmount})`
                    : '';
                const obsPrefix = isManualDelivery ? 'Reserva Auto Manual' : 'Venta Auto';
                const updates = {
                    "whatsapp": name,
                    "numero": finalPhoneToWrite,
                    "Nombre": firstName,
                    "apellido": lastName,
                    "deben": nextPaymentDate,
                    "Columna4": nextPaymentDate,
                    "observaciones": `${obsPrefix} (${nextPaymentDate})${obsOverdueTag}${obsMissingPhoneTag} - ${new Date().toLocaleDateString()}`
                };

                console.log(`[Sales Registry] Enviando actualización a Azure:`, JSON.stringify(updates, null, 2));

                // Si es Netflix o Disney y tenemos operador en el estado, lo llenamos
                if (lowerName.includes('netflix') || lowerName.includes('disney')) {
                    if (userState.netflixIsp) {
                        updates["operador"] = userState.netflixIsp;
                    }
                }

                // Customer mail (si lo tenemos en el estado)
                if (userState.correo) {
                    updates["customer mail"] = userState.correo;
                }

                await updateExcelData(slot.index, updates, { backgroundGraphSync: true });
                // Marcar el row en nuestro array local como usado para evitar colisiones (mutando slot.rowData directamente)
                if (slot.rowData) {
                    slot.rowData.whatsapp = phone;
                    slot.rowData.Nombre = firstName || name;
                    slot.rowData.deben = nextPaymentDate;
                    slot.rowData.Columna4 = nextPaymentDate;
                    if ((lowerName.includes('netflix') || lowerName.includes('disney')) && userState.netflixIsp) {
                        slot.rowData['operador '] = userState.netflixIsp;
                        slot.rowData.operador = userState.netflixIsp;
                    }
                }

                if (isManualDelivery && !userState.isAdminDirectSale && !userState.isAdminPanelSale) {
                    console.log(`[Sales Registry] ✅ Cupo reservado automáticamente en fila ${slot.index} (${slot.rowData.correo || slot.rowData.Correo || 'sin correo'}) para activación manual de ${platformName}.`);
                    results.push({
                        name: slot.rowData.Streaming || platformName,
                        status: 'manual_invitation_required',
                        type: 'new_sale',
                        reservedInExcel: true,
                        rowIndex: slot.index,
                        correo: slot.rowData.correo || slot.rowData.Correo || "",
                        vencimiento: nextPaymentDate
                    });
                } else {
                    results.push({ 
                        name: slot.rowData.Streaming || platformName, 
                        status: 'success', 
                        rowNumber: slot.index, 
                        type: 'new_sale',
                        reservedInExcel: true,
                        manualActivationRequired: isManualDelivery,
                        correo: slot.rowData.correo || slot.rowData.Correo || "",
                        contraseña: slot.rowData.contraseña || slot.rowData.Contraseña || slot.rowData.password || "",
                        pin: slot.rowData["pin perfil"] || slot.rowData.pin || "",
                        vencimiento: nextPaymentDate,
                        overdueAdjustment: overdueAdjustment || null,
                        "customer mail": slot.rowData["customer mail"] || slot.rowData["Customer Mail"] || "",
                        customerMail: slot.rowData["customer mail"] || slot.rowData["Customer Mail"] || ""
                    });
                }

                // Registrar ingreso automático en Flujo de Caja Real si es pago por transferencia / Nequi / Bre-B / Admin
                const salePlatName = slot.rowData.Streaming || platformName;
                const saleItemsCount = Math.max(1, (userState.items || []).length);
                let saleItemPrice = Number(item.price || (item.chosenPlan && item.chosenPlan.price) || (item.platform && item.platform.price) || slot.rowData.precio || 0);
                if (!saleItemPrice && Number(userState.total) > 0) {
                    saleItemPrice = Math.round(Number(userState.total) / saleItemsCount);
                }
                if (!saleItemPrice) {
                    try {
                        const { getPlatformPriceFromExcel } = require('./billingService');
                        const { getPlatformKnowledge } = require('./aiService');
                        const plats = await getPlatformKnowledge().catch(() => []);
                        saleItemPrice = getPlatformPriceFromExcel(slot.rowData, plats) * itemMonths;
                    } catch (pErr) { }
                }
                if (paymentMethod !== 'Bold Pagos' && !String(paymentMethod).toLowerCase().includes('bold')) {
                    try {
                        const { addCashFlowEntry } = require('./accountingService');
                        if (saleItemPrice > 0) {
                            await addCashFlowEntry('income', salePlatName, saleItemPrice, `Venta confirmada (${paymentMethod}): ${name}`, new Date(), true);
                            console.log(`[Sales Registry] 💵 Ingreso de $${saleItemPrice} registrado en cash_flow_entries para ${salePlatName}`);
                        }
                    } catch (cashErr) {
                        console.warn("[Sales Registry] Error registrando flujo de caja:", cashErr.message);
                    }
                }

                try {
                    const { logValidatedPayment } = require('./paymentLogService');
                    await logValidatedPayment({
                        phone,
                        user_id: userId,
                        client_name: name,
                        payment_type: 'new_sale',
                        platform: salePlatName,
                        account_email: slot.rowData.correo || slot.rowData.Correo || "",
                        excel_row: slot.index,
                        amount: saleItemPrice,
                        duration_months: itemMonths,
                        payment_method: paymentMethod,
                        bank: userState.ocrBank || null,
                        destination_key: userState.ocrDestinationKey || null,
                        destination_name: userState.ocrDestinationName || null,
                        transaction_reference: userState.ocrReference || null,
                        receipt_date: userState.ocrReceiptDate || null,
                        gmail_match_id: userState.gmailMatchId || null,
                        new_expiration: nextPaymentDate,
                        auto_validated_by_key: !!userState.autoValidatedByKey,
                        details: userState.ocrExtractedDetails || null
                    });
                } catch (logErr) {
                    console.warn("[Sales Registry] Error registrando venta en validated_payments_log:", logErr.message);
                }
            } else {
                console.log(`[Sales Registry] NO se encontró cupo disponible para ${platformName}.`);
                results.push({ name: platformName, status: 'no_slots_found', reservedInExcel: false, manualDelivery: isManualDelivery });
            }
        }
        return results;

    } catch (error) {
        console.error("[Sales Registry] Error en proceso inteligente:", error.message);
        throw error;
    }
}

/**
 * Sugiere cupos libres en Excel para ítems que requieren activación/asignación manual.
 * Retorna texto formateado para WhatsApp o '' si falla o no hay ítems.
 */
async function suggestFreeSlotsForManualItems(items = []) {
    if (!Array.isArray(items) || items.length === 0) return '';
    try {
        const raw = await fetchRawData();
        const rows = Array.isArray(raw) ? raw : (raw?.data || raw?.rows || []);
        if (!Array.isArray(rows) || rows.length === 0) return '';

        const { getJsDateFromExcel } = require('./apiService');
        const bogotaToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());

        const seenNames = new Set();
        const uniquePlatforms = [];
        for (const item of items) {
            const rawName = String(item?.name || item || '').trim();
            if (!rawName) continue;
            const normKey = rawName.toLowerCase().replace(/\s+/g, ' ');
            if (seenNames.has(normKey)) continue;
            seenNames.add(normKey);
            uniquePlatforms.push(rawName);
        }
        if (uniquePlatforms.length === 0) return '';

        const blocks = [];
        for (const platformName of uniquePlatforms) {
            const label = platformName.toUpperCase();
            const groups = new Map();

            rows.forEach((row, index) => {
                if (!row) return;
                const nombreVal = String(row.Nombre ?? row.nombre ?? '').trim();
                const isFree = !nombreVal || /^(libre|disponible|-)$/i.test(nombreVal);
                if (!isFree) return;

                const rowStreaming = String(row.streaming || row.Streaming || row.plataforma || '').trim();
                if (!rowStreaming || !isSamePlatformFamily(platformName, rowStreaming)) return;

                const isCompTarget = /compartid/i.test(platformName);
                const isCompRow = /compartid/i.test(rowStreaming);
                if (isCompTarget !== isCompRow) return;

                const correo = String(row.correo || row.Correo || '').trim() || 'sin_correo';
                const rowNum = row._rowNumber || row.row || (index + 2);
                const rawExp = row.vencimiento ?? row.fechaCuenta ?? row.Columna4 ?? '';

                let expStr = '';
                let isExpired = false;
                if (rawExp !== '' && rawExp !== null && rawExp !== undefined) {
                    const parsed = (rawExp instanceof Date) ? rawExp : getJsDateFromExcel(rawExp);
                    if (parsed && !isNaN(parsed.getTime())) {
                        expStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(parsed);
                        isExpired = expStr < bogotaToday;
                    } else {
                        const strCand = String(rawExp).trim();
                        if (/^\d{4}-\d{2}-\d{2}$/.test(strCand)) {
                            expStr = strCand;
                            isExpired = strCand < bogotaToday;
                        } else if (strCand) {
                            expStr = strCand;
                        }
                    }
                }

                const groupKey = `${correo.toLowerCase()}|${rowStreaming.toUpperCase()}`;
                if (!groups.has(groupKey)) {
                    groups.set(groupKey, {
                        correo,
                        streaming: rowStreaming,
                        rows: [],
                        expStr,
                        isExpired
                    });
                }
                const g = groups.get(groupKey);
                g.rows.push(rowNum);
                if (!g.expStr && expStr) {
                    g.expStr = expStr;
                    g.isExpired = isExpired;
                }
            });

            if (groups.size === 0) {
                blocks.push(`⚠️ *Sin cupos libres en Excel para ${label}* (revisar/reponer cuenta).`);
                continue;
            }

            const sorted = Array.from(groups.values()).sort((a, b) => {
                const rank = (g) => (g.isExpired ? 2 : (g.expStr ? 0 : 1));
                const diffRank = rank(a) - rank(b);
                if (diffRank !== 0) return diffRank;
                if (b.rows.length !== a.rows.length) return b.rows.length - a.rows.length;
                return (b.expStr || '').localeCompare(a.expStr || '');
            }).slice(0, 4);

            const lines = sorted.map(g => {
                const count = g.rows.length;
                const filasLabel = count === 1 ? `fila ${g.rows[0]}` : `filas ${g.rows.join(', ')}`;
                const vencLabel = g.expStr
                    ? (g.isExpired ? ` · ⚠️ vencida ${g.expStr}` : ` · vence ${g.expStr}`)
                    : '';
                return `• ${g.correo} (${count} ${count === 1 ? 'libre' : 'libres'} · ${filasLabel}${vencLabel})`;
            });

            blocks.push(`💡 *Cupos libres sugeridos en Excel (${label}):*\n${lines.join('\n')}`);
        }

        return blocks.join('\n\n');
    } catch (err) {
        console.warn('[Sales Registry] Error sugiriendo cupos libres:', err.message);
        return '';
    }
}

module.exports = {
    recordNewSale,
    isSamePlatformFamily,
    calculateNextPaymentDate,
    formatCurrency,
    suggestFreeSlotsForManualItems
};