'use strict';

/**
 * Fuente única de verdad para estados de usuario (`user_states.json`).
 *
 * Extiende `Map` nativo para mantener compatibilidad total con `instanceof Map`,
 * `Object.fromEntries(userStates)`, `.entries()`, `.size`, etc., mientras:
 *  1. Unifica claves equivalentes (`3132101187`, `573132101187`, `573132101187@c.us`,
 *     `573132101187@s.whatsapp.net` y su alias `@lid` vinculado).
 *  2. Limpia flags transitorios de pago/carrito (`isRenewal`, `items`, `total`, etc.)
 *     al pasar a `resolved` / `main_menu` o cuando superan su TTL (4h), y expira
 *     `lastUnmatchedReceipt` a los 60 minutos sin cerrar tickets `waiting_human`.
 *  3. Encapsula persistencia atómica con debounce, purga de arranque y consolidación LID.
 */

const fs = require('fs');
const path = require('path');

const MAX_PAYMENT_STATE_TTL_MS = 4 * 60 * 60 * 1000; // 4 horas
const MAX_PENDING_AGE_MS = 48 * 60 * 60 * 1000; // 48 horas
const MAX_RECEIPT_TTL_MS = 60 * 60 * 1000; // 60 minutos

const TRANSIENT_PAYMENT_FIELDS = [
  'isRenewal',
  'items',
  'selected',
  'currentIndex',
  'total',
  'checkAmount',
  'durationMonths',
  'subscriptionType',
  'fromOcrReconstruction',
  'hasMixedCart',
  'isAutoFilled',
  'explicitPlatformFromText',
  'isMixedPaymentIntent',
  'forceMultiRenewalSelection',
  'creditToConsume',
  'leftoverAmount'
];

const TRANSIENT_PAYMENT_STATES = new Set([
  'awaiting_payment_confirmation',
  'awaiting_payment_method',
  'selecting_plans',
  'awaiting_purchase_platforms',
  'selecting_duration'
]);

const NON_USER_JID_SUFFIXES = ['@g.us', '@broadcast', '@newsletter'];

function stripTransientPaymentFields(obj) {
  if (!obj || typeof obj !== 'object') return false;
  let mutated = false;
  for (const field of TRANSIENT_PAYMENT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(obj, field)) {
      delete obj[field];
      mutated = true;
    }
  }
  return mutated;
}

/**
 * Normaliza una clave o teléfono a su representación canónica.
 * No toca grupos (@g.us), broadcast, newsletter ni claves con texto alfabético antes de `@`.
 * Solo genera `colombian10` para números móviles colombianos (3XXXXXXXXX / 573XXXXXXXXX)
 * para evitar colisiones con números internacionales.
 */
function normalizePhoneToCanonicalJid(rawKey) {
  if (typeof rawKey !== 'string') {
    return { kind: 'other', raw: rawKey, digits: '', canonical: rawKey, colombian10: null };
  }
  const trimmed = rawKey.trim();
  if (!trimmed) {
    return { kind: 'other', raw: trimmed, digits: '', canonical: trimmed, colombian10: null };
  }

  const lower = trimmed.toLowerCase();
  if (NON_USER_JID_SUFFIXES.some(suffix => lower.includes(suffix))) {
    return { kind: 'other', raw: trimmed, digits: '', canonical: trimmed, colombian10: null };
  }

  const atIdx = trimmed.indexOf('@');
  if (atIdx !== -1) {
    const prefix = trimmed.slice(0, atIdx);
    const domain = lower.slice(atIdx + 1);
    if (domain !== 'c.us' && domain !== 's.whatsapp.net' && domain !== 'lid') {
      return { kind: 'other', raw: trimmed, digits: '', canonical: trimmed, colombian10: null };
    }
    if (/[a-zA-Z]/.test(prefix)) {
      return { kind: 'other', raw: trimmed, digits: '', canonical: trimmed, colombian10: null };
    }
  } else if (/[a-zA-Z]/.test(trimmed)) {
    return { kind: 'other', raw: trimmed, digits: '', canonical: trimmed, colombian10: null };
  }

  const digits = trimmed
    .replace(/@(c\.us|s\.whatsapp\.net|lid)$/i, '')
    .replace(/\D/g, '');

  if (!digits) {
    return { kind: 'other', raw: trimmed, digits: '', canonical: trimmed, colombian10: null };
  }

  if (lower.includes('@lid') || digits.length > 13) {
    return { kind: 'lid', raw: trimmed, digits, canonical: null, colombian10: null };
  }

  if (digits.length === 10 && digits.startsWith('3')) {
    return {
      kind: 'phone',
      raw: trimmed,
      digits,
      cleanPhone: `57${digits}`,
      canonical: `57${digits}@c.us`,
      colombian10: digits
    };
  }

  if (digits.length === 12 && digits.startsWith('57') && digits[2] === '3') {
    return {
      kind: 'phone',
      raw: trimmed,
      digits,
      cleanPhone: digits,
      canonical: `${digits}@c.us`,
      colombian10: digits.slice(2)
    };
  }

  if (digits.length >= 10 && digits.length <= 13) {
    return {
      kind: 'phone',
      raw: trimmed,
      digits,
      cleanPhone: digits,
      canonical: `${digits}@c.us`,
      colombian10: null
    };
  }

  return { kind: 'other', raw: trimmed, digits, canonical: trimmed, colombian10: null };
}

