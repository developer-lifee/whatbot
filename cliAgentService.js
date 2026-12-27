#!/usr/bin/env node

/**
 * Antigravity CLI Agent Service
 * 
 * Utiliza Google Gemini 3.8 Flash para diagnosticar errores,
 * aplicar parches en el código y crear commits detallados directamente en el repositorio Git.
 * 
 * Regla de Oro: NUNCA reiniciar o iniciar PM2 de forma automática.
 */

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { execSync, execFile, execFileSync } = require('child_process');
const util = require('util');
const execFileAsync = util.promisify(execFile);

const REPO_DIR = path.resolve(__dirname);
const FRONTEND_REPO_DIR = fs.existsSync('/root/sheeritpage')
    ? '/root/sheeritpage'
    : (fs.existsSync(path.resolve(REPO_DIR, '../sheeritpage')) ? path.resolve(REPO_DIR, '../sheeritpage') : null);
const FRONTEND_WEB_ROOT = '/var/www/sheerit.com.co';
const AGY_MODEL = 'Gemini Helium (Medium)';
const AGY_CLI_MODELS = ['Gemini Helium (Medium)', 'Gemini Helium (Low)', 'Gemini Helium (High)', 'Claude Sonnet 5.5 (Medium)', 'Claude Sonnet 5.5 (Low)'];
const GEMINI_MODEL = AGY_MODEL;

let lastCliErrorDetails = null;

function getLastCliErrorDetails() {
    return lastCliErrorDetails;
}

/**
 * Calcula un timeout dinámico (120s a 300s) previendo la extensión del diagnóstico,
 * cantidad de pasos/rangos de líneas en el plan y tamaño de los archivos involucrados.
 */
function computeDynamicCliTimeout(prompt = '', options = {}) {
    if (options && typeof options.timeoutMs === 'number' && options.timeoutMs > 0) {
        return options.timeoutMs;
    }
    const ticket = (options && options.ticket) || null;
    const combinedText = `${prompt || ''} ${ticket ? `${ticket.diagnosis || ''} ${ticket.plan || ''}` : ''}`;

    let timeoutMs = 120000; // Base: 120 segundos (2 min)

    // 1. Por longitud del diagnóstico / prompt
    const charLen = combinedText.length;
    if (charLen > 1500) {
        timeoutMs += Math.min(90000, Math.floor((charLen - 1500) / 1000) * 25000);
    }

    // 2. Por cantidad de bloques o rangos de líneas citados en el diagnóstico/plan
    const lineRangeMatches = combinedText.match(/(?:l[ií]neas?\s*|:\s*)\d{2,6}/gi) || [];
    const stepMatches = combinedText.match(/(?:^|\n)\s*\d+\.\s+/g) || [];
    const complexityPoints = Math.max(lineRangeMatches.length, stepMatches.length);
    if (complexityPoints > 1) {
        timeoutMs += Math.min(90000, (complexityPoints - 1) * 25000);
    }

    // 3. Si involucra archivos extensos como index.js o múltiples archivos
    const touchesLargeFile = /\bindex\.js\b/i.test(combinedText) || Boolean(options && options.isLargeFile);
    if (touchesLargeFile) {
        timeoutMs += 40000;
    }
    if (ticket && Array.isArray(ticket.files) && ticket.files.length > 1) {
        timeoutMs += (ticket.files.length - 1) * 25000;
    }

    return Math.max(120000, Math.min(300000, timeoutMs));
}

/**
 * Invoca directamente el CLI oficial de Antigravity (agy) autenticado con la cuenta de Google
 * con soporte para reanudar conversaciones existentes (--conversation), timeout dinámico y rotación de modelos.
 */
