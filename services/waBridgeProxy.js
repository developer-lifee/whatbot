const http = require('http');

const WORKER_HOST = '127.0.0.1';
const WORKER_PORT = Number(process.env.WA_WORKER_PORT || 3001);
const SAAS_WORKER_PORT = Number(process.env.SAAS_WORKER_PORT || 3002);
const WORKER_BASE_URL = process.env.WA_WORKER_URL || `http://${WORKER_HOST}:${WORKER_PORT}`;
const INTERNAL_BRIDGE_KEY = process.env.WA_BRIDGE_KEY || process.env.SESSION_SECRET || 'sheerit-internal-wa-bridge-v1';

// Rutas del motor SaaS (/mi-bot, clientes como Kromex) -> proceso dedicado sheerit-saas-worker (127.0.0.1:3002)
const SAAS_PROXY_PREFIXES = [
  '/api/saas-bot',
  '/api/admin/saas-bots'
];

// Rutas del bot principal de Sheerit (WhatsApp Web, tickets, QR) -> worker whatbot (127.0.0.1:3001)
const WORKER_PROXY_PREFIXES = [
  '/api/whatsapp',
  '/api/admin/whatsapp',
  '/api/admin/tickets',
  '/api/admin/chat-messages',
  '/api/admin/send-message',
  '/api/admin/bulk-send',
  '/api/admin/reminders',
  '/api/qr',
  '/api/events'
];

function resolveProxyTarget(reqPath) {
  const clean = String(reqPath || '').split('?')[0];
  if (SAAS_PROXY_PREFIXES.some(prefix => clean === prefix || clean.startsWith(`${prefix}/`))) {
    return { port: SAAS_WORKER_PORT, label: 'sheerit-saas-worker' };
  }
  if (WORKER_PROXY_PREFIXES.some(prefix => clean === prefix || clean.startsWith(`${prefix}/`))) {
    return { port: WORKER_PORT, label: 'whatbot' };
  }
  return null;
}

/**
 * Middleware transparente en sheerit-api (puerto 3000) que reenvía:
 * - /api/saas-bot* y /api/admin/saas-bots* -> sheerit-saas-worker (127.0.0.1:3002)
 * - /api/admin/tickets*, /api/whatsapp*, /api/qr, /api/events -> whatbot (127.0.0.1:3001)
 * Soporta JSON, multipart/form-data (audios/imágenes) y SSE sin corromper streams.
 */
function createWaWorkerProxyMiddleware() {
  return (req, res, next) => {
    const target = resolveProxyTarget(req.path);
    if (!target) return next();

    const headers = { ...req.headers };
    headers.host = `${WORKER_HOST}:${target.port}`;
    headers['x-forwarded-by'] = 'sheerit-api';

    const proxyReq = http.request(
      {
        hostname: WORKER_HOST,
        port: target.port,
        path: req.originalUrl || req.url,
        method: req.method,
        headers,
        timeout: 90000
      },
      (proxyRes) => {
        res.status(proxyRes.statusCode || 502);
        for (const [k, v] of Object.entries(proxyRes.headers)) {
          if (v !== undefined && k.toLowerCase() !== 'transfer-encoding') {
            try { res.setHeader(k, v); } catch {}
          }
        }
        proxyRes.pipe(res);
      }
    );

    proxyReq.on('timeout', () => {
      proxyReq.destroy(new Error(`${target.label} timeout`));
    });

    proxyReq.on('error', (err) => {
      if (res.headersSent) return;
      console.warn(`[sheerit-api -> ${target.label} proxy] ${req.method} ${req.originalUrl} falló: ${err.message}`);
      res.status(503).json({
        success: false,
        workerRestarting: true,
        message: `El servicio ${target.label} se está reiniciando (~10s). Los demás módulos del panel siguen funcionando con normalidad.`
      });
    });

    req.pipe(proxyReq);
  };
}

