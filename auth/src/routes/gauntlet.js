// Modo desafío (gauntlet.html), en pruebas: solo cuentas con rol GM.
//
// La run la lleva este worker: elige las canciones, sabe la respuesta, cuenta los puntos y la guarda en gauntlet_runs
// después de cada paso, así que si al jugador se le cierra la página puede seguirla. El navegador solo sabe qué cuatro
// portadas salen en cada ronda y pide el audio por número de ronda; la respuesta la recibe al contestar.
//
// Las rondas se preparan por delante (GT.ahead). El fragmento de cada canción se corta al momento y una parte se guarda
// unos días en KV: así hay una reserva que sale al instante y sirve de respaldo si Archive.org falla.
//
// Las reglas (puntos, barra, cofres) están en js/gauntlet-rules.js, compartidas con el navegador.

import { corsHeaders, json } from '../lib/cors.js';
import { requireAuth } from './user.js';
import { clipKey, fetchClip, isCacheable } from './clips.js';
import { gameDay, syncTickets } from '../lib/tickets.js';
import { GT, newScore, decayStyle, scoreAnswer, chestOptions, takeChest } from '../../../js/gauntlet-rules.js';
import { WEIGHTS, effectiveTags, weightedPickN, pickDecoyTracks, seededShuffle } from '../../../js/algorithm.js';

const SITE      = 'https://oestiquest.com';
const PREFIX    = 'gauntlet:';
const KEEP_SECS = 7 * 86_400;
// KV gratuito: 1 GB y 1000 escrituras al día, compartidos con los fragmentos de la quest. Solo se guarda una de
// cada 4 canciones, siempre las mismas (según su hash): como mucho unas 290 de 1,1 MB, y con eso basta de reserva
const KEEP_ONE_IN = 4;
const isKept = hash => parseInt(hash, 16) % KEEP_ONE_IN === 0;

const HEARD_MAX   = 300;    // canciones oídas hace poco que se evitan
const MAX_BAD     = 5;      // por run: canciones que el navegador puede cambiar porque no consigue reproducirlas
const LAG_SECS    = 1.5;    // lo que puede discrepar el tiempo que dice el navegador del que ve el worker
const RESUME_SECS = 10;     // al volver a una run a medias, lo máximo que cuenta de la canción que ya había empezado

// ─── Elección de canciones ────────────────────────────────────────────────────

// gauntlet-pool.json lo genera update.js. Se guarda en memoria un rato: leerlo cuesta CPU y el plan gratuito da 10 ms
let _pool = null, _poolAt = 0;
async function loadPool() {
  if (_pool && Date.now() - _poolAt < 10 * 60_000) return _pool;
  const res = await fetch(`${SITE}/gauntlet-pool.json`, { cf: { cacheTtl: 300 } });
  if (!res.ok) { if (_pool) return _pool; throw new Error('gauntlet-pool.json ' + res.status); }
  _pool = await res.json(); _poolAt = Date.now();
  return _pool;
}

// Juegos de las quests de hoy y mañana: no salen como respuesta
async function questGames() {
  try {
    const res   = await fetch(`${SITE}/games.json`, { cf: { cacheTtl: 300 } });
    const games = await res.json();
    return [...new Set([gameDay(), gameDay(1)].flatMap(d => games[d] || []).flatMap(g => g.coverIds))];
  } catch (e) { console.warn('gauntlet games.json', e?.message); return []; }
}

async function readyHashes(env) {
  const { keys } = await env.CLIPS.list({ prefix: PREFIX });
  return new Set(keys.map(k => k.name.slice(PREFIX.length)));
}

const pickRandom = arr => arr[Math.floor(Math.random() * arr.length)];

// Probabilidad (0-1) de aceptar un juego de esa popularidad en esa ronda
function popChance(pop, round) {
  const f = GT.fade[pop];
  return f ? Math.min(1, Math.max(0, (f.to - round) / (f.to - f.from))) : 1;
}

