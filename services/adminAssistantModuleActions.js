const { pool } = require('../database');
const { logAdminAction } = require('../auditService');

function normalizeTail10(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : d;
}

async function resolveClientPhoneFromQuery(phoneOrName) {
  const raw = String(phoneOrName || '').trim();
  if (!raw) return { phone: '', name: '', rows: [] };

  const digits = raw.replace(/\D/g, '');
  if (digits.length >= 7) {
    const tail = digits.slice(-10);
    const [rows] = await pool.query(
      `SELECT slot_row_num, streaming, nombre, apellido, whatsapp, numero, correo, contrasena, customer_mail, pin_perfil, vencimiento, deben, observaciones
       FROM inventory_slots
       WHERE REPLACE(REPLACE(REPLACE(numero, ' ', ''), '+', ''), '-', '') LIKE ?
          OR REPLACE(REPLACE(REPLACE(whatsapp, ' ', ''), '+', ''), '-', '') LIKE ?
       ORDER BY slot_row_num ASC
       LIMIT 20`,
      [`%${tail}`, `%${tail}`]
    );
    const name = rows[0] ? `${rows[0].nombre || ''} ${rows[0].apellido || ''}`.trim() : '';
    return { phone: tail, name, rows };
  }

  const like = `%${raw}%`;
  const compactNoSpaces = `%${raw.replace(/\s+/g, '')}%`;
  const [rows] = await pool.query(
    `SELECT slot_row_num, streaming, nombre, apellido, whatsapp, numero, correo, contrasena, customer_mail, pin_perfil, vencimiento, deben, observaciones
     FROM inventory_slots
     WHERE LOWER(CONCAT_WS(' ', nombre, apellido, whatsapp)) LIKE LOWER(?)
        OR LOWER(correo) LIKE LOWER(?)
        OR REPLACE(LOWER(correo), ' ', '') LIKE LOWER(?)
        OR LOWER(customer_mail) LIKE LOWER(?)
     ORDER BY slot_row_num ASC
     LIMIT 30`,
    [like, like, compactNoSpaces, like]
  );
  const firstPhone = rows[0] ? normalizeTail10(rows[0].numero || rows[0].whatsapp) : '';
  const name = rows[0] ? `${rows[0].nombre || ''} ${rows[0].apellido || ''}`.trim() : raw;
  return { phone: firstPhone, name, rows };
}

// 7. DISPOSITIVOS IA (Claude / ChatGPT): consultar o resetear
async function executeManageAiDevices(params, { agentName, agentEmail }) {
  const { loadDeviceUsage, resetDeviceUsage } = require('../deviceLimitService');
  const mode = String(params.mode || 'query').toLowerCase() === 'reset' ? 'reset' : 'query';
  const queryText = String(params.phone || params.client_query || '').trim();
  const platformFilter = String(params.platform || '').trim().toUpperCase();

  if (!queryText) {
    return {
      executed: false,
      answer: '⚠️ Dime el **nombre o teléfono** del cliente para revisar o resetear sus dispositivos IA (ej: *"cuántos dispositivos lleva Nikolas Mendoza"* o *"resetea los dispositivos de 3214747625"*).',
      buttons: [{ label: '🔑 Ir a 2FA y Correos', tab: 'gpt' }]
    };
  }

  const resolved = await resolveClientPhoneFromQuery(queryText);
  const tail = resolved.phone;
  if (!tail || tail.length < 7) {
    return {
      executed: false,
      answer: `🔍 No encontré el teléfono de **"${queryText}"** en \`inventory_slots\`. Pásame el número de WhatsApp (10 dígitos) y lo reviso de una.`,
      buttons: [{ label: '🗂️ Ir a Base de Datos', tab: 'db' }]
    };
  }

  const usage = loadDeviceUsage();
  const matchingEntries = Object.entries(usage).filter(([k]) => k.startsWith(`${tail}_`));

  if (mode === 'reset') {
    const emailFilter = params.account_email ? String(params.account_email).trim().toLowerCase() : null;
    const resetRes = resetDeviceUsage(tail, emailFilter);
    logAdminAction({
      agentEmail,
      agentName,
      action: 'AI_ASSISTANT_RESET_AI_DEVICES',
      target: tail,
      details: { client: resolved.name || queryText, emailFilter, resetRes }
    });
    return {
      executed: true,
      action: 'manage_ai_devices',
      answer: `✅ **Dispositivos IA reseteados a 0/3**\n\n` +
        `• **Cliente:** ${resolved.name || queryText} (\`${tail}\`)\n` +
        `• **Registros limpiados:** ${matchingEntries.length || 1}${emailFilter ? ` (${emailFilter})` : ' (todas sus cuentas IA)'}\n` +
        `• **Autorizado por:** ${agentName}`,
      buttons: [{ label: '🔑 Ir a 2FA y Correos', tab: 'gpt' }]
    };
  }

  if (matchingEntries.length === 0) {
    const aiSlots = resolved.rows.filter(r => /CLAUDE|GPT/i.test(String(r.streaming || '')));
    const slotInfo = aiSlots.length > 0
      ? `\n\nServicios IA activos en BD:\n${aiSlots.map(s => `• **${s.streaming}** — \`${s.correo}\` (vence \`${s.deben || 'N/A'}\`)`).join('\n')}`
      : '';
    return {
      executed: true,
      action: 'manage_ai_devices',
      answer: `📱 **${resolved.name || queryText}** (\`${tail}\`) tiene **0/3 dispositivos registrados** actualmente en \`device_usage.json\`.${slotInfo}`,
      buttons: [{ label: '🔑 Ir a 2FA y Correos', tab: 'gpt' }]
    };
  }

  const lines = matchingEntries.map(([key, rec]) => {
    const sessions = Array.isArray(rec.sessions) ? rec.sessions : [];
    const sessText = sessions.map((s, i) => {
      const dt = s.timestamp ? new Date(s.timestamp - 5 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ') : 'N/A';
      return `  ${i + 1}) ${s.deviceLabel || 'WhatsApp'} · IP \`${s.ip || 'unknown'}\` · ${dt}`;
    }).join('\n');
    return `• **Clave:** \`${key}\` — **${rec.count || sessions.length}/3 usados**\n${sessText || '  Sin sesiones detalladas'}`;
  }).join('\n\n');

  return {
    executed: true,
    action: 'manage_ai_devices',
    answer: `📱 **Dispositivos IA de ${resolved.name || queryText} (\`${tail}\`)**\n\n${lines}\n\n_Si quieres dejarlo en 0/3, solo dime "resetea los dispositivos de ${resolved.name || tail}"._`,
    buttons: [{ label: '🔑 Ir a 2FA y Correos', tab: 'gpt' }]
  };
}

