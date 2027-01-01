/**
 * Evaluador CLI de Bonos Mensuales (solo propuesta por defecto).
 *
 * Lee métricas objetivas de MariaDB (cosas buenas y malas) + presupuesto
 * disponible en Contabilidad (tope estricto $200.000 COP por asesor) y
 * sugiere un bono justo redondeado a múltiplos de $10.000.
 *
 * Uso CLI:
 *   node services/monthlyBonusEvaluatorService.js                 # mes actual (solo propuesta)
 *   node services/monthlyBonusEvaluatorService.js 2026-12         # mes específico (solo propuesta)
 *   node services/monthlyBonusEvaluatorService.js 2026-12 --apply # aplica el monto sugerido en agent_bonuses
 */

const fs = require('fs');
const path = require('path');
const { pool } = require('../database');
const { FIXED_INFRA_MONTHLY } = require('../accountingService');

const DEFAULT_MAX_BONUS_COP = 200000;
const DEFAULT_FIXED_INFRA_COP = Number(FIXED_INFRA_MONTHLY || 2011000);
const JUNTA_PRINCIPAL_GID = '120363161345379149@g.us';
const ERRORS_BOT_GID = '120363427163636523@g.us';
const BONUS_DATA_DIR = path.join(__dirname, '..', 'data');
const ESTIMATED_MONTHLY_PAYROLL_FALLBACK = 1530000;

function isDeepSeekOffPeakUtc(now = new Date()) {
  // DeepSeek off-peak: 16:30–00:30 UTC (11:30 a.m.–7:30 p.m. COT)
  const minsUtc = now.getUTCHours() * 60 + now.getUTCMinutes();
  return minsUtc >= (16 * 60 + 30) || minsUtc <= 30;
}

function getQualitativeCachePath(monthStr) {
  return path.join(BONUS_DATA_DIR, `bonus_qualitative_${monthStr}.json`);
}

