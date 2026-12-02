const fs = require('fs');
const path = require('path');
const { pool } = require('../database');

const LEGACY_PAGOS_TAG = 'Migración Excel HISTORIAL PAGOS';
const LEGACY_HORAS_PREFIX = 'Migración Excel HORAS - ';

const MONTH_NAMES = {
  enero: 1,
  febrero: 2,
  marzo: 3,
  abril: 4,
  mayo: 5,
  junio: 6,
  julio: 7,
  agosto: 8,
  septiembre: 9,
  setiembre: 9,
  octubre: 10,
  noviembre: 11,
  diciembre: 12
};

async function getAccessToken() {
  const tokenPath = path.join(__dirname, '..', 'ms_graph_token.json');
  const td = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
  const tr = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: td.client_id || 'dd590625-bd57-487f-94c9-c8fb4c44ebfb',
      grant_type: 'refresh_token',
      refresh_token: td.refresh_token,
      scope: 'Files.Read Files.Read.All Files.ReadWrite.All offline_access'
    })
  });
  const tj = await tr.json();
  if (!tj.access_token) {
    throw new Error(`No se pudo obtener token Graph: ${JSON.stringify(tj)}`);
  }
  if (tj.refresh_token) {
    td.refresh_token = tj.refresh_token;
    fs.writeFileSync(tokenPath, JSON.stringify(td, null, 2));
  }
  return tj.access_token;
}

async function fetchWorksheetValues(token, sheetName) {
  const url = `https://graph.microsoft.com/v1.0/me/drive/root:/Documentos/neflis_negro.xlsx:/workbook/worksheets('${encodeURIComponent(sheetName)}')/usedRange?%24select=values`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(`Error leyendo hoja ${sheetName}: ${JSON.stringify(json)}`);
  }
  return json.values || [];
}

function excelSerialToIsoDate(val) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number' && val >= 44000 && val <= 48000) {
    const d = new Date((val - 25569) * 86400 * 1000);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  }
  const str = String(val).trim();
  if (/^\d{5}(\.\d+)?$/.test(str)) {
    const n = parseFloat(str);
    if (n >= 44000 && n <= 48000) {
      const d = new Date((n - 25569) * 86400 * 1000);
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    }
  }
  return null;
}

