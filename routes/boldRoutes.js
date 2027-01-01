/**
 * Rutas de pagos Bold (generación de token, webhook y verificación de estado).
 * Extraídas de index.js siguiendo el patrón Strangler Fig.
 */
const crypto = require('crypto');
const { pool } = require('../database');

function registerBoldRoutes(app, ctx = {}) {
    const getClient = typeof ctx.getClient === 'function' ? ctx.getClient : () => null;
    const { userStates } = ctx;

app.post('/api/bold/generate-token', async (req, res) => {
    try {
        let { platform, customer, numbers, amount, description, customerPhone, customerName, tenantSlug } = req.body;

        // Soporte para Retailer OS / StoreBuilder (envía amount, description, customerPhone, customerName, tenantSlug)
        if (!platform && amount && tenantSlug) {
            platform = {
                name: description || `Retailer OS: ${tenantSlug}`,
                price: amount
            };
            customer = {
                firstName: customerName || tenantSlug,
                lastName: 'RetailerOS',
                email: `${tenantSlug}@sheerit.co`,
                whatsapp: customerPhone || ''
            };
            numbers = [String(tenantSlug)];
        }

        if (!platform || !customer || !numbers) {
            return res.status(400).json({ error: 'Faltan campos obligatorios' });
        }

        const apiKey = process.env.BOLD_IDENTITY_KEY;
        const secretKey = process.env.BOLD_SECRET_KEY;
        if (!apiKey) throw new Error("Llave BOLD_IDENTITY_KEY no configurada en .env");

        const tsPart = Date.now().toString(36).toUpperCase();
        const random = Math.floor(1000 + Math.random() * 9000);
        const orderId = `inv${tsPart}${random}`;
        const amountNum = Math.round(Number(String(platform.price).replace(/\D/g, '')));
        const currency = 'COP';

        // Guardar estado pendiente en base de datos.
        const { pool } = require('../database');
        await pool.query(
            'INSERT INTO web_sales_pending (order_id, firstName, lastName, email, whatsapp, platformName, amount, numbersStr) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [
                orderId,
                customer.firstName || '',
                customer.lastName || '',
                customer.email || '',
                customer.whatsapp || '',
                platform.name,
                amountNum,
                numbers.join(',')
            ]
        );

        // Crear Link de Pago oficial de Bold vía API v1
        let paymentUrl = null;
        try {
            const cleanDescription = `Suscripcion a ${platform.name}`.replace(/[^\w\s-]/gi, '').substring(0, 50);
            const boldRes = await fetch('https://integrations.api.bold.co/online/link/v1', {
                method: 'POST',
                headers: {
                    'Authorization': `x-api-key ${apiKey}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    amount_type: 'CLOSE',
                    reference_id: orderId,
                    amount: {
                        total_amount: amountNum,
                        currency: currency
                    },
                    description: cleanDescription,
                    callback_url: `https://sheerit.co/?orderId=${orderId}&payment=success`
                })
            });

            const boldData = await boldRes.json();
            if (boldData && boldData.payload && boldData.payload.url) {
                paymentUrl = boldData.payload.url;
                const paymentLink = boldData.payload.payment_link || null;
                console.log(`[Bold API] ✅ Link de pago creado exitosamente para orden ${orderId}: ${paymentUrl} (link: ${paymentLink})`);
                if (paymentLink) {
                    try {
                        await pool.query('UPDATE web_sales_pending SET payment_link = ? WHERE order_id = ?', [paymentLink, orderId]);
                    } catch (pLinkErr) {
                        console.error('[Bold API] Error guardando payment_link:', pLinkErr.message);
                    }
                }
            } else {
                console.error("[Bold API] Error en respuesta de Bold:", boldData);
            }
        } catch (boldErr) {
            console.error("[Bold API] Error conectando con API de Bold:", boldErr.message);
        }

        const concatenated = `${orderId}${amountNum}${currency}${secretKey || ''}`;
        const integritySignature = secretKey ? crypto.createHash('sha256').update(concatenated).digest('hex') : '';

        res.json({
            orderId,
            apiKey,
            amount: amountNum.toString(),
            currency,
            description: `Suscripción a ${platform.name}`,
            tax: 'vat-19',
            integritySignature,
            paymentUrl,
            url: paymentUrl,
            redirectionUrl: `https://sheerit.co/?orderId=${orderId}&payment=success`
        });
    } catch (e) {
        console.error("Bold Generate Token Error:", e);
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/bold/webhook', async (req, res) => {
    try {
        const signatureHeader = req.headers['x-bold-signature'] || req.headers['x-signature'] || req.headers['bold-signature'] || '';
        const secretKey = process.env.BOLD_SECRET_KEY;

        if (secretKey && signatureHeader && req.rawBody) {
            try {
                const computedSignature = crypto.createHmac('sha256', secretKey).update(req.rawBody).digest('hex');
                if (computedSignature !== signatureHeader && computedSignature.toLowerCase() !== signatureHeader.toLowerCase()) {
                    console.log(`[Bold Webhook] Advertencia de firma. Recibida: ${signatureHeader} Calculada: ${computedSignature}`);
                }
            } catch (sigErr) {
                console.error("[Bold Webhook] Error comprobando firma:", sigErr.message);
            }
        }

        const data = req.body || {};
        const eventType = (data.type || data.event || data.event_type || '').toUpperCase();
        const status = (data.data?.status || data.status || '').toUpperCase();

        let orderId = null;
        if (data.data?.metadata?.reference) orderId = data.data.metadata.reference;
        else if (data.data?.reference) orderId = data.data.reference;
        else if (data.subject) orderId = data.subject;
        else if (data.orderId) orderId = data.orderId;
        else if (data.reference) orderId = data.reference;

        console.log(`[Bold Webhook] Evento: ${eventType}, Status: ${status}, OrderId: ${orderId}`);

        const isApproved = eventType === 'SALE_APPROVED' || eventType === 'SALE.APPROVED' || eventType === 'PAYMENT_SUCCESS' || status === 'APPROVED' || status === 'SUCCESS' || status === 'PAID';

        if (isApproved && orderId) {
            const result = await approveBoldOrder(orderId);
            if (result.status === 'APPROVED') {
                return res.json({ message: 'Compra aprobada y proceso iniciado' });
            } else {
                return res.status(404).json({ message: 'No hay datos en cache para esta orden' });
            }
        } else {
            return res.json({ message: 'Evento recibido: ' + eventType });
        }

    } catch (e) {
        console.error("Webhook Error:", e);
        res.status(500).json({ error: e.message });
    }
});

