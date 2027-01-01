// ─── Config ───────────────────────────────────────────────────────────────────

const AUTH_URL  = 'https://auth.oestiquest.com';
const _JWT_KEY  = 'ostquest_jwt';
const _USER_KEY = 'ostquest_user';

// Cloudflare Turnstile (anti-bots) en el registro. La clave de sitio es pública; el secreto vive en el Worker.
const _TS_SITEKEY = '0x4AAAAAAGC90ORRKTyyXy3o';
let _tsPromise = null;
let _tsWidgetId = null;
let _tsToken    = null;
let _tsFailed   = false;   // el widget dio error (o no cargó): esperar no sirve, hay que recargar

function _loadTurnstile() {
  return _tsPromise ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.onload = () => resolve(window.turnstile);
    s.onerror = () => { _tsPromise = null; reject(new Error('turnstile_load')); };
    document.head.appendChild(s);
  });
}

// Pinta el widget en el hueco #auth-turnstile del modal (solo se muestra si hace falta interacción).
// action: 'register' o 'recover', la misma que espera el Worker en ese endpoint
async function _mountTurnstile(action) {
  const box = document.getElementById('auth-turnstile');
  _tsWidgetId = null; _tsToken = null; _tsFailed = false;
  if (!box) return;
  try {
    const ts = await _loadTurnstile();
    if (!document.getElementById('auth-turnstile')) return;
    _tsWidgetId = ts.render(box, {
      sitekey: _TS_SITEKEY,
      action,
      appearance: 'interaction-only',
      theme: document.body.classList.contains('theme--light') ? 'light' : 'dark',
      callback: token => { _tsToken = token; _tsFailed = false; },
      'expired-callback': () => { _tsToken = null; },
      'error-callback': () => { _tsToken = null; _tsFailed = true; },
    });
  } catch { _tsFailed = true; }
}

// Lee el token del widget o avisa de que aún se está verificando. Tras usarlo hay que llamar a _resetTurnstile()
function _takeTurnstileToken() {
  if (!_tsToken) { _showErr(t(_tsFailed ? 'auth_error_captcha' : 'auth_error_captcha_wait')); return null; }
  return _tsToken;
}
function _resetTurnstile() {
  _tsToken = null;   // cada token vale una sola vez
  if (_tsWidgetId !== null) try { window.turnstile.reset(_tsWidgetId); } catch {}
}

// ─── State ────────────────────────────────────────────────────────────────────

let _token             = null;   // JWT string
let _profile            = null;   // { id, username, email, provider }
let _cachedAchievements = [];     // último fetch de logros del usuario
let _serverStats        = null;   // estadísticas de /scores/stats para la tarjeta del perfil
let _achGridRender      = null;   // repinta la sección de trofeos del perfil (cuando está en pantalla)
document.addEventListener('langchange', () => _achGridRender?.());

// ─── API helper ───────────────────────────────────────────────────────────────

