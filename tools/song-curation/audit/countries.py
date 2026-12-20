#!/usr/bin/env python3
"""Which catalog songs cannot play in which countries (a read-only report).

A video that is not available in a host's country raises YouTube error 150 on
that host's screen, although it is public, embeddable and plays everywhere
else. The weekly dead-video scan asks oEmbed, which answers 200 for such a
video, and the audit's `blocked-IL` flag looks at Israel only. The watch page
lists every country a video is available in; this script reads that list for
the whole catalog and names the songs a host in the chosen countries cannot
play. It changes nothing: replacing or removing a song is the maintainer's call.

Two inputs:

- the songs: a JSON list of rows with `id`, `title`, `artist`, `youtube_id`
  (`genres` and `flagged` are shown when present), or the raw output of
  `supabase db query --linked "select ..." > songs.json`;
- the folder of watch-page metadata written by the paced gateway. Give the
  gateway rows that hold only `youtube_id` and it fetches the watch pages
  without a search (about 1.5 s a song):

      python ../requests/ytproxy.py rows.json --port 8792 --prefetch 0

  Metadata fetched before 2026-12-20 has no `countries` list; such songs are
  reported as "not checked" until their file is deleted and fetched again.

usage: python countries.py <songs.json> <meta dir> [--countries IL,US,GB] [--out report.md]
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

# Where hosts were seen (browser languages in the telemetry) plus the large
# English-speaking and European markets. Override with --countries.
DEFAULT_COUNTRIES = ["IL", "US", "GB", "CA", "AU", "IE", "DE", "FR", "NL", "ES", "IT", "SE", "DK", "EE"]
# A song missing only from countries that were not asked about is named in the
# report when it is available in less than this share of the world.
NARROW_SHARE = 0.9


def load_songs(path: Path) -> list[dict]:
    """A JSON list of song rows, or a `supabase db query` dump (CLI chatter before the JSON)."""
    text = Path(path).read_text(encoding="utf-8-sig")
    start = min((i for i in (text.find("["), text.find("{")) if i >= 0), default=-1)
    if start < 0:
        raise SystemExit(f"{path}: no JSON found")
    obj, _ = json.JSONDecoder().raw_decode(text[start:])
    return obj["rows"] if isinstance(obj, dict) else obj


def classify(meta: dict | None, wanted: list[str]) -> dict:
    """One song's verdict from its watch-page metadata.

    `state`: "unchecked" (no metadata, or no country list in it), "broken"
    (YouTube says the video cannot play, or its owner turned embedding off),
    "blocked" (missing at least one wanted country), "restricted" (missing
    only other countries) or "ok". `blocked` lists the wanted countries the
    video is missing from, in the order asked.
    """
    if not meta:
        return {"state": "unchecked", "why": "no metadata", "blocked": [], "available": None}
    if meta.get("status") != "OK":
        why = f"{meta.get('status') or 'no status'}: {meta.get('reason') or 'no reason given'}"
        return {"state": "broken", "why": why, "blocked": [], "available": None}
    if meta.get("playableInEmbed") is False:
        return {"state": "broken", "why": "embedding turned off", "blocked": [], "available": None}
    countries = meta.get("countries")
    if not countries:
        return {"state": "unchecked", "why": "no country list", "blocked": [], "available": None}
    have = set(countries)
    blocked = [c for c in wanted if c not in have]
    state = "blocked" if blocked else "restricted"
    return {"state": state, "why": "", "blocked": blocked, "available": len(have)}


def build(songs: list[dict], metas: dict[str, dict], wanted: list[str]) -> dict:
    """Every song's verdict. A video available in as many countries as the
    most widely available one in the catalog has no restriction ("ok")."""
    rows = [{**s, **classify(metas.get(s["youtube_id"]), wanted)} for s in songs]
    most = max((r["available"] or 0 for r in rows), default=0)
    for r in rows:
        if r["state"] == "restricted" and r["available"] == most:
            r["state"] = "ok"
    return {"rows": rows, "most": most}


def songs(n: int, one: str = "", many: str = "") -> str:
    """"1 song is" / "2 songs are": the count with its noun and, when given, its verb."""
    verb = one if n == 1 else many
    return f"{n} song{'' if n == 1 else 's'}" + (f" {verb}" if verb else "")


def by_name(r: dict) -> tuple[str, str]:
    """Sort key by artist then title; a row with no artist or title sorts first."""
    return (r.get("artist") or "", r.get("title") or "")


def cell(text) -> str:
    return str(text if text is not None else "").replace("|", "/").replace("\n", " ")


def song_line(r: dict, extra: str) -> str:
    link = f"[{r['youtube_id']}](https://www.youtube.com/watch?v={r['youtube_id']})"
    return f"| {cell(r['title'])} | {cell(r['artist'])} | {link} | {extra} | {cell(r.get('genres'))} | `{r['id']}` |"


def render(result: dict, wanted: list[str]) -> str:
    rows, most = result["rows"], result["most"]
    by = {k: [r for r in rows if r["state"] == k] for k in ("broken", "blocked", "restricted", "unchecked", "ok")}
    out = ["# Songs that cannot play in some countries", ""]
    out.append(f"Checked {len(rows)} songs against: {', '.join(wanted)}.")
    out.append("")
    out.append(f"- {songs(len(by['blocked']), 'is', 'are')} missing from at least one of these countries")
    out.append(f"- {songs(len(by['broken']))} cannot play in the game at all")
    out.append(f"- {songs(len(by['restricted']), 'is', 'are')} missing only from other countries")
    out.append(f"- {songs(len(by['unchecked']), 'was', 'were')} not checked")
    out.append(f"- {songs(len(by['ok']), 'has', 'have')} no restriction (available in all {most} countries YouTube lists)")
    out += ["", "## Songs missing, by country", "", "| Country | Songs |", "|---|---|"]
    for c in wanted:
        out.append(f"| {c} | {sum(1 for r in by['blocked'] if c in r['blocked'])} |")
    head = ["| Song | Artist | Video | {} | Genres | Song ID |", "|---|---|---|---|---|---|"]
    if by["broken"]:
        out += ["", "## Cannot play at all", "", head[0].format("Problem"), head[1]]
        out += [song_line(r, cell(r["why"])) for r in by["broken"]]
    if by["blocked"]:
        out += ["", "## Missing from the chosen countries", "", head[0].format("Missing from"), head[1]]
        ordered = sorted(by["blocked"], key=lambda r: (-len(r["blocked"]), *by_name(r)))
        out += [song_line(r, f"{', '.join(r['blocked'])} (in {r['available']} of {most})") for r in ordered]
    # Of the songs missing only from other countries, name the ones missing
    # from more than a tenth of the world; the rest is a count above.
    narrow = [r for r in by["restricted"] if r["available"] < most * NARROW_SHARE]
    if narrow:
        out += ["", f"## Missing from many other countries ({len(narrow)} of {len(by['restricted'])})", ""]
        out += [head[0].format("Available in"), head[1]]
        ordered = sorted(narrow, key=lambda r: (r["available"], *by_name(r)))
        out += [song_line(r, f"{r['available']} of {most}") for r in ordered]
    if by["unchecked"]:
        out += ["", "## Not checked", "", head[0].format("Why"), head[1]]
        out += [song_line(r, cell(r["why"])) for r in by["unchecked"]]
    return "\n".join(out) + "\n"


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Report catalog songs that cannot play in some countries.")
    parser.add_argument("songs", type=Path, help="songs JSON (a list, or a supabase db query dump)")
    parser.add_argument("meta", type=Path, help="folder of watch-page metadata from requests/ytproxy.py")
    parser.add_argument("--countries", default=",".join(DEFAULT_COUNTRIES), help="ISO codes, comma separated")
    parser.add_argument("--out", type=Path, default=Path("countries.md"), help="report file (Markdown)")
    args = parser.parse_args(argv)
    wanted = [c.strip().upper() for c in args.countries.split(",") if c.strip()]
    songs = load_songs(args.songs)
    metas = {}
    for s in songs:
        p = args.meta / f"{s['youtube_id']}.json"
        if p.exists():
            metas[s["youtube_id"]] = json.loads(p.read_text(encoding="utf-8"))
    result = build(songs, metas, wanted)
    args.out.write_text(render(result, wanted), encoding="utf-8", newline="\n")
    counts: dict[str, int] = {}
    for r in result["rows"]:
        counts[r["state"]] = counts.get(r["state"], 0) + 1
    print(f"{len(songs)} songs: {counts} -> {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
