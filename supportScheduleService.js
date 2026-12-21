const fs = require('fs');
const path = require('path');
const { getTodayInBogota } = require('./apiService');

const SCHEDULE_FILE = path.join(__dirname, 'support_schedule.json');

const DEFAULT_CONFIG = {
  manual_status: "auto", // "online", "offline", "auto"
  weekday_start: "10:00",
  weekday_end: "22:00",
  weekend_start: "10:00",
  weekend_end: "22:00",
  offline_message: "Hola, nuestro horario de atención humana ha terminado. En este momento no hay asesores activos. Te responderemos tan pronto regresemos.",
  allow_overtime: true,
  hourly_rate: 8333,
  trial_hourly_rate: 4000,
  trial_hours_target: 80,
  max_hours_limit: 10,
  max_group_hours_limit: 10,
  shift_start_limit: "10:00",
  shift_end_limit: "22:00",
  whatsapp_contact_number: "573118587974"
};

function getNowInBogota() {
  const dateStr = new Date().toLocaleString("en-US", {timeZone: "America/Bogota"});
  return new Date(dateStr);
}

function getSupportScheduleConfig() {
  if (!fs.existsSync(SCHEDULE_FILE)) {
    saveSupportScheduleConfig(DEFAULT_CONFIG);
    return DEFAULT_CONFIG;
  }
  try {
    const content = fs.readFileSync(SCHEDULE_FILE, 'utf8');
    return { ...DEFAULT_CONFIG, ...JSON.parse(content) };
  } catch (e) {
    console.error("[Support Schedule Service] Error reading support_schedule.json:", e.message);
    return DEFAULT_CONFIG;
  }
}

function saveSupportScheduleConfig(config) {
  try {
    fs.writeFileSync(SCHEDULE_FILE, JSON.stringify(config, null, 2), 'utf8');
  } catch (e) {
    console.error("[Support Schedule Service] Error writing support_schedule.json:", e.message);
  }
}

function normalizeWhatsAppContactNumber(rawPhone) {
  if (!rawPhone) return null;
  let clean = String(rawPhone).replace(/\D/g, '');
  if (!clean) return null;
  if (clean.length === 10 && clean.startsWith('3')) {
    clean = '57' + clean;
  }
  if (clean.length < 10 || clean.length > 15) return null;
  return clean;
}

function syncConnectedWhatsAppNumber(rawPhone, source = 'whatsapp-ready') {
  const cleanNum = normalizeWhatsAppContactNumber(rawPhone);
  if (!cleanNum) return { updated: false, previous: null, number: null };

  global.__SHEERIT_ACTIVE_WA_NUMBER = cleanNum;

  const config = getSupportScheduleConfig();
  const prev = normalizeWhatsAppContactNumber(config.whatsapp_contact_number) || config.whatsapp_contact_number || null;
  if (prev !== cleanNum) {
    config.whatsapp_contact_number = cleanNum;
    saveSupportScheduleConfig(config);
    console.log(`🔄 [WhatsApp Global] Número oficial sincronizado automáticamente (${prev || 'N/A'} → ${cleanNum}) [${source}]`);
    return { updated: true, previous: prev, number: cleanNum };
  }
  return { updated: false, previous: prev, number: cleanNum };
}

function getActiveWhatsAppContactNumber(waClient = null) {
  const wid = waClient && waClient.info && waClient.info.wid;
  if (wid && wid.user && wid.server !== 'lid') {
    const liveNum = normalizeWhatsAppContactNumber(wid.user);
    if (liveNum) {
      global.__SHEERIT_ACTIVE_WA_NUMBER = liveNum;
      return liveNum;
    }
  }
  const config = getSupportScheduleConfig();
  const configNum = normalizeWhatsAppContactNumber(config.whatsapp_contact_number);
  if (configNum) {
    global.__SHEERIT_ACTIVE_WA_NUMBER = configNum;
    return configNum;
  }
  return global.__SHEERIT_ACTIVE_WA_NUMBER || DEFAULT_CONFIG.whatsapp_contact_number;
}

