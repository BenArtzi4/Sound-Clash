"""Exercise the psql restore with synthetic CSVs in each supported archive layout."""

import shutil
import subprocess
from pathlib import Path

import asyncpg
import pytest

pytestmark = [pytest.mark.needs_docker, pytest.mark.asyncio]

RESTORE = Path(__file__).resolve().parents[2] / "db/backups/restore.sql"
CATALOG = ("genres", "songs", "song_genres")
SETLIST = ("artist_aliases", "song_demand")


@pytest.mark.parametrize(
    ("tables", "skip"),
    [
        pytest.param(CATALOG, "skip_setlist_tables", id="catalog-only"),
        pytest.param(CATALOG + SETLIST, "skip_artist_whole_names", id="with-setlist"),
        pytest.param(CATALOG + SETLIST + ("artist_whole_names",), None, id="with-whole-names"),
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
        "TRUNCATE genres, songs, song_genres, artist_aliases, song_demand, artist_whole_names CASCADE"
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
        if skip is None:
            assert names == 2
            assert credits == ["lanterns, paper moons"]
            assert await db.fetchval("""
                SELECT created_at = '2025-01-01 UTC' FROM artist_whole_names WHERE name = 'pocket suns & rain'
            """)
        else:
            assert names == 0
            assert credits == ["lanterns", "paper moons"]
