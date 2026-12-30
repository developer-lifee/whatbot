/**
 * Cola global secuencial anti-spam y safeReply() para evitar respuestas tardías/vacías.
 * Extraído de index.js siguiendo el patrón Strangler Fig.
 */
function createSupportQueueService(ctx = {}) {
    const { messageQueues, processIncomingMessage, safeSendOverride = null } = ctx;

async function safeReply(message, content, userId) {
    if (!content || typeof content !== 'string') {
        console.log(`[Safe Reply] 🛑 Omitiendo contenido no válido.`);
        return null;
    }
    const stripped = content.replace(/🤖|👍|👋|\s/g, '');
    if (stripped.length === 0) {
        console.log(`[Safe Reply] 🛑 Omitiendo respuesta vacía o emoji suelto: "${content}"`);
        return null;
    }
    if (userId && !String(userId).includes('@g.us') && typeof messageQueues !== 'undefined' && messageQueues.has(userId)) {
        const pendingQueue = messageQueues.get(userId);
        if (pendingQueue && Array.isArray(pendingQueue.messages) && pendingQueue.messages.length > 0) {
            console.log(`[Safe Reply] 🛑 Omitiendo respuesta tardía para @${String(userId).replace('@c.us', '')}: hay ${pendingQueue.messages.length} mensaje(s) nuevo(s) en cola.`);
            return null;
        }
    }
    const safeSendFn = typeof safeSendOverride === 'function' ? safeSendOverride : require('../billingService').safeSend;
    return await safeSendFn(message, content, userId);
}

// Cola global secuencial para procesar mensajes con delays anti-spam entre usuarios
const globalMessageQueue = [];
let isProcessingGlobalQueue = false;

async function addToGlobalProcessingQueue(userId, batch) {
    // Descartar lotes vacíos de sincronización/sistema antes de encolarlos para no trabar la cola con delays al cambiar de número
    const msgsArr = Array.isArray(batch) ? batch : (batch ? [batch] : []);
    const getMsgText = (m) => String((m && (m.body || (m._data && (m._data.body || m._data.caption)) || m.caption)) || '').trim();
    const actionableTypes = ['chat', 'image', 'video', 'ptt', 'audio', 'document', 'sticker', 'location', 'vcard'];
    for (const m of msgsArr) {
        if (m && !m.body && getMsgText(m)) m.body = getMsgText(m);
    }
    const hasActionableMsg = msgsArr.some(m => m && (getMsgText(m) !== '' || m.hasMedia || actionableTypes.includes(m.type)));
    if (!hasActionableMsg) {
        console.warn(`[Global Queue] ⚠️ Lote descartado sin contenido accionable para @${String(userId).replace('@c.us', '')} (tipos: ${msgsArr.map(m => m && m.type).join(',') || 'n/a'}).`);
        return;
    }
    globalMessageQueue.push({ userId, batch });
    triggerGlobalQueueProcessing();
}

let globalQueueLastTick = 0;
async function triggerGlobalQueueProcessing() {
    // Watchdog: si la bandera quedó trabada más de 3 minutos sin avanzar, liberarla para no dejar clientes sin respuesta
    if (isProcessingGlobalQueue && globalQueueLastTick && (Date.now() - globalQueueLastTick > 3 * 60 * 1000)) {
        console.warn('[Global Queue] ⚠️ Cola trabada >3 min. Liberando bandera isProcessingGlobalQueue.');
        isProcessingGlobalQueue = false;
    }
    if (isProcessingGlobalQueue) return;
    isProcessingGlobalQueue = true;
    globalQueueLastTick = Date.now();

    while (globalMessageQueue.length > 0) {
        const item = globalMessageQueue.shift();
        globalQueueLastTick = Date.now();
        try {
            console.log(`[Global Queue] Procesando lote para @${item.userId.replace('@c.us', '')}. Quedan en cola: ${globalMessageQueue.length}`);
            
            // Timeout de seguridad de 60s para que un mensaje trabado nunca bloquee al resto de clientes
            await Promise.race([
                processIncomingMessage(item.batch),
                new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout procesando lote (60s)")), 60000))
            ]);

            // Si quedan elementos en la cola, esperamos un delay humano de seguridad (2 a 5 segundos) antes del siguiente
            if (globalMessageQueue.length > 0) {
                const delay = Math.floor(Math.random() * 3000) + 2000;
                console.log(`[Global Queue] Esperando delay de seguridad de ${(delay / 1000).toFixed(1)}s antes de procesar el siguiente usuario...`);
                await new Promise(resolve => setTimeout(resolve, delay));
            }
        } catch (err) {
            console.error(`[Global Queue] Error procesando lote para @${item.userId}:`, err.message);
        }
    }

    isProcessingGlobalQueue = false;
}

    return {
        safeReply,
        addToGlobalProcessingQueue,
        triggerGlobalQueueProcessing,
        getQueueLength: () => globalMessageQueue.length
    };
}

module.exports = {
    createSupportQueueService
};
