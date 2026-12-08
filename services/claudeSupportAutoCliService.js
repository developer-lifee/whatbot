const { pool } = require('../database');
const { callAgyCli, getLastCliErrorDetails } = require('../cliAgentService');

const ERROR_GROUP_JID = '120363427163636523@g.us';
const NEON_MODELS = ['gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-low'];
const CLAUDE_INCIDENT_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutos
const USER_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos
const INCIDENT_COOLDOWN_MS = 8 * 60 * 1000; // Evita lanzar múltiples CLIs si el cliente manda varios mensajes seguidos

let cachedUsers = [];
let cachedUsersAt = 0;
const activeIncidentsByUser = new Map(); // userId -> { startedAt, pendingNotes: [] }

function normalizeTail10(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

async function loadActiveClaudeUsersCached(forceRefresh = false) {
  if (!forceRefresh && cachedUsers.length > 0 && Date.now() - cachedUsersAt < USER_CACHE_TTL_MS) {
    return cachedUsers;
  }
  try {
    const [rows] = await pool.query(
      `SELECT id, username, display_name, phone, plan_name, status
       FROM claude_workspace_users
       WHERE status = 'active' AND phone IS NOT NULL AND TRIM(phone) <> ''`
    );
    cachedUsers = Array.isArray(rows) ? rows : [];
    cachedUsersAt = Date.now();
  } catch (err) {
    console.warn('[ClaudeAutoCLI] Error cargando claude_workspace_users:', err.message);
  }
  return cachedUsers;
}

async function findActiveClaudePersonalUserByPhone(rawPhoneOrJid) {
  const tail = normalizeTail10(rawPhoneOrJid);
  if (tail.length < 10) return null;
  const users = await loadActiveClaudeUsersCached(false);
  return users.find((u) => normalizeTail10(u.phone) === tail) || null;
}

const NON_TECHNICAL_EXCLUSION_REGEX =
  /\b(renovar|renovaci[oó]n|cu[aá]nto\s+(vale|cuesta)|precio|nequi|daviplata|bancolombia|comprobante|llave|bre-?v|netflix|disney|spotify|hbo|amazon|prime|crunchyroll|iptv|paramount|youtube|canva)\b/i;

const TECHNICAL_ERROR_REGEX =
  /(invalid\s+signature|thinking\s+block|block_binding|command\s+failed|powershell|dllimport|setcursorpos|mouse_event|syntaxerror|typeerror|referenceerror|http\s*(400|401|403|404|429|500|502|503|504)|timeout|timed\s*out|econnrefused|no\s+tiene\s+acceso\s+al\s+mouse|no\s+(mueve|funciona|sirve|abre|carga|responde|deja\s+ver)\s+(el\s+mouse|el\s+teclado|la\s+pantalla|claude|mis\s+chats|la\s+extensi[oó]n|el\s+conector|el\s+puente)|me\s+sali[oó]\s+(este\s+)?error|sale\s+(este\s+)?error|error\s+(en\s+)?claude|falla\s+(en\s+)?claude|bridge\.mjs|sheerit\.co\/claude|extensi[oó]n\s+de\s+chrome|conectar\s+pc|computer\s+use|\berror:\s*|\bbug\b)/i;

function isClaudePersonalTechnicalError(text) {
  const clean = String(text || '').trim();
  if (clean.length < 8) return false;
  if (NON_TECHNICAL_EXCLUSION_REGEX.test(clean) && !/(invalid\s+signature|command\s+failed|powershell|thinking\s+block|bridge\.mjs|sheerit\.co\/claude)/i.test(clean)) {
    return false;
  }
  return TECHNICAL_ERROR_REGEX.test(clean);
}

function parseAgyJsonOrText(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === 'object') {
      return String(parsed.response || parsed.result || parsed.output || parsed.text || s).trim();
    }
  } catch (_) {}
  return s;
}

