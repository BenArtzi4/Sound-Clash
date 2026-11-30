import { useRef, type ReactNode } from "react";
import type { ArtistPickStatusView } from "../hooks/useArtistPickStatus";
import { RECOMMENDED_ARTISTS } from "../lib/artists";
import type { ArtistPickStatus } from "../lib/types";
import { ReadySign } from "./ReadySign";
import styles from "./ArtistReadyLine.module.css";

// Pick artists' part of the Host page's bottom bar (host-music-choices section
// 9): the sound bars, the status line and, once the game is ready with fewer
// artists than we recommend, a second line. The page renders it inside its
// `role="status"` line, only while the tab is open, so the sign is mounted
// and unmounted with the tab and never hidden with CSS (showing a hidden sign
// again would replay its jump). It is in the tab's lazy chunk (ArtistTab.ts),
// with the panel; the status hook and the Create gate stay in the page.
//
// The fourth bar and green status require a ready answer for the current
// artists. The numbers count artists.
interface Props {
  /** The artists ticked. */
  count: number;
  /** The names have loaded. */
  namesIn: boolean;
  pick: ArtistPickStatusView;
  onRetry: () => void;
}

interface Bar {
  level: number;
  levels: number;
  ready: boolean;
  line: ReactNode;
  hint: string | null;
}

function artistsWord(n: number): string {
  return `${n} ${n === 1 ? "artist" : "artists"}`;
}

// The fourth bar means ready, so a choice that is not ready stops below it.
function cappedLevel(status: ArtistPickStatus): number {
  return Math.min(status.level, status.levels - 1);
}

// The rows of the plan's table, checked in this order. A failed check comes
// before the waiting row once the names are in, so a check that failed before
// any answer came back is still said, not left as an empty line.
function barFor(count: number, namesIn: boolean, pick: ArtistPickStatusView): Bar {
  const { status, pending, failed, ready } = pick;
  const levelsOf = status?.levels ?? 0;
  if (!namesIn) return { level: 0, levels: levelsOf, ready: false, line: null, hint: null };
  if (failed) {
    return {
      level: status ? cappedLevel(status) : 0,
      levels: levelsOf,
      ready: false,
      line: "Could not check artists.",
      hint: null,
    };
  }
  if (pending) {
    return {
      level: status ? cappedLevel(status) : 0,
      levels: levelsOf,
      ready: false,
      line: "Checking artists…",
      hint: null,
    };
  }
  if (!status) return { level: 0, levels: levelsOf, ready: false, line: null, hint: null };
  const { levels, minArtists } = status;
  const notReady = { level: cappedLevel(status), levels, ready: false, hint: null };
  if (count === 0) {
    return { ...notReady, level: 0, line: `Pick at least ${minArtists} artists to start.` };
  }
  if (count < minArtists) {
    return { ...notReady, line: `${artistsWord(count)} · pick at least ${minArtists}` };
  }
  if (!ready) {
    return { ...notReady, level: status.level, line: `${artistsWord(count)} · add more` };
  }
  return {
    level: status.level,
    levels,
    ready: true,
    line: (
      <>
        {artistsWord(count)} · <b className={styles.gameReady}>Game ready</b>
      </>
    ),
    hint:
      count < RECOMMENDED_ARTISTS
        ? `You can add more. We recommend ${RECOMMENDED_ARTISTS} or more.`
        : null,
  };
}

export function ArtistReadyLine({ count, namesIn, pick, onRetry }: Props) {
  const bar = barFor(count, namesIn, pick);
  const line = useRef<HTMLElement>(null);
  return (
    <>
      <ReadySign level={bar.level} levels={bar.levels} ready={bar.ready} />
      <span ref={line} tabIndex={-1} className={styles.line} data-ready={String(bar.ready)}>
        {bar.line}
      </span>
      {namesIn && pick.failed && (
        <button
          type="button"
          className={styles.retry}
          onClick={(event) => {
            if (event.detail === 0) line.current?.focus();
            onRetry();
          }}
        >
          Retry artist check
        </button>
      )}
      {bar.hint !== null && (
        <span className={styles.hint} data-testid="ready-hint">
          {bar.hint}
        </span>
      )}
    </>
  );
}
