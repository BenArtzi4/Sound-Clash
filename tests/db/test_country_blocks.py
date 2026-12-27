"""Songs whose video is blocked in the host's country (migration 067).

Spec: docs/rpc-functions.md (pick_next_song, pick_next_pool_song,
game_pool_summary) and docs/data-model.md (video_country_blocks,
game_secrets.host_country).

One rule for every kind of game: a blocked song is drawn only when no other
song is left. So the filter never ends a game.
"""

from __future__ import annotations

import asyncio
import uuid

import asyncpg
import pytest

from ._helpers import create_test_game, create_test_song, fetch_manager_token

pytestmark = [pytest.mark.needs_docker, pytest.mark.asyncio]

PEEK = "SELECT song_id FROM peek_next_song($1, $2)"
NEXT = "SELECT song_id FROM select_next_song($1, $2, NULL::uuid, NULL::integer)"
GUARDED = "SELECT song_id FROM select_next_song($1, $2, $3, $4)"


async def _song(
    conn: asyncpg.Connection, blocked_in: list[str] | None = None, genre: str | None = None
) -> uuid.UUID:
    video = uuid.uuid4().hex[:11]
    song = await create_test_song(
        conn, artist=f"Artist {uuid.uuid4().hex[:8]}", youtube_id=video
    )
    if blocked_in:
        await conn.execute(
            "INSERT INTO video_country_blocks (youtube_id, blocked_in) VALUES ($1, $2)",
            video,
            blocked_in,
        )
    if genre:
        await conn.execute(
            "INSERT INTO song_genres SELECT $1, id FROM genres WHERE slug = $2", song, genre
        )
    return song


async def _game(
    conn: asyncpg.Connection, country: str | None, *genres: str
) -> tuple[str, uuid.UUID]:
    code = await create_test_game(conn, status="waiting")
    await conn.execute(
        """UPDATE active_games
              SET selected_genres = ARRAY(SELECT id FROM genres WHERE slug = ANY ($2::text[]))
            WHERE game_code = $1""",
        code,
        list(genres),
    )
    await conn.execute(
        "UPDATE game_secrets SET host_country = $2 WHERE game_code = $1", code, country
    )
    return code, await fetch_manager_token(conn, code)


async def _save_pool(
    conn: asyncpg.Connection, code: str, listed: list[uuid.UUID], fill: list[uuid.UUID]
) -> None:
    await conn.fetchval(
        "SELECT save_game_setlist($1, $2::uuid[], $3::uuid[], $4)", code, listed, fill, len(listed)
    )


# ---------------------------------------------------------------------------
# Genre games
# ---------------------------------------------------------------------------


async def test_blocked_songs_wait_until_the_rest_are_played(db: asyncpg.Connection) -> None:
    playable = {await _song(db, genre="rock") for _ in range(6)}
    blocked = {await _song(db, ["DE", "US"], "rock") for _ in range(6)}
    code, token = await _game(db, "DE", "rock")
    for _ in range(30):
        assert await db.fetchval(PEEK, code, token) in playable
    assert {await db.fetchval(NEXT, code, token) for _ in range(6)} == playable
    # Only blocked songs are left: they play, and the game does not end early.
    assert {await db.fetchval(NEXT, code, token) for _ in range(6)} == blocked
    with pytest.raises(asyncpg.PostgresError, match="no_more_songs"):
        await db.fetchval(NEXT, code, token)


@pytest.mark.parametrize("country", [None, "IL", "XX"])
async def test_other_and_unknown_countries_are_not_filtered(
    db: asyncpg.Connection, country: str | None
) -> None:
    songs = {await _song(db, genre="rock"), await _song(db, ["DE"], "rock")}
    code, token = await _game(db, country, "rock")
    seen = {await db.fetchval(PEEK, code, token) for _ in range(40)}
    assert seen == songs


async def test_every_song_blocked_still_plays_them_all(db: asyncpg.Connection) -> None:
    songs = {await _song(db, ["DE"], "rock") for _ in range(4)}
    code, token = await _game(db, "DE", "rock")
    assert {await db.fetchval(NEXT, code, token) for _ in range(4)} == songs


async def test_a_genre_with_only_blocked_songs_gives_way(db: asyncpg.Connection) -> None:
    """Genre balance must not pull a blocked song forward: a genre with nothing
    playable left counts as used up, however far behind it is."""
    rock = {await _song(db, genre="rock") for _ in range(10)}
    blocked = await _song(db, ["DE"], "pop")
    code, token = await _game(db, "DE", "rock", "pop")
    assert {await db.fetchval(NEXT, code, token) for _ in range(10)} == rock
    assert await db.fetchval(NEXT, code, token) == blocked


async def test_a_new_video_is_not_held_back_by_the_old_ones_list(db: asyncpg.Connection) -> None:
    song = await _song(db, ["DE"], "rock")
    other = await _song(db, genre="rock")
    code, token = await _game(db, "DE", "rock")
    assert {await db.fetchval(PEEK, code, token) for _ in range(20)} == {other}
    await db.execute("UPDATE songs SET youtube_id = 'newvideo001' WHERE id = $1", song)
    assert {await db.fetchval(PEEK, code, token) for _ in range(40)} == {song, other}


async def test_peek_commit_and_explicit_choice(db: asyncpg.Connection) -> None:
    playable = await _song(db, genre="rock")
    blocked = await _song(db, ["DE"], "rock")
    code, token = await _game(db, "DE", "rock")
    peeked = await db.fetchval(PEEK, code, token)
    assert peeked == playable
    assert await db.fetchval(GUARDED, code, token, peeked, 0) == playable
    # An explicit choice is not filtered, as for a flagged video.
    assert await db.fetchval(GUARDED, code, token, blocked, None) == blocked


