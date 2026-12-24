// Oesti Quest — Soundtracks page list

function updatePlayBanner() {
  const banner = document.getElementById('st-play-banner');
  if (!banner) return;
  const played = loadPlayedDays();
  banner.style.display = played[getGameDay()] ? 'none' : '';
}

function renderSoundtracks() {
  const container = document.getElementById('soundtracks-list');
  if (!container) return;
  container.innerHTML = '';

  const sorted = [...GAME_DB].sort((a, b) =>
    localizeGame(a).game.localeCompare(localizeGame(b).game)
  );

  sorted.forEach(game => {
    const lg = localizeGame(game);
    const trackHtml = tr => `
      <li class="st-track">
        <span class="st-track__title">${tr.title || '—'}</span>
        ${tr.artist ? `<span class="st-track__artist">${tr.artist}</span>` : ''}
      </li>`;
    // Primero las canciones del juego y después un subgrupo por DLC (mismo HTML que genera update.js)
    const dlcs = [...new Set(game.tracks.filter(tr => tr.dlc).map(tr => tr.dlc))];
    const tracksHtml = game.tracks.filter(tr => !tr.dlc).map(trackHtml).join('')
      + dlcs.map(name => `
      <li class="st-dlc"><span class="st-dlc__name">DLC: ${name}</span>
        <ul class="st-tracks">${game.tracks.filter(tr => tr.dlc === name).map(trackHtml).join('')}</ul>
      </li>`).join('');

    const entry = document.createElement('div');
    entry.className = 'st-entry';
    entry.innerHTML = `
      <h2 class="st-game">${lg.game}${game.year ? `<span class="st-year">${game.year}</span>` : ''}</h2>
      <ul class="st-tracks">${tracksHtml}</ul>`;
    container.appendChild(entry);
  });
}

document.addEventListener('langchange', () => {
  renderSoundtracks();
});

document.addEventListener('DOMContentLoaded', () => {
  renderSoundtracks();
  updatePlayBanner();
});