async function ensureWWebJSInjected(clientInstance) {
    if (!clientInstance || !clientInstance.pupPage) return false;
    try {
        const isOk = await clientInstance.pupPage.evaluate(() => {
            return typeof window.WWebJS !== 'undefined' && typeof window.WWebJS.getChat === 'function';
        }).catch(() => false);
        if (!isOk) {
            console.warn('[WWebJS] ⚠️ Inyección WWebJS ausente en WhatsApp Web. Re-inyectando LoadUtils...');
            try {
                const { ExposeStore } = require('whatsapp-web.js/src/util/Injected/Store');
                await clientInstance.pupPage.evaluate(ExposeStore).catch(() => {});
            } catch(e) {}
            const { LoadUtils } = require('whatsapp-web.js/src/util/Injected/Utils');
            await clientInstance.pupPage.evaluate(LoadUtils).catch(() => {});
            return true;
        }
        return true;
    } catch (e) {
        console.error('[WWebJS] Error asegurando inyección:', e.message);
        return false;
    }
}

let webSalesRenewalColumnsEnsured = false;
async function ensureWebSalesRenewalColumns(dbPool) {
    if (webSalesRenewalColumnsEnsured || !dbPool) return;
    const alterStatements = [
        'ALTER TABLE web_sales_pending ADD COLUMN payment_link VARCHAR(255) NULL',
        'ALTER TABLE web_sales_pending ADD COLUMN is_renewal TINYINT(1) DEFAULT 0',
        'ALTER TABLE web_sales_pending ADD COLUMN target_row INT NULL',
        'ALTER TABLE web_sales_pending ADD COLUMN duration_months INT DEFAULT 1'
    ];
    for (const sql of alterStatements) {
        try {
            await dbPool.query(sql);
        } catch (err) {
            if (err && err.code !== 'ER_DUP_FIELDNAME' && !String(err.message || '').includes('Duplicate column')) {
                console.warn('[Migration] Error agregando columna a web_sales_pending:', err.message);
            }
        }
    }
    webSalesRenewalColumnsEnsured = true;
}

