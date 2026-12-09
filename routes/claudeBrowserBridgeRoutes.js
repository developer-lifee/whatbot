const crypto = require('crypto');
const zlib = require('zlib');
const express = require('express');

const BROWSER_BRIDGE_VERSION = '1.0.1';
const POLL_TIMEOUT_MS = 22 * 1000;
const ONLINE_GRACE_MS = 45 * 1000;
const TOOL_TIMEOUT_MS = 35 * 1000;

// Registry en memoria: userId -> { version, tabsCount, activeTitle, activeUrl, lastSeenAt, queue, pendingWaiter, inflight }
const browserRegistry = new Map();

const BROWSER_EXTENSION_ANTHROPIC_TOOLS = [
  {
    name: 'browser_list_tabs',
    description:
      'Lista todas las pestañas abiertas en el navegador Chrome/Edge del usuario (id, título, URL y cuál está activa). Úsala primero cuando no sepas qué pestañas tiene abiertas o necesites elegir una pestaña específica.',
    input_schema: {
      type: 'object',
      properties: {},
      required: []
    }
  },
  {
    name: 'browser_read_dom',
    description:
      'Lee el DOM vivo de una pestaña del navegador del usuario (10x más rápido y económico que capturas): devuelve título, URL, texto visible y una lista numerada [ref] de todos los botones, enlaces, inputs, selects y campos editables visibles. Usa los números [ref] con browser_click y browser_type.',
    input_schema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'ID de la pestaña (de browser_list_tabs). Si se omite, usa la pestaña de trabajo más reciente distinta a sheerit.co/claude.'
        },
        maxTextChars: {
          type: 'integer',
          description: 'Máximo de caracteres de texto visible a devolver (por defecto 10000, máximo 16000).'
        }
      },
      required: []
    }
  },
  {
    name: 'browser_click',
    description:
      'Hace clic real sobre un elemento del DOM en el navegador del usuario usando el número ref devuelto por browser_read_dom, un selector CSS o texto visible. Funciona en React, Vue, GitHub, Gmail, paneles Pterodactyl, etc.',
    input_schema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'ID de la pestaña objetivo (opcional).'
        },
        ref: {
          type: 'integer',
          description: 'Número de referencia [ref] del elemento obtenido con browser_read_dom (recomendado).'
        },
        selector: {
          type: 'string',
          description: 'Selector CSS alternativo si no se usa ref.'
        },
        text: {
          type: 'string',
          description: 'Texto visible del botón/enlace alternativo si no se usa ref ni selector.'
        }
      },
      required: []
    }
  },
  {
    name: 'browser_type',
    description:
      'Escribe texto en un input, textarea o editor contenteditable del navegador usando el ref de browser_read_dom o selector CSS. Compatible con formularios React/Vue/Angular.',
    input_schema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'ID de la pestaña objetivo (opcional).'
        },
        ref: {
          type: 'integer',
          description: 'Número de referencia [ref] del campo obtenido con browser_read_dom.'
        },
        selector: {
          type: 'string',
          description: 'Selector CSS alternativo si no se usa ref.'
        },
        text: {
          type: 'string',
          description: 'Texto a ingresar en el campo.'
        },
        clear: {
          type: 'boolean',
          description: 'Si es true (por defecto), reemplaza el contenido actual antes de escribir.'
        },
        pressEnter: {
          type: 'boolean',
          description: 'Si es true, envía tecla Enter / submit después de escribir.'
        }
      },
      required: ['text']
    }
  },
  {
    name: 'browser_navigate',
    description:
      'Navega a una URL en el navegador del usuario (en pestaña actual o nueva), o ejecuta back/forward/reload, esperando a que cargue la página.',
    input_schema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'URL completa https://... a abrir (requerida si action no es back/forward/reload).'
        },
        tabId: {
          type: 'integer',
          description: 'ID de la pestaña a navegar (opcional).'
        },
        newTab: {
          type: 'boolean',
          description: 'Si es true, abre una nueva pestaña con esa URL.'
        },
        action: {
          type: 'string',
          enum: ['goto', 'back', 'forward', 'reload'],
          description: 'Acción de navegación (por defecto "goto").'
        }
      },
      required: []
    }
  },
  {
    name: 'browser_scroll',
    description:
      'Desplaza la página del navegador hacia arriba, abajo, inicio o final para cargar o ver más elementos del DOM.',
    input_schema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'ID de la pestaña objetivo (opcional).'
        },
        direction: {
          type: 'string',
          enum: ['down', 'up', 'top', 'bottom'],
          description: 'Dirección del desplazamiento.'
        },
        pixels: {
          type: 'integer',
          description: 'Cantidad aproximada de píxeles (por defecto 700).'
        }
      },
      required: ['direction']
    }
  },
  {
    name: 'browser_screenshot',
    description:
      'Toma una captura visual de la pestaña activa del navegador SOLO cuando necesites inspeccionar diseño visual, gráficos o algo que el DOM no muestre. Para texto, botones y formularios prefiere siempre browser_read_dom.',
    input_schema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'ID de la pestaña a activar y capturar (opcional).'
        }
      },
      required: []
    }
  }
];

function getOrCreateBrowserState(userId) {
  const uid = Number(userId);
  let state = browserRegistry.get(uid);
  if (!state) {
    state = {
      userId: uid,
      version: '',
      tabsCount: 0,
      activeTitle: '',
      activeUrl: '',
      lastSeenAt: 0,
      queue: [],
      pendingWaiter: null,
      inflight: new Map()
    };
    browserRegistry.set(uid, state);
  }
  return state;
}

