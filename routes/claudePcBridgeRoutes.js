const express = require('express');
const crypto = require('crypto');

const LONG_POLL_MS = 25000;
const ONLINE_GRACE_MS = 45000;
const TOOL_TIMEOUT_MS = 95000;
const CLI_KEY_REGEX = /^sk-sheerit-[a-f0-9]{48}$/;

// Registro en memoria de PCs conectados por userId
const bridgeRegistry = new Map();

const PC_BRIDGE_ANTHROPIC_TOOLS = [
  {
    name: 'pc_list_files',
    description:
      'Lista archivos y carpetas en el PC conectado del usuario. Úsalo para explorar directorios o ubicar archivos antes de leerlos o editarlos.',
    input_schema: {
      type: 'object',
      properties: {
        dirPath: {
          type: 'string',
          description: 'Ruta del directorio a listar (por defecto la carpeta activa del PC). Soporta ~ y rutas relativas.'
        },
        maxDepth: {
          type: 'number',
          description: 'Profundidad máxima de subcarpetas (1 a 4, por defecto 2).'
        }
      }
    }
  },
  {
    name: 'pc_read_file',
    description:
      'Lee el contenido de un archivo de texto en el PC conectado del usuario, con soporte opcional de rango de líneas.',
    input_schema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Ruta del archivo a leer (absoluta, con ~ o relativa a la carpeta activa).'
        },
        startLine: {
          type: 'number',
          description: 'Línea inicial (1-indexed, opcional).'
        },
        endLine: {
          type: 'number',
          description: 'Línea final inclusive (opcional).'
        }
      },
      required: ['filePath']
    }
  },
  {
    name: 'pc_write_file',
    description:
      'Crea un archivo nuevo o sobrescribe por completo un archivo en el PC conectado del usuario (crea carpetas padre si faltan).',
    input_schema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Ruta del archivo a crear o sobrescribir.'
        },
        content: {
          type: 'string',
          description: 'Contenido completo del archivo.'
        }
      },
      required: ['filePath', 'content']
    }
  },
  {
    name: 'pc_edit_file',
    description:
      'Reemplaza un bloque exacto de texto dentro de un archivo existente en el PC conectado del usuario.',
    input_schema: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: 'Ruta del archivo existente a modificar.'
        },
        target: {
          type: 'string',
          description: 'Texto exacto actual que se desea reemplazar (incluyendo indentación y saltos de línea).'
        },
        replacement: {
          type: 'string',
          description: 'Nuevo texto que reemplazará al target.'
        }
      },
      required: ['filePath', 'target', 'replacement']
    }
  },
  {
    name: 'pc_run_command',
    description:
      'Ejecuta un comando de terminal en el PC conectado del usuario (por ejemplo npm test, git status, python, ls, dir, scripts) y devuelve stdout/stderr.',
    input_schema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Comando exacto de shell a ejecutar.'
        },
        cwd: {
          type: 'string',
          description: 'Directorio de trabajo opcional (por defecto la carpeta activa del PC).'
        },
        timeoutSec: {
          type: 'number',
          description: 'Timeout máximo en segundos (entre 5 y 85, por defecto 45).'
        }
      },
      required: ['command']
    }
  }
];

function getOrCreateBridgeState(userId) {
  let state = bridgeRegistry.get(userId);
  if (!state) {
    state = {
      userId,
      hostname: '',
      platform: '',
      cwd: '',
      homeDir: '',
      version: '',
      lastSeenAt: 0,
      queue: [],
      pendingWaiter: null,
      inflight: new Map()
    };
    bridgeRegistry.set(userId, state);
  }
  return state;
}

function isPcBridgeOnline(userId) {
  const state = bridgeRegistry.get(Number(userId));
  if (!state) return false;
  return Boolean(state.pendingWaiter) || Date.now() - state.lastSeenAt < ONLINE_GRACE_MS;
}

function getPcBridgeInfo(userId) {
  const state = bridgeRegistry.get(Number(userId));
  if (!state) {
    return {
      online: false,
      hostname: null,
      platform: null,
      cwd: null,
      homeDir: null,
      version: null,
      lastSeenAt: null
    };
  }
  return {
    online: isPcBridgeOnline(userId),
    hostname: state.hostname || null,
    platform: state.platform || null,
    cwd: state.cwd || null,
    homeDir: state.homeDir || null,
    version: state.version || null,
    lastSeenAt: state.lastSeenAt ? new Date(state.lastSeenAt).toISOString() : null
  };
}

function disconnectPcBridge(userId) {
  const uid = Number(userId);
  const state = bridgeRegistry.get(uid);
  if (!state) return;
  if (state.pendingWaiter) {
    clearTimeout(state.pendingWaiter.timer);
    try {
      if (!state.pendingWaiter.res.headersSent) {
        state.pendingWaiter.res.status(401).json({ success: false, message: 'Bridge desconectado.' });
      }
    } catch {}
    state.pendingWaiter = null;
  }
  for (const [, entry] of state.inflight.entries()) {
    clearTimeout(entry.timer);
    entry.resolve({ ok: false, error: 'Conexión del PC cerrada o llave rotada.' });
  }
  state.inflight.clear();
  state.queue = [];
  bridgeRegistry.delete(uid);
}

