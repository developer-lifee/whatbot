const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool } = require('../database');
const { hashPassword, verifyAgentPassword, signSessionToken, verifySessionToken } = require('../authService');
const { transcribeAudioWithGemini } = require('../aiService');
const {
  registerClaudePcBridgeRoutes,
  PC_BRIDGE_ANTHROPIC_TOOLS,
  PC_SCREEN_ANTHROPIC_TOOLS,
  isPcBridgeOnline,
  getPcBridgeInfo,
  disconnectPcBridge,
  dispatchPcToolCall,
  getActiveUserMcpTools,
  callUserMcpTool
} = require('./claudePcBridgeRoutes');
const {
  registerClaudeBrowserBridgeRoutes,
  BROWSER_EXTENSION_ANTHROPIC_TOOLS,
  getBrowserBridgeInfo,
  disconnectBrowserBridge,
  dispatchBrowserToolCall
} = require('./claudeBrowserBridgeRoutes');

const CLAUDE_MODELS = [
  {
    id: 'claude-sonnet-5-6',
    name: 'Claude Sonnet 5.6',
    badge: 'Nuevo · Recomendado',
    description: 'Más potente que el antiguo Opus 5.5 a menor costo por token, visión y Artifacts',
    inputUsdPerM: 2.0,
    outputUsdPerM: 10.0,
    supportsVision: true,
    supportsThinking: true,
    thinkingMode: 'adaptive',
    supportsDisabledThinking: false
  },
  {
    id: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    badge: 'Ultra rápido',
    description: 'Respuestas instantáneas para consultas diarias y resúmenes',
    inputUsdPerM: 0.8,
    outputUsdPerM: 4.0,
    supportsVision: true,
    supportsThinking: true,
    thinkingMode: 'adaptive',
    supportsDisabledThinking: true
  },
  {
    id: 'claude-opus-5-6',
    name: 'Claude Opus 5.6',
    badge: 'Nuevo · Máxima potencia',
    description: 'Lo último en razonamiento profundo, arquitectura compleja y visión espacial',
    inputUsdPerM: 4.0,
    outputUsdPerM: 20.0,
    supportsVision: true,
    supportsThinking: true,
    thinkingMode: 'adaptive',
    supportsDisabledThinking: false
  },
  {
    id: 'claude-fable-5-2',
    name: 'Claude Fable 5.2',
    badge: 'Creativo',
    description: 'Narrativa, redacción creativa, guiones y estilo editorial',
    inputUsdPerM: 3.0,
    outputUsdPerM: 15.0,
    supportsVision: true,
    supportsThinking: true,
    thinkingMode: 'adaptive',
    supportsDisabledThinking: false
  }
];

const MODEL_MAP = new Map(CLAUDE_MODELS.map((m) => [m.id, m]));
const LEGACY_MODEL_UPGRADES = {
  'claude-sonnet-5-5': 'claude-sonnet-5-6',
  'claude-opus-5-5': 'claude-opus-5-6'
};
const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-5-6';
let USD_TO_COP = 3475; // Tasa efectiva en vivo (refrescada desde accountingService.getUsdToCopRate)
const DEFAULT_MONTHLY_CREDIT_COP = 120000; // Promoción vigente: $60.000 COP recibe $120.000 COP en créditos reales
let DEFAULT_MONTHLY_BUDGET_USD = Number((DEFAULT_MONTHLY_CREDIT_COP / USD_TO_COP).toFixed(2)); // ~$34.53 USD a $3.475

async function refreshLiveUsdToCopRate() {
  try {
    const { getUsdToCopRate } = require('../accountingService');
    const fx = await getUsdToCopRate();
    const rate = fx && Number(fx.effective_rate) > 2000 ? Number(fx.effective_rate) : null;
    if (rate) {
      USD_TO_COP = Math.round(rate);
      DEFAULT_MONTHLY_BUDGET_USD = Number((DEFAULT_MONTHLY_CREDIT_COP / USD_TO_COP).toFixed(2));
    }
  } catch (_) {}
}
refreshLiveUsdToCopRate().catch(() => {});
setInterval(() => { refreshLiveUsdToCopRate().catch(() => {}); }, 6 * 60 * 60 * 1000);
const DEFAULT_WINDOW_5H_USD = 3.0;
const DEFAULT_WINDOW_7D_USD = 7.5;
const CLAUDE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 días
const CLAUDE_SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || 'sheerit-admin-session-secret-2026';

