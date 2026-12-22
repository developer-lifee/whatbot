const { getDeepDataMinesAnalytics } = require('./analyticsSqlService');
const { isMetaCapiConfigured } = require('./metaCapiService');

const CRO_TARGET_GROUP_ID = process.env.CRO_REPORT_GROUP_ID || '120363427163636523@g.us';

function isDeadTargetSelector(raw) {
  const lower = String(raw || '').toLowerCase().trim();
  if (!lower || lower === 'área general de página' || lower === 'body' || lower === 'html' || lower === 'main' || lower === 'section') return true;
  if (lower.startsWith('página:') || lower === 'svg' || lower === 'path' || lower === 'div' || lower === 'span' || lower === 'p' || lower === 'img') return true;
  return /^div(\.[a-z0-9_-]+)?$|^span(\.[a-z0-9_-]+)?$|^section(\.[a-z0-9_-]+)?$/.test(lower);
}

/**
 * Genera el diagnóstico semanal CRO y de Mejora Continua a partir de datos reales:
 * - Huecos de cobertura de soporte 1:1 vs agent_schedules
 * - Clics web muertos, rage clicks y buy_plan por página
 * - Rendimiento de videos A/B (video_example_events)
 * - Estado de integración Meta Pixel / CAPI
 */
async function generateWeeklyCroReport(pool, options = {}) {
  const days = Math.max(1, Math.min(90, Number(options.days || 7)));
  const deep = await getDeepDataMinesAnalytics(pool, { days });
  const sh = deep.supportHeatmap || {};

  // 1. Clics por página y detección de clics muertos + buy plan
  const [clickSummaryRows] = await pool.query(
    `SELECT page_path,
            COUNT(*) AS total_clicks,
            SUM(CASE WHEN is_authenticated = 0 THEN 1 ELSE 0 END) AS anonymous_clicks,
            SUM(CASE WHEN event_type = 'click_buy_plan' THEN 1 ELSE 0 END) AS buy_plan_clicks
     FROM page_clicks
     WHERE clicked_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY page_path
     ORDER BY total_clicks DESC
     LIMIT 8`,
    [days]
  ).catch(() => [[]]);

  const [deadElRows] = await pool.query(
    `SELECT page_path,
            COALESCE(NULLIF(TRIM(element_selector), ''), 'Área General de Página') AS sel,
            COUNT(*) AS cnt
     FROM page_clicks
     WHERE clicked_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY page_path, sel
     ORDER BY cnt DESC
     LIMIT 60`,
    [days]
  ).catch(() => [[]]);

  const deadTargets = (deadElRows || [])
    .filter((r) => isDeadTargetSelector(r.sel))
    .slice(0, 5)
    .map((r) => ({ page: r.page_path, selector: r.sel, clicks: Number(r.cnt || 0) }));

  // 2. Videos A/B (impresiones -> plays -> watch_5s)
  const [videoRows] = await pool.query(
    `SELECT example_id,
            SUM(CASE WHEN event_type = 'impression' THEN 1 ELSE 0 END) AS impressions,
            SUM(CASE WHEN event_type = 'play' THEN 1 ELSE 0 END) AS plays,
            SUM(CASE WHEN event_type = 'watch_5s' THEN 1 ELSE 0 END) AS watch_5s
     FROM video_example_events
     WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY example_id
     HAVING impressions >= 5
     ORDER BY (plays / NULLIF(impressions, 0)) DESC`,
    [days]
  ).catch(() => [[]]);

  const videos = (videoRows || []).map((v) => {
    const imp = Number(v.impressions || 0);
    const plays = Number(v.plays || 0);
    const w5 = Number(v.watch_5s || 0);
    return {
      exampleId: v.example_id,
      impressions: imp,
      plays,
      watch5s: w5,
      ctrPct: imp > 0 ? Math.round((plays / imp) * 1000) / 10 : 0,
      hold5sPct: plays > 0 ? Math.round((w5 / plays) * 1000) / 10 : 0
    };
  });

  // 3. Construcción de 2-3 acciones concretas priorizadas
  const actions = [];

  if (Array.isArray(sh.uncoveredPeakSlots) && sh.uncoveredPeakSlots.length > 0 && Number(sh.coveragePct || 0) < 60) {
    const topSlots = sh.uncoveredPeakSlots
      .slice(0, 3)
      .map((s) => `${s.day} ${s.hour} (${s.messages} msjs)`)
      .join(', ');
    actions.push({
      area: 'Soporte y Turnos',
      finding: `Cobertura de agenda en ${sh.coveragePct}% (últimos ${days} días). Franjas pico sin asesora: ${topSlots}.`,
      recommendation: 'Mover o reforzar turnos en las mañanas/franjas descubiertas para no perder ventas en caliente.'
    });
  }

  if (deadTargets.length > 0) {
    const topDead = deadTargets[0];
    actions.push({
      area: 'Web / Fricción UX',
      finding: `El elemento "${topDead.selector}" en ${topDead.page} acumuló ${topDead.clicks} clics sin CTA claro.`,
      recommendation: `Revisar ${topDead.page} y convertir esa zona en botón accionable o mejorar el contraste del CTA principal.`
    });
  }

  if (videos.length >= 2) {
    const winner = videos[0];
    const weakest = videos[videos.length - 1];
    if (winner.ctrPct > weakest.ctrPct) {
      actions.push({
        area: 'Videos / Creativos',
        finding: `"${winner.exampleId}" lidera con ${winner.ctrPct}% CTR (${winner.plays}/${winner.impressions} plays) vs "${weakest.exampleId}" con ${weakest.ctrPct}%.`,
        recommendation: `Priorizar "${winner.exampleId}" como portada/anuncio principal y pausar o reeditar los primeros 3s de "${weakest.exampleId}".`
      });
    }
  }

  if (!isMetaCapiConfigured()) {
    actions.push({
      area: 'Tracking / Pauta',
      finding: 'Meta CAPI está listo en código pero aún faltan META_PIXEL_ID y META_CAPI_ACCESS_TOKEN en .env.',
      recommendation: 'Agregar ambas variables desde Meta Business Manager para enviar InitiateCheckout y Purchase sin pérdida por adblockers.'
    });
  }

  const summary = {
    days,
    generatedAt: new Date().toISOString(),
    supportCoveragePct: Number(sh.coveragePct || 0),
    incoming1to1Messages: Number(sh.totalIncomingMessages || 0),
    excludedGroupMessages: Number(sh.excludedGroupMessages || 0),
    uncoveredPeakSlots: (sh.uncoveredPeakSlots || []).slice(0, 5),
    topPages: (clickSummaryRows || []).map((r) => ({
      page: r.page_path,
      totalClicks: Number(r.total_clicks || 0),
      anonymousClicks: Number(r.anonymous_clicks || 0),
      buyPlanClicks: Number(r.buy_plan_clicks || 0)
    })),
    deadTargets,
    videos,
    metaCapiConfigured: isMetaCapiConfigured(),
    actions: actions.slice(0, 4)
  };

  return summary;
}

