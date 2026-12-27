-- 067_skip_country_blocked_songs.sql
-- Do not draw a song whose YouTube video is blocked in the host's country.
--
-- YouTube answers error 150 for a video that is not offered in the viewer's
-- country, and the host loses the round. In the week of 20-27 Dec 2026 that
-- was 37 rounds in 24 games.
--
--   1. video_country_blocks (youtube_id, blocked_in, checked_at): the
--      countries a video is NOT offered in, as ISO 3166-1 alpha-2 codes. Only
--      restricted videos have a row. The key is the video and not the song:
--      when a song gets another youtube_id (admin page, CSV, SQL), the new
--      video has no row and is not held back, so no edit has to clear
--      anything. The ROWS are private catalog data and are never committed;
--      tools/song-curation/audit/countries.py --sql writes them.
--      Closed to players: RLS on with no policy, base privileges revoked, not
--      in the supabase_realtime publication.
--   2. game_secrets.host_country: the host's country, set by POST /games.
--      NULL = not known = no filter. It is here and not on active_games
--      because players can read active_games. It goes with the game and is
--      not copied to game_history.
--   3. pick_next_song (mig 056) and pick_next_pool_song (mig 060): a blocked
--      song is drawn only when no other song is left. It waits, it is never
--      dropped: the rule cannot empty a pool or end a game, and a wrong
--      country only delays a song. In a custom game the order is the host's
--      list, the same-artist songs, then the blocked ones of each.
--   4. game_pool_summary (mig 060): a blocked song does not count as left, so
--      the console's line moves on when the host's playable songs are done.
--
-- The bodies are otherwise verbatim. Signatures, volatility, SECURITY and
-- grants are unchanged, so select_next_song and peek_next_song, which call
-- the pickers, are not touched. An explicit song choice is not filtered, as
-- for a flagged video.
--
-- Until the backend sends a country and the rows are loaded, every game plays
-- exactly as before. ALTER TABLE game_secrets takes ACCESS EXCLUSIVE for a
-- moment (a nullable column, no rewrite); lock_timeout turns a wait into an
-- error instead of a queue behind it. On that error, run the file again.
--
-- Idempotent. One transaction. Spec: docs/data-model.md, docs/rpc-functions.md,
-- docs/security-rls.md, docs/api-contracts.md.

