/**
 * Rutas públicas de música (/api/music/*) y combo recomendado con caché (/api/public/recommended-combo).
 * Extraídas de index.js siguiendo el patrón Strangler Fig.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');

const ROOT_DIR = path.resolve(__dirname, '..');

function registerPublicCatalogAndMusicRoutes(app) {
async function resolveMusicLink(query) {
    let aiResult = null;
    try {
        const { callDeepSeek } = require('../aiService');
        const systemPrompt = 'Eres un asistente musical para iOS Shortcuts y Siri. El usuario te dará un comando de voz como "oye siri reproduce X" o "pon la canción Y". Extrae el título exacto de la canción, el artista y genera el término ideal de búsqueda para encontrar el video o audio oficial. Responde ÚNICAMENTE un objeto JSON válido con los campos: "song" (título de la canción), "artist" (nombre del artista), "searchTerm" (término de búsqueda limpio).';
        const rawContent = await callDeepSeek(query, systemPrompt, true);
        if (rawContent) {
            aiResult = typeof rawContent === 'object' ? rawContent : JSON.parse(rawContent.replace(/```json/g, '').replace(/```/g, '').trim());
        }
    } catch (aiErr) {
        console.warn("[Music API] ⚠️ Error en consulta de IA, continuando con búsqueda limpia:", aiErr.message);
    }

    const songTitle = aiResult?.song || query.replace(/^(oye\s+siri\s+)?reproduce\s+/i, '').trim();
    const artistName = aiResult?.artist || "";
    const searchTerm = aiResult?.searchTerm || `${songTitle} ${artistName}`.trim();

    let ytData = null;
    try {
        const ytUrl = 'https://www.youtube.com/results?search_query=' + encodeURIComponent(searchTerm);
        const ytRes = await fetch(ytUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8'
            }
        });
        const html = await ytRes.text();
        const match = html.match(/"videoId":"([a-zA-Z0-9_-]{11})"/);
        if (match && match[1]) {
            ytData = {
                videoId: match[1],
                url: `https://www.youtube.com/watch?v=${match[1]}`,
                musicUrl: `https://music.youtube.com/watch?v=${match[1]}`
            };
        }
    } catch (ytErr) {
        console.warn("[Music API] ⚠️ Error extrayendo link de YouTube:", ytErr.message);
    }

    const directUrl = ytData?.url || `https://www.youtube.com/results?search_query=${encodeURIComponent(searchTerm)}`;
    const musicUrl = ytData?.musicUrl || directUrl;
    const spotifyUrl = `https://open.spotify.com/search/${encodeURIComponent(searchTerm)}`;

    return {
        query,
        song: songTitle,
        artist: artistName,
        searchTerm,
        url: directUrl,
        musicUrl,
        spotifyUrl,
        youtubeVideoId: ytData?.videoId || null
    };
}

// 1. Endpoint JSON Completo (/api/music/search)
app.all('/api/music/search', express.json(), async (req, res) => {
    try {
        const query = req.query.q || req.query.query || req.body?.q || req.body?.query || req.body?.prompt || "";
        if (!query || !query.trim()) {
            return res.status(400).json({ success: false, message: "Proporciona el comando en el parámetro 'q' o 'query'." });
        }

        const data = await resolveMusicLink(query);

        if (req.query.format === 'text' || req.query.raw === 'true' || req.headers.accept?.includes('text/plain')) {
            res.setHeader('Content-Type', 'text/plain');
            return res.send(data.url);
        }

        return res.json({
            success: true,
            ...data,
            shortcutAction: "open_url",
            message: `Coincidencia encontrada para "${data.song}"${data.artist ? ' de ' + data.artist : ''}`
        });
    } catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
});

// 2. Endpoint Texto Plano (/api/music/link) -> Devuelve ÚNICAMENTE la URL en texto plano
app.all('/api/music/link', express.json(), async (req, res) => {
    try {
        const query = req.query.q || req.query.query || req.body?.q || req.body?.query || req.body?.prompt || "";
        if (!query || !query.trim()) {
            return res.status(400).send("Falta parámetro q");
        }
        const data = await resolveMusicLink(query);
        res.setHeader('Content-Type', 'text/plain');
        return res.send(data.url);
    } catch (error) {
        return res.status(500).send("Error procesando link");
    }
});

// 3. Endpoint Redirección HTTP 302 (/api/music/play) -> Redirecciona directamente a la URL
app.get('/api/music/play', async (req, res) => {
    try {
        const query = req.query.q || req.query.query || "";
        if (!query.trim()) {
            return res.status(400).send("Por favor proporciona el parámetro 'q'.");
        }
        const data = await resolveMusicLink(query);
        return res.redirect(302, data.url);
    } catch (err) {
        return res.status(500).send("Error procesando redirección.");
    }
});

const COMBO_CACHE_FILE = path.join(ROOT_DIR, 'recommended_combo.json');

async function updateRecommendedComboCache() {
    console.log('[COMBO CACHE] 🔄 Actualizando caché de combo recomendado...');
    try {
        const { fetchRawData } = require('../apiService');
        const rawData = await fetchRawData();

        const stockMap = {};
        rawData.forEach(row => {
            const streaming = (row.Streaming || '').trim();
            if (!streaming) return;

            const name = (row.Nombre || '').toLowerCase().trim();
            const wa = (row.whatsapp || '').trim();
            const isLibre = !wa && (name === 'libre' || name === '');

            if (isLibre) {
                stockMap[streaming] = (stockMap[streaming] || 0) + 1;
            }
        });

        // Sort platforms by count of free spots descending
        const sortedPlatforms = Object.entries(stockMap)
            .sort((a, b) => b[1] - a[1])
            .map(entry => entry[0]);

        const data = {
            success: true,
            sortedPlatforms,
            stockMap,
            updatedAt: new Date().toISOString()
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
        console.error("[Recommended Combo API Error]:", e);
        res.status(500).json({ error: e.message });
    }
});
}

module.exports = {
    registerPublicCatalogAndMusicRoutes
};