/**
 * Checks if support is currently open (active)
 * Returns { open: boolean, reason: string }
 */
async function isSupportOpen() {
  const config = getSupportScheduleConfig();
  if (config.manual_status === "online") {
    return { open: true, reason: "Habilitado manualmente por administración." };
  }
  if (config.manual_status === "offline") {
    return { open: false, reason: "Deshabilitado manualmente por administración." };
  }

  // Auto mode: check BOG schedule
  const today = getNowInBogota();
  const day = today.getDay(); // 0 = Sunday, 6 = Saturday
  const isWeekend = (day === 0 || day === 6);

  const startStr = isWeekend ? config.weekend_start : config.weekday_start;
  const endStr = isWeekend ? config.weekend_end : config.weekday_end;

  const [startHour, startMin] = startStr.split(':').map(Number);
  const [endHour, endMin] = endStr.split(':').map(Number);

  const currentHour = today.getHours();
  const currentMin = today.getMinutes();

  const currentMinutes = currentHour * 60 + currentMin;
  const startMinutes = startHour * 60 + startMin;
  const endMinutes = endHour * 60 + endMin;

  // Connected with Agent Schedules: Check if any agent is currently active and not on break
  try {
    const { pool } = require('./database');
    
    // Calculate Monday of the current week (Bogota time)
    const dayOffset = today.getDay() === 0 ? -6 : 1 - today.getDay();
    const monday = new Date(today);
    monday.setDate(today.getDate() + dayOffset);
    const year = monday.getFullYear();
    const month = String(monday.getMonth() + 1).padStart(2, '0');
    const dateVal = String(monday.getDate()).padStart(2, '0');
    const currentWeekStart = `${year}-${month}-${dateVal}`;

    const [allSchedules] = await pool.query(
      "SELECT * FROM agent_schedules WHERE week_start = ? OR week_start = 'default'",
      [currentWeekStart]
    );

    if (allSchedules.length > 0) {
      const agentsWithCustomWeek = new Set(
        allSchedules.filter(s => s.week_start === currentWeekStart).map(s => s.agent_id)
      );

      const resolvedSchedules = allSchedules.filter(s => {
        if (agentsWithCustomWeek.has(s.agent_id)) {
          return s.week_start === currentWeekStart;
        }
        return s.week_start === 'default';
      });

      const todaySlots = resolvedSchedules.filter(s => s.day_of_week === day);

      if (todaySlots.length > 0) {
        const activeAgents = [];
        for (const slot of todaySlots) {
          const [sh, sm] = slot.start_time.split(':').map(Number);
          const [eh, em] = slot.end_time.split(':').map(Number);
          const slotStartMin = sh * 60 + sm;
          const slotEndMin = eh * 60 + em;

          // Check if current time is within this slot
          if (currentMinutes >= slotStartMin && currentMinutes <= slotEndMin) {
            // Check if agent is on break right now
            let onBreak = false;
            if (slot.break_type && slot.break_type !== 'none' && slot.break_start) {
              const [bh, bm] = slot.break_start.split(':').map(Number);
              const breakStartMin = bh * 60 + bm;
              const breakDuration = slot.break_type === 'break_30' ? 30 : 60;
              const breakEndMin = breakStartMin + breakDuration;

              if (currentMinutes >= breakStartMin && currentMinutes <= breakEndMin) {
                onBreak = true;
              }
            }
            if (!onBreak) {
              activeAgents.push(slot.agent_id);
            }
          }
        }

        if (activeAgents.length > 0) {
          return { open: true, reason: "Hay colaboradores con turnos de trabajo activos en este momento." };
        } else {
          return { 
            open: false, 
            reason: "No hay colaboradores con turnos de trabajo activos en este momento (o todos están en su hora de almuerzo/descanso)." 
          };
        }
      }
    }
  } catch (err) {
    console.error("[Support Schedule Service] Error checking agent schedules in isSupportOpen:", err.message);
  }

  // Fallback if no agent schedules are registered for today
  if (currentMinutes < startMinutes || currentMinutes > endMinutes) {
    return { open: false, reason: "Fuera del horario de atención." };
  }

  return { open: true, reason: "Dentro del horario automático de atención." };
}

