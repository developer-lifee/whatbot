const { pool } = require('../database');

let tableReady = false;

async function ensureContentTable() {
  if (tableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content_publications (
      id INT AUTO_INCREMENT PRIMARY KEY,
      agent_name VARCHAR(120) NOT NULL DEFAULT 'Carol Cubillos',
      agent_email VARCHAR(160) NULL,
      sender_jid VARCHAR(120) NULL,
      network VARCHAR(60) NOT NULL DEFAULT 'Redes',
      content_type VARCHAR(60) NOT NULL DEFAULT 'Pieza de contenido',
      description TEXT NOT NULL,
      url VARCHAR(500) NULL,
      has_media TINYINT(1) NOT NULL DEFAULT 0,
      wa_message_id VARCHAR(160) NULL UNIQUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_cp_created (created_at),
      INDEX idx_cp_agent (agent_name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  tableReady = true;
}

function isContentTagText(text) {
  return /(?:^|\s)[@#]contenido\b/i.test(String(text || ''));
}

function detectNetworkAndType(text, url, hasMedia) {
  const low = `${text || ''} ${url || ''}`.toLowerCase();

  let network = 'Redes';
  if (low.includes('instagram.com') || /\b(?:ig|insta|instagram)\b/.test(low)) network = 'Instagram';
  else if (low.includes('tiktok.com') || /\btiktok\b/.test(low)) network = 'TikTok';
  else if (low.includes('facebook.com') || low.includes('fb.watch') || /\b(?:fb|facebook)\b/.test(low)) network = 'Facebook';
  else if (low.includes('youtube.com') || low.includes('youtu.be') || /\b(?:youtube|yt|short)\b/.test(low)) network = 'YouTube';
  else if (/\b(?:whatsapp|estado|estados|difusi[oó]n)\b/.test(low)) network = 'WhatsApp';
  else if (low.includes('canva.com') || /\b(?:canva|dise[nñ]o|flyer|banner|poster)\b/.test(low)) network = 'Canva / Diseño';

  let contentType = 'Pieza de contenido';
  if (/\b(?:reel|reels|video|tiktok|short|shorts)\b/.test(low) || low.includes('/reel/')) contentType = 'Reel / Video';
  else if (/\b(?:historia|historias|story|stories)\b/.test(low)) contentType = 'Historia';
  else if (/\b(?:estado|estados)\b/.test(low)) contentType = 'Estado WA';
  else if (/\b(?:carrusel|post|publicaci[oó]n|feed)\b/.test(low)) contentType = 'Post / Carrusel';
  else if (hasMedia || /\b(?:imagen|foto|flyer|banner|dise[nñ]o|pieza|promo|plantilla)\b/.test(low)) contentType = 'Pieza gráfica';

  return { network, contentType };
}

async function handleContentTagMessage(msg, rawText = '') {
  const fullText = String(rawText || msg?.caption || msg?.body || '').trim();
  if (!fullText || fullText.includes('Contenido registrado en tus métricas')) return null;

  await ensureContentTable();

  const urlMatch = fullText.match(/https?:\/\/[^\s]+/i);
  const url = urlMatch ? urlMatch[0].slice(0, 500) : null;
  const hasMedia = Boolean(msg?.hasMedia);

  let description = fullText
    .replace(/(?:^|\s)[@#]contenido\b/ig, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!description) {
    description = hasMedia ? 'Pieza de contenido multimedia compartida' : 'Publicación de contenido compartida';
  }

  const { network, contentType } = detectNetworkAndType(fullText, url, hasMedia);

  let agentName = 'Carol Cubillos';
  let agentEmail = 'carolcubillos03@outlook.es';
  if (msg?.fromMe) {
    if (!/\bcarol\b/i.test(fullText)) {
      agentName = 'Esteban';
      agentEmail = 'estebanavila182@outlook.com';
    }
  } else {
    const contact = typeof msg?.getContact === 'function' ? await msg.getContact().catch(() => null) : null;
    const contactLabel = String(contact?.name || contact?.pushname || contact?.shortName || '').toLowerCase();
    if (contactLabel.includes('esteban')) {
      agentName = 'Esteban';
      agentEmail = 'estebanavila182@outlook.com';
    }
  }

  const senderJid = String(msg?.author || msg?.from || '').slice(0, 120) || null;
  const waMsgId = String(msg?.id?._serialized || '').slice(0, 160) || null;

  await pool.query(
    `INSERT IGNORE INTO content_publications
     (agent_name, agent_email, sender_jid, network, content_type, description, url, has_media, wa_message_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [agentName, agentEmail, senderJid, network, contentType, description, url, hasMedia ? 1 : 0, waMsgId]
  );

  if (typeof msg?.reply === 'function') {
    const confirm =
      `🎬 *Contenido registrado en tus métricas* ✅\n` +
      `👤 *Creadora:* ${agentName}\n` +
      `📱 *Red / Tipo:* ${network} · ${contentType}\n` +
      `📝 *Detalle:* ${description.slice(0, 180)}`;
    await msg.reply(confirm).catch(() => {});
  }

  return { agentName, agentEmail, network, contentType, description, url };
}

async function getContentActivityMetrics() {
  await ensureContentTable();

  const [todayRows] = await pool.query(`
    SELECT
      agent_name,
      COUNT(*) AS count,
      MIN(created_at) AS first_at,
      MAX(created_at) AS last_at
    FROM content_publications
    WHERE DATE(DATE_SUB(created_at, INTERVAL 5 HOUR)) = DATE(DATE_SUB(NOW(), INTERVAL 5 HOUR))
    GROUP BY agent_name
  `);

  const [totalsRows] = await pool.query(`
    SELECT
      SUM(DATE(DATE_SUB(created_at, INTERVAL 5 HOUR)) = DATE(DATE_SUB(NOW(), INTERVAL 5 HOUR))) AS contentToday,
      SUM(created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)) AS content7d,
      SUM(DATE_FORMAT(DATE_SUB(created_at, INTERVAL 5 HOUR), '%Y-%m') = DATE_FORMAT(DATE_SUB(NOW(), INTERVAL 5 HOUR), '%Y-%m')) AS contentMonth
    FROM content_publications
  `);

  const [recentItems] = await pool.query(`
    SELECT id, agent_name, network, content_type, description, url, has_media, created_at
    FROM content_publications
    ORDER BY id DESC
    LIMIT 20
  `);

  const t = (totalsRows && totalsRows[0]) || {};
  return {
    owner: 'Carol Cubillos',
    contentToday: Number(t.contentToday || 0),
    content7d: Number(t.content7d || 0),
    contentMonth: Number(t.contentMonth || 0),
    byAgentToday: (todayRows || []).map(r => ({
      agent_name: r.agent_name,
      count: Number(r.count || 0),
      first_at: r.first_at,
      last_at: r.last_at
    })),
    recentItems: recentItems || []
  };
}

module.exports = {
  ensureContentTable,
  isContentTagText,
  handleContentTagMessage,
  getContentActivityMetrics
};
