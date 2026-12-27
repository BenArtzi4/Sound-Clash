# Sound Clash: Realtime Design

This is the central design document of the rewrite. It describes how the system achieves <200ms buzzer latency on a free-tier infrastructure that has no always-on Python WebSocket server. Every other doc references this one for the details below.

## 1. The Problem in One Paragraph

A buzzer game is hard to build on free hosting because the buzzer needs:
1. **Atomic single-winner ordering**: when two teams tap within milliseconds, exactly one wins.
2. **Server-authoritative timestamps**: clients can't be trusted to order themselves.
3. **Low fan-out latency**: all clients see the lock within ~200ms of the press.
4. **Always-available endpoint**: no cold starts in the press path.

Free-tier Python (Render free / Cloud Run scale-to-zero) violates #4 with multi-second cold starts. Free-tier WebSocket platforms either limit connections (Pusher: 100) or burn through quotas. The current architecture (FastAPI WebSocket service in-process broadcast) cannot cost-effectively run 24/7 for free.

## 2. The Resolution: Take Python Out of the Hot Path

| Concern | Old (FastAPI WS) | New (Supabase Realtime + Postgres RPC) |
|---|---|---|
| Atomic lock | Python in-memory `if buzzed_team is None` check | Postgres conditional UPDATE: `WHERE buzzed_team_id IS NULL` |
| Timestamp authority | Python `datetime.utcnow()` | Postgres `now()` |
| Fan-out | `asyncio.gather(send_to_each_client)` | Postgres replication → Supabase Realtime |
| Endpoint availability | Always-on Python WS server | Supabase PostgREST (always on, no cold start) |
| Hot-path latency | ~50–200ms (with warm process) | ~80–180ms (RTT-bound) |
| Idle cost | $$ per month | $0 |

The browser calls Postgres directly via PostgREST; Python is never in the buzz path.

## 3. The Hot Path, Step by Step

```
┌────────────┐  1. supabase.rpc('buzz_in', { p_game_code, p_team_id, p_round_id })
│ Browser    │ ─────────────────────────────────────────────────────────┐
│ (team tab) │                                                          │
└────────────┘                                                          ▼
                                                          ┌──────────────────────┐
                                                          │  Supabase PostgREST  │
                                                          │  /rest/v1/rpc/buzz_in│
                                                          └──────────┬───────────┘
                                                                     │
                                                                     ▼
                                                  ┌────────────────────────────────────┐
                                                  │  Postgres: buzz_in() PL/pgSQL       │
                                                  │  UPDATE active_games               │
                                                  │     SET buzzed_team_id = p_team_id, │
                                                  │         locked_at = now()          │
                                                  │   WHERE game_code = p_game_code    │
                                                  │     AND status = 'playing'         │
                                                  │     AND current_round_id = …       │
                                                  │     AND buzzed_team_id IS NULL     │
                                                  │  RETURNING ...                     │
                                                  └────────────────┬───────────────────┘
                                                                   │  (row replicated)
                                                                   ▼
                                              ┌──────────────────────────────────────┐
                                              │  Supabase Realtime broadcast         │
                                              │  postgres_changes event              │
                                              └────┬──────────────┬──────────────┬───┘
                                                   │              │              │
                                                   ▼              ▼              ▼
                                             ┌─────────┐    ┌─────────┐    ┌─────────┐
                                             │ Manager │    │ Display │    │ Other   │
                                             │ tab     │    │ tab     │    │ teams   │
                                             └─────────┘    └─────────┘    └─────────┘
```

The pressing team can render the result as soon as `buzz_in` returns. A reply that arrives after the client observed a lock change or round advance cannot restore the old lock. Migration 058 also lets the committed winning write reach the room on the private `buzz:{game_code}` Broadcast channel. The message carries the public game row, its monotone `buzz_revision`, and its stable `buzz_attempt_id` (migration 059). The host sends that ID when judging or releasing the lock. Adding it uses the same winning update and Broadcast message. Postgres Changes still fans out all game, team, and round writes. The reducer compares revisions and round numbers before applying game rows from either transport or a snapshot. A late copy of a winning row cannot replace an observed clear, newer winner, or round advance. If a lock arrives before its team or round, the client requests a snapshot so the host can score it. The reconnect and polling snapshots repair events missed by both transports.

The existing commit-timestamp fan-out telemetry still measures Postgres Changes. The paired Chromium harness measures the receipt and render estimates for both paths on the same write.

### Latency budget (typical, EU user → eu-central-1 Supabase)

| Hop | Time | Notes |
|---|---|---|
| Browser → Supabase TLS handshake (reused) | 0–10 ms | Connection kept alive |
| Browser → Supabase API RTT | 30–60 ms | Geographic |
| PostgREST dispatch + UPDATE | 5–15 ms | In-memory MVCC, single row |
| Replication slot pickup | 10–30 ms | Realtime worker polls slot |
| Realtime → other subscribers | 30–80 ms | WebSocket fan-out |
| **Caller round-trip** | **45–85 ms** | Buzzer team sees confirmation |
| **Other clients see lock** | **75–195 ms** | Fan-out total |

