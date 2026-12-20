// "Song loading…" on the team phone and the Display (frontend/src/lib/songLoading.ts):
// the host broadcasts song_loading when Start / Next round loads the round's
// song and song_playing when its player reaches PLAYING. The host's YouTube
// player is a fake here, so the song starts exactly when the test says. Real
// YouTube in CI is too uneven for a timing check (issue #222). Everything
// else is real: the host console, the local Realtime server, the team phone
// and the Display.
import { expect, type Page, test } from "@playwright/test";
import { advanceRound, markWrong, openManagerAndCreateGame } from "./fixtures/manager-context";
import { joinAsTeam } from "./fixtures/team-context";

const IFRAME_API = "https://www.youtube.com/iframe_api";

declare global {
  interface Window {
    fakeYouTubePlayer?: { startPlaying(): void; getPlayerState(): number };
  }
}

// An empty embed page and a YT.Player that loads but only plays on
// startPlaying(), with some bytes "loaded" so the player's own stall retry
// stays out of the way.
async function fakeYouTube(page: Page): Promise<void> {
  await page.route(
    (url) => url.hostname === "www.youtube-nocookie.com" && url.pathname === "/embed/",
    (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Player</title>" }),
  );
  await page.addInitScript(() => {
    Object.assign(window, {
      installFakeYouTube() {
        Object.assign(window, {
          YT: {
            Player: class {
              private state = -1;
              private videoId = "";
              constructor(
                _iframe: HTMLIFrameElement,
                private config: {
                  events: { onReady: () => void; onStateChange: (e: { data: number }) => void };
                },
              ) {
                window.fakeYouTubePlayer = this;
                queueMicrotask(config.events.onReady);
              }
              loadVideoById(song: { videoId: string }) {
                this.videoId = song.videoId;
                this.state = 3;
                this.config.events.onStateChange({ data: 3 });
              }
              startPlaying() {
                this.state = 1;
                this.config.events.onStateChange({ data: 1 });
              }
              pauseVideo() {
                this.state = 2;
              }
              playVideo() {}
              stopVideo() {
                this.state = 5;
              }
              cueVideoById() {}
              seekTo() {}
              mute() {}
              unMute() {}
              destroy() {}
              getPlayerState() {
                return this.state;
              }
              getCurrentTime() {
                return 0;
              }
              getDuration() {
                return 200;
              }
              getVideoLoadedFraction() {
                return 0.5;
              }
              getVideoData() {
                return { video_id: this.videoId };
              }
              getVideoUrl() {
                return "";
              }
            },
          },
        });
      },
    });
  });
  await page.route(IFRAME_API, (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: "window.installFakeYouTube(); window.onYouTubeIframeAPIReady();",
    }),
  );
}

test("teams and the Display see Song loading… until the host's song plays, and buzzing stays open", async ({
  browser,
}) => {
  const { page: host, gameCode } = await openManagerAndCreateGame(browser, {
    genreName: "Rock",
    preparePage: fakeYouTube,
  });
  const team = await joinAsTeam(browser, gameCode, "Loaders");
  const displayContext = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const display = await displayContext.newPage();
  await display.goto(`/display/${gameCode}`);
  await expect(display.getByText("Waiting for the host…")).toBeVisible({ timeout: 15_000 });
  // The host sees the team, so the Realtime channels are live.
  await expect(host.getByText("Loaders", { exact: true }).first()).toBeVisible({ timeout: 15_000 });

  const phoneLine = team.page.getByTestId("song-loading");
  const tvLine = display.getByTestId("display-song-loading");
  const buzz = team.page.getByTestId("buzz");

  try {
    // Round 1: the song is loading (the fake never plays until told, so the
    // wait passes the 2 s show delay), then plays.
    await advanceRound(host);
    await expect(phoneLine).toHaveText("Song loading…", { timeout: 10_000 });
    await expect(tvLine).toHaveText("Song loading…", { timeout: 10_000 });
    const shownAt = Date.now();
    // A message only: the BUZZ button is live the whole time.
    await expect(buzz).toBeEnabled();
    await expect(buzz).toHaveAttribute("data-tone", "idle");

    await host.evaluate(() => window.fakeYouTubePlayer!.startPlaying());
    await expect(phoneLine).toHaveText("", { timeout: 5_000 });
    await expect(tvLine).toHaveText("", { timeout: 5_000 });
    // Hidden by the host's song_playing, not by the 12 s fail-open: that
    // would come about 10 s after the message showed (12 s minus the 2 s
    // show delay), and song_playing lands within a second of startPlaying.
    expect(Date.now() - shownAt).toBeLessThan(6_000);

    // Round 2: a buzz while the song is still loading (after the 2 s delay,
    // before the host's 8 s start timeout) hides it, and it stays hidden after
    // the host releases the buzz.
    await advanceRound(host);
    await expect(phoneLine).toHaveText("Song loading…", { timeout: 10_000 });
    await buzz.click();
    await expect(buzz).toHaveAttribute("data-tone", "winner", { timeout: 10_000 });
    await expect(phoneLine).toHaveText("");
    await expect(display.getByTestId("display-song-loading")).toHaveCount(0);
    await markWrong(host);
    await expect(buzz).toHaveAttribute("data-tone", "idle", { timeout: 10_000 });
    await expect(phoneLine).toHaveText("");
    await expect(tvLine).toHaveText("");
  } finally {
    await Promise.all([
      host.context().close(),
      team.page.context().close(),
      displayContext.close(),
    ]);
  }
});
