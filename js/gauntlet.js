// Oesti Quest — Modo desafío (gauntlet.html). En pruebas: solo rol GM, y no se guarda nada de la run.
//
// Las canciones se preparan por delante: el worker corta cada fragmento (auth/src/routes/gauntlet.js) y aquí
// se descarga entero antes de que llegue su ronda. Si una falla, se cambia por otra sin que se note.

// ─── Ajustes del modo ─────────────────────────────────────────────────────────

const GT = {
  tickets: Infinity,    // en pruebas no se acaban. Para probar sin tickets: tickets = 0 en la consola
  lives: 3,
  skipIntro: 10,        // segundos que se adelanta la canción respecto a la quest: aquí se va con prisa
  minListen: 15,        // … salvo que quedara menos que esto por sonar
  points: 100,          // por acierto, antes del multiplicador
  chestEvery: 10,       // aciertos seguidos
  chestPoints: 300,     // lo que se ofrece en lugar de la espada o el escudo si ya se tienen
  // Espada: se rompe al fallar, aunque el escudo absorba el fallo
  swordPoints: 1.5,     // por cuánto multiplica los puntos de cada acierto (no los del cofre)
  swordGain: 1.5,       // … el estilo ganado
  swordDecay: 0.7,      // … y la velocidad a la que baja la barra
  choiceGuard: 500,     // ms sin aceptar la elección, para que un doble toque al responder no elija solo
  missRanks: 2,         // rangos que baja un fallo
  shieldRanks: 1,       // … si lo absorbe el escudo
  // Lo que sube la barra al acertar (100 = un rango): gainMax al instante y gainSlope menos por segundo
  gainMax: 70, gainSlope: 2, gainMin: 30,
  rankCushion: 25,      // al subir de rango se entra al menos con esto, para no perderlo al segundo
  ahead: 5,             // rondas preparadas por delante
  parallel: 3,          // descargas a la vez
  startWith: 3,         // canciones listas para poder empezar…
  startMaxWait: 12000,  // … o las que haya pasado este tiempo
  fromReserve: 2,       // primeras rondas que salen de los fragmentos ya guardados en el worker
  maxFails: 12,         // fallos seguidos antes de darlo por imposible
  // Arranque fácil: popularidad mínima del juego hasta esa ronda (después, cualquiera). Hasta easyUntil
  // tampoco hay grupos en modo estricto (señuelos muy parecidos)
  easy: [{ until: 1, pop: 6 }, { until: 3, pop: 5 }, { until: 6, pop: 4 }, { until: 10, pop: 3 }],
  easyUntil: 6,
  // Después se va complicando: los juegos de esa popularidad salen cada vez menos desde la ronda from, y nunca desde to
  fade: { 6: { from: 10, to: 30 }, 5: { from: 20, to: 40 }, 4: { from: 30, to: 50 }, 3: { from: 40, to: 60 } },
  nextOk: 2500, nextFail: 4500, nextChest: 1500,   // ms hasta la siguiente ronda
  nextEnd: 2800,        // … y desde que se pierde la última vida hasta el resultado (la caída del corazón va en el CSS: gauntlet--ending)
  endFade: 250,         // lo que tarda en callarse la música al perder la última vida
  ticketMs: 1400,       // lo que dura la animación de gastar el ticket (CSS: gauntlet-stub, gauntlet-torn)
};

// decay: lo que baja la barra por segundo en ese rango. spin: segundos por vuelta del vinilo
// (cada cuánto late el vinilo va en el CSS: --beat-time)
const GT_RANKS = [
  { id: 'D',   mult: 1,    decay: 1, spin: 24 },
  { id: 'C',   mult: 1.1,  decay: 1.5, spin: 16 },
  { id: 'B',   mult: 1.25, decay: 2.5, spin: 12 },
  { id: 'A',   mult: 1.4,  decay: 4, spin: 9 },
  { id: 'S',   mult: 1.6,  decay: 6, spin: 7 },
  { id: 'SS',  mult: 1.8,  decay: 8, spin: 5.5 },
  { id: 'SSS', mult: 2,    decay: 10, spin: 4.5 },
];
const GT_STYLE_MAX = GT_RANKS.length * 100;

let tickets = GT.tickets; // cuando se abra al público los llevará el worker
let run     = null;      // run en curso
let reserve = [];        // canciones con fragmento ya guardado: [{ game, trackIndex, hash }]
let blocked = new Set(); // juegos de las quests de hoy y mañana: no salen como respuesta
let view = 'start';   // start | spending (ticket) | preparing | play | error | locked. Al acabar la run sigue en play, con run.over

const $root = document.getElementById('gauntlet');

// ─── Elección de canciones ────────────────────────────────────────────────────

// Canciones oídas hace poco en este navegador, para no repetirlas de una run a otra
const HEARD_KEY = 'ostquest_gauntlet_heard', HEARD_MAX = 300;
function loadHeard() { try { return JSON.parse(localStorage.getItem(HEARD_KEY)) || []; } catch { return []; } }
function markHeard(hash) {
  const heard = loadHeard().filter(h => h !== hash);
  heard.push(hash);
  try { localStorage.setItem(HEARD_KEY, JSON.stringify(heard.slice(-HEARD_MAX))); } catch {}
}

const isPlayable = tr => /^https:\/\//i.test(tr?.mp3Url || '');
const pickRandom = arr => arr[Math.floor(Math.random() * arr.length)];

const minPop = round => GT.easy.find(e => round <= e.until)?.pop ?? 0;

// Probabilidad (0-1) de aceptar un juego de esa popularidad en esa ronda
function popChance(pop, round) {
  const f = GT.fade[pop];
  return f ? Math.min(1, Math.max(0, (f.to - round) / (f.to - f.from))) : 1;
}

