// Oesti Quest — Modo infinito (endless.html). En pruebas: solo rol GM, y no se guarda nada de la run.
//
// Las canciones se preparan por delante: el worker corta cada fragmento (auth/src/routes/endless.js) y aquí
// se descarga entero antes de que llegue su ronda. Si una falla, se cambia por otra sin que se note.

// ─── Ajustes del modo ─────────────────────────────────────────────────────────

const EL = {
  lives: 3,
  skipIntro: 10,        // segundos que se adelanta la canción respecto a la quest: aquí se va con prisa
  minListen: 15,        // … salvo que quedara menos que esto por sonar
  points: 100,          // por acierto, antes del multiplicador
  chestEvery: 10,       // aciertos seguidos
  chestPoints: 300,     // lo que se ofrece en lugar del escudo si ya se tiene
  // Espada: dura hasta el siguiente cofre y se pierde al fallar
  swordGain: 1.5,       // por cuánto multiplica el estilo ganado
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
  nextOk: 2500, nextFail: 4500, nextChest: 1500,   // ms hasta la siguiente ronda
};

// decay: lo que baja la barra por segundo en ese rango
const EL_RANKS = [
  { id: 'D',   mult: 1,    decay: 1 },
  { id: 'C',   mult: 1.1,  decay: 1.5 },
  { id: 'B',   mult: 1.25, decay: 2.5 },
  { id: 'A',   mult: 1.4,  decay: 4 },
  { id: 'S',   mult: 1.6,  decay: 6 },
  { id: 'SS',  mult: 1.8,  decay: 8 },
  { id: 'SSS', mult: 2,    decay: 10 },
];
const EL_STYLE_MAX = EL_RANKS.length * 100;

let run     = null;      // run en curso
let reserve = [];        // canciones con fragmento ya guardado: [{ game, trackIndex, hash }]
let blocked = new Set(); // juegos de las quests de hoy y mañana: no salen como respuesta
let view = 'start';   // start | preparing | play | end | error | locked

const $root = document.getElementById('endless');

// ─── Elección de canciones ────────────────────────────────────────────────────

// Canciones oídas hace poco en este navegador, para no repetirlas de una run a otra
const HEARD_KEY = 'ostquest_endless_heard', HEARD_MAX = 300;
function loadHeard() { try { return JSON.parse(localStorage.getItem(HEARD_KEY)) || []; } catch { return []; } }
function markHeard(hash) {
  const heard = loadHeard().filter(h => h !== hash);
  heard.push(hash);
  try { localStorage.setItem(HEARD_KEY, JSON.stringify(heard.slice(-HEARD_MAX))); } catch {}
}

const isPlayable = tr => /^https:\/\//i.test(tr?.mp3Url || '');
const pickRandom = arr => arr[Math.floor(Math.random() * arr.length)];

const minPop = round => EL.easy.find(e => round <= e.until)?.pop ?? 0;