function addDaysIso(isoDate, days = 30) {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function parseCurrency(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? Math.round(val) : 0;
  let str = String(val || '').trim();
  if (!str || str.startsWith('#')) return 0;
  str = str.replace(/\$/g, '').replace(/\s+/g, '');
  str = str.replace(/[,.]00$/, '');
  const digits = str.replace(/[^\d]/g, '');
  const n = parseInt(digits, 10);
  return Number.isFinite(n) ? n : 0;
}

function detectPaymentPlatform(desc) {
  const s = String(desc || '').toUpperCase();
  if (s.includes('NETFLIX')) return 'NETFLIX';
  if (s.includes('SPOTIFY')) return 'SPOTIFY';
  if (s.includes('DISNEY')) return 'DISNEY';
  if (s.includes('YOUTUBE')) return 'YOUTUBE';
  if (s.includes('HBO') || s.includes('MAX')) return 'HBO';
  if (s.includes('PARAMOUNT')) return 'PARAMOUNT';
  if (s.includes('CRUNCHY')) return 'CRUNCHY ROLL';
  if (s.includes('APPLE')) return 'APPLE ONE';
  if (s.includes('GPT') || s.includes('CHATGPT')) return 'GPT';
  if (s.includes('GEMINI')) return 'GEMINI';
  if (s.includes('PLATZI')) return 'PLATZI';
  if (s.includes('IPTV')) return 'IPTV';
  if (s.includes('XBOX')) return 'XBOX';
  if (s.includes('RAPPI')) return 'RAPPI';
  if (/\bNET\b/.test(s)) return 'NET';
  return 'OTROS';
}

function extractEmail(text) {
  const m = String(text || '').match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  return m ? m[0].toLowerCase() : 'historico@excel.local';
}

function detectProvider(text) {
  const s = String(text || '').toLowerCase();
  if (s.includes('alkosto')) return 'Alkosto';
  if (/\bnet\b/.test(s) || s.includes('spotifybe')) return 'Net';
  return 'Directo';
}

async function migrateHistorialPagos(rows) {
  const records = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] || [];
    // Left table (cols 0..3): Pagos, Fecha, Valor, Metodo/Nota
    const leftDesc = String(row[0] || '').trim();
    const leftDate = excelSerialToIsoDate(row[1]);
    const leftAmt = parseCurrency(row[2]);
    const leftNote = String(row[3] || '').trim();
    if (leftDesc && leftDate && leftAmt > 0 && leftDesc.toLowerCase() !== 'pagos') {
      records.push({
        platform: detectPaymentPlatform(leftDesc),
        account_email: extractEmail(leftDesc),
        provider: detectProvider(leftDesc),
        payment_method: leftNote || 'N/A',
        amount_paid: leftAmt,
        renewal_date: leftDate,
        expiration_date: addDaysIso(leftDate, 30),
        notes: `${leftDesc}${leftNote ? ` | ${leftNote}` : ''} (Fila #${i + 1})`
      });
    }

    // Right table (cols 11..13): Caja menor (fecha, descripcion, valor)
    const rightDate = excelSerialToIsoDate(row[11]);
    const rightDesc = String(row[12] || '').trim();
    const rightAmt = parseCurrency(row[13]);
    if (rightDesc && rightDate && rightAmt > 0 && rightDesc.toLowerCase() !== 'descripcion') {
      records.push({
        platform: detectPaymentPlatform(rightDesc),
        account_email: extractEmail(rightDesc),
        provider: detectProvider(rightDesc),
        payment_method: 'Caja menor',
        amount_paid: rightAmt,
        renewal_date: rightDate,
        expiration_date: addDaysIso(rightDate, 30),
        notes: `[Caja menor] ${rightDesc} (Fila #${i + 1})`
      });
    }
  }

  await pool.query('DELETE FROM account_renewals WHERE registered_by = ?', [LEGACY_PAGOS_TAG]);

  for (const r of records) {
    await pool.query(
      `INSERT INTO account_renewals
       (platform, account_email, provider, payment_method, amount_paid, renewal_date, expiration_date, duration_days, profile_slots, notes, registered_by, sync_to_cash_flow)
       VALUES (?, ?, ?, ?, ?, ?, ?, 30, 5, ?, ?, 0)`,
      [
        r.platform,
        r.account_email,
        r.provider,
        r.payment_method,
        r.amount_paid,
        r.renewal_date,
        r.expiration_date,
        r.notes,
        LEGACY_PAGOS_TAG
      ]
    );
  }
  return records;
}

function parseFreeTextHours(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) && val > 0 && val < 300 ? val : 0;
  }
  const s = String(val || '').trim().toLowerCase();
  if (!s || s.startsWith('#')) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = parseFloat(s);
    return Number.isFinite(n) && n > 0 && n < 300 ? n : 0;
  }
  const m = s.match(/(\d+(?:[.,]\d+)?)\s*horas?(?:\s*y\s*media)?/i);
  if (m) {
    let base = parseFloat(m[1].replace(',', '.'));
    if (s.includes('media')) base += 0.5;
    return Number.isFinite(base) ? base : 0;
  }
  return 0;
}

