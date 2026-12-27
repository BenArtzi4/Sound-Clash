# Sound Clash: Security & RLS

How the system protects itself. Read this if you're auditing the design or adding new tables/endpoints.

The threat model is small (no PII, no payments, ephemeral game data) but not zero; service-role key leakage, game-code enumeration, and DoS on free-tier infrastructure are all things to address.

## 1. Two-Principal Model

Every interaction with Postgres happens as one of two principals:

| Principal | What they hold | What they can do | Where they execute |
|---|---|---|---|
| **anon** | Supabase anon key (public) | Whatever RLS allows | Browser |
| **service_role** | Supabase service-role key (secret) | Bypass RLS; everything | FastAPI on Render |

There are no other application principals in MVP. No per-user scoping, no JWTs from Supabase Auth. This is by design (matches today's behavior: anonymous teams + per-game manager tokens for hosts + a single admin password for the durable song catalog). The `authenticated` role exists on hosted Supabase but nothing connects as it; migration 020 still revokes EXECUTE from it on the backend-only RPCs purely defensively.

The anon key ships in the frontend bundle; it's not a secret. RLS policies prevent it from being abused.

The service-role key is server-only. **It must never reach the browser.** The build pipeline for the frontend has zero environment variables prefixed `SUPABASE_SERVICE_ROLE_*` available; only `VITE_SUPABASE_ANON_KEY` and `VITE_SUPABASE_URL`. Verified in CI.

### Application-level credentials

Two distinct shared secrets gate FastAPI endpoints. Both checked with `secrets.compare_digest`.

| Credential | Header | Scope | Lifetime |
|---|---|---|---|
| **manager token** | `X-Manager-Token` | One specific game's host actions (`award_attempt` / `award_manager_bonus` / `release_buzz_lock` / `select_next_song` / `peek_next_song` / `extend_game` via token-gated direct RPC; bonus / end / kick a team via REST) | Minted by an `AFTER INSERT` trigger into `game_secrets` (mig 034), read back by `POST /games`; lives 4h, cascade-deleted when `cleanup_expired_games` removes the game |
| **team rejoin token** | request body of `POST /games/{code}/rejoin` (not a header) | Reconnect one specific team to its existing row (issue #183). Revealed to the host only via the manager-token-gated `GET /games/{code}/teams/{id}/rejoin-token`; never returned to players by join, never in Realtime | Minted by an `AFTER INSERT` trigger into `team_secrets` (mig 046); lives 4h, cascade-deleted with the team when the game is swept |
| **admin password** | `X-Admin-Password` | Song catalog only (`/admin/songs/*` CRUD + bulk import) | Single env var on FastAPI; rotated by changing the env and restarting |

`POST /games` is **public** (rate-limited 10/min/IP). The browser keeps the returned manager token in `localStorage` under `game:<code>:manager-token` and presents it on subsequent host calls. Players who happen to know the game code cannot manage it because they don't have the token. Hosting requires no signup, login, or persistent identity.

After a successful **End game**, the console removes the manager token and keeps the game's start timestamp in that browser. On reload, the timestamp opens the read-only Final Results and Setlist only when the live row has the same code and start time and is ended. The console discards the saved timestamp when it sees that the game was swept or the code was reused. The timestamp grants no API permissions.

**Host recovery link (T4.10).** The manager console offers an opt-in "Backup host link" — `/manager/game/<code>#mt=<token>` as a QR + copyable URL — so a host whose localStorage is gone (new device, cleared browser) can re-authenticate. Security posture: the token rides the URL **fragment**, which browsers never send over the wire, so it cannot land in CDN/access logs or `Referer` headers; the console adopts it into localStorage on load and immediately rewrites the URL (replace navigation) so it doesn't linger in the address bar, history entry, or screenshots. Adoption is deliberately narrow: it only accepts the canonical UUID shape (a crafted link can't plant arbitrary strings in storage; a wrong-but-well-formed token just fails validation inside the SECURITY DEFINER functions / REST middleware exactly like any bad token), and it only happens on a device that holds **no** stored token for that game — an existing credential always wins, so a crafted `#mt=` link opened by the real host can never overwrite or clobber their working token. In storage-blocked browsers (private mode) the adopted token lives in memory for the life of the tab: recovery still works, it just doesn't survive a refresh. The link is deliberately collapsed behind a tap on the host's own screen — it is never rendered on the shared display — and the UI warns that anyone holding it controls the game. Sharing the link is equivalent to sharing host control; the threat model treats it like handing over the hosting phone.

**Team rejoin token (issue #183).** A per-team `rejoin_token` (uuid) lets a team that lost its device (dead phone, cleared storage, a different phone) reconnect to its *exact* `game_teams` row — same `id`, preserved `score`. The token lives in the anon-invisible `team_secrets` table (mig 046, §2), mirroring `game_secrets`' isolation: `game_teams` is anon-readable **and** in the Realtime publication, so a token on `game_teams` would be fanned out to every subscribed player. Security posture: the token is disclosed **only** to the authenticated host, via the manager-token-gated `GET /games/{code}/teams/{team_id}/rejoin-token`; it is **never** returned to players by the join endpoint, **never** stored in player localStorage, and **never** sent over Realtime. The host holds up a "Reconnect a team" QR of the form `…/join/<code>#rt=<token>` — the token again rides the URL **fragment** (never hits server logs / `Referer`), and the player's browser posts it to the unauthenticated `POST /games/{code}/rejoin`, where the 128-bit uuid itself is the credential (a wrong-but-well-formed token is a plain 404). There is no per-team SECURITY DEFINER RPC — rejoin is a cold-start-tolerant FastAPI endpoint that reads `team_secrets` with the service-role key, off the buzzer hot path. Since 2026-10-04 this token (plus the same browser's stored identity) is the **only** way back into an existing team: the old name-based reclaim is gone, and a taken name is a 409 (see §4 D-4).

## 2. RLS Policy Matrix

| Table | anon SELECT | anon INSERT | anon UPDATE | anon DELETE |
|---|---|---|---|---|
| `songs`         | ❌ (**revoked by mig 054**; the browser reads a game's songs through `game_setlist` / `round_song` since mig 053) | ❌ | ❌ | ❌ |
| `genres`        | ✅ (all rows) | ❌ | ❌ | ❌ |
| `song_genres`   | ❌ (**revoked by mig 054**, as `songs`) | ❌ | ❌ | ❌ |
| `active_games`  | ✅ (any row by `game_code`) | ❌ | ❌ | ❌ |
| `game_teams`    | ✅ (any row by `game_code`) | ❌ | ❌ | ❌ |
| `game_rounds`   | ✅ (any row by `game_code`) | ❌ | ❌ | ❌ |
| `game_round_attempts` *(mig 037)* | ❌ (analytics-only) | ❌ | ❌ | ❌ |
| `game_secrets` *(mig 034)*        | ❌ (**host credential**) | ❌ | ❌ | ❌ |
| `team_secrets` *(mig 046)*        | ❌ (**per-team rejoin credential**) | ❌ | ❌ | ❌ |
| `game_setlists` *(mig 060)*       | ❌ (custom game's setlist flag; read through `game_pool_summary`) | ❌ | ❌ | ❌ |
| `game_song_pool` *(mig 060)*      | ❌ (**the custom game's answers**) | ❌ | ❌ | ❌ |
| `artist_aliases` *(mig 061)*      | ❌ (operator-only; **private catalog data**) | ❌ | ❌ | ❌ |
| `song_demand` *(mig 061)*         | ❌ (operator-only; written through `record_song_demand`) | ❌ | ❌ | ❌ |
| `artist_whole_names` *(mig 062)*  | ❌ (operator-only; **private catalog data**; read through `list_pickable_artists`) | ❌ | ❌ | ❌ |
| `rejected_songs` *(mig 063)*      | ❌ (operator-only curation records) | ❌ | ❌ | ❌ |
| `video_country_blocks` *(mig 067)* | ❌ (operator-only; **private catalog data**; read by the pickers) | ❌ | ❌ | ❌ |
| `game_history` *(mig 033)*        | ❌ (operator-only) | ❌ | ❌ | ❌ |
| `game_history_teams` *(mig 033)*  | ❌ (operator-only) | ❌ | ❌ | ❌ |
| `game_history_songs` *(mig 033)*  | ❌ (operator-only) | ❌ | ❌ | ❌ |

`service_role` bypasses all RLS. The tables `anon` cannot read are the song catalog `songs` / `song_genres` (mig 054, see the catalog note below), `game_secrets` (mig 034), `team_secrets` (mig 046), the durable `game_history*` tables (mig 033), and `game_round_attempts` (mig 037 — the per-buzz analytics log; the app never reads it and it's not in the Realtime publication, so it's locked to operators/service-role): each has RLS enabled with no read policy and no anon `GRANT` (`service_role` keeps `SELECT`/`INSERT` on the two secret tables, plus a column-level `UPDATE (is_test)` on `game_secrets` since mig 051 so `POST /games` can flag a test game; it still cannot rewrite `manager_token`). **`game_secrets` holds the per-game `manager_token`** — it was moved off `active_games` (mig 034) precisely because `active_games` is anon-readable **and** in the `supabase_realtime` publication, so a token stored there was fanned out to every subscribed player over the WebSocket and returned by the anon `select *` hydrate. **`team_secrets` holds the per-team `rejoin_token`** (mig 046, issue #183) and is split off `game_teams` for the identical reason — `game_teams` is anon-readable and in the publication, so a rejoin token stored there would leak the same way. Both secret tables are also deliberately **not** in the Realtime publication. The end-of-game setlist (host console and team phones) reads the round history and claims from each client's own game snapshot, and the songs through the `game_setlist` RPC (mig 053), not these tables directly.

**Custom setlist pools (`game_setlists`, `game_song_pool`, mig 060).** A custom game's song pool is the list of answers, so players must never read it: both tables have RLS on with **no policy**, every base privilege is revoked from `anon` and `authenticated` (a direct read is `42501 permission denied`, not an empty list), and neither is in the `supabase_realtime` publication. Nothing about the pool is added to `active_games`, whose row goes to every phone. Only `SECURITY DEFINER` functions touch the tables, as their owner: `save_game_setlist` writes them (service role only), `select_next_song` / `peek_next_song` and `pick_next_pool_song` read them to choose songs, and `game_pool_summary` returns counts only (no ids or titles) to the token-holding host. `service_role` is granted `SELECT`, `INSERT`, `UPDATE`, `DELETE` on both explicitly (as migrations 030, 033 and 061 do; a no-op on hosted Supabase, where the bootstrap already grants it). Both cascade-delete with the game.

**Custom setlist support tables (`artist_aliases`, `song_demand`, mig 061).** Both are durable and operator-only. `artist_aliases` names the catalog's artists, so its rows are private catalog data (never committed to git, uploaded like songs; they are in the encrypted weekly catalog backup, `.github/workflows/catalog-backup.yml`, as `song_demand` is); `song_demand` holds the list lines hosts asked for that the catalog lacks, for the maintainer. Both have RLS on with **no policy**, every base privilege revoked from `anon` and `authenticated` (a direct read or insert is `42501 permission denied`), and neither is in the `supabase_realtime` publication. As for the pool tables, `service_role` is granted `SELECT`, `INSERT`, `UPDATE`, `DELETE` on both explicitly (as migrations 030 and 033 do; a no-op on hosted Supabase); here it matters, because the backend's list matcher reads `artist_aliases` through PostgREST. Players only ever see the matcher's result, never these rows directly; since migration 062, `list_pickable_artists` returns each pickable artist's spellings. `record_song_demand` is the one writer of `song_demand` from the app; it is service-role only, because it takes no token and anon could flood the queue.

**Pick artists (`artist_whole_names`, mig 062).** `artist_whole_names` lists the catalog credits that are one artist although they hold a separator, so its rows are private catalog data, like `artist_aliases`: never committed to git, rebuilt from the git-ignored review batch and uploaded like songs. They are **not yet** in the encrypted weekly catalog backup (`.github/workflows/catalog-backup.yml`); adding them is a follow-up the maintainer approves, and until then a lost table is rebuilt from the batch. The table has RLS on with **no policy**, every base privilege revoked from `anon` and `authenticated` (a direct read or write is `42501 permission denied`), no foreign key, and it is not in the `supabase_realtime` publication; `service_role` is granted `SELECT`, `INSERT`, `UPDATE`, `DELETE` explicitly (as for the 061 tables). The browser reaches the artists only through two read-only `SECURITY DEFINER` functions that take no token: `list_pickable_artists()` returns each artist's key, most common spelling, kind (`film`, `he`, `en`) and other spellings, and `artist_pick_status(p_keys)` returns `ready`, a level from 0 to `levels`, `levels` and `min_artists` (the numbers come from `artist_game_rule`). **Neither answer holds a song count, song title, song id, video id or start time** (`tests/db/test_pick_artists.py` pins both column lists); a caller who tries many choices can still work out rough song counts from `ready` and the levels, and that is accepted (§4, accepted design tradeoffs). `pickable_credits` (it returns song ids), `artist_game_rule` and the pool writer `save_game_artists` are service-role only.

**Country blocks (`video_country_blocks`, `game_secrets.host_country`, mig 067).** The table lists catalog videos, so it has the posture of `artist_aliases`: RLS on with no policy, nothing for `anon` or `authenticated`, outside the Realtime publication, rows never committed. The host's country is personal data in a small way, so it sits in `game_secrets` and not on `active_games`, only the two letters are stored (Cloudflare's trace answer also holds the visitor's IP address, which the browser code does not read), and it is deleted with the game. The create request carries it in its address, so the server's access log and trace hold it until they expire (the Privacy page says so). The client can send any country; the only effect is which songs its own game plays last.

**Catalog curation rejections (`rejected_songs`, mig 063).** RLS is enabled with no policies. `PUBLIC`, `anon`, and `authenticated` have no table privileges. `service_role` has explicit `SELECT`, `INSERT`, `UPDATE`, and `DELETE` grants. The table is outside the `supabase_realtime` publication.

**Song catalog reads (`songs`, `song_genres`).** The browser only ever needs the songs of the game it is in. Since migration 053 it reads them only through two game-scoped `SECURITY DEFINER` functions: `game_setlist(p_game_code)` returns the songs a game's rounds played (from the archive once the game is swept) and `round_song(p_game_code, p_song_id)` returns one of them (see `rpc-functions.md` §3g-§3h). A caller gets a song only by naming a game that played it. **Migration 054 closed the tables to the browser:** it dropped the `anon_read_songs` / `anon_read_song_genres` policies and revoked `SELECT` on both tables from `anon` and `authenticated`, so a direct read now fails with `42501 permission denied` (PostgREST answers 401) instead of returning the catalog. It was applied on 2026-11-02, after Faro showed no direct `rest/v1/songs` read for 24 hours. Everything else that reads the catalog is `SECURITY DEFINER` (`select_next_song`, `peek_next_song`, `song_pool_counts`, `archive_game`, `set_song_availability`; `pick_next_song` runs inside them as their owner) or uses the service-role key (FastAPI, the admin API, the dead-video scan, the e2e fixtures). The rollback is a down script kept outside `db/migrations` that recreates the two policies and the grant as migration 006 made them. `genres` (names and slugs only) stays readable for the create page. What stays possible by design: a script that hosts many games can collect songs slowly through `select_next_song`, as a real host does. `POST /setlists/check` (FastAPI, service role) also tells any caller whether a named song, film or artist is in the catalog, which the create page needs; it answers titles and artists only (an artist line gives a song count, not titles), never a song id, a YouTube id or a start time, and takes at most 300 lines per call and 10 calls a minute per IP, so a caller learns the catalog only one guessed name at a time.

| RPC function | anon EXECUTE | service_role EXECUTE |
|---|---|---|
| `buzz_in`               | ✅ (legacy and round-bound overloads; both require team membership in the named game) | ✅ |
| `award_attempt`         | ✅ (token-gated: validates `p_manager_token` in-body) | ✅ |
| `release_buzz_lock`     | ✅ (token-gated: same as above) | ✅ |
| `select_next_song`      | ✅ (token-gated: legacy and round-guarded signatures, migrations 022 and 057) | ✅ |
| `peek_next_song`        | ✅ (token-gated, read-only next-song probe; added in migration 029) | ✅ |
| `extend_game`           | ✅ (token-gated "keep playing" TTL bump; added in migration 039) | ✅ |
| `song_pool_counts`      | ✅ (no token: read-only aggregate of the catalog for the create page's empty-mix and small-mix warnings, counts only; added in migration 052, `SECURITY DEFINER` since 053) | ✅ |
| `game_setlist`          | ✅ (no token: read-only, the songs one game played, live or archived; the game code is the auth; added in migration 053) | ✅ |
| `round_song`            | ✅ (no token: read-only, one song only if that game played it; added in migration 053) | ✅ |
| `game_pool_summary`     | ✅ (token-gated, read-only: how much of a custom game's pool is left, counts only; added in migration 060) | ✅ |
| `list_pickable_artists` | ✅ (no token: read-only, every pickable artist's key, name, kind and spellings, no count; added in migration 062) | ✅ |
| `artist_pick_status`    | ✅ (no token: read-only, `ready` plus a coarse level for a choice of at most 200 artists, no count; added in migration 062) | ✅ |
| `start_round`           | ❌ | ✅ |
| `end_round`             | ❌ | ✅ |
| `award_manager_bonus`   | ✅ (token-gated, fixed +4 for a team in the same game) | ✅ |
| `award_bonus`           | ❌ | ✅ |
| `end_game`              | ❌ | ✅ |
| `cleanup_expired_games` | ❌ | ✅ (called by `pg_cron`, not FastAPI) |
| `archive_game`          | ❌ | ✅ (internal: called by `end_game` + `cleanup_expired_games`; added in migration 033) |
| `set_song_availability` | ❌ | ✅ (persists dead-video scan verdicts; called by the admin scan's `commit=true` path; added in migration 045) |
| `save_catalog_song`     | ❌ | ✅ (writes a song and its genres together for the admin-password-protected create and update endpoints; migration 066 also revokes execution from `PUBLIC` and `authenticated`) |
| `pick_next_song`        | ❌ | ✅ (internal song picker behind `select_next_song` / `peek_next_song`, which call it as their owner; genre balance updated in migration 056) |
| `song_artist_keys`      | ❌ | ✅ (pure text helper behind the `songs.artist_keys` generated column; service_role keeps EXECUTE because the admin API and CSV import write songs as it; added in migration 049) |
| `pick_next_pool_song`   | ❌ | ✅ (internal custom-game picker behind `select_next_song` / `peek_next_song`, which call it as their owner; takes no token; added in migration 060) |
| `save_game_setlist`     | ❌ | ✅ (writes a custom game's pool and its `ready` flag in one call; the backend's `POST /games` with a list; takes no token; added in migration 060) |
| `record_song_demand`    | ❌ | ✅ (counts the list lines the catalog lacks in `song_demand`; the backend's `POST /games` with a list; takes no token; added in migration 061) |
| `artist_game_rule`      | ❌ | ✅ (the ready rule's numbers, read by `artist_pick_status` and `save_game_artists`; added in migration 062) |
| `pickable_credits`      | ❌ | ✅ (the playable songs and the artists each counts for; returns song ids; internal to the three migration 062 functions, which call it as their owner) |
| `save_game_artists`     | ❌ | ✅ (writes an artist game's pool through `save_game_setlist`, refusing a choice that is not ready; the backend's `POST /games` with artists; takes no token; added in migration 062) |

Thirteen RPCs are reachable from the browser. Eight of them perform an auth check: `buzz_in` (the buzzer hot path), `award_attempt` / `release_buzz_lock` (the manager scoring hot path, since migration 021), `award_manager_bonus` (the fixed +4 bonus, since migration 055), `select_next_song` (the "Next round" / "Start game" hot path, since migration 022), `peek_next_song` (the read-only next-song probe, since migration 029), `extend_game` (the host's "keep playing" TTL bump, since migration 039 — writes only `active_games.expires_at`, always by a fixed +1h server-side), and `game_pool_summary` (how much of a custom setlist game's pool is left, since migration 060 — counts only, never a song id or title). All eight perform their auth check inside the SECURITY DEFINER function body; `peek_next_song` and `game_pool_summary` additionally perform no writes. Five more are read-only and take no token. `song_pool_counts` (behind the create page's empty-mix and small-mix warnings, since migration 052) returns only per-decade, per-genre-set song counts, never a song id or title; migration 052 made it `SECURITY INVOKER` over the tables anon could read, and migration 053 made it `SECURITY DEFINER` (`SET search_path = public`) so it keeps working after migration 054. `game_setlist` and `round_song` (since migration 053) are `SECURITY DEFINER` lookups scoped by the game code: they return a song only for a game that played it (see the catalog note above). `list_pickable_artists` and `artist_pick_status` (since migration 062) are `SECURITY DEFINER` reads for the create page's Pick artists tab: artist names, kinds and spellings, or `ready` plus a coarse level, never a song and no count in the answer, though probing many choices can still give rough song counts (see the Pick artists note above). The `❌` rows are enforced by an explicit `REVOKE EXECUTE ... FROM anon, authenticated` (migration `020_lock_down_backend_rpcs.sql`) **in addition to** the `REVOKE ALL ... FROM PUBLIC` the creating migrations already do: on hosted Supabase the project bootstrap grants EXECUTE on every `public` function directly to `anon`/`authenticated`/`service_role`, so a `REVOKE FROM PUBLIC` alone leaves anon able to call them. Migration 020 also re-asserts `GRANT EXECUTE ... TO service_role` so FastAPI keeps working for the remaining backend-only RPCs.

### Why anon can SELECT any game

Game codes are 6 chars from a 32-character alphabet → ~1 billion combinations. Knowing a code IS the auth. This matches today's behaviour (anyone with the code can join). RLS doesn't try to prevent enumeration; it would require per-game JWTs, which are not in MVP.

### Policies (DDL)

```sql
ALTER TABLE songs        ENABLE ROW LEVEL SECURITY;
ALTER TABLE genres       ENABLE ROW LEVEL SECURITY;
ALTER TABLE song_genres  ENABLE ROW LEVEL SECURITY;
ALTER TABLE active_games ENABLE ROW LEVEL SECURITY;
ALTER TABLE game_teams   ENABLE ROW LEVEL SECURITY;
ALTER TABLE game_rounds  ENABLE ROW LEVEL SECURITY;

CREATE POLICY "anon_read_genres"       ON genres       FOR SELECT TO anon USING (true);
CREATE POLICY "anon_read_active_games" ON active_games FOR SELECT TO anon USING (true);
CREATE POLICY "anon_read_game_teams"   ON game_teams   FOR SELECT TO anon USING (true);
CREATE POLICY "anon_read_game_rounds"  ON game_rounds  FOR SELECT TO anon USING (true);

-- Song catalog (mig 054): migration 006 created anon_read_songs and
-- anon_read_song_genres (FOR SELECT TO anon USING (true)); 054 drops them.
-- RLS stays on with no policy, so every anon access is denied.
DROP POLICY IF EXISTS "anon_read_songs"       ON songs;
DROP POLICY IF EXISTS "anon_read_song_genres" ON song_genres;

-- Durable game history (mig 033): RLS on, but deliberately NO policy of any kind
-- for anon, so every anon access is denied. Operator-only.
ALTER TABLE game_history       ENABLE ROW LEVEL SECURITY;
ALTER TABLE game_history_teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE game_history_songs ENABLE ROW LEVEL SECURITY;

-- Per-buzz analytics log (mig 016): same operator-only posture as of mig 037.
-- RLS on with no policy; award_attempt inserts rows as the table owner (SECURITY
-- DEFINER), so the deny-all policy never blocks the game.
ALTER TABLE game_round_attempts ENABLE ROW LEVEL SECURITY;
```

No `INSERT`, `UPDATE`, or `DELETE` policies are created for `anon` → all writes are denied by default. No policy at all is created for the `game_history*` tables → anon reads are denied too. Since migration 054 `songs` and `song_genres` have no policy either (the browser reads songs through `game_setlist` / `round_song` since 053).

### Table grants

```sql
-- anon needs the base-table privilege before RLS even gates anything (it only
-- ever SELECTs; the read policies above scope it). Migration 006 granted it on
-- songs and song_genres too; migration 054 revoked that (also from
-- authenticated, which hosted Supabase auto-grants), so a direct read is
-- "permission denied", not an empty list.
GRANT SELECT ON genres, active_games, game_teams, game_rounds TO anon;   -- mig 006
REVOKE SELECT ON songs, song_genres FROM anon, authenticated;             -- mig 054

-- service_role bypasses RLS but STILL needs base-table privileges (Postgres
-- checks GRANTs before RLS). Hosted Supabase auto-grants these on bootstrap, so
-- prod has always worked; a migrations-only stack (the CI e2e `supabase start`)
-- does not, so service_role table access 500s with `42501 permission denied`.
-- Migration 030 grants them explicitly -- same "don't trust the auto-grant"
-- stance as the function grants below. No-op in production.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON songs, genres, song_genres, active_games, game_teams, game_rounds
  TO service_role;

-- Durable game history (mig 033): service_role only -- deliberately NO anon
-- grant, so the history stays operator-only even though anon can read the live
-- game tables above.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON game_history, game_history_teams, game_history_songs
  TO service_role;

-- Per-buzz analytics log (mig 037): service_role read/insert only.
GRANT SELECT, INSERT ON game_round_attempts TO service_role;

-- Per-team rejoin credential (mig 046): same posture as game_secrets --
-- service_role read/insert only, anon base privileges revoked, and NOT in the
-- Realtime publication. The service-role backend reads it to resolve a rejoin
-- token / reveal it to the host; there is no SECURITY DEFINER RPC.
ALTER TABLE team_secrets ENABLE ROW LEVEL SECURITY;   -- RLS on, no policy => anon denied
REVOKE ALL ON team_secrets FROM anon, authenticated;
GRANT SELECT, INSERT ON team_secrets TO service_role;

-- Defense in depth: hosted Supabase auto-grants base privileges on every new
-- public table to anon/authenticated. RLS-with-no-policy already denies anon
-- every row, but we ALSO revoke the base privilege so anon gets a hard
-- permission-denied rather than an RLS-empty result -- the privacy boundary
-- doesn't rest on RLS alone. No-op on a bare-Postgres stack. game_round_attempts
-- (mig 037) is added here: mig 016 created it with NO RLS, so on hosted Supabase
-- anon could read/write it directly until this revoke landed.
REVOKE ALL ON game_history, game_history_teams, game_history_songs, game_round_attempts
  FROM anon, authenticated;

-- Custom setlist pools (mig 060): RLS on with no policy, every base privilege
-- revoked from anon/authenticated, NOT in the Realtime publication. The app
-- reads and writes them only through SECURITY DEFINER functions
-- (save_game_setlist, select_next_song / peek_next_song via
-- pick_next_pool_song, game_pool_summary). service_role is still granted
-- explicitly (as 030 / 033 / 061): the migrations-only `supabase start` stack
-- does not auto-grant (a no-op on hosted Supabase).
ALTER TABLE game_setlists  ENABLE ROW LEVEL SECURITY;
ALTER TABLE game_song_pool ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON game_setlists  FROM anon, authenticated;
REVOKE ALL ON game_song_pool FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON game_setlists, game_song_pool TO service_role;

-- Custom setlist support tables (mig 061): durable and operator-only. RLS on
-- with no policy, every base privilege revoked from anon/authenticated, NOT in
-- the Realtime publication. service_role is granted explicitly (as 030 / 033):
-- the backend's list matcher reads artist_aliases through PostgREST.
ALTER TABLE artist_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE song_demand    ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON artist_aliases FROM anon, authenticated;
REVOKE ALL ON song_demand    FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON artist_aliases, song_demand
  TO service_role;

-- Pick artists whole names (mig 062): durable, operator-only, private catalog
-- rows. Same posture as the 061 tables; read through list_pickable_artists.
ALTER TABLE artist_whole_names ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON artist_whole_names FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON artist_whole_names TO service_role;

-- Country blocks (mig 067): the same posture; read inside the pickers.
ALTER TABLE video_country_blocks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON video_country_blocks FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON video_country_blocks TO service_role;
GRANT UPDATE (host_country) ON game_secrets TO service_role;
```

### Function grants

```sql
-- buzz_in: browser-callable; the game_code itself is the auth.
REVOKE ALL ON FUNCTION buzz_in(char, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION buzz_in(char, uuid) TO anon;

-- award_attempt / release_buzz_lock: browser-callable via Supabase RPC,
-- gated by the per-game manager_token (validated in the function body,
-- not by GRANT). Migration 021 added the p_manager_token argument and
-- granted EXECUTE to anon on the new signatures. Migration 043 (T7.1) added a
-- boolean overload — the DB derives the point magnitudes so the client can't
-- send an arbitrary value — granted to anon alongside the integer one during the
-- rollout; migration 044 then dropped the integer overload once the
-- boolean-sending frontend had soaked, leaving the boolean overload as the sole
-- (token-gated in-body) signature.
GRANT EXECUTE ON FUNCTION award_attempt(text, uuid, boolean, boolean, boolean, uuid)
  TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION award_manager_bonus(text, uuid, uuid)
  TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION release_buzz_lock(text, uuid)
  TO anon, authenticated, service_role;

-- Read-only, no token (migrations 052 / 053): the create page's mix warnings and
-- the game-scoped song lookups. Each migration REVOKEs EXECUTE FROM PUBLIC
-- first, then grants it explicitly.
GRANT EXECUTE ON FUNCTION song_pool_counts()          TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION game_setlist(text)          TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION round_song(text, uuid)      TO anon, authenticated, service_role;

-- Token-gated, read-only (mig 060): a custom game's pool counts for the host.
REVOKE EXECUTE ON FUNCTION game_pool_summary(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION game_pool_summary(text, uuid) TO anon, authenticated, service_role;

-- Read-only, no token (mig 062): the Pick artists tab's names and ready sign.
REVOKE EXECUTE ON FUNCTION list_pickable_artists()   FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION artist_pick_status(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_pickable_artists()   TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION artist_pick_status(text[]) TO anon, authenticated, service_role;

-- Backend-only RPCs: the creating migrations REVOKE FROM PUBLIC; migration 020
-- additionally revokes the direct anon/authenticated grants that hosted
-- Supabase adds, and re-asserts the grant for service_role.
--   start_round, end_round, award_bonus, end_game, cleanup_expired_games,
--   archive_game (mig 033, internal snapshot helper),
--   set_song_availability (mig 045, dead-video verdict writer -- anon EXECUTE
--   would let anyone bury the whole catalog, so its own migration applies the
--   same REVOKE-from-anon/authenticated + GRANT-to-service_role pattern),
--   pick_next_pool_song and save_game_setlist (mig 060, the custom-game picker
--   and pool writer; no token argument, same pattern in their own migration),
--   record_song_demand (mig 061, the demand-queue writer; same pattern),
--   artist_game_rule, pickable_credits and save_game_artists (mig 062, the
--   ready rule, the credit splitter that returns song ids, and the artist-game
--   pool writer; same pattern in their own migration)
```

## 3. Realtime Subscriptions

Supabase Realtime respects RLS for `postgres_changes` events. An anon subscriber receives an event only if their RLS policies would have allowed them to SELECT the row.

For Sound Clash, `anon` can SELECT any game row → anon receives every game's events globally. **This is fine** because:
- Filters at subscription time (`filter: 'game_code=eq.XXXXXX'`) ensure clients only get events for their game.
- Events contain no sensitive data (just team names and scores).

If we ever add per-user scoping, RLS policies become more restrictive and Realtime auto-respects them.

Migration 059 adds token-gated overloads for verdicts and Continue. The public game row carries `buzz_attempt_id` for freshness checks. Every overload still validates the private manager token before changing state. Apply the migration before deploying the console that sends the new argument.

**Publication membership.** Only the three tables the frontend actually subscribes to — `active_games`, `game_teams`, `game_rounds` — are in the `supabase_realtime` publication. These tables are deliberately **out** of it, each group for its own reason. `game_secrets` (mig 034) and `team_secrets` (mig 046) are secrets: fanning them out would defeat the whole point of splitting them off `active_games` / `game_teams`. `game_round_attempts` (mig 037) is an analytics log with no subscriber, so publishing it only burned Realtime quota (a full row WAL-decoded and broadcast on every scored buzz, for nobody). The custom setlist pool tables `game_setlists` / `game_song_pool` (mig 060) hold a custom game's answers, which players must never receive. The operator-only `artist_aliases` / `song_demand` (mig 061) are private catalog data and the maintainer's demand queue: no client reads them, so nothing may subscribe to them. `artist_whole_names` (mig 062) is private catalog data too and stays out for the same reason. A future streaks feature would re-add `game_round_attempts` to the publication as part of that work.

**Buzz Broadcast.** The app joins the private `buzz:{game_code}` topic with its anonymous key. Migration 058 grants `anon` Broadcast read access for topics whose game exists, matching the existing game-code access model. The payload is an explicit projection of public game fields. A restrictive INSERT policy blocks `anon` and `authenticated` writes to that namespace, even if another permissive policy is added. The security-definer trigger publishes the committed winner and is unavailable as a browser RPC. Public and private Broadcast topics are isolated by Realtime.

**Song loading Broadcast (public, untrusted by design).** The host console sends `song_loading` / `song_playing` `{ round_number }` on the public `game:{game_code}` channel (`realtime-design.md` §5, `api-contracts.md` §4.3a). A public channel has no Broadcast authorization, so any client that knows the game code can send these events too, or send nothing. That is accepted: nothing trusts them. The worst a forged or missing event can do is show "Song loading…" on the phones and the Display too early or too late, for at most 12 s after a `song_loading`, and only for the round number on screen. The message never blocks a buzz, and no score, lock or round depends on it. Receivers drop any frame whose `round_number` is not a whole number from 1 to 10,000, and render it as fixed text, never as markup.

## 4. Threat Model

| Threat | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **Service-role key leak** (e.g., committed to git) | Medium | Critical (full DB access) | Pre-commit hook scanning for `eyJ` JWTs; GitHub secret scanning; Sentry leak detection |
| **Anon key abuse** | Low | Low | Anon can only SELECT + buzz; no privileged operations |
| **Game-code enumeration** | Medium | Low (just join a stranger's game) | Accepted; can mitigate by lengthening code to 8 chars (~10^12 combos) |
| **DoS via game-creation spam** | Medium | Medium (storage growth, FastAPI exhausted) | Rate limit `POST /games` to 10/min/IP at FastAPI; Cloudflare DDoS protection upstream |
| **DoS via team-join spam** | Medium | Low (UNIQUE constraint catches dupes) | Rate limit `POST /games/.../teams` to 30/min/IP |
| **DoS via buzz spam** | Low | Low (Postgres handles concurrency) | Postgres MVCC; no app-level rate limit needed |
| **Forged song_loading / song_playing broadcast** (public `game:` channel) | Low | Very low (the "Song loading…" hint shows early or late, at most 12 s) | Nothing trusts it: never a gate on buzzing or scoring; payload validated; fail-open timer (§3) |
| **Cross-site request forgery (CSRF)** | Low | Low | No cookies; admin auth is a header (not auto-sent by browser); SameSite N/A |
| **XSS / display-spoofing via team name** | Low | Medium (admin views injected names) | React auto-escapes; never use `dangerouslySetInnerHTML` for user-supplied content; CSP header; team names sanitized of control/bidi/zero-width chars on join (T5.2, see §8) |
| **Realtime quota exhaustion** | Medium | Medium (game-day outage) | Alert at 75% utilization; document max-concurrent-games limit |
| **Admin password brute force** | Low | High (catalog write access) | 16+ char strong password; rate limit `/admin/*` to 100/min/IP |
| **Manager-token guess for someone else's game** | Very low | Medium (could control a stranger's game) | 128-bit uuid → 2^128 search space; rate-limit on `/games/*` is 100/min/IP per endpoint; tokens auto-expire after 4h with the game row |
| **Rejoin-token guess to hijack a team** (issue #183) | Very low | Low (take over a team's score in a stranger's game) | 128-bit uuid → 2^128 search space; disclosed only to the authenticated host, never to players / Realtime; `POST /games/*/rejoin` rate-limited 30/min/IP; tokens auto-expire after 4h with the team. The name-based reclaim, which let anyone take a team by typing its name, was removed on 2026-10-04, so this token is the only cross-device way into an existing team |
| **YouTube ID injection** (admin endpoint) | Low | Low | Validate as 11-char alphanumeric+`-_`; reject others |
| **SQL injection** | Low | Critical | Use parameterized queries everywhere (`supabase-py` does this); functions use prepared parameters |

### Accepted design tradeoffs (decided per §05, documented — not mitigated)

Several design tradeoffs were surfaced by the security review and **consciously accepted** rather than fixed, because the fix costs more than the risk for a casual, in-the-room party game. They are recorded here so "we didn't think of it" can never be confused with "we decided it was fine."

**Buzzing is unauthenticated by design (D-4).** Teams hold no per-team secret. Any client that knows the 6-char game code can call `buzz_in` for any `team_id` in that game (every `game_teams` row is anon-readable by design — see §2), and anyone can join with a name that matches an existing team. So a client *could* buzz as the wrong team, or an outsider who has the code *could* grief-buzz. This is deliberate:
- **The host is the integrity check.** The buzzing team's name shows on the manager console *and* the shared display in real time. A wrong or malicious buzz is visible and correctable in the moment — the host uses **Continue round** to re-open the lock, or **Wrong** to deduct — exactly as they would for any human dispute at the table.
- **The threat requires physical/social proximity.** To abuse it you must already know the code, which in practice means you're in the room (the code is shown on the projector). Grief-buzzing a stranger's game you have no way to reach is not a realistic path.
- **The fix is disproportionate.** Per-team tokens would mean minting, storing, and threading a secret per player device through the join → redirect flow (and recovering it on refresh), plus a matching RLS/RPC change, for a threat the host already neutralizes socially. Not worth it for MVP. (If bot abuse ever appears, the lighter first steps are the §13 CAPTCHA-on-join and a longer game code, not per-team auth.)

**Cross-game buzzing is NOT accepted — it is closed at the source (mig 041).** D-4 above accepts that a client can buzz as any team *within the same game* (the host is the integrity check). It does **not** extend to planting a team from a *different* game into a game's buzz lock. Before mig 041, `buzz_in` set `active_games.buzzed_team_id = p_team_id` gated only by the FK to `game_teams.id`, which any team from any game satisfies; `award_attempt` then credits/debits whoever holds the lock with no `game_code` filter, so a caller could tamper with a foreign game's team score. Migration 041 adds an `EXISTS (SELECT 1 FROM game_teams WHERE id = p_team_id AND game_code = p_game_code)` predicate to the buzz claim, so a non-member team can never win the lock — the same defense `award_bonus` already carries via its `team_not_in_game` guard (mig 014). The buzz-race property (single atomic conditional UPDATE) is unchanged.

**Same-name reclaim removed (2026-10-04).** Phase 5 T5.7 (F-P2-1) made `POST /games/{code}/teams` return an existing team when the name matched, so a reconnecting player could resume by typing their name. In game XSU8WK (2026-10-02) a second team typed a name that was already playing and was silently put on the first team's row, two teams sharing one score. A taken name is now a `conflict` (409), compared ignoring case and spacing, and joining never returns an existing row. Resuming a team goes through the same browser's stored identity or the host-only rejoin token below. This also closes the old "take a team by guessing its name" path; the rest of the D-4 posture (no per-team buzz auth, the host is the integrity check) is unchanged.

**Host-only rejoin token is the cross-device rescue (issue #183).** The per-team `rejoin_token` in `team_secrets` (mig 046, §1–§2) is how a team on a new device gets back in: the host reveals the token to exactly one team via the manager-token-gated `GET /games/{code}/teams/{id}/rejoin-token`, holds up a `…/join/<code>#rt=<token>` QR, and the player's device rejoins via `POST /games/{code}/rejoin`. Because the token is a 128-bit uuid disclosed only to the host (never to players, never over Realtime), it is not guessable the way a team *name* is. It shipped alongside the name-based reclaim; since that was removed (above), it is the only cross-device path, and the D-4 posture is unchanged (the host remains the integrity check). There is deliberately **no** rejoin QR on the player screen and **no** per-team SECURITY DEFINER RPC — the whole flow is host-driven and served by cold-start-tolerant FastAPI endpoints off the buzzer hot path.

**Pre-reveal "answer" is readable before the host reveals it (D-2).** A `game_rounds` row references the currently-playing song, and its metadata (title, artist) is readable for that game's code (only through `round_song` / `game_setlist` since migration 054 closed the `songs` table to anon; directly from `songs` before that), so a determined player could open devtools mid-round, read the round's song id, and look up the title/artist a few seconds before the host reveals it. Accepted, not redesigned, because:
- **The clip is audibly playing to the entire room.** The "answer" to *name that tune* is literally being broadcast — it is not a secret the DB is leaking, it's the game. Reading it in devtools beats listening by seconds, if at all.
- **The cheat is narrow and self-defeating.** It requires devtools open mid-round at a party where you're supposed to be listening; it wins a casual trivia point at the cost of playing the game.
- **Hiding it would tax the hot path.** The clients that render the player and the reveal legitimately need the round's song reference; withholding it would force a per-round server-gated reveal round-trip (latency + complexity) for negligible benefit. Documented per D-2.

**The artist list and a coarse ready level are public (Pick artists, mig 062 — accepted).** `list_pickable_artists` gives any caller every catalog artist's name, kind and other spellings, and `artist_pick_status` tells any caller whether a choice of up to 200 artists is ready, with a coarse level from 0 to `levels`. Accepted, with no rate limit or noise, because the host needs both before a game exists, and neither answer holds a song, a song count or anything that plays: a caller learns which artists are in the catalog (as `POST /setlists/check` already tells, one name at a time) and a few coarse steps toward the ready rule, not the songs. A caller who tries many choices can still work out rough song counts from `ready` and the levels; that is accepted too, because the hidden counts are about what the host sees (host-music-choices §9). The order of the list (most songs first) is a rank, not a count.

**Durable game history is retained indefinitely (T5.4 — accepted).** The `game_history` / `game_history_teams` / `game_history_songs` archive (mig 033) snapshots every game that played ≥1 round and is **never pruned**, so team names persist far beyond the 4h TTL of the live tables. Retention was reviewed and **accepted as-is** — no retention sweep, no anonymization job — because:
- **The stored strings are pseudonyms, not PII.** Team names are free-text party handles chosen per game (see §9); no accounts, emails, or real identities are collected, so there is no personal data with a basis to expire.
- **The archive is operator-only.** RLS is enabled with no anon policy and the base grants are revoked from `anon`/`authenticated` (mig 033), so the history is reachable only via the service-role key in the Supabase SQL editor — never by players or the anon web client.
- **Volume is negligible.** One parent row per game that played a round, plus a handful of child rows; the table grows slowly and is an audit/analytics convenience, so unbounded growth is not a practical concern.
If the privacy posture ever changes (e.g. names become linkable to real identities), the lighter first step is a `pg_cron` sweep that nulls `game_history_teams.name` past a retention window — mirroring `cleanup_expired_games` — rather than deleting the whole record.

## 5. Secret Inventory

What secrets exist, where they live, who sees them:

| Secret | Storage | Visible to |
|---|---|---|
| `SUPABASE_ANON_KEY`, `SUPABASE_URL` | Frontend bundle, GitHub secrets, Render env, Cloudflare Pages env | Everyone (intentional) |
| `SUPABASE_SERVICE_ROLE_KEY` | GitHub secrets, Render env | Server-only |
| `ADMIN_PASSWORD` | GitHub secrets, Render env | Server + the catalog operator (gates `/admin/songs/*` only) |
| `manager_token` (per game) | `game_secrets.manager_token` (uuid, anon-invisible; mig 034); host's `localStorage` | Whoever holds the host browser session for that game |
| `rejoin_token` (per team) | `team_secrets.rejoin_token` (uuid, anon-invisible; mig 046) | The authenticated host (via the manager-token-gated reveal endpoint) and whoever the host shares the rejoin QR with; never players by default |
| `RENDER_DEPLOY_HOOK` | GitHub secrets | CI only |
| `CF_API_TOKEN` | GitHub secrets | CI only |
| Postgres direct connection string | Supabase dashboard, **never** in repo | Operator only (rare use) |
| Sentry DSN (frontend) | Public; rate-limit by Sentry side | Everyone |
| Sentry DSN (backend) | Render env | Server only |

Rotation procedures: see `runbook.md` §3.

## 6. Rate Limiting

FastAPI uses `slowapi` (in-memory, per-instance; fine for single Render instance):

```python
from slowapi import Limiter

limiter = Limiter(key_func=client_ip)  # see below — NOT get_remote_address

@router.post("/games")
@limiter.limit("10/minute")
async def create_game(...):
    ...
```

**Keying on the real client IP (F-P2-5).** The default `get_remote_address` returns `request.client.host`, which behind Render's proxy is the *proxy* IP — so every client would collapse into one shared bucket (a busy party could trip a per-IP limit on legitimate joins, and an abuser would be indistinguishable from the crowd). Instead `client_ip` (`app/middleware/rate_limit.py`) keys on **`CF-Connecting-IP`** — Render fronts services with Cloudflare, which sets that header to the true client IP and **overwrites** any client-supplied value, so it cannot be forged. It falls back to the **rightmost** `X-Forwarded-For` hop (the one the nearest trusted proxy appended — the leftmost is client-spoofable because Render only *appends* to XFF) and finally the socket peer for local/dev. Caveat: this trusts the edge; a request that reached the origin *bypassing* Cloudflare could set these headers freely — closing that path is the job of the T5.6 Cloudflare/WAF edge (origin locked to edge-only).

| Endpoint | Limit | Reason |
|---|---|---|
| `POST /games` | 10/min/IP | Prevent game-code spam |
| `POST /games/*/teams` | 30/min/IP | Prevent team-spam DoS |
| `POST /admin/songs/bulk-import` | 5/min/IP | Heavy CSV processing |
| All `/admin/*` | 100/min/IP | Conservative cap on admin endpoints |
| `GET /health` | unlimited | Used by keepalive |
| `GET /genres` | unlimited | Cached, cheap |

`buzz_in` (PostgREST RPC) is NOT rate-limited; Postgres handles concurrency safely. If abuse is observed, add Postgres-level rate limit via `pg_throttle` extension.

## 7. CSP and HTTP Headers

Frontend served by Cloudflare Pages. Configure via `frontend/public/_headers`:

```
/*
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Content-Security-Policy: default-src 'self'; script-src 'self' https://www.youtube.com https://s.ytimg.com https://static.cloudflareinsights.com 'unsafe-inline'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data: https://i.ytimg.com; frame-src https://www.youtube.com https://www.youtube-nocookie.com; connect-src 'self' https://*.supabase.co wss://*.supabase.co https://api.soundclash.org https://*.ingest.sentry.io https://*.ingest.de.sentry.io https://*.grafana.net

# content-hashed build output: cache forever, never revalidate
/assets/*
  Cache-Control: public, max-age=31536000, immutable

# un-hashed static (each of /icons/*, /og-image.jpg, /manifest.webmanifest
# is its own block): cache a day
/icons/*
  Cache-Control: public, max-age=86400
```

Notes:
- `'unsafe-inline'` for scripts is needed by Vite's runtime + YouTube IFrame Player. Tighten in a future hardening pass with hashes.
- `style-src-attr 'unsafe-inline'` lets the HTML that the build prerenders for the content pages carry `style="..."` attributes (Home's card stagger `--i`, inline SVG styles). React normally sets styles from script, which CSP does not police, so this never mattered before the HTML was prerendered (see [`seo.md`](seo.md)). It covers attributes only: `style-src 'self'` still refuses inline `<style>` elements, exactly as `default-src 'self'` did. Browsers without `style-src-attr` (Safari before 15.4) fall back to `style-src` and drop the attributes until React renders the page.
- `frame-src` lists both `https://www.youtube.com` and `https://www.youtube-nocookie.com`. The IFrame Player runs in privacy-enhanced mode (`host: "https://www.youtube-nocookie.com"`) to suppress the doubleclick conversion-tracking pixels; the `youtube.com` entry remains because the IFrame API JS itself still loads from there. Home's click-to-play how-to-play video uses the same two entries: its poster is a YouTube thumbnail (`img-src https://i.ytimg.com`), and the tap swaps in a plain `youtube-nocookie.com/embed/` iframe (`frame-src`), with no IFrame API script.
- `connect-src` allows Supabase (REST + Realtime), backend API, Sentry ingest (both `*.ingest.sentry.io` and the EU `*.ingest.de.sentry.io` region), and Grafana Faro (`*.grafana.net`).
- **Cloudflare Web Analytics:** since the zone moved to Cloudflare (2026-09-25), Cloudflare injects its analytics beacon (`<script src="https://static.cloudflareinsights.com/beacon.min.js…" integrity=…>`) into every HTML page served on `www.soundclash.org`, so the beacon's script host is in `script-src` (host-only: the injected URL carries a version path, `/beacon.min.js/v…`, which a path-specific source would not match). Its reports go to the site's own `/cdn-cgi/rum`, already covered by `connect-src 'self'` (Cloudflare's documented requirement for automatic injection). Without the `script-src` entry every page logged a CSP violation. Cloudflare states it uses no cookies or localStorage and does not fingerprint visitors; the beacon loads asynchronously and is not in the buzzer path. It is not injected on `*.pages.dev` previews. To drop it, turn off Web Analytics for the zone in the Cloudflare dashboard and remove the `script-src` entry here.
- **Caching:** content-hashed `/assets/*` are served `immutable` (a fresh hash on every change makes revalidation pointless, so the browser never re-checks them); the un-hashed static assets (`/icons/*`, `/og-image.jpg`, `/manifest.webmanifest`) get `max-age=86400`; and `index.html`, every SPA route, and `sw.js` are deliberately left on the platform default (`max-age=0, must-revalidate`) so a new deploy is always picked up and never served stale over a live game.
- **Resource hints:** `index.html` `preconnect`s the Supabase project host and `api.soundclash.org` (both `crossorigin`, since supabase-js and the REST wrapper use CORS) plus the YouTube origins (`www.youtube.com`, `www.youtube-nocookie.com`, non-`crossorigin`), warming DNS+TLS before the join hydrate / buzz RPC / first song.
- **Search:** per-game and admin paths (`/team/*`, `/manager/game/*`, `/admin/*`, `/join/*`, `/display/*`) and the `/spa-shell` they are served from get `X-Robots-Tag: noindex, nofollow`, and the `sound-clash.pages.dev` alias gets `X-Robots-Tag: noindex`. See [`seo.md`](seo.md).

Backend (FastAPI) sets:
- `Strict-Transport-Security: max-age=31536000; includeSubDomains` (Render terminates TLS; HSTS still useful)
- `X-Content-Type-Options: nosniff`
- `X-Robots-Tag: noindex` (keeps the API and its `/docs` page out of search)

## 8. Input Validation

All API inputs validated with Pydantic (FastAPI auto-validates request bodies):

```python
class CreateGameRequest(BaseModel):
    # Exactly one song source (a model_validator refuses both or neither):
    # genres, or the host's pasted list (text read and capped at 20,000
    # characters / 300 song lines by parse_setlist_text, not by the model).
    selected_genres: list[UUID] = []
    selected_decades: list[Decade] = []
    setlist: SetlistInput | None = None

class JoinTeamRequest(BaseModel):
    # TeamName = strip_whitespace + 1–30 chars, plus a BeforeValidator that
    # strips control / bidirectional-override / zero-width characters (T5.2).
    name: TeamName
```

YouTube ID validation: `re.match(r'^[A-Za-z0-9_-]{11}$', youtube_id)`.

Game code validation: `re.match(r'^[A-Z2-9]{6}$', game_code)` (excludes ambiguous chars).

Reject anything that doesn't fit. Don't try to "fix" invalid input.

**Team-name sanitization (T5.2 — the one narrow exception to "don't fix").** A team name renders on the projector and persists durably in `game_history` (unlike the 4h-ephemeral tables), so the `TeamName` type runs a `BeforeValidator` that strips C0/C1 control chars, line/paragraph separators, zero-width / word-joiner chars, and the explicit bidirectional override/isolate marks (U+202A–U+202E, U+2066–U+2069) that can scramble the display. Hebrew (and any RTL script) renders correctly via the Unicode bidi algorithm **without** these marks, so stripping them never harms a legitimate name; ZWJ (U+200D) and ZWNJ (U+200C) are deliberately **kept** so compound emoji survive. The strip runs *before* the length check, so a name that is nothing but stripped characters collapses to `""` and is still **rejected** by `min_length=1` — genuinely-invalid input (blank, over-length) is rejected, not fixed.

## 9. Logging & Sensitive Data

- **Never log secrets**. Add a logging filter that scrubs `SUPABASE_SERVICE_ROLE_KEY`, `ADMIN_PASSWORD` from log messages.
- **Never log admin passwords from request headers**. The middleware reads the header, validates, then drops it from the request context.
- **Game codes ARE logged** (low sensitivity; expires in 4h anyway).
- **Team names ARE logged** (entered by users; non-PII assumption).
- **A host's pasted song list is NOT logged.** When `POST /games` with a list cannot record the missing lines in `song_demand`, the warning carries the game code and the error's SQLSTATE and message only.
- Sentry `beforeSend` hook scrubs known sensitive fields.

## 10. Auth Failure Modes

| Scenario | Behaviour |
|---|---|
| `X-Admin-Password` header missing or wrong (`/admin/songs/*`) | 401 Unauthorized, generic message ("admin authentication required"): do NOT distinguish missing from wrong |
| `X-Manager-Token` missing or wrong (`/games/{code}/*`) | 401 Unauthorized, generic message ("manager token required") |
| `/games/{code}/*` against a non-existent game | 404; the dependency runs the lookup before the auth check, so a non-host gets the same 404 a real host would |
| `/games/{code}/*` against an already-ended game | 410 Gone; short-circuited before the route body |
| Anon key omitted on Supabase RPC | PostgREST 401 |
| Service-role key omitted on FastAPI internal call | Should never happen; code path bug; alert via Sentry |

The auth middleware uses constant-time comparison (`secrets.compare_digest`) to prevent timing attacks on the admin password.

## 11. Dependency Security

- Dependabot enabled on the repo for `pip` and `npm`.
- Auto-merge low-severity patch updates.
- Manual review for major version bumps.
- Quarterly: review `pip-audit` and `npm audit` reports.

## 12. What This Doc Doesn't Cover

- **GDPR / privacy regulations**: there is no PII collected (team names are user-chosen pseudonyms), no cookies (sessionStorage only), no third-party tracking. A privacy notice on the site explains this. Not covered here.
- **Terms of Service**: out of scope.
- **Penetration testing**: not budgeted; rely on the small attack surface and dependency hygiene.
- **Audit logging**: not implemented; game data is ephemeral so post-hoc audit is futile. Sentry provides incidental error trail.
- **Bug bounty**: not in scope at MVP.

## 13. Future Hardening

Listed for awareness, not in MVP:

- Replace admin password with Supabase Auth for the catalog operator (manager-token flow needs no change)
- Issue per-game JWT to teams on join → tighten RLS to per-game scope
- Tighten CSP (remove `'unsafe-inline'`, use script hashes)
- Add `pg_throttle` for RPC-level rate limiting
- Add CAPTCHA on team-join if bot abuse appears
- Lengthen game code to 8 chars if enumeration becomes a real concern
