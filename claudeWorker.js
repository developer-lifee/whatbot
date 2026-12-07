require('dotenv').config();
const express = require('express');
const cors = require('cors');
const http = require('http');
const { securityHeadersMiddleware } = require('./securityMiddleware');
const { registerClaudeWorkspaceRoutes } = require('./routes/claudeWorkspaceRoutes');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(securityHeadersMiddleware);
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'Accept',
    'Origin',
    'x-admin-password',
    'x-agent-token',
    'x-api-key',
    'anthropic-version',
    'anthropic-beta'
  ]
}));

registerClaudeWorkspaceRoutes(app);

app.get('/internal/claude/health', (req, res) => {
  res.json({
    success: true,
    service: 'sheerit-claude',
    port: Number(process.env.PORT || process.env.CLAUDE_WORKER_PORT || 3003),
    uptimeSec: Math.round(process.uptime()),
    memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    timestamp: new Date().toISOString()
  });
});

const port = Number(process.env.PORT || process.env.CLAUDE_WORKER_PORT || 3003);
const server = http.createServer(app);
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

server.listen(port, '127.0.0.1', () => {
  console.log(`✨ [sheerit-claude] Microservicio dedicado de Claude Workspace & CLI Proxy corriendo en 127.0.0.1:${port}`);
});

process.on('uncaughtException', (err) => {
  console.error('🔥 [sheerit-claude] Error no capturado (sigue vivo):', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('🔥 [sheerit-claude] Promesa rechazada sin manejo:', reason);
});

let isShuttingDown = false;
function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n🛑 [sheerit-claude] Señal ${signal} recibida. Cerrando servidor ordenadamente...`);
  try {
    server.close(() => process.exit(0));
  } catch {
    process.exit(0);
  }
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
