'use strict';

/**
 * Fuente única de verdad para el flujo de validación de comprobantes de pago.
 * Unifica la lógica duplicada entre los bloques de validación automática de index.js
 * (PAYMENT AUTO-VALIDATE y handleAwaitingPaymentConfirmation), corrigiendo además:
 *  - Bloque 1 usaba ventana fija de 60 min en lugar de 240/180 min en Gmail Match.
 *  - Bloque 2 carecía del reintento silencioso de 8s para pagos Bre-V/QR.
 */

const paymentDecisionService = require('./paymentDecisionService');

const AUTO_KEYS = ['0087387259', '46772753713', '1032936324'];
const MANUAL_KEYS = ['3118587974', '24111572331'];
const QR_NAMES = ['SHEERIT', 'ESTEBAN AVILA'];

function normalizeDestinationKey(key) {
  return String(key || '').replace(/[\s\-\.]/g, '');
}

/**
 * Clasifica la llave/nombre destino extraídos por OCR en un comprobante.
 */
function classifyReceiptDestination(check = {}) {
  const safeCheck = check && typeof check === 'object' ? check : {};
  const rawKey = normalizeDestinationKey(safeCheck.destinationKey);
  const rawName = String(safeCheck.destinationName || '').toUpperCase();
  const rawBank = String(safeCheck.bank || '');

  const isQrMatch = QR_NAMES.some(n => rawName.includes(n));
  const isAutoKey = Boolean(rawKey && AUTO_KEYS.some(vk => rawKey.includes(vk) || vk.includes(rawKey)));
  const isManualKey = Boolean(rawKey && !isAutoKey && MANUAL_KEYS.some(vk => rawKey.includes(vk) || vk.includes(rawKey)));
  const keyFound = Boolean(rawKey);
  const isOurKey = isAutoKey || isManualKey;
  const isInvalidKey = Boolean(keyFound && !isOurKey && !isQrMatch);
  // Si el comprobante (ej. DaviPlata COMPRA CON QR EN COMERCIO) no imprime llave ni destinatario pero sí monto válido, consultar Gmail Match
  const isKeylessGmailCandidate = Boolean(!keyFound && !rawName && Number(safeCheck.amount) > 0);
  const isAutoValidate = Boolean(isAutoKey || isQrMatch || isKeylessGmailCandidate);
  const isFastAutoPayment = Boolean(isAutoKey || isQrMatch || /bancolombia|bre-?b|bre-?v/i.test(rawBank));

  return {
    rawKey,
    rawName,
    keyFound,
    isAutoKey,
    isManualKey,
    isQrMatch,
    isOurKey,
    isInvalidKey,
    isKeylessGmailCandidate,
    isAutoValidate,
    isFastAutoPayment
  };
}

/**
 * Clasifica una imagen rechazada por OCR (error técnico, pantalla de código, pre-transferencia o no comprobante).
 */
function classifyNonReceiptImage(check = {}) {
  const safeCheck = check && typeof check === 'object' ? check : {};
  if (safeCheck.ocrError) {
    return {
      shouldEscalateManual: true,
      rejectCategory: 'ocr_error',
      replyText: null
    };
  }

  const detailsLower = String(safeCheck.extractedDetails || '').toLowerCase();
  const isPreTransfer =
    Boolean(safeCheck.isPreTransfer) ||
    detailsLower.includes('previa') ||
    detailsLower.includes('transferir plata') ||
    detailsLower.includes('sin confirmar') ||
    detailsLower.includes('no es comprobante final');

  if (safeCheck.isCodeScreen) {
    return {
      shouldEscalateManual: false,
      rejectCategory: 'code_screen',
      replyText: '🤖 La imagen que enviaste corresponde a una pantalla de inicio de sesión o código de verificación, no a un comprobante de pago. Por favor envíanos la captura del comprobante de transferencia realizada para continuar. 😊'
    };
  }

  if (isPreTransfer) {
    return {
      shouldEscalateManual: false,
      rejectCategory: 'pre_transfer',
      replyText: '🤖 La captura que enviaste corresponde a la pantalla previa a realizar la transferencia (aún aparece el botón *Transferir plata* sin confirmar). Por favor completa la transferencia y envíanos el comprobante final del pago realizado para validar tu suscripción. 😊'
    };
  }

  return {
    shouldEscalateManual: false,
    rejectCategory: 'generic_non_receipt',
    replyText: '🤖 La imagen que enviaste no corresponde a un comprobante de transferencia finalizada. Por favor asegúrate de completar el pago y envíanos la captura del comprobante final para poder validarlo. 😊'
  };
}

