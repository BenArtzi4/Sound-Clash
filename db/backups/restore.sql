-- db/backups/restore.sql
--
-- Idempotent disaster-recovery restore of every durable table: the song catalog
-- (genres, songs, song_genres), setlist support (artist_aliases, song_demand),
-- curated artist_whole_names and rejected_songs, and the game archive
-- (game_history, game_history_teams, game_history_songs), from the
-- deterministic CSV dumps in this directory. The CSVs are NOT in the repo (it is public): the weekly
-- .github/workflows/catalog-backup.yml run (Mon 04:17 UTC) keeps them as an
-- encrypted workflow artifact for 90 days. Download the newest one and decrypt
-- it into this folder first (docs/runbook.md §6 has the exact commands).
--
-- USAGE -- run from the REPO ROOT so the relative CSV paths resolve:
--
--     psql "$SUPABASE_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/backups/restore.sql
--
-- Older archives hold fewer CSVs. Each option also skips every newer table:
--   catalog only:                       -v skip_setlist_tables=1
--   no artist_whole_names.csv:          -v skip_artist_whole_names=1
--   no rejected_songs / game_history*:  -v skip_history_tables=1
--
-- Behaviour: each CSV is loaded into a staging table and its rows are INSERTed
-- into the live table with ON CONFLICT DO NOTHING. Rows that already exist are
-- left untouched, so this REFILLS deletions without ever destroying live data
-- and is safe to run repeatedly (a second run inserts zero rows). Insert order
-- respects the foreign keys: genres, songs, song_genres, and game_history
-- before its teams and songs. The other tables have none. Everything is one transaction: any error restores
-- nothing.
--
-- Column-agnostic: the staging tables are created `LIKE` the live tables and the
-- CSVs are full-row dumps (SELECT * ORDER BY <pk>), so this keeps working across
-- ADDITIVE schema migrations with no edits. Each INSERT names only the live
-- table's ordinary columns (read from information_schema): a GENERATED column
-- such as songs.artist_keys (migration 049) cannot take a value, and Postgres
-- recomputes it from the restored row. If a migration RENAMES or REORDERS a
-- column, regenerate the CSVs (run catalog-backup.yml) before restoring.
--
-- Repairing a CORRUPTED catalog (not just refilling deletions): the default
-- DO NOTHING never overwrites a live row. To force the committed values to win,
-- add `TRUNCATE public.song_genres, public.songs, public.genres CASCADE;` right
-- after BEGIN -- but ONLY when you are certain no game references these rows.

\set ON_ERROR_STOP on

-- The dumps are UTF-8 (Hebrew titles). Pin the client encoding so \copy reads
-- them correctly no matter the OS/console default -- psql on a Hebrew-locale
-- Windows box otherwise assumes WIN1255 and fails on the Hebrew bytes.
SET client_encoding = 'UTF8';

BEGIN;

-- 1. Load every CSV into a staging table.
CREATE TEMP TABLE _restore_genres (LIKE public.genres) ON COMMIT DROP;
\copy _restore_genres FROM 'db/backups/genres.csv' WITH (FORMAT csv, HEADER true)

CREATE TEMP TABLE _restore_songs (LIKE public.songs) ON COMMIT DROP;
\copy _restore_songs FROM 'db/backups/songs.csv' WITH (FORMAT csv, HEADER true)

CREATE TEMP TABLE _restore_song_genres (LIKE public.song_genres) ON COMMIT DROP;
\copy _restore_song_genres FROM 'db/backups/song_genres.csv' WITH (FORMAT csv, HEADER true)

\if :{?skip_setlist_tables}
\echo 'skip_setlist_tables is set: restoring only genres, songs and song_genres'
\else
CREATE TEMP TABLE _restore_artist_aliases (LIKE public.artist_aliases) ON COMMIT DROP;
\copy _restore_artist_aliases FROM 'db/backups/artist_aliases.csv' WITH (FORMAT csv, HEADER true)

CREATE TEMP TABLE _restore_song_demand (LIKE public.song_demand) ON COMMIT DROP;
\copy _restore_song_demand FROM 'db/backups/song_demand.csv' WITH (FORMAT csv, HEADER true)

\if :{?skip_artist_whole_names}
\echo 'skip_artist_whole_names is set: skipping artist_whole_names'
\else
CREATE TEMP TABLE _restore_artist_whole_names (LIKE public.artist_whole_names) ON COMMIT DROP;
\copy _restore_artist_whole_names FROM 'db/backups/artist_whole_names.csv' WITH (FORMAT csv, HEADER true)

\if :{?skip_history_tables}
\echo 'skip_history_tables is set: skipping rejected_songs and the game archive'
\else
CREATE TEMP TABLE _restore_rejected_songs (LIKE public.rejected_songs) ON COMMIT DROP;
\copy _restore_rejected_songs FROM 'db/backups/rejected_songs.csv' WITH (FORMAT csv, HEADER true)

CREATE TEMP TABLE _restore_game_history (LIKE public.game_history) ON COMMIT DROP;
\copy _restore_game_history FROM 'db/backups/game_history.csv' WITH (FORMAT csv, HEADER true)

CREATE TEMP TABLE _restore_game_history_teams (LIKE public.game_history_teams) ON COMMIT DROP;
\copy _restore_game_history_teams FROM 'db/backups/game_history_teams.csv' WITH (FORMAT csv, HEADER true)

CREATE TEMP TABLE _restore_game_history_songs (LIKE public.game_history_songs) ON COMMIT DROP;
\copy _restore_game_history_songs FROM 'db/backups/game_history_songs.csv' WITH (FORMAT csv, HEADER true)
\endif
\endif
\endif

-- 2. One INSERT per loaded table, in foreign-key order, naming only the live
--    table's non-generated columns. \gexec runs each returned row in order.
SELECT format('INSERT INTO public.%1$I (%2$s) SELECT %2$s FROM pg_temp.%3$I ON CONFLICT (%4$s) DO NOTHING',
              r.tbl,
              string_agg(quote_ident(c.column_name::text), ', ' ORDER BY c.ordinal_position),
              '_restore_' || r.tbl,
              r.conflict)
  FROM (VALUES (1, 'genres', 'id'),
               (2, 'songs', 'id'),
               (3, 'song_genres', 'song_id, genre_id'),
               (4, 'artist_aliases', 'alias'),
               (5, 'song_demand', 'line_key'),
               (6, 'artist_whole_names', 'name'),
               (7, 'rejected_songs', 'artist, title'),
               (8, 'game_history', 'id'),
               (9, 'game_history_teams', 'id'),
               (10, 'game_history_songs', 'id')) AS r(step, tbl, conflict)
  JOIN information_schema.columns c
    ON c.table_schema = 'public' AND c.table_name = r.tbl AND c.is_generated = 'NEVER'
 WHERE to_regclass('pg_temp._restore_' || r.tbl) IS NOT NULL
 GROUP BY r.step, r.tbl, r.conflict
 ORDER BY r.step
\gexec

COMMIT;
