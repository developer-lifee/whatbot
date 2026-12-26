// whatbot/adminAssistantService.js
const fs = require('fs');
const path = require('path');
const { getAuditLogs, formatAuditLogsForPrompt } = require('./auditService');
const { loadSecrets } = require('./totpService');
const { getAvailabilityConfig } = require('./availabilityService');
const { formatChunksForPrompt, retrieveRelevantChunks } = require('./wikiRagService');
const { searchVaultForAdminAssistant } = require('./services/emailVaultService');

const ADMIN_KNOWLEDGE_FILE = path.join(__dirname, 'admin_knowledge.json');

// Cache for vector store of admin knowledge
let adminVectorStore = [];
let isVectorizing = false;

/**
 * Loads and segments admin knowledge base.
 */
function loadAdminDocs(query = '') {
    const docs = [];
    if (fs.existsSync(ADMIN_KNOWLEDGE_FILE)) {
        try {
            const raw = JSON.parse(fs.readFileSync(ADMIN_KNOWLEDGE_FILE, 'utf8'));
            if (raw.company_overview) {
                docs.push({
                    id: 'company_overview',
                    category: 'Empresa',
                    text: `Sheerit SAS: ${raw.company_overview.role}. Servicios principales: ${raw.company_overview.core_services.join(', ')}`
                });
            }
            if (raw.operational_protocols) {
                for (const [key, val] of Object.entries(raw.operational_protocols)) {
                    docs.push({
                        id: `proto_${key}`,
                        category: 'Protocolo',
                        text: `Protocolo ${key}: ${val.description || ''}. Procedimiento: ${val.procedure || ''}. Reglas: ${JSON.stringify(val)}`
                    });
                }
            }
            if (raw.role_permissions) {
                docs.push({
                    id: 'role_permissions',
                    category: 'Permisos',
                    text: `Permisos de Roles: Admin (${raw.role_permissions.admin}), Asesor (${raw.role_permissions.advisor})`
                });
            }
            if (raw.wiki_operations) {
                const qLower = (query || '').toLowerCase();
                const wikiKeys = Object.keys(raw.wiki_operations);
                
                // Buscar capítulos relevantes por coincidencia semántica
                let matchedKeys = wikiKeys.filter(k => {
                    const kLower = k.toLowerCase();
                    return qLower.includes(kLower) || 
                           (kLower === 'excel' && (qLower.includes('columna') || qLower.includes('celda') || qLower.includes('hoja') || qLower.includes('credencial'))) ||
                           (kLower === 'cortes en general' && (qLower.includes('corte') || qLower.includes('cortar') || qLower.includes('deudor') || qLower.includes('deben'))) ||
                           (kLower === 'datos importantes' && (qLower.includes('tarjeta') || qLower.includes('baneada') || qLower.includes('no sirve') || qLower.includes('temporal'))) ||
                           (kLower === 'tareas diarias' && (qLower.includes('cobro') || qLower.includes('renovacion') || qLower.includes('contacto') || qLower.includes('diaria'))) ||
                           (kLower === 'netflix' && (qLower.includes('net') || qLower.includes('extra') || qLower.includes('pantalla'))) ||
                           (kLower === 'disney' && (qLower.includes('disney') || qLower.includes('plus'))) ||
                           (kLower === 'hbo' && (qLower.includes('hbo') || qLower.includes('max') || qLower.includes('platino'))) ||
                           (kLower === 'chatgpt' && (qLower.includes('gpt') || qLower.includes('chat') || qLower.includes('openai'))) ||
                           (kLower === 'youtube' && (qLower.includes('yt') || qLower.includes('premium') || qLower.includes('invitacion'))) ||
                           (kLower === 'spotify' && (qLower.includes('musica') || qLower.includes('spoti'))) ||
                           (kLower === 'claude' && (qLower.includes('anthropic') || qLower.includes('code') || qLower.includes('personal') || qLower.includes('workspace') || qLower.includes('saldo'))) ||
                           (kLower === 'gemini' && (qLower.includes('google') || qLower.includes('advanced') || qLower.includes('ultra')));
                });

                // Si no hay coincidencia específica o la consulta es general, incluir los capítulos esenciales de operaciones
                if (matchedKeys.length === 0) {
                    matchedKeys = ['EXCEL', 'DATOS IMPORTANTES', 'TAREAS DIARIAS', 'CORTES EN GENERAL'];
                }

                matchedKeys.slice(0, 3).forEach(k => {
                    const sec = raw.wiki_operations[k];
                    if (sec && sec.full_text) {
                        docs.push({
                            id: `wiki_${k}`,
                            category: `Wiki Sheerit (${sec.title})`,
                            text: sec.full_text.slice(0, 3500)
                        });
                    }
                });
            }
        } catch (e) {
            console.warn('[Admin RAG] Error reading admin_knowledge.json:', e.message);
        }
    }
    return docs;
}