function isBrowserBridgeOnline(userId) {
  const state = browserRegistry.get(Number(userId));
  if (!state) return false;
  return Boolean(state.pendingWaiter) || Date.now() - state.lastSeenAt < ONLINE_GRACE_MS;
}

function getBrowserBridgeInfo(userId) {
  const state = browserRegistry.get(Number(userId));
  if (!state) {
    return {
      online: false,
      version: null,
      tabsCount: 0,
      activeTitle: null,
      activeUrl: null,
      lastSeenAt: null
    };
  }
  return {
    online: isBrowserBridgeOnline(userId),
    version: state.version || null,
    tabsCount: Number(state.tabsCount || 0),
    activeTitle: state.activeTitle || null,
    activeUrl: state.activeUrl || null,
    lastSeenAt: state.lastSeenAt ? new Date(state.lastSeenAt).toISOString() : null
  };
}

function disconnectBrowserBridge(userId) {
  const uid = Number(userId);
  const state = browserRegistry.get(uid);
  if (!state) return;
  if (state.pendingWaiter) {
    clearTimeout(state.pendingWaiter.timer);
    try {
      if (!state.pendingWaiter.res.headersSent) {
        state.pendingWaiter.res.status(401).json({ success: false, message: 'Extensión desconectada.' });
      }
    } catch {}
    state.pendingWaiter = null;
  }
  for (const [, entry] of state.inflight.entries()) {
    clearTimeout(entry.timer);
    entry.resolve({ ok: false, error: 'Extensión de navegador desconectada.' });
  }
  state.inflight.clear();
  state.queue = [];
  browserRegistry.delete(uid);
}

function dispatchBrowserToolCall(userId, toolName, input = {}) {
  const uid = Number(userId);
  if (!isBrowserBridgeOnline(uid)) {
    return Promise.resolve({
      ok: false,
      error: 'La extensión Chrome de Sheerit no está conectada en este momento. Pídele al usuario abrir Chrome con la extensión instalada.'
    });
  }

  const state = getOrCreateBrowserState(uid);
  const jobId = `bjob_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
  const job = {
    jobId,
    toolName,
    input: input && typeof input === 'object' ? input : {},
    createdAt: Date.now()
  };

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.inflight.delete(jobId);
      resolve({
        ok: false,
        error: `Tiempo de espera agotado (${Math.round(TOOL_TIMEOUT_MS / 1000)}s) ejecutando ${toolName} en el navegador.`
      });
    }, TOOL_TIMEOUT_MS);

    state.inflight.set(jobId, { resolve, timer });

    if (state.pendingWaiter) {
      const waiter = state.pendingWaiter;
      state.pendingWaiter = null;
      clearTimeout(waiter.timer);
      try {
        waiter.res.json({ jobs: [job] });
        return;
      } catch {
        // fallback to queue
      }
    }
    state.queue.push(job);
  });
}

// --- Utilidad CRC32 + Generador ZIP estándar (Store method 0, cero dependencias) ---
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(String(entry.name), 'utf8');
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8');
    const crc = crc32(dataBuf);
    const size = dataBuf.length;

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHdr.writeUInt16LE(20, 4); // version needed
    localHdr.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHdr.writeUInt16LE(0, 8); // compression method: store
    localHdr.writeUInt16LE(0, 10); // mod time
    localHdr.writeUInt16LE(0x5921, 12); // mod date
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(size, 18);
    localHdr.writeUInt32LE(size, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localChunks.push(localHdr, nameBuf, dataBuf);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0); // central dir signature
    centralHdr.writeUInt16LE(20, 4); // version made by
    centralHdr.writeUInt16LE(20, 6); // version needed
    centralHdr.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHdr.writeUInt16LE(0, 10); // store
    centralHdr.writeUInt16LE(0, 12);
    centralHdr.writeUInt16LE(0x5921, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(size, 20);
    centralHdr.writeUInt32LE(size, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);

    centralChunks.push(centralHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + dataBuf.length;
  }

  const centralDirBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDirBuf, eocd]);
}

// Genera un icono PNG RGBA válido (64x64) de gradiente índigo/violeta con destello blanco central
let cachedIconPng = null;
function getExtensionIconPng() {
  if (cachedIconPng) return cachedIconPng;
  const w = 64;
  const h = 64;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  for (let y = 0; y < h; y++) {
    const rowOff = y * (w * 4 + 1);
    raw[rowOff] = 0; // filter none
    for (let x = 0; x < w; x++) {
      const px = rowOff + 1 + x * 4;
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist > 30) {
        raw[px] = 0; raw[px + 1] = 0; raw[px + 2] = 0; raw[px + 3] = 0;
        continue;
      }
      // Gradiente índigo (#4f46e5) -> violeta (#9333ea)
      const t = (x + y) / (w + h);
      let r = Math.round(79 + (147 - 79) * t);
      let g = Math.round(70 + (51 - 70) * t);
      let b = Math.round(229 + (234 - 229) * t);
      // Estrella / destello blanco en el centro
      const ax = Math.abs(dx);
      const ay = Math.abs(dy);
      const star = (ax < 3.5 && ay < 16) || (ay < 3.5 && ax < 16) || (ax + ay < 11);
      if (star) {
        r = 255; g = 255; b = 255;
      }
      raw[px] = r; raw[px + 1] = g; raw[px + 2] = b; raw[px + 3] = 255;
    }
  }

  function pngChunk(type, dataBuf) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(dataBuf.length, 0);
    const crcVal = crc32(Buffer.concat([typeBuf, dataBuf]));
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crcVal, 0);
    return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
  }

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  cachedIconPng = Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
  return cachedIconPng;
}

function buildExtensionBackgroundJs() {
  return `// Sheerit Claude Browser Extension (Manifest V3) — v${BROWSER_BRIDGE_VERSION}
const VERSION = '${BROWSER_BRIDGE_VERSION}';
const ALARM_NAME = 'sheerit-claude-keepalive';

let pollRunning = false;
let currentAbort = null;

async function getConfig() {
  const stored = await chrome.storage.local.get(['apiKey', 'baseUrl', 'enabled']);
  if (stored.apiKey) {
    return {
      apiKey: String(stored.apiKey).trim(),
      baseUrl: String(stored.baseUrl || 'https://sheerit.co/api/claude-code').replace(/\\/$/, ''),
      enabled: stored.enabled !== false
    };
  }
  try {
    const res = await fetch(chrome.runtime.getURL('config.json'));
    const cfg = await res.json();
    if (cfg && cfg.apiKey) {
      const normalized = {
        apiKey: String(cfg.apiKey).trim(),
        baseUrl: String(cfg.baseUrl || 'https://sheerit.co/api/claude-code').replace(/\\/$/, ''),
        enabled: true
      };
      await chrome.storage.local.set(normalized);
      return normalized;
    }
  } catch (_) {}
  return { apiKey: '', baseUrl: 'https://sheerit.co/api/claude-code', enabled: false };
}

async function setStatus(patch) {
  await chrome.storage.local.set({ ...patch, updatedAt: Date.now() });
}

function setActionBadge(mode) {
  try {
    if (mode === 'working') {
      chrome.action.setBadgeText({ text: '⚡' });
      chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
      chrome.action.setTitle({ title: 'Sheerit Claude — Trabajando en el navegador...' });
    } else if (mode === 'idle') {
      chrome.action.setBadgeText({ text: 'ON' });
      chrome.action.setBadgeBackgroundColor({ color: '#10b981' });
      chrome.action.setTitle({ title: 'Sheerit Claude — Conectado (En espera)' });
    } else {
      chrome.action.setBadgeText({ text: '' });
      chrome.action.setTitle({ title: 'Sheerit Claude — En pausa / desconectado' });
    }
  } catch (_) {}
}

const TOOL_LABELS = {
  browser_list_tabs: 'Revisando pestañas',
  browser_read_dom: 'Leyendo página (DOM)',
  browser_click: 'Haciendo clic',
  browser_type: 'Escribiendo texto',
  browser_navigate: 'Navegando a URL',
  browser_scroll: 'Desplazando página',
  browser_screenshot: 'Tomando captura'
};

async function setTabWorkingBanner(tabId, label) {
  if (!tabId) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      args: [String(label || '')],
      func: (text) => {
        const ID = '__sheerit_claude_working_pill__';
        let el = document.getElementById(ID);
        if (!text) {
          if (el) el.remove();
          return;
        }
        if (!el) {
          el = document.createElement('div');
          el.id = ID;
          el.style.cssText = [
            'position:fixed',
            'bottom:16px',
            'right:16px',
            'z-index:2147483647',
            'display:flex',
            'align-items:center',
            'gap:8px',
            'padding:8px 14px',
            'border-radius:999px',
            'background:rgba(15,23,42,0.92)',
            'color:#f8fafc',
            'border:1px solid rgba(245,158,11,0.7)',
            'box-shadow:0 8px 28px rgba(0,0,0,0.35)',
            'font:600 12px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif',
            'pointer-events:none',
            'backdrop-filter:blur(8px)'
          ].join(';');
          document.documentElement.appendChild(el);
        }
        el.innerHTML = '<span style="width:8px;height:8px;border-radius:99px;background:#f59e0b;display:inline-block;"></span><span>✨ Claude trabajando: ' + text.replace(/</g, '&lt;') + '</span>';
      }
    });
  } catch (_) {}
}

