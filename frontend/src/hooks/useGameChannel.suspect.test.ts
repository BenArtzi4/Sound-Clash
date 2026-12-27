// A Realtime socket can die without closing: the page still says "subscribed",
// no frame arrives, and realtime-js only notices at its next unanswered
// heartbeat. Production, 24-26 December 2026: 9 of 13 stuck-buzzer warnings
// came from such a socket, and one host could not see a real buzz for 20 s.
//
// The database is still reachable over REST the whole time. So once a snapshot
// shows a buzz or a round that Realtime never delivered, the hook stops
// trusting the socket and reads the game every few seconds, until a frame
// proves the socket alive, the channel rejoins, or the watch runs out.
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
  STALE_LOCK_CONFIRM_MS,
  SUSPECT_RESYNC_INTERVAL_MS,
  SUSPECT_WATCH_MS,
  useGameChannel,
} from "./useGameChannel";
import {
  fireBroadcast,
  fireGame,
  fireStatus,
  fireSubscribed,
  fireTeam,
  makeActiveGame,
  makePayload,
  makeRound,
  makeTeam,
  resetSupabaseMock,
  setHydrate,
  supabaseMock,
} from "../test/supabaseMock";

const TS = "2026-05-05T12:00:05.000Z";
const round3 = makeRound({ id: "r3", round_number: 3 });
const open = makeActiveGame({ status: "playing", round_number: 3, current_round_id: "r3" });
const lockedByUs = { ...open, buzzed_team_id: "team-1", locked_at: "2026-05-05T12:01:00.000Z" };
const team1 = makeTeam({ id: "team-1" });

// How many snapshots the hook has read (each one reads the three tables).
function snapshots(): number {
  return supabaseMock.from.mock.calls.length / 3;
}

beforeEach(() => {
  resetSupabaseMock();
  telemetry.log.mockClear();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
});

async function mountOpenRound() {
  setHydrate({ game: open, teams: [team1], rounds: [round3] });
  const hook = renderHook(() => useGameChannel("ABCDEF"));
  await act(async () => {
    await fireSubscribed();
  });
  await waitFor(() => expect(hook.result.current.state?.game.round_number).toBe(3));
  return hook;
}

// The phone won the buzz over REST and asked for the game (useBuzzer does this
// when Realtime does not echo its lock). The snapshot shows the lock; Realtime
// stays silent for the whole confirm wait.
async function learnOwnLockOverRestOnly(hook: Awaited<ReturnType<typeof mountOpenRound>>) {
  setHydrate({ game: lockedByUs, teams: [team1], rounds: [round3] });
  await act(async () => {
    await hook.result.current.refresh();
  });
  expect(hook.result.current.state?.game.buzzed_team_id).toBe("team-1");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(STALE_LOCK_CONFIRM_MS);
  });
}

