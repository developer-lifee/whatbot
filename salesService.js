const { parsePurchaseIntent, parsePlanSelection } = require('./aiService');
const { fetchRawData, getPricingRules } = require('./apiService');

const PLATFORMS_URL = 'https://sheerit.co/data/platforms.json';
const fs = require('fs');
const path = require('path');

const DEFERRAL_PAUSE_REGEX = /\b(te aviso|consulto|consultar|lo pienso|lo voy a pensar|despu[eé]s te|luego te|m[aá]s tarde|ahora no|ahorita no|te confirmo luego|te confirmo despu[eé]s|d[eé]jame ver|dejame ver)\b/i;
const PRODUCT_QUESTION_REGEX = /\?|\b(cu[aá]ntas?|pantallas?|dispositivos?|perfiles?|c[oó]mo funciona|qu[eé] incluye|es compartid|puedo usar|las 4|simult[aá]ne)\b/i;

function extractMentionedPriceFromText(text) {
  if (!text) return null;
  const raw = String(text).toLowerCase();
  const kMatch = raw.match(/\b(\d{1,3})\s*(?:mil|k)\b/i);
  if (kMatch) {
    const val = parseInt(kMatch[1], 10);
    if (val >= 3 && val <= 999) return val * 1000;
  }
  const numMatch = raw.match(/\$?\s*(\d{1,3}(?:[.,]\d{3})+|\d{4,6})\b/);
  if (numMatch) {
    const digits = parseInt(numMatch[1].replace(/[.,]/g, ''), 10);
    if (digits >= 3000 && digits <= 500000) return digits;
  }
  return null;
}

function matchPlanByPrice(platform, candidatePrice) {
  if (!platform || !Array.isArray(platform.plans) || !candidatePrice) return null;
  return platform.plans.find(p => Math.abs((Number(p.price) || 0) - Number(candidatePrice)) <= 500) || null;
}

function findPlatformByName(platformName, platforms) {
  if (!platformName || !platforms) return null;
  const rawLower = platformName.toLowerCase().trim();
  let targetPlatform = rawLower.replace(/[^a-z0-9]/g, '');
  
  const PLATFORM_ALIASES = {
    'amazon': 'prime video',
    'prime': 'prime video',
    'amazon prime': 'prime video',
    'amazonprime': 'prime video',
    'hbo': 'max',
    'hbomax': 'max',
    'disney': 'disney',
    'disney+': 'disney',
    'disney +': 'disney',
    'disneyplus': 'disney',
    'disney plus': 'disney',
    'disney premium': 'disney',
    'disney standard': 'disney',
    'star': 'disney',
    'starplus': 'disney',
    'star plus': 'disney',
    'm365': 'microsoft 365',
    'office': 'microsoft 365',
    'office 365': 'microsoft 365',
    'apple': 'apple one',
    'appletv': 'apple one',
    'apple tv': 'apple one',
    'appleone': 'apple one'
  };

  for (const aliasKey in PLATFORM_ALIASES) {
    const cleanKey = aliasKey.replace(/[^a-z0-9]/g, '');
    if (targetPlatform === cleanKey || targetPlatform.includes(cleanKey) || cleanKey.includes(targetPlatform)) {
      targetPlatform = PLATFORM_ALIASES[aliasKey].toLowerCase().replace(/[^a-z0-9]/g, '');
      break;
    }
  }

  // 1. Coincidencia limpia directa o inclusión
  let match = platforms.find(p => {
    const pClean = p.name.toLowerCase().replace(/[^a-z0-9]/g, '');
    return pClean === targetPlatform || pClean.includes(targetPlatform) || targetPlatform.includes(pClean);
  });

  if (match) return match;

  // 2. Coincidencia por raíz principal
  const roots = ['disney', 'netflix', 'max', 'hbo', 'spotify', 'youtube', 'apple', 'prime', 'vix', 'microsoft', 'office', 'chatgpt', 'crunchyroll', 'claude', 'capcut', 'canva', 'duolingo', 'paramount'];
  for (const r of roots) {
    if (rawLower.includes(r)) {
      const searchKey = (r === 'office' || r === 'm365') ? 'microsoft' : r;
      match = platforms.find(p => p.name.toLowerCase().includes(searchKey));
      if (match) return match;
    }
  }

  return null;
}

async function getPlatforms() {
  const localPath = path.join(__dirname, 'platforms.json');
  try {
    let platforms = [];
    // 1. Priorizar catálogo vivo en MariaDB (incluye planes nuevos como Gemini Ultra $80.000 / $100.000)
    try {
      const { getPlatformsFromDb } = require('./platformsDbService');
      const dbPlatforms = await getPlatformsFromDb();
      if (Array.isArray(dbPlatforms) && dbPlatforms.length > 0) {
        platforms = dbPlatforms;
      }
    } catch (dbErr) {
      console.warn('[Sales Service] Error leyendo plataformas desde MariaDB, usando URL/local:', dbErr.message);
    }

    // 2. Fallback a URL pública solo si MariaDB devolvió vacío o falló
    if (!platforms || platforms.length === 0) {
      const response = await fetch(PLATFORMS_URL);
      if (!response.ok) throw new Error('Failed to fetch platforms');
      platforms = await response.json();
    }

    // Guardar copia local de respaldo actualizada asíncronamente
    fs.writeFile(localPath, JSON.stringify(platforms, null, 2), (err) => {
        if (err) console.error('[Sales Service] Error guardando respaldo de platforms.json:', err.message);
    });

    // --- POST-PROCESAMIENTO: REGLAS DE NEGOCIO PERSONALIZADAS ---
    platforms = platforms.map(p => {
        if (p.name === 'Spotify') {
            p.plans = p.plans.map(plan => {
                // El plan de 8000 es el Owner (proporcionado por nosotros)
                if (plan.price === 8000) {
                    plan.name = "Spotify Owner (Proporcionado)";
                    plan.detalles = "Plan familiar donde nosotros te entregamos el acceso de dueño. Ideal para revendedores.";
                } 
                // El plan de 10000 es el Individual (cuenta propia)
                else if (plan.price === 10000) {
                    plan.name = "Spotify Individual (Cuenta Propia)";
                    plan.detalles = "Activamos el premium directamente en tu correo personal. Privacidad total.";
                }
                return plan;
            });
        }
        return p;
    });

    return platforms;
  } catch (error) {
    console.warn('[Sales Service] No se pudo obtener plataformas remotas, intentando local...');
    try {
        if (fs.existsSync(localPath)) {
            const localData = fs.readFileSync(localPath, 'utf8');
            return JSON.parse(localData);
        }
    } catch (localError) {
        console.error('[Sales Service] Error crítico cargando plataformas locales:', localError.message);
    }
    return [];
  }
}

/**
 * Verifica disponibilidad de stock para Netflix Extra
 */
async function checkNetflixExtraStock() {
    try {
        const data = await fetchRawData();
        // Criterio: Filas que digan "EXTRA" y no tengan número ni Nombre ni customer mail
        const availableExtra = data.filter(d => {
            const isExtra = (d.Streaming || "").toLowerCase().includes('extra');
            const hasNoCustomer = !d.numero && !d.Nombre && (!d["customer mail"] || d["customer mail"].trim() === "" || d["customer mail"] === " ");
            return isExtra && hasNoCustomer;
        });
        return availableExtra.length > 0;
    } catch (e) {
        console.error("[Stock Check] Error:", e.message);
        return true; // Fallback optimista para no bloquear ventas si la API falla
    }
}

