const fetch = require('node-fetch'); // Assuming node-fetch is available or using built-in fetch if Node 18+
const fs = require('fs');
const path = require('path');
const {
  getAllInventorySlots,
  updateInventorySlot,
  createInventorySlot,
  deleteInventorySlot
} = require('./services/inventoryDbService');

const USE_MARIADB_INVENTORY = process.env.USE_MARIADB_INVENTORY !== 'false';

const AZURE_API_URL = "https://jsondeexcel-c2f5befzdqgyfah9.canadaeast-01.azurewebsites.net/api/readexcelfunction";
const AZURE_HISTORICO_API_URL = "https://jsondeexcel-c2f5befzdqgyfah9.canadaeast-01.azurewebsites.net/api/readhistoricofunction";
const AZURE_WRITE_API_URL = "https://jsondeexcel-c2f5befzdqgyfah9.canadaeast-01.azurewebsites.net/api/writeexcelfunction";
const SUPPORT_API_URL = "https://sheerit.co/api/support.json";
const PLATFORMS_URL = "https://sheerit.co/data/platforms.json";

/**
 * Llama a la API de Azure con lógica de reintentos (Retries).
 * @param {number} retries - Cantidad de intentos antes de fallar.
 * @param {number} delay - Demora en ms entre intentos.
 * @returns {Promise<Array>} - Arreglo con los datos limpios de clientes.
 */
/**
 * Retorna la fecha actual normalizada a las 00:00:00 en la zona horaria de Bogotá (UTC-5).
 */
function getTodayInBogota() {
  const dateStr = new Date().toLocaleString("en-US", {timeZone: "America/Bogota"});
  const bogotaDate = new Date(dateStr);
  return new Date(bogotaDate.getFullYear(), bogotaDate.getMonth(), bogotaDate.getDate());
}

/**
 * Convierte un número serial de Excel a un objeto Date de JS normalizado a medianoche local.
 */
function getJsDateFromExcel(excelDate) {
  if (!excelDate) return null;
  
  // Si ya es un formato de fecha string (YYYY-MM-DD o DD/MM/YYYY)
  if (typeof excelDate === 'string') {
      if (excelDate.includes('-')) {
          const parsed = new Date(excelDate + 'T12:00:00');
          if (!isNaN(parsed.getTime())) {
              return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
          }
      } else if (excelDate.includes('/')) {
          const parts = excelDate.split('/');
          if (parts.length === 3) {
              // Asumimos DD/MM/YYYY
              return new Date(parseInt(parts[2]), parseInt(parts[1]) - 1, parseInt(parts[0]));
          }
      }
  }


  if (isNaN(parseFloat(excelDate))) return null;

  // Ajuste de offset de 25569 es el estándar para fechas de Excel en Unix epoch
  const jsDate = new Date((parseFloat(excelDate) - 25569) * 86400 * 1000);
  // Usamos componentes UTC para evitar desplazamientos por la zona horaria del servidor
  return new Date(jsDate.getUTCFullYear(), jsDate.getUTCMonth(), jsDate.getUTCDate());
}


const MS_TOKEN_PATH = path.join(__dirname, 'ms_graph_token.json');

let oneDriveHealthState = {
    status: 'ONLINE',
    lastSyncSuccess: new Date().toISOString(),
    lastError: null,
    lastAlertSent: 0
};

function recordOneDriveHealth(status, error = null) {
    oneDriveHealthState.status = status;
    if (status === 'ONLINE') {
        oneDriveHealthState.lastSyncSuccess = new Date().toISOString();
        oneDriveHealthState.lastError = null;
    } else {
        oneDriveHealthState.lastError = error ? (error.message || String(error)) : 'Error desconocido';
    }
}

function getOneDriveHealth() {
    return { ...oneDriveHealthState };
}

function notifyAdminOfOneDriveIssue(errorMessage) {
    const now = Date.now();
    // Throttle: enviar alerta máximo cada 4 horas para no saturar, pero alertar de inmediato al fallar
    if (now - oneDriveHealthState.lastAlertSent < 4 * 60 * 60 * 1000) {
        return;
    }
    oneDriveHealthState.lastAlertSent = now;

    const activeClient = (typeof global !== 'undefined' ? global.client : null);
    if (!activeClient) return;

    const alertMsg = `🚨 *ALERTA CRÍTICA: TOKEN DE ONEDRIVE DESCONECTADO* 🚨\n\n` +
        `⚠️ *Detalle:* La conexión de Microsoft Graph con "neflis_negro.xlsx" ha caducado o requiere re-autenticación.\n` +
        `📉 *Impacto:* El bot ha entrado en modo de contingencia (usando excel_cache.json local).\n` +
        `🛠️ *Error:* \`\`\`${String(errorMessage).slice(0, 180)}\`\`\`\n\n` +
        `👉 *Para renovar la sincronización en vivo inmediatamente:* Escribe en este grupo:\n` +
        `*@bot renovar-onedrive*`;

    const targetGroups = ['120363102144405222@g.us', '120363427163636523@g.us'];
    for (const gid of targetGroups) {
        activeClient.sendMessage(gid, alertMsg).catch(e => console.error(`[API Service] Error enviando alerta a ${gid}:`, e.message));
    }
}

function excelSerialToDateString(serial) {
    if (!serial || isNaN(serial)) return serial;
    let utc_days = Math.floor(serial - 25569);
    let utc_value = utc_days * 86400;
    let date_info = new Date(utc_value * 1000);
    let year = date_info.getUTCFullYear();
    let month = String(date_info.getUTCMonth() + 1).padStart(2, '0');
    let day = String(date_info.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

async function getGraphAccessToken() {
    if (!fs.existsSync(MS_TOKEN_PATH)) {
        recordOneDriveHealth('ERROR', 'Archivo ms_graph_token.json no encontrado');
        return null;
    }
    let tokenData;
    try {
        tokenData = JSON.parse(fs.readFileSync(MS_TOKEN_PATH, 'utf8'));
    } catch (e) {
        recordOneDriveHealth('ERROR', e.message);
        return null;
    }
    if (!tokenData || !tokenData.refresh_token) {
        recordOneDriveHealth('ERROR', 'No hay refresh_token en ms_graph_token.json');
        return null;
    }

    const tokenEndpoint = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
    const bodyParams = new URLSearchParams({
        client_id: tokenData.client_id || 'dd590625-bd57-487f-94c9-c8fb4c44ebfb',
        grant_type: 'refresh_token',
        refresh_token: tokenData.refresh_token,
        scope: 'Files.Read.All Files.ReadWrite.All offline_access'
    });

    const tokenRes = await fetch(tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: bodyParams
    });
    const tokenJson = await tokenRes.json();
    if (!tokenRes.ok) {
        const errDesc = tokenJson.error_description || tokenJson.error || JSON.stringify(tokenJson);
        console.warn('[MS Graph Direct] Error renovando access_token:', errDesc);
        recordOneDriveHealth('ERROR', errDesc);
        notifyAdminOfOneDriveIssue(errDesc);
        return null;
    }

    // Auto-guardado del rolling token de Microsoft para que NUNCA expire
    if (tokenJson.refresh_token && tokenJson.refresh_token !== tokenData.refresh_token) {
        tokenData.refresh_token = tokenJson.refresh_token;
        tokenData.updated_at = new Date().toISOString();
        try {
            fs.writeFileSync(MS_TOKEN_PATH, JSON.stringify(tokenData, null, 2), 'utf8');
            console.log('[MS Graph Direct] 🔄 Token rotativo actualizado y persistido.');
        } catch (e) {
            console.error('[MS Graph Direct] Error guardando token rotativo:', e.message);
        }
    }

    recordOneDriveHealth('ONLINE', null);
    return tokenJson.access_token;
}

async function fetchDirectFromGraph() {
    const accessToken = await getGraphAccessToken();
    if (!accessToken) return null;

    const graphEndpoint = "https://graph.microsoft.com/v1.0/me/drive/root:/Documentos/neflis_negro.xlsx:/workbook/worksheets('Hoja1')/usedRange(valuesOnly=true)";
    let graphRes = null;
    let graphJson = null;

    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            graphRes = await fetch(graphEndpoint, {
                headers: { Authorization: `Bearer ${accessToken}` },
                signal: AbortSignal.timeout(20000)
            });
            graphJson = await graphRes.json();
            if (graphRes.ok && graphJson.values) break;
            if ([401, 403, 500, 502, 503].includes(graphRes.status)) break;
        } catch (netErr) {
            console.warn(`[MS Graph Direct] Intento ${attempt} falló con error de red/timeout:`, netErr.message);
        }
        if (attempt < 2) await new Promise(r => setTimeout(r, 800));
    }

    if (!graphRes || !graphRes.ok || !graphJson || !graphJson.values) {
        const err = (graphJson && graphJson.error && graphJson.error.message) 
            ? graphJson.error.message 
            : `HTTP ${graphRes ? graphRes.status : 'Timeout/Network'}`;
        console.warn('[MS Graph Direct] Fallo temporal leyendo hoja de Excel en Graph:', err);
        recordOneDriveHealth('WARNING', err);

        // SOLO notificar alerta crítica si Microsoft explícitamente rechazó el token con 401 Unauthorized
        if (graphRes && graphRes.status === 401) {
            notifyAdminOfOneDriveIssue(`Token rechazado por Microsoft Graph (401 Unauthorized): ${err}`);
        }
        return null;
    }

    const rows = graphJson.values || [];
    if (rows.length === 0) return [];
    const headers = rows[0] || [];
    const dataRows = rows.slice(1);

    return dataRows.map((row, index) => {
        let obj = { rowNumber: index + 2 };
        headers.forEach((headerName, headerIndex) => {
            let finalHeader = headerName;
            if (headerName === 'Column1' || headerName === 'Numero' || headerName === 'numero') {
                finalHeader = 'numero';
            }
            let val = row[headerIndex];
            if (finalHeader === 'vencimiento' && typeof val === 'number') {
                val = excelSerialToDateString(val);
            }
            if (typeof finalHeader === 'string' && finalHeader.toLowerCase() === 'streaming' && typeof val === 'string') {
                val = val.trim().replace(/\s+/g, ' ').toUpperCase();
                val = val.replace(/\b(WONER|ONWER)\b/g, 'OWNER');
            }
            obj[finalHeader] = val;
        });
        return obj;
    });
}

function sanitizeCustomersList(list) {
    if (!Array.isArray(list)) return list;
    return list.map(item => {
        if (!item) return item;
        if (item.Streaming && typeof item.Streaming === 'string') {
            let s = item.Streaming.trim().replace(/\s+/g, ' ').toUpperCase();
            s = s.replace(/\b(WONER|ONWER)\b/g, 'OWNER');
            item.Streaming = s;
        }
        if (item.streaming && typeof item.streaming === 'string') {
            let s = item.streaming.trim().replace(/\s+/g, ' ').toUpperCase();
            s = s.replace(/\b(WONER|ONWER)\b/g, 'OWNER');
            item.streaming = s;
        }
        return item;
    });
}

