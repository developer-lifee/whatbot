const fs = require('fs');
const path = require('path');
const { execSync, exec } = require('child_process');
const { getAccountsByPhone, fetchRawData } = require('./apiService');
const { checkSpreadsheetStock } = require('./availabilityService');
const { callGemini38Flash, callGemini38FlashHttp, callAgyCli, extractJsonFromAgyOutput, executeFixAndCommit, getLastCliErrorDetails, GEMINI_MODEL } = require('./cliAgentService');

const ERRORS_LOG_PATH = path.join(__dirname, 'logs', 'reported_errors.json');
const PENDING_SOLUTIONS_PATH = path.join(__dirname, 'logs', 'pending_error_solutions.json');
const RESOLVED_CASES_PATH = path.join(__dirname, 'logs', 'resolved_cases_history.json');

// Asegurar que exista la carpeta logs
try {
    const logsDir = path.join(__dirname, 'logs');
    if (!fs.existsSync(logsDir)) {
        fs.mkdirSync(logsDir, { recursive: true });
    }
} catch (e) {}

function resolvePm2TargetsForCommit(changedFiles = []) {
    const files = (Array.isArray(changedFiles) ? changedFiles : [])
        .map(f => String(f || '').replace(/\\/g, '/').trim())
        .filter(Boolean);
    if (files.length === 0) return ['sheerit-api', 'whatbot'];

    const isNonRestartAsset = (f) => /\.(md|txt|css|tsx?|html|png|jpe?g|json)$/i.test(f) || /^(sheeritpage|dist|uploads|logs)\//i.test(f);
    if (files.every(isNonRestartAsset)) return [];

    if (files.every(f => /^(routes\/claude(Workspace|PcBridge|BrowserBridge)Routes\.js|claudeWorker\.js)$/i.test(f))) {
        return ['sheerit-claude'];
    }
    if (files.every(f => /^(services\/saasBotManager\.js|saasWorker\.js|routes\/saasBotRoutes\.js)$/i.test(f))) {
        return ['sheerit-saas-worker', 'sheerit-api'];
    }
    if (files.every(f => /(baileys.*310|whatbot-310)/i.test(f))) {
        return ['whatbot-310-baileys'];
    }
    return ['sheerit-api', 'whatbot'];
}

function schedulePm2Restart(targets, label = 'Auto-Restart', _afterDrain = false) {
    const cleanTargets = (Array.isArray(targets) ? targets : []).filter(t => /^[a-z0-9_-]+$/i.test(t));
    if (cleanTargets.length === 0) return;

    // Esperar a que finalicen operaciones críticas en vuelo antes de reiniciar whatbot (máx 25s).
    if (!_afterDrain && cleanTargets.includes('whatbot') && typeof global.__whatbotWaitForInFlight === 'function') {
        const pending = typeof global.__whatbotGetInFlightCount === 'function' ? global.__whatbotGetInFlightCount() : 0;
        if (pending > 0) {
            console.log(`⏳ [ErrorDiagnostic ${label}] Reinicio diferido para [${cleanTargets.join(', ')}]: ${pending} operación(es) en vuelo.`);
        }
        Promise.resolve(global.__whatbotWaitForInFlight(25000))
            .catch(() => {})
            .finally(() => schedulePm2Restart(cleanTargets, label, true));
        return;
    }

    // Nunca heredar PROCESS_ROLE / PORT del proceso que dispara el reinicio:
    // si whatbot (PORT=3001, PROCESS_ROLE=worker) llama a `pm2 restart sheerit-api --update-env`
    // sin limpiar su entorno ni usar ecosystem.config.js, contamina sheerit-api con PORT=3001.
    const cleanEnv = { ...process.env };
    [
        'PROCESS_ROLE',
        'PORT',
        'WA_WORKER_PORT',
        'SAAS_WORKER_PORT',
        'CLAUDE_WORKER_PORT',
        'WA_WORKER_URL',
        'PM2_JSON_PROCESSING',
        'pm_id',
        'name',
        'NODE_APP_INSTANCE'
    ].forEach(k => delete cleanEnv[k]);

    const ecosystemPath = path.join(__dirname, 'ecosystem.config.js');
    const hasEcosystem = fs.existsSync(ecosystemPath);
    const cmd = hasEcosystem
        ? cleanTargets.map(t => `pm2 restart "${ecosystemPath}" --only ${t} --update-env`).join(' && ')
        : `pm2 restart ${cleanTargets.join(' ')}`;

    setTimeout(() => {
        exec(cmd, { cwd: __dirname, env: cleanEnv }, (err, stdout) => {
            if (err) console.error(`[ErrorDiagnostic ${label}] Error ejecutando ${cmd}:`, err.message);
            else console.log(`[ErrorDiagnostic ${label}] ${cmd} ejecutado:`, String(stdout || '').trim());
        });
    }, 2000);
}

/**
 * Verifica si un chat es un grupo de reporte de errores o administración
 */
function isErrorDiagnosticGroup(chatId, chatName = '') {
    if (!chatId || !chatId.endsWith('@g.us')) return false;
    // ID exacto del grupo oficial "Errors bot"
    if (chatId === '120363427163636523@g.us') return true;
    const nameLower = (chatName || '').toLowerCase();
    const isNameMatch = /error|errores|bug|bugs|falla|fallas|incidencia|incidencias/i.test(nameLower);
    return isNameMatch;
}

/**
 * Guarda o actualiza una propuesta de solución pendiente de aprobación
 */
// Control de mensajes de reporte ya procesados o en ejecución concurrente para evitar duplicados
const processedReportMessageIds = new Set();
const activeReportMessageIds = new Set();
const activeReportSenders = new Map();
// Cache para deduplicar mensajes idénticos enviados en ráfaga (mismo texto/remitente en ventana de 15 segundos)
const recentTextReportsCache = new Map();

setInterval(() => {
    if (processedReportMessageIds.size > 1000) {
        processedReportMessageIds.clear();
    }
    const now = Date.now();
    for (const [key, timestamp] of recentTextReportsCache.entries()) {
        if (now - timestamp > 60 * 1000) {
            recentTextReportsCache.delete(key);
        }
    }
    for (const [sender, timestamp] of activeReportSenders.entries()) {
        if (now - timestamp > 60 * 1000) {
            activeReportSenders.delete(sender);
        }
    }
}, 5 * 60 * 1000);

/**
 * Guarda o actualiza una propuesta de solución pendiente de aprobación
 */
function savePendingSolution(ticket) {
    try {
        let solutions = [];
        if (fs.existsSync(PENDING_SOLUTIONS_PATH)) {
            try {
                solutions = JSON.parse(fs.readFileSync(PENDING_SOLUTIONS_PATH, 'utf8'));
            } catch (e) {
                solutions = [];
            }
        }
        solutions.unshift(ticket);
        if (solutions.length > 50) solutions = solutions.slice(0, 50);
        fs.writeFileSync(PENDING_SOLUTIONS_PATH, JSON.stringify(solutions, null, 2), 'utf8');
    } catch (e) {
        console.error('[ErrorDiagnostic] Error guardando propuesta pendiente:', e.message);
    }
}

/**
 * Obtiene la última solución pendiente de aprobación (o la asociada al mensaje citado)
 */
