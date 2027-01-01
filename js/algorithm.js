// Group selection algorithm — used by update.js (generates games.json) and game.js (GM mode)

// Un juego de la misma franquicia (campo `franchise`) que otro ya elegido en el grupo tiene su peso
// multiplicado por esto: muy improbable, pero posible si no hay alternativa (p. ej. un especial de Star Wars)
const FRANCHISE_PENALTY = 0.05;

const WEIGHTS = {
  strict: { year: 0.55, tags: 0.35, random: 0.10 },
  normal: { year: 0.30, tags: 0.15, random: 0.55 },
};

function getYearScore(a, b) {
  const diff = Math.abs((a.year || 2000) - (b.year || 2000));
  return Math.max(0, 1 - diff / 7);
}

function getTagScore(tagsA, tagsB) {
  if (!tagsA.length || !tagsB.length) return 0;
  const setA   = new Set(tagsA);
  const shared = tagsB.filter(t => setA.has(t)).length;
  const union  = new Set([...tagsA, ...tagsB]).size;
  return shared / union;
}

// track: the specific track being played (answer); null for candidates (union of all track tags)
function effectiveTags(game, track = null) {
  const base = new Set(game.tags || []);
  if (track) {
    // Respuesta: tags del track concreto que se está jugando
    for (const tag of (track.tags || [])) base.add(tag);
  } else {
    // Señuelos: unión de tags de todos los tracks del juego
    for (const t of (game.tracks || [])) {
      for (const tag of (t.tags || [])) base.add(tag);
    }
  }
  return [...base];
}

// Weighted random sample without replacement.
// answerEffTags: precomputed effective tags for the answer (game.tags + 'lyrics' if applicable)
// rng: function returning a float in [0, 1) — seededRng() or Math.random
// already: otros juegos ya elegidos para el grupo (además de la respuesta), para la penalización de franquicia
function weightedPickN(candidates, answer, answerEffTags, weights, rng, count, already = []) {
  const scored = candidates.map(c => ({
    c,
    w: Math.max(
      getYearScore(answer, c)                      * weights.year  +
      getTagScore(answerEffTags, effectiveTags(c))  * weights.tags  +
      rng()                                         * weights.random,
      0.001
    )
  }));

  // Franquicias ya presentes en el grupo; se actualiza con cada elección
  const franchises = new Set([answer, ...already].map(g => g.franchise).filter(Boolean));
  const weightOf   = x => x.c.franchise && franchises.has(x.c.franchise) ? x.w * FRANCHISE_PENALTY : x.w;

  const result = [];
  for (let n = 0; n < count && scored.length > 0; n++) {
    const total = scored.reduce((s, x) => s + weightOf(x), 0);
    let r = rng() * total, idx = scored.length - 1;
    for (let i = 0; i < scored.length; i++) {
      r -= weightOf(scored[i]);
      if (r <= 0) { idx = i; break; }
    }
    result.push(scored[idx].c);
    if (scored[idx].c.franchise) franchises.add(scored[idx].c.franchise);
    scored.splice(idx, 1);
  }
  return result;
}

// Pista que le toca a un señuelo: al azar entre las que más tags de pista comparten con la que suena
// (si suena una con letra, una con letra; sin coincidencias, cualquiera). Decide su portada si es de un
// DLC y lo que suena en su modal. Al elegirse igual que la de la respuesta, ver un DLC no da pistas.
// allowed: índices permitidos en un especial (opcional)
function pickDecoyTrack(decoy, answerTrack, rng, allowed = null) {
  const idxs   = allowed && allowed.length ? allowed : decoy.tracks.map((_, i) => i);
  const wanted = answerTrack?.tags || [];
  const shared = i => (decoy.tracks[i].tags || []).filter(tag => wanted.includes(tag)).length;
  const best   = Math.max(...idxs.map(shared));
  const pool   = idxs.filter(i => shared(i) === best);
  return pool[Math.floor(rng() * pool.length)];
}

// { id: índice de pista } de los señuelos; los que no salen usan la primera, para no engordar games.json
function pickDecoyTracks(decoys, answerTrack, rng, trackIndexes = null) {
  const res = {};
  for (const d of decoys) {
    const i = pickDecoyTrack(d, answerTrack, rng, trackIndexes ? trackIndexes(d) : null);
    if (i) res[d.id] = i;
  }
  return res;
}

// ── Generación de la quest de un día (la usa update.js para games.json) ──────────
// Determinista: la misma fecha, base de datos y pool dan siempre la misma quest.

function seededRng(seed) {
  let s = seed;
  return function () {
    s |= 0; s = s + 0x6D2B79F5 | 0;
    let t = Math.imul(s ^ s >>> 15, 1 | s);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

function dateToSeed(dateStr) {
  let hash = 0;
  for (let i = 0; i < dateStr.length; i++) {
    hash = ((hash << 5) - hash) + dateStr.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
}

function seededShuffle(arr, rng) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Tres grupos { answerId, coverIds, trackIndex, decoyTracks? } elegidos de `pool` (toda la base o la de un especial).
// trackIndexes(game) opcional: índices de las pistas que pueden sonar (en especiales que solo
// incluyen algunas pistas de un juego, p. ej. por compositor); sin él, cualquiera.
function generateGameForDate(dateStr, pool, trackIndexes = null) {
  const seed = dateToSeed(dateStr);
  const rng  = seededRng(seed);
  const decoyRng = seededRng(dateToSeed(dateStr + '#decoys'));  // aparte, para no alterar los grupos
  const used = new Set();
  const groups = [];
  const shuffled = seededShuffle(pool, rng);

  const strictGroupIndex = Math.floor(rng() * 3);

  for (let gi = 0; gi < 3; gi++) {
    let answer = null;
    for (const g of shuffled) {
      if (!used.has(g.id)) { answer = g; break; }
    }
    if (!answer) break;
    used.add(answer.id);

    const allowed       = trackIndexes ? trackIndexes(answer) : null;
    const trackIndex    = allowed && allowed.length
      ? allowed[Math.floor(rng() * allowed.length)]
      : Math.floor(rng() * answer.tracks.length);
    const answerEffTags = effectiveTags(answer, answer.tracks[trackIndex]);

    const weights    = gi === strictGroupIndex ? WEIGHTS.strict : WEIGHTS.normal;
    const candidates = pool.filter(g => !used.has(g.id) && Math.abs(g.pop - answer.pop) <= 1);

    let distractors = weightedPickN(candidates, answer, answerEffTags, weights, rng, 3);

    if (distractors.length < 3) {
      const distIds = new Set(distractors.map(d => d.id));
      const fallback = pool.filter(g => !used.has(g.id) && !distIds.has(g.id));
      const extra    = weightedPickN(fallback, answer, answerEffTags, WEIGHTS.normal, rng, 3 - distractors.length, distractors);
      distractors    = [...distractors, ...extra];
    }

    distractors.forEach(d => used.add(d.id));
    const decoyTracks = pickDecoyTracks(distractors, answer.tracks[trackIndex], decoyRng, trackIndexes);
    groups.push({
      answerId: answer.id,
      coverIds: seededShuffle([answer, ...distractors], rng).map(g => g.id),
      trackIndex,
      ...(Object.keys(decoyTracks).length && { decoyTracks }),
    });
  }

  return groups;
}

// La usa también el worker, para el modo desafío (auth/src/routes/gauntlet.js)
if (typeof module !== 'undefined') module.exports = { WEIGHTS, effectiveTags, weightedPickN, pickDecoyTracks, seededShuffle };