// 8. BASE DE DATOS: consultar, editar campos o cortar servicio (casilla virgen)
async function executeClientSlotOperation(params, { agentName, agentEmail }) {
  const { updateExcelData } = require('../apiService');
  const subaction = ['lookup', 'edit_fields', 'cut_service'].includes(String(params.subaction || '').toLowerCase())
    ? String(params.subaction).toLowerCase()
    : 'lookup';
  const queryText = String(params.phone || params.client_query || params.account_email || params.account_query || params.email || '').trim();
  const platformFilter = String(params.platform || '').trim().toUpperCase();

  if (!queryText) {
    return {
      executed: false,
      answer: '⚠️ Dime el **nombre, teléfono o correo** del cliente para buscarlo en Base de Datos.',
      buttons: [{ label: '🗂️ Ir a Base de Datos', tab: 'db' }]
    };
  }

  const resolved = await resolveClientPhoneFromQuery(queryText);
  let matches = resolved.rows;
  if (platformFilter && matches.length > 0) {
    const filtered = matches.filter(r => String(r.streaming || '').toUpperCase().includes(platformFilter));
    if (filtered.length > 0) matches = filtered;
  }

  if (matches.length === 0) {
    return {
      executed: false,
      answer: `🔍 No encontré registros activos en \`inventory_slots\` para **"${queryText}"**${platformFilter ? ` en **${platformFilter}**` : ''}.`,
      buttons: [{ label: '🗂️ Ir a Base de Datos', tab: 'db' }]
    };
  }

  if (subaction === 'lookup') {
    const cards = matches.slice(0, 10).map(r => {
      const full = `${r.nombre || ''} ${r.apellido || ''}`.trim() || 'Cupo libre';
      const extraMail = r.customer_mail ? ` · Cliente: \`${r.customer_mail}\`` : '';
      const pin = r.pin_perfil ? ` · PIN: \`${r.pin_perfil}\`` : '';
      return `• **Fila #${r.slot_row_num} — ${r.streaming}**\n  👤 ${full} (\`${r.numero || 'Sin tel'}\`)\n  📧 \`${r.correo || 'N/A'}\` · 🔑 \`${r.contrasena || 'N/A'}\`${extraMail}${pin}\n  📅 Vence cliente: **${r.deben || 'N/A'}** · Matriz: \`${r.vencimiento || 'N/A'}\`${r.observaciones ? `\n  📝 ${r.observaciones}` : ''}`;
    }).join('\n\n');
    return {
      executed: true,
      action: 'client_slot_lookup',
      answer: `🗂️ **Registros encontrados para "${queryText}" (${matches.length}):**\n\n${cards}`,
      buttons: [{ label: '🗂️ Ir a Base de Datos', tab: 'db' }]
    };
  }

  if (matches.length > 1 && !params.row_number) {
    const list = matches.slice(0, 8).map(r => `• Fila **#${r.slot_row_num}**: **${r.streaming}** — ${`${r.nombre || ''} ${r.apellido || ''}`.trim() || 'Libre'} (\`${r.correo}\`, vence \`${r.deben || 'N/A'}\`)`).join('\n');
    return {
      executed: false,
      answer: `Encontré **${matches.length} filas** para **"${queryText}"**:\n\n${list}\n\nIndícame el **número de fila** (ej. *"fila #196"*) o la plataforma exacta para aplicar el cambio sin errores.`,
      buttons: [{ label: '🗂️ Ir a Base de Datos', tab: 'db' }]
    };
  }

  const target = params.row_number
    ? (matches.find(m => Number(m.slot_row_num) === Number(params.row_number)) || matches[0])
    : matches[0];

  if (subaction === 'cut_service') {
    const leaveVirgin = params.leave_virgin !== false;
    const reason = String(params.reason || 'Corte vía Asistente IA').trim();
    const todayStr = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);

    if (leaveVirgin) {
      // Guardar respaldo en excel_historical_records
      const prevPhone = String(target.numero || '').replace(/\D/g, '');
      if (prevPhone) {
        await pool.query(
          `INSERT INTO excel_historical_records
           (customer_phone, streaming_platform, account_email, profile_name, profile_pin, fecha_corte, vencimiento, payment_method, amount_paid)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [prevPhone, target.streaming || '', target.customer_mail || target.correo || '', `${target.nombre || ''} ${target.apellido || ''}`.trim(), target.pin_perfil || '', todayStr, target.deben || null, 'Corte Asistente IA', 0]
        ).catch(() => {});
      }
      await updateExcelData(target.slot_row_num, {
        Nombre: '',
        apellido: '',
        whatsapp: '',
        numero: '',
        'customer mail': '',
        'pin perfil': '',
        deben: '',
        observaciones: ''
      });
    } else {
      await updateExcelData(target.slot_row_num, {
        observaciones: `cortar - ${reason} (${agentName} ${todayStr})`
      });
    }

    logAdminAction({
      agentEmail,
      agentName,
      action: 'AI_ASSISTANT_CUT_SERVICE',
      target: `row#${target.slot_row_num}`,
      details: { streaming: target.streaming, correo: target.correo, leaveVirgin, reason }
    });

    return {
      executed: true,
      action: 'client_slot_cut',
      answer: `✂️ **Servicio ${leaveVirgin ? 'cortado y casilla liberada (virgen)' : 'marcado para cortar'}**\n\n` +
        `• **Fila:** \`#${target.slot_row_num}\` — **${target.streaming}** (\`${target.correo}\`)\n` +
        `• **Cliente anterior:** ${`${target.nombre || ''} ${target.apellido || ''}`.trim() || 'N/A'} (\`${target.numero || 'N/A'}\`)\n` +
        `• **Motivo:** ${reason}\n` +
        `• **Sincronizado en MariaDB y Excel Online.**`,
      buttons: [{ label: '🗂️ Ver Base de Datos', tab: 'db' }]
    };
  }

  // subaction === 'edit_fields'
  const rawFields = params.fields && typeof params.fields === 'object' ? params.fields : {};
  const allowedMap = {
    correo: 'correo',
    contrasena: 'contraseña',
    contraseña: 'contraseña',
    password: 'contraseña',
    customer_mail: 'customer mail',
    pin_perfil: 'pin perfil',
    pin: 'pin perfil',
    observaciones: 'observaciones',
    nombre: 'Nombre',
    apellido: 'apellido',
    numero: 'numero',
    deben: 'deben'
  };
  const updates = {};
  for (const [k, v] of Object.entries(rawFields)) {
    const mapped = allowedMap[k.toLowerCase()];
    if (mapped && v !== undefined) {
      updates[mapped] = v === null ? '' : String(v).trim();
    }
  }
  if (Object.keys(updates).length === 0) {
    return {
      executed: false,
      answer: '⚠️ Indícame qué campo quieres modificar (por ejemplo: contraseña, correo, PIN, customer mail u observaciones).',
      buttons: [{ label: '🗂️ Ir a Base de Datos', tab: 'db' }]
    };
  }

  await updateExcelData(target.slot_row_num, updates);
  let extraRows = 0;
  if (updates['contraseña'] && params.apply_password_to_account && target.correo) {
    const [siblings] = await pool.query(
      `SELECT slot_row_num FROM inventory_slots WHERE LOWER(correo) = LOWER(?) AND UPPER(streaming) = UPPER(?) AND slot_row_num != ?`,
      [target.correo, target.streaming, target.slot_row_num]
    );
    for (const s of siblings) {
      await updateExcelData(s.slot_row_num, { 'contraseña': updates['contraseña'] });
      extraRows++;
    }
  }

  logAdminAction({
    agentEmail,
    agentName,
    action: 'AI_ASSISTANT_EDIT_SLOT',
    target: `row#${target.slot_row_num}`,
    details: { streaming: target.streaming, updates: Object.keys(updates), extraRows }
  });

  return {
    executed: true,
    action: 'client_slot_edit',
    answer: `✅ **Fila #${target.slot_row_num} (${target.streaming}) actualizada en MariaDB y Excel**\n\n` +
      `• **Campos actualizados:** ${Object.entries(updates).map(([k, v]) => `**${k}**: \`${v || '(vacío)'}\``).join(' · ')}` +
      (extraRows > 0 ? `\n• **Propagado a:** ${extraRows} fila(s) adicionales de \`${target.correo}\`.` : ''),
    buttons: [{ label: '🗂️ Ver Base de Datos', tab: 'db' }]
  };
}

