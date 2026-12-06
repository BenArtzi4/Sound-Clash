// 3-round happy-path under the multi-buzz model. Each round, the same
// team buzzes once, the manager toggles whichever scoring bits the round
// expects, and presses "Next round" to advance. The Display page renders
// the running scoreboard; the EndScreen + podium close out.

import { test, expect } from "@playwright/test";
import { awardAndAdvance } from "./fixtures/manager-context";
import { buzzAndExpectWinner, joinAsTeam } from "./fixtures/team-context";
import { openManagerAndCreateGame } from "./fixtures/manager-context";

test("3-round game: award accumulates and podium renders on display", async ({ browser }) => {
  const manager = await openManagerAndCreateGame(browser, {
    genreName: "Rock",
  });
  const code = manager.gameCode;
  const host = manager.page;

  const visitor = await (await browser.newContext()).newPage();
  const consolePath = `/manager/game/${code}`;
  const hostGate = visitor.getByText("You're not the host of this game.");
  await visitor.goto(consolePath);
  await expect(hostGate).toBeVisible();

  const team = await joinAsTeam(browser, code, "Solo");

  const displayCtx = await browser.newContext();
  const display = await displayCtx.newPage();
  await display.goto(`/display/${code}`);
  // The team appears in the live scoreboard row on the display screen during
  // play. After the game ends, the same name shows on the podium card AND in
  // the new full-scoreboard list, so scope by data-team-id to stay unique.
  await expect(display.locator(`[data-team-id]:has-text("Solo")`).first()).toBeVisible();

  type RoundPoints = { title: boolean; artist: boolean; expected: number };
  const rounds: RoundPoints[] = [
    { title: true, artist: false, expected: 10 },
    { title: true, artist: true, expected: 15 },
    { title: false, artist: true, expected: 5 },
  ];

  let runningTotal = 0;

  // Bootstrap: kick off round 1. Subsequent rounds are advanced by the
  // previous iteration's `awardAndAdvance` (which also clicks start-round),
  // so the loop body must NOT click start-round again -- doing so would
  // race the busy-flag and either be silently dropped or over-advance the
  // round (eventually exhausting the song pool with a 409 on select-song).
  await expect(manager.page.getByTestId("start-round")).toBeEnabled();
  await manager.page.getByTestId("start-round").click();

  for (let i = 0; i < rounds.length; i++) {
    const r = rounds[i]!;
    const roundNum = i + 1;

    await expect(
      manager.page.getByText(new RegExp(`Round ${roundNum}$`, "i")),
    ).toBeVisible({ timeout: 10_000 });

    await buzzAndExpectWinner(team);

    // Toggle the scoring bits and press Next round (which scores the buzz
    // and advances to the next song in one action).
    await awardAndAdvance(manager.page, { title: r.title, artist: r.artist });

    runningTotal += r.expected;

    await expect(
      display.locator(`[data-team-id]:has-text("Solo"):has-text("${runningTotal}")`).first(),
    ).toBeVisible({ timeout: 10_000 });
  }

  const endScreenHeading = display.getByRole("heading", { name: /final results/i });
  const endGameBtn = manager.page.getByTestId("end-game");
  await expect(endGameBtn).toBeEnabled();
  await endGameBtn.click();
  const dialog = manager.page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: /^end game$/i }).click();

  const hostResults = host.getByRole("heading", { name: /final results/i });
  const standings = host.getByTestId("final-scoreboard").locator("[data-rank='1']");
  const songs = host.getByTestId("setlist-row");
  await expect(hostResults).toBeVisible({ timeout: 15_000 });
  await expect(host.getByText("WINNER")).toBeVisible();
  await expect(standings).toHaveText(new RegExp(`Solo\\s*${runningTotal}$`));
  await expect(songs).toHaveCount(4);
  const playedSongs = await songs.allTextContents();
  await expect.poll(() => host.evaluate(
    (gameCode) => window.localStorage.getItem(`game:${gameCode}:manager-token`), code,
  )).toBeNull();

  await host.reload();
  await expect(host).toHaveURL(new RegExp(`${consolePath}$`));
  await expect(hostResults).toBeVisible();
  await expect(host.getByText("WINNER")).toBeVisible();
  await expect(standings).toHaveText(new RegExp(`Solo\\s*${runningTotal}$`));
  await expect(songs).toHaveText(playedSongs);
  await expect(host.getByTestId("export-download")).toBeEnabled();
  await expect(host.getByTestId("start-round")).toHaveCount(0);
  await expect(host.getByTestId("end-game")).toHaveCount(0);

  await visitor.reload();
  await expect(hostGate).toBeVisible();
  await expect(visitor.getByTestId("setlist")).toHaveCount(0);

  await expect(endScreenHeading).toBeVisible({ timeout: 15_000 });
  await expect(display.getByText("WINNER")).toBeVisible();
  // "Solo" appears twice on the EndScreen: on the gold podium card and in
  // the always-on full-scoreboard list. Either one being visible proves the
  // team rendered; scope to the scoreboard row for an unambiguous match.
  await expect(
    display.getByTestId("final-scoreboard").locator(`[data-team-id]:has-text("Solo")`),
  ).toBeVisible();

  await expect(display.getByText(`${runningTotal}pts`).first()).toBeVisible({
    timeout: 5_000,
  });
});