async def test_two_hosts_press_next_at_once(
    db: asyncpg.Connection, pool: asyncpg.Pool
) -> None:
    playable = {await _song(db, genre="rock") for _ in range(3)}
    await _song(db, ["DE"], "rock")
    code, token = await _game(db, "DE", "rock")

    async def press() -> object:
        async with pool.acquire() as conn:
            try:
                return await conn.fetchval(GUARDED, code, token, None, 0)
            except asyncpg.PostgresError as err:
                return str(err)

    answers = await asyncio.gather(press(), press())
    assert answers.count("stale_round") == 1
    assert len(playable & set(answers)) == 1
    assert await db.fetchval("SELECT count(*) FROM game_rounds WHERE game_code = $1", code) == 1


# ---------------------------------------------------------------------------
# My own list and Pick artists (both play a game_song_pool)
# ---------------------------------------------------------------------------


async def test_list_then_extras_then_blocked(db: asyncpg.Connection) -> None:
    listed = {await _song(db) for _ in range(3)}
    listed_blocked = {await _song(db, ["DE"]) for _ in range(2)}
    extra = {await _song(db) for _ in range(2)}
    extra_blocked = {await _song(db, ["DE"])}
    code, token = await _game(db, "DE")
    await _save_pool(db, code, [*listed, *listed_blocked], [*extra, *extra_blocked])

    for expected in (listed, extra, listed_blocked, extra_blocked):
        assert await db.fetchval(PEEK, code, token) in expected
        assert {await db.fetchval(NEXT, code, token) for _ in expected} == expected
    with pytest.raises(asyncpg.PostgresError, match="no_more_songs"):
        await db.fetchval(NEXT, code, token)


async def test_list_game_with_no_country_is_not_filtered(db: asyncpg.Connection) -> None:
    songs = {await _song(db), await _song(db, ["DE"])}
    code, token = await _game(db, None)
    await _save_pool(db, code, list(songs), [])
    assert {await db.fetchval(PEEK, code, token) for _ in range(40)} == songs


async def test_artist_game_keeps_blocked_songs_for_last(db: asyncpg.Connection) -> None:
    names, playable, blocked = [], set(), set()
    for a in range(5):
        names.append(f"singer {a}")
        for n in range(13):
            video = uuid.uuid4().hex[:11]
            song = await create_test_song(db, artist=names[-1], youtube_id=video)
            (blocked if n == 0 else playable).add(song)
            if n == 0:
                await db.execute(
                    "INSERT INTO video_country_blocks (youtube_id, blocked_in) VALUES ($1, '{DE}')",
                    video,
                )
    code, token = await _game(db, "DE")
    # The pool holds them all: the 60-song rule is about the catalog, not the country.
    assert await db.fetchval("SELECT save_game_artists($1, $2::text[])", code, names) == 65
    first = [await db.fetchval(NEXT, code, token) for _ in range(60)]
    assert set(first) == playable
    assert {await db.fetchval(NEXT, code, token) for _ in range(5)} == blocked


async def test_summary_does_not_count_blocked_songs_as_left(db: asyncpg.Connection) -> None:
    listed = [await _song(db), await _song(db, ["DE"])]
    extra = [await _song(db), await _song(db, ["DE"])]
    for country, left in (("DE", (1, 1)), ("IL", (2, 2)), (None, (2, 2))):
        code, token = await _game(db, country)
        await _save_pool(db, code, listed, extra)
        row = await db.fetchrow("SELECT * FROM game_pool_summary($1, $2)", code, token)
        assert (row["list_left"], row["extra_left"]) == left
        assert (row["list_songs"], row["extra_songs"]) == (2, 2)


# ---------------------------------------------------------------------------
# Storage
# ---------------------------------------------------------------------------


async def test_country_goes_with_the_game_and_rejects_other_text(db: asyncpg.Connection) -> None:
    code, _ = await _game(db, "DE")
    for bad in ("de", "DEU", "", "1.2.3.4"):
        with pytest.raises(asyncpg.CheckViolationError):
            await db.execute(
                "UPDATE game_secrets SET host_country = $2 WHERE game_code = $1", code, bad
            )
    await db.execute("DELETE FROM active_games WHERE game_code = $1", code)
    assert await db.fetchval("SELECT count(*) FROM game_secrets WHERE game_code = $1", code) == 0


async def test_players_cannot_read_the_country_data(
    db: asyncpg.Connection, anon_conn: asyncpg.Connection
) -> None:
    for sql in (
        "SELECT 1 FROM video_country_blocks",
        "SELECT host_country FROM game_secrets",
    ):
        with pytest.raises(asyncpg.InsufficientPrivilegeError):
            await anon_conn.fetch(sql)
    assert await db.fetchval(
        "SELECT relrowsecurity FROM pg_class WHERE oid = 'video_country_blocks'::regclass"
    )
    assert not await db.fetchval(
        "SELECT count(*) FROM pg_publication_tables WHERE tablename = 'video_country_blocks'"
    )
    # The backend may set the country and still not the manager token.
    for column, allowed in (("host_country", True), ("manager_token", False)):
        assert allowed is await db.fetchval(
            "SELECT has_column_privilege('service_role', 'game_secrets', $1, 'UPDATE')", column
        )
