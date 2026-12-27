import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/supabase", async () => {
  const mod = await import("../test/supabaseMock");
  return { supabase: mod.supabaseMock };
});

import { PROVISIONAL_LOCK_TTL_MS, UNCONFIRMED_LOCK_REFRESH_MS, useBuzzer } from "./useBuzzer";
import {
  makeActiveGame,
  makeTeam,
  resetSupabaseMock,
  setRpcResponse,
  supabaseMock,
} from "../test/supabaseMock";
import { RpcError } from "../lib/rpcError";
import type { GameState } from "../lib/types";

beforeEach(() => {
  resetSupabaseMock();
});

afterEach(() => {
  vi.clearAllMocks();
});

function buildState(
  overrides: Partial<{
    status: "waiting" | "playing" | "ended";
    buzzedTeamId: string | null;
    roundNumber: number;
    roundId: string | null;
  }> = {},
): GameState {
  const game = makeActiveGame({
    status: overrides.status ?? "playing",
    buzzed_team_id: overrides.buzzedTeamId ?? null,
    round_number: overrides.roundNumber ?? 1,
    current_round_id:
      overrides.roundId === undefined ? `round-${overrides.roundNumber ?? 1}` : overrides.roundId,
  });
  const team = makeTeam();
  return {
    game,
    teams: new Map([[team.id, team]]),
    rounds: [],
    currentRound: null,
  };
}