// 9. STOCK Y DISPONIBILIDAD (+ ENLACES / DIRECCIONES FAMILIARES)
let accountFamilyColsReady = false;

/**
 * Asegura que stream_accounts cuente con invite_link y family_address.
 */
async function ensureAccountFamilyColumns() {
  if (accountFamilyColsReady) return;
  try {
    await pool.query('ALTER TABLE stream_accounts ADD COLUMN IF NOT EXISTS invite_link TEXT NULL, ADD COLUMN IF NOT EXISTS family_address VARCHAR(255) NULL');
  } catch (_) {
    try { await pool.query('ALTER TABLE stream_accounts ADD COLUMN invite_link TEXT NULL'); } catch (__) {}
    try { await pool.query('ALTER TABLE stream_accounts ADD COLUMN family_address VARCHAR(255) NULL'); } catch (__) {}
  }
  accountFamilyColsReady = true;
}

/**
 * Devuelve mapas (por plataforma__correo y por correo) con enlace y dirección de stream_accounts.
 */
async function getAccountFamilyInfoMap() {
  await ensureAccountFamilyColumns();
  const [rows] = await pool.query(
    `SELECT LOWER(TRIM(account_email)) AS email_low, UPPER(TRIM(streaming_platform)) AS plat_up,
            invite_link, family_address
     FROM stream_accounts
     WHERE (invite_link IS NOT NULL AND TRIM(invite_link) != '')
        OR (family_address IS NOT NULL AND TRIM(family_address) != '')`
  );
  const byExact = new Map();
  const byEmail = new Map();
  for (const r of (rows || [])) {
    if (!r.email_low) continue;
    const item = {
      inviteLink: String(r.invite_link || '').trim(),
      familyAddress: String(r.family_address || '').trim()
    };
    if (r.plat_up) byExact.set(`${r.plat_up}__${r.email_low}`, item);
    if (!byEmail.has(r.email_low)) byEmail.set(r.email_low, item);
  }
  return { byExact, byEmail };
}