/**
 * Calculates queue position for a user based on userStates
 * @param {string} userId - WhatsApp chat ID (e.g. 12345@c.us)
 * @param {Map} userStates - In-memory Map of user states
 */
function getQueuePosition(userId, userStates) {
  if (!userStates) return null;
  const now = Date.now();
  const queue = [];
  const MAX_QUEUE_AGE_MS = 48 * 60 * 60 * 1000; // Máximo 48 horas para tickets en fila activa
  
  for (const [id, state] of userStates.entries()) {
    if (!state) continue;
    const stateStr = typeof state === 'object' ? state.state : state;
    if (stateStr === 'waiting_human' || stateStr === 'waiting_admin_confirmation') {
      // Ignorar números internos del bot o grupos
      if (id.includes('3118587974') || id.includes('269285859545110') || id.includes('@g.us')) continue;

      // Si el asesor intervino manualmente y el cliente no ha escrito, omitir de la fila
      if (typeof state === 'object' && state.waiting_human_mode === 'advisor' && !state.clientWaitingSince && !state.agent) {
        continue;
      }
      
      const waitingSince = typeof state === 'object' 
        ? (state.clientWaitingSince || state.waitingTimestamp || state.lastHumanInteraction || state.lastMessageTime || 0)
        : 0;

      // Filtrar chats viejos (>48h) para evitar inflar la numeración de turnos a 300+
      if (waitingSince && (now - waitingSince > MAX_QUEUE_AGE_MS)) continue;
      
      // Incluir todos los chats en estado de espera ordenados por antigüedad real (oldest first)
      queue.push({ id, ts: waitingSince || now });
    }
  }

  // Sort queue by timestamp (oldest first: a.ts - b.ts)
  queue.sort((a, b) => a.ts - b.ts);

  // Find index of userId
  const index = queue.findIndex(item => item.id === userId);
  if (index === -1) return null;
  return index + 1; // 1-based index (ej: #1, #2, #3)
}
async function checkUpcomingDayCoverage(client, groupId) {
  try {
    const { pool } = require('./database');
    const today = getNowInBogota();
    
    // Check for tomorrow
    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);
    const tomorrowDay = tomorrow.getDay();
    
    // Calculate week start for tomorrow (Monday of tomorrow's week)
    const dayOffset = tomorrowDay === 0 ? -6 : 1 - tomorrowDay;
    const monday = new Date(tomorrow);
    monday.setDate(tomorrow.getDate() + dayOffset);
    const currentWeekStart = `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, '0')}-${String(monday.getDate()).padStart(2, '0')}`;

    const config = getSupportScheduleConfig();
    const isWeekend = (tomorrowDay === 0 || tomorrowDay === 6);
    const startStr = isWeekend ? config.weekend_start : config.weekday_start;
    const endStr = isWeekend ? config.weekend_end : config.weekday_end;
    
    const [startHour, startMin] = startStr.split(':').map(Number);
    const [endHour, endMin] = endStr.split(':').map(Number);
    const supportStartMin = startHour * 60 + startMin;
    const supportEndMin = endHour * 60 + endMin;

    // Fetch all schedules
    const [allSchedules] = await pool.query(
      "SELECT s.*, a.fullname FROM agent_schedules s JOIN agents a ON s.agent_id = a.id WHERE s.week_start = ? OR s.week_start = 'default'",
      [currentWeekStart]
    );

    const agentsWithCustomWeek = new Set(
      allSchedules.filter(s => s.week_start === currentWeekStart).map(s => s.agent_id)
    );

    const resolvedSchedules = allSchedules.filter(s => {
      if (agentsWithCustomWeek.has(s.agent_id)) {
        return s.week_start === currentWeekStart;
      }
      return s.week_start === 'default';
    });

    const activeSlots = resolvedSchedules.filter(s => s.day_of_week === tomorrowDay);

    // Check every 5 minutes
    const uncoveredSegments = [];
    let segmentStart = null;

    for (let m = supportStartMin; m <= supportEndMin; m += 5) {
      let isCovered = false;
      for (const slot of activeSlots) {
        const [sh, sm] = slot.start_time.split(':').map(Number);
        const [eh, em] = slot.end_time.split(':').map(Number);
        const slotStartMin = sh * 60 + sm;
        const slotEndMin = eh * 60 + em;

        if (m >= slotStartMin && m <= slotEndMin) {
          // Check break
          let onBreak = false;
          if (slot.break_type && slot.break_type !== 'none' && slot.break_start) {
            const [bh, bm] = slot.break_start.split(':').map(Number);
            const breakStartMin = bh * 60 + bm;
            const breakDuration = slot.break_type === 'break_30' ? 30 : 60;
            const breakEndMin = breakStartMin + breakDuration;
            if (m >= breakStartMin && m <= breakEndMin) {
              onBreak = true;
            }
          }
          if (!onBreak) {
            isCovered = true;
            break;
          }
        }
      }

      if (!isCovered) {
        if (segmentStart === null) {
          segmentStart = m;
        }
      } else {
        if (segmentStart !== null) {
          uncoveredSegments.push({ start: segmentStart, end: m - 5 });
          segmentStart = null;
        }
      }
    }
    if (segmentStart !== null) {
      uncoveredSegments.push({ start: segmentStart, end: supportEndMin });
    }

    if (uncoveredSegments.length > 0) {
      const formatMinToTime = (min) => {
        const h = Math.floor(min / 60);
        const m = min % 60;
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
      };

      const daysNames = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
      const tomorrowName = daysNames[tomorrowDay];
      
      let message = `🚨 *ALERTA DE HUECOS EN EL HORARIO* 🚨\n\nEl horario de mañana *${tomorrowName}* (${currentWeekStart}) no está cubierto por completo.\n\nFaltan asesores en las siguientes franjas:\n`;
      for (const seg of uncoveredSegments) {
        message += `- ⏰ *${formatMinToTime(seg.start)}* a *${formatMinToTime(seg.end)}*\n`;
      }
      message += `\nPor favor, algún colaborador libre hágase cargo de cubrir estas horas. ¡Gracias! 😊`;
      
      const chat = await client.getChatById(groupId);
      if (chat) {
        await chat.sendMessage(message);
      }
    }
  } catch (err) {
    console.error('Error checking upcoming day coverage:', err);
  }
}

