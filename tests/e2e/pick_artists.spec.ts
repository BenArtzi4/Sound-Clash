// Pick artists, end to end: the Host page's third tab,
// opened straight from its address, ticked up to a ready game, kept across a
// tab change, then a game whose first round plays one of the chosen artists'
// songs; and the tab on a 320 px phone.
//
// Every artist here is made up, and the spec adds them through the admin API,
// all in the Mizrahit genre (the admin API needs one; no other spec plays it):
//   - "E2E Pick A" to "E2E Pick F", 10 songs each: the 60 songs by 6 artists
//     that make a game (60 songs and 5 artists is the rule, migration 062);
//   - one artist with a 40-character name, whose tile must wrap it, never cut;
//   - "E2E Tick 01" to "E2E Tick 24", one song each, so the phone test can
//     tick 30 artists without the seed.
// Each song has its own made-up YouTube id (songs.youtube_id is unique,
// migration 042), so YouTube refuses to play it (error 150). The console skips
// a refused video by itself once in a row: round 1's song is skipped, round
// 2's is refused too and stays, with the "Video unavailable" toast. The spec
// reads the titles and the console's lines, which come from the database, and
// never waits for playback.
//
// Rows are found or created by title + artist, so a run after a failed one
// reuses them. afterAll deletes them only when every test of this file passed
// in this worker: a failed run (or a run of one test) leaves them, and the
// next full run that passes deletes them. The artist list and the ready status
// are read from the database on every call (no backend cache), so a backend
// reused on port 8000 is fine.

import { test, expect, type Locator, type Page } from "@playwright/test";
import {
  createSong,
  deleteSong,
  listGenres,
  listSongs,
  type SongPayload,
} from "./fixtures/admin-api";
import { joinAsTeam } from "./fixtures/team-context";

const GENRE_SLUG = "mizrahit";
const TESTS_IN_FILE = 2;

interface OwnSong {
  title: string;
  artist: string;
  youtube_id: string; // made up: 11 characters of [A-Za-z0-9_-]
}

function two(n: number): string {
  return String(n).padStart(2, "0");
}

const PICK_LETTERS = ["A", "B", "C", "D", "E", "F"];
const PICK_ARTISTS = PICK_LETTERS.map((letter) => `E2E Pick ${letter}`);
const PICK_SONGS: OwnSong[] = PICK_LETTERS.flatMap((letter) =>
  Array.from({ length: 10 }, (_, i) => ({
    title: `E2E Pick ${letter} Song ${two(i + 1)}`,
    artist: `E2E Pick ${letter}`,
    youtube_id: `e2ePick${letter}${two(i + 1)}z`,
  })),
);
const PICK_TITLES = PICK_SONGS.map((song) => song.title);

// Three invented words, 40 characters with the spaces.
const LONG_NAME = "Quorbel Vantismerow Glintharrow Pemblets";
const LONG_SONG: OwnSong = {
  title: "E2E Long Name Song",
  artist: LONG_NAME,
  youtube_id: "e2eLongName",
};

const TICK_SONGS: OwnSong[] = Array.from({ length: 24 }, (_, i) => ({
  title: `E2E Tick ${two(i + 1)} Song`,
  artist: `E2E Tick ${two(i + 1)}`,
  youtube_id: `e2eTick${two(i + 1)}zz`,
}));

const OWN_SONGS: OwnSong[] = [...PICK_SONGS, LONG_SONG, ...TICK_SONGS];
// The admin search matches titles; these three cover every own title.
const OWN_SEARCHES = ["E2E Pick", "E2E Tick", LONG_SONG.title];

let ownIds: string[] = [];
let passedHere = 0;

async function songsMatching(search: string): Promise<SongPayload[]> {
  const rows: SongPayload[] = [];
  for (let page = 1; ; page++) {
    const found = await listSongs({ search, page, per_page: 200 });
    rows.push(...found.items);
    if (found.items.length === 0 || rows.length >= found.total) return rows;
  }
}