async function _apiFetch(path, method = 'GET', body = null, overrideToken = null) {
  const headers = { 'Content-Type': 'application/json' };
  const tok = overrideToken ?? _token;
  if (tok) headers['Authorization'] = `Bearer ${tok}`;
  try {
    const res = await fetch(AUTH_URL + path, {
      method, headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    data.__status = res.status;
    return data;
  } catch { return { __networkError: true }; }
}

// El perfil se pide en cuanto carga el script, en paralelo con las traducciones; authInit reutiliza la respuesta
const _savedJwt   = localStorage.getItem(_JWT_KEY);
const _mePrefetch = _savedJwt ? _apiFetch('/auth/me', 'GET', null, _savedJwt) : null;

// ─── Persistencia de sesión ───────────────────────────────────────────────────

function _saveSession(token, user) {
  _token   = token;
  _profile = user;
  _historyPromise = null;  // el historial guardado era de la sesión anterior
  localStorage.setItem(_JWT_KEY,  token);
  localStorage.setItem(_USER_KEY, JSON.stringify(user));
}

function _clearSession() {
  _token   = null;
  _profile = null;
  _historyPromise = null;
  localStorage.removeItem(_JWT_KEY);
  localStorage.removeItem(_USER_KEY);
}

// ─── Init ─────────────────────────────────────────────────────────────────────

async function authInit() {
  document.getElementById('btn-auth')?.addEventListener('click', e => {
    e.stopPropagation();
    if (_token && _profile?.username) _openDrop();
    else if (_token && !_profile) openUsernameModal();  // token pendiente
    else openAuthModal();
  });
  document.getElementById('auth-modal')?.addEventListener('click', e => {
    if (e.target.id === 'auth-modal') closeAuthModal();
  });

  // Escuchar el callback del popup OAuth
  window.addEventListener('message', _handleOAuthMessage);

  // Error del login social cuando no se pudo usar el popup: oauth-callback.html vuelve a /?auth_error=…
  const authError = new URLSearchParams(location.search).get('auth_error');
  if (authError) {
    history.replaceState(null, '', location.pathname + location.hash);
    showToast(authError === 'provider_already_linked' ? t('auth_error_provider_taken') : t('auth_error_generic'), 'error');
  }

  // Token pendiente si el popup fue bloqueado (fallback redirect)
  const pending = sessionStorage.getItem('oauth_pending_token');
  if (pending) {
    sessionStorage.removeItem('oauth_pending_token');
    await _handleNewToken(pending);
    return;
  }

  // Restaurar sesión desde localStorage
  _token = localStorage.getItem(_JWT_KEY);
  try { _profile = JSON.parse(localStorage.getItem(_USER_KEY)); } catch { _profile = null; }

  if (_token) {
    // Verificar que el token sigue siendo válido
    const data = (_mePrefetch && _token === _savedJwt) ? await _mePrefetch : await _apiFetch('/auth/me');
    if (data?.pending) {
      // Token pendiente restaurado — usuario OAuth sin username
      _renderAuthBtn();
      openUsernameModal();
      return;
    } else if (data?.id) {
      // Sesión renovada por el worker: 30 días más desde esta visita
      if (data.token) {
        _token = data.token;
        localStorage.setItem(_JWT_KEY, data.token);
        delete data.token;
      }
      _profile = data;
      localStorage.setItem(_USER_KEY, JSON.stringify(data));
      if (!data.username) { openUsernameModal(); return; }
      // En segundo plano: el juego no la espera para arrancar (ver authWhenRestored)
      _restorePromise = _restoreFromServer().catch(() => false);
      _syncAfterLogin();
    } else if (!data.__networkError) {
      // Solo cerrar sesión si el servidor rechazó el token (401/403), no por error de red
      _clearSession();
    }
  }

  _renderAuthBtn();
  document.addEventListener('langchange', _renderAuthBtn);
  if (window.PROFILE_PAGE) initProfilePage();
}

// Recupera del servidor lo ya jugado. Sin esto, un navegador nuevo (otro móvil, navegador integrado
// de una app, almacenamiento borrado…) mostraría el historial vacío y dejaría repetir la quest del día.
// Devuelve true si ha reconstruido la quest de hoy.
// Historial del servidor, pedido una sola vez por carga de página (lo usan la recuperación y la subida)
let _historyPromise = null;
function _getServerHistory() {
  return _historyPromise ??= _apiFetch('/scores/history').then(h => Array.isArray(h) ? h : null);
}

async function _restoreFromServer() {
  if (!_token || typeof loadPlayedDays !== 'function') return false;
  const history = await _getServerHistory();
  if (!Array.isArray(history) || !history.length) return false;

  const played = loadPlayedDays();
  let changed = false;
  for (const row of history) {
    if (played[row.game_date]) continue;
    played[row.game_date] = { score: row.score, total: 3, ts: row.played_at ? Date.parse(row.played_at) : null };
    changed = true;
  }
  if (changed) localStorage.setItem(PLAYED_KEY, JSON.stringify(played));

  // Reconstruir la quest de hoy necesita la base de juegos (solo está en las páginas que la cargan)
  if (typeof GAME_DB === 'undefined') return false;
  const today    = getGameDay();
  const todayRow = history.find(r => r.game_date === today);
  if (!todayRow?.results || loadDayProgress(today)) return false;

  const games  = await loadGamesJson();
  const groups = games?.[today] ? reconstructFromIds(games[today]) : [];
  if (groups.length !== 3) return false;
  // Solo se sabe qué columnas se acertaron, no qué portada se eligió en las falladas
  saveDayProgress(today, groups.map((g, i) => {
    const correct = todayRow.results[i] === '1';
    return {
      locked: false, solved: true, correct,
      pickedId:  correct ? g.answer.id : null,
      pickedPos: correct ? g.covers.findIndex(c => c.id === g.answer.id) : null,
    };
  }));
  return true;
}

let _restorePromise = Promise.resolve(false);

// Se resuelve a true si la recuperación del servidor ha reconstruido la quest de hoy
function authWhenRestored() {
  return _restorePromise;
}

// Procesa un token nuevo (tras login, registro o OAuth)
async function _handleNewToken(token) {
  const data = await _apiFetch('/auth/me', 'GET', null, token);
  if (data?.pending) {
    // Nuevo usuario OAuth — guardar token pendiente y pedir username
    _token = token;
    localStorage.setItem(_JWT_KEY, token);
    _renderAuthBtn();
    openUsernameModal();
    return;
  }
  if (!data?.id) { _showErr(t('auth_error_generic')); return; }
  _saveSession(token, data);
  if (!data.username) { openUsernameModal(); return; }
  _renderAuthBtn();
  closeAuthModal();
  // Si la quest de hoy ya se jugó en otro sitio, mostrarla terminada en vez de dejar repetirla
  if (await _restoreFromServer() && typeof initGame === 'function'
      && currentDateStr === getGameDay() && !isArchiveMode) {
    initGame(currentDateStr, false);
  }
  _syncAfterLogin();
  if (window.PROFILE_PAGE) initProfilePage();
}

// Recibe el JWT desde el popup OAuth vía postMessage
async function _handleOAuthMessage(event) {
  if (event.origin !== location.origin && event.origin !== 'https://oestiquest.com') return;
  if (event.data?.type !== 'oauth-callback') return;
  const { token, error, linked } = event.data;
  if (error) {
    const msg = error === 'provider_already_linked' ? t('auth_error_provider_taken') : t('auth_error_generic');
    if (typeof showToast === 'function') showToast(msg, 'error');
    else _showErr(msg);
    return;
  }
  if (!token) return;
  if (linked) {
    // Vínculo de proveedor completado — actualizar sesión y refrescar perfil
    _token = token;
    localStorage.setItem(_JWT_KEY, token);
    if (window.PROFILE_PAGE) {
      const data = await _apiFetch('/auth/me');
      if (data?.id) { _profile = data; localStorage.setItem(_USER_KEY, JSON.stringify(data)); }
      const settingsEl = document.getElementById('profile-settings');
      if (settingsEl) { settingsEl.innerHTML = _renderProfileHTML(true); _bindProfilePageEvents(); }
    } else {
      await openProfileModal();
    }
    if (typeof showToast === 'function') showToast(t('auth_linked_ok'));
    return;
  }
  await _handleNewToken(token);
}

// ─── Marcos de avatar ─────────────────────────────────────────────────────────
// En pruebas: cada GM elige uno en su perfil y solo se ve en su navegador (localStorage), sobre su propio avatar.
// Cuando se consigan de verdad, el marco de cada jugador vendrá del worker y del ranking.
const AVATAR_FRAMES = ['C', 'B', 'A', 'S', 'SS', 'SSS', 'vinyl'];
const _FRAME_TEST_KEY = 'ostquest_frame_test';

function _myFrame() {
  if (_profile?.is_gm !== true) return null;
  try { return localStorage.getItem(_FRAME_TEST_KEY); } catch { return null; }
}

// Adornos: una imagen abajo a la izquierda del avatar (img/ornaments/), combinable con cualquier marco.
// Solo en los sitios grandes: en la cabecera y el ranking no se distinguirían. Misma prueba que los marcos
const AVATAR_ORNAMENTS = ['pokeball', 'triforce', 'buster'];
const _ORNAMENT_TEST_KEY = 'ostquest_ornament_test';

function _myOrnament() {
  if (_profile?.is_gm !== true) return null;
  try { return localStorage.getItem(_ORNAMENT_TEST_KEY); } catch { return null; }
}

// Pone el marco y el adorno alrededor del HTML de un avatar; sin ninguno, lo deja igual
function _framed(avatarHtml, frame, ornament) {
  const hasFrame = AVATAR_FRAMES.includes(frame);
  const extra = AVATAR_ORNAMENTS.includes(ornament)
    ? `<img class="avatar-frame__ornament" data-ornament="${ornament}" src="img/ornaments/${ornament}.webp" alt="">` : '';
  if (!hasFrame) return extra ? `<span class="avatar-frame">${avatarHtml}${extra}</span>` : avatarHtml;
  const letter = frame === 'vinyl' ? '' : `<img class="avatar-frame__letter" src="img/gauntlet/rank-${frame.toLowerCase()}.webp" alt="">`;
  return `<span class="avatar-frame" data-frame="${frame}">${avatarHtml}${letter}${extra}</span>`;
}

// Selector de prueba, debajo de la tarjeta del perfil: cada marco en grande y al tamaño del ranking
function _renderFrameTest(onChange) {
  const group = document.querySelector('.pcard-group');
  if (!group || _profile?.is_gm !== true) return;
  let el = document.getElementById('frame-test');
  if (!el) {
    el = document.createElement('section');
    el.id = 'frame-test';
    el.className = 'frame-test';
    group.after(el);
    el.addEventListener('click', e => {
      const btn = e.target.closest('[data-pick]');
      if (!btn) return;
      const key = btn.dataset.kind === 'ornament' ? _ORNAMENT_TEST_KEY : _FRAME_TEST_KEY;
      try { btn.dataset.pick ? localStorage.setItem(key, btn.dataset.pick) : localStorage.removeItem(key); } catch {}
      _renderAuthBtn();
      _renderFrameTest(onChange);
      onChange();
    });
  }
  const initial = _esc((_profile.username || '?')[0].toUpperCase());
  const src     = _profile.selected_avatar && `img/achievements/${_esc(_profile.selected_avatar)}`;
  const big     = `<span class="auth-drop__avatar">${src ? `<img class="auth-drop__avatar-img" src="${src}" alt="">` : initial}</span>`;
  const small   = src ? `<img class="rank-avatar rank-avatar--img" src="${src}" alt="">` : `<span class="rank-avatar">${initial}</span>`;
  const current = _myFrame() || '';
  const currentOrnament = _myOrnament() || '';
  el.innerHTML = `<p class="profile-section-heading">${t('frame_test_title')}</p>
    <p class="profile-section-sub">${t('frame_test_sub')}</p>
    <div class="frame-test__list">${['', ...AVATAR_FRAMES].map(f => `<button type="button" class="frame-test__item" data-pick="${f}" aria-pressed="${f === current}">
      <span class="frame-test__big">${_framed(big, f)}</span><span class="frame-test__small">${_framed(small, f)}</span>
      <span class="frame-test__name">${f === '' ? t('frame_none') : f === 'vinyl' ? t('frame_vinyl') : f}</span></button>`).join('')}</div>
    <p class="profile-section-heading frame-test__heading">${t('ornament_test_title')}</p>
    <p class="profile-section-sub">${t('ornament_test_sub')}</p>
    <div class="frame-test__list">${['', ...AVATAR_ORNAMENTS].map(o => `<button type="button" class="frame-test__item" data-kind="ornament" data-pick="${o}" aria-pressed="${o === currentOrnament}">
      <span class="frame-test__big">${_framed(big, current, o)}</span>
      <span class="frame-test__name">${t(o ? `ornament_${o}` : 'ornament_none')}</span></button>`).join('')}</div>`;
}

// ─── Auth button ──────────────────────────────────────────────────────────────

function _renderAuthBtn() {
  const btn = document.getElementById('btn-auth');
  if (!btn) return;
  const loggedIn = !!(_token && _profile?.username);
  btn.classList.toggle('auth-btn--in', loggedIn);
  btn.classList.add('auth-btn--text');
  // Entrada al modo desafío, con los tickets que quedan
  const gauntletBtn = document.getElementById('btn-gauntlet');
  if (gauntletBtn) {
    gauntletBtn.hidden = _myTickets() === null;
    if (!gauntletBtn.hidden) showTickets(_myTickets());
  }
  if (loggedIn && _profile.selected_avatar) {
    btn.title = _profile.username;
    btn.innerHTML = `${_framed(`<img class="auth-btn__avatar-img" src="img/achievements/${_esc(_profile.selected_avatar)}" alt="">`, _myFrame())}<span class="auth-btn__username">${_esc(_profile.username)}</span>`;
  } else if (loggedIn) {
    btn.title = _profile.username;
    const initial = _profile.username.charAt(0).toUpperCase();
    btn.innerHTML = `${_framed(`<span class="auth-btn__avatar">${initial}</span>`, _myFrame())}<span class="auth-btn__username">${_esc(_profile.username)}</span>`;
  } else {
    btn.title = t('auth_sign_in');
    btn.innerHTML = `<span class="auth-btn__signin-label">${t('auth_sign_in')}</span>`;
  }
}

// ─── Dropdown (usuario logado) ────────────────────────────────────────────────

const _ICON_BOOK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 4h6a4 4 0 0 1 4 4v13a3 3 0 0 0-3-3H2z"/><path d="M22 4h-6a4 4 0 0 0-4 4v13a3 3 0 0 1 3-3h7z"/></svg>`;

const _ICON_GAUNTLET = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M22 2l-1 5.5L11.5 17 7 12.5 16.5 3z"/><path d="M4.6 11.7l7.7 7.7-1.7 1.7-2.6-2.6L4.5 22 2 19.5 5.5 16l-2.6-2.6z"/></svg>`;

// Tickets del modo desafío (los da el worker en /auth/me). En pruebas: solo los GM y sin límite, salvo en gauntlet?tickets
const _myTickets = () => _profile?.is_gm !== true ? null : typeof REAL_TICKETS !== 'undefined' && REAL_TICKETS ? _profile.tickets ?? 0 : Infinity;
const fmtTickets = n => n === Infinity ? '∞' : String(n);
// Pone el número en todos los sitios donde sale (header y perfil)
function showTickets(n) {
  document.querySelectorAll('[data-tickets]').forEach(el => { el.textContent = fmtTickets(n); });
}

// Botón junto al nombre, solo en cuentas con rol GM: bestiario (editor de la base de juegos).
// Es solo un enlace: el permiso lo comprueba el worker en cada petición del editor.
// El bestiario se entra con contraseña: sin ella, el libro sale en rojo y avisa (al pasar el ratón o al pulsarlo)
function _gmToolsHTML() {
  if (_profile?.is_gm !== true) return '';
  return `<span class="gm-tools">${_gmBookHTML()}</span>`;
}

function _gmBookHTML() {
  if (!_profile.providers?.email) {
    const msg = _esc(t('gm_bestiary_needs_password'));
    return `<button type="button" class="gm-book gm-book--locked" title="${msg}" aria-label="${msg}" aria-disabled="true"
      onclick="event.stopPropagation(); showToast(this.title, 'warn')">${_ICON_BOOK}</button>`;
  }
  const label = _esc(t('gm_bestiary'));
  return `<a class="gm-book" href="knowledge/bestiary" title="${label}" aria-label="${label}">${_ICON_BOOK}</a>`;
}

// Tras ponerse contraseña, el libro del bestiario pasa de rojo a normal sin recargar
function _refreshGmBook() {
  document.querySelectorAll('.gm-tools').forEach(el => { el.outerHTML = _gmToolsHTML(); });
}

function _loadLocalStats() {
  try { return JSON.parse(localStorage.getItem('ostquest_stats')) || {}; } catch { return {}; }
}

// Estadísticas del servidor: las últimas guardadas en este navegador (al instante) y la actualización.
// Las locales solo conocen lo jugado en este dispositivo (p. ej. la racha se reinicia al cambiar de móvil a ordenador).
function _cachedServerStats() {
  try { return JSON.parse(localStorage.getItem(`ostquest_server_stats_${_profile?.id}`)) || null; } catch { return null; }
}
async function _refreshServerStats() {
  const stats = await _apiFetch('/scores/stats');
  if (!stats || stats.error || stats.__networkError) return null;
  _serverStats = stats;
  try { localStorage.setItem(`ostquest_server_stats_${_profile?.id}`, JSON.stringify(stats)); } catch {}
  return stats;
}

// Las cuatro estadísticas del modal, en pequeño. Las del servidor traen la puntería calculada;
// las locales (sin caché del servidor todavía) la sacan de los aciertos
function _dropStatsHTML(s) {
  const played   = s.played || 0;
  const accuracy = s.accuracy ?? (played > 0 ? Math.round(((s.totalHits || 0) / (played * 3)) * 100) : 0);
  const cell = (val, key) => `<div class="auth-drop__stat"><strong>${val}</strong><span>${t(key)}</span></div>`;
  return cell(played, 'drop_stat_played') + cell(s.perfectQuests || 0, 'drop_stat_perfect')
       + cell(accuracy + '%', 'stat_accuracy') + cell(s.streak || 0, 'drop_stat_streak');
}

function _openDrop() {
  const existing = document.getElementById('auth-drop');
  if (existing) { existing.remove(); return; }

  const btn   = document.getElementById('btn-auth');
  const drop  = document.createElement('div');
  drop.id        = 'auth-drop';
  drop.className = 'auth-drop auth-drop--card';

  const stats   = _cachedServerStats() || _loadLocalStats();
  const initial = (_profile.username || '?')[0].toUpperCase();

  drop.innerHTML = `
    <div class="auth-drop__top auth-drop__top--me">
      ${_framed(`<div class="auth-drop__avatar">${_profile.selected_avatar ? `<img class="auth-drop__avatar-img" src="img/achievements/${_esc(_profile.selected_avatar)}" alt="">` : initial}</div>`, _myFrame(), _myOrnament())}
      <div class="auth-drop__body auth-drop__body--me">
        <div class="auth-drop__body-top">
          <div class="auth-drop__name-row"><div class="auth-drop__name">${_esc(_profile.username)}</div>${_gmToolsHTML()}</div>
          <div class="auth-drop__controls">
            <a class="auth-drop__config-link" href="profile">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" width="12" height="12"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
              ${t('auth_profile')}
            </a>
            <button class="auth-drop__signout-btn" id="auth-drop-out" title="${t('auth_sign_out')}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" width="15" height="15"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
            </button>
          </div>
        </div>
        <div class="auth-drop__rank" id="auth-drop-rank">&nbsp;</div>
        <div class="auth-drop__stats" id="auth-drop-stats">${_dropStatsHTML(stats)}</div>
      </div>
    </div>
    <div class="auth-drop__trofeos">
      <div class="auth-drop__trofeos-head">
        <span class="auth-drop__trofeos-title">${t('drop_recent_trophies')}</span>
        <a class="auth-drop__trofeos-link" href="profile">${t('drop_see_all')}</a>
      </div>
      <div class="auth-drop__trofeos-icons" id="auth-drop-achievements"></div>
    </div>
  `;
  document.body.appendChild(drop);

  // Estadísticas del servidor (iguales en todos los dispositivos)
  _refreshServerStats().then(s => {
    const el = document.getElementById('auth-drop-stats');
    if (s && el) el.innerHTML = _dropStatsHTML(s);
  });

  // Puesto en el ranking semanal, junto al nombre
  getUserWeeklyPosition().then(pos => {
    const el = document.getElementById('auth-drop-rank');
    if (!el) return;
    el.innerHTML = _rankLineHTML(pos, 'auth-drop');
  });

  // Cargar logros recientes en segundo plano
  if (_token && typeof ACHIEVEMENTS_DB !== 'undefined') {
    authGetAchievements().then(async unlocked => {
      const el = document.getElementById('auth-drop-achievements');
      if (!el) return;
      const visible = (await Promise.all(unlocked.map(u => achievementHasImage(getAchievement(u.achievement_id)))))
        .reduce((acc, ok, i) => ok ? [...acc, unlocked[i]] : acc, []);
      const recent  = visible.slice(-5).reverse();
      if (!recent.length) { el.textContent = '—'; return; }
      el.innerHTML = recent.map(u => {
        const a = getAchievement(u.achievement_id);
        if (!a) return '';
        return `<img class="auth-drop__ach-icon" src="img/achievements/${_esc(a.image)}" ${_achIconAttrs(a)}>`;
      }).join('');
    });
  }

  const rect = btn.getBoundingClientRect();
  drop.style.top   = (rect.bottom + window.scrollY + 6) + 'px';
  drop.style.right = (document.documentElement.clientWidth - rect.right) + 'px';

  document.getElementById('auth-drop-out').addEventListener('click', () => { drop.remove(); _signOut(); });

  setTimeout(() => {
    document.addEventListener('click', function _cl(e) {
      if (!drop.contains(e.target) && e.target !== btn) {
        drop.remove();
        document.removeEventListener('click', _cl);
      }
    });
  }, 0);
}

// ─── Auth modal ───────────────────────────────────────────────────────────────

let _authMode = 'signin';

function openAuthModal(mode) {
  _authMode = mode || 'signin';
  _renderAuthModal();
  document.getElementById('auth-modal').style.display = 'flex';
}

function closeAuthModal() {
  document.getElementById('auth-modal').style.display = 'none';
  document.getElementById('auth-modal-inner')?.classList.remove('auth-modal--profile');
}

// Pantalla «¿Has olvidado tu contraseña?»: pide el email y manda el enlace de /reset-password.html
function _renderForgotModal() {
  const typed = document.getElementById('auth-email')?.value.trim() || '';
  document.getElementById('auth-modal-inner').innerHTML = `
    <button class="modal__close-x" id="auth-close">&times;</button>
    <h2 class="auth-title">${t('auth_forgot_title')}</h2>
    <p class="auth-forgot-text">${t('auth_forgot_text')}</p>
    <div class="auth-form" id="auth-forgot-form">
      <input class="auth-input" type="email" id="auth-email" placeholder="${t('auth_email')}" autocomplete="email">
      <div id="auth-turnstile"></div>
      <p class="auth-err" id="auth-err" style="display:none"></p>
      <button class="btn auth-submit-btn" id="auth-submit">${t('auth_forgot_btn')}</button>
    </div>
    <p class="auth-switch"><button class="auth-switch__btn" id="auth-sw">${t('auth_forgot_back')}</button></p>
  `;
  const input = document.getElementById('auth-email');
  if (typed.includes('@')) input.value = typed;   // si escribió su email en el login, se lo dejamos puesto
  document.getElementById('auth-close').addEventListener('click', closeAuthModal);
  document.getElementById('auth-sw').addEventListener('click', () => { _authMode = 'signin'; _renderAuthModal(); });
  document.getElementById('auth-submit').addEventListener('click', _submitForgot);
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) _submitForgot(); });
  _mountTurnstile('recover');
}

async function _submitForgot() {
  const email = document.getElementById('auth-email')?.value.trim();
  if (!email) return;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { _showErr(t('auth_error_invalid_email')); return; }
  _hideErr();
  const turnstileToken = _takeTurnstileToken();
  if (!turnstileToken) return;
  const btn = document.getElementById('auth-submit');
  btn.disabled = true;
  const data = await _apiFetch('/auth/forgot-password', 'POST', { email, turnstileToken, lang: _lang });
  _resetTurnstile();
  btn.disabled = false;
  if (!data?.ok) {
    _showErr(data?.error === 'too_many_attempts' ? t('auth_error_too_many')
           : data?.error === 'captcha_failed'    ? t('auth_error_captcha')
           : t('auth_error_retry'));
    return;
  }
  // El servidor responde igual exista o no la cuenta, así que el mensaje tampoco lo revela
  document.getElementById('auth-forgot-form').innerHTML =
    `<p class="auth-ok">${t('auth_forgot_sent').replace('{email}', `<strong>${_esc(email)}</strong>`)}</p>`;
}