async function startPurchaseProcess(message, userId, userStates) {
  const platforms = await getPlatforms();
  if (platforms.length === 0) {
    await message.reply("🤖 No se pudieron cargar las plataformas. Inténtalo más tarde.");
    userStates.delete(userId);
    return;
  }
  let reply = "🌟 *¡Claro que sí! Tenemos disponibilidad inmediata para la mayoría de nuestras plataformas.* 🚀\n\nAquí tienes nuestra lista de precios actualizada:\n\n";
  platforms.forEach((p) => {
    const minPrice = (p.plans && p.plans.length > 0) ? Math.min(...p.plans.map(pl => pl.price)) : (p.price || 0);
    reply += `• *${p.name}* - Desde $${minPrice}\n`;
  });

  reply += '\n🤖 *¿Qué te gustaría activar hoy?* Escribe los nombres de las plataformas (ej. Netflix, Disney+).\n\n💡 *Dato Pro:* Si pagas usando nuestro **QR de Negocios**, yo mismo valido tu pago y te entrego la cuenta en segundos. 🤖⚡';
  await message.reply(reply);
  const existing = userStates.get(userId);
  const stateData = typeof existing === 'object' ? { ...existing, state: 'awaiting_purchase_platforms' } : { state: 'awaiting_purchase_platforms' };
  userStates.set(userId, stateData);
}

/**
 * Obtiene el historial de mensajes formateado para la IA.
 * @param {Message} message - El mensaje actual.
 * @param {number} limit - Cantidad de mensajes a recuperar.
 * @returns {Promise<string>}
 */
async function getChatHistoryText(message, limit = 25) {
  let chatHistoryText = "";
  try {
    if (!message) return "";
    let chat = null;
    if (typeof message.getChat === 'function') {
      chat = await message.getChat().catch(() => null);
    } else if (typeof global !== 'undefined' && global.client) {
      const targetId = message.from || message.to;
      if (targetId) chat = await global.client.getChatById(targetId).catch(() => null);
    }
    if (!chat) return "";

    let messages = [];
    
    // Evitar fetchMessages en ciertos casos problemáticos
    const fromId = (message.from || "");
    if (!fromId.includes('status@broadcast')) {
        messages = await safeFetchMessages(chat, limit);
    }
    
    // Filtramos el mensaje actual para que no aparezca duplicado en el historial previo
    const history = (messages || []).filter(m => {
        if (!m || !m.id || !message || !message.id) return false;
        return m.id._serialized !== message.id._serialized;
    });
    
    const now = new Date();
    const dateStr = now.toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' });
    chatHistoryText += `[Fecha/Hora actual del sistema: ${dateStr}, ${now.toLocaleTimeString('es-CO')}]\n\nHistorial reciente:\n`;
    
    chatHistoryText += history.map(m => {
      const d = new Date(m.timestamp * 1000);
      const mDateStr = d.toLocaleDateString('es-ES', { day: 'numeric', month: 'short' });
      const mTimeStr = d.toLocaleTimeString('es-CO');
      const senderLabel = m.fromMe ? (m.body && m.body.includes('🤖') ? 'Bot' : 'Asesor Humano (Atención Manual)') : 'Usuario';
      return `[${mDateStr}, ${mTimeStr}] ${senderLabel}: ${m.body || ''}`;
    }).join('\n');
    
    const currentMsgDate = new Date(message.timestamp * 1000);
    const currDateStr = currentMsgDate.toLocaleDateString('es-ES', { day: 'numeric', month: 'short' });
    const currTimeStr = currentMsgDate.toLocaleTimeString('es-CO');
    chatHistoryText += `\n[${currDateStr}, ${currTimeStr}] Usuario (Mensaje Actual): ${message.combinedBody || message.body || ''}`;
  } catch (err) {
    console.error("Error fetching chat history", err.message);
  }
  return chatHistoryText;
}

/**
 * Encapsula fetchMessages con manejo de errores y fallback al Store para evitar pérdida de mensajes.
 */
async function safeFetchMessages(chat, limit) {
    try {
        if (!chat) return [];
        await chat.syncHistory().catch(() => {});
        let msgs = await chat.fetchMessages({ limit }).catch(() => []);
        if (msgs && msgs.length > 0) return msgs;

        // Fallback robusto directo desde el Store del navegador si fetchMessages vino vacío
        if (chat.client && chat.client.pupPage && chat.id && chat.id._serialized) {
            const Message = require('whatsapp-web.js/src/structures/Message');
            const rawModels = await chat.client.pupPage.evaluate((chatId, maxLimit) => {
                try {
                    const c = window.Store.Chat.get(chatId);
                    if (!c || !c.msgs) return [];
                    const models = c.msgs.getModelsArray();
                    const filtered = models.filter(m => !m.isNotification);
                    const sliced = filtered.slice(-maxLimit);
                    return sliced.map(m => window.WWebJS ? window.WWebJS.getMessageModel(m) : null).filter(Boolean);
                } catch (e) {
                    return [];
                }
            }, chat.id._serialized, limit);

            if (rawModels && rawModels.length > 0) {
                return rawModels.map(m => new Message(chat.client, m));
            }
        }
        return msgs || [];
    } catch (err) {
        console.error(`[SAFE FETCH] Error en ${chat.id?._serialized}:`, err.message);
        return [];
    }
}

