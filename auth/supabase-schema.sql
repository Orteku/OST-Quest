-- ═══════════════════════════════════════════════════════════════════════════
-- Esquema para el sistema de auth personalizado (reemplaza Supabase Auth)
-- Ejecutar en: Supabase Dashboard → SQL Editor
-- ═══════════════════════════════════════════════════════════════════════════
--
-- ATENCIÓN: archivo histórico. La tabla `users` de abajo se llama ahora `player_accounts`
-- y tiene más columnas. Tablas reales que usa el worker (auth/src/lib/db.js):
--   player_accounts       id, email, password_hash, provider, provider_id, username, created_at,
--                         streak, selected_avatar, google_id, discord_id, twitch_id, steam_id, is_gm
--   scores                user_id, game_date, score, points, streak_bonus, total_points, played_at, results
--   archive_plays         user_id, game_date, score, played_at (partidas del Quest Log, sin puntos)
--   user_achievements     user_id, achievement_id, unlocked_at
--   password_reset_tokens user_id, token, expires_at
--   gauntlet_runs, gauntlet_ticket_grants   modo desafío (al final de este archivo)
-- Vistas: ranking_weekly, ranking_global (públicas) y ranking_weekly_history (solo worker).
-- Las vistas y columnas añadidas al final de este archivo sí están al día.

-- ── Tabla de usuarios ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.users (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  email        TEXT        UNIQUE,
  password_hash TEXT,                               -- solo para provider='email'
  provider     TEXT        NOT NULL DEFAULT 'email', -- email | google | discord | twitch | steam
  provider_id  TEXT,                                -- ID en el proveedor externo
  username     TEXT        UNIQUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider, provider_id)
);

-- ── Tokens de reset de contraseña ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.password_reset_tokens (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID        NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  token      TEXT        UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Limpieza automática de tokens expirados (opcional, cron o trigger)
-- Se puede hacer manualmente con: DELETE FROM password_reset_tokens WHERE expires_at < NOW();

-- ── Actualizar la tabla scores para referenciar public.users en lugar de auth.users ──
-- ATENCIÓN: hacer esto después de migrar los usuarios existentes

-- ALTER TABLE public.scores DROP CONSTRAINT IF EXISTS scores_user_id_fkey;
-- ALTER TABLE public.scores
--   ADD CONSTRAINT scores_user_id_fkey
--   FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

-- ── Columna streak en users (para el ranking) ───────────────────────────────
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS streak INTEGER NOT NULL DEFAULT 0;

-- ── Desacoplar scores de auth.users → public.users ───────────────────────────
-- El Worker usa service_role key, que bypassa FK. Aun así, quitamos la FK
-- antigua para que no bloquee inserciones de usuarios nuevos.
ALTER TABLE public.scores DROP CONSTRAINT IF EXISTS scores_user_id_fkey;

-- ── RLS: el Worker usa service_role key → bypassa RLS ────────────────────────
-- Las tablas no necesitan RLS si solo accede el Worker con service_role.
-- Si en algún momento el cliente accede directamente a Supabase, habilitar:

-- ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
-- CREATE POLICY "users_self" ON public.users FOR SELECT USING (id = auth.uid());

-- ── Índices de rendimiento ───────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS users_email_idx       ON public.users (email);
CREATE INDEX IF NOT EXISTS users_provider_idx    ON public.users (provider, provider_id);
CREATE INDEX IF NOT EXISTS users_username_idx    ON public.users (username);
CREATE INDEX IF NOT EXISTS reset_token_token_idx ON public.password_reset_tokens (token);

-- ── Vistas del ranking ───────────────────────────────────────────────────────
-- La tabla scores almacena: score (0-3), points (3/6/10), streak_bonus (0/1),
-- total_points (points + streak_bonus). Las vistas agregan total_points por jugador.
-- Ejecutar también si se añaden columnas nuevas (CREATE OR REPLACE es seguro).

CREATE OR REPLACE VIEW public.ranking_weekly AS
SELECT
  pa.username,
  pa.streak,
  COALESCE(SUM(s.total_points), 0) AS pts,
  pa.selected_avatar
FROM public.player_accounts pa
JOIN public.scores s ON s.user_id = pa.id
WHERE
  pa.username IS NOT NULL
  AND s.game_date >= date_trunc('week', CURRENT_DATE)::date
GROUP BY pa.username, pa.streak, pa.selected_avatar;

CREATE OR REPLACE VIEW public.ranking_global AS
SELECT
  pa.username,
  pa.streak,
  COALESCE(SUM(s.total_points), 0) AS pts,
  pa.selected_avatar
FROM public.player_accounts pa
JOIN public.scores s ON s.user_id = pa.id
WHERE pa.username IS NOT NULL
GROUP BY pa.username, pa.streak, pa.selected_avatar;

-- ── Logros: columnas acertadas y ranking semanal histórico ──────────────────
-- results: qué columnas se acertaron en la quest ('101' = 1ª y 3ª). Para los logros de tag.
ALTER TABLE public.scores ADD COLUMN IF NOT EXISTS results TEXT;

-- Puesto final de cada jugador en cada semana ya cerrada (lunes a domingo, igual que ranking_weekly).
-- RANK() hace que los empates compartan puesto. Solo la usa el worker (service key).
CREATE OR REPLACE VIEW public.ranking_weekly_history AS
SELECT week_start, user_id, pts,
       RANK() OVER (PARTITION BY week_start ORDER BY pts DESC) AS rank
FROM (
  SELECT date_trunc('week', s.game_date)::date AS week_start,
         s.user_id,
         SUM(s.total_points) AS pts
  FROM public.scores s
  JOIN public.player_accounts pa ON pa.id = s.user_id
  WHERE pa.username IS NOT NULL
  GROUP BY 1, 2
) w
WHERE week_start < date_trunc('week', CURRENT_DATE)::date;

-- Contiene user_id: no exponerla a la API pública
REVOKE ALL ON public.ranking_weekly_history FROM anon, authenticated;

-- ── Partidas del Quest Log ───────────────────────────────────────────────────
-- Quests jugadas después de su día. No suman puntos ni cuentan para estadísticas ni logros
-- (todo eso lee de scores): solo sirven para que el Quest Log salga igual en todos los
-- dispositivos y para los logros de especiales. Solo la usa el worker (service key).
CREATE TABLE IF NOT EXISTS public.archive_plays (
  user_id   UUID        NOT NULL REFERENCES public.player_accounts(id) ON DELETE CASCADE,
  game_date DATE        NOT NULL,
  score     SMALLINT    NOT NULL CHECK (score BETWEEN 0 AND 3),
  played_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, game_date)
);
ALTER TABLE public.archive_plays ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.archive_plays FROM anon, authenticated;

