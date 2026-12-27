'use strict';

/**
 * Fuente única de verdad (pura, sin DB ni red) para reglas de decisión de pagos,
 * carritos, clasificación de intención de compra/renovación y reutilización de comprobantes.
 *
 * Extraída de index.js, salesService.js, billingService.js y gmailService.js
 * para eliminar lógica duplicada y permitir pruebas de regresión automáticas.
 */

const DEFAULT_AMOUNT_TOLERANCE = 500;
const DEFAULT_RECEIPT_REUSE_WINDOW_MS = 60 * 60 * 1000; // 60 minutos
const DEFAULT_GMAIL_TOLERANCE_MINUTES = 180;
const DEFAULT_SAME_DAY_GMAIL_TOLERANCE_MINUTES = 240;
const MIN_VALID_EXCEL_PRICE = 4000;

/**
 * Evita volver a multiplicar planes que ya incluyen duración fija en su nombre
 * (ej. "Platzi Expert - Trimestral Personal" no debe multiplicarse x3).
 */
function resolveEffectivePlanDuration(planName, requestedMonths = 1, requestedFactor = 1.0) {
  const nameLower = String(planName || '').toLowerCase();
  const months = Number(requestedMonths) || 1;
  const factor = Number(requestedFactor) || 1.0;

  const isPreBundledTrimestral = /(trimestral|3\s*mes)/i.test(nameLower);
  const isPreBundledSemestral = /(semestral|6\s*mes)/i.test(nameLower);
  const isPreBundledAnual = /(anual|12\s*mes)/i.test(nameLower);

  if (
    (isPreBundledTrimestral && months <= 3) ||
    (isPreBundledSemestral && months <= 6) ||
    (isPreBundledAnual && months <= 12)
  ) {
    return {
      effectiveMonths: 1,
      effectiveFactor: 1.0,
      isPreBundled: true
    };
  }

  return {
    effectiveMonths: months,
    effectiveFactor: factor,
    isPreBundled: false
  };
}

/**
 * Extrae el total cotizado desde un mensaje saliente que parece una cotización/combo explícita.
 */
function extractQuotedTotalFromMessage(text) {
  const raw = String(text || '');
  const looksLikeQuote = /(llave\s*bre-?v|0087387259|descuento\s*(?:de\s*)?combo|total\s*a\s*(?:pagar|transferir))/i.test(raw);
  if (!looksLikeQuote) return null;

  const totalMatch = raw.match(/(?:\*\s*)?total(?:\s*(?:a\s*pagar|a\s*transferir|mensual))?\s*:?\s*(?:\*\s*)*\$?\s*([\d.]{4,9})/i);
  if (!totalMatch) return null;

  const parsed = Number(totalMatch[1].replace(/\./g, '').replace(/,/g, ''));
  return Number.isFinite(parsed) && parsed >= 1000 ? parsed : null;
}

/**
 * Actualiza/limpia el carrito en userStates cuando un asesor envía una nueva cotización
 * o pasa overrideCartTotal / clearCart explícitos.
 */
function applyCartUpdate(baseState, { finalMessage, overrideCartTotal, clearCart, now = Date.now() } = {}) {
  const safeBase = baseState && typeof baseState === 'object' ? baseState : {};
  const quotedTotal = extractQuotedTotalFromMessage(finalMessage);
  const explicitTotal = Number(overrideCartTotal);
  const hasExplicitTotal = overrideCartTotal !== undefined && overrideCartTotal !== null && overrideCartTotal !== '' && Number.isFinite(explicitTotal) && explicitTotal > 0;
  const shouldResetCart = Boolean(clearCart) || hasExplicitTotal || quotedTotal !== null;

  if (!shouldResetCart) return safeBase;

  const resolvedTotal = hasExplicitTotal
    ? explicitTotal
    : (quotedTotal !== null ? quotedTotal : 0);

  return {
    ...safeBase,
    items: [],
    selected: [],
    currentIndex: 0,
    checkAmount: 0,
    total: resolvedTotal,
    cartResetAt: now
  };
}

