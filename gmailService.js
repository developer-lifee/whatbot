const { google } = require('googleapis');
const { getOAuth2Client } = require('./googleAuthService');
const { resolveGmailToleranceMinutes } = require('./services/paymentDecisionService');
const fs = require('fs');
const path = require('path');

const PROCESSED_EMAILS_PATH = path.join(__dirname, 'processed_emails.json');

const PAYMENT_EMAIL = 'jordimemesmomazosdick@gmail.com';

/**
 * Obtiene el cliente OAuth2 y refresca preventivamente si es necesario para evitar fallos silenciosos.
 */
async function getAuthorizedGmailClient(email) {
    const auth = await getOAuth2Client('gmail', null, email);
    if (!auth) return null;

    try {
        if (email === 'estebanavila6324@gmail.com') {
            if (typeof auth.refreshAccessToken === 'function') {
                console.log(`[GMAIL AUTH] Refrescando preventivamente token para ${email}...`);
                const tokens = await auth.refreshAccessToken();
                if (tokens && tokens.credentials) {
                    auth.setCredentials(tokens.credentials);
                }
            }
        }
    } catch (err) {
        console.warn(`[GMAIL AUTH] Advertencia al refrescar preventivamente para ${email}:`, err.message);
    }
    return auth;
}

/**
 * Carga la lista de IDs de correos ya procesados para evitar duplicados.
 */
function loadProcessedEmails() {
    if (!fs.existsSync(PROCESSED_EMAILS_PATH)) return [];
    try {
        return JSON.parse(fs.readFileSync(PROCESSED_EMAILS_PATH, 'utf8'));
    } catch (e) { return []; }
}

/**
 * Guarda un ID de correo como procesado.
 */
function saveProcessedEmail(id) {
    const processed = loadProcessedEmails();
    if (!processed.includes(id)) {
        processed.push(id);
        // Mantener solo los últimos 100 para no inflar el archivo
        if (processed.length > 500) processed.shift();
        fs.writeFileSync(PROCESSED_EMAILS_PATH, JSON.stringify(processed));
    }
}

/**
 * Escanea Gmail en busca de correos de Bre-B y extrae los pagos.
 */
async function checkNewPayments() {
    const auth = await getAuthorizedGmailClient(PAYMENT_EMAIL);
    if (!auth) return [];

    const gmail = google.gmail({ version: 'v1', auth });
    const processedIds = loadProcessedEmails();

    try {
        // Busamos correos con el asunto específico de Bre-B
        const res = await gmail.users.messages.list({
            userId: 'me',
            q: 'subject:"Detalle de tu venta por Bre-B"',
            maxResults: 10
        });

        const messages = res.data.messages || [];
        const newPayments = [];

        for (const msg of messages) {
            if (processedIds.includes(msg.id)) continue;

            const fullMsg = await gmail.users.messages.get({
                userId: 'me',
                id: msg.id
            });

            // Extraer el texto del correo (puede estar en snippet o body)
            const snippet = fullMsg.data.snippet || '';
            const bodyData = fullMsg.data.payload.body.data ? Buffer.from(fullMsg.data.payload.body.data, 'base64').toString() : '';
            const body = snippet + ' ' + bodyData;

            // 1. Verificar que el estado sea Aprobada o Exitosa
            const isApproved = /Estado:\s*(?:Aprobada|Exitosa)/i.test(body) || /Venta exitosa/i.test(body);
            if (!isApproved) {
                console.log(`[GMAIL SCAN] Ignorando correo ID: ${msg.id} (No parece ser una venta aprobada).`);
                saveProcessedEmail(msg.id); // Guardar para no procesar de nuevo
                continue;
            }

            // 2. Extraer el valor (Monto: $ 6.000)
            const amountRegex = /Monto:\s*(?:\$)?\s*([0-9]{1,3}(?:\.[0-9]{3})*(?:,[0-9]{2})?)/i;
            const amountMatches = body.match(amountRegex);

            if (amountMatches) {
                // Limpiar el valor para convertirlo a número puro (Ej: 6.000 -> 6000)
                const rawValue = amountMatches[1];
                const cleanValue = parseInt(rawValue.replace(/\./g, '').split(',')[0]);

                console.log(`[GMAIL SCAN] ✅ Detectado pago de $${cleanValue} en correo ID: ${msg.id}`);

                newPayments.push({
                    id: msg.id,
                    amount: cleanValue,
                    date: fullMsg.data.internalDate
                });

                saveProcessedEmail(msg.id);
            }
        }

        return newPayments;
    } catch (error) {
        console.error('❌ Error escaneando Gmail:', error.message);
        return [];
    }
}

function parseAmount(rawValue) {
    if (!rawValue) return 0;
    let str = rawValue.trim();
    // Remove decimal cents like .00 or ,00 at the end
    str = str.replace(/[\.,]\d{2}$/, '');
    // Remove dots and commas used as thousands separators
    const clean = str.replace(/\D/g, '');
    return parseInt(clean, 10) || 0;
}

