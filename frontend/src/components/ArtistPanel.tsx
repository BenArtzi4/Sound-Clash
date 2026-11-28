import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import { useToast } from "../context/useToast";
import { filterArtists, MAX_ARTISTS } from "../lib/artists";
import type { ArtistKind, PickableArtist } from "../lib/types";
import { CheckIcon } from "./icons";
import { Skeleton } from "./Skeleton";
import styles from "./ArtistPanel.module.css";

// "Pick artists" on the Host page: a search box, the language chips, the
// chosen artists, a count line and the name tiles, 20 at a time. The page owns
// `chosen` (keys, the newest last), so the ticks stay when the host changes
// tab; the chip and the search text are the panel's own. Nothing here shows a
// song count: the numbers are numbers of names.
interface Props {
  /** null while the names load. */
  artists: readonly PickableArtist[] | null;
  /** The ticked keys, the newest last. */
  chosen: readonly string[];
  onChange: (keys: string[]) => void;
  /** The "My own list" tab, offered when a search finds nothing. */
  listTabHref: string;
}

type Kind = ArtistKind | "all";

const KINDS: ReadonlyArray<{ id: Kind; label: string }> = [
  { id: "all", label: "All" },
  { id: "he", label: "עברית" },
  { id: "en", label: "English" },
  { id: "film", label: "Films & TV" },
];

/** Tiles shown at first, and added by each "Show more". */
const PAGE = 20;

function num(n: number): string {
  return n.toLocaleString("en-US");
}

function countLine(searching: boolean, found: number, shown: number, total: number): string {
  if (searching)
    return `${num(found)} ${found === 1 ? "result" : "results"} in all ${num(total)} names`;
  const names = `${num(found)} ${found === 1 ? "name" : "names"}`;
  return found > shown ? `Showing ${num(shown)} of ${names}` : names;
}