/**
 * Guarda o actualiza el enlace de invitación familiar y/o dirección en stream_accounts.
 */
async function saveAccountFamilyInfo({ email, platform = '', inviteLink, familyAddress }) {
  await ensureAccountFamilyColumns();
  const cleanEmail = String(email || '').trim();
  const cleanPlat = String(platform || '').trim().toUpperCase();
  if (!cleanEmail) throw new Error('El correo de la cuenta es obligatorio.');

  const [existingRows] = await pool.query(
    `SELECT id, UPPER(TRIM(streaming_platform)) AS plat_up, invite_link, family_address
     FROM stream_accounts
     WHERE LOWER(TRIM(account_email)) = LOWER(?)
     ORDER BY id DESC`,
    [cleanEmail]
  );

  const matchRow = cleanPlat
    ? (existingRows.find(r => r.plat_up === cleanPlat) || existingRows.find(r => !r.plat_up) || existingRows[0])
    : (
        existingRows.find(r => (r.invite_link && String(r.invite_link).trim()) || (r.family_address && String(r.family_address).trim())) ||
        existingRows.find(r => ['SPOTIFY', 'YOUTUBE', 'APPLE ONE', 'GEMINI'].includes(r.plat_up)) ||
        existingRows[0]
      );

  const nextLink = inviteLink !== undefined ? String(inviteLink || '').trim() : (matchRow ? String(matchRow.invite_link || '').trim() : '');
  const nextAddress = familyAddress !== undefined ? String(familyAddress || '').trim() : (matchRow ? String(matchRow.family_address || '').trim() : '');

  if (matchRow) {
    await pool.query(
      `UPDATE stream_accounts SET invite_link = ?, family_address = ? WHERE id = ?`,
      [nextLink || null, nextAddress || null, matchRow.id]
    );
  } else {
    let resolvedPlat = cleanPlat;
    if (!resolvedPlat) {
      const [slotPlat] = await pool.query(
        'SELECT UPPER(TRIM(streaming)) AS plat FROM inventory_slots WHERE LOWER(TRIM(correo)) = LOWER(?) LIMIT 1',
        [cleanEmail]
      );
      resolvedPlat = (slotPlat && slotPlat[0] && slotPlat[0].plat) ? slotPlat[0].plat : 'SPOTIFY';
    }
    await pool.query(
      `INSERT INTO stream_accounts (account_email, streaming_platform, invite_link, family_address, status)
       VALUES (?, ?, ?, ?, 'active')`,
      [cleanEmail, resolvedPlat, nextLink || null, nextAddress || null]
    );
  }

  return {
    email: cleanEmail,
    platform: cleanPlat || (matchRow && matchRow.plat_up) || '',
    inviteLink: nextLink,
    familyAddress: nextAddress
  };
}

