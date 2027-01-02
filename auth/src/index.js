import { corsHeaders, handleOptions, json } from './lib/cors.js';
import { createDb } from './lib/db.js';
import { handleRegister, handleLogin, handleForgotPassword, handleResetPassword, handleChangePassword } from './routes/email.js';
import { handleGoogleStart, handleGoogleCallback } from './routes/google.js';
import { handleDiscordStart, handleDiscordCallback } from './routes/discord.js';
import { handleTwitchStart, handleTwitchCallback } from './routes/twitch.js';
import { handleSteamStart, handleSteamCallback } from './routes/steam.js';
import { handleGetMe, handleSetUsername, handleUnlink, handleDeleteAccount, handleGetAchievements, handleUnlockAchievement, handleSetAvatar, handleBackfillAchievements, handleGetPublicPlayer, handleLinkTicket } from './routes/user.js';
import { handleGmLogin, handleGmGetGames, handleGmSaveGames, handleGmGetTranslations, handleGmSaveTranslations, handleGmGetSpecials, handleGmSaveSpecials, handleGmLinkStatus, handleGmGetAchievements, handleGmSaveAchievements } from './routes/gm.js';
import { prepareClips, handleGetClipIndex, handleGetClip } from './routes/clips.js';
import { handleGauntletRun, handleGauntletStart, handleGauntletResume, handleGauntletRound, handleGauntletSwap, handleGauntletClip, handleGauntletPlay, handleGauntletAnswer, handleGauntletChest, handleGauntletQuit } from './routes/gauntlet.js';
import { handleSubmitScore, handleMigrateScores, handleGetStats, handleGetResults, handleFillResults, handleGetHistory } from './routes/scores.js';

