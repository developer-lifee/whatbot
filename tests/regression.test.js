'use strict';

/**
 * Suite rápida de pruebas de regresión del backend Whatbot (cero dependencias externas).
 * Compatible con Node.js v18+ (VPS) y Node.js v24+ (local).
 * Ejecutada automáticamente por `npm test` y por el gate de `@commit` / `@aceptar` en Errors bot.
 */

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');

const paymentDecision = require('../services/paymentDecisionService');
const { submitAdjustmentRequest } = require('../services/cashFlowAdjustmentService');
const {
  createUserStateStore,
  MAX_PAYMENT_STATE_TTL_MS,
  MAX_PENDING_AGE_MS,
  MAX_RECEIPT_TTL_MS
} = require('../services/userStateStore');
const paymentReceiptFlow = require('../services/paymentReceiptFlowService');
const { registerAdminChatRoutes } = require('../routes/adminChatRoutes');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function createMockAdjustmentPool(initialRows = []) {
  let rows = initialRows.map(r => ({ ...r }));
  let nextAdjId = 1;
  const queries = [];
  const adjustments = [];

  const runQuery = async (sql, params = []) => {
    const cleanSql = String(sql).replace(/\s+/g, ' ').trim();
    queries.push({ sql: cleanSql, params });

    if (cleanSql.startsWith('CREATE TABLE')) {
      return [{ affectedRows: 0 }];
    }

    if (cleanSql.includes('FROM cash_flow_entries WHERE id = ? FOR UPDATE')) {
      const target = rows.find(r => r.id === Number(params[0]));
      return [target ? [{ ...target }] : []];
    }

    if (cleanSql.includes('FROM cash_flow_entries WHERE id != ?')) {
      const [id, type, platform, amount, createdAt] = params;
      const targetTs = new Date(createdAt).getTime();
      const dups = rows.filter(r => {
        if (r.id === Number(id)) return false;
        if (r.type !== type) return false;
        if (String(r.platform || '').trim().toLowerCase() !== String(platform || '').trim().toLowerCase()) return false;
        if (Math.round(Number(r.amount || 0)) !== Math.round(Number(amount || 0))) return false;
        const diffHours = Math.abs(new Date(r.created_at).getTime() - targetTs) / (1000 * 3600);
        return diffHours <= 24;
      });
      return [dups.slice(0, 3)];
    }

    if (cleanSql.startsWith('DELETE FROM cash_flow_entries WHERE id = ?')) {
      const before = rows.length;
      rows = rows.filter(r => r.id !== Number(params[0]));
      return [{ affectedRows: before - rows.length }];
    }

    if (cleanSql.startsWith('UPDATE cash_flow_entries SET amount = ?, description = ? WHERE id = ?')) {
      const [amount, desc, id] = params;
      const target = rows.find(r => r.id === Number(id));
      if (target) {
        target.amount = amount;
        target.description = desc;
      }
      return [{ affectedRows: target ? 1 : 0 }];
    }

    if (cleanSql.startsWith('UPDATE cash_flow_entries SET amount = ? WHERE id = ?')) {
      const [amount, id] = params;
      const target = rows.find(r => r.id === Number(id));
      if (target) {
        target.amount = amount;
      }
      return [{ affectedRows: target ? 1 : 0 }];
    }

    if (cleanSql.startsWith('INSERT INTO cash_flow_adjustment_requests')) {
      const id = nextAdjId++;
      adjustments.push({ id, params });
      return [{ insertId: id }];
    }

    return [[]];
  };

  const conn = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    query: runQuery
  };

  return {
    pool: {
      query: runQuery,
      getConnection: async () => conn
    },
    getRows: () => rows,
    getQueries: () => queries,
    getAdjustments: () => adjustments
  };
}

// --- 1. paymentDecisionService: duración de planes pre-empaquetados (caso Fer Barbosa / Platzi) ---
test('resolveEffectivePlanDuration: no multiplica planes Trimestral/Semestral/Anual', () => {
  assert.deepEqual(
    paymentDecision.resolveEffectivePlanDuration('Trimestral Personal', 3, 0.9),
    { effectiveMonths: 1, effectiveFactor: 1.0, isPreBundled: true }
  );
  assert.deepEqual(
    paymentDecision.resolveEffectivePlanDuration('Semestral', 6, 0.85),
    { effectiveMonths: 1, effectiveFactor: 1.0, isPreBundled: true }
  );
  assert.deepEqual(
    paymentDecision.resolveEffectivePlanDuration('Anual (12 meses)', 12, 0.8),
    { effectiveMonths: 1, effectiveFactor: 1.0, isPreBundled: true }
  );
  assert.deepEqual(
    paymentDecision.resolveEffectivePlanDuration('Estándar', 3, 0.95),
    { effectiveMonths: 3, effectiveFactor: 0.95, isPreBundled: false }
  );
});

// --- 2. paymentDecisionService: reseteo de carrito al enviar cotización nueva (caso Yubely) ---
test('applyCartUpdate: resetea carrito con cotización explícita, overrideCartTotal o clearCart', () => {
  const stale = {
    items: [{ name: 'Disney' }, { name: 'Netflix' }],
    selected: [{ name: 'Disney' }],
    currentIndex: 1,
    checkAmount: 5000,
    total: 30000
  };
  const now = 1798300000000;

  const fromQuote = paymentDecision.applyCartUpdate(stale, {
    finalMessage: 'Paga a la llave Bre-V 0087387259\n*Total a pagar: $17.000*',
    now
  });
  assert.equal(fromQuote.total, 17000);
  assert.deepEqual(fromQuote.items, []);
  assert.deepEqual(fromQuote.selected, []);
  assert.equal(fromQuote.checkAmount, 0);
  assert.equal(fromQuote.cartResetAt, now);

  const fromOverride = paymentDecision.applyCartUpdate(stale, {
    finalMessage: 'Te confirmo en un momento',
    overrideCartTotal: 22000,
    now
  });
  assert.equal(fromOverride.total, 22000);
  assert.deepEqual(fromOverride.items, []);

  const fromClear = paymentDecision.applyCartUpdate(stale, {
    finalMessage: 'Listo, empezamos de cero',
    clearCart: true,
    now
  });
  assert.equal(fromClear.total, 0);
  assert.deepEqual(fromClear.items, []);

  const unchanged = paymentDecision.applyCartUpdate(stale, {
    finalMessage: 'Hola, ¿cómo estás hoy?',
    now
  });
  assert.equal(unchanged, stale);
  assert.equal(unchanged.total, 30000);
});

// --- 3. paymentDecisionService: mensajes marcados con 🤖 no silencian el bot ---
test('shouldMuteBotOnAdminSend: 🤖 mantiene gestión automática, asesor normal silencia', () => {
  assert.equal(paymentDecision.shouldMuteBotOnAdminSend('🤖 Tu resumen de pago está listo'), false);
  assert.equal(paymentDecision.shouldMuteBotOnAdminSend('Hola, ya reviso tu cuenta'), true);
});

// --- 4. paymentDecisionService: compra nueva tras corte vs renovación (caso Tania / Jorge Mario) ---
test('classifyOcrFallbackIntent: recompra tras corte y neutrales son compra nueva, nunca heredan isRenewal', () => {
  const cutRepurchase = paymentDecision.classifyOcrFallbackIntent({
    receiptText: 'envío comprobante',
    historyText: 'Quiero volver a comprar el chat, me la cortaron',
    hasThirdPartyAccount: false
  });
  assert.equal(cutRepurchase.isRenewal, false);
  assert.equal(cutRepurchase.isExplicitNewPurchase, true);

  const neutral = paymentDecision.classifyOcrFallbackIntent({
    receiptText: 'comprobante adjunto',
    historyText: 'hola me envias datos',
    hasThirdPartyAccount: false
  });
  assert.equal(neutral.isRenewal, false);

  const explicitRenewal = paymentDecision.classifyOcrFallbackIntent({
    receiptText: 'pago de renovación',
    historyText: 'quiero renovar',
    hasThirdPartyAccount: false
  });
  assert.equal(explicitRenewal.isRenewal, true);

  const thirdParty = paymentDecision.classifyOcrFallbackIntent({
    receiptText: 'pago de renovación',
    historyText: 'para otra persona',
    hasThirdPartyAccount: true
  });
  assert.equal(thirdParty.isRenewal, false);
});

// --- 5. paymentDecisionService: precio oficial de catálogo prevalece sobre Excel (caso Netflix Extra) ---
test('resolveCandidateUnitPrices: prioriza catalogPrice sobre rawExcelPrice desactualizado', () => {
  assert.deepEqual(
    paymentDecision.resolveCandidateUnitPrices({ catalogPrice: 18000, rawExcelPrice: 17000 }),
    [18000]
  );
  assert.deepEqual(
    paymentDecision.resolveCandidateUnitPrices({ catalogPrice: 0, rawExcelPrice: 17000 }),
    [17000]
  );
  assert.deepEqual(
    paymentDecision.resolveCandidateUnitPrices({ catalogPrice: 0, rawExcelPrice: 2000 }),
    []
  );
});