async function handleSubscriptionInterest(message, userId, userStates, client, GROUP_ID) {
  const mensaje = message.combinedBody || message.body;

  const chatHistoryText = await getChatHistoryText(message);
  const intent = await parsePurchaseIntent(mensaje, chatHistoryText);
  console.log("[DEBUG] AI Intent Result:", JSON.stringify(intent, null, 2));
  const { items, statedPrice, subscriptionType, empathyGreeting } = intent;

  if (!items || items.length === 0) {
    const cleanText = (mensaje || "").toLowerCase().trim();
    const isSimpleGreeting = /^(hola|buenas|buenos d[ií]as|buenas tardes|buenas noches|hey|que tal|qué tal)\b/i.test(cleanText) && cleanText.length < 25;

    if (!isSimpleGreeting) {
      // Si el usuario hizo una pregunta o consulta (ej: "¿Tienes cuentas pro individuales?", "¿Qué incluye el plan?"),
      // respondemos directamente usando la IA empática y base de conocimiento con el historial de la conversación.
      const { generateEmpatheticFallback } = require('./aiService');
      const fallback = await generateEmpatheticFallback(mensaje, false, chatHistoryText, null, [], userId, userStates);
      if (fallback && fallback.replyMessage) {
        let cleanReply = fallback.replyMessage;
        // En consultas comerciales, NO forzar turnos de cola ni promesas de asesor si el cliente no pidió asesor
        const wantsAdvisor = cleanText.includes('asesor') || cleanText.includes('humano') || cleanText === '5';
        if (!wantsAdvisor) {
          cleanReply = cleanReply
            .replace(/\n*📌\s*\*?Tu turno en la cola de espera:\*?[^\n\.]*[\n\.]*/gi, '')
            .replace(/dejo tu caso para que un asesor lo eval[uú]e/gi, 'si de todas formas deseas que un asesor lo evalúe, puedes pedirlo escribiendo *asesor*');
        }
        if (!cleanReply.includes('🤖')) {
          cleanReply = `🤖 ${cleanReply.trim()}`;
        }
        await message.reply(cleanReply);
        return;
      }
    }

    let replyMsg = "";
    if (empathyGreeting && empathyGreeting.trim().length > 0) {
      const greetingText = empathyGreeting.trim();
      const prefixedGreeting = greetingText.includes('🤖') ? greetingText : `🤖 ${greetingText}`;
      replyMsg = `${prefixedGreeting}\n\n¿En qué plataforma o servicio estás interesad@ hoy? (Tenemos Netflix, YouTube Premium, Disney+, Spotify, HBO Max, Prime Video, etc.) 😊`;
    } else {
      if (isSimpleGreeting) {
        replyMsg = "🤖 ¡Hola! Buenas tardes. 😊 Bienvenid@ a Sheerit. ¿En qué plataforma o servicio estás interesad@ hoy? (Tenemos Netflix, YouTube Premium, Disney+, Spotify, HBO Max, Prime Video, etc.)";
      } else {
        replyMsg = "🤖 ¡Hola! 😊 ¿En qué plataforma estás interesad@ hoy? Por favor indícame cuál deseas adquirir o renovar (Netflix, YouTube, Disney+, Spotify, etc.) para darte todos los detalles.";
      }
    }
    await message.reply(replyMsg);
    return;
  }

  const platforms = await getPlatforms();
  let selectedItems = [];
  let invalidElements = [];
  const inferredPriceFromMsg = statedPrice || extractMentionedPriceFromText(mensaje);

  items.forEach(item => {
    if (!item || !item.platform) return;
    const platform = findPlatformByName(item.platform, platforms);

    if (platform) {
      let plan = null;
      if (item.plan) {
        const targetPlan = item.plan.toLowerCase().replace(/[^a-z0-9]/g, '');
        plan = platform.plans.find(p => p.name.toLowerCase().replace(/[^a-z0-9]/g, '').includes(targetPlan));
      }
      if (!plan && inferredPriceFromMsg) {
        plan = matchPlanByPrice(platform, inferredPriceFromMsg);
      }
      selectedItems.push({ platform, chosenPlan: plan, originalItem: item });
    } else {
      invalidElements.push(item.platform);
    }
  });

  // Si el cliente está haciendo una pregunta informativa (ej. "¿Cuántas pantallas son?"), responder la duda con sentido común y tono vendedor antes de encerrarlo en el menú numérico
  const isProductQuestion = PRODUCT_QUESTION_REGEX.test(mensaje || '');
  const isReadyToPay = /\b(env[ií]a(me)?\s+(medios|la cuenta|llave)|voy a pagar|quiero pagar|listo para pagar|dame los datos para pagar)\b/i.test(mensaje || '');
  if (isProductQuestion && !isReadyToPay && selectedItems.length > 0) {
    try {
      const { generateEmpatheticFallback } = require('./aiService');
      const fallback = await generateEmpatheticFallback(mensaje, false, chatHistoryText, null, [], userId, userStates);
      if (fallback && fallback.replyMessage) {
        let cleanReply = fallback.replyMessage
          .replace(/\n*📌\s*\*?Tu turno en la cola de espera:\*?[^\n\.]*[\n\.]*/gi, '');
        if (!cleanReply.includes('🤖')) {
          cleanReply = `🤖 ${cleanReply.trim()}`;
        }
        await message.reply(cleanReply);
        return;
      }
    } catch (qErr) {
      console.warn('[salesService] Error resolviendo duda comercial con fallback IA:', qErr.message);
    }
  }

  // Verificar disponibilidad general antes de armar la respuesta
  // Si el cliente expresa intención de renovación o ya viene en flujo de renovación, no bloquear por falta de cupos de compras nuevas
  const existingUserState = userStates.get(userId);
  const lowerMensaje = (mensaje || '').toLowerCase();
  const isRenewalIntent = Boolean(
    (existingUserState && typeof existingUserState === 'object' && existingUserState.isRenewal) ||
    /\b(renovar|renovaci[oó]n|renuevo|seguir\s+con|continuar\s+con)\b/i.test(lowerMensaje)
  );

  const { getPlatformAvailability } = require('./availabilityService');
  let availableItems = [];
  let unavailableItems = [];
  let nonImmediatePlats = [];

  for (const s of selectedItems) {
    if (!s.chosenPlan && Array.isArray(s.platform.plans) && s.platform.plans.length > 1) {
      let hasAnyAvailablePlan = false;
      let hasImmediatePlan = false;
      let lastReason = 'Sin disponibilidad en este momento';

      for (const pl of s.platform.plans) {
        const plAvail = await getPlatformAvailability(`${s.platform.name} ${pl.name}`);
        if (plAvail.available !== false) {
          hasAnyAvailablePlan = true;
          if (plAvail.immediate) {
            hasImmediatePlan = true;
          }
        } else if (plAvail.reason) {
          lastReason = plAvail.reason;
        }
      }

      if (!hasAnyAvailablePlan && !isRenewalIntent) {
        unavailableItems.push({ item: s, reason: lastReason });
      } else {
        availableItems.push(s);
        if (!hasImmediatePlan && !isRenewalIntent) {
          nonImmediatePlats.push(s.platform.name);
        }
      }
    } else {
      const planName = s.chosenPlan ? `${s.platform.name} ${s.chosenPlan.name}` : s.platform.name;
      const avail = await getPlatformAvailability(planName);
      if (avail.available === false && !isRenewalIntent) {
        unavailableItems.push({ item: s, reason: avail.reason || 'Sin disponibilidad en este momento' });
      } else {
        availableItems.push(s);
        if (!avail.immediate && !isRenewalIntent) {
          nonImmediatePlats.push(s.platform.name);
        }
      }
    }
  }

  // Si todas las plataformas o planes solicitados no están disponibles
  if (unavailableItems.length > 0 && availableItems.length === 0) {
    // Helper para evitar nombres duplicados ej. "Claude Pro & Claude Max Claude Pro 5x"
    const formatCleanPlanLabel = (platformName, planName) => {
      const pName = String(platformName || '').trim();
      const plName = String(planName || '').trim();
      if (!plName) return pName;
      const firstWord = pName.split(/[\s&/]+/)[0].toLowerCase();
      if (firstWord.length >= 3 && plName.toLowerCase().includes(firstWord)) {
        return plName;
      }
      return `${pName} ${plName}`;
    };

    const allGenericQueries = unavailableItems.every(u => !u.item.chosenPlan);

    // Separar los planes de cada plataforma en disponibles y agotados
    const availablePlans = [];
    const soldOutPlans = [];
    for (const u of unavailableItems) {
      if (u.item.platform && Array.isArray(u.item.platform.plans)) {
        for (const pl of u.item.platform.plans) {
          if (!u.item.chosenPlan || pl.id !== u.item.chosenPlan.id) {
            const plAvail = await getPlatformAvailability(`${u.item.platform.name} ${pl.name}`);
            const numPrice = parseInt(pl.price) || 0;
            const formatted = numPrice > 0 ? `$${numPrice.toLocaleString('es-CO')} COP` : `$${pl.price}`;
            const cleanLabel = formatCleanPlanLabel(u.item.platform.name, pl.name);
            const detailText = (pl.detalles || (Array.isArray(pl.characteristics) && pl.characteristics[0]) || '').trim();
            const planEntry = { label: cleanLabel, price: formatted, details: detailText, platformName: u.item.platform.name };

            if (plAvail.available !== false) {
              availablePlans.push(planEntry);
            } else {
              soldOutPlans.push(planEntry);
            }
          }
        }
      }
    }

    // Si el cliente preguntó en general (ej: "¿tienes Claude?" o "Gemini dime los planes") sin elegir un plan específico
    // y SÍ hay planes disponibles o planes en catálogo, responder mostrando disponibles y también los agotados para informar todo el catálogo.
    if (allGenericQueries && availablePlans.length > 0) {
      const platformNames = [...new Set(unavailableItems.map(u => u.item.platform.name))].join(', ');
      let availMsg = `🤖 ¡Sí! Hoy tenemos disponible *${platformNames}* en los siguientes planes:\n\n`;
      for (const alt of availablePlans) {
        availMsg += `• *${alt.label}* — ${alt.price}\n`;
        if (alt.details) {
          availMsg += `  _${alt.details}_\n`;
        }
      }
      if (soldOutPlans.length > 0) {
        availMsg += `\n⏳ *Planes temporalmente sin cupos (agotados hoy):*\n`;
        for (const so of soldOutPlans) {
          availMsg += `• *${so.label}* — ${so.price}\n`;
          if (so.details) {
            availMsg += `  _${so.details}_\n`;
          }
        }
      }
      const hasMultiplierNames = [...availablePlans, ...soldOutPlans].some(a => /\d+\s*x\b/i.test(a.label));
      if (hasMultiplierNames) {
        availMsg += `\n💡 _Nota: los valores como "5x", "20x" o "50x" indican cuántas veces más mensajes y capacidad de uso tienes frente a una cuenta gratuita._\n`;
      }
      availMsg += `\n¿Cuál de estos planes disponibles te gustaría activar? 😊`;
      await message.reply(availMsg);
      return;
    }

    let unavailMsg = `🤖 Lo sentimos mucho, en este momento no tenemos cupos libres ni disponibilidad para compras nuevas de:\n`;
    for (const u of unavailableItems) {
      unavailMsg += `• *${u.item.platform.name}${u.item.chosenPlan ? ' (' + u.item.chosenPlan.name + ')' : ''}* - ${u.reason}\n`;
    }

    if (availablePlans.length > 0) {
      unavailMsg += `\n💡 *Opciones alternativas disponibles hoy:*\n`;
      for (const alt of availablePlans) {
        unavailMsg += `• *${alt.label}* — ${alt.price}${alt.details ? ` _(${alt.details})_` : ''}\n`;
      }
      if (soldOutPlans.length > 0) {
        unavailMsg += `\n⏳ *Otros planes temporalmente sin cupos:*\n`;
        for (const so of soldOutPlans) {
          unavailMsg += `• *${so.label}* — ${so.price}${so.details ? ` _(${so.details})_` : ''}\n`;
        }
      }
      unavailMsg += `\n¿Te gustaría activar alguna de las opciones disponibles?`;
    } else {
      unavailMsg += `\nTe avisaremos tan pronto tengamos nuevos cupos disponibles. 😊`;
    }
    await message.reply(unavailMsg);
    return;
  }

  // Si algunas están disponibles y otras no, notificar la exclusión de las no disponibles
  let availabilityNotice = "";
  if (unavailableItems.length > 0) {
    availabilityNotice = `⚠️ *Nota:* En este momento no hay cupos de: ${unavailableItems.map(u => `*${u.item.platform.name}${u.item.chosenPlan ? ' (' + u.item.chosenPlan.name + ')' : ''}*`).join(', ')}. Continuamos con los demás servicios de tu pedido:\n\n`;
    selectedItems = availableItems;
  }

  let consolidatedResponse = "";

  if (invalidElements.length > 0) {
    consolidatedResponse += `🤖 Lo siento, de momento no manejamos: ${invalidElements.join(', ')}.\n`;
    if (selectedItems.length === 0) {
      consolidatedResponse += `\nPero no te preocupes, un asesor humano te contactará pronto para ver si podemos ayudarte con algo más o conseguirte esa cuenta. 😊`;
      await message.reply(consolidatedResponse);
      userStates.set(userId, { state: 'waiting_human', waitingCount: 1 });
      return;
    }
    consolidatedResponse += `\nPero ¡buena noticia! Sí podemos ayudarte con el resto de tu pedido:\n\n`;
  } else {
    // Si hay plataformas no inmediatas/sin stock, apagamos el saludo optimista de la IA
    consolidatedResponse = (empathyGreeting && nonImmediatePlats.length === 0) 
      ? `🤖 ${empathyGreeting}\n\n${availabilityNotice}Entendido, buscas:\n` 
      : `🤖 ${availabilityNotice}Entendido, buscas:\n`;
  }

  let calculatedTotal = 0;
  let plansToClarify = [];

  for (const s of selectedItems) {
    if (s.chosenPlan) {
      calculatedTotal += s.chosenPlan.price;
      consolidatedResponse += `- ${s.platform.name} (${s.chosenPlan.name}): $${s.chosenPlan.price}\n`;
    } else {
      if (s.platform.plans.length > 1) {
          plansToClarify.push(s.platform);
      } else {
          const defaultPlan = s.platform.plans[0];
          calculatedTotal += defaultPlan.price;
          s.chosenPlan = defaultPlan; 
          consolidatedResponse += `- ${s.platform.name}: $${defaultPlan.price}\n`;
      }
    }
  }

  // Si hay planes que aclarar, usamos el flujo estándar de selección de planes
  if (plansToClarify.length > 0) {
      userStates.set(userId, { 
          ...userStates.get(userId), 
          state: 'selecting_plans', 
          selected: selectedItems, 
          currentIndex: 0,
          subscriptionType: subscriptionType || 'mensual'
      });
      await showPlanSelection(message, userId, userStates);
      return;
  }

  const activeRules = await getPricingRules();

  const numPlatforms = selectedItems.length;
  const discountPerItem = numPlatforms > 1 ? ((numPlatforms - 1) * activeRules.discountPerPlatform) / numPlatforms : 0;
  
  if (numPlatforms > 1) {
    const totalComboDiscount = (numPlatforms - 1) * activeRules.discountPerPlatform;
    consolidatedResponse += `\nDescuento por combo: -$${totalComboDiscount}\n`;
  }

  let finalCalculatedTotal = 0;
  for (const s of selectedItems) {
    const tier = s.platform.discountTier || 'A';
    const tierRules = activeRules.durationDiscounts[tier] || activeRules.durationDiscounts['A'];
    const durationRule = tierRules[subscriptionType || 'mensual'] || tierRules['mensual'];
    const months = durationRule.months || 1;
    const factor = durationRule.factor || 1.0;
    
    // Ponderar el precio unitario base mensual descontando la parte proporcional del combo
    const itemMonthlyPrice = s.chosenPlan.price - discountPerItem;
    finalCalculatedTotal += (itemMonthlyPrice * months) * factor;
  }

  calculatedTotal = Math.ceil(finalCalculatedTotal / 1000) * 1000;
  
  const defaultTier = selectedItems[0]?.platform?.discountTier || 'A';
  const defaultTierRules = activeRules.durationDiscounts[defaultTier] || activeRules.durationDiscounts['A'];
  const defaultDurationRule = defaultTierRules[subscriptionType || 'mensual'] || defaultTierRules['mensual'];
  let periodText = "/mes";
  if (defaultDurationRule && defaultDurationRule.label) {
    periodText = `/${defaultDurationRule.label}`;
  }

  consolidatedResponse += `\n\n💰 *Total a transferir:* $${calculatedTotal}${periodText}`;

  if (statedPrice !== null && Math.abs(statedPrice - calculatedTotal) > 2000) {
    consolidatedResponse += `\n\n⚠️ Noté que mencionaste un precio de $${statedPrice}, pero según mis cálculos el total es $${calculatedTotal}. ¿Deseas continuar con el precio de $${calculatedTotal}?`;
  }

  if (nonImmediatePlats.length > 0) {
    const uniquePlats = [...new Set(nonImmediatePlats)];
    consolidatedResponse += `\n\n⚠️ *Nota:* Para *${uniquePlats.join(', ')}*, la entrega/activación demorará un poco más de lo habitual y no será de inmediato. ¡Agradecemos tu paciencia! 😊`;
  }

  const { getDynamicPaymentMessage } = require('./salesService');
  consolidatedResponse += getDynamicPaymentMessage(nonImmediatePlats.length > 0);

  await message.reply(consolidatedResponse);

  const existing = userStates.get(userId);
  let finalTotal = calculatedTotal;
  let finalItems = selectedItems;
  
  if (existing && existing.items && existing.isRenewal) {
      finalTotal += (existing.total || 0);
      finalItems = [...existing.items, ...selectedItems];
      consolidatedResponse = consolidatedResponse.replace(`Total calculado: $${calculatedTotal}${periodText}`, `Total con renovación pendiente: $${finalTotal} COP`);
  }

  const stateData = typeof existing === 'object' 
    ? { ...existing, state: 'awaiting_payment_method', total: finalTotal, items: finalItems, subscriptionType: subscriptionType || 'mensual' }
    : { state: 'awaiting_payment_method', total: finalTotal, items: finalItems, subscriptionType: subscriptionType || 'mensual' };
  userStates.set(userId, stateData);
}

