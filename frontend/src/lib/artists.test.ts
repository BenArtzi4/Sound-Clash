import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtistKind, PickableArtist } from "./types";

// list_pickable_artists is read in pages: rpc(...) returns a builder whose
// range(from, to) resolves the page. artist_pick_status resolves directly.
const supabaseMocks = vi.hoisted(() => ({ rpc: vi.fn(), range: vi.fn() }));
vi.mock("./supabase", () => ({ supabase: { rpc: supabaseMocks.rpc } }));

// tracedRpc passes through to run(); we only check what it is given.
const telemetry = vi.hoisted(() => ({
  tracedRpc: vi.fn((_name: string, _attrs: unknown, run: () => unknown) => run()),
}));
vi.mock("./telemetry", () => telemetry);

import {
  __resetPickableArtistsForTests,
  fetchArtistPickStatus,
  filterArtists,
  loadPickableArtists,
  MAX_ARTISTS,
  RECOMMENDED_ARTISTS,
} from "./artists";

type Page = { data: unknown; error: { message: string; code?: string } | null };

// Made-up rows "Artist 0001", "Artist 0002", ... (no real names).
function generatedRow(n: number) {
  const id = String(n).padStart(4, "0");
  return { artist_key: `artist ${id}`, name: `Artist ${id}`, kind: "en", aliases: [] };
}

function generatedRows(first: number, count: number) {
  return Array.from({ length: count }, (_, i) => generatedRow(first + i));
}

function servePages(...pages: Array<Page | Error>) {
  for (const page of pages) {
    if (page instanceof Error) supabaseMocks.range.mockRejectedValueOnce(page);
    else supabaseMocks.range.mockResolvedValueOnce(page);
  }
}

function ranges() {
  return supabaseMocks.range.mock.calls;
}

function artist(
  name: string,
  kind: ArtistKind = "en",
  aliases: string[] = [],
  key: string = name.toLowerCase(),
): PickableArtist {
  return { key, name, kind, aliases };
}

function names(found: { artist: PickableArtist }[]) {
  return found.map((f) => f.artist.name);
}

beforeEach(() => {
  supabaseMocks.rpc.mockReset();
  supabaseMocks.range.mockReset();
  supabaseMocks.rpc.mockImplementation(() => ({ range: supabaseMocks.range }));
  telemetry.tracedRpc.mockClear();
  __resetPickableArtistsForTests();
});

describe("limits", () => {
  it("recommends 10 artists and allows at most 200", () => {
    expect(RECOMMENDED_ARTISTS).toBe(10);
    expect(MAX_ARTISTS).toBe(200);
  });
});

