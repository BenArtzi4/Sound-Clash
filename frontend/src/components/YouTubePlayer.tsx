import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { startPlayerInit } from "../lib/telemetry";
import { UNPLAYABLE_CODES } from "../lib/youtubeErrors";
import { ForwardIcon, PauseIcon, PlayIcon, RewindIcon } from "./icons";
import styles from "./YouTubePlayer.module.css";

// YouTube's rules for embedded players (Required Minimum Functionality,
// https://developers.google.com/youtube/terms/required-minimum-functionality)
// shape this component: a player is started only while it is on screen (no
// hidden or second player that plays), nothing of ours is drawn over the
// picture (the host's buttons sit in a bar outside the iframe), and the
// player's viewport is at least 200 x 200 px (see YouTubePlayer.module.css).
// The one panel over the iframe covers a player that has never been given a
// video, so it hides no video, only YouTube's empty embed.
export interface YouTubePlayerHandle {
  loadVideoById: (videoId: string, startSeconds?: number, startPaused?: boolean) => void;
  pause: () => void;
  play: () => void;
  // Resume playback ONLY if the player is currently paused (YT state 2). Used to
  // recover after the host's tab was backgrounded / phone locked, which pauses
  // the video. A no-op while playing/buffering and — crucially — when the clip
  // has ENDED, so a finished song is never silently replayed (a spoiler).
  resumeIfPaused: () => void;
  stop: () => void;
  // How much of the current load has arrived (getVideoLoadedFraction, 0..1);
  // 0 before any load or when the player can't say. Telemetry only.
  loadedFraction: () => number;
  // The YouTube player state right now (getPlayerState), null before the
  // player is ready. Telemetry only: what a new load is issued over.
  playerState: () => number | null;
}

// A start that sat stuck with media loaded (see STUCK_AFTER_MS): the nudge the
// player gave it, and the start that followed. Telemetry only.
export interface StartNudgeInfo {
  phase: "nudge" | "recovered";
  // What the nudge did: "play" is playVideo alone, "pause_play" a pauseVideo
  // and then a playVideo.
  step: "play" | "pause_play";
  // Which nudge of this song's load: 1, 2, ... (the player's own and the host's).
  attempt: number;
  // "auto": the player's own check. "tap": the host's Retry playback.
  trigger: "auto" | "tap";
  msAfterLoad: number;
  // "recovered" only: how long after the nudge the song reached PLAYING. It is
  // reported only for a start within NUDGE_CREDIT_MS of the nudge; a later
  // start is not the nudge's.
  msAfterNudge?: number;
  // "nudge" only: seconds of media loaded ahead of the playhead, and the state.
  aheadSeconds?: number;
  state?: number;
  videoId: string | null;
}

// The host's recovery button in the transport bar: Play song (a blocked
// autoplay), Retry playback (a stall) or Play from start (a cue with no media).
export type PlayerRecovery = "blocked" | "stalled" | "from-start";
// "refused" is no recovery: YouTube will not play this video for this host, so
// the same button says "Unavailable here" and is off until the next song.
type CentreState = PlayerRecovery | "refused";

interface Props {
  // Overrides the frame's data-testid (default "youtube-player"). The frame is
  // the element whose only child is the iframe; E2E specs and the harnesses
  // select `[data-testid="youtube-player"] > iframe` and read `data-ready`.
  testId?: string;
  // When true, render only the iframe — no loading / ended / error /
  // buzz-pause overlay. The host loses the anti-spoiler protection of the
  // cover (YouTube's own "more videos" UI may briefly show between songs) in
  // exchange for an always-visible video. Errors surface via `onError` so the
  // parent can react inline (e.g. toast). The one exception is a player that
  // has never been given a video: a panel showing `idleLabel` covers it,
  // because YouTube's empty embed sometimes shows its own "An error occurred"
  // screen (code 2) on the host's waiting screen, where no song has failed.
  noCover?: boolean;
  // Text on the panel over a still-empty player in `noCover` mode.
  idleLabel?: string;
  // `noCover` mode only: the host's buttons in a bar beside the picture (back
  // 10 s, pause / play, forward 10 s), never over it. They are always there,
  // so the layout doesn't move when the first song loads, and stay disabled
  // until playback starts or needs a manual retry. At the end, back replays its
  // last 10 s, the centre button replays it from its start point and forward
  // is off.
  controls?: boolean;
  // Disable Play during a round change or while a team holds the floor with
  // something left to claim. Wrong and Continue round resume a buzz pause.
  // Back / forward still move the paused song, and it stays paused. After the
  // end, back only picks the point Wrong / Continue round start it from. While
  // it is set, a start from YouTube's own picture (a tap on the video) is
  // paused again; once it is off, that start is the host's play.
  holdPlayback?: boolean;
  hideOverlay?: boolean;
  // When true, keep the cover visible even while the video is loaded (used by
  // the manager view during a buzz / scoring pause so YouTube's pause-state
  // "more videos" tiles can't leak song titles to the room). Ignored when
  // `noCover` is true.
  coverWhilePaused?: boolean;
  onReady?: () => void;
  // `videoId` is the id this player was last asked to load (null
  // before the first load), so the parent can log WHICH video failed.
  onError?: (code: number, videoId: string | null) => void;
  // Fired the first time the player reaches PLAYING after a loadVideoById. The
  // YouTube IFrame API has no native "audio started" event, so we derive it
  // from onStateChange (PLAYING) with a bounded getPlayerState poll as a
  // fallback. Used to measure song-start latency; `detection` records which
  // mechanism fired. Fires at most once per load.
  onPlaying?: (detection: "statechange" | "poll") => void;
  // The rare song that stalls. Fired when a load has not reached PLAYING 10 s
  // later. YouTube often fails a load without an onError: the player just
  // sits there, BUFFERING or UNSTARTED, with nothing loaded. So a load that
  // has loaded NOTHING by then (getVideoLoadedFraction() 0) is issued once
  // more (`retried: true`); a load that has bytes, however slowly, is never
  // touched. A retry that stalls too is reported once more (`retried: false`)
  // and left for the host to retry or skip. Not fired when the page
  // was hidden during the wait (a hidden page may legitimately not play),
  // after a newer load, or after pause() or stop(). `videoId` is the stalled
  // load's video, so the parent can name the song. `aheadSeconds`: media
  // loaded ahead of the playhead; `nudges`: how often the load was nudged.
  onStartStall?: (info: {
    state: number;
    loadedFraction: number;
    retried: boolean;
    videoId: string | null;
    aheadSeconds: number;
    nudges: number;
  }) => void;
  // Telemetry: a load that sat stuck with media loaded was nudged (pause, then
  // play), and whether it then started. See STUCK_AFTER_MS.
  onStartNudge?: (info: StartNudgeInfo) => void;
  // Telemetry: the song paused by itself within 5 s of starting (no pause()
  // or stop() from the app, page visible). At most once per load. `focus` is
  // "player" when the YouTube frame held the keyboard focus at that moment,
  // which a click or tap on the picture gives it: the host paused there.
  // "page" proves nothing on phones, where a tap may not move the focus.
  onEarlyPause?: (msAfterStart: number, focus: "player" | "page") => void;
  // Telemetry: the host tapped the recovery button (`controls` mode).
  onRecoveryTap?: (kind: PlayerRecovery) => void;
}

