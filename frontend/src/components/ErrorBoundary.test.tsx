import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const reportError = vi.hoisted(() => vi.fn());
vi.mock("../lib/sentry", () => ({ reportError }));
// Whether lib/preloadError has started its automatic reload of this page.
const preload = vi.hoisted(() => ({
  isReloadPending: vi.fn(() => false),
  RELOAD_PENDING_MS: 10_000,
}));
vi.mock("../lib/preloadError", () => preload);

import { ErrorBoundary } from "./ErrorBoundary";

function Boom(): ReactNode {
  throw new Error("kaboom");
}

const reloadMock = vi.fn();
// jsdom's window.location.reload is non-configurable, so mock the whole
// location object (the `location` property on window IS configurable).
const originalLocation = Object.getOwnPropertyDescriptor(window, "location");
let consoleError: ReturnType<typeof vi.spyOn>;

beforeAll(() => {
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { reload: reloadMock },
  });
});

afterAll(() => {
  if (originalLocation) Object.defineProperty(window, "location", originalLocation);
});

beforeEach(() => {
  reloadMock.mockClear();
  reportError.mockClear();
  preload.isReloadPending.mockReturnValue(false);
  // React logs a render error to console.error in addition to our
  // componentDidCatch; silence both so the test output stays clean.
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  consoleError.mockRestore();
  vi.useRealTimers();
});

function ownCrashLogs(): unknown[][] {
  const calls = consoleError.mock.calls as unknown[][];
  return calls.filter((call) => call[0] === "Unhandled render error:");
}

describe("ErrorBoundary", () => {
  it("renders its children when nothing throws", () => {
    render(
      <ErrorBoundary>
        <p>all good</p>
      </ErrorBoundary>,
    );
    expect(screen.getByText("all good")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a recoverable alert with a Reload CTA when a child throws", () => {
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /something went wrong/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /reload/i })).toBeInTheDocument();
    // Assert OUR specific log, not just that console.error fired — React itself
    // also logs caught render errors, so a bare toHaveBeenCalled() would pass
    // even if componentDidCatch's own logging were removed (false-green).
    expect(consoleError).toHaveBeenCalledWith(
      "Unhandled render error:",
      expect.any(Error),
      expect.anything(),
    );
  });

  it("sends the render crash to Sentry with its component stack", () => {
    reportError.mockClear();
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );
    expect(reportError).toHaveBeenCalledTimes(1);
    const [error, extra] = reportError.mock.calls[0]!;
    expect((error as Error).message).toBe("kaboom");
    expect(extra).toEqual({ componentStack: expect.stringContaining("Boom") });
  });

  // A page whose file failed to load is already being reloaded by
  // lib/preloadError. The render error that the same failure causes (a second
  // stylesheet, or a script that came back empty) must not flash the crash
  // screen or go to Sentry in the moment before the new page arrives.
  describe("while an automatic reload is under way", () => {
    it("keeps the loading screen up and reports nothing", () => {
      preload.isReloadPending.mockReturnValue(true);
      render(
        <ErrorBoundary>
          <Boom />
        </ErrorBoundary>,
      );
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByRole("status", { name: /loading/i })).toBeInTheDocument();
      expect(reportError).not.toHaveBeenCalled();
      expect(ownCrashLogs()).toHaveLength(0);
    });

    it("shows the Reload button and reports the crash if the reload never came", () => {
      vi.useFakeTimers();
      preload.isReloadPending.mockReturnValue(true);
      render(
        <ErrorBoundary>
          <Boom />
        </ErrorBoundary>,
      );
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      // The page is still here: the reload did not happen.
      preload.isReloadPending.mockReturnValue(false);
      act(() => {
        vi.advanceTimersByTime(preload.RELOAD_PENDING_MS);
      });
      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /reload/i })).toBeInTheDocument();
      expect(reportError).toHaveBeenCalledTimes(1);
      expect((reportError.mock.calls[0]![0] as Error).message).toBe("kaboom");
      expect(ownCrashLogs()).toHaveLength(1);
    });

    it("stops waiting when it is unmounted", () => {
      vi.useFakeTimers();
      preload.isReloadPending.mockReturnValue(true);
      const view = render(
        <ErrorBoundary>
          <Boom />
        </ErrorBoundary>,
      );
      view.unmount();
      act(() => {
        vi.advanceTimersByTime(preload.RELOAD_PENDING_MS);
      });
      expect(reportError).not.toHaveBeenCalled();
    });
  });

  it("hard-reloads the page when the Reload CTA is clicked", () => {
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );
    fireEvent.click(screen.getByRole("button", { name: /reload/i }));
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });
});
