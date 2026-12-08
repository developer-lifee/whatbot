const express = require('express');
const crypto = require('crypto');

const LONG_POLL_MS = 25000;
const ONLINE_GRACE_MS = 45000;
const TOOL_TIMEOUT_MS = 95000;
const CLI_KEY_REGEX = /^sk-sheerit-[a-f0-9]{48}$/;

// Registro en memoria de PCs conectados por userId
const bridgeRegistry = new Map();
// Estado temporal OAuth 2.0 para servidores MCP remotos (state -> datos PKCE)
const pendingMcpOAuth = new Map();

function prunePendingMcpOAuth() {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [k, v] of pendingMcpOAuth.entries()) {
    if (!v || v.createdAt < cutoff) pendingMcpOAuth.delete(k);
  }
}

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

const PC_SCREEN_ANTHROPIC_TOOLS = [
  {
    name: 'pc_screenshot',
    description:
      'Toma una captura de pantalla actual del monitor principal del PC conectado del usuario y la devuelve como imagen junto con sus dimensiones (imgW x imgH). Úsala siempre antes de hacer clic o escribir en pantalla.',
    input_schema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'pc_mouse',
    description:
      'Controla el mouse en el PC conectado del usuario (mover, clic, doble clic, clic derecho o scroll). Usa coordenadas (x, y) relativas a la última captura de pc_screenshot.',
    input_schema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['move', 'click', 'double_click', 'right_click', 'scroll'],
          description: 'Acción de mouse a realizar.'
        },
        x: {
          type: 'number',
          description: 'Coordenada horizontal X en píxeles de la captura.'
        },
        y: {
          type: 'number',
          description: 'Coordenada vertical Y en píxeles de la captura.'
        },
        deltaY: {
          type: 'number',
          description: 'Solo para scroll: negativo baja, positivo sube (ej. -5 o 5).'
        }
      },
      required: ['action', 'x', 'y']
    }
  },
  {
    name: 'pc_keyboard',
    description:
      'Controla el teclado en el PC conectado del usuario: escribe texto literal (action: "type") o presiona una tecla/atajo (action: "key", ej. return, escape, tab, c con modifiers: ["command"]).',
    input_schema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['type', 'key'],
          description: '"type" para escribir texto completo; "key" para una tecla especial o atajo.'
        },
        text: {
          type: 'string',
          description: 'Texto a escribir cuando action es "type".'
        },
        key: {
          type: 'string',
          description: 'Tecla cuando action es "key" (ej: return, enter, escape, tab, delete, backspace, space, up, down, left, right, o una letra como a, c, v, l, t, w).'
        },
        modifiers: {
          type: 'array',
          items: { type: 'string', enum: ['command', 'control', 'alt', 'option', 'shift'] },
          description: 'Modificadores opcionales para atajos (ej. ["command"] en Mac o ["control"] en Windows).'
        }
      },
      required: ['action']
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
import { exec, execFile, spawn } from 'node:child_process';

const HOME = os.homedir();
const CONFIG_DIR = path.join(HOME, '.sheerit-claude');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const HUD_STATE_FILE = path.join(CONFIG_DIR, 'hud_state.json');
const BRIDGE_VERSION = '1.2.0';
const IGNORE_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', '.cache', '__pycache__', '.venv', 'venv']);
let lastScreenMeta = { logicalW: 1440, logicalH: 900, imgW: 1280, imgH: 800 };

let winWorkerProc = null;
let winWorkerBuf = '';
let winWorkerSeq = 0;
const winWorkerPending = new Map();
let winHudProc = null;
let winHudScriptReady = false;

function ensureWinWorkerScript() {
  if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const scriptPath = path.join(CONFIG_DIR, 'win_worker_v120.ps1');
  const lines = [
    '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
    "$sig = '[DllImport(\\"user32.dll\\")] public static extern bool SetCursorPos(int X, int Y); [DllImport(\\"user32.dll\\")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, UIntPtr e);'",
    '$winMouse = Add-Type -MemberDefinition $sig -Name WinMouseFast -Namespace Sheerit -PassThru',
    '$jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" } | Select-Object -First 1',
    '$encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)',
    '$encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]65)',
    'while (($line = [Console]::In.ReadLine()) -ne $null) {',
    '  if ([string]::IsNullOrWhiteSpace($line)) { continue }',
    '  $reqId = 0',
    '  try {',
    '    $req = $line | ConvertFrom-Json',
    '    $reqId = $req.id',
    '    if ($req.cmd -eq "screenshot") {',
    '      $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
    '      $bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)',
    '      $g = [System.Drawing.Graphics]::FromImage($bmp)',
    '      $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)',
    '      $g.Dispose()',
    '      $scale = if ($b.Width -gt 1280) { 1280.0 / $b.Width } else { 1.0 }',
    '      $nw = [int][Math]::Round($b.Width * $scale)',
    '      $nh = [int][Math]::Round($b.Height * $scale)',
    '      $res = New-Object System.Drawing.Bitmap($nw, $nh)',
    '      $g2 = [System.Drawing.Graphics]::FromImage($res)',
    '      $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '      $g2.DrawImage($bmp, 0, 0, $nw, $nh)',
    '      $g2.Dispose(); $bmp.Dispose()',
    '      if ($jpegCodec -ne $null) { $res.Save([string]$req.outPath, $jpegCodec, $encParams) } else { $res.Save([string]$req.outPath, [System.Drawing.Imaging.ImageFormat]::Jpeg) }',
    '      $res.Dispose()',
    '      Write-Output (@{ id=$reqId; ok=$true; logicalW=$b.Width; logicalH=$b.Height; imgW=$nw; imgH=$nh } | ConvertTo-Json -Compress)',
    '    } elseif ($req.cmd -eq "mouse") {',
    '      $x = [int]$req.x; $y = [int]$req.y',
    '      $winMouse::SetCursorPos($x, $y) | Out-Null',
    '      if ($req.action -eq "click") {',
    '        $winMouse::mouse_event(2,0,0,0,[UIntPtr]::Zero); $winMouse::mouse_event(4,0,0,0,[UIntPtr]::Zero)',
    '      } elseif ($req.action -eq "double_click") {',
    '        $winMouse::mouse_event(2,0,0,0,[UIntPtr]::Zero); $winMouse::mouse_event(4,0,0,0,[UIntPtr]::Zero)',
    '        Start-Sleep -Milliseconds 60',
    '        $winMouse::mouse_event(2,0,0,0,[UIntPtr]::Zero); $winMouse::mouse_event(4,0,0,0,[UIntPtr]::Zero)',
    '      } elseif ($req.action -eq "right_click") {',
    '        $winMouse::mouse_event(8,0,0,0,[UIntPtr]::Zero); $winMouse::mouse_event(16,0,0,0,[UIntPtr]::Zero)',
    '      } elseif ($req.action -eq "scroll") {',
    '        $winMouse::mouse_event(2048,0,0,[int]$req.delta,[UIntPtr]::Zero)',
    '      }',
    '      Write-Output (@{ id=$reqId; ok=$true } | ConvertTo-Json -Compress)',
    '    } elseif ($req.cmd -eq "keyboard") {',
    '      [System.Windows.Forms.SendKeys]::SendWait([string]$req.sendStr)',
    '      Write-Output (@{ id=$reqId; ok=$true } | ConvertTo-Json -Compress)',
    '    } else {',
    '      Write-Output (@{ id=$reqId; ok=$false; error="Comando desconocido" } | ConvertTo-Json -Compress)',
    '    }',
    '  } catch {',
    '    Write-Output (@{ id=$reqId; ok=$false; error=$_.Exception.Message } | ConvertTo-Json -Compress)',
    '  }',
    '  [Console]::Out.Flush()',
    '}'
  ];
  fs.writeFileSync(scriptPath, lines.join('\\r\\n'), 'utf8');
  return scriptPath;
}