function formatCroReportForWhatsApp(report) {
  const lines = [
    `📈 *REPORTE SEMANAL CRO & MEJORA CONTINUA (${report.days}d)*`,
    '',
    `• *Soporte 1:1:* ${report.incoming1to1Messages.toLocaleString()} msjs · Cobertura agenda: *${report.supportCoveragePct}%*`,
    `• *Meta CAPI:* ${report.metaCapiConfigured ? '✅ Activo' : '⏳ Pendiente de variables en .env'}`,
    ''
  ];

  if (report.topPages && report.topPages.length > 0) {
    lines.push('*Top páginas (clics):*');
    report.topPages.slice(0, 4).forEach((p) => {
      const bp = p.buyPlanClicks > 0 ? ` · ${p.buyPlanClicks} comprar` : '';
      lines.push(`- ${p.page}: ${p.totalClicks.toLocaleString()}${bp}`);
    });
    lines.push('');
  }

  lines.push('*Acciones concretas recomendadas:*');
  report.actions.forEach((a, i) => {
    lines.push(`${i + 1}. *[${a.area}]* ${a.finding}`);
    lines.push(`   ↳ _Acción:_ ${a.recommendation}`);
  });

  return lines.join('\n');
}

let __croLastSentDate = null;
let __croCronStarted = false;
function startWeeklyCroCron(pool, getClient) {
  if (__croCronStarted) return;
  __croCronStarted = true;
  // Revisa cada 15 min: lunes 08:00-08:30 COT envia reporte una sola vez
  setInterval(async () => {
    try {
      const now = new Date();
      const bogotaStr = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Bogota',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        weekday: 'short',
        hour: '2-digit',
        hour12: false
      }).formatToParts(now);

      const parts = Object.fromEntries(bogotaStr.map((p) => [p.type, p.value]));
      const todayKey = `${parts.year}-${parts.month}-${parts.day}`;
      if (parts.weekday !== 'Mon') return;
      if (Number(parts.hour) !== 8) return;
      if (__croLastSentDate === todayKey) return;

      const client = typeof getClient === 'function' ? getClient() : null;
      if (!client || typeof client.sendMessage !== 'function') return;

      const report = await generateWeeklyCroReport(pool, { days: 7 });
      const msg = formatCroReportForWhatsApp(report);
      await client.sendMessage(CRO_TARGET_GROUP_ID, msg, { sendSeen: false });
      __croLastSentDate = todayKey;
      console.log(`[CRO Cron] ✅ Reporte semanal enviado (${todayKey})`);
    } catch (err) {
      console.warn('[CRO Cron] Error enviando reporte semanal:', err.message);
    }
  }, 15 * 60 * 1000);
}

module.exports = {
  generateWeeklyCroReport,
  formatCroReportForWhatsApp,
  startWeeklyCroCron
};
