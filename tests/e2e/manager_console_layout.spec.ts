import { expect, test, type Page } from "@playwright/test";
import { stubYouTube } from "./fixtures/buzz-frames";
import { advanceRound, openManagerAndCreateGame } from "./fixtures/manager-context";
import { buzzAndExpectWinner, joinAsTeam } from "./fixtures/team-context";

const title = "שיר ארוך במיוחד שהלהקה מנגנת הערב — A song for the end of the night";
const frames = [
  { width: 375, height: 548 },
  { width: 375, height: 667 },
  { width: 390, height: 844 },
  { width: 1024, height: 600 },
  { width: 1280, height: 800 },
] as const;
const actions = [
  "score-title",
  "score-artist",
  "score-wrong",
  "score-bonus",
  "continue-round",
  "start-round",
];

async function checkRoundLayout(page: Page, phase: string) {
  const measurements = [];
  for (const frame of frames) {
    await page.setViewportSize(frame);
    await page.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
    });
    const label = `${phase}, ${frame.width}×${frame.height}`;
    const controls = await page.evaluate(
      (ids) =>
        ids.map((id) => {
          const box = document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
          if (!box) return { id, fits: false };
          const { top, right, bottom, left, width, height } = box;
          const fits =
            top >= 0 && left >= 0 && bottom <= innerHeight && right <= innerWidth &&
            width >= 44 && height >= 44;
          return { id, fits, top, right, bottom, left, width, height };
        }),
      actions,
    );
    expect.soft(controls.filter(({ fits }) => !fits), label).toEqual([]);
    const player = await page.getByTestId("youtube-player").locator("iframe").boundingBox();
    expect.soft(player?.width ?? 0, label).toBeGreaterThanOrEqual(200);
    expect.soft(player?.height ?? 0, label).toBeGreaterThanOrEqual(200);
    measurements.push({ frame, controls, player });
  }
  return measurements;
}

test("short host console fits round controls and opens Final Results at the heading", async ({ browser }, testInfo) => {
  const { page, gameCode } = await openManagerAndCreateGame(browser, {
    genreName: "Rock",
    contextOptions: { viewport: frames[0], hasTouch: true },
    preparePage: async (host) => {
      await stubYouTube(host);
      await host.route("**/rest/v1/rpc/round_song", async (route) => {
        const response = await route.fetch();
        const songs = (await response.json()) as Array<Record<string, unknown>>;
        await route.fulfill({ response, json: songs.map((song) => ({ ...song, title })) });
      });
    },
  });
  const team = await joinAsTeam(browser, gameCode, "חבורת הלילה Night Crew");
  await advanceRound(page);
  await page.reload();
  const songTitle = page.getByTestId("song-title");
  await expect(songTitle).toHaveText(title);
  expect(await songTitle.evaluate((element) => {
    const text = document.createRange();
    text.selectNodeContents(element);
    return new Set(Array.from(text.getClientRects(), (rect) => rect.top)).size;
  })).toBeGreaterThan(1);

  await buzzAndExpectWinner(team);
  await expect(page.getByTestId("score-wrong")).toBeEnabled();
  await expect(page.getByTestId("continue-round")).toBeEnabled();
  await expect(page.getByTestId("start-round")).toBeEnabled();
  const locked = await checkRoundLayout(page, "buzz locked");

  await page.getByTestId("continue-round").click();
  await expect(page.getByTestId("status-text")).toHaveText(/waiting for a buzz/i);
  await expect(page.getByTestId("score-wrong")).toBeDisabled();
  const released = await checkRoundLayout(page, "buzz released");

  await page.setViewportSize(frames[0]);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await page.getByTestId("end-game").click();
  await page.getByRole("dialog").getByRole("button", { name: /^end game$/i }).click();
  const heading = page.getByRole("heading", { name: /final results/i });
  await expect(heading).toBeVisible();
  const final = await heading.evaluate((element) => ({
    top: element.getBoundingClientRect().top,
    bottom: element.getBoundingClientRect().bottom,
    scrollY,
    focused: document.activeElement === element,
  }));
  expect.soft(final.top, "Final Results heading").toBeGreaterThanOrEqual(0);
  expect.soft(final.bottom, "Final Results heading").toBeLessThanOrEqual(frames[0].height);
  expect.soft(final.scrollY, "Final Results scroll offset").toBe(0);
  expect.soft(final.focused, "Final Results heading focus").toBe(true);
  await testInfo.attach("host-layout.json", {
    body: JSON.stringify({ locked, released, final }, null, 2),
    contentType: "application/json",
  });
});
