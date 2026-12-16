const { pool } = require('../database');

let inventoryTableReady = false;

function normalizeDateField(val) {
  if (val === undefined || val === null || val === '') return '';
  if (typeof val === 'number' && !isNaN(val) && val > 20000 && val < 90000) {
    const jsDate = new Date((val - 25569) * 86400 * 1000);
    const y = jsDate.getUTCFullYear();
    const m = String(jsDate.getUTCMonth() + 1).padStart(2, '0');
    const d = String(jsDate.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const str = String(val).trim();
  if (/^\d{5}(\.\d+)?$/.test(str)) {
    const num = parseFloat(str);
    if (num > 20000 && num < 90000) {
      const jsDate = new Date((num - 25569) * 86400 * 1000);
      const y = jsDate.getUTCFullYear();
      const m = String(jsDate.getUTCMonth() + 1).padStart(2, '0');
      const d = String(jsDate.getUTCDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
  }
  return str;
}

function toNullableDecimal(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

async function ensureInventorySlotsTable() {
  if (inventoryTableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS inventory_slots (
      slot_row_num INT AUTO_INCREMENT PRIMARY KEY,
      streaming VARCHAR(120) NOT NULL DEFAULT '',
      nombre VARCHAR(255) NOT NULL DEFAULT '',
      apellido VARCHAR(255) NOT NULL DEFAULT '',
      whatsapp VARCHAR(255) NOT NULL DEFAULT '',
      numero VARCHAR(80) NOT NULL DEFAULT '',
      correo VARCHAR(255) NOT NULL DEFAULT '',
      contrasena VARCHAR(255) NOT NULL DEFAULT '',
      vencimiento VARCHAR(64) NOT NULL DEFAULT '',
      metodo_pago VARCHAR(512) NOT NULL DEFAULT '',
      customer_mail VARCHAR(512) NOT NULL DEFAULT '',
      operador TEXT NULL,
      pin_perfil VARCHAR(255) NOT NULL DEFAULT '',
      deben VARCHAR(64) NOT NULL DEFAULT '',
      observaciones TEXT NULL,
      ingreso_mensual DECIMAL(12,2) NULL,
      ingreso_diario DECIMAL(12,4) NULL,
      egreso_mensual DECIMAL(12,2) NULL,
      egreso_diario DECIMAL(12,4) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_inv_streaming (streaming),
      INDEX idx_inv_correo (correo),
      INDEX idx_inv_numero (numero)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await pool.query('ALTER TABLE inventory_slots MODIFY COLUMN operador TEXT NULL, MODIFY COLUMN metodo_pago VARCHAR(512) NOT NULL DEFAULT "", MODIFY COLUMN customer_mail VARCHAR(512) NOT NULL DEFAULT "", MODIFY COLUMN pin_perfil VARCHAR(255) NOT NULL DEFAULT ""').catch(() => {});
  inventoryTableReady = true;
}

function dbRowToLegacyObject(row) {
  const num = Number(row.slot_row_num);
  const clientDue = row.deben || '';
  return {
    rowNumber: num,
    _rowNumber: num,
    Streaming: row.streaming || '',
    Nombre: row.nombre || '',
    apellido: row.apellido || '',
    whatsapp: row.whatsapp || '',
    numero: row.numero || '',
    correo: row.correo || '',
    'contraseña': row.contrasena || '',
    vencimiento: row.vencimiento || '',
    'Metodo de pago': row.metodo_pago || '',
    'customer mail': row.customer_mail || '',
    'operador ': row.operador || '',
    'Pin perfil': row.pin_perfil || '',
    deben: clientDue,
    Columna4: clientDue,
    observaciones: row.observaciones || '',
    'Ingreso Mensual2': row.ingreso_mensual !== null && row.ingreso_mensual !== undefined ? Number(row.ingreso_mensual) : '',
    'Ingreso Diario': row.ingreso_diario !== null && row.ingreso_diario !== undefined ? Number(row.ingreso_diario) : '',
    'Egresos Mensual': row.egreso_mensual !== null && row.egreso_mensual !== undefined ? Number(row.egreso_mensual) : '',
    'Egreso diario': row.egreso_diario !== null && row.egreso_diario !== undefined ? Number(row.egreso_diario) : ''
  };
}

async function getAllInventorySlots() {
  await ensureInventorySlotsTable();
  const [rows] = await pool.query(
    "SELECT * FROM inventory_slots WHERE TRIM(streaming) != '' AND TRIM(correo) != '' ORDER BY slot_row_num ASC"
  );
  return rows.map(dbRowToLegacyObject);
}

async function getInventorySlotByRow(rowNumber) {
  await ensureInventorySlotsTable();
  const num = Number(rowNumber);
  if (!Number.isInteger(num) || num <= 0) return null;
  const [rows] = await pool.query('SELECT * FROM inventory_slots WHERE slot_row_num = ? LIMIT 1', [num]);
  if (!rows || rows.length === 0) return null;
  return dbRowToLegacyObject(rows[0]);
}

function mapUpdatesToDbColumns(updates = {}) {
  const mapped = {};
  const setIfPresent = (col, val, isDate = false) => {
    if (val !== undefined) {
      mapped[col] = isDate ? normalizeDateField(val) : (val === null ? '' : String(val));
    }
  };

  for (const [rawKey, val] of Object.entries(updates)) {
    const k = String(rawKey).trim().toLowerCase();
    if (k === 'streaming' || k === 'plataforma') setIfPresent('streaming', val);
    else if (k === 'nombre') setIfPresent('nombre', val);
    else if (k === 'apellido') setIfPresent('apellido', val);
    else if (k === 'whatsapp') setIfPresent('whatsapp', val);
    else if (k === 'numero' || k === 'número' || k === 'telefono' || k === 'teléfono') setIfPresent('numero', val);
    else if (k === 'correo' || k === 'email') setIfPresent('correo', val);
    else if (k === 'contraseña' || k === 'contrasena' || k === 'clave' || k === 'password') setIfPresent('contrasena', val);
    else if (k === 'vencimiento') setIfPresent('vencimiento', val, true);
    else if (k === 'metodo de pago' || k === 'método de pago' || k === 'metodo_pago') setIfPresent('metodo_pago', val);
    else if (k === 'customer mail' || k === 'customer_mail') setIfPresent('customer_mail', val);
    else if (k === 'operador') setIfPresent('operador', val);
    else if (k === 'pin perfil' || k === 'pin_perfil' || k === 'pin') setIfPresent('pin_perfil', val);
    else if (k === 'deben' || k === 'columna4') setIfPresent('deben', val, true);
    else if (k === 'observaciones' || k === 'notas') setIfPresent('observaciones', val);
    else if (k === 'ingreso mensual2' || k === 'ingreso_mensual') mapped.ingreso_mensual = toNullableDecimal(val);
    else if (k === 'ingreso diario' || k === 'ingreso_diario') mapped.ingreso_diario = toNullableDecimal(val);
    else if (k === 'egresos mensual' || k === 'egreso_mensual') mapped.egreso_mensual = toNullableDecimal(val);
    else if (k === 'egreso diario' || k === 'egreso_diario') mapped.egreso_diario = toNullableDecimal(val);
  }
  return mapped;
}

async function updateInventorySlot(rowNumber, updates) {
  await ensureInventorySlotsTable();
  const num = Number(rowNumber);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`rowNumber inválido: ${rowNumber}`);
  }
  const cols = mapUpdatesToDbColumns(updates);
  const keys = Object.keys(cols);
  if (keys.length === 0) {
    return { success: true, source: 'mariadb', rowNumber: num, updatedFields: 0 };
  }

  const [existing] = await pool.query('SELECT slot_row_num FROM inventory_slots WHERE slot_row_num = ? LIMIT 1', [num]);
  if (existing.length === 0) {
    const insertCols = ['slot_row_num', ...keys];
    const placeholders = insertCols.map(() => '?').join(', ');
    const values = [num, ...keys.map(k => cols[k])];
    await pool.query(`INSERT INTO inventory_slots (${insertCols.join(', ')}) VALUES (${placeholders})`, values);
    return { success: true, source: 'mariadb', inserted: true, rowNumber: num, updatedFields: keys.length };
  }

  const setClause = keys.map(k => `${k} = ?`).join(', ');
  const values = [...keys.map(k => cols[k]), num];
  await pool.query(`UPDATE inventory_slots SET ${setClause} WHERE slot_row_num = ?`, values);
  return { success: true, source: 'mariadb', rowNumber: num, updatedFields: keys.length };
}

async function createInventorySlot(slotData) {
  await ensureInventorySlotsTable();
  const cols = mapUpdatesToDbColumns(slotData);
  const keys = Object.keys(cols);
  if (keys.length === 0) {
    throw new Error('No se enviaron campos válidos para crear el cupo.');
  }
  const placeholders = keys.map(() => '?').join(', ');
  const values = keys.map(k => cols[k]);
  const [res] = await pool.query(`INSERT INTO inventory_slots (${keys.join(', ')}) VALUES (${placeholders})`, values);
  return { success: true, source: 'mariadb', rowNumber: res.insertId };
}

async function deleteInventorySlot(rowNumber) {
  await ensureInventorySlotsTable();
  const num = Number(rowNumber);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`rowNumber inválido: ${rowNumber}`);
  }
  const [res] = await pool.query('DELETE FROM inventory_slots WHERE slot_row_num = ?', [num]);
  return { success: true, source: 'mariadb', deleted: res.affectedRows > 0, rowNumber: num };
}

async function syncExcelRowsToMariaDb(excelRows = []) {
  await ensureInventorySlotsTable();
  if (!Array.isArray(excelRows) || excelRows.length === 0) {
    throw new Error('No hay filas de Excel para migrar.');
  }

  let upserted = 0;
  let maxRowNum = 2;

  for (let i = 0; i < excelRows.length; i++) {
    const r = excelRows[i];
    if (!r) continue;
    const rowNum = Number(r.rowNumber || r._rowNumber || (i + 2));
    if (rowNum > maxRowNum) maxRowNum = rowNum;

    const streaming = String(r.Streaming || r.streaming || '').trim();
    const correo = String(r.correo || r.Correo || '');
    if (!streaming || !correo.trim()) continue;
    const nombre = String(r.Nombre || r.nombre || '');
    const apellido = String(r.apellido || r.Apellido || '');
    const whatsapp = String(r.whatsapp || r.Whatsapp || '');
    const numero = String(r.numero || r.Numero || '');
    const contrasena = String(r['contraseña'] || r.contrasena || r.Clave || '');
    const vencimiento = normalizeDateField(r.vencimiento || r.Vencimiento || '');
    const metodoPago = String(r['Metodo de pago'] || r.metodo_pago || '');
    const customerMail = String(r['customer mail'] || r.customer_mail || '');
    const operador = String(r['operador '] || r.operador || '');
    const pinPerfil = String(r['Pin perfil'] || r.pin_perfil || '');
    const deben = normalizeDateField(r.deben !== undefined && r.deben !== '' ? r.deben : (r.Columna4 || ''));
    const observaciones = String(r.observaciones || '');
    const ingMes = toNullableDecimal(r['Ingreso Mensual2']);
    const ingDia = toNullableDecimal(r['Ingreso Diario']);
    const egrMes = toNullableDecimal(r['Egresos Mensual']);
    const egrDia = toNullableDecimal(r['Egreso diario']);

    await pool.query(
      `INSERT INTO inventory_slots
       (slot_row_num, streaming, nombre, apellido, whatsapp, numero, correo, contrasena, vencimiento, metodo_pago, customer_mail, operador, pin_perfil, deben, observaciones, ingreso_mensual, ingreso_diario, egreso_mensual, egreso_diario)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         streaming = VALUES(streaming),
         nombre = VALUES(nombre),
         apellido = VALUES(apellido),
         whatsapp = VALUES(whatsapp),
         numero = VALUES(numero),
         correo = VALUES(correo),
         contrasena = VALUES(contrasena),
         vencimiento = VALUES(vencimiento),
         metodo_pago = VALUES(metodo_pago),
         customer_mail = VALUES(customer_mail),
         operador = VALUES(operador),
         pin_perfil = VALUES(pin_perfil),
         deben = VALUES(deben),
         observaciones = VALUES(observaciones),
         ingreso_mensual = VALUES(ingreso_mensual),
         ingreso_diario = VALUES(ingreso_diario),
         egreso_mensual = VALUES(egreso_mensual),
         egreso_diario = VALUES(egreso_diario)`,
      [
        rowNum, streaming, nombre, apellido, whatsapp, numero, correo, contrasena,
        vencimiento, metodoPago, customerMail, operador, pinPerfil, deben,
        observaciones, ingMes, ingDia, egrMes, egrDia
      ]
    );
    upserted++;
  }

  await pool.query(`ALTER TABLE inventory_slots AUTO_INCREMENT = ${maxRowNum + 1}`).catch(() => {});
  return { upserted, maxRowNum };
}

module.exports = {
  ensureInventorySlotsTable,
  getAllInventorySlots,
  getInventorySlotByRow,
  updateInventorySlot,
  createInventorySlot,
  deleteInventorySlot,
  syncExcelRowsToMariaDb,
  normalizeDateField,
  mapUpdatesToDbColumns
};