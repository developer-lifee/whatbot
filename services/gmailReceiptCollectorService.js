const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');
const { pool } = require('../database');
const { getOAuth2Client } = require('../googleAuthService');
const accountingService = require('../accountingService');

const TOKENS_DIR = path.join(__dirname, '..', 'tokens');
const RECEIPT_CRON_INTERVAL_MS = 12 * 60 * 60 * 1000; // 12h fallback check

const DEFAULT_PERSONAL_ACCOUNTS = [
  'estebanavila182@gmail.com',
  'estebanavila6324@gmail.com'
];

// Cuentas excluidas por ser exclusivamente de ventas entrantes (Bre-B) o no relevantes para gastos
const EXCLUDED_ACCOUNTS = new Set([
  'jordimemesmomazosdick@gmail.com'
]);

const BUSINESS_VENDOR_RULES = [
  { key: 'NETFLIX', patterns: [/\bnetflix\b/i] },
  { key: 'HBO PLATINO', patterns: [/\bhbo\b/i, /\bwarnermedia\b/i, /\bmax\.com\b/i, /\bservicio max\b/i] },
  { key: 'DISNEY', patterns: [/\bdisney\+?\b/i] },
  { key: 'PRIME VIDEO', patterns: [/\bamazon prime\b/i, /\bprime video\b/i, /\bamazon\.com\b/i] },
  { key: 'SPOTIFY', patterns: [/\bspotify\b/i] },
  { key: 'CRUNCHY ROLL', patterns: [/\bcrunchyroll\b/i] },
  { key: 'YOUTUBE', patterns: [/\byoutube premium\b/i, /\byoutube\b/i] },
  { key: 'APPLE', patterns: [/\bapple\b/i, /\bicloud\b/i] },
  { key: 'PARAMOUNT', patterns: [/\bparamount\+?\b/i] },
  { key: 'VIX', patterns: [/\bvix\b/i] },
  { key: 'CANVA', patterns: [/\bcanva\b/i] },
  { key: 'PLATZI', patterns: [/\bplatzi\b/i] },
  { key: 'OPENAI', patterns: [/\bopenai\b/i, /\bchatgpt\b/i] },
  { key: 'ANTHROPIC', patterns: [/\banthropic\b/i, /\bclaude\b/i] },
  { key: 'GOOGLE CLOUD', patterns: [/\bgoogle cloud\b/i, /\bgemini api\b/i, /\bgoogle ai\b/i, /\bgoogle one\b/i] },
  { key: 'MICROSOFT', patterns: [/\bmicrosoft\b/i, /\bazure\b/i] },
  { key: 'HOSTING/VPS', patterns: [/\bhostinger\b/i, /\bcontabo\b/i, /\bhetzner\b/i, /\bdigitalocean\b/i, /\bcloudflare\b/i, /\bnamecheap\b/i, /\bgodaddy\b/i] },
  { key: 'CURSOR', patterns: [/\bcursor\b/i] }
];

const PERSONAL_CATEGORY_RULES = [
  { category: 'vivienda', patterns: [/\barriendo\b/i, /\barrendamiento\b/i, /\badministraci[oó]n\b/i, /\binmobiliaria\b/i] },
  { category: 'servicios', patterns: [/\bepm\b/i, /\benel\b/i, /\bcodensa\b/i, /\benerg[ií]a\b/i, /\bacueducto\b/i, /\bgas natural\b/i, /\bvanti\b/i, /\bclaro\b/i, /\bmovistar\b/i, /\btigo\b/i, /\bwom\b/i, /\binternet\b/i] },
  { category: 'transporte', patterns: [/\buber\b/i, /\bdidi\b/i, /\bindrive\b/i, /\bcabify\b/i, /\bpeaje\b/i, /\bterpel\b/i, /\bgasolina\b/i, /\bparqueadero\b/i, /\bavianca\b/i, /\blatam\b/i] },
  { category: 'alimentacion', patterns: [/\brappi\b/i, /\bexito\b/i, /\b[eé]xito\b/i, /\bcarulla\b/i, /\bjumbo\b/i, /\btiendas?\s*d1\b/i, /\bara\b/i, /\bdominos\b/i, /\bmcdonald/i, /\brestaurante\b/i, /\bsupermercado\b/i] },
  { category: 'salud', patterns: [/\beps\b/i, /\bsura\b/i, /\bfarmatodo\b/i, /\bcruz verde\b/i, /\bdroguer[ií]a\b/i, /\bcl[ií]nica\b/i, /\bodonto/i, /\bm[eé]dic/i] },
  { category: 'educacion', patterns: [/\buniversidad\b/i, /\bcurso\b/i, /\budemy\b/i, /\bcoursera\b/i, /\bplatzi\b/i] },
  { category: 'finanzas', patterns: [/\bnu\s*colombia\b/i, /\bbancolombia\b/i, /\bdaviplata\b/i, /\bnequi\b/i, /\bcuota de manejo\b/i, /\bintereses\b/i] }
];