-- ═══════════════════════════════════════════════════════════════════════════
-- Desafío (gauntlet): tickets, runs, lo que se lleva puesto y ranking
-- Se puede ejecutar este bloque entero, y más de una vez. Todo lo usa solo el worker (service key).
-- Los logros del desafío van en user_achievements, como los demás.
-- ═══════════════════════════════════════════════════════════════════════════

-- Tickets que tiene cada jugador, y marco, adorno y título elegidos (como selected_avatar; NULL = ninguno)
ALTER TABLE public.player_accounts
  ADD COLUMN IF NOT EXISTS gauntlet_tickets  INTEGER NOT NULL DEFAULT 0 CHECK (gauntlet_tickets >= 0),
  ADD COLUMN IF NOT EXISTS selected_frame    TEXT,
  ADD COLUMN IF NOT EXISTS selected_ornament TEXT,
  ADD COLUMN IF NOT EXISTS selected_title    TEXT;

-- Tickets ya dados: uno por jugador, día de juego y motivo, para no repetirlos
CREATE TABLE IF NOT EXISTS public.gauntlet_ticket_grants (
  user_id    UUID        NOT NULL REFERENCES public.player_accounts(id) ON DELETE CASCADE,
  game_date  DATE        NOT NULL,
  reason     TEXT        NOT NULL CHECK (reason IN ('visit', 'perfect')),  -- entrar en la web | pleno en la quest del día
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, game_date, reason)
);

