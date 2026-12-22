const crypto = require('crypto');

const META_GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v21.0';

function sha256Lower(value) {
  if (!value) return undefined;
  const clean = String(value).trim().toLowerCase();
  if (!clean) return undefined;
  return crypto.createHash('sha256').update(clean).digest('hex');
}

function isMetaCapiConfigured() {
  return Boolean(process.env.META_PIXEL_ID && process.env.META_CAPI_ACCESS_TOKEN);
}

/**
 * Envía un evento a Meta Conversions API (CAPI) de forma segura y no bloqueante.
 * Si META_PIXEL_ID o META_CAPI_ACCESS_TOKEN no están definidos en .env, retorna skipped sin fallar.
 *
 * @param {object} params
 * @param {string} params.eventName 'PageView' | 'InitiateCheckout' | 'Purchase' | string
 * @param {string} [params.eventSourceUrl]
 * @param {string} [params.clientIp]
 * @param {string} [params.userAgent]
 * @param {string} [params.email]
 * @param {string} [params.phone]
 * @param {number} [params.value]
 * @param {string} [params.currency]
 * @param {string} [params.eventId] ID para deduplicación con Meta Pixel en el navegador
 * @param {object} [params.customData]
 */
async function sendMetaCapiEvent(params = {}) {
  const pixelId = process.env.META_PIXEL_ID;
  const accessToken = process.env.META_CAPI_ACCESS_TOKEN;
  if (!pixelId || !accessToken) {
    return { sent: false, skipped: true, reason: 'META_PIXEL_ID o META_CAPI_ACCESS_TOKEN no configurados en .env' };
  }

  const eventName = String(params.eventName || 'PageView').trim();
  const userData = {};
  if (params.clientIp) userData.client_ip_address = String(params.clientIp).split(',')[0].trim();
  if (params.userAgent) userData.client_user_agent = String(params.userAgent).slice(0, 300);
  if (params.email) userData.em = [sha256Lower(params.email)];
  if (params.phone) {
    const digits = String(params.phone).replace(/\D/g, '');
    if (digits.length >= 7) userData.ph = [sha256Lower(digits)];
  }
  if (params.fbp) userData.fbp = String(params.fbp);
  if (params.fbc) userData.fbc = String(params.fbc);

  const customData = { ...(params.customData || {}) };
  if (typeof params.value === 'number' && Number.isFinite(params.value) && params.value > 0) {
    customData.value = params.value;
    customData.currency = params.currency || 'COP';
  }

  const eventPayload = {
    event_name: eventName,
    event_time: Math.floor(Date.now() / 1000),
    action_source: 'website',
    user_data: userData,
    ...(params.eventSourceUrl ? { event_source_url: String(params.eventSourceUrl).slice(0, 500) } : {}),
    ...(params.eventId ? { event_id: String(params.eventId).slice(0, 120) } : {}),
    ...(Object.keys(customData).length > 0 ? { custom_data: customData } : {})
  };

  const body = {
    data: [eventPayload],
    ...(process.env.META_TEST_EVENT_CODE ? { test_event_code: process.env.META_TEST_EVENT_CODE } : {})
  };

  const url = `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(accessToken)}`;

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000)
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      console.warn('[Meta CAPI] Error HTTP', resp.status, json?.error?.message || '');
      return { sent: false, status: resp.status, error: json?.error?.message || 'HTTP error' };
    }
    return { sent: true, eventsReceived: json?.events_received || 1 };
  } catch (err) {
    console.warn('[Meta CAPI] Fallo de red:', err.message);
    return { sent: false, error: err.message };
  }
}

module.exports = {
  isMetaCapiConfigured,
  sendMetaCapiEvent
};