function signClaudeSessionToken(payload) {
  const data = {
    ...payload,
    iat: Date.now(),
    exp: Date.now() + CLAUDE_SESSION_TTL_MS
  };
  const encoded = Buffer.from(JSON.stringify(data), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', CLAUDE_SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

const GENERATED_DOCS_DIR = path.join(__dirname, '..', 'claude_generated_docs');
try {
  fs.mkdirSync(GENERATED_DOCS_DIR, { recursive: true });
} catch (_) { }

function signGeneratedDocToken(docId, userId) {
  const payload = Buffer.from(JSON.stringify({ docId, userId, iat: Date.now() }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', CLAUDE_SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyGeneratedDocToken(docId, token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expected = crypto.createHmac('sha256', CLAUDE_SESSION_SECRET).update(encoded).digest('base64url');
  if (!sig || sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (data.docId !== docId) return null;
    return data;
  } catch {
    return null;
  }
}

const DOCUMENT_ANTHROPIC_TOOLS = [
  {
    name: 'create_document',
    description:
      'Genera un documento real descargable en el servidor (.docx Word, .pdf PDF, .xlsx Excel, .csv, .md, .txt o .html) a partir de contenido estructurado y devuelve un enlace directo de descarga para el usuario.',
    input_schema: {
      type: 'object',
      properties: {
        filename: {
          type: 'string',
          description: 'Nombre del archivo con su extensión, ej: informe_ventas.docx, contrato.pdf o presupuesto.xlsx'
        },
        format: {
          type: 'string',
          enum: ['docx', 'pdf', 'xlsx', 'csv', 'md', 'txt', 'html'],
          description: 'Formato de salida del documento.'
        },
        title: {
          type: 'string',
          description: 'Título principal opcional del documento.'
        },
        content: {
          type: 'string',
          description:
            'Contenido completo. Para docx/pdf/md/txt/html usar Markdown limpio (títulos #, ##, ###, listas - o 1., **negritas**, *cursivas* y tablas | a | b |). Para xlsx/csv enviar JSON {"sheets":[{"name":"Hoja1","rows":[["Col1","Col2"],["val1","val2"]]}]} o tabla Markdown o CSV.'
        }
      },
      required: ['filename', 'format', 'content']
    }
  }
];

function parseMarkdownInlineRuns(text, TextRun) {
  const runs = [];
  const raw = String(text || '');
  const regex = /(\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let lastIdx = 0;
  let m;
  while ((m = regex.exec(raw)) !== null) {
    if (m.index > lastIdx) {
      runs.push(new TextRun(raw.slice(lastIdx, m.index)));
    }
    const tok = m[0];
    if (tok.startsWith('**') && tok.endsWith('**')) {
      runs.push(new TextRun({ text: tok.slice(2, -2), bold: true }));
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      runs.push(new TextRun({ text: tok.slice(1, -1), italics: true }));
    }
    lastIdx = regex.lastIndex;
  }
  if (lastIdx < raw.length) {
    runs.push(new TextRun(raw.slice(lastIdx)));
  }
  return runs.length > 0 ? runs : [new TextRun('')];
}

async function generateWorkspaceDocument({ userId, filename, format, title = '', content = '' }) {
  const safeFormat = ['docx', 'pdf', 'xlsx', 'csv', 'md', 'txt', 'html'].includes(String(format || '').toLowerCase())
    ? String(format).toLowerCase()
    : 'docx';
  let cleanFilename = String(filename || `documento.${safeFormat}`)
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120);
  if (!cleanFilename) cleanFilename = `documento.${safeFormat}`;
  if (!cleanFilename.toLowerCase().endsWith(`.${safeFormat}`)) {
    cleanFilename = `${cleanFilename}.${safeFormat}`;
  }

  let fileBuffer;
  let mimeType;

  if (safeFormat === 'docx') {
    const { Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell, WidthType, ShadingType } = require('docx');
    const children = [];
    const cleanTitle = String(title || '').trim();
    const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
    const firstNonEmpty = lines.find((l) => l.trim().length > 0) || '';
    if (cleanTitle && !firstNonEmpty.trim().startsWith('# ')) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.TITLE,
          spacing: { after: 220 },
          children: [new TextRun({ text: cleanTitle, bold: true })]
        })
      );
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) {
        children.push(new Paragraph({ text: '', spacing: { after: 80 } }));
        continue;
      }
      if (/^[-*_]{3,}$/.test(trimmed)) continue;

      // Tabla Markdown
      if (
        trimmed.startsWith('|') &&
        trimmed.endsWith('|') &&
        i + 1 < lines.length &&
        /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())
      ) {
        const parseRow = (r) => r.trim().slice(1, -1).split('|').map((c) => c.trim());
        const headers = parseRow(lines[i]);
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].trim().startsWith('|') && lines[i].trim().endsWith('|')) {
          bodyRows.push(parseRow(lines[i]));
          i++;
        }
        i -= 1;

        const allTableRows = [
          new TableRow({
            tableHeader: true,
            children: headers.map(
              (h) =>
                new TableCell({
                  shading: { type: ShadingType.SOLID, color: 'EAE6DF', fill: 'EAE6DF' },
                  children: [new Paragraph({ children: [new TextRun({ text: h, bold: true })] })]
                })
            )
          }),
          ...bodyRows.map(
            (r) =>
              new TableRow({
                children: headers.map(
                  (_, cIdx) =>
                    new TableCell({
                      children: [new Paragraph({ children: parseMarkdownInlineRuns(r[cIdx] ?? '', TextRun) })]
                    })
                )
              })
          )
        ];
        children.push(
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: allTableRows
          })
        );
        children.push(new Paragraph({ text: '', spacing: { after: 120 } }));
        continue;
      }

      if (trimmed.startsWith('### ')) {
        children.push(new Paragraph({ heading: HeadingLevel.HEADING_3, spacing: { before: 160, after: 80 }, children: parseMarkdownInlineRuns(trimmed.slice(4), TextRun) }));
      } else if (trimmed.startsWith('## ')) {
        children.push(new Paragraph({ heading: HeadingLevel.HEADING_2, spacing: { before: 200, after: 100 }, children: parseMarkdownInlineRuns(trimmed.slice(3), TextRun) }));
      } else if (trimmed.startsWith('# ')) {
        children.push(new Paragraph({ heading: HeadingLevel.HEADING_1, spacing: { before: 240, after: 140 }, children: parseMarkdownInlineRuns(trimmed.slice(2), TextRun) }));
      } else if (/^[-*•]\s+/.test(trimmed)) {
        children.push(
          new Paragraph({
            bullet: { level: 0 },
            spacing: { after: 60 },
            children: parseMarkdownInlineRuns(trimmed.replace(/^[-*•]\s+/, ''), TextRun)
          })
        );
      } else if (/^\d+\.\s+/.test(trimmed)) {
        children.push(
          new Paragraph({
            indent: { left: 360 },
            spacing: { after: 60 },
            children: parseMarkdownInlineRuns(trimmed, TextRun)
          })
        );
      } else {
        children.push(
          new Paragraph({
            spacing: { after: 100 },
            children: parseMarkdownInlineRuns(line, TextRun)
          })
        );
      }
    }

    const doc = new Document({
      sections: [{ properties: {}, children: children.length > 0 ? children : [new Paragraph('')] }]
    });
    fileBuffer = await Packer.toBuffer(doc);
    mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  } else if (safeFormat === 'pdf') {
    const PDFDocument = require('pdfkit');
    const cleanTitle = String(title || '').trim();
    const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
    const stripInlineMd = (s) => String(s || '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*([^*]+)\*/g, '$1').replace(/`([^`]+)`/g, '$1');

    fileBuffer = await new Promise((resolve, reject) => {
      const pdfDoc = new PDFDocument({ size: 'A4', margin: 50 });
      const chunks = [];
      pdfDoc.on('data', (c) => chunks.push(c));
      pdfDoc.on('end', () => resolve(Buffer.concat(chunks)));
      pdfDoc.on('error', reject);

      const pageWidth = pdfDoc.page.width - pdfDoc.page.margins.left - pdfDoc.page.margins.right;
      const writeMixedRuns = (rawLine, opts = {}) => {
        const segments = String(rawLine || '').split(/(\*\*[^*]+\*\*)/g).filter(Boolean);
        if (segments.length <= 1) {
          const isBold = segments[0]?.startsWith('**') && segments[0]?.endsWith('**');
          pdfDoc
            .font(isBold ? 'Helvetica-Bold' : 'Helvetica')
            .fontSize(opts.fontSize || 10.5)
            .text(stripInlineMd(rawLine), { align: 'left', ...opts });
          return;
        }
        segments.forEach((seg, idx) => {
          const isBold = seg.startsWith('**') && seg.endsWith('**');
          const txt = stripInlineMd(seg);
          const isLast = idx === segments.length - 1;
          pdfDoc
            .font(isBold ? 'Helvetica-Bold' : 'Helvetica')
            .fontSize(opts.fontSize || 10.5)
            .text(txt, { continued: !isLast, align: 'left', ...opts });
        });
      };

      const firstNonEmpty = lines.find((l) => l.trim().length > 0) || '';
      if (cleanTitle && !firstNonEmpty.trim().startsWith('# ')) {
        pdfDoc.font('Helvetica-Bold').fontSize(18).fillColor('#111827').text(stripInlineMd(cleanTitle));
        pdfDoc.moveDown(0.5);
      }

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed) {
          pdfDoc.moveDown(0.35);
          continue;
        }
        if (/^[-*_]{3,}$/.test(trimmed)) {
          const y = pdfDoc.y + 4;
          pdfDoc.moveTo(50, y).lineTo(50 + pageWidth, y).strokeColor('#d1d5db').lineWidth(0.7).stroke();
          pdfDoc.moveDown(0.5);
          continue;
        }

        // Tabla Markdown
        if (
          trimmed.startsWith('|') &&
          trimmed.endsWith('|') &&
          i + 1 < lines.length &&
          /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())
        ) {
          const parseRow = (r) => r.trim().slice(1, -1).split('|').map((c) => stripInlineMd(c.trim()));
          const headers = parseRow(lines[i]);
          i += 2;
          const bodyRows = [];
          while (i < lines.length && lines[i].trim().startsWith('|') && lines[i].trim().endsWith('|')) {
            bodyRows.push(parseRow(lines[i]));
            i++;
          }
          i -= 1;

          const colCount = Math.max(1, headers.length);
          const colW = pageWidth / colCount;
          const drawRow = (cells, isHeader = false) => {
            if (pdfDoc.y > pdfDoc.page.height - 80) pdfDoc.addPage();
            const startY = pdfDoc.y;
            const heights = cells.map((c) =>
              pdfDoc.font(isHeader ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).heightOfString(String(c || ''), { width: colW - 8 })
            );
            const rowH = Math.max(20, Math.max(...heights) + 10);
            if (isHeader) {
              pdfDoc.rect(50, startY, pageWidth, rowH).fillAndStroke('#f3f4f6', '#d1d5db');
            } else {
              pdfDoc.rect(50, startY, pageWidth, rowH).strokeColor('#e5e7eb').stroke();
            }
            cells.forEach((cell, cIdx) => {
              pdfDoc
                .fillColor('#111827')
                .font(isHeader ? 'Helvetica-Bold' : 'Helvetica')
                .fontSize(9)
                .text(String(cell || ''), 54 + cIdx * colW, startY + 5, { width: colW - 8 });
            });
            pdfDoc.y = startY + rowH;
            pdfDoc.x = 50;
          };
          drawRow(headers, true);
          bodyRows.forEach((r) => drawRow(headers.map((_, idx) => r[idx] || ''), false));
          pdfDoc.moveDown(0.5);
          continue;
        }

        pdfDoc.fillColor('#111827');
        if (trimmed.startsWith('### ')) {
          pdfDoc.moveDown(0.25);
          pdfDoc.font('Helvetica-Bold').fontSize(12).text(stripInlineMd(trimmed.slice(4)));
          pdfDoc.moveDown(0.2);
        } else if (trimmed.startsWith('## ')) {
          pdfDoc.moveDown(0.35);
          pdfDoc.font('Helvetica-Bold').fontSize(14).text(stripInlineMd(trimmed.slice(3)));
          pdfDoc.moveDown(0.25);
        } else if (trimmed.startsWith('# ')) {
          pdfDoc.moveDown(0.4);
          pdfDoc.font('Helvetica-Bold').fontSize(17).text(stripInlineMd(trimmed.slice(2)));
          pdfDoc.moveDown(0.3);
        } else if (/^[-*•]\s+/.test(trimmed)) {
          writeMixedRuns(`• ${trimmed.replace(/^[-*•]\s+/, '')}`, { indent: 12, fontSize: 10.5 });
          pdfDoc.moveDown(0.15);
        } else if (/^\d+\.\s+/.test(trimmed)) {
          writeMixedRuns(trimmed, { indent: 12, fontSize: 10.5 });
          pdfDoc.moveDown(0.15);
        } else {
          writeMixedRuns(line, { fontSize: 10.5 });
          pdfDoc.moveDown(0.25);
        }
      }
      pdfDoc.end();
    });
    mimeType = 'application/pdf';
  } else if (safeFormat === 'xlsx') {
    const XLSX = require('xlsx');
    const wb = XLSX.utils.book_new();
    let addedSheet = false;
    const rawContent = String(content || '').trim();
    if (rawContent.startsWith('{')) {
      try {
        const parsed = JSON.parse(rawContent);
        if (Array.isArray(parsed.sheets) && parsed.sheets.length > 0) {
          for (const sh of parsed.sheets.slice(0, 12)) {
            const sName = String(sh.name || 'Hoja1').replace(/[\\/?*[\]:]/g, '').slice(0, 31) || 'Hoja1';
            const rows = Array.isArray(sh.rows) ? sh.rows : [];
            XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), sName);
            addedSheet = true;
          }
        }
      } catch (_) { }
    }
    if (!addedSheet) {
      const lines = rawContent.split(/\r?\n/).filter((l) => l.trim() && !/^\|[\s:|-]+\|$/.test(l.trim()));
      const aoa = lines.map((l) => {
        const tr = l.trim();
        if (tr.startsWith('|') && tr.endsWith('|')) {
          return tr.slice(1, -1).split('|').map((c) => c.trim());
        }
        return tr.split(/[,;\t]/).map((c) => c.trim());
      });
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa.length > 0 ? aoa : [['']]), 'Datos');
    }
    fileBuffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  } else {
    fileBuffer = Buffer.from(String(content || ''), 'utf8');
    const textMimes = {
      csv: 'text/csv; charset=utf-8',
      md: 'text/markdown; charset=utf-8',
      txt: 'text/plain; charset=utf-8',
      html: 'text/html; charset=utf-8'
    };
    mimeType = textMimes[safeFormat] || 'application/octet-stream';
  }

  const docId = `doc_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
  const storedPath = path.join(GENERATED_DOCS_DIR, `${docId}_${cleanFilename}`);
  const metaPath = path.join(GENERATED_DOCS_DIR, `${docId}.meta.json`);
  await fs.promises.writeFile(storedPath, fileBuffer);
  await fs.promises.writeFile(
    metaPath,
    JSON.stringify({
      id: docId,
      userId,
      filename: cleanFilename,
      mimeType,
      size: fileBuffer.length,
      storedPath,
      createdAt: new Date().toISOString()
    }),
    'utf8'
  );

  const token = signGeneratedDocToken(docId, userId);
  const publicBase = String(process.env.PUBLIC_BASE_URL || 'https://sheerit.co').replace(/\/+$/, '');
  return {
    docId,
    filename: cleanFilename,
    size: fileBuffer.length,
    downloadUrl: `${publicBase}/api/claude-workspace/files/${docId}?t=${encodeURIComponent(token)}`
  };
}
const TASK_ANTHROPIC_TOOLS = [
  {
    name: 'update_task_list',
    description:
      'Crea o actualiza la lista de tareas visible para el usuario en trabajos largos (3 o más pasos, investigación, varios archivos o entregables). ' +
      'Envía SIEMPRE la lista completa. Marca una sola tarea in_progress a la vez y márcala completed apenas termine. La última tarea debe ser verificar el trabajo.',
    input_schema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: 'Lista completa de tareas en orden.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Tarea en imperativo, breve.' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] }
            },
            required: ['title', 'status']
          }
        }
      },
      required: ['tasks']
    }
  }
];

function normalizeTaskList(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list
    .slice(0, 30)
    .map((t) => ({
      title: String(t?.title || '').trim().slice(0, 200),
      status: ['pending', 'in_progress', 'completed'].includes(t?.status) ? t.status : 'pending'
    }))
    .filter((t) => t.title);
}

function formatSourcesMarkdown(citationsMap) {
  if (!citationsMap || citationsMap.size === 0) return '';
  const lines = [];
  for (const [url, title] of citationsMap) {
    const safeTitle = String(title || url).replace(/[\[\]]/g, '').slice(0, 140);
    lines.push(`- [${safeTitle}](${url})`);
  }
  return `\n\n**Fuentes:**\n${lines.join('\n')}`;
}

const AVG_TURN_INPUT_TOKENS = 2000;
const AVG_TURN_OUTPUT_TOKENS = 600;
const MAX_SINGLE_TURN_COST_USD = 2.0;
const WEB_SEARCH_COST_USD = 0.01;
const WEB_SERVER_TOOLS = [
  {
    type: 'web_search_20250305',
    name: 'web_search',
    max_uses: 5
  },
  {
    type: 'web_fetch_20250910',
    name: 'web_fetch',
    max_uses: 5,
    max_content_tokens: 15000
  }
];

function formatMinutesWait(mins) {
  const m = Math.max(1, Math.round(Number(mins || 0)));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem > 0 ? `${h}h ${rem}m` : `${h}h`;
}

function checkQuotaWindows(quota, targetModelId = '') {
  if (quota.messagesRemainingToday <= 0) {
    return {
      blocked: true,
      code: 'daily_limit',
      message: `Alcanzaste tu límite diario de ${quota.dailyLimit} mensajes. Se restablece a medianoche.`
    };
  }
  if (quota.remainingBudgetUsd <= 0) {
    return {
      blocked: true,
      code: 'monthly_budget',
      message: `Alcanzaste el saldo mensual de tu plan ($${quota.monthlyBudgetUsd.toFixed(2)} USD / $${quota.monthlyBudgetCop.toLocaleString('es-CO')} COP). Escríbenos por WhatsApp si deseas recargar saldo.`
    };
  }
  if (quota.unlimitedPace) {
    return { blocked: false, code: 'unlimited_pace' };
  }
  if (quota.window7dBudgetUsd > 0 && quota.window7dRemainingUsd <= 0) {
    const hrs = quota.window7dResetInHours || 24;
    const label = hrs >= 24 ? `${Math.ceil(hrs / 24)} día(s)` : `${hrs}h`;
    return {
      blocked: true,
      code: 'window_7d',
      message: `Alcanzaste el cupo semanal ($${quota.window7dBudgetUsd.toFixed(2)} USD). Se libera automáticamente en ~${label}. Si prefieres gastar tu saldo sin ventanas, puedes activar "Deslimitar consumo" en tu barra de saldo.`
    };
  }
  if (quota.window5hBudgetUsd > 0 && quota.window5hRemainingUsd <= 0) {
    const isHaiku = String(targetModelId || '').toLowerCase().includes('haiku');
    // Si ya llenó las 5h en Sonnet/Opus, permitir Haiku 5.5 con un margen suave extra (hasta 1.25x de la ventana 5h)
    if (isHaiku && quota.cost5hUsd < quota.window5hBudgetUsd * 1.25) {
      return { blocked: false, code: 'haiku_grace' };
    }
    return {
      blocked: true,
      code: 'window_5h',
      message: `Alcanzaste tu cupo de la ventana de 5 horas ($${quota.window5hBudgetUsd.toFixed(2)} USD). Se renueva en ${formatMinutesWait(quota.window5hResetInMinutes)} — puedes usar Claude Haiku 5.5 sin esperar o activar "Deslimitar consumo" en tu barra de saldo.`
    };
  }
  return { blocked: false, code: 'ok' };
}

function resolveUserMonthlyBudgetUsd(user) {
  const explicitUsd = Number(user?.monthly_budget_usd || 0);
  if (Number.isFinite(explicitUsd) && explicitUsd > 0) {
    return Number(explicitUsd.toFixed(2));
  }
  const priceCop = Number(user?.monthly_price || 0);
  if (priceCop <= 60000) {
    return DEFAULT_MONTHLY_BUDGET_USD;
  }
  return Number((priceCop / USD_TO_COP).toFixed(2));
}

function resolveMonthlyBudgetCop(monthlyBudgetUsd) {
  return monthlyBudgetUsd === DEFAULT_MONTHLY_BUDGET_USD
    ? DEFAULT_MONTHLY_CREDIT_COP
    : Math.round(monthlyBudgetUsd * USD_TO_COP);
}

function buildModelEstimates(remainingUsd, fullBudgetUsd, allowedModelIds = null) {
  const targetModels = Array.isArray(allowedModelIds) && allowedModelIds.length > 0
    ? CLAUDE_MODELS.filter((m) => allowedModelIds.includes(m.id))
    : CLAUDE_MODELS;
  const list = targetModels.length > 0 ? targetModels : CLAUDE_MODELS;

  const costs = list.map((m) => {
    const avgCostPerMsgUsd =
      (AVG_TURN_INPUT_TOKENS / 1000000) * m.inputUsdPerM +
      (AVG_TURN_OUTPUT_TOKENS / 1000000) * m.outputUsdPerM;
    return avgCostPerMsgUsd > 0 ? avgCostPerMsgUsd : 0.001;
  });
  const minCost = Math.min(...costs);

  return list.map((m, idx) => {
    const safePerMsg = costs[idx];
    const estimatedMsgsRemaining = Math.max(0, Math.floor(Math.max(0, remainingUsd) / safePerMsg));
    const estimatedMsgsFullPlan = Math.max(0, Math.floor(Math.max(0, fullBudgetUsd) / safePerMsg));
    return {
      modelId: m.id,
      name: m.name,
      badge: m.badge || '',
      avgCostPerMsgUsd: Number(safePerMsg.toFixed(5)),
      avgCostPerMsgCop: Math.max(1, Math.round(safePerMsg * USD_TO_COP)),
      estimatedMsgsRemaining,
      estimatedMsgsFullPlan,
      relativeMultiplier: minCost > 0 ? Number((safePerMsg / minCost).toFixed(1)) : 1
    };
  });
}

const THINKING_BUDGETS = {
  off: 0,
  low: 1024,
  medium: 3072,
  high: 6144
};

let tablesReadyPromise = null;
async function ensureClaudeWorkspaceTables() {
  if (tablesReadyPromise) return tablesReadyPromise;
  tablesReadyPromise = (async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS claude_workspace_users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(120) NOT NULL UNIQUE,
        display_name VARCHAR(120) NOT NULL,
        phone VARCHAR(32) NULL,
        password_hash VARCHAR(255) NOT NULL,
        plan_name VARCHAR(80) NOT NULL DEFAULT 'Claude Pro 60K',
        monthly_price INT NOT NULL DEFAULT 60000,
        status ENUM('active','suspended','expired') NOT NULL DEFAULT 'active',
        expires_at DATETIME NULL,
        daily_message_limit INT NOT NULL DEFAULT 300,
        monthly_token_budget INT NOT NULL DEFAULT 2000000,
        monthly_budget_usd DECIMAL(10,4) NULL,
        allowed_models JSON NULL,
        max_concurrent_sessions INT NOT NULL DEFAULT 3,
        token_version INT NOT NULL DEFAULT 1,
        notes TEXT NULL,
        created_by VARCHAR(120) NULL,
        last_login_at DATETIME NULL,
        last_login_ip VARCHAR(64) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    try {
      await pool.query(
        'ALTER TABLE claude_workspace_users ADD COLUMN monthly_budget_usd DECIMAL(10,4) NULL AFTER monthly_token_budget'
      );
    } catch (alterErr) {
      if (alterErr?.code !== 'ER_DUP_FIELDNAME') {
        console.warn('[ClaudeWorkspace] Aviso migración monthly_budget_usd:', alterErr.message);
      }
    }

    const cliColumns = [
      'ALTER TABLE claude_workspace_users ADD COLUMN window_5h_budget_usd DECIMAL(10,4) NULL AFTER monthly_budget_usd',
      'ALTER TABLE claude_workspace_users ADD COLUMN window_7d_budget_usd DECIMAL(10,4) NULL AFTER window_5h_budget_usd',
      'ALTER TABLE claude_workspace_users ADD COLUMN unlimited_pace TINYINT(1) NOT NULL DEFAULT 0 AFTER window_7d_budget_usd',
      'ALTER TABLE claude_workspace_users ADD COLUMN cli_enabled TINYINT(1) NOT NULL DEFAULT 1 AFTER max_concurrent_sessions',
      'ALTER TABLE claude_workspace_users ADD COLUMN cli_api_key_hash VARCHAR(64) NULL AFTER cli_enabled',
      'ALTER TABLE claude_workspace_users ADD COLUMN cli_api_key_enc TEXT NULL AFTER cli_api_key_hash',
      'ALTER TABLE claude_workspace_users ADD COLUMN cli_api_key_prefix VARCHAR(32) NULL AFTER cli_api_key_enc',
      'CREATE UNIQUE INDEX idx_cwu_cli_key_hash ON claude_workspace_users (cli_api_key_hash)'
    ];
    for (const ddl of cliColumns) {
      try {
        await pool.query(ddl);
      } catch (alterErr) {
        if (alterErr?.code !== 'ER_DUP_FIELDNAME' && alterErr?.code !== 'ER_DUP_KEYNAME') {
          console.warn('[ClaudeWorkspace] Aviso migración CLI:', alterErr.message);
        }
      }
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS claude_workspace_sessions (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        session_jti VARCHAR(64) NOT NULL UNIQUE,
        ip_address VARCHAR(64) NULL,
        user_agent VARCHAR(255) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        last_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        revoked_at DATETIME NULL,
        INDEX idx_cws_user_revoked (user_id, revoked_at),
        FOREIGN KEY (user_id) REFERENCES claude_workspace_users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS claude_workspace_conversations (
        id VARCHAR(64) PRIMARY KEY,
        user_id INT NOT NULL,
        title VARCHAR(200) NOT NULL DEFAULT 'Nuevo chat',
        model VARCHAR(80) NOT NULL DEFAULT 'claude-sonnet-5-6',
        system_prompt TEXT NULL,
        pinned TINYINT(1) NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_cwc_user (user_id, updated_at),
        FOREIGN KEY (user_id) REFERENCES claude_workspace_users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS claude_workspace_messages (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        conversation_id VARCHAR(64) NOT NULL,
        user_id INT NOT NULL,
        role ENUM('user','assistant') NOT NULL,
        content LONGTEXT NOT NULL,
        thinking LONGTEXT NULL,
        attachments_meta JSON NULL,
        model VARCHAR(80) NULL,
        input_tokens INT NOT NULL DEFAULT 0,
        output_tokens INT NOT NULL DEFAULT 0,
        cost_usd DECIMAL(10,6) NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_cwm_conv (conversation_id, id),
        FOREIGN KEY (conversation_id) REFERENCES claude_workspace_conversations(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES claude_workspace_users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS claude_workspace_usage_logs (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        conversation_id VARCHAR(64) NULL,
        model VARCHAR(80) NOT NULL,
        input_tokens INT NOT NULL DEFAULT 0,
        output_tokens INT NOT NULL DEFAULT 0,
        cache_read_tokens INT NOT NULL DEFAULT 0,
        cost_usd DECIMAL(10,6) NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_cwul_user_date (user_id, created_at),
        FOREIGN KEY (user_id) REFERENCES claude_workspace_users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS claude_workspace_folders (
        id VARCHAR(64) PRIMARY KEY,
        user_id INT NOT NULL,
        name VARCHAR(120) NOT NULL,
        icon VARCHAR(16) NOT NULL DEFAULT '📁',
        instructions TEXT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_cwf_user (user_id, updated_at),
        FOREIGN KEY (user_id) REFERENCES claude_workspace_users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS claude_workspace_skills (
        id VARCHAR(64) PRIMARY KEY,
        user_id INT NOT NULL,
        folder_id VARCHAR(64) NULL,
        name VARCHAR(120) NOT NULL,
        description VARCHAR(255) NULL,
        source_url VARCHAR(500) NULL,
        content LONGTEXT NOT NULL,
        enabled TINYINT(1) NOT NULL DEFAULT 1,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_cwsk_user (user_id, enabled),
        FOREIGN KEY (user_id) REFERENCES claude_workspace_users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS claude_workspace_mcps (
        id VARCHAR(64) PRIMARY KEY,
        user_id INT NOT NULL,
        name VARCHAR(120) NOT NULL,
        url VARCHAR(500) NOT NULL,
        auth_header_enc TEXT NULL,
        oauth_data_enc TEXT NULL,
        tools_cache JSON NULL,
        enabled TINYINT(1) NOT NULL DEFAULT 1,
        last_synced_at DATETIME NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_cw_mcp_user (user_id, enabled),
        FOREIGN KEY (user_id) REFERENCES claude_workspace_users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    try {
      await pool.query('ALTER TABLE claude_workspace_mcps ADD COLUMN oauth_data_enc TEXT NULL AFTER auth_header_enc');
    } catch { }

    try {
      await pool.query(
        "UPDATE claude_workspace_users SET daily_message_limit = 2000 WHERE monthly_price > 0 AND daily_message_limit < 2000 AND COALESCE(plan_name, '') NOT LIKE '%Demo%'"
      );
      await pool.query(
        'UPDATE claude_workspace_users SET monthly_budget_usd = 24.00 WHERE monthly_price = 60000 AND (monthly_budget_usd IS NULL OR monthly_budget_usd IN (16.67, 23.81))'
      );
    } catch { }

    try {
      await pool.query(
        'ALTER TABLE claude_workspace_conversations ADD COLUMN folder_id VARCHAR(64) NULL AFTER user_id'
      );
    } catch (alterErr) {
      if (alterErr?.code !== 'ER_DUP_FIELDNAME') {
        console.warn('[ClaudeWorkspace] Aviso migración folder_id:', alterErr.message);
      }
    }

    try {
      await pool.query(
        'ALTER TABLE claude_workspace_users ADD COLUMN custom_instructions TEXT NULL AFTER notes'
      );
    } catch (alterErr) {
      if (alterErr?.code !== 'ER_DUP_FIELDNAME') {
        console.warn('[ClaudeWorkspace] Aviso migración custom_instructions:', alterErr.message);
      }
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS claude_workspace_memories (
        id VARCHAR(64) PRIMARY KEY,
        user_id INT NOT NULL,
        content TEXT NOT NULL,
        category VARCHAR(64) NULL DEFAULT 'general',
        source VARCHAR(32) NOT NULL DEFAULT 'manual',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_cwmem_user (user_id, updated_at),
        FOREIGN KEY (user_id) REFERENCES claude_workspace_users(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
  })().catch((err) => {
    tablesReadyPromise = null;
    throw err;
  });
  return tablesReadyPromise;
}

// --- Cifrado AES-256-GCM para Anthropic API Key en system_configs ---
function getAesKey() {
  const secret = process.env.CLAUDE_KEY_ENCRYPTION_SECRET || process.env.ADMIN_SESSION_SECRET || 'sheerit-admin-session-secret-2026';
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptSecret(plainText) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getAesKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecret(payload) {
  if (!payload || typeof payload !== 'string') return null;
  const parts = payload.split(':');
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const enc = Buffer.from(parts[2], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getAesKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function maskApiKey(key) {
  if (!key || typeof key !== 'string') return '';
  const trimmed = key.trim();
  if (trimmed.length <= 12) return 'sk-ant-****';
  return `${trimmed.slice(0, 10)}...${trimmed.slice(-4)}`;
}

function hashCliKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey || '')).digest('hex');
}

function formatCliKeyPrefix(rawKey) {
  const s = String(rawKey || '').trim();
  if (s.length <= 20) return 'sk-sheerit-****';
  return `${s.slice(0, 15)}...${s.slice(-4)}`;
}

function generateCliApiKey() {
  return `sk-sheerit-${crypto.randomBytes(24).toString('hex')}`;
}

async function ensureUserCliApiKey(userOrId, { forceRotate = false } = {}) {
  const userObj = typeof userOrId === 'object' && userOrId !== null ? userOrId : { id: Number(userOrId) };
  const uid = Number(userObj.id);
  if (!uid) throw new Error('Usuario inválido para generar llave CLI.');

  let current = userObj;
  if (!forceRotate && (!current.cli_api_key_enc || !current.cli_api_key_hash)) {
    const [rows] = await pool.query(
      'SELECT id, cli_api_key_hash, cli_api_key_enc, cli_api_key_prefix FROM claude_workspace_users WHERE id = ? LIMIT 1',
      [uid]
    );
    if (rows && rows[0]) current = rows[0];
  }

  if (!forceRotate && current.cli_api_key_hash && current.cli_api_key_enc) {
    const decrypted = decryptSecret(current.cli_api_key_enc);
    if (decrypted && decrypted.startsWith('sk-sheerit-')) {
      return {
        apiKey: decrypted,
        prefix: current.cli_api_key_prefix || formatCliKeyPrefix(decrypted)
      };
    }
  }

  const rawKey = generateCliApiKey();
  const keyHash = hashCliKey(rawKey);
  const keyEnc = encryptSecret(rawKey);
  const keyPrefix = formatCliKeyPrefix(rawKey);

  await pool.query(
    'UPDATE claude_workspace_users SET cli_api_key_hash = ?, cli_api_key_enc = ?, cli_api_key_prefix = ? WHERE id = ?',
    [keyHash, keyEnc, keyPrefix, uid]
  );

  return { apiKey: rawKey, prefix: keyPrefix };
}

async function getSystemConfigValue(key) {
  const [rows] = await pool.query('SELECT cfg_value FROM system_configs WHERE cfg_key = ? LIMIT 1', [key]);
  return rows && rows.length > 0 ? rows[0].cfg_value : null;
}

async function setSystemConfigValue(key, val) {
  await pool.query(
    'INSERT INTO system_configs (cfg_key, cfg_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE cfg_value = VALUES(cfg_value)',
    [key, String(val)]
  );
}

async function resolveAnthropicApiKey() {
  try {
    const enc = await getSystemConfigValue('claude_workspace_api_key_enc');
    if (enc) {
      const dec = decryptSecret(enc);
      if (dec && dec.trim()) {
        return { key: dec.trim(), source: 'db' };
      }
    }
  } catch {
    // fallback to env
  }
  const envKey = String(process.env.ANTHROPIC_API_KEY || '').trim();
  if (envKey) return { key: envKey, source: 'env' };
  return { key: null, source: 'none' };
}

function formatAnthropicUpstreamError(status, rawBody, ctx = {}) {
  let errType = 'unknown_error';
  let rawMessage = `Anthropic respondió HTTP ${status}`;
  try {
    const parsedErr = JSON.parse(rawBody || '');
    if (parsedErr?.error?.type) errType = String(parsedErr.error.type);
    if (parsedErr?.error?.message) rawMessage = String(parsedErr.error.message);
  } catch {
    // keep defaults
  }

  console.error(
    `[Claude Workspace] Anthropic upstream error HTTP ${status} (userId=${ctx.userId ?? '?'}, model=${ctx.model || '?'}, keySource=${ctx.keySource || '?'}, step=${ctx.step ?? '?'}, type=${errType}): ${rawMessage}`
  );

  const isAuthOrBillingIssue =
    status === 401 ||
    status === 402 ||
    errType === 'authentication_error' ||
    /invalid x-api-key|credit balance is too low|billing/i.test(rawMessage);

  if (isAuthOrBillingIssue) {
    return 'El servicio de Claude está en mantenimiento temporal de credenciales/capacidad. Nuestro equipo técnico ya fue alertado; por favor intenta de nuevo en unos minutos.';
  }
  if (status === 429 || errType === 'rate_limit_error') {
    return 'Claude está recibiendo mucha demanda en este momento (límite temporal de velocidad). Espera unos segundos e intenta de nuevo.';
  }
  if (status === 529 || errType === 'overloaded_error') {
    return 'Los servidores de Anthropic están temporalmente saturados. Por favor intenta nuevamente en unos segundos.';
  }
  return rawMessage;
}

const BACKUP_KEYS_CFG_KEY = 'claude_workspace_backup_api_keys_enc';
const ANTHROPIC_ALERT_GROUP_JID = '120363427163636523@g.us';
const anthropicAlertCooldowns = new Map();
let anthropicRotationLock = null;

async function getBackupAnthropicKeys() {
  try {
    const enc = await getSystemConfigValue(BACKUP_KEYS_CFG_KEY);
    if (!enc) return [];
    const dec = decryptSecret(enc);
    if (!dec) return [];
    const parsed = JSON.parse(dec);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((k) => String(k || '').trim())
      .filter((k) => k.startsWith('sk-ant-') && k.length >= 20);
  } catch {
    return [];
  }
}

async function setBackupAnthropicKeys(keys) {
  const unique = [];
  const seen = new Set();
  for (const raw of Array.isArray(keys) ? keys : []) {
    const k = String(raw || '').trim();
    if (!k.startsWith('sk-ant-') || k.length < 20 || seen.has(k)) continue;
    seen.add(k);
    unique.push(k);
  }
  await setSystemConfigValue(BACKUP_KEYS_CFG_KEY, encryptSecret(JSON.stringify(unique)));
  return unique;
}

async function probeAnthropicKey(apiKey) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) return { ok: false, status: 0, detail: 'empty_key' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch('https://api.anthropic.com/v1/models', {
      method: 'GET',
      headers: {
        'x-api-key': cleanKey,
        'anthropic-version': '2023-06-01'
      },
      signal: ctrl.signal
    });
    const txt = await res.text().catch(() => '');
    return { ok: res.status === 200, status: res.status, detail: txt.slice(0, 180) };
  } catch (err) {
    return { ok: false, status: 0, detail: err.message };
  } finally {
    clearTimeout(timer);
  }
}

async function notifyAnthropicKeyAlert(alertKeyId, messageText) {
  const now = Date.now();
  const lastAt = anthropicAlertCooldowns.get(alertKeyId) || 0;
  if (now - lastAt < 30 * 60 * 1000) return false;
  anthropicAlertCooldowns.set(alertKeyId, now);
  try {
    const payload = {
      phone: ANTHROPIC_ALERT_GROUP_JID,
      fromLine: '311',
      password: 'admin123',
      agentName: 'Monitor Claude',
      message: messageText
    };
    const res = await fetch('http://127.0.0.1:3001/api/admin/chat-messages/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return res.ok;
  } catch (err) {
    console.warn('[Claude Key Monitor] Error enviando alerta WhatsApp:', err.message);
    return false;
  }
}

async function rotateAnthropicKeyOnFailure(failedKey, reason) {
  if (anthropicRotationLock) {
    return anthropicRotationLock;
  }
  anthropicRotationLock = (async () => {
    try {
      const currentResolved = await resolveAnthropicApiKey();
      if (currentResolved.key && failedKey && currentResolved.key !== failedKey) {
        const currentCheck = await probeAnthropicKey(currentResolved.key);
        if (currentCheck.ok) {
          return { rotated: true, newKey: currentResolved.key };
        }
      }

      const backups = await getBackupAnthropicKeys();
      let chosenKey = null;
      const remaining = [];
      for (const candidate of backups) {
        if (!chosenKey && candidate !== failedKey) {
          const check = await probeAnthropicKey(candidate);
          if (check.ok) {
            chosenKey = candidate;
            continue;
          }
        }
        if (candidate !== failedKey) {
          remaining.push(candidate);
        }
      }

      const maskedFailed = failedKey ? maskApiKey(failedKey) : 'N/A';
      if (chosenKey) {
        await setSystemConfigValue('claude_workspace_api_key_enc', encryptSecret(chosenKey));
        await setBackupAnthropicKeys(remaining);
        const maskedNew = maskApiKey(chosenKey);
        console.warn(`[Claude Key Failover] 🔄 Llave ${maskedFailed} falló (${reason}). Promovida llave de respaldo ${maskedNew} (quedan ${remaining.length} respaldo(s)).`);
        await notifyAnthropicKeyAlert(
          `rotated:${maskedFailed}`,
          `🔄 *FAILOVER AUTOMÁTICO DE API KEY (CLAUDE WORKSPACE)*\n\n` +
          `• *Llave caída:* \`${maskedFailed}\`\n` +
          `• *Motivo:* ${reason}\n` +
          `• *Nueva llave activa:* \`${maskedNew}\` ✅\n` +
          `• *Respaldos restantes:* ${remaining.length}\n\n` +
          `_Los usuarios siguen operando sin interrupción. Agrega otro respaldo cuando puedas._`
        );
        return { rotated: true, newKey: chosenKey };
      }

      console.error(`[Claude Key Failover] 🚨 Llave ${maskedFailed} falló (${reason}) y NO hay llaves de respaldo válidas.`);
      await notifyAnthropicKeyAlert(
        `down:${maskedFailed}`,
        `🚨 *ALERTA CRÍTICA: API KEY DE CLAUDE CAÍDA SIN RESPALDO*\n\n` +
        `• *Llave caída:* \`${maskedFailed}\`\n` +
        `• *Motivo:* ${reason}\n` +
        `• *Respaldos disponibles:* 0 válidos\n\n` +
        `⚠️ Pega una nueva llave de Anthropic en el panel admin (o envíamela por aquí) para restaurar *sheerit.co/claude* de inmediato.`
      );
      return { rotated: false, newKey: null };
    } catch (err) {
      console.error('[Claude Key Failover] Error ejecutando rotación:', err.message);
      return { rotated: false, newKey: null };
    } finally {
      anthropicRotationLock = null;
    }
  })();
  return anthropicRotationLock;
}

