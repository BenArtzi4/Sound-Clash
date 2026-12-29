# Sound Clash: Postgres RPC Functions

The Postgres functions that hold the system's logic, one section each (most are PL/pgSQL; the song pickers and a few read-only lookups are plain SQL). Each is callable as a Postgres function; the browser-callable ones are exposed via Supabase PostgREST RPC, and the internal-only and service-role-only ones are revoked from `anon` (see each section's Callers). Together they encode every state-changing operation in the game.

Functions live in `db/migrations/005_rpc_functions.sql` (the original five), `db/migrations/014_scoring_revamp.sql` (added `award_bonus`, retired `source/timeout` shape of the old award function), `db/migrations/016_multi_buzz_rounds.sql` (replaced the one-shot `award_points` with multi-buzz `award_attempt` + `end_round`), `db/migrations/018_split_attempt_release.sql` (split scoring from buzz-lock release: added `release_buzz_lock` and scoped `award_attempt`'s lock-clear to the wrong-buzz path), `db/migrations/019_refresh_locked_at_on_correct.sql` (`award_attempt` refreshes `locked_at` on a correct attempt so the floor-holding team's answer countdown restarts for the remaining token), `db/migrations/035_buzz_in_drop_round_update.sql` (dropped the now-dead `game_rounds.buzzed_team_id` mirror-write from `buzz_in` to halve buzz-path Realtime fan-out), `db/migrations/036_award_attempt_collapse_writes.sql` (collapsed `award_attempt`'s per-round writes into one combined `UPDATE … RETURNING`), `db/migrations/039_extend_game.sql` (added `extend_game`, the token-gated TTL bump behind the manager console's expiry warning banner), `db/migrations/043_award_attempt_boolean_overload.sql` (T7.1: added a boolean overload of `award_attempt` that derives the point magnitudes server-side, alongside the integer one), `db/migrations/044_drop_award_attempt_integer_overload.sql` (dropped the integer overload once the boolean-sending frontend had soaked, leaving the boolean signature as the sole `award_attempt` overload), and `db/migrations/046_team_secrets.sql` (added the `create_team_secret` trigger function that provisions a per-team `rejoin_token` for host-only team reconnect — issue #183; team rejoin itself is a FastAPI endpoint, not an anon RPC). `db/migrations/052_song_pool_counts.sql` added `song_pool_counts`, a read-only SQL function behind the create page's empty-mix and small-mix warnings (§3f). `db/migrations/053_catalogue_rpcs.sql` added `game_setlist` (§3g) and `round_song` (§3h), the game-scoped song lookups the browser uses instead of reading the `songs` table, and made `song_pool_counts` `SECURITY DEFINER`. `db/migrations/060_game_song_pool.sql` added the custom-setlist functions `save_game_setlist` (§3i), `pick_next_pool_song` (§3j) and `game_pool_summary` (§3k), and the custom-game branch in `select_next_song` (§3c) and `peek_next_song` (§3d). `db/migrations/061_setlist_support_tables.sql` added `record_song_demand` (§3l), the writer of the durable `song_demand` queue. `db/migrations/062_pick_artists.sql` added the Pick artists functions `artist_game_rule` (§3m), `pickable_credits` (§3n), `list_pickable_artists` (§3o), `artist_pick_status` (§3p) and `save_game_artists` (§3q).

## 0. Conventions

- All functions use `SECURITY DEFINER` so they run with the table-owner's privileges (allowing them to bypass RLS for their own writes and for the reads anon can't make itself). `song_pool_counts` (§3f) ran as its caller until migration 053 made it `SECURITY DEFINER` too. Anon callers can only invoke functions that have been explicitly `GRANT EXECUTE ... TO anon`'d.
- Functions are idempotent where the data model allows (see per-function notes).
- Error returns use Postgres exception codes: `P0001` for application errors, `P0002` for "no_data_found".
- Functions are named with `snake_case`. Parameter names prefixed with `p_`.
- Return types are explicit `TABLE(...)` for multi-column results; void for fire-and-forget ops.

## 1. `buzz_in`: atomic buzzer claim

The hot path. Called by browsers via PostgREST. <100ms RTT.

```sql
-- Round-bound overload added in migration 064.
CREATE OR REPLACE FUNCTION buzz_in(
  p_game_code char(6),
  p_team_id   uuid,
  p_round_id  uuid
)
RETURNS TABLE(locked boolean, locked_team_id uuid, locked_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_locked_at timestamptz;
BEGIN
  -- Atomic conditional UPDATE on active_games. Only the first concurrent caller
  -- to satisfy buzzed_team_id IS NULL wins. RETURNING captures the resulting
  -- locked_at for the function's return value. The EXISTS predicate scopes the
  -- claim to a team that is a member of this game.
  UPDATE active_games ag
     SET buzzed_team_id = p_team_id,
         locked_at      = now()
   WHERE ag.game_code = p_game_code
     AND ag.status = 'playing'
     AND ag.current_round_id = p_round_id
     AND ag.buzzed_team_id IS NULL
     AND EXISTS (
       SELECT 1 FROM game_teams gt
        WHERE gt.id = p_team_id AND gt.game_code = p_game_code
     )
  RETURNING ag.locked_at INTO v_locked_at;

  IF FOUND THEN
    RETURN QUERY SELECT true, p_team_id, v_locked_at;
  ELSE
    -- Report the winner only for the requested round.
    RETURN QUERY
    SELECT false,
           CASE WHEN ag.current_round_id = p_round_id THEN ag.buzzed_team_id END,
           CASE WHEN ag.current_round_id = p_round_id THEN ag.locked_at END
      FROM active_games ag
     WHERE ag.game_code = p_game_code;
  END IF;
END $$;

REVOKE ALL ON FUNCTION buzz_in(char, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION buzz_in(char, uuid, uuid) TO anon, authenticated, service_role;
```

The authoritative lock lives on `active_games` (`buzzed_team_id` + `locked_at`). Migration 058 increments `buzz_revision` on each game-row update and enqueues a private Broadcast in the winning transaction when an open round acquires a lock. The same write still produces the Postgres Changes event and the RPC response. If Broadcast fails, the write and response still complete. `game_rounds.buzzed_team_id` is a vestigial nullable column, no longer written by any function (see `data-model.md §4`).

A `p_team_id` that isn't a member of `p_game_code` (i.e. a team from another game) can **never** win the lock: the `EXISTS` membership predicate (mig 041) fails the UPDATE, so the call falls through to the "already locked / not playable" return path. This closes a cross-game score-write vector — see `security-rls.md §4`.

### Race correctness

Postgres rechecks both the open lock and the round UUID after a wait on the game row. Only one team wins on the same round, and a queued press cannot take the next round's lock. See [transaction isolation](https://www.postgresql.org/docs/current/transaction-iso.html) and `realtime-design.md` §4.

### Error semantics

| Caller's input | Function returns |
|---|---|
| Valid call, lock available | `(locked=true, locked_team_id=<their id>, locked_at=<now>)` |
| Valid call, lock already held | `(locked=false, locked_team_id=<other team>, locked_at=<earlier>)` |
| `p_round_id` is stale or NULL | `(locked=false, locked_team_id=null, locked_at=null)` for an existing game. |
| `p_team_id` isn't a member of `p_game_code` (nonexistent, or belongs to another game) | UPDATE matches 0 rows (the `EXISTS` membership predicate fails; mig 041). The response includes lock information only when the round matches. **Caller is still responsible** for sending its own team id (frontend reads from its localStorage). |
| `p_game_code` doesn't exist | UPDATE matches 0 rows; SELECT returns 0 rows; PostgREST returns `[]`. Frontend treats as no-op. |
| Game in `waiting` or `ended` state | Same as "no match"; returns `(locked=false, ...)` if game exists. |

The function does not raise exceptions. All outcomes are encoded in the return value. This keeps the hot path fast (no exception overhead) and the client logic simple.

### Callers

- The browser team page calls `supabase.rpc('buzz_in', { p_game_code, p_team_id, p_round_id })` with the displayed round UUID at tap time.
- Phase 3 stress test: `tests/db/test_buzz_in_race.py`.

### Rollout

