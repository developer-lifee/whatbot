/**
 * Constructor rápido (<100ms) de contexto estructurado para casos complejos / escalamientos a Antigravity CLI.
 * Entrega en un solo bloque:
 *  - Últimos 12 mensajes del cliente (para detectar cruces de cobro o contradicciones).
 *  - Filas activas del cliente en MariaDB `inventory_slots`.
 *  - Estado actual en `user_states.json`.
 *  - Alerta automática si un recordatorio reciente cobra una plataforma/monto distinto al resumen de pago.
 */

const fs = require('fs');
const path = require('path');

function normPhone10(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function extractAmountFromText(text) {
  const m = String(text || '').match(/TOTAL A (?:TRANSFERIR|PAGAR):?\*?\s*\$?\s*([\d.,]+)/i);
  if (!m) return null;
  const num = parseInt(String(m[1]).replace(/[^\d]/g, ''), 10);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function detectBillingMismatch(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  let lastReminder = null;
  let lastSummary = null;
  let lastReceipt = null;

  for (const m of messages) {
    const body = String(m.body || '');
    if (!body) continue;
    if (/Recordatorio Sheerit/i.test(body)) {
      lastReminder = { amount: extractAmountFromText(body), snippet: body.replace(/\s+/g, ' ').slice(0, 140) };
    } else if (/TU RESUMEN DE PAGO/i.test(body)) {
      lastSummary = { amount: extractAmountFromText(body), snippet: body.replace(/\s+/g, ' ').slice(0, 140) };
    } else if (/detecté un pago de/i.test(body)) {
      const rm = body.match(/detecté un pago de\s*\*?\$?([\d.,]+)/i);
      const paid = rm ? parseInt(rm[1].replace(/[^\d]/g, ''), 10) : null;
      lastReceipt = { amount: paid, snippet: body.replace(/\s+/g, ' ').slice(0, 140) };
    }
  }

  if (lastReminder?.amount && lastSummary?.amount && lastReminder.amount !== lastSummary.amount) {
    return `POSIBLE CRUCE DE COBRO: El recordatorio cobró $${lastReminder.amount} COP, pero TU RESUMEN DE PAGO pidió $${lastSummary.amount} COP` +
      (lastReceipt?.amount ? ` (el cliente pagó $${lastReceipt.amount} COP).` : '.');
  }
  return null;
}

async function buildComplexCaseContext({ phone = '', chatId = '', userStates = null, limitMessages = 12 } = {}) {
  const p10 = normPhone10(phone || chatId);
  const result = {
    phone10: p10 || null,
    slots: [],
    messages: [],
    userState: null,
    mismatchAlert: null
  };

  if (!p10 && !chatId) return result;

  // 1. Filas activas en MariaDB inventory_slots + últimos mensajes en paralelo
  try {
    const { pool } = require('../database');
    const slotPromise = p10 && p10.length >= 7
      ? pool.query(
          `SELECT slot_row_num, streaming, nombre, numero, correo, vencimiento, deben, observaciones
           FROM inventory_slots
           WHERE REPLACE(REPLACE(REPLACE(COALESCE(numero, ''), ' ', ''), '+', ''), '-', '') LIKE ?
           ORDER BY slot_row_num ASC
           LIMIT 15`,
          [`%${p10}%`]
        ).then(([rows]) => rows || []).catch(() => [])
      : Promise.resolve([]);

    const msgPromise = (async () => {
      let targetChat = chatId || '';
      if (!targetChat && p10 && p10.length >= 7) {
        const [cRows] = await pool.query(
          `SELECT chat_id FROM chats WHERE customer_phone LIKE ? ORDER BY last_message_time DESC LIMIT 1`,
          [`%${p10}%`]
        ).catch(() => [[]]);
        if (cRows && cRows[0]?.chat_id) targetChat = cRows[0].chat_id;
      }
      if (!targetChat && !p10) return [];
      const [mRows] = await pool.query(
        `SELECT is_from_me, sender_name, body, created_at
         FROM messages
         WHERE (? <> '' AND chat_id = ?) OR (? <> '' AND chat_id LIKE ?)
         ORDER BY id DESC
         LIMIT ?`,
        [targetChat, targetChat, p10 || '', `%${p10 || ''}%`, limitMessages]
      ).catch(() => [[]]);
      return (mRows || []).reverse();
    })();

    const [slots, messages] = await Promise.all([slotPromise, msgPromise]);
    result.slots = slots;
    result.messages = messages;
    result.mismatchAlert = detectBillingMismatch(messages);
  } catch (err) {
    console.warn('[ComplexCaseContext] Error consultando BD:', err.message);
  }

  // 2. Estado actual en memoria o user_states.json
  try {
    let statesObj = null;
    if (userStates instanceof Map) {
      for (const [k, v] of userStates.entries()) {
        if ((chatId && k === chatId) || (p10 && k.includes(p10))) {
          statesObj = { key: k, ...v };
          break;
        }
      }
    } else if (userStates && typeof userStates === 'object') {
      for (const [k, v] of Object.entries(userStates)) {
        if ((chatId && k === chatId) || (p10 && k.includes(p10))) {
          statesObj = { key: k, ...v };
          break;
        }
      }
    } else {
      const statesFile = path.join(__dirname, '..', 'user_states.json');
      if (fs.existsSync(statesFile)) {
        const parsed = JSON.parse(fs.readFileSync(statesFile, 'utf8'));
        for (const [k, v] of Object.entries(parsed)) {
          if ((chatId && k === chatId) || (p10 && k.includes(p10))) {
            statesObj = { key: k, ...v };
            break;
          }
        }
      }
    }
    if (statesObj) {
      result.userState = {
        key: statesObj.key,
        state: statesObj.state || null,
        waitingReason: statesObj.advisorReason || null,
        platform: statesObj.platform || null,
        cobroTotal: statesObj.cobroTotal || statesObj.pendingTotal || null,
        lastMessage: statesObj.lastMessage ? String(statesObj.lastMessage).slice(0, 120) : null
      };
    }
  } catch (_) {}

  return result;
}

function formatComplexCaseContextForPrompt(ctx) {
  if (!ctx) return '';
  const lines = [];

  if (ctx.mismatchAlert) {
    lines.push(`⚠️ ALERTA AUTOMÁTICA: ${ctx.mismatchAlert}`);
  }

  if (ctx.slots && ctx.slots.length > 0) {
    lines.push('SERVICIOS ACTIVOS EN MARIADB (inventory_slots):');
    for (const s of ctx.slots) {
      lines.push(`  - Fila ${s.slot_row_num} | ${s.streaming} | ${s.nombre || '-'} | ${s.correo || '-'} | vence=${s.vencimiento || '-'} | deben=${s.deben || '-'}`);
    }
  } else if (ctx.phone10) {
    lines.push(`SERVICIOS ACTIVOS EN MARIADB: ninguno encontrado para ${ctx.phone10}.`);
  }

  if (ctx.userState) {
    lines.push(`ESTADO ACTUAL (user_states): ${JSON.stringify(ctx.userState)}`);
  }

  if (ctx.messages && ctx.messages.length > 0) {
    lines.push(`ÚLTIMOS ${ctx.messages.length} MENSAJES REALES (BD messages):`);
    for (const m of ctx.messages) {
      const who = m.is_from_me ? 'BOT/ASESOR' : 'CLIENTE';
      const body = String(m.body || '').replace(/\s+/g, ' ').slice(0, 160);
      if (!body) continue;
      lines.push(`  - [${who}] ${body}`);
    }
  }

  return lines.join('\n');
}

module.exports = {
  buildComplexCaseContext,
  formatComplexCaseContextForPrompt,
  detectBillingMismatch
};
