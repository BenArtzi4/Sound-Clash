import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";
import { useAutoAnimate } from "@formkit/auto-animate/react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { EndScreen } from "../components/EndScreen";
import { HostYourOwnTv } from "../components/HostYourOwn";
import { GameCodeField } from "../components/GameCodeField";
import { PointChange } from "../components/PointChange";
import { QRPanel } from "../components/QRPanel";
import { RoundCountdown } from "../components/RoundCountdown";
import { useSongLoading } from "../hooks/useSongLoading";
import { Skeleton } from "../components/Skeleton";
import { SoundtrackBadge } from "../components/SoundtrackBadge";
import { CheckIcon, ExpandIcon, FilmIcon, MicIcon, NoteIcon } from "../components/icons";
import { useFullscreen } from "../hooks/useFullscreen";
import { useGameChannel } from "../hooks/useGameChannel";
import { useWakeLock } from "../hooks/useWakeLock";
import { CODE_RE, normalizeCode } from "../lib/gameCode";
import { fetchSongById } from "../lib/songMetadata";
import type { Song, Team } from "../lib/types";
import { Logo } from "../components/Logo";
import styles from "./DisplayPage.module.css";

interface PointEvent {
  id: string;
  teamName: string;
  delta: number;
}

const ANSWER_DURATION_SEC = 10;

// Issue #179: the public board shows only the top 5 teams so the "who's
// winning" story stays readable across a room. Every team that falls off the
// board keeps its own place + score on its phone (see TeamGameplayPage).
const MAX_BOARD_TEAMS = 5;

// Dense ranks over score-sorted teams: teams tied on score share a place (…,2,2,4
// → returned as 2,2,3 dense) and the next distinct score is +1. Matches the
// final EndScreen so a team's rank/medal doesn't visibly renumber the instant
// the game ends (game-rules.md §4: "tied teams share the win").
function denseRanks(teams: Team[]): number[] {
  const ranks: number[] = [];
  let rank = 0;
  let prevScore: number | null = null;
  for (const t of teams) {
    if (prevScore === null || t.score !== prevScore) {
      rank += 1;
      prevScore = t.score;
    }
    ranks.push(rank);
  }
  return ranks;
}

// One reveal row. Unclaimed shows a masked placeholder (README decision 8):
// blocks of varying width standing in for the hidden words, aria-hidden with a
// visually-hidden caption for screen readers. `data-revealed` is the machine
// contract that replaced the literal "???" text. `dir="auto"` lets a Hebrew
// title run right-to-left inside an otherwise LTR page.
function RevealRow({
  testId,
  icon,
  text,
  revealed,
}: {
  testId: string;
  icon: ReactNode;
  text: string;
  revealed: boolean;
}) {
  return (
    <div
      className={`${styles.revealRow} ${revealed ? styles.revealRowOpen : ""}`}
      data-testid={testId}
      data-revealed={revealed ? "true" : "false"}
      dir="auto"
    >
      <span className={styles.revealIcon} aria-hidden="true">
        {icon}
      </span>
      {revealed ? (
        <span className={styles.revealText}>{text}</span>
      ) : (
        <>
          <span className={styles.revealMask} aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
            <i />
          </span>
          <span className="visually-hidden">Not revealed yet</span>
        </>
      )}
    </div>
  );
}

function BoardRow({
  team,
  rank,
  medal,
  buzzed,
}: {
  team: Team;
  rank: number;
  medal: string;
  buzzed: boolean;
}) {
  return (
    <li
      data-team-id={team.id}
      data-rank={rank}
      className={`${styles.bigRow} ${medal} ${buzzed ? styles.bigRowBuzzed : ""}`}
    >
      <span className={styles.bigRank}>{rank}</span>
      <span className={styles.bigName}>{team.name}</span>
      <span className={styles.bigScore}>{team.score}</span>
    </li>
  );
}

export function DisplayPage() {
  const { gameCode } = useParams<{ gameCode?: string }>();
  if (!gameCode) {
    return <DisplayEntry />;
  }
  return <DisplayBoard gameCode={gameCode.toUpperCase()} />;
}