async function handleAwaitingPurchasePlatforms(message, userId, userStates, client, GROUP_ID, detection = null) {
  const mensaje = message.combinedBody || message.body;

  const chatHistoryText = await getChatHistoryText(message);
  const intent = await parsePurchaseIntent(mensaje, chatHistoryText);
  const { items, subscriptionType, empathyGreeting } = intent;

  // Verificar si alguno de los planes del mensaje no está disponible de inmediato
  const { getPlatformAvailability: getAvail } = require('./availabilityService');
  let hasManualPlatform = false;
  if (items && items.length > 0) {
    for (const item of items) {
      if (!item || !item.platform) continue;
      const planName = item.plan ? `${item.platform} ${item.plan}` : item.platform;
      const avail = await getAvail(planName);
      if (!avail.immediate) {
        hasManualPlatform = true;
        break;
      }
    }
  }

  if (empathyGreeting && !hasManualPlatform) {
    await message.reply(`🤖 ${empathyGreeting}`);
  }

  if (!items || items.length === 0) {
    if (detection && detection.userName) {
      const firstName = detection.userName.split(' ')[0];
      await message.reply(`🤖 ¡Hola, ${firstName}! Qué gusto saludarte. 😊\n\nCuéntame, ¿qué plataformas o servicios te interesaría adquirir hoy? (Por ejemplo: Netflix, Disney+, Prime Video).`);
      return;
    }
    await message.reply("🤖 No pude identificar las plataformas. Por favor intenta escribiendo los nombres claros, por ejemplo: Netflix, Disney.");
    return;
  }

  const platforms = await getPlatforms();
  const existing = userStates.get(userId) || {};
  let selectedItems = existing.selected || []; // Recuperamos lo que ya teníamos
  let invalidElements = [];

  const lastPlats = existing.lastClarifiedPlatforms || [];

  items.forEach(item => {
    if (!item || !item.platform) return;
    const platform = findPlatformByName(item.platform, platforms);

    if (platform) {
      let chosenPlan = null;
      if (item.plan) {
        const targetPlan = item.plan.toLowerCase().replace(/[^a-z0-9]/g, '');
        chosenPlan = platform.plans.find(p => p.name.toLowerCase().replace(/[^a-z0-9]/g, '').includes(targetPlan));
      }

      // --- MEJORA: Si la IA no detectó plan pero el usuario respondió a una aclaración o indicó el precio ---
      if (!chosenPlan && lastPlats.some(lp => lp.toLowerCase().includes(platform.name.toLowerCase()))) {
          const lowerBody = mensaje.toLowerCase().trim();
          chosenPlan = platform.plans.find(p => 
              lowerBody.includes(p.name.toLowerCase().trim()) || 
              p.name.toLowerCase().includes(lowerBody)
          );
      }
      if (!chosenPlan) {
          const msgPrice = extractMentionedPriceFromText(mensaje);
          if (msgPrice) chosenPlan = matchPlanByPrice(platform, msgPrice);
      }

      // Si la plataforma ya estaba en el estado anterior, la actualizamos en lugar de duplicarla
      const existingIdx = selectedItems.findIndex(si => si.platform.name === platform.name);
      if (existingIdx !== -1) {
          selectedItems[existingIdx].chosenPlan = chosenPlan || selectedItems[existingIdx].chosenPlan;
      } else {
          selectedItems.push({ platform, chosenPlan });
      }
    } else {
      invalidElements.push(item.platform);
    }
  });

  if (invalidElements.length > 0) {
    try {
      const chat = await client.getChatById(GROUP_ID);
      if (chat) {
        await chat.sendMessage(`🚨 Plataformas no identificables: Usuario ${userId.replace('@c.us', '')} pidió: ${mensaje}. Inválidos: ${invalidElements.join(', ')}.`);
      }
    } catch (error) {}

    await message.reply(`🤖 Lo siento, de momento no manejamos: ${invalidElements.join(', ')}.`);

    if (selectedItems.length === 0) {
      await message.reply("🤖 Enviaré tu caso a un asesor para que te ayude personalmente.");
      userStates.set(userId, 'waiting_human');
      return;
    }

    await message.reply(`🤖 Sigamos adelante con las plataformas que sí tenemos disponibles.`);
  }

  const stateData = { 
    ...existing, 
    state: 'selecting_plans', 
    selected: selectedItems, 
    currentIndex: 0, 
    subscriptionType: subscriptionType || 'mensual' 
  };
  
  // Limpiamos el contexto de aclaración ya que lo estamos procesando
  delete stateData.lastClarifiedPlatforms;
  
  userStates.set(userId, stateData);
  await showPlanSelection(message, userId, userStates);
}