describe("loadPickableArtists", () => {
  it("maps the database rows to PickableArtist", async () => {
    servePages({
      data: [
        { artist_key: "zed band", name: "Zed Band", kind: "en", aliases: ["the zed band", "zed"] },
        { artist_key: "נוב", name: "נוב", kind: "he", aliases: null },
        { artist_key: "brindle moth: the movie", name: "Brindle Moth: The Movie", kind: "film" },
      ],
      error: null,
    });
    expect(await loadPickableArtists()).toEqual([
      { key: "zed band", name: "Zed Band", kind: "en", aliases: ["the zed band", "zed"] },
      { key: "נוב", name: "נוב", kind: "he", aliases: [] },
      {
        key: "brindle moth: the movie",
        name: "Brindle Moth: The Movie",
        kind: "film",
        aliases: [],
      },
    ]);
    expect(supabaseMocks.rpc).toHaveBeenCalledWith("list_pickable_artists");
    expect(ranges()).toEqual([[0, 999]]);
  });

  it("reads more than 1,000 names in pages, in the server's order", async () => {
    servePages(
      { data: generatedRows(1, 1000), error: null },
      { data: generatedRows(1001, 250), error: null },
    );
    const list = await loadPickableArtists();
    expect(list).toHaveLength(1250);
    expect(list[0]!.name).toBe("Artist 0001");
    expect(list[999]!.name).toBe("Artist 1000");
    expect(list[1000]!.name).toBe("Artist 1001");
    expect(list[1249]!.name).toBe("Artist 1250");
    expect(supabaseMocks.rpc).toHaveBeenCalledTimes(2);
    expect(ranges()).toEqual([
      [0, 999],
      [1000, 1999],
    ]);
  });

  it("asks once more after a page of exactly 1,000 and stops at an empty page", async () => {
    servePages({ data: generatedRows(1, 1000), error: null }, { data: [], error: null });
    expect(await loadPickableArtists()).toHaveLength(1000);
    expect(ranges()).toEqual([
      [0, 999],
      [1000, 1999],
    ]);
  });

  it("stops when a full page adds no new name, even if the range is ignored", async () => {
    // A server that ignores the range sends the same 1,000 rows on every call.
    // The error after a few calls only keeps a broken loop from running forever.
    const samePage = generatedRows(1, 1000);
    supabaseMocks.range.mockImplementation(async () =>
      ranges().length > 5
        ? { data: null, error: { message: "too many pages" } }
        : { data: samePage, error: null },
    );
    const list = await loadPickableArtists();
    expect(list).toHaveLength(1000);
    expect(list[999]!.name).toBe("Artist 1000");
    expect(ranges()).toHaveLength(2);
  });

  it("keeps only the first row of each artist key across pages", async () => {
    servePages(
      { data: generatedRows(1, 1000), error: null },
      { data: [generatedRow(1000), generatedRow(1001)], error: null },
    );
    const list = await loadPickableArtists();
    expect(list).toHaveLength(1001);
    expect(list.map((a) => a.key).filter((k) => k === "artist 1000")).toHaveLength(1);
    expect(list[1000]!.name).toBe("Artist 1001");
  });

  it("rejects when a later page fails, keeps nothing, and starts again at page 1", async () => {
    servePages(
      { data: generatedRows(1, 1000), error: null },
      { data: null, error: { message: "network down" } },
    );
    await expect(loadPickableArtists()).rejects.toThrow();

    servePages({ data: generatedRows(1, 3), error: null });
    expect(await loadPickableArtists()).toHaveLength(3);
    expect(ranges()).toEqual([
      [0, 999],
      [1000, 1999],
      [0, 999],
    ]);
  });

  it("rejects on a throw or an answer that is not a list, and is not kept", async () => {
    servePages(new TypeError("Failed to fetch"));
    await expect(loadPickableArtists()).rejects.toThrow();
    servePages({ data: null, error: null });
    await expect(loadPickableArtists()).rejects.toThrow();
    servePages({ data: { artist_key: "zed" }, error: null });
    await expect(loadPickableArtists()).rejects.toThrow();
    servePages({ data: generatedRows(1, 2), error: null });
    expect(await loadPickableArtists()).toHaveLength(2);
    expect(ranges()).toHaveLength(4);
  });

  it("shares one load between concurrent calls and keeps it for the page", async () => {
    servePages({ data: generatedRows(1, 3), error: null });
    const [a, b] = await Promise.all([loadPickableArtists(), loadPickableArtists()]);
    expect(b).toBe(a);
    expect(await loadPickableArtists()).toBe(a);
    expect(supabaseMocks.rpc).toHaveBeenCalledTimes(1);
    expect(ranges()).toHaveLength(1);
  });
});

describe("fetchArtistPickStatus", () => {
  it("sends the keys and maps the row", async () => {
    supabaseMocks.rpc.mockResolvedValueOnce({
      data: [{ ready: true, level: 6, levels: 6, min_artists: 3 }],
      error: null,
    });
    expect(await fetchArtistPickStatus(["zed band", "נוב"])).toEqual({
      ready: true,
      level: 6,
      levels: 6,
      minArtists: 3,
    });
    expect(supabaseMocks.rpc).toHaveBeenCalledWith("artist_pick_status", {
      p_keys: ["zed band", "נוב"],
    });
  });

  it("is traced by the rpc name only, with no keys or numbers", async () => {
    supabaseMocks.rpc.mockResolvedValueOnce({
      data: [{ ready: false, level: 0, levels: 6, min_artists: 3 }],
      error: null,
    });
    await fetchArtistPickStatus(["zed band"]);
    expect(telemetry.tracedRpc).toHaveBeenCalledTimes(1);
    expect(telemetry.tracedRpc).toHaveBeenCalledWith(
      "artist_pick_status",
      {},
      expect.any(Function),
    );
  });

  it("throws on an error, no row, or a row of the wrong shape", async () => {
    supabaseMocks.rpc.mockResolvedValueOnce({
      data: null,
      error: { message: "too_many_artists", code: "22023" },
    });
    await expect(fetchArtistPickStatus(["zed band"])).rejects.toThrow(/too_many_artists/);
    supabaseMocks.rpc.mockResolvedValueOnce({ data: [], error: null });
    await expect(fetchArtistPickStatus(["zed band"])).rejects.toThrow();
    supabaseMocks.rpc.mockResolvedValueOnce({ data: null, error: null });
    await expect(fetchArtistPickStatus(["zed band"])).rejects.toThrow();
    supabaseMocks.rpc.mockResolvedValueOnce({
      data: [{ ready: "yes", level: 1, levels: 6, min_artists: 3 }],
      error: null,
    });
    await expect(fetchArtistPickStatus(["zed band"])).rejects.toThrow();
    supabaseMocks.rpc.mockResolvedValueOnce({
      data: [{ ready: false, level: 1, levels: 6 }],
      error: null,
    });
    await expect(fetchArtistPickStatus(["zed band"])).rejects.toThrow();
  });
});

