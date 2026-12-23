/**
 * Router híbrido de complejidad y costo (sin overhead de llamada extra al LLM).
 * Clasifica cada consulta en <1ms en:
 *  - simple: saludos, confirmaciones cortas, preguntas simples -> modelo rápido/barato
 *  - medium: soporte regular, renovaciones, combos -> modelo equilibrado
 *  - complex: reclamos, reembolsos, errores multi-cuenta, texto largo -> modelo fuerte + marca para revisión CLI opcional
 */

const SIMPLE_REGEX = /^(hola|buenas?|buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches|hey|saludos|ok|okey|listo|dale|gracias|muchas\s+gracias|perfecto|si|s[ií]|no|claro|vale|\d{1,2})[\s!.,?¿¡]*$/i;
const COMPLEX_REGEX = /(reembols|devoluci[oó]n|estaf|queja|reclam|demanda|abogado|no\s+me\s+(sirve|funciona|llega)|se\s+me\s+(cay[oó]|bloque[oó]|cerr[oó])|ya\s+pagu[eé]|doble\s+cobro|valor\s+restante|no\s+es\s+ese|otro\s+servicio|equivoc|error|bug|falla|no\s+puedo\s+entrar|soporte\s+t[eé]cnico|factura|impuesto|descuento\s+especial|alianza|api|webhook|integraci[oó]n)/i;

/**
 * Evalúa la complejidad de una entrada y sugiere el tier de modelo y si conviene
 * registrar el caso como candidato para retroalimentación con Antigravity CLI.
 */
function classifyComplexity(text, context = {}) {
  const raw = String(text || '').trim();
  const len = raw.length;
  const hasMedia = Boolean(context.hasMedia);
  const isRetry = Boolean(context.isRetry);
  const failedPrevious = Boolean(context.failedPrevious);

  if (isRetry || failedPrevious) {
    return {
      tier: 'complex',
      reason: 'cascade_escalation',
      primaryProvider: 'deepseek',
      deepseekModel: process.env.DEEPSEEK_REASONER_MODEL || 'deepseek-reasoner',
      fallbackGeminiModels: ['gemini-4-neon-medium', 'gemini-4-hydrogen', 'gemini-3.8-flash'],
      shouldFlagForCli: true
    };
  }

  if (COMPLEX_REGEX.test(raw) || len >= 280 || (hasMedia && len >= 120)) {
    return {
      tier: 'complex',
      reason: COMPLEX_REGEX.test(raw) ? 'high_stakes_keyword' : 'long_or_multimodal',
      primaryProvider: 'deepseek',
      deepseekModel: process.env.DEEPSEEK_REASONER_MODEL || 'deepseek-reasoner',
      fallbackGeminiModels: ['gemini-4-neon-medium', 'gemini-4-hydrogen', 'gemini-3.8-flash'],
      shouldFlagForCli: COMPLEX_REGEX.test(raw) || len >= 360
    };
  }

  if (!hasMedia && (SIMPLE_REGEX.test(raw) || len <= 32)) {
    return {
      tier: 'simple',
      reason: 'short_or_greeting',
      primaryProvider: 'deepseek',
      deepseekModel: process.env.DEEPSEEK_MODEL || 'deepseek-chat',
      fallbackGeminiModels: ['gemini-flash-lite-latest', 'gemini-4-hydrogen'],
      shouldFlagForCli: false
    };
  }

  return {
    tier: 'medium',
    reason: 'standard_query',
    primaryProvider: 'deepseek',
    deepseekModel: process.env.DEEPSEEK_MODEL || 'deepseek-chat',
    fallbackGeminiModels: ['gemini-flash-lite-latest', 'gemini-4-hydrogen'],
    shouldFlagForCli: false
  };
}

/**
 * Verificador determinista rápido para decisiones de cascada (ej. respuesta vacía o rota).
 */
function passesDeterministicCheck(outputText, options = {}) {
  const txt = String(outputText || '').trim();
  if (!txt) return { ok: false, reason: 'empty_output' };
  const minLen = Number(options.minLength || 3);
  if (txt.length < minLen) return { ok: false, reason: 'too_short' };
  if (/^(\[error\]|undefined|null|\{\})$/i.test(txt)) return { ok: false, reason: 'invalid_placeholder' };
  if (options.expectJson) {
    try {
      JSON.parse(txt.replace(/^```json\s*/i, '').replace(/```$/i, '').trim());
    } catch {
      return { ok: false, reason: 'invalid_json' };
    }
  }
  return { ok: true, reason: null };
}

module.exports = {
  classifyComplexity,
  passesDeterministicCheck
};