function dispatchPcToolCall(userId, toolName, input = {}) {
  const uid = Number(userId);
  if (!isPcBridgeOnline(uid)) {
    return Promise.resolve({
      ok: false,
      error: 'El PC del usuario no está conectado en este momento. Pídele abrir o ejecutar el conector de "Conectar PC".'
    });
  }

  const state = getOrCreateBridgeState(uid);
  const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
  const job = {
    jobId,
    toolName,
    input: input && typeof input === 'object' ? input : {},
    createdAt: Date.now()
  };

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.inflight.delete(jobId);
      resolve({
        ok: false,
        error: `Tiempo de espera agotado (${Math.round(TOOL_TIMEOUT_MS / 1000)}s) ejecutando ${toolName} en el PC.`
      });
    }, TOOL_TIMEOUT_MS);

    state.inflight.set(jobId, { resolve, timer });

    if (state.pendingWaiter) {
      const waiter = state.pendingWaiter;
      state.pendingWaiter = null;
      clearTimeout(waiter.timer);
      try {
        waiter.res.json({ jobs: [job] });
        return;
      } catch {
        // fallback to queue if response write failed
      }
    }
    state.queue.push(job);
  });
}

function buildBridgeAgentScript() {
  return `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { exec } from 'node:child_process';

const HOME = os.homedir();
const CONFIG_DIR = path.join(HOME, '.sheerit-claude');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const BRIDGE_VERSION = '1.0.0';
const IGNORE_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', '.cache', '__pycache__', '.venv', 'venv']);

function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) {
    console.error('[Sheerit PC Bridge] No existe config.json en', CONFIG_FILE);
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
}

function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

function expandPath(rawPath, currentCwd) {
  const base = currentCwd && fs.existsSync(currentCwd) ? currentCwd : HOME;
  if (!rawPath || typeof rawPath !== 'string') return base;
  const trimmed = rawPath.trim();
  if (trimmed === '~') return HOME;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\\\')) {
    return path.join(HOME, trimmed.slice(2));
  }
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(base, trimmed);
}

function listFilesRecursive(rootDir, maxDepth = 2) {
  const results = [];
  const limit = 300;
  const depthCap = Math.max(1, Math.min(4, Number(maxDepth) || 2));

  function walk(dir, depth) {
    if (results.length >= limit || depth > depthCap) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      results.push({ path: dir, error: e.message });
      return;
    }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (results.length >= limit) break;
      const full = path.join(dir, ent.name);
      const rel = path.relative(rootDir, full) || ent.name;
      if (ent.isDirectory()) {
        results.push(rel + '/');
        if (!IGNORE_DIRS.has(ent.name) && depth < depthCap) {
          walk(full, depth + 1);
        }
      } else {
        results.push(rel);
      }
    }
  }

  walk(rootDir, 1);
  return results;
}

async function executeJob(job, cfg) {
  const { toolName, input = {} } = job;
  let currentCwd = cfg.cwd && fs.existsSync(cfg.cwd) ? cfg.cwd : HOME;

  try {
    if (toolName === 'pc_set_cwd') {
      const target = expandPath(input.dirPath, currentCwd);
      if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
        return { ok: false, error: 'La carpeta no existe: ' + target, cwd: currentCwd };
      }
      cfg.cwd = target;
      saveConfig(cfg);
      return { ok: true, output: 'Carpeta activa cambiada a: ' + target, cwd: target };
    }

    if (toolName === 'pc_list_files') {
      const target = expandPath(input.dirPath, currentCwd);
      if (!fs.existsSync(target)) {
        return { ok: false, error: 'Directorio no encontrado: ' + target, cwd: currentCwd };
      }
      const stat = fs.statSync(target);
      if (!stat.isDirectory()) {
        return { ok: false, error: 'La ruta no es un directorio: ' + target, cwd: currentCwd };
      }
      const items = listFilesRecursive(target, input.maxDepth);
      const header = 'Directorio: ' + target + ' (' + items.length + ' elementos mostrados)';
      return { ok: true, output: header + '\\n' + items.join('\\n'), cwd: currentCwd };
    }

    if (toolName === 'pc_read_file') {
      const target = expandPath(input.filePath, currentCwd);
      if (!fs.existsSync(target)) {
        return { ok: false, error: 'Archivo no encontrado: ' + target, cwd: currentCwd };
      }
      const stat = fs.statSync(target);
      if (stat.isDirectory()) {
        return { ok: false, error: 'La ruta es una carpeta, usa pc_list_files: ' + target, cwd: currentCwd };
      }
      if (stat.size > 2 * 1024 * 1024) {
        return { ok: false, error: 'El archivo pesa ' + stat.size + ' bytes (>2MB). Usa pc_read_file con líneas o comandos head/tail.', cwd: currentCwd };
      }
      const raw = fs.readFileSync(target, 'utf8');
      const lines = raw.split('\\n');
      const start = Math.max(1, Number(input.startLine) || 1);
      const end = Math.min(lines.length, Number(input.endLine) || Math.min(lines.length, start + 399));
      const numbered = lines.slice(start - 1, end).map((ln, idx) => (start + idx) + ': ' + ln).join('\\n');
      return {
        ok: true,
        output: 'Archivo: ' + target + ' (líneas ' + start + '-' + end + ' de ' + lines.length + ')\\n' + numbered.slice(0, 45000),
        cwd: currentCwd
      };
    }

    if (toolName === 'pc_write_file') {
      const target = expandPath(input.filePath, currentCwd);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const content = String(input.content ?? '');
      fs.writeFileSync(target, content, 'utf8');
      return { ok: true, output: 'Archivo guardado correctamente (' + content.length + ' caracteres): ' + target, cwd: currentCwd };
    }

    if (toolName === 'pc_edit_file') {
      const target = expandPath(input.filePath, currentCwd);
      if (!fs.existsSync(target)) {
        return { ok: false, error: 'Archivo no encontrado: ' + target, cwd: currentCwd };
      }
      const original = fs.readFileSync(target, 'utf8');
      const findStr = String(input.target ?? '');
      const repStr = String(input.replacement ?? '');
      if (!findStr || !original.includes(findStr)) {
        return { ok: false, error: 'No se encontró exactamente el bloque target en ' + target, cwd: currentCwd };
      }
      const updated = original.replace(findStr, repStr);
      fs.writeFileSync(target, updated, 'utf8');
      return { ok: true, output: 'Archivo editado correctamente: ' + target, cwd: currentCwd };
    }

    if (toolName === 'pc_run_command') {
      const cmd = String(input.command || '').trim();
      if (!cmd) return { ok: false, error: 'Comando vacío.', cwd: currentCwd };
      const runCwd = expandPath(input.cwd, currentCwd);
      const timeoutMs = Math.max(5000, Math.min(85000, (Number(input.timeoutSec) || 45) * 1000));
      return await new Promise((resolve) => {
        exec(
          cmd,
          { cwd: fs.existsSync(runCwd) ? runCwd : HOME, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
          (err, stdout, stderr) => {
            const out = [
              stdout ? 'STDOUT:\\n' + stdout : '',
              stderr ? 'STDERR:\\n' + stderr : '',
              err ? 'EXIT CODE: ' + (err.code ?? err.signal ?? 'error') + ' (' + err.message + ')' : 'EXIT CODE: 0'
            ]
              .filter(Boolean)
              .join('\\n\\n');
            resolve({ ok: !err, output: out.slice(0, 45000), cwd: currentCwd });
          }
        );
      });
    }

    return { ok: false, error: 'Herramienta desconocida: ' + toolName, cwd: currentCwd };
  } catch (err) {
    return { ok: false, error: err?.message || String(err), cwd: currentCwd };
  }
}

async function main() {
  let cfg = loadConfig();
  const baseUrl = String(cfg.baseUrl || 'https://sheerit.co/api/claude-code').replace(/\\/$/, '');
  console.log('[Sheerit PC Bridge] Conectado como', os.hostname(), '->' , baseUrl);

  while (true) {
    cfg = loadConfig();
    const cwd = cfg.cwd && fs.existsSync(cfg.cwd) ? cfg.cwd : HOME;
    try {
      const qs = new URLSearchParams({
        hostname: os.hostname(),
        platform: process.platform + '/' + process.arch,
        cwd,
        homeDir: HOME,
        version: BRIDGE_VERSION
      });
      const res = await fetch(baseUrl + '/bridge/poll?' + qs.toString(), {
        headers: { 'x-api-key': cfg.apiKey }
      });

      if (res.status === 401 || res.status === 403) {
        console.error('[Sheerit PC Bridge] Llave inválida, suspendida o deshabilitada (HTTP ' + res.status + '). Deteniendo agente.');
        process.exit(1);
      }

      if (!res.ok) {
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }

      const data = await res.json();
      const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
      for (const job of jobs) {
        const result = await executeJob(job, cfg);
        await fetch(baseUrl + '/bridge/result', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': cfg.apiKey
          },
          body: JSON.stringify({
            jobId: job.jobId,
            ok: Boolean(result.ok),
            output: result.output || '',
            error: result.error || '',
            cwd: result.cwd || cwd
          })
        }).catch(() => {});
      }
    } catch {
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

main();
`;
}

