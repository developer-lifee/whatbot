/**
 * Observabilidad automática ligera (sin Prometheus/Grafana pesados).
 * Mantiene métricas en ventana deslizante (ring buffer), detecta anomalías:
 *  - Pico de tasa de error LLM/bot (> 20% en últimos 10 min con >= 8 muestras)
 *  - Latencia p95 elevada (> 10s en últimos 10 min)
 *  - Silencio operativo (0 mensajes entrantes durante > 90 min en horario activo 09:00-20:00 COT)
 * Además guarda una cola acotada de "casos difíciles" para retroalimentación periódica con Antigravity CLI.
 */

const ERRORS_BOT_GROUP_ID = '120363427163636523@g.us';

const MAX_EVENTS = 500;
const MAX_HARD_CASES = 50;
const WINDOW_MS = 10 * 60 * 1000;
const SILENCE_ALERT_MS = 90 * 60 * 1000;
const ALERT_COOLDOWN_MS = 45 * 60 * 1000;
const LATENCY_P95_THRESHOLD_MS = 10000;
const ERROR_RATE_THRESHOLD = 0.20;
const MIN_SAMPLES_FOR_ALERT = 8;

const llmEvents = [];
const hardCases = [];
const lastAlertByType = new Map();

let lastInboundMessageAt = Date.now();
let monitorStarted = false;

function recordLlmCall({ provider, model, tier, latencyMs, ok, error = null }) {
  llmEvents.push({
    ts: Date.now(),
    provider: String(provider || 'unknown'),
    model: String(model || 'unknown'),
    tier: String(tier || 'medium'),
    latencyMs: Math.max(0, Number(latencyMs) || 0),
    ok: Boolean(ok),
    error: error ? String(error).slice(0, 180) : null
  });
  if (llmEvents.length > MAX_EVENTS) {
    llmEvents.splice(0, llmEvents.length - MAX_EVENTS);
  }
}

function recordInboundMessageActivity() {
  lastInboundMessageAt = Date.now();
}

function recordHardCaseForCliReview({ source = 'whatbot', chatId = null, tier = 'complex', summary = '', reason = '' }) {
  hardCases.push({
    ts: Date.now(),
    source,
    chatId,
    tier,
    reason,
    summary: String(summary || '').slice(0, 280)
  });
  if (hardCases.length > MAX_HARD_CASES) {
    hardCases.splice(0, hardCases.length - MAX_HARD_CASES);
  }
}

function getHardCasesForCliReview(limit = 15) {
  const safe = Math.max(1, Math.min(MAX_HARD_CASES, Number(limit) || 15));
  return hardCases.slice(-safe).reverse();
}

function percentile(sortedArr, p) {
  if (!sortedArr.length) return 0;
  const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.ceil((p / 100) * sortedArr.length) - 1));
  return sortedArr[idx];
}

function getObservabilitySnapshot() {
  const now = Date.now();
  const recent = llmEvents.filter(e => now - e.ts <= WINDOW_MS);
  const errors = recent.filter(e => !e.ok).length;
  const latencies = recent.map(e => e.latencyMs).sort((a, b) => a - b);
  const errorRate = recent.length > 0 ? errors / recent.length : 0;

  const byTier = {};
  for (const e of recent) {
    byTier[e.tier] = (byTier[e.tier] || 0) + 1;
  }

  return {
    windowMinutes: WINDOW_MS / 60000,
    totalCalls: recent.length,
    errorCount: errors,
    errorRatePercent: Math.round(errorRate * 1000) / 10,
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    callsByTier: byTier,
    minutesSinceLastInbound: Math.round((now - lastInboundMessageAt) / 60000),
    hardCasesQueued: hardCases.length,
    updatedAt: new Date(now).toISOString()
  };
}

function getBogotaHour() {
  try {
    const h = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Bogota',
      hour: 'numeric',
      hour12: false
    }).format(new Date());
    return parseInt(h, 10);
  } catch {
    return new Date().getHours();
  }
}

async function maybeSendAnomalyAlert(client, type, text) {
  const now = Date.now();
  const prev = lastAlertByType.get(type) || 0;
  if (now - prev < ALERT_COOLDOWN_MS) return false;
  lastAlertByType.set(type, now);
  console.warn(`[Observability] ⚠️ Anomalía detectada (${type})`);
  if (client && typeof client.sendMessage === 'function') {
    await client.sendMessage(ERRORS_BOT_GROUP_ID, text).catch(e => {
      console.warn('[Observability] Error enviando alerta a Errors bot:', e.message);
    });
  }
  return true;
}

function startObservabilityMonitor(whatsappClientGetter) {
  if (monitorStarted) return;
  monitorStarted = true;
  console.log('[Observability] ✅ Monitor de anomalías LLM/latencia/silencio iniciado (intervalo: 5 min).');

  setInterval(async () => {
    try {
      const snap = getObservabilitySnapshot();
      const client = typeof whatsappClientGetter === 'function' ? whatsappClientGetter() : whatsappClientGetter;

      if (snap.totalCalls >= MIN_SAMPLES_FOR_ALERT && snap.errorRatePercent >= ERROR_RATE_THRESHOLD * 100) {
        await maybeSendAnomalyAlert(
          client,
          'error_rate_spike',
          `🚨 *[Observabilidad - Pico de Errores IA]*\n` +
          `Tasa de error en últimos ${snap.windowMinutes} min: *${snap.errorRatePercent}%* (${snap.errorCount}/${snap.totalCalls} llamadas).\n` +
          `Latencia p95: *${snap.latencyP95Ms} ms*. Revisa cuotas/saldo de proveedores.`
        );
      }

      if (snap.totalCalls >= MIN_SAMPLES_FOR_ALERT && snap.latencyP95Ms >= LATENCY_P95_THRESHOLD_MS) {
        await maybeSendAnomalyAlert(
          client,
          'latency_p95_spike',
          `🐢 *[Observabilidad - Latencia Alta IA]*\n` +
          `Latencia p95 en últimos ${snap.windowMinutes} min: *${(snap.latencyP95Ms / 1000).toFixed(1)} s* (p50: ${(snap.latencyP50Ms / 1000).toFixed(1)} s).\n` +
          `Llamadas: ${snap.totalCalls} | Errores: ${snap.errorCount}.`
        );
      }

      const bogotaHour = getBogotaHour();
      const isBusinessHours = bogotaHour >= 9 && bogotaHour < 20;
      if (isBusinessHours && (snap.minutesSinceLastInbound * 60 * 1000) >= SILENCE_ALERT_MS) {
        await maybeSendAnomalyAlert(
          client,
          'inbound_silence',
          `🔕 *[Observabilidad - Posible Silencio / Caída de Recepción]*\n` +
          `No se han registrado mensajes entrantes en *${snap.minutesSinceLastInbound} minutos* dentro de horario activo (09:00–20:00 COT).\n` +
          `Verifica si la sesión de WhatsApp sigue recibiendo eventos normalmente.`
        );
      }
    } catch (e) {
      console.warn('[Observability] Error en ciclo de monitoreo:', e.message);
    }
  }, 5 * 60 * 1000);
}

module.exports = {
  recordLlmCall,
  recordInboundMessageActivity,
  recordHardCaseForCliReview,
  getHardCasesForCliReview,
  getObservabilitySnapshot,
  startObservabilityMonitor
};
