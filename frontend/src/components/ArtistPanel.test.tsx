import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useState, type JSX } from "react";
import { MemoryRouter, Route, Routes, useNavigationType } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import { ToastContext, type ToastApi } from "../context/toastContextValue";
import type { PickableArtist } from "../lib/types";
import { ArtistPanel } from "./ArtistPanel";

// Made-up names only: "Artist 01" ... plus a few hand-made ones.
function generated(count: number, width = 2): PickableArtist[] {
  return Array.from({ length: count }, (_, i) => {
    const id = String(i + 1).padStart(width, "0");
    return { key: `artist-${id}`, name: `Artist ${id}`, kind: "en", aliases: [] };
  });
}

const ZED: PickableArtist = {
  key: "zed-band",
  name: "Zed Band",
  kind: "en",
  aliases: ["the zed band"],
};
const NOV: PickableArtist = { key: "nov", name: "נוב", kind: "he", aliases: ["nov"] };
const MOTH: PickableArtist = {
  key: "brindle-moth",
  name: "Brindle Moth: The Movie",
  kind: "film",
  aliases: [],
};

// 48 names: 46 English, 1 Hebrew, 1 film.
const LIST: PickableArtist[] = [...generated(45), ZED, NOV, MOTH];
// 1,250 names, for the 200 limit and a list longer than 1,000.
const BIG: PickableArtist[] = generated(1250, 4);

const PANEL_PATH = "/manager/create/artists";
const LIST_TAB = "/manager/create/list?from=test";
const EMPTY_CHOSEN = "No artists yet. Tap a name to add it.";
const EMPTY_SEARCH = "No artist with that name. You can type it in My own list.";
const LIMIT_TOAST = "200 artists is the most for one game.";

// The page owns `chosen`; here a small holder stands in for it.
function Holder(props: {
  artists: readonly PickableArtist[] | null;
  initial: readonly string[];
  onChange: (keys: string[]) => void;
}) {
  const [chosen, setChosen] = useState<readonly string[]>(props.initial);
  return (
    <ArtistPanel
      artists={props.artists}
      chosen={chosen}
      onChange={(keys) => {
        props.onChange(keys);
        setChosen(keys);
      }}
      listTabHref={LIST_TAB}
    />
  );
}

// Shows how the router got to the list tab (the link must replace).
function ListTab() {
  return <p>List tab ({useNavigationType()})</p>;
}

function renderPanel(
  options: {
    artists?: readonly PickableArtist[] | null;
    chosen?: readonly string[];
    wrap?: (panel: JSX.Element) => JSX.Element;
  } = {},
) {
  const toast = vi.fn<ToastApi["toast"]>(() => 1);
  const onChange = vi.fn<(keys: string[]) => void>();
  const artists = options.artists === undefined ? LIST : options.artists;
  const holder = <Holder artists={artists} initial={options.chosen ?? []} onChange={onChange} />;
  const utils = render(
    <MemoryRouter initialEntries={[PANEL_PATH]}>
      <ToastContext.Provider value={{ toast, dismiss: vi.fn() }}>
        <Routes>
          <Route path={PANEL_PATH} element={options.wrap ? options.wrap(holder) : holder} />
          <Route path="/manager/create/list" element={<ListTab />} />
        </Routes>
      </ToastContext.Provider>
    </MemoryRouter>,
  );
  return { ...utils, toast, onChange };
}

const tiles = () => screen.queryAllByTestId("artist-tile");
const tileTexts = () => tiles().map((tile) => tile.textContent);
const more = () => screen.queryByTestId("artist-more");
const search = () => screen.getByTestId("artist-search");
const box = (name: string) => screen.getByRole("checkbox", { name });
const chosenLabels = () =>
  within(screen.getByTestId("artist-chosen"))
    .queryAllByRole("button")
    .map((button) => button.getAttribute("aria-label"));

function typeSearch(text: string) {
  fireEvent.change(search(), { target: { value: text } });
}