async function writeRowToGraphDirect(rowNumber, updates) {
    const token = await getGraphAccessToken();
    if (!token) throw new Error("No hay access_token disponible para Graph Direct");

    const filePath = "Documentos/neflis_negro.xlsx";
    const worksheetName = "Hoja1";

    // 1. Obtener encabezados A1:Z1
    const headersUrl = `https://graph.microsoft.com/v1.0/me/drive/root:/${filePath}:/workbook/worksheets('${worksheetName}')/range(address='A1:Z1')`;
    const headersRes = await fetch(headersUrl, {
        headers: { Authorization: `Bearer ${token}` }
    });
    const headersJson = await headersRes.json();
    if (!headersRes.ok || !headersJson.values || !headersJson.values[0]) {
        throw new Error(`Error obteniendo encabezados Graph: ${headersJson.error ? headersJson.error.message : headersRes.statusText}`);
    }
    const headers = headersJson.values[0];

    // 2. Obtener fila actual A{rowNumber}:Z{rowNumber}
    const rowUrl = `https://graph.microsoft.com/v1.0/me/drive/root:/${filePath}:/workbook/worksheets('${worksheetName}')/range(address='A${rowNumber}:Z${rowNumber}')`;
    const rowRes = await fetch(rowUrl, {
        headers: { Authorization: `Bearer ${token}` }
    });
    const rowJson = await rowRes.json();
    if (!rowRes.ok || !rowJson.values || !rowJson.values[0]) {
        throw new Error(`Error obteniendo fila ${rowNumber} Graph: ${rowJson.error ? rowJson.error.message : rowRes.statusText}`);
    }
    let rowValues = [...rowJson.values[0]];

    // 2.5 BLINDAJE + SMART RESOLVE: verificar que la fila en OneDrive corresponda al mismo teléfono;
    // si las filas se corrieron, buscar la fila real por teléfono (+ plataforma) en vez de pisar a otro cliente.
    const normPhone10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
    const normPlat = (v) => String(v || '').trim().toUpperCase().replace(/\s+/g, ' ');
    const phoneColIdx = headers.findIndex(h => h && ['numero', 'column1'].includes(h.toLowerCase().trim()));
    const platColIdx = headers.findIndex(h => h && h.toLowerCase().trim() === 'streaming');
    let targetRowNumber = rowNumber;
    let targetRowUrl = rowUrl;

    if (!updates._skipIdentityGuard && phoneColIdx !== -1) {
        const expectedRaw = updates._expectedPhone || '';
        const expected10 = normPhone10(expectedRaw);
        const expectedPlat = normPlat(updates._expectedPlatform || updates.Streaming || '');
        const actual10 = normPhone10(rowValues[phoneColIdx]);

        if (expected10.length >= 7 && actual10.length >= 7 && expected10 !== actual10) {
            let resolvedRow = null;
            let resolvedValues = null;
            try {
                const usedUrl = `https://graph.microsoft.com/v1.0/me/drive/root:/${filePath}:/workbook/worksheets('${worksheetName}')/usedRange(valuesOnly=true)`;
                const usedRes = await fetch(usedUrl, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
                const usedJson = await usedRes.json();
                const allRows = (usedRes.ok && Array.isArray(usedJson.values)) ? usedJson.values : [];
                let phoneOnlyFallback = null;
                for (let i = 1; i < allRows.length; i++) {
                    const candidate = allRows[i] || [];
                    if (normPhone10(candidate[phoneColIdx]) !== expected10) continue;
                    const candPlat = platColIdx !== -1 ? normPlat(candidate[platColIdx]) : '';
                    if (expectedPlat && candPlat && candPlat === expectedPlat) {
                        resolvedRow = i + 1;
                        resolvedValues = [...candidate];
                        break;
                    }
                    if (!phoneOnlyFallback) {
                        phoneOnlyFallback = { row: i + 1, values: [...candidate] };
                    }
                }
                if (!resolvedRow && phoneOnlyFallback && !expectedPlat) {
                    resolvedRow = phoneOnlyFallback.row;
                    resolvedValues = phoneOnlyFallback.values;
                }
            } catch (resolveErr) {
                console.warn(`[MS Graph Smart Resolve] Falló búsqueda por teléfono (${expected10}):`, resolveErr.message);
            }

            if (resolvedRow && resolvedValues) {
                console.log(`[MS Graph Smart Resolve] 🔄 Fila ${rowNumber} → ${resolvedRow} resuelta por teléfono (${expected10}${expectedPlat ? ' / ' + expectedPlat : ''}).`);
                targetRowNumber = resolvedRow;
                targetRowUrl = `https://graph.microsoft.com/v1.0/me/drive/root:/${filePath}:/workbook/worksheets('${worksheetName}')/range(address='A${targetRowNumber}:Z${targetRowNumber}')`;
                // Asegurar longitud exacta de 26 columnas (A..Z) para el PATCH
                rowValues = Array.from({ length: headers.length }, (_, idx) => (resolvedValues[idx] !== undefined ? resolvedValues[idx] : ''));
            } else {
                const msg = `IDENTITY_MISMATCH fila ${rowNumber}: OneDrive tiene ${actual10} pero MariaDB esperaba ${expected10} y no se encontró coincidencia en Hoja1. Escritura BLOQUEADA.`;
                console.error(`[MS Graph Blindaje] 🛑 ${msg}`);
                const nowMs = Date.now();
                if (!global.__lastGraphMismatchAlertAt || (nowMs - global.__lastGraphMismatchAlertAt) > 30 * 60 * 1000) {
                    global.__lastGraphMismatchAlertAt = nowMs;
                    if (global.client && typeof global.client.sendMessage === 'function') {
                        global.client.sendMessage('120363427163636523@g.us', `🛑 *[BLINDAJE ONEDRIVE — ESCRITURA BLOQUEADA]*\n\n${msg}`, { sendSeen: false }).catch(() => {});
                    }
                }
                const err = new Error(msg);
                err.code = 'IDENTITY_MISMATCH';
                throw err;
            }
        }
    }

    // 3. Modificar columnas (ignorando flags internos con prefijo '_')
    for (const [key, value] of Object.entries(updates)) {
        if (key.startsWith('_')) continue;
        let colIndex = headers.findIndex(h => h && h.toLowerCase().trim() === key.toLowerCase().trim());
        if (colIndex === -1 && (key === "numero" || key === "Column1" || key === "Numero")) {
            const fallbacks = ["numero", "column1", "numero"];
            colIndex = headers.findIndex(h => h && fallbacks.includes(h.toLowerCase().trim()));
        }
        if (colIndex === -1 && (key === "deben" || key === "Columna4" || key === "column4")) {
            const fallbacks = ["deben", "columna4", "column4", "debe"];
            colIndex = headers.findIndex(h => h && fallbacks.includes(h.toLowerCase().trim()));
        }
        if (colIndex !== -1) {
            rowValues[colIndex] = value;
        } else {
            console.warn(`[MS Graph Direct Write] Columna '${key}' no encontrada en encabezados de Excel.`);
        }
    }

    // 4. Guardar fila actualizada vía PATCH
    const patchRes = await fetch(targetRowUrl, {
        method: 'PATCH',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ values: [rowValues] })
    });
    const patchJson = await patchRes.json();
    if (!patchRes.ok) {
        throw new Error(`Error guardando fila ${targetRowNumber} en Graph: ${patchJson.error ? patchJson.error.message : patchRes.statusText}`);
    }

    console.log(`[MS Graph Direct Write] ✅ Fila ${targetRowNumber} escrita exitosamente en Excel Online.`);
    return patchJson;
}

let rawDataCache = null;
let rawDataCacheTime = 0;
let historicoCache = null;
let historicoCacheTime = 0;
let excelOutageUntil = 0;
const CACHE_DURATION = 30000; // 30 segundos
const EXCEL_OUTAGE_COOLDOWN_MS = 2 * 60 * 1000; // 2 minutos de circuit breaker cuando Microsoft está caído

async function fetchRawData(retries = 3, delay = 2000, force = false) {
  if (typeof retries === 'boolean') {
    force = retries;
    retries = 3;
  }
  const now = Date.now();
  if (force) {
    rawDataCache = null;
    rawDataCacheTime = 0;
    excelOutageUntil = 0;
  }
  if (!force && rawDataCache && (now - rawDataCacheTime < CACHE_DURATION)) {
    return rawDataCache;
  }

  const localCachePath = path.join(__dirname, 'excel_cache.json');

  const readLocalCacheFallback = async () => {
    if (!fs.existsSync(localCachePath)) return null;
    try {
      const cachedData = await fs.promises.readFile(localCachePath, 'utf8');
      const parsed = JSON.parse(cachedData);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const data = sanitizeCustomersList(parsed);
        rawDataCache = data;
        rawDataCacheTime = Date.now();
        return data;
      }
    } catch (cacheError) {
      console.error('[API Service] Error cargando excel_cache.json:', cacheError.message);
    }
    return null;
  };

  // Circuit breaker: si Microsoft Graph y Azure acaban de fallar, servir excel_cache.json al instante (<5ms)
  if (!force && now < excelOutageUntil) {
    const cached = await readLocalCacheFallback();
    if (cached) return cached;
  }
  
  if (global.activeRawDataPromise) {
    return global.activeRawDataPromise;
  }
  
  global.activeRawDataPromise = (async () => {
    // 0. Fuente principal: MariaDB (inventory_slots) con timeout estricto de 3.5s
    if (USE_MARIADB_INVENTORY) {
      let dbTimer;
      try {
        let dbRows = await Promise.race([
          getAllInventorySlots(),
          new Promise((_, reject) => {
            dbTimer = setTimeout(() => reject(new Error('Timeout consultando MariaDB inventory_slots (3500ms)')), 3500);
          })
        ]);
        clearTimeout(dbTimer);
        if (Array.isArray(dbRows) && dbRows.length > 0) {
          dbRows = sanitizeCustomersList(dbRows);
          rawDataCache = dbRows;
          rawDataCacheTime = Date.now();
          recordOneDriveHealth('ONLINE');
          return dbRows;
        }
      } catch (dbErr) {
        clearTimeout(dbTimer);
        console.warn('[API Service] Fallback rápido desde MariaDB inventory_slots:', dbErr.message);
        if (!force) {
          const fastFallback = await readLocalCacheFallback();
          if (fastFallback) {
            excelOutageUntil = Date.now() + 30000;
            return fastFallback;
          }
        }
      }
    }

    // 1. Intentar conexión DIRECTA a Microsoft Graph (tiempo real sin depender de Azure)
    try {
      let directData = await fetchDirectFromGraph();
      if (Array.isArray(directData) && directData.length > 0) {
        excelOutageUntil = 0;
        directData = sanitizeCustomersList(directData);
        fs.promises.writeFile(localCachePath, JSON.stringify(directData, null, 2), 'utf8').catch((err) => {
          console.error('[API Service] Error guardando cache de excel:', err.message);
        });
        rawDataCache = directData;
        rawDataCacheTime = Date.now();
        syncPendingExcelUpdates().catch(() => {});
        return directData;
      }
    } catch (graphErr) {
      console.warn('[API Service] Fallo lectura directa MS Graph:', graphErr.message);
    }

    // Si Graph falló y tenemos caché local, servir de inmediato sin encadenar reintentos lentos
    const immediateCache = await readLocalCacheFallback();
    if (immediateCache && !force) {
      excelOutageUntil = Date.now() + EXCEL_OUTAGE_COOLDOWN_MS;
      return immediateCache;
    }

    // 2. Fallback único a Azure API (sin reintentos encadenados para no colgar peticiones)
    try {
      const response = await fetch(AZURE_API_URL, { signal: AbortSignal.timeout(4000) });
      if (!response.ok) throw new Error(`HTTP Error! Status: ${response.status}`);

      const json = await response.json();
      const data = sanitizeCustomersList(json.data || []);
      excelOutageUntil = 0;

      fs.promises.writeFile(localCachePath, JSON.stringify(data, null, 2), 'utf8').catch((err) => {
        console.error('[API Service] Error guardando cache de excel:', err.message);
      });

      rawDataCache = data;
      rawDataCacheTime = Date.now();
      syncPendingExcelUpdates().catch(() => {});
      return data;
    } catch (error) {
      console.error('[API Service] Error al obtener datos desde Azure API:', error.message);
      excelOutageUntil = Date.now() + EXCEL_OUTAGE_COOLDOWN_MS;
      const fallbackData = immediateCache || await readLocalCacheFallback();
      if (fallbackData) return fallbackData;
      throw error;
    }
  })();

  try {
    const data = await global.activeRawDataPromise;
    return data;
  } finally {
    global.activeRawDataPromise = null;
  }
}