const NOISE_PATTERNS = [
  /detalle de tu venta por bre-b/i,
  /c[oó]digo de verificaci[oó]n/i,
  /verification code/i,
  /security code/i,
  /restablecer (?:tu )?contrase[nñ]a/i,
  /reset your password/i,
  /iniciar sesi[oó]n en/i,
  /new sign-?in/i,
  /tu c[oó]digo de acceso/i,
  /confirm your email/i,
  /confirma tu correo/i,
  /\bextracto\b/i,
  /\bcitaci[oó]n\b/i,
  /\baudiencia\b/i,
  /\btutela\b/i,
  /\bradica(?:do|ci[oó]n)\b/i,
  /\bdefensor[ií]a\b/i,
  /\bicbf\b/i,
  /\breclamaci[oó]n\b/i,
  /efectividad de garant[ií]a/i
];

let schemaReady = false;
let collectorRunning = false;
let lastRunSummary = null;
let cronStarted = false;

function getConfiguredPersonalAccounts() {
  const envRaw = String(process.env.PERSONAL_RECEIPT_EMAILS || '').trim();
  const list = envRaw
    ? envRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    : DEFAULT_PERSONAL_ACCOUNTS;
  return new Set(list);
}

function getBogotaDateStr(dateObj = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(dateObj);
}