// reset-password.html: el enlace del correo trae el token (la página lo deja en window.RESET_TOKEN)
function initResetPasswordPage() {
  const card = document.getElementById('reset-card');
  const token = window.RESET_TOKEN;
  const showLinkError = () => {
    card.querySelector('.auth-forgot-text').textContent = t('reset_error_link');
    document.getElementById('reset-form').innerHTML =
      `<button class="btn auth-submit-btn" id="reset-new">${t('reset_request_new')}</button>`;
    document.getElementById('reset-new').addEventListener('click', () => openAuthModal('forgot'));
  };
  if (!/^[0-9a-f]{64}$/.test(token || '')) { showLinkError(); return; }

  const submit = async () => {
    const pwd  = document.getElementById('reset-pwd').value;
    const pwd2 = document.getElementById('reset-pwd2').value;
    _hideErr();
    if (pwd.length < 6)  { _showErr(t('auth_password_too_short')); return; }
    if (pwd !== pwd2)    { _showErr(t('auth_passwords_dont_match')); return; }
    const btn = document.getElementById('reset-submit');
    btn.disabled = true;
    const data = await _apiFetch('/auth/reset-password', 'POST', { token, password: pwd });
    btn.disabled = false;
    if (data?.error === 'invalid_or_expired_token') { showLinkError(); return; }
    if (!data?.ok) {
      _showErr(data?.error === 'too_many_attempts' ? t('auth_error_too_many') : t('auth_error_retry'));
      return;
    }
    card.querySelector('.auth-forgot-text').remove();
    document.getElementById('reset-form').innerHTML =
      `<p class="auth-ok">${t('reset_ok')}</p><a class="btn auth-submit-btn" href="./">${t('reset_go_play')}</a>`;
    if (data.token) await _handleNewToken(data.token);
  };
  document.getElementById('reset-submit').addEventListener('click', submit);
  document.getElementById('reset-pwd2').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) submit(); });
}

function _renderAuthModal() {
  if (_authMode === 'forgot') { _renderForgotModal(); return; }
  const reg = _authMode === 'register';
  const lastProvider = localStorage.getItem('ostquest_last_provider');
  document.getElementById('auth-modal-inner').innerHTML = `
    <button class="modal__close-x" id="auth-close">&times;</button>
    <h2 class="auth-title">${t(reg ? 'auth_register' : 'auth_sign_in')}</h2>
    <div class="auth-form">
      ${reg
        ? `<input class="auth-input" type="email" id="auth-email" placeholder="${t('auth_email')}" autocomplete="email">`
        : `<input class="auth-input" type="text" id="auth-email" placeholder="${t('auth_email_or_username')}" autocomplete="username" autocapitalize="off" spellcheck="false">`}
      <input class="auth-input" type="password" id="auth-pwd" placeholder="${t('auth_password')}" autocomplete="${reg ? 'new-password' : 'current-password'}">
      ${reg ? '<div id="auth-turnstile"></div>'
            : `<button type="button" class="auth-forgot" id="auth-forgot">${t('auth_forgot_link')}</button>`}
      <p class="auth-err" id="auth-err" style="display:none"></p>
      <button class="btn auth-submit-btn" id="auth-submit">${t(reg ? 'auth_register_btn' : 'auth_sign_in_btn')}</button>
    </div>
    <div class="auth-sep"><span>${t('auth_or')}</span></div>
    <div class="auth-social">
      <button class="auth-social__btn auth-social__btn--google" data-provider="google" title="Google">
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
          <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
          <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
          <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z"/>
          <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/>
        </svg>
        ${lastProvider === 'google' ? `<span class="auth-social__last">${t('auth_last_used')}</span>` : ''}
      </button>
      <button class="auth-social__btn auth-social__btn--discord" data-provider="discord" title="Discord">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="#5865F2" aria-hidden="true">
          <path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z"/>
        </svg>
        ${lastProvider === 'discord' ? `<span class="auth-social__last">${t('auth_last_used')}</span>` : ''}
      </button>
      <button class="auth-social__btn auth-social__btn--twitch" data-provider="twitch" title="Twitch">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="#9146FF" aria-hidden="true">
          <path d="M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714z"/>
        </svg>
        ${lastProvider === 'twitch' ? `<span class="auth-social__last">${t('auth_last_used')}</span>` : ''}
      </button>
      <button class="auth-social__btn auth-social__btn--steam" data-provider="steam" title="Steam">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="#c7d5e0" aria-hidden="true">
          <path d="M11.979 0C5.678 0 .511 4.86.022 11.037l6.432 2.658c.545-.371 1.203-.59 1.912-.59.063 0 .125.004.188.006l2.861-4.142V8.91c0-2.495 2.028-4.524 4.524-4.524 2.494 0 4.524 2.031 4.524 4.527s-2.03 4.525-4.524 4.525h-.105l-4.076 2.911c0 .052.004.105.004.159 0 1.875-1.515 3.396-3.39 3.396-1.635 0-3.016-1.173-3.331-2.727L.436 15.27C1.862 20.307 6.486 24 11.979 24c6.627 0 11.999-5.373 11.999-12S18.606 0 11.979 0zM7.54 18.21l-1.473-.61c.262.543.714.999 1.314 1.25 1.297.539 2.793-.076 3.332-1.375.263-.63.264-1.319.005-1.949s-.75-1.121-1.377-1.383c-.624-.26-1.29-.249-1.878-.03l1.523.63c.956.4 1.409 1.497 1.009 2.455-.397.957-1.497 1.41-2.455 1.012zm11.415-9.303c0-1.662-1.353-3.015-3.015-3.015-1.665 0-3.015 1.353-3.015 3.015 0 1.665 1.35 3.015 3.015 3.015 1.662 0 3.015-1.35 3.015-3.015zm-5.273-.005c0-1.252 1.013-2.266 2.265-2.266 1.249 0 2.266 1.014 2.266 2.266 0 1.251-1.017 2.265-2.266 2.265-1.252 0-2.265-1.014-2.265-2.265z"/>
        </svg>
        ${lastProvider === 'steam' ? `<span class="auth-social__last">${t('auth_last_used')}</span>` : ''}
      </button>
    </div>
    ${reg ? `<p class="auth-legal-note" id="auth-legal-note"></p>` : ''}
    <p class="auth-switch"><button class="auth-switch__btn" id="auth-sw">${t(reg ? 'auth_have_account' : 'auth_no_account')}</button></p>
  `;

  document.getElementById('auth-close').addEventListener('click', closeAuthModal);
  const legalEl = document.getElementById('auth-legal-note');
  if (legalEl) legalEl.innerHTML = t('auth_legal_note');
  document.getElementById('auth-sw').addEventListener('click', () => {
    _authMode = _authMode === 'signin' ? 'register' : 'signin';
    _renderAuthModal();
  });
  if (reg) _mountTurnstile('register');
  document.getElementById('auth-forgot')?.addEventListener('click', () => {
    _authMode = 'forgot';
    _renderAuthModal();
  });
  document.getElementById('auth-submit').addEventListener('click', _submitEmail);
  document.getElementById('auth-pwd').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) _submitEmail(); });
  document.querySelectorAll('.auth-social__btn').forEach(btn => {
    btn.addEventListener('click', () => {
      localStorage.setItem('ostquest_last_provider', btn.dataset.provider);
      _signInOAuth(btn.dataset.provider);
    });
  });
}

// Abre un popup hacia el Worker para iniciar OAuth
function _signInOAuth(provider) {
  const w = 520, h = 620;
  const left = Math.max(0, (screen.width  - w) / 2);
  const top  = Math.max(0, (screen.height - h) / 2);
  const popup = window.open(
    `${AUTH_URL}/auth/${provider}`,
    'oauth-popup',
    `width=${w},height=${h},left=${left},top=${top},scrollbars=yes`
  );
  // Si el popup fue bloqueado, redirigir directamente
  if (!popup || popup.closed) window.location.href = `${AUTH_URL}/auth/${provider}`;
}

async function _submitEmail() {
  const email = document.getElementById('auth-email')?.value.trim();
  const pwd   = document.getElementById('auth-pwd')?.value;
  if (!email || !pwd) return;
  _hideErr();

  // Para entrar vale el email o el nombre de usuario (cuentas sin email, como las de Steam, con contraseña puesta)
  let data;
  if (_authMode === 'register') {
    const turnstileToken = _takeTurnstileToken();
    if (!turnstileToken) return;
    data = await _apiFetch('/auth/register', 'POST', { email, password: pwd, turnstileToken });
    _resetTurnstile();
  } else {
    data = await _apiFetch('/auth/login', 'POST', { login: email, password: pwd });
  }

  if (data?.error) {
    const msg = data.error === 'invalid_credentials'     ? t('auth_error_invalid_credentials')
              : data.error === 'email_already_registered' ? t('auth_error_email_taken')
              : data.error === 'too_many_attempts'        ? t('auth_error_too_many')
              : data.error === 'captcha_failed'           ? t('auth_error_captcha')
              : t('auth_error_generic');
    _showErr(msg);
    return;
  }

  if (data?.token) {
    localStorage.setItem('ostquest_last_provider', 'email');
    await _handleNewToken(data.token);
  }
}

function _showErr(msg) {
  const el = document.getElementById('auth-err');
  if (el) { el.textContent = msg; el.style.display = 'block'; }
}
function _hideErr() {
  const el = document.getElementById('auth-err');
  if (el) el.style.display = 'none';
}

// ─── Username modal ───────────────────────────────────────────────────────────

function openUsernameModal() {
  document.getElementById('auth-modal-inner').innerHTML = `
    <h2 class="auth-title">${t('auth_choose_username')}</h2>
    <p class="auth-username-ranking-note">${t('auth_username_ranking')}</p>
    <div class="auth-form">
      <input class="auth-input" type="text" id="uname-input" placeholder="${t('auth_username')}" maxlength="20" autofocus>
      <p class="auth-hint">${t('auth_username_hint')}</p>
      <p class="auth-err" id="uname-err" style="display:none"></p>
      <button class="btn auth-submit-btn" id="uname-save">${t('auth_save_username')}</button>
    </div>
  `;
  document.getElementById('auth-modal').style.display = 'flex';
  document.getElementById('uname-save').addEventListener('click', _saveUsername);
  document.getElementById('uname-input').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) _saveUsername(); });
}

async function _saveUsername() {
  const uname = document.getElementById('uname-input')?.value.trim();
  const errEl = document.getElementById('uname-err');
  const setErr = msg => { if (errEl) { errEl.textContent = msg; errEl.style.display = 'block'; } };

  if (!_validUname(uname)) { setErr(t('auth_username_invalid')); return; }

  const data = await _apiFetch('/auth/set-username', 'POST', { username: uname });
  if (data?.error === 'username_taken') { setErr(t('auth_username_taken')); return; }
  if (data?.error) { setErr(t('auth_error_generic')); return; }

  // Caso pendiente: el servidor devuelve un token real tras crear el usuario
  if (data?.token) {
    await _handleNewToken(data.token);
    return;
  }

  _profile = { ..._profile, username: uname };
  localStorage.setItem(_USER_KEY, JSON.stringify(_profile));
  _renderAuthBtn();
  closeAuthModal();
  _syncAfterLogin();
}

// ─── Sign out ─────────────────────────────────────────────────────────────────

function _signOut() {
  _clearSession();
  if (window.PROFILE_PAGE) { window.location.href = '/'; return; }
  _renderAuthBtn();
}

// ─── Ranking ──────────────────────────────────────────────────────────────────

// El ranking se pide por páginas: las primeras 100 filas y luego 100 más con «Mostrar más».
// Cada página se añade debajo, así el puesto con empates (_rankOf) sigue siendo correcto: todos los
// que tienen más puntos ya están cargados. El orden secundario por nombre hace estable la paginación.
const _RANK_PAGE = 100;
let _rankLoadId = 0;

