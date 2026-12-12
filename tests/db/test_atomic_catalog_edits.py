"""Migration 066 enforces genre selection for direct service-role writes."""

import asyncpg
import pytest

pytestmark = pytest.mark.needs_docker

SAVE_SONG = "SELECT id FROM save_catalog_song(NULL, 'Title', 'Artist', 'abcDEF12345', 0, NULL, $1)"


@pytest.mark.parametrize("genre_ids", [None, []], ids=["null", "empty"])
async def test_save_catalog_song_requires_genres(db: asyncpg.Connection, genre_ids) -> None:
    rock = await db.fetchval("SELECT id FROM genres WHERE slug = 'rock'")
    async with db.transaction():
        await db.execute("SET LOCAL ROLE service_role")
        with pytest.raises(asyncpg.InvalidParameterValueError, match="at least one genre"):
            async with db.transaction():
                await db.fetchval(SAVE_SONG, genre_ids)

        assert await db.fetchval(SAVE_SONG, [rock]) is not None
