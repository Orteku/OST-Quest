// Oesti Quest — Modo desafío (gauntlet.html). En pruebas: solo rol GM.
//
// La run la lleva el worker (auth/src/routes/gauntlet.js): elige las canciones, corrige y cuenta los puntos, y la guarda
// en cada paso. Aquí se pinta, se pide el audio de las rondas que vienen y se manda lo que hace el jugador. La respuesta
// de cada ronda no se sabe hasta que contesta el worker. Las reglas comunes y los ajustes, en js/gauntlet-rules.js.

const REAL_TICKETS = new URLSearchParams(location.search).has('tickets');   // gauntlet?tickets: los GM gastan tickets de verdad

let tickets = Infinity;  // los que quedan (Infinity en pruebas)
let run     = null;      // run en curso
let saved   = null;      // run a medias en el worker, para seguirla desde la pantalla de inicio
let notice  = '';        // aviso de la pantalla de inicio
let view = 'start';   // start | spending (ticket) | preparing | play | locked. Al acabar la run sigue en play, con run.over

const $root = document.getElementById('gauntlet');

// ─── Peticiones al worker ─────────────────────────────────────────────────────

const wait = ms => new Promise(r => setTimeout(r, ms));
const gamesById = new Map(GAME_DB.map(g => [g.id, g]));

// Si falla la conexión o el worker, se reintenta unas cuantas veces. → la respuesta (con __status) o null si no hay manera
async function post(path, body, tries = 5) {
  for (let i = 0; i < tries; i++) {
    if (i) await wait(400 * 2 ** i);
    const res = await _apiFetch('/gauntlet/' + path, 'POST', body);
    if (!res.__networkError && res.__status < 500) return res;
  }
  return null;
}

// Pasos de la run, de uno en uno y en orden: la respuesta no puede llegar antes que el aviso de que la canción ha empezado
function send(r, path, body = {}) {
  return r.chain = r.chain.then(() => post(path, { run: r.id, ...body }));
}

// ─── Preparación de rondas ────────────────────────────────────────────────────