function slugifyName(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function titleCase(name) {
  const s = String(name || '').trim();
  if (!s) return '';
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

function detectMonthHeader(row, rowIdx) {
  const nonEmpty = (row || []).map((v, idx) => [idx, v]).filter(([, v]) => v !== '' && v !== null && v !== undefined);
  if (nonEmpty.length === 0) return null;
  for (const [idx, v] of nonEmpty) {
    if (typeof v !== 'string') continue;
    const raw = v.trim();
    const low = raw.toLowerCase();
    if (low.includes('correccion') || low.includes('cambio') || low.includes('entre temprano')) continue;
    if (nonEmpty.length > 4 && idx !== 23) continue;
    for (const [mName, mNum] of Object.entries(MONTH_NAMES)) {
      if (low.startsWith(mName)) {
        return { label: raw, monthNum: mNum };
      }
    }
  }
  // Sub-headers without text label in Q4 2025 (R98 starts day 31..30 = Nov, R105 starts day 1..31 = Dec)
  if (rowIdx === 97 && String(row[0] || '').trim().toLowerCase() === 'dias' && Number(row[1]) === 31) {
    return { label: 'NOVIEMBRE', monthNum: 11, isSubHeader: true };
  }
  if (rowIdx === 104 && String(row[0] || '').trim().toLowerCase() === 'dias' && Number(row[1]) === 1 && Number(row[61]) === 31) {
    return { label: 'DICIEMBRE', monthNum: 12, isSubHeader: true };
  }
  return null;
}

function getMonthBounds(payrollMonth, label) {
  const [y, m] = payrollMonth.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const upper = String(label || '').toUpperCase();
  if (upper.includes('Q1')) {
    return { startDate: `${payrollMonth}-01`, endDate: `${payrollMonth}-15` };
  }
  if (upper.includes('Q2')) {
    return { startDate: `${payrollMonth}-16`, endDate: `${payrollMonth}-${String(lastDay).padStart(2, '0')}` };
  }
  return { startDate: `${payrollMonth}-01`, endDate: `${payrollMonth}-${String(lastDay).padStart(2, '0')}` };
}

function parseHorasBlocks(rows) {
  const entries = [];
  let currentYear = 2025;
  let lastMonthNum = null;
  let currentLabel = 'JULIO';
  let currentMonthNum = 7;

  const isFreeTextBlock = (rowIdx) => rowIdx < 16;

  let seenSept = false;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] || [];
    const hdr = detectMonthHeader(row, i);
    if (hdr) {
      let resolvedMonthNum = hdr.monthNum;
      let resolvedLabel = hdr.label;
      if (resolvedMonthNum === 9) {
        if (!seenSept) {
          seenSept = true;
        } else {
          // Segundo bloque etiquetado "SEPTIEMBRE" (R83, días 30, 1..30) corresponde a Octubre 2025
          resolvedMonthNum = 10;
          resolvedLabel = 'OCTUBRE';
        }
      }
      if (lastMonthNum !== null && resolvedMonthNum < lastMonthNum) {
        currentYear += 1;
      }
      lastMonthNum = resolvedMonthNum;
      currentMonthNum = resolvedMonthNum;
      currentLabel = resolvedLabel;
      if (!hdr.isSubHeader) continue;
    }

    const c0 = String(row[0] || '').trim();
    if (!c0) continue;
    const c0Low = c0.toLowerCase();
    if (c0Low === 'dias' || c0Low.startsWith('entrada y salida')) continue;

    const payrollMonth = `${currentYear}-${String(currentMonthNum).padStart(2, '0')}`;
    const { startDate, endDate } = getMonthBounds(payrollMonth, currentLabel);

    if (isFreeTextBlock(i)) {
      // Block 1 (julio free-text): sum daily free-text hours across cols 1..20 or col 7 total
      let sumHours = 0;
      for (let c = 1; c < Math.min(row.length, 24); c++) {
        if (c === 7) continue;
        sumHours += parseFreeTextHours(row[c]);
      }
      const col7Total = typeof row[7] === 'number' && Number.isFinite(row[7]) ? row[7] : 0;
      const finalHours = Math.round((sumHours > 0 ? sumHours : col7Total) * 100) / 100;
      if (finalHours > 0) {
        entries.push({
          employeeRaw: c0,
          payrollMonth,
          periodLabel: `${LEGACY_HORAS_PREFIX}${currentLabel} ${currentYear} (texto normalizado)`,
          startDate,
          endDate,
          totalHours: finalHours,
          totalPayment: Math.round(finalHours * 8333),
          bonusAmount: 0,
          advancesAmount: 0,
          hourlyRate: 8333
        });
      }
      continue;
    }

    // Structured 4-row sub-block (i .. i+3): inspect labels & values in sub-block
    let totalHours = 0;
    let totalPayment = 0;
    let bonusAmount = 0;
    let advancesAmount = 0;

    // Look for "menos adelantos" on row i-1 (sometimes placed on the "dias" header row)
    if (i > 0 && Array.isArray(rows[i - 1])) {
      const prevRow = rows[i - 1];
      for (let c = 0; c < prevRow.length; c++) {
        const lbl = String(prevRow[c] || '').trim().toLowerCase();
        if (lbl.includes('menos adelantos')) {
          const valRight = Number(prevRow[c + 1]);
          if (Number.isFinite(valRight) && valRight > 0) advancesAmount = valRight;
        }
      }
    }

    for (let rOff = 0; rOff <= 3 && (i + rOff) < rows.length; rOff++) {
      const subRow = rows[i + rOff] || [];
      if (rOff > 0) {
        const subC0 = String(subRow[0] || '').trim().toLowerCase();
        if (subC0 && !subC0.startsWith('entrada y salida')) break;
      }

      for (let c = 0; c < subRow.length; c++) {
        const cell = String(subRow[c] || '').trim().toLowerCase();
        if (!cell) continue;
        if (cell.includes('total horas')) {
          const vBelow = Number((rows[i + rOff + 1] || [])[c]);
          if (Number.isFinite(vBelow) && vBelow >= 0) totalHours = vBelow;
        } else if (cell.includes('total ganancias')) {
          const vBelow = Number((rows[i + rOff + 1] || [])[c]);
          if (Number.isFinite(vBelow) && vBelow >= 0) totalPayment = vBelow;
        } else if (cell.includes('bonificacion')) {
          const vRight = Number(subRow[c + 1]);
          const vBelow = Number((rows[i + rOff + 1] || [])[c]);
          if (Number.isFinite(vRight) && vRight > 0) bonusAmount = vRight;
          else if (Number.isFinite(vBelow) && vBelow > 0) bonusAmount = vBelow;
        } else if (cell.includes('menos adelantos')) {
          const vRight = Number(subRow[c + 1]);
          const vBelow = Number((rows[i + rOff + 1] || [])[c]);
          if (Number.isFinite(vRight) && vRight > 0) advancesAmount = vRight;
          else if (Number.isFinite(vBelow) && vBelow > 0) advancesAmount = vBelow;
        }
      }
    }

    // Fallback: sum numeric daily hours directly from row[1..] if Total horas column was absent
    if (totalHours === 0) {
      let fallbackSum = 0;
      for (let c = 1; c < Math.min(row.length, 61); c++) {
        const val = row[c];
        if (typeof val === 'number' && Number.isFinite(val) && val > 0 && val <= 24) {
          fallbackSum += val;
        }
      }
      if (fallbackSum > 0) totalHours = Math.round(fallbackSum * 100) / 100;
    }

    if (totalHours > 0 || totalPayment > 0) {
      const cleanHours = Math.round(totalHours * 100) / 100;
      const cleanPayment = Math.round(totalPayment > 0 ? totalPayment : cleanHours * 8333);
      const computedRate = cleanHours > 0 ? Math.round((cleanPayment / cleanHours) * 100) / 100 : 8333;
      entries.push({
        employeeRaw: c0,
        payrollMonth,
        periodLabel: `${LEGACY_HORAS_PREFIX}${currentLabel} ${currentYear}`,
        startDate,
        endDate,
        totalHours: cleanHours,
        totalPayment: cleanPayment,
        bonusAmount: Math.round(bonusAmount),
        advancesAmount: Math.round(advancesAmount),
        hourlyRate: computedRate
      });
    }
  }

  return entries;
}