// --- 6. paymentDecisionService: coincidencia y faltantes de monto ---
test('evaluatePaymentAmountMatch: valida exacto, corto, acumulado y excedente', () => {
  const shortExtra = paymentDecision.evaluatePaymentAmountMatch({
    currentAmount: 17000,
    expectedTotal: 18000
  });
  assert.equal(shortExtra.matches, false);
  assert.equal(shortExtra.isShortPayment, true);
  assert.equal(shortExtra.missingAmount, 1000);

  const exactExtra = paymentDecision.evaluatePaymentAmountMatch({
    currentAmount: 18000,
    expectedTotal: 18000
  });
  assert.equal(exactExtra.matches, true);
  assert.equal(exactExtra.isShortPayment, false);

  const accumulated = paymentDecision.evaluatePaymentAmountMatch({
    currentAmount: 8000,
    previousPaid: 10000,
    expectedTotal: 18000
  });
  assert.equal(accumulated.matches, true);
  assert.equal(accumulated.totalPaidSoFar, 18000);

  const jeankShort = paymentDecision.evaluatePaymentAmountMatch({
    currentAmount: 22000,
    expectedTotal: 39000
  });
  assert.equal(jeankShort.matches, false);
  assert.equal(jeankShort.isShortPayment, true);
  assert.equal(jeankShort.missingAmount, 17000);

  const overpaid = paymentDecision.evaluatePaymentAmountMatch({
    currentAmount: 25000,
    expectedTotal: 20000
  });
  assert.equal(overpaid.matches, true);
  assert.equal(overpaid.leftoverAmount, 5000);
});

// --- 7. paymentDecisionService: reutilización de comprobante reciente (<60m) ---
test('canReuseRecentReceipt: respeta ventana de 60 minutos y monto', () => {
  const now = 1798300000000;
  const recent = { amount: 22000, receivedAt: now - 10 * 60 * 1000 };
  const expired = { amount: 22000, receivedAt: now - 65 * 60 * 1000 };
  const tooLow = { amount: 17000, receivedAt: now - 10 * 60 * 1000 };

  assert.equal(paymentDecision.canReuseRecentReceipt({ recentReceipt: recent, targetTotal: 22000, now }), true);
  assert.equal(paymentDecision.canReuseRecentReceipt({ recentReceipt: expired, targetTotal: 22000, now }), false);
  assert.equal(paymentDecision.canReuseRecentReceipt({ recentReceipt: tooLow, targetTotal: 30000, now }), false);
  assert.equal(paymentDecision.canReuseRecentReceipt({ recentReceipt: null, targetTotal: 22000, now }), false);
});

// --- 8. paymentDecisionService: ventana Gmail Match y builder lastUnmatchedReceipt ---
test('resolveGmailToleranceMinutes: 240 min mismo día Bogotá, 180 min otros días/sin fecha', () => {
  const fixedNow = new Date('2026-12-26T20:00:00Z').getTime(); // 2026-12-26 15:00 Bogotá
  assert.equal(paymentDecision.resolveGmailToleranceMinutes({ receiptDateISO: '2026-12-26', now: fixedNow }), 240);
  assert.equal(paymentDecision.resolveGmailToleranceMinutes({ receiptDateISO: '2026-12-25', now: fixedNow }), 180);
  assert.equal(paymentDecision.resolveGmailToleranceMinutes({ receiptDateISO: null, now: fixedNow }), 180);
});

test('buildLastUnmatchedReceipt: preserva metadatos clave del comprobante', () => {
  const now = 1798300000000;
  const built = paymentDecision.buildLastUnmatchedReceipt({
    totalPaidSoFar: 22000,
    rawAmount: 22000,
    check: {
      bank: 'Nequi',
      destinationKey: '0087387259',
      destinationName: 'SHEERIT',
      transactionReference: 'REF-123',
      receiptDate: '2026-12-26',
      extractedDetails: 'ok',
      payerName: 'Jeank'
    },
    receiptCheck: { ref: 'REF-OCR', receiptDateISO: '2026-12-26' },
    now
  });
  assert.equal(built.amount, 22000);
  assert.equal(built.rawAmount, 22000);
  assert.equal(built.bank, 'Nequi');
  assert.equal(built.reference, 'REF-OCR');
  assert.equal(built.receiptDateISO, '2026-12-26');
  assert.equal(built.payerName, 'Jeank');
  assert.equal(built.receivedAt, now);
});

// --- 9. salesRegistryService: separación de tiers de plataforma ---
test('isSamePlatformFamily: separa ChatGPT 4x-6x, HBO Platino, Netflix Extra y Platzi', () => {
  const { isSamePlatformFamily } = require('../salesRegistryService');
  assert.equal(isSamePlatformFamily('ChatGPT Plus (1.5x a 2.5x)', 'CHATGPT PLUS (4X A 6X)'), false);
  assert.equal(isSamePlatformFamily('HBO Estándar', 'HBO Platino'), false);
  assert.equal(isSamePlatformFamily('Netflix', 'Netflix Extra'), false);
  assert.equal(isSamePlatformFamily('Platzi Trimestral Personal', 'Platzi Compartida'), false);
  assert.equal(isSamePlatformFamily('Disney+', 'Disney Premium'), true);
});

// --- 10. cashFlowAdjustmentService: política de auditoría y auto-aprobación ---
test('submitAdjustmentRequest: exige razón >= 8 caracteres', async () => {
  const mock = createMockAdjustmentPool([]);
  const res = await submitAdjustmentRequest(mock.pool, {
    entryId: 1,
    action: 'delete',
    reason: 'corto'
  });
  assert.equal(res.success, false);
  assert.equal(res.statusCode, 400);
});

test('submitAdjustmentRequest: delete sin duplicado 24h queda en pending_review sin borrar', async () => {
  const mock = createMockAdjustmentPool([
    { id: 10, type: 'income', platform: 'Netflix', amount: 18000, created_at: '2026-12-26T10:00:00Z' }
  ]);
  const res = await submitAdjustmentRequest(mock.pool, {
    entryId: 10,
    action: 'delete',
    reason: 'Cliente pidió devolución por error'
  });
  assert.equal(res.success, true);
  assert.equal(res.status, 'pending_review');
  assert.equal(mock.getRows().length, 1);
  assert.equal(mock.getQueries().some(q => q.sql.startsWith('DELETE FROM cash_flow_entries')), false);
});

test('submitAdjustmentRequest: delete de duplicado exacto en 24h se auto-aprueba y elimina', async () => {
  const mock = createMockAdjustmentPool([
    { id: 10, type: 'income', platform: 'Netflix', amount: 18000, created_at: '2026-12-26T10:00:00Z' },
    { id: 11, type: 'income', platform: 'Netflix', amount: 18000, created_at: '2026-12-26T10:05:00Z' }
  ]);
  const res = await submitAdjustmentRequest(mock.pool, {
    entryId: 11,
    action: 'delete',
    reason: 'Registro duplicado por reintento'
  });
  assert.equal(res.success, true);
  assert.equal(res.status, 'auto_approved');
  assert.equal(mock.getRows().length, 1);
  assert.equal(mock.getRows()[0].id, 10);
});

test('submitAdjustmentRequest: edición menor documentada se auto-aprueba', async () => {
  const mock = createMockAdjustmentPool([
    { id: 20, type: 'income', platform: 'Spotify', amount: 10000, description: 'Venta', created_at: '2026-12-26T10:00:00Z' }
  ]);
  const res = await submitAdjustmentRequest(mock.pool, {
    entryId: 20,
    action: 'edit',
    newAmount: 12000,
    reason: 'Ajuste menor por tarifa de combo real'
  });
  assert.equal(res.success, true);
  assert.equal(res.status, 'auto_approved');
  assert.equal(mock.getRows()[0].amount, 12000);
});

test('submitAdjustmentRequest: edición mayor queda en pending_review sin modificar', async () => {
  const mock = createMockAdjustmentPool([
    { id: 21, type: 'income', platform: 'Spotify', amount: 20000, description: 'Venta', created_at: '2026-12-26T10:00:00Z' }
  ]);
  const res = await submitAdjustmentRequest(mock.pool, {
    entryId: 21,
    action: 'edit',
    newAmount: 80000,
    reason: 'Corrección de monto muy grande en mes'
  });
  assert.equal(res.success, true);
  assert.equal(res.status, 'pending_review');
  assert.equal(mock.getRows()[0].amount, 20000);
  assert.equal(mock.getQueries().some(q => q.sql.startsWith('UPDATE cash_flow_entries')), false);
});