-- Una fila por run. Los contadores se actualizan en cada ronda: si el jugador cierra la página, no se pierde lo conseguido
CREATE TABLE IF NOT EXISTS public.gauntlet_runs (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID        NOT NULL REFERENCES public.player_accounts(id) ON DELETE CASCADE,
  game_date     DATE        NOT NULL,                     -- día de juego en que empezó: decide la semana del ranking
  started_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at   TIMESTAMPTZ,                              -- NULL = en curso
  ended_by      TEXT        CHECK (ended_by IN ('lives', 'quit', 'replaced')),  -- replaced: quedó a medias y empezó otra
  paid          BOOLEAN     NOT NULL DEFAULT TRUE,        -- FALSE: run de prueba, sin gastar ticket
  points        INTEGER     NOT NULL DEFAULT 0 CHECK (points >= 0),
  rounds        INTEGER     NOT NULL DEFAULT 0 CHECK (rounds >= 0),
  hits          INTEGER     NOT NULL DEFAULT 0 CHECK (hits >= 0),
  best_streak   INTEGER     NOT NULL DEFAULT 0 CHECK (best_streak >= 0),
  max_rank      SMALLINT    NOT NULL DEFAULT 0 CHECK (max_rank BETWEEN 0 AND 6),  -- 0 = D … 6 = SSS
  mult_sum      REAL        NOT NULL DEFAULT 0,           -- entre hits: multiplicador medio
  time_ms       INTEGER     NOT NULL DEFAULT 0,           -- entre hits: tiempo medio
  swords        SMALLINT    NOT NULL DEFAULT 0,           -- elegido en los cofres
  shields       SMALLINT    NOT NULL DEFAULT 0,
  chest_points  SMALLINT    NOT NULL DEFAULT 0,
  -- Solo con la run en curso: vidas, barra, rondas preparadas con su respuesta… Nunca se manda entero al navegador.
  -- Al acabar solo queda la última respuesta, por si hay que repetírsela
  state         JSONB,
  rev           INTEGER     NOT NULL DEFAULT 0            -- sube en cada cambio: dos respuestas a la vez no cuentan doble
);
-- Canciones que han sonado (hash de cada una), para no repetirlas en las runs siguientes
ALTER TABLE public.gauntlet_runs ADD COLUMN IF NOT EXISTS songs TEXT[] NOT NULL DEFAULT '{}';
-- Una sola run en curso por jugador
CREATE UNIQUE INDEX IF NOT EXISTS gauntlet_runs_active_idx ON public.gauntlet_runs (user_id) WHERE finished_at IS NULL;
CREATE INDEX IF NOT EXISTS gauntlet_runs_user_idx ON public.gauntlet_runs (user_id, points DESC);
CREATE INDEX IF NOT EXISTS gauntlet_runs_date_idx ON public.gauntlet_runs (game_date);

ALTER TABLE public.gauntlet_ticket_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gauntlet_runs          ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.gauntlet_ticket_grants, public.gauntlet_runs FROM anon, authenticated;

-- Da los tickets del día que falten: uno por entrar en la web y otro por cada pleno de hoy o de ayer (por si se hizo justo
-- antes del cambio de día). p_cap: máximo que se puede tener. Con el máximo no se apunta como dado, así que se recibe
-- en cuanto se gaste uno ese mismo día. Devuelve los tickets que quedan
DROP FUNCTION IF EXISTS public.gauntlet_grant_ticket(UUID, DATE, TEXT, INTEGER);   -- versión anterior
CREATE OR REPLACE FUNCTION public.gauntlet_sync_tickets(p_user UUID, p_day DATE, p_cap INTEGER)
RETURNS INTEGER LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE n INTEGER; g RECORD;
BEGIN
  SELECT gauntlet_tickets INTO n FROM public.player_accounts WHERE id = p_user FOR UPDATE;
  FOR g IN
    SELECT p_day AS day, 'visit' AS reason
    UNION ALL
    SELECT s.game_date::date, 'perfect' FROM public.scores s
      WHERE s.user_id = p_user AND s.score = 3 AND s.game_date::text IN (p_day::text, (p_day - 1)::text)
  LOOP
    EXIT WHEN n IS NULL OR n >= p_cap;
    INSERT INTO public.gauntlet_ticket_grants (user_id, game_date, reason) VALUES (p_user, g.day, g.reason) ON CONFLICT DO NOTHING;
    IF FOUND THEN
      UPDATE public.player_accounts SET gauntlet_tickets = gauntlet_tickets + 1 WHERE id = p_user RETURNING gauntlet_tickets INTO n;
    END IF;
  END LOOP;
  RETURN n;
