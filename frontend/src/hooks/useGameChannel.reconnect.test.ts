// A Realtime connection that drops mid-game must come back by itself, bring
// the player back to the game as the database has it (scores, round, who holds
// the buzz), and leave a log line that says why it dropped and how it came
// back. These tests stand in for the phone that locks its screen or loses its
// network: the mock fires the channel statuses realtime-js would fire.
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

import {
  LOCKED_RESYNC_INTERVAL_MS,
  REALTIME_RECOVERY_GRACE_MS,
  REALTIME_RECOVERY_JITTER,
  RESUME_RECOVERY_DELAY_MS,
  realtimeRecoveryDelay,
  useGameChannel,
} from "./useGameChannel";
import {
  channelMock,
  fireStatus,
  fireSubscribed,
  makeActiveGame,
  makeRound,
  makeTeam,
  realtimeMock,
  resetSupabaseMock,
  setHydrate,
  subscribeCallbackCount,
  supabaseMock,
} from "../test/supabaseMock";

function logs(message: string) {
  return telemetry.log.mock.calls.filter((call) => call[1] === message);
}

// The longest the hook can wait after recovery check number `attempt`
// (the random spread is at most REALTIME_RECOVERY_JITTER of the delay).
function maxWait(attempt: number): number {
  return Math.ceil(realtimeRecoveryDelay(attempt) * (1 + REALTIME_RECOVERY_JITTER)) + 10;
}

function setOnline(online: boolean): void {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => online });
}

// The topic of every channel the hook has built, in order. The mock's
// channel() takes no parameters in its type, so the calls are read as unknown.
function channelTopics(): unknown[] {
  return (supabaseMock.channel.mock.calls as unknown[][]).map((call) => call[0]);
}

function buzzChannelsBuilt(): number {
  return channelTopics().filter((topic) => topic === "buzz:ABCDEF").length;
}

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (hidden ? "hidden" : "visible"),
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

// Round 2 is playing, team-1 has 3 points, nobody holds the buzz.
const round2 = makeRound({ id: "r2", round_number: 2 });
const before = makeActiveGame({
  status: "playing",
  round_number: 2,
  current_round_id: "r2",
});
const team1 = makeTeam({ id: "team-1", score: 3 });
const team2 = makeTeam({ id: "team-2", name: "Bob", score: 1 });

// What happened in the database while the phone was away: team-1 scored in
// round 2, round 3 started, and team-2 buzzed first in it.
const round3 = makeRound({ id: "r3", round_number: 3 });
const after = {
  ...before,
  round_number: 3,
  current_round_id: "r3",
  buzzed_team_id: "team-2",
  locked_at: "2026-05-05T12:03:00.000Z",
};

