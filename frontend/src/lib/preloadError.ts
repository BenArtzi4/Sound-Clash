// Recovery when a file of the app fails to load.
//
// The routes in App.tsx are `React.lazy`, so each one is a separately
// content-hashed chunk under `/assets/`, with its own stylesheets. Cloudflare
// Pages serves those files with `immutable` caching and a new hash whenever
// their bytes change, so a deploy replaces the whole set of hashes. A browser
// that loaded the app *before* a deploy still holds the OLD file names; when it
// later navigates to a lazy route (join -> `/team/:code` is the classic
// trigger) the dynamic `import()` asks for a file that no longer exists (a
// real 404 since the `/assets/*` rule; it used to be `index.html` as
// `200 text/html`). The import rejects -> React.lazy throws -> blank white
// screen mid-party. A short network failure, or the browser cancelling the
// downloads of a page it is leaving, fails the same way with no deploy at all.
//
// Vite dispatches a cancelable `vite:preloadError` event on `window` for a
// file that failed. Left uncancelled it ends that import; cancelled, Vite goes
// on to the next failed file, then the script. We handle the first event by
// reloading: a fresh `index.html` (never cached - see
// public/_headers) carries the current hash set, so the retried navigation
// loads files that exist.
//
// Rules that keep the reload safe:
//   1. A reload BUDGET (count) persisted in `sessionStorage`, capped per
//      incident. A persistently failing file on a lazy route re-triggers its
//      import on every load with no user gesture, so a naive "reload on error"
//      would loop. After the cap we stop and let the error fall through to the
//      app-level ErrorBoundary, which shows a manual "Reload" button. The
//      budget resets after a window comfortably longer than any real
//      reload+boot+import cycle, so a slow phone can't defeat the cap while a
//      *later* deploy still gets a fresh budget.
//   2. When `sessionStorage` is unavailable (private mode / disabled), the
//      budget can't survive the reload, so we do NOT auto-reload at all and
//      defer to the ErrorBoundary button.
//   3. ONE reload per failure, and the events are never cancelled. Cancelling
//      a stylesheet's event tells Vite to go on without it: the page then
//      rendered unstyled until the reload landed, or for good if it never did.
//      Left alone, the import rejects, the ErrorBoundary sees that a reload is
//      under way (isReloadPending) and keeps the loading screen up. So an
//      import that nobody awaits needs its own catch.
//   4. The host console, once open, never reloads by itself (holdAutoReload):
//      it plays the music.
// Known limit: Vite asks for a stylesheet once per page load. If a prefetch
// loses one and no reload follows (it hangs, or the budget is spent), a page
// opened later in that page load lacks the file.

const GUARD_KEY = "sc:chunk-reload-guard";
// Auto-reload at most once per incident: one reload fetches the fresh
// index.html + current hashes, which fixes the ordinary stale-chunk case. If it
// still fails after that, the deploy is genuinely broken (or the user is
// offline) — stop and let the ErrorBoundary offer a manual retry instead of
// hammering reload.
const MAX_AUTO_RELOADS = 1;
// Reset the budget only after a window far longer than any realistic reload
// cycle (seconds), so a slow device can't reset the budget mid-incident and
// re-loop; a genuinely later deploy (minutes apart) still starts fresh and
// auto-recovers. (A bounded count within such a window is loop-proof where a
// pure time cooldown — which a slow enough cycle could outrun — is not.)
const INCIDENT_WINDOW_MS = 5 * 60_000;

// How long a started reload counts as "under way". location.reload() returns
// at once and the page lives on for a moment, sometimes for seconds on a slow
// phone. Failures in that time belong to the page that is being replaced. If
// the page is still here after this long, the reload did not happen, and a
// failure is shown and reported again.
export const RELOAD_PENDING_MS = 10_000;

type Guard = { n: number; at: number };
let installed = false;
// When this page started its automatic reload (null: it has not).
let reloadStartedAt: number | null = null;
// Pages that must not be reloaded by this handler (see holdAutoReload).
let reloadHolds = 0;
// Background chunk fetches in flight (see prefetchQuietly). While any is
// running, a preload error is left to reject that fetch instead of reloading.
let quietLoads = 0;