class UserStateStore extends Map {
  constructor({ filePath = null, debounceMs = 1000, autoSave = true, clock = () => Date.now() } = {}) {
    super();
    this._filePath = filePath;
    this._debounceMs = debounceMs;
    this._autoSave = Boolean(autoSave && filePath);
    this._clock = typeof clock === 'function' ? clock : () => Date.now();
    this._saveTimer = null;
    this._isSaving = false;
    this._pendingSave = false;
    this._lidToCanonical = new Map();
    this._phone10ToCanonical = new Map();
  }

  _registerLidMapping(rawLid, canonicalKey) {
    if (!rawLid || !canonicalKey) return;
    const str = String(rawLid).trim();
    const digits = str.replace(/@(c\.us|s\.whatsapp\.net|lid)$/i, '').replace(/\D/g, '');
    this._lidToCanonical.set(str, canonicalKey);
    if (digits) {
      this._lidToCanonical.set(digits, canonicalKey);
      this._lidToCanonical.set(`${digits}@lid`, canonicalKey);
    }
  }

  _indexEntry(canonicalKey, value) {
    if (typeof canonicalKey !== 'string') return;
    const parsedKey = normalizePhoneToCanonicalJid(canonicalKey);

    if (parsedKey.kind === 'phone') {
      if (parsedKey.colombian10) {
        this._phone10ToCanonical.set(parsedKey.colombian10, canonicalKey);
      }
      if (value && typeof value === 'object' && value.chatJid) {
        const parsedChatJid = normalizePhoneToCanonicalJid(String(value.chatJid));
        if (parsedChatJid.kind === 'lid') {
          this._registerLidMapping(parsedChatJid.raw, canonicalKey);
        }
      }
    } else if (parsedKey.kind === 'lid' && value && typeof value === 'object' && value.realPhone) {
      const parsedReal = normalizePhoneToCanonicalJid(String(value.realPhone));
      if (parsedReal.kind === 'phone' && parsedReal.canonical) {
        this._registerLidMapping(parsedKey.raw, parsedReal.canonical);
      }
    }
  }

  resolveKey(key, value = null) {
    const parsed = normalizePhoneToCanonicalJid(key);
    if (parsed.kind === 'other') return parsed.raw;
    if (parsed.kind === 'phone') return parsed.canonical;

    // kind === 'lid'
    if (value && typeof value === 'object' && value.realPhone) {
      const realParsed = normalizePhoneToCanonicalJid(String(value.realPhone));
      if (realParsed.kind === 'phone' && realParsed.canonical) {
        this._registerLidMapping(parsed.raw, realParsed.canonical);
        return realParsed.canonical;
      }
    }

    const mapped = this._lidToCanonical.get(parsed.raw) || this._lidToCanonical.get(parsed.digits);
    if (mapped) return mapped;

    return parsed.raw.includes('@lid') ? parsed.raw : `${parsed.digits}@lid`;
  }

  _findExistingKey(key) {
    if (key == null) return null;
    const resolved = this.resolveKey(key);
    if (super.has(resolved)) return resolved;
    if (super.has(key)) return key;

    const parsed = normalizePhoneToCanonicalJid(key);
    if (parsed.colombian10) {
      const mapped = this._phone10ToCanonical.get(parsed.colombian10);
      if (mapped && super.has(mapped)) return mapped;
    }

    return null;
  }