async function loadRankingInto(containerId, tab) {
  const el = document.getElementById(containerId);
  if (!el) return;
  const loadId = ++_rankLoadId;  // si se cambia de pestaña a medio cargar, la respuesta vieja se descarta
  el.innerHTML = `<p class="rank-empty">${t('ranking_loading')}</p>`;

  document.getElementById('player-card')?.remove();
  const view = tab === 'weekly' ? 'ranking_weekly' : 'ranking_global';
  const rows = [];

  // Pide una fila de más para saber si queda otra página
  const fetchPage = () => supabaseSelect(view, {
    select: 'username,streak,pts,selected_avatar', order: 'pts.desc,username.asc',
    limit: _RANK_PAGE + 1, offset: rows.length,
  });

  const first = await fetchPage();
  if (loadId !== _rankLoadId) return;
  if (!first?.length) {
    el.innerHTML = `<p class="rank-empty">${t('ranking_empty')}</p>`;
    return;
  }

  el.innerHTML = `<table class="rank-table">
    <thead><tr>
      <th class="rank-th--pos"></th>
      <th class="rank-th--name">${t('ranking_player')}</th>
      <th class="rank-th--pts">${t('ranking_pts')}</th>
      <th class="rank-th--streak">${t('ranking_streak')}</th>
    </tr></thead>
    <tbody></tbody>
  </table>
  <button type="button" class="rank-more" hidden>${t('ranking_more')}</button>`;
  const tbody = el.querySelector('tbody');
  const more  = el.querySelector('.rank-more');
  const me    = _profile?.username;

  const addPage = page => {
    const hasMore = page.length > _RANK_PAGE;
    const fresh   = page.slice(0, _RANK_PAGE);
    const from    = rows.length;
    rows.push(...fresh);
    tbody.insertAdjacentHTML('beforeend', fresh.map(r => {
      const pos   = _rankOf(rows, r.pts);
      const medal = pos === 1 ? 'rank-gold' : pos === 2 ? 'rank-silver' : pos === 3 ? 'rank-bronze' : '';
      const isMe  = r.username === me;
      const avatarHtml = r.selected_avatar
        ? `<img class="rank-avatar rank-avatar--img" src="img/achievements/${_esc(r.selected_avatar)}" alt="" loading="lazy">`
        : `<span class="rank-avatar">${_esc(r.username.charAt(0).toUpperCase())}</span>`;
      return `<tr class="${[medal, isMe ? 'rank-row--me' : ''].filter(Boolean).join(' ')}">
        <td class="rank-pos">${pos}</td>
        <td class="rank-name"><button type="button" class="rank-name__btn">${_framed(avatarHtml, isMe ? _myFrame() : null)}${_esc(r.username)}${isMe ? `<span class="rank-me-led" title="${t('ranking_you')}" aria-label="${t('ranking_you')}"></span>` : ''}</button></td>
        <td class="rank-pts">${r.pts}</td>
        <td class="rank-streak">${r.streak || '—'}</td>
      </tr>`;
    }).join(''));
    [...tbody.querySelectorAll('.rank-name__btn')].slice(from).forEach((btn, i) => {
      btn.addEventListener('click', () => _openPlayerCard(btn, fresh[i]));
    });
    more.hidden = !hasMore;
  };
  addPage(first);

  more.addEventListener('click', async () => {
    more.disabled = true;
    const page = await fetchPage();
    if (loadId !== _rankLoadId) return;
    more.disabled = false;
    if (page) addPage(page);
  });
}

// Tarjeta de jugador: como el menú de usuario, pero con datos públicos y sin ajustes ni enlaces.
// Puntos y racha son los de la fila; quests y trofeos se piden al abrirla.
function _openPlayerCard(btn, row) {
  const wasOpenFor = document.getElementById('player-card')?.dataset.user;
  document.getElementById('player-card')?.remove();
  if (wasOpenFor === row.username) return;

  const card = document.createElement('div');
  card.id = 'player-card';
  card.className = 'auth-drop auth-drop--card player-card';
  card.dataset.user = row.username;
  const initial = _esc(row.username.charAt(0).toUpperCase());
  card.innerHTML = `
    <div class="auth-drop__top">
      ${_framed(`<div class="auth-drop__avatar">${row.selected_avatar ? `<img class="auth-drop__avatar-img" src="img/achievements/${_esc(row.selected_avatar)}" alt="">` : initial}</div>`, ...(row.username === _profile?.username ? [_myFrame(), _myOrnament()] : []))}
      <div class="auth-drop__body">
        <div class="auth-drop__name">${_esc(row.username)}</div>
        <div class="auth-drop__drop-stats">
          <span class="auth-drop__drop-stat">🏆 ${t('ranking_pts')} <strong>${row.pts}</strong></span>
          <span class="auth-drop__drop-stat">⚡ ${t('stat_streak_short')} <strong>${row.streak || 0}</strong></span>
          <span class="auth-drop__drop-stat">🎮 ${t('stat_played')} <strong data-played>…</strong></span>
        </div>
      </div>
    </div>
    <div class="auth-drop__trofeos">
      <div class="auth-drop__trofeos-head">
        <span class="auth-drop__trofeos-title">${t('drop_recent_trophies')}</span>
      </div>
      <div class="auth-drop__trofeos-icons" data-trophies></div>
    </div>`;
  document.body.appendChild(card);

  // En móvil el CSS la centra en pantalla; aquí se coloca junto al nombre sin salirse por la derecha
  if (window.innerWidth > 600) {
    const rect = btn.getBoundingClientRect();
    const left = Math.min(rect.left, document.documentElement.clientWidth - card.offsetWidth - 8);
    card.style.top  = (rect.bottom + window.scrollY + 6) + 'px';
    card.style.left = (left + window.scrollX) + 'px';
  }

  const close = () => {
    card.remove();
    document.removeEventListener('click', onOutside);
    document.removeEventListener('keydown', onKey);
  };
  // Pulsar otro nombre ya cierra esta tarjeta y abre la suya
  const onOutside = e => { if (!card.contains(e.target) && !e.target.closest('.rank-name__btn')) close(); };
  const onKey     = e => { if (e.key === 'Escape') close(); };
  setTimeout(() => {
    if (!card.isConnected) return;
    document.addEventListener('click', onOutside);
    document.addEventListener('keydown', onKey);
  }, 0);

  _apiFetch('/public/player/' + encodeURIComponent(row.username)).then(async res => {
    const failed   = res.__networkError || res.error;
    const unlocked = failed ? [] : (res.recent || []).map(getAchievement).filter(Boolean);
    const oks      = await Promise.all(unlocked.map(achievementHasImage));
    if (!card.isConnected) return;
    card.querySelector('[data-played]').textContent = failed ? '—' : res.played;
    const recent = unlocked.filter((a, i) => oks[i]).slice(-3).reverse();
    const icons  = card.querySelector('[data-trophies]');
    if (!recent.length) { icons.textContent = '—'; return; }
    icons.innerHTML = recent.map(a =>
      `<img class="auth-drop__ach-icon" src="img/achievements/${_esc(a.image)}" ${_achIconAttrs(a)}>`
    ).join('');
  });
}

// ─── customConfirm ────────────────────────────────────────────────────────────