async function fetchCustomersData(retries = 3, delay = 2000, force = false) {
  if (typeof retries === 'boolean') {
    force = retries;
    retries = 3;
  }
  try {
    const data = await fetchRawData(retries, delay, force);
    if (!Array.isArray(data)) return [];
    return data.map((cliente, index) => {
        if (cliente) {
            cliente._rowNumber = cliente.rowNumber || (index + 2);
            // 'deben' es la fecha en que vence la suscripción del CLIENTE (antes Columna4, ahora 'deben' en Excel)
            const clientDue = cliente.deben || cliente.Deben || cliente.Columna4;
            if (clientDue !== undefined && clientDue !== null) {
              cliente.deben = clientDue;
              cliente.Columna4 = clientDue;
            }
            // 'vencimiento' es la fecha interna de Sheerit / cuenta maestra del proveedor (se mantiene intacta)
        }
        return cliente;
    }).filter(cliente => cliente !== null && cliente !== undefined);
  } catch (err) {
    throw err;
  }
}

async function getAccountsByPhone(phoneNumber, contactName = null, force = false) {
  try {
    if (!phoneNumber) return [];
    const cleanInputPhone = phoneNumber.toString().replace(/\D/g, '');
    const clientes = await fetchCustomersData(3, 2000, force);
    let userAccounts = clientes.filter(c => {
      const rowNumber = c.numero || c.Numero || c.whatsapp || c.WhatsApp || c.celular || c.Celular;
      if (!rowNumber) return false;
      const normalizedJsonNumber = rowNumber.toString().replace(/\D/g, '');
      const last10Json = normalizedJsonNumber.slice(-10);
      const last10Input = cleanInputPhone.slice(-10);
      const isMatch = normalizedJsonNumber === cleanInputPhone ||
                      (last10Json.length === 10 && last10Input.length === 10 && last10Json === last10Input) ||
                      (normalizedJsonNumber.length >= 10 && cleanInputPhone.endsWith(last10Json)) ||
                      (cleanInputPhone.length >= 10 && normalizedJsonNumber.endsWith(last10Input));
      return isMatch;
    });

    const isLid = phoneNumber.toString().includes('@lid') || cleanInputPhone.length > 12 || (!cleanInputPhone.startsWith('57') && !cleanInputPhone.startsWith('52') && cleanInputPhone.length > 10);
    const isRealPhone = !isLid && (cleanInputPhone.length >= 10 && cleanInputPhone.length <= 12);

    // FALLBACK: Si no hay cuentas asociadas al número y tenemos el nombre de contacto.
    // Permitimos fallback si:
    // 1) El ID era un LID no resuelto o identificador web (no un celular estándar).
    // 2) O si el número en Excel está dañado/vacío (ej. celda con #NAME? o sin teléfono) y el nombre completo coincide exactamente.
    if (userAccounts.length === 0 && contactName) {
      const getLevenshteinDistance = (a, b) => {
        if (a.length === 0) return b.length;
        if (b.length === 0) return a.length;
        const matrix = [];
        for (let i = 0; i <= b.length; i++) matrix[i] = [i];
        for (let j = 0; j <= a.length; j++) matrix[0][j] = j;
        for (let i = 1; i <= b.length; i++) {
          for (let j = 1; j <= a.length; j++) {
            if (b.charAt(i - 1) === a.charAt(j - 1)) matrix[i][j] = matrix[i - 1][j - 1];
            else matrix[i][j] = Math.min(matrix[i - 1][j - 1] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j] + 1);
          }
        }
        return matrix[b.length][a.length];
      };

      const normalizeStr = (s) => (s || "").toString().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, ' ').trim();
      const cleanContactNorm = normalizeStr(contactName);
      const contactTokens = cleanContactNorm.split(/\s+/).filter(t => t.length >= 3);

      if (contactTokens.length > 0) {
        userAccounts = clientes.filter(c => {
          const whatsappVal = (c.whatsapp || "").toString().trim();
          const whatsappDigits = whatsappVal.replace(/\D/g, '');
          const cleanWhatsappNorm = normalizeStr(whatsappVal);

          const nameVal = (c.Nombre || c.nombre || "").toString().trim();
          const lastNameVal = (c.Apellido || c.apellido || "").toString().trim();
          const fullClientName = normalizeStr(`${nameVal} ${lastNameVal}`);

          if (!fullClientName || fullClientName.length < 3) return false;
          if (fullClientName.includes('libre') || fullClientName.includes('vacio') || fullClientName.includes('disponible') || fullClientName.includes('reservado')) {
            return false;
          }

          // Si el input era un teléfono real (10-12 dígitos) y no un LID, solo permitimos match si la fila en Excel NO tiene un teléfono válido registrado (ej. celda con #NAME?, vacía o rota) para rescatar clientes cuyo número no se digitó bien.
          const rowDigits = (c.numero || c.Numero || c.celular || c.Celular || "").toString().replace(/\D/g, '');
          const rowHasRealPhone = (whatsappDigits.length >= 10 && whatsappDigits.length <= 15) || (rowDigits.length >= 10 && rowDigits.length <= 15);
          if (isRealPhone && rowHasRealPhone) {
            return false;
          }

          // A. Si el contacto de WhatsApp tiene solo 1 palabra/apellido (ej. "López", "Daniel"):
          // EXIGIMOS coincidencia exacta en el campo whatsapp o nombre del cliente. NUNCA subcadena genérica de apellido.
          if (contactTokens.length === 1) {
            const singleToken = contactTokens[0];
            if (cleanWhatsappNorm === singleToken) return true;
            if (fullClientName === singleToken) return true;
            if (normalizeStr(nameVal) === singleToken && !lastNameVal) return true;
            return false;
          }

          // Coincidencia estricta en campo WhatsApp (nombre completo en celda D)
          if (cleanWhatsappNorm && (cleanWhatsappNorm === cleanContactNorm || getLevenshteinDistance(cleanWhatsappNorm, cleanContactNorm) <= 1)) {
            return true;
          }

          // B. Si el contacto tiene 2 o más palabras (ej. "Hugo Avila", "Santiago Duque Mora", "Daniel López", "Michael Garzon"):
          // Debe coincidir el primer nombre (contactTokens[0] vs clientTokens[0]) Y al menos un apellido
          const clientTokens = fullClientName.split(/\s+/).filter(t => t.length >= 3);
          if (clientTokens.length >= 2) {
            const firstNameMatch = (contactTokens[0] === clientTokens[0] || getLevenshteinDistance(contactTokens[0], clientTokens[0]) <= 1);
            const lastNameMatch = contactTokens.slice(1).some(ct => clientTokens.slice(1).some(clt => clt === ct || getLevenshteinDistance(clt, ct) <= 1));
            if (firstNameMatch && lastNameMatch) {
              return true;
            }
          }

          return false;
        });

        // FILTRO DE SEGURIDAD ADICIONAL: Si las cuentas encontradas pertenecen a diferentes números de teléfono en el Excel,
        // no mezclarlas (y si el contacto es de una sola palabra genérica, descartar para evitar homónimos).
        if (userAccounts.length > 1) {
          const phonesMap = new Map();
          userAccounts.forEach(acc => {
            const rawP = (acc.numero || acc.Numero || acc.whatsapp || acc.WhatsApp || acc.celular || acc.Celular || '').toString().replace(/\D/g, '');
            const pKey = rawP.length >= 10 ? rawP.slice(-10) : 'no_phone';
            phonesMap.set(pKey, (phonesMap.get(pKey) || []).concat(acc));
          });

          const realPhoneKeys = Array.from(phonesMap.keys()).filter(k => k !== 'no_phone');

          if (contactTokens.length === 1 && realPhoneKeys.length > 1) {
            console.warn(`[getAccountsByPhone] ⚠️ Fallback por nombre único "${contactName}" ambiguo (${realPhoneKeys.length} teléfonos distintos en Excel). Se omite para evitar homonimia.`);
            userAccounts = [];
          } else if (phonesMap.size > 1 && !phonesMap.has('no_phone')) {
            // Quedarse con el teléfono con más cuentas asociadas
            let bestPhone = null;
            let maxCount = 0;
            for (const [pKey, accs] of phonesMap.entries()) {
              if (accs.length > maxCount) {
                maxCount = accs.length;
                bestPhone = pKey;
              }
            }
            if (bestPhone) {
              userAccounts = phonesMap.get(bestPhone) || [];
            }
          }
        }

        if (userAccounts.length > 0) {
          console.log(`[getAccountsByPhone] Fallback por nombre exitoso: "${contactName}" asoció ${userAccounts.length} cuentas.`);
        }
      }
    }

    // COMPLEMENTO INTELIGENTE: Si ya encontramos cuentas por teléfono, verificar si existen otras filas
    // del mismo cliente cuyo teléfono en Excel esté incompleto (ej. 11 dígitos en vez de 12 como '57 316 272751')
    // o con el mismo nombre y apellido exactos (como Paramount para Carlos Libreros).
    if (userAccounts.length > 0 && clientes && clientes.length > 0) {
      const firstAcc = userAccounts[0];
      const normalizeStr = (s) => (s || "").toString().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, ' ').trim();
      const clientName = normalizeStr(`${firstAcc.Nombre || firstAcc.nombre || ''} ${firstAcc.Apellido || firstAcc.apellido || ''}`);
      const clientTokens = clientName.split(/\s+/).filter(t => t.length >= 3);

      if (clientTokens.length >= 2) {
        const existingRowNums = new Set(userAccounts.map(a => a.rowNumber || a._rowNumber));
        clientes.forEach(c => {
          const rNum = c.rowNumber || c._rowNumber;
          if (rNum && existingRowNums.has(rNum)) return;
          const cName = normalizeStr(`${c.Nombre || c.nombre || ''} ${c.Apellido || c.apellido || ''}`);
          const cTokens = cName.split(/\s+/).filter(t => t.length >= 3);
          if (cTokens.length >= 2 && cTokens[0] === clientTokens[0] && cTokens[1] === clientTokens[1]) {
            const rawPhone = (c.numero || c.Numero || c.celular || c.Celular || "").toString().replace(/\D/g, '');
            const isPartialPhone = !rawPhone || (cleanInputPhone.startsWith(rawPhone) && rawPhone.length >= 8) || (rawPhone.startsWith(cleanInputPhone.slice(0, 10)));
            if (isPartialPhone) {
              console.log(`[getAccountsByPhone] 🎯 Cuenta complementaria recuperada por nombre exacto "${cName}" en fila ${rNum} (${c.Streaming})`);
              userAccounts.push(c);
              existingRowNums.add(rNum);
            }
          }
        });
      }
    }

    // Filtrar filas huérfanas o vacías sin plataforma asignada (ej. fila con nombre/teléfono pero Streaming vacío)
    userAccounts = userAccounts.filter(acc => String(acc.Streaming || '').trim().length > 0);

    // INVITADOS (Cuentas compartidas): Incluir cuentas donde este número esté registrado como invitado
    if (isRealPhone && clientes && clientes.length > 0) {
      try {
        const { getGuestLinksByGuestPhone, matchesAccountRow } = require('./guestPhoneService');
        const guestLinks = await getGuestLinksByGuestPhone(cleanInputPhone);
        if (guestLinks && guestLinks.length > 0) {
          const existingRowNums = new Set(userAccounts.map(a => a.rowNumber || a._rowNumber).filter(Boolean));
          for (const link of guestLinks) {
            const matchedRows = clientes.filter(c => String(c.Streaming || '').trim().length > 0 && matchesAccountRow(c, link));
            for (const row of matchedRows) {
              const rNum = row.rowNumber || row._rowNumber;
              if (rNum && existingRowNums.has(rNum)) continue;
              userAccounts.push({
                ...row,
                _isGuestAccess: true,
                _guestOwnerPhone: link.owner_phone,
                _guestLinkId: link.id
              });
              if (rNum) existingRowNums.add(rNum);
            }
          }
        }
      } catch (guestErr) {
        console.warn('[getAccountsByPhone] Error consultando números invitados:', guestErr.message);
      }
    }

    // PRODUCTOS BOT SAAS (/mi-bot): Incluir suscripción activa de saas_bot_tenants como un producto más de Sheerit
    try {
      const { pool } = require('./database');
      const normalizeName = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
      const last10 = cleanInputPhone.length >= 10 ? cleanInputPhone.slice(-10) : '';
      const [saasTenants] = await pool.query(
        `SELECT id, business_name, owner_name, email, plan_name, wa_phone, wa_status,
                messages_used_month, monthly_message_limit, expires_at, status, is_bot_active
         FROM saas_bot_tenants
         WHERE status != 'deleted'
         LIMIT 100`
      );
      if (saasTenants && saasTenants.length > 0) {
        const candidateNames = new Set();
        if (contactName) candidateNames.add(normalizeName(contactName));
        if (userAccounts.length > 0) {
          const n = normalizeName(`${userAccounts[0].Nombre || userAccounts[0].nombre || ''} ${userAccounts[0].Apellido || userAccounts[0].apellido || ''}`);
          if (n) candidateNames.add(n);
        }
        for (const t of saasTenants) {
          const tPhone = String(t.wa_phone || '').replace(/\D/g, '');
          const phoneMatch = Boolean(last10 && tPhone.length >= 10 && tPhone.slice(-10) === last10);
          const tOwnerNorm = normalizeName(t.owner_name);
          const tOwnerTokens = tOwnerNorm.split(' ').filter(w => w.length >= 3);
          let nameMatch = false;
          if (!phoneMatch && tOwnerTokens.length >= 2) {
            for (const cand of candidateNames) {
              const candTokens = cand.split(' ').filter(w => w.length >= 3);
              if (candTokens.length >= 2 && candTokens[0] === tOwnerTokens[0] && candTokens[1] === tOwnerTokens[1]) {
                nameMatch = true;
                break;
              }
            }
          }
          if (phoneMatch || nameMatch) {
            const expIso = t.expires_at ? new Date(t.expires_at).toISOString().slice(0, 10) : '';
            const liveWa = t.wa_status || 'DISCONNECTED';
            userAccounts.push({
              Streaming: `BOT SAAS /mi-bot (${t.business_name})`,
              Nombre: t.owner_name || t.business_name,
              Apellido: '',
              correo: t.email || '',
              contraseña: 'Acceso en https://sheerit.co/mi-bot',
              numero: t.wa_phone || cleanInputPhone,
              deben: expIso,
              vencimiento: expIso,
              observaciones: `Plan: ${t.plan_name || 'Bot SaaS'} | Estado WhatsApp Bot: ${liveWa} | Mensajes ciclo: ${t.messages_used_month || 0}/${t.monthly_message_limit || 500} | Panel: https://sheerit.co/mi-bot (botón "Reportar problema" para soporte técnico del bot)`,
              _isSaasBotProduct: true,
              _saasTenantId: t.id,
              _saasWaStatus: liveWa
            });
          }
        }
      }
    } catch (saasErr) {
      console.warn('[getAccountsByPhone] Error consultando saas_bot_tenants:', saasErr.message);
    }

    return userAccounts;
  } catch (error) {
    console.error("[API Service] Error buscando cuentas por número:", error);
    throw error;
  }
}

