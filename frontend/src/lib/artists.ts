// The data behind the create page's Pick artists tab (migration 062,
// docs/api-contracts.md sections 3.5 and 3.6): the names the host can tick,
// the ready status of a choice, and the search over the names. Both RPCs are
// read direct from Supabase like the genres and the song pool (lib/api.ts), so
// no Render cold start is in the way.
//
// Nothing here holds a song count. The list has names, kinds and other
// spellings; the status has ready and a coarse level. POST /games checks the
// choice again on the server, so a stale list or status is safe.

import { supabase } from "./supabase";
import { throwOnRpcError } from "./rpcError";
import { tracedRpc } from "./telemetry";
import type { ArtistKind, ArtistPickStatus, PickableArtist } from "./types";

/** The advice in the bottom bar ("We recommend 10 or more."). Not a rule. */
export const RECOMMENDED_ARTISTS = 10;
/** The most artists one game takes (and one artist_pick_status call). */
export const MAX_ARTISTS = 200;

// PostgREST cuts a set-returning RPC at db-max-rows (1,000 on the hosted
// project) without saying so, so the list is read in pages of that size until
// a page comes back shorter.
const PAGE_SIZE = 1000;

interface PickableArtistRow {
  artist_key: string;
  name: string;
  kind: ArtistKind;
  aliases?: string[] | null;
}

interface ArtistPickStatusRow {
  ready: boolean;
  level: number;
  levels: number;
  min_artists: number;
}

// Kept in memory for the life of the page, with one load shared by callers
// that ask at the same time (the same pattern as loadSongPool). No browser
// storage. A failed load is not kept, so the next call starts again at page 1.
let cachedArtists: PickableArtist[] | null = null;
let inflightArtists: Promise<PickableArtist[]> | null = null;

/** Every artist the host can tick, in the server's order. Rejects on failure. */
export function loadPickableArtists(): Promise<PickableArtist[]> {
  if (cachedArtists) return Promise.resolve(cachedArtists);
  if (inflightArtists) return inflightArtists;
  inflightArtists = (async () => {
    try {
      cachedArtists = await readEveryPage();
      return cachedArtists;
    } finally {
      inflightArtists = null;
    }
  })();
  return inflightArtists;
}

async function readEveryPage(): Promise<PickableArtist[]> {
  const list: PickableArtist[] = [];
  const seen = new Set<string>();
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .rpc("list_pickable_artists")
      .range(from, from + PAGE_SIZE - 1);
    throwOnRpcError(error);
    if (!Array.isArray(data)) throw new Error("list_pickable_artists did not answer a list");
    const before = list.length;
    for (const row of data as PickableArtistRow[]) {
      // The server's order is total, so pages do not overlap. This only
      // guards against a catalog that changed between two page reads.
      if (seen.has(row.artist_key)) continue;
      seen.add(row.artist_key);
      list.push({
        key: row.artist_key,
        name: row.name,
        kind: row.kind,
        aliases: Array.isArray(row.aliases) ? row.aliases : [],
      });
    }
    if (data.length < PAGE_SIZE) return list;
    // A full page with no new name means the range is not honoured (the same
    // rows again): stop with what we have instead of asking forever. A short
    // list is safe, because POST /games checks the choice on the server.
    if (list.length === before) return list;
  }
}

// Test-only: forget the list so each test loads it again.
export function __resetPickableArtistsForTests(): void {
  cachedArtists = null;
  inflightArtists = null;
}

/**
 * Whether these keys make a game. Throws on an error or an answer of the wrong
 * shape (useArtistPickStatus shows that as failed).
 */
export async function fetchArtistPickStatus(keys: readonly string[]): Promise<ArtistPickStatus> {
  // Traced by its name only: no key and no number goes into the span.
  const { data, error } = await tracedRpc("artist_pick_status", {}, () =>
    supabase.rpc("artist_pick_status", { p_keys: [...keys] }),
  );
  throwOnRpcError(error);
  const row: unknown = Array.isArray(data) ? data[0] : undefined;
  if (!isStatusRow(row)) throw new Error("artist_pick_status did not answer a status");
  return { ready: row.ready, level: row.level, levels: row.levels, minArtists: row.min_artists };
}

