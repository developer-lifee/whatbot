const { pool } = require('../database');
const { getSupportScheduleConfig } = require('../supportScheduleService');

let schedulerStarted = false;
let isRunning = false;

function getBogotaDateInfo() {
  const bogota = new Date(Date.now() - 5 * 3600 * 1000);
  const year = bogota.getUTCFullYear();
  const month = bogota.getUTCMonth() + 1;
  const day = bogota.getUTCDate();

  const prevDate = new Date(Date.UTC(year, month - 2, 1));
  const prevYear = prevDate.getUTCFullYear();
  const prevMonth = prevDate.getUTCMonth() + 1;
  const prevMonthStr = `${prevYear}-${String(prevMonth).padStart(2, '0')}`;
  const daysInPrevMonth = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
  const startDateStr = `${prevMonthStr}-01`;
  const endDateStr = `${prevMonthStr}-${String(daysInPrevMonth).padStart(2, '0')}`;

  return {
    dayOfMonth: day,
    currentMonthStr: `${year}-${String(month).padStart(2, '0')}`,
    prevMonthStr,
    startDateStr,
    endDateStr
  };
}

function getMondayStr(dateObj) {
  const d = new Date(dateObj.getTime());
  const day = d.getUTCDay();
  const diff = d.getUTCDate() - day + (day === 0 ? -6 : 1);
  d.setUTCDate(diff);
  return d.toISOString().slice(0, 10);
}

async function computeAgentPeriodHours(agentId, startDateStr, endDateStr, schedules) {
  const startObj = new Date(`${startDateStr}T00:00:00Z`);
  const endObj = new Date(`${endDateStr}T00:00:00Z`);
  let totalNetMinutes = 0;

  let curr = new Date(startObj.getTime());
  while (curr <= endObj) {
    const dayOfWeek = curr.getUTCDay();
    const mondayStr = getMondayStr(curr);
    const hasCustomWeek = schedules.some(s => s.agent_id === agentId && s.week_start === mondayStr);
    const targetWeekStart = hasCustomWeek ? mondayStr : 'default';
    const daySlots = schedules.filter(
      s => s.agent_id === agentId && s.week_start === targetWeekStart && s.day_of_week === dayOfWeek
    );

    for (const slot of daySlots) {
      if (!slot.start_time || !slot.end_time) continue;
      const [sh, sm] = String(slot.start_time).split(':').map(Number);
      const [eh, em] = String(slot.end_time).split(':').map(Number);
      const diff = (eh * 60 + em) - (sh * 60 + sm);
      if (diff <= 0) continue;

      let breakMin = 0;
      if (slot.break_type === 'break_30') breakMin = 30;
      else if (slot.break_type === 'lunch_60') breakMin = 60;
      else if (slot.break_type === 'lunch_120') breakMin = 120;

      totalNetMinutes += Math.max(0, diff - breakMin);
    }

    curr.setUTCDate(curr.getUTCDate() + 1);
  }

  return Math.round((totalNetMinutes / 60) * 100) / 100;
}