function colNumberToExcelLetter(colNum) {
  let letter = '';
  let n = colNum;
  while (n > 0) {
    const rem = (n - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    n = Math.floor((n - 1) / 26);
  }
  return letter;
}

async function fetchHistoricoFromGraph() {
  const accessToken = await getGraphAccessToken();
  if (!accessToken) return null;

  const baseUrl = "https://graph.microsoft.com/v1.0/me/drive/root:/Documentos/neflis_negro.xlsx:/workbook/worksheets('historico')";
  const metaRes = await fetch(`${baseUrl}/usedRange(valuesOnly=true)?$select=rowCount,columnCount,address`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15000)
  });
  const metaJson = await metaRes.json();
  if (!metaRes.ok || !metaJson.rowCount || !metaJson.columnCount) {
    const err = metaJson?.error?.message || `HTTP ${metaRes.status}`;
    console.warn('[MS Graph Historico] Error consultando dimensiones:', err);
    return null;
  }

  const rowCount = metaJson.rowCount;
  const colCount = metaJson.columnCount;
  const CHUNK_COLS = 150;
  const matriz2D = Array.from({ length: rowCount }, () => []);

  for (let startCol = 1; startCol <= colCount; startCol += CHUNK_COLS) {
    const endCol = Math.min(colCount, startCol + CHUNK_COLS - 1);
    const startLetter = colNumberToExcelLetter(startCol);
    const endLetter = colNumberToExcelLetter(endCol);
    const rangeUrl = `${baseUrl}/range(address='${startLetter}1:${endLetter}${rowCount}')?$select=values`;

    const chunkRes = await fetch(rangeUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(20000)
    });
    const chunkJson = await chunkRes.json();
    if (!chunkRes.ok || !Array.isArray(chunkJson.values)) {
      const err = chunkJson?.error?.message || `HTTP ${chunkRes.status}`;
      console.warn(`[MS Graph Historico] Error leyendo chunk ${startLetter}1:${endLetter}${rowCount}:`, err);
      return null;
    }

    for (let r = 0; r < rowCount; r++) {
      const chunkRow = chunkJson.values[r] || [];
      matriz2D[r].push(...chunkRow);
    }
  }

  console.log(`[MS Graph Historico] ✅ Hoja 'historico' descargada en vivo (${rowCount} filas x ${colCount} cols).`);
  return matriz2D;
}

async function fetchHistoricoData(retries = 2, delay = 1500, force = false) {
  if (typeof retries === 'boolean') {
    force = retries;
    retries = 2;
  }
  const now = Date.now();
  if (!force && historicoCache && (now - historicoCacheTime < CACHE_DURATION)) {
    return procesarHistoricoArray(historicoCache);
  }
  
  if (!force && global.activeHistoricoPromise) {
    const raw = await global.activeHistoricoPromise;
    return procesarHistoricoArray(raw);
  }

  const localCachePath = path.join(__dirname, 'historico_cache.json');
  
  global.activeHistoricoPromise = (async () => {
    for (let i = 0; i < retries; i++) {
      try {
        let matriz2D = await fetchHistoricoFromGraph();

        if (!matriz2D && typeof AZURE_HISTORICO_API_URL !== 'undefined' && AZURE_HISTORICO_API_URL) {
          const response = await fetch(AZURE_HISTORICO_API_URL, { signal: AbortSignal.timeout(6500) });
          if (response.ok) {
            const json = await response.json();
            if (json && Array.isArray(json.data)) matriz2D = json.data;
          }
        }

        if (!matriz2D || !Array.isArray(matriz2D)) {
          throw new Error("No se pudo obtener la matriz de Histórico desde Microsoft Graph");
        }

        try {
          fs.writeFileSync(localCachePath, JSON.stringify(matriz2D, null, 2), 'utf8');
        } catch (err) {
          console.error('[API Service] Error guardando cache de histórico:', err.message);
        }

        historicoCache = matriz2D;
        historicoCacheTime = Date.now();
        return matriz2D;

      } catch (error) {
        if (i === retries - 1) {
          console.warn('[API Service] Microsoft Graph Histórico no respondió. Intentando fallback a historico_cache.json...', error.message);
          try {
            if (fs.existsSync(localCachePath)) {
              const cachedData = fs.readFileSync(localCachePath, 'utf8');
              const matriz2D = JSON.parse(cachedData);
              historicoCache = matriz2D;
              historicoCacheTime = Date.now();
              return matriz2D;
            }
          } catch (cacheError) {
            console.error('[API Service] Error crítico cargando historico_cache.json:', cacheError.message);
          }
          throw new Error("Fallaron todos los intentos de conexión al Histórico (Graph y caché).");
        }
        await new Promise(res => setTimeout(res, delay));
      }
    }
  })();

  try {
    const raw = await global.activeHistoricoPromise;
    return procesarHistoricoArray(raw);
  } finally {
    global.activeHistoricoPromise = null;
  }
}


function detectBlockMonth(matriz2D, startCol, endCol) {
    const filaTitulos = matriz2D[0];
    for (let c = startCol; c <= endCol; c++) {
        const header = (filaTitulos[c] || "").toString().trim();
        if (/^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}$/.test(header)) {
            return header;
        }
    }

    const headers = filaTitulos.slice(startCol, endCol + 1).map(h => (h || "").toString().trim().toLowerCase());
    const hoyIndex = headers.indexOf("hoy");
    const debenIndex = headers.indexOf("deben");
    const vencIndex = headers.indexOf("vencimiento");

    const searchIndices = [hoyIndex, debenIndex, vencIndex].filter(idx => idx !== -1).map(idx => startCol + idx);

    for (let r = 1; r < Math.min(matriz2D.length, 50); r++) {
        const row = matriz2D[r];
        if (!row) continue;
        for (const colIdx of searchIndices) {
            const val = (row[colIdx] || "").toString().trim();
            if (/^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}$/.test(val)) {
                return val;
            }
        }
    }
    return null;
}

