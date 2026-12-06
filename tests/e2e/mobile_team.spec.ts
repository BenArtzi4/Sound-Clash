// Mobile team viewport: iPhone 12 dimensions, the buzzer is reachable
// and tappable, and a buzz round still produces a winner-tone + score.
// We don't switch to the dedicated `mobile` Playwright project (that's
// a multi-browser-matrix follow-up); per-test test.use() overrides the
// context to ship within the chromium-only CI gate.
//
// Spec ref: docs/testing-strategy.md §4.4
// + frontend/src/pages/TeamGameplayPage.module.css (mobile breakpoint).

import { test, expect, devices, type Browser } from "@playwright/test";
import { stubYouTube } from "./fixtures/buzz-frames";
import { joinAsTeam } from "./fixtures/team-context";
import { openManagerAndCreateGame } from "./fixtures/manager-context";

async function joinAsMobileTeam(browser: Browser, code: string, name: string) {
  // Phone-shaped browser context for just the team tab.
  const ctx = await browser.newContext({ ...devices["iPhone 12"] });
  const page = await ctx.newPage();
  await page.goto(`/join/${code}`);
  await page.locator("#game-code").fill(code);
  await page.locator("#team-name").fill(name);
  await page.getByRole("button", { name: /join game/i }).click();
  await expect(page).toHaveURL(new RegExp(`/team/${code}$`));
  await expect(page.getByTestId("buzz")).toBeVisible({ timeout: 15_000 });
  return { page, name };
}

test("mobile viewport: team can join, buzz, and score", async ({ browser }) => {
  const manager = await openManagerAndCreateGame(browser, {
    genreName: "Rock",
  });
  const code = manager.gameCode;

  const team = await joinAsMobileTeam(browser, code, "Mobile");

  // Buzzer should be visible on the small viewport without horizontal
  // scrolling; Playwright's auto-scroll-into-view + visible check
  // approximates this.
  const buzz = team.page.getByTestId("buzz");
  await expect(buzz).toBeVisible();
  expect(await buzz.boundingBox()).not.toBeNull();

  // Manager starts the round (manager runs at desktop chromium viewport).
  await expect(manager.page.getByTestId("start-round")).toBeEnabled();
  await manager.page.getByTestId("start-round").click();
  await expect(buzz).toHaveAttribute("data-tone", "idle", { timeout: 15_000 });

  // Tap. Playwright synthesizes a touch from .click() in a touch-enabled
  // device descriptor.
  await buzz.click();
  await expect(buzz).toHaveAttribute("data-tone", "winner", { timeout: 10_000 });

  // Award and advance to the next round (the multi-buzz model lets manager
  // score+advance via "Next round" in one shot). The buzz button leaves
  // the winner tone once the lock clears. Score correctness is covered by
  // buzzer_race and full_game; this spec only asserts mobile UX still wires
  // up.
  await manager.page.getByTestId("score-title").click();
  await manager.page.getByTestId("start-round").click();
  await expect(buzz).not.toHaveAttribute("data-tone", "winner", { timeout: 10_000 });
});

test("waiting identity and standing clear the wordmark before full-width buzz", async ({ browser }) => {
  const manager = await openManagerAndCreateGame(browser, {
    genreName: "Rock",
    preparePage: stubYouTube,
  });
  const waiting = [];
  const overlaps = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

  const names = ["חבורת הלילה של תל אביב 2026", "The Long English Team Name 123"];
  for (const [i, name] of names.entries()) {
    const team = await joinAsMobileTeam(browser, manager.gameCode, name);
    waiting.push(team);
    const { page } = team;
    const identity = page.getByLabel("Team identity");
    const standing = page.getByTestId("standings");
    const mark = page.getByText("Sound Clash", { exact: true }).locator("..");
    await expect(standing).toBeVisible();
    await expect(mark).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    for (const width of [360, 375, 390, 1280]) {
      await page.setViewportSize({ width, height: width === 1280 ? 800 : 667 });
      const logo = (await mark.boundingBox())!;
      for (const chip of [identity, standing]) {
        expect(overlaps((await chip.boundingBox())!, logo), `${name} at ${width}px`).toBe(false);
      }
    }
    await page.setViewportSize({ width: i === 0 ? 375 : 1280, height: i === 0 ? 667 : 800 });
  }

  await manager.page.getByTestId("start-round").click();
  for (const { page } of waiting) {
    const buzz = page.getByTestId("buzz");
    await expect(buzz).toHaveAttribute("data-tone", "idle");
    expect(await buzz.boundingBox()).toMatchObject({ x: 0, y: 0, width: page.viewportSize()!.width });
  }
  const [phone, desktop] = waiting;
  await desktop!.page.getByTestId("buzz").focus();
  await desktop!.page.keyboard.press("Space");
  await expect(desktop!.page.getByTestId("buzz")).toHaveAttribute("data-tone", "winner");
  await manager.page.getByTestId("continue-round").click();
  await expect(phone!.page.getByTestId("buzz")).toHaveAttribute("data-tone", "idle");
  await phone!.page.getByTestId("buzz").tap({ position: { x: 10, y: 10 } });
  await expect(phone!.page.getByTestId("buzz")).toHaveAttribute("data-tone", "winner");
  await Promise.all(waiting.map(({ page }) => page.context().close()));
});