// --- 11. Guardias de contrato estático (regresiones críticas recientes) ---
test('adminAssistantService.js conserva !isAuthenticatedTeam && agentEmail', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'adminAssistantService.js'), 'utf8');
  assert.match(src, /else if \(!isAuthenticatedTeam && agentEmail\)/);
});

test('billingService.js no consulta messages con AND timestamp >', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'billingService.js'), 'utf8');
  assert.equal(/FROM messages[\s\S]{0,120}AND timestamp\s*>/i.test(src), false);
});

test('index.js, salesService.js, billingService.js y gmailService.js usan paymentDecisionService', () => {
  for (const rel of ['index.js', 'salesService.js', 'billingService.js', 'gmailService.js']) {
    const src = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
    assert.ok(
      src.includes('paymentDecisionService'),
      `Se esperaba que ${rel} importara paymentDecisionService`
    );
  }
});

// --- 12. userStateStore: unificación @lid/@c.us, limpieza de flags zombi y TTL ---
test('UserStateStore: es instancia de Map y compatible con Object.fromEntries', () => {
  const store = createUserStateStore({ autoSave: false });
  assert.equal(store instanceof Map, true);
  store.set('573132101187@c.us', { state: 'bot_active', nombre: 'Tania' });
  const obj = Object.fromEntries(store);
  assert.equal(obj['573132101187@c.us'].nombre, 'Tania');
});

test('UserStateStore: canoniza variantes de teléfono colombiano en una sola entrada', () => {
  const store = createUserStateStore({ autoSave: false });
  store.set('3132101187', { state: 'bot_active', nombre: 'Tania' });
  assert.equal(store.size, 1);
  assert.equal(store.has('573132101187'), true);
  assert.equal(store.has('573132101187@c.us'), true);
  assert.equal(store.has('3132101187@c.us'), true);
  assert.equal(store.has('573132101187@s.whatsapp.net'), true);
  assert.equal(store.get('3132101187@c.us').nombre, 'Tania');
  store.set('573132101187@s.whatsapp.net', { state: 'main_menu', nombre: 'Tania Actualizada' });
  assert.equal(store.size, 1);
  assert.equal(store.get('573132101187@c.us').nombre, 'Tania Actualizada');
});

test('UserStateStore: unifica alias @lid y @c.us y migra cuando aparece realPhone', () => {
  const store = createUserStateStore({ autoSave: false });
  store.set('573132101187@c.us', {
    state: 'bot_active',
    nombre: 'Tania',
    chatJid: '209876543210987@lid',
    realPhone: '573132101187'
  });
  assert.equal(store.has('209876543210987@lid'), true);
  assert.equal(store.get('209876543210987@lid').nombre, 'Tania');

  // Escribir bajo @lid actualiza la misma entrada canónica sin duplicar y preserva chatJid/realPhone
  store.set('209876543210987@lid', { state: 'main_menu', nombre: 'Tania LID' });
  assert.equal(store.size, 1);
  assert.equal(store.get('573132101187@c.us').nombre, 'Tania LID');
  assert.equal(store.get('573132101187@c.us').chatJid, '209876543210987@lid');
  assert.equal(store.get('573132101187@c.us').realPhone, '573132101187');

  // LID nuevo sin mapear -> al recibir realPhone migra a @c.us y elimina la clave @lid
  store.set('999888777666555@lid', { state: 'bot_active', nombre: 'Nuevo' });
  assert.equal(store.size, 2);
  store.set('999888777666555@lid', { state: 'bot_active', nombre: 'Nuevo', realPhone: '573001112233' });
  assert.equal(store.size, 2);
  assert.equal(store.get('573001112233@c.us').nombre, 'Nuevo');
  assert.equal(store.get('573001112233@c.us').chatJid, '999888777666555@lid');
  assert.equal(Array.from(store.keys()).includes('999888777666555@lid'), false);
});

test('UserStateStore: no altera grupos/broadcast ni colisiona números internacionales', () => {
  const store = createUserStateStore({ autoSave: false });
  store.set('120363427163636523@g.us', { state: 'group_ok' });
  store.set('status@broadcast', { state: 'ignored' });
  store.set('14155551234@c.us', { state: 'bot_active', nombre: 'US' });
  store.set('574155551234@c.us', { state: 'bot_active', nombre: 'CO' });
  assert.equal(store.size, 4);
  assert.equal(store.get('120363427163636523@g.us').state, 'group_ok');
  assert.equal(store.get('status@broadcast').state, 'ignored');
  assert.equal(store.get('14155551234@c.us').nombre, 'US');
  assert.equal(store.get('574155551234@c.us').nombre, 'CO');
});

test('UserStateStore: limpia flags zombi de pago al pasar a resolved y main_menu', () => {
  const now = 1798300000000;
  const store = createUserStateStore({ autoSave: false, clock: () => now });
  const baseDirty = {
    state: 'awaiting_payment_confirmation',
    nombre: 'Jorge',
    realPhone: '573132101187',
    chatJid: '209876543210987@lid',
    lastPaymentValidated: now - 1000,
    isRenewal: true,
    items: [{ name: 'HBO' }],
    selected: [{ name: 'HBO' }],
    total: 8000,
    checkAmount: 8000,
    fromOcrReconstruction: true,
    lastUnmatchedReceipt: { amount: 8000, receivedAt: now - 5000 }
  };

  store.set('573132101187@c.us', { ...baseDirty, state: 'resolved', resolvedAt: now });
  const resolved = store.get('573132101187@c.us');
  assert.equal(resolved.state, 'resolved');
  assert.equal(resolved.nombre, 'Jorge');
  assert.equal(resolved.realPhone, '573132101187');
  assert.equal(resolved.chatJid, '209876543210987@lid');
  assert.equal(resolved.lastPaymentValidated, now - 1000);
  assert.equal('isRenewal' in resolved, false);
  assert.equal('items' in resolved, false);
  assert.equal('total' in resolved, false);
  assert.equal('fromOcrReconstruction' in resolved, false);
  assert.equal('lastUnmatchedReceipt' in resolved, false);

  store.set('573132101187@c.us', { ...baseDirty, state: 'main_menu' });
  const menu = store.get('573132101187@c.us');
  assert.equal(menu.state, 'main_menu');
  assert.equal('isRenewal' in menu, false);
  assert.equal('items' in menu, false);
  assert.equal('total' in menu, false);
  assert.equal(menu.lastUnmatchedReceipt, null);
});

test('UserStateStore: TTL en lectura degrada awaiting_payment, preserva waiting_human y expira recibo a 60m', () => {
  let fakeNow = 1798300000000;
  const store = createUserStateStore({ autoSave: false, clock: () => fakeNow });

  store.set('573001111111@c.us', {
    state: 'awaiting_payment_confirmation',
    isRenewal: true,
    items: [{ name: 'Netflix' }],
    total: 18000,
    lastUnmatchedReceipt: { amount: 17000, receivedAt: fakeNow }
  });
  store.set('573002222222@c.us', {
    state: 'waiting_human',
    isRenewal: true,
    items: [{ name: 'Spotify' }],
    total: 10000
  });

  // +30 min: comprobante reciente aún vigente
  fakeNow += 30 * 60 * 1000;
  assert.equal(store.get('573001111111@c.us').lastUnmatchedReceipt.amount, 17000);
  assert.equal(store.get('573001111111@c.us').state, 'awaiting_payment_confirmation');

  // +35 min (65 min total): comprobante expira a null pero estado aún no supera 4h
  fakeNow += 35 * 60 * 1000;
  assert.equal(store.get('573001111111@c.us').lastUnmatchedReceipt, null);
  assert.equal(store.get('573001111111@c.us').state, 'awaiting_payment_confirmation');

  // +4h: awaiting_payment degrada a bot_active; waiting_human permanece abierto sin flags de pago
  fakeNow += MAX_PAYMENT_STATE_TTL_MS;
  const paySt = store.get('573001111111@c.us');
  assert.equal(paySt.state, 'bot_active');
  assert.equal('isRenewal' in paySt, false);
  assert.equal('items' in paySt, false);
  assert.equal('total' in paySt, false);

  const humanSt = store.get('573002222222@c.us');
  assert.equal(humanSt.state, 'waiting_human');
  assert.equal('isRenewal' in humanSt, false);
  assert.equal('items' in humanSt, false);
  assert.equal('total' in humanSt, false);
});

test('UserStateStore: waiting_human conserva waitingTimestamp y respeta clientWaitingSince === null', () => {
  let fakeNow = 1798300000000;
  const store = createUserStateStore({ autoSave: false, clock: () => fakeNow });

  store.set('573003333333@c.us', { state: 'waiting_human' });
  const first = store.get('573003333333@c.us');
  assert.equal(first.waitingTimestamp, fakeNow);
  assert.equal(first.clientWaitingSince, fakeNow);

  fakeNow += 5000;
  store.set('573003333333@c.us', { state: 'waiting_human', clientWaitingSince: null });
  const second = store.get('573003333333@c.us');
  assert.equal(second.waitingTimestamp, 1798300000000);
  assert.equal(second.clientWaitingSince, null);
});