interface YTPlayer {
  cueVideoById: (opts: { videoId: string; startSeconds: number }) => void;
  getVideoData?: () => { video_id?: string };
  getVideoUrl?: () => string;
  loadVideoById: (opts: { videoId: string; startSeconds?: number }) => void;
  pauseVideo: () => void;
  playVideo: () => void;
  stopVideo: () => void;
  mute: () => void;
  unMute: () => void;
  seekTo: (seconds: number, allowSeekAhead: boolean) => void;
  getCurrentTime: () => number;
  getDuration: () => number;
  getPlayerState: () => number;
  getVideoLoadedFraction: () => number;
  destroy: () => void;
}

interface YTErrorEvent {
  data: number;
}

interface YTStateChangeEvent {
  data: number;
}

// YT.PlayerState.ENDED / PLAYING. We don't import the namespace at runtime
// because the IFrame API loads asynchronously; hard-coding the constants keeps
// the import surface flat.
const YT_STATE_ENDED = 0;
const YT_STATE_PLAYING = 1;
const YT_STATE_PAUSED = 2;
const YT_STATE_BUFFERING = 3;
const YT_STATE_UNSTARTED = -1;
// How far one tap of the host's back / forward buttons moves the song, and how
// long the "−10s" confirmation stays in the button bar.
const SEEK_STEP_S = 10;
const SEEK_FLASH_MS = 900;
// getPlayerState poll cadence + cap for the PLAYING fallback (~6s).
const PLAY_POLL_MS = 250;
const PLAY_POLL_MAX_TICKS = 24;
// onStartStall waits this long for PLAYING. Real starts in prod Tempo took up
// to ~8.6 s, so a shorter wait would flag slow-but-fine starts. A healthy load
// has bytes within ~0.5 s (2.3-5.3 s on Fast 3G, measured 2026-10-15), so a
// load with none at 10 s is one YouTube failed, and is issued once more.
const START_STALL_MS = 10_000;
// A stuck start. On iOS 27.3 (seen in Safari and Edge) a load at
// a start point above 0:00 often sits in BUFFERING with seconds of media
// loaded and never plays: 116 of 282 such loads in the host games of 25-27 Dec
// 2026, none of 147 loads at 0:00, 2 of 250 such loads on iOS 27.2. The 89 that
// were measured had 8-24 s of media ahead of the playhead, so it is not the
// network, which is what the 10 s watch above took it for. Loading the video
// again started about half of them. Where a team buzzed during such a stall
// and the host then tapped Continue round (a pauseVideo, 0.6-14 s later a
// playVideo), the song started within 0.4 s in 18 of 18 rounds, on two
// phones. Nothing was measured on an iPhone beyond that: whether the pause is
// needed, whether a play that does not follow a tap is allowed, and what
// iOS 27.3.1 does, which often starts such a load by itself after 6-9 s.
//
// So the player nudges a load that is not PLAYING after STUCK_AFTER_MS and has
// sat in BUFFERING or UNSTARTED with at least STUCK_AHEAD_S of media ahead of
// its playhead for STUCK_HOLD_MS. The amount alone proves nothing: the first
// media response of a healthy load holds 17-20 s, and it plays right after.
// What a healthy load does not do is hold media and not play: over 85 healthy
// loads in Chromium, slow networks included, PLAYING came at most 0.62 s after
// 3 s of media were ahead (1.5 s with the CPU slowed 6x), and a stuck embed's
// own count can stop as low as 3 s.
//
// The first nudge is playVideo alone, which can do no harm. If the load is
// still stuck NUDGE_STEP_MS later, the second is the step seen to work:
// pauseVideo, then playVideo NUDGE_PLAY_DELAY_MS later. That one runs only on
// a player that has already played a song on this page (the browser has let
// it play after a tap, so a play without one is the same call that resumes a
// song when the host comes back to the tab), and the play is sent whatever
// arrives in between, so a song that started by itself in that moment is not
// left paused. If the pause took and the play did not, the host gets a button
// NUDGE_SETTLE_MS later; in any case Retry playback comes NUDGE_BUTTON_MS
// after the first nudge of a song that has still not started, not at 10 s.
const STUCK_AFTER_MS = 3_000;
const STUCK_POLL_MS = 500;
const STUCK_AHEAD_S = 3;
const STUCK_HOLD_MS = 1_500;
const NUDGE_STEP_MS = 1_500;
const NUDGE_PLAY_DELAY_MS = 250;
const NUDGE_SETTLE_MS = 1_200;
const NUDGE_BUTTON_MS = 2_500;
const MAX_AUTO_NUDGES = 2;
// A start counts as a nudge's only this soon after it (see StartNudgeInfo).
const NUDGE_CREDIT_MS = 2_000;
// onEarlyPause only counts a pause this soon after PLAYING; later pauses are
// more likely the host tapping the video.
const EARLY_PAUSE_WINDOW_MS = 5_000;

interface YTNamespace {
  Player: new (
    el: HTMLElement,
    config: {
      width?: string | number;
      height?: string | number;
      host?: string;
      playerVars?: Record<string, number | string>;
      events?: {
        onReady?: () => void;
        onAutoplayBlocked?: () => void;
        onError?: (event: YTErrorEvent) => void;
        onStateChange?: (event: YTStateChangeEvent) => void;
      };
    },
  ) => YTPlayer;
}

declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

const SCRIPT_SRC = "https://www.youtube.com/iframe_api";

let apiLoad: Promise<YTNamespace> | undefined;