// Returns the persisted reload budget, or `null` when sessionStorage is
// unavailable. `null` is meaningful: without durable cross-reload memory we
// cannot guarantee loop-freedom, so the caller must NOT auto-reload.
function readGuard(): Guard | null {
  try {
    const raw = window.sessionStorage.getItem(GUARD_KEY);
    if (!raw) return { n: 0, at: 0 };
    const parsed = JSON.parse(raw) as Partial<Guard>;
    return { n: Number(parsed.n) || 0, at: Number(parsed.at) || 0 };
  } catch {
    return null;
  }
}

function writeGuard(guard: Guard): boolean {
  try {
    window.sessionStorage.setItem(GUARD_KEY, JSON.stringify(guard));
    return true;
  } catch {
    return false;
  }
}

/**
 * True from the moment this page started its automatic reload until the reload
 * replaces the page (or RELOAD_PENDING_MS passed and it clearly did not).
 * The ErrorBoundary reads it to wait quietly instead of showing a crash.
 */
export function isReloadPending(): boolean {
  return reloadStartedAt !== null && Date.now() - reloadStartedAt < RELOAD_PENDING_MS;
}

function handlePreloadError(): void {
  // The reload has started: another import of the page being replaced failed.
  if (isReloadPending()) return;
  // The page on screen must not be reloaded by us. Leave the event alone: the
  // loader that asked for the file handles its own failure.
  if (reloadHolds > 0) return;
  // A background fetch failed, not a navigation: nobody is waiting on it, so
  // don't reload the page under the viewer. The navigation that needs the
  // chunk retries the import and gets the normal recovery then.
  if (quietLoads > 0) return;
  const guard = readGuard();
  // Storage unavailable -> can't make auto-reload loop-safe -> defer to the CTA.
  if (guard === null) return;
  const now = Date.now();
  // A later deploy (or any incident more than the window after the last
  // auto-reload) starts from a clean budget.
  const count = now - guard.at > INCIDENT_WINDOW_MS ? 0 : guard.n;
  // Already auto-reloaded enough for this incident and it still failed — stop
  // and let the ErrorBoundary offer a manual retry instead of looping.
  if (count >= MAX_AUTO_RELOADS) return;
  // Couldn't persist the spent budget -> don't reload (a reload we can't record
  // could loop).
  if (!writeGuard({ n: count + 1, at: now })) return;
  // No preventDefault() (rule 3): Vite rejects the import and the
  // ErrorBoundary shows the loading screen until the new page is up.
  reloadStartedAt = now;
  window.location.reload();
}

/**
 * Stop automatic reloads while a page that must not be interrupted is on
 * screen; returns the release. The host console holds it for as long as it is
 * mounted: it plays the song, and the analytics files it loads a moment after
 * the page (Sentry, Faro) use the same Vite loader, so a failed analytics
 * download would otherwise reload the console, possibly in the middle of a
 * song. A page file that fails under a hold reaches the ErrorBoundary, whose
 * Reload button leaves the choice to the host.
 */
export function holdAutoReload(): () => void {
  reloadHolds += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    reloadHolds -= 1;
  };
}

/**
 * Register the `vite:preloadError` -> reload recovery handler. Idempotent: a
 * second call is a no-op (main.tsx calls it once at startup). Cheap — just adds
 * one window listener — so it's installed synchronously before first render.
 */
export function installPreloadErrorHandler(): void {
  if (installed) return;
  installed = true;
  window.addEventListener("vite:preloadError", handlePreloadError);
}

/**
 * Fetch a lazy route's chunk ahead of time without the reload recovery: Home
 * warms the pages its cards lead to while it sits idle, and a failure there
 * (offline, a flaky connection) must not reload the screen the viewer is on.
 */
export async function prefetchQuietly(load: () => Promise<unknown>): Promise<void> {
  quietLoads += 1;
  try {
    await load();
  } catch {
    // Harmless: the real navigation imports the chunk again.
  } finally {
    quietLoads -= 1;
  }
}

/**
 * Run `run` once the browser is idle, so a background fetch stays clear of
 * the page's first paint; returns its cancel. Safari has no
 * requestIdleCallback, so a short timeout there.
 */
export function whenIdle(run: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(run, { timeout: 2000 });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(run, 800);
  return () => window.clearTimeout(id);
}

// Test-only: clear the persisted reload budget and the started-reload mark
// between tests. Deliberately does NOT reset `installed`, so the single window
// listener registered by `installPreloadErrorHandler` is never stacked.
export function _resetChunkReloadGuard(): void {
  reloadStartedAt = null;
  try {
    window.sessionStorage.removeItem(GUARD_KEY);
  } catch {
    // ignore
  }
}