async function executeCheckStockAvailability(params) {
  const platformFilter = String(params.platform || '').trim().toUpperCase();
  const [familyMap, [rows]] = await Promise.all([
    getAccountFamilyInfoMap().catch(() => null),
    pool.query(
      `SELECT UPPER(TRIM(streaming)) AS plat, correo,
              COUNT(*) AS total,
              SUM(CASE WHEN (nombre IS NULL OR TRIM(nombre) = '') AND (numero IS NULL OR TRIM(numero) = '') THEN 1 ELSE 0 END) AS libres
       FROM inventory_slots
       WHERE streaming IS NOT NULL AND TRIM(streaming) != ''
       GROUP BY UPPER(TRIM(streaming)), correo`
    )
  ]);

  const byPlat = new Map();
  for (const r of rows) {
    if (!byPlat.has(r.plat)) byPlat.set(r.plat, { total: 0, libres: 0, accountsWithStock: [] });
    const entry = byPlat.get(r.plat);
    const total = Number(r.total || 0);
    const libres = Number(r.libres || 0);
    entry.total += total;
    entry.libres += libres;
    if (libres > 0 && r.correo) {
      const emailLow = String(r.correo).trim().toLowerCase();
      const fam = familyMap
        ? (familyMap.byExact.get(`${r.plat}__${emailLow}`) || familyMap.byEmail.get(emailLow) || null)
        : null;
      entry.accountsWithStock.push({
        correo: r.correo,
        libres,
        total,
        inviteLink: fam ? fam.inviteLink : '',
        familyAddress: fam ? fam.familyAddress : ''
      });
    }
  }

  if (platformFilter) {
    const matchedPlats = Array.from(byPlat.entries()).filter(([p]) => p.includes(platformFilter));
    if (matchedPlats.length === 0) {
      return {
        executed: true,
        action: 'check_stock_availability',
        answer: `📦 No encontré ninguna plataforma que coincida con **${platformFilter}** en \`inventory_slots\`.`,
        buttons: [{ label: '📦 Ver Disponibilidad Stock', tab: 'availability' }]
      };
    }
    const detail = matchedPlats.map(([p, info]) => {
      const accList = info.accountsWithStock.length > 0
        ? info.accountsWithStock.slice(0, 15).map(a => {
            let line = `  • \`${a.correo}\`: **${a.libres}** libre(s) de ${a.total}`;
            if (a.inviteLink) line += `\n    🔗 **Enlace:** ${a.inviteLink}`;
            if (a.familyAddress) line += `\n    📍 **Dirección:** ${a.familyAddress}`;
            return line;
          }).join('\n')
        : '  • 🔴 **AGOTADA (0 cupos libres)**';
      return `**${p}** — **${info.libres} libres** de ${info.total} cupos:\n${accList}`;
    }).join('\n\n');

    // Capacidad potencial NETFLIX EXTRA (<2 miembros extra en cuentas matriz NETFLIX)
    let extraCapacityBlock = '';
    if (matchedPlats.some(([p]) => p.includes('NETFLIX')) || platformFilter.includes('EXTRA')) {
      const nfMasters = new Set();
      const extraCountByMail = new Map();
      const rawMailByKey = new Map();
      for (const r of rows) {
        const mailClean = String(r.correo || '').trim();
        const mailLow = mailClean.toLowerCase();
        if (!mailLow) continue;
        if (r.plat === 'NETFLIX') {
          nfMasters.add(mailLow);
          if (!rawMailByKey.has(mailLow)) rawMailByKey.set(mailLow, mailClean);
        } else if (r.plat === 'NETFLIX EXTRA') {
          extraCountByMail.set(mailLow, (extraCountByMail.get(mailLow) || 0) + Number(r.total || 0));
          if (!rawMailByKey.has(mailLow)) rawMailByKey.set(mailLow, mailClean);
        }
      }
      const expandable = [];
      for (const mailLow of nfMasters) {
        const used = extraCountByMail.get(mailLow) || 0;
        if (used < 2) expandable.push({ correo: rawMailByKey.get(mailLow) || mailLow, used, freeCap: 2 - used });
      }
      if (expandable.length > 0) {
        extraCapacityBlock = `\n\n💡 **Capacidad NETFLIX EXTRA sin pagar/activar (< 2 Extras en cuenta matriz):**\n` +
          expandable.slice(0, 10).map(e => `  • \`${e.correo}\`: **${e.freeCap}** cupo(s) por activar (${e.used}/2 ocupados)`).join('\n') +
          `\n  _Nota: estas plazas NO están pagadas ni creadas todavía en \`inventory_slots\`; al activar el miembro extra en Netflix se agrega el cupo al sistema._`;
      }
    }

    return {
      executed: true,
      action: 'check_stock_availability',
      answer: `📦 **Stock en tiempo real (${platformFilter})**\n\n${detail}${extraCapacityBlock}`,
      buttons: [{ label: '📦 Ir a Disponibilidad Stock', tab: 'availability' }]
    };
  }

  const all = Array.from(byPlat.entries()).sort((a, b) => b[1].libres - a[1].libres);
  const totalLibres = all.reduce((s, [, v]) => s + v.libres, 0);
  const agotadas = all.filter(([, v]) => v.libres === 0).map(([p]) => p);
  const topConStock = all.filter(([, v]) => v.libres > 0).slice(0, 15).map(([p, v]) => `• **${p}:** ${v.libres} libres (de ${v.total})`).join('\n');

  return {
    executed: true,
    action: 'check_stock_availability',
    answer: `📦 **Resumen de Stock en tiempo real (${totalLibres} perfiles libres en total)**\n\n` +
      `${topConStock}\n\n` +
      (agotadas.length > 0 ? `🔴 **Agotadas (0 cupos):** ${agotadas.join(', ')}` : '🟢 **Ninguna plataforma agotada.**'),
    buttons: [{ label: '📦 Ver Disponibilidad Stock', tab: 'availability' }]
  };
}

// 10. BÓVEDA CIFRADA DE CORREOS (AES-256-GCM)
async function executeSaveEmailVault(params, { agentName, agentEmail }) {
  const { upsertVaultEntry } = require('./emailVaultService');
  const email = String(params.email || '').trim().toLowerCase();
  if (!email || !email.includes('@')) {
    return {
      executed: false,
      answer: '⚠️ Indícame un correo válido (con `@`) para guardarlo en la Bóveda Cifrada.',
      buttons: [{ label: '🔐 Ir a Bóveda de Correos', tab: 'gpt' }]
    };
  }

  const domain = email.split('@')[1] || '';
  const defaultProvider = domain === 'gmail.com' ? 'Gmail' : (domain.includes('outlook') || domain.includes('hotmail') ? 'Outlook' : 'Otro');
  const saved = await upsertVaultEntry({
    email,
    provider: params.provider || defaultProvider,
    emailPassword: params.email_password !== undefined ? params.email_password : undefined,
    appPassword: params.app_password !== undefined ? params.app_password : undefined,
    recoveryEmail: params.recovery_email,
    recoveryPhone: params.recovery_phone,
    notes: params.notes,
    updatedBy: agentName || agentEmail || 'Admin'
  });

  logAdminAction({
    agentEmail,
    agentName,
    action: 'AI_ASSISTANT_EMAIL_VAULT_SAVE',
    target: saved.email,
    details: { provider: saved.provider, hasPassword: saved.hasEmailPassword, hasAppPassword: saved.hasAppPassword }
  });

  return {
    executed: true,
    action: 'save_email_vault',
    answer: `🔐 **Correo guardado y cifrado (AES-256) en la Bóveda**\n\n` +
      `• **Correo:** \`${saved.email}\` (${saved.provider})\n` +
      `• **Contraseña buzón:** ${saved.hasEmailPassword ? '✅ Cifrada' : 'Sin definir'}\n` +
      `• **App Password:** ${saved.hasAppPassword ? '✅ Cifrada' : 'Sin definir'}\n` +
      (saved.notes ? `• **Notas:** ${saved.notes}` : ''),
    buttons: [{ label: '🔐 Ver Bóveda de Correos', tab: 'gpt' }]
  };
}

