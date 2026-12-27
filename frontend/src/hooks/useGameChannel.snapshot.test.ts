// A snapshot read must not hang for ever, and the timer must not stack reads
// on top of each other. Production, December 2026: on a phone whose network
// was stuck each read hung for 40-90 s, and more than 25 were in flight at
// once, because the backstop started a new one on every tick.
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/supabase", async () => {
  const mod = await import("../test/supabaseMock");
  return { supabase: mod.supabaseMock };
});

import {
  BACKSTOP_WAIT_MS,
  LOCKED_RESYNC_INTERVAL_MS,
  SNAPSHOT_TIMEOUT_MS,
  STALE_LOCK_CONFIRM_MS,
  SUSPECT_RESYNC_INTERVAL_MS,
  useGameChannel,
} from "./useGameChannel";
import type { GameRound } from "../lib/types";
import { removeAbortSignalTimeout } from "../test/oldEngine";
import {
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
  setHydrateHangs,
  supabaseMock,
} from "../test/supabaseMock";

const round3 = makeRound({ id: "r3", round_number: 3 });
const open = makeActiveGame({ status: "playing", round_number: 3, current_round_id: "r3" });
const locked = { ...open, buzzed_team_id: "team-1", locked_at: "2026-05-05T12:01:00.000Z" };
const team1 = makeTeam({ id: "team-1" });

