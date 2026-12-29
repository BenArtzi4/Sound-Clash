"""Exercise the psql restore with synthetic CSVs in each supported archive layout."""

import re
import shutil
import subprocess
from pathlib import Path

import asyncpg
import pytest

pytestmark = [pytest.mark.needs_docker, pytest.mark.asyncio]

ROOT = Path(__file__).resolve().parents[2]
RESTORE = ROOT / "db/backups/restore.sql"
WORKFLOW = ROOT / ".github/workflows/catalog-backup.yml"
CATALOG = ("genres", "songs", "song_genres")
SETLIST = ("artist_aliases", "song_demand")
WHOLE_NAMES = ("artist_whole_names",)
HISTORY = ("rejected_songs", "game_history", "game_history_teams", "game_history_songs")
# Swept with the game, so never backed up. A new table must join this set,
# REBUILT, or the backup workflow and restore.sql.
EPHEMERAL = {
    "active_games",
    "game_round_attempts",
    "game_rounds",
    "game_secrets",
    "game_setlists",
    "game_song_pool",
    "game_teams",
    "team_secrets",
}
# Durable but not backed up: a scan of YouTube writes every row again
# (tools/song-curation/audit/countries.py --sql), and until then an empty
# table only means that no song is held back.
REBUILT = {"video_country_blocks"}


async def test_backup_covers_every_durable_table(db: asyncpg.Connection) -> None:
    rows = await db.fetch("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")
    durable = {row["tablename"] for row in rows} - EPHEMERAL - REBUILT
    workflow = WORKFLOW.read_text(encoding="utf-8")
    listed = re.search(r"<<'TABLES'\n(.*?)\n\s*TABLES\n", workflow, re.DOTALL)
    assert listed is not None
    dumped = [line.split()[0] for line in listed.group(1).splitlines()]
    archived = re.search(r"tar -C catalog -czf catalog\.tar\.gz(.*?)\n\s*out=", workflow, re.DOTALL)
    assert archived is not None
    assert set(dumped) == durable
    assert set(re.findall(r"(\w+)\.csv", archived.group(1))) == durable
    assert set(re.findall(r"_restore_(\w+) FROM", RESTORE.read_text(encoding="utf-8"))) == durable


@pytest.mark.parametrize(
    ("tables", "skip"),
    [
        pytest.param(CATALOG, "skip_setlist_tables", id="catalog-only"),
        pytest.param(CATALOG + SETLIST, "skip_artist_whole_names", id="with-setlist"),
        pytest.param(CATALOG + SETLIST + WHOLE_NAMES, "skip_history_tables", id="with-whole-names"),
        pytest.param(CATALOG + SETLIST + WHOLE_NAMES + HISTORY, None, id="with-history"),
    ],
)
async def test_catalog_restore(
    db: asyncpg.Connection,
    _migrated: str,
    tmp_path: Path,
    tables: tuple[str, ...],
    skip: str | None,
) -> None:
    psql = shutil.which("psql")
    if psql is None:
        pytest.skip("catalog restore requires the psql client")

    await db.execute("""
        INSERT INTO songs (title, artist, youtube_id)
        VALUES ('Glass Orbit', 'Lanterns, Paper Moons', 'sc459test01');
        INSERT INTO song_genres SELECT songs.id, genres.id FROM songs, genres WHERE slug = 'rock';
        INSERT INTO artist_aliases (alias, artist_key) VALUES ('tin m', 'tin meadow');
        INSERT INTO song_demand (line_key, raw_line) VALUES ('invented tune', 'Invented Tune');
        INSERT INTO artist_whole_names (name, created_at)
        VALUES ('lanterns, paper moons', '2026-01-01 UTC'), ('pocket suns & rain', '2026-01-02 UTC');
        INSERT INTO rejected_songs (artist, title) VALUES ('Tin Meadow', 'Paper Rain');
        INSERT INTO game_history (game_code, started_at, round_count, team_count)
        VALUES ('TESTAB', '2026-01-03 UTC', 1, 1);
        INSERT INTO game_history_teams (game_history_id, name, score)
        SELECT id, 'כחול, "Blue"', 15 FROM game_history;
        INSERT INTO game_history_songs
            (game_history_id, round_number, song_id, song_title, song_artist, youtube_id)
        SELECT h.id, 1, s.id, s.title, s.artist, s.youtube_id FROM game_history h, songs s;
    """)
    csv_dir = tmp_path / "db/backups"
    csv_dir.mkdir(parents=True)
    for table in tables:
        # Match the backup's SELECT *, which includes songs.artist_keys.
        await db.copy_from_query(
            f"SELECT * FROM {table}",  # noqa: S608 - table names are fixed test parameters
            output=csv_dir / f"{table}.csv",
            format="csv",
            header=True,
        )

    await db.execute(
        "TRUNCATE genres, songs, song_genres, artist_aliases, song_demand, artist_whole_names, "
        "rejected_songs, game_history CASCADE"
    )
    if skip is None:
        await db.execute("""
            INSERT INTO artist_whole_names (name, created_at)
            VALUES ('pocket suns & rain', '2025-01-01 UTC');
        """)

    command = [psql, "-Xq", "-d", _migrated, "-f", str(RESTORE)]
    if skip:
        command += ["-v", f"{skip}=1"]

    for _ in range(2 if skip is None else 1):
        result = subprocess.run(  # noqa: S603 - psql and test arguments are trusted
            command, cwd=tmp_path, capture_output=True, text=True, timeout=30
        )
        assert result.returncode == 0, result.stderr
        assert await db.fetchval("SELECT count(*) FROM songs") == 1
        assert await db.fetchval("SELECT count(*) FROM song_genres") == 1
        assert await db.fetchval("SELECT artist_key FROM artist_aliases") == (
            "tin meadow" if "artist_aliases" in tables else None
        )
        assert await db.fetchval("SELECT raw_line FROM song_demand") == (
            "Invented Tune" if "song_demand" in tables else None
        )

        names = await db.fetchval("SELECT count(*) FROM artist_whole_names")
        credits = await db.fetchval(
            "SELECT array_agg(artist_key ORDER BY artist_key) FROM pickable_credits()"
        )
        has_history = "game_history" in tables
        assert await db.fetchval("SELECT count(*) FROM rejected_songs") == has_history
        assert (
            await db.fetchval("""
            SELECT count(*) FROM game_history h
              JOIN game_history_teams t ON t.game_history_id = h.id AND t.name = 'כחול, "Blue"'
              JOIN game_history_songs p ON p.game_history_id = h.id
              JOIN songs s ON s.id = p.song_id
             WHERE h.game_code = 'TESTAB' AND t.score = 15
        """)
            == has_history
        )
        if "artist_whole_names" in tables:
            assert names == 2
            assert credits == ["lanterns, paper moons"]
            if skip is None:
                assert await db.fetchval("""
                    SELECT created_at = '2025-01-01 UTC' FROM artist_whole_names
                     WHERE name = 'pocket suns & rain'
                """)
        else:
            assert names == 0
            assert credits == ["lanterns", "paper moons"]
