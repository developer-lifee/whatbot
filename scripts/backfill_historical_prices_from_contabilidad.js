/**
 * Reconstruye precios y costos unitarios históricos por plataforma desde las
 * tablas "Contabilidad Diaria" incrustadas en la hoja 'historico' de OneDrive
 * (historico_cache.json), cruzando contra los cupos activos de cada bloque.
 *
 * Uso:
 *   node scripts/backfill_historical_prices_from_contabilidad.js          # dry-run (solo lectura)
 *   node scripts/backfill_historical_prices_from_contabilidad.js --apply  # aplica en MariaDB
 */

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { pool } = require('../database');

const CACHE_PATH = path.join(__dirname, '..', 'historico_cache.json');

function colLettersToIndex(letters) {
  const s = String(letters || '').trim().toUpperCase();
  if (!/^[A-Z]+$/.test(s)) return -1;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    n = n * 26 + (s.charCodeAt(i) - 64);
  }
  return n - 1;
}

function parseColumnRange(rangeStr) {
  const m = String(rangeStr || '').trim().match(/^([A-Z]+)\.\.([A-Z]+)$/i);
  if (!m) return null;
  return { startCol: colLettersToIndex(m[1]), endCol: colLettersToIndex(m[2]) };
}

function normPlat(p) {
  return String(p || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .replace(/^PRIME(\s+VIDEO)?$/, 'AMAZON')
    .replace(/^AMAZON\s+PRIME$/, 'AMAZON')
    .replace(/^CRUNCHYROLL$/, 'CRUNCHY ROLL')
    .replace(/^YOUTUBE\s+PREMIUM$/, 'YOUTUBE')
    .replace(/^HBO\s+MAX$/, 'HBO')
    .replace(/^MAX$/, 'HBO')
    .replace(/^DISNEY\+?$/, 'DISNEY')
    .replace(/^STAR\s*\+$/, 'STAR+');
}

function daysInMonth(ym) {
  if (!/^\d{4}-\d{2}$/.test(String(ym || ''))) return 30;
  const [y, m] = String(ym).split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function maxUnitPriceForPlatform(plat) {
  const p = String(plat || '').toUpperCase();
  if (
    p.includes('NETFLIX') ||
    p.includes('APPLE ONE') ||
    p.includes('PLATZI') ||
    p.includes('GPT') ||
    p.includes('CLAUDE') ||
    p.includes('GEMINI')
  ) {
    return 60000;
  }
  return 22000;
}

async function ensurePlatformCostsColumn() {
  try {
    await pool.query('ALTER TABLE monthly_accounting_snapshots ADD COLUMN IF NOT EXISTS platform_costs_json JSON NULL');
  } catch {
    try {
      await pool.query('ALTER TABLE monthly_accounting_snapshots ADD COLUMN platform_costs_json JSON NULL');
    } catch {
      // Ya existe
    }
  }
}

async function main() {
  const shouldApply = process.argv.includes('--apply');

  if (!fs.existsSync(CACHE_PATH)) {
    throw new Error(`No existe ${CACHE_PATH}`);
  }

  const matrix = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
  const hdr = matrix[0] || [];

  const [snapshots] = await pool.query(
    `SELECT period_month, block_index, column_range, total_rows, estimated_income, estimated_expense,
            estimated_profit, platform_counts_json, platform_prices_json, notes
     FROM monthly_accounting_snapshots
     ORDER BY period_month ASC`
  );

  // Preparar rangos de columnas para mapeo exacto tabla -> snapshot
  const snapRanges = snapshots
    .map(s => {
      const r = parseColumnRange(s.column_range);
      if (!r) return null;
      return { snap: s, startCol: r.startCol, endCol: r.endCol };
    })
    .filter(Boolean);

  if (shouldApply) {
    await ensurePlatformCostsColumn();
  }

  // Encontrar todas las tablas "Contabilidad Diaria" y mapearlas al snapshot contenedor
  const mappedTables = [];
  for (let r = 1; r < matrix.length; r++) {
    const row = matrix[r] || [];
    for (let c = 0; c < row.length; c++) {
      const cell = String(row[c] ?? '').trim().toLowerCase();
      if (cell !== 'contabilidad diaria') continue;

      const owner = snapRanges.find(sr => c >= sr.startCol && c <= sr.endCol);
      if (!owner) continue;

      const platRows = [];
      let totalDailyInc = 0;
      let totalDailyEgr = 0;
      for (let rr = r + 2; rr < Math.min(matrix.length, r + 26); rr++) {
        const rawPlat = String((matrix[rr] || [])[c] ?? '').trim();
        if (!rawPlat) continue;
        if (rawPlat.toLowerCase().startsWith('total')) {
          const ti = Number((matrix[rr] || [])[c + 1]);
          const te = Number((matrix[rr] || [])[c + 3]);
          if (Number.isFinite(ti) && ti > 0) totalDailyInc = ti;
          if (Number.isFinite(te) && te > 0) totalDailyEgr = te;
          break;
        }
        const inc = Number((matrix[rr] || [])[c + 1]);
        const egr = Number((matrix[rr] || [])[c + 3]);
        if (Number.isFinite(inc) && inc > 0) {
          platRows.push({
            plat: normPlat(rawPlat),
            dailyInc: inc,
            dailyEgr: Number.isFinite(egr) && egr >= 0 ? egr : 0
          });
        }
      }

      if (totalDailyInc === 0 && platRows.length > 0) {
        totalDailyInc = platRows.reduce((a, b) => a + b.dailyInc, 0);
        totalDailyEgr = platRows.reduce((a, b) => a + b.dailyEgr, 0);
      }

      if (totalDailyInc < 10000 || platRows.length < 3) continue;

      // Contar cupos activos reales en el mismo bloque [startCol..endCol] antes de la tabla
      const counts = {};
      for (let rr = 1; rr < Math.min(r, matrix.length); rr++) {
        const bRow = matrix[rr] || [];
        const pRaw = String(bRow[owner.startCol] ?? '').trim();
        if (!pRaw) continue;
        const p = normPlat(pRaw);
        if (!p || p === 'STREAMING' || p.startsWith('TOTAL') || p.includes('CONTABILIDAD')) continue;
        const nameTxt = [
          bRow[owner.startCol + 1],
          bRow[owner.startCol + 2],
          bRow[owner.startCol + 3],
          bRow[owner.startCol + 4]
        ]
          .map(x => String(x ?? '').trim())
          .join(' ');
        if (!nameTxt || nameTxt.toLowerCase() === 'libre') continue;
        counts[p] = (counts[p] || 0) + 1;
      }

      mappedTables.push({
        snap: owner.snap,
        col: c,
        row: r + 1,
        range: owner.snap.column_range,
        totalDailyInc,
        totalDailyEgr,
        platRows,
        counts
      });
    }
  }

  // Deduplicar si un snapshot tiene más de una tabla (elegir la de mayor totalDailyInc)
  const bestByMonth = new Map();
  for (const t of mappedTables) {
    const m = t.snap.period_month;
    const prev = bestByMonth.get(m);
    if (!prev || t.totalDailyInc > prev.totalDailyInc) {
      bestByMonth.set(m, t);
    }
  }

  const ordered = Array.from(bestByMonth.values()).sort((a, b) =>
    a.snap.period_month.localeCompare(b.snap.period_month)
  );

  console.log(`\n=== RECONSTRUCCIÓN INVERSA (${shouldApply ? 'APPLY' : 'DRY-RUN'}) ===`);
  console.log(`Snapshots totales: ${snapshots.length} | Tablas válidas mapeadas: ${mappedTables.length} | Meses únicos: ${ordered.length}\n`);

  if (ordered.length <= 10) {
    console.warn(`ADVERTENCIA: solo se mapearon ${ordered.length} meses. Verifica si column_range coincide con historico_cache.json.`);
  }

  let monthsUpdated = 0;
  let totalsUpdated = 0;
  let totalHistRowsUpdated = 0;
  let totalPlatPairs = 0;
  let totalOutliersSkipped = 0;

  for (const entry of ordered) {
    const { snap, totalDailyInc, totalDailyEgr, platRows, counts } = entry;
    const ym = snap.period_month;
    const dim = daysInMonth(ym);
    const mesInc = Math.round(totalDailyInc * dim);
    const mesEgr = Math.round(totalDailyEgr * dim);

    let existingPrices = {};
    try {
      existingPrices = typeof snap.platform_prices_json === 'string'
        ? JSON.parse(snap.platform_prices_json || '{}')
        : (snap.platform_prices_json || {});
    } catch {
      existingPrices = {};
    }

    const nextPrices = { ...existingPrices };
    const reconstructedCosts = {};
    let acceptedPlats = 0;

    for (const pr of platRows) {
      const slots = counts[pr.plat] || 0;
      if (slots < 2) continue;
      const incM = pr.dailyInc * dim;
      const egrM = pr.dailyEgr * dim;
      const unitPrice = Math.round(incM / slots);
      const unitCost = Math.round(egrM / slots);
      const maxPrice = maxUnitPriceForPlatform(pr.plat);

      if (unitPrice < 2500 || unitPrice > maxPrice || unitCost < 0 || unitCost > 55000) {
        totalOutliersSkipped++;
        continue;
      }

      nextPrices[pr.plat] = unitPrice;
      reconstructedCosts[pr.plat] = unitCost;
      acceptedPlats++;
      totalPlatPairs++;
    }

    if (acceptedPlats === 0) continue;

    const currentEstInc = Math.round(Number(snap.estimated_income || 0));
    const currentEstExp = Math.round(Number(snap.estimated_expense || 0));
    const isApprox = String(snap.notes || '').toLowerCase().includes('aproximado') ||
      String(snap.notes || '').toLowerCase().includes('por época') ||
      String(snap.notes || '').toLowerCase().includes('por epoca');
    const isCompleteTable = mesInc >= currentEstInc * 0.55 && mesEgr > 0;
    const shouldUpdateTotals = isApprox && isCompleteTable;

    const nextInc = shouldUpdateTotals ? mesInc : currentEstInc;
    const nextExp = shouldUpdateTotals ? mesEgr : currentEstExp;
    const nextProfit = nextInc - nextExp;

    const marker = 'Precios/costos reconstruidos desde Contabilidad Diaria';
    const baseNotes = String(snap.notes || '').trim();
    const nextNotes = baseNotes.includes(marker)
      ? baseNotes
      : (baseNotes ? `${baseNotes} · ${marker}` : marker);

    let monthHistUpdated = 0;
    if (shouldApply) {
      await pool.query(
        `UPDATE monthly_accounting_snapshots
         SET platform_prices_json = ?,
             platform_costs_json = ?,
             estimated_income = ?,
             estimated_expense = ?,
             estimated_profit = ?,
             notes = ?
         WHERE period_month = ?`,
        [
          JSON.stringify(nextPrices),
          JSON.stringify(reconstructedCosts),
          nextInc,
          nextExp,
          nextProfit,
          nextNotes.slice(0, 500),
          ym
        ]
      );

      for (const plat of Object.keys(reconstructedCosts)) {
        const priceToSet = nextPrices[plat];
        if (!priceToSet) continue;
        const [uRes] = await pool.query(
          `UPDATE excel_historical_records
           SET amount_paid = ?
           WHERE fecha_corte = ?
             AND UPPER(TRIM(streaming_platform)) = ?`,
          [priceToSet, ym, plat]
        );
        monthHistUpdated += Number(uRes.affectedRows || 0);
      }
      totalHistRowsUpdated += monthHistUpdated;
    }

    monthsUpdated++;
    if (shouldUpdateTotals) totalsUpdated++;

    console.log(
      `  ${ym} (${snap.column_range.padEnd(7)}): plats=${String(acceptedPlats).padStart(2)} | ` +
      `totales=${shouldUpdateTotals ? `ACTUALIZADO $${currentEstInc.toLocaleString('es-CO')} -> $${nextInc.toLocaleString('es-CO')}` : `conservado ($${currentEstInc.toLocaleString('es-CO')}, tabla=$${mesInc.toLocaleString('es-CO')})`}` +
      `${shouldApply ? ` | hist_rows=${monthHistUpdated}` : ''}`
    );
  }

  console.log('\n=== RESUMEN ===');
  console.log({
    mode: shouldApply ? 'APPLY' : 'DRY-RUN',
    monthsUpdated,
    totalsUpdated,
    totalPlatPairs,
    totalOutliersSkipped,
    totalHistRowsUpdated
  });

  await pool.end();
}

main().catch(err => {
  console.error('FATAL:', err.message);
  process.exit(1);
});