async function getTodayScheduledShifts() {
  try {
    const { pool } = require('./database');
    const today = getNowInBogota();
    const day = today.getDay();
    
    // Calculate current week start date (Monday)
    const dayOffset = today.getDay() === 0 ? -6 : 1 - today.getDay();
    const monday = new Date(today);
    monday.setDate(today.getDate() + dayOffset);
    const currentWeekStart = `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, '0')}-${String(monday.getDate()).padStart(2, '0')}`;

    const [allSchedules] = await pool.query(
      "SELECT s.*, a.fullname FROM agent_schedules s JOIN agents a ON s.agent_id = a.id WHERE s.week_start = ? OR s.week_start = 'default' ORDER BY s.start_time ASC",
      [currentWeekStart]
    );

    if (allSchedules.length === 0) return "";

    const agentsWithCustomWeek = new Set(
      allSchedules.filter(s => s.week_start === currentWeekStart).map(s => s.agent_id)
    );

    const activeSlots = allSchedules.filter(s => {
      if (agentsWithCustomWeek.has(s.agent_id)) {
        return s.week_start === currentWeekStart && s.day_of_week === day;
      }
      return s.week_start === 'default' && s.day_of_week === day;
    });
    
    if (activeSlots.length === 0) return "";
    
    let shiftText = "\n\n📅 *Horario de atención de asesores para hoy:*";
    for (const slot of activeSlots) {
      shiftText += `\n- *${slot.fullname}*: de ${slot.start_time.substring(0, 5)} a ${slot.end_time.substring(0, 5)}`;
      if (slot.break_type && slot.break_type !== 'none' && slot.break_start) {
        const breakName = slot.break_type === 'lunch_60' ? 'Almuerzo' : 'Descanso';
        shiftText += ` _(${breakName}: ${slot.break_start.substring(0, 5)})_`;
      }
    }
    return shiftText;
  } catch (err) {
    console.error("Error in getTodayScheduledShifts:", err.message);
    return "";
  }
}

