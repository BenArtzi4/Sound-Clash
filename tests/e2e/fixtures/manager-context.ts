// Open a manager browser context and create a game from the home page.
//
// Hosting is open: no password, no /manager/login. Game creation now
// returns a per-game manager_token, which the page stores in localStorage
// (`game:<code>:manager-token`) before navigating to /manager/game/<code>.
// We mirror that flow through the UI so subsequent manager-only API calls
// driven by the page (select-song, attempt, end-round, end, kick-team)
// attach the X-Manager-Token header automatically.
//
// For specs that need to drive the backend RPCs directly (e.g. forced
// expiration), `openManagerAndCreateGame` also returns the token; read
// it from `ManagerSession.managerToken` and forward it on REST requests.

import { type Browser, type BrowserContextOptions, type Page, expect } from "@playwright/test";

export interface ManagerSession {
  page: Page;
  gameCode: string;
  managerToken: string;
}

interface CreateOpts {
  contextOptions?: BrowserContextOptions;
  preparePage?: (page: Page) => Promise<void>;
  waitForPlayer?: boolean;
  // Display name(s) as they appear in the UI (e.g. "Rock", "Pop"), matched
  // case-insensitively. Use `genreName` for a single genre or `genreNames`
  // to tick several (e.g. mix Soundtracks + Rock so a game draws both
  // soundtrack and normal rounds).
  genreName?: string;
  genreNames?: string[];
}

export async function openManagerAndCreateGame(
  browser: Browser,
  opts: CreateOpts,
): Promise<ManagerSession> {
  const context = await browser.newContext(opts.contextOptions);
  const page = await context.newPage();
  await opts.preparePage?.(page);

  const genres = opts.genreNames ?? (opts.genreName ? [opts.genreName] : []);
  if (genres.length === 0) throw new Error("openManagerAndCreateGame: no genre(s) given");

  // 1. Land on home and click the "Host a game" CTA.
  await page.goto("/");
  await page.getByRole("link", { name: /host a game/i }).click();
  await expect(page).toHaveURL(/\/manager\/create$/);

  // 2. Wait for genres to load (the form fetches them on mount), then tick
  //    each requested genre.
  for (const name of genres) {
    const genreLabel = page.getByLabel(new RegExp(`^${name}$`, "i"));
    await expect(genreLabel).toBeVisible({ timeout: 10_000 });
    await genreLabel.check();
  }

  // 3. Submit.
  await page.getByRole("button", { name: /create game/i }).click();

  // 4. App navigates to /manager/game/<code> client-side. Read the code
  //    out of the URL.
  await page.waitForURL(/\/manager\/game\/[A-Z2-9]{6}$/, { timeout: 15_000 });
  const match = page.url().match(/\/manager\/game\/([A-Z2-9]{6})$/);
  if (!match) throw new Error(`failed to read game code from URL: ${page.url()}`);
  const gameCode = match[1]!;

  // 5. Read the manager token the create-game flow stored in localStorage.
  const managerToken = await page.evaluate(
    (code) => window.localStorage.getItem(`game:${code}:manager-token`),
    gameCode,
  );
  if (!managerToken) {
    throw new Error(`manager token missing in localStorage for ${gameCode}`);
  }

  // 6. Wait for the YouTube player wrapper to flip to ready so the Start
  //    button enables. `data-ready` only flips once the real YouTube IFrame
  //    Player fires onReady, which depends on the third-party YT API + iframe
  //    loading from www.youtube.com on the runner — latency varies, and a slow
  //    window occasionally blew past 20s on attempt 1 (recovered on retry, but
  //    logged as flaky; issue #222). The gate resolves the instant the attribute
  //    flips, so a higher ceiling costs nothing on the happy path; it only
  //    absorbs slow-YouTube windows.
  if (opts.waitForPlayer !== false) {
    await expect(page.getByTestId("youtube-player")).toHaveAttribute("data-ready", "true", {
      timeout: 40_000,
    });
  }

  return { page, gameCode, managerToken };
}

// ---------------------------------------------------------------------------
// Manager action helpers (multi-buzz round model, immediate-apply flow)
//
// Each judgement button fires the score the moment it's clicked:
//   - score-title    -> +10 to the buzzed team, lock STAYS held
//   - score-artist   -> +5 to the buzzed team, lock STAYS held
//   - score-wrong    -> -3 (or 0 with free-guess), lock RELEASED
//
// `awardAndContinue` clicks the requested correct buttons and then presses
// "Continue round" to release the lock and resume song playback. Use it
// when the round should keep going on the same song.
//
// `awardAndAdvance` clicks the requested correct buttons and then presses
// "Next round" to close the round and load the next song.
//
// `markWrong` is the wrong-buzz one-click path; the lock is released by
// the RPC, so no Continue press is needed.
//
// `skipRound` is the no-buzz timeout/skip path: presses "Next round"
// without scoring anything, advancing straight to the next song.
// ---------------------------------------------------------------------------

export interface AttemptToggles {
  title?: boolean;
  artist?: boolean;
}

async function clickAndWaitForRpc(
  page: Page,
  testId: string,
  rpc: "award_attempt" | "release_buzz_lock",
): Promise<void> {
  const [response] = await Promise.all([
    page.waitForResponse(
      (reply) =>
        reply.request().method() === "POST" &&
        new URL(reply.url()).pathname.endsWith(`/rest/v1/rpc/${rpc}`),
    ),
    page.getByTestId(testId).click(),
  ]);
  expect(response.ok(), `${testId}: ${rpc} returned ${response.status()}`).toBe(true);
}

export async function applyCorrect(page: Page, toggles: AttemptToggles): Promise<void> {
  if (toggles.title === true) await clickAndWaitForRpc(page, "score-title", "award_attempt");
  if (toggles.artist === true) await clickAndWaitForRpc(page, "score-artist", "award_attempt");
}

// Click once and wait for the Realtime header. Retrying the click could
// advance again if the first round committed but its update is late.
export async function advanceRound(page: Page): Promise<void> {
  const header = page.getByText(/Round \d+$/i).first();
  const before = Number(((await header.textContent()) ?? "").replace(/\D+/g, ""));
  await expect(page.getByTestId("start-round")).toBeEnabled();
  await page.getByTestId("start-round").click();
  await expect(page.getByText(new RegExp(`Round ${before + 1}$`, "i"))).toBeVisible({
    timeout: 15_000,
  });
}

export async function awardAndContinue(
  page: Page,
  toggles: AttemptToggles,
): Promise<void> {
  await applyCorrect(page, toggles);
  await clickAndWaitForRpc(page, "continue-round", "release_buzz_lock");
  // Continue releases the buzz lock; once released, Continue itself
  // disables again. Wait for that so the caller can chain.
  await expect(page.getByTestId("continue-round")).toBeDisabled({ timeout: 10_000 });
}

export async function markWrong(page: Page): Promise<void> {
  await clickAndWaitForRpc(page, "score-wrong", "award_attempt");
}

export async function awardAndAdvance(
  page: Page,
  toggles: AttemptToggles,
): Promise<void> {
  await applyCorrect(page, toggles);
  await advanceRound(page);
}

export async function skipRound(page: Page): Promise<void> {
  await advanceRound(page);
}

export async function awardBonusToTeam(page: Page, teamName: string): Promise<void> {
  await page.getByTestId("score-bonus").click();
  // The picker button's accessible name is its aria-label
  // ("Award +4 bonus to <name>"), not the bare team name.
  await page
    .getByRole("button", { name: `Award +4 bonus to ${teamName}`, exact: true })
    .click();
}