async function callWorkerBridge(endpoint, body = null, timeoutMs = 15000) {
  const res = await fetch(`${WORKER_BASE_URL}${endpoint}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      'x-internal-bridge-key': INTERNAL_BRIDGE_KEY
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || data.message || `Worker bridge HTTP ${res.status}`);
  }
  return data;
}

/**
 * Proxy liviano que reemplaza a whatsapp-web.js Client dentro de sheerit-api (sin Chromium).
 * Cualquier ruta de sheerit-api que llame client.sendMessage() o client.getState()
 * se delega transparentemente a whatbot (127.0.0.1:3001).
 */
function createRemoteWaClientProxy() {
  return {
    isRemoteProxy: true,
    info: null,
    pupBrowser: null,
    pupPage: null,
    on: () => {},
    once: () => {},
    off: () => {},
    removeListener: () => {},
    emit: () => false,
    async initialize() { return; },
    async destroy() { return; },
    async getState() {
      try {
        const res = await callWorkerBridge('/internal/wa/health', null, 3000);
        return res.state || res.status || 'DISCONNECTED';
      } catch {
        return 'DISCONNECTED';
      }
    },
    async getNumberId(phone) {
      const res = await callWorkerBridge('/internal/wa/get-number-id', { phone }, 10000);
      return res.numberId || null;
    },
    async getContactById(id) {
      const res = await callWorkerBridge('/internal/wa/get-contact-by-id', { id }, 10000);
      return res.contact || null;
    },
    async sendMessage(jid, content, options = {}) {
      let serializedContent = content;
      let isMedia = false;
      if (content && typeof content === 'object' && content.mimetype && content.data) {
        isMedia = true;
        serializedContent = {
          mimetype: content.mimetype,
          data: content.data,
          filename: content.filename || null
        };
      }
      const res = await callWorkerBridge('/internal/wa/send-message', {
        jid,
        content: serializedContent,
        isMedia,
        options: options && typeof options === 'object' ? { caption: options.caption, sendAudioAsVoice: options.sendAudioAsVoice } : {}
      }, 25000);
      return res.result || { id: { _serialized: res.messageId || `remote_${Date.now()}` } };
    }
  };
}

/**
 * Endpoints internos expuestos únicamente en whatbot (127.0.0.1:3001) para atender
 * peticiones de envío/estado desde sheerit-api (puerto 3000).
 */
function registerInternalWaBridgeRoutes(app, getClientFn, getStatusFn) {
  const verifyInternal = (req, res, next) => {
    if (req.headers['x-internal-bridge-key'] !== INTERNAL_BRIDGE_KEY) {
      return res.status(403).json({ success: false, error: 'Forbidden internal bridge' });
    }
    next();
  };

  app.get('/internal/wa/health', verifyInternal, async (req, res) => {
    try {
      const client = getClientFn();
      const status = typeof getStatusFn === 'function' ? getStatusFn() : 'UNKNOWN';
      let state = status;
      if (client && typeof client.getState === 'function') {
        state = await Promise.race([
          client.getState().catch(() => status),
          new Promise(resolve => setTimeout(() => resolve(status), 2500))
        ]);
      }
      res.json({ success: true, status, state, connected: state === 'CONNECTED' || status === 'CONNECTED' });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.post('/internal/wa/send-message', verifyInternal, async (req, res) => {
    try {
      const client = getClientFn();
      if (!client) return res.status(503).json({ success: false, error: 'WhatsApp client not ready' });
      const { jid, content, isMedia, options = {} } = req.body || {};
      if (!jid) return res.status(400).json({ success: false, error: 'Missing jid' });
      let payload = content;
      if (isMedia && content && content.mimetype && content.data) {
        const { MessageMedia } = require('whatsapp-web.js');
        payload = new MessageMedia(content.mimetype, content.data, content.filename || undefined);
      }
      const sent = await client.sendMessage(jid, payload, options);
      res.json({ success: true, messageId: sent?.id?._serialized || null });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.post('/internal/wa/get-number-id', verifyInternal, async (req, res) => {
    try {
      const client = getClientFn();
      if (!client) return res.status(503).json({ success: false, error: 'WhatsApp client not ready' });
      const numberId = await client.getNumberId(String(req.body?.phone || ''));
      res.json({ success: true, numberId });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.post('/internal/wa/get-contact-by-id', verifyInternal, async (req, res) => {
    try {
      const client = getClientFn();
      if (!client) return res.status(503).json({ success: false, error: 'WhatsApp client not ready' });
      const contact = await client.getContactById(String(req.body?.id || ''));
      res.json({
        success: true,
        contact: contact ? { id: contact.id, name: contact.name, pushname: contact.pushname, number: contact.number } : null
      });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });
}

module.exports = {
  createWaWorkerProxyMiddleware,
  createRemoteWaClientProxy,
  registerInternalWaBridgeRoutes,
  callWorkerBridge
};