// → { game, ti, h } de un juego que no haya sido respuesta en esta run. ready: hashes de la reserva, para elegir solo de ahí
function pickSong(pool, st, round, ready = null) {
  const minPop = GT.easy.find(e => round <= e.until)?.pop ?? 0;
  const used = new Set([...st.used, ...st.blocked]), tried = new Set(st.tried), heard = new Set(st.heard);
  const free = g => g.pop >= minPop && popChance(g.pop, round) > 0 && !used.has(g.id);
  if (ready) {
    const songs = pool.filter(free).flatMap(game => game.tracks.flatMap((tr, ti) => ready.has(tr.h) && !tried.has(tr.h) ? [{ game, ti, h: tr.h }] : []));
    const song  = pickRandom(songs.filter(s => !heard.has(s.h))) || pickRandom(songs);
    if (song) return song;
  }
  const usable = g => g.tracks.some(tr => tr.h);
  let games = pool.filter(g => free(g) && usable(g));
  if (!games.length) { st.used = []; games = pool.filter(g => popChance(g.pop, round) > 0 && usable(g)); }
  let song;
  for (let i = 0; i < 20; i++) {
    const game = pickRandom(games);
    if (Math.random() >= popChance(game.pop, round)) { i--; continue; }
    const ti = pickRandom(game.tracks.map((_, n) => n).filter(n => game.tracks[n].h));
    song = { game, ti, h: game.tracks[ti].h };
    if (!heard.has(song.h) && !tried.has(song.h)) break;
  }
  return song;
}

// Mismos señuelos que la quest del día: popularidad parecida y uno de cada tres grupos en modo estricto.
// → [[juego, pista]]: la pista decide la portada, si es de un DLC
function pickCovers(pool, { game, ti }, round) {
  const tags    = effectiveTags(game, game.tracks[ti]);
  const weights = round > GT.easyUntil && Math.random() < 1 / 3 ? WEIGHTS.strict : WEIGHTS.normal;
  const near    = pool.filter(g => g.id !== game.id && Math.abs(g.pop - game.pop) <= 1);
  const decoys  = weightedPickN(near, game, tags, weights, Math.random, 3);
  const picked  = pickDecoyTracks(decoys, game.tracks[ti], Math.random);
  return seededShuffle([game, ...decoys], Math.random).map(g => [g.id, g === game ? ti : picked[g.id] || 0]);
}

// Prepara la ronda n en st.slots. Si ya había canción (no ha cargado), la cambia
function fillSlot(pool, st, n, ready) {
  const old = st.slots[n];
  if (old) {
    st.swapped++;
    st.tried.push(old.h);
    st.used = st.used.filter(id => id !== old.id);   // el juego puede volver a salir con otra canción
  }
  const song = pickSong(pool, st, n, ready);
  st.used.push(song.game.id);
  // v: número de canción, distinto en toda la run, para no servir el audio de una con las portadas de otra.
  // (100: runs empezadas antes de que lo fuera)
  st.v = (st.v ?? 100) + 1;
  return st.slots[n] = { id: song.game.id, ti: song.ti, h: song.h, v: st.v, tries: (old?.tries || 0) + 1, covers: pickCovers(pool, song, n) };
}

// ─── Run guardada ─────────────────────────────────────────────────────────────

// Última versión vista de cada run: ahorra una lectura por paso. Si está anticuada, el guardado falla y se vuelve a leer
const _seen = new Map();

// Lee la run, le aplica change(estado, fila) y la guarda. change devuelve { body, status?, save?, end? } y puede repetirse
// si otra petición la ha cambiado mientras tanto
async function withRun(request, env, db, change) {
  const [payload, err] = await requireAuth(request, env);
  if (err) return err;
  let body;
  try { body = await request.json(); } catch { return json({ error: 'invalid_json' }, 400, request); }
  const id = String(body?.run || '');
  if (!/^[0-9a-f-]{36}$/.test(id)) return json({ error: 'unknown_run' }, 404, request);

  for (let attempt = 0; attempt < 8; attempt++) {
    const cached = attempt === 0 && _seen.get(id);
    const row = cached || await db.getGauntletRun(id);
    if (!row || row.user_id !== payload.sub) return json({ error: 'unknown_run' }, 404, request);
    const st  = structuredClone(row.state || {});
    const out = await change(st, body, row);
    if (out.save === false) {
      if (cached) continue;   // antes de contestar sin guardar, se comprueba con la de verdad
      return json(out.body, out.status || 200, request);
    }
    const patch = { ...columns(st), state: out.end ? { last: st.last } : st, rev: row.rev + 1,
      ...(out.end && { finished_at: new Date().toISOString(), ended_by: out.end }) };
    if (await db.saveGauntletRun(id, row.rev, patch)) {
      if (_seen.size > 200) _seen.clear();
      if (out.end) _seen.delete(id); else _seen.set(id, { ...row, ...patch });
      return json(out.body, 200, request);
    }
    _seen.delete(id);
    if (attempt) await new Promise(r => setTimeout(r, Math.random() * 80 * attempt));
  }
  return json({ error: 'busy' }, 503, request);
}

