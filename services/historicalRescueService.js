const fs = require('fs');
const path = require('path');
const { pool } = require('../database');
const { fetchHistoricoFromGraph } = require('../apiService');

let rescueTablesReady = false;

function colIndexToLetter(n) {
  let s = '';
  let num = n + 1;
  while (num > 0) {
    const m = (num - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    num = Math.floor((num - m) / 26);
  }
  return s;
}

function normalizePhone(raw) {
  if (raw === undefined || raw === null) return '';
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length === 10 && digits.startsWith('3')) return `57${digits}`;
  if (digits.length >= 10 && digits.length <= 13 && (digits.startsWith('57') || digits.startsWith('1') || digits.startsWith('34') || digits.startsWith('52') || digits.startsWith('58'))) {
    return digits;
  }
  return '';
}

function parseExcelDateValue(val) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number' && !isNaN(val) && val >= 44000 && val <= 48000) {
    const d = new Date((val - 25569) * 86400 * 1000);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  }
  const str = String(val).trim();
  if (/^\d{5}(\.\d+)?$/.test(str)) {
    const num = parseFloat(str);
    if (num >= 44000 && num <= 48000) {
      const d = new Date((num - 25569) * 86400 * 1000);
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  const slashMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (slashMatch) {
    let a = parseInt(slashMatch[1], 10);
    let b = parseInt(slashMatch[2], 10);
    let y = parseInt(slashMatch[3], 10);
    if (y < 100) y += 2000;
    if (b > 12) {
      const tmp = a;
      a = b;
      b = tmp;
    }
    if (b >= 1 && b <= 12 && a >= 1 && a <= 31) {
      return `${y}-${String(b).padStart(2, '0')}-${String(a).padStart(2, '0')}`;
    }
  }
  return null;
}

function normalizePlatformDisplay(raw) {
  const clean = String(raw || '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (!clean) return '';
  if (clean.includes('CLAUDE')) {
    if (clean.includes('ULTRA') || clean.includes('X5') || clean.includes('5X') || clean.includes('SCALE')) return 'CLAUDE ULTRA';
    if (/PRO\s*MAX|PROMAX/i.test(clean) || clean.includes('X2') || clean.includes('2X') || clean.includes('4X') || clean.includes('6X')) return 'CLAUDE PRO X2';
    if (clean.includes('MAX') || clean.includes('20X') || clean.includes('25X')) return 'CLAUDE MAX';
    return 'CLAUDE PRO';
  }
  if (clean.includes('STAR')) return 'STAR+';
  if (clean.includes('HBO') || (clean.includes('MAX') && !clean.includes('CLAUDE'))) {
    return clean.includes('PLATINO') ? 'HBO PLATINO' : 'HBO';
  }
  if (clean.includes('PRIME') || clean.includes('AMAZON')) return 'AMAZON';
  if (clean.includes('DISNEY')) return 'DISNEY';
  if (clean.includes('NETFLIX')) return clean.includes('EXTRA') ? 'NETFLIX EXTRA' : 'NETFLIX';
  if (clean.includes('SPOTIFY')) return clean.includes('OWNER') ? 'SPOTIFY OWNER' : 'SPOTIFY';
  if (clean.includes('YOUTUBE')) return clean.includes('OWNER') ? 'YOUTUBE OWNER' : 'YOUTUBE';
  if (clean.includes('PARAMOUNT')) return 'PARAMOUNT';
  if (clean.includes('CRUNCHY')) return 'CRUNCHY ROLL';
  if (clean.includes('MICROSOFT') || clean.includes('365') || clean.includes('OFFICE')) return clean.includes('COMPARTIDA') ? 'MICROSOFT COMPARTIDA' : 'MICROSOFT';
  if (clean.includes('APPLE')) return clean.includes('ONE') ? 'APPLE ONE' : 'APPLE TV';
  if (clean.includes('GPT') || clean.includes('CHATGPT')) return 'GPT';
  if (clean.includes('GEMINI')) return 'GEMINI';
  if (clean.includes('PLATZI')) return clean.includes('COMPARTIDA') ? 'PLATZI COMPARTIDA' : 'PLATZI';
  if (clean.includes('VIX')) return 'VIX';
  if (clean.includes('CANVA')) return 'CANVA';
  if (clean.includes('IPTV')) return 'IPTV';
  return clean;
}

async function ensureHistoricalRescueTables() {
  if (rescueTablesReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS monthly_accounting_snapshots (
      period_month VARCHAR(7) PRIMARY KEY,
      block_index INT NULL,
      column_range VARCHAR(32) NULL,
      total_rows INT DEFAULT 0,
      unique_phones INT DEFAULT 0,
      rows_without_phone INT DEFAULT 0,
      estimated_income DECIMAL(14,2) DEFAULT 0,
      estimated_expense DECIMAL(14,2) DEFAULT 0,
      estimated_profit DECIMAL(14,2) DEFAULT 0,
      platform_counts_json JSON NULL,
      platform_prices_json JSON NULL,
      notes TEXT NULL,
      committed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await pool.query('ALTER TABLE excel_historical_records DROP INDEX unique_cut').catch(() => {});
  await pool.query('ALTER TABLE excel_historical_records ADD COLUMN raw_row_json LONGTEXT NULL').catch(() => {});
  rescueTablesReady = true;
}

async function loadHistoricoMatrix(forceRefresh = false) {
  const cachePath = path.join(__dirname, '..', 'historico_cache.json');
  if (!forceRefresh && fs.existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch (_) {}
  }
  const fresh = await fetchHistoricoFromGraph();
  if (Array.isArray(fresh) && fresh.length > 0) {
    try {
      fs.writeFileSync(cachePath, JSON.stringify(fresh), 'utf8');
    } catch (_) {}
    return fresh;
  }
  return [];
}

function splitMatrixIntoBlocks(matrix) {
  if (!Array.isArray(matrix) || matrix.length === 0) return [];
  const hdr = matrix[0] || [];
  const starts = [];
  for (let c = 0; c < hdr.length; c++) {
    const h = String(hdr[c] || '').trim().toLowerCase();
    const prev = c > 0 ? String(hdr[c - 1] || '').trim().toLowerCase() : '';
    if (h === 'streaming' || c === 0 || (h !== '' && prev === '' && c > 2 && (c - (starts[starts.length - 1] || 0)) >= 4)) {
      if (starts.length === 0 || starts[starts.length - 1] !== c) starts.push(c);
    }
  }

  return starts.map((s, idx) => {
    const e = idx + 1 < starts.length ? starts[idx + 1] - 1 : hdr.length - 1;
    return { blockIndex: idx + 1, startCol: s, endCol: e };
  });
}

function mapBlockColumns(hdr, startCol, endCol) {
  const cols = {
    streaming: -1,
    nombre: -1,
    apellido: -1,
    whatsapp: -1,
    numero: -1,
    correo: -1,
    customer_mail: -1,
    contrasena: -1,
    vencimiento: -1,
    metodo_pago: -1,
    deben: -1,
    pin_perfil: -1,
    ingreso_mensual: -1,
    egresos_mensual: -1,
    fecha: -1,
    headerDates: []
  };

  for (let c = startCol; c <= endCol; c++) {
    const raw = hdr[c] !== undefined && hdr[c] !== null ? String(hdr[c]).trim() : '';
    const t = raw.toLowerCase();

    const maybeHdrDate = parseExcelDateValue(hdr[c]);
    if (maybeHdrDate) cols.headerDates.push(maybeHdrDate);

    if (t === 'streaming' && cols.streaming === -1) cols.streaming = c;
    else if ((t === 'nombre' || t === 'nombres' || t === 'nombbre') && cols.nombre === -1) cols.nombre = c;
    else if ((t === 'apellido' || t === 'apellidos') && cols.apellido === -1) cols.apellido = c;
    else if (t === 'whatsapp' && cols.whatsapp === -1) cols.whatsapp = c;
    else if ((t.includes('numero') || t.includes('número') || t === 'contacto' || t.includes('tel')) && cols.numero === -1) cols.numero = c;
    else if (t.includes('customer') && (t.includes('mail') || t.includes('correo')) && cols.customer_mail === -1) cols.customer_mail = c;
    else if (t.includes('correo') && !t.includes('customer') && cols.correo === -1) cols.correo = c;
    else if ((t.includes('contraseña') || t.includes('contrasena') || t === 'clave') && cols.contrasena === -1) cols.contrasena = c;
    else if (t.includes('vencimiento') && cols.vencimiento === -1) cols.vencimiento = c;
    else if ((t.includes('metodo') || t.includes('método') || t.includes('medio') || t.includes('pago')) && cols.metodo_pago === -1) cols.metodo_pago = c;
    else if (t.includes('deben') && cols.deben === -1) cols.deben = c;
    else if ((t.includes('pin') || t === 'perfil') && cols.pin_perfil === -1) cols.pin_perfil = c;
    else if (t.includes('ingreso mensual') && cols.ingreso_mensual === -1) cols.ingreso_mensual = c;
    else if (t.includes('egresos mensual') && cols.egresos_mensual === -1) cols.egresos_mensual = c;
    else if ((t.startsWith('fecha') || t === 'hoy') && cols.fecha === -1) cols.fecha = c;
  }
  return cols;
}

function parseCopAmount(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  const str = String(raw).trim();
  if (!str) return null;
  const cleaned = str.replace(/[^\d.,-]/g, '');
  if (!cleaned) return null;
  let normalized = cleaned;
  if (/^\-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(normalized)) {
    normalized = normalized.replace(/\./g, '').replace(',', '.');
  } else if (/^\-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(normalized)) {
    normalized = normalized.replace(/,/g, '');
  } else {
    normalized = normalized.replace(/,/g, '.');
  }
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

/**
 * Busca tablas resumen al final (o al costado) de cada bloque mensual del Excel histórico
 * con etiquetas tipo "Ingresos", "Total Ingresos", "Egresos", "Gastos", "Ganancia" / "Utilidad".
 */
function extractBlockFooterSummary(matrix, block) {
  let income = 0;
  let expense = 0;
  let profit = 0;
  const matchedLabels = [];

  const isPlausibleTotal = (val, minVal) => Number.isFinite(val) && val >= minVal && val <= 200000000;

  const findNearbyAmount = (r, c, minVal) => {
    const row = matrix[r] || [];
    for (let dc = 1; dc <= 3 && c + dc <= block.endCol; dc++) {
      const amt = parseCopAmount(row[c + dc]);
      if (isPlausibleTotal(amt, minVal)) return Math.round(amt);
    }
    if (r + 1 < matrix.length) {
      const nextRow = matrix[r + 1] || [];
      const amtBelow = parseCopAmount(nextRow[c]);
      if (isPlausibleTotal(amtBelow, minVal)) return Math.round(amtBelow);
    }
    return 0;
  };

  for (let r = 1; r < matrix.length; r++) {
    const row = matrix[r];
    if (!row) continue;

    for (let c = block.startCol; c <= block.endCol; c++) {
      const rawCell = row[c];
      if (typeof rawCell !== 'string') continue;
      const label = rawCell.trim().toLowerCase().replace(/[:\s]+/g, ' ').trim();
      if (!label || label.length > 42) continue;

      if (/^(total\s*)?(ingresos?|ventas)(\s*(mensual(es)?|totales?|mes))?$/.test(label)) {
        const amt = findNearbyAmount(r, c, 300000);
        if (amt > income) {
          income = amt;
          matchedLabels.push(`ingresos(f${r + 1}:${amt})`);
        }
      } else if (/^(total\s*)?(egresos?|gastos?|costos?)(\s*(mensual(es)?|totales?|mes))?$/.test(label)) {
        const amt = findNearbyAmount(r, c, 100000);
        if (amt > expense) {
          expense = amt;
          matchedLabels.push(`egresos(f${r + 1}:${amt})`);
        }
      } else if (/^(total\s*)?(ganancias?|utilidad(es)?|neto)(\s*(mensual(es)?|neta|total|mes))?$/.test(label)) {
        const amt = findNearbyAmount(r, c, 50000);
        if (amt > profit) {
          profit = amt;
          matchedLabels.push(`ganancia(f${r + 1}:${amt})`);
        }
      }
    }
  }

  if (income > 0 && expense === 0 && profit > 0 && profit < income) {
    expense = income - profit;
  }

  return {
    hasFooterSummary: income > 0 || expense > 0,
    income,
    expense,
    profit,
    matchedLabels
  };
}

function isValidCustomerEmail(val) {
  const str = String(val || '').trim();
  return Boolean(str && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str));
}

function shouldPreferCustomerMail(streaming) {
  const plat = String(streaming || '').toUpperCase();
  return ['NETFLIX EXTRA', 'EXTRA', 'PERSONAL', 'PROPIA', 'SPOTIFY', 'YOUTUBE', 'MICROSOFT', 'CANVA', 'APPLE', 'DUOLINGO']
    .some(keyword => plat.includes(keyword));
}

function parseBlockRows(matrix, block) {
  const hdr = matrix[0] || [];
  const cols = mapBlockColumns(hdr, block.startCol, block.endCol);
  const parsedRows = [];
  const monthVotes = {};

  const voteDate = (dStr, weight = 1) => {
    if (!dStr) return;
    const ym = dStr.slice(0, 7);
    monthVotes[ym] = (monthVotes[ym] || 0) + weight;
  };

  cols.headerDates.forEach(d => voteDate(d, 5));

  for (let r = 1; r < matrix.length; r++) {
    const row = matrix[r];
    if (!row) continue;

    const slice = row.slice(block.startCol, block.endCol + 1);
    const nonEmptyCount = slice.filter(v => v !== '' && v !== null && v !== undefined).length;
    if (nonEmptyCount < 2) continue;

    const rawStreaming = cols.streaming !== -1 ? row[cols.streaming] : slice[0];
    const streaming = normalizePlatformDisplay(rawStreaming);
    if (!streaming || streaming === 'STREAMING') continue;

    const nombre = cols.nombre !== -1 ? String(row[cols.nombre] || '').trim() : '';
    const apellido = cols.apellido !== -1 ? String(row[cols.apellido] || '').trim() : '';
    const whatsapp = cols.whatsapp !== -1 ? String(row[cols.whatsapp] || '').trim() : '';
    const rawNumero = cols.numero !== -1 ? row[cols.numero] : '';
    const phone = normalizePhone(rawNumero) || normalizePhone(whatsapp) || normalizePhone(nombre);
    const masterCorreo = cols.correo !== -1 ? String(row[cols.correo] || '').trim() : '';
    const customerMail = cols.customer_mail !== -1 ? String(row[cols.customer_mail] || '').trim() : '';
    const validCustomerMail = isValidCustomerEmail(customerMail) ? customerMail : '';
    const correo = (shouldPreferCustomerMail(streaming) && validCustomerMail)
      ? validCustomerMail
      : (masterCorreo || validCustomerMail || '');
    const vencimiento = cols.vencimiento !== -1 ? parseExcelDateValue(row[cols.vencimiento]) : null;
    const deben = cols.deben !== -1 ? parseExcelDateValue(row[cols.deben]) : null;
    const fecha = cols.fecha !== -1 ? parseExcelDateValue(row[cols.fecha]) : null;
    const metodoPago = cols.metodo_pago !== -1 ? String(row[cols.metodo_pago] || '').trim() : '';
    const pinPerfil = cols.pin_perfil !== -1 ? String(row[cols.pin_perfil] || '').trim() : '';
    const contrasena = cols.contrasena !== -1 ? String(row[cols.contrasena] || '').trim() : '';

    const rawRow = {};
    for (let c = block.startCol; c <= block.endCol; c++) {
      const cellVal = row[c];
      if (cellVal === '' || cellVal === null || cellVal === undefined) continue;
      const headerKey = String(hdr[c] || '').trim() || colIndexToLetter(c);
      const parsedDate = typeof cellVal === 'number' ? parseExcelDateValue(cellVal) : null;
      const cleanVal = parsedDate || String(cellVal).trim();
      if (cleanVal !== '') rawRow[headerKey] = cleanVal;
    }
    if (masterCorreo) rawRow.correo_matriz = masterCorreo;
    if (customerMail) rawRow.customer_mail = customerMail;
    if (contrasena) rawRow.contrasena = contrasena;
    if (pinPerfil) rawRow.pin_perfil = pinPerfil;
    rawRow.excel_row = r + 1;

    const rawIng = cols.ingreso_mensual !== -1 ? Number(row[cols.ingreso_mensual]) : NaN;
    const rawEgr = cols.egresos_mensual !== -1 ? Number(row[cols.egresos_mensual]) : NaN;
    const sheetIncome = Number.isFinite(rawIng) && rawIng > 0 && rawIng < 5000000 ? rawIng : null;
    const sheetExpense = Number.isFinite(rawEgr) && rawEgr > 0 && rawEgr < 5000000 ? rawEgr : null;

    if (r <= 80) {
      if (fecha) voteDate(fecha, 3);
      if (deben) voteDate(deben, 2);
      if (vencimiento) voteDate(vencimiento, 1);
    }

    const fullname = [nombre, apellido].filter(Boolean).join(' ').trim() || whatsapp || '';

    parsedRows.push({
      excelRow: r + 1,
      streaming,
      rawStreaming: String(rawStreaming || '').trim(),
      fullname,
      phone,
      rawPhone: String(rawNumero || '').trim(),
      correo,
      customerMail,
      vencimiento: vencimiento || deben || '',
      deben: deben || '',
      metodoPago,
      pinPerfil,
      sheetIncome,
      sheetExpense,
      rawRow
    });
  }

  let detectedMonth = '';
  let maxVotes = 0;
  for (const [ym, votes] of Object.entries(monthVotes)) {
    if (votes > maxVotes) {
      maxVotes = votes;
      detectedMonth = ym;
    }
  }

  const footerSummary = extractBlockFooterSummary(matrix, block);
  return { cols, parsedRows, detectedMonth, footerSummary };
}

async function getBaselinePriceMap() {
  const priceMap = {
    'NETFLIX': 14000,
    'NETFLIX EXTRA': 18000,
    'DISNEY': 14000,
    'STAR+': 10000,
    'HBO': 8000,
    'HBO PLATINO': 11000,
    'AMAZON': 10000,
    'SPOTIFY': 10000,
    'SPOTIFY OWNER': 8000,
    'YOUTUBE': 15000,
    'YOUTUBE OWNER': 12000,
    'PARAMOUNT': 8000,
    'CRUNCHY ROLL': 7000,
    'APPLE ONE': 22000,
    'APPLE TV': 8000,
    'CANVA': 7000,
    'VIX': 7000,
    'IPTV': 10000,
    'GPT': 20000,
    'CLAUDE PRO': 20000,
    'CLAUDE PRO X2': 35000,
    'CLAUDE MAX': 130000,
    'CLAUDE ULTRA': 200000,
    'GEMINI': 22000,
    'MICROSOFT': 13000,
    'PLATZI': 50000
  };
  try {
    const [rows] = await pool.query('SELECT platform, normal_price FROM streaming_prices');
    rows.forEach(r => {
      const k = normalizePlatformDisplay(r.platform);
      const p = Number(r.normal_price || 0);
      if (k && p > 0) priceMap[k] = p;
    });
  } catch (_) {}
  return priceMap;
}

async function scanHistoricoBlocks(forceRefresh = false) {
  await ensureHistoricalRescueTables();
  const matrix = await loadHistoricoMatrix(forceRefresh);
  const rawBlocks = splitMatrixIntoBlocks(matrix);
  const basePrices = await getBaselinePriceMap();

  const [custRows] = await pool.query('SELECT phone FROM customers');
  const existingPhones = new Set(custRows.map(r => normalizePhone(r.phone)).filter(Boolean));

  const [snapshotRows] = await pool.query('SELECT * FROM monthly_accounting_snapshots ORDER BY period_month DESC');
  const snapshotsByBlock = new Map();
  const snapshotsByMonth = new Map();
  snapshotRows.forEach(s => {
    if (s.block_index) snapshotsByBlock.set(Number(s.block_index), s);
    snapshotsByMonth.set(s.period_month, s);
  });

  const blocks = [];
  const globalUniquePhones = new Set();
  const globalNewPhones = new Set();
  let totalHistoricalRows = 0;

  for (const b of rawBlocks) {
    const { cols, parsedRows, detectedMonth, footerSummary } = parseBlockRows(matrix, b);
    if (parsedRows.length === 0) continue;

    const platformCounts = {};
    const sheetIncSums = {};
    const sheetIncCounts = {};
    let sumSheetIncome = 0;
    let sumSheetExpense = 0;
    let rowsWithoutPhone = 0;
    const blockPhones = new Set();
    let newPhonesCount = 0;

    for (const r of parsedRows) {
      platformCounts[r.streaming] = (platformCounts[r.streaming] || 0) + 1;
      if (r.phone) {
        blockPhones.add(r.phone);
        globalUniquePhones.add(r.phone);
        if (!existingPhones.has(r.phone)) {
          if (!globalNewPhones.has(r.phone)) newPhonesCount++;
          globalNewPhones.add(r.phone);
        }
      } else {
        rowsWithoutPhone++;
      }
      if (r.sheetIncome) {
        sumSheetIncome += r.sheetIncome;
        sheetIncSums[r.streaming] = (sheetIncSums[r.streaming] || 0) + r.sheetIncome;
        sheetIncCounts[r.streaming] = (sheetIncCounts[r.streaming] || 0) + 1;
      }
      if (r.sheetExpense) {
        sumSheetExpense += r.sheetExpense;
      }
    }

    const suggestedPrices = {};
    let estimatedIncome = 0;
    for (const [plat, count] of Object.entries(platformCounts)) {
      const avgSheet = sheetIncCounts[plat] > 0 ? Math.round(sheetIncSums[plat] / sheetIncCounts[plat]) : 0;
      const unitPrice = avgSheet > 0 ? avgSheet : (basePrices[plat] || 10000);
      suggestedPrices[plat] = unitPrice;
      estimatedIncome += unitPrice * count;
    }

    const snap = snapshotsByBlock.get(b.blockIndex) || (detectedMonth ? snapshotsByMonth.get(detectedMonth) : null);
    let parsedSnapPrices = null;
    if (snap && snap.platform_prices_json) {
      try {
        parsedSnapPrices = typeof snap.platform_prices_json === 'string'
          ? JSON.parse(snap.platform_prices_json)
          : snap.platform_prices_json;
      } catch (_) {}
    }

    let status = 'ready';
    if (snap) status = 'committed';
    else if (!detectedMonth || blockPhones.size === 0) status = 'needs_review';

    const realIncome = footerSummary.income > 0
      ? footerSummary.income
      : (Math.round(sumSheetIncome) > 0 ? Math.round(sumSheetIncome) : Math.round(estimatedIncome));
    const incomeSource = footerSummary.income > 0
      ? 'footer_table'
      : (Math.round(sumSheetIncome) > 0 ? 'sheet_column' : 'estimated_prices');

    const realExpense = footerSummary.expense > 0
      ? footerSummary.expense
      : Math.round(sumSheetExpense);
    const expenseSource = footerSummary.expense > 0
      ? 'footer_table'
      : (Math.round(sumSheetExpense) > 0 ? 'sheet_column' : 'none');

    totalHistoricalRows += parsedRows.length;
    blocks.push({
      blockIndex: b.blockIndex,
      columnRange: `${colIndexToLetter(b.startCol)}..${colIndexToLetter(b.endCol)}`,
      detectedMonth: snap?.period_month || detectedMonth || '',
      totalRows: parsedRows.length,
      uniquePhones: blockPhones.size,
      newPhonesCount,
      rowsWithoutPhone,
      hasSheetIncomeCol: cols.ingreso_mensual !== -1,
      hasSheetExpenseCol: cols.egresos_mensual !== -1,
      hasFooterSummary: footerSummary.hasFooterSummary,
      footerIncome: footerSummary.income,
      footerExpense: footerSummary.expense,
      footerProfit: footerSummary.profit,
      incomeSource,
      expenseSource,
      sumSheetIncome: Math.round(sumSheetIncome),
      sumSheetExpense: Math.round(sumSheetExpense),
      estimatedIncome: snap ? Number(snap.estimated_income) : realIncome,
      estimatedExpense: snap ? Number(snap.estimated_expense) : realExpense,
      platformCounts,
      suggestedPrices: parsedSnapPrices || suggestedPrices,
      notes: snap?.notes || '',
      committedAt: snap?.committed_at || null,
      status,
      sampleRows: parsedRows.slice(0, 8)
    });
  }

  return {
    summary: {
      totalBlocks: blocks.length,
      totalHistoricalRows,
      totalUniquePhones: globalUniquePhones.size,
      newPhonesToRescue: globalNewPhones.size,
      committedCount: blocks.filter(b => b.status === 'committed').length
    },
    blocks,
    snapshots: snapshotRows
  };
}

async function commitHistoricoBlock({
  blockIndex,
  periodMonth,
  platformPrices = {},
  estimatedExpense = null,
  notes = '',
  includeRowsWithoutPhone = true,
  useRealSheetTotals = true,
  syncCashFlow = true
}) {
  await ensureHistoricalRescueTables();
  const cleanMonth = String(periodMonth || '').trim();
  if (!/^\d{4}-\d{2}$/.test(cleanMonth)) {
    throw new Error('Debes indicar el mes del bloque en formato YYYY-MM (ej. 2023-08).');
  }

  const matrix = await loadHistoricoMatrix(false);
  const rawBlocks = splitMatrixIntoBlocks(matrix);
  const block = rawBlocks.find(b => b.blockIndex === Number(blockIndex));
  if (!block) {
    throw new Error(`Bloque #${blockIndex} no encontrado en historico.`);
  }

  const { parsedRows, footerSummary } = parseBlockRows(matrix, block);
  const basePrices = await getBaselinePriceMap();

  const platformCounts = {};
  const customerBatch = new Map();
  const historyRowsToInsert = [];
  let rowsWithoutPhone = 0;
  let sumSheetIncome = 0;
  let sumSheetExpense = 0;

  for (const r of parsedRows) {
    platformCounts[r.streaming] = (platformCounts[r.streaming] || 0) + 1;
    if (r.sheetIncome) sumSheetIncome += r.sheetIncome;
    if (r.sheetExpense) sumSheetExpense += r.sheetExpense;

    if (r.phone) {
      if (!customerBatch.has(r.phone)) {
        customerBatch.set(r.phone, {
          phone: r.phone,
          fullname: r.fullname || `Cliente ${r.phone}`,
          email: r.correo || null,
          notes: `Rescatado de histórico ${cleanMonth} (${r.streaming})`
        });
      }
    } else {
      rowsWithoutPhone++;
      if (!includeRowsWithoutPhone) continue;
    }

    const customPrice = Number(platformPrices[r.streaming]);
    const unitPrice = Number.isFinite(customPrice) && customPrice >= 0
      ? customPrice
      : (r.sheetIncome || basePrices[r.streaming] || 10000);

    const vencVal = r.vencimiento && /^\d{4}-\d{2}-\d{2}$/.test(r.vencimiento) ? r.vencimiento : null;
    historyRowsToInsert.push([
      r.phone || '',
      r.streaming,
      r.correo || null,
      r.fullname || null,
      r.pinPerfil || null,
      cleanMonth,
      vencVal,
      r.metodoPago || null,
      Math.round(unitPrice),
      r.rawRow ? JSON.stringify(r.rawRow) : null
    ]);
  }

  let rescuedCustomers = 0;
  for (const c of customerBatch.values()) {
    const [res] = await pool.query(
      'INSERT IGNORE INTO customers (phone, fullname, email, notes) VALUES (?, ?, ?, ?)',
      [c.phone, c.fullname, c.email, c.notes]
    );
    rescuedCustomers += Number(res.affectedRows || 0);
  }

  await pool.query('DELETE FROM excel_historical_records WHERE fecha_corte = ?', [cleanMonth]);

  const chunkSize = 300;
  for (let i = 0; i < historyRowsToInsert.length; i += chunkSize) {
    const chunk = historyRowsToInsert.slice(i, i + chunkSize);
    await pool.query(
      `INSERT IGNORE INTO excel_historical_records
       (customer_phone, streaming_platform, account_email, profile_name, profile_pin, fecha_corte, vencimiento, payment_method, amount_paid, raw_row_json)
       VALUES ?`,
      [chunk]
    );
  }

  let totalEstimatedIncome = 0;
  const resolvedPrices = {};
  for (const [plat, count] of Object.entries(platformCounts)) {
    const customPrice = Number(platformPrices[plat]);
    const p = Number.isFinite(customPrice) && customPrice >= 0 ? customPrice : (basePrices[plat] || 10000);
    resolvedPrices[plat] = p;
    totalEstimatedIncome += p * count;
  }

  let incomeSource = 'estimated_prices';
  let finalIncome = Math.round(totalEstimatedIncome);
  if (useRealSheetTotals && footerSummary.income > 0) {
    finalIncome = footerSummary.income;
    incomeSource = 'footer_table';
  } else if (useRealSheetTotals && Math.round(sumSheetIncome) > 0) {
    finalIncome = Math.round(sumSheetIncome);
    incomeSource = 'sheet_column';
  }

  let expenseSource = 'none';
  let finalExpense = 0;
  if (estimatedExpense !== null && estimatedExpense !== '' && Number.isFinite(Number(estimatedExpense)) && Number(estimatedExpense) > 0) {
    finalExpense = Math.round(Number(estimatedExpense));
    expenseSource = footerSummary.expense > 0 ? 'footer_table' : (Math.round(sumSheetExpense) > 0 ? 'sheet_column' : 'estimated_ratio');
  } else if (footerSummary.expense > 0) {
    finalExpense = footerSummary.expense;
    expenseSource = 'footer_table';
  } else if (Math.round(sumSheetExpense) > 0) {
    finalExpense = Math.round(sumSheetExpense);
    expenseSource = 'sheet_column';
  }

  const finalProfit = Math.round(finalIncome - finalExpense);
  const fullNotes = [
    String(notes || '').trim(),
    `Fuente ingresos: ${incomeSource} | Fuente egresos: ${expenseSource}`
  ].filter(Boolean).join(' · ');

  await pool.query(
    `INSERT INTO monthly_accounting_snapshots
     (period_month, block_index, column_range, total_rows, unique_phones, rows_without_phone, estimated_income, estimated_expense, estimated_profit, platform_counts_json, platform_prices_json, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       block_index = VALUES(block_index),
       column_range = VALUES(column_range),
       total_rows = VALUES(total_rows),
       unique_phones = VALUES(unique_phones),
       rows_without_phone = VALUES(rows_without_phone),
       estimated_income = VALUES(estimated_income),
       estimated_expense = VALUES(estimated_expense),
       estimated_profit = VALUES(estimated_profit),
       platform_counts_json = VALUES(platform_counts_json),
       platform_prices_json = VALUES(platform_prices_json),
       notes = VALUES(notes)`,
    [
      cleanMonth,
      Number(blockIndex),
      `${colIndexToLetter(block.startCol)}..${colIndexToLetter(block.endCol)}`,
      parsedRows.length,
      customerBatch.size,
      rowsWithoutPhone,
      finalIncome,
      finalExpense,
      finalProfit,
      JSON.stringify(platformCounts),
      JSON.stringify(resolvedPrices),
      fullNotes || null
    ]
  );

  // Sincronizar con cash_flow_entries solo si el mes NO tiene movimientos en vivo (no pisa contabilidad actual)
  let cashFlowSynced = false;
  if (syncCashFlow !== false) {
    try {
      const [[liveRow]] = await pool.query(
        `SELECT COUNT(*) AS cnt
         FROM cash_flow_entries
         WHERE DATE_FORMAT(entry_date, '%Y-%m') = ?
           AND (platform IS NULL OR platform != 'HISTORICO_EXCEL')`,
        [cleanMonth]
      );
      if (Number(liveRow?.cnt || 0) === 0) {
        await pool.query(
          `DELETE FROM cash_flow_entries
           WHERE DATE_FORMAT(entry_date, '%Y-%m') = ? AND platform = 'HISTORICO_EXCEL'`,
          [cleanMonth]
        );
        const entryDate = `${cleanMonth}-01`;
        if (finalIncome > 0) {
          await pool.query(
            `INSERT INTO cash_flow_entries (type, platform, amount, description, entry_date, is_automated)
             VALUES ('income', 'HISTORICO_EXCEL', ?, ?, ?, 1)`,
            [finalIncome, `Ingresos consolidados histórico Excel (${cleanMonth}) [${incomeSource}]`, entryDate]
          );
        }
        if (finalExpense > 0) {
          await pool.query(
            `INSERT INTO cash_flow_entries (type, platform, amount, description, entry_date, is_automated)
             VALUES ('expense', 'HISTORICO_EXCEL', ?, ?, ?, 1)`,
            [finalExpense, `Egresos consolidados histórico Excel (${cleanMonth}) [${expenseSource}]`, entryDate]
          );
        }
        cashFlowSynced = finalIncome > 0 || finalExpense > 0;
      }
    } catch (_) {}
  }

  return {
    success: true,
    periodMonth: cleanMonth,
    insertedHistoryRows: historyRowsToInsert.length,
    rescuedCustomers,
    estimatedIncome: finalIncome,
    estimatedExpense: finalExpense,
    estimatedProfit: finalProfit,
    incomeSource,
    expenseSource,
    cashFlowSynced
  };
}

async function extractAllHistoricalPhoneProfiles() {
  const matrix = await loadHistoricoMatrix(false);
  const rawBlocks = splitMatrixIntoBlocks(matrix);
  const profileMap = new Map();

  for (const b of rawBlocks) {
    const { parsedRows, detectedMonth } = parseBlockRows(matrix, b);
    for (const r of parsedRows) {
      if (!r.phone) continue;
      const candidateMonth = detectedMonth || (r.vencimiento ? r.vencimiento.slice(0, 7) : '') || '';
      const existing = profileMap.get(r.phone);
      if (!existing) {
        profileMap.set(r.phone, {
          phone: r.phone,
          fullname: r.fullname || `Cliente ${r.phone}`,
          lastPlatform: r.streaming || '',
          lastSeenMonth: candidateMonth,
          email: r.correo || null,
          blockIndex: b.blockIndex
        });
      } else {
        const shouldReplacePlatform =
          (candidateMonth && (!existing.lastSeenMonth || candidateMonth >= existing.lastSeenMonth)) ||
          (!candidateMonth && !existing.lastSeenMonth && b.blockIndex >= existing.blockIndex);
        profileMap.set(r.phone, {
          phone: r.phone,
          fullname: (r.fullname && (!existing.fullname || existing.fullname.startsWith('Cliente '))) ? r.fullname : existing.fullname,
          lastPlatform: shouldReplacePlatform && r.streaming ? r.streaming : existing.lastPlatform,
          lastSeenMonth: candidateMonth && (!existing.lastSeenMonth || candidateMonth > existing.lastSeenMonth) ? candidateMonth : existing.lastSeenMonth,
          email: existing.email || r.correo || null,
          blockIndex: Math.max(existing.blockIndex, b.blockIndex)
        });
      }
    }
  }

  return Array.from(profileMap.values());
}

async function rescueAllHistoricalCustomers() {
  await ensureHistoricalRescueTables();
  const profiles = await extractAllHistoricalPhoneProfiles();

  let newlyInsertedCustomers = 0;
  for (const c of profiles) {
    const [res] = await pool.query(
      'INSERT IGNORE INTO customers (phone, fullname, email, notes) VALUES (?, ?, ?, ?)',
      [c.phone, c.fullname, c.email, `Rescatado de histórico (${c.lastPlatform || 'Historial'})`]
    );
    newlyInsertedCustomers += Number(res.affectedRows || 0);
  }

  return {
    success: true,
    totalUniquePhonesFound: profiles.length,
    newlyInsertedCustomers
  };
}

async function commitAllHistoricalBlocksAuto() {
  await ensureHistoricalRescueTables();
  const scan = await scanHistoricoBlocks(false);
  const blocks = (scan.blocks || []).slice().sort((a, b) => b.blockIndex - a.blockIndex);

  const earlyPrices = {
    NETFLIX: 10000,
    'NETFLIX EXTRA': 14000,
    YOUTUBE: 12000,
    'YOUTUBE OWNER': 10000,
    'STAR+': 8000,
    DISNEY: 9000,
    HBO: 7000,
    'HBO PLATINO': 9000,
    AMAZON: 7000,
    SPOTIFY: 8000,
    'SPOTIFY OWNER': 6000,
    PARAMOUNT: 6000,
    'CRUNCHY ROLL': 6000,
    CANVA: 6000,
    VIX: 6000,
    IPTV: 8000,
    'APPLE TV': 7000,
    'APPLE ONE': 18000,
    GPT: 16000
  };
  const midPrices = {
    NETFLIX: 12000,
    'NETFLIX EXTRA': 16000,
    YOUTUBE: 12000,
    'YOUTUBE OWNER': 10000,
    'STAR+': 9000,
    DISNEY: 12000,
    HBO: 8000,
    'HBO PLATINO': 10000,
    AMAZON: 8000,
    SPOTIFY: 9000,
    'SPOTIFY OWNER': 7000,
    PARAMOUNT: 7000,
    'CRUNCHY ROLL': 6000,
    CANVA: 7000,
    VIX: 6000,
    IPTV: 9000,
    GPT: 18000
  };

  // Calcular ratio promedio real de egresos/ingresos desde los bloques que SÍ tienen datos reales en Excel
  let sumRealInc = 0;
  let sumRealExp = 0;
  for (const b of blocks) {
    const inc = b.footerIncome > 0 ? b.footerIncome : (b.sumSheetIncome || 0);
    const exp = b.footerExpense > 0 ? b.footerExpense : (b.sumSheetExpense || 0);
    if (inc > 0 && exp > 0) {
      sumRealInc += inc;
      sumRealExp += exp;
    }
  }
  const realExpenseRatio = sumRealInc > 0 ? Math.min(0.85, Math.max(0.25, sumRealExp / sumRealInc)) : 0.5;

  let consolidatedBlocks = 0;
  let blocksWithRealFooter = 0;
  let blocksWithRealColumns = 0;
  let blocksWithEstimatedPrices = 0;
  let cashFlowMonthsSynced = 0;
  let totalInsertedRows = 0;
  let totalRescuedCustomers = 0;
  let totalEstimatedIncome = 0;
  let totalEstimatedExpense = 0;

  for (const b of blocks) {
    let periodMonth = b.detectedMonth || '';
    if (b.blockIndex === 21 && periodMonth === '2024-12') {
      periodMonth = '2024-10';
    }
    if (!/^\d{4}-\d{2}$/.test(periodMonth)) continue;

    const platformPrices = {};
    let estIncomeFallback = 0;
    for (const [plat, base] of Object.entries(b.suggestedPrices || {})) {
      let resolved = base;
      if (periodMonth <= '2024-06') {
        resolved = earlyPrices[plat] ?? base;
      } else if (periodMonth <= '2024-12') {
        resolved = midPrices[plat] ?? base;
      } else {
        resolved = plat === 'YOUTUBE' && periodMonth <= '2025-09' ? 12000 : base;
      }
      platformPrices[plat] = resolved;
      estIncomeFallback += Number(resolved || 0) * Number(b.platformCounts?.[plat] || 0);
    }

    const hasRealInc = b.footerIncome > 0 || b.sumSheetIncome > 0;
    const realIncVal = b.footerIncome > 0 ? b.footerIncome : b.sumSheetIncome;
    const realExpVal = b.footerExpense > 0
      ? b.footerExpense
      : (b.sumSheetExpense > 0 ? b.sumSheetExpense : Math.round((hasRealInc ? realIncVal : estIncomeFallback) * realExpenseRatio));

    const res = await commitHistoricoBlock({
      blockIndex: b.blockIndex,
      periodMonth,
      platformPrices,
      estimatedExpense: realExpVal,
      notes: hasRealInc
        ? 'Consolidación histórica con totales reales de Excel'
        : 'Consolidación automática histórica por época y ratio real',
      includeRowsWithoutPhone: true,
      useRealSheetTotals: true,
      syncCashFlow: true
    });

    consolidatedBlocks++;
    if (res.incomeSource === 'footer_table') blocksWithRealFooter++;
    else if (res.incomeSource === 'sheet_column') blocksWithRealColumns++;
    else blocksWithEstimatedPrices++;
    if (res.cashFlowSynced) cashFlowMonthsSynced++;

    totalInsertedRows += Number(res.insertedHistoryRows || 0);
    totalRescuedCustomers += Number(res.rescuedCustomers || 0);
    totalEstimatedIncome += Number(res.estimatedIncome || 0);
    totalEstimatedExpense += Number(res.estimatedExpense || 0);
  }

  return {
    success: true,
    consolidatedBlocks,
    blocksWithRealFooter,
    blocksWithRealColumns,
    blocksWithEstimatedPrices,
    cashFlowMonthsSynced,
    realExpenseRatio: Math.round(realExpenseRatio * 1000) / 10,
    totalInsertedRows,
    totalRescuedCustomers,
    totalEstimatedIncome,
    totalEstimatedExpense
  };
}

module.exports = {
  ensureHistoricalRescueTables,
  scanHistoricoBlocks,
  commitHistoricoBlock,
  commitAllHistoricalBlocksAuto,
  rescueAllHistoricalCustomers,
  extractAllHistoricalPhoneProfiles
};
