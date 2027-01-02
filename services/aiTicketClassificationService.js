/**
 * Clasificación periódica en lote de tickets pendientes con IA (caché en memoria/disco).
 * Extraído de index.js siguiendo el patrón Strangler Fig.
 */
function createAiTicketClassifier(ctx = {}) {
    const {
        getClient,
        getCurrentWhatsappStatus,
        userStates,
        classifiedTicketsCache,
        probablyFinishedTickets,
        aiTicketsSummaries,
        saveAiClassificationCache
    } = ctx;
    void getClient;

    let lastAiClassificationTime = 0;
    const AI_CLASSIFICATION_INTERVAL = 10 * 60 * 1000; // run classification every 10 minutes to protect LLM quotas

async function updateAiTicketsClassification() {
    try {
        if (!getClient() || (typeof getCurrentWhatsappStatus === 'function' && getCurrentWhatsappStatus() !== 'CONNECTED')) {
            // Omitir clasificacion por IA si el bot no esta activo en WhatsApp
            return;
        }
        const now = Date.now();
        if (now - lastAiClassificationTime < AI_CLASSIFICATION_INTERVAL) return;
        lastAiClassificationTime = now;

        // Build list of active tickets and determine delta
        const activeTickets = [];
        const ticketsToClassify = [];
        const currentActivePhones = new Set();

        const MAX_CLASSIFY_AGE_MS = 48 * 60 * 60 * 1000;
        const MAX_PAYMENT_CLASSIFY_AGE_MS = 4 * 60 * 60 * 1000;

        for (const [userId, state] of userStates.entries()) {
            if (!state) continue;
            const stateStr = typeof state === 'object' ? state.state : state;
            const pendingStates = ['waiting_human', 'awaiting_payment_confirmation', 'waiting_admin_confirmation'];
            if (!pendingStates.includes(stateStr)) continue;

            const stateTs = typeof state === 'object'
                ? Number(state.lastMessageTime || state.lastUpdated || state.updatedAt || state.timestamp || state.mutedAt || 0)
                : 0;
            if (!stateTs || (now - stateTs) > MAX_CLASSIFY_AGE_MS) continue;
            if (stateStr === 'awaiting_payment_confirmation' && (now - stateTs) > MAX_PAYMENT_CLASSIFY_AGE_MS) continue;

            const phone = userId.replace('@c.us', '');
            currentActivePhones.add(phone);

            let lastMessage = typeof state === 'object' ? (state.lastMessage || "") : "";
            let lastMessageTime = typeof state === 'object' ? (state.lastMessageTime || null) : null;
            let summary = "";

            if (typeof state === 'object') {
                if (state.state === 'awaiting_payment_confirmation') {
                    summary = "💸 Validando Pago";
                } else if (state.state === 'waiting_human' && state.advisorReason) {
                    summary = `🚨 Motivo: "${state.advisorReason}"`;
                } else if (state.items && state.items.length > 0) {
                    const itemNames = state.items.map(it => it.platform?.name || it.platformName || '').filter(Boolean).join(', ');
                    summary = `🛒 Interés: ${itemNames}`;
                }
            }

            const timeDiff = lastMessageTime ? `${Math.round((now - lastMessageTime) / 60000)}m ago` : "unknown";
            const ticketData = {
                phone,
                nombre: (typeof state === 'object' ? state.nombre : 'Cliente') || 'Cliente',
                lastMessage: lastMessage.substring(0, 200),
                summary,
                state: stateStr,
                time: timeDiff
            };

            activeTickets.push(ticketData);

            // Compare with cache
            const cached = classifiedTicketsCache.get(phone);
            if (!cached || cached.lastMessage !== ticketData.lastMessage || cached.state !== ticketData.state || cached.summary !== ticketData.summary) {
                ticketsToClassify.push(ticketData);
            }
        }

        // Clean up stale cache items
        let cacheDirty = false;
        for (const cachedPhone of classifiedTicketsCache.keys()) {
            if (!currentActivePhones.has(cachedPhone)) {
                classifiedTicketsCache.delete(cachedPhone);
                probablyFinishedTickets.delete(cachedPhone);
                aiTicketsSummaries.delete(cachedPhone);
                cacheDirty = true;
            }
        }

        if (ticketsToClassify.length === 0) {
            if (cacheDirty) saveAiClassificationCache();
            console.log(`[AI Classification Cache] No changes in active tickets. Skipping LLM classification call.`);
            return;
        }

        const batchToClassify = ticketsToClassify.slice(0, 20);
        console.log(`[AI Classification Cache] Classifying ${batchToClassify.length} of ${ticketsToClassify.length} pending tickets (${activeTickets.length} total active).`);

        const { callDeepSeek } = require('../aiService');
        const prompt = `Analiza la siguiente lista de tickets de soporte técnico y ventas en formato JSON:
${JSON.stringify(batchToClassify, null, 2)}

Realiza dos tareas:
1. Determina cuáles de ellos están **probablemente terminados o solucionados** y ya no requieren atención inmediata de un asesor (ej. agradecimientos rápidos, respuestas afirmativas simples o inactividad tras resolver).
   *REGLAS MUY IMPORTANTES PARA DETERMINAR SI UN TICKET ESTÁ TERMINADO:*
   - Si un ticket tiene state "waiting_human" (en cola de espera de asesor humano), "awaiting_payment_confirmation" (esperando validación de pago) o "waiting_admin_confirmation", y el último mensaje es del cliente pidiendo ayuda, reclamando, saludando o consultando, NUNCA lo consideres como terminado. Estos tickets requieren atención obligatoria.
   - Solo puedes marcar como terminados (probablyFinished) aquellos tickets donde el cliente dice gracias, se despide, confirma que ya quedó solucionado, o tras una resolución explícita no ha vuelto a escribir nada relevante.
2. Genera para **CADA ticket** un resumen descriptivo en español de 3 a 5 palabras explicando el motivo real o falla técnica reportada basándote en su "lastMessage" o "summary" (ej. "Pide código de Disney", "Netflix caída de hogar", "Actualizar hogar Netflix", "Problema de facturación", "Pregunta por catálogo"). Si el cliente menciona hogar, televisión, smart tv o actualización de red en Netflix, prioriza guiar con el paso a paso de actualizar hogar. Si el "summary" ya contiene un motivo manual claro (como Pago o Interés), consérvalo.

Devuelve **únicamente** un objeto JSON estructurado así (sin marcas markdown de bloque):
{
  "probablyFinished": [],
  "summaries": {
    "573166568300": "Falla Netflix Hogar",
    "573185160611": "Solicita código Disney"
  }
}`;

        let responseJson = null;
        try {
            responseJson = await callDeepSeek(prompt, "Eres un analista experto de soporte técnico que resume problemas en 3 a 5 palabras. Responde exclusivamente con el JSON solicitado.", true);
        } catch (dsErr) {
            console.warn('[AI Classification] Error invocando DeepSeek:', dsErr.message);
        }
        const parsed = typeof responseJson === 'object' ? responseJson : JSON.parse(responseJson.replace(/```json/g, '').replace(/```/g, '').trim());

        if (parsed) {
            // Remove previous finished status for reclassified tickets before merging new results
            ticketsToClassify.forEach(t => {
                probablyFinishedTickets.delete(t.phone);
            });

            if (Array.isArray(parsed.probablyFinished)) {
                parsed.probablyFinished.forEach(p => probablyFinishedTickets.add(String(p)));
            }
            if (parsed.summaries && typeof parsed.summaries === 'object') {
                for (const [phone, sum] of Object.entries(parsed.summaries)) {
                    aiTicketsSummaries.set(phone, sum);
                }
            }

            // Update cache for these tickets
            ticketsToClassify.forEach(t => {
                classifiedTicketsCache.set(t.phone, {
                    lastMessage: t.lastMessage,
                    state: t.state,
                    summary: t.summary
                });
            });

            saveAiClassificationCache();
            console.log(`[AI Classification Cache] Re-classified ${ticketsToClassify.length} tickets. Cache size: ${classifiedTicketsCache.size}. Probably finished total: ${probablyFinishedTickets.size}`);
        }
    } catch (err) {
        console.error("[AI Classification] Error running AI batch classification:", err.message);
    }
}

    return { updateAiTicketsClassification };
}

module.exports = {
    createAiTicketClassifier
};
