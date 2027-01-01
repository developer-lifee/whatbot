const crypto = require('crypto');
const { pool } = require('./database');
const { fetchCustomersData, getJsDateFromExcel } = require('./apiService');

// Costos fijos mensuales de infraestructura y operación (fuente única de verdad)
const FIXED_INFRA_BREAKDOWN = {
  deudas_proyectos: 1500000,         // Amortización deudas por proyectos grandes Sheerit
  manejo_empresarial_ccb: 465000,    // Manejo empresarial y CCB (cotización independiente sobre $4.000.000 -> IBC $1.600.000)
  vps: 20000,                        // VPS Hostinger anual ($20.000/mes)
  deepseek: 26000                    // DeepSeek API (~$26.000/mes)
};
const FIXED_INFRA_ITEMS = [
  { key: 'deudas_proyectos', label: 'Amortización Deudas / Proyectos Sheerit', amount: 1500000 },
  { key: 'manejo_empresarial_ccb', label: 'Manejo Empresarial y CCB', amount: 465000 },
  { key: 'vps', label: 'Infraestructura VPS', amount: 20000 },
  { key: 'deepseek', label: 'API Inteligencia Artificial', amount: 26000 }
];
const FIXED_INFRA_MONTHLY = Object.values(FIXED_INFRA_BREAKDOWN).reduce((sum, val) => sum + val, 0);

// Tasas legales Colombia independiente (ARL Riesgo I) sobre IBC = 40% del ingreso neto
const PILA_RATES = {
  ibcFactor: 0.40,
  salud: 0.125,
  pension: 0.16,
  arl: 0.00522
};

function calculatePilaEstimate(netIncomeBeforePila) {
  const baseNet = Math.max(0, Math.round(Number(netIncomeBeforePila || 0)));
  const ibc40 = Math.round(baseNet * PILA_RATES.ibcFactor);
  const salud = Math.round(ibc40 * PILA_RATES.salud);
  const pension = Math.round(ibc40 * PILA_RATES.pension);
  const arl = Math.round(ibc40 * PILA_RATES.arl);
  const total = salud + pension + arl;
  return {
    alias: 'Manejo Empresarial y CCB',
    base_net_income: baseNet,
    ibc_40: ibc40,
    salud,
    pension,
    arl,
    total,
    rate_total: Number((PILA_RATES.salud + PILA_RATES.pension + PILA_RATES.arl).toFixed(5))
  };
}

