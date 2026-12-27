import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef, type ComponentProps, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { YouTubePlayer, type YouTubePlayerHandle } from "./YouTubePlayer";

interface FakeYTPlayer {
  loadVideoById: ReturnType<typeof vi.fn>;
  cueVideoById: ReturnType<typeof vi.fn>;
  getVideoData: ReturnType<typeof vi.fn>;
  getVideoUrl: ReturnType<typeof vi.fn>;
  pauseVideo: ReturnType<typeof vi.fn>;
  playVideo: ReturnType<typeof vi.fn>;
  stopVideo: ReturnType<typeof vi.fn>;
  mute: ReturnType<typeof vi.fn>;
  unMute: ReturnType<typeof vi.fn>;
  seekTo: ReturnType<typeof vi.fn>;
  getCurrentTime: ReturnType<typeof vi.fn>;
  getDuration: ReturnType<typeof vi.fn>;
  getPlayerState: ReturnType<typeof vi.fn>;
  getVideoLoadedFraction: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
}

let lastPlayer: FakeYTPlayer | null = null;
let lastConfig: {
  events?: {
    onReady?: () => void;
    onError?: (event: { data: number }) => void;
    onStateChange?: (event: { data: number }) => void;
    onAutoplayBlocked?: () => void;
  };
} | null = null;

// `methodsAtReady`: like the real IFrame API, the constructed object has only
// `destroy` until the handshake; `pauseVideo`, `playVideo` and the rest are
// attached just before onReady fires.
function installFakeYT({ methodsAtReady = false }: { methodsAtReady?: boolean } = {}) {
  function FakePlayer(
    _el: HTMLElement,
    config: {
      events?: {
        onReady?: () => void;
        onError?: (event: { data: number }) => void;
        onStateChange?: (event: { data: number }) => void;
        onAutoplayBlocked?: () => void;
      };
    },
  ): FakeYTPlayer {
    const methods: FakeYTPlayer = {
      loadVideoById: vi.fn(),
      cueVideoById: vi.fn(),
      getVideoData: vi.fn(() => ({})),
      getVideoUrl: vi.fn(() => ""),
      pauseVideo: vi.fn(),
      playVideo: vi.fn(),
      stopVideo: vi.fn(),
      mute: vi.fn(),
      unMute: vi.fn(),
      seekTo: vi.fn(),
      getCurrentTime: vi.fn(() => 0),
      getDuration: vi.fn(() => 0),
      getPlayerState: vi.fn(() => 1),
      getVideoLoadedFraction: vi.fn(() => 0),
      destroy: vi.fn(),
    };
    let instance = methods;
    if (methodsAtReady) {
      instance = { destroy: methods.destroy } as unknown as FakeYTPlayer;
      const events = config.events ?? {};
      const onReady = events.onReady;
      config.events = {
        ...events,
        onReady: () => {
          Object.assign(instance, methods);
          onReady?.();
        },
      };
    }
    lastConfig = config;
    lastPlayer = instance;
    return instance;
  }
  const Player = vi.fn(FakePlayer);
  (window as unknown as { YT: { Player: unknown } }).YT = { Player };
  return Player;
}

beforeEach(() => {
  lastPlayer = null;
  lastConfig = null;
  delete (window as unknown as { YT?: unknown }).YT;
  delete (window as unknown as { onYouTubeIframeAPIReady?: unknown }).onYouTubeIframeAPIReady;
  document
    .querySelectorAll('script[src="https://www.youtube.com/iframe_api"]')
    .forEach((el) => el.remove());
});