const columns = st => ({
  points: st.score.points, rounds: st.rounds, hits: st.score.hits, best_streak: st.score.bestStreak, max_rank: st.score.maxRank,
  mult_sum: st.score.multSum, time_ms: st.score.timeMs, swords: st.score.chosen.sword, shields: st.score.chosen.shield,
  chest_points: st.score.chosen.points, songs: st.songs,
});

// Lo que puede saber el navegador. round: rondas contestadas
const publicRun = (id, st) => ({ id, round: st.done, swapped: st.swapped, chest: st.chest, score: st.score });
const stop = (error, status) => ({ save: false, status, body: { error } });

// GET /gauntlet/run → { run }  la que esté a medias, o null
export async function handleGauntletRun(request, env, db) {
  const [payload, err] = await requireAuth(request, env);
  if (err) return err;
  const row = await db.getActiveGauntletRun(payload.sub);
  return json({ run: row?.state?.score ? { ...publicRun(row.id, row.state), rounds: row.rounds } : null }, 200, request);
}

// POST /gauntlet/start  { real } → { run, tickets }
// Mientras esté en pruebas, los GM no gastan ticket salvo con real: true (gauntlet?tickets)
export async function handleGauntletStart(request, env, db) {
  const [payload, err] = await requireAuth(request, env);
  if (err) return err;
  const user = await db.getUserById(payload.sub);
  if (user?.is_gm !== true) return json({ error: 'not_gm' }, 403, request);
  const body = await request.json().catch(() => ({}));

  // Todo lo que puede fallar, antes de gastar el ticket
  const [pool, blocked, ready, heard] = await Promise.all([loadPool(), questGames(), readyHashes(env), db.getHeardSongs(user.id, HEARD_MAX)]);
  const st = { v: 0, score: newScore(), done: 0, rounds: 0, swapped: 0, bad: 0, chest: null, playAt: null, spent: 0, heardRound: 0, at: Date.now(),
    used: [], tried: [], songs: [], blocked, heard, slots: {}, last: null };
  for (let n = 1; n <= GT.fromReserve; n++) fillSlot(pool, st, n, ready);

  const id = await db.startGauntletRun(user.id, gameDay(), body?.real !== true);
  if (!id) return json({ error: 'no_tickets', tickets: 0 }, 402, request);
  if (!await db.saveGauntletRun(id, 0, { state: st, rev: 1 })) return json({ error: 'busy' }, 503, request);
  return json({ run: publicRun(id, st), tickets: await syncTickets(db, user) }, 200, request);
}

// POST /gauntlet/resume  { run } → { run }
// La canción que estuviera sonando se queda, con lo ya escuchado en cuenta: si no, recargar daría tiempo gratis
export const handleGauntletResume = (request, env, db) => withRun(request, env, db, (st, body) => {
  if (!st.score) return stop('finished', 409);
  if (st.playAt) {
    const secs = Math.min(RESUME_SECS, (Date.now() - st.playAt) / 1000);
    decayStyle(st.score, secs);
    st.spent += secs;
    st.playAt = null;
  }
  return { body: { run: publicRun(body.run, st) } };
});

