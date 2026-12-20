import { useEffect, useLayoutEffect, useRef, useState, type ComponentRef } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { EndScreen } from "../components/EndScreen";
import { ExpiryCountdown } from "../components/ExpiryCountdown";
import { HostRecoveryLink } from "../components/HostRecoveryLink";
import { InviteButton, InviteCard } from "../components/InviteTeams";
import { LegalLinks } from "../components/LegalLinks";
import { Skeleton } from "../components/Skeleton";
import { Setlist } from "../components/Setlist";
import { SoundtrackBadge } from "../components/SoundtrackBadge";
import { TeamRescueModal } from "../components/TeamRescueModal";
import { TvBrowserNotice } from "../components/TvBrowserNotice";
import { YouTubePlayer } from "../components/YouTubePlayer";
import {
  CalendarIcon,
  CheckIcon,
  CloseIcon,
  FilmIcon,
  LaurelIcon,
  MicIcon,
  NoteIcon,
  RefreshIcon,
} from "../components/icons";
import { useGameChannel } from "../hooks/useGameChannel";
import { useKeepBackendWarm } from "../hooks/useKeepBackendWarm";
import { useManagerToken } from "../hooks/useManagerToken";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { usePlayerReady } from "../hooks/usePlayerReady";
import { useResumeOnVisible } from "../hooks/useResumeOnVisible";
import { useHostPlayer } from "../hooks/useHostPlayer";
import { useScoring } from "../hooks/useScoring";
import { useSetlistProgress } from "../hooks/useSetlistProgress";
import { forgetFinishedGame, getFinishedGameStart, parseRecoveryHash } from "../lib/managerToken";
import {
  ARTIST_POINTS,
  BONUS_POINTS,
  SOUNDTRACK_POINTS,
  TITLE_POINTS,
  WRONG_BUZZ_PENALTY,
} from "../lib/scoring";
import styles from "./ManagerConsolePage.module.css";

// The two-column laptop layout (issue #370). Keep it equal to the breakpoint
// of the "Laptop fit" block in ManagerConsolePage.module.css.
const LAPTOP_LAYOUT = "(min-width: 1024px)";

export function ManagerConsolePage() {
  const { gameCode = "" } = useParams<{ gameCode: string }>();
  return <ManagerConsole key={gameCode} gameCode={gameCode} />;
}

