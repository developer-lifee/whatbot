const { verifySessionToken } = require('../authService');

const legacyHits = {
  count: 0,
  byRoute: new Map(),
  lastLoggedAt: 0
};

/**
 * Extrae el token Bearer del header Authorization o query param token.
 */
function extractBearerToken(req) {
  const authHeader = String(req?.headers?.authorization || '');
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const queryToken = req?.query?.token ? String(req.query.token).trim() : '';
  return queryToken || null;
}

/**
 * Valida la solicitud usando JWT real (Authorization: Bearer <token>).
 * Durante la transición (Fases 1–2) permite temporalmente 'admin123'
 * registrando telemetría para confirmar 0 usos antes de eliminarlo en Fase 3.
 */
function isAdminAuthorized(req, options = {}) {
  const allowLegacy = options.allowLegacy !== false && process.env.DISABLE_LEGACY_ADMIN_PASSWORD !== '1';
  const token = extractBearerToken(req);

  if (token && token !== 'admin123') {
    const payload = verifySessionToken(token);
    if (payload) {
      req.adminUser = payload;
      return true;
    }
  }

  if (allowLegacy) {
    const candidatePwd = String(
      req?.body?.password ??
      req?.query?.password ??
      (token === 'admin123' ? 'admin123' : '')
    );
    if (candidatePwd === 'admin123') {
      const routeKey = `${req?.method || 'REQ'} ${req?.path || req?.originalUrl || 'unknown'}`;
      legacyHits.count += 1;
      legacyHits.byRoute.set(routeKey, (legacyHits.byRoute.get(routeKey) || 0) + 1);
      const now = Date.now();
      if (now - legacyHits.lastLoggedAt > 60 * 1000 || legacyHits.count <= 5) {
        legacyHits.lastLoggedAt = now;
        console.warn(`[Auth Deprecation] Uso temporal de 'admin123' en ${routeKey} (acumulado: ${legacyHits.count})`);
      }
      return true;
    }
  }

  return false;
}

/**
 * Middleware Express reutilizable para proteger endpoints administrativos con JWT real.
 */
function requireAdminAuth(req, res, next) {
  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  return next();
}

function getLegacyAuthStats() {
  return {
    totalLegacyHits: legacyHits.count,
    legacyDisabled: process.env.DISABLE_LEGACY_ADMIN_PASSWORD === '1',
    routes: Array.from(legacyHits.byRoute.entries())
      .map(([route, count]) => ({ route, count }))
      .sort((a, b) => b.count - a.count)
  };
}

module.exports = {
  extractBearerToken,
  isAdminAuthorized,
  requireAdminAuth,
  getLegacyAuthStats
};
