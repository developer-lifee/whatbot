const crypto = require('crypto');
const { pool } = require('../database');

const VAULT_SECRET =
  process.env.EMAIL_VAULT_SECRET ||
  process.env.ADMIN_SESSION_SECRET ||
  'sheerit-email-vault-master-2026';

const VAULT_KEY = crypto.scryptSync(VAULT_SECRET, 'sheerit-vault-salt-v1', 32);

let tableReady = false;

/**
 * Cifra un secreto en AES-256-GCM con IV aleatorio.
 */
function encryptSecret(plain) {
  if (plain === undefined || plain === null) return null;
  const text = String(plain);
  if (!text.length) return null;

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', VAULT_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Descifra un secreto en formato v1:<iv>:<tag>:<cipher>.
 */
function decryptSecret(payload) {
  if (!payload || typeof payload !== 'string') return '';
  if (!payload.startsWith('v1:')) return '';
  const parts = payload.split(':');
  if (parts.length !== 4) return '';

  try {
    const [, ivHex, tagHex, cipherHex] = parts;
    const iv = Buffer.from(ivHex, 'hex');
    const tag = Buffer.from(tagHex, 'hex');
    const data = Buffer.from(cipherHex, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', VAULT_KEY, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return '';
  }
}

async function ensureEmailVaultTable() {
  if (tableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS email_credentials_vault (
      id INT AUTO_INCREMENT PRIMARY KEY,
      email VARCHAR(255) NOT NULL UNIQUE,
      provider VARCHAR(80) DEFAULT 'Gmail',
      email_password_enc TEXT NULL,
      app_password_enc TEXT NULL,
      imap_host VARCHAR(150) NULL,
      imap_port INT DEFAULT 993,
      smtp_host VARCHAR(150) NULL,
      smtp_port INT DEFAULT 465,
      recovery_email VARCHAR(255) NULL,
      recovery_phone VARCHAR(60) NULL,
      notes TEXT NULL,
      updated_by VARCHAR(120) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  tableReady = true;
}

function mapRowToClient(row) {
  const emailPassword = decryptSecret(row.email_password_enc);
  const appPassword = decryptSecret(row.app_password_enc);
  return {
    id: row.id,
    email: row.email,
    provider: row.provider || 'Gmail',
    emailPassword,
    appPassword,
    hasEmailPassword: Boolean(emailPassword),
    hasAppPassword: Boolean(appPassword),
    imapHost: row.imap_host || '',
    imapPort: Number(row.imap_port || 993),
    smtpHost: row.smtp_host || '',
    smtpPort: Number(row.smtp_port || 465),
    recoveryEmail: row.recovery_email || '',
    recoveryPhone: row.recovery_phone || '',
    notes: row.notes || '',
    updatedBy: row.updated_by || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function listVaultEntries({ search = '' } = {}) {
  await ensureEmailVaultTable();
  const term = String(search || '').trim();
  let rows = [];
  if (term) {
    const like = `%${term}%`;
    const [matched] = await pool.query(
      `SELECT * FROM email_credentials_vault
       WHERE email LIKE ? OR provider LIKE ? OR recovery_email LIKE ? OR notes LIKE ?
       ORDER BY email ASC`,
      [like, like, like, like]
    );
    rows = matched;
  } else {
    const [allRows] = await pool.query(
      `SELECT * FROM email_credentials_vault ORDER BY email ASC`
    );
    rows = allRows;
  }
  return rows.map(mapRowToClient);
}

async function upsertVaultEntry(data = {}) {
  await ensureEmailVaultTable();
  const cleanEmail = String(data.email || '').trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes('@')) {
    throw new Error('Correo electrónico válido requerido.');
  }

  const provider = String(data.provider || 'Gmail').trim().slice(0, 80) || 'Gmail';
  const imapHost = data.imapHost ? String(data.imapHost).trim().slice(0, 150) : null;
  const imapPortRaw = parseInt(data.imapPort, 10);
  const imapPort = Number.isFinite(imapPortRaw) && imapPortRaw > 0 && imapPortRaw <= 65535 ? imapPortRaw : 993;
  const smtpHost = data.smtpHost ? String(data.smtpHost).trim().slice(0, 150) : null;
  const smtpPortRaw = parseInt(data.smtpPort, 10);
  const smtpPort = Number.isFinite(smtpPortRaw) && smtpPortRaw > 0 && smtpPortRaw <= 65535 ? smtpPortRaw : 465;
  const recoveryEmail = data.recoveryEmail ? String(data.recoveryEmail).trim().slice(0, 255) : null;
  const recoveryPhone = data.recoveryPhone ? String(data.recoveryPhone).trim().slice(0, 60) : null;
  const notes = data.notes ? String(data.notes).trim().slice(0, 2000) : null;
  const updatedBy = data.updatedBy ? String(data.updatedBy).trim().slice(0, 120) : null;

  // Buscar registro previo por id o email para preservar secretos si vienen como undefined
  let existing = null;
  if (data.id) {
    const [rows] = await pool.query('SELECT * FROM email_credentials_vault WHERE id = ?', [Number(data.id)]);
    existing = rows[0] || null;
  }
  if (!existing) {
    const [rows] = await pool.query('SELECT * FROM email_credentials_vault WHERE email = ?', [cleanEmail]);
    existing = rows[0] || null;
  }

  let emailPasswordEnc = existing ? existing.email_password_enc : null;
  if (data.emailPassword !== undefined) {
    emailPasswordEnc = String(data.emailPassword).trim() === '' ? null : encryptSecret(data.emailPassword);
  }

  let appPasswordEnc = existing ? existing.app_password_enc : null;
  if (data.appPassword !== undefined) {
    appPasswordEnc = String(data.appPassword).trim() === '' ? null : encryptSecret(data.appPassword);
  }

  if (existing) {
    await pool.query(
      `UPDATE email_credentials_vault
       SET email = ?, provider = ?, email_password_enc = ?, app_password_enc = ?,
           imap_host = ?, imap_port = ?, smtp_host = ?, smtp_port = ?,
           recovery_email = ?, recovery_phone = ?, notes = ?, updated_by = ?
       WHERE id = ?`,
      [
        cleanEmail,
        provider,
        emailPasswordEnc,
        appPasswordEnc,
        imapHost,
        imapPort,
        smtpHost,
        smtpPort,
        recoveryEmail,
        recoveryPhone,
        notes,
        updatedBy,
        existing.id
      ]
    );
    const [updated] = await pool.query('SELECT * FROM email_credentials_vault WHERE id = ?', [existing.id]);
    return mapRowToClient(updated[0]);
  }

  const [insertRes] = await pool.query(
    `INSERT INTO email_credentials_vault
      (email, provider, email_password_enc, app_password_enc, imap_host, imap_port, smtp_host, smtp_port, recovery_email, recovery_phone, notes, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      cleanEmail,
      provider,
      emailPasswordEnc,
      appPasswordEnc,
      imapHost,
      imapPort,
      smtpHost,
      smtpPort,
      recoveryEmail,
      recoveryPhone,
      notes,
      updatedBy
    ]
  );
  const [created] = await pool.query('SELECT * FROM email_credentials_vault WHERE id = ?', [insertRes.insertId]);
  return mapRowToClient(created[0]);
}

async function deleteVaultEntry(id) {
  await ensureEmailVaultTable();
  const numId = parseInt(id, 10);
  if (!Number.isFinite(numId) || numId <= 0) {
    throw new Error('ID inválido');
  }
  const [rows] = await pool.query('SELECT id, email FROM email_credentials_vault WHERE id = ?', [numId]);
  const target = rows[0];
  await pool.query('DELETE FROM email_credentials_vault WHERE id = ?', [numId]);
  return { deleted: true, id: numId, email: target ? target.email : null };
}

/**
 * Consulta la bóveda ÚNICAMENTE para el Asistente IA interno del equipo.
 */
async function searchVaultForAdminAssistant(query = '') {
  const text = String(query || '');
  const lower = text.toLowerCase();
  const keywords = [
    'boveda', 'bóveda', 'correo', 'email', 'mail', 'clave', 'contraseña',
    'contrasena', 'password', 'imap', 'smtp', 'servidor', 'recuperacion',
    'recuperación', 'gmail', 'outlook', 'hotmail', 'hostinger', 'zoho'
  ];

  const emailMatch = text.match(/[\w.+-]+@[\w.-]+\.\w+/i);
  const hasKeyword = keywords.some(k => lower.includes(k));
  if (!emailMatch && !hasKeyword) {
    return 'No consultada (la pregunta no solicita contraseñas ni servidores de correo).';
  }

  await ensureEmailVaultTable();
  let rows = [];
  if (emailMatch) {
    const like = `%${emailMatch[0].toLowerCase()}%`;
    const [matched] = await pool.query(
      `SELECT * FROM email_credentials_vault
       WHERE email LIKE ? OR recovery_email LIKE ? OR notes LIKE ?
       LIMIT 6`,
      [like, like, like]
    );
    rows = matched;
  }

  if (rows.length === 0) {
    // Buscar por proveedor o palabra suelta si hay alguno
    const providerHits = ['gmail', 'outlook', 'hotmail', 'hostinger', 'zoho'].filter(p => lower.includes(p));
    if (providerHits.length > 0) {
      const like = `%${providerHits[0]}%`;
      const [matched] = await pool.query(
        `SELECT * FROM email_credentials_vault WHERE LOWER(provider) LIKE ? OR email LIKE ? LIMIT 10`,
        [like, like]
      );
      rows = matched;
    }
  }

  if (rows.length === 0) {
    const [generalRows] = await pool.query(
      `SELECT * FROM email_credentials_vault ORDER BY updated_at DESC LIMIT 15`
    );
    rows = generalRows;
  }

  if (!rows || rows.length === 0) {
    return 'La Bóveda de Correos aún no tiene credenciales registradas.';
  }

  return rows.map(row => {
    const item = mapRowToClient(row);
    const imapInfo = item.imapHost ? `${item.imapHost}:${item.imapPort}` : 'N/A';
    const smtpInfo = item.smtpHost ? `${item.smtpHost}:${item.smtpPort}` : 'N/A';
    return `- Correo: ${item.email} | Proveedor: ${item.provider} | Contraseña Buzón: ${item.emailPassword || '(no guardada)'} | Clave App/IMAP: ${item.appPassword || '(no guardada)'} | IMAP: ${imapInfo} | SMTP: ${smtpInfo} | Recuperación: ${item.recoveryEmail || 'N/A'} / ${item.recoveryPhone || 'N/A'} | Notas: ${item.notes || 'N/A'} | Actualizado por: ${item.updatedBy || 'Admin'}`;
  }).join('\n');
}

module.exports = {
  encryptSecret,
  decryptSecret,
  ensureEmailVaultTable,
  listVaultEntries,
  upsertVaultEntry,
  deleteVaultEntry,
  searchVaultForAdminAssistant
};
