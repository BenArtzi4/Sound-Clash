// An abort signal that fires after `ms`, for the few requests that must not
// hang: create game, check a list, join a team (lib/api.ts) and Next round /
// Start game (hooks/useSelectNextSong.ts).
//
// AbortSignal.timeout does not exist before Chrome 103, Safari 16 and Firefox
// 100. Calling it there threw a TypeError before any request was sent, so
// older phones, tablets and TV browsers could not create or join a game at
// all. On those engines an AbortController aborted by a timer stands in.
//
// The stand-in aborts with a TimeoutError DOMException, like the native
// signal. Engines before Chrome 98 ignore that reason and reject the request
// with an AbortError instead, so callers accept both names (api.ts) or check
// `signal.aborted` (useSelectNextSong.ts).
//
// Call `clear` once the request has settled, so the stand-in's timer does not
// outlive it. The native signal needs no clearing; its `clear` does nothing.

export interface TimeoutSignal {
  signal: AbortSignal;
  clear: () => void;
}

const nothingToClear = (): void => undefined;

export function timeoutSignal(ms: number): TimeoutSignal {
  if (typeof AbortSignal.timeout === "function") {
    return { signal: AbortSignal.timeout(ms), clear: nothingToClear };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException("signal timed out", "TimeoutError"));
  }, ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}