/**
 * Consult real-time live catalog (platforms + platform_plans) from MariaDB.
 */
async function getLiveCatalogContext() {
    try {
        const { getPlatformsFromDb } = require('./platformsDbService');
        const platforms = await getPlatformsFromDb();
        if (!Array.isArray(platforms) || platforms.length === 0) {
            return 'Catálogo vacío en MariaDB (platforms / platform_plans).';
        }
        return platforms.map(p => {
            const basePrice = Number(p.price || 0).toLocaleString('es-CO');
            const plans = Array.isArray(p.plans) && p.plans.length > 0
                ? p.plans.map(pl => {
                    const plPrice = Number(pl.price || 0).toLocaleString('es-CO');
                    const emailTag = pl.isPersonalEmail ? ' [Correo Propio]' : '';
                    const detail = pl.detalles ? ` — ${String(pl.detalles).slice(0, 120)}` : '';
                    return `    • ${pl.name}: $${plPrice} COP${emailTag}${detail}`;
                }).join('\n')
                : `    • Plan único/base: $${basePrice} COP`;
            return `- **${p.name}** (desde $${basePrice} COP):\n${plans}`;
        }).join('\n');
    } catch (e) {
        console.warn('[Admin Assistant] Error consultando catálogo vivo MariaDB:', e.message);
        return 'No se pudo consultar el catálogo vivo de MariaDB (platforms + platform_plans).';
    }
}

/**
 * Consult real-time account renewals from MariaDB.
 */
async function getRenewalsContext(query = '') {
    try {
        const { pool } = require('./database');
        if (!pool) return 'No hay conexión a la base de datos de renovaciones.';

        const emailMatch = (query || '').match(/[\w.-]+@[\w.-]+\.\w+/);
        let rows = [];

        if (emailMatch) {
            const targetEmail = emailMatch[0];
            const [matched] = await pool.query(
                `SELECT platform, account_email, provider, payment_method, amount_paid, renewal_date, expiration_date, duration_days, profile_slots, registered_by, created_at 
                 FROM account_renewals 
                 WHERE account_email LIKE ? OR notes LIKE ? 
                 ORDER BY id DESC LIMIT 10`,
                [`%${targetEmail}%`, `%${targetEmail}%`]
            );
            rows = matched;
        }

        if (rows.length === 0) {
            const [recent] = await pool.query(
                `SELECT platform, account_email, provider, payment_method, amount_paid, renewal_date, expiration_date, duration_days, profile_slots, registered_by, created_at 
                 FROM account_renewals 
                 ORDER BY id DESC LIMIT 30`
            );
            rows = recent;
        }

        if (!rows || rows.length === 0) {
            return 'No se registran renovaciones de cuentas recientes en la base de datos.';
        }

        return rows.map(r => {
            const dateStr = r.created_at ? new Date(r.created_at).toLocaleString('es-CO', { timeZone: 'America/Bogota' }) : (r.renewal_date || 'N/A');
            const expStr = r.expiration_date ? new Date(r.expiration_date).toLocaleDateString('es-CO') : 'N/A';
            const price = Number(r.amount_paid || 0).toLocaleString('es-CO');
            return `- Cuenta: ${r.account_email} | Plataforma: ${r.platform} | Renovado por (Asesor): ${r.registered_by || 'Admin'} | Fecha y Hora de registro: ${dateStr} | Proveedor: ${r.provider || 'N/A'} | Método: ${r.payment_method || 'N/A'} | Monto Pagado: $${price} COP | Nuevo Vencimiento: ${expStr} | Cupos: ${r.profile_slots || 1}`;
        }).join('\n');
    } catch (e) {
        console.warn('[Admin Assistant] Error consultando renovaciones:', e.message);
        return 'No se pudo obtener el historial de renovaciones de MariaDB.';
    }
}

/**
 * Parses date, time and schedule intent from query + recent conversation history.
 */
