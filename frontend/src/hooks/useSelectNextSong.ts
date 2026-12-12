// Manager "Next round" / "Start game" action: select_next_song called direct
// from the browser via Supabase PostgREST RPC, same pattern as useBuzzer and
// useManagerActions. Migration 022 moved the song picker + start_round
// composition (plus the manager-token check) into one PL/pgSQL function so
// the FastAPI hop is no longer needed for the most-pressed manager button.
//
// Latency before: ~500-900ms warm (two chained Render -> Frankfurt round-
// trips), 2-30s spike on a cold Render dyno.
// Latency after:  ~150ms (one direct browser -> Supabase RPC). Combined with
// the optimistic "Loading next round..." toast from PR #88 the perceived
// click-to-feedback gap is ~10ms.

import { supabase } from "../lib/supabase";
import { tracedRpc } from "../lib/telemetry";
import { RpcError, throwOnRpcError } from "../lib/rpcError";
import { timeoutSignal } from "../lib/timeoutSignal";
import type { SelectSongResponse } from "../lib/types";

const SELECT_TIMEOUT_MS = 10_000;

interface SelectNextSongRow {
  round_id: string;
  round_number: number;
  song_id: string;
  song_title: string;
  song_artist: string;
  youtube_id: string;
  start_time: number;
  is_soundtrack: boolean;
  // Migration 050. Optional: absent until that migration is applied.
  release_year?: number | null;
}

export async function selectNextSongDirect(
  gameCode: string,
  managerToken: string,
  expectedRound: number,
  songId?: string,
): Promise<SelectSongResponse> {
  // lib/timeoutSignal.ts also covers engines without AbortSignal.timeout.
  const { signal, clear } = timeoutSignal(SELECT_TIMEOUT_MS);
  const { data, error } = await tracedRpc(
    "select_next_song",
    { game_code: gameCode, pick_path: songId ? "peek" : "fallback" },
    () =>
      supabase
        .rpc("select_next_song", {
          p_game_code: gameCode,
          p_manager_token: managerToken,
          p_song_id: songId ?? null,
          p_expected_round: expectedRound,
        })
        .abortSignal(signal),
  ).finally(clear);
  // Whatever the engine's abort error looks like, the signal says it was ours.
  if (error && signal.aborted)
    throw new RpcError(
      "Round response timed out. Check the current round before trying Next round.",
    );
  throwOnRpcError(error);
  const row = (Array.isArray(data) ? data[0] : data) as SelectNextSongRow | null;
  if (!row) {
    throw new RpcError("select_next_song returned no row");
  }
  return {
    round_id: row.round_id,
    round_number: row.round_number,
    song: {
      id: row.song_id,
      title: row.song_title,
      artist: row.song_artist,
      youtube_id: row.youtube_id,
      start_time: row.start_time,
      is_soundtrack: row.is_soundtrack,
      release_year: row.release_year ?? null,
    },
  };
}