function startAnthropicKeyMonitor() {
  const isClaudeWorker =
    process.env.name === 'sheerit-claude' ||
    (require.main && String(require.main.filename || '').includes('claudeWorker'));
  if (!isClaudeWorker || global.__claudeAnthropicKeyMonitorStarted) return;
  global.__claudeAnthropicKeyMonitorStarted = true;

  const runCheck = async () => {
    try {
      const { key } = await resolveAnthropicApiKey();
      if (!key) return;
      const probe = await probeAnthropicKey(key);
      if (probe.status === 401 || probe.status === 403) {
        console.warn(`[Claude Key Monitor] ⚠️ La llave activa ${maskApiKey(key)} devolvió HTTP ${probe.status}. Iniciando failover/alerta...`);
        await rotateAnthropicKeyOnFailure(key, `Monitor preventivo HTTP ${probe.status}`);
      }
    } catch (err) {
      console.warn('[Claude Key Monitor] Error en verificación periódica:', err.message);
    }
  };

  setTimeout(runCheck, 15000).unref();
  setInterval(runCheck, 5 * 60 * 1000).unref();
  console.log('🛡️ [Claude Key Monitor] Vigilancia preventiva de API Key Anthropic activa (cada 5 min).');
}

async function getDefaultClaudeModel() {
  try {
    const val = await getSystemConfigValue('claude_workspace_default_model');
    if (val && MODEL_MAP.has(val.trim())) return val.trim();
  } catch {
    // ignore
  }
  return DEFAULT_CLAUDE_MODEL;
}

// --- Helpers de Auth & Rate Limit ---
const loginFailures = new Map(); // key: ip:username -> { count, resetAt }
const LOGIN_MAX_ATTEMPTS = 8;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

function checkLoginRateLimit(ip, username) {
  const now = Date.now();
  const key = `${ip}:${username}`;
  const rec = loginFailures.get(key);
  if (!rec || now > rec.resetAt) return { blocked: false, retryMinutes: 0 };
  if (rec.count >= LOGIN_MAX_ATTEMPTS) {
    return { blocked: true, retryMinutes: Math.max(1, Math.ceil((rec.resetAt - now) / 60000)) };
  }
  return { blocked: false, retryMinutes: 0 };
}

function recordLoginFailure(ip, username) {
  const now = Date.now();
  const key = `${ip}:${username}`;
  const rec = loginFailures.get(key);
  if (!rec || now > rec.resetAt) {
    loginFailures.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    rec.count += 1;
    loginFailures.set(key, rec);
  }
  if (loginFailures.size > 5000) {
    for (const [k, v] of loginFailures.entries()) {
      if (now > v.resetAt) loginFailures.delete(k);
    }
  }
}

function clearLoginFailure(ip, username) {
  loginFailures.delete(`${ip}:${username}`);
}

function getClientIp(req) {
  let ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip.slice(0, 64);
}

function parseBearerToken(req) {
  const authHeader = String(req.headers.authorization || '');
  if (authHeader.startsWith('Bearer ')) return authHeader.slice(7).trim();
  const xToken = String(req.headers['x-agent-token'] || '').trim();
  if (xToken) return xToken;
  return '';
}

function requireAdminAgent(req, res, next) {
  const token = parseBearerToken(req);
  const payload = verifySessionToken(token);
  if (!payload || payload.scope === 'claude_workspace' || payload.scope === 'saas_bot' || !payload.email) {
    return res.status(401).json({ success: false, message: 'Sesión de administrador requerida.' });
  }
  req.adminAgent = payload;
  next();
}

async function requireClaudeUser(req, res, next) {
  try {
    await ensureClaudeWorkspaceTables();
    const token = parseBearerToken(req);
    const payload = verifySessionToken(token);
    if (!payload || payload.scope !== 'claude_workspace' || !payload.uid || !payload.jti) {
      return res.status(401).json({ success: false, message: 'Sesión inválida o expirada. Inicia sesión nuevamente.' });
    }

    const [userRows] = await pool.query('SELECT * FROM claude_workspace_users WHERE id = ? LIMIT 1', [Number(payload.uid)]);
    if (!userRows || userRows.length === 0) {
      return res.status(401).json({ success: false, message: 'Usuario no encontrado.' });
    }
    const user = userRows[0];

    if (Number(user.token_version) !== Number(payload.ver)) {
      return res.status(401).json({ success: false, message: 'Tu sesión fue cerrada por seguridad o cambio de clave.' });
    }
    if (user.status === 'suspended') {
      return res.status(403).json({ success: false, message: 'Tu acceso está suspendido temporalmente. Contacta a Sheerit.' });
    }
    if (user.expires_at && new Date(user.expires_at).getTime() < Date.now()) {
      if (user.status !== 'expired') {
        await pool.query("UPDATE claude_workspace_users SET status = 'expired' WHERE id = ?", [user.id]).catch(() => { });
      }
      return res.status(403).json({ success: false, message: 'Tu plan ha vencido. Renuévalo en Sheerit para continuar.' });
    }
    if (user.status === 'expired') {
      return res.status(403).json({ success: false, message: 'Tu plan ha vencido. Renuévalo en Sheerit para continuar.' });
    }

    const [sessRows] = await pool.query(
      'SELECT id, revoked_at FROM claude_workspace_sessions WHERE session_jti = ? AND user_id = ? LIMIT 1',
      [String(payload.jti), user.id]
    );
    if (!sessRows || sessRows.length === 0 || sessRows[0].revoked_at) {
      return res.status(401).json({ success: false, message: 'Sesión cerrada o superó el límite de dispositivos conectados.' });
    }

    pool.query('UPDATE claude_workspace_sessions SET last_seen_at = NOW() WHERE id = ?', [sessRows[0].id]).catch(() => { });
    req.claudeUser = user;
    req.claudeSessionJti = String(payload.jti);
    next();
  } catch (err) {
    console.error('[Claude Workspace Auth Error]:', err.message);
    res.status(500).json({ success: false, message: 'Error interno validando sesión.' });
  }
}

function parseAllowedModels(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  const mapped = list.map((id) => LEGACY_MODEL_UPGRADES[id] || id);
  const valid = [...new Set(mapped.filter((id) => MODEL_MAP.has(id)))];
  return valid.length > 0 ? valid : ['claude-sonnet-5-6', 'claude-haiku-5-5'];
}

async function getUserQuotaSnapshot(user) {
  const [todayRows] = await pool.query(
    `SELECT COUNT(*) AS msg_count
     FROM claude_workspace_usage_logs
     WHERE user_id = ? AND DATE(CONVERT_TZ(created_at, '+00:00', '-05:00')) = DATE(CONVERT_TZ(NOW(), '+00:00', '-05:00'))`,
    [user.id]
  );
  const [monthRows] = await pool.query(
    `SELECT
       COALESCE(SUM(input_tokens + output_tokens), 0) AS total_tokens,
       COALESCE(SUM(cost_usd), 0) AS cost_usd,
       COUNT(*) AS total_requests
     FROM claude_workspace_usage_logs
     WHERE user_id = ?
       AND YEAR(CONVERT_TZ(created_at, '+00:00', '-05:00')) = YEAR(CONVERT_TZ(NOW(), '+00:00', '-05:00'))
       AND MONTH(CONVERT_TZ(created_at, '+00:00', '-05:00')) = MONTH(CONVERT_TZ(NOW(), '+00:00', '-05:00'))`,
    [user.id]
  );

  const [win5hRows] = await pool.query(
    `SELECT COALESCE(SUM(cost_usd), 0) AS cost_5h, MIN(created_at) AS oldest_5h
     FROM claude_workspace_usage_logs
     WHERE user_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 5 HOUR)`,
    [user.id]
  );
  const [win7dRows] = await pool.query(
    `SELECT COALESCE(SUM(cost_usd), 0) AS cost_7d, MIN(created_at) AS oldest_7d
     FROM claude_workspace_usage_logs
     WHERE user_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)`,
    [user.id]
  );

  const messagesToday = Number(todayRows?.[0]?.msg_count || 0);
  const tokensMonth = Number(monthRows?.[0]?.total_tokens || 0);
  const costMonthUsd = Number(monthRows?.[0]?.cost_usd || 0);
  const requestsMonth = Number(monthRows?.[0]?.total_requests || 0);
  const dailyLimit = Number(user.daily_message_limit || 2000);
  const monthlyBudget = Number(user.monthly_token_budget || 2000000);
  const monthlyBudgetUsd = resolveUserMonthlyBudgetUsd(user);
  const monthlyBudgetCop = resolveMonthlyBudgetCop(monthlyBudgetUsd);
  const remainingBudgetUsd = Math.max(0, Number((monthlyBudgetUsd - costMonthUsd).toFixed(4)));
  const remainingBudgetCop = Math.min(monthlyBudgetCop, Math.max(0, Math.round(remainingBudgetUsd * USD_TO_COP)));
  const budgetUsedPct = monthlyBudgetUsd > 0
    ? Math.min(100, Math.round((costMonthUsd / monthlyBudgetUsd) * 1000) / 10)
    : 0;

  // Ventana móvil de 5 horas
  const explicit5h = Number(user.window_5h_budget_usd || 0);
  const window5hBudgetUsd = Number((explicit5h > 0 ? explicit5h : Math.min(monthlyBudgetUsd, DEFAULT_WINDOW_5H_USD)).toFixed(2));
  const cost5hUsd = Number(win5hRows?.[0]?.cost_5h || 0);
  const window5hRemainingUsd = Math.max(0, Number((window5hBudgetUsd - cost5hUsd).toFixed(4)));
  const window5hUsedPct = window5hBudgetUsd > 0
    ? Math.min(100, Math.round((cost5hUsd / window5hBudgetUsd) * 1000) / 10)
    : 0;
  const oldest5hMs = win5hRows?.[0]?.oldest_5h ? new Date(win5hRows[0].oldest_5h).getTime() : 0;
  const window5hResetAt = oldest5hMs ? new Date(oldest5hMs + 5 * 3600 * 1000).toISOString() : null;
  const window5hResetInMinutes = oldest5hMs ? Math.max(1, Math.ceil((oldest5hMs + 5 * 3600 * 1000 - Date.now()) / 60000)) : 0;

  // Ventana móvil semanal (7 días)
  const explicit7d = Number(user.window_7d_budget_usd || 0);
  const window7dBudgetUsd = Number((explicit7d > 0 ? explicit7d : Math.min(monthlyBudgetUsd, DEFAULT_WINDOW_7D_USD)).toFixed(2));
  const cost7dUsd = Number(win7dRows?.[0]?.cost_7d || 0);
  const window7dRemainingUsd = Math.max(0, Number((window7dBudgetUsd - cost7dUsd).toFixed(4)));
  const window7dUsedPct = window7dBudgetUsd > 0
    ? Math.min(100, Math.round((cost7dUsd / window7dBudgetUsd) * 1000) / 10)
    : 0;
  const oldest7dMs = win7dRows?.[0]?.oldest_7d ? new Date(win7dRows[0].oldest_7d).getTime() : 0;
  const window7dResetAt = oldest7dMs ? new Date(oldest7dMs + 7 * 86400 * 1000).toISOString() : null;
  const window7dResetInHours = oldest7dMs ? Math.max(1, Math.ceil((oldest7dMs + 7 * 86400 * 1000 - Date.now()) / 3600000)) : 0;

  const allowedIds = parseAllowedModels(user.allowed_models);
  const modelEstimates = buildModelEstimates(remainingBudgetUsd, monthlyBudgetUsd, allowedIds);

  return {
    messagesToday,
    dailyLimit,
    messagesRemainingToday: Math.max(0, dailyLimit - messagesToday),
    tokensMonth,
    monthlyTokenBudget: monthlyBudget,
    tokensRemainingMonth: Math.max(0, monthlyBudget - tokensMonth),
    costMonthUsd: Number(costMonthUsd.toFixed(4)),
    costMonthCop: Math.round(costMonthUsd * USD_TO_COP),
    monthlyBudgetUsd,
    monthlyBudgetCop,
    remainingBudgetUsd,
    remainingBudgetCop,
    budgetUsedPct,
    cost5hUsd: Number(cost5hUsd.toFixed(4)),
    window5hBudgetUsd,
    window5hRemainingUsd,
    window5hUsedPct,
    window5hResetAt,
    window5hResetInMinutes,
    cost7dUsd: Number(cost7dUsd.toFixed(4)),
    window7dBudgetUsd,
    window7dRemainingUsd,
    window7dUsedPct,
    window7dResetAt,
    window7dResetInHours,
    unlimitedPace: Number(user.unlimited_pace || 0) === 1,
    usdToCop: USD_TO_COP,
    requestsMonth,
    modelEstimates
  };
}

function sanitizeUserForClient(user, quota, defaultModel) {
  const allowedIds = parseAllowedModels(user.allowed_models);
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    phone: user.phone || null,
    planName: user.plan_name,
    status: user.status,
    expiresAt: user.expires_at,
    maxConcurrentSessions: Number(user.max_concurrent_sessions || 3),
    cliEnabled: Number(user.cli_enabled ?? 1) === 1,
    allowedModels: CLAUDE_MODELS.filter((m) => allowedIds.includes(m.id)),
    defaultModel: allowedIds.includes(defaultModel) ? defaultModel : allowedIds[0],
    quota
  };
}

function generateStrongPassword(length = 12) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789@#';
  const bytes = crypto.randomBytes(length);
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

function computeCostUsd(modelId, inputTokens, outputTokens, cacheReadTokens = 0, webSearchRequests = 0) {
  const info = MODEL_MAP.get(modelId) || MODEL_MAP.get(DEFAULT_CLAUDE_MODEL);
  const normalInput = Math.max(0, Number(inputTokens || 0));
  const cachedInput = Math.max(0, Number(cacheReadTokens || 0));
  const out = Math.max(0, Number(outputTokens || 0));
  const searches = Math.max(0, Number(webSearchRequests || 0));
  const cost =
    (normalInput * info.inputUsdPerM + cachedInput * info.inputUsdPerM * 0.1 + out * info.outputUsdPerM) / 1_000_000 +
    searches * WEB_SEARCH_COST_USD;
  return Number(cost.toFixed(6));
}

function buildClaudeSystemPrompt({
  customPrompt = '',
  verbosity = 'balanced',
  styleProfile = null,
  modelId = DEFAULT_CLAUDE_MODEL,
  modelName = 'Claude Sonnet 5.5',
  allowedModelNames = []
}) {
  const todayBogota = new Intl.DateTimeFormat('es-CO', {
    timeZone: 'America/Bogota',
    dateStyle: 'full'
  }).format(new Date());
  const availableList = Array.isArray(allowedModelNames) && allowedModelNames.length > 0
    ? ` Modelos disponibles en el selector del usuario: ${allowedModelNames.join(', ')}.`
    : '';
  const parts = [
    `Eres ${modelName} (ID exacto del modelo activo en esta sesión: \`${modelId}\`), un asistente de IA de la familia Claude creado por Anthropic, operando dentro de Sheerit Workspace (https://sheerit.co/claude).`,
    `Si el usuario te pregunta quién eres o qué modelo exacto estás usando en este chat, responde directamente y con certeza que eres **${modelName}** (\`${modelId}\`) de Anthropic.${availableList}`,
    `Fecha actual (Colombia): ${todayBogota}.`,
    'Tienes acceso nativo a internet en tiempo real mediante `web_search` (búsqueda web actualizada) y `web_fetch` (leer el contenido de cualquier URL pública o documentación), incluso cuando el usuario escribe desde el celular sin PC conectado. Úsalos siempre que necesites información actualizada, precios, noticias o revisar enlaces que comparta el usuario.',
    'Responde siempre en el idioma en el que te escriba el usuario (por defecto español claro y natural).',
    'Para trabajos largos (3 o más pasos, investigación, varios archivos o entregables), llama primero a `update_task_list` con el plan, avanza tarea por tarea actualizando la lista y termina verificando el trabajo. Para preguntas rápidas no uses lista de tareas.',
    'Cuando uses `web_search` o `web_fetch`, basa cada dato en lo que encontraste; el sistema agrega automáticamente la lista de fuentes al final, así que no la repitas.',
    'Cuando entregues código fuente completo o componentes HTML/SVG, colócalos dentro de bloques Markdown con su lenguaje explícito (```html, ```svg, ```tsx, ```python, etc.) para que el usuario pueda previsualizarlos en Artifacts. Para texto normal, listas o tablas, respóndelos directamente en Markdown (usa tablas Markdown estándar con | y ---; NO encierres texto normal ni tablas dentro de bloques ```text o ```plaintext).',
    'Cuando el usuario te pida generar, crear, redactar o exportar un documento descargable (Word .docx, PDF .pdf, Excel .xlsx, CSV, HTML, Markdown o TXT), llama SIEMPRE a la herramienta `create_document` para construir el archivo real e incluye en tu respuesta final el enlace Markdown exacto de descarga que te devuelva la herramienta (ej. [📥 Descargar documento.pdf](https://sheerit.co/api/claude-workspace/files/...)).'
  ];

  if (verbosity === 'concise') {
    parts.push('Extensión preferida: CONCISA. Ve directo al grano sin rodeos ni rellenos innecesarios.');
  } else if (verbosity === 'detailed') {
    parts.push('Extensión preferida: DETALLADA. Desarrolla explicaciones profundas, pasos completos, ejemplos y casos borde.');
  } else {
    parts.push('Extensión preferida: EQUILIBRADA. Explica con claridad y buen contexto sin ser excesivamente largo.');
  }

  if (styleProfile && typeof styleProfile === 'object') {
    const tone = String(styleProfile.tone || '').trim().slice(0, 180);
    const connectors = String(styleProfile.connectors || '').trim().slice(0, 180);
    const sample = String(styleProfile.sample || '').trim().slice(0, 600);
    if (tone || connectors || sample) {
      parts.push(
        'Perfil de estilo de redacción solicitado por el usuario:' +
        (tone ? `\n- Tono: ${tone}` : '') +
        (connectors ? `\n- Conectores o muletillas preferidas: ${connectors}` : '') +
        (sample ? `\n- Muestra de referencia:\n"""\n${sample}\n"""` : '')
      );
    }
  }

  if (customPrompt && String(customPrompt).trim()) {
    parts.push(`Instrucciones personalizadas del usuario:\n${String(customPrompt).trim().slice(0, 3000)}`);
  }

  return parts.join('\n\n');
}

async function buildAnthropicContentParts(text, attachments = []) {
  const blocks = [];
  const safeAtts = Array.isArray(attachments) ? attachments.slice(0, 6) : [];
  const textExtras = [];

  for (const att of safeAtts) {
    if (!att || !att.dataUrl) continue;
    const rawUrl = String(att.dataUrl);
    const match = rawUrl.match(/^data:([^;]+);base64,(.+)$/i);
    if (!match) continue;
    const mimeType = match[1].toLowerCase().trim();
    const base64Data = match[2];
    const name = String(att.name || 'archivo').slice(0, 120);
    const isAudioExt = /\.(mp3|wav|m4a|ogg|oga|opus|webm|aac|flac)$/i.test(name);
    const isAudioMime = mimeType.startsWith('audio/') || (mimeType === 'application/octet-stream' && isAudioExt) || (mimeType === 'video/webm' && /\.webm$/i.test(name));

    if (['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(mimeType)) {
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: mimeType,
          data: base64Data
        }
      });
    } else if (isAudioMime || isAudioExt) {
      const extMimeMap = {
        mp3: 'audio/mpeg',
        wav: 'audio/wav',
        m4a: 'audio/mp4',
        ogg: 'audio/ogg',
        oga: 'audio/ogg',
        opus: 'audio/ogg',
        webm: 'audio/webm',
        aac: 'audio/aac',
        flac: 'audio/flac'
      };
      const extKey = (name.split('.').pop() || '').toLowerCase();
      const resolvedAudioMime = mimeType.startsWith('audio/') ? mimeType : (extMimeMap[extKey] || 'audio/mpeg');
      try {
        const transcript = await transcribeAudioWithGemini({ data: base64Data, mimeType: resolvedAudioMime });
        if (transcript && String(transcript).trim()) {
          textExtras.push(`--- Audio adjunto transcrito: ${name} ---\n${String(transcript).trim().slice(0, 35000)}\n--- Fin de ${name} ---`);
        } else {
          textExtras.push(`[Audio adjunto ${name}: no se detectó voz audible para transcribir]`);
        }
      } catch (audioErr) {
        console.warn('[Claude Workspace Audio Attachment] Error transcribiendo:', audioErr?.message || audioErr);
        textExtras.push(`[Audio adjunto ${name}: error temporal al transcribir (${audioErr?.message || 'sin detalle'})]`);
      }
    } else if (mimeType === 'application/pdf' || /\.pdf$/i.test(name)) {
      const pdfBuf = Buffer.from(base64Data, 'base64');
      if (pdfBuf.length <= 5 * 1024 * 1024) {
        blocks.push({
          type: 'document',
          source: {
            type: 'base64',
            media_type: 'application/pdf',
            data: base64Data
          }
        });
      } else {
        const sizeMb = (pdfBuf.length / (1024 * 1024)).toFixed(1);
        try {
          const pdfParse = require('pdf-parse/lib/pdf-parse.js');
          const parsed = await pdfParse(pdfBuf);
          const extracted = String(parsed?.text || '').trim();
          const pages = parsed?.numpages || '?';
          if (extracted) {
            textExtras.push(
              `--- PDF adjunto (${name}, ${pages} páginas, ${sizeMb} MB, texto extraído) ---\n${extracted.slice(0, 120000)}\n--- Fin de ${name} ---`
            );
          } else {
            textExtras.push(
              `[PDF adjunto ${name} (${sizeMb} MB): no contiene texto seleccionable (posiblemente escaneado como imágenes). Indica al usuario que puede enviar capturas de pantalla de las páginas clave si lo necesita.]`
            );
          }
        } catch (pdfErr) {
          console.warn('[Claude Workspace PDF Extract] Error:', pdfErr?.message || pdfErr);
          textExtras.push(`[PDF adjunto ${name} (${sizeMb} MB): error extrayendo texto (${pdfErr?.message || 'sin detalle'})]`);
        }
      }
    } else if (mimeType.includes('wordprocessingml') || /\.docx$/i.test(name)) {
      try {
        const mammoth = require('mammoth');
        const docBuf = Buffer.from(base64Data, 'base64');
        const extractedRes = await mammoth.extractRawText({ buffer: docBuf });
        const extracted = String(extractedRes?.value || '').trim();
        if (extracted) {
          textExtras.push(`--- Documento Word adjunto: ${name} ---\n${extracted.slice(0, 120000)}\n--- Fin de ${name} ---`);
        } else {
          textExtras.push(`[Documento Word ${name}: está vacío o solo contiene imágenes sin texto]`);
        }
      } catch (docErr) {
        console.warn('[Claude Workspace DOCX Extract] Error:', docErr?.message || docErr);
        textExtras.push(`[Documento Word ${name}: error leyendo .docx (${docErr?.message || 'sin detalle'})]`);
      }
    } else if (
      mimeType.includes('spreadsheetml') ||
      mimeType.includes('ms-excel') ||
      /\.(xlsx|xls)$/i.test(name)
    ) {
      try {
        const XLSX = require('xlsx');
        const wbBuf = Buffer.from(base64Data, 'base64');
        const wb = XLSX.read(wbBuf, { type: 'buffer' });
        const sheetTexts = (wb.SheetNames || []).slice(0, 12).map((sName) => {
          const csv = XLSX.utils.sheet_to_csv(wb.Sheets[sName] || {});
          return `### Hoja: ${sName}\n${csv}`;
        });
        const combined = sheetTexts.join('\n\n').trim();
        textExtras.push(
          combined
            ? `--- Hoja de cálculo adjunta: ${name} ---\n${combined.slice(0, 120000)}\n--- Fin de ${name} ---`
            : `[Hoja de cálculo ${name}: sin datos visibles]`
        );
      } catch (xlsErr) {
        console.warn('[Claude Workspace XLSX Extract] Error:', xlsErr?.message || xlsErr);
        textExtras.push(`[Hoja de cálculo ${name}: error leyendo archivo (${xlsErr?.message || 'sin detalle'})]`);
      }
    } else if (
      mimeType.startsWith('text/') ||
      mimeType.includes('json') ||
      mimeType.includes('xml') ||
      mimeType.includes('javascript') ||
      mimeType.includes('csv') ||
      /\.(txt|md|csv|json|js|jsx|ts|tsx|py|html|css|sql|yml|yaml|xml|env|log)$/i.test(name)
    ) {
      try {
        const decoded = Buffer.from(base64Data, 'base64').toString('utf8').slice(0, 40000);
        textExtras.push(`--- Archivo adjunto: ${name} ---\n${decoded}\n--- Fin de ${name} ---`);
      } catch {
        textExtras.push(`[Adjunto ${name}: no se pudo decodificar como texto]`);
      }
    } else {
      textExtras.push(`[Adjunto ${name} (${mimeType}) no soportado directamente por el visor de documentos]`);
    }
  }

  const combinedText = [String(text || '').trim(), ...textExtras].filter(Boolean).join('\n\n');
  blocks.push({ type: 'text', text: combinedText || 'Analiza los archivos adjuntos.' });
  return blocks;
}

