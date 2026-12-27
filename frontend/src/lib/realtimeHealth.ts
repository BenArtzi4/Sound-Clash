// Small helpers that describe a Supabase Realtime drop for the telemetry log:
// why the channel failed, and what the page and the library's socket were
// doing at the time. Kept out of useGameChannel so the hook stays about game
// state, and so they can be tested on their own.

// How often realtime-js checks that its socket is alive. It sends a heartbeat
// this long after the last answer and waits this long again for the reply, so
// a socket that died without closing (no close frame, no error: a phone on a
// poor link, a home router that dropped the connection) is noticed between one
// and two intervals later. The library's default is 25 s, i.e. 25-50 s of a
// page that says "subscribed" and hears nothing. In the week to 27 December
// 2026 that was behind 9 of 13 stuck-buzzer warnings, and one host could not
// see a real buzz for 20 s. At 10 s the dead socket is found in 10-20 s and
// rejoined about 3 s later. Not shorter: the library's join timeout is also
// 10 s, so this asks no more of a slow link than joining already does.
// Heartbeats are not billed Realtime messages (database changes, Broadcast and
// Presence are). The same option also sets realtime-js's idle disconnect
// (2 x this) for a client with no channels, which a new channel cancels.
export const REALTIME_HEARTBEAT_MS = 10_000;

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

/**
 * What kind of drop it was: `background` (the page is hidden), `resume` (it
 * came back a moment ago) or `foreground` (somebody was looking at it). Phones
 * cut the socket of a page in the background, so the first two are expected.
 */
export type DropCause = "background" | "resume" | "foreground";

interface PageSnapshot {
  visibility: string;
  hidden_ms: string;
  online: string;
}

export interface PageLifecycle {
  /** Visibility, how long the page was away, and the network flag, as log text. */
  snapshot(): PageSnapshot;
  /** The same plus what kind of drop it was, for a drop logged now. */
  dropSnapshot(): PageSnapshot & { cause: DropCause; since_resume_ms: string };
  /** Total time the page has been on screen since tracking began. */
  visibleMs(): number;
  /** Time of the last return to the foreground (0 if it never left). */
  resumedAt(): number;
  dispose(): void;
}

// A drop logged this soon after the page came back counts as "after a hide":
// a phone that froze the page (screen lock, app switch) only reports the dead
// socket once it runs again.
const RECENT_RESUME_MS = 15_000;

// `cause` looks back further than hidden_ms. A socket that died in the
// background without closing is only noticed by the heartbeat, up to two
// intervals after the page came back; the 5 s are margin for a slow phone. It
// has its own window so that hidden_ms keeps the meaning old log lines have.
const RESUME_DROP_MS = 2 * REALTIME_HEARTBEAT_MS + 5_000;

/**
 * Track the page's hidden spells, so a drop log can say whether the phone had
 * put the page in the background just before (the usual cause on iOS).
 */
export function trackPageLifecycle(now: () => number = Date.now): PageLifecycle {
  const startedAt = now();
  let hiddenSince: number | null = document.hidden ? startedAt : null;
  let lastHiddenMs = 0;
  let totalHiddenMs = 0;
  let resumedAt = 0;

  function onVisibility(): void {
    if (document.hidden) {
      if (hiddenSince === null) hiddenSince = now();
    } else if (hiddenSince !== null) {
      lastHiddenMs = now() - hiddenSince;
      totalHiddenMs += lastHiddenMs;
      resumedAt = now();
      hiddenSince = null;
    }
  }
  document.addEventListener("visibilitychange", onVisibility);

  function snapshot(): PageSnapshot {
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
  }

  return {
    snapshot,
    dropSnapshot() {
      const sinceResume = resumedAt > 0 ? now() - resumedAt : null;
      let cause: DropCause = "foreground";
      if (hiddenSince !== null) cause = "background";
      else if (sinceResume !== null && sinceResume < RESUME_DROP_MS) cause = "resume";
      return {
        ...snapshot(),
        cause,
        since_resume_ms: sinceResume === null ? "never" : String(sinceResume),
      };
    },
    visibleMs() {
      const t = now();
      const hiddenNow = hiddenSince === null ? 0 : t - hiddenSince;
      return t - startedAt - totalHiddenMs - hiddenNow;
    },
    resumedAt: () => resumedAt,
    dispose() {
      document.removeEventListener("visibilitychange", onVisibility);
    },
  };
}

// WebSocket.readyState, in order.
const TRANSPORT_STATES = ["connecting", "open", "closing", "closed"];

/**
 * The transport object (a WebSocket) the library's phoenix socket holds, and
 * its "the last close was clean" flag, as log text. phoenix's connect() does
 * nothing while it still holds a transport object, even a closed one, and its
 * own reconnect on return to the page skips a clean close. connectionState()
 * shows neither: it says "closed" with and without an object. `realtime` is
 * supabase.realtime. The accessor is internal to realtime-js, so every step
 * may be missing: then the answer is `unknown`. Never throws.
 */
export function socketTransport(realtime: unknown): { conn: string; clean_close: string } {
  try {
    const { socketAdapter } = realtime as { socketAdapter: { getSocket: () => object } };
    const socket = socketAdapter.getSocket();
    let conn = "unknown";
    if ("conn" in socket) {
      const transport = socket.conn as { readyState?: number } | null | undefined;
      conn = transport ? (TRANSPORT_STATES[transport.readyState ?? -1] ?? "unknown") : "none";
    }
    const clean = "closeWasClean" in socket ? socket.closeWasClean : undefined;
    return { conn, clean_close: typeof clean === "boolean" ? String(clean) : "unknown" };
  } catch {
    return { conn: "unknown", clean_close: "unknown" };
  }
}
