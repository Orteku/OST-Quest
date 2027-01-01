// Rutas del bestiario, el editor de la base de juegos (knowledge/bestiary.html). Solo para cuentas con el rol GM
// (columna is_gm de player_accounts, que se activa a mano en Supabase).
//
// El editor tiene su propia sesión: un token de 12 horas con purpose 'gm', que no sirve como sesión
// del juego (requireAuth rechaza los tokens con purpose) y viceversa. En cada petición se vuelve a
// mirar is_gm en la base de datos: quitar el rol corta el acceso al momento, aunque haya sesión abierta.
import { json } from '../lib/cors.js';
import { signJwt, verifyJwt } from '../lib/jwt.js';
import { checkCredentials } from './email.js';

const GM_SESSION_SECONDS = 12 * 3600;
const MAX_ROWS = 5000;  // muy por encima de lo real; evita peticiones desmesuradas
const LANG_RE  = /^[a-z]{2}$/;

async function requireGm(request, env, db) {
  const auth    = request.headers.get('Authorization') || '';
  const payload = auth.startsWith('Bearer ') ? await verifyJwt(auth.slice(7), env.JWT_SECRET) : null;
  if (payload?.purpose !== 'gm') return [null, json({ error: 'unauthorized' }, 401, request)];
  const user = await db.getUserById(payload.sub);
  if (user?.is_gm !== true) return [null, json({ error: 'not_gm' }, 403, request)];
  return [user, null];
}

// Filas que manda el editor: array de objetos y de tamaño razonable
function rowsFrom(body) {
  const rows = body?.rows;
  return Array.isArray(rows) && rows.length <= MAX_ROWS && rows.every(r => r && typeof r === 'object' && !Array.isArray(r))
    ? rows : null;
}

// Lista de ids de juego a borrar (opcional en el cuerpo: si falta, no se borra nada)
function gameIdsFrom(value) {
  const ids = value ?? [];
  return Array.isArray(ids) && ids.length <= MAX_ROWS && ids.every(id => Number.isInteger(id) && id >= 0) ? ids : null;
}

// Id de una fila de editor_specials (número o texto, según cómo se creó la columna)
function isRowId(id) {
  return Number.isInteger(id) || (typeof id === 'string' && id.length > 0 && id.length <= 64);
}

async function readBody(request) {
  try { return await request.json(); } catch { return null; }
}

// POST /gm/login  { login, password }  →  { token, username }
export async function handleGmLogin(request, env, db) {
  const body = await readBody(request);
  if (!body) return json({ error: 'invalid_json' }, 400, request);
  const [user, err] = await checkCredentials(request, env, db, body);
  if (err) return err;
  if (user.is_gm !== true) return json({ error: 'not_gm' }, 403, request);
  const token = await signJwt({ sub: user.id, purpose: 'gm' }, env.JWT_SECRET, GM_SESSION_SECONDS);
  return json({ token, username: user.username }, 200, request);
}

// GET /gm/games
export async function handleGmGetGames(request, env, db) {
  const [, err] = await requireGm(request, env, db);
  if (err) return err;
  return json(await db.getEditorGames(), 200, request);
}

// POST /gm/games/upsert  { rows, deleteIds }  — "Guardar": sube los juegos nuevos y modificados y borra los quitados
export async function handleGmSaveGames(request, env, db) {
  const [, err] = await requireGm(request, env, db);
  if (err) return err;
  const body      = await readBody(request);
  const rows      = rowsFrom(body);
  const deleteIds = gameIdsFrom(body?.deleteIds);
  if (!rows || !deleteIds || !rows.every(r => Number.isInteger(r.id) && r.id >= 0)) return json({ error: 'invalid_rows' }, 400, request);
  if (deleteIds.length) await db.deleteEditorGames(deleteIds);
  if (rows.length)      await db.upsertEditorGames(rows);
  return json({ ok: true, count: rows.length, deleted: deleteIds.length }, 200, request);
}

// GET /gm/translations?lang=es
export async function handleGmGetTranslations(request, env, db) {
  const [, err] = await requireGm(request, env, db);
  if (err) return err;
  const lang = new URL(request.url).searchParams.get('lang') || '';
  if (!LANG_RE.test(lang)) return json({ error: 'invalid_lang' }, 400, request);
  return json(await db.getEditorTranslations(lang), 200, request);
}

