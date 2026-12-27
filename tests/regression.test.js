'use strict';

/**
 * Suite rápida de pruebas de regresión del backend Whatbot (cero dependencias externas).
 * Compatible con Node.js v18+ (VPS) y Node.js v24+ (local).
 * Ejecutada automáticamente por `npm test` y por el gate de `@commit` / `@aceptar` en Errors bot.
 */

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');

const paymentDecision = require('../services/paymentDecisionService');
const { submitAdjustmentRequest } = require('../services/cashFlowAdjustmentService');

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