// 11. WIN-BACK / REACTIVACIÓN
async function executeManageWinback(params, { agentName, agentEmail }) {
  const winback = require('./winbackCampaignService');
  const subaction = String(params.subaction || 'status').toLowerCase();

  if (subaction === 'pause' || subaction === 'resume' || subaction === 'update_config') {
    const patch = {};
    if (subaction === 'pause') patch.is_active = false;
    if (subaction === 'resume') patch.is_active = true;
    if (params.interval_minutes) patch.interval_minutes = Number(params.interval_minutes);
    if (params.daily_cap) patch.daily_cap = Number(params.daily_cap);
    if (params.message_template) patch.message_template = String(params.message_template);

    const res = await winback.updateWinbackConfig(patch);
    logAdminAction({
      agentEmail,
      agentName,
      action: 'AI_ASSISTANT_WINBACK_UPDATE',
      target: 'winback_campaign_config',
      details: { subaction, patch: { ...patch, message_template: patch.message_template ? '[updated]' : undefined } }
    });
    const cfg = res.config || {};
    return {
      executed: true,
      action: 'manage_winback',
      answer: `✅ **Campaña Win-Back actualizada**\n\n` +
        `• **Estado:** ${cfg.is_active ? '🟢 ACTIVA' : '⏸️ PAUSADA'}\n` +
        `• **Ritmo:** cada **${cfg.interval_minutes} ± ${cfg.jitter_minutes} min** (tope **${cfg.daily_cap}/día**)\n` +
        `• **Enviados hoy:** ${res.sentToday || 0} · **Pendientes:** ${res.counts?.pending || 0}`,
      buttons: [{ label: '📣 Ir a Rescate / Win-Back', tab: 'historical_rescue' }]
    };
  }

  const st = await winback.getWinbackStatus();
  const cfg = st.config || {};
  return {
    executed: true,
    action: 'manage_winback',
    answer: `📣 **Estado en vivo de Campaña Win-Back**\n\n` +
      `• **Estado:** ${cfg.is_active ? '🟢 ACTIVA' : '⏸️ PAUSADA'} (cada ${cfg.interval_minutes} ± ${cfg.jitter_minutes} min, tope ${cfg.daily_cap}/día)\n` +
      `• **Enviados hoy:** **${st.sentToday || 0}** · **Pendientes:** **${st.counts?.pending || 0}**\n` +
      `• **Resultados:** Vistos: ${st.outcomeCounts?.visto || 0} · Interesados: ${st.outcomeCounts?.interesado || 0} · Compró: ${st.outcomeCounts?.compro || 0} · No interesado: ${st.outcomeCounts?.no_interesado || 0}`,
    buttons: [{ label: '📣 Ir a Rescate / Win-Back', tab: 'historical_rescue' }]
  };
}

// 12. LABORES / TAREAS: listar pendientes o completar #ID
async function executeManageTasks(params, { agentName, agentEmail }) {
  const subaction = String(params.subaction || 'list').toLowerCase();

  if (subaction === 'complete' && params.task_id) {
    const id = Number(params.task_id);
    const [res] = await pool.query(
      `UPDATE heavy_tickets SET status = 'completed', updated_at = NOW() WHERE id = ?`,
      [id]
    );
    if (!res.affectedRows) {
      return { executed: false, answer: `🔍 No encontré la tarea **#${id}** en Labores.`, buttons: [{ label: '📋 Ver Labores', tab: 'tickets' }] };
    }
    await pool.query(
      'INSERT INTO heavy_ticket_comments (ticket_id, agent_name, comment) VALUES (?, ?, ?)',
      [id, agentName || 'Admin', `Marcada como completada vía Asistente Sheerit por ${agentName || 'Admin'}.`]
    ).catch(() => {});
    logAdminAction({ agentEmail, agentName, action: 'AI_ASSISTANT_COMPLETE_TASK', target: `heavy_ticket#${id}`, details: { id } });
    return {
      executed: true,
      action: 'manage_tasks',
      answer: `✅ **Tarea #${id} marcada como completada** por ${agentName}.`,
      buttons: [{ label: '📋 Ver Labores', tab: 'tickets' }]
    };
  }

  const agentFilter = String(params.assigned_agent || '').trim();
  const [rows] = agentFilter
    ? await pool.query(
        `SELECT id, title, priority, status, assigned_agent, created_at FROM heavy_tickets WHERE status != 'completed' AND LOWER(assigned_agent) LIKE LOWER(?) ORDER BY id DESC LIMIT 15`,
        [`%${agentFilter}%`]
      )
    : await pool.query(
        `SELECT id, title, priority, status, assigned_agent, created_at FROM heavy_tickets WHERE status != 'completed' ORDER BY id DESC LIMIT 15`
      );

  if (rows.length === 0) {
    return {
      executed: true,
      action: 'manage_tasks',
      answer: `🎉 No hay tareas pendientes${agentFilter ? ` asignadas a **${agentFilter}**` : ''} en el tablero de Labores.`,
      buttons: [{ label: '📋 Ver Labores', tab: 'tickets' }]
    };
  }

  const list = rows.map(t => `• **#${t.id}** [${String(t.priority || 'medium').toUpperCase()}] **${t.title}** — 👤 ${t.assigned_agent || 'Sin asignar'} (\`${t.status}\`)`).join('\n');
  return {
    executed: true,
    action: 'manage_tasks',
    answer: `📋 **Tareas pendientes en Labores (${rows.length}):**\n\n${list}\n\n_Puedes decirme "completa la tarea #ID" o "asígnale a Carol..."._`,
    buttons: [{ label: '📋 Ir a Labores / Tickets', tab: 'tickets' }]
  };
}

