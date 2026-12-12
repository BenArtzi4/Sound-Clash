"""RLS; anon EXECUTE grants on the RPC functions.

Spec: docs/security-rls.md §2.

Thirteen RPCs are callable by anon. Eight check the caller inside the function
body before performing any work, so the function-level EXECUTE grant is safe:
``buzz_in`` (since migration 006; it checks the game and the team), and seven
that check the per-game manager token -- ``award_attempt`` and
``release_buzz_lock`` (as of migration 021, with the legacy un-tokenised
overloads retired by migration 023), ``select_next_song`` (as of migration
022), ``peek_next_song`` (the read-only prebuffer probe, as of migration 029),
``extend_game`` (the "keep playing" TTL bump, as of migration 039),
``award_manager_bonus`` (migration 055) and ``game_pool_summary`` (the custom
setlist's progress line, migration 060). Five more take no token and write
nothing: ``song_pool_counts`` (migration 052; SECURITY DEFINER since 053), a
read-only aggregate of song counts, ``game_setlist`` / ``round_song``
(migration 053), which return song metadata only for songs the given game
played, and ``list_pickable_artists`` / ``artist_pick_status`` (migration
062), which return artist names, kinds and spellings, or ready plus a coarse
level -- never a song or a song count. The sixteen backend-only RPCs --
``start_round``, ``end_round``, ``award_bonus``, ``end_game``,
``cleanup_expired_games``, ``archive_game``, ``set_song_availability``,
``pick_next_song``, ``song_artist_keys``, ``pick_next_pool_song``,
``save_game_setlist``, ``record_song_demand``, ``artist_game_rule``,
``pickable_credits``, ``save_game_artists`` and ``save_catalog_song`` -- must still reject anon.
"""

from __future__ import annotations

import uuid

import asyncpg
import pytest

from ._helpers import call_buzz_in, create_test_game, create_test_song, create_test_team

pytestmark = pytest.mark.needs_docker


@pytest.mark.asyncio
@pytest.mark.parametrize("guarded", [False, True])
async def test_anon_can_execute_buzz_in(
    db: asyncpg.Connection, anon_conn: asyncpg.Connection, guarded: bool
) -> None:
    game_code = await create_test_game(db, status="playing")
    team_id = await create_test_team(db, game_code)
    song_id = await create_test_song(db)
    round_id = await db.fetchval("SELECT start_round($1, $2)", game_code, song_id)
    row = await call_buzz_in(anon_conn, game_code, team_id, round_id=round_id if guarded else None)
    assert row is not None and row["locked"] is True


@pytest.mark.asyncio
async def test_anon_cannot_execute_start_round(
    db: asyncpg.Connection, anon_conn: asyncpg.Connection
) -> None:
    game_code = await create_test_game(db)
    song_id = await create_test_song(db)
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        await anon_conn.execute("SELECT start_round($1, $2)", game_code, song_id)


@pytest.mark.asyncio
async def test_anon_can_execute_award_attempt_but_token_check_runs(
    anon_conn: asyncpg.Connection,
) -> None:
    """Migration 021: anon CAN call award_attempt, but the function body's
    manager_token check rejects forged calls. The error must be
    'manager_token_required' (sqlstate 28000), not 'insufficient privilege'.
    Calls the boolean overload (mig 043; the integer one was dropped by mig
    044)."""
    with pytest.raises(asyncpg.PostgresError) as exc:
        await anon_conn.execute(
            "SELECT award_attempt($1, $2, false, false, false, $3)",
            "ABCDEF",
            uuid.uuid4(),
            uuid.uuid4(),
        )
    # We don't get InsufficientPrivilegeError -- anon does have EXECUTE.
    assert not isinstance(exc.value, asyncpg.InsufficientPrivilegeError)
    # Either game_not_found (P0002) or manager_token_required (28000),
    # depending on whether the game-code lookup hits first; both prove the
    # function ran and refused, not that anon was denied at the grant gate.
    assert exc.value.sqlstate in ("P0002", "28000")


