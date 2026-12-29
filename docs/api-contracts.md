# Sound Clash: API Contracts

This is the wire-format contract between the frontend and the backend (FastAPI on Render + Supabase). It is the document the frontend codes against and the backend implements. Drift between this doc and reality is a bug.

## 1. Overview

Three categories of API:

| Category | Transport | Endpoint | Authn |
|---|---|---|---|
| **REST (FastAPI)** | HTTPS | `https://api.soundclash.org` | `X-Manager-Token` for `/games/{code}/*` host actions (incl. the `rejoin-token` reveal); `X-Admin-Password` for `/admin/songs/*`; nothing for game creation, the song-list check (`/setlists/check`), joining, `/games/{code}/rejoin` (the rejoin token in the body is the credential), or `/genres` |
| **Postgres RPC (PostgREST)** | HTTPS | `https://<project>.supabase.co/rest/v1/rpc/<fn>` | Supabase **anon key** in `apikey` + `Authorization` headers |
| **Realtime (Supabase)** | WebSocket | `wss://<project>.supabase.co/realtime/v1` | Supabase **anon key** |

All payloads are JSON. All timestamps are ISO 8601 UTC with `Z` suffix (e.g., `2026-05-03T14:23:01.234Z`).

All responses include the conventional fields:
- Success: HTTP 2xx + body specified per endpoint.
- Error: HTTP 4xx/5xx + `{ "error": "<machine_code>", "message": "<human readable>", "details": <optional> }`.

Canonical error codes: `validation_error`, `unauthorized`, `forbidden`, `not_found`, `conflict`, `gone`, `rate_limited`, `internal_error`. A refused song list is a 400 with a code of its own: `setlist_too_long`, `setlist_links_only` or `setlist_no_songs` (§2.2a), and `setlist_empty` when a game is created from a list in which no song can play (§2.2). A refused choice of artists is a 400 `artists_not_enough` (§2.2).

A `validation_error` (400, message `invalid request body`) has `details.errors`: one entry per problem with its `type`, `loc` (where in the body, each name cut to 200 characters), `msg` and, when pydantic gives one, `url`. The list holds at most the first 10 problems, in pydantic's order, and nothing says how many more there were. It never echoes the request body: no `input` and no `ctx`, so a refused song list is never sent back.

---

## 2. REST Endpoints (FastAPI)

### 2.1 `GET /health`

Liveness probe. No auth.

**Response 200**:
```json
{ "status": "ok", "version": "<git_sha>", "supabase": "ok" }
```

`supabase` is `"ok"` if the server can reach Supabase, `"degraded"` otherwise (still 200; the server is up).

---

### 2.2 `POST /games`

Create a new game. **No auth.** Anyone can host. Rate-limited 10/min/IP.

The songs come from exactly one source: genres (optionally narrowed by decades), the host's pasted list, or the artists the host ticked.

**Request body**, a genre game:
```json
{
  "selected_genres": ["<genre_uuid>", "..."],
  "selected_decades": [1980, 1990]
}
```

**Request body**, a game from a list (custom setlists, migrations 060-061):
```json
{ "setlist": { "text": "velvet comet - paper lanterns\nGlass Harbor\nNobody - Not A Real Song" } }
```

**Request body**, a game from chosen artists (Pick artists, migration 062):
```json
{ "artists": { "names": ["zed band", "nia quillfeather", "orla thistlewick", "brindle moth ensemble", "pemberly static"] } }
```

