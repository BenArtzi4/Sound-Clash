import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/supabase", async () => {
  const mod = await import("../test/supabaseMock");
  return { supabase: mod.supabaseMock };
});

import { selectNextSongDirect } from "./useSelectNextSong";
import { RpcError } from "./useManagerActions";
import { resetSupabaseMock, setRpcResponse, supabaseMock } from "../test/supabaseMock";
import { removeAbortSignalTimeout } from "../test/oldEngine";

const TOKEN = "11111111-1111-1111-1111-111111111111";

function row(overrides: Record<string, unknown> = {}) {
  return {
    round_id: "r-1",
    round_number: 1,
    song_id: "s-1",
    song_title: "Bohemian Rhapsody",
    song_artist: "Queen",
    youtube_id: "abcdefghijk",
    start_time: 0,
    is_soundtrack: false,
    release_year: 1975,
    ...overrides,
  };
}

beforeEach(() => {
  resetSupabaseMock();
});

describe("selectNextSongDirect", () => {
  it("calls select_next_song with the manager token and a null p_song_id by default", async () => {
    setRpcResponse({ data: [row()], error: null });

    const result = await selectNextSongDirect("ABCDEF", TOKEN, 0);

    expect(result.round_id).toBe("r-1");
    expect(result.round_number).toBe(1);
    expect(result.song.id).toBe("s-1");
    expect(result.song.title).toBe("Bohemian Rhapsody");
    expect(result.song.artist).toBe("Queen");
    expect(result.song.is_soundtrack).toBe(false);
    expect(supabaseMock.rpc).toHaveBeenCalledWith("select_next_song", {
      p_game_code: "ABCDEF",
      p_manager_token: TOKEN,
      p_song_id: null,
      p_expected_round: 0,
    });
  });

  it("forwards an peeked song ID and its expected round", async () => {
    setRpcResponse({ data: [row({ song_id: "s-peek" })], error: null });
    await selectNextSongDirect("ABCDEF", TOKEN, 3, "s-peek");
    expect(supabaseMock.rpc).toHaveBeenCalledWith("select_next_song", {
      p_game_code: "ABCDEF",
      p_manager_token: TOKEN,
      p_song_id: "s-peek",
      p_expected_round: 3,
    });
  });

  it("throws RpcError carrying the PL/pgSQL message and sqlstate on a wrong token", async () => {
    setRpcResponse({
      data: null,
      error: { message: "manager_token_required", code: "28000" },
    });
    await expect(selectNextSongDirect("ABCDEF", "wrong-token", 0)).rejects.toMatchObject({
      name: "RpcError",
      message: "manager_token_required",
      sqlstate: "28000",
    });
  });

  it("bounds the round request and reports an abort as a timeout", async () => {
    const signal = AbortSignal.abort();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);
    setRpcResponse({ data: null, error: { message: "Aborted" } });
    try {
      await expect(selectNextSongDirect("ABCDEF", TOKEN, 0)).rejects.toThrow(
        /round response timed out/i,
      );
      expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000);
      expect(supabaseMock.rpc.mock.results[0]?.value.abortSignal).toHaveBeenCalledExactlyOnceWith(
        signal,
      );
    } finally {
      timeout.mockRestore();
    }
  });

  // AbortSignal.timeout is missing before Chrome 103, Safari 16 and Firefox 100.
  describe("on an engine without AbortSignal.timeout", () => {
    let restoreTimeout: () => void = () => undefined;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      restoreTimeout = removeAbortSignalTimeout();
    });

    afterEach(() => {
      restoreTimeout();
      vi.useRealTimers();
      // Drop a queued mockReturnValueOnce a failed test never used, so it
      // cannot leak into the next test.
      supabaseMock.rpc.mockReset();
    });

    it("sends the round request with a live signal and leaves no timer behind", async () => {
      setRpcResponse({ data: [row()], error: null });
      const result = await selectNextSongDirect("ABCDEF", TOKEN, 0);
      expect(result.round_number).toBe(1);
      const withSignal = supabaseMock.rpc.mock.results[0]?.value.abortSignal as unknown as {
        mock: { calls: [AbortSignal][] };
      };
      const passed = withSignal.mock.calls[0]?.[0];
      expect(passed).toBeInstanceOf(AbortSignal);
      expect(passed?.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });

    // postgrest-js resolves an aborted request with an error whatever the
    // abort reason was, so this covers engines that drop the reason too.
    it("still gives up after 10 s and reports the round timeout", async () => {
      const unanswered = new Promise<{ data: unknown; error: { message: string } | null }>(
        () => undefined,
      );
      supabaseMock.rpc.mockReturnValueOnce(
        Object.assign(unanswered, {
          abortSignal: (signal: AbortSignal) =>
            new Promise<{ data: unknown; error: { message: string } | null }>((resolve) => {
              signal.addEventListener("abort", () =>
                resolve({
                  data: null,
                  error: { message: "AbortError: The user aborted a request." },
                }),
              );
            }),
        }),
      );
      let outcome: unknown = "pending";
      const settled = selectNextSongDirect("ABCDEF", TOKEN, 0).then(
        () => {
          outcome = "resolved";
        },
        (err: unknown) => {
          outcome = err;
        },
      );
      await vi.advanceTimersByTimeAsync(9_999);
      expect(outcome).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      await settled;
      expect(outcome).toBeInstanceOf(RpcError);
      expect((outcome as Error).message).toMatch(/round response timed out/i);
    });
  });

  it("throws RpcError when the pool is exhausted (no_more_songs)", async () => {
    setRpcResponse({
      data: null,
      error: { message: "no_more_songs", code: "22023" },
    });
    await expect(selectNextSongDirect("ABCDEF", TOKEN, 0)).rejects.toMatchObject({
      name: "RpcError",
      message: "no_more_songs",
    });
  });

  it("raises RpcError when PostgREST returns an empty array (no row from RETURNS TABLE)", async () => {
    setRpcResponse({ data: [], error: null });
    await expect(selectNextSongDirect("ABCDEF", TOKEN, 0)).rejects.toBeInstanceOf(RpcError);
  });

  it("passes through is_soundtrack=true for soundtrack rounds", async () => {
    setRpcResponse({ data: [row({ is_soundtrack: true })], error: null });
    const result = await selectNextSongDirect("ABCDEF", TOKEN, 0);
    expect(result.song.is_soundtrack).toBe(true);
  });

  it("passes the song's release_year through for the host's year chip (mig 050)", async () => {
    setRpcResponse({ data: [row()], error: null });
    const result = await selectNextSongDirect("ABCDEF", TOKEN, 0);
    expect(result.song.release_year).toBe(1975);
  });

  it("maps a missing release_year to null (database without mig 050)", async () => {
    const withoutYear: Record<string, unknown> = row();
    delete withoutYear.release_year;
    setRpcResponse({ data: [withoutYear], error: null });
    const result = await selectNextSongDirect("ABCDEF", TOKEN, 0);
    expect(result.song.release_year).toBeNull();
  });
});