test('UserStateStore: consolidateCanonicalIdentities fusiona LID y respeta precedencia resolved', async () => {
  const now = 1798300000000;
  const store = createUserStateStore({ autoSave: false, clock: () => now });
  Map.prototype.set.call(store, '573105556677@c.us', {
    state: 'resolved',
    resolvedAt: now - 1000,
    nombre: 'Canon',
    isRenewal: true
  });
  Map.prototype.set.call(store, '777888999000111@lid', {
    state: 'waiting_human',
    lastMessageTime: now - 5000,
    isRenewal: true,
    total: 15000
  });

  const mockPool = {
    query: async () => [[{ chat_id: '777888999000111@lid', customer_phone: '573105556677' }]]
  };
  const res = await store.consolidateCanonicalIdentities(mockPool);
  assert.equal(res.mergedCount, 1);
  assert.equal(store.size, 1);
  const merged = store.get('573105556677@c.us');
  assert.equal(merged.state, 'resolved');
  assert.equal(merged.chatJid, '777888999000111@lid');
  assert.equal('isRenewal' in merged, false);
  assert.equal('total' in merged, false);
  assert.equal(store.get('777888999000111@lid').state, 'resolved');
});

test('UserStateStore: loadFromDisk purga obsoletos en worker, no purga en api, y flushToDisk persiste', async () => {
  const now = 1798300000000;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatbot-userstate-'));
  const filePath = path.join(tmpDir, 'user_states.json');
  try {
    const seed = {
      '573001111111@c.us': {
        state: 'waiting_human',
        lastMessageTime: now - (MAX_PENDING_AGE_MS + 60000),
        isRenewal: true
      },
      '573002222222@c.us': {
        state: 'awaiting_payment_confirmation',
        lastMessageTime: now - (MAX_PAYMENT_STATE_TTL_MS + 60000),
        total: 18000
      },
      '573003333333@c.us': {
        state: 'waiting_human',
        lastMessageTime: now - (MAX_RECEIPT_TTL_MS / 2)
      }
    };
    fs.writeFileSync(filePath, JSON.stringify(seed), 'utf8');

    const apiStore = createUserStateStore({ filePath, autoSave: false, clock: () => now });
    const apiLoad = apiStore.loadFromDisk({ role: 'api' });
    assert.equal(apiLoad.purgedCount, 0);
    assert.equal(apiStore.get('573001111111@c.us').state, 'waiting_human');

    const workerStore = createUserStateStore({ filePath, autoSave: false, clock: () => now });
    const workerLoad = workerStore.loadFromDisk({ role: 'worker' });
    assert.equal(workerLoad.purgedCount, 2);
    assert.equal(workerLoad.remainingPending, 1);
    assert.equal(workerStore.get('573001111111@c.us').state, 'resolved');
    assert.equal('isRenewal' in workerStore.get('573001111111@c.us'), false);
    assert.equal(workerStore.get('573002222222@c.us').state, 'resolved');
    assert.equal(workerStore.get('573003333333@c.us').state, 'waiting_human');

    workerStore.set('573004444444@c.us', { state: 'bot_active', nombre: 'Persistido' });
    await workerStore.flushToDisk();
    const persisted = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal(persisted['573004444444@c.us'].nombre, 'Persistido');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('UserStateStore: findKeysForPhone resuelve claves canónicas y variantes', () => {
  const store = createUserStateStore({ autoSave: false });
  store.set('573112223344@c.us', { state: 'bot_active', realPhone: '573112223344' });
  const keys = store.findKeysForPhone('3112223344');
  assert.deepEqual(keys, ['573112223344@c.us']);
  const missing = store.findKeysForPhone('3998887766');
  assert.deepEqual(missing, ['573998887766@c.us']);
});

test('index.js delega persistencia y findUserStateKeys en services/userStateStore', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'index.js'), 'utf8');
  assert.ok(src.includes('./services/userStateStore'), 'index.js debe importar ./services/userStateStore');
  assert.match(src, /function findUserStateKeys\(phone\)\s*\{\s*return userStates\.findKeysForPhone\(phone\);/);
});

// --- 13. paymentReceiptFlowService: unificación de los 2 bloques de validación ---
test('classifyReceiptDestination: identifica auto, manual, inválida, QR y DaviPlata sin llave', () => {
  const autoKey = paymentReceiptFlow.classifyReceiptDestination({
    destinationKey: '0087387259',
    bank: 'Nequi',
    amount: 18000
  });
  assert.equal(autoKey.isAutoKey, true);
  assert.equal(autoKey.isAutoValidate, true);
  assert.equal(autoKey.isFastAutoPayment, true);
  assert.equal(autoKey.isInvalidKey, false);

  const manualKey = paymentReceiptFlow.classifyReceiptDestination({
    destinationKey: '311 858 7974',
    bank: 'Nequi',
    amount: 18000
  });
  assert.equal(manualKey.isManualKey, true);
  assert.equal(manualKey.isAutoValidate, false);
  assert.equal(manualKey.isInvalidKey, false);

  const foreignKey = paymentReceiptFlow.classifyReceiptDestination({
    destinationKey: '999888777',
    amount: 18000
  });
  assert.equal(foreignKey.isInvalidKey, true);
  assert.equal(foreignKey.isAutoValidate, false);

  const qr = paymentReceiptFlow.classifyReceiptDestination({
    destinationKey: null,
    destinationName: 'Comercio SHEERIT SAS',
    amount: 14000
  });
  assert.equal(qr.isQrMatch, true);
  assert.equal(qr.isAutoValidate, true);
  assert.equal(qr.isFastAutoPayment, true);

  const keyless = paymentReceiptFlow.classifyReceiptDestination({
    destinationKey: null,
    destinationName: null,
    amount: 14000
  });
  assert.equal(keyless.isKeylessGmailCandidate, true);
  assert.equal(keyless.isAutoValidate, true);
});

test('classifyNonReceiptImage: clasifica ocrError, código, pre-transferencia y genérico', () => {
  assert.equal(paymentReceiptFlow.classifyNonReceiptImage({ ocrError: true }).shouldEscalateManual, true);
  assert.equal(paymentReceiptFlow.classifyNonReceiptImage({ isCodeScreen: true }).rejectCategory, 'code_screen');
  assert.equal(
    paymentReceiptFlow.classifyNonReceiptImage({ extractedDetails: 'Pantalla previa con botón transferir plata' }).rejectCategory,
    'pre_transfer'
  );
  assert.equal(paymentReceiptFlow.classifyNonReceiptImage({ extractedDetails: 'Foto de mascota' }).rejectCategory, 'generic_non_receipt');
});

test('buildGmailSearchMeta: extrae remitente y prioriza referencia validada', () => {
  const meta = paymentReceiptFlow.buildGmailSearchMeta({
    check: {
      bank: 'Bancolombia',
      transactionReference: 'REF-OCR',
      receiptDate: '2026-12-25',
      extractedDetails: 'Pago exitoso, remitente Juan Perez, valor 18000'
    },
    receiptCheck: { ref: 'REF-CLEAN', receiptDateISO: '2026-12-26' }
  });
  assert.equal(meta.payerName, 'Juan Perez');
  assert.equal(meta.reference, 'REF-CLEAN');
  assert.equal(meta.receiptDateISO, '2026-12-26');
  assert.equal(meta.bank, 'Bancolombia');
});

test('findGmailMatchWithRetry: usa 240m mismo día, reintenta Bre-V/QR, no reintenta manual y usa acumulado', async () => {
  const fixedNow = new Date('2026-12-26T20:00:00Z').getTime();

  // Bre-V mismo día: falla intento 1, acierta intento 2 tras reintento
  let calls = 0;
  let slept = 0;
  const seenTolerances = [];
  const resRetry = await paymentReceiptFlow.findGmailMatchWithRetry({
    findMatchingPayment: async (amt, tol) => {
      calls++;
      seenTolerances.push(tol);
      if (calls === 1) return null;
      return { id: 'gm-2', amount: amt };
    },
    currentAmount: 14000,
    userId: '573246329951@c.us',
    check: { destinationKey: '0087387259', bank: 'Nu' },
    gmailSearchOpts: { receiptDateISO: '2026-12-26' },
    retryDelayMs: 8000,
    sleepFn: async (ms) => { slept += ms; },
    now: fixedNow
  });
  assert.equal(resRetry.toleranceMinutes, 240);
  assert.equal(seenTolerances[0], 240);
  assert.equal(resRetry.retried, true);
  assert.equal(slept, 8000);
  assert.equal(resRetry.match.id, 'gm-2');

  // Banco manual sin Bre-V/QR: NO debe dormir ni reintentar
  let manualSlept = 0;
  const resManual = await paymentReceiptFlow.findGmailMatchWithRetry({
    findMatchingPayment: async () => null,
    currentAmount: 14000,
    userId: '573001112233@c.us',
    check: { destinationKey: '3118587974', bank: 'Otro' },
    gmailSearchOpts: { receiptDateISO: '2026-12-25' },
    retryDelayMs: 8000,
    sleepFn: async (ms) => { manualSlept += ms; },
    now: fixedNow
  });
  assert.equal(resManual.toleranceMinutes, 180);
  assert.equal(resManual.retried, false);
  assert.equal(manualSlept, 0);

  // Fallback a totalPaidSoFar cuando hay abono previo
  const resAcc = await paymentReceiptFlow.findGmailMatchWithRetry({
    findMatchingPayment: async (amt) => (amt === 18000 ? { id: 'gm-acc', amount: amt } : null),
    currentAmount: 8000,
    previousPaid: 10000,
    totalPaidSoFar: 18000,
    userId: '573001112233@c.us',
    check: { destinationKey: '0087387259', bank: 'Nequi' },
    gmailSearchOpts: { receiptDateISO: '2026-12-26' },
    retryDelayMs: 0,
    now: fixedNow
  });
  assert.equal(resAcc.match.id, 'gm-acc');
});

test('buildShortPaymentState y hasStandardNetflixItem funcionan correctamente', () => {
  const now = 1798300000000;
  const st = paymentReceiptFlow.buildShortPaymentState({
    stateData: { nombre: 'Cliente' },
    totalPaidSoFar: 10000,
    rawAmount: 10000,
    check: { bank: 'Nequi', transactionReference: 'R1' },
    now
  });
  assert.equal(st.state, 'awaiting_payment_confirmation');
  assert.equal(st.checkAmount, 10000);
  assert.equal(st.lastUnmatchedReceipt.amount, 10000);
  assert.equal(st.lastUnmatchedReceipt.reference, 'R1');

  assert.equal(paymentReceiptFlow.hasStandardNetflixItem([{ Streaming: 'Netflix Estándar' }]), true);
  assert.equal(paymentReceiptFlow.hasStandardNetflixItem([{ Streaming: 'Netflix Extra' }]), false);
  assert.equal(paymentReceiptFlow.hasStandardNetflixItem([{ name: 'Disney+' }]), false);
});

// --- 14. routes/adminChatRoutes.js: registro de las 10 rutas y ejecución básica ---
test('registerAdminChatRoutes registra las 10 rutas /api/admin/chat-* y valida auth/caché en avatar', async () => {
  const routes = [];
  const mockApp = {
    get: (routePath, ...handlers) => routes.push({ method: 'GET', path: routePath, handler: handlers[handlers.length - 1] }),
    post: (routePath, ...handlers) => routes.push({ method: 'POST', path: routePath, handler: handlers[handlers.length - 1] })
  };
  let picCalls = 0;
  const mockClient = {
    info: { wid: { _serialized: '573118587974@c.us' } },
    getProfilePicUrl: async () => {
      picCalls++;
      return 'https://pps.whatsapp.net/avatar-test.jpg';
    }
  };

  registerAdminChatRoutes(mockApp, {
    getClient: () => mockClient,
    userStates: createUserStateStore({ autoSave: false }),
    saveUserStates: () => {},
    resolveJidForPhone: async (p) => `${String(p).replace(/\D/g, '')}@c.us`,
    resolveClaimedTimestamp: () => Date.now()
  });

  const expected = [
    'GET /api/admin/chat-messages',
    'GET /api/admin/chat-avatar',
    'POST /api/admin/chat-messages/sync',
    'POST /api/admin/chat-messages/send',
    'POST /api/admin/chat-messages/send-media',
    'POST /api/admin/chat-messages/send-audio',
    'POST /api/admin/chat-messages/delete',
    'POST /api/admin/chat-messages/react',
    'POST /api/admin/chat-messages/edit',
    'POST /api/admin/chat-messages/improve'
  ];
  const registered = routes.map(r => `${r.method} ${r.path}`);
  for (const exp of expected) {
    assert.ok(registered.includes(exp), `Falta ruta registrada: ${exp}`);
  }

  // Verificar que /api/admin/chat-avatar exige autenticación
  const avatarRoute = routes.find(r => r.path === '/api/admin/chat-avatar');
  let statusCode = 200;
  let jsonBody = null;
  const makeRes = () => ({
    status(code) { statusCode = code; return this; },
    json(body) { jsonBody = body; return this; }
  });

  await avatarRoute.handler({ query: { phone: '573001234567' }, headers: {}, body: {} }, makeRes());
  assert.equal(statusCode, 401);
  assert.equal(jsonBody.success, false);

  // Con header de admin configurado temporalmente, debe obtener y cachear URL
  const { createAdminToken } = require('../middleware/requireAdminAuth');
  const prevSecret = process.env.ADMIN_JWT_SECRET;
  let token = null;
  try {
    token = typeof createAdminToken === 'function' ? createAdminToken({ email: 'test@sheerit.co', role: 'admin' }) : null;
  } catch (_) {}
  if (token) {
    statusCode = 200;
    await avatarRoute.handler({ query: { phone: '573001234567' }, headers: { authorization: `Bearer ${token}` }, body: {} }, makeRes());
    assert.equal(statusCode, 200);
    assert.equal(jsonBody.url, 'https://pps.whatsapp.net/avatar-test.jpg');
    assert.equal(picCalls, 1);

    await avatarRoute.handler({ query: { phone: '573001234567' }, headers: { authorization: `Bearer ${token}` }, body: {} }, makeRes());
    assert.equal(jsonBody.cached, true);
    assert.equal(picCalls, 1);
  }
  if (prevSecret !== undefined) process.env.ADMIN_JWT_SECRET = prevSecret;
});

test('guardias estáticos: index.js delega en paymentReceiptFlowService y adminChatRoutes', () => {
  const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'index.js'), 'utf8');
  assert.ok(indexSrc.includes('./services/paymentReceiptFlowService'), 'index.js debe importar paymentReceiptFlowService');
  assert.ok(indexSrc.includes('./routes/adminChatRoutes'), 'index.js debe importar adminChatRoutes');
  assert.equal(indexSrc.includes("app.get('/api/admin/chat-messages'"), false);
  assert.equal(indexSrc.includes("app.post('/api/admin/chat-messages/send'"), false);

  const routesSrc = fs.readFileSync(path.join(ROOT_DIR, 'routes', 'adminChatRoutes.js'), 'utf8');
  assert.ok(routesSrc.includes('paymentDecisionService'), 'adminChatRoutes.js debe usar paymentDecisionService');
  assert.ok(routesSrc.includes("path.resolve(__dirname, '..')"), 'adminChatRoutes.js debe resolver uploads/media desde ROOT_DIR');
});