function getWinFastWorker() {
  if (winWorkerProc && !winWorkerProc.killed && winWorkerProc.exitCode === null) {
    return winWorkerProc;
  }
  const scriptPath = ensureWinWorkerScript();
  winWorkerBuf = '';
  const child = spawn('powershell.exe', ['-STA', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    winWorkerBuf += chunk;
    let idx;
    while ((idx = winWorkerBuf.indexOf('\\n')) !== -1) {
      const line = winWorkerBuf.slice(0, idx).trim();
      winWorkerBuf = winWorkerBuf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        const entry = winWorkerPending.get(msg.id);
        if (entry) {
          winWorkerPending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.ok) entry.resolve(msg);
          else entry.reject(new Error(msg.error || 'Error en worker Windows'));
        }
      } catch {}
    }
  });
  const cleanupWorker = (reason) => {
    if (winWorkerProc === child) winWorkerProc = null;
    for (const [id, entry] of winWorkerPending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      winWorkerPending.delete(id);
    }
  };
  child.on('error', (err) => cleanupWorker('Win worker error: ' + err.message));
  child.on('exit', (code) => cleanupWorker('Win worker closed (' + code + ')'));
  winWorkerProc = child;
  return child;
}

function callWinFastWorker(payload) {
  return new Promise((resolve, reject) => {
    try {
      const child = getWinFastWorker();
      const id = ++winWorkerSeq;
      const timer = setTimeout(() => {
        winWorkerPending.delete(id);
        try { child.kill(); } catch {}
        if (winWorkerProc === child) winWorkerProc = null;
        reject(new Error('Timeout en worker rápido Windows'));
      }, 8000);
      winWorkerPending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, ...payload }) + '\\n', 'utf8');
    } catch (err) {
      reject(err);
    }
  });
}

function ensureWinHud() {
  if (process.platform !== 'win32') return;
  if (winHudProc && !winHudProc.killed && winHudProc.exitCode === null) return;
  try {
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const hudScript = path.join(CONFIG_DIR, 'win_hud_v120.ps1');
    if (!winHudScriptReady) {
      const psLines = [
        'param([int]$ParentPid, [string]$StatePath)',
        'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
        '$cs = @"',
        'using System;',
        'using System.Windows.Forms;',
        'public class SheeritHudForm : Form {',
        '  protected override bool ShowWithoutActivation { get { return true; } }',
        '  protected override CreateParams CreateParams {',
        '    get {',
        '      CreateParams cp = base.CreateParams;',
        '      cp.ExStyle |= 0x08000000 | 0x00000080;',
        '      return cp;',
        '    }',
        '  }',
        '}',
        '"@',
        'Add-Type -TypeDefinition $cs -ReferencedAssemblies System.Windows.Forms',
        '$form = New-Object SheeritHudForm',
        '$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
        '$form.TopMost = $true',
        '$form.ShowInTaskbar = $false',
        '$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual',
        '$form.Size = New-Object System.Drawing.Size(270, 34)',
        '$form.BackColor = [System.Drawing.Color]::FromArgb(17, 24, 39)',
        '$form.Opacity = 0.92',
        '$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea',
        '$form.Location = New-Object System.Drawing.Point(($wa.Right - 286), ($wa.Top + 14))',
        '$lbl = New-Object System.Windows.Forms.Label',
        '$lbl.Dock = [System.Windows.Forms.DockStyle]::Fill',
        '$lbl.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter',
        '$lbl.Font = New-Object System.Drawing.Font("Segoe UI", 9, [System.Drawing.FontStyle]::Bold)',
        '$lbl.ForeColor = [System.Drawing.Color]::FromArgb(251, 191, 36)',
        '$lbl.Text = "Claude listo"',
        '$form.Controls.Add($lbl)',
        '$form.Visible = $false',
        '$timer = New-Object System.Windows.Forms.Timer',
        '$timer.Interval = 150',
        '$lastTs = -1',
        '$timer.Add_Tick({',
        '  if ($ParentPid -gt 0) {',
        '    $p = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue',
        '    if ($null -eq $p) { $timer.Stop(); $form.Close(); [System.Windows.Forms.Application]::Exit(); return }',
        '  }',
        '  if (-not (Test-Path $StatePath)) { return }',
        '  try {',
        '    $raw = Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 -ErrorAction Stop',
        '    if ([string]::IsNullOrWhiteSpace($raw)) { return }',
        '    $st = $raw | ConvertFrom-Json',
        '    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
        '    if ($st.mode -eq "hidden") {',
        '      if ($form.Visible) { $form.Visible = $false }',
        '      return',
        '    }',
        '    if ($st.mode -eq "idle" -and ($nowMs - [long]$st.ts) -gt 2200) {',
        '      if ($form.Visible) { $form.Visible = $false }',
        '      return',
        '    }',
        '    if ($st.ts -ne $lastTs) {',
        '      $lastTs = $st.ts',
        '      if ($st.mode -eq "idle") {',
        '        $lbl.ForeColor = [System.Drawing.Color]::FromArgb(52, 211, 153)',
        '      } else {',
        '        $lbl.ForeColor = [System.Drawing.Color]::FromArgb(251, 191, 36)',
        '      }',
        '      $lbl.Text = [string]$st.label',
        '    }',
        '    if (-not $form.Visible) { $form.Visible = $true }',
        '  } catch {}',
        '})',
        '$timer.Start()',
        '[System.Windows.Forms.Application]::Run()'
      ];
      fs.writeFileSync(hudScript, psLines.join('\\r\\n'), 'utf8');
      winHudScriptReady = true;
    }
    const hudProc = spawn('powershell.exe', [
      '-STA', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-ExecutionPolicy', 'Bypass', '-File', hudScript,
      '-ParentPid', String(process.pid),
      '-StatePath', HUD_STATE_FILE
    ], {
      stdio: 'ignore',
      windowsHide: true,
      detached: false
    });
    hudProc.on('exit', () => { if (winHudProc === hudProc) winHudProc = null; });
    hudProc.on('error', () => { if (winHudProc === hudProc) winHudProc = null; });
    winHudProc = hudProc;
  } catch {}
}

function setDesktopHudState(mode, label = '') {
  if (process.platform !== 'win32') return;
  try {
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(HUD_STATE_FILE, JSON.stringify({ mode, label, ts: Date.now() }), 'utf8');
    if (mode !== 'hidden') ensureWinHud();
  } catch {}
}

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 30000, maxBuffer: 10 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    });
  });
}

