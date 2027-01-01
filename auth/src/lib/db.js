import { createClient } from '@supabase/supabase-js';
import { STREAK_BONUS } from './points.js';

// Mapa provider → columna en player_accounts
const PROVIDER_COL = { google: 'google_id', discord: 'discord_id', twitch: 'twitch_id', steam: 'steam_id' };

// Copia en Supabase de js/database.js que edita el editor (knowledge/bestiary.html)
const EDITOR_GAMES_TABLE = 'OSTQuest';

export function createDb(env) {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  async function check(res) {
    if (res.error) {
      console.error('DB error:', res.error.code, res.error.message, res.error.details);
      throw Object.assign(new Error(res.error.message), { details: res.error });
    }
    return res.data;
  }

  return {
    // ── Usuarios ─────────────────────────────────────────────────────────────
    async getUserByEmail(email) {
      return check(await supabase.from('player_accounts').select('*').eq('email', email).maybeSingle());
    },
    async getUserById(id) {
      return check(await supabase.from('player_accounts').select('*').eq('id', id).maybeSingle());
    },
    async getUserByProvider(provider, providerId) {
      const col = PROVIDER_COL[provider];
      if (col) {
        return check(await supabase.from('player_accounts').select('*').eq(col, String(providerId)).maybeSingle());
      }
      // fallback legacy
      return check(await supabase.from('player_accounts').select('*').eq('provider', provider).eq('provider_id', String(providerId)).maybeSingle());
    },
    // Sin distinguir mayúsculas: "Pepe" y "pepe" son el mismo nombre. En ilike "_" es comodín: se escapa
    async getUserByUsername(username) {
      return check(await supabase.from('player_accounts').select('*')
        .ilike('username', username.replace(/[\\%_]/g, '\\$&')).maybeSingle());
    },
    async createUser(data) {
      return check(await supabase.from('player_accounts').insert(data).select().single());
    },
    async updateUser(id, data) {
      return check(await supabase.from('player_accounts').update(data).eq('id', id));
    },
    async linkProvider(userId, provider, providerId) {
      const col = PROVIDER_COL[provider];
      if (!col) throw new Error(`Unknown provider: ${provider}`);
      return check(await supabase.from('player_accounts').update({ [col]: String(providerId) }).eq('id', userId));
    },
    async unlinkProvider(userId, provider) {
      const col = PROVIDER_COL[provider];
      if (!col) throw new Error(`Unknown provider: ${provider}`);
      return check(await supabase.from('player_accounts').update({ [col]: null }).eq('id', userId));
    },
    async deleteUser(userId) {
      await check(await supabase.from('scores').delete().eq('user_id', userId));
      await supabase.from('archive_plays').delete().eq('user_id', userId);  // sin check: la FK ya borra en cascada
      await check(await supabase.from('password_reset_tokens').delete().eq('user_id', userId));
      await check(await supabase.from('user_achievements').delete().eq('user_id', userId));
      return check(await supabase.from('player_accounts').delete().eq('id', userId));
    },

    // ── Scores ───────────────────────────────────────────────────────────────
    async upsertScore(data) {
      return check(await supabase.from('scores').upsert(data, { onConflict: 'user_id,game_date' }));
    },
    // Migración: nunca pisa resultados que ya estén en el servidor
    // Devuelve solo las fechas realmente añadidas (las que ya existían se ignoran)
    async upsertScores(rows) {
      return (check(await supabase.from('scores')
        .upsert(rows, { onConflict: 'user_id,game_date', ignoreDuplicates: true })
        .select('game_date')) || []).map(r => r.game_date);
    },
    // Recalcula la bonificación de racha (+STREAK_BONUS con 2 o más días seguidos jugados en su día) desde fromDate.
    // Mismo criterio que al enviar una partida; las partidas fuera de plazo no forman racha ni se tocan.
    async recalcStreakBonuses(userId, fromDate) {
      const rows = await check(await supabase.from('scores')
        .select('game_date, played_at, points, streak_bonus')
        .eq('user_id', userId).order('game_date', { ascending: true }));
      const nextDay = ds => { const d = new Date(ds + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
      let streak = 0, prev = null;
      for (const r of rows || []) {
        if (!this._isOnTime(r.game_date, r.played_at)) continue;
        streak = prev && nextDay(prev) === r.game_date ? streak + 1 : 1;
        prev = r.game_date;
        if (r.game_date < fromDate) continue;
        const bonus = streak >= 2 ? STREAK_BONUS : 0;
        if (bonus === r.streak_bonus) continue;
        await check(await supabase.from('scores')
          .update({ streak_bonus: bonus, total_points: (r.points || 0) + bonus })
          .eq('user_id', userId).eq('game_date', r.game_date));
      }
    },
    // Historial para restaurar el Quest Log en otro navegador: quests jugadas en su día (scores)
    // y las jugadas después desde el Quest Log (archive_plays, sin results)
    async getScoreHistory(userId) {
      const [scores, archive] = await Promise.all([
        supabase.from('scores').select('game_date, score, results, played_at').eq('user_id', userId).then(check),
        // Si falta la tabla (SQL sin ejecutar), el historial sigue funcionando sin ella
        supabase.from('archive_plays').select('game_date, score, played_at').eq('user_id', userId).then(check)
          .catch(e => { console.error('archive_plays:', e.message); return []; }),
      ]);
      const onServer = new Set((scores || []).map(r => r.game_date));
      return [...(scores || []), ...(archive || []).filter(r => !onServer.has(r.game_date))];
    },
    // Partidas del Quest Log: solo para el historial y los logros de especiales (sin puntos,
    // estadísticas ni otros logros, que leen de scores). Nunca pisa lo que ya hay.
    async insertArchivePlays(rows) {
      return (check(await supabase.from('archive_plays')
        .upsert(rows, { onConflict: 'user_id,game_date', ignoreDuplicates: true })
        .select('game_date')) || []).map(r => r.game_date);
    },
    async getUserScores(userId) {
      return check(await supabase.from('scores').select('game_date').eq('user_id', userId));
    },
    // Devuelve true si la quest se jugó "a tiempo": mismo día o día siguiente al game_date
    // played_at null = dato antiguo sin timestamp → no cuenta para la racha
    // El día de juego va de 03:00 UTC a 02:59 UTC del día siguiente (mismo reset que el cliente)
    _isOnTime(gameDate, playedAt) {
      if (!playedAt) return false;
      const played   = new Date(playedAt).getTime();
      const dayStart = new Date(gameDate + 'T03:00:00Z').getTime();
      const dayEnd   = dayStart + 24 * 3_600_000;
      return played >= dayStart && played < dayEnd;
    },

    // Calcula todas las estadísticas desde la tabla scores (sin depender de localStorage)
    async calcStats(userId) {
      const rows = await check(
        await supabase.from('scores').select('game_date, score, played_at').eq('user_id', userId).order('game_date', { ascending: true })
      );
      if (!rows?.length) return { played: 0, accuracy: 0, streak: 0, perfectQuests: 0 };

      const played        = rows.length;
      const totalScore    = rows.reduce((s, r) => s + (r.score || 0), 0);
      const accuracy      = Math.round(totalScore / (played * 3) * 100);
      const perfectQuests = rows.filter(r => r.score === 3).length;

      // Solo cuentan para racha las quests jugadas a tiempo (con played_at en ventana de 48h)
      const db = this;
      const onTime = rows.filter(r => db._isOnTime(r.game_date, r.played_at));

      let streak = 0, expected = null;
      for (let i = onTime.length - 1; i >= 0; i--) {
        const d = new Date(onTime[i].game_date + 'T12:00:00Z');
        if (!expected) {
          const today     = new Date(); today.setUTCHours(12, 0, 0, 0);
          const yesterday = new Date(today); yesterday.setUTCDate(yesterday.getUTCDate() - 1);
          if (d < yesterday) break;
          expected = d;
        }
        if (d.getTime() !== expected.getTime()) break;
        streak++;
        expected = new Date(expected);
        expected.setUTCDate(expected.getUTCDate() - 1);
      }

      return { played, accuracy, streak, perfectQuests };
    },

    // Calcula la racha actual (usado tras submitScore — filtra por played_at)
    async calcStreakFromScores(userId) {
      const rows = await check(
        await supabase.from('scores').select('game_date, played_at').eq('user_id', userId).order('game_date', { ascending: false })
      );
      if (!rows?.length) return 0;

      const db = this;
      const onTime = rows.filter(r => db._isOnTime(r.game_date, r.played_at));
      if (!onTime.length) return 0;

      const today     = new Date(); today.setUTCHours(12, 0, 0, 0);
      const yesterday = new Date(today); yesterday.setUTCDate(yesterday.getUTCDate() - 1);
      const mostRecent = new Date(onTime[0].game_date + 'T12:00:00Z');
      if (mostRecent < yesterday) return 0;

      let streak = 0, expected = mostRecent;
      for (const { game_date } of onTime) {
        const d = new Date(game_date + 'T12:00:00Z');
        if (d.getTime() === expected.getTime()) {
          streak++;
          expected = new Date(expected); expected.setUTCDate(expected.getUTCDate() - 1);
        } else break;
      }
      return streak;
    },

    // ── Logros ───────────────────────────────────────────────────────────────
    async unlockAchievement(userId, achievementId) {
      const res = await supabase.from('user_achievements')
        .upsert({ user_id: userId, achievement_id: achievementId }, { onConflict: 'user_id,achievement_id', ignoreDuplicates: true })
        .select();
      return !!(res.data?.length); // true = recién desbloqueado, false = ya tenía
    },
    async getUserAchievements(userId) {
      return check(await supabase.from('user_achievements')
        .select('achievement_id, unlocked_at')
        .eq('user_id', userId)
        .order('unlocked_at', { ascending: true }));
    },
    async hasAchievement(userId, achievementId) {
      const res = await supabase.from('user_achievements')
        .select('achievement_id', { count: 'exact', head: true })
        .eq('user_id', userId).eq('achievement_id', achievementId);
      return (res.count || 0) > 0;
    },
    async hasScoreForDate(userId, gameDate) {
      const res = await supabase.from('scores')
        .select('*', { count: 'exact', head: true })
        .eq('user_id', userId).eq('game_date', gameDate);
      return (res.count || 0) > 0;
    },
    async hasScoreForMonthDay(userId, monthDay) {
      // monthDay = 'MM-DD', gameDate = 'YYYY-MM-DD'
      const res = await supabase.from('scores')
        .select('*', { count: 'exact', head: true })
        .eq('user_id', userId).like('game_date', `%-${monthDay}`);
      return (res.count || 0) > 0;
    },
    // Quests con 3/3 jugadas en su propio día desde `fromDate` (las del Quest Log no cuentan)
    async getPerfectOnTimeCount(userId, fromDate) {
      const rows = await check(await supabase.from('scores')
        .select('game_date, played_at').eq('user_id', userId).eq('score', 3).gte('game_date', fromDate));
      return (rows || []).filter(r => this._isOnTime(r.game_date, r.played_at)).length;
    },
    // Puesto final del usuario en cada semana cerrada desde `fromWeek` (vista ranking_weekly_history, empates con RANK)
    async getClosedWeekRanks(userId, fromWeek) {
      const rows = await check(await supabase.from('ranking_weekly_history')
        .select('rank').eq('user_id', userId).gte('week_start', fromWeek));
      return (rows || []).map(r => Number(r.rank));
    },
    // Columnas acertadas ('101') de las quests jugadas en su propio día
    async getOnTimeResults(userId) {
      const rows = await check(await supabase.from('scores')
        .select('game_date, played_at, results').eq('user_id', userId));
      return (rows || [])
        .filter(r => this._isOnTime(r.game_date, r.played_at))
        .map(r => ({ game_date: r.game_date, results: r.results || null }));
    },
    async getScoresWithResults(userId) {
      return check(await supabase.from('scores')
        .select('game_date, score, results').eq('user_id', userId)) || [];
    },
    // Rellena results solo en filas que aún no lo tienen
    async fillMissingResults(userId, gameDate, results) {
      return check(await supabase.from('scores').update({ results })
        .eq('user_id', userId).eq('game_date', gameDate).is('results', null));
    },
    async getPlayedCount(userId) {
      const res = await supabase.from('scores')
        .select('*', { count: 'exact', head: true }).eq('user_id', userId);
      return res.count || 0;
    },
    async setAvatar(userId, avatarFilename) {
      return check(await supabase.from('player_accounts')
        .update({ selected_avatar: avatarFilename }).eq('id', userId));
    },

    // ── Editor de la base de juegos (solo GM, ver routes/gm.js) ───────────────
    async getEditorGames() {
      return check(await supabase.from(EDITOR_GAMES_TABLE).select('*').order('id')) || [];
    },
    // Pistas de unos juegos concretos (para preparar los fragmentos de audio del día, routes/clips.js)
    async getGameTracks(ids) {
      return check(await supabase.from(EDITOR_GAMES_TABLE).select('id, tracks').in('id', ids)) || [];
    },
    async deleteEditorGames(ids) {
      return check(await supabase.from(EDITOR_GAMES_TABLE).delete().in('id', ids));
    },
    async upsertEditorGames(rows) {
      return check(await supabase.from(EDITOR_GAMES_TABLE).upsert(rows, { onConflict: 'id' }));
    },
    async getEditorTranslations(lang) {
      return check(await supabase.from('editor_translations').select('*').eq('lang', lang)) || [];
    },
    async deleteEditorTranslations(lang, gameIds) {
      return check(await supabase.from('editor_translations').delete().eq('lang', lang).in('game_id', gameIds));
    },
    async upsertEditorTranslations(rows) {
      return check(await supabase.from('editor_translations').upsert(rows, { onConflict: 'game_id,lang' }));
    },
    async getEditorSpecials() {
      return check(await supabase.from('editor_specials').select('*').order('date')) || [];
    },
    // Borra los quitados, actualiza los que tienen id e inserta los nuevos
    async saveEditorSpecials({ deleteIds, update, insert }) {
      if (deleteIds.length) await check(await supabase.from('editor_specials').delete().in('id', deleteIds));
      if (update.length)    await check(await supabase.from('editor_specials').upsert(update, { onConflict: 'id' }));
      if (insert.length)    await check(await supabase.from('editor_specials').insert(insert));
    },

    async getEditorAchievements() {
      return check(await supabase.from('editor_achievements').select('*').order('sort')) || [];
    },
    async upsertEditorAchievements(rows) {
      return check(await supabase.from('editor_achievements').upsert(rows, { onConflict: 'id' }));
    },

    // ── Modo desafío (routes/gauntlet.js) ────────────────────────────────────
    async syncTickets(userId, day, cap) {
      return check(await supabase.rpc('gauntlet_sync_tickets', { p_user: userId, p_day: day, p_cap: cap }));
    },
    // Gasta un ticket (salvo free) y abre la run → su id, o null si no quedan
    async startGauntletRun(userId, day, free) {
      return check(await supabase.rpc('gauntlet_start_run', { p_user: userId, p_day: day, p_free: free }));
    },
    async cancelGauntletRun(userId, runId) {
      return check(await supabase.rpc('gauntlet_cancel_run', { p_user: userId, p_run: runId }));
    },
    async getGauntletRun(id) {
      return check(await supabase.from('gauntlet_runs').select('id, user_id, rounds, state, rev').eq('id', id).maybeSingle());
    },
    async getActiveGauntletRun(userId) {
      return check(await supabase.from('gauntlet_runs').select('id, user_id, rounds, state, rev').eq('user_id', userId).is('finished_at', null).maybeSingle());
    },
    // Solo guarda si nadie la ha cambiado desde que se leyó. true si se ha guardado
    async saveGauntletRun(id, rev, patch) {
      return !!(await check(await supabase.from('gauntlet_runs').update(patch)
        .eq('id', id).eq('rev', rev).is('finished_at', null).select('id')))?.length;
    },
    // Canciones que han sonado en las últimas runs, las más recientes primero
    async getHeardSongs(userId, max) {
      const rows = await check(await supabase.from('gauntlet_runs').select('songs').eq('user_id', userId)
        .order('started_at', { ascending: false }).limit(20));
      return [...new Set((rows || []).flatMap(r => r.songs))].slice(0, max);
    },

    // ── Tokens de reset de contraseña ────────────────────────────────────────
    async createResetToken(userId, token, expiresAt) {
      return check(await supabase.from('password_reset_tokens').insert({ user_id: userId, token, expires_at: expiresAt }));
    },
    async getResetToken(token) {
      return check(await supabase.from('password_reset_tokens').select('*').eq('token', token).maybeSingle());
    },
    async deleteResetToken(token) {
      return check(await supabase.from('password_reset_tokens').delete().eq('token', token));
    },
  };
}