@pytest.mark.asyncio
async def test_anon_can_execute_release_buzz_lock_but_token_check_runs(
    anon_conn: asyncpg.Connection,
) -> None:
    with pytest.raises(asyncpg.PostgresError) as exc:
        await anon_conn.execute("SELECT release_buzz_lock($1, $2)", "ABCDEF", uuid.uuid4())
    assert not isinstance(exc.value, asyncpg.InsufficientPrivilegeError)
    assert exc.value.sqlstate in ("P0002", "28000")


@pytest.mark.asyncio
async def test_anon_can_execute_select_next_song_but_token_check_runs(
    anon_conn: asyncpg.Connection,
) -> None:
    """Migration 022: anon CAN call select_next_song, but the in-function
    manager_token check rejects forged calls. The error must be
    ``manager_token_required`` (sqlstate 28000) or, if the game-code lookup
    fires first, ``game_not_found`` (P0002). Either way the function ran --
    it wasn't blocked at the grant gate."""
    with pytest.raises(asyncpg.PostgresError) as exc:
        await anon_conn.execute(
            "SELECT select_next_song($1, $2, NULL::uuid)",
            "ABCDEF",
            uuid.uuid4(),
        )
    assert not isinstance(exc.value, asyncpg.InsufficientPrivilegeError)
    assert exc.value.sqlstate in ("P0002", "28000")


@pytest.mark.asyncio
async def test_anon_can_execute_peek_next_song_but_token_check_runs(
    anon_conn: asyncpg.Connection,
) -> None:
    """Migration 029: anon CAN call peek_next_song (the read-only prebuffer
    probe), but the in-function manager_token check rejects forged calls. The
    error must be ``manager_token_required`` (sqlstate 28000) or, if the
    game-code lookup fires first, ``game_not_found`` (P0002) -- either way the
    function ran, it wasn't blocked at the grant gate."""
    with pytest.raises(asyncpg.PostgresError) as exc:
        await anon_conn.execute(
            "SELECT peek_next_song($1, $2)",
            "ABCDEF",
            uuid.uuid4(),
        )
    assert not isinstance(exc.value, asyncpg.InsufficientPrivilegeError)
    assert exc.value.sqlstate in ("P0002", "28000")


@pytest.mark.asyncio
async def test_anon_can_execute_extend_game_but_token_check_runs(
    anon_conn: asyncpg.Connection,
) -> None:
    """Migration 039: anon CAN call extend_game (the manager console's "keep
    playing" TTL bump), but the in-function manager_token check rejects forged
    calls. The error must be ``manager_token_required`` (sqlstate 28000) or,
    if the game-code lookup fires first, ``game_not_found`` (P0002) -- either
    way the function ran, it wasn't blocked at the grant gate."""
    with pytest.raises(asyncpg.PostgresError) as exc:
        await anon_conn.execute(
            "SELECT extend_game($1, $2)",
            "ABCDEF",
            uuid.uuid4(),
        )
    assert not isinstance(exc.value, asyncpg.InsufficientPrivilegeError)
    assert exc.value.sqlstate in ("P0002", "28000")


@pytest.mark.asyncio
async def test_anon_can_execute_the_catalogue_rpcs(
    anon_conn: asyncpg.Connection,
) -> None:
    """Migration 053: anon CAN call game_setlist and round_song. An unknown
    game code is not an error, just zero rows (behaviour is pinned in
    test_catalogue_rpcs.py)."""
    assert await anon_conn.fetch("SELECT * FROM game_setlist($1)", "ABCDEF") == []
    assert await anon_conn.fetch("SELECT * FROM round_song($1, $2)", "ABCDEF", uuid.uuid4()) == []