function getLatestPendingSolution(targetText = '') {
    try {
        if (!fs.existsSync(PENDING_SOLUTIONS_PATH)) return null;
        let solutions = JSON.parse(fs.readFileSync(PENDING_SOLUTIONS_PATH, 'utf8'));
        if (targetText) {
            const matchId = targetText.match(/#?(ERR-[\w-]+)/i);
            if (matchId) {
                const searchId = matchId[1].toUpperCase();
                const found = solutions.find(s => s.id && s.id.toUpperCase() === searchId);
                if (found) return found;
            }
        }
        return solutions.find(s => s.status === 'PENDIENTE_APROBACION') || null;
    } catch (e) {
        return null;
    }
}

/**
 * Actualiza los campos de un ticket pendiente
 */
function updatePendingSolution(ticketId, updatedFields) {
    try {
        if (!fs.existsSync(PENDING_SOLUTIONS_PATH)) return null;
        let solutions = JSON.parse(fs.readFileSync(PENDING_SOLUTIONS_PATH, 'utf8'));
        const index = solutions.findIndex(s => s.id === ticketId);
        if (index !== -1) {
            solutions[index] = { ...solutions[index], ...updatedFields, updatedAt: new Date().toISOString() };
            fs.writeFileSync(PENDING_SOLUTIONS_PATH, JSON.stringify(solutions, null, 2), 'utf8');
            return solutions[index];
        }
        return null;
    } catch (e) {
        return null;
    }
}

/**
 * Aprueba una solución pendiente cuando el usuario escribe @commit o @aceptar
 */
function approvePendingSolution(quotedText = '', approverPhone = '') {
    try {
        if (!fs.existsSync(PENDING_SOLUTIONS_PATH)) return null;
        let solutions = JSON.parse(fs.readFileSync(PENDING_SOLUTIONS_PATH, 'utf8'));
        
        let targetIndex = -1;
        // 1. Si citó un mensaje, buscar el ID en el texto citado (ej: #ERR-1727...)
        if (quotedText) {
            const matchId = quotedText.match(/#?(ERR-[\w-]+)/i);
            if (matchId) {
                const searchId = matchId[1].toUpperCase();
                targetIndex = solutions.findIndex(s => s.id && s.id.toUpperCase() === searchId);
            }
        }

        // 2. Si no lo encontró por cita:
        if (targetIndex === -1) {
            // Priorizar el ticket más reciente si está pendiente o si falló su commit
            const first = solutions[0];
            if (first && (first.status === 'PENDIENTE_APROBACION' || (first.status === 'APROBADO' && !first.commitHash))) {
                targetIndex = 0;
            } else {
                // Tomar el pendiente más reciente siempre que no sea un ticket antiguo (> 12 horas)
                const now = Date.now();
                const foundIdx = solutions.findIndex(s => {
                    if (s.status !== 'PENDIENTE_APROBACION') return false;
                    const createdTime = s.createdAt ? new Date(s.createdAt).getTime() : 0;
                    return (now - createdTime) < 1000 * 60 * 60 * 12;
                });
                if (foundIdx !== -1) {
                    targetIndex = foundIdx;
                }
            }
        }

        if (targetIndex !== -1) {
            solutions[targetIndex].status = 'APROBADO';
            solutions[targetIndex].approvedBy = approverPhone;
            solutions[targetIndex].approvedAt = new Date().toISOString();
            fs.writeFileSync(PENDING_SOLUTIONS_PATH, JSON.stringify(solutions, null, 2), 'utf8');
            return solutions[targetIndex];
        }
        return null;
    } catch (e) {
        console.error('[ErrorDiagnostic] Error aprobando solución pendiente:', e.message);
        return null;
    }
}

/**
 * Descarta o cancela una solución pendiente cuando el usuario escribe @deje asi o @cancelar
 */
function discardPendingSolution(quotedText = '', discarderPhone = '') {
    try {
        if (!fs.existsSync(PENDING_SOLUTIONS_PATH)) return null;
        let solutions = JSON.parse(fs.readFileSync(PENDING_SOLUTIONS_PATH, 'utf8'));

        let targetIndex = -1;
        if (quotedText) {
            const matchId = quotedText.match(/#?(ERR-[\w-]+)/i);
            if (matchId) {
                const searchId = matchId[1].toUpperCase();
                targetIndex = solutions.findIndex(s => s.id && s.id.toUpperCase() === searchId);
            }
        }

        if (targetIndex === -1) {
            const first = solutions[0];
            if (first && first.status === 'PENDIENTE_APROBACION') {
                targetIndex = 0;
            } else {
                targetIndex = solutions.findIndex(s => s.status === 'PENDIENTE_APROBACION');
            }
        }

        if (targetIndex !== -1) {
            solutions[targetIndex].status = 'DESCARTADO';
            solutions[targetIndex].discardedBy = discarderPhone;
            solutions[targetIndex].discardedAt = new Date().toISOString();
            fs.writeFileSync(PENDING_SOLUTIONS_PATH, JSON.stringify(solutions, null, 2), 'utf8');
            return solutions[targetIndex];
        }
        return null;
    } catch (e) {
        console.error('[ErrorDiagnostic] Error descartando solución pendiente:', e.message);
        return null;
    }
}

/**
 * Revierte el último commit realizado en el repositorio Git y sincroniza con origin main
 */
async function revertLastCommit(senderPhone = '') {
    const REPO_DIR = path.resolve(__dirname);
    try {
        const statusBefore = execSync('git status --porcelain', { cwd: REPO_DIR, encoding: 'utf8' }).trim();
        if (statusBefore) {
            try { execSync('git stash push -m "Auto-stash antes de revert"', { cwd: REPO_DIR }); } catch (_) {}
        }

        const lastCommitLog = execSync('git log -1 --format="%h|%s|%an|%ad"', { cwd: REPO_DIR, encoding: 'utf8' }).trim();
        const [lastShortHash, lastSubject] = lastCommitLog.split('|');

        console.log(`[ErrorDiagnostic] ⏪ Revirtiendo commit ${lastShortHash}: "${lastSubject}"`);

        execSync('git revert HEAD --no-edit', { cwd: REPO_DIR, encoding: 'utf8' });

        let pushed = false;
        try {
            execSync('git push origin main', { cwd: REPO_DIR, encoding: 'utf8' });
            pushed = true;
        } catch (pushErr) {
            console.warn('[ErrorDiagnostic] git push falló tras revert:', pushErr.message);
        }

        const newHeadHash = execSync('git rev-parse --short HEAD', { cwd: REPO_DIR, encoding: 'utf8' }).trim();

        return {
            success: true,
            revertedHash: lastShortHash,
            revertedSubject: lastSubject,
            newHash: newHeadHash,
            pushed
        };
    } catch (err) {
        console.error('[ErrorDiagnostic] ❌ Error en revertLastCommit:', err.message);
        try { execSync('git revert --abort', { cwd: REPO_DIR }); } catch (_) {}
        return {
            success: false,
            error: (err.message || '').split('\n')[0]
        };
    }
}

/**
 * Guarda el reporte en el historial de errores
 */
function logReportedError(data) {
    try {
        let history = [];
        if (fs.existsSync(ERRORS_LOG_PATH)) {
            try {
                history = JSON.parse(fs.readFileSync(ERRORS_LOG_PATH, 'utf8'));
            } catch (e) {
                history = [];
            }
        }
        history.unshift({
            id: `ERR-${Date.now()}`,
            timestamp: new Date().toISOString(),
            ...data
        });
        if (history.length > 200) history = history.slice(0, 200);
        fs.writeFileSync(ERRORS_LOG_PATH, JSON.stringify(history, null, 2), 'utf8');
    } catch (e) {
        console.error('[ErrorDiagnostic] Error guardando historial de error:', e.message);
    }
}

/**
 * Registra un caso resuelto exitosamente con su commit y fecha exacta
 */
function saveResolvedCase(ticket, commitResult) {
    try {
        let history = [];
        if (fs.existsSync(RESOLVED_CASES_PATH)) {
            try {
                history = JSON.parse(fs.readFileSync(RESOLVED_CASES_PATH, 'utf8'));
            } catch (e) {
                history = [];
            }
        }
        const now = new Date();
        const nowHuman = now.toLocaleString('es-CO', { timeZone: 'America/Bogota' });
        history.unshift({
            id: ticket.id,
            resolvedAt: now.toISOString(),
            resolvedAtHuman: nowHuman,
            commitHash: commitResult.commitHash || 'OK',
            clientPhone: ticket.clientPhone || null,
            clientName: ticket.clientName || null,
            platform: ticket.platform || null,
            summary: ticket.summary || null,
            rawMessage: ticket.rawMessage || ticket.rawOcr || null,
            diagnosis: ticket.diagnosis || null,
            plan: ticket.plan || null,
            commitMessage: ticket.commitMessage || null,
            files: commitResult.changedFiles || []
        });
        if (history.length > 500) history = history.slice(0, 500);
        fs.writeFileSync(RESOLVED_CASES_PATH, JSON.stringify(history, null, 2), 'utf8');
    } catch (e) {
        console.error('[ErrorDiagnostic] Error guardando caso resuelto:', e.message);
    }
}

/**
 * Busca si un reporte ya fue resuelto previamente en un commit (vía JSON de historial o Git Log)
 */
function findExistingResolvedCase(extractedInfo, effectiveText = '') {
    try {
        const currentPhone = extractedInfo.clientPhone ? extractedInfo.clientPhone.replace(/\D/g, '') : null;
        const currentName = (extractedInfo.clientName || '').toLowerCase().trim();
        const currentPlat = (extractedInfo.platform || '').toLowerCase().trim();
        const combinedCurrent = `${extractedInfo.summary || ''} ${effectiveText || ''} ${extractedInfo.rawOcr || ''}`.toLowerCase();

        // 1. Primero buscar en el historial JSON
        if (fs.existsSync(RESOLVED_CASES_PATH)) {
            let history = [];
            try {
                history = JSON.parse(fs.readFileSync(RESOLVED_CASES_PATH, 'utf8'));
            } catch (e) {
                history = [];
            }

            if (Array.isArray(history) && history.length > 0) {
                // 1.1 Coincidencia por teléfono
                if (currentPhone) {
                    const match = history.find(c => {
                        if (!c.clientPhone) return false;
                        const cPhone = c.clientPhone.replace(/\D/g, '');
                        const matchPhone = cPhone.includes(currentPhone) || currentPhone.includes(cPhone);
                        if (matchPhone) {
                            if (!currentPlat || !c.platform) return true;
                            return c.platform.toLowerCase().includes(currentPlat) || currentPlat.includes(c.platform.toLowerCase());
                        }
                        return false;
                    });
                    if (match) return match;
                }

                // 1.2 Coincidencia por nombre de cliente y plataforma
                if (currentName && currentName.length > 3 && currentPlat) {
                    const match = history.find(c => {
                        const cName = (c.clientName || '').toLowerCase();
                        const cPlat = (c.platform || '').toLowerCase();
                        return (cName.includes(currentName) || currentName.includes(cName)) &&
                               (cPlat.includes(currentPlat) || currentPlat.includes(cPlat));
                    });
                    if (match) return match;
                }

                // 1.3 Coincidencia por contenido del mensaje / pantallazo / OCR
                if (combinedCurrent.length > 20) {
                    const match = history.find(c => {
                        const cMsg = (c.rawMessage || c.summary || '').toLowerCase();
                        if (cMsg.length > 15) {
                            if (combinedCurrent.includes(cMsg) || cMsg.includes(combinedCurrent.slice(0, 40))) {
                                return true;
                            }
                        }
                        return false;
                    });
                    if (match) return match;
                }

                // 1.4 Coincidencia temática por palabras clave + plataforma
                if (currentPlat && combinedCurrent.length > 15) {
                    const isRenewalVsNew = combinedCurrent.includes('renov') && (combinedCurrent.includes('nueva') || combinedCurrent.includes('compra'));
                    const isStockIssue = (combinedCurrent.includes('cupo') || combinedCurrent.includes('stock') || combinedCurrent.includes('disponib')) && combinedCurrent.includes('excel');

                    if (isRenewalVsNew || isStockIssue) {
                        const match = history.find(c => {
                            const cPlat = (c.platform || '').toLowerCase();
                            const cSum = (c.summary || '').toLowerCase();
                            const platMatch = cPlat.includes(currentPlat) || currentPlat.includes(cPlat);
                            if (!platMatch) return false;

                            if (isRenewalVsNew) {
                                return cSum.includes('renov') && (cSum.includes('nueva') || cSum.includes('compra'));
                            }
                            if (isStockIssue) {
                                return cSum.includes('cupo') || cSum.includes('stock') || cSum.includes('disponib') || cSum.includes('excel');
                            }
                            return false;
                        });
                        if (match) return match;
                    }
                }
            }
        }

        // 2. Si no encontró en el JSON, buscar directamente en los commits de Git (Git Log)
        try {
            const gitOutput = execSync('git log -n 35 --pretty=format:"COMMIT_SPLIT%h|%ad|%B" --date=iso', {
                cwd: __dirname,
                encoding: 'utf8',
                timeout: 3000
            });
            const entries = gitOutput.split('COMMIT_SPLIT').filter(Boolean);
            for (const entry of entries) {
                const firstPipe = entry.indexOf('|');
                const secondPipe = entry.indexOf('|', firstPipe + 1);
                if (firstPipe === -1 || secondPipe === -1) continue;
                const hash = entry.substring(0, firstPipe).trim();
                const dateStr = entry.substring(firstPipe + 1, secondPipe).trim();
                const body = entry.substring(secondPipe + 1).trim();
                const bodyLower = body.toLowerCase();

                const phoneMatch = currentPhone && currentPhone.length >= 7 && bodyLower.includes(currentPhone);
                const nameMatch = currentName && currentName.length > 3 && bodyLower.includes(currentName);
                const platMatch = currentPlat && currentPlat.length > 3 && bodyLower.includes(currentPlat);

                if (phoneMatch || (nameMatch && platMatch)) {
                    const casoMatch = body.match(/- Caso:\s*([^\n]+)/i);
                    const solMatch = body.match(/- Solución en código:\s*([^\n]+)/i);
                    const msgMatch = body.match(/- Mensaje \/ Reporte:\s*([^\n]+)/i);
                    const clienteMatch = body.match(/- Cliente:\s*([^\n]+)/i);
                    const platExtracted = body.match(/- Plataforma:\s*([^\n]+)/i);

                    const commitDate = new Date(dateStr);
                    return {
                        id: `GIT-${hash}`,
                        resolvedAt: commitDate.toISOString(),
                        resolvedAtHuman: commitDate.toLocaleString('es-CO', { timeZone: 'America/Bogota' }),
                        commitHash: hash,
                        clientPhone: currentPhone,
                        clientName: clienteMatch ? clienteMatch[1].trim() : (currentName || null),
                        platform: platExtracted ? platExtracted[1].trim() : (currentPlat || null),
                        summary: casoMatch ? casoMatch[1].trim() : body.split('\n')[0],
                        rawMessage: msgMatch ? msgMatch[1].trim() : null,
                        diagnosis: null,
                        plan: solMatch ? solMatch[1].trim() : null,
                        commitMessage: body
                    };
                }
            }
        } catch (gitErr) {
            // Ignorar errores de git log
        }

        return null;
    } catch (e) {
        console.warn('[ErrorDiagnostic] Error buscando caso resuelto previo:', e.message);
        return null;
    }
}

/**
 * Genera el plan de resolución y commit detallado directamente con Antigravity CLI (agy)
 */
async function generateCliPlanAndCommit(extractedInfo, diagnosticNotes = [], userAdjustment = null, previousTicket = null, imagePath = null, effectiveText = '', recentChatContext = '') {
    let fallbackCausa = extractedInfo.summary || effectiveText || "Incidencia técnica reportada en el flujo de atención del bot.";
    let fallbackPlan = diagnosticNotes.length > 0 
        ? diagnosticNotes.join('\n') 
        : "1. En index.js, validar el enrutamiento de estados para la condición reportada.\n2. Ajustar la respuesta automática para sincronizar el estado del cliente y prevenir inconsistencias.";
    let fallbackCommit = "fix(bot): atender incidencia técnica reportada\n\n- Validaciones en flujos de atención y prevención de regresión.";
    let fallbackFiles = ["index.js"];

    const rawOcrText = (extractedInfo.rawOcr || '').toLowerCase();
    const sumLower = (extractedInfo.summary || effectiveText || '').toLowerCase();

    if (sumLower.includes('codigo') || sumLower.includes('código') || sumLower.includes('2fa') || sumLower.includes('gpt')) {
        fallbackCausa = "El cliente solicitó código de acceso (2FA) para GPT u otra plataforma, pero el bot no detectó la intención o no despachó el código TOTP.";
        fallbackPlan = "1. En aiService.js, reforzar la detección de intenciones de solicitud de código 2FA/TOTP ante variaciones y errores tipográficos (ej: 'godigo', 'código', 'hola me regalas el codigo').\n2. En index.js y totpService.js, asegurar el despacho inmediato del código generado.";
        fallbackCommit = "fix(totp): mejorar detección y respuesta ante solicitudes de código 2FA\n\n- Ampliar expresiones de intención en aiService.js y despacho en totpService.js.";
        fallbackFiles = ["aiService.js", "totpService.js", "index.js"];
    } else if (sumLower.includes('cuenta nueva') || sumLower.includes('renovaci') || sumLower.includes('cobro') || sumLower.includes('cobró') || sumLower.includes('nuevas')) {
        fallbackCausa = "El bot cobró o recibió comprobante de renovación pero respondió prometiendo entrega de accesos o cuentas nuevas en lugar de confirmar la renovación y vigencia del servicio actual.";
        fallbackPlan = "1. En index.js (bloques de respuesta de comprobante líneas ~15620 y ~15778-15792), comprobar el flag `stateData.isRenewal`.\n2. Si `isRenewal` es true, enviar mensaje de renovación ('Un asesor validará tu pago y renovará tu suscripción/servicio') en vez de hablar de 'entregar accesos' o 'pedido nuevo'.";
        fallbackCommit = "fix(billing): diferenciar mensaje de renovación vs cuenta nueva al recibir comprobante\n\n- Evaluar stateData.isRenewal para confirmar renovación de cuentas activas en vez de prometer credenciales nuevas.";
        fallbackFiles = ["index.js"];
    } else if (rawOcrText.includes('bancolombia') || rawOcrText.includes('transferencia') || sumLower.includes('pago') || sumLower.includes('comprobante')) {
        fallbackCausa = `Comprobante de transferencia bancaria (${extractedInfo.platform || 'Bancolombia'}${extractedInfo.clientPhone ? `, celular ${extractedInfo.clientPhone}` : ''}) enviado pero el bot no lo validó ni envió respuesta de confirmación/entrega.`;
        fallbackPlan = `1. En gmailService.js y billingService.js, comprobar la sincronización del buzón de alertas bancarias y ampliar la ventana de tolerancia de minutos para transferencias.\n2. En index.js, asegurar que cuando el cliente envía comprobante con mensaje de cortesía ("Listo gracias"), el bot no se quede en espera humana y proceda con la validación del pago.`;
        fallbackCommit = `fix(billing): mejorar detección y validación de transferencias Bancolombia\n\n- Sincronización de alertas y mitigación de bloqueo en espera humana ante comprobantes con texto de cortesía.`;
        fallbackFiles = ["gmailService.js", "billingService.js", "index.js"];
    }

    const fallbackResponse = {
        causaRaiz: fallbackCausa,
        planCodigo: fallbackPlan,
        commitDetallado: fallbackCommit,
        archivosAfectados: fallbackFiles,
        isPreliminary: true
    };

    const buildEngineErrorResponse = (extraReason = '') => {
        const cliErr = getLastCliErrorDetails() || extraReason || '⚠️ No se obtuvo respuesta JSON válida del motor Antigravity CLI (revisar timeout dinámico 120s-300s, formato JSON o cuota de modelo)';
        return {
            resumenEquipo: `No alcancé a terminar la revisión automática en este intento. Reporte detectado: ${fallbackCausa}`,
            solucionEquipo: `Escribe *@continuar* para volver a revisar este caso en detalle.`,
            causaRaiz: `🚨 *[ESTADO DEL MOTOR ANTIGRAVITY CLI]*\n• ${cliErr}\n\n📌 *Contexto preliminar detectado:*\n${fallbackCausa}`,
            planCodigo: `${fallbackPlan}\n\n💡 *Sugerencia:* Escribe *@continuar* para reintentar la inspección focalizada con el CLI.`,
            commitDetallado: fallbackCommit,
            archivosAfectados: fallbackFiles,
            isPreliminary: true
        };
    };

    const generatePromise = async () => {
        let prompt = '';
        const effectiveImgPath = imagePath || (previousTicket && previousTicket.imagePath) || null;
        const speedRule = `
⚡ REGLA CRÍTICA DE BÚSQUEDA Y RAZONAMIENTO EN CÓDIGO (OBLIGATORIO):
1. Haz PRIMERO una búsqueda exacta:
   - En código backend: usa \`grep -n -F "frase_exacta_del_bot" /root/whatbot/index.js /root/whatbot/billingService.js /root/whatbot/totpService.js /root/whatbot/aiService.js\` y luego \`read_file\` solo en ese rango de líneas.
   - Si el reporte es del panel web (sheerit.co / React / Frontend): busca en el código fuente real en \`/root/sheeritpage/src/components/\` (NUNCA en \`/var/www/sheerit.com.co/assets/\`) y reporta en \`archivosAfectados\` la ruta exacta con prefijo \`sheeritpage/src/...\` (ej. \`sheeritpage/src/components/AddSaleForm.tsx\`).
   - En logs de PM2 (si necesitas ver qué pasó con el cliente en tiempo real): haz SIEMPRE búsqueda exacta en el tramo reciente con \`tail -n 30000 /root/.pm2/logs/whatbot-out.log | grep -a -i -C 6 "telefono_o_nombre_o_frase"\` (tarda 0.05s). PROHIBIDO usar \`read_file\` o \`sed\` directo sobre los 4 millones de líneas completas de whatbot-out.log sin \`tail\`.
2. Tómate el tiempo de razonamiento necesario para rastrear la lógica profunda y las líneas exactas del código fuente. En cuanto tengas la causa raíz real y las líneas de código, devuelve inmediatamente el JSON estructurado solicitado.`;

        if (userAdjustment && previousTicket) {
            const imgInstruction = effectiveImgPath && fs.existsSync(path.resolve(__dirname, effectiveImgPath))
                ? `\n- PANTALLAZO DEL TICKET EN DISCO: "${path.resolve(__dirname, effectiveImgPath)}" (Lée la imagen con read_file en tu primer paso).`
                : '';
            const wasGenericPreliminary = previousTicket.isPreliminary || /Discrepancia detectada en|ESTADO DEL MOTOR ANTIGRAVITY CLI/i.test(previousTicket.diagnosis || '');
            prompt = `Actúas como Antigravity CLI (asistente senior de ingeniería de software para el repositorio whatbot en /root/whatbot).
${speedRule}

El usuario solicitó ${wasGenericPreliminary ? 'PROFUNDIZAR Y DIAGNOSTICAR EN EL CÓDIGO REAL' : 'un AJUSTE / CAMBIO a una propuesta técnica previa'}:

CONTEXTO DEL REPORTE ORIGINAL:
- Caso / Mensaje del asesor: "${previousTicket.rawMessage || previousTicket.summary || extractedInfo.summary}"
- Cliente: ${previousTicket.clientPhone || extractedInfo.clientPhone || 'No especificado'} (${previousTicket.clientName || 'N/A'})
- Plataforma: ${previousTicket.platform || extractedInfo.platform || 'Por determinar según reporte'}${imgInstruction}
${!wasGenericPreliminary ? `- Diagnóstico previo: ${previousTicket.diagnosis}\n- Plan previo: ${previousTicket.plan}\n- Archivos previos: ${(previousTicket.files || []).join(', ')}` : '⚠️ NOTA: El diagnóstico previo fue preliminar. Realiza una búsqueda exacta en el código fuente real.'}

INDICACIÓN / INSTRUCCIÓN DEL USUARIO:
"${userAdjustment}"

Notas de auditoría del sistema:
${diagnosticNotes.join('\n') || 'Sin notas adicionales'}

INSTRUCCIONES DE INGENIERÍA OBLIGATORIAS:
1. Haz primero una búsqueda exacta con grep -n en los archivos reales (/root/whatbot: index.js, billingService.js, totpService.js, aiService.js, salesRegistryService.js, availabilityService.js, gmailService.js) o en las últimas 30.000 líneas del log con tail + grep.
2. Especifica exactamente qué variable, función y línea en el código causa el comportamiento y cómo corregirlo.
3. NUNCA inventes carpetas o archivos que no existan en /root/whatbot.
4. Devuelve exclusivamente un JSON válido con esta estructura exacta (incluye SIEMPRE "resumenEquipo" y "solucionEquipo" en lenguaje cotidiano, corto y sin jerga de programación para los asesores, y mantén "causaRaiz" y "planCodigo" técnicos y concisos para desarrollo):
{
  "platform": "Nombre real de la plataforma involucrada (ej: Claude, ChatGPT, Netflix, etc.)",
  "resumenEquipo": "1 o 2 frases cortas y sencillas en español cotidiano explicando QUÉ pasó con el cliente/bot (sin nombres de archivos, variables ni código)",
  "solucionEquipo": "1 o 2 frases cortas y sencillas explicando QUÉ se va a corregir en el comportamiento del bot (y si el equipo debe hacer algo manual con el cliente)",
  "causaRaiz": "Explicación técnica concisa indicando archivo, función y línea exacta que produjo el fallo",
  "planCodigo": "Pasos numerados concisos indicando archivo real, función/bloque y el cambio exacto de código requerido",
  "commitDetallado": "Mensaje de commit en español formato conventional commits con título y viñetas técnicas",
  "archivosAfectados": ["archivo_real1.js", "archivo_real2.js"]
}`;
        } else if (effectiveImgPath) {
            const absoluteImgPath = path.resolve(__dirname, effectiveImgPath);
            prompt = `Actúas como Antigravity CLI (asistente senior de ingeniería de software para el repositorio whatbot en este servidor).
${speedRule}

Un asesor reportó una incidencia técnica enviando una captura de pantalla al grupo de WhatsApp "Errors bot".

EVIDENCIA PRINCIPAL (PANTALLAZO GUARDADO EN DISCO):
- RUTA ABSOLUTA DEL ARCHIVO DE IMAGEN: "${absoluteImgPath}"
- PIE DE FOTO / MENSAJE DEL ASESOR: "${effectiveText || extractedInfo.summary || 'Captura de pantalla de soporte enviada'}"
- CONTEXTO RECIENTE DEL GRUPO:
${recentChatContext || 'Sin contexto previo'}

NOTAS DE AUDITORÍA DEL SISTEMA:
${diagnosticNotes.join('\n') || 'Sin notas adicionales'}

INSTRUCCIONES CLAVE DE INGENIERÍA:
1. Lee el archivo de imagen en "${absoluteImgPath}" usando read_file (1 llamada).
   - Identifica los mensajes del cliente, las respuestas exactas del bot, el nombre/teléfono del cliente y la plataforma REAL del servicio (ej: "Claude", "ChatGPT / GPT", "Netflix", "Amazon", "Disney", etc. NUNCA "WHATSAPP").
2. Haz búsquedas focalizadas y rápidas (con grep -n en el archivo específico del módulo, ej: billingService.js para precios, totpService.js para 2FA, availabilityService.js para stock, index.js para flujos). NO leas logs extensos (máximo tail -n 200 si necesitas verificar la última traza).
3. Devuelve tu respuesta exclusivamente en un JSON estructurado así (sin texto adicional fuera del JSON). Incluye SIEMPRE "resumenEquipo" y "solucionEquipo" en lenguaje muy sencillo y corto para asesores no técnicos, y deja lo técnico conciso en "causaRaiz" y "planCodigo":
{
  "clientName": string | null,
  "clientPhone": string | null,
  "platform": string,
  "problemType": string,
  "summary": "Resumen fiel y breve del caso según la captura (1-2 frases)",
  "resumenEquipo": "1 o 2 frases cortas y sencillas en español cotidiano explicando QUÉ pasó con el cliente/bot (sin nombres de archivos, variables ni términos técnicos)",
  "solucionEquipo": "1 o 2 frases cortas y sencillas explicando QUÉ se va a corregir para que no vuelva a pasar (y si el asesor debe hacer algo manual con el cliente)",
  "causaRaiz": "Explicación técnica concisa de por qué ocurrió el fallo en el código del bot (mencionando archivo, línea y función real)",
  "planCodigo": "Pasos numerados concisos de las modificaciones en código requeridas en los archivos reales del repositorio",
  "commitDetallado": "Título y cuerpo del commit propuesto con viñetas claras explicando los cambios",
  "archivosAfectados": ["billingService.js", "index.js"]
}`;
        } else {
            prompt = `Actúas como Antigravity CLI (asistente senior de ingeniería para el repositorio whatbot en /root/whatbot).
${speedRule}

Un asesor reportó la siguiente incidencia en el grupo de WhatsApp "Errors bot":
- Mensaje / Reporte exacto del asesor: "${effectiveText || extractedInfo.summary || 'Error reportado en chat'}"
- Resumen extraído: ${extractedInfo.summary || effectiveText || 'Error reportado en chat'}
- Cliente: ${extractedInfo.clientPhone || 'No especificado'} (${extractedInfo.clientName || 'N/A'})
- Plataforma detectada: ${extractedInfo.platform || 'Por identificar'}
- Tipo de problema: ${extractedInfo.problemType || 'incidencia'}
- Contexto reciente del chat:
${recentChatContext || 'Sin contexto adicional'}
- Estado actual en sistema:
${diagnosticNotes.join('\n') || 'Sin notas adicionales'}

INSTRUCCIONES DE INGENIERÍA OBLIGATORIAS:
1. Haz búsquedas focalizadas con \`grep -n\` directamente en el módulo especializado (ej: billingService.js/availabilityService.js si es cobro/precios, totpService.js/gmailService.js si son códigos, supportScheduleService.js si son turnos). NO descargues ni proceses logs masivos (máximo tail -n 200).
2. Explica primero en lenguaje cotidiano y corto para el equipo ("resumenEquipo" y "solucionEquipo", sin código ni variables) y luego con precisión técnica concisa para desarrollo ("causaRaiz" y "planCodigo").
3. Devuelve un JSON estrictamente estructurado así:
{
  "platform": "Plataforma real identificada (ej: Claude, ChatGPT, Netflix, General)",
  "resumenEquipo": "1 o 2 frases cortas y sencillas en español cotidiano explicando QUÉ pasó (sin nombres de archivos, variables ni jerga técnica)",
  "solucionEquipo": "1 o 2 frases cortas y sencillas explicando QUÉ se va a corregir en el bot (y si el equipo debe hacer algo manual)",
  "causaRaiz": "Explicación técnica concisa de por qué ocurrió el fallo en el código o estado (mencionando archivo, función y línea real)",
  "planCodigo": "Pasos numerados concisos de las modificaciones en código en los archivos reales para resolverlo de raíz",
  "commitDetallado": "Título y cuerpo del commit propuesto con viñetas claras explicando los cambios y la prevención de regresión",
  "archivosAfectados": ["archivo_real1.js", "archivo_real2.js"]
}`;
        }

        try {
            console.log('[ErrorDiagnostic] 🚀 Invocando Antigravity CLI (agy) para análisis de ingeniería...');
            const rawOutput = await callAgyCli(
                prompt,
                "Eres Antigravity CLI, asistente senior de ingeniería. Haz búsquedas focalizadas con grep -n en los módulos pertinentes, identifica la causa raíz real y devuelve exclusivamente el JSON solicitado sin bloques markdown ni texto extra.",
                previousTicket ? previousTicket.conversationId : null,
                { ticket: previousTicket, isLargeFile: true }
            );
            let parsed = extractJsonFromAgyOutput(rawOutput);
            if (parsed && (parsed.causaRaiz || parsed.diagnosis) && (parsed.planCodigo || parsed.plan)) {
                console.log('[ErrorDiagnostic] ✅ JSON parseado exitosamente de Antigravity CLI:', JSON.stringify({ platform: parsed.platform, clientName: parsed.clientName, summary: parsed.summary }));
                return parsed;
            }
            if (rawOutput) {
                const preview = String(rawOutput).replace(/\s+/g, ' ').slice(0, 220);
                console.warn('[ErrorDiagnostic] ⚠️ CLI respondió pero extractJsonFromAgyOutput no pudo extraer JSON válido. Extracto:', preview);
                return buildEngineErrorResponse('⚠️ El CLI respondió, pero su salida no tuvo el formato JSON esperado (causaRaiz/planCodigo)');
            }
        } catch (agyErr) {
            console.warn('[ErrorDiagnostic] Error invocando Antigravity CLI:', agyErr.message);
            return buildEngineErrorResponse(`❌ Error invocando Antigravity CLI: ${agyErr.message}`);
        }

        return buildEngineErrorResponse();
    };

    const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve(buildEngineErrorResponse('⏱️ Timeout global alcanzado (480s): lectura desbordada de archivos/logs o rotación de modelos sin cerrar respuesta JSON')), 480000));
    try {
        return await Promise.race([generatePromise(), timeoutPromise]);
    } catch (e) {
        return buildEngineErrorResponse(e.message);
    }
}

/**
 * Verifica si un mensaje multimedia corresponde a una imagen válida y no a notas de voz, audios u otros archivos
 */
function isImageMediaMessage(m) {
    if (!m || !m.hasMedia) return false;
    const msgType = (m.type || (m._data && m._data.type) || '').toLowerCase();
    const mime = ((m._data && m._data.mimetype) || m.mimetype || '').toLowerCase();
    if (msgType === 'ptt' || msgType === 'audio' || msgType === 'video' || msgType === 'sticker' || msgType === 'document') {
        return false;
    }
    if (msgType === 'image' || mime.startsWith('image/')) {
        return true;
    }
    return !msgType && !mime;
}

/**
 * Diagnostica un reporte enviado por un asesor en el grupo "errors bot"
 */
async function handleAdvisorErrorReport(message, client, userStates) {
    let effectiveText = (
        message.caption ||
        (message._data && message._data.caption) ||
        (message._data && message._data.comment) ||
        message.body ||
        ''
    ).trim();

    // Si el texto vino vacío en el evento inmediato y el mensaje tiene media o es fromMe,
    // esperar un instante para sincronizar con el chat ya que WhatsApp Web actualiza el caption asíncronamente
    let chat = null;
    try { chat = await message.getChat(); } catch (e) {}

    if (!effectiveText && client && client.pupPage && message.id) {
        try {
            await new Promise(r => setTimeout(r, 800));
            const targetId = message.id._serialized || message.id.id;
            const pupCaption = await client.pupPage.evaluate((id) => {
                try {
                    const m = window.Store && window.Store.Msg ? window.Store.Msg.get(id) : null;
                    if (!m) return '';
                    return (m.caption || m.comment || (m.type !== 'image' && m.type !== 'video' ? m.body : '') || '').trim();
                } catch (e) { return ''; }
            }, targetId);
            if (pupCaption && !pupCaption.startsWith('/9j/') && !pupCaption.startsWith('iVBOR')) {
                effectiveText = pupCaption;
            }
        } catch (e) {}
    }

    if (!effectiveText && chat && chat.fetchMessages) {
        try {
            await new Promise(r => setTimeout(r, 800));
            const recentMsgs = await chat.fetchMessages({ limit: 6 });
            const matchingMsg = recentMsgs.find(m => m.id && (
                m.id._serialized === (message.id && message.id._serialized) || 
                m.id.id === (message.id && message.id.id)
            ));
            if (matchingMsg) {
                effectiveText = (
                    matchingMsg.caption ||
                    (matchingMsg._data && matchingMsg._data.caption) ||
                    (matchingMsg._data && matchingMsg._data.comment) ||
                    matchingMsg.body ||
                    ''
                ).trim();
            }
        } catch (e) {}
    }

    if (!message || (!effectiveText && !message.hasMedia)) return;

    // Deduplicación estricta por ID del mensaje para evitar doble respuesta (message vs message_create)
    const msgId = message.id ? (message.id._serialized || message.id.id) : null;
    if (msgId) {
        if (processedReportMessageIds.has(msgId) || activeReportMessageIds.has(msgId)) {
            console.log(`[ErrorDiagnostic] ⚠️ Mensaje ya procesado o en ejecución concurrente ignorado: ${msgId}`);
            return;
        }
        activeReportMessageIds.add(msgId);
    }

    // Deduplicación por contenido y remitente: previene duplicados cuando WhatsApp despacha dos mensajes contiguos idénticos
    const senderKey = (message.author || message.from || 'unknown').replace(/\D/g, '');
    const textFingerprint = (effectiveText || '').toLowerCase().trim().replace(/\s+/g, ' ');
    if (textFingerprint.length > 8) {
        const reportKey = `${senderKey}:${textFingerprint}`;
        const lastSeen = recentTextReportsCache.get(reportKey);
        if (lastSeen && (Date.now() - lastSeen < 15000)) {
            console.log(`[ErrorDiagnostic] ⚠️ Reporte duplicado en ráfaga (<15s) ignorado para @${senderKey}: "${textFingerprint.slice(0, 40)}..."`);
            if (msgId) activeReportMessageIds.delete(msgId);
            return;
        }
        recentTextReportsCache.set(reportKey, Date.now());
    }

    try {
        const bodyLower = effectiveText.toLowerCase();
        // Evitar bucles recursivos ignorando mensajes autogenerados del bot
        if (
            bodyLower.includes('[diagnóstico') ||
            bodyLower.includes('[revisión de error]') ||
            bodyLower.includes('[revisión preliminar]') ||
            bodyLower.includes('ticket #err-') ||
            bodyLower.includes('ticket: #err-') ||
            bodyLower.includes('#err-') ||
            bodyLower.includes('[agy / cli]') ||
            bodyLower.includes('propuesta de resolución') ||
            bodyLower.includes('[solución aplicada') ||
            bodyLower.includes('[solución implementada') ||
            bodyLower.includes('[propuesta ajustada') ||
            bodyLower.includes('auditoría preliminar') ||
            bodyLower.includes('por favor especifica qué cambio') ||
            bodyLower.includes('reajustando propuesta') ||
            bodyLower.includes('aplicando cambios en código') ||
            bodyLower.includes('error al aplicar solución') ||
            bodyLower.includes('antigravity cli') ||
            bodyLower.includes('reiniciando servicio') ||
            bodyLower.includes('🤖')
        ) {
            return;
        }

        if (!chat) {
            try { chat = await message.getChat(); } catch (e) {}
        }
        const chatName = chat ? (chat.name || '') : '';
        const sender = message.author || message.from;
        const senderPhone = sender.replace('@c.us', '').replace(/\D/g, '');
        const textTrimmed = effectiveText;

        const groupChatId = (message.to && message.to.includes('@g.us')) 
            ? message.to 
            : ((message.from && message.from.includes('@g.us')) 
                ? message.from 
                : (chat ? chat.id._serialized : message.from));

        // 1. FLUJO DE APROBACIÓN CON @commit (o @aceptar) - limpiando caracteres de formato WhatsApp (*, _, ~, `)
        const cleanCommandText = textTrimmed.replace(/^[*_~`\s]+|[*_~`\s]+$/g, '').trim();
        const isCommit = /^@?com+[im]*t+\b/i.test(cleanCommandText) || /^@com+[im]+t*\b/i.test(cleanCommandText) || /^@?acept(ar|o)\b/i.test(cleanCommandText);
        const isContinue = /^@?continuar\b/i.test(cleanCommandText) || /^@?revalidar\b/i.test(cleanCommandText) || /^@?seguir\b/i.test(cleanCommandText);
        const isDiscard = /^@?(deje\s*as[ií]|cancelar|descartar|olvidar|rechazar)\b/i.test(cleanCommandText);
        const isRevert = /^@?(devolver\s*commit|devolver|revert(?:ir)?|deshacer|rollback)\b/i.test(cleanCommandText);
        const isOptionReply = /^@?opci[oó]n\s+[a-z0-9]\b[.!:*_~`\s]*$/i.test(cleanCommandText);
        const changeMatch = cleanCommandText.match(/^@?cambio[*_~`]*[+: ]\s*(.+)/is) || cleanCommandText.match(/^@?cambio\b[*_~`]*(.*)/is);
        const isCommand = isCommit || isContinue || isDiscard || isRevert || isOptionReply || Boolean(changeMatch);

        // Evitar abrir un reporte nuevo vacío cuando un asesor responde únicamente con una selección de opción (ej. "*Opción A*")
        if (isOptionReply && !message.hasMedia) {
            let targetTicketId = null;
            if (message.hasQuotedMsg) {
                try {
                    const quoted = await message.getQuotedMessage();
                    const qText = quoted ? (quoted.caption || quoted.body || '') : '';
                    const qMatch = qText.match(/#?(ERR-[\w-]+)/i);
                    if (qMatch) targetTicketId = qMatch[1].toUpperCase();
                } catch (e) {}
            }
            if (!targetTicketId && fs.existsSync(PENDING_SOLUTIONS_PATH)) {
                try {
                    const pendingList = JSON.parse(fs.readFileSync(PENDING_SOLUTIONS_PATH, 'utf8'));
                    const lastPending = [...pendingList].reverse().find(s => s && s.id && s.status !== 'discarded' && s.status !== 'committed');
                    if (lastPending) targetTicketId = lastPending.id.toUpperCase();
                } catch (e) {}
            }
            const ackText = targetTicketId
                ? `ℹ️ Recibí tu selección *${cleanCommandText}* para el ticket *#${targetTicketId}*. No se abrió un reporte nuevo; para aplicar o ajustar esa propuesta responde citando el ticket con *@aceptar* o *@cambio <detalle>*.`
                : `ℹ️ Recibí tu selección *${cleanCommandText}*, pero no encontré un ticket pendiente asociado. No se abrió un reporte nuevo; por favor cita el mensaje de la propuesta o indica qué caso deseas continuar.`;
            try {
                await message.reply(ackText);
            } catch (e) {
                try { await client.sendMessage(groupChatId, ackText); } catch (_) {}
            }
            if (msgId) activeReportMessageIds.delete(msgId);
            return;
        }

        // Prevenir tickets duplicados cuando un asesor envía captura y texto por separado o mensajes en ráfaga
        if (!isCommand) {
            const lastActiveTime = activeReportSenders.get(senderPhone);
            if (lastActiveTime && (Date.now() - lastActiveTime < 20000)) {
                console.log(`[ErrorDiagnostic] ⚠️ Diagnóstico ya activo o reciente (<20s) para asesor @${senderPhone}. Evitando duplicar ticket.`);
                if (msgId) activeReportMessageIds.delete(msgId);
                return;
            }
            activeReportSenders.set(senderPhone, Date.now());

            // Si es una captura sin texto explicativo, esperar 3.5s a que llegue el mensaje de texto contiguo
            if (message.hasMedia && (!effectiveText || effectiveText.trim().length === 0)) {
                console.log(`[ErrorDiagnostic] ⏳ Captura recibida sin texto de @${senderPhone}. Esperando 3.5s a texto complementario...`);
                await new Promise(r => setTimeout(r, 3500));
                if (chat && chat.fetchMessages) {
                    try {
                        const freshMsgs = await chat.fetchMessages({ limit: 6 });
                        const followUp = [...freshMsgs].reverse().find(m => {
                            if (!m || (m.id && m.id._serialized === message.id._serialized)) return false;
                            const a = (m.author || m.from || '').replace(/\D/g, '');
                            return a === senderPhone && !m.hasMedia && (m.body || '').trim().length > 3;
                        });
                        if (followUp) {
                            effectiveText = followUp.body.trim();
                            const followUpId = followUp.id ? (followUp.id._serialized || followUp.id.id) : null;
                            if (followUpId) processedReportMessageIds.add(followUpId);
                            console.log(`[ErrorDiagnostic] 🔗 Texto complementario fusionado con captura: "${effectiveText}"`);
                        }
                    } catch (e) {}
                }
            }
        }

        if (isCommit) {
            let quotedText = '';
            if (message.hasQuotedMsg) {
                try {
                    const quoted = await message.getQuotedMessage();
                    if (quoted && (quoted.body || quoted.caption)) quotedText = quoted.caption || quoted.body;
                } catch (e) {}
            }

            // Buscar ID de ticket en texto, cita o auto-resolver desde el historial reciente del grupo
            let targetTicketId = null;
            const idMatch = `${textTrimmed} ${quotedText}`.match(/#?(ERR-[\w-]+)/i);
            if (idMatch) {
                targetTicketId = idMatch[1].toUpperCase();
            } else if (chat && chat.fetchMessages) {
                try {
                    const recents = await chat.fetchMessages({ limit: 15 });
                    for (const m of [...recents].reverse()) {
                        const mText = (m.body || '') + ' ' + (m.caption || '');
                        const foundTicket = mText.match(/Ticket #?(ERR-[\w-]+)/i) || mText.match(/#?(ERR-[\w-]+)/i);
                        if (foundTicket) {
                            targetTicketId = foundTicket[1].toUpperCase();
                            console.log(`[ErrorDiagnostic] 🎯 Ticket #${targetTicketId} auto-resuelto desde historial reciente del grupo para @commit`);
                            break;
                        }
                    }
                } catch (e) {}
            }

            const contextText = targetTicketId ? `${targetTicketId} ${textTrimmed} ${quotedText}`.trim() : `${textTrimmed} ${quotedText}`.trim();
            const approvedTicket = approvePendingSolution(contextText, senderPhone);
            if (approvedTicket) {
                // Si el ticket no tenía archivos especificados pero sí un plan técnico, inferirlos del plan o commit
                if (!approvedTicket.files || approvedTicket.files.length === 0) {
                    const combinedText = `${approvedTicket.plan || ''} ${approvedTicket.commitMessage || ''}`;
                    const fileMatches = combinedText.match(/\b[\w.-]+\.(?:js|json|html|css|sh)\b/g);
                    if (fileMatches) {
                        approvedTicket.files = [...new Set(fileMatches.filter(f => !f.startsWith('.') && fs.existsSync(path.join(__dirname, f))))];
                    }
                }

                if ((approvedTicket.isPreliminary && (!approvedTicket.files || approvedTicket.files.length === 0)) || !approvedTicket.plan || (approvedTicket.files && approvedTicket.files.length === 0)) {
                    const notice = `⚠️ *[TICKET EN EVALUACIÓN - SIN PARCHE DE CÓDIGO]* (Ticket #${approvedTicket.id})\n\n` +
                        `Este ticket corresponde a un diagnóstico preliminar u operativo y aún no cuenta con un parche de código generado.\n\n` +
                        `👉 Para indicarle a la IA qué código modificar en el repositorio, escribe:\n` +
                        `*@cambio <indica qué función o archivo modificar>*`;
                    try { await message.reply(notice); } catch (e) {
                        if (client && client.sendMessage) await client.sendMessage(groupChatId, notice).catch(() => {});
                    }
                    return;
                }

                const waitNotice = `⚙️ *[APLICANDO CAMBIOS EN CÓDIGO Y SUBIENDO AL REPOSITORIO...]* (Ticket: #${approvedTicket.id})\n` +
                    `Por favor espera un momento mientras Antigravity CLI aplica las modificaciones, corre validación sintáctica + pruebas de regresión (npm test) y hace git push...`;
                try { await message.reply(waitNotice); } catch (e) {
                    if (client && client.sendMessage) await client.sendMessage(groupChatId, waitNotice).catch(() => {});
                }

                // Ejecutar el parche en código, commit y push usando Antigravity CLI
                let commitResult = null;
                try {
                    commitResult = await executeFixAndCommit(approvedTicket);
                } catch (execErr) {
                    console.error(`[ErrorDiagnostic] ❌ Excepción en executeFixAndCommit:`, execErr.message);
                    commitResult = { success: false, error: execErr.message };
                }

                if (commitResult && commitResult.success) {
                    saveResolvedCase(approvedTicket, commitResult);
                    const filesList = (commitResult.changedFiles && commitResult.changedFiles.length > 0)
                        ? commitResult.changedFiles.map(f => `• ${f}`).join('\n')
                        : '• Repositorio actualizado y verificado';

                    const commitHashDisplay = commitResult.commitHash ? `\`${commitResult.commitHash}\`` : 'OK';
                    const pushNotice = commitResult.pushed ? '✅ Subido exitosamente a `origin/main`' : '⚠️ Commit local creado';
                    const pm2Targets = resolvePm2TargetsForCommit(commitResult.changedFiles || []);
                    const restartFooter = pm2Targets.length > 0
                        ? `🔄 *Activando cambios en vivo...* Reiniciando automáticamente \`${pm2Targets.join(', ')}\` en PM2.`
                        : `✅ *Cambios aplicados sin necesidad de reiniciar PM2.*`;

                    const acceptMsg = `✅ *[SOLUCIÓN IMPLEMENTADA, COMMIT Y PUSH COMPLETADOS]* (Ticket: #${approvedTicket.id})\n\n` +
                        `👤 *Aprobado por:* @${senderPhone}\n` +
                        `🤖 *Motor:* Antigravity CLI (${commitResult.model || GEMINI_MODEL})\n` +
                        `📦 *Commit Hash:* ${commitHashDisplay}\n` +
                        `🚀 *GitHub Remote:* ${pushNotice}\n\n` +
                        `📋 *Caso Resuelto:* ${approvedTicket.summary}\n\n` +
                        `📁 *Archivos Modificados:*\n${filesList}\n\n` +
                        `📝 *Detalle del Commit:*\n\`\`\`\n${approvedTicket.commitMessage}\n\`\`\`\n\n` +
                        `⚡ *¡CÓDIGO LISTO EN PRODUCCIÓN!*\n` +
                        `Los cambios ya se encuentran guardados y subidos al repositorio.\n\n` +
                        `${restartFooter}\n\n` +
                        `🧪 *OBLIGATORIO — VERIFICACIÓN POST-FIX:*\n` +
                        `• Por favor *prueba inmediatamente* el mismo flujo/caso que reportaste (${approvedTicket.summary}).\n` +
                        `• Si el cambio es en el panel web, haz recarga forzada (*Ctrl+Shift+R* / *Cmd+Shift+R*) antes de probar.\n` +
                        `• Confirma aquí en *Errors bot* si quedó funcionando o si sigue fallando (con captura) para no dar por cerrado un error sin validar.`;

                    try {
                        await message.reply(acceptMsg);
                    } catch (e) {
                        if (client && client.sendMessage) await client.sendMessage(groupChatId, acceptMsg).catch(() => {});
                    }
                    if (pm2Targets.length > 0) {
                        schedulePm2Restart(pm2Targets, '@commit');
                    }
                    return;
                } else {
                    updatePendingSolution(approvedTicket.id, { status: 'PENDIENTE_APROBACION' });
                    const errorMsg = `❌ *[ERROR AL APLICAR SOLUCIÓN]* (Ticket: #${approvedTicket.id})\n\n` +
                        `Ocurrió un problema al intentar modificar los archivos o hacer push:\n` +
                        `\`${commitResult.error || 'Error desconocido'}\`\n\n` +
                        `Los cambios anteriores fueron revertidos para proteger la estabilidad del bot.\n` +
                        `Puedes solicitar un enfoque diferente escribiendo *@cambio <nueva indicación>*.`;
                    try {
                        await message.reply(errorMsg);
                    } catch (e) {
                        if (client && client.sendMessage) await client.sendMessage(groupChatId, errorMsg).catch(() => {});
                    }
                    return;
                }
            } else {
                const noTicketMsg = `ℹ️ No encontré ninguna propuesta de solución pendiente de aprobación.\n` +
                    `Si deseas aprobar una específica, responde citando el mensaje del diagnóstico con *@commit*.`;
                try {
                    await message.reply(noTicketMsg);
                } catch (e) {
                    if (client && client.sendMessage) await client.sendMessage(groupChatId, noTicketMsg).catch(() => {});
                }
                return;
            }
        }

        // 2. FLUJO DE DESCARTE / CANCELACIÓN CON @deje asi / @cancelar / @descartar
        if (isDiscard) {
            let quotedText = '';
            if (message.hasQuotedMsg) {
                try {
                    const quoted = await message.getQuotedMessage();
                    if (quoted && (quoted.body || quoted.caption)) quotedText = quoted.caption || quoted.body;
                } catch (e) {}
            }

            let targetTicketId = null;
            const idMatch = `${textTrimmed} ${quotedText}`.match(/#?(ERR-[\w-]+)/i);
            if (idMatch) {
                targetTicketId = idMatch[1].toUpperCase();
            } else if (chat && chat.fetchMessages) {
                try {
                    const recents = await chat.fetchMessages({ limit: 15 });
                    for (const m of [...recents].reverse()) {
                        const mText = (m.body || '') + ' ' + (m.caption || '');
                        const foundTicket = mText.match(/Ticket #?(ERR-[\w-]+)/i) || mText.match(/#?(ERR-[\w-]+)/i);
                        if (foundTicket) {
                            targetTicketId = foundTicket[1].toUpperCase();
                            break;
                        }
                    }
                } catch (e) {}
            }

            const contextText = targetTicketId ? `${targetTicketId} ${textTrimmed} ${quotedText}`.trim() : `${textTrimmed} ${quotedText}`.trim();
            const discarded = discardPendingSolution(contextText, senderPhone);
            if (discarded) {
                const discardMsg = `🛑 *[PROPUESTA DESCARTADA]* (Ticket #${discarded.id})\n\n` +
                    `👤 *Acción por:* @${senderPhone}\n` +
                    `📋 *Caso:* ${discarded.summary || 'Incidencia técnica'}\n\n` +
                    `✨ La propuesta de solución ha sido cancelada sin realizar ninguna modificación en el código ni en el repositorio.`;
                try { await message.reply(discardMsg); } catch (e) {
                    if (client && client.sendMessage) await client.sendMessage(groupChatId, discardMsg).catch(() => {});
                }
                return;
            } else {
                const noTicketMsg = `ℹ️ No encontré ninguna propuesta de solución pendiente de aprobación para descartar.`;
                try { await message.reply(noTicketMsg); } catch (e) {
                    if (client && client.sendMessage) await client.sendMessage(groupChatId, noTicketMsg).catch(() => {});
                }
                return;
            }
        }

        // 3. FLUJO DE REVERSIÓN DE COMMIT CON @devolver commit / @revert
        if (isRevert) {
            const waitMsg = `⏪ *[REVIRTIENDO ÚLTIMO COMMIT EN REPOSITORIO...]*\n` +
                `Por favor espera un momento mientras se revierte el último commit y se sincroniza con GitHub...`;
            try { await message.reply(waitMsg); } catch (e) {
                if (client && client.sendMessage) await client.sendMessage(groupChatId, waitMsg).catch(() => {});
            }

            const revResult = await revertLastCommit(senderPhone);
            if (revResult && revResult.success) {
                const pushStr = revResult.pushed ? '✅ Sincronizado exitosamente con `origin/main`' : '⚠️ Revert local creado';
                const successMsg = `⏪ *[COMMIT REVERTIDO CON ÉXITO]*\n\n` +
                    `👤 *Revertido por:* @${senderPhone}\n` +
                    `📦 *Commit Deshecho:* \`${revResult.revertedHash}\`\n` +
                    `📝 *Detalle:* ${revResult.revertedSubject || 'Cambio anterior'}\n` +
                    `🆕 *Nuevo Hash de Control:* \`${revResult.newHash}\`\n` +
                    `🚀 *GitHub Remote:* ${pushStr}\n\n` +
                    `⚡ *El código anterior ha sido restaurado.*\n\n` +
                    `🔄 *Activando reversión en vivo...* Reiniciando automáticamente \`sheerit-api, whatbot\` en PM2.`;
                try { await message.reply(successMsg); } catch (e) {
                    if (client && client.sendMessage) await client.sendMessage(groupChatId, successMsg).catch(() => {});
                }
                schedulePm2Restart(['sheerit-api', 'whatbot'], '@revert');
                return;
            } else {
                const errMsg = `❌ *[ERROR AL REVERTIR COMMIT]*\n\n` +
                    `No se pudo revertir automáticamente el último commit:\n` +
                    `\`${revResult.error || 'Conflicto de fusión o sin commits nuevos'}\``;
                try { await message.reply(errMsg); } catch (e) {
                    if (client && client.sendMessage) await client.sendMessage(groupChatId, errMsg).catch(() => {});
                }
                return;
            }
        }

        // 2. FLUJO DE AJUSTE CON @cambio <solucion> O REVALIDACIÓN CON @continuar
        if (changeMatch || isContinue) {
            const userInstruction = isContinue 
                ? 'Profundizar y revalidar exhaustivamente el mensaje y contexto de la incidencia para generar una solución de código concreta y definitiva en los archivos del bot.' 
                : (changeMatch[1] ? changeMatch[1].trim() : '');
            if (!userInstruction && !isContinue) {
                const hintMsg = `⚠️ Por favor especifica qué cambio o solución deseas. Ejemplo:\n` +
                    `*@cambio validar contra las alertas de Gmail de Bancolombia y no contra Excel*\n` +
                    `O escribe *@continuar* para que profundice y revalide la solución en el código.`;
                try { await message.reply(hintMsg); } catch (e) {
                    if (client && client.sendMessage) await client.sendMessage(groupChatId, hintMsg).catch(() => {});
                }
                return;
            }

            let quotedText = '';
            if (message.hasQuotedMsg) {
                try {
                    const quoted = await message.getQuotedMessage();
                    if (quoted && (quoted.body || quoted.caption)) quotedText = quoted.caption || quoted.body;
                } catch (e) {}
            }

            // Buscar ID de ticket en texto, cita o auto-resolver desde el historial reciente del grupo
            let targetTicketId = null;
            const idMatch = `${textTrimmed} ${quotedText}`.match(/#?(ERR-[\w-]+)/i);
            if (idMatch) {
                targetTicketId = idMatch[1].toUpperCase();
            } else if (chat && chat.fetchMessages) {
                try {
                    const recents = await chat.fetchMessages({ limit: 15 });
                    for (const m of [...recents].reverse()) {
                        const mText = (m.body || '') + ' ' + (m.caption || '');
                        const foundTicket = mText.match(/Ticket #?(ERR-[\w-]+)/i) || mText.match(/#?(ERR-[\w-]+)/i);
                        if (foundTicket) {
                            targetTicketId = foundTicket[1].toUpperCase();
                            console.log(`[ErrorDiagnostic] 🎯 Ticket #${targetTicketId} auto-resuelto desde historial reciente del grupo para @continuar/@cambio`);
                            break;
                        }
                    }
                } catch (e) {}
            }

            const contextText = targetTicketId ? `${targetTicketId} ${textTrimmed} ${quotedText}`.trim() : `${textTrimmed} ${quotedText}`.trim();
            const pendingTicket = getLatestPendingSolution(contextText);
            if (!pendingTicket) {
                const noTicketMsg = `ℹ️ No encontré ninguna propuesta pendiente para modificar o revalidar.\n` +
                    `Por favor responde citando el mensaje del ticket de diagnóstico que deseas cambiar escribiendo *@cambio <tu indicación>* o *@continuar*.`;
                try { await message.reply(noTicketMsg); } catch (e) {
                    if (client && client.sendMessage) await client.sendMessage(groupChatId, noTicketMsg).catch(() => {});
                }
                return;
            }

            const adjustingNotice = isContinue
                ? `🔄 *[REVALIDANDO Y PROFUNDIZANDO SOLUCIÓN EN CÓDIGO]* (Ticket #${pendingTicket.id})...\n` +
                  `Reexaminando contexto e inspeccionando lógica interna con Antigravity CLI...`
                : `⏳ *[REAJUSTANDO PROPUESTA SEGÚN TU INDICACIÓN]* (Ticket #${pendingTicket.id})...\n` +
                  `Analizando: "${userInstruction}"`;
            try { await message.reply(adjustingNotice); } catch (e) {
                if (client && client.sendMessage) await client.sendMessage(groupChatId, adjustingNotice).catch(() => {});
            }

            // Generar nueva propuesta incorporando la instrucción del usuario
            const diagnosticContext = isContinue
                ? [
                    `⚠️ Solicitud de revalidación del usuario: continuar y generar de inmediato el plan de código concreto y definitivo.`,
                    `Problema a solucionar: "${pendingTicket.rawMessage || pendingTicket.summary || userInstruction}"`,
                    `Foco: Analiza directamente la lógica en los módulos pertinentes (ej: billingService.js, availabilityService.js, etc.) sin procesar logs masivos.`
                  ]
                : [`⚠️ Solicitud de cambio del usuario: "${userInstruction}"`, `Diagnóstico previo: ${pendingTicket.diagnosis}`];

            const updatedCliSolution = await generateCliPlanAndCommit(
                { summary: pendingTicket.summary, clientPhone: pendingTicket.clientPhone, platform: pendingTicket.platform, problemType: 'ajuste_usuario' },
                diagnosticContext,
                userInstruction,
                pendingTicket,
                pendingTicket.imagePath || null,
                pendingTicket.rawMessage || pendingTicket.summary || ''
            );

            // Extraer archivos afectados garantizados a partir de la respuesta o del contenido del plan
            let targetFiles = Array.isArray(updatedCliSolution.archivosAfectados) ? updatedCliSolution.archivosAfectados : [];
            if (targetFiles.length === 0) {
                const combinedText = `${updatedCliSolution.planCodigo || ''} ${updatedCliSolution.commitDetallado || ''}`;
                const fileMatches = combinedText.match(/\b[\w.-]+\.(?:js|json|html|css|sh)\b/g);
                if (fileMatches) {
                    targetFiles = [...new Set(fileMatches.filter(f => !f.startsWith('.') && fs.existsSync(path.join(__dirname, f))))];
                }
            }
            if (targetFiles.length === 0 && Array.isArray(pendingTicket.files) && pendingTicket.files.length > 0) {
                targetFiles = pendingTicket.files;
            }

            updatePendingSolution(pendingTicket.id, {
                diagnosis: updatedCliSolution.causaRaiz,
                plan: updatedCliSolution.planCodigo,
                commitMessage: updatedCliSolution.commitDetallado,
                files: targetFiles,
                conversationId: updatedCliSolution.conversationId || pendingTicket.conversationId || null,
                isPreliminary: false
            });

            const adjResumen = updatedCliSolution.resumenEquipo || pendingTicket.summary || '';
            const adjSolucion = updatedCliSolution.solucionEquipo || '';
            const adjFilesStr = targetFiles.length > 0 ? targetFiles.join(', ') : 'Por confirmar';

            let adjustedMsg = `🛠️ *[PROPUESTA AJUSTADA]* (Ticket #${pendingTicket.id})\n\n`;
            adjustedMsg += `✏️ *Ajuste:* "${userInstruction}"\n`;
            if (adjResumen) adjustedMsg += `📌 *¿Qué pasó?* ${adjResumen}\n`;
            if (adjSolucion) adjustedMsg += `✅ *¿Qué vamos a corregir?* ${adjSolucion}\n`;

            adjustedMsg += `\n────────────────────\n`;
            adjustedMsg += `🔧 *Detalle técnico (para desarrollo):*\n`;
            adjustedMsg += `• *Archivos:* ${adjFilesStr}\n`;
            adjustedMsg += `• *Causa:* ${updatedCliSolution.causaRaiz}\n`;
            adjustedMsg += `• *Plan:*\n${updatedCliSolution.planCodigo}\n`;
            if (updatedCliSolution.commitDetallado) {
                const commitTitleLine = updatedCliSolution.commitDetallado.split('\n')[0].trim();
                adjustedMsg += `• *Commit:* \`${commitTitleLine}\`\n`;
            }
            adjustedMsg += `\n👉 *@aceptar* (o *@commit*) para aplicar el arreglo\n`;
            adjustedMsg += `✏️ *@cambio <ajuste>* | 🛑 *@deje asi* | 🔄 *@continuar* | ⏪ *@devolver commit*`;

            try {
                await message.reply(adjustedMsg);
            } catch (e) {
                if (client && client.sendMessage) await client.sendMessage(groupChatId, adjustedMsg).catch(() => {});
            }
            return;
        }

        console.log(`[ErrorDiagnostic] 🚨 Procesando reporte de asesor en grupo: "${chatName}" (de @${senderPhone})`);

        let extractedInfo = {
            hasMedia: message.hasMedia,
            textBody: effectiveText,
            clientPhone: null,
            clientName: null,
            platform: null,
            problemType: null,
            rawOcr: null
        };

        // 3. Buscar si citó un mensaje con imagen (excluyendo notas de voz, audios u otros archivos)
        let targetMediaMsg = isImageMediaMessage(message) ? message : null;
        let quotedContextText = '';
        if (message.hasQuotedMsg) {
            try {
                const quoted = await message.getQuotedMessage();
                if (quoted) {
                    quotedContextText = (quoted.caption || (quoted._data && quoted._data.caption) || quoted.body || '').trim();
                    if (!targetMediaMsg && isImageMediaMessage(quoted)) {
                        targetMediaMsg = quoted;
                    }
                }
            } catch (e) {}
        }

        // Si effectiveText estaba vacío pero targetMediaMsg o quoted tienen texto, incorporarlo
        if (!effectiveText) {
            if (targetMediaMsg) {
                effectiveText = (targetMediaMsg.caption || (targetMediaMsg._data && targetMediaMsg._data.caption) || (targetMediaMsg._data && targetMediaMsg._data.comment) || targetMediaMsg.body || '').trim();
            }
            if (!effectiveText && quotedContextText) {
                effectiveText = quotedContextText;
            }
        } else if (quotedContextText && !effectiveText.includes(quotedContextText)) {
            effectiveText = `${effectiveText} (citando: "${quotedContextText.slice(0, 90)}")`;
        }

        extractedInfo.textBody = effectiveText;

        // 4. Si no citó imagen, buscar en los mensajes recientes del grupo (hasta 20 mensajes atrás en las últimas 24 horas)
        // REGLA CRÍTICA: Filtrar y excluir TODOS los mensajes generados por el bot para romper cualquier bucle de retroalimentación
        let recentChatContext = '';
        if (chat && chat.fetchMessages) {
            try {
                const recents = await chat.fetchMessages({ limit: 20 });
                const validRecents = recents.filter(m => {
                    if (!m) return false;
                    if (Math.abs(message.timestamp - m.timestamp) > 86400) return false;
                    if (m.fromMe) return false;
                    const b = ((m.body || '') + ' ' + (m.caption || '')).toLowerCase();
                    if (b.includes('ticket #err') || b.includes('ticket: #err') || b.includes('[auditoría') || b.includes('diagnóstico técnico:') || b.includes('la auditoría preliminar') || b.includes('🤖')) {
                        return false;
                    }
                    return true;
                });
                const lastProposalMsg = [...recents].reverse().find(m => {
                    if (!m) return false;
                    if (Math.abs(message.timestamp - m.timestamp) > 86400) return false;
                    const raw = (m.caption || (m._data && m._data.caption) || m.body || '');
                    const b = raw.toLowerCase();
                    return b.includes('ticket #err') || b.includes('ticket: #err') || /opci[oó]n\s+[ab]\b/i.test(raw);
                });
                if (!targetMediaMsg) {
                    // Buscar únicamente la imagen más reciente enviada por un asesor humano en el chat (excluyendo audios/ptt)
                    const mediaMsg = [...validRecents].reverse().find(m => isImageMediaMessage(m));
                    if (mediaMsg) targetMediaMsg = mediaMsg;
                }
                recentChatContext = validRecents.slice(-6).map(m => `[${m.author || m.from}]: ${(m.caption || (m._data && m._data.caption) || m.body || (isImageMediaMessage(m) ? '[Captura/Imagen adjunta]' : (m.hasMedia ? '[Audio/Archivo adjunto]' : '')))}`).join('\n');
                if (lastProposalMsg) {
                    const proposalSummary = (lastProposalMsg.caption || (lastProposalMsg._data && lastProposalMsg._data.caption) || lastProposalMsg.body || '').replace(/\s+/g, ' ').trim().slice(0, 220);
                    if (proposalSummary) {
                        recentChatContext = recentChatContext
                            ? `${recentChatContext}\n[Última propuesta/ticket pendiente]: ${proposalSummary}`
                            : `[Última propuesta/ticket pendiente]: ${proposalSummary}`;
                    }
                }
            } catch (e) {}
        }

        // 5. Si el reporte contiene o está asociado a una imagen (captura de WhatsApp, comprobante, etc.)
        let ocrSuccess = false;
        let imageDiskPath = null;
        let fullImageDiskPath = null;

        if (targetMediaMsg && isImageMediaMessage(targetMediaMsg)) {
            console.log(`[ErrorDiagnostic] 📥 Intentando descargar imagen del reporte (${targetMediaMsg.id ? targetMediaMsg.id._serialized : 'media'})...`);
            let nonImageMediaDetected = false;

            // 0. Intento instantáneo: Descifrado criptográfico nativo de WhatsApp (inmune a errores de navegador)
            try {
                const { downloadMediaDirect } = require('./mediaDecryptService');
                const directMedia = await downloadMediaDirect(targetMediaMsg);
                if (directMedia && directMedia.data) {
                    const directMime = (directMedia.mimetype || '').toLowerCase();
                    if (directMime.startsWith('image/')) {
                        const errorsDir = path.join(__dirname, 'uploads', 'errors');
                        if (!fs.existsSync(errorsDir)) fs.mkdirSync(errorsDir, { recursive: true });
                        const ext = directMime.includes('png') ? 'png' : 'jpg';
                        const filename = `error_${Date.now()}_${Math.random().toString(36).substring(7)}.${ext}`;
                        const fullPath = path.join(errorsDir, filename);
                        fs.writeFileSync(fullPath, Buffer.from(directMedia.data, 'base64'));
                        imageDiskPath = path.relative(__dirname, fullPath);
                        fullImageDiskPath = fullPath;
                        console.log(`[ErrorDiagnostic] 📸 Captura descargada y descifrada con éxito vía nativo en: ${fullPath} (${Math.round(directMedia.data.length / 1024)} KB)`);
                    } else {
                        nonImageMediaDetected = true;
                        console.warn(`[ErrorDiagnostic] ⚠️ Archivo multimedia ignorado por no ser imagen (mimetype: ${directMedia.mimetype || 'desconocido'}).`);
                    }
                }
            } catch (dirErr) {
                console.warn('[ErrorDiagnostic] Falló intento directo nativo:', dirErr.message);
            }

            if (!imageDiskPath && !nonImageMediaDetected) {
                for (let attempt = 1; attempt <= 3; attempt++) {
                    try {
                        // 1. Intento estándar de whatsapp-web.js
                        let media = await Promise.race([
                            targetMediaMsg.downloadMedia(),
                            new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout descarga media 25s')), 25000))
                        ]);

                    // 2. Si vino vacío, intentar con Puppeteer forzando la descarga y esperando RESOLVED
                    if ((!media || !media.data) && client && client.pupPage) {
                        try {
                            const targetId = targetMediaMsg.id ? (targetMediaMsg.id._serialized || targetMediaMsg.id.id) : null;
                            if (targetId) {
                                media = await client.pupPage.evaluate(async (id) => {
                                    const m = window.Store.Msg.get(id) || (await window.Store.Msg.getMessagesById([id]))?.messages?.[0];
                                    if (!m) return null;
                                    if (m.mediaData && m.mediaData.mediaStage !== 'RESOLVED') {
                                        try {
                                            if (typeof m.downloadMedia === 'function') {
                                                m.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1 });
                                            }
                                        } catch (err) {}
                                    }
                                    for (let i = 0; i < 16; i++) {
                                        if (m.mediaData && m.mediaData.mediaStage === 'RESOLVED') break;
                                        await new Promise(r => setTimeout(r, 500));
                                    }
                                    try {
                                        const decrypted = await window.Store.DownloadManager.downloadAndMaybeDecrypt({
                                            directPath: m.directPath,
                                            encFilehash: m.encFilehash,
                                            filehash: m.filehash,
                                            mediaKey: m.mediaKey,
                                            mediaKeyTimestamp: m.mediaKeyTimestamp,
                                            type: m.type,
                                            signal: (new AbortController()).signal
                                        });
                                        if (decrypted) {
                                            return {
                                                data: window.WWebJS.arrayBufferToBase64(decrypted),
                                                mimetype: m.mimetype,
                                                filename: m.filename
                                            };
                                        }
                                    } catch (e) {
                                        return null;
                                    }
                                    return null;
                                }, targetId);
                            }
                        } catch (pupErr) {
                            console.warn('[ErrorDiagnostic] Error en Puppeteer download:', pupErr.message);
                        }
                    }

                    // 3. Si sigue vacío, re-sincronizar el mensaje consultándolo fresco desde el chat
                    if ((!media || !media.data) && chat && chat.fetchMessages) {
                        try {
                            const recents = await chat.fetchMessages({ limit: 6 });
                            const fresh = recents.find(m => m.id && targetMediaMsg.id && (
                                m.id._serialized === targetMediaMsg.id._serialized ||
                                m.id.id === targetMediaMsg.id.id
                            )) || recents.slice().reverse().find(m => isImageMediaMessage(m));
                            if (fresh && isImageMediaMessage(fresh) && fresh !== targetMediaMsg) {
                                targetMediaMsg = fresh;
                                media = await targetMediaMsg.downloadMedia();
                            }
                        } catch (refErr) {}
                    }

                    if (media && media.data) {
                        const mediaMime = (media.mimetype || '').toLowerCase();
                        if (!mediaMime.startsWith('image/')) {
                            console.warn(`[ErrorDiagnostic] ⚠️ Media descargado ignorado por no ser imagen (mimetype: ${media.mimetype || 'desconocido'}).`);
                            break;
                        }
                        const errorsDir = path.join(__dirname, 'uploads', 'errors');
                        if (!fs.existsSync(errorsDir)) fs.mkdirSync(errorsDir, { recursive: true });
                        const ext = mediaMime.includes('png') ? 'png' : 'jpg';
                        const filename = `error_${Date.now()}_${Math.random().toString(36).substring(7)}.${ext}`;
                        const fullPath = path.join(errorsDir, filename);
                        fs.writeFileSync(fullPath, Buffer.from(media.data, 'base64'));
                        imageDiskPath = path.relative(__dirname, fullPath);
                        fullImageDiskPath = fullPath;
                        console.log(`[ErrorDiagnostic] 📸 Captura de pantalla guardada exitosamente en: ${fullPath} (${Math.round(media.data.length / 1024)} KB)`);
                        break;
                    } else {
                        console.warn(`[ErrorDiagnostic] Intento ${attempt}: downloadMedia devolvió vacío.`);
                    }
                } catch (dErr) {
                    console.warn(`[ErrorDiagnostic] Intento ${attempt} descargando imagen falló:`, dErr.message);
                }
                await new Promise(r => setTimeout(r, 1500));
            }
        }
    }

        // Si el asesor envió solo una imagen y NO se pudo descargar en disco, AVISAR de forma honesta en vez de inventar
        if (!imageDiskPath && !effectiveText) {
            console.warn('[ErrorDiagnostic] ⚠️ No se pudo descargar la captura de pantalla y no hay texto explicativo. Abortando para evitar alucinación.');
            const retryNotice = `⚠️ *[NO SE PUDO LEER LA CAPTURA EN ESTE INTENTO]*\n\n` +
                `WhatsApp Web no completó la descarga del archivo multimedia en el servidor.\n\n` +
                `👉 Por favor reenvía el pantallazo o escribe una breve descripción del error (ej: _"El bot no entrega el código 2FA de GPT"_).`;
            try {
                await message.reply(retryNotice);
            } catch (err) {
                if (client && client.sendMessage) await client.sendMessage(groupChatId, retryNotice).catch(() => {});
            }
            return;
        }

        // Si tenemos texto del asesor (como mensaje directo o pie de foto), asignarlo siempre para contexto de Antigravity CLI
        if (effectiveText && (!extractedInfo.summary || !extractedInfo.problemType)) {
            extractedInfo.summary = effectiveText;
            const phoneMatch = effectiveText.match(/(\b57\d{10}\b|\b3\d{9}\b)/);
            if (phoneMatch) {
                extractedInfo.clientPhone = phoneMatch[1];
            }
        }

        // 6. Normalizar teléfono si se detectó
        let cleanPhone = extractedInfo.clientPhone ? extractedInfo.clientPhone.replace(/\D/g, '') : null;
        if (cleanPhone && cleanPhone.length > 10 && cleanPhone.startsWith('57')) {
            cleanPhone = cleanPhone.slice(-10);
        }

        // =========================================================================
        // 6.1 Detección de Casos Ya Resueltos en Commits (Evitar Trabajo Duplicado)
        // =========================================================================
        const existingResolved = findExistingResolvedCase(extractedInfo, effectiveText);
        if (existingResolved) {
            const botStartTime = Date.now() - (process.uptime() * 1000);
            const resolvedTime = new Date(existingResolved.resolvedAt).getTime();
            // Si el commit se generó después de que este proceso de Node inició, requiere reinicio
            const needsRestart = !isNaN(resolvedTime) && (resolvedTime > botStartTime);

            console.log(`[ErrorDiagnostic] ⚡ Caso ya resuelto detectado (#${existingResolved.id}, commit ${existingResolved.commitHash}). Requiere restart: ${needsRestart}`);

            if (needsRestart) {
                const restartNotice = `ℹ️ *[CASO YA SOLUCIONADO EN REPOSITORIO - PENDIENTE REINICIO]* (Ticket #${existingResolved.id})\n\n` +
                    `📅 *Fecha de solución:* ${existingResolved.resolvedAtHuman || 'Reciente'}\n` +
                    `👤 *Cliente:* ${existingResolved.clientName || 'Identificado'} ${existingResolved.clientPhone ? `(+57 ${existingResolved.clientPhone})` : ''}\n` +
                    `📺 *Plataforma:* ${existingResolved.platform || 'General'}\n` +
                    `📦 *Commit en GitHub:* \`${existingResolved.commitHash}\`\n\n` +
                    `📋 *Caso previo solucionado:*\n${existingResolved.summary}\n\n` +
                    (existingResolved.rawMessage ? `💬 *Mensaje/Reporte registrado:*\n"${existingResolved.rawMessage.length > 120 ? existingResolved.rawMessage.slice(0, 120) + '...' : existingResolved.rawMessage}"\n\n` : '') +
                    `⚡ *Este caso ya fue corregido en el código.* No es necesario generar otro commit ni crear un nuevo reporte.\n\n` +
                    `🔄 *Para activar los cambios en el servidor:* Solo escribe *@restart* y el bot se reiniciará con el parche en vivo.`;

                try {
                    await message.reply(restartNotice);
                } catch (repErr) {
                    if (client && client.sendMessage) {
                        await client.sendMessage(groupChatId, restartNotice).catch(() => {});
                    }
                }
                return;
            } else {
                const activeNotice = `✅ *[CASO YA RESUELTO Y ACTIVO EN EL SERVIDOR]* (Ticket #${existingResolved.id})\n\n` +
                    `📅 *Solucionado el:* ${existingResolved.resolvedAtHuman || 'Reciente'} en el commit \`${existingResolved.commitHash}\`\n` +
                    `👤 *Cliente:* ${existingResolved.clientName || 'Identificado'} ${existingResolved.clientPhone ? `(+57 ${existingResolved.clientPhone})` : ''}\n` +
                    `📺 *Plataforma:* ${existingResolved.platform || 'General'}\n\n` +
                    `📋 *Caso:* ${existingResolved.summary}\n` +
                    `📝 *Solución aplicada en código:*\n${existingResolved.plan || existingResolved.diagnosis || 'Validaciones y flujos ajustados'}\n\n` +
                    `ℹ️ Esta corrección ya se encuentra activa en caliente en el servidor.\n` +
                    `👉 Si consideras que persiste un fallo diferente, escribe: *@cambio <indica el detalle>*`;

                try {
                    await message.reply(activeNotice);
                } catch (repErr) {
                    if (client && client.sendMessage) {
                        await client.sendMessage(groupChatId, activeNotice).catch(() => {});
                    }
                }
                return;
            }
        }

        // 7. Cruzar datos con el sistema en tiempo real
        let accountsFound = [];
        let stockAvailable = null;
        let diagnosticNotes = [];
        try {
            const { buildComplexCaseContext, formatComplexCaseContextForPrompt } = require('./services/complexCaseContextService');
            const targetPhone = extractedInfo.clientPhone || '';
            if (targetPhone && String(targetPhone).replace(/\D/g, '').length >= 7) {
                const autoCtx = await buildComplexCaseContext({ phone: targetPhone, limitMessages: 12 });
                const formattedAutoCtx = formatComplexCaseContextForPrompt(autoCtx);
                if (formattedAutoCtx) {
                    diagnosticNotes.push(`--- CONTEXTO AUTOMÁTICO BD + CHAT ---\n${formattedAutoCtx}\n--- FIN CONTEXTO AUTOMÁTICO ---`);
                }
            }
        } catch (autoCtxErr) {
            console.warn('[ErrorDiagnostic] No se pudo armar contexto automático BD/chat:', autoCtxErr.message);
        }
        let catalogPlatform = null;

        const INVALID_PLATFORMS = ['WHATSAPP', 'GENERAL', 'BOT', 'SOPORTE', 'CHAT', 'DESCONOCIDO', 'N/A'];
        const isPlatValid = extractedInfo.platform && !INVALID_PLATFORMS.includes(extractedInfo.platform.toUpperCase().trim());
        const platUpper = (extractedInfo.platform || 'servicio').toUpperCase();

        // 7.1 Auditoría de Catálogo Web vs Excel Online SOLO para plataformas comerciales de venta reales
        if (isPlatValid) {
            const { getPlatformsFromDb } = require('./platformsDbService');
            try {
                stockAvailable = await checkSpreadsheetStock(extractedInfo.platform);
            } catch (e) {}

            try {
                const platforms = await getPlatformsFromDb();
                const cleanTarget = extractedInfo.platform.toLowerCase().replace(/[^a-z0-9]/g, '');
                catalogPlatform = platforms.find(p => {
                    const cleanP = (p.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                    return cleanP.includes(cleanTarget) || cleanTarget.includes(cleanP);
                });
            } catch (e) {}

            if (catalogPlatform) {
                diagnosticNotes.push(`🌐 *Página Web (sheerit.co):* *${catalogPlatform.name}* está publicado y activo para venta ($${Number(catalogPlatform.price || 0).toLocaleString('es-CO')}/mes).`);
            }
            if (stockAvailable !== null) {
                if (stockAvailable) {
                    diagnosticNotes.push(`📄 *Excel Online:* Hay cupos libres registrados en el inventario.`);
                } else {
                    diagnosticNotes.push(`📄 *Excel Online:* ⚠️ 0 cupos libres encontrados en la hoja para *${platUpper}*.`);
                }
            }
            if (catalogPlatform && stockAvailable === false) {
                diagnosticNotes.push(`🚨 *Discrepancia detectada:* El catálogo web permite comprar *${platUpper}* aunque el inventario de Excel no tiene cupos.`);
                diagnosticNotes.push(`⚡ *Acción operativa recomendada:* Puedes pausar temporalmente este servicio en la web escribiendo: *@bot pausar ${extractedInfo.platform.toLowerCase()}*`);
            }
        }

        // 7.2 Auditoría de Cliente y Cola de Turnos
        if (cleanPhone) {
            try {
                accountsFound = await getAccountsByPhone(cleanPhone, extractedInfo.clientName, true);
                if (accountsFound.length > 0) {
                    const acc = accountsFound[0];
                    diagnosticNotes.push(`👤 *Cuentas registradas para +57 ${cleanPhone}:* ${acc.Streaming} (${acc.correo || 'sin correo'})\n• Fecha cliente (deben): *${acc.deben || 'N/A'}*\n• Vencimiento proveedor: *${acc.vencimiento || 'N/A'}*`);
                }
            } catch (e) {}

            if (global.supportQueue && Array.isArray(global.supportQueue)) {
                const queueIdx = global.supportQueue.findIndex(id => id.includes(cleanPhone));
                if (queueIdx !== -1) {
                    diagnosticNotes.push(`📌 *Turno en cola en memoria:* #${queueIdx + 1} de ${global.supportQueue.length} turnos registrados en caché.`);
                }
            }

            try {
                const { getRecentTracesForPhone, formatTracesForErrorsBot } = require('./pipeline/decisionTraceService');
                const traces = getRecentTracesForPhone(cleanPhone, 3);
                if (traces && traces.length > 0) {
                    diagnosticNotes.push(formatTracesForErrorsBot(traces));
                }
            } catch (traceErr) {}
        }

        if (extractedInfo.problemType === 'no_entrega_credenciales' || /no entrega|cupos|asignación manual/i.test(extractedInfo.summary || '')) {
            if (stockAvailable === false && !diagnosticNotes.some(n => n.includes('0 cupos libres'))) {
                diagnosticNotes.push(`⚠️ No se encontraron cupos libres en Excel para *${platUpper}*. Requiere que un administrador cree o agregue una cuenta en la hoja.`);
            }
        } else if (extractedInfo.problemType === 'vencimiento_error' || /vencimiento|deben|renov/i.test(extractedInfo.summary || '')) {
            if (accountsFound.length > 0 && !diagnosticNotes.some(n => n.includes('Cuentas registradas'))) {
                const acc = accountsFound[0];
                diagnosticNotes.push(`📅 Cuenta registrada: ${acc.Streaming} (${acc.correo || 'sin correo'})\n• Fecha cliente (deben): *${acc.deben || 'N/A'}*\n• Fecha proveedor (vencimiento interno): *${acc.vencimiento || 'N/A'}*`);
            }
        } else if (extractedInfo.problemType === 'clave_incorrecta' || /contraseña|clave|incorrecta|anterior/i.test(extractedInfo.summary || '') || /contraseña|clave|anterior/i.test(effectiveText)) {
            if (accountsFound.length > 0 && !diagnosticNotes.some(n => n.includes('Cuenta en caché'))) {
                const acc = accountsFound[0];
                diagnosticNotes.push(`🔑 Cuenta en caché: ${acc.Streaming} (${acc.correo || 'N/A'})\n• Clave registrada: *${acc.contraseña || acc.clave || 'N/A'}*\n• Vencimiento: *${acc.vencimiento || 'N/A'}*`);
            }
        }

        // 8. Generar Plan de Solución CLI y Commit Detallado con Antigravity CLI (agy)
        const ticketId = `ERR-${Date.now().toString().slice(-6)}`;
        try {
            if (message && typeof message.react === 'function') {
                await message.react('🔍').catch(() => {});
            }
        } catch (e) {}
        const cliSolution = await generateCliPlanAndCommit(extractedInfo, diagnosticNotes, null, null, fullImageDiskPath || imageDiskPath, effectiveText, recentChatContext);

        if (cliSolution.platform && cliSolution.platform.toUpperCase() !== 'WHATSAPP') {
            extractedInfo.platform = cliSolution.platform;
        }
        if (cliSolution.clientName && !extractedInfo.clientName) {
            extractedInfo.clientName = cliSolution.clientName;
        }
        if (cliSolution.clientPhone && !extractedInfo.clientPhone) {
            extractedInfo.clientPhone = cliSolution.clientPhone;
            cleanPhone = cliSolution.clientPhone.replace(/\D/g, '').slice(-10);
        }
        if (cliSolution && cliSolution.summary && (!extractedInfo.summary || extractedInfo.summary.toLowerCase().includes('no enviado') || extractedInfo.summary.toLowerCase().includes('no especificado'))) {
            extractedInfo.summary = cliSolution.summary;
        }

        // Si AGY no logró formular ninguna causa ni plan
        if (!cliSolution || (!cliSolution.causaRaiz && !cliSolution.planCodigo)) {
            let responseMsg = `⚠️ *[DIAGNÓSTICO NO CONCLUYENTE]* (Ticket #${ticketId})\n\n`;
            const reportedText = effectiveText || (extractedInfo.summary || '');
            if (reportedText) {
                responseMsg += `💬 *En respuesta a:* "${reportedText.length > 90 ? reportedText.slice(0, 90) + '...' : reportedText}"\n`;
            }
            if (extractedInfo.clientName || cleanPhone) {
                responseMsg += `👤 *Cliente:* ${extractedInfo.clientName || 'Identificado'} ${cleanPhone ? `(+57 ${cleanPhone})` : ''}\n`;
            }
            if (extractedInfo.platform) {
                responseMsg += `📺 *Plataforma:* ${platUpper}\n`;
            }
            if (diagnosticNotes.length > 0) {
                responseMsg += `\n🔍 *REVISIÓN REALIZADA EN EL SISTEMA:*\n` + diagnosticNotes.map(n => `• ${n}`).join('\n') + `\n`;
            }
            responseMsg += `\n❌ *Antigravity CLI no logró determinar una solución técnica precisa con la información provista en este reporte.*\n\n`;
            responseMsg += `💡 *¿Qué puedes hacer?*\n`;
            responseMsg += `• Por favor sé más específico con el reporte del error (describe qué pidió el cliente, qué cuenta esperaba recibir o cita el mensaje exacto).\n`;
            responseMsg += `• O pregúntale a Esteban qué puede haber sido.\n`;

            try {
                await message.reply(responseMsg);
            } catch (repErr) {
                console.warn('[ErrorDiagnostic] Fallback enviando con client.sendMessage:', repErr.message);
                if (client && client.sendMessage) {
                    await client.sendMessage(groupChatId, responseMsg).catch(err => console.error('[ErrorDiagnostic] Error en fallback de envío:', err.message));
                }
            }
            return responseMsg;
        }

        const platDisplay = (extractedInfo.platform && extractedInfo.platform.toUpperCase() !== 'WHATSAPP')
            ? extractedInfo.platform.toUpperCase()
            : (cliSolution.platform && cliSolution.platform.toUpperCase() !== 'WHATSAPP' ? cliSolution.platform.toUpperCase() : 'GENERAL');

        // Guardar ticket como pendiente de aprobación si tenemos una propuesta técnica concreta o preliminar
        savePendingSolution({
            id: ticketId,
            reportedBy: senderPhone,
            summary: extractedInfo.summary || effectiveText,
            clientName: extractedInfo.clientName || null,
            clientPhone: cleanPhone,
            platform: platDisplay,
            rawMessage: effectiveText || extractedInfo.rawOcr || extractedInfo.summary || '',
            rawOcr: extractedInfo.rawOcr || '',
            imagePath: fullImageDiskPath || imageDiskPath || null,
            diagnosis: cliSolution.causaRaiz,
            plan: cliSolution.planCodigo,
            commitMessage: cliSolution.commitDetallado,
            files: cliSolution.archivosAfectados,
            conversationId: cliSolution.conversationId || null,
            isPreliminary: Boolean(cliSolution.isPreliminary),
            status: 'PENDIENTE_APROBACION',
            createdAt: new Date().toISOString()
        });

        // 9. Construir Mensaje de Respuesta (Primero resumen sencillo para el equipo, luego detalle técnico para desarrollo)
        let responseMsg = cliSolution.isPreliminary
            ? `⚠️ *[REVISIÓN PRELIMINAR]* (Ticket #${ticketId})\n\n`
            : `🛠️ *[REVISIÓN DE ERROR]* (Ticket #${ticketId})\n\n`;

        const reportedText = effectiveText || (extractedInfo.summary || '');
        if (reportedText) {
            responseMsg += `💬 *Reporte:* "${reportedText.length > 90 ? reportedText.slice(0, 90) + '...' : reportedText}"\n`;
        }
        const metaParts = [];
        if (extractedInfo.clientName || cleanPhone) {
            metaParts.push(`👤 *Cliente:* ${extractedInfo.clientName || 'Identificado'}${cleanPhone ? ` (+57 ${cleanPhone})` : ''}`);
        }
        if (platDisplay && platDisplay !== 'GENERAL') {
            metaParts.push(`📺 *Servicio:* ${platDisplay}`);
        }
        if (metaParts.length > 0) {
            responseMsg += `${metaParts.join(' | ')}\n`;
        }

        const teamSummary = cliSolution.resumenEquipo || extractedInfo.summary || '';
        const teamSolution = cliSolution.solucionEquipo || '';
        if (teamSummary) {
            responseMsg += `\n📌 *¿Qué pasó?*\n${teamSummary}\n`;
        }
        if (teamSolution) {
            responseMsg += `\n✅ *¿Qué vamos a corregir?*\n${teamSolution}\n`;
        }

        if (diagnosticNotes.length > 0) {
            responseMsg += `\n🔎 *Revisión en sistema:*\n` + diagnosticNotes.map(n => `• ${n}`).join('\n') + `\n`;
        }

        // Sección técnica separada y compacta para Esteban / desarrollo
        const affectedFilesList = Array.isArray(cliSolution.archivosAfectados) && cliSolution.archivosAfectados.length > 0
            ? cliSolution.archivosAfectados.join(', ')
            : 'Por confirmar';
        responseMsg += `\n────────────────────\n`;
        responseMsg += `🔧 *Detalle técnico (para desarrollo):*\n`;
        responseMsg += `• *Archivos:* ${affectedFilesList}\n`;
        if (cliSolution.causaRaiz && cliSolution.causaRaiz !== teamSummary) {
            responseMsg += `• *Causa raíz:* ${cliSolution.causaRaiz}\n`;
        }
        if (cliSolution.planCodigo) {
            responseMsg += `• *Plan en código:*\n${cliSolution.planCodigo}\n`;
        }
        if (cliSolution.commitDetallado) {
            const commitTitleLine = cliSolution.commitDetallado.split('\n')[0].trim();
            responseMsg += `• *Commit:* \`${commitTitleLine}\`\n`;
        }

        responseMsg += `\n👉 *@aceptar* (o *@commit*) para aplicar el arreglo\n`;
        responseMsg += `✏️ *@cambio <indicación>* | 🛑 *@deje asi* | 🔄 *@continuar* | ⏪ *@devolver commit*`;

        // Responder citando el mensaje del asesor o directamente si falla el quote
        try {
            await message.reply(responseMsg);
        } catch (repErr) {
            console.warn('[ErrorDiagnostic] Fallback enviando con client.sendMessage:', repErr.message);
            if (client && client.sendMessage) {
                await client.sendMessage(groupChatId, responseMsg).catch(err => console.error('[ErrorDiagnostic] Error en fallback de envío:', err.message));
            }
        }

        // Guardar registro en auditoría general
        logReportedError({
            id: ticketId,
            reporterPhone: senderPhone,
            chatName,
            extractedInfo,
            accountsCount: accountsFound.length,
            stockAvailable,
            cliSolution
        });

    } catch (err) {
        console.error('[ErrorDiagnostic] Error procesando reporte de asesor:', err.message);
    } finally {
        if (msgId) {
            activeReportMessageIds.delete(msgId);
            processedReportMessageIds.add(msgId);
        }
    }
}

module.exports = {
    isErrorDiagnosticGroup,
    handleAdvisorErrorReport,
    logReportedError,
    approvePendingSolution,
    discardPendingSolution,
    revertLastCommit,
    getLatestPendingSolution,
    updatePendingSolution
};