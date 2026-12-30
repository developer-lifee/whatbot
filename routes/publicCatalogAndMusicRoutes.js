/**
 * Rutas públicas de catálogo (combo recomendado con caché).
 * Se retiraron los endpoints obsoletos del atajo personal de Siri (/api/music/*).
 * Extraído de index.js siguiendo el patrón Strangler Fig.
 */
const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');

function registerPublicCatalogAndMusicRoutes(app) {
    const COMBO_CACHE_FILE = path.join(ROOT_DIR, 'recommended_combo.json');

    async function updateRecommendedComboCache() {
        console.log('[COMBO CACHE] 🔄 Actualizando caché de combo recomendado...');
        try {
            const { fetchRawData } = require('../apiService');
            const rawData = await fetchRawData();

            const stockMap = {};
            const priceMap = {};

            for (const row of rawData) {
                const plat = (row.Streaming || '').trim().toUpperCase();
                if (!plat || plat.includes('DEMO')) continue;
                const name = (row.Nombre || '').trim().toLowerCase();
                const isFree = !name || name === 'libre' || name === 'disponible' || name === 'vacio' || name === 'vacío';

                if (!stockMap[plat]) stockMap[plat] = 0;
                if (isFree) stockMap[plat]++;

                if (!priceMap[plat] && row.valor) {
                    const num = Number(String(row.valor).replace(/[^\d]/g, ''));
                    if (num >= 5000 && num <= 200000) priceMap[plat] = num;
                }
            }

            const candidates = Object.entries(stockMap)
                .filter(([, freeCount]) => freeCount >= 2)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 3)
                .map(([name, freeSlots]) => ({
                    name,
                    freeSlots,
                    price: priceMap[name] || null
                }));

            const data = {
                updatedAt: new Date().toISOString(),
                combo: candidates
            };

            fs.writeFileSync(COMBO_CACHE_FILE, JSON.stringify(data, null, 2));
            console.log('[COMBO CACHE] ✅ Caché de combo recomendado actualizada con éxito.');
            return data;
        } catch (e) {
            console.error('[COMBO CACHE] ❌ Error actualizando caché:', e.message);
            return null;
        }
    }

    // Programar actualización cada hora
    setInterval(() => {
        updateRecommendedComboCache().catch(console.error);
    }, 60 * 60 * 1000);

    // Ejecutar una vez al arrancar de forma asíncrona
    setTimeout(() => {
        updateRecommendedComboCache().catch(console.error);
    }, 10000);

    app.get('/api/public/recommended-combo', async (req, res) => {
        try {
            if (fs.existsSync(COMBO_CACHE_FILE)) {
                const cached = JSON.parse(fs.readFileSync(COMBO_CACHE_FILE, 'utf8'));
                // Si la caché tiene más de 1 hora, disparar actualización silenciosa en segundo plano
                const ageMs = Date.now() - new Date(cached.updatedAt).getTime();
                if (ageMs > 60 * 60 * 1000) {
                    updateRecommendedComboCache().catch(console.error);
                }
                return res.json(cached);
            }

            // Fallback si no existe la caché
            const data = await updateRecommendedComboCache();
            if (data) {
                return res.json(data);
            }
            res.status(500).json({ error: 'No se pudo generar el combo' });
        } catch (e) {
            console.error('[Recommended Combo API Error]:', e);
            res.status(500).json({ error: e.message });
        }
    });
}

module.exports = {
    registerPublicCatalogAndMusicRoutes
};
