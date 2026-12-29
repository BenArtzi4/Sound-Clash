"""Tests for countries.py: made-up songs and metadata, no database and no network.

Run from the repository root::

    PYTHONUTF8=1 <backend venv python> -m pytest tools/song-curation/audit/test_countries.py -p no:cov -q
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import countries  # noqa: E402

EVERYWHERE = ["IL", "US", "CA", "GB", "DE", "FR"]


def meta(available: list[str] | None = EVERYWHERE, **over) -> dict:
    return {"status": "OK", "playableInEmbed": True, "countries": available, **over}


def song(n: int, **over) -> dict:
    return {"id": f"song-{n}", "title": f"Title {n}", "artist": f"Artist {n}", "youtube_id": f"video{n:06d}", **over}


def test_a_video_missing_a_wanted_country_is_blocked_there():
    verdict = countries.classify(meta(["IL", "GB", "DE", "FR"]), ["IL", "US", "CA"])
    assert verdict["state"] == "blocked"
    assert verdict["blocked"] == ["US", "CA"]
    assert verdict["available"] == 4


def test_a_video_missing_only_other_countries_is_restricted_not_blocked():
    verdict = countries.classify(meta(["IL", "US", "CA", "GB"]), ["IL", "US"])
    assert verdict["state"] == "restricted"
    assert verdict["blocked"] == []


def test_a_video_that_cannot_play_or_embed_is_broken():
    private = countries.classify(meta(status="LOGIN_REQUIRED", reason="Private video"), ["IL"])
    assert private["state"] == "broken"
    assert "Private video" in private["why"]
    assert countries.classify(meta(playableInEmbed=False), ["IL"])["state"] == "broken"


def test_missing_metadata_or_country_list_is_not_checked_never_ok():
    assert countries.classify(None, ["IL"])["state"] == "unchecked"
    assert countries.classify(meta(None), ["IL"])["state"] == "unchecked"
    assert countries.classify(meta([]), ["IL"])["state"] == "unchecked"


def test_the_most_widely_available_videos_count_as_unrestricted():
    songs = [song(1), song(2), song(3)]
    metas = {
        songs[0]["youtube_id"]: meta(),
        songs[1]["youtube_id"]: meta(["IL", "US", "CA", "GB", "DE"]),
        songs[2]["youtube_id"]: meta(["IL", "GB", "DE", "FR"]),
    }
    result = countries.build(songs, metas, ["IL", "US"])
    assert [r["state"] for r in result["rows"]] == ["ok", "restricted", "blocked"]
    assert result["most"] == 6


def test_the_report_names_blocked_songs_with_their_countries_and_a_link(tmp_path):
    songs = [song(1), song(2, title="A | B")]
    metas = {songs[1]["youtube_id"]: meta(["IL", "GB"])}
    result = countries.build(songs, metas, ["IL", "US"])
    report = countries.render(result, ["IL", "US"])
    assert "| A / B | Artist 2 | [video000002](https://www.youtube.com/watch?v=video000002) | US (in 2 of 2)" in report
    assert "## Not checked" in report
    assert "| US | 1 |" in report
    assert "| IL | 0 |" in report


def test_songs_missing_only_from_other_countries_are_named_when_the_gap_is_wide():
    world = [f"C{i:02d}" for i in range(20)]
    songs = [song(1), song(2), song(3)]
    metas = {
        songs[0]["youtube_id"]: meta(world),
        songs[1]["youtube_id"]: meta(world[:19]),  # missing one country of twenty
        songs[2]["youtube_id"]: meta(world[:10]),  # missing half the world
    }
    report = countries.render(countries.build(songs, metas, ["C00"]), ["C00"])
    assert "- 2 songs are missing only from other countries" in report
    assert "## Missing from many other countries (1 of 2)" in report
    assert "Title 3" in report
    assert "Title 2" not in report


def test_one_song_is_counted_as_one_song_and_a_missing_artist_does_not_break_the_order():
    songs = [song(1, artist=None), song(2), song(3)]
    metas = {
        songs[0]["youtube_id"]: meta(["IL"]),
        songs[1]["youtube_id"]: meta(status="ERROR", reason="Video unavailable"),
        songs[2]["youtube_id"]: meta(["IL"]),
    }
    report = countries.render(countries.build(songs, metas, ["IL", "US"]), ["IL", "US"])
    assert "- 2 songs are missing from at least one of these countries" in report
    assert "- 1 song cannot play in the game at all" in report
    assert "- 0 songs were not checked" in report
    assert "1 songs" not in report

    one = countries.render(countries.build(songs[:1], metas, ["IL", "US"]), ["IL", "US"])
    assert "- 1 song is missing from at least one of these countries" in one


def test_the_command_reads_a_supabase_dump_and_writes_the_report(tmp_path, capsys):
    songs_file = tmp_path / "songs.json"
    songs_file.write_text("Initialising login role...\n" + json.dumps({"rows": [song(1)]}), encoding="utf-8")
    meta_dir = tmp_path / "meta"
    meta_dir.mkdir()
    (meta_dir / "video000001.json").write_text(json.dumps(meta(["IL"])), encoding="utf-8")
    out = tmp_path / "report.md"
    code = countries.main([str(songs_file), str(meta_dir), "--countries", "il,us", "--out", str(out)])
    assert code == 0
    assert "US (in 1 of 1)" in out.read_text(encoding="utf-8")
    assert "'blocked': 1" in capsys.readouterr().out


def test_block_rows_hold_every_missing_country_of_the_checked_videos():
    everywhere = sorted(countries.ALL_COUNTRIES)
    rows = countries.block_rows(
        [song(1), song(2), song(3), song(4)],
        {
            "video000001": meta(everywhere),
            "video000002": meta([c for c in everywhere if c not in ("DE", "AT")]),
            "video000003": meta(None),
            "video000004": meta(everywhere, status="ERROR"),
        },
    )
    assert len(everywhere) == 249
    # 3 and 4 are not known, so they are not in the file and keep their rows.
    assert rows == {"video000001": [], "video000002": ["AT", "DE"]}


def test_sql_replaces_the_checked_videos_only():
    sql = countries.render_sql({"video000001": [], "video000002": ["AT", "DE"]})
    assert "ANY ('{video000001,video000002}'::text[])" in sql
    assert "('video000002', '{AT,DE}');" in sql
    assert "('video000001'" not in sql
    assert sql.count("BEGIN;") == sql.count("COMMIT;") == 1
    assert "INSERT" not in countries.render_sql({"video000001": []})


def test_sql_refuses_a_value_that_is_not_a_video_id():
    with pytest.raises(SystemExit):
        countries.render_sql({"'); DROP --": ["DE"]})