function loadApi(): Promise<YTNamespace> {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (apiLoad) return apiLoad;

  apiLoad = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    const previous = window.onYouTubeIframeAPIReady;

    function finish(): void {
      script.removeEventListener("error", onError);
      if (window.onYouTubeIframeAPIReady === onReady) {
        window.onYouTubeIframeAPIReady = previous;
      }
      apiLoad = undefined;
    }

    function onReady(): void {
      if (!window.YT?.Player) return;
      finish();
      resolve(window.YT);
      previous?.();
    }

    function onError(): void {
      finish();
      script.remove();
      reject(new Error("Could not load the YouTube iframe API"));
    }

    window.onYouTubeIframeAPIReady = onReady;
    script.addEventListener("error", onError);
    document.head.appendChild(script);
  });
  return apiLoad;
}

// Force English UI strings (hl=en) on the iframe chrome so a host whose
// browser is set to e.g. Hebrew doesn't see "הפעלת הסרטון" / "סרטונים נוספים"
// in the player overlay. `origin` lets the iframe validate inbound messages.
const EMBED_SRC =
  "https://www.youtube-nocookie.com/embed/?" +
  new URLSearchParams({
    enablejsapi: "1",
    origin: window.location.origin,
    modestbranding: "1",
    rel: "0",
    controls: "0",
    disablekb: "1",
    playsinline: "1",
    hl: "en",
  }).toString();

