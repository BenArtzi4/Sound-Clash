import { useState, type JSX } from "react";
import styles from "./ReadySign.module.css";

// The four bars of the Sound Clash mark. This is the shape of the sign, not
// the game rule: the number of levels comes from the database's answer.
const BARS = [1, 2, 3, 4] as const;

/** How many bars a level lights: always 0 to 4, whatever the input. */
function litBars(level: number, levels: number): number {
  if (!(levels > 0)) return 0;
  const bars = Math.round((level * BARS.length) / levels);
  return Number.isFinite(bars) ? Math.min(BARS.length, Math.max(0, bars)) : 0;
}

// The sound bars beside the Pick artists status line. The text beside the
// sign carries the meaning, so the sign is hidden from screen readers. It
// shows only lit and unlit bars: never a song count, never the level number.
export function ReadySign({
  level,
  levels,
  ready,
}: {
  level: number;
  levels: number;
  ready: boolean;
}): JSX.Element {
  // The bars jump when `ready` turns true after the first render, never on a
  // first render that is already ready. `seenNotReady` remembers, set during
  // render (React's "information from previous renders" pattern), that this
  // sign has shown a game that is not ready. It only ever goes from false to
  // true, so StrictMode's double render sets the same value twice. The jump
  // class stays on while `ready` stays true, so re-renders do not restart the
  // animation; it comes off when `ready` turns false.
  const [seenNotReady, setSeenNotReady] = useState(!ready);
  if (!ready && !seenNotReady) setSeenNotReady(true);
  const jump = ready && seenNotReady;

  const lit = litBars(level, levels);
  return (
    <span
      className={jump ? `${styles.sign} ${styles.jump}` : styles.sign}
      aria-hidden="true"
      data-testid="ready-sign"
      data-ready={ready ? "true" : "false"}
    >
      {BARS.map((k) => (
        <span key={k} className={styles.bar} data-lit={k <= lit ? "true" : "false"} />
      ))}
    </span>
  );
}
