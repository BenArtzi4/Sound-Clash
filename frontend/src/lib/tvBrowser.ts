// Tells a TV browser apart from a phone, tablet or computer by its user agent.
//
// Why: in 7,012 real song starts (Tempo game.song_start, 20 Nov to 20 Dec
// 2026) hosts on TV browsers (Fire TV Silk, LG NetCast, Samsung Tizen) were
// 4.5 % of the starts but 42 % of the starts that took over 3 s, because the
// host's YouTube player loads slowly there. The Host page and the host console
// show those hosts a short notice (TvBrowserNotice).
//
// A false positive would nag the phones and laptops most hosts use, so every
// token below names a TV platform and nothing else:
// - Fire TV devices are model codes AFT… (AFTSS, AFTMM, AFTR). Silk alone is
//   not enough: Fire tablets (KF…) run Silk too.
// - The rest are TV platforms or TV browser stacks (SMART-TV / SmartTV /
//   Smart TV, as Samsung and some Android TV boxes name themselves, Tizen,
//   LG Web0S / NetCast, HbbTV, Sony BRAVIA, Android TV / Google TV, Chromecast
//   CrKey, Roku, Hisense VIDAA, Panasonic Viera).
// Tested on real strings in tvBrowser.test.ts.

// Case matters for the Fire TV model code: upper-case "AFT" plus upper-case
// letters or digits, as its own word.
const FIRE_TV = /\bAFT[A-Z0-9]+\b/;

const TV_TOKENS =
  /smart[- ]?tv|\btizen\b|\bweb0s\b|\bwebos\b|netcast|hbbtv|\bbravia\b|android ?tv|google ?tv|\bcrkey\b|\broku\b|\bvidaa\b|\bviera\b/i;

export function isTvBrowser(userAgent?: string): boolean {
  const ua = userAgent ?? (typeof navigator === "undefined" ? "" : navigator.userAgent);
  return FIRE_TV.test(ua) || TV_TOKENS.test(ua);
}

// The host console's notice can be dismissed; the choice is kept per game, so
// the next game on the same TV shows it again. Storage can throw (private
// mode, full quota): then the notice is simply shown again after a reload.
function dismissKey(gameCode: string): string {
  return `game:${gameCode}:tv-notice-dismissed`;
}

export function isTvNoticeDismissed(gameCode: string): boolean {
  try {
    return window.localStorage.getItem(dismissKey(gameCode)) === "1";
  } catch {
    return false;
  }
}

export function dismissTvNotice(gameCode: string): void {
  try {
    window.localStorage.setItem(dismissKey(gameCode), "1");
  } catch {
    // best-effort
  }
}
