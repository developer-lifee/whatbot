const fs = require('fs');
const path = require('path');

/**
 * Ejecuta una promesa con límite de tiempo garantizando limpieza del temporizador.
 */
function withTimeout(promise, ms, label = 'Operación excedió el tiempo límite') {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

/**
 * Elimina archivos de bloqueo obsoletos de Chromium en un directorio de sesión y su subcarpeta Default.
 */
function cleanSessionLocks(sessionDir, logPrefix = '[WA Session]') {
  if (!sessionDir) return 0;
  const dirs = [sessionDir, path.join(sessionDir, 'Default')];
  const lockNames = ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'parent_singleton_lock'];
  let removed = 0;

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const lockFile of lockNames) {
      const lockPath = path.join(dir, lockFile);
      try {
        if (fs.lstatSync(lockPath)) {
          fs.unlinkSync(lockPath);
          removed++;
          console.log(`🧹 ${logPrefix} ${lockFile} obsoleto eliminado en ${dir}`);
        }
      } catch (_) {}
    }
  }
  return removed;
}

/**
 * Descarga multimedia de un mensaje de WhatsApp usando descifrado directo CDN primero
 * y reintentos acotados con msg.downloadMedia() como respaldo.
 */
async function downloadMediaWithRetry(msg, { retries = 3, delayMs = 1500, timeoutMs = 25000, requireHasMedia = true } = {}) {
  if (!msg || (requireHasMedia && !msg.hasMedia)) return null;

  try {
    const { downloadMediaDirect } = require('../mediaDecryptService');
    const directMedia = await withTimeout(downloadMediaDirect(msg), Math.min(timeoutMs, 15000), 'Timeout descarga directa CDN');
    if (directMedia && directMedia.data) {
      return directMedia;
    }
  } catch (directErr) {
    console.warn('[Media Download] Descifrado directo omitido/falló:', directErr.message);
  }

  if (typeof msg.downloadMedia !== 'function') return null;

  for (let i = 0; i < retries; i++) {
    try {
      const media = await withTimeout(msg.downloadMedia(), timeoutMs, `Timeout (${Math.round(timeoutMs / 1000)}s)`);
      if (media && media.data) {
        return media;
      }
    } catch (err) {
      console.warn(`[Media Download] Intento ${i + 1}/${retries} fallido: ${err.message}`);
    }
    if (i < retries - 1) {
      await new Promise(res => setTimeout(res, delayMs));
    }
  }
  return null;
}

/**
 * Inicializa Store, WWebJS, polyfill de MsgKey._serialized, ClientInfo, listeners
 * y emisión controlada de 'ready' para cualquier cliente whatsapp-web.js (principal o SaaS).
 */
