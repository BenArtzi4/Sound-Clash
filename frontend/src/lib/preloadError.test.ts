import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetChunkReloadGuard,
  holdAutoReload,
  installPreloadErrorHandler,
  isReloadPending,
  prefetchQuietly,
  RELOAD_PENDING_MS,
} from "./preloadError";

// The sessionStorage key the guard persists its reload budget under. Kept in
// sync with preloadError.ts (internal there; asserted here).
const GUARD_KEY = "sc:chunk-reload-guard";
const T0 = new Date("2026-01-01T00:00:00Z").getTime();
const PAST_WINDOW = 6 * 60_000; // > INCIDENT_WINDOW_MS (5 min)

const reloadMock = vi.fn();
// jsdom's window.location.reload is non-configurable, so mock the whole
// location object (the `location` property on window IS configurable).
const originalLocation = Object.getOwnPropertyDescriptor(window, "location");

function firePreloadError(): Event {
  const event = new Event("vite:preloadError", { cancelable: true });
  window.dispatchEvent(event);
  return event;
}

function readGuard(): { n: number; at: number } | null {
  const raw = window.sessionStorage.getItem(GUARD_KEY);
  return raw ? JSON.parse(raw) : null;
}

// Install exactly once for the whole file. installPreloadErrorHandler is
// idempotent, so the window listener is never stacked; each test resets only
// the persisted budget via _resetChunkReloadGuard.
beforeAll(() => {
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { reload: reloadMock },
  });
  installPreloadErrorHandler();
});

afterAll(() => {
  if (originalLocation) Object.defineProperty(window, "location", originalLocation);
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  reloadMock.mockClear();
  window.sessionStorage.clear();
  _resetChunkReloadGuard();
});

afterEach(() => {
  vi.useRealTimers();
  // Restore any spies (e.g. the throwing-storage spy) even if a test failed
  // mid-body, so a throwing stub can't leak into the next test.
  vi.restoreAllMocks();
});

describe("preloadError handler", () => {
  it("reloads once, records the budget, and does not cancel the first error", () => {
    const event = firePreloadError();
    expect(reloadMock).toHaveBeenCalledTimes(1);
    // Cancelled, Vite would load the page without its stylesheet.
    expect(event.defaultPrevented).toBe(false);
    expect(readGuard()).toEqual({ n: 1, at: T0 });
  });

  it("caps auto-reloads per incident, then defers to the ErrorBoundary", () => {
    firePreloadError();
    expect(reloadMock).toHaveBeenCalledTimes(1);

    // A second failure within the incident window has exhausted the budget:
    // no reload, and the event is left to propagate (Vite rethrows -> boundary).
    // It comes after the reload had its time, so it is a failure of the
    // reloaded page (or the reload never happened), not a sibling file.
    vi.setSystemTime(T0 + RELOAD_PENDING_MS + 3_000);
    const second = firePreloadError();
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(second.defaultPrevented).toBe(false);
  });

  // Vite reports every failed file of a page with its own event, one after the
  // other in the same tick (a page has several stylesheets). The first event
  // starts the reload. The files after it belong to the same failure: before,
  // the second one reached an ErrorBoundary that knew nothing of the reload,
  // so it flashed the crash screen and reported to Sentry during it
  // (SOUND-CLASH-FRONTEND-3, 2026-12-26: "Unable to preload CSS ...
  // ConfirmDialog", the second stylesheet of the host console).
  it("handles every failed file of one page load with a single reload", () => {
    const first = firePreloadError(); // Skeleton.css
    const second = firePreloadError(); // ConfirmDialog.css, same tick
    const third = firePreloadError();
    expect(first.defaultPrevented).toBe(false);
    expect(second.defaultPrevented).toBe(false);
    expect(third.defaultPrevented).toBe(false);
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(readGuard()).toEqual({ n: 1, at: T0 });
  });

  it("says a reload is under way, and stops saying so if the page is still here", () => {
    expect(isReloadPending()).toBe(false);
    firePreloadError();
    expect(isReloadPending()).toBe(true);
    vi.setSystemTime(T0 + RELOAD_PENDING_MS - 1);
    expect(isReloadPending()).toBe(true);
    vi.setSystemTime(T0 + RELOAD_PENDING_MS);
    expect(isReloadPending()).toBe(false);
  });

  it("does not say a reload is under way when it did not start one", () => {
    vi.spyOn(window.Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage disabled");
    });
    firePreloadError();
    expect(isReloadPending()).toBe(false);
  });

  it("resets the budget after the incident window (a later deploy)", () => {
    firePreloadError();
    expect(reloadMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(T0 + PAST_WINDOW);
    firePreloadError();
    expect(reloadMock).toHaveBeenCalledTimes(2);
  });

  it("does NOT auto-reload when sessionStorage is unavailable (defers to CTA)", () => {
    vi.spyOn(window.Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage disabled");
    });

    const event = firePreloadError();
    // No durable budget => auto-reload can't be made loop-safe => defer.
    expect(reloadMock).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    // The spy is restored in afterEach, so it can't leak into later tests.
  });

  it("is idempotent: a repeat install does not re-register the listener", () => {
    // The handler was already installed in beforeAll. A second/third install
    // must hit the `installed` guard and NOT call addEventListener again
    // (belt-and-suspenders over the DOM's own de-dup). Test 1 already proves
    // the one real registration works.
    const addSpy = vi.spyOn(window, "addEventListener");
    installPreloadErrorHandler();
    installPreloadErrorHandler();
    const reRegistrations = addSpy.mock.calls.filter(([type]) => type === "vite:preloadError");
    expect(reRegistrations).toHaveLength(0);
  });
});

// The host console plays the music. Nothing may reload it by itself: a failed
// download of an analytics file a moment after the page loaded must not stop
// the song. While the console holds automatic reloads, a failed file is left
// to its own caller (the analytics loaders catch their failure; a page file
// reaches the ErrorBoundary, which offers the Reload button).
describe("holdAutoReload", () => {
  it("stops automatic reloads while held and leaves the event alone", () => {
    const release = holdAutoReload();
    const event = firePreloadError();
    expect(reloadMock).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    expect(readGuard()).toBeNull();
    expect(isReloadPending()).toBe(false);
    release();
  });

  it("gives the recovery back when released, and only once per hold", () => {
    const releaseA = holdAutoReload();
    const releaseB = holdAutoReload();
    releaseA();
    releaseA(); // a second call of the same release must not free B's hold
    firePreloadError();
    expect(reloadMock).not.toHaveBeenCalled();
    releaseB();
    firePreloadError();
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });
});

// Home fetches the next pages' chunks in the background. If one of those fails
// (offline, a flaky connection) nobody asked to navigate, so reloading the page
// under the viewer would be wrong; the real navigation retries the import and
// gets the normal recovery then.
describe("prefetchQuietly", () => {
  it("lets a failed background fetch fail without reloading the page", async () => {
    let event: Event | undefined;
    await prefetchQuietly(async () => {
      await Promise.resolve();
      event = firePreloadError();
      throw new Error("chunk gone");
    });
    expect(event).toBeDefined();
    expect(event?.defaultPrevented).toBe(false);
    expect(reloadMock).not.toHaveBeenCalled();
    expect(readGuard()).toBeNull();
  });

  it("restores the reload recovery once the background fetch is over", async () => {
    await prefetchQuietly(async () => undefined);
    firePreloadError();
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });
});