// --- Cifrado AES-256-GCM para datos completos de tarjetas virtuales en account_renewals ---
function getVirtualCardAesKey() {
  const secret = process.env.CLAUDE_KEY_ENCRYPTION_SECRET || process.env.ADMIN_SESSION_SECRET || 'sheerit-admin-session-secret-2026';
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptVirtualCard(plainText) {
  const clean = String(plainText || '').trim();
  if (!clean) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getVirtualCardAesKey(), iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptVirtualCard(payload) {
  if (!payload || typeof payload !== 'string') return null;
  const parts = payload.split(':');
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const enc = Buffer.from(parts[2], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getVirtualCardAesKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

const SEED_STREAMING_COSTS = [
  { platform: 'AMAZON', email: 'Alzap1479@gmail.com', total_cost: 14000, profile_slots: 6, duration_days: 30, expiration_date: '2024-06-15' },
  { platform: 'CRUNCHY ROLL', email: 'gagwgwaggwf@spotinetshop.com', total_cost: 19900, profile_slots: 5, duration_days: 30, expiration_date: '2024-06-16' },
  { platform: 'DISNEY', email: 'combitds@spotinetonline.org', total_cost: 28000, profile_slots: 7, duration_days: 30, expiration_date: '2024-06-18' },
  { platform: 'HBO', email: '2377eb6a@spotinetshop.com', total_cost: 7000, profile_slots: 5, duration_days: 30, expiration_date: '2024-06-23' },
  { platform: 'NETFLIX', email: 'bohrdavidaviladaza@gmail.com', total_cost: 50900, profile_slots: 5, duration_days: 30, expiration_date: '2024-06-30' },
  { platform: 'SPOTIFY', email: 'alep2037@yopmail.com', total_cost: 30500, profile_slots: 5, duration_days: 30, expiration_date: '2024-07-18' },
  { platform: 'VIX', email: 'combitds@spotinetonline.org', total_cost: 5000, profile_slots: 7, duration_days: 30, expiration_date: '2024-08-03' },
  { platform: 'PARAMOUNT', email: 'spotinetparamoun919822@spotinetshop.com', total_cost: 23900, profile_slots: 3, duration_days: 30, expiration_date: '2024-07-05' },
  { platform: 'IPTV', email: 'http://tvpro.tech:8080', total_cost: 5000, profile_slots: 5, duration_days: 30, expiration_date: '2024-06-16' },
  { platform: 'GPT', email: 'Alzap1479@gmail.com', total_cost: 85000, profile_slots: 9, duration_days: 31, expiration_date: '2026-11-28' },
  { platform: 'CHATGPT PLUS (4X A 6X)', email: 'sheeritdediagama@gmail.com', total_cost: 85000, profile_slots: 4, duration_days: 31, expiration_date: '2026-12-06' },
  { platform: 'CHATGPT PRO ($100 USD)', email: 'sheeritdediagama@gmail.com', total_cost: 420000, profile_slots: 5, duration_days: 31, expiration_date: null },
  { platform: 'CHATGPT PRO SCALE ($200 USD)', email: 'jordimemesmomazosdick@gmail.com', total_cost: 840000, profile_slots: 5, duration_days: 31, expiration_date: null },
  { platform: 'YOUTUBE', email: 'Sheerstreaming@gmail.com', total_cost: 47900, profile_slots: 6, duration_days: 32, expiration_date: '2024-06-18' },
  { platform: 'APPLE ONE', email: '', total_cost: 83900, profile_slots: 5, duration_days: 30, expiration_date: null },
  { platform: 'MICROSOFT', email: '', total_cost: 46000, profile_slots: 5, duration_days: 31, expiration_date: null },
  { platform: 'GEMINI', email: 'luisfernandochatgptplus@gmail.com', total_cost: 79900, profile_slots: 5, duration_days: 32, expiration_date: null },
  { platform: 'GEMINI ULTRA', email: 'nigadiagama@gmail.com', total_cost: 450000, profile_slots: 5, duration_days: 30, expiration_date: '2027-01-03' },
  { platform: 'GEMINI ULTRA COMPARTIDA', email: '', total_cost: 0, profile_slots: 1, duration_days: 30, expiration_date: null },
  { platform: 'PLATZI', email: '', total_cost: 1504000, profile_slots: 3, duration_days: 360, expiration_date: null },
  { platform: 'NETFLIX EXTRA', email: '', total_cost: 11900, profile_slots: 1, duration_days: 30, expiration_date: null },
  { platform: 'HBO PLATINO', email: '', total_cost: 40900, profile_slots: 5, duration_days: 30, expiration_date: null },
  { platform: 'APPLE TV', email: '', total_cost: 0, profile_slots: 1, duration_days: 30, expiration_date: null },
  { platform: 'MICROSOFT COMPARTIDA', email: '', total_cost: 0, profile_slots: 1, duration_days: 31, expiration_date: null },
  { platform: 'GEMINI COMPARTIDA', email: '', total_cost: 0, profile_slots: 1, duration_days: 31, expiration_date: null },
  { platform: 'CANVA', email: '', total_cost: 5000, profile_slots: 5, duration_days: 30, expiration_date: null },
  { platform: 'SPOTIFY OWNER', email: '', total_cost: 0, profile_slots: 1, duration_days: 30, expiration_date: null },
  { platform: 'YOUTUBE OWNER', email: '', total_cost: 0, profile_slots: 1, duration_days: 30, expiration_date: null },
  { platform: 'CLAUDE PRO', email: 'angirosagptplus@gmail.com', total_cost: 85000, profile_slots: 8, duration_days: 31, expiration_date: '2026-10-29' },
  { platform: 'CLAUDE PRO X2', email: 'nigadiagama@gmail.com', total_cost: 85000, profile_slots: 5, duration_days: 31, expiration_date: '2026-11-14' },
  { platform: 'CLAUDE ULTRA', email: 'sheeritdediagama@gmail.com', total_cost: 840000, profile_slots: 5, duration_days: 31, expiration_date: '2026-10-02' },
  { platform: 'CLAUDE MAX', email: 'jordimemesmomazosdick@gmail.com', total_cost: 420000, profile_slots: 8, duration_days: 31, expiration_date: '2026-10-01' },
  { platform: 'PLATZI COMPARTIDA', email: '', total_cost: 0, profile_slots: 5, duration_days: 30, expiration_date: null }
];

const SEED_STREAMING_PRICES = [
  { platform: 'NETFLIX', normal_price: 14000 },
  { platform: 'NETFLIX EXTRA', normal_price: 18000 },
  { platform: 'DISNEY', normal_price: 14000 },
  { platform: 'HBO', normal_price: 8000 },
  { platform: 'HBO PLATINO', normal_price: 11000 },
  { platform: 'AMAZON', normal_price: 10000 },
  { platform: 'SPOTIFY', normal_price: 10000 },
  { platform: 'SPOTIFY OWNER', normal_price: 8000 },
  { platform: 'YOUTUBE', normal_price: 15000 },
  { platform: 'YOUTUBE OWNER', normal_price: 12000 },
  { platform: 'GPT', normal_price: 20000 },
  { platform: 'CHATGPT PLUS (4X A 6X)', normal_price: 35000 },
  { platform: 'CHATGPT PRO ($100 USD)', normal_price: 120000 },
  { platform: 'CHATGPT PRO SCALE ($200 USD)', normal_price: 190000 },
  { platform: 'CLAUDE PRO', normal_price: 20000 },
  { platform: 'CLAUDE PRO X2', normal_price: 35000 },
  { platform: 'CLAUDE ULTRA', normal_price: 200000 },
  { platform: 'CLAUDE MAX', normal_price: 130000 },
  { platform: 'GEMINI', normal_price: 22000 },
  { platform: 'GEMINI ULTRA', normal_price: 100000 },
  { platform: 'GEMINI ULTRA COMPARTIDA', normal_price: 80000 },
  { platform: 'GEMINI COMPARTIDA', normal_price: 10000 },
  { platform: 'APPLE ONE', normal_price: 22000 },
  { platform: 'APPLE TV', normal_price: 8000 },
  { platform: 'PARAMOUNT', normal_price: 8000 },
  { platform: 'CRUNCHY ROLL', normal_price: 7000 },
  { platform: 'VIX', normal_price: 7000 },
  { platform: 'CANVA', normal_price: 7000 },
  { platform: 'MICROSOFT', normal_price: 13000 },
  { platform: 'MICROSOFT COMPARTIDA', normal_price: 5000 },
  { platform: 'PLATZI', normal_price: 50000 },
  { platform: 'PLATZI COMPARTIDA', normal_price: 20000 },
  { platform: 'IPTV', normal_price: 10000 }
];

const USD_CARD_FEE_PERCENT = 0.45;
const USD_PRICED_PLATFORMS = {
  'GPT': 20,
  'CHATGPT PLUS (4X A 6X)': 20,
  'CHATGPT PRO ($100 USD)': 100,
  'CHATGPT PRO SCALE ($200 USD)': 200,
  'CLAUDE PRO': 20,
  'CLAUDE PRO X2': 20,
  'CLAUDE MAX': 100,
  'CLAUDE ULTRA': 200
};
const FX_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
let cachedUsdRate = null;
let cachedUsdRateTimestamp = 0;

/**
 * Obtiene la tasa Forex USD->COP en vivo (referencia Nu/Mastercard, caché 12h) y suma 0.45% de comisión internacional; usa TRM oficial como respaldo.
 */
async function getUsdToCopRate() {
  const now = Date.now();
  if (cachedUsdRate && (now - cachedUsdRateTimestamp) < FX_CACHE_TTL_MS) {
    return cachedUsdRate;
  }

  let trm = null;
  let source = 'fallback';

  try {
    const resEr = await fetch('https://open.er-api.com/v6/latest/USD', {
      signal: AbortSignal.timeout(6000)
    });
    if (resEr.ok) {
      const erData = await resEr.json();
      const parsed = erData && erData.rates ? parseFloat(erData.rates.COP) : NaN;
      if (parsed > 2000 && parsed < 10000) {
        trm = parsed;
        source = 'open.er-api.com (Forex Nu/Mastercard)';
      }
    }
  } catch (_) {}

  if (!trm) {
    try {
      const resGov = await fetch('https://www.datos.gov.co/resource/32sa-8pi3.json?$limit=1&$order=vigenciadesde%20DESC', {
        signal: AbortSignal.timeout(6000)
      });
      if (resGov.ok) {
        const govData = await resGov.json();
        const parsed = Array.isArray(govData) && govData[0] ? parseFloat(govData[0].valor) : NaN;
        if (parsed > 2000 && parsed < 10000) {
          trm = parsed;
          source = 'datos.gov.co (TRM respaldo)';
        }
      }
    } catch (_) {}
  }

  if (!trm) {
    if (cachedUsdRate) return cachedUsdRate;
    trm = 3600;
  }

  const effectiveRate = Math.round(trm * (1 + USD_CARD_FEE_PERCENT / 100) * 100) / 100;
  const result = {
    trm: Math.round(trm * 100) / 100,
    card_fee_percent: USD_CARD_FEE_PERCENT,
    effective_rate: effectiveRate,
    source,
    updated_at: new Date().toISOString()
  };

  cachedUsdRate = result;
  cachedUsdRateTimestamp = now;
  return result;
}

let tablesInitialized = false;
async function initAccountingTables() {
  if (tablesInitialized) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS streaming_prices (
        id INT AUTO_INCREMENT PRIMARY KEY,
        platform VARCHAR(100) UNIQUE NOT NULL,
        normal_price DECIMAL(10,2) NOT NULL DEFAULT 0,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS streaming_price_history (
        id INT AUTO_INCREMENT PRIMARY KEY,
        platform VARCHAR(100) NOT NULL,
        old_price DECIMAL(10,2) NULL,
        new_price DECIMAL(10,2) NOT NULL,
        changed_by VARCHAR(120) NULL,
        notes VARCHAR(255) NULL,
        changed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_sph_platform (platform, changed_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS streaming_costs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        platform VARCHAR(100) NOT NULL,
        email VARCHAR(255) NULL DEFAULT '',
        provider VARCHAR(100) NULL,
        total_cost DECIMAL(10,2) NOT NULL DEFAULT 0,
        profile_slots INT NOT NULL DEFAULT 1,
        duration_days INT NOT NULL DEFAULT 30,
        expiration_date DATE NULL,
        payment_method VARCHAR(255) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    try {
      await pool.query('ALTER TABLE streaming_costs MODIFY COLUMN email VARCHAR(255) NULL DEFAULT \'\'');
    } catch (alterErr) { /* ya es nullable */ }

    try {
      const [costCols] = await pool.query("SHOW COLUMNS FROM streaming_costs");
      if (!costCols.some(c => c.Field === 'provider')) {
        await pool.query("ALTER TABLE streaming_costs ADD COLUMN provider VARCHAR(100) NULL AFTER email");
      }
      if (costCols.some(c => c.Field === 'payment_method' && c.Type.includes('100'))) {
        await pool.query("ALTER TABLE streaming_costs MODIFY COLUMN payment_method VARCHAR(255) NULL");
      }
    } catch (colErr) { /* ignore */ }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS account_renewals (
        id INT AUTO_INCREMENT PRIMARY KEY,
        platform VARCHAR(100) NOT NULL,
        account_email VARCHAR(255) NOT NULL,
        provider VARCHAR(100) NULL,
        payment_method VARCHAR(255) NULL,
        virtual_card_details_enc TEXT NULL,
        amount_paid DECIMAL(12,2) NOT NULL DEFAULT 0,
        renewal_date DATE NOT NULL,
        expiration_date DATE NOT NULL,
        duration_days INT NOT NULL DEFAULT 30,
        profile_slots INT NOT NULL DEFAULT 1,
        notes TEXT NULL,
        registered_by VARCHAR(100) NULL,
        sync_to_cash_flow TINYINT(1) DEFAULT 1,
        cash_flow_entry_id INT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    try {
      const [renCols] = await pool.query("SHOW COLUMNS FROM account_renewals");
      if (!renCols.some(c => c.Field === 'virtual_card_details_enc')) {
        await pool.query("ALTER TABLE account_renewals ADD COLUMN virtual_card_details_enc TEXT NULL AFTER payment_method");
      }
    } catch (renColErr) { /* ya existe o sin permiso */ }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS cash_flow_entries (
        id INT AUTO_INCREMENT PRIMARY KEY,
        type ENUM('income', 'expense') NOT NULL,
        platform VARCHAR(100) NULL,
        amount DECIMAL(12,2) NOT NULL,
        description TEXT,
        entry_date DATE NOT NULL,
        is_automated TINYINT(1) DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Sembrar precios iniciales solo si la plataforma no existe (sin sobrescribir precios editados desde el panel)
    for (const p of SEED_STREAMING_PRICES) {
      await pool.query(
        'INSERT IGNORE INTO streaming_prices (platform, normal_price) VALUES (?, ?)',
        [p.platform, p.normal_price]
      );
    }

    // Sembrar costos maestros de streaming si no existen
    for (const c of SEED_STREAMING_COSTS) {
      const [existing] = await pool.query('SELECT id FROM streaming_costs WHERE platform = ? LIMIT 1', [c.platform]);
      if (existing.length === 0) {
        await pool.query(
          'INSERT INTO streaming_costs (platform, email, total_cost, profile_slots, duration_days, expiration_date) VALUES (?, ?, ?, ?, ?, ?)',
          [c.platform, c.email || '', c.total_cost, c.profile_slots, c.duration_days, c.expiration_date || null]
        );
      }
    }

    tablesInitialized = true;
  } catch (err) {
    console.error('[Accounting Tables Init Error]:', err.message);
  }
}

/**
 * Obtiene la lista de precios configurados
 */
async function getPrices() {
  await initAccountingTables();
  const [rows] = await pool.query('SELECT * FROM streaming_prices ORDER BY platform ASC');
  return rows;
}

/**
 * Guarda o actualiza un precio
 */
async function savePrice(platform, normalPrice, changedBy = 'Admin', notes = null) {
  await initAccountingTables();
  const cleanPlat = String(platform || '').trim().toUpperCase();
  const numericNew = Number(normalPrice || 0);
  let oldPrice = null;
  try {
    const [existing] = await pool.query(
      'SELECT normal_price FROM streaming_prices WHERE platform = ? LIMIT 1',
      [cleanPlat]
    );
    if (existing && existing.length > 0) {
      oldPrice = Number(existing[0].normal_price || 0);
    }
  } catch (_) {}

  await pool.query(
    'INSERT INTO streaming_prices (platform, normal_price) VALUES (?, ?) ON DUPLICATE KEY UPDATE normal_price = ?',
    [cleanPlat, numericNew, numericNew]
  );

  if (oldPrice === null || Math.abs(oldPrice - numericNew) > 0.01) {
    await pool.query(
      'INSERT INTO streaming_price_history (platform, old_price, new_price, changed_by, notes) VALUES (?, ?, ?, ?, ?)',
      [cleanPlat, oldPrice, numericNew, String(changedBy || 'Admin').slice(0, 120), notes ? String(notes).slice(0, 255) : null]
    ).catch(e => console.warn('[Price History] Error registrando historial de precio:', e.message));
  }

  return { success: true, oldPrice, newPrice: numericNew };
}

async function getPriceHistory(platform = null, limit = 100) {
  await initAccountingTables();
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  if (platform && String(platform).trim()) {
    const [rows] = await pool.query(
      'SELECT * FROM streaming_price_history WHERE platform = ? ORDER BY changed_at DESC, id DESC LIMIT ?',
      [String(platform).trim().toUpperCase(), safeLimit]
    );
    return rows;
  }
  const [rows] = await pool.query(
    'SELECT * FROM streaming_price_history ORDER BY changed_at DESC, id DESC LIMIT ?',
    [safeLimit]
  );
  return rows;
}

/**
 * Obtiene la lista de costos configurados
 */
async function getCosts() {
  await initAccountingTables();
  const [rows] = await pool.query('SELECT * FROM streaming_costs ORDER BY platform ASC');
  return rows;
}

/**
 * Guarda o actualiza un costo
 */
async function saveCost(data) {
  await initAccountingTables();
  const { id, platform, email, provider, total_cost, profile_slots, duration_days, expiration_date, payment_method } = data;
  if (id) {
    await pool.query(
      'UPDATE streaming_costs SET platform = ?, email = ?, provider = ?, total_cost = ?, profile_slots = ?, duration_days = ?, expiration_date = ?, payment_method = ? WHERE id = ?',
      [platform.toUpperCase(), email, provider || null, total_cost, profile_slots || 1, duration_days || 30, expiration_date || null, payment_method || null, id]
    );
  } else {
    await pool.query(
      'INSERT INTO streaming_costs (platform, email, provider, total_cost, profile_slots, duration_days, expiration_date, payment_method) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [platform.toUpperCase(), email, provider || null, total_cost, profile_slots || 1, duration_days || 30, expiration_date || null, payment_method || null]
    );
  }
  return { success: true };
}

/**
 * Elimina un costo
 */
async function deleteCost(id) {
  await pool.query('DELETE FROM streaming_costs WHERE id = ?', [id]);
  return { success: true };
}

/**
 * Registra la renovación y pago exacto de una cuenta matriz
 * Almacena el monto real (sube/baja por promoción), proveedor, tarjeta/método, fecha vencimiento
 * y lo conecta con el flujo de caja contable (egreso real de dinero).
 */
async function recordAccountRenewal(data) {
  await initAccountingTables();
  const {
    platform,
    account_email,
    provider,
    payment_method,
    virtual_card_details = '',
    amount_paid,
    renewal_date,
    expiration_date,
    duration_days = 30,
    profile_slots = 5,
    notes = '',
    registered_by = 'Asesor',
    sync_to_cash_flow = true,
    sync_to_excel = true
  } = data;

  if (registered_by === 'Bot Gmail Collector' && platform && account_email && renewal_date) {
    const autoPlat = String(platform).trim().toUpperCase();
    const autoEmail = String(account_email).trim();
    const autoPaid = parseFloat(amount_paid) || 0;
    const [existingAutoRows] = await pool.query(
      `SELECT id FROM account_renewals
       WHERE platform = ? AND LOWER(account_email) = LOWER(?) AND amount_paid = ? AND renewal_date = ?
       LIMIT 1`,
      [autoPlat, autoEmail, autoPaid, renewal_date]
    );
    if (existingAutoRows.length > 0) {
      return { success: true, deduplicated: true, id: existingAutoRows[0].id, renewal_id: existingAutoRows[0].id };
    }
  }

  if (!platform || !account_email || !renewal_date || !expiration_date) {
    throw new Error('Faltan datos requeridos (plataforma, correo, fecha renovación, fecha vencimiento).');
  }

  const cleanPlat = platform.trim().toUpperCase();
  const cleanEmail = account_email.trim();
  const paidAmount = parseFloat(amount_paid) || 0;

  // Evitar doble registro si el asesor pulsa guardar 2 veces seguidas en menos de 10 minutos
  const [recentDup] = await pool.query(
    `SELECT id FROM account_renewals
     WHERE platform = ? AND LOWER(account_email) = LOWER(?) AND amount_paid = ? AND renewal_date = ?
       AND created_at >= DATE_SUB(NOW(), INTERVAL 10 MINUTE)
     LIMIT 1`,
    [cleanPlat, cleanEmail, paidAmount, renewal_date]
  );
  if (recentDup.length > 0) {
    return { success: true, deduplicated: true, id: recentDup[0].id };
  }

  let cashFlowEntryId = null;

  // 1. Asentar egreso real en flujo de caja contable si está marcado
  if (sync_to_cash_flow && paidAmount > 0) {
    const desc = `Renovación cuenta ${cleanPlat} (${cleanEmail}) | Prov: ${provider || 'Directo'} | Pago: ${payment_method || 'N/A'}`;
    const [resCf] = await pool.query(
      'INSERT INTO cash_flow_entries (type, platform, amount, description, entry_date, is_automated) VALUES (?, ?, ?, ?, ?, ?)',
      ['expense', cleanPlat, paidAmount, desc, renewal_date, 1]
    );
    cashFlowEntryId = resCf.insertId;
  }

  // 2. Insertar registro histórico en account_renewals
  const virtualCardEnc = encryptVirtualCard(virtual_card_details);
  const [resRen] = await pool.query(
    `INSERT INTO account_renewals 
     (platform, account_email, provider, payment_method, virtual_card_details_enc, amount_paid, renewal_date, expiration_date, duration_days, profile_slots, notes, registered_by, sync_to_cash_flow, cash_flow_entry_id) 
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      cleanPlat,
      cleanEmail,
      provider ? provider.trim() : null,
      payment_method ? payment_method.trim() : null,
      virtualCardEnc,
      paidAmount,
      renewal_date,
      expiration_date,
      duration_days || 30,
      profile_slots || 1,
      notes || null,
      registered_by || null,
      sync_to_cash_flow ? 1 : 0,
      cashFlowEntryId
    ]
  );

  // 3. Sincronizar / actualizar tabla base de costos de streaming (streaming_costs)
  const [costRows] = await pool.query(
    'SELECT id FROM streaming_costs WHERE UPPER(platform) = ? AND LOWER(email) = ?',
    [cleanPlat, cleanEmail.toLowerCase()]
  );
  if (costRows.length > 0) {
    await pool.query(
      `UPDATE streaming_costs 
       SET total_cost = ?, expiration_date = ?, provider = ?, payment_method = ?, duration_days = ?, profile_slots = ? 
       WHERE id = ?`,
      [paidAmount, expiration_date, provider || null, payment_method || null, duration_days || 30, profile_slots || 1, costRows[0].id]
    );
  } else {
    await pool.query(
      `INSERT INTO streaming_costs 
       (platform, email, provider, total_cost, profile_slots, duration_days, expiration_date, payment_method) 
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [cleanPlat, cleanEmail, provider || null, paidAmount, profile_slots || 1, duration_days || 30, expiration_date, payment_method || null]
    );
  }

  // 4. Sincronización opcional hacia Excel Online (OneDrive Graph) si está activo
  let excelUpdatedRows = 0;
  if (sync_to_excel) {
    try {
      const { fetchCustomersData, updateExcelData, writeRowToGraphDirect } = require('./apiService');
      const allCustomers = await fetchCustomersData(true);
      const targetPlatKey = typeof normalizePlatformKey === 'function' ? normalizePlatformKey(cleanPlat) : cleanPlat.toLowerCase();
      const targetEmailNorm = cleanEmail.toLowerCase();

      const matching = allCustomers.filter(c => {
        const rowEmail = (c.correo || c.Correo || '').trim().toLowerCase();
        if (rowEmail !== targetEmailNorm) return false;
        if (cleanPlat) {
          const rowPlatKey = typeof normalizePlatformKey === 'function' ? normalizePlatformKey(c.Streaming || '') : (c.Streaming || '').toLowerCase();
          return (
            rowPlatKey === targetPlatKey ||
            (targetPlatKey === 'NETFLIX' && rowPlatKey === 'NETFLIX EXTRA') ||
            (targetPlatKey === 'SPOTIFY' && rowPlatKey === 'SPOTIFY OWNER') ||
            (targetPlatKey === 'SPOTIFY OWNER' && rowPlatKey === 'SPOTIFY') ||
            (targetPlatKey === 'YOUTUBE' && rowPlatKey === 'YOUTUBE OWNER') ||
            (targetPlatKey === 'YOUTUBE OWNER' && rowPlatKey === 'YOUTUBE')
          );
        }
        return true;
      });
      
      const combinedPaymentMethod = provider 
        ? `${provider.trim()} - ${payment_method ? payment_method.trim() : ''}`.trim()
        : (payment_method ? payment_method.trim() : '');

      for (const row of matching) {
        const targetRow = row.rowNumber || row._rowNumber;
        if (targetRow) {
          const updates = {
            vencimiento: expiration_date
          };
          if (combinedPaymentMethod) {
            updates["Metodo de pago"] = combinedPaymentMethod;
          }
          
          let success = false;
          let attempts = 0;
          while (!success && attempts < 3) {
            attempts++;
            try {
              await updateExcelData(targetRow, updates);
              success = true;
              excelUpdatedRows++;
            } catch (rowErr) {
              console.warn(`[Account Renewal] Reintento ${attempts}/3 para fila ${targetRow}: ${rowErr.message}`);
              if (attempts < 3) await new Promise(r => setTimeout(r, 800));
            }
          }
          
          // Pausa preventiva de 350ms para no saturar los límites de Microsoft Graph API
          await new Promise(r => setTimeout(r, 350));
        }
      }
      console.log(`[Account Renewal] ✅ Sincronizados ${excelUpdatedRows}/${matching.length} filas en Excel para ${cleanEmail} con nuevo vencimiento: ${expiration_date}`);
    } catch (err) {
      console.error('[Account Renewal] Error sincronizando a Excel Online:', err.message);
    }
  }

  return {
    success: true,
    renewal_id: resRen.insertId,
    cash_flow_entry_id: cashFlowEntryId,
    excel_updated_rows: excelUpdatedRows,
    message: 'Renovación de cuenta registrada exitosamente.'
  };
}

/**
 * Obtiene el historial de renovaciones de cuentas
 */
async function getAccountRenewals(filters = {}) {
  await initAccountingTables();
  let query = 'SELECT * FROM account_renewals WHERE 1=1';
  const params = [];

  if (filters.platform) {
    query += ' AND platform = ?';
    params.push(filters.platform.toUpperCase().trim());
  }
  if (filters.month && filters.year) {
    query += ' AND MONTH(renewal_date) = ? AND YEAR(renewal_date) = ?';
    params.push(filters.month, filters.year);
  } else if (filters.year) {
    query += ' AND YEAR(renewal_date) = ?';
    params.push(filters.year);
  }

  query += ' ORDER BY renewal_date DESC, id DESC LIMIT ?';
  params.push(parseInt(filters.limit) || 100);

  const [rows] = await pool.query(query, params);
  return rows.map(({ virtual_card_details_enc, ...rest }) => ({
    ...rest,
    has_virtual_card_details: Boolean(virtual_card_details_enc)
  }));
}

/**
 * Descifra los datos completos de tarjeta virtual asociados a una renovación
 */
async function getRenewalVirtualCardDetails(id) {
  await initAccountingTables();
  const numericId = parseInt(id, 10);
  if (!numericId) return null;
  const [rows] = await pool.query(
    'SELECT virtual_card_details_enc FROM account_renewals WHERE id = ? LIMIT 1',
    [numericId]
  );
  if (!rows || rows.length === 0 || !rows[0].virtual_card_details_enc) return null;
  return decryptVirtualCard(rows[0].virtual_card_details_enc);
}

/**
 * Elimina un registro de renovación de cuenta y revierte el egreso en flujo de caja si existía
 */
async function deleteAccountRenewal(id) {
  await initAccountingTables();
  const [rows] = await pool.query('SELECT cash_flow_entry_id FROM account_renewals WHERE id = ?', [id]);
  if (rows.length > 0 && rows[0].cash_flow_entry_id) {
    await pool.query('DELETE FROM cash_flow_entries WHERE id = ?', [rows[0].cash_flow_entry_id]);
  }
  await pool.query('DELETE FROM account_renewals WHERE id = ?', [id]);
  return { success: true };
}

const REFUNDS_GROUP_ID = '120363427611461110@g.us';
let refundsTableReady = false;

async function ensureRefundsTable() {
  if (refundsTableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS refunds_log (
      id INT AUTO_INCREMENT PRIMARY KEY,
      customer_name VARCHAR(150) NOT NULL,
      customer_phone VARCHAR(40) NULL,
      platform VARCHAR(80) NOT NULL,
      original_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      days_used INT NOT NULL DEFAULT 0,
      days_refunded INT NOT NULL DEFAULT 30,
      rule_applied VARCHAR(40) DEFAULT 'proportional',
      apply_4x1000 TINYINT(1) DEFAULT 1,
      fee_4x1000 DECIMAL(12,2) DEFAULT 0,
      gross_refund_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      net_refund_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      reason TEXT NOT NULL,
      payment_method VARCHAR(80) NULL,
      registered_by VARCHAR(100) NULL,
      refund_date DATE NOT NULL,
      cash_flow_entry_id INT NULL,
      whatsapp_notified TINYINT(1) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_refunds_date (refund_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  refundsTableReady = true;
}

/**
 * Registra una transacción de flujo de caja real (con protección anti-duplicados por Gmail Match ID)
 */
async function addTransaction(type, platform, amount, description, entryDate, isAutomated = 0) {
  const cleanDesc = String(description || '');
  const gmailMatch = cleanDesc.match(/Gmail Match\s*\(([a-zA-Z0-9_-]+)\)/i);
  if (gmailMatch && gmailMatch[1]) {
    const [existing] = await pool.query(
      'SELECT id FROM cash_flow_entries WHERE type = ? AND amount = ? AND description LIKE ? LIMIT 1',
      [type, Number(amount) || 0, `%Gmail Match (${gmailMatch[1]})%`]
    );
    if (existing.length > 0) {
      return { success: true, deduplicated: true, id: existing[0].id };
    }
  }
  await pool.query(
    'INSERT INTO cash_flow_entries (type, platform, amount, description, entry_date, is_automated) VALUES (?, ?, ?, ?, ?, ?)',
    [type, platform ? platform.toUpperCase() : null, amount, cleanDesc, entryDate, isAutomated]
  );
  return { success: true };
}

/**
 * Obtiene las transacciones reales de flujo de caja para un rango de fechas
 */
async function getTransactions(startDate, endDate) {
  const [rows] = await pool.query(
    'SELECT * FROM cash_flow_entries WHERE entry_date BETWEEN ? AND ? ORDER BY entry_date DESC, id DESC',
    [startDate, endDate]
  );
  return rows;
}

/**
 * Reclasifica la plataforma (y opcionalmente el tipo) de una transacción de flujo de caja
 * preservando intacto el Gmail Match bancario en cash_flow_entries y validated_payments_log
 */
async function reclassifyTransaction(id, newPlatform, newPaymentType = null) {
  const txId = Number(id);
  const cleanPlat = String(newPlatform || '').trim().toUpperCase();
  if (!txId || !cleanPlat) {
    throw new Error('ID de movimiento y plataforma destino son requeridos.');
  }

  const [rows] = await pool.query('SELECT * FROM cash_flow_entries WHERE id = ? LIMIT 1', [txId]);
  if (rows.length === 0) {
    throw new Error('Movimiento no encontrado en flujo de caja.');
  }

  const entry = rows[0];
  const oldPlat = String(entry.platform || 'OTROS').trim().toUpperCase();
  let updatedDesc = String(entry.description || '');
  if (newPaymentType === 'new_sale') {
    updatedDesc = updatedDesc.replace(/^Renovación confirmada/i, 'Venta confirmada');
  } else if (newPaymentType === 'renewal') {
    updatedDesc = updatedDesc.replace(/^Venta confirmada/i, 'Renovación confirmada');
  }
  const tag = `[Reclasificado: ${oldPlat} -> ${cleanPlat}]`;
  if (!updatedDesc.includes(tag)) {
    updatedDesc = `${updatedDesc} ${tag}`.trim();
  }

  await pool.query(
    'UPDATE cash_flow_entries SET platform = ?, description = ? WHERE id = ?',
    [cleanPlat, updatedDesc, txId]
  );

  const gmailMatch = String(entry.description || '').match(/Gmail Match\s*\(([a-zA-Z0-9_-]+)\)/i);
  const validType = ['renewal', 'new_sale', 'mixed'].includes(newPaymentType) ? newPaymentType : null;
  if (gmailMatch && gmailMatch[1]) {
    await pool.query(
      'UPDATE validated_payments_log SET platform = ?, payment_type = COALESCE(?, payment_type) WHERE gmail_match_id = ?',
      [cleanPlat, validType, gmailMatch[1]]
    );
  }

  return {
    success: true,
    id: txId,
    old_platform: oldPlat,
    new_platform: cleanPlat,
    gmail_match_id: gmailMatch ? gmailMatch[1] : null
  };
}

/**
 * Elimina una transacción errónea de flujo de caja y su registro asociado en validated_payments_log si aplica
 */
async function deleteTransaction(id) {
  const txId = Number(id);
  if (!txId) {
    throw new Error('ID de movimiento inválido.');
  }

  const [rows] = await pool.query('SELECT * FROM cash_flow_entries WHERE id = ? LIMIT 1', [txId]);
  if (rows.length === 0) {
    throw new Error('Movimiento no encontrado en flujo de caja.');
  }

  const entry = rows[0];
  const gmailMatch = String(entry.description || '').match(/Gmail Match\s*\(([a-zA-Z0-9_-]+)\)/i);
  await pool.query('DELETE FROM cash_flow_entries WHERE id = ?', [txId]);

  if (gmailMatch && gmailMatch[1]) {
    await pool.query('DELETE FROM validated_payments_log WHERE gmail_match_id = ?', [gmailMatch[1]]);
  }

  return {
    success: true,
    deleted_id: txId,
    gmail_match_id: gmailMatch ? gmailMatch[1] : null
  };
}

async function recordRefund(data, waClient = null) {
  await ensureRefundsTable();
  const customerName = String(data.customer_name || '').trim();
  const customerPhone = String(data.customer_phone || '').trim();
  const platform = String(data.platform || '').trim().toUpperCase();
  const reason = String(data.reason || '').trim();

  if (!customerName || !platform || !reason) {
    throw new Error('Completa cliente, plataforma y razón del reembolso.');
  }

  const origAmt = Math.max(0, Number(data.original_amount) || 0);
  const totalDays = Math.max(1, Number(data.total_days) || 30);
  const usedDays = Math.max(0, Math.min(totalDays, Number(data.days_used) || 0));
  const rule = ['proportional', 'full', 'manual'].includes(data.rule_applied) ? data.rule_applied : 'proportional';
  const daysRefunded = rule === 'full' ? totalDays : Math.max(0, totalDays - usedDays);

  let grossAmount = 0;
  if (rule === 'full') {
    grossAmount = Math.round(origAmt);
  } else if (rule === 'manual') {
    grossAmount = Math.max(0, Math.round(Number(data.manual_amount) || 0));
  } else {
    grossAmount = Math.round(origAmt * (daysRefunded / totalDays));
  }

  if (grossAmount <= 0) {
    throw new Error('El monto bruto del reembolso debe ser mayor a $0 COP.');
  }

  const apply4x1000 = data.apply_4x1000 !== false && data.apply_4x1000 !== 0 && data.apply_4x1000 !== 'false';
  const fee4x1000 = apply4x1000 ? Math.round(grossAmount * 0.004) : 0;
  const netAmount = Math.max(0, grossAmount - fee4x1000);
  const refundDate = String(data.refund_date || '').trim() || new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
  const paymentMethod = String(data.payment_method || 'Nequi / Transferencia').trim();
  const registeredBy = String(data.registered_by || 'Admin').trim();

  const cfDesc = `Reembolso ${platform} - ${customerName}${customerPhone ? ` (${customerPhone})` : ''} | ${daysRefunded}d | ${apply4x1000 ? 'Con 4x1000' : 'Sin 4x1000'} | ${reason.slice(0, 120)}`;
  const [cfRes] = await pool.query(
    'INSERT INTO cash_flow_entries (type, platform, amount, description, entry_date, is_automated) VALUES (?, ?, ?, ?, ?, ?)',
    ['expense', 'REEMBOLSO', netAmount, cfDesc, refundDate, 1]
  );

  const [insRes] = await pool.query(
    `INSERT INTO refunds_log
     (customer_name, customer_phone, platform, original_amount, days_used, days_refunded, rule_applied, apply_4x1000, fee_4x1000, gross_refund_amount, net_refund_amount, reason, payment_method, registered_by, refund_date, cash_flow_entry_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      customerName,
      customerPhone || null,
      platform,
      origAmt,
      usedDays,
      daysRefunded,
      rule,
      apply4x1000 ? 1 : 0,
      fee4x1000,
      grossAmount,
      netAmount,
      reason,
      paymentMethod,
      registeredBy,
      refundDate,
      cfRes.insertId
    ]
  );

  let whatsappNotified = false;
  if (waClient && typeof waClient.sendMessage === 'function') {
    const ruleLabel = rule === 'full' ? 'Total 100%' : rule === 'manual' ? 'Monto manual' : `Proporcional (${daysRefunded}/${totalDays} días)`;
    const groupMsg =
      `💸 *REGISTRO DE REEMBOLSO (#${insRes.insertId})*\n\n` +
      `👤 *Cliente:* ${customerName}${customerPhone ? ` (${customerPhone})` : ''}\n` +
      `📺 *Plataforma:* ${platform}\n` +
      `📅 *Fecha:* ${refundDate}\n` +
      `📝 *Razón:* ${reason}\n\n` +
      `📊 *Cálculo Aplicado:*\n` +
      `• Valor original: $${origAmt.toLocaleString('es-CO')} COP\n` +
      `• Regla: ${ruleLabel}\n` +
      `• Días usados / a reembolsar: ${usedDays} usados → *${daysRefunded} días* a devolver\n` +
      `• Bruto reembolso: $${grossAmount.toLocaleString('es-CO')} COP\n` +
      `• Descuento 4×1.000: ${apply4x1000 ? `-$${fee4x1000.toLocaleString('es-CO')} COP (0.4%)` : '$0 (No aplicado)'}\n` +
      `✅ *TOTAL NETO A DEVOLVER:* *$${netAmount.toLocaleString('es-CO')} COP*\n\n` +
      `💳 *Medio:* ${paymentMethod} | *Registrado por:* ${registeredBy}`;

    try {
      await waClient.sendMessage(REFUNDS_GROUP_ID, groupMsg);
      whatsappNotified = true;
      await pool.query('UPDATE refunds_log SET whatsapp_notified = 1 WHERE id = ?', [insRes.insertId]);
    } catch (waErr) {
      console.warn('[Refunds] No se pudo enviar reporte al grupo reembolsos:', waErr.message);
    }
  }

  const [[saved]] = await pool.query('SELECT * FROM refunds_log WHERE id = ? LIMIT 1', [insRes.insertId]);
  return { success: true, refund: saved, whatsapp_notified: whatsappNotified };
}

async function getRefunds(filters = {}) {
  await ensureRefundsTable();
  let query = 'SELECT * FROM refunds_log WHERE 1=1';
  const params = [];
  if (filters.platform) {
    query += ' AND platform = ?';
    params.push(String(filters.platform).trim().toUpperCase());
  }
  query += ' ORDER BY refund_date DESC, id DESC LIMIT 120';
  const [rows] = await pool.query(query, params);
  return rows;
}

async function lookupLastVerifiedPayment(phone, platform = '') {
  const digits = String(phone || '').replace(/\D/g, '');
  const p10 = digits.slice(-10);
  if (p10.length < 7) return null;
  const platClean = String(platform || '').trim().toUpperCase();
  try {
    const [rows] = await pool.query(
      `SELECT id, client_name, platform, amount, duration_months, receipt_date, created_at
       FROM validated_payments_log
       WHERE REPLACE(REPLACE(REPLACE(COALESCE(phone, ''), ' ', ''), '+', ''), '-', '') LIKE ?
       ORDER BY id DESC
       LIMIT 10`,
      [`%${p10}%`]
    );
    if (!rows || rows.length === 0) return null;
    const platMatch = platClean
      ? rows.find(r => String(r.platform || '').toUpperCase().includes(platClean) || platClean.includes(String(r.platform || '').toUpperCase()))
      : null;
    const picked = platMatch || rows[0];
    return {
      id: picked.id,
      client_name: picked.client_name,
      platform: picked.platform,
      amount: Number(picked.amount) || 0,
      duration_months: Number(picked.duration_months) || 1,
      receipt_date: picked.receipt_date
    };
  } catch (err) {
    console.warn('[Refunds] Error consultando validated_payments_log:', err.message);
    return null;
  }
}

async function updateRefund(id, data, waClient = null) {
  await ensureRefundsTable();
  const refundId = Number(id);
  if (!Number.isFinite(refundId) || refundId <= 0) {
    throw new Error('ID de reembolso inválido.');
  }
  const [[existing]] = await pool.query('SELECT * FROM refunds_log WHERE id = ? LIMIT 1', [refundId]);
  if (!existing) {
    throw new Error(`No se encontró el reembolso #${refundId}.`);
  }

  const customerName = String(data.customer_name ?? existing.customer_name ?? '').trim();
  const customerPhone = String(data.customer_phone ?? existing.customer_phone ?? '').trim();
  const platform = String(data.platform ?? existing.platform ?? '').trim().toUpperCase();
  const reason = String(data.reason ?? existing.reason ?? '').trim();
  if (!customerName || !platform || !reason) {
    throw new Error('Completa cliente, plataforma y razón del reembolso.');
  }

  const origAmt = Math.max(0, Number(data.original_amount ?? existing.original_amount) || 0);
  const totalDays = Math.max(1, Number(data.total_days) || Math.max(30, Number(existing.days_used || 0) + Number(existing.days_refunded || 0)) || 30);
  const usedDays = Math.max(0, Math.min(totalDays, Number(data.days_used ?? existing.days_used) || 0));
  const rule = ['proportional', 'full', 'manual'].includes(data.rule_applied) ? data.rule_applied : (existing.rule_applied || 'proportional');
  const daysRefunded = rule === 'full' ? totalDays : Math.max(0, totalDays - usedDays);

  let grossAmount = 0;
  if (rule === 'full') {
    grossAmount = Math.round(origAmt);
  } else if (rule === 'manual') {
    grossAmount = Math.max(0, Math.round(Number(data.manual_amount ?? existing.gross_refund_amount) || 0));
  } else {
    grossAmount = Math.round(origAmt * (daysRefunded / totalDays));
  }
  if (grossAmount <= 0) {
    throw new Error('El monto bruto del reembolso debe ser mayor a $0 COP.');
  }

  const apply4x1000 = data.apply_4x1000 !== false && data.apply_4x1000 !== 0 && data.apply_4x1000 !== 'false';
  const fee4x1000 = apply4x1000 ? Math.round(grossAmount * 0.004) : 0;
  const netAmount = Math.max(0, grossAmount - fee4x1000);
  const paymentMethod = String(data.payment_method ?? existing.payment_method ?? 'Nequi / Transferencia').trim();
  const editedBy = String(data.registered_by || data.edited_by || 'Admin').trim();

  await pool.query(
    `UPDATE refunds_log
     SET customer_name = ?, customer_phone = ?, platform = ?, original_amount = ?,
         days_used = ?, days_refunded = ?, rule_applied = ?, apply_4x1000 = ?,
         fee_4x1000 = ?, gross_refund_amount = ?, net_refund_amount = ?,
         reason = ?, payment_method = ?
     WHERE id = ?`,
    [
      customerName,
      customerPhone || null,
      platform,
      origAmt,
      usedDays,
      daysRefunded,
      rule,
      apply4x1000 ? 1 : 0,
      fee4x1000,
      grossAmount,
      netAmount,
      reason,
      paymentMethod,
      refundId
    ]
  );

  if (existing.cash_flow_entry_id) {
    const cfDesc = `Reembolso ${platform} - ${customerName}${customerPhone ? ` (${customerPhone})` : ''} | ${daysRefunded}d | ${apply4x1000 ? 'Con 4x1000' : 'Sin 4x1000'} | ${reason.slice(0, 100)} [Editado]`;
    await pool.query(
      'UPDATE cash_flow_entries SET amount = ?, description = ? WHERE id = ?',
      [netAmount, cfDesc, existing.cash_flow_entry_id]
    );
  }

  let whatsappNotified = false;
  if (waClient && typeof waClient.sendMessage === 'function') {
    const ruleLabel = rule === 'full' ? 'Total 100%' : rule === 'manual' ? 'Monto manual' : `Proporcional (${daysRefunded}/${totalDays} días)`;
    const groupMsg =
      `✏️ *REEMBOLSO CORREGIDO (#${refundId})*\n\n` +
      `👤 *Cliente:* ${customerName}${customerPhone ? ` (${customerPhone})` : ''}\n` +
      `📺 *Plataforma:* ${platform}\n` +
      `📝 *Razón:* ${reason}\n\n` +
      `📊 *Nuevo Cálculo:*\n` +
      `• Antes: *$${Number(existing.net_refund_amount || 0).toLocaleString('es-CO')} COP*\n` +
      `• Valor original: $${origAmt.toLocaleString('es-CO')} COP\n` +
      `• Regla: ${ruleLabel} (${usedDays} usados → *${daysRefunded}d*)\n` +
      `• Bruto: $${grossAmount.toLocaleString('es-CO')} COP\n` +
      `• Descuento 4×1.000: ${apply4x1000 ? `-$${fee4x1000.toLocaleString('es-CO')} COP` : '$0'}\n` +
      `✅ *NUEVO TOTAL NETO:* *$${netAmount.toLocaleString('es-CO')} COP*\n\n` +
      `💳 *Medio:* ${paymentMethod} | *Editado por:* ${editedBy}`;
    try {
      await waClient.sendMessage(REFUNDS_GROUP_ID, groupMsg);
      whatsappNotified = true;
    } catch (waErr) {
      console.warn('[Refunds] No se pudo enviar corrección al grupo reembolsos:', waErr.message);
    }
  }

  const [[updated]] = await pool.query('SELECT * FROM refunds_log WHERE id = ? LIMIT 1', [refundId]);
  return { success: true, refund: updated, whatsapp_notified: whatsappNotified };
}

async function deleteRefund(id) {
  await ensureRefundsTable();
  const [rows] = await pool.query('SELECT cash_flow_entry_id FROM refunds_log WHERE id = ? LIMIT 1', [id]);
  if (rows.length > 0 && rows[0].cash_flow_entry_id) {
    await pool.query('DELETE FROM cash_flow_entries WHERE id = ?', [rows[0].cash_flow_entry_id]);
  }
  await pool.query('DELETE FROM refunds_log WHERE id = ?', [id]);
  return { success: true };
}

function normalizePlatformKey(raw) {
  if (!raw) return 'OTROS';
  const clean = raw.toUpperCase().trim();
  if (clean.includes('AMAZON') || clean.includes('PRIME')) return 'AMAZON';
  if (clean.includes('DISNEY')) return 'DISNEY';
  if (clean.includes('CLAUDE')) {
    if (clean.includes('PERSONAL') || clean.includes('WORKSPACE')) {
      return 'CLAUDE PERSONAL';
    }
    if (clean.includes('ULTRA') || clean.includes('X5') || clean.includes('5X') || clean.includes('SCALE') || clean.includes('100X')) {
      return 'CLAUDE ULTRA';
    }
    if (/PRO\s*MAX|PROMAX/i.test(clean) || clean.includes('X2') || clean.includes('2X') || clean.includes('4X') || clean.includes('6X')) {
      return 'CLAUDE PRO X2';
    }
    if (clean.includes('MAX') || clean.includes('20X') || clean.includes('25X') || clean.includes('50X') || clean.includes('200')) {
      return 'CLAUDE MAX';
    }
    return 'CLAUDE PRO';
  }
  if (clean.includes('HBO') || (clean.includes('MAX') && !clean.includes('CLAUDE'))) {
    if (clean.includes('PLATINO')) return 'HBO PLATINO';
    return 'HBO';
  }
  if (clean.includes('NETFLIX')) {
    if (clean.includes('EXTRA') || clean.includes('MIEMBRO')) return 'NETFLIX EXTRA';
    return 'NETFLIX';
  }
  if (clean.includes('SPOTIFY')) {
    if (clean.includes('OWNER') || clean.includes('DUEÑO') || clean.includes('FAMILIAR')) return 'SPOTIFY OWNER';
    return 'SPOTIFY';
  }
  if (clean.includes('YOUTUBE') || clean.includes('YOU TUBE')) {
    if (clean.includes('OWNER') || clean.includes('FAMILIAR')) return 'YOUTUBE OWNER';
    return 'YOUTUBE';
  }
  if (clean.includes('APPLE')) {
    if (clean.includes('ONE')) return 'APPLE ONE';
    return 'APPLE TV';
  }
  if (clean.includes('CRUNCHY')) return 'CRUNCHY ROLL';
  if (clean.includes('VIX')) return 'VIX';
  if (clean.includes('CANVA')) return 'CANVA';
  if (clean.includes('MICROSOFT') || clean.includes('OFFICE') || clean.includes('365')) {
    if (clean.includes('COMPARTIDA')) return 'MICROSOFT COMPARTIDA';
    return 'MICROSOFT';
  }
  if (clean.includes('PLATZI')) {
    if (clean.includes('COMPARTIDA')) return 'PLATZI COMPARTIDA';
    return 'PLATZI';
  }
  if (clean.includes('GAMMA')) return 'GAMMA';
  if (clean.includes('GEMINI')) {
    const isUltra = clean.includes('ULTRA');
    const isComp = clean.includes('COMPARTIDA') || clean.includes('NUESTRO CORREO');
    if (isUltra && isComp) return 'GEMINI ULTRA COMPARTIDA';
    if (isUltra) return 'GEMINI ULTRA';
    if (isComp) return 'GEMINI COMPARTIDA';
    return 'GEMINI';
  }
  if (clean.includes('GPT') || clean.includes('CHATGPT')) {
    if (clean.includes('200') || clean.includes('SCALE') || clean.includes('50X') || clean.includes('100X')) {
      return 'CHATGPT PRO SCALE ($200 USD)';
    }
    if (clean.includes('100') || clean.includes('20X') || clean.includes('25X') || (clean.includes('PRO') && !clean.includes('PLUS'))) {
      return 'CHATGPT PRO ($100 USD)';
    }
    if (clean.includes('4X') || clean.includes('6X') || clean.includes('X2') || clean.includes('PLUS')) {
      return 'CHATGPT PLUS (4X A 6X)';
    }
    return 'GPT';
  }
  if (clean.includes('IPTV')) return 'IPTV';
  if (clean.includes('XBOX')) return 'XBOX';
  return clean;
}

/**
 * Convierte un cobro bruto de pasarela web (con comisión Bold) al precio base aproximado del plan
 */
function normalizeWebSaleToPlanPrice(grossAmount) {
  const amt = parseFloat(grossAmount) || 0;
  if (amt <= 0) return 0;
  if (amt >= 20000 && amt <= 23500) return 20000;
  if (amt >= 30000 && amt <= 34000) return 30000;
  if (amt >= 34500 && amt <= 39500) return 35000;
  if (amt >= 58000 && amt <= 66000) return 60000;
  if (amt >= 85000 && amt <= 95000) return 88000;
  if (amt >= 98000 && amt < 110000) return 100000;
  if (amt >= 115000 && amt < 127000) return 120000;
  if (amt >= 127000 && amt <= 145000) return 130000;
  if (amt >= 180000 && amt < 197000) return 190000;
  if (amt >= 197000 && amt <= 220000) return 200000;
  if (amt >= 240000 && amt <= 270000) return 250000;
  return Math.round((amt * (1 - 0.03904)) - 900);
}

/**
 * Calcula la contabilidad consolidando:
 * 1. Clientes activos (ingreso diario normalizado con combos reales y verificación de pago real en subplanes de IA).
 * 2. Costos de perfiles/cuentas activas (egreso diario normalizado y modelo Excel con conteo real de cuentas matriz).
 * 3. Transacciones reales de cash_flow_entries registradas en el día.
 * 4. Auditoría de Red Flags para cuentas de alto costo ($100 USD / $200 USD) con déficit o clientes sub-facturados.
 */
async function calculateDailyAccounting() {
  const prices = await getPrices();
  const costs = await getCosts();
  const clients = await fetchCustomersData();
  const fxInfo = await getUsdToCopRate();
  const now = new Date();
  now.setHours(0, 0, 0, 0);

  // Cargar historial de ventas web aprobadas y pagos validados recientes (45d) para cruzar cuánto pagó realmente cada cliente en subplanes de IA
  const webSalesByPhone = {};
  try {
    const [webSales] = await pool.query(
      'SELECT whatsapp, platformName, amount, approvedAt FROM web_sales_approved ORDER BY approvedAt DESC'
    );
    webSales.forEach(s => {
      const digits = String(s.whatsapp || '').replace(/\D/g, '').slice(-10);
      if (digits.length >= 7) {
        if (!webSalesByPhone[digits]) webSalesByPhone[digits] = [];
        webSalesByPhone[digits].push(s);
      }
    });
  } catch (err) {
    console.warn('[Accounting] No se pudo consultar web_sales_approved para cruce de subplanes:', err.message);
  }

  const validatedPaymentsList = [];
  const validatedPaymentsByPhone = {};
  try {
    const [valPayments] = await pool.query(
      `SELECT phone, platform, excel_row, amount, duration_months, created_at
       FROM validated_payments_log
       WHERE amount > 0 AND created_at >= DATE_SUB(NOW(), INTERVAL 45 DAY)
       ORDER BY id DESC`
    );
    valPayments.forEach(vp => {
      validatedPaymentsList.push(vp);
      const digits = String(vp.phone || '').replace(/\D/g, '').slice(-10);
      if (digits.length >= 7) {
        if (!validatedPaymentsByPhone[digits]) validatedPaymentsByPhone[digits] = [];
        validatedPaymentsByPhone[digits].push(vp);
      }
    });
  } catch (err) {
    console.warn('[Accounting] No se pudo consultar validated_payments_log para cruce de subplanes:', err.message);
  }

  // Crear mapas rápidos para búsqueda
  const priceMap = {};
  prices.forEach(p => {
    const normKey = normalizePlatformKey(p.platform);
    priceMap[normKey] = parseFloat(p.normal_price);
    priceMap[p.platform.toUpperCase().trim()] = parseFloat(p.normal_price);
  });

  const dailyAccounting = {};

  // Inicializar todas las plataformas conocidas con valores en cero
  prices.forEach(p => {
    const plat = normalizePlatformKey(p.platform);
    if (!dailyAccounting[plat]) {
      dailyAccounting[plat] = {
        platform: plat,
        ingreso_total: 0,
        egreso_total: 0,
        ganancia_porcentaje: 0,
        egreso_porcentaje: 0,
        utilidad_total: 0,
        indicador_gan: 0,
        active_profiles: 0
      };
    }
  });

  // Contabilizar también todas las filas (ocupadas o libres) por cuenta matriz para auditoría de stock y costo real
  const masterAccountsInventory = {};
  const distinctMasterEmailsByPlat = {};
  clients.forEach(c => {
    const rawStream = (c.Streaming || '').toString().trim();
    const rawEmail = (c.correo || '').toString().trim().toLowerCase();
    if (!rawStream) return;
    const platKey = normalizePlatformKey(rawStream);
    if (rawEmail && !rawEmail.startsWith('http')) {
      if (!distinctMasterEmailsByPlat[platKey]) distinctMasterEmailsByPlat[platKey] = new Set();
      distinctMasterEmailsByPlat[platKey].add(rawEmail);

      const invKey = `${platKey}::${rawEmail}`;
      const rowHasPass = Boolean(String(c['contraseña'] || c.contrasena || '').trim());
      const expDateObj = getJsDateFromExcel(c.vencimiento || c.deben);
      const expMs = expDateObj && !isNaN(expDateObj.getTime()) ? expDateObj.getTime() : 0;

      if (!masterAccountsInventory[invKey]) {
        masterAccountsInventory[invKey] = {
          platform: platKey,
          email: (c.correo || '').toString().trim(),
          total_slots: 0,
          occupied_slots: 0,
          has_password: false,
          latest_exp_ms: 0,
          expiration_date: c.vencimiento || null,
          clients: []
        };
      }
      if (rowHasPass) masterAccountsInventory[invKey].has_password = true;
      if (expMs > masterAccountsInventory[invKey].latest_exp_ms) {
        masterAccountsInventory[invKey].latest_exp_ms = expMs;
        masterAccountsInventory[invKey].expiration_date = c.vencimiento || masterAccountsInventory[invKey].expiration_date;
      }
      masterAccountsInventory[invKey].total_slots += 1;
    }
  });

  // 1. Filtrar clientes activos
  const activeClients = [];
  clients.forEach(c => {
    const clientNameStr = (c.Nombre || c.nombre || '').toString().trim();
    const clientPhoneStr = (c.whatsapp || c.numero || '').toString().trim();
    // Un cupo está ocupado por un cliente si tiene nombre (distinto de 'libre') o teléfono
    const hasClientOccupant = Boolean(
      (clientNameStr && clientNameStr.toLowerCase() !== 'libre') ||
      clientPhoneStr
    );
    const hasStreaming = Boolean((c.Streaming || '').toString().trim());
    if (!hasClientOccupant || !hasStreaming) {
      return;
    }

    const dateVal = c.deben || c.vencimiento;
    let isActive = false;
    if (dateVal) {
      const venc = getJsDateFromExcel(dateVal);
      if (venc && !isNaN(venc.getTime())) {
        venc.setHours(0, 0, 0, 0);
        if (venc.getTime() >= now.getTime()) {
          isActive = true;
        }
      }
    } else {
      isActive = true;
    }
    if (isActive) activeClients.push(c);
  });

  // 2. Agrupar por cliente para detectar combos reales
  const clientGroups = {};
  activeClients.forEach(c => {
    const phone = String(c.numero || c.whatsapp || '').replace(/\D/g, '').slice(-10);
    const key = phone.length >= 7 ? phone : (c.Nombre || c.nombre || 'cliente_general');
    if (!clientGroups[key]) clientGroups[key] = [];
    clientGroups[key].push(c);
  });

  // Control para CLAUDE MAX ($200 USD): sabemos que en jordimemesmomazosdick@gmail.com solo 1 persona sin registro web pagó los $250.000 COP
  let claudeMaxFullPayerCounted = false;

  // 3. Procesar cada grupo de cliente aplicando la regla de descuento de combo y cruce real de subplanes
  Object.values(clientGroups).forEach(group => {
    const isCombo = group.length > 1;
    group.forEach((c, idx) => {
      const platKey = normalizePlatformKey(c.Streaming);
      const phoneDigits = String(c.numero || c.whatsapp || '').replace(/\D/g, '').slice(-10);
      const rawEmail = (c.correo || '').toString().trim().toLowerCase();
      const clientNameLower = `${c.Nombre || c.nombre || ''} ${c.apellido || c.Apellido || ''}`.toLowerCase();

      let price = 0;
      let paymentSource = 'Catálogo Contabilidad';

      // Prioridad 1: En subplanes de Claude, ChatGPT y Gemini Ultra, cruzar con pago web reciente (<= 45 días), pagos validados o notas explícitas
      const isAiSubplan = ['CLAUDE PRO', 'CLAUDE PRO X2', 'CLAUDE ULTRA', 'CLAUDE MAX', 'GPT', 'CHATGPT PLUS (4X A 6X)', 'CHATGPT PRO ($100 USD)', 'CHATGPT PRO SCALE ($200 USD)', 'GEMINI ULTRA', 'GEMINI ULTRA COMPARTIDA'].includes(platKey);
      if (price <= 0 && isAiSubplan) {
        const clientSales = phoneDigits.length >= 7 ? (webSalesByPhone[phoneDigits] || []) : [];
        const isClaudePlat = platKey.includes('CLAUDE');
        const isGeminiPlat = platKey.includes('GEMINI');
        const matchesFamily = (rawPlatName) => {
          const pName = String(rawPlatName || '').toUpperCase();
          if (isClaudePlat) return pName.includes('CLAUDE');
          if (isGeminiPlat) return pName.includes('GEMINI');
          return pName.includes('GPT') || pName.includes('CHATGPT');
        };
        const cutoffMs = Date.now() - 45 * 86400000;
        const matchingSale = clientSales.find(s => {
          if (!matchesFamily(s.platformName)) return false;
          const approvedMs = s.approvedAt ? new Date(s.approvedAt).getTime() : 0;
          return approvedMs >= cutoffMs;
        });

        const obsStr = String(c.observaciones || '');
        if (matchingSale) {
          // Si fue un combo en una sola orden (ej. YouTube + Claude Max), descontar el otro servicio
          const pNameUpper = (matchingSale.platformName || '').toUpperCase();
          if (pNameUpper.includes(',') && matchingSale.amount > 65000 && matchingSale.amount < 80000) {
            price = 60000;
          } else {
            price = normalizeWebSaleToPlanPrice(matchingSale.amount);
          }
          paymentSource = `Pago Web ($${Number(matchingSale.amount).toLocaleString('es-CO')})`;
        } else {
          const rowNumInt = Number(c._rowNumber || c.rowNumber || 0);
          const phoneValPayments = phoneDigits.length >= 7 ? (validatedPaymentsByPhone[phoneDigits] || []) : [];
          const matchedValPayment =
            (rowNumInt > 0 && validatedPaymentsList.find(vp => Number(vp.excel_row) === rowNumInt && matchesFamily(vp.platform))) ||
            phoneValPayments.find(vp => matchesFamily(vp.platform));

          if (matchedValPayment && Number(matchedValPayment.amount) > 0) {
            const monthlyAmt = Math.round(Number(matchedValPayment.amount) / Math.max(1, Number(matchedValPayment.duration_months || 1)));
            if (monthlyAmt > 0) {
              price = monthlyAmt;
              paymentSource = `Pago Validado ($${monthlyAmt.toLocaleString('es-CO')})`;
            }
          }
          if (price <= 0) {
            const obsAmtMatch = obsStr.match(/\(\$\s*([\d.]{5,9})\)/);
            if (obsAmtMatch) {
              const parsedObsAmt = parseInt(obsAmtMatch[1].replace(/\./g, ''), 10);
              if (Number.isFinite(parsedObsAmt) && parsedObsAmt >= 5000) {
                price = parsedObsAmt;
                paymentSource = `Nota Excel ($${parsedObsAmt.toLocaleString('es-CO')})`;
              }
            }
          }
          if (price <= 0 && platKey === 'CLAUDE ULTRA' && /paga\s+(la\s+)?max\b/i.test(obsStr) && !/x5|5x/i.test(obsStr)) {
            price = priceMap['CLAUDE MAX'] || 120000;
            paymentSource = 'Catálogo por nota (Claude Max)';
          }
        }
      }

      // Prioridad 2: Catálogo oficial streaming_prices con regla de descuento de combo (-$1.000 desde la segunda plataforma)
      if (price <= 0) {
        const basePrice = priceMap[platKey] || priceMap[c.Streaming] || 10000;
        if (isCombo && idx > 0) {
          price = Math.max(1000, basePrice - 1000);
        } else {
          price = basePrice;
        }
        paymentSource = 'Catálogo Contabilidad';
      }

      if (!dailyAccounting[platKey]) {
        dailyAccounting[platKey] = {
          platform: platKey,
          ingreso_total: 0,
          egreso_total: 0,
          ganancia_porcentaje: 0,
          egreso_porcentaje: 0,
          utilidad_total: 0,
          indicador_gan: 0,
          active_profiles: 0
        };
      }

      const dailyIncome = price / 30;
      dailyAccounting[platKey].ingreso_total += dailyIncome;
      dailyAccounting[platKey].active_profiles += 1;
      dailyAccounting[platKey].monthly_client_income = (dailyAccounting[platKey].monthly_client_income || 0) + price;

      // Registrar cliente en el inventario de la cuenta matriz para la auditoría de Red Flags
      if (rawEmail && !rawEmail.startsWith('http')) {
        const invKey = `${platKey}::${rawEmail}`;
        if (masterAccountsInventory[invKey]) {
          masterAccountsInventory[invKey].occupied_slots += 1;
          masterAccountsInventory[invKey].clients.push({
            rowNumber: c.rowNumber,
            name: `${(c.Nombre || '').trim()} ${(c.apellido || '').trim()}`.trim() || 'Cliente',
            phone: phoneDigits,
            paid_amount: price,
            expected_amount: priceMap[platKey] || price,
            source: paymentSource,
            notes: c.observaciones || ''
          });
        }
      }
    });
  });

  // 2. Procesar egresos e inventario necesario según costos de cuentas configurados (streaming_costs)
  // Priorizar siempre la fila base de catálogo (provider IS NULL, id más bajo) para evitar que renovaciones individuales o costos compuestos sobrescriban el costo base
  const sortedCosts = [...costs].sort((a, b) => {
    const aIsBase = !a.provider || String(a.provider).trim() === '' ? 0 : 1;
    const bIsBase = !b.provider || String(b.provider).trim() === '' ? 0 : 1;
    if (aIsBase !== bIsBase) return aIsBase - bIsBase;
    return (Number(a.id) || 0) - (Number(b.id) || 0);
  });

  const costMap = {};
  sortedCosts.forEach(cost => {
    const plat = cost.platform.toUpperCase().trim();
    if (!costMap[plat]) {
      costMap[plat] = {
        total_cost: parseFloat(cost.total_cost) || 0,
        profile_slots: cost.profile_slots || 1,
        duration_days: cost.duration_days || 30,
        email: cost.email || ''
      };
    }
  });

  // Aplicar conversión Forex en vivo + 0.45% comisión Nu Mastercard a los planes facturados en USD
  Object.entries(USD_PRICED_PLATFORMS).forEach(([usdPlat, usdAmount]) => {
    const dynamicCopCost = Math.round(usdAmount * fxInfo.effective_rate);
    if (!costMap[usdPlat]) {
      costMap[usdPlat] = {
        total_cost: dynamicCopCost,
        profile_slots: 5,
        duration_days: 31,
        email: '',
        usd_price: usdAmount
      };
    } else {
      costMap[usdPlat].total_cost = dynamicCopCost;
      costMap[usdPlat].usd_price = usdAmount;
    }
  });

  // Lista de plataformas cuyo costo ya está implícito en la cuenta matriz principal
  const IMPLICIT_COST_PLATFORMS = new Set([
    'SPOTIFY OWNER',
    'YOUTUBE OWNER',
    'APPLE TV',
    'MICROSOFT COMPARTIDA',
    'GEMINI COMPARTIDA',
    'GEMINI ULTRA COMPARTIDA',
    'PLATZI COMPARTIDA',
    'CLAUDE PERSONAL'
  ]);

  // Calcular egresos unitarios y egresos totales de inventario según perfiles activos y cuentas matriz reales
  Object.keys(dailyAccounting).forEach(plat => {
    const item = dailyAccounting[plat];
    const costInfo = costMap[plat] || { total_cost: 0, profile_slots: 1, duration_days: 30 };
    const isImplicit = IMPLICIT_COST_PLATFORMS.has(plat) || costInfo.total_cost === 0;

    item.is_implicit_cost = isImplicit;

    if (isImplicit) {
      item.accounts_needed = 0;
      item.monthly_inventory_cost = 0;
      item.egreso_total = 0;
      item.unit_daily_cost = 0;
    } else {
      const slots = costInfo.profile_slots || 1;
      const duration = costInfo.duration_days || 30;
      const theoreticalAccounts = item.active_profiles > 0 ? Math.ceil(item.active_profiles / slots) : 0;
      const todayStartMs = now.getTime();
      const isMasterAccountBillable = (inv) => Boolean(
        inv && (inv.occupied_slots > 0 || (inv.has_password && inv.latest_exp_ms >= todayStartMs))
      );
      // Contar únicamente cuentas maestras vigentes o con clientes ocupados (excluyendo vacías sin contraseña/vencidas)
      const billableMasterCount = Object.values(masterAccountsInventory)
        .filter(inv => inv.platform === plat && isMasterAccountBillable(inv))
        .length;
      const realEmailsCount = billableMasterCount > 0
        ? billableMasterCount
        : (distinctMasterEmailsByPlat[plat] ? distinctMasterEmailsByPlat[plat].size : 0);
      // Si la plataforma es de múltiples perfiles por correo (slots > 1) y tiene correos maestros en Excel, usar el conteo real de cuentas en Excel
      const accountsNeeded = item.active_profiles > 0
        ? (slots > 1 && realEmailsCount > 0 ? realEmailsCount : theoreticalAccounts)
        : 0;
      
      item.accounts_needed = accountsNeeded;
      item.monthly_inventory_cost = duration > 0 ? (accountsNeeded * costInfo.total_cost * (30 / duration)) : (accountsNeeded * costInfo.total_cost);
      item.egreso_total = item.monthly_inventory_cost / 30;
      item.unit_daily_cost = accountsNeeded > 0 && duration > 0 ? ((costInfo.total_cost / slots / duration) * slots) : 0;
    }
  });

  // Construir auditoría de Red Flags para todas las cuentas matriz con pérdida o sub-facturación en subplanes
  const redFlags = [];
  const todayRedFlagMs = now.getTime();
  Object.values(masterAccountsInventory).forEach(inv => {
    if (IMPLICIT_COST_PLATFORMS.has(inv.platform) || inv.platform === 'NETFLIX EXTRA') return;
    if (inv.occupied_slots === 0 && (!inv.has_password || inv.latest_exp_ms < todayRedFlagMs)) return;
    const isAiPlat = inv.platform.includes('CLAUDE') || inv.platform.includes('GPT') || inv.platform.includes('CHATGPT') || inv.platform.includes('GEMINI');
    const costInfo = costMap[inv.platform] || { total_cost: 85000, profile_slots: inv.total_slots || 5, duration_days: 30 };
    if (!costInfo.total_cost || costInfo.total_cost <= 0) return;
    const monthlyAccountCost = Math.round(costInfo.total_cost * (30 / (costInfo.duration_days || 30)));
    const realMonthlyIncome = inv.clients.reduce((sum, cl) => sum + cl.paid_amount, 0);
    const expectedPricePerSlot = priceMap[inv.platform] || 20000;
    const netBalance = realMonthlyIncome - monthlyAccountCost;
    // Ignorar descuentos normales de combo ($500 - $5.000 COP); marcar solo cuando pagaron el precio de un tier inferior en subplanes IA
    const underpayingClients = isAiPlat ? inv.clients.filter(cl => cl.paid_amount < (expectedPricePerSlot - 6000)) : [];

    const usdPrice = USD_PRICED_PLATFORMS[inv.platform] || 0;
    let usdTier = (costInfo.duration_days || 30) >= 180 ? 'COP Anual' : 'COP Matriz';
    if (usdPrice > 0) usdTier = `$${usdPrice} USD`;
    else if (isAiPlat && costInfo.total_cost >= 700000) usdTier = '$200 USD';
    else if (isAiPlat && costInfo.total_cost >= 350000) usdTier = '$100 USD';
    else if (isAiPlat) usdTier = '$20 USD';

    // Marcar como Red Flag si la cuenta da pérdida (netBalance < 0), cuesta >= $100 USD, o tiene clientes alojados de un tier inferior
    if (netBalance < 0 || usdPrice >= 100 || (isAiPlat && costInfo.total_cost >= 350000) || underpayingClients.length > 0) {
      let alertReason = '';
      if (underpayingClients.length > 0 && netBalance < 0) {
        alertReason = `Cuenta ${usdTier} ($${monthlyAccountCost.toLocaleString('es-CO')} COP/mes) con ${inv.occupied_slots}/${inv.total_slots} cupos ocupados: recaudo de $${realMonthlyIncome.toLocaleString('es-CO')} (incluye ${underpayingClients.length} cupo(s) por debajo de $${expectedPricePerSlot.toLocaleString('es-CO')}) no cubre el costo mensual.`;
      } else if (underpayingClients.length > 0) {
        alertReason = `Tiene ${underpayingClients.length} cliente(s) que pagaron tarifa de plan inferior ($${underpayingClients[0].paid_amount.toLocaleString('es-CO')}) en cuenta de $${expectedPricePerSlot.toLocaleString('es-CO')}/cupo.`;
      } else if (netBalance < 0) {
        alertReason = `Ingresos actuales ($${realMonthlyIncome.toLocaleString('es-CO')} con ${inv.occupied_slots}/${inv.total_slots} cupos) no cubren el costo de la cuenta matriz ($${monthlyAccountCost.toLocaleString('es-CO')}).`;
      } else {
        alertReason = `Cuenta de alto costo (${usdTier}, $${monthlyAccountCost.toLocaleString('es-CO')}/mes) en seguimiento: recaudo actual $${realMonthlyIncome.toLocaleString('es-CO')} (${inv.occupied_slots}/${inv.total_slots} cupos).`;
      }

      redFlags.push({
        platform: inv.platform,
        email: inv.email,
        usd_tier: usdTier,
        occupied_slots: inv.occupied_slots,
        total_slots: inv.total_slots,
        base_cost: costInfo.total_cost,
        monthly_cost: monthlyAccountCost,
        real_monthly_income: realMonthlyIncome,
        net_balance: netBalance,
        expected_slot_price: expectedPricePerSlot,
        severity: netBalance < -100000 ? 'critical' : (netBalance < 0 ? 'high' : 'warning'),
        reason: alertReason,
        clients: inv.clients
      });
    }
  });
  redFlags.sort((a, b) => a.net_balance - b.net_balance);

  // 3. Procesar egresos adicionales u otros registrados del día en cash_flow_entries (flujo de caja real)
  // Nota: NOMINA y REEMBOLSO se contabilizan en sus propios módulos mensuales (Nómina Asesores / Reembolsos)
  // y NO deben mezclarse dentro de Egreso Cuentas Matriz (Inventario).
  const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
  const [entries] = await pool.query(
    'SELECT * FROM cash_flow_entries WHERE entry_date = ?',
    [todayStr]
  );
  
  entries.forEach(entry => {
    const plat = entry.platform ? entry.platform.toUpperCase().trim() : 'OTROS';
    if (plat === 'NOMINA' || plat === 'REEMBOLSO') return;
    if (!dailyAccounting[plat]) {
      dailyAccounting[plat] = {
        platform: entry.platform || 'OTROS',
        ingreso_total: 0,
        egreso_total: 0,
        ganancia_porcentaje: 0,
        egreso_porcentaje: 0,
        utilidad_total: 0,
        indicador_gan: 0,
        active_profiles: 0,
        accounts_needed: 0,
        monthly_inventory_cost: 0,
        is_cash_flow_only: true
      };
    } else {
      dailyAccounting[plat].has_cash_flow = true;
    }

    const amount = parseFloat(entry.amount);
    if (entry.type === 'income') {
      if (dailyAccounting[plat].is_cash_flow_only) {
        dailyAccounting[plat].ingreso_total += amount;
        dailyAccounting[plat].monthly_client_income = (dailyAccounting[plat].monthly_client_income || 0) + amount;
      } else {
        dailyAccounting[plat].today_cash_income = (dailyAccounting[plat].today_cash_income || 0) + amount;
      }
    } else {
      if (dailyAccounting[plat].is_cash_flow_only) {
        dailyAccounting[plat].egreso_total += amount;
        dailyAccounting[plat].monthly_inventory_cost = (dailyAccounting[plat].monthly_inventory_cost || 0) + amount;
      } else {
        dailyAccounting[plat].today_cash_expense = (dailyAccounting[plat].today_cash_expense || 0) + amount;
      }
    }
  });

  // 3.5 Integrar Claude Personal (/claude workspace: usuarios pagos + consumo real API Anthropic del mes en curso)
  const currentMonthStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date()).slice(0, 7);
  try {
    const [[cwUserStats]] = await pool.query(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(monthly_price), 0) AS total_income
       FROM claude_workspace_users
       WHERE status = 'active'
         AND LOWER(COALESCE(plan_name, '')) NOT LIKE '%interno%'
         AND LOWER(COALESCE(username, '')) NOT LIKE '%.demo'
         AND (
           expires_at IS NULL
           OR expires_at >= NOW()
           OR DATE_FORMAT(created_at, '%Y-%m') = ?
         )`,
      [currentMonthStr]
    );
    const [[cwUsageStats]] = await pool.query(
      `SELECT COUNT(*) AS calls, COALESCE(SUM(cost_usd), 0) AS total_usd
       FROM claude_workspace_usage_logs
       WHERE created_at >= ?`,
      [`${currentMonthStr}-01 00:00:00`]
    );

    const cwCount = Number(cwUserStats?.cnt || 0);
    const cwIncome = Number(cwUserStats?.total_income || 0);
    const apiCostUsd = Number(cwUsageStats?.total_usd || 0);
    const apiCallsCount = Number(cwUsageStats?.calls || 0);

    // Los tokens consumidos en /claude salen de las suscripciones existentes de Claude Max y Claude Ultra;
    // por ello el egreso adicional es $0 (costo implícito), conservando api_cost_usd solo como telemetría informativa.
    if (cwCount > 0 || cwIncome > 0 || apiCallsCount > 0) {
      dailyAccounting['CLAUDE PERSONAL'] = {
        platform: 'CLAUDE PERSONAL',
        ingreso_total: cwIncome / 30,
        egreso_total: 0,
        ganancia_porcentaje: 0,
        egreso_porcentaje: 0,
        utilidad_total: 0,
        indicador_gan: 0,
        active_profiles: cwCount,
        monthly_client_income: cwIncome,
        is_implicit_cost: true,
        is_api_workspace: true,
        accounts_needed: 0,
        monthly_inventory_cost: 0,
        unit_daily_cost: 0,
        api_cost_usd: Number(apiCostUsd.toFixed(4)),
        api_calls_count: apiCallsCount
      };
    }
  } catch (errCw) {
    console.warn('[Accounting Service] Advertencia integrando Claude Personal:', errCw.message);
  }

  // 3.6 Reembolsos reales netos del mes en curso (refunds_log) agrupados por plataforma
  let monthlyRefunds = 0;
  let monthlyRefundsCount = 0;
  const refundsByPlatform = {};
  try {
    await ensureRefundsTable();
    const [refRows] = await pool.query(
      'SELECT platform, COUNT(*) as cnt, COALESCE(SUM(net_refund_amount), 0) as total FROM refunds_log WHERE DATE_FORMAT(refund_date, "%Y-%m") = ? GROUP BY platform',
      [currentMonthStr]
    );
    (refRows || []).forEach(refRow => {
      const refAmount = Number(refRow?.total || 0);
      const refCnt = Number(refRow?.cnt || 0);
      const normPlat = normalizePlatformKey(refRow?.platform || 'OTROS');
      monthlyRefunds += refAmount;
      monthlyRefundsCount += refCnt;
      if (!refundsByPlatform[normPlat]) {
        refundsByPlatform[normPlat] = { total: 0, count: 0 };
      }
      refundsByPlatform[normPlat].total += refAmount;
      refundsByPlatform[normPlat].count += refCnt;
    });
  } catch (errRef) {
    console.error('[Accounting Service] Error al consultar reembolsos del mes:', errRef.message);
  }

  // 3.5 Incluir ingresos reales de productos no-Excel (ej. BOT SAAS / Kromex) de los últimos 30 días
  try {
    const [saasCashRows] = await pool.query(
      `SELECT UPPER(TRIM(platform)) AS platform,
              COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS inc,
              COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS exp,
              COUNT(CASE WHEN type = 'income' THEN 1 END) AS inc_cnt
       FROM cash_flow_entries
       WHERE UPPER(platform) LIKE '%SAAS%'
         AND entry_date >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)
       GROUP BY UPPER(TRIM(platform))`
    );
    (saasCashRows || []).forEach(sr => {
      const platName = String(sr.platform || 'BOT SAAS').trim();
      const inc = Number(sr.inc || 0);
      const exp = Number(sr.exp || 0);
      if (inc <= 0 && exp <= 0) return;
      if (!dailyAccounting[platName]) {
        dailyAccounting[platName] = {
          platform: platName,
          ingreso_total: inc / 30,
          egreso_total: exp / 30,
          monthly_client_income: inc,
          monthly_inventory_cost: exp,
          active_clients: Number(sr.inc_cnt || 0),
          active_accounts: 0,
          is_cash_flow_only: true
        };
      }
    });
  } catch (errSaas) {
    console.error('[Accounting Service] Error al consultar ingresos BOT SAAS:', errSaas.message);
  }

  // 4. Calcular Totales, Ganancia %, Egreso % y Utilidades
  const rows = Object.values(dailyAccounting);
  let globalIngresoTotal = 0;
  let globalEgresoTotal = 0;
  let globalMonthlyIncome = 0;
  let globalMonthlyCost = 0;
  
  rows.forEach(r => {
    r.monthly_income = r.monthly_client_income !== undefined ? r.monthly_client_income : (r.is_cash_flow_only ? r.ingreso_total : (r.ingreso_total * 30));
    r.monthly_expense = r.monthly_inventory_cost !== undefined ? r.monthly_inventory_cost : (r.is_cash_flow_only ? r.egreso_total : (r.egreso_total * 30));

    const platKeyNorm = normalizePlatformKey(r.platform);
    const platRefund = refundsByPlatform[platKeyNorm] || { total: 0, count: 0 };
    r.monthly_refunds = platRefund.total;
    r.monthly_refunds_count = platRefund.count;
    r.monthly_profit_gross = r.monthly_income - r.monthly_expense;
    r.monthly_profit = r.monthly_income - r.monthly_expense - r.monthly_refunds;

    globalIngresoTotal += r.ingreso_total;
    globalEgresoTotal += r.egreso_total;
    globalMonthlyIncome += r.monthly_income;
    globalMonthlyCost += r.monthly_expense;
  });

  rows.forEach(r => {
    r.utilidad_total = r.ingreso_total - r.egreso_total - ((r.monthly_refunds || 0) / 30);
    
    // % de Ganancia sobre el ingreso global
    r.ganancia_porcentaje = globalIngresoTotal > 0 ? (r.ingreso_total / globalIngresoTotal) * 100 : 0;
    
    // % de Egreso sobre el egreso global
    r.egreso_porcentaje = globalEgresoTotal > 0 ? (r.egreso_total / globalEgresoTotal) * 100 : 0;
    
    // Indicador Ganancia (Margen de utilidad neta sobre el costo de la propia plataforma mensual)
    const netMonthly = r.monthly_profit !== undefined ? r.monthly_profit : (r.monthly_income - r.monthly_expense);
    if (r.monthly_expense > 0) {
      r.indicador_gan = (netMonthly / r.monthly_expense) * 100;
    } else if (r.monthly_income > 0) {
      // Plataforma con costo implícito en cuenta matriz (Spotify/YouTube familiar, etc.): 100% de margen limpio (descontando reembolsos si existen)
      r.indicador_gan = ((r.monthly_income - (r.monthly_refunds || 0)) / r.monthly_income) * 100;
    } else {
      r.indicador_gan = 0;
    }
  });

  const globalUtilidadTotal = globalIngresoTotal - globalEgresoTotal;
  const globalPorcentajeUtilidad = globalIngresoTotal > 0 ? (globalUtilidadTotal / globalIngresoTotal) * 100 : 0;
  const globalMonthlyProfit = globalMonthlyIncome - globalMonthlyCost;

  // Proyección de nómina y salarios de asesores (activos + liquidaciones/adelantos pagados este mes a inactivos)
  let salariesProjection = null;
  try {
    salariesProjection = await getEstimatedSalariesProjection();
  } catch (errSal) {
    console.error('[Accounting Service] Error al obtener proyección salarios:', errSal.message);
  }

  const projectedSalariesAmount = salariesProjection ? salariesProjection.projected_monthly : 2600000;
  const otherFixedInfra =
    FIXED_INFRA_BREAKDOWN.deudas_proyectos +
    FIXED_INFRA_BREAKDOWN.vps +
    FIXED_INFRA_BREAKDOWN.deepseek;
  const netBeforePila = Math.max(
    0,
    globalMonthlyProfit - projectedSalariesAmount - otherFixedInfra - monthlyRefunds
  );
  const pilaEstimate = calculatePilaEstimate(netBeforePila);
  const fixedInfraBreakdown = {
    ...FIXED_INFRA_BREAKDOWN,
    manejo_empresarial_ccb: pilaEstimate.total
  };
  const fixedInfraItems = FIXED_INFRA_ITEMS.map(item =>
    item.key === 'manejo_empresarial_ccb'
      ? {
          ...item,
          label: `Manejo Empresarial y CCB (IBC 40%: $${pilaEstimate.ibc_40.toLocaleString('es-CO')})`,
          amount: pilaEstimate.total
        }
      : item
  );
  const fixedInfraMonthly = Object.values(fixedInfraBreakdown).reduce((sum, val) => sum + val, 0);
  const monthlyProfitPostSalaries = globalMonthlyProfit - projectedSalariesAmount - fixedInfraMonthly - monthlyRefunds;
  const dailyProfitPostSalaries = monthlyProfitPostSalaries / 30;

  const activeRows = rows.filter(r => r.ingreso_total > 0 || r.egreso_total > 0);

  // Agrupación por familias ligadas (cuentas matriz + derivados/owner/extra)
  const FAMILY_MAP = {
    'NETFLIX': 'NETFLIX (Base + Extra)',
    'NETFLIX EXTRA': 'NETFLIX (Base + Extra)',
    'APPLE ONE': 'APPLE (One + TV/Owner)',
    'APPLE TV': 'APPLE (One + TV/Owner)',
    'SPOTIFY': 'SPOTIFY (Normal + Owner)',
    'SPOTIFY OWNER': 'SPOTIFY (Normal + Owner)',
    'YOUTUBE': 'YOUTUBE (Normal + Owner)',
    'YOUTUBE OWNER': 'YOUTUBE (Normal + Owner)',
    'PLATZI': 'PLATZI (Full + Compartida)',
    'PLATZI COMPARTIDA': 'PLATZI (Full + Compartida)',
    'MICROSOFT': 'MICROSOFT (Normal + Compartida)',
    'MICROSOFT COMPARTIDA': 'MICROSOFT (Normal + Compartida)',
    'GEMINI': 'GEMINI (Normal + Compartida)',
    'GEMINI COMPARTIDA': 'GEMINI (Normal + Compartida)',
    'GEMINI ULTRA': 'GEMINI ULTRA (Familiar + Compartida)',
    'GEMINI ULTRA COMPARTIDA': 'GEMINI ULTRA (Familiar + Compartida)',
    'CLAUDE PERSONAL': 'CLAUDE PERSONAL (Web / API)'
  };

  const familiesMap = {};
  activeRows.forEach(r => {
    const familyName = FAMILY_MAP[r.platform] || r.platform;
    if (!familiesMap[familyName]) {
      familiesMap[familyName] = {
        family: familyName,
        members: [],
        active_profiles: 0,
        accounts_needed: 0,
        monthly_income: 0,
        monthly_expense: 0,
        monthly_refunds: 0,
        monthly_refunds_count: 0,
        ingreso_total: 0,
        egreso_total: 0,
        utilidad_total: 0,
        is_api_workspace: false,
        api_cost_usd: 0,
        api_calls_count: 0,
        children: []
      };
    }
    const f = familiesMap[familyName];
    f.members.push(r.platform);
    f.active_profiles += Number(r.active_profiles || 0);
    f.accounts_needed += Number(r.accounts_needed || 0);
    f.monthly_income += Number(r.monthly_income || 0);
    f.monthly_expense += Number(r.monthly_expense || 0);
    f.monthly_refunds += Number(r.monthly_refunds || 0);
    f.monthly_refunds_count += Number(r.monthly_refunds_count || 0);
    f.ingreso_total += Number(r.ingreso_total || 0);
    f.egreso_total += Number(r.egreso_total || 0);
    f.utilidad_total += Number(r.utilidad_total || 0);
    if (r.is_api_workspace) f.is_api_workspace = true;
    f.api_cost_usd += Number(r.api_cost_usd || 0);
    f.api_calls_count += Number(r.api_calls_count || 0);
    f.children.push(r);
  });

  const families = Object.values(familiesMap)
    .map(f => {
      const monthly_profit_gross = f.monthly_income - f.monthly_expense;
      const monthly_profit = f.monthly_income - f.monthly_expense - f.monthly_refunds;
      const margin_pct = f.monthly_income > 0 ? (monthly_profit / f.monthly_income) * 100 : 0;
      const indicador_gan = f.monthly_expense > 0
        ? (monthly_profit / f.monthly_expense) * 100
        : (f.monthly_income > 0 ? ((f.monthly_income - f.monthly_refunds) / f.monthly_income) * 100 : 0);
      return {
        ...f,
        monthly_profit_gross,
        monthly_profit,
        margin_pct,
        indicador_gan
      };
    })
    .sort((a, b) => b.monthly_income - a.monthly_income);

  return {
    rows: activeRows,
    families,
    red_flags: redFlags,
    fx_rate: fxInfo,
    totals: {
      ingreso_total: globalIngresoTotal,
      egreso_total: globalEgresoTotal,
      utilidad_total: globalUtilidadTotal,
      porcentaje_utilidad: globalPorcentajeUtilidad,
      mensual_ingreso: globalMonthlyIncome,
      mensual_egreso: globalMonthlyCost,
      mensual_utilidad: globalMonthlyProfit,
      mensual_utilidad_neta_cartera: globalMonthlyProfit - monthlyRefunds,
      diario_utilidad_neta_cartera: (globalMonthlyProfit - monthlyRefunds) / 30,
      fixed_infra_monthly: fixedInfraMonthly,
      fixed_infra_breakdown: fixedInfraBreakdown,
      pila_estimate: pilaEstimate,
      fixed_infra_items: fixedInfraItems,
      monthly_refunds: monthlyRefunds,
      monthly_refunds_count: monthlyRefundsCount,
      salaries_projection: salariesProjection,
      mensual_utilidad_post_salarios: monthlyProfitPostSalaries,
      diario_utilidad_post_salarios: dailyProfitPostSalaries
    }
  };
}

async function getEstimatedSalariesProjection() {
  try {
    const { getSupportScheduleConfig } = require('./supportScheduleService');
    const supportConfig = typeof getSupportScheduleConfig === 'function' ? getSupportScheduleConfig() : {};
    const hourlyRate = parseFloat(supportConfig.hourly_rate || 8333);

    const [agents] = await pool.query(
      'SELECT id, fullname, role FROM agents WHERE status = "active" AND exclude_from_payroll = 0'
    );

    const currentMonthStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date()).slice(0, 7);
    const [curYear, curMonth] = currentMonthStr.split('-').map(Number);
    const daysInMonth = new Date(curYear, curMonth, 0).getDate();
    const startDateStr = `${currentMonthStr}-01`;
    const endDateStr = `${currentMonthStr}-${String(daysInMonth).padStart(2, '0')}`;

    const getMondayStr = (year, month, dayNum) => {
      const d = new Date(year, month - 1, dayNum);
      const day = d.getDay();
      const diff = d.getDate() - day + (day === 0 ? -6 : 1);
      const monday = new Date(d.setDate(diff));
      return `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, '0')}-${String(monday.getDate()).padStart(2, '0')}`;
    };

    const weekStartsSet = new Set();
    const daysMapping = [];
    for (let dayNum = 1; dayNum <= daysInMonth; dayNum++) {
      const d = new Date(curYear, curMonth - 1, dayNum);
      const mondayStr = getMondayStr(curYear, curMonth, dayNum);
      weekStartsSet.add(mondayStr);
      daysMapping.push({ dayNum, dayOfWeek: d.getDay(), mondayStr });
    }
    const monthWeekStarts = Array.from(weekStartsSet);

    // Horarios registrados para las semanas del mes en curso (+ default) y últimas semanas como respaldo
    let monthSchedules = [];
    if (monthWeekStarts.length > 0) {
      const [rows] = await pool.query(
        'SELECT agent_id, week_start, day_of_week, start_time, end_time, break_type FROM agent_schedules WHERE week_start IN (?) OR week_start = "default"',
        [monthWeekStarts]
      );
      monthSchedules = rows;
    }

    const [recentWeeks] = await pool.query(`
      SELECT s.week_start, s.agent_id,
             SUM(TIME_TO_SEC(TIMEDIFF(s.end_time, s.start_time))/3600 - 
                 CASE WHEN s.break_type = "break_30" THEN 0.5 
                      WHEN s.break_type = "lunch_60" THEN 1 
                      WHEN s.break_type = "lunch_120" THEN 2 
                      ELSE 0 END) as weekly_hours
      FROM agent_schedules s 
      JOIN agents a ON s.agent_id = a.id 
      WHERE a.status = "active" AND a.exclude_from_payroll = 0 AND s.week_start != "default"
      GROUP BY s.week_start, s.agent_id
      ORDER BY s.week_start DESC
      LIMIT 16
    `);

    // Bonos positivos del mes actual (los negativos son adelantos de caja ya descontados al liquidar)
    const [monthBonuses] = await pool.query(
      `SELECT agent_id, COALESCE(SUM(amount), 0) AS total_positive_bonuses
       FROM agent_bonuses
       WHERE amount > 0
         AND (bonus_month = ? OR ((bonus_month IS NULL OR bonus_month = '') AND created_at >= ? AND created_at <= ?))
       GROUP BY agent_id`,
      [currentMonthStr, startDateStr + ' 00:00:00', endDateStr + ' 23:59:59']
    );
    const bonusesByAgent = {};
    monthBonuses.forEach(b => {
      bonusesByAgent[b.agent_id] = parseFloat(b.total_positive_bonuses || 0);
    });

    const recentByAgent = {};
    recentWeeks.forEach(w => {
      if (!recentByAgent[w.agent_id]) recentByAgent[w.agent_id] = [];
      recentByAgent[w.agent_id].push({
        week_start: String(w.week_start).slice(0, 10),
        weekly_hours: parseFloat(w.weekly_hours || 0)
      });
    });

    const calcSlotNetHours = (slot) => {
      if (!slot.start_time || !slot.end_time) return 0;
      const [sh, sm] = String(slot.start_time).split(':').map(Number);
      const [eh, em] = String(slot.end_time).split(':').map(Number);
      const diff = (eh * 60 + em) - (sh * 60 + sm);
      if (diff <= 0) return 0;
      let breakMin = 0;
      if (slot.break_type === 'break_30') breakMin = 30;
      else if (slot.break_type === 'lunch_60') breakMin = 60;
      else if (slot.break_type === 'lunch_120') breakMin = 120;
      return Math.max(0, diff - breakMin) / 60;
    };

    let totalAvgWeeklyHours = 0;
    let totalActualHoursSoFar = 0;
    let totalProjectedRemainingHours = 0;
    let totalBonusesCurrentMonth = 0;
    const breakdown = [];

    agents.forEach(ag => {
      const agentScheds = monthSchedules.filter(s => s.agent_id === ag.id);
      const customWeeksSet = new Set(agentScheds.filter(s => s.week_start !== 'default').map(s => String(s.week_start).slice(0, 10)));
      const hasDefault = agentScheds.some(s => s.week_start === 'default');

      let actualHoursSoFar = 0;
      let coveredDays = 0;
      let unscheduledDays = 0;

      for (const day of daysMapping) {
        if (customWeeksSet.has(day.mondayStr)) {
          coveredDays++;
          const daySlots = agentScheds.filter(s => String(s.week_start).slice(0, 10) === day.mondayStr && Number(s.day_of_week) === day.dayOfWeek);
          for (const slot of daySlots) actualHoursSoFar += calcSlotNetHours(slot);
        } else if (hasDefault) {
          coveredDays++;
          const daySlots = agentScheds.filter(s => s.week_start === 'default' && Number(s.day_of_week) === day.dayOfWeek);
          for (const slot of daySlots) actualHoursSoFar += calcSlotNetHours(slot);
        } else {
          unscheduledDays++;
        }
      }

      // Promedio semanal priorizando las semanas del mes actual (hasta 4 semanas más recientes)
      const agRecent = recentByAgent[ag.id] || [];
      const currentMonthWeeks = agRecent.filter(w => monthWeekStarts.includes(w.week_start));
      const weeksSample = currentMonthWeeks.length > 0 ? currentMonthWeeks : agRecent.slice(0, 4);
      const avgWeekly = weeksSample.length > 0
        ? weeksSample.reduce((sum, w) => sum + w.weekly_hours, 0) / weeksSample.length
        : 31;

      const projectedRemainingHours = unscheduledDays > 0 ? unscheduledDays * (avgWeekly / 7) : 0;
      const monthlyHours = coveredDays > 0
        ? (actualHoursSoFar + projectedRemainingHours)
        : (avgWeekly * (daysInMonth / 7));

      const agentBonuses = bonusesByAgent[ag.id] || 0;
      const monthlyTotal = Math.round((monthlyHours * hourlyRate) + agentBonuses);

      totalAvgWeeklyHours += avgWeekly;
      totalActualHoursSoFar += actualHoursSoFar;
      totalProjectedRemainingHours += projectedRemainingHours;
      totalBonusesCurrentMonth += agentBonuses;

      breakdown.push({
        agent_id: ag.id,
        fullname: ag.fullname,
        weekly_hours: Math.round(avgWeekly * 10) / 10,
        actual_hours_so_far: Math.round(actualHoursSoFar * 10) / 10,
        projected_remaining_hours: Math.round(projectedRemainingHours * 10) / 10,
        covered_days: coveredDays,
        unscheduled_days: unscheduledDays,
        monthly_hours: Math.round(monthlyHours * 10) / 10,
        bonuses_current_month: Math.round(agentBonuses),
        monthly_total: monthlyTotal
      });
    });

    // Incluir liquidaciones pagadas y adelantos del mes actual para asesores retirados/inactivos (no incluidos arriba)
    const activeAgentIds = new Set(agents.map(a => Number(a.id)));
    try {
      const [paidInactiveRows] = await pool.query(
        `SELECT mp.agent_id, a.fullname, SUM(mp.total_payment) as paid_total, SUM(mp.total_hours) as paid_hours
         FROM monthly_payroll mp
         JOIN agents a ON mp.agent_id = a.id
         WHERE mp.payroll_month = ? AND mp.status = 'paid'
         GROUP BY mp.agent_id, a.fullname`,
        [currentMonthStr]
      );
      const [advInactiveRows] = await pool.query(
        `SELECT ab.agent_id, a.fullname, SUM(ABS(ab.amount)) as adv_total
         FROM agent_bonuses ab
         JOIN agents a ON ab.agent_id = a.id
         WHERE ab.bonus_month = ? AND ab.amount < 0
         GROUP BY ab.agent_id, a.fullname`,
        [currentMonthStr]
      );

      const inactiveMap = {};
      paidInactiveRows.forEach(r => {
        if (activeAgentIds.has(Number(r.agent_id))) return;
        inactiveMap[r.agent_id] = {
          agent_id: r.agent_id,
          fullname: r.fullname,
          paid_total: Number(r.paid_total || 0),
          paid_hours: Number(r.paid_hours || 0),
          adv_total: 0
        };
      });
      advInactiveRows.forEach(r => {
        if (activeAgentIds.has(Number(r.agent_id))) return;
        if (!inactiveMap[r.agent_id]) {
          inactiveMap[r.agent_id] = {
            agent_id: r.agent_id,
            fullname: r.fullname,
            paid_total: 0,
            paid_hours: 0,
            adv_total: 0
          };
        }
        inactiveMap[r.agent_id].adv_total += Number(r.adv_total || 0);
      });

      Object.values(inactiveMap).forEach(inact => {
        const totalSettled = Math.round(inact.paid_total + inact.adv_total);
        if (totalSettled > 0) {
          breakdown.push({
            agent_id: inact.agent_id,
            fullname: `${inact.fullname} (Liquidación + Adelantos)`,
            weekly_hours: 0,
            monthly_hours: Math.round(inact.paid_hours * 10) / 10,
            monthly_total: totalSettled,
            is_settled: true
          });
        }
      });
    } catch (inactErr) {
      console.warn('[Accounting Service] Error al consultar liquidaciones/adelantos de inactivos:', inactErr.message);
    }

    const projectedMonthlyHours = Math.round((totalActualHoursSoFar + totalProjectedRemainingHours) * 10) / 10;
    // Regla Horas: exclusivamente proyección del mes en curso con asesores activos actuales
    const byHoursRules = breakdown
      .filter(b => !b.is_settled)
      .reduce((sum, b) => sum + b.monthly_total, 0);

    // Mes Anterior: cálculo dinámico real desde monthly_payroll + agent_bonuses (adelantos) del mes calendario anterior
    const nowBogotaStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
    const [bY, bM] = nowBogotaStr.slice(0, 7).split('-').map(Number);
    const prevDate = new Date(Date.UTC(bY, bM - 2, 1));
    const prevMonthStr = prevDate.toISOString().slice(0, 7);

    let lastMonthActual = 0;
    try {
      const [[mpPrev]] = await pool.query(
        `SELECT COALESCE(SUM(total_payment), 0) AS net_paid FROM monthly_payroll WHERE payroll_month = ?`,
        [prevMonthStr]
      );
      const [[abPrev]] = await pool.query(
        `SELECT COALESCE(SUM(ABS(amount)), 0) AS advances_paid
         FROM agent_bonuses
         WHERE bonus_month = ?
           AND amount < 0
           AND LOWER(reason) NOT LIKE '%ajuste sobre bono%'
           AND LOWER(reason) NOT LIKE '%ajuste de bono%'
           AND LOWER(reason) NOT LIKE '%descuento sobre bono%'
           AND LOWER(reason) NOT LIKE '%descuento bono%'
           AND LOWER(reason) NOT LIKE '%bono negativo%'
           AND LOWER(reason) NOT LIKE '%penaliz%'`,
        [prevMonthStr]
      );
      lastMonthActual = Math.round(Number(mpPrev?.net_paid || 0) + Number(abPrev?.advances_paid || 0));
    } catch (prevErr) {
      console.warn('[Accounting Service] Error consultando nómina real del mes anterior:', prevErr.message);
    }

    return {
      projected_monthly: byHoursRules,
      by_hours_rules: byHoursRules,
      last_month_actual: lastMonthActual,
      last_month_label: prevMonthStr,
      hourly_rate: hourlyRate,
      avg_weekly_hours: Math.round(totalAvgWeeklyHours * 10) / 10,
      actual_hours_so_far: Math.round(totalActualHoursSoFar * 10) / 10,
      projected_remaining_hours: Math.round(totalProjectedRemainingHours * 10) / 10,
      bonuses_current_month: Math.round(totalBonusesCurrentMonth),
      projected_monthly_hours: projectedMonthlyHours,
      active_agents: agents.length,
      breakdown: breakdown.filter(b => !b.is_settled)
    };
  } catch (err) {
    console.error('[Accounting Service] Error al proyectar salarios:', err.message);
    return {
      projected_monthly: 0,
      by_hours_rules: 0,
      last_month_actual: 0,
      last_month_label: '',
      hourly_rate: 8333,
      avg_weekly_hours: 0,
      projected_monthly_hours: 0,
      active_agents: 0,
      breakdown: []
    };
  }
}

async function calculateRealCashFlow() {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const daysInMonth = new Date(year, month, 0).getDate();

  const dailyData = {};
  for (let d = 1; d <= daysInMonth; d++) {
    const dayStr = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    dailyData[dayStr] = {
      date: dayStr,
      income: 0,
      expense: 0,
      profit: 0
    };
  }

  const [sales] = await pool.query(`
    SELECT amount, platformName, DATE_FORMAT(approvedAt, '%Y-%m-%d') as sale_date 
    FROM web_sales_approved 
    WHERE MONTH(approvedAt) = ? AND YEAR(approvedAt) = ?
  `, [month, year]);

  const [entries] = await pool.query(`
    SELECT type, platform, amount, DATE_FORMAT(entry_date, '%Y-%m-%d') as entry_date 
    FROM cash_flow_entries 
    WHERE MONTH(entry_date) = ? AND YEAR(entry_date) = ?
  `, [month, year]);

  const [costs] = await pool.query(`
    SELECT platform, total_cost, DATE_FORMAT(expiration_date, '%Y-%m-%d') as exp_date 
    FROM streaming_costs 
    WHERE MONTH(expiration_date) = ? AND YEAR(expiration_date) = ?
  `, [month, year]);

  const platformIncomeBreakdown = {};
  const platformExpenseBreakdown = {};

  sales.forEach(s => {
    const dayStr = s.sale_date;
    const grossAmount = parseFloat(s.amount || 0);
    
    // Aplicar fórmula inversa de la comisión de pasarela Bold (3.49% + 0.414% ReteICA + $900 COP fijo)
    // para obtener el dinero neto que realmente ingresa a la cuenta bancaria.
    const totalPercentageDecimal = 0.0349 + 0.00414; // 0.03904
    const fixedFee = 900;
    let netAmount = grossAmount;
    if (grossAmount > fixedFee) {
      const calculatedNet = Math.round((grossAmount * (1 - totalPercentageDecimal)) - fixedFee);
      if (calculatedNet > 0) {
        netAmount = calculatedNet;
      }
    }

    if (dailyData[dayStr]) {
      dailyData[dayStr].income += netAmount;
    }
    const plat = (s.platformName || 'OTROS').toUpperCase().trim();
    platformIncomeBreakdown[plat] = (platformIncomeBreakdown[plat] || 0) + netAmount;
  });

  entries.forEach(e => {
    const dayStr = e.entry_date;
    const amount = parseFloat(e.amount || 0);
    const plat = (e.platform || 'OTROS').toUpperCase().trim();
    if (dailyData[dayStr]) {
      if (e.type === 'income') {
        dailyData[dayStr].income += amount;
        platformIncomeBreakdown[plat] = (platformIncomeBreakdown[plat] || 0) + amount;
      } else {
        dailyData[dayStr].expense += amount;
        platformExpenseBreakdown[plat] = (platformExpenseBreakdown[plat] || 0) + amount;
      }
    }
  });

  costs.forEach(c => {
    const dayStr = c.exp_date;
    const amount = parseFloat(c.total_cost || 0);
    const plat = (c.platform || 'OTROS').toUpperCase().trim();
    if (dailyData[dayStr]) {
      dailyData[dayStr].expense += amount;
    }
    platformExpenseBreakdown[plat] = (platformExpenseBreakdown[plat] || 0) + amount;
  });

  let totalIncome = 0;
  let totalExpense = 0;
  const list = [];

  for (const dateStr of Object.keys(dailyData).sort()) {
    const d = dailyData[dateStr];
    d.profit = d.income - d.expense;
    totalIncome += d.income;
    totalExpense += d.expense;
    list.push(d);
  }

  const incomeBreakdownList = Object.keys(platformIncomeBreakdown).map(name => ({
    name,
    value: platformIncomeBreakdown[name]
  })).sort((a, b) => b.value - a.value);

  const expenseBreakdownList = Object.keys(platformExpenseBreakdown).map(name => ({
    name,
    value: platformExpenseBreakdown[name]
  })).sort((a, b) => b.value - a.value);

  return {
    daily: list,
    totals: {
      income: totalIncome,
      expense: totalExpense,
      profit: totalIncome - totalExpense
    },
    breakdown: {
      income: incomeBreakdownList,
      expense: expenseBreakdownList
    }
  };
}

module.exports = {
  FIXED_INFRA_BREAKDOWN,
  FIXED_INFRA_ITEMS,
  FIXED_INFRA_MONTHLY,
  PILA_RATES,
  calculatePilaEstimate,
  getPrices,
  savePrice,
  getPriceHistory,
  getCosts,
  saveCost,
  deleteCost,
  addTransaction,
  addCashFlowEntry: addTransaction,
  getTransactions,
  calculateDailyAccounting,
  getEstimatedSalariesProjection,
  calculateRealCashFlow,
  recordAccountRenewal,
  getAccountRenewals,
  getRenewalVirtualCardDetails,
  deleteAccountRenewal,
  ensureRefundsTable,
  recordRefund,
  updateRefund,
  lookupLastVerifiedPayment,
  getRefunds,
  deleteRefund,
  getUsdToCopRate
};