function readQualitativeCache(monthStr) {
  try {
    const raw = fs.readFileSync(getQualitativeCachePath(monthStr), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeQualitativeCache(monthStr, payload) {
  try {
    fs.mkdirSync(BONUS_DATA_DIR, { recursive: true });
    fs.writeFileSync(getQualitativeCachePath(monthStr), JSON.stringify(payload, null, 2));
  } catch (e) {
    console.warn('[BonusReport] No se pudo guardar caché cualitativo:', e.message);
  }
}

function getCurrentMonthBogota() {
  const bogota = new Date(Date.now() - 5 * 3600 * 1000);
  return `${bogota.getUTCFullYear()}-${String(bogota.getUTCMonth() + 1).padStart(2, '0')}`;
}

function getMonthBounds(monthStr) {
  const [y, m] = String(monthStr).split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    start: `${monthStr}-01`,
    end: `${monthStr}-${String(lastDay).padStart(2, '0')}`,
    lastDay,
  };
}

function roundTo10k(n) {
  return Math.max(0, Math.round(Number(n || 0) / 10000) * 10000);
}

/**
 * Calcula presupuesto máximo disponible para bonos según utilidad real
 * (descontando costos fijos de infraestructura y nómina estimada/real, tope estricto $200.000).
 */
async function getAvailableBonusBudget(monthStr, maxCapCop = DEFAULT_MAX_BONUS_COP) {
  const { start, end } = getMonthBounds(monthStr);
  try {
    const [rows] = await pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS income,
         COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS expense,
         COALESCE(SUM(CASE WHEN type = 'expense' AND UPPER(platform) LIKE 'NOMINA%' THEN amount ELSE 0 END), 0) AS nomina_in_cash
       FROM cash_flow_entries
       WHERE entry_date BETWEEN ? AND ?`,
      [start, end]
    );
    const income = Number(rows[0]?.income || 0);
    const expense = Number(rows[0]?.expense || 0);
    const nominaInCash = Number(rows[0]?.nomina_in_cash || 0);
    const grossCashNet = income - expense;
    const fixedInfra = DEFAULT_FIXED_INFRA_COP;
    const estimatedRemainingPayroll = nominaInCash < 500000
      ? Math.max(0, ESTIMATED_MONTHLY_PAYROLL_FALLBACK - nominaInCash)
      : 0;
    const realNetProfit = grossCashNet - fixedInfra - estimatedRemainingPayroll;

    // Presupuesto prudente: hasta 10% de la utilidad real neta después de fijos y nómina, tope estricto $200.000
    const prudentBudget = realNetProfit > 0 ? Math.floor((realNetProfit * 0.1) / 10000) * 10000 : 0;
    const cap = Math.max(0, Math.min(maxCapCop, prudentBudget));

    return {
      income,
      expense,
      nominaInCash,
      grossCashNet,
      fixedInfra,
      estimatedRemainingPayroll,
      netCash: realNetProfit,
      realNetProfit,
      prudentBudget,
      capCop: cap,
    };
  } catch (err) {
    return {
      income: 0,
      expense: 0,
      nominaInCash: 0,
      grossCashNet: 0,
      fixedInfra: DEFAULT_FIXED_INFRA_COP,
      estimatedRemainingPayroll: 0,
      netCash: 0,
      realNetProfit: 0,
      prudentBudget: 0,
      capCop: maxCapCop,
      error: err.message,
    };
  }
}

function safeParseJsonObject(rawText) {
  const s = String(rawText || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : s;
  const first = candidate.indexOf('{');
  const last = candidate.lastIndexOf('}');
  if (first === -1 || last === -1 || last <= first) return null;
  try {
    return JSON.parse(candidate.slice(first, last + 1));
  } catch {
    return null;
  }
}

/**
 * Análisis cualitativo mensual usando Antigravity CLI (`agy`) con **Gemini Neon**
 * (ejecutado automáticamente con `nice -n 10` en Linux via cliAgentService.js),
 * con fallback opcional a DeepSeek si la CLI no está disponible.
 *
 * Lee mensajes reales de Junta Principal y Errors bot para evaluar mentalidad de dueño:
 * ponerse la 10, control de gastos innecesarios, ejecución/calidad y carga de coaching.
 */
async function runQualitativeBonusReview(agent, monthStr, { force = false } = {}) {
  const cached = readQualitativeCache(monthStr);
  const agentKey = String(agent.id);
  if (!force && cached && cached.agents && cached.agents[agentKey]) {
    return cached.agents[agentKey];
  }

  const { start, end } = getMonthBounds(monthStr);
  const [msgs] = await pool.query(
    `SELECT chat_id, sender_name, body, created_at
     FROM messages
     WHERE chat_id IN (?, ?)
       AND created_at BETWEEN ? AND ?
       AND body IS NOT NULL
       AND TRIM(body) <> ''
     ORDER BY created_at ASC
     LIMIT 2500`,
    [JUNTA_PRINCIPAL_GID, ERRORS_BOT_GID, `${start} 00:00:00`, `${end} 23:59:59`]
  );

  if (!msgs || msgs.length === 0) {
    return { ok: false, skipped: true, reason: 'Sin mensajes en Junta Principal / Errors bot' };
  }

  const transcript = msgs
    .map(m => {
      const isErrors = m.chat_id === ERRORS_BOT_GID;
      const grp = isErrors ? 'ERRORS' : 'JUNTA';
      const dt = new Date(m.created_at).toISOString().slice(5, 16).replace('T', ' ');
      const who = String(m.sender_name || 'Miembro').slice(0, 24);
      const maxChars = isErrors ? 160 : 280;
      const txt = String(m.body || '').replace(/\s+/g, ' ').slice(0, maxChars);
      return `[${dt}][${grp}] ${who}: ${txt}`;
    })
    .join('\n');

  const systemInstruction = 'Eres un auditor justo y objetivo de desempeño operativo. Devuelve únicamente JSON válido, sin markdown ni texto adicional.';
  const prompt = `Analiza estos mensajes del mes ${monthStr} de los grupos internos (JUNTA = Junta Principal, ERRORS = Errors bot) para evaluar a la persona "${agent.fullname}" en Sheerit.

REGLAS ESTRICTAS DE JUSTICIA (NO VIOLAR):
- NO culpes ni penalices a "${agent.fullname}" por **errores técnicos del bot, caídas de sesión, bugs de código ni commits correctivos automáticos** en el grupo ERRORS (esos commits los lanza la CLI/ingeniería, NO el asesor). Solo evalúa si siguió las reglas (ej. reportar en Errors bot antes de editar fechas manualmente).
- NO penalices a "${agent.fullname}" por **códigos 2FA/SMS a los que NO tiene acceso** (por ejemplo, códigos de Apple TV / Apple ID que llegan únicamente a la eSIM personal del líder).

Enfócate en lo que REALMENTE depende de ella e impacta la contabilidad/operación:
1. ponerse_la_10 (0-100): iniciativa, sentido de pertenencia, anticipar problemas o vencimientos, cerrar pendientes antes de días libres, apoyar en urgencias sin esperar que le digan.
2. control_gastos (0-100): detectar gastos innecesarios, cobros dobles, cuentas vencidas/ociosas, precios raros en renovaciones, proteger margen.
3. ejecucion_y_calidad (0-100): precisión al registrar renovaciones, seguir reglas operativas, evitar errores de copy o descuidos con clientes (EXCLUYENDO bugs del bot y códigos 2FA sin acceso).
4. coaching_recibido (0-100, donde 100 = muy autónoma / poco coaching necesario; 0 = requiere mucho acompañamiento en lo básico).

Responde SOLO JSON válido con esta forma exacta:
{
  "ponerse_la_10": 0,
  "control_gastos": 0,
  "ejecucion_y_calidad": 0,
  "coaching_recibido": 0,
  "bonus_adjustment_pct": 0,
  "pros_cualitativos": ["max 3 bullets cortos con fecha si aplica"],
  "contras_cualitativos": ["max 3 bullets cortos con fecha si aplica, solo hechos bajo control de la asesora"],
  "resumen_ejecutivo": "max 2 frases directas"
}
(bonus_adjustment_pct entre -50 y 25; positivo solo si hay evidencia real de iniciativa/ahorro).

MENSAJES:
${transcript}`;

  let rawContent = '';
  let usedEngine = '';
  let usedModel = '';
  let cliError = null;

  // 1) Motor principal: Antigravity CLI (agy) con Gemini Neon + nice -n 10
  try {
    const cliAgent = require('../cliAgentService');
    const cliModels = ['Gemini Neon (Medium)', 'Gemini Neon (Low)', 'Gemini Helium (Medium)'];
    const cliOut = await cliAgent.callAgyCli(prompt, systemInstruction, null, {
      models: cliModels,
      timeoutMs: 120000,
    });
    if (cliOut) {
      rawContent = cliOut;
      usedEngine = 'agy-cli';
      usedModel = 'Gemini Neon (Medium/Low)';
    }
  } catch (err) {
    cliError = err?.message || String(err);
    console.warn('[BonusReport] agy CLI falló, evaluando fallback a DeepSeek:', cliError);
  }

  // 2) Fallback opcional: DeepSeek (si agy no devolvió salida)
  if (!rawContent && process.env.DEEPSEEK_API_KEY) {
    const apiBase = (process.env.DEEPSEEK_API_BASE || 'https://api.deepseek.com').replace(/\/$/, '');
    const model = process.env.DEEPSEEK_MODEL || 'deepseek-chat';
    const res = await fetch(`${apiBase}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.15,
        max_tokens: 700,
        messages: [
          { role: 'system', content: systemInstruction },
          { role: 'user', content: prompt },
        ],
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { ok: false, error: `agy: ${cliError || 'vacío'} | DeepSeek HTTP ${res.status}: ${errText.slice(0, 140)}` };
    }
    const data = await res.json();
    rawContent = data?.choices?.[0]?.message?.content || '';
    usedEngine = 'deepseek-fallback';
    usedModel = model;
  }

  if (!rawContent) {
    return { ok: false, error: cliError || 'Ni agy CLI ni DeepSeek estuvieron disponibles' };
  }

  // Extraer JSON incluso si agy CLI envuelve la salida en {"response": "..."} o {"result": "..."}
  let parsed = safeParseJsonObject(rawContent);
  const innerRaw = parsed && (typeof parsed.response === 'string' ? parsed.response : (typeof parsed.result === 'string' ? parsed.result : null));
  if (innerRaw && parsed.ponerse_la_10 === undefined) {
    const inner = safeParseJsonObject(innerRaw);
    if (inner) parsed = inner;
  }
  if (!parsed || parsed.ponerse_la_10 === undefined) {
    return { ok: false, error: `Respuesta de ${usedEngine} no contenía JSON válido`, raw: String(rawContent).slice(0, 220) };
  }

  const clamp100 = (n) => Math.max(0, Math.min(100, Math.round(Number(n || 0))));
  const result = {
    ok: true,
    engine: usedEngine,
    model: usedModel,
    analyzedAt: new Date().toISOString(),
    messagesAnalyzed: msgs.length,
    offPeak: isDeepSeekOffPeakUtc(),
    ponerse_la_10: clamp100(parsed.ponerse_la_10),
    control_gastos: clamp100(parsed.control_gastos),
    ejecucion_y_calidad: clamp100(parsed.ejecucion_y_calidad),
    coaching_recibido: clamp100(parsed.coaching_recibido),
    bonus_adjustment_pct: Math.max(-50, Math.min(25, Math.round(Number(parsed.bonus_adjustment_pct || 0)))),
    pros_cualitativos: Array.isArray(parsed.pros_cualitativos) ? parsed.pros_cualitativos.slice(0, 3) : [],
    contras_cualitativos: Array.isArray(parsed.contras_cualitativos) ? parsed.contras_cualitativos.slice(0, 3) : [],
    resumen_ejecutivo: String(parsed.resumen_ejecutivo || '').slice(0, 400),
  };

  const nextCache = cached && typeof cached === 'object' ? cached : { month: monthStr, agents: {} };
  nextCache.month = monthStr;
  nextCache.updatedAt = new Date().toISOString();
  nextCache.agents = nextCache.agents || {};
  nextCache.agents[agentKey] = result;
  writeQualitativeCache(monthStr, nextCache);

  return result;
}

const runQualitativeDeepSeekReview = runQualitativeBonusReview;

/**
 * Evalúa un asesor activo con pros, contras, score (0–100) y bono sugerido.
 */
async function evaluateAgentForMonth(agent, monthStr, budgetCapCop = DEFAULT_MAX_BONUS_COP) {
  const { start, end } = getMonthBounds(monthStr);
  const nameToken = String(agent.fullname || '').trim().split(/\s+/)[0] || '';
  const likeName = `%${nameToken}%`;

  // --- POSITIVOS ---
  const [resRows] = await pool.query(
    `SELECT COUNT(*) AS rows_cnt,
            COUNT(DISTINCT phone) AS unique_clients,
            COUNT(DISTINCT DATE(resolvedAt)) AS days_active
     FROM resolved_tickets_log
     WHERE agent LIKE ? AND resolvedAt BETWEEN ? AND ?`,
    [likeName, `${start} 00:00:00`, `${end} 23:59:59`]
  );
  const uniqueClients = Number(resRows[0]?.unique_clients || 0);
  const daysActive = Number(resRows[0]?.days_active || 0);

  const [renRows] = await pool.query(
    `SELECT COUNT(*) AS cnt,
            COALESCE(SUM(amount_paid), 0) AS total_paid
     FROM account_renewals
     WHERE registered_by LIKE ? AND created_at BETWEEN ? AND ?`,
    [likeName, `${start} 00:00:00`, `${end} 23:59:59`]
  );
  const renewalsCount = Number(renRows[0]?.cnt || 0);
  const renewalsTotal = Number(renRows[0]?.total_paid || 0);

  // --- NEGATIVOS / COACHING ---
  // 1) Typos sospechosos en account_renewals (montos irrealmente bajos <$1k o Spotify >=$100k)
  const [typoRows] = await pool.query(
    `SELECT id, platform, account_email, amount_paid
     FROM account_renewals
     WHERE registered_by LIKE ?
       AND created_at BETWEEN ? AND ?
       AND ((amount_paid > 0 AND amount_paid < 1000)
            OR (LOWER(platform) LIKE '%spotify%' AND amount_paid >= 100000))`,
    [likeName, `${start} 00:00:00`, `${end} 23:59:59`]
  );

  // 2) Solicitudes de cambio de horario en el mes
  const [schedRows] = await pool.query(
    `SELECT id, status, summary_text
     FROM schedule_change_requests
     WHERE agent_name LIKE ? AND created_at BETWEEN ? AND ?`,
    [likeName, `${start} 00:00:00`, `${end} 23:59:59`]
  );

  // 3) Llamados de atención / coaching detectados en Junta Principal (texto)
  const [coachRows] = await pool.query(
    `SELECT COUNT(*) AS cnt
     FROM messages
     WHERE chat_id = ?
       AND created_at BETWEEN ? AND ?
       AND sender_name NOT LIKE ?
       AND (
         LOWER(body) LIKE '%pilas con%'
         OR LOWER(body) LIKE '%en caso de urgencia se llama%'
         OR LOWER(body) LIKE '%hay regla%'
         OR LOWER(body) LIKE '%nunca se confirmo%'
         OR LOWER(body) LIKE '%dejaste sudamerica%'
         OR LOWER(body) LIKE '%contrasta%'
         OR LOWER(body) LIKE '%sin responder%'
         OR LOWER(body) LIKE '%no alcanzaste a responder%'
       )`,
    [JUNTA_PRINCIPAL_GID, `${start} 00:00:00`, `${end} 23:59:59`, likeName]
  );
  const coachingHits = Number(coachRows[0]?.cnt || 0);

  // --- RUBRICA TRANSPARENTE ---
  // Base positiva: hasta 100 puntos (esfuerzo, clientes, constancia, renovaciones)
  let basePoints = 0;
  const pros = [];
  const cons = [];

  if (uniqueClients > 0) {
    const pClients = Math.min(45, Math.round((uniqueClients / 200) * 45));
    basePoints += pClients;
    pros.push(`${uniqueClients} clientes únicos resueltos (+${pClients} pts)`);
  }
  if (daysActive > 0) {
    const pDays = Math.min(25, Math.round((daysActive / 20) * 25));
    basePoints += pDays;
    pros.push(`${daysActive} días activos (+${pDays} pts)`);
  }
  if (renewalsCount > 0) {
    const pRen = Math.min(30, Math.round((renewalsCount / 50) * 30));
    basePoints += pRen;
    pros.push(`${renewalsCount} renovaciones registradas por $${Math.round(renewalsTotal).toLocaleString('es-CO')} (+${pRen} pts)`);
  }

  // Deducciones objetivas
  let penaltyPoints = 0;
  if (typoRows.length > 0) {
    const pen = Math.min(25, typoRows.length * 8);
    penaltyPoints += pen;
    cons.push(`${typoRows.length} error(es) de monto sospechoso en renovaciones (-${pen} pts)`);
  }
  if (schedRows.length > 0) {
    const pen = Math.min(15, schedRows.length * 3);
    penaltyPoints += pen;
    cons.push(`${schedRows.length} cambio(s)/solicitud(es) de horario en el mes (-${pen} pts)`);
  }
  if (coachingHits > 0) {
    const pen = Math.min(35, coachingHits * 8);
    penaltyPoints += pen;
    cons.push(`${coachingHits} llamado(s) de atención/coaching en Junta Principal (-${pen} pts)`);
  }

  const finalScore = Math.max(0, Math.min(100, basePoints - penaltyPoints));
  const rawSuggested = roundTo10k((finalScore / 100) * budgetCapCop);
  const suggestedBonus = Math.min(DEFAULT_MAX_BONUS_COP, budgetCapCop, rawSuggested);
  const cachedQual = readQualitativeCache(monthStr)?.agents?.[String(agent.id)] || null;

  return {
    agentId: agent.id,
    fullname: agent.fullname,
    month: monthStr,
    metrics: {
      uniqueClients,
      daysActive,
      renewalsCount,
      renewalsTotal,
      typoCount: typoRows.length,
      scheduleRequests: schedRows.length,
      coachingHits,
    },
    basePoints,
    penaltyPoints,
    finalScore,
    budgetCapCop,
    suggestedBonus,
    pros,
    cons,
    qualitative: cachedQual,
  };
}

/**
 * Ejecuta la evaluación para todos los asesores activos en nómina.
 */
async function evaluateMonthlyBonuses(monthStr = getCurrentMonthBogota(), { maxBonusCop = DEFAULT_MAX_BONUS_COP, apply = false } = {}) {
  const budget = await getAvailableBonusBudget(monthStr, maxBonusCop);
  const [agents] = await pool.query(
    `SELECT id, fullname, role FROM agents WHERE status = 'active' AND exclude_from_payroll = 0`
  );

  const evaluations = [];
  for (const agent of agents) {
    const ev = await evaluateAgentForMonth(agent, monthStr, budget.capCop);
    evaluations.push(ev);

    if (apply) {
      const reason = (
        `CLI ${monthStr} score=${ev.finalScore}/100 (base ${ev.basePoints} - pen ${ev.penaltyPoints}): ` +
        `+${ev.metrics.uniqueClients} cli, ${ev.metrics.renewalsCount} ren; ` +
        `-${ev.metrics.typoCount} typos, ${ev.metrics.scheduleRequests} cambios, ${ev.metrics.coachingHits} coaching.`
      ).slice(0, 255);

      const [existing] = await pool.query(
        `SELECT id, amount, reason FROM agent_bonuses WHERE agent_id = ? AND bonus_month = ? AND amount > 0 ORDER BY id DESC LIMIT 1`,
        [agent.id, monthStr]
      );
      if (existing.length > 0) {
        const old = existing[0];
        await pool.query('UPDATE agent_bonuses SET amount = ?, reason = ? WHERE id = ?', [ev.suggestedBonus, reason, old.id]);
        await pool.query(
          `INSERT INTO agent_bonus_history (bonus_id, agent_id, action, old_amount, new_amount, old_reason, new_reason, performed_by)
           VALUES (?, ?, 'edit', ?, ?, ?, ?, 'cli-bonus-evaluator')`,
          [old.id, agent.id, old.amount, ev.suggestedBonus, old.reason, reason]
        );
      } else if (ev.suggestedBonus > 0) {
        const [ins] = await pool.query(
          `INSERT INTO agent_bonuses (agent_id, bonus_month, amount, reason) VALUES (?, ?, ?, ?)`,
          [agent.id, monthStr, ev.suggestedBonus, reason]
        );
        await pool.query(
          `INSERT INTO agent_bonus_history (bonus_id, agent_id, action, old_amount, new_amount, old_reason, new_reason, performed_by)
           VALUES (?, ?, 'create', NULL, ?, NULL, ?, 'cli-bonus-evaluator')`,
          [ins.insertId, agent.id, ev.suggestedBonus, reason]
        );
      }
    }
  }

  return {
    month: monthStr,
    applied: apply,
    budget,
    evaluations,
  };
}

function formatBonusReportWhatsApp(report) {
  const b = report.budget || {};
  const header =
    `📊 *EVALUACIÓN MENSUAL DE BONOS (${report.month}) — SOLO PROPUESTA*\n` +
    `Ingresos: *$${Math.round(b.income || 0).toLocaleString('es-CO')}* | Egresos: *$${Math.round(b.expense || 0).toLocaleString('es-CO')}*\n` +
    `Costos fijos: *−$${Math.round(b.fixedInfra || DEFAULT_FIXED_INFRA_COP).toLocaleString('es-CO')}*` +
    (b.estimatedRemainingPayroll > 0 ? ` | Nómina est. pend.: *−$${Math.round(b.estimatedRemainingPayroll).toLocaleString('es-CO')}*` : '') + `\n` +
    `Utilidad real estimada: *$${Math.round(b.realNetProfit ?? b.netCash ?? 0).toLocaleString('es-CO')}*\n` +
    `Tope bono disponible (10%): *$${Number(b.capCop || 0).toLocaleString('es-CO')}* (máx. $${DEFAULT_MAX_BONUS_COP.toLocaleString('es-CO')})\n`;

  const blocks = (report.evaluations || []).map(ev => {
    const pros = ev.pros.length ? ev.pros.map(p => `  ✅ ${p}`).join('\n') : '  • Sin pros registrados';
    const cons = ev.cons.length ? ev.cons.map(c => `  ⚠️ ${c}`).join('\n') : '  • Sin contras registrados';
    let qualBlock = '';
    if (ev.qualitative && ev.qualitative.ok) {
      const q = ev.qualitative;
      qualBlock =
        `\n  🧠 *Análisis cualitativo (${q.model || q.engine || 'agy-cli'}, ${q.messagesAnalyzed} msgs):*\n` +
        `  • Ponerse la 10: *${q.ponerse_la_10}/100* | Control gastos: *${q.control_gastos}/100*\n` +
        `  • Ejecución: *${q.ejecucion_y_calidad}/100* | Autonomía: *${q.coaching_recibido}/100*\n` +
        (q.resumen_ejecutivo ? `  • _${q.resumen_ejecutivo}_\n` : '') +
        (q.pros_cualitativos?.length ? `  • + ${q.pros_cualitativos.join(' | ')}\n` : '') +
        (q.contras_cualitativos?.length ? `  • − ${q.contras_cualitativos.join(' | ')}\n` : '');
    }
    return (
      `\n👤 *${ev.fullname}* — Score cuantitativo: *${ev.finalScore}/100* (base ${ev.basePoints} − pen ${ev.penaltyPoints})\n` +
      `${pros}\n${cons}${qualBlock}` +
      `💰 *Bono sugerido (cuantitativo):* *$${ev.suggestedBonus.toLocaleString('es-CO')} COP*`
    );
  });

  const footer =
    `\n\n_Solo propuesta: no modifica nómina hasta que tú lo apruebes._\n` +
    `_Para aplicar por CLI:_ \`node services/monthlyBonusEvaluatorService.js ${report.month} --apply\``;

  return `${header}${blocks.join('\n')}${footer}`;
}

let bonusReportSchedulerStarted = false;
let bonusReportRunning = false;

function initMonthlyBonusReportScheduler(getClient, getStatus, notifyJid) {
  if (bonusReportSchedulerStarted) return;
  bonusReportSchedulerStarted = true;

  const fs = require('fs');
  const path = require('path');
  const statePath = path.join(__dirname, '..', 'data', 'last_bonus_report_month.json');

  const readLastSent = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return raw && raw.lastMonth ? String(raw.lastMonth) : '';
    } catch {
      return '';
    }
  };

  const writeLastSent = (monthStr) => {
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify({ lastMonth: monthStr, sentAt: new Date().toISOString() }, null, 2));
    } catch (e) {
      console.warn('[BonusReport] No se pudo guardar estado:', e.message);
    }
  };

  const checkAndSend = async () => {
    if (bonusReportRunning) return;
    const bogota = new Date(Date.now() - 5 * 3600 * 1000);
    const day = bogota.getUTCDate();
    const hour = bogota.getUTCHours();
    const monthStr = `${bogota.getUTCFullYear()}-${String(bogota.getUTCMonth() + 1).padStart(2, '0')}`;

    // Días 27-29 (o últimos 3 días antes de cierre en febrero):
    // pre-calcula y cachea el análisis cualitativo usando agy CLI (Gemini Neon, nice -n 10).
    const lastDay = new Date(Date.UTC(bogota.getUTCFullYear(), bogota.getUTCMonth() + 1, 0)).getUTCDate();
    const targetDay = Math.min(30, lastDay);
    if (day >= targetDay - 3 && day < targetDay) {
      const qualCache = readQualitativeCache(monthStr);
      const alreadyToday = qualCache?.updatedAt && qualCache.updatedAt.slice(0, 10) === new Date().toISOString().slice(0, 10);
      if (!alreadyToday) {
        try {
          const [agents] = await pool.query(
            `SELECT id, fullname, role FROM agents WHERE status = 'active' AND exclude_from_payroll = 0`
          );
          for (const ag of agents) {
            await runQualitativeBonusReview(ag, monthStr, { force: true });
          }
          console.log(`[BonusReport] 🧠 Pre-análisis cualitativo (agy CLI Neon, nice -n 10) guardado para ${monthStr}.`);
        } catch (qErr) {
          console.warn('[BonusReport] Error en pre-análisis cualitativo:', qErr.message);
        }
      }
    }

    // En febrero no existe día 30; enviar el último día (28/29). Resto de meses: día 30 desde las 9:00 a.m. COT.
    if (day !== targetDay || hour < 9) return;
    if (readLastSent() === monthStr) return;

    const client = typeof getClient === 'function' ? getClient() : null;
    const status = typeof getStatus === 'function' ? getStatus() : '';
    if (!client || status !== 'CONNECTED' || !notifyJid) return;

    bonusReportRunning = true;
    try {
      const report = await evaluateMonthlyBonuses(monthStr, { apply: false });
      const msg = formatBonusReportWhatsApp(report);
      await client.sendMessage(notifyJid, msg);
      writeLastSent(monthStr);
      console.log(`[BonusReport] ✅ Reporte mensual de bonos (${monthStr}) enviado a ${notifyJid}.`);
    } catch (err) {
      console.error('[BonusReport] Error enviando reporte:', err?.message || err);
    } finally {
      bonusReportRunning = false;
    }
  };

  // Revisión cada 30 minutos (y 1 chequeo al arrancar tras 45s)
  setTimeout(checkAndSend, 45 * 1000);
  setInterval(checkAndSend, 30 * 60 * 1000);
  console.log('📊 [BONUS-REPORT] Reporte automático de bonos (día 30, 9:00 a.m. COT) inicializado.');
}

