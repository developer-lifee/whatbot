/**
 * Núcleo compartido de identidad WhatsApp (@lid <-> teléfono), control anti-eco
 * y pausas por intervención humana. Reutilizable tanto por index.js como por saasBotManager.js.
 */

function isLidJid(jid) {
  const str = String(jid || '');
  if (str.endsWith('@lid')) return true;
  const digits = str.replace(/@.*/, '').replace(/\D/g, '');
  return digits.length > 13;
}

function detectExplicitHumanHandoffRequest(text) {
  const str = String(text || '').trim();
  if (!str) return false;
  return (
    /(prefiero|quiero|necesito|p[aá]same|comun[ií]came|hablar)\s+.*(persona|humano|asesor|agente|alguien real)/i.test(str) ||
    /atenci[oó]n humana|con un asesor|con una persona/i.test(str)
  );
}

/**
 * Resuelve un JID @lid hacia su número telefónico real (10 a 13 dígitos) usando la sesión WA activa.
 */
async function resolveWhatsAppLid(client, rawJid, msg = null) {
  const original = String(rawJid || '').trim();
  if (!original || !isLidJid(original)) return '';

  const lidDigits = original.replace(/@.*/, '').replace(/\D/g, '');
  let resolvedPhone = '';

  if (client && typeof client.getContactLidAndPhone === 'function') {
    try {
      const res = await Promise.race([
        client.getContactLidAndPhone([original]),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000))
      ]);
      const item = Array.isArray(res) ? res[0] : res;
      const pnCand = String(item?.pn || '').replace(/@.*/, '').replace(/\D/g, '');
      if (pnCand && pnCand.length >= 10 && pnCand.length <= 13 && pnCand !== lidDigits) {
        resolvedPhone = pnCand;
      }
    } catch (_) {}
  }

  if (!resolvedPhone && msg && typeof msg.getContact === 'function') {
    try {
      const contact = await Promise.race([
        msg.getContact(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000))
      ]);
      const numCand = String(contact?.number || '').replace(/\D/g, '');
      if (numCand && numCand.length >= 10 && numCand.length <= 13 && numCand !== lidDigits) {
        resolvedPhone = numCand;
      }
    } catch (_) {}
  }

  if (!resolvedPhone && client && typeof client.getContactById === 'function') {
    try {
      const contact = await Promise.race([
        client.getContactById(original),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000))
      ]);
      const numCand = String(contact?.number || '').replace(/\D/g, '');
      if (numCand && numCand.length >= 10 && numCand.length <= 13 && numCand !== lidDigits) {
        resolvedPhone = numCand;
      }
    } catch (_) {}
  }

  return resolvedPhone;
}

/**
 * Crea un contenedor de estado aislado para gestionar cachés @lid, anti-eco y pausas por scope (tenantId o 'main').
 */
function createScopedSessionCore() {
  const humanPausedChats = new Map();
  const botSentMessageIds = new Set();
  const processedHumanMsgIds = new Set();
  const recentProgrammaticOutbound = new Map();
  const lidToCanonicalCache = new Map();
  const canonicalToReplyJidCache = new Map();

  const scopePrefix = (scopeId) => (scopeId === undefined || scopeId === null ? '0' : String(scopeId));

  function markBotSentMessage(sentMsg) {
    const id = sentMsg?.id?._serialized;
    if (!id) return;
    botSentMessageIds.add(id);
    setTimeout(() => botSentMessageIds.delete(id), 60000);
  }

  function isBotSentMessage(msgId) {
    return Boolean(msgId && botSentMessageIds.has(msgId));
  }

  function markProgrammaticOutbound(scopeId, chatId, ttlMs = 15000) {
    if (!scopeId || !chatId) return;
    const key = `${scopePrefix(scopeId)}:${chatId}`;
    recentProgrammaticOutbound.set(key, Date.now() + ttlMs);
  }

  function isProgrammaticOutboundActive(scopeId, chatId) {
    const key = `${scopePrefix(scopeId)}:${chatId}`;
    const expiresAt = recentProgrammaticOutbound.get(key);
    if (!expiresAt) return false;
    if (Date.now() > expiresAt) {
      recentProgrammaticOutbound.delete(key);
      return false;
    }
    return true;
  }

  function markHumanMsgProcessed(msgId) {
    if (!msgId) return false;
    if (processedHumanMsgIds.has(msgId)) return true;
    processedHumanMsgIds.add(msgId);
    setTimeout(() => processedHumanMsgIds.delete(msgId), 120000);
    return false;
  }

  function getChatPauseState(scopeId, chatId) {
    const key = `${scopePrefix(scopeId)}:${chatId}`;
    const entry = humanPausedChats.get(key);
    if (!entry) return { isPaused: false, pausedUntil: null, reason: null };
    if (entry.pausedUntil && Date.now() >= entry.pausedUntil) {
      humanPausedChats.delete(key);
      return { isPaused: false, pausedUntil: null, reason: null };
    }
    return { isPaused: true, pausedUntil: entry.pausedUntil, reason: entry.reason };
  }

  function setChatPauseState(scopeId, chatId, pauseMinutes = 30, reason = 'manual', { indefinite = false } = {}) {
    const key = `${scopePrefix(scopeId)}:${chatId}`;
    if (indefinite) {
      humanPausedChats.set(key, { pausedUntil: null, reason, updatedAt: Date.now() });
      return { isPaused: true, pausedUntil: null, reason };
    }
    const mins = Number(pauseMinutes) || 0;
    if (mins <= 0) {
      humanPausedChats.delete(key);
      return { isPaused: false, pausedUntil: null, reason: null };
    }
    const pausedUntil = Date.now() + mins * 60 * 1000;
    humanPausedChats.set(key, { pausedUntil, reason, updatedAt: Date.now() });
    return { isPaused: true, pausedUntil, reason };
  }

  function clearChatPauseState(scopeId, chatId) {
    const key = `${scopePrefix(scopeId)}:${chatId}`;
    humanPausedChats.delete(key);
  }

  async function resolveCanonicalChatJid(scopeId, client, rawJid, msg = null, { onResolved = null } = {}) {
    const original = String(rawJid || '').trim();
    if (!original || !isLidJid(original)) return original;

    const sp = scopePrefix(scopeId);
    const cacheKey = `${sp}:${original}`;
    const cached = lidToCanonicalCache.get(cacheKey);
    if (cached) return cached;

    const resolvedPhone = await resolveWhatsAppLid(client, original, msg);
    if (resolvedPhone) {
      const canonical = `${resolvedPhone}@c.us`;
      lidToCanonicalCache.set(cacheKey, canonical);
      canonicalToReplyJidCache.set(`${sp}:${canonical}`, original);
      if (typeof onResolved === 'function') {
        try { await onResolved({ canonical, original, resolvedPhone }); } catch (_) {}
      }
      return canonical;
    }

    return original;
  }

  function getReplyJid(scopeId, chatId) {
    const sp = scopePrefix(scopeId);
    return canonicalToReplyJidCache.get(`${sp}:${chatId}`) || chatId;
  }

  return {
    humanPausedChats,
    botSentMessageIds,
    canonicalToReplyJidCache,
    markBotSentMessage,
    isBotSentMessage,
    markProgrammaticOutbound,
    isProgrammaticOutboundActive,
    markHumanMsgProcessed,
    getChatPauseState,
    setChatPauseState,
    clearChatPauseState,
    resolveCanonicalChatJid,
    getReplyJid
  };
}

module.exports = {
  isLidJid,
  detectExplicitHumanHandoffRequest,
  resolveWhatsAppLid,
  createScopedSessionCore
};
