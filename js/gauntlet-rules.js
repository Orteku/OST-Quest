// Oesti Quest — Reglas del modo desafío. Las comparten el navegador (js/gauntlet.js) y el worker
// (auth/src/routes/gauntlet.js), que es el que lleva la run: al cambiar algo aquí hay que publicar los dos.

const GT = {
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

// ─── Marcador ─────────────────────────────────────────────────────────────────

// Lo que se lleva en una run, al empezar
const newScore = () => ({
  lives: GT.lives, shield: false, sword: false, streak: 0, style: 0, points: 0,
  hits: 0, bestStreak: 0, maxRank: 0, multSum: 0, timeMs: 0, chests: 0, chosen: { sword: 0, shield: 0, points: 0 },
});

const rankIndex = style => Math.min(GT_RANKS.length - 1, Math.floor(style / 100));

// Lo que multiplica los puntos ahora mismo: el rango y, si se lleva, la espada
const currentMult = r => GT_RANKS[rankIndex(r.style)].mult * (r.sword ? GT.swordPoints : 1);

// Baja la barra lo que toca en esos segundos. A pasos cortos: cada rango baja a su velocidad
function decayStyle(r, secs) {
  while (secs > 0 && r.style > 0) {
    const step = Math.min(secs, 0.1);
    r.style = Math.max(0, r.style - GT_RANKS[rankIndex(r.style)].decay * (r.sword ? GT.swordDecay : 1) * step);
    secs -= step;
  }
}

// Apunta una respuesta. secs: lo que ha tardado (null si la canción no llegó a sonar).
// → lo que ha pasado, para pintarlo. before y after: rango antes y después
function scoreAnswer(r, hit, secs) {
  const before = rankIndex(r.style);
  if (!hit) {
    const blocked = r.shield, swordLost = r.sword;
    r.streak = 0;
    r.style  = Math.max(0, r.style - 100 * (blocked ? GT.shieldRanks : GT.missRanks));
    r.shield = r.sword = false;
    if (!blocked) r.lives--;
    return { hit, blocked, swordLost, before, after: rankIndex(r.style) };
  }
  // Cuenta el multiplicador del momento de responder
  const mult = currentMult(r), pts = Math.round(GT.points * mult);
  const gain = secs === null ? GT.gainMin : Math.max(GT.gainMin, GT.gainMax - GT.gainSlope * secs);
  r.style = Math.min(GT_STYLE_MAX, r.style + gain * (r.sword ? GT.swordGain : 1));
  const after = rankIndex(r.style);
  if (after > before) r.style = Math.max(r.style, after * 100 + GT.rankCushion);
  r.points += pts; r.multSum += mult; r.hits++; r.streak++;
  r.timeMs    += Math.round((secs || 0) * 1000);
  r.bestStreak = Math.max(r.bestStreak, r.streak);
  r.maxRank    = Math.max(r.maxRank, after);
  const chest  = r.streak % GT.chestEvery === 0;
  if (chest) r.chests++;
  return { hit, pts, mult, before, after, ...(chest && { chest: 'pending' }) };
}

// Lo que ya se tiene se cambia por puntos; con las dos cosas queda una sola carta de puntos
const chestOptions = r => r.sword && r.shield ? ['points'] : [r.sword ? 'points' : 'sword', r.shield ? 'points' : 'shield'];

function takeChest(r, option) {
  if (option === 'points') r.points += GT.chestPoints;
  else r[option] = true;
  r.chosen[option]++;
}

// El worker lo importa; en el navegador no hay module
if (typeof module !== 'undefined') module.exports = { GT, GT_RANKS, newScore, rankIndex, currentMult, decayStyle, scoreAnswer, chestOptions, takeChest };
