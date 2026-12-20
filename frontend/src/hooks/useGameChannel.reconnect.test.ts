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
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
  setHidden(false);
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

  it("reopens the socket itself when the library leaves it closed", async () => {
    await mountSubscribed();
    realtimeMock.socketState = "closed";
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
      await vi.advanceTimersByTimeAsync(realtimeRecoveryDelay(1) + 10);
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
  it("backs off to a 30 s ceiling", () => {
    expect(realtimeRecoveryDelay(1)).toBe(15_000);
    expect(realtimeRecoveryDelay(2)).toBe(30_000);
    expect(realtimeRecoveryDelay(9)).toBe(30_000);
  });
});