async function findOrCreateOwnSongs(): Promise<string[]> {
  const genre = (await listGenres()).find((g) => g.slug === GENRE_SLUG);
  if (!genre) throw new Error(`genre ${GENRE_SLUG} is missing from the local catalog`);
  const existing = (await Promise.all(OWN_SEARCHES.map(songsMatching))).flat();
  const ids: string[] = [];
  for (const song of OWN_SONGS) {
    const found = existing.find((row) => row.title === song.title && row.artist === song.artist);
    if (found) {
      ids.push(found.id);
      continue;
    }
    const made = await createSong({ ...song, start_time: 0, genre_ids: [genre.id] });
    ids.push(made.id);
  }
  return ids;
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  ownIds = await findOrCreateOwnSongs();
});

test.afterAll(async () => {
  test.setTimeout(120_000);
  if (passedHere !== TESTS_IN_FILE) return;
  for (const id of ownIds) await deleteSong(id);
});

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tileNamed(page: Page, name: string): Locator {
  return page
    .getByTestId("artist-tile")
    .filter({ has: page.getByText(name, { exact: true }) });
}

async function tick(page: Page, name: string): Promise<void> {
  const tile = tileNamed(page, name);
  await tile.click();
  await expect(tile.locator("input")).toBeChecked();
}

// No text on the page names a number of songs (the bar counts artists only).
async function expectNoSongCount(page: Page): Promise<void> {
  const text = await page.evaluate(() => document.body.innerText);
  expect(text).not.toMatch(/\d+\s*songs?\b/i);
}

function litBars(page: Page): Locator {
  return page.getByTestId("ready-sign").locator('[data-lit="true"]');
}

// The sticky bar at the bottom of the Host page (Cancel, the status line,
// Create game).
function bottomBar(page: Page): Locator {
  return page.getByTestId("mix-count").locator("xpath=..");
}

type Box = { top: number; bottom: number; height: number };

async function boxOf(locator: Locator): Promise<Box> {
  return locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, height: r.height };
  });
}

async function scrollToEnd(page: Page): Promise<void> {
  await page.evaluate(() => {
    const root = document.scrollingElement ?? document.documentElement;
    root.scrollTop = root.scrollHeight;
  });
  // Let the scroll land before measuring.
  await page.evaluate(
    () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
}

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const sizes = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(sizes.scroll).toBeLessThanOrEqual(sizes.client);
}