/**
 * Los mensajes marcados con 🤖 son gestionados por el bot y NO deben silenciarlo
 * ni pasar el chat a waiting_human / advisor.
 */
function shouldMuteBotOnAdminSend(finalMessage) {
  return !String(finalMessage || '').includes('🤖');
}

/**
 * Detecta si el texto expresa explícitamente una compra nueva / recompra tras corte
 * (y no una renovación).
 */
function isExplicitNewPurchaseText(text) {
  const raw = String(text || '');
  return Boolean(
    /\b(otra\s+cuenta|cuenta\s+nueva|cuenta\s+adicional|nueva\s+cuenta|para\s+otra\s+persona|volver\s+a\s+comprar|comprar\s+de\s+nuevo|me\s+la\s+cortaron|cuenta\s+cortada)\b/i.test(raw) &&
    !/\b(renovar|renovaci[oó]n)\b/i.test(raw)
  );
}

/**
 * Clasifica la intención cuando la reconstrucción OCR NO encontró una cuenta activa en Excel.
 * Garantiza que un flag curState.isRenewal obsoleto NUNCA se herede en compras nuevas.
 */
function classifyOcrFallbackIntent({ receiptText = '', historyText = '', hasThirdPartyAccount = false } = {}) {
  const isExplicitNewPurchase = isExplicitNewPurchaseText(historyText) || isExplicitNewPurchaseText(receiptText);
  const hasExplicitRenewalIntent = /\b(renovar|renovaci[oó]n|saldo|restante|faltante)\b/i.test(String(receiptText || '')) && !isExplicitNewPurchase;
  return {
    isRenewal: Boolean(hasExplicitRenewalIntent && !isExplicitNewPurchase && !hasThirdPartyAccount),
    isExplicitNewPurchase,
    hasExplicitRenewalIntent
  };
}

/**
 * Prioriza el precio vigente del catálogo oficial sobre 'Ingreso Mensual2' de Excel.
 * Solo recurre al precio de Excel como fallback cuando catalogPrice <= 0.
 */
function resolveCandidateUnitPrices({ catalogPrice, rawExcelPrice, minValidExcelPrice = MIN_VALID_EXCEL_PRICE } = {}) {
  const parsedCatalog = Number(catalogPrice) || 0;
  if (parsedCatalog > 0) {
    return [parsedCatalog];
  }
  const parsedExcel = parseFloat(rawExcelPrice);
  if (!Number.isNaN(parsedExcel) && parsedExcel >= minValidExcelPrice) {
    return [parsedExcel];
  }
  return [];
}

/**
 * Evalúa si un pago (individual o acumulado con abono previo) cubre el total esperado.
 */
function evaluatePaymentAmountMatch({ currentAmount, previousPaid = 0, expectedTotal, tolerance = DEFAULT_AMOUNT_TOLERANCE } = {}) {
  const cur = Number(currentAmount) || 0;
  const prev = Number(previousPaid) || 0;
  const exp = Number(expectedTotal) || 0;
  const tol = Number(tolerance) >= 0 ? Number(tolerance) : DEFAULT_AMOUNT_TOLERANCE;
  const totalPaidSoFar = prev + cur;

  if (exp <= 0) {
    return {
      currentAmount: cur,
      previousPaid: prev,
      totalPaidSoFar,
      expectedTotal: exp,
      matches: false,
      isShortPayment: false,
      missingAmount: 0,
      leftoverAmount: 0
    };
  }

  const matches =
    Math.abs(cur - exp) < tol ||
    Math.abs(totalPaidSoFar - exp) < tol ||
    cur >= (exp - tol) ||
    totalPaidSoFar >= (exp - tol);

  const isShortPayment = !matches && totalPaidSoFar < exp && cur < exp;
  const missingAmount = isShortPayment ? Math.max(0, exp - totalPaidSoFar) : 0;
  const leftoverAmount = totalPaidSoFar > exp ? totalPaidSoFar - exp : 0;

  return {
    currentAmount: cur,
    previousPaid: prev,
    totalPaidSoFar,
    expectedTotal: exp,
    matches,
    isShortPayment,
    missingAmount,
    leftoverAmount
  };
}

