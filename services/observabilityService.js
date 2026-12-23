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
const lastAuditSlotRun = new Set();

function getBogotaDateStr() {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Bogota',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

/**
 * Auditoría automática de solo lectura (2 veces al día: 12:00 y 20:00 COT) usando Antigravity CLI.
 * Revisa métricas recientes + casos donde DeepSeek falló/tardó y publica propuestas en Errors bot
 * (NUNCA aplica parches ni reinicia PM2 automáticamente).
 */
async function runTwiceDailyCliAudit(client, slotLabel = 'manual') {
  const snap = getObservabilitySnapshot();
  const cases = getHardCasesForCliReview(10);
  if (snap.totalCalls === 0 && cases.length === 0) {
    return { skipped: true, reason: 'no_recent_activity' };
  }

  try {
    const { callAgyCli } = require('../cliAgentService');
    const caseSummary = cases.length > 0
      ? cases.map((c, i) => `${i + 1}. [${c.source}/${c.tier}] (${c.reason}) ${c.summary}`).join('\n')
      : 'Sin casos difíciles/fallidos en cola.';

    const prompt =
      `Auditoría programada de observabilidad (${slotLabel} COT) para whatbot.\n` +
      `Resumen ventana reciente: llamadas=${snap.totalCalls}, errores=${snap.errorCount} (${snap.errorRatePercent}%), p50=${snap.latencyP50Ms}ms, p95=${snap.latencyP95Ms}ms, min_sin_entrantes=${snap.minutesSinceLastInbound}.\n` +
      `Casos donde el modelo principal falló, tardó o fue marcado:\n${caseSummary}\n\n` +
      `Responde en español, breve (máx. 10 líneas), proponiendo solo mejoras concretas (prompts, guardrails o código a revisar). No apliques cambios ni reinicies servicios.`;

    const analysis = await callAgyCli(
      prompt,
      'Eres Antigravity CLI realizando una auditoría periódica de observabilidad en modo solo lectura.',
      null,
      { timeoutMs: 120000 }
    );
    const rawAnalysis = String(analysis || '').trim();
    let readableText = rawAnalysis;
    try {
      const parsed = JSON.parse(rawAnalysis);
      if (parsed && typeof parsed.response === 'string' && parsed.response.trim()) {
        readableText = parsed.response.trim();
      }
    } catch (_) {
      // Si viene truncado pero contiene el campo "response":"..."
      const match = rawAnalysis.match(/"response"\s*:\s*"([\s\S]*?)(?:"\s*,\s*"duration_seconds"|"\s*}$|$)/);
      if (match && match[1]) {
        readableText = match[1]
          .replace(/\\n/g, '\n')
          .replace(/\\"/g, '"')
          .replace(/\\u003c/gi, '<')
          .replace(/\\u003e/gi, '>')
          .trim();
      }
    }
    const clean = readableText.replace(/\*\*/g, '*').trim().slice(0, 1800);
    if (clean && client && typeof client.sendMessage === 'function') {
      await client.sendMessage(
        ERRORS_BOT_GROUP_ID,
        `📊 *[AUDITORÍA AUTOMÁTICA ${slotLabel} COT — SOLO PROPUESTA]*\n` +
        `Llamadas: *${snap.totalCalls}* | Errores: *${snap.errorRatePercent}%* | p95: *${(snap.latencyP95Ms / 1000).toFixed(1)}s* | Casos cola: *${cases.length}*\n\n` +
        `${clean}`
      ).catch(() => {});
    }
    return { skipped: false, posted: Boolean(clean) };
  } catch (err) {
    console.warn('[Observability] Error en auditoría CLI 2x/día:', err.message);
    return { skipped: true, error: err.message };
  }
}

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

      // Auditoría automática 2 veces al día: 12:00 y 20:00 COT (solo lectura / propuesta)
      if (bogotaHour === 12 || bogotaHour === 20) {
        const slotKey = `${getBogotaDateStr()}_${bogotaHour}`;
        if (!lastAuditSlotRun.has(slotKey)) {
          lastAuditSlotRun.add(slotKey);
          if (lastAuditSlotRun.size > 14) {
            const first = lastAuditSlotRun.values().next().value;
            lastAuditSlotRun.delete(first);
          }
          runTwiceDailyCliAudit(client, `${String(bogotaHour).padStart(2, '0')}:00`).catch(() => {});
        }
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
  runTwiceDailyCliAudit,
  startObservabilityMonitor
};