/**
 * Construye los metadatos estandarizados de búsqueda en Gmail Match.
 */
function buildGmailSearchMeta({
  check = {},
  receiptCheck = null,
  stateData = null,
  fallbackPayerName = null,
  message = null
} = {}) {
  const safeCheck = check && typeof check === 'object' ? check : {};
  const safeReceiptCheck = receiptCheck && typeof receiptCheck === 'object' ? receiptCheck : null;
  const payerFromDetailsMatch = String(safeCheck.extractedDetails || '').match(/remitente\s+([^,\n]+)/i);
  const payerName =
    safeCheck.payerName ||
    (payerFromDetailsMatch ? payerFromDetailsMatch[1].trim() : null) ||
    fallbackPayerName ||
    (stateData && (stateData.clientName || stateData.name)) ||
    (message && message._data && message._data.notifyName) ||
    null;

  return {
    reference: (safeReceiptCheck && safeReceiptCheck.ref) || safeCheck.transactionReference || null,
    receiptDateISO: (safeReceiptCheck && safeReceiptCheck.receiptDateISO) || safeCheck.receiptDate || null,
    bank: safeCheck.bank || null,
    payerName
  };
}

/**
 * Busca el pago en Gmail Match con tolerancia dinámica (240 min mismo día Bogotá, 180 min otros días),
 * fallback a monto acumulado si hubo abono previo, y reintento único de 8s para Bre-V/QR.
 */
async function findGmailMatchWithRetry({
  findMatchingPayment,
  currentAmount,
  totalPaidSoFar = 0,
  previousPaid = 0,
  userId,
  check = {},
  gmailSearchOpts = {},
  retryDelayMs = 8000,
  sleepFn = null,
  now = Date.now(),
  logPrefix = '[AUTO-VALIDATE]'
} = {}) {
  const toleranceMinutes = paymentDecisionService.resolveGmailToleranceMinutes({
    receiptDateISO: gmailSearchOpts && gmailSearchOpts.receiptDateISO,
    now
  });
  const curAmt = Number(currentAmount) || 0;
  const prevAmt = Number(previousPaid) || 0;
  const totalAmt = Number(totalPaidSoFar) || 0;

  const tryLookup = async () => {
    let m = await findMatchingPayment(curAmt, toleranceMinutes, userId, gmailSearchOpts);
    if ((!m || !m.id) && prevAmt > 0 && totalAmt > 0 && totalAmt !== curAmt) {
      m = await findMatchingPayment(totalAmt, toleranceMinutes, userId, gmailSearchOpts);
    }
    return m;
  };

  let match = await tryLookup();
  let retried = false;

  if ((!match || !match.id) && curAmt > 0 && retryDelayMs > 0 && classifyReceiptDestination(check).isFastAutoPayment) {
    console.log(`${logPrefix} ⏳ Primer intento sin match para Bre-V/QR ($${curAmt}). Esperando ${Math.round(retryDelayMs / 1000)}s y reintentando antes de escalar...`);
    if (typeof sleepFn === 'function') {
      await sleepFn(retryDelayMs);
    } else {
      await new Promise(r => setTimeout(r, retryDelayMs));
    }
    retried = true;
    match = await tryLookup();
  }

  return {
    match: match || null,
    toleranceMinutes,
    retried
  };
}

/**
 * Construye el estado estandarizado cuando el monto recibido/acumulado es menor al esperado.
 */
function buildShortPaymentState({
  stateData = {},
  totalPaidSoFar,
  rawAmount,
  check = {},
  receiptCheck = null,
  now = Date.now()
} = {}) {
  const safeState = stateData && typeof stateData === 'object' ? stateData : {};
  const safeCheck = check && typeof check === 'object' ? check : {};
  return {
    ...safeState,
    state: 'awaiting_payment_confirmation',
    paymentMethod: safeCheck.bank || 'Transferencia',
    checkAmount: totalPaidSoFar,
    lastUnmatchedReceipt: paymentDecisionService.buildLastUnmatchedReceipt({
      totalPaidSoFar,
      rawAmount,
      check: safeCheck,
      receiptCheck,
      now
    })
  };
}