function customConfirm(message, okLabel = t('auth_delete_account')) {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.72);z-index:9999;display:flex;align-items:center;justify-content:center;padding:20px';
    overlay.innerHTML = `
      <div style="background:#18191e;border:1px solid #2c2c34;border-radius:14px;padding:28px 24px;max-width:320px;width:100%;text-align:center">
        <p style="font-family:Barlow,sans-serif;font-size:14px;color:#ddd9cf;line-height:1.5;margin-bottom:20px">${message}</p>
        <div style="display:flex;gap:8px;justify-content:center">
          <button id="cc-cancel" style="flex:1;padding:10px;border-radius:8px;border:1px solid #2a2a34;background:#20202a;color:#ddd9cf;font-family:'Barlow Condensed',sans-serif;font-size:15px;font-weight:700;letter-spacing:1px;text-transform:uppercase;cursor:pointer">${t('btn_close')}</button>
          <button id="cc-ok" style="flex:1;padding:10px;border-radius:8px;border:none;background:#7a1010;color:#ffc0c0;font-family:'Barlow Condensed',sans-serif;font-size:15px;font-weight:700;letter-spacing:1px;text-transform:uppercase;cursor:pointer">${okLabel}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const cleanup = val => { overlay.remove(); resolve(val); };
    overlay.querySelector('#cc-ok').addEventListener('click', () => cleanup(true));
    overlay.querySelector('#cc-cancel').addEventListener('click', () => cleanup(false));
    overlay.addEventListener('click', e => { if (e.target === overlay) cleanup(false); });
  });
}

// ─── Stats desde servidor ─────────────────────────────────────────────────────

let _pendingScoreSubmit = null;

async function authWaitForScore() {
  if (_pendingScoreSubmit) await _pendingScoreSubmit;
}

async function authUpdateStatsDisplay() {
  if (!_token) return;
  await authWaitForScore();
  const stats = await _apiFetch('/scores/stats');
  if (!stats || stats.error) return;
  const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
  set('stat-val-played',   stats.played);
  set('stat-val-accuracy', stats.accuracy + '%');
  set('stat-val-streak',   stats.streak);
  set('stat-val-perfect',  stats.perfectQuests);
}

// ─── Score sync ───────────────────────────────────────────────────────────────

async function submitScoreToSupabase(dateStr, score, stats, results) {
  if (!_token) return;
  // Los logros de tag ya se comprueban en cada acierto (game.js); esta vuelta repesca alguno
  // si aquella falló, sin esperar a que se guarde la puntuación
  checkTagAchievements({ date: dateStr, results });

  _pendingScoreSubmit = _apiFetch('/scores', 'POST', { gameDate: dateStr, score, stats, results });
  const res = await _pendingScoreSubmit;
  _pendingScoreSubmit = null;

  if (res?.newAchievements?.length) {
    for (const id of res.newAchievements) _showAchievementToast(id);
  }
}

// Logros de tag: cuenta los aciertos por tag de las quests jugadas en su día
// (columnas acertadas guardadas en el servidor + composición de cada quest en games.json)
// Si se corta a medias (pestaña cerrada, recarga, red), la marca queda puesta y se repite en la siguiente carga
const _ACH_CHECK_PENDING_KEY = 'ostquest_ach_check_pending';
const _ACH_ID_RE             = /^(tag|track|dev)_(.+)_(\d+)$/;

// Historial, quests y logros ya conseguidos; en la página del juego se piden al cargar
// para que al terminar la partida no haya que esperar a ninguna petición
let _achDataPromise = null;

function _loadAchievementData(fresh = false) {
  if (fresh || !_achDataPromise) {
    _achDataPromise = Promise.all([_apiFetch('/scores/results'), loadGamesJson(), authGetAchievements()])
      .then(([history, games, achievements]) => Array.isArray(history) && games ? { history, games, achievements } : null);
  }
  return _achDataPromise;
}

function _countAchievementHits(history, games) {
  // Palabras completas: "square" no debe coincidir con "SadSquare Studio"
  const devTerms = typeof DEV_ACHIEVEMENT_TERMS === 'undefined' ? [] : Object.entries(DEV_ACHIEVEMENT_TERMS)
    .map(([key, terms]) => [key, terms.map(t => new RegExp('\\b' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b'))]);
  const counts = { tag: {}, track: {}, dev: {} };
  const add = (kind, key) => { counts[kind][key] = (counts[kind][key] || 0) + 1; };
  for (const { game_date, results } of history) {
    if (!results || !games[game_date]) continue;
    const groups = reconstructFromIds(games[game_date]);
    groups.forEach((g, i) => {
      if (results[i] !== '1') return;
      for (const tag of g.answer.tags || []) add('tag', tag);
      for (const tag of g.answer.tracks[g.trackIndex]?.tags || []) {
        const maxYear = typeof TRACK_ACHIEVEMENT_MAX_YEAR === 'undefined' ? undefined : TRACK_ACHIEVEMENT_MAX_YEAR[tag];
        if (maxYear === undefined || g.answer.year <= maxYear) add('track', tag);
      }
      const dev = (g.answer.developer || '').toLowerCase();
      for (const [key, res] of devTerms) if (res.some(re => re.test(dev))) add('dev', key);
    });
  }
  return counts;
}

// Precarga en la página del juego si aún no se ha jugado hoy. También comprueba ya la imagen de los
// logros a los que les faltan 3 aciertos o menos (los que puede dar la partida de hoy)
function _prefetchAchievementData() {
  if (!_token || document.body.dataset.page !== 'game' || typeof ACHIEVEMENTS_DB === 'undefined'
      || typeof loadGamesJson !== 'function' || typeof GAME_DB === 'undefined') return;
  if (typeof loadPlayedDays === 'function' && typeof getGameDay === 'function' && loadPlayedDays()[getGameDay()]) return;
  _loadAchievementData().then(data => {
    if (!data) return;
    const counts = _countAchievementHits(data.history, data.games);
    const have   = new Set(data.achievements.map(a => a.achievement_id));
    for (const a of ACHIEVEMENTS_DB) {
      const m = a.id.match(_ACH_ID_RE);
      if (m && !have.has(a.id) && (counts[m[1]][m[2]] || 0) + 3 >= Number(m[3])) achievementHasImage(a);
    }
  }).catch(() => {});
}

// today: { date, results } de la partida de hoy, terminada o no (las columnas sin responder van a '0').
// Se usan los datos precargados y se añaden las columnas de hoy, que el servidor quizá aún no tiene.
// Las comprobaciones van en cola: con dos aciertos seguidos, la segunda ya sabe lo que concedió la primera
let _achCheckQueue = Promise.resolve();

function checkTagAchievements(today = null) {
  return _achCheckQueue = _achCheckQueue.then(() => _checkTagAchievements(today)).catch(() => {});
}

async function _checkTagAchievements(today) {
  if (!_token || typeof ACHIEVEMENTS_DB === 'undefined'
      || typeof loadGamesJson !== 'function' || typeof GAME_DB === 'undefined') return;
  try { localStorage.setItem(_ACH_CHECK_PENDING_KEY, '1'); } catch {}

  let data = await _loadAchievementData(!today);
  if (!data && today) data = await _loadAchievementData(true);  // la precarga falló: se reintenta
  if (!data) return;
  // Las columnas de hoy se quedan en los datos cargados: si la pestaña sigue abierta mañana, cuentan
  if (today?.results) data.history = [...data.history.filter(r => r.game_date !== today.date), { game_date: today.date, results: today.results }];
  const { history, games, achievements } = data;

  // Partidas anteriores a que se guardaran las columnas: completar con el progreso de este navegador
  const toFill = {};
  for (const row of history) {
    if (row.results) continue;
    const prog = typeof loadDayProgress === 'function' ? loadDayProgress(row.game_date) : null;
    if (!Array.isArray(prog) || prog.length !== 3) continue;
    row.results = prog.map(s => s?.correct ? '1' : '0').join('');
    toFill[row.game_date] = row.results;
  }
  if (Object.keys(toFill).length) _apiFetch('/scores/results', 'POST', { results: toFill });

  const counts = _countAchievementHits(history, games);

  // Se guarda para mostrar el progreso en el perfil, que no carga la base de juegos
  try { localStorage.setItem(`ostquest_ach_progress_${_profile?.id}`, JSON.stringify(counts)); } catch {}

  // Tipo, clave y nivel salen del propio id: tag_rpg_10, track_lyrics_30, dev_nintendo_20.
  // A la vez y no uno tras otro, para acabar cuanto antes
  const have = new Set(achievements.map(a => a.achievement_id));
  const toUnlock = ACHIEVEMENTS_DB.map(a => a.id).filter(id => {
    const m = id.match(_ACH_ID_RE);
    return m && !have.has(id) && (counts[m[1]][m[2]] || 0) >= Number(m[3]);
  });
  const oks = await Promise.all(toUnlock.map(authUnlockAchievement));
  toUnlock.forEach((id, i) => { if (oks[i]) achievements.push({ achievement_id: id }); });
  try { localStorage.removeItem(_ACH_CHECK_PENDING_KEY); } catch {}
}

// ─── Migración de localStorage ────────────────────────────────────────────────

// Primero sube lo jugado sin cuenta y después comprueba logros: si van a la vez, la comprobación
// llega antes que las partidas migradas y no las ve (p. ej. un pleno hecho antes de iniciar sesión).
// El backfill va una vez por pestaña; si quedó a medias una comprobación de logros, se repite aquí
function _syncAfterLogin() {
  _migrateIfNeeded().catch(() => {}).then(_backfillAchievements).then(() => {
    let pending = false;
    try { pending = !!localStorage.getItem(_ACH_CHECK_PENDING_KEY); } catch {}
    if (pending) return checkTagAchievements();
  }).catch(() => {}).then(_prefetchAchievementData);
}

// Sube al servidor las partidas que aún no tenga (p. ej. jugadas sin sesión iniciada).
// Se comprueba en cada carga con sesión: antes era una sola vez por dispositivo y las posteriores se perdían.
// El servidor separa: las jugadas en su día suman puntos; las del Quest Log solo se guardan para que
// el historial salga en otros dispositivos y cuenten para los logros de especiales.
async function _migrateIfNeeded() {
  if (!_token || !_profile?.id || typeof loadPlayedDays !== 'function') return;
  const history = await _getServerHistory();
  if (!history) return;
  const onServer = new Set(history.map(r => r.game_date));

  const missing = Object.fromEntries(Object.entries(loadPlayedDays()).filter(([date, r]) =>
    !onServer.has(date) && r?.ts));
  if (!Object.keys(missing).length) return;

  const data = await _apiFetch('/scores/migrate', 'POST', { played: missing });
  if ((data?.migrated ?? 0) > 0 && typeof showToast === 'function') {
    showToast(t('auth_migration_done'));
  }
}

// Guarda en el servidor una quest recién jugada desde el Quest Log (sin puntos; ver _migrateIfNeeded)
function authSaveArchivePlay(dateStr) {
  const entry = _token && typeof loadPlayedDays === 'function' ? loadPlayedDays()[dateStr] : null;
  if (!entry?.ts) return;
  _apiFetch('/scores/migrate', 'POST', { played: { [dateStr]: entry } }).catch(() => {});
}

async function getUserWeeklyPosition() {
  if (!_profile?.username) return null;
  const data = await supabaseSelect('ranking_weekly', { select: 'username,pts', order: 'pts.desc' });
  if (!data) return null;
  const idx = data.findIndex(r => r.username === _profile.username);
  return idx !== -1 ? { rank: _rankOf(data, data[idx].pts), pts: data[idx].pts } : null;
}

// Puesto con empates compartidos (1, 1, 1, 4), igual que RANK() en ranking_weekly_history,
// que es lo que usa el servidor para los logros semanales. `data` va ordenado por pts desc.
function _rankOf(data, pts) {
  return 1 + data.filter(r => r.pts > pts).length;
}

// ─── Modal de perfil ──────────────────────────────────────────────────────────

async function openProfileModal() {
  // Refresca el perfil para tener providers actualizados
  const data = await _apiFetch('/auth/me');
  if (data?.id) { _profile = data; localStorage.setItem(_USER_KEY, JSON.stringify(data)); }

  const inner = document.getElementById('auth-modal-inner');
  inner.innerHTML = _renderProfileHTML();
  inner.classList.add('auth-modal--profile');
  document.getElementById('auth-modal').style.display = 'flex';
  _bindProfileEvents();
}

function _renderProfileHTML(forPage = false) {
  const p = _profile || {};
  const providers = p.providers || {};

  const providerList = [
    { key: 'google',  label: 'Google',  icon: `<svg viewBox="0 0 24 24" width="16" height="16"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/></svg>` },
    { key: 'discord', label: 'Discord', icon: `<svg viewBox="0 0 24 24" width="16" height="16" fill="#5865F2"><path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03z"/></svg>` },
    { key: 'twitch',  label: 'Twitch',  icon: `<svg viewBox="0 0 24 24" width="16" height="16" fill="#9146FF"><path d="M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714z"/></svg>` },
    { key: 'steam',   label: 'Steam',   icon: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M11.979 0C5.678 0 .511 4.86.022 11.037l6.432 2.658c.545-.371 1.203-.59 1.912-.59.063 0 .125.004.188.006l2.861-4.142V8.91c0-2.495 2.028-4.524 4.524-4.524 2.494 0 4.524 2.031 4.524 4.527s-2.03 4.525-4.524 4.525h-.105l-4.076 2.911c0 .052.004.105.004.159 0 1.875-1.515 3.396-3.39 3.396-1.635 0-3.016-1.173-3.331-2.727L.436 15.27C1.862 20.307 6.486 24 11.979 24c6.627 0 11.999-5.373 11.999-12S18.606 0 11.979 0z"/></svg>` },
  ];

  const providerRows = providerList.map(({ key, label, icon }) => {
    const linked = !!providers[key];
    return `<div class="profile-provider">
      <span class="profile-provider__icon">${icon}</span>
      <span class="profile-provider__label">${label}</span>
      ${linked
        ? `<button class="profile-provider__btn profile-provider__btn--unlink" data-action="unlink" data-provider="${key}">${t('auth_disconnect')}</button>`
        : `<button class="profile-provider__btn profile-provider__btn--link"   data-action="link"   data-provider="${key}">${t('auth_connect')}</button>`
      }
    </div>`;
  }).join('');

  const emailRow = `<div class="profile-provider">
    <span class="profile-provider__icon">✉️</span>
    <span class="profile-provider__label">Email</span>
    <span class="profile-provider__status">${_esc(p.email || (providers.email ? t('auth_password_only') : t('auth_not_configured')))}</span>
  </div>`;

  const _sections = `
    <section class="profile-section">
      <h3 class="profile-section__title">${t('auth_username')}</h3>
      <div class="profile-uname-row">
        <input class="auth-input" type="text" id="profile-uname" value="${_esc(p.username || '')}" maxlength="20">
        <button class="btn profile-save-btn" id="profile-uname-save">${t('auth_save_username')}</button>
      </div>
      <p class="auth-err" id="profile-uname-err" style="display:none"></p>
    </section>

    <section class="profile-section">
      <h3 class="profile-section__title">${t('auth_password')}</h3>
      ${providers.email
        ? `<input class="auth-input" type="password" id="profile-pwd-cur"  placeholder="${t('auth_current_password')}" autocomplete="current-password">
           <input class="auth-input" type="password" id="profile-pwd-new"  placeholder="${t('auth_new_password')}"     autocomplete="new-password">
           <input class="auth-input" type="password" id="profile-pwd-new2" placeholder="${t('auth_confirm_password')}" autocomplete="new-password">`
        : `<input class="auth-input" type="password" id="profile-pwd-new"  placeholder="${t('auth_new_password')}"     autocomplete="new-password">
           <input class="auth-input" type="password" id="profile-pwd-new2" placeholder="${t('auth_confirm_password')}" autocomplete="new-password">`
      }
      <p class="auth-hint">${t('auth_password_login_hint')}</p>
      <p class="auth-err" id="profile-pwd-err" style="display:none"></p>
      <button class="btn profile-save-btn" id="profile-pwd-save">${t('auth_change_password')}</button>
    </section>

    <section class="profile-section">
      <h3 class="profile-section__title">${t('auth_connected_accounts')}</h3>
      ${emailRow}
      ${providerRows}
      <p class="auth-err" id="profile-link-err" style="display:none"></p>
    </section>

    <section class="profile-section profile-section--danger">
      <h3 class="profile-section__title">${t('auth_danger_zone')}</h3>
      <button class="btn profile-delete-btn" id="profile-delete">${t('auth_delete_account')}</button>
    </section>
  `;
  if (forPage) return _sections;
  return `
    <button class="modal__close-x" id="auth-close">&times;</button>
    <h2 class="auth-title">${t('auth_profile')}</h2>
    ${_sections}
  `;
}

// Puesto semanal de la tarjeta de perfil: undefined mientras carga, null sin puntos esta semana
let _pcardRank;

// Línea "#1 186 Puntos" del menú de usuario y de la tarjeta de perfil (prefijo de clases: auth-drop / pcard)
function _rankLineHTML(pos, cls) {
  if (pos === undefined) return '&nbsp;';
  return pos
    ? `<span class="${cls}__rank-pos">#${pos.rank}</span> <span class="${cls}__rank-pts">${pos.pts} ${t('ranking_pts')}</span>`
    : `<span class="${cls}__rank-none">${t('ranking_no_score')}</span>`;
}

function _renderProfileCardHTML(unlocked = []) {
  const p       = _profile || {};
  const initial = (p.username || '?')[0].toUpperCase();
  // Del servidor si está disponible: las del navegador solo conocen lo jugado en este dispositivo
  const s        = _serverStats;
  const local    = _loadLocalStats();
  const played   = s ? s.played        : (local.played || 0);
  const accuracy = s ? s.accuracy      : (played > 0 ? Math.round(((local.totalHits || 0) / (played * 3)) * 100) : 0);
  const streak   = s ? s.streak        : (local.streak || 0);
  const perfect  = s ? s.perfectQuests : (local.perfectQuests || 0);

  // Últimos 3 logros desbloqueados (sin los provisionales)
  let recentHtml = '';
  if (unlocked.length && typeof ACHIEVEMENTS_DB !== 'undefined') {
    const recent = unlocked.filter(u => !achievementImageMissing(getAchievement(u.achievement_id))).slice(-3).reverse();
    recentHtml = `<div class="pcard__recent-achievements">${
      recent.map(u => {
        const a = getAchievement(u.achievement_id);
        if (!a) return '';
        return `<img class="pcard__achievement-icon" src="img/achievements/${_esc(a.image)}" ${_achIconAttrs(a)}>`;
      }).join('')
    }</div>`;
  }

  return `
    <div class="pcard">
      ${_framed(`<div class="pcard__avatar">${p.selected_avatar
        ? `<img class="pcard__avatar-img" src="img/achievements/${_esc(p.selected_avatar)}" alt="">`
        : initial}</div>`, _myFrame(), _myOrnament())}
      <div class="pcard__body">
        <div class="pcard__username">${_esc(p.username || '')}${_gmToolsHTML()}</div>
        ${recentHtml}
      </div>
      <div class="pcard__side">
        <div class="pcard__rank">${_rankLineHTML(_pcardRank, 'pcard')}</div>
        <div class="pcard__stats">
          <div class="pcard__stat"><strong>${played}</strong><span>${t('stat_played')}</span></div>
          <div class="pcard__stat"><strong>${perfect}</strong><span>${t('stat_max_streak')}</span></div>
          <div class="pcard__stat"><strong>${accuracy}%</strong><span>${t('stat_accuracy')}</span></div>
          <div class="pcard__stat"><strong>${streak}</strong><span>${t('stat_streak_current')}</span></div>
          ${_myTickets() === null ? '' : `<div class="pcard__stat pcard__stat--tickets"><strong data-tickets>${fmtTickets(_myTickets())}</strong><span>${t('gauntlet_tickets')}</span><img src="img/gauntlet/ticket.webp" alt=""></div>`}
        </div>
      </div>
    </div>
  `;
}

// Pasa la tarjeta de perfil al formato compacto cuando el ancho no cabe: en móvil siempre, y en
// cualquier ancho si el nombre choca con el puesto y las estadísticas (zoom, nombre largo, ventana estrecha)
function _fitPcard() {
  const card = document.querySelector('#profile-card .pcard:not(.pcard--guest)');
  if (!card) return;
  card.classList.remove('pcard--compact');
  const body = card.querySelector('.pcard__body');
  const tight = window.innerWidth <= 520
    || card.scrollWidth > card.clientWidth + 1
    || (body && body.scrollWidth > body.clientWidth + 1);
  card.classList.toggle('pcard--compact', tight);
}