// 13. BOTS SAAS (/mi-bot / Kromex): estado y resolver tickets
async function executeManageSaasBots(params, { agentName, agentEmail }) {
  const subaction = String(params.subaction || 'status').toLowerCase();

  if (subaction === 'resolve_ticket' && params.ticket_id) {
    const id = Number(params.ticket_id);
    const note = String(params.admin_notes || `Resuelto vía Asistente Sheerit por ${agentName}`).trim();
    const [res] = await pool.query(
      `UPDATE saas_bot_bug_tickets SET status = 'resolved', admin_notes = ?, updated_at = NOW() WHERE id = ?`,
      [note, id]
    );
    if (!res.affectedRows) {
      return { executed: false, answer: `🔍 No encontré el ticket SaaS **#${id}**.`, buttons: [{ label: '🤖 Ir a Bots SaaS', tab: 'saas_bots' }] };
    }
    logAdminAction({ agentEmail, agentName, action: 'AI_ASSISTANT_RESOLVE_SAAS_TICKET', target: `saas_ticket#${id}`, details: { id, note } });
    return {
      executed: true,
      action: 'manage_saas_bots',
      answer: `✅ **Ticket SaaS #${id} marcado como resuelto**\n\n• **Nota técnica:** ${note}`,
      buttons: [{ label: '🤖 Ir a Bots SaaS (/mi-bot)', tab: 'saas_bots' }]
    };
  }

  const [tenants] = await pool.query(`SELECT id, business_name, owner_name, status, wa_status, wa_phone FROM saas_bot_tenants ORDER BY id ASC LIMIT 10`);
  const [bugs] = await pool.query(`SELECT id, tenant_id, title, status, created_at FROM saas_bot_bug_tickets WHERE status != 'resolved' ORDER BY id DESC LIMIT 10`);

  const tenantLines = tenants.map(t => `• **${t.business_name}** (${t.owner_name}) — WA: \`${t.wa_status}\` (${t.wa_phone || 'N/A'})`).join('\n');
  const bugLines = bugs.length > 0
    ? bugs.map(b => `• **Ticket #${b.id}** (\`${b.status}\`): ${b.title}`).join('\n')
    : '• 🟢 Sin tickets abiertos.';

  return {
    executed: true,
    action: 'manage_saas_bots',
    answer: `🤖 **Estado de Bots SaaS (/mi-bot)**\n\n**Clientes activos:**\n${tenantLines}\n\n**Tickets de bugs abiertos (${bugs.length}):**\n${bugLines}`,
    buttons: [{ label: '🤖 Ir a Bots SaaS (/mi-bot)', tab: 'saas_bots' }]
  };
}