async function callAgyCli(prompt, systemInstruction = "Eres Antigravity CLI, asistente senior de ingeniería de software.", conversationId = null, options = {}) {
    const fullPrompt = `${systemInstruction}\n\n${prompt}`;
    const agyBin = fs.existsSync('/usr/local/bin/agy') ? '/usr/local/bin/agy' : (fs.existsSync('/root/.local/bin/agy') ? '/root/.local/bin/agy' : 'agy');
    const dynamicTimeoutMs = computeDynamicCliTimeout(fullPrompt, options);
    const timeoutSec = Math.round(dynamicTimeoutMs / 1000);

    const modelErrors = [];
    lastCliErrorDetails = null;

    const modelsToTry = (options && Array.isArray(options.models) && options.models.length > 0)
        ? options.models
        : AGY_CLI_MODELS;

    console.log(`[Antigravity CLI] ⏱️ Ejecutando CLI con timeout dinámico de ${timeoutSec}s (modelos: ${modelsToTry.join(', ')})${conversationId ? ` (conversación: ${conversationId})` : ''}...`);

    // Evitar spawn E2BIG en Linux (MAX_ARG_STRLEN = 128KB por argumento):
    // si fullPrompt supera 85KB, escribirlo en un archivo temporal en /tmp y pedirle a agy que lo lea.
    let promptArg = fullPrompt;
    let tempPromptPath = null;
    if (Buffer.byteLength(fullPrompt, 'utf8') > 85000) {
        tempPromptPath = path.join('/tmp', `agy_prompt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`);
        fs.writeFileSync(tempPromptPath, fullPrompt, 'utf8');
        promptArg = `Lee el archivo "${tempPromptPath}" usando tu herramienta de lectura de archivos y ejecuta exactamente todas las instrucciones contenidas en él. Responde únicamente con el resultado solicitado en ese archivo.`;
        console.log(`[Antigravity CLI] 📄 Prompt extenso (${(Buffer.byteLength(fullPrompt, 'utf8') / 1024).toFixed(1)}KB) externalizado a ${tempPromptPath} para evitar spawn E2BIG.`);
    }

    try {
    for (const cliModel of modelsToTry) {
        try {
            const agyArgs = [
                '-p', promptArg,
                '--model', cliModel,
                '--output-format', 'json',
                '--disable-slash-commands',
                '--dangerously-skip-permissions'
            ];
            if (conversationId) {
                agyArgs.push('--conversation', conversationId);
            }
            const useNice = process.platform === 'linux' && fs.existsSync('/usr/bin/nice');
            const execBin = useNice ? '/usr/bin/nice' : agyBin;
            const execArgs = useNice ? ['-n', '10', agyBin, ...agyArgs] : agyArgs;
            const { stdout, stderr } = await execFileAsync(execBin, execArgs, {
                cwd: REPO_DIR,
                encoding: 'utf8',
                timeout: dynamicTimeoutMs,
                maxBuffer: 20 * 1024 * 1024,
                env: { ...process.env, PATH: `/usr/local/bin:/root/.local/bin:${process.env.PATH}` }
            });
            const trimmed = (stdout || '').trim();
            if (trimmed && !trimmed.includes('RESOURCE_EXHAUSTED') && !trimmed.includes('"status":"ERROR"')) {
                console.log(`[Antigravity CLI] ✅ Respuesta generada exitosamente con modelo ${cliModel} (timeout asignado: ${timeoutSec}s)${conversationId ? ' [conversación continua]' : ''}`);
                lastCliErrorDetails = null;
                return trimmed;
            }
            const errComb = `${trimmed} ${stderr || ''}`;
            if (errComb.includes('RESOURCE_EXHAUSTED') || errComb.includes('429')) {
                modelErrors.push(`${cliModel}: 🚨 Cuota / Modelo agotado (HTTP 429 RESOURCE_EXHAUSTED)`);
            } else {
                modelErrors.push(`${cliModel}: ⚠️ Respuesta vacía o estado ERROR (${trimmed.slice(0, 100)})`);
            }
            console.warn(`[Antigravity CLI] Modelo ${cliModel} devolvió respuesta incompleta o con error, probando siguiente...`);
        } catch (e) {
            const rawErr = `${e.message || ''} ${e.stderr || ''} ${e.stdout || ''}`;
            if (e.killed || e.signal === 'SIGTERM' || /timed?\s*out/i.test(rawErr)) {
                modelErrors.push(`${cliModel}: ⏱️ Timeout (>${timeoutSec}s) procesando solicitud en CLI`);
            } else if (rawErr.includes('RESOURCE_EXHAUSTED') || rawErr.includes('429')) {
                modelErrors.push(`${cliModel}: 🚨 Cuota / Modelo agotado (HTTP 429 RESOURCE_EXHAUSTED)`);
            } else if (/auth|token|login|credential/i.test(rawErr)) {
                modelErrors.push(`${cliModel}: 🔑 Error de autenticación / sesión OAuth en CLI`);
            } else {
                modelErrors.push(`${cliModel}: ❌ Fallo de ejecución (${(e.message || '').split('\n')[0].slice(0, 100)})`);
            }
            console.warn(`[Antigravity CLI] Advertencia ejecutando binario agy con ${cliModel}:`, e.message.split('\n')[0]);
        }
    }
    } finally {
        if (tempPromptPath) {
            try { if (fs.existsSync(tempPromptPath)) fs.unlinkSync(tempPromptPath); } catch (_) {}
        }
    }

    // Si falló con conversationId, intentar una vez más sin conversationId por si la sesión previa caducó
    if (conversationId) {
        console.warn('[Antigravity CLI] Reintentando llamada CLI en sesión limpia (sin conversationId)...');
        return callAgyCli(prompt, systemInstruction, null, options);
    }

    lastCliErrorDetails = modelErrors.join('\n• ');
    return null;
}

/**
 * Extrae de forma robusta un objeto JSON de la salida de Antigravity CLI (agy)
 */
function extractJsonFromAgyOutput(text) {
    if (!text) return null;

    function tryParseCandidate(str) {
        if (!str || typeof str !== 'string') return null;
        const matchBlock = str.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i);
        if (matchBlock) {
            try { return JSON.parse(matchBlock[1]); } catch (e) {}
        }
        const firstBrace = str.indexOf('{');
        const lastBrace = str.lastIndexOf('}');
        if (firstBrace !== -1 && lastBrace > firstBrace) {
            try { return JSON.parse(str.slice(firstBrace, lastBrace + 1)); } catch (e) {}
        }
        return null;
    }

    // 1. Intentar parsear si text es el wrapper de agy en formato JSON
    let parsedOuter = null;
    try {
        parsedOuter = JSON.parse(text);
    } catch (e) {
        parsedOuter = tryParseCandidate(text);
    }

    if (parsedOuter && typeof parsedOuter === 'object') {
        const convId = parsedOuter.conversation_id || null;
        // Si es el wrapper de agy ({ conversation_id, status, response, ... })
        if (parsedOuter.response && typeof parsedOuter.response === 'string') {
            const inner = tryParseCandidate(parsedOuter.response);
            if (inner && typeof inner === 'object') {
                if (convId && !inner.conversationId) inner.conversationId = convId;
                return inner;
            }
        }
        if (parsedOuter.response && typeof parsedOuter.response === 'object') {
            if (convId && !parsedOuter.response.conversationId) parsedOuter.response.conversationId = convId;
            return parsedOuter.response;
        }
        // Si parsedOuter ya contiene los campos del ticket directamente
        if (parsedOuter.causaRaiz || parsedOuter.planCodigo || parsedOuter.platform || parsedOuter.summary) {
            if (convId && !parsedOuter.conversationId) parsedOuter.conversationId = convId;
            return parsedOuter;
        }
    }

    // 2. Si no fue wrapper, buscar bloque ```json dentro del texto
    const candidate = tryParseCandidate(text);
    if (candidate && typeof candidate === 'object') {
        if (candidate.response && typeof candidate.response === 'string') {
            const inner = tryParseCandidate(candidate.response);
            if (inner) return inner;
        }
        return candidate;
    }

    return null;
}

