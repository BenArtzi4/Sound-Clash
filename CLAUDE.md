# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@.claude/rules/git-workflow.md
@.claude/rules/pull-requests.md
@.claude/rules/commit-messages.md
@.claude/rules/releases.md
@.claude/rules/ci-and-repo-config.md
@.claude/rules/dependencies.md
@.claude/rules/binary-assets.md
@.claude/rules/lessons-learned.md
@.claude/rules/changelog.md

## Project status

Sound Clash is a real-time multiplayer music-trivia buzzer game, live at `https://soundclash.org`. The DB (Postgres + PL/pgSQL), FastAPI backend, and React frontend are all shipped and in production.

**PL/pgSQL functions in `db/migrations/`**: `buzz_in` (mig 005, called direct from the browser), `award_attempt` (mig 016/021 — multi-buzz scoring, takes a manager-token argument and is called direct from the manager browser), `release_buzz_lock` (mig 018/021 — Continue round, also direct from the browser), `select_next_song` (mig 022 — picks an unplayed song from `selected_genres`, or from the game's song pool for a custom setlist game since mig 060, closes the prior round, and inserts the new one in one call; direct from the browser), `peek_next_song` (mig 029 — read-only twin of `select_next_song`'s random picker that returns a candidate next song WITHOUT advancing the round, so the Next-round tap can load the next YouTube video on the host's one visible player inside the gesture (until 2026-10-31 it fed a hidden standby player that prebuffered the song, removed because YouTube's embed rules forbid a hidden or second auto-playing player); direct from the browser, anon-callable, token-gated, returns zero rows when the pool is exhausted), `extend_game` (mig 039 — the "Keep playing +1h" TTL bump behind the manager console's expiry warning banner; sets `expires_at = GREATEST(expires_at, now()) + 1h`, direct from the browser, token-gated), `start_round` (service-role only, no HTTP caller — invoked from inside `select_next_song`), `end_round` (service-role only; nothing calls it today), `award_manager_bonus` (mig 055, token-gated direct +4), `award_bonus` (mig 014, service-role function used by the direct wrapper and REST endpoint), `end_game` (mig 005, FastAPI-routed), `cleanup_expired_games` (mig 005, pg_cron), `set_song_availability` (mig 045 — service-role only, persists dead-video scan verdicts into `songs.unavailable_at`; the `select_next_song`/`peek_next_song` random pickers skip flagged songs, the explicit `p_song_id` override doesn't), `pick_next_song` (mig 048, rewritten in 049 — internal-only, revoked from anon: the picker that both `select_next_song`'s random path and `peek_next_song` call; genres stay within 2 songs of each other, never the same genre twice in a row while another has songs, no artist again within 8 rounds, and artists heard less preferred), `song_artist_keys` (mig 049 — internal-only: splits `songs.artist` into its credited artists for the `songs.artist_keys` STORED generated column the picker reads), `mark_game_test` (mig 051 — service-role only: flags a test game that `POST /games` didn't catch; `POST /games` itself sets `game_secrets.is_test` for headless / non-browser clients and the `X-Sound-Clash-Test` header, and `archive_game` copies it into `game_history.is_test`), `song_pool_counts` (mig 052 — read-only SQL function, SECURITY DEFINER since mig 053, anon-callable with no token: playable songs per (decade, genre set), which the create page sums to warn of an empty or a small mix (it shows no song count) and to disable Create on an empty mix; it mirrors `pick_next_song`'s eligibility, so change both together), `game_setlist` and `round_song` (mig 053 — read-only SECURITY DEFINER, anon-callable with no token: the songs a game played, in round order, and one of them, scoped by the game code and falling back to the newest `game_history` archive with that code once the game is swept; the browser's only way to read song metadata for the setlist, the host score panel and the TV reveal, since migration 054 revoked anon's SELECT on `songs` / `song_genres`), `game_pool_summary` (mig 060 — read-only SECURITY DEFINER, anon-callable, token-gated: a custom setlist game's list size and how many songs of each tier are left, for the host console; zero rows for a genre game), `pick_next_pool_song` and `save_game_setlist` (mig 060 — service-role only: the custom-game picker that `select_next_song`/`peek_next_song` call instead of `pick_next_song` when the game has a `game_setlists` row, the host's list before same-artist songs, and the backend's one-call writer of a game's song pool and its `ready` flag), `record_song_demand` (mig 061 — service-role only: counts the list lines the catalog lacks in the durable, operator-only `song_demand` queue, next to the durable, private `artist_aliases` table; a key repeated in one call counts once), `list_pickable_artists` and `artist_pick_status` (mig 062 — read-only SECURITY DEFINER, anon-callable with no token: the Pick artists tab's list of names (key, most common spelling, kind `film`/`he`/`en`, other spellings; no count column) and a choice's `ready` plus a coarse level; neither returns a song or a song count), `artist_game_rule`, `pickable_credits` and `save_game_artists` (mig 062 — service-role only: the ready rule's numbers (minimum songs, minimum artists, levels), held there alone, so no other file repeats them; the playable songs and the artists each counts for, with the durable, private `artist_whole_names` table keeping a one-act credit whole; and the backend's writer of an artist game's pool, every song tier 1 through `save_game_setlist`, refusing a choice that is not ready). Migration 020 explicitly REVOKEs anon EXECUTE on the backend-only RPCs as defense-in-depth against hosted-Supabase's auto-grant. Migration 023 retired the un-tokenised legacy overloads of `award_attempt`/`release_buzz_lock` once the new direct-RPC path was stable.

