import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { GameCodeField } from "../components/GameCodeField";
import { AgreeNote } from "../components/LegalLinks";
import { usePrewarmBackend, useSlowPending } from "../hooks/useBackendWarmup";
import { ApiError, joinTeam, rejoinTeam } from "../lib/api";
import { trackTeamJoined } from "../lib/funnel";
import { CODE_RE, normalizeCode } from "../lib/gameCode";
import { getStoredTeam, parseRejoinHash, sameTeamName, setStoredTeam } from "../lib/teamStorage";
import { Logo } from "../components/Logo";
import styles from "./JoinTeamPage.module.css";

export function JoinTeamPage() {
  const { gameCode: paramCode } = useParams<{ gameCode?: string }>();
  const { hash } = useLocation();
  const navigate = useNavigate();

  const [code, setCode] = useState(normalizeCode(paramCode ?? ""));
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const joinButtonRef = useRef<HTMLButtonElement>(null);
  // Rejoin-by-link (issue #183): a host-shown QR opens /join/<CODE>#rt=<token>.
  // If we land with a valid token fragment, reconnect straight to the team and
  // skip the form; on failure, drop to the manual form with a message.
  const [rejoining, setRejoining] = useState(() => parseRejoinHash(hash) !== null);

  // Wake the Render backend now so the join POST (which goes through Render) is
  // warm by the time the player finishes typing.
  usePrewarmBackend();
  // Swap the button label from "Joining…" to "Getting you into the game…" once
  // the join has stayed pending past ~2.5s (a cold start or a slow round-trip),
  // and after ~30s add a calm reassurance line below the form. The copy never
  // mentions the server/infrastructure — the player only cares about the game.
  const slowPending = useSlowPending(busy);
  const stillLoading = useSlowPending(busy, 30000);

  // Prefetch the gameplay chunk while the player types their name, so the jump
  // to /team/:code after a successful join is instant (React.lazy in App.tsx
  // requests the same chunk — Vite dedupes it).
  useEffect(() => {
    // A failure reloads the page (lib/preloadError); nobody awaits this import.
    import("./TeamGameplayPage").catch(() => undefined);
  }, []);

  // Adopt a #rt= rejoin token once: resolve it to the exact team (same id,
  // preserved score) and jump to gameplay, storing the normal {id,name}
  // identity so later refreshes use the same-browser auto-rejoin path. On
  // failure, scrub the token from the URL and fall back to the manual form.
  useEffect(() => {
    const token = parseRejoinHash(hash);
    if (!token) {
      setRejoining(false);
      return;
    }
    const targetCode = normalizeCode(paramCode ?? "");
    if (!CODE_RE.test(targetCode)) {
      setRejoining(false);
      setError("That rejoin link is missing a valid game code.");
      return;
    }
    let cancelled = false;
    setRejoining(true);
    void (async () => {
      try {
        const team = await rejoinTeam(targetCode, token);
        if (cancelled) return;
        setStoredTeam(targetCode, { id: team.id, name: team.name });
        navigate(`/team/${targetCode}`, { replace: true });
      } catch {
        if (cancelled) return;
        setRejoining(false);
        setError("That rejoin link didn't work. Ask the host to show it again.");
        navigate(`/join/${targetCode}`, { replace: true });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hash, paramCode, navigate]);

  useEffect(() => {
    // Scrubbing a failed reconnect link resets the route scroll.
    if (error) joinButtonRef.current?.scrollIntoView?.({ block: "nearest", behavior: "instant" });
  }, [error, hash]);

  const trimmedName = name.trim();
  const codeValid = CODE_RE.test(code);
  const nameValid = trimmedName.length >= 1 && trimmedName.length <= 30;
  const submittable = codeValid && nameValid && !busy;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!submittable) return;
    setBusy(true);
    setError(null);
    try {
      const team = await joinTeam(code, trimmedName);
      setStoredTeam(code, { id: team.id, name: team.name });
      trackTeamJoined(Boolean(paramCode));
      // Deliberately NOT a view transition. A running view transition suspends
      // pointer hit-testing document-wide for its duration, and measured on a
      // preview build the arriving buzz button swallowed a real pointerdown for
      // 290 ms (the event retargeted to <html>). A late joiner landing on a
      // live round would lose their first tap, silently — the one failure this
      // app must not have. The chunk is already warm (prefetched on mount), so
      // the swap is instant anyway.
      navigate(`/team/${code}`);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 404) setError("That game code does not exist.");
        else if (err.status === 410) setError("That game has already ended.");
        else if (err.status === 409) {
          // The name is taken. If this browser already holds that team (the
          // player reopened the site and typed their own name), go back in on
          // the stored identity; anyone else has to pick another name.
          const stored = getStoredTeam(code);
          if (stored && sameTeamName(stored.name, trimmedName)) {
            navigate(`/team/${code}`);
            return;
          }
          setError(
            "That team name is already taken. Pick another one, or ask the host to reconnect you if it's your team.",
          );
        } else setError(err.message);
      } else {
        setError("Something went wrong. Try again.");
      }
    } finally {
      setBusy(false);
    }
  }

  if (rejoining) {
    return (
      <main className={styles.shell}>
        <div className={styles.card} aria-busy="true">
          <h1 className={styles.title}>Reconnecting…</h1>
          <p className={styles.subtitle}>Getting you back into your team.</p>
        </div>
      </main>
    );
  }

  return (
    <main className={styles.shell}>
      <form
        className={styles.card}
        onSubmit={handleSubmit}
        aria-describedby={error ? "join-error" : undefined}
      >
        <div className={styles.brand}>
          <Logo size="small" />
        </div>
        <div>
          <h1 className={styles.title}>Join a team</h1>
          <p className={styles.subtitle}>Enter the code your host shared with you.</p>
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="game-code">
            Game code
          </label>
          <GameCodeField id="game-code" value={code} onChange={setCode} required />
          <span className={styles.counter} aria-hidden="true">
            {code.length}/6
          </span>
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="team-name">
            Team name
          </label>
          <input
            id="team-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="The Champions"
            maxLength={30}
            required
          />
          <span className={styles.counter} aria-hidden="true">
            {trimmedName.length}/30
          </span>
          <p className={styles.hint}>Lost your team? Ask the host to reconnect you.</p>
        </div>

        {error ? (
          <p id="join-error" className="error" role="alert">
            {error}
          </p>
        ) : null}

        <div className={styles.actions}>
          <Link to="/" className="btn btn-ghost">
            Cancel
          </Link>
          {/* Between Cancel and Join in the DOM: the phone's column-reverse
              shows it right under Join game; on wider screens it wraps to its
              own line under the two buttons. */}
          <AgreeNote action="joining" className={styles.agree} />
          <button
            ref={joinButtonRef}
            type="submit"
            className="btn btn-primary"
            disabled={!submittable}
          >
            {busy ? (
              <>
                <span className={styles.spinner} data-testid="submit-spinner" aria-hidden="true" />
                {slowPending ? "Getting you into the game…" : "Joining…"}
              </>
            ) : (
              "Join game"
            )}
          </button>
        </div>

        {stillLoading && (
          <p className={styles.helper} role="status">
            Still loading — hang tight, almost ready.
          </p>
        )}
      </form>
    </main>
  );
}