/**
 * Reenvía texto e imagen de comprobante al grupo de administración garantizando
 * que el texto siempre llegue aunque el envío/reenvío de media falle.
 */
async function forwardReceiptToAdminGroup({
  client,
  groupId,
  caption,
  singleMediaData = null,
  message = null,
  mediaMsg = null,
  mediaDataList = null,
  downloadMediaWithRetry = null,
  sendSeen = true
} = {}) {
  if (!client || typeof client.getChatById !== 'function' || !groupId) {
    return { sent: false, withMedia: false };
  }

  const groupChat = await client.getChatById(groupId);
  if (!groupChat) {
    return { sent: false, withMedia: false };
  }

  let mediaToForward = null;
  const { MessageMedia } = require('whatsapp-web.js');

  if (singleMediaData && singleMediaData.data) {
    const mime = singleMediaData.mimeType || singleMediaData.mimetype || 'image/jpeg';
    mediaToForward = new MessageMedia(mime, singleMediaData.data);
  } else {
    const targetMediaMsg = mediaMsg || (message && message.hasMedia ? message : null);
    if (targetMediaMsg) {
      let downloaded = null;
      if (typeof downloadMediaWithRetry === 'function') {
        downloaded = await downloadMediaWithRetry(targetMediaMsg);
      } else if (typeof targetMediaMsg.downloadMedia === 'function') {
        downloaded = await targetMediaMsg.downloadMedia().catch(() => null);
      }
      if (downloaded && downloaded.data) {
        const mime = downloaded.mimetype || 'image/jpeg';
        const ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg');
        mediaToForward = new MessageMedia(mime, downloaded.data, downloaded.filename || `comprobante.${ext}`);
      }
    }
    if (!mediaToForward && Array.isArray(mediaDataList) && mediaDataList.length > 0 && mediaDataList[0] && mediaDataList[0].data) {
      const mime = mediaDataList[0].mimeType || mediaDataList[0].mimetype || 'image/jpeg';
      const ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg');
      mediaToForward = new MessageMedia(mime, mediaDataList[0].data, `comprobante.${ext}`);
    }
  }

  const sendOpts = sendSeen === false ? { sendSeen: false } : undefined;
  if (mediaToForward) {
    try {
      await groupChat.sendMessage(mediaToForward, {
        caption,
        ...(sendSeen === false ? { sendSeen: false } : {})
      });
    } catch (_) {
      await groupChat.sendMessage(caption, sendOpts);
      let forwarded = false;
      const targetMediaMsg = mediaMsg || message;
      if (targetMediaMsg && typeof targetMediaMsg.forward === 'function' && groupChat.id && groupChat.id._serialized) {
        try {
          await targetMediaMsg.forward(groupChat.id._serialized);
          forwarded = true;
        } catch (__) {}
      }
      if (!forwarded) {
        await groupChat.sendMessage(
          mediaToForward,
          sendSeen === false ? { sendMediaAsDocument: true, sendSeen: false } : undefined
        ).catch(e => {
          console.warn('No se pudo adjuntar imagen del comprobante al grupo (texto ya enviado):', e.message);
        });
      }
    }
    return { sent: true, withMedia: true };
  }

  await groupChat.sendMessage(caption, sendOpts);
  return { sent: true, withMedia: false };
}

/**
 * Indica si la lista de ítems contiene Netflix estándar (no Netflix Extra).
 */
function hasStandardNetflixItem(items) {
  if (!Array.isArray(items)) return false;
  return items.some(item => {
    const name = String(
      (item && (item.Streaming || (item.platform ? item.platform.name : '') || item.name)) || ''
    ).toLowerCase();
    return name.includes('netflix') && !name.includes('extra');
  });
}

module.exports = {
  AUTO_KEYS,
  MANUAL_KEYS,
  QR_NAMES,
  normalizeDestinationKey,
  classifyReceiptDestination,
  classifyNonReceiptImage,
  buildGmailSearchMeta,
  findGmailMatchWithRetry,
  buildShortPaymentState,
  forwardReceiptToAdminGroup,
  hasStandardNetflixItem
};