**Worst-case acceptable**: ~250ms in adverse network conditions. **Hard fail threshold**: >500ms; investigate.

## 4. Race Correctness

### Why the conditional UPDATE is atomic

Postgres MVCC + row-level locking guarantees:

1. Two concurrent calls to `buzz_in(p_game_code='ABCDEF', ...)` both attempt to UPDATE the same row.
2. Postgres acquires a row lock. The first transaction proceeds; the second blocks.
3. The first sees `buzzed_team_id IS NULL`, sets it to its team, commits. Lock released.
4. The second now reads the post-commit snapshot: `buzzed_team_id` is non-null. The `WHERE buzzed_team_id IS NULL` predicate matches zero rows. UPDATE returns "0 rows affected."
5. The PL/pgSQL function detects this via `IF NOT FOUND` and returns `locked: false` with the holder if the round still matches.

This is well-trodden Postgres territory. No advisory locks, no `SELECT FOR UPDATE`, no application-level coordination needed.

### Stress test (Phase 3 exit criterion)

```python
# tests/db/test_buzz_in_race.py
async def test_concurrent_buzz_one_winner():
    game_code = await create_test_game()
    round_id = await start_test_round(game_code)
    team_ids = [await create_test_team(game_code) for _ in range(10)]
    results = await asyncio.gather(*[
        rpc_buzz_in(game_code, team_id, round_id) for team_id in team_ids
    ])
    winners = [r for r in results if r["locked"]]
    assert len(winners) == 1
```

This test is required to pass 100 consecutive runs before merging Phase 3.

### Round advances and final standings

The tap carries the UUID of the round on the team screen. When a round advance commits first, Postgres rechecks the buzz UPDATE against the new game row and rejects the previous round's press. When the press commits first, it claims the old round and the advance clears that lock. The winner and losers keep the same response behavior within one round. [Postgres transaction isolation](https://www.postgresql.org/docs/current/transaction-iso.html)

`award_attempt`, `release_buzz_lock` and `select_next_song` take an advisory transaction lock keyed by game code. Migration 065 makes `award_bonus`, `end_game` and `cleanup_expired_games` use that lock too. The final snapshot includes host actions that committed before it. A host action waiting on a finished game rechecks state and rejects its write. The buzzer path uses only the conditional update on `active_games`.

## 5. Subscribing to Game State

Each browser opens **one Realtime channel per game** and subscribes to three table change streams (filtered by `game_code`):

- `active_games`: the live game row (status, current round, buzz state)
- `game_teams`: team list and scores
- `game_rounds`: round history (used for "song already played" enforcement and the round info card)

The frontend reduces these change streams into a derived state object:

```ts
interface GameState {
  game: ActiveGame;            // active_games row
  teams: Map<string, Team>;    // keyed by team id
  rounds: GameRound[];         // sorted by round_number
  currentRound: GameRound | null;  // resolved from game.current_round_id
}
```

State updates are applied in the order Realtime delivers events. Postgres replication is ordered per row, but cross-table ordering is not guaranteed. The frontend's reducer is idempotent: applying the same event twice is a no-op.