// How many snapshots the hook has started (each one reads the three tables).
function snapshots(): number {
  return supabaseMock.from.mock.calls.length / 3;
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

let restoreTimeout: () => void;

beforeEach(() => {
  resetSupabaseMock();
  vi.useFakeTimers();
  // Fake timers do not reach the native AbortSignal.timeout; the timer that
  // stands in for it on old engines (lib/timeoutSignal.ts) they do.
  restoreTimeout = removeAbortSignalTimeout();
});

afterEach(() => {
  restoreTimeout();
  vi.useRealTimers();
  Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
});

async function mountOpenRound() {
  setHydrate({ game: open, teams: [team1], rounds: [round3] });
  const hook = renderHook(() => useGameChannel("ABCDEF"));
  await act(async () => {
    await fireSubscribed();
  });
  expect(hook.result.current.state?.game.round_number).toBe(3);
  return hook;
}

// The next snapshot reads its game now but waits for its rounds until the
// returned function is called: an old answer that lands late.
function delayNextRoundsRead(rounds: GameRound[]): () => void {
  let finish!: () => void;
  const slow = new Promise<{ data: GameRound[]; error: null }>((resolve) => {
    finish = () => resolve({ data: rounds, error: null });
  });
  const from = supabaseMock.from.getMockImplementation()!;
  supabaseMock.from
    .mockImplementationOnce(from)
    .mockImplementationOnce(from)
    .mockImplementationOnce((table) => {
      const builder = from(table);
      builder.then = (onfulfilled) => slow.then(onfulfilled);
      return builder;
    });
  return finish;
}

// A lock that Realtime never delivered: the hook now polls every
// SUSPECT_RESYNC_INTERVAL_MS, faster than a stuck snapshot times out.
async function mountSuspect() {
  const hook = await mountOpenRound();
  setHydrate({ game: locked });
  await act(async () => {
    await hook.result.current.refresh();
  });
  await advance(STALE_LOCK_CONFIRM_MS);
  return hook;
}

// ... and its next backstop snapshot gets no answer.
async function mountWithStuckBackstop() {
  const hook = await mountSuspect();
  setHydrateHangs(true);
  const before = snapshots();
  await advance(SUSPECT_RESYNC_INTERVAL_MS);
  expect(snapshots()).toBe(before + 1);
  setHydrateHangs(false);
  return hook;
}

describe("useGameChannel - a snapshot that gets no answer", () => {
  it("fails after SNAPSHOT_TIMEOUT_MS and keeps live events queued for the next one", async () => {
    setHydrate({ game: open, teams: [team1], rounds: [round3] });
    setHydrateHangs(true);
    const { result } = renderHook(() => useGameChannel("ABCDEF"));
    await act(async () => {
      await fireSubscribed();
    });
    act(() => {
      fireTeam(makePayload("game_teams", "UPDATE", { new: { ...team1, score: 7 } }));
    });

    await advance(SNAPSHOT_TIMEOUT_MS - 10);
    expect(result.current.error).toBeNull();
    await advance(20);
    expect(result.current.error).toBeInstanceOf(Error);
    expect(result.current.state).toBeNull();

    // The next snapshot gets through; the event it held back lands on top.
    setHydrateHangs(false);
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.error).toBeNull();
    expect(result.current.state?.teams.get("team-1")?.score).toBe(7);
  });

  it("starts no second backstop snapshot while one is in flight, then goes on", async () => {
    await mountSuspect();
    setHydrateHangs(true);
    const before = snapshots();
    await advance(SUSPECT_RESYNC_INTERVAL_MS);
    expect(snapshots()).toBe(before + 1);
    // The next tick comes 5 s into the stuck read.
    await advance(SUSPECT_RESYNC_INTERVAL_MS);
    expect(snapshots()).toBe(before + 1);
    // The timer has waited BACKSTOP_WAIT_MS for its own read: it reads again.
    await advance(BACKSTOP_WAIT_MS - SUSPECT_RESYNC_INTERVAL_MS);
    expect(snapshots()).toBe(before + 2);
  });

  // The channel is back, but the read that brings what it missed is not. The
  // page says "subscribed" and shows an old round: it must not wait for the
  // quiet 60 s poll.
  describe("a rejoin whose snapshot gets no answer", () => {
    const round4 = makeRound({ id: "r4", round_number: 4 });
    const next = { ...open, round_number: 4, current_round_id: "r4" };

    async function rejoinWithStuckRead() {
      const hook = await mountOpenRound();
      await act(async () => {
        await fireStatus("CHANNEL_ERROR", new Error("socket closed: 1006"));
      });
      setHydrateHangs(true);
      await act(async () => {
        await fireSubscribed();
      });
      setHydrateHangs(false);
      setHydrate({ game: next, teams: [team1], rounds: [round3, round4] });
      return hook;
    }

    it("is read again within 15 s", async () => {
      const { result } = await rejoinWithStuckRead();
      expect(result.current.state?.game.round_number).toBe(3);
      await advance(LOCKED_RESYNC_INTERVAL_MS);
      expect(result.current.state?.game.round_number).toBe(4);
    });

    it("goes back to the quiet cadence once a snapshot is in", async () => {
      await rejoinWithStuckRead();
      await advance(LOCKED_RESYNC_INTERVAL_MS);
      // A frame proves the socket alive, so the suspect watch does not run.
      act(() => {
        fireTeam(makePayload("game_teams", "UPDATE", { new: { ...team1, score: 1 } }));
      });
      const before = snapshots();
      await advance(2 * LOCKED_RESYNC_INTERVAL_MS);
      expect(snapshots()).toBe(before);
    });

    it("is not settled by an older read that lands late", async () => {
      const hook = await mountOpenRound();
      // A read from before the drop, answered only after the rejoin's failed.
      setHydrate({ teams: [{ ...team1, score: 2 }] });
      const late = delayNextRoundsRead([round3]);
      await act(async () => {
        void hook.result.current.refresh();
        await vi.advanceTimersByTimeAsync(0);
      });
      setHydrateHangs(true);
      await act(async () => {
        await fireSubscribed();
      });
      await act(async () => {
        late();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(hook.result.current.state?.teams.get("team-1")?.score).toBe(2);
      setHydrateHangs(false);
      setHydrate({ game: next, teams: [team1], rounds: [round3, round4] });
      await advance(LOCKED_RESYNC_INTERVAL_MS);
      expect(hook.result.current.state?.game.round_number).toBe(4);
    });
  });

  // Every read somebody or something is waiting for goes out at once.
  describe("a stuck backstop snapshot holds up no other read:", () => {
    it("refresh()", async () => {
      const { result } = await mountWithStuckBackstop();
      setHydrate({ game: open });
      await act(async () => {
        await result.current.refresh();
      });
      expect(result.current.state?.game.buzzed_team_id).toBeNull();
    });

    it("the rejoin", async () => {
      const { result } = await mountWithStuckBackstop();
      setHydrate({ game: open });
      await act(async () => {
        await fireSubscribed();
      });
      expect(result.current.state?.game.buzzed_team_id).toBeNull();
    });

    it("the return to the page", async () => {
      const { result } = await mountWithStuckBackstop();
      setHydrate({ game: open });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(result.current.state?.game.buzzed_team_id).toBeNull();
    });

    it("the second look at a lock the snapshot says is gone", async () => {
      const { result } = await mountWithStuckBackstop();
      setHydrate({ game: open });
      const before = snapshots();
      await act(async () => {
        const read = result.current.refresh();
        fireGame(makePayload("active_games", "UPDATE", { new: locked }));
        await read;
      });
      expect(snapshots()).toBe(before + 2);
      expect(result.current.state?.game.buzzed_team_id).toBeNull();
    });
  });
});