function DisplayEntry() {
  const navigate = useNavigate();
  const [code, setCode] = useState("");

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = normalizeCode(code);
    if (!CODE_RE.test(trimmed)) return;
    navigate(`/display/${trimmed}`);
  }

  return (
    <main className={styles.entry}>
      <form className={styles.entryCard} onSubmit={handleSubmit}>
        <div className={styles.brand}>
          <Logo size="small" />
        </div>
        <h1>Display</h1>
        <p className="muted">Enter the game code to open a read-only scoreboard.</p>
        <GameCodeField value={code} onChange={setCode} ariaLabel="Game code" autoFocus required />
        <span className={styles.entryCounter} aria-hidden="true">
          {code.length}/6
        </span>
        <div className={styles.entryActions}>
          <Link to="/" className="btn btn-ghost">
            Cancel
          </Link>
          <button type="submit" className="btn btn-primary" disabled={!CODE_RE.test(code)}>
            Open
          </button>
        </div>
      </form>
    </main>
  );
}

function DisplayBoard({ gameCode }: { gameCode: string }) {
  const { state, status, finalBoard, songSignal } = useGameChannel(gameCode);
  // "Song loading…" between the host's song_loading and song_playing for the
  // round on screen (lib/songLoading.ts); a buzz hides it.
  const songLoading = useSongLoading(songSignal, {
    roundNumber: state?.game.round_number,
    playing: state?.game.status === "playing",
    locked: state?.game.buzzed_team_id != null,
  });
  // Board reorders animate (WAAPI transform/opacity, ~400ms). auto-animate is
  // imported here and nowhere else — it must never reach the player or console
  // bundles (README decision 7); frontend/scripts/check-bundle.mjs enforces it.
  // It no-ops under prefers-reduced-motion on its own.
  const [boardRef] = useAutoAnimate<HTMLOListElement>({ duration: 400 });
  const [pointEvents, setPointEvents] = useState<PointEvent[]>([]);
  const [currentSong, setCurrentSong] = useState<Song | null>(null);
  // Track the frame size so the QR footer can shrink on short / OS-scaled
  // laptop displays and on phones instead of starving the scoreboard (the CSS
  // grid already shrinks the rows to fit, but a 220px QR block on a 720px
  // frame left the standings almost no room).
  const [viewport, setViewport] = useState(() =>
    typeof window !== "undefined"
      ? { width: window.innerWidth, height: window.innerHeight }
      : { width: 1920, height: 1080 },
  );
  useEffect(() => {
    const onResize = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const fullscreen = useFullscreen();
  // A display that dims or locks takes the TV with it (a mirrored phone locks
  // after a minute untouched). Held until the game row is gone.
  useWakeLock(status !== "gone");
  const prevScoresRef = useRef<Record<string, number>>({});
  const eventSeqRef = useRef(0);

  // Fetch the current round's song so the reveal panel can display the
  // actual title / artist text once the manager confirms a correct answer.
  // Mirrors the lookup in ManagerConsolePage.tsx so all three roles can
  // surface the same metadata after a token is claimed.
  const currentRoundSongId = state?.currentRound?.song_id ?? null;
  useEffect(() => {
    if (!currentRoundSongId) {
      setCurrentSong(null);
      return;
    }
    if (currentSong && currentSong.id === currentRoundSongId) return;
    let cancelled = false;
    // fetchSongById retries transient failures with bounded backoff (F-P1-7)
    // so one blip doesn't blank the reveal for the whole round. It asks the
    // game-scoped round_song RPC (mig 053), so it needs the code.
    void fetchSongById(gameCode, currentRoundSongId, () => cancelled).then((song) => {
      if (cancelled || !song) return;
      setCurrentSong(song);
    });
    return () => {
      cancelled = true;
    };
    // currentSong is included via the .id chain; full-object dep would
    // re-run on every render and re-fetch the same song.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentRoundSongId, currentSong?.id]);

  useEffect(() => {
    if (!state) return;
    const events: PointEvent[] = [];
    for (const t of state.teams.values()) {
      const prev = prevScoresRef.current[t.id];
      if (prev !== undefined && t.score !== prev) {
        eventSeqRef.current += 1;
        events.push({
          id: `${t.id}-${eventSeqRef.current}`,
          teamName: t.name,
          delta: t.score - prev,
        });
      }
      prevScoresRef.current[t.id] = t.score;
    }
    if (events.length > 0) {
      setPointEvents((current) => [...current, ...events]);
    }
  }, [state]);

  if (status === "gone") {
    // The final scoreboard survives the delete (I-FinalBoard): render the
    // podium from the hook's last-known snapshot with a "gone" banner on top.
    // No snapshot (this screen never saw the live game — e.g. it opened
    // straight onto an already-swept code) falls back to the bare banner.
    return (
      <main className={finalBoard ? `${styles.shell} ${styles.shellEnd}` : styles.shell}>
        <div className={`${styles.banner} ${styles.bannerEnded}`}>Game has ended or expired.</div>
        {finalBoard ? (
          <div className={styles.endFrame}>
            <EndScreen teams={Array.from(finalBoard.teams.values())} gameCode={gameCode} fit />
          </div>
        ) : null}
      </main>
    );
  }

  if (!state) {
    return (
      <main className={styles.shell} aria-busy="true">
        <Skeleton height={72} />
        <Skeleton height={96} />
        <div className={styles.skeletonRows}>
          <Skeleton height={88} />
          <Skeleton height={88} />
          <Skeleton height={88} />
        </div>
      </main>
    );
  }

  const game = state.game;
  const rankedTeams = Array.from(state.teams.values()).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.joined_at.localeCompare(b.joined_at);
  });
  // Only the top 5 make the board (issue #179); the rest keep their standing on
  // their own phones. A ≤5-row board always fits a non-scrolling TV/projector
  // frame as a single roomy "normal"-density column, so the old two-column
  // auto-fit that packed up to 20 teams onto a projector is no longer needed.
  const teams = rankedTeams.slice(0, MAX_BOARD_TEAMS);
  const boardRanks = denseRanks(teams);
  const hiddenTeamCount = rankedTeams.length - teams.length;
  const density = "normal";
  const rowsPerColumn = Math.max(1, teams.length);
  // QR shrinks on shorter (often OS-scaled) laptop frames so the footer doesn't
  // starve the scoreboard; on a tall projector it stays large and scannable.
  // On a TV's waiting screen the CSS sizes the QR from its half of the frame
  // instead (QRPanel `fill`), so this is the in-game and phone size. Phones
  // and short landscape frames (the fit frames below the TV breakpoint in
  // DisplayPage.module.css) share one screen with all five rows, so they get a
  // smaller one, a little bigger before the game starts when the board is
  // the only other thing on screen.
  const tvFrame = viewport.width >= 769 && viewport.height >= 640;
  const qrSize = tvFrame
    ? viewport.height < 700
      ? 96
      : viewport.height < 820
        ? 118
        : viewport.height < 950
          ? 140
          : 172
    : game.status === "waiting"
      ? viewport.height < 700
        ? 112
        : 140
      : viewport.height < 420
        ? 64
        : viewport.height < 700
          ? 76
          : 92;
  const lockedTeam = game.buzzed_team_id != null ? state.teams.get(game.buzzed_team_id) : null;
  const round = state.currentRound;
  const titleClaimedById = round?.title_claimed_by ?? null;
  const artistClaimedById = round?.artist_claimed_by ?? null;
  const titleClaimedByName = titleClaimedById ? state.teams.get(titleClaimedById)?.name : null;
  const artistClaimedByName = artistClaimedById ? state.teams.get(artistClaimedById)?.name : null;
  const isSoundtrackRound = currentSong?.is_soundtrack === true;

  if (game.status === "ended") {
    // Prefer the snapshot's teams: once the post-end sweep begins
    // cascade-deleting team rows, live `state` shrinks team by team while the
    // snapshot holds the full final board (I-FinalBoard). EndScreen re-sorts,
    // so an unsorted Map dump is fine.
    const boardTeams = finalBoard ? Array.from(finalBoard.teams.values()) : teams;
    return (
      <main className={`${styles.shell} ${styles.shellEnd}`}>
        <div className={styles.endFrame}>
          <EndScreen teams={boardTeams} gameCode={gameCode} fit />
        </div>
        <HostYourOwnTv />
      </main>
    );
  }

  const roundLabel = game.status === "playing" ? `Round ${game.round_number}` : null;

  let bannerClass = styles.banner;
  let bannerText = "Waiting for the host…";
  if (lockedTeam) {
    bannerClass = `${styles.banner} ${styles.bannerLocked}`;
    bannerText = `${lockedTeam.name} buzzed in!`;
  } else if (roundLabel) {
    bannerText = roundLabel;
  }
  const showRoundSubhead = lockedTeam != null && roundLabel != null;

  const lockedAt = game.locked_at;
  const timerActive = game.status === "playing" && lockedTeam != null && lockedAt != null;

  return (
    <main className={styles.shell} data-density={density} data-phase={game.status}>
      <div className={styles.pointStack} aria-live="polite">
        {pointEvents.map((ev) => (
          <PointChange
            key={ev.id}
            teamName={ev.teamName}
            delta={ev.delta}
            onDone={() =>
              setPointEvents((current) => current.filter((existing) => existing.id !== ev.id))
            }
          />
        ))}
      </div>
      <header className={styles.header}>
        <h1>Sound Clash</h1>
        <div className={styles.headerActions}>
          {/* Touch screens only (the CSS hides it elsewhere): the phone that is
              mirrored to the TV. Gone once the page is full screen. */}
          {fullscreen.supported && !fullscreen.active ? (
            <button
              type="button"
              className={styles.fullscreenButton}
              onClick={fullscreen.enter}
              aria-label="Full screen"
              title="Full screen"
              data-testid="display-fullscreen"
            >
              <ExpandIcon />
            </button>
          ) : null}
          <span className={styles.code}>{gameCode}</span>
        </div>
      </header>

      <div className={bannerClass} role="status" aria-live="polite">
        <span className={styles.bannerText}>{bannerText}</span>
        {showRoundSubhead ? <span className={styles.bannerSubhead}>{roundLabel}</span> : null}
      </div>

      {/* Shown only on a phone held upright (CSS): mirrored to a TV, an upright
          phone fills a third of the screen and a sideways one fills all of it. */}
      {game.status === "waiting" ? (
        <p className={styles.rotateTip} data-testid="display-rotate-tip">
          Showing this on a TV? Turn your phone sideways for a bigger picture.
        </p>
      ) : null}

      {/* Everything that is not the standings: on a TV (>=769px) this is the
          right-hand column of the frame; below that it un-wraps (display:
          contents) and the pieces stack in source order with the QR last. */}
      <aside className={styles.side}>
        {round && game.status === "playing" ? (
          <div
            className={`${styles.revealPanel}${isSoundtrackRound ? ` ${styles.revealPanelSoundtrack}` : ""}`}
            aria-label="Song reveal"
          >
            {isSoundtrackRound ? (
              /* Soundtrack rounds ask for the film/show name, which lives in
                 `artist` (title holds the song/clip name). The card turns
                 orange and carries the Soundtrack sign as its heading, big
                 enough to read across the room. */
              <>
                <div className={styles.soundtrackHeading}>
                  <SoundtrackBadge size="heading" />
                </div>
                <RevealRow
                  testId="display-reveal-title"
                  icon={<FilmIcon />}
                  text={currentSong?.artist ?? ""}
                  revealed={Boolean(titleClaimedById && currentSong)}
                />
              </>
            ) : (
              <>
                <RevealRow
                  testId="display-reveal-title"
                  icon={<NoteIcon />}
                  text={currentSong?.title ?? ""}
                  revealed={Boolean(titleClaimedById && currentSong)}
                />
                <RevealRow
                  testId="display-reveal-artist"
                  icon={<MicIcon />}
                  text={currentSong?.artist ?? ""}
                  revealed={Boolean(artistClaimedById && currentSong)}
                />
              </>
            )}
          </div>
        ) : null}

        {round && game.status === "playing" && !isSoundtrackRound ? (
          <div className={styles.tokenChips} aria-label="Round token state">
            <span
              className={`${styles.tokenChip} ${titleClaimedById ? styles.tokenChipClaimed : ""}`}
              data-testid="display-token-title"
              data-claimed={titleClaimedById ? "true" : "false"}
            >
              Song{" "}
              {titleClaimedById ? (
                <>
                  <CheckIcon />
                  <span className={styles.tokenChipName}>{titleClaimedByName ?? "?"}</span>
                </>
              ) : (
                "open"
              )}
            </span>
            <span
              className={`${styles.tokenChip} ${artistClaimedById ? styles.tokenChipClaimed : ""}`}
              data-testid="display-token-artist"
              data-claimed={artistClaimedById ? "true" : "false"}
            >
              Artist{" "}
              {artistClaimedById ? (
                <>
                  <CheckIcon />
                  <span className={styles.tokenChipName}>{artistClaimedByName ?? "?"}</span>
                </>
              ) : (
                "open"
              )}
            </span>
          </div>
        ) : null}

        {/* Reserve the countdown row's height for the whole playing phase so the
            scoreboard below doesn't jump down the moment a team buzzes and the
            timer appears. The timer itself only renders while a buzz is held;
            until then the slot carries "Song loading…" while the host's song
            loads (a buzz hides it, so the two never meet). */}
        {game.status === "playing" ? (
          <div className={styles.timerSlot}>
            {timerActive && lockedAt ? (
              <RoundCountdown
                lockedAt={lockedAt}
                durationSec={ANSWER_DURATION_SEC}
                styles={styles}
              />
            ) : (
              <p className={styles.songLoading} role="status" data-testid="display-song-loading">
                {songLoading ? "Song loading…" : ""}
              </p>
            )}
          </div>
        ) : null}
        {/* Always-visible join footer so a late player can scan after the round
            has started. (Hidden on the end-game podium via the early-return
            above when game.status === "ended".) */}
        <footer className={styles.joinFooter}>
          <QRPanel
            gameCode={gameCode}
            joinUrl={`${window.location.origin}/join/${gameCode}`}
            qrUrl={`${window.location.origin}/join/${gameCode}?qr`}
            size={qrSize}
            fill={game.status === "waiting"}
            compact={!tvFrame && game.status !== "waiting"}
          />
        </footer>
      </aside>

      <div className={styles.scores}>
        {teams.length === 0 ? (
          <div className={styles.emptyBoard}>
            <p className={styles.emptyBoardTitle}>Waiting for teams</p>
            <p className={styles.emptyBoardHint}>Scan the code or enter it on your phone.</p>
          </div>
        ) : (
          <ol
            ref={boardRef}
            className={styles.bigList}
            style={{ "--rows": rowsPerColumn } as CSSProperties}
          >
            {teams.map((t, i) => {
              const rank = boardRanks[i]!;
              // Podium colors follow the dense place (tied teams share a color) —
              // but only once a team has actually scored, so the board doesn't
              // hand out medals while everyone is still tied at 0 at the start.
              const medal =
                t.score > 0 && rank <= 3
                  ? [styles.bigRowGold, styles.bigRowSilver, styles.bigRowBronze][rank - 1]!
                  : "";
              return (
                <BoardRow
                  key={t.id}
                  team={t}
                  rank={rank}
                  medal={medal}
                  buzzed={t.id === game.buzzed_team_id}
                />
              );
            })}
          </ol>
        )}
      </div>

      {/* Everyone below the top 5 is off the board but still in the game — name
          how many so the room knows the standings run deeper than what's shown.
          Their own place + score lives on their phone (issue #179). */}
      {hiddenTeamCount > 0 ? (
        <p className={styles.moreTeams} data-testid="more-teams">
          +{hiddenTeamCount} more {hiddenTeamCount === 1 ? "team" : "teams"} playing
        </p>
      ) : null}
    </main>
  );
}