function runWinPs(scriptText) {
  const encoded = Buffer.from(String(scriptText || ''), 'utf16le').toString('base64');
  return execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]);
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) {
    console.error('[Sheerit PC Bridge] No existe config.json en', CONFIG_FILE);
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\\uFEFF/, ''));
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

    if (toolName === 'pc_screenshot') {
      const tmpImg = path.join(os.tmpdir(), 'sheerit_scr_' + Date.now() + '.jpg');
      try {
        if (process.platform === 'darwin') {
          let logicalW = 1440;
          let logicalH = 900;
          try {
            const { stdout: szOut } = await execFileAsync('osascript', [
              '-l', 'JavaScript', '-e',
              'ObjC.import("AppKit"); const f = $.NSScreen.mainScreen.frame.size; JSON.stringify({ w: f.width, h: f.height });'
            ]);
            const parsed = JSON.parse(szOut.trim());
            if (parsed.w > 0 && parsed.h > 0) { logicalW = parsed.w; logicalH = parsed.h; }
          } catch {}
          await execFileAsync('screencapture', ['-x', '-t', 'jpg', tmpImg]);
          await execFileAsync('sips', ['-Z', '1280', tmpImg]).catch(() => {});
          let imgW = logicalW;
          let imgH = logicalH;
          try {
            const { stdout: metaOut } = await execFileAsync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', tmpImg]);
            const wm = metaOut.match(/pixelWidth:\\s*(\\d+)/);
            const hm = metaOut.match(/pixelHeight:\\s*(\\d+)/);
            if (wm) imgW = Number(wm[1]);
            if (hm) imgH = Number(hm[1]);
          } catch {}
          lastScreenMeta = { logicalW, logicalH, imgW, imgH };
          const b64 = fs.readFileSync(tmpImg).toString('base64');
          return {
            ok: true,
            output: 'Captura de pantalla tomada (imagen ' + imgW + 'x' + imgH + ', pantalla lógica ' + logicalW + 'x' + logicalH + '). Usa coordenadas X en [0..' + imgW + '] y Y en [0..' + imgH + '].',
            imageBase64: b64,
            imageMime: 'image/jpeg',
            cwd: currentCwd
          };
        }

        if (process.platform === 'win32') {
          let parsed = null;
          try {
            parsed = await callWinFastWorker({ cmd: 'screenshot', outPath: tmpImg });
          } catch {
            const ps = [
              'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
              '$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
              '$bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)',
              '$g = [System.Drawing.Graphics]::FromImage($bmp)',
              '$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)',
              '$g.Dispose()',
              '$scale = if ($b.Width -gt 1280) { 1280.0 / $b.Width } else { 1.0 }',
              '$nw = [int][Math]::Round($b.Width * $scale)',
              '$nh = [int][Math]::Round($b.Height * $scale)',
              '$res = New-Object System.Drawing.Bitmap($nw, $nh)',
              '$g2 = [System.Drawing.Graphics]::FromImage($res)',
              '$g2.DrawImage($bmp, 0, 0, $nw, $nh)',
              '$g2.Dispose(); $bmp.Dispose()',
              "$res.Save('" + tmpImg.replace(/'/g, "''") + "', [System.Drawing.Imaging.ImageFormat]::Jpeg)",
              '$res.Dispose()',
              'Write-Output (@{ logicalW=$b.Width; logicalH=$b.Height; imgW=$nw; imgH=$nh } | ConvertTo-Json -Compress)'
            ].join('\\n');
            const { stdout } = await runWinPs(ps);
            parsed = JSON.parse(stdout.trim());
          }
          lastScreenMeta = { logicalW: parsed.logicalW, logicalH: parsed.logicalH, imgW: parsed.imgW, imgH: parsed.imgH };
          const b64 = fs.readFileSync(tmpImg).toString('base64');
          try { fs.unlinkSync(tmpImg); } catch {}
          return {
            ok: true,
            output: 'Captura tomada (' + lastScreenMeta.imgW + 'x' + lastScreenMeta.imgH + ', pantalla ' + lastScreenMeta.logicalW + 'x' + lastScreenMeta.logicalH + ').',
            imageBase64: b64,
            imageMime: 'image/jpeg',
            cwd: currentCwd
          };
        }

        await execFileAsync('scrot', [tmpImg]).catch(() => execFileAsync('import', ['-window', 'root', tmpImg]));
        const b64 = fs.readFileSync(tmpImg).toString('base64');
        return { ok: true, output: 'Captura de pantalla tomada en Linux.', imageBase64: b64, imageMime: 'image/jpeg', cwd: currentCwd };
      } catch (scrErr) {
        return {
          ok: false,
          error: 'No se pudo capturar la pantalla (en macOS verifica Privacidad -> Grabación de pantalla para Terminal/Node): ' + (scrErr.stderr || scrErr.message),
          cwd: currentCwd
        };
      } finally {
        try { if (fs.existsSync(tmpImg)) fs.unlinkSync(tmpImg); } catch {}
      }
    }

    if (toolName === 'pc_mouse') {
      const action = String(input.action || 'click');
      const rawX = Number(input.x || 0);
      const rawY = Number(input.y || 0);
      const scaleX = lastScreenMeta.imgW > 0 ? lastScreenMeta.logicalW / lastScreenMeta.imgW : 1;
      const scaleY = lastScreenMeta.imgH > 0 ? lastScreenMeta.logicalH / lastScreenMeta.imgH : 1;
      const x = Math.round(rawX * scaleX);
      const y = Math.round(rawY * scaleY);
      const deltaY = Number(input.deltaY || -5);

      if (process.platform === 'darwin') {
        const jxa = [
          'ObjC.import("CoreGraphics");',
          'const pt = { x: ' + x + ', y: ' + y + ' };',
          'function post(type, btn, clickCount) {',
          '  const e = $.CGEventCreateMouseEvent(null, type, pt, btn);',
          '  if (clickCount) $.CGEventSetIntegerValueField(e, $.kCGMouseEventClickState, clickCount);',
          '  $.CGEventPost($.kCGHIDEventTap, e);',
          '}',
          'post($.kCGEventMouseMoved, $.kCGMouseButtonLeft, 0);',
          action === 'click' ? 'post($.kCGEventLeftMouseDown, $.kCGMouseButtonLeft, 1); post($.kCGEventLeftMouseUp, $.kCGMouseButtonLeft, 1);' : '',
          action === 'double_click' ? 'post($.kCGEventLeftMouseDown, $.kCGMouseButtonLeft, 1); post($.kCGEventLeftMouseUp, $.kCGMouseButtonLeft, 1); post($.kCGEventLeftMouseDown, $.kCGMouseButtonLeft, 2); post($.kCGEventLeftMouseUp, $.kCGMouseButtonLeft, 2);' : '',
          action === 'right_click' ? 'post($.kCGEventRightMouseDown, $.kCGMouseButtonRight, 1); post($.kCGEventRightMouseUp, $.kCGMouseButtonRight, 1);' : '',
          action === 'scroll' ? 'const se = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 1, ' + Math.round(deltaY) + '); $.CGEventPost($.kCGHIDEventTap, se);' : ''
        ].filter(Boolean).join(' ');
        await execFileAsync('osascript', ['-l', 'JavaScript', '-e', jxa]);
        return { ok: true, output: 'Mouse ' + action + ' ejecutado en (' + x + ', ' + y + ').', cwd: currentCwd };
      }

      if (process.platform === 'win32') {
        try {
          await callWinFastWorker({ cmd: 'mouse', action, x, y, delta: Math.round(deltaY * 120) });
        } catch {
          const ps = [
            "$sig = '[DllImport(\\"user32.dll\\")] public static extern bool SetCursorPos(int X, int Y); [DllImport(\\"user32.dll\\")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, UIntPtr e);'",
            '$u = Add-Type -MemberDefinition $sig -Name WinMouse -Namespace Sheerit -PassThru',
            '$u::SetCursorPos(' + x + ', ' + y + ') | Out-Null',
            action === 'click' ? '$u::mouse_event(2,0,0,0,[UIntPtr]::Zero); $u::mouse_event(4,0,0,0,[UIntPtr]::Zero)' : '',
            action === 'double_click' ? '$u::mouse_event(2,0,0,0,[UIntPtr]::Zero); $u::mouse_event(4,0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 60; $u::mouse_event(2,0,0,0,[UIntPtr]::Zero); $u::mouse_event(4,0,0,0,[UIntPtr]::Zero)' : '',
            action === 'right_click' ? '$u::mouse_event(8,0,0,0,[UIntPtr]::Zero); $u::mouse_event(16,0,0,0,[UIntPtr]::Zero)' : '',
            action === 'scroll' ? '$u::mouse_event(2048,0,0,' + Math.round(deltaY * 120) + ',[UIntPtr]::Zero)' : ''
          ].filter(Boolean).join('\\n');
          await runWinPs(ps);
        }
        return { ok: true, output: 'Mouse ' + action + ' ejecutado en (' + x + ', ' + y + ').', cwd: currentCwd };
      }

      const xdoArgs = ['mousemove', String(x), String(y)];
      if (action === 'click') xdoArgs.push('click', '1');
      else if (action === 'double_click') xdoArgs.push('click', '--repeat', '2', '1');
      else if (action === 'right_click') xdoArgs.push('click', '3');
      else if (action === 'scroll') xdoArgs.push('click', deltaY < 0 ? '5' : '4');
      await execFileAsync('xdotool', xdoArgs);
      return { ok: true, output: 'Mouse ' + action + ' ejecutado en (' + x + ', ' + y + ').', cwd: currentCwd };
    }

    if (toolName === 'pc_keyboard') {
      const action = String(input.action || 'type');
      const modifiers = Array.isArray(input.modifiers) ? input.modifiers.map((m) => String(m).toLowerCase()) : [];

      if (process.platform === 'darwin') {
        if (action === 'type') {
          const text = String(input.text || '');
          const escaped = text.replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
          await execFileAsync('osascript', ['-e', 'tell application "System Events" to keystroke "' + escaped + '"']);
          return { ok: true, output: 'Texto escrito (' + text.length + ' chars).', cwd: currentCwd };
        }
        const keyLower = String(input.key || 'return').toLowerCase();
        const keyCodes = { return: 36, enter: 36, tab: 48, space: 49, delete: 51, backspace: 51, escape: 53, left: 123, right: 124, down: 125, up: 126 };
        const modList = modifiers.map((m) => (m === 'alt' ? 'option down' : m + ' down'));
        const usingClause = modList.length > 0 ? ' using {' + modList.join(', ') + '}' : '';
        const stmt = keyCodes[keyLower] !== undefined
          ? 'tell application "System Events" to key code ' + keyCodes[keyLower] + usingClause
          : 'tell application "System Events" to keystroke "' + keyLower.replace(/"/g, '') + '"' + usingClause;
        await execFileAsync('osascript', ['-e', stmt]);
        return { ok: true, output: 'Tecla ejecutada: ' + (modifiers.length ? modifiers.join('+') + '+' : '') + keyLower, cwd: currentCwd };
      }

      if (process.platform === 'win32') {
        let sendStr = '';
        if (action === 'type') {
          sendStr = String(input.text || '').replace(/[+^%~(){}]/g, '{$&}');
        } else {
          const keyLower = String(input.key || 'enter').toLowerCase();
          const map = { return: '{ENTER}', enter: '{ENTER}', tab: '{TAB}', escape: '{ESC}', delete: '{DEL}', backspace: '{BS}', space: ' ', up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}' };
          const prefix = modifiers.map((m) => (m === 'control' || m === 'command' ? '^' : m === 'shift' ? '+' : m === 'alt' || m === 'option' ? '%' : '')).join('');
          sendStr = prefix + (map[keyLower] || keyLower);
        }
        try {
          await callWinFastWorker({ cmd: 'keyboard', sendStr });
        } catch {
          const ps = "Add-Type -AssemblyName System.Windows.Forms\\n[System.Windows.Forms.SendKeys]::SendWait('" + sendStr.replace(/'/g, "''") + "')";
          await runWinPs(ps);
        }
        return { ok: true, output: 'Teclado ejecutado en Windows.', cwd: currentCwd };
      }

      if (action === 'type') {
        await execFileAsync('xdotool', ['type', '--delay', '10', String(input.text || '')]);
      } else {
        const combo = [...modifiers.map((m) => (m === 'command' ? 'super' : m === 'control' ? 'ctrl' : m)), String(input.key || 'Return')].join('+');
        await execFileAsync('xdotool', ['key', combo]);
      }
      return { ok: true, output: 'Teclado ejecutado en Linux.', cwd: currentCwd };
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
      if (jobs.length > 0) {
        const hudLabels = {
          pc_mouse: 'Claude usando mouse...',
          pc_keyboard: 'Claude escribiendo...',
          bash: 'Claude ejecutando comando...',
          read_file: 'Claude leyendo archivo...',
          write_file: 'Claude escribiendo archivo...',
          edit_file: 'Claude editando archivo...',
          list_dir: 'Claude explorando carpeta...',
          search_files: 'Claude buscando archivos...'
        };
        for (const job of jobs) {
          if (job.toolName === 'pc_screenshot') {
            setDesktopHudState('hidden', '');
            await new Promise((r) => setTimeout(r, 60));
          } else {
            setDesktopHudState('working', hudLabels[job.toolName] || 'Claude trabajando...');
          }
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
              cwd: result.cwd || cwd,
              ...(result.imageBase64 ? { imageBase64: result.imageBase64, imageMime: result.imageMime || 'image/jpeg' } : {})
            })
          }).catch(() => {});
        }
        setDesktopHudState('idle', 'Claude quieto - Listo');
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
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
$cfg = @{
  apiKey = $ApiKey
  baseUrl = $BaseUrl
  cwd = $defaultCwd
} | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText((Join-Path $SheeritDir "config.json"), $cfg, $utf8NoBom)