async function resolveOrCreateAgentId(employeeRaw) {
  const slug = slugifyName(employeeRaw);
  const [agents] = await pool.query('SELECT id, username, fullname FROM agents');

  const exactAliases = {
    melisa: 'melissa',
    melissa: 'melissa',
    esteban: 'esteban',
    camilo: 'camilo',
    esclepiades: 'esclepiades',
    carol: 'carol'
  };
  const alias = exactAliases[slug] || slug;

  const found = agents.find(a => {
    const f = slugifyName(a.fullname);
    const u = slugifyName(a.username);
    return f === alias || u === alias || f.includes(alias) || alias.includes(f);
  });
  if (found) return { agentId: found.id, created: false, fullname: found.fullname };

  const username = `legacy_${slug}`;
  const email = `${username}@sheerit.local`;
  const fullname = titleCase(employeeRaw);
  const [ins] = await pool.query(
    `INSERT INTO agents (username, fullname, email, role, status, max_weekly_hours, exclude_from_payroll)
     VALUES (?, ?, ?, 'agent', 'inactive', 40.00, 1)`,
    [username, fullname, email]
  );
  return { agentId: ins.insertId, created: true, fullname };
}

async function migrateHoras(rows) {
  const entries = parseHorasBlocks(rows);
  try {
    await pool.query('ALTER TABLE monthly_payroll ADD INDEX idx_mp_agent (agent_id)');
  } catch (_) {}
  try {
    await pool.query('ALTER TABLE monthly_payroll DROP INDEX unique_agent_month');
  } catch (_) {}
  await pool.query('DELETE FROM monthly_payroll WHERE period_label LIKE ?', [`${LEGACY_HORAS_PREFIX}%`]);

  const createdAgents = [];
  for (const e of entries) {
    const resolved = await resolveOrCreateAgentId(e.employeeRaw);
    if (resolved.created) createdAgents.push({ id: resolved.agentId, fullname: resolved.fullname });

    const totalBonuses = Math.round(e.bonusAmount - e.advancesAmount);
    await pool.query(
      `INSERT INTO monthly_payroll
       (agent_id, payroll_month, start_date, end_date, total_hours, trial_hours, normal_hours, hourly_rate, total_bonuses, total_payment, period_label, status)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'paid')`,
      [
        resolved.agentId,
        e.payrollMonth,
        e.startDate,
        e.endDate,
        e.totalHours,
        e.totalHours,
        e.hourlyRate,
        totalBonuses,
        e.totalPayment,
        e.periodLabel
      ]
    );
  }

  return { entriesCount: entries.length, createdAgents, entries };
}

async function run() {
  console.log('🚀 Conectando a OneDrive para leer HISTORIAL PAGOS y HORAS...');
  const token = await getAccessToken();

  const pagosRows = await fetchWorksheetValues(token, 'HISTORIAL PAGOS');
  const migratedPagos = await migrateHistorialPagos(pagosRows);
  console.log(`✅ HISTORIAL PAGOS migrado a account_renewals: ${migratedPagos.length} registros.`);

  const horasRows = await fetchWorksheetValues(token, 'HORAS');
  const migratedHoras = await migrateHoras(horasRows);
  console.log(`✅ HORAS migrado a monthly_payroll: ${migratedHoras.entriesCount} registros.`);
  console.log(`👥 Ex-empleados creados en agents (inactive, exclude_from_payroll=1):`, JSON.stringify(migratedHoras.createdAgents));

  await pool.end();
  process.exit(0);
}

run().catch(err => {
  console.error('❌ Error migrando HORAS y HISTORIAL PAGOS:', err);
  process.exit(1);
});