async function approveBoldOrder(orderId) {
    const { pool } = require('../database');
    await ensureWebSalesRenewalColumns(pool);
    const [approvedRows] = await pool.query('SELECT * FROM web_sales_approved WHERE order_id = ?', [orderId]);
    if (approvedRows.length > 0) {
        return { status: 'APPROVED', sale: approvedRows[0] };
    }

    const [rows] = await pool.query('SELECT * FROM web_sales_pending WHERE order_id = ?', [orderId]);
    const customerData = rows[0];
    if (!customerData) {
        return { status: 'NOT_FOUND' };
    }

    console.log(`[Bold Approve] Procesando venta aprobada para orden ${orderId} (${customerData.firstName} ${customerData.lastName})`);

    const { recordNewSale, suggestFreeSlotsForManualItems } = require('../salesRegistryService');

    const rawWaInput = String(customerData.whatsapp || '').trim();
    let formattedPhone = rawWaInput.replace(/\D/g, '');
    // Solo anteponer 57 si es un celular colombiano de 10 dígitos (3XX...) y no trae prefijo +52 explícito
    if (formattedPhone.startsWith('52') && /^523[0-5]\d{8}$/.test(formattedPhone) && !rawWaInput.startsWith('+52')) {
        console.log(`[Bold Approve] 🇨🇴 Corrigiendo prefijo erróneo 52 a 57 para celular colombiano: ${formattedPhone}`);
        formattedPhone = '57' + formattedPhone.slice(2);
    } else if (/^3\d{9}$/.test(formattedPhone)) {
        formattedPhone = '57' + formattedPhone;
    }
    const numericPhone = parseInt(formattedPhone) || 0;

    // Flujo dedicado para planes SaaS del Bot WhatsApp IA (sheerit.co/software y /modulos)
    const isSaasBotOrder = /bot\s+whatsapp\s+ia/i.test(customerData.platformName || '') && !/bot\s+personal/i.test(customerData.platformName || '');
    if (isSaasBotOrder) {
        const saasBotManager = require('../services/saasBotManager');
        await saasBotManager.ensureSaasBotTables();

        const platText = String(customerData.platformName || 'Bot WhatsApp IA');
        const platLowerSaas = platText.toLowerCase();
        const monthlyLimit = platLowerSaas.includes('scale') ? 3000 : (platLowerSaas.includes('pro') ? 1200 : 500);
        let saasDurationMonths = 1;
        if (platLowerSaas.includes('12 meses') || platLowerSaas.includes('anual')) saasDurationMonths = 12;
        else if (platLowerSaas.includes('6 meses') || platLowerSaas.includes('semestral')) saasDurationMonths = 6;
        else if (platLowerSaas.includes('3 meses') || platLowerSaas.includes('trimestral')) saasDurationMonths = 3;
        const durationDays = 30 * saasDurationMonths;

        const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        const pickBlock = (len) => Array.from(crypto.randomBytes(len), (b) => alphabet[b % alphabet.length]).join('');
        let inviteCode = `SH-${pickBlock(4)}-${pickBlock(4)}`;
        const [dupCode] = await pool.query('SELECT id FROM saas_bot_invite_codes WHERE code = ? LIMIT 1', [inviteCode]);
        if (dupCode.length > 0) inviteCode = `SH-${pickBlock(4)}-${pickBlock(4)}`;

        const amountPaid = Number(customerData.amount) || 0;
        const clientFullName = `${customerData.firstName || ''} ${customerData.lastName || ''}`.trim() || 'Cliente Web';
        const todayBogota = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
        let cashFlowEntryId = null;
        if (amountPaid > 0) {
            const desc = `Pago Web Bold Bot WhatsApp SaaS (${platText}) - ${clientFullName} (${formattedPhone || customerData.email || orderId}) [Código: ${inviteCode}]`;
            const [cfRes] = await pool.query(
                'INSERT INTO cash_flow_entries (type, platform, amount, description, entry_date, is_automated) VALUES (?, ?, ?, ?, ?, ?)',
                ['income', 'BOT SAAS', amountPaid, desc, todayBogota, 1]
            );
            cashFlowEntryId = cfRes.insertId;
        }

        await pool.query(
            `INSERT INTO saas_bot_invite_codes
             (code, plan_name, amount_paid, monthly_message_limit, duration_days, client_hint, cash_flow_entry_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [inviteCode, platText.slice(0, 80), amountPaid, monthlyLimit, durationDays, `${clientFullName} (${formattedPhone || customerData.email || ''})`.slice(0, 150), cashFlowEntryId]
        );

        await pool.query(
            'INSERT INTO web_sales_approved (order_id, firstName, lastName, email, whatsapp, platformName, amount, numbersStr, createdAt, payment_link) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
                orderId,
                customerData.firstName || '',
                customerData.lastName || '',
                customerData.email || '',
                customerData.whatsapp || '',
                customerData.platformName || '',
                amountPaid,
                customerData.numbersStr || '',
                customerData.createdAt ? new Date(customerData.createdAt) : null,
                customerData.payment_link || null
            ]
        );
        await pool.query('DELETE FROM web_sales_pending WHERE order_id = ?', [orderId]);

        try {
            if (getClient() && getClient().pupPage) {
                await ensureWWebJSInjected(getClient());
            }
            const last10 = formattedPhone.slice(-10);
            let targetJid = formattedPhone ? `${formattedPhone}@c.us` : null;
            if (last10.length >= 10) {
                const [lidRows] = await pool.query(
                    "SELECT chat_id FROM chats WHERE (customer_phone = ? OR customer_phone LIKE ?) ORDER BY last_message_time DESC LIMIT 1",
                    [formattedPhone, `%${last10}`]
                ).catch(() => [[]]);
                if (lidRows && lidRows[0]?.chat_id) {
                    targetJid = lidRows[0].chat_id;
                }
            }
            const welcomeMsg =
                `¡Hola ${customerData.firstName || clientFullName}! 👋🎉\n\n` +
                `Confirmamos tu pago exitoso por *${platText}*.\n\n` +
                `🔑 *Tu Código de Activación:* \`${inviteCode}\`\n` +
                `📅 *Vigencia:* ${durationDays} días (${monthlyLimit.toLocaleString('es-CO')} mensajes IA/mes)\n\n` +
                `🚀 *Cómo activar tu bot ahora mismo:*\n` +
                `1. Ingresa a 👉 https://sheerit.co/mi-bot\n` +
                `2. Pulsa *"Crear Cuenta"* e introduce tu código \`${inviteCode}\`\n` +
                `3. Escanea el código QR (o código de 8 dígitos) desde tu WhatsApp\n\n` +
                `Si necesitas ayuda configurando tus flujos o instrucciones, escríbenos por aquí. ¡Bienvenido a Sheerit! 🤖✨`;

            if (targetJid && getClient() && getClient().sendMessage) {
                await getClient().sendMessage(targetJid, welcomeMsg).catch(async (err) => {
                    if (formattedPhone && targetJid !== `${formattedPhone}@c.us`) {
                        await getClient().sendMessage(`${formattedPhone}@c.us`, welcomeMsg).catch(() => {});
                    } else {
                        console.warn(`[Bold Approve SaaS] No se pudo enviar WhatsApp a ${targetJid}:`, err.message);
                    }
                });
            }
            if (GROUP_ID && getClient() && getClient().sendMessage) {
                const adminMsg =
                    `🎉 *NUEVA VENTA BOT WHATSAPP IA SAAS (BOLD)*\n` +
                    `👤 Cliente: ${clientFullName}\n` +
                    `📱 WhatsApp: +${formattedPhone || 'N/A'}\n` +
                    `📧 Correo: ${customerData.email || 'N/A'}\n` +
                    `📦 Plan: *${platText}*\n` +
                    `💰 Total pagado: *$${amountPaid.toLocaleString('es-CO')} COP*\n` +
                    `🔑 Código generado: \`${inviteCode}\` (${monthlyLimit} msgs / ${durationDays}d)\n` +
                    `✅ Ya quedó registrado en Flujo de Caja y enviado para activación en https://sheerit.co/mi-bot.`;
                await getClient().sendMessage(GROUP_ID, adminMsg).catch(() => {});
            }
        } catch (saasNotifyErr) {
            console.warn(`[Bold Approve SaaS] Error notificando compra ${orderId}:`, saasNotifyErr.message);
        }

        return { status: 'APPROVED', sale: customerData, deliveryResults: [{ status: 'success', name: platText, inviteCode }] };
    }

    const isRenewalOrder = Boolean(Number(customerData.is_renewal));
    const parsedTargetRow = parseInt(customerData.target_row, 10);
    const explicitMonths = parseInt(customerData.duration_months, 10);

    let durationMonths = 1;
    let subscriptionType = 'mensual';
    if (!isNaN(explicitMonths) && explicitMonths >= 1) {
        durationMonths = explicitMonths;
        if (durationMonths === 12) subscriptionType = 'anual';
        else if (durationMonths === 6) subscriptionType = 'semestral';
        else if (durationMonths === 3) subscriptionType = 'trimestral';
    } else {
        const platLower = (customerData.platformName || '').toLowerCase();
        if (platLower.includes('3 meses') || platLower.includes('3 mes') || platLower.includes('trimestral')) {
            durationMonths = 3;
            subscriptionType = 'trimestral';
        } else if (platLower.includes('6 meses') || platLower.includes('6 mes') || platLower.includes('semestral')) {
            durationMonths = 6;
            subscriptionType = 'semestral';
        } else if (platLower.includes('12 meses') || platLower.includes('1 año') || platLower.includes('anual') || platLower.includes('ano')) {
            durationMonths = 12;
            subscriptionType = 'anual';
        }
    }

    const baseOrderItem = {
        platform: { name: customerData.platformName },
        months: durationMonths,
        ...(!isNaN(parsedTargetRow) && parsedTargetRow > 0 ? { rowNumber: parsedTargetRow, _rowNumber: parsedTargetRow } : {})
    };

    const userState = {
        items: [baseOrderItem],
        isRenewal: isRenewalOrder,
        total: Number(customerData.amount) || 0,
        subscriptionType: subscriptionType,
        durationMonths: durationMonths,
        nombre: `${customerData.firstName} ${customerData.lastName}`,
        phoneData: {
            raw: formattedPhone,
            numeric: numericPhone,
            excelFormatted: `'${formattedPhone}`
        }
    };

    const phoneId = `${formattedPhone}@c.us`;
    const results = await recordNewSale(phoneId, userState, "Bold Pagos", durationMonths);
    console.log("[Bold Approve] Resultados guardado en Excel via Bold:", results);

    let credentialsMsg = `¡Hola ${customerData.firstName}! 👋\n\nHemos recibido tu pago exitosamente. 🎉\n\n`;
    let hasAnyCredentials = false;
    const { getMaskedAccessData } = require('../aiService');
    const { getDynamicSupportExpectationMessage } = require('../adminService');

    results.forEach(res => {
        if (res.status === 'success' && res.correo) {
            hasAnyCredentials = true;
            const masked = getMaskedAccessData(res);

            const labelPin = (res.name || "").toLowerCase().includes('spotify') ? "DIRECCIÓN/LINK" : "PIN";
            const pinLine = res.pin ? `📌 ${labelPin}: \`${res.pin}\`\n` : "";
            const urlLine = masked.accessUrl ? `🌐 Link/Servidor: ${masked.accessUrl}\n` : "";
            const vencStr = res.vencimiento || "";
            const vencLine = vencStr ? `📅 Vence: *${vencStr}*\n` : "";

            credentialsMsg += `📺 *${masked.streamingName}*\n📧 Usuario: \`${masked.correo}\`\n🔑 Contraseña: \`${masked.clave}\`\n${urlLine}${pinLine}${vencLine}\n`;
        }
    });

    const manualItems = results.filter(res => res.status !== 'success');

    const buildManualSlotsAlertDetail = async (itemsList = []) => {
        const reservedItems = itemsList.filter(i => i.reservedInExcel);
        const unreservedItems = itemsList.filter(i => !i.reservedInExcel);
        const parts = [];
        if (reservedItems.length > 0) {
            const lines = reservedItems.map(item =>
                `• *${(item.name || '').toUpperCase()}:* ${item.correo || 'Sin correo'} (Fila ${item.rowIndex} · vence ${item.vencimiento || 'N/A'})`
            );
            parts.push(`✅ *Ya registrado en Excel (solo falta tu activación/invitación manual):*\n${lines.join('\n')}`);
        }
        if (unreservedItems.length > 0) {
            const suggested = await suggestFreeSlotsForManualItems(unreservedItems).catch(() => '');
            if (suggested) parts.push(suggested);
        }
        return parts.join('\n\n');
    };

    const isAllRenewals = isRenewalOrder || (results.length > 0 && results.every(r => r.type === 'renewal'));

    // Intentar entrega por WhatsApp de forma segura sin abortar la aprobación en BD si falla el socket
    try {
        if (getClient() && getClient().pupPage) {
            await ensureWWebJSInjected(getClient());
        }

        if (hasAnyCredentials && !(isAllRenewals && manualItems.length === 0)) {
            const deliveredSuccess = results.filter(res => res.status === 'success' && res.correo);
            const hasClaudeWorkspace = deliveredSuccess.some(res => res.isClaudeWorkspace);
            const onlyClaudeWorkspace = deliveredSuccess.length > 0 && deliveredSuccess.every(res => res.isClaudeWorkspace);
            const customerName = customerData.firstName || "";
            const profileTip = customerName ? `\n💡 *Importante:* Por favor crea tu perfil usando exactamente el nombre *${customerName}* (como está registrado en nuestro sistema) para poder llevar el control de tu cuenta. 😊` : `\n💡 *Importante:* Por favor crea tu perfil usando tu nombre registrado en nuestro sistema para poder llevar el control de tu cuenta. 😊`;
            const claudeTip = `\n💡 *Tip:* Ingresa en https://sheerit.co/claude con tu usuario y contraseña. Incluye *$100.000 COP en créditos reales* ($23.81 USD/mes) con *Claude Sonnet 5.5* y *Claude Haiku 5.5* + saldo en tiempo real. Puedes cambiar tu contraseña desde el ícono 🔑.`;

            if (onlyClaudeWorkspace) {
                credentialsMsg += claudeTip;
            } else {
                credentialsMsg += profileTip;
                if (hasClaudeWorkspace) credentialsMsg += claudeTip;
            }

            if (manualItems.length > 0) {
                const manualPlats = manualItems.map(item => item.name.toUpperCase()).join(', ');
                const expectation = getDynamicSupportExpectationMessage();
                credentialsMsg += `\n\n⚠️ *Nota:* Tu servicio de *${manualPlats}* requiere activación manual o invitación familiar. ${expectation}`;
                try {
                    const groupChat = await getClient().getChatById(GROUP_ID);
                    if (groupChat) {
                        const slotsDetail = await buildManualSlotsAlertDetail(manualItems);
                        await groupChat.sendMessage(`🚨 *ACTIVACIÓN MANUAL PARCIAL REQUERIDA* (@${phoneId.replace('@c.us', '')})\n` +
                            `Servicios manuales: ${manualPlats}\n` +
                            `Por favor, envíale la invitación manualmente.${slotsDetail ? `\n\n${slotsDetail}` : ''}`);
                    }
                } catch (e) { }
            }

            await getClient().sendMessage(phoneId, credentialsMsg);

            if (manualItems.length > 0) {
                const hasAppleOne = manualItems.some(item => {
                    const n = (item.name || "").toLowerCase();
                    return n.includes('apple one') || n.includes('appleone');
                });
                if (hasAppleOne) {
                    const appleMsg = `🤖 ¡Tu pago de *Apple One* ha sido verificado con éxito! 🎉\n\n` +
                        `Para poder enviarte la invitación familiar, por favor envíame el *correo electrónico de tu Apple ID* (el que usas en tu iPhone/iPad/iCloud).\n\n` +
                        `*(Ejemplo: miusuario@icloud.com o miusuario@gmail.com)*`;
                    await getClient().sendMessage(phoneId, appleMsg);
                    userStates.set(phoneId, { state: 'awaiting_apple_one_details', chatJid: phoneId, nombre: `${customerData.firstName} ${customerData.lastName}`, lastPaymentValidated: Date.now() });
                } else {
                    userStates.set(phoneId, { state: 'waiting_human', waitingCount: 1, chatJid: phoneId, nombre: `${customerData.firstName} ${customerData.lastName}`, lastPaymentValidated: Date.now() });
                }
                await applyLabelToChat(phoneId, getClient(), ['pago', 'revisión', 'manual']).catch(() => { });
            } else {
                userStates.set(phoneId, { state: 'main_menu', nombre: `${customerData.firstName} ${customerData.lastName}`, chatJid: phoneId, lastPaymentValidated: Date.now() });
            }
        } else {
            const newManualItems = manualItems.filter(item => item.type !== 'renewal');
            const renewalItems = results.filter(item => item.type === 'renewal' || item.status === 'success');

            if (newManualItems.length > 0) {
                const hasAppleOne = newManualItems.some(item => {
                    const n = (item.name || "").toLowerCase();
                    return n.includes('apple one') || n.includes('appleone');
                });
                if (hasAppleOne) {
                    const appleMsg = `🤖 ¡Tu pago de *Apple One* ha sido verificado con éxito! 🎉\n\n` +
                        `Para poder enviarte la invitación familiar, por favor envíame el *correo electrónico de tu Apple ID* (el que usas en tu iPhone/iPad/iCloud).\n\n` +
                        `*(Ejemplo: miusuario@icloud.com o miusuario@gmail.com)*`;
                    await getClient().sendMessage(phoneId, appleMsg);
                    userStates.set(phoneId, { state: 'awaiting_apple_one_details', chatJid: phoneId, nombre: `${customerData.firstName} ${customerData.lastName}`, lastPaymentValidated: Date.now() });
                } else {
                    let manualMsg = `🤖 ¡Tu pago ha sido verificado con éxito! 🎉\n\n`;
                    const formatCleanPlatformTitle = (rawName) => {
                        if (!rawName) return "tu servicio";
                        let str = rawName.toString().replace(/^COMBO\s*\([^)]*\)\s*:\s*/i, '').trim();
                        if (str.toUpperCase().includes('CLAUDE')) {
                            const { normalizeStreamingName } = require('../availabilityService');
                            const normClaude = normalizeStreamingName(str);
                            if (normClaude === 'claude_max_x5') return 'Claude Max x5';
                            if (normClaude === 'claude_max') return 'Claude Max';
                            if (normClaude === 'claude_pro_x2') return 'Claude Pro x2';
                            return 'Claude Pro';
                        }
                        if (str.includes(' - ')) {
                            const parts = str.split(' - ');
                            const platform = parts[0].trim();
                            const plan = parts[1] ? parts[1].trim() : "";
                            if (plan.toLowerCase().includes('correo') || plan.toLowerCase().includes('familiar') || plan.toLowerCase().includes('invitaci')) {
                                return `${platform} (${plan})`;
                            }
                            return platform;
                        }
                        return str;
                    };
                    const platformsStr = newManualItems.map(item => formatCleanPlatformTitle(item.name)).join(', ');
                    const hasOutOfStock = newManualItems.some(item => item.status === 'out_of_stock' || item.status === 'no_slots_found');
                    const allOutOfStock = newManualItems.every(item => item.status === 'out_of_stock' || item.status === 'no_slots_found');
                    const expectation = getDynamicSupportExpectationMessage();
                    if (allOutOfStock) {
                        manualMsg += `En este momento estamos aprovisionando un nuevo cupo para tu servicio de *${platformsStr}* para entregarte tus credenciales.\n\n` +
                            `${expectation}`;
                    } else {
                        manualMsg += `Noté que tu servicio de *${platformsStr}* requiere de una activación personalizada, invitación de plan familiar o asignación manual.\n\n` +
                            `${expectation}`;
                    }
                    await getClient().sendMessage(phoneId, manualMsg);

                    try {
                        const groupChat = await getClient().getChatById(GROUP_ID);
                        if (groupChat) {
                            let ticketTag = "";
                            try {
                                const ticketPrefix = hasOutOfStock ? 'Stock Agotado' : 'Activación Manual';
                                await pool.query(
                                    'INSERT INTO chats (chat_id, customer_phone, last_message_text, updated_at) VALUES (?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE updated_at = NOW()',
                                    [phoneId, phoneId.replace(/\D/g, ''), `${ticketPrefix} Bold: ${platformsStr}`]
                                );
                                const [tRes] = await pool.query(
                                    'INSERT INTO tickets (chat_id, title, description, status, priority) VALUES (?, ?, ?, ?, ?)',
                                    [
                                        phoneId,
                                        `${ticketPrefix}: ${platformsStr}`,
                                        `Pago Web Bold de ${customerData.amount || ''} para ${platformsStr}`,
                                        'open',
                                        'high'
                                    ]
                                );
                                if (tRes && tRes.insertId) ticketTag = ` (#TK-${tRes.insertId})`;
                            } catch (tErr) { }

                            const alertHeader = hasOutOfStock ? '🚨 *STOCK AGOTADO - REPONER CUENTA*' : '🚨 *ACTIVACIÓN MANUAL REQUERIDA*';
                            const alertFooter = hasOutOfStock
                                ? `No hay cupos libres en Excel para *${platformsStr}*. Por favor, repón una cuenta en Excel y envía las credenciales al cliente.`
                                : `Por favor, un asesor debe enviarle la invitación o acceso manualmente.`;
                            const slotsDetail = !hasOutOfStock
                                ? await buildManualSlotsAlertDetail(newManualItems)
                                : '';
                            await groupChat.sendMessage(`${alertHeader}${ticketTag} (@${phoneId.replace('@c.us', '')})\n` +
                                `Servicios: ${platformsStr}\n` +
                                `Monto: ${customerData.amount || ''}\n` +
                                `${alertFooter}${slotsDetail ? `\n\n${slotsDetail}` : ''}`);
                        }
                    } catch (e) { }

                    userStates.set(phoneId, { state: 'waiting_human', waitingCount: 1, chatJid: phoneId, nombre: `${customerData.firstName} ${customerData.lastName}`, lastPaymentValidated: Date.now() });
                }
                await applyLabelToChat(phoneId, getClient(), ['pago', 'revisión', 'manual']).catch(() => { });
            } else if (renewalItems.length > 0) {
                const targetPhoneId = (renewalItems[0].targetPhoneId && renewalItems[0].targetPhoneId.includes('@')) ? renewalItems[0].targetPhoneId : phoneId;
                const renewalPlats = renewalItems.map(item => {
                    const pName = (item.name || customerData.platformName || '').toUpperCase();
                    return item.correo ? `${pName} (${item.correo})` : pName;
                }).join(', ');
                const venc = renewalItems[0].vencimiento || "";
                const vencLine = venc ? `\n📅 *Nueva fecha de vencimiento:* ${venc}` : "";
                const successMsg = `🤖 ¡Tu pago ha sido verificado con éxito! 🎉\n\nTu suscripción de *${renewalPlats}* ha sido renovada exitosamente.${vencLine}\n\n¡Gracias por renovar con Sheerit! 😊`;
                await getClient().sendMessage(targetPhoneId, successMsg);
                userStates.set(targetPhoneId, { state: 'main_menu', nombre: `${customerData.firstName} ${customerData.lastName}`, chatJid: targetPhoneId, lastPaymentValidated: Date.now() });
            } else {
                const successMsg = `¡Hola ${customerData.firstName}! 👋\n\nHemos recibido tu pago exitosamente y tu pedido ya está registrado en nuestro sistema. En breve te enviaremos tus credenciales.`;
                await getClient().sendMessage(phoneId, successMsg);
                userStates.set(phoneId, { state: 'main_menu', nombre: `${customerData.firstName} ${customerData.lastName}`, chatJid: phoneId, lastPaymentValidated: Date.now() });
            }
        }
    } catch (msgErr) {
        console.error(`[Bold Approve] ⚠️ No se pudo enviar notificación de WhatsApp para orden ${orderId} (@${phoneId}):`, msgErr.message);
    }

    try {
        await pool.query(
            'INSERT INTO web_sales_approved (order_id, firstName, lastName, email, whatsapp, platformName, amount, numbersStr, createdAt, payment_link) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
                orderId,
                customerData.firstName || '',
                customerData.lastName || '',
                customerData.email || '',
                customerData.whatsapp || '',
                customerData.platformName || '',
                customerData.amount || 0,
                customerData.numbersStr || '',
                customerData.createdAt ? new Date(customerData.createdAt) : null,
                customerData.payment_link || null
            ]
        );
        await pool.query('DELETE FROM web_sales_pending WHERE order_id = ?', [orderId]);
    } catch (dbErr) {
        console.error("Error inserting approved web sale into DB:", dbErr.message);
    }
    return { status: 'APPROVED', sale: customerData, deliveryResults: results };
}