Validation:
- Exactly one of `selected_genres` (not empty), `setlist` and `artists`. Two or three of them, or none (`{}`, `"selected_genres": []`, `"setlist": null`, `"artists": null`), is a `validation_error`.
- `selected_genres`: genre UUIDs, at most 100. Omitted or empty only with a `setlist` or `artists`.
- `selected_decades` (optional, genre games only): array of decade start-years (the 80s = `1980`), each in `[1900, 2100]`, at most 30 entries. Omitted or empty means no year limit (the create page's default **Any year** choice). The song picker (`select_next_song`) serves only songs whose `release_year` falls in one of these decades; see `rpc-functions.md §3c`. A game from a list or from artists has no genres and no decades: a `setlist` or `artists` with a non-empty `selected_decades` is a `validation_error`.
- `setlist.text`: the same text, rules and limits as `POST /setlists/check` (§2.2a), and the same 400s when it is refused (`setlist_too_long`, `setlist_links_only`, `setlist_no_songs`). The text is read before the catalog is, so a refused text never waits on the database.
- `artists.names`: the `artist_key` values of `list_pickable_artists` (§3.5), 1 to 200 strings, each 1 to 400 Unicode characters with no control character (U+0000 to U+001F, U+007F) and no lone surrogate (U+D800 to U+DFFF). The 400-character limit allows for database lowercasing, which can expand a 200-character catalog credit under the en-US ICU locale. An invalid shape, an extra field in `artists`, a list or key outside its length bounds, or a forbidden character is a `validation_error` (the envelope holds no part of the body). The names go to the database as given. It compares them after lowercasing and trimming, and skips duplicates and unknown names.
- A genre game's pool is not checked here: a mix with no songs is accepted, and its first `select_next_song` fails with `no_more_songs`. The create page prevents that from the song counts (§3.2).

**A game from a list.** The server repeats the check's match (same catalog snapshot, cached for 10 minutes) before any row exists. When the list matches no song at all, the answer is `setlist_empty` and nothing is written. Otherwise it creates the game as above with no genres and no decades, and saves the match as the game's song pool with `save_game_setlist` (`rpc-functions.md §3i`): the songs the list names (tier 1, played first), then more songs by the same main artists (tier 2). A song deleted or flagged unavailable since the snapshot was cached is left out; when that leaves no song, the game is deleted again (best effort) and the answer is `setlist_empty`. If the save fails for any other reason, the game is deleted again (best effort) and the answer is an error, usually `internal_error` (500); the database errors map as everywhere else (§1), so a refusal can also come back as `conflict` (409) or `not_found` (404). A game row the delete could not remove has no pool and no genres, so it can never start a round, and the 4-hour sweep removes it.

After a successful pool save for a non-test game, the lines with the reason `not_in_catalog` are counted in `song_demand` (`record_song_demand`, `rpc-functions.md §3l`). The key (`line_key`) is one key per song, however the line was written: each side of the line as the matcher reads it (the artist and the title, or the one name of a line with no separator; for a CSV or TSV row, its artist and title cells) is cleaned as a title (recording notes such as `- Remastered 2011` or `(Live)` dropped, then lower case with accents and punctuation removed), the empty pieces are dropped, and the rest are sorted and joined with one space. So `Nobody - Not A Real Song`, `1. Nobody - Not A Real Song (3:51)`, `Not A Real Song - Nobody` and an export row with title `Not A Real Song` and artist `Nobody` all count for `nobody not a real song`.

For new keys, `raw_line` holds the parsed sides joined with ` - ` in input order, or the single parsed lookup term, up to 300 characters. Repeat requests preserve the first stored value. A CSV or TSV row that falls back to free-text matching because a song column is absent is excluded from demand. An empty key, a key over 1,000 UTF-8 bytes and a line with a NUL character are skipped. One create records at most 100 songs: the first 100 different keys in list order. A queue write failure is logged with the game code and the error, and game creation still succeeds.

**A game from artists.** The database decides at once, from the catalog as it is now (no snapshot, no cache). The server asks `artist_pick_status` (§3.6, `rpc-functions.md §3p`) before any row exists; when the choice is not ready (too few songs or too few artists by the rule in `artist_game_rule`, `rpc-functions.md §3m`), the answer is `artists_not_enough` and nothing is written. Otherwise it creates the game as above with no genres and no decades, and saves every playable song of the chosen artists as the game's song pool, all in tier 1, with `save_game_artists` (`rpc-functions.md §3q`). That function checks the rule again first, so a choice that shrank in between (a song flagged or deleted) is the same `artists_not_enough`, and the game row is deleted again (best effort). If the save fails for any other reason, the game is deleted again (best effort) and the answer is the mapped error, as for a list game: usually `internal_error` (500), or `conflict` (409) or `not_found` (404). Nothing is counted in `song_demand`, and no log line holds the names, a count or the status.

Games run for as many rounds as the host wants and end only when the host calls `POST /games/{code}/end`. There is no per-game round limit.

**The host's country (mig 067).** The optional query parameter `country` (`POST /games?country=DE`, an ISO 3166-1 alpha-2 code in capitals) is stored in `game_secrets.host_country`, and the pickers then keep songs whose video is blocked there for last (`rpc-functions.md §3cc`). The create page reads it from Cloudflare's `/cdn-cgi/trace` on our own domain (`frontend/src/lib/hostCountry.ts`, the `loc` line only) and sends it when it has it by the time the host presses Create. A missing or malformed value is ignored, and a failed write is logged: neither refuses the game. It is a query parameter because the request models refuse unknown body fields, so a browser that is one deploy ahead of the server would get a 400. The response does not hold it.

**Test games (mig 051).** The game is flagged as a test (`game_secrets.is_test`, copied to `game_history.is_test`) when the request's `User-Agent` contains `Headless` or doesn't start with `Mozilla/`, or when it sends the optional header `X-Sound-Clash-Test: 1` (allowed by CORS; the create page sends it when opened as `/manager/create?test=1`). The response is the same either way; the flag only keeps test runs out of anything counted from game history.

**Response 201**:
```json
{
  "game_code": "ABCDEF",
  "status": "waiting",
  "selected_genres": ["..."],
  "selected_decades": [1980, 1990],
  "started_at": "2026-05-03T14:23:01.234Z",
  "expires_at": "2026-05-03T18:23:01.234Z",
  "manager_token": "1f1a2b3c-4d5e-6f70-8190-a1b2c3d4e5f6",
  "setlist": null
}
```

`setlist` is `null` for a genre game. For a game from a list it is `{"list_songs": 3, "same_artist_songs": 1}`: the matcher's counts, as `POST /setlists/check` gives them (§2.2a), and `selected_genres` and `selected_decades` are `[]`. A game from artists has the keys of a genre game's answer, with `"setlist": null`, `"selected_genres": []` and `"selected_decades": []`: no song count leaves the server for it. The answer never holds a song id, a YouTube id or a start time.

The `manager_token` is generated server-side (`gen_random_uuid()`, stored in `game_secrets`) and is the host's credential for every host-only call. The host's browser stores it in `localStorage` under `game:<code>:manager-token` and presents it as `X-Manager-Token` on the remaining host-only REST endpoints (`bonus`, `end`, kick-team) and as the `p_manager_token` argument on the browser-direct RPCs (`award_attempt`, `award_manager_bonus`, `release_buzz_lock`, `select_next_song`, `peek_next_song`, `extend_game`). The token stays on the host's device unless the host deliberately exports it via the console's **Backup host link** (`/manager/game/<code>#mt=<token>`, URL fragment — see `security-rls.md` §1), which is how a wiped or second browser recovers host access.

Game-code generation: 6 chars from `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (no 0/O, 1/I/L, no lowercase). On collision (UNIQUE violation), retry up to 5 times then 500.

**Errors**: `validation_error` (400; a malformed body or a key it does not have, over 100 genres or 30 decades, two sources or none, a bad `artists.names`, or a `setlist` or `artists` with `selected_decades`; the answer never echoes the body), `setlist_too_long`, `setlist_links_only`, `setlist_no_songs` (400; the text is refused, with the messages of §2.2a), `setlist_empty` (400; no song in the list can play: none matched, or every matched song was deleted or flagged after the snapshot was cached; message `None of the songs in your list can play.`; the game row is deleted again, best effort, and the rejected catalog snapshot is discarded so a recheck can load current availability), `artists_not_enough` (400; the chosen artists are not enough for a game, checked before the game is created and again when its pool is saved; message `Pick more artists to start.`, with no number in it; in the second case the game row is deleted again, best effort), `rate_limited` (429), `internal_error` (500; for a list or artist game, usually: the pool save failed and the game row was deleted again, best effort; a mapped database refusal can instead be `conflict` (409) or `not_found` (404)).

---

### 2.2a `POST /setlists/check`

Check a host's pasted song list against the catalog before the game is created. **No auth.** Rate-limited 10/min/IP. The create page calls it on **Check my list**. It writes nothing: no game, no song pool and no `song_demand` row (the lines the catalog lacks are recorded only when the game is created).

**Request body**:
```json
{ "text": "velvet comet - paper lanterns\nGlass Harbor\nNobody - Not A Real Song\nPaper Lanterns - Velvet Comet" }
```

Validation:
- `text`: one song per line: `Artist - Title` or `Title - Artist` (each line is tried in both orders), a film, show or artist alone, or a song name alone. At most 20,000 characters and 300 song lines. The characters are counted first, so the marks and characters removed below count toward the 20,000. The byte-order mark, invisible direction marks and lone UTF-16 surrogates (half of an emoji cut by the paste) are removed first. Empty lines, `# ` comments, lines that are only a link (a web address or a `spotify:` URI) and lines with no letter or digit are dropped; numbering, bullets and a trailing duration are removed from a line, and the rest of the line is kept. A first line that is a CSV or TSV header with a title column (`Track Name`, `Title`, `Song`, or `Name` as in Apple Music's export) and an artist column (a playlist export) turns each row into artist and title. The first line is a header even when it starts with `#` (a table copied from a playlist page heads its track-number column `#`); when it is a comment instead, the first line after the comments is checked. No other field is allowed.
- The length is checked when the list is read, not by the body model, so an over-long text is `setlist_too_long`, not `validation_error`.
- In a recognized CSV or TSV, quoted fields may contain line breaks. The browser preview and the server both count a complete song record once toward the 300-song limit.
- The text is read before the catalog snapshot is loaded, so a refused text answers its 400 with no database read, even when the database is slow or down.

Matching follows section 7 of [the custom setlist design](planning/2026-11-24-custom-setlist-design.md) (`backend/app/services/setlist_matcher.py`), against a catalog snapshot cached in each backend worker for up to 10 minutes. Admin song edits, imports that write songs, and committed changes to availability clear the handling worker's snapshot. Its next check loads the updated catalog. Other workers and external writes rely on expiry. The matcher excludes songs flagged unavailable in the snapshot (`songs.unavailable_at`).

When the first dash split gives a catalog miss, the matcher tries later dashes as possible title-first separators. The earliest matching rule wins. If its alternate splits identify different songs, the line is reported as ambiguous.

My own list and Pick artists use the same private `artist_whole_names` exceptions. An exact full credit, compared after lowercasing and trimming, counts as one artist even if it contains a separator. This applies both to a pasted bare artist and to a pasted artist and title, including the related songs for that artist. Longer credits still split in credit order for list matching, with the first artist driving related songs. Pick artists counts ordinary collaborations for each credited artist and reads the current curation on each query. My own list reads it with the 10-minute catalog snapshot.

**Response 200**:
```json
{
  "lines_total": 4,
  "ready": [
    {"line": "velvet comet - paper lanterns", "title": "Paper Lanterns", "artist": "Velvet Comet", "songs": 1},
    {"line": "Glass Harbor", "title": null, "artist": "Glass Harbor", "songs": 2},
    {"line": "Paper Lanterns - Velvet Comet", "title": "Paper Lanterns", "artist": "Velvet Comet", "songs": 1}
  ],
  "not_found": [{"line": "Nobody - Not A Real Song", "reason": "not_in_catalog"}],
  "list_songs": 3,
  "same_artist_songs": 1,
  "pool_size": 4
}
```

- `lines_total`: the song lines read from the text. Each one is in `ready` or in `not_found`, in list order.
- `ready[]`: `line` is the line as the host wrote it, trimmed. `title` and `artist` are the catalog's spelling of the song it matched (the first song when it matched more than one), and `songs` is how many catalog songs it matched. For a line that names a film, a show or an artist, `title` is `null` and `artist` is the catalog's spelling of that name (the credit of a song credited to it alone, else the first song's credit).
- `not_found[].reason`: `not_in_catalog`, or `several_songs_share_this_name` for a song name alone that more than one catalog song has (the host adds the artist).
- `list_songs`: the songs the list names, each counted once (they play first). `same_artist_songs`: the other catalog songs by the main artist of any line, found or not, or of a song it matched (they play after the list). `pool_size` is their sum. A pool of `0` is still a 200; the create page keeps Create disabled.

**Catalogue protection.** The answer names songs by title and artist only, built field by field. It never holds a song id, a YouTube id or a start time.

**Errors**: `setlist_too_long` (400; over 20,000 characters or 300 song lines; message `Your list is too long: at most 300 songs and 20,000 characters.`), `setlist_links_only` (400; nothing but links; `These are links, not song names.`), `setlist_no_songs` (400; no song line; `No song names found.`), `validation_error` (400; the body is not `{"text": "<string>"}`), `rate_limited` (429).

---

### 2.3 `POST /games/{game_code}/teams`

Team joins a game. **No auth.** Anyone with the game code can call this.

**Team names are unique per game; a taken name is a `conflict` (409).** The
handler never hands back an existing team for a matching name. Until 2026-10-04
it did ("same-name reclaim", T5.7), and in game XSU8WK a second team that
typed a name already playing was silently put on the first team's row. A team
that lost its device rejoins through its own browser's stored identity (the
join page goes back in on a 409 when `localStorage` already holds that name) or
the host's rescue QR (`POST /games/{code}/rejoin`).

**Request body**:
```json
{ "name": "Team Awesome" }
```

Validation:
- `name`: 1–30 chars, trimmed; no leading/trailing whitespace. Uniqueness within
  the game ignores letter case, runs of spaces and full-width forms (NFKC,
  whitespace collapsed, case-folded), so `Ofra Fans` and `ofra  fans` cannot
  both join. The handler checks this before inserting; the exact-match UNIQUE
  `(game_code, name)` constraint closes the select-then-insert race for
  identical names. Two case-variant names submitted in the same instant can
  both get in (accepted: the window is a few milliseconds).
- **Sanitization (T5.2):** control, line/paragraph-separator, zero-width, and
  bidirectional override/isolate characters are stripped from the name before
  the length check (they can scramble the projector or leave permanent junk in
  `game_history`). Hebrew/RTL and emoji — including ZWJ compound emoji — are
  preserved. A name that is nothing but stripped characters collapses to empty
  and is rejected as a `validation_error`.

**Response 201**:
```json
{
  "id": "<team_uuid>",
  "game_code": "ABCDEF",
  "name": "Team Awesome",
  "score": 0,
  "joined_at": "2026-05-03T14:25:11.000Z"
}
```

The frontend stores `id` in `localStorage` keyed by `game_code` for reconnection.

**Errors**: `validation_error` (400; bad name), `not_found` (404; game doesn't exist), `conflict` (409; a team with that name, ignoring case and spacing, is already in the game), `gone` (410; game expired or ended).

---

### 2.3a `POST /games/{game_code}/rejoin`

Reconnect a device to an **existing** team via that team's per-team rejoin
token — for a team that lost its device (dead phone, closed tab, a different
device) and needs its *exact* row back (same `id`, preserved `score`). Issue
#183. **No auth** in the header sense: the rejoin token in the body **is** the
credential (a 128-bit uuid). Rate-limited 30/min/IP. This creates nothing — it
resolves the token, not a new team.

The token reaches the player from a host-shown QR of the form
`…/join/<CODE>#rt=<token>` (URL **fragment**, like the host `#mt=` recovery
link — see `security-rls.md` §1); the browser reads it out of the fragment and
posts it here. The token is disclosed to the host only via the
manager-token-gated `GET /games/{code}/teams/{id}/rejoin-token` (§2.8a) — it is
never returned to players by the join endpoint and never stored in player
`localStorage`.

**Request body**:
```json
{ "token": "1f1a2b3c-4d5e-6f70-8190-a1b2c3d4e5f6" }
```

**Response 200** (same shape as the join response — the existing team, **not** a new one):
```json
{
  "id": "<team_uuid>",
  "game_code": "ABCDEF",
  "name": "Team Awesome",
  "score": 14,
  "joined_at": "2026-05-03T14:25:11.000Z"
}
```

The backend resolves the token in the anon-invisible `team_secrets` table
(migration 046, scoped by `(game_code, rejoin_token)`), then re-reads the team
row it points at. There is no new SECURITY DEFINER RPC — the service-role
backend reads `team_secrets` directly. Off the buzzer hot path (a rejoin
happens at most once when a device reconnects).

**Errors**: `validation_error` (400; token isn't a valid uuid), `not_found`
(404; the game doesn't exist **or** the token matches no team in it), `gone`
(410; game expired or ended). A wrong-but-well-formed token is a plain 404 —
the same response a real host's stale link would get — so the endpoint doesn't
distinguish "no such team" from "no such game".

---

### 2.4 Advancing the round — direct Postgres RPC (no FastAPI hop)

Manager presses "Next round" / "Start game". The browser calls the
``select_next_song`` PL/pgSQL function directly via Supabase PostgREST.
Migration 022 added the function; what used to be two chained Render
round-trips (`POST /end-round` + `POST /select-song`) is now one direct
call that picks a song, closes any still-open prior round (via the
existing `start_round` defensive close), and inserts the new `game_rounds`
row. The legacy REST endpoints `/select-song` and `/end-round` were
removed once the direct-RPC path had stabilised on prod (migration 023 /
the dead-code cleanup PR).

```ts
const { data, error } = await supabase.rpc("select_next_song", {
  p_game_code: gameCode,
  p_manager_token: managerToken,
  p_song_id: null,   // null = random pick; uuid = manual pick
});
```

Frontend wrapper: `frontend/src/hooks/useSelectNextSong.ts::selectNextSongDirect`.

**Response** (single row from a RETURNS TABLE; PostgREST surfaces it as an array):
```json
[{
  "round_id": "<round_uuid>",
  "round_number": 3,
  "song_id": "<song_uuid>",
  "song_title": "Song Title",
  "song_artist": "Artist Name",
  "youtube_id": "dQw4w9WgXcQ",
  "start_time": 30,
  "is_soundtrack": false,
  "release_year": 1975
}]
```

`release_year` (migration 050) is `null` when the song's year is unknown. The
host console shows it beside the title for an optional year bonus question;
players and the Display never see it. `peek_next_song` returns the same field.

**Errors** (raised as PostgrestError with the named code in `message`):
- `manager_token_required` (sqlstate `28000`) — bad/missing token.
- `game_not_found` (`P0002`) — game code unknown.
- `game_ended` (`P0001`) — game already ended.
- `no_genres_selected` (`22023`) — game has no `selected_genres`.
- `no_more_songs` (`22023`) — pool exhausted on the random path.
- `setlist_not_ready` (`P0001`) — a game from the host's own songs whose song pool is not saved yet; the console shows "Your songs are not ready yet. Try again in a moment."
- `song_not_found` (`P0002`) — manual pick referenced a missing song id.

---

### 2.5 Scoring an attempt — direct Postgres RPC (no FastAPI hop)

Migration 021 moved scoring off FastAPI: the manager browser calls the
``award_attempt`` PL/pgSQL function directly via Supabase PostgREST, the
same way the buzzer calls ``buzz_in``. Removing the Render round-trip drops
manager-action latency from ~400-600ms to ~150ms.

The function takes the per-game `manager_token` as its last argument and
validates it (constant comparison on a fixed-width uuid) before performing
any side effect. See `docs/rpc-functions.md §3` for the full signature and
`docs/security-rls.md §2` for the auth model.

```ts
const { data, error } = await supabase.rpc("award_attempt", {
  p_game_code: gameCode,
  p_round_id: roundId,
  p_correct_title: titleCorrect,
  p_correct_artist: artistCorrect,
  p_wrong: wrongBuzz,
  p_manager_token: managerToken,
});
```

Frontend wrapper: `frontend/src/hooks/useManagerActions.ts::awardAttemptDirect`
(shape normalisation only — the flags go on the wire as booleans).

**Scoring authority (migration 043, T7.1).** The wire carries only booleans; the
DB derives the magnitudes (`+10 / +5 / −3`), so the client can't send an arbitrary
value. Migration 043 added this boolean overload **alongside** the legacy integer
one (`p_title / p_artist / p_wrong_buzz`, mig 036) so the two could be deployed
independently; migration 044 then dropped the integer overload once the
boolean-sending frontend had soaked, leaving the boolean signature as the sole
overload. See `rpc-functions.md §3`.

**Behavior**:
- `p_correct_title = true` → +10 to the buzzed team; claims the TITLE token.
- `p_correct_artist = true` → +5 to the buzzed team; claims the ARTIST token.
- Both → +15 in one shot (claims both tokens) — this is how a soundtrack round scores.
- `p_wrong = true` → −3 to the buzzed team. Mutually exclusive with the two above; if a token was already claimed earlier in the round the SQL function waives the penalty (free-guess rule, migration 017).
- The buzz lock is **only** cleared on the wrong-buzz path. A correct attempt leaves `active_games.buzzed_team_id` and `locked_at` in place — the answering team retains the floor for the other token until the manager presses Continue or Next round.

**Errors** (raised as PostgrestError with the named code in `message`):
- `manager_token_required` (sqlstate `28000`) — bad/missing token.
- `game_not_found` (sqlstate `P0002`) — game code unknown.
- `game_ended` (sqlstate `P0001`) — game already ended.
- `round_not_found` (sqlstate `P0002`), `round_already_ended` (P0001), `no_buzz_to_score` (P0001), `title_already_claimed` / `artist_already_claimed` (P0001), `wrong_buzz_with_correct` (P0001).

---

### 2.5a Releasing the buzz lock — direct Postgres RPC

Manager presses Continue (resume the song without scoring). Same direct-RPC
pattern as 2.5; the function checks the manager token internally.

```ts
const { error } = await supabase.rpc("release_buzz_lock", {
  p_game_code: gameCode,
  p_manager_token: managerToken,
});
```

Frontend wrapper: `frontend/src/hooks/useManagerActions.ts::releaseBuzzLockDirect`.

Idempotent: safe to call when no buzz is held. Errors mirror 2.5 (token / game lookup).

---

### 2.5b End-round (folded into `select_next_song`)

There is no longer a separate `POST /games/{game_code}/end-round` REST
endpoint or `end_round` direct-RPC call from the browser. Closing the
previous round is handled inside `select_next_song` (which delegates to
the existing PL/pgSQL `start_round` function — that one defensively
closes any open prior round before inserting the new one). The host
never explicitly "ends a round"; they advance to the next song and the
prior round is closed as a side effect, identical to the pre-cleanup
behaviour.

The service-role-only `end_round` PL/pgSQL function still exists in the
DB and is callable from within `select_next_song` and `start_round`; it
just has no FastAPI route or browser caller anymore.

---

### 2.5c Extending the game TTL — direct Postgres RPC

Host clicks **Keep playing +1h** in the manager console's expiry warning
banner (shown in the last ~20 minutes before `expires_at`). Same direct-RPC
pattern as 2.5; the function checks the manager token internally and pushes
`active_games.expires_at` to `GREATEST(expires_at, now()) + 1 hour`
(migration 039).

```ts
const { data, error } = await supabase.rpc("extend_game", {
  p_game_code: gameCode,
  p_manager_token: managerToken,
});
```

Frontend wrapper: `frontend/src/hooks/useManagerActions.ts::extendGameDirect`.

**Response**: the new `expires_at` as a bare JSON timestamp string (the
function `RETURNS timestamptz`). The authoritative countdown update reaches
every client via the Realtime `UPDATE` on `active_games`.

**Errors** (raised as PostgrestError with the named code in `message`):
- `manager_token_required` (sqlstate `28000`) — bad/missing token.
- `game_not_found` (`P0002`) — game code unknown.
- `game_ended` (`P0001`) — game already ended; nothing to keep playing.

---

### 2.6 `POST /games/{game_code}/bonus`

The console calls `POST /rest/v1/rpc/award_manager_bonus` with `p_game_code`, `p_manager_token`, and `p_team_id`. The RPC applies +4 and returns the team's new total as a JSON integer. If PostgREST reports the function is missing from its schema cache (`PGRST202`), the console uses this REST endpoint during rollout.

REST clients may choose a positive bonus amount for any team in the game, independently of the round or buzz lock. **Manager-token auth required.**

**Headers**: `X-Manager-Token: <token>`

**Request body**:
```json
{
  "team_id": "<team_uuid>",
  "points": 4
}
```

`points` is optional and defaults to `4`. Must be `>= 1`.

**Response 200**:
```json
{
  "team_id": "<team_uuid>",
  "points_awarded": 4,
  "team_total_score": 18
}
```

Server-side: calls Postgres `award_bonus` RPC. Does not touch round state.

**Errors**: `unauthorized` (401), `not_found` (404; team not in this game, or game does not exist), `conflict` (409; game already ended), `validation_error` (400; non-positive `points`).

---

### 2.7 `POST /games/{game_code}/end`

Manager: end the game manually. **Manager-token auth required.**

**Headers**: `X-Manager-Token: <token>`

**Response 200**:
```json
{
  "game_code": "ABCDEF",
  "status": "ended",
  "ended_at": "2026-05-03T15:48:00.000Z"
}
```

**Errors**: `unauthorized` (401), `not_found` (404), `conflict` (409; already ended).

---

### 2.8 `DELETE /games/{game_code}/teams/{team_id}`

Manager: kick a team. **Manager-token auth required.**

**Headers**: `X-Manager-Token: <token>`

**Response 204** (no body).

Cascade: any future actions by the kicked team are rejected because their row is gone. Their browser detects the Realtime DELETE event and redirects to a "you've been kicked" screen.

**Errors**: `unauthorized` (401), `not_found` (404).

---

### 2.8a `GET /games/{game_code}/teams/{team_id}/rejoin-token`

Reveal a team's per-team rejoin token to the authenticated host, so the manager
console can render a "Reconnect a team" rescue QR the player scans on a new or
borrowed device (issue #183). **Manager-token auth required.** This is the
**only** endpoint that ever discloses a rejoin token, and only to the host —
the token is never returned to players by the join endpoint. Rate-limited
100/min/IP.

**Headers**: `X-Manager-Token: <token>`

**Response 200**:
```json
{
  "team_id": "<team_uuid>",
  "rejoin_token": "1f1a2b3c-4d5e-6f70-8190-a1b2c3d4e5f6"
}
```

The host builds the scan link `…/join/<game_code>#rt=<rejoin_token>` from this
(the token rides the URL **fragment**, so it never reaches server logs); the
player's browser then calls `POST /games/{code}/rejoin` (§2.3a).

**Errors**: `unauthorized` (401; missing/wrong manager token), `not_found`
(404; unknown `team_id` under a valid manager token), `gone` (410; game ended).

---

### 2.9 `GET /genres`

Public. List all genres.

**Response 200**:
```json
[
  { "id": "<uuid>", "name": "Rock", "slug": "rock" },
  { "id": "<uuid>", "name": "Pop",  "slug": "pop"  }
]
```

> **Note:** the SPA no longer calls this endpoint. The "Host a game" genre picker reads the anon-readable `genres` table **directly from Supabase** (`from('genres').select('id,name,slug').order('name')`) so it never waits on a cold Render container. This endpoint is retained for smoke tests and any external caller; its contract is unchanged.

---

### 2.10 Admin Songs CRUD

All under `/admin/songs/*`. **Admin-password auth required** on every endpoint (`X-Admin-Password` header). This is the only surface that still uses the global admin password; game hosting is open.

| Method | Path | Purpose |
|---|---|---|
| `GET`    | `/admin/songs` | List songs (paginated, `?page=1&per_page=50&search=&genre=`) |
| `GET`    | `/admin/songs/{id}` | Get one song |
| `POST`   | `/admin/songs` | Create a song (body: `title, artist, youtube_id, start_time, release_year, genre_ids[]`). Tagging the song with a soundtrack genre (Soundtracks / Israeli Soundtracks) is what makes it a +15 soundtrack round — there is no separate flag. For soundtracks, `artist` holds the film/show name (the answer revealed on screen) and `title` holds the song/clip name (shown only as a hint); set `title = artist` when there is no distinct song. |
| `PUT`    | `/admin/songs/{id}` | Update a song (full replacement; partial use PATCH if needed later). Changing the `youtube_id` also clears a dead-video flag (`unavailable_at`, mig 045) — swapping in a new video makes the song playable again immediately. |
| `DELETE` | `/admin/songs/{id}` | Delete a song (cascades to `song_genres`) |
| `POST`   | `/admin/songs/bulk-import` | Multipart CSV upload; columns: `title, artist, youtube_id, start_time, genres` (semicolon-separated genre slugs). A row plays as a soundtrack round when its `genres` include `soundtracks` or `israeli-soundtracks`. |
| `POST`   | `/admin/songs/check-availability` | Probe a page of the catalog for dead YouTube videos (I-Liveness). Report-only by default; **`commit=true` persists the verdicts** so the round pickers skip dead songs (Phase 2, mig 045) — see below. |

Both `POST /admin/songs` and `PUT /admin/songs/{id}` require a nonempty `genre_ids`
array. Omitting it or sending an empty array returns `400 validation_error`. Each
save commits the song fields and genre links together. A successful save returns the
song with its attached genres and refreshes the setlist matching cache on the next read.

Bulk import is idempotent on `youtube_id`: existing songs are updated, new ones are inserted.

The upload is capped at **5 MB** (the real catalog CSV is ~40 KB). An over-cap body is rejected with **`413 payload_too_large`** before it is parsed — enforced both on a declared `Content-Length` and via a streamed read, so a missing or under-declared header can't bypass the cap.

#### `POST /admin/songs/check-availability` — dead-video scan (report by default, `commit` to persist)

Probes each song's `youtube_id` against YouTube's public **oEmbed** endpoint and reports which are gone, so an admin can review/fix/delete them via the CRUD above **before** they surface as a "video unavailable" error mid-game. By default (`commit=false`) it **never writes** — it only classifies.

The catalog is ~1025 songs and each probe is a network round-trip, so the endpoint works **one page at a time** (worst-case wall time stays well under Render's ~100s gateway timeout). Page through the whole catalog by following `next_offset`.

Request body (all fields optional):

```jsonc
{
  "limit": 200,        // page size, 1..250 (default 200)
  "offset": 0,         // page offset (default 0)
  "song_ids": null,    // OR an explicit list of song UUIDs to probe (ignores limit/offset)
  "commit": false      // true → persist the verdicts for this page (Phase 2, mig 045)
}
```

Response `200`:

```jsonc
{
  "checked": 200,                                   // songs probed on this page
  "dead":       [{"id": "…", "youtube_id": "…", "title": "…", "artist": "…"}],  // oEmbed 404 → removed
  "unplayable": [{"id": "…", "youtube_id": "…", "title": "…", "artist": "…"}],  // oEmbed 403/401 → private / embedding disabled
  "unknown":    [{"id": "…", "youtube_id": "…", "title": "…", "artist": "…"}],  // 400/429/5xx/timeout → could not confirm
  "canary_failed": false,                           // true → YouTube refused the known-good video too; bad verdicts downgraded to unknown
  "flagged": 0,                                     // commit=true only: songs newly marked unavailable
  "cleared": 0,                                     // commit=true only: flagged songs restored to playable
  "next_offset": 200                                // offset for the next page, or null at the end
}
```

Classification only asserts what YouTube definitively says about the video itself: an oEmbed **`404` is `dead`** (deleted), a **`403` or `401` is `unplayable`** (private / embedding disabled — the IFrame player fails on these every time; verified 2026-09-25 on two catalog videos whose watch pages read "Private video"). A `400` (id YouTube rejects as malformed), `429`, any `5xx`, and any timeout/network error are **`unknown`** (surfaced for a human to eyeball, never flagged).

Before a page's `dead`/`unplayable` verdicts count, the endpoint re-probes a known-good **canary** video (`CANARY_YOUTUBE_ID` in `services/youtube_availability.py`). If the canary fails too, YouTube is refusing this server (an IP block would answer every video with 403), not the songs, so the page's bad verdicts are reported as `unknown`, `canary_failed` is `true`, and nothing is flagged. This keeps a YouTube-side block from taking the whole catalog offline.

**`commit=true` (I-Liveness Phase 2, mig 045)** persists the verdicts for the probed page via the service-role-only `set_song_availability` RPC, and the semantics are self-healing:

- `dead` (oEmbed `404`) and `unplayable` (`403`/`401`) → set `songs.unavailable_at = now()` (only if not already flagged — the timestamp records *first noticed*). Flagged songs are **skipped by `select_next_song`/`peek_next_song`**, so they never reach a round; they stay in the catalog and the admin list (`unavailable_at` is returned by the list/get endpoints).
- `ok` (oEmbed `200`) → **clears** `unavailable_at` back to `NULL`; a restored, re-published or transiently-failing video becomes eligible again, so a transient verdict can't permanently bury a good song.
- `unknown` → never writes.

The weekly `.github/workflows/dead-video-scan.yml` pages the catalog with `commit=true`, adds the last 7 days of real in-game player errors from Grafana Loki, without our own headless test games (the `yt_player_error` and `yt_preload_error` Faro logs, which carry the failing song's `title`, `artist`, `song_id`, `youtube_id`, `url` and `game_code`; `yt_player_error` is a YouTube error on the host's player, and `yt_preload_error` is, since 2026-10-31, a song whose load had loaded nothing after 10 s (`code=no_bytes`, the scan labels it "next-song preload"), before that an error on the hidden standby player that was removed then), and keeps one `dead-videos` GitHub issue open while anything is wrong. In-game failures are reported, not auto-flagged. An error from a host player that has not been given a video yet is logged as `yt_idle_player_error` instead (code and game, no song attached) and is not part of the scan: YouTube's empty embed sometimes raises its generic code 2 on the host's waiting screen, where no song has failed.

`flagged`/`cleared` count the rows whose `unavailable_at` actually changed on this page (always `0` when `commit=false`). The writer only ever touches the probed page (or the explicit `song_ids`).

---

## 3. Postgres RPC (PostgREST)

Called by the **browser** with the anon key. Thirteen functions are exposed to anon: `buzz_in` (the hot buzzer path, documented below), the seven token-gated host RPCs `award_attempt`, `award_manager_bonus`, `release_buzz_lock`, `select_next_song`, `peek_next_song`, `extend_game` and `game_pool_summary` (migration 060, read-only: the host console's progress line in a game from the host's own songs) — each validates the per-game `manager_token` in-body (full signatures in `rpc-functions.md`) — and five read-only ones: `song_pool_counts` (§3.2), `game_setlist` (§3.3), `round_song` (§3.4), `list_pickable_artists` (§3.5) and `artist_pick_status` (§3.6). Every other RPC is revoked from anon (mig 020).

The browser gets song metadata only through `game_setlist` and `round_song` (migration 053); it does not read the `songs` or `song_genres` tables. Genre names come from the `genres` table, which stays anon-readable.

### 3.1 `POST /rest/v1/rpc/buzz_in`

**Headers**:
- `apikey: <SUPABASE_ANON_KEY>`
- `Authorization: Bearer <SUPABASE_ANON_KEY>`
- `Content-Type: application/json`

**Body**:
```json
{ "p_game_code": "ABCDEF", "p_team_id": "<team_uuid>", "p_round_id": "<displayed_round_uuid>" }
```

**Response 200** (single-row return; PostgREST returns an array):
```json
[
  { "locked": true, "locked_team_id": "<team_uuid>", "locked_at": "2026-05-03T14:30:12.123Z" }
]
```

- `locked: true` → this caller won the lock.
- `locked: false` with a team ID → that team holds the lock for the requested round.
- `locked: false` with null lock fields → the request did not claim a lock, including when the round UUID is stale or null.
- `[]` → the game code has no live row.

The client uses the visible game's `current_round_id` when the player taps. During rollout the legacy two-argument payload still works for already-open tabs. See [the migration order](rpc-functions.md#rollout).

This call must complete in <100ms (RTT to Supabase). Fan-out to other clients via Realtime takes another ~50–100ms.

**Errors**: PostgREST returns 4xx with `code`, `message`, `hint`. Treat anything non-200 as "buzz failed; refresh state from Realtime."

### 3.2 `POST /rest/v1/rpc/song_pool_counts`

The counts behind the create page's empty-mix and small-mix warnings (migration 052, issue #375). No arguments, no token: `supabase.rpc("song_pool_counts")`, called once per session from `frontend/src/lib/api.ts::loadSongPool`.

**Response 200**: the playable catalog grouped by decade and genre set, about a hundred rows:
```json
[
  { "decade": 1980, "genre_ids": ["<rock_uuid>"], "song_count": 141 },
  { "decade": 1980, "genre_ids": ["<pop_uuid>", "<rock_uuid>"], "song_count": 3 },
  { "decade": null, "genre_ids": ["<pop_uuid>"], "song_count": 2 }
]
```

The page sums `song_count` over the rows whose `decade` is one of the picked decades (any, when none is picked; `null` matches none) and whose `genre_ids` include a picked genre (`frontend/src/lib/songPool.ts`). It never shows the sum (the maintainer, 2026-11-28): at 0 the bottom bar says "No songs in this mix. Try more genres or years." and **Create game** is off; below 20 songs it says "Only a few songs in this mix."; from 20 songs on the line is empty. On any error (for example `PGRST202` before migration 052 is applied) the page warns of nothing and blocks nothing. `POST /games` itself does not check the pool.

### 3.3 `POST /rest/v1/rpc/game_setlist`

The end-of-game setlist on the host console and team phones (migration 053). No token: `supabase.rpc("game_setlist", { p_game_code })`, called from `frontend/src/lib/songMetadata.ts::fetchSongsByIds` (`hooks/useSetlist.ts`).

**Body**:
```json
{ "p_game_code": "ABCDEF" }
```

**Response 200**: one row per played round, in round order. The live game's rounds while its rows exist; after the 4-hour sweep, the most recent archived game with that code. An unknown code gives `[]`, never an error.
```json
[
  {
    "round_number": 1,
    "id": "<song_uuid>",
    "title": "Song Title",
    "artist": "Artist Name",
    "youtube_id": "dQw4w9WgXcQ",
    "start_time": 30,
    "release_year": 1987,
    "genre_slugs": ["pop", "rock"]
  }
]
```

`release_year` is `null` when unknown; `genre_slugs` is sorted and `[]` for a song in no genre. The browser derives `is_soundtrack` from it (`soundtracks` / `israeli-soundtracks`). A song deleted from the catalog since it played has no row. The setlist joins the rows by `id` with the round history and claims from its own game snapshot.

### 3.4 `POST /rest/v1/rpc/round_song`

One round's song, for the host console's score panel (after a refresh) and the TV reveal (migration 053). No token: `supabase.rpc("round_song", { p_game_code, p_song_id })`, called from `frontend/src/lib/songMetadata.ts::fetchSongById` (`hooks/useScoring.ts`, `pages/DisplayPage.tsx`).

**Body**:
```json
{ "p_game_code": "ABCDEF", "p_song_id": "<song_uuid>" }
```

**Response 200**: `[]` or one row with the §3.3 columns minus `round_number`. A song comes back only if that game played it (live or archived), so `[]` means "not this game's song" or "deleted since". The browser asks only for the `song_id` of a round it has already received, so the round's song is always found; it retries errors (500 ms, 1 s, 2 s, 4 s), never an empty result.

### 3.5 `POST /rest/v1/rpc/list_pickable_artists`

The Pick artists tab's list of names (migration 062, `rpc-functions.md §3o`). No arguments, no token: `supabase.rpc("list_pickable_artists")`, from the Host page's Pick artists tab through `loadPickableArtists()` in `frontend/src/lib/artists.ts`, which reads it in pages of 1,000 the first time the tab opens and keeps the names in memory for the life of the page (no browser storage).

**Response 200**: one row per artist the host can tick. Every pickable name is in the list (the server does not cut it), most songs first, then `name` in byte order:
```json
[
  { "artist_key": "zed band", "name": "Zed Band", "kind": "en", "aliases": ["the zed band", "zed"] },
  { "artist_key": "salt & pepper co", "name": "Salt & Pepper Co", "kind": "en", "aliases": [] },
  { "artist_key": "brindle moth: the movie", "name": "Brindle Moth: The Movie", "kind": "film", "aliases": [] }
]
```

- `artist_key` is the value `POST /games` takes in `artists.names` (§2.2) and `artist_pick_status` takes in `p_keys` (§3.6).
- `name` is the most common spelling in the catalog. `kind` is `film` when every playable song of the artist is in the `soundtracks` or `israeli-soundtracks` genre, else `he` when the key holds a Hebrew letter, else `en`. `aliases` are the other spellings a host may type (`artist_aliases`, migration 061), lower case, sorted; `[]` when none.
- There is no count column, and the answer holds no song title, song id, YouTube id or start time. The song count only orders the list.
- PostgREST's `db-max-rows` cap (1,000 on hosted Supabase) applies to a set-returning RPC, so one call is cut silently once the catalog passes the cap. The browser must read the list in pages: `.range(from, from + size - 1)`, then the next page, until a page comes back shorter than `size`.

### 3.6 `POST /rest/v1/rpc/artist_pick_status`

The Pick artists tab's ready sign for a choice (migration 062, `rpc-functions.md §3p`). No token: `supabase.rpc("artist_pick_status", { p_keys })`, from the Host page's Pick artists tab through `fetchArtistPickStatus()` in `frontend/src/lib/artists.ts` (`hooks/useArtistPickStatus.ts`): once when the tab first opens, then 150 ms after the host's last tick; only the newest answer is shown, and Create game stays off until it is in. `POST /games` asks it too before it creates an artist game (§2.2).

**Body**:
```json
{ "p_keys": ["zed band", "nia quillfeather"] }
```

**Response 200**: one row (PostgREST returns an array) with exactly four columns:
- `ready` (boolean): `POST /games` accepts this choice.
- `level` (integer, `0` to `levels`): a coarse sign of how far the choice is. It is `levels` only when `ready`, and `0` when no key is known.
- `levels` and `min_artists` (integers): the rule's number of steps and fewest artists, from `artist_game_rule` (`rpc-functions.md §3m`), so the tab can say "Pick at least {min_artists} artists" without holding the number.

Keys are compared after lower case and trimming; a repeat, a `null` and a key the catalog does not have (unknown, or with only flagged songs) are ignored. `null` or empty `p_keys` gives `ready: false`, `level: 0`. No song count is in the answer.

**Errors**: more than 200 elements in `p_keys` (repeats and `null`s count) is `22023 too_many_artists`.

---

## 4. Supabase Realtime (Subscriptions)

The frontend uses `@supabase/supabase-js`'s `channel()` API to subscribe to row-level changes. Three subscriptions per game.

### 4.1 Channel: `game:{game_code}`

Subscribes to row changes on three tables, filtered by `game_code`:

```ts
supabase
  .channel(`game:${gameCode}`)
  .on('postgres_changes', {
    event: '*',
    schema: 'public',
    table: 'active_games',
    filter: `game_code=eq.${gameCode}`
  }, handleGameChange)
  .on('postgres_changes', {
    event: '*',
    schema: 'public',
    table: 'game_teams',
    filter: `game_code=eq.${gameCode}`
  }, handleTeamChange)
  .on('postgres_changes', {
    event: '*',
    schema: 'public',
    table: 'game_rounds',
    filter: `game_code=eq.${gameCode}`
  }, handleRoundChange)
  .subscribe();
```

### 4.2 Event payloads

Each `postgres_changes` callback receives:
```ts
{
  schema: 'public',
  table: 'active_games' | 'game_teams' | 'game_rounds',
  commit_timestamp: string,
  eventType: 'INSERT' | 'UPDATE' | 'DELETE',
  new: <row | {}>,    // present on INSERT and UPDATE
  old: <row | {}>,    // present on UPDATE and DELETE (only PK by default)
  errors: null | string[]
}
```

The frontend maintains derived state:
- **Game state**: latest `active_games` row. A `game_rounds` INSERT that is strictly ahead of the local game row ALSO advances this (status/round pointers/lock cleared): `start_round` writes both rows in one transaction, so the reducer derives the game-row transition from the surviving INSERT even when the `active_games` UPDATE event is lost (#254; see `realtime-design.md` §5).
- **Teams**: full team list, updated on INSERT/UPDATE/DELETE.
- **Current round**: the `game_rounds` row whose id matches `active_games.current_round_id`.

### 4.3 Buzz lock event (specifically)

When a team buzzes:
1. `buzz_in` UPDATEs `active_games` setting `buzzed_team_id` and `locked_at`.
2. Realtime fires `postgres_changes` on `active_games` with `eventType: 'UPDATE'` and the new row.
3. All subscribed clients see `new.buzzed_team_id` go non-null and update their UI.

The same write can also produce `buzz_locked` on the private `buzz:{game_code}` Broadcast topic. Its payload is the public game row used by the live game snapshot, including the current round, winner, lock timestamp, and `buzz_revision`. Both transports carry the same revision. The client applies whichever arrives first and uses the revision to reject older game rows. Unlocks and score updates continue over Postgres Changes, with snapshots as the recovery path.

The lock *clears* the same way — an `active_games` UPDATE with `buzzed_team_id: null` (from `release_buzz_lock`, `award_attempt`'s wrong branch, or `select_next_song`). Two resilience paths cover a lost clear event: the round-advance clear is re-derived from the same-transaction `game_rounds` INSERT, and the mid-round clears are caught by the lock-aware backstop re-fetch (15s while a lock is held locally, 60s otherwise) (#254).

### 4.3a Song loading broadcasts (on `game:{game_code}`)

The host console also sends two Realtime **Broadcast** events on the same public `game:{game_code}` channel. Every client binds them with `.on('broadcast', { event }, cb)` on that channel. No table or RPC is involved.

| Event | Payload | Sent when |
|---|---|---|
| `song_loading` | `{ "round_number": 4 }` | the host requests the round's song load at Next round / Start game |
| `song_playing` | `{ "round_number": 4 }` | that load reaches PLAYING, errors, hits the 8 s song-start timeout, or is dropped |

`round_number` is the round the song belongs to: a whole number from 1 to 10,000. Receivers drop anything else. Team phones and the Display show "Song loading…" between the two events for the round on screen, after a 2 s delay, and hide it on `song_playing`, a buzz lock, a new round, or 12 s after `song_loading`. It is a hint, never a gate: no client blocks or delays a buzz on it, and the server does not know these events exist. Rules and fail-safes: `realtime-design.md` §5 "Song loading signal"; trust: `security-rls.md` §3.

### 4.4 Reconnection

`supabase-js` auto-reconnects with exponential backoff. On reconnect, it re-fetches the current state via the channel. The frontend should re-fetch the latest `active_games` row via `select()` after `subscribe()` to handle missed events during the disconnect.

```ts
channel.subscribe(async (status) => {
  if (status === 'SUBSCRIBED') {
    const { data } = await supabase
      .from('active_games')
      .select('*, game_teams(*), game_rounds(*)')
      .eq('game_code', gameCode)
      .single();
    setGameState(data);
  }
});
```

### 4.5 Quotas

Free tier: 200 concurrent peers, 2M messages/month, 100 channels per client. See `free-tier-budget.md` for capacity analysis.

---

## 5. Headers and CORS

### CORS

FastAPI allows: `https://soundclash.org`, `https://www.soundclash.org`, and (in dev) `http://localhost:5173`. The list is overridable as a comma-separated `CORS_ORIGINS` env var.

Optionally, `CORS_ORIGIN_REGEX` adds a pattern for origins the exact-match list can't name because their hostname varies per deployment. Production sets it to admit the per-PR Cloudflare Pages previews:

```
CORS_ORIGIN_REGEX=^https://[a-z0-9][a-z0-9-]*\.sound-clash\.pages\.dev$
```

Unset (the default), `allow_origin_regex` is `None` and only the exact-match list applies. Any value must be anchored at both ends — an unanchored pattern would also match a lookalike host such as `https://pr-1.sound-clash.pages.dev.evil.example`. Note that CORS is not a privilege boundary here: `POST /games` is unauthenticated by design, host-only endpoints are gated by `X-Manager-Token`, and the song catalog by `X-Admin-Password`.

Methods: `GET, POST, PUT, DELETE, OPTIONS`. Headers: `Content-Type, X-Admin-Password, X-Manager-Token`.

### Cache-Control

- `GET /genres`: `public, max-age=600` (genres rarely change)
- All game-state endpoints: `no-store` (game state is live)
- `GET /admin/songs`: `private, no-cache`

### Versioning

The API is unversioned at MVP. Breaking changes will introduce `/v2/` prefix. The frontend pins a known-good API SHA in `VITE_API_VERSION` for diagnostics.

---

## 6. Rate Limits (server-side)

FastAPI uses `slowapi` (Redis-free, in-memory):

| Endpoint | Limit | Reason |
|---|---|---|
| `POST /games` | 10 / minute / IP | Prevent game-code spam |
| `POST /setlists/check` | 10 / minute / IP | Each call matches up to 300 lines; slows probing of the catalog |
| `POST /games/*/teams` | 30 / minute / IP | Prevent team-spam DoS |
| `POST /games/*/rejoin` | 30 / minute / IP | Prevent rejoin-token brute force |
| `GET /games/*/teams/*/rejoin-token` | 100 / minute / IP | Host-only; conservative cap |
| `POST /admin/songs/bulk-import` | 5 / minute / IP | Heavy operation |
| `POST /admin/songs/check-availability` | 10 / minute / IP | Each call fans out network probes |
| All admin endpoints | 100 / minute / IP | Conservative cap |

`buzz_in` RPC is not rate-limited at the API layer (Postgres handles concurrency safely). Future: add Postgres-side rate limit if abuse seen.

---

## 7. Idempotency

- `POST /games`: not idempotent (each call creates a new game). Frontend must not retry on network error without user confirmation.
- `POST /games/{code}/teams`: NOT idempotent. A repeat call with a name already in the game is a `conflict` (409), not a hand-back of the existing team; resuming a team goes through the browser's stored identity or `POST /games/{code}/rejoin`. The UNIQUE `(game_code, name)` constraint is the backstop for the tiny select-then-insert race.
- `select_next_song` RPC (direct from manager browser): NOT idempotent; each call advances the round number and inserts a new `game_rounds` row. The prior round is closed defensively inside the function; calling on an already-ended game raises `game_ended`.
- `award_attempt` RPC (direct from manager browser): NOT idempotent. Each call records one attempt against the open round. Manager UI guards against double-submit with a busy flag; the SQL function additionally raises `title_already_claimed` / `artist_already_claimed` on retry. Calling on an ended round raises `round_already_ended`.
- `release_buzz_lock` RPC (direct from manager browser): idempotent on the unlock side; safe to call when no buzz is held.
- `extend_game` RPC (direct from manager browser): NOT idempotent; each call adds another hour to `expires_at`. The manager UI disables the banner button from click until the bumped value arrives over Realtime, so a double-tap can't stack a second hour.
- `POST /games/{code}/end`: idempotent; calling on an already-`ended` game is a 409 (conflict), not a no-op, to surface the inconsistency to the manager UI.
- `buzz_in` RPC: implicitly idempotent (the `IS NULL` predicate prevents double-claim).

---

## 8. Out of Scope (for MVP)

- Pagination cursor for `/admin/songs` (offset pagination only)
- WebHooks
- API key for third parties
- Public songs API
- OpenAPI / Swagger UI (will be auto-generated by FastAPI but not formally maintained)
- gRPC, GraphQL