test("a game from chosen artists", async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext();
  const page = await context.newPage();

  // 1. The tab's own address opens the Host page on Pick artists.
  await page.goto("/manager/create/artists");
  await expect(page).toHaveURL(/\/manager\/create\/artists$/);
  await expect(page.getByTestId("music-source-artists")).toHaveAttribute("aria-selected", "true");
  const create = page.getByRole("button", { name: "Create game", exact: true });
  const bar = page.getByTestId("mix-count");

  // 2. Nothing ticked: the first line, no bar lit, Create off, no song count,
  // and no number of names (no count line, words only on the search box).
  await expect(bar).toHaveText("Pick at least 5 artists to start.", { timeout: 15_000 });
  await expect(page.getByTestId("ready-sign")).toHaveAttribute("data-ready", "false");
  await expect(litBars(page)).toHaveCount(0);
  await expect(create).toBeDisabled();
  await expectNoSongCount(page);
  await expect(page.getByTestId("artist-search")).toHaveAttribute("placeholder", "Search artists");
  await expect(page.getByTestId("artist-count")).toHaveCount(0);

  // 3. The search finds the six; four ticked are not enough artists.
  await page.getByTestId("artist-search").fill("e2e pick");
  await expect(page.getByTestId("artist-tile")).toHaveCount(6);
  for (const name of PICK_ARTISTS.slice(0, 4)) await tick(page, name);
  await expect(bar).toHaveText("4 artists · pick at least 5");
  await expect(create).toBeDisabled();

  // 4. The fifth makes 5 artists but 50 songs: add more, three bars lit.
  await tick(page, PICK_ARTISTS[4]!);
  await expect(bar).toHaveText("5 artists · add more");
  await expect(litBars(page)).toHaveCount(3);
  await expect(page.getByTestId("ready-sign")).toHaveAttribute("data-ready", "false");
  await expect(create).toBeDisabled();

  // 5. The sixth makes 60 songs: ready, four bars, the second line, Create on.
  await tick(page, PICK_ARTISTS[5]!);
  await expect(bar).toContainText("6 artists · Game ready");
  await expect(page.getByTestId("ready-sign")).toHaveAttribute("data-ready", "true");
  await expect(litBars(page)).toHaveCount(4);
  await expect(page.getByTestId("ready-hint")).toHaveText(
    "You can add more. We recommend 10 or more.",
  );
  await expect(create).toBeEnabled();
  await expectNoSongCount(page);

  // 6. Genres, then Pick artists again: the six are still ticked.
  await page.getByTestId("music-source-genres").click();
  await expect(page).toHaveURL(/\/manager\/create$/);
  await expect(page.getByTestId("artist-tile")).toHaveCount(0);
  await page.getByTestId("music-source-artists").click();
  await expect(page).toHaveURL(/\/manager\/create\/artists$/);
  for (const name of PICK_ARTISTS) {
    await expect(tileNamed(page, name).locator("input")).toBeChecked({ timeout: 15_000 });
  }
  await expect(page.getByTestId("artist-chosen").getByRole("button")).toHaveCount(6);
  await expect(bar).toContainText("6 artists · Game ready");
  await expect(create).toBeEnabled();
  await expectNoSongCount(page);

  // The search shortcut moves keyboard focus to the paste field without
  // discarding the ready artist selection.
  await page.getByTestId("artist-search").fill("qwxz-no-matching-artist");
  await page.getByRole("link", { name: "My own list" }).press("Enter");
  await expect(page.getByLabel("Paste a list of songs")).toBeFocused();
  await page.getByTestId("music-source-artists").click();
  await expect(page.getByTestId("artist-chosen").getByRole("button")).toHaveCount(6);
  await expect(create).toBeEnabled();

  // 7. Create: the console, with the host's token stored.
  await create.click();
  await page.waitForURL(/\/manager\/game\/[A-Z2-9]{6}$/, { timeout: 15_000 });
  const code = page.url().match(/\/manager\/game\/([A-Z2-9]{6})$/)?.[1];
  if (!code) throw new Error(`failed to read the game code from ${page.url()}`);
  expect(
    await page.evaluate((c) => window.localStorage.getItem(`game:${c}:manager-token`), code),
  ).toBeTruthy();
  // The player's own ready (no video yet), as openManagerAndCreateGame waits
  // for it: Start needs it. Same ceiling as there (issue #222).
  await expect(page.getByTestId("youtube-player")).toHaveAttribute("data-ready", "true", {
    timeout: 40_000,
  });

  // 8. One team joins; Start. YouTube refuses round 1's made-up video, so the
  // console moves to round 2 by itself, and stays there when that one is
  // refused too (one skip in a row).
  await joinAsTeam(browser, code, "Artist Fans");
  await expect(page.getByTestId("start-round")).toBeEnabled();
  await page.getByTestId("start-round").click();
  await expect(page.getByText(/Round 2$/i)).toBeVisible({ timeout: 30_000 });

  // 9. Round 2 plays one of the 60 songs; 58 are left. Both lines come from
  // the database.
  const pattern = new RegExp(`^(?:${PICK_TITLES.map(escapeRegExp).join("|")})$`);
  await expect
    .poll(
      async () => ((await page.getByTestId("song-title").allTextContents())[0] ?? "").trim(),
      { message: "the console's song is one of the 60", timeout: 15_000 },
    )
    .toMatch(pattern);
  await expect(page.getByTestId("setlist-progress")).toHaveText("Your songs: 58 of 60 left", {
    timeout: 15_000,
  });

  passedHere += 1;
});