async function initProfilePage() {
  const cardEl     = document.getElementById('profile-card');
  if (cardEl && !cardEl._fitBound) {
    cardEl._fitBound = true;
    // La tarjeta se repinta varias veces (estadísticas, puesto, avatar): se reajusta en cada una
    new MutationObserver(_fitPcard).observe(cardEl, { childList: true });
    window.addEventListener('resize', _fitPcard);
    document.fonts?.ready.then(_fitPcard);
  }
  const settingsEl = document.getElementById('profile-settings');
  const drawerEl   = document.getElementById('pcard-drawer');

  if (!_token || !_profile) {
    if (cardEl) cardEl.innerHTML = `
      <div class="pcard pcard--guest">
        <p class="pcard__guest-msg">${t('profile_not_logged_in')}</p>
        <button class="btn btn--new" onclick="openAuthModal('signin')">${t('auth_sign_in_btn')}</button>
      </div>`;
    if (drawerEl) drawerEl.hidden = true;
    return;
  }

  // Todo se pinta al momento con lo que ya se sabe y se actualiza cuando llegan los datos del servidor.
  // (El perfil ya lo acaba de pedir authInit / _handleNewToken.)
  const hasAch    = typeof ACHIEVEMENTS_DB !== 'undefined';
  const renderCard = () => { if (cardEl) cardEl.innerHTML = _renderProfileCardHTML(_cachedAchievements); };
  const availableP = hasAch ? getAvailableAchievements() : null;  // en paralelo con los logros del usuario

  // Últimas estadísticas del servidor guardadas en este navegador (si no hay, la tarjeta usa las locales)
  _serverStats = _cachedServerStats();
  renderCard();
  _renderFrameTest(renderCard);

  _refreshServerStats().then(stats => {
    if (!stats) return;
    renderCard();
    _achGridRender?.();
  });
  getUserWeeklyPosition().then(pos => { _pcardRank = pos; renderCard(); });

  if (settingsEl) {
    settingsEl.innerHTML = _renderProfileHTML(true);
    _bindProfilePageEvents();
  }

  // Toggle de ajustes
  const toggle = document.getElementById('profile-settings-toggle');
  const panel  = document.getElementById('profile-settings-panel');
  if (toggle && panel && drawerEl) {
    toggle.addEventListener('click', () => {
      const open = panel.classList.toggle('is-open');
      drawerEl.classList.toggle('pcard-drawer--open', open);
    });
  }

  if (!hasAch) return;
  const unlocked = await authGetAchievements();
  _cachedAchievements = unlocked;
  renderCard();
  // Si algún logro conseguido resulta provisional (sin imagen), se repinta la tarjeta sin él
  Promise.all(unlocked.map(u => achievementHasImage(getAchievement(u.achievement_id)))).then(oks => {
    if (oks.includes(false)) renderCard();
  });

  const achievementsEl = document.getElementById('achievements-grid');
  if (achievementsEl) {
    const byMode = { daily: [], gauntlet: [] };
    for (const a of await availableP) byMode[_isGauntletAch(a) ? 'gauntlet' : 'daily'].push(a);
    // En pruebas: los GM ven todos los del Desafío, también los que aún no tienen imagen
    if (_profile?.is_gm === true) {
      byMode.gauntlet = ACHIEVEMENTS_DB.filter(_isGauntletAch);
      await Promise.all(byMode.gauntlet.map(achievementHasImage));
    }
    const renderGrid = () => {
      achievementsEl.innerHTML = _renderAchievementsHTML(_cachedAchievements, byMode[_achTab]);
      _bindAchievementEvents();
    };
    _initAchTabs(byMode.gauntlet.length > 0, renderGrid);
    renderGrid();

    const filterEl = document.getElementById('ach-only-unlocked');
    if (filterEl && !filterEl.dataset.bound) {
      filterEl.dataset.bound = '1';
      filterEl.checked = _achOnlyUnlocked();
      filterEl.addEventListener('change', () => {
        try { localStorage.setItem(_ACH_FILTER_KEY, filterEl.checked ? '1' : '0'); } catch {}
        renderGrid();
      });
    }

    // Vista compacta (iconos) o detallada (nombre, descripción y progreso)
    const viewEl = document.getElementById('ach-view');
    if (viewEl && !viewEl.dataset.bound) {
      viewEl.dataset.bound = '1';
      const markView = () => viewEl.querySelectorAll('.seg__btn').forEach(b => {
        const on = b.dataset.view === _achView();
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', on);
      });
      markView();
      viewEl.addEventListener('click', e => {
        const btn = e.target.closest('.seg__btn');
        if (!btn || btn.dataset.view === _achView()) return;
        try { localStorage.setItem(_ACH_VIEW_KEY, btn.dataset.view); } catch {}
        markView();
        renderGrid();
      });
    }

    // Recuerda las categorías cerradas. "toggle" no se propaga: hay que escucharlo en la fase de captura
    if (!achievementsEl.dataset.boundToggle) {
      achievementsEl.dataset.boundToggle = '1';
      achievementsEl.addEventListener('toggle', e => {
        const cat = e.target.dataset?.cat;
        if (!cat) return;
        const closed = _achClosedCats();
        if (e.target.open) closed.delete(cat); else closed.add(cat);
        try { localStorage.setItem(_ACH_CLOSED_KEY, JSON.stringify([...closed])); } catch {}
      }, true);
    }

    // Las estadísticas del servidor llegan aparte y dan el progreso de partidas y racha
    _achGridRender = renderGrid;

    // Progreso de tags y compañías calculado aquí mismo, para que sea igual en cualquier dispositivo.
    // Necesita la base de juegos (~100 KB), que el perfil no carga de inicio: solo se pide en segundo plano
    // si hay algún logro de ese tipo visible y sin conseguir.
    const have = new Set(_cachedAchievements.map(u => u.achievement_id));
    if (byMode.daily.some(a => /^(tag|track|dev)_/.test(a.id) && !have.has(a.id))) {
      _loadGameDb()
        .then(() => checkTagAchievements())
        .then(async () => { _cachedAchievements = await authGetAchievements(); renderGrid(); })
        .catch(() => {});
    }
  }
}

function _bindProfilePageEvents() {
  // Cambiar username
  document.getElementById('profile-uname-save')?.addEventListener('click', async () => {
    const uname  = document.getElementById('profile-uname')?.value.trim();
    const errEl  = document.getElementById('profile-uname-err');
    const setErr = msg => { errEl.textContent = msg; errEl.style.display = 'block'; };
    errEl.style.display = 'none';
    if (!_validUname(uname)) { setErr(t('auth_username_invalid')); return; }
    const data = await _apiFetch('/auth/set-username', 'POST', { username: uname });
    if (data?.error === 'username_taken') { setErr(t('auth_username_taken')); return; }
    if (data?.error) { setErr(t('auth_error_generic')); return; }
    _profile = { ..._profile, username: uname };
    localStorage.setItem(_USER_KEY, JSON.stringify(_profile));
    _renderAuthBtn();
    const cardEl = document.getElementById('profile-card');
    if (cardEl) cardEl.innerHTML = _renderProfileCardHTML();
    if (typeof showToast === 'function') showToast(t('auth_saved'));
  });

  // Cambiar contraseña
  document.getElementById('profile-pwd-save')?.addEventListener('click', async () => {
    const curEl  = document.getElementById('profile-pwd-cur');
    const newPwd = document.getElementById('profile-pwd-new')?.value;
    const repPwd = document.getElementById('profile-pwd-new2')?.value;
    const errEl  = document.getElementById('profile-pwd-err');
    const setErr = msg => { errEl.textContent = msg; errEl.style.display = 'block'; };
    errEl.style.display = 'none';
    if (!newPwd || newPwd.length < 6) { setErr(t('auth_password_too_short')); return; }
    if (newPwd !== repPwd)            { setErr(t('auth_passwords_dont_match')); return; }
    const body = { newPassword: newPwd };
    if (curEl) body.currentPassword = curEl.value;
    const data = await _apiFetch('/auth/change-password', 'POST', body);
    if (data?.error === 'invalid_current_password') { setErr(t('auth_error_invalid_credentials')); return; }
    if (data?.error) { setErr(t('auth_error_generic')); return; }
    _profile = { ..._profile, providers: { ..._profile?.providers, email: true } };
    _refreshGmBook();
    localStorage.setItem(_USER_KEY, JSON.stringify(_profile));
    if (typeof showToast === 'function') showToast(t('auth_saved'));
    if (curEl) curEl.value = '';
    document.getElementById('profile-pwd-new').value  = '';
    document.getElementById('profile-pwd-new2').value = '';
  });

  // Vincular / desvincular proveedores
  document.querySelectorAll('[data-action="link"]').forEach(btn => {
    btn.addEventListener('click', () => _linkProvider(btn.dataset.provider));
  });
  document.querySelectorAll('[data-action="unlink"]').forEach(btn => {
    btn.addEventListener('click', () => _unlinkProvider(btn.dataset.provider));
  });

  // Borrar cuenta
  document.getElementById('profile-delete')?.addEventListener('click', async () => {
    const ok = await customConfirm(t('auth_delete_confirm'));
    if (!ok) return;
    await _apiFetch('/auth/account', 'DELETE');
    _signOut();
    window.location.href = '/';
  });
}

function _bindProfileEvents() {
  document.getElementById('auth-close')?.addEventListener('click', closeAuthModal);

  // Cambiar username
  document.getElementById('profile-uname-save')?.addEventListener('click', async () => {
    const uname  = document.getElementById('profile-uname')?.value.trim();
    const errEl  = document.getElementById('profile-uname-err');
    const setErr = msg => { errEl.textContent = msg; errEl.style.display = 'block'; };
    errEl.style.display = 'none';

    if (!_validUname(uname)) { setErr(t('auth_username_invalid')); return; }
    const data = await _apiFetch('/auth/set-username', 'POST', { username: uname });
    if (data?.error === 'username_taken') { setErr(t('auth_username_taken')); return; }
    if (data?.error) { setErr(t('auth_error_generic')); return; }
    _profile = { ..._profile, username: uname };
    localStorage.setItem(_USER_KEY, JSON.stringify(_profile));
    _renderAuthBtn();
    if (typeof showToast === 'function') showToast(t('auth_saved'));
  });

  // Cambiar contraseña
  document.getElementById('profile-pwd-save')?.addEventListener('click', async () => {
    const curEl  = document.getElementById('profile-pwd-cur');
    const newPwd = document.getElementById('profile-pwd-new')?.value;
    const repPwd = document.getElementById('profile-pwd-new2')?.value;
    const errEl  = document.getElementById('profile-pwd-err');
    const setErr = msg => { errEl.textContent = msg; errEl.style.display = 'block'; };
    errEl.style.display = 'none';

    if (!newPwd || newPwd.length < 6) { setErr(t('auth_password_too_short')); return; }
    if (newPwd !== repPwd)            { setErr(t('auth_passwords_dont_match')); return; }

    const body = { newPassword: newPwd };
    if (curEl) body.currentPassword = curEl.value;

    const data = await _apiFetch('/auth/change-password', 'POST', body);
    if (data?.error === 'invalid_current_password') { setErr(t('auth_error_invalid_credentials')); return; }
    if (data?.error) { setErr(t('auth_error_generic')); return; }

    // Actualizar perfil para reflejar que ahora tiene email/password
    _profile = { ..._profile, providers: { ..._profile?.providers, email: true } };
    _refreshGmBook();
    localStorage.setItem(_USER_KEY, JSON.stringify(_profile));
    if (typeof showToast === 'function') showToast(t('auth_saved'));
    if (curEl) curEl.value = '';
    document.getElementById('profile-pwd-new').value  = '';
    document.getElementById('profile-pwd-new2').value = '';
  });

  // Vincular / desvincular proveedores
  document.querySelectorAll('[data-action="link"]').forEach(btn => {
    btn.addEventListener('click', () => _linkProvider(btn.dataset.provider));
  });
  document.querySelectorAll('[data-action="unlink"]').forEach(btn => {
    btn.addEventListener('click', () => _unlinkProvider(btn.dataset.provider));
  });

  // Borrar cuenta
  document.getElementById('profile-delete')?.addEventListener('click', async () => {
    const ok = await customConfirm(t('auth_delete_confirm'));
    if (!ok) return;
    await _apiFetch('/auth/account', 'DELETE');
    _signOut();
    closeAuthModal();
  });
}

// Abre popup para vincular un proveedor OAuth a la cuenta actual.
// La URL lleva un ticket de 5 minutos, no el token de sesión. El popup se abre antes de pedirlo:
// abierto después de esperar, el navegador lo bloquearía por no venir directamente del clic.
async function _linkProvider(provider) {
  const w = 520, h = 620;
  const left = Math.max(0, (screen.width  - w) / 2);
  const top  = Math.max(0, (screen.height - h) / 2);
  const popup = window.open('', 'link-popup', `width=${w},height=${h},left=${left},top=${top},scrollbars=yes`);
  const data  = await _apiFetch('/auth/link-ticket', 'POST');
  if (!data?.ticket) {
    popup?.close();
    if (typeof showToast === 'function') showToast(t('auth_error_generic'), 'error');
    return;
  }
  const url = `${AUTH_URL}/auth/${provider}?link=${encodeURIComponent(data.ticket)}`;
  if (popup && !popup.closed) popup.location.href = url;
  else window.location.href = url;
  // El resultado llega por postMessage (mismo listener _handleOAuthMessage)
  // Al recibir linked=1, refrescamos el modal de perfil
}

// Desvincula un proveedor OAuth de la cuenta actual
async function _unlinkProvider(provider) {
  const errEl = document.getElementById('profile-link-err');
  errEl.style.display = 'none';
  const data = await _apiFetch('/auth/unlink', 'POST', { provider });
  if (data?.error === 'cannot_unlink_last_provider') {
    errEl.textContent = t('auth_cannot_unlink_last');
    errEl.style.display = 'block';
    return;
  }
  if (data?.error) {
    errEl.textContent = t('auth_error_generic');
    errEl.style.display = 'block';
    return;
  }
  // Recargar perfil para reflejar el cambio
  if (window.PROFILE_PAGE) {
    const d = await _apiFetch('/auth/me');
    if (d?.id) { _profile = d; localStorage.setItem(_USER_KEY, JSON.stringify(d)); }
    const settingsEl = document.getElementById('profile-settings');
    if (settingsEl) { settingsEl.innerHTML = _renderProfileHTML(true); _bindProfilePageEvents(); }
  } else {
    openProfileModal();
  }
}

// ─── Logros ───────────────────────────────────────────────────────────────────