// --- 15. Bugs SaaS #34, #35 y #36 (Kromex /mi-bot) ---
test('saasBotManager (#34/#35/#36): canoniza @lid en sync, backfill pasivo de ciphertext y entrega parcial PTT', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'services', 'saasBotManager.js'), 'utf8');
  // #34: syncMissedTenantMessages debe resolver @lid -> @c.us y buscar por ambas claves
  assert.ok(src.includes('const customerJid = await resolveCanonicalChatJid(id, client, rawCustomerJid)'), 'syncMissedTenantMessages debe canonizar @lid');
  assert.ok(src.includes('customer_jid IN (?, ?)'), 'syncMissedTenantMessages debe deduplicar contra @lid y @c.us');
  assert.ok(src.includes('Entrante @lid sin teléfono visible'), 'handleIncomingTenantMessage debe loggear @lid sin teléfono');
  // #35: ciphertext debe programar backfill pasivo sin reactivar bienvenida
  assert.ok(src.includes('function scheduleCiphertextBackfill'), 'Debe existir scheduleCiphertextBackfill');
  assert.ok(src.includes('recoveredFromCiphertext: true'), 'Backfill ciphertext debe marcar origen pasivo');
  // #36: timeout PTT verifica entrega previa y flujo automático marca partial cuando falla audio
  assert.ok(src.includes('function findRecentlyDeliveredAudio'), 'Debe existir findRecentlyDeliveredAudio');
  assert.ok(src.includes("decisionMeta.deliveryStatus = 'partial'"), 'Debe marcar deliveryStatus partial al fallar audio');
  assert.ok(src.includes("sentType = audioFailed ? 'partial' : 'flow'"), 'No debe sobrescribir fallo de audio como flow completo');

  const loggerSrc = fs.readFileSync(path.join(ROOT_DIR, 'messageLogger.js'), 'utf8');
  assert.ok(loggerSrc.includes('GREATEST(COALESCE(last_message_time'), 'messageLogger.js debe preservar orden cronológico real');
});