  _sanitizeOnWrite(value, existing, canonicalKey, rawKey, now) {
    if (!value || typeof value !== 'object') return value;

    const next = { ...value };
    const existingObj = existing && typeof existing === 'object' ? existing : null;

    if (!next.realPhone && existingObj && existingObj.realPhone) {
      next.realPhone = existingObj.realPhone;
    }
    if (!next.chatJid && existingObj && existingObj.chatJid) {
      next.chatJid = existingObj.chatJid;
    }

    const rawParsed = normalizePhoneToCanonicalJid(rawKey);
    const canonParsed = normalizePhoneToCanonicalJid(canonicalKey);
    if (rawParsed.kind === 'lid' && canonParsed.kind === 'phone') {
      if (!next.chatJid) {
        next.chatJid = rawParsed.raw.includes('@lid') ? rawParsed.raw : `${rawParsed.digits}@lid`;
      }
      if (!next.realPhone) {
        next.realPhone = canonParsed.cleanPhone;
      }
    }

    if (next.state === 'waiting_human') {
      if (!next.waitingTimestamp) {
        if (existingObj && existingObj.state === 'waiting_human' && existingObj.waitingTimestamp) {
          next.waitingTimestamp = existingObj.waitingTimestamp;
        } else {
          next.waitingTimestamp = now;
        }
      }
      // Preservar clientWaitingSince === null (intervención saliente manual de asesor)
      if (!next.clientWaitingSince && next.clientWaitingSince !== null) {
        next.clientWaitingSince = now;
      }
    }

    next.lastUpdated = now;

    if (next.state === 'resolved') {
      stripTransientPaymentFields(next);
      delete next.lastUnmatchedReceipt;
    } else if (next.state === 'main_menu') {
      stripTransientPaymentFields(next);
      if (
        next.lastUnmatchedReceipt &&
        next.lastPaymentValidated &&
        Number(next.lastPaymentValidated) >= Number(next.lastUnmatchedReceipt.receivedAt || 0)
      ) {
        next.lastUnmatchedReceipt = null;
      }
    }

    if (
      next.lastUnmatchedReceipt &&
      next.lastUnmatchedReceipt.receivedAt &&
      (now - Number(next.lastUnmatchedReceipt.receivedAt)) > MAX_RECEIPT_TTL_MS
    ) {
      next.lastUnmatchedReceipt = null;
    }

    return next;
  }

  _sanitizeOnRead(entry, now) {
    if (!entry || typeof entry !== 'object') return false;
    let mutated = false;

    if (
      entry.lastUnmatchedReceipt &&
      entry.lastUnmatchedReceipt.receivedAt &&
      (now - Number(entry.lastUnmatchedReceipt.receivedAt)) > MAX_RECEIPT_TTL_MS
    ) {
      entry.lastUnmatchedReceipt = null;
      mutated = true;
    }

    const refTs = Number(
      entry.lastUpdated ||
      entry.updatedAt ||
      entry.lastMessageTime ||
      entry.timestamp ||
      entry.waitingTimestamp ||
      0
    );

    if (refTs > 0 && (now - refTs) > MAX_PAYMENT_STATE_TTL_MS) {
      if (TRANSIENT_PAYMENT_STATES.has(entry.state)) {
        entry.state = 'bot_active';
        stripTransientPaymentFields(entry);
        entry.lastUnmatchedReceipt = null;
        mutated = true;
      } else if (
        entry.state === 'waiting_human' ||
        entry.state === 'bot_active' ||
        entry.state === 'resolved' ||
        entry.state === 'main_menu'
      ) {
        // Nunca cerrar tickets waiting_human por TTL de lectura (solo purgar flags viejos de pago/carrito)
        if (stripTransientPaymentFields(entry)) {
          mutated = true;
        }
      }
    }

    return mutated;
  }

  has(key) {
    return this._findExistingKey(key) !== null;
  }

  get(key) {
    const hitKey = this._findExistingKey(key);
    if (!hitKey) return undefined;
    const val = super.get(hitKey);
    if (val && typeof val === 'object') {
      if (this._sanitizeOnRead(val, this._clock())) {
        this.save();
      }
    }
    return val;
  }

