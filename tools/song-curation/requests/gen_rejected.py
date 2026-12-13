"""After the review: the cards the maintainer rejected -> SQL for `rejected_songs`.

Run from the batch folder. Reads `decisions.json` and `candidates.js` and writes

  rejected_<batch>.sql          one idempotent INSERT: artist + title of every
                                rejected card, as the card showed them
  verify_rejected_<batch>.sql   read-only: how many of those rows the table holds

The table (migration 063) stores artist + title only. No video link: the
maintainer's choice (2026-12-13). Never connects to a database itself; a
maintainer applies the file with their own linked Supabase CLI.
"""

from __future__ import annotations

import json
from pathlib import Path

HERE = Path.cwd()


def sql_text(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def main() -> None:
    batch = HERE.name
    text = (HERE / "candidates.js").read_text(encoding="utf-8")
    cards = json.loads(text.split("window.CANDIDATES =", 1)[1].rsplit(";", 1)[0])

    # A decision is saved under the id the maintainer had selected on the card,
    # which can be one of the card's alternatives.
    by_id = {card["youtube_id"]: card for card in cards}
    for card in cards:
        for alt in card.get("alternatives") or []:
            by_id.setdefault(alt["youtube_id"], card)

    decisions = json.loads((HERE / "decisions.json").read_text(encoding="utf-8"))[
        "decisions"
    ]
    rejected = [vid for vid, d in decisions.items() if d.get("status") == "rejected"]
    approved = [vid for vid, d in decisions.items() if d.get("status") == "approved"]
    unknown = [vid for vid in rejected if vid not in by_id]
    if unknown:
        raise SystemExit(f"rejected ids with no card in candidates.js: {unknown}")

    pairs = sorted(
        {
            (by_id[vid]["artist"].strip(), by_id[vid]["title"].strip())
            for vid in rejected
        }
    )
    undecided = [card for card in cards if card["youtube_id"] not in decisions]
    if not pairs:
        raise SystemExit("no rejected cards in decisions.json: nothing to write")

    values = ",\n".join(
        f"  ({sql_text(artist)}, {sql_text(title)})" for artist, title in pairs
    )
    upload = (
        f"-- Sound Clash: {len(pairs)} songs rejected in the review of batch {batch}.\n"
        "-- Idempotent: keyed on (artist, title), safe to re-run.\n"
        "INSERT INTO public.rejected_songs (artist, title)\n"
        f"VALUES\n{values}\n"
        "ON CONFLICT (artist, title) DO NOTHING;\n"
    )
    verify = (
        "select (select count(*) from public.rejected_songs) as rejected_total, "
        "(select count(*) from public.rejected_songs r join (values\n"
        f"{values}\n"
        ") as v(artist, title) on v.artist = r.artist and v.title = r.title) as batch_rows_present, "
        f"{len(pairs)} as batch_rows_expected;\n"
    )
    (HERE / f"rejected_{batch}.sql").write_text(upload, encoding="utf-8", newline="\n")
    (HERE / f"verify_rejected_{batch}.sql").write_text(
        verify, encoding="utf-8", newline="\n"
    )

    print(
        f"cards {len(cards)} | approved {len(approved)} | rejected {len(rejected)} "
        f"-> {len(pairs)} (artist, title) rows | undecided {len(undecided)}"
    )
    if undecided:
        print(
            "undecided cards are NOT written; ask the maintainer whether they count as rejected"
        )
    print(f"wrote rejected_{batch}.sql and verify_rejected_{batch}.sql")


if __name__ == "__main__":
    main()