function parseScheduleTargetFromText(query = '', history = []) {
    const recentUserTexts = Array.isArray(history)
        ? history
            .filter(m => m && (m.role === 'user' || m.sender === 'user'))
            .slice(-4)
            .map(m => String(m.text || m.content || '').trim())
            .filter(Boolean)
        : [];
    const combined = [...recentUserTexts, String(query || '').trim()].join(' \n ');
    const low = combined.toLowerCase();

    const monthsMap = {
        enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6,
        julio: 7, agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12
    };

    const todayBogota = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
    const currentYear = Number(todayBogota.slice(0, 4));
    const pad2 = (n) => String(n).padStart(2, '0');

    let dateStr = null;
    const isoMatch = combined.match(/\b(20\d{2})-(0?[1-9]|1[0-2])-(0?[1-9]|[12]\d|3[01])\b/);
    const esMatch = low.match(/\b(0?[1-9]|[12]\d|3[01])\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)(?:\s+(?:de|del)\s+(20\d{2}))?\b/);
    const mesDayMatch = low.match(/\b(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\s+(0?[1-9]|[12]\d|3[01])(?:\s+(?:de|del)\s+(20\d{2}))?\b/);
    const slashMatch = combined.match(/\b(0?[1-9]|[12]\d|3[01])[\/-](0?[1-9]|1[0-2])(?:[\/-](\d{2,4}))?\b/);

    if (isoMatch) {
        dateStr = `${isoMatch[1]}-${pad2(isoMatch[2])}-${pad2(isoMatch[3])}`;
    } else if (esMatch) {
        const y = esMatch[3] ? Number(esMatch[3]) : currentYear;
        dateStr = `${y}-${pad2(monthsMap[esMatch[2]])}-${pad2(Number(esMatch[1]))}`;
    } else if (mesDayMatch) {
        const y = mesDayMatch[3] ? Number(mesDayMatch[3]) : currentYear;
        dateStr = `${y}-${pad2(monthsMap[mesDayMatch[1]])}-${pad2(Number(mesDayMatch[2]))}`;
    } else if (slashMatch) {
        let y = slashMatch[3] ? Number(slashMatch[3]) : currentYear;
        if (y < 100) y += 2000;
        dateStr = `${y}-${pad2(Number(slashMatch[2]))}-${pad2(Number(slashMatch[1]))}`;
    } else if (/\bayer\b/.test(low)) {
        const d = new Date(`${todayBogota}T12:00:00Z`);
        d.setUTCDate(d.getUTCDate() - 1);
        dateStr = d.toISOString().slice(0, 10);
    } else if (/\bhoy\b/.test(low)) {
        dateStr = todayBogota;
    }

    let targetMinutes = null;
    let timeLabel = null;
    const ampmMatch = low.match(/(?:a\s+las\s+)?\b(\d{1,2})(?::(\d{2}))?\s*(a\.?\s*m\.?|p\.?\s*m\.?|am|pm)\b/);
    const time24Match = low.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
    if (ampmMatch) {
        let h = Number(ampmMatch[1]);
        const min = Number(ampmMatch[2] || 0);
        const isPm = ampmMatch[3].replace(/[\s.]/g, '') === 'pm';
        if (isPm && h < 12) h += 12;
        if (!isPm && h === 12) h = 0;
        if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
            targetMinutes = h * 60 + min;
            timeLabel = `${pad2(h)}:${pad2(min)}`;
        }
    } else if (time24Match) {
        const h = Number(time24Match[1]);
        const min = Number(time24Match[2]);
        targetMinutes = h * 60 + min;
        timeLabel = `${pad2(h)}:${pad2(min)}`;
    } else if (/\bmediod[ií]a\b/.test(low)) {
        targetMinutes = 12 * 60;
        timeLabel = '12:00';
    }

    const isScheduleIntent = /\b(qui[eé]n(?:es)?\s+(?:estuvo|estaba|estuvieron|trabaj[oóa]|atendi[oó]|hab[ií]a|marc[oó])|turno|turnos|horario|horarios|n[oó]mina|planilla|almuerzo|laborando|descanso)\b/i.test(combined) ||
        Boolean(dateStr && /\b(persona|asesor|alguien|estuvo|estaba|trabaj|julio|agosto|septiembre|octubre|noviembre|diciembre|enero|febrero|marzo|abril|mayo|junio)\b/i.test(combined));

    let weekStart = null;
    let dayOfWeek = null;
    if (dateStr) {
        const dt = new Date(`${dateStr}T12:00:00Z`);
        if (!isNaN(dt.getTime())) {
            dayOfWeek = dt.getUTCDay();
            const diffToMon = dayOfWeek === 0 ? -6 : (1 - dayOfWeek);
            const mon = new Date(dt.getTime() + diffToMon * 86400000);
            weekStart = mon.toISOString().slice(0, 10);
        }
    }

    return { isScheduleIntent, dateStr, weekStart, dayOfWeek, targetMinutes, timeLabel };
}