async function getOfflineReplyMessage(userId, userStates) {
  const queuePos = getQueuePosition(userId, userStates);
  let nextOpeningText = "en el próximo horario de atención";
  try {
    const dyn = await getDynamicSupportSchedule();
    if (dyn && dyn.nextOpeningText) {
      nextOpeningText = dyn.nextOpeningText;
    }
  } catch (e) { }

  let offlineMsg = `🤖 En este momento nuestros asesores humanos no están en turno (regresan ${nextOpeningText}), pero *puedo intentar ayudarte a resolverlo ahora mismo*. 😊\n\n`;
  offlineMsg += `Cuéntame qué ocurre o envíame una *foto o captura de pantalla del error* 📸 para revisar si puedo darte solución de inmediato (perfiles, credenciales, códigos de acceso o pasos para entrar).`;

  if (queuePos) {
    offlineMsg += `\n\nSi el caso requiere revisión de un asesor, ya quedaste registrado en fila *(turno #${queuePos})* para atenderte apenas volvamos.`;
  }
  return offlineMsg;
}

const SCHEDULE_DAY_NAMES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

function findNextOpeningFromActiveSlots(activeSlots, currentDay) {
  if (!Array.isArray(activeSlots) || activeSlots.length === 0) return '';
  for (let offset = 1; offset <= 7; offset++) {
    const nextDay = (currentDay + offset) % 7;
    const daySlots = activeSlots.filter(s => s.day_of_week === nextDay);
    if (daySlots.length > 0) {
      const starts = daySlots.map(s => s.start_time).sort();
      const dayLabel = SCHEDULE_DAY_NAMES[nextDay];
      return offset === 1
        ? `mañana ${dayLabel} a partir de las ${formatTime12h(starts[0])}`
        : `el ${dayLabel} a partir de las ${formatTime12h(starts[0])}`;
    }
  }
  return '';
}