  set(key, value) {
    const canonicalKey = this.resolveKey(key, value);
    const existing = super.get(canonicalKey) || (canonicalKey !== key ? super.get(key) : undefined);
    const sanitized = this._sanitizeOnWrite(value, existing, canonicalKey, key, this._clock());
    const result = super.set(canonicalKey, sanitized);

    if (canonicalKey !== key && super.has(key)) {
      super.delete(key);
    }

    this._indexEntry(canonicalKey, sanitized);
    this.save();
    return result;
  }

  delete(key) {
    const hitKey = this._findExistingKey(key);
    let deleted = false;
    if (hitKey) {
      deleted = super.delete(hitKey) || deleted;
    }
    if (key !== hitKey && super.has(key)) {
      deleted = super.delete(key) || deleted;
    }
    if (deleted) {
      this.save();
    }
    return deleted;
  }

  save() {
    if (!this._autoSave || !this._filePath) return;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flushToDisk();
    }, this._debounceMs);
    if (typeof this._saveTimer.unref === 'function') {
      this._saveTimer.unref();
    }
  }

  cancelPendingSave() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
  }

  async flushToDisk() {
    if (!this._filePath) return;
    if (this._isSaving) {
      this._pendingSave = true;
      return;
    }
    this._isSaving = true;
    try {
      const obj = Object.fromEntries(this);
      const tmpFile = `${this._filePath}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmpFile, JSON.stringify(obj), 'utf8');
      await fs.promises.rename(tmpFile, this._filePath);
    } catch (e) {
      console.error('[System] Error guardando user_states.json:', e.message);
    } finally {
      this._isSaving = false;
      if (this._pendingSave) {
        this._pendingSave = false;
        setImmediate(() => this.flushToDisk());
      }
    }
  }

  /**
   * Carga estados desde disco preservando timestamps originales (via super.set)
   * y ejecuta la purga de obsoletos cuando role !== 'api'.
   */
  loadFromDisk({ role = process.env.PROCESS_ROLE || 'all' } = {}) {
    let purgedCount = 0;
    let remainingPending = 0;

    if (!this._filePath || !fs.existsSync(this._filePath)) {
      return { loaded: this.size, purgedCount, remainingPending };
    }

    try {
      const data = fs.readFileSync(this._filePath, 'utf8');
      const parsed = JSON.parse(data);
      super.clear();
      this._lidToCanonical.clear();
      this._phone10ToCanonical.clear();

      for (const [k, v] of Object.entries(parsed)) {
        super.set(k, v);
        this._indexEntry(k, v);
      }

      console.log(`[System] ${this.size} estados de usuario cargados desde el disco.`);

      const roleNow = String(role || 'all').toLowerCase();
      if (roleNow !== 'api') {
        const purgeNow = this._clock();
        const pendingSet = new Set(['waiting_human', 'awaiting_payment_confirmation', 'waiting_admin_confirmation']);

        for (const [uid, st] of Array.from(this.entries())) {
          if (!st) continue;
          const stateStr = typeof st === 'object' ? st.state : st;
          if (!pendingSet.has(stateStr)) continue;

          const ts = typeof st === 'object'
            ? Number(st.lastMessageTime || st.lastUpdated || st.updatedAt || st.timestamp || st.mutedAt || 0)
            : 0;
          const isBareDuplicate = !String(uid).includes('@') && super.has(`${uid}@c.us`);
          const isExpiredGeneral = !ts || (purgeNow - ts) > MAX_PENDING_AGE_MS;
          const isExpiredPayment = stateStr === 'awaiting_payment_confirmation' && (purgeNow - ts) > MAX_PAYMENT_STATE_TTL_MS;

          if (isBareDuplicate || isExpiredGeneral || isExpiredPayment) {
            const baseObj = (typeof st === 'object' && st) ? { ...st } : {};
            stripTransientPaymentFields(baseObj);
            delete baseObj.lastUnmatchedReceipt;
            super.set(uid, {
              ...baseObj,
              state: 'resolved',
              assignedAgent: null,
              resolvedAt: purgeNow,
              purgedReason: 'stale_auto_purge'
            });
            purgedCount++;
          } else {
            remainingPending++;
          }
        }

        if (purgedCount > 0) {
          const serialized = JSON.stringify(Object.fromEntries(this), null, 2);
          if (purgedCount >= 20) {
            try {
              const backupPath = path.join(path.dirname(this._filePath), 'user_states.backup_pre_purge.json');
              fs.writeFileSync(backupPath, data, 'utf8');
            } catch (_) {}
          }
          const tmpFile = `${this._filePath}.tmp`;
          fs.writeFileSync(tmpFile, serialized, 'utf8');
          fs.renameSync(tmpFile, this._filePath);
          console.log(`🧹 [Stale Purge] ${purgedCount} tickets obsoletos marcados como 'resolved' (restantes pendientes recientes: ${remainingPending}).`);
        }
      }
    } catch (e) {
      console.error('[System] Error cargando user_states.json:', e.message);
    }

    return { loaded: this.size, purgedCount, remainingPending };
  }

  /**
   * Consolida registros LID duplicados en su identidad canónica (@c.us) usando MariaDB + userStates.
   */
  async consolidateCanonicalIdentities(pool = null) {
    let mergedCount = 0;
    const lidToPhoneMap = new Map();

    // 1. Obtener mapeos desde MariaDB
    if (pool && typeof pool.query === 'function') {
      try {
        const [rows] = await pool.query("SELECT chat_id, customer_phone FROM chats WHERE customer_phone IS NOT NULL AND customer_phone != ''");
        if (Array.isArray(rows)) {
          rows.forEach(r => {
            if (!r || !r.customer_phone || !r.chat_id) return;
            const cleanPhone = String(r.customer_phone).replace(/\D/g, '');
            if (cleanPhone && cleanPhone.length >= 10) {
              const cleanLid = String(r.chat_id).replace(/\D/g, '');
              lidToPhoneMap.set(cleanLid, cleanPhone);
              lidToPhoneMap.set(r.chat_id, cleanPhone);
            }
          });
        }
      } catch (_) {}
    }

    // 2. Obtener mapeos desde entradas existentes
    for (const [key, state] of this.entries()) {
      if (!state) continue;
      const cleanKey = String(key).replace(/\D/g, '');
      const realPhone = state.realPhone ? String(state.realPhone).replace(/\D/g, '') : '';
      const chatJid = state.chatJid ? String(state.chatJid).replace(/\D/g, '') : '';

      if (cleanKey.length >= 10 && cleanKey.length <= 12 && chatJid && chatJid.length > 12) {
        lidToPhoneMap.set(chatJid, cleanKey);
      }
      if (realPhone && realPhone.length >= 10 && realPhone.length <= 12 && cleanKey.length > 12) {
        lidToPhoneMap.set(cleanKey, realPhone);
      }
    }

    // 3. Consolidar todas las entradas LID duplicadas
    for (const [key, state] of Array.from(this.entries())) {
      if (!state) continue;
      const cleanKey = String(key).replace(/\D/g, '');
      const isLidKey = String(key).includes('@lid') || cleanKey.length > 12;

      let realPhone = state.realPhone ? String(state.realPhone).replace(/\D/g, '') : '';
      if ((!realPhone || realPhone === cleanKey) && isLidKey) {
        realPhone = lidToPhoneMap.get(cleanKey) || lidToPhoneMap.get(key) || '';
      }

      if (isLidKey && realPhone && realPhone !== cleanKey) {
        const canonicalKey = `${realPhone}@c.us`;
        const existingCanonical = super.get(canonicalKey) || {};
        const canonObj = typeof existingCanonical === 'object' ? existingCanonical : { state: existingCanonical };
        const lidObj = typeof state === 'object' ? state : { state };

        const canonResolved = canonObj.state === 'resolved';
        const lidResolved = lidObj.state === 'resolved';
        const canonResolvedAt = Number(canonObj.resolvedAt || 0);
        const lidMsgTs = Number(lidObj.lastMessageTime || lidObj.lastHumanInteraction || lidObj.waitingTimestamp || lidObj.timestamp || 0);
        const canonTs = Math.max(canonResolvedAt, Number(canonObj.lastMessageTime || 0), Number(canonObj.waitingTimestamp || 0), Number(canonObj.timestamp || 0));

        let mergedState;
        if (canonResolved && (!lidMsgTs || lidMsgTs <= canonResolvedAt)) {
          mergedState = {
            ...lidObj,
            ...canonObj,
            state: 'resolved',
            resolvedAt: canonResolvedAt || this._clock(),
            realPhone,
            chatJid: String(key).includes('@lid') ? key : (canonObj.chatJid || lidObj.chatJid || `${cleanKey}@lid`)
          };
          stripTransientPaymentFields(mergedState);
          delete mergedState.lastUnmatchedReceipt;
        } else if (lidResolved && !canonResolved && Number(lidObj.resolvedAt || 0) >= canonTs) {
          mergedState = {
            ...canonObj,
            ...lidObj,
            state: 'resolved',
            realPhone,
            chatJid: String(key).includes('@lid') ? key : (lidObj.chatJid || canonObj.chatJid || `${cleanKey}@lid`)
          };
          stripTransientPaymentFields(mergedState);
          delete mergedState.lastUnmatchedReceipt;
        } else if (canonTs > lidMsgTs && canonObj.state) {
          mergedState = {
            ...lidObj,
            ...canonObj,
            realPhone,
            chatJid: String(key).includes('@lid') ? key : (canonObj.chatJid || lidObj.chatJid || `${cleanKey}@lid`)
          };
        } else {
          mergedState = {
            ...canonObj,
            ...lidObj,
            realPhone,
            chatJid: String(key).includes('@lid') ? key : (lidObj.chatJid || canonObj.chatJid || `${cleanKey}@lid`)
          };
        }

        super.set(canonicalKey, mergedState);
        super.delete(key);
        this._registerLidMapping(key, canonicalKey);
        this._indexEntry(canonicalKey, mergedState);
        mergedCount++;
      }
    }

    if (mergedCount > 0) {
      console.log(`[Canonical Identity] 🔄 Consolidados ${mergedCount} estados LID duplicados en sus identidades canónicas reales.`);
      this.save();
    }

    return { mergedCount };
  }

  /**
   * Busca todas las claves existentes asociadas a un teléfono (incluyendo variantes @c.us, @lid y realPhone).
   */
  findKeysForPhone(phone) {
    if (!phone) return [];
    const raw = String(phone).trim();
    const cleanPhone = raw.replace(/@c\.us|@lid/g, '').replace(/\D/g, '');
    const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
    const normalized57 = last10.length === 10 ? `57${last10}` : cleanPhone;

    const matchedKeys = new Set();

    // 1. Coincidencias directas con variantes estándar
    const directCandidates = [
      raw,
      `${cleanPhone}@c.us`,
      `${cleanPhone}@lid`,
      `${normalized57}@c.us`,
      `${normalized57}@lid`,
      `${last10}@c.us`
    ];
    for (const c of directCandidates) {
      if (super.has(c)) {
        matchedKeys.add(c);
      }
    }

    // 2. Búsqueda exhaustiva por realPhone, phone, chatJid o dígitos de la clave
    const targetVariants = [cleanPhone, normalized57, last10].filter(v => v && v.length >= 7);
    for (const [sKey, sVal] of this.entries()) {
      if (matchedKeys.has(sKey)) continue;
      const sClean = String(sKey).replace(/\D/g, '');
      const sReal = sVal && sVal.realPhone ? String(sVal.realPhone).replace(/\D/g, '') : '';
      const sPhone = sVal && sVal.phone ? String(sVal.phone).replace(/\D/g, '') : '';
      const sChatJid = sVal && sVal.chatJid ? String(sVal.chatJid).replace(/\D/g, '') : '';

      for (const v of targetVariants) {
        if (
          sClean === v ||
          sReal === v ||
          sPhone === v ||
          sChatJid === v ||
          (v.length >= 10 && (sClean.endsWith(v.slice(-10)) || sReal.endsWith(v.slice(-10)) || sPhone.endsWith(v.slice(-10))))
        ) {
          matchedKeys.add(sKey);
          break;
        }
      }
    }

    // 3. Fallback canónico si no existía ninguna clave previa
    if (matchedKeys.size === 0) {
      matchedKeys.add(normalized57 ? `${normalized57}@c.us` : (cleanPhone ? `${cleanPhone}@c.us` : raw));
    }

    return Array.from(matchedKeys);
  }
}

function createUserStateStore(options = {}) {
  return new UserStateStore(options);
}

module.exports = {
  UserStateStore,
  createUserStateStore,
  normalizePhoneToCanonicalJid,
  TRANSIENT_PAYMENT_FIELDS,
  TRANSIENT_PAYMENT_STATES,
  MAX_PAYMENT_STATE_TTL_MS,
  MAX_PENDING_AGE_MS,
  MAX_RECEIPT_TTL_MS
};