async function showPlanSelection(message, userId, userStates) {
  const state = userStates.get(userId);
  if (!state || state.state !== 'selecting_plans') return;

  const { selected, currentIndex } = state;

  if (currentIndex >= selected.length) {
    await calculateAndShowPrice(message, userId, userStates);
    return;
  }

  const current = selected[currentIndex];
  const platform = current.platform;

  // Filtrar planes deshabilitados según platform_availability.json y stock, conservando los agotados para informar al cliente
  const { getAvailabilityConfig, getPlatformAvailability } = require('./availabilityService');
  const config = getAvailabilityConfig();
  const availablePlans = [];
  const unavailablePlans = [];
  for (const plan of platform.plans) {
      const planFullName = `${platform.name} ${plan.name}`;
      const normalizedName = planFullName.toLowerCase().trim();
      let configKey = Object.keys(config).find(key => key.toLowerCase().trim() === normalizedName);
      if (!configKey) {
          configKey = Object.keys(config).find(key => {
              const k = key.toLowerCase().trim();
              return k.includes(normalizedName) || normalizedName.includes(k);
          });
      }
      if (configKey && config[configKey].immediate === false) {
          unavailablePlans.push(plan);
          continue;
      }
      const avail = await getPlatformAvailability(planFullName);
      if (avail.available !== false) {
          availablePlans.push(plan);
      } else {
          unavailablePlans.push(plan);
      }
  }

  if (availablePlans.length === 0) {
    const { addStockWaitlistEntry } = require('./availabilityService');
    const sender = message.author || message.from;
    const cleanPhone = (sender || '').replace('@c.us', '').replace(/\D/g, '');
    const clientName = state.nombre || (state.user && state.user.nombre) || 'Cliente';
    try {
      addStockWaitlistEntry(userId, cleanPhone, clientName, platform.name);
    } catch (_) {}

    await message.reply(`🤖 Lo sentimos, en este momento no hay planes con cupos libres disponibles para *${platform.name}*. Te hemos registrado en nuestra lista de espera para avisarte tan pronto se liberen cupos. 😊`);

    // Remover esta plataforma del carrito para evitar bucle infinito en calculateAndShowPrice
    selected.splice(currentIndex, 1);

    if (selected.length === 0) {
      userStates.set(userId, { state: 'waiting_stock', pendingStockPlatforms: [platform.name], nombre: clientName });
      return;
    }

    userStates.set(userId, { ...state, selected, currentIndex });
    await showPlanSelection(message, userId, userStates);
    return;
  }

  if (current.chosenPlan) {
    state.currentIndex++;
    await showPlanSelection(message, userId, userStates); 
    return;
  }

  if (availablePlans.length === 1 && unavailablePlans.length === 0) {
    selected[currentIndex].chosenPlan = availablePlans[0];
    state.currentIndex++;
    await showPlanSelection(message, userId, userStates);
    return;
  }

  let reply = `Selecciona el plan para ${platform.name}:\n`;
  
  let warnings = [];
  for (const plan of availablePlans) {
      const planFullName = `${platform.name} ${plan.name}`;
      const avail = await getPlatformAvailability(planFullName);
      if (!avail.immediate) {
          warnings.push(plan.name);
      }
  }

  availablePlans.forEach((plan, idx) => {
      const numPrice = parseInt(plan.price) || 0;
      const formattedPrice = numPrice > 0 ? `$${numPrice.toLocaleString('es-CO')} COP` : `$${plan.price}`;
      reply += `*${idx + 1}.* ${plan.name} - ${formattedPrice}\n`;
  });

  if (unavailablePlans.length > 0) {
      reply += `\n⏳ *Temporalmente sin cupos:*\n`;
      unavailablePlans.forEach((plan) => {
          const numPrice = parseInt(plan.price) || 0;
          const formattedPrice = numPrice > 0 ? `$${numPrice.toLocaleString('es-CO')} COP` : `$${plan.price}`;
          reply += `• ${plan.name} - ${formattedPrice} _(Agotado)_\n`;
      });
  }
  
  if (warnings.length > 0) {
      reply += `\n⚠️ *Nota:* Para el plan *${warnings.join(', ')}*, la entrega/activación tomará un poco más de lo habitual y no será de inmediato. 😊`;
  }

  reply += `\n🤖 Responde con el número del plan, o 'agregar' para añadir otra plataforma.`;

  await message.reply(reply);
}

