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
  const safeMonths = Math.max(2, Math.min(60, Number(months) || 6));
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

  const [[cfRows], [snapRows], [payrollRows]] = await Promise.all([
    pool.query(
      `SELECT DATE_FORMAT(entry_date, '%Y-%m') AS ym, type, SUM(amount) AS total
       FROM cash_flow_entries
       WHERE DATE_FORMAT(entry_date, '%Y-%m') >= ?
       GROUP BY DATE_FORMAT(entry_date, '%Y-%m'), type`,
      [minMonth]
    ).catch(() => [[]]),
    pool.query(
      `SELECT period_month AS ym, estimated_income, estimated_expense
       FROM monthly_accounting_snapshots
       WHERE period_month >= ?`,
      [minMonth]
    ).catch(() => [[]]),
    pool.query(
      `SELECT payroll_month AS ym, SUM(total_payment) AS total
       FROM monthly_payroll
       WHERE payroll_month >= ?
       GROUP BY payroll_month`,
      [minMonth]
    ).catch(() => [[]])
  ]);

  const snapByYm = new Map();
  for (const s of (snapRows || [])) {
    if (!s.ym) continue;
    snapByYm.set(s.ym, {
      ingresos: Math.round(Number(s.estimated_income || 0)),
      egresos: Math.round(Number(s.estimated_expense || 0))
    });
  }

  const pnlMap = new Map();
  monthKeys.forEach(m => {
    pnlMap.set(m, { month: m, ingresos: 0, egresos: 0, nomina: 0, utilidadNeta: 0, margenPct: 0 });
  });
  for (const r of (cfRows || [])) {
    if (!r.ym || !pnlMap.has(r.ym)) continue;
    const item = pnlMap.get(r.ym);
    if (r.type === 'income') item.ingresos += Math.round(Number(r.total || 0));
    else if (r.type === 'expense') item.egresos += Math.round(Number(r.total || 0));
  }
  for (const r of (payrollRows || [])) {
    if (!r.ym || !pnlMap.has(r.ym)) continue;
    pnlMap.get(r.ym).nomina += Math.round(Number(r.total || 0));
  }
  const monthlyPnL = Array.from(pnlMap.values()).map(m => {
    const snap = snapByYm.get(m.month);
    const useSnap = m.month < currentMonth && snap && snap.ingresos > 0 && m.ingresos < snap.ingresos * 0.6;
    const ingresos = useSnap ? snap.ingresos : m.ingresos;
    const egresos = useSnap ? snap.egresos : m.egresos;
    const utilidad = ingresos - egresos - m.nomina;
    const margen = ingresos > 0 ? Math.round((utilidad / ingresos) * 1000) / 10 : 0;
    return { ...m, ingresos, egresos, utilidadNeta: utilidad, margenPct: margen };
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

function normalizePlatformForLtv(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s || s === 'STREAMING') return '';
  if (s.includes('NETFLIX')) return 'NETFLIX';
  if (s.includes('YOUTUBE')) return 'YOUTUBE';
  if (s.includes('SPOTIFY')) return 'SPOTIFY';
  if (s.includes('DISNEY')) return 'DISNEY+';
  if (s.includes('STAR')) return 'STAR+';
  if (s.includes('HBO') || s === 'MAX' || s.startsWith('MAX ')) return 'MAX';
  if (s.includes('PRIME') || s.includes('AMAZON')) return 'PRIME VIDEO';
  if (s.includes('CRUNCHY')) return 'CRUNCHYROLL';
  if (s.includes('CHATGPT') || s.includes('GPT')) return 'CHATGPT';
  if (s.includes('CLAUDE')) return 'CLAUDE';
  if (s.includes('PARAMOUNT')) return 'PARAMOUNT+';
  if (s.includes('VIX')) return 'VIX';
  if (s.includes('APPLE')) return 'APPLE TV';
  if (s.includes('CANVA')) return 'CANVA';
  return s;
}

function normalizePhoneTail10(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

async function getDeepDataMinesAnalytics({ days = 90 } = {}) {
  const startMs = Date.now();
  const safeDays = Math.max(7, Math.min(365, Number(days) || 90));

  // Cargar precios de catálogo para fallback de LTV histórico
  const [priceRows] = await pool.query('SELECT platform, normal_price FROM streaming_prices').catch(() => [[]]);
  const priceMap = new Map();
  for (const p of priceRows) {
    const k = String(p.platform || '').trim().toUpperCase();
    const val = Number(p.normal_price || 0);
    if (k && val > 0) priceMap.set(k, val);
  }

  // =========================================================================
  // MINA 1: MAPA DE CALOR DE MENSAJES Y SOPORTE (1:1 REALES + COBERTURA)
  // =========================================================================
  const [msgHeatmapRows] = await pool.query(
    `SELECT DAYOFWEEK(created_at) AS dow, HOUR(created_at) AS hr, COUNT(*) AS cnt
     FROM messages
     WHERE is_from_me = 0
       AND chat_id NOT LIKE '%@g.us'
       AND chat_id != 'status@broadcast'
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY dow, hr`,
    [safeDays]
  ).catch(() => [[]]);

  const [excludedGrpRows] = await pool.query(
    `SELECT COUNT(*) AS cnt
     FROM messages
     WHERE is_from_me = 0
       AND (chat_id LIKE '%@g.us' OR chat_id = 'status@broadcast')
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [safeDays]
  ).catch(() => [[{ cnt: 0 }]]);
  const excludedGroupMessages = Number(excludedGrpRows?.[0]?.cnt || 0);

  const [ticketHeatmapRows] = await pool.query(
    `SELECT DAYOFWEEK(COALESCE(claimedAt, resolvedAt)) AS dow,
            HOUR(COALESCE(claimedAt, resolvedAt)) AS hr,
            COUNT(*) AS cnt,
            AVG(CASE WHEN durationSeconds BETWEEN 10 AND 14400 THEN durationSeconds END) AS avgDurSec
     FROM resolved_tickets_log
     WHERE COALESCE(claimedAt, resolvedAt) >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY dow, hr`,
    [safeDays]
  ).catch(() => [[]]);

  // Última semana vigente en agent_schedules para superponer cobertura real
  const [latestWeekRows] = await pool.query(
    `SELECT week_start FROM agent_schedules ORDER BY week_start DESC LIMIT 1`
  ).catch(() => [[]]);
  const coverageWeekStart = latestWeekRows?.[0]?.week_start || null;
  let scheduleRows = [];
  if (coverageWeekStart) {
    const [sRows] = await pool.query(
      `SELECT agent_id, day_of_week, start_time, end_time, break_type, break_start
       FROM agent_schedules
       WHERE week_start = ?`,
      [coverageWeekStart]
    ).catch(() => [[]]);
    scheduleRows = sRows || [];
  }

  const daysOrder = [
    { dow: 2, schedDow: 1, label: 'Lun' },
    { dow: 3, schedDow: 2, label: 'Mar' },
    { dow: 4, schedDow: 3, label: 'Mié' },
    { dow: 5, schedDow: 4, label: 'Jue' },
    { dow: 6, schedDow: 5, label: 'Vie' },
    { dow: 7, schedDow: 6, label: 'Sáb' },
    { dow: 1, schedDow: 0, label: 'Dom' }
  ];

  const parseHourFloat = (hhmm) => {
    if (!hhmm || typeof hhmm !== 'string') return null;
    const parts = hhmm.split(':');
    if (parts.length < 2) return null;
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    if (Number.isNaN(h) || Number.isNaN(m)) return null;
    return h + m / 60;
  };

  const coverageGrid = new Map();
  daysOrder.forEach(d => {
    coverageGrid.set(d.dow, new Array(24).fill(0));
  });
  const schedDowToMysqlDow = new Map(daysOrder.map(d => [d.schedDow, d.dow]));

  for (const s of scheduleRows) {
    const mysqlDow = schedDowToMysqlDow.get(Number(s.day_of_week));
    if (!mysqlDow || !coverageGrid.has(mysqlDow)) continue;
    const startH = parseHourFloat(s.start_time);
    const endH = parseHourFloat(s.end_time);
    if (startH === null || endH === null) continue;
    const bStart = parseHourFloat(s.break_start);
    const bLen = s.break_type === 'lunch_120' ? 2 : (s.break_type === 'lunch_60' ? 1 : (s.break_type === 'break_30' ? 0.5 : 0));
    const arr = coverageGrid.get(mysqlDow);
    for (let hr = 0; hr < 24; hr++) {
      const slotMid = hr + 0.5;
      if (slotMid < startH || slotMid > endH) continue;
      if (bStart !== null && bLen > 0 && slotMid >= bStart && slotMid < bStart + bLen) continue;
      arr[hr] += 1;
    }
  }

  const msgGrid = new Map();
  const tktGrid = new Map();
  const durGrid = new Map();
  daysOrder.forEach(d => {
    msgGrid.set(d.dow, new Array(24).fill(0));
    tktGrid.set(d.dow, new Array(24).fill(0));
    durGrid.set(d.dow, new Array(24).fill(null));
  });

  const msgByHour = new Array(24).fill(0);
  const tktByHour = new Array(24).fill(0);
  const covByHour = new Array(24).fill(0);
  let totalIncomingMessages = 0;
  let totalResolvedTickets = 0;
  let totalCoveredMessages = 0;
  let totalUncoveredMessages = 0;
  let maxCellValue = 0;

  for (const r of msgHeatmapRows) {
    const dow = Number(r.dow);
    const hr = Number(r.hr);
    const cnt = Number(r.cnt || 0);
    if (msgGrid.has(dow) && hr >= 0 && hr < 24) {
      msgGrid.get(dow)[hr] += cnt;
      msgByHour[hr] += cnt;
      totalIncomingMessages += cnt;
      if (coverageGrid.get(dow)[hr] > 0) totalCoveredMessages += cnt;
      else totalUncoveredMessages += cnt;
      if (msgGrid.get(dow)[hr] > maxCellValue) maxCellValue = msgGrid.get(dow)[hr];
    }
  }

  for (const r of ticketHeatmapRows) {
    const dow = Number(r.dow);
    const hr = Number(r.hr);
    const cnt = Number(r.cnt || 0);
    if (tktGrid.has(dow) && hr >= 0 && hr < 24) {
      tktGrid.get(dow)[hr] += cnt;
      tktByHour[hr] += cnt;
      totalResolvedTickets += cnt;
      if (r.avgDurSec != null && !Number.isNaN(Number(r.avgDurSec))) {
        durGrid.get(dow)[hr] = Math.round((Number(r.avgDurSec) / 60) * 10) / 10;
      }
    }
  }

  let peakDay = 'Lun';
  let peakDayCount = -1;
  const uncoveredCandidates = [];
  const heatmapMatrix = daysOrder.map(d => {
    const hours = msgGrid.get(d.dow);
    const coverage = coverageGrid.get(d.dow);
    const avgDurationMin = durGrid.get(d.dow);
    const tickets = tktGrid.get(d.dow);
    for (let hr = 0; hr < 24; hr++) {
      if (coverage[hr] > 0) covByHour[hr] += coverage[hr];
      if (coverage[hr] === 0 && hours[hr] > 0) {
        uncoveredCandidates.push({
          day: d.label,
          hour: `${String(hr).padStart(2, '0')}:00`,
          messages: hours[hr],
          tickets: tickets[hr]
        });
      }
    }
    const total = hours.reduce((acc, v) => acc + v, 0);
    if (total > peakDayCount) {
      peakDayCount = total;
      peakDay = d.label;
    }
    return { day: d.label, hours, coverage, tickets, avgDurationMin, total };
  });

  const uncoveredPeakSlots = uncoveredCandidates
    .sort((a, b) => b.messages - a.messages)
    .slice(0, 6);

  const coveragePct = totalIncomingMessages > 0
    ? Math.round((totalCoveredMessages / totalIncomingMessages) * 1000) / 10
    : 0;

  let peakHourIdx = 0;
  let peakHourCount = -1;
  const hourlyComparison = Array.from({ length: 24 }, (_, hr) => {
    const messages = msgByHour[hr];
    const tickets = tktByHour[hr];
    const coveredDays = covByHour[hr];
    if (messages > peakHourCount) {
      peakHourCount = messages;
      peakHourIdx = hr;
    }
    return {
      hour: `${String(hr).padStart(2, '0')}h`,
      messages,
      tickets,
      coveredDays
    };
  });

  const peakHour = `${String(peakHourIdx).padStart(2, '0')}:00`;

  // =========================================================================
  // MINA 2: TASA DE AUTOMATIZACIÓN REAL DEL BOT Y AHORRO DE HORAS
  // =========================================================================
  const [twoFaRows] = await pool.query(
    `SELECT status, platform, COUNT(*) AS cnt
     FROM client_2fa_logs
     WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY status, platform`,
    [safeDays]
  ).catch(() => [[]]);

  let auto2fa = 0;
  let manualOrFailed2fa = 0;
  let portalAccess2fa = 0;
  const twoFaByPlatformMap = new Map();

  for (const r of twoFaRows) {
    const st = String(r.status || '').trim().toLowerCase();
    const plat = String(r.platform || 'OTRA').trim().toUpperCase() || 'OTRA';
    const cnt = Number(r.cnt || 0);

    if (st === 'portal_access' || st === 'limit_reached') {
      portalAccess2fa += cnt;
      continue;
    }

    const isAuto = st === 'success' || st === 'otp_verified' || st === 'link_opened';
    const isManualOrFail = st === 'manual_required' || st === 'unautomated' || st === 'not_found' || st === 'error';
    if (!isAuto && !isManualOrFail) continue;

    if (isAuto) auto2fa += cnt;
    else manualOrFailed2fa += cnt;

    if (!twoFaByPlatformMap.has(plat)) {
      twoFaByPlatformMap.set(plat, { platform: plat, auto: 0, manualOrFailed: 0, total: 0 });
    }
    const entry = twoFaByPlatformMap.get(plat);
    if (isAuto) entry.auto += cnt;
    else entry.manualOrFailed += cnt;
    entry.total += cnt;
  }

  const total2faAttempts = auto2fa + manualOrFailed2fa;
  const auto2faRatePct = total2faAttempts > 0 ? Math.round((auto2fa / total2faAttempts) * 1000) / 10 : 0;
  const twoFaByPlatform = Array.from(twoFaByPlatformMap.values())
    .map(p => ({
      ...p,
      autoRatePct: p.total > 0 ? Math.round((p.auto / p.total) * 1000) / 10 : 0
    }))
    .sort((a, b) => b.total - a.total)
    .slice(0, 10);

  const [paymentLogRows] = await pool.query(
    `SELECT COALESCE(NULLIF(TRIM(validation_source), ''), 'manual') AS src,
            COUNT(*) AS cnt,
            COALESCE(SUM(amount), 0) AS total_amount
     FROM validated_payments_log
     WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY src`,
    [safeDays]
  ).catch(() => [[]]);

  let autoPayments = 0;
  let manualPayments = 0;
  let autoAmountCOP = 0;
  let manualAmountCOP = 0;
  const paymentsBySource = [];

  for (const r of paymentLogRows) {
    const src = String(r.src || 'manual').trim().toLowerCase();
    const cnt = Number(r.cnt || 0);
    const amt = Math.round(Number(r.total_amount || 0));
    const isAuto = src === 'auto_ocr' || src === 'gmail_match' || src === 'bold';
    if (isAuto) {
      autoPayments += cnt;
      autoAmountCOP += amt;
    } else {
      manualPayments += cnt;
      manualAmountCOP += amt;
    }
    paymentsBySource.push({
      source: src,
      isAuto,
      count: cnt,
      amountCOP: amt
    });
  }
  paymentsBySource.sort((a, b) => b.count - a.count);

  const totalPayments = autoPayments + manualPayments;
  const autoPaymentRatePct = totalPayments > 0 ? Math.round((autoPayments / totalPayments) * 1000) / 10 : 0;

  const [soundboxRows] = await pool.query(
    `SELECT COUNT(*) AS totalEvents,
            COUNT(DISTINCT imei) AS activeDevices,
            ROUND(AVG(battery_pct), 1) AS avgBattery,
            ROUND(AVG(signal_csq), 1) AS avgSignal
     FROM soundbox_telemetry_logs`
  ).catch(() => [[]]);
  const sb = soundboxRows[0] || {};

  const minutesSaved = auto2fa * 3.5 + autoPayments * 5;
  const hoursSavedPeriod = Math.round((minutesSaved / 60) * 10) / 10;
  const hoursSavedPerMonth = Math.round(((minutesSaved / 60) * (30 / safeDays)) * 10) / 10;
  const estimatedCopSavedPerMonth = Math.round(hoursSavedPerMonth * 7000);

  // =========================================================================
  // MINA 3: ABANDONO REAL EN LA TIENDA WEB
  // =========================================================================
  const [[visitCntRow]] = await pool.query(
    `SELECT COUNT(*) AS cnt
     FROM page_visits
     WHERE device_type IN ('mobile', 'tablet', 'desktop')
       AND page_path LIKE '/%'
       AND page_path NOT LIKE '%<%'
       AND visited_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [safeDays]
  ).catch(() => [[{ cnt: 0 }]]);

  const [[clickCntRow]] = await pool.query(
    `SELECT COUNT(*) AS cnt
     FROM page_clicks
     WHERE page_path LIKE '/%'
       AND page_path NOT LIKE '%<%'
       AND clicked_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [safeDays]
  ).catch(() => [[{ cnt: 0 }]]);

  const [topClickedElements] = await pool.query(
    `SELECT element_selector AS element, COUNT(*) AS clicks
     FROM page_clicks
     WHERE element_selector IS NOT NULL AND element_selector != ''
       AND element_selector NOT LIKE '%response.write%'
       AND element_selector NOT LIKE '%<%'
       AND element_selector NOT LIKE '%''%'
       AND element_selector NOT LIKE '%"%'
       AND clicked_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY element_selector
     ORDER BY clicks DESC
     LIMIT 10`,
    [safeDays]
  ).catch(() => [[]]);

  const [pendingPlatRows] = await pool.query(
    `SELECT UPPER(TRIM(platformName)) AS platform, COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS amt
     FROM web_sales_pending
     WHERE createdAt >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY UPPER(TRIM(platformName))`,
    [safeDays]
  ).catch(() => [[]]);

  const [approvedPlatRows] = await pool.query(
    `SELECT UPPER(TRIM(platformName)) AS platform, COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS amt
     FROM web_sales_approved
     WHERE COALESCE(approvedAt, createdAt) >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY UPPER(TRIM(platformName))`,
    [safeDays]
  ).catch(() => [[]]);

  const [pendingHourRows] = await pool.query(
    `SELECT HOUR(createdAt) AS hr, COUNT(*) AS cnt
     FROM web_sales_pending
     WHERE createdAt >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY HOUR(createdAt)`,
    [safeDays]
  ).catch(() => [[]]);

  const [approvedHourRows] = await pool.query(
    `SELECT HOUR(COALESCE(approvedAt, createdAt)) AS hr, COUNT(*) AS cnt
     FROM web_sales_approved
     WHERE COALESCE(approvedAt, createdAt) >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY HOUR(COALESCE(approvedAt, createdAt))`,
    [safeDays]
  ).catch(() => [[]]);

  const webPlatMap = new Map();
  let totalPending = 0;
  let totalApproved = 0;
  let abandonedAmountCOP = 0;
  let approvedAmountCOP = 0;

  for (const r of pendingPlatRows) {
    const plat = String(r.platform || 'OTROS').trim() || 'OTROS';
    const cnt = Number(r.cnt || 0);
    const amt = Math.round(Number(r.amt || 0));
    totalPending += cnt;
    abandonedAmountCOP += amt;
    if (!webPlatMap.has(plat)) {
      webPlatMap.set(plat, { platform: plat, pending: 0, approved: 0, abandonedAmount: 0, approvedAmount: 0 });
    }
    const item = webPlatMap.get(plat);
    item.pending += cnt;
    item.abandonedAmount += amt;
  }

  for (const r of approvedPlatRows) {
    const plat = String(r.platform || 'OTROS').trim() || 'OTROS';
    const cnt = Number(r.cnt || 0);
    const amt = Math.round(Number(r.amt || 0));
    totalApproved += cnt;
    approvedAmountCOP += amt;
    if (!webPlatMap.has(plat)) {
      webPlatMap.set(plat, { platform: plat, pending: 0, approved: 0, abandonedAmount: 0, approvedAmount: 0 });
    }
    const item = webPlatMap.get(plat);
    item.approved += cnt;
    item.approvedAmount += amt;
  }

  const webByPlatform = Array.from(webPlatMap.values())
    .map(p => {
      const totalIntents = p.pending + p.approved;
      const conversionPct = totalIntents > 0 ? Math.round((p.approved / totalIntents) * 1000) / 10 : 0;
      const abandonmentPct = totalIntents > 0 ? Math.round((p.pending / totalIntents) * 1000) / 10 : 0;
      return { ...p, totalIntents, conversionPct, abandonmentPct };
    })
    .sort((a, b) => b.totalIntents - a.totalIntents)
    .slice(0, 15);

  const webHourPending = new Array(24).fill(0);
  const webHourApproved = new Array(24).fill(0);
  for (const r of pendingHourRows) {
    const hr = Number(r.hr);
    if (hr >= 0 && hr < 24) webHourPending[hr] += Number(r.cnt || 0);
  }
  for (const r of approvedHourRows) {
    const hr = Number(r.hr);
    if (hr >= 0 && hr < 24) webHourApproved[hr] += Number(r.cnt || 0);
  }

  let bestConvHour = '19:00';
  let bestConvApproved = -1;
  const webByHour = Array.from({ length: 24 }, (_, hr) => {
    const pending = webHourPending[hr];
    const approved = webHourApproved[hr];
    const total = pending + approved;
    if (approved > bestConvApproved) {
      bestConvApproved = approved;
      bestConvHour = `${String(hr).padStart(2, '0')}:00`;
    }
    return {
      hour: `${String(hr).padStart(2, '0')}h`,
      pending,
      approved,
      conversionPct: total > 0 ? Math.round((approved / total) * 1000) / 10 : 0
    };
  });

  const totalWebIntents = totalPending + totalApproved;
  const webConversionRatePct = totalWebIntents > 0 ? Math.round((totalApproved / totalWebIntents) * 1000) / 10 : 0;
  const webAbandonmentRatePct = totalWebIntents > 0 ? Math.round((totalPending / totalWebIntents) * 1000) / 10 : 0;

  // =========================================================================
  // MINA 4: LTV Y RETENCIÓN REAL POR CLIENTE Y PLATAFORMA
  // =========================================================================
  const [activeSlotPhoneRows] = await pool.query(
    `SELECT streaming, nombre, whatsapp, numero
     FROM inventory_slots
     WHERE COALESCE(TRIM(nombre), '') != '' AND LOWER(TRIM(nombre)) != 'libre'`
  ).catch(() => [[]]);

  const [activeSubRows] = await pool.query(
    `SELECT customer_phone, streaming_platform
     FROM subscriptions
     WHERE status = 'active'`
  ).catch(() => [[]]);

  const activePhoneSet = new Set();
  const activePlatPhoneSet = new Set();

  for (const s of activeSlotPhoneRows) {
    const t10 = normalizePhoneTail10(s.numero || s.whatsapp);
    const plat = normalizePlatformForLtv(s.streaming);
    if (t10) {
      activePhoneSet.add(t10);
      if (plat) activePlatPhoneSet.add(`${t10}|${plat}`);
    }
  }
  for (const s of activeSubRows) {
    const t10 = normalizePhoneTail10(s.customer_phone);
    const plat = normalizePlatformForLtv(s.streaming_platform);
    if (t10) {
      activePhoneSet.add(t10);
      if (plat) activePlatPhoneSet.add(`${t10}|${plat}`);
    }
  }

  const [customerNameRows] = await pool.query(
    `SELECT phone, fullname FROM customers WHERE phone IS NOT NULL AND fullname IS NOT NULL AND fullname != ''`
  ).catch(() => [[]]);
  const customerNameMap = new Map();
  for (const c of customerNameRows) {
    const t10 = normalizePhoneTail10(c.phone);
    const name = String(c.fullname || '').trim();
    if (t10 && name && name.toLowerCase() !== 'cliente histórico') {
      customerNameMap.set(t10, name);
    }
  }

  const [histRows] = await pool.query(
    `SELECT customer_phone, streaming_platform, profile_name, fecha_corte, amount_paid
     FROM excel_historical_records
     WHERE customer_phone IS NOT NULL AND customer_phone != ''`
  ).catch(() => [[]]);

  const clientPlatformMap = new Map(); // `${t10}|${plat}` -> { phone, platform, months: Set, revenue }
  const clientAggMap = new Map();      // t10 -> { phone, name, months: Set, platforms: Set, revenue, firstMonth, lastMonth }

  for (const h of histRows) {
    const t10 = normalizePhoneTail10(h.customer_phone);
    const plat = normalizePlatformForLtv(h.streaming_platform);
    if (!t10 || !plat) continue;

    const cutMonth = String(h.fecha_corte || '').trim().slice(0, 7) || 'SIN_MES';
    const rawAmt = Number(h.amount_paid || 0);
    const amount = Number.isFinite(rawAmt) && rawAmt > 0
      ? rawAmt
      : resolveCatalogPrice(plat, priceMap);

    const cpKey = `${t10}|${plat}`;
    if (!clientPlatformMap.has(cpKey)) {
      clientPlatformMap.set(cpKey, { phone: t10, platform: plat, months: new Set(), revenue: 0 });
    }
    const cp = clientPlatformMap.get(cpKey);
    cp.months.add(cutMonth);
    cp.revenue += amount;

    if (!clientAggMap.has(t10)) {
      clientAggMap.set(t10, {
        phone: t10,
        name: customerNameMap.get(t10) || String(h.profile_name || '').trim() || `Cliente ${t10}`,
        months: new Set(),
        platforms: new Set(),
        revenue: 0,
        firstMonth: cutMonth !== 'SIN_MES' ? cutMonth : null,
        lastMonth: cutMonth !== 'SIN_MES' ? cutMonth : null
      });
    }
    const ca = clientAggMap.get(t10);
    if ((!ca.name || ca.name.startsWith('Cliente ')) && h.profile_name) {
      ca.name = String(h.profile_name).trim();
    }
    ca.months.add(cutMonth);
    ca.platforms.add(plat);
    ca.revenue += amount;
    if (cutMonth !== 'SIN_MES') {
      if (!ca.firstMonth || cutMonth < ca.firstMonth) ca.firstMonth = cutMonth;
      if (!ca.lastMonth || cutMonth > ca.lastMonth) ca.lastMonth = cutMonth;
    }
  }

  const platRetMap = new Map();
  for (const cp of clientPlatformMap.values()) {
    if (!platRetMap.has(cp.platform)) {
      platRetMap.set(cp.platform, {
        platform: cp.platform,
        uniqueClients: 0,
        sumMonths: 0,
        maxMonths: 0,
        totalRevenue: 0,
        activeClientsNow: 0
      });
    }
    const pr = platRetMap.get(cp.platform);
    const mCount = cp.months.size;
    pr.uniqueClients += 1;
    pr.sumMonths += mCount;
    if (mCount > pr.maxMonths) pr.maxMonths = mCount;
    pr.totalRevenue += cp.revenue;
    if (activePlatPhoneSet.has(`${cp.phone}|${cp.platform}`)) {
      pr.activeClientsNow += 1;
    }
  }

  const platformRetention = Array.from(platRetMap.values())
    .map(p => {
      const avgMonthsDuration = p.uniqueClients > 0 ? Math.round((p.sumMonths / p.uniqueClients) * 10) / 10 : 0;
      const totalRev = Math.round(p.totalRevenue);
      const avgLtv = p.uniqueClients > 0 ? Math.round(totalRev / p.uniqueClients) : 0;
      const churned = Math.max(0, p.uniqueClients - p.activeClientsNow);
      const churnRatePct = p.uniqueClients > 0 ? Math.round((churned / p.uniqueClients) * 1000) / 10 : 0;
      return {
        platform: p.platform,
        uniqueClients: p.uniqueClients,
        avgMonthsDuration,
        maxMonths: p.maxMonths,
        totalRevenue: totalRev,
        avgLtv,
        activeClientsNow: p.activeClientsNow,
        churnRatePct
      };
    })
    .sort((a, b) => b.totalRevenue - a.totalRevenue)
    .slice(0, 15);

  let totalClientRevenue = 0;
  let totalClientMonths = 0;
  let activeHistoricalCount = 0;
  const topVipClients = Array.from(clientAggMap.values())
    .map(c => {
      const totalLtv = Math.round(c.revenue);
      const totalMonthsPaid = c.months.size;
      const isActiveNow = activePhoneSet.has(c.phone);
      totalClientRevenue += totalLtv;
      totalClientMonths += totalMonthsPaid;
      if (isActiveNow) activeHistoricalCount += 1;
      const platArr = Array.from(c.platforms);
      return {
        phone: c.phone,
        name: c.name,
        totalMonthsPaid,
        platformsCount: platArr.length,
        platforms: platArr.slice(0, 3).join(', ') + (platArr.length > 3 ? ` +${platArr.length - 3}` : ''),
        totalLtv,
        firstMonth: c.firstMonth || '-',
        lastMonth: c.lastMonth || '-',
        isActiveNow
      };
    })
    .sort((a, b) => b.totalLtv - a.totalLtv)
    .slice(0, 25);

  const uniqueHistoricalClients = clientAggMap.size;
  const avgGlobalLtv = uniqueHistoricalClients > 0 ? Math.round(totalClientRevenue / uniqueHistoricalClients) : 0;
  const avgGlobalMonths = uniqueHistoricalClients > 0 ? Math.round((totalClientMonths / uniqueHistoricalClients) * 10) / 10 : 0;
  const activeRetentionPct = uniqueHistoricalClients > 0 ? Math.round((activeHistoricalCount / uniqueHistoricalClients) * 1000) / 10 : 0;

  // =========================================================================
  // MINA 5: CONVERSIÓN DE REACTIVACIÓN (WIN-BACK QUEUE)
  // =========================================================================
  const [wbSummaryRows] = await pool.query(
    `SELECT status, outcome, COUNT(*) AS cnt
     FROM winback_queue
     GROUP BY status, outcome`
  ).catch(() => [[]]);

  const wbStats = {
    totalQueue: 0,
    pending: 0,
    sent: 0,
    skippedActive: 0,
    visto: 0,
    interesado: 0,
    compro: 0,
    noInteresado: 0,
    tratoMal: 0,
    bloqueado: 0
  };

  for (const r of wbSummaryRows) {
    const st = String(r.status || '');
    const out = String(r.outcome || '');
    const cnt = Number(r.cnt || 0);
    wbStats.totalQueue += cnt;
    if (st === 'pending') wbStats.pending += cnt;
    else if (st === 'sent') wbStats.sent += cnt;
    else if (st === 'skipped_active') wbStats.skippedActive += cnt;

    if (out === 'visto') wbStats.visto += cnt;
    else if (out === 'interesado') wbStats.interesado += cnt;
    else if (out === 'compro') wbStats.compro += cnt;
    else if (out === 'no_interesado') wbStats.noInteresado += cnt;
    else if (out === 'trato_mal') wbStats.tratoMal += cnt;
    else if (out === 'bloqueado') wbStats.bloqueado += cnt;
  }

  const readOrMore = wbStats.visto + wbStats.interesado + wbStats.compro;
  const readRatePct = wbStats.sent > 0 ? Math.round((readOrMore / wbStats.sent) * 1000) / 10 : 0;
  const interestRatePct = wbStats.sent > 0 ? Math.round(((wbStats.interesado + wbStats.compro) / wbStats.sent) * 1000) / 10 : 0;
  const conversionPct = wbStats.sent > 0 ? Math.round((wbStats.compro / wbStats.sent) * 1000) / 10 : 0;

  const [wbByPlatformRows] = await pool.query(
    `SELECT COALESCE(NULLIF(TRIM(last_platform), ''), 'SIN PLATAFORMA') AS platform,
            COUNT(*) AS total,
            SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
            SUM(CASE WHEN outcome IN ('visto', 'interesado', 'compro') THEN 1 ELSE 0 END) AS engaged,
            SUM(CASE WHEN outcome = 'interesado' THEN 1 ELSE 0 END) AS interested,
            SUM(CASE WHEN outcome = 'compro' THEN 1 ELSE 0 END) AS bought
     FROM winback_queue
     GROUP BY platform
     ORDER BY total DESC
     LIMIT 12`
  ).catch(() => [[]]);

  const wbByPlatform = wbByPlatformRows.map(r => ({
    platform: String(r.platform || 'SIN PLATAFORMA').toUpperCase(),
    total: Number(r.total || 0),
    sent: Number(r.sent || 0),
    engaged: Number(r.engaged || 0),
    interested: Number(r.interested || 0),
    bought: Number(r.bought || 0)
  }));

  return {
    success: true,
    generatedAt: new Date().toISOString(),
    queryMs: Date.now() - startMs,
    daysWindow: safeDays,
    supportHeatmap: {
      totalIncomingMessages,
      excludedGroupMessages,
      totalResolvedTickets,
      totalCoveredMessages,
      totalUncoveredMessages,
      coveragePct,
      coverageWeekStart,
      uncoveredPeakSlots,
      peakDay,
      peakHour,
      maxCellValue,
      heatmapMatrix,
      hourlyComparison
    },
    botAutomation: {
      twoFa: {
        auto: auto2fa,
        manualOrFailed: manualOrFailed2fa,
        portalAccess: portalAccess2fa,
        totalAttempts: total2faAttempts,
        autoRatePct: auto2faRatePct,
        byPlatform: twoFaByPlatform
      },
      payments: {
        auto: autoPayments,
        manual: manualPayments,
        total: totalPayments,
        autoRatePct: autoPaymentRatePct,
        autoAmountCOP,
        manualAmountCOP,
        bySource: paymentsBySource
      },
      soundbox: {
        totalEvents: Number(sb.totalEvents || 0),
        activeDevices: Number(sb.activeDevices || 0),
        avgBattery: sb.avgBattery != null ? Number(sb.avgBattery) : null,
        avgSignal: sb.avgSignal != null ? Number(sb.avgSignal) : null
      },
      savings: {
        hoursSavedPeriod,
        hoursSavedPerMonth,
        estimatedCopSavedPerMonth
      }
    },
    webFunnel: {
      summary: {
        totalVisits: Number(visitCntRow?.cnt || 0),
        totalClicks: Number(clickCntRow?.cnt || 0),
        totalPending,
        totalApproved,
        conversionRatePct: webConversionRatePct,
        abandonmentRatePct: webAbandonmentRatePct,
        abandonedAmountCOP,
        approvedAmountCOP,
        bestConvHour
      },
      byPlatform: webByPlatform,
      byHour: webByHour,
      topClickedElements: topClickedElements.map(e => ({
        element: String(e.element || ''),
        clicks: Number(e.clicks || 0)
      }))
    },
    ltvRetention: {
      summary: {
        totalRecords: histRows.length,
        uniqueHistoricalClients,
        avgGlobalLtv,
        avgGlobalMonths,
        activeRetentionPct
      },
      platformRetention,
      topVipClients
    },
    winbackFunnel: {
      summary: {
        ...wbStats,
        readRatePct,
        interestRatePct,
        conversionPct
      },
      byPlatform: wbByPlatform
    }
  };
}

module.exports = {
  getExecutiveAnalytics,
  getDeepDataMinesAnalytics
};
