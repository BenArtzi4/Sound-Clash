// A team phone whose Realtime socket is closed and left closed must get it
// back by itself and show the game as the database has it (December 2026:
// 116 channel drops in a week of real games; some phones never came back and
// stayed on the 15 s poll).
//
// The stuck state is the one realtime-js leaves behind when a `pagehide` is
// not followed by a matching `pageshow`: the phoenix socket disconnects
// "cleanly" on `pagehide`, reconnects only on that `pageshow`, and its
// visibility handler skips a clean close, so no library timer opens a socket
// again. The events here are synthetic (a real browser that restores a page
// sends `pageshow`); which real-world sequence leaves phones in this state is
// not proven. What this proves is that useGameChannel's own check
// (REALTIME_RECOVERY_GRACE_MS / RESUME_RECOVERY_DELAY_MS) reopens a socket the
// library left closed.
//
// Gated behind the `run-e2e` label like the rest of the Playwright suite.
// Game control goes through direct RPC (fixtures/realtime-drop.ts): no
// manager UI, so no YouTube player flake (#222).

import { test, expect, type Browser, type Page } from "@playwright/test";
import {
  advanceRound,
  createGame,
  joinTeamWithDropControl,
  releaseBuzzLock,
  type GameHandle,
} from "./fixtures/realtime-drop";

interface CountedTeam {
  page: Page;
  socketsOpened: () => number;
}

// Join as a team through the UI, counting every Realtime WebSocket the page
// opens. Frames pass through untouched.
async function joinCountingSockets(
  browser: Browser,
  game: GameHandle,
  name: string,
): Promise<CountedTeam> {
  const context = await browser.newContext();
  const page = await context.newPage();
  let opened = 0;
  await page.routeWebSocket(/\/realtime\//, (ws) => {
    opened += 1;
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => ws.send(message));
  });

  await page.goto(`/join/${game.code}`);
  await page.locator("#game-code").fill(game.code);
  await page.locator("#team-name").fill(name);
  await page.getByRole("button", { name: /join game/i }).click();
  await expect(page).toHaveURL(new RegExp(`/team/${game.code}$`));
  await expect(page.getByTestId("buzz")).toBeVisible({ timeout: 15_000 });
  return { page, socketsOpened: () => opened };
}

async function expectTone(page: Page, tone: string, timeout = 15_000): Promise<void> {
  await expect(page.getByTestId("buzz")).toHaveAttribute("data-tone", tone, { timeout });
}

test("a team phone reopens a Realtime socket the library left closed", async ({ browser }) => {
  const game = await createGame("rock");
  const away = await joinCountingSockets(browser, game, "Away");
  const other = await joinTeamWithDropControl(browser, game, "Other");

  await advanceRound(game);
  await Promise.all([expectTone(away.page, "idle"), expectTone(other.page, "idle")]);
  const socketsBefore = away.socketsOpened();

  // The page goes away and comes back without a pageshow: realtime-js closes
  // its socket cleanly on pagehide and then waits for good.
  await away.page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
  });
  await away.page.waitForTimeout(1_000);
  await away.page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });

  // While Away has no socket, the other team takes the buzz.
  await other.page.getByTestId("buzz").click();
  await expectTone(other.page, "winner");

  // The hook notices and opens a new socket (2 s after the page came back,
  // 10 s after a channel error at the latest).
  await expect
    .poll(() => away.socketsOpened(), { timeout: 20_000, intervals: [500] })
    .toBeGreaterThan(socketsBefore);

  // The rejoin snapshot shows the buzz the page missed.
  await expectTone(away.page, "locked-other");

  // Live frames flow again: the release reaches Away well inside one 15 s
  // poll interval.
  await releaseBuzzLock(game);
  await expectTone(away.page, "idle", 8_000);
  await expectTone(other.page, "idle", 8_000);
});