// --- 16. Bugs SaaS #37, #38 y #39 (Kromex /mi-bot) ---
test('saasBotManager (#37/#38/#39): hidrata historial, bloquea bienvenida repetida, descarta obsoletas y preserva timestamp real', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'services', 'saasBotManager.js'), 'utf8');
  assert.ok(src.includes('async function loadHydratedChatContext'), 'Debe hidratar historial persistente desde MariaDB');
  const decSrc = fs.readFileSync(path.join(ROOT_DIR, 'services', 'saasDecisionService.js'), 'utf8');
  assert.ok(decSrc.includes('function isWelcomeAudio'), 'Debe existir isWelcomeAudio en saasDecisionService');
  assert.ok(src.includes('filterPickedAudios('), 'Debe delegar filtrado de bienvenida/repetición en filterPickedAudios');
  assert.ok(src.includes('function hasNewerIncomingMessage'), 'Debe verificar mensajes nuevos antes de enviar');
  assert.ok(src.includes('chatBatchVersions'), 'Debe versionar lotes entrantes para descartar respuestas obsoletas');
  assert.ok(src.includes('earliestArrivalMs ? { createdAt: earliestArrivalMs } : null'), 'Debe guardar timestamp real de WhatsApp en Chats en Vivo');
});

// --- 17. Strangler Fig: routes/adminTicketRoutes.js ---
test('registerAdminTicketRoutes registra las 11 rutas de tickets/métricas y desacopla index.js', () => {
  const { registerAdminTicketRoutes } = require('../routes/adminTicketRoutes');
  const routes = [];
  const mockApp = {
    get: (p) => routes.push(`GET ${p}`),
    post: (p) => routes.push(`POST ${p}`),
    all: (p) => routes.push(`ALL ${p}`)
  };
  registerAdminTicketRoutes(mockApp, {
    getClient: () => null,
    userStates: createUserStateStore({ autoSave: false }),
    saveUserStates: () => {},
    findUserStateKeys: () => [],
    resolveClaimedTimestamp: () => Date.now(),
    isAdminAuthorized: () => false
  });
  const expected = [
    'GET /api/admin/tickets',
    'POST /api/admin/tickets/claim',
    'POST /api/admin/tickets/update-mode',
    'POST /api/admin/tickets/update-state',
    'POST /api/admin/tickets/release',
    'POST /api/admin/tickets/force-bot-reply',
    'POST /api/admin/tickets/resolve',
    'GET /api/admin/metrics/agent-performance',
    'POST /api/admin/tickets/archive',
    'POST /api/admin/tickets/create',
    'GET /api/admin/tickets/metrics'
  ];
  for (const exp of expected) {
    assert.ok(routes.includes(exp), `Falta ruta registrada en adminTicketRoutes: ${exp}`);
  }

  const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'index.js'), 'utf8');
  assert.ok(indexSrc.includes('./routes/adminTicketRoutes'), 'index.js debe importar adminTicketRoutes');
  assert.equal(indexSrc.includes("app.get('/api/admin/tickets'"), false);
  assert.equal(indexSrc.includes("app.post('/api/admin/tickets/resolve'"), false);
  assert.equal(indexSrc.includes("app.get('/api/admin/tickets/metrics'"), false);
});

// --- 18. Endurecimiento SaaS: internal_diagnosis, pausas persistentes y logs LLM ---
test('saasBotManager: separa internal_diagnosis, persiste pausas en MariaDB y loggea status Gemini', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'services', 'saasBotManager.js'), 'utf8');
  assert.ok(src.includes('internal_diagnosis TEXT NULL'), 'Debe existir columna internal_diagnosis en saas_bot_bug_tickets');
  const btSrc = fs.readFileSync(path.join(ROOT_DIR, 'services', 'saasBugTicketService.js'), 'utf8');
  assert.ok(btSrc.includes("CASE WHEN admin_notes LIKE '[Auto-diagnóstico CLI]%' THEN NULL ELSE admin_notes END"), 'listSaasBugTickets debe ocultar diagnóstico CLI crudo al tenant');
  assert.ok(btSrc.includes('SET internal_diagnosis = ?'), 'Auto-diagnóstico CLI debe guardarse en internal_diagnosis y no en admin_notes');
  assert.ok(src.includes('CREATE TABLE IF NOT EXISTS saas_bot_chat_pauses'), 'Debe existir tabla saas_bot_chat_pauses');
  assert.ok(src.includes('async function persistChatPauseState'), 'setChatPauseState debe persistir en MariaDB');
  assert.ok(src.includes('async function hydrateChatPausesFromDb'), 'Debe restaurar pausas/handoffs al iniciar');
  assert.ok(src.includes('Gemini (${model}) HTTP ${res.status}'), 'Debe loggear status HTTP cuando Gemini falla');
  const decSrc = fs.readFileSync(path.join(ROOT_DIR, 'services', 'saasDecisionService.js'), 'utf8');
  assert.ok(decSrc.includes('replace(/,\\s*([}\\]])/g'), 'safeParseLlmJson debe tolerar comas finales inválidas');
  assert.ok(src.includes('buildSimChatFacts(effectiveHistory, activeAudios)'), 'simulateTenantChatTurn debe usar buildSimChatFacts');
});

// --- 19. Strangler Fig: routes/boldRoutes.js ---
test('registerBoldRoutes registra las 3 rutas /api/bold/* y desacopla index.js', () => {
  const { registerBoldRoutes } = require('../routes/boldRoutes');
  const routes = [];
  const mockApp = {
    get: (p) => routes.push(`GET ${p}`),
    post: (p) => routes.push(`POST ${p}`),
    all: (p) => routes.push(`ALL ${p}`)
  };
  registerBoldRoutes(mockApp, {
    getClient: () => null,
    userStates: createUserStateStore({ autoSave: false })
  });
  for (const exp of [
    'POST /api/bold/generate-token',
    'POST /api/bold/webhook',
    'GET /api/bold/check-status/:orderId'
  ]) {
    assert.ok(routes.includes(exp), `Falta ruta registrada en boldRoutes: ${exp}`);
  }
  const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'index.js'), 'utf8');
  assert.ok(indexSrc.includes('./routes/boldRoutes'), 'index.js debe importar boldRoutes');
  assert.equal(indexSrc.includes("app.post('/api/bold/webhook'"), false);
  assert.equal(indexSrc.includes("app.post('/api/bold/generate-token'"), false);
  const boldSrc = fs.readFileSync(path.join(ROOT_DIR, 'routes', 'boldRoutes.js'), 'utf8');
  assert.equal(/(?<![.\w$])client(?![\w$])/.test(boldSrc.replace(/\/\/.*$/gm, '')), false, 'boldRoutes.js no debe tener referencias sueltas a client');
});

// --- 20. Strangler Fig: routes/webSalesAndStoresRoutes.js + services/saasDecisionService.js ---
test('registerWebSalesAndStoresRoutes registra las 7 rutas web-sales y public/stores y desacopla index.js', () => {
  const { registerWebSalesAndStoresRoutes } = require('../routes/webSalesAndStoresRoutes');
  const routes = [];
  const mockApp = {
    get: (p) => routes.push(`GET ${p}`),
    post: (p) => routes.push(`POST ${p}`),
    put: (p) => routes.push(`PUT ${p}`)
  };
  registerWebSalesAndStoresRoutes(mockApp, { approveBoldOrder: async () => ({ success: true }) });
  for (const exp of [
    'GET /api/admin/web-sales/pending',
    'GET /api/admin/web-sales/approved',
    'POST /api/admin/web-sales/pending/approve',
    'POST /api/admin/web-sales/pending/delete',
    'POST /api/public/stores',
    'GET /api/public/stores/:slug',
    'PUT /api/public/stores/:slug/products'
  ]) {
    assert.ok(routes.includes(exp), `Falta ruta en webSalesAndStoresRoutes: ${exp}`);
  }
  const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'index.js'), 'utf8');
  assert.ok(indexSrc.includes('./routes/webSalesAndStoresRoutes'), 'index.js debe importar webSalesAndStoresRoutes');
  assert.equal(indexSrc.includes("app.get('/api/admin/web-sales/pending'"), false);
  assert.equal(indexSrc.includes("app.post('/api/public/stores'"), false);
});