async function resolveTargetTab(requestedTabId) {
  if (requestedTabId) {
    try {
      const tab = await chrome.tabs.get(Number(requestedTabId));
      if (tab && tab.id) return tab;
    } catch (_) {}
  }
  const allTabs = await chrome.tabs.query({});
  const webTabs = allTabs.filter((t) => t.id && /^https?:\\/\\//i.test(String(t.url || '')));
  // Preferir la pestaña activa que NO sea sheerit.co/claude
  const activeNonClaude = webTabs.find((t) => t.active && !/sheerit\\.co\\/claude/i.test(String(t.url || '')));
  if (activeNonClaude) return activeNonClaude;
  // Si el usuario está mirando sheerit.co/claude, elegir la pestaña web más reciente distinta a sheerit.co/claude
  const nonClaude = webTabs
    .filter((t) => !/sheerit\\.co\\/claude/i.test(String(t.url || '')))
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  if (nonClaude.length > 0) return nonClaude[0];
  return webTabs.find((t) => t.active) || webTabs[0] || allTabs[0] || null;
}

function waitForTabComplete(tabId, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve();
    };
    const listener = (updatedId, info) => {
      if (updatedId === tabId && info.status === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((t) => {
      if (t && t.status === 'complete') finish();
    }).catch(finish);
  });
}