async function handleSelectingPlans(message, userId, userStates) {
  const state = userStates.get(userId);
  if (!state || state.state !== 'selecting_plans') return;

  const { selected, currentIndex } = state;
  const body = (message.combinedBody || message.body).trim().toLowerCase();

  if (body === 'agregar') {
    const existing = userStates.get(userId);
    const stateData = typeof existing === 'object'
      ? { ...existing, state: 'adding_platform', selected, subscriptionType: state.subscriptionType, returnIndex: currentIndex }
      : { state: 'adding_platform', selected, subscriptionType: state.subscriptionType, returnIndex: currentIndex };
    userStates.set(userId, stateData);
    await showAvailablePlatforms(message, userId, userStates);
    return;
  }

  const current = selected[currentIndex];
  const platform = current.platform;

  // Filtrar planes deshabilitados según platform_availability.json y stock
  const { getAvailabilityConfig, getPlatformAvailability } = require('./availabilityService');
  const config = getAvailabilityConfig();
  const availablePlans = [];
  for (const plan of platform.plans) {
      const planFullName = `${platform.name} ${plan.name}`;
      const normalizedName = planFullName.toLowerCase().trim();
      let configKey = Object.keys(config).find(key => key.toLowerCase().trim() === normalizedName);
      if (!configKey) {
          configKey = Object.keys(config).find(key => {
              const k = key.toLowerCase().trim();
              return k.includes(normalizedName) || normalizedName.includes(k);
          });
      }
      if (configKey && config[configKey].immediate === false) {
          continue;
      }
      const avail = await getPlatformAvailability(planFullName);
      if (avail.available !== false) {
          availablePlans.push(plan);
      }
  }

  // Si el usuario pregunta de forma general por precios, planes o qué ofrecemos
  const wantsPrices = ['planes', 'costo', 'precio', 'catalogo', 'catálogo', 'que ofrecen', 'qué ofrecen', 'servicios', 'cuanto cuesta', 'cuánto cuesta', 'info'].some(k => body.includes(k));
  if (wantsPrices) {
    let reply = `🤖 ¡Claro! Para *${platform.name}* tenemos disponibles estos planes:\n\n`;
    availablePlans.forEach((plan, idx) => {
      reply += `*${idx + 1}* - ${plan.name}: **$${plan.price}**\n`;
    });
    reply += `\nRespóndeme únicamente con el **número del plan** (ej: *1*) para seleccionarlo.\n\n🌐 Si prefieres ver todo el catálogo y armar tu combo, ingresa a: https://sheerit.co`;
    await message.reply(reply);
    return;
  }

  // Detectar si el cliente pausa o va a consultar con alguien ("Déjame consulto y te aviso", "Voy a consultar con mi esposa")
  if (DEFERRAL_PAUSE_REGEX.test(body)) {
    userStates.delete(userId);
    await message.reply('🤖 ¡Claro que sí! Consúltalo con tranquilidad 😊. Apenas sepas cuál plan prefieres me escribes por aquí y con gusto te ayudamos a activarlo al instante.');
    return;
  }

  let selection = parseInt(body) - 1;

  // Si no es un número directo, intentar resolver por precio mencionado o con IA
  if (isNaN(selection) || selection < 0) {
    const mentionedPrice = extractMentionedPriceFromText(body);
    if (mentionedPrice && !PRODUCT_QUESTION_REGEX.test(body)) {
      const priceIdx = availablePlans.findIndex(p => Math.abs((Number(p.price) || 0) - mentionedPrice) <= 500);
      if (priceIdx !== -1) selection = priceIdx;
    }
  }

  if (isNaN(selection) || selection < 0) {
    const aiResult = await parsePlanSelection(message.combinedBody || message.body, availablePlans, platform.name, selected);
    if (aiResult) {
      if (aiResult.isDeferral) {
        userStates.delete(userId);
        await message.reply(aiResult.salesReply || '🤖 ¡Claro que sí! Consúltalo con tranquilidad 😊. Cuando decidas me escribes por aquí y te lo activamos al instante.');
        return;
      } else if (aiResult.isQuestion && aiResult.salesReply) {
        // Respuesta vendedora: Resuelve la pregunta del cliente y se mantiene en el mismo estado para que elija
        await message.reply(aiResult.salesReply);
        return;
      } else if (aiResult.selectedIndex !== null) {
        selection = aiResult.selectedIndex - 1;
      }
    }
  }

  if (isNaN(selection) || selection < 0 || selection >= availablePlans.length) {
    if (body.length > 3 && !/^\d+$/.test(body)) {
      try {
        const { generateEmpatheticFallback } = require('./aiService');
        const historyText = await getChatHistoryText(message);
        const fallback = await generateEmpatheticFallback(message.combinedBody || message.body, false, historyText, null, [], userId, userStates);
        if (fallback && fallback.replyMessage) {
          let cleanFallback = fallback.replyMessage;
          if (!cleanFallback.includes('🤖')) {
            cleanFallback = `🤖 ${cleanFallback.trim()}`;
          }
          await message.reply(cleanFallback);
          return;
        }
      } catch (fbErr) {
        console.warn('[salesService] Fallback conversacional en handleSelectingPlans falló:', fbErr.message);
      }
    }
    await message.reply('🤖 No te entendí. Por favor dime el número del plan (ej: 1), di su nombre o escribe "agregar" si quieres algo más.');
    return;
  }

  const chosenPlan = availablePlans[selection];
  selected[currentIndex].chosenPlan = chosenPlan;
  state.currentIndex++;

  if (state.currentIndex >= selected.length) {
    await calculateAndShowPrice(message, userId, userStates);
  } else {
    await showPlanSelection(message, userId, userStates);
  }
}

async function showAvailablePlatforms(message, userId, userStates) {
  const platforms = await getPlatforms();
  const state = userStates.get(userId);
  const selectedIds = state.selected.map(s => s.platform.id);
  const available = platforms.filter(p => !selectedIds.includes(p.id));

  if (available.length === 0) {
    await message.reply('🤖 No hay más plataformas disponibles para agregar.');
    const nextIndex = state.returnIndex !== undefined ? state.returnIndex : state.selected.length - 1;
    userStates.set(userId, { state: 'selecting_plans', selected: state.selected, currentIndex: nextIndex, subscriptionType: state.subscriptionType });
    await showPlanSelection(message, userId, userStates);
    return;
  }

  let reply = 'Plataformas disponibles para agregar:\n';
  available.forEach((p) => {
    reply += `• ${p.name}\n`;
  });
  reply += '\n🤖 Responde con el nombre de la plataforma para agregar, o "volver" para continuar con la selección actual.';

  await message.reply(reply);
}