describe("filterArtists", () => {
  const LIST: PickableArtist[] = [
    artist("Zedquorble Mountain"),
    artist("נוב", "he", ["nob", "nov band"]),
    artist("Zed"),
    artist("Nia Quillfeather"),
    artist("Brindle Moth: The Movie", "film"),
    artist("Salt"),
    artist("Lamp"),
    artist("Zed Band", "en", ["the zed band"]),
    artist("Salt Lamp"),
    artist("זד", "he"),
  ];

  it("finds an artist by a part of the name, in any letter case", () => {
    expect(filterArtists(LIST, "QUILL", "all")).toEqual([{ artist: LIST[3], viaAlias: null }]);
    expect(names(filterArtists(LIST, "  zed   BAND ", "all"))).toContain("Zed Band");
  });

  it("finds a Hebrew artist by a Latin alias and says which alias", () => {
    expect(filterArtists(LIST, "NOV  b", "all")).toEqual([
      { artist: LIST[1], viaAlias: "nov band" },
    ]);
    // The first alias that holds the text, in the row's alias order.
    expect(filterArtists(LIST, "no", "all")).toEqual([{ artist: LIST[1], viaAlias: "nob" }]);
  });

  it("says no alias when the name itself holds the text", () => {
    expect(filterArtists(LIST, "zed band", "all")).toContainEqual({
      artist: LIST[7],
      viaAlias: null,
    });
  });

  it("filters by kind and keeps the order of the list", () => {
    expect(names(filterArtists(LIST, "", "he"))).toEqual(["נוב", "זד"]);
    expect(names(filterArtists(LIST, "   ", "film"))).toEqual(["Brindle Moth: The Movie"]);
    expect(filterArtists(LIST, "", "all")).toEqual(
      LIST.map((a) => ({ artist: a, viaAlias: null })),
    );
    expect(names(filterArtists(LIST, "", "en"))).toEqual([
      "Zedquorble Mountain",
      "Zed",
      "Nia Quillfeather",
      "Salt",
      "Lamp",
      "Zed Band",
      "Salt Lamp",
    ]);
  });

  it("searches every name whatever kind is chosen", () => {
    expect(names(filterArtists(LIST, "zed", "film"))).toEqual([
      "Zedquorble Mountain",
      "Zed",
      "Zed Band",
    ]);
  });

  it("finds each whole name in a query of several words", () => {
    expect(filterArtists(LIST, "zed ונוב", "all")).toEqual([
      { artist: LIST[1], viaAlias: null },
      { artist: LIST[2], viaAlias: null },
    ]);
    // Salt and Lamp by the word rule; Salt Lamp by the loose rule ("and" is
    // left out, so "salt and lamp" reads "saltlamp").
    expect(names(filterArtists(LIST, "salt and lamp", "all"))).toEqual([
      "Salt",
      "Lamp",
      "Salt Lamp",
    ]);
  });

  it("reads a comma as a space between whole names", () => {
    expect(names(filterArtists(LIST, "zed, נוב", "all"))).toEqual(["נוב", "Zed"]);
    expect(names(filterArtists(LIST, "zed,נוב", "all"))).toEqual(["נוב", "Zed"]);
  });

  it("keeps the plain rule for a query of one word", () => {
    expect(filterArtists(LIST, "ונוב", "all")).toEqual([]);
    expect(names(filterArtists(LIST, "zed", "all"))).toEqual([
      "Zedquorble Mountain",
      "Zed",
      "Zed Band",
    ]);
  });

  it("lists each row once, in the list's order", () => {
    // "Zed Band" matches by its name and by the word rule; "Zed" by the word rule.
    expect(names(filterArtists(LIST, "zed band", "all"))).toEqual(["Zed", "Zed Band"]);
  });

  it("needs a whole name's words in one run", () => {
    expect(names(filterArtists(LIST, "zed lamp salt", "all"))).toEqual(["Zed", "Salt", "Lamp"]);
  });

  it("allows one leading ו only, and no alias in the word rule", () => {
    expect(names(filterArtists(LIST, "zed וונוב", "all"))).toEqual(["Zed"]);
    expect(names(filterArtists(LIST, "salt nob", "all"))).toEqual(["Salt"]);
  });

  it("reads the Hebrew marks ״ and ׳ as quote marks on both sides", () => {
    const list = [artist("זד״ק", "he"), artist('נ"ב', "he"), artist("ג׳וב", "he", ["ג'ובי"])];
    expect(names(filterArtists(list, 'זד"ק', "all"))).toEqual(["זד״ק"]);
    expect(names(filterArtists(list, "נ״ב", "all"))).toEqual(['נ"ב']);
    expect(names(filterArtists(list, "ג'וב", "all"))).toEqual(["ג׳וב"]);
    expect(filterArtists(list, "ג׳ובי", "all")).toEqual([{ artist: list[2], viaAlias: "ג'ובי" }]);
  });
});

