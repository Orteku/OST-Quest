// Fragmentos de audio de la quest del día
//
// Archive.org (y a veces otras fuentes) falla o va muy lento a ratos. Para que la quest del día no
// dependa de ellos, una tarea programada (cron en wrangler.jsonc) prepara de antemano los fragmentos de
// las canciones de hoy y de mañana: los descarga, corta el tramo que suena (de startSeconds − 5 a
// startSeconds + 35) y lo guarda en KV hasta que acaba su quest. Los que no son MP3 (unos pocos .m4a,
// y algún .mp3 que por dentro es MP4)
// no se pueden cortar sin recodificar y se guardan enteros. Si Archive.org falla, lo reintenta en
// la siguiente pasada; si tras varios intentos sigue sin conseguirlo, avisa por correo.
//
// Solo se sirven a la web (comprobando el Referer) y solo los del día. Si falta un fragmento, el juego
// carga la canción original como siempre. El Quest Log no los usa.
//
// Cada fragmento se identifica por un hash de su URL y su startSeconds (clipKey, mismo cálculo en
// js/assets.js): si la pista cambia en la base, el hash ya no casa y el juego usa la original.

import { json } from '../lib/cors.js';
import { cutMp3 } from '../lib/mp3clip.js';

const SITE         = 'https://oestiquest.com';
const MARGIN_SECS  = 5;      // margen antes y después de los 30 s que suenan
const PLAY_SECS    = 30;
const MAX_PER_RUN  = 1;      // fragmentos por pasada: cortar uno cuesta ~5 ms de CPU y el plan gratuito da 10 ms
const NOTIFY_AFTER = 8;      // intentos fallidos antes de avisar
const NOTIFY_AFTER_TODAY = 3; // los de la quest de hoy ya se están jugando: aviso antes
const FETCH_TIMEOUT_MS = 25_000;
const DAY_MS = 86_400_000;
const ALLOWED_REFERERS = [
  'https://oestiquest.com/', 'https://www.oestiquest.com/',
  'http://localhost', 'http://127.0.0.1',
];

// Día de juego (cambia a las 03:00 UTC), como en routes/scores.js
function gameDay(offset = 0) {
  return new Date(Date.now() - 3 * 3_600_000 + offset * DAY_MS).toISOString().slice(0, 10);
}