Invoke-WebRequest -Uri "$BaseUrl/bridge.mjs" -OutFile (Join-Path $SheeritDir "bridge.mjs") -UseBasicParsing

$settingsPath = Join-Path $ClaudeDir "settings.json"
& $nodeCmd.Source -e "const fs=require('fs'); const p=process.argv[1]; let d={}; try{ if(fs.existsSync(p)) d=JSON.parse(fs.readFileSync(p,'utf8').replace(/^\\uFEFF/,''))||{}; }catch{} d.env=Object.assign({},d.env||{},{ANTHROPIC_BASE_URL:process.argv[2],ANTHROPIC_API_KEY:process.argv[3]}); fs.writeFileSync(p,JSON.stringify(d,null,2),'utf8');" $settingsPath $BaseUrl $ApiKey

[Environment]::SetEnvironmentVariable("ANTHROPIC_BASE_URL", $BaseUrl, "User")
[Environment]::SetEnvironmentVariable("ANTHROPIC_API_KEY", $ApiKey, "User")
$env:ANTHROPIC_BASE_URL = $BaseUrl
$env:ANTHROPIC_API_KEY = $ApiKey

$nodePath = $nodeCmd.Source
$bridgePath = Join-Path $SheeritDir "bridge.mjs"
$startupDir = [Environment]::GetFolderPath("Startup")
$vbsPath = Join-Path $startupDir "SheeritClaudeBridge.vbs"

try {
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*bridge.mjs*" } | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }
} catch {}

$vbsLines = @(
  'Set WshShell = CreateObject("WScript.Shell")',
  ('WshShell.Run Chr(34) & "' + $nodePath + '" & Chr(34) & " " & Chr(34) & "' + $bridgePath + '" & Chr(34), 0, False')
)
[System.IO.File]::WriteAllLines($vbsPath, $vbsLines, [System.Text.Encoding]::ASCII)

Start-Process -FilePath "wscript.exe" -ArgumentList ('"' + $vbsPath + '"')

