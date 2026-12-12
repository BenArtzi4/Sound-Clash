"""Final standings and setlists follow the commit order of host actions."""

import asyncpg
import pytest

from ._helpers import (
    call_buzz_in,
    create_test_game,
    create_test_song,
    create_test_team,
    fetch_manager_token,
    while_first_transaction_is_open,
)

pytestmark = [pytest.mark.asyncio, pytest.mark.needs_docker]


@pytest.mark.parametrize("finish", ["end", "sweep"])
@pytest.mark.parametrize("action_first", [True, False])
@pytest.mark.parametrize(
    ("action", "points", "rounds"),
    [("verdict", 10, 1), ("direct_bonus", 4, 1), ("rest_bonus", 7, 1), ("advance", 0, 2)],
)
async def test_finish_and_host_action_in_both_orders(
    db, pool, finish, action_first, action, points, rounds
):
    code = await create_test_game(db)
    team = await create_test_team(db, code, name="Alpha")
    await create_test_team(db, code, name="Bravo")
    token = await fetch_manager_token(db, code)
    song = await create_test_song(db)
    next_song = await create_test_song(db, youtube_id="bcdefghijkl")
    round_id = await db.fetchval("SELECT start_round($1, $2)", code, song)
    assert (await call_buzz_in(db, code, team, round_id=round_id))["locked"]
    attempt = await db.fetchval(
        "SELECT buzz_attempt_id FROM active_games WHERE game_code = $1", code
    )
    genre = await db.fetchval("SELECT id FROM genres WHERE slug = 'rock'")
    await db.execute(
        "UPDATE active_games SET selected_genres = ARRAY[$2::uuid] WHERE game_code = $1",
        code,
        genre,
    )
    await db.execute(
        "INSERT INTO song_genres (song_id, genre_id) VALUES ($1, $2)", next_song, genre
    )

    async def finalize(conn):
        if finish == "sweep":
            return await conn.fetchval("SELECT cleanup_expired_games()")
        return await conn.fetchval("SELECT end_game($1)", code)

    async def mutate(conn):
        match action:
            case "verdict":
                return await conn.fetchval(
                    "SELECT team_total_score FROM award_attempt($1, $2, true, false, false, $3, $4)",
                    code,
                    round_id,
                    token,
                    attempt,
                )
            case "direct_bonus":
                return await conn.fetchval(
                    "SELECT award_manager_bonus($1, $2, $3)", code, token, team
                )
            case "rest_bonus":
                return await conn.fetchval("SELECT award_bonus($1, $2, 7)", code, team)
            case "advance":
                return await conn.fetchval(
                    "SELECT round_number FROM select_next_song($1, $2, $3, 1)",
                    code,
                    token,
                    next_song,
                )

    if finish == "sweep":
        await db.execute(
            "UPDATE active_games SET expires_at = now() - interval '1 minute' WHERE game_code = $1",
            code,
        )

    if action_first:
        accepted, finalized = await while_first_transaction_is_open(db, pool, mutate, finalize)
        assert accepted == (rounds if action == "advance" else points)
        assert not isinstance(finalized, Exception)
    else:
        _, rejected = await while_first_transaction_is_open(db, pool, finalize, mutate)
        if finish == "sweep":
            assert isinstance(rejected, asyncpg.NoDataFoundError)
            assert str(rejected) in {"game_not_found", "round_not_found"}
        else:
            assert isinstance(rejected, asyncpg.RaiseError)
            assert str(rejected) == (
                "game_already_ended" if action.endswith("bonus") else "game_ended"
            )

    expected_scores = {"Alpha": points if action_first else 0, "Bravo": 0}
    history = await db.fetchrow("SELECT * FROM game_history WHERE game_code = $1", code)
    assert history["round_count"] == (rounds if action_first else 1)
    archived_teams = await db.fetch(
        "SELECT name, score FROM game_history_teams WHERE game_history_id = $1", history["id"]
    )
    assert dict(archived_teams) == expected_scores
    archived_songs = await db.fetch(
        "SELECT song_id FROM game_history_songs WHERE game_history_id = $1 ORDER BY round_number",
        history["id"],
    )
    assert [row["song_id"] for row in archived_songs] == (
        [song, next_song] if action_first and action == "advance" else [song]
    )
    if finish == "end":
        live_teams = await db.fetch("SELECT name, score FROM game_teams WHERE game_code = $1", code)
        assert dict(live_teams) == expected_scores
    else:
        assert not await db.fetchval("SELECT 1 FROM active_games WHERE game_code = $1", code)


async def test_sweep_rechecks_expiry_after_waiting_for_extension(db, pool):
    code = await create_test_game(db, expires_in_hours=-1)
    token = await fetch_manager_token(db, code)
    song = await create_test_song(db)
    await db.fetchval("SELECT start_round($1, $2)", code, song)

    _, deleted = await while_first_transaction_is_open(
        db,
        pool,
        lambda conn: conn.fetchval("SELECT extend_game($1, $2)", code, token),
        lambda conn: conn.fetchval("SELECT cleanup_expired_games()"),
    )

    assert deleted == 0
    assert await db.fetchval(
        "SELECT expires_at > now() FROM active_games WHERE game_code = $1", code
    )
    assert not await db.fetchval("SELECT 1 FROM game_history WHERE game_code = $1", code)
