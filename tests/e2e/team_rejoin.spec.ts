// Issue #183 — team rejoin / reconnect. Paths:
//   A. same-browser refresh (localStorage identity survives),
//   B. same browser re-enters its own name on the join form (stored identity),
//   C. a different device typing a taken name is refused, never merged into
//      that team (game XSU8WK, 2026-10-02),
//   D. host-only rescue: the console reveals a per-team rejoin QR/link
//      (/join/<CODE>#rt=<token>) that reconnects any device to the exact team.
// Score preservation is asserted exhaustively in the backend tests; here we
// prove the reconnect actually happens in a real browser.

import { test, expect } from "@playwright/test";
import { openManagerAndCreateGame } from "./fixtures/manager-context";
import { joinAsTeam } from "./fixtures/team-context";

test("a team resumes from its own browser, and a taken name is refused on another device", async ({
  browser,
}) => {
  const { gameCode } = await openManagerAndCreateGame(browser, {
    genreName: "Rock",
    waitForPlayer: false,
  });

  // Path A: same browser, hard refresh — the localStorage identity rehydrates
  // and the player stays on gameplay (never bounced back to /join).
  const teamName = "חבורת הלילה Club";
  const team = await joinAsTeam(browser, gameCode, teamName);
  await team.page.reload();
  await expect(team.page).toHaveURL(new RegExp(`/team/${gameCode}$`));
  await expect(team.page.getByTestId("buzz")).toBeVisible({ timeout: 15_000 });

  // Path B: the same browser goes back through the join form and types its own
  // name (different case). The server refuses the taken name, and the stored
  // identity takes the player straight back to their team.
  await team.page.goto(`/join/${gameCode}`);
  await team.page.locator("#team-name").fill(`  ${teamName.toUpperCase()}  `);
  await team.page.getByRole("button", { name: /join game/i }).click();
  await expect(team.page).toHaveURL(new RegExp(`/team/${gameCode}$`));
  await expect(team.page.getByTestId("buzz")).toBeVisible({ timeout: 15_000 });

  // Path C: a different device with no stored identity types the same name.
  // It is told the name is taken and stays on the join form.
  const otherContext = await browser.newContext({
    viewport: { width: 375, height: 548 },
    isMobile: true,
    hasTouch: true,
  });
  const other = await otherContext.newPage();
  const { promise: releaseJoin, resolve } = Promise.withResolvers<void>();
  await other.route(
    `**/games/${gameCode}/teams`,
    async (route) => {
      await releaseJoin;
      await route.continue();
    },
    { times: 1 },
  );
  await other.goto(`/join/${gameCode}`);
  const name = other.getByRole("textbox", { name: "Team name" });
  const submit = other.getByRole("button", { name: "Join game" });
  await name.fill(teamName);
  await name.press("Enter");
  try {
    await expect(
      other.getByRole("button", { name: "Joining…" }),
    ).toBeDisabled();
  } finally {
    resolve();
  }
  const alert = other.getByRole("alert");
  await expect(alert).toContainText("already taken");
  await expect(other.locator("form")).toHaveAccessibleDescription(
    /already taken/i,
  );
  await expect(other).toHaveURL(new RegExp(`/join/${gameCode}$`));
  await expect(name).toHaveValue(teamName);
  await expect(name).toBeFocused();
  await expect(other.getByRole("textbox", { name: "Game code" })).toHaveValue(
    gameCode,
  );
  await expect(submit).toBeInViewport({ ratio: 1 });
  await name.fill("הקבוצה החדשה 2026");
  await submit.tap();
  await expect(other.getByTestId("buzz")).toContainText("WAITING");
  await otherContext.close();
});

test("host reconnects a team to a new device via the rescue link", async ({ browser }) => {
  const { page, gameCode } = await openManagerAndCreateGame(browser, { genreName: "Rock" });

  // A team joins on its own device.
  await joinAsTeam(browser, gameCode, "Warriors");

  // The console shows "Reconnect a team" once a team exists (Realtime propagates
  // the join). Open it, pick the team, and read its rejoin link off the modal.
  await expect(page.getByTestId("rescue-open")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("rescue-open").click();
  await page.getByRole("dialog").getByRole("button", { name: /Warriors/i }).click();

  await expect(page.getByTestId("rescue-url")).toBeVisible({ timeout: 15_000 });
  const rejoinUrl = ((await page.getByTestId("rescue-url").textContent()) ?? "").trim();
  expect(rejoinUrl).toContain(`/join/${gameCode}#rt=`);

  // The team's original device is gone; a brand-new device opens the rejoin
  // link (as if it scanned the QR) and reconnects to the exact same team.
  const rescuedContext = await browser.newContext();
  const rescued = await rescuedContext.newPage();
  await rescued.goto(rejoinUrl);

  await expect(rescued).toHaveURL(new RegExp(`/team/${gameCode}$`), { timeout: 15_000 });
  await expect(rescued.getByTestId("buzz")).toBeVisible({ timeout: 15_000 });
  await expect(rescued.getByText("Warriors")).toBeVisible();

  await rescuedContext.close();
});

test("a failed rescue link leaves manual Join in view on a short phone", async ({
  browser,
}) => {
  const { gameCode } = await openManagerAndCreateGame(browser, {
    genreName: "Rock",
    waitForPlayer: false,
  });
  const context = await browser.newContext({
    viewport: { width: 375, height: 548 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  await page.goto(`/join/${gameCode}#rt=00000000-0000-4000-8000-000000000000`);
  await expect(page.getByRole("alert")).toContainText(
    "That rejoin link didn't work.",
  );
  await expect(page).toHaveURL(new RegExp(`/join/${gameCode}$`));
  await expect(page.getByRole("textbox", { name: "Game code" })).toHaveValue(
    gameCode,
  );
  const submit = page.getByRole("button", { name: "Join game" });
  await expect(submit).toBeInViewport({ ratio: 1 });
  await page.getByRole("textbox", { name: "Team name" }).fill("Manual retry");
  await submit.tap();
  await expect(page.getByTestId("buzz")).toContainText("WAITING");
  await context.close();
});