async function handleAddingPlatform(message, userId, userStates) {
  const state = userStates.get(userId);
  if (!state || state.state !== 'adding_platform') return;

  const body = (message.combinedBody || message.body).trim().toLowerCase();

  if (body === 'volver') {
    const nextIndex = state.returnIndex !== undefined ? state.returnIndex : 0;
    userStates.set(userId, { state: 'selecting_plans', selected: state.selected, currentIndex: nextIndex, subscriptionType: state.subscriptionType });
    await showPlanSelection(message, userId, userStates);
    return;
  }

  const platforms = await getPlatforms();
  const selectedIds = state.selected.map(s => s.platform.id);
  const available = platforms.filter(p => !selectedIds.includes(p.id));

  const selection = parseInt(body) - 1;

  if (isNaN(selection) || selection < 0 || selection >= available.length) {
    await message.reply('🤖 Selección inválida. Responde con el número o "volver".');
    return;
  }

  state.selected.push({ platform: available[selection], chosenPlan: null });

  const nextIndex = state.returnIndex !== undefined ? state.returnIndex : state.selected.length - 1;
  userStates.set(userId, { state: 'selecting_plans', selected: state.selected, currentIndex: nextIndex, subscriptionType: state.subscriptionType });
  await showPlanSelection(message, userId, userStates);
}

async function calculateAndShowPrice(message, userId, userStates) {
  const state = userStates.get(userId);
  const selected = state.selected;
  const subscriptionType = state.subscriptionType || 'mensual'; 

  let totalPrice = 0;
  let responseText = 'Has seleccionado:\n';
  let hasErrors = false;

  const validSelected = (selected || []).filter(s => s && s.chosenPlan);
  if (validSelected.length === 0) {
    userStates.set(userId, null);
    return;
  }
  if (validSelected.length !== selected.length) {
    selected.length = 0;
    selected.push(...validSelected);
  }

  selected.forEach(s => {
    const plan = s.chosenPlan;
    if (!plan) {
      hasErrors = true;
      return;
    }
    totalPrice += plan.price;
    responseText += `- ${s.platform.name} (${plan.name}): $${plan.price}\n`;
  });

  if (hasErrors) {
    const attempts = (state.planSelectionAttempts || 0) + 1;
    if (attempts >= 2) {
      console.warn(`[Sales Service] ⚠️ Se detectó intento de bucle en calculateAndShowPrice para @${userId}. Omitiendo plataformas sin plan.`);
      selected.length = 0;
      selected.push(...validSelected);
    } else {
      const firstMissingIndex = selected.findIndex(s => !s.chosenPlan);
      if (firstMissingIndex !== -1) {
        userStates.set(userId, { state: 'selecting_plans', selected: selected, currentIndex: firstMissingIndex, subscriptionType, planSelectionAttempts: attempts });
        await showPlanSelection(message, userId, userStates);
        return;
      }
    }
  }

  const activeRules = await getPricingRules();

  const numPlatforms = selected.length;
  const discountPerItem = numPlatforms > 1 ? ((numPlatforms - 1) * activeRules.discountPerPlatform) / numPlatforms : 0;
  
  if (numPlatforms > 1) {
    const totalComboDiscount = (numPlatforms - 1) * activeRules.discountPerPlatform;
    responseText += `\nDescuento por combo: -$${totalComboDiscount}\n`;
  }

  let finalTotalPrice = 0;
  selected.forEach(s => {
    const plan = s.chosenPlan;
    if (!plan) return;
    
    const tier = s.platform.discountTier || 'A';
    const tierRules = activeRules.durationDiscounts[tier] || activeRules.durationDiscounts['A'];
    const durationRule = tierRules[subscriptionType || 'mensual'] || tierRules['mensual'];
    const months = durationRule.months || 1;
    const factor = durationRule.factor || 1.0;
    
    // Si el plan ya incluye una duración fija (ej. "Trimestral Personal"), no volver a multiplicar por meses
    const planNameLower = String(plan.name || '').toLowerCase();
    const isPreBundledTrimestral = /(trimestral|3\s*mes)/i.test(planNameLower);
    const isPreBundledSemestral = /(semestral|6\s*mes)/i.test(planNameLower);
    const isPreBundledAnual = /(anual|12\s*mes)/i.test(planNameLower);
    let effectiveMonths = months;
    let effectiveFactor = factor;
    if (isPreBundledTrimestral && months <= 3) {
      effectiveMonths = 1;
      effectiveFactor = 1.0;
    } else if (isPreBundledSemestral && months <= 6) {
      effectiveMonths = 1;
      effectiveFactor = 1.0;
    } else if (isPreBundledAnual && months <= 12) {
      effectiveMonths = 1;
      effectiveFactor = 1.0;
    }

    // Ponderar el precio unitario base descontando la parte proporcional del combo
    const itemMonthlyPrice = plan.price - discountPerItem;
    finalTotalPrice += (itemMonthlyPrice * effectiveMonths) * effectiveFactor;
  });

  totalPrice = Math.ceil(finalTotalPrice / 1000) * 1000;
  
  const defaultTier = selected[0]?.platform?.discountTier || 'A';
  const defaultTierRules = activeRules.durationDiscounts[defaultTier] || activeRules.durationDiscounts['A'];
  const defaultDurationRule = defaultTierRules[subscriptionType || 'mensual'] || defaultTierRules['mensual'];
  let periodText = "/mes";
  if (defaultDurationRule && defaultDurationRule.label) {
    periodText = `/${defaultDurationRule.label}`;
  }

  // Detección precisa de cliente internacional (Solo números @c.us extranjeros verificados, nunca @lid colombianos)
  const { calculateInternationalPrice } = require('./billingService');
  const cleanDigits = userId.replace(/\D/g, '');
  const isRealInternational = userId.endsWith('@c.us') && cleanDigits.length >= 10 && !cleanDigits.startsWith('57') && !cleanDigits.startsWith('3');
  
  if (isRealInternational) {
    const { priceUSD } = calculateInternationalPrice(totalPrice);
    responseText += `\nTotal (${subscriptionType}): **$${totalPrice.toLocaleString('es-CO')} COP** *(~$${priceUSD} USD)*${periodText}`;
  } else {
    responseText += `\nTotal (${subscriptionType}): **$${totalPrice.toLocaleString('es-CO')} COP**${periodText}`;
  }

  // Verificar disponibilidad general usando plan completo
  const { getPlatformAvailability } = require('./availabilityService');
  let nonImmediatePlats = [];
  for (const s of selected) {
    const planName = s.chosenPlan ? `${s.platform.name} ${s.chosenPlan.name}` : s.platform.name;
    const avail = await getPlatformAvailability(planName);
    if (!avail.immediate) {
      nonImmediatePlats.push(s.platform.name);
    }
  }
  if (nonImmediatePlats.length > 0) {
    const uniquePlats = [...new Set(nonImmediatePlats)];
    responseText += `\n\n⚠️ *Nota:* Para *${uniquePlats.join(', ')}*, la entrega/activación demorará un poco más de lo habitual y no será de inmediato. ¡Agradecemos tu paciencia! 😊`;
  }

  if (isRealInternational) {
    responseText += `\n\n💳 *Pago Internacional:* Puedes realizar tu pago seguro con tarjeta débito o crédito internacional directamente desde nuestra página web oficial: https://sheerit.co/`;
    await message.reply('🤖 ' + responseText);
  } else {
    await message.reply('🤖 ' + responseText);
    const paymentOptions = "🤖 ¿Por cuál medio deseas hacer la transferencia?" + getDynamicPaymentMessage(nonImmediatePlats.length > 0).replace("\n\n🚀 *¡Listo para activar tu cuenta!*\n¿Por cuál medio deseas realizar la transferencia?", "");
    await message.reply(paymentOptions);
  }

  const existing = userStates.get(userId);
  const recentReceipt = existing && existing.lastUnmatchedReceipt ? existing.lastUnmatchedReceipt : null;
  const RECEIPT_REUSE_WINDOW_MS = 60 * 60 * 1000; // 60 minutos
  const canTryReuseReceipt = Boolean(
    recentReceipt &&
    Number(recentReceipt.amount) > 0 &&
    (Date.now() - Number(recentReceipt.receivedAt || 0)) <= RECEIPT_REUSE_WINDOW_MS &&
    (Math.abs(Number(recentReceipt.amount) - Number(totalPrice)) < 500 || Number(recentReceipt.amount) >= Number(totalPrice) - 500)
  );

  if (canTryReuseReceipt) {
    try {
      const { findMatchingPayment } = require('./gmailService');
      const { executePaymentValidation } = require('./adminService');
      const gmOpts = {
        reference: recentReceipt.reference || null,
        receiptDateISO: recentReceipt.receiptDateISO || null,
        bank: recentReceipt.bank || null,
        payerName: recentReceipt.payerName || null
      };
      const gmailMatch = await findMatchingPayment(Number(recentReceipt.amount), 60, userId, gmOpts);
      if (gmailMatch && gmailMatch.id && message && message.client) {
        console.log(`[SalesService] ♻️ Reusando comprobante reciente ($${recentReceipt.amount}, Gmail ID ${gmailMatch.id}) para ${userId} tras corregir pedido a $${totalPrice}.`);
        await message.reply(`🤖 ¡Listo! Detecté que ya nos enviaste tu comprobante de *$${Number(recentReceipt.amount).toLocaleString('es-CO')}* hace un momento y coincide con tu pedido actualizado (*$${totalPrice.toLocaleString('es-CO')}*). Validando y entregando tus accesos de inmediato... ⚡`);
        const nextState = {
          ...(typeof existing === 'object' ? existing : {}),
          state: 'awaiting_payment_confirmation',
          isRenewal: false,
          total: totalPrice,
          items: selected,
          subscriptionType,
          paymentMethod: `Gmail Match (${recentReceipt.bank || 'Bre-B'})`,
          gmailMatchId: gmailMatch.id,
          ocrBank: recentReceipt.bank || null,
          ocrDestinationKey: recentReceipt.destinationKey || null,
          ocrDestinationName: recentReceipt.destinationName || null,
          ocrReference: recentReceipt.reference || null,
          ocrReceiptDate: recentReceipt.receiptDateISO || null,
          ocrExtractedDetails: recentReceipt.extractedDetails || null,
          lastUnmatchedReceipt: null
        };
        userStates.set(userId, nextState);
        const valRes = await executePaymentValidation(userId, nextState, message.client, userStates, null, gmailMatch.id);
        if (valRes && valRes.success) return;
      }
    } catch (reuseErr) {
      console.warn('[SalesService] Advertencia reusando comprobante reciente:', reuseErr.message);
    }
  }

  const stateData = typeof existing === 'object'
    ? { ...existing, state: 'awaiting_payment_method', total: totalPrice, items: selected, subscriptionType }
    : { state: 'awaiting_payment_method', total: totalPrice, items: selected, subscriptionType };
  userStates.set(userId, stateData);
}