function addDaysToIsoDate(isoDate, days = 30) {
  const [y, m, d] = String(isoDate || '').split('-').map((n) => parseInt(n, 10));
  if (!y || !m || !d) return getBogotaDateStr(new Date(Date.now() + days * 24 * 60 * 60 * 1000));
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function getAvailableTokenEmails() {
  if (!fs.existsSync(TOKENS_DIR)) return [];
  const files = fs.readdirSync(TOKENS_DIR);
  const emails = new Set();
  for (const file of files) {
    const m = file.match(/^token_(.+@.+)\.json$/i);
    if (!m) continue;
    const email = m[1].toLowerCase().trim();
    if (EXCLUDED_ACCOUNTS.has(email)) continue;
    emails.add(email);
  }
  return Array.from(emails).sort();
}

async function ensureReceiptCollectorSchema() {
  if (schemaReady) return;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS personal_expenses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      category VARCHAR(80) NOT NULL DEFAULT 'general',
      description VARCHAR(255) NOT NULL,
      amount DECIMAL(12,2) NOT NULL,
      expense_date DATE NOT NULL,
      is_recurring TINYINT(1) NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_pe_date (expense_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  const optionalCols = [
    ['receipt_email_id', 'VARCHAR(120) NULL'],
    ['receipt_account', 'VARCHAR(150) NULL'],
    ['vendor', 'VARCHAR(150) NULL'],
    ['has_electronic_invoice', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['drive_folder', 'VARCHAR(120) NULL'],
    ['currency', "VARCHAR(10) NOT NULL DEFAULT 'COP'"]
  ];
  const [existingCols] = await pool.query('SHOW COLUMNS FROM personal_expenses');
  const colSet = new Set(existingCols.map((c) => c.Field));
  for (const [name, def] of optionalCols) {
    if (!colSet.has(name)) {
      await pool.query(`ALTER TABLE personal_expenses ADD COLUMN ${name} ${def}`);
    }
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS receipt_collector_log (
      id INT AUTO_INCREMENT PRIMARY KEY,
      email_id VARCHAR(120) NOT NULL,
      gmail_account VARCHAR(150) NOT NULL,
      scope ENUM('business', 'personal', 'review', 'ignored') NOT NULL,
      vendor VARCHAR(150) NULL,
      platform VARCHAR(80) NULL,
      subject VARCHAR(255) NULL,
      sender VARCHAR(255) NULL,
      amount DECIMAL(12,2) NULL,
      currency VARCHAR(10) NOT NULL DEFAULT 'COP',
      receipt_date DATE NOT NULL,
      has_electronic_invoice TINYINT(1) NOT NULL DEFAULT 0,
      has_pdf_attachment TINYINT(1) NOT NULL DEFAULT 0,
      drive_folder VARCHAR(120) NULL,
      personal_expense_id INT NULL,
      account_renewal_id INT NULL,
      status ENUM('collected', 'linked_personal', 'linked_renewal', 'ignored', 'needs_review') NOT NULL DEFAULT 'collected',
      raw_snippet TEXT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_gmail_msg (email_id, gmail_account),
      INDEX idx_rc_scope_date (scope, receipt_date),
      INDEX idx_rc_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  const [rcCols] = await pool.query('SHOW COLUMNS FROM receipt_collector_log');
  const rcColMap = new Map(rcCols.map((c) => [c.Field, c]));
  if (!rcColMap.has('account_renewal_id')) {
    await pool.query('ALTER TABLE receipt_collector_log ADD COLUMN account_renewal_id INT NULL AFTER personal_expense_id');
  }
  const statusCol = rcColMap.get('status');
  if (statusCol && !String(statusCol.Type || '').includes('linked_renewal')) {
    await pool.query(
      "ALTER TABLE receipt_collector_log MODIFY COLUMN status ENUM('collected', 'linked_personal', 'linked_renewal', 'ignored', 'needs_review') NOT NULL DEFAULT 'collected'"
    );
  }

  schemaReady = true;
}

function getHeader(headers, name) {
  const target = name.toLowerCase();
  const h = (headers || []).find((x) => String(x.name || '').toLowerCase() === target);
  return h ? String(h.value || '').trim() : '';
}

function decodeBase64Url(data) {
  if (!data) return '';
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
  try {
    return Buffer.from(normalized, 'base64').toString('utf8');
  } catch (_) {
    return '';
  }
}

function extractMessageParts(payload, acc = { text: '', attachments: [] }) {
  if (!payload) return acc;
  if (payload.filename && payload.filename.trim()) {
    acc.attachments.push({
      filename: payload.filename.trim(),
      mimeType: String(payload.mimeType || '')
    });
  }
  const mime = String(payload.mimeType || '');
  if ((mime === 'text/plain' || mime === 'text/html') && payload.body && payload.body.data) {
    const decoded = decodeBase64Url(payload.body.data);
    acc.text += '\n' + (mime === 'text/html' ? decoded.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') : decoded);
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      extractMessageParts(part, acc);
    }
  }
  return acc;
}

function extractAmountAndCurrency(text) {
  const clean = String(text || '').replace(/\u00a0/g, ' ');

  // Prioridad 1: montos explícitos en COP
  const copPatterns = [
    /(?:total|valor|monto|pagado|cobrado|amount|importe|subtotal)[^0-9$]{0,20}(?:COP\s*)?\$\s*([0-9]{1,3}(?:[.,][0-9]{3})+)(?:[.,]([0-9]{2}))?/i,
    /COP\s*\$?\s*([0-9]{1,3}(?:[.,][0-9]{3})+|[0-9]{4,7})(?:[.,]([0-9]{2}))?/i,
    /\$\s*([0-9]{1,3}(?:\.[0-9]{3})+)(?:,([0-9]{2}))?\s*(?:COP)?/i
  ];
  for (const re of copPatterns) {
    const m = clean.match(re);
    if (m && m[1]) {
      const digits = m[1].replace(/[.,]/g, '');
      const val = parseInt(digits, 10);
      if (val >= 1000 && val <= 50000000) {
        return { amount: val, currency: 'COP' };
      }
    }
  }

  // Prioridad 2: montos explícitos en USD
  const usdPatterns = [
    /(?:USD|US\$)\s*([0-9]{1,4}(?:[.,][0-9]{2})?)/i,
    /\$\s*([0-9]{1,4}\.[0-9]{2})\s*(?:USD|US)?/i
  ];
  for (const re of usdPatterns) {
    const m = clean.match(re);
    if (m && m[1]) {
      const num = parseFloat(m[1].replace(',', '.'));
      if (num > 0 && num <= 5000) {
        return { amount: Math.round(num * 100) / 100, currency: 'USD' };
      }
    }
  }

  return { amount: null, currency: 'COP' };
}

function detectBusinessPlatform(text) {
  for (const rule of BUSINESS_VENDOR_RULES) {
    if (rule.patterns.some((re) => re.test(text))) {
      return rule.key;
    }
  }
  return null;
}

function detectPersonalCategory(text) {
  for (const rule of PERSONAL_CATEGORY_RULES) {
    if (rule.patterns.some((re) => re.test(text))) {
      return rule.category;
    }
  }
  return 'general';
}

function cleanVendorFromSender(sender, fallbackPlatform) {
  if (fallbackPlatform) return fallbackPlatform;
  const s = String(sender || '').trim();
  const nameMatch = s.match(/^"?([^"<]+)"?\s*</);
  if (nameMatch && nameMatch[1].trim()) return nameMatch[1].trim().slice(0, 140);
  const emailMatch = s.match(/([^@\s<>]+)@([^>\s]+)/);
  if (emailMatch && emailMatch[2]) return emailMatch[2].split('.')[0].toUpperCase();
  return s.slice(0, 140) || 'Proveedor';
}

function isElectronicInvoice(text, attachments) {
  if (/factura\s+electr[oó]nica|\bcufe\b|\bdian\b|attacheddocument|comprobante\s+fiscal/i.test(text)) {
    return true;
  }
  return (attachments || []).some((a) => /\.xml$/i.test(a.filename) || /xml/i.test(a.mimeType));
}

function hasPdfAttachment(attachments) {
  return (attachments || []).some((a) => /\.pdf$/i.test(a.filename) || /pdf/i.test(a.mimeType));
}

function isNoiseEmail(subject, snippet) {
  const combined = `${subject}\n${snippet}`;
  return NOISE_PATTERNS.some((re) => re.test(combined));
}

function classifyReceipt({ gmailAccount, subject, sender, text, attachments, personalAccounts }) {
  const normalizedText = String(text || '').replace(/\s+/g, ' ').trim();
  const fullText = `${subject}\n${sender}\n${normalizedText}`;
  const isPersonalAccount = personalAccounts.has(String(gmailAccount || '').toLowerCase());
  // Buscar plataforma de negocio en asunto/remitente y primeros 350 caracteres; en cuentas personales/matriz revisar hasta 2000 caracteres para evitar desviar renovaciones de negocio
  const headerText = `${subject}\n${sender}`;
  let detectedPlatform = detectBusinessPlatform(headerText) || detectBusinessPlatform(normalizedText.slice(0, 350));
  if (!detectedPlatform && isPersonalAccount) {
    detectedPlatform = detectBusinessPlatform(normalizedText.slice(0, 2000));
  }
  const electronic = isElectronicInvoice(fullText, attachments);
  const pdf = hasPdfAttachment(attachments);
  const { amount, currency } = extractAmountAndCurrency(`${subject}\n${normalizedText.slice(0, 3000)}`);
  const vendor = cleanVendorFromSender(sender, detectedPlatform);

  let scope = 'business';
  if (isPersonalAccount && !detectedPlatform) {
    scope = 'personal';
  } else if (!isPersonalAccount && !detectedPlatform && !electronic) {
    scope = 'review';
  }

  return {
    scope,
    platform: detectedPlatform,
    vendor,
    amount,
    currency,
    hasElectronicInvoice: electronic,
    hasPdfAttachment: pdf,
    personalCategory: detectPersonalCategory(fullText)
  };
}

function resolveAccountsToScan(requestedAccounts, personalAccounts) {
  const available = getAvailableTokenEmails();
  if (Array.isArray(requestedAccounts) && requestedAccounts.length > 0) {
    const reqSet = new Set(requestedAccounts.map((e) => String(e || '').toLowerCase().trim()).filter(Boolean));
    return available.filter((e) => reqSet.has(e));
  }
  // Por defecto prioriza cuentas personales + cuentas de negocio conocidas con token activo
  const priority = new Set([...personalAccounts]);
  return [
    ...available.filter((e) => priority.has(e)),
    ...available.filter((e) => !priority.has(e))
  ];
}

async function convertUsdToCopSafe(usdAmount) {
  try {
    const fx = await accountingService.getUsdToCopRate();
    const rate = Number(fx?.effectiveRate || fx?.trm || 3500);
    return Math.round(Number(usdAmount) * rate);
  } catch (_) {
    return Math.round(Number(usdAmount) * 3500);
  }
}

async function collectReceiptsFromGmail(options = {}) {
  if (collectorRunning) {
    return { success: false, skipped: true, reason: 'Collector ya está en ejecución' };
  }
  collectorRunning = true;

  const daysBack = Math.max(1, Math.min(90, parseInt(options.daysBack, 10) || 7));
  const maxPerAccount = Math.max(1, Math.min(50, parseInt(options.maxPerAccount, 10) || 15));
  const dryRun = Boolean(options.dryRun);
  const personalAccounts = getConfiguredPersonalAccounts();
  const accounts = resolveAccountsToScan(options.accounts, personalAccounts);

  const summary = {
    startedAt: new Date().toISOString(),
    dryRun,
    daysBack,
    accountsScanned: 0,
    accountsFailed: [],
    businessFound: 0,
    businessRenewalsLinked: 0,
    personalInserted: 0,
    needsReview: 0,
    duplicatesSkipped: 0,
    noiseSkipped: 0,
    preview: []
  };

  const gmailQuery = `subject:(factura OR recibo OR comprobante OR invoice OR receipt OR "order confirmation" OR "tu factura" OR "orden de compra" OR "electronic invoice" OR "gracias por tu pedido" OR "resumen de pago" OR "comprobante de pago" OR renovación OR suscripción OR "pago automático" OR "cargo automático" OR "pago aprobado" OR "pago exitoso" OR cobro OR billing) newer_than:${daysBack}d -subject:"Detalle de tu venta por Bre-B" -subject:extracto -subject:citacion -subject:tutela -subject:radicado -subject:reclamacion -subject:garantia`;

  try {
    await ensureReceiptCollectorSchema();

    for (const email of accounts) {
      let auth;
      try {
        auth = await getOAuth2Client('gmail', null, email);
      } catch (err) {
        summary.accountsFailed.push({ email, error: err.message });
        continue;
      }
      if (!auth) continue;

      const gmail = google.gmail({ version: 'v1', auth });
      let messages = [];
      try {
        const res = await gmail.users.messages.list({
          userId: 'me',
          q: gmailQuery,
          maxResults: maxPerAccount
        });
        messages = res.data.messages || [];
        summary.accountsScanned += 1;
      } catch (err) {
        summary.accountsFailed.push({ email, error: err.message });
        continue;
      }

      for (const msg of messages) {
        try {
          const [existsRows] = await pool.query(
            'SELECT id FROM receipt_collector_log WHERE email_id = ? AND gmail_account = ? LIMIT 1',
            [msg.id, email]
          );
          if (existsRows.length > 0) {
            summary.duplicatesSkipped += 1;
            continue;
          }

          const fullMsg = await gmail.users.messages.get({
            userId: 'me',
            id: msg.id,
            format: 'full'
          });
          const headers = fullMsg.data?.payload?.headers || [];
          const subject = getHeader(headers, 'Subject').slice(0, 250);
          const sender = getHeader(headers, 'From').slice(0, 250);
          const snippet = String(fullMsg.data?.snippet || '').slice(0, 500);

          if (isNoiseEmail(subject, snippet)) {
            summary.noiseSkipped += 1;
            continue;
          }

          const extracted = extractMessageParts(fullMsg.data?.payload);
          const internalMs = Number(fullMsg.data?.internalDate) || Date.now();
          const receiptDate = getBogotaDateStr(new Date(internalMs));
          const yearMonth = receiptDate.slice(0, 7);

          const info = classifyReceipt({
            gmailAccount: email,
            subject,
            sender,
            text: `${snippet}\n${extracted.text}`,
            attachments: extracted.attachments,
            personalAccounts
          });

          const driveFolder = info.scope === 'personal'
            ? `Soportes/Personal/${yearMonth}`
            : `Soportes/Negocio/${yearMonth}`;

          // Solo si es personal Y tiene monto claro > 0 lo insertamos en personal_expenses
          let personalExpenseId = null;
          let accountRenewalId = null;
          let status = info.scope === 'review' ? 'needs_review' : 'collected';

          if (dryRun) {
            if (summary.preview.length < 25) {
              summary.preview.push({
                email,
                scope: info.scope,
                vendor: info.vendor,
                platform: info.platform,
                amount: info.amount,
                currency: info.currency,
                receiptDate,
                driveFolder,
                subject,
                hasElectronicInvoice: info.hasElectronicInvoice
              });
            }
            if (info.scope === 'business') summary.businessFound += 1;
            else if (info.scope === 'personal') summary.personalInserted += 1;
            else summary.needsReview += 1;
            continue;
          }

          if (info.scope === 'personal' && info.amount && info.amount > 0) {
            const amountCop = info.currency === 'USD'
              ? await convertUsdToCopSafe(info.amount)
              : info.amount;
            const usdNote = info.currency === 'USD' ? ` (USD ${info.amount})` : '';
            const desc = `${info.vendor}: ${subject || 'Recibo Gmail'}${usdNote}`.slice(0, 250);
            const [peIns] = await pool.query(
              `INSERT INTO personal_expenses
               (category, description, amount, expense_date, is_recurring, receipt_email_id, receipt_account, vendor, has_electronic_invoice, drive_folder, currency)
               VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
              [
                info.personalCategory,
                desc,
                amountCop,
                receiptDate,
                msg.id,
                email,
                info.vendor,
                info.hasElectronicInvoice ? 1 : 0,
                driveFolder,
                info.currency
              ]
            );
            personalExpenseId = peIns.insertId;
            status = 'linked_personal';
            summary.personalInserted += 1;
          } else if (info.scope === 'personal') {
            status = 'needs_review';
            summary.needsReview += 1;
          } else if (info.scope === 'business') {
            summary.businessFound += 1;
            if (info.platform && info.amount && info.amount > 0) {
              try {
                const amountCop = info.currency === 'USD'
                  ? await convertUsdToCopSafe(info.amount)
                  : info.amount;
                const expirationDate = addDaysToIsoDate(receiptDate, 30);
                const renewalRes = await accountingService.recordAccountRenewal({
                  platform: info.platform,
                  account_email: email,
                  provider: info.vendor,
                  payment_method: 'Pago automático Gmail',
                  amount_paid: amountCop,
                  renewal_date: receiptDate,
                  expiration_date: expirationDate,
                  duration_days: 30,
                  notes: subject,
                  registered_by: 'Bot Gmail Collector',
                  sync_to_cash_flow: true,
                  sync_to_excel: true
                });
                accountRenewalId = renewalRes?.renewal_id || renewalRes?.id || null;
                if (accountRenewalId) {
                  status = 'linked_renewal';
                  summary.businessRenewalsLinked += 1;
                } else {
                  status = 'needs_review';
                  summary.needsReview += 1;
                }
              } catch (renErr) {
                console.warn(`[RECEIPT COLLECTOR] Error registrando renovación automática para ${email}/${info.platform}: ${renErr.message}`);
                status = 'needs_review';
                summary.needsReview += 1;
              }
            } else {
              status = 'needs_review';
              summary.needsReview += 1;
            }
          } else {
            summary.needsReview += 1;
          }

          await pool.query(
            `INSERT INTO receipt_collector_log
             (email_id, gmail_account, scope, vendor, platform, subject, sender, amount, currency, receipt_date, has_electronic_invoice, has_pdf_attachment, drive_folder, personal_expense_id, account_renewal_id, status, raw_snippet)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              msg.id,
              email,
              info.scope,
              info.vendor,
              info.platform,
              subject,
              sender,
              info.amount,
              info.currency,
              receiptDate,
              info.hasElectronicInvoice ? 1 : 0,
              info.hasPdfAttachment ? 1 : 0,
              driveFolder,
              personalExpenseId,
              accountRenewalId,
              status,
              snippet
            ]
          );
        } catch (msgErr) {
          console.warn(`[RECEIPT COLLECTOR] Error procesando ${email}/${msg.id}: ${msgErr.message}`);
        }
      }
    }

    summary.finishedAt = new Date().toISOString();
    lastRunSummary = summary;
    console.log(
      `[RECEIPT COLLECTOR] Escaneadas: ${summary.accountsScanned} cuentas | Negocio: ${summary.businessFound} (Renovaciones->DB: ${summary.businessRenewalsLinked}) | Personal->DB: ${summary.personalInserted} | Revisar: ${summary.needsReview} | Duplicados: ${summary.duplicatesSkipped} | DryRun: ${dryRun}`
    );
    return { success: true, summary };
  } catch (err) {
    console.error('[RECEIPT COLLECTOR] Error general:', err.message);
    return { success: false, error: err.message, summary };
  } finally {
    collectorRunning = false;
  }
}

async function getCollectorStatus() {
  await ensureReceiptCollectorSchema();
  const [counts] = await pool.query(
    `SELECT scope, status, COUNT(*) AS total, COALESCE(SUM(amount), 0) AS total_amount
     FROM receipt_collector_log
     GROUP BY scope, status`
  );
  const [recent] = await pool.query(
    `SELECT id, email_id, gmail_account, scope, vendor, platform, subject, amount, currency, receipt_date, has_electronic_invoice, has_pdf_attachment, drive_folder, personal_expense_id, account_renewal_id, status, created_at
     FROM receipt_collector_log
     ORDER BY receipt_date DESC, id DESC
     LIMIT 50`
  );
  const personalAccounts = Array.from(getConfiguredPersonalAccounts());
  const availableTokens = getAvailableTokenEmails();

  return {
    success: true,
    running: collectorRunning,
    lastRunSummary,
    personalAccounts,
    availableTokenCount: availableTokens.length,
    counts,
    recent
  };
}

async function reclassifyReceipt(id, newScope, amountOverride = null, categoryOverride = null) {
  await ensureReceiptCollectorSchema();
  const cleanId = parseInt(id, 10);
  if (!cleanId || !['business', 'personal', 'ignored', 'review'].includes(newScope)) {
    throw new Error('ID o scope inválido.');
  }
  const [rows] = await pool.query('SELECT * FROM receipt_collector_log WHERE id = ? LIMIT 1', [cleanId]);
  if (!rows.length) throw new Error('Registro no encontrado.');
  const row = rows[0];

  const receiptDate = getBogotaDateStr(new Date(row.receipt_date || Date.now()));
  const yearMonth = receiptDate.slice(0, 7);
  const driveFolder = newScope === 'personal'
    ? `Soportes/Personal/${yearMonth}`
    : (newScope === 'business' ? `Soportes/Negocio/${yearMonth}` : null);

  let personalExpenseId = row.personal_expense_id;
  let status = newScope === 'ignored' ? 'ignored' : (newScope === 'review' ? 'needs_review' : 'collected');

  if (newScope === 'personal' && !personalExpenseId) {
    const rawAmt = amountOverride !== null && amountOverride !== undefined ? Number(amountOverride) : Number(row.amount || 0);
    if (rawAmt > 0) {
      const amountCop = row.currency === 'USD' ? await convertUsdToCopSafe(rawAmt) : rawAmt;
      const category = categoryOverride || detectPersonalCategory(`${row.vendor || ''} ${row.subject || ''}`);
      const desc = `${row.vendor || 'Gasto'}: ${row.subject || 'Recibo Gmail'}`.slice(0, 250);
      const [ins] = await pool.query(
        `INSERT INTO personal_expenses
         (category, description, amount, expense_date, is_recurring, receipt_email_id, receipt_account, vendor, has_electronic_invoice, drive_folder, currency)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
        [category, desc, amountCop, receiptDate, row.email_id, row.gmail_account, row.vendor, row.has_electronic_invoice ? 1 : 0, driveFolder, row.currency]
      );
      personalExpenseId = ins.insertId;
      status = 'linked_personal';
    } else {
      status = 'needs_review';
    }
  }

  await pool.query(
    'UPDATE receipt_collector_log SET scope = ?, drive_folder = ?, personal_expense_id = ?, status = ? WHERE id = ?',
    [newScope, driveFolder, personalExpenseId, status, cleanId]
  );

  return { success: true, id: cleanId, scope: newScope, status, personal_expense_id: personalExpenseId };
}

function startReceiptCollectorCron() {
  if (cronStarted) return;
  cronStarted = true;
  console.log('[RECEIPT COLLECTOR] Cron iniciado (escaneo automático cada 12h, daysBack=3).');

  // Espera inicial de 3 minutos tras arranque para no competir con inicialización de Puppeteer/DB
  setTimeout(() => {
    collectReceiptsFromGmail({ daysBack: 3, maxPerAccount: 10 }).catch((e) =>
      console.error('[RECEIPT COLLECTOR] Error en primera pasada:', e.message)
    );
  }, 3 * 60 * 1000);

  setInterval(() => {
    collectReceiptsFromGmail({ daysBack: 3, maxPerAccount: 10 }).catch((e) =>
      console.error('[RECEIPT COLLECTOR] Error en corrida programada:', e.message)
    );
  }, RECEIPT_CRON_INTERVAL_MS);
}

module.exports = {
  ensureReceiptCollectorSchema,
  collectReceiptsFromGmail,
  getCollectorStatus,
  reclassifyReceipt,
  startReceiptCollectorCron
};