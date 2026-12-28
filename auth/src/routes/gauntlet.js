// Audio del modo desafío (gauntlet.html), en pruebas: solo cuentas con rol GM.
//
// El navegador elige las canciones de las rondas que vienen y pide aquí cada fragmento por juego y hash
// (clipKey de URL + startSeconds). Nunca se acepta una URL del cliente: la pista se busca en la base.
// El fragmento se corta al momento y una parte se guarda unos días en KV: así hay una
// reserva que sale al instante y sirve de respaldo si Archive.org falla.
//
// La run y los puntos los lleva por ahora el navegador. Antes de abrirlo a todos con ranking tendrá que
// llevarlos el worker: con esta versión, quien mire el código sabe la respuesta.

import { corsHeaders, json } from '../lib/cors.js';
import { requireAuth } from './user.js';
import { clipKey, fetchClip, isCacheable } from './clips.js';

const PREFIX   = 'gauntlet:';
const KEEP_SECS = 7 * 86_400;
// KV gratuito: 1 GB y 1000 escrituras al día, compartidos con los fragmentos de la quest. Solo se guarda una de
// cada 4 canciones, siempre las mismas (según su hash): como mucho unas 290 de 1,1 MB, y con eso basta de reserva
const KEEP_ONE_IN = 4;
const isKept = hash => parseInt(hash, 16) % KEEP_ONE_IN === 0;

async function requireGmSession(request, env, db) {
  const [payload, err] = await requireAuth(request, env);
  if (err) return err;
  const user = await db.getUserById(payload.sub);
  return user?.is_gm === true ? null : json({ error: 'not_gm' }, 403, request);
}

// GET /gauntlet/ready → { clips: [hash] }  fragmentos ya guardados (como mucho 1000)
export async function handleGauntletReady(request, env, db) {
  const err = await requireGmSession(request, env, db);
  if (err) return err;
  const { keys } = await env.CLIPS.list({ prefix: PREFIX });
  return json({ clips: keys.map(k => k.name.slice(PREFIX.length)) }, 200, request);
}

// GET /gauntlet/clip/:juego/:hash → el fragmento; X-Clip-Offset dice en qué segundo empieza a sonar
export async function handleGauntletClip(request, env, ctx, db, gameId, hash) {
  const err = await requireGmSession(request, env, db);
  if (err) return err;

  const key = PREFIX + hash;
  const { value, metadata } = await env.CLIPS.getWithMetadata(key, { type: 'arrayBuffer' });
  if (value) return clipResponse(request, value, metadata);

  const [row] = await db.getGameTracks([gameId]);
  const track = row?.tracks?.find(tr => tr.mp3Url && isCacheable(tr.mp3Url) && clipKey(tr.mp3Url, tr.startSeconds) === hash);
  if (!track) return json({ error: 'unknown_track' }, 404, request);

  let clip;
  try {
    clip = await fetchClip(track.mp3Url, Number(track.startSeconds) || 0);
  } catch (e) {
    console.warn('gauntlet clip failed', gameId, track.mp3Url, e?.message);
    return json({ error: 'clip_failed' }, 502, request);
  }
  const meta = { type: clip.type, offset: clip.offset };
  // Si KV no acepta más escrituras hoy, el fragmento se sirve igual
  if (isKept(hash)) ctx.waitUntil(env.CLIPS.put(key, clip.bytes, { expirationTtl: KEEP_SECS, metadata: meta })
    .catch(e => console.warn('gauntlet clip not stored', e?.message)));
  return clipResponse(request, clip.bytes, meta);
}

function clipResponse(request, bytes, meta) {
  const headers = new Headers(corsHeaders(request));
  headers.set('Content-Type', meta?.type || 'audio/mpeg');
  headers.set('X-Clip-Offset', String(meta?.offset ?? 0));
  headers.set('Access-Control-Expose-Headers', 'X-Clip-Offset');
  headers.set('Cache-Control', 'no-store');
  return new Response(bytes, { headers });
}
