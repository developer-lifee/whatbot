/**
 * Funciones puras de decisión, parseo JSON y continuidad conversacional
 * compartidas entre WhatsApp en vivo y el Simulador SaaS (/mi-bot).
 * Extraídas de services/saasBotManager.js siguiendo el patrón Strangler Fig.
 */

const WELCOME_AUDIO_PATTERN = /\b(bienvenid\w*|saludo\s*inicial|primer\s*contacto|presentaci[oó]n)\b/i;

// FIX Bug #39 (seguimiento Johann): frases referenciales o negadas en la descripción
// de audios de seguimiento ("sin bienvenida", "tras la bienvenida", "después de la bienvenida",
// "no repetir bienvenida") NO deben clasificar el audio como un audio de bienvenida.
const NON_WELCOME_REFERENCE_PATTERN = /\b(sin|tras|despu[eé]s\s+de|luego\s+de|ya\s+(?:enviad[ao]|mandad[ao]|dad[ao])|no\s+(?:repetir|enviar|mandar|incluir|usar)|omitir|evitar|aparte\s+de|una\s+vez\s+(?:enviad[ao]|mandad[ao]|dad[ao]))\s+(?:la\s+|el\s+|un\s+|una\s+)?(?:audio\s+de\s+)?(bienvenid\w*|saludo\s*inicial|primer\s*contacto|presentaci[oó]n)\b/gi;

function isWelcomeAudio(audio) {
  if (!audio) return false;
  const title = String(audio.title || '').replace(NON_WELCOME_REFERENCE_PATTERN, ' ').trim();
  if (WELCOME_AUDIO_PATTERN.test(title)) return true;

  const desc = String(audio.trigger_description || '')
    .replace(NON_WELCOME_REFERENCE_PATTERN, ' ')
    .replace(/\b(no\s+es\s+(?:una?\s+)?bienvenid\w*)\b/gi, ' ')
    .trim();
  if (!desc) return false;
  return WELCOME_AUDIO_PATTERN.test(desc);
}

function userExplicitlyAsksToRepeat(text = '') {
  return /\b(repite|repetir|otra vez|de nuevo|reenv[ií]a|manda(?:me)? de nuevo|no escuch[eé]|no me lleg[oó])\b/i.test(
    String(text || '')
  );
}

function safeParseLlmJson(raw) {
  const cleaned = String(raw || '')
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```\s*$/i, '')
    .trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const candidate = cleaned.slice(firstBrace, lastBrace + 1);
      try {
        return JSON.parse(candidate);
      } catch (_) {
        // Último intento: limpiar comas finales inválidas antes de } o ]
        try {
          return JSON.parse(candidate.replace(/,\s*([}\]])/g, '$1'));
        } catch (_) { }
      }
    }
    return null;
  }
}

/**
 * Construye hechos persistentes (atención previa y audio_ids ya enviados)
 * a partir del historial de turnos del simulador.
 */
function buildSimChatFacts(effectiveHistory = [], activeAudios = []) {
  const sentAudioIds = new Set();
  let hasPriorOutbound = false;
  for (const h of effectiveHistory || []) {
    if (h && h.role === 'assistant') {
      hasPriorOutbound = true;
      const idMatches = String(h.content || '').matchAll(/\bID\s*(\d+)\b/gi);
      for (const m of idMatches) {
        const n = Number(m[1]);
        if (Number.isInteger(n) && n > 0) sentAudioIds.add(n);
      }
      const lowContent = String(h.content || '').toLowerCase();
      for (const a of activeAudios || []) {
        const cleanTitle = String(a?.title || '').trim().toLowerCase();
        if (cleanTitle.length >= 4 && lowContent.includes(cleanTitle)) {
          sentAudioIds.add(Number(a.id));
        }
      }
    }
  }
  return { hasPriorOutbound, sentAudioIds };
}

/**
 * Aplica bloqueo duro de bienvenida tras atención previa y deduplicación
 * de audios ya enviados en la conversación, salvo pedido explícito de repetir.
 */
function filterPickedAudios({ pickedAudios = [], chatFacts = null, incomingText = '', onSkip = null } = {}) {
  if (!Array.isArray(pickedAudios) || pickedAudios.length === 0) return [];
  if (!chatFacts || userExplicitlyAsksToRepeat(incomingText)) return pickedAudios;
  const sentSet = chatFacts.sentAudioIds instanceof Set
    ? chatFacts.sentAudioIds
    : new Set(Array.isArray(chatFacts.sentAudioIds) ? chatFacts.sentAudioIds.map(Number) : []);

  return pickedAudios.filter(a => {
    if (chatFacts.hasPriorOutbound && isWelcomeAudio(a)) {
      if (typeof onSkip === 'function') onSkip('welcome', a);
      return false;
    }
    if (sentSet.has(Number(a.id))) {
      if (typeof onSkip === 'function') onSkip('repeat', a);
      return false;
    }
    return true;
  });
}

module.exports = {
  WELCOME_AUDIO_PATTERN,
  isWelcomeAudio,
  userExplicitlyAsksToRepeat,
  safeParseLlmJson,
  buildSimChatFacts,
  filterPickedAudios
};