async function reconcilePendingBoldOrders() {
    const apiKey = process.env.BOLD_IDENTITY_KEY;
    if (!apiKey) return;
    try {
        const { pool } = require('../database');
        const [pendingRows] = await pool.query(
            "SELECT order_id, payment_link FROM web_sales_pending WHERE payment_link IS NOT NULL AND payment_link != '' AND createdAt >= NOW() - INTERVAL 48 HOUR ORDER BY createdAt DESC LIMIT 20"
        );
        if (!pendingRows || pendingRows.length === 0) return;
        const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
        for (const row of pendingRows) {
            try {
                const boldRes = await fetch(`https://integrations.api.bold.co/online/link/v1/${row.payment_link}`, {
                    method: 'GET',
                    headers: { 'Authorization': `x-api-key ${apiKey}`, 'Content-Type': 'application/json' }
                });
                if (!boldRes.ok) continue;
                const boldData = await boldRes.json();
                const bState = (boldData.status || boldData.data?.status || '').toUpperCase();
                if (bState === 'PAID' || bState === 'APPROVED' || bState === 'SUCCESS') {
                    console.log(`[Bold Reconciler] 🚀 Orden pendiente ${row.order_id} (${row.payment_link}) confirmada en Bold API (${bState}). Aprobando...`);
                    await approveBoldOrder(row.order_id);
                }
            } catch (itemErr) {
                console.warn(`[Bold Reconciler] Error consultando orden ${row.order_id}:`, itemErr.message);
            }
        }
    } catch (e) {
        console.error('[Bold Reconciler] Error general:', e.message);
    }
}