function formatTime12h(t) {
  if (!t) return "";
  const [h, m] = t.split(':').map(Number);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return m === 0 ? `${h12}:00 ${ampm}` : `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
}

async function getDynamicSupportSchedule() {
  const fallbackConfig = getSupportScheduleConfig();
  let weekdayText = `Lunes a Viernes de ${formatTime12h(fallbackConfig.weekday_start || "09:00")} a ${formatTime12h(fallbackConfig.weekday_end || "22:00")}`;
  let weekendText = `Sábados y Domingos de ${formatTime12h(fallbackConfig.weekend_start || "09:00")} a ${formatTime12h(fallbackConfig.weekend_end || "21:00")}`;
  let todaySchedule = "";
  let nextOpeningText = "";
  let activeAdvisorsList = [];
  let todayAdvisorsList = [];
  let todayShiftsList = [];
  let currentAdvisorsList = [];
  const today = getNowInBogota();

  try {
    const { pool } = require('./database');
    const day = today.getDay(); // 0 is Sunday, 1 is Monday...

    const dayOffset = day === 0 ? -6 : 1 - day;
    const monday = new Date(today);
    monday.setDate(today.getDate() + dayOffset);
    const year = monday.getFullYear();
    const month = String(monday.getMonth() + 1).padStart(2, '0');
    const dateVal = String(monday.getDate()).padStart(2, '0');
    const currentWeekStart = `${year}-${month}-${dateVal}`;

    const [allSchedules] = await pool.query(
      "SELECT s.*, a.fullname FROM agent_schedules s JOIN agents a ON s.agent_id = a.id WHERE s.week_start = ? OR s.week_start = 'default' ORDER BY s.day_of_week ASC, s.start_time ASC",
      [currentWeekStart]
    );

    if (allSchedules && allSchedules.length > 0) {
      const agentsWithCustomWeek = new Set(
        allSchedules.filter(s => s.week_start === currentWeekStart).map(s => s.agent_id)
      );

      const activeSlots = allSchedules.filter(s => {
        if (agentsWithCustomWeek.has(s.agent_id)) {
          return s.week_start === currentWeekStart;
        }
        return s.week_start === 'default';
      });

      // Distinct active advisors registered for this week
      activeAdvisorsList = Array.from(new Set(activeSlots.map(s => s.fullname).filter(Boolean)));

      const weekdaySlots = activeSlots.filter(s => s.day_of_week >= 1 && s.day_of_week <= 5);
      const weekendSlots = activeSlots.filter(s => s.day_of_week === 0 || s.day_of_week === 6);

      if (weekdaySlots.length > 0) {
        const wdStarts = weekdaySlots.map(s => s.start_time).sort();
        const wdEnds = weekdaySlots.map(s => s.end_time).sort().reverse();
        weekdayText = `Lunes a Viernes de ${formatTime12h(wdStarts[0])} a ${formatTime12h(wdEnds[0])}`;
      }

      if (weekendSlots.length > 0) {
        const satSlots = activeSlots.filter(s => s.day_of_week === 6);
        const sunSlots = activeSlots.filter(s => s.day_of_week === 0);
        if (satSlots.length > 0 && sunSlots.length > 0) {
          const satStarts = satSlots.map(s => s.start_time).sort();
          const satEnds = satSlots.map(s => s.end_time).sort().reverse();
          const sunStarts = sunSlots.map(s => s.start_time).sort();
          const sunEnds = sunSlots.map(s => s.end_time).sort().reverse();

          if (satStarts[0] === sunStarts[0] && satEnds[0] === sunEnds[0]) {
            weekendText = `Sábados y Domingos de ${formatTime12h(satStarts[0])} a ${formatTime12h(satEnds[0])}`;
          } else {
            weekendText = `Sábados de ${formatTime12h(satStarts[0])} a ${formatTime12h(satEnds[0])}, y Domingos de ${formatTime12h(sunStarts[0])} a ${formatTime12h(sunEnds[0])}`;
          }
        } else if (satSlots.length > 0) {
          const satStarts = satSlots.map(s => s.start_time).sort();
          const satEnds = satSlots.map(s => s.end_time).sort().reverse();
          weekendText = `Sábados de ${formatTime12h(satStarts[0])} a ${formatTime12h(satEnds[0])} (Domingos sin turno programado)`;
        } else {
          const sunStarts = sunSlots.map(s => s.start_time).sort();
          const sunEnds = sunSlots.map(s => s.end_time).sort().reverse();
          weekendText = `Domingos de ${formatTime12h(sunStarts[0])} a ${formatTime12h(sunEnds[0])} (Sábados sin turno programado)`;
        }
      }

      const todaySlots = activeSlots.filter(s => s.day_of_week === day);
      if (todaySlots.length > 0) {
        todayAdvisorsList = Array.from(new Set(todaySlots.map(s => s.fullname).filter(Boolean)));
        todayShiftsList = todaySlots.map(s => ({
          fullname: s.fullname,
          start_time: s.start_time,
          end_time: s.end_time,
          break_type: s.break_type,
          break_start: s.break_start
        }));

        const tStarts = todaySlots.map(s => s.start_time).sort();
        const tEnds = todaySlots.map(s => s.end_time).sort().reverse();
        todaySchedule = `Hoy de ${formatTime12h(tStarts[0])} a ${formatTime12h(tEnds[0])}`;

        const currentMinutes = today.getHours() * 60 + today.getMinutes();
        const [firstH, firstM] = tStarts[0].split(':').map(Number);
        const [lastH, lastM] = tEnds[0].split(':').map(Number);
        const firstMin = firstH * 60 + firstM;
        const lastMin = lastH * 60 + lastM;

        // Advisors on shift right now (not on break)
        for (const slot of todaySlots) {
          const [sh, sm] = slot.start_time.split(':').map(Number);
          const [eh, em] = slot.end_time.split(':').map(Number);
          const slotStartMin = sh * 60 + sm;
          const slotEndMin = eh * 60 + em;
          if (currentMinutes >= slotStartMin && currentMinutes <= slotEndMin) {
            let onBreak = false;
            if (slot.break_type && slot.break_type !== 'none' && slot.break_start) {
              const [bh, bm] = slot.break_start.split(':').map(Number);
              const breakStartMin = bh * 60 + bm;
              const breakDuration = slot.break_type === 'break_30' ? 30 : 60;
              if (currentMinutes >= breakStartMin && currentMinutes <= (breakStartMin + breakDuration)) {
                onBreak = true;
              }
            }
            if (!onBreak && slot.fullname) {
              currentAdvisorsList.push(slot.fullname);
            }
          }
        }
        currentAdvisorsList = Array.from(new Set(currentAdvisorsList));

        if (currentMinutes < firstMin) {
          nextOpeningText = `hoy a partir de las ${formatTime12h(tStarts[0])}`;
        } else if (currentMinutes > lastMin) {
          nextOpeningText = findNextOpeningFromActiveSlots(activeSlots, day) || "en el próximo turno de atención";
        } else {
          nextOpeningText = "en unos minutos (un asesor está en turno)";
        }
      } else {
        todaySchedule = `Hoy (${SCHEDULE_DAY_NAMES[day]}) no hay turno de asesores programado`;
        nextOpeningText = findNextOpeningFromActiveSlots(activeSlots, day) || "en el próximo turno de atención";
      }
    }
  } catch (err) {
    console.error("[Support Schedule Service] Error calculating dynamic schedule:", err.message);
  }

  const fullScheduleSummary = `${weekdayText}, y ${weekendText}`;
  if (!todaySchedule) {
    todaySchedule = (today.getDay() === 0 || today.getDay() === 6) ? weekendText : weekdayText;
  }
  if (!nextOpeningText) {
    nextOpeningText = "en el próximo turno de soporte";
  }

  const activeAdvisorsText = activeAdvisorsList.length > 0 ? activeAdvisorsList.join(', ') : 'Equipo de Asesores';
  const todayAdvisorsText = todayAdvisorsList.length > 0 ? todayAdvisorsList.join(', ') : activeAdvisorsText;
  const currentAdvisorsText = currentAdvisorsList.length > 0 ? currentAdvisorsList.join(', ') : 'Ninguno en este momento';
  const todayShiftsDetail = todayShiftsList.length > 0
    ? todayShiftsList.map(s => `${s.fullname} (${formatTime12h(s.start_time)} a ${formatTime12h(s.end_time)})`).join(', ')
    : '';

  return {
    weekdayText,
    weekendText,
    fullScheduleSummary,
    todaySchedule,
    nextOpeningText,
    activeAdvisors: activeAdvisorsList,
    activeAdvisorsText,
    todayAdvisors: todayAdvisorsList,
    todayAdvisorsText,
    todayShiftsList,
    todayShiftsDetail,
    currentAdvisors: currentAdvisorsList,
    currentAdvisorsText
  };
}

/**
 * Obtiene la hora exacta a la que deben dispararse los cobros hoy:
 * exactamente 45 minutos después de la hora de entrada del primer turno o apertura de soporte.
 * Retorna { hour: number, minute: number, timeStr: string, openingTimeStr: string }
 */
async function getTodayAutoCobrosTime() {
  const config = getSupportScheduleConfig();
  const today = getNowInBogota();
  const day = today.getDay(); // 0 = Sunday, 6 = Saturday
  const isWeekend = (day === 0 || day === 6);

  let openingStr = isWeekend ? (config.weekend_start || "10:00") : (config.weekday_start || "10:00");

  // Intentar obtener la hora del primer turno de asesores de hoy si existe
  try {
    const { pool } = require('./database');
    const dayOffset = today.getDay() === 0 ? -6 : 1 - today.getDay();
    const monday = new Date(today);
    monday.setDate(today.getDate() + dayOffset);
    const year = monday.getFullYear();
    const month = String(monday.getMonth() + 1).padStart(2, '0');
    const dateVal = String(monday.getDate()).padStart(2, '0');
    const currentWeekStart = `${year}-${month}-${dateVal}`;

    const [allSchedules] = await pool.query(
      "SELECT start_time, day_of_week, week_start, agent_id FROM agent_schedules WHERE week_start = ? OR week_start = 'default'",
      [currentWeekStart]
    );

    if (allSchedules && allSchedules.length > 0) {
      const agentsWithCustomWeek = new Set(
        allSchedules.filter(s => s.week_start === currentWeekStart).map(s => s.agent_id)
      );
      const resolved = allSchedules.filter(s => {
        if (agentsWithCustomWeek.has(s.agent_id)) return s.week_start === currentWeekStart;
        return s.week_start === 'default';
      });
      const todaySlots = resolved.filter(s => s.day_of_week === day);
      if (todaySlots.length > 0) {
        const sortedStarts = todaySlots.map(s => s.start_time.substring(0, 5)).sort();
        if (sortedStarts[0]) {
          openingStr = sortedStarts[0];
        }
      }
    }
  } catch (e) {
    console.error("[getTodayAutoCobrosTime] Error leyendo turnos de base de datos:", e.message);
  }

  const [h, m] = openingStr.split(':').map(Number);
  const totalOpeningMinutes = h * 60 + m;
  const targetCobrosMinutes = totalOpeningMinutes; // Inicia justo a la hora de entrada de soporte (en rondas de ~30 min)

  const cobroH = Math.floor(targetCobrosMinutes / 60) % 24;
  const cobroM = targetCobrosMinutes % 60;
  const timeStr = `${String(cobroH).padStart(2, '0')}:${String(cobroM).padStart(2, '0')}`;

  return {
    hour: cobroH,
    minute: cobroM,
    timeStr,
    openingTimeStr: openingStr
  };
}

/**
 * Determina si el mensaje o contexto entrante corresponde a un comprobante o intención de pago
 * que debe eximirse del envío de la plantilla offline para dar prioridad al OCR o procesamiento de pago.
 * @param {string|object} messageOrText - Mensaje entrante, texto o batch context
 * @param {boolean} hasMedia - Indica si el mensaje incluye adjuntos multimedia
 * @returns {boolean}
 */
function shouldSuppressOfflineForPayment(messageOrText, hasMedia = false) {
  if (hasMedia) return true;
  if (!messageOrText) return false;

  let text = '';
  if (typeof messageOrText === 'string') {
    text = messageOrText;
  } else if (typeof messageOrText === 'object') {
    if (messageOrText.hasMedia || messageOrText.hasPaymentReceipt) return true;
    text = messageOrText.body || messageOrText.text || messageOrText.caption || '';
  }

  const cleanText = text.trim().toLowerCase();
  if (!cleanText) return false;

  const paymentCourtesyPatterns = [
    /^(gracias|muchas gracias|mil gracias|listo gracias|ok gracias|vale gracias|grx|grax)[\s!.]*$/i,
    /(ya\s*(te\s*)?(pagu[eé]|hice el pago|hice la transferencia|transfer[ií]|cancel[eé]|envi[eé]))/i,
    /(adjunto|comparto|envio|envío|mando|va|aqu[ií]\s*est[aá]|te\s*dejo)\s*(el\s*)?(pago|comprobante|soporte|recibo|transferencia)/i,
    /\b(comprobante|soporte|recibo|voucher)\b/i,
    /\b(nequi|daviplata|bancolombia|transfiya|pse|bre-b|bre-v)\b/i
  ];

  return paymentCourtesyPatterns.some(pattern => pattern.test(cleanText));
}

module.exports = {
  getSupportScheduleConfig,
  saveSupportScheduleConfig,
  normalizeWhatsAppContactNumber,
  syncConnectedWhatsAppNumber,
  getActiveWhatsAppContactNumber,
  isSupportOpen,
  getQueuePosition,
  checkUpcomingDayCoverage,
  getTodayScheduledShifts,
  getOfflineReplyMessage,
  getDynamicSupportSchedule,
  getTodayAutoCobrosTime,
  getNowInBogota,
  formatTime12h,
  shouldSuppressOfflineForPayment
};