// OST Quest - Main Game Controller


let currentGroups  = [];
let colStates      = [];
let currentDateStr = '';
let isArchiveMode  = false;
let playingCol     = -1;
let loadingCol     = -1;
let gameFinished   = false;
let _loadingToastTimer = null;

// Logro oculto de rapidez: cuándo empezó a sonar cada canción y cuándo se pulsó una portada de su columna
const FAST_GUESS_MS = 7000;
let _heardAt  = [];
let _pickedAt = [];

// ─── Bootstrap ────────────────────────────────────────────────────────────────

async function initGame(dateStr, archiveMode) {
  currentDateStr = dateStr;
  isArchiveMode  = archiveMode;
  _heardAt = []; _pickedAt = [];
  gameFinished   = false;
  stopAudio();
  document.getElementById('gm-panel').style.display = 'none';

  showLoadingScreen(true);
  const groups = await generateDailyGame(dateStr);
  if (!groups) {
    // Se queda la pantalla de carga con el aviso; sin quest no hay nada que jugar
    document.querySelector('#loading-screen .loading-spinner')?.remove();
    const text = document.querySelector('#loading-screen .loading-text');
    text.dataset.i18n = 'load_error';  // que un cambio de idioma no vuelva a poner "Cargando…"
    text.textContent  = t('load_error');
    return;
  }
  currentGroups = groups;

  // Restaurar progreso guardado (solo día actual, no archivo)
  const saved = loadDayProgress(dateStr);
  if (saved) {
    colStates = saved;
  } else {
    colStates = [
      { locked: false, solved: false, pickedId: null, pickedPos: null, correct: false },
      { locked: true,  solved: false, pickedId: null, pickedPos: null, correct: false },
      { locked: true,  solved: false, pickedId: null, pickedPos: null, correct: false },
    ];
  }

  await Promise.all(currentGroups.map(async (g) => {
    g.assets = await Promise.all(g.covers.map(cv =>
      getGameAssets(cv, cv.id === g.answer.id ? (g.trackIndex || 0) : 0)
    ));
  }));
  // Quest del día: los fragmentos preparados por el worker (el Quest Log usa las canciones originales)
  if (!archiveMode) await applyDailyClips(dateStr, currentGroups);

  showLoadingScreen(false);
  renderAll();

  // Precachear el audio directo de las 3 columnas
  _prewarmAnswerAudio(0);
  _prewarmAnswerAudio(1);
  _prewarmAnswerAudio(2);

  // Si ya estaba terminado al recargar, mostrar end modal directamente.
  // Partidas terminadas antes de que el resultado se guardara al responder: se guardan ahora
  if (saved && colStates.every(s => s.solved)) {
    _recordFinishedQuest();
    gameFinished = true;
    setTimeout(() => openEndModal(colStates.filter(s => s.correct).length), 300);
  }
}

// ─── Rendering ────────────────────────────────────────────────────────────────

function renderAll() {
  const wrapper = document.getElementById('columns-wrapper');
  wrapper.innerHTML = '';
  currentGroups.forEach((_, gi) => renderColumn(gi, wrapper));
  updateScoreDisplay();
}