// FNV-1a de 32 bits en hexadecimal: mismo cálculo que clipKey() en js/assets.js
export function clipKey(url, startSeconds) {
  const s = `${url}|${Number(startSeconds) || 0}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export const isCacheable = url => /^https:\/\//i.test(url);
const isMp3       = url => /\.mp3(\?|$)/i.test(url);
const MAX_WHOLE_BYTES = 24 * 1024 * 1024;   // los no MP3 van enteros: KV admite hasta 25 MiB por valor
const AUDIO_TYPES = { m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac' };

async function download(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r;
}

// Descarga una canción y se queda con el tramo que suena → { bytes, offset, type }. offset: segundo del
// fragmento en el que cae startSeconds. También la usa el modo desafío (routes/gauntlet.js)
export async function fetchClip(url, start) {
  let r = await download(url), type = null;
  if (isMp3(url)) {
    try {
      const cut = await cutMp3(r, Math.max(0, start - MARGIN_SECS), start + PLAY_SECS + MARGIN_SECS);
      return { bytes: cut.bytes, offset: Math.round((start - cut.clipStart) * 1000) / 1000, type: 'audio/mpeg' };
    } catch (e) {
      if (e?.message !== 'is_mp4') throw e;
      // Se llama .mp3 pero es un MP4: se vuelve a pedir y se guarda entero, como los .m4a
      type = 'audio/mp4';
      r = await download(url);
    }
  }
  if (Number(r.headers.get('Content-Length')) > MAX_WHOLE_BYTES) throw new Error('too_big');
  const bytes = await r.arrayBuffer();
  if (bytes.byteLength > MAX_WHOLE_BYTES) throw new Error('too_big');
  const ext = (url.match(/\.([a-z0-9]+)(\?|$)/i)?.[1] || '').toLowerCase();
  return { bytes, offset: start, type: type || AUDIO_TYPES[ext] || r.headers.get('Content-Type') || 'application/octet-stream' };
}

// Los fragmentos de un día caducan solos 6 h después de que acabe su quest (03:00 UTC del día siguiente)
const expiresAt = date => Math.floor((Date.parse(date + 'T03:00:00Z') + DAY_MS + 6 * 3_600_000) / 1000);

const idxKey   = date => `clipidx:${date}`;     // { hash: offset }   fragmentos listos del día
const stateKey = date => `clipstate:${date}`;   // { hash: { n, err, game, notified } }   fallos
const clipKV   = (date, hash) => `clip:${date}:${hash}`;

// ── Tarea programada ─────────────────────────────────────────────────────────

export async function prepareClips(env, db) {
  const dates = [gameDay(), gameDay(1)];
  const res = await fetch(`${SITE}/games.json?t=${Date.now()}`, { cf: { cacheTtl: 0 } });
  if (!res.ok) throw new Error('games.json ' + res.status);
  const games = await res.json();

  // Pistas que pueden sonar cada día: la de la respuesta y la que le toca a cada señuelo (la del modal)
  const wanted = [];
  for (const date of dates) {
    for (const g of games[date] || []) {
      for (const id of g.coverIds) wanted.push({ date, id, ti: (id === g.answerId ? g.trackIndex : g.decoyTracks?.[id]) || 0 });
    }
  }
  if (!wanted.length) return;

  const rows   = await db.getGameTracks([...new Set(wanted.map(w => w.id))]);
  const tracks = new Map(rows.map(r => [r.id, r.tracks || []]));

  const idx   = {}, state = {}, dirtyIdx = new Set(), dirtyState = new Set();
  for (const date of dates) {
    idx[date]   = (await env.CLIPS.get(idxKey(date), 'json'))   || {};
    state[date] = (await env.CLIPS.get(stateKey(date), 'json')) || {};
  }

  const pending = [];
  const seen = new Set();
  for (const w of wanted) {
    const tr = tracks.get(w.id)?.[w.ti] || tracks.get(w.id)?.[0];
    if (!tr?.mp3Url || !isCacheable(tr.mp3Url)) continue;
    const start = Number(tr.startSeconds) || 0;
    const hash  = clipKey(tr.mp3Url, start);
    if (idx[w.date][hash] !== undefined || seen.has(w.date + hash)) continue;
    seen.add(w.date + hash);
    pending.push({ ...w, url: tr.mp3Url, start, hash, title: tr.title || '' });
  }

  // Primero los que menos han fallado (para que uno que falla siempre no bloquee al resto) y, a igualdad, los de hoy
  const fails = p => state[p.date][p.hash]?.n || 0;
  pending.sort((a, b) => fails(a) - fails(b) || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  // Tras avisar, solo se reintenta una vez por hora: cada fallo gasta una escritura de KV (hay 1000 al día)
  const due = pending.filter(p => fails(p) < NOTIFY_AFTER || new Date().getUTCMinutes() < 5);

  for (const p of due.slice(0, MAX_PER_RUN)) {
    try {
      const { bytes, offset, type } = await fetchClip(p.url, p.start);
      await env.CLIPS.put(clipKV(p.date, p.hash), bytes, { expiration: expiresAt(p.date), metadata: { type } });
      idx[p.date][p.hash] = offset;
      dirtyIdx.add(p.date);
      if (state[p.date][p.hash]) { delete state[p.date][p.hash]; dirtyState.add(p.date); }
    } catch (e) {
      const s = state[p.date][p.hash] ||= { n: 0, game: p.id, title: p.title, url: p.url };
      s.n++;
      s.err = String(e?.message || e).slice(0, 200);
      dirtyState.add(p.date);
      console.warn('clip failed', p.date, p.id, p.url, s.err);
    }
  }

  // Aviso por correo, una vez por canción
  const toNotify = [];
  for (const date of dates) {
    for (const s of Object.values(state[date])) {
      if (!s.notified && (s.n >= NOTIFY_AFTER || (date === dates[0] && s.n >= NOTIFY_AFTER_TODAY))) {
        toNotify.push({ date, s });
      }
    }
  }
  if (toNotify.length) {
    try {
      await sendClipAlert(env, toNotify.map(({ date, s }) => ({ date, ...s })));
      for (const { date, s } of toNotify) { s.notified = true; dirtyState.add(date); }
    } catch (e) {
      console.error('clip alert failed', e);   // se reintenta en la siguiente pasada
    }
  }

  for (const date of dirtyIdx)   await env.CLIPS.put(idxKey(date),   JSON.stringify(idx[date]),   { expiration: expiresAt(date) });
  for (const date of dirtyState) await env.CLIPS.put(stateKey(date), JSON.stringify(state[date]), { expiration: expiresAt(date) });
}

async function sendClipAlert(env, items) {
  if (!env.ALERT_EMAIL || !env.RESEND_API_KEY) return;
  const esc  = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const rows = items.map(i =>
    `<li><b>${esc(i.date)}</b> · juego ${esc(i.game)}${i.title ? ` · ${esc(i.title)}` : ''}<br>` +
    `<a href="${esc(i.url)}">${esc(i.url)}</a><br><span style="color:#888">${i.n} intento(s) · ${esc(i.err)}</span></li>`
  ).join('');
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from:    'Oesti Quest <noreply@oestiquest.com>',
      to:      [env.ALERT_EMAIL],
      subject: `⚠️ Oesti Quest: ${items.length} canción(es) sin preparar`,
      html: `<div style="font-family:sans-serif;max-width:600px">
        <p>No se han podido preparar estos fragmentos. Se seguirá intentando; si no se
        consigue, el juego cargará la canción original.</p><ul>${rows}</ul></div>`,
    }),
  });
  if (!res.ok) throw new Error('resend ' + res.status);
}

// ── Peticiones del juego ─────────────────────────────────────────────────────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// El de hoy y, durante el cambio de día, el de ayer (quien empezó la quest antes de las 03:00 UTC)
const servableDate = date => DATE_RE.test(date) && [gameDay(), gameDay(-1)].includes(date);

// GET /clips/:date → { clips: { hash: offset } }
export async function handleGetClipIndex(request, env, date) {
  if (!servableDate(date)) return json({ clips: {} }, 200, request);
  const clips = (await env.CLIPS.get(idxKey(date), { type: 'json', cacheTtl: 300 })) || {};
  const res = json({ clips }, 200, request);
  res.headers.set('Cache-Control', 'public, max-age=300');
  return res;
}

// GET /clip/:date/:hash/:nombre → el fragmento (solo desde la web). El nombre (boss1.mp3, npc2.m4a…) solo
// es lo que se ve en la pestaña de red; también vale la forma antigua /clip/:date/:hash.mp3
export async function handleGetClip(request, env, date, hash, filename = null) {
  const referer = request.headers.get('Referer') || '';
  if (!ALLOWED_REFERERS.some(r => referer.startsWith(r))) return new Response('Forbidden', { status: 403 });
  if (!servableDate(date)) return new Response('Not found', { status: 404 });

  const { value: data, metadata } = await env.CLIPS.getWithMetadata(clipKV(date, hash), { type: 'arrayBuffer', cacheTtl: 3600 });
  if (!data) return new Response('Not found', { status: 404 });

  const headers = {
    'Content-Type':  metadata?.type || 'audio/mpeg',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
    'Content-Disposition': filename ? `inline; filename="${filename}"` : 'inline',
    'X-Content-Type-Options': 'nosniff',
  };
  // El <audio> pide trozos con Range
  const m = (request.headers.get('Range') || '').match(/^bytes=(\d*)-(\d*)$/);
  const size = data.byteLength;
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : size - Number(m[2]);
    let end   = m[1] && m[2] ? Number(m[2]) : size - 1;
    start = Math.max(0, start); end = Math.min(end, size - 1);
    if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    return new Response(data.slice(start, end + 1), {
      status: 206,
      headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) },
    });
  }
  return new Response(data, { headers: { ...headers, 'Content-Length': String(size) } });
}