async function findMatchingPaymentInAccount(email, query, targetAmount, toleranceMinutes, isBancolombia = false, receiptMeta = null) {
    const auth = await getAuthorizedGmailClient(email);
    if (!auth) return null;

    const gmail = google.gmail({ version: 'v1', auth });
    const processedIds = loadProcessedEmails();

    try {
        const res = await gmail.users.messages.list({
            userId: 'me',
            q: query,
            maxResults: 15
        });

        const messages = res.data.messages || [];
        const now = Date.now();
        const expectedDateMetaISO = receiptMeta && receiptMeta.receiptDateISO ? String(receiptMeta.receiptDateISO).trim() : null;
        const effectiveToleranceMinutes = resolveGmailToleranceMinutes({
            receiptDateISO: expectedDateMetaISO,
            now,
            defaultMinutes: toleranceMinutes,
            sameDayMinutes: 240
        });

        for (const msg of messages) {
            if (processedIds.includes(msg.id)) {
                continue;
            }

            const fullMsg = await gmail.users.messages.get({
                userId: 'me',
                id: msg.id
            });

            const internalDate = parseInt(fullMsg.data.internalDate);
            const diffMinutes = (now - internalDate) / (1000 * 60);

            if (diffMinutes > effectiveToleranceMinutes) {
                continue;
            }

            const snippet = fullMsg.data.snippet || '';
            const parts = getMessageParts(fullMsg.data.payload);
            const bodyData = (parts.text || parts.html || '');
            const body = snippet + ' ' + bodyData;

            const subjectHeader = fullMsg.data.payload.headers.find(h => h.name.toLowerCase() === 'subject');
            const subject = subjectHeader ? subjectHeader.value : 'Sin asunto';

            const expectedRef = receiptMeta && receiptMeta.reference ? String(receiptMeta.reference).trim().toUpperCase() : null;
            const expectedDateISO = receiptMeta && receiptMeta.receiptDateISO ? String(receiptMeta.receiptDateISO).trim() : null;
            const expectedBank = receiptMeta && receiptMeta.bank ? String(receiptMeta.bank).trim().toLowerCase() : '';
            const isNequiNativeRef = Boolean(expectedRef && /^M\d{6,}$/i.test(expectedRef));
            const isInterbankOrLongBrebRef =
                /daviplata|nu\b|nubank|bre-b|breb|lulo|dale|movii|bancolombia|bcs|caja social|bogota|davivienda|bbva|occidente|popular|av villas|falabella|scotiabank/.test(expectedBank) ||
                (expectedRef && !isNequiNativeRef);

            if (isBancolombia) {
                const isTransfer = /transferencia|recibida|abono|movimiento|alerta|notificaci|pago|ingreso|dep[oó]sito|recepci|transacci|compra|venta|redeban|daviplata|sheerit|bre-b|llave/i.test(body) ||
                                   /transferencia|recibida|abono|movimiento|alerta|notificaci|pago|ingreso|dep[oó]sito|recepci|transacci|compra|venta|redeban|daviplata|sheerit|bre-b|llave/i.test(subject);
                if (!isTransfer) continue;

                // Expresión regular ampliada para capturar montos en múltiples formatos (Bancolombia, DaviPlata, Redeban)
                const amountRegex = /(?:por\s+valor\s+de|por|monto|valor|de|por\s+\$|valor\s+de\s+\$|transacción\s+por|transaccion\s+por|abono\s+de|compra\s+por|venta\s+por)(?:\s+de)?\s*\$?\s*([0-9]{1,3}(?:[\.,][0-9]{3})*(?:[\.,][0-9]{2})?)\b/i;
                const textToSearch = subject + ' ' + body;
                const amountMatches = textToSearch.match(amountRegex);

                if (amountMatches) {
                    const rawValue = amountMatches[1];
                    const cleanValue = parseAmount(rawValue);

                    if (cleanValue === targetAmount) {
                        const emailDateISO = new Date(internalDate - 5 * 3600 * 1000).toISOString().slice(0, 10);
                        if (expectedDateISO && emailDateISO !== expectedDateISO) {
                            continue;
                        }
                        const matchedBank = isBancolombia === 'daviplata' ? 'DaviPlata/Redeban' : 'Bancolombia';
                        console.log(`[GMAIL MATCH ${matchedBank.toUpperCase()}] ✅ ¡MATCH ENCONTRADO! ID: ${msg.id}`);
                        saveProcessedEmail(msg.id);
                        return {
                            id: msg.id,
                            amount: cleanValue,
                            date: internalDate,
                            diffMinutes: Math.round(diffMinutes),
                            subject: subject,
                            bank: matchedBank
                        };
                    }
                }
            } else {
                const isApproved = /Estado:\s*(?:Aprobada|Exitosa)/i.test(body) || /Venta exitosa|Transacci[oó]n exitosa|Transferencia exitosa|Recibiste un pago/i.test(body);
                if (!isApproved) continue;

                const amountRegex = /(?:Monto|Valor):\s*(?:\$)?\s*([0-9]{1,3}(?:[\.,][0-9]{3})*(?:[\.,][0-9]{2})?)/i;
                const amountMatches = body.match(amountRegex);

                if (amountMatches) {
                    const rawValue = amountMatches[1];
                    const cleanValue = parseAmount(rawValue);

                    if (cleanValue === targetAmount) {
                        const refMatch = body.match(/Referencia:\s*([A-Z0-9_-]{4,})/i);
                        const txMatch = body.match(/N[úu]mero de transacci[óo]n:\s*([A-Z0-9_-]{8,})/i);
                        const dateMatch = body.match(/Fecha:\s*(\d{2})\/(\d{2})\/(\d{4})/i);
                        const payerMatch = body.match(/Pagador:\s*([^\n<]+?)(?:\s+Banco:|$)/i);

                        const emailRef = refMatch ? refMatch[1].trim().toUpperCase() : null;
                        const emailTxId = txMatch ? txMatch[1].trim().toUpperCase() : null;
                        const emailDateISO = dateMatch
                            ? `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}`
                            : new Date(internalDate - 5 * 3600 * 1000).toISOString().slice(0, 10);
                        const internalDateBogotaISO = new Date(internalDate - 5 * 3600 * 1000).toISOString().slice(0, 10);

                        // Validar fecha del comprobante contra fecha real del correo (aceptar también fecha de recepción en Bogotá
                        // por si el banco formatea Fecha: como MM/DD/YYYY en vez de DD/MM/YYYY)
                        if (expectedDateISO && emailDateISO !== expectedDateISO && internalDateBogotaISO !== expectedDateISO) {
                            continue;
                        }
                        // Validar identificador único (Referencia o Tx ID) solo cuando el comprobante trae referencia nativa Nequi (M########).
                        // En transferencias interbancarias Bre-B (Bancolombia TRIH..., BCS APIU..., Nu, DaviPlata, etc.), el banco origen genera
                        // una referencia distinta a la M######## del correo de Nequi y con frecuencia paga un familiar/negocio con otro nombre;
                        // en ese caso el match queda protegido por monto exacto + fecha exacta + ventana reciente + correo no consumido.
                        if (expectedRef && (emailRef || emailTxId) && isNequiNativeRef && !isInterbankOrLongBrebRef) {
                            const refMatches = (emailRef && (emailRef === expectedRef || emailRef.includes(expectedRef) || expectedRef.includes(emailRef))) ||
                                               (emailTxId && (emailTxId === expectedRef || emailTxId.includes(expectedRef) || expectedRef.includes(emailTxId)));
                            if (!refMatches) {
                                continue;
                            }
                        }

                        console.log(`[GMAIL MATCH BRE-B] ✅ ¡MATCH EXACTO! ID: ${msg.id}, Ref: ${emailRef || emailTxId || 'N/A'}, Fecha: ${emailDateISO}`);
                        saveProcessedEmail(msg.id);
                        return {
                            id: msg.id,
                            amount: cleanValue,
                            date: internalDate,
                            diffMinutes: Math.round(diffMinutes),
                            subject: subject,
                            bank: "Bre-B",
                            reference: emailRef || emailTxId || null,
                            payer: payerMatch ? payerMatch[1].trim() : null
                        };
                    }
                }
            }
        }
    } catch (e) {
        console.error(`Error en findMatchingPaymentInAccount para ${email}:`, e.message);
    }
    return null;
}