async function autoSettlePendingPreviousMonth({ force = false, client = null, notifyJid = null } = {}) {
  const { dayOfMonth, prevMonthStr, startDateStr, endDateStr } = getBogotaDateInfo();

  // Esperar 3 días completos de gracia (días 1, 2 y 3 del mes); auto-liquidar a partir del día 4
  if (!force && dayOfMonth <= 3) {
    return { skipped: true, reason: `grace_period_day_${dayOfMonth}`, prevMonthStr };
  }

  const supportConfig = typeof getSupportScheduleConfig === 'function' ? getSupportScheduleConfig() : {};
  const hourlyRate = parseFloat(supportConfig.hourly_rate || 8333);
  const trialHourlyRate = parseFloat(supportConfig.trial_hourly_rate || 5000);
  const trialHoursTarget = parseFloat(supportConfig.trial_hours_target || 80);

  const [agents] = await pool.query(
    `SELECT id, fullname, role FROM agents WHERE status = 'active' AND exclude_from_payroll = 0`
  );
  if (!agents || agents.length === 0) {
    return { settled: [], prevMonthStr };
  }

  const [existingRows] = await pool.query(
    `SELECT DISTINCT agent_id FROM monthly_payroll WHERE payroll_month = ?`,
    [prevMonthStr]
  );
  const alreadySettledIds = new Set(existingRows.map(r => Number(r.agent_id)));
  const pendingAgents = agents.filter(a => !alreadySettledIds.has(Number(a.id)));
  if (pendingAgents.length === 0) {
    return { settled: [], prevMonthStr, message: 'Todos los asesores activos ya tienen liquidación.' };
  }

  // Cargar horarios y bonos del mes anterior
  const weekStarts = new Set();
  let c = new Date(`${startDateStr}T00:00:00Z`);
  const endObj = new Date(`${endDateStr}T00:00:00Z`);
  while (c <= endObj) {
    weekStarts.add(getMondayStr(c));
    c.setUTCDate(c.getUTCDate() + 1);
  }
  const weekStartsList = Array.from(weekStarts);
  let schedules = [];
  if (weekStartsList.length > 0) {
    const [sRows] = await pool.query(
      'SELECT * FROM agent_schedules WHERE week_start IN (?) OR week_start = "default"',
      [weekStartsList]
    );
    schedules = sRows;
  }

  const [bonuses] = await pool.query(
    "SELECT * FROM agent_bonuses WHERE bonus_month = ? OR ((bonus_month IS NULL OR bonus_month = '') AND created_at >= ? AND created_at <= ?)",
    [prevMonthStr, `${startDateStr} 00:00:00`, `${endDateStr} 23:59:59`]
  );

  const settled = [];
  for (const agent of pendingAgents) {
    const totalHours = await computeAgentPeriodHours(agent.id, startDateStr, endDateStr, schedules);
    const agentBonuses = bonuses.filter(b => b.agent_id === agent.id);
    const totalBonuses = Math.round(agentBonuses.reduce((sum, b) => sum + parseFloat(b.amount || 0), 0));

    if (totalHours <= 0 && totalBonuses === 0) continue;

    const [histRows] = await pool.query(
      'SELECT SUM(COALESCE(trial_hours, total_hours)) as total_hist FROM monthly_payroll WHERE agent_id = ? AND status = "paid" AND (payroll_month != ? OR payroll_month IS NULL)',
      [agent.id, prevMonthStr]
    );
    const totalHistTrial = parseFloat(histRows[0]?.total_hist || 0);
    const trialHoursLeft = Math.max(0, trialHoursTarget - totalHistTrial);

    let trHours = 0;
    let normHours = totalHours;
    let rateToUse = hourlyRate;
    let finalPayment = Math.round((totalHours * hourlyRate) + totalBonuses);

    if (agent.role === 'trial') {
      if (totalHours <= trialHoursLeft) {
        trHours = totalHours;
        normHours = 0;
        rateToUse = trialHourlyRate;
        finalPayment = Math.round((trHours * trialHourlyRate) + totalBonuses);
      } else {
        trHours = trialHoursLeft;
        normHours = Math.round((totalHours - trHours) * 100) / 100;
        finalPayment = Math.round((trHours * trialHourlyRate) + (normHours * hourlyRate) + totalBonuses);
        rateToUse = hourlyRate;
      }
      if (totalHistTrial + trHours >= trialHoursTarget) {
        await pool.query('UPDATE agents SET role = "agent" WHERE id = ?', [agent.id]);
      }
    }

    const periodLabel = `Auto-liquidación (3 días de gracia) ${startDateStr} al ${endDateStr}`;
    await pool.query(
      `INSERT INTO monthly_payroll
       (agent_id, payroll_month, start_date, end_date, total_hours, trial_hours, normal_hours, hourly_rate, total_bonuses, total_payment, period_label, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid')`,
      [agent.id, prevMonthStr, startDateStr, endDateStr, totalHours, trHours, normHours, rateToUse, totalBonuses, finalPayment, periodLabel]
    );

    if (finalPayment > 0) {
      try {
        const accountingService = require('../accountingService');
        const desc = `Auto-liquidación de nómina: ${agent.fullname} (${prevMonthStr})`;
        await pool.query(
          'DELETE FROM cash_flow_entries WHERE platform = "NOMINA" AND is_automated = 1 AND description LIKE ?',
          [`${desc}%`]
        );
        await accountingService.addTransaction('expense', 'NOMINA', finalPayment, desc, endDateStr, 1);
      } catch (accErr) {
        console.warn('[AutoPayroll] Error registrando en cash_flow_entries:', accErr.message);
      }
    }

    settled.push({
      agentId: agent.id,
      fullname: agent.fullname,
      totalHours,
      totalBonuses,
      finalPayment
    });
  }

  if (settled.length > 0 && client && notifyJid) {
    const lines = settled.map(
      s => `• *${s.fullname}*: ${s.totalHours}h (bonos/adelantos: $${s.totalBonuses.toLocaleString('es-CO')}) → *$${s.finalPayment.toLocaleString('es-CO')} COP*`
    );
    const msg =
      `⏰ *AUTO-LIQUIDACIÓN DE NÓMINA (${prevMonthStr})*\n\n` +
      `Pasaron los 3 días de gracia sin cierre manual, así que liquidé automáticamente:\n\n` +
      `${lines.join('\n')}\n\n` +
      `✅ Ya quedó guardado en \`monthly_payroll\` y flujo de caja.`;
    try {
      await client.sendMessage(notifyJid, msg);
    } catch (_) {}
  }

  return { settled, prevMonthStr };
}

function initAutoPayrollScheduler(getClient, getStatus, notifyJid) {
  if (schedulerStarted) return;
  schedulerStarted = true;

  const runCheck = async () => {
    if (isRunning) return;
    isRunning = true;
    try {
      const client = typeof getClient === 'function' ? getClient() : null;
      const status = typeof getStatus === 'function' ? getStatus() : '';
      const activeClient = client && status === 'CONNECTED' ? client : null;
      const res = await autoSettlePendingPreviousMonth({ force: false, client: activeClient, notifyJid });
      if (res.settled && res.settled.length > 0) {
        console.log(`[AutoPayroll] ✅ Auto-liquidados ${res.settled.length} asesores para ${res.prevMonthStr}.`);
      }
    } catch (err) {
      console.error('[AutoPayroll Error]:', err?.message || err);
    } finally {
      isRunning = false;
    }
  };

  setTimeout(runCheck, 30 * 1000);
  setInterval(runCheck, 6 * 60 * 60 * 1000);
  console.log('💼 [AUTO-PAYROLL] Vigilancia de auto-liquidación (3 días de gracia) inicializada.');
}

module.exports = {
  autoSettlePendingPreviousMonth,
  initAutoPayrollScheduler
};
