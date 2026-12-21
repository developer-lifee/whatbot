const { pool } = require('../database');

let tableReady = false;

function normalizeDigits(val) {
  const d = String(val || '').replace(/\D/g, '');
  if (!d) return '';
  return d.length === 10 && d.startsWith('3') ? `57${d}` : d;
}

function isRowFree(row) {
  const wa = String(row.whatsapp || row.numero || '').trim();
  const nombre = String(row.Nombre || '').trim().toLowerCase();
  return (!wa || wa === '0') && (!nombre || nombre === 'libre' || nombre === 'disponible' || nombre === 'vacio');
}

function normalizeDateField(val) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number' && val > 20000 && val < 80000) {
    const dt = new Date(Math.round((val - 25569) * 86400 * 1000));
    return dt.toISOString().slice(0, 10);
  }
  return String(val).trim().slice(0, 40) || null;
}

async function ensureActiveMatrixTable() {
  if (tableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS excel_active_matrix (
      excel_row_num INT NOT NULL PRIMARY KEY,
      streaming VARCHAR(120) NULL,
      nombre VARCHAR(160) NULL,
      apellido VARCHAR(160) NULL,
      whatsapp VARCHAR(100) NULL,
      numero VARCHAR(100) NULL,
      phone_normalized VARCHAR(40) NULL,
      correo VARCHAR(255) NULL,
      contrasena VARCHAR(255) NULL,
      vencimiento VARCHAR(40) NULL,
      metodo_de_pago VARCHAR(255) NULL,
      customer_mail VARCHAR(255) NULL,
      operador VARCHAR(100) NULL,
      pin_perfil VARCHAR(100) NULL,
      deben VARCHAR(80) NULL,
      columna4 VARCHAR(80) NULL,
      observaciones TEXT NULL,
      is_free TINYINT(1) NOT NULL DEFAULT 0,
      raw_json LONGTEXT NULL,
      synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_streaming (streaming),
      INDEX idx_phone_norm (phone_normalized),
      INDEX idx_correo (correo),
      INDEX idx_is_free (is_free)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  tableReady = true;
}

/**
 * Sincroniza un snapshot de filas de Excel (OneDrive / excel_cache.json) hacia la tabla sombra excel_active_matrix.
 * Fase 1: solo lectura/espejo unidireccional (NO modifica el tráfico vivo).
 */
async function syncRowsToActiveMatrix(rows = []) {
  await ensureActiveMatrixTable();
  const validRows = (Array.isArray(rows) ? rows : []).filter(r => {
    const rn = Number(r?.rowNumber || r?._rowNumber);
    return Number.isFinite(rn) && rn > 0;
  });

  if (validRows.length === 0) {
    return { synced: 0, deleted: 0 };
  }

  const sql = `
    INSERT INTO excel_active_matrix (
      excel_row_num, streaming, nombre, apellido, whatsapp, numero, phone_normalized,
      correo, contrasena, vencimiento, metodo_de_pago, customer_mail, operador,
      pin_perfil, deben, columna4, observaciones, is_free, raw_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      streaming = VALUES(streaming),
      nombre = VALUES(nombre),
      apellido = VALUES(apellido),
      whatsapp = VALUES(whatsapp),
      numero = VALUES(numero),
      phone_normalized = VALUES(phone_normalized),
      correo = VALUES(correo),
      contrasena = VALUES(contrasena),
      vencimiento = VALUES(vencimiento),
      metodo_de_pago = VALUES(metodo_de_pago),
      customer_mail = VALUES(customer_mail),
      operador = VALUES(operador),
      pin_perfil = VALUES(pin_perfil),
      deben = VALUES(deben),
      columna4 = VALUES(columna4),
      observaciones = VALUES(observaciones),
      is_free = VALUES(is_free),
      raw_json = VALUES(raw_json),
      synced_at = NOW()
  `;

  const activeRowNumbers = [];
  let synced = 0;

  for (const r of validRows) {
    const rn = Number(r.rowNumber || r._rowNumber);
    activeRowNumbers.push(rn);
    const wa = r.whatsapp != null ? String(r.whatsapp).trim() : '';
    const num = r.numero != null ? String(r.numero).trim() : '';
    const phoneNorm = normalizeDigits(wa || num) || null;
    const freeFlag = isRowFree(r) ? 1 : 0;

    await pool.query(sql, [
      rn,
      r.Streaming != null ? String(r.Streaming).trim().slice(0, 120) : null,
      r.Nombre != null ? String(r.Nombre).trim().slice(0, 160) : null,
      r.apellido != null ? String(r.apellido).trim().slice(0, 160) : null,
      wa.slice(0, 100) || null,
      num.slice(0, 100) || null,
      phoneNorm ? phoneNorm.slice(0, 40) : null,
      r.correo != null ? String(r.correo).trim().slice(0, 255) : null,
      r['contraseña'] != null ? String(r['contraseña']).slice(0, 255) : null,
      normalizeDateField(r.vencimiento),
      r['Metodo de pago'] != null ? String(r['Metodo de pago']).trim().slice(0, 255) : null,
      r['customer mail'] != null ? String(r['customer mail']).trim().slice(0, 255) : null,
      (r['operador '] ?? r.operador) != null ? String(r['operador '] ?? r.operador).trim().slice(0, 100) : null,
      r['Pin perfil'] != null ? String(r['Pin perfil']).trim().slice(0, 100) : null,
      normalizeDateField(r.deben),
      normalizeDateField(r.Columna4),
      r.observaciones != null ? String(r.observaciones) : null,
      freeFlag,
      JSON.stringify(r)
    ]);
    synced++;
  }

  let deleted = 0;
  if (activeRowNumbers.length > 0) {
    const [delRes] = await pool.query(
      'DELETE FROM excel_active_matrix WHERE excel_row_num NOT IN (?)',
      [activeRowNumbers]
    );
    deleted = Number(delRes?.affectedRows || 0);
  }

  return { synced, deleted };
}

async function getParityReport(excelRows = []) {
  await ensureActiveMatrixTable();
  const validExcel = (Array.isArray(excelRows) ? excelRows : []).filter(r => Number(r?.rowNumber || r?._rowNumber) > 0);
  const excelFree = validExcel.filter(isRowFree).length;
  const [[dbStats]] = await pool.query(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN is_free = 1 THEN 1 ELSE 0 END) AS free_count,
      SUM(CASE WHEN is_free = 0 THEN 1 ELSE 0 END) AS occupied_count,
      MAX(synced_at) AS last_synced_at
    FROM excel_active_matrix
  `);

  return {
    excelTotal: validExcel.length,
    excelFree,
    excelOccupied: validExcel.length - excelFree,
    dbTotal: Number(dbStats?.total || 0),
    dbFree: Number(dbStats?.free_count || 0),
    dbOccupied: Number(dbStats?.occupied_count || 0),
    inSync: validExcel.length === Number(dbStats?.total || 0) && excelFree === Number(dbStats?.free_count || 0),
    lastSyncedAt: dbStats?.last_synced_at || null
  };
}

/**
 * Fase 2 (Escritura dual): upsert rápido de una sola fila modificada en excel_active_matrix.
 */
async function upsertRowToActiveMatrix(row) {
  const rn = Number(row?.rowNumber || row?._rowNumber);
  if (!Number.isFinite(rn) || rn <= 0) return { upserted: false };
  await ensureActiveMatrixTable();
  const wa = row.whatsapp != null ? String(row.whatsapp).trim() : '';
  const num = row.numero != null ? String(row.numero).trim() : '';
  const phoneNorm = normalizeDigits(wa || num) || null;
  const freeFlag = isRowFree(row) ? 1 : 0;

  await pool.query(
    `INSERT INTO excel_active_matrix (
       excel_row_num, streaming, nombre, apellido, whatsapp, numero, phone_normalized,
       correo, contrasena, vencimiento, metodo_de_pago, customer_mail, operador,
       pin_perfil, deben, columna4, observaciones, is_free, raw_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       streaming = VALUES(streaming),
       nombre = VALUES(nombre),
       apellido = VALUES(apellido),
       whatsapp = VALUES(whatsapp),
       numero = VALUES(numero),
       phone_normalized = VALUES(phone_normalized),
       correo = VALUES(correo),
       contrasena = VALUES(contrasena),
       vencimiento = VALUES(vencimiento),
       metodo_de_pago = VALUES(metodo_de_pago),
       customer_mail = VALUES(customer_mail),
       operador = VALUES(operador),
       pin_perfil = VALUES(pin_perfil),
       deben = VALUES(deben),
       columna4 = VALUES(columna4),
       observaciones = VALUES(observaciones),
       is_free = VALUES(is_free),
       raw_json = VALUES(raw_json),
       synced_at = NOW()`,
    [
      rn,
      row.Streaming != null ? String(row.Streaming).trim().slice(0, 120) : null,
      row.Nombre != null ? String(row.Nombre).trim().slice(0, 160) : null,
      row.apellido != null ? String(row.apellido).trim().slice(0, 160) : null,
      wa.slice(0, 100) || null,
      num.slice(0, 100) || null,
      phoneNorm ? phoneNorm.slice(0, 40) : null,
      row.correo != null ? String(row.correo).trim().slice(0, 255) : null,
      row['contraseña'] != null ? String(row['contraseña']).slice(0, 255) : null,
      normalizeDateField(row.vencimiento),
      row['Metodo de pago'] != null ? String(row['Metodo de pago']).trim().slice(0, 255) : null,
      row['customer mail'] != null ? String(row['customer mail']).trim().slice(0, 255) : null,
      (row['operador '] ?? row.operador) != null ? String(row['operador '] ?? row.operador).trim().slice(0, 100) : null,
      row['Pin perfil'] != null ? String(row['Pin perfil']).trim().slice(0, 100) : null,
      normalizeDateField(row.deben),
      normalizeDateField(row.Columna4),
      row.observaciones != null ? String(row.observaciones) : null,
      freeFlag,
      JSON.stringify(row)
    ]
  );
  return { upserted: true, excelRowNum: rn };
}

/**
 * Fase 3 (Lectura desde MariaDB): devuelve las filas en el mismo formato que fetchCustomersData()
 * usando raw_json para compatibilidad total. Rollback instantáneo con USE_DB_ACTIVE_MATRIX=0.
 */
async function getActiveMatrixAsExcelRows() {
  if (process.env.USE_DB_ACTIVE_MATRIX === '0') {
    return null;
  }
  await ensureActiveMatrixTable();
  const [rows] = await pool.query('SELECT excel_row_num, raw_json FROM excel_active_matrix ORDER BY excel_row_num ASC');
  if (!rows || rows.length === 0) return null;
  const parsed = [];
  for (const r of rows) {
    if (!r.raw_json) continue;
    try {
      const obj = JSON.parse(r.raw_json);
      if (obj && typeof obj === 'object') {
        if (!obj.rowNumber) obj.rowNumber = r.excel_row_num;
        if (!obj._rowNumber) obj._rowNumber = r.excel_row_num;
        parsed.push(obj);
      }
    } catch (_) {}
  }
  return parsed.length > 0 ? parsed : null;
}

module.exports = {
  ensureActiveMatrixTable,
  syncRowsToActiveMatrix,
  upsertRowToActiveMatrix,
  getActiveMatrixAsExcelRows,
  getParityReport,
  isRowFree
};