// POST /gauntlet/round  { run, round, bad? } → { v, covers }   prepara una ronda. bad: versión que no se ha podido reproducir
export async function handleGauntletRound(request, env, db) {
  const pool = await loadPool();
  let ready;
  return withRun(request, env, db, async (st, { round, bad }) => {
    if (!st.score) return stop('finished', 409);
    if (!Number.isInteger(round) || round <= st.done || round > st.done + GT.ahead + 1) return stop('invalid_round', 409);
    const old = st.slots[round];
    const unplayable = old && bad === old.v && st.heardRound !== round && st.bad < MAX_BAD;
    if (old && !old.failed && !unplayable) return { save: false, body: { v: old.v, covers: old.covers } };
    if (unplayable && !old.failed) st.bad++;
    // Si las fuentes fallan, se tira de la reserva
    if (old?.tries >= 2) ready ??= await readyHashes(env);
    const slot = fillSlot(pool, st, round, ready);
    return { body: { v: slot.v, covers: slot.covers } };
  });
}

// POST /gauntlet/swap  { run, round, v, from, fromV } → { ok }   la siguiente canción tarda en descargarse: se cambia de ronda
// con otra posterior que el navegador ya tiene. Con v y fromV, si la petición se repite no se deshace el cambio
export const handleGauntletSwap = (request, env, db) => withRun(request, env, db, (st, { round, v, from, fromV }) => {
  if (!st.score) return stop('finished', 409);
  const a = st.slots[round], b = st.slots[from];
  if (round !== st.done + 1 || from === round || !a || !b) return stop('invalid_round', 409);
  if (a.v === fromV && b.v === v) return { save: false, body: { ok: true } };
  if (a.v !== v || b.v !== fromV || st.heardRound === round) return stop('invalid_round', 409);
  st.slots[round] = b;
  st.slots[from]  = a;
  return { body: { ok: true } };
});

// GET /gauntlet/clip/:run/:ronda/:versión → el fragmento; X-Clip-Offset dice en qué segundo empieza a sonar
export async function handleGauntletClip(request, env, ctx, db, runId, round, v) {
  const [payload, err] = await requireAuth(request, env);
  if (err) return err;
  // Por versión y no por ronda: la canción puede haber cambiado de ronda (swap)
  const byV  = st => [st?.slots?.[round], ...Object.values(st?.slots || {})].find(s => s?.v === v);
  const find = row => row?.user_id === payload.sub ? byV(row.state) : null;
  const slot = find(_seen.get(runId)) || find(await db.getGauntletRun(runId));
  if (!slot) return json({ error: 'unknown_round' }, 404, request);

  const key = PREFIX + slot.h;
  const { value, metadata } = await env.CLIPS.getWithMetadata(key, { type: 'arrayBuffer' });
  if (value) return clipResponse(request, value, metadata);

  let clip;
  try {
    const [row] = await db.getGameTracks([slot.id]);
    const track = row?.tracks?.find(tr => tr.mp3Url && isCacheable(tr.mp3Url) && clipKey(tr.mp3Url, tr.startSeconds) === slot.h);
    if (!track) throw new Error('unknown_track');
    clip = await fetchClip(track.mp3Url, Number(track.startSeconds) || 0);
  } catch (e) {
    console.warn('gauntlet clip failed', slot.id, slot.h, e?.message);
    // Queda marcada: al volver a pedir la ronda saldrá otra canción
    const mark = new Request(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify({ run: runId }) });
    await withRun(mark, env, db, st => {
      const slot = byV(st);
      if (!slot) return { save: false, body: {} };
      slot.failed = true;
      return { body: {} };
    });
    return json({ error: 'clip_failed' }, 502, request);
  }
  const meta = { type: clip.type, offset: clip.offset };
  // Si KV no acepta más escrituras hoy, el fragmento se sirve igual
  if (isKept(slot.h)) ctx.waitUntil(env.CLIPS.put(key, clip.bytes, { expirationTtl: KEEP_SECS, metadata: meta })
    .catch(e => console.warn('gauntlet clip not stored', e?.message)));
  return clipResponse(request, clip.bytes, meta);
}