function buildMacLinuxSetupScript({ apiKey, baseUrl }) {
  return `#!/usr/bin/env bash
set -euo pipefail

API_KEY='${apiKey}'
BASE_URL='${baseUrl}'
SHEERIT_DIR="$HOME/.sheerit-claude"
CLAUDE_DIR="$HOME/.claude"

echo "✨ Configurando Claude Workspace & Claude Code CLI en tu PC..."

if ! command -v node >/dev/null 2>&1; then
  echo "❌ Necesitas Node.js 18 o superior para ejecutar el puente en tu PC."
  echo "   Descárgalo gratis en: https://nodejs.org"
  exit 1
fi

NODE_MAJOR=$(node -e "console.log(process.versions.node.split('.')[0])")
if [ "\${NODE_MAJOR:-0}" -lt 18 ]; then
  echo "❌ Tu Node.js es v$NODE_MAJOR. Actualiza a Node.js 18+ desde https://nodejs.org"
  exit 1
fi

mkdir -p "$SHEERIT_DIR" "$CLAUDE_DIR"
chmod 700 "$SHEERIT_DIR"

DEFAULT_CWD="$(pwd)"
cat > "$SHEERIT_DIR/config.json" <<EOF
{
  "apiKey": "$API_KEY",
  "baseUrl": "$BASE_URL",
  "cwd": "$DEFAULT_CWD"
}
EOF
chmod 600 "$SHEERIT_DIR/config.json"

curl -fsSL "$BASE_URL/bridge.mjs" -o "$SHEERIT_DIR/bridge.mjs"
chmod +x "$SHEERIT_DIR/bridge.mjs"

node -e '
const fs = require("fs");
const p = process.env.HOME + "/.claude/settings.json";
let data = {};
try { if (fs.existsSync(p)) data = JSON.parse(fs.readFileSync(p, "utf8")) || {}; } catch {}
data.env = Object.assign({}, data.env || {}, {
  ANTHROPIC_BASE_URL: process.argv[1],
  ANTHROPIC_API_KEY: process.argv[2]
});
fs.writeFileSync(p, JSON.stringify(data, null, 2));
' "$BASE_URL" "$API_KEY"

for RC_FILE in "$HOME/.zshrc" "$HOME/.bashrc"; do
  touch "$RC_FILE"
  node -e '
const fs = require("fs");
const rc = process.argv[1];
const base = process.argv[2];
const key = process.argv[3];
const markerStart = "# >>> sheerit-claude-code >>>";
const markerEnd = "# <<< sheerit-claude-code <<<";
let text = fs.existsSync(rc) ? fs.readFileSync(rc, "utf8") : "";
const block = markerStart + "\\nexport ANTHROPIC_BASE_URL=\\"" + base + "\\"\\nexport ANTHROPIC_API_KEY=\\"" + key + "\\"\\n" + markerEnd;
const re = new RegExp(markerStart + "[\\\\s\\\\S]*?" + markerEnd, "g");
if (re.test(text)) {
  text = text.replace(re, block);
} else {
  text = text.replace(/\\n*$/, "") + "\\n\\n" + block + "\\n";
}
fs.writeFileSync(rc, text);
' "$RC_FILE" "$BASE_URL" "$API_KEY"
done

OS_NAME="$(uname -s)"
NODE_BIN="$(command -v node)"

if [ "$OS_NAME" = "Darwin" ]; then
  PLIST="$HOME/Library/LaunchAgents/co.sheerit.claude-bridge.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  launchctl unload "$PLIST" >/dev/null 2>&1 || true
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>co.sheerit.claude-bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$SHEERIT_DIR/bridge.mjs</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$SHEERIT_DIR/bridge.log</string>
  <key>StandardErrorPath</key>
  <string>$SHEERIT_DIR/bridge.err.log</string>
</dict>
</plist>
EOF
  launchctl load -w "$PLIST"
else
  if command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
    mkdir -p "$HOME/.config/systemd/user"
    cat > "$HOME/.config/systemd/user/sheerit-claude-bridge.service" <<EOF
[Unit]
Description=Sheerit Claude PC Bridge
After=network-online.target

[Service]
ExecStart=$NODE_BIN $SHEERIT_DIR/bridge.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable --now sheerit-claude-bridge.service
  else
    pkill -f "$SHEERIT_DIR/bridge.mjs" >/dev/null 2>&1 || true
    nohup "$NODE_BIN" "$SHEERIT_DIR/bridge.mjs" > "$SHEERIT_DIR/bridge.log" 2>&1 &
  fi
fi

echo ""
echo "✅ ¡Listo! Tu PC quedó conectado para siempre con sheerit.co/claude."
echo "   • Desde la web (sheerit.co/claude) Claude ya puede ver y editar archivos en: $DEFAULT_CWD"
echo "   • En terminal ya puedes usar Claude Code CLI (claude) con tu mismo saldo mensual."
`;
}