**FastAPI app under `backend/app/`**: routers `health`, `genres`, `games` (only `POST /games` (from genres, from a pasted list matched again through `services/setlist_reader.py` and saved with `save_game_setlist`, or from chosen artists checked with `artist_pick_status` and saved with `save_game_artists`), `POST /games/.../teams`, `POST /games/.../bonus`, `POST /games/.../end`, `DELETE /games/.../teams/.../`), `setlists` (only `POST /setlists/check`: matches a host's pasted song list against a 10-minute catalog snapshot, `services/setlist_catalog.py`, and answers titles and artists only; the text is parsed before the snapshot loads), `admin_songs`. The supabase-py service-role client wrapper, slowapi rate limits, the bulk-CSV importer (idempotent on `youtube_id`). The `/select-song`, `/end-round`, and `/attempt` REST endpoints are gone — those flows are direct-RPC from the browser now. Auth has two flavours: `require_admin` (constant-time `X-Admin-Password` check, gates `/admin/songs/*` only) and `require_manager_token` (per-game uuid stored in `game_secrets` — moved off `active_games` by mig 034 so anon can't read it over Realtime — presented as `X-Manager-Token`, gates the host-only REST endpoints that remain).

**React + Vite SPA under `frontend/src/`**: anon-key Supabase client (`lib/supabase.ts`), three-table Realtime subscription with idempotent reducer (`hooks/useGameChannel.ts`), browser-direct PostgREST RPCs (`hooks/useBuzzer.ts`, `hooks/useManagerActions.ts`, `hooks/useSelectNextSong.ts`, `hooks/useSetlistProgress.ts`, `hooks/useArtistPickStatus.ts`), `usePlayerReady` / `useServerTime` helpers, the `BuzzButton` / `YouTubePlayer` components, the six pages (Home, JoinTeam, TeamGameplay, ManagerCreateGame, ManagerConsole, Display) plus How to play and the data-driven search `LandingPage` (words in `src/seo/landing/`); ManagerCreateGame is one route, `/manager/create/:source?`, whose `MusicSourceSwitch` opens Genres (`/manager/create`), My own list (`/manager/create/list`: the lazy `SetlistPanel` + `SetlistHelp`, a pasted song list checked with `POST /setlists/check`) or Pick artists (`/manager/create/artists`: the lazy `ArtistPanel` + `ArtistReadyLine`, one chunk through `components/ArtistTab.ts`; the names from `list_pickable_artists` and the ready sign, the `ReadySign` sound bars, from `artist_pick_status`, both read through `lib/artists.ts`; no song count on the tab); per-game manager-token storage (`lib/managerToken.ts`, localStorage), the typed REST wrapper in `lib/api.ts` for the remaining FastAPI calls, the build-time prerender of the content pages (`src/entry-server.tsx` + `scripts/prerender.mjs`: their HTML ships with the real page markup, which `main.tsx` hydrates; also writes the sitemap, `llms.txt` and `llms-full.txt`; see `docs/seo.md`), and the `_headers` CSP + `_redirects` per-game rewrites plus the exact `/manager/create/list` and `/manager/create/artists` lines (no catch-all: unknown URLs get a real 404) plus the PWA assets (`manifest.webmanifest`, the cache-nothing `sw.js` registered from `main.tsx`, and `icons/`) in `frontend/public/`. The manager scoring buttons (Correct Song / Correct Artist / Wrong) and the Next Round / Start Game button all fire an optimistic toast before awaiting the RPC, so click-to-feedback latency is effectively zero. `frontend/index.html` ships `<link rel="preconnect">` hints to `www.youtube.com` and `i.ytimg.com` so DNS/TLS to YouTube is warm by the time the player mounts.