// POST /gauntlet/play  { run, round }   la canción ha empezado a sonar: desde aquí cuenta el tiempo
export const handleGauntletPlay = (request, env, db) => withRun(request, env, db, (st, { round }) => {
  if (!st.score) return stop('finished', 409);
  if (round !== st.done + 1 || !st.slots[round] || st.chest) return stop('invalid_round', 409);
  if (st.playAt) return { save: false, body: { ok: true } };
  st.playAt = Date.now();
  st.heardRound = st.rounds = round;
  return { body: { ok: true } };
});

// POST /gauntlet/answer  { run, round, pick, secs } → { answer: [juego, pista], result, run, over }
export const handleGauntletAnswer = (request, env, db) => withRun(request, env, db, (st, { run, round, pick, secs }) => {
  if (st.last?.round === round && st.last.answer) return { save: false, body: st.last };   // repetida: la respuesta se perdió por el camino
  if (!st.score) return stop('finished', 409);
  const slot = st.slots[round];
  if (round !== st.done + 1 || !slot || st.chest || !slot.covers.some(([id]) => id === pick)) return stop('invalid_round', 409);

  // El tiempo lo dice el navegador (la red no debe perjudicar), pero no puede ser mucho menor que el que ve el worker
  const now  = Date.now();
  const said = Number.isFinite(secs) && secs >= 0 ? secs : null;
  const time = st.playAt ? Math.max(said ?? 0, (now - st.playAt) / 1000 - LAG_SECS) : said;
  decayStyle(st.score, time ?? Math.max(0, (now - st.at) / 1000 - 10));   // sin aviso de que sonara, la barra baja igual

  const result = scoreAnswer(st.score, pick === slot.id, time === null ? null : time + st.spent);
  Object.assign(st, { done: round, rounds: round, playAt: null, spent: 0, at: now, chest: result.chest || null });
  st.songs.push(slot.h);
  delete st.slots[round];
  const over = st.score.lives <= 0;
  st.last = { round, answer: [slot.id, slot.ti], result, run: publicRun(run, st), over };
  return { body: st.last, end: over && 'lives' };
});

// POST /gauntlet/chest  { run, round, option }
export const handleGauntletChest = (request, env, db) => withRun(request, env, db, (st, { run, round, option }) => {
  if (!st.score) return stop('finished', 409);
  if (round !== st.done) return stop('invalid_round', 409);
  if (!st.chest) return { save: false, body: { run: publicRun(run, st) } };   // ya elegido
  if (!chestOptions(st.score).includes(option)) return stop('invalid_option', 400);
  takeChest(st.score, option);
  st.chest = null;
  st.at = Date.now();
  return { body: { run: publicRun(run, st) } };
});

// POST /gauntlet/quit  { run } → { run, answer }   answer: la de la ronda que se deja sin contestar.
// Si no llegó a sonar ninguna canción, la run se anula y se devuelve el ticket: { cancelled, tickets }
export async function handleGauntletQuit(request, env, db) {
  const res = await withRun(request.clone(), env, db, (st, { run }) => {
    if (!st.score) return st.last?.quit ? { save: false, body: st.last } : stop('finished', 409);
    if (!st.rounds) return stop('not_started', 410);
    const slot = st.heardRound > st.done && st.slots[st.heardRound];
    if (slot) st.songs.push(slot.h);
    st.last = { quit: true, run: publicRun(run, st), answer: slot ? [slot.id, slot.ti] : null };
    return { body: st.last, end: 'quit' };
  });
  if (res.status !== 410) return res;
  const [payload] = await requireAuth(request, env);
  const { run } = await request.json();
  await db.cancelGauntletRun(payload.sub, run);
  _seen.delete(run);
  return json({ cancelled: true, tickets: await syncTickets(db, await db.getUserById(payload.sub)) }, 200, request);
}

function clipResponse(request, bytes, meta) {
  const headers = new Headers(corsHeaders(request));
  headers.set('Content-Type', meta?.type || 'audio/mpeg');
  headers.set('X-Clip-Offset', String(meta?.offset ?? 0));
  headers.set('Access-Control-Expose-Headers', 'X-Clip-Offset');
  headers.set('Cache-Control', 'no-store');
  return new Response(bytes, { headers });
}