// La clave lleva versión: al cambiarla, la comprobación se repite una vez en las pestañas ya abiertas
// (v3: especiales de varios días, que antes solo contaban el primero)
async function _backfillAchievements() {
  if (!_token || sessionStorage.getItem('ach_backfilled_v3')) return;
  sessionStorage.setItem('ach_backfilled_v3', '1');

  const data = await _apiFetch('/auth/achievements/backfill', 'POST');
  const granted = data?.granted || [];

  // Especiales retroactivos: verificar localStorage (incluye Quest Log/archivo)
  if (typeof SPECIAL_EVENTS !== 'undefined' && typeof loadPlayedDays === 'function') {
    const playedDays = loadPlayedDays();
    // Antes, si el backfill no concedía nada, se daba la lista por vacía y se pedían otra vez
    // en cada sesión todos los especiales ya conseguidos
    const haveIds    = new Set((await authGetAchievements()).map(a => a.achievement_id));
    for (const sp of SPECIAL_EVENTS.filter(hasGameData)) {
      const achId = 'special_' + sp.date;
      if (haveIds.has(achId)) continue;
      if (typeof getAchievement === 'function' && !await achievementHasImage(getAchievement(achId))) continue;
      // Cualquier día del especial, también los de un rango (date → dateTo)
      const played = Object.keys(playedDays).some(d => getSpecialForDate(d) === sp);
      if (!played) continue;
      const res = await _apiFetch('/auth/achievements/unlock', 'POST', { achievementId: achId });
      if (res?.ok && res?.isNew) granted.push(achId);
    }
  }

  await checkTagAchievements();

  if (granted.length) {
    for (const id of granted) _showAchievementToast(id);
    if (_achGridRender) {
      _cachedAchievements = await authGetAchievements();
      _achGridRender();
    }
  }
}

async function authUnlockAchievement(id) {
  if (!_token) return false;
  if (typeof getAchievement === 'function' && !await achievementHasImage(getAchievement(id))) return false;
  const data = await _apiFetch('/auth/achievements/unlock', 'POST', { achievementId: id });
  if (data?.ok && data?.isNew) _showAchievementToast(id);
  return data?.ok === true;
}

// Avisos de logro apilados en vertical (estilo Steam): máximo 3 a la vez, el resto espera en cola
const _ACH_TOAST_MAX     = 3;
const _ACH_TOAST_STAGGER = 350;   // ms entre avisos que llegan juntos
const _achToastQueue     = [];
let _achToastsVisible    = 0;
let _achToastLastShown   = 0;
let _achToastLastSound   = 0;

let _achToastChain = Promise.resolve();

// Encadenado para que los avisos salgan en el orden en que se piden, aunque las comprobaciones de imagen tarden distinto
function _showAchievementToast(achievementId) {
  _achToastChain = _achToastChain.then(async () => {
    const a = typeof getAchievement === 'function' ? getAchievement(achievementId) : null;
    if (a && !await achievementHasImage(a)) return;  // provisional: se concede en silencio
    _achToastQueue.push({ id: achievementId, a });
    _pumpAchievementToasts();
  }).catch(() => {});
}

function _pumpAchievementToasts() {
  while (_achToastsVisible < _ACH_TOAST_MAX && _achToastQueue.length) {
    const item  = _achToastQueue.shift();
    const delay = Math.max(0, _achToastLastShown + _ACH_TOAST_STAGGER - Date.now());
    _achToastLastShown = Date.now() + delay;
    _achToastsVisible++;
    setTimeout(() => _renderAchievementToast(item), delay);
  }
}

function _renderAchievementToast({ id, a }) {
  let stack = document.getElementById('achievement-toast-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'achievement-toast-stack';
    stack.className = 'achievement-toast-stack';
    document.body.appendChild(stack);
  }

  const lang = document.documentElement.lang || 'es';
  const label = a ? getAchievementLabel(a, lang) : null;
  const name  = label ? _esc(label.name) : _esc(id);
  // La descripción dice por qué se ha conseguido (con tantos logros, el nombre solo no basta)
  const desc  = label?.desc ? `<div class="achievement-toast__desc">${_esc(label.desc)}</div>` : '';
  const img  = a ? `<img class="achievement-toast__img" src="img/achievements/${_esc(a.image)}" alt="">` : `<div class="achievement-toast__img-ph">🏆</div>`;

  const el = document.createElement('div');
  el.className = 'achievement-toast';
  el.innerHTML = `${img}<div class="achievement-toast__body"><div class="achievement-toast__label">${t('achievement_unlocked')}</div><div class="achievement-toast__name">${name}</div>${desc}</div>`;
  stack.appendChild(el);

  // Un solo sonido por tanda
  if (Date.now() - _achToastLastSound > 1500) {
    _achToastLastSound = Date.now();
    const sfx = new Audio('fx/achievement.mp3');
    sfx.volume = Math.min(1, (typeof gameVolume !== 'undefined' ? gameVolume : 80) / 100 * 0.6);
    sfx.play().catch(() => {});
  }

  // Temporizador en vez de animationend: ese evento no llega si las animaciones están desactivadas,
  // y el aviso se quedaría para siempre bloqueando la cola
  setTimeout(() => {
    el.classList.add('achievement-toast--out');
    setTimeout(() => {
      el.remove();
      _achToastsVisible--;
      _pumpAchievementToasts();
    }, 350);
  }, 6500);  // con la descripción hay más que leer
}

async function authGetAchievements() {
  if (!_token) return [];
  const data = await _apiFetch('/auth/achievements');
  return Array.isArray(data) ? data : [];
}

async function authSetAvatar(filename) {
  if (!_token) return false;
  const data = await _apiFetch('/auth/avatar', 'POST', { avatar: filename });
  if (data?.ok) {
    _profile = { ..._profile, selected_avatar: filename };
    localStorage.setItem(_USER_KEY, JSON.stringify(_profile));
    _renderAuthBtn();
  }
  return data?.ok === true;
}

// ─── Código Konami (logro oculto) ─────────────────────────────────────────────
// Se introduce en el mando que abre su "???" en el perfil, pulsando sus botones o con el teclado.
const _KONAMI = 'up,up,down,down,left,right,left,right,b,a';
let _konamiBuffer = [];

function _konamiInput(key) {
  _konamiBuffer = [..._konamiBuffer, key].slice(-10);
  if (_konamiBuffer.join(',') !== _KONAMI) return false;
  _konamiBuffer = [];
  _unlockKonami();
  return true;
}

async function _unlockKonami() {
  _closeKonamiPad();
  if (!_token) return;
  await authUnlockAchievement('easter_konami');
  if (_achGridRender) { _cachedAchievements = await authGetAchievements(); _achGridRender(); }
}

// El teclado solo cuenta con el mando abierto (igual que en móvil) y hunde el botón correspondiente
document.addEventListener('keydown', e => {
  const overlay = document.getElementById('konami-overlay');
  if (!overlay?.classList.contains('is-open')) return;
  if (e.key === 'Escape') { _closeKonamiPad(); return; }
  const map = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', b: 'b', B: 'b', a: 'a', A: 'a' };
  const key = map[e.key];
  if (key) {
    e.preventDefault();  // que las flechas no muevan la página
    _pressPadButton(overlay.querySelector(`[data-k="${key}"]`));
  }
  _konamiInput(key || e.key);
});

function _pressPadButton(btn) {
  if (!btn) return;
  btn.classList.remove('is-pressed');
  void btn.offsetWidth;  // reinicia la animación aunque se repita la misma tecla
  btn.classList.add('is-pressed');
}

const _PAD_ARROW = `<svg viewBox="0 0 10 10" width="12" height="12" fill="currentColor" aria-hidden="true"><polygon points="5,1.5 9,8 1,8"/></svg>`;

