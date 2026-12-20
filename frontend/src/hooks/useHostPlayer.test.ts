import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { YouTubePlayerHandle } from "../components/YouTubePlayer";
import { log, startSongStart } from "../lib/telemetry";
import type { GameState } from "../lib/types";
import { makeActiveGame } from "../test/supabaseMock";
import { failedVideoContext, useHostPlayer } from "./useHostPlayer";
import { usePlayerReady } from "./usePlayerReady";

vi.mock("../context/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("../lib/telemetry", () => ({ startSongStart: vi.fn(), log: vi.fn() }));

function makeTrace() {
  return {
    rpcDone: vi.fn(),
    loadIssued: vi.fn(),
    playing: vi.fn(),
    buzzed: vi.fn(),
    fail: vi.fn(),
  };
}

function makePlayerHandle() {
  const handle = {
    loadVideoById: vi.fn<YouTubePlayerHandle["loadVideoById"]>(),
    pause: vi.fn(),
    play: vi.fn(),
    resumeIfPaused: vi.fn(),
    stop: vi.fn(),
    loadedFraction: vi.fn(() => 0.25),
  };
  return handle satisfies YouTubePlayerHandle;
}

const live = { id: "song-1", title: "First", artist: "A", youtube_id: "vid1aaaaaaa" };
const next = { id: "song-2", title: "Second", artist: "B", youtube_id: "vid2bbbbbbb" };

describe("failedVideoContext", () => {
  it("names the candidate whose video failed, whatever its position", () => {
    expect(failedVideoContext("ABCDEF", 150, "vid2bbbbbbb", [live, next])).toEqual({
      code: "150",
      game_code: "ABCDEF",
      youtube_id: "vid2bbbbbbb",
      url: "https://www.youtube.com/watch?v=vid2bbbbbbb",
      song_id: "song-2",
      title: "Second",
      artist: "B",
    });
  });

  it("takes a text code for a load YouTube failed without an error code", () => {
    expect(failedVideoContext("ABCDEF", "no_bytes", "vid1aaaaaaa", [live])).toMatchObject({
      code: "no_bytes",
      youtube_id: "vid1aaaaaaa",
      song_id: "song-1",
    });
  });

  it("keeps the id and URL but omits song fields for an unknown video", () => {
    expect(failedVideoContext("ABCDEF", 100, "otherVIDEO1", [live, next])).toEqual({
      code: "100",
      game_code: "ABCDEF",
      youtube_id: "otherVIDEO1",
      url: "https://www.youtube.com/watch?v=otherVIDEO1",
    });
  });
});

describe("deferred song-start telemetry", () => {
  function setup() {
    const trace = makeTrace();
    vi.mocked(startSongStart).mockReturnValueOnce(trace);
    const { result, unmount } = renderHook(() =>
      useHostPlayer("ABCDEF", null, null, usePlayerReady()),
    );
    const handle = makePlayerHandle();
    const loadVideoById = handle.loadVideoById;
    result.current.playerRef.current = handle;
    act(() => {
      result.current.beginSongStart("fallback").rpcDone({ roundNumber: 1 });
      result.current.loadSongIntoPlayer({ youtube_id: next.youtube_id, start_time: 15 });
    });
    return { result, trace, loadVideoById, unmount };
  }

  it("starts the playback stage when readiness flushes the load", () => {
    const { result, trace, loadVideoById } = setup();
    expect(trace.loadIssued).not.toHaveBeenCalled();
    expect(loadVideoById).not.toHaveBeenCalled();
    result.current.handlePlayerPlaying("statechange");
    expect(trace.playing).not.toHaveBeenCalled();

    act(() => result.current.onPlayerReady());
    expect(trace.loadIssued).toHaveBeenCalledTimes(1);
    expect(trace.loadIssued).toHaveBeenCalledBefore(loadVideoById);
    expect(loadVideoById).toHaveBeenCalledWith(next.youtube_id, 15);

    result.current.handlePlayerPlaying("poll");
    expect(trace.playing).toHaveBeenCalledExactlyOnceWith("poll");
  });

  it("times out waiting for readiness without marking a load", () => {
    vi.useFakeTimers();
    try {
      const { result, trace, loadVideoById, unmount } = setup();
      act(() => vi.advanceTimersByTime(8000));
      expect(trace.playing).toHaveBeenCalledExactlyOnceWith("timeout");
      expect(trace.loadIssued).not.toHaveBeenCalled();

      act(() => result.current.onPlayerReady());
      expect(loadVideoById).toHaveBeenCalledWith(next.youtube_id, 15);
      expect(trace.loadIssued).not.toHaveBeenCalled();
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

// A game in play at `round`, with a team holding the buzz or not.
function gameAt(round: number, buzzed: string | null = null): GameState {
  return {
    game: makeActiveGame({
      status: "playing",
      round_number: round,
      buzzed_team_id: buzzed,
      buzz_attempt_id: buzzed ? 1 : null,
    }),
    teams: new Map(),
    rounds: [],
    currentRound: null,
  };
}

describe("song signal for the phones and the Display", () => {
  const song = { youtube_id: next.youtube_id, start_time: 15 };

  function setup() {
    const traces = [makeTrace(), makeTrace()];
    vi.mocked(startSongStart).mockReturnValueOnce(traces[0]!).mockReturnValueOnce(traces[1]!);
    const send = vi.fn();
    const hook = renderHook(
      ({ state }: { state: GameState | null }) =>
        useHostPlayer("ABCDEF", null, state, usePlayerReady(), send),
      { initialProps: { state: gameAt(3) } },
    );
    const handle = makePlayerHandle();
    hook.result.current.playerRef.current = handle;
    act(() => hook.result.current.onPlayerReady());
    return { ...hook, send, traces, handle };
  }

  // Next round on the peek path: open the span, then load round 4's song.
  function nextRound(h: ReturnType<typeof setup>, round = 4) {
    act(() => {
      h.result.current.beginSongStart("peek");
      h.result.current.loadSongIntoPlayer(song, false, round);
    });
  }

  beforeEach(() => {
    vi.mocked(startSongStart).mockReset();
    vi.mocked(log).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends song_loading for the round when the round's load is requested", () => {
    const h = setup();
    nextRound(h);
    expect(h.send.mock.calls).toEqual([["song_loading", 4]]);
    expect(h.handle.loadVideoById).toHaveBeenCalledWith(next.youtube_id, 15);
  });

  it("sends song_playing once when the player reaches PLAYING", () => {
    const h = setup();
    nextRound(h);
    h.result.current.handlePlayerPlaying("statechange");
    h.result.current.handlePlayerPlaying("poll");
    expect(h.send.mock.calls).toEqual([
      ["song_loading", 4],
      ["song_playing", 4],
    ]);
  });

  it("sends song_playing on the 8 s timeout, with the loaded fraction on the span", () => {
    vi.useFakeTimers();
    const h = setup();
    nextRound(h);
    act(() => void vi.advanceTimersByTime(8000));
    expect(h.send).toHaveBeenLastCalledWith("song_playing", 4);
    expect(h.traces[0]!.playing).toHaveBeenCalledExactlyOnceWith("timeout", {
      loadedFraction: 0.25,
    });
  });

  it("sends song_playing when the round's video errors", () => {
    const h = setup();
    nextRound(h);
    act(() => h.result.current.handlePlayerError(150, next.youtube_id, null));
    expect(h.send).toHaveBeenLastCalledWith("song_playing", 4);
  });

  it("releases the phones when the start is cleared (the round RPC failed)", () => {
    const h = setup();
    nextRound(h);
    act(() => h.result.current.clearSongStart());
    expect(h.send).toHaveBeenLastCalledWith("song_playing", 4);
    h.result.current.handlePlayerPlaying("statechange");
    expect(h.send).toHaveBeenCalledTimes(2);
  });

  it("releases the old round before the next round's song_loading", () => {
    const h = setup();
    nextRound(h, 4);
    nextRound(h, 5);
    expect(h.send.mock.calls).toEqual([
      ["song_loading", 4],
      ["song_playing", 4],
      ["song_loading", 5],
    ]);
  });

  it("sends nothing for a load outside a Next round (a reload after refresh)", () => {
    const h = setup();
    act(() => h.result.current.loadSongIntoPlayer(song, false, 4));
    h.result.current.handlePlayerPlaying("statechange");
    expect(h.send).not.toHaveBeenCalled();
  });

  it("sends nothing for a load with no round number", () => {
    const h = setup();
    act(() => {
      h.result.current.beginSongStart("peek");
      h.result.current.loadSongIntoPlayer(song);
    });
    h.result.current.handlePlayerPlaying("statechange");
    expect(h.send).not.toHaveBeenCalled();
  });

  it("works without a sender (nothing to tell)", () => {
    vi.mocked(startSongStart).mockReturnValueOnce(makeTrace());
    const { result } = renderHook(() => useHostPlayer("ABCDEF", null, null, usePlayerReady()));
    result.current.playerRef.current = makePlayerHandle();
    act(() => result.current.onPlayerReady());
    expect(() =>
      act(() => {
        result.current.beginSongStart("peek");
        result.current.loadSongIntoPlayer(song, false, 4);
        result.current.handlePlayerPlaying("statechange");
      }),
    ).not.toThrow();
  });

  describe("song-start span", () => {
    it("hands a PLAYING after the timeout to the span as its late outcome", () => {
      vi.useFakeTimers();
      const h = setup();
      nextRound(h);
      act(() => void vi.advanceTimersByTime(8000));
      h.result.current.handlePlayerPlaying("poll");
      expect(h.traces[0]!.playing.mock.calls).toEqual([
        ["timeout", { loadedFraction: 0.25 }],
        ["poll"],
      ]);
      // The phones were already released at the timeout.
      expect(h.send).toHaveBeenCalledTimes(2);
    });

    it("hands a later error of the timed-out video to the span", () => {
      vi.useFakeTimers();
      const h = setup();
      nextRound(h);
      act(() => void vi.advanceTimersByTime(8000));
      act(() => h.result.current.handlePlayerError(150, next.youtube_id, null));
      expect(h.traces[0]!.playing).toHaveBeenLastCalledWith("error");
    });

    it("ends the late watch when the next round starts", () => {
      vi.useFakeTimers();
      const h = setup();
      nextRound(h, 4);
      act(() => void vi.advanceTimersByTime(8000));
      nextRound(h, 5);
      expect(h.traces[0]!.fail).toHaveBeenCalledExactlyOnceWith("superseded");
      h.result.current.handlePlayerPlaying("statechange");
      expect(h.traces[0]!.playing).toHaveBeenCalledTimes(1);
      expect(h.traces[1]!.playing).toHaveBeenCalledExactlyOnceWith("statechange");
    });

    it("tells the span about a buzz in the round being started", () => {
      const h = setup();
      nextRound(h, 4);
      h.rerender({ state: gameAt(4) });
      expect(h.traces[0]!.buzzed).not.toHaveBeenCalled();
      h.rerender({ state: gameAt(4, "team-1") });
      expect(h.traces[0]!.buzzed).toHaveBeenCalledTimes(1);
    });

    it("ignores a buzz still held from the round before", () => {
      const h = setup();
      nextRound(h, 4);
      h.rerender({ state: gameAt(3, "team-1") });
      expect(h.traces[0]!.buzzed).not.toHaveBeenCalled();
    });
  });

  it("logs the host's recovery taps", () => {
    const h = setup();
    h.result.current.handleRecoveryTap("from-start");
    expect(log).toHaveBeenCalledWith("info", "host_recovery_tap", {
      game_code: "ABCDEF",
      button: "from-start",
    });
  });

  // A video YouTube will not play for this host: the console may move to the
  // next round by itself (useScoring.skipUnplayableSong).
  describe("a video YouTube will not play for this host", () => {
    it("can be skipped for the codes a retry cannot fix", () => {
      const h = setup();
      nextRound(h);
      for (const code of [100, 101, 150]) {
        expect(h.result.current.canSkipUnplayable(code)).toBe(true);
      }
    });

    it("stays with the host for codes that can be a one-off player fault", () => {
      const h = setup();
      nextRound(h);
      for (const code of [2, 5, 151, 153]) {
        expect(h.result.current.canSkipUnplayable(code)).toBe(false);
      }
    });

    it("is not skipped once the round's song has played", () => {
      const h = setup();
      nextRound(h);
      h.result.current.handlePlayerPlaying("statechange");
      expect(h.result.current.canSkipUnplayable(150)).toBe(false);
      // The next round's song has not played yet.
      h.result.current.beginRoundCommit();
      expect(h.result.current.canSkipUnplayable(150)).toBe(true);
    });

    it("skips one video in a row, and again only after a song has played", () => {
      const h = setup();
      nextRound(h);
      h.result.current.noteAutoSkip(150, live.youtube_id, {
        ...live,
        start_time: 0,
        is_soundtrack: false,
      });
      expect(log).toHaveBeenCalledWith("info", "yt_auto_skip", {
        code: "150",
        game_code: "ABCDEF",
        youtube_id: "vid1aaaaaaa",
        url: "https://www.youtube.com/watch?v=vid1aaaaaaa",
        song_id: "song-1",
        title: "First",
        artist: "A",
      });
      expect(h.result.current.canSkipUnplayable(150)).toBe(false);

      h.result.current.handlePlayerPlaying("statechange");
      h.result.current.beginRoundCommit();
      expect(h.result.current.canSkipUnplayable(150)).toBe(true);
    });
  });
});