export default {
  async fetch(request, env, ctx) {
    // Preflight CORS
    if (request.method === 'OPTIONS') return handleOptions(request);

    const url    = new URL(request.url);
    const path   = url.pathname;
    const method = request.method;
    const db     = createDb(env);

    try {
      // ── Email / contraseña ──────────────────────────────────────────────
      if (path === '/auth/register'         && method === 'POST') return handleRegister(request, env, db);
      if (path === '/auth/login'            && method === 'POST') return handleLogin(request, env, db);
      if (path === '/auth/forgot-password'  && method === 'POST') return handleForgotPassword(request, env, db);
      if (path === '/auth/reset-password'   && method === 'POST') return handleResetPassword(request, env, db);
      if (path === '/auth/change-password'  && method === 'POST') return handleChangePassword(request, env, db);

      // ── Google OAuth ────────────────────────────────────────────────────
      if (path === '/auth/google'           && method === 'GET') return handleGoogleStart(request, env);
      if (path === '/auth/google/callback'  && method === 'GET') return handleGoogleCallback(request, env, db);

      // ── Discord OAuth ───────────────────────────────────────────────────
      if (path === '/auth/discord'          && method === 'GET') return handleDiscordStart(request, env);
      if (path === '/auth/discord/callback' && method === 'GET') return handleDiscordCallback(request, env, db);

      // ── Twitch OAuth ────────────────────────────────────────────────────
      if (path === '/auth/twitch'           && method === 'GET') return handleTwitchStart(request, env);
      if (path === '/auth/twitch/callback'  && method === 'GET') return handleTwitchCallback(request, env, db);

      // ── Steam OpenID ────────────────────────────────────────────────────
      if (path === '/auth/steam'            && method === 'GET') return handleSteamStart(request, env);
      if (path === '/auth/steam/callback'   && method === 'GET') return handleSteamCallback(request, env, db);

      // ── Perfil de usuario ───────────────────────────────────────────────
      if (path === '/auth/me'              && method === 'GET')    return handleGetMe(request, env, db);
      if (path === '/auth/set-username'    && method === 'POST')   return handleSetUsername(request, env, db);
      if (path === '/auth/unlink'          && method === 'POST')   return handleUnlink(request, env, db);
      if (path === '/auth/account'         && method === 'DELETE') return handleDeleteAccount(request, env, db);
      if (path === '/auth/achievements'           && method === 'GET')  return handleGetAchievements(request, env, db);
      if (path === '/auth/achievements/unlock'    && method === 'POST') return handleUnlockAchievement(request, env, db);
      if (path === '/auth/achievements/backfill'  && method === 'POST') return handleBackfillAchievements(request, env, db);
      if (path === '/auth/avatar'                 && method === 'POST') return handleSetAvatar(request, env, db);
      if (path === '/auth/link-ticket'            && method === 'POST') return handleLinkTicket(request, env);

      // ── Scores ──────────────────────────────────────────────────────────
      if (path === '/scores/stats'   && method === 'GET')  return handleGetStats(request, env, db);
      if (path === '/scores'         && method === 'POST') return handleSubmitScore(request, env, db);
      if (path === '/scores/migrate' && method === 'POST') return handleMigrateScores(request, env, db);
      if (path === '/scores/history' && method === 'GET')  return handleGetHistory(request, env, db);
      if (path === '/scores/results' && method === 'GET')  return handleGetResults(request, env, db);
      if (path === '/scores/results' && method === 'POST') return handleFillResults(request, env, db);

      // ── Editor de la base de juegos (rol GM) ────────────────────────────
      if (path === '/gm/login'          && method === 'POST') return handleGmLogin(request, env, db);
      if (path === '/gm/games'          && method === 'GET')  return handleGmGetGames(request, env, db);
      if (path === '/gm/games/upsert'   && method === 'POST') return handleGmSaveGames(request, env, db);
      if (path === '/gm/translations'   && method === 'GET')  return handleGmGetTranslations(request, env, db);
      if (path === '/gm/translations'   && method === 'POST') return handleGmSaveTranslations(request, env, db);
      if (path === '/gm/specials'       && method === 'GET')  return handleGmGetSpecials(request, env, db);
      if (path === '/gm/specials'       && method === 'POST') return handleGmSaveSpecials(request, env, db);
      if (path === '/gm/link-status'    && method === 'POST') return handleGmLinkStatus(request, env, db);
      if (path === '/gm/achievements'   && method === 'GET')  return handleGmGetAchievements(request, env, db);
      if (path === '/gm/achievements'   && method === 'POST') return handleGmSaveAchievements(request, env, db);

      // ── Fragmentos de audio de la quest del día (routes/clips.js) ───────
      const clipIdx = method === 'GET' && path.match(/^\/clips\/(\d{4}-\d{2}-\d{2})$/);
      if (clipIdx) return handleGetClipIndex(request, env, clipIdx[1]);
      const clip = method === 'GET' && path.match(/^\/clip\/(\d{4}-\d{2}-\d{2})\/([0-9a-f]{8})(?:\.mp3|\/([a-z0-9]{1,16}\.[a-z0-9]{2,4}))$/);
      if (clip) return handleGetClip(request, env, clip[1], clip[2], clip[3]);

      // ── Modo desafío (en pruebas, solo rol GM) ─────────────────────────
      if (path === '/gauntlet/run'    && method === 'GET')  return await handleGauntletRun(request, env, db);
      if (path === '/gauntlet/start'  && method === 'POST') return await handleGauntletStart(request, env, db);
      if (path === '/gauntlet/resume' && method === 'POST') return await handleGauntletResume(request, env, db);
      if (path === '/gauntlet/round'  && method === 'POST') return await handleGauntletRound(request, env, db);
      if (path === '/gauntlet/swap'   && method === 'POST') return await handleGauntletSwap(request, env, db);
      if (path === '/gauntlet/play'   && method === 'POST') return await handleGauntletPlay(request, env, db);
      if (path === '/gauntlet/answer' && method === 'POST') return await handleGauntletAnswer(request, env, db);
      if (path === '/gauntlet/chest'  && method === 'POST') return await handleGauntletChest(request, env, db);
      if (path === '/gauntlet/quit'   && method === 'POST') return await handleGauntletQuit(request, env, db);
      const gauntletClip = method === 'GET' && path.match(/^\/gauntlet\/clip\/([0-9a-f-]{36})\/(\d{1,4})\/(\d{1,5})$/);
      if (gauntletClip) return await handleGauntletClip(request, env, ctx, db, gauntletClip[1], Number(gauntletClip[2]), Number(gauntletClip[3]));

      // ── Datos públicos (tarjeta de jugador del ranking) ─────────────────
      const playerMatch = method === 'GET' && path.match(/^\/public\/player\/([a-zA-Z0-9_]{1,40})$/);
      if (playerMatch) return handleGetPublicPlayer(request, db, playerMatch[1]);

      return json({ error: 'not_found' }, 404, request);
    } catch (e) {
      console.error('Worker error:', e);
      return json({ error: 'server_error', message: e.message }, 500, request);
    }
  },

  // Cron (wrangler.jsonc): prepara los fragmentos de audio de hoy y mañana
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(prepareClips(env, createDb(env)).catch(e => console.error('prepareClips:', e)));
  },
};
