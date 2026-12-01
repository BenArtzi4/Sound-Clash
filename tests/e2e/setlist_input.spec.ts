import { test, expect } from "@playwright/test";
import { createSong, deleteSong, listGenres } from "./fixtures/admin-api";

test("setlist preview and check agree for dashed titles and quoted records", async ({ page }) => {
  const genre = (await listGenres()).find((item) => item.slug === "mizrahit");
  if (!genre) throw new Error("Mizrahit is missing from the test genres");

  const songIds: string[] = [];
  try {
    for (const [title, artist, youtube_id] of [
      ["Blue Train - Live", "The Comets", "SC462Comets"],
      ["Copper Kite", "Ruby Atlas", "SC462Copper"],
    ]) {
      const song = await createSong({ title, artist, youtube_id, genre_ids: [genre.id] });
      songIds.push(song.id);
    }

    await page.goto("/manager/create/list");
    const input = page.getByTestId("setlist-input");
    for (const [text, lines, titles] of [
      [
        "Blue Train - Live - The Comets\nThe Comets - Blue Train - Live",
        2,
        ["Blue Train - Live", "Blue Train - Live"],
      ],
      ['Artist,Title,Comment\nRuby Atlas,Copper Kite,"first\nsecond"', 1, ["Copper Kite"]],
      ['Artist\tTitle\tComment\nRuby Atlas\tCopper Kite\t"first\nsecond"', 1, ["Copper Kite"]],
    ] as const) {
      await input.fill(text);
      await expect(page.getByTestId("setlist-found")).toHaveText(
        lines === 1 ? "Read 1 line" : "Read 2 lines",
      );
      const [response] = await Promise.all([
        page.waitForResponse(
          (res) => res.request().method() === "POST" && res.url().endsWith("/setlists/check"),
        ),
        page.getByTestId("setlist-check").click(),
      ]);
      expect(response.ok()).toBe(true);
      const result = await response.json();
      expect(result).toMatchObject({
        lines_total: lines,
        list_songs: 1,
        same_artist_songs: 0,
        not_found: [],
      });
      expect(result.ready.map((item: { title: string }) => item.title)).toEqual(titles);
      const summary = page.getByTestId("setlist-result");
      await expect(summary).toContainText(lines === 1 ? "Your list: 1 line" : "Your list: 2 lines");
      await expect(summary).toContainText("1 distinct song matched from your list");
      await expect(summary).not.toContainText("unmatched");
    }
  } finally {
    await Promise.all(songIds.map(deleteSong));
  }
});