function buildWindowsSetupScript({ apiKey, baseUrl }) {
  return `$ErrorActionPreference = "Stop"

$ApiKey = '${apiKey}'
$BaseUrl = '${baseUrl}'
$SheeritDir = Join-Path $env:USERPROFILE ".sheerit-claude"
$ClaudeDir = Join-Path $env:USERPROFILE ".claude"

Write-Host "Configurando Claude Workspace y Claude Code CLI en Windows..." -ForegroundColor Cyan

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Host "Necesitas Node.js 18 o superior: https://nodejs.org" -ForegroundColor Red
  exit 1
}

New-Item -ItemType Directory -Force -Path $SheeritDir | Out-Null
New-Item -ItemType Directory -Force -Path $ClaudeDir | Out-Null

$defaultCwd = (Get-Location).Path
$cfg = @{
  apiKey = $ApiKey
  baseUrl = $BaseUrl
  cwd = $defaultCwd
} | ConvertTo-Json -Depth 4
Set-Content -Path (Join-Path $SheeritDir "config.json") -Value $cfg -Encoding UTF8

Invoke-WebRequest -Uri "$BaseUrl/bridge.mjs" -OutFile (Join-Path $SheeritDir "bridge.mjs") -UseBasicParsing

$settingsPath = Join-Path $ClaudeDir "settings.json"
$settings = @{}
if (Test-Path $settingsPath) {
  try { $settings = Get-Content $settingsPath -Raw | ConvertFrom-Json -AsHashtable } catch { $settings = @{} }
}
if (-not $settings.ContainsKey("env") -or -not $settings["env"]) { $settings["env"] = @{} }
$settings["env"]["ANTHROPIC_BASE_URL"] = $BaseUrl
$settings["env"]["ANTHROPIC_API_KEY"] = $ApiKey
Set-Content -Path $settingsPath -Value ($settings | ConvertTo-Json -Depth 6) -Encoding UTF8

[Environment]::SetEnvironmentVariable("ANTHROPIC_BASE_URL", $BaseUrl, "User")
[Environment]::SetEnvironmentVariable("ANTHROPIC_API_KEY", $ApiKey, "User")
$env:ANTHROPIC_BASE_URL = $BaseUrl
$env:ANTHROPIC_API_KEY = $ApiKey

$nodePath = $nodeCmd.Source
$bridgePath = Join-Path $SheeritDir "bridge.mjs"
$startupDir = [Environment]::GetFolderPath("Startup")
$vbsPath = Join-Path $startupDir "SheeritClaudeBridge.vbs"

Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*bridge.mjs*" } | ForEach-Object {
  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}

$vbsLines = @(
  'Set WshShell = CreateObject("WScript.Shell")',
  ('WshShell.Run """' + $nodePath + '"" """' + $bridgePath + '""", 0, False')
)
Set-Content -Path $vbsPath -Value $vbsLines -Encoding ASCII

Start-Process -FilePath "wscript.exe" -ArgumentList ('"' + $vbsPath + '"')

Write-Host ""
Write-Host "Listo! Tu PC quedo conectado con sheerit.co/claude." -ForegroundColor Green
Write-Host "Carpeta activa: $defaultCwd" -ForegroundColor Gray
`;
}