async function fetchSong(r, round, v) {
  const res = await fetch(`${AUTH_URL}/gauntlet/clip/${r.id}/${round}/${v}`, {
    headers: { Authorization: `Bearer ${authGetSession()}` },
    signal: AbortSignal.any([r.abort.signal, AbortSignal.timeout(40000)]),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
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

// Mantiene GT.ahead rondas preparadas
function fillQueue(r) {
  while (!r.over && !r.broken && r.loading < GT.parallel && r.queue.length + r.loading < GT.ahead) loadRound(r, ++r.prepared);
}

// bad: versión de la canción que no se ha podido reproducir, para que el worker la cambie
function loadRound(r, round, bad) {
  const job = { round, v: null };   // al terminar pasa a la cola. Su ronda puede cambiar mientras descarga (pullForward)
  r.loading++;
  r.jobs.add(job);
  prepareRound(r, job, bad).finally(() => { r.loading--; r.jobs.delete(job); onQueueChange(r); if (!r.over) fillQueue(r); });
}

async function prepareRound(r, job, bad) {
  while (!r.over) {
    job.v = null;
    await r.swapping;
    const slot = await post('round', { run: r.id, round: job.round, bad });
    if (r.over) return;
    if (!slot?.covers) { r.broken = true; return; }
    job.v = slot.v;
    pullForward(r);
    try {
      const covers = slot.covers.map(([id]) => gamesById.get(id));
      if (covers.includes(undefined)) { bad = slot.v; throw new Error('juego desconocido'); }
      const clip = await fetchSong(r, job.round, slot.v);
      if (r.over) { URL.revokeObjectURL(clip.url); return; }
      r.fails = 0;
      // Portada que se ve: la del DLC si la pista que le ha tocado a ese juego es de uno
      const images = slot.covers.map(([, ti], i) => covers[i].tracks[ti]?.dlc_cover || localizeGame(covers[i]).cover || '');
      r.queue.push(Object.assign(job, clip, { covers, images, game: null, trackIndex: 0 }));   // game: se sabe al contestar
      sortQueue(r);
      images.forEach(src => { new Image().src = src; });
      return;
    } catch (e) {
      if (r.over) return;
      // Si ha fallado la fuente, el worker ya lo sabe y dará otra canción al volver a pedir la ronda
      r.fails++;
      console.warn('Modo desafío: ronda', job.round, e.message);
      if (r.fails >= GT.maxFails) { r.broken = true; return; }
      if (!/HTTP 502|desconocido/.test(e.message)) await wait(1000);
    }
  }
}

const sortQueue = r => r.queue.sort((a, b) => a.round - b.round);
const nextReady = r => !r.swapping && r.queue[0]?.round === r.round + 1;

// Si la siguiente canción sigue descargándose y hay otra posterior lista, se cambian de ronda: así una descarga lenta
// no hace esperar a las demás. Solo entre rondas; el worker hace el mismo cambio en la run
function pullForward(r) {
  if (r !== run || r.over || r.swapping || !(r.result || r.waiting)) return;
  const slow = [...r.jobs].find(j => j.round === r.round + 1), ready = r.queue[0];
  if (!slow?.v || slow.covers || slow.stay || !ready) return;
  r.swapping = send(r, 'swap', { round: slow.round, v: slow.v, from: ready.round, fromV: ready.v }).then(res => {
    r.swapping = null;
    if (r !== run || r.over) return;
    if (!res) return leaveRun(r, t('gauntlet_offline'));   // no se sabe si el worker la ha cambiado
    if (res.ok) { [slow.round, ready.round] = [ready.round, slow.round]; sortQueue(r); }
    else slow.stay = true;
    onQueueChange(r);
  });
}

function onQueueChange(r) {
  if (r !== run || r.over) return;
  const ready = nextReady(r);
  if (r.broken && !ready && (view === 'preparing' || r.waiting)) return leaveRun(r, t(r.rounds ? 'gauntlet_cut' : 'gauntlet_error'));
  if (view === 'preparing') {
    if (ready && (r.broken || r.queue.length >= GT.startWith || Date.now() - r.startedAt > GT.startMaxWait)) return nextRound();
    const bar = document.getElementById('gt-prep');
    if (bar) bar.style.width = `${r.queue.length / GT.startWith * 100}%`;
  } else if (r.waiting && ready) nextRound();
  else pullForward(r);
}

// ─── Run ──────────────────────────────────────────────────────────────────────

// Botón de empezar: gasta un ticket y arranca la run
let _starting = false;
async function useTicket(btn) {
  if (_starting) return;
  if (tickets < 1) return render();
  _starting = true;
  btn.disabled = true;
  view = 'spending';
  const before = tickets;
  tickets--;
  showTickets(tickets);
  sfx('ticket', { at: 0.35 });
  document.getElementById('gt-ticket').classList.add('gauntlet-ticket--used');
  // La run se crea y las canciones se van preparando mientras se ve la animación
  const shown = wait(calm.matches ? 300 : GT.ticketMs);
  const res = await post('start', { real: REAL_TICKETS }, 1);   // sin reintentos: no debe gastar dos tickets
  const r = res?.run && openRun(res.run);
  await shown;
  _starting = false;
  if (!r) {
    setTickets(res?.error === 'no_tickets' ? 0 : before);
    notice = res?.error === 'no_tickets' ? '' : t('gauntlet_error');
    // Puede haberse creado aunque la respuesta no llegara: entonces se ofrece seguirla
    await loadSaved();
    view = 'start';
    return render();
  }
  setTickets(res.tickets);
  prepare(r);
}

// n: los que dice el worker. En pruebas no se gastan
function setTickets(n) {
  tickets = REAL_TICKETS ? n ?? 0 : Infinity;
  showTickets(tickets);
}

function prepare(r) {
  view = 'preparing';
  render();
  onQueueChange(r);
}

// "Otra run", en el resultado: gasta el ticket en el momento, sin pasar por la pantalla de inicio
function playAgain() {
  const dialog = document.getElementById('gt-result');
  if (tickets < 1) { dialog.close(); return openResult(); }
  dialog.close();
  closeRun(run);   // por si estaba sonando la última canción
  view = 'start'; notice = ''; saved = null;
  render();
  scrollTo({ top: 0 });
  $root.firstElementChild.classList.add('gauntlet__panel--again');   // solo el ticket y su animación
  useTicket(document.getElementById('gt-start'));
}

// Run a medias: se sigue por donde iba, sin gastar ticket
async function loadSaved() {
  const res = await _apiFetch('/gauntlet/run');
  saved = res?.run || null;
}

async function resumeRun(btn) {
  if (_starting) return;
  _starting = true;
  btn.disabled = true;
  const res = await post('resume', { run: saved.id });
  _starting = false;
  if (!res?.run) {
    notice = t(res ? 'gauntlet_gone' : 'gauntlet_offline');
    if (res) saved = null;
    return render();
  }
  const { rounds } = saved;
  saved = null; notice = '';
  const r = openRun(res.run);
  r.rounds = rounds;
  // Se fue con un cofre por abrir: primero, elegir
  if (res.run.chest) { r.pick = true; r.result = { hit: true }; openChest(r, 0); view = 'play'; render(); }
  else prepare(r);
}

async function abandonSaved() {
  const { id } = saved;
  if (!await customConfirm(t('gauntlet_quit_confirm'), t('gauntlet_quit')) || saved?.id !== id) return;
  const res = await post('quit', { run: id });
  if (!res) { notice = t('gauntlet_offline'); return render(); }
  saved = null; notice = '';
  if (res.cancelled) setTickets(res.tickets);
  if (!res.run) return render();
  openRun(res.run, false);
  endRun(true);
}

// Vuelve a la pantalla de inicio con un aviso. La run sigue guardada en el worker; si no llegó a empezar, se anula y se recupera el ticket
async function leaveRun(r, text) {
  closeRun(r);
  $root.classList.remove('gauntlet--ending');
  notice = text;
  if (!r.rounds) {
    const res = await post('quit', { run: r.id });
    if (res?.cancelled) setTickets(res.tickets);
  }
  await loadSaved();
  if (run !== r) return;
  run = null;
  view = 'start';
  render();
}

// s: la run tal como la da el worker
function openRun(s, fill = true) {
  if (run) { closeRun(run); if (run.cur) URL.revokeObjectURL(run.cur.url); }
  run = {
    ...s.score, id: s.id, swapped: s.swapped, chain: Promise.resolve(),
    queue: [], jobs: new Set(), swapping: null, loading: 0, prepared: s.round, fails: 0, abort: new AbortController(),
    startedAt: Date.now(), broken: false, waiting: false, over: false,
    round: s.round, rounds: 0, chestAt: 0, fx: {},   // round: la que se ve. rounds: 0 hasta que suena la primera canción
    cur: null, result: null, playing: false, heardAt: 0, tickAt: 0, pick: null, paused: false, nextTimer: null,
  };
  const r = run;
  if (fill) {
    fillQueue(r);
    setTimeout(() => onQueueChange(r), GT.startMaxWait + 50);
  }
  return r;
}

// Pone el marcador que dice el worker
function applyScore(r, s) {
  Object.assign(r, s.score);
  r.swapped = s.swapped;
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

// replace: la ronda actual no se ha podido reproducir: el worker la cambia por otra, sin contar como ronda nueva
function nextRound(replace = false) {
  const r = run;
  clearTimeout(r.nextTimer);
  stopTrack();
  const old = r.cur;
  if (old) URL.revokeObjectURL(old.url);
  r.cur = null; r.playing = false; r.heardAt = 0; r.pick = null; r.result = null;
  if (replace) {
    r.round--;
    if (++r.fails >= GT.maxFails) r.broken = true;
    else loadRound(r, old.round, old.v);
  }
  if (!nextReady(r)) {
    r.waiting = true;
    view = 'play';
    render();
    onQueueChange(r);
    return;
  }
  r.waiting = false;
  r.cur = r.queue.shift();
  r.round++;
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
      if (!r.heardAt) {
        r.heardAt = r.tickAt = performance.now();
        r.rounds = cur.round;
        send(r, 'play', { round: cur.round });
        requestAnimationFrame(tick);
      }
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

// La barra que se ve mientras suena es una estimación: al contestar manda la del worker
function applyDecay(r) {
  if (!r.heardAt || r.pick) return;
  const now = performance.now(), before = rankIndex(r.style);
  decayStyle(r, (now - r.tickAt) / 1000);
  r.tickAt = now;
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
async function guess(cover, at) {
  const r = run, cur = r?.cur;
  if (!cur || r.pick || r.over || view !== 'play') return;
  applyDecay(r);
  const secs = r.heardAt ? (performance.now() - r.heardAt) / 1000 : null;
  const had  = { shield: r.shield, sword: r.sword };
  r.pick = cover;
  render();   // la elegida queda marcada mientras contesta el worker
  const res = await send(r, 'answer', { round: cur.round, pick: cover.id, secs });
  if (r !== run || r.over) return;
  if (!res?.result) return leaveRun(r, t(res ? 'gauntlet_gone' : 'gauntlet_offline'));

  const { hit, before, after } = r.result = res.result;
  reveal(cur, res.answer);
  applyScore(r, res.run);
  if (hit) {
    if (after > before) sfx('rankUp', { rank: after, sword: had.sword });
    if (r.result.chest) openChest(r, after > before ? 0.4 : 0);
  } else {
    r.fx = { heart: !r.result.blocked, shield: r.result.blocked, sword: r.result.swordLost };
    sfx(r.result.blocked ? 'shieldBlock' : 'lifeLost');
    if (r.result.swordLost) sfx('swordLost', { at: 0.12 });
    if (after < before) sfx('rankDown', { rank: after, at: 0.45 });
    if (r.lives <= 0) dimForEnd(r);
  }
  if (at) showHitPopup(hit, at);
  render();
  scheduleNext();
  if (r.lives > 0) pullForward(r);
}

// answer: [juego, pista]
function reveal(cur, answer) {
  cur.game = gamesById.get(answer[0]);
  cur.trackIndex = answer[1];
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

function openChest(r, soundDelay) {
  r.result.chest = 'pending';  // la run espera, sin límite de tiempo, a que se elija
  r.chestAt = performance.now();
  r.chestDelay = soundDelay;   // el cofre se abre a la vez que su sonido
  sfx('chest', { at: soundDelay });
}

const isChoosing   = r => r?.result?.chest === 'pending' && !r.over;
function chooseChest(option) {
  const r = run;
  if (view !== 'play' || !isChoosing(r) || performance.now() - r.chestAt < GT.choiceGuard) return;
  takeChest(r, option);
  send(r, 'chest', { round: r.round, option }).then(res => {
    if (r === run && !r.over && !res?.run) leaveRun(r, t(res ? 'gauntlet_gone' : 'gauntlet_offline'));
  });
  r.result.chest = option;
  r.fx.gain = option;
  sfx(option);
  render();
  scheduleNext();
}

function scheduleNext() {
  const r = run;
  clearTimeout(r.nextTimer);
  if (!r.result || isChoosing(r) || (r.paused && r.lives > 0)) return;
  const ms = r.lives <= 0 ? GT.nextEnd : r.result.chest ? GT.nextChest : r.result.hit ? GT.nextOk : GT.nextFail;
  r.nextTimer = setTimeout(advance, ms);
  const btn = document.getElementById('gt-next');
  if (btn) { btn.style.setProperty('--next-ms', ms + 'ms'); btn.classList.add('gauntlet__next--auto'); }
}

function advance() {
  if (run?.over) return openResult();
  if (!run?.result || isChoosing(run)) return;
  if (run.lives <= 0) endRun(false);
  else nextRound();
}

function togglePause() {
  run.paused = !run.paused;
  if (!run.paused) { scheduleNext(); return; }
  clearTimeout(run.nextTimer);
  if (run.lives > 0) document.getElementById('gt-next')?.classList.remove('gauntlet__next--auto');
  else scheduleNext();
}

async function quitRun() {
  const r = run;
  if (!await customConfirm(t('gauntlet_quit_confirm'), t('gauntlet_quit')) || r !== run || r.over) return;
  const res = await send(r, 'quit');
  if (r !== run || r.over) return;
  if (res?.cancelled) { setTickets(res.tickets); return leaveRun(r, ''); }   // no llegó a sonar nada
  if (!res?.run) return leaveRun(r, t(res ? 'gauntlet_gone' : 'gauntlet_offline'));
  applyScore(r, res.run);
  if (r.cur && !r.cur.game && res.answer) reveal(r.cur, res.answer);
  endRun(true);
}

function endRun(quitted) {
  run.quitted = quitted;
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
  panel(`${notice ? `<p class="gauntlet__text gauntlet__text--error" role="alert">${notice}</p>` : ''}
    <div class="gauntlet-ticket${tickets < 1 && !saved ? ' gauntlet-ticket--none' : ''}" id="gt-ticket" aria-hidden="true">${img('ticket', 'gauntlet-ticket__body')}${img('ticket', 'gauntlet-ticket__stub')}</div>
    ${saved ? `<p class="gauntlet__text">${t('gauntlet_saved').replace('{r}', Math.max(1, saved.round + (saved.chest ? 0 : 1))).replace('{p}', fmtNum(saved.score.points))}</p>
    <button class="btn gauntlet__cta" id="gt-resume">${t('gauntlet_resume')}</button>
    <button type="button" class="gauntlet__how" id="gt-abandon">${t('gauntlet_abandon')}</button>`
    : tickets < 1 ? farmHTML() : `<p class="gauntlet__text">${t('gauntlet_spend')}</p>
    <button class="btn gauntlet__cta" id="gt-start">${t('gauntlet_start')}</button>`}
    ${ticketsLeftHTML()}
    <button type="button" class="gauntlet__how" id="gt-how">${t('tutorial_title')}</button>`);
  const btn = document.getElementById('gt-start');
  btn?.addEventListener('click', () => useTicket(btn));
  document.getElementById('gt-resume')?.addEventListener('click', e => resumeRun(e.currentTarget));
  document.getElementById('gt-abandon')?.addEventListener('click', abandonSaved);
  document.getElementById('gt-how').addEventListener('click', e => {
    e.stopPropagation();   // un clic fuera del panel lo cierra
    setTutorialPanel(true);
    scrollTo({ top: 0, behavior: 'smooth' });
  });
}

// Sin tickets, en lugar del botón de empezar: uno apagado que explica cómo se consiguen (al pasar el ratón, con el foco o al tocarlo)
const farmHTML = () => `<div class="gauntlet__farm"><button type="button" class="btn" aria-disabled="true" aria-describedby="gt-farm-how">${t('gauntlet_farm')}</button>
  <span class="gauntlet__farm-tip" role="tooltip" id="gt-farm-how"><span>${t('gauntlet_farm_how')}</span></span></div>`;

// Tickets que quedan: en la pantalla de inicio y en el resultado
const ticketsLeftHTML = () => `<p class="gauntlet__tickets">${img('ticket')} ${t('gauntlet_tickets')}: <strong data-tickets>${fmtTickets(tickets)}</strong></p>`;

function renderPlay() {
  const r = run, cur = r.cur, res = r.result, shown = !!cur?.game;   // ya se sabe la respuesta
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
    } else if (r.pick) cls = cv.id === r.pick.id ? 'cover-item--waiting' : 'cover-item--dimmed';
    return `<button type="button" class="cover-item ${cls}" data-i="${i}" ${r.pick || r.over ? 'disabled' : ''}>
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
      ${res && !(res.hit && !res.pts) ? `<p class="gauntlet__result gauntlet__result--${res.hit ? 'hit' : 'miss'}" role="status">${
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
  const track = r.cur.game?.tracks[r.cur.trackIndex];
  const hint  = track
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
  dialog.querySelector('#gt-again')?.addEventListener('click', playAgain);
  dialog.showModal();
}

function resultHTML() {
  const r   = run;
  const num = n => n.toLocaleString(document.documentElement.lang, { maximumFractionDigits: 2 });
  const box = (key, val) => `<div class="stat-box"><span class="stat-box__val">${val}</span><span class="stat-box__lbl">${t(key)}</span></div>`;
  return `<button type="button" class="modal__close-x" id="gt-close" aria-label="${t('btn_close')}">&times;</button>
    <h2 class="gauntlet__title" id="gt-result-title">${t(r.quitted ? 'gauntlet_quitted' : 'gauntlet_over')}</h2>
    <p class="gauntlet__total">${fmtNum(r.points)} <span>${t('gauntlet_points')}</span></p>
    <div class="gauntlet__boxes">
      ${box('gauntlet_hits', r.hits)}${box('gauntlet_best_streak', r.bestStreak)}${box('gauntlet_max_rank', `<img src="${rankImg(r.maxRank)}" alt="${GT_RANKS[r.maxRank].id}">`)}
      ${box('gauntlet_avg_mult', r.hits ? '×' + num(r.multSum / r.hits) : '–')}${box('gauntlet_avg_time', r.hits ? num(r.timeMs / r.hits / 1000) + ' s' : '–')}${box('gauntlet_chests', r.chests)}
    </div>
    ${r.chests ? `<p class="gauntlet__keys">${t('gauntlet_chosen')}: ${Object.entries(r.chosen).filter(([, n]) => n).map(([o, n]) => `${t('gauntlet_' + o)} ×${n}`).join(' · ') || '–'}</p>` : ''}
    ${r.swapped ? `<p class="gauntlet__keys">${t('gauntlet_swapped').replace('{n}', r.swapped)}</p>` : ''}
    ${ticketsLeftHTML()}
    ${tickets < 1 ? farmHTML() : `<button class="btn gauntlet__cta" id="gt-again">${t('gauntlet_again')} <span class="gauntlet__cost">−1 <img src="${GT_IMG('ticket')}" alt="ticket"></span></button>`}`;
}

// ─── Arranque ─────────────────────────────────────────────────────────────────

document.addEventListener('keydown', e => {
  if (view !== 'play' || !run || document.querySelector('#gt-result[open]') || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  if (isChoosing(run) && !document.querySelector('#cc-ok, .modal--open')) {
    if (/^[12]$/.test(e.key)) chooseChest(chestOptions(run)[e.key - 1]);
    return;
  }
  if (document.querySelector('#cc-ok, .modal--open') || e.target.matches('input, a, button:not(.cover-item, .play-btn)')) return;
  if (/^[1-4]$/.test(e.key) && run.cur)  { const i = e.key - 1; guess(run.cur.covers[i], centerOf($root.querySelectorAll('.cover-item')[i])); }
  else if (e.key === ' ')                { e.preventDefault(); togglePlayback(); }
  else if (e.key === 'Enter' && (run.result || run.over)) { e.preventDefault(); advance(); }
});

const TUTORIAL_KEY = 'ostquest_tutorial_gauntlet';   // la ayuda se abre sola la primera vez

(async () => {
  await siteAuthReady;
  initVolumeControl();
  // El worker vuelve a comprobar el rol en cada petición; esto solo evita enseñar el modo
  if (authGetProfile()?.is_gm !== true) view = 'locked';
  else {
    setTickets(authGetProfile().tickets);
    await loadSaved();
  }
  render();
  initTutorialPanel(TUTORIAL_KEY);
  if (view === 'locked') document.getElementById('btn-help').hidden = true;
  else if (!localStorage.getItem(TUTORIAL_KEY)) { setTutorialPanel(true); localStorage.setItem(TUTORIAL_KEY, '1'); }
  document.addEventListener('langchange', render);
})();
