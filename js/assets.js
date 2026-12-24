// OST Quest - Asset loader

async function getGameAssets(gameEntry, trackIndex) {
  // Si la pista ya no existe (borrada después de generar la quest), la primera
  const track = gameEntry.tracks[trackIndex || 0] || gameEntry.tracks[0];
  return {
    dlc:          track.dlc       || null,   // canción de un DLC: su nombre sale en los modales
    dlcCover:     track.dlc_cover || null,   // y su portada sustituye a la del juego
    audioUrl:     track.mp3Url || track.url || null,
    title:        track.title        || null,
    startSeconds: track.startSeconds || 0,
  };
}

// Assets de las cuatro portadas de un grupo, cada una con la pista que le toca
function getGroupAssets(g) {
  return Promise.all(g.covers.map(cv =>
    getGameAssets(cv, cv.id === g.answer.id ? g.trackIndex : g.decoyTracks?.[cv.id])
  ));
}

// ─── Fragmentos de la quest del día ──────────────────────────────────────────
// El worker guarda de antemano el tramo que suena de las canciones del día (auth/src/routes/clips.js),
// para no depender de que Archive.org u otra fuente responda en ese momento.
// Si un fragmento no está listo o falla, se usa la canción original (fallbackUrl).

// FNV-1a de 32 bits: mismo cálculo que clipKey() en auth/src/routes/clips.js
function clipKey(url, startSeconds) {
  const s = `${url}|${Number(startSeconds) || 0}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// Cambia el audio de los assets de `groups` por los fragmentos disponibles de `dateStr`.
// No espera más de 2 s: si el worker tarda, se juega con las canciones originales.
async function applyDailyClips(dateStr, groups) {
  if (typeof AUTH_URL === 'undefined') return;
  let clips;
  try {
    const res = await fetch(`${AUTH_URL}/clips/${dateStr}`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return;
    clips = (await res.json()).clips || {};
  } catch { return; }
  // Nombre de archivo que se ve en la pestaña de red: boss1-3 para la canción de cada columna y npc1… para
  // las demás portadas (el worker solo mira el hash; el nombre es decorativo)
  let npc = 0;
  groups.forEach((g, gi) => {
    (g.assets || []).forEach((asset, ci) => {
      if (!asset?.audioUrl) return;
      const hash   = clipKey(asset.audioUrl, asset.startSeconds);
      const offset = clips[hash];
      if (offset === undefined) return;
      const name = g.covers[ci] === g.answer ? `boss${gi + 1}` : `npc${++npc}`;
      const ext  = (asset.audioUrl.match(/\.([a-z0-9]{2,4})(\?|$)/i)?.[1] || 'mp3').toLowerCase();
      asset.fallbackUrl   = asset.audioUrl;
      asset.fallbackStart = asset.startSeconds;
      asset.audioUrl      = `${AUTH_URL}/clip/${dateStr}/${hash}/${name}.${ext}`;
      asset.startSeconds  = offset;
    });
  });
}

// Tras un error con el fragmento: el asset pasa a usar la canción original. true si había a qué volver
function useClipFallback(asset) {
  if (!asset?.fallbackUrl) return false;
  asset.audioUrl     = asset.fallbackUrl;
  asset.startSeconds = asset.fallbackStart;
  delete asset.fallbackUrl;
  delete asset.fallbackStart;
  return true;
}
