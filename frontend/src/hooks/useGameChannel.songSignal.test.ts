// The host's song_loading / song_playing broadcasts on the public game channel
// (docs/realtime-design.md, "Song loading signal"): every client listens on the
// channel it already has, a rebuilt channel keeps listening, and the host can
// send on it without ever throwing.
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/supabase", async () => {
  const mod = await import("../test/supabaseMock");
  return { supabase: mod.supabaseMock };
});

const telemetry = vi.hoisted(() => ({
  log: vi.fn(),
  recordFanout: vi.fn(),
  resolveBuzzE2E: vi.fn(),
  resolveScoreE2E: vi.fn(),
}));
vi.mock("../lib/telemetry", () => telemetry);

import { REALTIME_RECOVERY_GRACE_MS, useGameChannel } from "./useGameChannel";
import {
  channelMock,
  fireBroadcast,
  fireStatus,
  fireSubscribed,
  makeActiveGame,
  makeRound,
  resetSupabaseMock,
  setHydrate,
  supabaseMock,
} from "../test/supabaseMock";

async function mountSubscribed() {
  setHydrate({
    game: makeActiveGame({ status: "playing", round_number: 2, current_round_id: "r2" }),
    teams: [],
    rounds: [makeRound({ id: "r2", round_number: 2 })],
  });
  const hook = renderHook(() => useGameChannel("ABCDEF"));
  await act(async () => {
    await fireSubscribed();
  });
  await waitFor(() => expect(hook.result.current.state?.game.round_number).toBe(2));
  return hook;
}

function broadcastBindings(event: string): number {
  return channelMock.on.mock.calls.filter(
    (call) => call[0] === "broadcast" && (call[1] as { event?: string }).event === event,
  ).length;
}

beforeEach(() => {
  resetSupabaseMock();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(5_000_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useGameChannel song signal", () => {
  it("starts with no signal", async () => {
    const { result } = await mountSubscribed();
    expect(result.current.songSignal).toBeNull();
  });

  it("keeps the latest song_loading / song_playing with its local receive time", async () => {
    const { result } = await mountSubscribed();
    act(() => fireBroadcast("song_loading", { round_number: 3 }));
    expect(result.current.songSignal).toEqual({ event: "song_loading", round: 3, at: Date.now() });
    act(() => fireBroadcast("song_playing", { round_number: 3 }));
    expect(result.current.songSignal).toMatchObject({ event: "song_playing", round: 3 });
  });

  it("ignores a malformed frame and keeps the last good one", async () => {
    const { result } = await mountSubscribed();
    act(() => fireBroadcast("song_loading", { round_number: 3 }));
    act(() => fireBroadcast("song_playing", { round_number: "3" }));
    act(() => fireBroadcast("song_playing", null));
    expect(result.current.songSignal).toMatchObject({ event: "song_loading", round: 3 });
  });

  it("binds both events on the game channel, and again on a rebuilt one", async () => {
    await mountSubscribed();
    expect(supabaseMock.channel).toHaveBeenCalledWith("game:ABCDEF");
    expect(broadcastBindings("song_loading")).toBe(1);
    expect(broadcastBindings("song_playing")).toBe(1);

    channelMock.state = "closed";
    await act(async () => {
      await fireStatus("CLOSED");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REALTIME_RECOVERY_GRACE_MS + 10);
    });
    expect(supabaseMock.channel).toHaveBeenCalledTimes(2);
    expect(broadcastBindings("song_loading")).toBe(2);
    expect(broadcastBindings("song_playing")).toBe(2);
  });

  it("sends song_loading / song_playing with the round number on the joined channel", async () => {
    const { result } = await mountSubscribed();
    result.current.sendSongSignal("song_loading", 3);
    result.current.sendSongSignal("song_playing", 3);
    expect(channelMock.send.mock.calls).toEqual([
      [{ type: "broadcast", event: "song_loading", payload: { round_number: 3 } }],
      [{ type: "broadcast", event: "song_playing", payload: { round_number: 3 } }],
    ]);
  });

  it("sends nothing while the channel is not joined (no REST fallback)", async () => {
    const { result } = await mountSubscribed();
    channelMock.state = "joining";
    result.current.sendSongSignal("song_loading", 3);
    expect(channelMock.send).not.toHaveBeenCalled();
  });

  it("never throws when the send fails", async () => {
    const { result } = await mountSubscribed();
    channelMock.send.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    expect(() => result.current.sendSongSignal("song_loading", 3)).not.toThrow();
    channelMock.send.mockImplementationOnce(async () => {
      throw new Error("rejected");
    });
    expect(() => result.current.sendSongSignal("song_playing", 3)).not.toThrow();
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("is a no-op after unmount", async () => {
    const { result, unmount } = await mountSubscribed();
    const send = result.current.sendSongSignal;
    unmount();
    send("song_loading", 3);
    expect(channelMock.send).not.toHaveBeenCalled();
  });
});