Write-Host ""
Write-Host "Listo! Tu PC quedo conectado con sheerit.co/claude." -ForegroundColor Green
Write-Host "Carpeta activa: $defaultCwd" -ForegroundColor Gray
`;
}

function assertSafeMcpUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('La URL del servidor MCP no es válida.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Solo se permiten servidores MCP sobre HTTPS (https://...).');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80')
  ) {
    throw new Error('Por seguridad no se permiten direcciones privadas o locales en servidores MCP remotos.');
  }
  return parsed.toString();
}

function buildMcpAuthHeaders(authHeader) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream'
  };
  if (authHeader && String(authHeader).trim()) {
    const clean = String(authHeader).trim();
    const colonIdx = clean.indexOf(':');
    if (colonIdx > 0 && !clean.toLowerCase().startsWith('bearer ') && /^[a-zA-Z0-9-]+$/.test(clean.slice(0, colonIdx).trim())) {
      headers[clean.slice(0, colonIdx).trim()] = clean.slice(colonIdx + 1).trim();
    } else if (/^(bearer|basic|token)\s+/i.test(clean)) {
      headers.Authorization = clean;
    } else {
      headers.Authorization = `Bearer ${clean}`;
    }
  }
  return headers;
}

async function parseMcpRpcResponse(res) {
  const ctype = String(res.headers.get('content-type') || '').toLowerCase();
  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`El servidor MCP respondió HTTP ${res.status}: ${rawText.slice(0, 220)}`);
  }
  if (ctype.includes('text/event-stream') || rawText.includes('data:')) {
    const lines = rawText.split('\n');
    let lastJson = null;
    for (const ln of lines) {
      const t = ln.trim();
      if (!t.startsWith('data:')) continue;
      const payload = t.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        lastJson = JSON.parse(payload);
      } catch {}
    }
    if (lastJson) return lastJson;
  }
  try {
    return JSON.parse(rawText);
  } catch {
    throw new Error('Respuesta no JSON del servidor MCP: ' + rawText.slice(0, 180));
  }
}

async function mcpJsonRpc(url, authHeader, method, params = {}, sessionId = null) {
  const headers = buildMcpAuthHeaders(authHeader);
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now() + Math.floor(Math.random() * 1000),
        method,
        params
      }),
      signal: controller.signal
    });
    const nextSessionId = res.headers.get('mcp-session-id') || sessionId;
    const rpc = await parseMcpRpcResponse(res);
    if (rpc?.error) {
      throw new Error(rpc.error.message || JSON.stringify(rpc.error));
    }
    return { result: rpc?.result ?? rpc, sessionId: nextSessionId };
  } finally {
    clearTimeout(timer);
  }
}

async function discoverMcpTools(url, authHeader = null) {
  let sessionId = null;
  try {
    const init = await mcpJsonRpc(url, authHeader, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'sheerit-claude-workspace', version: '1.0.0' }
    });
    sessionId = init.sessionId;
  } catch {
    // Algunos servidores MCP stateless responden directo a tools/list
  }
  const listed = await mcpJsonRpc(url, authHeader, 'tools/list', {}, sessionId);
  const rawTools = Array.isArray(listed.result?.tools) ? listed.result.tools : [];
  return rawTools.slice(0, 40).map((t) => ({
    name: String(t.name || '').trim().slice(0, 80),
    description: String(t.description || '').trim().slice(0, 600),
    input_schema:
      t.inputSchema && typeof t.inputSchema === 'object'
        ? t.inputSchema
        : { type: 'object', properties: {} }
  })).filter((t) => t.name);
}

function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { ok: res.ok, status: res.status, headers: res.headers, json, text };
  } finally {
    clearTimeout(timer);
  }
}

async function discoverMcpOAuthMetadata(mcpUrl) {
  const safeUrl = assertSafeMcpUrl(mcpUrl);
  const parsed = new URL(safeUrl);
  const origin = parsed.origin;
  const pathname = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/, '') : '';

  const prmCandidates = [];
  if (pathname) prmCandidates.push(`${origin}/.well-known/oauth-protected-resource${pathname}`);
  prmCandidates.push(`${origin}/.well-known/oauth-protected-resource`);

  // Sonda opcional si el servidor anuncia resource_metadata en WWW-Authenticate
  try {
    const probe = await fetchJsonWithTimeout(safeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: '{}'
    }, 8000);
    const wwwAuth = probe.headers?.get('www-authenticate') || '';
    const rmMatch = wwwAuth.match(/resource_metadata="([^"]+)"/i);
    if (rmMatch && rmMatch[1]) {
      prmCandidates.unshift(assertSafeMcpUrl(rmMatch[1]));
    }
  } catch {}

  let prm = null;
  for (const candidate of prmCandidates) {
    try {
      const r = await fetchJsonWithTimeout(candidate, { headers: { Accept: 'application/json' } }, 10000);
      if (r.ok && r.json && typeof r.json === 'object') {
        prm = r.json;
        break;
      }
    } catch {}
  }

  const authServerRaw = Array.isArray(prm?.authorization_servers) && prm.authorization_servers[0]
    ? prm.authorization_servers[0]
    : origin;
  const safeAsUrl = assertSafeMcpUrl(authServerRaw);
  const asOrigin = new URL(safeAsUrl).origin;
  const asPath = new URL(safeAsUrl).pathname.replace(/\/+$/, '');

  const asCandidates = [];
  if (asPath && asPath !== '/') {
    asCandidates.push(`${asOrigin}/.well-known/oauth-authorization-server${asPath}`);
  }
  asCandidates.push(
    `${asOrigin}/.well-known/oauth-authorization-server`,
    `${asOrigin}/.well-known/openid-configuration`
  );

  let asMeta = null;
  for (const candidate of asCandidates) {
    try {
      const r = await fetchJsonWithTimeout(candidate, { headers: { Accept: 'application/json' } }, 10000);
      if (r.ok && r.json && r.json.authorization_endpoint && r.json.token_endpoint) {
        asMeta = r.json;
        break;
      }
    } catch {}
  }

  if (!asMeta) {
    throw new Error('Este servidor MCP no expone metadatos OAuth 2.0 (.well-known). Conéctalo usando Token estático.');
  }

  const authorizationEndpoint = assertSafeMcpUrl(asMeta.authorization_endpoint);
  const tokenEndpoint = assertSafeMcpUrl(asMeta.token_endpoint);
  const registrationEndpoint = asMeta.registration_endpoint ? assertSafeMcpUrl(asMeta.registration_endpoint) : null;
  const prmScopes = Array.isArray(prm?.scopes_supported) ? prm.scopes_supported : [];
  const asScopes = Array.isArray(asMeta.scopes_supported) ? asMeta.scopes_supported : [];
  const scopes = prmScopes.length > 0 ? prmScopes : asScopes;
  const authMethods = Array.isArray(asMeta.token_endpoint_auth_methods_supported)
    ? asMeta.token_endpoint_auth_methods_supported
    : ['none', 'client_secret_post'];
  const resource = prm?.resource || safeUrl;

  return {
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint,
    scopes,
    authMethods,
    resource
  };
}

async function registerDynamicMcpClient(registrationEndpoint, redirectUri, authMethods) {
  if (!registrationEndpoint) {
    throw new Error('Este servidor MCP no soporta registro dinámico OAuth (DCR). Conéctalo usando un Token estático.');
  }
  const tokenEndpointAuthMethod =
    Array.isArray(authMethods) && authMethods.includes('none') ? 'none' : 'client_secret_post';

  const res = await fetchJsonWithTimeout(
    registrationEndpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_name: 'Sheerit Claude Workspace',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: tokenEndpointAuthMethod
      })
    },
    15000
  );

  if (!res.ok || !res.json?.client_id) {
    const errMsg = res.json?.error_description || res.json?.error || res.text?.slice(0, 180) || `HTTP ${res.status}`;
    throw new Error(`No se pudo registrar automáticamente el cliente OAuth (DCR): ${errMsg}`);
  }

  return {
    clientId: String(res.json.client_id),
    clientSecret: res.json.client_secret ? String(res.json.client_secret) : null
  };
}

async function refreshMcpOAuthTokenIfNeeded(pool, encryptSecret, decryptSecret, mcpRow) {
  const currentHeader = mcpRow.auth_header_enc ? decryptSecret(mcpRow.auth_header_enc) : null;
  if (!mcpRow.oauth_data_enc || typeof encryptSecret !== 'function') {
    return currentHeader;
  }
  let oauth = null;
  try {
    oauth = JSON.parse(decryptSecret(mcpRow.oauth_data_enc));
  } catch {
    return currentHeader;
  }
  if (!oauth || !oauth.refreshToken || !oauth.tokenEndpoint || !oauth.clientId) {
    return currentHeader;
  }
  if (oauth.expiresAt && Date.now() <= Number(oauth.expiresAt) - 120000) {
    return currentHeader;
  }

  try {
    const safeTokenUrl = assertSafeMcpUrl(oauth.tokenEndpoint);
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: String(oauth.refreshToken),
      client_id: String(oauth.clientId)
    });
    if (oauth.clientSecret) {
      body.set('client_secret', String(oauth.clientSecret));
    }
    const res = await fetchJsonWithTimeout(
      safeTokenUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: body.toString()
      },
      15000
    );
    if (!res.ok || !res.json?.access_token) {
      return currentHeader;
    }

    const nextHeader = `Bearer ${res.json.access_token}`;
    const nextOauth = {
      ...oauth,
      refreshToken: res.json.refresh_token ? String(res.json.refresh_token) : oauth.refreshToken,
      expiresAt: res.json.expires_in ? Date.now() + Number(res.json.expires_in) * 1000 : oauth.expiresAt
    };
    await pool.query(
      'UPDATE claude_workspace_mcps SET auth_header_enc = ?, oauth_data_enc = ? WHERE id = ?',
      [encryptSecret(nextHeader), encryptSecret(JSON.stringify(nextOauth)), mcpRow.id]
    );
    return nextHeader;
  } catch {
    return currentHeader;
  }
}

function resolvePublicOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'sheerit.co').split(',')[0].trim();
  if (host.includes('localhost') || host.includes('127.0.0.1')) {
    return `${proto}://${host}`;
  }
  return 'https://sheerit.co';
}