beforeEach(() => {
  resetSupabaseMock();
  telemetry.log.mockClear();
  setHidden(false);
  setOnline(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setHidden(false);
  setOnline(true);
});

async function mountSubscribed() {
  setHydrate({ game: before, teams: [team1, team2], rounds: [round2] });
  const hook = renderHook(() => useGameChannel("ABCDEF"));
  await act(async () => {
    await fireSubscribed();
  });
  await waitFor(() => expect(hook.result.current.state?.game.round_number).toBe(2));
  return hook;
}

describe("useGameChannel - a dropped Realtime connection", () => {
  it("logs the reason, then restores the game from the database when the channel rejoins", async () => {
    const { result } = await mountSubscribed();

    await act(async () => {
      await fireStatus("CHANNEL_ERROR", new Error("socket closed: 1006"));
    });
    expect(result.current.status).toBe("reconnecting");
    expect(logs("realtime_disconnect")).toEqual([
      [
        "warn",
        "realtime_disconnect",
        expect.objectContaining({
          game_code: "ABCDEF",
          sub_status: "CHANNEL_ERROR",
          reason: "socket closed: 1006",
          channel: "game",
          silent_ms: expect.stringMatching(/^(never|[0-9]+)$/),
          cause: "foreground",
          since_resume_ms: "never",
          visibility: "visible",
          online: "true",
          socket: "open",
          drop: "1",
        }),
      ],
    ]);

    // The game moved on while the socket was down.
    setHydrate({
      game: after,
      teams: [{ ...team1, score: 5 }, team2],
      rounds: [{ ...round2, title_claimed_by: "team-1", ended_at: "x" }, round3],
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
      await fireSubscribed();
    });

    await waitFor(() => expect(result.current.state?.game.round_number).toBe(3));
    expect(result.current.status).toBe("subscribed");
    expect(result.current.state?.teams.get("team-1")?.score).toBe(5);
    expect(result.current.state?.teams.get("team-2")?.score).toBe(1);
    expect(result.current.state?.game.buzzed_team_id).toBe("team-2");
    expect(result.current.state?.currentRound?.id).toBe("r3");

    const reconnected = logs("realtime_reconnected");
    expect(reconnected).toHaveLength(1);
    expect(reconnected[0]![0]).toBe("info");
    expect(reconnected[0]![2]).toMatchObject({
      game_code: "ABCDEF",
      how: "auto",
      reason: "socket closed: 1006",
      attempts: "0",
    });
    expect(Number(reconnected[0]![2].down_ms)).toBeGreaterThanOrEqual(1_500);
    // The library rejoined by itself, so the hook rebuilt nothing.
    expect(supabaseMock.removeChannel).not.toHaveBeenCalled();
    expect(realtimeMock.connect).not.toHaveBeenCalled();
  });

  it("logs one disconnect per outage, however many retries fail", async () => {
    await mountSubscribed();
    await act(async () => {
      await fireStatus("CHANNEL_ERROR", new Error("heartbeat timeout"));
      await fireStatus("TIMED_OUT");
      await fireStatus("CHANNEL_ERROR", new Error("socket closed: 1006"));
    });
    expect(logs("realtime_disconnect")).toHaveLength(1);
    expect(logs("realtime_disconnect")[0]![2]).toMatchObject({ reason: "heartbeat timeout" });

    await act(async () => {
      await fireSubscribed();
    });
    expect(logs("realtime_reconnected")[0]![2]).toMatchObject({
      failures: "3",
      reason: "socket closed: 1006",
    });

    // A later drop is a new outage with its own line.
    await act(async () => {
      await fireStatus("TIMED_OUT");
    });
    expect(logs("realtime_disconnect")).toHaveLength(2);
    expect(logs("realtime_disconnect")[1]![2]).toMatchObject({
      sub_status: "TIMED_OUT",
      reason: "join timed out",
      drop: "2",
    });
  });

  it("logs how long the player looked at a page without a channel", async () => {
    await mountSubscribed();
    await act(async () => {
      await fireStatus("CHANNEL_ERROR", new Error("socket closed: 1006"));
      await vi.advanceTimersByTimeAsync(2_000);
      setHidden(true);
      await vi.advanceTimersByTimeAsync(30_000);
      setHidden(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await fireSubscribed();
    });
    const line = logs("realtime_reconnected")[0]![2] as Record<string, string>;
    expect(Number(line.down_ms)).toBeGreaterThanOrEqual(33_000);
    // 2 s before the phone was locked and 1 s after; the 30 s between do not count.
    expect(Number(line.visible_down_ms)).toBeGreaterThanOrEqual(3_000);
    expect(Number(line.visible_down_ms)).toBeLessThan(6_000);
  });

  it("blames the background for a dead socket the heartbeat finds 20 s after the return", async () => {
    await mountSubscribed();
    await act(async () => {
      setHidden(true);
      await vi.advanceTimersByTimeAsync(60_000);
      setHidden(false);
      await vi.advanceTimersByTimeAsync(20_000);
      await fireStatus("CHANNEL_ERROR", new Error("heartbeat timeout"));
    });
    const drop = logs("realtime_disconnect")[0]![2] as Record<string, string>;
    expect(drop).toMatchObject({ cause: "resume", visibility: "visible", hidden_ms: "0" });
    expect(Number(drop.since_resume_ms)).toBeGreaterThanOrEqual(20_000);
  });

  it("says what kind of drop it was when only the buzz channel fails", async () => {
    setHydrate({ game: { ...before, buzz_revision: 1 }, teams: [team1, team2], rounds: [round2] });
    renderHook(() => useGameChannel("ABCDEF"));
    await act(async () => {
      await fireSubscribed();
    });
    await waitFor(() => expect(buzzChannelsBuilt()).toBe(1));
    act(() => {
      const buzzCallback = channelMock.subscribe.mock.calls[1]![0] as (s: string) => void;
      buzzCallback("CHANNEL_ERROR");
    });
    expect(logs("realtime_disconnect")[0]![2]).toMatchObject({
      channel: "buzz",
      cause: "foreground",
      since_resume_ms: "never",
    });
  });

  it("reopens the socket itself when the library leaves it closed", async () => {
    await mountSubscribed();
    realtimeMock.socketState = "closed";
    realtimeMock.phoenix = { conn: { readyState: 3 }, closeWasClean: true };
    channelMock.state = "errored";
    await act(async () => {
      await fireStatus("CHANNEL_ERROR", new Error("socket closed: 1000"));
    });
    expect(realtimeMock.connect).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(REALTIME_RECOVERY_GRACE_MS + 10);
    });
    expect(realtimeMock.connect).toHaveBeenCalledTimes(1);
    expect(logs("realtime_recovery")[0]![2]).toMatchObject({
      action: "connect",
      attempt: "1",
      socket: "closed",
      conn: "closed",
      clean_close: "true",
      channel_state: "errored",
    });

    realtimeMock.socketState = "open";
    channelMock.state = "joined";
    await act(async () => {
      await fireSubscribed();
    });
    expect(logs("realtime_reconnected")[0]![2]).toMatchObject({ how: "connect", attempts: "1" });
  });

  it("builds a new channel when the old one does not come back", async () => {
    const { result } = await mountSubscribed();
    channelMock.state = "errored";
    await act(async () => {
      await fireStatus("CHANNEL_ERROR", new Error("channel error: transport failure"));
    });

    // First check: the socket is open and the library is still rejoining, so
    // the hook waits. Second check: still down, so it starts over.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REALTIME_RECOVERY_GRACE_MS + 10);
    });
    expect(supabaseMock.removeChannel).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(maxWait(1));
    });
    expect(supabaseMock.removeChannel).toHaveBeenCalledTimes(1);
    expect(supabaseMock.channel).toHaveBeenCalledTimes(2);
    expect(supabaseMock.channel).toHaveBeenLastCalledWith("game:ABCDEF");
    expect(subscribeCallbackCount()).toBe(2);
    expect(logs("realtime_recovery")[0]![2]).toMatchObject({ action: "rebuild", attempt: "2" });

    setHydrate({ game: after, teams: [{ ...team1, score: 5 }, team2], rounds: [round2, round3] });
    channelMock.state = "joined";
    await act(async () => {
      // The old channel's callback fires too; only the new one counts.
      await fireSubscribed();
    });
    await waitFor(() => expect(result.current.state?.teams.get("team-1")?.score).toBe(5));
    expect(result.current.status).toBe("subscribed");
    expect(logs("realtime_reconnected")).toHaveLength(1);
    expect(logs("realtime_reconnected")[0]![2]).toMatchObject({ how: "rebuild" });

    // The removed channel's CLOSED must not start a new outage.
    await act(async () => {
      const oldCallback = channelMock.subscribe.mock.calls[0]![0] as (s: string) => void;
      oldCallback("CLOSED");
    });
    expect(result.current.status).toBe("subscribed");
    expect(logs("realtime_disconnect")).toHaveLength(1);
  });

  it("treats a CLOSED channel as a drop and rebuilds it at the first check", async () => {
    const { result } = await mountSubscribed();
    channelMock.state = "closed";
    await act(async () => {
      await fireStatus("CLOSED");
    });
    expect(result.current.status).toBe("reconnecting");
    expect(logs("realtime_disconnect")[0]![2]).toMatchObject({
      sub_status: "CLOSED",
      reason: "channel closed",
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(REALTIME_RECOVERY_GRACE_MS + 10);
    });
    expect(supabaseMock.removeChannel).toHaveBeenCalledTimes(1);
    expect(supabaseMock.channel).toHaveBeenCalledTimes(2);
  });

  it("keeps polling the database while the channel is down", async () => {
    const { result } = await mountSubscribed();
    await act(async () => {
      await fireStatus("CHANNEL_ERROR", new Error("socket closed: 1006"));
    });
    setHydrate({ game: before, teams: [{ ...team1, score: 4 }, team2], rounds: [round2] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOCKED_RESYNC_INTERVAL_MS + 10);
    });
    expect(result.current.state?.teams.get("team-1")?.score).toBe(4);
  });

  it("waits while the page is hidden and recovers as soon as it comes back", async () => {
    await mountSubscribed();
    realtimeMock.socketState = "closed";
    setHidden(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(40_000);
      await fireStatus("CHANNEL_ERROR", new Error("socket closed: 1006"));
    });
    const drop = logs("realtime_disconnect")[0]![2] as Record<string, string>;
    expect(drop.visibility).toBe("hidden");
    expect(drop.cause).toBe("background");
    expect(Number(drop.hidden_ms)).toBeGreaterThanOrEqual(40_000);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(REALTIME_RECOVERY_GRACE_MS * 3);
    });
    expect(realtimeMock.connect).not.toHaveBeenCalled();

    await act(async () => {
      setHidden(false);
      await vi.advanceTimersByTimeAsync(RESUME_RECOVERY_DELAY_MS + 10);
    });
    expect(realtimeMock.connect).toHaveBeenCalledTimes(1);
  });

  it("notices a socket that closed while the page was away without an error", async () => {
    const { result } = await mountSubscribed();
    setHidden(true);
    realtimeMock.socketState = "closed";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      setHidden(false);
      await vi.advanceTimersByTimeAsync(RESUME_RECOVERY_DELAY_MS + 10);
    });
    expect(result.current.status).toBe("reconnecting");
    expect(logs("realtime_disconnect")[0]![2]).toMatchObject({
      sub_status: "SOCKET_CLOSED",
      reason: "socket closed while the page was away",
    });
    expect(realtimeMock.connect).toHaveBeenCalledTimes(1);
  });

  it("tries again at once when the network comes back", async () => {
    await mountSubscribed();
    realtimeMock.socketState = "closed";
    await act(async () => {
      await fireStatus("CHANNEL_ERROR", new Error("socket closed: 1006"));
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(RESUME_RECOVERY_DELAY_MS + 10);
    });
    expect(realtimeMock.connect).toHaveBeenCalledTimes(1);
  });

  it("waits longer between rebuilds the longer the outage lasts", async () => {
    // Half the random spread: every wait is the delay plus 10 %.
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    await mountSubscribed();
    channelMock.state = "errored";
    await act(async () => {
      await fireStatus("CHANNEL_ERROR", new Error("heartbeat timeout"));
    });
    const rebuilds = () => logs("realtime_recovery").length;
    const advance = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    };

    await advance(REALTIME_RECOVERY_GRACE_MS + 10); // check 1: the library may still rejoin
    expect(rebuilds()).toBe(0);
    await advance(16_500); // check 2, 15 s + 10 %
    expect(rebuilds()).toBe(1);
    await advance(33_000); // check 3, 30 s + 10 %
    expect(rebuilds()).toBe(2);
    await advance(65_000); // check 4 is 66 s after check 3, not 30 s
    expect(rebuilds()).toBe(2);
    await advance(1_000);
    expect(rebuilds()).toBe(3);
    await advance(131_000); // then 132 s, the ceiling
    expect(rebuilds()).toBe(3);
    await advance(1_000);
    expect(rebuilds()).toBe(4);
    expect(logs("realtime_recovery").map((call) => call[2].action)).toEqual([
      "rebuild",
      "rebuild",
      "rebuild",
      "rebuild",
    ]);
  });

  it("waits while the device is offline and tries again when the network is back", async () => {
    await mountSubscribed();
    realtimeMock.socketState = "closed";
    channelMock.state = "errored";
    setOnline(false);
    await act(async () => {
      await fireStatus("CHANNEL_ERROR", new Error("socket closed: 1006"));
    });
    expect(logs("realtime_disconnect")[0]![2]).toMatchObject({ online: "false" });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    // No reopening, no rebuilding and no log line while there is no network.
    expect(realtimeMock.connect).not.toHaveBeenCalled();
    expect(supabaseMock.removeChannel).not.toHaveBeenCalled();
    expect(logs("realtime_recovery")).toHaveLength(0);

    await act(async () => {
      setOnline(true);
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(RESUME_RECOVERY_DELAY_MS + 10);
    });
    expect(realtimeMock.connect).toHaveBeenCalledTimes(1);
    expect(logs("realtime_recovery")[0]![2]).toMatchObject({
      action: "connect",
      attempt: "1",
      online: "true",
    });
  });

  it("does not take back the old buzz channel while a rebuild waits for it to leave", async () => {
    // A game with Broadcast buzz locks, so the hook also opens the buzz: channel.
    const game = { ...before, buzz_revision: 1 };
    setHydrate({ game, teams: [team1, team2], rounds: [round2] });
    const broadcast = () => {
      const ch = { ...channelMock, on: vi.fn(), subscribe: vi.fn() };
      ch.on.mockReturnValue(ch);
      ch.subscribe.mockReturnValue(ch);
      return ch;
    };
    // Built in this order: game, buzz, then after the rebuild game, buzz.
    supabaseMock.channel
      .mockReturnValueOnce(channelMock)
      .mockReturnValueOnce(broadcast())
      .mockReturnValueOnce(channelMock)
      .mockReturnValueOnce(broadcast());
    const { result } = renderHook(() => useGameChannel("ABCDEF"));
    await act(async () => {
      await fireSubscribed();
    });
    await waitFor(() => expect(buzzChannelsBuilt()).toBe(1));

    channelMock.state = "errored";
    await act(async () => {
      await fireStatus("CHANNEL_ERROR", new Error("heartbeat timeout"));
    });
    // Leaving takes a server round trip; realtime-js keeps the leaving channel
    // in its list and hands it back for the same topic until it is gone.
    let leave!: () => void;
    const left = new Promise<void>((resolve) => {
      leave = resolve;
    });
    supabaseMock.removeChannel
      .mockImplementationOnce(() => left)
      .mockImplementationOnce(() => left);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REALTIME_RECOVERY_GRACE_MS + 10);
      await vi.advanceTimersByTimeAsync(maxWait(1)); // check 2: rebuild
    });
    expect(supabaseMock.removeChannel).toHaveBeenCalledTimes(2);

    // A snapshot lands while the old channels are still leaving.
    await act(async () => {
      await result.current.refresh();
    });
    expect(buzzChannelsBuilt()).toBe(1);

    // Once they are gone, the rebuild opens a new game channel and buzz channel.
    await act(async () => {
      leave();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(buzzChannelsBuilt()).toBe(2);
    expect(channelTopics().slice(-2)).toEqual(["game:ABCDEF", "buzz:ABCDEF"]);
  });

  it("stops recovering once unmounted", async () => {
    const { unmount } = await mountSubscribed();
    realtimeMock.socketState = "closed";
    await act(async () => {
      await fireStatus("CHANNEL_ERROR", new Error("socket closed: 1006"));
    });
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REALTIME_RECOVERY_GRACE_MS * 4);
    });
    expect(realtimeMock.connect).not.toHaveBeenCalled();
  });
});

describe("realtimeRecoveryDelay", () => {
  it("backs off to a 120 s ceiling", () => {
    expect(realtimeRecoveryDelay(1)).toBe(15_000);
    expect(realtimeRecoveryDelay(2)).toBe(30_000);
    expect(realtimeRecoveryDelay(3)).toBe(60_000);
    expect(realtimeRecoveryDelay(4)).toBe(120_000);
    expect(realtimeRecoveryDelay(9)).toBe(120_000);
  });
});