@pytest.mark.asyncio
async def test_anon_cannot_execute_end_round(
    anon_conn: asyncpg.Connection,
) -> None:
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        await anon_conn.execute(
            "SELECT end_round($1, $2)",
            "ABCDEF",
            uuid.uuid4(),
        )


@pytest.mark.asyncio
async def test_anon_cannot_execute_award_bonus(
    anon_conn: asyncpg.Connection,
) -> None:
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        await anon_conn.execute(
            "SELECT award_bonus($1, $2)",
            "ABCDEF",
            uuid.uuid4(),
        )


@pytest.mark.asyncio
async def test_anon_cannot_execute_end_game(
    db: asyncpg.Connection, anon_conn: asyncpg.Connection
) -> None:
    game_code = await create_test_game(db)
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        await anon_conn.execute("SELECT end_game($1)", game_code)


@pytest.mark.asyncio
async def test_anon_cannot_execute_cleanup_expired_games(
    anon_conn: asyncpg.Connection,
) -> None:
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        await anon_conn.execute("SELECT cleanup_expired_games()")


@pytest.mark.asyncio
async def test_anon_cannot_execute_archive_game(
    db: asyncpg.Connection, anon_conn: asyncpg.Connection
) -> None:
    """Migration 033: archive_game is service-role-only (called only from inside
    end_game / cleanup_expired_games). anon must be denied at the grant gate."""
    game_code = await create_test_game(db)
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        await anon_conn.execute("SELECT archive_game($1)", game_code)


@pytest.mark.asyncio
async def test_anon_cannot_execute_set_song_availability(
    anon_conn: asyncpg.Connection,
) -> None:
    """Migration 045: set_song_availability is service-role-only (the admin
    scan's commit path). anon must be denied at the grant gate -- otherwise
    anyone could bury the whole catalog."""
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        await anon_conn.execute(
            "SELECT set_song_availability($1::uuid[], $2::uuid[])",
            [uuid.uuid4()],
            [],
        )


@pytest.mark.asyncio
async def test_anon_cannot_execute_pick_next_song(
    anon_conn: asyncpg.Connection,
) -> None:
    """Migration 048: pick_next_song is the internal balanced-turns helper
    behind select_next_song / peek_next_song. It takes no manager token, so it
    must not be callable from the browser."""
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        await anon_conn.execute(
            "SELECT pick_next_song($1, $2::uuid[], $3::integer[])",
            "ABCDEF",
            [uuid.uuid4()],
            [],
        )


@pytest.mark.asyncio
async def test_anon_cannot_execute_the_song_pool_helpers(
    anon_conn: asyncpg.Connection,
) -> None:
    """Migration 060: pick_next_pool_song (the custom-game picker) and
    save_game_setlist (the backend's pool writer) take no manager token, so
    the browser must not reach them."""
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        await anon_conn.execute("SELECT pick_next_pool_song($1)", "ABCDEF")
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        await anon_conn.execute(
            "SELECT save_game_setlist($1, $2::uuid[], $3::uuid[], $4)",
            "ABCDEF",
            [uuid.uuid4()],
            [],
            1,
        )


@pytest.mark.asyncio
async def test_anon_cannot_execute_record_song_demand(
    anon_conn: asyncpg.Connection,
) -> None:
    """Migration 061: record_song_demand (the backend's demand-queue writer)
    takes no token, so anon could flood the queue."""
    with pytest.raises(asyncpg.InsufficientPrivilegeError):
        await anon_conn.execute(
            "SELECT record_song_demand($1::text[], $2::text[])",
            ["example line"],
            ["Example - Line"],
        )