// → { game, trackIndex, hash } de un juego que no haya sido respuesta en esta run, para la ronda indicada
function pickSong(r, round, useReserve) {
  const pop  = minPop(round);
  const free = g => g.pop >= pop && popChance(g.pop, round) > 0 && !r.used.has(g.id) && !blocked.has(g.id);
  if (useReserve) {
    const heard = new Set(loadHeard());
    const ready = reserve.filter(s => free(s.game) && !r.tried.has(s.hash));
    const song  = pickRandom(ready.filter(s => !heard.has(s.hash))) || (useReserve === 'any' ? pickRandom(ready) : null);
    if (song) return song;
  }
  let pool = GAME_DB.filter(g => free(g) && g.tracks.some(isPlayable));
  if (!pool.length) { r.used.clear(); pool = GAME_DB.filter(g => popChance(g.pop, round) > 0 && g.tracks.some(isPlayable)); }
  const heard = new Set(loadHeard());
  let song;
  for (let i = 0; i < 20; i++) {
    const game  = pickRandom(pool);
    if (Math.random() >= popChance(game.pop, round)) { i--; continue; }
    const idx   = pickRandom(game.tracks.map((_, n) => n).filter(n => isPlayable(game.tracks[n])));
    const track = game.tracks[idx];
    song = { game, trackIndex: idx, hash: clipKey(track.mp3Url, track.startSeconds) };
    if (!heard.has(song.hash) && !r.tried.has(song.hash)) break;
  }
  return song;
}

// Mismos señuelos que la quest del día: popularidad parecida y uno de cada tres grupos en modo estricto
function pickCovers({ game, trackIndex }, round) {
  const tags    = effectiveTags(game, game.tracks[trackIndex]);
  const weights = round > GT.easyUntil && Math.random() < 1 / 3 ? WEIGHTS.strict : WEIGHTS.normal;
  const near    = GAME_DB.filter(g => g.id !== game.id && Math.abs(g.pop - game.pop) <= 1);
  const decoys  = weightedPickN(near, game, tags, weights, Math.random, 3);
  const picked  = pickDecoyTracks(decoys, game.tracks[trackIndex], Math.random);
  // Portada que se ve: la del DLC si la pista que le ha tocado a ese juego es de uno
  const image   = g => g.tracks[g === game ? trackIndex : picked[g.id] || 0].dlc_cover || localizeGame(g).cover || '';
  const covers  = seededShuffle([game, ...decoys], Math.random);
  return { covers, images: covers.map(image) };
}

// ─── Preparación de rondas ────────────────────────────────────────────────────