async function bootstrapWWebJsClientReady(client, { logPrefix = '[WhatsApp Fix]', onReady = null } = {}) {
  if (!client || !client.pupPage) return false;

  await client.pupPage.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('button, div[role="button"]'));
    const continueBtn = buttons.find(b => b.innerText && (
      b.innerText.toLowerCase().includes('continuar') ||
      b.innerText.toLowerCase().includes('aceptar') ||
      b.innerText.toLowerCase().includes('entendido')
    ));
    if (continueBtn) continueBtn.click();
  }).catch(() => {});

  const hasStore = await client.pupPage.evaluate(() => typeof window.Store !== 'undefined').catch(() => false);
  if (!hasStore) return false;

  const hasWWebJS = await client.pupPage.evaluate(() => typeof window.WWebJS !== 'undefined').catch(() => false);
  if (!hasWWebJS) {
    console.log(`🔧 ${logPrefix} Inyectando LoadUtils en WhatsApp Web...`);
    const { LoadUtils } = require('whatsapp-web.js/src/util/Injected/Utils');
    await client.pupPage.evaluate(LoadUtils);
    console.log(`🔧 ${logPrefix} LoadUtils inyectado exitosamente.`);
  }

  await client.pupPage.evaluate(() => {
    try {
      const WAWebMsgKey = window.require ? window.require('WAWebMsgKey') : null;
      if (WAWebMsgKey && WAWebMsgKey.prototype && !WAWebMsgKey.prototype._serialized) {
        Object.defineProperty(WAWebMsgKey.prototype, '_serialized', {
          get() { return this.toString(); },
          configurable: true
        });
      }
    } catch (_) {}
  }).catch(() => {});

  if (!client.info || !client.info.wid) {
    const ClientInfo = require('whatsapp-web.js/src/structures/ClientInfo');
    const InterfaceController = require('whatsapp-web.js/src/util/InterfaceController');
    const infoData = await client.pupPage.evaluate(() => {
      const user = window.Store.User ? (
        (typeof window.Store.User.getMaybeMePnUser === 'function' && window.Store.User.getMaybeMePnUser()) ||
        (typeof window.Store.User.getMaybeMeLidUser === 'function' && window.Store.User.getMaybeMeLidUser()) ||
        null
      ) : null;
      const conn = window.Store.Conn ? window.Store.Conn.serialize() : {};
      return { ...conn, wid: user };
    }).catch(() => null);
    if (infoData && infoData.wid) {
      client.info = new ClientInfo(client, infoData);
      client.interface = new InterfaceController(client);
      console.log(`🔧 ${logPrefix} ClientInfo inicializado para:`, client.info.wid._serialized);
    }
  }

  const listenerStatus = await client.pupPage.evaluate(() => ({
    attachedFlag: Boolean(window.__whatbotListenersAttached),
    hasBinding: typeof window.onAddMessageEvent === 'function',
    hasMsgAddHook: Boolean(window.__whatbotMsgAddAttached)
  })).catch(() => ({ attachedFlag: false, hasBinding: false, hasMsgAddHook: false }));

  if (!client._eventsAttached || !listenerStatus.attachedFlag || !listenerStatus.hasMsgAddHook) {
    let attachedInPage = false;
    if (listenerStatus.hasBinding) {
      attachedInPage = await client.pupPage.evaluate(() => {
        try {
          if (window.Store && window.Store.Msg && typeof window.onAddMessageEvent === 'function') {
            if (!window.__whatbotMsgAddAttached) {
              window.Store.Msg.on('add', (msg) => {
                if (msg && msg.isNewMsg && window.WWebJS) {
                  window.onAddMessageEvent(window.WWebJS.getMessageModel(msg));
                }
              });
              window.__whatbotMsgAddAttached = true;
            }
            return true;
          }
        } catch (_) {}
        return false;
      }).catch(() => false);
    } else {
      try {
        await withTimeout(client.attachEventListeners(), 15000, 'attachEventListeners timeout (15s)');
        attachedInPage = true;
        console.log(`🔧 ${logPrefix} Listeners de eventos adjuntados correctamente.`);
      } catch (attErr) {
        const isAlreadyBound = /already exists/i.test(String(attErr?.message || ''));
        if (!isAlreadyBound) {
          console.warn(`⚠️ ${logPrefix} attachEventListeners falló o dio timeout:`, attErr.message);
        }
        attachedInPage = await client.pupPage.evaluate(() => {
          try {
            if (window.Store && window.Store.Msg && typeof window.onAddMessageEvent === 'function') {
              if (!window.__whatbotMsgAddAttached) {
                window.Store.Msg.on('add', (msg) => {
                  if (msg && msg.isNewMsg && window.WWebJS) {
                    window.onAddMessageEvent(window.WWebJS.getMessageModel(msg));
                  }
                });
                window.__whatbotMsgAddAttached = true;
              }
              return true;
            }
          } catch (_) {}
          return false;
        }).catch(() => false);
        if (attachedInPage) {
          console.log(`🔧 ${logPrefix} Listener directo Store.Msg.on("add") re-inyectado correctamente.`);
        }
      }
    }
    if (attachedInPage) {
      await client.pupPage.evaluate(() => { window.__whatbotListenersAttached = true; }).catch(() => {});
      client._eventsAttached = true;
    }
  } else if (listenerStatus.hasBinding && listenerStatus.hasMsgAddHook && !client._eventsAttached) {
    await client.pupPage.evaluate(() => { window.__whatbotListenersAttached = true; }).catch(() => {});
    client._eventsAttached = true;
  }

  if (!client._readyEmitted) {
    client._readyEmitted = true;
    if (typeof onReady === 'function') {
      await onReady(client);
    } else {
      client.emit('ready');
    }
  }
  return true;
}

module.exports = {
  withTimeout,
  cleanSessionLocks,
  downloadMediaWithRetry,
  bootstrapWWebJsClientReady
};