@pytest.mark.asyncio
async def test_anon_can_execute_the_artist_pick_rpcs(
    db: asyncpg.Connection, anon_conn: asyncpg.Connection
) -> None:
    """Migration 062: anon CAN call list_pickable_artists and
    artist_pick_status (the Pick artists tab). Both are SECURITY DEFINER, so
    they read the catalog although anon cannot; neither answer holds a song or
    a song count (pinned in test_pick_artists.py)."""
    await create_test_song(db, artist="Zed Band", youtube_id=uuid.uuid4().hex[:11])
    rows = await anon_conn.fetch("SELECT * FROM list_pickable_artists()")
    assert [dict(r) for r in rows] == [
        {"artist_key": "zed band", "name": "Zed Band", "kind": "en", "aliases": []}
    ]
    status = await anon_conn.fetchrow("SELECT * FROM artist_pick_status($1::text[])", ["zed band"])
    assert dict(status) == {"ready": False, "level": 1, "levels": 4, "min_artists": 5}


@pytest.mark.asyncio
async def test_anon_cannot_execute_the_artist_game_helpers(
    db: asyncpg.Connection, anon_conn: asyncpg.Connection
) -> None:
    """Migration 062: the rule, the credit splitter (it returns song ids) and
    the pool writer the backend calls on "Create game" take no token, so the
    browser must not reach them."""
    game_code = await create_test_game(db)
    for sql, args in (
        ("SELECT save_game_artists($1, $2::text[])", (game_code, ["zed band"])),
        ("SELECT * FROM artist_game_rule()", ()),
        ("SELECT * FROM pickable_credits()", ()),
    ):
        with pytest.raises(asyncpg.InsufficientPrivilegeError):
            await anon_conn.fetch(sql, *args)


@pytest.mark.asyncio
async def test_anon_can_execute_game_pool_summary_but_token_check_runs(
    anon_conn: asyncpg.Connection,
) -> None:
    """Migration 060: anon CAN call game_pool_summary (the host console's
    "Your list: N of M left" line), but the in-function manager_token check
    rejects forged calls -- it wasn't blocked at the grant gate."""
    with pytest.raises(asyncpg.PostgresError) as exc:
        await anon_conn.execute(
            "SELECT * FROM game_pool_summary($1, $2)",
            "ABCDEF",
            uuid.uuid4(),
        )
    assert not isinstance(exc.value, asyncpg.InsufficientPrivilegeError)
    assert exc.value.sqlstate in ("P0002", "28000")


@pytest.mark.asyncio
async def test_anon_peek_reaches_the_revoked_helper_through_the_definer(
    db: asyncpg.Connection, anon_conn: asyncpg.Connection
) -> None:
    """Migration 048: with a valid token, anon's peek_next_song returns a song
    even though anon cannot call pick_next_song directly -- the SECURITY
    DEFINER RPC calls the helper as its owner."""
    game_code = await create_test_game(db, status="playing")
    token = await db.fetchval(
        "SELECT manager_token FROM game_secrets WHERE game_code = $1", game_code
    )
    rock = await db.fetchval("SELECT id FROM genres WHERE slug = 'rock'")
    await db.execute(
        "UPDATE active_games SET selected_genres = ARRAY[$1::uuid] WHERE game_code = $2",
        rock,
        game_code,
    )
    song = await create_test_song(db, youtube_id=uuid.uuid4().hex[:11])
    await db.execute("INSERT INTO song_genres (song_id, genre_id) VALUES ($1, $2)", song, rock)

    row = await anon_conn.fetchrow("SELECT song_id FROM peek_next_song($1, $2)", game_code, token)
    assert row is not None and row["song_id"] == song