// In jsdom the iframe never actually navigates, so the `load` event the
// production mount effect awaits before constructing the YT.Player has to
// be dispatched manually. In real browsers the iframe genuinely loads once
// at youtube-nocookie.com and emits `load` itself.
async function flushIframeLoad(container: HTMLElement): Promise<void> {
  const iframe = container.querySelector("iframe");
  if (!iframe) return;
  await act(async () => {
    iframe.dispatchEvent(new Event("load"));
  });
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("YouTubePlayer", () => {
  it("constructs a player when YT API is already available", async () => {
    installFakeYT();
    const { container } = render(<YouTubePlayer />);
    await flushIframeLoad(container);
    await waitFor(() => expect(lastPlayer).not.toBeNull());
  });

  it("forwards loadVideoById, play, pause, stop on the imperative handle", async () => {
    installFakeYT();
    const ref = createRef<YouTubePlayerHandle>();
    const { container } = render(<YouTubePlayer ref={ref} />);
    await flushIframeLoad(container);
    await waitFor(() => expect(lastPlayer).not.toBeNull());
    act(() => lastConfig?.events?.onReady?.());
    ref.current?.loadVideoById("abcdefghijk", 12);
    ref.current?.play();
    ref.current?.pause();
    ref.current?.stop();
    expect(lastPlayer?.loadVideoById).toHaveBeenCalledWith({
      videoId: "abcdefghijk",
      startSeconds: 12,
    });
    expect(lastPlayer?.playVideo).toHaveBeenCalled();
    expect(lastPlayer?.pauseVideo).toHaveBeenCalled();
    expect(lastPlayer?.stopVideo).toHaveBeenCalled();
  });

  it("resumeIfPaused resumes only when paused (state 2), never when playing or ended", async () => {
    installFakeYT();
    const ref = createRef<YouTubePlayerHandle>();
    const { container } = render(<YouTubePlayer ref={ref} noCover />);
    await flushIframeLoad(container);
    await waitFor(() => expect(lastPlayer).not.toBeNull());
    act(() => lastConfig?.events?.onReady?.());

    // Playing (1): no resume — nothing to do.
    lastPlayer?.getPlayerState.mockReturnValue(1);
    act(() => ref.current?.resumeIfPaused());
    expect(lastPlayer?.playVideo).not.toHaveBeenCalled();

    // Ended (0): no resume — a finished clip must not be replayed (spoiler).
    lastPlayer?.getPlayerState.mockReturnValue(0);
    act(() => ref.current?.resumeIfPaused());
    expect(lastPlayer?.playVideo).not.toHaveBeenCalled();

    // Paused (2): resume — the tab was backgrounded / phone locked.
    lastPlayer?.getPlayerState.mockReturnValue(2);
    act(() => ref.current?.resumeIfPaused());
    expect(lastPlayer?.playVideo).toHaveBeenCalledTimes(1);
  });

  it("calls onReady when the YT player fires onReady", async () => {
    installFakeYT();
    const onReady = vi.fn();
    const { container } = render(<YouTubePlayer onReady={onReady} />);
    await flushIframeLoad(container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    act(() => {
      lastConfig?.events?.onReady?.();
    });
    expect(onReady).toHaveBeenCalled();
  });

  it("renders an error message and invokes onError when YT fires onError", async () => {
    installFakeYT();
    const onError = vi.fn();
    const { findByRole, container } = render(<YouTubePlayer onError={onError} />);
    await flushIframeLoad(container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    act(() => {
      lastConfig?.events?.onError?.({ data: 150 });
    });
    const alert = await findByRole("alert");
    expect(alert.textContent).toContain("Video unavailable");
    expect(onError).toHaveBeenCalledWith(150, null);
  });

  it("keeps the overlay visible on error even when hideOverlay is true", async () => {
    installFakeYT();
    const { findByRole, container } = render(<YouTubePlayer hideOverlay />);
    await flushIframeLoad(container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    act(() => {
      lastConfig?.events?.onReady?.();
    });
    act(() => {
      lastConfig?.events?.onError?.({ data: 100 });
    });
    const alert = await findByRole("alert");
    expect(alert.className).not.toContain("coverHidden");
  });

  it("re-shows the cover and stops the video when the song ends", async () => {
    installFakeYT();
    const ref = createRef<YouTubePlayerHandle>();
    const { container } = render(<YouTubePlayer ref={ref} hideOverlay />);
    await flushIframeLoad(container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    // After ready the cover is hidden so the video is visible.
    act(() => {
      lastConfig?.events?.onReady?.();
    });
    let cover = container.querySelector('[class*="cover"]');
    expect(cover?.className).toContain("coverHidden");
    // Now the YT player fires ENDED (state code 0). The cover must come back
    // (so YouTube's endscreen can't be seen or clicked through to other songs)
    // and stopVideo must be called to halt playback.
    act(() => {
      lastConfig?.events?.onStateChange?.({ data: 0 });
    });
    cover = container.querySelector('[class*="cover"]');
    expect(cover?.className).not.toContain("coverHidden");
    expect(cover?.textContent).toMatch(/song ended/i);
    expect(lastPlayer?.stopVideo).toHaveBeenCalled();
  });

  it("hides the cover again when loadVideoById is called after a previous ENDED", async () => {
    installFakeYT();
    const ref = createRef<YouTubePlayerHandle>();
    const { container } = render(<YouTubePlayer ref={ref} hideOverlay />);
    await flushIframeLoad(container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    act(() => {
      lastConfig?.events?.onReady?.();
    });
    act(() => {
      lastConfig?.events?.onStateChange?.({ data: 0 });
    });
    expect(container.querySelector('[class*="cover"]')?.className).not.toContain("coverHidden");
    // Manager picks Next round -> loadVideoById on the imperative handle.
    act(() => {
      ref.current?.loadVideoById("xxxxxxxxxxx", 0);
    });
    expect(container.querySelector('[class*="cover"]')?.className).toContain("coverHidden");
  });

  it("non-ENDED state changes do not bring the cover back", async () => {
    installFakeYT();
    const { container } = render(<YouTubePlayer hideOverlay />);
    await flushIframeLoad(container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    act(() => {
      lastConfig?.events?.onReady?.();
    });
    // YT.PlayerState.PLAYING = 1, PAUSED = 2, BUFFERING = 3, CUED = 5.
    for (const code of [1, 2, 3, 5]) {
      act(() => {
        lastConfig?.events?.onStateChange?.({ data: code });
      });
    }
    expect(container.querySelector('[class*="cover"]')?.className).toContain("coverHidden");
    expect(lastPlayer?.stopVideo).not.toHaveBeenCalled();
  });

  it("loadVideoById clears a previous onError so the next song doesn't inherit 'Video unavailable'", async () => {
    installFakeYT();
    const ref = createRef<YouTubePlayerHandle>();
    const { container, findByRole, queryByRole } = render(<YouTubePlayer ref={ref} hideOverlay />);
    await flushIframeLoad(container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    act(() => {
      lastConfig?.events?.onReady?.();
    });
    // First song fails: YT fires onError -> cover shows the error.
    act(() => {
      lastConfig?.events?.onError?.({ data: 150 });
    });
    expect((await findByRole("alert")).textContent).toContain("Video unavailable");
    // Manager clicks Next round: loadVideoById must reset errorCode so the
    // next song's load doesn't keep the old error overlay on screen.
    act(() => {
      ref.current?.loadVideoById("xxxxxxxxxxx", 0);
    });
    expect(queryByRole("alert")).toBeNull();
  });

  it("noCover never shows the error, ended or loading labels", async () => {
    installFakeYT();
    const ref = createRef<YouTubePlayerHandle>();
    const { container, queryByRole, queryByText } = render(<YouTubePlayer ref={ref} noCover />);
    await flushIframeLoad(container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    // Even after all the events that would normally surface a cover, none
    // of the cover labels should render in noCover mode.
    act(() => {
      lastConfig?.events?.onReady?.();
    });
    act(() => {
      lastConfig?.events?.onError?.({ data: 150 });
    });
    act(() => {
      lastConfig?.events?.onStateChange?.({ data: 0 });
    });
    expect(queryByRole("alert")).toBeNull();
    expect(queryByText(/video unavailable/i)).toBeNull();
    expect(queryByText(/song ended/i)).toBeNull();
    expect(queryByText(/loading player/i)).toBeNull();
    // The iframe itself is still mounted and the imperative handle still works.
    expect(container.querySelector("iframe")).not.toBeNull();
  });

  it("noCover still invokes the onError callback so parents can react", async () => {
    installFakeYT();
    const onError = vi.fn();
    const { container } = render(<YouTubePlayer noCover onError={onError} />);
    await flushIframeLoad(container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    act(() => {
      lastConfig?.events?.onError?.({ data: 150 });
    });
    expect(onError).toHaveBeenCalledWith(150, null);
  });

  it("noCover covers the empty player with the idle label until a video loads", async () => {
    installFakeYT();
    const ref = createRef<YouTubePlayerHandle>();
    const { container, queryByText, rerender } = render(
      <YouTubePlayer ref={ref} noCover idleLabel="Loading player…" />,
    );
    await flushIframeLoad(container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    expect(queryByText("Loading player…")).not.toBeNull();
    rerender(<YouTubePlayer ref={ref} noCover idleLabel="Ready — press Start game" />);
    expect(queryByText("Ready — press Start game")).not.toBeNull();
    act(() => {
      ref.current?.loadVideoById("liveVIDEO01", 0);
    });
    expect(queryByText("Ready — press Start game")).toBeNull();
  });

  it("noCover leaves nothing but the iframe in the frame once a video loads", async () => {
    // YouTube's rules: no overlays, frames or other visual elements in front
    // of any part of the player. The idle panel covers only a player that has
    // never been given a video.
    installFakeYT();
    const ref = createRef<YouTubePlayerHandle>();
    const { container } = render(
      <YouTubePlayer ref={ref} noCover controls idleLabel="Ready — press Start game" />,
    );
    await flushIframeLoad(container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    const frame = screen.getByTestId("youtube-player");
    expect(Array.from(frame.children).map((el) => el.tagName)).toEqual(["IFRAME", "DIV"]);
    act(() => {
      ref.current?.loadVideoById("liveVIDEO01", 5);
    });
    expect(Array.from(frame.children).map((el) => el.tagName)).toEqual(["IFRAME"]);
  });

  it("noCover keeps the idle panel over an empty player that errors", async () => {
    // YouTube's empty embed sometimes shows its own "An error occurred"
    // screen (code 2) on the waiting screen; the panel must keep hiding it.
    installFakeYT();
    const onError = vi.fn();
    const { container, queryByText } = render(
      <YouTubePlayer noCover onError={onError} idleLabel="Ready — press Start game" />,
    );
    await flushIframeLoad(container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    act(() => {
      lastConfig?.events?.onError?.({ data: 2 });
    });
    expect(onError).toHaveBeenCalledWith(2, null);
    expect(queryByText("Ready — press Start game")).not.toBeNull();
  });

  it("reports the id of the video that failed (one load, then the next)", async () => {
    installFakeYT();
    const onError = vi.fn();
    const ref = createRef<YouTubePlayerHandle>();
    const { container } = render(<YouTubePlayer ref={ref} noCover onError={onError} />);
    await flushIframeLoad(container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    act(() => {
      ref.current?.loadVideoById("liveVIDEO01", 0);
    });
    act(() => {
      lastConfig?.events?.onError?.({ data: 150 });
    });
    expect(onError).toHaveBeenLastCalledWith(150, "liveVIDEO01");
    act(() => {
      ref.current?.loadVideoById("nextVIDEO01", 5);
    });
    act(() => {
      lastConfig?.events?.onError?.({ data: 101 });
    });
    expect(onError).toHaveBeenLastCalledWith(101, "nextVIDEO01");
  });

  it("uses a custom testId on the frame when provided", async () => {
    installFakeYT();
    const { container } = render(<YouTubePlayer noCover testId="custom-player" />);
    await flushIframeLoad(container);
    await waitFor(() => expect(lastPlayer).not.toBeNull());
    expect(container.querySelector('[data-testid="custom-player"] > iframe')).not.toBeNull();
    expect(container.querySelector('[data-testid="youtube-player"]')).toBeNull();
  });

  it("never mutes: loadVideoById loads the song audibly and arms onPlaying", async () => {
    installFakeYT();
    const onPlaying = vi.fn();
    const ref = createRef<YouTubePlayerHandle>();
    const { container } = render(<YouTubePlayer ref={ref} noCover onPlaying={onPlaying} />);
    await flushIframeLoad(container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    act(() => lastConfig?.events?.onReady?.());
    act(() => {
      ref.current?.loadVideoById("b", 7);
    });
    expect(lastPlayer?.unMute).toHaveBeenCalled();
    expect(lastPlayer?.mute).not.toHaveBeenCalled();
    expect(lastPlayer?.loadVideoById).toHaveBeenLastCalledWith({ videoId: "b", startSeconds: 7 });
    act(() => {
      lastConfig?.events?.onStateChange?.({ data: 1 });
    });
    expect(onPlaying).toHaveBeenCalledTimes(1);
    expect(onPlaying).toHaveBeenCalledWith("statechange");
  });

  it("initializes once after the iframe loads under StrictMode and destroys the player on unmount", async () => {
    const onReady = vi.fn();
    const { container, unmount } = render(
      <StrictMode>
        <YouTubePlayer onReady={onReady} />
      </StrictMode>,
    );
    await flushIframeLoad(container);
    const Player = installFakeYT();
    await act(async () => window.onYouTubeIframeAPIReady?.());
    expect(Player).toHaveBeenCalledTimes(1);

    const ready = lastConfig?.events?.onReady;
    act(() => ready?.());
    expect(onReady).toHaveBeenCalledTimes(1);
    unmount();
    expect(lastPlayer?.destroy).toHaveBeenCalledTimes(1);
    act(() => ready?.());
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("loads the iframe API script when YT is not yet on window", async () => {
    const { container } = render(<YouTubePlayer />);
    await waitFor(() =>
      expect(
        document.querySelector('script[src="https://www.youtube.com/iframe_api"]'),
      ).not.toBeNull(),
    );
    // Now simulate the script finishing: install YT and fire the global hook.
    await act(async () => {
      installFakeYT();
      const cb = (window as unknown as { onYouTubeIframeAPIReady?: () => void })
        .onYouTubeIframeAPIReady;
      cb?.();
    });
    await flushIframeLoad(container);
    await waitFor(() => expect(lastPlayer).not.toBeNull());
  });
});

// The real IFrame API attaches pauseVideo, playVideo and the other methods to
// the YT.Player object only at the handshake, just before onReady. A team can
// buzz in that window (say right after a host reload), and the console pauses
// the player on every buzz, so the handle must be safe to call before ready.
describe("YouTubePlayer before the player is ready", () => {
  async function constructed() {
    installFakeYT({ methodsAtReady: true });
    const ref = createRef<YouTubePlayerHandle>();
    const utils = render(<YouTubePlayer ref={ref} noCover controls />);
    await flushIframeLoad(utils.container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    const player = lastPlayer;
    if (!player) throw new Error("player not constructed");
    return { ref, player, ...utils };
  }

  it("lets every handle call through before onReady without throwing", async () => {
    const { ref, player } = await constructed();
    expect(player.pauseVideo).toBeUndefined();
    act(() => {
      ref.current?.pause();
      ref.current?.play();
      ref.current?.resumeIfPaused();
      ref.current?.stop();
      ref.current?.loadVideoById("abcdefghijk", 12, true);
    });
    expect(ref.current?.loadedFraction()).toBe(0);
  });

  it("calls the YouTube methods once the player is ready", async () => {
    const { ref, player } = await constructed();
    act(() => ref.current?.pause());
    act(() => lastConfig?.events?.onReady?.());
    expect(player.pauseVideo).not.toHaveBeenCalled();
    act(() => ref.current?.pause());
    expect(player.pauseVideo).toHaveBeenCalledTimes(1);
  });

  it("destroys a player that never became ready on unmount", async () => {
    const { player, unmount } = await constructed();
    unmount();
    expect(player.destroy).toHaveBeenCalledTimes(1);
  });
});

// Song-stall work (2026-10-15, single player 2026-10-31). When YouTube fails to
// load a video it often sends no onError at all: the player just sits there,
// BUFFERING or UNSTARTED, with nothing loaded. The player issues such a load
// once more (onStartStall, judged by bytes, never by state) and reports early
// pauses (onEarlyPause). All timing below runs on fake timers, which fake Date too.
describe("YouTubePlayer load health", () => {
  let visibility: "visible" | "hidden" = "visible";
  function setVisibility(v: "visible" | "hidden") {
    visibility = v;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  }

  beforeEach(() => {
    visibility = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    // Drop the own-property stub so jsdom's own getter is back for later files.
    Reflect.deleteProperty(document, "visibilityState");
  });

  async function mount(props: Partial<ComponentProps<typeof YouTubePlayer>> = {}) {
    installFakeYT();
    const ref = createRef<YouTubePlayerHandle>();
    const utils = render(<YouTubePlayer ref={ref} noCover {...props} />);
    await flushIframeLoad(utils.container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    act(() => {
      lastConfig?.events?.onReady?.();
    });
    vi.useFakeTimers();
    const player = lastPlayer;
    if (!player) throw new Error("player not constructed");
    return { ref, player, ...utils };
  }
  const state = (data: number) =>
    act(() => {
      lastPlayer?.getPlayerState.mockReturnValue(data);
      lastConfig?.events?.onStateChange?.({ data });
    });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  describe("onStartStall", () => {
    it("issues a load that has loaded nothing after 10 s once more, then only reports", async () => {
      const onStartStall = vi.fn();
      const { ref, player } = await mount({ onStartStall });
      player.getPlayerState.mockReturnValue(-1);
      player.getVideoLoadedFraction.mockReturnValue(0);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 90));
      await advance(9999);
      expect(onStartStall).not.toHaveBeenCalled();
      expect(player.loadVideoById).toHaveBeenCalledTimes(1);
      await advance(1);
      expect(onStartStall).toHaveBeenCalledTimes(1);
      expect(onStartStall).toHaveBeenCalledWith({
        state: -1,
        loadedFraction: 0,
        retried: true,
        videoId: "liveVIDEO01",
        aheadSeconds: 0,
        nudges: 0,
      });
      // The same song again, from the round's start point, audibly.
      expect(player.loadVideoById).toHaveBeenCalledTimes(2);
      expect(player.loadVideoById).toHaveBeenLastCalledWith({
        videoId: "liveVIDEO01",
        startSeconds: 90,
      });
      expect(player.unMute).toHaveBeenCalledTimes(2);
      expect(player.mute).not.toHaveBeenCalled();
      // The retry stalls too: reported once, never issued a third time.
      await advance(10_000);
      expect(onStartStall).toHaveBeenCalledTimes(2);
      expect(onStartStall).toHaveBeenLastCalledWith({
        state: -1,
        loadedFraction: 0,
        retried: false,
        videoId: "liveVIDEO01",
        aheadSeconds: 0,
        nudges: 0,
      });
      await advance(30_000);
      expect(onStartStall).toHaveBeenCalledTimes(2);
      expect(player.loadVideoById).toHaveBeenCalledTimes(2);
    });

    it("keeps watching a new song after an unidentified stale PLAYING event", async () => {
      const onStartStall = vi.fn();
      const { ref, player } = await mount({ onStartStall });
      act(() => ref.current?.loadVideoById("liveVIDEO01", 30));
      state(1);
      act(() => ref.current?.loadVideoById("liveVIDEO02", 45));
      player.getPlayerState.mockReturnValue(-1);
      act(() => lastConfig?.events?.onStateChange?.({ data: 1 }));
      await advance(10_000);
      expect(onStartStall).toHaveBeenCalledWith(
        expect.objectContaining({ videoId: "liveVIDEO02" }),
      );
    });

    it("tells the parent which recovery button the host tapped", async () => {
      const onRecoveryTap = vi.fn();
      const { ref, player } = await mount({ controls: true, onRecoveryTap });
      player.getPlayerState.mockReturnValue(-1);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 63));
      await advance(10_000);
      fireEvent.click(screen.getByRole("button", { name: "Play from start" }));
      expect(onRecoveryTap).toHaveBeenCalledExactlyOnceWith("from-start");

      act(() => ref.current?.loadVideoById("liveVIDEO02", 20));
      act(() => ref.current?.pause());
      fireEvent.click(screen.getByRole("button", { name: "Play song" }));
      expect(onRecoveryTap).toHaveBeenLastCalledWith("blocked");
    });

    it("reads the loaded fraction of the current load, 0 before any", async () => {
      const { ref, player } = await mount();
      player.getVideoLoadedFraction.mockReturnValue(0.4);
      expect(ref.current?.loadedFraction()).toBe(0);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 10));
      expect(ref.current?.loadedFraction()).toBe(0.4);
      player.getVideoLoadedFraction.mockImplementation(() => {
        throw new Error("player gone");
      });
      expect(ref.current?.loadedFraction()).toBe(0);
    });

    it("lets the host play the same song from zero after a no-media cue stall", async () => {
      const { ref, player, rerender } = await mount({ controls: true });
      player.getPlayerState.mockReturnValue(-1);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 63));
      expect(screen.queryByRole("button", { name: "Play from start" })).toBeNull();
      await advance(10_000);
      const recover = screen.getByRole("button", { name: "Play from start" });
      expect(recover).toBeEnabled();
      expect(player.loadVideoById.mock.calls).toEqual([
        [{ videoId: "liveVIDEO01", startSeconds: 63 }],
        [{ videoId: "liveVIDEO01", startSeconds: 63 }],
      ]);

      rerender(<YouTubePlayer ref={ref} noCover controls holdPlayback />);
      act(() => ref.current?.pause());
      expect(recover).toBeDisabled();
      fireEvent.click(recover);
      await advance(10_000);
      expect(player.loadVideoById).toHaveBeenCalledTimes(2);

      rerender(<YouTubePlayer ref={ref} noCover controls />);
      fireEvent.click(recover);
      expect(player.loadVideoById).toHaveBeenLastCalledWith({
        videoId: "liveVIDEO01",
        startSeconds: 0,
      });
      expect(player.unMute).toHaveBeenCalledTimes(3);
      state(1);
      expect(recover).toHaveAccessibleName("Pause the song");
      expect(screen.getByRole("button", { name: "Forward 10 seconds" })).toBeEnabled();

      act(() => ref.current?.loadVideoById("liveVIDEO02", 95));
      expect(player.loadVideoById).toHaveBeenLastCalledWith({
        videoId: "liveVIDEO02",
        startSeconds: 95,
      });
      expect(screen.queryByRole("button", { name: "Play from start" })).toBeNull();
    });

    it("offers Retry playback after a stalled load and lets the host retry at the cue", async () => {
      const { ref, player } = await mount({ controls: true });
      player.getPlayerState.mockReturnValue(3);
      player.getVideoLoadedFraction.mockReturnValue(0.3);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 45));
      await advance(10_000);

      const retry = screen.getByRole("button", { name: "Retry playback" });
      expect(retry).toBeEnabled();
      expect(player.loadVideoById).toHaveBeenCalledTimes(1);
      fireEvent.click(retry);
      expect(retry).toBeDisabled();
      expect(player.loadVideoById).toHaveBeenLastCalledWith({
        videoId: "liveVIDEO01",
        startSeconds: 45,
      });
      await advance(10_000);
      expect(screen.getByRole("button", { name: "Retry playback" })).toBeEnabled();
      fireEvent.click(retry);
      state(1);
      expect(retry).toHaveAccessibleName("Pause the song");
    });

    it("never reloads a load that has bytes, however slow: it only reports it", async () => {
      const onStartStall = vi.fn();
      const { ref, player } = await mount({ onStartStall });
      player.getPlayerState.mockReturnValue(3);
      player.getVideoLoadedFraction.mockReturnValue(0.3);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      await advance(10_000);
      expect(onStartStall).toHaveBeenCalledWith({
        state: 3,
        loadedFraction: 0.3,
        retried: false,
        videoId: "liveVIDEO01",
        aheadSeconds: 0,
        nudges: 0,
      });
      await advance(30_000);
      expect(onStartStall).toHaveBeenCalledTimes(1);
      expect(player.loadVideoById).toHaveBeenCalledTimes(1);
    });

    it("a retried load that starts counts as the song's one start", async () => {
      const onStartStall = vi.fn();
      const onPlaying = vi.fn();
      const { ref, player } = await mount({ onStartStall, onPlaying });
      player.getPlayerState.mockReturnValue(-1);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      await advance(10_000);
      expect(player.loadVideoById).toHaveBeenCalledTimes(2);
      await advance(2000);
      state(1);
      expect(onPlaying).toHaveBeenCalledTimes(1);
      await advance(30_000);
      expect(onStartStall).toHaveBeenCalledTimes(1);
    });

    it("gives each new song its own retry", async () => {
      const onStartStall = vi.fn();
      const { ref, player } = await mount({ onStartStall });
      player.getPlayerState.mockReturnValue(-1);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      await advance(10_000);
      act(() => ref.current?.loadVideoById("liveVIDEO02", 4));
      await advance(10_000);
      expect(onStartStall).toHaveBeenLastCalledWith({
        state: -1,
        loadedFraction: 0,
        retried: true,
        videoId: "liveVIDEO02",
        aheadSeconds: 0,
        nudges: 0,
      });
      expect(player.loadVideoById).toHaveBeenLastCalledWith({
        videoId: "liveVIDEO02",
        startSeconds: 4,
      });
      expect(player.loadVideoById).toHaveBeenCalledTimes(4);
    });

    it("stays quiet once the song reaches PLAYING", async () => {
      const onStartStall = vi.fn();
      const { ref, player } = await mount({ onStartStall });
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      await advance(8600); // the slowest real start seen in prod Tempo
      state(1);
      await advance(10_000);
      expect(onStartStall).not.toHaveBeenCalled();
      expect(player.loadVideoById).toHaveBeenCalledTimes(1);
    });

    it("measures from the latest load only", async () => {
      const onStartStall = vi.fn();
      const { ref, player } = await mount({ onStartStall });
      player.getPlayerState.mockReturnValue(-1);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      await advance(6000);
      act(() => ref.current?.loadVideoById("liveVIDEO02", 0));
      await advance(6000);
      expect(onStartStall).not.toHaveBeenCalled();
      await advance(4000);
      expect(onStartStall).toHaveBeenCalledTimes(1);
    });

    it("never fires after the player is stopped", async () => {
      const onStartStall = vi.fn();
      const { ref, player } = await mount({ onStartStall });
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      await advance(3000);
      act(() => ref.current?.stop());
      await advance(30_000);
      expect(onStartStall).not.toHaveBeenCalled();
      expect(player.loadVideoById).toHaveBeenCalledTimes(1);
    });

    it("stays quiet when the app paused the song before it started (a buzz)", async () => {
      const onStartStall = vi.fn();
      const { ref, player } = await mount({ onStartStall });
      player.getPlayerState.mockReturnValue(3);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      await advance(3000);
      act(() => ref.current?.pause());
      await advance(30_000);
      expect(onStartStall).not.toHaveBeenCalled();
      expect(player.loadVideoById).toHaveBeenCalledTimes(1);
    });

    it("never fires after unmount", async () => {
      const onStartStall = vi.fn();
      const { ref, unmount } = await mount({ onStartStall });
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      unmount();
      await advance(10_000);
      expect(onStartStall).not.toHaveBeenCalled();
    });

    it("stays quiet, and reloads nothing, when the page was hidden at any point of the wait", async () => {
      const onStartStall = vi.fn();
      const { ref, player } = await mount({ onStartStall });
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      await advance(2000);
      setVisibility("hidden");
      await advance(1000);
      setVisibility("visible");
      await advance(7000);
      expect(onStartStall).not.toHaveBeenCalled();
      expect(player.loadVideoById).toHaveBeenCalledTimes(1);
    });
  });

  // iOS 27.3: a load at a start point above 0:00 often sits in BUFFERING with
  // seconds of media loaded and never plays. The player nudges it: first a
  // play alone, then (on a player that has played before) a pause and a play.
  describe("a start stuck with media loaded", () => {
    // 20 s of media ahead of the start point of a 200 s video, never PLAYING.
    function stuck(player: FakeYTPlayer, start = 40, ahead = 20) {
      player.getPlayerState.mockReturnValue(3);
      player.getDuration.mockReturnValue(200);
      player.getCurrentTime.mockReturnValue(start);
      player.getVideoLoadedFraction.mockReturnValue((start + ahead) / 200);
    }
    // A player that has already played one song on this page.
    async function mountPlayed(props: Partial<ComponentProps<typeof YouTubePlayer>> = {}) {
      const mounted = await mount(props);
      act(() => mounted.ref.current?.loadVideoById("warmVIDEO01", 0));
      state(1);
      const { player } = mounted;
      player.pauseVideo.mockClear();
      player.playVideo.mockClear();
      player.loadVideoById.mockClear();
      return mounted;
    }

    it("first plays, with no pause and no reload, a load that sits in BUFFERING with media ahead", async () => {
      const onStartNudge = vi.fn();
      const { ref, player } = await mount({ onStartNudge });
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(2999);
      expect(player.playVideo).not.toHaveBeenCalled();
      await advance(1);
      expect(player.playVideo).toHaveBeenCalledTimes(1);
      expect(player.pauseVideo).not.toHaveBeenCalled();
      expect(player.loadVideoById).toHaveBeenCalledTimes(1);
      expect(onStartNudge).toHaveBeenCalledExactlyOnceWith({
        phase: "nudge",
        step: "play",
        attempt: 1,
        trigger: "auto",
        msAfterLoad: 3000,
        aheadSeconds: 20,
        state: 3,
        videoId: "liveVIDEO01",
      });
    });

    it("then pauses and plays, 1.5 s later, on a player that has played before", async () => {
      const onStartNudge = vi.fn();
      const { ref, player } = await mountPlayed({ onStartNudge });
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(4499);
      expect(player.pauseVideo).not.toHaveBeenCalled();
      await advance(1);
      expect(player.pauseVideo).toHaveBeenCalledTimes(1);
      expect(player.playVideo).toHaveBeenCalledTimes(1);
      await advance(250);
      expect(player.playVideo).toHaveBeenCalledTimes(2);
      expect(player.loadVideoById).toHaveBeenCalledTimes(1);
      expect(onStartNudge).toHaveBeenLastCalledWith({
        phase: "nudge",
        step: "pause_play",
        attempt: 2,
        trigger: "auto",
        msAfterLoad: 4500,
        aheadSeconds: 20,
        state: 3,
        videoId: "liveVIDEO01",
      });
    });

    it("leaves the pause to the host's tap on a player that has never played", async () => {
      const onStartStall = vi.fn();
      const { ref, player } = await mount({ controls: true, onStartStall });
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(10_000);
      expect(player.playVideo).toHaveBeenCalledTimes(1);
      expect(player.pauseVideo).not.toHaveBeenCalled();
      expect(onStartStall).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ nudges: 1, retried: false }),
      );
      expect(screen.getByRole("button", { name: "Retry playback" })).toBeEnabled();
    });

    // The first media response of a healthy load holds 17-20 s, and the load
    // plays right after: media ahead proves a stuck start only once it has
    // been there for 1.5 s with no start.
    it("waits until the media has been ahead for 1.5 s with no start", async () => {
      const { ref, player } = await mount();
      player.getPlayerState.mockReturnValue(3);
      player.getDuration.mockReturnValue(200);
      player.getCurrentTime.mockReturnValue(40);
      player.getVideoLoadedFraction.mockReturnValue(0);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(2900);
      stuck(player); // the media lands now
      await advance(1599);
      expect(player.playVideo).not.toHaveBeenCalled();
      await advance(1); // 4.5 s: ahead since the 3.0 s check
      expect(player.playVideo).toHaveBeenCalledTimes(1);
    });

    it("never nudges a slow but healthy load that plays right after its media arrives", async () => {
      const onStartNudge = vi.fn();
      const { ref, player } = await mountPlayed({ onStartNudge });
      player.getPlayerState.mockReturnValue(3);
      player.getDuration.mockReturnValue(200);
      player.getCurrentTime.mockReturnValue(40);
      player.getVideoLoadedFraction.mockReturnValue(0);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(6900);
      stuck(player); // 20 s of media in one response, 6.9 s after the load
      await advance(700);
      state(1);
      await advance(20_000);
      expect(onStartNudge).not.toHaveBeenCalled();
      expect(player.playVideo).not.toHaveBeenCalled();
      expect(player.pauseVideo).not.toHaveBeenCalled();
    });

    it("starts the 1.5 s again when the media ahead drops away in between", async () => {
      const { ref, player } = await mount();
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(2400);
      player.getVideoLoadedFraction.mockReturnValue(0.2); // nothing ahead of 40 s
      await advance(600); // the 2.5 s and 3.0 s checks see none
      stuck(player);
      await advance(1900);
      expect(player.playVideo).not.toHaveBeenCalled();
      await advance(100); // 5.0 s: ahead since the 3.5 s check
      expect(player.playVideo).toHaveBeenCalledTimes(1);
    });

    it("counts 3 s of media ahead as held, and 2.9 s as the network", async () => {
      const { ref, player } = await mount();
      stuck(player, 40, 2.9);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(9999);
      expect(player.playVideo).not.toHaveBeenCalled();

      stuck(player, 40, 3);
      act(() => ref.current?.loadVideoById("liveVIDEO02", 40));
      await advance(3000);
      expect(player.playVideo).toHaveBeenCalledTimes(1);
    });

    it("measures the media from the start point when the player still reports time 0", async () => {
      const { ref, player } = await mount();
      stuck(player, 40, 2); // loaded up to 42 s
      player.getCurrentTime.mockReturnValue(0);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(9999);
      expect(player.playVideo).not.toHaveBeenCalled();
    });

    it("nudges an UNSTARTED load with media ahead, but not a paused or a cued one", async () => {
      const { ref, player } = await mount();
      stuck(player);
      player.getPlayerState.mockReturnValue(-1);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(3000);
      expect(player.playVideo).toHaveBeenCalledTimes(1);

      for (const [id, code] of [
        ["liveVIDEO02", 2],
        ["liveVIDEO03", 5],
      ] as const) {
        player.getPlayerState.mockReturnValue(code);
        act(() => ref.current?.loadVideoById(id, 40));
        await advance(9999);
      }
      expect(player.playVideo).toHaveBeenCalledTimes(1);
      expect(player.pauseVideo).not.toHaveBeenCalled();
    });

    it("ignores media that belongs to the video the player had before", async () => {
      const { ref, player } = await mount();
      stuck(player);
      player.getVideoData.mockReturnValue({ video_id: "otherVIDEO99" });
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(9999);
      expect(player.playVideo).not.toHaveBeenCalled();
      expect(player.pauseVideo).not.toHaveBeenCalled();
    });

    it("reports the start that follows a nudge within 2 s, found by the event or by the poll", async () => {
      const onStartNudge = vi.fn();
      const onPlaying = vi.fn();
      const { ref, player } = await mount({ onStartNudge, onPlaying });
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(3400);
      state(1);
      expect(onPlaying).toHaveBeenCalledTimes(1);
      expect(onStartNudge).toHaveBeenLastCalledWith({
        phase: "recovered",
        step: "play",
        attempt: 1,
        trigger: "auto",
        msAfterLoad: 3400,
        msAfterNudge: 400,
        videoId: "liveVIDEO01",
      });
      await advance(20_000);
      expect(onStartNudge).toHaveBeenCalledTimes(2);
      expect(player.playVideo).toHaveBeenCalledTimes(1);

      // A nudge after the 6 s PLAYING poll ran out starts the poll again.
      onStartNudge.mockClear();
      onPlaying.mockClear();
      player.getPlayerState.mockReturnValue(3);
      player.getVideoLoadedFraction.mockReturnValue(0);
      act(() => ref.current?.loadVideoById("liveVIDEO02", 40));
      await advance(5000);
      stuck(player); // held from the 5.5 s check: nudged at 7.0 s
      await advance(2000);
      expect(onStartNudge).toHaveBeenCalledTimes(1);
      player.getPlayerState.mockReturnValue(1); // no event: only the poll can see it
      await advance(250);
      expect(onPlaying).toHaveBeenCalledExactlyOnceWith("poll");
      expect(onStartNudge).toHaveBeenLastCalledWith(
        expect.objectContaining({ phase: "recovered", step: "play", msAfterNudge: 250 }),
      );
    });

    it("does not call a start its own when it comes more than 2 s after the nudge", async () => {
      const onStartNudge = vi.fn();
      const { ref, player } = await mount({ onStartNudge });
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(6000); // nudged at 3.0 s, never played before: no second nudge
      state(1);
      expect(onStartNudge).toHaveBeenCalledTimes(1);
      expect(onStartNudge).toHaveBeenCalledWith(expect.objectContaining({ phase: "nudge" }));
    });

    it("does not call a start its own when it comes before the play of a pause and play went out", async () => {
      const onStartNudge = vi.fn();
      const { ref, player } = await mountPlayed({ onStartNudge });
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(4500); // the pause; its play goes out at 4.75 s
      expect(player.pauseVideo).toHaveBeenCalledTimes(1);
      await advance(100);
      state(1); // it started by itself
      await advance(2000);
      expect(player.playVideo).toHaveBeenCalledTimes(2);
      expect(onStartNudge).toHaveBeenCalledTimes(2);
      expect(onStartNudge).not.toHaveBeenCalledWith(
        expect.objectContaining({ phase: "recovered" }),
      );
    });

    it("does not call a start after a buzz its own", async () => {
      const onStartNudge = vi.fn();
      const { ref, player } = await mount({ onStartNudge });
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(3000);
      act(() => ref.current?.pause()); // a buzz
      await advance(500);
      act(() => ref.current?.play()); // Continue round
      state(1);
      expect(onStartNudge).toHaveBeenCalledTimes(1);
    });

    it("leaves a slow load alone: little media ahead of the playhead is the network", async () => {
      const onStartNudge = vi.fn();
      const onStartStall = vi.fn();
      const { ref, player } = await mountPlayed({ onStartNudge, onStartStall });
      stuck(player, 40, 2);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(10_000);
      expect(onStartNudge).not.toHaveBeenCalled();
      expect(player.pauseVideo).not.toHaveBeenCalled();
      expect(player.playVideo).not.toHaveBeenCalled();
      expect(onStartStall).toHaveBeenCalledExactlyOnceWith({
        state: 3,
        loadedFraction: 0.21,
        retried: false,
        videoId: "liveVIDEO01",
        aheadSeconds: 2,
        nudges: 0,
      });
    });

    it("never nudges a load with nothing loaded: that one is loaded again at 10 s", async () => {
      const onStartNudge = vi.fn();
      const { ref, player } = await mountPlayed({ onStartNudge });
      player.getPlayerState.mockReturnValue(3);
      player.getDuration.mockReturnValue(200);
      player.getVideoLoadedFraction.mockReturnValue(0);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(10_000);
      expect(onStartNudge).not.toHaveBeenCalled();
      expect(player.pauseVideo).not.toHaveBeenCalled();
      expect(player.playVideo).not.toHaveBeenCalled();
      expect(player.loadVideoById).toHaveBeenCalledTimes(2);
    });

    it("nudges twice at most, offers Retry playback 2.5 s after the first, and reports both at 10 s", async () => {
      const onStartNudge = vi.fn();
      const onStartStall = vi.fn();
      const { ref, player } = await mountPlayed({ controls: true, onStartNudge, onStartStall });
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(5499);
      expect(screen.queryByRole("button", { name: "Retry playback" })).toBeNull();
      await advance(1);
      expect(screen.getByRole("button", { name: "Retry playback" })).toBeEnabled();
      await advance(4500);
      expect(onStartNudge).toHaveBeenCalledTimes(2);
      expect(player.playVideo).toHaveBeenCalledTimes(2);
      expect(player.pauseVideo).toHaveBeenCalledTimes(1);
      expect(onStartStall).toHaveBeenCalledExactlyOnceWith({
        state: 3,
        loadedFraction: 0.3,
        retried: false,
        videoId: "liveVIDEO01",
        aheadSeconds: 20,
        nudges: 2,
      });
      expect(player.loadVideoById).toHaveBeenCalledTimes(1);
      await advance(30_000);
      expect(player.playVideo).toHaveBeenCalledTimes(2);
      expect(player.pauseVideo).toHaveBeenCalledTimes(1);
    });

    // A PLAYING event can already be on its way when the pause goes out. The
    // play must follow all the same, or the song that has just started stays
    // paused, and our own pause must not read as the host's.
    it("sends the play of a pause and play even when the song started by itself in between", async () => {
      const onEarlyPause = vi.fn();
      const { ref, player } = await mountPlayed({ controls: true, onEarlyPause });
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(4500);
      expect(player.pauseVideo).toHaveBeenCalledTimes(1);
      state(1); // the start that was already on its way
      state(2); // our pause takes
      expect(screen.getByRole("button", { name: "Pause the song" })).toBeEnabled();
      await advance(250);
      expect(player.playVideo).toHaveBeenCalledTimes(2);
      state(1);
      await advance(5000);
      expect(onEarlyPause).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Pause the song" })).toBeEnabled();

      // A pause after that is the host's again.
      state(2);
      expect(screen.getByRole("button", { name: "Play the song" })).toBeEnabled();
    });

    it("shows the song as paused when our pause took and our play did not", async () => {
      const { ref, player } = await mountPlayed({ controls: true });
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(4500);
      state(1); // it started by itself
      state(2); // our pause takes, and the play 250 ms later is refused
      await advance(1199);
      expect(screen.getByRole("button", { name: "Pause the song" })).toBeEnabled();
      await advance(1);
      const play = screen.getByRole("button", { name: "Play the song" });
      expect(play).toBeEnabled();
      fireEvent.click(play);
      expect(player.playVideo).toHaveBeenCalledTimes(3);
    });

    it("offers Retry playback, and nudges no more, when a pause left a song that never started paused", async () => {
      const { ref, player } = await mountPlayed({ controls: true });
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(4750);
      player.getPlayerState.mockReturnValue(2); // the pause took, the play did not
      await advance(750);
      expect(screen.getByRole("button", { name: "Retry playback" })).toBeEnabled();
      await advance(4500);
      expect(player.pauseVideo).toHaveBeenCalledTimes(1);
      expect(player.playVideo).toHaveBeenCalledTimes(2);
    });

    it("Retry playback on a stuck load pauses and plays inside the tap; if that fails the button is back in 2.5 s and loads the song again", async () => {
      const onStartNudge = vi.fn();
      const onRecoveryTap = vi.fn();
      const { ref, player } = await mount({ controls: true, onStartNudge, onRecoveryTap });
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(10_000);
      expect(player.playVideo).toHaveBeenCalledTimes(1);
      expect(player.pauseVideo).not.toHaveBeenCalled();

      const retry = screen.getByRole("button", { name: "Retry playback" });
      fireEvent.click(retry);
      expect(onRecoveryTap).toHaveBeenCalledExactlyOnceWith("stalled");
      expect(player.pauseVideo).toHaveBeenCalledTimes(1);
      expect(player.playVideo).toHaveBeenCalledTimes(2);
      expect(player.loadVideoById).toHaveBeenCalledTimes(1);
      expect(onStartNudge).toHaveBeenLastCalledWith(
        expect.objectContaining({ phase: "nudge", step: "pause_play", attempt: 2, trigger: "tap" }),
      );
      expect(retry).toBeDisabled();

      await advance(2499);
      expect(retry).toBeDisabled();
      await advance(1);
      fireEvent.click(screen.getByRole("button", { name: "Retry playback" }));
      expect(player.loadVideoById).toHaveBeenCalledTimes(2);
      expect(player.loadVideoById).toHaveBeenLastCalledWith({
        videoId: "liveVIDEO01",
        startSeconds: 40,
      });
      expect(player.pauseVideo).toHaveBeenCalledTimes(1);
    });

    it("Retry playback also starts a song that our own pause left paused", async () => {
      const { ref, player } = await mountPlayed({ controls: true });
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(4750);
      player.getPlayerState.mockReturnValue(2);
      await advance(5250);
      fireEvent.click(screen.getByRole("button", { name: "Retry playback" }));
      expect(player.playVideo).toHaveBeenCalledTimes(3);
      expect(player.loadVideoById).toHaveBeenCalledTimes(1);
      state(1);
      expect(screen.getByRole("button", { name: "Pause the song" })).toBeEnabled();
    });

    it("Play song after a buzz on a stuck start plays what is loaded, with no reload", async () => {
      const { ref, player } = await mount({ controls: true });
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(1000);
      act(() => ref.current?.pause()); // a buzz, before the song ever played
      player.getPlayerState.mockReturnValue(2);
      fireEvent.click(screen.getByRole("button", { name: "Play song" }));
      expect(player.playVideo).toHaveBeenCalledTimes(1);
      expect(player.loadVideoById).toHaveBeenCalledTimes(1);
    });

    it("Play song after blocked autoplay plays what is loaded inside the tap, and the next tap loads the song again", async () => {
      const { ref, player } = await mount({ controls: true });
      stuck(player);
      player.getPlayerState.mockReturnValue(-1);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      act(() => lastConfig?.events?.onAutoplayBlocked?.());
      fireEvent.click(screen.getByRole("button", { name: "Play song" }));
      expect(player.pauseVideo).toHaveBeenCalledTimes(1);
      expect(player.playVideo).toHaveBeenCalledTimes(1);
      expect(player.loadVideoById).toHaveBeenCalledTimes(1);
      await advance(2500); // the browser still refused
      fireEvent.click(screen.getByRole("button", { name: "Retry playback" }));
      expect(player.loadVideoById).toHaveBeenCalledTimes(2);
    });

    it("Play song loads the song again when the player cannot say how much media is loaded", async () => {
      const { ref, player } = await mount({ controls: true });
      stuck(player);
      player.getDuration.mockImplementation(() => {
        throw new TypeError("player.getDuration is not a function");
      });
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      act(() => ref.current?.pause());
      fireEvent.click(screen.getByRole("button", { name: "Play song" }));
      expect(player.loadVideoById).toHaveBeenCalledTimes(2);
      expect(player.pauseVideo).toHaveBeenCalledTimes(1); // the buzz, not the tap
    });

    it("loads the song again on Retry playback after a YouTube error, whatever is loaded", async () => {
      const { ref, player } = await mount({ controls: true });
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      act(() => lastConfig?.events?.onError?.({ data: 5 }));
      fireEvent.click(screen.getByRole("button", { name: "Retry playback" }));
      expect(player.loadVideoById).toHaveBeenCalledTimes(2);
      expect(player.pauseVideo).not.toHaveBeenCalled();
    });

    it.each([100, 101, 150])(
      "says Unavailable here, with nothing to tap, when YouTube refuses the video (%i)",
      async (code) => {
        const onRecoveryTap = vi.fn();
        const { ref, player } = await mount({ controls: true, onRecoveryTap });
        stuck(player);
        act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
        act(() => lastConfig?.events?.onError?.({ data: code }));
        expect(screen.queryByRole("button", { name: "Retry playback" })).toBeNull();
        const button = screen.getByRole("button", { name: "Unavailable here" });
        expect(button).toBeDisabled();
        fireEvent.click(button);
        // A buzz and Continue round, and the start watch's time, change nothing.
        act(() => ref.current?.pause());
        act(() => ref.current?.play());
        await advance(12_000);
        expect(screen.getByRole("button", { name: "Unavailable here" })).toBeDisabled();
        expect(player.loadVideoById).toHaveBeenCalledTimes(1);
        expect(onRecoveryTap).not.toHaveBeenCalled();

        // The next song has its normal button.
        act(() => ref.current?.loadVideoById("liveVIDEO02", 0));
        expect(screen.queryByRole("button", { name: "Unavailable here" })).toBeNull();
        state(1);
        expect(screen.getByRole("button", { name: "Pause the song" })).toBeEnabled();
      },
    );

    it("Play from start loads the song at 0:00, whatever is loaded by then", async () => {
      const { ref, player } = await mount({ controls: true });
      player.getPlayerState.mockReturnValue(-1);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 63));
      await advance(10_000); // nothing loaded: loaded again, and Play from start
      stuck(player, 63);
      fireEvent.click(screen.getByRole("button", { name: "Play from start" }));
      expect(player.loadVideoById).toHaveBeenLastCalledWith({
        videoId: "liveVIDEO01",
        startSeconds: 0,
      });
      expect(player.pauseVideo).not.toHaveBeenCalled();
    });

    it("does not play over a buzz that lands between the pause and the play of a nudge", async () => {
      const { ref, player } = await mountPlayed();
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(4500);
      expect(player.pauseVideo).toHaveBeenCalledTimes(1);
      act(() => ref.current?.pause()); // a buzz
      await advance(30_000);
      expect(player.playVideo).toHaveBeenCalledTimes(1);
      expect(player.pauseVideo).toHaveBeenCalledTimes(2);
    });

    it("does not nudge after a stop, a newer load that plays, or a page that was hidden", async () => {
      const { ref, player } = await mountPlayed();
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(1000);
      act(() => ref.current?.stop());
      await advance(10_000);

      act(() => ref.current?.loadVideoById("liveVIDEO02", 40));
      await advance(1000);
      act(() => ref.current?.loadVideoById("liveVIDEO03", 0));
      state(1);
      await advance(10_000);

      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO04", 40));
      await advance(1000);
      setVisibility("hidden");
      setVisibility("visible");
      await advance(9000);
      expect(player.playVideo).not.toHaveBeenCalled();
      expect(player.pauseVideo).not.toHaveBeenCalled();
    });

    it("gives each new song its own nudges", async () => {
      const { ref, player } = await mountPlayed();
      stuck(player);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 40));
      await advance(10_000);
      expect(player.playVideo).toHaveBeenCalledTimes(2);
      act(() => ref.current?.loadVideoById("liveVIDEO02", 40));
      await advance(3000);
      expect(player.playVideo).toHaveBeenCalledTimes(3);
      expect(player.pauseVideo).toHaveBeenCalledTimes(1);
    });

    it("tells the parent the player's state, null before the player is ready", async () => {
      const { ref, player } = await mount();
      player.getPlayerState.mockReturnValue(2);
      expect(ref.current?.playerState()).toBe(2);
      player.getPlayerState.mockImplementation(() => {
        throw new Error("player gone");
      });
      expect(ref.current?.playerState()).toBeNull();
    });
  });

  describe("onEarlyPause", () => {
    it("fires when the song pauses by itself right after it started", async () => {
      const onEarlyPause = vi.fn();
      const { ref, player } = await mount({ onEarlyPause });
      player.getPlayerState.mockReturnValue(-1);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      await advance(400);
      state(1);
      await advance(300);
      state(2);
      expect(onEarlyPause).toHaveBeenCalledTimes(1);
      expect(onEarlyPause).toHaveBeenCalledWith(300, "page");
    });

    it("times the window from a start the PLAYING poll detected", async () => {
      // onStateChange(PLAYING) can be coalesced or missed; the 250 ms poll
      // then detects the start, and the early-pause window must run from it.
      const onEarlyPause = vi.fn();
      const { ref, player } = await mount({ onEarlyPause });
      player.getPlayerState.mockReturnValue(-1);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      await advance(250);
      player.getPlayerState.mockReturnValue(1);
      await advance(250); // the poll sees PLAYING here
      await advance(300);
      state(2);
      expect(onEarlyPause).toHaveBeenCalledWith(300, "page");
    });

    // A stop() before a song (the end of a game, a rolled-back Next round)
    // must not hide that song's early pause, even when only the PLAYING poll
    // sees it start.
    it("fires for a load after the app's last stop, started by the poll", async () => {
      const onEarlyPause = vi.fn();
      const { ref, player } = await mount({ onEarlyPause });
      act(() => ref.current?.stop());
      player.getPlayerState.mockReturnValue(-1);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      player.getPlayerState.mockReturnValue(1);
      await advance(250); // the poll sees PLAYING here
      await advance(300);
      state(2);
      expect(onEarlyPause).toHaveBeenCalledWith(300, "page");
    });

    it("fires after a buzz before the start, once the poll sees the resumed song play", async () => {
      // pause() before PLAYING, then play(): the app has not paused the song
      // since it started, so a pause by itself right after is still early.
      const onEarlyPause = vi.fn();
      const { ref, player } = await mount({ onEarlyPause });
      player.getPlayerState.mockReturnValue(3);
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      await advance(1000);
      act(() => ref.current?.pause()); // a buzz
      act(() => ref.current?.play()); // Wrong / Continue
      player.getPlayerState.mockReturnValue(1);
      await advance(250); // the poll sees PLAYING here
      await advance(400);
      state(2);
      expect(onEarlyPause).toHaveBeenCalledWith(400, "page");
    });

    it("ignores pauses before the song starts", async () => {
      const onEarlyPause = vi.fn();
      const { ref } = await mount({ onEarlyPause });
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      state(2); // still paused, before the load reaches PLAYING
      expect(onEarlyPause).not.toHaveBeenCalled();
      state(1);
      await advance(300);
      state(2);
      expect(onEarlyPause).toHaveBeenCalledWith(300, "page");
    });

    it("ignores pauses the app asked for, including a stop", async () => {
      const onEarlyPause = vi.fn();
      const { ref } = await mount({ onEarlyPause });
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      state(1);
      await advance(500);
      act(() => ref.current?.pause()); // a buzz
      state(2);
      act(() => ref.current?.play()); // Wrong / Continue
      state(1);
      await advance(200);
      act(() => ref.current?.stop()); // the game ends
      state(2);
      expect(onEarlyPause).not.toHaveBeenCalled();
    });

    it("ignores a pause after the first 5 s", async () => {
      const onEarlyPause = vi.fn();
      const { ref } = await mount({ onEarlyPause });
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      state(1);
      await advance(5001);
      state(2);
      expect(onEarlyPause).not.toHaveBeenCalled();
    });

    it("fires at most once per start and never while the page is hidden", async () => {
      const onEarlyPause = vi.fn();
      const { ref } = await mount({ onEarlyPause });
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      state(1);
      setVisibility("hidden");
      state(2); // the browser pauses a hidden tab's media
      expect(onEarlyPause).not.toHaveBeenCalled();
      setVisibility("visible");
      state(1);
      await advance(100);
      state(2);
      state(1);
      state(2);
      expect(onEarlyPause).toHaveBeenCalledTimes(1);
    });
  });
});

// Host transport (2026-10-27): back 10 s, pause / play and forward 10 s on the
// host console, in a bar beside the picture since 2026-10-31 (YouTube's rules
// allow nothing of ours in front of the player).
describe("YouTubePlayer host transport", () => {
  async function mount(props: Partial<ComponentProps<typeof YouTubePlayer>> = {}) {
    installFakeYT();
    const ref = createRef<YouTubePlayerHandle>();
    const utils = render(<YouTubePlayer ref={ref} noCover controls {...props} />);
    await flushIframeLoad(utils.container);
    await waitFor(() => expect(lastConfig).not.toBeNull());
    act(() => {
      lastConfig?.events?.onReady?.();
    });
    const player = lastPlayer;
    if (!player) throw new Error("player not constructed");
    return { ref, player, ...utils };
  }
  const state = (data: number) =>
    act(() => {
      lastPlayer?.getPlayerState.mockReturnValue(data);
      lastConfig?.events?.onStateChange?.({ data });
    });
  const btn = (name: "back" | "toggle" | "forward") =>
    screen.getByTestId<HTMLButtonElement>(`youtube-player-${name}`);
  // A song that has been loaded and reached PLAYING.
  async function playing(props: Partial<ComponentProps<typeof YouTubePlayer>> = {}) {
    const utils = await mount(props);
    act(() => utils.ref.current?.loadVideoById("liveVIDEO01", 30));
    state(1);
    return utils;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the buttons, disabled, before a song is loaded, so nothing moves when it loads", async () => {
    await mount();
    expect(btn("back").disabled).toBe(true);
    expect(btn("toggle").disabled).toBe(true);
    expect(btn("forward").disabled).toBe(true);
  });

  it("offers Play song after blocked autoplay and reloads the same cue within the click", async () => {
    const { ref, player } = await mount();
    player.getPlayerState.mockReturnValue(-1);
    act(() => ref.current?.loadVideoById("liveVIDEO01", 30));
    act(() => lastConfig?.events?.onAutoplayBlocked?.());

    const play = screen.getByRole("button", { name: "Play song" });
    expect(play).toBeEnabled();
    act(() => {
      play.click();
      play.click();
    });
    expect(player.loadVideoById).toHaveBeenCalledTimes(2);
    expect(player.loadVideoById).toHaveBeenLastCalledWith({
      videoId: "liveVIDEO01",
      startSeconds: 30,
    });
    state(1);
    expect(btn("toggle")).toHaveAccessibleName("Pause the song");
  });

  it("ignores late playback events whose video still belongs to the previous song", async () => {
    const onPlaying = vi.fn();
    const { ref, player } = await playing({ onPlaying });
    player.getPlayerState.mockReturnValue(-1);
    player.getVideoUrl.mockReturnValue("https://www.youtube.com/watch?v=liveVIDEO01");
    act(() => ref.current?.loadVideoById("liveVIDEO02", 85));
    state(1);
    act(() => lastConfig?.events?.onAutoplayBlocked?.());
    act(() => lastConfig?.events?.onError?.({ data: 150 }));
    player.getVideoUrl.mockReturnValue("");
    state(0);
    expect(onPlaying).toHaveBeenCalledTimes(1);
    expect(player.stopVideo).not.toHaveBeenCalled();
    expect(btn("toggle")).toBeDisabled();

    player.getVideoData.mockReturnValue({ video_id: "liveVIDEO02" });
    act(() => lastConfig?.events?.onAutoplayBlocked?.());
    fireEvent.click(screen.getByRole("button", { name: "Play song" }));
    expect(player.loadVideoById).toHaveBeenLastCalledWith({
      videoId: "liveVIDEO02",
      startSeconds: 85,
    });
  });

  it("keeps an in-flight retry paused when a team buzzes until Wrong or Continue releases it", async () => {
    const onPlaying = vi.fn();
    const { ref, player, rerender } = await mount({ onPlaying });
    player.getPlayerState.mockReturnValue(-1);
    act(() => ref.current?.loadVideoById("liveVIDEO01", 30));
    act(() => lastConfig?.events?.onAutoplayBlocked?.());
    fireEvent.click(screen.getByRole("button", { name: "Play song" }));
    rerender(<YouTubePlayer ref={ref} noCover controls holdPlayback onPlaying={onPlaying} />);
    act(() => ref.current?.pause());
    state(1);

    expect(player.pauseVideo).toHaveBeenCalledTimes(2);
    expect(onPlaying).not.toHaveBeenCalled();
    const play = screen.getByRole("button", { name: "Play song" });
    expect(play).toBeDisabled();
    fireEvent.click(play);
    expect(player.loadVideoById).toHaveBeenCalledTimes(2);

    act(() => ref.current?.play());
    rerender(<YouTubePlayer ref={ref} noCover controls onPlaying={onPlaying} />);
    state(1);
    expect(player.playVideo).toHaveBeenCalledTimes(1);
    expect(onPlaying).toHaveBeenCalledOnce();
    expect(btn("toggle")).toHaveAccessibleName("Pause the song");
  });

  it("keeps a host-paused song paused when a buzz takes over the pause", async () => {
    const { ref, player, rerender } = await playing();
    fireEvent.click(btn("toggle"));
    rerender(<YouTubePlayer ref={ref} noCover controls holdPlayback />);
    act(() => ref.current?.pause());
    state(1);
    expect(player.pauseVideo).toHaveBeenCalledTimes(3);
    expect(btn("toggle")).toHaveAccessibleName("Play the song");
    expect(btn("toggle")).toBeDisabled();
  });

  it("cues a song delivered after a team wins the floor", async () => {
    const { ref, player } = await mount({ holdPlayback: true });
    act(() => ref.current?.loadVideoById("liveVIDEO01", 55, true));

    expect(player.cueVideoById).toHaveBeenCalledExactlyOnceWith({
      videoId: "liveVIDEO01",
      startSeconds: 55,
    });
    expect(player.loadVideoById).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Play song" })).toBeDisabled();
  });

  it("keeps the buttons and the −10s label out of the frame, in their own bar", async () => {
    const { player } = await playing();
    const frame = screen.getByTestId("youtube-player");
    const bar = screen.getByTestId("youtube-player-controls");
    player.getCurrentTime.mockReturnValue(42);
    fireEvent.click(btn("back"));
    const flash = screen.getByText("−10s");
    for (const el of [btn("back"), btn("toggle"), btn("forward"), flash]) {
      expect(frame.contains(el)).toBe(false);
      expect(bar.contains(el)).toBe(true);
    }
    expect(bar.contains(frame)).toBe(false);
    expect(frame.parentElement).toBe(bar.parentElement);
    expect(bar.getAttribute("role")).toBe("group");
  });

  it("renders no buttons without `controls`", async () => {
    const { ref } = await mount({ controls: false });
    act(() => ref.current?.loadVideoById("liveVIDEO01", 30));
    state(1);
    expect(screen.queryByTestId("youtube-player-back")).toBeNull();
    expect(screen.queryByTestId("youtube-player-toggle")).toBeNull();
  });

  it("keeps the buttons disabled until the song plays, and again after a new load", async () => {
    const { ref } = await mount();
    act(() => ref.current?.loadVideoById("liveVIDEO01", 30));
    expect(btn("back").disabled).toBe(true);
    expect(btn("toggle").disabled).toBe(true);
    expect(btn("forward").disabled).toBe(true);

    state(1);
    expect(btn("back").disabled).toBe(false);
    expect(btn("toggle").disabled).toBe(false);
    expect(btn("forward").disabled).toBe(false);

    act(() => ref.current?.loadVideoById("liveVIDEO02", 0));
    expect(btn("back").disabled).toBe(true);
    state(1);
    expect(btn("back").disabled).toBe(false);
  });

  it("back jumps 10 s earlier, down to 0:00", async () => {
    const { player } = await playing();
    player.getCurrentTime.mockReturnValue(42);
    fireEvent.click(btn("back"));
    expect(player.seekTo).toHaveBeenLastCalledWith(32, true);

    player.getCurrentTime.mockReturnValue(4);
    fireEvent.click(btn("back"));
    expect(player.seekTo).toHaveBeenLastCalledWith(0, true);
  });

  it("forward jumps 10 s later, stopping a second short of the end", async () => {
    const { player } = await playing();
    player.getCurrentTime.mockReturnValue(50);
    player.getDuration.mockReturnValue(200);
    fireEvent.click(btn("forward"));
    expect(player.seekTo).toHaveBeenLastCalledWith(60, true);

    player.getCurrentTime.mockReturnValue(100);
    player.getDuration.mockReturnValue(105);
    fireEvent.click(btn("forward"));
    expect(player.seekTo).toHaveBeenLastCalledWith(104, true);

    // Duration not known yet: a plain jump.
    player.getCurrentTime.mockReturnValue(20);
    player.getDuration.mockReturnValue(0);
    fireEvent.click(btn("forward"));
    expect(player.seekTo).toHaveBeenLastCalledWith(30, true);
  });

  it("moves nothing when YouTube has no song playing, paused or buffering", async () => {
    const { player } = await playing();
    player.seekTo.mockClear();
    for (const s of [-1, 0, 5]) {
      player.getPlayerState.mockReturnValue(s);
      fireEvent.click(btn("back"));
      fireEvent.click(btn("forward"));
    }
    expect(player.seekTo).not.toHaveBeenCalled();
  });

  it("shows −10s / +10s in the bar for 900 ms", async () => {
    const { player } = await playing();
    vi.useFakeTimers();
    player.getCurrentTime.mockReturnValue(42);
    fireEvent.click(btn("back"));
    expect(screen.getByText("−10s")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(899);
    });
    expect(screen.getByText("−10s")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByText("−10s")).toBeNull();

    fireEvent.click(btn("forward"));
    expect(screen.getByText("+10s")).toBeInTheDocument();
  });

  it("Pause pauses the song and Play plays it, and the button's label follows", async () => {
    const { player } = await playing();
    expect(btn("toggle").getAttribute("aria-label")).toBe("Pause the song");
    fireEvent.click(btn("toggle"));
    expect(player.pauseVideo).toHaveBeenCalledTimes(1);
    expect(btn("toggle").getAttribute("aria-label")).toBe("Play the song");

    fireEvent.click(btn("toggle"));
    expect(player.playVideo).toHaveBeenCalledTimes(1);
    expect(btn("toggle").getAttribute("aria-label")).toBe("Pause the song");
  });

  it("keeps a host-paused song paused through resumeIfPaused until play() or a new load", async () => {
    const { ref, player } = await playing();
    fireEvent.click(btn("toggle"));
    state(2);
    player.getPlayerState.mockReturnValue(2);

    act(() => ref.current?.resumeIfPaused());
    expect(player.playVideo).not.toHaveBeenCalled();

    // Continue round / Wrong restart the song, which clears the host pause.
    act(() => ref.current?.play());
    expect(player.playVideo).toHaveBeenCalledTimes(1);
    state(1);
    act(() => ref.current?.pause()); // a buzz
    state(2);
    act(() => ref.current?.resumeIfPaused());
    expect(player.playVideo).toHaveBeenCalledTimes(2);

    // So does the next song.
    state(1);
    fireEvent.click(btn("toggle"));
    state(2);
    act(() => ref.current?.loadVideoById("liveVIDEO02", 0));
    act(() => ref.current?.resumeIfPaused());
    expect(player.playVideo).toHaveBeenCalledTimes(3);
  });

  it("does not report the host's own pause as an early pause", async () => {
    const onEarlyPause = vi.fn();
    await playing({ onEarlyPause });
    fireEvent.click(btn("toggle"));
    state(2);
    expect(onEarlyPause).not.toHaveBeenCalled();
  });

  it("during a buzz locks Play but still moves the paused song", async () => {
    const { ref, player } = await playing({ holdPlayback: true });
    act(() => ref.current?.pause());
    state(2);
    player.getPlayerState.mockReturnValue(2);
    expect(btn("toggle").disabled).toBe(true);
    expect(btn("toggle").getAttribute("aria-label")).toBe("Play the song");

    player.getCurrentTime.mockReturnValue(50);
    fireEvent.click(btn("back"));
    expect(player.seekTo).toHaveBeenLastCalledWith(40, true);
    expect(player.playVideo).not.toHaveBeenCalled();
  });

  // The host's controls=0 embed still plays when the picture is tapped. During
  // a held buzz that start is paused again; once the console releases the hold
  // (the round has nothing left to claim) it is the host's play and keeps going.
  it("keeps a buzz pause against a tap on the picture only while playback is held", async () => {
    const { ref, player, rerender } = await playing({ holdPlayback: true });
    act(() => ref.current?.pause()); // the buzz
    state(2);
    expect(player.pauseVideo).toHaveBeenCalledTimes(1);

    state(1); // the host taps YouTube's picture while the buzz is held
    expect(player.pauseVideo).toHaveBeenCalledTimes(2);
    state(2);

    rerender(<YouTubePlayer ref={ref} noCover controls />);
    expect(btn("toggle")).toBeEnabled();
    expect(btn("toggle")).toHaveAccessibleName("Play the song");

    state(1); // the same tap once nothing is left to claim
    expect(player.pauseVideo).toHaveBeenCalledTimes(2);
    expect(btn("toggle")).toHaveAccessibleName("Pause the song");
    expect(btn("toggle")).toBeEnabled();
  });

  it("lets the host's own Play button start a buzz-paused song once playback is not held", async () => {
    const { ref, player, rerender } = await playing({ holdPlayback: true });
    act(() => ref.current?.pause());
    state(2);
    rerender(<YouTubePlayer ref={ref} noCover controls />);

    fireEvent.click(btn("toggle"));
    expect(player.playVideo).toHaveBeenCalledTimes(1);
    state(1);
    expect(player.pauseVideo).toHaveBeenCalledTimes(1);
    expect(btn("toggle")).toHaveAccessibleName("Pause the song");
  });

  // A song that played to its end: YouTube reports ENDED and the player stops
  // it (fixed 2026-10-27: the buttons used to go dead here). On a stopped
  // video playVideo and seekTo both start at 0:00, so a replay loads the song
  // again at the point.
  describe("after the song ends", () => {
    async function ended(props: Partial<ComponentProps<typeof YouTubePlayer>> = {}) {
      const utils = await playing(props); // liveVIDEO01, start point 30
      utils.player.getDuration.mockReturnValue(200);
      state(0);
      utils.player.getPlayerState.mockReturnValue(5);
      utils.player.getCurrentTime.mockReturnValue(0);
      utils.player.loadVideoById.mockClear();
      utils.player.seekTo.mockClear();
      utils.player.playVideo.mockClear();
      return utils;
    }
    const replayedFrom = (player: FakeYTPlayer, videoId: string, startSeconds: number) => {
      expect(player.loadVideoById).toHaveBeenLastCalledWith({ videoId, startSeconds });
      expect(player.seekTo).not.toHaveBeenCalled();
      expect(player.playVideo).not.toHaveBeenCalled();
    };

    it("offers back and Replay, not forward", async () => {
      await ended();
      expect(btn("back").disabled).toBe(false);
      expect(btn("forward").disabled).toBe(true);
      expect(btn("toggle").disabled).toBe(false);
      expect(btn("toggle").getAttribute("aria-label")).toBe("Replay the song");
    });

    it("back replays the last 10 s, and the buttons go back to playing", async () => {
      const { player } = await ended();
      fireEvent.click(btn("back"));
      replayedFrom(player, "liveVIDEO01", 190);
      expect(screen.getByText("−10s")).toBeInTheDocument();
      expect(btn("toggle").getAttribute("aria-label")).toBe("Pause the song");
      expect(btn("forward").disabled).toBe(false);
    });

    it("back from the end of a song shorter than 10 s starts it at 0:00", async () => {
      const { player } = await playing();
      player.getDuration.mockReturnValue(6);
      state(0);
      fireEvent.click(btn("back"));
      expect(player.loadVideoById).toHaveBeenLastCalledWith({
        videoId: "liveVIDEO01",
        startSeconds: 0,
      });
    });

    it("forward does nothing on a finished song", async () => {
      const { player } = await ended();
      fireEvent.click(btn("forward"));
      expect(player.loadVideoById).not.toHaveBeenCalled();
      expect(player.seekTo).not.toHaveBeenCalled();
      expect(player.playVideo).not.toHaveBeenCalled();
    });

    it("Replay plays the song again from its start point", async () => {
      const { player } = await ended();
      fireEvent.click(btn("toggle"));
      replayedFrom(player, "liveVIDEO01", 30);
      expect(btn("toggle").getAttribute("aria-label")).toBe("Pause the song");
    });

    it("offers back and Replay again when a replay ends", async () => {
      const { player } = await ended();
      fireEvent.click(btn("back"));
      state(1);
      state(0);
      expect(btn("toggle").getAttribute("aria-label")).toBe("Replay the song");
      fireEvent.click(btn("back"));
      expect(player.loadVideoById).toHaveBeenLastCalledWith({
        videoId: "liveVIDEO01",
        startSeconds: 190,
      });
    });

    it("during a buzz back only picks the point, and play() starts the song there", async () => {
      const { ref, player } = await ended({ holdPlayback: true });
      expect(btn("toggle").disabled).toBe(true);
      fireEvent.click(btn("back"));
      fireEvent.click(btn("back"));
      expect(player.loadVideoById).not.toHaveBeenCalled();
      expect(player.playVideo).not.toHaveBeenCalled();
      expect(screen.getByText("−10s")).toBeInTheDocument();

      // Wrong / Continue round: play() as before (a fresh load after their
      // RPC await could be blocked on iOS), moved to the point on PLAYING.
      act(() => ref.current?.play());
      expect(player.playVideo).toHaveBeenCalledTimes(1);
      expect(player.loadVideoById).not.toHaveBeenCalled();
      expect(player.seekTo).not.toHaveBeenCalled();
      state(1);
      expect(player.seekTo).toHaveBeenCalledWith(180, true);
      state(3);
      state(1);
      expect(player.seekTo).toHaveBeenCalledTimes(1);
    });

    it("play() moves a finished song to its start point, not 0:00", async () => {
      const { ref, player } = await ended();
      act(() => ref.current?.play());
      expect(player.playVideo).toHaveBeenCalledTimes(1);
      expect(player.loadVideoById).not.toHaveBeenCalled();
      state(1);
      expect(player.seekTo).toHaveBeenCalledWith(30, true);
      expect(btn("toggle").getAttribute("aria-label")).toBe("Pause the song");
    });

    it("play() does not move a finished song whose round starts at 0:00", async () => {
      const { ref, player } = await mount();
      act(() => ref.current?.loadVideoById("liveVIDEO01", 0));
      state(1);
      state(0);
      act(() => ref.current?.play());
      state(1);
      expect(player.playVideo).toHaveBeenCalledTimes(1);
      expect(player.seekTo).not.toHaveBeenCalled();
    });

    it("replays the latest song from its own start point", async () => {
      const { ref, player } = await playing(); // liveVIDEO01 from 30
      act(() => ref.current?.loadVideoById("nextVIDEO01", 45));
      state(1);
      player.getDuration.mockReturnValue(200);
      state(0);
      player.loadVideoById.mockClear();
      fireEvent.click(btn("toggle"));
      expect(player.loadVideoById).toHaveBeenLastCalledWith({
        videoId: "nextVIDEO01",
        startSeconds: 45,
      });
    });

    it("a new song drops the ended state and the picked point", async () => {
      const { ref, player } = await ended({ holdPlayback: true });
      fireEvent.click(btn("back")); // picks 190
      act(() => ref.current?.loadVideoById("liveVIDEO02", 12));
      expect(btn("back").disabled).toBe(true);
      state(1);
      player.loadVideoById.mockClear();
      act(() => ref.current?.play());
      expect(player.loadVideoById).not.toHaveBeenCalled();
      expect(player.playVideo).toHaveBeenCalledTimes(1);
    });

    it("does not report a replay as a new song start", async () => {
      const onPlaying = vi.fn();
      await ended({ onPlaying });
      expect(onPlaying).toHaveBeenCalledTimes(1);
      fireEvent.click(btn("back"));
      state(1);
      expect(onPlaying).toHaveBeenCalledTimes(1);
    });
  });
});

// Final validation 2026-09-22 (F-01): the cover shipped with the pre-redesign
// slate gradient and hard-coded text colours. 01 §2 bans gradients anywhere and
// every colour comes from a token; 04 §2 allows only the four easing tokens.
// #000 behind the iframe is the one literal kept — YouTube letterboxes in black.
describe("YouTubePlayer.module.css", () => {
  it("uses tokens only: no gradient, no hex colour but the black letterbox, no bare easing", () => {
    const css = readFileSync(join(import.meta.dirname, "YouTubePlayer.module.css"), "utf8");
    expect(css).not.toMatch(/gradient\(/);
    expect(css.replace(/#000\b/g, "")).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\bease(?![-\w])/);
  });
});