const SONG_COUNT = /\d+\s*songs?/i;
function expectNoSongCount() {
  expect(document.body.textContent ?? "").not.toMatch(SONG_COUNT);
  for (const el of Array.from(document.body.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) expect(attr.value).not.toMatch(SONG_COUNT);
  }
}

// Every number in the page's text and attributes, without its thousands
// separator ("1,250" is "1250").
function numbersOnPage(): string[] {
  const parts = [document.body.textContent ?? ""];
  for (const el of Array.from(document.body.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) parts.push(attr.value);
  }
  return parts.flatMap((part) => part.match(/\d[\d,]*/g) ?? []).map((n) => n.replace(/,/g, ""));
}

// The maintainer's rule (2026-11-28): no number of names anywhere on the tab,
// not in a line, the search box, the button, a label or a test id.
function expectNoNameCount(...counts: number[]) {
  expect(screen.queryByTestId("artist-count")).toBeNull();
  const numbers = numbersOnPage();
  for (const n of counts) expect(numbers).not.toContain(String(n));
}

describe("ArtistPanel", () => {
  it("shows 20 tiles, then 20 more for each Show more", () => {
    renderPanel();
    expect(tiles()).toHaveLength(20);
    expect(tileTexts()[0]).toBe("Artist 01");
    expect(tileTexts()[19]).toBe("Artist 20");
    expect(more()).toHaveTextContent(/^Show more$/);

    fireEvent.click(more()!);
    expect(tiles()).toHaveLength(40);
    // The last, short page: the same words.
    expect(more()).toHaveTextContent(/^Show more$/);

    fireEvent.click(more()!);
    expect(tiles()).toHaveLength(48);
    expect(more()).toBeNull();
  });

  it("filters by the chosen chip", () => {
    renderPanel();
    fireEvent.click(screen.getByRole("radio", { name: "English" }));
    expect(tiles()).toHaveLength(20);
    expect(more()).toHaveTextContent(/^Show more$/);

    fireEvent.click(screen.getByRole("radio", { name: "עברית" }));
    expect(tileTexts()).toEqual(["נוב"]);
    expect(more()).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "Films & TV" }));
    expect(tileTexts()).toEqual(["Brindle Moth: The Movie"]);
  });

  it("shows no number of names anywhere", () => {
    renderPanel({ artists: BIG });
    // 1,250 names, 1,230 of them not shown yet.
    expect(search()).toHaveAttribute("placeholder", "Search artists");
    expectNoNameCount(1250, 1230);

    // A search: 251 results (Artist 1000 to 1250), 231 not shown yet.
    typeSearch("artist 1");
    expect(tiles()).toHaveLength(20);
    expect(more()).toHaveTextContent(/^Show more$/);
    expectNoNameCount(251, 231, 1250);

    fireEvent.click(more()!);
    expectNoNameCount(251, 211, 1250);

    // A search that finds nothing.
    typeSearch("qqqq");
    expect(tiles()).toHaveLength(0);
    expectNoNameCount(1250);
  });

  it("shows no song count anywhere", () => {
    renderPanel({ chosen: ["artist-02", "zed-band"] });
    expectNoSongCount();
    typeSearch("the zed");
    expectNoSongCount();
    typeSearch("");
    fireEvent.click(screen.getByRole("radio", { name: "Films & TV" }));
    expectNoSongCount();
    fireEvent.click(screen.getByRole("radio", { name: "All" }));
    fireEvent.click(more()!);
    expectNoSongCount();
  });

  it("ticks and unticks an artist, and lists the chosen ones newest first", () => {
    const { onChange } = renderPanel();
    expect(screen.getByTestId("artist-chosen")).toHaveTextContent(EMPTY_CHOSEN);

    fireEvent.click(box("Artist 03"));
    expect(onChange).toHaveBeenLastCalledWith(["artist-03"]);
    fireEvent.click(box("Artist 01"));
    expect(onChange).toHaveBeenLastCalledWith(["artist-03", "artist-01"]);
    expect(box("Artist 03")).toBeChecked();
    expect(box("Artist 01")).toBeChecked();
    expect(box("Artist 02")).not.toBeChecked();
    expect(chosenLabels()).toEqual(["Remove Artist 01", "Remove Artist 03"]);
    expect(screen.getByTestId("artist-chosen")).not.toHaveTextContent(EMPTY_CHOSEN);

    // Untick from the tile.
    fireEvent.click(box("Artist 03"));
    expect(onChange).toHaveBeenLastCalledWith(["artist-01"]);
    expect(box("Artist 03")).not.toBeChecked();
    expect(chosenLabels()).toEqual(["Remove Artist 01"]);

    // Untick from the chosen row.
    fireEvent.click(screen.getByRole("button", { name: "Remove Artist 01" }));
    expect(onChange).toHaveBeenLastCalledWith([]);
    expect(box("Artist 01")).not.toBeChecked();
    expect(screen.getByTestId("artist-chosen")).toHaveTextContent(EMPTY_CHOSEN);
  });

  it("names each chosen chip and keeps a key it does not know", () => {
    renderPanel({ chosen: ["nov", "not-in-the-list"] });
    const row = screen.getByTestId("artist-chosen");
    expect(chosenLabels()).toEqual(["Remove not-in-the-list", "Remove נוב"]);
    expect(within(row).getByText("נוב")).toHaveAttribute("dir", "auto");
    expect(within(row).getByText("not-in-the-list")).toBeInTheDocument();
  });

  it("keeps the ticks when the chip or the search changes", () => {
    const { onChange } = renderPanel({ chosen: ["artist-02", "zed-band"] });
    expect(box("Artist 02")).toBeChecked();

    // A chip change: the ticks stay, and the list goes back to 20.
    fireEvent.click(more()!);
    expect(tiles()).toHaveLength(40);
    fireEvent.click(screen.getByRole("radio", { name: "English" }));
    expect(tiles()).toHaveLength(20);
    expect(box("Artist 02")).toBeChecked();

    // A search change: the same.
    fireEvent.click(more()!);
    expect(tiles()).toHaveLength(40);
    typeSearch("artist");
    expect(tiles()).toHaveLength(20);
    expect(more()).toHaveTextContent(/^Show more$/);
    expect(box("Artist 02")).toBeChecked();

    typeSearch("zed");
    expect(box("Zed Band")).toBeChecked();
    typeSearch("");
    expect(box("Artist 02")).toBeChecked();

    expect(chosenLabels()).toEqual(["Remove Zed Band", "Remove Artist 02"]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("has the four chips, All first, one on at a time", () => {
    renderPanel();
    const group = screen.getByRole("radiogroup", { name: "Language" });
    expect(
      within(group)
        .getAllByRole("radio")
        .map((r) => r.closest("label")?.textContent),
    ).toEqual(["All", "עברית", "English", "Films & TV"]);
    for (const id of ["all", "he", "en", "film"]) {
      expect(
        within(screen.getByTestId(`artist-filter-${id}`)).getByRole("radio"),
      ).toBeInTheDocument();
    }
    expect(screen.getByRole("radio", { name: "All" })).toBeChecked();

    fireEvent.click(screen.getByRole("radio", { name: "English" }));
    expect(screen.getByRole("radio", { name: "English" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "All" })).not.toBeChecked();
    expect(screen.getByTestId("artist-filter-en").className).toMatch(/_kindOn_/);
    expect(screen.getByTestId("artist-filter-all").className).not.toMatch(/_kindOn_/);
  });

  it("searches in all names whatever chip is on", () => {
    renderPanel();
    fireEvent.click(screen.getByRole("radio", { name: "עברית" }));
    expect(tileTexts()).toEqual(["נוב"]);

    typeSearch("artist 1");
    expect(tileTexts()).toEqual([
      "Artist 10",
      "Artist 11",
      "Artist 12",
      "Artist 13",
      "Artist 14",
      "Artist 15",
      "Artist 16",
      "Artist 17",
      "Artist 18",
      "Artist 19",
    ]);
    expect(more()).toBeNull();
    // The chip stays as it was.
    expect(screen.getByRole("radio", { name: "עברית" })).toBeChecked();

    // A chip change while searching leaves the results as they are.
    fireEvent.click(screen.getByRole("radio", { name: "Films & TV" }));
    typeSearch("nov");
    expect(tileTexts()).toEqual(["נובnov"]);

    // Back to an empty search: the chip filters again.
    typeSearch("");
    expect(tileTexts()).toEqual(["Brindle Moth: The Movie"]);
  });

  it("shows the alias under a name that matched through it", () => {
    renderPanel();
    typeSearch("the zed");
    expect(tiles()).toHaveLength(1);
    const tile = tiles()[0]!;
    const name = within(tile).getByText("Zed Band");
    const alias = within(tile).getByText("the zed band");
    expect(name).toHaveAttribute("dir", "auto");
    expect(alias).toHaveAttribute("dir", "auto");
    expect(alias.className).toMatch(/_alias_/);
    // Under the name: after it in the tile.
    expect(tile.textContent).toBe("Zed Bandthe zed band");

    // A match by the name itself shows no alias.
    typeSearch("zed");
    expect(tileTexts()).toEqual(["Zed Band"]);
  });

  it("offers My own list when the search finds nothing", () => {
    renderPanel();
    typeSearch("qqqq");
    expect(tiles()).toHaveLength(0);
    expect(more()).toBeNull();
    const message = screen.getByText(
      (_, el) => el?.tagName === "P" && el.textContent === EMPTY_SEARCH,
    );
    const link = within(message).getByRole("link", { name: "My own list" });
    expect(link).toHaveAttribute("href", LIST_TAB);

    fireEvent.click(link);
    expect(screen.getByText("List tab (REPLACE)")).toBeInTheDocument();
  });

  it("does not show the empty-search message without a search", () => {
    renderPanel({ artists: [ZED] });
    fireEvent.click(screen.getByRole("radio", { name: "Films & TV" }));
    expect(tiles()).toHaveLength(0);
    expect(screen.queryByText(/No artist with that name/)).toBeNull();
  });

  it("refuses the 201st artist with a message", () => {
    // 200 chosen, none of them in the first 20 tiles.
    const chosen = BIG.slice(20, 220).map((a) => a.key);
    const { onChange, toast } = renderPanel({ artists: BIG, chosen });
    expect(chosenLabels()).toHaveLength(200);

    fireEvent.click(box("Artist 0001"));
    expect(toast).toHaveBeenCalledWith(LIMIT_TOAST);
    expect(onChange).not.toHaveBeenCalled();
    expect(box("Artist 0001")).not.toBeChecked();

    // Unticking is always allowed, and then there is room for one more.
    fireEvent.click(screen.getByRole("button", { name: "Remove Artist 0021" }));
    expect(onChange).toHaveBeenLastCalledWith(chosen.filter((k) => k !== "artist-0021"));
    fireEvent.click(box("Artist 0001"));
    expect(onChange).toHaveBeenLastCalledWith([
      ...chosen.filter((k) => k !== "artist-0021"),
      "artist-0001",
    ]);
    expect(box("Artist 0001")).toBeChecked();
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("shows a placeholder and no tiles while the names load", () => {
    const { container } = renderPanel({ artists: null });
    expect(tiles()).toHaveLength(0);
    expect(screen.queryByTestId("artist-search")).toBeNull();
    expect(screen.queryByTestId("artist-chosen")).toBeNull();
    expect(container.querySelector('[class*="_skeleton_"]')).not.toBeNull();
  });

  it("has a search box for every name", () => {
    renderPanel();
    const input = search();
    expect(input).toHaveAttribute("type", "search");
    expect(input).toHaveAttribute("dir", "auto");
    expect(input).toHaveAttribute("placeholder", "Search artists");
    expect(screen.getByRole("searchbox", { name: "Search artists" })).toBe(input);
  });

  it("does not submit the page's form on Enter in the search box", async () => {
    const submit = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
    // As on the page: the form has a submit button, so Enter would submit it.
    renderPanel({
      wrap: (panel) => (
        <form onSubmit={submit}>
          {panel}
          <button type="submit">Create game</button>
        </form>
      ),
    });
    await userEvent.type(search(), "zed{Enter}");
    expect(search()).toHaveValue("zed");
    expect(submit).not.toHaveBeenCalled();
  });

  it("moves the focus to the first new tile after Show more", () => {
    renderPanel();
    fireEvent.click(more()!);
    expect(document.activeElement).toBe(box("Artist 21"));
    fireEvent.click(more()!);
    expect(document.activeElement).toBe(box("Artist 41"));
  });

  it("keeps the focus in the chosen row after a removal, then on the search box", async () => {
    const user = userEvent.setup();
    const chip = (name: string) => screen.getByRole("button", { name: `Remove ${name}` });
    // The row shows the newest first: Artist 03, Artist 02, Artist 01.
    renderPanel({ chosen: ["artist-01", "artist-02", "artist-03"] });

    // A middle chip: the next one takes its place and the focus.
    chip("Artist 02").focus();
    await user.keyboard("{Enter}");
    expect(chosenLabels()).toEqual(["Remove Artist 03", "Remove Artist 01"]);
    expect(document.activeElement).toBe(chip("Artist 01"));

    // The end of the row: the one before it.
    await user.keyboard("{Enter}");
    expect(chosenLabels()).toEqual(["Remove Artist 03"]);
    expect(document.activeElement).toBe(chip("Artist 03"));

    // The last chip: the search box.
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("artist-chosen")).toHaveTextContent(EMPTY_CHOSEN);
    expect(document.activeElement).toBe(search());
  });

  it("moves the focus to the search box only when the last chip goes by the keyboard", async () => {
    const user = userEvent.setup();
    const chip = () => screen.getByRole("button", { name: "Remove Artist 01" });
    renderPanel({ chosen: ["artist-01"] });

    // A tap on the only chip (a pointer click, detail 1): the search box does
    // not take the focus, so a phone does not open its keyboard.
    await user.click(chip());
    expect(screen.getByTestId("artist-chosen")).toHaveTextContent(EMPTY_CHOSEN);
    expect(document.activeElement).not.toBe(search());

    // Enter on it (a click with detail 0): the search box.
    fireEvent.click(box("Artist 01"));
    chip().focus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("artist-chosen")).toHaveTextContent(EMPTY_CHOSEN);
    expect(document.activeElement).toBe(search());
  });

  it("puts dir=auto on every name", () => {
    renderPanel({ chosen: ["nov"] });
    for (const tile of tiles()) {
      expect(tile.querySelector('[dir="auto"]')).not.toBeNull();
    }
    const chip = screen.getByRole("button", { name: "Remove נוב" });
    expect(within(chip).getByText("נוב")).toHaveAttribute("dir", "auto");
  });

  it("moves only colours, opacity and transform, with the site's tokens, and never cuts a name", () => {
    const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
    const own = strip(readFileSync(join(import.meta.dirname, "ArtistPanel.module.css"), "utf8"));
    const site = strip(readFileSync(join(import.meta.dirname, "..", "styles.css"), "utf8"));

    const tokens = [...own.matchAll(/var\((--[\w-]+)\)/g)].map((m) => m[1]);
    expect(tokens.length).toBeGreaterThan(0);
    for (const token of new Set(tokens)) expect(site).toMatch(new RegExp(`${token}:`));

    // No new colour: no hex, rgb or hsl literal.
    expect(own).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    // No keyframe animation; transitions only on colours, opacity and transform.
    expect(own).not.toMatch(/@keyframes|animation\s*:/);
    const allowed = new Set(["background-color", "border-color", "color", "opacity", "transform"]);
    for (const m of own.matchAll(/transition\s*:\s*([^;]+);/g)) {
      for (const part of m[1]!.split(",")) {
        const property = part.trim().split(/\s+/)[0]!;
        expect(allowed).toContain(property);
        expect(part).toMatch(/var\(--dur-(micro|state)\)/);
      }
    }
    // A long name takes more lines; it is never cut.
    expect(own).not.toMatch(/text-overflow|line-clamp/);
  });
});