# ----- migration 020: explicit grant state on the backend-only RPCs ----------
#
# On hosted Supabase a `REVOKE ... FROM PUBLIC` is not enough, because the
# project bootstrap grants EXECUTE on every public function directly to
# anon / authenticated / service_role. Migration 020 revokes from anon and
# authenticated explicitly and re-asserts the grant for service_role. These
# tests pin the resulting grant matrix (they run on the bare Postgres used by
# the DB suite, where 020's REVOKE-from-anon is a no-op but the GRANT-to-
# service_role is not).


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "proname",
    [
        "start_round",
        "end_round",
        "award_bonus",
        "end_game",
        "cleanup_expired_games",
        "archive_game",
        "set_song_availability",
        "pick_next_song",
        # Migration 049: computes songs.artist_keys. service_role must keep
        # EXECUTE, because the admin API and CSV import write songs as it.
        "song_artist_keys",
        # Migration 060: the custom-game picker (called only from inside
        # select_next_song / peek_next_song) and the pool writer the backend
        # calls on "Create game".
        "pick_next_pool_song",
        "save_game_setlist",
        # Migration 061: the demand-queue writer the backend calls after
        # "Create game" with a list.
        "record_song_demand",
        # Migration 062: the ready rule, the credit splitter behind the artist
        # list (it returns song ids) and the artist-game pool writer.
        "artist_game_rule",
        "pickable_credits",
        "save_game_artists",
        "save_catalog_song",
    ],
)
async def test_backend_rpc_grant_matrix(db: asyncpg.Connection, proname: str) -> None:
    rows = await db.fetch(
        """
        SELECT has_function_privilege('anon', p.oid, 'execute')          AS anon_exec,
               has_function_privilege('authenticated', p.oid, 'execute') AS auth_exec,
               has_function_privilege('service_role', p.oid, 'execute')  AS svc_exec
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = $1
        """,
        proname,
    )
    assert rows, f"function {proname} not found"
    for r in rows:
        assert r["anon_exec"] is False, f"{proname}: anon must not have EXECUTE"
        assert r["auth_exec"] is False, f"{proname}: authenticated must not have EXECUTE"
        assert r["svc_exec"] is True, f"{proname}: service_role must keep EXECUTE"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "proname, args",
    [
        # Legacy un-tokenised overloads of award_attempt + release_buzz_lock,
        # retired by migration 023 once the new direct-RPC path had soaked on
        # prod. They must no longer exist; if they reappear it means a stale
        # migration replayed and left orphan plumbing behind.
        (
            "award_attempt",
            "p_game_code text, p_round_id uuid, p_title integer, "
            "p_artist integer, p_wrong_buzz integer",
        ),
        ("release_buzz_lock", "p_game_code text"),
    ],
)
async def test_legacy_overloads_were_dropped(
    db: asyncpg.Connection, proname: str, args: str
) -> None:
    """Migration 023 dropped the pre-021 5-arg / 1-arg overloads of
    ``award_attempt`` and ``release_buzz_lock``. If they exist, it means
    something resurrected them -- a partial migration replay, a manual
    CREATE, or a hand-applied SQL fix -- and PostgREST overload resolution
    is back to the ambiguous state migration 021 was careful to avoid."""
    row = await db.fetchrow(
        """
        SELECT 1
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname = $1
           AND pg_get_function_identity_arguments(p.oid) = $2
        """,
        proname,
        args,
    )
    assert row is None, (
        f"legacy overload {proname}({args}) is back -- migration 023 should have dropped it"
    )


