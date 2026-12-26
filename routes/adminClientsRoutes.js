const express = require('express');
const fs = require('fs');
const path = require('path');
const { pool } = require('../database');
const { isAdminAuthorized } = require('../middleware/requireAdminAuth');
const { getAccountsByPhone } = require('../apiService');
const { recordNewSale } = require('../salesRegistryService');

const ROOT_DIR = path.resolve(__dirname, '..');

let historicalRawColReady = false;
async function ensureHistoricalRawRowColumn(dbPool) {
    if (historicalRawColReady || !dbPool) return;
    try {
        await dbPool.query('ALTER TABLE excel_historical_records ADD COLUMN raw_row_json LONGTEXT NULL');
    } catch (_) {}
    historicalRawColReady = true;
}

function registerAdminClientsRoutes(app, ctx) {
app.get('/api/admin/stats', async (req, res) => {
    try {
        const { fetchCustomersData, getJsDateFromExcel, fetchHistoricoData } = require('../apiService');
        const { pool } = require('../database');
const { isAdminAuthorized } = require('../middleware/requireAdminAuth');
        const { timeframe } = req.query; // 'last_30_days', 'last_6_months', 'this_month', 'all_time'

        const clients = await fetchCustomersData();
        const now = new Date();
        now.setHours(0, 0, 0, 0);

        const stats = {
            totalClients: clients.length,
            byPlatform: {},
            byStatus: { active: 0, expired: 0, warning: 0 },
            expirations: { next7Days: 0, next15Days: 0, next30Days: 0 },
            revenueEstimate: 0,
            historyTrend: [],
            newsCount: 0,
            renewalsCount: 0,
            churnedCount: 0,
            financials: { totalIncome: 0, totalExpense: 0, netProfit: 0, trend: [] },
            loyalty: { topPurchasers: [], topRenewals: [], topSpenders: [] }
        };

        let historico = {};
        try {
            historico = await fetchHistoricoData();
        } catch (hErr) {
            console.error("[Stats API] Failed to fetch historico for calculations:", hErr.message);
        }

        const activePhones = new Set(clients.map(c => {
            const num = (c.numero || c.Numero || "").toString().replace(/\D/g, "");
            return num.slice(-10);
        }).filter(Boolean));

        clients.forEach(c => {
            const plat = (c.Streaming || 'Otros').split(' ')[0] || 'Otros';
            stats.byPlatform[plat] = (stats.byPlatform[plat] || 0) + 1;

            const dateVal = c.deben || c.vencimiento;
            if (dateVal) {
                const venc = getJsDateFromExcel(dateVal);
                if (venc && !isNaN(venc.getTime())) {
                    venc.setHours(0, 0, 0, 0);
                    const diffTime = venc.getTime() - now.getTime();
                    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

                    if (diffDays < 0) {
                        stats.byStatus.expired++;
                    } else if (diffDays <= 5) {
                        stats.byStatus.warning++;
                        stats.byStatus.active++;
                    } else {
                        stats.byStatus.active++;
                    }

                    if (diffDays >= 0 && diffDays <= 7) stats.expirations.next7Days++;
                    if (diffDays >= 0 && diffDays <= 15) stats.expirations.next15Days++;
                    if (diffDays >= 0 && diffDays <= 30) stats.expirations.next30Days++;
                }
            }

            // Calculate New vs Renewal
            const cleanPhone = (c.numero || c.Numero || "").toString().replace(/\D/g, "");
            const targetTail = cleanPhone.slice(-10);
            const histKey = Object.keys(historico).find(k => k.endsWith(targetTail));
            const histRecord = histKey ? historico[histKey] : null;

            if (histRecord && histRecord.historial && histRecord.historial.length > 0) {
                const currentPlat = (c.Streaming || "").toLowerCase().trim();
                const hasPriorPurchase = histRecord.historial.some(h => {
                    const prevPlat = (h.streaming || "").toLowerCase().trim();
                    return prevPlat.includes(currentPlat) || currentPlat.includes(prevPlat);
                });
                if (hasPriorPurchase) {
                    stats.renewalsCount++;
                } else {
                    stats.newsCount++;
                }
            } else {
                stats.newsCount++;
            }
        });

        // Calculate Churn (Desistidos) - Active in the last 45 days of history but not in current list
        const fortyFiveDaysAgo = new Date();
        fortyFiveDaysAgo.setDate(now.getDate() - 45);

        for (const phone in historico) {
            const tail = phone.slice(-10);
            if (!activePhones.has(tail)) {
                const clientObj = historico[phone];
                if (clientObj && Array.isArray(clientObj.historial) && clientObj.historial.length > 0) {
                    let latestDate = null;
                    clientObj.historial.forEach(h => {
                        const d = getJsDateFromExcel(h.vencimiento || h.fecha_corte);
                        if (d && !isNaN(d.getTime())) {
                            if (!latestDate || d > latestDate) {
                                latestDate = d;
                            }
                        }
                    });

                    if (latestDate && latestDate >= fortyFiveDaysAgo && latestDate <= now) {
                        stats.churnedCount++;
                    }
                }
            }
        }

        // Cargar tendencia histórica de ventas
        try {
            const monthCounts = {};

            for (const phone in historico) {
                const clientObj = historico[phone];
                if (clientObj && Array.isArray(clientObj.historial)) {
                    clientObj.historial.forEach(h => {
                        const dateVal = h.deben || h.vencimiento || h.fecha_corte;
                        if (dateVal) {
                            const date = getJsDateFromExcel(dateVal);
                            if (date && !isNaN(date.getTime())) {
                                const monthName = date.toLocaleDateString('es-ES', { month: 'short' });
                                const year = date.getFullYear();
                                const key = `${monthName} ${year}`;
                                monthCounts[key] = (monthCounts[key] || 0) + 1;
                            }
                        }
                    });
                }
            }

            const trend = Object.entries(monthCounts).map(([name, ventas]) => {
                const parts = name.split(' ');
                const months = {
                    ene: 0, feb: 1, mar: 2, abr: 3, may: 4, jun: 5,
                    jul: 6, ago: 7, sep: 8, oct: 9, nov: 10, dic: 11
                };
                const m = months[parts[0].toLowerCase().substring(0, 3)] || 0;
                const y = parseInt(parts[1]) || 2026;
                const sortKey = y * 12 + m;
                return { name, ventas, sortKey };
            })
                .sort((a, b) => a.sortKey - b.sortKey)
                .slice(-8)
                .map(({ name, ventas }) => ({ name, ventas }));

            stats.historyTrend = trend;
        } catch (histErr) {
            console.error("[Stats API] Error computing history trend:", histErr.message);
        }

        // ---- NUEVOS CÁLCULOS FINANCIEROS Y FIDELIZACIÓN ----
        let dateFilterCashFlow = "";
        let dateFilterExcel = "";

        if (timeframe === 'last_30_days') {
            dateFilterCashFlow = "WHERE entry_date >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)";
            dateFilterExcel = "WHERE vencimiento >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)";
        } else if (timeframe === 'last_6_months') {
            dateFilterCashFlow = "WHERE entry_date >= DATE_SUB(CURDATE(), INTERVAL 6 MONTH)";
            dateFilterExcel = "WHERE vencimiento >= DATE_SUB(CURDATE(), INTERVAL 6 MONTH)";
        } else if (timeframe === 'this_month') {
            dateFilterCashFlow = "WHERE entry_date >= DATE_FORMAT(CURDATE(), '%Y-%m-01')";
            dateFilterExcel = "WHERE vencimiento >= DATE_FORMAT(CURDATE(), '%Y-%m-01')";
        }

        // Finanzas (fusionando cash_flow_entries en vivo con snapshots consolidados para meses históricos parciales)
        try {
            const bogotaNow = new Date(Date.now() - 5 * 3600 * 1000);
            const currentYm = `${bogotaNow.getUTCFullYear()}-${String(bogotaNow.getUTCMonth() + 1).padStart(2, '0')}`;
            const MONTH_SHORT_ES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
            const formatYmLabel = (ym) => {
                const [yy, mm] = String(ym || '').split('-');
                const mIdx = Number(mm) - 1;
                return (yy && mIdx >= 0 && mIdx < 12) ? `${MONTH_SHORT_ES[mIdx]} ${yy}` : ym;
            };

            const isMonthlyMergeRange = timeframe === 'all_time' || timeframe === 'last_6_months' || !timeframe;

            if (isMonthlyMergeRange) {
                let minYm = null;
                let maxMonthsLimit = 120;
                if (timeframe === 'last_6_months') {
                    const startD = new Date(Date.UTC(bogotaNow.getUTCFullYear(), bogotaNow.getUTCMonth() - 5, 1));
                    minYm = `${startD.getUTCFullYear()}-${String(startD.getUTCMonth() + 1).padStart(2, '0')}`;
                    maxMonthsLimit = 12;
                }

                const cfWhere = minYm ? "WHERE DATE_FORMAT(entry_date, '%Y-%m') >= ?" : "";
                const cfParams = minYm ? [minYm] : [];
                const snapWhere = minYm ? "WHERE period_month >= ?" : "";
                const snapParams = minYm ? [minYm] : [];

                const [[cfMonthly], [snapMonthly]] = await Promise.all([
                    pool.query(`
                        SELECT
                            DATE_FORMAT(entry_date, '%Y-%m') AS ym,
                            SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END) AS income,
                            SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END) AS expense
                        FROM cash_flow_entries
                        ${cfWhere}
                        GROUP BY ym
                        ORDER BY ym ASC
                        LIMIT ?
                    `, [...cfParams, maxMonthsLimit]),
                    pool.query(`
                        SELECT period_month AS ym, estimated_income, estimated_expense
                        FROM monthly_accounting_snapshots
                        ${snapWhere}
                        ORDER BY period_month ASC
                        LIMIT ?
                    `, [...snapParams, maxMonthsLimit]).catch(() => [[]])
                ]);

                const cfByYm = new Map();
                for (const r of (cfMonthly || [])) {
                    if (!r.ym) continue;
                    cfByYm.set(r.ym, {
                        income: Math.round(Number(r.income || 0)),
                        expense: Math.round(Number(r.expense || 0))
                    });
                }
                const snapByYm = new Map();
                for (const s of (snapMonthly || [])) {
                    if (!s.ym) continue;
                    snapByYm.set(s.ym, {
                        income: Math.round(Number(s.estimated_income || 0)),
                        expense: Math.round(Number(s.estimated_expense || 0))
                    });
                }

                const allYms = Array.from(new Set([...cfByYm.keys(), ...snapByYm.keys()]))
                    .filter(ym => /^\d{4}-\d{2}$/.test(ym))
                    .sort((a, b) => a.localeCompare(b));

                let totalInc = 0;
                let totalExp = 0;
                stats.financials.trend = allYms.map(ym => {
                    const cf = cfByYm.get(ym) || { income: 0, expense: 0 };
                    const snap = snapByYm.get(ym) || null;
                    const useSnap = ym < currentYm && snap && snap.income > 0 && cf.income < snap.income * 0.6;
                    const ingresos = useSnap ? snap.income : cf.income;
                    const egresos = useSnap ? snap.expense : cf.expense;
                    totalInc += ingresos;
                    totalExp += egresos;
                    return {
                        ym,
                        name: formatYmLabel(ym),
                        ingresos,
                        egresos,
                        ganancias: ingresos - egresos,
                        source: useSnap ? 'snapshot' : 'cash_flow'
                    };
                });
                stats.financials.totalIncome = totalInc;
                stats.financials.totalExpense = totalExp;
                stats.financials.netProfit = totalInc - totalExp;
            } else {
                const [flowSummary] = await pool.query(`
                    SELECT
                        SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END) as total_income,
                        SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END) as total_expense
                    FROM cash_flow_entries
                    ${dateFilterCashFlow}
                `);
                if (flowSummary.length > 0) {
                    stats.financials.totalIncome = Math.round(flowSummary[0].total_income || 0);
                    stats.financials.totalExpense = Math.round(flowSummary[0].total_expense || 0);
                    stats.financials.netProfit = stats.financials.totalIncome - stats.financials.totalExpense;
                }

                const [flowTrend] = await pool.query(`
                    SELECT
                        DATE_FORMAT(entry_date, '%Y-%m') as ym,
                        SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END) as income,
                        SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END) as expense
                    FROM cash_flow_entries
                    ${dateFilterCashFlow}
                    GROUP BY ym
                    ORDER BY ym ASC
                `);
                stats.financials.trend = flowTrend.map(f => ({
                    ym: f.ym,
                    name: formatYmLabel(f.ym),
                    ingresos: Math.round(f.income || 0),
                    egresos: Math.round(f.expense || 0),
                    ganancias: Math.round((f.income || 0) - (f.expense || 0))
                }));
            }
        } catch (fErr) {
            console.error("[Stats API] Error calculating financials:", fErr.message);
        }

        // Fidelización / Mejores Clientes
        const getCustomerNameMap = async () => {
            const [rows] = await pool.query('SELECT phone, fullname FROM customers');
            const map = {};
            rows.forEach(r => { map[r.phone] = r.fullname; });
            return map;
        };

        try {
            const nameMap = await getCustomerNameMap();

            // 1. Clientes con más plataformas
            const [purchRows] = await pool.query(`
                SELECT customer_phone, COUNT(DISTINCT streaming_platform) as count 
                FROM excel_historical_records 
                ${dateFilterExcel}
                GROUP BY customer_phone 
                ORDER BY count DESC 
                LIMIT 5
            `);
            stats.loyalty.topPurchasers = await Promise.all(purchRows.map(async r => {
                let name = nameMap[r.customer_phone];
                if (!name) {
                    const [profRows] = await pool.query('SELECT profile_name FROM excel_historical_records WHERE customer_phone = ? AND profile_name IS NOT NULL LIMIT 1', [r.customer_phone]);
                    name = profRows.length > 0 ? profRows[0].profile_name : `Cliente (${r.customer_phone.slice(-4)})`;
                }
                return { phone: r.customer_phone, name, count: r.count };
            }));

            // 2. Clientes con más renovaciones
            const [renewRows] = await pool.query(`
                SELECT customer_phone, COUNT(*) as count 
                FROM excel_historical_records 
                ${dateFilterExcel}
                GROUP BY customer_phone 
                ORDER BY count DESC 
                LIMIT 5
            `);
            stats.loyalty.topRenewals = await Promise.all(renewRows.map(async r => {
                let name = nameMap[r.customer_phone];
                if (!name) {
                    const [profRows] = await pool.query('SELECT profile_name FROM excel_historical_records WHERE customer_phone = ? AND profile_name IS NOT NULL LIMIT 1', [r.customer_phone]);
                    name = profRows.length > 0 ? profRows[0].profile_name : `Cliente (${r.customer_phone.slice(-4)})`;
                }
                return { phone: r.customer_phone, name, count: r.count };
            }));

            // 3. Clientes con mayor inversión
            // Se usa el precio real de la plataforma (o amount_paid si es un valor de precio real <= 35000)
            // Se previene la corrupción por fechas de Excel en la columna 'deben' (ej: 29042026 o seriales 46202)
            const [spentRows] = await pool.query(`
                SELECT 
                    h.customer_phone, 
                    SUM(
                        CASE 
                            WHEN h.amount_paid > 0 AND h.amount_paid <= 35000 THEN h.amount_paid
                            WHEN sp.normal_price IS NOT NULL THEN sp.normal_price
                            ELSE 13000
                        END
                    ) as count 
                FROM excel_historical_records h
                LEFT JOIN streaming_prices sp ON UPPER(TRIM(h.streaming_platform)) = UPPER(TRIM(sp.platform))
                ${dateFilterExcel ? dateFilterExcel.replace(/customer_phone/g, 'h.customer_phone') : ''}
                GROUP BY h.customer_phone 
                ORDER BY count DESC 
                LIMIT 5
            `);
            stats.loyalty.topSpenders = await Promise.all(spentRows.map(async r => {
                let name = nameMap[r.customer_phone];
                if (!name) {
                    const [profRows] = await pool.query('SELECT profile_name FROM excel_historical_records WHERE customer_phone = ? AND profile_name IS NOT NULL LIMIT 1', [r.customer_phone]);
                    name = profRows.length > 0 ? profRows[0].profile_name : `Cliente (${r.customer_phone.slice(-4)})`;
                }
                return { phone: r.customer_phone, name, count: Math.round(r.count || 0) };
            }));
        } catch (lErr) {
            console.error("[Stats API] Error calculating loyalty stats:", lErr.message);
        }

        res.json(stats);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Endpoint: Volumen de mensajes entrantes de clientes por hora y franja (para planear turnos)
app.get('/api/admin/analytics/hourly-volume', async (req, res) => {
    try {
        const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 90);
        const { pool } = require('../database');
const { isAdminAuthorized } = require('../middleware/requireAdminAuth');

        const [hourlyRows] = await pool.query(
            `SELECT HOUR(created_at) AS hr,
                    COUNT(*) AS incoming_msgs,
                    COUNT(DISTINCT chat_id) AS unique_clients
             FROM messages
             WHERE is_from_me = 0
               AND chat_id NOT LIKE '%@g.us'
               AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
             GROUP BY hr
             ORDER BY hr ASC`,
            [days]
        );

        const [blockRows] = await pool.query(
            `SELECT CASE
                        WHEN HOUR(created_at) BETWEEN 8 AND 14 THEN 'morning'
                        WHEN HOUR(created_at) BETWEEN 15 AND 22 THEN 'evening'
                        ELSE 'night'
                    END AS block_key,
                    COUNT(*) AS incoming_msgs,
                    COUNT(DISTINCT chat_id) AS unique_clients
             FROM messages
             WHERE is_from_me = 0
               AND chat_id NOT LIKE '%@g.us'
               AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
             GROUP BY block_key`,
            [days]
        );

        const hourMap = new Map();
        for (const r of hourlyRows) {
            hourMap.set(Number(r.hr), {
                incomingMsgs: Number(r.incoming_msgs || 0),
                uniqueClients: Number(r.unique_clients || 0)
            });
        }

        const hours = [];
        let totalIncoming = 0;
        let peakHour = null;

        for (let h = 0; h < 24; h++) {
            const entry = hourMap.get(h) || { incomingMsgs: 0, uniqueClients: 0 };
            totalIncoming += entry.incomingMsgs;
            const obj = {
                hour: h,
                label: `${String(h).padStart(2, '0')}:00`,
                incomingMsgs: entry.incomingMsgs,
                uniqueClients: entry.uniqueClients,
                avgPerDay: Number((entry.incomingMsgs / days).toFixed(1))
            };
            hours.push(obj);
            if (!peakHour || obj.incomingMsgs > peakHour.incomingMsgs) {
                peakHour = obj;
            }
        }

        const blockDefs = [
            { key: 'morning', label: 'Mañana (8 AM – 3 PM)' },
            { key: 'evening', label: 'Tarde / Noche (3 PM – 11 PM)' },
            { key: 'night', label: 'Madrugada (11 PM – 8 AM)' }
        ];
        const blockRawMap = new Map(blockRows.map(r => [r.block_key, r]));
        const blocks = blockDefs.map(def => {
            const raw = blockRawMap.get(def.key);
            const incomingMsgs = Number(raw?.incoming_msgs || 0);
            const uniqueClients = Number(raw?.unique_clients || 0);
            return {
                key: def.key,
                label: def.label,
                incomingMsgs,
                uniqueClients,
                pct: totalIncoming > 0 ? Math.round((incomingMsgs / totalIncoming) * 100) : 0
            };
        });

        let best6hWindow = {
            startHour: 8,
            endHour: 14,
            label: '08:00 – 14:00',
            incomingMsgs: 0,
            pct: 0
        };
        for (let start = 8; start <= 17; start++) {
            let sum = 0;
            for (let h = start; h < start + 6; h++) {
                sum += hours[h]?.incomingMsgs || 0;
            }
            if (sum > best6hWindow.incomingMsgs) {
                best6hWindow = {
                    startHour: start,
                    endHour: start + 6,
                    label: `${String(start).padStart(2, '0')}:00 – ${String(start + 6).padStart(2, '0')}:00`,
                    incomingMsgs: sum,
                    pct: totalIncoming > 0 ? Math.round((sum / totalIncoming) * 100) : 0
                };
            }
        }

        res.json({
            success: true,
            days,
            totalIncoming,
            hours,
            blocks,
            peakHour,
            best6hWindow
        });
    } catch (e) {
        console.error('[Hourly Volume API] Error:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

// Endpoint: Analítica de Lidia Real & Cuentas Problemáticas (excluye pedidos rutinarios de códigos; pondera enojo, esperas largas, reembolsos y caídas)
app.get('/api/admin/analytics/support-pain', async (req, res) => {
    try {
        const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 180);
        const { fetchRawData } = require('../apiService');
        const { pool } = require('../database');
const { isAdminAuthorized } = require('../middleware/requireAdminAuth');

        const detectPlatform = (rawText) => {
            const t = String(rawText || '').toLowerCase();
            if (t.includes('netflix')) return 'NETFLIX';
            if (t.includes('disney')) return 'DISNEY';
            if (t.includes('claude') || t.includes('claucode')) return 'CLAUDE';
            if (t.includes('gpt') || t.includes('chatgpt')) return 'CHATGPT';
            if (t.includes('prime') || t.includes('amazon')) return 'AMAZON PRIME';
            if (t.includes('hbo') || /\bmax\b/.test(t)) return 'HBO / MAX';
            if (t.includes('apple') || t.includes('icloud')) return 'APPLE';
            if (t.includes('youtube') || t.includes('you tube')) return 'YOUTUBE';
            if (t.includes('spotify')) return 'SPOTIFY';
            if (t.includes('gemini')) return 'GEMINI';
            if (t.includes('paramount')) return 'PARAMOUNT';
            if (t.includes('crunchy')) return 'CRUNCHYROLL';
            if (t.includes('vix')) return 'VIX';
            if (t.includes('canva')) return 'CANVA';
            if (t.includes('platzi')) return 'PLATZI';
            if (t.includes('microsoft') || t.includes('office')) return 'MICROSOFT';
            return null;
        };

        // Pedidos rutinarios de código/link (se excluyen de la lidia real si no hay enojo o falla grave)
        const CODE_ONLY_REGEX = /(c[oó]digo|enlace|link|verificaci[oó]n|2fa|token|otp|inicio de sesi[oó]n)/i;
        // Señales de enojo, frustración, espera larga o reclamo serio
        const ANGER_REGEX = /(molest|enojad|rabia|p[eé]sim|horrible|estafa|robo|reembolso|devolv|devoluci|cancelar|no me responden|nadie responde|llevo (horas|d[ií]as|esperando|rato|tiempo)|demasiado|otra vez|siempre lo mismo|mal servicio|mala atenci[oó]n|me cans[eé]|perdiendo|harto|terrible|inaceptable|reclamo|queja|urgente|qu[eé] demora|mucho tiempo|sin respuesta|no solucionan|no sirve para nada)/i;
        // Fallas técnicas reales (caídas, bloqueos, expulsiones, claves inválidas — SIN incluir simples códigos)
        const REAL_PROBLEM_REGEX = /(no funciona|no sirve|error|clave|contrase|password|hogar|sac[oó]|expuls|bloque|ca[ií]da|no deja|problema|incorrecta|inv[aá]lid|plan familiar|familia|vencid|suspend|sin servicio|no entra|no accede|dispositivo|cerr[oó] sesi[oó]n|pantalla|l[ií]mite)/i;

        const classifyRealCause = (text, isAngry) => {
            const t = String(text || '').toLowerCase();
            if (isAngry) return 'enojo_queja';
            if (/(clave|contrase|password|incorrecta|inv[aá]lid|no entra|no accede)/i.test(t)) return 'clave_acceso';
            if (/(no funciona|no sirve|error|ca[ií]da|sin servicio|suspend|vencid|plan familiar|familia|expuls|sac[oó]|bloque|cerr[oó] sesi|hogar|viaje|dispositivo|pantalla|l[ií]mite|no deja)/i.test(t)) return 'caida_bloqueo';
            return 'otros';
        };

        const [rawRows, [msgRows], [refundRows], [heavyRows]] = await Promise.all([
            fetchRawData().catch(() => []),
            pool.query(
                `SELECT id, chat_id, body, is_from_me, UNIX_TIMESTAMP(created_at) AS ts_sec,
                        CONVERT_TZ(created_at, '+00:00', '-05:00') AS hora_col
                 FROM messages
                 WHERE body IS NOT NULL AND body != ''
                   AND created_at >= NOW() - INTERVAL ? DAY
                 ORDER BY id ASC
                 LIMIT 14000`,
                [days]
            ),
            pool.query(
                `SELECT platform, reason, net_refund_amount, refund_date
                 FROM refunds_log
                 WHERE created_at >= NOW() - INTERVAL ? DAY`,
                [days]
            ).catch(() => [[]]),
            pool.query(
                `SELECT title, description, status, created_at
                 FROM heavy_tickets
                 WHERE created_at >= NOW() - INTERVAL ? DAY`,
                [days]
            ).catch(() => [[]])
        ]);

        const activeCounts = {};
        for (const r of (rawRows || [])) {
            const hasClient = Boolean((r.Nombre && String(r.Nombre).trim()) || (r.numero && String(r.numero).replace(/\D/g, '').length >= 7));
            if (!hasClient) continue;
            const plat = detectPlatform(r.Streaming || r.Plataforma || '');
            if (!plat) continue;
            activeCounts[plat] = (activeCounts[plat] || 0) + 1;
        }

        const statsMap = {};
        const ensureEntry = (plat) => {
            if (!statsMap[plat]) {
                statsMap[plat] = {
                    platform: plat,
                    activeClients: activeCounts[plat] || 0,
                    totalMsgs: 0,
                    supportMsgs: 0,
                    codeRequests: 0,
                    angerMsgs: 0,
                    longWaitCount: 0,
                    waitTotalMin: 0,
                    waitSamples: 0,
                    refundsCount: 0,
                    heavyTicketsCount: 0,
                    uniqueClientsSet: new Set(),
                    supportClientsSet: new Set(),
                    causes: { enojo_queja: 0, caida_bloqueo: 0, clave_acceso: 0, espera_larga: 0, otros: 0 },
                    samples: []
                };
            }
            return statsMap[plat];
        };

        for (const plat of Object.keys(activeCounts)) {
            ensureEntry(plat);
        }

        // Agrupar mensajes por chat_id (ya vienen en orden cronológico ASC) para medir tiempos de espera reales
        const msgsByChat = new Map();
        for (const m of (msgRows || [])) {
            const cid = String(m.chat_id || '');
            if (!cid) continue;
            if (!msgsByChat.has(cid)) msgsByChat.set(cid, []);
            msgsByChat.get(cid).push(m);
        }

        for (const [cid, chatMsgs] of msgsByChat.entries()) {
            const phone = cid.replace(/@.*/, '');
            for (let i = 0; i < chatMsgs.length; i++) {
                const m = chatMsgs[i];
                if (Number(m.is_from_me) !== 0) continue;
                const body = String(m.body || '').trim();
                if (!body) continue;
                const plat = detectPlatform(body);
                if (!plat) continue;

                const entry = ensureEntry(plat);
                entry.totalMsgs++;
                if (phone) entry.uniqueClientsSet.add(phone);

                const isAngry = ANGER_REGEX.test(body);
                const isCodeOnly = CODE_ONLY_REGEX.test(body) && !isAngry && !/(no funciona|no sirve|bloque|expuls|sac[oó]|ca[ií]da|suspend|sin servicio|plan familiar|incorrecta)/i.test(body);

                if (isCodeOnly) {
                    entry.codeRequests++;
                    continue;
                }

                const isRealProblem = isAngry || REAL_PROBLEM_REGEX.test(body);
                if (!isRealProblem) continue;

                entry.supportMsgs++;
                if (phone) entry.supportClientsSet.add(phone);
                if (isAngry) entry.angerMsgs++;

                // Medir tiempo de espera real hasta la primera respuesta saliente (is_from_me = 1)
                let waitMin = null;
                for (let j = i + 1; j < chatMsgs.length; j++) {
                    if (Number(chatMsgs[j].is_from_me) === 1) {
                        const diffMin = Math.round((Number(chatMsgs[j].ts_sec) - Number(m.ts_sec)) / 60);
                        if (diffMin >= 0 && diffMin <= 720) {
                            waitMin = diffMin;
                        }
                        break;
                    }
                }
                const isLongWait = waitMin !== null && waitMin >= 30;
                if (waitMin !== null) {
                    entry.waitTotalMin += waitMin;
                    entry.waitSamples++;
                }
                if (isLongWait) {
                    entry.longWaitCount++;
                    entry.causes.espera_larga++;
                }

                const cause = classifyRealCause(body, isAngry);
                entry.causes[cause] = (entry.causes[cause] || 0) + 1;

                // Priorizar muestras de enojo o espera larga para que el asesor vea los líos reales primero
                const sampleObj = {
                    phone,
                    text: body.slice(0, 180),
                    cause,
                    isAngry,
                    waitMin,
                    date: m.hora_col ? String(m.hora_col).slice(0, 16).replace('T', ' ') : ''
                };
                if (isAngry || isLongWait) {
                    entry.samples.unshift(sampleObj);
                    if (entry.samples.length > 8) entry.samples.pop();
                } else if (entry.samples.length < 8) {
                    entry.samples.push(sampleObj);
                }
            }
        }

        // Sumar reembolsos reales por plataforma
        for (const rf of (refundRows || [])) {
            const plat = detectPlatform(rf.platform || rf.reason || '');
            if (!plat) continue;
            const entry = ensureEntry(plat);
            entry.refundsCount++;
        }

        // Sumar tickets pesados por plataforma
        for (const ht of (heavyRows || [])) {
            const plat = detectPlatform(`${ht.title || ''} ${ht.description || ''}`);
            if (!plat) continue;
            const entry = ensureEntry(plat);
            entry.heavyTicketsCount++;
        }

        const platformsList = Object.values(statsMap).map(e => {
            const weightedScore =
                (e.supportMsgs * 1.0) +
                (e.angerMsgs * 2.5) +
                (e.longWaitCount * 2.0) +
                (e.refundsCount * 4.0) +
                (e.heavyTicketsCount * 3.0);
            const painIndex = e.activeClients > 0 ? Math.round((weightedScore / e.activeClients) * 100) : 0;
            const avgWaitMin = e.waitSamples > 0 ? Math.round(e.waitTotalMin / e.waitSamples) : 0;
            const causeEntries = Object.entries(e.causes).sort((a, b) => b[1] - a[1]);
            const topCause = causeEntries[0] && causeEntries[0][1] > 0 ? causeEntries[0][0] : 'ninguna';

            let promoAdvice = 'segura';
            if (painIndex >= 35 || e.refundsCount >= 2 || e.angerMsgs >= 4) {
                promoAdvice = 'evitar';
            } else if (painIndex >= 15 || e.angerMsgs >= 2 || e.longWaitCount >= 3 || e.refundsCount >= 1) {
                promoAdvice = 'cuidado';
            }

            return {
                platform: e.platform,
                activeClients: e.activeClients,
                totalMsgs: e.totalMsgs,
                supportMsgs: e.supportMsgs,
                codeRequests: e.codeRequests,
                angerMsgs: e.angerMsgs,
                longWaitCount: e.longWaitCount,
                avgWaitMin,
                refundsCount: e.refundsCount,
                heavyTicketsCount: e.heavyTicketsCount,
                uniqueClients: e.uniqueClientsSet.size,
                supportClients: e.supportClientsSet.size,
                painIndex,
                promoAdvice,
                topCause,
                causes: e.causes,
                samples: e.samples
            };
        }).sort((a, b) => b.painIndex - a.painIndex || b.angerMsgs - a.angerMsgs || b.supportMsgs - a.supportMsgs);

        const totalSupportMsgs = platformsList.reduce((acc, p) => acc + p.supportMsgs, 0);
        const totalCodeRequests = platformsList.reduce((acc, p) => acc + p.codeRequests, 0);
        const totalAngerMsgs = platformsList.reduce((acc, p) => acc + p.angerMsgs, 0);
        const totalLongWaits = platformsList.reduce((acc, p) => acc + p.longWaitCount, 0);
        const totalRefunds = platformsList.reduce((acc, p) => acc + p.refundsCount, 0);
        const avoidPlatforms = platformsList.filter(p => p.promoAdvice === 'evitar').map(p => p.platform);

        const topByPain = platformsList[0] || null;
        const topByVolume = [...platformsList].sort((a, b) => b.supportMsgs - a.supportMsgs)[0] || null;
        const globalCauses = { enojo_queja: 0, caida_bloqueo: 0, clave_acceso: 0, espera_larga: 0, otros: 0 };
        for (const p of platformsList) {
            for (const k of Object.keys(globalCauses)) {
                globalCauses[k] += p.causes[k] || 0;
            }
        }
        const topGlobalCause = Object.entries(globalCauses).sort((a, b) => b[1] - a[1])[0]?.[0] || 'ninguna';

        res.json({
            success: true,
            days,
            summary: {
                totalSupportMsgs,
                totalCodeRequests,
                totalAngerMsgs,
                totalLongWaits,
                totalRefunds,
                avoidPlatforms,
                topByPain: topByPain ? { platform: topByPain.platform, painIndex: topByPain.painIndex, supportMsgs: topByPain.supportMsgs, angerMsgs: topByPain.angerMsgs, refundsCount: topByPain.refundsCount } : null,
                topByVolume: topByVolume ? { platform: topByVolume.platform, supportMsgs: topByVolume.supportMsgs, activeClients: topByVolume.activeClients } : null,
                topGlobalCause,
                globalCauses
            },
            platforms: platformsList
        });
    } catch (e) {
        console.error('[Analytics Support Pain Error]:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

// Endpoint: Dinámica de perfiles libres y ocupados por plataforma y cuenta maestra
app.get('/api/admin/analytics/free-profiles', async (req, res) => {
    try {
        const { fetchCustomersData } = require('../apiService');
        const { getActiveMatrixAsExcelRows } = require('../services/activeMatrixDbService');
        const { getAccountFamilyInfoMap } = require('../services/adminAssistantModuleActions');

        let dataSource = 'mariadb';
        const loadRows = async () => {
            if (process.env.USE_DB_ACTIVE_MATRIX !== '0') {
                try {
                    const dbRows = await getActiveMatrixAsExcelRows();
                    if (Array.isArray(dbRows) && dbRows.length > 0) {
                        return dbRows;
                    }
                } catch (dbErr) {
                    console.warn('[FreeProfiles] Fallback a Excel por error en MariaDB:', dbErr.message);
                }
            }
            dataSource = 'excel_fallback';
            return fetchCustomersData(1, 500, false);
        };

        const [rows, familyMap] = await Promise.all([
            loadRows(),
            getAccountFamilyInfoMap().catch(() => null)
        ]);

        const isLibre = (r) => {
            const whatsapp = (r.whatsapp || r.numero || "").toString().trim();
            const nombre = (r.Nombre || "").toString().trim().toLowerCase();
            return (!whatsapp || whatsapp === "" || whatsapp === "0") && (!nombre || nombre === "" || nombre === "libre" || nombre === "disponible" || nombre === "vacio");
        };

        let totalCupos = 0;
        let totalOcupados = 0;
        let totalLibres = 0;

        const platformsMap = {};

        rows.forEach((r, idx) => {
            const streaming = (r.Streaming || "OTRO").toString().toUpperCase().trim();
            const rawCorreo = (r.correo || "").toString().trim();
            const correo = rawCorreo || "Sin correo asignado";
            const libre = isLibre(r);

            totalCupos++;
            if (libre) totalLibres++;
            else totalOcupados++;

            if (!platformsMap[streaming]) {
                platformsMap[streaming] = {
                    platform: streaming,
                    totalCupos: 0,
                    ocupados: 0,
                    libres: 0,
                    cuentasMap: {}
                };
            }
            platformsMap[streaming].totalCupos++;
            if (libre) platformsMap[streaming].libres++;
            else platformsMap[streaming].ocupados++;

            const accKey = `${streaming}__${correo.toLowerCase()}`;
            if (!platformsMap[streaming].cuentasMap[accKey]) {
                platformsMap[streaming].cuentasMap[accKey] = {
                    id: accKey,
                    platform: streaming,
                    email: rawCorreo || "Sin correo",
                    vencimiento: r.vencimiento || "",
                    total: 0,
                    ocupados: 0,
                    libres: 0,
                    profiles: []
                };
            }
            platformsMap[streaming].cuentasMap[accKey].total++;
            if (libre) platformsMap[streaming].cuentasMap[accKey].libres++;
            else platformsMap[streaming].cuentasMap[accKey].ocupados++;

            platformsMap[streaming].cuentasMap[accKey].profiles.push({
                rowNumber: r._rowNumber || idx + 2,
                nombre: r.Nombre || "",
                apellido: r.apellido || "",
                whatsapp: r.whatsapp || r.numero || "",
                pin: r["Pin perfil"] || "",
                vencimiento: r.deben || r.vencimiento || "",
                isLibre: libre
            });
        });

        const platformsList = Object.values(platformsMap).map(p => {
            const accounts = Object.values(p.cuentasMap).map(acc => {
                const emailLow = String(acc.email || '').trim().toLowerCase();
                const fam = familyMap
                    ? (familyMap.byExact.get(`${p.platform}__${emailLow}`) || familyMap.byEmail.get(emailLow) || null)
                    : null;
                return {
                    ...acc,
                    inviteLink: fam ? fam.inviteLink : '',
                    familyAddress: fam ? fam.familyAddress : '',
                    occupancyRate: Math.round((acc.ocupados / (acc.total || 1)) * 100)
                };
            }).sort((a, b) => b.libres - a.libres);

            return {
                platform: p.platform,
                totalCupos: p.totalCupos,
                ocupados: p.ocupados,
                libres: p.libres,
                totalAccounts: accounts.length,
                accountsWithFreeCount: accounts.filter(a => a.libres > 0).length,
                occupancyRate: Math.round((p.ocupados / (p.totalCupos || 1)) * 100),
                accounts
            };
        }).sort((a, b) => b.libres - a.libres);

        const allAccounts = [];
        platformsList.forEach(p => {
            p.accounts.forEach(acc => {
                allAccounts.push(acc);
            });
        });

        const exhaustedPlatforms = platformsList.filter(p => p.libres === 0).map(p => p.platform);
        const criticalPlatforms = platformsList.filter(p => p.libres > 0 && p.libres <= 2).map(p => p.platform);

        res.json({
            summary: {
                totalCupos,
                totalOcupados,
                totalLibres,
                occupancyRate: Math.round((totalOcupados / (totalCupos || 1)) * 100),
                totalAccounts: allAccounts.length,
                accountsWithFree: allAccounts.filter(a => a.libres > 0).length,
                exhaustedPlatforms,
                criticalPlatforms
            },
            platforms: platformsList,
            accounts: allAccounts.sort((a, b) => b.libres - a.libres)
        });
    } catch (e) {
        console.error("[Free Profiles API] Error:", e);
        res.status(500).json({ error: e.message });
    }
});

// Endpoint: Guardar enlace de invitación familiar y/o dirección en stream_accounts
app.post('/api/admin/account-family-info/save', express.json(), async (req, res) => {
    try {
        const { email, platform, inviteLink, familyAddress, password } = req.body || {};
        let authorized = isAdminAuthorized(req);
        if (!authorized) {
            const authHeader = req.headers.authorization || '';
            if (authHeader.startsWith('Bearer ')) {
                try {
                    const { verifySessionToken } = require('../authService');
                    if (verifySessionToken(authHeader.slice(7).trim())) authorized = true;
                } catch (_) {}
            }
        }
        if (!authorized) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        const { saveAccountFamilyInfo } = require('../services/adminAssistantModuleActions');
        const saved = await saveAccountFamilyInfo({ email, platform, inviteLink, familyAddress });
        res.json({ success: true, ...saved });
    } catch (e) {
        console.error('[Save Account Family Info Error]:', e.message);
        res.status(400).json({ success: false, error: e.message });
    }
});

// Endpoints: Saldos a Favor de Clientes (Customer Credits Wallet)
app.get('/api/admin/customer-credits', async (req, res) => {
    try {
        const { listCustomerCredits } = require('../services/customerCreditsService');
        const phone = String(req.query.phone || '').trim();
        const status = String(req.query.status || '').trim();
        const result = await listCustomerCredits({ phone, status });
        res.json({ success: true, ...result });
    } catch (e) {
        console.error('[Customer Credits GET Error]:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/admin/customer-credits/save', express.json(), async (req, res) => {
    try {
        const { phone, clientName, amount, platformHint, reason, createdBy, password } = req.body || {};
        let authorized = isAdminAuthorized(req);
        if (!authorized) {
            const authHeader = req.headers.authorization || '';
            if (authHeader.startsWith('Bearer ')) {
                try {
                    const { verifySessionToken } = require('../authService');
                    if (verifySessionToken(authHeader.slice(7).trim())) authorized = true;
                } catch (_) {}
            }
        }
        if (!authorized) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        const { addCustomerCredit } = require('../services/customerCreditsService');
        const credit = await addCustomerCredit({ phone, clientName, amount, platformHint, reason, createdBy });
        res.json({ success: true, credit });
    } catch (e) {
        console.error('[Customer Credits Save Error]:', e.message);
        res.status(400).json({ success: false, error: e.message });
    }
});

app.post('/api/admin/customer-credits/consume', express.json(), async (req, res) => {
    try {
        const { id, cancel, phone, amount, note, password } = req.body || {};
        let authorized = isAdminAuthorized(req);
        if (!authorized) {
            const authHeader = req.headers.authorization || '';
            if (authHeader.startsWith('Bearer ')) {
                try {
                    const { verifySessionToken } = require('../authService');
                    if (verifySessionToken(authHeader.slice(7).trim())) authorized = true;
                } catch (_) {}
            }
        }
        if (!authorized) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        const { cancelCustomerCredit, consumeCustomerCredit } = require('../services/customerCreditsService');
        if (cancel && id) {
            const result = await cancelCustomerCredit(id);
            return res.json({ success: true, result });
        }
        const result = await consumeCustomerCredit(phone, amount, note);
        res.json({ success: true, result });
    } catch (e) {
        console.error('[Customer Credits Consume Error]:', e.message);
        res.status(400).json({ success: false, error: e.message });
    }
});

app.get('/api/admin/client-history', async (req, res) => {
    try {
        const { phone } = req.query;
        if (!phone) return res.status(400).json({ error: 'Falta el número de teléfono' });

        const { resolveRealPhoneFromJid } = require('../billingService');
        const resolvedPhone = await resolveRealPhoneFromJid(phone.toString());
        const targetPhone = resolvedPhone || phone.toString();

        const { pool } = require('../database');
const { isAdminAuthorized } = require('../middleware/requireAdminAuth');
        const cleanPhone = targetPhone.replace(/\D/g, '');
        const targetTail = cleanPhone.slice(-10);

        if (cleanPhone.length < 7) {
            return res.json({ fullname: "", phone: cleanPhone, email: "", notes: "", subscriptions: [], purchases: [] });
        }

        // 1. Get customer info & notes
        const [custRows] = await pool.query(
            "SELECT * FROM customers WHERE phone LIKE ? OR phone = ?",
            [`%${targetTail}`, cleanPhone]
        );
        let customer = custRows[0] || { phone: cleanPhone, fullname: '', email: '', notes: '' };

        // 2. Get active/expired subscriptions from subscriptions table
        const [subRows] = await pool.query(
            "SELECT streaming_platform, account_email, account_password, profile_pin, expiration_date, status, payment_method, notes FROM subscriptions WHERE customer_phone LIKE ? OR customer_phone = ? ORDER BY expiration_date DESC",
            [`%${targetTail}`, cleanPhone]
        );

        // 3. Get approved purchases from web_sales_approved table
        const [saleRows] = await pool.query(
            "SELECT platformName, amount, createdAt, approvedAt, order_id FROM web_sales_approved WHERE whatsapp LIKE ? OR whatsapp = ? ORDER BY approvedAt DESC",
            [`%${targetTail}`, cleanPhone]
        );

        const forceSync = req.query.force === 'true';

        // Check if there are already records in the DB for this client
        const [existingDbRows] = await pool.query(
            "SELECT 1 FROM excel_historical_records WHERE customer_phone LIKE ? OR customer_phone = ? LIMIT 1",
            [`%${targetTail}`, cleanPhone]
        );

        if (forceSync || existingDbRows.length === 0) {
            // Sync matching records from Excel to DB on-demand
            try {
                const { fetchHistoricoData } = require('../apiService');
                const historicoData = await fetchHistoricoData();

                let matchedPhoneInExcel = null;
                let excelRowsToSync = [];
                let excelProfileName = "";

                for (const [keyPhone, obj] of Object.entries(historicoData)) {
                    const cleanKeyPhone = keyPhone.replace(/\D/g, '');
                    if (cleanKeyPhone.endsWith(targetTail) || targetTail.endsWith(cleanKeyPhone.slice(-10))) {
                        matchedPhoneInExcel = cleanKeyPhone;
                        excelRowsToSync = obj.historial || [];
                        excelProfileName = `${obj.nombre || ''} ${obj.apellido || ''}`.trim();
                        break;
                    }
                }

                if (excelRowsToSync.length > 0 && matchedPhoneInExcel) {
                    for (const hist of excelRowsToSync) {
                        const streaming = (hist.streaming || "").toString().trim();
                        const emailAcct = (hist.correo || "").toString().toLowerCase().trim();
                        const cutDate = (hist.fecha_corte || "").toString().trim();

                        if (!streaming || !emailAcct || !cutDate) continue;

                        // Determinar amount_paid según el precio real de la plataforma en streaming_prices
                        // En Excel la columna 'deben' contiene la fecha de vencimiento, NO un precio en pesos
                        let amountPaid = 13000;
                        try {
                            const [priceRows] = await pool.query(
                                'SELECT normal_price FROM streaming_prices WHERE UPPER(TRIM(platform)) = UPPER(TRIM(?)) LIMIT 1',
                                [streaming]
                            );
                            if (priceRows.length > 0 && priceRows[0].normal_price) {
                                amountPaid = Math.round(Number(priceRows[0].normal_price));
                            }
                        } catch (_) {}

                        // Format vencimiento
                        let vencimientoDate = null;
                        if (hist.vencimiento) {
                            const { getJsDateFromExcel } = require('../apiService');
                            const jsDate = getJsDateFromExcel(hist.vencimiento);
                            if (jsDate) {
                                vencimientoDate = jsDate.toISOString().slice(0, 10);
                            }
                        }

                        await pool.query(
                            `INSERT INTO excel_historical_records 
                                (customer_phone, streaming_platform, account_email, profile_name, profile_pin, fecha_corte, vencimiento, payment_method, amount_paid)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                             ON DUPLICATE KEY UPDATE 
                                profile_name = VALUES(profile_name),
                                profile_pin = VALUES(profile_pin),
                                vencimiento = VALUES(vencimiento),
                                payment_method = VALUES(payment_method),
                                amount_paid = VALUES(amount_paid)`,
                            [
                                matchedPhoneInExcel,
                                streaming,
                                emailAcct,
                                excelProfileName || null,
                                hist.pin_perfil || null,
                                cutDate,
                                vencimientoDate,
                                hist.metodo_pago || null,
                                amountPaid
                            ]
                        );
                    }
                }
            } catch (histErr) {
                console.error("[client-history] Error syncing excel historico to DB on-demand:", histErr.message);
            }
        }

        // Query the excel_historical_records table to return it
        let excelHistory = [];
        try {
            await ensureHistoricalRawRowColumn(pool);
            const [dbHistRows] = await pool.query(
                "SELECT id, streaming_platform AS streaming, account_email AS correo, profile_name, profile_pin, fecha_corte, vencimiento, payment_method, payment_method AS metodo_pago, amount_paid AS deben, raw_row_json FROM excel_historical_records WHERE customer_phone LIKE ? OR customer_phone = ? ORDER BY id DESC",
                [`%${targetTail}`, cleanPhone]
            );
            excelHistory = dbHistRows.map((row) => {
                let rowDetails = null;
                if (row.raw_row_json) {
                    try {
                        rowDetails = typeof row.raw_row_json === 'string'
                            ? JSON.parse(row.raw_row_json)
                            : row.raw_row_json;
                    } catch (_) {
                        rowDetails = null;
                    }
                }
                const { raw_row_json, ...rest } = row;
                return { ...rest, rowDetails };
            });
        } catch (dbHistErr) {
            console.error("[client-history] Error querying excel_historical_records from DB:", dbHistErr.message);
        }

        let validatedPayments = [];
        try {
            const { getClientValidatedPayments } = require('../paymentLogService');
            validatedPayments = await getClientValidatedPayments(targetTail);
        } catch (vpErr) {
            console.warn("[client-history] Error querying validated_payments_log:", vpErr.message);
        }

        let customBillingRules = [];
        try {
            const { getCustomBillingRulesByPhone } = require('../customBillingService');
            customBillingRules = await getCustomBillingRulesByPhone(targetTail);
        } catch (cbErr) {
            console.warn("[client-history] Error querying custom_billing_rules:", cbErr.message);
        }

        let overdueDebts = [];
        try {
            const { getPendingOverdueDebts } = require('../overdueDebtService');
            overdueDebts = await getPendingOverdueDebts(targetTail);
        } catch (odErr) {
            console.warn("[client-history] Error querying client_overdue_debts:", odErr.message);
        }

        res.json({
            fullname: customer.fullname || '',
            phone: customer.phone || cleanPhone,
            email: customer.email || '',
            notes: customer.notes || '',
            subscriptions: subRows,
            purchases: saleRows,
            excelHistory: excelHistory,
            validatedPayments: validatedPayments,
            customBillingRules: customBillingRules,
            overdueDebts: overdueDebts
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// GET Custom Billing Rules
app.get('/api/admin/custom-billing', async (req, res) => {
    try {
        const { phone } = req.query;
        const { getAllCustomBillingRules, getCustomBillingRulesByPhone } = require('../customBillingService');
        const rules = phone ? await getCustomBillingRulesByPhone(phone) : await getAllCustomBillingRules();
        res.json({ success: true, rules });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// POST Save Custom Billing Rule
app.post('/api/admin/custom-billing/save', express.json(), async (req, res) => {
    try {
        const { saveCustomBillingRule } = require('../customBillingService');
        const rules = await saveCustomBillingRule(req.body || {});
        res.json({ success: true, rules });
    } catch (e) {
        res.status(400).json({ success: false, message: e.message });
    }
});

// POST Delete Custom Billing Rule
app.post('/api/admin/custom-billing/delete', express.json(), async (req, res) => {
    try {
        const { id } = req.body || {};
        if (!id) return res.status(400).json({ success: false, message: 'Falta ID de acuerdo.' });
        const { deleteCustomBillingRule } = require('../customBillingService');
        await deleteCustomBillingRule(id);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// POST Delete / Forgive Pending Overdue Debt
app.post('/api/admin/overdue-debt/delete', express.json(), async (req, res) => {
    try {
        const { id } = req.body || {};
        if (!id) return res.status(400).json({ success: false, message: 'Falta ID de saldo pendiente.' });
        const { deleteOverdueDebt } = require('../overdueDebtService');
        await deleteOverdueDebt(id);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// GET Validated Payments & Renewals Log (Auto-OCR, Llave Bre-V, Gmail Match, Admin, Bold)
app.get('/api/admin/payments/validated', async (req, res) => {
    try {
        const { type = 'all', source = 'all', search = '', limit = '200' } = req.query;
        const { getValidatedPayments } = require('../paymentLogService');
        const data = await getValidatedPayments({ type, source, search, limit });
        res.json({ success: true, ...data });
    } catch (e) {
        console.error('❌ Error en /api/admin/payments/validated:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

// Endpoint to retrieve specific account history by email
app.get('/api/admin/account-history', async (req, res) => {
    const { email } = req.query;
    if (!email) {
        return res.status(400).json({ error: "Email is required" });
    }
    try {
        const [rows] = await pool.query(
            `SELECT h.fecha_corte, h.vencimiento, h.payment_method, h.amount_paid AS deben, h.profile_name, h.profile_pin, h.customer_phone, c.fullname AS customer_name
             FROM excel_historical_records h
             LEFT JOIN customers c ON h.customer_phone = c.phone
             WHERE h.account_email = ?
             ORDER BY h.id DESC`,
            [email.toString().trim().toLowerCase()]
        );
        res.json(rows);
    } catch (e) {
        console.error("Error retrieving account history:", e.message);
        res.status(500).json({ error: e.message });
    }
});

// Búsqueda libre en histórico por nombre, correo, teléfono o alias en raw_row_json (incluye registros antiguos sin teléfono)
app.get('/api/admin/historical-search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q || q.length < 2) {
        return res.json({ success: true, rows: [] });
    }
    try {
        const cleanDigits = q.replace(/\D/g, '');
        const likeQ = `%${q.toLowerCase()}%`;
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 300);

        const conditions = [
            'LOWER(COALESCE(h.profile_name, "")) LIKE ?',
            'LOWER(COALESCE(h.account_email, "")) LIKE ?',
            'LOWER(COALESCE(h.streaming_platform, "")) LIKE ?',
            'LOWER(COALESCE(h.raw_row_json, "")) LIKE ?'
        ];
        const params = [likeQ, likeQ, likeQ, likeQ];

        if (cleanDigits.length >= 4) {
            conditions.push('REPLACE(COALESCE(h.customer_phone, ""), " ", "") LIKE ?');
            params.push(`%${cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits}%`);
        }

        const [rows] = await pool.query(
            `SELECT h.id, h.customer_phone, h.streaming_platform AS streaming, h.account_email AS correo,
                    h.profile_name, h.profile_pin, h.fecha_corte, h.vencimiento,
                    h.payment_method, h.amount_paid AS deben, h.raw_row_json
             FROM excel_historical_records h
             WHERE ${conditions.join(' OR ')}
             ORDER BY h.id DESC
             LIMIT ?`,
            [...params, limit]
        );

        res.json({
            success: true,
            count: rows.length,
            rows: rows.map(r => {
                let rowDetails = null;
                try { rowDetails = r.raw_row_json ? JSON.parse(r.raw_row_json) : null; } catch (_) {}
                const { raw_row_json, ...rest } = r;
                return { ...rest, rowDetails };
            })
        });
    } catch (e) {
        console.error('[historical-search] Error:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

// Endpoint to save/update customer notes (conocimientos)
app.post('/api/admin/client-history/save-notes', express.json(), async (req, res) => {
    try {
        const { phone, notes, fullname, email } = req.body;
        if (!phone) return res.status(400).json({ success: false, message: 'Falta el teléfono' });

        const { resolveRealPhoneFromJid } = require('../billingService');
        const resolvedPhone = await resolveRealPhoneFromJid(phone.toString());
        const targetPhone = resolvedPhone || phone.toString();

        const { pool } = require('../database');
const { isAdminAuthorized } = require('../middleware/requireAdminAuth');
        const cleanPhone = targetPhone.replace(/\D/g, '');

        await pool.query(`
            INSERT INTO customers (phone, fullname, email, notes)
            VALUES (?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE 
                notes = VALUES(notes),
                fullname = VALUES(fullname),
                email = VALUES(email)
        `, [cleanPhone, fullname || '', email || '', notes || '']);

        res.json({ success: true, message: 'Conocimientos del cliente actualizados.' });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// Endpoint para editar la fecha de vencimiento (deben) de un cliente a gusto del administrador
const { recordActivityLog, queryActivityLogs } = require('../services/auditLogService');

function extractActor(req) {
    const email = req.body?.agentEmail || req.headers['x-agent-email'] || 'estebanavila182@outlook.com';
    const name = req.body?.agentName || req.headers['x-agent-name'] || (email === 'estebanavila182@outlook.com' ? 'Esteban' : email);
    return {
        agentEmail: String(email).trim(),
        agentName: String(name).trim()
    };
}

app.post('/api/admin/client/update-expiration', express.json(), async (req, res) => {
    try {
        const { rowNumber, phone, streaming, newDate, password } = req.body;
        if (!isAdminAuthorized(req)) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        if (!newDate) {
            return res.status(400).json({ success: false, message: 'Fecha de vencimiento requerida' });
        }

        const { updateExcelData, fetchRawData } = require('../apiService');
        const allRows = await fetchRawData();
        let targetRow = parseInt(rowNumber);
        let matchedRow = targetRow && !isNaN(targetRow) ? allRows.find(r => (r._rowNumber || r.rowNumber) === targetRow) : null;

        if (!targetRow || isNaN(targetRow)) {
            const cleanPhone = (phone || '').toString().replace(/\D/g, '');
            const target = allRows.find(r => {
                const rPhone = (r.numero || r.Numero || r.whatsapp || '').toString().replace(/\D/g, '');
                const rStreaming = (r.Streaming || r.Plataforma || '').toString().toLowerCase();
                const matchPhone = cleanPhone && rPhone.includes(cleanPhone.slice(-10));
                const matchStreaming = !streaming || rStreaming.includes(streaming.toLowerCase());
                return matchPhone && matchStreaming;
            });
            if (target) {
                targetRow = target._rowNumber || (allRows.indexOf(target) + 2);
                matchedRow = target;
            }
        }

        if (!targetRow || isNaN(targetRow)) {
            return res.status(404).json({ success: false, message: 'No se encontró la fila del cliente en Excel' });
        }

        const formattedDate = newDate.toString().trim();
        const prevDate = matchedRow ? (matchedRow.deben || matchedRow.Columna4 || matchedRow.vencimiento || '') : '';
        const updates = { "deben": formattedDate, "observaciones": `Vencimiento editado manualmente (${formattedDate})` };

        console.log(`[Admin API] Editando vencimiento en fila ${targetRow} -> ${formattedDate}`);
        const result = await updateExcelData(targetRow, updates);

        const actor = extractActor(req);
        const clientLabel = matchedRow ? `${matchedRow.Nombre || ''} ${matchedRow.apellido || ''}`.trim() : '';
        const effPhone = phone || matchedRow?.numero || '';
        const effStreaming = streaming || matchedRow?.Streaming || '';
        await recordActivityLog({
            ...actor,
            actionType: 'CLIENT_UPDATE_EXPIRATION',
            description: `Cambió vencimiento en fila #${targetRow} (${effStreaming}${clientLabel ? ` - ${clientLabel}` : ''}${effPhone ? ` / ${effPhone}` : ''}): "${prevDate || 'vacío'}" -> "${formattedDate}"`,
            metadata: { rowNumber: targetRow, phone: effPhone, streaming: effStreaming, correo: matchedRow?.correo || '', prevDate, newDate: formattedDate }
        });

        res.json({
            success: true,
            message: `Vencimiento actualizado a ${formattedDate} exitosamente.`,
            rowNumber: targetRow,
            newDate: formattedDate,
            result
        });
    } catch (e) {
        console.error("[Admin API] Error actualizando vencimiento:", e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

// Endpoint para unificar la fecha de vencimiento (deben) de TODAS las cuentas activas de un cliente
// y calcular prorrateo exacto (saldo a favor/descuento o saldo en contra/a cobrar)
app.post('/api/admin/client/unify-expiration', express.json(), async (req, res) => {
    try {
        const { phone, targetDate, previewOnly = false, saveFixedDay = false, clientName = '', password } = req.body || {};
        if (!isAdminAuthorized(req)) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        const cleanPhone = String(phone || '').replace(/\D/g, '');
        const phoneTail = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
        if (!phoneTail || phoneTail.length < 7) {
            return res.status(400).json({ success: false, message: 'Teléfono del cliente inválido.' });
        }
        const cleanTargetDate = String(targetDate || '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanTargetDate)) {
            return res.status(400).json({ success: false, message: 'Debes indicar una fecha objetivo válida (YYYY-MM-DD).' });
        }

        const [ty, tm, td] = cleanTargetDate.split('-').map(Number);
        const targetDateObj = new Date(ty, tm - 1, td);
        targetDateObj.setHours(0, 0, 0, 0);

        const { fetchRawData, updateExcelData, getJsDateFromExcel, getPlatformKnowledge } = require('../apiService');
        const { getPlatformPriceFromExcel } = require('../billingService');
        const { getCustomBillingRulesByPhone, findMatchingCustomRule, saveCustomBillingRule } = require('../customBillingService');

        const [allRows, platforms, customRules] = await Promise.all([
            fetchRawData(false),
            getPlatformKnowledge().catch(() => []),
            getCustomBillingRulesByPhone(phoneTail).catch(() => [])
        ]);

        const clientRows = [];
        for (let idx = 0; idx < (allRows || []).length; idx++) {
            const r = allRows[idx];
            if (!r) continue;
            const rPhone = String(r.numero || r.Numero || '').replace(/\D/g, '');
            if (!rPhone || !rPhone.includes(phoneTail)) continue;
            const rName = String(r.Nombre || r.nombre || r.whatsapp || '').trim();
            if (!rName || ['libre', 'disponible', 'vacio', 'vacío'].includes(rName.toLowerCase())) continue;
            clientRows.push({
                rowNumber: r._rowNumber || r.rowNumber || (idx + 2),
                row: r
            });
        }

        if (clientRows.length === 0) {
            return res.status(404).json({ success: false, message: 'No se encontraron servicios activos para este cliente en Excel.' });
        }

        const breakdown = [];
        let totalNetAdjustment = 0; // > 0 = cliente debe pagar extra (días adicionales); < 0 = saldo a favor/descuento del cliente
        let totalExtraCharge = 0;
        let totalCreditDiscount = 0;

        for (const item of clientRows) {
            const r = item.row;
            const streamingName = String(r.Streaming || r.Plataforma || 'SERVICIO').trim();
            const rawCurrentDate = r.deben || r.Columna4 || r.vencimiento || '';
            const currentDateObj = getJsDateFromExcel(rawCurrentDate);

            let currentDateISO = null;
            let diffDays = 0;
            if (currentDateObj && !isNaN(currentDateObj.getTime())) {
                const cLocal = new Date(currentDateObj.getFullYear(), currentDateObj.getMonth(), currentDateObj.getDate());
                cLocal.setHours(0, 0, 0, 0);
                currentDateISO = `${cLocal.getFullYear()}-${String(cLocal.getMonth() + 1).padStart(2, '0')}-${String(cLocal.getDate()).padStart(2, '0')}`;
                diffDays = Math.round((targetDateObj.getTime() - cLocal.getTime()) / (1000 * 60 * 60 * 24));
            }

            // Resolver precio mensual real (acuerdo personalizado primero, luego catálogo)
            const matchedRule = findMatchingCustomRule(customRules, streamingName);
            let monthlyPrice = getPlatformPriceFromExcel(r, platforms, '');
            if (matchedRule && matchedRule.mode === 'custom_price' && Number(matchedRule.custom_amount) > 0) {
                monthlyPrice = Number(matchedRule.custom_amount);
            }

            const dailyRate = monthlyPrice > 0 ? (monthlyPrice / 30) : 0;
            const adjustmentAmount = Math.round(dailyRate * diffDays); // + = a cobrar, - = saldo a favor (descuento)

            totalNetAdjustment += adjustmentAmount;
            if (adjustmentAmount > 0) totalExtraCharge += adjustmentAmount;
            if (adjustmentAmount < 0) totalCreditDiscount += Math.abs(adjustmentAmount);

            breakdown.push({
                rowNumber: item.rowNumber,
                streaming: streamingName,
                accountEmail: String(r.correo || r.Correo || '').trim(),
                currentDate: currentDateISO || 'Sin fecha',
                targetDate: cleanTargetDate,
                diffDays,
                monthlyPrice,
                adjustmentAmount
            });
        }

        const balanceStatus = totalNetAdjustment > 0
            ? 'charge_client'
            : (totalNetAdjustment < 0 ? 'client_credit' : 'even');

        if (previewOnly) {
            return res.json({
                success: true,
                preview: true,
                targetDate: cleanTargetDate,
                fixedDay: td,
                rowsCount: breakdown.length,
                breakdown,
                totalExtraCharge,
                totalCreditDiscount,
                netAdjustment: totalNetAdjustment,
                balanceStatus
            });
        }

        // Aplicar escritura en Excel para TODAS las filas activas del cliente
        let updatedCount = 0;
        const failedRows = [];
        for (const b of breakdown) {
            try {
                const updates = {
                    deben: cleanTargetDate,
                    Columna4: cleanTargetDate,
                    observaciones: `Fecha unificada (${cleanTargetDate})`
                };
                await updateExcelData(b.rowNumber, updates);
                updatedCount++;
            } catch (rowErr) {
                console.error(`[Unify Expiration] Error actualizando fila ${b.rowNumber}:`, rowErr.message);
                failedRows.push({ rowNumber: b.rowNumber, streaming: b.streaming, error: rowErr.message });
            }
        }

        // Si pidió guardar también el día fijo para futuras renovaciones, persistir en custom_billing_rules
        let updatedRules = customRules;
        if (saveFixedDay && td >= 1 && td <= 31) {
            const existingAllRule = customRules.find(r => String(r.platform || '').toUpperCase() === 'ALL');
            updatedRules = await saveCustomBillingRule({
                phone: phoneTail,
                client_name: clientName || (clientRows[0].row.Nombre || clientRows[0].row.whatsapp || ''),
                platform: 'ALL',
                account_email: existingAllRule ? existingAllRule.account_email : null,
                mode: existingAllRule ? existingAllRule.mode : 'fixed_date',
                custom_amount: existingAllRule ? existingAllRule.custom_amount : null,
                fixed_billing_day: td,
                notes: existingAllRule && existingAllRule.notes
                    ? existingAllRule.notes
                    : `Fecha fija unificada al día ${td} de cada mes`
            });
        }

        console.log(`[Admin API] 📅 Unificación completada para ${phoneTail}: ${updatedCount}/${breakdown.length} filas -> ${cleanTargetDate} | Ajuste neto: ${totalNetAdjustment} COP`);

        const actor = extractActor(req);
        await recordActivityLog({
            ...actor,
            actionType: 'CLIENT_UNIFY_EXPIRATION',
            description: `Unificó vencimiento de ${clientName || phoneTail} (${updatedCount}/${breakdown.length} cupos) -> ${cleanTargetDate}`,
            metadata: { phone: phoneTail, targetDate: cleanTargetDate, updatedCount, rowsCount: breakdown.length, netAdjustment: totalNetAdjustment }
        });

        res.json({
            success: true,
            preview: false,
            targetDate: cleanTargetDate,
            fixedDay: td,
            updatedCount,
            rowsCount: breakdown.length,
            failedRows,
            breakdown,
            totalExtraCharge,
            totalCreditDiscount,
            netAdjustment: totalNetAdjustment,
            balanceStatus,
            rules: updatedRules
        });
    } catch (e) {
        console.error('[Admin API] Error unificando vencimientos:', e.message);
        res.status(500).json({ success: false, message: e.message });
    }
});

// Endpoint para editar datos del cliente, contraseña o customer mail en Excel
app.post('/api/admin/client/update-fields', express.json(), async (req, res) => {
    try {
        const { rowNumber, phone, streaming, fields, applyPasswordToAccount = false, applyEmailToAccount = false, originalCorreo = '', password } = req.body;
        if (!isAdminAuthorized(req)) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        if (!fields || typeof fields !== 'object') {
            return res.status(400).json({ success: false, message: 'Campos a actualizar requeridos' });
        }

        const { updateExcelData, fetchRawData } = require('../apiService');
        const allRows = await fetchRawData();
        let targetRow = parseInt(rowNumber);
        let matchedRowObj = null;

        if (targetRow && !isNaN(targetRow)) {
            matchedRowObj = allRows.find(r => (r._rowNumber || (allRows.indexOf(r) + 2)) === targetRow) || null;
        } else {
            const cleanPhone = (phone || '').toString().replace(/\D/g, '');
            matchedRowObj = allRows.find(r => {
                const rPhone = (r.numero || r.Numero || r.whatsapp || '').toString().replace(/\D/g, '');
                const rStreaming = (r.Streaming || r.Plataforma || '').toString().toLowerCase();
                const matchPhone = cleanPhone && rPhone.includes(cleanPhone.slice(-10));
                const matchStreaming = !streaming || rStreaming.includes(streaming.toLowerCase());
                return matchPhone && matchStreaming;
            }) || null;
            if (matchedRowObj) {
                targetRow = matchedRowObj._rowNumber || (allRows.indexOf(matchedRowObj) + 2);
            }
        }

        if (!targetRow || isNaN(targetRow)) {
            return res.status(404).json({ success: false, message: 'No se encontró la fila del cliente en Excel' });
        }

        const allowedKeys = ['Streaming', 'Nombre', 'apellido', 'numero', 'whatsapp', 'correo', 'contraseña', 'customer mail', 'pin perfil', 'observaciones', 'operador'];
        const updates = {};
        for (const key of allowedKeys) {
            if (fields[key] !== undefined) {
                updates[key] = fields[key] === null ? '' : String(fields[key]).trim();
            }
        }
        if (updates.numero !== undefined && updates.whatsapp === undefined) {
            updates.whatsapp = updates.numero;
        }

        if (Object.keys(updates).length === 0) {
            return res.status(400).json({ success: false, message: 'No hay campos válidos para actualizar' });
        }

        console.log(`[Admin API] Editando fila ${targetRow}:`, Object.keys(updates).join(', '));
        const result = await updateExcelData(targetRow, updates, { backgroundGraphSync: true });

        let extraUpdatedRows = 0;
        const accountEmailToMatch = (originalCorreo || updates.correo || (matchedRowObj && (matchedRowObj.correo || matchedRowObj.Correo)) || '').toString().toLowerCase().trim();
        const isSamePasswordFamily = (streamA, streamB) => {
            if (!streamA || !streamB) return true;
            if (streamA === streamB) return true;
            const families = [
                /apple|icloud/,
                /netflix/,
                /disney/,
                /spotify/,
                /youtube/,
                /\bhbo\b|\bmax\b/,
                /prime|amazon/,
                /paramount/,
                /crunchy/,
                /canva/,
                /chatgpt|\bgpt\b/,
                /claude/,
                /microsoft|office/,
                /\bvix\b/
            ];
            return families.some(rx => rx.test(streamA) && rx.test(streamB));
        };
        const shouldPropagatePassword = Boolean(applyPasswordToAccount && updates['contraseña'] !== undefined);
        const shouldPropagateEmail = Boolean(applyEmailToAccount && updates.correo !== undefined && String(updates.correo).trim() !== '');
        if ((shouldPropagatePassword || shouldPropagateEmail) && accountEmailToMatch) {
            const targetStreamingNorm = (streaming || (matchedRowObj && (matchedRowObj.Streaming || matchedRowObj.Plataforma)) || '').toString().toLowerCase().trim();
            const siblingPayload = {};
            if (shouldPropagatePassword) siblingPayload['contraseña'] = updates['contraseña'];
            if (shouldPropagateEmail) siblingPayload.correo = String(updates.correo).trim();
            const siblingRowsToUpdate = [];
            for (const row of allRows) {
                const rNum = row._rowNumber || (allRows.indexOf(row) + 2);
                if (rNum === targetRow) continue;
                const rEmail = (row.correo || row.Correo || '').toString().toLowerCase().trim();
                const rStream = (row.Streaming || row.Plataforma || '').toString().toLowerCase().trim();
                if (rEmail === accountEmailToMatch && isSamePasswordFamily(targetStreamingNorm, rStream)) {
                    siblingRowsToUpdate.push(rNum);
                }
            }
            if (siblingRowsToUpdate.length > 0) {
                await Promise.all(
                    siblingRowsToUpdate.map(rNum => updateExcelData(rNum, siblingPayload, { backgroundGraphSync: true }))
                );
                extraUpdatedRows = siblingRowsToUpdate.length;
            }
        }

        const actor = extractActor(req);
        const diffs = {};
        for (const [k, newVal] of Object.entries(updates)) {
            const oldVal = matchedRowObj && matchedRowObj[k] !== undefined ? String(matchedRowObj[k]) : '';
            if (oldVal !== String(newVal)) {
                diffs[k] = `${oldVal || 'vacío'} -> ${newVal || 'vacío'}`;
            }
        }
        const diffSummary = Object.entries(diffs).map(([k, v]) => `${k}: ${v}`).join(' | ') || Object.keys(updates).join(', ');
        const effStreaming = updates.Streaming || matchedRowObj?.Streaming || '';
        const effCorreo = updates.correo || matchedRowObj?.correo || '';
        const effPhone = updates.numero || phone || matchedRowObj?.numero || '';
        recordActivityLog({
            ...actor,
            actionType: 'CLIENT_UPDATE_FIELDS',
            description: `Editó fila #${targetRow} (${effStreaming}${effCorreo ? ` / ${effCorreo}` : ''}${effPhone ? ` / ${effPhone}` : ''}): ${diffSummary}${extraUpdatedRows > 0 ? ` (+${extraUpdatedRows} cupos de contraseña)` : ''}`,
            metadata: { rowNumber: targetRow, phone: effPhone, streaming: effStreaming, correo: effCorreo, diffs, extraUpdatedRows }
        }).catch(() => {});

        const propagatedLabel = shouldPropagateEmail && shouldPropagatePassword
            ? 'correo y contraseña aplicados'
            : shouldPropagateEmail
                ? 'correo aplicado'
                : 'contraseña aplicada';
        res.json({
            success: true,
            message: extraUpdatedRows > 0
                ? `Datos actualizados (${propagatedLabel} también a ${extraUpdatedRows} cupo(s) de la misma cuenta).`
                : 'Datos del cliente actualizados exitosamente.',
            rowNumber: targetRow,
            updates,
            extraUpdatedRows,
            result
        });
    } catch (e) {
        console.error("[Admin API] Error actualizando datos del cliente:", e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

// Endpoint para aplicar corte de servicio y gestionar reinicio de dispositivos cuando se sacan todas las sesiones
app.post('/api/admin/client/cut-service', express.json(), async (req, res) => {
    try {
        const { rowNumber, phone, streaming, email, reason, resetDevices, leaveSlotVirgin = true, saveOverdueDebt = true, password, agentName } = req.body;
        if (!isAdminAuthorized(req)) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        const { updateExcelData, fetchRawData, getTodayInBogota, getJsDateFromExcel, getPlatformKnowledge } = require('../apiService');
        const { getInventorySlotByRow } = require('../services/inventoryDbService');
        const { resetDeviceUsage } = require('../deviceLimitService');
        let targetRow = parseInt(rowNumber, 10);

        let targetData = null;
        if (targetRow && !isNaN(targetRow)) {
            targetData = await getInventorySlotByRow(targetRow).catch((slotErr) => {
                console.warn('[Admin Cut Service] Fallback a fetchRawData por error leyendo slot puntual:', slotErr.message);
                return null;
            });
        }

        if (!targetRow || isNaN(targetRow) || !targetData) {
            const allRows = await fetchRawData();
            if (targetRow && !isNaN(targetRow)) {
                targetData = allRows[targetRow - 2];
            }

            if (!targetRow || isNaN(targetRow) || !targetData) {
                const cleanPhone = (phone || '').toString().replace(/\D/g, '');
                const target = allRows.find(r => {
                    const rPhone = (r.numero || r.Numero || r.whatsapp || '').toString().replace(/\D/g, '');
                    const rStreaming = (r.Streaming || r.Plataforma || '').toString().toLowerCase();
                    const matchPhone = cleanPhone && rPhone.includes(cleanPhone.slice(-10));
                    const matchStreaming = !streaming || rStreaming.includes(streaming.toLowerCase());
                    return matchPhone && matchStreaming;
                });
                if (target) {
                    targetRow = target._rowNumber || (allRows.indexOf(target) + 2);
                    targetData = target;
                }
            }
        }

        if (!targetRow || isNaN(targetRow) || !targetData) {
            return res.status(404).json({ success: false, message: 'No se encontró la fila del cliente en Excel' });
        }

        const slotName = `${targetData.Nombre || ''} ${targetData.Apellido || targetData.apellido || ''}`.trim();
        const slotPhone = (targetData.numero || targetData.Numero || targetData.whatsapp || '').toString().replace(/\D/g, '');
        const expectedPhone = (phone || '').toString().replace(/\D/g, '');
        if (!slotName && !slotPhone) {
            return res.status(409).json({ success: false, code: 'SLOT_ALREADY_EMPTY', message: `La casilla #${targetRow} ya se encuentra vacía. Recarga la tabla para ver el estado actual.` });
        }
        if (expectedPhone.length >= 7 && slotPhone.length >= 7 && slotPhone.slice(-10) !== expectedPhone.slice(-10)) {
            return res.status(409).json({ success: false, code: 'SLOT_REASSIGNED', message: `La fila #${targetRow} ahora pertenece a otro cliente (${slotName || slotPhone}). Recarga la tabla antes de cortar.` });
        }

        const today = getTodayInBogota ? getTodayInBogota() : new Date();
        const dateStr = today.toLocaleDateString('es-CO');
        const author = agentName || 'admin';
        const cleanReason = (reason || 'No renovó').trim();
        const obsValue = `cortar - ${cleanReason} (${author} ${dateStr})`;

        let updatePayload = {};
        if (leaveSlotVirgin) {
            updatePayload = {
                "Nombre": "",
                "apellido": "",
                "numero": "",
                "whatsapp": "",
                "deben": "",
                "customer mail": "",
                "observaciones": ""
            };
            console.log(`[Admin Cut Service] Dejando casilla virgen en fila ${targetRow} (Nombre, apellido, teléfono, correo de cliente y vencimiento completamente vacíos)`);
        } else {
            updatePayload = { "observaciones": obsValue };
            console.log(`[Admin Cut Service] Marcando corte en fila ${targetRow}: "${obsValue}"`);
        }

        const calcOverdueDebtIfNeeded = async () => {
            if (saveOverdueDebt === false || !targetData) return null;
            try {
                const rawExp = targetData.deben || targetData.Columna4 || null;
                const expDateObj = rawExp ? getJsDateFromExcel(rawExp) : null;
                if (!expDateObj || isNaN(expDateObj.getTime())) return null;

                const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
                const expMidnight = new Date(expDateObj.getFullYear(), expDateObj.getMonth(), expDateObj.getDate());
                const extraDays = Math.round((todayMidnight.getTime() - expMidnight.getTime()) / (1000 * 60 * 60 * 24));
                if (extraDays <= 0) return null;

                const prevPhone = (phone || targetData.numero || targetData.Numero || targetData.whatsapp || '').toString().replace(/\D/g, '');
                const prevStreaming = streaming || targetData.Streaming || targetData.Plataforma || 'SERVICIO';
                const prevName = `${targetData.Nombre || ''} ${targetData.Apellido || targetData.apellido || ''}`.trim() || targetData.whatsapp || '';
                const { getPlatformPriceFromExcel } = require('../billingService');
                const { getCustomBillingRulesByPhone, findMatchingCustomRule } = require('../customBillingService');
                const { recordOverdueDebt } = require('../overdueDebtService');
                const [platforms, customRules] = await Promise.all([
                    getPlatformKnowledge().catch(() => []),
                    getCustomBillingRulesByPhone(prevPhone).catch(() => [])
                ]);
                let monthlyPrice = getPlatformPriceFromExcel(targetData, platforms, '');
                const matchedRule = findMatchingCustomRule(customRules, prevStreaming);
                if (matchedRule && matchedRule.mode === 'custom_price' && Number(matchedRule.custom_amount) > 0) {
                    monthlyPrice = Number(matchedRule.custom_amount);
                }
                const debt = await recordOverdueDebt({
                    phone: prevPhone,
                    clientName: prevName,
                    platform: prevStreaming,
                    extraDays,
                    monthlyPrice,
                    cutDate: dateStr,
                    notes: `Corte (${cleanReason}) con +${extraDays} día(s) de más en ${prevStreaming}`
                });
                if (debt) {
                    console.log(`[Admin Cut Service] ⚖️ Guardada mora previa para ${prevPhone}: +${extraDays}d = $${debt.debt_amount} COP (${prevStreaming})`);
                }
                return debt;
            } catch (debtErr) {
                console.warn('[Admin Cut Service] No se pudo registrar saldo de mora:', debtErr.message);
                return null;
            }
        };

        const [result, recordedDebt] = await Promise.all([
            updateExcelData(targetRow, updatePayload, { backgroundGraphSync: true }),
            calcOverdueDebtIfNeeded()
        ]);

        // Respaldo preventivo en base de datos histórica y auditoría en segundo plano (no bloquean la respuesta al asesor)
        if (leaveSlotVirgin && targetData && pool) {
            const prevPhone = (phone || targetData.numero || targetData.Numero || targetData.whatsapp || '').toString().replace(/\D/g, '');
            if (prevPhone) {
                const prevStreaming = streaming || targetData.Streaming || targetData.Plataforma || '';
                const rawCustomerMail = String(targetData['customer mail'] || targetData.customer_mail || '').trim();
                const isValidCustMail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawCustomerMail);
                const preferCustMail = /(NETFLIX EXTRA|EXTRA|PERSONAL|PROPIA|SPOTIFY|YOUTUBE|MICROSOFT|CANVA|APPLE|DUOLINGO)/i.test(prevStreaming);
                const masterEmail = email || targetData.correo || targetData.Correo || '';
                const prevEmail = (preferCustMail && isValidCustMail)
                    ? rawCustomerMail
                    : (masterEmail || (isValidCustMail ? rawCustomerMail : ''));
                const prevProfile = `${targetData.Nombre || ''} ${targetData.Apellido || targetData.apellido || ''}`.trim();
                const prevPin = targetData["pin perfil"] || targetData["Pin perfil"] || targetData.pin || targetData.pin_perfil || '';
                const prevVenc = targetData.deben || targetData.vencimiento || null;

                ensureHistoricalRawRowColumn(pool)
                    .then(() => pool.query(
                        `INSERT INTO excel_historical_records 
                            (customer_phone, streaming_platform, account_email, profile_name, profile_pin, fecha_corte, vencimiento, payment_method, amount_paid, raw_row_json)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON DUPLICATE KEY UPDATE 
                            fecha_corte = VALUES(fecha_corte),
                            profile_name = VALUES(profile_name),
                            raw_row_json = VALUES(raw_row_json)`,
                        [prevPhone, prevStreaming, prevEmail, prevProfile, prevPin, dateStr, prevVenc, 'Corte Admin', 0, JSON.stringify(targetData)]
                    ))
                    .catch((hErr) => {
                        console.warn("[Admin Cut Service] No se pudo guardar snapshot en histórico DB:", hErr.message);
                    });
            }
        }

        const actor = extractActor(req);
        const prevClientName = targetData ? `${targetData.Nombre || ''} ${targetData.apellido || targetData.Apellido || ''}`.trim() : '';
        const effPhone = phone || targetData?.numero || '';
        const effStreaming = streaming || targetData?.Streaming || '';
        const rawCustomerMailLog = String(targetData?.['customer mail'] || targetData?.customer_mail || '').trim();
        const isValidCustMailLog = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawCustomerMailLog);
        const preferCustMailLog = /(NETFLIX EXTRA|EXTRA|PERSONAL|PROPIA|SPOTIFY|YOUTUBE|MICROSOFT|CANVA|APPLE|DUOLINGO)/i.test(effStreaming);
        const masterCorreoLog = email || targetData?.correo || targetData?.Correo || '';
        const effCorreo = (preferCustMailLog && isValidCustMailLog) ? rawCustomerMailLog : (masterCorreoLog || (isValidCustMailLog ? rawCustomerMailLog : ''));
        recordActivityLog({
            ...actor,
            actionType: 'CLIENT_CUT_SERVICE',
            description: `Cortó servicio en fila #${targetRow} (${effStreaming}${effCorreo ? ` · ${effCorreo}` : ''}${prevClientName ? ` - ${prevClientName}` : ''}${effPhone ? ` / ${effPhone}` : ''}) | Razón: ${cleanReason} | ${leaveSlotVirgin ? 'Casilla liberada' : 'Marcado para corte'}`,
            metadata: { rowNumber: targetRow, phone: effPhone, streaming: effStreaming, correo: effCorreo, reason: cleanReason, leaveSlotVirgin: !!leaveSlotVirgin, resetDevices: !!resetDevices }
        }).catch(() => {});

        let devicesReset = false;
        if (resetDevices) {
            // El límite de códigos no aplica a cuando sacamos todas las sesiones
            devicesReset = resetDeviceUsage(phone, email || streaming);
            console.log(`[Admin Cut Service] Límite de dispositivos reseteado para ${phone} / ${email || streaming}:`, devicesReset);
        }

        res.json({
            success: true,
            message: leaveSlotVirgin 
                ? `Servicio cortado y casilla liberada ("virgen") exitosamente para nueva venta.${resetDevices ? ' Límite de dispositivos reseteado.' : ''}${recordedDebt ? ` Mora de +${recordedDebt.extra_days} día(s) ($${Number(recordedDebt.debt_amount || 0).toLocaleString('es-CO')} COP) guardada para descontar en su próxima activación.` : ''}`
                : `Servicio marcado para corte exitosamente.${resetDevices ? ' Límite de dispositivos reseteado.' : ''}`,
            rowNumber: targetRow,
            leaveSlotVirgin: !!leaveSlotVirgin,
            observaciones: leaveSlotVirgin ? '' : obsValue,
            devicesReset,
            recordedDebt,
            result
        });
    } catch (e) {
        console.error('[Admin Cut Service Error]:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

// Endpoint de corte masivo (múltiples cuentas seleccionadas a la vez en <1s)
app.post('/api/admin/client/cut-services-batch', express.json(), async (req, res) => {
    try {
        const { items = [], reason, resetDevices = false, leaveSlotVirgin = true, saveOverdueDebt = true, password, agentName } = req.body;
        if (!isAdminAuthorized(req)) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ success: false, message: 'Debes seleccionar al menos una cuenta para cortar.' });
        }

        const { updateExcelData, fetchRawData, getTodayInBogota, getJsDateFromExcel, getPlatformKnowledge } = require('../apiService');
        const { resetDeviceUsage } = require('../deviceLimitService');
        const { getPlatformPriceFromExcel } = require('../billingService');
        const { getCustomBillingRulesByPhone, findMatchingCustomRule } = require('../customBillingService');
        const { recordOverdueDebt } = require('../overdueDebtService');
        const { pool } = require('../database');
const { isAdminAuthorized } = require('../middleware/requireAdminAuth');

        // Cargar inventario y catálogo UNA sola vez para todo el lote
        const [allRows, platforms] = await Promise.all([
            fetchRawData(),
            saveOverdueDebt !== false ? getPlatformKnowledge().catch(() => []) : Promise.resolve([])
        ]);
        if (leaveSlotVirgin && pool) {
            await ensureHistoricalRawRowColumn(pool).catch(() => {});
        }

        const today = getTodayInBogota ? getTodayInBogota() : new Date();
        const dateStr = today.toLocaleDateString('es-CO');
        const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
        const author = agentName || 'admin';
        const cleanReason = (reason || 'No renovó').trim();
        const obsValue = `cortar - ${cleanReason} (${author} ${dateStr})`;
        const actor = extractActor(req);

        const cutRowNumbers = [];
        const errors = [];
        let totalDebtAmount = 0;
        let devicesResetCount = 0;
        const customRulesCache = new Map();

        for (const item of items) {
            try {
                let targetRow = parseInt(item.rowNumber, 10);
                let targetData = (targetRow && !isNaN(targetRow))
                    ? (allRows.find(r => (r._rowNumber || (allRows.indexOf(r) + 2)) === targetRow) || null)
                    : null;
                if (!targetRow || isNaN(targetRow) || !targetData) {
                    const cleanPhone = String(item.phone || '').replace(/\D/g, '');
                    const found = allRows.find(r => {
                        const rPhone = String(r.numero || r.Numero || r.whatsapp || '').replace(/\D/g, '');
                        const rStream = String(r.Streaming || r.Plataforma || '').toLowerCase();
                        return cleanPhone && rPhone.includes(cleanPhone.slice(-10)) && (!item.streaming || rStream.includes(String(item.streaming).toLowerCase()));
                    });
                    if (found) {
                        targetRow = found._rowNumber || (allRows.indexOf(found) + 2);
                        targetData = found;
                    }
                }
                if (!targetRow || isNaN(targetRow) || !targetData) {
                    errors.push({ item, error: 'Fila no encontrada' });
                    continue;
                }
                const batchSlotName = `${targetData.Nombre || ''} ${targetData.Apellido || targetData.apellido || ''}`.trim();
                const batchSlotPhone = String(targetData.numero || targetData.Numero || targetData.whatsapp || '').replace(/\D/g, '');
                const batchExpectedPhone = String(item.phone || '').replace(/\D/g, '');
                if (!batchSlotName && !batchSlotPhone) {
                    errors.push({ item, error: `La casilla #${targetRow} ya se encuentra vacía` });
                    continue;
                }
                if (batchExpectedPhone.length >= 7 && batchSlotPhone.length >= 7 && batchSlotPhone.slice(-10) !== batchExpectedPhone.slice(-10)) {
                    errors.push({ item, error: `La fila #${targetRow} ahora pertenece a otro cliente (${batchSlotName || batchSlotPhone})` });
                    continue;
                }

                const prevPhone = String(item.phone || targetData?.numero || targetData?.Numero || targetData?.whatsapp || '').replace(/\D/g, '');
                const prevStreaming = item.streaming || targetData?.Streaming || targetData?.Plataforma || '';
                const prevName = targetData ? `${targetData.Nombre || ''} ${targetData.apellido || targetData.Apellido || ''}`.trim() : '';
                const effCorreo = item.email || targetData?.correo || targetData?.Correo || '';

                if (leaveSlotVirgin && targetData && prevPhone && pool) {
                    const rawCustomerMail = String(targetData['customer mail'] || targetData.customer_mail || '').trim();
                    const isValidCustMail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawCustomerMail);
                    const preferCustMail = /(NETFLIX EXTRA|EXTRA|PERSONAL|PROPIA|SPOTIFY|YOUTUBE|MICROSOFT|CANVA|APPLE|DUOLINGO)/i.test(prevStreaming);
                    const prevEmail = (preferCustMail && isValidCustMail) ? rawCustomerMail : (effCorreo || (isValidCustMail ? rawCustomerMail : ''));
                    const prevPin = targetData['pin perfil'] || targetData.pin || targetData.pin_perfil || '';
                    const prevVenc = targetData.deben || targetData.vencimiento || null;
                    await pool.query(
                        `INSERT INTO excel_historical_records
                            (customer_phone, streaming_platform, account_email, profile_name, profile_pin, fecha_corte, vencimiento, payment_method, amount_paid, raw_row_json)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON DUPLICATE KEY UPDATE
                            fecha_corte = VALUES(fecha_corte),
                            profile_name = VALUES(profile_name),
                            raw_row_json = VALUES(raw_row_json)`,
                        [prevPhone, prevStreaming, prevEmail, prevName, prevPin, dateStr, prevVenc, 'Corte Masivo Admin', 0, JSON.stringify(targetData)]
                    ).catch(() => {});
                }

                if (saveOverdueDebt !== false && targetData && prevPhone) {
                    try {
                        const rawExp = targetData.deben || targetData.Columna4 || null;
                        const expDateObj = rawExp ? getJsDateFromExcel(rawExp) : null;
                        if (expDateObj && !isNaN(expDateObj.getTime())) {
                            const expMidnight = new Date(expDateObj.getFullYear(), expDateObj.getMonth(), expDateObj.getDate());
                            const extraDays = Math.round((todayMidnight.getTime() - expMidnight.getTime()) / (1000 * 60 * 60 * 24));
                            if (extraDays > 0) {
                                if (!customRulesCache.has(prevPhone)) {
                                    customRulesCache.set(prevPhone, await getCustomBillingRulesByPhone(prevPhone).catch(() => []));
                                }
                                const customRules = customRulesCache.get(prevPhone) || [];
                                let monthlyPrice = getPlatformPriceFromExcel(targetData, platforms, '');
                                const matchedRule = findMatchingCustomRule(customRules, prevStreaming);
                                if (matchedRule && matchedRule.mode === 'custom_price' && Number(matchedRule.custom_amount) > 0) {
                                    monthlyPrice = Number(matchedRule.custom_amount);
                                }
                                const debt = await recordOverdueDebt({
                                    phone: prevPhone,
                                    clientName: prevName || prevPhone,
                                    platform: prevStreaming || 'SERVICIO',
                                    extraDays,
                                    monthlyPrice,
                                    cutDate: dateStr,
                                    notes: `Corte masivo (${cleanReason}) con +${extraDays} día(s) de más en ${prevStreaming}`
                                });
                                if (debt && debt.debt_amount) totalDebtAmount += Number(debt.debt_amount || 0);
                            }
                        }
                    } catch {}
                }

                const updatePayload = leaveSlotVirgin
                    ? { Nombre: '', apellido: '', numero: '', whatsapp: '', deben: '', 'customer mail': '', observaciones: '' }
                    : { observaciones: obsValue };

                await updateExcelData(targetRow, updatePayload, { backgroundGraphSync: true });
                cutRowNumbers.push(targetRow);

                if (resetDevices && /gpt|chatgpt|claude/i.test(prevStreaming)) {
                    if (resetDeviceUsage(prevPhone, effCorreo || prevStreaming)) devicesResetCount++;
                }

                recordActivityLog({
                    ...actor,
                    actionType: 'CLIENT_CUT_SERVICE',
                    description: `Corte masivo fila #${targetRow} (${prevStreaming}${effCorreo ? ` · ${effCorreo}` : ''}${prevName ? ` - ${prevName}` : ''}${prevPhone ? ` / ${prevPhone}` : ''}) | Razón: ${cleanReason}`,
                    metadata: { rowNumber: targetRow, phone: prevPhone, streaming: prevStreaming, correo: effCorreo, reason: cleanReason, batch: true }
                }).catch(() => {});
            } catch (itemErr) {
                errors.push({ item, error: itemErr.message });
            }
        }

        res.json({
            success: cutRowNumbers.length > 0,
            cutCount: cutRowNumbers.length,
            cutRowNumbers,
            leaveSlotVirgin: !!leaveSlotVirgin,
            observaciones: leaveSlotVirgin ? '' : obsValue,
            devicesResetCount,
            totalDebtAmount,
            errors,
            message: `✂️ ${cutRowNumbers.length} servicio(s) cortados y liberados en lote.${devicesResetCount > 0 ? ` Dispositivos IA reseteados en ${devicesResetCount}.` : ''}${totalDebtAmount > 0 ? ` Mora acumulada guardada: $${totalDebtAmount.toLocaleString('es-CO')} COP.` : ''}`
        });
    } catch (e) {
        console.error('[Admin Batch Cut Service Error]:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/admin/actions/send-info', async (req, res) => {
    try {
        const { phone, type, password, message: customMessage, platform, rowNumber, rowNumbers } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const cleanPhone = phone ? phone.toString().replace(/\D/g, '') : '';
        if (!cleanPhone) {
            return res.status(400).json({ success: false, error: 'Número de teléfono inválido', message: 'Número de teléfono inválido' });
        }

        const formatExcelDate = (excelDate) => {
            if (!excelDate) return '-';
            const str = excelDate.toString().trim();
            if (isNaN(str)) {
                return str;
            }
            try {
                const serial = parseFloat(str);
                const date = new Date((serial - 25569) * 86400 * 1000);
                if (!isNaN(date.getTime())) {
                    const year = date.getUTCFullYear();
                    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
                    const day = String(date.getUTCDate()).padStart(2, '0');
                    return `${year}-${month}-${day}`;
                }
            } catch (e) { }
            return str;
        };

        let message = "";

        if (type === 'custom') {
            message = customMessage || "";
        } else {
            const { getAccountsByPhone } = require('../apiService');
            let accounts = await getAccountsByPhone(cleanPhone);
            if (!accounts || accounts.length === 0) return res.status(404).json({ success: false, message: 'Client not found', error: 'Client not found' });

            const requestedRows = Array.isArray(rowNumbers)
                ? rowNumbers.map(n => parseInt(n, 10)).filter(n => !isNaN(n))
                : (rowNumber !== undefined && rowNumber !== null && rowNumber !== '' && !isNaN(parseInt(rowNumber, 10))
                    ? [parseInt(rowNumber, 10)]
                    : []);

            if (requestedRows.length > 0) {
                const rowFiltered = accounts.filter(acc => requestedRows.includes(parseInt(acc._rowNumber || acc.rowNumber, 10)));
                if (rowFiltered.length === 0) {
                    return res.status(404).json({ success: false, message: 'No matching account row found for client', error: 'No matching account row found for client' });
                }
                accounts = rowFiltered;
            } else if (platform && platform.toString().trim() !== "") {
                const targetPlats = platform.toString().split(',').map(p => p.toLowerCase().trim().replace(/\s+/g, ' ')).filter(Boolean);
                const exactAccounts = accounts.filter(acc => {
                    const streaming = (acc.Streaming || acc.Plataforma || '').toString().toLowerCase().trim().replace(/\s+/g, ' ');
                    return targetPlats.includes(streaming);
                });
                if (exactAccounts.length > 0) {
                    accounts = exactAccounts;
                } else {
                    const filteredAccounts = accounts.filter(acc => {
                        const streaming = (acc.Streaming || acc.Plataforma || '').toString().toLowerCase().trim().replace(/\s+/g, ' ');
                        return targetPlats.some(tp => {
                            if (!tp.includes('extra') && streaming.includes('extra')) return false;
                            return streaming.includes(tp) || tp.includes(streaming);
                        });
                    });
                    if (filteredAccounts.length === 0) {
                        return res.status(404).json({ success: false, message: `No matching platform (${platform}) found for client`, error: 'Platform not found for client' });
                    }
                    accounts = filteredAccounts;
                }
            }

            if (type === 'credentials') {
                const { extractIptvAccessUrl } = require('../aiService');
                message = `*Tus Credenciales de Sheer IT* 🔑\n\n`;
                accounts.forEach((clientData) => {
                    const streaming = (clientData.Streaming || 'N/A').toString().trim();
                    const streamingLower = streaming.toLowerCase();
                    const pass = clientData.contraseña || clientData.Contraseña || clientData.password || clientData.clave || clientData.Clave || '';
                    const pin = clientData['pin perfil'] || clientData.pin || clientData.pin_perfil || '';
                    const venc = formatExcelDate(clientData['Fecha Vencimiento'] || clientData.deben || clientData.vencimiento);
                    const customerMail = clientData['customer mail'] || clientData.customerMail || clientData['Customer Mail'] || '';
                    const email = (clientData.correo && clientData.correo.length > 3) ? clientData.correo : (customerMail || clientData.correo || 'N/A');
                    const accessUrl = extractIptvAccessUrl(clientData, streaming);

                    const isSpotifyPersonal = streamingLower.includes('spotify') && (Boolean(customerMail) || !pass || streamingLower.includes('personal') || streamingLower.includes('individual') || streamingLower.includes('familiar'));
                    const isFamilyOrInvitation = streamingLower.includes('youtube') ||
                        streamingLower.includes('apple') ||
                        streamingLower.includes('extra') ||
                        isSpotifyPersonal;

                    message += `🍿 *Servicio:* ${streaming.toUpperCase()}\n`;
                    if (isFamilyOrInvitation && (customerMail || !pass || isSpotifyPersonal)) {
                        const safePersonalEmail = customerMail || (!pass ? email : 'Cuenta personal del cliente');
                        message += `📧 *Correo registrado:* ${safePersonalEmail}\n` +
                            `📌 *Estado:* Acceso por invitación / perfil propio\n`;
                    } else {
                        message += `📧 *Usuario:* ${email}\n`;
                        if (pass && pass !== 'N/A') message += `🔑 *Contraseña:* ${pass}\n`;
                        if (pin && pin !== pass && pin.length > 0) message += `📍 *Pin Perfil:* ${pin}\n`;
                    }
                    if (accessUrl) message += `🌐 *Link/Servidor IPTV:* ${accessUrl}\n`;
                    message += `📅 *Vence:* ${venc}\n\n`;
                });
                message += `¡Disfruta tu servicio! 🤖`;
            } else if (type === 'payment') {
                const clientName = accounts[0].Nombre || 'Cliente';
                message = `¡Hola ${clientName}! 👋\n\n` +
                    `Te recordamos que tus siguientes servicios están próximos a vencer:\n\n`;
                accounts.forEach((clientData) => {
                    const venc = formatExcelDate(clientData['Fecha Vencimiento'] || clientData.deben || clientData.vencimiento);
                    message += `• *${(clientData.Streaming || 'N/A').toUpperCase()}* - Vence: ${venc}\n`;
                });
                message += `\n` +
                    `Puedes renovar realizando tu transferencia aquí:\n` +
                    `*Nequi / Daviplata / Bre-B (Llave):* 0087387259 ⚡\n\n` +
                    `Una vez realizado, envíanos el comprobante por este medio. ¡Gracias!`;
            }
        }

        const chatId = cleanPhone.includes('@') ? cleanPhone : `${cleanPhone}@c.us`;

        if (req.body.scheduledTime) {
            const { scheduleNewMessage } = require('../scheduledMessageService');
            const result = await scheduleNewMessage(ctx.getClient(), chatId, message, req.body.scheduledTime);
            return res.json({ success: true, isScheduled: true, formattedTime: result.formattedTime, message: 'Mensaje programado con éxito' });
        }

        const { safeSend } = require('../billingService');
        await safeSend(null, message, chatId, ctx.getClient());

        res.json({ success: true, message: 'Message sent via WhatsApp' });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message, message: e.message });
    }
});

const recentDirectSalesLock = new Map(); // Anti-doble-clic / idempotencia (25s)

app.post('/api/admin/sales/create', async (req, res) => {
    let lockKey = null;
    try {
        const { phone, name, items, duration, total, isRenewal, paymentMethod, customExpirationDate, operador, netflixIsp, customerMail, idempotencyKey, password } = req.body;
        if (!isAdminAuthorized(req)) return res.status(401).json({ success: false, message: 'Unauthorized' });

        // Protección anti-duplicados: si llega un doble clic o reintento en <25s para el mismo cliente/servicios, NO asignar 2 cupos
        const cleanLockPhone = String(phone || '').replace(/\D/g, '').slice(-10);
        const itemsSig = (Array.isArray(items) ? items : [])
            .map(it => `${String(it.platformName || '').trim().toLowerCase()}:${String(it.planName || '').trim().toLowerCase()}:${String(it.preferredEmail || it.correo || '').trim().toLowerCase()}`)
            .sort()
            .join('|');
        lockKey = idempotencyKey
            ? `idem:${String(idempotencyKey)}`
            : `sale:${cleanLockPhone}:${itemsSig}:${isRenewal ? 'R' : 'N'}:${Number(total) || 0}`;

        const nowMs = Date.now();
        for (const [k, v] of recentDirectSalesLock.entries()) {
            if (nowMs - v.ts > 25000 && !v.inFlight) recentDirectSalesLock.delete(k);
        }
        const existingLock = recentDirectSalesLock.get(lockKey);
        if (existingLock && (existingLock.inFlight || (nowMs - existingLock.ts) < 25000)) {
            console.warn(`[Admin Sales Create] 🛡️ Solicitud duplicada bloqueada (${lockKey}). Evitando doble asignación de cupo.`);
            if (existingLock.inFlight) {
                return res.status(409).json({ success: false, deduplicated: true, message: 'Esta venta ya se está registrando en este momento. Espera 2 segundos.' });
            }
            return res.json({ success: true, deduplicated: true, results: existingLock.results || [] });
        }
        recentDirectSalesLock.set(lockKey, { inFlight: true, ts: nowMs, results: null });

        const { recordNewSale } = require('../salesRegistryService');

        let subscriptionType = 'mensual';
        if (duration === '3') subscriptionType = 'trimestral';
        if (duration === '6') subscriptionType = 'semestral';
        if (duration === '12') subscriptionType = 'anual';

        const userState = {
            isAdminPanelSale: true,
            isAdminDirectSale: true,
            isRenewal: !!isRenewal,
            items: items.map(it => ({
                platform: { name: it.platformName },
                platformName: it.platformName,
                chosenPlan: it.planName || null,
                preferredEmail: it.preferredEmail || it.correo || null,
                _rowNumber: it._rowNumber || it.index || null,
                correo: it.correo || it.preferredEmail || null,
                contraseña: it.contraseña || null,
                pin: it.pin || null,
                deben: it.deben || null
            })),
            subscriptionType,
            nombre: name,
            total: parseFloat(total) || 0,
            netflixIsp: String(operador || netflixIsp || '').trim() || null,
            correo: String(customerMail || '').trim() || null,
            customExpirationDate: (customExpirationDate && /^\d{4}-\d{2}-\d{2}$/.test(String(customExpirationDate).trim()))
                ? String(customExpirationDate).trim()
                : null
        };

        const phoneId = phone.includes('@') ? phone : `${phone}@c.us`;
        const results = await recordNewSale(phoneId, userState, paymentMethod || "Web Admin", parseInt(duration) || null);
        const failedItems = (results || []).filter(r => r && r.status !== 'success');
        const succeededItems = (results || []).filter(r => r && r.status === 'success');

        if (succeededItems.length === 0) {
            if (lockKey) recentDirectSalesLock.delete(lockKey);
            const reasonMsg = failedItems.map(f => `${f.name || 'Servicio'}: ${f.reason || f.status}`).join(' | ') || 'No se pudo asignar ningún cupo libre en Base de Datos.';
            return res.status(400).json({ success: false, message: reasonMsg, results });
        }

        recentDirectSalesLock.set(lockKey, { inFlight: false, ts: Date.now(), results });

        const actor = extractActor(req);
        const platList = (items || []).map(it => it.platformName).filter(Boolean).join(', ');
        await recordActivityLog({
            ...actor,
            actionType: 'CLIENT_CREATE_SALE',
            description: `Registró ${isRenewal ? 'renovación' : 'venta'} desde panel para ${name || phone} (${phone}): ${platList} ($${Number(total || 0).toLocaleString('es-CO')})`,
            metadata: { phone, name, items: platList, duration, total, isRenewal: !!isRenewal, paymentMethod: paymentMethod || 'Web Admin' }
        });

        res.json({ success: true, partialFailure: failedItems.length > 0, failedItems, results });
    } catch (e) {
        if (lockKey) recentDirectSalesLock.delete(lockKey);
        res.status(500).json({ error: e.message });
    }
});

// Endpoint para consultar cuentas/correos con cupos libres en Excel por plataforma
app.get('/api/admin/available-accounts', async (req, res) => {
    try {
        const platformQuery = (req.query.platform || '').trim();
        const { fetchRawData } = require('../apiService');
        const { normalizeStreamingName } = require('../availabilityService');
        const { isSamePlatformFamily } = require('../salesRegistryService');
        const allRows = await fetchRawData().catch(() => []);
        
        const accountsMap = new Map(); // email -> { email, streaming, freeSlots, totalSlots }
        
        for (const row of allRows) {
            const rowStreaming = row.Streaming || row.Plataforma || '';
            const email = (row.correo || row.Correo || '').toString().toLowerCase().trim();
            if (!email || !rowStreaming) continue;
            
            if (platformQuery) {
                const normQuery = normalizeStreamingName(platformQuery);
                const normRow = normalizeStreamingName(rowStreaming);
                if (normQuery !== normRow && !isSamePlatformFamily(normRow, normQuery) && !rowStreaming.toLowerCase().includes(platformQuery.toLowerCase())) {
                    continue;
                }
            }
            
            const whatsapp = (row.whatsapp || '').toString().trim();
            const nombre = (row.Nombre || row.nombre || '').toString().trim();
            const isFree = !whatsapp && (!nombre || nombre.toLowerCase() === 'libre');
            
            const key = `${rowStreaming.toUpperCase()}:::${email}`;
            if (!accountsMap.has(key)) {
                accountsMap.set(key, {
                    streaming: rowStreaming,
                    email,
                    freeSlots: 0,
                    totalSlots: 0
                });
            }
            const acc = accountsMap.get(key);
            acc.totalSlots++;
            if (isFree) acc.freeSlots++;
        }
        
        const accounts = Array.from(accountsMap.values());
        res.json({ success: true, accounts });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/admin/match', async (req, res) => {
    try {
        const isp = req.query.isp || '';
        const { getNetflixMatchReport } = require('../adminService');
        const matchData = await getNetflixMatchReport(isp);
        res.json(matchData);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// GET número invitado de una cuenta específica del cliente
app.get('/api/admin/client/guest-phone', async (req, res) => {
    try {
        const { ownerPhone, rowNumber, platform, email, profile } = req.query;
        if (!ownerPhone) return res.status(400).json({ success: false, message: 'Falta ownerPhone' });
        const { findExistingGuestRecord } = require('../guestPhoneService');
        const record = await findExistingGuestRecord({
            ownerPhone,
            accountRowId: rowNumber ? Number(rowNumber) : null,
            platform: platform || '',
            accountEmail: email || '',
            profileName: profile || ''
        });
        return res.json({ success: true, guestPhone: record ? record.guest_phone : null, record: record || null });
    } catch (e) {
        return res.status(500).json({ success: false, error: e.message });
    }
});

// POST asignar o actualizar número invitado desde el panel admin
app.post('/api/admin/client/guest-phone', express.json(), async (req, res) => {
    try {
        const { ownerPhone, guestPhone, rowNumber, platform, email, profile } = req.body || {};
        if (!ownerPhone || !platform) {
            return res.status(400).json({ success: false, message: 'Faltan datos obligatorios (ownerPhone, platform)' });
        }
        const { upsertGuestPhone } = require('../guestPhoneService');
        const saved = await upsertGuestPhone({
            ownerPhone,
            guestPhone,
            accountRowId: rowNumber ? Number(rowNumber) : null,
            platform,
            accountEmail: email || '',
            profileName: profile || '',
            addedBy: 'admin'
        });
        return res.json({ success: true, guestPhone: saved.guestPhone, message: 'Número invitado guardado correctamente.' });
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message || 'Error al guardar número invitado.' });
    }
});

// DELETE eliminar número invitado desde el panel admin
app.delete('/api/admin/client/guest-phone', express.json(), async (req, res) => {
    try {
        const { ownerPhone, rowNumber, platform, email, profile } = req.body || req.query || {};
        if (!ownerPhone || !platform) {
            return res.status(400).json({ success: false, message: 'Faltan datos obligatorios (ownerPhone, platform)' });
        }
        const { removeGuestPhone } = require('../guestPhoneService');
        const removed = await removeGuestPhone({
            ownerPhone,
            accountRowId: rowNumber ? Number(rowNumber) : null,
            platform,
            accountEmail: email || '',
            profileName: profile || ''
        });
        return res.json({ success: true, removed, message: removed ? 'Número invitado eliminado.' : 'No había número invitado registrado.' });
    } catch (e) {
        return res.status(500).json({ success: false, message: e.message || 'Error al eliminar número invitado.' });
    }
});

// GET consultar bitácora de cambios en Base de Datos (quién cambió qué y a qué hora)
app.get('/api/admin/audit-logs', async (req, res) => {
    try {
        const { search = '', action = '', agent = '', limit = 80 } = req.query;
        const logs = await queryActivityLogs({ search, actionType: action, agent, limit });
        return res.json({ success: true, logs });
    } catch (e) {
        return res.status(500).json({ success: false, error: e.message });
    }
});
}

module.exports = { registerAdminClientsRoutes };