// POST /gm/translations  { rows: [{ game_id, lang, name }], lang, deleteIds: [game_id] }
// deleteIds borra las traducciones de esos juegos en el idioma lang
export async function handleGmSaveTranslations(request, env, db) {
  const [, err] = await requireGm(request, env, db);
  if (err) return err;
  const body      = await readBody(request);
  const rows      = rowsFrom(body);
  const deleteIds = gameIdsFrom(body?.deleteIds);
  if (!rows || !deleteIds || !rows.every(r => Number.isInteger(Number(r.game_id)) && LANG_RE.test(r.lang) && typeof r.name === 'string')) {
    return json({ error: 'invalid_rows' }, 400, request);
  }
  if (deleteIds.length) {
    if (!LANG_RE.test(body?.lang || '')) return json({ error: 'invalid_lang' }, 400, request);
    await db.deleteEditorTranslations(body.lang, deleteIds);
  }
  if (rows.length) await db.upsertEditorTranslations(rows);
  return json({ ok: true, count: rows.length, deleted: deleteIds.length }, 200, request);
}

// GET /gm/specials
export async function handleGmGetSpecials(request, env, db) {
  const [, err] = await requireGm(request, env, db);
  if (err) return err;
  return json(await db.getEditorSpecials(), 200, request);
}

// POST /gm/specials  { deleteIds: [id], update: [fila con id], insert: [fila sin id] }  →  lista actualizada
export async function handleGmSaveSpecials(request, env, db) {
  const [, err] = await requireGm(request, env, db);
  if (err) return err;
  const body      = await readBody(request);
  const deleteIds = Array.isArray(body?.deleteIds) && body.deleteIds.every(isRowId) ? body.deleteIds : null;
  const update    = rowsFrom({ rows: body?.update ?? [] });
  const insert    = rowsFrom({ rows: body?.insert ?? [] });
  if (!deleteIds || !update || !insert || !update.every(r => isRowId(r.id))) {
    return json({ error: 'invalid_rows' }, 400, request);
  }
  await db.saveEditorSpecials({ deleteIds, update, insert: insert.map(({ id, ...row }) => row) });
  return json(await db.getEditorSpecials(), 200, request);
}

// POST /gm/link-status  { urls: [url], sniff? }  →  [{ url, status } | { url, error: 'timeout' | 'network' | 'invalid' }]
// Con sniff: true pide los primeros bytes y añade { type: content-type, format: formato real (detectFormat) }
// "Comprobar enlaces" del bestiario: el navegador sabe si una pista suena, pero no ve el código HTTP de
// archive.org ni de KHInsider (CORS) ni los primeros bytes del archivo: aquí se piden el código y el formato real.
const LINK_BATCH   = 8;      // cada URL puede gastar HEAD + GET y redirecciones: lejos del límite de subpeticiones
const LINK_TIMEOUT = 10000;
const LINK_HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; OestiQuestChecker/1.0)' };

// Formato real por los primeros bytes (la extensión puede mentir: un MP4 llamado .mp3)
const SNIFF_BYTES = 64;
function detectFormat(b) {
  const s = String.fromCharCode(...b.slice(0, 12));
  if (s.startsWith('ID3')) return 'mp3';
  if (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0) return ((b[1] >> 1) & 3) === 0 ? 'aac' : 'mp3';
  if (s.slice(4, 8) === 'ftyp') return /^M4[AB]/.test(s.slice(8, 12)) ? 'm4a' : 'mp4';
  if (s.startsWith('OggS')) return 'ogg';
  if (s.startsWith('fLaC')) return 'flac';
  if (s.startsWith('RIFF') && s.slice(8, 12) === 'WAVE') return 'wav';
  if (b[0] === 0x1A && b[1] === 0x45 && b[2] === 0xDF && b[3] === 0xA3) return 'webm';
  if (s.trimStart().startsWith('<')) return 'html';
  return null;
}
async function sniffLink(u) {
  const res = await fetch(u.href, { redirect: 'follow', headers: { ...LINK_HEADERS, Range: `bytes=0-${SNIFF_BYTES - 1}` }, signal: AbortSignal.timeout(LINK_TIMEOUT) });
  const out = { status: res.status, type: (res.headers.get('content-type') || '').split(';')[0].trim() };
  if (!res.ok || !res.body) { res.body?.cancel(); return out; }
  // Se leen solo los primeros bytes aunque el servidor ignore el Range y mande el archivo entero
  const reader = res.body.getReader();
  const buf = new Uint8Array(SNIFF_BYTES);
  let n = 0;
  try {
    while (n < SNIFF_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, SNIFF_BYTES - n);
      buf.set(value.subarray(0, take), n);
      n += take;
    }
  } finally { reader.cancel().catch(() => {}); }
  return { ...out, format: detectFormat(buf.subarray(0, n)) };
}

