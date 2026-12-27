import { useEffect, useRef } from "react";
import type {
  PlayerRecovery,
  StartNudgeInfo,
  YouTubePlayerHandle,
} from "../components/YouTubePlayer";
import { useToast } from "../context/useToast";
import { peekNextSongDirect, type PeekedSong } from "./usePeekNextSong";
import type { SongSignalEvent } from "../lib/songLoading";
import { log, startSongStart, type SongPickPath, type SongStartHandle } from "../lib/telemetry";
import type { GameState, Song } from "../lib/types";

// The host console's one YouTube player: the next-song peek (`peek_next_song`,
// mig 029/038), the song-start telemetry span, and the player's error and
// stall reports. useScoring's handleNextRound composes the imperative surface.
//
// One player, on screen, by YouTube's rules. Until 2026-10-31 the console ran
// two: a hidden standby muted-played the NEXT song so Next round could resume
// it in tens of ms. YouTube's Required Minimum Functionality says "an API
// Client must not initiate an automatic playback until the player is visible
// and more than half of the player is visible", and its Developer Policies
// forbid playing content "from a background player, meaning a player that is
// not displayed in the page". So now the next song is only peeked (its id and
// card), and the Next-round tap loads it on the visible player, still inside
// the tap so mobile browsers allow unmuted playback. A load YouTube fails
// without an onError is issued once more by the player itself (onStartStall).
//
// It also tells the room when a round's song is loading (lib/songLoading.ts):
// song_loading when a Next round requests the round's load, song_playing when
// that load reaches PLAYING, errors, times out, or the start is dropped. So a
// phone is never left waiting for an event that will not come.

export interface HostPlayer {
  // JSX wiring.
  playerRef: React.RefObject<YouTubePlayerHandle | null>;
  onPlayerReady: () => void;
  handlePlayerPlaying: (detection: "statechange" | "poll") => void;
  handlePlayerError: (code: number, videoId: string | null, liveSong: Song | null) => void;
  handleStartStall: (info: StartStallInfo, liveSong: Song | null) => void;
  handleStartNudge: (info: StartNudgeInfo, liveSong: Song | null) => void;
  handleEarlyPause: (msAfterStart: number, focus: "player" | "page", liveSong: Song | null) => void;
  handleRecoveryTap: (kind: PlayerRecovery) => void;

  // Imperative surface for handleNextRound + the mid-round song resolver.
  livePlayer: () => YouTubePlayerHandle | null;
  peekedRef: React.MutableRefObject<PeekedSong | null>;
  peekEpochRef: React.MutableRefObject<number>;
  optimisticSongIdRef: React.MutableRefObject<string | null>;
  // `roundNumber`: the round this load plays, sent as song_loading while a
  // Next round's song start is open.
  loadSongIntoPlayer: (
    song: Pick<Song, "youtube_id" | "start_time">,
    startPaused?: boolean,
    roundNumber?: number,
  ) => void;
  clearSongStart: () => void;
  maybePeekNext: () => void;
  beginSongStart: (pickPath: SongPickPath) => SongStartHandle;
  beginRoundCommit: () => void;
  endRoundCommit: (committed: boolean) => void;
}

interface StartStallInfo {
  state: number;
  loadedFraction: number;
  retried: boolean;
  videoId: string | null;
  aheadSeconds: number;
  nudges: number;
}

// The `code` a silent load failure is logged with in yt_preload_error. YouTube
// gives such a load no error code; the dead-video scan prints the code with
// its meaning ("no_bytes (unknown)").
export const NO_BYTES_CODE = "no_bytes";

// YouTube error codes that mean this video cannot play in this host's player,
// whatever the host does: 100 (removed or private), 101 and 150 (the owner
// refuses playback on other sites, the video does not exist, or it is not
// available in the host's country: a video that plays everywhere else raises
// 150 there). No retry fixes them, so the toast sends the host to Next round
// only. 2 and 5 can be a one-off player fault, so they keep the retry advice,
// as does any code not listed.
export const UNPLAYABLE_CODES: ReadonlySet<number> = new Set([100, 101, 150]);

interface PlayerReadyHandle {
  ready: boolean;
  setReady: () => void;
  enqueueSong: (song: { youtube_id: string; start_time: number }) => void;
  flushPendingSong: () => { youtube_id: string; start_time: number } | null;
}

