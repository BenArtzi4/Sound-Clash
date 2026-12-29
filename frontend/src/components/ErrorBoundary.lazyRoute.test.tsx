// The whole path of a page whose files fail to load: Vite's preload helper, the
// real reload handler, React.lazy and the ErrorBoundary. The unit tests fire
// the event by hand, so they missed what Vite does when it is cancelled: it
// goes on and loads the page without its stylesheets.
import { act, render, screen } from "@testing-library/react";
import { lazy, Suspense } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const reportError = vi.hoisted(() => vi.fn());
vi.mock("../lib/sentry", () => ({ reportError }));

import {
  _resetChunkReloadGuard,
  installPreloadErrorHandler,
  RELOAD_PENDING_MS,
} from "../lib/preloadError";
import { ErrorBoundary } from "./ErrorBoundary";

const reloadMock = vi.fn();
const originalLocation = Object.getOwnPropertyDescriptor(window, "location");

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
  reloadMock.mockClear();
  reportError.mockClear();
  window.sessionStorage.clear();
  _resetChunkReloadGuard();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// Vite 8's `preload` helper after its stylesheets settled: one event per failed
// file; it throws unless the event was cancelled, and then loads the script.
async function viteImport<T>(failedStylesheets: string[], load: () => Promise<T>): Promise<T> {
  for (const file of failedStylesheets) {
    const event = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(event);
    if (!event.defaultPrevented) throw new Error(`Unable to preload CSS for ${file}`);
  }
  return load();
}

async function openPage(failedStylesheets: string[]): Promise<void> {
  const Page = lazy(() =>
    viteImport(failedStylesheets, async () => ({ default: () => <p>the page</p> })),
  );
  render(
    <ErrorBoundary>
      <Suspense fallback={null}>
        <Page />
      </Suspense>
    </ErrorBoundary>,
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

it("opens the page when all its files load", async () => {
  await openPage([]);
  expect(screen.getByText("the page")).toBeInTheDocument();
  expect(reloadMock).not.toHaveBeenCalled();
});

it.each([
  ["one stylesheet", ["Skeleton.css"]],
  ["several stylesheets", ["Skeleton.css", "ConfirmDialog.css", "Console.css"]],
])("shows the loading screen, not an unstyled page, when %s failed", async (_name, files) => {
  await openPage(files);
  expect(reloadMock).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("the page")).not.toBeInTheDocument();
  expect(screen.getByRole("status", { name: /loading/i })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(reportError).not.toHaveBeenCalled();

  // The reload never came: the button and one report.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(RELOAD_PENDING_MS);
  });
  expect(screen.getByRole("button", { name: /reload/i })).toBeInTheDocument();
  expect(reportError).toHaveBeenCalledTimes(1);
});