async function fetchSong(song, signal) {
  const res = await fetch(`${AUTH_URL}/gauntlet/clip/${song.game.id}/${song.hash}`, {
    headers: { Authorization: `Bearer ${authGetSession()}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(40000)]),
  });
  if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { fatal: res.status === 401 || res.status === 403 });
  const offset = Number(res.headers.get('X-Clip-Offset')) || 0;
  const url  = URL.createObjectURL(await res.blob());
  const left = await audioDuration(url) - offset;   // lo que hay desde startSeconds (35 s en los fragmentos cortados)
  const skip = left >= GT.skipIntro + GT.minListen ? GT.skipIntro : 0;
  return { url, start: offset + skip, playSecs: left ? Math.min(30, Math.max(5, left - skip)) : 30 };
}

// Duración en segundos, o NaN si no se sabe (entonces la canción suena desde su startSeconds)
function audioDuration(url) {
  return new Promise(resolve => {
    const el = new Audio();
    const done = d => { clearTimeout(timer); el.removeAttribute('src'); resolve(Number.isFinite(d) ? d : NaN); };
    const timer = setTimeout(() => done(NaN), 4000);
    el.addEventListener('loadedmetadata', () => done(el.duration), { once: true });
    el.addEventListener('error', () => done(NaN), { once: true });
    el.preload = 'metadata';
    el.src = url;
  });
}

// Mantiene GT.ahead rondas preparadas. Se juegan en orden, pero si una tarda se pasa a la siguiente que esté lista
function fillQueue(r) {
  while (!r.over && !r.broken && r.loading < GT.parallel && r.queue.length + r.loading < GT.ahead) {
    r.loading++;
    prepareRound(r).finally(() => { r.loading--; onQueueChange(r); if (!r.over) fillQueue(r); });
  }
}

async function prepareRound(r) {
  const round = ++r.prepared;   // ronda para la que se prepara: decide la dificultad y el orden en la cola
  for (let attempt = 0; !r.over; attempt++) {
    // Las primeras rondas salen de lo ya guardado; y si las fuentes fallan, también se tira de ahí
    const useReserve = attempt >= 2 ? 'any' : round <= GT.fromReserve ? 'new' : null;
    const song = pickSong(r, round, useReserve);
    r.used.add(song.game.id);
    r.tried.add(song.hash);
    try {
      const clip = await fetchSong(song, r.abort.signal);
      if (r.over) { URL.revokeObjectURL(clip.url); return; }
      r.fails = 0;
      r.queue.push({ ...song, ...clip, slot: round, ...pickCovers(song, round) });
      r.queue.sort((a, b) => a.slot - b.slot);
      r.queue.find(q => q.slot === round).images.forEach(src => { new Image().src = src; });
      return;
    } catch (e) {
      if (r.over) return;
      r.fails++; r.swapped++;
      r.used.delete(song.game.id);   // el juego puede volver a salir con otra canción
      console.warn('Modo desafío: canción cambiada', song.game.game, e.message);
      if (e.fatal || r.fails >= GT.maxFails) { r.broken = true; return; }
    }
  }
}

function onQueueChange(r) {
  if (r !== run || r.over) return;
  if (r.broken && !r.queue.length && (view === 'preparing' || r.waiting)) {
    // Con la run empezada se conserva lo conseguido; si no llegó a empezar, se devuelve el ticket
    if (r.round) return endRun(false, t('gauntlet_error'));
    closeRun(r); run = null; tickets++; showTickets(tickets); view = 'error'; return render();
  }
  if (view === 'preparing') {
    // La primera ronda siempre es la fácil: no se empieza sin ella
    const first  = r.queue[0]?.slot === 1;
    const enough = r.broken ? r.queue.length : first && (r.queue.length >= GT.startWith || Date.now() - r.startedAt > GT.startMaxWait);
    if (enough) return nextRound();
    const bar = document.getElementById('gt-prep');
    if (bar) bar.style.width = `${r.queue.length / GT.startWith * 100}%`;
  } else if (r.waiting && r.queue.length) nextRound();
}

// ─── Run ──────────────────────────────────────────────────────────────────────

// Botón de empezar: gasta un ticket y arranca la run
let _starting = false, _reserveReady = null;
async function useTicket(btn) {
  if (_starting) return;
  if (tickets < 1) {
    sfx('error');
    btn.classList.remove('gauntlet__cta--denied');
    void btn.offsetWidth;   // para repetir la sacudida en cada intento
    btn.classList.add('gauntlet__cta--denied');
    document.getElementById('gt-no-tickets').hidden = false;
    return;
  }
  _starting = true;
  btn.disabled = true;
  tickets--;
  showTickets(tickets);
  sfx('ticket', { at: 0.35 });
  document.getElementById('gt-ticket').classList.add('gauntlet-ticket--used');
  // Las canciones se van preparando mientras se ve la animación
  const shown = new Promise(done => setTimeout(done, calm.matches ? 300 : GT.ticketMs));
  try { await _reserveReady; } catch {}
  const r = startRun();
  await shown;
  _starting = false;
  view = 'preparing';
  render();
  onQueueChange(r);
}

// Del resultado a la pantalla de inicio
function backToStart() {
  document.getElementById('gt-result').close();
  closeRun(run);   // por si estaba sonando la última canción
  _reserveReady = loadReserve();
  view = 'start';
  render();
  document.getElementById('gt-start').focus({ preventScroll: true });
}

function startRun() {
  if (run) { closeRun(run); if (run.cur) URL.revokeObjectURL(run.cur.url); }
  run = {
    queue: [], loading: 0, prepared: 0, fails: 0, swapped: 0, used: new Set(), tried: new Set(), abort: new AbortController(),
    startedAt: Date.now(), broken: false, waiting: false, over: false,
    round: 0, lives: GT.lives, shield: false, sword: false, streak: 0, style: 0, points: 0,
    hits: 0, bestStreak: 0, maxRank: 0, multSum: 0, times: [], chests: 0, chosen: { sword: 0, shield: 0, points: 0 }, chestAt: 0, fx: {},
    cur: null, result: null, playing: false, heardAt: 0, tickAt: 0, pick: null, paused: false, nextTimer: null,
  };
  view = 'spending';
  fillQueue(run);
  const r = run;
  setTimeout(() => onQueueChange(r), GT.startMaxWait + 50);
  return r;
}

function closeRun(r) {
  r.over = true;
  r.abort.abort();
  clearTimeout(r.nextTimer);
  stopTrack();
  r.playing = false;
  for (const q of r.queue) URL.revokeObjectURL(q.url);
  r.queue = [];
}

const rankIndex = style => Math.min(GT_RANKS.length - 1, Math.floor(style / 100));

// replace: la ronda actual no se ha podido reproducir y se cambia por otra, sin contar como ronda nueva
function nextRound(replace = false) {
  const r = run;
  clearTimeout(r.nextTimer);
  stopTrack();
  if (r.cur) { URL.revokeObjectURL(r.cur.url); r.cur = null; }
  r.playing = false; r.heardAt = 0; r.pick = null; r.result = null;
  if (replace) { r.round--; r.swapped++; }
  if (!r.queue.length) {
    r.waiting = true;
    view = 'play';
    render();
    if (r.broken) onQueueChange(r);
    return;
  }
  r.waiting = false;
  r.cur = r.queue.shift();
  r.round++;
  markHeard(r.cur.hash);
  view = 'play';
  render();
  fillQueue(r);
  playCurrent();
}

function playCurrent() {
  const r = run, cur = r.cur;
  playTrack(
    { audioUrl: cur.url, startSeconds: cur.start, previewMs: cur.playSecs * 1000 },
    () => { if (r.cur === cur) { stopTrack(); setPlaying(false); } },
    null,
    () => {
      if (r.cur !== cur) return;
      // La barra empieza a bajar cuando suena de verdad, y ya no para hasta responder
      if (!r.heardAt) { r.heardAt = r.tickAt = performance.now(); requestAnimationFrame(tick); }
      setPlaying(true);
    },
    () => { if (r.cur !== cur) return; if (r.over) setPlaying(false); else if (!r.pick) nextRound(true); }
  );
}

function togglePlayback() {
  if (!run?.cur) return;
  if (run.playing) { if (!pauseTrack()) stopTrack(); setPlaying(false); }
  else if (!resumeTrack()) playCurrent();
}

function setPlaying(on) {
  run.playing = on;
  renderSongHeader();
}

function applyDecay(r) {
  if (!r.heardAt || r.pick) return;
  const now = performance.now();
  // A pasos cortos: con la pestaña en segundo plano pueden llegar muchos segundos de golpe
  let dt = (now - r.tickAt) / 1000;
  const before = rankIndex(r.style);
  r.tickAt = now;
  while (dt > 0 && r.style > 0) {
    const step = Math.min(dt, 0.1);
    r.style = Math.max(0, r.style - GT_RANKS[rankIndex(r.style)].decay * (r.sword ? GT.swordDecay : 1) * step);
    dt -= step;
  }
  const after = rankIndex(r.style);
  if (after < before) sfx('rankDown', { rank: after });
}

function tick() {
  const r = run;
  if (!r || r.over || !r.heardAt || r.pick) return;
  applyDecay(r);
  renderStyle();
  requestAnimationFrame(tick);
}

// at: dónde sale el HIT / MISS
function guess(cover, at) {
  const r = run;
  if (!r?.cur || r.pick || r.over || view !== 'play') return;
  applyDecay(r);
  r.pick = cover;
  const secs = r.heardAt ? (performance.now() - r.heardAt) / 1000 : null;
  const hit  = cover.id === r.cur.game.id;

  if (hit) {
    // Cuenta el multiplicador del momento de responder
    const mult = currentMult(r);
    const pts  = Math.round(GT.points * mult);
    const base = secs === null ? GT.gainMin : Math.max(GT.gainMin, GT.gainMax - GT.gainSlope * secs);
    const gain = base * (r.sword ? GT.swordGain : 1);
    const before = rankIndex(r.style);
    r.style = Math.min(GT_STYLE_MAX, r.style + gain);
    const after = rankIndex(r.style);
    if (after > before) {
      r.style = Math.max(r.style, after * 100 + GT.rankCushion);
      sfx('rankUp', { rank: after, sword: r.sword });
    }
    r.points += pts; r.multSum += mult; r.hits++; r.streak++;
    if (secs !== null) r.times.push(secs);
    r.bestStreak = Math.max(r.bestStreak, r.streak);
    r.maxRank    = Math.max(r.maxRank, after);
    r.result = { hit, pts, mult };
    if (r.streak % GT.chestEvery === 0) openChest(r, after > before ? 0.4 : 0);
  } else {
    const blockedHit = r.shield, swordLost = r.sword;
    const before = rankIndex(r.style);
    r.streak = 0;
    r.style  = Math.max(0, r.style - 100 * (blockedHit ? GT.shieldRanks : GT.missRanks));
    r.shield = r.sword = false;
    if (!blockedHit) r.lives--;
    r.fx = { heart: !blockedHit, shield: blockedHit, sword: swordLost };
    sfx(blockedHit ? 'shieldBlock' : 'lifeLost');
    if (swordLost) sfx('swordLost', { at: 0.12 });
    if (rankIndex(r.style) < before) sfx('rankDown', { rank: rankIndex(r.style), at: 0.45 });
    r.result = { hit, blocked: blockedHit, swordLost };
    if (r.lives <= 0) dimForEnd(r);
  }
  if (at) showHitPopup(hit, at);
  render();
  scheduleNext();
}

// Última vida: todo se oscurece menos los corazones y la portada correcta, y la música se corta casi al momento para que se oiga el sonido
function dimForEnd(r) {
  const cur = r.cur;
  $root.classList.add('gauntlet--ending');
  sfx('gameOver', { at: 0.4 });
  if (r.playing) fadeOutTrack(GT.endFade, () => { if (r.cur === cur && !r.over) { stopTrack(); setPlaying(false); } });
}

// El mismo HIT / MISS flotante de la quest del día
function showHitPopup(hit, { x, y }) {
  const popup = document.createElement('div');
  popup.className = `score-popup score-popup--${hit ? 'hit' : 'miss'}`;
  popup.textContent = hit ? 'HIT' : 'MISS';
  popup.style.left = x + 'px';
  popup.style.top  = y - 10 + 'px';
  document.body.appendChild(popup);
  popup.addEventListener('animationend', () => popup.remove());
}

// Lo que multiplica los puntos ahora mismo: el rango y, si se lleva, la espada
const currentMult = r => GT_RANKS[rankIndex(r.style)].mult * (r.sword ? GT.swordPoints : 1);

function openChest(r, soundDelay) {
  r.chests++;
  r.result.chest = 'pending';  // la run espera, sin límite de tiempo, a que se elija
  r.chestAt = performance.now();
  r.chestDelay = soundDelay;   // el cofre se abre a la vez que su sonido
  sfx('chest', { at: soundDelay });
}

const isChoosing   = r => r?.result?.chest === 'pending' && !r.over;
// Lo que ya se tiene se cambia por puntos; con las dos cosas queda una sola carta de puntos
const chestOptions = r => r.sword && r.shield ? ['points'] : [r.sword ? 'points' : 'sword', r.shield ? 'points' : 'shield'];

function chooseChest(option) {
  const r = run;
  if (view !== 'play' || !isChoosing(r) || performance.now() - r.chestAt < GT.choiceGuard) return;
  if (option === 'points') r.points += GT.chestPoints;
  else r[option] = true;
  r.chosen[option]++;
  r.result.chest = option;
  r.fx.gain = option;
  sfx(option);
  render();
  scheduleNext();
}

function scheduleNext() {
  const r = run;
  clearTimeout(r.nextTimer);
  if (isChoosing(r) || (r.paused && r.lives > 0)) return;
  const ms = r.lives <= 0 ? GT.nextEnd : r.result.chest ? GT.nextChest : r.result.hit ? GT.nextOk : GT.nextFail;
  r.nextTimer = setTimeout(advance, ms);
  const btn = document.getElementById('gt-next');
  if (btn) { btn.style.setProperty('--next-ms', ms + 'ms'); btn.classList.add('gauntlet__next--auto'); }
}

function advance() {
  if (run?.over) return openResult();
  if (!run?.pick || isChoosing(run)) return;
  if (run.lives <= 0) endRun(false);
  else nextRound();
}

function togglePause() {
  run.paused = !run.paused;
  if (!run.paused) { if (run.pick) scheduleNext(); return; }
  clearTimeout(run.nextTimer);
  if (run.lives > 0) document.getElementById('gt-next')?.classList.remove('gauntlet__next--auto');
  else if (run.pick) scheduleNext();
}

async function quitRun() {
  const r = run;
  if (await customConfirm(t('gauntlet_quit_confirm'), t('gauntlet_quit')) && r === run && !r.over) endRun(true);
}

function endRun(quitted, note = '') {
  run.quitted = quitted; run.note = note;
  closeRun(run);
  view = 'play';
  render();   // debajo queda la última ronda, con la respuesta a la vista
  openResult();
}

// ─── Pintado ──────────────────────────────────────────────────────────────────

const _ICON_HEART  = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 21C5 15.5 2 12 2 8a5.2 5.2 0 0 1 10-2 5.2 5.2 0 0 1 10 2c0 4-3 7.5-10 13z"/></svg>`;
const _ICON_SHIELD = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l8 3v6c0 5.5-3.5 9-8 11-4.5-2-8-5.5-8-11V5z"/></svg>`;
const _ICON_SWORD  = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M22 2l-1 5.5L11.5 17 7 12.5 16.5 3z"/><path d="M4.6 11.7l7.7 7.7-1.7 1.7-2.6-2.6L4.5 22 2 19.5 5.5 16l-2.6-2.6z"/></svg>`;
const _ICON_DOOR = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M4 3.5a1 1 0 0 1 1-1h13a1 1 0 0 1 1 1V20h2v1.8h-6V20h2V4.5h-3V3.5zM4 3.7l8.7 2.2a1 1 0 0 1 .8 1V22.5a.8.8 0 0 1-1 .8L4.8 21.4a1 1 0 0 1-.8-1zM10.3 13.2a1.1 1.3 0 1 0 0 2.6 1.1 1.3 0 0 0 0-2.6z"/></svg>`;

// Imágenes de los rangos, el cofre y las recompensas. Se cargan al entrar para que no aparezcan a trozos
const GT_IMG  = name => `img/gauntlet/${name}.webp`;
const rankImg = i => GT_IMG('rank-' + GT_RANKS[i].id.toLowerCase());
const img     = (name, cls = '') => `<img src="${GT_IMG(name)}" alt="" class="${cls}" decoding="sync">`;
const _preloaded = [...GT_RANKS.map((_, i) => rankImg(i)), ...['chest', 'chest-open', 'sword', 'shield', 'points', 'vinyl', 'ticket'].map(GT_IMG)]
  .map(src => Object.assign(new Image(), { src }));


const fmtMult = m => '×' + m.toLocaleString(document.documentElement.lang, { maximumFractionDigits: 2 });
const fmtNum  = n => n.toLocaleString(document.documentElement.lang);

function render() {
  if (view === 'play') return renderPlay();
  const panel = html => { $root.innerHTML = `<section class="gauntlet__panel"><h1 class="gauntlet__title">${t('gauntlet_title')}</h1>${html}</section>`; };
  if (view === 'locked')    return panel(`<p class="gauntlet__text">${t('gauntlet_only_gm')}</p>`);
  if (view === 'preparing') {
    return panel(`<p class="gauntlet__text">${t('gauntlet_preparing')}</p><div class="gauntlet__prep"><i id="gt-prep"></i></div>`);
  }
  panel(`${view === 'error' ? `<p class="gauntlet__text gauntlet__text--error">${t('gauntlet_error')}</p>` : ''}
    <div class="gauntlet-ticket" id="gt-ticket" aria-hidden="true">${img('ticket', 'gauntlet-ticket__body')}${img('ticket', 'gauntlet-ticket__stub')}</div>
    <p class="gauntlet__text">${t('gauntlet_spend')}</p>
    <button class="btn gauntlet__cta" id="gt-start">${t('gauntlet_start')}</button>
    <p class="gauntlet__text gauntlet__text--error gauntlet__no-tickets" id="gt-no-tickets" role="alert" hidden>${t('gauntlet_no_tickets')}</p>
    ${ticketsLeftHTML()}
    <button type="button" class="gauntlet__how" id="gt-how">${t('tutorial_title')}</button>`);
  const btn = document.getElementById('gt-start');
  btn.addEventListener('click', () => useTicket(btn));
  document.getElementById('gt-how').addEventListener('click', e => {
    e.stopPropagation();   // un clic fuera del panel lo cierra
    setTutorialPanel(true);
    scrollTo({ top: 0, behavior: 'smooth' });
  });
}

// Tickets que quedan: en la pantalla de inicio y en el resultado
const ticketsLeftHTML = () => `<p class="gauntlet__tickets">${img('ticket')} ${t('gauntlet_tickets')}: <strong data-tickets>${fmtTickets(tickets)}</strong></p>`;

function renderPlay() {
  const r = run, cur = r.cur, res = r.result, shown = r.pick || r.over;
  // Animaciones de lo que se acaba de perder: una sola vez, aunque se vuelva a pintar
  const fx = r.fx, ghost = (on, kind, icon) => on ? `<i class="gauntlet__ghost gauntlet__ghost--${kind}">${icon}</i>` : '';
  r.fx = {};
  const hearts = Array.from({ length: GT.lives }, (_, i) => `<span class="gauntlet__heart${i < r.lives ? '' : ' gauntlet__heart--lost'}">${_ICON_HEART}${ghost(fx.heart && i === r.lives, 'heart', _ICON_HEART)}</span>`).join('');

  const covers = cur ? cur.covers.map((cv, i) => {
    const g = localizeGame(cv), name = _esc(g.game);
    let cls = '';
    if (shown) {
      const isAnswer = cv.id === cur.game.id, isPick = cv.id === r.pick?.id;
      cls = isPick && isAnswer ? 'cover-item--correct-pick' : isPick ? 'cover-item--wrong-pick' : isAnswer ? 'cover-item--answer' : 'cover-item--dimmed';
    }
    return `<button type="button" class="cover-item ${cls}" data-i="${i}" ${shown ? 'disabled' : ''}>
      <img src="${_esc(cur.images[i])}" alt=""><span class="cover-item__label" style="font-size:${g.game.length > 24 ? 11 : 13}px">${name}</span></button>`;
  }).join('') : '';

  // El marcador se monta una vez por run y luego solo se actualiza: si no, el vinilo y la barra se reiniciarían
  if (!document.getElementById('gt-style')) mountHud();
  const put = (id, html) => { document.getElementById(id).innerHTML = html; };
  document.getElementById('gt-style').classList.toggle('gauntlet__hud--sword', r.sword);
  put('gt-lives', `<div class="gauntlet__lives" role="img" aria-label="${t('gauntlet_lives')}: ${r.lives}">${hearts}</div>`);
  put('gt-points', `<div class="gauntlet__points${fx.gain === 'points' ? ' gauntlet__gain gauntlet__gain--points' : ''}"><strong>${fmtNum(r.points)}</strong>
    <div><span>${t('gauntlet_points')}</span><b class="gauntlet__mult"></b></div></div>`);
  const item = (key, icon) => `<span class="gauntlet__${key}${r[key] ? ` gauntlet__${key}--on` : ''}${fx.gain === key ? ' gauntlet__gain' : ''}" title="${t('gauntlet_' + key)}"${
    r[key] ? ` role="img" aria-label="${t('gauntlet_' + key)}"` : ' aria-hidden="true"'}>${icon}${ghost(fx[key], key, icon)}</span>`;
  put('gt-items', item('sword', _ICON_SWORD) + item('shield', _ICON_SHIELD));
  put('gt-streak', streakHTML(r));

  // Si la run se corta mientras se prepara una canción, no hay ronda que enseñar
  document.getElementById('gt-body').innerHTML = `
    ${r.over && !cur ? '' : `<section class="col gauntlet__round${res ? res.hit ? ' col--correct' : ' col--wrong' : ''}">
      <div class="gauntlet__stage">
        <div>${cur ? `<div class="col__header col__header--clickable" id="gt-song"></div><div class="covers-grid">${covers}</div>`
            : `<div class="gauntlet__wait"><div class="loading-spinner"></div><p class="loading-text">${t('gauntlet_preparing')}</p></div>`}</div>
        ${isChoosing(r) ? chestHTML(r) : ''}
      </div>
      <div class="gauntlet__foot">
        <span class="gauntlet__round-num">${t('gauntlet_round')} <strong>${Math.max(1, r.round)}</strong></span>
        ${r.over ? '' : `<label class="gauntlet__pause"><input type="checkbox" class="switch-input" role="switch" id="gt-pause" ${r.paused ? 'checked' : ''}><span class="switch" aria-hidden="true"></span>${t('gauntlet_pause')}</label>
        <button type="button" class="gauntlet__quit" id="gt-quit">${_ICON_DOOR}<span>${t('gauntlet_quit')}</span></button>`}
      </div>
    </section>`}
    <div class="gauntlet__actions">
      ${res ? `<p class="gauntlet__result gauntlet__result--${res.hit ? 'hit' : 'miss'}" role="status">${
        res.hit ? `${t('gauntlet_hit')} +${res.pts} <small>${fmtMult(res.mult)}</small>` : (res.blocked ? t('gauntlet_blocked') : t('gauntlet_miss')) + (res.swordLost ? ` <small>${t('gauntlet_sword_lost')}</small>` : '')}</p>
      ` : ''}
      ${r.over || (res && !isChoosing(r)) ? `<button class="btn gauntlet__next" id="gt-next"><span>${t(r.over || r.lives <= 0 ? 'gauntlet_see_result' : 'gauntlet_next')}</span></button>` : ''}
    </div>`;

  renderSongHeader();
  renderStyle();
  $root.querySelectorAll('.cover-item').forEach(b => b.addEventListener('click', e => guess(cur.covers[b.dataset.i], e.detail ? { x: e.clientX, y: e.clientY } : centerOf(b))));
  $root.querySelectorAll('.gauntlet-choice').forEach(b => b.addEventListener('click', () => chooseChest(b.dataset.option)));
  document.getElementById('gt-song')?.addEventListener('click', togglePlayback);
  document.getElementById('gt-next')?.addEventListener('click', advance);
  document.getElementById('gt-pause')?.addEventListener('change', togglePause);
  document.getElementById('gt-quit')?.addEventListener('click', quitRun);
}

const centerOf = el => { const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };

function mountHud() {
  $root.innerHTML = `
    <section class="gauntlet__hud" id="gt-style">
      <div class="gauntlet__top">
        <div id="gt-lives"></div>
        <div class="gauntlet__rank"><div class="gauntlet__vinyl" aria-hidden="true">${img('vinyl')}</div><div class="gauntlet__letter" id="gt-rank"></div></div>
        <div id="gt-points"></div>
        <div class="gauntlet__items" id="gt-items"></div>
      </div>
      <div class="gauntlet__rows gauntlet__rows--style">
        <div class="gauntlet__side" id="gt-prev" aria-hidden="true"></div>
        <div class="gauntlet__bar"><i></i></div>
        <div class="gauntlet__side" id="gt-following" aria-hidden="true"></div>
      </div>
      <div class="gauntlet__rows" id="gt-streak"></div>
    </section>
    <div class="gauntlet__body" id="gt-body"></div>`;
  if (!calm.matches) _spin = $root.querySelector('.gauntlet__vinyl img').animate({ rotate: ['0deg', '360deg'] }, { duration: 10000, iterations: Infinity });
}

// Cofre abierto: las cartas a elegir, encima de las portadas
function chestHTML(r) {
  const held = ['sword', 'shield'].filter(k => r[k]).map(k => t('gauntlet_' + k).toLowerCase());
  const list = new Intl.ListFormat(document.documentElement.lang).format(held);
  const text = o => t(`gauntlet_${o}_desc`).replace('{n}', o === 'sword' ? Math.round((GT.swordGain - 1) * 100) : GT.chestPoints).replace('{item}', list).replace('{p}', Math.round((GT.swordPoints - 1) * 100));
  return `<div class="gauntlet-chest" role="group" aria-label="${t('gauntlet_chest')}" style="--wait:${r.chestDelay}s">
    <div class="gauntlet-chest__box" aria-hidden="true">${img('chest', 'gauntlet-chest__closed')}${img('chest-open', 'gauntlet-chest__open')}</div>
    <strong>${t('gauntlet_chest')}</strong>
    <div class="gauntlet-chest__options">${chestOptions(r).map(o => `<button type="button" class="gauntlet-choice gauntlet-choice--${o}" data-option="${o}">
      ${img(o)}<div><b>${t('gauntlet_' + o)}</b><span>${text(o)}</span></div></button>`).join('')}</div></div>`;
}

// Racha: una marca por acierto seguido hasta el próximo cofre, que se va aclarando
function streakHTML(r) {
  const done = r.result?.chest ? GT.chestEvery : r.streak % GT.chestEvery;
  const left = GT.chestEvery - done;
  const text = !left ? t('gauntlet_chest') : t(left === 1 ? 'gauntlet_chest_in_one' : 'gauntlet_chest_in').replace('{n}', left);
  return `<div class="gauntlet__streak">${t('gauntlet_streak')} <strong>${r.streak}</strong></div>
    <div class="gauntlet__pips" aria-hidden="true">${Array.from({ length: GT.chestEvery }, (_, i) => `<i${i < done ? ' class="on"' : ''}></i>`).join('')}</div>
    <div class="gauntlet__goal${left ? '' : ' gauntlet__goal--on'}" role="img" aria-label="${text}" title="${text}" style="--near:${done / GT.chestEvery}">${img(left ? 'chest' : 'chest-open')}</div>`;
}

function renderSongHeader() {
  const el = document.getElementById('gt-song'), r = run;
  if (!el || !r?.cur) return;
  const track = r.cur.game.tracks[r.cur.trackIndex];
  const hint  = r.pick || r.over
    ? `<strong>${_esc(localizeGame(r.cur.game).game)}</strong>${track.title ? ` · ${_esc(track.title)}` : ''}${track.dlc ? ` (DLC: ${_esc(track.dlc)})` : ''}`
    : r.playing ? `<span class="col__hint-guessing">${t('col_guessing')}</span>` : withIcons(t('col_play_hint'));
  el.classList.toggle('col__header--playing', r.playing);
  el.innerHTML = `<button class="play-btn" aria-label="Play / stop"><svg viewBox="0 0 24 24" fill="currentColor">${
    r.playing ? '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>' : '<polygon points="7,3 21,12 7,21"/>'}</svg></button>
    <span class="col__track-hint">${hint}</span>${r.playing ? '<span class="col__eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>' : ''}`;
}

const calm = matchMedia('(prefers-reduced-motion: reduce)');
let _spin = null;   // giro del vinilo

// Cambia la letra de un hueco. dir: 1 al subir (sale por la izquierda y la nueva entra por la derecha), -1 al bajar
function swapRank(box, i, dir) {
  const old = [...box.children], el = document.createElement('span'), rank = GT_RANKS[i];
  if (rank) el.innerHTML = `<img src="${rankImg(i)}" alt="${rank.id}" decoding="sync"><i style="mask-image:url('${rankImg(i)}')"></i>`;
  if (!dir || calm.matches) return box.replaceChildren(el);
  box.append(el);
  const away = side => ({ transform: `translateX(${side * 50}%)`, opacity: 0 }), time = { duration: 260, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)' };
  el.animate([away(dir), { transform: 'none', opacity: 1 }], time);
  old.forEach(o => { o.animate(away(-dir), { ...time, fill: 'forwards' }).onfinish = () => o.remove(); });
}

function renderStyle() {
  const el = document.getElementById('gt-style');
  if (!el || !run) return;
  const i = rankIndex(run.style), rank = GT_RANKS[i], last = el._style ?? run.style, from = rankIndex(last);
  if (el.dataset.rank !== rank.id) {
    const dir = el.dataset.rank ? Math.sign(i - from) : 0;
    el.dataset.rank = rank.id;
    swapRank(document.getElementById('gt-rank'), i, dir);
    // A los lados de la barra, el rango anterior y el siguiente
    swapRank(document.getElementById('gt-prev'), i - 1, dir);
    swapRank(document.getElementById('gt-following'), i + 1, dir);
    _spin?.updatePlaybackRate(10 / rank.spin);
  }
  el.querySelector('.gauntlet__mult').textContent = fmtMult(currentMult(run));

  const bar = el.querySelector('.gauntlet__bar i'), scale = (style, n) => `scaleX(${Math.min(1, (style - n * 100) / 100)})`;
  bar.style.transform = scale(run.style, i);
  el._style = run.style;
  // Los saltos (acierto o fallo) se recorren deprisa; al cambiar de rango, la barra se llena o se vacía y sigue en el nuevo
  if (Math.abs(run.style - last) < 3 || calm.matches) return;
  const start = { transform: scale(last, from) }, end = { transform: scale(run.style, i) }, up = i > from;
  const steps = i === from ? [start, end]
    : [start, { transform: `scaleX(${up ? 1 : 0})`, offset: 0.5 }, { transform: `scaleX(${up ? 0 : 1})`, offset: 0.5 }, end];
  bar.animate(steps, { duration: i === from ? 200 : 320, easing: 'ease-out' });
}

// Resultado de la run: un modal encima de la última ronda. Al cerrarlo se va también el oscurecimiento,
// y el botón "Ver resultado" lo vuelve a abrir
function openResult() {
  let dialog = document.getElementById('gt-result');
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = 'gt-result';
    dialog.className = 'gauntlet__panel gauntlet-result';
    dialog.setAttribute('closedby', 'any');
    dialog.setAttribute('aria-labelledby', 'gt-result-title');
    dialog.addEventListener('close', () => {
      $root.classList.remove('gauntlet--ending');
      document.getElementById('gt-next')?.focus({ preventScroll: true });
    });
    // Safari no tiene closedby: cerrar al pulsar fuera
    if (!('closedBy' in HTMLDialogElement.prototype)) dialog.addEventListener('click', e => {
      const b = dialog.getBoundingClientRect();
      if (e.target === dialog && (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom)) dialog.close();
    });
    document.body.append(dialog);
  }
  if (dialog.open) return;
  dialog.innerHTML = resultHTML();
  dialog.querySelector('#gt-close').addEventListener('click', () => dialog.close());
  dialog.querySelector('#gt-again').addEventListener('click', backToStart);
  dialog.showModal();
}

function resultHTML() {
  const r   = run;
  const avg = arr => arr.reduce((s, x) => s + x, 0) / arr.length;
  const num = n => n.toLocaleString(document.documentElement.lang, { maximumFractionDigits: 2 });
  const box = (key, val) => `<div class="stat-box"><span class="stat-box__val">${val}</span><span class="stat-box__lbl">${t(key)}</span></div>`;
  return `<button type="button" class="modal__close-x" id="gt-close" aria-label="${t('btn_close')}">&times;</button>
    <h2 class="gauntlet__title" id="gt-result-title">${t(r.quitted ? 'gauntlet_quitted' : 'gauntlet_over')}</h2>
    ${r.note ? `<p class="gauntlet__text gauntlet__text--error">${r.note}</p>` : ''}
    <p class="gauntlet__total">${fmtNum(r.points)} <span>${t('gauntlet_points')}</span></p>
    <div class="gauntlet__boxes">
      ${box('gauntlet_hits', r.hits)}${box('gauntlet_best_streak', r.bestStreak)}${box('gauntlet_max_rank', `<img src="${rankImg(r.maxRank)}" alt="${GT_RANKS[r.maxRank].id}">`)}
      ${box('gauntlet_avg_mult', r.hits ? '×' + num(r.multSum / r.hits) : '–')}${box('gauntlet_avg_time', r.times.length ? num(avg(r.times)) + ' s' : '–')}${box('gauntlet_chests', r.chests)}
    </div>
    ${r.chests ? `<p class="gauntlet__keys">${t('gauntlet_chosen')}: ${Object.entries(r.chosen).filter(([, n]) => n).map(([o, n]) => `${t('gauntlet_' + o)} ×${n}`).join(' · ') || '–'}</p>` : ''}
    ${r.swapped ? `<p class="gauntlet__keys">${t('gauntlet_swapped').replace('{n}', r.swapped)}</p>` : ''}
    ${ticketsLeftHTML()}
    <button class="btn gauntlet__cta" id="gt-again">${t('gauntlet_again')} <span class="gauntlet__cost">−1 <img src="${GT_IMG('ticket')}" alt="ticket"></span></button>`;
}

// ─── Arranque ─────────────────────────────────────────────────────────────────

async function loadReserve() {
  const data = await _apiFetch('/gauntlet/ready');
  const ready = new Set(Array.isArray(data?.clips) ? data.clips : []);
  reserve = [];
  if (!ready.size) return;
  for (const game of GAME_DB) {
    game.tracks.forEach((tr, trackIndex) => {
      if (!isPlayable(tr)) return;
      const hash = clipKey(tr.mp3Url, tr.startSeconds);
      if (ready.has(hash)) reserve.push({ game, trackIndex, hash });
    });
  }
}

document.addEventListener('keydown', e => {
  if (view !== 'play' || !run || document.querySelector('#gt-result[open]') || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  if (isChoosing(run) && !document.querySelector('#cc-ok, .modal--open')) {
    if (/^[12]$/.test(e.key)) chooseChest(chestOptions(run)[e.key - 1]);
    return;
  }
  if (document.querySelector('#cc-ok, .modal--open') || e.target.matches('input, a, button:not(.cover-item, .play-btn)')) return;
  if (/^[1-4]$/.test(e.key) && run.cur)  { const i = e.key - 1; guess(run.cur.covers[i], centerOf($root.querySelectorAll('.cover-item')[i])); }
  else if (e.key === ' ')                { e.preventDefault(); togglePlayback(); }
  else if (e.key === 'Enter' && (run.pick || run.over)) { e.preventDefault(); advance(); }
});

const TUTORIAL_KEY = 'ostquest_tutorial_gauntlet';   // la ayuda se abre sola la primera vez

(async () => {
  await siteAuthReady;
  initVolumeControl();
  // El worker vuelve a comprobar el rol en cada petición; esto solo evita enseñar el modo
  if (authGetProfile()?.is_gm !== true) view = 'locked';
  else {
    const games = await loadGamesJson();
    const today = getGameDay();
    const tomorrow = new Date(Date.parse(today + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10);
    for (const d of [today, tomorrow]) for (const g of games?.[d] || []) g.coverIds.forEach(id => blocked.add(id));
    await loadReserve();
  }
  render();
  initTutorialPanel(TUTORIAL_KEY);
  if (view === 'locked') document.getElementById('btn-help').hidden = true;
  else if (!localStorage.getItem(TUTORIAL_KEY)) { setTutorialPanel(true); localStorage.setItem(TUTORIAL_KEY, '1'); }
  document.addEventListener('langchange', render);
})();