function _openKonamiPad() {
  let overlay = document.getElementById('konami-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'konami-overlay';
    overlay.className = 'konami-overlay';
    // Inspirado en el mando de NES: cuerpo gris claro, panel oscuro, cruceta negra, SELECT/START y B/A rojos
    overlay.innerHTML = `
      <div class="konami-pad" role="dialog" aria-modal="true">
        <button type="button" class="konami-pad__close" aria-label="${t('btn_close')}">&times;</button>
        <div class="konami-pad__face">
          <div class="konami-pad__dpad">
            <button type="button" class="konami-pad__dir konami-pad__dir--up"    data-k="up"    aria-label="↑">${_PAD_ARROW}</button>
            <button type="button" class="konami-pad__dir konami-pad__dir--left"  data-k="left"  aria-label="←">${_PAD_ARROW}</button>
            <span class="konami-pad__center"><span></span></span>
            <button type="button" class="konami-pad__dir konami-pad__dir--right" data-k="right" aria-label="→">${_PAD_ARROW}</button>
            <button type="button" class="konami-pad__dir konami-pad__dir--down"  data-k="down"  aria-label="↓">${_PAD_ARROW}</button>
          </div>
          <div class="konami-pad__mid">
            <span class="konami-pad__stripe"></span>
            <span class="konami-pad__stripe"></span>
            <div class="konami-pad__labels"><span>SELECT</span><span>START</span></div>
            <div class="konami-pad__ss">
              <button type="button" class="konami-pad__pill" data-k="select" aria-label="Select"></button>
              <button type="button" class="konami-pad__pill" data-k="start"  aria-label="Start"></button>
            </div>
            <span class="konami-pad__stripe"></span>
          </div>
          <div class="konami-pad__right">
            <span class="konami-pad__brand" aria-hidden="true">KONAMI</span>
            <div class="konami-pad__ab">
              <div class="konami-pad__key"><span class="konami-pad__tile"><button type="button" class="konami-pad__btn" data-k="b" aria-label="B"></button></span><span class="konami-pad__letter">B</span></div>
              <div class="konami-pad__key"><span class="konami-pad__tile"><button type="button" class="konami-pad__btn" data-k="a" aria-label="A"></button></span><span class="konami-pad__letter">A</span></div>
            </div>
          </div>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    overlay.addEventListener('click', e => {
      if (e.target === overlay || e.target.closest('.konami-pad__close')) { _closeKonamiPad(); return; }
      const btn = e.target.closest('[data-k]');
      if (!btn) return;
      _pressPadButton(btn);
      _konamiInput(btn.dataset.k);
    });
  }
  _konamiBuffer = [];
  overlay.classList.add('is-open');
}

function _closeKonamiPad() {
  document.getElementById('konami-overlay')?.classList.remove('is-open');
}

// Carga js/database.js bajo demanda (páginas que no lo incluyen, como el perfil)
let _gameDbPromise = null;
function _loadGameDb() {
  if (typeof GAME_DB !== 'undefined') return Promise.resolve();
  return _gameDbPromise ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'js/database.js';
    s.onload = resolve;
    s.onerror = reject;
    document.head.appendChild(s);
  });
}

// Categorías de la sección de trofeos, en orden. Los especiales van al final, tras la línea de puntos.
const _ACH_CATEGORIES = ['general', 'frame', 'perfect', 'ranking', 'genre', 'music', 'company', 'secret', 'special'];
const _isGauntletAch = a => a.id.startsWith('gauntlet_');
function _achCategory(a) {
  if (a.hidden) return 'secret';
  if (achievementReward(a.id).type === 'frame') return 'frame';
  return { perfect: 'perfect', week: 'ranking', tag: 'genre', track: 'music', dev: 'company', special: 'special' }[a.id.split('_')[0]] || 'general';
}

// Pestañas de la bandeja de trofeos: una por modo de juego. Si no hay trofeos del Desafío que enseñar, no salen
let _achTab = 'daily';
function _initAchTabs(show, renderGrid) {
  const tabsEl = document.getElementById('ach-tabs');
  const panel  = document.getElementById('achievements-grid');
  if (!tabsEl) return;
  tabsEl.hidden = !show;
  if (!show) {
    _achTab = 'daily';
    ['role', 'tabindex', 'aria-labelledby'].forEach(n => panel.removeAttribute(n));
    return;
  }
  const tabs = [...tabsEl.querySelectorAll('[role="tab"]')];
  const mark = () => {
    for (const tab of tabs) {
      const on = tab.dataset.tab === _achTab;
      tab.setAttribute('aria-selected', on);
      tab.tabIndex = on ? 0 : -1;
    }
    panel.setAttribute('role', 'tabpanel');
    panel.tabIndex = 0;
    panel.setAttribute('aria-labelledby', `ach-tab-${_achTab}`);
    // data-i18n también cambia, para que siga bien al cambiar de idioma
    const sub = document.getElementById('ach-sub');
    sub.dataset.i18n = _achTab === 'gauntlet' ? 'ach_gauntlet_sub' : 'profile_achievements_sub';
    sub.textContent = t(sub.dataset.i18n);
  };
  const select = tab => {
    if (tab.dataset.tab === _achTab) return;
    _achTab = tab.dataset.tab;
    mark();
    renderGrid();
  };
  mark();
  tabsEl.onclick = e => { const tab = e.target.closest('[role="tab"]'); if (tab) select(tab); };
  // Con el teclado, las flechas cambian de pestaña
  tabsEl.onkeydown = e => {
    const i = tabs.indexOf(e.target);
    const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (i < 0 || next === undefined) return;
    e.preventDefault();
    const tab = tabs[(next + tabs.length) % tabs.length];
    tab.focus();
    select(tab);
  };
}

// Progreso de un logro por niveles: { cur, goal } o null si no se sabe.
// Tags y compañías: lo guarda el juego al contar aciertos. Partidas y racha: estadísticas del servidor.
function _achProgress(id) {
  const m = id.match(/^(tag|track|dev)_(.+)_(\d+)$/);
  if (m) {
    let counts = null;
    try { counts = JSON.parse(localStorage.getItem(`ostquest_ach_progress_${_profile?.id}`)); } catch {}
    if (!counts?.[m[1]]) return null;
    return { cur: counts[m[1]][m[2]] || 0, goal: Number(m[3]) };
  }
  if (!_serverStats) return null;
  if (id === 'played_30') return { cur: _serverStats.played || 0, goal: 30 };
  if (id === 'streak_7')  return { cur: _serverStats.streak || 0, goal: 7 };
  // Plenos y podio: el servidor los cuenta desde la fecha de inicio de estos logros
  const sp = _serverStats.achievementProgress;
  const perfect = id.match(/^perfect_(\d+)$/);
  if (perfect && sp) return { cur: sp.perfect || 0, goal: Number(perfect[1]) };
  if (id === 'week_top3_x3' && sp) return { cur: sp.top3Weeks || 0, goal: 3 };
  return null;
}

function _renderAchievementsHTML(unlocked, available) {
  if (typeof ACHIEVEMENTS_DB === 'undefined') return '';
  const unlockedIds = new Set(unlocked.map(a => a.achievement_id));
  const lang     = document.documentElement.lang || 'es';
  const detailed = _achView() === 'detailed';

  function _item(a) {
    const isUnlocked = unlockedIds.has(a.id);
    const label      = getAchievementLabel(a, lang);
    const isHidden   = a.hidden && !isUnlocked;
    const name = isHidden ? '???' : _esc(label.name);
    const desc = isHidden ? '???' : _esc(label.desc || '');
    const prog = !isUnlocked ? _achProgress(a.id) : null;
    const progText = prog ? `${Math.min(prog.cur, prog.goal)}/${prog.goal}` : '';
    const cls = ['achievement-card', isUnlocked ? 'achievement-card--unlocked' : 'achievement-card--locked',
      _profile?.selected_avatar === a.image ? 'achievement-card--selected' : '', detailed ? 'achievement-row' : ''].filter(Boolean).join(' ');
    const icon = isHidden
      ? `<div class="achievement-card__mystery">?</div>`
      : achievementImageMissing(a) ? `<div class="achievement-card__mystery">${_ICON_GAUNTLET}</div>`  // provisional (solo GM)
      : `<img class="achievement-card__img" src="img/achievements/${_esc(a.image)}" alt="${name}" loading="lazy">`;
    // El "???" del código Konami abre un mando para introducirlo (la pista de que hay que hacer algo)
    const reward = isHidden ? '' : _esc(_achRewardText(a.id));
    const konami = a.id === 'easter_konami' && !isUnlocked ? ' data-konami="1"' : '';
    const attrs = `class="${cls}" data-id="${_esc(a.id)}" data-img="${isHidden ? '' : _esc(a.image)}" data-name="${name}" data-desc="${desc}" data-progress="${progText}" data-reward="${reward}"${konami}`;

    if (!detailed) return `<div ${attrs}>${icon}</div>`;
    const bar = prog
      ? `<div class="ach-progress"><div class="ach-progress__bar"><span style="width:${Math.min(100, Math.round(prog.cur / prog.goal * 100))}%"></span></div><span class="ach-progress__num">${progText}</span></div>`
      : '';
    return `<div ${attrs}>
      <div class="achievement-row__icon">${icon}</div>
      <div class="achievement-row__text">
        <div class="achievement-row__name">${name}</div>
        <div class="achievement-row__desc">${desc}</div>
        ${reward ? `<div class="ach-reward">${reward}</div>` : ''}
        ${bar}
      </div>
    </div>`;
  }

  // Interruptor "Solo conseguidos" del perfil
  const list = _achOnlyUnlocked() ? available.filter(a => unlockedIds.has(a.id)) : available;
  if (!list.length) return `<p class="achievements-grid__empty">${t('ach_none_unlocked')}</p>`;

  // Compacta: las categorías van seguidas, cada una con su encabezado y separadas por una barra vertical.
  // Varias caben en la misma fila; una con muchos trofeos ocupa el ancho y sus iconos pasan a la fila siguiente.
  if (!detailed) {
    const groups = _ACH_CATEGORIES.map(cat => {
      const items = list.filter(a => _achCategory(a) === cat);
      if (!items.length) return '';
      const all  = available.filter(a => _achCategory(a) === cat);
      const done = all.filter(a => unlockedIds.has(a.id)).length;
      return `<section class="ach-group">
        <div class="ach-group__head">
          <span class="ach-cat__title">${t('ach_cat_' + cat)}</span>
          <span class="ach-cat__count">${done}/${all.length}</span>
        </div>
        <div class="ach-cat__items ach-cat__items--compact">${items.map(_item).join('')}</div>
      </section>`;
    });
    return `<div class="ach-compact"><div class="ach-compact__flow">${groups.join('')}</div></div>`;
  }

  const closed = _achClosedCats();
  return _ACH_CATEGORIES.map(cat => {
    const items = list.filter(a => _achCategory(a) === cat);
    if (!items.length) return '';
    const all  = available.filter(a => _achCategory(a) === cat);
    const done = all.filter(a => unlockedIds.has(a.id)).length;
    return `<details class="ach-cat${cat === 'special' ? ' ach-cat--special' : ''}" data-cat="${cat}"${closed.has(cat) ? '' : ' open'}>
      <summary class="ach-cat__head">
        <span class="ach-cat__title">${t('ach_cat_' + cat)}</span>
        <span class="ach-cat__count">${done}/${all.length}</span>
      </summary>
      <div class="ach-cat__items ach-cat__items--detailed">${items.map(_item).join('')}</div>
    </details>`;
  }).join('');
}

// Lo que da un logro, si no es un avatar: "Adorno", "Marco", "Título: …"
function _achRewardText(id) {
  const reward = achievementReward(id);
  if (reward.type === 'avatar') return '';
  const title = reward[document.documentElement.lang] || reward.es;
  return t('reward_' + reward.type) + (title ? ': ' + title.replace('{nick}', _profile?.username || '…') : '');
}

// Categorías que el jugador ha cerrado en la vista detallada
const _ACH_CLOSED_KEY = 'ostquest_ach_closed';
function _achClosedCats() {
  try { return new Set(JSON.parse(localStorage.getItem(_ACH_CLOSED_KEY)) || []); } catch { return new Set(); }
}

const _ACH_FILTER_KEY = 'ostquest_ach_only_unlocked';
function _achOnlyUnlocked() {
  try { return localStorage.getItem(_ACH_FILTER_KEY) === '1'; } catch { return false; }
}

const _ACH_VIEW_KEY = 'ostquest_ach_view';
function _achView() {
  try { return localStorage.getItem(_ACH_VIEW_KEY) === 'detailed' ? 'detailed' : 'compact'; } catch { return 'compact'; }
}

function _bindAchievementEvents() {
  const isTouch = window.matchMedia('(hover: none) and (pointer: coarse)').matches;

  if (isTouch) {
    _bindAchievementSheet();
  } else {
    _bindAchievementTooltip();
  }
}

// Tooltip de logro (nombre, descripción y progreso), encima del elemento o debajo si no cabe.
// Lo usan la rejilla de trofeos y los iconos de trofeos recientes
function _showAchTip(el, name, desc, progress = '', reward = '') {
  let tip = document.getElementById('ach-tooltip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'ach-tooltip';
    tip.className = 'ach-tooltip';
    document.body.appendChild(tip);
  }
  const prog = progress ? `<div class="ach-tooltip__progress">${t('ach_progress')}: ${_esc(progress)}</div>` : '';
  tip.innerHTML = `<div class="ach-tooltip__name">${_esc(name)}</div>${desc ? `<div class="ach-tooltip__desc">${_esc(desc)}</div>` : ''}${reward ? `<div class="ach-reward">${_esc(reward)}</div>` : ''}${prog}`;
  tip.style.display = 'block';
  const r  = el.getBoundingClientRect();
  const tw = tip.offsetWidth;
  const th = tip.offsetHeight;
  let left = r.left + window.scrollX + r.width / 2 - tw / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - tw - 8));
  const topAbove = r.top + window.scrollY - th - 8;
  tip.style.left = left + 'px';
  tip.style.top  = (topAbove > 0 ? topAbove : r.bottom + window.scrollY + 8) + 'px';
}

function _hideAchTip() {
  const tip = document.getElementById('ach-tooltip');
  if (tip) tip.style.display = 'none';
}

// Atributos de un icono de trofeo reciente (menú de usuario, tarjeta del perfil, tarjeta de jugador):
// el tooltip se monta con ellos, con un solo listener para todos aunque los iconos se pinten después
function _achIconAttrs(a) {
  const { name, desc } = getAchievementLabel(a, document.documentElement.lang || 'es');
  return `alt="${_esc(name)}" data-ach-name="${_esc(name)}" data-ach-desc="${_esc(desc || '')}"`;
}

document.addEventListener('mouseover', e => {
  const icon = e.target.closest?.('[data-ach-name]');
  if (!icon) return;
  _showAchTip(icon, icon.dataset.achName, icon.dataset.achDesc);
  icon.addEventListener('mouseleave', _hideAchTip, { once: true });
});
// En móvil no hay ratón: al tocar el icono se muestra unos segundos; tocar fuera lo cierra
let _achTipTimer = null;
document.addEventListener('click', e => {
  const icon = e.target.closest?.('[data-ach-name]');
  clearTimeout(_achTipTimer);
  if (!icon) { _hideAchTip(); return; }
  _showAchTip(icon, icon.dataset.achName, icon.dataset.achDesc);
  _achTipTimer = setTimeout(_hideAchTip, 3500);
});

function _bindAchievementTooltip() {
  // En la vista detallada el nombre y la descripción ya se ven: sin tooltip
  document.querySelectorAll('.achievement-card:not(.achievement-row)').forEach(card => {
    card.addEventListener('mouseenter', () => _showAchTip(card, card.dataset.name, card.dataset.desc, card.dataset.progress, card.dataset.reward));
    card.addEventListener('mouseleave', _hideAchTip);
  });

  document.querySelectorAll('.achievement-card[data-konami]').forEach(card => {
    card.addEventListener('click', _openKonamiPad);
  });

  document.querySelectorAll('.achievement-card--unlocked').forEach(card => {
    card.addEventListener('click', async () => {
      const img = card.dataset.img;
      if (!img || card.dataset.reward) return;   // solo los que dan avatar
      const ok = await authSetAvatar(img);
      if (ok) {
        document.querySelectorAll('.achievement-card--selected').forEach(c => c.classList.remove('achievement-card--selected'));
        card.classList.add('achievement-card--selected');
        const cardEl = document.getElementById('profile-card');
        if (cardEl) cardEl.innerHTML = _renderProfileCardHTML(_cachedAchievements);
        if (typeof showToast === 'function') showToast(t('auth_saved'));
      }
    });
  });
}

function _bindAchievementSheet() {
  let overlay = document.getElementById('ach-sheet-overlay');
  let sheet   = document.getElementById('ach-sheet');

  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'ach-sheet-overlay';
    overlay.className = 'ach-sheet-overlay';
    document.body.appendChild(overlay);
  }
  if (!sheet) {
    sheet = document.createElement('div');
    sheet.id = 'ach-sheet';
    sheet.className = 'ach-sheet';
    sheet.innerHTML = `
      <div class="ach-sheet__handle"></div>
      <div id="ach-sheet-media"></div>
      <p class="ach-sheet__name" id="ach-sheet-name"></p>
      <p class="ach-sheet__desc" id="ach-sheet-desc"></p>
      <p class="ach-reward" id="ach-sheet-reward"></p>
      <p class="ach-sheet__progress" id="ach-sheet-progress"></p>
      <button class="ach-sheet__avatar-btn" id="ach-sheet-btn"></button>
    `;
    document.body.appendChild(sheet);
  }

  const closeSheet = () => {
    overlay.classList.remove('is-open');
    sheet.classList.remove('is-open');
  };

  overlay.onclick = closeSheet;

  document.getElementById('ach-sheet-btn').onclick = async () => {
    const btn = document.getElementById('ach-sheet-btn');
    const img = btn.dataset.img;
    if (!img) return;
    const ok = await authSetAvatar(img);
    if (ok) {
      document.querySelectorAll('.achievement-card--selected').forEach(c => c.classList.remove('achievement-card--selected'));
      document.querySelectorAll('.achievement-card--unlocked').forEach(c => {
        if (c.dataset.img === img) c.classList.add('achievement-card--selected');
      });
      const cardEl = document.getElementById('profile-card');
      if (cardEl) cardEl.innerHTML = _renderProfileCardHTML(_cachedAchievements);
      closeSheet();
      if (typeof showToast === 'function') showToast(t('auth_saved'));
    }
  };

  document.querySelectorAll('.achievement-card').forEach(card => {
    card.addEventListener('click', () => {
      if (card.dataset.konami) { _openKonamiPad(); return; }
      const img      = card.dataset.img || '';
      const unlocked = card.classList.contains('achievement-card--unlocked');

      document.getElementById('ach-sheet-media').innerHTML = img
        ? `<img class="ach-sheet__img" src="img/achievements/${_esc(img)}" alt="">`
        : `<div class="ach-sheet__img-placeholder">?</div>`;

      document.getElementById('ach-sheet-name').textContent = card.dataset.name || '?';
      document.getElementById('ach-sheet-desc').textContent = card.dataset.desc || '';
      document.getElementById('ach-sheet-reward').textContent = card.dataset.reward || '';
      const progEl = document.getElementById('ach-sheet-progress');
      if (progEl) {
        progEl.textContent  = card.dataset.progress ? `${t('ach_progress')}: ${card.dataset.progress}` : '';
        progEl.style.display = card.dataset.progress ? '' : 'none';
      }

      const btn = document.getElementById('ach-sheet-btn');
      btn.textContent  = t('ach_set_avatar');
      btn.dataset.img  = img;
      btn.style.display = (unlocked && img && !card.dataset.reward) ? '' : 'none';   // solo los que dan avatar

      overlay.classList.add('is-open');
      sheet.classList.add('is-open');
    });
  });
}

// ─── Utils ────────────────────────────────────────────────────────────────────

function _validUname(s) { return s && /^[a-zA-Z0-9_]{3,20}$/.test(s); }
function _esc(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function authGetSession() { return _token; }
function authGetProfile() { return _profile; }
