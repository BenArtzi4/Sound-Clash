"""POST /admin/songs/check-availability — dead-YouTube-video scan (I-Liveness).

The oEmbed probe is stubbed (``youtube_availability.check_oembed``) so the
real batch helper runs but no network is hit; the DB layer is the real
testcontainer Postgres via the fake supabase client.
"""

from __future__ import annotations

import pytest

from app.services import youtube_availability

from ._helpers import insert_song

pytestmark = pytest.mark.needs_docker


CANARY = youtube_availability.CANARY_YOUTUBE_ID


def _stub_probe(
    monkeypatch, mapping: dict[str, str], *, default: str = "ok", calls: list[str] | None = None
) -> None:
    """Stub the oEmbed probe. The canary answers "ok" unless ``mapping`` says
    otherwise, so ``default="dead"`` still means "YouTube answered normally"."""

    def fake(youtube_id: str, *, timeout: float = 3.0) -> str:
        if calls is not None:
            calls.append(youtube_id)
        if youtube_id == CANARY:
            return mapping.get(CANARY, "ok")
        return mapping.get(youtube_id, default)

    monkeypatch.setattr(youtube_availability, "check_oembed", fake)


async def test_admin_required(client) -> None:
    resp = await client.post("/admin/songs/check-availability", json={})
    assert resp.status_code == 401


async def test_classifies_dead_and_unknown(admin_client, db, monkeypatch) -> None:
    await insert_song(db, title="Alive", youtube_id="okVIDEO0123", genre_slugs=["rock"])
    await insert_song(db, title="Gone", youtube_id="deadVIDEO01", genre_slugs=["rock"])
    await insert_song(db, title="Maybe", youtube_id="unknownVID1", genre_slugs=["rock"])
    _stub_probe(
        monkeypatch,
        {"okVIDEO0123": "ok", "deadVIDEO01": "dead", "unknownVID1": "unknown"},
    )

    resp = await admin_client.post("/admin/songs/check-availability", json={})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["checked"] == 3
    assert [d["youtube_id"] for d in body["dead"]] == ["deadVIDEO01"]
    assert [u["youtube_id"] for u in body["unknown"]] == ["unknownVID1"]
    # Each flagged song carries enough to find/fix it in the admin UI.
    dead = body["dead"][0]
    assert dead["title"] == "Gone"
    assert "id" in dead
    # Three songs < the default 200 limit → catalog exhausted.
    assert body["next_offset"] is None


async def test_classifies_unplayable_with_artist(admin_client, db, monkeypatch) -> None:
    await insert_song(
        db, title="Private", artist="Someone", youtube_id="privVIDEO01", genre_slugs=["rock"]
    )
    await insert_song(db, title="Alive", youtube_id="okVIDEO0123", genre_slugs=["rock"])
    _stub_probe(monkeypatch, {"privVIDEO01": "unplayable"})

    resp = await admin_client.post("/admin/songs/check-availability", json={})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["dead"] == []
    assert body["unknown"] == []
    assert body["canary_failed"] is False
    [song] = body["unplayable"]
    assert song["youtube_id"] == "privVIDEO01"
    assert song["title"] == "Private"
    assert song["artist"] == "Someone"


async def test_all_ok_returns_empty_report(admin_client, db, monkeypatch) -> None:
    await insert_song(db, title="Fine", youtube_id="fineVIDEO01", genre_slugs=["rock"])
    calls: list[str] = []
    _stub_probe(monkeypatch, {}, calls=calls)  # default "ok"

    resp = await admin_client.post("/admin/songs/check-availability", json={})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["checked"] == 1
    assert body["dead"] == []
    assert body["unplayable"] == []
    assert body["unknown"] == []
    # Nothing to confirm, so the canary is never probed.
    assert CANARY not in calls