function getGeminiApiKeys() {
    return [
        process.env.GEMINI_API_KEY_6324,
        process.env.GEMINI_API_KEY_182,
        process.env.GEMINI_API_KEY
    ].filter(Boolean);
}

/**
 * Fallback HTTP a Google Gemini en caso de indisponibilidad del binario agy
 */
async function callGemini38FlashHttp(prompt, systemInstruction = "Eres Antigravity CLI, asistente senior de ingeniería de software.") {
    const keys = getGeminiApiKeys();
    
    // Modelos disponibles en el endpoint v1beta en orden de velocidad/disponibilidad
    const modelsToTry = ['gemini-4-hydrogen', 'gemini-flash-lite-latest', 'gemini-3.8-flash', 'gemini-flash-latest'];
    let lastError = null;

    if (keys.length > 0) {
        for (const model of modelsToTry) {
            for (const key of keys) {
                try {
                    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
                    const payload = {
                        systemInstruction: {
                            parts: [{ text: systemInstruction }]
                        },
                        contents: [{
                            parts: [{ text: prompt }]
                        }],
                        generationConfig: {
                            temperature: 0.1,
                            topP: 0.95
                        }
                    };

                    const response = await fetch(url, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload),
                        signal: AbortSignal.timeout(45000)
                    });

                    const data = await response.json();
                    if (response.ok && data.candidates && data.candidates[0] && data.candidates[0].content) {
                        return data.candidates[0].content.parts.map(p => p.text).join('').trim();
                    } else {
                        lastError = new Error(`Gemini API Error (${model}): ${data.error ? data.error.message : JSON.stringify(data)}`);
                    }
                } catch (err) {
                    lastError = err;
                }
            }
        }
    }

    throw lastError || new Error("Error inesperado en llamada a Gemini / Antigravity CLI");
}

/**
 * Extrae código JavaScript desempaquetando wrappers JSON de agy si están presentes
 */
function extractCodeFromResponse(resp) {
    if (!resp) return null;
    let text = resp;
    try {
        const parsed = JSON.parse(resp);
        if (parsed) {
            if (typeof parsed.response === 'string') text = parsed.response;
            else if (typeof parsed.text === 'string') text = parsed.text;
            else if (typeof parsed.output === 'string') text = parsed.output;
            else if (typeof parsed.content === 'string') text = parsed.content;
        }
    } catch (e) {}

    const match = text.match(/```(?:javascript|js|typescript|tsx|ts|jsx|css)?\s*([\s\S]*?)```/i);
    return match ? match[1].trim() : text.trim();
}

/**
 * Valida sintaxis de un archivo backend (.js) con node -c; para frontend (.tsx/.ts/.css)
 * la validación real se ejecuta al final con `npm run build` (Vite/TypeScript).
 */
function validateBackendSyntaxIfJs(fullPath, isFrontend) {
    if (isFrontend || !/\.m?js$/i.test(fullPath)) return;
    execSync(`node -c "${fullPath}"`, { cwd: REPO_DIR });
}

/**
 * Ejecuta la suite rápida de pruebas de regresión del backend (npm test).
 * Bloquea el commit/push/restart si un parche rompe cualquier fix histórico.
 */
function runBackendRegressionTests() {
    const testEntry = path.join(REPO_DIR, 'tests', 'regression.test.js');
    if (!fs.existsSync(testEntry)) {
        return { ok: true, skipped: true };
    }
    try {
        const output = execSync('npm test', {
            cwd: REPO_DIR,
            encoding: 'utf8',
            timeout: 30000,
            maxBuffer: 2 * 1024 * 1024
        });
        return { ok: true, output };
    } catch (err) {
        const combined = `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`
            .split('\n')
            .map(l => l.trimEnd())
            .filter(Boolean);
        const failLines = combined.filter(l => l.includes('❌') || /FAIL|Error|Assertion/i.test(l));
        const summaryLines = (failLines.length > 0 ? failLines : combined).slice(-12);
        return {
            ok: false,
            errorSummary: summaryLines.join('\n').slice(0, 1200)
        };
    }
}

function restoreBackups(backupsList) {
    if (!Array.isArray(backupsList)) return;
    for (const b of backupsList) {
        try {
            if (b && b.backupPath && fs.existsSync(b.backupPath)) {
                fs.copyFileSync(b.backupPath, b.fullPath);
                fs.unlinkSync(b.backupPath);
            }
        } catch (_) {}
    }
}

function cleanupBackups(backupsList) {
    if (!Array.isArray(backupsList)) return;
    for (const b of backupsList) {
        try {
            if (b && b.backupPath && fs.existsSync(b.backupPath)) {
                fs.unlinkSync(b.backupPath);
            }
        } catch (_) {}
    }
}

/**
 * Resuelve un archivo del ticket hacia su repositorio real (backend /root/whatbot o frontend /root/sheeritpage).
 */