interface SongRef {
  id: string;
  title: string;
  artist: string;
  youtube_id: string;
}

// Telemetry fields for a song, empty ones omitted.
function songFields(
  song: { id: string; title: string; artist: string; youtube_id: string } | null,
): Record<string, string> {
  if (!song) return {};
  const fields: Record<string, string> = {
    youtube_id: song.youtube_id,
    song_id: song.id,
    title: song.title,
    artist: song.artist,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== ""));
}

// Telemetry context for a video the player refused (yt_player_error, and
// yt_preload_error for a load that loaded nothing): the catalog song and a
// watch URL, so the weekly dead-video scan can list real in-game failures by
// name. `candidates` are the songs the player could have been playing; only
// the one whose youtube_id is the failed video is named, never a guess. Empty
// fields are omitted.
export function failedVideoContext(
  gameCode: string,
  code: number | string,
  videoId: string,
  candidates: Array<SongRef | null>,
): Record<string, string> {
  const song = candidates.find((s) => s !== null && s.youtube_id === videoId) ?? null;
  const context: Record<string, string> = {
    code: String(code),
    game_code: gameCode,
    youtube_id: videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    song_id: song?.id ?? "",
    title: song?.title ?? "",
    artist: song?.artist ?? "",
  };
  return Object.fromEntries(Object.entries(context).filter(([, v]) => v !== ""));
}