async def test_paging_next_offset(admin_client, db, monkeypatch) -> None:
    for n in range(5):
        await insert_song(db, title=f"Song {n}", genre_slugs=["rock"])
    # Everything dead so each page's ids are collectable from the report.
    _stub_probe(monkeypatch, {}, default="dead")

    seen: set[str] = set()
    offset: int | None = 0
    pages = 0
    while offset is not None:
        resp = await admin_client.post(
            "/admin/songs/check-availability", json={"limit": 2, "offset": offset}
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        seen.update(d["youtube_id"] for d in body["dead"])
        offset = body["next_offset"]
        pages += 1
        assert pages <= 5  # loop guard

    assert pages == 3  # 2 + 2 + 1
    assert len(seen) == 5  # every song probed exactly once across the pages


async def test_explicit_song_ids_ignore_paging(admin_client, db, monkeypatch) -> None:
    id1 = await insert_song(db, title="One", youtube_id="idONEvideo1", genre_slugs=["rock"])
    id2 = await insert_song(db, title="Two", youtube_id="idTWOvideo2", genre_slugs=["rock"])
    await insert_song(db, title="Three", youtube_id="idTHREEvid3", genre_slugs=["rock"])
    _stub_probe(monkeypatch, {"idONEvideo1": "dead"}, default="ok")

    resp = await admin_client.post(
        "/admin/songs/check-availability",
        json={"song_ids": [str(id1), str(id2)]},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["checked"] == 2
    assert [d["youtube_id"] for d in body["dead"]] == ["idONEvideo1"]
    # Explicit-id probes never page.
    assert body["next_offset"] is None


async def test_limit_over_cap_rejected(admin_client) -> None:
    resp = await admin_client.post("/admin/songs/check-availability", json={"limit": 999})
    assert resp.status_code == 400


# ---------------------------------------------------------------------------
# commit=true: persist the verdicts (I-Liveness Phase 2, mig 045)
# ---------------------------------------------------------------------------


async def _unavailable_at(db, song_id):
    return await db.fetchval("SELECT unavailable_at FROM songs WHERE id = $1", song_id)


async def test_commit_flags_dead_clears_ok_leaves_unknown(
    admin_client, client, db, monkeypatch
) -> None:
    """The three verdicts map to the three write behaviors: 404 flags, 200
    clears a previously-flagged song, anything ambiguous never writes."""
    dead_id = await insert_song(db, title="Gone", youtube_id="deadVIDEO01", genre_slugs=["rock"])
    restored_id = await insert_song(
        db, title="Back", youtube_id="aliveVIDEO1", genre_slugs=["rock"]
    )
    unknown_id = await insert_song(
        db, title="Maybe", youtube_id="unknownVID1", genre_slugs=["rock"]
    )
    # "Back" and "Maybe" were flagged by an earlier scan.
    await db.execute(
        "UPDATE songs SET unavailable_at = now() WHERE id = ANY($1::uuid[])",
        [restored_id, unknown_id],
    )
    _stub_probe(
        monkeypatch,
        {"deadVIDEO01": "dead", "aliveVIDEO1": "ok", "unknownVID1": "unknown"},
    )

    check = {"text": "Test Artist - Gone\nTest Artist - Back\nTest Artist - Maybe"}
    before = await client.post("/setlists/check", json=check)
    assert before.status_code == 200, before.text
    assert [song["title"] for song in before.json()["ready"]] == ["Gone"]

    resp = await admin_client.post("/admin/songs/check-availability", json={"commit": True})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["flagged"] == 1
    assert body["cleared"] == 1

    after = await client.post("/setlists/check", json=check)
    assert after.status_code == 200, after.text
    assert [song["title"] for song in after.json()["ready"]] == ["Back"]

    assert await _unavailable_at(db, dead_id) is not None  # 404 -> flagged
    assert await _unavailable_at(db, restored_id) is None  # 200 -> cleared
    assert await _unavailable_at(db, unknown_id) is not None  # unknown -> untouched


async def test_commit_flags_unplayable(admin_client, db, monkeypatch) -> None:
    """Private / embed-disabled videos are skipped in games like deleted ones."""
    private_id = await insert_song(
        db, title="Private", youtube_id="privVIDEO01", genre_slugs=["rock"]
    )
    _stub_probe(monkeypatch, {"privVIDEO01": "unplayable"})

    resp = await admin_client.post("/admin/songs/check-availability", json={"commit": True})
    assert resp.status_code == 200, resp.text
    assert resp.json()["flagged"] == 1
    assert await _unavailable_at(db, private_id) is not None


async def test_canary_failure_flags_nothing(admin_client, db, monkeypatch) -> None:
    """If YouTube refuses the known-good video too, the page's verdicts are
    about this server, not the songs: report them as unknown, write nothing."""
    dead_id = await insert_song(db, title="Gone", youtube_id="deadVIDEO01", genre_slugs=["rock"])
    private_id = await insert_song(
        db, title="Private", youtube_id="privVIDEO01", genre_slugs=["rock"]
    )
    _stub_probe(
        monkeypatch,
        {"deadVIDEO01": "dead", "privVIDEO01": "unplayable", CANARY: "unplayable"},
    )

    resp = await admin_client.post("/admin/songs/check-availability", json={"commit": True})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["canary_failed"] is True
    assert body["dead"] == []
    assert body["unplayable"] == []
    assert sorted(u["youtube_id"] for u in body["unknown"]) == ["deadVIDEO01", "privVIDEO01"]
    assert body["flagged"] == 0
    assert await _unavailable_at(db, dead_id) is None
    assert await _unavailable_at(db, private_id) is None


async def test_commit_false_writes_nothing(admin_client, db, monkeypatch) -> None:
    """Phase-1 regression guard: without commit the scan stays report-only."""
    dead_id = await insert_song(db, title="Gone", youtube_id="deadVIDEO01", genre_slugs=["rock"])
    flagged_id = await insert_song(db, title="Back", youtube_id="aliveVIDEO1", genre_slugs=["rock"])
    await db.execute("UPDATE songs SET unavailable_at = now() WHERE id = $1", flagged_id)
    _stub_probe(monkeypatch, {"deadVIDEO01": "dead", "aliveVIDEO1": "ok"})

    resp = await admin_client.post("/admin/songs/check-availability", json={})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["flagged"] == 0
    assert body["cleared"] == 0

    assert await _unavailable_at(db, dead_id) is None  # dead but NOT flagged
    assert await _unavailable_at(db, flagged_id) is not None  # ok but NOT cleared


async def test_commit_only_touches_the_probed_page(admin_client, db, monkeypatch) -> None:
    """A limit/offset page with commit=true must not write outside its page."""
    id_a = await insert_song(db, title="A", youtube_id="deadVIDEOa1", genre_slugs=["rock"])
    id_b = await insert_song(db, title="B", youtube_id="deadVIDEOb2", genre_slugs=["rock"])
    _stub_probe(monkeypatch, {}, default="dead")

    # Pages are ordered by id; Python UUID ordering matches Postgres uuid
    # ordering (both compare the 128-bit value), so page 1 of size 1 is min().
    first, second = sorted([id_a, id_b])

    resp = await admin_client.post(
        "/admin/songs/check-availability", json={"limit": 1, "offset": 0, "commit": True}
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["checked"] == 1
    assert body["flagged"] == 1
    assert body["next_offset"] == 1

    assert await _unavailable_at(db, first) is not None
    assert await _unavailable_at(db, second) is None  # outside the page -> untouched


async def test_commit_with_explicit_song_ids(admin_client, db, monkeypatch) -> None:
    probed = await insert_song(db, title="One", youtube_id="idONEvideo1", genre_slugs=["rock"])
    skipped = await insert_song(db, title="Two", youtube_id="idTWOvideo2", genre_slugs=["rock"])
    _stub_probe(monkeypatch, {}, default="dead")

    resp = await admin_client.post(
        "/admin/songs/check-availability",
        json={"song_ids": [str(probed)], "commit": True},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["flagged"] == 1

    assert await _unavailable_at(db, probed) is not None
    assert await _unavailable_at(db, skipped) is None