setInterval(() => {
    reconcilePendingBoldOrders().catch(() => {});
}, 5 * 60 * 1000);

app.get('/api/bold/check-status/:orderId', async (req, res) => {
    try {
        const { orderId } = req.params;
        const { pool } = require('../database');

        // 1. Verificar si ya fue aprobada en MariaDB
        const [approvedRows] = await pool.query('SELECT * FROM web_sales_approved WHERE order_id = ?', [orderId]);
        if (approvedRows.length > 0) {
            return res.json({
                success: true,
                status: 'APPROVED',
                sale: approvedRows[0]
            });
        }

        // 2. Verificar si está pendiente en MariaDB
        const [pendingRows] = await pool.query('SELECT * FROM web_sales_pending WHERE order_id = ?', [orderId]);
        if (pendingRows.length === 0) {
            return res.status(404).json({ success: false, message: 'Orden no encontrada' });
        }
        const pendingSale = pendingRows[0];

        // 3. Consultar estado en tiempo real a la API de Bold o verificar parámetro de redirección exitosa
        const apiKey = process.env.BOLD_IDENTITY_KEY;
        let boldStatus = 'PENDING';
        const isSuccessRedirect = req.query.payment === 'success' || req.query.status === 'APPROVED' || req.query.status === 'success';

        if (apiKey && pendingSale.payment_link) {
            try {
                const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
                const boldRes = await fetch(`https://integrations.api.bold.co/online/link/v1/${pendingSale.payment_link}`, {
                    method: 'GET',
                    headers: {
                        'Authorization': `x-api-key ${apiKey}`,
                        'Content-Type': 'application/json'
                    }
                });

                if (boldRes.ok) {
                    const boldData = await boldRes.json();
                    const bState = (boldData.status || boldData.data?.status || '').toUpperCase();
                    if (bState === 'PAID' || bState === 'APPROVED' || bState === 'SUCCESS') {
                        boldStatus = 'APPROVED';
                    }
                }
            } catch (boldApiErr) {
                console.error("[Bold Check Status API Error]:", boldApiErr.message);
            }
        }

        // 4. Si el estado en Bold es APROBADO o viene redirigido con pago exitoso, procesar la orden inmediatamente
        if (boldStatus === 'APPROVED' || isSuccessRedirect) {
            console.log(`[Bold Check Status] 🚀 Aprobando orden ${orderId} al instante (boldStatus: ${boldStatus}, isSuccessRedirect: ${isSuccessRedirect})`);
            const approveRes = await approveBoldOrder(orderId);
            return res.json({
                success: true,
                status: 'APPROVED',
                sale: approveRes.sale
            });
        }

        return res.json({
            success: true,
            status: 'PENDING',
            message: 'Esperando confirmación del banco o Nequi...'
        });

    } catch (e) {
        console.error("Error checking Bold order status:", e);
        res.status(500).json({ success: false, error: e.message });
    }
});

    return { approveBoldOrder, ensureWebSalesRenewalColumns };
}

module.exports = {
    registerBoldRoutes
};