function formatToMonthYear(dateStr) {
    if (!dateStr) return "";
    const parts = dateStr.split(/[\/\-]/);
    if (parts.length < 3) return dateStr;
    
    let day = parseInt(parts[0]);
    let month = parseInt(parts[1]);
    let year = parseInt(parts[2]);
    
    if (year < 100) year += 2000;
    
    if (month > 12) {
        const temp = month;
        month = day;
        day = temp;
    }
    
    const months = [
        "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
        "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"
    ];
    
    if (month >= 1 && month <= 12) {
        return `${months[month - 1]} de ${year}`;
    }
    return dateStr;
}

/**
 * Procesa la matriz 2D del histórico agrupándola por número de WhatsApp.
 * @param {Array<Array>} matriz2D 
 * @returns {Object} JSON estructurado por número
 */
function procesarHistoricoArray(matriz2D) {
    if (!matriz2D || matriz2D.length === 0) return {};

    const filaTitulos = matriz2D[0];
    const bloques = [];
    let startIndex = 0;
    
    for (let i = 0; i < filaTitulos.length; i++) {
        const valor = filaTitulos[i] ? filaTitulos[i].toString().trim().toLowerCase() : "";
        if (valor === "streaming" && i !== 0) {
            bloques.push({ start: startIndex, end: i - 1 });
            startIndex = i;
        }
    }
    bloques.push({ start: startIndex, end: filaTitulos.length - 1 });
    
    // Calcular de forma preestablecida el nombre/fecha del corte para cada bloque
    const blockDates = bloques.map((bloque, idx) => {
        let detected = detectBlockMonth(matriz2D, bloque.start, bloque.end);
        if (detected) {
            return formatToMonthYear(detected);
        }
        const bogotaStr = new Date().toLocaleString("en-US", {timeZone: "America/Bogota"});
        const bog = new Date(bogotaStr);
        bog.setMonth(bog.getMonth() - idx);
        const months = [
            "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
            "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"
        ];
        return `${months[bog.getMonth()]} de ${bog.getFullYear()}`;
    });

    const datosGenerales = {};

    for (let rowIndex = 1; rowIndex < matriz2D.length; rowIndex++) {
        const fila = matriz2D[rowIndex];
        if (!fila || fila.length === 0) continue;

        for (let bIdx = 0; bIdx < bloques.length; bIdx++) {
            const bloque = bloques[bIdx];
            const itemFechaCorte = blockDates[bIdx];

            let itemStreaming = "";
            let itemNumero = "";
            let itemNombre = "";
            let itemApellido = "";
            let itemCorreo = "";
            let itemVencimiento = "";
            let itemMetodoPago = "";
            let itemDeben = "";
            let itemPinPerfil = "";

            for (let i = bloque.start; i <= bloque.end; i++) {
                let rawTitulo = filaTitulos[i] ? filaTitulos[i].toString().trim() : "";
                let titulo = rawTitulo.toLowerCase();
                const valor = fila[i] !== undefined && fila[i] !== null ? fila[i] : "";
                
                if (titulo === "streaming") itemStreaming = valor;
                else if (titulo.includes("numero") || titulo.includes("tel") || titulo === "número" || titulo.includes("whatsapp")) itemNumero = valor;
                else if (titulo.includes("nombbre") || titulo === "nombre") itemNombre = valor;
                else if (titulo === "apellido") itemApellido = valor;
                else if (titulo.includes("correo")) itemCorreo = valor;
                else if (titulo.includes("vencimiento")) itemVencimiento = valor;
                else if (titulo.includes("metodo") || titulo.includes("medio") || titulo.includes("pago")) itemMetodoPago = valor;
                else if (titulo.includes("deben")) itemDeben = valor;
                else if (titulo.includes("pin") || titulo.includes("perfil")) itemPinPerfil = valor;
            }
            
            if (itemNumero && itemStreaming) {
                itemNumero = itemNumero.toString().replace(/\D/g, '');
                if (!itemNumero.startsWith("57") && itemNumero.length === 10) {
                    itemNumero = "57" + itemNumero;
                }

                if (!datosGenerales[itemNumero]) {
                    datosGenerales[itemNumero] = {
                        nombre: itemNombre,
                        apellido: itemApellido,
                        historial: []
                    };
                }

                datosGenerales[itemNumero].historial.push({
                    fecha_corte: itemFechaCorte,
                    streaming: itemStreaming,
                    correo: itemCorreo,
                    vencimiento: itemVencimiento,
                    metodo_pago: itemMetodoPago,
                    deben: itemDeben,
                    pin_perfil: itemPinPerfil
                });
            }
        }
    }
    
    return datosGenerales;
}

/**
 * Extrae filas planas normalizadas con banderas de calidad desde matriz2D de la hoja 'historico' para procesos ETL.
 */
function extractHistoricoFlatRows(matriz2D) {
    if (!matriz2D || matriz2D.length === 0) {
        return { rows: [], blocksSummary: [] };
    }

    const filaTitulos = matriz2D[0];
    const bloques = [];
    let startIndex = 0;

    for (let i = 0; i < filaTitulos.length; i++) {
        const valor = filaTitulos[i] ? filaTitulos[i].toString().trim().toLowerCase() : "";
        if (valor === "streaming" && i !== 0) {
            bloques.push({ start: startIndex, end: i - 1 });
            startIndex = i;
        }
    }
    bloques.push({ start: startIndex, end: filaTitulos.length - 1 });

    const monthsList = [
        "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
        "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"
    ];

    const blockDates = bloques.map((bloque, idx) => {
        const detected = detectBlockMonth(matriz2D, bloque.start, bloque.end);
        if (detected) return formatToMonthYear(detected);
        const bogotaStr = new Date().toLocaleString("en-US", { timeZone: "America/Bogota" });
        const bog = new Date(bogotaStr);
        bog.setMonth(bog.getMonth() - idx);
        return `${monthsList[bog.getMonth()]} de ${bog.getFullYear()}`;
    });

    const rows = [];
    const blocksSummary = bloques.map((b, idx) => ({
        blockIndex: idx,
        blockMonth: blockDates[idx],
        startCol: colNumberToExcelLetter(b.start + 1),
        endCol: colNumberToExcelLetter(b.end + 1),
        rowCount: 0
    }));

    for (let rowIndex = 1; rowIndex < matriz2D.length; rowIndex++) {
        const fila = matriz2D[rowIndex];
        if (!fila || fila.length === 0) continue;

        for (let bIdx = 0; bIdx < bloques.length; bIdx++) {
            const bloque = bloques[bIdx];
            const blockMonth = blockDates[bIdx];

            let itemStreaming = "";
            let itemNumero = "";
            let itemNombre = "";
            let itemApellido = "";
            let itemCorreo = "";
            let itemVencimiento = "";
            let itemMetodoPago = "";
            let itemDeben = "";
            let itemPinPerfil = "";

            for (let i = bloque.start; i <= bloque.end; i++) {
                const rawTitulo = filaTitulos[i] ? filaTitulos[i].toString().trim() : "";
                const titulo = rawTitulo.toLowerCase();
                const valor = fila[i] !== undefined && fila[i] !== null ? fila[i] : "";

                if (titulo === "streaming") itemStreaming = valor;
                else if (titulo.includes("numero") || titulo.includes("tel") || titulo === "número" || titulo.includes("whatsapp")) itemNumero = valor;
                else if (titulo.includes("nombbre") || titulo === "nombre") itemNombre = valor;
                else if (titulo === "apellido") itemApellido = valor;
                else if (titulo.includes("correo")) itemCorreo = valor;
                else if (titulo.includes("vencimiento")) itemVencimiento = valor;
                else if (titulo.includes("metodo") || titulo.includes("medio") || titulo.includes("pago")) itemMetodoPago = valor;
                else if (titulo.includes("deben")) itemDeben = valor;
                else if (titulo.includes("pin") || titulo.includes("perfil")) itemPinPerfil = valor;
            }

            const streamingRaw = String(itemStreaming || '').trim();
            const rawPhoneStr = String(itemNumero || '').trim();
            if (!streamingRaw && !rawPhoneStr) continue;

            let cleanPhone = rawPhoneStr.replace(/\D/g, '');
            if (cleanPhone.length === 10 && cleanPhone.startsWith('3')) {
                cleanPhone = '57' + cleanPhone;
            }
            const phoneIssue = (!cleanPhone || cleanPhone.length < 10 || cleanPhone.length > 13) ? 1 : 0;

            let vencSql = null;
            let dateIssue = 0;
            const vencRawStr = itemVencimiento !== undefined && itemVencimiento !== null ? String(itemVencimiento).trim() : '';
            if (vencRawStr) {
                const parsed = getJsDateFromExcel(itemVencimiento);
                if (parsed && !isNaN(parsed.getTime()) && parsed.getFullYear() >= 2020 && parsed.getFullYear() <= 2035) {
                    vencSql = parsed.toISOString().split('T')[0];
                } else {
                    dateIssue = 1;
                }
            }

            const platNorm = streamingRaw.replace(/\s+/g, ' ').replace(/\b(WONER|ONWER)\b/gi, 'OWNER').toUpperCase();
            const fullName = `${String(itemNombre || '').trim()} ${String(itemApellido || '').trim()}`.trim();
            const amountNum = parseInt(String(itemDeben || '').replace(/[^\d]/g, ''), 10) || 0;

            blocksSummary[bIdx].rowCount++;
            rows.push({
                block_index: bIdx,
                block_month: blockMonth,
                excel_row: rowIndex + 1,
                customer_phone_raw: rawPhoneStr.slice(0, 80),
                customer_phone: cleanPhone.slice(0, 50),
                streaming_raw: streamingRaw.slice(0, 100),
                streaming_platform: platNorm.slice(0, 100),
                account_email: String(itemCorreo || '').trim().slice(0, 255),
                profile_name: fullName.slice(0, 255),
                profile_pin: String(itemPinPerfil || '').trim().slice(0, 255),
                vencimiento_raw: vencRawStr.slice(0, 80),
                vencimiento: vencSql,
                payment_method: String(itemMetodoPago || '').trim().slice(0, 255),
                amount_paid: amountNum,
                phone_issue: phoneIssue,
                date_issue: dateIssue
            });
        }
    }

    return { rows, blocksSummary };
}

/**
 * Actualiza los datos de una fila en el Excel a través de la API de Azure.
 * @param {number} rowNumber - El número de fila en Excel (empieza en 1, los datos suelen empezar en 2).
 * @param {Object} updates - Un objeto con las columnas a actualizar { "columna": "nuevo_valor" }.
 * @returns {Promise<Object>} - La respuesta de la API.
 */