// 14. BANDEJA DE CORREO / CÓDIGOS OTP: leer últimos correos, códigos y enlaces mágicos en tiempo real
async function executeCheckEmailInbox(params, { agentName, agentEmail }) {
  const fs = require('fs');
  const path = require('path');
  const { getEmailsFromInbox } = require('../gmailService');

  const rawQuery = String(params.email_query || params.email || params.account_query || '').trim();
  const platformFilter = String(params.platform || '').trim().toLowerCase();
  const limit = Math.min(Math.max(Number(params.limit) || 6, 1), 10);

  if (!rawQuery) {
    return {
      executed: false,
      answer: '⚠️ Indícame de qué correo o cuenta quieres revisar la bandeja (ej. *"código que llegó a sheeritdediagama"*).',
      buttons: [{ label: '📧 Abrir Bandejas de Correo', tab: 'emails' }]
    };
  }

  const compactQuery = rawQuery.toLowerCase().replace(/\s+/g, '');
  const tokensDir = path.join(__dirname, '..', 'tokens');
  let connectedEmails = [];
  if (fs.existsSync(tokensDir)) {
    connectedEmails = fs.readdirSync(tokensDir)
      .filter(f => f.startsWith('token_') && f.endsWith('.json'))
      .map(f => f.replace('token_', '').replace('.json', ''))
      .filter(e => e.includes('@') && e !== 'contacts');
  }

  // 1. Buscar coincidencia exacta o parcial en bandejas Gmail conectadas
  let targetEmail = connectedEmails.find(e => e.toLowerCase() === compactQuery)
    || connectedEmails.find(e => e.toLowerCase().replace(/\s+/g, '').includes(compactQuery))
    || connectedEmails.find(e => compactQuery.includes(e.split('@')[0].toLowerCase()));

  // 2. Si no está en tokens/, buscar correo completo en inventario para dar diagnóstico claro
  if (!targetEmail) {
    const [invRows] = await pool.query(
      `SELECT DISTINCT correo FROM active_inventory_slots
       WHERE correo IS NOT NULL AND correo != ''
         AND (LOWER(correo) LIKE LOWER(?) OR REPLACE(LOWER(correo), ' ', '') LIKE ?)
       LIMIT 5`,
      [`%${rawQuery}%`, `%${compactQuery}%`]
    );
    const invEmail = invRows[0]?.correo ? String(invRows[0].correo).trim() : rawQuery;
    const matchedConnected = connectedEmails.find(e => e.toLowerCase() === invEmail.toLowerCase());
    if (matchedConnected) {
      targetEmail = matchedConnected;
    } else {
      return {
        executed: true,
        action: 'check_email_inbox',
        answer: `📭 La bandeja **\`${invEmail}\`** no tiene un token Gmail OAuth activo en el servidor para lectura automática.\n\n` +
          `• **Bandejas conectadas disponibles (${connectedEmails.length}):** puedes conectarla o consultarla en **Correos → Bandejas Gmail**.`,
        buttons: [{ label: '📧 Abrir Bandejas de Correo', tab: 'emails' }]
      };
    }
  }

  let messages = [];
  try {
    messages = await getEmailsFromInbox(targetEmail, Math.max(limit, 8));
  } catch (err) {
    return {
      executed: true,
      action: 'check_email_inbox',
      answer: `⚠️ No pude leer la bandeja **\`${targetEmail}\`** en este momento: \`${err.message}\`.\n\nSi el token OAuth venció, reconéctalo en **Correos → Bandejas Gmail**.`,
      buttons: [{ label: '📧 Abrir Bandejas de Correo', tab: 'emails' }]
    };
  }

  if (!messages || messages.length === 0) {
    return {
      executed: true,
      action: 'check_email_inbox',
      answer: `📭 La bandeja **\`${targetEmail}\`** no tiene correos recientes.`,
      buttons: [{ label: '📧 Abrir Bandejas de Correo', tab: 'emails' }]
    };
  }

  // Si pidió una plataforma específica (ej. claude, netflix, disney, gpt), priorizar esos correos
  let selected = messages;
  if (platformFilter) {
    const matched = messages.filter(m =>
      `${m.subject || ''} ${m.from || ''} ${m.snippet || ''}`.toLowerCase().includes(platformFilter)
    );
    if (matched.length > 0) selected = matched;
  }
  selected = selected.slice(0, limit);

  const formatAge = (internalDate, fallbackDate) => {
    const ts = Number(internalDate);
    if (!ts || Number.isNaN(ts)) return fallbackDate || '';
    const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60000));
    if (diffMin < 60) return `hace ${diffMin} min`;
    const diffH = Math.round(diffMin / 60);
    if (diffH < 48) return `hace ${diffH} h`;
    return new Date(ts - 5 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
  };

  const lines = selected.map((m, idx) => {
    const age = formatAge(m.internalDate, m.date);
    const fromClean = String(m.from || 'Desconocido').replace(/<[^>]+>/g, '').trim();
    const parts = [`${idx + 1}. **${m.subject || 'Sin asunto'}** _(${age})_\n   De: ${fromClean}`];
    if (m.code) parts.push(`   🔐 **Código:** \`${m.code}\``);
    if (m.link) parts.push(`   🔗 **Enlace:** ${m.link}`);
    if (!m.code && !m.link && m.snippet) {
      parts.push(`   💬 ${String(m.snippet).slice(0, 140)}`);
    }
    return parts.join('\n');
  });

  logAdminAction({
    agentEmail,
    agentName,
    action: 'AI_ASSISTANT_CHECK_INBOX',
    target: targetEmail,
    details: { count: selected.length, platformFilter }
  });

  return {
    executed: true,
    action: 'check_email_inbox',
    answer: `📧 **Últimos correos / códigos en \`${targetEmail}\` (${selected.length}):**\n\n${lines.join('\n\n')}`,
    buttons: [{ label: '📧 Abrir Bandejas de Correo', tab: 'emails' }]
  };
}

/**
 * 15. Guardar enlace de invitación familiar y/o dirección de una cuenta matriz.
 */
async function executeSaveAccountFamilyInfo(params, { agentName, agentEmail }) {
  const emailQuery = String(params.account_email || params.email || '').trim();
  const platform = String(params.platform || '').trim().toUpperCase();
  const inviteLink = params.invite_link !== undefined ? params.invite_link : params.inviteLink;
  const familyAddress = params.family_address !== undefined ? params.family_address : params.familyAddress;

  if (!emailQuery) {
    return {
      executed: false,
      answer: '⚠️ Indícame el correo de la cuenta matriz para guardar el enlace o dirección (ej. *"guarda el enlace https://... y dirección Cl. 85... de sheerit6@gmail.com"*).',
      buttons: [{ label: '📦 Ir a Disponibilidad Stock', tab: 'availability' }]
    };
  }

  const saved = await saveAccountFamilyInfo({
    email: emailQuery,
    platform,
    inviteLink,
    familyAddress
  });

  logAdminAction({
    agentEmail,
    agentName,
    action: 'AI_ASSISTANT_SAVE_FAMILY_INFO',
    target: saved.email,
    details: { platform: saved.platform, hasLink: Boolean(saved.inviteLink), hasAddress: Boolean(saved.familyAddress) }
  });

  return {
    executed: true,
    action: 'save_account_family_info',
    answer: `✅ **Información familiar guardada para \`${saved.email}\`**\n` +
      `${saved.inviteLink ? `• 🔗 **Enlace:** ${saved.inviteLink}\n` : ''}` +
      `${saved.familyAddress ? `• 📍 **Dirección:** ${saved.familyAddress}\n` : ''}` +
      `Ya queda visible en **Disponibilidad Stock** y cuando consultes cupos libres aquí.`,
    buttons: [{ label: '📦 Ver Disponibilidad Stock', tab: 'availability' }]
  };
}

module.exports = {
  ensureAccountFamilyColumns,
  getAccountFamilyInfoMap,
  saveAccountFamilyInfo,
  executeManageAiDevices,
  executeClientSlotOperation,
  executeCheckStockAvailability,
  executeSaveEmailVault,
  executeManageWinback,
  executeManageTasks,
  executeManageSaasBots,
  executeCheckEmailInbox,
  executeSaveAccountFamilyInfo
};
