import { Component, type ErrorInfo, type ReactNode } from "react";
import { isReloadPending, RELOAD_PENDING_MS } from "../lib/preloadError";
import { reportError } from "../lib/sentry";
import { RouteFallback } from "./RouteFallback";
import styles from "./ErrorBoundary.module.css";

type Props = { children: ReactNode };
type State = { hasError: boolean; waitingForReload: boolean };

// App-level backstop so a render crash shows a recoverable screen instead of a
// blank white page. Its most important job is the mid-game deploy case: a stale
// `React.lazy` route chunk that fails to import (see lib/preloadError.ts)
// rejects, which React surfaces as a thrown error during render. The
// preloadError handler auto-reloads once for the common stale-chunk case; this
// boundary catches everything else — an auto-reload suppressed by the loop
// guard, or any other unexpected render error — and offers a manual reload.
//
// A hard reload is the recovery (not just resetting boundary state) because
// React.lazy caches a rejected import: re-rendering the same lazy element just
// throws the same error again. A full reload re-fetches index.html with the
// current content-hashes.
//
// One case is not a crash: the preloadError handler has ALREADY started its
// reload, and the same failed page load throws here a moment later (Vite
// reports each failed stylesheet separately, and a cancelled script import
// comes back empty). The new page is on its way, so the boundary keeps the
// loading screen up and reports nothing. If the page is still here after
// RELOAD_PENDING_MS the reload did not happen: then it is a real crash, shown
// and reported as usual.
//
// Must be a class: React error boundaries have no hook equivalent
// (getDerivedStateFromError / componentDidCatch).
export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, waitingForReload: false };

  private reloadWait: number | null = null;

  static getDerivedStateFromError(): State {
    return { hasError: true, waitingForReload: isReloadPending() };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (this.state.waitingForReload || isReloadPending()) {
      if (this.reloadWait === null) {
        this.reloadWait = window.setTimeout(() => {
          this.reloadWait = null;
          this.setState({ waitingForReload: false });
          this.report(error, info);
        }, RELOAD_PENDING_MS);
      }
      return;
    }
    this.report(error, info);
  }

  componentWillUnmount(): void {
    if (this.reloadWait !== null) window.clearTimeout(this.reloadWait);
  }

  private report(error: Error, info: ErrorInfo): void {
    // React's boundary swallows the error before it reaches window.onerror, so
    // Sentry's global handler never sees it: report it explicitly (Faro picks
    // up the console line). Best-effort; neither call may throw.
    console.error("Unhandled render error:", error, info.componentStack);
    reportError(error, { componentStack: info.componentStack ?? "" });
  }

  private readonly handleReload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    if (this.state.waitingForReload) return <RouteFallback />;
    return (
      <div className={styles.wrap} role="alert">
        <div className={styles.card}>
          <h1 className={styles.title}>Something went wrong</h1>
          <p className={styles.body}>
            The app hit a snag — reloading usually fixes it. Your game is still running.
          </p>
          <button type="button" className={styles.button} onClick={this.handleReload}>
            Reload
          </button>
        </div>
      </div>
    );
  }
}