function hhmmToMinutes(str) {
    const m = String(str || '').match(/^(\d{1,2}):(\d{2})/);
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
}

function minutesToHhmm(mins) {
    const h = Math.floor(mins / 60) % 24;
    const m = mins % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Queries real agent_schedules and resolved_tickets_log for schedule/who-worked queries.
 */
async function getScheduleLookupContext(query = '', history = []) {
    const parsed = parseScheduleTargetFromText(query, history);
    if (!parsed.isScheduleIntent) {
        return 'Consulta sin referencia específica de fecha o turno en planilla.';
    }
    if (!parsed.dateStr || parsed.dayOfWeek === null) {
        return 'El asesor preguntó por turnos/quién estuvo pero no especificó una fecha reconocible.';
    }

    try {
        const { pool } = require('./database');
        if (!pool) return 'No hay conexión a la base de datos de horarios.';

        const [schedRows] = await pool.query(
            `SELECT s.week_start, s.day_of_week, a.fullname, a.email, a.status,
                    s.start_time, s.end_time, s.break_type, s.break_start
             FROM agent_schedules s
             JOIN agents a ON a.id = s.agent_id
             WHERE s.day_of_week = ? AND s.week_start IN (?, 'default')
             ORDER BY (s.week_start = ?) DESC, s.start_time ASC`,
            [parsed.dayOfWeek, parsed.weekStart, parsed.weekStart]
        );

        const weekSpecific = (schedRows || []).filter(r => r.week_start === parsed.weekStart);
        const effectiveRows = weekSpecific.length > 0 ? weekSpecific : (schedRows || []);

        const breakDurations = { break_30: 30, lunch_60: 60, lunch_120: 120, none: 0 };
        const scheduleLines = effectiveRows.map(r => {
            const startMin = hhmmToMinutes(r.start_time);
            const endMin = hhmmToMinutes(r.end_time);
            const bDur = breakDurations[r.break_type] || 0;
            const bStartMin = r.break_start ? hhmmToMinutes(r.break_start) : null;
            const bEndMin = (bStartMin !== null && bDur > 0) ? (bStartMin + bDur) : null;

            const breakLabel = (bStartMin !== null && bEndMin !== null)
                ? `${r.break_type} (${r.break_start} a ${minutesToHhmm(bEndMin)})`
                : 'Sin descanso/almuerzo registrado';

            let statusAtHour = '';
            if (parsed.targetMinutes !== null && startMin !== null && endMin !== null) {
                const inShift = parsed.targetMinutes >= startMin && parsed.targetMinutes < endMin;
                const inBreak = bStartMin !== null && bEndMin !== null && parsed.targetMinutes >= bStartMin && parsed.targetMinutes < bEndMin;
                if (!inShift) statusAtHour = ` | Estado a las ${parsed.timeLabel}: FUERA DE TURNO`;
                else if (inBreak) statusAtHour = ` | Estado a las ${parsed.timeLabel}: EN ALMUERZO/DESCANSO (${r.break_start}–${minutesToHhmm(bEndMin)})`;
                else statusAtHour = ` | Estado a las ${parsed.timeLabel}: ACTIVO EN TURNO`;
            }

            return `- Asesor: ${r.fullname} (${r.email || 'sin correo'}, estado actual cuenta: ${r.status}) | Semana planilla: ${r.week_start} | Turno: ${r.start_time} a ${r.end_time} | Almuerzo/Descanso: ${breakLabel}${statusAtHour}`;
        });

        const [ticketRows] = await pool.query(
            `SELECT agent, COUNT(*) AS tickets,
                    MIN(DATE_SUB(resolvedAt, INTERVAL 5 HOUR)) AS first_cot,
                    MAX(DATE_SUB(resolvedAt, INTERVAL 5 HOUR)) AS last_cot
             FROM resolved_tickets_log
             WHERE DATE(DATE_SUB(resolvedAt, INTERVAL 5 HOUR)) = ?
             GROUP BY agent
             ORDER BY tickets DESC`,
            [parsed.dateStr]
        );

        const ticketLines = (ticketRows && ticketRows.length > 0)
            ? ticketRows.map(t => `- ${t.agent}: ${t.tickets} ticket(s) resuelto(s) (${String(t.first_cot).slice(11, 16)} a ${String(t.last_cot).slice(11, 16)} COT)`)
            : ['- Sin resoluciones registradas en resolved_tickets_log para esta fecha.'];

        return [
            `Fecha consultada: ${parsed.dateStr} (semana ${parsed.weekStart}, día de semana=${parsed.dayOfWeek}${parsed.timeLabel ? `, hora consultada=${parsed.timeLabel} COT` : ''})`,
            `Turnos encontrados en agent_schedules (${scheduleLines.length}):`,
            scheduleLines.length > 0 ? scheduleLines.join('\n') : '- Ningún asesor tenía turno programado para esa fecha en agent_schedules.',
            `Actividad de tickets en resolved_tickets_log (${parsed.dateStr}):`,
            ticketLines.join('\n')
        ].join('\n');
    } catch (e) {
        console.warn('[Admin Assistant] Error consultando horarios históricos:', e.message);
        return 'No se pudo consultar la planilla de horarios en MariaDB.';
    }
}

/**
 * Gathers all real-time dynamic context for the Admin AI Assistant.
 */
async function getLiveAdminContext({ query = '', agentName = '', agentEmail = '', isAuthenticatedTeam = false, history = [] } = {}) {
    // 1. Audit Logs
    const recentAudit = formatAuditLogsForPrompt(30);

    // 2. 2FA Accounts
    const secrets = loadSecrets();
    const twoFaSummary = Object.entries(secrets).map(([email, data]) => {
        const srv = typeof data === 'object' ? data.service : '2FA';
        const author = typeof data === 'object' && data.createdBy ? data.createdBy : 'Admin';
        const created = typeof data === 'object' && data.createdAt ? data.createdAt : 'Fecha previa';
        return `- Cuenta: ${email} | Servicio: ${srv} | Creado por: ${author} | Fecha: ${created}`;
    }).join('\n') || 'No hay cuentas 2FA registradas actualmente.';

    // 3. Stock & Incidents
    const availability = getAvailabilityConfig();
    const stockOverrides = Object.entries(availability.platforms || {}).map(([id, cfg]) => 
        `- ID ${id}: Disponible = ${cfg.isAvailable}, Motivo = "${cfg.reason || 'N/A'}", Incidente = "${cfg.incident || 'Ninguno'}"`
    ).join('\n') || 'Todas las plataformas operando con stock normal.';

    // 4. Renovaciones de Cuentas Maestras
    const renewalsSummary = await getRenewalsContext(query);

    // 5. Bóveda Privada de Correos (SOLO equipo autenticado, nunca clientes)
    let emailVaultSummary = 'Acceso a bóveda restringido: inicia sesión en el panel para consultar contraseñas de correos.';
    if (isAuthenticatedTeam) {
        emailVaultSummary = await searchVaultForAdminAssistant(query).catch(() => 'No se pudo consultar la bóveda de correos en este momento.');
    }

    // 6. Horarios & Turnos Históricos (agent_schedules + resolved_tickets_log)
    const scheduleSummary = await getScheduleLookupContext(query, history);

    // 7. Catálogo vivo de plataformas y planes (MariaDB: platforms + platform_plans)
    const catalogSummary = await getLiveCatalogContext();

    // 8. Admin Knowledge docs & Semantic RAG Chunks
    const ragKnowledge = formatChunksForPrompt(query, 4);
    const standardDocs = loadAdminDocs(query).map(d => `[${d.category}] ${d.text}`).join('\n\n');
    const adminDocs = [standardDocs, ragKnowledge].filter(Boolean).join('\n\n---\n\n');

    return {
        recentAudit,
        twoFaSummary,
        stockOverrides,
        renewalsSummary,
        emailVaultSummary,
        scheduleSummary,
        catalogSummary,
        adminDocs
    };
}

/**
 * Processes an administrative query using Gemini AI with RAG and Live Tools context.
 * @param {Object} param0 
 * @param {string} param0.query 
 * @param {string} [param0.activeTab] 
 * @param {string} [param0.agentName] 
 * @param {string} [param0.agentEmail] 
 * @param {boolean} [param0.isAuthenticatedTeam]
 * @param {Array} [param0.history] 
 */
async function processAdminAssistantQuery({ query, activeTab = 'home', agentName = 'Asesor', agentEmail = '', agentRole = '', isAuthenticatedTeam = false, history = [], images = [], waClient = null }) {
    const hasAttachedImages = Array.isArray(images) && images.length > 0;
    if (isAuthenticatedTeam && !hasAttachedImages) {
        try {
            const { tryExecuteAdminAction } = require('./services/adminAssistantActions');
            const actionResult = await tryExecuteAdminAction({
                query,
                history,
                agentName,
                agentEmail,
                agentRole,
                waClient
            });
            if (actionResult && actionResult.answer) {
                return {
                    success: true,
                    answer: actionResult.answer,
                    buttons: actionResult.buttons || [],
                    actionExecuted: Boolean(actionResult.executed),
                    actionType: actionResult.action || null
                };
            }
        } catch (actErr) {
            console.warn('[Admin Assistant Service] Error evaluando acción operativa:', actErr.message);
        }
    } else if (!isAuthenticatedTeam && agentEmail) {
        return {
            success: true,
            sessionExpired: true,
            answer: `🔒 **Tu sesión de seguridad del panel expiró** (o iniciaste sesión antes de la actualización de tokens).\n\nPor seguridad, las consultas directas a Base de Datos, Bóveda de Correos y acciones automáticas requieren un token vigente. Haz clic en **Cerrar sesión** arriba a la derecha y vuelve a ingresar con tu correo y contraseña — con eso se activan de inmediato todos los módulos del Asistente.`,
            buttons: []
        };
    }

    const { recentAudit, twoFaSummary, stockOverrides, renewalsSummary, emailVaultSummary, scheduleSummary, catalogSummary, adminDocs } = await getLiveAdminContext({ query, agentName, agentEmail, isAuthenticatedTeam, history });

    const safeAdminDocs = String(adminDocs || '').length > 42000
        ? `${String(adminDocs).slice(0, 42000)}\n...[Wiki resumida para CLI]`
        : adminDocs;

    const systemPrompt = `Eres el Asistente Ejecutivo de Inteligencia Artificial del Panel Administrativo de Sheerit.
Tu objetivo es responder con precisión milimétrica a las consultas de los administradores y asesores de la plataforma.

Tienes acceso en tiempo real a los siguientes datos del sistema:

--- 📚 CONOCIMIENTO ADMINISTRATIVO & PROTOCOLOS ---
${safeAdminDocs}

--- 🔍 REGISTRO DE AUDITORÍA RECIENTE (QUIÉN HIZO QUÉ Y CUÁNDO) ---
${recentAudit}

--- 💳 HISTORIAL DE RENOVACIONES Y SALIDAS DE CUENTAS (QUIÉN RENOVÓ, PROVEEDOR, MÉTODO, FECHA Y HORA) ---
${renewalsSummary}

--- 🔑 INVENTARIO DE CUENTAS 2FA / TOTP (CON AUTOR Y FECHA) ---
${twoFaSummary}

--- 📦 ESTADO DE STOCK & INCIDENTES ACTIVOS ---
${stockOverrides}

--- 🔐 BÓVEDA PRIVADA DE CORREOS Y SERVIDORES EMAIL (SOLO EQUIPO INTERNO) ---
${emailVaultSummary}

--- 📅 PLANILLA HISTÓRICA DE HORARIOS, TURNOS Y RESOLUCIONES ---
${scheduleSummary}

--- 🏷️ CATÁLOGO VIVO DE PLATAFORMAS Y PLANES (MARIADB: platforms + platform_plans) ---
${catalogSummary}

--- INFORMACIÓN DE LA SESIÓN ACTUAL ---
Asesor consultando: ${agentName} (${agentEmail || 'correo no especificado'})
Sección activa del panel: ${activeTab}

REGLAS DE RESPUESTA:
1. Si te preguntan "¿Quién agregó X a 2FA?", "¿Quién modificó el stock?", "¿Qué cambios se hicieron?" o por logs:
   - Consulta el registro de auditoría o el inventario de 2FA.
   - Responde con el NOMBRE DEL ASESOR, el CORREO, la FECHA y la ACCIÓN exacta.
   - Si no hay un registro explícito en la lista, indícalo con total transparencia.
2. Si te preguntan "¿Quién renovó X cuenta?", "¿A qué hora se renovó?", "¿Quién hizo la renovación?", o por compras/renovaciones a proveedores de cuentas:
   - Consulta el historial de renovaciones de cuentas maestras.
   - Responde con el NOMBRE DEL ASESOR que registró la renovación (ej: Melissa, Esteban), el CORREO DE LA CUENTA, la FECHA Y HORA EXACTA (en hora de Colombia), la PLATAFORMA, el PROVEEDOR (ej: Net, Directo, etc.), el MÉTODO DE PAGO (ej: Nequi, Bancolombia, Tarjeta) y el MONTO pagado.
   - Si la cuenta está en el registro, sé categórico, preciso y detallado con la información exacta.
3. Si te preguntan por horarios, quién estuvo/trabajó en una fecha/hora (como "viernes 9 de octubre a las 12 pm") o turnos:
   - USA DIRECTAMENTE la sección "📅 PLANILLA HISTÓRICA DE HORARIOS, TURNOS Y RESOLUCIONES".
   - Responde de inmediato con el NOMBRE DEL ASESOR, su horario exacto, su franja de almuerzo/descanso, si a la hora consultada estaba ACTIVO EN TURNO o EN ALMUERZO/DESCANSO, y si resolvió tickets ese día.
   - Si no hubo nadie en turno para esa fecha, dilo directamente sin rodeos. PROHIBIDO responder con discursos genéricos de "alcance del sistema de auditoría", "cálculo de nómina $8,333/hr" o pedir aclaraciones si la información ya está arriba en la planilla.
4. Formatea tu respuesta con Markdown enriquecido, emojis elegantes, viñetas claras y negritas.
5. Siempre sé resolutivo, claro y profesional.
6. Si un miembro del equipo autenticado pregunta por la contraseña de un correo, clave de aplicación (App Password), servidor IMAP/SMTP o datos de recuperación, responde exactamente con la información registrada en la Bóveda Privada de Correos (recordando brevemente que es información confidencial interna del equipo).
7. Tienes capacidad real de EJECUCIÓN DIRECTA sobre TODOS los módulos del panel cuando el equipo te lo pide: (a) Contabilidad y Renovaciones maestras (guardar en account_renewals, caja y Excel), (b) Labores/Tareas (crear, asignar a asesores, listar pendientes y completar), (c) Flujo de Caja (registrar ingresos/gastos manuales), (d) Base de Datos de clientes (consultar servicios/claves, cambiar vencimientos, editar campos/contraseñas y cortar servicios dejando casilla virgen), (e) Stock y Disponibilidad en tiempo real, (f) Dispositivos IA de Claude/GPT (consultar sesiones y resetear a 0/3), (g) Bóveda Cifrada de Correos AES-256 (consultar y guardar claves), (h) Recordatorios automáticos de WhatsApp, (i) Campaña Win-Back (estado, pausar, reanudar, ajustar ritmo/plantilla), (j) Bots SaaS /mi-bot (estado de Kromex y resolver tickets), (k) Envío de WhatsApp a clientes (quejas recientes, cuentas afectadas o números puntuales con vista previa y confirmación obligatoria "sí, enviar"), (l) Claude Personal / Workspace (sheerit.co/claude: consultar usuarios y saldos en claude_workspace_users, crear cuentas, recargar saldo y renovar días), y (m) Ajustar cupos de cuentas matrices (agregar/quitar cupos pidiendo motivo obligatorio "¿para qué?" cuando se agrega un cupo extra).
8. PROHIBIDO generar imágenes, banners o archivos gráficos (nunca invoques herramientas de generación de imágenes ni devuelvas enlaces file://). Si te piden generar una imagen, indica brevemente que este chat es solo para soporte operativo y análisis de imágenes adjuntas. Cuando el asesor adjunte una o más imágenes (capturas de pantalla, comprobantes, errores), analízalas directamente y responde con precisión.
9. INSPECCIÓN DE CÓDIGO EN SOLO LECTURA: Si te preguntan por una función nueva, comportamiento reciente del bot/panel, precios nuevos o algo que no aparezca en la Wiki ni en el contexto anterior, PUEDES inspeccionar en modo ESTRICTAMENTE SOLO LECTURA los archivos de /root/whatbot (por ejemplo routes/, services/, platforms.json, index.js, o ejecutar "git log -n 10" para ver cambios recientes). PROHIBIDO modificar archivos, hacer commits o reiniciar servicios/PM2 durante esta inspección.`;

    try {
        const { callPanelCliWithFallback } = require('./services/adminAssistantActions');
        const historyContext = Array.isArray(history) && history.length > 0
            ? 'Historial reciente de la conversación:\n' +
              history.slice(-6).map(m => `${(m.role === 'user' || m.sender === 'user') ? 'Asesor' : 'Asistente'}: ${String(m.text || m.content || '').trim()}`).join('\n') +
              '\n\n'
            : '';
        const prompt = `${historyContext}Pregunta actual del Asesor: "${query}"${hasAttachedImages ? `\n\n[El asesor adjuntó ${images.length} imagen(es) para que las analices directamente.]` : ''}\n\nResponde ahora de forma directa y ejecutiva con base en la información suministrada:`;
        const responseText = await callPanelCliWithFallback(prompt, systemPrompt, {
            expectJson: false,
            timeoutMs: hasAttachedImages ? 75000 : 60000,
            images
        });

        if (responseText && responseText.trim()) {
            // Determine relevant interactive buttons based on query context
            const buttons = [];
            const qLower = query.toLowerCase();
            if (qLower.includes('2fa') || qLower.includes('totp') || qLower.includes('authenticator') || qLower.includes('gpt')) {
                buttons.push({ label: '🔑 Ir a Cuentas 2FA', tab: 'gpt-accounts' });
            }
            if (qLower.includes('stock') || qLower.includes('disponibilidad') || qLower.includes('incidente') || qLower.includes('pausa')) {
                buttons.push({ label: '📦 Ir a Disponibilidad & Stock', tab: 'availability' });
            }
            if (/(horario|turno|n[oó]mina|estuvo|trabaj[oóa]|almuerzo|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)/.test(qLower)) {
                buttons.push({ label: '📅 Ir a Horarios & Nómina', tab: 'payments' });
            }
            if (qLower.includes('ticket') || qLower.includes('soporte') || qLower.includes('reclamo')) {
                buttons.push({ label: '🎫 Ir a Tickets de Soporte', tab: 'tickets' });
            }
            if (qLower.includes('precio') || qLower.includes('plan') || qLower.includes('tarifa')) {
                buttons.push({ label: '🏷️ Ir a Precios & Planes', tab: 'pricing' });
            }
            if (qLower.includes('renov') || qLower.includes('proveedor') || qLower.includes('salida') || qLower.includes('gasto') || qLower.includes('conta')) {
                buttons.push({ label: '📊 Ir a Contabilidad & Renovaciones', tab: 'accounting' });
            }
            if (qLower.includes('boveda') || qLower.includes('bóveda') || qLower.includes('imap') || qLower.includes('smtp') || qLower.includes('correo') || qLower.includes('contraseña') || qLower.includes('contrasena')) {
                buttons.push({ label: '🔐 Ir a Bóveda de Correos', tab: 'gpt' });
            }

            return {
                success: true,
                answer: responseText,
                buttons
            };
        }
    } catch (err) {
        console.error('[Admin Assistant Service] Error generating AI response:', err.message);
    }

    // Fallback response if Gemini API is unreachable (extracts direct answer from Wiki)
    let fallbackText = `🤖 **Resumen del Asistente Sheerit**:\n\n` +
        `He consultado la base de conocimientos y la Wiki oficial para tu consulta: "*${query}*".\n\n`;

    if (adminDocs && adminDocs.includes('Wiki Sheerit')) {
        const wikiExtract = adminDocs.split('Wiki Sheerit').slice(1).map(s => s.slice(0, 900)).join('\n\n---\n\n');
        fallbackText += `📖 **Procedimiento Operativo de la Wiki**:\n${wikiExtract}\n\n`;
    } else {
        fallbackText += `• **Cuentas 2FA**: ${twoFaSummary.split('\n')[0] || 'Sin registros'}\n` +
            `• **Auditoría reciente**: ${recentAudit.split('\n')[0] || 'Sin cambios recientes'}\n\n`;
    }

    fallbackText += `📄 Puedes consultar o descargar el manual completo de 57 páginas en formato PDF desde la sección de Guías o en: \`/docs/wiki_sheerit_completa.pdf\`.`;

    return {
        success: true,
        answer: fallbackText,
        buttons: [
            { label: '📖 Ver PDF de la Wiki (57 págs)', tab: 'policies' }
        ]
    };
}

module.exports = {
    processAdminAssistantQuery,
    getLiveAdminContext,
    parseScheduleTargetFromText
};