function renderColumn(gi, wrapper) {
  const g  = currentGroups[gi];
  const st = colStates[gi];

  const col = document.createElement('div');
  col.className = [
    'col',
    st.locked               ? 'col--locked'  : '',
    st.solved && st.correct  ? 'col--correct' : '',
    st.solved && !st.correct ? 'col--wrong'   : '',
    !st.locked && !st.solved ? 'col--active'  : '',
  ].filter(Boolean).join(' ');
  col.id = `col-${gi}`;

  // Header
  const hdr = document.createElement('div');
  hdr.className = 'col__header' + (playingCol === gi ? ' col__header--playing' : '');
  const isLoading = loadingCol === gi;
  // El triángulo de play va desplazado 2 a la derecha (7–21, no 5–19) para que se vea centrado:
  // su peso visual está en el lado ancho y, centrado por su caja, parece desviado a la izquierda
  const playIcon = isLoading
    ? `<svg class="col__loading-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 2a10 10 0 1 0 10 10"/></svg>`
    : playingCol === gi
      ? `<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>`
      : `<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="7,3 21,12 7,21"/></svg>`;
  const hintText = isLoading
    ? t('audio_loading')
    : st.solved
      ? `<strong>${localizeGame(g.answer).game}</strong>`
      : st.locked
        ? t('col_locked')
        : playingCol === gi
          ? `<span class="col__hint-guessing">${t('col_guessing')}</span>`
          : withIcons(t('col_play_hint'));

  hdr.innerHTML = `
    <button class="play-btn" aria-label="Reproducir / pausar" ${st.locked ? 'disabled' : ''}>
      ${playIcon}
    </button>
    <span class="col__track-hint">${hintText}</span>
    ${playingCol === gi && !isLoading ? '<span class="col__eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>' : ''}`;

  // Toda la barra reproduce/pausa (en móvil el botón queda lejos del pulgar); el clic en el botón llega por burbujeo
  if (!st.locked) {
    hdr.classList.add('col__header--clickable');
    hdr.addEventListener('click', () => togglePlay(gi));
  }
  col.appendChild(hdr);

  // Covers
  const grid = document.createElement('div');
  grid.className = 'covers-grid';

  g.covers.forEach((cv, ci) => {
    const asset = g.assets[ci];
    const item  = document.createElement('div');
    item.className = 'cover-item';

    if (st.solved) {
      const isAnswer = cv.id === g.answer.id;
      const isPicked = cv.id === st.pickedId;
      if (isPicked && isAnswer) {
        // Correct pick: highlight green, rest dimmed
        item.classList.add('cover-item--correct-pick');
      } else if (isPicked) {
        // Wrong pick: slightly dimmed + red outline
        item.classList.add('cover-item--wrong-pick');
      } else if (isAnswer) {
        // Correct answer (when user picked wrong): highlight green
        item.classList.add('cover-item--answer');
      } else {
        // Neither picked nor answer: fully dimmed
        item.classList.add('cover-item--dimmed');
      }
    }

    const lcv      = localizeGame(cv);
    const fallback = `https://placehold.co/400x400/1a1d25/b8e030?text=${encodeURIComponent(lcv.game)}`;
    const nameLen  = lcv.game.length;
    const labelFs  = nameLen > 24 ? '11px' : '13px';
    item.innerHTML = `
      <img src="${lcv.cover || fallback}" alt="${lcv.game}" loading="lazy"
           onerror="this.onerror=null;this.src='${fallback}'">
      <span class="cover-item__label" style="font-size:${labelFs}">${lcv.game}</span>`;

    if (!st.locked) {
      if (!st.solved) {
        item.addEventListener('click', () => openGuessModal(gi, cv, ci));
      } else {
        // Columna resuelta: mostrar info del juego
        item.addEventListener('click', () => openInfoModal(cv, asset, gi));
      }
    }
    grid.appendChild(item);
  });
  col.appendChild(grid);

  // Lock overlay
  if (st.locked) {
    const lock = document.createElement('div');
    lock.className = 'lock-overlay';
    lock.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="36" height="36">
      <rect x="3" y="11" width="18" height="11" rx="2"/>
      <path d="M7 11V7a5 5 0 0 1 10 0v4"/>
    </svg>`;
    col.appendChild(lock);
  }

  wrapper.appendChild(col);
}

function rerenderColumn(gi) {
  const wrapper = document.getElementById('columns-wrapper');
  const old = document.getElementById(`col-${gi}`);
  if (!old) return;
  const tmp = document.createElement('div');
  renderColumn(gi, tmp);
  wrapper.replaceChild(tmp.firstChild, old);
}

// ─── Audio ────────────────────────────────────────────────────────────────────

function stopAudio() {
  clearTimeout(_loadingToastTimer);
  _loadingToastTimer = null;
  hideToast();
  stopTrack();
  playingCol = -1;
  loadingCol = -1;
}

function togglePlay(gi) {
  if (playingCol === gi) {
    stopAudio();
    rerenderColumn(gi);
    return;
  }

  const prevPlaying = playingCol;
  stopAudio();
  if (prevPlaying >= 0) rerenderColumn(prevPlaying);

  const g      = currentGroups[gi];
  const ansIdx = g.covers.indexOf(g.answer);
  const asset  = g.assets[ansIdx];

  if (!asset?.audioUrl) {
    showToast(t('audio_unavailable'));
    return;
  }

  playingCol = gi;
  rerenderColumn(gi);

  playTrack(
    asset,
    () => {
      const wasLoading = loadingCol === gi;
      stopAudio();
      rerenderColumn(gi);
      if (wasLoading) showToast(t('audio_error'), 'error', true);
    },
    () => {
      loadingCol = gi;
      rerenderColumn(gi);
      if (asset.audioUrl.includes('archive.org')) {
        _loadingToastTimer = setTimeout(() => {
          _loadingToastTimer = null;
          if (loadingCol === gi) showToast(t('audio_slow_archive'), 'warn', true);
        }, 4000);
      }
    },
    () => {
      // Ya suena de verdad (tras cargar): desde aquí cuenta el tiempo del logro de rapidez
      _heardAt[gi] ??= performance.now();
      clearTimeout(_loadingToastTimer);
      _loadingToastTimer = null;
      hideToast();
      if (loadingCol === gi) { loadingCol = -1; rerenderColumn(gi); }
    },
    () => {
      clearTimeout(_loadingToastTimer);
      _loadingToastTimer = null;
      hideToast();
      loadingCol = -1;
      playingCol = -1;
      rerenderColumn(gi);
      showToast(t('audio_error'), 'error', true);
    }
  );
}

// ─── Modals ───────────────────────────────────────────────────────────────────

const MODAL_PREVIEW_SECS = 30;
let _modalStopTimer    = null;
let _modalFadeInterval = null;

function _stopModalPreview() {
  clearTimeout(_modalStopTimer);
  clearInterval(_modalFadeInterval);
  _modalStopTimer    = null;
  _modalFadeInterval = null;
}

function _cleanupModalPlayer() {
  _stopModalPreview();
  const audio = document.querySelector('.modal-player__audio');
  if (audio) { audio.pause(); audio.currentTime = 0; }
}

function _initModalAudioPlayer(startSeconds = 0) {
  const wrap = document.querySelector('.modal-player');
  if (!wrap) return;
  const audio = wrap.querySelector('.modal-player__audio');
  const btn   = wrap.querySelector('.modal-player__btn');
  const fill  = wrap.querySelector('.modal-player__fill');
  const time  = wrap.querySelector('.modal-player__time');

  audio.volume = gameVolume / 100;

  let _modalWaiting = false;
  let _hadError     = false;
  let _modalPlayed  = false;
  function updateBtn() {
    btn.innerHTML = _modalWaiting ? _LOADING_SM : audio.paused ? _PLAY_SM : _PAUSE_SM;
  }

  function seekToStart() {
    if (audio.readyState >= 1) {
      audio.currentTime = startSeconds;
    } else {
      audio.addEventListener('loadedmetadata', () => { audio.currentTime = startSeconds; }, { once: true });
    }
  }
  seekToStart();

  function startModalPreview() {
    _stopModalPreview();
    const fadeSecs  = 3;
    const fadeSteps = 20;
    const elapsed   = Math.max(0, audio.currentTime - startSeconds);
    const remaining = (MODAL_PREVIEW_SECS - elapsed) * 1000;

    _modalStopTimer = setTimeout(() => {
      const baseVol = audio.volume;
      let step = 0;
      _modalFadeInterval = setInterval(() => {
        step++;
        audio.volume = baseVol * (1 - step / fadeSteps);
        if (step >= fadeSteps) {
          clearInterval(_modalFadeInterval); _modalFadeInterval = null;
          const played = _modalPlayed;
          audio.pause();
          audio.currentTime = startSeconds;
          audio.volume = gameVolume / 100;
          fill.style.width = '0%';
          time.textContent = `${_fmtTime(0)} / ${_fmtTime(MODAL_PREVIEW_SECS)}`;
          if (!played) {
            _clearSlowToast();
            hideToast();
            _hadError = true;
            showToast(t('audio_error'), 'error', true);
          }
          updateBtn();
        }
      }, (fadeSecs * 1000) / fadeSteps);
    }, Math.max(0, remaining - fadeSecs * 1000));
  }

  btn.addEventListener('click', () => {
    if (audio.paused) {
      const prev = playingCol;
      stopAudio();
      if (prev >= 0) rerenderColumn(prev);
      if (_hadError) { audio.load(); _hadError = false; seekToStart(); }
      audio.play().catch(() => {});
    } else {
      audio.pause();
      _stopModalPreview();
    }
  });
  function _startSlowToast() {
    if (audio.src.includes('archive.org') && !_loadingToastTimer) {
      _loadingToastTimer = setTimeout(() => {
        _loadingToastTimer = null;
        if (_modalWaiting) showToast(t('audio_slow_archive'), 'warn', true);
      }, 4000);
    }
  }
  function _clearSlowToast() { clearTimeout(_loadingToastTimer); _loadingToastTimer = null; }

  audio.addEventListener('play',    () => {
    _modalWaiting = false; updateBtn(); startModalPreview();
    if (audio.readyState < 3) _startSlowToast();
  });
  audio.addEventListener('playing', () => { _modalWaiting = false; _modalPlayed = true; _clearSlowToast(); hideToast(); updateBtn(); });
  audio.addEventListener('waiting', () => { _modalWaiting = true;  updateBtn(); _startSlowToast(); });
  audio.addEventListener('pause',   () => { _modalWaiting = false; _clearSlowToast(); hideToast(); updateBtn(); });
  audio.addEventListener('ended',   () => { _modalWaiting = false; updateBtn(); _stopModalPreview(); });
  audio.addEventListener('error',   () => {
    // Falló el fragmento del worker: se cambia a la canción original sin avisar
    if (_modalAsset && audio.src === _modalAsset.audioUrl && useClipFallback(_modalAsset)) {
      const wanted = _modalWaiting || !audio.paused;
      startSeconds = _modalAsset.startSeconds || 0;
      audio.src = _modalAsset.audioUrl;
      seekToStart();
      if (wanted) audio.play().catch(() => {});
      return;
    }
    _hadError     = true;
    _modalWaiting = false;
    _clearSlowToast();
    hideToast();
    btn.innerHTML = _PLAY_SM;
    btn.setAttribute('aria-label', t('aria_play'));
    showToast(t('audio_error'), 'error', true);
  });
  audio.addEventListener('timeupdate', () => {
    const elapsed = Math.min(Math.max(0, audio.currentTime - startSeconds), MODAL_PREVIEW_SECS);
    fill.style.width  = `${(elapsed / MODAL_PREVIEW_SECS) * 100}%`;
    time.textContent  = `${_fmtTime(elapsed)} / ${_fmtTime(MODAL_PREVIEW_SECS)}`;
  });

  time.textContent = `${_fmtTime(0)} / ${_fmtTime(MODAL_PREVIEW_SECS)}`;
}

function openGuessModal(gi, cv, ci) {
  _pickedAt[gi] = performance.now();
  const asset    = currentGroups[gi].assets[ci];
  const lcv      = localizeGame(cv);
  const fallback = `https://placehold.co/400x400/1a1d25/b8e030?text=${encodeURIComponent(lcv.game)}`;

  document.getElementById('modal-inner').innerHTML = `
    <div class="modal__cover-wrap">
      <img src="${lcv.cover || fallback}" alt="${lcv.game}"
           onerror="this.onerror=null;this.src='${fallback}'">
    </div>
    <div class="modal__body">
      <h2 class="modal__game-name">${lcv.game}${cv.year ? `<span class="modal__game-year">${cv.year}</span>` : ''}</h2>
      <button class="btn btn--guess" id="confirm-btn">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="18" height="18">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
        ${t('guess_confirm')}
      </button>
    </div>`;

  document.getElementById('confirm-btn').addEventListener('click', () => {
    closeModal();
    resolveGuess(gi, cv, ci);
  });
  openModal();
}

// ─── Tutorial ────────────────────────────────────────────────────────────────

function openTutorialModal() {
  document.getElementById('modal-inner').innerHTML = `
    <button class="modal__close-x" id="tutorial-close">&times;</button>
    <div class="modal__body">
      <h2 class="modal__tutorial-title">${t('tutorial_title')}</h2>
      <ul class="tutorial-steps">
        <li>
          <span class="tutorial-step__icon"><svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><polygon points="7,3 21,12 7,21"/></svg></span>
          <div><strong>${t('tutorial_listen_h')}</strong><p>${withIcons(t('tutorial_listen_b'))}</p></div>
        </li>
        <li>
          <span class="tutorial-step__icon">?</span>
          <div><strong>${t('tutorial_guess_h')}</strong><p>${t('tutorial_guess_b')}</p></div>
        </li>
        <li>
          <span class="tutorial-step__icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" width="16" height="16"><path d="M8 21h8M12 17v4M17 4h3v3c0 2.8-2.2 5-5 5M7 4H4v3c0 2.8 2.2 5 5 5"/><path d="M7 4h10v6a5 5 0 01-10 0V4z"/></svg></span>
          <div><strong>${t('tutorial_ach_h')}</strong><p>${t('tutorial_ach_b')}</p></div>
        </li>
      </ul>
      <hr class="tutorial-divider">
      <div class="tutorial-btns">
        <div class="tutorial-btn-item">
          <span class="tutorial-step__icon">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" width="18" height="18">
              <path d="M6 2c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6H6z"/>
              <path d="M14 2v6h6"/>
              <line x1="8" y1="13" x2="16" y2="13"/>
              <line x1="8" y1="17" x2="13" y2="17"/>
            </svg>
          </span>
          <div><strong>${t('tutorial_archive_h')}</strong><p>${t('tutorial_archive_b')}</p></div>
        </div>
        <div class="tutorial-btn-item">
          <span class="tutorial-step__icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" width="18" height="18"><path d="M9 20V8h6v12M3 20v-7h6M15 20v-4h6v4M2 20h20"/></svg></span>
          <div><strong>${t('tutorial_ranking_h')}</strong><p>${t('tutorial_ranking_b')}</p></div>
        </div>
        <div class="tutorial-btn-item">
          <span class="tutorial-step__icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" width="18" height="18"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-7 8-7s8 3 8 7"/></svg></span>
          <div><strong>${t('tutorial_stats_h')}</strong><p>${t('tutorial_stats_b')}</p></div>
        </div>
      </div>
    </div>`;

  document.getElementById('tutorial-close').addEventListener('click', () => {
    localStorage.setItem('ostquest_tutorial', '1');
    closeModal();
  });
  openModal();
}

function toggleTutorialPanel() {
  const panel = document.getElementById('tutorial-panel');
  const btn = document.getElementById('btn-help');
  if (!panel) { openTutorialModal(); return; }
  const isOpen = !panel.classList.contains('is-open');
  document.documentElement.style.setProperty('--tp-height', isOpen ? `${panel.scrollHeight}px` : '0px');
  panel.classList.toggle('is-open', isOpen);
  panel.setAttribute('aria-hidden', isOpen ? 'false' : 'true');
  btn?.classList.toggle('is-active', isOpen);
  if (isOpen) localStorage.setItem('ostquest_tutorial', '1');
}

// ─── Media widget helpers ─────────────────────────────────────────────────────

const _PLAY_SM    = `<svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><polygon points="7,3 21,12 7,21"/></svg>`;
const _PAUSE_SM   = `<svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>`;
const _LOADING_SM = `<svg class="col__loading-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="14" height="14"><path d="M12 2a10 10 0 1 0 10 10"/></svg>`;

function _fmtTime(s) {
  s = Math.max(0, Math.floor(s));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// Conecta el reproductor sincronizado (rAF) al audioEl existente.
// Gestiona play/pause desde el botón y limpia el rAF cuando el elemento se desconecta.
function _attachSyncedPlayer(fillId, timeId, btnId, audioEl, startSecs) {
  const fillEl  = document.getElementById(fillId);
  const timeEl  = document.getElementById(timeId);
  const playBtn = document.getElementById(btnId);
  let rafId;

  function tick() {
    if (!fillEl || !fillEl.isConnected) { cancelAnimationFrame(rafId); return; }
    const elapsed = Math.min(MODAL_PREVIEW_SECS, Math.max(0, audioEl.currentTime - startSecs));
    fillEl.style.width = `${(elapsed / MODAL_PREVIEW_SECS) * 100}%`;
    timeEl.textContent = `${_fmtTime(elapsed)} / ${_fmtTime(MODAL_PREVIEW_SECS)}`;
    rafId = requestAnimationFrame(tick);
  }
  tick();

  playBtn.addEventListener('click', () => {
    if (audioEl.paused) {
      cancelAnimationFrame(rafId);
      audioEl.play().catch(() => {});
      playBtn.innerHTML = _PAUSE_SM;
      playBtn.setAttribute('aria-label', t('aria_pause'));
      tick();
    } else {
      cancelAnimationFrame(rafId);
      audioEl.pause();
      playBtn.innerHTML = _PLAY_SM;
      playBtn.setAttribute('aria-label', t('aria_play'));
    }
  });

  function onAudioPause() {
    if (!playBtn.isConnected) { audioEl.removeEventListener('pause', onAudioPause); return; }
    cancelAnimationFrame(rafId);
    playBtn.innerHTML = _PLAY_SM;
    playBtn.setAttribute('aria-label', t('aria_play'));
  }
  audioEl.addEventListener('pause', onAudioPause);
}

let _modalAsset = null;   // asset del reproductor del modal (para volver a la canción original si falla el fragmento)

function _buildMediaWidget(asset) {
  _modalAsset = asset;
  const titleHtml = asset.title ? `<p class="modal__track-title">${asset.title}</p>` : '';
  if (!asset.audioUrl) return titleHtml;
  return `${titleHtml}
    <div class="modal-player">
      <audio class="modal-player__audio" src="${asset.audioUrl}" preload="metadata"></audio>
      <button class="modal-player__btn" aria-label="${t('aria_play')}">${_PLAY_SM}</button>
      <div class="modal-player__track">
        <div class="modal-player__bar"><div class="modal-player__fill"></div></div>
        <span class="modal-player__time">0:00</span>
      </div>
    </div>`;
}

// Info modal para portadas de columnas ya resueltas
function openInfoModal(cv, asset, gi) {
  const lcv       = localizeGame(cv);
  const fallback  = `https://placehold.co/400x400/1a1d25/b8e030?text=${encodeURIComponent(lcv.game)}`;
  const audioEl   = getDirectAudioEl();
  const startSecs = asset.startSeconds || 0;
  const isSynced  = playingCol === gi
    && audioEl
    && !audioEl.paused
    && !!asset.audioUrl
    && audioEl.src === new URL(asset.audioUrl, location.href).href;

  const playerHtml = isSynced ? `
    ${asset.title ? `<p class="modal__track-title">${asset.title}</p>` : ''}
    <div class="modal-player">
      <button class="modal-player__btn" id="info-player-btn" aria-label="${t('aria_pause')}">${_PAUSE_SM}</button>
      <div class="modal-player__track">
        <div class="modal-player__bar"><div class="modal-player__fill" id="info-player-fill"></div></div>
        <span class="modal-player__time" id="info-player-time">${_fmtTime(0)} / ${_fmtTime(MODAL_PREVIEW_SECS)}</span>
      </div>
    </div>` : _buildMediaWidget(asset);

  document.getElementById('modal-inner').innerHTML = `
    <button class="modal__close-x" id="info-close">&times;</button>
    <div class="modal__cover-wrap">
      <img src="${lcv.cover || fallback}" alt="${lcv.game}"
           onerror="this.onerror=null;this.src='${fallback}'">
    </div>
    <div class="modal__body">
      <h2 class="modal__game-name">${lcv.game}${cv.year ? `<span class="modal__game-year">${cv.year}</span>` : ''}</h2>
      ${playerHtml}
    </div>`;

  document.getElementById('info-close').addEventListener('click', closeModal);

  if (isSynced) {
    _attachSyncedPlayer('info-player-fill', 'info-player-time', 'info-player-btn', audioEl, startSecs);
  } else {
    _initModalAudioPlayer(startSecs);
  }

  openModal();
}

function openResultModal(gi, pickedCv, isCorrect) {
  const g        = currentGroups[gi];
  const ansIdx   = g.covers.indexOf(g.answer);
  const ansAsset = g.assets[ansIdx];
  const ans      = localizeGame(g.answer);
  const fallback = `https://placehold.co/400x400/1a1d25/b8e030?text=${encodeURIComponent(ans.game)}`;

  const btnClass = isCorrect ? 'btn--result-ok' : 'btn--result-fail';
  const btnText  = isCorrect ? t('result_correct') : t('result_wrong');
  const msg      = tRandom(isCorrect ? 'msg_success' : 'msg_fail');

  const audioEl   = getDirectAudioEl();
  const startSecs = ansAsset.startSeconds || 0;
  const isPlaying = playingCol === gi && audioEl && !audioEl.paused;

  const titleHtml = ansAsset.title
    ? `<p class="modal__track-title">${ansAsset.title}</p>` : '';

  const syncedPlayer = isPlaying ? `
    ${titleHtml}
    <div class="modal-player">
      <button class="modal-player__btn" id="result-player-btn" aria-label="${t('aria_pause')}">${_PAUSE_SM}</button>
      <div class="modal-player__track">
        <div class="modal-player__bar"><div class="modal-player__fill" id="result-player-fill"></div></div>
        <span class="modal-player__time" id="result-player-time">${_fmtTime(0)} / ${_fmtTime(MODAL_PREVIEW_SECS)}</span>
      </div>
    </div>` : _buildMediaWidget(ansAsset);

  document.getElementById('modal-inner').innerHTML = `
    <button class="modal__close-x" id="result-close">&times;</button>
    <div class="modal__cover-wrap">
      <img src="${ans.cover || fallback}" alt="${ans.game}"
           onerror="this.onerror=null;this.src='${fallback}'">
    </div>
    <div class="modal__body">
      <h2 class="modal__game-name">${ans.game}${g.answer.year ? `<span class="modal__game-year">${g.answer.year}</span>` : ''}</h2>
      <button class="btn ${btnClass}" disabled>${btnText}</button>
      <p class="modal__result-text">${msg}</p>
      <div class="modal__result-info">
        ${syncedPlayer}
      </div>
    </div>`;

  if (isPlaying) {
    _attachSyncedPlayer('result-player-fill', 'result-player-time', 'result-player-btn', audioEl, startSecs);
  } else {
    _initModalAudioPlayer(startSecs);
  }

  document.getElementById('result-close').addEventListener('click', () => {
    closeModal();
    renderAll();
    checkFinished();
  });
  openModal();
}

function openEndModal(score) {
  closeModal();
  const stats = loadStats();
  const pct   = stats.played > 0 ? Math.round(((stats.totalHits || 0) / (stats.played * 3)) * 100) : 0;

  document.getElementById('modal-inner').innerHTML = `
    <div class="modal__end">
      ${score === 0
        ? `<img src="fx/wasted.png" alt="WASTED" class="modal__wasted-img">`
        : `<div class="modal__end-score">
             <span class="modal__end-num modal__end-num--${score}">${score}</span>
             <span class="modal__end-denom">/ 3</span>
           </div>`
      }
      <div class="modal__end-lights">${colStates.map(s =>
        `<span class="modal__end-light modal__end-light--${s.correct ? 'hit' : 'miss'}"></span>`).join('')}</div>
      <p class="modal__end-label">${
        score === 3 ? t('end_3') :
        score === 2 ? t('end_2') :
        score === 1 ? t('end_1') :
                      t('end_0')
      }</p>
      ${isArchiveMode ? `<p class="modal__archive-note">${t('archive_note')}</p>` : ''}
      ${!isArchiveMode ? `
        <div class="end-board">
          <div class="end-board__rank">${!authGetSession()
            ? `<p class="modal__register-cta">${t('register_cta_text')} <button class="modal__register-link" id="end-register-btn">${t('register_cta_link')}</button></p>`
            : `<div id="end-rank-info" class="stats-rank-info"><p class="rank-empty">${t('ranking_loading')}</p></div>
               <a href="ranking" class="stats-rank-link" title="${t('ranking_view_full')}" aria-label="${t('ranking_view_full')}"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" aria-hidden="true"><path d="M9 20V8h6v12M3 20v-7h6M15 20v-4h6v4M2 20h20"/></svg></a>`
          }</div>
          <div class="modal__stats">
            <div class="stat-box"><span class="stat-box__val" id="stat-val-played">${stats.played}</span><span class="stat-box__lbl">${t('stat_played')}</span></div>
            <div class="stat-box"><span class="stat-box__val" id="stat-val-accuracy">${pct}%</span><span class="stat-box__lbl">${t('stat_accuracy')}</span></div>
            <div class="stat-box"><span class="stat-box__val" id="stat-val-streak">${stats.streak}</span><span class="stat-box__lbl">${t('stat_streak_current')}</span></div>
            <div class="stat-box"><span class="stat-box__val" id="stat-val-perfect">${stats.perfectQuests || 0}</span><span class="stat-box__lbl">${t('stat_max_streak')}</span></div>
          </div>
        </div>
      ` : ''}
      ${!isArchiveMode && currentDateStr !== '__gm__' ? `<button class="btn btn--share" id="share-btn">${t('btn_share')}</button>` : ''}
      ${!isArchiveMode ? `<div class="modal__countdown">${t('next_quest_in')} &nbsp; <strong id="end-countdown">--:--:--</strong></div>` : ''}
      <button class="btn btn--new" id="close-end-btn">${t('btn_close')}</button>
      ${currentDateStr === '__gm__' ? `<button class="btn btn--reconfig" id="gm-reconfig-btn">↩ Game Master</button>` : ''}
    </div>`;

  document.getElementById('close-end-btn').addEventListener('click', () => {
      closeModal();
  });
  document.getElementById('end-register-btn')?.addEventListener('click', () => {
    closeModal();
    openAuthModal('register');
  });
  if (!isArchiveMode && authGetSession()) { _loadEndRankInfo(); authUpdateStatsDisplay?.(); }
  const gmReconfigBtn = document.getElementById('gm-reconfig-btn');
  if (gmReconfigBtn) gmReconfigBtn.addEventListener('click', () => { closeModal(); openGmPanel(); });

  const shareBtn = document.getElementById('share-btn');
  if (shareBtn) {
    shareBtn.addEventListener('click', () => {
      const [y, m, d] = currentDateStr.split('-');
      const emojis  = colStates.map(s => s.correct ? '🟩' : '🟥').join('');
      const pct     = Math.round(score / 3 * 100);
      const questN   = getQuestNumber(currentDateStr);
      const shareSpecial = questN === null ? getSpecialForDate(currentDateStr) : null;
      const shareLabel   = shareSpecial ? `⭐ ${shareSpecial.label}` : `Quest #${questN}`;
      const text = `🎮 ${shareLabel} ${d}/${m}/${y}\n${emojis} - ${pct}%\nhttps://oestiquest.com`;
      if (typeof authUnlockAchievement === 'function') authUnlockAchievement('share');
      navigator.clipboard.writeText(text).then(() => {
        showToast(t('share_copied'));
      }).catch(() => {
        const ta = document.createElement('textarea');
        ta.value = text; document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); document.body.removeChild(ta);
        showToast(t('share_copied'));
      });
    });
  }
  if (!isArchiveMode) tickEndCountdown();
  openModal();

  if (score === 0 && !isArchiveMode && typeof authUnlockAchievement === 'function') {
    // easter_both exige en el servidor tener los otros dos: se pide después, no a la vez
    authUnlockAchievement('easter_wasted').then(() => authUnlockAchievement('easter_both'));
  }

  if (score === 0) {
    const sfx     = new Audio('fx/wasted.mp3');
    const sfxVol  = (gameVolume / 100) * 0.35;
    sfx.volume    = sfxVol;
    sfx.play().catch(() => {});
    const FADE_STEPS = 20, FADE_MS = 800;
    setTimeout(() => {
      let step = 0;
      const iv = setInterval(() => {
        step++;
        try { sfx.volume = Math.max(0, sfxVol * (1 - step / FADE_STEPS)); } catch (_) {}
        if (step >= FADE_STEPS) { clearInterval(iv); sfx.pause(); }
      }, FADE_MS / FADE_STEPS);
    }, 3000 - FADE_MS);
  }
}

function tickEndCountdown() {
  const el = document.getElementById('end-countdown');
  if (!el) return;
  el.textContent = formatCountdown(timeUntilNextGame());
  setTimeout(tickEndCountdown, 1000);
}

async function _loadEndRankInfo() {
  const el = document.getElementById('end-rank-info');
  if (!el) return;
  await authWaitForScore?.();
  const pos = await getUserWeeklyPosition();
  el.innerHTML = pos
    ? `<p class="stats-rank-pos">#${pos.rank} <span class="stats-rank-pts">${pos.pts} ${t('ranking_pts')}</span></p>`
    : `<p class="rank-empty">${t('ranking_no_score')}</p>`;
}

// Abre una quest antigua (desde el Quest Log de header.js o con ?date=)
function openArchiveDay(ds) {
  stopAudio();
  const [ay, am, ad] = ds.split('-');
  const banner = document.getElementById('archive-banner');
  if (banner) {
    const _qn = getQuestNumber(ds);
    const _sp = _qn === null ? getSpecialForDate(ds) : null;
    if (_sp && ds >= getGameDay()) {
      banner.innerHTML = `<span class="archive-banner__special-prefix">${t('special_prefix')}</span><span class="archive-banner__special-name">${_sp.label}</span>`;
      banner.style.setProperty('--archive-banner-color', _sp.color);
      banner.classList.add('archive-banner--special');
    } else {
      const _label = _sp ? _sp.label : `Quest #${_qn}`;
      banner.innerHTML = `${_label}<br><span class="archive-banner__date">${ad}/${am}/${ay}</span>`;
      if (_sp) { banner.style.setProperty('--archive-banner-color', _sp.color); banner.classList.add('archive-banner--special'); }
      else { banner.style.removeProperty('--archive-banner-color'); banner.classList.remove('archive-banner--special'); }
    }
    banner.style.display = 'block';
  }
  document.body.classList.add('is-archive');
  return initGame(ds, true);
}

// Quest antigua abierta ahora mismo, para resaltarla en el Quest Log
function getActiveArchiveDate() {
  return isArchiveMode ? currentDateStr : null;
}

// ─── Game Logic ───────────────────────────────────────────────────────────────

function _prewarmAnswerAudio(gi) {
  const g = currentGroups[gi];
  if (!g) return;
  const ansIdx = g.covers.indexOf(g.answer);
  const asset  = g.assets?.[ansIdx];
  if (asset?.audioUrl) {
    prewarmDirectAudio(asset.audioUrl);
  }
}

function resolveGuess(gi, pickedCv, pickedPos) {
  const correct = pickedCv.id === currentGroups[gi].answer.id;
  // Logro oculto: acertar menos de 7 s después de que empiece a sonar (solo en la quest del día;
  // pulsar sin haber escuchado no cuenta)
  if (correct && !isArchiveMode && _heardAt[gi] && _pickedAt[gi] - _heardAt[gi] < FAST_GUESS_MS
      && typeof authUnlockAchievement === 'function') {
    authUnlockAchievement('easter_fast');
  }
  colStates[gi].solved    = true;
  colStates[gi].pickedId  = pickedCv.id;
  colStates[gi].pickedPos = pickedPos ?? null;
  colStates[gi].correct   = correct;
  if (gi + 1 < 3) { colStates[gi + 1].locked = false; _prewarmAnswerAudio(gi + 1); }

  saveDayProgress(currentDateStr, colStates);
  // Logros de tag/pista/compañía en cuanto se acierta, no al terminar: así se sabe qué canción lo ha dado
  if (correct && !isArchiveMode && currentDateStr !== '__gm__' && typeof checkTagAchievements === 'function') {
    checkTagAchievements({ date: currentDateStr, results: colStates.map(s => s.correct ? '1' : '0').join('') });
  }
  if (colStates.every(s => s.solved)) _recordFinishedQuest();
  updateScoreDisplay();
  showScorePopup(correct);
  setTimeout(() => openResultModal(gi, pickedCv, correct), 60);
}

// Store last click position for popup
let _lastClickX = window.innerWidth / 2;
let _lastClickY = window.innerHeight / 2;
document.addEventListener('click', e => { _lastClickX = e.clientX; _lastClickY = e.clientY; }, true);

function showScorePopup(correct) {
  const popup = document.createElement('div');
  popup.className = `score-popup score-popup--${correct ? 'hit' : 'miss'}`;
  popup.textContent = correct ? 'HIT' : 'MISS';
  popup.style.left      = `${_lastClickX}px`;
  popup.style.top       = `${_lastClickY - 10}px`;
  popup.style.transform = 'translateX(-50%)';
  document.body.appendChild(popup);
  popup.addEventListener('animationend', () => popup.remove());
}

function checkFinished() {
  if (!colStates.every(s => s.solved)) return;
  if (gameFinished) return;
  gameFinished = true;
  const score = colStates.filter(s => s.correct).length;

  let isLine = false;
  if (score === 3) {
    const p = colStates[0].pickedPos;
    if (p !== null && colStates[1].pickedPos === p && colStates[2].pickedPos === p) {
      isLine = true;
      setTimeout(() => triggerLineEffect(p), 80);
    }
  }

  setTimeout(() => openEndModal(score), isLine ? 1800 : 400);
}

// Guarda el resultado en cuanto se responde la última columna, sin esperar a cerrar el modal de
// resultado: quien cierra la pestaña ahí perdía la partida (ni estadísticas, ni puntos, ni logros).
// Solo una vez por quest; la partida del modo GM no se guarda.
function _recordFinishedQuest() {
  if (currentDateStr === '__gm__' || loadPlayedDays()[currentDateStr]) return;
  const score = colStates.filter(s => s.correct).length;
  recordDailyResult(currentDateStr, score, 3, colStates.map(s => s.correct ? '1' : '0').join(''));
  // Las del Quest Log se guardan sin puntos: historial en otros dispositivos y logros de especiales
  if (isArchiveMode && typeof authSaveArchivePlay === 'function') authSaveArchivePlay(currentDateStr);
  // Logro del especial: también desde el Quest Log (es lo único que cuenta de esas partidas)
  if (typeof authUnlockAchievement === 'function' && typeof SPECIAL_EVENTS !== 'undefined') {
    // Con getSpecialForDate cuenta cualquier día del especial, también los de un rango (date → dateTo)
    const sp = getSpecialForDate(currentDateStr);
    if (sp && hasGameData(sp)) authUnlockAchievement('special_' + sp.date);
  }
}

function triggerLineEffect(pos) {
  if (!isArchiveMode && typeof authUnlockAchievement === 'function') {
    // easter_both exige en el servidor tener los otros dos: se pide después, no a la vez
    authUnlockAchievement('easter_line').then(() => authUnlockAchievement('easter_both'));
  }

  const sfx = new Audio('fx/cash.mp3');
  sfx.currentTime = 0.5;
  sfx.play().catch(() => {});

  const topItem = document.getElementById('col-0')?.querySelectorAll('.cover-item')?.[pos];
  const botItem = document.getElementById('col-2')?.querySelectorAll('.cover-item')?.[pos];
  if (topItem && botItem) {
    const topRect = topItem.getBoundingClientRect();
    const botRect = botItem.getBoundingClientRect();
    const strip = document.createElement('div');
    strip.className = 'line-strip';
    strip.style.cssText = `left:${topRect.left}px;top:${topRect.top}px;width:${topRect.width}px;height:${botRect.bottom - topRect.top}px;`;
    document.body.appendChild(strip);
    strip.addEventListener('animationend', () => strip.remove());
  }

  if (topItem) {
    const rect = topItem.getBoundingClientRect();
    const gif = document.createElement('div');
    gif.className = 'line-gif';
    gif.innerHTML = `<img src="fx/coin.gif" alt="">`;
    gif.style.left = `${rect.left + rect.width / 2}px`;
    gif.style.top  = `${rect.top}px`;
    document.body.appendChild(gif);
    gif.addEventListener('animationend', () => gif.remove());
  }
}

// ─── Score / Countdown ────────────────────────────────────────────────────────

function updateScoreDisplay() {
  document.getElementById('score-hits').textContent = colStates.filter(s => s.solved && s.correct).length;
  document.getElementById('score-miss').textContent = colStates.filter(s => s.solved && !s.correct).length;
}

// ─── UI helpers ───────────────────────────────────────────────────────────────

function showLoadingScreen(show) {
  document.getElementById('loading-screen').style.display = show ? 'flex' : 'none';
  document.getElementById('game-area').style.display      = show ? 'none'  : 'block';
}

// ─── GM Mode ──────────────────────────────────────────────────────────────────

function openGmPanel() {
  applySpecialTheme(null);  // el selector se reconstruye en "sin especial"
  document.getElementById('loading-screen').style.display = 'none';
  document.getElementById('game-area').style.display = 'none';
  const panel = document.getElementById('gm-panel');
  panel.style.display = 'block';

  const sorted  = [...GAME_DB].sort((a, b) => localizeGame(a).game.localeCompare(localizeGame(b).game));
  const opts     = sorted.map(g =>
    `<option value="${g.id}">${localizeGame(g).game}${g.year ? ' (' + g.year + ')' : ''}</option>`
  ).join('');
  const randOpt  = `<option value="-1" selected>${t('gm_random')}</option>`;

  const colsHtml = [0, 1, 2].map(gi => `
    <div class="gm-col">
      <h3 class="gm-col__title">${t('gm_column')} ${gi + 1}</h3>
      <div class="gm-row-label">
        <span class="gm-label">${t('gm_answer_label')}</span>
        <select class="gm-select gm-select--pos gm-select--random" id="gm-pos-${gi}">
          <option value="-1" selected>?</option>
          <option value="0">1</option>
          <option value="1">2</option>
          <option value="2">3</option>
          <option value="3">4</option>
        </select>
      </div>
      <select class="gm-select gm-select--random" id="gm-answer-${gi}">
        ${randOpt}${opts}
      </select>
      <div id="gm-track-wrap-${gi}" style="display:none">
        <label class="gm-track-label">
          <input type="checkbox" id="gm-track-cb-${gi}" class="gm-track-cb">
          <span>${t('gm_specific_track')}</span>
        </label>
        <select class="gm-select" id="gm-track-${gi}" style="display:none"></select>
      </div>
      <span class="gm-label gm-decoy-label">${t('gm_decoys_label')}</span>
      ${[0, 1, 2].map(di => `
        <select class="gm-select gm-select--random" id="gm-decoy-${gi}-${di}">
          ${randOpt}${opts}
        </select>`).join('')}
    </div>`).join('');

  let _gmPool = [...GAME_DB];
  let _gmSpecial = null;

  const _availSpecials = SPECIAL_EVENTS;
  const _specialOptHtml = _availSpecials.map(e => `<option value="${e.date}">${e.label}</option>`).join('');

  panel.innerHTML = `
    <div class="gm-panel__inner">
      <div class="gm-panel__header">
        <h2 class="gm-panel__title">Game Master</h2>
        <p class="gm-panel__sub">${t('gm_subtitle')}</p>
      </div>
      <div class="gm-panel__special-row">
        <span class="gm-label">${t('special_prefix')}</span>
        <select class="gm-select" id="gm-special">
          <option value="">${t('gm_no_special')}</option>
          ${_specialOptHtml}
        </select>
      </div>
      <div class="gm-cols">${colsHtml}</div>
      <div class="gm-panel__footer">
        <p class="gm-error" id="gm-error"></p>
        <button class="btn btn--guess" id="gm-start">${t('gm_start')}</button>
        ${typeof _showAchievementToast === 'function' ? `<button class="btn" id="gm-test-ach" style="margin-top:8px;opacity:.6;font-size:12px">🏆 Test logro</button>` : ''}
      </div>
    </div>`;

  const byId = Object.fromEntries(GAME_DB.map(g => [g.id, g]));

  function _getGmPool(sp) {
    _gmSpecial = sp;
    return getSpecialPool(sp, GAME_DB) || GAME_DB;
  }
  // Pista al azar; en un especial, solo entre las que casan con su filtro (p. ej. su compositor)
  function _gmRandomTrack(game) {
    const allowed = _gmSpecial ? getSpecialTrackIndexes(_gmSpecial, game) : [];
    return allowed.length ? allowed[Math.floor(Math.random() * allowed.length)]
                          : Math.floor(Math.random() * game.tracks.length);
  }

  function _rebuildGmSelects(pool) {
    const _s = [...pool].sort((a, b) => localizeGame(a).game.localeCompare(localizeGame(b).game));
    const _o = _s.map(g => `<option value="${g.id}">${localizeGame(g).game}${g.year ? ' (' + g.year + ')' : ''}</option>`).join('');
    const _r = `<option value="-1" selected>${t('gm_random')}</option>`;
    [0, 1, 2].forEach(gi => {
      const a = document.getElementById(`gm-answer-${gi}`);
      a.innerHTML = _r + _o; _gmStyle(a);
      [0, 1, 2].forEach(di => {
        const d = document.getElementById(`gm-decoy-${gi}-${di}`);
        d.innerHTML = _r + _o; _gmStyle(d);
      });
    });
  }

  document.getElementById('gm-special').addEventListener('change', function () {
    const _sel = _availSpecials.find(e => e.date === this.value) || null;
    _gmPool = _getGmPool(_sel);
    _rebuildGmSelects(_gmPool);
    applySpecialTheme(_sel);
  });

  function _gmStyle(el) {
    el.classList.toggle('gm-select--random', el.value === '-1');
  }

  [0, 1, 2].forEach(gi => {
    const ansEl      = document.getElementById(`gm-answer-${gi}`);
    const trackEl    = document.getElementById(`gm-track-${gi}`);
    const trackWrapEl = document.getElementById(`gm-track-wrap-${gi}`);
    const trackCbEl  = document.getElementById(`gm-track-cb-${gi}`);
    const posEl      = document.getElementById(`gm-pos-${gi}`);

    posEl.addEventListener('change', () => _gmStyle(posEl));

    trackCbEl.addEventListener('change', () => {
      trackEl.style.display = trackCbEl.checked ? 'block' : 'none';
    });

    ansEl.addEventListener('change', () => {
      _gmStyle(ansEl);
      const game = byId[parseInt(ansEl.value)];
      if (game && game.tracks.length > 1) {
        trackEl.innerHTML = game.tracks.map((tr, i) =>
          `<option value="${i}">${i + 1}. ${tr.title || t('gm_track') + ' ' + (i + 1)}</option>`
        ).join('');
        trackCbEl.checked = false;
        trackEl.style.display = 'none';
        trackWrapEl.style.display = 'block';
      } else {
        trackEl.innerHTML = '';
        trackEl.style.display = 'none';
        trackWrapEl.style.display = 'none';
      }
    });

    [0, 1, 2].forEach(di => {
      document.getElementById(`gm-decoy-${gi}-${di}`).addEventListener('change', function () {
        _gmStyle(this);
      });
    });
  });

  document.getElementById('gm-test-ach')?.addEventListener('click', () => {
    if (typeof _showAchievementToast === 'function') _showAchievementToast('register');
  });

  document.getElementById('gm-start').addEventListener('click', () => {
    const errorEl = document.getElementById('gm-error');
    errorEl.textContent = '';
    const usedIds = new Set();
    const groups  = [];

    for (let gi = 0; gi < 3; gi++) {
      // Resolver respuesta
      let answerId = parseInt(document.getElementById(`gm-answer-${gi}`).value);
      let trackIdx = 0;
      if (isNaN(answerId) || answerId === -1) {
        const avail = _gmPool.filter(g => !usedIds.has(g.id));
        if (!avail.length) { errorEl.textContent = t('gm_error_no_games'); return; }
        const picked = avail[Math.floor(Math.random() * avail.length)];
        answerId = picked.id;
        trackIdx = _gmRandomTrack(picked);
      } else {
        if (usedIds.has(answerId)) {
          errorEl.textContent = t('gm_error_in_use').replace('{name}', localizeGame(byId[answerId]).game);
          return;
        }
        const cb = document.getElementById(`gm-track-cb-${gi}`);
        if (cb && cb.checked) {
          const tv = parseInt(document.getElementById(`gm-track-${gi}`).value);
          trackIdx = isNaN(tv) ? 0 : tv;
        } else {
          trackIdx = _gmRandomTrack(byId[answerId]);
        }
      }
      usedIds.add(answerId);
      const answer        = byId[answerId];
      const answerEffTags = effectiveTags(answer, answer.tracks[trackIdx]);

      // Resolver señuelos
      const resolvedDecoys = [];
      for (let di = 0; di < 3; di++) {
        let decoyId = parseInt(document.getElementById(`gm-decoy-${gi}-${di}`).value);
        if (isNaN(decoyId) || decoyId === -1) {
          const similar = _gmPool.filter(g => !usedIds.has(g.id) && Math.abs(g.pop - answer.pop) <= 1);
          const pool = similar.length ? similar : _gmPool.filter(g => !usedIds.has(g.id));
          if (!pool.length) { errorEl.textContent = t('gm_error_no_decoys'); return; }
          const [picked] = weightedPickN(pool, answer, answerEffTags, WEIGHTS.normal, Math.random, 1);
          decoyId = picked.id;
        } else if (usedIds.has(decoyId)) {
          errorEl.textContent = t('gm_error_in_use').replace('{name}', byId[decoyId]?.game);
          return;
        }
        resolvedDecoys.push(decoyId);
        usedIds.add(decoyId);
      }

      // Construir covers con posición opcional
      const decoys = resolvedDecoys.map(id => byId[id]);
      const posIdx = parseInt(document.getElementById(`gm-pos-${gi}`).value);
      const covers = [...decoys];
      if (!isNaN(posIdx) && posIdx >= 0) {
        covers.splice(posIdx, 0, answer);
      } else {
        covers.unshift(answer);
        for (let i = covers.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [covers[i], covers[j]] = [covers[j], covers[i]];
        }
      }

      groups.push({ answer, covers, trackIndex: trackIdx });
    }

    panel.style.display = 'none';
    const _cleanBanner = document.getElementById('archive-banner');
    if (_cleanBanner) { _cleanBanner.classList.remove('archive-banner--special'); _cleanBanner.style.removeProperty('--archive-banner-color'); }
    initGmGame(groups);
  });
}

async function initGmGame(gmGroups) {
  currentDateStr = '__gm__';
  isArchiveMode  = true;
  gameFinished   = false;
  stopAudio();

  showLoadingScreen(true);
  currentGroups = gmGroups;
  colStates = [
    { locked: false, solved: false, pickedId: null, pickedPos: null, correct: false },
    { locked: true,  solved: false, pickedId: null, pickedPos: null, correct: false },
    { locked: true,  solved: false, pickedId: null, pickedPos: null, correct: false },
  ];

  await Promise.all(currentGroups.map(async (g) => {
    g.assets = await Promise.all(g.covers.map(cv =>
      getGameAssets(cv, cv.id === g.answer.id ? (g.trackIndex || 0) : 0)
    ));
  }));

  showLoadingScreen(false);

  const banner = document.getElementById('archive-banner');
  if (banner) {
    banner.textContent = 'Game Master';
    banner.classList.add('archive-banner--gm');
    banner.style.display = 'block';
    banner.addEventListener('click', function _gmBack() {
      banner.removeEventListener('click', _gmBack);
      banner.classList.remove('archive-banner--gm');
      closeModal();
      stopAudio();
      banner.style.display = 'none';
      document.body.classList.remove('is-archive');
      openGmPanel();
    });
  }
  document.body.classList.add('is-archive');

  renderAll();
  _prewarmAnswerAudio(0);
  _prewarmAnswerAudio(1);
  _prewarmAnswerAudio(2);
}

// ─── Init ─────────────────────────────────────────────────────────────────────

// Enlaces que usa header.js en la página del juego
function goToToday() {
  const today = getGameDay();
  stopAudio();
  const banner = document.getElementById('archive-banner');
  if (banner) banner.style.display = 'none';
  document.body.classList.remove('is-archive');
  applySpecialTheme(getSpecialForDate(today));
  initGame(today, false);
}

// Pestaña abierta al cambiar el día: se recarga para pasar a la quest nueva. Si no, se seguiría jugando
// la de ayer, que ya no puntúa. En el Quest Log y el modo GM no: ahí se juega una quest elegida a propósito.
document.addEventListener('gamedaychange', () => {
  if (!isArchiveMode) location.reload();
});

function onModalBackdropClose() {
  renderAll();
  checkFinished();
}

document.addEventListener('DOMContentLoaded', async () => {
  await siteI18nReady;
  const today = getGameDay();

  // Ayuda: panel del tutorial bajo el header
  document.getElementById('btn-help').addEventListener('click', toggleTutorialPanel);
  document.addEventListener('click', e => {
    const panel = document.getElementById('tutorial-panel');
    if (!panel?.classList.contains('is-open')) return;
    if (document.getElementById('btn-help').contains(e.target)) return;
    if (panel.contains(e.target)) return;
    panel.classList.remove('is-open');
    panel.setAttribute('aria-hidden', 'true');
    document.documentElement.style.setProperty('--tp-height', '0px');
    document.getElementById('btn-help')?.classList.remove('is-active');
  });

  const _params = new URLSearchParams(location.search);
  if (_params.has('gm')) {
    openGmPanel();
  } else {
    const _open = _params.get('open');
    const _date = _params.get('date');
    if (!localStorage.getItem('ostquest_tutorial') && !_open && !_date) {
      const _tp = document.getElementById('tutorial-panel');
      if (_tp) {
        document.documentElement.style.setProperty('--tp-height', `${_tp.scrollHeight}px`);
        _tp.classList.add('is-open');
        _tp.setAttribute('aria-hidden', 'false');
        document.getElementById('btn-help')?.classList.add('is-active');
      } else {
        openTutorialModal();
      }
    }
    if (_date) {
      await openArchiveDay(_date);
    } else {
      await initGame(today, false);
      if (_open === 'archive') openArchive();
      else if (_open === 'stats') openStatsModal();

      // Si la quest de hoy ya se jugó en otro navegador, mostrarla terminada. No se espera para arrancar:
      // la recuperación solo escribe si aquí no hay progreso, así que no pisa una partida empezada.
      siteAuthReady.catch(() => {}).then(authWhenRestored).then(restored => {
        if (restored && currentDateStr === today && !isArchiveMode) initGame(today, false);
      });
    }
  }

  // Volumen
  const volSlider  = document.getElementById('vol-slider');
  const volBtn     = document.getElementById('btn-vol');
  let prevVol = 80;

  const savedVol = parseInt(localStorage.getItem('ostquest_vol'));
  if (!isNaN(savedVol)) { volSlider.value = savedVol; prevVol = savedVol || 80; }

  function updateVolIcon(v) {
    const waves = document.getElementById('vol-waves');
    const muted = v === 0;
    if (volBtn) volBtn.classList.toggle('muted', muted);
    if (waves)  waves.style.display = muted ? 'none' : '';
  }
  updateVolIcon(parseInt(volSlider.value));

  volSlider.addEventListener('input', () => {
    const v = parseInt(volSlider.value);
    if (v > 0) prevVol = v;
    setGameVolume(v);
    updateVolIcon(v);
  });

  // Clic en el altavoz: silenciar / reactivar
  if (volBtn) {
    volBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      // En pantallas táctiles no hay hover: el toque abre/cierra la barra (se silencia bajándola a 0)
      if (window.matchMedia('(hover: none)').matches) {
        volBtn.closest('.vol-control')?.classList.toggle('open');
        return;
      }
      const current = parseInt(volSlider.value);
      if (current === 0) {
        volSlider.value = prevVol;
        setGameVolume(prevVol);
        updateVolIcon(prevVol);
      } else {
        prevVol = current;
        volSlider.value = 0;
        setGameVolume(0);
        updateVolIcon(0);
      }
    });
    // Tocar fuera cierra la barra abierta en táctil
    document.addEventListener('click', (e) => {
      const ctl = volBtn.closest('.vol-control');
      if (ctl && !ctl.contains(e.target)) ctl.classList.remove('open');
    });
  }

  // Repintar contenido dinámico al cambiar de idioma
  document.addEventListener('langchange', () => {
    const gmPanel = document.getElementById('gm-panel');
    if (gmPanel && gmPanel.style.display !== 'none') {
      const saved = [0, 1, 2].map(gi => ({
        answer:  document.getElementById(`gm-answer-${gi}`)?.value  ?? '-1',
        pos:     document.getElementById(`gm-pos-${gi}`)?.value     ?? '-1',
        trackCb: document.getElementById(`gm-track-cb-${gi}`)?.checked ?? false,
        track:   document.getElementById(`gm-track-${gi}`)?.value   ?? '0',
        decoys:  [0, 1, 2].map(di => document.getElementById(`gm-decoy-${gi}-${di}`)?.value ?? '-1'),
      }));
      const savedSpecial = document.getElementById('gm-special')?.value ?? '';

      openGmPanel();

      const spEl = document.getElementById('gm-special');
      if (spEl && savedSpecial) { spEl.value = savedSpecial; spEl.dispatchEvent(new Event('change')); }

      saved.forEach((s, gi) => {
        const ansEl = document.getElementById(`gm-answer-${gi}`);
        if (ansEl) { ansEl.value = s.answer; ansEl.dispatchEvent(new Event('change')); }

        const posEl = document.getElementById(`gm-pos-${gi}`);
        if (posEl) { posEl.value = s.pos; posEl.dispatchEvent(new Event('change')); }

        if (s.trackCb) {
          const cbEl = document.getElementById(`gm-track-cb-${gi}`);
          if (cbEl) { cbEl.checked = true; cbEl.dispatchEvent(new Event('change')); }
          const trackEl = document.getElementById(`gm-track-${gi}`);
          if (trackEl) trackEl.value = s.track;
        }

        s.decoys.forEach((dv, di) => {
          const el = document.getElementById(`gm-decoy-${gi}-${di}`);
          if (el) { el.value = dv; el.dispatchEvent(new Event('change')); }
        });
      });
    } else if (currentGroups.length && document.getElementById('game-area').style.display !== 'none') {
      renderAll();
    }
  });
});