/**
 * Busca un pago específico por monto en los correos recientes de Gmail (Bre-B y Bancolombia).
 * @param {number} targetAmount 
 * @param {number} toleranceMinutes 
 * @returns {Promise<Object|null>}
 */
function matchMaskedPhone(fullText, phone) {
    if (!phone) return true;
    const cleanPhone = phone.replace(/\D/g, '');
    const localPhone = cleanPhone.length === 12 && cleanPhone.startsWith('57') ? cleanPhone.substring(2) : cleanPhone;
    if (localPhone.length !== 10) return true;

    const prefix = localPhone.substring(0, 3);
    const suffix = localPhone.substring(7);
    const pattern = new RegExp(prefix + '\\*+' + suffix);
    return pattern.test(fullText) || fullText.includes(localPhone);
}

async function findMatchingBoldPayment(email, targetAmount, toleranceMinutes, phone = null) {
    const auth = await getAuthorizedGmailClient(email);
    if (!auth) return null;

    const gmail = google.gmail({ version: 'v1', auth });
    const processedIds = loadProcessedEmails();

    try {
        const res = await gmail.users.messages.list({
            userId: 'me',
            q: 'subject:("Compra por" "en sheerit") newer_than:1d',
            maxResults: 15
        });

        const messages = res.data.messages || [];
        const now = Date.now();

        for (const msg of messages) {
            if (processedIds.includes(msg.id)) continue;

            const fullMsg = await gmail.users.messages.get({
                userId: 'me',
                id: msg.id
            });

            const internalDate = parseInt(fullMsg.data.internalDate);
            const diffMinutes = (now - internalDate) / (1000 * 60);

            if (diffMinutes > toleranceMinutes) continue;

            const snippet = fullMsg.data.snippet || '';
            const bodyData = fullMsg.data.payload.body && fullMsg.data.payload.body.data ? Buffer.from(fullMsg.data.payload.body.data, 'base64').toString() : '';
            const body = snippet + ' ' + bodyData;

            const subjectHeader = fullMsg.data.payload.headers.find(h => h.name.toLowerCase() === 'subject');
            const subject = subjectHeader ? subjectHeader.value : 'Sin asunto';

            const amountRegex = /Compra por\s*(?:\$)?\s*([0-9]{1,3}(?:\.[0-9]{3})*(?:,[0-9]{2})?)/i;
            const amountMatches = subject.match(amountRegex);

            if (amountMatches) {
                const rawValue = amountMatches[1];
                const cleanValue = parseInt(rawValue.replace(/\./g, '').split(',')[0]);

                if (cleanValue === targetAmount) {
                    if (phone && !matchMaskedPhone(body, phone)) {
                        console.log(`[GMAIL MATCH BOLD] Saltando mensaje ID: ${msg.id} porque el teléfono no coincide con ${phone}.`);
                        continue;
                    }

                    console.log(`[GMAIL MATCH BOLD] ✅ ¡MATCH ENCONTRADO! ID: ${msg.id}`);
                    saveProcessedEmail(msg.id);
                    return {
                        id: msg.id,
                        amount: cleanValue,
                        date: internalDate,
                        diffMinutes: Math.round(diffMinutes),
                        subject: subject,
                        bank: "Bold"
                    };
                }
            }
        }
    } catch (e) {
        console.error(`Error en findMatchingBoldPayment para ${email}:`, e.message);
    }
    return null;
}

/**
 * Busca un pago específico por monto en los correos recientes de Gmail (Bre-B, DaviPlata/Redeban, Bancolombia y Bold).
 * @param {number} targetAmount 
 * @param {number} toleranceMinutes 
 * @param {string} phone 
 * @returns {Promise<Object|null>}
 */
async function findMatchingPayment(targetAmount, toleranceMinutes = 30, phone = null, receiptMeta = null) {
    console.log(`[GMAIL MATCH] Buscando pago de $${targetAmount} en los últimos ${toleranceMinutes} min para @${phone || 'todos'} (ref=${receiptMeta?.reference || 'N/A'}, fecha=${receiptMeta?.receiptDateISO || 'N/A'})...`);

    const brebQuery = '(subject:"Detalle de tu venta por Bre-B" OR subject:"Bre-B" OR subject:"Venta exitosa" OR "Detalle de tu venta por Bre-B") newer_than:1d';
    const daviplataQrQuery = '(DaviPlata OR Redeban OR "Sheerit Esteban Avila" OR "Compra realizada") newer_than:1d';

    // 1. Buscar en Jordi (Bre-B)
    const matchJordi = await findMatchingPaymentInAccount(
        PAYMENT_EMAIL,
        brebQuery,
        targetAmount,
        toleranceMinutes,
        false,
        receiptMeta
    );
    if (matchJordi) return matchJordi;

    // 2. Buscar en Esteban (Bre-B)
    const matchEstebanBreb = await findMatchingPaymentInAccount(
        'estebanavila6324@gmail.com',
        brebQuery,
        targetAmount,
        toleranceMinutes,
        false,
        receiptMeta
    );
    if (matchEstebanBreb) return matchEstebanBreb;

    // 3. Buscar en Esteban (Bancolombia / Lulo Bank / Bre-B Ahorros) con query de búsqueda ampliada
    const matchEsteban = await findMatchingPaymentInAccount(
        'estebanavila6324@gmail.com',
        'subject:("Alertas y Notificaciones" OR "Transferencia recibida" OR "Transferencia" OR "Le informamos" OR "Bancolombia te informa" OR "Bancolombia" OR "Lulo Bank te informa" OR "Abono" OR "Movimiento" OR "Notificación" OR "Notificacion" OR "Bre-B" OR "Recibiste" OR "Pago recibido") newer_than:1d',
        targetAmount,
        toleranceMinutes,
        true,
        receiptMeta
    );
    if (matchEsteban) return matchEsteban;

    // 4. Buscar comprobantes QR de DaviPlata/Redeban/Sheerit en ambas cuentas
    const matchJordiQr = await findMatchingPaymentInAccount(
        PAYMENT_EMAIL,
        daviplataQrQuery,
        targetAmount,
        toleranceMinutes,
        'daviplata',
        receiptMeta
    );
    if (matchJordiQr) return matchJordiQr;

    const matchEstebanQr = await findMatchingPaymentInAccount(
        'estebanavila6324@gmail.com',
        daviplataQrQuery,
        targetAmount,
        toleranceMinutes,
        'daviplata',
        receiptMeta
    );
    if (matchEstebanQr) return matchEstebanQr;

    // 5. Buscar en Esteban (Bold)
    const matchBold = await findMatchingBoldPayment(
        'estebanavila6324@gmail.com',
        targetAmount,
        toleranceMinutes,
        phone
    );
    if (matchBold) return matchBold;

    return null;
}

/**
 * Decodifica una cadena con codificación Quoted-Printable.
 */