// Cola secuencial de escritura a Microsoft Graph (OneDrive) para evitar bloqueos HTTP y throttling 429 en lotes
const graphBackgroundQueue = [];
let isDrainingGraphQueue = false;

// Cola debounced y escritura asíncrona no bloqueante para excel_cache.json
const pendingExcelCachePatches = new Map();
let excelCacheFlushTimer = null;
let isFlushingExcelCache = false;

function patchRawDataCacheRow(rowNumber, updates) {
  if (!Array.isArray(rawDataCache) || !updates || typeof updates !== 'object') return;
  const rowIndex = rawDataCache.findIndex(r => r && (r.rowNumber === rowNumber || r._rowNumber === rowNumber));
  if (rowIndex !== -1) {
    rawDataCache[rowIndex] = { ...rawDataCache[rowIndex], ...updates };
    rawDataCacheTime = Date.now();
  } else if (rowNumber >= 2 && (rowNumber - 2) < rawDataCache.length && rawDataCache[rowNumber - 2]) {
    rawDataCache[rowNumber - 2] = { ...rawDataCache[rowNumber - 2], ...updates };
    rawDataCacheTime = Date.now();
  } else {
    rawDataCache.push({ rowNumber, _rowNumber: rowNumber, ...updates });
    rawDataCacheTime = Date.now();
  }
}

async function flushExcelCacheFile() {
  if (isFlushingExcelCache) {
    scheduleExcelCacheFlush();
    return;
  }
  if (pendingExcelCachePatches.size === 0) return;

  isFlushingExcelCache = true;
  const batchPatches = Array.from(pendingExcelCachePatches.entries());
  pendingExcelCachePatches.clear();

  try {
    const localCachePath = path.join(__dirname, 'excel_cache.json');
    let listToWrite = null;

    if (Array.isArray(rawDataCache) && rawDataCache.length > 0) {
      listToWrite = rawDataCache;
    } else if (fs.existsSync(localCachePath)) {
      const raw = await fs.promises.readFile(localCachePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const [rowNum, upd] of batchPatches) {
          const idx = parsed.findIndex(r => r && (r.rowNumber === rowNum || r._rowNumber === rowNum));
          if (idx !== -1) {
            parsed[idx] = { ...parsed[idx], ...upd };
          } else if (rowNum >= 2 && (rowNum - 2) < parsed.length) {
            parsed[rowNum - 2] = { ...parsed[rowNum - 2], ...upd };
          } else {
            parsed.push({ rowNumber: rowNum, _rowNumber: rowNum, ...upd });
          }
        }
        listToWrite = parsed;
      }
    }

    if (Array.isArray(listToWrite)) {
      await fs.promises.writeFile(localCachePath, JSON.stringify(listToWrite), 'utf8');
      // Fase 2: espejo asíncrono no bloqueante hacia MariaDB (excel_active_matrix)
      try {
        const { syncRowsToActiveMatrix } = require('./services/activeMatrixDbService');
        syncRowsToActiveMatrix(listToWrite).catch(err => {
          console.warn('[ActiveMatrix Mirror] Error en sync completo:', err.message);
        });
      } catch (_) {}
    }
  } catch (cacheErr) {
    console.error(`[API Service] Error actualizando excel_cache.json local (async):`, cacheErr.message);
  } finally {
    isFlushingExcelCache = false;
    if (pendingExcelCachePatches.size > 0) {
      scheduleExcelCacheFlush();
    }
  }
}

function scheduleExcelCacheFlush() {
  if (excelCacheFlushTimer) clearTimeout(excelCacheFlushTimer);
  excelCacheFlushTimer = setTimeout(() => {
    excelCacheFlushTimer = null;
    flushExcelCacheFile().catch(() => {});
  }, 400);
}

const ONEDRIVE_MIRROR_BACKUP_DB_ONLY = process.env.ONEDRIVE_MIRROR_BACKUP_DB_ONLY !== 'false';
let backupDbSyncTimer = null;
let isBackupDbSyncing = false;
let backupDbSyncPending = false;