function resolveTargetFileEntry(rawEntry) {
    const rawStr = String(rawEntry || '').trim();
    if (!rawStr) return null;

    const cleaned = rawStr
        .replace(/^\/root\/whatbot\//, '')
        .replace(/^\/root\/sheeritpage\//, 'sheeritpage/')
        .replace(/\s*\([^)]*\)\s*$/, '')
        .replace(/:\d+(?:-\d+)?$/, '')
        .replace(/^\/+/, '')
        .trim();

    const looksFrontend =
        /(^|\/)(sheeritpage|var\/www\/sheerit\.com\.co)|\.(tsx|jsx|css)$/i.test(cleaned) ||
        /^src\/(components|pages|utils|hooks)\//i.test(cleaned) ||
        /sheeritpage|\/var\/www\//i.test(rawStr);

    if (looksFrontend) {
        if (!FRONTEND_REPO_DIR) {
            return { isFrontend: true, missingRepo: true, rawStr };
        }
        let feRel = cleaned
            .replace(/^sheeritpage\//i, '')
            .replace(/^var\/www\/sheerit\.com\.co\/?/i, '')
            .replace(/^\/+/, '');
        let fullPath = path.resolve(FRONTEND_REPO_DIR, feRel);
        if (!fs.existsSync(fullPath) && feRel && !feRel.includes('/')) {
            const compCandidate = path.resolve(FRONTEND_REPO_DIR, 'src/components', feRel);
            const srcCandidate = path.resolve(FRONTEND_REPO_DIR, 'src', feRel);
            if (fs.existsSync(compCandidate)) {
                feRel = `src/components/${feRel}`;
                fullPath = compCandidate;
            } else if (fs.existsSync(srcCandidate)) {
                feRel = `src/${feRel}`;
                fullPath = srcCandidate;
            }
        }
        return {
            isFrontend: true,
            repoDir: FRONTEND_REPO_DIR,
            relFile: feRel,
            fullPath,
            displayLabel: `sheeritpage/${feRel}`
        };
    }

    return {
        isFrontend: false,
        repoDir: REPO_DIR,
        relFile: cleaned,
        fullPath: path.resolve(REPO_DIR, cleaned),
        displayLabel: cleaned
    };
}

/**
 * Aplica modificaciones de código en los archivos afectados por el ticket (backend y/o frontend)
 */
async function applyCodeModifications(ticket) {
    const rawFiles = Array.isArray(ticket.files) && ticket.files.length > 0 ? ticket.files : [];
    const frontendMissingRepo = [];
    let targetEntries = [];

    for (const f of rawFiles) {
        const entry = resolveTargetFileEntry(f);
        if (!entry) continue;
        if (entry.missingRepo) {
            frontendMissingRepo.push(entry.rawStr);
            continue;
        }
        targetEntries.push(entry);
    }

    if (targetEntries.length === 0 && frontendMissingRepo.length > 0) {
        ticket._frontendOnlyFiles = frontendMissingRepo;
        console.warn(`[Antigravity CLI] ⚠️ Ticket apunta exclusivamente a archivos Frontend (${frontendMissingRepo.join(', ')}), pero /root/sheeritpage no existe.`);
        return { backendFiles: [], frontendFiles: [] };
    }

    if (targetEntries.length === 0) {
        const diagLower = `${ticket.summary || ''} ${ticket.diagnosis || ''} ${ticket.plan || ''}`.toLowerCase();
        let fallbackNames = ['index.js'];
        if (diagLower.includes('bancolombia') || diagLower.includes('comprobante') || diagLower.includes('pago') || diagLower.includes('gmail')) {
            fallbackNames = ['gmailService.js', 'aiService.js'];
        } else if (diagLower.includes('error') || diagLower.includes('diagnostico')) {
            fallbackNames = ['errorDiagnosticService.js'];
        }
        targetEntries = fallbackNames.map(n => resolveTargetFileEntry(n)).filter(Boolean);
    }

    // Sincronizar repos antes de editar (best-effort) para evitar divergencia silenciosa en el VPS
    if (FRONTEND_REPO_DIR && targetEntries.some(e => e.isFrontend)) {
        try {
            execSync('git checkout -- dist/ 2>/dev/null || true', { cwd: FRONTEND_REPO_DIR, encoding: 'utf8', timeout: 15000 });
            execSync('git pull --rebase --autostash origin main', { cwd: FRONTEND_REPO_DIR, encoding: 'utf8', timeout: 30000 });
        } catch (pullErr) {
            console.warn('[Antigravity CLI] ⚠️ No se pudo hacer git pull previo en sheeritpage:', pullErr.message);
        }
    }
    if (targetEntries.some(e => !e.isFrontend)) {
        try {
            execSync('git pull --rebase --autostash origin main', { cwd: REPO_DIR, encoding: 'utf8', timeout: 30000 });
        } catch (pullErr) {
            console.warn('[Antigravity CLI] ⚠️ No se pudo hacer git pull previo en whatbot:', pullErr.message);
        }
    }

    const backendFiles = [];
    const backendBackups = [];
    const frontendFiles = [];
    const frontendBackups = [];

    for (const entry of targetEntries) {
        const { relFile, fullPath, isFrontend, displayLabel } = entry;
        if (!relFile || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
            console.warn(`[Antigravity CLI] Archivo para modificar no existe: ${fullPath}`);
            continue;
        }

        // Si el archivo supera 60KB (ej: index.js, aiService.js, ClientsView.tsx), usar reemplazo quirúrgico de bloques
        const stats = fs.statSync(fullPath);
        const originalCode = fs.readFileSync(fullPath, 'utf8');
        const langHint = isFrontend ? 'typescript' : 'javascript';

        if (stats.size > 60000) {
            console.log(`[Antigravity CLI] Archivo extenso (${displayLabel}, ${(stats.size/1024).toFixed(1)}KB). Extrayendo contexto relevante para reemplazo preciso...`);
            
            // Extraer palabras clave para localizar el fragmento exacto en el archivo grande
            const textToSearch = `${ticket.plan || ''} ${ticket.diagnosis || ''} ${ticket.summary || ''} ${ticket.rawMessage || ''}`;
            const quotedMatches = textToSearch.match(/'([^']+)'|"([^"]+)"|`([^`]+)`/g) || [];
            const cleanTerms = quotedMatches.map(m => m.replace(/['"`]/g, '').trim()).filter(t => t.length >= 4);
            const rawWords = textToSearch.split(/[\s,.;:()]+/).filter(w => w.length >= 5 && !['revisar', 'filtros', 'asignacion', 'modificar', 'archivo', 'codigo', 'reporte'].includes(w.toLowerCase()));
            const searchTerms = Array.from(new Set([...cleanTerms, ...rawWords]));

            const lines = originalCode.split('\n');

            // 1. Extraer rangos de líneas explícitos citados en el plan/diagnóstico (ej. "líneas 12489-12506", "línea 12498", "index.js:12453-12477")
            const explicitRanges = [];
            const rangeRegex = /(?:l[ií]neas?\s*|:\s*)(\d{2,6})(?:\s*[-–a]\s*(\d{2,6}))?/gi;
            let rm;
            while ((rm = rangeRegex.exec(textToSearch)) !== null) {
                const sLine = parseInt(rm[1], 10);
                const eLine = rm[2] ? parseInt(rm[2], 10) : sLine;
                if (sLine >= 1 && sLine <= lines.length) {
                    const startIdx = Math.max(0, Math.min(sLine, eLine) - 15);
                    const endIdx = Math.min(lines.length, Math.max(sLine, eLine) + 20);
                    explicitRanges.push([startIdx, endIdx]);
                }
            }

            // Fusionar rangos solapados
            explicitRanges.sort((a, b) => a[0] - b[0]);
            const mergedRanges = [];
            for (const rng of explicitRanges) {
                if (!mergedRanges.length || rng[0] > mergedRanges[mergedRanges.length - 1][1]) {
                    mergedRanges.push([...rng]);
                } else {
                    mergedRanges[mergedRanges.length - 1][1] = Math.max(mergedRanges[mergedRanges.length - 1][1], rng[1]);
                }
            }

            let contextSnippet = "";
            if (mergedRanges.length > 0) {
                contextSnippet = mergedRanges.slice(0, 4).map(([s, e]) => {
                    return `// --- FRAGMENTO (${relFile} líneas ${s + 1}-${e}) ---\n` + lines.slice(s, e).join('\n');
                }).join('\n\n');
            } else {
                let bestLineIdx = -1;
                let bestScore = 0;

                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i];
                    let score = 0;
                    for (const term of searchTerms) {
                        if (line.includes(term)) score += 3;
                        else if (line.toLowerCase().includes(term.toLowerCase())) score += 1;
                    }
                    if (score > bestScore) {
                        bestScore = score;
                        bestLineIdx = i;
                    }
                }

                if (bestLineIdx >= 0) {
                    const start = Math.max(0, bestLineIdx - 40);
                    const end = Math.min(lines.length, bestLineIdx + 60);
                    contextSnippet = lines.slice(start, end).join('\n');
                } else {
                    contextSnippet = lines.slice(0, 100).join('\n');
                }
            }

            const snippetPrompt = `Debes modificar el archivo grande "${relFile}" en el proyecto whatbot.
PLAN DE LA SOLUCIÓN:
${ticket.plan}
DIAGNÓSTICO:
${ticket.diagnosis || ''}

AQUÍ TIENES LOS FRAGMENTOS REALES DEL ARCHIVO "${relFile}" DONDE DEBE APLICARSE LA MODIFICACIÓN (NO leas archivos del disco, usa este código exacto):
\`\`\`javascript
${contextSnippet}
\`\`\`

Indica en formato JSON el bloque (o bloques) de búsqueda y reemplazo EXACTO. Cada bloque "buscar" DEBE existir idéntico (carácter por carácter) dentro del código mostrado arriba (sin incluir los comentarios "// --- FRAGMENTO... ---"):
{
  "buscar": "código existente exacto dentro del fragmento (de 3 a 12 líneas)",
  "reemplazarPor": "nuevo código de reemplazo con la solución implementada",
  "cambios": [
    {
      "buscar": "código existente exacto 1",
      "reemplazarPor": "nuevo código 1"
    }
  ]
}`;
            try {
                const backupPath = `${fullPath}.bak`;
                fs.writeFileSync(backupPath, originalCode, 'utf8');

                let parsedSnippet = null;
                try {
                    const snippetRaw = await callAgyCli(
                        snippetPrompt,
                        "Eres Antigravity CLI. Ya tienes los fragmentos exactos del archivo arriba; NO abras ni leas archivos adicionales salvo que necesites editar directamente. Devuelve ÚNICAMENTE el JSON con 'buscar'/'reemplazarPor' o 'cambios' sin explicaciones.",
                        ticket.conversationId || null,
                        { ticket, isLargeFile: true }
                    );
                    parsedSnippet = extractJsonFromAgyOutput(snippetRaw);
                } catch (agyErr) {
                    console.warn('[Antigravity CLI] Error ejecutando agy para snippet:', agyErr.message);
                }

                // Si el propio CLI (agy) aplicó directamente la edición sobre el archivo en disco durante su ejecución, validarla
                const currentDiskCode = fs.readFileSync(fullPath, 'utf8');
                if (currentDiskCode !== originalCode) {
                    try {
                        validateBackendSyntaxIfJs(fullPath, isFrontend);
                        if (isFrontend) {
                            frontendFiles.push(relFile);
                            frontendBackups.push({ fullPath, backupPath });
                        } else {
                            backendFiles.push(relFile);
                            backendBackups.push({ fullPath, backupPath });
                        }
                        console.log(`[Antigravity CLI] ✅ Edición directa realizada por agy CLI y validada con éxito en ${displayLabel}`);
                        continue;
                    } catch (directSynErr) {
                        console.warn(`[Antigravity CLI] ⚠️ Edición directa en disco tuvo error sintáctico, restaurando backup para evaluar JSON:`, directSynErr.message);
                        fs.copyFileSync(backupPath, fullPath);
                    }
                }

                const editBlocks = [];
                if (parsedSnippet) {
                    if (Array.isArray(parsedSnippet.cambios) && parsedSnippet.cambios.length > 0) {
                        for (const c of parsedSnippet.cambios) {
                            if (c && c.buscar && c.reemplazarPor) editBlocks.push(c);
                        }
                    }
                    if (editBlocks.length === 0 && parsedSnippet.buscar && parsedSnippet.reemplazarPor) {
                        editBlocks.push({ buscar: parsedSnippet.buscar, reemplazarPor: parsedSnippet.reemplazarPor });
                    }
                }

                if (editBlocks.length > 0) {
                    let workingContent = originalCode;
                    let appliedCount = 0;

                    for (const blk of editBlocks) {
                        let searchTarget = blk.buscar;
                        let replaceTarget = blk.reemplazarPor;
                        let canApply = workingContent.includes(searchTarget);

                        if (!canApply) {
                            const normOriginal = workingContent.replace(/\r\n/g, '\n');
                            const normSearch = searchTarget.replace(/\r\n/g, '\n');
                            if (normOriginal.includes(normSearch)) {
                                workingContent = normOriginal;
                                searchTarget = normSearch;
                                replaceTarget = replaceTarget.replace(/\r\n/g, '\n');
                                canApply = true;
                            }
                        }

                        if (canApply && searchTarget !== replaceTarget) {
                            workingContent = workingContent.replace(searchTarget, replaceTarget);
                            appliedCount++;
                        }
                    }

                    if (appliedCount > 0) {
                        fs.writeFileSync(fullPath, workingContent, 'utf8');
                        try {
                            validateBackendSyntaxIfJs(fullPath, isFrontend);
                            if (isFrontend) {
                                frontendFiles.push(relFile);
                                frontendBackups.push({ fullPath, backupPath });
                            } else {
                                backendFiles.push(relFile);
                                backendBackups.push({ fullPath, backupPath });
                            }
                            console.log(`[Antigravity CLI] ✅ ${appliedCount} bloque(s) reemplazado(s) y validado(s) con éxito en ${displayLabel}`);
                            continue;
                        } catch (synErr) {
                            console.error(`[Antigravity CLI] ❌ Error sintáctico tras reemplazo en ${displayLabel}. Revertiendo:`, synErr.message);
                            fs.copyFileSync(backupPath, fullPath);
                            if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
                        }
                    } else {
                        if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
                        console.warn(`[Antigravity CLI] ⚠️ Ningún bloque 'buscar' coincidió de forma idéntica en ${relFile}.`);
                    }
                } else {
                    if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
                }
            } catch (snErr) {
                console.warn('[Antigravity CLI] No se pudo aplicar bloque en archivo grande:', snErr.message);
            }
            continue;
        }

        // Archivos de tamaño estándar: reescribir o editar exclusivamente con Antigravity CLI (agy)
        const editPrompt = `Actúas como un ingeniero de software senior para el repositorio ${isFrontend ? 'sheeritpage (React + Vite + TypeScript)' : 'whatbot (Node.js)'}.
Se debe implementar la siguiente solución técnica aprobada en el archivo "${displayLabel}":
PLAN:
${ticket.plan}
DIAGNÓSTICO:
${ticket.diagnosis || ''}

CÓDIGO ORIGINAL DEL ARCHIVO (${displayLabel}):
\`\`\`${langHint}
${originalCode}
\`\`\`

REGLAS CRÍTICAS:
1. Devuelve el código COMPLETO del archivo con la corrección aplicada (sin usar herramientas para leer otros archivos).
2. Mantén intacta toda la funcionalidad, imports y lógica que no requiera cambio.
3. El código debe ser 100% sintácticamente válido.
4. Responde ÚNICAMENTE con el bloque \`\`\`${langHint} ... \`\`\` sin explicaciones previas ni posteriores.`;

        const backupPath = `${fullPath}.bak`;
        fs.writeFileSync(backupPath, originalCode, 'utf8');

        let updatedCode = null;
        try {
            const resp = await callAgyCli(
                editPrompt,
                `Eres Antigravity CLI. Devuelve únicamente el bloque de código ${langHint} completo.`,
                ticket.conversationId || null,
                { ticket }
            );
            updatedCode = extractCodeFromResponse(resp);
        } catch (e) {
            console.error('[Antigravity CLI] Falló generación con agy CLI:', e.message);
        }

        // Si agy CLI editó directamente el archivo en disco durante su ejecución
        const diskAfter = fs.readFileSync(fullPath, 'utf8');
        if (diskAfter !== originalCode) {
            try {
                validateBackendSyntaxIfJs(fullPath, isFrontend);
                if (isFrontend) {
                    frontendFiles.push(relFile);
                    frontendBackups.push({ fullPath, backupPath });
                } else {
                    backendFiles.push(relFile);
                    backendBackups.push({ fullPath, backupPath });
                }
                console.log(`[Antigravity CLI] ✅ Archivo ${displayLabel} editado directamente por agy CLI y validado.`);
                continue;
            } catch (synErr) {
                fs.copyFileSync(backupPath, fullPath);
            }
        }

        if (updatedCode && updatedCode.length > 50 && updatedCode !== originalCode) {
            fs.writeFileSync(fullPath, updatedCode, 'utf8');

            try {
                validateBackendSyntaxIfJs(fullPath, isFrontend);
                if (isFrontend) {
                    frontendFiles.push(relFile);
                    frontendBackups.push({ fullPath, backupPath });
                } else {
                    backendFiles.push(relFile);
                    backendBackups.push({ fullPath, backupPath });
                }
                console.log(`[Antigravity CLI] ✅ Archivo ${displayLabel} modificado y validado.`);
            } catch (syntaxErr) {
                console.error(`[Antigravity CLI] ❌ Error de sintaxis en ${displayLabel}. Revertiendo:`, syntaxErr.message);
                fs.copyFileSync(backupPath, fullPath);
                if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
            }
        } else {
            if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
        }
    }

    return { backendFiles, backendBackups, frontendFiles, frontendBackups };
}

/**
 * Aplica los cambios en el código, realiza el commit y ejecuta git push a origin main
 */
async function executeFixAndCommit(ticket) {
    console.log(`[Antigravity CLI] 🚀 Ejecutando resolución en código para ticket #${ticket.id || 'N/A'}...`);

    const nowBogota = new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' });
    const cleanPlat = (ticket.platform || 'servicio').toLowerCase().replace(/\s+/g, '-');
    const commitTitle = `fix(${cleanPlat}): resolver incidencia de ${ticket.summary ? ticket.summary.slice(0, 50) : 'soporte'}`;

    // Construir mensaje de commit exhaustivo con trazabilidad total del caso
    const clientStr = `${ticket.clientName ? ticket.clientName + ' ' : ''}${ticket.clientPhone ? '(+57 ' + ticket.clientPhone + ')' : 'No especificado'}`;
    const rawMsgClean = (ticket.rawMessage || ticket.rawOcr || ticket.summary || '')
        .replace(/[\r\n]+/g, ' ')
        .replace(/"/g, "'")
        .trim();
    const rawMsgExcerpt = rawMsgClean.length > 150 ? rawMsgClean.slice(0, 150) + '...' : rawMsgClean;

    let commitMessage = `${commitTitle}\n\n` +
        `- Fecha y Hora: ${nowBogota}\n` +
        `- Cliente: ${clientStr}\n` +
        `- Plataforma: ${ticket.platform || 'General'}\n` +
        `- Caso: ${ticket.summary || 'Incidencia técnica reportada'}\n` +
        `- Mensaje / Reporte: "${rawMsgExcerpt || 'N/A'}"\n` +
        `- Causa raíz: ${ticket.diagnosis || 'Reportado en soporte'}\n` +
        `- Solución en código: ${ticket.plan || 'Actualización de validaciones'}\n` +
        `- Ticket ID: #${ticket.id || 'N/A'}\n` +
        `- Prevención: Refuerzo de consistencia entre datos y flujos de entrega.`;

    if (ticket.commitMessage && !ticket.commitMessage.includes('- Caso:') && ticket.commitMessage !== ticket.summary) {
        commitMessage += `\n\nDetalle adicional:\n${ticket.commitMessage}`;
    }

    let backendBackups = [];
    let frontendBackups = [];
    try {
        // 1. Modificar internamente los archivos de código (backend y/o frontend)
        const modResult = await applyCodeModifications(ticket);
        const backendFiles = Array.isArray(modResult?.backendFiles) ? modResult.backendFiles : [];
        backendBackups = Array.isArray(modResult?.backendBackups) ? modResult.backendBackups : [];
        const frontendFiles = Array.isArray(modResult?.frontendFiles) ? modResult.frontendFiles : [];
        frontendBackups = Array.isArray(modResult?.frontendBackups) ? modResult.frontendBackups : [];

        if (backendFiles.length === 0 && frontendFiles.length === 0) {
            if (Array.isArray(ticket._frontendOnlyFiles) && ticket._frontendOnlyFiles.length > 0) {
                return {
                    success: false,
                    error: `Este ticket requiere cambios en el Frontend web (${ticket._frontendOnlyFiles.join(', ')}), cuyo código fuente (sheeritpage/React) no está en el VPS sino en el entorno local de desarrollo. Debe compilarse y subirse desde Mac.`
                };
            }
            console.warn('[Antigravity CLI] ⚠️ applyCodeModifications no pudo aplicar cambios en ningún archivo.');
            return {
                success: false,
                error: 'No se identificaron modificaciones de código concretas para este ticket o el plan era operativo/preliminar.'
            };
        }

        const commitAndPushRepo = (repoDir, filesList, label) => {
            execFileSync('git', ['add', '--', ...filesList], { cwd: repoDir });
            const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repoDir, encoding: 'utf8' }).trim();
            if (!staged) return { hash: null, pushed: false };

            const tempCommitMsgPath = path.join(repoDir, '.git', 'COMMIT_EDITMSG_AGENT');
            fs.writeFileSync(tempCommitMsgPath, commitMessage, 'utf8');
            try {
                execFileSync('git', ['commit', '-F', tempCommitMsgPath, '--', ...filesList], { cwd: repoDir, encoding: 'utf8' });
            } finally {
                if (fs.existsSync(tempCommitMsgPath)) {
                    try { fs.unlinkSync(tempCommitMsgPath); } catch (_) {}
                }
            }
            const hash = execSync('git rev-parse --short HEAD', { cwd: repoDir, encoding: 'utf8' }).trim();
            console.log(`[Antigravity CLI] ✅ Commit creado (${label}): ${hash}`);

            let didPush = false;
            try {
                execSync('git push origin main', { cwd: repoDir, encoding: 'utf8' });
                didPush = true;
                console.log(`[Antigravity CLI] 🚀 git push origin main exitoso (${label}).`);
            } catch (pushErr) {
                console.error(`[Antigravity CLI] ⚠️ Error en git push (${label}):`, pushErr.message);
                try {
                    execSync('git pull --rebase --autostash origin main && git push origin main', { cwd: repoDir, encoding: 'utf8' });
                    didPush = true;
                    console.log(`[Antigravity CLI] 🚀 git push origin main exitoso tras rebase (${label}).`);
                } catch (rebaseErr) {
                    console.error(`[Antigravity CLI] ❌ git push falló definitivamente (${label}):`, rebaseErr.message);
                }
            }
            return { hash, pushed: didPush };
        };

        const commitHashes = [];
        let pushed = false;
        let frontendDeployed = false;
        const changedFiles = [];

        // 2. Si hay cambios en Frontend (sheeritpage): compilar con Vite, validar build, desplegar a Nginx y hacer commit+push
        if (frontendFiles.length > 0 && FRONTEND_REPO_DIR) {
            try {
                console.log(`[Antigravity CLI] 🏗️ Compilando frontend sheeritpage (${frontendFiles.join(', ')})...`);
                const useNice = process.platform === 'linux' && fs.existsSync('/usr/bin/nice');
                const buildCmd = useNice ? 'nice -n 10 npm run build' : 'npm run build';
                execSync(buildCmd, {
                    cwd: FRONTEND_REPO_DIR,
                    encoding: 'utf8',
                    timeout: 180000,
                    maxBuffer: 10 * 1024 * 1024,
                    env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=1536' }
                });
                // Limpiar backups de frontend tras build exitoso
                for (const b of frontendBackups) {
                    try { if (fs.existsSync(b.backupPath)) fs.unlinkSync(b.backupPath); } catch (_) {}
                }
                // Desplegar dist/ al servidor Nginx en producción
                if (fs.existsSync(FRONTEND_WEB_ROOT) && fs.existsSync(path.join(FRONTEND_REPO_DIR, 'dist/index.html'))) {
                    execSync(`cp -rf "${path.join(FRONTEND_REPO_DIR, 'dist/index.html')}" "${path.join(FRONTEND_REPO_DIR, 'dist/assets')}" "${FRONTEND_WEB_ROOT}/"`, { encoding: 'utf8' });
                    frontendDeployed = true;
                    console.log(`[Antigravity CLI] 🌐 Frontend desplegado en ${FRONTEND_WEB_ROOT}/`);
                }
                // Limpiar dist/ trackeado tras copiar a Nginx para que no bloquee rebase/push en sheeritpage
                try {
                    execSync('git checkout -- dist/ 2>/dev/null || true', { cwd: FRONTEND_REPO_DIR, encoding: 'utf8', timeout: 15000 });
                } catch (_) {}
                const feCommit = commitAndPushRepo(FRONTEND_REPO_DIR, frontendFiles, 'sheeritpage');
                if (feCommit.hash) {
                    commitHashes.push(`sheeritpage:${feCommit.hash}`);
                    if (feCommit.pushed) pushed = true;
                    changedFiles.push(...frontendFiles.map(f => `sheeritpage/${f}`));
                }
            } catch (feErr) {
                console.error('[Antigravity CLI] ❌ Error compilando frontend sheeritpage. Revirtiendo archivos:', feErr.message);
                for (const b of frontendBackups) {
                    try {
                        if (fs.existsSync(b.backupPath)) {
                            fs.copyFileSync(b.backupPath, b.fullPath);
                            fs.unlinkSync(b.backupPath);
                        }
                    } catch (_) {}
                }
                if (backendFiles.length === 0) {
                    return {
                        success: false,
                        error: `El cambio en frontend sheeritpage falló la compilación (npm run build) y fue revertido automáticamente: ${(feErr.message || '').split('\n')[0].slice(0, 180)}`
                    };
                }
            }
        }

        // 3. Si hay cambios en Backend (whatbot): correr npm test como gate obligatorio antes de commit + push
        if (backendFiles.length > 0) {
            const testResult = runBackendRegressionTests();
            if (!testResult.ok) {
                restoreBackups(backendBackups);
                console.error('[Antigravity CLI] ❌ Pruebas de regresión (npm test) fallaron. Cambios en backend revertidos.');
                if (commitHashes.length === 0) {
                    return {
                        success: false,
                        error: `Las pruebas de regresión (npm test) fallaron y los cambios fueron revertidos automáticamente:\n${testResult.errorSummary}`,
                        commitHash: null,
                        pushed: false,
                        model: GEMINI_MODEL
                    };
                }
            } else {
                cleanupBackups(backendBackups);
                if (!testResult.skipped) {
                    console.log('[Antigravity CLI] ✅ Pruebas de regresión (npm test) superadas.');
                }
                const beCommit = commitAndPushRepo(REPO_DIR, backendFiles, 'whatbot');
                if (beCommit.hash) {
                    commitHashes.push(beCommit.hash);
                    if (beCommit.pushed) pushed = true;
                    changedFiles.push(...backendFiles);
                }
            }
        } else {
            cleanupBackups(backendBackups);
        }

        if (commitHashes.length === 0) {
            console.warn('[Antigravity CLI] ⚠️ No se detectó ninguna modificación de código real en los archivos.');
            return {
                success: false,
                error: 'No se identificaron modificaciones de código concretas en los archivos del repositorio. No se generó ningún commit en blanco.',
                commitHash: null,
                pushed: false,
                model: GEMINI_MODEL
            };
        }

        return {
            success: true,
            commitHash: commitHashes.join(' + '),
            commitMessage,
            changedFiles,
            pushed,
            frontendDeployed,
            model: GEMINI_MODEL
        };
    } catch (err) {
        console.error('[Antigravity CLI] ❌ Error ejecutando commit/push:', err.message);
        cleanupBackups(backendBackups);
        cleanupBackups(frontendBackups);
        try {
            // Revertir cambios en Git si falló el commit o push para no dejar el working tree sucio
            execSync('git reset --hard HEAD && git clean -fd', { cwd: REPO_DIR });
        } catch (_) {}
        return {
            success: false,
            error: err.message,
            commitHash: null,
            pushed: false,
            model: GEMINI_MODEL
        };
    }
}

// Ejecución directa por terminal CLI (ej: agy-fix "descripcion")
if (require.main === module) {
    const args = process.argv.slice(2);
    const query = args.join(' ').trim() || "Auditoría general de errores";
    (async () => {
        console.log(`[Antigravity CLI] 🧠 Analizando con ${AGY_MODEL}: "${query}"`);
        try {
            const answer = await callAgyCli(`Analiza este requerimiento o error en el proyecto whatbot: "${query}". Describe la solución técnica.`);
            console.log('\n--- DIAGNÓSTICO ANTIGRAVITY CLI ---');
            console.log(answer);
        } catch (e) {
            console.error('Error:', e.message);
        }
    })();
}

module.exports = {
    callGemini38Flash: callAgyCli,
    callAgyCli,
    callGemini38FlashHttp,
    extractJsonFromAgyOutput,
    executeFixAndCommit,
    applyCodeModifications,
    getLastCliErrorDetails,
    GEMINI_MODEL: AGY_MODEL
};