async function executeBrowserJob(job) {
  const { toolName, input = {} } = job;
  try {
    if (toolName === 'browser_list_tabs') {
      const tabs = await chrome.tabs.query({});
      const lines = tabs.map((t) => {
        const mark = t.active ? ' [ACTIVA]' : '';
        return \`Tab #\${t.id}\${mark}: "\${String(t.title || 'Sin título').slice(0, 90)}" — \${String(t.url || '').slice(0, 160)}\`;
      });
      return {
        ok: true,
        output: \`Pestañas abiertas (\${tabs.length}):\\n\` + (lines.join('\\n') || 'Ninguna')
      };
    }

    if (toolName === 'browser_navigate') {
      const action = String(input.action || 'goto');
      if (input.newTab && input.url) {
        const created = await chrome.tabs.create({ url: String(input.url), active: true });
        await waitForTabComplete(created.id, 12000);
        const fresh = await chrome.tabs.get(created.id).catch(() => created);
        return { ok: true, output: \`Nueva pestaña #\${fresh.id} abierta y cargada: \${fresh.title || ''} (\${fresh.url || input.url})\` };
      }
      const tab = await resolveTargetTab(input.tabId);
      if (!tab || !tab.id) {
        if (input.url) {
          const created = await chrome.tabs.create({ url: String(input.url), active: true });
          await waitForTabComplete(created.id, 12000);
          return { ok: true, output: \`Pestaña #\${created.id} abierta en \${input.url}\` };
        }
        return { ok: false, error: 'No hay pestañas web disponibles.' };
      }
      if (action === 'reload') {
        await chrome.tabs.reload(tab.id);
      } else if (action === 'back') {
        await chrome.tabs.goBack(tab.id);
      } else if (action === 'forward') {
        await chrome.tabs.goForward(tab.id);
      } else {
        if (!input.url) return { ok: false, error: 'Falta el parámetro url.' };
        await chrome.tabs.update(tab.id, { url: String(input.url), active: true });
      }
      await waitForTabComplete(tab.id, 12000);
      const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
      return { ok: true, output: \`Navegación completada en Tab #\${fresh.id}: "\${fresh.title || ''}" — \${fresh.url || ''}\` };
    }

    if (toolName === 'browser_screenshot') {
      const tab = await resolveTargetTab(input.tabId);
      if (!tab || !tab.id) return { ok: false, error: 'No se encontró pestaña web para capturar.' };
      await chrome.tabs.update(tab.id, { active: true });
      await new Promise((r) => setTimeout(r, 250));
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 55 });
      const b64 = String(dataUrl || '').replace(/^data:image\\/[a-z]+;base64,/i, '');
      return {
        ok: true,
        output: \`Captura tomada de Tab #\${tab.id}: "\${tab.title || ''}" (\${tab.url || ''})\`,
        imageBase64: b64,
        imageMime: 'image/jpeg'
      };
    }

    const tab = await resolveTargetTab(input.tabId);
    if (!tab || !tab.id) {
      return { ok: false, error: 'No hay ninguna pestaña web abierta (abre una página http/https en Chrome).' };
    }
    if (!/^https?:\\/\\//i.test(String(tab.url || ''))) {
      return { ok: false, error: \`Chrome no permite leer el DOM de páginas internas (\${tab.url}). Usa browser_navigate para abrir un sitio web.\` };
    }

    if (toolName === 'browser_read_dom') {
      const maxTextChars = Math.max(1500, Math.min(16000, Number(input.maxTextChars) || 10000));
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        args: [maxTextChars],
        func: (maxChars) => {
          const isVisible = (el) => {
            if (!el || el.nodeType !== 1) return false;
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
            const rect = el.getBoundingClientRect();
            return rect.width > 1 && rect.height > 1;
          };
          document.querySelectorAll('[data-sheerit-ref]').forEach((el) => el.removeAttribute('data-sheerit-ref'));
          const selector = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [contenteditable="true"], [tabindex]:not([tabindex="-1"])';
          const nodes = Array.from(document.querySelectorAll(selector));
          const interactive = [];
          let refId = 1;
          for (const el of nodes) {
            if (refId > 130) break;
            if (!isVisible(el)) continue;
            el.setAttribute('data-sheerit-ref', String(refId));
            const tag = el.tagName.toLowerCase();
            const typeAttr = el.getAttribute('type') ? \`[\${el.getAttribute('type')}]\` : '';
            const roleAttr = el.getAttribute('role') ? \` role=\${el.getAttribute('role')}\` : '';
            const label = (
              el.getAttribute('aria-label') ||
              el.getAttribute('placeholder') ||
              el.getAttribute('title') ||
              el.innerText ||
              el.textContent ||
              ''
            ).replace(/\\s+/g, ' ').trim().slice(0, 80);
            const val = (tag === 'input' || tag === 'textarea' || tag === 'select')
              ? String(el.value || '').slice(0, 50)
              : '';
            const href = tag === 'a' && el.getAttribute('href') ? \` -> \${String(el.getAttribute('href')).slice(0, 70)}\` : '';
            interactive.push(\`[\${refId}] <\${tag}\${typeAttr}\${roleAttr}> "\${label}"\${val ? \` value="\${val}"\` : ''}\${href}\`);
            refId++;
          }
          const bodyText = String(document.body?.innerText || '')
            .replace(/\\n{3,}/g, '\\n\\n')
            .trim()
            .slice(0, maxChars);
          return {
            title: document.title || '',
            url: location.href,
            scrollY: Math.round(window.scrollY),
            scrollHeight: Math.round(document.documentElement.scrollHeight),
            viewportH: window.innerHeight,
            interactive,
            bodyText
          };
        }
      });
      const header = \`Tab #\${tab.id} | \${result.title}\\nURL: \${result.url}\\nScroll: \${result.scrollY}px / \${result.scrollHeight}px (ventana \${result.viewportH}px)\`;
      const elementsBlock = \`\\n\\n--- ELEMENTOS INTERACTIVOS (\${result.interactive.length}) ---\\n\` + (result.interactive.join('\\n') || '(ninguno)');
      const textBlock = \`\\n\\n--- TEXTO VISIBLE ---\\n\` + (result.bodyText || '(vacío)');
      return { ok: true, output: (header + elementsBlock + textBlock).slice(0, 18000) };
    }

    if (toolName === 'browser_click') {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        args: [input.ref || null, input.selector || '', input.text || ''],
        func: (ref, selector, textQuery) => {
          let el = null;
          if (ref !== null && ref !== undefined) {
            el = document.querySelector(\`[data-sheerit-ref="\${ref}"]\`);
          }
          if (!el && selector) {
            try { el = document.querySelector(selector); } catch (_) {}
          }
          if (!el && textQuery) {
            const q = String(textQuery).trim().toLowerCase();
            const cands = Array.from(document.querySelectorAll('button, a, [role="button"], [role="tab"], input[type="submit"], label, span, div'));
            el = cands.find((n) => {
              const t = (n.innerText || n.textContent || n.getAttribute('aria-label') || '').trim().toLowerCase();
              return t === q || (t.includes(q) && t.length < q.length + 30);
            }) || null;
          }
          if (!el) return { ok: false, error: 'Elemento no encontrado en el DOM. Ejecuta browser_read_dom para obtener los [ref] actualizados.' };
          el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
          if (typeof el.focus === 'function') el.focus();
          const rect = el.getBoundingClientRect();
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          const opts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
          el.dispatchEvent(new PointerEvent('pointerdown', opts));
          el.dispatchEvent(new MouseEvent('mousedown', opts));
          el.dispatchEvent(new PointerEvent('pointerup', opts));
          el.dispatchEvent(new MouseEvent('mouseup', opts));
          el.click();
          const label = (el.innerText || el.getAttribute('aria-label') || el.tagName).replace(/\\s+/g, ' ').trim().slice(0, 80);
          return { ok: true, output: \`Clic ejecutado en <\${el.tagName.toLowerCase()}> "\${label}"\` };
        }
      });
      if (result && result.ok) {
        await new Promise((r) => setTimeout(r, 350));
      }
      return result || { ok: false, error: 'No se pudo ejecutar el clic.' };
    }

    if (toolName === 'browser_type') {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        args: [input.ref || null, input.selector || '', String(input.text ?? ''), input.clear !== false, Boolean(input.pressEnter)],
        func: (ref, selector, text, clearFirst, pressEnter) => {
          let el = null;
          if (ref !== null && ref !== undefined) {
            el = document.querySelector(\`[data-sheerit-ref="\${ref}"]\`);
          }
          if (!el && selector) {
            try { el = document.querySelector(selector); } catch (_) {}
          }
          if (!el) el = document.activeElement;
          if (!el || el === document.body) {
            return { ok: false, error: 'Campo no encontrado. Usa browser_read_dom para obtener el [ref] exacto.' };
          }
          el.scrollIntoView({ behavior: 'instant', block: 'center' });
          el.focus();
          const tag = el.tagName.toLowerCase();
          if (tag === 'input' || tag === 'textarea') {
            const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            const nextVal = clearFirst ? text : (String(el.value || '') + text);
            if (setter) setter.call(el, nextVal);
            else el.value = nextVal;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          } else if (tag === 'select') {
            el.value = text;
            el.dispatchEvent(new Event('change', { bubbles: true }));
          } else if (el.isContentEditable) {
            if (clearFirst) el.textContent = '';
            document.execCommand('insertText', false, text);
            el.dispatchEvent(new Event('input', { bubbles: true }));
          } else {
            return { ok: false, error: \`El elemento <\${tag}> no es editable.\` };
          }
          if (pressEnter) {
            const keyOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
            el.dispatchEvent(new KeyboardEvent('keydown', keyOpts));
            el.dispatchEvent(new KeyboardEvent('keypress', keyOpts));
            el.dispatchEvent(new KeyboardEvent('keyup', keyOpts));
            if (el.form && typeof el.form.requestSubmit === 'function') {
              try { el.form.requestSubmit(); } catch (_) {}
            }
          }
          return { ok: true, output: \`Texto ingresado (\${text.length} chars) en <\${tag}>\${pressEnter ? ' + Enter' : ''}.\` };
        }
      });
      return result || { ok: false, error: 'No se pudo escribir en el campo.' };
    }

    if (toolName === 'browser_scroll') {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        args: [String(input.direction || 'down'), Number(input.pixels) || 700],
        func: (dir, px) => {
          if (dir === 'top') window.scrollTo(0, 0);
          else if (dir === 'bottom') window.scrollTo(0, document.documentElement.scrollHeight);
          else if (dir === 'up') window.scrollBy(0, -Math.abs(px));
          else window.scrollBy(0, Math.abs(px));
          return { ok: true, output: \`Scroll \${dir} ejecutado. Posición actual: \${Math.round(window.scrollY)}px / \${Math.round(document.documentElement.scrollHeight)}px\` };
        }
      });
      return result || { ok: true, output: 'Scroll ejecutado.' };
    }

    return { ok: false, error: \`Herramienta desconocida: \${toolName}\` };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function runPollLoop() {
  if (pollRunning) return;
  pollRunning = true;
  try {
    while (true) {
      const cfg = await getConfig();
      if (!cfg.enabled || !cfg.apiKey) {
        setActionBadge('off');
        await setStatus({ connected: false, working: false, workingLabel: '', lastError: cfg.apiKey ? 'Pausado por el usuario' : 'Falta llave API' });
        break;
      }

      const tabs = await chrome.tabs.query({}).catch(() => []);
      const target = await resolveTargetTab(null).catch(() => null);
      const qs = new URLSearchParams({
        version: VERSION,
        tabsCount: String(tabs.length),
        activeTitle: String(target?.title || '').slice(0, 120),
        activeUrl: String(target?.url || '').slice(0, 220)
      });

      currentAbort = new AbortController();
      const timeout = setTimeout(() => currentAbort && currentAbort.abort(), 28000);
      try {
        const res = await fetch(\`\${cfg.baseUrl}/browser/poll?\${qs.toString()}\`, {
          headers: { 'x-api-key': cfg.apiKey },
          signal: currentAbort.signal
        });
        clearTimeout(timeout);

        if (res.status === 401 || res.status === 403) {
          await setStatus({ connected: false, lastError: 'Llave inválida o sesión suspendida.' });
          await new Promise((r) => setTimeout(r, 10000));
          continue;
        }
        if (!res.ok) {
          await setStatus({ connected: false, lastError: \`HTTP \${res.status}\` });
          await new Promise((r) => setTimeout(r, 3500));
          continue;
        }

        setActionBadge('idle');
        await setStatus({ connected: true, working: false, workingLabel: '', lastError: '', tabsCount: tabs.length, activeTitle: target?.title || '' });
        const data = await res.json();
        const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
        for (const job of jobs) {
          const label = TOOL_LABELS[job.toolName] || job.toolName || 'Ejecutando';
          setActionBadge('working');
          await setStatus({ connected: true, working: true, workingLabel: label });
          const bannerTab = await resolveTargetTab(job.input?.tabId).catch(() => null);
          if (bannerTab?.id && /^https?:\\/\\//i.test(String(bannerTab.url || ''))) {
            setTabWorkingBanner(bannerTab.id, label);
          }
          const result = await executeBrowserJob(job);
          if (bannerTab?.id) {
            setTimeout(() => setTabWorkingBanner(bannerTab.id, ''), 900);
          }
          setActionBadge('idle');
          await setStatus({ connected: true, working: false, workingLabel: '' });
          await fetch(\`\${cfg.baseUrl}/browser/result\`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': cfg.apiKey },
            body: JSON.stringify({
              jobId: job.jobId,
              ok: Boolean(result.ok),
              output: result.output || '',
              error: result.error || '',
              ...(result.imageBase64 ? { imageBase64: result.imageBase64, imageMime: result.imageMime || 'image/jpeg' } : {})
            })
          }).catch(() => {});
        }
      } catch (err) {
        clearTimeout(timeout);
        if (err?.name !== 'AbortError') {
          await setStatus({ connected: false, lastError: 'Reconectando...' });
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    }
  } finally {
    pollRunning = false;
  }
}

function ensureKeepAlive() {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.4 });
  runPollLoop();
}

chrome.runtime.onInstalled.addListener(() => ensureKeepAlive());
chrome.runtime.onStartup.addListener(() => ensureKeepAlive());
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) runPollLoop();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'RECONNECT') {
    if (currentAbort) try { currentAbort.abort(); } catch (_) {}
    setTimeout(() => runPollLoop(), 150);
    sendResponse({ ok: true });
  }
});

ensureKeepAlive();
`;
}

function buildExtensionPopupHtml() {
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <title>Sheerit Claude Browser</title>
  <style>
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { width: 300px; margin: 0; padding: 14px; background: #0f172a; color: #f8fafc; }
    .hdr { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
    .title { font-weight: 800; font-size: 14px; display: flex; align-items: center; gap: 6px; }
    .badge { font-size: 11px; font-weight: 700; padding: 3px 8px; border-radius: 99px; }
    .on { background: rgba(16,185,129,0.2); color: #34d399; border: 1px solid rgba(16,185,129,0.4); }
    .off { background: rgba(244,63,94,0.18); color: #fb7185; border: 1px solid rgba(244,63,94,0.35); }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 10px; font-size: 12px; margin-bottom: 10px; }
    .muted { color: #94a3b8; font-size: 11px; }
    label { display: block; font-size: 11px; color: #94a3b8; margin-bottom: 4px; font-weight: 600; }
    input { width: 100%; background: #0f172a; color: #f8fafc; border: 1px solid #334155; border-radius: 8px; padding: 7px 9px; font-size: 11px; font-family: monospace; }
    .row { display: flex; gap: 8px; margin-top: 10px; }
    button { flex: 1; border: none; border-radius: 8px; padding: 8px; font-size: 12px; font-weight: 700; cursor: pointer; }
    .btn-primary { background: #6366f1; color: white; }
    .btn-secondary { background: #334155; color: #e2e8f0; }
    a { color: #818cf8; text-decoration: none; font-size: 11px; }
  </style>
</head>
<body>
  <div class="hdr">
    <div class="title">✨ Sheerit Claude</div>
    <span id="statusBadge" class="badge off">Conectando...</span>
  </div>
  <div class="card">
    <div id="statusText" style="font-weight:600;">Verificando puente DOM...</div>
    <div id="tabInfo" class="muted" style="margin-top:4px;"></div>
  </div>
  <div class="card">
    <label>Tu llave personal (pre-configurada)</label>
    <input id="apiKeyInput" type="password" placeholder="sk-sheerit-..." />
    <div class="row">
      <button id="toggleBtn" class="btn-secondary">Pausar</button>
      <button id="saveBtn" class="btn-primary">Reconectar</button>
    </div>
  </div>
  <div style="display:flex; justify-content:space-between; align-items:center;">
    <a href="https://sheerit.co/claude" target="_blank">Abrir sheerit.co/claude ↗</a>
    <span class="muted">v${BROWSER_BRIDGE_VERSION}</span>
  </div>
  <script src="popup.js"></script>
</body>
</html>`;
}

function buildExtensionPopupJs() {
  return `async function refreshUI() {
  const data = await chrome.storage.local.get(['apiKey', 'enabled', 'connected', 'working', 'workingLabel', 'lastError', 'tabsCount', 'activeTitle']);
  const badge = document.getElementById('statusBadge');
  const statusText = document.getElementById('statusText');
  const tabInfo = document.getElementById('tabInfo');
  const keyInput = document.getElementById('apiKeyInput');
  const toggleBtn = document.getElementById('toggleBtn');

  if (data.apiKey && !keyInput.value) keyInput.value = data.apiKey;
  const enabled = data.enabled !== false;
  toggleBtn.textContent = enabled ? 'Pausar' : 'Activar';

  if (enabled && data.connected && data.working) {
    badge.className = 'badge on';
    badge.style.background = 'rgba(245,158,11,0.22)';
    badge.style.color = '#fbbf24';
    badge.style.borderColor = 'rgba(245,158,11,0.5)';
    badge.textContent = '⚡ Trabajando';
    statusText.textContent = 'Claude activo: ' + (data.workingLabel || 'operando pestaña...');
    tabInfo.textContent = (data.tabsCount || 0) + ' pestañas · ' + (data.activeTitle || 'En progreso');
  } else if (enabled && data.connected) {
    badge.className = 'badge on';
    badge.style.background = '';
    badge.style.color = '';
    badge.style.borderColor = '';
    badge.textContent = '● Quieto (Listo)';
    statusText.textContent = 'Conectado en espera · Control DOM listo';
    tabInfo.textContent = (data.tabsCount || 0) + ' pestañas · ' + (data.activeTitle || 'Listo');
  } else {
    badge.className = 'badge off';
    badge.style.background = '';
    badge.style.color = '';
    badge.style.borderColor = '';
    badge.textContent = enabled ? 'Reconectando' : 'Pausado';
    statusText.textContent = data.lastError || (enabled ? 'Conectando con sheerit.co...' : 'Puente en pausa');
    tabInfo.textContent = 'Abre sheerit.co/claude para usar el navegador';
  }
}

document.getElementById('saveBtn').addEventListener('click', async () => {
  const val = document.getElementById('apiKeyInput').value.trim();
  if (val) {
    await chrome.storage.local.set({ apiKey: val, enabled: true });
    chrome.runtime.sendMessage({ type: 'RECONNECT' });
    setTimeout(refreshUI, 400);
  }
});

document.getElementById('toggleBtn').addEventListener('click', async () => {
  const data = await chrome.storage.local.get(['enabled']);
  const next = data.enabled === false;
  await chrome.storage.local.set({ enabled: next });
  chrome.runtime.sendMessage({ type: 'RECONNECT' });
  setTimeout(refreshUI, 300);
});

refreshUI();
setInterval(refreshUI, 2000);
`;
}

function buildExtensionZipForUser({ apiKey, baseUrl }) {
  const manifest = {
    manifest_version: 3,
    name: 'Sheerit Claude Browser',
    version: BROWSER_BRIDGE_VERSION,
    description: 'Control directo del DOM de tu navegador Chrome desde sheerit.co/claude (sin capturas lentas).',
    permissions: ['tabs', 'scripting', 'activeTab', 'alarms', 'storage'],
    host_permissions: ['<all_urls>'],
    background: {
      service_worker: 'background.js'
    },
    action: {
      default_popup: 'popup.html',
      default_icon: 'icon128.png'
    },
    icons: {
      '128': 'icon128.png'
    }
  };

  const configJson = {
    apiKey,
    baseUrl: String(baseUrl || 'https://sheerit.co/api/claude-code').replace(/\/$/, '')
  };

  const readmeTxt = [
    '=== Sheerit Claude Browser (Control DOM en Chrome/Edge/Brave) ===',
    '',
    '1. Descomprime esta carpeta en cualquier lugar de tu PC (ej. Documentos/sheerit-claude-browser).',
    '2. Abre Chrome o Edge y escribe en la barra de direcciones: chrome://extensions',
    '3. Activa arriba a la derecha "Modo de desarrollador" (Developer mode).',
    '4. Haz clic en "Cargar descomprimida" (Load unpacked) y selecciona esta carpeta.',
    '5. ¡Listo! Ya viene pre-configurada con tu llave personal; en 2 segundos verás "Chrome" en verde en https://sheerit.co/claude.'
  ].join('\n');

  const prefix = 'sheerit-claude-browser/';
  return buildZipBuffer([
    { name: `${prefix}manifest.json`, data: JSON.stringify(manifest, null, 2) },
    { name: `${prefix}config.json`, data: JSON.stringify(configJson, null, 2) },
    { name: `${prefix}background.js`, data: buildExtensionBackgroundJs() },
    { name: `${prefix}popup.html`, data: buildExtensionPopupHtml() },
    { name: `${prefix}popup.js`, data: buildExtensionPopupJs() },
    { name: `${prefix}icon128.png`, data: getExtensionIconPng() },
    { name: `${prefix}LEEME.txt`, data: readmeTxt }
  ]);
}

function registerClaudeBrowserBridgeRoutes(app, deps) {
  const {
    pool,
    ensureClaudeWorkspaceTables,
    requireClaudeUser,
    verifySessionToken,
    hashCliKey,
    ensureUserCliApiKey
  } = deps;

  async function authenticateExtensionKey(req, res) {
    await ensureClaudeWorkspaceTables();
    const rawKey = String(req.headers['x-api-key'] || '').trim();
    if (!rawKey || !rawKey.startsWith('sk-sheerit-')) {
      res.status(401).json({ success: false, message: 'Llave de extensión inválida.' });
      return null;
    }
    const keyHash = hashCliKey(rawKey);
    const [rows] = await pool.query(
      'SELECT * FROM claude_workspace_users WHERE cli_api_key_hash = ? LIMIT 1',
      [keyHash]
    );
    if (!rows || rows.length === 0) {
      res.status(401).json({ success: false, message: 'Llave no reconocida.' });
      return null;
    }
    const user = rows[0];
    if (user.status === 'suspended' || user.status === 'expired') {
      res.status(403).json({ success: false, message: 'Cuenta inactiva o vencida.' });
      return null;
    }
    if (user.expires_at && new Date(user.expires_at).getTime() < Date.now()) {
      res.status(403).json({ success: false, message: 'Plan vencido.' });
      return null;
    }
    return user;
  }

  // 1. Long-poll de la extensión Chrome
  app.get('/api/claude-code/browser/poll', async (req, res) => {
    try {
      const user = await authenticateExtensionKey(req, res);
      if (!user) return;
      const state = getOrCreateBrowserState(user.id);
      state.lastSeenAt = Date.now();
      if (req.query.version) state.version = String(req.query.version).slice(0, 32);
      if (req.query.tabsCount !== undefined) state.tabsCount = Number(req.query.tabsCount || 0);
      if (req.query.activeTitle !== undefined) state.activeTitle = String(req.query.activeTitle || '').slice(0, 140);
      if (req.query.activeUrl !== undefined) state.activeUrl = String(req.query.activeUrl || '').slice(0, 240);

      if (state.queue.length > 0) {
        const jobs = state.queue.splice(0, 3);
        return res.json({ jobs });
      }

      if (state.pendingWaiter) {
        clearTimeout(state.pendingWaiter.timer);
        try {
          if (!state.pendingWaiter.res.headersSent) state.pendingWaiter.res.json({ jobs: [] });
        } catch {}
        state.pendingWaiter = null;
      }

      const timer = setTimeout(() => {
        if (state.pendingWaiter && state.pendingWaiter.res === res) {
          state.pendingWaiter = null;
          state.lastSeenAt = Date.now();
          if (!res.headersSent) res.json({ jobs: [] });
        }
      }, POLL_TIMEOUT_MS);

      state.pendingWaiter = { res, timer };
      req.on('close', () => {
        if (state.pendingWaiter && state.pendingWaiter.res === res) {
          clearTimeout(timer);
          state.pendingWaiter = null;
        }
      });
    } catch (err) {
      if (!res.headersSent) res.status(500).json({ success: false, message: err.message });
    }
  });

  // 2. Entrega de resultados desde la extensión Chrome
  app.post('/api/claude-code/browser/result', express.json({ limit: '15mb' }), async (req, res) => {
    try {
      const user = await authenticateExtensionKey(req, res);
      if (!user) return;
      const state = getOrCreateBrowserState(user.id);
      state.lastSeenAt = Date.now();
      const { jobId, ok, output, error, imageBase64, imageMime } = req.body || {};
      const entry = state.inflight.get(String(jobId || ''));
      if (entry) {
        clearTimeout(entry.timer);
        state.inflight.delete(String(jobId));
        entry.resolve({
          ok: Boolean(ok),
          output: output ? String(output) : '',
          error: error ? String(error) : '',
          ...(imageBase64 ? { imageBase64: String(imageBase64), imageMime: String(imageMime || 'image/jpeg') } : {})
        });
      }
      res.json({ success: true, matched: Boolean(entry) });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 3. Estado de conexión de la extensión para el frontend sheerit.co/claude
  app.get('/api/claude-workspace/browser-link', requireClaudeUser, async (req, res) => {
    try {
      const user = req.claudeUser;
      const keyInfo = await ensureUserCliApiKey(user);
      const info = getBrowserBridgeInfo(user.id);
      res.json({
        success: true,
        browser: info,
        version: BROWSER_BRIDGE_VERSION,
        apiKeyPrefix: keyInfo.prefix,
        apiKey: keyInfo.apiKey
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 4. Desconectar extensión Chrome
  app.post('/api/claude-workspace/browser-link/disconnect', requireClaudeUser, async (req, res) => {
    try {
      disconnectBrowserBridge(req.claudeUser.id);
      res.json({ success: true, browser: getBrowserBridgeInfo(req.claudeUser.id) });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 5. Descargar extensión Chrome pre-configurada (.zip) con 1 clic
  app.get('/api/claude-workspace/browser-extension.zip', async (req, res) => {
    try {
      await ensureClaudeWorkspaceTables();
      const authHdr = String(req.headers.authorization || '');
      const rawToken = authHdr.startsWith('Bearer ')
        ? authHdr.slice(7).trim()
        : String(req.query.token || '').trim();
      const payload = verifySessionToken(rawToken);
      if (!payload || payload.scope !== 'claude_workspace' || !payload.uid) {
        return res.status(401).json({ success: false, message: 'Sesión requerida para descargar tu extensión.' });
      }
      const [rows] = await pool.query('SELECT * FROM claude_workspace_users WHERE id = ? LIMIT 1', [Number(payload.uid)]);
      if (!rows || rows.length === 0) {
        return res.status(401).json({ success: false, message: 'Usuario no encontrado.' });
      }
      const user = rows[0];
      const { apiKey } = await ensureUserCliApiKey(user);
      const host = req.headers['x-forwarded-host'] || req.headers.host || 'sheerit.co';
      const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
      const baseUrl = `${proto}://${host}/api/claude-code`;

      const zipBuf = buildExtensionZipForUser({ apiKey, baseUrl });
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="sheerit-claude-browser.zip"');
      res.setHeader('Cache-Control', 'no-store');
      res.send(zipBuf);
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });
}

module.exports = {
  registerClaudeBrowserBridgeRoutes,
  BROWSER_EXTENSION_ANTHROPIC_TOOLS,
  isBrowserBridgeOnline,
  getBrowserBridgeInfo,
  disconnectBrowserBridge,
  dispatchBrowserToolCall,
  buildExtensionZipForUser
};