function registerClaudeWorkspaceRoutes(app) {
  ensureClaudeWorkspaceTables().catch((err) => {
    console.warn('[Claude Workspace] Error inicializando tablas:', err.message);
  });
  startAnthropicKeyMonitor();

  // ==========================================
  // 1. RUTAS ADMIN (/api/admin/claude-workspace/*)
  // ==========================================

  app.get('/api/admin/claude-workspace/config', requireAdminAgent, async (req, res) => {
    try {
      await ensureClaudeWorkspaceTables();
      const { key, source } = await resolveAnthropicApiKey();
      const defaultModel = await getDefaultClaudeModel();
      const backups = await getBackupAnthropicKeys();
      res.json({
        success: true,
        configured: Boolean(key),
        maskedKey: key ? maskApiKey(key) : null,
        source,
        defaultModel,
        backupKeysCount: backups.length,
        backupMaskedKeys: backups.map(maskApiKey),
        usdToCop: USD_TO_COP,
        models: CLAUDE_MODELS
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/admin/claude-workspace/config', express.json(), requireAdminAgent, async (req, res) => {
    try {
      await ensureClaudeWorkspaceTables();
      const agentEmail = String(req.adminAgent?.email || '').trim().toLowerCase();
      let isStrictAdmin = req.adminAgent?.role === 'admin' || agentEmail === 'estebanavila182@outlook.com';
      if (!isStrictAdmin && agentEmail) {
        const [agRows] = await pool.query('SELECT role FROM agents WHERE email = ? LIMIT 1', [agentEmail]);
        isStrictAdmin = Boolean(agRows && agRows[0]?.role === 'admin');
      }
      if (!isStrictAdmin) {
        return res.status(403).json({
          success: false,
          message: 'Solo el administrador principal puede modificar la API Key maestra de Anthropic.'
        });
      }
      const { apiKey, defaultModel, clearDbKey, backupKeys } = req.body || {};

      if (clearDbKey) {
        await pool.query("DELETE FROM system_configs WHERE cfg_key = 'claude_workspace_api_key_enc'");
      } else if (typeof apiKey === 'string' && apiKey.trim()) {
        const cleanKey = apiKey.trim();
        if (!cleanKey.startsWith('sk-ant-') || cleanKey.length < 20) {
          return res.status(400).json({
            success: false,
            message: 'La llave de Anthropic debe comenzar por sk-ant- y tener longitud válida.'
          });
        }
        await setSystemConfigValue('claude_workspace_api_key_enc', encryptSecret(cleanKey));
      }

      if (Array.isArray(backupKeys)) {
        await setBackupAnthropicKeys(backupKeys);
      }

      if (defaultModel && MODEL_MAP.has(String(defaultModel).trim())) {
        await setSystemConfigValue('claude_workspace_default_model', String(defaultModel).trim());
      }

      const resolved = await resolveAnthropicApiKey();
      const activeDefault = await getDefaultClaudeModel();
      const savedBackups = await getBackupAnthropicKeys();
      res.json({
        success: true,
        configured: Boolean(resolved.key),
        maskedKey: resolved.key ? maskApiKey(resolved.key) : null,
        source: resolved.source,
        defaultModel: activeDefault,
        backupKeysCount: savedBackups.length,
        backupMaskedKeys: savedBackups.map(maskApiKey)
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.get('/api/admin/claude-workspace/users', requireAdminAgent, async (req, res) => {
    try {
      await ensureClaudeWorkspaceTables();
      await pool.query(
        "UPDATE claude_workspace_users SET status = 'expired' WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at < NOW()"
      ).catch(() => {});
      const [users] = await pool.query(`
        SELECT
          u.id, u.username, u.display_name, u.phone, u.plan_name, u.monthly_price,
          u.status, u.expires_at, u.daily_message_limit, u.monthly_token_budget, u.monthly_budget_usd,
          u.window_5h_budget_usd, u.window_7d_budget_usd, u.unlimited_pace,
          u.allowed_models, u.max_concurrent_sessions, u.cli_enabled, u.cli_api_key_prefix,
          u.notes, u.created_by,
          u.last_login_at, u.last_login_ip, u.created_at,
          (
            SELECT COUNT(*) FROM claude_workspace_usage_logs l
            WHERE l.user_id = u.id
              AND DATE(CONVERT_TZ(l.created_at, '+00:00', '-05:00')) = DATE(CONVERT_TZ(NOW(), '+00:00', '-05:00'))
          ) AS messages_today,
          (
            SELECT COALESCE(SUM(l.input_tokens + l.output_tokens), 0) FROM claude_workspace_usage_logs l
            WHERE l.user_id = u.id
              AND YEAR(CONVERT_TZ(l.created_at, '+00:00', '-05:00')) = YEAR(CONVERT_TZ(NOW(), '+00:00', '-05:00'))
              AND MONTH(CONVERT_TZ(l.created_at, '+00:00', '-05:00')) = MONTH(CONVERT_TZ(NOW(), '+00:00', '-05:00'))
          ) AS tokens_month,
          (
            SELECT COALESCE(SUM(l.cost_usd), 0) FROM claude_workspace_usage_logs l
            WHERE l.user_id = u.id
              AND YEAR(CONVERT_TZ(l.created_at, '+00:00', '-05:00')) = YEAR(CONVERT_TZ(NOW(), '+00:00', '-05:00'))
              AND MONTH(CONVERT_TZ(l.created_at, '+00:00', '-05:00')) = MONTH(CONVERT_TZ(NOW(), '+00:00', '-05:00'))
          ) AS cost_month_usd,
          (
            SELECT COUNT(*) FROM claude_workspace_sessions s
            WHERE s.user_id = u.id AND s.revoked_at IS NULL
          ) AS active_sessions
        FROM claude_workspace_users u
        ORDER BY u.id DESC
      `);

      const formatted = (users || []).map((u) => {
        const costUsd = Number(u.cost_month_usd || 0);
        const monthlyBudgetUsd = resolveUserMonthlyBudgetUsd(u);
        const monthlyBudgetCop = resolveMonthlyBudgetCop(monthlyBudgetUsd);
        const remainingBudgetUsd = Math.max(0, Number((monthlyBudgetUsd - costUsd).toFixed(4)));
        const budgetUsedPct = monthlyBudgetUsd > 0
          ? Math.min(100, Math.round((costUsd / monthlyBudgetUsd) * 1000) / 10)
          : 0;
        const bridgeInfo = getPcBridgeInfo(u.id);
        return {
          ...u,
          cli_enabled: Number(u.cli_enabled ?? 1),
          pc_bridge_online: Boolean(bridgeInfo.online),
          pc_bridge_hostname: bridgeInfo.hostname || null,
          allowed_models: parseAllowedModels(u.allowed_models),
          messages_today: Number(u.messages_today || 0),
          tokens_month: Number(u.tokens_month || 0),
          cost_month_usd: Number(costUsd.toFixed(4)),
          cost_month_cop: Math.round(costUsd * USD_TO_COP),
          monthly_budget_usd: monthlyBudgetUsd,
          monthly_budget_cop: monthlyBudgetCop,
          remaining_budget_usd: remainingBudgetUsd,
          remaining_budget_cop: Math.min(monthlyBudgetCop, Math.max(0, Math.round(remainingBudgetUsd * USD_TO_COP))),
          budget_used_pct: budgetUsedPct,
          active_sessions: Number(u.active_sessions || 0)
        };
      });

      const summary = formatted.reduce(
        (acc, u) => {
          if (u.status === 'active') {
            acc.activeUsers += 1;
            acc.monthlyRevenueCop += Number(u.monthly_price || 0);
          }
          acc.messagesToday += u.messages_today;
          acc.tokensMonth += u.tokens_month;
          acc.costMonthUsd += u.cost_month_usd;
          acc.costMonthCop += u.cost_month_cop;
          return acc;
        },
        { totalUsers: formatted.length, activeUsers: 0, messagesToday: 0, tokensMonth: 0, costMonthUsd: 0, costMonthCop: 0, monthlyRevenueCop: 0 }
      );
      summary.costMonthUsd = Number(summary.costMonthUsd.toFixed(4));

      res.json({ success: true, users: formatted, summary, models: CLAUDE_MODELS });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/admin/claude-workspace/users', express.json(), requireAdminAgent, async (req, res) => {
    try {
      await ensureClaudeWorkspaceTables();
      const {
        username,
        displayName,
        phone = null,
        password = '',
        planName = 'Claude Pro 60K',
        monthlyPrice = 60000,
        days = 30,
        dailyMessageLimit = 2000,
        monthlyTokenBudget = 2000000,
        monthlyBudgetUsd = null,
        maxConcurrentSessions = 2,
        allowedModels = null,
        cliEnabled = true,
        notes = ''
      } = req.body || {};

      const cleanUsername = String(username || '').trim().toLowerCase().replace(/\s+/g, '');
      const cleanDisplay = String(displayName || '').trim();
      if (!cleanUsername || cleanUsername.length < 3) {
        return res.status(400).json({ success: false, message: 'El usuario o correo debe tener al menos 3 caracteres.' });
      }
      if (!cleanDisplay) {
        return res.status(400).json({ success: false, message: 'El nombre visible del cliente es obligatorio.' });
      }

      const [dup] = await pool.query('SELECT id FROM claude_workspace_users WHERE username = ? LIMIT 1', [cleanUsername]);
      if (dup && dup.length > 0) {
        return res.status(409).json({ success: false, message: `Ya existe un usuario con "${cleanUsername}".` });
      }

      const plainPassword = String(password || '').trim() || generateStrongPassword(12);
      if (plainPassword.length < 6) {
        return res.status(400).json({ success: false, message: 'La contraseña debe tener al menos 6 caracteres.' });
      }
      const passwordHash = await hashPassword(plainPassword);
      const safeDays = Math.max(1, Math.min(3650, parseInt(days, 10) || 30));
      const expiresAt = new Date(Date.now() + safeDays * 86400000);
      const validModels = parseAllowedModels(allowedModels);
      const parsedPrice = parseInt(monthlyPrice, 10);
      const safeMonthlyPrice = Number.isFinite(parsedPrice) && parsedPrice >= 0 ? parsedPrice : 60000;
      const safeCliEnabled = cliEnabled === false || cliEnabled === 0 ? 0 : 1;
      const parsedBudgetUsd = Number(monthlyBudgetUsd);
      const resolvedBudgetUsd = Number.isFinite(parsedBudgetUsd) && parsedBudgetUsd > 0
        ? Number(parsedBudgetUsd.toFixed(2))
        : (safeMonthlyPrice <= 60000
          ? DEFAULT_MONTHLY_BUDGET_USD
          : Number((safeMonthlyPrice / USD_TO_COP).toFixed(2)));

      const [ins] = await pool.query(
        `INSERT INTO claude_workspace_users
         (username, display_name, phone, password_hash, plan_name, monthly_price, status, expires_at,
          daily_message_limit, monthly_token_budget, monthly_budget_usd, allowed_models, max_concurrent_sessions, cli_enabled, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          cleanUsername,
          cleanDisplay.slice(0, 120),
          phone ? String(phone).trim().slice(0, 32) : null,
          passwordHash,
          String(planName || 'Claude Pro 60K').slice(0, 80),
          safeMonthlyPrice,
          expiresAt,
          Math.max(1, parseInt(dailyMessageLimit, 10) || 300),
          Math.max(10000, parseInt(monthlyTokenBudget, 10) || 2000000),
          resolvedBudgetUsd,
          JSON.stringify(validModels),
          Math.max(1, Math.min(10, parseInt(maxConcurrentSessions, 10) || 3)),
          safeCliEnabled,
          notes ? String(notes).trim().slice(0, 1000) : null,
          req.adminAgent.email || req.adminAgent.name || 'Admin'
        ]
      );

      await ensureUserCliApiKey({ id: ins.insertId }).catch(() => { });

      res.json({
        success: true,
        userId: ins.insertId,
        credentials: {
          url: 'https://sheerit.co/claude',
          username: cleanUsername,
          displayName: cleanDisplay,
          password: plainPassword,
          expiresAt: expiresAt.toISOString(),
          planName: String(planName || 'Claude Pro 60K')
        }
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.patch('/api/admin/claude-workspace/users/:id', express.json(), requireAdminAgent, async (req, res) => {
    try {
      await ensureClaudeWorkspaceTables();
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'ID inválido.' });

      const [rows] = await pool.query('SELECT * FROM claude_workspace_users WHERE id = ? LIMIT 1', [id]);
      if (!rows || rows.length === 0) return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });
      const current = rows[0];

      const body = req.body || {};
      const sets = [];
      const params = [];

      if (body.displayName !== undefined) {
        sets.push('display_name = ?');
        params.push(String(body.displayName || current.display_name).trim().slice(0, 120));
      }
      if (body.phone !== undefined) {
        sets.push('phone = ?');
        params.push(body.phone ? String(body.phone).trim().slice(0, 32) : null);
      }
      if (body.planName !== undefined) {
        sets.push('plan_name = ?');
        params.push(String(body.planName || 'Claude Pro 60K').slice(0, 80));
      }
      if (body.monthlyPrice !== undefined) {
        sets.push('monthly_price = ?');
        params.push(Math.max(0, parseInt(body.monthlyPrice, 10) || 0));
      }
      if (body.status && ['active', 'suspended', 'expired'].includes(body.status)) {
        sets.push('status = ?');
        params.push(body.status);
      }
      if (body.extendDays !== undefined) {
        const extraDays = parseInt(body.extendDays, 10) || 30;
        const baseMs = current.expires_at && new Date(current.expires_at).getTime() > Date.now()
          ? new Date(current.expires_at).getTime()
          : Date.now();
        sets.push('expires_at = ?', "status = 'active'");
        params.push(new Date(baseMs + extraDays * 86400000));
      } else if (body.expiresAt !== undefined) {
        sets.push('expires_at = ?');
        params.push(body.expiresAt ? new Date(body.expiresAt) : null);
      }
      if (body.dailyMessageLimit !== undefined) {
        sets.push('daily_message_limit = ?');
        params.push(Math.max(1, parseInt(body.dailyMessageLimit, 10) || 300));
      }
      if (body.monthlyTokenBudget !== undefined) {
        sets.push('monthly_token_budget = ?');
        params.push(Math.max(10000, parseInt(body.monthlyTokenBudget, 10) || 2000000));
      }
      if (body.monthlyBudgetUsd !== undefined) {
        const parsedUsd = Number(body.monthlyBudgetUsd);
        if (body.monthlyBudgetUsd === null || body.monthlyBudgetUsd === '' || !Number.isFinite(parsedUsd) || parsedUsd <= 0) {
          sets.push('monthly_budget_usd = NULL');
        } else {
          sets.push('monthly_budget_usd = ?');
          params.push(Number(parsedUsd.toFixed(2)));
        }
      }
      if (body.window5hBudgetUsd !== undefined) {
        const parsed5h = Number(body.window5hBudgetUsd);
        if (body.window5hBudgetUsd === null || body.window5hBudgetUsd === '' || !Number.isFinite(parsed5h) || parsed5h <= 0) {
          sets.push('window_5h_budget_usd = NULL');
        } else {
          sets.push('window_5h_budget_usd = ?');
          params.push(Number(parsed5h.toFixed(2)));
        }
      }
      if (body.window7dBudgetUsd !== undefined) {
        const parsed7d = Number(body.window7dBudgetUsd);
        if (body.window7dBudgetUsd === null || body.window7dBudgetUsd === '' || !Number.isFinite(parsed7d) || parsed7d <= 0) {
          sets.push('window_7d_budget_usd = NULL');
        } else {
          sets.push('window_7d_budget_usd = ?');
          params.push(Number(parsed7d.toFixed(2)));
        }
      }
      if (body.unlimitedPace !== undefined) {
        sets.push('unlimited_pace = ?');
        params.push(body.unlimitedPace ? 1 : 0);
      }
      if (body.maxConcurrentSessions !== undefined) {
        sets.push('max_concurrent_sessions = ?');
        params.push(Math.max(1, Math.min(10, parseInt(body.maxConcurrentSessions, 10) || 2)));
      }
      if (body.cliEnabled !== undefined) {
        const nextCli = body.cliEnabled ? 1 : 0;
        sets.push('cli_enabled = ?');
        params.push(nextCli);
        if (!nextCli) {
          disconnectPcBridge(id);
        }
      }
      if (body.rotateCliKey === true) {
        await ensureUserCliApiKey(current, { forceRotate: true });
        disconnectPcBridge(id);
      }
      if (body.allowedModels !== undefined) {
        sets.push('allowed_models = ?');
        params.push(JSON.stringify(parseAllowedModels(body.allowedModels)));
      }
      if (body.notes !== undefined) {
        sets.push('notes = ?');
        params.push(body.notes ? String(body.notes).trim().slice(0, 1000) : null);
      }

      let rotatedPassword = null;
      if (body.newPassword !== undefined || body.resetPassword === true) {
        rotatedPassword = (typeof body.newPassword === 'string' && body.newPassword.trim().length >= 6)
          ? body.newPassword.trim()
          : generateStrongPassword(12);
        const newHash = await hashPassword(rotatedPassword);
        sets.push('password_hash = ?', 'token_version = token_version + 1');
        params.push(newHash);
        await pool.query('UPDATE claude_workspace_sessions SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL', [id]);
      }

      if (sets.length > 0) {
        params.push(id);
        await pool.query(`UPDATE claude_workspace_users SET ${sets.join(', ')} WHERE id = ?`, params);
      }

      res.json({
        success: true,
        rotatedPassword
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/admin/claude-workspace/users/:id/revoke-sessions', requireAdminAgent, async (req, res) => {
    try {
      await ensureClaudeWorkspaceTables();
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'ID inválido.' });

      await pool.query('UPDATE claude_workspace_users SET token_version = token_version + 1 WHERE id = ?', [id]);
      const [upd] = await pool.query(
        'UPDATE claude_workspace_sessions SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL',
        [id]
      );
      res.json({ success: true, revokedCount: upd.affectedRows || 0 });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.delete('/api/admin/claude-workspace/users/:id', requireAdminAgent, async (req, res) => {
    try {
      await ensureClaudeWorkspaceTables();
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'ID inválido.' });
      await pool.query('DELETE FROM claude_workspace_users WHERE id = ?', [id]);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ==========================================
  // 2. RUTAS CLIENTE (/api/claude-workspace/*)
  // ==========================================

  app.post('/api/claude-workspace/login', express.json(), async (req, res) => {
    try {
      await ensureClaudeWorkspaceTables();
      const ip = getClientIp(req);
      const cleanUsername = String(req.body?.username || '').trim().toLowerCase().replace(/\s+/g, '');
      const cleanPassword = String(req.body?.password || '').trim();

      if (!cleanUsername || !cleanPassword) {
        return res.status(400).json({ success: false, message: 'Ingresa tu usuario/correo y contraseña.' });
      }

      const rateCheck = checkLoginRateLimit(ip, cleanUsername);
      if (rateCheck.blocked) {
        return res.status(429).json({
          success: false,
          message: `Demasiados intentos fallidos. Por seguridad espera ${rateCheck.retryMinutes} minuto(s) e intenta de nuevo.`
        });
      }

      const [rows] = await pool.query('SELECT * FROM claude_workspace_users WHERE username = ? LIMIT 1', [cleanUsername]);
      if (!rows || rows.length === 0) {
        recordLoginFailure(ip, cleanUsername);
        return res.status(401).json({ success: false, message: 'Usuario o contraseña incorrectos.' });
      }
      const user = rows[0];

      const passCheck = await verifyAgentPassword(cleanPassword, user.password_hash);
      if (!passCheck.valid) {
        recordLoginFailure(ip, cleanUsername);
        return res.status(401).json({ success: false, message: 'Usuario o contraseña incorrectos.' });
      }

      if (user.status === 'suspended') {
        return res.status(403).json({ success: false, message: 'Tu acceso está suspendido. Escríbenos por WhatsApp para reactivarlo.' });
      }
      if (user.expires_at && new Date(user.expires_at).getTime() < Date.now()) {
        await pool.query("UPDATE claude_workspace_users SET status = 'expired' WHERE id = ?", [user.id]).catch(() => { });
        return res.status(403).json({ success: false, message: 'Tu suscripción venció. Renuévala en Sheerit para seguir usando Claude.' });
      }
      if (user.status === 'expired') {
        return res.status(403).json({ success: false, message: 'Tu suscripción está vencida. Renuévala en Sheerit.' });
      }

      clearLoginFailure(ip, cleanUsername);

      const sessionJti = crypto.randomBytes(18).toString('hex');
      const ua = String(req.headers['user-agent'] || '').slice(0, 250);
      await pool.query(
        'INSERT INTO claude_workspace_sessions (user_id, session_jti, ip_address, user_agent) VALUES (?, ?, ?, ?)',
        [user.id, sessionJti, ip, ua]
      );

      // Control de sesiones simultáneas: revocar las más antiguas si excede max_concurrent_sessions
      const maxSessions = Math.max(1, Number(user.max_concurrent_sessions || 3));
      const [activeSess] = await pool.query(
        'SELECT id FROM claude_workspace_sessions WHERE user_id = ? AND revoked_at IS NULL ORDER BY id DESC',
        [user.id]
      );
      if (activeSess && activeSess.length > maxSessions) {
        const toRevokeIds = activeSess.slice(maxSessions).map((s) => s.id);
        if (toRevokeIds.length > 0) {
          await pool.query('UPDATE claude_workspace_sessions SET revoked_at = NOW() WHERE id IN (?)', [toRevokeIds]);
        }
      }

      await pool.query('UPDATE claude_workspace_users SET last_login_at = NOW(), last_login_ip = ? WHERE id = ?', [ip, user.id]);

      const token = signClaudeSessionToken({
        scope: 'claude_workspace',
        uid: user.id,
        username: user.username,
        ver: Number(user.token_version || 1),
        jti: sessionJti
      });

      const quota = await getUserQuotaSnapshot(user);
      const defaultModel = await getDefaultClaudeModel();
      res.json({
        success: true,
        token,
        user: sanitizeUserForClient(user, quota, defaultModel)
      });
    } catch (err) {
      console.error('[Claude Workspace Login Error]:', err.message);
      res.status(500).json({ success: false, message: 'Error al iniciar sesión.' });
    }
  });

  app.get('/api/claude-workspace/me', requireClaudeUser, async (req, res) => {
    try {
      const quota = await getUserQuotaSnapshot(req.claudeUser);
      const defaultModel = await getDefaultClaudeModel();
      const apiCfg = await resolveAnthropicApiKey();
      res.json({
        success: true,
        apiConfigured: Boolean(apiCfg.key),
        user: sanitizeUserForClient(req.claudeUser, quota, defaultModel)
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/claude-workspace/logout', requireClaudeUser, async (req, res) => {
    try {
      await pool.query(
        'UPDATE claude_workspace_sessions SET revoked_at = NOW() WHERE session_jti = ? AND user_id = ?',
        [req.claudeSessionJti, req.claudeUser.id]
      );
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/claude-workspace/pace-mode', express.json(), requireClaudeUser, async (req, res) => {
    try {
      const nextUnlimited = req.body?.unlimitedPace ? 1 : 0;
      await pool.query(
        'UPDATE claude_workspace_users SET unlimited_pace = ? WHERE id = ?',
        [nextUnlimited, req.claudeUser.id]
      );
      const updatedUser = { ...req.claudeUser, unlimited_pace: nextUnlimited };
      const quota = await getUserQuotaSnapshot(updatedUser);
      res.json({ success: true, unlimitedPace: Boolean(nextUnlimited), quota });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/claude-workspace/change-password', express.json(), requireClaudeUser, async (req, res) => {
    try {
      const { currentPassword, newPassword } = req.body || {};
      const cleanNew = String(newPassword || '').trim();
      if (!currentPassword || cleanNew.length < 6) {
        return res.status(400).json({ success: false, message: 'Ingresa tu contraseña actual y una nueva de mínimo 6 caracteres.' });
      }
      const check = await verifyAgentPassword(currentPassword, req.claudeUser.password_hash);
      if (!check.valid) {
        return res.status(401).json({ success: false, message: 'La contraseña actual no coincide.' });
      }
      const newHash = await hashPassword(cleanNew);
      await pool.query(
        'UPDATE claude_workspace_users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?',
        [newHash, req.claudeUser.id]
      );
      await pool.query(
        'UPDATE claude_workspace_sessions SET revoked_at = NOW() WHERE user_id = ? AND session_jti != ? AND revoked_at IS NULL',
        [req.claudeUser.id, req.claudeSessionJti]
      );
      const nextVer = Number(req.claudeUser.token_version || 1) + 1;
      const newToken = signClaudeSessionToken({
        scope: 'claude_workspace',
        uid: req.claudeUser.id,
        username: req.claudeUser.username,
        ver: nextVer,
        jti: req.claudeSessionJti
      });
      res.json({ success: true, token: newToken });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/claude-workspace/transcribe', express.json({ limit: '12mb' }), requireClaudeUser, async (req, res) => {
    try {
      const { audioBase64, mimeType } = req.body || {};
      const rawBase64 = String(audioBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
      if (!rawBase64) {
        return res.status(400).json({ success: false, message: 'No se recibió audio para transcribir.' });
      }
      if (rawBase64.length > 10 * 1024 * 1024) {
        return res.status(400).json({ success: false, message: 'El audio supera el límite máximo permitido (10 MB).' });
      }
      const parsedMime = String(mimeType || 'audio/webm').split(';')[0].trim().toLowerCase();
      const cleanMime = parsedMime.startsWith('audio/') ? parsedMime : 'audio/webm';
      const text = await transcribeAudioWithGemini({ data: rawBase64, mimeType: cleanMime });
      res.json({ success: true, text: String(text || '').trim() });
    } catch (err) {
      console.error('[ClaudeWorkspace] Error en /transcribe:', err.message);
      res.status(500).json({ success: false, message: 'No se pudo transcribir el audio.' });
    }
  });

  // --- Helper seguro para importar Skills desde URLs públicas (GitHub / Markdown) ---
  function isPrivateOrBlockedHost(hostname) {
    const host = String(hostname || '').toLowerCase().trim();
    if (!host) return true;
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host === '::1' || host === '0.0.0.0') {
      return true;
    }
    if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) {
      return true;
    }
    const m172 = host.match(/^172\.(\d+)\./);
    if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
    if (/^(fc|fd|fe80):/i.test(host)) return true;
    return false;
  }

  function normalizeSkillSourceUrl(rawUrl) {
    let parsed;
    try {
      parsed = new URL(String(rawUrl || '').trim());
    } catch {
      throw new Error('URL inválida. Debe iniciar por https://');
    }
    if (parsed.protocol !== 'https:') {
      throw new Error('Solo se permiten URLs HTTPS seguras.');
    }
    if (isPrivateOrBlockedHost(parsed.hostname)) {
      throw new Error('Host no permitido por seguridad.');
    }
    if (parsed.hostname === 'github.com') {
      const m = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/);
      if (m) {
        return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`;
      }
    }
    return parsed.toString();
  }

  async function fetchSkillFromUrl(rawUrl) {
    const fetchUrl = normalizeSkillSourceUrl(rawUrl);
    const resp = await fetch(fetchUrl, {
      signal: AbortSignal.timeout(12000),
      headers: { 'User-Agent': 'Sheerit-Claude-Workspace/1.0', Accept: 'text/plain, text/markdown, */*' }
    });
    if (!resp.ok) {
      throw new Error(`No se pudo descargar el skill (HTTP ${resp.status}). Verifica que el enlace sea público y apunte al archivo .md / raw.`);
    }
    const rawText = await resp.text();
    const content = String(rawText || '').trim().slice(0, 120000);
    if (!content || content.length < 10) {
      throw new Error('El archivo descargado está vacío o no contiene texto válido.');
    }
    if (/^<!doctype\s+html/i.test(content) || /^<html[\s>]/i.test(content)) {
      throw new Error('La URL devolvió una página HTML en vez de texto/Markdown. Usa el enlace de GitHub o la URL raw.');
    }

    let parsedName = '';
    let parsedDesc = '';
    const fmMatch = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n/);
    if (fmMatch) {
      const fm = fmMatch[1];
      const nameLine = fm.match(/^name:\s*["']?(.+?)["']?\s*$/m);
      const descLine = fm.match(/^description:\s*["']?(.+?)["']?\s*$/m);
      if (nameLine) parsedName = nameLine[1].trim();
      if (descLine) parsedDesc = descLine[1].trim();
    }
    if (!parsedName) {
      const h1 = content.match(/^#\s+(.+)$/m);
      if (h1) parsedName = h1[1].trim();
    }
    if (!parsedName) {
      const lastSeg = new URL(fetchUrl).pathname.split('/').filter(Boolean).pop() || 'Skill Importado';
      parsedName = lastSeg.replace(/\.(md|txt)$/i, '');
    }

    return {
      sourceUrl: fetchUrl,
      name: parsedName.slice(0, 120),
      description: parsedDesc.slice(0, 255) || `Importado desde ${new URL(fetchUrl).hostname}`,
      content
    };
  }

  // --- Carpetas (Proyectos) ---
  app.get('/api/claude-workspace/folders', requireClaudeUser, async (req, res) => {
    try {
      const [rows] = await pool.query(
        `SELECT f.id, f.name, f.icon, f.instructions, f.created_at, f.updated_at,
                (SELECT COUNT(*) FROM claude_workspace_conversations c WHERE c.folder_id = f.id AND c.user_id = f.user_id) AS chat_count
         FROM claude_workspace_folders f
         WHERE f.user_id = ?
         ORDER BY f.updated_at DESC`,
        [req.claudeUser.id]
      );
      res.json({ success: true, folders: rows || [] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/claude-workspace/folders', express.json(), requireClaudeUser, async (req, res) => {
    try {
      const name = String(req.body?.name || '').trim().slice(0, 120);
      if (!name) return res.status(400).json({ success: false, message: 'El nombre de la carpeta es obligatorio.' });
      const icon = String(req.body?.icon || '📁').trim().slice(0, 16) || '📁';
      const instructions = req.body?.instructions ? String(req.body.instructions).trim().slice(0, 12000) : null;
      const id = `fld_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

      await pool.query(
        'INSERT INTO claude_workspace_folders (id, user_id, name, icon, instructions) VALUES (?, ?, ?, ?, ?)',
        [id, req.claudeUser.id, name, icon, instructions]
      );
      res.json({ success: true, folder: { id, name, icon, instructions, chat_count: 0 } });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.patch('/api/claude-workspace/folders/:id', express.json(), requireClaudeUser, async (req, res) => {
    try {
      const folderId = String(req.params.id || '').trim();
      const sets = [];
      const params = [];
      if (req.body?.name !== undefined) {
        const name = String(req.body.name || '').trim().slice(0, 120);
        if (!name) return res.status(400).json({ success: false, message: 'El nombre no puede quedar vacío.' });
        sets.push('name = ?');
        params.push(name);
      }
      if (req.body?.icon !== undefined) {
        sets.push('icon = ?');
        params.push(String(req.body.icon || '📁').trim().slice(0, 16) || '📁');
      }
      if (req.body?.instructions !== undefined) {
        sets.push('instructions = ?');
        params.push(req.body.instructions ? String(req.body.instructions).trim().slice(0, 12000) : null);
      }
      if (sets.length > 0) {
        params.push(folderId, req.claudeUser.id);
        await pool.query(`UPDATE claude_workspace_folders SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, params);
      }
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.delete('/api/claude-workspace/folders/:id', requireClaudeUser, async (req, res) => {
    try {
      const folderId = String(req.params.id || '').trim();
      await pool.query('UPDATE claude_workspace_conversations SET folder_id = NULL WHERE folder_id = ? AND user_id = ?', [folderId, req.claudeUser.id]);
      await pool.query('UPDATE claude_workspace_skills SET folder_id = NULL WHERE folder_id = ? AND user_id = ?', [folderId, req.claudeUser.id]);
      await pool.query('DELETE FROM claude_workspace_folders WHERE id = ? AND user_id = ?', [folderId, req.claudeUser.id]);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // --- Skills ---
  app.get('/api/claude-workspace/skills', requireClaudeUser, async (req, res) => {
    try {
      const [rows] = await pool.query(
        `SELECT id, folder_id, name, description, source_url, content, enabled, created_at, updated_at
         FROM claude_workspace_skills
         WHERE user_id = ?
         ORDER BY enabled DESC, updated_at DESC`,
        [req.claudeUser.id]
      );
      res.json({ success: true, skills: rows || [] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/claude-workspace/skills', express.json({ limit: '1mb' }), requireClaudeUser, async (req, res) => {
    try {
      const name = String(req.body?.name || '').trim().slice(0, 120);
      const content = String(req.body?.content || '').trim().slice(0, 120000);
      if (!name || !content) {
        return res.status(400).json({ success: false, message: 'Nombre y contenido del skill son obligatorios.' });
      }
      const description = req.body?.description ? String(req.body.description).trim().slice(0, 255) : null;
      const sourceUrl = req.body?.sourceUrl ? String(req.body.sourceUrl).trim().slice(0, 500) : null;
      let folderId = req.body?.folderId ? String(req.body.folderId).trim() : null;
      if (folderId) {
        const [fRows] = await pool.query('SELECT id FROM claude_workspace_folders WHERE id = ? AND user_id = ? LIMIT 1', [folderId, req.claudeUser.id]);
        if (!fRows || fRows.length === 0) folderId = null;
      }
      const enabled = req.body?.enabled === false ? 0 : 1;
      const id = `sk_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

      await pool.query(
        `INSERT INTO claude_workspace_skills (id, user_id, folder_id, name, description, source_url, content, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, req.claudeUser.id, folderId, name, description, sourceUrl, content, enabled]
      );
      res.json({
        success: true,
        skill: { id, folder_id: folderId, name, description, source_url: sourceUrl, content, enabled }
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/claude-workspace/skills/import-url', express.json(), requireClaudeUser, async (req, res) => {
    try {
      const rawUrl = String(req.body?.url || '').trim();
      if (!rawUrl) {
        return res.status(400).json({ success: false, message: 'Ingresa la URL pública del skill (ej. GitHub SKILL.md).' });
      }
      const fetched = await fetchSkillFromUrl(rawUrl);
      const customName = String(req.body?.name || '').trim().slice(0, 120);
      const finalName = customName || fetched.name;

      let folderId = req.body?.folderId ? String(req.body.folderId).trim() : null;
      if (folderId) {
        const [fRows] = await pool.query('SELECT id FROM claude_workspace_folders WHERE id = ? AND user_id = ? LIMIT 1', [folderId, req.claudeUser.id]);
        if (!fRows || fRows.length === 0) folderId = null;
      }
      const id = `sk_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

      await pool.query(
        `INSERT INTO claude_workspace_skills (id, user_id, folder_id, name, description, source_url, content, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
        [id, req.claudeUser.id, folderId, finalName, fetched.description, fetched.sourceUrl, fetched.content]
      );
      res.json({
        success: true,
        skill: {
          id,
          folder_id: folderId,
          name: finalName,
          description: fetched.description,
          source_url: fetched.sourceUrl,
          content: fetched.content,
          enabled: 1
        }
      });
    } catch (err) {
      res.status(400).json({ success: false, message: err.message });
    }
  });

  app.patch('/api/claude-workspace/skills/:id', express.json({ limit: '1mb' }), requireClaudeUser, async (req, res) => {
    try {
      const skillId = String(req.params.id || '').trim();
      const sets = [];
      const params = [];
      if (req.body?.enabled !== undefined) {
        sets.push('enabled = ?');
        params.push(req.body.enabled ? 1 : 0);
      }
      if (req.body?.name !== undefined) {
        const name = String(req.body.name || '').trim().slice(0, 120);
        if (name) {
          sets.push('name = ?');
          params.push(name);
        }
      }
      if (req.body?.description !== undefined) {
        sets.push('description = ?');
        params.push(req.body.description ? String(req.body.description).trim().slice(0, 255) : null);
      }
      if (req.body?.content !== undefined) {
        const content = String(req.body.content || '').trim().slice(0, 120000);
        if (content) {
          sets.push('content = ?');
          params.push(content);
        }
      }
      if (req.body?.folderId !== undefined) {
        let folderId = req.body.folderId ? String(req.body.folderId).trim() : null;
        if (folderId) {
          const [fRows] = await pool.query('SELECT id FROM claude_workspace_folders WHERE id = ? AND user_id = ? LIMIT 1', [folderId, req.claudeUser.id]);
          if (!fRows || fRows.length === 0) folderId = null;
        }
        sets.push('folder_id = ?');
        params.push(folderId);
      }
      if (sets.length > 0) {
        params.push(skillId, req.claudeUser.id);
        await pool.query(`UPDATE claude_workspace_skills SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, params);
      }
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.delete('/api/claude-workspace/skills/:id', requireClaudeUser, async (req, res) => {
    try {
      const skillId = String(req.params.id || '').trim();
      await pool.query('DELETE FROM claude_workspace_skills WHERE id = ? AND user_id = ?', [skillId, req.claudeUser.id]);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // ==========================================
  // MEMORIA PERSISTENTE E INSTRUCCIONES GLOBALES
  // ==========================================

  app.get('/api/claude-workspace/memory', requireClaudeUser, async (req, res) => {
    try {
      const [uRows] = await pool.query(
        'SELECT custom_instructions FROM claude_workspace_users WHERE id = ? LIMIT 1',
        [req.claudeUser.id]
      );
      const [mRows] = await pool.query(
        'SELECT id, content, category, source, created_at, updated_at FROM claude_workspace_memories WHERE user_id = ? ORDER BY updated_at DESC LIMIT 80',
        [req.claudeUser.id]
      );
      res.json({
        success: true,
        customInstructions: String(uRows?.[0]?.custom_instructions || ''),
        memories: mRows || []
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.put('/api/claude-workspace/custom-instructions', express.json(), requireClaudeUser, async (req, res) => {
    try {
      const text = String(req.body?.customInstructions || '').trim().slice(0, 8000);
      await pool.query(
        'UPDATE claude_workspace_users SET custom_instructions = ? WHERE id = ?',
        [text || null, req.claudeUser.id]
      );
      res.json({ success: true, customInstructions: text });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/claude-workspace/memories', express.json(), requireClaudeUser, async (req, res) => {
    try {
      const content = String(req.body?.content || '').trim().slice(0, 1200);
      if (!content) return res.status(400).json({ success: false, message: 'Escribe el recuerdo o instrucción a guardar.' });
      const category = String(req.body?.category || 'general').trim().slice(0, 64) || 'general';
      const id = `mem_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
      await pool.query(
        'INSERT INTO claude_workspace_memories (id, user_id, content, category, source) VALUES (?, ?, ?, ?, ?)',
        [id, req.claudeUser.id, content, category, 'manual']
      );
      res.json({
        success: true,
        memory: { id, content, category, source: 'manual', created_at: new Date().toISOString() }
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.delete('/api/claude-workspace/memories/:id', requireClaudeUser, async (req, res) => {
    try {
      const memId = String(req.params.id || '').trim();
      await pool.query('DELETE FROM claude_workspace_memories WHERE id = ? AND user_id = ?', [memId, req.claudeUser.id]);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // --- Conversaciones ---
  app.get('/api/claude-workspace/conversations', requireClaudeUser, async (req, res) => {
    try {
      const [rows] = await pool.query(
        `SELECT id, folder_id, title, model, system_prompt, pinned, created_at, updated_at
         FROM claude_workspace_conversations
         WHERE user_id = ?
         ORDER BY pinned DESC, updated_at DESC
         LIMIT 100`,
        [req.claudeUser.id]
      );
      res.json({ success: true, conversations: rows || [] });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.post('/api/claude-workspace/conversations', express.json(), requireClaudeUser, async (req, res) => {
    try {
      const defaultModel = await getDefaultClaudeModel();
      const allowed = parseAllowedModels(req.claudeUser.allowed_models);
      const requestedModel = String(req.body?.model || '').trim();
      const model = allowed.includes(requestedModel) ? requestedModel : (allowed.includes(defaultModel) ? defaultModel : allowed[0]);
      const id = `cw_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
      const title = String(req.body?.title || 'Nuevo chat').trim().slice(0, 200) || 'Nuevo chat';
      const systemPrompt = req.body?.systemPrompt ? String(req.body.systemPrompt).slice(0, 3000) : null;
      let folderId = req.body?.folderId ? String(req.body.folderId).trim() : null;
      if (folderId) {
        const [fRows] = await pool.query('SELECT id FROM claude_workspace_folders WHERE id = ? AND user_id = ? LIMIT 1', [folderId, req.claudeUser.id]);
        if (!fRows || fRows.length === 0) folderId = null;
      }

      await pool.query(
        'INSERT INTO claude_workspace_conversations (id, user_id, folder_id, title, model, system_prompt) VALUES (?, ?, ?, ?, ?, ?)',
        [id, req.claudeUser.id, folderId, title, model, systemPrompt]
      );
      res.json({
        success: true,
        conversation: { id, folder_id: folderId, title, model, system_prompt: systemPrompt, pinned: 0 }
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.get('/api/claude-workspace/conversations/:id', requireClaudeUser, async (req, res) => {
    try {
      const convId = String(req.params.id || '').trim();
      const [cRows] = await pool.query(
        'SELECT id, folder_id, title, model, system_prompt, pinned, created_at, updated_at FROM claude_workspace_conversations WHERE id = ? AND user_id = ? LIMIT 1',
        [convId, req.claudeUser.id]
      );
      if (!cRows || cRows.length === 0) {
        return res.status(404).json({ success: false, message: 'Conversación no encontrada.' });
      }
      const [mRows] = await pool.query(
        `SELECT id, role, content, thinking, attachments_meta, model, input_tokens, output_tokens, created_at
         FROM claude_workspace_messages
         WHERE conversation_id = ? AND user_id = ?
         ORDER BY id ASC`,
        [convId, req.claudeUser.id]
      );
      const messages = (mRows || []).map((m) => {
        let parsedAtts = [];
        if (m.attachments_meta) {
          try {
            parsedAtts = typeof m.attachments_meta === 'string' ? JSON.parse(m.attachments_meta) : m.attachments_meta;
          } catch {
            parsedAtts = [];
          }
        }
        return { ...m, attachments: parsedAtts };
      });
      res.json({ success: true, conversation: cRows[0], messages });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.patch('/api/claude-workspace/conversations/:id', express.json(), requireClaudeUser, async (req, res) => {
    try {
      const convId = String(req.params.id || '').trim();
      const { title, pinned, model, systemPrompt, folderId } = req.body || {};
      const sets = [];
      const params = [];

      if (folderId !== undefined) {
        let validFolderId = folderId ? String(folderId).trim() : null;
        if (validFolderId) {
          const [fRows] = await pool.query('SELECT id FROM claude_workspace_folders WHERE id = ? AND user_id = ? LIMIT 1', [validFolderId, req.claudeUser.id]);
          if (!fRows || fRows.length === 0) validFolderId = null;
        }
        sets.push('folder_id = ?');
        params.push(validFolderId);
      }

      if (title !== undefined) {
        sets.push('title = ?');
        params.push(String(title || 'Sin título').trim().slice(0, 200));
      }
      if (pinned !== undefined) {
        sets.push('pinned = ?');
        params.push(pinned ? 1 : 0);
      }
      if (model !== undefined && MODEL_MAP.has(String(model))) {
        const allowed = parseAllowedModels(req.claudeUser.allowed_models);
        if (allowed.includes(String(model))) {
          sets.push('model = ?');
          params.push(String(model));
        }
      }
      if (systemPrompt !== undefined) {
        sets.push('system_prompt = ?');
        params.push(systemPrompt ? String(systemPrompt).slice(0, 3000) : null);
      }

      if (sets.length > 0) {
        params.push(convId, req.claudeUser.id);
        await pool.query(`UPDATE claude_workspace_conversations SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, params);
      }
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  app.delete('/api/claude-workspace/conversations/:id', requireClaudeUser, async (req, res) => {
    try {
      const convId = String(req.params.id || '').trim();
      await pool.query('DELETE FROM claude_workspace_conversations WHERE id = ? AND user_id = ?', [convId, req.claudeUser.id]);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // --- Chat Streaming SSE con Anthropic ---
  app.post('/api/claude-workspace/chat', express.json({ limit: '50mb' }), requireClaudeUser, async (req, res) => {
    let sseStarted = false;
    const sendSse = (obj) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
      }
    };

    try {
      const user = req.claudeUser;
      const quotaBefore = await getUserQuotaSnapshot(user);

      if (quotaBefore.messagesRemainingToday <= 0) {
        return res.status(429).json({
          success: false,
          message: `Alcanzaste tu límite diario de ${quotaBefore.dailyLimit} mensajes. Se restablece a medianoche.`
        });
      }
      if (quotaBefore.remainingBudgetUsd <= 0) {
        return res.status(429).json({
          success: false,
          message: `Alcanzaste el saldo mensual de tu plan ($${quotaBefore.monthlyBudgetCop.toLocaleString('es-CO')} COP / $${quotaBefore.monthlyBudgetUsd.toFixed(2)} USD). Escríbenos por WhatsApp si deseas recargar saldo.`
        });
      }

      const apiCfg = await resolveAnthropicApiKey();
      if (!apiCfg.key) {
        return res.status(503).json({
          success: false,
          message: 'El motor Claude aún no tiene configurada la API Key de Anthropic en el servidor. Pide al administrador guardarla en el panel.'
        });
      }

      const {
        conversationId: rawConvId,
        message = '',
        model: reqModel = '',
        thinking_level: thinkingLevel = 'off',
        verbosity = 'balanced',
        style_profile: styleProfile = null,
        system_prompt: reqSystemPrompt = '',
        folder_id: reqFolderId = null,
        use_pc_bridge: usePcBridge = false,
        allow_screen_control: allowScreenControl = true,
        attachments = []
      } = req.body || {};

      const cleanText = String(message || '').trim();
      const safeAttachments = Array.isArray(attachments) ? attachments : [];
      if (!cleanText && safeAttachments.length === 0) {
        return res.status(400).json({ success: false, message: 'Escribe un mensaje o adjunta un archivo.' });
      }

      const allowedModels = parseAllowedModels(user.allowed_models);
      const defaultModel = await getDefaultClaudeModel();
      const activeModel = allowedModels.includes(reqModel)
        ? reqModel
        : (allowedModels.includes(defaultModel) ? defaultModel : allowedModels[0]);

      const winCheck = checkQuotaWindows(quotaBefore, activeModel);
      if (winCheck.blocked) {
        return res.status(429).json({
          success: false,
          code: winCheck.code,
          message: winCheck.message
        });
      }

      let convId = rawConvId ? String(rawConvId).trim() : '';
      let existingConv = null;

      if (convId) {
        const [cRows] = await pool.query(
          'SELECT id, folder_id, title, model, system_prompt FROM claude_workspace_conversations WHERE id = ? AND user_id = ? LIMIT 1',
          [convId, user.id]
        );
        if (cRows && cRows.length > 0) existingConv = cRows[0];
        else convId = '';
      }

      let validReqFolderId = reqFolderId ? String(reqFolderId).trim() : null;
      if (validReqFolderId) {
        const [fRows] = await pool.query('SELECT id FROM claude_workspace_folders WHERE id = ? AND user_id = ? LIMIT 1', [validReqFolderId, user.id]);
        if (!fRows || fRows.length === 0) validReqFolderId = null;
      }

      const autoTitleBase = cleanText
        ? cleanText.replace(/\s+/g, ' ').slice(0, 56) + (cleanText.length > 56 ? '…' : '')
        : (safeAttachments[0]?.name || 'Archivo adjunto');

      if (!convId) {
        convId = `cw_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
        await pool.query(
          'INSERT INTO claude_workspace_conversations (id, user_id, folder_id, title, model, system_prompt) VALUES (?, ?, ?, ?, ?, ?)',
          [convId, user.id, validReqFolderId, autoTitleBase || 'Nuevo chat', activeModel, reqSystemPrompt ? String(reqSystemPrompt).slice(0, 3000) : null]
        );
        existingConv = { id: convId, folder_id: validReqFolderId, title: autoTitleBase || 'Nuevo chat', model: activeModel, system_prompt: reqSystemPrompt || null };
      } else if (existingConv.title === 'Nuevo chat' && autoTitleBase) {
        await pool.query('UPDATE claude_workspace_conversations SET title = ?, model = ? WHERE id = ?', [autoTitleBase, activeModel, convId]);
        existingConv.title = autoTitleBase;
      } else {
        await pool.query('UPDATE claude_workspace_conversations SET model = ?, updated_at = NOW() WHERE id = ?', [activeModel, convId]);
      }

      // Cargar últimos 20 mensajes de historial para contexto real multi-turno
      const [histRows] = await pool.query(
        'SELECT role, content FROM claude_workspace_messages WHERE conversation_id = ? AND user_id = ? ORDER BY id DESC LIMIT 20',
        [convId, user.id]
      );
      const historyMsgs = (histRows || []).reverse().map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: String(m.content || '')
      }));

      // Prompt Caching en el último turno de historial cuando hay >= 2 mensajes previos
      if (historyMsgs.length >= 2) {
        const lastHist = historyMsgs[historyMsgs.length - 1];
        if (lastHist.content && lastHist.content.trim()) {
          lastHist.content = [
            { type: 'text', text: lastHist.content, cache_control: { type: 'ephemeral' } }
          ];
        }
      }

      const userContentBlocks = await buildAnthropicContentParts(cleanText, safeAttachments);
      const anthropicMessages = [
        ...historyMsgs,
        { role: 'user', content: userContentBlocks }
      ];

      const attMeta = safeAttachments.map((a) => ({
        name: String(a.name || 'archivo').slice(0, 120),
        type: String(a.type || '').slice(0, 80),
        size: Number(a.size || 0)
      }));

      // Guardar mensaje del usuario antes de iniciar streaming
      await pool.query(
        'INSERT INTO claude_workspace_messages (conversation_id, user_id, role, content, attachments_meta, model) VALUES (?, ?, ?, ?, ?, ?)',
        [convId, user.id, 'user', cleanText || `[Adjunto: ${attMeta.map((x) => x.name).join(', ')}]`, JSON.stringify(attMeta), activeModel]
      );

      // Iniciar SSE
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      sseStarted = true;

      // Heartbeat SSE cada 15s para evitar cortes silenciosos en Wi-Fi/iPad/proxies durante pensamiento profundo o MCPs lentos
      const sseHeartbeatTimer = setInterval(() => {
        if (!res.writableEnded) {
          try {
            res.write(': ping\n\n');
          } catch { }
        }
      }, 15000);
      res.on('close', () => clearInterval(sseHeartbeatTimer));
      res.on('finish', () => clearInterval(sseHeartbeatTimer));

      sendSse({ type: 'meta', conversationId: convId, title: existingConv.title, model: activeModel });

      const activeModelMeta = MODEL_MAP.get(activeModel);
      const allowedModelNames = allowedModels
        .map((id) => MODEL_MAP.get(id)?.name)
        .filter(Boolean);
      const systemPrompt = buildClaudeSystemPrompt({
        customPrompt: reqSystemPrompt || existingConv.system_prompt || '',
        verbosity,
        styleProfile,
        modelId: activeModel,
        modelName: activeModelMeta?.name || activeModel,
        allowedModelNames
      });

      // Cargar instrucciones globales del usuario + memorias persistentes + carpeta activa + skills activos (con Prompt Caching)
      const activeFolderId = existingConv?.folder_id || validReqFolderId || null;
      const contextParts = [];

      const userCustomInstructions = String(user.custom_instructions || '').trim();
      if (userCustomInstructions) {
        contextParts.push(
          `## Instrucciones permanentes del usuario (aplican a TODOS los chats)\n${userCustomInstructions}`
        );
      }

      const [memoryRows] = await pool.query(
        'SELECT id, content, category FROM claude_workspace_memories WHERE user_id = ? ORDER BY updated_at DESC LIMIT 40',
        [user.id]
      );
      if (memoryRows && memoryRows.length > 0) {
        const memLines = memoryRows.map(
          (m) => `- [id:${m.id}${m.category && m.category !== 'general' ? ` · ${m.category}` : ''}] ${String(m.content || '').trim()}`
        );
        contextParts.push(
          `## Memorias guardadas del usuario (${memoryRows.length})\nRecuerda y aplica estos hechos/preferencias en todas tus respuestas sin pedirle que los repita:\n${memLines.join('\n')}`
        );
      }
      contextParts.push(
        `## Herramientas de Memoria Persistente\n` +
        `Tienes acceso a \`memory_save\` y \`memory_delete\`. Cuando el usuario te pida recordar algo para futuros chats (ej. "recuerda que...", "guarda esto", "siempre respóndeme así", datos de su marca/negocio/estilo) o te pida olvidar una memoria previa, llama a \`memory_save\` o \`memory_delete\` automáticamente y confírmale que quedó guardado.`
      );

      if (activeFolderId) {
        const [fldRows] = await pool.query(
          'SELECT name, instructions FROM claude_workspace_folders WHERE id = ? AND user_id = ? LIMIT 1',
          [activeFolderId, user.id]
        );
        if (fldRows && fldRows[0] && fldRows[0].instructions && String(fldRows[0].instructions).trim()) {
          contextParts.push(`## Carpeta / Proyecto activo: ${fldRows[0].name}\n${String(fldRows[0].instructions).trim()}`);
        }
      }
      const [skillRows] = activeFolderId
        ? await pool.query(
          'SELECT name, description, content FROM claude_workspace_skills WHERE user_id = ? AND enabled = 1 AND (folder_id IS NULL OR folder_id = ?) ORDER BY updated_at DESC',
          [user.id, activeFolderId]
        )
        : await pool.query(
          'SELECT name, description, content FROM claude_workspace_skills WHERE user_id = ? AND enabled = 1 AND folder_id IS NULL ORDER BY updated_at DESC',
          [user.id]
        );
      if (skillRows && skillRows.length > 0) {
        const skillBlocks = skillRows.map((s) =>
          `### Skill: ${s.name}${s.description ? ` (${s.description})` : ''}\n${String(s.content || '').trim()}`
        );
        contextParts.push(`## Skills activos (${skillRows.length})\nSigue estas instrucciones cuando apliquen al pedido del usuario:\n\n${skillBlocks.join('\n\n')}`);
      }
      const contextSystemText = contextParts.join('\n\n').slice(0, 40000);

      const budget = THINKING_BUDGETS[thinkingLevel] || 0;
      const modelMeta = MODEL_MAP.get(activeModel);
      const isAdaptiveModel = modelMeta?.thinkingMode === 'adaptive';
      // Garantizar margen suficiente para documentos largos / HTML / SVG incluso con Pensar: Profundo (output_tokens incluye thinking)
      const maxTokens =
        thinkingLevel === 'high'
          ? 32768
          : thinkingLevel === 'medium' || thinkingLevel === 'low'
            ? 16384
            : 12288;

      const pcBridgeInfo = usePcBridge && Number(user.cli_enabled ?? 1) === 1 ? getPcBridgeInfo(user.id) : null;
      const pcToolsActive = Boolean(pcBridgeInfo && pcBridgeInfo.online);
      const screenToolsActive = Boolean(pcToolsActive && allowScreenControl !== false);
      const browserBridgeInfo = req.body?.useBrowserBridge !== false ? getBrowserBridgeInfo(user.id) : null;
      const browserToolsActive = Boolean(browserBridgeInfo && browserBridgeInfo.online);

      let mcpTools = [];
      let mcpLookup = new Map();
      try {
        const mcpRes = await getActiveUserMcpTools(pool, decryptSecret, user.id, encryptSecret);
        mcpTools = mcpRes.anthropicTools;
        mcpLookup = mcpRes.toolLookup;
      } catch (mcpErr) {
        console.warn('[Claude Workspace MCP] Error cargando MCPs activos:', mcpErr.message);
      }

      const MEMORY_ANTHROPIC_TOOLS = [
        {
          name: 'memory_save',
          description:
            'Guarda un recuerdo, preferencia, dato del negocio o instrucción permanente del usuario para que se aplique automáticamente en TODOS sus chats futuros.',
          input_schema: {
            type: 'object',
            properties: {
              content: {
                type: 'string',
                description: 'Texto claro y conciso del hecho, regla o preferencia a recordar (máx. 500 caracteres).'
              },
              category: {
                type: 'string',
                description: 'Categoría breve opcional: negocio, estilo, marca, preferencia, proyecto o general.'
              }
            },
            required: ['content']
          }
        },
        {
          name: 'memory_delete',
          description: 'Elimina una memoria guardada previamente usando su id exacto (ej. mem_xxxx) cuando el usuario pida olvidarla o reemplazarla.',
          input_schema: {
            type: 'object',
            properties: {
              memory_id: {
                type: 'string',
                description: 'ID de la memoria a eliminar (ej. mem_mxg...).'
              }
            },
            required: ['memory_id']
          }
        }
      ];

      const webToolsActive = req.body?.enableWeb !== false;
      const combinedTools = [
        ...MEMORY_ANTHROPIC_TOOLS,
        ...DOCUMENT_ANTHROPIC_TOOLS,
        ...TASK_ANTHROPIC_TOOLS,
        ...(webToolsActive ? WEB_SERVER_TOOLS : []),
        ...(browserToolsActive ? BROWSER_EXTENSION_ANTHROPIC_TOOLS : []),
        ...(pcToolsActive ? PC_BRIDGE_ANTHROPIC_TOOLS : []),
        ...(screenToolsActive ? PC_SCREEN_ANTHROPIC_TOOLS : []),
        ...mcpTools
      ];
      const hasAnyTools = combinedTools.length > 0;

      const systemBlocks = [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }];
      if (contextSystemText) {
        systemBlocks.push({ type: 'text', text: contextSystemText, cache_control: { type: 'ephemeral' } });
      }
      if (browserToolsActive) {
        systemBlocks.push({
          type: 'text',
          text:
            `## Extensión de Navegador Chrome CONECTADA (Control DOM directo — ultra rápido)\n` +
            `Pestañas abiertas: ${browserBridgeInfo.tabsCount || 0}` +
            (browserBridgeInfo.activeTitle ? ` · Pestaña activa: "${browserBridgeInfo.activeTitle}" (${browserBridgeInfo.activeUrl || ''})` : '') +
            `\nTienes control REAL y directo del DOM del navegador del usuario (con sus sesiones ya iniciadas): browser_list_tabs, browser_read_dom, browser_click, browser_type, browser_navigate, browser_scroll y browser_screenshot.\n` +
            `REGLA DE ORO: Para cualquier tarea en páginas web (paneles, GitHub, Gmail, formularios, archivos web), usa SIEMPRE browser_read_dom + browser_click(ref) + browser_type(ref) en lugar de capturas de pantalla (pc_screenshot/pc_mouse), porque el DOM es 10x más rápido, preciso y económico. Usa browser_screenshot solo si realmente necesitas verificar algo visual.`
        });
      } else {
        systemBlocks.push({
          type: 'text',
          text:
            `## Nota sobre control directo del navegador (DOM)\n` +
            `La extensión **Chrome** aún no está conectada en este chat. Si el usuario quiere que navegues, hagas clic o modifiques paneles web con su sesión abierta de forma rápida por DOM (sin capturas lentas), indícale que haga clic en el botón **Chrome** en la barra superior de sheerit.co/claude para descargar e instalar la extensión pre-configurada en 30 segundos.`
        });
      }
      if (pcToolsActive) {
        systemBlocks.push({
          type: 'text',
          text:
            `## Puente directo al PC del usuario CONECTADO\n` +
            `Equipo: ${pcBridgeInfo.hostname || 'PC'} (${pcBridgeInfo.platform || 'OS'}) · Carpeta activa: ${pcBridgeInfo.cwd || '~'}\n` +
            `Tienes herramientas reales para trabajar en este PC: pc_list_files, pc_read_file, pc_write_file, pc_edit_file y pc_run_command` +
            (screenToolsActive
              ? `, además de control de pantalla (pc_screenshot para ver la pantalla, pc_mouse para mover/hacer clic/scroll y pc_keyboard para escribir o presionar teclas/atajos).\nAntes de hacer clic en pantalla, toma primero una captura con pc_screenshot para obtener las coordenadas exactas.`
              : `.\n`) +
            `\nCuando el usuario te pida revisar archivos, crear/editar código, ejecutar comandos o interactuar con su computadora, usa estas herramientas directamente.`
        });
      } else {
        systemBlocks.push({
          type: 'text',
          text:
            `## Nota sobre acciones locales en el PC del usuario\n` +
            `En este momento el PC del usuario NO está conectado a este chat. Si el usuario pide leer/editar archivos de su computadora, ejecutar comandos locales o controlar su pantalla/mouse/teclado, indícale claramente que haga clic en el botón **Conectar PC** en la barra superior de sheerit.co/claude y pegue el comando de 1 solo paso una única vez; en segundos aparecerá **Mi PC** en verde y podrás trabajar directo sobre su computadora desde este chat.`
        });
      }

      const abortController = new AbortController();
      req.on('close', () => {
        if (!res.writableEnded) abortController.abort();
      });

      let assistantText = '';
      let assistantThinking = '';
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let webSearchRequests = 0;
      let useWebToolsForRequest = webToolsActive;
      const maxToolSteps = hasAnyTools ? Math.max(1, Number(process.env.CLAUDE_MAX_TOOL_STEPS || 40)) : 1;
      const citationsMap = new Map();
      let currentTaskList = [];

      let lastStopReason = '';
      for (let step = 0; step < maxToolSteps; step += 1) {
        const activeStepTools = useWebToolsForRequest
          ? combinedTools
          : combinedTools.filter((t) => t.type !== 'web_search_20250305' && t.type !== 'web_fetch_20250910');
        const anthropicPayload = {
          model: activeModel,
          max_tokens: maxTokens,
          stream: true,
          system: systemBlocks,
          messages: anthropicMessages
        };
        if (activeStepTools.length > 0) {
          anthropicPayload.tools = activeStepTools;
        }
        if (isAdaptiveModel) {
          if (thinkingLevel === 'off') {
            if (modelMeta?.supportsDisabledThinking) {
              anthropicPayload.thinking = { type: 'disabled' };
            }
            anthropicPayload.output_config = { effort: 'low' };
          } else {
            anthropicPayload.thinking = {
              type: 'adaptive',
              block_binding: { prefix_mismatch_behavior: 'drop_block' }
            };
            anthropicPayload.output_config = { effort: thinkingLevel };
          }
        } else if (budget > 0 && Boolean(modelMeta?.supportsThinking)) {
          anthropicPayload.thinking = {
            type: 'enabled',
            budget_tokens: budget,
            block_binding: { prefix_mismatch_behavior: 'drop_block' }
          };
          anthropicPayload.max_tokens = budget + 4096;
        }

        const betaFlags = [];
        if (useWebToolsForRequest) betaFlags.push('web-fetch-2025-09-10');
        if (anthropicPayload.thinking && anthropicPayload.thinking.block_binding) {
          betaFlags.push('thinking-binding-controls-2026-08-01');
        }
        const anthropicHeaders = {
          'Content-Type': 'application/json',
          'x-api-key': apiCfg.key,
          'anthropic-version': '2023-06-01',
          ...(betaFlags.length > 0 ? { 'anthropic-beta': betaFlags.join(',') } : {})
        };

        let upstream = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: anthropicHeaders,
          body: JSON.stringify(anthropicPayload),
          signal: abortController.signal
        });

        if (upstream.status === 401 || upstream.status === 403) {
          const rot = await rotateAnthropicKeyOnFailure(apiCfg.key, `HTTP ${upstream.status} en /v1/messages`);
          if (rot.rotated && rot.newKey) {
            apiCfg.key = rot.newKey;
            anthropicHeaders['x-api-key'] = rot.newKey;
            upstream = await fetch('https://api.anthropic.com/v1/messages', {
              method: 'POST',
              headers: anthropicHeaders,
              body: JSON.stringify(anthropicPayload),
              signal: abortController.signal
            });
          }
        }

        if (!upstream.ok && upstream.status === 400) {
          const errProbe = await upstream.text();
          // Fallback 1: solo en step 0, si el modelo no soporta web_fetch/web_search
          if (step === 0 && useWebToolsForRequest && /web_fetch|web_search/i.test(errProbe)) {
            useWebToolsForRequest = false;
            const fallbackTools = combinedTools.filter(
              (t) => t.type !== 'web_search_20250305' && t.type !== 'web_fetch_20250910'
            );
            if (fallbackTools.length > 0) anthropicPayload.tools = fallbackTools;
            else delete anthropicPayload.tools;
            const nextBetas = betaFlags.filter((b) => b !== 'web-fetch-2025-09-10');
            if (nextBetas.length > 0) anthropicHeaders['anthropic-beta'] = nextBetas.join(',');
            else delete anthropicHeaders['anthropic-beta'];
            upstream = await fetch('https://api.anthropic.com/v1/messages', {
              method: 'POST',
              headers: anthropicHeaders,
              body: JSON.stringify(anthropicPayload),
              signal: abortController.signal
            });
          } else if (/invalid signature in thinking block|block_binding|thinking-binding-controls/i.test(errProbe)) {
            // Fallback 2: limpiar bloques thinking viejos (y quitar block_binding/beta si estaba activo) y reintentar
            if (anthropicPayload.thinking && anthropicPayload.thinking.block_binding) {
              delete anthropicPayload.thinking.block_binding;
            }
            const nextBetas = betaFlags.filter((b) => b !== 'thinking-binding-controls-2026-08-01');
            if (nextBetas.length > 0) anthropicHeaders['anthropic-beta'] = nextBetas.join(',');
            else delete anthropicHeaders['anthropic-beta'];
            for (const m of anthropicMessages) {
              if (m.role === 'assistant' && Array.isArray(m.content)) {
                const cleaned = m.content.filter((b) => b && b.type !== 'thinking' && b.type !== 'redacted_thinking');
                m.content = cleaned.length > 0 ? cleaned : [{ type: 'text', text: ' ' }];
              }
            }
            upstream = await fetch('https://api.anthropic.com/v1/messages', {
              method: 'POST',
              headers: anthropicHeaders,
              body: JSON.stringify(anthropicPayload),
              signal: abortController.signal
            });
          } else if (/credit balance is too low|invalid x-api-key|authentication_error/i.test(errProbe)) {
            const rot = await rotateAnthropicKeyOnFailure(apiCfg.key, 'HTTP 400 (saldo/clave)');
            if (rot.rotated && rot.newKey) {
              apiCfg.key = rot.newKey;
              anthropicHeaders['x-api-key'] = rot.newKey;
              upstream = await fetch('https://api.anthropic.com/v1/messages', {
                method: 'POST',
                headers: anthropicHeaders,
                body: JSON.stringify(anthropicPayload),
                signal: abortController.signal
              });
            } else {
              let friendlyErr = `Anthropic respondió HTTP ${upstream.status}`;
              try {
                const parsedErr = JSON.parse(errProbe);
                friendlyErr = parsedErr?.error?.message || friendlyErr;
              } catch {
                // keep default
              }
              sendSse({ type: 'error', error: friendlyErr });
              return res.end();
            }
          } else {
            const friendlyErr = formatAnthropicUpstreamError(upstream.status, errProbe, {
              userId: user.id,
              model: activeModel,
              keySource: apiCfg.source,
              step
            });
            sendSse({ type: 'error', error: friendlyErr });
            return res.end();
          }
        }

        if (!upstream.ok && upstream.status === 401 && apiCfg.source === 'db') {
          const envFallbackKey = String(process.env.ANTHROPIC_API_KEY || '').trim();
          if (envFallbackKey && envFallbackKey !== apiCfg.key) {
            console.error(
              `[Claude Workspace] Anthropic HTTP 401 con clave de BD (userId=${user.id}, model=${activeModel}). Reintentando con ANTHROPIC_API_KEY de entorno...`
            );
            anthropicHeaders['x-api-key'] = envFallbackKey;
            upstream = await fetch('https://api.anthropic.com/v1/messages', {
              method: 'POST',
              headers: anthropicHeaders,
              body: JSON.stringify(anthropicPayload),
              signal: abortController.signal
            });
          }
        }

        if (!upstream.ok) {
          const errTxt = await upstream.text();
          const friendlyErr = formatAnthropicUpstreamError(upstream.status, errTxt, {
            userId: user.id,
            model: activeModel,
            keySource: apiCfg.source,
            step
          });
          sendSse({ type: 'error', error: friendlyErr });
          return res.end();
        }

        const reader = upstream.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let lineBuffer = '';
        let stepIn = 0;
        let stepOut = 0;
        let stepCache = 0;
        let stepWebSearches = 0;
        let stopReason = '';
        const stepBlocks = [];
        let emittedTextThisStep = false;
        let sawServerToolThisStep = false;

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          lineBuffer += decoder.decode(value, { stream: true });
          const lines = lineBuffer.split('\n');
          lineBuffer = lines.pop() || '';

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith('data:')) continue;
            const payloadStr = line.slice(5).trim();
            if (!payloadStr || payloadStr === '[DONE]') continue;

            try {
              const evt = JSON.parse(payloadStr);
              if (evt.type === 'message_start' && evt.message?.usage) {
                stepIn = Number(evt.message.usage.input_tokens || 0);
                stepCache = Number(evt.message.usage.cache_read_input_tokens || 0);
                if (evt.message.usage.server_tool_use?.web_search_requests) {
                  stepWebSearches = Math.max(stepWebSearches, Number(evt.message.usage.server_tool_use.web_search_requests || 0));
                }
              } else if (evt.type === 'content_block_start' && evt.content_block) {
                const idx = Number(evt.index ?? stepBlocks.length);
                const cb = evt.content_block;
                if (cb.type === 'tool_use') {
                  stepBlocks[idx] = { type: 'tool_use', id: cb.id, name: cb.name, input: cb.input || {}, partialJson: '' };
                } else if (cb.type === 'server_tool_use') {
                  sawServerToolThisStep = true;
                  stepBlocks[idx] = { type: 'server_tool_use', id: cb.id, name: cb.name, input: cb.input || {}, partialJson: '' };
                } else if (cb.type === 'web_search_tool_result' || cb.type === 'web_fetch_tool_result') {
                  sawServerToolThisStep = true;
                  stepBlocks[idx] = { ...cb };
                  const isSearch = cb.type === 'web_search_tool_result';
                  let okRes = true;
                  let previewText = isSearch ? 'Búsqueda web completada' : 'Página web leída';
                  if (isSearch && Array.isArray(cb.content)) {
                    const titles = cb.content
                      .filter((item) => item && item.type === 'web_search_result' && item.title)
                      .slice(0, 3)
                      .map((item) => item.title);
                    previewText = titles.length > 0
                      ? `${cb.content.length} resultados: ${titles.join(' · ')}`
                      : `${cb.content.length} resultados encontrados`;
                  } else if (cb.content && typeof cb.content === 'object') {
                    if (String(cb.content.type || '').endsWith('_error')) {
                      okRes = false;
                      previewText = `Error: ${cb.content.error_code || 'No se pudo consultar la web'}`;
                    } else if (cb.content.url) {
                      previewText = `Contenido leído de ${cb.content.url}`;
                    }
                  }
                  sendSse({
                    type: 'tool_result',
                    toolId: cb.tool_use_id,
                    name: isSearch ? 'web_search' : 'web_fetch',
                    ok: okRes,
                    preview: String(previewText).slice(0, 400)
                  });
                } else if (cb.type === 'thinking') {
                  stepBlocks[idx] = { type: 'thinking', thinking: cb.thinking || '', signature: cb.signature || '' };
                } else if (cb.type === 'redacted_thinking') {
                  stepBlocks[idx] = { type: 'redacted_thinking', data: cb.data || '' };
                } else {
                  if (sawServerToolThisStep && assistantText && !assistantText.endsWith('\n')) {
                    assistantText += '\n\n';
                    sendSse({ type: 'token', delta: '\n\n' });
                  }
                  sawServerToolThisStep = false;
                  stepBlocks[idx] = { type: 'text', text: cb.text || '' };
                  if (Array.isArray(cb.citations)) {
                    for (const c of cb.citations) {
                      if (c && c.url && !citationsMap.has(c.url)) {
                        citationsMap.set(c.url, c.title || c.url);
                        sendSse({ type: 'citation', url: c.url, title: c.title || c.url, citedText: String(c.cited_text || '').slice(0, 300) });
                      }
                    }
                  }
                }
              } else if (evt.type === 'content_block_delta' && evt.delta) {
                const idx = Number(evt.index ?? Math.max(0, stepBlocks.length - 1));
                const blk = stepBlocks[idx];
                if (evt.delta.type === 'thinking_delta' && evt.delta.thinking) {
                  if (blk && blk.type === 'thinking') blk.thinking += evt.delta.thinking;
                  assistantThinking += evt.delta.thinking;
                  sendSse({ type: 'thinking', delta: evt.delta.thinking });
                } else if (evt.delta.type === 'signature_delta' && evt.delta.signature) {
                  if (blk && blk.type === 'thinking') blk.signature += evt.delta.signature;
                } else if (evt.delta.type === 'text_delta' && evt.delta.text) {
                  if (step > 0 && !emittedTextThisStep && assistantText && !assistantText.endsWith('\n')) {
                    assistantText += '\n\n';
                    sendSse({ type: 'token', delta: '\n\n' });
                  }
                  emittedTextThisStep = true;
                  if (blk && blk.type === 'text') blk.text += evt.delta.text;
                  assistantText += evt.delta.text;
                  sendSse({ type: 'token', delta: evt.delta.text });
                } else if (evt.delta.type === 'citations_delta' && evt.delta.citation) {
                  const c = evt.delta.citation;
                  if (c.url && !citationsMap.has(c.url)) {
                    citationsMap.set(c.url, c.title || c.url);
                    sendSse({ type: 'citation', url: c.url, title: c.title || c.url, citedText: String(c.cited_text || '').slice(0, 300) });
                  }
                } else if (evt.delta.type === 'input_json_delta' && evt.delta.partial_json) {
                  if (blk && (blk.type === 'tool_use' || blk.type === 'server_tool_use')) {
                    blk.partialJson += evt.delta.partial_json;
                  }
                }
              } else if (evt.type === 'content_block_stop') {
                const idx = Number(evt.index ?? -1);
                const blk = stepBlocks[idx];
                if (blk && (blk.type === 'tool_use' || blk.type === 'server_tool_use')) {
                  if (blk.partialJson) {
                    try {
                      blk.input = JSON.parse(blk.partialJson);
                    } catch {
                      blk.input = blk.input || {};
                    }
                  }
                  delete blk.partialJson;
                  if (blk.type === 'server_tool_use') {
                    sendSse({ type: 'tool_start', toolId: blk.id, name: blk.name, input: blk.input || {} });
                  }
                }
              } else if (evt.type === 'message_delta') {
                if (evt.usage) {
                  stepOut = Number(evt.usage.output_tokens || stepOut);
                  if (evt.usage.server_tool_use?.web_search_requests) {
                    stepWebSearches = Math.max(stepWebSearches, Number(evt.usage.server_tool_use.web_search_requests || 0));
                  }
                }
                if (evt.delta?.stop_reason) stopReason = evt.delta.stop_reason;
              } else if (evt.type === 'error') {
                sendSse({ type: 'error', error: evt.error?.message || 'Error durante la respuesta de Claude.' });
              }
            } catch {
              // ignorar evento malformado parcial
            }
          }
        }

        inputTokens += stepIn;
        outputTokens += stepOut;
        cacheReadTokens += stepCache;
        webSearchRequests += stepWebSearches;
        lastStopReason = stopReason || lastStopReason;

        const toolUses = stepBlocks.filter((b) => b && b.type === 'tool_use');
        const isPausedTurn = stopReason === 'pause_turn';
        if (!isPausedTurn && (!hasAnyTools || stopReason !== 'tool_use' || toolUses.length === 0)) {
          break;
        }

        const runningCost = computeCostUsd(activeModel, inputTokens, outputTokens, cacheReadTokens, webSearchRequests);
        if (quotaBefore.remainingBudgetUsd - runningCost <= 0) {
          const msg = '\n\n⚠️ Se alcanzó el saldo mensual mientras se ejecutaban herramientas.';
          assistantText += msg;
          sendSse({ type: 'token', delta: msg });
          break;
        }
        if (runningCost >= MAX_SINGLE_TURN_COST_USD) {
          const isOpus = String(activeModel || '').toLowerCase().includes('opus');
          const tip = isOpus ? ' (tip: para tareas largas con archivos o PC, **Claude Sonnet 5.5** cuesta 5× menos que Opus 5.5)' : '';
          const msg = `\n\n🛡️ *Pausa de protección de saldo:* este turno ya consumió ~$${runningCost.toFixed(2)} USD. Escribe **"continúa"** si deseas seguir con los pasos restantes${tip}.`;
          assistantText += msg;
          sendSse({ type: 'token', delta: msg });
          break;
        }

        const assistantContent = stepBlocks
          .filter(Boolean)
          .map((b) => {
            if (b.type === 'thinking') {
              return b.signature
                ? { type: 'thinking', thinking: b.thinking, signature: b.signature }
                : { type: 'thinking', thinking: b.thinking };
            }
            if (b.type === 'redacted_thinking') return { type: 'redacted_thinking', data: b.data };
            if (b.type === 'tool_use') return { type: 'tool_use', id: b.id, name: b.name, input: b.input || {} };
            if (b.type === 'server_tool_use') return { type: 'server_tool_use', id: b.id, name: b.name, input: b.input || {} };
            if (b.type === 'web_search_tool_result' || b.type === 'web_fetch_tool_result') return b;
            return b.text ? { type: 'text', text: b.text } : null;
          })
          .filter(Boolean);

        if (isPausedTurn && toolUses.length === 0) {
          anthropicMessages.push({ role: 'assistant', content: assistantContent });
          continue;
        }

        const toolResultsContent = [];
        for (const tu of toolUses) {
          const mcpEntry = mcpLookup.get(tu.name);
          const displayToolName = mcpEntry ? `${mcpEntry.mcpName}:${mcpEntry.originalName}` : tu.name;
          sendSse({ type: 'tool_start', toolId: tu.id, name: displayToolName, input: tu.input || {} });
          let toolRes;
          if (tu.name === 'memory_save') {
            try {
              const memContent = String(tu.input?.content || '').trim().slice(0, 1200);
              const memCat = String(tu.input?.category || 'general').trim().slice(0, 64) || 'general';
              if (!memContent) {
                toolRes = { ok: false, error: 'El contenido de la memoria no puede estar vacío.' };
              } else {
                const memId = `mem_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
                await pool.query(
                  'INSERT INTO claude_workspace_memories (id, user_id, content, category, source) VALUES (?, ?, ?, ?, ?)',
                  [memId, user.id, memContent, memCat, 'auto']
                );
                toolRes = { ok: true, output: `Memoria guardada permanentemente (id: ${memId}): "${memContent}"` };
              }
            } catch (memErr) {
              toolRes = { ok: false, error: memErr.message || 'No se pudo guardar la memoria.' };
            }
          } else if (tu.name === 'memory_delete') {
            try {
              const memId = String(tu.input?.memory_id || '').trim();
              const [delRes] = await pool.query(
                'DELETE FROM claude_workspace_memories WHERE id = ? AND user_id = ?',
                [memId, user.id]
              );
              toolRes =
                delRes?.affectedRows > 0
                  ? { ok: true, output: `Memoria ${memId} eliminada correctamente.` }
                  : { ok: false, error: `No se encontró ninguna memoria con id ${memId}.` };
            } catch (memErr) {
              toolRes = { ok: false, error: memErr.message || 'No se pudo eliminar la memoria.' };
            }
          } else if (tu.name === 'update_task_list') {
            currentTaskList = normalizeTaskList(tu.input?.tasks);
            sendSse({ type: 'tasks', tasks: currentTaskList });
            const doneCount = currentTaskList.filter((t) => t.status === 'completed').length;
            toolRes = currentTaskList.length
              ? { ok: true, output: `Lista de tareas actualizada (${doneCount}/${currentTaskList.length} completadas). Continúa con la siguiente tarea sin esperar al usuario.` }
              : { ok: false, error: 'La lista de tareas llegó vacía.' };
          } else if (tu.name === 'create_document') {
            try {
              const generated = await generateWorkspaceDocument({
                userId: user.id,
                filename: tu.input?.filename,
                format: tu.input?.format,
                title: tu.input?.title,
                content: tu.input?.content
              });
              toolRes = {
                ok: true,
                output:
                  `Documento "${generated.filename}" (${Math.max(1, Math.round(generated.size / 1024))} KB) generado correctamente.\n` +
                  `Incluye en tu respuesta final exactamente este enlace Markdown para que el usuario lo descargue:\n` +
                  `[📥 Descargar ${generated.filename}](${generated.downloadUrl})`
              };
            } catch (genErr) {
              toolRes = { ok: false, error: genErr.message || 'No se pudo generar el documento.' };
            }
          } else if (mcpEntry) {
            toolRes = await callUserMcpTool(mcpEntry, tu.input || {});
          } else if (String(tu.name || '').startsWith('browser_')) {
            toolRes = await dispatchBrowserToolCall(user.id, tu.name, tu.input || {});
          } else {
            toolRes = await dispatchPcToolCall(user.id, tu.name, tu.input || {});
          }
          const resultStr = toolRes.ok
            ? (toolRes.output || 'OK')
            : `ERROR: ${toolRes.error || 'No se pudo ejecutar la herramienta'}`;
          const imageDataUrl =
            toolRes.imageBase64 && toolRes.imageMime
              ? `data:${toolRes.imageMime};base64,${toolRes.imageBase64}`
              : null;
          sendSse({
            type: 'tool_result',
            toolId: tu.id,
            name: displayToolName,
            ok: Boolean(toolRes.ok),
            preview: String(resultStr).slice(0, 600),
            cwd: toolRes.cwd || null,
            ...(imageDataUrl ? { imageDataUrl } : {})
          });
          const resultPayload = toolRes.imageBase64
            ? [
              { type: 'text', text: String(resultStr).slice(0, 12000) },
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: toolRes.imageMime || 'image/jpeg',
                  data: toolRes.imageBase64
                }
              }
            ]
            : String(resultStr).slice(0, 18000);
          toolResultsContent.push({
            type: 'tool_result',
            tool_use_id: tu.id,
            content: resultPayload,
            ...(toolRes.ok ? {} : { is_error: true })
          });
        }

        // Ahorro agresivo de saldo en loops de herramientas:
        // 1) Si llega una nueva captura de pantalla, podar imágenes base64 de pasos anteriores del mismo turno
        const hasNewScreenshot = toolResultsContent.some(
          (tr) => Array.isArray(tr.content) && tr.content.some((c) => c && c.type === 'image')
        );
        let prunedAnyPrevImage = false;
        for (const prevMsg of anthropicMessages) {
          if (prevMsg.role !== 'user' || !Array.isArray(prevMsg.content)) continue;
          for (const blk of prevMsg.content) {
            if (blk && blk.cache_control) delete blk.cache_control;
            if (hasNewScreenshot && blk && blk.type === 'tool_result' && Array.isArray(blk.content)) {
              const hadImg = blk.content.some((c) => c && c.type === 'image');
              if (hadImg) {
                prunedAnyPrevImage = true;
                blk.content = blk.content
                  .filter((c) => c && c.type !== 'image')
                  .concat([{ type: 'text', text: '[Captura anterior omitida para ahorrar saldo; usa la captura más reciente]' }]);
              }
            }
          }
        }
        // Si modificamos mensajes anteriores (poda de capturas), limpiar firmas thinking previas y del paso actual
        // para que Anthropic nunca rechace el prefijo modificado con "Invalid signature in thinking block"
        const assistantContentToPush = prunedAnyPrevImage
          ? assistantContent.filter((b) => b && b.type !== 'thinking' && b.type !== 'redacted_thinking')
          : assistantContent;
        if (prunedAnyPrevImage) {
          for (const prevMsg of anthropicMessages) {
            if (prevMsg.role === 'assistant' && Array.isArray(prevMsg.content)) {
              const cleaned = prevMsg.content.filter((b) => b && b.type !== 'thinking' && b.type !== 'redacted_thinking');
              prevMsg.content = cleaned.length > 0 ? cleaned : [{ type: 'text', text: ' ' }];
            }
          }
        }
        // 2) Activar Prompt Caching (90% descuento en input tokens) en el último tool_result del paso actual
        if (toolResultsContent.length > 0) {
          toolResultsContent[toolResultsContent.length - 1].cache_control = { type: 'ephemeral' };
        }

        anthropicMessages.push({
          role: 'assistant',
          content: assistantContentToPush.length > 0 ? assistantContentToPush : [{ type: 'text', text: ' ' }]
        });
        anthropicMessages.push({ role: 'user', content: toolResultsContent });
      }

      const costUsd = computeCostUsd(activeModel, inputTokens, outputTokens, cacheReadTokens, webSearchRequests);

      // Si el turno terminó sin texto visible (ej. Pensar: Profundo agotó max_tokens antes de redactar el documento),
      // emitir un aviso claro en lugar de dejar el chat vacío o congelado.
      if (!assistantText.trim()) {
        const fallbackMsg =
          lastStopReason === 'max_tokens'
            ? '⚠️ El razonamiento profundo agotó el límite de salida antes de terminar de escribir el documento. Escribe **"continúa"** o baja **Pensar** a **Medio / Off** para redactarlo directamente.'
            : '⚠️ Se completaron las consultas de herramientas pero el modelo no devolvió texto final. Escribe **"continúa"** para generar el resultado ahora.';
        assistantText = fallbackMsg;
        sendSse({ type: 'token', delta: fallbackMsg });
      }

      const sourcesMd = formatSourcesMarkdown(citationsMap);
      if (sourcesMd && assistantText.trim()) {
        assistantText += sourcesMd;
        sendSse({ type: 'token', delta: sourcesMd });
      }

      if (assistantText.trim() || assistantThinking.trim()) {
        await pool.query(
          `INSERT INTO claude_workspace_messages
           (conversation_id, user_id, role, content, thinking, model, input_tokens, output_tokens, cost_usd)
           VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?)`,
          [convId, user.id, assistantText, assistantThinking || null, activeModel, inputTokens, outputTokens, costUsd]
        );
        await pool.query(
          `INSERT INTO claude_workspace_usage_logs
           (user_id, conversation_id, model, input_tokens, output_tokens, cache_read_tokens, cost_usd)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [user.id, convId, activeModel, inputTokens, outputTokens, cacheReadTokens, costUsd]
        );
        await pool.query('UPDATE claude_workspace_conversations SET updated_at = NOW() WHERE id = ?', [convId]);
      }

      const quotaAfter = await getUserQuotaSnapshot(user);
      sendSse({
        type: 'done',
        conversationId: convId,
        usage: { inputTokens, outputTokens, costUsd },
        quota: quotaAfter
      });
      res.end();
    } catch (err) {
      if (err.name === 'AbortError') {
        if (sseStarted && !res.writableEnded) res.end();
        return;
      }
      console.error('[Claude Workspace Chat Error]:', err.message);
      if (sseStarted) {
        sendSse({ type: 'error', error: err.message || 'Error inesperado procesando la solicitud.' });
        if (!res.writableEnded) res.end();
      } else {
        res.status(500).json({ success: false, message: err.message });
      }
    }
  });

  // --- ⚡ Modo Orquestador Multi-Agente (Planner -> Workers en paralelo -> Sintetizador) ---
  app.post('/api/claude-workspace/orchestrate', express.json({ limit: '50mb' }), requireClaudeUser, async (req, res) => {
    let sseStarted = false;
    const sendSse = (obj) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
      }
    };

    try {
      const user = req.claudeUser;
      const quotaBefore = await getUserQuotaSnapshot(user);

      if (quotaBefore.messagesRemainingToday <= 0) {
        return res.status(429).json({
          success: false,
          message: `Alcanzaste tu límite diario de ${quotaBefore.dailyLimit} mensajes. Se restablece a medianoche.`
        });
      }
      if (quotaBefore.remainingBudgetUsd <= 0) {
        return res.status(429).json({
          success: false,
          message: `Alcanzaste el saldo mensual de tu plan ($${quotaBefore.monthlyBudgetCop.toLocaleString('es-CO')} COP / $${quotaBefore.monthlyBudgetUsd.toFixed(2)} USD).`
        });
      }

      const apiCfg = await resolveAnthropicApiKey();
      if (!apiCfg.key) {
        return res.status(503).json({
          success: false,
          message: 'El motor Claude aún no tiene configurada la API Key de Anthropic en el servidor.'
        });
      }

      const {
        conversationId: rawConvId,
        message = '',
        model: reqModel = '',
        system_prompt: reqSystemPrompt = '',
        folder_id: reqFolderId = null
      } = req.body || {};

      const cleanText = String(message || '').trim();
      if (!cleanText) {
        return res.status(400).json({ success: false, message: 'Escribe la tarea que deseas orquestar.' });
      }

      const allowedModels = parseAllowedModels(user.allowed_models);
      const defaultModel = await getDefaultClaudeModel();
      const synthModel = allowedModels.includes(reqModel)
        ? reqModel
        : (allowedModels.includes(defaultModel) ? defaultModel : allowedModels[0]);

      const pickTierModel = (tier) => {
        if (tier === 'fast' && allowedModels.includes('claude-haiku-5-5')) return 'claude-haiku-5-5';
        if (tier === 'deep' && allowedModels.includes('claude-opus-5-6')) return 'claude-opus-5-6';
        if (allowedModels.includes('claude-sonnet-5-6')) return 'claude-sonnet-5-6';
        return allowedModels[0];
      };
      const plannerModel = pickTierModel('fast');

      let convId = rawConvId ? String(rawConvId).trim() : '';
      let existingConv = null;
      if (convId) {
        const [cRows] = await pool.query(
          'SELECT id, folder_id, title, model, system_prompt FROM claude_workspace_conversations WHERE id = ? AND user_id = ? LIMIT 1',
          [convId, user.id]
        );
        if (cRows && cRows.length > 0) existingConv = cRows[0];
        else convId = '';
      }
      let validReqFolderId = reqFolderId ? String(reqFolderId).trim() : null;
      if (validReqFolderId) {
        const [fRows] = await pool.query('SELECT id FROM claude_workspace_folders WHERE id = ? AND user_id = ? LIMIT 1', [validReqFolderId, user.id]);
        if (!fRows || fRows.length === 0) validReqFolderId = null;
      }

      const autoTitle = '⚡ ' + cleanText.replace(/\s+/g, ' ').slice(0, 52) + (cleanText.length > 52 ? '…' : '');
      if (!convId) {
        convId = `cw_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
        await pool.query(
          'INSERT INTO claude_workspace_conversations (id, user_id, folder_id, title, model, system_prompt) VALUES (?, ?, ?, ?, ?, ?)',
          [convId, user.id, validReqFolderId, autoTitle, synthModel, reqSystemPrompt ? String(reqSystemPrompt).slice(0, 3000) : null]
        );
      } else if (existingConv && existingConv.title === 'Nuevo chat') {
        await pool.query('UPDATE claude_workspace_conversations SET title = ?, model = ? WHERE id = ?', [autoTitle, synthModel, convId]);
      }

      await pool.query(
        `INSERT INTO claude_workspace_messages (conversation_id, user_id, role, content, model)
         VALUES (?, ?, 'user', ?, ?)`,
        [convId, user.id, cleanText, synthModel]
      );

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      sseStarted = true;

      sendSse({ type: 'meta', conversationId: convId, model: synthModel, orchestrated: true });

      const callOnce = async (modelId, systemText, userText, maxTokens = 2048) => {
        let keyToUse = apiCfg.key;
        const doFetch = async (k) => fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': k,
            'anthropic-version': '2023-06-01'
          },
          body: JSON.stringify({
            model: modelId,
            max_tokens: maxTokens,
            system: systemText,
            messages: [{ role: 'user', content: userText }]
          })
        });
        let upstream = await doFetch(keyToUse);
        if (upstream.status === 401 && process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.trim() !== keyToUse) {
          keyToUse = process.env.ANTHROPIC_API_KEY.trim();
          upstream = await doFetch(keyToUse);
        }
        if (!upstream.ok) {
          const errBody = await upstream.text().catch(() => '');
          throw new Error(`Anthropic HTTP ${upstream.status} (${modelId}): ${errBody.slice(0, 180)}`);
        }
        const data = await upstream.json();
        const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
        const inTok = Number(data.usage?.input_tokens || 0);
        const outTok = Number(data.usage?.output_tokens || 0);
        const cost = computeCostUsd(modelId, inTok, outTok, 0, 0);
        await pool.query(
          `INSERT INTO claude_workspace_usage_logs (user_id, conversation_id, model, input_tokens, output_tokens, cache_read_tokens, cost_usd)
           VALUES (?, ?, ?, ?, ?, 0, ?)`,
          [user.id, convId, modelId, inTok, outTok, cost]
        ).catch(() => {});
        return { text, inTok, outTok, cost, modelId };
      };

      let totalIn = 0, totalOut = 0, totalCost = 0;
      let assistantThinking = '';
      const emitThinking = (line) => {
        assistantThinking += line + '\n';
        sendSse({ type: 'thinking', delta: line + '\n' });
      };

      // FASE 1: Planificador (modelo rápido y barato)
      const initialTasks = [
        { id: 'plan', title: `Planificar subtareas (${plannerModel})`, status: 'in_progress' },
        { id: 'workers', title: 'Ejecutar especialistas en paralelo', status: 'pending' },
        { id: 'synth', title: `Verificar y sintetizar (${synthModel})`, status: 'pending' }
      ];
      sendSse({ type: 'tasks', tasks: initialTasks });
      emitThinking(`🧭 [1/3 Planner · ${plannerModel}] Dividiendo la tarea en subtareas especializadas...`);

      const planRes = await callOnce(
        plannerModel,
        'Eres un Orquestador de IA. Responde ÚNICAMENTE con un JSON array válido (sin markdown ni texto extra) de 2 a 4 subtareas independientes para resolver la petición del usuario. Formato exacto: [{"title":"titulo corto","tier":"fast|balanced|deep","prompt":"instruccion concreta para el especialista"}]. Usa "fast" para investigación/estructura, "balanced" para desarrollo/redacción y "deep" solo para arquitectura/auditoría crítica.',
        cleanText,
        1024
      );
      totalIn += planRes.inTok; totalOut += planRes.outTok; totalCost += planRes.cost;

      let subtasks = [];
      try {
        const cleaned = planRes.text.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
        const parsed = JSON.parse(cleaned);
        if (Array.isArray(parsed)) {
          subtasks = parsed.slice(0, 4).filter(s => s && s.title && s.prompt).map((s, idx) => ({
            id: `w${idx + 1}`,
            title: String(s.title).slice(0, 72),
            tier: ['fast', 'balanced', 'deep'].includes(s.tier) ? s.tier : 'balanced',
            prompt: String(s.prompt).slice(0, 1500),
            status: 'in_progress'
          }));
        }
      } catch (_) {}

      if (subtasks.length === 0) {
        subtasks = [
          { id: 'w1', title: 'Análisis y enfoque principal', tier: 'fast', prompt: `Analiza la solicitud y enumera puntos clave, riesgos y requisitos: ${cleanText}`, status: 'in_progress' },
          { id: 'w2', title: 'Desarrollo de la solución', tier: 'balanced', prompt: `Elabora la solución concreta, completa y accionable para: ${cleanText}`, status: 'in_progress' }
        ];
      }

      let liveTasks = [
        { id: 'plan', title: `Plan listo (${subtasks.length} subtareas)`, status: 'done' },
        ...subtasks.map(s => ({ id: s.id, title: `${s.title} · ${pickTierModel(s.tier)}`, status: 'in_progress' })),
        { id: 'synth', title: `Verificar y sintetizar (${synthModel})`, status: 'pending' }
      ];
      sendSse({ type: 'tasks', tasks: liveTasks });
      emitThinking(`📋 Subtareas lanzadas en paralelo:\n${subtasks.map((s, i) => `  ${i + 1}. ${s.title} → ${pickTierModel(s.tier)}`).join('\n')}`);

      // FASE 2: Workers en paralelo
      const workerResults = await Promise.all(subtasks.map(async (st) => {
        const wModel = pickTierModel(st.tier);
        try {
          const r = await callOnce(
            wModel,
            `Eres un agente especialista dentro de un orquestador multi-agente. Responde directo, riguroso y accionable en español para tu subtarea asignada: "${st.title}".`,
            `SOLICITUD ORIGINAL:\n${cleanText}\n\nTU SUBTAREA:\n${st.prompt}`,
            2048
          );
          totalIn += r.inTok; totalOut += r.outTok; totalCost += r.cost;
          liveTasks = liveTasks.map(t => t.id === st.id ? { ...t, status: 'done' } : t);
          sendSse({ type: 'tasks', tasks: liveTasks });
          emitThinking(`✅ [${st.title} · ${wModel}] completada (${r.outTok} tokens).`);
          return { title: st.title, model: wModel, text: r.text, ok: true };
        } catch (wErr) {
          liveTasks = liveTasks.map(t => t.id === st.id ? { ...t, status: 'error' } : t);
          sendSse({ type: 'tasks', tasks: liveTasks });
          emitThinking(`⚠️ [${st.title}] falló: ${wErr.message}`);
          return { title: st.title, model: wModel, text: `Error: ${wErr.message}`, ok: false };
        }
      }));

      // FASE 3: Sintetizador / Verificador
      liveTasks = liveTasks.map(t => t.id === 'synth' ? { ...t, status: 'in_progress' } : t);
      sendSse({ type: 'tasks', tasks: liveTasks });
      emitThinking(`🧠 [3/3 Sintetizador · ${synthModel}] Integrando y verificando resultados...`);

      const workerDump = workerResults
        .map((w, idx) => `### Subtarea ${idx + 1}: ${w.title} (${w.model})\n${w.text}`)
        .join('\n\n---\n\n');

      const extraSys = reqSystemPrompt ? `\nInstrucciones extra del usuario:\n${String(reqSystemPrompt).slice(0, 1500)}` : '';
      const synthRes = await callOnce(
        synthModel,
        `Eres el agente Sintetizador y Verificador de un Orquestador multi-agente. Recibes la solicitud original y el trabajo de varios especialistas en paralelo. Combina todo en UNA sola respuesta final clara, coherente, sin repeticiones ni contradicciones, en español y lista para usar.${extraSys}`,
        `SOLICITUD ORIGINAL:\n${cleanText}\n\nAPORTES DE ESPECIALISTAS:\n${workerDump}`,
        4096
      );
      totalIn += synthRes.inTok; totalOut += synthRes.outTok; totalCost += synthRes.cost;

      liveTasks = liveTasks.map(t => t.id === 'synth' ? { ...t, status: 'done' } : t);
      sendSse({ type: 'tasks', tasks: liveTasks });

      const finalAnswer = synthRes.text || 'No se pudo sintetizar una respuesta.';
      // Emitir respuesta final en bloques para sensación fluida de stream
      const chunkSize = 80;
      for (let i = 0; i < finalAnswer.length; i += chunkSize) {
        sendSse({ type: 'token', delta: finalAnswer.slice(i, i + chunkSize) });
      }

      await pool.query(
        `INSERT INTO claude_workspace_messages
         (conversation_id, user_id, role, content, thinking, model, input_tokens, output_tokens, cost_usd)
         VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?)`,
        [convId, user.id, finalAnswer, assistantThinking.trim() || null, synthModel, totalIn, totalOut, totalCost]
      );
      await pool.query('UPDATE claude_workspace_conversations SET updated_at = NOW() WHERE id = ?', [convId]);

      const quotaAfter = await getUserQuotaSnapshot(user);
      sendSse({
        type: 'done',
        conversationId: convId,
        usage: { inputTokens: totalIn, outputTokens: totalOut, costUsd: totalCost },
        quota: quotaAfter
      });
      res.end();
    } catch (err) {
      console.error('[Claude Workspace Orchestrate Error]:', err.message);
      if (sseStarted) {
        sendSse({ type: 'error', error: err.message || 'Error inesperado en el orquestador.' });
        if (!res.writableEnded) res.end();
      } else {
        res.status(500).json({ success: false, message: err.message });
      }
    }
  });

  // --- Descarga segura de documentos generados por Claude ---
  app.get('/api/claude-workspace/files/:docId', async (req, res) => {
    try {
      const docId = String(req.params.docId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const token = String(req.query.t || '');
      const verified = docId ? verifyGeneratedDocToken(docId, token) : null;
      if (!verified) {
        return res.status(403).send('Enlace de descarga inválido o expirado.');
      }
      const metaPath = path.join(GENERATED_DOCS_DIR, `${docId}.meta.json`);
      if (!fs.existsSync(metaPath)) {
        return res.status(404).send('Documento no encontrado.');
      }
      const meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8'));
      if (meta.userId !== verified.userId || !meta.storedPath || !fs.existsSync(meta.storedPath)) {
        return res.status(404).send('Archivo no disponible.');
      }
      res.setHeader('Content-Type', meta.mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${meta.filename || 'documento'}"`);
      res.sendFile(meta.storedPath);
    } catch (err) {
      res.status(500).send(err.message || 'Error descargando archivo.');
    }
  });

  // Registrar rutas de Claude Code CLI Proxy (/api/claude-code/*) y Puente PC (/api/claude-workspace/pc-link*)
  registerClaudePcBridgeRoutes(app, {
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
    hashCliKey,
    encryptSecret,
    decryptSecret
  });

  // Registrar rutas de Extensión Chrome DOM (/api/claude-code/browser/* y /api/claude-workspace/browser-*)
  registerClaudeBrowserBridgeRoutes(app, {
    pool,
    ensureClaudeWorkspaceTables,
    requireClaudeUser,
    verifySessionToken,
    hashCliKey,
    ensureUserCliApiKey
  });
}

/**
 * Crea o renueva automáticamente un usuario privado en Claude Workspace
 * al aprobarse un pago de Claude Personal (Espacio Privado) o Demo 48h ($4.000).
 */
async function provisionClaudeWorkspaceAccount({
  phone = '',
  displayName = '',
  months = 1,
  monthlyPrice = 60000,
  isDemo = false,
  paymentMethod = 'Auto',
  notes = '',
  createdBy = 'Bot Auto'
} = {}) {
  await ensureClaudeWorkspaceTables();

  const safeMonths = Math.max(1, Math.min(36, parseInt(months, 10) || 1));
  const safePrice = Math.max(0, parseInt(monthlyPrice, 10) || 60000);
  const isDemoPlan = Boolean(isDemo) || (safePrice >= 3000 && safePrice <= 5000);
  const cleanDigits = String(phone || '').replace(/\D/g, '');
  const last10 = cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits;
  const normalizedPhone = last10.length === 10 && !cleanDigits.startsWith('57')
    ? `57${last10}`
    : (cleanDigits || null);

  if (last10.length >= 7) {
    const [existingRows] = await pool.query(
      "SELECT * FROM claude_workspace_users WHERE REPLACE(REPLACE(COALESCE(phone, ''), ' ', ''), '+', '') LIKE ? ORDER BY id DESC LIMIT 1",
      [`%${last10}`]
    );
    if (existingRows && existingRows.length > 0) {
      const existing = existingRows[0];
      const wasDemo = String(existing.plan_name || '').toLowerCase().includes('demo');
      const durationMs = isDemoPlan ? (48 * 3600 * 1000) : (safeMonths * 30 * 86400000);
      const existingExpMs = existing.expires_at ? new Date(existing.expires_at).getTime() : 0;
      const baseMs = (!wasDemo && !isDemoPlan && existingExpMs > Date.now()) ? existingExpMs : Date.now();
      const newExpiresAt = new Date(baseMs + durationMs);
      const stamp = new Date().toISOString().slice(0, 10);
      const appendNote = `${isDemoPlan ? 'Demo 48h' : 'Renovado auto'} (${paymentMethod}) ${stamp}`;
      const mergedNotes = [existing.notes, notes || appendNote].filter(Boolean).join(' | ').slice(0, 1000);

      if (wasDemo && !isDemoPlan) {
        const promoModels = JSON.stringify(['claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-opus-5-6']);
        const upgradePrice = safePrice >= 50000 ? safePrice : 60000;
        const upgradeBudget = upgradePrice <= 60000 ? DEFAULT_MONTHLY_BUDGET_USD : Number((upgradePrice / USD_TO_COP).toFixed(2));
        await pool.query(
          `UPDATE claude_workspace_users
           SET plan_name = 'Claude Personal 60K', monthly_price = ?, monthly_budget_usd = ?, allowed_models = ?,
               daily_message_limit = 2000, expires_at = ?, status = 'active', notes = ?, updated_at = NOW()
           WHERE id = ?`,
          [upgradePrice, upgradeBudget, promoModels, newExpiresAt, mergedNotes, existing.id]
        );
        return {
          isRenewal: true,
          isDemo: false,
          userId: existing.id,
          username: existing.username,
          password: null,
          displayName: existing.display_name,
          url: 'https://sheerit.co/claude',
          expiresAt: newExpiresAt.toISOString(),
          expiresIso: newExpiresAt.toISOString().slice(0, 10),
          monthlyBudgetUsd: upgradeBudget
        };
      }

      await pool.query(
        `UPDATE claude_workspace_users
         SET expires_at = ?, status = 'active', daily_message_limit = GREATEST(daily_message_limit, ?),
             notes = ?, updated_at = NOW()
         WHERE id = ?`,
        [newExpiresAt, isDemoPlan ? 150 : 2000, mergedNotes, existing.id]
      );

      return {
        isRenewal: true,
        isDemo: isDemoPlan,
        userId: existing.id,
        username: existing.username,
        password: null,
        displayName: existing.display_name,
        url: 'https://sheerit.co/claude',
        expiresAt: newExpiresAt.toISOString(),
        expiresIso: newExpiresAt.toISOString().slice(0, 10),
        monthlyBudgetUsd: resolveUserMonthlyBudgetUsd(existing)
      };
    }
  }

  const rawDisplay = String(displayName || '').trim();
  const isNumericDisplay = !rawDisplay || /^[\d\s+\-()]+$/.test(rawDisplay);
  const cleanDisplay = isNumericDisplay ? 'Cliente Sheerit' : rawDisplay.slice(0, 120);

  const tokens = cleanDisplay
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2);

  let baseUsername = tokens.join('.').slice(0, 40);
  if (!baseUsername || baseUsername.length < 3 || /^\d+$/.test(baseUsername)) {
    const tail = last10 ? last10.slice(-4) : String(Math.floor(1000 + Math.random() * 9000));
    baseUsername = `claude.${tail}`;
  }

  let finalUsername = baseUsername;
  const candidates = [baseUsername];
  if (last10 && last10.length >= 4) {
    candidates.push(`${baseUsername}.${last10.slice(-4)}`.slice(0, 60));
  }
  for (let n = 2; n <= 50; n += 1) {
    candidates.push(`${baseUsername}${n}`.slice(0, 60));
  }
  for (const cand of candidates) {
    const [dup] = await pool.query('SELECT id FROM claude_workspace_users WHERE username = ? LIMIT 1', [cand]);
    if (!dup || dup.length === 0) {
      finalUsername = cand;
      break;
    }
  }

  const plainPassword = generateStrongPassword(12);
  const passwordHash = await hashPassword(plainPassword);
  const expiresAt = isDemoPlan
    ? new Date(Date.now() + 48 * 3600 * 1000)
    : new Date(Date.now() + safeMonths * 30 * 86400000);
  const resolvedBudgetUsd = isDemoPlan
    ? 2.10
    : (safePrice <= 60000 ? DEFAULT_MONTHLY_BUDGET_USD : Number((safePrice / USD_TO_COP).toFixed(2)));
  const finalPlanName = isDemoPlan ? 'Claude Demo 48h ($7.3k)' : 'Claude Personal 60K';
  const finalDailyLimit = isDemoPlan ? 120 : 2000;
  const defaultModels = isDemoPlan
    ? JSON.stringify(['claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-opus-5-6', 'claude-fable-5-2'])
    : JSON.stringify(['claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-opus-5-6', 'claude-fable-5-2']);
  const finalNotes = (notes || `Auto ${isDemoPlan ? 'Demo 48h ' : ''}(${paymentMethod}) - ${new Date().toISOString().slice(0, 10)}`).slice(0, 1000);

  const [ins] = await pool.query(
    `INSERT INTO claude_workspace_users
     (username, display_name, phone, password_hash, plan_name, monthly_price, status, expires_at,
      daily_message_limit, monthly_token_budget, monthly_budget_usd, allowed_models, max_concurrent_sessions, cli_enabled, notes, created_by)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, 2000000, ?, ?, 3, 1, ?, ?)`,
    [
      finalUsername,
      cleanDisplay,
      normalizedPhone ? normalizedPhone.slice(0, 32) : null,
      passwordHash,
      finalPlanName,
      isDemoPlan ? (safePrice || 4000) : safePrice,
      expiresAt,
      finalDailyLimit,
      resolvedBudgetUsd,
      defaultModels,
      finalNotes,
      String(createdBy || 'Bot Auto').slice(0, 120)
    ]
  );

  await ensureUserCliApiKey({ id: ins.insertId }).catch(() => { });

  return {
    isRenewal: false,
    isDemo: isDemoPlan,
    userId: ins.insertId,
    username: finalUsername,
    password: plainPassword,
    displayName: cleanDisplay,
    url: 'https://sheerit.co/claude',
    expiresAt: expiresAt.toISOString(),
    expiresIso: expiresAt.toISOString().slice(0, 10),
    monthlyBudgetUsd: resolvedBudgetUsd
  };
}

module.exports = {
  registerClaudeWorkspaceRoutes,
  ensureClaudeWorkspaceTables,
  provisionClaudeWorkspaceAccount,
  CLAUDE_MODELS,
  encryptSecret,
  decryptSecret
};
