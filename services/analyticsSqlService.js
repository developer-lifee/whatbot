const { pool } = require('../database');

function parseDateIso(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 20000 && raw <= 90000) {
    const d = new Date((raw - 25569) * 86400 * 1000);
    return d.toISOString().slice(0, 10);
  }
  const str = String(raw).trim();
  if (!str) return null;
  if (/^\d{5}(\.\d+)?$/.test(str)) {
    const num = parseFloat(str);
    if (num >= 20000 && num <= 90000) {
      const d = new Date((num - 25569) * 86400 * 1000);
      return d.toISOString().slice(0, 10);
    }
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  const slashMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (slashMatch) {
    let d = parseInt(slashMatch[1], 10);
    let m = parseInt(slashMatch[2], 10);
    let y = parseInt(slashMatch[3], 10);
    if (y < 100) y += 2000;
    if (m > 12) {
      const tmp = d;
      d = m;
      m = tmp;
    }
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  return null;
}

function getBogotaTodayIso() {
  return new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
}

function diffDaysIso(targetIso, todayIso) {
  if (!targetIso) return null;
  const t1 = new Date(`${targetIso}T00:00:00Z`).getTime();
  const t2 = new Date(`${todayIso}T00:00:00Z`).getTime();
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return null;
  return Math.round((t1 - t2) / 86400000);
}

function resolveCatalogPrice(platform, priceMap) {
  const key = String(platform || '').trim().toUpperCase();
  if (!key) return 0;
  if (priceMap.has(key)) return priceMap.get(key);
  for (const [k, v] of priceMap.entries()) {
    if (key.includes(k) || k.includes(key)) return v;
  }
  return 0;
}

async function getExecutiveAnalytics({ months = 6 } = {}) {
  const startMs = Date.now();
  const safeMonths = Math.max(2, Math.min(24, Number(months) || 6));
  const todayIso = getBogotaTodayIso();
  const currentMonth = todayIso.slice(0, 7);

  // 1. Inventario + Catálogo
  const [slotRows] = await pool.query(`
    SELECT slot_row_num, streaming, nombre, apellido, whatsapp, numero, correo,
           vencimiento, deben, ingreso_mensual, egreso_mensual
    FROM inventory_slots
    ORDER BY slot_row_num ASC
  `);
  const [priceRows] = await pool.query('SELECT platform, normal_price FROM streaming_prices');
  const priceMap = new Map();
  for (const p of priceRows) {
    const k = String(p.platform || '').trim().toUpperCase();
    const val = Number(p.normal_price || 0);
    if (k && val > 0) priceMap.set(k, val);
  }

  let mrrProjected = 0;
  let monthlyCost = 0;
  let totalSlots = 0;
  let occupiedSlots = 0;
  let overdueCount = 0;
  let overdueAmount = 0;
  let next7Count = 0;
  let next7Amount = 0;
  let next15Count = 0;
  let next15Amount = 0;
  let next30Count = 0;
  let next30Amount = 0;

  const uniqueActiveCustomersSet = new Set();
  const platformStatsMap = new Map();
  const overdueClients = [];
  const upcomingClients = [];
  const occupiedByMasterEmail = new Map();

  for (const row of slotRows) {
    const platform = String(row.streaming || '').trim() || 'OTROS';
    const platKey = platform.toUpperCase();
    if (platKey === 'STREAMING') continue;

    totalSlots++;
    const nombre = String(row.nombre || '').trim();
    const apellido = String(row.apellido || '').trim();
    const whatsapp = String(row.whatsapp || '').trim();
    const rawPhone = String(row.numero || '').replace(/\D/g, '');
    const isOccupied = Boolean((nombre || whatsapp || rawPhone) && nombre.toLowerCase() !== 'libre');

    if (!platformStatsMap.has(platKey)) {
      platformStatsMap.set(platKey, {
        platform: platKey,
        totalCupos: 0,
        ocupados: 0,
        libres: 0,
        ingresoMensual: 0,
        egresoMensual: 0
      });
    }
    const pStat = platformStatsMap.get(platKey);
    pStat.totalCupos++;

    const egresoSlot = Number(row.egreso_mensual || 0);
    if (Number.isFinite(egresoSlot) && egresoSlot > 0) {
      pStat.egresoMensual += egresoSlot;
      monthlyCost += egresoSlot;
    }

    if (!isOccupied) {
      pStat.libres++;
      continue;
    }

    occupiedSlots++;
    pStat.ocupados++;

    const emailKey = String(row.correo || '').trim().toLowerCase();
    if (emailKey) {
      occupiedByMasterEmail.set(emailKey, (occupiedByMasterEmail.get(emailKey) || 0) + 1);
    }

    const tail10 = rawPhone.length >= 10 ? rawPhone.slice(-10) : rawPhone;
    if (tail10) uniqueActiveCustomersSet.add(tail10);

    const slotIncomeRaw = Number(row.ingreso_mensual || 0);
    const slotIncome = Number.isFinite(slotIncomeRaw) && slotIncomeRaw > 0
      ? slotIncomeRaw
      : resolveCatalogPrice(platKey, priceMap);

    pStat.ingresoMensual += slotIncome;
    mrrProjected += slotIncome;

    const clientDueIso = parseDateIso(row.deben) || parseDateIso(row.vencimiento);
    const diffDays = diffDaysIso(clientDueIso, todayIso);
    if (diffDays !== null) {
      const displayName = [nombre, apellido].filter(Boolean).join(' ').trim() || whatsapp || rawPhone || 'Cliente';
      const normalizedWa = rawPhone.length === 10 && rawPhone.startsWith('3') ? `57${rawPhone}` : rawPhone;

      if (diffDays < 0) {
        overdueCount++;
        overdueAmount += slotIncome;
        overdueClients.push({
          rowNumber: Number(row.slot_row_num),
          nombre: displayName,
          phone: normalizedWa,
          platform: platKey,
          dueDate: clientDueIso,
          daysOverdue: Math.abs(diffDays),
          monthlyValue: Math.round(slotIncome)
        });
      } else {
        if (diffDays <= 7) {
          next7Count++;
          next7Amount += slotIncome;
          upcomingClients.push({
            rowNumber: Number(row.slot_row_num),
            nombre: displayName,
            phone: normalizedWa,
            platform: platKey,
            dueDate: clientDueIso,
            daysLeft: diffDays,
            monthlyValue: Math.round(slotIncome)
          });
        }
        if (diffDays <= 15) {
          next15Count++;
          next15Amount += slotIncome;
        }
        if (diffDays <= 30) {
          next30Count++;
          next30Amount += slotIncome;
        }
      }
    }
  }

  const platformProfitability = Array.from(platformStatsMap.values()).map(p => {
    const ingreso = Math.round(p.ingresoMensual);
    const egreso = Math.round(p.egresoMensual);
    const ganancia = ingreso - egreso;
    const margenPct = ingreso > 0 ? Math.round((ganancia / ingreso) * 1000) / 10 : 0;
    const ocupacionPct = p.totalCupos > 0 ? Math.round((p.ocupados / p.totalCupos) * 1000) / 10 : 0;
    const stockAlert = p.libres === 0 ? 'agotada' : p.libres <= 3 ? 'critica' : 'ok';
    return {
      platform: p.platform,
      totalCupos: p.totalCupos,
      ocupados: p.ocupados,
      libres: p.libres,
      ocupacionPct,
      ingresoMensual: ingreso,
      egresoMensual: egreso,
      gananciaMensual: ganancia,
      margenPct,
      stockAlert
    };
  }).sort((a, b) => b.gananciaMensual - a.gananciaMensual);

  overdueClients.sort((a, b) => a.daysOverdue - b.daysOverdue);
  upcomingClients.sort((a, b) => a.daysLeft - b.daysLeft);

  // 2. Rentabilidad neta real mensual (cash_flow_entries + monthly_payroll)
  const monthKeys = [];
  const [curY, curM] = currentMonth.split('-').map(Number);
  for (let i = safeMonths - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(curY, curM - 1 - i, 1));
    monthKeys.push(d.toISOString().slice(0, 7));
  }
  const minMonth = monthKeys[0];

  const [cfRows] = await pool.query(
    `SELECT DATE_FORMAT(entry_date, '%Y-%m') AS ym, type, SUM(amount) AS total
     FROM cash_flow_entries
     WHERE DATE_FORMAT(entry_date, '%Y-%m') >= ?
     GROUP BY DATE_FORMAT(entry_date, '%Y-%m'), type`,
    [minMonth]
  ).catch(() => [[]]);

  const [payrollRows] = await pool.query(
    `SELECT payroll_month AS ym, SUM(total_payment) AS total
     FROM monthly_payroll
     WHERE payroll_month >= ?
     GROUP BY payroll_month`,
    [minMonth]
  ).catch(() => [[]]);

  const pnlMap = new Map();
  monthKeys.forEach(m => {
    pnlMap.set(m, { month: m, ingresos: 0, egresos: 0, nomina: 0, utilidadNeta: 0, margenPct: 0 });
  });
  for (const r of cfRows) {
    if (!r.ym || !pnlMap.has(r.ym)) continue;
    const item = pnlMap.get(r.ym);
    if (r.type === 'income') item.ingresos += Math.round(Number(r.total || 0));
    else if (r.type === 'expense') item.egresos += Math.round(Number(r.total || 0));
  }
  for (const r of payrollRows) {
    if (!r.ym || !pnlMap.has(r.ym)) continue;
    pnlMap.get(r.ym).nomina += Math.round(Number(r.total || 0));
  }
  const monthlyPnL = Array.from(pnlMap.values()).map(m => {
    const utilidad = m.ingresos - m.egresos - m.nomina;
    const margen = m.ingresos > 0 ? Math.round((utilidad / m.ingresos) * 1000) / 10 : 0;
    return { ...m, utilidadNeta: utilidad, margenPct: margen };
  });

  // 3. Desempeño del equipo (últimos 30 días)
  const [ticketAgentRows] = await pool.query(`
    SELECT agent,
           COUNT(*) AS ticketsResueltos,
           COUNT(DISTINCT phone) AS clientesUnicos,
           ROUND(AVG(CASE WHEN durationSeconds > 0 AND durationSeconds < 86400 THEN durationSeconds ELSE NULL END)) AS avgDurationSec
    FROM resolved_tickets_log
    WHERE resolvedAt >= DATE_SUB(NOW(), INTERVAL 30 DAY)
    GROUP BY agent
    ORDER BY clientesUnicos DESC
  `).catch(() => [[]]);

  const [auditAgentRows] = await pool.query(`
    SELECT agent_name, COUNT(*) AS dbEdits
    FROM system_activity_logs
    WHERE created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)
    GROUP BY agent_name
  `).catch(() => [[]]);

  const [agentPayrollRows] = await pool.query(
    `SELECT a.fullname, SUM(mp.total_hours) AS hours, SUM(mp.total_payment) AS payment
     FROM monthly_payroll mp
     JOIN agents a ON a.id = mp.agent_id
     WHERE mp.payroll_month = ?
     GROUP BY a.id, a.fullname`,
    [currentMonth]
  ).catch(() => [[]]);

  const teamMap = new Map();
  const findTeamEntry = (rawName) => {
    const clean = String(rawName || 'Sin Asignar').trim() || 'Sin Asignar';
    const norm = clean.toLowerCase();
    for (const [k, v] of teamMap.entries()) {
      if (k === norm || k.includes(norm) || norm.includes(k)) return v;
    }
    const fresh = {
      agent: clean,
      ticketsResueltos: 0,
      clientesUnicos: 0,
      avgDurationSec: 0,
      dbEdits: 0,
      hoursThisMonth: 0,
      payrollThisMonth: 0,
      costPerTicket: 0
    };
    teamMap.set(norm, fresh);
    return fresh;
  };

  for (const r of ticketAgentRows) {
    const entry = findTeamEntry(r.agent);
    entry.ticketsResueltos += Number(r.ticketsResueltos || 0);
    entry.clientesUnicos += Number(r.clientesUnicos || 0);
    entry.avgDurationSec = Number(r.avgDurationSec || 0);
  }
  for (const r of auditAgentRows) {
    const entry = findTeamEntry(r.agent_name);
    entry.dbEdits += Number(r.dbEdits || 0);
  }
  for (const r of agentPayrollRows) {
    const entry = findTeamEntry(r.fullname);
    entry.hoursThisMonth += Math.round(Number(r.hours || 0) * 10) / 10;
    entry.payrollThisMonth += Math.round(Number(r.payment || 0));
  }

  const teamPerformance = Array.from(teamMap.values()).map(t => ({
    ...t,
    costPerTicket: t.clientesUnicos > 0 && t.payrollThisMonth > 0
      ? Math.round(t.payrollThisMonth / t.clientesUnicos)
      : 0
  })).sort((a, b) => (b.clientesUnicos + b.dbEdits) - (a.clientesUnicos + a.dbEdits));

  // 4. Cuentas matrices próximas a vencer (en los próximos 10 días o vencidas últimos 15)
  const [masterRows] = await pool.query(`
    SELECT r1.platform, r1.account_email, r1.provider, r1.expiration_date, r1.amount_paid
    FROM account_renewals r1
    INNER JOIN (
      SELECT account_email, MAX(id) AS max_id
      FROM account_renewals
      WHERE account_email IS NOT NULL AND account_email != '' AND account_email != 'historico@excel.local'
      GROUP BY account_email
    ) r2 ON r1.id = r2.max_id
    WHERE r1.expiration_date BETWEEN DATE_SUB(CURDATE(), INTERVAL 15 DAY) AND DATE_ADD(CURDATE(), INTERVAL 10 DAY)
    ORDER BY r1.expiration_date ASC
    LIMIT 20
  `).catch(() => [[]]);

  const expiringMasterAccounts = masterRows.map(m => {
    const expIso = m.expiration_date ? new Date(m.expiration_date).toISOString().slice(0, 10) : '';
    const emailLower = String(m.account_email || '').trim().toLowerCase();
    return {
      platform: String(m.platform || '').toUpperCase(),
      accountEmail: m.account_email,
      provider: m.provider || 'Directo',
      expirationDate: expIso,
      daysLeft: diffDaysIso(expIso, todayIso),
      amountPaid: Math.round(Number(m.amount_paid || 0)),
      activeClientsCount: occupiedByMasterEmail.get(emailLower) || 0
    };
  });

  const mrrRounded = Math.round(mrrProjected);
  const costRounded = Math.round(monthlyCost);
  const projectedNet = mrrRounded - costRounded;
  const projectedNetMargin = mrrRounded > 0 ? Math.round((projectedNet / mrrRounded) * 1000) / 10 : 0;
  const occupancyRate = totalSlots > 0 ? Math.round((occupiedSlots / totalSlots) * 1000) / 10 : 0;

  return {
    success: true,
    generatedAt: new Date().toISOString(),
    queryMs: Date.now() - startMs,
    summary: {
      mrrProjected: mrrRounded,
      monthlyCost: costRounded,
      projectedNet,
      projectedNetMargin,
      totalSlots,
      occupiedSlots,
      freeSlots: totalSlots - occupiedSlots,
      occupancyRate,
      uniqueActiveCustomers: uniqueActiveCustomersSet.size,
      overdueCount,
      overdueAmount: Math.round(overdueAmount),
      next7Count,
      next7Amount: Math.round(next7Amount),
      next15Count,
      next15Amount: Math.round(next15Amount),
      next30Count,
      next30Amount: Math.round(next30Amount)
    },
    monthlyPnL,
    platformProfitability,
    overdueClients: overdueClients.slice(0, 60),
    upcomingClients: upcomingClients.slice(0, 60),
    teamPerformance,
    expiringMasterAccounts
  };
}

module.exports = {
  getExecutiveAnalytics
};