test('saasDecisionService: pruebas unitarias reales de JSON, bienvenida, repetición y chatFacts', () => {
  const {
    isWelcomeAudio,
    userExplicitlyAsksToRepeat,
    safeParseLlmJson,
    buildSimChatFacts,
    filterPickedAudios
  } = require('../services/saasDecisionService');

  assert.equal(isWelcomeAudio({ title: 'Bienvenida clientes nuevos', trigger_description: '' }), true);
  assert.equal(isWelcomeAudio({ title: 'Cotización 3 unidades', trigger_description: 'Cuando pide precios' }), false);
  // #39 seguimiento Johann: referencias negadas o de seguimiento NO deben clasificarse como bienvenida
  assert.equal(isWelcomeAudio({ title: 'Explicación precios', trigger_description: 'Usar sin bienvenida si el cliente ya escribió' }), false);
  assert.equal(isWelcomeAudio({ title: 'Seguimiento oferta', trigger_description: 'Enviar tras la bienvenida cuando pide precio' }), false);
  assert.equal(isWelcomeAudio({ title: 'Cierre pago', trigger_description: 'Después de la bienvenida y cotización' }), false);
  assert.equal(isWelcomeAudio({ title: 'Info producto', trigger_description: 'No repetir bienvenida en este paso' }), false);
  const bmSrc = fs.readFileSync(path.join(ROOT_DIR, 'services', 'saasBotManager.js'), 'utf8');
  assert.ok(bmSrc.includes('function scheduleIncomingBackfillAfterManual'), '#35 seguimiento: debe recuperar entrantes tras respuesta manual');
  assert.equal(userExplicitlyAsksToRepeat('me puedes repetir el audio porfa?'), true);
  assert.equal(userExplicitlyAsksToRepeat('quiero comprar 3'), false);

  assert.deepEqual(safeParseLlmJson('```json\n{"mode":"audio","audio_ids":[1,2,],}\n```'), { mode: 'audio', audio_ids: [1, 2] });
  assert.equal(safeParseLlmJson('texto sin json'), null);

  const audios = [
    { id: 1, title: 'Saludo inicial', trigger_description: 'Primer contacto' },
    { id: 2, title: 'Oferta Combo 3', trigger_description: 'Cotización combo' },
    { id: 3, title: 'Datos de envío', trigger_description: 'Solicitar datos' }
  ];
  const facts = buildSimChatFacts(
    [{ role: 'user', content: 'hola' }, { role: 'assistant', content: 'Enviado audio ID 2 (Oferta Combo 3)' }],
    audios
  );
  assert.equal(facts.hasPriorOutbound, true);
  assert.equal(facts.sentAudioIds.has(2), true);

  // Bloquea bienvenida (#1) y oferta repetida (#2), deja pasar datos de envío (#3)
  const filtered = filterPickedAudios({ pickedAudios: audios, chatFacts: facts, incomingText: 'dale lo quiero' });
  assert.deepEqual(filtered.map(a => a.id), [3]);

  // Si el cliente pide explícitamente repetir, permite todos
  const repeated = filterPickedAudios({ pickedAudios: audios, chatFacts: facts, incomingText: 'reenvía de nuevo' });
  assert.deepEqual(repeated.map(a => a.id), [1, 2, 3]);
});

// --- 21. Strangler Fig: routes/whatsappControlRoutes.js ---
test('registerWhatsappControlRoutes registra las 10 rutas /api/whatsapp/* y desacopla index.js', () => {
  const { registerWhatsappControlRoutes } = require('../routes/whatsappControlRoutes');
  const routes = [];
  const mockApp = {
    get: (p) => routes.push(`GET ${p}`),
    post: (p) => routes.push(`POST ${p}`),
    all: (p) => routes.push(`ALL ${p}`)
  };
  registerWhatsappControlRoutes(mockApp, {
    getClient: () => null,
    isAdminAuthorized: () => false,
    getCurrentWhatsappStatus: () => 'INITIALIZING',
    setCurrentWhatsappStatus: () => {},
    getLatestQrCode: () => null,
    setLatestQrCode: () => {},
    getLatestQrDataUrl: () => null,
    getLatestPairingCode: () => null,
    setLatestPairingCode: () => {},
    addSseClient: () => {},
    removeSseClient: () => {},
    broadcastSseEvent: () => {},
    getSessionBackupRoot: () => '/tmp',
    getExplicitLogoutFlag: () => '/tmp/logout.flag',
    userStates: createUserStateStore({ autoSave: false })
  });
  for (const exp of [
    'GET /api/whatsapp/status',
    'GET /api/whatsapp/debug',
    'GET /api/whatsapp/screenshot',
    'POST /api/whatsapp/sync',
    'GET /api/whatsapp/status-stream',
    'POST /api/whatsapp/request-pairing-code',
    'POST /api/whatsapp/restart',
    'POST /api/whatsapp/reset-session'
  ]) {
    assert.ok(routes.includes(exp), `Falta ruta en whatsappControlRoutes: ${exp}`);
  }
  assert.equal(routes.includes('POST /api/whatsapp/eval'), false, '/api/whatsapp/eval debe permanecer removido');
  assert.equal(routes.includes('POST /api/whatsapp/node-eval'), false, '/api/whatsapp/node-eval debe permanecer removido');
  const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'index.js'), 'utf8');
  assert.ok(indexSrc.includes('./routes/whatsappControlRoutes'), 'index.js debe importar whatsappControlRoutes');
  assert.equal(indexSrc.includes("app.get('/api/whatsapp/status'"), false);
  assert.equal(indexSrc.includes("app.post('/api/whatsapp/reset-session'"), false);
});

// --- 22. Strangler Fig: routes/netflixVerifyRoutes.js + routes/systemAndOpsRoutes.js ---
test('registerNetflixVerifyRoutes y registerSystemAndOpsRoutes registran sus 6 rutas y desacoplan index.js', () => {
  const { registerNetflixVerifyRoutes } = require('../routes/netflixVerifyRoutes');
  const { registerSystemAndOpsRoutes } = require('../routes/systemAndOpsRoutes');
  const routes = [];
  const mockApp = {
    get: (p) => routes.push(`GET ${p}`),
    post: (p) => routes.push(`POST ${p}`)
  };
  registerNetflixVerifyRoutes(mockApp, { getClient: () => null });
  registerSystemAndOpsRoutes(mockApp, {
    getClient: () => null,
    getCurrentWhatsappStatus: () => 'INITIALIZING',
    getLatestQrCode: () => null,
    isAdminAuthorized: () => false,
    userStates: createUserStateStore({ autoSave: false }),
    saveUserStates: () => {}
  });
  for (const exp of [
    'POST /api/netflix/verify',
    'GET /api/admin/system-health',
    'GET /api/admin/baileys-310/status',
    'GET /api/admin/baileys-310/qr',
    'POST /internal/baileys-310/mark-ticket',
    'POST /api/admin/onedrive/renew'
  ]) {
    assert.ok(routes.includes(exp), `Falta ruta registrada: ${exp}`);
  }
  const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'index.js'), 'utf8');
  assert.ok(indexSrc.includes('./routes/netflixVerifyRoutes'));
  assert.ok(indexSrc.includes('./routes/systemAndOpsRoutes'));
  assert.equal(indexSrc.includes("app.post('/api/netflix/verify'"), false);
  assert.equal(indexSrc.includes("app.get('/api/admin/system-health'"), false);
});

// --- 23. Strangler Fig: messageClassificationService + publicCatalogAndMusicRoutes ---
test('messageClassificationService: pruebas unitarias de pagos explícitos y preguntas de asesor', () => {
  const { isExplicitPaymentMessage, isAdvisorAwaitingReplyQuestion } = require('../services/messageClassificationService');
  assert.equal(isExplicitPaymentMessage('ya hice el pago por nequi'), true);
  assert.equal(isExplicitPaymentMessage('ya pagué pero necesito el código 2fa'), false);
  assert.equal(isExplicitPaymentMessage('hola quiero info'), false);
  assert.equal(isAdvisorAwaitingReplyQuestion('¿Ya te llegó el enlace?'), true);
  assert.equal(isAdvisorAwaitingReplyQuestion('me confirmas si ya pudiste entrar'), true);
  assert.equal(isAdvisorAwaitingReplyQuestion('listo ya quedó'), false);
});

test('registerPublicCatalogAndMusicRoutes registra recommended-combo y no expone /api/music/*', () => {
  const { registerPublicCatalogAndMusicRoutes } = require('../routes/publicCatalogAndMusicRoutes');
  const routes = [];
  const mockApp = {
    get: (p) => routes.push(`GET ${p}`),
    all: (p) => routes.push(`ALL ${p}`)
  };
  registerPublicCatalogAndMusicRoutes(mockApp);
  assert.deepEqual(routes, ['GET /api/public/recommended-combo']);
  const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'index.js'), 'utf8');
  assert.ok(indexSrc.includes('./routes/publicCatalogAndMusicRoutes'));
  assert.ok(indexSrc.includes('./services/messageClassificationService'));
  assert.equal(indexSrc.includes("app.get('/api/music/play'"), false);
  assert.equal(indexSrc.includes("app.get('/api/public/recommended-combo'"), false);
});

