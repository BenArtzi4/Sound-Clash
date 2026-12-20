import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { log } from "../lib/telemetry";
import { dismissTvNotice, isTvBrowser, isTvNoticeDismissed } from "../lib/tvBrowser";
import styles from "./TvBrowserNotice.module.css";

// A short heads-up for a host on a TV browser (lib/tvBrowser.ts says why):
// songs start slowly there, so the game runs better hosted from a phone or a
// laptop with the TV showing the Display screen. It never blocks anything,
// and on every other browser it renders nothing.
//
// - page "create" (the Host page): before a game exists, so plain text.
// - page "console" (the host console): links this game's Display screen,
//   points at the Backup host link (the way to move hosting to a phone), and
//   can be dismissed; the dismissal is kept per game in localStorage.
//
// Logs host_tv_browser once per mount when shown, so its effect on song
// starts can be measured.

interface Props {
  page: "create" | "console";
  /** The console's game: enables the Display link and the dismissal. */
  gameCode?: string;
  className?: string;
}

export function TvBrowserNotice({ page, gameCode, className }: Props) {
  const [isTv] = useState(() => isTvBrowser());
  const [dismissed, setDismissed] = useState(() =>
    gameCode ? isTvNoticeDismissed(gameCode) : false,
  );
  const shown = isTv && !dismissed;

  const logged = useRef(false);
  useEffect(() => {
    if (!shown || logged.current) return;
    logged.current = true;
    log("info", "host_tv_browser", gameCode ? { page, game_code: gameCode } : { page });
  }, [shown, page, gameCode]);

  if (!shown) return null;

  return (
    <div
      className={className ? `${styles.notice} ${className}` : styles.notice}
      role="note"
      data-testid="tv-notice"
    >
      <p className={styles.text}>
        This looks like a TV browser. Songs can take a few seconds to start on it.{" "}
        {gameCode ? (
          <>
            For a smoother game, open the Backup host link below and scan its QR code with your
            phone (or copy the link to a laptop), host from there, then open the{" "}
            <Link to={`/display/${gameCode}`} className={styles.link}>
              Display screen
            </Link>{" "}
            on this TV.
          </>
        ) : (
          "For a smoother game, host from your phone or laptop and open the Display screen on this TV."
        )}
      </p>
      {gameCode ? (
        <button
          type="button"
          className={`btn ${styles.dismissBtn}`}
          onClick={() => {
            dismissTvNotice(gameCode);
            setDismissed(true);
          }}
          data-testid="tv-notice-dismiss"
        >
          Got it
        </button>
      ) : null}
    </div>
  );
}