test("the tab on a 320 px phone", async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ viewport: { width: 320, height: 568 } });
  const page = await context.newPage();
  await page.goto("/manager/create/artists");
  const tiles = page.getByTestId("artist-tile");
  await expect(tiles.first()).toBeVisible({ timeout: 15_000 });

  // 1. The 40-character name wraps onto two lines or more and nothing is cut,
  // sideways or downwards, on the name or on its tile. Two tiles a line leave
  // the name about 91 px at 320 px, so it takes more than two lines there;
  // the binding rule is that it is never cut.
  const search = page.getByTestId("artist-search");
  await search.fill("quorbel");
  await expect(tiles).toHaveCount(1);
  const long = tileNamed(page, LONG_NAME);
  const fit = await long.evaluate((tile) => {
    const name = [...tile.querySelectorAll<HTMLElement>('[dir="auto"]')][0]!;
    const lineHeight = parseFloat(getComputedStyle(name).lineHeight);
    const box = (el: Element) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    });
    return {
      lines: name.getBoundingClientRect().height / lineHeight,
      name: box(name),
      tile: box(tile),
    };
  });
  expect(
    Math.round(fit.lines),
    `the name takes ${fit.lines.toFixed(2)} lines`,
  ).toBeGreaterThanOrEqual(2);
  for (const [part, b] of [
    ["name", fit.name],
    ["tile", fit.tile],
  ] as const) {
    expect(b.scrollWidth, `the ${part} is not cut sideways`).toBeLessThanOrEqual(b.clientWidth);
    expect(b.scrollHeight, `the ${part} is not cut downwards`).toBeLessThanOrEqual(b.clientHeight);
  }
  await expectNoSidewaysScroll(page);

  // 2. Tick 30 artists (20 tiles, Show more, 10 more).
  await search.fill("");
  await expect(page.getByTestId("artist-more")).toBeVisible();
  await expect(page.getByTestId("artist-more")).toHaveText("Show more");
  for (let i = 0; i < 20; i++) await tiles.nth(i).click();
  await page.getByTestId("artist-more").click();
  for (let i = 20; i < 30; i++) await tiles.nth(i).click();
  const chosen = page.getByTestId("artist-chosen");
  const chips = chosen.getByRole("button");
  await expect(chips).toHaveCount(30);
  await expect(page.getByTestId("mix-count")).toContainText("30 artists");

  // 3. The chosen row stays one line, as high as one chip, and scrolls sideways.
  const row = await chosen.evaluate((el) => {
    const chipBoxes = [...el.querySelectorAll("button")].map((b) => b.getBoundingClientRect());
    return {
      height: el.getBoundingClientRect().height,
      chipHeight: Math.max(...chipBoxes.map((b) => b.height)),
      tops: chipBoxes.map((b) => Math.round(b.top)),
      scroll: el.scrollWidth,
      client: el.clientWidth,
    };
  });
  expect(new Set(row.tops).size, `chip tops: ${row.tops.join(",")}`).toBe(1);
  expect(row.height).toBeLessThan(row.chipHeight * 2);
  expect(row.scroll).toBeGreaterThan(row.client);
  await expectNoSidewaysScroll(page);

  // 4. At the end of the list, Show more (and, once every name shows, the last
  // tile) is fully above the bottom bar.
  const more = page.getByTestId("artist-more");
  for (;;) {
    await scrollToEnd(page);
    const showsMore = (await more.count()) > 0;
    const last = showsMore ? more : tiles.last();
    const [box, barBox] = await Promise.all([boxOf(last), boxOf(bottomBar(page))]);
    expect(box.bottom, showsMore ? "Show more" : "the last tile").toBeLessThanOrEqual(
      barBox.top + 0.5,
    );
    expect(box.top).toBeGreaterThanOrEqual(0);
    if (!showsMore) break;
    await more.click();
  }
  await expectNoSidewaysScroll(page);

  passedHere += 1;
});