function ManagerConsole({ gameCode }: { gameCode: string }) {
  const { hash, pathname, search } = useLocation();
  const navigate = useNavigate();
  // Adopt a backup-host-link token (T4.10) — see useManagerToken for the full
  // resolution order (stored wins, else adopt a well-formed #mt= fragment, else
  // the in-mount ref). Isolated into its own hook so the intentional in-render
  // ref access stays contained there rather than tainting this render.
  const managerToken = useManagerToken(gameCode, hash);

  // Scrub the adopted token out of the address bar and this history entry so
  // it doesn't linger in screenshots or a shared device's history. replace
  // keeps Back working (no extra entry for the tokened URL).
  useEffect(() => {
    if (parseRecoveryHash(hash)) {
      navigate(pathname + search, { replace: true });
    }
  }, [hash, pathname, search, navigate]);
  const { state, status, finalBoard, refresh, sendSongSignal } = useGameChannel(gameCode);
  const [finishedStart] = useState(() => getFinishedGameStart(gameCode));
  const liveStart = state ? String(Date.parse(state.game.started_at)) : null;
  const resultsGame = state?.game ?? finalBoard?.game;
  const canViewResults =
    resultsGame?.status === "ended" && finishedStart === String(Date.parse(resultsGame.started_at));
  const checkingFinishedGame = finishedStart !== null && !state && status !== "gone";
  useEffect(() => {
    if (
      finishedStart !== null &&
      (status === "gone" || (liveStart && liveStart !== finishedStart))
    ) {
      forgetFinishedGame(gameCode, finishedStart);
    }
  }, [gameCode, finishedStart, liveStart, status]);
  const gameStatus = state?.game.status;
  const sawLiveConsole = useRef(false);
  const finalHeading = useRef<ComponentRef<"h1">>(null);
  useLayoutEffect(() => {
    if (!managerToken || !gameStatus || status === "connecting" || status === "gone") return;
    if (gameStatus !== "ended") {
      sawLiveConsole.current = true;
    } else if (sawLiveConsole.current) {
      sawLiveConsole.current = false;
      window.scrollTo(0, 0);
      finalHeading.current?.focus({ preventScroll: true });
    }
  }, [gameStatus, managerToken, status]);
  const player = usePlayerReady();
  // Host-only "reconnect a team" rescue modal (issue #183).
  const [rescueOpen, setRescueOpen] = useState(false);
  // One column (phones, tablets): before the game, Start game sits right
  // under the invite card instead of at the bottom of the round card. Where
  // matchMedia is missing (jsdom) this reads as the laptop layout, which keeps
  // Start in the round card.
  const laptopLayout = useMediaQuery(LAPTOP_LAYOUT, true);

  // Keep the Render-hosted API warm while a game is running so the host's
  // occasional REST calls (End game / Kick) and late team joins don't
  // hit a mid-game cold start. See useKeepBackendWarm for the why.
  useKeepBackendWarm(state?.game?.status === "playing" || state?.game?.status === "waiting");

  // The player machinery (next-song peek + song-start telemetry + error and
  // stall reports) and the scoring/round actions (award_attempt /
  // release_buzz_lock / select_next_song / bonus / end / extend) live in two
  // hooks; the page is layout + wiring. handleNextRound drives the player, so
  // scoring takes it as an argument.
  // sendSongSignal: the host tells the phones and the Display when a round's
  // song is loading and when it plays (lib/songLoading.ts).
  const hostPlayer = useHostPlayer(gameCode, managerToken, state, player, sendSongSignal);
  const {
    playerRef,
    onPlayerReady,
    handlePlayerPlaying,
    handlePlayerError,
    handleStartStall,
    handleEarlyPause,
    handleRecoveryTap,
    livePlayer,
  } = hostPlayer;
  const scoring = useScoring(gameCode, managerToken, state, player.ready, hostPlayer, refresh);
  const {
    currentSong,
    advancingRound,
    verdictPending,
    scoreFeedback,
    busy,
    endConfirmOpen,
    setEndConfirmOpen,
    bonusOpen,
    setBonusOpen,
    pendingTitle,
    pendingArtist,
    pendingWrong,
    pendingContinue,
    pendingExtendFor,
    handleCorrectTitle,
    handleCorrectArtist,
    handleCorrectSoundtrack,
    handleContinueRound,
    handleWrong,
    handleNextRound,
    handleExtendGame,
    handleBonus,
    performEnd,
  } = scoring;
  // A game from the host's own songs: how many are left, asked again each
  // round. Null for a normal game (one call per mount, then none). No token
  // until the game has loaded: a reload mid-game would otherwise ask for
  // round 0 and then again for the real round.
  const setlistProgress = useSetlistProgress(
    gameCode,
    state?.game ? managerToken : null,
    state?.game?.round_number ?? 0,
  );

  // When we get the buzz lock signal, pause playback on the live player.
  // (Handled inside useScoring so the pause fires alongside the pending-flag
  // resets that key off the same buzzed_team_id transition.)

  // Recover a song the browser paused when the host backgrounded the tab / locked
  // their phone: when the tab becomes visible again, resume the live player — but
  // only while a song should actually be audible (game in progress, no buzz
  // holding the scoring pause). resumeIfPaused is itself a no-op unless the
  // player is genuinely paused, so an ended/idle player is never nudged and a
  // finished clip is never replayed. Best-effort on strict mobile autoplay.
  useResumeOnVisible(
    () => state?.game.status === "playing" && state?.game.buzzed_team_id == null,
    () => livePlayer()?.resumeIfPaused(),
  );

  // A YouTube error on the player. A video that cannot play for this host (a
  // country block, for one) is skipped: the console moves to the next round by
  // itself, once in a row. Every other error stays with the host's buttons.
  function onPlayerError(code: number, videoId: string | null) {
    const skipping =
      videoId !== null && hostPlayer.canSkipUnplayable(code) && scoring.canSkipSong(videoId);
    handlePlayerError(code, videoId, currentSong, skipping);
    if (skipping) scoring.skipUnplayableSong(code, videoId);
  }

  if (!managerToken && !canViewResults && !checkingFinishedGame) {
    return (
      <main className={styles.shell}>
        <p className="error">You're not the host of this game.</p>
        <p className="muted">
          Only the person who created game <strong>{gameCode}</strong> can manage it from this
          browser. If you meant to play, head home and join with the game code.
        </p>
        <p className="muted">
          Are you the host on a new device? Open the game's backup host link here (scan its QR or
          paste the copied link) and this browser becomes the console.
        </p>
        <p>
          <Link to="/" className="btn btn-ghost">
            Back to home
          </Link>
        </p>
      </main>
    );
  }

  if (status === "gone" || (state && !state.game)) {
    // The final scoreboard + song export survive the delete (I-FinalBoard):
    // render them from the hook's last-known snapshot so a host whose game was
    // swept mid-view still gets the podium and can still export the songs that
    // played (the songs table is durable, so the Setlist's lookup works after
    // the ephemeral rows are gone). No snapshot falls back to the bare message.
    if (finalBoard) {
      const boardTeams = Array.from(finalBoard.teams.values());
      return (
        <main className={styles.shell}>
          <p className="muted">This game has ended or expired.</p>
          <EndScreen teams={boardTeams} gameCode={gameCode} />
          <div className={styles.endActions}>
            <Setlist game={finalBoard.game} rounds={finalBoard.rounds} teams={boardTeams} />
            <Link to="/" className="btn btn-primary">
              Back to home
            </Link>
            <LegalLinks />
          </div>
        </main>
      );
    }
    return (
      <main className={styles.shell}>
        <p className="error">This game no longer exists.</p>
      </main>
    );
  }

  if (!state || status === "connecting") {
    return (
      <main className={styles.shell} aria-busy="true">
        <p className="muted">Connecting to game…</p>
        <div className={styles.skeletonStack}>
          <Skeleton height={72} />
          <Skeleton height={260} />
          <Skeleton height={180} />
        </div>
      </main>
    );
  }

  const game = state.game;
  const teams = Array.from(state.teams.values());

  if (game.status === "ended") {
    // Prefer the snapshot: once the post-end sweep starts cascade-deleting
    // team rows, live `state` shrinks while the snapshot holds the full board
    // and complete round history for the export (I-FinalBoard).
    const board = finalBoard ?? state;
    const boardTeams = Array.from(board.teams.values());
    return (
      <main className={styles.shell}>
        <EndScreen teams={boardTeams} gameCode={gameCode} headingRef={finalHeading} />
        <div className={styles.endActions}>
          <Setlist game={board.game} rounds={board.rounds} teams={boardTeams} />
          <Link to="/" className="btn btn-primary">
            Back to home
          </Link>
          <LegalLinks />
        </div>
      </main>
    );
  }

  if (!managerToken) return null;

  const lockedTeam = game.buzzed_team_id != null ? state.teams.get(game.buzzed_team_id) : null;
  const round = state.currentRound;
  const titleClaimedById = round?.title_claimed_by ?? null;
  const artistClaimedById = round?.artist_claimed_by ?? null;

  const statusClass = game.status === "playing" ? styles.statusPlaying : styles.statusWaiting;

  // Disabled props deliberately do NOT read `busy`: a shared click-driven busy
  // toggle both created a visible disable->enable->disable flash AND silently
  // dropped a *distinct* second click that landed inside the first action's
  // window (Correct Song then quickly Wrong -- F-P1-8 / F-P2-2). Each per-round
  // action instead uses its own pending-flag handoff (set on click, cleared
  // when the round changes or the lock clears) so it stays disabled across the
  // RPC->Realtime gap without blocking a different action; a same-action
  // double-fire is caught synchronously by that action's inFlightRef. End game
  // and Bonus still gate on `busy` because they fire at most once or twice per
  // game and any flash there is imperceptible.
  const isSoundtrackRound = currentSong?.is_soundtrack === true;
  // Soundtrack rounds ask players to name the film/show, which is stored in
  // `artist`; that's the answer the host judges and the only text the display
  // reveals. The song/clip name in `title` is shown as a smaller hint, and only
  // when it actually differs from the film name (older rows duplicate them).
  let songPrimaryLine: string | null = null;
  let songSecondaryLine: string | null = null;
  if (currentSong) {
    if (isSoundtrackRound) {
      songPrimaryLine = currentSong.artist;
      songSecondaryLine = currentSong.title !== currentSong.artist ? currentSong.title : null;
    } else {
      songPrimaryLine = currentSong.title;
      songSecondaryLine = currentSong.artist;
    }
  }
  // Host-only: the host may ask the teams for the year and award it with
  // Bonus. Players and the Display never see it.
  const songYear = currentSong?.release_year ?? null;
  const canJudge = lockedTeam != null && round != null && game.buzz_attempt_id != null;
  const titleActionDisabled =
    !canJudge || titleClaimedById != null || pendingTitle === game.buzz_attempt_id;
  const artistActionDisabled =
    !canJudge || artistClaimedById != null || pendingArtist === game.buzz_attempt_id;
  const soundtrackActionDisabled =
    !canJudge ||
    titleClaimedById != null ||
    artistClaimedById != null ||
    pendingTitle === game.buzz_attempt_id ||
    pendingArtist === game.buzz_attempt_id;
  const wrongActionDisabled = !canJudge || pendingWrong === game.buzz_attempt_id;
  const continueDisabled = !canJudge || pendingContinue === game.buzz_attempt_id;
  // A buzz keeps the song paused while the team answers. Once the song and the
  // artist are both claimed (a soundtrack round's Correct claims both), there
  // is nothing left to answer: the host may play the song again, though the
  // team keeps the floor until Continue round, Wrong or Next round.
  const roundFullyClaimed = titleClaimedById != null && artistClaimedById != null;
  const holdPlayback = advancingRound || (game.buzzed_team_id != null && !roundFullyClaimed);
  const nextRoundDisabled = !player.ready || verdictPending;
  // Bonus is independent of buzz state — it stays actionable as long as the
  // page isn't mid-request. (It must NOT be wrapped in an aria-disabled
  // group, or screen readers + Playwright's toBeEnabled() treat it as
  // disabled whenever no team has buzzed.)
  const bonusDisabled = busy;
  // While the YouTube player is still constructing, the Start/Next button is
  // disabled; label it as progress ("Loading player…") rather than leaving it
  // reading "Start game" so it doesn't look like a dead button.
  const nextRoundLabel = !player.ready
    ? "Loading player…"
    : game.status === "waiting"
      ? "Start game"
      : "Next round";
  // Shown over a player that has not been given a video yet: on the waiting
  // screen it points at the Start button, and after a mid-game reload it covers
  // the gap until the current song is loaded back in.
  const idleLabel =
    game.status !== "waiting"
      ? "Loading song…"
      : player.ready
        ? "Ready — press Start game"
        : "Loading player…";
  // Before the game on a phone, Start game is the one action that matters, so
  // it moves up under the invite card (in the flow: nothing may sit over the
  // video), and the round card drops its Continue / Start row until Start.
  // One element either way, so `start-round` stays a single button.
  const startUnderInvite = game.status === "waiting" && !laptopLayout;
  const startButton = (
    <button
      className={`btn btn-primary ${styles.awardBtn}`}
      onClick={() => void handleNextRound()}
      disabled={nextRoundDisabled}
      data-testid="start-round"
    >
      {nextRoundLabel}
    </button>
  );

  const scoreReadout =
    scoreFeedback && !bonusOpen ? (
      <p className={styles.scoreFeedback} data-testid="host-score" role="status">
        <strong>{scoreFeedback.name}</strong> · {scoreFeedback.total} pts
        {scoreFeedback.pending && ` · ${scoreFeedback.pending}`}
      </p>
    ) : null;

  // Last in the round card, under the round buttons: the phone player is
  // sized from the height of everything above them (ManagerConsolePage.module.css).
  const setlistLine = setlistProgress ? (
    <p className={styles.setlistProgress} data-testid="setlist-progress">
      {setlistProgress.listLeft === 0 && setlistProgress.extraSongs > 0
        ? `Your songs are done. Now: more by the same artists (${setlistProgress.extraLeft} left)`
        : `Your songs: ${setlistProgress.listLeft} of ${setlistProgress.listSongs} left`}
    </p>
  ) : null;

  const isPlaying = game.status === "playing";
  const hostTools = (
    <div className={styles.hostTools}>
      <HostRecoveryLink gameCode={gameCode} managerToken={managerToken} />
      {teams.length > 0 ? (
        <button
          type="button"
          className={styles.rescueTrigger}
          onClick={() => setRescueOpen(true)}
          data-testid="rescue-open"
        >
          <RefreshIcon />
          Reconnect a team
        </button>
      ) : null}
    </div>
  );

  return (
    <main className={styles.shell}>
      <header className={styles.header}>
        <div className={styles.codeGroup}>
          <div className={styles.codeBlock}>
            <span className={styles.codeLabel}>Game code</span>
            <span className={styles.code}>{gameCode}</span>
          </div>
          {/* Before the game the invite is a card below; during it, this
              button opens the same QR + share sheet for late teams. */}
          {game.status === "playing" ? <InviteButton gameCode={gameCode} /> : null}
        </div>
        <span className={`${styles.statusPill} ${statusClass}`}>{game.status}</span>
        <div className={styles.headerMeta}>
          <span className="muted">Round {game.round_number}</span>
        </div>
      </header>

      <ExpiryCountdown
        expiresAt={game.expires_at}
        extendPending={pendingExtendFor === game.expires_at}
        onExtend={() => void handleExtendGame()}
      />

      {/* Only on a TV browser: songs start slowly there, so it suggests
          hosting from a phone (via the backup host link) and putting the
          Display screen on the TV. Dismissible per game. */}
      <TvBrowserNotice page="console" gameCode={gameCode} />

      {/* During play, recovery follows the round controls in the phone stack.
          Laptops keep the round card beside the player (issue #370). */}
      <div className={styles.column}>
        {isPlaying ? null : hostTools}

        {game.status === "waiting" ? <InviteCard gameCode={gameCode} teams={teams} /> : null}

        {startUnderInvite ? startButton : null}

        {/* One player, always on screen (YouTube's embed rules), with the
            host's back / pause / forward buttons in a bar beside the picture,
            never over it. */}
        <div className={styles.playerStack}>
          <YouTubePlayer
            ref={playerRef}
            noCover
            onReady={onPlayerReady}
            onPlaying={handlePlayerPlaying}
            onError={onPlayerError}
            onStartStall={(info) => handleStartStall(info, currentSong)}
            onEarlyPause={(ms) => handleEarlyPause(ms, currentSong)}
            onRecoveryTap={handleRecoveryTap}
            idleLabel={idleLabel}
            controls
            holdPlayback={holdPlayback}
          />
        </div>

        <section className={isPlaying ? `${styles.card} ${styles.playingRound}` : styles.card}>
          {currentSong ? (
            <div className={styles.songBlock}>
              {isSoundtrackRound ? <SoundtrackBadge /> : null}
              <div className={styles.songLineRow}>
                <p className={styles.songLine} data-testid="song-title">
                  {songPrimaryLine}
                </p>
                {songYear != null ? (
                  <span className={styles.yearChip} data-testid="song-year">
                    <CalendarIcon />
                    {songYear}
                  </span>
                ) : null}
              </div>
              {songSecondaryLine ? <p className={styles.songMeta}>{songSecondaryLine}</p> : null}
            </div>
          ) : (
            <p className={styles.songMeta}>No round started yet.</p>
          )}

          {round && game.status === "playing" && !isSoundtrackRound ? (
            <div className={styles.tokenChips} aria-label="Round token state">
              <span
                className={`${styles.tokenChip} ${titleClaimedById ? styles.tokenChipClaimed : ""}`}
                data-testid="token-chip-title"
                data-claimed={titleClaimedById ? "true" : "false"}
              >
                Song {titleClaimedById ? <CheckIcon /> : "open"}
              </span>
              <span
                className={`${styles.tokenChip} ${
                  artistClaimedById ? styles.tokenChipClaimed : ""
                }`}
                data-testid="token-chip-artist"
                data-claimed={artistClaimedById ? "true" : "false"}
              >
                Artist {artistClaimedById ? <CheckIcon /> : "open"}
              </span>
            </div>
          ) : null}

          {/* Reserved status strip: during play this is always mounted at a
              fixed height, so the scoring buttons never shift when a buzz
              lands (previously a conditionally-mounted banner pushed the row
              down). Locked and idle share the same box metrics; only the
              colour + text change. Keep the "buzzed in" wording so the status
              stays greppable for the e2e/unit assertions. The single inner
              span keeps the team name and the sentence one run of text: as
              direct flex children they became two side-by-side columns when
              a long name wrapped. */}
          {game.status === "playing" ? (
            <div
              className={`${styles.statusStrip} ${
                lockedTeam ? styles.statusStripLocked : styles.statusStripWaiting
              }`}
              role="status"
              aria-live="polite"
            >
              <span className={styles.statusText} data-testid="status-text">
                {lockedTeam ? (
                  <>
                    <span className={styles.lockedTeam}>{lockedTeam.name}</span> buzzed in — score
                    it:
                  </>
                ) : (
                  "Waiting for a buzz…"
                )}
              </span>
            </div>
          ) : null}

          <div
            className={`${styles.scoreRow} ${isSoundtrackRound ? styles.scoreRowSoundtrack : ""}`}
          >
            {isSoundtrackRound ? (
              <button
                type="button"
                className={`${styles.scoreBtn} ${styles.scorePositive}`}
                onClick={() => void handleCorrectSoundtrack()}
                disabled={soundtrackActionDisabled}
                data-testid="score-soundtrack"
              >
                <span className={styles.scoreLabel}>
                  <FilmIcon />
                  Correct
                </span>
                <span className={styles.scorePoints}>+{SOUNDTRACK_POINTS}</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className={`${styles.scoreBtn} ${styles.scorePositive}`}
                  onClick={() => void handleCorrectTitle()}
                  disabled={titleActionDisabled}
                  data-testid="score-title"
                >
                  <span className={styles.scoreLabel}>
                    <NoteIcon />
                    Correct Song
                  </span>
                  <span className={styles.scorePoints}>+{TITLE_POINTS}</span>
                </button>
                <button
                  type="button"
                  className={`${styles.scoreBtn} ${styles.scorePositive}`}
                  onClick={() => void handleCorrectArtist()}
                  disabled={artistActionDisabled}
                  data-testid="score-artist"
                >
                  <span className={styles.scoreLabel}>
                    <MicIcon />
                    Correct Artist
                  </span>
                  <span className={styles.scorePoints}>+{ARTIST_POINTS}</span>
                </button>
              </>
            )}
            <button
              type="button"
              className={`${styles.scoreBtn} ${styles.scoreNegative} ${styles.wrongBtn}`}
              onClick={() => void handleWrong()}
              disabled={wrongActionDisabled}
              data-testid="score-wrong"
            >
              <span className={styles.scoreLabel}>
                <CloseIcon />
                Wrong
              </span>
              <span className={styles.scorePoints}>-{WRONG_BUZZ_PENALTY}</span>
            </button>
            <button
              type="button"
              className={`${styles.scoreBtn} ${styles.scoreBonus} ${bonusOpen ? styles.scoreActiveBonus : ""}`}
              onClick={() => setBonusOpen((o) => !o)}
              disabled={bonusDisabled}
              aria-expanded={bonusOpen}
              aria-controls="bonus-team-picker"
              data-testid="score-bonus"
            >
              <span className={styles.scoreLabel}>
                <LaurelIcon />
                Bonus
              </span>
              <span className={styles.scorePoints}>+{BONUS_POINTS}</span>
            </button>
          </div>

          <div className={styles.bonusPickerSlot}>
            {bonusOpen ? (
              <div
                id="bonus-team-picker"
                className={styles.bonusPicker}
                role="group"
                aria-label="Pick a team for the bonus"
              >
                <span className={styles.bonusPickerHint}>Award +{BONUS_POINTS} to:</span>
                <div className={styles.bonusPickerList}>
                  {teams.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className={`btn ${styles.bonusTeamBtn}`}
                      onClick={() => void handleBonus(t.id, t.name)}
                      disabled={busy}
                      aria-label={`Award +${BONUS_POINTS} bonus to ${t.name}`}
                      data-testid={`bonus-team-${t.id}`}
                    >
                      {t.name}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            {laptopLayout ? scoreReadout : null}
          </div>

          {startUnderInvite ? null : (
            <div className={styles.actionsInline}>
              <button
                className={`btn ${styles.continueBtn}`}
                onClick={() => void handleContinueRound()}
                disabled={continueDisabled}
                data-testid="continue-round"
              >
                Continue round
              </button>
              {startButton}
            </div>
          )}
          {laptopLayout ? null : scoreReadout}
          {setlistLine}
        </section>

        {isPlaying ? hostTools : null}

        <footer className={styles.endGameFooter}>
          <button
            className="btn btn-danger"
            onClick={() => setEndConfirmOpen(true)}
            disabled={busy}
            data-testid="end-game"
          >
            End game
          </button>
          {/* Beside End game, in the row it already takes: no extra height,
              and nowhere near the video. */}
          <LegalLinks className={styles.footerLegal} />
        </footer>
      </div>

      <ConfirmDialog
        open={endConfirmOpen}
        title="End the game now?"
        message="No more rounds can be played and teams will see the final scoreboard."
        confirmLabel="End game"
        destructive
        onConfirm={() => {
          setEndConfirmOpen(false);
          void performEnd();
        }}
        onCancel={() => setEndConfirmOpen(false)}
      />

      {rescueOpen ? (
        <TeamRescueModal
          gameCode={gameCode}
          managerToken={managerToken}
          teams={teams}
          onClose={() => setRescueOpen(false)}
        />
      ) : null}
    </main>
  );
}