describe("useBuzzer", () => {
  it("calls rpc('buzz_in') with the game, team, and displayed round", async () => {
    const state = buildState();
    const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", state));
    await act(async () => {
      await result.current.buzz();
    });
    expect(supabaseMock.rpc).toHaveBeenCalledWith("buzz_in", {
      p_game_code: "ABCDEF",
      p_team_id: "team-1",
      p_round_id: "round-1",
    });
  });

  it("does not send an unbound buzz if the round ID is unavailable", async () => {
    const state = buildState({ roundId: null });
    const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", state));
    await act(async () => {
      await result.current.buzz();
    });
    expect(supabaseMock.rpc).not.toHaveBeenCalled();
  });

  it("does not call rpc when game status is not playing", async () => {
    const state = buildState({ status: "waiting" });
    const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", state));
    await act(async () => {
      await result.current.buzz();
    });
    expect(supabaseMock.rpc).not.toHaveBeenCalled();
  });

  it("does not call rpc when game is already locked by someone", async () => {
    const state = buildState({ buzzedTeamId: "team-2" });
    const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", state));
    expect(result.current.isLocked).toBe(true);
    expect(result.current.lockedByMe).toBe(false);
    await act(async () => {
      await result.current.buzz();
    });
    expect(supabaseMock.rpc).not.toHaveBeenCalled();
  });

  it("reports lockedByMe when own team holds the lock", () => {
    const state = buildState({ buzzedTeamId: "team-1" });
    const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", state));
    expect(result.current.lockedByMe).toBe(true);
  });

  it("captures rpc errors", async () => {
    setRpcResponse({ data: null, error: { message: "boom" } });
    const state = buildState();
    const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", state));
    await act(async () => {
      await result.current.buzz();
    });
    // The buzz path now throws the shared RpcError (uniform with the manager
    // RPCs) instead of the raw PostgREST error object.
    expect(result.current.error).toBeInstanceOf(RpcError);
    expect(result.current.error?.message).toBe("boom");
  });

  it("paints an optimistic winner lock the instant buzz_in resolves", async () => {
    // buzz_in RETURNS (locked, locked_team_id, locked_at) as a one-row array.
    setRpcResponse({
      data: [{ locked: true, locked_team_id: "team-1", locked_at: "2026-05-05T12:00:00Z" }],
      error: null,
    });
    const state = buildState();
    const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", state));
    expect(result.current.isLocked).toBe(false);
    await act(async () => {
      await result.current.buzz();
    });
    // No Realtime UPDATE has landed (state prop unchanged), yet the button is
    // already locked to us from the RPC result alone.
    expect(result.current.isLocked).toBe(true);
    expect(result.current.lockedByMe).toBe(true);
    expect(result.current.lockedTeamId).toBe("team-1");
  });

  it.each(["clear", "advance"])(
    "does not restore a lock when the RPC resolves after a %s",
    async (transition) => {
      let resolveRpc!: (response: { data: unknown; error: null }) => void;
      supabaseMock.rpc.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRpc = resolve;
          }),
      );
      const { result, rerender } = renderHook(({ gs }) => useBuzzer("ABCDEF", "team-1", gs), {
        initialProps: { gs: buildState() },
      });

      let buzz!: Promise<void>;
      act(() => {
        buzz = result.current.buzz();
      });
      if (transition === "clear") {
        rerender({ gs: buildState({ buzzedTeamId: "team-1" }) });
        expect(result.current.lockedByMe).toBe(true);
        rerender({ gs: buildState() });
      } else {
        rerender({ gs: buildState({ roundNumber: 2 }) });
      }

      await act(async () => {
        resolveRpc({
          data: [{ locked: true, locked_team_id: "team-1", locked_at: "2026-05-05T12:00:00Z" }],
          error: null,
        });
        await buzz;
      });

      expect(result.current.isBuzzing).toBe(false);
      expect(result.current.lockedTeamId).toBeNull();
    },
  );

  it("paints an optimistic locked-other lock when we lose the race", async () => {
    setRpcResponse({
      data: [{ locked: false, locked_team_id: "team-2", locked_at: "2026-05-05T12:00:00Z" }],
      error: null,
    });
    const state = buildState();
    const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", state));
    await act(async () => {
      await result.current.buzz();
    });
    expect(result.current.isLocked).toBe(true);
    expect(result.current.lockedByMe).toBe(false);
    expect(result.current.lockedTeamId).toBe("team-2");
  });

  it("rolls the optimistic lock back when the RPC errors", async () => {
    setRpcResponse({ data: null, error: { message: "boom" } });
    const state = buildState();
    const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", state));
    await act(async () => {
      await result.current.buzz();
    });
    expect(result.current.error).not.toBeNull();
    // No provisional lock is left behind, so the player can retry.
    expect(result.current.isLocked).toBe(false);
    expect(result.current.lockedTeamId).toBeNull();
  });

  it("lets the Realtime lock override a wrong optimistic guess", async () => {
    setRpcResponse({
      data: [{ locked: true, locked_team_id: "team-1", locked_at: "2026-05-05T12:00:00Z" }],
      error: null,
    });
    const { result, rerender } = renderHook(({ gs }) => useBuzzer("ABCDEF", "team-1", gs), {
      initialProps: { gs: buildState() },
    });
    await act(async () => {
      await result.current.buzz();
    });
    expect(result.current.lockedByMe).toBe(true);
    // The authoritative Realtime UPDATE says team-2 actually holds the lock.
    // The provisional guess must be dropped and the DB truth win.
    rerender({ gs: buildState({ buzzedTeamId: "team-2" }) });
    expect(result.current.lockedByMe).toBe(false);
    expect(result.current.lockedTeamId).toBe("team-2");
  });

  it("reports state correctly when gameState is null", async () => {
    const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", null));
    expect(result.current.isLocked).toBe(false);
    expect(result.current.lockedByMe).toBe(false);
    await act(async () => {
      await result.current.buzz();
    });
    expect(supabaseMock.rpc).not.toHaveBeenCalled();
  });

  it("asks for a refresh when buzz_in names no winner, since the displayed round is over", async () => {
    // Migration 064: a press for a round that has ended returns no winner.
    setRpcResponse({
      data: [{ locked: false, locked_team_id: null, locked_at: null }],
      error: null,
    });
    const refresh = vi.fn(() => Promise.resolve());
    const state = buildState({ roundNumber: 5 });
    const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", state, refresh));
    await act(async () => {
      await result.current.buzz();
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    // The press belonged to the old round, so it is not sent again.
    expect(supabaseMock.rpc).toHaveBeenCalledTimes(1);
    expect(result.current.isLocked).toBe(false);
    expect(result.current.isBuzzing).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it.each([
    ["won", "team-1"],
    ["lost", "team-2"],
  ])("does not refresh right away when buzz_in names the winner (%s)", async (_outcome, winner) => {
    setRpcResponse({
      data: [{ locked: winner === "team-1", locked_team_id: winner, locked_at: "2026-12-22" }],
      error: null,
    });
    const refresh = vi.fn(() => Promise.resolve());
    const state = buildState();
    const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", state, refresh));
    await act(async () => {
      await result.current.buzz();
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does not refresh when the new round arrived while the press was in flight", async () => {
    let answer: (value: unknown) => void = () => undefined;
    supabaseMock.rpc.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }) as never,
    );
    const refresh = vi.fn(() => Promise.resolve());
    const { result, rerender } = renderHook(
      ({ state }: { state: GameState }) => useBuzzer("ABCDEF", "team-1", state, refresh),
      { initialProps: { state: buildState({ roundNumber: 5 }) } },
    );
    let press: Promise<void> = Promise.resolve();
    act(() => {
      press = result.current.buzz();
    });
    rerender({ state: buildState({ roundNumber: 6 }) });
    await act(async () => {
      answer({ data: [{ locked: false, locked_team_id: null, locked_at: null }], error: null });
      await press;
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("blocks double-press while a buzz is in flight", async () => {
    let resolveRpc: (v: { data: unknown; error: null }) => void = () => {};
    supabaseMock.rpc.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRpc = resolve;
        }),
    );
    const state = buildState();
    const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", state));
    void result.current.buzz();
    void result.current.buzz();
    await waitFor(() => expect(result.current.isBuzzing).toBe(true));
    expect(supabaseMock.rpc).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveRpc({ data: [], error: null });
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.isBuzzing).toBe(false));
  });
});