**CI gates**: buzz race test (10 concurrent calls → 1 winner, 100×) is the headline DB-side gate; backend gate is line coverage ≥ 90% on `backend/app/`; frontend gate is `vitest run --coverage` plus a Playwright multi-context smoke and a manual three-tab smoke. The improvement plan and its phases are tracked in `docs/planning/`; never assume a feature exists in code just because docs describe it.

## Architecture: the one thing to understand first

The system has a hard requirement of **<200ms buzzer latency on free hosting**, and we extend that to every per-round manager click. Render's free tier has 2–30s cold starts, so **Python is deliberately not in any user-perceived hot path**. Instead:

- The buzzer is a **Postgres PL/pgSQL function** (`buzz_in`) called directly from the browser via Supabase PostgREST RPC. Postgres performs the atomic conditional UPDATE; Supabase Realtime fans the row change out to all clients over WebSocket.
- The manager scoring buttons (Correct Song / Correct Artist / Wrong / Continue round) call `award_attempt` / `release_buzz_lock` direct via PostgREST too — the functions validate the per-game `manager_token` argument (mig 021). The Bonus picker calls `award_manager_bonus` with the selected team (mig 055).
- "Next round" / "Start game" calls `select_next_song` direct via PostgREST (mig 022); the function picks an unplayed song, closes any open prior round via `start_round`, and inserts the new one in one round-trip.
- **FastAPI on Render** only handles cold-start-tolerant work that happens at most once or twice per game: `POST /games` (create), `POST /setlists/check` (the create page's song-list check), `POST /games/.../teams` (join), `POST /games/.../bonus` (compatibility), `POST /games/.../end`, `DELETE /games/.../teams/...`, and the admin song catalog (`/admin/songs/*`). It uses the Supabase service-role key server-side.
- **Browsers** use the Supabase anon key. Thirteen RPCs are anon-callable (`buzz_in`, `award_attempt`, `award_manager_bonus`, `release_buzz_lock`, `select_next_song`, `peek_next_song`, `extend_game`, `game_pool_summary`, `song_pool_counts`, `game_setlist`, `round_song`, `list_pickable_artists`, `artist_pick_status`); the first eight validate either the game-code or the `manager_token` inside the SECURITY DEFINER function body, `song_pool_counts` is a read-only count, `game_setlist` / `round_song` return song metadata only for songs the given game played, and `list_pickable_artists` / `artist_pick_status` are read-only and return artist names, kinds and spellings, or `ready` plus a coarse level, never a song or a count. The browser reads songs only through `game_setlist` / `round_song` (`lib/songMetadata.ts`): migration 054 dropped anon's policies on `songs` / `song_genres` and revoked SELECT from anon and authenticated, so the anon key can't read the catalog (`genres` stays readable). The remaining RPCs are revoked from anon by migration 020 as defense-in-depth. Hosting is open: `POST /games` is unauthenticated and returns the per-game `manager_token`; the host's browser stores it in localStorage and presents it as `X-Manager-Token` on the few host-only REST endpoints (compatibility Bonus / End game / Kick team) and as the `p_manager_token` argument on the manager direct-RPCs. The single env-var admin password (`X-Admin-Password`) gates only the durable song catalog. No JWTs, no user accounts.
- **Ephemerality**: `active_games`, `game_teams`, `game_rounds` auto-delete 4 hours after game creation via `pg_cron`; the host can push the deadline out in 1-hour steps from the console's expiry banner (`extend_game`). `songs`, `genres`, `song_genres` are durable.
- **Audio is YouTube-only**: the catalog stores `youtube_id` + `start_time`; the browser uses the YouTube IFrame Player. No object storage.

Any change that puts Python in the buzzer path, or that adds a state-management library / object storage / user-account system, contradicts the architecture; flag it before implementing. Full reasoning in `docs/realtime-design.md`; component map in `docs/architecture.md`.

## Repo layout

```
backend/         FastAPI app (Python 3.11). Source in app/. Tests live in ../tests/backend.
frontend/        React 18 + TS + Vite SPA.
db/migrations/   Numbered, idempotent SQL files. CI runs them twice to verify idempotency.
db/seed/         One-time seed data (e.g., genres).
tests/db/        pytest + testcontainers-postgres (needs Docker).
tests/backend/   pytest + httpx against FastAPI.
tests/e2e/       Playwright; separate package.json.
tests/smoke/     Post-deploy manual checks.
docs/            The spec. Code that contradicts a doc must update the doc in the same PR.
.github/workflows/  CI. Do not modify without asking (see ci-and-repo-config rule).
```

## Commands

Backend (`cd backend`, venv activated, `pip install -e ".[dev]"` once):
- `uvicorn app.main:app --reload --port 8000`: dev server.
- `ruff check .` / `ruff format .`: lint / format.
- `mypy app`: type-check (strict mode is on).
- `pytest`: runs `tests/backend` and `tests/db` (per `pyproject.toml` `testpaths`).
- `pytest -k <pattern>`: single test/subset. `pytest -m "not slow"` skips slow tests. `pytest -m stress` runs the race-test stress loop.
- `pytest --cov=app --cov-branch --cov-report=term-missing`: coverage. CI bans `# pragma: no cover` in `app/`.

Frontend (`cd frontend`):
- `npm run dev`: Vite dev server on :5173.
- `npm run lint` / `npm run format` / `npm run typecheck`.
- `npm run test` (watch) / `npm run test:run` (single) / `npm run test:coverage`.
- `npm run test:e2e`: runs Playwright from `tests/e2e/` (requires local stack running).
- `npm run build`: runs `tsc -b` then `vite build`.

Database / Supabase (repo root):
- `supabase start` / `supabase stop` / `supabase db reset`: local stack via Docker.
- `./db/migrate.sh local`: apply migrations to running local Supabase. Migrations **must be idempotent** (`CREATE TABLE IF NOT EXISTS`, `CREATE OR REPLACE FUNCTION`, `DROP POLICY IF EXISTS ... ; CREATE POLICY ...`).

E2E (`cd tests/e2e`, one-time `npm install && npx playwright install`):
- `npm test`: full suite. `npm test -- --ui` interactive. `npm test <spec>` single.

## Conventions enforced by CI

- Backend: `ruff check`, `ruff format --check`, `mypy app`, `pytest --cov-fail-under=90` (line coverage on `backend/app/`; see `docs/testing-strategy.md` §5).
- Banned in `app/`: `# pragma: no cover`. Banned in `frontend/src/`: `it.skip` / `test.skip`.
- Frontend: `eslint`, `tsc --noEmit`, `vitest run --coverage`. No state-management libraries (React state + Supabase Realtime only). No CSS-in-JS. `any` requires a `// reason` comment.
- Migrations rerun by CI to verify idempotency. Schema/RPC/RLS changes must update `docs/data-model.md` / `docs/rpc-functions.md` / `docs/security-rls.md` in the same PR.

## Documentation as spec

`docs/` is authoritative; code disagreeing with docs is a bug in one or the other. Useful starting points:
- `docs/architecture.md`: overview + links to depth.
- `docs/realtime-design.md`: buzzer hot path, race correctness, latency budget.
- `docs/rpc-functions.md`: the PL/pgSQL functions (`buzz_in`, `award_attempt`, `release_buzz_lock`, `select_next_song`, `start_round`, `end_round`, `award_manager_bonus`, `award_bonus`, `end_game`, `cleanup_expired_games`).
- `docs/api-contracts.md`: REST + Realtime wire format.
- `docs/security-rls.md`: auth, RLS, threat model.
- `docs/local-development.md`: full dev setup + Windows notes + troubleshooting.
- `docs/testing-strategy.md`: what to test, where, and the CI gates.
- `docs/planning/README.md`: the improvement plan — current status, backlog, phased roadmap ([NEXT-SESSION.md](docs/planning/NEXT-SESSION.md) is the live handoff).