// The loose rule: the same letters and digits, whatever the punctuation, the
// spaces and an "and" or "&" between them. Made-up names only.
describe("filterArtists, however the punctuation is typed", () => {
  const LOOSE: PickableArtist[] = [
    artist("Zed's Band"),
    artist("Salt, Lamp & Co"),
    artist("Kettle-9", "en", ["kettle 9 orchestra"]),
    artist("T.O.B."),
    artist("Nia + the Lamps"),
    artist("נוב", "he", ["n.o.v. band"]),
  ];

  it("finds a name typed without its punctuation", () => {
    expect(filterArtists(LOOSE, "zeds band", "all")).toEqual([
      { artist: LOOSE[0], viaAlias: null },
    ]);
    expect(names(filterArtists(LOOSE, "kettle 9", "all"))).toEqual(["Kettle-9"]);
    expect(names(filterArtists(LOOSE, "tob", "all"))).toEqual(["T.O.B."]);
  });

  it("reads an & or an and between the words as nothing", () => {
    for (const typed of ["salt lamp co", "salt lamp and co", "salt lamp"]) {
      expect(filterArtists(LOOSE, typed, "all")).toEqual([{ artist: LOOSE[1], viaAlias: null }]);
    }
    expect(names(filterArtists(LOOSE, "nia and the lamps", "all"))).toEqual(["Nia + the Lamps"]);
  });

  it("finds an alias typed without its punctuation and says which alias", () => {
    expect(filterArtists(LOOSE, "nov band", "all")).toEqual([
      { artist: LOOSE[5], viaAlias: "n.o.v. band" },
    ]);
  });

  it("lets a loose match of the name win over a plain match of an alias", () => {
    // "kettle 9 orchestra" holds "kettle 9" as typed, but the name comes first.
    expect(filterArtists(LOOSE, "kettle 9", "all")).toEqual([{ artist: LOOSE[2], viaAlias: null }]);
  });

  it("finds Hebrew names without their marks", () => {
    const list = [artist("זד״ק", "he"), artist('נ"ב', "he")];
    expect(names(filterArtists(list, "זדק", "all"))).toEqual(["זד״ק"]);
    expect(names(filterArtists(list, "נב", "all"))).toEqual(['נ"ב']);
  });

  it("keeps the list's order across the rules", () => {
    // Salt, Lamp & Co by the loose rule, Lamp Co by the plain one.
    const list = [...LOOSE, artist("Lamp Co")];
    expect(names(filterArtists(list, "lamp co", "all"))).toEqual(["Salt, Lamp & Co", "Lamp Co"]);
  });

  it("finds nothing new for an & or an and alone", () => {
    // Only what the plain rule finds: the names and aliases that hold the text.
    expect(names(filterArtists(LOOSE, "&", "all"))).toEqual(["Salt, Lamp & Co"]);
    expect(names(filterArtists(LOOSE, " and ", "all"))).toEqual(["Zed's Band", "נוב"]);
    expect(filterArtists(LOOSE, "and &", "all")).toEqual([]);
  });

  it("uses the plain rule only when the loose text is shorter than 2 characters", () => {
    // "z'" reads "z" loosely, which would find Zed's Band.
    expect(filterArtists(LOOSE, "z'", "all")).toEqual([]);
    expect(filterArtists(LOOSE, "-", "all")).toEqual([{ artist: LOOSE[2], viaAlias: null }]);
  });
});
