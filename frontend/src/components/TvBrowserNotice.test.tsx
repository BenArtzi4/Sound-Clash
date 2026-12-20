import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIRE_TV_AGENT, setUserAgent } from "../test/userAgent";

const tele = vi.hoisted(() => ({ log: vi.fn() }));
vi.mock("../lib/telemetry", () => tele);

import { TvBrowserNotice } from "./TvBrowserNotice";

const DISMISS_KEY = "game:ABCDEF:tv-notice-dismissed";

function renderNotice(props: Parameters<typeof TvBrowserNotice>[0]) {
  return render(
    <MemoryRouter>
      <TvBrowserNotice {...props} />
    </MemoryRouter>,
  );
}

let restoreAgent: (() => void) | null = null;

beforeEach(() => {
  window.localStorage.clear();
  tele.log.mockClear();
});

afterEach(() => {
  restoreAgent?.();
  restoreAgent = null;
});

describe("TvBrowserNotice on a phone or computer", () => {
  it("renders nothing and logs nothing on the Host page", () => {
    const { container } = renderNotice({ page: "create" });
    expect(container).toBeEmptyDOMElement();
    expect(tele.log).not.toHaveBeenCalled();
  });

  it("renders nothing and logs nothing on the console", () => {
    const { container } = renderNotice({ page: "console", gameCode: "ABCDEF" });
    expect(container).toBeEmptyDOMElement();
    expect(tele.log).not.toHaveBeenCalled();
  });
});

describe("TvBrowserNotice on a TV browser", () => {
  beforeEach(() => {
    restoreAgent = setUserAgent(FIRE_TV_AGENT);
  });

  it("tells the host on the Host page to host from a phone or laptop", () => {
    renderNotice({ page: "create" });
    const notice = screen.getByTestId("tv-notice");
    expect(notice).toHaveTextContent(/looks like a TV browser/);
    expect(notice).toHaveTextContent(/few seconds to start/);
    expect(notice).toHaveTextContent(/host from your phone or laptop/);
    expect(notice).toHaveTextContent(/Display screen on this TV/);
    // No game yet: no Display link and nothing to dismiss.
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("logs host_tv_browser once with the page on the Host page", () => {
    const { rerender } = renderNotice({ page: "create" });
    rerender(
      <MemoryRouter>
        <TvBrowserNotice page="create" />
      </MemoryRouter>,
    );
    expect(tele.log).toHaveBeenCalledTimes(1);
    expect(tele.log).toHaveBeenCalledWith("info", "host_tv_browser", { page: "create" });
  });

  it("links the console notice to this game's Display screen", () => {
    renderNotice({ page: "console", gameCode: "ABCDEF" });
    const notice = screen.getByTestId("tv-notice");
    // The Backup host link opens a QR code plus Copy link: scan it with a
    // phone, or copy the link to a laptop.
    expect(notice).toHaveTextContent(
      "For a smoother game, open the Backup host link below and scan its QR code with your phone (or copy the link to a laptop), host from there, then open the Display screen on this TV.",
    );
    expect(screen.getByRole("link", { name: "Display screen" })).toHaveAttribute(
      "href",
      "/display/ABCDEF",
    );
  });

  it("logs host_tv_browser with the game code on the console", () => {
    renderNotice({ page: "console", gameCode: "ABCDEF" });
    expect(tele.log).toHaveBeenCalledTimes(1);
    expect(tele.log).toHaveBeenCalledWith("info", "host_tv_browser", {
      page: "console",
      game_code: "ABCDEF",
    });
  });

  it("hides on Got it and remembers it for this game", () => {
    const { unmount } = renderNotice({ page: "console", gameCode: "ABCDEF" });
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    expect(screen.queryByTestId("tv-notice")).toBeNull();
    expect(window.localStorage.getItem(DISMISS_KEY)).toBe("1");
    unmount();

    tele.log.mockClear();
    renderNotice({ page: "console", gameCode: "ABCDEF" });
    expect(screen.queryByTestId("tv-notice")).toBeNull();
    expect(tele.log).not.toHaveBeenCalled();
  });

  it("shows again for another game after a dismissal", () => {
    window.localStorage.setItem(DISMISS_KEY, "1");
    renderNotice({ page: "console", gameCode: "QWERTY" });
    expect(screen.getByTestId("tv-notice")).toBeInTheDocument();
  });

  it("still hides when localStorage throws", () => {
    const setItem = vi.spyOn(window.Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    try {
      renderNotice({ page: "console", gameCode: "ABCDEF" });
      fireEvent.click(screen.getByRole("button", { name: "Got it" }));
      expect(screen.queryByTestId("tv-notice")).toBeNull();
    } finally {
      setItem.mockRestore();
    }
  });
});
