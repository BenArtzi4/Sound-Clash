// "Song loading…" on the team phones and the Display (docs/realtime-design.md
// §"Song loading signal"). The host's YouTube load is the whole wait between a
// Next round tap and the music (median 0.89 s, p95 3.6 s in 7,012 real starts,
// 20 Nov to 20 Dec 2026), and a team cannot tell "loading" from "playing". So
// the host tells the room over Realtime Broadcast on the public game channel:
//
//   song_loading { round_number }  when it issues the round's load
//   song_playing { round_number }  when its player reaches PLAYING, or gives up
//                                  (the 8 s start timeout, a player error)
//
// The message is a hint and nothing trusts it. It never blocks or delays a buzz.
// Every rule fails safe: it shows only between a song_loading and its
// song_playing for the round on screen, and hides on song_playing, any buzz
// lock, a new round, or SONG_LOADING_FAIL_OPEN_MS after the song_loading. An
// old host bundle sends nothing, so nothing shows. A missed event can only
// make the message leave early, or when the timer runs out.

export type SongSignalEvent = "song_loading" | "song_playing";

export const SONG_SIGNAL_EVENTS: readonly SongSignalEvent[] = ["song_loading", "song_playing"];

/** The last song signal this client received. `at` is the local receive time (ms). */
export interface SongSignal {
  event: SongSignalEvent;
  round: number;
  at: number;
}

/**
 * Show the message only once the wait is real. In 7,245 real song starts
 * (424 games, 30 days to 20 Dec 2026) 41.6 % took over 1 s, 18.5 % over 1.5 s,
 * 11.3 % over 2 s and 6.6 % over 3 s. At 1 s it showed in about 4 rounds in
 * 10, half of those a flash under 0.5 s; the maintainer chose 2 s (20 Dec).
 */
export const SONG_LOADING_SHOW_DELAY_MS = 2_000;
/** Hide anyway this long after song_loading, if song_playing never comes. */
export const SONG_LOADING_FAIL_OPEN_MS = 12_000;

// Far above any real game; rejects junk from a client that sends on the
// public channel.
const MAX_ROUND = 10_000;

/** A broadcast frame as a SongSignal, or null for anything malformed. */
export function readSongSignal(event: string, payload: unknown, at: number): SongSignal | null {
  if (event !== "song_loading" && event !== "song_playing") return null;
  const round = (payload as { round_number?: unknown } | null | undefined)?.round_number;
  if (typeof round !== "number" || !Number.isInteger(round) || round < 1 || round > MAX_ROUND) {
    return null;
  }
  return { event, round, at };
}

export interface SongLoadingContext {
  /** The round on screen (active_games.round_number). */
  roundNumber: number | undefined;
  /** The game is in play (status "playing"). */
  playing: boolean;
  /** A team holds the buzz right now. */
  locked: boolean;
  /** A buzz was seen while this signal was current: hidden for good. */
  dismissed: boolean;
}

/**
 * Whether "Song loading…" shows now, and when the answer next changes by the
 * clock alone (null: only a new event or state can change it).
 */
export function songLoadingState(
  signal: SongSignal | null,
  ctx: SongLoadingContext,
  now: number,
): { visible: boolean; recheckAt: number | null } {
  const hidden = { visible: false, recheckAt: null };
  if (signal === null || signal.event !== "song_loading") return hidden;
  if (!ctx.playing || ctx.locked || ctx.dismissed) return hidden;
  if (ctx.roundNumber === undefined || ctx.roundNumber !== signal.round) return hidden;
  const showAt = signal.at + SONG_LOADING_SHOW_DELAY_MS;
  const hideAt = signal.at + SONG_LOADING_FAIL_OPEN_MS;
  if (now >= hideAt) return hidden;
  if (now < showAt) return { visible: false, recheckAt: showAt };
  return { visible: true, recheckAt: hideAt };
}