async function dispatchClaudeIncidentToNeonCli({
  claudeUser,
  phone,
  chatId,
  messageText,
  recentHistory = '',
  client,
  adminGroupId = null
}) {
  if (!claudeUser || !claudeUser.id) return { dispatched: false, reason: 'no_user' };

  const existing = activeIncidentsByUser.get(claudeUser.id);
  if (existing && Date.now() - existing.startedAt < INCIDENT_COOLDOWN_MS) {
    existing.pendingNotes.push(String(messageText || '').slice(0, 600));
    console.log(`[ClaudeAutoCLI] Incidente ya en curso para ${claudeUser.display_name} (id=${claudeUser.id}); omitiendo spawn duplicado.`);
    return { dispatched: false, alreadyRunning: true };
  }

  activeIncidentsByUser.set(claudeUser.id, {
    startedAt: Date.now(),
    pendingNotes: []
  });

  const firstName = String(claudeUser.display_name || 'hola').trim().split(/\s+/)[0] || '';
  const clientAck = `🤖 Recibido${firstName ? `, ${firstName}` : ''}. Tu reporte ya fue *enviado al desarrollador*; en unos momentos se solucionará tu incidente y te avisamos por aquí mismo. 🙌`;

  if (client && chatId) {
    await client.sendMessage(chatId, clientAck).catch(() => {});
  }

  const notifyGroup = async (text) => {
    if (!client) return;
    const targets = [ERROR_GROUP_JID];
    if (adminGroupId && adminGroupId !== ERROR_GROUP_JID) targets.push(adminGroupId);
    for (const jid of targets) {
      try {
        await client.sendMessage(jid, text);
        break;
      } catch (_) {}
    }
  };

  await notifyGroup(
    `🤖 🚨 *INCIDENTE CLAUDE PERSONAL → CLI NEON (AUTO)*\n` +
    `👤 *Cliente:* ${claudeUser.display_name} (${claudeUser.username} · id=${claudeUser.id})\n` +
    `📱 *Teléfono:* ${phone}\n` +
    `⚙️ *Motor:* \`Gemini 4 Neon\` con \`nice -n 10\` (timeout 10 min)\n\n` +
    `💬 *Reporte:*\n${String(messageText || '').slice(0, 1000)}`
  );

  // Ejecutar agy CLI en segundo plano sin bloquear el event loop de WhatsApp
  setImmediate(async () => {
    try {
      const systemInstruction =
        'Eres el ingeniero senior autónomo de Sheerit Claude Workspace corriendo vía Antigravity CLI en /root/whatbot. ' +
        'REGLAS ESTRICTAS: ' +
        '1) NUNCA ejecutes pm2 restart ni pm2 start automáticamente (regla de oro del VPS). ' +
        '2) Enfócate únicamente en los archivos de Claude Workspace (routes/claudeWorkspaceRoutes.js, routes/claudePcBridgeRoutes.js, routes/claudeBrowserBridgeRoutes.js, claudeWorker.js). ' +
        '3) Diagnostica la causa raíz con evidencia real del código y logs, aplica la corrección mínima y segura, valida con `node --check` y crea un commit detallado en español en Git (sin push ni restart). ' +
        '4) Devuelve una respuesta clara en español con: Causa raíz, Archivos modificados, Commit hash (si aplica), y si requiere reiniciar `sheerit-claude`.';

      const prompt = [
        `Cliente de Claude Personal reportando incidente por WhatsApp:`,
        `- Nombre: ${claudeUser.display_name} (user_id=${claudeUser.id}, email=${claudeUser.username}, plan=${claudeUser.plan_name})`,
        `- Teléfono: ${phone}`,
        `- Reporte recibido:\n${String(messageText || '').slice(0, 2500)}`,
        recentHistory ? `- Historial reciente del chat:\n${String(recentHistory).slice(0, 2000)}` : '',
        `Investiga la causa raíz en el repositorio /root/whatbot, aplica la solución si corresponde en código, valida con node --check y haz commit local en español. Recuerda: NO reinicies PM2.`
      ].filter(Boolean).join('\n\n');

      const rawOut = await callAgyCli(prompt, systemInstruction, null, {
        models: NEON_MODELS,
        timeoutMs: CLAUDE_INCIDENT_TIMEOUT_MS
      });

      const summary = parseAgyJsonOrText(rawOut);
      if (summary) {
        await notifyGroup(
          `🤖 ✅ *DIAGNÓSTICO CLI NEON COMPLETADO (${claudeUser.display_name})*\n\n` +
          `${summary.slice(0, 3200)}\n\n` +
          `_Recuerda: no se reinició PM2 automáticamente. Revisa y autoriza reinicio si aplica._`
        );
      } else {
        const errInfo = getLastCliErrorDetails();
        await notifyGroup(
          `🤖 ⚠️ *CLI NEON SIN RESPUESTA PARA ${claudeUser.display_name}*\n` +
          `Detalle: ${errInfo ? JSON.stringify(errInfo).slice(0, 800) : 'Sin detalle'}`
        );
      }
    } catch (err) {
      console.error('[ClaudeAutoCLI] Error ejecutando CLI Neon:', err.message);
      await notifyGroup(
        `🤖 ❌ *Error en CLI Neon (${claudeUser.display_name}):*\n${String(err.message || err).slice(0, 600)}`
      );
    } finally {
      activeIncidentsByUser.delete(claudeUser.id);
    }
  });

  return { dispatched: true, userId: claudeUser.id };
}

module.exports = {
  findActiveClaudePersonalUserByPhone,
  isClaudePersonalTechnicalError,
  dispatchClaudeIncidentToNeonCli,
  NEON_MODELS,
  CLAUDE_INCIDENT_TIMEOUT_MS
};