describe("useGameChannel - a socket that went silent", () => {
  it("re-arms the buzzer within seconds when the release of a lock learned over REST is lost too", async () => {
    const hook = await mountOpenRound();
    await learnOwnLockOverRestOnly(hook);

    // The host presses Wrong. This phone gets no frame for it.
    setHydrate({ game: open, teams: [team1], rounds: [round3] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SUSPECT_RESYNC_INTERVAL_MS + 100);
    });
    // Without the watch the dead button would last until the 15 s lock poll.
    expect(SUSPECT_RESYNC_INTERVAL_MS).toBeLessThan(LOCKED_RESYNC_INTERVAL_MS);
    expect(hook.result.current.state?.game.buzzed_team_id).toBeNull();
  });

  it("shows a host a buzz within seconds once its socket is known to be silent", async () => {
    // The host console held a lock, and the poll (not Realtime) cleared it.
    setHydrate({ game: lockedByUs, teams: [team1], rounds: [round3] });
    const hook = renderHook(() => useGameChannel("ABCDEF"));
    await act(async () => {
      await fireSubscribed();
    });
    setHydrate({ game: open, teams: [team1], rounds: [round3] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOCKED_RESYNC_INTERVAL_MS + 100);
    });
    expect(hook.result.current.state?.game.buzzed_team_id).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STALE_LOCK_CONFIRM_MS);
    });

    // A team buzzes. No lock is held locally, so before this the host would
    // have waited for the 60 s poll or the heartbeat timeout.
    setHydrate({ game: lockedByUs, teams: [team1], rounds: [round3] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SUSPECT_RESYNC_INTERVAL_MS + 100);
    });
    expect(hook.result.current.state?.game.buzzed_team_id).toBe("team-1");
  });

  it("also watches after a round advance that Realtime never delivered", async () => {
    const hook = await mountOpenRound();
    const round4 = makeRound({ id: "r4", round_number: 4 });
    const next = { ...open, round_number: 4, current_round_id: "r4" };
    setHydrate({ game: next, teams: [team1], rounds: [round3, round4] });
    await act(async () => {
      await hook.result.current.refresh();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STALE_LOCK_CONFIRM_MS);
    });
    const before = snapshots();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SUSPECT_RESYNC_INTERVAL_MS + 100);
    });
    expect(snapshots()).toBe(before + 1);
  });

  it("does not start the watch when Realtime delivers the change", async () => {
    const hook = await mountOpenRound();
    setHydrate({ game: lockedByUs, teams: [team1], rounds: [round3] });
    await act(async () => {
      await hook.result.current.refresh();
    });
    // The lock's frame was only a little behind the snapshot.
    act(() => {
      fireGame(makePayload("active_games", "UPDATE", { new: lockedByUs }, TS));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STALE_LOCK_CONFIRM_MS);
    });
    const before = snapshots();
    // Two fast ticks pass; the lock is held, so only the 15 s poll may run.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * SUSPECT_RESYNC_INTERVAL_MS - 200);
    });
    expect(snapshots()).toBe(before);
  });

  it("does not start the watch when any other frame arrives in the confirm wait", async () => {
    const hook = await mountOpenRound();
    setHydrate({ game: lockedByUs, teams: [team1], rounds: [round3] });
    await act(async () => {
      await hook.result.current.refresh();
    });
    // Not the lock's own frame, but a dead socket would not have brought it.
    act(() => {
      fireTeam(makePayload("game_teams", "UPDATE", { new: { ...team1, score: 5 } }, TS));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STALE_LOCK_CONFIRM_MS);
    });
    const before = snapshots();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * SUSPECT_RESYNC_INTERVAL_MS - 200);
    });
    expect(snapshots()).toBe(before);
  });

  // If Realtime is down for everybody, every page is in a known outage: fast
  // polls there would triple the REST load at the worst moment.
  it("keeps the 15 s cadence during a known outage", async () => {
    const hook = await mountOpenRound();
    await learnOwnLockOverRestOnly(hook); // the watch is running
    await act(async () => {
      await fireStatus("CHANNEL_ERROR", new Error("socket closed: 1006"));
    });
    const before = snapshots();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * LOCKED_RESYNC_INTERVAL_MS);
    });
    expect(snapshots() - before).toBeLessThanOrEqual(2);
    expect(snapshots() - before).toBeGreaterThanOrEqual(1);
  });

  it("does not start the watch when nothing differed", async () => {
    const hook = await mountOpenRound();
    await act(async () => {
      await hook.result.current.refresh();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STALE_LOCK_CONFIRM_MS);
    });
    const before = snapshots();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * SUSPECT_RESYNC_INTERVAL_MS);
    });
    expect(snapshots()).toBe(before);
  });

  describe("the watch ends", () => {
    async function startWatch() {
      const hook = await mountOpenRound();
      await learnOwnLockOverRestOnly(hook);
      // Release it in the database so the lock-held poll is out of the picture.
      setHydrate({ game: open, teams: [team1], rounds: [round3] });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SUSPECT_RESYNC_INTERVAL_MS + 100);
      });
      expect(hook.result.current.state?.game.buzzed_team_id).toBeNull();
      return hook;
    }

    // After `prove`, fast ticks must not read the game any more.
    async function expectQuietAfter(prove: () => void | Promise<void>) {
      await startWatch();
      await act(async () => {
        await prove();
      });
      const before = snapshots();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2 * SUSPECT_RESYNC_INTERVAL_MS);
      });
      expect(snapshots()).toBe(before);
    }

    it("when a table frame arrives", async () => {
      await expectQuietAfter(() => {
        fireTeam(makePayload("game_teams", "UPDATE", { new: { ...team1, score: 5 } }, TS));
      });
    });

    it("when a broadcast frame arrives", async () => {
      await expectQuietAfter(() => {
        fireBroadcast("song_loading", { round_number: 3 });
      });
    });

    it("when the channel rejoins", async () => {
      await startWatch();
      await act(async () => {
        await fireSubscribed();
      });
      const before = snapshots();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2 * SUSPECT_RESYNC_INTERVAL_MS);
      });
      expect(snapshots()).toBe(before);
    });

    it("by itself after SUSPECT_WATCH_MS without new evidence", async () => {
      await startWatch();
      // Every fast poll that finds nothing new leaves the deadline alone.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SUSPECT_WATCH_MS + STALE_LOCK_CONFIRM_MS);
      });
      const before = snapshots();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2 * SUSPECT_RESYNC_INTERVAL_MS);
      });
      expect(snapshots()).toBe(before);
    });
  });
});