1. Apply migrations 064 and 065 in order before merging the frontend change. A push to main releases the frontend automatically. Migration 064 requests a schema-cache reload. [PostgREST schema cache](https://docs.postgrest.org/en/stable/references/schema_cache.html)
2. Verify that PostgREST resolves both named argument sets as anon before releasing the frontend. Both overloads support rollback to the previous frontend.
3. Keep the two-argument overload for already-open tabs. Those tabs retain their existing behavior until they reload. Retire the compatibility overload in a later migration once old callers have drained.

### Testing

`tests/db/test_buzz_in_edge_cases.py` waits for an old-round claim to block on a round advance and checks that it returns no winner after the advance commits. The 100-run stress gate exercises the three-argument overload with ten contenders and checks that exactly one wins and all nine losers see the same winner.

## 2. `start_round`: manager advances to next song

Called only from inside `select_next_song` (§3c) — there is no longer a
direct caller. The function stays service-role-only and is not exposed to
anon; `select_next_song` invokes it under SECURITY DEFINER privileges.
Historically called by FastAPI's `POST /games/{code}/select-song`, which
was retired in the dead-code cleanup once the direct-RPC path stabilised.

```sql
CREATE OR REPLACE FUNCTION start_round(
  p_game_code char(6),
  p_song_id   uuid
)
RETURNS uuid  -- new round id
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_round_id  uuid;
  v_round_num integer;
  v_status    text;
BEGIN
  -- Verify game state
  SELECT status, round_number + 1 INTO v_status, v_round_num
    FROM active_games WHERE game_code = p_game_code;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'game_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF v_status = 'ended' THEN
    RAISE EXCEPTION 'game_already_ended' USING ERRCODE = 'P0001';
  END IF;

  -- Insert new round row
  INSERT INTO game_rounds (game_code, round_number, song_id)
  VALUES (p_game_code, v_round_num, p_song_id)
  RETURNING id INTO v_round_id;

  -- Update game state: clear buzz, advance round number, set current song/round
  UPDATE active_games
     SET status           = 'playing',
         round_number     = v_round_num,
         current_song_id  = p_song_id,
         current_round_id = v_round_id,
         buzzed_team_id   = NULL,
         locked_at        = NULL
   WHERE game_code = p_game_code;

  RETURN v_round_id;
END $$;

REVOKE ALL ON FUNCTION start_round(char, uuid) FROM PUBLIC;
-- No GRANT to anon; only service_role calls this.
```

### Error semantics

| Failure | Exception |
|---|---|
| Game doesn't exist | `P0002 game_not_found` |
| Game already ended | `P0001 game_already_ended` |
| Song doesn't exist (orphan FK) | Postgres FK violation |

The FastAPI router translates these into HTTP responses (404, 409).

### Idempotency

Not idempotent. Each call increments `round_number` and creates a new row. Callers must not retry blindly on network error.

### Callers

- `select_next_song` (§3c) invokes `start_round` internally; that's the only caller in the running system.

## 3. `award_attempt`: manager scores one buzz (multi-buzz model)

Called **direct from the manager browser** via Supabase PostgREST RPC (as of migration 021). Replaces the old FastAPI `POST /games/{code}/attempt` endpoint; removing the Render hop drops manager-action latency from ~400-600ms to ~150ms. The function takes the per-game `manager_token` as a named argument and validates it before any side effect, so anon EXECUTE is safe here the same way it is for `buzz_in`. Replaces the older `award_points` (migration 016). `award_attempt` does **not** close the round — a round can accept many `award_attempt` calls (one per buzz) until the manager calls `end_round` (or `start_round` for the next song defensively closes it).

```sql
CREATE OR REPLACE FUNCTION award_attempt(
  p_game_code      text,
  p_round_id       uuid,
  p_correct_title  boolean,            -- claim the TITLE token (+10, derived server-side)
  p_correct_artist boolean,            -- claim the ARTIST token (+5, derived server-side)
  p_wrong          boolean,            -- wrong buzz (−3, derived server-side; free-guess may waive it)
  p_manager_token  uuid,
  p_buzz_attempt_id integer             -- ID from the game row observed by the host
)
RETURNS TABLE(
  team_id            uuid,
  points_delta       integer,
  team_total_score   integer,
  title_claimed_by   uuid,
  artist_claimed_by  uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public;
```

**Scoring authority is in the DB (migration 043, T7.1 / D-7).** The client sends
only booleans; the function derives the magnitudes itself (`+10 / +5 / −3`), so a
tampered browser can no longer POST an arbitrary point value. Soundtrack rounds
stay emergent — the UI sends **both** correct flags and the function sums
`10 + 5 = 15` as two independent claims (no soundtrack awareness in the DB).

> **Rollout history (dual overload → boolean-only).** Migration 043 **added**
> this boolean signature **alongside** the legacy integer one
> (`award_attempt(text, uuid, integer, integer, integer, uuid)`, mig 036, which
> took the magnitudes as client integers), so the migration could be applied to
> prod decoupled from the frontend deploy — a still-loaded old tab routed to the
> integer overload, a freshly deployed tab to the boolean one, PostgREST
> resolving by the distinct named-arg set (`p_correct_title/p_correct_artist/
> p_wrong` vs `p_title/p_artist/p_wrong_buzz`). Once the boolean-sending frontend
> (PR #218) had soaked, **migration 044** dropped the integer overload (mirrors
> mig 023), leaving the original boolean overload in place. Migration 059 adds an
> overload with a required `p_buzz_attempt_id` argument and keeps the original
> overload callable. The original overload captures the held buzz at RPC entry,
> so only clients sending the new argument protect the entire tap-to-commit window.

Token check (run before scoring and acquiring the host-action lock):
- Fetch `ended_at` from `active_games` (LEFT JOIN `game_secrets` for `manager_token`) for the code. Since migration 034 the token lives in `game_secrets`, not `active_games`. Missing game row → `P0002 game_not_found`. Ended → `P0001 game_ended`. Mismatched or NULL token → `28000 manager_token_required`.

Behavior:
- Derives the point magnitudes from the flags server-side: `p_correct_title → 10`, `p_correct_artist → 5`, `p_wrong → 3` (a NULL flag is treated as false). Nothing on the wire carries a magnitude.
- Uses the same per-game transaction lock as `select_next_song` and `release_buzz_lock`. Reads claims after acquiring it, so concurrent verdicts cannot claim the same token twice.
- Resolves the team only if the round and `buzz_attempt_id` match the live lock. A mismatch raises `P0001 stale_buzz`. After the scoring writes, the final game-row check rolls back the transaction if the game ended or the lock changed.
- `p_wrong AND (p_correct_title OR p_correct_artist)` → raises `P0001 wrong_buzz_with_correct`.
- `p_correct_title` while `title_claimed_by` is already set → raises `P0001 title_already_claimed`. Same shape for `artist_already_claimed`.
- On success: applies score delta to the buzzed team, marks `title_claimed_by` / `artist_claimed_by` if applicable, and inserts a `game_round_attempts` row.
- **Write shape** (migration 036): all per-round column changes (title/artist claim + points, `wrong_buzz_penalty`, `free_guess_active`) are committed in **one** combined `UPDATE game_rounds` computed from branch vars via `CASE` (each unchanged column keeps its value); the statement is **skipped entirely** when nothing changes (no toggles, no wrong, `free_guess_active` unchanged), so a no-op Continue emits zero `game_rounds` writes. The team-score read and the returned claim columns fold into `RETURNING` (the score UPDATE's on the scoring path, the combined UPDATE's for the claims) rather than trailing `SELECT`s. This is a pure Realtime/round-trip economy change — a Correct Song emits one `ROUND_CHANGE` instead of two — with identical scoring behavior.
- **Buzz-lock handling** (migration 018, refined by migration 019): only the wrong-buzz path clears `active_games.buzzed_team_id` and `locked_at`. A correct `title` / `artist` / `title_artist` attempt leaves `buzzed_team_id` in place — the answering team retains the floor for the other token until the manager presses Continue (`release_buzz_lock`) or Wrong, or until `start_round` defensively clears the lock for the next song — but it **refreshes `locked_at = now()`** so the clients' answer countdown restarts for the remaining token (migration 019). The no-op continue case (no toggles, no `wrong_buzz`) leaves the lock untouched. Before 018 the lock was always cleared regardless of outcome.
- **Free-guess flag** (`game_rounds.free_guess_active`, migration 017): if `p_wrong` AND `free_guess_active = true`, the penalty is waived (`points_delta = 0`); the attempt is still recorded with `outcome = 'wrong'`. After processing, the function sets `free_guess_active = true` if the outcome was correct (`title` / `artist` / `title_artist`) and `false` otherwise. So the flag is consumed by every attempt and re-armed by every correct one.

### Error semantics

| Failure | Exception |
|---|---|
| Game code unknown | `P0002 game_not_found` |
| Game already ended | `P0001 game_ended` |
| Bad / missing / NULL manager token | `28000 manager_token_required` |
| Round doesn't exist | `P0002 round_not_found` |
| Round already ended | `P0001 round_already_ended` |
| Buzz changed or was released while the verdict was pending | `P0001 stale_buzz` |
| Original overload called with no buzz currently held | `P0001 no_buzz_to_score` |
| `wrong_buzz` combined with `title` or `artist` | `P0001 wrong_buzz_with_correct` |
| Title token already claimed | `P0001 title_already_claimed` |
| Artist token already claimed | `P0001 artist_already_claimed` |

### Idempotency

A successful verdict records one attempt. A repeated claim for the same buzz is rejected as already claimed, and a repeated Wrong is rejected because the first one released the lock. Separate Song and Artist awards for the same buzz can both succeed.

### Callers

- Manager browser → Supabase PostgREST RPC (`frontend/src/hooks/useManagerActions.ts::awardAttemptDirect`).

## 3aa. `release_buzz_lock`: manager re-arms the buzzers without scoring

Added in migration 018, opened to anon callers with the manager_token check in migration 021. Called **direct from the manager browser** when the host presses Continue after a correct `award_attempt` (which leaves the lock in place).

```sql
CREATE OR REPLACE FUNCTION release_buzz_lock(
  p_game_code     text,
  p_manager_token uuid,
  p_buzz_attempt_id integer
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public;
```

Behavior:
- Validates `p_manager_token` against `game_secrets.manager_token` (LEFT JOIN from `active_games`; migration 034 moved the token off `active_games`). Same error matrix as `award_attempt`: `game_not_found` / `game_ended` / `manager_token_required`.
- Clears the lock only when the observed ID matches the current ID. A release for an earlier buzz raises `P0001 stale_buzz`.
- The original two-argument overload captures the ID at RPC entry. It still succeeds when called on a game with no held lock.

### Idempotency

Repeating a release with the same observed ID raises `stale_buzz` after the first release. A later buzz is unaffected.

### Callers

- Manager browser → Supabase PostgREST RPC (`frontend/src/hooks/useManagerActions.ts::releaseBuzzLockDirect`).

## 3b. `end_round`: closes a round (internal-only)

Called only from inside `start_round`'s defensive prior-round close, which
in turn is invoked by `select_next_song` (§3c). Not exposed to anon and no
longer reachable from any HTTP endpoint. Sets `game_rounds.ended_at` and
clears any lingering buzz lock. Idempotent; safe to call repeatedly.

```sql
CREATE OR REPLACE FUNCTION end_round(
  p_game_code text,
  p_round_id  uuid
) RETURNS timestamptz  -- ended_at value
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public;
```

Behavior:
- If round exists and is open → stamps `ended_at = now()` and returns it.
- If round exists and is already ended → returns the existing `ended_at` unchanged.
- If round doesn't exist → raises `P0002 round_not_found`.
- Always clears `active_games.buzzed_team_id` and `locked_at` for the game.

### Callers

- Defensive cleanup inside `start_round` (closes any open prior round before inserting the new one).
- Indirectly via `select_next_song`, which calls `start_round`.

## 3c. `select_next_song`: manager advances to the next round, direct from the browser

Added in migration 022. Called **direct from the manager browser** when the host presses "Next round" or the initial "Start game". Replaces the legacy two-hop flow that went `browser -> FastAPI POST /end-round -> Render -> Supabase` then `browser -> FastAPI POST /select-song -> Render -> Supabase`; collapses it to one direct RPC for ~400ms of latency savings on every round transition. The two REST endpoints it replaced were removed in the post-stabilisation dead-code cleanup.

```sql
CREATE OR REPLACE FUNCTION select_next_song(
  p_game_code      text,
  p_manager_token  uuid,
  p_song_id        uuid,    -- NULL = draw at click time; otherwise the peeked song
  p_expected_round integer -- current round, or 0 before the game starts
) RETURNS TABLE(
  round_id      uuid,
  round_number  integer,
  song_id       uuid,
  song_title    text,
  song_artist   text,
  youtube_id    text,
  start_time    integer,
  is_soundtrack boolean,
  release_year  integer   -- migration 050; NULL when unknown
) LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public;
```

Behavior:
- Token + game-state gate runs first (same shape as `award_attempt`): raises `game_not_found` / `game_ended` / `manager_token_required` before any reads of song / round state.
- The browser signature added in migration 057 serializes advances per game in the transaction. It raises `stale_round` (`P0001`) when the expected round differs from the current round.
- Then `no_genres_selected` (`22023`) if `selected_genres` is empty.
- The random path calls the shared `pick_next_song` helper (§3cc). It raises `no_more_songs` (`22023`) when the eligible pool is empty.
- **Decade filter (migration 032):** when `active_games.selected_decades` is non-empty, the helper's `eligible` set additionally requires `(songs.release_year / 10 * 10) = ANY(selected_decades)` — the song's decade must be one the host chose. The empty default imposes no year limit. A `NULL` `release_year` matches no specific decade, so unknown-year songs are excluded when a decade is selected and included when none is. `selected_decades` is optional; only `selected_genres` is required.
- **Dead-video auto-skip (migration 045):** the helper's `eligible` set also requires `songs.unavailable_at IS NULL`, so a video the availability scan confirmed dead (see §5d) is never randomly picked — an all-flagged pool raises the same `no_more_songs`.
- A guarded peek commit checks that its supplied song is still eligible for this game, including filters, availability and played history. It raises `song_no_longer_eligible` (`P0001`) on a mismatch. The three-argument signature remains available for older clients and deliberate manual overrides, where an explicit song only needs to exist.
- **Custom setlist games (migration 060).** Right after the token check, one lookup by key in `game_setlists`. No row: a genre game, and everything above applies unchanged. Row found with `ready = false`: `setlist_not_ready` (`P0001`) on every path, before the advisory lock, so a half-saved pool can never start a round. Row found and ready: there is no `no_genres_selected` check (a custom game has no genres), the random path calls `pick_next_pool_song` (§3j) instead of `pick_next_song` (`no_more_songs` when it returns `NULL`), and the guarded commit accepts a song only if it is in this game's `game_song_pool`, not played in this game and `unavailable_at IS NULL` (any tier; `song_no_longer_eligible` otherwise). The unguarded explicit override (`p_expected_round` `NULL`, including the three-argument signature) is unchanged for custom games too: any catalog song that exists.
- Delegates round creation to `start_round`, so the prior round is closed defensively, `round_number` advances, and `active_games.current_round_id` / `current_song_id` are wired up.
- Returns one row with the new round + the picked song's metadata.
- The returned `is_soundtrack` flag is **computed** (migration 028), not read from a column — `songs.is_soundtrack` was dropped. It is `EXISTS(SELECT 1 FROM song_genres sg JOIN genres g ON g.id = sg.genre_id WHERE sg.song_id = <picked> AND g.slug IN ('soundtracks', 'israeli-soundtracks'))`, i.e. true when the song belongs to a soundtrack genre. The `RETURNS TABLE` shape is unchanged, so PostgREST routing and the realtime/frontend contract are identical.
- **`release_year` (migration 050)** is `songs.release_year` passed through (`NULL` when unknown). The host console shows it as a chip beside the title so the host can ask for the year and award it with Bonus; players and the Display never see it. Adding the column changed the `RETURNS TABLE`, so 050 did `DROP FUNCTION` + `CREATE` in one transaction and re-granted EXECUTE to `anon, authenticated, service_role`; the new column is last, so every existing column keeps its position.

### Idempotency

Not idempotent on its own — every call inserts a new round. The composition relies on `start_round`'s defensive close-prior-round step so a stuck-open prior round doesn't block the call.

### Callers

- Manager browser → Supabase PostgREST RPC (`frontend/src/hooks/useSelectNextSong.ts::selectNextSongDirect`). Single caller in the deployed system.

## 3cc. `pick_next_song`: the song picker (internal-only)

Added in migration 048 (balanced genre turns), rewritten in migration 049 (genre rotation + artist spacing). The one random picker behind `select_next_song`'s random path (§3c) and `peek_next_song` (§3d), so the two can never disagree about which song may come next.

```sql
CREATE OR REPLACE FUNCTION pick_next_song(
  p_game_code text,
  p_genres    uuid[],     -- active_games.selected_genres
  p_decades   integer[]   -- active_games.selected_decades ('{}' = any year)
) RETURNS uuid           -- NULL when nothing is left
LANGUAGE sql VOLATILE
SET search_path = public;
```

Behavior:
- **Eligible** `(genre, song)` pairs: the song belongs to a selected genre, has not been played in this game (`game_rounds`), passes the decade filter, and has `unavailable_at IS NULL`. A multi-genre song appears once per selected genre it is in.
- **Blocked in the host's country (migration 067).** When `game_secrets.host_country` is known, a song whose video has that country in `video_country_blocks.blocked_in` is eligible only when no other song is left. A genre with nothing but blocked songs left counts as used up. So the rule never empties a pool or ends a game, and a wrong country or an old list delays a song and does not remove it. With no country (NULL) nothing is held back. The host's explicit song choice (§3c) is not filtered.
- **Balance.** Genres accumulate one unit per played song bearing that tag. Songs tagged `israeli-cover` add two units toward that genre. The picker evaluates the spread after the candidate across every matching tag and every genre with eligible songs left. It admits candidates within a two-unit spread, or within the best reachable spread when none meet that target. A game already in balance can skip the per-song check if every candidate fits.
- **Genre draw.** The picker draws one genre with an allowed song. Covers and genres credited on the previous round each receive half weight. The factors multiply when both apply.
- **Song draw.** Within the chosen genre, it first prefers songs whose artists were absent from the past eight rounds. If none meet that preference, it uses the least recent artist tier. Tied songs are drawn with weight `1 / (1 + plays)^2` based on their most-played credited artist. An artist holding at least half the genre's remaining pool is weighted as unplayed.
- **Artists** come from `songs.artist_keys` (049), a STORED generated column: `song_artist_keys(artist)` splits the free-text credit on ` & `, ` ft. `, ` feat. `, ` featuring `, ` vs. `, ` x ` (not the X of "Lil Nas X & …"), commas and the Hebrew ` ו` prefix, then lowercases and trims, so a duet counts for both artists. Soundtrack songs list the film as the artist, so two songs from one film are spaced the same way. If `song_artist_keys` ever changes, run `UPDATE songs SET artist = artist` to recompute existing rows.
- **Cost.** Projection is computed once per distinct selected-genre tag set. The host usually runs the picker before the click and commits the peeked ID without running it again. The fallback draws once on click.
- Not anon-callable (it takes no manager token): `REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated`, `GRANT ... TO service_role`, per the migration-020 pattern. The two SECURITY DEFINER callers run it as their owner. `song_artist_keys` follows the same pattern; service_role keeps EXECUTE because the admin API and CSV import write songs as it.
- A custom setlist game (a `game_setlists` row, migration 060) never reaches this picker: its songs come from `pick_next_pool_song` (§3j), which reuses the song-draw steps above without the genre balance.

## 3d. `peek_next_song`: read-only "what would the next random song be?"

Added in migration 029. Called **direct from the manager browser** during the current round (and on the waiting screen, for round 1) so the console knows the next song before the host taps. The Next-round tap then loads that video on the host's one visible player **synchronously inside the tap**, with no RPC in front of the load: mobile browsers allow unmuted playback only inside the gesture, and a load issued after `await select_next_song` is blocked autoplay on iOS. It also lets the card show the new song at once (migration 038). Because `select_next_song` picks randomly at click time, nothing could be known in advance without this probe, so it runs the same picker without committing.

Until 2026-10-31 the peeked song was also **prebuffered** into a hidden second player (muted, `opacity: 0`, under the live one), which made Next round resume a downloaded video in a few hundred ms. That was removed because YouTube's embed rules forbid it: Required Minimum Functionality says "an API Client must not initiate an automatic playback until the player is visible and more than half of the player is visible on the page or screen" and "A page or screen must not have more than one YouTube player that automatically plays content simultaneously", and the Developer Policies (III.I) forbid playing content "from a background player, meaning a player that is not displayed in the page, tab, or screen that the user is viewing". Every song is now a fresh load (measured 2026-10-31 on a scripted 22-round game: see the PR that removed it).

```sql
CREATE OR REPLACE FUNCTION peek_next_song(
  p_game_code      text,
  p_manager_token  uuid
) RETURNS TABLE(
  song_id       uuid,
  youtube_id    text,
  start_time    integer,
  song_title    text,     -- migration 038 (I-NextMeta)
  song_artist   text,     -- migration 038 (I-NextMeta)
  is_soundtrack boolean,  -- migration 038 (I-NextMeta); computed, same as select_next_song
  release_year  integer,  -- migration 050; NULL when unknown
  expected_round integer  -- migration 057; 0 before the first round
) LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public;
```

Behavior:
- Token + game-state gate runs first, **identical** to `select_next_song`: raises `game_not_found` (`P0002`) / `game_ended` (`P0001`) / `manager_token_required` (`28000`) / `no_genres_selected` (`22023`) before returning any candidate.
- Calls the **same** `pick_next_song` helper as `select_next_song`'s random path (§3cc), so the decade filter (migration 032), the dead-video auto-skip (migration 045) and the genre balance are identical by construction: a peeked candidate is always one the random path could have chosen at this point of the game, and a peeked video is never a known-dead one.
- **Read-only**: no `start_round`, no `game_rounds` insert, no `active_games` mutation — calling it repeatedly never advances the game.
- **Returns the candidate's metadata** (migration 038): `song_title` / `song_artist` and the computed `is_soundtrack` (same `EXISTS` over soundtrack genres as `select_next_song §3c`), so the manager's Next-round fast path can render the new song's card **in-gesture** from the already-peeked row instead of showing the previous title until `select_next_song` resolves. Migration 050 added `release_year` for the same reason: the host's year chip arrives with the card instead of a round-trip later.
- **Custom setlist games (migration 060):** the same branch as `select_next_song` (§3c), after the token check: `setlist_not_ready` (`P0001`) while the game's `game_setlists.ready` is false; when ready, no `no_genres_selected` check and the candidate comes from `pick_next_pool_song` (§3j), so a peeked song is always one the guarded commit accepts. A game with no `game_setlists` row keeps the genre path.
- **Pool exhausted → returns zero rows, not an error.** The browser treats "no row" as "no song known in advance" and falls back to a random pick at the click; the real `no_more_songs` still surfaces from that `select_next_song` commit.
- On the actual click the host starts the video in the gesture and passes its ID and `expected_round` to the guarded commit. A stale round triggers a snapshot refresh and a candidate that became ineligible is discarded. The console does not automatically submit another advance.
- **Videos YouTube refuses (browser side).** YouTube raises error 100, 101 or 150 for a video the host's player may not play. 150 is its catch-all: a made-up or deleted video id raises it, and so does a public, embeddable video that is not offered in the host's country (in the week of 13-19 Dec 2026, 8 of the 16 player errors were such videos, missing from the US and Canada or from Germany, on hosts whose browser language matched). oEmbed answers 200 for a country-blocked video, so the weekly scan cannot see it; `tools/song-curation/audit/countries.py` lists them from the watch pages. No retry fixes a refusal, so the host's message names Next round only and the centre button under the video reads **Unavailable here** and is off until the next song (`UNPLAYABLE_CODES` in `frontend/src/lib/youtubeErrors.ts`). The log line of a player error holds the host's country (`context_country`), so a country block can be told from a video that is gone. The console does not advance the round by itself.
- **Stalled loads (browser side).** YouTube can remain BUFFERING or UNSTARTED without reporting an error. After 10 s on a continuously visible page without PLAYING, the watch checks the loaded fraction. If it is zero, the player retries the same cue once (`yt_live_stall` with `retried=true`, plus `yt_preload_error` with `code=no_bytes` for the weekly scan). At a nonzero cue the same check also offers the host **Play from start**. The tap loads 0:00 in the existing iframe and uses it as the playback start point for this round. Some videos repeatedly stalled at the requested cue in standalone embeds and played at 0:00. Loads with media already buffered keep their cue and receive no automatic reload. Playback recovery is local to the player and calls no round or scoring RPC.
- **Starts stuck with media loaded (browser side, iOS 27.3).** On iOS 27.3 (first seen 25 Dec 2026, in Safari and Edge; other iPhone browsers use the same engine) a load at a start point above 0:00 often stays in BUFFERING with media already loaded and never plays: 116 of 282 such loads in the host games of 25-27 Dec 2026, 0 of 147 loads at 0:00, 2 of 250 such loads on iOS 27.2. The 89 stalls that were measured had 8-24 s of media ahead of the playhead. It is not the network and not the song; why iOS does it is not known. Loading the video again started about half of them. Where a team buzzed during such a stall and the host then tapped Continue round (a `pauseVideo`, then 0.6-14 s later a `playVideo`), the song started within 0.4 s in 18 of 18 rounds, on two phones. Nothing else was measured on an iPhone: not whether the pause is needed, not a play that does not follow a tap, not iOS 27.3.1 (which often starts such a load by itself after 6-9 s). So on a continuously visible page the player checks every 0.5 s for a load that is not PLAYING, is BUFFERING or UNSTARTED, and has at least 3 s of media ahead of its playhead (`getVideoLoadedFraction() x getDuration()` minus the playhead). Once a load has been in that state for 1.5 s, and at least 3 s have passed since it was issued, the player nudges it: first with `playVideo` alone, which can do no harm, and 1.5 s later, if the load is still stuck and this player has already played a song on the page, with `pauseVideo` and a `playVideo` 250 ms after it. It never reloads. The amount of media alone proves nothing (the first media response of a healthy load holds 17-20 s); what a healthy load does not do is hold media and not play: in 85 healthy Chromium loads, slow networks included, PLAYING came at most 0.62 s after 3 s of media were ahead (up to 1.5 s with the CPU slowed 6x, so a very slow device can get a needless first nudge, a `playVideo`). The play after a pause is always sent unless a buzz, a stop or a newer load came in between, so a song that started by itself in that moment is not left paused, and the nudge's own pause is not shown or logged as the host's. If the pause took and the play did not, the host sees the paused song (or Retry playback, when it never started) 1.2 s later. A song that has still not started 2.5 s after its first nudge gets **Retry playback** at once, not at 10 s. The host's first Retry playback or Play song on a load with media ahead does the pause and the play inside the tap; if the song has not started 2.5 s later the button is back, and that tap (like any tap after a YouTube error, and Play from start) loads the song again. Each nudge logs `yt_stuck_start` (`phase=nudge`, `step` = `play` or `pause_play`, `attempt`, `trigger` = `auto` or `tap`, `ms_after_load`, `ahead_s`, `state`); a start within 2 s of a nudge logs `phase=recovered` with `ms_after_nudge`, and a later start, one after a buzz, or one before the play of a pause and play went out, is not counted as the nudge's. **Reading these logs:** `recovered` is a start soon after a nudge, not proof that the nudge caused it. The starts seen after a real pause and play took 0.1-0.4 s, so trust an `ms_after_nudge` up to about 600 (an automatic `pause_play` sends its play 250 ms in), and read iOS 27.3.1 apart, because it starts many such loads by itself 6-9 s after the load. Count stuck starts by `trigger=auto attempt=1`. Do not compare `yt_live_stall kind=no_start` with the weeks before 27 Dec 2026: the button now comes at about 5.5 s and each tap starts the 10 s watch again, so the line gets rarer even if no nudge works. The fair comparison is the `game.song_start` span on iOS 27.3 with `start_seconds` above 0: the share of songs that start, and how long they take. `yt_live_stall kind=no_start` carries `ahead_s` and `nudges`; `kind=early_pause` carries `focus` (`player` when the YouTube frame held the focus, which a click or tap on the picture gives it; `page` proves nothing on phones).

### Idempotency

Idempotent and side-effect-free (read-only). Migration 038 added the metadata columns, which changes the return type, so that migration `DROP`s then re-`CREATE`s the function (a bare `CREATE OR REPLACE` cannot change a function's return type) and re-`GRANT`s EXECUTE.

### Callers

- Manager browser → Supabase PostgREST RPC (`frontend/src/hooks/usePeekNextSong.ts::peekNextSongDirect`). Single caller in the deployed system.

## 3e. `extend_game`: host pushes the 4-hour TTL out

Added in migration 039 (T4.8 / I-Expiry). Called **direct from the manager browser** when the host clicks **Keep playing +1h** in the console's expiry warning banner (shown in the last ~20 minutes before `expires_at`, and kept up for a game that has overrun its `expires_at` but hasn't been swept yet — the sweep is hourly).

```sql
CREATE OR REPLACE FUNCTION extend_game(
  p_game_code     text,
  p_manager_token uuid
) RETURNS timestamptz  -- the new expires_at
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public;
```

Behavior:
- Token + game-state gate runs first, identical to `award_attempt` (mig 034 shape, `LEFT JOIN game_secrets`): raises `game_not_found` (`P0002`) / `game_ended` (`P0001`) / `manager_token_required` (`28000`) before the write.
- Sets `expires_at = GREATEST(expires_at, now()) + interval '1 hour'`. The `GREATEST` matters for an overdue-but-unswept game: the host gets a real hour from now, not a stale hour that is already partly consumed.
- The bump size is **fixed server-side** — there is no caller-supplied interval to abuse.
- A `waiting` (lobby) game is extendable: the TTL runs from creation, so a long lobby is exactly when the extension is needed. An `ended` game is refused (`game_ended`) — it sits on its final scoreboard until the sweep.
- No cap on repeat calls: only the token-holding host can extend, the game is their own, and the sweep resumes the moment they stop.
- The `UPDATE` on `active_games` fans out over Realtime (`expires_at` is in the subscribed column set), so every client's countdown moves without extra plumbing.

### Error semantics

| Failure | Exception |
|---|---|
| Game doesn't exist | `P0002 game_not_found` |
| Game already ended | `P0001 game_ended` |
| Bad/missing token | `28000 manager_token_required` |

### Idempotency

Not idempotent — each call adds another hour. The manager UI disables the banner button from click until the bumped `expires_at` arrives over Realtime, so a double-tap can't stack an unintended second hour.

### Callers

- Manager browser → Supabase PostgREST RPC (`frontend/src/hooks/useManagerActions.ts::extendGameDirect`). Single caller in the deployed system.

## 3f. `song_pool_counts`: how many songs a genre + decade mix holds

Added in migration 052 (issue #375). Called **direct from the create-game page**, once per session, so the page can warn of an empty or a small mix as the host picks (it shows no song count) and disable **Create game** when the mix is empty (six genre + decade pairs held no song in October 2026, and such a game's first Start failed with `no_more_songs`).

```sql
CREATE OR REPLACE FUNCTION song_pool_counts()
RETURNS TABLE(
  decade     integer,  -- release_year / 10 * 10; NULL when the year is unknown
  genre_ids  uuid[],   -- every genre the songs are in, sorted
  song_count integer
) LANGUAGE sql
STABLE
SECURITY DEFINER  -- SECURITY INVOKER in 052; DEFINER since 053
SET search_path = public;
```

Behavior:
- One row per (decade, full sorted set of the song's genres), counting the songs that share it. Only songs with `unavailable_at IS NULL` and at least one genre are counted. Every song is in exactly one row, so any mix is counted exactly by a sum: rows whose `decade` is a picked decade (any row when no decade is picked; a `NULL` decade matches no picked decade) and whose `genre_ids` share an id with the picked genres. A song in two picked genres counts once.
- That sum is `pick_next_song`'s `eligible` set (§3cc) for a game with nothing played: genre membership, the decade filter (migration 032) and the dead-video skip (migration 045). Soundtrack rounds are a property of a genre, not a filter, so they change nothing. `tests/db/test_song_pool_counts.py` plays each of a dozen mixes through `select_next_song` until `no_more_songs` and asserts the served count equals the sum. **If the picker's eligibility changes, change this function with it.**
- Size: 102 rows (about 8 KB) for the 1,715 songs on 2026-10-31, well under PostgREST's 1,000-row cap; it grows with genre × decade combinations, not with songs.
- No arguments, no token, no writes. It returns counts only (no song ids or titles). Migration 052 made it `SECURITY INVOKER`, relying on anon's own `SELECT` on `songs` / `song_genres` (migration 006). Migration 053 recreated it as `SECURITY DEFINER` with `SET search_path = public`, same body, output and grants, so the count keeps working now that migration 054 has revoked those reads.

### Idempotency

Read-only. Migrations 052 and 053 are both `CREATE OR REPLACE` (same signature, so the grants survive) plus re-runnable `REVOKE`/`GRANT`. Replaying every migration ends on 053's `SECURITY DEFINER`.

### Callers

- Create-game page → Supabase PostgREST RPC (`frontend/src/lib/api.ts::loadSongPool`; the sum is `frontend/src/lib/songPool.ts::countSongsInMix`). On any error (`PGRST202` before migration 052 is applied, a network blip) it resolves `null`, and the page shows no count and blocks nothing.

## 3g. `game_setlist`: the songs one game played

Added in migration 053. Called **direct from the browser** for the end-of-game setlist on the host console and every team phone, and used by `round_song` (§3h). It replaces the browser's direct read of the `songs` / `song_genres` tables, which migration 054 then closed to anon (`SELECT` revoked): the browser gets a song only for a game that played it.

```sql
CREATE FUNCTION game_setlist(p_game_code text)
RETURNS TABLE(
  round_number integer,
  id           uuid,     -- songs.id
  title        text,
  artist       text,
  youtube_id   text,
  start_time   integer,
  release_year integer,  -- NULL when unknown
  genre_slugs  text[]    -- the song's genre slugs, sorted; '{}' for none
) LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public;
```

Behavior:
- **Which game a code means.** The live game while `active_games` has the code (an ended game counts: `end_game` keeps the rows until the sweep). Otherwise the most recent `game_history` archive with that code (`ORDER BY started_at DESC LIMIT 1`; codes are recycled after the TTL, so the archive can hold one code several times). The archive is never consulted while the code is live, so a recycled code never mixes two games. This is what keeps the setlist working on a host or phone tab left open past the 4-hour sweep (§5).
- One row per played round, in `round_number` order. The archive (migration 033) only says **which** songs played; each row's columns come from the durable `songs` catalog, on both paths, so the archived game still gets `release_year` and genres (the archive keeps neither).
- A round whose song was deleted from the catalog since (`song_id` set to `NULL` by the foreign key) has no row. The setlist already left such a song out.
- `genre_slugs` lets the browser derive `is_soundtrack` the same way as before (`frontend/src/lib/soundtrack.ts::deriveIsSoundtrack`, slugs `soundtracks` / `israeli-soundtracks`).
- A `NULL`, unknown or wrong code returns zero rows; it never raises. No token, no writes: knowing the game code is the auth, as for `buzz_in` and the anon-readable live tables. The current round's song is in the list before the host reveals it, the accepted D-2 trade-off in `security-rls.md` §4.
- Cost: an index lookup on `game_rounds (game_code, round_number)` (or `game_history (game_code)` + `game_history_songs (game_history_id)`), a primary-key join to `songs`, and one `song_genres` lookup per row. A game plays 20-60 rounds.

### Idempotency

Read-only. The migration drops the function (`IF EXISTS`) and creates it, then re-runs `REVOKE EXECUTE ... FROM PUBLIC` and `GRANT EXECUTE ... TO anon, authenticated, service_role`, all in one transaction (the defensive drop mirrors migration 039, so a later return-shape change can't make a replay fail with 42P13).

### Callers

- Host console and team phones, end of game → Supabase PostgREST RPC (`frontend/src/lib/songMetadata.ts::fetchSongsByIds`, from `hooks/useSetlist.ts`). It maps the rows by song id and joins them with the round history and claims from the client's own game snapshot. Retries twice (300 ms, 900 ms), then the setlist shows Retry.

## 3h. `round_song`: one round's song, for its own game

Added in migration 053. Called **direct from the browser** by the host console's score panel (re-resolving the current round's song after a refresh) and the TV's reveal.

```sql
CREATE FUNCTION round_song(p_game_code text, p_song_id uuid)
RETURNS TABLE(
  id uuid, title text, artist text, youtube_id text,
  start_time integer, release_year integer, genre_slugs text[]
) LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT gs.id, gs.title, gs.artist, gs.youtube_id, gs.start_time,
         gs.release_year, gs.genre_slugs
    FROM game_setlist(p_game_code) gs
   WHERE gs.id = p_song_id
   ORDER BY gs.round_number
   LIMIT 1;
$$;
```

Behavior:
- `game_setlist` (§3g) filtered to one song, so it returns the song exactly when that game's setlist lists it, live or archived. Zero rows for a song the game didn't play, a wrong or unknown code, or a `NULL` argument; it never raises.
- **The round's own song is always found.** The browser only asks for the `song_id` of a round row it has already received (Realtime INSERT or the hydrate read), so the round is committed and `game_rounds` has it. That is why the browser treats "no row" as final (the song was deleted since) and retries only on errors. `tests/db/test_catalogue_rpcs.py` opens rounds through `select_next_song` and checks each one's song is returned at once, including the open round and after `end_game`.

### Idempotency

As §3g (same migration, same pattern).

### Callers

- Host console score panel and TV reveal → Supabase PostgREST RPC (`frontend/src/lib/songMetadata.ts::fetchSongById`, from `hooks/useScoring.ts` and `pages/DisplayPage.tsx`). Retries errors with 500 ms / 1 s / 2 s / 4 s backoff.

## 3i. `save_game_setlist`: save a custom game's song pool (service-role only)

Added in migration 060 (custom setlists, phase 1). The host's list is matched against the catalog before the game exists; on **Create game** the backend creates the game as today (no genres) and then saves the result as the game's song pool with this one call. Design: `docs/planning/2026-11-24-custom-setlist-design.md` §5 and §8.

```sql
CREATE OR REPLACE FUNCTION save_game_setlist(
  p_game_code     text,
  p_list_song_ids uuid[],   -- tier 1: the songs of the host's list
  p_fill_song_ids uuid[],   -- tier 2: more songs by the same artists
  p_list_total    integer   -- lines in the host's list, found or not
) RETURNS integer           -- the pool size
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public;
```

Behavior:
- Inserts the `game_setlists` row with `ready = true` and the `game_song_pool` rows **in the same call**, so a pool is either complete and ready or absent: `select_next_song` / `peek_next_song` can never start a round on a half-saved one.
- Ids that are not in `songs` are skipped, and so are songs flagged unavailable (`unavailable_at IS NOT NULL`, §5d): the spec counts a flagged song as "cannot play", so a song flagged between **Check my list** and **Create game** is left out exactly like a deleted one and does not count in the returned pool size. An id in both arrays is tier 1. An id named twice is stored once (the pool's primary key is `(game_code, song_id)`). `NULL` arrays count as empty.
- Returns how many pool rows it wrote.

### Error semantics

| Failure | Exception |
|---|---|
| Game doesn't exist | `P0002 game_not_found` |
| The game already has a setlist (a second call, or a concurrent one: `INSERT ... ON CONFLICT DO NOTHING` makes it wait for the first and then refuse) | `P0001 setlist_exists` |
| No id is left after skipping unknown and flagged ones | `22023 setlist_empty`; the exception undoes the call, so neither table gets a row |

### Idempotency

Not idempotent by design: the second call raises `setlist_exists` and leaves the first pool as it is.

### Callers

- FastAPI `POST /games` with a list, as the service role (`backend/app/routers/games.py::_save_pool_blocking`, `api-contracts.md §2.2`), right after it inserts the game. If the call raises, the backend deletes the game row again, best effort (its `game_secrets` row goes by `ON DELETE CASCADE`; a failed delete is logged); `setlist_empty` becomes the same 400 `setlist_empty` as an empty match, and any other failure is mapped as every database error is (usually a 500). Not anon-callable: `REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated`, `GRANT ... TO service_role`, per the migration-020 pattern. `SECURITY DEFINER`, so it does not depend on the service role holding grants on the two tables.
- `save_game_artists` (§3q, migration 062), which saves an artist game's pool through it, every song in tier 1, for FastAPI `POST /games` with artists.

## 3j. `pick_next_pool_song`: the custom-game picker (internal-only)

Added in migration 060. The random picker of a custom setlist game, called by `select_next_song`'s random path (§3c) and `peek_next_song` (§3d) instead of `pick_next_song` (§3cc) when the game has a `game_setlists` row.

```sql
CREATE OR REPLACE FUNCTION pick_next_pool_song(p_game_code text)
RETURNS uuid           -- NULL when nothing is left
LANGUAGE sql VOLATILE
SET search_path = public;
```

Behavior:
- **Candidates:** the game's `game_song_pool` songs that were not played in this game (`game_rounds`) and have `unavailable_at IS NULL`.
- **Tier:** only the lowest tier that still has a candidate. The host's list (tier 1) plays out before any same-artist song (tier 2).
- **Blocked in the host's country (migration 067):** the rule of §3cc, for My own list and Pick artists alike. The order is tier 1, tier 2, then the blocked songs of tier 1 and of tier 2. A song the host typed waits too: its video cannot play there, and drawing it would cost a round.
- **Song draw:** `pick_next_song`'s steps (migration 056), over that tier's songs: `artist_history` from the played rounds, `spacing` (rounds since one of the song's artists was heard, capped at 9) and `plays`, the songs with the best spacing (`rank() = 1`), then the weighted draw `1 / (1 + plays)^2`. There is no genre balance, and no `artist_left` / `genre_left` step: `plays` is used as it is.
- **Spacing is a preference, not a filter.** When every song left is by an artist heard just now (a list by one artist), they all rank first and the list still plays to the last song.
- Not anon-callable (it takes no manager token): `REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated`, `GRANT ... TO service_role`. The two SECURITY DEFINER callers run it as their owner.

## 3k. `game_pool_summary`: how much of a custom game's list is left

Added in migration 060. For the host console's line "Your songs: N of M left" (and "Your songs are done. Now: more by the same artists (N left)").

```sql
CREATE OR REPLACE FUNCTION game_pool_summary(
  p_game_code     text,
  p_manager_token uuid
) RETURNS TABLE(
  list_total  integer,  -- game_setlists.list_total: lines in the host's list
  list_songs  integer,  -- tier 1 songs in the pool
  list_left   integer,  -- tier 1 songs not played and available
  extra_songs integer,  -- tier 2 songs in the pool
  extra_left  integer   -- tier 2 songs not played and available
) LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public;
```

Behavior:
- The game lookup and token check of `peek_next_song`: `game_not_found` (`P0002`), then `manager_token_required` (`28000`). An ended game is not refused: the function only reads.
- **Zero rows** for a game with no `game_setlists` row (a normal genre game), so the console shows nothing.
- "Left" means what `pick_next_pool_song` could still pick: not played in this game, `unavailable_at IS NULL`, and not blocked in the host's country (migration 067). The blocked songs still play at the very end, when both counts are 0.
- Read-only, no writes.

### Idempotency

Read-only. `CREATE OR REPLACE` plus re-runnable `REVOKE EXECUTE ... FROM PUBLIC` and `GRANT EXECUTE ... TO anon, authenticated, service_role`.

### Callers

- Host console → Supabase PostgREST RPC (`frontend/src/hooks/useSetlistProgress.ts`), once when the console has loaded the game and again each time `active_games.round_number` changes. The console passes no token until the game has loaded, so a reload mid-game asks once, for the real round. After zero rows or `PGRST202` (the function is missing) it asks nothing more for that game, so a normal game makes one call per console mount and none per round; any other error shows nothing (no toast) and is tried again on the next round. The line (`data-testid="setlist-progress"`) is the last line of the round card, under the round buttons, so the phone player's height budget is unchanged.

## 3l. `record_song_demand`: count the list lines the catalog lacks (service-role only)

Added in migration 061 (custom setlists, phase 1). When a host creates a game from a list, the lines that matched no catalog song go into the durable `song_demand` queue, so the maintainer sees which songs hosts ask for. Design: `docs/planning/2026-11-24-custom-setlist-design.md` §13 point 5.

```sql
CREATE OR REPLACE FUNCTION record_song_demand(
  p_keys  text[],   -- one key per song: the line's cleaned sides, sorted (song_demand.line_key)
  p_lines text[]    -- the host's line as written, same order
) RETURNS integer   -- rows touched (inserted or counted)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public;
```

Behavior:
- One `INSERT ... SELECT ... FROM unnest(p_keys, p_lines) ... ON CONFLICT (line_key) DO UPDATE`. A new key gets a row with `request_count = 1`, `status = 'pending'` and its line as `raw_line`. A known key gets `request_count + 1` and `last_requested_at = now()`; its `raw_line` (the first line ever seen for it), `first_requested_at` and `status` are not changed, so a `rejected` key stays rejected and still counts.
- **A key named twice in one call counts once**, and the first line for it (by position) wins. One `INSERT ... ON CONFLICT DO UPDATE` cannot touch a row twice, so the keys are de-duplicated inside the statement (`DISTINCT ON (line_key) ... ORDER BY line_key, ordinality`). The rows go in key order, so two concurrent calls lock shared rows in the same order.
- `NULL` or empty arrays record nothing and return 0. A `NULL` element is not skipped: it fails the table's `NOT NULL` constraint.

### Error semantics

| Failure | Exception |
|---|---|
| `p_keys` and `p_lines` have different lengths (`NULL` counts as empty) | `22023 demand_arrays_unequal`; nothing is written |

### Idempotency

Not idempotent by design: every call counts its keys once more.

### Callers

- FastAPI `POST /games` with a list, as the service role, after saving a non-test game and its pool. A demand write failure is only logged (`backend/app/routers/games.py::_record_demand_blocking`). For each line marked `not_in_catalog`, the caller sends a normalized key and a display value of up to 300 characters from the parsed artist/title or single lookup term. See `api-contracts.md §2.2` for deduplication and input bounds. Execution is limited to `service_role` through `REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated` and `GRANT ... TO service_role`.

## 3m. `artist_game_rule`: the ready rule's numbers (service-role only)

Added in migration 062 (Pick artists: the host ticks artists and the game plays every catalog song by them; plan `docs/planning/2026-11-24-pick-artists-plan.md`). The **one place** that holds the rule: an artist game can be created only when the choice holds at least `min_songs` different songs by at least `min_artists` artists, and the ready sign has `levels` steps. The functions below read the numbers from here; no other file holds them (tests use them as data).

```sql
CREATE OR REPLACE FUNCTION artist_game_rule()
RETURNS TABLE(min_songs integer, min_artists integer, levels integer)  -- one row
LANGUAGE sql IMMUTABLE
SET search_path = public;
```

Not anon-callable: `REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated`, `GRANT ... TO service_role`. The browser learns `levels` and `min_artists` from `artist_pick_status` (§3p) and never `min_songs`.

## 3n. `pickable_credits`: which artists each playable song counts for (service-role only)

Added in migration 062. The source of the artist list (§3o), the status (§3p) and the save (§3q).

```sql
CREATE OR REPLACE FUNCTION pickable_credits()
RETURNS TABLE(song_id uuid, artist_key text, shown text)
LANGUAGE plpgsql STABLE
SET search_path = public;
```

Behavior:
- One row per playable song (`unavailable_at IS NULL`) and each artist it counts for; a song counts once per artist.
- A song whose `lower(btrim(artist))` is a row of `artist_whole_names` (`data-model.md`) counts for that one name, and `shown` is `btrim(artist)`. Only a whole credit matches: the same name inside a longer credit ("… ft. …") is still cut.
- Every other song counts for each value of its `artist_keys`: the credit is cut with `song_artist_keys`' regular expression (migration 049), copied into this function, and `shown` is the piece whose `lower(btrim())` is the key (the first such piece when a credit names the same artist twice). `tests/db/test_pick_artists.py::test_shown_pieces_agree_with_artist_keys` checks on tricky credits that the keys are exactly `songs.artist_keys`; **if `song_artist_keys` ever changes, change this copy with it.**
- Set-based: at most one `regexp_split_to_table` per song in a `LATERAL` (skipped when the credit is its own only key, i.e. `artist_keys = ARRAY[lower(btrim(artist))]`: most credits), a join to `artist_whole_names`, one byte-order sort for the `DISTINCT ON`. No per-row subquery, nothing cached. It runs with `SET jit = off`: the planner takes the split for 1,000 rows per song, so the estimated cost passed the JIT thresholds and LLVM compiling took ~120 ms per call for ~15 ms of work (2,000 songs, testcontainer, 2026-11-28).
- My own list applies the same full-credit exception in its cached Python catalog for matching and related songs. Round spacing uses the split keys from `songs.artist_keys`.
- It returns song ids, so it is not anon-callable: `REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated`, `GRANT ... TO service_role`. The two `SECURITY DEFINER` callers run it as their owner.

## 3o. `list_pickable_artists`: the Pick artists list of names

Added in migration 062. Every artist the host can tick, with how to show and file it. No count.

```sql
CREATE OR REPLACE FUNCTION list_pickable_artists()
RETURNS TABLE(
  artist_key text,    -- the key artist_pick_status / save_game_artists take
  name       text,    -- the most common spelling in the catalog
  kind       text,    -- 'film', 'he' or 'en'
  aliases    text[]   -- the artist_aliases spellings, sorted; '{}' when none
) LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public;
```

Behavior:
- One row per `artist_key` of `pickable_credits` (§3n). **All** names: the server does not cut the list (under 1,000 keys on 2026-11-28; see Callers for PostgREST's row cap).
- `name` is the most common `shown` of the key; a tie goes to the smallest in byte order (`COLLATE "C"`).
- `kind` is `film` when every playable song of the key is in a genre with the slug `soundtracks` or `israeli-soundtracks`; else `he` when the key holds a Hebrew letter (U+05D0 to U+05EA); else `en`.
- `aliases` are the `artist_aliases.alias` values (migration 061) whose `artist_key` is the key, sorted in byte order.
- Order: most songs first, then `name` in byte order. The song count only orders the list; **there is no count column**, and no song title, song id, video id or start time is in the answer (`tests/db/test_pick_artists.py` pins the four columns).
- Read-only, no arguments, no token. `SECURITY DEFINER`, so it reads the catalog although anon cannot (migration 054).

### Idempotency

Read-only. `CREATE OR REPLACE` plus re-runnable `REVOKE EXECUTE ... FROM PUBLIC` and `GRANT EXECUTE ... TO anon, authenticated, service_role`.

### Callers

- The Host page's Pick artists tab, direct through Supabase PostgREST (`loadPickableArtists()` in `frontend/src/lib/artists.ts`, the first time the tab opens). PostgREST applies `db-max-rows` (1,000 on hosted Supabase) to a set-returning RPC, so the browser must read the list in pages (`.range()` until a short page) or it is cut silently once the catalog passes 1,000 names.

## 3p. `artist_pick_status`: ready plus a coarse level for a choice of artists

Added in migration 062. The Pick artists tab's ready sign, and the backend's check before it saves an artist game.

```sql
CREATE OR REPLACE FUNCTION artist_pick_status(p_keys text[])
RETURNS TABLE(
  ready       boolean,  -- the game can be created with this choice
  level       integer,  -- 0 .. levels
  levels      integer,  -- artist_game_rule().levels
  min_artists integer   -- artist_game_rule().min_artists, for "Pick at least N artists"
) LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public;
```

Behavior:
- Keys are compared after `lower(btrim())`. A repeated key, a `NULL` element and a key that `pickable_credits` does not have (unknown, or only flagged songs) are ignored. `artists` is the number of known keys; `songs` is the number of **different** songs they have, so a duet of two chosen artists counts once.
- `ready = artists >= min_artists AND songs >= min_songs`.
- `level` is `levels` when ready, `0` when no key is known, and otherwise `greatest(1, least(levels - 1, ceil(levels * least(songs / min_songs, artists / min_artists))))`, so a choice that is not ready never shows the full sign.
- `NULL` or empty `p_keys`: `(false, 0, levels, min_artists)`.
- The answer is exactly these four columns, with no count in it. A caller who tries many choices can still work out rough song counts from `ready` and the levels; that is accepted, because the hidden counts are about what the host sees (host-music-choices §9), so no rate limit or noise is added.

### Error semantics

| Failure | Exception |
|---|---|
| `p_keys` has more than 200 elements (repeats and `NULL`s count) | `22023 too_many_artists` |

### Idempotency

Read-only. `CREATE OR REPLACE` plus re-runnable `REVOKE EXECUTE ... FROM PUBLIC` and `GRANT EXECUTE ... TO anon, authenticated, service_role`.

### Callers

- The Host page's Pick artists tab, direct through Supabase PostgREST (`fetchArtistPickStatus()` in `frontend/src/lib/artists.ts`, from `hooks/useArtistPickStatus.ts`): once when the tab opens, then 150 ms after the host's last tick.
- FastAPI `POST /games` with artists, as the service role, before it creates the game (plan Task 2); `save_game_artists` (§3q) checks it again itself.

### Cost

The list (§3o) and the status (§3p) each run `pickable_credits` once per call. Only the credits the splitter cuts are split by a regular expression (once each); a credit that is its own only key, most of them, is not split (§3n). Nothing is cached in a function. Target: under 30 ms each on 2,000 songs by 900 artists; the plan measures the median of 20 calls on the local stack. If either is over, the fix is a precomputed table refreshed when the catalog changes.

## 3q. `save_game_artists`: save an artist game's song pool (service-role only)

Added in migration 062. An artist game is a custom setlist game (§3i-§3k) whose pool holds every playable song of the chosen artists, all in tier 1. Nothing in the round path changes: `select_next_song` / `peek_next_song` play it through `pick_next_pool_song` (§3j) like any pool.

```sql
CREATE OR REPLACE FUNCTION save_game_artists(
  p_game_code text,
  p_keys      text[]
) RETURNS integer   -- the pool size
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public;
```

Behavior:
- **The ready rule first:** when `artist_pick_status(p_keys)` (§3p) is not ready it raises `artists_not_enough` before anything else, even for a game that does not exist, and writes nothing.
- Otherwise it calls `save_game_setlist(p_game_code, <the playable songs of the known keys>, '{}', <the number of known keys>)` (§3i): every song is tier 1, the `game_setlists` row is `ready = true` with `list_total` = the number of artists, in one call.
- **Then the rule is checked again on the saved pool:** its size (the result of `save_game_setlist`) must be at least `min_songs`, and the chosen artists among its songs at least `min_artists`. The status, the song read and the pool `INSERT` each take their own snapshot, so a song flagged or deleted in between is left out of the pool and can take it below the rule; then it raises `artists_not_enough`, which undoes the whole call (the `game_setlists` row and the pool rows). The check reuses the song read's (song, artist) pairs: no extra `pickable_credits` read.
- Returns the pool size.

### Error semantics

| Failure | Exception |
|---|---|
| The choice is not ready (too few artists or songs, or no key), before the save or on the saved pool | `22023 artists_not_enough`; nothing is written (a refusal on the saved pool undoes the call) |
| `p_keys` has more than 200 elements | `22023 too_many_artists` (from §3p) |
| Game doesn't exist (and the choice is ready) | `P0002 game_not_found` (from §3i) |
| The game already has a pool | `P0001 setlist_exists` (from §3i) |
| The choice is ready, but every song of it is flagged or deleted inside the call, so no id is left | `22023 setlist_empty` (from §3i); the exception undoes the call, so nothing is written. FastAPI `POST /games` answers it with the same 400 `artists_not_enough` |

### Idempotency

Not idempotent by design: a second call raises `setlist_exists`, as §3i does.

### Callers

- FastAPI `POST /games` with artists, as the service role, right after it inserts the game (plan Task 2). Not anon-callable (no token): `REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated`, `GRANT ... TO service_role`, per the migration-020 pattern.

## 3a. `award_bonus`: host-discretion bonus to a chosen team

Added in migration 014. The host picks any team in the game and grants a positive number of points (default 4). The bonus is independent of round state and the buzz lock. Migration 065 makes the service-role function acquire the per-game advisory lock before reading the status or updating the team score. Both the direct `award_manager_bonus` path and the FastAPI compatibility path use this function.

```sql
CREATE OR REPLACE FUNCTION award_bonus(
  p_game_code char(6),
  p_team_id   uuid,
  p_points    integer DEFAULT 4
) RETURNS integer  -- new total score for the team
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public;
```

### Error semantics

| Failure | Exception |
|---|---|
| `p_points <= 0` | `P0001 bonus_points_non_positive` |
| Game doesn't exist | `P0002 game_not_found` |
| Game already ended | `P0001 game_already_ended` |
| Team doesn't exist or belongs to a different game | `P0002 team_not_in_game` |

### Idempotency

Not idempotent. Each call adds `p_points` to the team's score. The host is expected to click "+4 Bonus" only when they mean to.

### Callers

- The manager console calls `award_manager_bonus(p_game_code text, p_manager_token uuid, p_team_id uuid)` directly (migration 055). This `SECURITY DEFINER` function checks the token against `game_secrets` for that code, then calls `award_bonus` with four points. It returns the team's new total as a JSON integer. An unknown game or missing or incorrect token yields `28000 manager_token_required` before any write. Valid callers receive the team and ended-game errors above.
- FastAPI `POST /games/{code}/bonus` calls `award_bonus` for REST clients.

## 4. `end_game`: manager ends the game

FastAPI (`POST /games/{code}/end`) calls this service-role function. It snapshots the game into durable history (`archive_game`, §5a) before flipping the status. Migration 065 acquires the same per-game transaction lock as verdicts, bonuses and round advances before reading the game. If one of those actions commits first, the archive includes its result. If End game commits first, the waiting action reads the ended state and rejects the change.

```sql
CREATE OR REPLACE FUNCTION end_game(p_game_code char(6))
RETURNS timestamptz  -- the ended_at timestamp
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ended_at timestamptz;
  v_status   text;
BEGIN
  PERFORM pg_advisory_xact_lock(194784, hashtext(p_game_code::text));

  SELECT status INTO v_status FROM active_games WHERE game_code = p_game_code;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'game_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF v_status = 'ended' THEN
    RAISE EXCEPTION 'game_already_ended' USING ERRCODE = 'P0001';
  END IF;

  -- Snapshot to durable history before marking ended (mig 033). Idempotent and
  -- skips 0-round games; the cast bridges char(6) -> text.
  PERFORM archive_game(p_game_code::text);

  UPDATE active_games
     SET status   = 'ended',
         ended_at = now()
   WHERE game_code = p_game_code
   RETURNING ended_at INTO v_ended_at;

  RETURN v_ended_at;
END $$;

REVOKE ALL ON FUNCTION end_game(char) FROM PUBLIC;
```

### Error semantics

| Failure | Exception |
|---|---|
| Game doesn't exist | `P0002 game_not_found` |
| Game already ended | `P0001 game_already_ended` |

### Idempotency

Not idempotent on the game-state side (raises on repeat call). FastAPI returns 409 to surface this to the manager UI rather than silently no-oping (a no-op would mask a UI bug).

### Side effects

Writes the durable history snapshot via `archive_game` (§5a) in the same transaction — so a finished game is preserved even though its live rows are swept ~4h later. The pg_cron sweeper (§5) will eventually delete the live game row; setting `status = 'ended'` does not trigger immediate deletion, so the game and its scoreboard remain queryable until `expires_at` is reached. Because the archive runs *before* the status flip, a failed archive aborts the whole transaction and the game stays un-ended (the host can retry) rather than ending up "ended but unarchived".

### Callers

- FastAPI `POST /games/{code}/end`.

## 5. `cleanup_expired_games`: pg_cron sweeper

The hourly `pg_cron` job calls the service-role function `cleanup_expired_games()`, which returns the number of games deleted. [Migration 065](../db/migrations/065_serialize_game_finish.sql)

### Behaviour

For each candidate, the sweep takes the same per-game advisory lock as End game and rechecks `expires_at` under a game-row lock. A committed extension keeps the game out of the archive. For a game that is still expired, the sweep holds both locks through `archive_game` (§5a) and deletes the game in the same transaction. Teams and rounds cascade-delete. The snapshot includes any verdict, bonus, or advance that committed first. Waiting actions see a missing game or round after the sweep commits. The archiver skips 0-round games and reuses an existing end-game snapshot.

### Schedule

```sql
SELECT cron.schedule(
  'cleanup-expired-games',
  '0 * * * *',                      -- top of every hour
  $$ SELECT cleanup_expired_games(); $$
);
```

### Observability

Cron run history is in `cron.job_run_details`:

```sql
SELECT jobid, runid, job_pid, database, status, return_message, start_time, end_time
  FROM cron.job_run_details
 WHERE jobid = (SELECT jobid FROM cron.job WHERE jobname = 'cleanup-expired-games')
 ORDER BY start_time DESC LIMIT 10;
```

The `return_message` shows the integer count of deleted games (success) or an error message.

### Failure modes

| Failure | Effect | Mitigation |
|---|---|---|
| pg_cron job paused/disabled | Games accumulate; storage grows | Monitor `cron.job_run_details`; manual `DELETE FROM active_games WHERE expires_at < now();` |
| Cascade delete blocks (lock contention) | Sweep retries next hour | Acceptable; no urgent action |
| pg_cron extension not installed | Sweeper never runs | Phase 3 verifies extension is enabled |

### Testing

```python
# tests/db/test_cron_cleanup.py
async def test_cleanup_deletes_expired(db):
    game_code = await create_test_game(db)
    await db.execute(
        "UPDATE active_games SET expires_at = now() - interval '1 minute' "
        "WHERE game_code = $1", game_code)
    deleted = await db.rpc('cleanup_expired_games')
    assert deleted >= 1
    row = await db.fetchrow(
        "SELECT 1 FROM active_games WHERE game_code = $1", game_code)
    assert row is None
```

## 5a. `archive_game`: snapshot a finished game into durable history

> **Migration 051** redefines it with one addition: it reads `game_secrets.is_test` (false when the row predates 051) and writes it to `game_history.is_test`. The body below is otherwise current. See §5b for `mark_game_test`.

Added in migration 033. Internal-only (no HTTP caller, not exposed to anon): invoked by `end_game` (§4) and `cleanup_expired_games` (§5). Copies a game's metadata, teams + final scores, and the ordered, **denormalized** song list into the durable `game_history*` tables so a finished game survives the 4h sweep. The denormalized `song_title`/`song_artist`/`youtube_id` are the canonical record — they don't change if the catalog song is later edited or deleted (the soft `song_id` FK then goes NULL via `ON DELETE SET NULL`).

```sql
CREATE OR REPLACE FUNCTION archive_game(p_game_code text)
RETURNS uuid  -- the game_history.id (existing or new), or NULL if skipped
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_started_at timestamptz; v_ended_at timestamptz;
  v_genres uuid[]; v_decades integer[];
  v_round_cnt integer; v_team_cnt integer; v_history_id uuid;
BEGIN
  SELECT ag.started_at, ag.ended_at, ag.selected_genres, ag.selected_decades
    INTO v_started_at, v_ended_at, v_genres, v_decades
    FROM active_games ag WHERE ag.game_code = p_game_code;
  IF NOT FOUND THEN RETURN NULL; END IF;                  -- already swept / never existed

  SELECT count(*) INTO v_round_cnt FROM game_rounds WHERE game_code = p_game_code;
  IF v_round_cnt = 0 THEN RETURN NULL; END IF;            -- nothing worth keeping

  SELECT gh.id INTO v_history_id FROM game_history gh
   WHERE gh.game_code = p_game_code AND gh.started_at = v_started_at;
  IF FOUND THEN RETURN v_history_id; END IF;              -- idempotent: already archived

  SELECT count(*) INTO v_team_cnt FROM game_teams WHERE game_code = p_game_code;

  INSERT INTO game_history (game_code, started_at, ended_at, round_count,
                            selected_genres, selected_decades, team_count)
  VALUES (p_game_code, v_started_at, COALESCE(v_ended_at, now()), v_round_cnt,
          v_genres, v_decades, v_team_cnt)
  ON CONFLICT ON CONSTRAINT game_history_code_started_key DO NOTHING  -- concurrent-race backstop
  RETURNING id INTO v_history_id;
  IF v_history_id IS NULL THEN                            -- lost the race; re-read and bail
    SELECT gh.id INTO v_history_id FROM game_history gh
     WHERE gh.game_code = p_game_code AND gh.started_at = v_started_at;
    RETURN v_history_id;
  END IF;

  INSERT INTO game_history_teams (game_history_id, name, score, joined_at)
  SELECT v_history_id, gt.name, gt.score, gt.joined_at
    FROM game_teams gt WHERE gt.game_code = p_game_code;

  INSERT INTO game_history_songs (game_history_id, round_number, song_id,
                                  song_title, song_artist, youtube_id, start_time)
  SELECT v_history_id, gr.round_number, gr.song_id,
         COALESCE(s.title, '(deleted song)'), COALESCE(s.artist, ''),
         COALESCE(s.youtube_id::text, ''), COALESCE(s.start_time, 0)
    FROM game_rounds gr LEFT JOIN songs s ON s.id = gr.song_id
   WHERE gr.game_code = p_game_code ORDER BY gr.round_number;

  RETURN v_history_id;
END $$;

-- Service-role only (mirror migration 020 lock-down).
REVOKE ALL ON FUNCTION archive_game(text) FROM PUBLIC;
-- (033 also REVOKEs EXECUTE from anon/authenticated and GRANTs it to service_role.)
```

### Error semantics

Never raises. Returns `NULL` (a no-op) when the game doesn't exist or played 0 rounds; returns the existing `game_history.id` when already archived; otherwise the new id. This lets both callers `PERFORM archive_game(...)` unconditionally.

### Idempotency

Idempotent on `(game_code, started_at)` — the existence check short-circuits a repeat call, and the `ON CONFLICT DO NOTHING` on the unique constraint is a backstop for the (vanishingly rare) concurrent end-game/sweep race. `game_code` alone is **not** unique over time (codes recycle after the TTL), which is why the key includes `started_at`.

### Callers

- `end_game` (§4) — before flipping status to `ended`.
- `cleanup_expired_games` (§5) — for every expiring game, before the delete.


## 5b. `mark_game_test`: flag a test game after the fact (service-role only)

Migration 051. `mark_game_test(p_game_code text, p_started_at timestamptz DEFAULT NULL) RETURNS integer`. Sets `is_test = true` on the live `game_secrets` row (so the later archive copies it) and on any `game_history` row with that code, narrowed to one start instant when `p_started_at` is given (codes recycle after the TTL). Returns how many rows it flagged. `SECURITY DEFINER`, EXECUTE revoked from `anon`/`authenticated`, granted to `service_role`. No HTTP caller: run it from the Supabase SQL editor or `supabase db query --linked` for a test game that `POST /games` didn't catch.

## 5c. `create_team_secret`: provision a per-team rejoin token (trigger)

Added in migration 046 (issue #183). A trigger function, **not** an RPC — it has no
HTTP caller and is not exposed to anon. It runs from an `AFTER INSERT` trigger on
`game_teams` (`trg_create_team_secret`), in the **same transaction** as the team insert,
so every team always has exactly one `team_secrets` row (its per-team `rejoin_token`) and
the two can never diverge. `SECURITY DEFINER` so it succeeds regardless of which role
inserts the team. Mirrors `create_game_secret` (mig 034, the `active_games` twin).

```sql
CREATE OR REPLACE FUNCTION create_team_secret() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO team_secrets (team_id, game_code)
  VALUES (NEW.id, NEW.game_code)
  ON CONFLICT (team_id) DO NOTHING;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_create_team_secret ON game_teams;
CREATE TRIGGER trg_create_team_secret
  AFTER INSERT ON game_teams
  FOR EACH ROW EXECUTE FUNCTION create_team_secret();
```

**Team rejoin has no anon RPC.** Unlike the manager-token host actions (which validate
the token inside SECURITY DEFINER functions), reconnecting a team is a pair of
cold-start-tolerant **FastAPI endpoints** off the buzzer hot path: `POST
/games/{code}/rejoin` (resolves the rejoin token back to the team row) and the
manager-token-gated `GET /games/{code}/teams/{team_id}/rejoin-token` (reveals it to the
host). Both read the anon-invisible `team_secrets` table with the service-role key; see
`api-contracts.md §2.3a / §2.8a` and `security-rls.md §1`.

### Idempotency

Idempotent per team via `ON CONFLICT (team_id) DO NOTHING`; a re-fired trigger or the
migration's one-time backfill of existing teams never double-inserts.

### Callers

- The `trg_create_team_secret` `AFTER INSERT` trigger on `game_teams`. No HTTP caller.

## 5d. `set_song_availability`: persist dead-video scan verdicts

Added in migration 045 (I-Liveness Phase 2, issue #248). Service-role only — called by
`POST /admin/songs/check-availability` when the admin scan runs with `commit=true`
(`backend/app/routers/admin_songs.py::_apply_verdicts_blocking`). Writes the
`songs.unavailable_at` flag that the auto-pickers (§3c random path, §3d) filter on, so a
confirmed-dead YouTube video never reaches a round.

```sql
CREATE OR REPLACE FUNCTION set_song_availability(
  p_flag_ids  uuid[],   -- oEmbed 404/403/401 verdicts: flag as unavailable
  p_clear_ids uuid[]    -- oEmbed 200 verdicts: restore to playable
) RETURNS TABLE(flagged integer, cleared integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public;
```

Behavior:
- Flagging sets `unavailable_at = now()` **only where it is currently `NULL`** — the
  timestamp records when the video was *first* confirmed dead, and a re-scan
  doesn't rewrite (or bump) already-flagged rows.
- Clearing sets `unavailable_at = NULL` **only where it is currently `NOT NULL`** — a
  restored (or transiently-404ing) video becomes eligible again; this self-healing is why
  a transient 404 can't permanently bury a good song.
- Ambiguous scan verdicts (`400`/`429`/`5xx`/timeout → `unknown`) are never passed in by
  the caller — the endpoint only sends definitive `404` (deleted) and `403`/`401` (private /
  embedding disabled) verdicts as `p_flag_ids` and `200`s as `p_clear_ids`, and sends no
  flags at all for a page where its known-good canary video also failed.
- Returns the counts of rows **actually changed** (surfaced as `flagged`/`cleared` in the
  endpoint's response). `NULL`/empty arrays are no-ops; unknown ids are ignored.
- No parameter DEFAULTs (mig-021 lesson: keep PostgREST named-arg routing unambiguous).

### Idempotency

Idempotent: re-flagging an already-flagged song or re-clearing an already-clear one changes
nothing and counts zero.

### Callers

- FastAPI `POST /admin/songs/check-availability` with `commit=true` (admin-gated) — run
  manually by the operator, and weekly by the dead-video-scan GitHub Actions cron
  (`.github/workflows/dead-video-scan.yml`, Mondays 06:17 UTC; it also maintains a
  `dead-videos`-labelled GitHub issue listing whatever it flags, and closes that issue
  once the catalog is clean again). Migration 045 REVOKEs EXECUTE from
  anon/authenticated (an anon grant would let anyone bury the whole catalog) and GRANTs
  it to service_role, per the migration-020 pattern.

## 5e. `save_catalog_song` for single-song admin writes

Migration 066 adds `save_catalog_song(p_song_id uuid, p_title text, p_artist text,
p_youtube_id text, p_start_time integer, p_release_year integer, p_genre_ids uuid[])`.
Pass `NULL` for `p_song_id` to create a song, or an existing song ID to update it.
The update replaces the genre links and clears `unavailable_at` only when the YouTube ID changes.
The function returns one row with the saved fields, genre metadata, and derived `is_soundtrack`.

The function rejects a null or empty genre array with `22023` and a missing update
target with `P0002`. Foreign-key and uniqueness violations roll back both the song
write and its genre links. The function runs with the caller's table privileges.
Migration 066 grants execution to `service_role` and revokes it from `PUBLIC`,
`anon`, and `authenticated`.

## 6. Function ↔ Caller Reference Matrix

| Function | Anon callable? | Service role callable? | Called by |
|---|---|---|---|
| `buzz_in` | ✅ | ✅ | Browser (team page) |
| `award_attempt` | ✅ (token-gated) | ✅ | Browser (manager page) |
| `release_buzz_lock` | ✅ (token-gated) | ✅ | Browser (manager page) |
| `select_next_song` | ✅ (token-gated) | ✅ | Browser (manager page) |
| `peek_next_song` | ✅ (token-gated, read-only) | ✅ | Browser (manager page) |
| `extend_game` | ✅ (token-gated) | ✅ | Browser (manager page) |
| `song_pool_counts` | ✅ (no token; read-only aggregate, SECURITY DEFINER since 053) | ✅ | Browser (create-game page) |
| `game_setlist` | ✅ (no token; read-only, songs of that game only) | ✅ | Browser (end-of-game setlist on host console and team phones) |
| `round_song` | ✅ (no token; read-only, one song of that game) | ✅ | Browser (host score panel, TV reveal) |
| `game_pool_summary` | ✅ (token-gated, read-only) | ✅ | Host console's progress line for a game from the host's own songs (`useSetlistProgress`: once on mount and on each round change, stops after zero rows or `PGRST202`) |
| `save_game_setlist` | ❌ | ✅ | FastAPI POST /games with a list, and `save_game_artists` (POST /games with artists) |
| `pick_next_pool_song` | ❌ | ✅ | Internal call from `select_next_song` + `peek_next_song` for a custom setlist game. No HTTP caller. |
| `record_song_demand` | ❌ | ✅ | FastAPI POST /games with a list, for the lines it could not match |
| `list_pickable_artists` | ✅ (no token; read-only: artist names, kinds and spellings, no count) | ✅ | Browser (Host page's Pick artists tab, `lib/artists.ts`) |
| `artist_pick_status` | ✅ (no token; read-only: ready plus a level, no count) | ✅ | Browser (Pick artists tab, `hooks/useArtistPickStatus.ts`) and FastAPI POST /games with artists |
| `save_game_artists` | ❌ | ✅ | FastAPI POST /games with artists |
| `artist_game_rule` | ❌ | ✅ | Internal call from `artist_pick_status` + `save_game_artists`. No HTTP caller. |
| `pickable_credits` | ❌ | ✅ | Internal call from `list_pickable_artists`, `artist_pick_status` + `save_game_artists`. No HTTP caller. |
| `start_round` | ❌ | ✅ | Internal call from `select_next_song`. No HTTP caller. |
| `end_round` | ❌ | ✅ | Internal cleanup from `start_round` (which `select_next_song` invokes). No HTTP caller. |
| `award_manager_bonus` | ✅ (token-gated) | ✅ | Browser (manager bonus picker) |
| `award_bonus` | ❌ | ✅ | `award_manager_bonus` and FastAPI POST /games/.../bonus |
| `end_game` | ❌ | ✅ | FastAPI POST /games/.../end |
| `cleanup_expired_games` | ❌ | ✅ | pg_cron (hourly), manual ops |
| `archive_game` | ❌ | ✅ | Internal call from `end_game` + `cleanup_expired_games`. No HTTP caller. |
| `set_song_availability` | ❌ | ✅ | FastAPI POST /admin/songs/check-availability with `commit=true` |
| `save_catalog_song` | ❌ | ✅ | FastAPI POST /admin/songs and PUT /admin/songs/{id} |
| `create_team_secret` | ❌ | ✅ | Trigger only (`AFTER INSERT` on `game_teams`). No HTTP caller. Team rejoin is a FastAPI endpoint, not an anon RPC. |

`buzz_in` checks the game code. Seven manager RPCs check the per-game token (migration 060 added `game_pool_summary`). The five read-only RPCs without a token return catalog counts, song metadata scoped to a game, or artist names and a coarse ready level (migration 062).

## 7. Why Functions, Not Just Direct UPDATEs?

You could implement these in FastAPI as raw SQL UPDATEs. We don't, because:

1. **Atomicity for `buzz_in`**: must be a single statement, server-side. A function is the cleanest way to express "atomic UPDATE + return current state."
2. **Race-free RPC for the browser**: the browser must call `buzz_in` directly to bypass Python cold starts. PostgREST exposes only functions and tables; complex logic needs a function.
3. **Encapsulation**: the function is the contract. Future implementations (e.g., adding tournament mode) can change internals without touching callers.
4. **Single-place enforcement of state-machine rules**: the `IF v_status = 'ended'` checks live in one place, not scattered across HTTP routes.
5. **Server-authoritative timestamps**: `now()` runs in the database, not the application. No clock-skew bugs.

The cost is some PL/pgSQL learning curve for the team. Worth it for the hot-path correctness alone.

## 8. What These Functions Don't Do

- **No authentication checks**. Auth lives at the layer above; RLS for anon, FastAPI's admin middleware for service-role calls.
- **No business-rule validation that depends on external state** (e.g., "is this song already played in this game?"). FastAPI does that before calling the RPC.
- **No transactional bundling beyond their own scope**. Each function is one transaction; cross-function bundling is the caller's job (rare; the boundaries are well-aligned).
- **No long-running work**. All functions complete in single-digit milliseconds.

## 9. Migration Notes

These functions are added in `db/migrations/005_rpc_functions.sql`. To modify a function in production:

1. Write a new migration file (e.g., `006_revise_buzz_in.sql`) with `CREATE OR REPLACE FUNCTION ...`.
2. Apply via `db-migrate` GitHub Actions workflow.
3. Deploy any caller code changes (FastAPI, frontend) to use the new contract.

`CREATE OR REPLACE` is safe for callers; it doesn't break existing transactions. But changing the **return type or parameter list** is a breaking change; coordinate with caller deploys.