function decodeQuotedPrintable(str) {
    if (!str) return '';
    // 1. Eliminar saltos de línea suaves (soft line breaks: '=' seguido de salto de línea)
    let decoded = str.replace(/=\r?\n/g, '').replace(/=\n/g, '');

    // 2. Reemplazos directos de la sintaxis Quoted Printable para URLs e Hispanos
    decoded = decoded
        .replace(/=3D/gi, '=')
        .replace(/=26/gi, '&')
        .replace(/=3F/gi, '?')
        .replace(/=2F/gi, '/')
        .replace(/=3A/gi, ':')
        .replace(/=20/gi, ' ')
        .replace(/=C3=B3/gi, 'ó')
        .replace(/=C3=AD/gi, 'í')
        .replace(/=C3=A1/gi, 'á')
        .replace(/=C3=A9/gi, 'é')
        .replace(/=C3=BA/gi, 'ú')
        .replace(/=C3=B1/gi, 'ñ')
        .replace(/=C3=93/gi, 'Ó')
        .replace(/=C3=8D/gi, 'Í')
        .replace(/=C3=81/gi, 'Á')
        .replace(/=C3=89/gi, 'É')
        .replace(/=C3=9A/gi, 'Ú')
        .replace(/=C3=91/gi, 'Ñ');

    // 3. Decodificar secuencias =XX convirtiéndolas a %XX para decodeURIComponent
    try {
        let pctEncoded = decoded.replace(/%/g, '%25').replace(/=([0-9A-F]{2})/gi, '%$1');
        return decodeURIComponent(pctEncoded);
    } catch (e) {
        return decoded;
    }
}

/**
 * Valiza si un código extraído es un código de verificación real.
 * Evita emparejar años (como 2026) o partes de fechas.
 */
function isValidVerificationCode(code, fullText) {
    if (!code) return false;
    // Excluir años típicos (como 2024-2035)
    if (/^(202\d|203\d)$/.test(code)) {
        return false;
    }
    // Excluir códigos postales / PMBs del pie de página corporativo de Netflix y Anthropic/Claude (ej. Los Gatos 95032 / 95008, Anthropic 90375 / 94104 / 94105 / 94107 / 94108 / 548)
    if (/^(95032|95008|90375|94104|94105|94107|94108|548)$/.test(code)) {
        return false;
    }
    // Si el código está en formato de fecha en el texto (ej. 2026-06-16 o 16-06-2026)
    const datePattern = new RegExp(`(?:\\d{1,4}[-\\/\\s]\\d{1,2}[-\\/\\s]${code})|(?:${code}[-\\/\\s]\\d{1,2}[-\\/\\s]\\d{1,4})`, 'i');
    if (datePattern.test(fullText)) {
        return false;
    }
    return true;
}

/**
 * Valida que el asunto, remitente o snippet del correo coincida con la plataforma solicitada
 * para evitar entregar códigos de otro servicio en buzones compartidos.
 */
function matchesRequestedPlatform(streamingName, subject, from, snippet = '') {
    if (!streamingName) return true;
    const plat = String(streamingName).trim().toLowerCase();
    if (!plat) return true;

    const context = `${subject || ''} ${from || ''} ${snippet || ''}`.toLowerCase();

    if (plat.includes('claude')) return /claude|anthropic/.test(context);
    if (plat.includes('youtube')) return /youtube|google/.test(context);
    if (plat.includes('netflix')) return /netflix/.test(context);
    if (plat.includes('disney') || plat.includes('star')) return /disney|star\+|starplus/.test(context);
    if (plat.includes('amazon') || plat.includes('prime')) return /amazon|prime/.test(context);
    if (plat.includes('hbo') || plat.includes('max')) return /\bmax\b|hbo/.test(context);
    if (plat.includes('paramount')) return /paramount/.test(context);
    if (plat.includes('gpt') || plat.includes('chatgpt')) return /openai|chatgpt/.test(context);
    if (plat.includes('canva')) return /canva/.test(context);
    if (plat.includes('apple')) return /apple|icloud/.test(context);
    if (plat.includes('crunchyroll')) return /crunchyroll/.test(context);
    if (plat.includes('spotify')) return /spotify/.test(context);
    if (plat.includes('vix')) return /\bvix\b/.test(context);

    const tokens = plat.split(/\s+/).filter(t => t.length >= 3);
    if (tokens.length === 0) return true;
    return tokens.some(t => context.includes(t));
}

function extractNetflixVerificationCode(superCleanBody, decodedSubject = '', decodedSnippet = '') {
    const body = String(superCleanBody || '');
    const ctx = `${decodedSubject || ''} ${body}`;

    // 1) Código de 6 dígitos (espaciado tipo "3 4 1 5 3 9" o continuo "341539") tras palabra clave
    const spacedSixAfterKw = body.match(/(?:c[oó]digo|pin|code|ingresa|introduce)[\s\S]{0,140}?\b(\d(?:\s+\d){5})\b/i);
    if (spacedSixAfterKw) {
        const clean6 = spacedSixAfterKw[1].replace(/\s+/g, '');
        if (isValidVerificationCode(clean6, ctx)) return clean6;
    }
    const sixAfterKw = body.match(/(?:c[oó]digo|pin|code|ingresa|introduce)[\s\S]{0,140}?\b(\d{6})\b/i);
    if (sixAfterKw && isValidVerificationCode(sixAfterKw[1], ctx)) {
        return sixAfterKw[1];
    }

    // 2) Código de 4 dígitos (espaciado tipo "1 5 7 0" o continuo "1570") tras palabra clave
    const spacedFourAfterKw = body.match(/(?:c[oó]digo|pin|code|ingresa|introduce)[\s\S]{0,200}?\b(\d(?:\s+\d){3})\b/i);
    if (spacedFourAfterKw) {
        const clean4 = spacedFourAfterKw[1].replace(/\s+/g, '');
        if (isValidVerificationCode(clean4, ctx)) return clean4;
    }
    const netflixSpecificMatch = body.match(/(?:c[oó]digo|pin|code|ingresa|introduce)[\s\S]{0,250}?\b(\d{4})\b/i);
    if (netflixSpecificMatch && isValidVerificationCode(netflixSpecificMatch[1], ctx)) {
        return netflixSpecificMatch[1];
    }

    // 3) Fallback: 6 dígitos espaciados en el cuerpo/snippet, luego 4 dígitos válidos
    const spacedSixAny = body.match(/\b(\d(?:\s+\d){5})\b/) || String(decodedSnippet || '').match(/\b(\d(?:\s+\d){5})\b/);
    if (spacedSixAny) {
        const clean6 = spacedSixAny[1].replace(/\s+/g, '');
        if (isValidVerificationCode(clean6, ctx)) return clean6;
    }
    const allFourDigits = body.match(/\b\d{4}\b/g) || String(decodedSnippet || '').match(/\b\d{4}\b/g) || [];
    for (const candidate of allFourDigits) {
        if (isValidVerificationCode(candidate, ctx)) {
            return candidate;
        }
    }
    return null;
}

