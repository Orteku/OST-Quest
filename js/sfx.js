// Oesti Quest — Efectos de sonido del modo desafío. Sintetizados al momento, sin archivos.
// Van al volumen del juego y suenan encima de la canción, así que son cortos y flojos.
// Para oír uno desde la consola: sfx('rankUp', { rank: 4, sword: true })

let _sfxCtx = null, _sfxOut = null, _sfxNoise = null;

// Nota: f frecuencia, to frecuencia final (si se desliza), at retraso, len duración (s), vol 0-1, cut filtro de graves
function _tone({ f, to, at = 0, len = 0.3, vol = 0.2, type = 'triangle', cut }) {
  const osc = _sfxCtx.createOscillator(), when = _sfxCtx.currentTime + at;
  osc.type = type;
  osc.frequency.setValueAtTime(f, when);
  if (to) osc.frequency.exponentialRampToValueAtTime(to, when + len);
  _play(osc, when, len, vol, cut && ['lowpass', cut]);
}

// Ruido filtrado: filter = [tipo, frecuencia]
function _noise({ at = 0, len = 0.1, vol = 0.1, filter }) {
  if (!_sfxNoise) {
    _sfxNoise = _sfxCtx.createBuffer(1, _sfxCtx.sampleRate, _sfxCtx.sampleRate);
    const data = _sfxNoise.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  }
  const src = _sfxCtx.createBufferSource();
  src.buffer = _sfxNoise;
  _play(src, _sfxCtx.currentTime + at, len, vol, filter);
}

function _play(src, when, len, vol, filter) {
  const gain = _sfxCtx.createGain();
  gain.gain.setValueAtTime(0.0001, when);
  gain.gain.exponentialRampToValueAtTime(vol, when + 0.008);
  gain.gain.exponentialRampToValueAtTime(0.0001, when + len);
  let node = src;
  if (filter) {
    const f = _sfxCtx.createBiquadFilter();
    [f.type, f.frequency.value] = filter;
    node = node.connect(f);
  }
  node.connect(gain).connect(_sfxOut);
  src.start(when); src.stop(when + len + 0.02);
}

// Una nota por rango de estilo, de D a SSS: cuanto más alto, más agudo
const _RANK_NOTES = [440, 523, 587, 698, 784, 932, 1047];

const SFX = {
  // at: retraso, para no pisar otro sonido
  rankUp({ rank = 1, sword = false }) {
    const f = _RANK_NOTES[rank];
    _tone({ f, len: 0.16, vol: 0.16 });
    _tone({ f: f * 1.5, at: 0.07, len: 0.3, vol: 0.16 });
    if (rank >= 4) _tone({ f: f * 2, at: 0.14, len: 0.4, vol: 0.12 });   // S, SS y SSS: una nota más
    if (sword) for (const [k, at] of [[3, 0.1], [4, 0.16]]) _tone({ f: f * k, at, len: 0.45, vol: 0.035, type: 'sine' });
  },
  rankDown({ rank = 0, at = 0 }) {
    const f = _RANK_NOTES[rank] / 1.5;
    _tone({ f: f * 1.25, to: f * 0.8, at, len: 0.24, vol: 0.12, type: 'sine' });
  },
  lifeLost() {
    for (const [f, at] of [[330, 0], [220, 0.08], [147, 0.16]]) _tone({ f, at, len: 0.35, vol: 0.2, type: 'sawtooth', cut: 1800 });
  },
  // Golpe sordo: el escudo para el fallo
  shieldBlock() {
    _tone({ f: 170, to: 70, len: 0.28, vol: 0.4, type: 'sine' });
    _noise({ len: 0.12, vol: 0.25, filter: ['lowpass', 420] });
  },
  swordLost({ at = 0 }) {
    _tone({ f: 1500, to: 620, at, len: 0.22, vol: 0.07 });
    _tone({ f: 2240, to: 1000, at: at + 0.03, len: 0.16, vol: 0.035 });
  },
  sword() {
    _tone({ f: 1175, len: 0.3, vol: 0.18 });
    _tone({ f: 1760, at: 0.07, len: 0.35, vol: 0.18 });
  },
  shield() {
    _tone({ f: 262, len: 0.22, vol: 0.22 });
    _tone({ f: 392, at: 0.06, len: 0.4, vol: 0.18 });
    _noise({ len: 0.06, vol: 0.12, filter: ['lowpass', 900] });
  },
  // Monedas
  points() {
    for (const [f, d] of [[1319, 0], [1568, 0.07], [2093, 0.14]]) _tone({ f, at: d, len: 0.22, vol: 0.1 });
  },
  // Cerrojo, tapa y fanfarria
  chest({ at = 0 }) {
    _noise({ at, len: 0.05, vol: 0.2, filter: ['lowpass', 1500] });
    _tone({ f: 95, to: 190, at: at + 0.05, len: 0.2, vol: 0.14, type: 'sawtooth', cut: 700 });
    for (const [f, d] of [[523, 0.2], [659, 0.3], [784, 0.4], [1047, 0.52]]) _tone({ f, at: at + d, len: 0.35, vol: 0.22 });
  },
  // Papel que se corta y una campanita
  ticket({ at = 0 }) {
    _noise({ at, len: 0.05, vol: 0.13, filter: ['highpass', 2500] });
    _noise({ at: at + 0.06, len: 0.1, vol: 0.13, filter: ['highpass', 3500] });
    _tone({ f: 988, at: at + 0.15, len: 0.35, vol: 0.08, type: 'sine' });
  },
  // Última vida: notas que bajan despacio
  gameOver({ at = 0 }) {
    for (const [f, d] of [[392, 0], [330, 0.32], [262, 0.64]]) _tone({ f, at: at + d, len: 0.5, vol: 0.16 });
    _tone({ f: 196, to: 98, at: at + 1, len: 1.4, vol: 0.2, type: 'sawtooth', cut: 600 });
  },
  error() {
    _tone({ f: 196, len: 0.11, vol: 0.12, type: 'square', cut: 900 });
    _tone({ f: 165, at: 0.13, len: 0.16, vol: 0.12, type: 'square', cut: 900 });
  },
};

function sfx(name, opts = {}) {
  if (!gameVolume) return;
  try {
    _sfxCtx ??= new AudioContext();
    if (_sfxCtx.state === 'suspended') _sfxCtx.resume();
    _sfxOut ??= _sfxCtx.createGain();
    _sfxOut.connect(_sfxCtx.destination);
    _sfxOut.gain.value = gameVolume / 100;
    SFX[name](opts);
  } catch (e) { console.warn('sfx', name, e); }
}