export const YouTubePlayer = forwardRef<YouTubePlayerHandle, Props>(function YouTubePlayer(
  {
    testId = "youtube-player",
    noCover,
    hideOverlay,
    coverWhilePaused,
    onReady,
    onError,
    onPlaying,
    onStartStall,
    onStartNudge,
    onEarlyPause,
    onRecoveryTap,
    idleLabel,
    controls,
    holdPlayback,
  },
  ref,
) {
  const containerRef = useRef<HTMLIFrameElement | null>(null);
  const playerRef = useRef<YTPlayer | null>(null);
  // Capture navigation from the iframe's first render, independently of the API.
  const [iframeLoad] = useState(() => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  });
  const [loaded, setLoaded] = useState(false);
  const [apiFailed, setApiFailed] = useState(false);
  const retryApiRef = useRef<(() => void) | null>(null);
  const [errorCode, setErrorCode] = useState<number | null>(null);
  // True when the current video has played to its natural end. We cover the
  // iframe again so YouTube's endscreen tiles (which can include other songs
  // from the same channel even with rel=0) don't spoil future rounds.
  const [ended, setEnded] = useState(false);
  // False until this player is first asked to load a video; in
  // `noCover` mode the empty player is covered until then.
  const [hasVideo, setHasVideo] = useState(false);
  // What the host's buttons act on: "idle" until the current load reaches
  // PLAYING (and again once the player is stopped), then "playing" or
  // "paused", and "ended" once the song has played to its end (back replays
  // its last seconds, the centre button replays it).
  const [transport, setTransport] = useState<"idle" | "playing" | "paused" | "ended">("idle");
  const [recovery, setRecoveryState] = useState<CentreState | null>(null);
  const recoveryRef = useRef(recovery);
  const setRecovery = useCallback((value: typeof recovery) => {
    recoveryRef.current = value;
    setRecoveryState(value);
  }, []);
  // The "−10s" / "+10s" confirmation in the button bar. `n` remounts it so a
  // second tap restarts its fade.
  const [seekFlash, setSeekFlash] = useState<{ text: string; n: number } | null>(null);
  const seekFlashTimerRef = useRef<number | null>(null);
  // The host paused the song with the Pause button. resumeIfPaused leaves such
  // a song paused; play(), a new load and stop() clear it.
  const hostPausedRef = useRef(false);
  // The live song's start point (the round's start_time), whether it has
  // played to its end, and where it ended: stopVideo rewinds a finished song,
  // so the end is remembered here. Refs, so the []-memoised handle reads them.
  const songStartRef = useRef(0);
  const songEndedRef = useRef(false);
  const endedAtRef = useRef(0);
  // During a buzz after the end, the point the host picked with back: play()
  // (Wrong / Continue round) starts the song there. null: the start point.
  const replayFromRef = useRef<number | null>(null);
  // Where play() restarts a finished song: it plays from 0:00, so the first
  // PLAYING moves it here (see play()).
  const seekOnPlayRef = useRef<number | null>(null);

  // Stable callback handles so the mount effect can run with []. Inline
  // onReady/onError props from a parent that re-renders frequently would
  // otherwise tear down and rebuild the YT.Player every render -- the iframe
  // ends up with no videoId set (YT error 153) and the YouTube API/CDN gets
  // hammered (~10 req/s, hundreds of MB/min).
  const onReadyRef = useRef(onReady);
  const onErrorRef = useRef(onError);
  const onPlayingRef = useRef(onPlaying);
  const onStartStallRef = useRef(onStartStall);
  const onStartNudgeRef = useRef(onStartNudge);
  const onEarlyPauseRef = useRef(onEarlyPause);
  const onRecoveryTapRef = useRef(onRecoveryTap);
  useEffect(() => {
    onReadyRef.current = onReady;
    onErrorRef.current = onError;
    onPlayingRef.current = onPlaying;
    onStartStallRef.current = onStartStall;
    onStartNudgeRef.current = onStartNudge;
    onEarlyPauseRef.current = onEarlyPause;
    onRecoveryTapRef.current = onRecoveryTap;
  });
  // For onStateChange. A layout effect, so a buzz that sets the hold has
  // updated it before the parent's own layout effect pauses the song.
  const holdPlaybackRef = useRef(holdPlayback);
  useLayoutEffect(() => {
    holdPlaybackRef.current = holdPlayback;
  });

  // PLAYING-detection state for the song-start measurement. `playingFiredRef`
  // dedupes the two sources (onStateChange + poll) so onPlaying fires once per
  // load; `playWatchRef` holds the bounded fallback poll's interval id. Cleared
  // inline (only refs are touched) so the run-once mount effect and the
  // imperative handle stay free of extra deps.
  const playingFiredRef = useRef(false);
  const playWatchRef = useRef<number | null>(null);

  // The video this player was last asked to load, reported with onError so a
  // failure can be traced to a catalog song.
  const videoIdRef = useRef<string | null>(null);

  // IFrame events carry the player, so compare its reported video with the
  // requested one before letting an event from the previous round drive transport.
  const isCurrentVideo = useCallback((corroboratePlaying = false) => {
    const player = playerRef.current;
    const reportedId =
      player?.getVideoData?.()?.video_id || player?.getVideoUrl?.()?.match(/[?&]v=([^&]+)/)?.[1];
    return reportedId
      ? reportedId === videoIdRef.current
      : !corroboratePlaying || player?.getPlayerState() === YT_STATE_PLAYING;
  }, []);

  // Load health, on Date.now() so fake timers move it. `visibilityChangedAtRef`
  // is when the page's visibility last changed; the start watch only counts a
  // wait the page spent visible throughout.
  const visibilityChangedAtRef = useRef(0);
  // The start watch: one timer per load. `startWatchGenRef` is bumped by every
  // load and stop, so a watch armed for an older load can never fire.
  // `retriedRef`: the current song's load was already issued a second time.
  const startWatchRef = useRef<number | null>(null);
  const startWatchGenRef = useRef(0);
  const retriedRef = useRef(false);
  // The stuck-start check (see STUCK_AFTER_MS): its poll, and the pending play
  // and settle check of a nudge, all cancelled with the start watch. Per song:
  // when its load was issued, how often it was nudged (`autoNudgesRef`: by the
  // check alone), when and how the last nudge went out (0: none is waiting for
  // its start), whether the host's tap already nudged it, and whether YouTube
  // raised an error for it. `nudgePauseUntilRef`: until then a PAUSED event is
  // the nudge's own pause, not the host's. `everPlayedRef`: this player has
  // reached PLAYING at least once since the page loaded.
  const stuckWatchRef = useRef<number | null>(null);
  const nudgeTimerRef = useRef<number | null>(null);
  const nudgeSettleRef = useRef<number | null>(null);
  const loadAtRef = useRef(0);
  const nudgesRef = useRef(0);
  const autoNudgesRef = useRef(0);
  const nudgedAtRef = useRef(0);
  const nudgeTriggerRef = useRef<"auto" | "tap">("auto");
  const nudgeStepRef = useRef<"play" | "pause_play">("play");
  const nudgePauseUntilRef = useRef(0);
  const tapNudgedRef = useRef(false);
  const erroredRef = useRef(false);
  const everPlayedRef = useRef(false);
  // Early pause: when the current load first reached PLAYING, whether it was
  // already reported, and whether the app itself asked this player to pause
  // (pause() for a buzz, stop()) since it last played.
  const playingAtRef = useRef(0);
  const earlyPauseReportedRef = useRef(false);
  const appPauseRef = useRef(false);

  useEffect(() => {
    const onVisibility = (): void => {
      visibilityChangedAtRef.current = Date.now();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // Cancel any pending start watch and invalidate any already-queued fire.
  // Refs only, so it is stable for the []-memoised handle.
  const cancelStartWatch = useCallback(() => {
    startWatchGenRef.current += 1;
    if (startWatchRef.current !== null) {
      window.clearTimeout(startWatchRef.current);
      startWatchRef.current = null;
    }
    if (stuckWatchRef.current !== null) {
      window.clearInterval(stuckWatchRef.current);
      stuckWatchRef.current = null;
    }
    if (nudgeTimerRef.current !== null) {
      window.clearTimeout(nudgeTimerRef.current);
      nudgeTimerRef.current = null;
    }
    if (nudgeSettleRef.current !== null) {
      window.clearTimeout(nudgeSettleRef.current);
      nudgeSettleRef.current = null;
    }
    // What ends the watch (a buzz, a stop, a newer load, the host's pause)
    // also ends the nudge: its start is no longer its own, and the next PAUSED
    // is the app's or the host's.
    nudgedAtRef.current = 0;
    nudgePauseUntilRef.current = 0;
  }, []);

  // Seconds of media loaded ahead of the current load's playhead, to 0.1 s; 0
  // when the player can't say. getVideoLoadedFraction is the END of the loaded
  // range as a share of the video, so the start point is taken off. A player
  // that throws counts as 0 too: this reading must never cost the host's tap
  // its reload.
  const mediaAhead = useCallback((): number => {
    const player = playerRef.current;
    try {
      if (!player || !isCurrentVideo()) return 0;
      const duration = player.getDuration() || 0;
      const loaded = player.getVideoLoadedFraction() || 0;
      if (duration <= 0 || loaded <= 0) return 0;
      const head = Math.max(player.getCurrentTime() || 0, songStartRef.current);
      return Math.max(0, Math.round((loaded * duration - head) * 10) / 10);
    } catch {
      return 0;
    }
  }, [isCurrentVideo]);

  // A load reached PLAYING: note that this player can play, and report the
  // start as a nudge's when it came right after one.
  const reportNudgedStart = useCallback(() => {
    everPlayedRef.current = true;
    const nudgedAt = nudgedAtRef.current;
    if (nudgedAt === 0) return;
    nudgedAtRef.current = 0;
    const now = Date.now();
    // A start before the play of a pause and play went out came by itself.
    if (nudgeTimerRef.current !== null || now - nudgedAt > NUDGE_CREDIT_MS) return;
    onStartNudgeRef.current?.({
      phase: "recovered",
      step: nudgeStepRef.current,
      attempt: nudgesRef.current,
      trigger: nudgeTriggerRef.current,
      msAfterLoad: now - loadAtRef.current,
      msAfterNudge: now - nudgedAt,
      videoId: videoIdRef.current,
    });
  }, []);

  // Arm (or re-arm) PLAYING detection for a load: reset the dedupe flag and
  // start the bounded fallback poll in case onStateChange(PLAYING) is
  // coalesced or missed. The poll self-clears once PLAYING is seen or the cap
  // hits. Closes over refs only, so it is stable and safe to reference from
  // the []-memoised handle.
  const armPlaying = useCallback(() => {
    playingFiredRef.current = false;
    if (playWatchRef.current !== null) window.clearInterval(playWatchRef.current);
    let ticks = 0;
    playWatchRef.current = window.setInterval(() => {
      ticks += 1;
      if (
        !playingFiredRef.current &&
        !appPauseRef.current &&
        isCurrentVideo() &&
        playerRef.current?.getPlayerState() === YT_STATE_PLAYING
      ) {
        setRecovery(null);
        setTransport("playing");
        playingFiredRef.current = true;
        playingAtRef.current = Date.now();
        earlyPauseReportedRef.current = false;
        onPlayingRef.current?.("poll");
        reportNudgedStart();
      }
      if (
        (playingFiredRef.current || ticks >= PLAY_POLL_MAX_TICKS) &&
        playWatchRef.current !== null
      ) {
        window.clearInterval(playWatchRef.current);
        playWatchRef.current = null;
      }
    }, PLAY_POLL_MS);
  }, [isCurrentVideo, reportNudgedStart, setRecovery]);

  // Nudge a load that sits stuck with media loaded (see STUCK_AFTER_MS):
  // "play" is playVideo alone; "pause_play" a pauseVideo and then a playVideo,
  // at once inside the host's tap, NUDGE_PLAY_DELAY_MS apart from the player's
  // own check. Never a reload.
  const nudge = useCallback(
    (trigger: "auto" | "tap", step: "play" | "pause_play", aheadSeconds: number) => {
      const player = playerRef.current;
      if (!player) return;
      const gen = startWatchGenRef.current;
      nudgesRef.current += 1;
      nudgedAtRef.current = Date.now();
      nudgeTriggerRef.current = trigger;
      nudgeStepRef.current = step;
      onStartNudgeRef.current?.({
        phase: "nudge",
        step,
        attempt: nudgesRef.current,
        trigger,
        msAfterLoad: nudgedAtRef.current - loadAtRef.current,
        aheadSeconds,
        state: player.getPlayerState(),
        videoId: videoIdRef.current,
      });
      // The PLAYING poll ran out after 6 s; a nudged start needs it again.
      if (!playingFiredRef.current) armPlaying();
      if (step === "play") {
        player.playVideo();
        return;
      }
      nudgePauseUntilRef.current = nudgedAtRef.current + NUDGE_SETTLE_MS;
      player.pauseVideo();
      if (trigger === "tap") {
        player.playVideo();
      } else {
        // The play goes out whatever arrived meanwhile: a song that started by
        // itself between the pause and now must not stay paused. Only what
        // cancels the watch (a buzz, a stop, a newer load) holds it back.
        nudgeTimerRef.current = window.setTimeout(() => {
          nudgeTimerRef.current = null;
          if (gen !== startWatchGenRef.current) return;
          playerRef.current?.playVideo();
        }, NUDGE_PLAY_DELAY_MS);
      }
      // The pause took and the play did not (a browser may refuse a play that
      // does not come from a tap): show the host what is true, and a button.
      nudgeSettleRef.current = window.setTimeout(() => {
        nudgeSettleRef.current = null;
        if (gen !== startWatchGenRef.current) return;
        const current = playerRef.current;
        if (!current || appPauseRef.current || hostPausedRef.current) return;
        if (current.getPlayerState() !== YT_STATE_PAUSED) return;
        if (playingFiredRef.current) setTransport("paused");
        else if (!recoveryRef.current) setRecovery("stalled");
      }, NUDGE_SETTLE_MS);
    },
    [armPlaying, setRecovery],
  );

  // Arm the start watch for the load just issued (see onStartStall). If the
  // load has loaded nothing after 10 s of a visible page, it is issued once
  // more with its own watch, which only reports. Until then a poll looks for
  // a start stuck with media loaded and nudges it (see STUCK_AFTER_MS). Refs
  // only, so it is stable for the []-memoised handle. `afterTapNudge`: the
  // host's tap has just nudged this load, so the watch starts from a nudge.
  const armStartWatch = useCallback(
    (afterTapNudge = false) => {
      const watch = (fromNudge: boolean): void => {
        cancelStartWatch();
        const gen = startWatchGenRef.current;
        const armedAt = Date.now();
        // The first and the latest nudge this watch knows of (0: none).
        let firstNudgeAt = fromNudge ? armedAt : 0;
        let lastNudgeAt = firstNudgeAt;
        // Since when the load has held media ahead without playing (0: it has not).
        let heldSince = 0;
        const stuckWatch = window.setInterval(() => {
          const player = playerRef.current;
          const now = Date.now();
          if (
            gen !== startWatchGenRef.current ||
            !player ||
            playingFiredRef.current ||
            now - armedAt >= START_STALL_MS
          ) {
            window.clearInterval(stuckWatch);
            if (stuckWatchRef.current === stuckWatch) stuckWatchRef.current = null;
            return;
          }
          if (document.visibilityState !== "visible" || visibilityChangedAtRef.current > armedAt) {
            heldSince = 0;
            return;
          }
          // A nudged song that has still not started: the host gets the button
          // now, not at 10 s.
          if (firstNudgeAt !== 0 && now - firstNudgeAt >= NUDGE_BUTTON_MS && !recoveryRef.current) {
            setRecovery("stalled");
          }
          const state = player.getPlayerState();
          const ahead =
            state === YT_STATE_BUFFERING || state === YT_STATE_UNSTARTED ? mediaAhead() : 0;
          if (ahead < STUCK_AHEAD_S) {
            heldSince = 0;
            return;
          }
          if (heldSince === 0) heldSince = now;
          if (now - armedAt < STUCK_AFTER_MS || now - heldSince < STUCK_HOLD_MS) return;
          if (lastNudgeAt !== 0 && now - lastNudgeAt < NUDGE_STEP_MS) return;
          if (autoNudgesRef.current >= MAX_AUTO_NUDGES) return;
          const step = autoNudgesRef.current === 0 ? "play" : "pause_play";
          // A player that has never played has not been let play by a tap yet:
          // its pause is left to the host's tap.
          if (step === "pause_play" && !everPlayedRef.current) return;
          lastNudgeAt = now;
          if (firstNudgeAt === 0) firstNudgeAt = now;
          autoNudgesRef.current += 1;
          nudge("auto", step, ahead);
        }, STUCK_POLL_MS);
        stuckWatchRef.current = stuckWatch;
        startWatchRef.current = window.setTimeout(() => {
          startWatchRef.current = null;
          const player = playerRef.current;
          if (gen !== startWatchGenRef.current || !player || playingFiredRef.current) return;
          if (document.visibilityState !== "visible" || visibilityChangedAtRef.current > armedAt) {
            setRecovery("stalled");
            return;
          }
          const loadedFraction = isCurrentVideo() ? player.getVideoLoadedFraction() || 0 : 0;
          const videoId = videoIdRef.current;
          // Some embeds stall repeatedly at a cue but play from 0:00. Keep the
          // automatic retry at the cue and let the host choose the earlier start.
          setRecovery(loadedFraction === 0 && songStartRef.current > 0 ? "from-start" : "stalled");
          const retry = !retriedRef.current && loadedFraction === 0 && videoId !== null;
          onStartStallRef.current?.({
            state: player.getPlayerState(),
            loadedFraction,
            retried: retry,
            videoId,
            aheadSeconds: mediaAhead(),
            nudges: nudgesRef.current,
          });
          if (!retry) return;
          retriedRef.current = true;
          armPlaying();
          watch(false);
          player.unMute();
          player.loadVideoById({ videoId, startSeconds: songStartRef.current });
        }, START_STALL_MS);
      };
      watch(afterTapNudge);
    },
    [armPlaying, cancelStartWatch, isCurrentVideo, mediaAhead, nudge, setRecovery],
  );

  const loadSong = useCallback(
    (videoId: string, startSeconds = 0, startPaused = false) => {
      setEnded(false);
      setErrorCode(null);
      setHasVideo(true);
      appPauseRef.current = startPaused;
      hostPausedRef.current = false;
      songEndedRef.current = false;
      replayFromRef.current = null;
      seekOnPlayRef.current = null;
      retriedRef.current = false;
      nudgesRef.current = 0;
      autoNudgesRef.current = 0;
      nudgedAtRef.current = 0;
      tapNudgedRef.current = false;
      erroredRef.current = false;
      loadAtRef.current = Date.now();
      songStartRef.current = startSeconds;
      videoIdRef.current = videoId;
      setTransport("idle");
      setRecovery(startPaused ? "blocked" : null);
      playingFiredRef.current = false;
      cancelStartWatch();
      const player = playerRef.current;
      if (startPaused) {
        player?.cueVideoById({ videoId, startSeconds });
      } else {
        armPlaying();
        armStartWatch();
        player?.unMute();
        player?.loadVideoById({ videoId, startSeconds });
      }
    },
    [armPlaying, armStartWatch, cancelStartWatch, setRecovery],
  );

  // Play a song that ended again, from `seconds`. A finished song was stopped,
  // and on a stopped video both playVideo and seekTo start it at 0:00
  // (measured on prod 2026-10-27), so it is loaded again at that point. Refs
  // and state setters only, so it is stable for the []-memoised handle.
  const replay = useCallback((seconds: number) => {
    const player = playerRef.current;
    const videoId = videoIdRef.current;
    if (!player || !videoId) return;
    songEndedRef.current = false;
    replayFromRef.current = null;
    seekOnPlayRef.current = null;
    hostPausedRef.current = false;
    appPauseRef.current = false;
    setEnded(false);
    setTransport("playing");
    player.loadVideoById({ videoId, startSeconds: seconds });
  }, []);

  // We render the iframe ourselves (rather than letting YT.Player replace a
  // div) and wait for its `load` event before attaching the API. Otherwise
  // www-widgetapi.js starts a postMessage poll targeted at youtube-nocookie.com
  // while the iframe is still at about:blank, and every ping logs a
  // "target origin does not match" warning until the iframe finishes
  // navigating. Privacy-enhanced mode (youtube-nocookie) also suppresses the
  // doubleclick conversion-pixel CORS errors that the regular youtube.com
  // host emits once a video plays.
  useEffect(() => {
    let cancelled = false;
    // The YT.Player as constructed. YouTube attaches pauseVideo, playVideo and
    // the other methods to it only at the handshake, just before onReady, so
    // playerRef (which every call goes through) is set only in onReady: a buzz
    // that pauses the player before then is a no-op, and the song the parent
    // queued until onReady is loaded paused (useHostPlayer's onPlayerReady).
    // This one is kept so cleanup can destroy a player that never got ready.
    let constructed: YTPlayer | null = null;
    const playerInit = startPlayerInit();
    async function initPlayer(): Promise<void> {
      const apiCached = !!window.YT?.Player;
      const YT = await loadApi().catch(() => null);
      if (cancelled) return;
      if (!YT) {
        retryApiRef.current = () => {
          retryApiRef.current = null;
          setApiFailed(false);
          void initPlayer();
        };
        setApiFailed(true);
        return;
      }
      playerInit.apiLoaded(apiCached);
      await iframeLoad.promise;
      const iframe = containerRef.current;
      if (cancelled || !iframe) return;
      constructed = new YT.Player(iframe, {
        events: {
          onReady: () => {
            if (cancelled) return;
            playerRef.current = constructed;
            setErrorCode(null);
            setLoaded(true);
            playerInit.ready();
            onReadyRef.current?.();
          },
          onAutoplayBlocked: () => {
            if (cancelled || !videoIdRef.current || !isCurrentVideo() || hostPausedRef.current)
              return;
            if (playerRef.current?.getPlayerState() === YT_STATE_PLAYING) return;
            cancelStartWatch();
            setRecovery("blocked");
          },
          onError: (event) => {
            if (cancelled || !isCurrentVideo()) return;
            setErrorCode(event.data);
            if (videoIdRef.current) {
              // After an error the host's Retry playback loads the song again,
              // unless YouTube refuses the video: then no retry can help.
              erroredRef.current = true;
              cancelStartWatch();
              setRecovery(UNPLAYABLE_CODES.has(event.data) ? "refused" : "stalled");
            }
            onErrorRef.current?.(event.data, videoIdRef.current);
          },
          onStateChange: (event) => {
            if (cancelled || !isCurrentVideo(event.data === YT_STATE_PLAYING)) return;
            if (event.data === YT_STATE_PLAYING) {
              // A start during the app's pause: a load that was already on its
              // way, or the host tapping YouTube's own picture (controls=0
              // still plays on a tap). While the console holds playback, the
              // pause wins; once it lets go, the start is the host's play.
              if (appPauseRef.current && !hostPausedRef.current && holdPlaybackRef.current) {
                playerRef.current?.pauseVideo();
                return;
              }
              appPauseRef.current = false;
              hostPausedRef.current = false;
              setRecovery(null);
              setTransport("playing");
              const seekTo = seekOnPlayRef.current;
              if (seekTo !== null) {
                seekOnPlayRef.current = null;
                playerRef.current?.seekTo(seekTo, true);
              }
              if (!playingFiredRef.current) {
                playingFiredRef.current = true;
                playingAtRef.current = Date.now();
                earlyPauseReportedRef.current = false;
                if (playWatchRef.current !== null) {
                  window.clearInterval(playWatchRef.current);
                  playWatchRef.current = null;
                }
                onPlayingRef.current?.("statechange");
                reportNudgedStart();
              }
            }
            // A nudge's own pause is neither the host's pause nor an early one.
            const ownPause =
              event.data === YT_STATE_PAUSED && Date.now() < nudgePauseUntilRef.current;
            if (event.data === YT_STATE_PAUSED && playingFiredRef.current && !ownPause) {
              setTransport("paused");
            }
            if (
              event.data === YT_STATE_PAUSED &&
              playingFiredRef.current &&
              !ownPause &&
              !appPauseRef.current &&
              !earlyPauseReportedRef.current &&
              document.visibilityState === "visible"
            ) {
              const msAfterStart = Date.now() - playingAtRef.current;
              if (msAfterStart <= EARLY_PAUSE_WINDOW_MS) {
                earlyPauseReportedRef.current = true;
                onEarlyPauseRef.current?.(
                  msAfterStart,
                  document.activeElement === containerRef.current ? "player" : "page",
                );
              }
            }
            if (
              event.data === YT_STATE_ENDED &&
              (videoIdRef.current === null || playingFiredRef.current)
            ) {
              const player = playerRef.current;
              endedAtRef.current = player?.getDuration() || player?.getCurrentTime() || 0;
              songEndedRef.current = true;
              replayFromRef.current = null;
              seekOnPlayRef.current = null;
              setEnded(true);
              setTransport("ended");
              player?.stopVideo();
            }
          },
        },
      });
    }
    void initPlayer();
    return () => {
      cancelled = true;
      retryApiRef.current = null;
      if (playWatchRef.current !== null) {
        window.clearInterval(playWatchRef.current);
        playWatchRef.current = null;
      }
      cancelStartWatch();
      if (seekFlashTimerRef.current !== null) window.clearTimeout(seekFlashTimerRef.current);
      const player = constructed;
      constructed = null;
      playerRef.current = null;
      if (typeof player?.destroy === "function") player.destroy();
    };
  }, [cancelStartWatch, iframeLoad, isCurrentVideo, reportNudgedStart, setRecovery]);

  useImperativeHandle(
    ref,
    () => ({
      loadVideoById: loadSong,
      pause: () => {
        // A buzz can pause a song before it ever started; that is no stall.
        hostPausedRef.current = false;
        appPauseRef.current = true;
        cancelStartWatch();
        if (videoIdRef.current && !playingFiredRef.current && !recoveryRef.current) {
          setRecovery("blocked");
        }
        playerRef.current?.pauseVideo();
      },
      play: () => {
        // Wrong / Continue round restart the song, also one the host paused.
        hostPausedRef.current = false;
        appPauseRef.current = false;
        if (videoIdRef.current && !playingFiredRef.current) armPlaying();
        // A song that played to its end was stopped, and playVideo starts it
        // at 0:00. A reload at the point (as the buttons do) is not used here:
        // Wrong / Continue call play() after an RPC await, where a fresh load
        // can be blocked autoplay on iOS. So it plays as before, and its first
        // PLAYING moves it to the point the host picked with back during the
        // buzz, else to where the round started.
        if (songEndedRef.current) {
          const from = replayFromRef.current ?? songStartRef.current;
          songEndedRef.current = false;
          replayFromRef.current = null;
          seekOnPlayRef.current = null;
          setEnded(false);
          setTransport("playing");
          seekOnPlayRef.current = from > 0 ? from : null;
        }
        playerRef.current?.playVideo();
      },
      resumeIfPaused: () => {
        // Only resume from a genuine PAUSED state so a finished (ENDED) clip is
        // never replayed and a live/buffering/idle player is left untouched.
        // A song the host paused stays paused.
        if (hostPausedRef.current) return;
        if (playerRef.current?.getPlayerState() === YT_STATE_PAUSED) {
          appPauseRef.current = false;
          playerRef.current.playVideo();
        }
      },
      stop: () => {
        // A stopped player has no start to watch.
        appPauseRef.current = true;
        hostPausedRef.current = false;
        songEndedRef.current = false;
        replayFromRef.current = null;
        seekOnPlayRef.current = null;
        cancelStartWatch();
        videoIdRef.current = null;
        setRecovery(null);
        setEnded(true);
        setTransport("idle");
        playerRef.current?.stopVideo();
      },
      loadedFraction: () => {
        if (!videoIdRef.current) return 0;
        try {
          return playerRef.current?.getVideoLoadedFraction() || 0;
        } catch {
          return 0;
        }
      },
      playerState: () => {
        try {
          return playerRef.current?.getPlayerState() ?? null;
        } catch {
          return null;
        }
      },
    }),
    [armPlaying, cancelStartWatch, loadSong, setRecovery],
  );

  // The "−10s" / "+10s" confirmation for a jump.
  function showSeekFlash(deltaSeconds: number): void {
    const text = deltaSeconds < 0 ? `−${-deltaSeconds}s` : `+${deltaSeconds}s`;
    setSeekFlash((prev) => ({ text, n: (prev?.n ?? 0) + 1 }));
    if (seekFlashTimerRef.current !== null) window.clearTimeout(seekFlashTimerRef.current);
    seekFlashTimerRef.current = window.setTimeout(() => {
      seekFlashTimerRef.current = null;
      setSeekFlash(null);
    }, SEEK_FLASH_MS);
  }

  // The host's back / forward buttons. Before the song starts there is nothing
  // to move. YouTube keeps a paused song paused across seekTo, so a jump during
  // a buzz stays silent.
  function seekBy(deltaSeconds: number): void {
    const player = playerRef.current;
    if (!player) return;
    if (transport === "ended") {
      // The song played to its end: back replays its last seconds (forward has
      // nothing to skip to). During a buzz back only picks the point, and the
      // song stays silent until Wrong or Continue round plays it from there.
      if (deltaSeconds >= 0) return;
      const target = Math.max(0, (replayFromRef.current ?? endedAtRef.current) + deltaSeconds);
      if (holdPlayback) replayFromRef.current = target;
      else replay(target);
      showSeekFlash(deltaSeconds);
      return;
    }
    const state = player.getPlayerState();
    if (state !== YT_STATE_PLAYING && state !== YT_STATE_PAUSED && state !== YT_STATE_BUFFERING) {
      return;
    }
    const now = player.getCurrentTime() || 0;
    const duration = player.getDuration() || 0;
    let target = Math.max(0, now + deltaSeconds);
    // Stop a second short of the end: a jump past it would end the song.
    if (duration > 0) target = Math.min(target, Math.max(now, duration - 1));
    player.seekTo(target, true);
    showSeekFlash(deltaSeconds);
  }

  // The host's Pause / Play button, Replay once the song has ended.
  function togglePlayback(): void {
    const player = playerRef.current;
    if (!player || holdPlayback) return;
    if (recovery) {
      const videoId = videoIdRef.current;
      const action = recoveryRef.current;
      if (action && action !== "refused" && videoId) {
        onRecoveryTapRef.current?.(action);
        // A load stuck with media loaded (see STUCK_AFTER_MS) started on a pause
        // and a play where a second load failed as often as the first. So the
        // first Retry playback or Play song of a song does that, inside the
        // tap, also for a song a buzz or our own nudge left paused. The next
        // tap, and any tap after a YouTube error, loads the song again.
        const state = player.getPlayerState();
        const ahead =
          action !== "from-start" &&
          !tapNudgedRef.current &&
          !erroredRef.current &&
          (state === YT_STATE_BUFFERING ||
            state === YT_STATE_UNSTARTED ||
            state === YT_STATE_PAUSED)
            ? mediaAhead()
            : 0;
        if (ahead >= STUCK_AHEAD_S) {
          tapNudgedRef.current = true;
          appPauseRef.current = false;
          hostPausedRef.current = false;
          setRecovery(null);
          armStartWatch(true);
          nudge("tap", "pause_play", ahead);
        } else {
          loadSong(videoId, action === "from-start" ? 0 : songStartRef.current);
        }
      }
      return;
    }
    if (transport === "playing") {
      // An app pause for the early-pause telemetry, and no start to watch.
      hostPausedRef.current = true;
      appPauseRef.current = true;
      cancelStartWatch();
      player.pauseVideo();
      setTransport("paused");
    } else if (transport === "paused") {
      hostPausedRef.current = false;
      appPauseRef.current = false;
      player.playVideo();
      setTransport("playing");
    } else if (transport === "ended") {
      replay(songStartRef.current);
    }
  }

  const iframe = (
    <iframe
      ref={containerRef}
      onLoad={iframeLoad.resolve}
      className={styles.player}
      src={EMBED_SRC}
      title="YouTube player"
      allow="autoplay; encrypted-media"
      allowFullScreen
    />
  );
  const retryPlayer = apiFailed ? (
    <button type="button" className="btn btn-primary" onClick={() => retryApiRef.current?.()}>
      Retry player
    </button>
  ) : null;

  if (noCover) {
    // No-cover mode: just the iframe, plus the idle panel until the first
    // video. Parents handle error UX themselves via the onError callback (e.g.
    // surface a toast). data-testid + data-ready are preserved because E2E
    // specs assert on them.
    const frame = (
      <div className={styles.wrapper} data-testid={testId} data-ready={loaded}>
        {iframe}
        {hasVideo ? null : (
          <div className={styles.cover} data-testid={`${testId}-idle`}>
            {retryPlayer ??
              (idleLabel ? <span className={styles.loading}>{idleLabel}</span> : null)}
          </div>
        )}
      </div>
    );
    if (!controls) return frame;
    const recoveryLabel = {
      blocked: "Play song",
      stalled: "Retry playback",
      "from-start": "Play from start",
      refused: "Unavailable here",
    };
    const canSeek = transport !== "idle" && !recovery;
    // The host's buttons sit in their own bar next to the frame, never on the
    // picture: YouTube's rules allow nothing of ours in front of the player.
    return (
      <div className={styles.withControls}>
        {frame}
        <div
          className={styles.transport}
          role="group"
          aria-label="Song controls"
          data-testid={`${testId}-controls`}
        >
          <button
            type="button"
            className={styles.transportBtn}
            onClick={() => seekBy(-SEEK_STEP_S)}
            disabled={!canSeek}
            aria-label={`Back ${SEEK_STEP_S} seconds`}
            data-testid={`${testId}-back`}
          >
            <RewindIcon />
            <span>{SEEK_STEP_S}</span>
          </button>
          <button
            type="button"
            className={`${styles.transportBtn} ${styles.transportToggle} ${
              recovery === "refused" ? styles.transportRefused : ""
            }`}
            onClick={togglePlayback}
            disabled={holdPlayback || recovery === "refused" || (transport === "idle" && !recovery)}
            aria-label={
              recovery
                ? recoveryLabel[recovery]
                : transport === "ended"
                  ? "Replay the song"
                  : transport === "paused"
                    ? "Play the song"
                    : "Pause the song"
            }
            data-testid={`${testId}-toggle`}
          >
            {recovery ? (
              <span>{recoveryLabel[recovery]}</span>
            ) : transport === "ended" ? (
              <RewindIcon />
            ) : transport === "paused" ? (
              <PlayIcon />
            ) : (
              <PauseIcon />
            )}
          </button>
          <button
            type="button"
            className={styles.transportBtn}
            onClick={() => seekBy(SEEK_STEP_S)}
            disabled={!canSeek || transport === "ended"}
            aria-label={`Forward ${SEEK_STEP_S} seconds`}
            data-testid={`${testId}-forward`}
          >
            <span>{SEEK_STEP_S}</span>
            <ForwardIcon />
          </button>
          {seekFlash ? (
            <span key={seekFlash.n} className={styles.seekFlash} aria-hidden="true">
              {seekFlash.text}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  const overlayHidden = hideOverlay && loaded && errorCode === null && !ended && !coverWhilePaused;
  // When the video is loaded but the parent is covering it during a buzz
  // pause, show no copy at all -- "Ready" was leftover from the pre-load
  // state and reads as a YouTube splash. The cover still hides the iframe.
  const showLabel = errorCode !== null || ended || !loaded;
  return (
    <div className={styles.wrapper} data-testid={testId} data-ready={loaded}>
      {iframe}
      <div
        className={`${styles.cover} ${overlayHidden ? styles.coverHidden : ""}`}
        role={errorCode !== null ? "alert" : undefined}
      >
        {retryPlayer ??
          (showLabel ? (
            errorCode !== null ? (
              <span className={styles.error}>Video unavailable; manager can pick a new song.</span>
            ) : ended ? (
              <span className={styles.loading}>Song ended</span>
            ) : (
              <span className={styles.loading}>Loading player...</span>
            )
          ) : null)}
      </div>
    </div>
  );
});