function getDynamicPaymentMessage(hasManual = false) {
  try {
    const { getPaymentConfig } = require('./paymentConfigService');
    const config = getPaymentConfig();
    
    const isQrActive = config.qr_negocios && config.qr_negocios.enabled;
    const isLlavePrincipalActive = config.llave && config.llave.enabled && 
      (config.llave.sub_methods && config.llave.sub_methods.some(s => s.id === 'llave_bot' && s.enabled));
      
    const limitToAuto = true;
    let enabled = [];
    if (isQrActive) enabled.push('qr_negocios');
    if (isLlavePrincipalActive) enabled.push('llave');
    if (enabled.length === 0) {
      enabled = Object.keys(config).filter(k => config[k].enabled);
    }
      
      let msg = "\n\n🚀 *¡Listo para activar tu cuenta!*\n¿Por cuál medio deseas realizar la transferencia?\n\n";
      
      const paymentLines = [];
      const manualLabels = [];

      enabled.forEach(k => {
        const method = config[k];
        if (method.sub_methods) {
          let activeSubs = method.sub_methods.filter(s => s.enabled);
          if (limitToAuto && k === 'llave') {
            activeSubs = activeSubs.filter(s => s.id === 'llave_bot');
          }
          activeSubs.forEach(sub => {
            const isAuto = sub.automatic !== undefined ? sub.automatic : method.automatic;
            
            let formattedLabel;
            if (k === 'llave' && sub.id === 'llave_bot') {
              formattedLabel = `*Llave Bre-V:* *${sub.value}*`;
            } else {
              formattedLabel = `*${method.label} ${sub.label}*`;
            }

            if (isAuto && !hasManual) {
              paymentLines.push(`⭐ ${formattedLabel} (RECOMENDADO: entrega inmediata ⚡)`);
            } else {
              paymentLines.push(`⭐ ${formattedLabel}`);
              manualLabels.push(`${method.label} ${sub.label}`);
            }
          });
        } else {
          if (method.automatic && !hasManual) {
            paymentLines.push(`⭐ *${method.label}* (RECOMENDADO: entrega inmediata ⚡)`);
          } else {
            paymentLines.push(`⭐ *${method.label}*`);
            manualLabels.push(method.label);
          }
        }
      });

      msg += paymentLines.join('\n') + '\n';
      
      const tcClause = "\n\n📝 Al transferir aceptas nuestros T&C, Políticas de Reembolso y Tratamiento de Datos. Consúltalos en https://sheerit.co 🌐";
      
      if (hasManual) {
        msg += `\n💡 *Nota:* Dado que tu pedido contiene servicios que requieren activación manual o están temporalmente sin cupos automáticos, el registro y la entrega de tus credenciales serán realizados de forma **manual por un asesor** tras verificar tu pago. ¡Agradecemos tu paciencia! 😊`;
      } else if (manualLabels.length > 0) {
        msg += `\n💡 *Nota:* Si prefieres pagar por ${manualLabels.join(', ')} directo, ten en cuenta que el registro será **manual** y un asesor tendrá que verificar tu comprobante cuando esté disponible. 😊`;
      }
      return msg + tcClause;
  } catch (e) {
    console.error("Error reading payment config in salesService:", e.message);
  }
  const fallbackTc = "\n\n📝 Al transferir aceptas nuestros T&C, Políticas de Reembolso y Tratamiento de Datos. Consúltalos en https://sheerit.co 🌐";
  return hasManual
    ? "\n\n🚀 *¡Listo para activar tu cuenta!*\n¿Por cuál medio deseas realizar la transferencia?\n\n⭐ *Llave Bre-V:* *0087387259*\n\n💡 *Nota:* Dado que tu pedido requiere activación manual o está sin stock automático, un asesor verificará y entregará tu cuenta de forma manual. ¡Agradecemos tu paciencia! 😊" + fallbackTc
    : "\n\n🚀 *¡Listo para activar tu cuenta!*\n¿Por cuál medio deseas realizar la transferencia?\n\n⭐ *Llave Bre-V:* *0087387259* (RECOMENDADO: entrega inmediata ⚡)\n\n💡 *Nota:* Si prefieres pagar por Daviplata, ten en cuenta que el registro será **manual** y un asesor tendrá que verificar tu comprobante cuando esté disponible. 😊" + fallbackTc;
}

module.exports = {
  getPlatforms,
  startPurchaseProcess,
  handleSubscriptionInterest,
  handleAwaitingPurchasePlatforms,
  showPlanSelection,
  handleSelectingPlans,
  showAvailablePlatforms,
  handleAddingPlatform,
  calculateAndShowPrice,
  getChatHistoryText,
  safeFetchMessages,
  getDynamicPaymentMessage,
  extractMentionedPriceFromText
};