BEGIN;

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. video_country_blocks
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS video_country_blocks (
  youtube_id char(11) PRIMARY KEY,
  blocked_in text[] NOT NULL CHECK (cardinality(blocked_in) > 0),
  checked_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE video_country_blocks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON video_country_blocks FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON video_country_blocks TO service_role;

-- ---------------------------------------------------------------------------
-- 2. game_secrets.host_country
-- ---------------------------------------------------------------------------

ALTER TABLE game_secrets
  ADD COLUMN IF NOT EXISTS host_country text CHECK (host_country ~ '^[A-Z]{2}$');

-- Column-level, as is_test (mig 051): the service role still cannot rewrite
-- manager_token through PostgREST.
GRANT UPDATE (host_country) ON game_secrets TO service_role;

-- ---------------------------------------------------------------------------
-- 3. The pickers
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION pick_next_song(
  p_game_code text,
  p_genres    uuid[],
  p_decades   integer[]
)
RETURNS uuid
LANGUAGE sql
VOLATILE
SET search_path = public
AS $$
  WITH played AS (
    SELECT gr.song_id AS sid, gr.round_number AS rn
      FROM game_rounds gr
     WHERE gr.game_code = p_game_code
       AND gr.song_id IS NOT NULL
  ),
  last_round AS (
    SELECT max(played.rn) AS rn FROM played
  ),
  -- A genre heard in the previous round is less likely to go next.
  current_genres AS (
    SELECT sg.genre_id AS gid
      FROM played p
      JOIN last_round lr ON lr.rn = p.rn
      JOIN song_genres sg
        ON sg.song_id = p.sid
       AND sg.genre_id = ANY (p_genres)
  ),
  -- Videos YouTube does not offer in the host's country. No row when the
  -- country is not known, so nothing is held back.
  blocked_videos AS MATERIALIZED (
    SELECT b.youtube_id
      FROM game_secrets gs
      JOIN video_country_blocks b ON gs.host_country = ANY (b.blocked_in)
     WHERE gs.game_code = p_game_code
  ),
  -- (genre, song) pairs not played yet in this game. A multi-genre song
  -- appears once per selected genre it belongs to.
  unplayed AS (
    SELECT sg.genre_id AS gid, s.id AS sid, s.artist_keys,
           s.youtube_id IN (SELECT bv.youtube_id FROM blocked_videos bv) AS blocked
      FROM songs s
      JOIN song_genres sg
        ON sg.song_id = s.id
       AND sg.genre_id = ANY (p_genres)
     WHERE s.id NOT IN (SELECT played.sid FROM played)
       AND (
             coalesce(cardinality(p_decades), 0) = 0
             OR (s.release_year / 10 * 10) = ANY (p_decades)
           )
       AND s.unavailable_at IS NULL  -- dead-video auto-skip (mig 045)
  ),
  -- The pairs to draw from. Songs blocked in the host's country wait until
  -- nothing else is left, so they never end a game.
  eligible AS (
    SELECT u.gid, u.sid, u.artist_keys
      FROM unplayed u
     WHERE NOT u.blocked
        OR NOT EXISTS (SELECT 1 FROM unplayed u2 WHERE NOT u2.blocked)
  ),
  -- A cover round counts as two balance units, giving covers half the target
  -- airtime of other genres in a mixed game.
  genre_pool AS (
    SELECT e.gid, count(*) AS remaining
      FROM eligible e
     GROUP BY e.gid
  ),
  played_turns AS (
    SELECT sg.genre_id AS gid, count(*) AS turns
      FROM played p
      JOIN song_genres sg ON sg.song_id = p.sid
     WHERE sg.genre_id = ANY (p_genres)
     GROUP BY sg.genre_id
  ),
  alive AS (
    SELECT gp.gid, gp.remaining, w.units, coalesce(pt.turns, 0) * w.units AS turns
      FROM genre_pool gp
      JOIN genres g ON g.id = gp.gid
      CROSS JOIN LATERAL (VALUES (CASE WHEN g.slug = 'israeli-cover' THEN 2 ELSE 1 END)) w(units)
      LEFT JOIN played_turns pt ON pt.gid = gp.gid
  ),
  -- If even the largest possible one-round increase fits, every song is
  -- allowed. This skips the per-song tag aggregation on opening rounds.
  balance_check AS (
    SELECT coalesce(max(turns) - min(turns) + max(units) > 2, false) AS needed
      FROM alive
  ),
  song_tags AS (
    SELECT e.sid, array_agg(e.gid ORDER BY e.gid) AS gids
      FROM eligible e
     WHERE (SELECT needed FROM balance_check)
     GROUP BY e.sid
  ),
  -- Songs with identical selected tags produce identical genre counts. Score
  -- those tag sets once, regardless of the number of songs in the pool.
  projected AS (
    SELECT tags.gids, spread.gap
      FROM (SELECT DISTINCT gids FROM song_tags) tags
      CROSS JOIN LATERAL (
        SELECT coalesce(max(after_pick.turns) - min(after_pick.turns), 0) AS gap
          FROM (
            SELECT a.turns + CASE WHEN a.gid = ANY (tags.gids) THEN a.units ELSE 0 END AS turns
              FROM alive a
             WHERE a.remaining > (a.gid = ANY (tags.gids))::integer
          ) after_pick
      ) spread
  ),
  allowed_tags AS (
    SELECT p.gids
      FROM projected p
     WHERE p.gap <= greatest(2, (SELECT min(gap) FROM projected))
  ),
  allowed_songs AS MATERIALIZED (
    SELECT st.sid
      FROM song_tags st
      JOIN allowed_tags t ON t.gids = st.gids
  ),
  chosen_genre AS (
    SELECT a.gid
      FROM alive a
      LEFT JOIN current_genres prev ON prev.gid = a.gid
     WHERE NOT (SELECT needed FROM balance_check)
        OR EXISTS (SELECT 1 FROM allowed_tags t WHERE a.gid = ANY (t.gids))
     ORDER BY -ln(1 - random()) * a.units * CASE WHEN prev.gid IS NULL THEN 1 ELSE 2 END
     LIMIT 1
  ),
  chosen_songs AS (
    SELECT e.sid, e.artist_keys
      FROM eligible e
      JOIN chosen_genre c ON c.gid = e.gid
  ),
  -- Every artist credited in this game: how many songs credited it and how
  -- many rounds ago it was last heard (1 = the song playing now).
  artist_history AS MATERIALIZED (
    SELECT k.akey, count(*) AS plays, min(lr.rn - p.rn + 1) AS ago
      FROM played p
      CROSS JOIN last_round lr
      JOIN songs s ON s.id = p.sid
      CROSS JOIN LATERAL unnest(s.artist_keys) AS k(akey)
     GROUP BY k.akey
  ),
  -- Compute artist supply and the pool size once for the chosen genre.
  genre_artists_left AS MATERIALIZED (
    SELECT k.akey, count(*) AS n
      FROM chosen_songs e
      CROSS JOIN LATERAL unnest(e.artist_keys) AS k(akey)
     GROUP BY k.akey
  ),
  genre_left AS MATERIALIZED (
    SELECT count(*) AS n
      FROM chosen_songs e
  ),
  -- One set-based pass over the chosen genre's songs (no per-song subquery).
  scored AS (
    SELECT e.sid,
           -- 9 = none of its artists heard in the last 8 rounds,
           -- otherwise rounds since the most recent of them was heard.
           least(coalesce(min(h.ago), 9), 9) AS spacing,
           -- Songs already credited to its most-played artist, and
           -- the most songs any of its artists still has in this genre.
           coalesce(max(h.plays), 0) AS plays,
           coalesce(max(gal.n), 0) AS artist_left
      FROM chosen_songs e
      LEFT JOIN LATERAL unnest(e.artist_keys) AS k(akey) ON true
      LEFT JOIN artist_history h ON h.akey = k.akey
      LEFT JOIN genre_artists_left gal ON gal.akey = k.akey
     WHERE NOT (SELECT needed FROM balance_check)
        OR e.sid IN (SELECT allowed.sid FROM allowed_songs allowed)
     GROUP BY e.sid
  ),
  ranked AS (
    SELECT s.sid,
           -- An artist holding half or more of what the genre has left is not
           -- held back: deferring it would only bunch its songs at the end.
           CASE WHEN s.artist_left * 2 >= gl.n THEN 0 ELSE s.plays END AS plays,
           rank() OVER (ORDER BY s.spacing DESC) AS rk
      FROM scored s
      CROSS JOIN genre_left gl
  )
  -- Weighted draw (Efraimidis-Spirakis): the smallest Exp(1) / weight wins,
  -- so each song wins with probability proportional to 1 / (1 + plays)^2.
  -- 1 - random() is in (0, 1], so ln() never sees 0.
  SELECT r.sid
    FROM ranked r
   WHERE r.rk = 1
   ORDER BY -ln(1 - random()) * (1 + r.plays) * (1 + r.plays)
   LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION pick_next_pool_song(p_game_code text)
RETURNS uuid
LANGUAGE sql
VOLATILE
SET search_path = public
AS $$
  WITH played AS (
    SELECT gr.song_id AS sid, gr.round_number AS rn
      FROM game_rounds gr
     WHERE gr.game_code = p_game_code
       AND gr.song_id IS NOT NULL
  ),
  last_round AS (
    SELECT max(played.rn) AS rn FROM played
  ),
  -- Videos YouTube does not offer in the host's country. No row when the
  -- country is not known, so nothing is held back.
  blocked_videos AS MATERIALIZED (
    SELECT b.youtube_id
      FROM game_secrets gs
      JOIN video_country_blocks b ON gs.host_country = ANY (b.blocked_in)
     WHERE gs.game_code = p_game_code
  ),
  -- Pool songs still playable in this game.
  candidates AS (
    SELECT p.tier, s.id AS sid, s.artist_keys,
           s.youtube_id IN (SELECT bv.youtube_id FROM blocked_videos bv) AS blocked
      FROM game_song_pool p
      JOIN songs s ON s.id = p.song_id
     WHERE p.game_code = p_game_code
       AND s.unavailable_at IS NULL  -- dead-video auto-skip (mig 045)
       AND s.id NOT IN (SELECT played.sid FROM played)
  ),
  -- The host's list first; the same-artist songs once it is used up. Songs
  -- blocked in the host's country come after both.
  chosen_songs AS (
    SELECT c.sid, c.artist_keys
      FROM candidates c
     WHERE (c.blocked, c.tier) = (
             SELECT c2.blocked, c2.tier
               FROM candidates c2
              ORDER BY c2.blocked, c2.tier
              LIMIT 1
           )
  ),
  -- Every artist credited in this game: how many songs credited it and how
  -- many rounds ago it was last heard (1 = the song playing now).
  artist_history AS MATERIALIZED (
    SELECT k.akey, count(*) AS plays, min(lr.rn - p.rn + 1) AS ago
      FROM played p
      CROSS JOIN last_round lr
      JOIN songs s ON s.id = p.sid
      CROSS JOIN LATERAL unnest(s.artist_keys) AS k(akey)
     GROUP BY k.akey
  ),
  scored AS (
    SELECT e.sid,
           -- 9 = none of its artists heard in the last 8 rounds,
           -- otherwise rounds since the most recent of them was heard.
           least(coalesce(min(h.ago), 9), 9) AS spacing,
           -- Songs already credited to its most-played artist.
           coalesce(max(h.plays), 0) AS plays
      FROM chosen_songs e
      LEFT JOIN LATERAL unnest(e.artist_keys) AS k(akey) ON true
      LEFT JOIN artist_history h ON h.akey = k.akey
     GROUP BY e.sid
  ),
  -- Rank, not filter: the best-spaced songs win, and when every song is by
  -- an artist heard just now (a one-artist list), they all rank first.
  ranked AS (
    SELECT s.sid, s.plays,
           rank() OVER (ORDER BY s.spacing DESC) AS rk
      FROM scored s
  )
  -- Weighted draw (Efraimidis-Spirakis): the smallest Exp(1) / weight wins,
  -- so each song wins with probability proportional to 1 / (1 + plays)^2.
  -- 1 - random() is in (0, 1], so ln() never sees 0.
  SELECT r.sid
    FROM ranked r
   WHERE r.rk = 1
   ORDER BY -ln(1 - random()) * (1 + r.plays) * (1 + r.plays)
   LIMIT 1;
$$;

-- ---------------------------------------------------------------------------
-- 4. game_pool_summary
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION game_pool_summary(
  p_game_code     text,
  p_manager_token uuid
)
RETURNS TABLE(
  list_total  integer,
  list_songs  integer,
  list_left   integer,
  extra_songs integer,
  extra_left  integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_expected_token uuid;
BEGIN
  SELECT gs.manager_token
    INTO v_expected_token
    FROM active_games ag
    LEFT JOIN game_secrets gs ON gs.game_code = ag.game_code
   WHERE ag.game_code = p_game_code;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'game_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF v_expected_token IS NULL
     OR p_manager_token IS NULL
     OR v_expected_token <> p_manager_token THEN
    RAISE EXCEPTION 'manager_token_required' USING ERRCODE = '28000';
  END IF;

  RETURN QUERY
    WITH pool AS (
      SELECT gp.tier,
             s.unavailable_at IS NULL
               AND NOT EXISTS (
                 SELECT 1
                   FROM game_secrets gs
                   JOIN video_country_blocks b ON gs.host_country = ANY (b.blocked_in)
                  WHERE gs.game_code = p_game_code
                    AND b.youtube_id = s.youtube_id
               )
               AND NOT EXISTS (
                 SELECT 1 FROM game_rounds gr
                  WHERE gr.game_code = p_game_code
                    AND gr.song_id = gp.song_id
               ) AS can_play
        FROM game_song_pool gp
        JOIN songs s ON s.id = gp.song_id
       WHERE gp.game_code = p_game_code
    )
    SELECT gsl.list_total,
           (SELECT count(*) FROM pool WHERE pool.tier = 1)::integer,
           (SELECT count(*) FROM pool WHERE pool.tier = 1 AND pool.can_play)::integer,
           (SELECT count(*) FROM pool WHERE pool.tier = 2)::integer,
           (SELECT count(*) FROM pool WHERE pool.tier = 2 AND pool.can_play)::integer
      FROM game_setlists gsl
     WHERE gsl.game_code = p_game_code;
END $$;

-- CREATE OR REPLACE keeps the grants; stated again so a re-run converges.
REVOKE EXECUTE ON FUNCTION pick_next_song(text, uuid[], integer[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION pick_next_song(text, uuid[], integer[])
  TO service_role;
REVOKE EXECUTE ON FUNCTION pick_next_pool_song(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION pick_next_pool_song(text)
  TO service_role;
REVOKE EXECUTE ON FUNCTION game_pool_summary(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION game_pool_summary(text, uuid)
  TO anon, authenticated, service_role;

COMMIT;