// Regression coverage for issue #261: a provisional (optimistic) lock painted
// from buzz_in strands the button on "SOMEONE ELSE BUZZED" forever if the
// client misses BOTH the authoritative lock event and its release during a
// WS-only outage (WebSocket down, REST up -- the #254 "reconnecting" state).
// The authoritative lock stays null->null from this tab's view, so the only
// pre-existing reconciler (the realtimeLock effect) never fires. The fix adds
// a round-advance reconciler and a TTL backstop; these tests pin both, and the
// TTL case fails before the fix (the guess never clears) and passes after.
describe("useBuzzer — provisional lock reconciliation (#261)", () => {
  it("re-arms the button within the TTL when the client missed both the lock and its release", async () => {
    vi.useFakeTimers();
    try {
      // We press and LOSE: buzz_in returns team-2 as the definitive winner.
      setRpcResponse({
        data: [{ locked: false, locked_team_id: "team-2", locked_at: "2026-05-05T12:00:00Z" }],
        error: null,
      });
      const state = buildState({ buzzedTeamId: null });
      const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", state));
      await act(async () => {
        await result.current.buzz();
      });
      // Optimistic paint: "SOMEONE ELSE BUZZED", team-2 got it first.
      expect(result.current.isLocked).toBe(true);
      expect(result.current.lockedByMe).toBe(false);
      expect(result.current.lockedTeamId).toBe("team-2");

      // The authoritative lock never changes from this tab's view (the client
      // missed the lock event AND its release over the dead socket), so neither
      // reconciler fires. Just before the TTL the guess is still held.
      act(() => {
        vi.advanceTimersByTime(PROVISIONAL_LOCK_TTL_MS - 1);
      });
      expect(result.current.isLocked).toBe(true);

      // At the TTL the provisional self-expires and the button re-arms to idle.
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(result.current.isLocked).toBe(false);
      expect(result.current.lockedTeamId).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the provisional on a round advance even when the authoritative lock never changed", async () => {
    setRpcResponse({
      data: [{ locked: false, locked_team_id: "team-2", locked_at: "2026-05-05T12:00:00Z" }],
      error: null,
    });
    const { result, rerender } = renderHook(({ gs }) => useBuzzer("ABCDEF", "team-1", gs), {
      initialProps: { gs: buildState({ buzzedTeamId: null, roundNumber: 1 }) },
    });
    await act(async () => {
      await result.current.buzz();
    });
    expect(result.current.lockedTeamId).toBe("team-2");

    // The round advances (round_number 1 -> 2) with buzzed_team_id still null
    // from this tab's view -- it missed the advance UPDATE that nulled the lock,
    // but round_number moving proves the prior round (and its lock) is over.
    rerender({ gs: buildState({ buzzedTeamId: null, roundNumber: 2 }) });
    expect(result.current.isLocked).toBe(false);
    expect(result.current.lockedTeamId).toBeNull();
  });

  it("keeps the optimistic winner paint through the fan-out window and lets the real lock confirm it", async () => {
    vi.useFakeTimers();
    try {
      // We press and WIN: provisional = ourselves.
      setRpcResponse({
        data: [{ locked: true, locked_team_id: "team-1", locked_at: "2026-05-05T12:00:00Z" }],
        error: null,
      });
      const { result, rerender } = renderHook(({ gs }) => useBuzzer("ABCDEF", "team-1", gs), {
        initialProps: { gs: buildState({ buzzedTeamId: null }) },
      });
      await act(async () => {
        await result.current.buzz();
      });
      expect(result.current.lockedByMe).toBe(true);

      // Partway through the fan-out window, before any Realtime echo: the
      // provisional must still hold (the TTL has NOT fired) so the happy-path
      // "YOU BUZZED" paint is never prematurely dropped.
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(result.current.lockedByMe).toBe(true);

      // The real Realtime lock lands (buzzed_team_id = us). Advancing well past
      // the TTL must NOT clear it: once the authoritative lock holds, the
      // provisional TTL is irrelevant and the button stays "YOU BUZZED".
      rerender({ gs: buildState({ buzzedTeamId: "team-1" }) });
      act(() => {
        vi.advanceTimersByTime(PROVISIONAL_LOCK_TTL_MS * 2);
      });
      expect(result.current.lockedByMe).toBe(true);
      expect(result.current.lockedTeamId).toBe("team-1");
    } finally {
      vi.useRealTimers();
    }
  });
});

// buzz_in answered over REST, but the lock's Realtime echo did not come. On a
// socket that died without closing it never will (production, 24 December
// 2026: a team that had WON the buzz saw "YOU BUZZED" go back to "BUZZ" after
// 2.5 s and pressed three times, while the database held its lock). The
// database is one request away, so the hook asks it before the guess expires.
describe("useBuzzer - a lock that Realtime does not echo", () => {
  const won = {
    data: [{ locked: true, locked_team_id: "team-1", locked_at: "2026-05-05T12:00:00Z" }],
    error: null,
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the game once, before the guess expires, and keeps YOU BUZZED from the database", async () => {
    setRpcResponse(won);
    const refresh = vi.fn(() => Promise.resolve());
    const { result, rerender } = renderHook(
      ({ gs }) => useBuzzer("ABCDEF", "team-1", gs, refresh),
      { initialProps: { gs: buildState({ buzzedTeamId: null }) } },
    );
    await act(async () => {
      await result.current.buzz();
    });
    expect(result.current.lockedByMe).toBe(true);

    act(() => {
      vi.advanceTimersByTime(UNCONFIRMED_LOCK_REFRESH_MS - 1);
    });
    expect(refresh).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    // Asked while the guess still shows: the button does not flip in between.
    expect(UNCONFIRMED_LOCK_REFRESH_MS).toBeLessThan(PROVISIONAL_LOCK_TTL_MS);
    expect(result.current.lockedByMe).toBe(true);

    // The snapshot brings the lock; it now holds without the guess.
    rerender({ gs: buildState({ buzzedTeamId: "team-1" }) });
    act(() => {
      vi.advanceTimersByTime(PROVISIONAL_LOCK_TTL_MS * 2);
    });
    expect(result.current.lockedByMe).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("asks for a lost race too (someone else holds the lock)", async () => {
    setRpcResponse({
      data: [{ locked: false, locked_team_id: "team-2", locked_at: "2026-05-05T12:00:00Z" }],
      error: null,
    });
    const refresh = vi.fn(() => Promise.resolve());
    const state = buildState({ buzzedTeamId: null });
    const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", state, refresh));
    await act(async () => {
      await result.current.buzz();
    });
    act(() => {
      vi.advanceTimersByTime(UNCONFIRMED_LOCK_REFRESH_MS);
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("does not read the game when the echo arrives in time", async () => {
    setRpcResponse(won);
    const refresh = vi.fn(() => Promise.resolve());
    const { result, rerender } = renderHook(
      ({ gs }) => useBuzzer("ABCDEF", "team-1", gs, refresh),
      { initialProps: { gs: buildState({ buzzedTeamId: null }) } },
    );
    await act(async () => {
      await result.current.buzz();
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    rerender({ gs: buildState({ buzzedTeamId: "team-1" }) });
    act(() => {
      vi.advanceTimersByTime(PROVISIONAL_LOCK_TTL_MS * 2);
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does not read the game when the round moved on first", async () => {
    setRpcResponse(won);
    const refresh = vi.fn(() => Promise.resolve());
    const { result, rerender } = renderHook(
      ({ gs }) => useBuzzer("ABCDEF", "team-1", gs, refresh),
      { initialProps: { gs: buildState({ buzzedTeamId: null, roundNumber: 1 }) } },
    );
    await act(async () => {
      await result.current.buzz();
    });
    rerender({ gs: buildState({ buzzedTeamId: null, roundNumber: 2 }) });
    act(() => {
      vi.advanceTimersByTime(PROVISIONAL_LOCK_TTL_MS * 2);
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("asks on time even when the page hands it a new refresh function on every render", async () => {
    setRpcResponse(won);
    const refresh = vi.fn(() => Promise.resolve());
    const state = buildState({ buzzedTeamId: null });
    const { result, rerender } = renderHook(() =>
      useBuzzer("ABCDEF", "team-1", state, () => refresh()),
    );
    await act(async () => {
      await result.current.buzz();
    });
    // Re-renders must not restart the wait.
    for (let elapsed = 0; elapsed < UNCONFIRMED_LOCK_REFRESH_MS; elapsed += 250) {
      act(() => {
        vi.advanceTimersByTime(250);
      });
      rerender();
    }
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("still expires the guess when the database shows no lock (#261)", async () => {
    setRpcResponse(won);
    const refresh = vi.fn(() => Promise.resolve());
    const state = buildState({ buzzedTeamId: null });
    const { result } = renderHook(() => useBuzzer("ABCDEF", "team-1", state, refresh));
    await act(async () => {
      await result.current.buzz();
    });
    act(() => {
      vi.advanceTimersByTime(PROVISIONAL_LOCK_TTL_MS);
    });
    expect(result.current.isLocked).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