function isStatusRow(row: unknown): row is ArtistPickStatusRow {
  if (typeof row !== "object" || row === null) return false;
  const r = row as Record<string, unknown>;
  return (
    typeof r.ready === "boolean" &&
    Number.isInteger(r.level) &&
    Number.isInteger(r.levels) &&
    Number.isInteger(r.min_artists)
  );
}

export interface ArtistMatch {
  artist: PickableArtist;
  /** The alias (as stored) that holds the typed text; null for a match by name. */
  viaAlias: string | null;
}

// The same reading for the typed text and the names: the Hebrew marks
// gershayim (U+05F4) and geresh (U+05F3) as the " and ' most keyboards type,
// one space between words, no space at the ends, lower case.
function normalise(text: string): string {
  return text.replace(/״/g, '"').replace(/׳/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
}

// The loose reading of a normalised text: without the words "and" and "&",
// then only its letters and digits, in any script (spaces go too). "Salt,
// Lamp & Co" and "salt lamp and co" both read "saltlampco".
function loose(normalised: string): string {
  return normalised
    .split(" ")
    .filter((word) => word !== "and" && word !== "&")
    .join(" ")
    .replace(/[^\p{L}\p{N}]/gu, "");
}

// A loose text shorter than this finds nothing by the loose rule (an "and"
// alone reads as nothing, which every name would hold).
const LOOSE_MIN = 2;

// The words of a normalised text for the whole-name rule, where a comma is a
// space too ("zed, נוב" is the words zed and נוב).
function wordsOf(normalised: string): string[] {
  return normalised
    .replace(/,/g, " ")
    .split(" ")
    .filter((word) => word !== "");
}

// U+05D5, the Hebrew "and", written onto the front of the next word.
const VAV = "ו";

// True when the name's words are one run of the typed words. The run's first
// word may carry one leading ו that the name's first word does not have.
function standsIn(nameWords: readonly string[], typedWords: readonly string[]): boolean {
  const size = nameWords.length;
  if (size === 0) return false;
  const first = nameWords[0]!;
  for (let start = 0; start + size <= typedWords.length; start++) {
    const typedFirst = typedWords[start];
    if (typedFirst !== first && typedFirst !== VAV + first) continue;
    let run = true;
    for (let i = 1; i < size && run; i++) run = typedWords[start + i] === nameWords[i];
    if (run) return true;
  }
  return false;
}

/**
 * The artists to show for the search box and the kind chip, in the list's
 * order. An empty search shows the chosen kind ("all" = every artist). A search
 * looks in every name whatever the chip. A row matches, in this order:
 *   1. when its name holds the text;
 *   2. when its name holds the text loosely: the same letters and digits,
 *      whatever the punctuation and spaces and an "and" or "&" ("zeds band"
 *      finds Zed's Band, "salt lamp and co" finds Salt, Lamp & Co);
 *   3. when one of its aliases holds the text (viaAlias = the first such alias);
 *   4. when one of its aliases holds it loosely (viaAlias = the first such);
 *   5. when the text has two or more words, when its whole name is a run of
 *      those words ("zed ונוב" finds Zed and נוב); aliases do not take part.
 * The loose rules (2 and 4) need 2 or more letters or digits in the text.
 */
export function filterArtists(
  list: readonly PickableArtist[],
  query: string,
  kind: ArtistKind | "all",
): ArtistMatch[] {
  const typed = normalise(query);
  if (typed === "") {
    return list
      .filter((artist) => kind === "all" || artist.kind === kind)
      .map((artist) => ({ artist, viaAlias: null }));
  }
  const typedWords = wordsOf(typed);
  const byWords = typedWords.length >= 2;
  const typedLoose = loose(typed);
  const byLoose = typedLoose.length >= LOOSE_MIN;
  const holdsLoosely = (normalised: string) => byLoose && loose(normalised).includes(typedLoose);
  const found: ArtistMatch[] = [];
  for (const artist of list) {
    const name = normalise(artist.name);
    if (name.includes(typed) || holdsLoosely(name)) {
      found.push({ artist, viaAlias: null });
      continue;
    }
    const alias =
      artist.aliases.find((spelling) => normalise(spelling).includes(typed)) ??
      (byLoose ? artist.aliases.find((spelling) => holdsLoosely(normalise(spelling))) : undefined);
    if (alias !== undefined) {
      found.push({ artist, viaAlias: alias });
      continue;
    }
    if (byWords && standsIn(wordsOf(name), typedWords)) found.push({ artist, viaAlias: null });
  }
  return found;
}
