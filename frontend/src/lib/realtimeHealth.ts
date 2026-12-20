// Small helpers that describe a Supabase Realtime drop for the telemetry log:
// why the channel failed, and what the page was doing at the time. Kept out of
// useGameChannel so the hook stays about game state, and so both can be tested
// on their own.

const MAX_REASON_LENGTH = 160;

// Text used when realtime-js gives no error with the status (CLOSED never
// carries one, TIMED_OUT does not either).
const STATUS_REASONS: Record<string, string> = {
  CLOSED: "channel closed",
  TIMED_OUT: "join timed out",
  CHANNEL_ERROR: "channel error",
};

/**
 * One short line that says why a channel failed. realtime-js hands the
 * subscribe callback an Error built by its normalizeChannelError: "socket
 * closed: 1006", "heartbeat timeout", "channel error: transport failure", or
 * the server's reply to a refused join ("Unauthorized: ..."). Never throws.
 */
export function realtimeErrorReason(err: unknown, subStatus: string): string {
  let reason: string | undefined;
  try {
    if (err instanceof Error) reason = err.message;
    else if (typeof err === "string") reason = err;
    else if (err && typeof err === "object" && "message" in err) {
      const message = (err as { message: unknown }).message;
      if (typeof message === "string") reason = message;
    }
  } catch {
    reason = undefined;
  }
  const text = reason?.trim() || STATUS_REASONS[subStatus] || "unknown";
  return text.length > MAX_REASON_LENGTH ? `${text.slice(0, MAX_REASON_LENGTH - 1)}…` : text;
}

export interface PageLifecycle {
  /** Visibility, how long the page was away, and the network flag, as log text. */
  snapshot(): { visibility: string; hidden_ms: string; online: string };
  /** Time of the last return to the foreground (0 if it never left). */
  resumedAt(): number;
  dispose(): void;
}

// A drop logged this soon after the page came back counts as "after a hide":
// a phone that froze the page (screen lock, app switch) only reports the dead
// socket once it runs again.
const RECENT_RESUME_MS = 15_000;

/**
 * Track the page's hidden spells, so a drop log can say whether the phone had
 * put the page in the background just before (the usual cause on iOS).
 */
export function trackPageLifecycle(now: () => number = Date.now): PageLifecycle {
  let hiddenSince: number | null = document.hidden ? now() : null;
  let lastHiddenMs = 0;
  let resumedAt = 0;

  function onVisibility(): void {
    if (document.hidden) {
      if (hiddenSince === null) hiddenSince = now();
    } else if (hiddenSince !== null) {
      lastHiddenMs = now() - hiddenSince;
      resumedAt = now();
      hiddenSince = null;
    }
  }
  document.addEventListener("visibilitychange", onVisibility);

  return {
    snapshot() {
      const t = now();
      let hiddenMs = 0;
      if (hiddenSince !== null) hiddenMs = t - hiddenSince;
      else if (resumedAt > 0 && t - resumedAt <= RECENT_RESUME_MS) hiddenMs = lastHiddenMs;
      const online = typeof navigator === "undefined" ? "unknown" : String(navigator.onLine);
      return {
        visibility: document.visibilityState,
        hidden_ms: String(hiddenMs),
        online,
      };
    },
    resumedAt: () => resumedAt,
    dispose() {
      document.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