async function linkStatus(url, sniff) {
  let u;
  try { u = new URL(url); } catch { return { url, error: 'invalid' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { url, error: 'invalid' };
  const attempt = async (method, extra = {}) => {
    const res = await fetch(u.href, { method, redirect: 'follow', headers: { ...LINK_HEADERS, ...extra }, signal: AbortSignal.timeout(LINK_TIMEOUT) });
    res.body?.cancel();
    return res.status;
  };
  try {
    if (sniff) return { url, ...(await sniffLink(u)) };
    let status = await attempt('HEAD').catch(() => null);
    // Hay servidores que rechazan HEAD pero sirven GET: se reintenta pidiendo un solo byte
    if (status === null || [403, 405, 501].includes(status)) status = await attempt('GET', { Range: 'bytes=0-0' });
    return { url, status };
  } catch (e) {
    return { url, error: e?.name === 'TimeoutError' ? 'timeout' : 'network' };
  }
}

export async function handleGmLinkStatus(request, env, db) {
  const [, err] = await requireGm(request, env, db);
  if (err) return err;
  const body = await readBody(request);
  const urls = body?.urls;
  if (!Array.isArray(urls) || !urls.length || urls.length > LINK_BATCH || !urls.every(u => typeof u === 'string' && u.length <= 2000)) {
    return json({ error: 'invalid_urls' }, 400, request);
  }
  return json(await Promise.all(urls.map(u => linkStatus(u, body.sniff === true))), 200, request);
}

// GET /gm/achievements  →  textos de los logros (editor_achievements)
export async function handleGmGetAchievements(request, env, db) {
  const [, err] = await requireGm(request, env, db);
  if (err) return err;
  return json(await db.getEditorAchievements(), 200, request);
}

// POST /gm/achievements  { rows: [{ id, sort, hidden, image, name_es, desc_es, name_en, desc_en, title_es?, title_en? }] }
// title_*: título que da el logro ('' = no da título). Solo textos, imagen y oculto: qué logros existen y cuándo se conceden sigue en el código.
// No borra: un logro se quita en js/achievements.js y en el worker, no desde el bestiario.
const ACH_ID_RE   = /^[a-z0-9_-]{1,64}$/;
const ACH_TEXT    = ['image', 'name_es', 'desc_es', 'name_en', 'desc_en'];
const ACH_TITLE   = ['title_es', 'title_en'];
function achievementRow(r) {
  if (!ACH_ID_RE.test(r?.id || '') || typeof r.hidden !== 'boolean' || !Number.isInteger(r.sort)) return null;
  if (!ACH_TEXT.every(k => typeof r[k] === 'string' && r[k].length <= 500)) return null;
  const row = { id: r.id, sort: r.sort, hidden: r.hidden, updated_at: new Date().toISOString() };
  for (const k of ACH_TEXT) row[k] = r[k];
  for (const k of ACH_TITLE) {
    if (r[k] === undefined) continue;   // un bestiario abierto de antes no los manda: no se tocan
    if (typeof r[k] !== 'string' || r[k].length > 200) return null;
    row[k] = r[k];
  }
  return row;
}
export async function handleGmSaveAchievements(request, env, db) {
  const [, err] = await requireGm(request, env, db);
  if (err) return err;
  const rows = rowsFrom(await readBody(request))?.map(achievementRow);
  if (!rows || !rows.length || rows.some(r => !r)) return json({ error: 'invalid_rows' }, 400, request);
  await db.upsertEditorAchievements(rows);
  return json({ ok: true, count: rows.length }, 200, request);
}