// → { game, trackIndex, hash } de un juego que no haya sido respuesta en esta run, para la ronda indicada
function pickSong(r, round, useReserve) {
  const pop  = minPop(round);
  const free = g => g.pop >= pop && !r.used.has(g.id) && !blocked.has(g.id);
  if (useReserve) {
    const heard = new Set(loadHeard());
    const ready = reserve.filter(s => free(s.game) && !r.tried.has(s.hash));
    const song  = pickRandom(ready.filter(s => !heard.has(s.hash))) || (useReserve === 'any' ? pickRandom(ready) : null);
    if (song) return song;
  }
  let pool = GAME_DB.filter(g => free(g) && g.tracks.some(isPlayable));
  if (!pool.length) { r.used.clear(); pool = GAME_DB.filter(g => g.tracks.some(isPlayable)); }
  const heard = new Set(loadHeard());
  let song;
  for (let i = 0; i < 20; i++) {
    const game  = pickRandom(pool);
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
  const weights = round > EL.easyUntil && Math.random() < 1 / 3 ? WEIGHTS.strict : WEIGHTS.normal;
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
  const res = await fetch(`${AUTH_URL}/endless/clip/${song.game.id}/${song.hash}`, {
    headers: { Authorization: `Bearer ${authGetSession()}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(40000)]),
  });
  if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { fatal: res.status === 401 || res.status === 403 });
  const offset = Number(res.headers.get('X-Clip-Offset')) || 0;
  const url  = URL.createObjectURL(await res.blob());
  const left = await audioDuration(url) - offset;   // lo que hay desde startSeconds (35 s en los fragmentos cortados)
  const skip = left >= EL.skipIntro + EL.minListen ? EL.skipIntro : 0;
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

// Mantiene EL.ahead rondas preparadas. Se juegan en orden, pero si una tarda se pasa a la siguiente que esté lista
function fillQueue(r) {
  while (!r.over && !r.broken && r.loading < EL.parallel && r.queue.length + r.loading < EL.ahead) {
    r.loading++;
    prepareRound(r).finally(() => { r.loading--; onQueueChange(r); if (!r.over) fillQueue(r); });
  }
}

async function prepareRound(r) {
  const round = ++r.prepared;   // ronda para la que se prepara: decide la dificultad y el orden en la cola
  for (let attempt = 0; !r.over; attempt++) {
    // Las primeras rondas salen de lo ya guardado; y si las fuentes fallan, también se tira de ahí
    const useReserve = attempt >= 2 ? 'any' : round <= EL.fromReserve ? 'new' : null;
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
      console.warn('Modo infinito: canción cambiada', song.game.game, e.message);
      if (e.fatal || r.fails >= EL.maxFails) { r.broken = true; return; }
    }
  }
}

function onQueueChange(r) {
  if (r !== run || r.over) return;
  if (r.broken && !r.queue.length && (view === 'preparing' || r.waiting)) {
    // Con la run empezada se conserva lo conseguido
    if (r.round) return endRun(false, t('endless_error'));
    closeRun(r); run = null; view = 'error'; return render();
  }
  if (view === 'preparing') {
    // La primera ronda siempre es la fácil: no se empieza sin ella
    const first  = r.queue[0]?.slot === 1;
    const enough = r.broken ? r.queue.length : first && (r.queue.length >= EL.startWith || Date.now() - r.startedAt > EL.startMaxWait);
    if (enough) return nextRound();
    const bar = document.getElementById('el-prep');
    if (bar) bar.style.width = `${r.queue.length / EL.startWith * 100}%`;
  } else if (r.waiting && r.queue.length) nextRound();
}

// ─── Run ──────────────────────────────────────────────────────────────────────

function startRun() {
  if (run) closeRun(run);
  run = {
    queue: [], loading: 0, prepared: 0, fails: 0, swapped: 0, used: new Set(), tried: new Set(), abort: new AbortController(),
    startedAt: Date.now(), broken: false, waiting: false, over: false,
    round: 0, lives: EL.lives, shield: false, sword: false, streak: 0, style: 0, points: 0,
    hits: 0, bestStreak: 0, maxRank: 0, multSum: 0, times: [], chests: 0, chosen: { sword: 0, shield: 0, points: 0 }, chestAt: 0,
    cur: null, result: null, playing: false, heardAt: 0, tickAt: 0, pick: null, paused: false, nextTimer: null,
  };
  view = 'preparing';
  render();
  fillQueue(run);
  const r = run;
  setTimeout(() => onQueueChange(r), EL.startMaxWait + 50);
}

function closeRun(r) {
  r.over = true;
  r.abort.abort();
  clearTimeout(r.nextTimer);
  stopTrack();
  for (const q of [...r.queue, r.cur]) if (q) URL.revokeObjectURL(q.url);
  r.queue = [];
}

const rankIndex = style => Math.min(EL_RANKS.length - 1, Math.floor(style / 100));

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
    () => { if (r.cur === cur && !r.pick) nextRound(true); }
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
  r.tickAt = now;
  while (dt > 0 && r.style > 0) {
    const step = Math.min(dt, 0.1);
    r.style = Math.max(0, r.style - EL_RANKS[rankIndex(r.style)].decay * (r.sword ? EL.swordDecay : 1) * step);
    dt -= step;
  }
}

function tick() {
  const r = run;
  if (!r || r.over || !r.heardAt || r.pick) return;
  applyDecay(r);
  renderStyle();
  requestAnimationFrame(tick);
}

function guess(cover) {
  const r = run;
  if (!r?.cur || r.pick || view !== 'play') return;
  applyDecay(r);
  r.pick = cover;
  const secs = r.heardAt ? (performance.now() - r.heardAt) / 1000 : null;
  const hit  = cover.id === r.cur.game.id;

  if (hit) {
    // Cuenta el multiplicador del rango en el momento de responder
    const { mult } = EL_RANKS[rankIndex(r.style)];
    const pts  = Math.round(EL.points * mult);
    const base = secs === null ? EL.gainMin : Math.max(EL.gainMin, EL.gainMax - EL.gainSlope * secs);
    const gain = base * (r.sword ? EL.swordGain : 1);
    const before = rankIndex(r.style);
    r.style = Math.min(EL_STYLE_MAX, r.style + gain);
    const after = rankIndex(r.style);
    if (after > before) r.style = Math.max(r.style, after * 100 + EL.rankCushion);
    r.points += pts; r.multSum += mult; r.hits++; r.streak++;
    if (secs !== null) r.times.push(secs);
    r.bestStreak = Math.max(r.bestStreak, r.streak);
    r.maxRank    = Math.max(r.maxRank, after);
    r.result = { hit, pts, mult };
    if (r.streak % EL.chestEvery === 0) openChest(r);
  } else {
    const blockedHit = r.shield, swordLost = r.sword;
    r.streak = 0;
    r.style  = Math.max(0, r.style - 100 * (blockedHit ? EL.shieldRanks : EL.missRanks));
    r.shield = r.sword = false;
    if (!blockedHit) r.lives--;
    if (blockedHit || swordLost) sfx('break');
    r.result = { hit, blocked: blockedHit, swordLost };
  }
  render();
  scheduleNext();
}

function openChest(r) {
  r.chests++;
  r.sword = false;             // la anterior duraba hasta este cofre
  r.result.chest = 'pending';  // la run espera, sin límite de tiempo, a que se elija
  r.chestAt = performance.now();
  sfx('chest');
}

const isChoosing   = r => r?.result?.chest === 'pending';
const chestOptions = r => ['sword', r.shield ? 'points' : 'shield'];

function chooseChest(option) {
  const r = run;
  if (view !== 'play' || !isChoosing(r) || performance.now() - r.chestAt < EL.choiceGuard) return;
  if (option === 'points') r.points += EL.chestPoints;
  else r[option] = true;
  r.chosen[option]++;
  r.result.chest = option;
  if (option === 'sword') sfx('sword');
  render();
  scheduleNext();
}

function scheduleNext() {
  const r = run;
  clearTimeout(r.nextTimer);
  if (isChoosing(r) || (r.paused && r.lives > 0)) return;
  const ms = r.result.chest ? EL.nextChest : r.result.hit ? EL.nextOk : EL.nextFail;
  r.nextTimer = setTimeout(advance, ms);
  const btn = document.getElementById('el-next');
  if (btn) { btn.style.setProperty('--next-ms', ms + 'ms'); btn.classList.add('endless__next--auto'); }
}

function advance() {
  if (!run?.pick || isChoosing(run)) return;
  if (run.lives <= 0) endRun(false);
  else nextRound();
}

function togglePause() {
  run.paused = !run.paused;
  if (run.paused) clearTimeout(run.nextTimer);
  render();
  if (!run.paused && run.pick) scheduleNext();
}

async function quitRun() {
  const r = run;
  if (await customConfirm(t('endless_quit_confirm'), t('endless_quit')) && r === run && !r.over) endRun(true);
}

function endRun(quitted, note = '') {
  run.quitted = quitted; run.note = note;
  closeRun(run);
  view = 'end';
  render();
}

// ─── Sonidos (sintetizados, sin archivos) ─────────────────────────────────────

let _sfxCtx = null;
function sfx(type) {
  if (!gameVolume) return;
  try {
    _sfxCtx ??= new AudioContext();
    const notes = {
      chest: [[523, 0], [659, .1], [784, .2], [1047, .32]],
      sword: [[1175, 0], [1760, .07]],
      break: [[330, 0], [220, .08], [147, .16]],
    }[type];
    for (const [freq, at] of notes) {
      const osc = _sfxCtx.createOscillator(), vol = _sfxCtx.createGain(), when = _sfxCtx.currentTime + at;
      osc.type = type === 'break' ? 'sawtooth' : 'triangle';
      osc.frequency.value = freq;
      vol.gain.setValueAtTime(0.25 * gameVolume / 100, when);
      vol.gain.exponentialRampToValueAtTime(0.001, when + 0.35);
      osc.connect(vol).connect(_sfxCtx.destination);
      osc.start(when); osc.stop(when + 0.36);
    }
  } catch {}
}

// ─── Pintado ──────────────────────────────────────────────────────────────────

const _ICON_HEART  = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 21C5 15.5 2 12 2 8a5.2 5.2 0 0 1 10-2 5.2 5.2 0 0 1 10 2c0 4-3 7.5-10 13z"/></svg>`;
const _ICON_SHIELD = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l8 3v6c0 5.5-3.5 9-8 11-4.5-2-8-5.5-8-11V5z"/></svg>`;
const _ICON_SWORD  = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M22 2l-1 5.5L11.5 17 7 12.5 16.5 3z"/><path d="M4.6 11.7l7.7 7.7-1.7 1.7-2.6-2.6L4.5 22 2 19.5 5.5 16l-2.6-2.6z"/></svg>`;
const _ICON_POINTS = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l3 6.6 7 .8-5.2 4.8 1.4 7L12 17.7 5.8 21.2l1.4-7L2 9.4l7-.8z"/></svg>`;
const _CHEST_ICONS = { sword: _ICON_SWORD, shield: _ICON_SHIELD, points: _ICON_POINTS };
const _CHEST = `<svg class="endless-chest__svg" viewBox="0 0 64 56" aria-hidden="true">
  <g class="endless-chest__glow"><path d="M14 26L4 2h56L50 26z" fill="#ffe27a" opacity=".45"/></g>
  <g class="endless-chest__lid"><path d="M6 26v-6C6 12 12 8 18 8h28c6 0 12 4 12 12v6z" fill="#8a5426"/><path d="M6 26v-4h52v4z" fill="#d4a84b"/></g>
  <path d="M6 28h52v20a4 4 0 0 1-4 4H10a4 4 0 0 1-4-4z" fill="#6e3f1a"/><path d="M6 28h52v4H6zM14 28h5v24h-5zM45 28h5v24h-5z" fill="#d4a84b"/>
  <rect x="27" y="26" width="10" height="12" rx="2" fill="#f0c868"/><circle cx="32" cy="31" r="1.8" fill="#4a2a10"/></svg>`;

const fmtMult = m => '×' + m.toLocaleString(document.documentElement.lang, { maximumFractionDigits: 2 });
const fmtNum  = n => n.toLocaleString(document.documentElement.lang);

function render() {
  if (view === 'play') return renderPlay();
  if (view === 'end')  return renderEnd();
  const panel = html => { $root.innerHTML = `<section class="endless__panel"><h1 class="endless__title">${t('endless_title')}</h1>${html}</section>`; };
  if (view === 'locked')    return panel(`<p class="endless__text">${t('endless_only_gm')}</p>`);
  if (view === 'preparing') {
    return panel(`<p class="endless__text">${t('endless_preparing')}</p><div class="endless__prep"><i id="el-prep"></i></div>`);
  }
  panel(`${view === 'error' ? `<p class="endless__text endless__text--error">${t('endless_error')}</p>` : ''}
    <ul class="endless__rules">${t('endless_intro')}</ul>
    <button class="btn endless__cta" id="el-start">${t('endless_start')}</button>
    <p class="endless__keys">${t('endless_keys')}</p>`);
  document.getElementById('el-start').addEventListener('click', startRun);
}

function renderPlay() {
  const r = run, cur = r.cur, res = r.result;
  const hearts = Array.from({ length: EL.lives }, (_, i) => `<span class="endless__heart${i < r.lives ? '' : ' endless__heart--lost'}">${_ICON_HEART}</span>`).join('');
  const stat   = (key, val) => `<div class="endless__stat"><span>${t(key)}</span><strong>${val}</strong></div>`;

  const covers = cur ? cur.covers.map((cv, i) => {
    const g = localizeGame(cv), name = _esc(g.game);
    let cls = '';
    if (r.pick) {
      const isAnswer = cv.id === cur.game.id, isPick = cv.id === r.pick.id;
      cls = isPick && isAnswer ? 'cover-item--correct-pick' : isPick ? 'cover-item--wrong-pick' : isAnswer ? 'cover-item--answer' : 'cover-item--dimmed';
    }
    return `<button type="button" class="cover-item ${cls}" data-i="${i}" ${r.pick ? 'disabled' : ''}>
      <img src="${_esc(cur.images[i])}" alt=""><span class="cover-item__label" style="font-size:${g.game.length > 24 ? 11 : 13}px">${name}</span></button>`;
  }).join('') : '';

  $root.innerHTML = `
    <section class="endless__hud">
      <div class="endless__lives" aria-label="${t('endless_lives')}: ${r.lives}${r.shield ? ` + ${t('endless_shield')}` : ''}${r.sword ? ` + ${t('endless_sword')}` : ''}">${hearts}
        <span class="endless__shield${r.shield ? ' endless__shield--on' : res?.blocked ? ' endless__shield--break' : ''}" title="${t('endless_shield')}">${_ICON_SHIELD}</span>
        <span class="endless__sword${r.sword ? ' endless__sword--on' : res?.swordLost ? ' endless__sword--break' : ''}" title="${t('endless_sword')}">${_ICON_SWORD}</span></div>
      <div class="endless__stats">${stat('endless_round', Math.max(1, r.round))}${stat('endless_streak', r.streak)}${stat('endless_points', fmtNum(r.points))}</div>
      <div class="endless__style${r.sword ? ' endless__style--sword' : ''}" id="el-style"><b class="endless__rank"></b><div class="endless__bar"><i></i></div><span class="endless__mult"></span></div>
      ${chestMeterHTML(r)}
    </section>
    <section class="col endless__round${res ? res.hit ? ' col--correct' : ' col--wrong' : ''}">
      ${cur ? `<div class="col__header col__header--clickable" id="el-song"></div><div class="covers-grid">${covers}</div>`
            : `<div class="endless__wait"><div class="loading-spinner"></div><p class="loading-text">${t('endless_preparing')}</p></div>`}
      ${isChoosing(r) ? chestHTML(r) : ''}
    </section>
    <div class="endless__actions">
      ${res ? `<p class="endless__result endless__result--${res.hit ? 'hit' : 'miss'}" role="status">${
        res.hit ? `${t('endless_hit')} +${res.pts} <small>${fmtMult(res.mult)}</small>` : (res.blocked ? t('endless_blocked') : t('endless_miss')) + (res.swordLost ? ` <small>${t('endless_sword_lost')}</small>` : '')}</p>
        ${isChoosing(r) ? '' : `<button class="btn endless__next" id="el-next"><span>${t(r.lives > 0 ? 'endless_next' : 'endless_see_result')}</span></button>`}` : ''}
      <div class="endless__tools">
        <label><input type="checkbox" id="el-pause" ${r.paused ? 'checked' : ''}> ${t('endless_pause')}</label>
        <button type="button" id="el-quit">${t('endless_quit')}</button>
      </div>
    </div>`;

  renderSongHeader();
  renderStyle();
  $root.querySelectorAll('.cover-item').forEach(b => b.addEventListener('click', () => guess(cur.covers[b.dataset.i])));
  $root.querySelectorAll('.endless-choice').forEach(b => b.addEventListener('click', () => chooseChest(b.dataset.option)));
  document.getElementById('el-song')?.addEventListener('click', togglePlayback);
  document.getElementById('el-next')?.addEventListener('click', advance);
  document.getElementById('el-pause').addEventListener('change', togglePause);
  document.getElementById('el-quit').addEventListener('click', quitRun);
}

// Cofre abierto: dos cartas a elegir, encima de las portadas
function chestHTML(r) {
  const text = o => t(`endless_${o}_desc`).replace('{n}', o === 'sword' ? Math.round((EL.swordGain - 1) * 100) : EL.chestPoints);
  return `<div class="endless-chest" role="group" aria-label="${t('endless_chest')}">${_CHEST}<strong>${t('endless_chest')}</strong>
    <div class="endless-chest__options">${chestOptions(r).map(o => `<button type="button" class="endless-choice endless-choice--${o}" data-option="${o}">
      ${_CHEST_ICONS[o]}<b>${t('endless_' + o)}</b><span>${text(o)}</span></button>`).join('')}</div></div>`;
}

// Aciertos seguidos que faltan para el próximo cofre, con una marca por acierto
function chestMeterHTML(r) {
  const done = r.result?.chest ? EL.chestEvery : r.streak % EL.chestEvery;
  const left = EL.chestEvery - done;
  const text = !left ? t('endless_chest') : t(left === 1 ? 'endless_chest_in_one' : 'endless_chest_in').replace('{n}', left);
  return `<div class="endless__chest-meter${left <= 3 ? ' endless__chest-meter--near' : ''}"><span>${text}</span>
    <div aria-hidden="true">${Array.from({ length: EL.chestEvery }, (_, i) => `<i${i < done ? ' class="on"' : ''}></i>`).join('')}</div></div>`;
}

function renderSongHeader() {
  const el = document.getElementById('el-song'), r = run;
  if (!el || !r?.cur) return;
  const track = r.cur.game.tracks[r.cur.trackIndex];
  const hint  = r.pick
    ? `<strong>${_esc(localizeGame(r.cur.game).game)}</strong>${track.title ? ` · ${_esc(track.title)}` : ''}${track.dlc ? ` (DLC: ${_esc(track.dlc)})` : ''}`
    : r.playing ? `<span class="col__hint-guessing">${t('col_guessing')}</span>` : withIcons(t('col_play_hint'));
  el.classList.toggle('col__header--playing', r.playing);
  el.innerHTML = `<button class="play-btn" aria-label="Play / stop"><svg viewBox="0 0 24 24" fill="currentColor">${
    r.playing ? '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>' : '<polygon points="7,3 21,12 7,21"/>'}</svg></button>
    <span class="col__track-hint">${hint}</span>${r.playing ? '<span class="col__eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>' : ''}`;
}

function renderStyle() {
  const el = document.getElementById('el-style');
  if (!el || !run) return;
  const i = rankIndex(run.style), rank = EL_RANKS[i];
  if (el.dataset.rank !== rank.id) {
    el.dataset.rank = rank.id;
    el.querySelector('.endless__rank').textContent = rank.id;
    el.querySelector('.endless__mult').textContent = fmtMult(rank.mult);
  }
  el.querySelector('.endless__bar i').style.transform = `scaleX(${Math.min(1, (run.style - i * 100) / 100)})`;
}

function renderEnd() {
  const r   = run;
  const avg = arr => arr.reduce((s, x) => s + x, 0) / arr.length;
  const num = n => n.toLocaleString(document.documentElement.lang, { maximumFractionDigits: 2 });
  const box = (key, val) => `<div class="stat-box"><span class="stat-box__val">${val}</span><span class="stat-box__lbl">${t(key)}</span></div>`;
  $root.innerHTML = `<section class="endless__panel endless__panel--end">
    <h1 class="endless__title">${t(r.quitted ? 'endless_quitted' : 'endless_over')}</h1>
    ${r.note ? `<p class="endless__text endless__text--error">${r.note}</p>` : ''}
    <p class="endless__total">${fmtNum(r.points)} <span>${t('endless_points')}</span></p>
    <div class="endless__boxes">
      ${box('endless_hits', r.hits)}${box('endless_best_streak', r.bestStreak)}${box('endless_max_rank', EL_RANKS[r.maxRank].id)}
      ${box('endless_avg_mult', r.hits ? '×' + num(r.multSum / r.hits) : '–')}${box('endless_avg_time', r.times.length ? num(avg(r.times)) + ' s' : '–')}${box('endless_chests', r.chests)}
    </div>
    ${r.chests ? `<p class="endless__keys">${t('endless_chosen')}: ${Object.entries(r.chosen).filter(([, n]) => n).map(([o, n]) => `${t('endless_' + o)} ×${n}`).join(' · ') || '–'}</p>` : ''}
    ${r.swapped ? `<p class="endless__keys">${t('endless_swapped').replace('{n}', r.swapped)}</p>` : ''}
    <button class="btn endless__cta" id="el-start">${t('endless_again')}</button></section>`;
  document.getElementById('el-start').addEventListener('click', async () => { await loadReserve(); startRun(); });
}

// ─── Arranque ─────────────────────────────────────────────────────────────────

async function loadReserve() {
  const data = await _apiFetch('/endless/ready');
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
  if (view !== 'play' || !run || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  if (isChoosing(run) && !document.querySelector('#cc-ok, .modal--open')) {
    if (/^[12]$/.test(e.key)) chooseChest(chestOptions(run)[e.key - 1]);
    return;
  }
  if (document.querySelector('#cc-ok, .modal--open') || e.target.matches('input, a, button:not(.cover-item, .play-btn)')) return;
  if (/^[1-4]$/.test(e.key) && run.cur)  { guess(run.cur.covers[e.key - 1]); }
  else if (e.key === ' ')                { e.preventDefault(); togglePlayback(); }
  else if (e.key === 'Enter' && run.pick) { e.preventDefault(); advance(); }
});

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
  document.addEventListener('langchange', render);
})();
