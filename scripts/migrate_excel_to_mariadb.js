const { pool } = require('../database');
const { fetchDirectFromGraph, sanitizeCustomersList } = require('../apiService');
const { syncExcelRowsToMariaDb, getAllInventorySlots } = require('../services/inventoryDbService');

async function run() {
  console.log('🚀 Iniciando corte y migración Excel Online -> MariaDB (inventory_slots)...');
  let rawRows = await fetchDirectFromGraph();
  rawRows = sanitizeCustomersList(rawRows || []);
  console.log(`📥 Filas leídas en vivo desde Excel Online: ${rawRows.length}`);

  const { upserted, maxRowNum } = await syncExcelRowsToMariaDb(rawRows);
  console.log(`✅ Filas migradas/actualizadas en MariaDB inventory_slots: ${upserted} (max row_number: ${maxRowNum})`);

  const dbRows = await getAllInventorySlots();
  const claudeCounts = {};
  dbRows.filter(r => String(r.Streaming || '').toUpperCase().includes('CLAUDE')).forEach(r => {
    const k = String(r.Streaming).trim();
    claudeCounts[k] = (claudeCounts[k] || 0) + 1;
  });

  console.log(`🔍 Verificación MariaDB: ${dbRows.length} filas totales.`);
  console.log(`🔍 Conteo Claude en MariaDB:`, JSON.stringify(claudeCounts));
  console.log(`🔍 Muestra fila #2:`, JSON.stringify(dbRows[0]));
  await pool.end();
  process.exit(0);
}

run().catch(err => {
  console.error('❌ Error en migración Excel -> MariaDB:', err);
  process.exit(1);
});
