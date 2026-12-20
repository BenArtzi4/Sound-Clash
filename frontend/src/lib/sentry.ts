// Error reporting (Sentry) — loaded lazily so the ~70 KB gz SDK never sits on
// the critical render path or the buzzer path. `main.tsx` installs a cheap
// native error buffer on the very first tick; once the app has painted and the
// tab is idle it calls `loadSentry()`, which swaps in the real SDK and drains
// anything that crashed in between. Everything here is a no-op when
// VITE_SENTRY_DSN is unset (dev, tests, or a build without a DSN).

import { env } from "./env";

// An error captured before the Sentry SDK was ready: uncaught ("error",
// "rejection") or handed in by reportError ("caught", with its extra data).
type Buffered = {
  kind: "error" | "rejection" | "caught";
  value: unknown;
  extra?: Record<string, string>;
};

// The part of the SDK this module uses once it has loaded.
type SentryApi = {
  captureException: (error: unknown, hint?: { extra?: Record<string, string> }) => unknown;
};

let buffer: Buffered[] | null = null;
let sdk: SentryApi | null = null;
let onError: ((e: ErrorEvent) => void) | null = null;
let onRejection: ((e: PromiseRejectionEvent) => void) | null = null;

function detach(): void {
  if (onError) {
    window.removeEventListener("error", onError);
    onError = null;
  }
  if (onRejection) {
    window.removeEventListener("unhandledrejection", onRejection);
    onRejection = null;
  }
}

/**
 * Start buffering uncaught errors / promise rejections with cheap native
 * handlers, so a crash during first paint — before the Sentry SDK has been
 * fetched — isn't lost. No-op when Sentry is disabled or already buffering.
 * Call once, synchronously, at startup.
 */
export function installErrorBuffer(): void {
  if (!env.VITE_SENTRY_DSN || buffer) return;
  const buf: Buffered[] = [];
  buffer = buf;
  onError = (e) => buf.push({ kind: "error", value: e.error ?? e.message });
  onRejection = (e) => buf.push({ kind: "rejection", value: e.reason });
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
}

/**
 * Dynamically import and initialize Sentry, then replay any buffered errors.
 * Best-effort: a load or init failure is swallowed (error reporting must never
 * break the app). No-op when VITE_SENTRY_DSN is unset.
 */
export async function loadSentry(): Promise<void> {
  const dsn = env.VITE_SENTRY_DSN;
  if (!dsn) return;
  const pending = buffer ?? [];
  try {
    const Sentry = await import("@sentry/react");
    // Hand global error handling to Sentry *before* init so the two handler
    // sets never both report the same later error (Sentry.init installs its own
    // window listeners). Draining `pending` after init replays the early ones.
    detach();
    Sentry.init({ dsn, tracesSampleRate: 0, environment: import.meta.env.MODE });
    sdk = Sentry;
    for (const item of pending) {
      if (item.extra) Sentry.captureException(item.value, { extra: item.extra });
      else Sentry.captureException(item.value);
    }
  } catch {
    // Sentry is best-effort; a load/init failure must not affect gameplay.
    detach();
  } finally {
    buffer = null;
  }
}

/**
 * Report an error the app caught itself, so it never reached the global
 * handlers. The app-level ErrorBoundary is the one caller: React swallows a
 * render crash there, so without this Sentry never hears of it (the frontend
 * project had no event in 90 days while Faro recorded render crashes, among
 * them a host-console TypeError). Buffered until the SDK has loaded. Never
 * throws; a no-op when Sentry is disabled.
 */
export function reportError(error: unknown, extra?: Record<string, string>): void {
  try {
    if (sdk) {
      if (extra) sdk.captureException(error, { extra });
      else sdk.captureException(error);
    } else if (buffer) {
      buffer.push({ kind: "caught", value: error, extra });
    }
  } catch {
    // Error reporting must never break the app.
  }
}

// Test-only: reset module state between tests.
export function _resetSentry(): void {
  detach();
  buffer = null;
  sdk = null;
}