export function useHostPlayer(
  gameCode: string,
  managerToken: string | null,
  state: GameState | null,
  player: PlayerReadyHandle,
  sendSongSignal?: (event: SongSignalEvent, roundNumber: number) => void,
): HostPlayer {
  const { toast } = useToast();

  const playerRef = useRef<YouTubePlayerHandle | null>(null);
  const livePlayer = (): YouTubePlayerHandle | null => playerRef.current;

  // The song peek_next_song says comes next (or null). Set after a successful
  // peek; consumed (and cleared) when Next round loads it. `peekInFlightRef`
  // dedupes concurrent peeks; `peekEpochRef` is bumped on every Next round so a
  // peek that resolves after the host has already moved on is discarded.
  const peekedRef = useRef<PeekedSong | null>(null);
  const peekInFlightRef = useRef(false);
  const peekEpochRef = useRef(0);
  const latestGameState = useRef(state);
  useEffect(() => {
    latestGameState.current = state;
    return () => {
      latestGameState.current = null;
    };
  }, [state]);
  // The peek must not run while a Next round is still being recorded. The
  // picker accounts for the most recent genre and artist history, so it has
  // to see the new round in
  // game_rounds. The new song can reach PLAYING before the ~150ms
  // select_next_song call returns, which would let the peek judge against the
  // previous song. `roundCommitPendingRef` holds the peek back from the click
  // until the RPC settles; `livePlayingRef` remembers that the new song already
  // started meanwhile, so the peek can run as soon as the round is recorded.
  const roundCommitPendingRef = useRef(false);
  const livePlayingRef = useRef(false);
  // I-NextMeta: on the in-tap path we render the peeked song's metadata BEFORE
  // the round advances server-side. That makes `currentSong.id` briefly lead
  // `currentRound.song_id`; this ref holds the optimistically-committed id so
  // the mid-round song-resolver effect doesn't mistake the lead for staleness
  // and reload the PREVIOUS song over the new one. Cleared when the round
  // catches up or the commit fails.
  const optimisticSongIdRef = useRef<string | null>(null);
  // Song-start measurement: the handle is opened on a "Next round" click and
  // resolved when the player reaches PLAYING (or the timeout fires). It crosses
  // the click handler → loadVideoById → YouTubePlayer.onPlaying boundary, so it
  // lives in a ref rather than state.
  const songStartRef = useRef<SongStartHandle | null>(null);
  const songStartTimeoutRef = useRef<number | null>(null);
  const songStartVideoRef = useRef<string | null>(null);
  // The round whose song_loading went out and whose song_playing has not.
  const songStartRoundRef = useRef<number | null>(null);
  // A start that hit the 8 s timeout while its load was in flight: its span
  // still waits for the real outcome (late_playing_ms in lib/telemetry.ts).
  const lateSongStartRef = useRef<{
    handle: SongStartHandle;
    videoId: string;
    round: number | null;
  } | null>(null);

  // A buzz in the round being started, before its song plays, holds the load
  // paused (useScoring pauses on every lock): the span records it.
  const buzzedTeamId = state?.game.buzzed_team_id ?? null;
  const buzzAttemptId = state?.game.buzz_attempt_id ?? null;
  const gameRound = state?.game.round_number;
  useEffect(() => {
    if (buzzedTeamId === null || gameRound === undefined) return;
    if (gameRound === songStartRoundRef.current) songStartRef.current?.buzzed();
    const late = lateSongStartRef.current;
    if (late && late.round === gameRound) late.handle.buzzed();
  }, [buzzedTeamId, buzzAttemptId, gameRound]);

  // Peek the FIRST song during the pre-game "waiting" screen, so the "Start
  // game" tap can load it synchronously inside the gesture. Mobile browsers
  // block unmuted playback that begins after an `await`, so if the first video
  // isn't known until select_next_song returns, round 1 stays silent until the
  // host taps something a second time. Best-effort: maybePeekNext is fully
  // guarded and a miss falls back to the post-await load.
  const waitingStatus = state?.game.status;
  useEffect(() => {
    if (waitingStatus === "waiting") maybePeekNext();
    // maybePeekNext is a hoisted closure over the current render; we only need
    // to (re)try when the game enters waiting.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingStatus]);

  // Learn the next song ahead of the click. During play it runs once the
  // current round's song is PLAYING (after the round is recorded, see above);
  // during "waiting" an effect runs it. Read-only `peek_next_song` tells us
  // which song select_next_song would pick; on the click we load and commit
  // that exact id. Best-effort throughout: a peek failure must never disturb
  // the round.
  function maybePeekNext(retryStale = true) {
    const latest = latestGameState.current;
    if (!managerToken || !latest) return;
    const gameStatus = latest.game.status;
    if (gameStatus !== "playing" && gameStatus !== "waiting") return;
    // During play, only peek once a round is live so peek excludes the current
    // song. During waiting there is no round yet — that's expected.
    if (gameStatus === "playing" && !latest.currentRound?.id) return;
    if (roundCommitPendingRef.current) return;
    if (peekedRef.current && peekedRef.current.expected_round < latest.game.round_number) {
      peekedRef.current = null;
    }
    if (peekedRef.current !== null || peekInFlightRef.current) return;
    peekInFlightRef.current = true;
    const epoch = peekEpochRef.current;
    void (async () => {
      let stale = false;
      try {
        const peeked = await peekNextSongDirect(gameCode, managerToken);
        const round = latestGameState.current?.game.round_number;
        stale =
          epoch !== peekEpochRef.current ||
          (peeked !== null && round !== undefined && peeked.expected_round < round);
        if (!stale && round !== undefined) peekedRef.current = peeked;
      } catch (err) {
        log("warn", "preload_peek_failed", {
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        peekInFlightRef.current = false;
        if (stale && retryStale) maybePeekNext(false);
      }
    })();
  }

  // The live song has not started 10 s after its load (the player's own start
  // watch), or paused by itself right after starting. `retried`: the player
  // had loaded nothing, so it issued the load once more. `ahead_s`: seconds of
  // media loaded ahead of the playhead (several with no start = a stuck
  // player, not the network); `nudges`: how often the player nudged the load.
  //
  // A load that loaded nothing is also logged as yt_preload_error, the event
  // the hidden standby logged until 2026-10-31 and the one the weekly
  // dead-video scan (.github/workflows/dead-video-scan.yml) reads, with the
  // same fields (code, game_code, youtube_id, url, song_id, title, artist) plus
  // `stall`. So a song YouTube silently refuses still lands on the scan's list
  // ("no_bytes (unknown) · next-song preload"). Errors YouTube does report go
  // to yt_player_error, which the scan reads too.
  function handleStartStall(info: StartStallInfo, liveSong: Song | null) {
    log("warn", "yt_live_stall", {
      kind: "no_start",
      game_code: gameCode,
      state: String(info.state),
      loaded_fraction: String(info.loadedFraction),
      retried: String(info.retried),
      ahead_s: String(info.aheadSeconds),
      nudges: String(info.nudges),
      ...songFields(liveSong),
    });
    if (info.retried && info.videoId !== null) {
      log("warn", "yt_preload_error", {
        ...failedVideoContext(gameCode, NO_BYTES_CODE, info.videoId, [liveSong]),
        stall: "no_bytes",
      });
    }
  }

  // `focus`: "player" when the YouTube frame held the focus, which a click or
  // tap on the picture gives it, so the host paused the song there.
  function handleEarlyPause(msAfterStart: number, focus: "player" | "page", liveSong: Song | null) {
    log("warn", "yt_live_stall", {
      kind: "early_pause",
      game_code: gameCode,
      ms_after_start: String(Math.round(msAfterStart)),
      focus,
      ...songFields(liveSong),
    });
  }

  // A load that sat stuck with media loaded (iOS 27.3, see YouTubePlayer's
  // STUCK_AFTER_MS) was nudged: `step` "play" is playVideo alone, "pause_play"
  // a pause and then a play; `trigger` is the player's own check ("auto") or
  // the host's Retry playback ("tap"). `recovered` is a start within 2 s of
  // the nudge, with how long it took. Together they say how many starts get
  // stuck and which step, if any, frees them.
  function handleStartNudge(info: StartNudgeInfo, liveSong: Song | null) {
    const fields: Record<string, string> = {
      phase: info.phase,
      step: info.step,
      attempt: String(info.attempt),
      trigger: info.trigger,
      game_code: gameCode,
      ms_after_load: String(Math.round(info.msAfterLoad)),
    };
    if (info.msAfterNudge !== undefined) {
      fields.ms_after_nudge = String(Math.round(info.msAfterNudge));
    }
    if (info.aheadSeconds !== undefined) fields.ahead_s = String(info.aheadSeconds);
    if (info.state !== undefined) fields.state = String(info.state);
    log(info.phase === "nudge" ? "warn" : "info", "yt_stuck_start", {
      ...fields,
      ...songFields(liveSong),
    });
    if (info.phase !== "nudge") return;
    if (songStartVideoRef.current !== null) songStartRef.current?.nudged();
    else lateSongStartRef.current?.handle.nudged();
  }

  // Tell the room the round's song is no longer loading (PLAYING, an error, the
  // timeout, or the start was dropped). At most once per song_loading.
  function releaseSongSignal() {
    const round = songStartRoundRef.current;
    if (round === null) return;
    songStartRoundRef.current = null;
    sendSongSignal?.("song_playing", round);
  }

  function clearSongStart() {
    if (songStartTimeoutRef.current !== null) window.clearTimeout(songStartTimeoutRef.current);
    songStartTimeoutRef.current = null;
    songStartVideoRef.current = null;
    songStartRef.current = null;
    releaseSongSignal();
  }

  // Allow a bounded wait for player readiness and a fresh playback window
  // when the load is issued.
  function armSongStartTimeout() {
    if (!songStartRef.current) return;
    if (songStartTimeoutRef.current !== null) window.clearTimeout(songStartTimeoutRef.current);
    songStartTimeoutRef.current = window.setTimeout(() => {
      const handle = songStartRef.current;
      const videoId = songStartVideoRef.current;
      if (handle && videoId !== null) {
        // The load is in flight: note how much of it arrived, and keep
        // watching for its real start.
        handle.playing("timeout", { loadedFraction: livePlayer()?.loadedFraction() ?? 0 });
        lateSongStartRef.current = { handle, videoId, round: songStartRoundRef.current };
      } else {
        handle?.playing("timeout");
      }
      clearSongStart();
    }, 8000);
  }

  function beginSongStart(pickPath: SongPickPath): SongStartHandle {
    songStartRef.current?.fail("superseded");
    lateSongStartRef.current?.handle.fail("superseded");
    lateSongStartRef.current = null;
    clearSongStart();
    const songStart = startSongStart({ game_code: gameCode, pick_path: pickPath });
    songStartRef.current = songStart;
    return songStart;
  }

  function issueSongLoad(song: Pick<Song, "youtube_id" | "start_time">, startPaused: boolean) {
    armSongStartTimeout();
    const target = livePlayer();
    if (!target) return;
    if (songStartRef.current) {
      songStartVideoRef.current = song.youtube_id;
      songStartRef.current.loadIssued({
        startSeconds: song.start_time,
        prevState: target.playerState(),
      });
    }
    if (startPaused) target.loadVideoById(song.youtube_id, song.start_time, true);
    else target.loadVideoById(song.youtube_id, song.start_time);
  }

  function loadSongIntoPlayer(
    song: Pick<Song, "youtube_id" | "start_time">,
    startPaused = false,
    roundNumber?: number,
  ) {
    // Only a Next round's load (its song start is open) is the room's wait.
    if (songStartRef.current && roundNumber !== undefined) {
      if (songStartRoundRef.current !== roundNumber) {
        releaseSongSignal();
        songStartRoundRef.current = roundNumber;
        sendSongSignal?.("song_loading", roundNumber);
      }
    }
    if (player.ready) {
      issueSongLoad(song, startPaused);
    } else {
      player.enqueueSong({ youtube_id: song.youtube_id, start_time: song.start_time });
      armSongStartTimeout();
    }
  }

  function handlePlayerPlaying(detection: "statechange" | "poll") {
    if (songStartVideoRef.current !== null) {
      songStartRef.current?.playing(detection);
      clearSongStart();
    } else if (lateSongStartRef.current) {
      // The timed-out load started after all.
      lateSongStartRef.current.handle.playing(detection);
      lateSongStartRef.current = null;
    }
    livePlayingRef.current = true;
    maybePeekNext();
  }

  // Next round clicked: hold the peek until the new round is recorded.
  function beginRoundCommit() {
    roundCommitPendingRef.current = true;
    livePlayingRef.current = false;
  }

  // select_next_song settled. On success, peek now if the new song is already
  // playing (otherwise handlePlayerPlaying will). On failure the round did not
  // advance, so the song still playing is the right reference and the peek can
  // run at once (a rolled-back Next round has already restored peekedRef,
  // which makes this a no-op).
  function endRoundCommit(committed: boolean) {
    roundCommitPendingRef.current = false;
    if (!committed || livePlayingRef.current) maybePeekNext();
  }

  // A YouTube error on the player: logged with the failing song (title,
  // artist, id, URL) so it can be found and fixed, and toasted so the host
  // knows to move on. An error from a player that was never given a video is
  // neither: YouTube's empty embed sometimes raises its generic "An error
  // occurred" (code 2) on the waiting screen. No song failed and the idle
  // panel hides YouTube's screen, so it is only logged; the first load resets
  // it.
  function handlePlayerError(code: number, videoId: string | null, liveSong: Song | null) {
    if (videoId === null) {
      log("warn", "yt_idle_player_error", { code: String(code), game_code: gameCode });
      return;
    }
    if (videoId === songStartVideoRef.current) {
      songStartRef.current?.playing("error");
      clearSongStart();
    } else if (lateSongStartRef.current?.videoId === videoId) {
      lateSongStartRef.current.handle.playing("error");
      lateSongStartRef.current = null;
    }
    const peeked = peekedRef.current;
    const peekedSong: SongRef | null = peeked
      ? {
          id: peeked.song_id,
          title: peeked.title,
          artist: peeked.artist,
          youtube_id: peeked.youtube_id,
        }
      : null;
    log(
      "warn",
      "yt_player_error",
      failedVideoContext(gameCode, code, videoId, [liveSong, peekedSong]),
    );
    toast(
      UNPLAYABLE_CODES.has(code)
        ? "Video unavailable here — pick a different song with Next round."
        : "Video unavailable — retry playback or pick a different song with Next round.",
      { variant: "error" },
    );
  }

  // The host tapped Play song / Retry playback / Play from start: how often
  // each recovery is needed, and whether it follows a slow start.
  function handleRecoveryTap(kind: PlayerRecovery) {
    log("info", "host_recovery_tap", { game_code: gameCode, button: kind });
  }

  // onReady for the player. Drives the reactive ready gate (Start button) and
  // flushes any deferred first song into it.
  function onPlayerReady() {
    player.setReady();
    const queued = player.flushPendingSong();
    if (queued) issueSongLoad(queued, latestGameState.current?.game.buzzed_team_id != null);
  }

  return {
    playerRef,
    onPlayerReady,
    handlePlayerPlaying,
    handlePlayerError,
    handleStartStall,
    handleStartNudge,
    handleEarlyPause,
    handleRecoveryTap,
    livePlayer,
    peekedRef,
    peekEpochRef,
    optimisticSongIdRef,
    loadSongIntoPlayer,
    clearSongStart,
    maybePeekNext,
    beginSongStart,
    beginRoundCommit,
    endRoundCommit,
  };
}
