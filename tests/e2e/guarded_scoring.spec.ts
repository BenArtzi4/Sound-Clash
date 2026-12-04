import { expect, test } from "@playwright/test";
import { stubYouTube } from "./fixtures/buzz-frames";
import {
  advanceRound,
  openManagerAndCreateGame,
} from "./fixtures/manager-context";
import { buzzAndExpectWinner, joinAsTeam } from "./fixtures/team-context";

test("a delayed verdict cannot award points to the next team", async ({
  browser,
}) => {
  const host = await openManagerAndCreateGame(browser, {
    genreName: "Rock",
    preparePage: stubYouTube,
  });
  const { page, gameCode } = host;
  const [alpha, bravo] = await Promise.all([
    joinAsTeam(browser, gameCode, "Alpha"),
    joinAsTeam(browser, gameCode, "Bravo"),
  ]);
  const displayContext = await browser.newContext();
  const display = await displayContext.newPage();
  await display.goto(`/display/${gameCode}`);
  await advanceRound(page);
  await buzzAndExpectWinner(alpha);
  await expect(page.getByTestId("status-text")).toContainText("Alpha");

  let sendVerdict!: () => void;
  const held = new Promise<void>((resolve) => {
    sendVerdict = resolve;
  });
  let intercepted!: () => void;
  const verdictStarted = new Promise<void>((resolve) => {
    intercepted = resolve;
  });
  const scoreUrl = "**/rest/v1/rpc/award_attempt";
  await page.route(scoreUrl, async (route) => {
    intercepted();
    await held;
    await route.continue();
  });

  try {
    await page.getByTestId("score-title").click();
    await verdictStarted;
    await page.getByTestId("continue-round").click();
    await buzzAndExpectWinner(bravo);
    await expect(page.getByTestId("status-text")).toContainText("Bravo");
    await expect(page.getByTestId("score-title")).toBeEnabled();

    sendVerdict();
    await expect(
      page.getByText(
        "That buzz changed. Check the current team before scoring.",
      ),
    ).toBeVisible();
    await expect(alpha.page.getByTestId("standing-score")).toHaveText("0 pts");
    await expect(bravo.page.getByTestId("standing-score")).toHaveText("0 pts");

    await page.unroute(scoreUrl);
    await page.getByTestId("score-title").click();
    await expect(bravo.page.getByTestId("standing-score")).toHaveText("10 pts");
    await expect(alpha.page.getByTestId("standing-score")).toHaveText("0 pts");
    await expect(
      display
        .locator("[data-team-id]")
        .filter({ hasText: "Bravo" })
        .filter({ hasText: "10" })
        .first(),
    ).toBeVisible();
    await expect(page.getByTestId("host-score")).toContainText(
      "Bravo · 10 pts",
    );
    await expect(bravo.page.getByTestId("buzz")).toHaveAttribute(
      "data-tone",
      "winner",
    );
  } finally {
    sendVerdict();
    await displayContext.close();
  }
});

const verdictRpc = "**/rest/v1/rpc/award_attempt";

for (const failArtist of [false, true]) {
  test(
    failArtist
      ? "a failed artist verdict leaves the host in the round and able to retry"
      : "Next round waits for the artist verdict to commit",
    async ({ browser }) => {
      const { page, gameCode } = await openManagerAndCreateGame(browser, {
        genreName: "Rock",
        preparePage: stubYouTube,
      });
      const alpha = await joinAsTeam(browser, gameCode, "Alpha");
      const teamScore = alpha.page.getByTestId("standing-score");
      const next = page.getByTestId("start-round");
      const artist = page.getByTestId("score-artist");
      let nextRequests = 0;
      await advanceRound(page);
      await buzzAndExpectWinner(alpha);
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          request.url().endsWith("/rpc/select_next_song")
        ) {
          nextRequests += 1;
        }
      });

      await page.getByTestId("score-title").click();
      await expect(teamScore).toHaveText("10 pts");

      const held = Promise.withResolvers<void>();
      const intercepted = Promise.withResolvers<void>();
      await page.route(verdictRpc, async (route) => {
        intercepted.resolve();
        await held.promise;
        if (failArtist) {
          await route.fulfill({
            status: 503,
            json: { code: "PGRST000", message: "Could not reach the database" },
          });
        } else {
          await route.continue();
        }
      });

      try {
        await artist.click();
        await intercepted.promise;
        await expect(page.getByTestId("host-score")).toHaveText(
          "Alpha · 10 pts · +5 pending",
        );
        // Send a real pointer click even when the button is disabled.
        await next.click({ force: true });
        await expect(next).toBeDisabled({ timeout: 2_000 });
        await expect(teamScore).toHaveText("10 pts");
        expect(nextRequests).toBe(0);

        const settling = page.waitForResponse(verdictRpc);
        held.resolve();
        const response = await settling;
        expect(response.status()).toBe(failArtist ? 503 : 200);
        await expect(next).toBeEnabled();
        await expect(page.getByText(/^Round 1$/)).toBeVisible();
        expect(nextRequests).toBe(0);

        let committed = response;
        if (failArtist) {
          await expect(page.getByText("Could not reach the database")).toBeVisible();
          await expect(page.getByTestId("host-score")).toHaveText("Alpha · 10 pts");
          await expect(teamScore).toHaveText("10 pts");
          await expect(artist).toBeEnabled();
          await page.unroute(verdictRpc);
          [committed] = await Promise.all([
            page.waitForResponse(verdictRpc),
            artist.click(),
          ]);
        }
        expect(committed.ok()).toBe(true);
        const [award] = await committed.json();
        expect(award.team_id).toEqual(expect.any(String));
        expect(award).toMatchObject({
          points_delta: 5,
          team_total_score: 15,
          title_claimed_by: award.team_id,
          artist_claimed_by: award.team_id,
        });
        await expect(teamScore).toHaveText("15 pts");
        await expect(page.getByText(/^Round 1$/)).toBeVisible();
        expect(nextRequests).toBe(0);

        await advanceRound(page);
        await expect(teamScore).toHaveText("15 pts");
        expect(nextRequests).toBe(1);
      } finally {
        held.resolve();
      }
    },
  );
}
