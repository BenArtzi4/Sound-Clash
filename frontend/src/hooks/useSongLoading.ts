import { useEffect, useState } from "react";
import { songLoadingState, type SongSignal } from "../lib/songLoading";

// Whether a team phone or the Display shows "Song loading…" now (the rules
// are in lib/songLoading.ts). Adds the two things the pure rule can't hold:
// the clock (one timer at the next show/hide moment, no ticking interval) and
// the memory that a buzz already hid this round's message.
export function useSongLoading(
  signal: SongSignal | null,
  ctx: { roundNumber: number | undefined; playing: boolean; locked: boolean },
): boolean {
  const [now, setNow] = useState(() => Date.now());

  // A buzz while this round's song_loading is current hides the message for
  // the rest of the round, so it does not come back when the lock clears.
  // Set during render (React's derived-state pattern), guarded so it runs once.
  const [dismissedFor, setDismissedFor] = useState<SongSignal | null>(null);
  if (
    ctx.locked &&
    signal !== null &&
    signal !== dismissedFor &&
    signal.event === "song_loading" &&
    signal.round === ctx.roundNumber
  ) {
    setDismissedFor(signal);
  }

  const { visible, recheckAt } = songLoadingState(
    signal,
    { ...ctx, dismissed: signal !== null && signal === dismissedFor },
    now,
  );

  useEffect(() => {
    if (recheckAt === null) return;
    const id = window.setTimeout(() => setNow(Date.now()), Math.max(0, recheckAt - Date.now()));
    return () => window.clearTimeout(id);
  }, [recheckAt]);

  return visible;
}