/**
 * Busca códigos de verificación (OTP) o inicios de sesión en los últimos minutos en una cuenta específica.
 * @param {string} email El correo donde buscar.
 * @param {number} toleranceMinutes Tiempo máximo hacia atrás.
 * @param {string} searchQuery Filtro de búsqueda opcional para Gmail.
 * @param {string} streamingName Plataforma solicitada para validar asunto/remitente.
 */
async function findRecentCodes(email, toleranceMinutes = 10, searchQuery = '', streamingName = '') {
    if (!email) {
        console.error("[GMAIL CODES] ❌ No se proporcionó un email para buscar códigos.");
        return [];
    }
    console.log(`[GMAIL CODES] Buscando códigos en ${email} (últimos ${toleranceMinutes} min)...`);
    const auth = await getAuthorizedGmailClient(email);
    if (!auth) return [];

    const gmail = google.gmail({ version: 'v1', auth });

    try {
        const listParams = { userId: 'me', maxResults: 10 };
        if (searchQuery) listParams.q = searchQuery;

        const res = await gmail.users.messages.list(listParams);

        const messages = res.data.messages || [];
        if (messages.length === 0) return [];

        const now = Date.now();
        const fullMsgs = await Promise.all(
            messages.map(m => gmail.users.messages.get({ userId: 'me', id: m.id }).catch(() => null))
        );

        let urlShortener = null;
        try {
            urlShortener = require('./urlShortenerService');
        } catch (_) {}

        const codesFound = [];

        for (const fullMsg of fullMsgs) {
            if (!fullMsg || !fullMsg.data) continue;

            const internalDate = parseInt(fullMsg.data.internalDate);
            const diffMinutes = (now - internalDate) / (1000 * 60);

            if (diffMinutes > toleranceMinutes) continue;

            const subject = fullMsg.data.payload.headers.find(h => h.name.toLowerCase() === 'subject')?.value || 'Sin asunto';
            const fromHeader = fullMsg.data.payload.headers.find(h => h.name.toLowerCase() === 'from')?.value || '';
            const decodedSubject = decodeQuotedPrintable(subject);
            const decodedFrom = decodeQuotedPrintable(fromHeader);

            // Filtrar en memoria por palabras clave del asunto para omitir correos no relacionados
            const subjectLower = decodedSubject.toLowerCase();
            const isRelevantSubject = /c[oó]digo|code|inici|sesi[oó]n|login|otp|verific|hogar|link|actualiz|claude|anthropic|password|contrase[ñn]a|security|seguridad|attempt|access|acceso/.test(subjectLower);
            if (!isRelevantSubject) continue;

            const snippet = fullMsg.data.snippet || '';
            const decodedSnippet = decodeQuotedPrintable(snippet);

            if (streamingName && !matchesRequestedPlatform(streamingName, decodedSubject, decodedFrom, decodedSnippet)) {
                continue;
            }

            const parts = getMessageParts(fullMsg.data.payload);
            const decodedText = decodeQuotedPrintable(parts.text || "");
            const decodedHtml = decodeQuotedPrintable(parts.html || "");

            // Combinar snippet, texto plano y HTML para no perder códigos que solo aparecen en el cuerpo HTML
            // Eliminar URLs completas y UUIDs (ej. messageGuid partido en varias líneas) para evitar extraer números/IDs falsos dentro de enlaces
            const textToSearchForCode = [decodedSnippet, decodedText, decodedHtml].filter(Boolean).join(' ');
            const bodyWithoutUrls = textToSearchForCode
                .replace(/https?:\/\/[^\s<>"`']+/gi, ' ')
                .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ');

            // Eliminar bloques <style> enteros
            const noStyleBody = bodyWithoutUrls.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ');

            // Limpiar etiquetas HTML, entidades invisibles (&nbsp;, &zwnj;) y colores hexadecimales basura residuales
            const cleanBody = noStyleBody.replace(/<[^>]*>?/gm, ' ').replace(/&nbsp;|&zwnj;/gi, ' ').replace(/\s+/g, ' ');
            const superCleanBody = cleanBody.replace(/\b(?:F9F9F9|FFFFFF|000000|E5E5E5|CCCCCC|DEDEDE)\b/gi, ' ');

            let code = null;

            // Detectar si es un correo proveniente de Netflix
            const isNetflixMail = /netflix/i.test(decodedSubject) || /netflix/i.test(decodedFrom) || /netflix/i.test(superCleanBody);
            // Detectar si es un correo proveniente de Claude / Anthropic
            const isClaudeMail = /claude|anthropic/i.test(decodedSubject) || /claude|anthropic/i.test(decodedFrom) || /claude|anthropic/i.test(superCleanBody);

            // Omitir correos de Netflix que correspondan únicamente a restablecimiento/cambio de contraseña
            const netflixCombinedContext = `${decodedSubject} ${decodedSnippet} ${superCleanBody}`;
            const isNetflixPasswordReset = /restablecer\s+tu\s+contrase[ñn]a|cambiar\s+tu\s+contrase[ñn]a|password\s+reset|complete\s+your\s+password/i.test(netflixCombinedContext);
            const hasNetflixHouseholdOrTempAccess = /hogar|household|acceso\s+temporal|c[oó]digo\s+de\s+acceso|travel|update-primary-location/i.test(netflixCombinedContext);
            if (isNetflixMail && isNetflixPasswordReset && !hasNetflixHouseholdOrTempAccess) {
                continue;
            }

            // Si el correo es específicamente de actualización de hogar o código de acceso temporal de Netflix, es por ENLACE (botón 'Sí, la envié yo' u 'Obtener código'), no viene código de 4 dígitos en el cuerpo
            const isNetflixHouseholdUpdate = isNetflixMail && (
                /actualizar.*hogar|update-primary-location|c[oó]mo actualizar|confirmar.*hogar|update.*household|acceso\s+temporal|temporary\s+access|travel\/verify/i.test(decodedSubject) ||
                /actualizar.*hogar|update-primary-location|c[oó]mo actualizar tu hogar|travel\/verify|obtener\s+c[oó]digo/i.test(superCleanBody)
            );

            if (!isNetflixHouseholdUpdate) {
                if (isNetflixMail) {
                    // En Netflix soportar códigos de 6 dígitos (espaciados o continuos, ej. cambio en cuenta / PIN) y de 4 dígitos (inicio de sesión / temporal)
                    code = extractNetflixVerificationCode(superCleanBody, decodedSubject, decodedSnippet);
                } else if (isClaudeMail) {
                    // En Claude / Anthropic, únicamente aceptar códigos OTP de exactamente 6 dígitos numéricos o magic link
                    const claudeCodeMatch = superCleanBody.match(/(?:c[oó]digo|code|verification|login)[\s\S]{0,150}?\b(\d{6})\b/i);
                    if (claudeCodeMatch && isValidVerificationCode(claudeCodeMatch[1], decodedSubject + ' ' + superCleanBody)) {
                        code = claudeCodeMatch[1];
                    }
                    if (!code) {
                        const sixDigitMatch = superCleanBody.match(/\b([0-9]{6})\b/);
                        if (sixDigitMatch && isValidVerificationCode(sixDigitMatch[1], decodedSubject + ' ' + superCleanBody)) {
                            code = sixDigitMatch[1];
                        }
                    }
                } else {
                    // Buscar la palabra "código" o "pin" y capturar el primer número de 4-8 dígitos o alfanumérico que aparezca cerca
                    const specificCodeMatch = superCleanBody.match(/(?:c[oó]digo|pin|code)[\s\S]{0,250}?\b([0-9]{4,8}|[A-Z0-9]{6,8})\b/i);

                    if (specificCodeMatch && /[0-9]/.test(specificCodeMatch[1])) {
                        const tempCode = specificCodeMatch[1].toUpperCase();
                        if (isValidVerificationCode(tempCode, decodedSubject + ' ' + superCleanBody)) {
                            code = tempCode;
                        }
                    }

                    if (!code) {
                        // Fallback 1: Buscar explícitamente 6 dígitos o formato con guion 3-3 (típico en Amazon/Disney+)
                        const hyphenMatch = superCleanBody.match(/\b([0-9]{3})-([0-9]{3})\b/);
                        const sixDigitMatch = superCleanBody.match(/\b([0-9]{6})\b/);
                        if (hyphenMatch) {
                            const tempCode = hyphenMatch[1] + hyphenMatch[2];
                            if (isValidVerificationCode(tempCode, decodedSubject + ' ' + superCleanBody)) {
                                code = tempCode;
                            }
                        } else if (sixDigitMatch) {
                            const tempCode = sixDigitMatch[1];
                            if (isValidVerificationCode(tempCode, decodedSubject + ' ' + superCleanBody)) {
                                code = tempCode;
                            }
                        }
                    }

                    if (!code) {
                        // Fallback 2: Código alfanumérico mixto (Max)
                        const alphaNumMatch = superCleanBody.match(/\b([A-Z0-9]{6,8})\b/i);
                        if (alphaNumMatch && /[A-Z]/i.test(alphaNumMatch[1]) && /[0-9]/.test(alphaNumMatch[1])) {
                            const tempCode = alphaNumMatch[1].toUpperCase();
                            if (isValidVerificationCode(tempCode, decodedSubject + ' ' + superCleanBody)) {
                                code = tempCode;
                            }
                        }
                    }

                    if (!code) {
                        // Fallback 3: Cualquier número de 4 a 8 dígitos suelto
                        const fallbackMatch = superCleanBody.match(/\b\d{4,8}\b/) || decodedSnippet.match(/\b\d{4,8}\b/);
                        if (fallbackMatch) {
                            const tempCode = fallbackMatch[0];
                            if (isValidVerificationCode(tempCode, decodedSubject + ' ' + superCleanBody)) {
                                code = tempCode;
                            }
                        }
                    }
                }
            }

            // Extraer el mejor enlace (sin logos ni imágenes de Claude/Streaming)
            const link = extractBestLink(decodedHtml || decodedText, decodedSubject);

            // Evitar devolver correos sin código OTP cuando no corresponden a una plataforma de enlace mágico ni tienen enlace explícito de verificación
            const isMagicLinkOrActionPlatform = isNetflixMail || isClaudeMail || /canva|chatgpt|openai|notion|medium|crunchyroll/i.test(`${decodedSubject} ${decodedFrom} ${superCleanBody}`);
            const hasExplicitActionLink = link && /magic-link|verify|token=|code=|update-primary-location|update_household|update-household|travel\/verify|nftoken=|manageaccountaccess/i.test(link.toLowerCase());
            if (!code && !isMagicLinkOrActionPlatform && !hasExplicitActionLink) {
                continue;
            }

            let isConsumed = false;
            if (isClaudeMail && link && urlShortener) {
                try {
                    if (typeof urlShortener.isUrlConsumed === 'function') {
                        isConsumed = Boolean(urlShortener.isUrlConsumed(link));
                    } else if (typeof urlShortener.hasHits === 'function') {
                        isConsumed = Boolean(urlShortener.hasHits(link));
                    }
                } catch (_) {}
            }

            codesFound.push({
                id: fullMsg.data.id,
                subject: decodedSubject,
                snippet: decodedSnippet.substring(0, 150),
                code,
                link,
                isConsumed,
                internalDate,
                time: Math.round(diffMinutes)
            });
        }

        // Priorizar siempre enlaces no consumidos y correos más recientes
        codesFound.sort((a, b) => {
            if (Boolean(a.isConsumed) !== Boolean(b.isConsumed)) {
                return a.isConsumed ? 1 : -1;
            }
            return (b.internalDate || 0) - (a.internalDate || 0);
        });

        return codesFound;
    } catch (error) {
        console.error('❌ Error en findRecentCodes:', error.message);
        return [];
    }
}

function getMessageParts(payload) {
    let text = "";
    let html = "";
    if (!payload) return { text, html };

    if (payload.body && payload.body.data) {
        const decoded = Buffer.from(payload.body.data, 'base64').toString('utf8');
        if (payload.mimeType === 'text/html') {
            html = decoded;
        } else {
            text = decoded;
        }
    }

    if (payload.parts && payload.parts.length > 0) {
        for (const part of payload.parts) {
            const partResult = getMessageParts(part);
            text += partResult.text;
            html += partResult.html;
        }
    }

    return { text, html };
}

function getMessageBody(payload) {
    const parts = getMessageParts(payload);
    return parts.text || parts.html || "";
}

function extractBestLink(bodyText, contextHint = '') {
    if (!bodyText) return null;
    const decoded = bodyText.replace(/&amp;/g, '&');

    const decodeBasicHtmlEntities = (str) => {
        if (!str) return '';
        return str
            .replace(/&nbsp;/gi, ' ')
            .replace(/&aacute;/gi, 'á')
            .replace(/&eacute;/gi, 'é')
            .replace(/&iacute;/gi, 'í')
            .replace(/&oacute;/gi, 'ó')
            .replace(/&uacute;/gi, 'ú')
            .replace(/&ntilde;/gi, 'ñ')
            .replace(/&iquest;/gi, '¿')
            .replace(/&#39;|&apos;/gi, "'")
            .replace(/&quot;/gi, '"')
            .replace(/&amp;/gi, '&')
            .replace(/\s+/g, ' ')
            .trim();
    };

    // 1. Search specifically for <a ... href="...">...</a> tags to get exact hyperlink targets + visible text/attributes
    const anchorRegex = /<a\s+([^>]*?)href=["']([^"']+)["']([^>]*)>([\s\S]*?)<\/a>/gi;
    const anchorCandidates = [];
    let m;
    while ((m = anchorRegex.exec(decoded)) !== null) {
        const url = m[2];
        if (!url || !/^https?:\/\//i.test(url)) continue;

        const attrs = `${m[1] || ''} ${m[3] || ''}`;
        const innerHtml = m[4] || '';

        // Extract visible text removing inner HTML tags (<span>, <img>, <b>, etc.)
        const strippedText = decodeBasicHtmlEntities(innerHtml.replace(/<[^>]+>/g, ' '));

        // Also inspect alt / title attributes on the anchor or inner elements (e.g. <img>)
        const attrTexts = [];
        const altTitleRegex = /(?:alt|title)=["']([^"']+)["']/gi;
        let attrMatch;
        const combinedForAttrs = `${attrs} ${innerHtml}`;
        while ((attrMatch = altTitleRegex.exec(combinedForAttrs)) !== null) {
            if (attrMatch[1]) {
                attrTexts.push(decodeBasicHtmlEntities(attrMatch[1]));
            }
        }

        const combinedText = [strippedText, ...attrTexts].filter(Boolean).join(' ').trim();
        const isImageOnly = !strippedText && /<img\b/i.test(innerHtml);

        anchorCandidates.push({
            url,
            text: combinedText,
            visibleText: strippedText,
            isImageOnly
        });
    }

    // 2. Fallback to general URL pattern if no <a> tags were found
    const allRegex = /https?:\/\/(?:www\.)?(?:[a-zA-Z0-9-]+\.)*(?:netflix\.com|disneyplus\.com|starplus\.com|max\.com|hbomax\.com|primevideo\.com|amazon\.com|auth\.max\.com|claude\.ai|anthropic\.com|mail\.anthropic\.com|crunchyroll\.com|paramountplus\.com|vix\.com|spotify\.com|canva\.com|plex\.tv)[^\s<>"']+/gi;
    const allMatches = (decoded.match(allRegex) || []).map(url => ({
        url,
        text: '',
        visibleText: '',
        isImageOnly: false
    }));

    const candidates = anchorCandidates.length > 0 ? anchorCandidates : allMatches;
    if (candidates.length === 0) return null;

    // Filter out images, logos, static assets, social networks, legal/help/unsubscribe and negative action links
    const negativeLinkTextPattern = /no\s+fui\s+yo|no\s+he\s+sido\s+yo|wasn'?t\s+me|not\s+me|didn'?t\s+recognize|no\s+reconozco|reset\s+password|restablecer\s+contrase[ñn]a|cambiar\s+contrase[ñn]a|unsubscribe|darse\s+de\s+baja|cancelar\s+suscripci[oó]n|t[eé]rminos|terms\s+of|privacidad|privacy\s+policy|pol[ií]tica\s+de\s+privacidad|centro\s+de\s+ayuda|help\s+center/i;

    const filteredMatches = candidates.filter(({ url, text }) => {
        const lower = url.toLowerCase();
        const lowerText = (text || '').toLowerCase();

        if (/\.(png|jpg|jpeg|gif|svg|webp|ico)(?:\?|$)/.test(lower)) return false;
        if (lower.includes('/images/') || lower.includes('/logos/') || lower.includes('/assets/')) return false;
        if (lower.includes('lkid=url_logo') || lower.includes('lkid=url_email') || lower.includes('lkid=url_src') || lower.includes('lkid=url_help') || lower.includes('lkid=url_terms') || lower.includes('lkid=url_privacy')) return false;
        if (lower.includes('help.netflix.com') || lower.includes('termsofuse') || lower.includes('privacypolicy') || lower.includes('corpinfo')) return false;
        if (/(?:^|\/\/|\.)(?:facebook|twitter|x|instagram|tiktok|youtube|linkedin|discord)\.(?:com|gg)\b/.test(lower)) return false;
        if (lower.includes('unsubscribe') || lower.includes('optout') || lower.includes('opt-out') || lower.includes('reset-password') || lower.includes('reset_password')) return false;
        if (lower.includes('/password') || lower.includes('lkid=url_password') || lower.includes('password-reset') || lower.includes('forgot-password')) return false;

        if (lowerText && negativeLinkTextPattern.test(lowerText)) return false;

        return true;
    });

    if (filteredMatches.length === 0) {
        return null;
    }

    // PRIORITY 1A: Direct Netflix Household / Location / Travel action links
    const hogarLocationMatch = filteredMatches.find(({ url }) => {
        const lower = url.toLowerCase();
        return lower.includes('update-primary-location') || 
               lower.includes('update_household') || 
               lower.includes('update-household') ||
               lower.includes('travel/verify');
    });
    if (hogarLocationMatch) return hogarLocationMatch.url;

    // PRIORITY 1B: Generic nftoken links
    const hogarTokenMatch = filteredMatches.find(({ url }) => {
        const lower = url.toLowerCase();
        return (lower.includes('nftoken=') || lower.includes('manageaccountaccess')) &&
               !lower.includes('lkid=url_logo') &&
               !lower.includes('/password') &&
               !lower.includes('lkid=url_password');
    });
    if (hogarTokenMatch) return hogarTokenMatch.url;

    // PRIORITY 2: Magic links, verification tokens in URL
    const priorityMatch = filteredMatches.find(({ url }) => {
        const lower = url.toLowerCase();
        return (lower.includes('magic-link') || lower.includes('verify') || lower.includes('token=') || lower.includes('code=')) && 
               !lower.includes('/browse') && !lower.includes('/login');
    });
    if (priorityMatch) return priorityMatch.url;

    // PRIORITY 3: Login / confirmation action buttons by visible link text (crucial for opaque tracking links like SendGrid / Crunchyroll)
    const confirmActionRegex = /confirm|confirmar|s[ií],?\s*fui\s*yo|yes,?\s*(it\s*was\s*me|that\s*was\s*me)|ha\s*sido|iniciar\s*sesi[oó]n|log\s*in|sign\s*in|verify|autorizar|approve/i;
    const isConfirmationContext = !contextHint || /crunchy|confirm|inici|sesi[oó]n|login|sign\s*in|verific|autoriz|access|acceso|security|seguridad|attempt/i.test(contextHint);
    if (isConfirmationContext) {
        const textActionMatch = filteredMatches.find(({ text }) => {
            return text && confirmActionRegex.test(text);
        });
        if (textActionMatch) return textActionMatch.url;
    }

    // Filter out plain /browse or /login links and image-only links if better ones exist
    const nonGenericMatch = filteredMatches.find(({ url, isImageOnly }) => {
        const lower = url.toLowerCase();
        return !isImageOnly && !lower.endsWith('/browse') && !lower.includes('/browse?') && !lower.endsWith('/login') && !lower.includes('/login?');
    });

    if (nonGenericMatch) return nonGenericMatch.url;

    const nonBrowseOrLogin = filteredMatches.find(({ url }) => {
        const lower = url.toLowerCase();
        return !lower.endsWith('/browse') && !lower.includes('/browse?') && !lower.endsWith('/login') && !lower.includes('/login?');
    });

    return (nonBrowseOrLogin || filteredMatches[0]).url;
}

function cleanHtml(html) {
    if (!html) return "";
    let text = html.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
    text = text.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
    text = text.replace(/<br\s*\/?>/gi, '\n');
    text = text.replace(/<\/p>/gi, '\n');
    text = text.replace(/<\/tr>/gi, '\n');
    text = text.replace(/<\/div>/gi, '\n');
    text = text.replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (match, url, linkText) => {
        const cleanLinkText = linkText.replace(/<[^>]+>/g, '').trim();
        // Solo mostrar la URL si es un link real (http) y diferente al texto
        if (/^https?:\/\//i.test(url) && cleanLinkText.toLowerCase() !== url.toLowerCase()) {
            return `${cleanLinkText} (${url})`;
        }
        return cleanLinkText || url;
    });
    text = text.replace(/<[^>]+>/g, '');
    text = text.replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&iquest;/g, '¿')
        .replace(/&#[0-9]+;/g, '');
    text = text.replace(/\n\s*\n+/g, '\n\n');
    return text.trim();
}

async function getEmailsFromInbox(email, maxResults = 15) {
    const auth = await getAuthorizedGmailClient(email);
    if (!auth) throw new Error(`No se pudo obtener la autorización OAuth para ${email}`);

    const gmail = google.gmail({ version: 'v1', auth });

    try {
        const res = await gmail.users.messages.list({
            userId: 'me',
            maxResults: maxResults
        });

        const messages = res.data.messages || [];
        const emailsList = [];

        for (const msg of messages) {
            const fullMsg = await gmail.users.messages.get({
                userId: 'me',
                id: msg.id
            });

            const headers = fullMsg.data.payload.headers;
            const subjectHeader = headers.find(h => h.name.toLowerCase() === 'subject');
            const fromHeader = headers.find(h => h.name.toLowerCase() === 'from');
            const dateHeader = headers.find(h => h.name.toLowerCase() === 'date');

            const subject = subjectHeader ? subjectHeader.value : 'Sin Asunto';
            const from = fromHeader ? fromHeader.value : 'Desconocido';
            const dateStr = dateHeader ? dateHeader.value : '';
            const internalDate = fullMsg.data.internalDate;
            const snippet = fullMsg.data.snippet || '';

            const parts = getMessageParts(fullMsg.data.payload);
            const decodedText = decodeQuotedPrintable(parts.text);
            const decodedHtml = decodeQuotedPrintable(parts.html);

            const isHtml = !!decodedHtml;
            const cleanBody = isHtml ? cleanHtml(decodedHtml) : decodedText;

            // rawHtml: HTML decodificado para renderizar en iframe (se añade meta charset para evitar garbled chars)
            const rawHtml = isHtml
                ? `<meta charset="utf-8"><base target="_blank">${decodedHtml}`
                : `<meta charset="utf-8"><pre style="font-family:sans-serif;white-space:pre-wrap;word-break:break-word;padding:16px;">${cleanBody}</pre>`;

            // Intentar extraer de forma anticipada el link y código
            const textToSearchForCode = decodeQuotedPrintable(snippet) + ' ' + (isHtml ? cleanBody : decodedText);
            const bodyWithoutUrls = textToSearchForCode.replace(/https?:\/\/[^\s<>"`']+/gi, ' ');
            const noStyleBody = bodyWithoutUrls.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ');
            const cleanBodyForCode = noStyleBody.replace(/<[^>]*>?/gm, ' ').replace(/\s+/g, ' ');
            const superCleanBody = cleanBodyForCode.replace(/\b(?:F9F9F9|FFFFFF|000000|E5E5E5|CCCCCC|DEDEDE)\b/gi, ' ');

            let code = null;
            const decodedSubj = decodeQuotedPrintable(subject);
            const decodedFromStr = decodeQuotedPrintable(from);
            const isNetflixMail = /netflix/i.test(decodedSubj) || /netflix/i.test(decodedFromStr) || /netflix/i.test(superCleanBody);
            const isNetflixHouseholdUpdate = /actualizar.*hogar|update-primary-location|c[oó]mo actualizar|confirmar.*hogar|update.*household/i.test(decodedSubj) ||
                /actualizar.*hogar|update-primary-location|c[oó]mo actualizar tu hogar/i.test(superCleanBody);

            if (!isNetflixHouseholdUpdate) {
                if (isNetflixMail) {
                    code = extractNetflixVerificationCode(superCleanBody, decodedSubj, '');
                } else {
                    const specificCodeMatch = superCleanBody.match(/(?:c[oó]digo|pin|code)[\s\S]{0,250}?\b([0-9]{4,8}|[A-Z0-9]{6,8})\b/i);
                    if (specificCodeMatch && /[0-9]/.test(specificCodeMatch[1])) {
                        code = specificCodeMatch[1].toUpperCase();
                    }
                    if (!code) {
                        const sixDigitMatch = superCleanBody.match(/\b([0-9]{6})\b/);
                        if (sixDigitMatch) code = sixDigitMatch[1];
                    }
                }
            }

            const link = extractBestLink(decodedHtml || decodedText, decodedSubj);

            emailsList.push({
                id: msg.id,
                subject: decodedSubj,
                from: decodedFromStr,
                date: dateStr,
                internalDate,
                snippet: decodeQuotedPrintable(snippet),
                body: cleanBody || decodeQuotedPrintable(snippet),
                rawHtml,
                code,
                link
            });
        }

        return emailsList;
    } catch (e) {
        console.error(`Error en getEmailsFromInbox para ${email}:`, e.message);
        throw e;
    }
}

module.exports = {
    checkNewPayments,
    findMatchingPayment,
    findRecentCodes,
    getEmailsFromInbox,
    extractBestLink,
    getMessageParts
};