function mapProxyModel(requestedModel, allowedModels, defaultModel) {
  const raw = String(requestedModel || '').trim().toLowerCase();
  const allowed = Array.isArray(allowedModels) && allowedModels.length > 0
    ? allowedModels
    : ['claude-sonnet-5-5', 'claude-haiku-5-5'];

  let target = defaultModel || allowed[0] || 'claude-sonnet-5-5';
  if (raw.includes('haiku')) {
    target = allowed.includes('claude-haiku-5-5') ? 'claude-haiku-5-5' : allowed[0];
  } else if (raw.includes('opus')) {
    target = allowed.includes('claude-opus-5-5')
      ? 'claude-opus-5-5'
      : (allowed.includes('claude-sonnet-5-5') ? 'claude-sonnet-5-5' : allowed[0]);
  } else if (raw.includes('fable') && allowed.includes('claude-fable-5-2')) {
    target = 'claude-fable-5-2';
  } else if (raw.includes('sonnet')) {
    target = allowed.includes('claude-sonnet-5-5') ? 'claude-sonnet-5-5' : allowed[0];
  } else if (allowed.includes(requestedModel)) {
    target = requestedModel;
  }

  return target;
}

function registerClaudePcBridgeRoutes(app, deps) {
  const {
    pool,
    CLAUDE_MODELS,
    DEFAULT_CLAUDE_MODEL,
    ensureClaudeWorkspaceTables,
    resolveAnthropicApiKey,
    getUserQuotaSnapshot,
    parseAllowedModels,
    computeCostUsd,
    requireClaudeUser,
    ensureUserCliApiKey,
    hashCliKey
  } = deps;

  async function authenticateCliApiKey(req, res, next) {
    try {
      await ensureClaudeWorkspaceTables();
      const headerKey = String(req.headers['x-api-key'] || '').trim();
      const authHeader = String(req.headers.authorization || '').trim();
      const bearerKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const queryKey = String(req.query?.token || '').trim();
      const rawKey = headerKey || bearerKey || queryKey;

      const isAnthropicEndpoint = req.path.includes('/v1/') || req.path.endsWith('/messages');
      const sendErr = (status, type, message) => {
        if (isAnthropicEndpoint) {
          return res.status(status).json({ type: 'error', error: { type, message } });
        }
        return res.status(status).json({ success: false, message });
      };

      if (!rawKey || !rawKey.startsWith('sk-sheerit-') || rawKey.length < 20) {
        return sendErr(401, 'authentication_error', 'API Key de Sheerit inválida o ausente.');
      }

      const hash = hashCliKey(rawKey);
      const [rows] = await pool.query(
        'SELECT * FROM claude_workspace_users WHERE cli_api_key_hash = ? LIMIT 1',
        [hash]
      );
      if (!rows || rows.length === 0) {
        return sendErr(401, 'authentication_error', 'API Key no encontrada o rotada.');
      }
      const user = rows[0];

      if (user.status === 'suspended') {
        return sendErr(403, 'permission_error', 'Tu acceso en Sheerit está suspendido.');
      }
      if (user.expires_at && new Date(user.expires_at).getTime() < Date.now()) {
        if (user.status !== 'expired') {
          await pool.query("UPDATE claude_workspace_users SET status = 'expired' WHERE id = ?", [user.id]).catch(() => {});
        }
        return sendErr(403, 'permission_error', 'Tu plan ha vencido. Renuévalo en Sheerit para continuar.');
      }
      if (user.status === 'expired') {
        return sendErr(403, 'permission_error', 'Tu plan ha vencido.');
      }
      if (Number(user.cli_enabled ?? 1) !== 1) {
        return sendErr(403, 'permission_error', 'El acceso CLI / Puente PC está deshabilitado para tu usuario.');
      }

      req.cliUser = user;
      req.cliApiKey = rawKey;
      next();
    } catch (err) {
      res.status(500).json({ type: 'error', error: { type: 'api_error', message: err.message } });
    }
  }

  function buildPcLinkPayload(user, apiKey, prefix, req) {
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'sheerit.co').split(',')[0].trim();
    const origin = host.includes('localhost') || host.includes('127.0.0.1')
      ? `${proto}://${host}`
      : 'https://sheerit.co';
    const baseUrl = `${origin}/api/claude-code`;
    return {
      cliEnabled: Number(user.cli_enabled ?? 1) === 1,
      apiKey,
      apiKeyPrefix: prefix,
      baseUrl,
      setupCommands: {
        macLinux: `curl -fsSL "${baseUrl}/setup.sh?token=${apiKey}" | bash`,
        windows: `powershell -ExecutionPolicy Bypass -Command "iex (irm '${baseUrl}/setup.ps1?token=${apiKey}')"`
      },
      bridge: getPcBridgeInfo(user.id)
    };
  }

  // ==========================================
  // 1. RUTAS WORKSPACE USUARIO (/api/claude-workspace/pc-link*)
  // ==========================================

  app.get('/api/claude-workspace/pc-link', requireClaudeUser, async (req, res) => {
    try {
      const { apiKey, prefix } = await ensureUserCliApiKey(req.claudeUser);
      res.json({
        success: true,
        ...buildPcLinkPayload(req.claudeUser, apiKey, prefix, req)
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/claude-workspace/pc-link/rotate', requireClaudeUser, async (req, res) => {
    try {
      const { apiKey, prefix } = await ensureUserCliApiKey(req.claudeUser, { forceRotate: true });
      disconnectPcBridge(req.claudeUser.id);
      res.json({
        success: true,
        ...buildPcLinkPayload(req.claudeUser, apiKey, prefix, req)
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/claude-workspace/pc-link/cwd', express.json(), requireClaudeUser, async (req, res) => {
    try {
      const dirPath = String(req.body?.dirPath || '').trim();
      if (!dirPath) {
        return res.status(400).json({ success: false, message: 'Indica la ruta de la carpeta.' });
      }
      const result = await dispatchPcToolCall(req.claudeUser.id, 'pc_set_cwd', { dirPath });
      if (!result.ok) {
        return res.status(400).json({ success: false, message: result.error || 'No se pudo cambiar la carpeta.' });
      }
      const state = bridgeRegistry.get(req.claudeUser.id);
      if (state && result.cwd) {
        state.cwd = result.cwd;
      }
      res.json({ success: true, cwd: result.cwd, bridge: getPcBridgeInfo(req.claudeUser.id) });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ==========================================
  // 2. SCRIPTS DE INSTALACIÓN EN 1 PASO Y PUENTE
  // ==========================================

  app.get('/api/claude-code/bridge.mjs', (req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(buildBridgeAgentScript());
  });

  app.get('/api/claude-code/setup.sh', authenticateCliApiKey, (req, res) => {
    if (!CLI_KEY_REGEX.test(req.cliApiKey)) {
      return res.status(400).type('text/plain').send('echo "Token inválido" && exit 1');
    }
    const baseUrl = 'https://sheerit.co/api/claude-code';
    res.setHeader('Content-Type', 'text/x-shellscript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(buildMacLinuxSetupScript({ apiKey: req.cliApiKey, baseUrl }));
  });

  app.get('/api/claude-code/setup.ps1', authenticateCliApiKey, (req, res) => {
    if (!CLI_KEY_REGEX.test(req.cliApiKey)) {
      return res.status(400).type('text/plain').send('Write-Host "Token invalido"');
    }
    const baseUrl = 'https://sheerit.co/api/claude-code';
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(buildWindowsSetupScript({ apiKey: req.cliApiKey, baseUrl }));
  });

  // ==========================================
  // 3. LONG-POLL BRIDGE DEL PC
  // ==========================================

  app.get('/api/claude-code/bridge/poll', authenticateCliApiKey, (req, res) => {
    const user = req.cliUser;
    const state = getOrCreateBridgeState(user.id);
    state.hostname = String(req.query?.hostname || state.hostname || 'PC').slice(0, 120);
    state.platform = String(req.query?.platform || state.platform || '').slice(0, 60);
    state.cwd = String(req.query?.cwd || state.cwd || '').slice(0, 500);
    state.homeDir = String(req.query?.homeDir || state.homeDir || '').slice(0, 300);
    state.version = String(req.query?.version || state.version || '1.0.0').slice(0, 32);
    state.lastSeenAt = Date.now();

    if (state.queue.length > 0) {
      const jobs = state.queue.splice(0, state.queue.length);
      return res.json({ jobs });
    }

    if (state.pendingWaiter) {
      clearTimeout(state.pendingWaiter.timer);
      try {
        if (!state.pendingWaiter.res.headersSent) {
          state.pendingWaiter.res.json({ jobs: [] });
        }
      } catch {}
      state.pendingWaiter = null;
    }

    const timer = setTimeout(() => {
      if (state.pendingWaiter && state.pendingWaiter.res === res) {
        state.pendingWaiter = null;
        state.lastSeenAt = Date.now();
        if (!res.headersSent) {
          res.json({ jobs: [] });
        }
      }
    }, LONG_POLL_MS);

    state.pendingWaiter = { res, timer };

    req.on('close', () => {
      if (state.pendingWaiter && state.pendingWaiter.res === res) {
        clearTimeout(state.pendingWaiter.timer);
        state.pendingWaiter = null;
      }
    });
  });

  app.post('/api/claude-code/bridge/result', express.json({ limit: '5mb' }), authenticateCliApiKey, (req, res) => {
    const user = req.cliUser;
    const state = getOrCreateBridgeState(user.id);
    state.lastSeenAt = Date.now();
    const { jobId, ok, output = '', error = '', cwd = null } = req.body || {};
    if (cwd) state.cwd = String(cwd).slice(0, 500);

    const entry = state.inflight.get(String(jobId || ''));
    if (entry) {
      clearTimeout(entry.timer);
      state.inflight.delete(String(jobId || ''));
      entry.resolve({
        ok: Boolean(ok),
        output: String(output || ''),
        error: String(error || ''),
        cwd: state.cwd || null
      });
    }
    res.json({ success: true });
  });

  // ==========================================
  // 4. PROXY COMPATIBLE CON ANTHROPIC PARA CLAUDE CODE CLI
  // ==========================================

  app.get(['/api/claude-code/v1/models', '/api/claude-code/models'], authenticateCliApiKey, (req, res) => {
    const allowedIds = parseAllowedModels(req.cliUser.allowed_models);
    const data = CLAUDE_MODELS.filter((m) => allowedIds.includes(m.id)).map((m) => ({
      id: m.id,
      type: 'model',
      display_name: m.name,
      created_at: '2026-01-01T00:00:00Z'
    }));
    res.json({ data, has_more: false, first_id: data[0]?.id || null, last_id: data[data.length - 1]?.id || null });
  });

  app.post(['/api/claude-code/v1/messages/count_tokens', '/api/claude-code/messages/count_tokens'], express.json({ limit: '20mb' }), authenticateCliApiKey, async (req, res) => {
    try {
      const apiCfg = await resolveAnthropicApiKey();
      if (!apiCfg.key) {
        return res.status(503).json({
          type: 'error',
          error: { type: 'api_error', message: 'API Key maestra de Anthropic no configurada en Sheerit.' }
        });
      }
      const allowed = parseAllowedModels(req.cliUser.allowed_models);
      const mappedModel = mapProxyModel(req.body?.model, allowed, DEFAULT_CLAUDE_MODEL);
      const payload = { ...(req.body || {}), model: mappedModel };

      const upstream = await fetch('https://api.anthropic.com/v1/messages/count_tokens', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiCfg.key,
          'anthropic-version': String(req.headers['anthropic-version'] || '2023-06-01'),
          ...(req.headers['anthropic-beta'] ? { 'anthropic-beta': String(req.headers['anthropic-beta']) } : {})
        },
        body: JSON.stringify(payload)
      });
      const text = await upstream.text();
      res.status(upstream.status).type('application/json').send(text);
    } catch (err) {
      res.status(500).json({ type: 'error', error: { type: 'api_error', message: err.message } });
    }
  });

  app.post(['/api/claude-code/v1/messages', '/api/claude-code/messages'], express.json({ limit: '25mb' }), authenticateCliApiKey, async (req, res) => {
    try {
      const user = req.cliUser;
      const quota = await getUserQuotaSnapshot(user);
      if (quota.messagesRemainingToday <= 0) {
        return res.status(429).json({
          type: 'error',
          error: {
            type: 'rate_limit_error',
            message: `Alcanzaste tu límite diario de ${quota.dailyLimit} mensajes en Sheerit.`
          }
        });
      }
      if (quota.remainingBudgetUsd <= 0) {
        return res.status(429).json({
          type: 'error',
          error: {
            type: 'rate_limit_error',
            message: `Agotaste tu saldo mensual ($${quota.monthlyBudgetCop.toLocaleString('es-CO')} COP). Escríbenos por WhatsApp para recargar.`
          }
        });
      }

      const apiCfg = await resolveAnthropicApiKey();
      if (!apiCfg.key) {
        return res.status(503).json({
          type: 'error',
          error: { type: 'api_error', message: 'API Key maestra de Anthropic no configurada en Sheerit.' }
        });
      }

      const allowed = parseAllowedModels(user.allowed_models);
      const mappedModel = mapProxyModel(req.body?.model, allowed, DEFAULT_CLAUDE_MODEL);
      const isStream = Boolean(req.body?.stream);
      const upstreamPayload = { ...(req.body || {}), model: mappedModel };

      const abortController = new AbortController();
      req.on('close', () => {
        if (!res.writableEnded) abortController.abort();
      });

      const upstream = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiCfg.key,
          'anthropic-version': String(req.headers['anthropic-version'] || '2023-06-01'),
          ...(req.headers['anthropic-beta'] ? { 'anthropic-beta': String(req.headers['anthropic-beta']) } : {})
        },
        body: JSON.stringify(upstreamPayload),
        signal: abortController.signal
      });

      if (!upstream.ok || !isStream) {
        const text = await upstream.text();
        if (upstream.ok) {
          try {
            const parsed = JSON.parse(text);
            if (parsed?.usage) {
              const inTok = Number(parsed.usage.input_tokens || 0);
              const outTok = Number(parsed.usage.output_tokens || 0);
              const cacheRead = Number(parsed.usage.cache_read_input_tokens || 0);
              const costUsd = computeCostUsd(mappedModel, inTok, outTok, cacheRead);
              await pool.query(
                `INSERT INTO claude_workspace_usage_logs
                 (user_id, conversation_id, model, input_tokens, output_tokens, cache_read_tokens, cost_usd)
                 VALUES (?, 'cli_proxy', ?, ?, ?, ?, ?)`,
                [user.id, mappedModel, inTok, outTok, cacheRead, costUsd]
              );
            }
          } catch {}
        }
        return res.status(upstream.status).type('application/json').send(text);
      }

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      const reader = upstream.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let sseBuf = '';
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));

        sseBuf += decoder.decode(value, { stream: true });
        const lines = sseBuf.split('\n');
        sseBuf = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const jsonStr = line.slice(5).trim();
          if (!jsonStr || jsonStr === '[DONE]') continue;
          try {
            const evt = JSON.parse(jsonStr);
            if (evt.type === 'message_start' && evt.message?.usage) {
              inputTokens = Number(evt.message.usage.input_tokens || inputTokens);
              cacheReadTokens = Number(evt.message.usage.cache_read_input_tokens || cacheReadTokens);
            } else if (evt.type === 'message_delta' && evt.usage) {
              outputTokens = Number(evt.usage.output_tokens || outputTokens);
            }
          } catch {}
        }
      }

      if (inputTokens > 0 || outputTokens > 0) {
        const costUsd = computeCostUsd(mappedModel, inputTokens, outputTokens, cacheReadTokens);
        await pool.query(
          `INSERT INTO claude_workspace_usage_logs
           (user_id, conversation_id, model, input_tokens, output_tokens, cache_read_tokens, cost_usd)
           VALUES (?, 'cli_proxy', ?, ?, ?, ?, ?)`,
          [user.id, mappedModel, inputTokens, outputTokens, cacheReadTokens, costUsd]
        ).catch(() => {});
      }
      res.end();
    } catch (err) {
      if (err.name === 'AbortError') {
        if (!res.writableEnded) res.end();
        return;
      }
      if (!res.headersSent) {
        res.status(500).json({ type: 'error', error: { type: 'api_error', message: err.message } });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });
}

module.exports = {
  registerClaudePcBridgeRoutes,
  PC_BRIDGE_ANTHROPIC_TOOLS,
  isPcBridgeOnline,
  getPcBridgeInfo,
  disconnectPcBridge,
  dispatchPcToolCall
};
