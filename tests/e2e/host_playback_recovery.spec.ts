import { devices, expect, type Page, test } from "@playwright/test";
import {
  advanceRound,
  openManagerAndCreateGame,
} from "./fixtures/manager-context";
import { joinAsTeam } from "./fixtures/team-context";

const IFRAME_API = "https://www.youtube.com/iframe_api";

async function mockEmbed(page: Page, ready: Promise<void> = Promise.resolve()) {
  await page.route(
    (url) =>
      url.hostname === "www.youtube-nocookie.com" && url.pathname === "/embed/",
    async (route) => {
      await ready;
      await route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Player</title>",
      });
    },
  );
}

declare global {
  interface Window {
    fakeYouTubePlayer?: {
      getPlayerState(): number;
      getCurrentTime(): number;
    };
  }
}

async function mockPlayer(page: Page, requireTap = false) {
  await page.addInitScript((requireTap) => {
    // Capture the iframe's browser load event before React mounts it.
    document.addEventListener(
      "load",
      ({ target }) => {
        if (
          target instanceof HTMLIFrameElement &&
          new URL(target.src).hostname === "www.youtube-nocookie.com"
        ) {
          target.dataset.embedLoaded = "true";
        }
      },
      true,
    );

    let inTap = false;
    window.addEventListener(
      "click",
      () => {
        inTap = true;
        window.setTimeout(() => {
          inTap = false;
        }, 0);
      },
      true,
    );

    function installPlayer() {
      Object.assign(window, {
        YT: {
          Player: class {
            private state = -1;
            private startSeconds = 0;
            private startedAt = 0;

            constructor(
              private iframe: HTMLIFrameElement,
              private config: {
                events: {
                  onReady: () => void;
                  onAutoplayBlocked: () => void;
                  onStateChange: (event: { data: number }) => void;
                };
              },
            ) {
              const { dataset } = iframe;
              dataset.constructions = String(
                Number(dataset.constructions ?? 0) + 1,
              );
              dataset.livePlayers = String(
                Number(dataset.livePlayers ?? 0) + 1,
              );
              window.fakeYouTubePlayer = this;
              queueMicrotask(config.events.onReady);
            }

            loadVideoById(song: { videoId: string; startSeconds: number }) {
              const { dataset } = this.iframe;
              dataset.requestedSong = JSON.stringify(song);
              dataset.inTap = String(inTap);
              dataset.loads = String(Number(dataset.loads ?? 0) + 1);
              this.state = !requireTap || inTap ? 1 : -1;
              this.startSeconds = song.startSeconds;
              this.startedAt = performance.now();
              if (this.state === 1)
                this.config.events.onStateChange({ data: 1 });
              else this.config.events.onAutoplayBlocked();
            }

            getPlayerState() {
              return this.state;
            }

            getCurrentTime() {
              return (
                this.startSeconds +
                (this.state === 1
                  ? (performance.now() - this.startedAt) / 1000
                  : 0)
              );
            }

            destroy() {
              const { dataset } = this.iframe;
              dataset.livePlayers = String(Number(dataset.livePlayers) - 1);
            }

            unMute() {}
          },
        },
      });
    }

    if (requireTap) installPlayer();
    Object.assign(window, { installFakeYouTube: installPlayer });
  }, requireTap);
}

