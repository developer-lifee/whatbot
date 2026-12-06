require('dotenv').config();
const express = require('express');
const cors = require('cors');
const http = require('http');
const { securityHeadersMiddleware } = require('./securityMiddleware');
const { createRemoteWaClientProxy } = require('./services/waBridgeProxy');
const { registerSaasBotRoutes } = require('./routes/saasBotRoutes');
const saasBotManager = require('./services/saasBotManager');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(securityHeadersMiddleware);
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin', 'x-admin-password']
}));
app.use(express.json({ limit: '20mb' }));

// Cliente remoto hacia whatbot (127.0.0.1:3001) únicamente para notificaciones de soporte/cobros SaaS hacia Sheerit
const remoteSheeritWaClient = createRemoteWaClientProxy();

registerSaasBotRoutes(app, {
  getClient: () => remoteSheeritWaClient
});

app.get('/internal/saas/health', (req, res) => {
  res.json({
    success: true,
    service: 'sheerit-saas-worker',
    uptimeSec: Math.round(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

const port = Number(process.env.PORT || process.env.SAAS_WORKER_PORT || 3002);
const server = http.createServer(app);

server.listen(port, '127.0.0.1', () => {
  console.log(`🤖 [sheerit-saas-worker] Motor dedicado de Bots SaaS (/mi-bot) corriendo en 127.0.0.1:${port}`);
  setTimeout(() => {
    saasBotManager.autoRestoreSavedSessions().catch(err => {
      console.warn('[sheerit-saas-worker] Error restaurando sesiones SaaS:', err.message);
    });
  }, 4000);
});

process.on('uncaughtException', (err) => {
  console.error('🔥 [sheerit-saas-worker] Error no capturado (sigue vivo):', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('🔥 [sheerit-saas-worker] Promesa rechazada sin manejo:', reason);
});

let isSaasShuttingDown = false;
async function gracefulSaasShutdown(signal) {
  if (isSaasShuttingDown) return;
  isSaasShuttingDown = true;
  console.log(`\n🛑 [sheerit-saas-worker] Señal ${signal} recibida. Cerrando Chromium SaaS ordenadamente...`);
  try {
    if (typeof saasBotManager.gracefulShutdownAllSessions === 'function') {
      await Promise.race([
        saasBotManager.gracefulShutdownAllSessions(),
        new Promise(resolve => setTimeout(resolve, 11000))
      ]);
    }
  } catch (err) {
    console.warn('[sheerit-saas-worker] Error en cierre ordenado:', err.message);
  }
  try {
    server.close();
  } catch (_) {}
  process.exit(0);
}

process.on('SIGINT', () => gracefulSaasShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulSaasShutdown('SIGTERM'));