async function syncBackupDbToOneDrive() {
  if (isBackupDbSyncing) {
    backupDbSyncPending = true;
    return { success: false, queued: true };
  }
  isBackupDbSyncing = true;
  try {
    const token = await getGraphAccessToken();
    const { pool } = require('./database');
    const [rows] = await pool.query(`
      SELECT slot_row_num, streaming, nombre, apellido, whatsapp, numero, correo,
             contrasena, vencimiento, metodo_pago, customer_mail, operador,
             pin_perfil, deben, observaciones, ingreso_mensual, ingreso_diario,
             egreso_mensual, egreso_diario, created_at, updated_at
      FROM inventory_slots
      ORDER BY slot_row_num ASC
    `);
    const headers = [
      'slot_row_num', 'streaming', 'nombre', 'apellido', 'whatsapp', 'numero', 'correo',
      'contrasena', 'vencimiento', 'metodo_pago', 'customer_mail', 'operador',
      'pin_perfil', 'deben', 'observaciones', 'ingreso_mensual', 'ingreso_diario',
      'egreso_mensual', 'egreso_diario', 'created_at', 'updated_at'
    ];
    const fmt = (v) => {
      if (v === null || v === undefined) return '';
      if (v instanceof Date) return v.toISOString().slice(0, 19).replace('T', ' ');
      return String(v);
    };
    const values = [headers, ...rows.map(r => headers.map(h => fmt(r[h])))];
    const lastRow = values.length;
    const filePath = 'Documentos/neflis_negro.xlsx';
    const rangeUrl = `https://graph.microsoft.com/v1.0/me/drive/root:/${filePath}:/workbook/worksheets('Backup_DB')/range(address='A1:U${lastRow}')`;
    const clearUrl = `https://graph.microsoft.com/v1.0/me/drive/root:/${filePath}:/workbook/worksheets('Backup_DB')/usedRange/clear`;

    await fetch(clearUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ applyTo: 'Contents' })
    }).catch(() => {});

    const res = await fetch(rangeUrl, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ values })
    });
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} en Backup_DB: ${errTxt.slice(0, 200)}`);
    }
    recordOneDriveHealth('OK', `Espejo MariaDB -> Backup_DB actualizado (${rows.length} filas)`);
    console.log(`[Backup_DB Mirror] ✅ Exportadas ${rows.length} filas limpias de MariaDB a Backup_DB.`);
    return { success: true, rows: rows.length };
  } catch (err) {
    console.warn(`[Backup_DB Mirror] ⚠️ Falló espejo MariaDB -> Backup_DB: ${err.message}`);
    recordOneDriveHealth('ERROR', `Fallo espejo Backup_DB: ${err.message}`);
    return { success: false, error: err.message };
  } finally {
    isBackupDbSyncing = false;
    if (backupDbSyncPending) {
      backupDbSyncPending = false;
      scheduleBackupDbSync(15000);
    }
  }
}

function scheduleBackupDbSync(delayMs = 30000) {
  if (backupDbSyncTimer) clearTimeout(backupDbSyncTimer);
  backupDbSyncTimer = setTimeout(() => {
    backupDbSyncTimer = null;
    syncBackupDbToOneDrive().catch(() => {});
  }, delayMs);
}

async function drainGraphBackgroundQueue() {
  if (ONEDRIVE_MIRROR_BACKUP_DB_ONLY) {
    graphBackgroundQueue.length = 0;
    scheduleBackupDbSync(30000);
    return;
  }
  if (isDrainingGraphQueue) return;
  isDrainingGraphQueue = true;
  try {
    while (graphBackgroundQueue.length > 0) {
      const job = graphBackgroundQueue.shift();
      if (!job) continue;
      let synced = false;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await writeRowToGraphDirect(job.rowNumber, job.updates);
          synced = true;
          break;
        } catch (gErr) {
          if (gErr && gErr.code === 'IDENTITY_MISMATCH') {
            console.error(`[API Service] 🛑 Sync BG Graph abortada sin reintento (Fila ${job.rowNumber}): ${gErr.message}`);
            break;
          }
          if (attempt < 3) await new Promise(r => setTimeout(r, attempt * 2000));
          else console.warn(`[API Service] ⚠️ Sync BG Graph falló (Fila ${job.rowNumber}): ${gErr.message}`);
        }
      }
      if (!synced) {
        try {
          const pendingPath = path.join(__dirname, 'pending_excel_updates.json');
          let pendingList = [];
          if (fs.existsSync(pendingPath)) {
            try { pendingList = JSON.parse(fs.readFileSync(pendingPath, 'utf8')); } catch {}
          }
          pendingList.push({ rowNumber: job.rowNumber, updates: job.updates, timestamp: new Date().toISOString() });
          fs.writeFileSync(pendingPath, JSON.stringify(pendingList, null, 2));
          console.warn(`[API Service] ⚠️ Sync BG encolada en pending_excel_updates.json (Fila ${job.rowNumber}).`);
        } catch {}
      }
    }
  } finally {
    isDrainingGraphQueue = false;
  }
}

async function updateExcelData(rowNumber, updates, options = {}) {
  try {
    if (updates && typeof updates === 'object') {
      // Sincronizar automáticamente 'deben' con 'Columna4' (columna de vencimiento del cliente renombrada en Excel)
      if (updates.deben !== undefined && updates.Columna4 === undefined) {
        updates.Columna4 = updates.deben;
      } else if (updates.Columna4 !== undefined && updates.deben === undefined) {
        updates.deben = updates.Columna4;
      }
    }

    let dbResult = null;
    // Capturar teléfono esperado ANTES de mutar la fila para blindar el espejo OneDrive
    const cachedRow = Array.isArray(rawDataCache)
      ? rawDataCache.find(r => r && Number(r._rowNumber || r.rowNumber) === Number(rowNumber))
      : null;
    const expectedPhoneForGuard = cachedRow?.numero || cachedRow?.Numero || cachedRow?.Column1 || '';
    const expectedPlatformForGuard = cachedRow?.Streaming || cachedRow?.streaming || '';

    if (USE_MARIADB_INVENTORY) {
      dbResult = await updateInventorySlot(rowNumber, updates);
    }

    const graphUpdates = {
      ...updates,
      ...(expectedPhoneForGuard && !updates._expectedPhone ? { _expectedPhone: expectedPhoneForGuard } : {}),
      ...(expectedPlatformForGuard && !updates._expectedPlatform ? { _expectedPlatform: expectedPlatformForGuard } : {})
    };

    if (USE_MARIADB_INVENTORY && ONEDRIVE_MIRROR_BACKUP_DB_ONLY) {
      patchRawDataCacheRow(rowNumber, updates);
      const prevPatch = pendingExcelCachePatches.get(rowNumber) || {};
      pendingExcelCachePatches.set(rowNumber, { ...prevPatch, ...updates });
      scheduleExcelCacheFlush();
      scheduleBackupDbSync(30000);
      return { ...(dbResult || { success: true }), rowNumber, excelSynced: 'backup_db_queued', updates };
    }

    // Modo rápido por defecto cuando MariaDB está activo (salvo que se pida { syncGraphNow: true }):
    // actualiza MariaDB + caché en memoria al instante y difiere excel_cache.json y Excel Online en segundo plano.
    const useBackgroundSync = Boolean(options?.backgroundGraphSync || (USE_MARIADB_INVENTORY && !options?.syncGraphNow));
    if (useBackgroundSync) {
      patchRawDataCacheRow(rowNumber, updates);
      const prevPatch = pendingExcelCachePatches.get(rowNumber) || {};
      pendingExcelCachePatches.set(rowNumber, { ...prevPatch, ...updates });
      scheduleExcelCacheFlush();

      graphBackgroundQueue.push({ rowNumber, updates: graphUpdates });
      setImmediate(() => { drainGraphBackgroundQueue().catch(() => {}); });

      return { ...(dbResult || { success: true }), rowNumber, excelSynced: 'queued', updates };
    }

    let isWriteSuccess = false;
    let result = null;

    // 1. Intentar escribir DIRECTAMENTE en Microsoft Graph (OneDrive) con reintentos ante hipos transitorios
    let lastGraphErr = null;
    for (let graphAttempt = 1; graphAttempt <= 3; graphAttempt++) {
      try {
        result = await writeRowToGraphDirect(rowNumber, graphUpdates);
        isWriteSuccess = true;
        break;
      } catch (graphErr) {
        lastGraphErr = graphErr;
        if (graphErr && graphErr.code === 'IDENTITY_MISMATCH') break;
        if (graphAttempt < 3) {
          const waitMs = graphAttempt * 2000;
          console.warn(`[API Service] ⚠️ Intento ${graphAttempt}/3 en Graph (Fila ${rowNumber}) falló: ${graphErr.message}. Reintentando en ${waitMs / 1000}s...`);
          await new Promise(r => setTimeout(r, waitMs));
        }
      }
    }

    if (!isWriteSuccess) {
      console.warn(`[API Service] ⚠️ Falló escritura directa en Graph tras 3 intentos: ${lastGraphErr ? lastGraphErr.message : 'desconocido'}. Intentando Azure...`);
      // 2. Fallback a Azure Function
      try {
        const response = await fetch(AZURE_WRITE_API_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rowNumber, updates }),
          timeout: 8000
        });
        if (response.ok) {
          result = await response.json();
          console.log(`[API Service] ✅ Respuesta exitosa de Azure:`, JSON.stringify(result, null, 2));
          isWriteSuccess = true;
        } else {
          let errorDetails = "";
          try { errorDetails = await response.text(); } catch(e) {}
          console.error(`[API Service] Error HTTP ${response.status} de Azure: ${errorDetails}`);
        }
      } catch (fetchErr) {
        console.error(`[API Service] Error de conexión con Azure:`, fetchErr.message);
      }
    }

    // Actualizar rawDataCache en memoria y diferir escritura asíncrona de excel_cache.json
    patchRawDataCacheRow(rowNumber, updates);
    const prevPatch = pendingExcelCachePatches.get(rowNumber) || {};
    pendingExcelCachePatches.set(rowNumber, { ...prevPatch, ...updates });
    scheduleExcelCacheFlush();

    let cachedRowSnapshot = null;
    if (Array.isArray(rawDataCache)) {
      cachedRowSnapshot = rawDataCache.find(r => r && (r.rowNumber === rowNumber || r._rowNumber === rowNumber))
        || (rowNumber >= 2 && (rowNumber - 2) < rawDataCache.length ? rawDataCache[rowNumber - 2] : null);
    }

    // Fase 2: escritura dual no bloqueante por fila hacia MariaDB (excel_active_matrix)
    if (cachedRowSnapshot) {
      try {
        const { upsertRowToActiveMatrix } = require('./services/activeMatrixDbService');
        upsertRowToActiveMatrix({ ...cachedRowSnapshot, rowNumber, _rowNumber: rowNumber }).catch(err => {
          console.warn(`[ActiveMatrix Mirror] Error en upsert fila #${rowNumber}:`, err.message);
        });
      } catch (_) {}
    }

    if (isWriteSuccess) {
      if (dbResult) {
        return { ...dbResult, excelSynced: true, graphResult: result, updates };
      }
      return result;
    }

    // Si falló tanto Graph (3 intentos) como Azure, encolar en pending_excel_updates.json
    try {
      const pendingPath = path.join(__dirname, 'pending_excel_updates.json');
      let pendingList = [];
      if (fs.existsSync(pendingPath)) {
        try { pendingList = JSON.parse(fs.readFileSync(pendingPath, 'utf8')); } catch(e) {}
      }
      pendingList.push({ rowNumber, updates, timestamp: new Date().toISOString() });
      fs.writeFileSync(pendingPath, JSON.stringify(pendingList, null, 2));
      console.warn(`[API Service] ⚠️ Escritura encolada en pending_excel_updates.json (Fila ${rowNumber}) por fallo de conexión.`);
    } catch (queueErr) {
      console.error(`[API Service] Error encolando actualización pendiente:`, queueErr.message);
    }

    // 🚨 NOTIFICAR AL GRUPO SOLO SI FALLARON TODOS LOS REINTENTOS (con datos reales de la fila)
    try {
      const activeClient = (typeof global !== 'undefined' ? global.client : null);
      if (activeClient) {
        const groupId = process.env.GROUP_ID || '120363102144405222@g.us';
        const rowInfo = cachedRowSnapshot || {};
        const clientName = updates.Nombre || updates.nombre || updates.whatsapp || rowInfo.Nombre || rowInfo.nombre || rowInfo.whatsapp || 'Sin cliente asignado';
        const streamingName = updates.Streaming || updates.streaming || updates.Plataforma || rowInfo.Streaming || rowInfo.streaming || rowInfo.Plataforma || 'Servicio';
        const accountEmail = updates.correo || updates.Correo || rowInfo.correo || rowInfo.Correo || '';
        const vencDate = updates.deben || updates.Columna4 || updates.vencimiento || updates.Vencimiento || rowInfo.deben || rowInfo.vencimiento || 'N/A';
        const adminAlert = `⚠️ *AVISO: REINTENTO PENDIENTE EN EXCEL ONLINE* (Fila ${rowNumber})\n\n` +
          `Microsoft OneDrive rechazó temporalmente la escritura tras 3 intentos; el bot ya la dejó *encolada para sincronizarse automáticamente*.\n` +
          `👤 *Cliente:* ${clientName}\n` +
          `📺 *Servicio:* ${streamingName}${accountEmail ? ` (\`${accountEmail}\`)` : ''}\n` +
          `📅 *Fecha/Vence:* ${vencDate}\n\n` +
          `👉 Si en un par de minutos no aparece actualizada en Excel Online, por favor regístrenla manualmente.`;
        activeClient.sendMessage(groupId, adminAlert).catch(e => console.error('[API Service] Error enviando alerta al grupo:', e.message));
      }
    } catch (alertErr) {
      console.error('[API Service] Error disparando alerta de desincronización:', alertErr.message);
    }

    if (dbResult) {
      return { ...dbResult, excelSynced: false, localOnly: true, queuedForExcel: true, updates, message: "Actualizado en MariaDB y caché local (Encolado para sincronización con Excel Online)" };
    }

    return { success: true, localOnly: true, rowNumber, updates, message: "Actualizado localmente en caché (Encolado para sincronización)" };
  } catch (error) {
    console.error("[API Service] ❌ Error crítico al escribir en Excel:", error.message);
    throw error;
  }
}

/**
 * Sincroniza las actualizaciones pendientes con Graph/Azure cuando el servicio esté disponible.
 */
async function syncPendingExcelUpdates() {
  if (ONEDRIVE_MIRROR_BACKUP_DB_ONLY) {
    return;
  }
  const pendingPath = path.join(__dirname, 'pending_excel_updates.json');
  if (!fs.existsSync(pendingPath)) return;
  
  let pendingList = [];
  try {
    pendingList = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
  } catch(e) { return; }

  if (!Array.isArray(pendingList) || pendingList.length === 0) return;

  console.log(`[API Service] 🔄 Intentando sincronizar ${pendingList.length} actualizaciones pendientes de Excel con Graph...`);
  const remaining = [];

  for (const item of pendingList) {
    try {
      await writeRowToGraphDirect(item.rowNumber, item.updates);
      console.log(`[API Service] ✅ Fila ${item.rowNumber} sincronizada exitosamente con Graph.`);
    } catch(err) {
      // Fallback a Azure si falla Graph
      try {
        const response = await fetch(AZURE_WRITE_API_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rowNumber: item.rowNumber, updates: item.updates }),
          timeout: 8000
        });
        if (response.ok) {
          console.log(`[API Service] ✅ Fila ${item.rowNumber} sincronizada exitosamente con Azure.`);
        } else {
          remaining.push(item);
        }
      } catch(azureErr) {
        remaining.push(item);
      }
    }
  }

  try {
    fs.writeFileSync(pendingPath, JSON.stringify(remaining, null, 2));
  } catch(e) {}
}

/**
 * Obtiene la base de conocimiento de soporte en formato JSON.
 * @returns {Promise<Array>} - El array de plataformas y problemas técnicos.
 */
async function getSupportKnowledge() {
  const localPath = path.join(__dirname, 'support.json');
  try {
    const response = await fetch(SUPPORT_API_URL);
    if (!response.ok) throw new Error(`HTTP Error! Status: ${response.status}`);
    return await response.json();
  } catch (error) {
    console.warn("[API Service] No se pudo obtener soporte remoto, intentando local...");
    try {
      if (fs.existsSync(localPath)) {
        const localData = fs.readFileSync(localPath, 'utf8');
        return JSON.parse(localData);
      }
    } catch (localError) {
      console.error("[API Service] Error crítico: No se pudo cargar ni la base remota ni la local.", localError.message);
    }
    return [];
  }
}


let platformKnowledgeCache = null;
let platformKnowledgeCacheTime = 0;
const PLATFORM_KNOWLEDGE_TTL_MS = 60000;

/**
 * Obtiene la documentación detallada de funcionamiento de las plataformas desde el JSON central.
 */
async function getPlatformKnowledge() {
    const now = Date.now();
    if (platformKnowledgeCache && (now - platformKnowledgeCacheTime < PLATFORM_KNOWLEDGE_TTL_MS)) {
        return platformKnowledgeCache;
    }

    const localPath = path.join(__dirname, 'platforms.json');
    try {
        const data = await fs.promises.readFile(localPath, 'utf8');
        const parsed = JSON.parse(data);
        if (Array.isArray(parsed) && parsed.length > 0) {
            platformKnowledgeCache = parsed;
            platformKnowledgeCacheTime = Date.now();
            return parsed;
        }
    } catch (e) {
        if (e.code !== 'ENOENT') {
            console.warn("[API Service] Error leyendo platforms.json local, intentando remoto...", e.message);
        }
    }
    try {
        const response = await fetch(PLATFORMS_URL, { signal: AbortSignal.timeout(3000) });
        if (!response.ok) throw new Error(`HTTP Error! Status: ${response.status}`);
        const remoteParsed = await response.json();
        if (Array.isArray(remoteParsed) && remoteParsed.length > 0) {
            platformKnowledgeCache = remoteParsed;
            platformKnowledgeCacheTime = Date.now();
            return remoteParsed;
        }
        return Array.isArray(remoteParsed) ? remoteParsed : (platformKnowledgeCache || []);
    } catch (error) {
        console.warn("[API Service] No se pudo obtener plataformas remotas para conocimiento:", error.message);
        return platformKnowledgeCache || [];
    }
}

/**
 * Obtiene la 'Sabiduría' o base de conocimiento general (Políticas, FAQ, etc.)
 */
async function getWisdomKnowledge() {
    const localPath = path.join(__dirname, 'knowledge_base.json');
    try {
        if (fs.existsSync(localPath)) {
            const data = fs.readFileSync(localPath, 'utf8');
            return JSON.parse(data);
        }
        return null;
    } catch (e) {
        console.error("[API Service] Error cargando base de sabiduría:", e.message);
        return null;
    }
}

/**
 * Obtiene las reglas de precios y descuentos de combo dinámicas (ahora completamente locales/offline).
 */
async function getPricingRules() {
    return {
        discountPerPlatform: 1000,
        durationDiscounts: {
            "A": {
                "1": { "months": 1, "factor": 1.00, "label": "mes", "name": "mensual" },
                "3": { "months": 3, "factor": 0.97, "label": "trimestre", "name": "trimestral" },
                "6": { "months": 6, "factor": 0.93, "label": "semestre", "name": "semestral" },
                "12": { "months": 12, "factor": 0.85, "label": "año", "name": "anual" },
                "mensual": { "months": 1, "factor": 1.00, "label": "mes", "name": "mensual" },
                "trimestral": { "months": 3, "factor": 0.97, "label": "trimestre", "name": "trimestral" },
                "semestral": { "months": 6, "factor": 0.93, "label": "semestre", "name": "semestral" },
                "anual": { "months": 12, "factor": 0.85, "label": "año", "name": "anual" }
            },
            "B": {
                "1": { "months": 1, "factor": 1.00, "label": "mes", "name": "mensual" },
                "3": { "months": 3, "factor": 0.98, "label": "trimestre", "name": "trimestral" },
                "6": { "months": 6, "factor": 0.95, "label": "semestre", "name": "semestral" },
                "12": { "months": 12, "factor": 0.90, "label": "año", "name": "anual" },
                "mensual": { "months": 1, "factor": 1.00, "label": "mes", "name": "mensual" },
                "trimestral": { "months": 3, "factor": 0.98, "label": "trimestre", "name": "trimestral" },
                "semestral": { "months": 6, "factor": 0.95, "label": "semestre", "name": "semestral" },
                "anual": { "months": 12, "factor": 0.90, "label": "año", "name": "anual" }
            },
            "C": {
                "1": { "months": 1, "factor": 1.00, "label": "mes", "name": "mensual" },
                "3": { "months": 3, "factor": 0.99, "label": "trimestre", "name": "trimestral" },
                "6": { "months": 6, "factor": 0.97, "label": "semestre", "name": "semestral" },
                "12": { "months": 12, "factor": 0.94, "label": "año", "name": "anual" },
                "mensual": { "months": 1, "factor": 1.00, "label": "mes", "name": "mensual" },
                "trimestral": { "months": 3, "factor": 0.99, "label": "trimestre", "name": "trimestral" },
                "semestral": { "months": 6, "factor": 0.97, "label": "semestre", "name": "semestral" },
                "anual": { "months": 12, "factor": 0.94, "label": "año", "name": "anual" }
            }
        }
    };
}

/**
 * Ajusta el número de cupos libres de una cuenta matriz en MariaDB y Excel Online.
 * Exige motivo obligatorio cuando delta > 0 y registra trazabilidad en system_activity_logs.
 */
async function adjustMasterAccountSlots({ pool, platform, email, delta, reason = '', agentName = 'Admin', agentEmail = '' }) {
  const deltaInt = parseInt(delta, 10);
  if (!platform || !email || !deltaInt || deltaInt < -20 || deltaInt > 20) {
    const err = new Error('Parámetros inválidos (delta entre -20 y +20, distinto de 0)');
    err.statusCode = 400;
    throw err;
  }

  const cleanReason = String(reason || '').trim();
  if (deltaInt > 0 && cleanReason.length < 5) {
    const err = new Error('Debes indicar el motivo obligatorio (¿para qué se agrega este cupo adicional? Mínimo 5 caracteres).');
    err.statusCode = 400;
    throw err;
  }

  const allRows = await fetchRawData(3, 2000, true);
  const targetPlatUpper = String(platform).trim().toUpperCase();
  const targetEmailLower = String(email).trim().toLowerCase();

  const matching = [];
  allRows.forEach((row, i) => {
    const rPlat = String(row.Streaming || row.Plataforma || '').trim().toUpperCase();
    const rEmail = String(row.correo || row.Correo || '').trim().toLowerCase();
    if (rPlat === targetPlatUpper && rEmail === targetEmailLower) {
      matching.push({ row, rowNumber: row._rowNumber || row.rowNumber || (i + 2) });
    }
  });

  const isFree = (row) => {
    const whatsapp = String(row.whatsapp || '').trim();
    const nombre = String(row.Nombre || row.nombre || '').trim().toLowerCase();
    const numero = String(row.numero || row.Numero || row.celular || '').replace(/\D/g, '');
    return !whatsapp && !numero && (!nombre || nombre === 'libre' || nombre === 'disponible');
  };

  const formatIso = (val) => {
    if (!val) return '';
    if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}/.test(val.trim())) return val.trim().slice(0, 10);
    const parsed = getJsDateFromExcel(val);
    return (parsed && !isNaN(parsed.getTime())) ? parsed.toISOString().split('T')[0] : '';
  };

  let newTotal = matching.length;
  const createdRowNumbers = [];

  if (deltaInt > 0) {
    const sample = matching[0]?.row || {};
    const [dbRows] = await pool.query(
      'SELECT * FROM stream_accounts WHERE LOWER(account_email) = ? AND LOWER(streaming_platform) = ? LIMIT 1',
      [targetEmailLower, targetPlatUpper.toLowerCase()]
    );
    const dbAcc = dbRows[0] || {};
    const passVal = String(sample['contraseña'] || sample.contraseña || sample.clave || dbAcc.account_password || '').trim();
    const vencVal = formatIso(sample.vencimiento || sample.Vencimiento || dbAcc.expiration_date);
    const payVal = String(sample['Metodo de pago'] || sample['metodo de pago'] || dbAcc.payment_method || '').trim();

    const maxRowNum = allRows.reduce((max, r, idx) => Math.max(max, Number(r._rowNumber || r.rowNumber || (idx + 2))), 1);
    const startRow = maxRowNum + 1;
    const todayBogota = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);

    for (let i = 0; i < deltaInt; i++) {
      const targetRow = startRow + i;
      const updates = {
        "Streaming": sample.Streaming || platform,
        "correo": email.trim(),
        "contraseña": passVal,
        "Nombre": "",
        "whatsapp": "",
        "numero": "",
        "deben": "",
        "observaciones": `Cupo adicional (${cleanReason}) - ${todayBogota}`
      };
      if (vencVal) updates["vencimiento"] = vencVal;
      if (payVal) updates["Metodo de pago"] = payVal;
      await updateExcelData(targetRow, updates);
      createdRowNumbers.push(targetRow);
    }
    newTotal = matching.length + deltaInt;
  } else {
    const toRemove = Math.abs(deltaInt);
    const freeMatches = matching.filter(m => isFree(m.row));
    if (freeMatches.length < toRemove) {
      const err = new Error(`Solo hay ${freeMatches.length} cupo(s) libre(s) para eliminar sin afectar clientes activos.`);
      err.statusCode = 400;
      throw err;
    }
    for (let i = 0; i < toRemove; i++) {
      await updateExcelData(freeMatches[i].rowNumber, {
        "Streaming": "",
        "correo": "",
        "contraseña": "",
        "Nombre": "",
        "apellido": "",
        "whatsapp": "",
        "numero": "",
        "vencimiento": "",
        "deben": "",
        "Metodo de pago": "",
        "observaciones": ""
      });
      if (USE_MARIADB_INVENTORY) {
        await deleteInventorySlot(freeMatches[i].rowNumber).catch(() => {});
      }
    }
    newTotal = matching.length - toRemove;
  }

  await pool.query(
    'UPDATE stream_accounts SET max_profiles = ? WHERE LOWER(account_email) = ? AND LOWER(streaming_platform) = ?',
    [Math.max(0, newTotal), targetEmailLower, targetPlatUpper.toLowerCase()]
  );

  try {
    const cleanAgentName = String(agentName || 'Admin').trim() || 'Admin';
    const cleanAgentEmail = String(agentEmail || '').trim();
    const desc = deltaInt > 0
      ? `Agregó ${deltaInt} cupo(s) adicional(es) a ${targetPlatUpper} (${targetEmailLower}) | Motivo: ${cleanReason} | Filas: ${createdRowNumbers.join(', ')}`
      : `Eliminó ${Math.abs(deltaInt)} cupo(s) vacío(s) de ${targetPlatUpper} (${targetEmailLower})`;
    await pool.query(
      'INSERT INTO system_activity_logs (agent_email, agent_name, action_type, description, metadata) VALUES (?, ?, ?, ?, ?)',
      [
        cleanAgentEmail,
        cleanAgentName,
        'MASTER_ACCOUNT_ADJUST_SLOTS',
        desc,
        JSON.stringify({
          platform: targetPlatUpper,
          email: targetEmailLower,
          delta: deltaInt,
          reason: cleanReason,
          createdRowNumbers,
          newTotalSlots: newTotal
        })
      ]
    );
  } catch (logErr) {
    console.warn('[Adjust Slots Audit Log Warning]:', logErr.message);
  }

  return {
    success: true,
    newTotalSlots: newTotal,
    createdRowNumbers,
    reason: cleanReason,
    message: deltaInt > 0
      ? `Se agregaron ${deltaInt} cupo(s) libre(s) (fila${createdRowNumbers.length > 1 ? 's' : ''} ${createdRowNumbers.join(', ')}). Total actual: ${newTotal}.`
      : `Se eliminaron ${Math.abs(deltaInt)} cupo(s) vacío(s). Total actual: ${newTotal}.`
  };
}

module.exports = {
  fetchRawData,
  fetchCustomersData,
  fetchDirectFromGraph,
  sanitizeCustomersList,
  getAccountsByPhone,
  fetchHistoricoData,
  fetchHistoricoFromGraph,
  extractHistoricoFlatRows,
  procesarHistoricoArray,
  updateExcelData,
  writeRowToGraphDirect,
  syncBackupDbToOneDrive,
  scheduleBackupDbSync,
  syncPendingExcelUpdates,
  createInventorySlot,
  deleteInventorySlot,
  adjustMasterAccountSlots,
  getSupportKnowledge,
  getTodayInBogota,
  getJsDateFromExcel,
  getPlatformKnowledge,
  getWisdomKnowledge,
  getPricingRules,
  getOneDriveHealth
};