export function ArtistPanel({ artists, chosen, onChange, listTabHref }: Props) {
  const { toast } = useToast();
  const kindGroup = useId();
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  const [limit, setLimit] = useState(PAGE);
  const tileList = useRef<HTMLUListElement>(null);
  // After "Show more", the first new tile takes the focus, so a keyboard user
  // goes on from there and the focus is not lost when the button goes away.
  const focusFrom = useRef<number | null>(null);
  // After a chip is removed from the chosen row, the focus goes to the chip
  // that took its place, else the one before it, else (from the keyboard
  // only) the search box, so a keyboard user is not dropped to the top of the
  // page. A tap on the last chip moves the focus nowhere: on a phone the search
  // box would open the keyboard. The row itself still comes from `chosen`.
  // preventScroll: the new focus is next to the old one, so the page stays
  // still.
  const searchBox = useRef<HTMLInputElement>(null);
  const chosenRow = useRef<HTMLDivElement>(null);
  const focusChip = useRef<{ index: number; keyboard: boolean } | null>(null);

  const list = useMemo(() => artists ?? [], [artists]);
  const found = useMemo(() => filterArtists(list, query, kind), [list, query, kind]);
  const names = useMemo(() => new Map(list.map((a) => [a.key, a.name])), [list]);
  const ticked = useMemo(() => new Set(chosen), [chosen]);

  useEffect(() => {
    const index = focusFrom.current;
    if (index === null) return;
    focusFrom.current = null;
    tileList.current?.querySelectorAll("input")[index]?.focus();
  });

  useEffect(() => {
    const removed = focusChip.current;
    if (removed === null) return;
    focusChip.current = null;
    const chips = Array.from(chosenRow.current?.querySelectorAll("button") ?? []);
    const next =
      chips[Math.min(removed.index, chips.length - 1)] ??
      (removed.keyboard ? searchBox.current : null);
    next?.focus({ preventScroll: true });
  });

  if (artists === null) return <Skeleton height={320} />;

  const searching = query.trim() !== "";
  const shown = found.slice(0, limit);
  const left = found.length - shown.length;

  function toggle(key: string) {
    if (ticked.has(key)) {
      onChange(chosen.filter((k) => k !== key));
    } else if (chosen.length >= MAX_ARTISTS) {
      toast(`${MAX_ARTISTS} artists is the most for one game.`);
    } else {
      onChange([...chosen, key]);
    }
  }

  // The panel sits inside the page's form: Enter in the search box must not
  // create the game.
  function stopEnter(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") e.preventDefault();
  }

  function showMore() {
    focusFrom.current = limit;
    setLimit(limit + PAGE);
  }

  /**
   * `index`: the chip's place in the row as shown (the newest first).
   * `keyboard`: the click came from Enter or Space (its `detail` is 0).
   */
  function removeChip(key: string, index: number, keyboard: boolean) {
    focusChip.current = { index, keyboard };
    toggle(key);
  }

  return (
    <div className={styles.panel}>
      <div className={styles.search}>
        <input
          ref={searchBox}
          type="search"
          className={styles.searchInput}
          aria-label="Search artists"
          placeholder={`Search ${num(list.length)} artists`}
          dir="auto"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setLimit(PAGE);
          }}
          onKeyDown={stopEnter}
          data-testid="artist-search"
        />
      </div>

      <div className={styles.oneLine} role="radiogroup" aria-label="Language">
        {KINDS.map((k) => (
          <label
            key={k.id}
            className={`${styles.kind} ${kind === k.id ? styles.kindOn : ""}`}
            data-testid={`artist-filter-${k.id}`}
          >
            <input
              type="radio"
              name={kindGroup}
              checked={kind === k.id}
              onChange={() => {
                setKind(k.id);
                setLimit(PAGE);
              }}
            />
            {k.label}
          </label>
        ))}
      </div>

      <div
        ref={chosenRow}
        className={`${styles.chosen} ${styles.oneLine}`}
        role="group"
        aria-label="Chosen artists"
        data-testid="artist-chosen"
      >
        {chosen.length === 0 ? (
          <span className="muted">No artists yet. Tap a name to add it.</span>
        ) : (
          [...chosen].reverse().map((key, index) => {
            const name = names.get(key) ?? key;
            return (
              <button
                key={key}
                type="button"
                className={styles.picked}
                aria-label={`Remove ${name}`}
                onClick={(e) => removeChip(key, index, e.detail === 0)}
              >
                <span dir="auto">{name}</span>
                <span className={styles.pickedX} aria-hidden="true">
                  ×
                </span>
              </button>
            );
          })
        )}
      </div>

      <p className={styles.count} aria-live="polite" data-testid="artist-count">
        {countLine(searching, found.length, shown.length, list.length)}
      </p>

      {searching && found.length === 0 ? (
        <p className={styles.empty}>
          No artist with that name. You can type it in{" "}
          <Link to={listTabHref} replace>
            My own list
          </Link>
          .
        </p>
      ) : (
        <ul ref={tileList} className={styles.tiles}>
          {shown.map(({ artist, viaAlias }) => {
            const on = ticked.has(artist.key);
            return (
              <li key={artist.key}>
                <label
                  className={`${styles.tile} ${on ? styles.tileOn : ""}`}
                  data-testid="artist-tile"
                >
                  <input type="checkbox" checked={on} onChange={() => toggle(artist.key)} />
                  <span className={styles.tick} aria-hidden="true">
                    <CheckIcon />
                  </span>
                  <span className={styles.text}>
                    <span dir="auto">{artist.name}</span>
                    {viaAlias !== null && (
                      <span className={styles.alias} dir="auto">
                        {viaAlias}
                      </span>
                    )}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}

      {left > 0 && (
        <button type="button" className="btn" onClick={showMore} data-testid="artist-more">
          Show {num(Math.min(PAGE, left))} more ({num(left)} left)
        </button>
      )}
    </div>
  );
}
