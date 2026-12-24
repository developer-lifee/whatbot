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

const { pool } = require('../database');

const DEFAULT_MAX_BONUS_COP = 200000;
const JUNTA_PRINCIPAL_GID = '120363161345379149@g.us';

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
 * Calcula presupuesto máximo disponible para bonos según Contabilidad (nunca > $200.000).
 */
async function getAvailableBonusBudget(monthStr, maxCapCop = DEFAULT_MAX_BONUS_COP) {
  const { start, end } = getMonthBounds(monthStr);
  try {
    const [rows] = await pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS income,
         COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS expense
       FROM cash_flow_entries
       WHERE entry_date BETWEEN ? AND ?`,
      [start, end]
    );
    const income = Number(rows[0]?.income || 0);
    const expense = Number(rows[0]?.expense || 0);
    const netCash = income - expense;

    // Presupuesto prudente: hasta 10% del flujo neto positivo del mes, tope estricto $200.000
    const prudentBudget = netCash > 0 ? Math.floor((netCash * 0.1) / 10000) * 10000 : 0;
    const cap = Math.max(0, Math.min(maxCapCop, prudentBudget));

    return {
      income,
      expense,
      netCash,
      prudentBudget,
      capCop: cap,
    };
  } catch (err) {
    return {
      income: 0,
      expense: 0,
      netCash: 0,
      prudentBudget: 0,
      capCop: maxCapCop,
      error: err.message,
    };
  }
}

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
  const header =
    `📊 *EVALUACIÓN MENSUAL DE BONOS (${report.month}) — SOLO PROPUESTA*\n` +
    `Flujo neto: *$${Math.round(report.budget.netCash).toLocaleString('es-CO')}* ` +
    `(Ing $${Math.round(report.budget.income).toLocaleString('es-CO')} − Egr $${Math.round(report.budget.expense).toLocaleString('es-CO')})\n` +
    `Tope bono disponible: *$${report.budget.capCop.toLocaleString('es-CO')}* (máx. $${DEFAULT_MAX_BONUS_COP.toLocaleString('es-CO')})\n`;

  const blocks = (report.evaluations || []).map(ev => {
    const pros = ev.pros.length ? ev.pros.map(p => `  ✅ ${p}`).join('\n') : '  • Sin pros registrados';
    const cons = ev.cons.length ? ev.cons.map(c => `  ⚠️ ${c}`).join('\n') : '  • Sin contras registrados';
    return (
      `\n👤 *${ev.fullname}* — Score: *${ev.finalScore}/100* (base ${ev.basePoints} − pen ${ev.penaltyPoints})\n` +
      `${pros}\n${cons}\n` +
      `💰 *Bono sugerido:* *$${ev.suggestedBonus.toLocaleString('es-CO')} COP*`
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

    // En febrero no existe día 30; enviar el último día (28/29). Resto de meses: día 30 desde las 9:00 a.m. COT.
    const lastDay = new Date(Date.UTC(bogota.getUTCFullYear(), bogota.getUTCMonth() + 1, 0)).getUTCDate();
    const targetDay = Math.min(30, lastDay);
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
  getAvailableBonusBudget,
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

  evaluateMonthlyBonuses(monthArg, { apply: shouldApply })
    .then(report => {
      console.log(`\n=== EVALUACIÓN DE BONOS (${report.month}) ${report.applied ? '[APLICADO]' : '[SOLO PROPUESTA]'} ===`);
      console.log(
        `Flujo neto mes: $${Math.round(report.budget.netCash).toLocaleString('es-CO')} ` +
        `(Ingresos $${Math.round(report.budget.income).toLocaleString('es-CO')} - Egresos $${Math.round(report.budget.expense).toLocaleString('es-CO')}) | ` +
        `Tope bono disponible: $${report.budget.capCop.toLocaleString('es-CO')} (máx. $${DEFAULT_MAX_BONUS_COP.toLocaleString('es-CO')})\n`
      );
      for (const ev of report.evaluations) {
        console.log(`👤 ${ev.fullname} — Score: ${ev.finalScore}/100 (base ${ev.basePoints} - deducciones ${ev.penaltyPoints})`);
        console.log(`   ✅ Pros: ${ev.pros.join(' | ') || 'Ninguno registrado'}`);
        console.log(`   ⚠️ Contras: ${ev.cons.join(' | ') || 'Ninguno registrado'}`);
        console.log(`   💰 Bono sugerido: $${ev.suggestedBonus.toLocaleString('es-CO')} COP\n`);
      }
      process.exit(0);
    })
    .catch(err => {
      console.error('Error evaluando bonos:', err.message);
      process.exit(1);
    });
}