END $$;

-- Gasta un ticket y abre una run, todo a la vez. Si había otra a medias, la cierra con lo conseguido.
-- Devuelve el id de la run, o NULL si no quedan tickets. p_free: run de prueba, sin gastar
CREATE OR REPLACE FUNCTION public.gauntlet_start_run(p_user UUID, p_day DATE, p_free BOOLEAN DEFAULT FALSE)
RETURNS UUID LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE n INTEGER; run UUID;
BEGIN
  SELECT gauntlet_tickets INTO n FROM public.player_accounts WHERE id = p_user FOR UPDATE;
  IF n IS NULL OR (n < 1 AND NOT p_free) THEN RETURN NULL; END IF;
  UPDATE public.gauntlet_runs SET finished_at = NOW(), ended_by = 'replaced', state = NULL, rev = rev + 1
    WHERE user_id = p_user AND finished_at IS NULL;
  IF NOT p_free THEN UPDATE public.player_accounts SET gauntlet_tickets = gauntlet_tickets - 1 WHERE id = p_user; END IF;
  INSERT INTO public.gauntlet_runs (user_id, game_date, paid) VALUES (p_user, p_day, NOT p_free) RETURNING id INTO run;
  RETURN run;
END $$;

-- Devuelve el ticket de una run que no llegó a empezar (no se pudo preparar ninguna canción). TRUE si se ha anulado
CREATE OR REPLACE FUNCTION public.gauntlet_cancel_run(p_user UUID, p_run UUID)
RETURNS BOOLEAN LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE was_paid BOOLEAN;
BEGIN
  DELETE FROM public.gauntlet_runs WHERE id = p_run AND user_id = p_user AND finished_at IS NULL AND rounds = 0
    RETURNING paid INTO was_paid;
  IF was_paid IS NULL THEN RETURN FALSE; END IF;
  IF was_paid THEN UPDATE public.player_accounts SET gauntlet_tickets = gauntlet_tickets + 1 WHERE id = p_user; END IF;
  RETURN TRUE;
END $$;

REVOKE ALL ON FUNCTION public.gauntlet_sync_tickets(UUID, DATE, INTEGER), public.gauntlet_start_run(UUID, DATE, BOOLEAN),
  public.gauntlet_cancel_run(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gauntlet_sync_tickets(UUID, DATE, INTEGER), public.gauntlet_start_run(UUID, DATE, BOOLEAN),
  public.gauntlet_cancel_run(UUID, UUID) TO service_role;

-- Ranking del desafío: la mejor run de cada jugador, de la semana o de siempre. Las runs de prueba no cuentan
CREATE OR REPLACE VIEW public.ranking_gauntlet_global AS
SELECT DISTINCT ON (pa.id)
  pa.username, r.points AS pts, r.rounds, r.max_rank,
  pa.selected_avatar, pa.selected_frame, pa.selected_ornament, pa.selected_title
FROM public.gauntlet_runs r
JOIN public.player_accounts pa ON pa.id = r.user_id
WHERE r.finished_at IS NOT NULL AND r.paid AND r.points > 0 AND pa.username IS NOT NULL
ORDER BY pa.id, r.points DESC, r.finished_at;

CREATE OR REPLACE VIEW public.ranking_gauntlet_weekly AS
SELECT DISTINCT ON (pa.id)
  pa.username, r.points AS pts, r.rounds, r.max_rank,
  pa.selected_avatar, pa.selected_frame, pa.selected_ornament, pa.selected_title
FROM public.gauntlet_runs r
JOIN public.player_accounts pa ON pa.id = r.user_id
WHERE r.finished_at IS NOT NULL AND r.paid AND r.points > 0 AND pa.username IS NOT NULL
  -- El día de juego cambia a las 03:00 UTC
  AND r.game_date >= date_trunc('week', (NOW() AT TIME ZONE 'UTC') - INTERVAL '3 hours')::date
ORDER BY pa.id, r.points DESC, r.finished_at;

-- Cerradas mientras el modo esté en pruebas. Al abrirlo al público:
--   GRANT SELECT ON public.ranking_gauntlet_global, public.ranking_gauntlet_weekly TO anon, authenticated;
REVOKE ALL ON public.ranking_gauntlet_global, public.ranking_gauntlet_weekly FROM anon, authenticated;