for (const scenario of [
  "iframe first",
  "API first",
  "API failure and retry",
] as const) {
  test(`host starts round one with ${scenario}`, async ({
    browser,
    isMobile,
  }) => {
    const embed = Promise.withResolvers<void>();
    const api = Promise.withResolvers<void>();
    let apiRequests = 0;
    const { page, gameCode } = await openManagerAndCreateGame(browser, {
      genreName: "Rock",
      contextOptions: isMobile ? devices["iPhone SE"] : undefined,
      waitForPlayer: false,
      preparePage: async (host) => {
        await mockPlayer(host);
        await mockEmbed(host, embed.promise);
        await host.route(IFRAME_API, async (route) => {
          apiRequests += 1;
          await api.promise;
          if (scenario === "API failure and retry" && apiRequests === 1) {
            await route.abort("failed");
            return;
          }
          await route.fulfill({
            contentType: "application/javascript",
            body: "window.installFakeYouTube(); window.onYouTubeIframeAPIReady(); document.documentElement.dataset.apiReady = 'true';",
          });
        });
      },
    });

    try {
      const frame = page.getByTestId("youtube-player").locator("iframe");
      const start = page.getByTestId("start-round");
      const html = page.locator("html");
      await expect(frame).toBeAttached({ timeout: 40_000 });
      if (scenario === "API first") {
        api.resolve();
        await expect(html).toHaveAttribute("data-api-ready", "true");
      } else {
        embed.resolve();
        await expect(frame).toHaveAttribute("data-embed-loaded", "true");
      }
      await expect(start).toBeDisabled();
      expect(await frame.getAttribute("data-constructions")).toBeNull();

      if (scenario === "API failure and retry") {
        const failed = page.waitForEvent(
          "requestfailed",
          (request) => request.url() === IFRAME_API,
        );
        api.resolve();
        await failed;
        await expect(start).toBeDisabled();
        await page
          .getByRole("button", { name: "Retry player", exact: true })
          .click();
      }

      embed.resolve();
      api.resolve();
      await expect(frame).toHaveAttribute("data-embed-loaded", "true");
      await expect(html).toHaveAttribute("data-api-ready", "true");
      const team = await joinAsTeam(browser, gameCode, "Startup team");
      await expect(
        page.getByText("Startup team", { exact: true }),
      ).toBeVisible();

      await expect(frame).toHaveAttribute("data-constructions", "1");
      await expect(start).toHaveText("Start game");
      await expect(start).toBeEnabled();
      expect(await frame.getAttribute("data-loads")).toBeNull();
      await advanceRound(page);
      await expect(
        page.locator("main > header").getByText("playing", { exact: true }),
      ).toBeVisible();
      await expect
        .poll(() =>
          page.evaluate(() => window.fakeYouTubePlayer?.getPlayerState()),
        )
        .toBe(1);
      const playhead = await page.evaluate(() =>
        window.fakeYouTubePlayer!.getCurrentTime(),
      );
      await expect
        .poll(() =>
          page.evaluate(() => window.fakeYouTubePlayer!.getCurrentTime()),
        )
        .toBeGreaterThan(playhead + 0.1);
      await expect(frame).toHaveAttribute("data-constructions", "1");
      await expect(frame).toHaveAttribute("data-live-players", "1");
      expect(apiRequests).toBe(scenario === "API failure and retry" ? 2 : 1);
      await Promise.all([page.context().close(), team.page.context().close()]);
    } finally {
      embed.resolve();
      api.resolve();
    }
  });
}

test("a preview miss on Start and Next leaves the current song playable from a fresh tap", async ({
  browser,
  isMobile,
}) => {
  const latePeek = Promise.withResolvers<void>();
  let peeks = 0;
  const advances: Array<string | null> = [];
  const roundReplies = [1, 2].map(() => ({
    row: Promise.withResolvers<{ youtube_id: string; start_time: number }>(),
    deliver: Promise.withResolvers<void>(),
  }));
  const { page } = await openManagerAndCreateGame(browser, {
    genreName: "Rock",
    contextOptions: {
      ...(isMobile ? devices["iPhone SE"] : undefined),
      reducedMotion: "reduce",
    },
    preparePage: async (host) => {
      await host.route("**/rpc/peek_next_song", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        peeks += 1;
        if (peeks === 1) {
          await latePeek.promise;
          return route.continue();
        }
        await route.fulfill({ json: [] });
      });
      await host.route("**/rpc/select_next_song", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        const reply = roundReplies[advances.length];
        advances.push(route.request().postDataJSON().p_song_id);
        if (!reply) throw new Error("unexpected round advance");
        // Commit the round, then keep the response out of the browser until
        // the host has recovered playback using the Realtime round alone.
        const response = await route.fetch();
        const [song] = await response.json();
        reply.row.resolve(song);
        await reply.deliver.promise;
        await route.fulfill({ response });
      });
      await mockPlayer(host, true);
      await mockEmbed(host);
    },
  });
  await expect.poll(() => peeks).toBe(1);
  const frame = page.getByTestId("youtube-player").locator("iframe");
  const play = page.getByRole("button", { name: "Play song", exact: true });

  for (const [index, reply] of roundReplies.entries()) {
    const round = index + 1;
    const result = page.waitForResponse(
      (response) =>
        response.url().endsWith("/rpc/select_next_song") &&
        response.request().method() === "POST",
    );
    await advanceRound(page);
    const song = await reply.row.promise;
    const sameSong = JSON.stringify({
      videoId: song.youtube_id,
      startSeconds: song.start_time,
    });
    await expect(play).toBeEnabled();
    await expect(frame).toHaveAttribute("data-loads", String(round * 2 - 1));
    await expect(frame).toHaveAttribute("data-in-tap", "false");
    await expect(frame).toHaveAttribute("data-requested-song", sameSong);
    await play.click();
    await expect(
      page.getByRole("button", { name: "Pause the song" }),
    ).toBeEnabled();
    await expect(frame).toHaveAttribute("data-loads", String(round * 2));
    await expect(frame).toHaveAttribute("data-in-tap", "true");
    await expect(frame).toHaveAttribute("data-requested-song", sameSong);
    await expect(
      page.getByText(new RegExp("Round " + round + "$", "i")),
    ).toBeVisible();
    expect(advances).toEqual(Array(round).fill(null));

    reply.deliver.resolve();
    expect((await result).ok()).toBe(true);
    await expect(page.getByTestId("start-round")).toBeEnabled();
    await expect(frame).toHaveAttribute("data-loads", String(round * 2));

    if (round === 1) {
      latePeek.resolve();
      await expect.poll(() => peeks).toBe(2);
    }
  }
});