**Round-advance derivation (cross-table redundancy, issue #254).** `start_round` (the only writer that inserts `game_rounds` rows) inserts the new round row and updates `active_games` (`status='playing'`, `round_number`, `current_song_id`, `current_round_id`, `buzzed_team_id = NULL`, `locked_at = NULL`) in ONE transaction — so the two Realtime events are redundant descriptions of the same transition. The reducer exploits that: a `game_rounds` INSERT whose `round_number` is strictly ahead of the local game row derives the full `active_games` transition on the spot, instead of depending on the `active_games` UPDATE event arriving. Realtime never replays a lost event; before this derivation, a client that missed that UPDATE kept the previous round's buzz lock (the button read "SOMEONE ELSE BUZZED" in a fresh round) until the backstop resync. The strict `>` guard makes it order-independent (when the UPDATE arrives first, the game row is already ahead and the derivation no-ops) and makes a re-delivered INSERT of the in-progress round harmless (it can never re-null a live buzz lock). If `start_round`'s transaction shape ever changes, this derivation in `gameReducer` must change with it.

### Song loading signal (Realtime Broadcast, 2026-12-20)

The wait between the host's Next round tap and the music is the host device's YouTube load (7,012 real starts, 20 Nov to 20 Dec 2026: median 0.89 s, p95 3.6 s, 6.4 % over 3 s), and teams could not tell "loading" from "playing". So the host tells the room. The signal is Realtime **Broadcast** on the same public `game:<code>` channel the three table streams use. There is no database change and no RPC.

| Event | Payload | Sent by the host when |
|---|---|---|
| `song_loading` | `{ round_number }` | a Next round / Start game requests the round's load (`useHostPlayer.loadSongIntoPlayer`): in the tap on the peek path, after `select_next_song` on the fallback path |
| `song_playing` | `{ round_number }` | that load reaches PLAYING, the player errors on it, the 8 s song-start timeout fires, or the start is dropped (the round RPC failed, or the next round superseded it). At most one per `song_loading` |

Every client binds both events inside `openGameChannel()`, so a rebuilt channel (§7) keeps them, and keeps the last one heard with its local receive time (`useGameChannel().songSignal`). The host sends only while its channel is `joined`; otherwise it skips (realtime-js would fall back to a REST call). Broadcast is `self: false`, so the host never hears itself.

The team phones (a line over the bottom of the buzz area) and the Display (inside the countdown's reserved `timerSlot`, which is empty until a buzz, so the board never moves) show **"Song loading…"** only between a `song_loading` and its `song_playing` for the round on screen, and only after 2 s (`SONG_LOADING_SHOW_DELAY_MS`), so normal starts never flash it. Of 7,245 real starts (30 days to 20 Dec 2026), 41.6 % took over 1 s but only 11.3 % over 2 s; the maintainer chose 2 s (it was 1 s in #511). Rules in `lib/songLoading.ts`; the clock and the buzz memory in `hooks/useSongLoading.ts`. It fails safe both ways:

- It hides on `song_playing` for the round, on any buzz lock (and stays hidden for that round once a lock was seen), on a new round, and 12 s after the `song_loading` (`SONG_LOADING_FAIL_OPEN_MS`) even if `song_playing` never comes.
- An event for another round is ignored. A frame without a whole `round_number` between 1 and 10,000 is dropped.
- An old host bundle sends nothing, so nothing shows. A lost event can only make the message leave early, or when the timer runs out.
- **It is a message only.** Buzzing never waits for it: `buzz_in`, `useBuzzer` and the BUZZ button's enabled state do not read it.

Cost: two small broadcast messages per round, delivered to every client in the game (about 2 × (teams + 2) Realtime messages a round).

## 6. Initial State and Reconciliation

When a client subscribes, it does NOT automatically receive a snapshot of current state; Realtime only forwards future changes. Therefore:

```ts
// 1. Subscribe (sets up the channel; will start receiving events)
const channel = supabase.channel(`game:${gameCode}`).on(...).on(...).on(...);

// 2. Wait for SUBSCRIBED status
channel.subscribe(async (status) => {
  if (status !== 'SUBSCRIBED') return;

  // 3. Now fetch the current state. Any events that happened between
  //    SUBSCRIBED and this fetch will be applied via the reducer when
  //    they arrive (idempotent), so no race window.
  const game = await supabase.from('active_games')
    .select('*, game_teams(*), game_rounds(*)')
    .eq('game_code', gameCode)
    .single();
  initState(game.data);
});
```

The order matters: subscribe first, then fetch. If we fetched first then subscribed, events between fetch and subscribe would be lost.

**Pre-hydrate for a faster first render.** In addition to the authoritative fetch above, the client fires one *pre-hydrate* fetch immediately on mount, in parallel with the WebSocket handshake, so the BUZZ button renders a full round-trip sooner instead of waiting the ~300-800ms for `SUBSCRIBED`. The pre-hydrate is deliberately *non-authoritative*: it only paints an early snapshot. It does **not** open the event gate (`hydrated` stays `false`, so live events keep queuing), and if it resolves after the authoritative `SUBSCRIBED` fetch it drops its now-stale snapshot instead of overwriting newer state. The `SUBSCRIBED` fetch (and the periodic backstop) remains the single source that opens the gate and drains the queued events — so the subscribe-first-then-fetch guarantee above is untouched: live events are always applied on top of the authoritative snapshot, never reverted by a hydrate. The gate only opens on a fetch that actually **succeeded**: a failed authoritative fetch surfaces an error but keeps events queuing for the next attempt (re-`SUBSCRIBED`, backstop tick, or visibility resume), rather than letting them dispatch against empty state and vanish. The queue is capped (500 events); on overflow the backlog is dropped **and** a fresh authoritative fetch is requested, whose full snapshot supersedes everything dropped — so an overflow is a resync, not a silent loss. See `frontend/src/hooks/useGameChannel.ts`.

**Overlapping snapshots.** Once the client applies a snapshot, it discards results from snapshots started earlier. Realtime still renders immediately while a snapshot is in flight. The snapshot keeps live changes received during its read for each affected row and repairs missed updates on other rows. A live round insert can still advance the game if its game-row update was missed. If a live frame shows a held lock and the snapshot shows a clear, one background read checks for a dropped unlock. The regular backstop cadence and buzzer RPC are unchanged. Once the game is gone, pending snapshots are discarded so the final board stays visible.

**Backstop cadence (lock-aware, issue #254).** The periodic backstop re-hydrate runs every 60s in the quiet state and tightens to **15s while the local state holds a buzz lock** (`buzzed_team_id != null`). A stale lock is the one desync no user action can fix — the button is dead and `buzz_in`'s client-side guard refuses to fire — and two of the lock-clearing writes (`release_buzz_lock`, `award_attempt`'s wrong branch) emit no redundant Realtime signal, so time is their only recovery. A stale *unlocked* view self-corrects on the next press (the RPC returns the true winner; if the round on screen is over it returns no winner, and the phone re-reads the game at once), so the quiet state keeps the cheap 60s cadence. `HYDRATE` no-ops when nothing changed, so the tight cadence costs ~3 REST queries per 15s per client only while a buzz is being judged. When a backstop tick finds a different lock than the one held locally, it applies the snapshot at once. It logs a `stale_buzz_lock_resynced` warning only if the repaired value then fails to arrive over Realtime within 3 s (`STALE_LOCK_CONFIRM_MS`). That warning records a local state repair without a matching Realtime observation. The wait matters (issue #361): a poll often reads a lock-clear that committed a moment earlier, and its response beats the clear's Realtime frame, which takes ~150-900 ms. Warning straight away reported that ordinary fan-out lag as a drop. All nine warnings sampled before the change were this race, none a real loss. A visible client also uses the 15s cadence when its Realtime channel reports a disconnect, so a display or team can catch up on missed points through a snapshot while the socket reconnects.

**A socket that went silent (December 2026).** A socket can die without closing: no close frame and no error, the status stays `subscribed`, REST still works. It happens on a phone with a poor link, and it can hit several devices at once (in game 95W5WW the host, the display and two phones went silent in the same seconds while two other phones kept receiving; whether their Wi-Fi or one Realtime node was at fault is not known). realtime-js notices at an unanswered heartbeat. Its default interval is 25 s and it waits the same again for the reply, so detection took 25-50 s. In the week to 27 December 2026 that was the cause of 9 of 13 `stale_buzz_lock_resynced` warnings, and one host could not see a real buzz for 20 s. Three rules now cover it:

- **Heartbeat every 10 s** (`REALTIME_HEARTBEAT_MS` in `frontend/src/lib/realtimeHealth.ts`, set on the client in `lib/supabase.ts`): a dead socket is found in 10-20 s and rejoined about 3 s later. Not shorter, because the library's join timeout is also 10 s. Heartbeats are not billed Realtime messages.
- **A lock from `buzz_in` that Realtime does not echo is read from the database.** `useBuzzer` paints the `buzz_in` reply at once as a guess with a 2.5 s life. If no echo came after 1.5 s (`UNCONFIRMED_LOCK_REFRESH_MS`; a normal echo takes 150-900 ms) it asks for one snapshot. A real lock then lives in the game state, so the winning team keeps "YOU BUZZED" and the 15 s lock cadence runs. Before, the guess expired, the button went back to "BUZZ" while the database still held the lock, and the team pressed again.
- **Suspect watch.** A `resync` snapshot (backstop tick or `refresh()`) that shows a different lock or round than the local game starts a 3 s wait (`STALE_LOCK_CONFIRM_MS`). If Realtime did not deliver that state, the channel is up, and no frame of any kind arrived, the hook stops trusting the socket: the backstop reads the game every 5 s (`SUSPECT_RESYNC_INTERVAL_MS`) for 30 s after the last such proof (`SUSPECT_WATCH_MS`). The watch ends at once on any Realtime frame (a table change or a Broadcast) and on `SUBSCRIBED`. It does not run while the channel is known to be down; that state keeps the 15 s cadence, so an outage for everyone does not triple the REST load. Cost: at most 6 snapshots per proof per client.

The backstop is one 5 s timer: every tick while suspect, every 3rd tick (15 s) for a held lock, a known disconnect, a recent resume or a snapshot still owed (below), every 12th tick (60 s) otherwise.

**A snapshot that gets no answer (December 2026).** On a phone whose network was stuck each read hung for 40-90 s, and because the backstop started a new snapshot on every due tick, more than 25 were in flight at once. Three rules:

- Each snapshot (its three reads together) has 20 s (`SNAPSHOT_TIMEOUT_MS`; normal reads take 0.1-0.3 s, and the slowest one that still succeeded in the week to 27 December 2026 took 10.1 s, so the limit is twice that). One that times out is a failed snapshot like any other: an authoritative one keeps the event gate closed and surfaces the error, and the next trigger reads again.
- A backstop tick is skipped while the previous backstop snapshot is still in flight, for at most 10 s (`BACKSTOP_WAIT_MS`): the 15 s lock poll still goes out behind a read that hangs, and at most two timer reads are in flight. Only the timer waits. The `SUBSCRIBED` and visibility-resume snapshots, `refresh()` and the check of an unlock always read at once.
- From the start of an authoritative snapshot until it (or a newer one) is applied, the backstop runs at its 15 s cadence, not 60 s. Otherwise a rejoin whose read hung or failed left the page on `subscribed` with an old round for up to a minute. An older read that lands late does not count.

## 7. Reconnection

`supabase-js` (realtime-js over the phoenix socket) reconnects the WebSocket by itself (10 ms to 5 s steps) and rejoins errored channels (1 s, 2 s, 5 s, then every 10 s). Missed events during disconnect are NOT replayed; Realtime is not durable.

The recovery strategy:

1. On every `SUBSCRIBED` (the first join and each rejoin), the frontend re-fetches the full game state (same query as initial fetch).
2. The reducer overwrites local state with the fresh fetch, so scores, the round and the buzz lock are the database's, whatever was missed.
3. Future events apply on top.
4. While the channel is down, a visible client polls the same snapshot every 15 s (§6, backstop cadence).

**When realtime-js does not come back by itself** (December 2026). Production telemetry for 13-19 December logged 116 channel drops in 38 games; 103 were on phones, and about half followed a spell in the background (screen lock, app switch), when the phone froze the page and its socket. realtime-js recovered most of them within a minute, but not all. Two cases in its source never come back by themselves:

- Its `pagehide` handler closes the socket "cleanly" and reopens it only on a matching `pageshow`; its visibility handler skips a clean close. A page that gets `pagehide` and later runs again without that `pageshow` has no socket for good. (A reconnect timer that fires while the page is hidden also closes the socket, but that close is not clean, so the visibility handler reconnects when the page is back.)
- It never rejoins a channel the server closed (`CLOSED`).

Which of these the stuck phones hit is not proven yet; the `reason` and `socket` fields below will show it. Such a client stayed on the 15 s poll for good: one live player (Facebook in-app browser) did for 6+ minutes after 7 minutes in the background. A 2026-12-20 test on the production project (synthetic `pagehide`, then `visibilitychange` with no `pageshow`) showed the old hook never got a socket back, so every event reached the page 13-14 s late through the poll; with the check below a new socket opened 2 s after the page came back. So `useGameChannel` runs its own check:

- `REALTIME_RECOVERY_GRACE_MS` (10 s) after a drop, then 15 s, 30 s, 60 s and every 120 s after that (each wait up to 20 % longer at random, so clients that dropped together do not all rebuild at the same moment), while the page is visible and the device is online: a closed socket is reopened (`supabase.realtime.connect()`); a closed channel, or one still down at the second check, is removed and built again (game channel and, if open, the `buzz:` channel). While the old channels are still leaving, nothing opens a `buzz:` channel (realtime-js would hand back the leaving one); the rebuild opens it.
- While `navigator.onLine` is `false` a check does nothing and logs nothing; the `online` event runs it again (and the longest wait stays as a fallback).
- When the page comes back (visible, `online`, `pageshow`) the check runs after `RESUME_RECOVERY_DELAY_MS` (2 s), so realtime-js gets the first try. A socket found closed then, with no channel error seen, counts as a drop with `sub_status=SOCKET_CLOSED`.
- For `RESUME_WATCH_MS` (60 s) after the page comes back the backstop polls at the 15 s cadence, because a resumed socket can look open while dead until two heartbeats (20 s; it was 50 s before `REALTIME_HEARTBEAT_MS`) have failed.
- An unexpected `CLOSED` is a drop (status `reconnecting`), no longer `idle`.

**Drop telemetry** (Faro → Loki, `service_name="sound-clash-web"`, `kind="log"`):

| Message | Level | When | Context keys (`context_*`) |
|---|---|---|---|
| `realtime_disconnect` | warn | first failed status of an outage (one line per outage, however many retries fail); or a `buzz:` channel failure while the game channel is up | `game_code`, `sub_status` (`CHANNEL_ERROR`, `TIMED_OUT`, `CLOSED`, `SOCKET_CLOSED`), `reason` (realtime-js's error text, e.g. `socket closed: 1006`, `heartbeat timeout`, or the server's join refusal), `channel` (`game`/`buzz`), `visibility`, `hidden_ms` (time in the background, now or just before), `online`, `cause` (`background` / `resume` / `foreground`, see below), `since_resume_ms` (time since the page last came back to the screen, or `never`), `socket`, `silent_ms` (time since this page last received a game frame, table or Broadcast, or `never`; heartbeat replies do not count, so a quiet round on a healthy socket raises it too, and it is an upper bound for how long the socket was dead), `up_ms`, `drop` (count in this page) |
| `realtime_recovery` | warn | the hook acted (not when it only waited) | `game_code`, `action` (`connect`/`rebuild`), `attempt`, `outage_ms`, `socket`, `conn` (state of the WebSocket object the library still held: `none`, `connecting`, `open`, `closing`, `closed`, or `unknown` if its internals could not be read), `clean_close` (`true`/`false`/`unknown`: the library counts the last close as clean, so its own visibility handler will not reconnect), `channel_state`, `reason`, `online` |
| `realtime_reconnected` | info | the next `SUBSCRIBED` after an outage | `game_code`, `down_ms`, `visible_down_ms` (the part of `down_ms` with the page on screen; it starts when the drop is noticed, so the up to 20 s before a heartbeat timeout are not in it), `how` (`auto` = realtime-js alone, `connect`, `rebuild`), `attempts`, `failures`, `reason` (the last one) |
| `stale_buzz_lock_resynced` | warn | a `resync` snapshot replaced a lock this page was holding, and Realtime had not delivered that state 3 s later | `game_code`, `stale_team`, `fresh_team` (`none` for a cleared lock), `realtime` (`up` = the channel said subscribed, a silent loss; `down` = the repair came during a known outage, which is the poll doing its job), `silent_ms`, `visibility`, `hidden_ms`, `online` |

**Which drops are a problem.** Drops with `cause` `background` or `resume` are expected on phones and are not a fault: the phone locks its screen or the player switches apps, the system cuts the socket, and the channel is back about 1.3 s (p50) to 2.7 s (p90) after the return. They were 97 % of the 1,349 drops in the week to 27 December 2026, so the raw count of `realtime_disconnect` says nothing about the game. `cause` is `background` when the page is hidden as the drop is logged, `resume` when it came back less than 25 s before (two heartbeats of 10 s, the longest a socket that died in the background can go unnoticed, plus 5 s), and `foreground` otherwise. `hidden_ms` keeps its own 15 s window, so a `resume` drop can carry `hidden_ms="0"`. Three queries show the drops that matter (lines from a build before these fields match only the third):

- The channel was lost while somebody was looking at the page: `sum by (context_game_code) (count_over_time({service_name="sound-clash-web", kind="log"} |= "realtime_disconnect" | logfmt | context_cause="foreground" [7d]))`
- A page on screen went without the channel for more than 5 s, whatever the cause: `{service_name="sound-clash-web", kind="log"} |= "realtime_reconnected" | logfmt | context_visible_down_ms > 5000`. An outage that never ends has no `realtime_reconnected` line and is not in here.
- The socket had died without closing and only the heartbeat found it, also when that was just after a resume: `sum by (context_game_code, context_cause) (count_over_time({service_name="sound-clash-web", kind="log"} |= "realtime_disconnect" | logfmt | context_reason="heartbeat timeout" [7d]))`

Disconnects by reason: `sum by (context_reason) (count_over_time({service_name="sound-clash-web", kind="log"} |= "realtime_disconnect" | logfmt [7d]))`. An outage with a `realtime_disconnect` and no `realtime_reconnected` in the same session either ended with the page closed or never recovered. Silent losses only: `{service_name="sound-clash-web", kind="log"} |= "stale_buzz_lock_resynced" | logfmt | context_realtime="up"` (lines from a build before this field have none). How long a page had heard nothing when a dead socket was found: `quantile_over_time(0.5, {service_name="sound-clash-web", kind="log"} |= "realtime_disconnect" | logfmt | context_reason="heartbeat timeout" | context_silent_ms!="never" | unwrap context_silent_ms [7d])` (without the `never` filter Loki answers 400). Compare it as a distribution: with a 10 s heartbeat it should drop and values under 25000 should appear, but a quiet round can still put a line above that. The count of the stale-lock warning is not a measure of player harm by itself: faster polls see each lock change separately, so it can rise while players do better.

**Disconnect signaling**: while disconnected before the game starts, the team UI shows "RECONNECTING…". Once a game is playing, the buzz button **stays enabled** during `reconnecting` (issue #254): `buzz_in` is a PostgREST REST call, independent of the WebSocket, and an outage can hold the channel in `reconnecting` for its whole duration (the rejoin backoff plateaus at 10s with no retry cap). A press against a stale-unlocked view simply loses to the DB's authoritative check — `buzz_in` returns the true winner and the button flips to "SOMEONE ELSE BUZZED", the same correction as losing a real race. If the phone missed a Next round, the press carries the old round's id, so `buzz_in` returns no winner (migration 064). The client then re-reads the game at once and shows the live round. It does not send the press again, because the press belonged to the old round. Hard-disabling the button here turned every transient blip into a dead buzzer mid-round.

### Team identity persistence

A team's identity = `{ game_team_id (uuid), game_code, name }`. Stored in `localStorage`:

```js
localStorage.setItem(`game:${gameCode}:team`, JSON.stringify({ id, name }));
```

On page reload, the team page reads `localStorage`, validates that the team still exists in `game_teams` (via SELECT), and resumes. If the team row was deleted, the page distinguishes **why** before acting: a missing row in a live game means the host kicked the team (clear storage, redirect home), but if the game has ended or its `expires_at` has passed it's the 4h sweep's teardown — `cleanup_expired_games` cascade-deletes `game_teams` a beat before `active_games`, so the team DELETE arrives while the game row is still present. In that case the page stays put and shows the "ended or expired" banner (or keeps the podium for an ended game) instead of misreading teardown as a kick; the game-row DELETE that follows flips the channel to `gone` (backstopped by the resync hydrate).

**Final board survives the delete (I-FinalBoard).** When the rows are deleted (End game or the expiry sweep) `useGameChannel` sets `state` to `null` — but it also keeps a `finalBoard` snapshot of the last-known state so the pages can still render the final scoreboard instead of a bare "gone" line. The snapshot tracks every committed state during play; the wrinkle is that the sweep cascade-deletes `game_teams`/`game_rounds`, and those child DELETEs can arrive before the `active_games` DELETE that nulls `state`, so the states committed mid-teardown shrink team by team. A **shrinking** update is held (snapshot not overwritten) when it's part of a teardown:

- the game is `ended` — every shrink now is the post-end sweep, so the whole final board is held; **or**
- the game is expired-but-unended (an abandoned game the hourly sweep is tearing down) **and** the shrink is not a lone kick.

A **kick** — one team removed, ≥1 team still in the room, round history intact — is always honored, even in the overdue-but-unswept window (past `expires_at` but still `playing`, kept alive by the "Keep playing +1h" banner): deleting a team's row there is a real host action and the removed team must not linger on the final board. (Using the clock alone as "teardown" wrongly froze the snapshot over such a kick.) Removing the **last** team, or a shrink that also drops a round, is unmistakably the cascade → held. Residual, accepted for abandoned games only: a >4h-overrun game the host never ended, whose sweep delivers its team DELETEs before its round DELETEs, can show a partial final board (each intermediate team removal is indistinguishable from a kick without lookahead); the ended-game path and rounds-first / last-team sweeps are fully protected. All three roles read `finalBoard`: the display renders the `EndScreen` podium under the banner; the manager and team pages render the podium **and** the post-game setlist (the round history and claims are in the snapshot, and the `songs` table is durable, so the setlist resolves even after the ephemeral rows are gone). A client that never saw the live game (it opened straight onto an already-swept code, so no snapshot exists) falls back to the plain banner. See `frontend/src/hooks/useGameChannel.ts` (`finalBoard`).

## 8. Time Synchronization

Server-authoritative `locked_at` is the source of truth. But for client-side timer countdowns (e.g., the 20-second buzz window), the client needs a way to convert "server time" into "wall-clock progress on this device."

Strategy: **measure the offset once per session, then trust it.**

```ts
// On first connection or first event with a server timestamp:
const serverNow = new Date(realtimeEvent.commit_timestamp);
const clientNow = new Date();
const offset = serverNow.getTime() - clientNow.getTime();  // ms

// Anywhere we need "now in server time":
function serverTimeNow(): Date {
  return new Date(Date.now() + offset);
}
```

For the buzz window timer:
```ts
const elapsedMs = serverTimeNow().getTime() - new Date(round.started_at).getTime();
const remainingMs = Math.max(0, 20_000 - elapsedMs);
```

Offset accuracy is within ~50ms (one half-RTT to Supabase). Good enough for a 20-second timer.

## 9. YouTube IFrame Player Race

The YouTube IFrame Player loads asynchronously. If a `start_round` event arrives before the player is ready, the song doesn't play.

Mitigation: gate the round-active UI behind a `playerReady` boolean.

```ts
const [playerReady, setPlayerReady] = useState(false);
const [pendingSongLoad, setPendingSongLoad] = useState<{youtube_id: string, start_time: number} | null>(null);

// On player ready:
function onPlayerReady() {
  setPlayerReady(true);
  if (pendingSongLoad) {
    player.loadVideoById(pendingSongLoad.youtube_id, pendingSongLoad.start_time);
    setPendingSongLoad(null);
  }
}

// On round started (Realtime event):
function onRoundStarted(round) {
  if (playerReady) {
    player.loadVideoById(round.song.youtube_id, round.song.start_time);
  } else {
    setPendingSongLoad(round.song);  // play when ready
  }
}
```

The manager UI also disables the "Start round" button until the player reports ready.

## 10. Failure Modes & Mitigations

| Failure | Detection | Mitigation |
|---|---|---|
| Realtime disconnects | `channel.subscribe` callback gets `CHANNEL_ERROR`/`TIMED_OUT`/`CLOSED`, or the socket is found closed when the page comes back | Pre-game: show "reconnecting…". Mid-game: buzzer stays enabled (`buzz_in` is REST, DB-validated; #254). Snapshot poll every 15 s meanwhile. `supabase-js` auto-reconnects; if it has not after 10 s the hook reopens the socket or rebuilds the channel (§7). The re-`SUBSCRIBED` hydrate refreshes state. Logged as `realtime_disconnect` / `realtime_recovery` / `realtime_reconnected` with the reason |
| A single `active_games` UPDATE is dropped, or the socket dies without closing (a poor link, a home network that drops the connection) | Not directly detectable; the socket still reports `SUBSCRIBED` until an unanswered heartbeat (10-20 s) | Round advances self-heal instantly: the reducer derives the `active_games` transition from the same-transaction `game_rounds` INSERT (#254). Lock-clears with no redundant event (`release_buzz_lock`, `award_attempt`'s wrong branch) are caught by the lock-aware backstop: 15s cadence while the local state holds a buzz lock, 60s otherwise. A lock from `buzz_in` with no echo after 1.5 s is read from the database. Once a snapshot shows a lock or round that Realtime did not deliver within 3 s, the backstop reads every 5 s until a frame arrives (§6 "A socket that went silent"); a repaired held lock logs `stale_buzz_lock_resynced` |
| A `song_loading` / `song_playing` broadcast is lost, or sent by someone else | Not detectable | Nothing depends on it: "Song loading…" shows late or not at all, or leaves early; it never stays past 12 s after its `song_loading`, and buzzing never waits for it (§5 "Song loading signal") |
| `buzz_in` RPC times out | Promise rejects after 10s timeout | Show "buzz failed, try again"; do NOT retry automatically (could double-press) |
| `buzz_in` returns network error | Same | Same |
| Postgres slow query (rare) | RPC RTT > 500ms | Logged client-side via Sentry; investigate; not user-recoverable |
| Realtime quota exhausted | Channel subscribe fails with quota error | Fail-loud at game-creation time (not mid-game); manager sees "service at capacity" |
| Render is cold | First request to FastAPI takes ~30s | UI shows "creating game…" spinner; only happens on game creation, not during play (manager scoring went direct to Postgres in migration 021) |
| FastAPI is down | API call returns 5xx | Game creation impossible; existing games keep working — Realtime + the browser-direct RPCs (`buzz_in`, `award_attempt`, `release_buzz_lock`) are independent of FastAPI, so an entire game including scoring can run with the dyno cold or unreachable, as long as the host's tab already loaded |
| Supabase project is down | Everything fails | Game-day DR: nothing; this is the single point of failure. Free tier accepts this. |

## 11. Single-Manager Invariant

Two browser tabs both authenticated as manager → both can issue admin actions → race conditions at the application level (e.g., two simultaneous `start_round` calls advance round_number twice).

The MVP accepts this and documents it. Mitigation when revisited:

- Use Realtime **presence** to detect multiple manager tabs on the same game.
- The first to subscribe (oldest presence) is the "active manager." Subsequent tabs see a banner "another manager is active; click here to take over." Taking over revokes the old tab's controls (via a Realtime broadcast).

This is non-trivial UX and is explicitly out of MVP. Today the invariant is "the host runs one tab."

## 12. Why Not Approach X?

| Alternative | Why rejected |
|---|---|
| Pusher Channels | 100-connection limit too tight for parallel games; Python still needed for atomic claim → still need warm Python |
| Cloudflare Durable Objects | Requires a JavaScript runtime; user requested Python primary |
| Run Python on Fly.io | Free tier requires CC and is being phased out; long-term free not guaranteed |
| Run Python on Oracle Always Free | Genuine free always-on VM; viable but adds ops burden (own VM, own monitoring, own SSL): Supabase + Render is lower ops cost |
| AWS AppSync | Not free tier above small caps; AWS lock-in is what we're moving away from |
| Roll our own WebSocket on Cloudflare Workers | Reinvents Realtime; Durable Objects already exist; not Python |

The chosen design optimizes for: free, low-ops, Python-friendly, <200ms buzzer. Supabase Realtime + PL/pgSQL satisfies all four.

## 13. Performance Monitoring

Production observability for the hot path:

- **Client-side** (Sentry browser SDK): record `buzz_in` RPC duration as a custom transaction; sample 100% during MVP.
- **Server-side** (Postgres): log slow queries (`log_min_duration_statement = 100`); review `pg_stat_statements` for `buzz_in` p95.
- **Realtime metrics** (Supabase dashboard): connection count, message rate, message lag.

Alert thresholds:
- `buzz_in` RTT p95 > 250ms for 5 minutes → investigate.
- Realtime message lag > 500ms → investigate.
- Sentry rate of `buzz_failed` errors > 1% → investigate.

These are tracked in `runbook.md` and `free-tier-budget.md`.