module.exports = {
  DEFAULT_MAX_BONUS_COP,
  isDeepSeekOffPeakUtc,
  getAvailableBonusBudget,
  runQualitativeBonusReview,
  runQualitativeDeepSeekReview,
  evaluateAgentForMonth,
  evaluateMonthlyBonuses,
  formatBonusReportWhatsApp,
  initMonthlyBonusReportScheduler,
};

if (require.main === module) {
  require('dotenv').config();
  const args = process.argv.slice(2);
  const monthArg = args.find(a => /^\d{4}-\d{2}$/.test(a)) || getCurrentMonthBogota();
  const shouldApply = args.includes('--apply');
  const shouldQualitative = args.includes('--qualitative');

  (async () => {
    if (shouldQualitative) {
      const [agents] = await pool.query(
        `SELECT id, fullname, role FROM agents WHERE status = 'active' AND exclude_from_payroll = 0`
      );
      for (const ag of agents) {
        const res = await runQualitativeDeepSeekReview(ag, monthArg, { force: true });
        console.log(`\n🧠 ${ag.fullname} (${monthArg}):`, JSON.stringify(res, null, 2));
      }
    }
    const report = await evaluateMonthlyBonuses(monthArg, { apply: shouldApply });
    console.log(`\n=== EVALUACIÓN DE BONOS (${report.month}) ${report.applied ? '[APLICADO]' : '[SOLO PROPUESTA]'} ===`);
    console.log(
      `Utilidad real estimada: $${Math.round(report.budget.realNetProfit ?? report.budget.netCash).toLocaleString('es-CO')} ` +
      `(Ing $${Math.round(report.budget.income).toLocaleString('es-CO')} - Egr $${Math.round(report.budget.expense).toLocaleString('es-CO')} - Fijos $${Math.round(report.budget.fixedInfra || DEFAULT_FIXED_INFRA_COP).toLocaleString('es-CO')}) | ` +
      `Tope bono disponible: $${report.budget.capCop.toLocaleString('es-CO')} (máx. $${DEFAULT_MAX_BONUS_COP.toLocaleString('es-CO')})\n`
    );
    for (const ev of report.evaluations) {
      console.log(`👤 ${ev.fullname} — Score: ${ev.finalScore}/100 (base ${ev.basePoints} - deducciones ${ev.penaltyPoints})`);
      console.log(`   ✅ Pros: ${ev.pros.join(' | ') || 'Ninguno registrado'}`);
      console.log(`   ⚠️ Contras: ${ev.cons.join(' | ') || 'Ninguno registrado'}`);
      if (ev.qualitative && ev.qualitative.ok) {
        const q = ev.qualitative;
        console.log(`   🧠 Cualitativo: 10=${q.ponerse_la_10} | Gastos=${q.control_gastos} | Ejec=${q.ejecucion_y_calidad} | Auto=${q.coaching_recibido}`);
        console.log(`      ${q.resumen_ejecutivo}`);
      }
      console.log(`   💰 Bono sugerido: $${ev.suggestedBonus.toLocaleString('es-CO')} COP\n`);
    }
    process.exit(0);
  })().catch(err => {
    console.error('Error evaluando bonos:', err.message);
    process.exit(1);
  });
}