/**
 * Construye el objeto estandarizado lastUnmatchedReceipt para reusarlo si el cliente
 * corrige/ajusta su pedido o renovación dentro de la ventana de 60 minutos.
 */
function buildLastUnmatchedReceipt({ totalPaidSoFar, rawAmount, check = {}, receiptCheck = null, now = Date.now() } = {}) {
  const safeCheck = check && typeof check === 'object' ? check : {};
  const safeReceiptCheck = receiptCheck && typeof receiptCheck === 'object' ? receiptCheck : null;
  const amount = Number(totalPaidSoFar) || Number(rawAmount) || Number(safeCheck.amount) || 0;
  const raw = Number(rawAmount) || Number(safeCheck.amount) || 0;

  return {
    amount,
    rawAmount: raw,
    bank: safeCheck.bank || 'Transferencia',
    destinationKey: safeCheck.destinationKey || null,
    destinationName: safeCheck.destinationName || null,
    reference: (safeReceiptCheck && safeReceiptCheck.ref) || safeCheck.transactionReference || null,
    receiptDateISO: (safeReceiptCheck && safeReceiptCheck.receiptDateISO) || safeCheck.receiptDate || null,
    extractedDetails: safeCheck.extractedDetails || null,
    payerName: safeCheck.payerName || null,
    receivedAt: now
  };
}

/**
 * Determina si un comprobante reciente no empatado puede reutilizarse contra un nuevo total.
 */
function canReuseRecentReceipt({
  recentReceipt,
  targetTotal,
  now = Date.now(),
  windowMs = DEFAULT_RECEIPT_REUSE_WINDOW_MS,
  tolerance = DEFAULT_AMOUNT_TOLERANCE
} = {}) {
  if (!recentReceipt || typeof recentReceipt !== 'object') return false;
  const amt = Number(recentReceipt.amount) || 0;
  const target = Number(targetTotal) || 0;
  if (amt <= 0 || target <= 0) return false;

  const receivedAt = Number(recentReceipt.receivedAt) || 0;
  const ageMs = now - receivedAt;
  if (receivedAt <= 0 || ageMs < 0 || ageMs > windowMs) return false;

  const tol = Number(tolerance) >= 0 ? Number(tolerance) : DEFAULT_AMOUNT_TOLERANCE;
  return Math.abs(amt - target) < tol || amt >= (target - tol);
}

/**
 * Calcula la ventana de tolerancia (en minutos) para buscar correos de pago en Gmail Match.
 * Comprobantes con fecha igual al día actual en Bogotá permiten hasta 240 min (4h).
 */
function resolveGmailToleranceMinutes({
  receiptDateISO,
  now = Date.now(),
  defaultMinutes = DEFAULT_GMAIL_TOLERANCE_MINUTES,
  sameDayMinutes = DEFAULT_SAME_DAY_GMAIL_TOLERANCE_MINUTES
} = {}) {
  const todayBogotaISO = new Date(now - 5 * 3600 * 1000).toISOString().slice(0, 10);
  const expectedDateMetaISO = receiptDateISO ? String(receiptDateISO).trim() : null;
  const isSameDayReceipt = Boolean(expectedDateMetaISO && expectedDateMetaISO === todayBogotaISO);
  return isSameDayReceipt ? Math.max(defaultMinutes, sameDayMinutes) : defaultMinutes;
}

module.exports = {
  resolveEffectivePlanDuration,
  extractQuotedTotalFromMessage,
  applyCartUpdate,
  shouldMuteBotOnAdminSend,
  isExplicitNewPurchaseText,
  classifyOcrFallbackIntent,
  resolveCandidateUnitPrices,
  evaluatePaymentAmountMatch,
  buildLastUnmatchedReceipt,
  canReuseRecentReceipt,
  resolveGmailToleranceMinutes
};