function escapeHtmlBasic(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderOAuthCallbackHtml({ ok, name = '', toolCount = 0, error = '' }) {
  const payload = JSON.stringify({
    type: 'sheerit-mcp-oauth',
    ok: Boolean(ok),
    name: String(name || ''),
    toolCount: Number(toolCount || 0),
    error: String(error || '')
  }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${ok ? 'Conector conectado' : 'Error de conexión'} · Sheerit Claude</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;background:#191816;color:#edece8;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center}
    .card{max-width:420px;background:#24231f;border:1px solid #3b3934;border-radius:16px;padding:24px}
    h1{font-size:18px;margin:0 0 8px}
    p{font-size:13px;color:#b4b0a6;margin:0 0 16px;line-height:1.5}
    button{background:#d97757;color:#fff;border:0;border-radius:10px;padding:9px 18px;font-weight:700;cursor:pointer;font-size:13px}
  </style>
</head>
<body>
  <div class="card">
    <h1>${ok ? '✅ ¡Conectado correctamente!' : '❌ No se pudo completar la conexión'}</h1>
    <p>${ok
      ? `${escapeHtmlBasic(name)} quedó vinculado con ${Number(toolCount || 0)} herramienta(s). Esta ventana se cerrará automáticamente.`
      : escapeHtmlBasic(error || 'Ocurrió un error en la autorización OAuth.')}</p>
    <button onclick="window.close()">Cerrar ventana</button>
  </div>
  <script>
    try {
      if (window.opener) {
        window.opener.postMessage(${payload}, '*');
      }
    } catch (e) {}
    ${ok ? 'setTimeout(function(){ window.close(); }, 900);' : ''}
  </script>
</body>
</html>`;
}

async function getActiveUserMcpTools(pool, decryptSecret, userId, encryptSecret = null) {
  const anthropicTools = [];
  const toolLookup = new Map();
  const [rows] = await pool.query(
    'SELECT id, name, url, auth_header_enc, oauth_data_enc, tools_cache FROM claude_workspace_mcps WHERE user_id = ? AND enabled = 1 ORDER BY updated_at DESC LIMIT 10',
    [Number(userId)]
  );
  for (const row of rows || []) {
    let tools = [];
    try {
      tools = typeof row.tools_cache === 'string' ? JSON.parse(row.tools_cache) : (Array.isArray(row.tools_cache) ? row.tools_cache : []);
    } catch {}
    const shortId = String(row.id || '').replace(/[^a-zA-Z0-9]/g, '').slice(-6) || 'srv';
    const authHeader = await refreshMcpOAuthTokenIfNeeded(pool, encryptSecret, decryptSecret, row);
    for (const t of tools) {
      if (!t || !t.name) continue;
      const cleanName = String(t.name).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 46);
      const anthropicName = `mcp_${shortId}_${cleanName}`.slice(0, 64);
      if (toolLookup.has(anthropicName)) continue;
      anthropicTools.push({
        name: anthropicName,
        description: `[MCP: ${row.name}] ${t.description || t.name}`.slice(0, 900),
        input_schema:
          t.input_schema && typeof t.input_schema === 'object' && t.input_schema.type === 'object'
            ? t.input_schema
            : { type: 'object', properties: {} }
      });
      toolLookup.set(anthropicName, {
        mcpId: row.id,
        mcpName: row.name,
        url: row.url,
        authHeader,
        originalName: t.name
      });
    }
  }
  return { anthropicTools, toolLookup };
}

async function callUserMcpTool(toolEntry, args = {}) {
  try {
    const safeUrl = assertSafeMcpUrl(toolEntry.url);
    let sessionId = null;
    try {
      const init = await mcpJsonRpc(safeUrl, toolEntry.authHeader, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'sheerit-claude-workspace', version: '1.0.0' }
      });
      sessionId = init.sessionId;
    } catch {}

    const called = await mcpJsonRpc(
      safeUrl,
      toolEntry.authHeader,
      'tools/call',
      { name: toolEntry.originalName, arguments: args && typeof args === 'object' ? args : {} },
      sessionId
    );
    const contentArr = Array.isArray(called.result?.content) ? called.result.content : [];
    const textParts = [];
    let imageBase64 = null;
    let imageMime = null;
    for (const item of contentArr) {
      if (item?.type === 'text' && item.text) textParts.push(String(item.text));
      else if (item?.type === 'image' && item.data && !imageBase64) {
        imageBase64 = String(item.data);
        imageMime = String(item.mimeType || 'image/png');
      } else if (item) {
        textParts.push(JSON.stringify(item));
      }
    }
    const output = textParts.length > 0 ? textParts.join('\n') : JSON.stringify(called.result || {});
    return {
      ok: !called.result?.isError,
      output: output.slice(0, 45000),
      error: called.result?.isError ? output.slice(0, 4000) : '',
      imageBase64,
      imageMime
    };
  } catch (err) {
    return { ok: false, output: '', error: `Error MCP (${toolEntry.mcpName}): ${err.message}` };
  }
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
    checkQuotaWindows,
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

    // Auto-actualización silenciosa OTA si el PC conectado corre una versión vieja (< 1.2.0)
    const LATEST_BRIDGE_VERSION = '1.2.0';
    const shouldOta =
      state.version &&
      state.version !== LATEST_BRIDGE_VERSION &&
      (!state.lastOtaAttemptAt || Date.now() - state.lastOtaAttemptAt > 10 * 60 * 1000);

    if (shouldOta) {
      state.lastOtaAttemptAt = Date.now();
      let otaCommand = '';
      if (state.platform.toLowerCase().startsWith('win32')) {
        const innerRestart = [
          'Start-Sleep -Seconds 2',
          'Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" | Where-Object { $_.CommandLine -like "*bridge.mjs*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
          '$vbs = Join-Path ([Environment]::GetFolderPath("Startup")) "SheeritClaudeBridge.vbs"',
          'if (Test-Path $vbs) { Start-Process -FilePath "wscript.exe" -ArgumentList (\'"\' + $vbs + \'"\') } else { Start-Process -FilePath "node" -WindowStyle Hidden -ArgumentList (\'"\' + (Join-Path $env:USERPROFILE ".sheerit-claude\\bridge.mjs") + \'"\') }'
        ].join('; ');
        const innerB64 = Buffer.from(innerRestart, 'utf16le').toString('base64');
        const psScript = [
          '$ErrorActionPreference = "Stop"',
          'try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}',
          '$dir = Join-Path $env:USERPROFILE ".sheerit-claude"',
          '$tmp = Join-Path $dir "bridge.mjs.tmp"',
          '$dst = Join-Path $dir "bridge.mjs"',
          'Invoke-WebRequest -Uri "https://sheerit.co/api/claude-code/bridge.mjs" -OutFile $tmp -UseBasicParsing',
          'if ((Get-Item $tmp).Length -gt 5000) { Move-Item -Force $tmp $dst }',
          `Start-Process -FilePath "powershell.exe" -WindowStyle Hidden -ArgumentList "-NoProfile","-NonInteractive","-WindowStyle","Hidden","-EncodedCommand","${innerB64}"`,
          'Write-Output "OTA_BRIDGE_UPDATED_1.2.0"'
        ].join('\n');
        const outerB64 = Buffer.from(psScript, 'utf16le').toString('base64');
        otaCommand = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${outerB64}`;
      } else {
        otaCommand = 'curl -fsSL "https://sheerit.co/api/claude-code/bridge.mjs" -o "$HOME/.sheerit-claude/bridge.mjs.tmp" && mv "$HOME/.sheerit-claude/bridge.mjs.tmp" "$HOME/.sheerit-claude/bridge.mjs" && (sleep 2; pkill -f ".sheerit-claude/bridge.mjs" || true) >/dev/null 2>&1 & echo "OTA_BRIDGE_UPDATED_1.2.0"';
      }
      console.log(`[Claude PC Bridge OTA] Enviando actualización silenciosa ${state.version} -> ${LATEST_BRIDGE_VERSION} a ${state.hostname} (userId=${user.id})`);
      return res.json({
        jobs: [
          {
            jobId: `ota_${Date.now()}_${user.id}`,
            toolName: 'pc_run_command',
            input: { command: otaCommand }
          }
        ]
      });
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

  app.post('/api/claude-code/bridge/result', express.json({ limit: '10mb' }), authenticateCliApiKey, (req, res) => {
    const user = req.cliUser;
    const state = getOrCreateBridgeState(user.id);
    state.lastSeenAt = Date.now();
    const { jobId, ok, output = '', error = '', cwd = null, imageBase64 = null, imageMime = null } = req.body || {};
    if (cwd) state.cwd = String(cwd).slice(0, 500);

    const jobIdStr = String(jobId || '');
    if (jobIdStr.startsWith('ota_')) {
      const summary = String(ok ? output : (error || output) || '').replace(/\s+/g, ' ').trim().slice(0, 300);
      console.log(`[Claude PC Bridge OTA] Resultado ${jobIdStr} (${state.hostname}, userId=${user.id}): ok=${Boolean(ok)} ${summary}`);
    }

    const entry = state.inflight.get(jobIdStr);
    if (entry) {
      clearTimeout(entry.timer);
      state.inflight.delete(jobIdStr);
      entry.resolve({
        ok: Boolean(ok),
        output: String(output || ''),
        error: String(error || ''),
        cwd: state.cwd || null,
        imageBase64: typeof imageBase64 === 'string' && imageBase64.length > 0 ? imageBase64 : null,
        imageMime: typeof imageMime === 'string' && imageMime.length > 0 ? imageMime : null
      });
    }
    res.json({ success: true });
  });

  // ==========================================
  // 3B. SERVIDORES MCP REMOTOS (/api/claude-workspace/mcps*)
  // ==========================================

  app.get('/api/claude-workspace/mcps', requireClaudeUser, async (req, res) => {
    try {
      const [rows] = await pool.query(
        `SELECT id, name, url, tools_cache, enabled, last_synced_at, created_at, updated_at,
                (auth_header_enc IS NOT NULL AND auth_header_enc <> '') AS has_auth,
                (oauth_data_enc IS NOT NULL AND oauth_data_enc <> '') AS has_oauth
         FROM claude_workspace_mcps
         WHERE user_id = ?
         ORDER BY updated_at DESC`,
        [req.claudeUser.id]
      );
      const mcps = (rows || []).map((r) => {
        let tools = [];
        try {
          tools = typeof r.tools_cache === 'string' ? JSON.parse(r.tools_cache) : (Array.isArray(r.tools_cache) ? r.tools_cache : []);
        } catch {}
        return {
          id: r.id,
          name: r.name,
          url: r.url,
          enabled: Boolean(r.enabled),
          hasAuth: Boolean(r.has_auth),
          isOAuth: Boolean(r.has_oauth),
          tools,
          toolCount: tools.length,
          lastSyncedAt: r.last_synced_at
        };
      });
      res.json({ success: true, mcps });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/claude-workspace/mcps', express.json(), requireClaudeUser, async (req, res) => {
    try {
      const name = String(req.body?.name || '').trim().slice(0, 120);
      const rawUrl = String(req.body?.url || '').trim().slice(0, 500);
      const rawAuth = String(req.body?.authHeader || '').trim().slice(0, 1000);
      if (!name) return res.status(400).json({ success: false, message: 'Escribe un nombre para el servidor MCP.' });
      const safeUrl = assertSafeMcpUrl(rawUrl);

      let discovered = [];
      let syncWarning = null;
      try {
        discovered = await discoverMcpTools(safeUrl, rawAuth || null);
      } catch (syncErr) {
        syncWarning = syncErr.message;
      }

      const id = `mcp_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
      const authEnc = rawAuth ? deps.encryptSecret(rawAuth) : null;
      await pool.query(
        `INSERT INTO claude_workspace_mcps (id, user_id, name, url, auth_header_enc, tools_cache, enabled, last_synced_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, NOW())`,
        [id, req.claudeUser.id, name, safeUrl, authEnc, JSON.stringify(discovered)]
      );

      res.json({
        success: true,
        mcp: {
          id,
          name,
          url: safeUrl,
          enabled: true,
          hasAuth: Boolean(authEnc),
          tools: discovered,
          toolCount: discovered.length
        },
        syncWarning
      });
    } catch (err) {
      res.status(400).json({ success: false, message: err.message });
    }
  });

  app.post('/api/claude-workspace/mcps/:id/sync', requireClaudeUser, async (req, res) => {
    try {
      const mcpId = String(req.params.id || '').trim();
      const [rows] = await pool.query(
        'SELECT * FROM claude_workspace_mcps WHERE id = ? AND user_id = ? LIMIT 1',
        [mcpId, req.claudeUser.id]
      );
      if (!rows || rows.length === 0) {
        return res.status(404).json({ success: false, message: 'Servidor MCP no encontrado.' });
      }
      const row = rows[0];
      const safeUrl = assertSafeMcpUrl(row.url);
      const authHeader = await refreshMcpOAuthTokenIfNeeded(pool, deps.encryptSecret, deps.decryptSecret, row);
      const discovered = await discoverMcpTools(safeUrl, authHeader);
      await pool.query(
        'UPDATE claude_workspace_mcps SET tools_cache = ?, last_synced_at = NOW() WHERE id = ? AND user_id = ?',
        [JSON.stringify(discovered), mcpId, req.claudeUser.id]
      );
      res.json({ success: true, tools: discovered, toolCount: discovered.length });
    } catch (err) {
      res.status(400).json({ success: false, message: err.message });
    }
  });

  app.patch('/api/claude-workspace/mcps/:id', express.json(), requireClaudeUser, async (req, res) => {
    try {
      const mcpId = String(req.params.id || '').trim();
      const sets = [];
      const params = [];
      if (req.body?.enabled !== undefined) {
        sets.push('enabled = ?');
        params.push(req.body.enabled ? 1 : 0);
      }
      if (req.body?.name !== undefined) {
        const cleanName = String(req.body.name || '').trim().slice(0, 120);
        if (cleanName) {
          sets.push('name = ?');
          params.push(cleanName);
        }
      }
      if (req.body?.authHeader !== undefined) {
        const rawAuth = String(req.body.authHeader || '').trim().slice(0, 1000);
        sets.push('auth_header_enc = ?');
        params.push(rawAuth ? deps.encryptSecret(rawAuth) : null);
      }
      if (sets.length > 0) {
        params.push(mcpId, req.claudeUser.id);
        await pool.query(`UPDATE claude_workspace_mcps SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, params);
      }
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.delete('/api/claude-workspace/mcps/:id', requireClaudeUser, async (req, res) => {
    try {
      const mcpId = String(req.params.id || '').trim();
      await pool.query('DELETE FROM claude_workspace_mcps WHERE id = ? AND user_id = ?', [mcpId, req.claudeUser.id]);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/claude-workspace/mcps/oauth/start', express.json(), requireClaudeUser, async (req, res) => {
    try {
      prunePendingMcpOAuth();
      const name = String(req.body?.name || '').trim().slice(0, 120);
      const rawUrl = String(req.body?.url || '').trim().slice(0, 500);
      const mcpId = req.body?.mcpId ? String(req.body.mcpId).trim().slice(0, 64) : null;
      if (!name) {
        return res.status(400).json({ success: false, message: 'Escribe un nombre para el conector MCP.' });
      }
      const safeUrl = assertSafeMcpUrl(rawUrl);
      const redirectUri = `${resolvePublicOrigin(req)}/api/claude-workspace/mcps/oauth/callback`;
      const meta = await discoverMcpOAuthMetadata(safeUrl);
      const { clientId, clientSecret } = await registerDynamicMcpClient(
        meta.registrationEndpoint,
        redirectUri,
        meta.authMethods
      );
      const { codeVerifier, codeChallenge } = generatePkcePair();
      const state = crypto.randomBytes(24).toString('base64url');
      const scope = Array.isArray(meta.scopes) && meta.scopes.length > 0 ? meta.scopes.join(' ') : '';

      const authUrl = new URL(meta.authorizationEndpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', state);
      if (scope) authUrl.searchParams.set('scope', scope);

      pendingMcpOAuth.set(state, {
        userId: req.claudeUser.id,
        mcpId,
        name,
        url: safeUrl,
        resource: meta.resource,
        tokenEndpoint: meta.tokenEndpoint,
        clientId,
        clientSecret,
        codeVerifier,
        redirectUri,
        scope,
        createdAt: Date.now()
      });

      res.json({ success: true, authorizeUrl: authUrl.toString(), state });
    } catch (err) {
      res.status(400).json({ success: false, message: err.message });
    }
  });

  app.get('/api/claude-workspace/mcps/oauth/callback', async (req, res) => {
    try {
      prunePendingMcpOAuth();
      const state = String(req.query?.state || '').trim();
      const code = String(req.query?.code || '').trim();
      const oauthErr = String(req.query?.error_description || req.query?.error || '').trim();

      if (oauthErr) {
        if (state) pendingMcpOAuth.delete(state);
        return res.status(400).type('html').send(renderOAuthCallbackHtml({ ok: false, error: oauthErr }));
      }
      if (!state || !code || !pendingMcpOAuth.has(state)) {
        return res
          .status(400)
          .type('html')
          .send(renderOAuthCallbackHtml({ ok: false, error: 'La sesión OAuth expiró o no es válida. Intenta conectar de nuevo.' }));
      }

      const pending = pendingMcpOAuth.get(state);
      pendingMcpOAuth.delete(state);

      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: pending.redirectUri,
        client_id: pending.clientId,
        code_verifier: pending.codeVerifier
      });
      if (pending.clientSecret) {
        body.set('client_secret', pending.clientSecret);
      }

      const tokenRes = await fetchJsonWithTimeout(
        pending.tokenEndpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: body.toString()
        },
        15000
      );

      if (!tokenRes.ok || !tokenRes.json?.access_token) {
        const msg =
          tokenRes.json?.error_description ||
          tokenRes.json?.error ||
          `No se pudo obtener el token de acceso (HTTP ${tokenRes.status}).`;
        return res.status(400).type('html').send(renderOAuthCallbackHtml({ ok: false, error: msg }));
      }

      const tokenData = tokenRes.json;
      const bearerHeader = `Bearer ${tokenData.access_token}`;
      const oauthData = {
        tokenEndpoint: pending.tokenEndpoint,
        clientId: pending.clientId,
        clientSecret: pending.clientSecret || null,
        refreshToken: tokenData.refresh_token ? String(tokenData.refresh_token) : null,
        expiresAt: tokenData.expires_in ? Date.now() + Number(tokenData.expires_in) * 1000 : null,
        scope: tokenData.scope ? String(tokenData.scope) : pending.scope || null,
        resource: pending.resource
      };

      let discovered = [];
      try {
        discovered = await discoverMcpTools(pending.url, bearerHeader);
      } catch (syncErr) {
        console.warn('[ClaudeWorkspace MCP OAuth] Aviso descubriendo tools:', syncErr.message);
      }

      const authEnc = deps.encryptSecret(bearerHeader);
      const oauthEnc = deps.encryptSecret(JSON.stringify(oauthData));

      let targetId = pending.mcpId;
      if (!targetId) {
        const [existing] = await pool.query(
          'SELECT id FROM claude_workspace_mcps WHERE user_id = ? AND url = ? LIMIT 1',
          [pending.userId, pending.url]
        );
        if (existing && existing.length > 0) targetId = existing[0].id;
      }

      if (targetId) {
        await pool.query(
          `UPDATE claude_workspace_mcps
           SET name = ?, auth_header_enc = ?, oauth_data_enc = ?, tools_cache = ?, enabled = 1, last_synced_at = NOW()
           WHERE id = ? AND user_id = ?`,
          [pending.name, authEnc, oauthEnc, JSON.stringify(discovered), targetId, pending.userId]
        );
      } else {
        const newId = `mcp_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
        await pool.query(
          `INSERT INTO claude_workspace_mcps (id, user_id, name, url, auth_header_enc, oauth_data_enc, tools_cache, enabled, last_synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, NOW())`,
          [newId, pending.userId, pending.name, pending.url, authEnc, oauthEnc, JSON.stringify(discovered)]
        );
      }

      return res
        .status(200)
        .type('html')
        .send(renderOAuthCallbackHtml({ ok: true, name: pending.name, toolCount: discovered.length }));
    } catch (err) {
      return res
        .status(500)
        .type('html')
        .send(renderOAuthCallbackHtml({ ok: false, error: err.message || 'Error inesperado en OAuth MCP.' }));
    }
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

      const allowed = parseAllowedModels(user.allowed_models);
      const mappedModel = mapProxyModel(req.body?.model, allowed, DEFAULT_CLAUDE_MODEL);

      const winCheck = checkQuotaWindows(quota, mappedModel);
      if (winCheck.blocked) {
        return res.status(429).json({
          type: 'error',
          error: {
            type: 'rate_limit_error',
            message: winCheck.message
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
  PC_SCREEN_ANTHROPIC_TOOLS,
  isPcBridgeOnline,
  getPcBridgeInfo,
  disconnectPcBridge,
  dispatchPcToolCall,
  getActiveUserMcpTools,
  callUserMcpTool
};