@pytest.mark.asyncio
async def test_award_attempt_integer_overload_dropped(db: asyncpg.Connection) -> None:
    """Migration 044 dropped the integer overload of ``award_attempt`` -- the
    one that took the point magnitudes as client integers (``p_title integer,
    p_artist integer, p_wrong_buzz integer``, mig 036) -- once the
    boolean-sending frontend (PR #218) had soaked on prod. The boolean overload
    (mig 043) is now the sole signature and derives the magnitudes server-side.
    If the integer overload reappears it means a stale migration replayed and
    left the client-controlled-magnitude footgun back in place."""
    row = await db.fetchrow(
        """
        SELECT 1
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname = 'award_attempt'
           AND pg_get_function_identity_arguments(p.oid) = $1
        """,
        "p_game_code text, p_round_id uuid, p_title integer, "
        "p_artist integer, p_wrong_buzz integer, p_manager_token uuid",
    )
    assert row is None, (
        "award_attempt integer overload is back -- migration 044 should have "
        "dropped it, leaving only the boolean overload (mig 043)"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "proname, args",
    [
        # Format matches pg_get_function_identity_arguments() output:
        # "<param_name> <type>, ..." -- type names use Postgres canonical
        # spelling ("character" for char(N), "integer" for int, etc.).
        # Keep the legacy overload available while older team tabs are open.
        ("buzz_in", "p_game_code character, p_team_id uuid"),
        ("buzz_in", "p_game_code character, p_team_id uuid, p_round_id uuid"),
        ("award_manager_bonus", "p_game_code text, p_manager_token uuid, p_team_id uuid"),
        # award_attempt: the boolean overload (mig 043, T7.1) is now the only
        # signature -- migration 044 dropped the integer overload (mig 036) that
        # took the point magnitudes as client integers, so the DB is the sole
        # authority for how much a claim is worth. release_buzz_lock: the
        # tokenised overload from migration 021 (migration 023 dropped the legacy
        # un-tokenised one once the new direct-RPC path was stable).
        (
            "award_attempt",
            "p_game_code text, p_round_id uuid, p_correct_title boolean, "
            "p_correct_artist boolean, p_wrong boolean, p_manager_token uuid",
        ),
        ("release_buzz_lock", "p_game_code text, p_manager_token uuid"),
        # select_next_song: single tokenised signature added in migration 022.
        # Migration 020's REVOKE loop pre-dates this function and doesn't
        # touch it; the explicit GRANT in migration 022 is what makes anon
        # EXECUTE land. The in-function token check provides the actual gate.
        (
            "select_next_song",
            "p_game_code text, p_manager_token uuid, p_song_id uuid",
        ),
        # peek_next_song: read-only prebuffer probe added in migration 029.
        # Same anon-grant + in-function token-check model as select_next_song.
        (
            "peek_next_song",
            "p_game_code text, p_manager_token uuid",
        ),
        # extend_game: the "keep playing" TTL bump added in migration 039.
        # Same anon-grant + in-function token-check model as select_next_song.
        (
            "extend_game",
            "p_game_code text, p_manager_token uuid",
        ),
        # song_pool_counts: the create page's song count (migration 052). No
        # arguments and no token: it returns counts only. SECURITY DEFINER
        # since migration 053, so it keeps working now that migration 054 has
        # revoked anon's SELECT on songs / song_genres.
        ("song_pool_counts", ""),
        # game_setlist / round_song (migration 053): the end-of-game setlist
        # and one round's song (host score panel, TV reveal). No token: the
        # game code scopes them to the songs that game played.
        ("game_setlist", "p_game_code text"),
        ("round_song", "p_game_code text, p_song_id uuid"),
        # game_pool_summary (migration 060): how much of a custom game's pool
        # is left. Same anon-grant + in-function token-check model as
        # peek_next_song.
        ("game_pool_summary", "p_game_code text, p_manager_token uuid"),
        # list_pickable_artists / artist_pick_status (migration 062): the Pick
        # artists tab's list of names and its ready sign. No token: names,
        # kinds and spellings, or ready plus a level; never a song count.
        ("list_pickable_artists", ""),
        ("artist_pick_status", "p_keys text[]"),
    ],
)
async def test_anon_executable_rpc_grant_matrix(
    db: asyncpg.Connection, proname: str, args: str
) -> None:
    """The thirteen RPCs the browser calls direct must keep anon EXECUTE on the
    exact overload signature the browser sends."""
    anon_exec = await db.fetchval(
        """
        SELECT has_function_privilege('anon', p.oid, 'execute')
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname = $1
           AND pg_get_function_identity_arguments(p.oid) = $2
        """,
        proname,
        args,
    )
    assert anon_exec is True, (
        f"{proname}({args}): anon must have EXECUTE so the browser can call it direct"
    )