// --- 24. Strangler Fig: services/accountVerificationService.js ---
test('accountVerificationService exporta processAccountVerificationCode y desacopla index.js', () => {
  const svc = require('../services/accountVerificationService');
  assert.equal(typeof svc.processAccountVerificationCode, 'function');
  const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'index.js'), 'utf8');
  assert.ok(indexSrc.includes('./services/accountVerificationService'));
  assert.equal(indexSrc.includes('async function processAccountVerificationCode('), false);
});

// --- 25. Strangler Fig: services/paymentConfirmationHandler.js ---
test('paymentConfirmationHandler exporta factory limpia y desacopla index.js', () => {
  const { createPaymentConfirmationHandler } = require('../services/paymentConfirmationHandler');
  const handler = createPaymentConfirmationHandler({
    getClient: () => null,
    userStates: createUserStateStore({ autoSave: false }),
    GROUP_ID: '120363102144405222@g.us'
  });
  assert.equal(typeof handler.handleAwaitingPaymentConfirmation, 'function');
  const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'index.js'), 'utf8');
  assert.ok(indexSrc.includes('./services/paymentConfirmationHandler'));
  assert.equal(indexSrc.includes('async function handleAwaitingPaymentConfirmation('), false);
  const src = fs.readFileSync(path.join(ROOT_DIR, 'services', 'paymentConfirmationHandler.js'), 'utf8');
  assert.equal(/(?<![.\w$])client(?![\w$:])/.test(src.replace(/\/\/.*$/gm, '')), false, 'paymentConfirmationHandler no debe tener referencias sueltas a client');
});

// --- 26. Strangler Fig: services/menuAndPaymentFlowHandlers.js ---
test('menuAndPaymentFlowHandlers exporta los 4 handlers y desacopla index.js', () => {
  const { createMenuAndPaymentFlowHandlers } = require('../services/menuAndPaymentFlowHandlers');
  const h = createMenuAndPaymentFlowHandlers({
    getClient: () => null,
    userStates: createUserStateStore({ autoSave: false }),
    GROUP_ID: '120363102144405222@g.us'
  });
  for (const fn of ['handleMainMenuSelection', 'handleRenewalModification', 'handleAwaitingPaymentMethod', 'processPaymentSelection']) {
    assert.equal(typeof h[fn], 'function', `Falta handler exportado: ${fn}`);
  }
  const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'index.js'), 'utf8');
  assert.ok(indexSrc.includes('./services/menuAndPaymentFlowHandlers'));
  assert.equal(indexSrc.includes('async function handleMainMenuSelection('), false);
  assert.equal(indexSrc.includes('async function handleRenewalModification('), false);
  assert.equal(indexSrc.includes('async function handleAwaitingPaymentMethod('), false);
  assert.equal(indexSrc.includes('async function processPaymentSelection('), false);
  const src = fs.readFileSync(path.join(ROOT_DIR, 'services', 'menuAndPaymentFlowHandlers.js'), 'utf8');
  assert.equal(/(?<![.\w$])client(?![\w$:])/.test(src.replace(/\/\/.*$/gm, '')), false, 'menuAndPaymentFlowHandlers no debe tener referencias sueltas a client');
});

// --- 27. Strangler Fig: fallbackEscalationService + aiTicketClassificationService ---
test('fallbackEscalationService y aiTicketClassificationService exportan factories limpias y desacoplan index.js', () => {
  const { createFallbackEscalationHandler } = require('../services/fallbackEscalationService');
  const { createAiTicketClassifier } = require('../services/aiTicketClassificationService');
  const fb = createFallbackEscalationHandler({ getClient: () => null, userStates: createUserStateStore({ autoSave: false }), GROUP_ID: '120363102144405222@g.us' });
  const ai = createAiTicketClassifier({ getClient: () => null, userStates: createUserStateStore({ autoSave: false }) });
  assert.equal(typeof fb.processFallbackWithEscalation, 'function');
  assert.equal(typeof ai.updateAiTicketsClassification, 'function');
  const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'index.js'), 'utf8');
  assert.ok(indexSrc.includes('./services/fallbackEscalationService'));
  assert.ok(indexSrc.includes('./services/aiTicketClassificationService'));
  assert.equal(indexSrc.includes('async function processFallbackWithEscalation('), false);
  assert.equal(indexSrc.includes('async function updateAiTicketsClassification('), false);
});

// --- 28. Strangler Fig: jidResolutionService + supportQueueService ---
test('supportQueueService: filtra respuestas vacías/emoji, omite tardías y descarta lotes vacíos', async () => {
  const { createSupportQueueService } = require('../services/supportQueueService');
  const { createJidResolver } = require('../services/jidResolutionService');
  const sent = [];
  const processed = [];
  const queues = new Map();
  const svc = createSupportQueueService({
    messageQueues: queues,
    processIncomingMessage: async (batch) => processed.push(batch),
    safeSendOverride: async (_m, content, uid) => { sent.push({ uid, content }); return true; }
  });

  // Omitir vacío / solo emoji
  assert.equal(await svc.safeReply({}, '🤖👍 ', '573001112233@c.us'), null);
  assert.equal(sent.length, 0);

  // Omitir tardía si hay mensaje nuevo en cola
  queues.set('573001112233@c.us', { messages: [{ body: 'otro' }] });
  assert.equal(await svc.safeReply({}, 'Respuesta vieja', '573001112233@c.us'), null);
  assert.equal(sent.length, 0);

  // Enviar cuando cola está limpia
  queues.delete('573001112233@c.us');
  assert.equal(await svc.safeReply({}, 'Hola mundo', '573001112233@c.us'), true);
  assert.equal(sent.length, 1);

  // Descartar lote sin contenido accionable
  await svc.addToGlobalProcessingQueue('573001112233@c.us', [{ type: 'e2e_notification', body: '' }]);
  assert.equal(svc.getQueueLength(), 0);
  assert.equal(processed.length, 0);

  const resolver = createJidResolver({ getClient: () => null, userStates: createUserStateStore({ autoSave: false }) });
  assert.equal(typeof resolver.resolveJidForPhone, 'function');

  const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'index.js'), 'utf8');
  assert.ok(indexSrc.includes('./services/jidResolutionService'));
  assert.ok(indexSrc.includes('./services/supportQueueService'));
});

// --- 29. Strangler Fig: saasBugTicketService + miscPublicAndAdminRoutes (0 rutas inline en index.js!) ---
test('saasBugTicketService y miscPublicAndAdminRoutes dejan 0 rutas inline en index.js', () => {
  const { createSaasBugTicketService } = require('../services/saasBugTicketService');
  const { registerMiscPublicAndAdminRoutes } = require('../routes/miscPublicAndAdminRoutes');
  const bt = createSaasBugTicketService({ ensureSaasBotTables: async () => {}, getTenantById: async () => null, ERRORS_BOT_GROUP_ID: 'g@g.us' });
  for (const fn of ['createSaasBugTicket', 'attachCommentsToBugTickets', 'listSaasBugTickets', 'addSaasBugTicketComment', 'updateSaasBugTicketStatus']) {
    assert.equal(typeof bt[fn], 'function', `Falta ${fn} en saasBugTicketService`);
  }
  const routes = [];
  registerMiscPublicAndAdminRoutes({ get: (p) => routes.push(`GET ${p}`) });
  assert.deepEqual(routes, ['GET /', 'GET /api/admin/clients', 'GET /l/:code']);

  const indexSrc = fs.readFileSync(path.join(ROOT_DIR, 'index.js'), 'utf8');
  const inlineRoutes = indexSrc.match(/^\s*app\.(get|post|put|delete|patch|all)\(/gm) || [];
  assert.equal(inlineRoutes.length, 0, `Aún quedan rutas inline en index.js: ${inlineRoutes.join(', ')}`);
});

// --- 30. Fix Hugo Avila: custom_price con account_email coincidente NO debe ponerse en $0 en cuentas OWNER ---
test('billingService: custom_price con account_email coincidente no se anula por isOwnerCoveredByRule', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'billingService.js'), 'utf8');
  const matches = src.match(/!ruleEmailMatchesAcc/g) || [];
  assert.ok(matches.length >= 2, 'Ambos puntos de cobro (resumen y recordatorio automático) deben respetar !ruleEmailMatchesAcc');
});

async function main() {
  const startedAt = Date.now();
  let passed = 0;
  let failed = 0;

  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log(`✅ ${t.name}`);
    } catch (err) {
      failed++;
      console.error(`❌ ${t.name}`);
      console.error(`   ${err && err.message ? err.message : err}`);
    }
  }

  const elapsedMs = Date.now() - startedAt;
  console.log(`\n📊 Resultado: ${passed} pasaron, ${failed} fallaron (${tests.length} pruebas en ${elapsedMs}ms)`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
