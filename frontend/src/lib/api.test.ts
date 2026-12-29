import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetListGenresCacheForTests,
  ApiError,
  awardBonus,
  bulkImportSongs,
  checkSetlist,
  createGame,
  createSong,
  deleteSong,
  endGame,
  getHealth,
  getSong,
  getTeamRejoinToken,
  joinTeam,
  kickTeam,
  getCachedGenres,
  listGenres,
  listSongs,
  loadSongPool,
  rejoinTeam,
  updateSong,
} from "./api";
import { hostCountry } from "./hostCountry";
import type { SongWritePayload } from "./types";
import { rejectOnAbort, removeAbortSignalTimeout } from "../test/oldEngine";

vi.mock("./hostCountry", () => ({ hostCountry: vi.fn(() => null) }));

// listGenres reads genres straight from Supabase (no Render cold start), so we
// mock the supabase client's `from("genres").select(...).order(...)` chain.
// Every other endpoint still goes through fetch (mocked below).
const supabaseMocks = vi.hoisted(() => {
  const order = vi.fn();
  const select = vi.fn(() => ({ order }));
  const from = vi.fn(() => ({ select }));
  const rpc = vi.fn();
  return { order, select, from, rpc };
});
vi.mock("./supabase", () => ({
  supabase: { from: supabaseMocks.from, rpc: supabaseMocks.rpc },
}));

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  supabaseMocks.from.mockClear();
  supabaseMocks.select.mockClear();
  supabaseMocks.order.mockReset();
  supabaseMocks.rpc.mockReset();
  __resetListGenresCacheForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("api - public routes", () => {
  it("getHealth GETs /health without auth headers", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { status: "ok", version: "1.0", supabase: "ok" }),
    );
    const res = await getHealth();
    expect(res.status).toBe("ok");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8000/health");
    expect(init.method).toBe("GET");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Admin-Password"]).toBeUndefined();
    expect(headers["X-Manager-Token"]).toBeUndefined();
  });

  it("listGenres reads genres directly from Supabase (not via fetch/Render)", async () => {
    supabaseMocks.order.mockResolvedValueOnce({
      data: [{ id: "g1", name: "Rock", slug: "rock" }],
      error: null,
    });
    const res = await listGenres();
    expect(res).toHaveLength(1);
    expect(supabaseMocks.from).toHaveBeenCalledWith("genres");
    expect(supabaseMocks.select).toHaveBeenCalledWith("id,name,slug");
    expect(supabaseMocks.order).toHaveBeenCalledWith("name");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // The create page reads this on its first render, so genres Home already
  // fetched appear at once instead of behind a frame of placeholder tiles.
  it("getCachedGenres is null before a fetch and the list after one", async () => {
    expect(getCachedGenres()).toBeNull();
    supabaseMocks.order.mockResolvedValueOnce({
      data: [{ id: "g1", name: "Rock", slug: "rock" }],
      error: null,
    });
    const list = await listGenres();
    expect(getCachedGenres()).toEqual(list);
  });

  it("listGenres memoizes the result so a second call does not hit the network", async () => {
    supabaseMocks.order.mockResolvedValueOnce({
      data: [{ id: "g1", name: "Rock", slug: "rock" }],
      error: null,
    });
    const first = await listGenres();
    const second = await listGenres();
    expect(supabaseMocks.order).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
  });

  it("listGenres dedupes concurrent calls (single in-flight request)", async () => {
    supabaseMocks.order.mockResolvedValueOnce({
      data: [{ id: "g1", name: "Rock", slug: "rock" }],
      error: null,
    });
    const [a, b] = await Promise.all([listGenres(), listGenres()]);
    expect(supabaseMocks.order).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
  });

  it("listGenres surfaces a Supabase error and retries (cache stays empty on error)", async () => {
    supabaseMocks.order.mockResolvedValueOnce({ data: null, error: { message: "network down" } });
    await expect(listGenres()).rejects.toThrow(/network down/);
    supabaseMocks.order.mockResolvedValueOnce({
      data: [{ id: "g1", name: "Rock", slug: "rock" }],
      error: null,
    });
    const res = await listGenres();
    expect(res).toHaveLength(1);
    expect(supabaseMocks.order).toHaveBeenCalledTimes(2);
  });

  it("loadSongPool reads song_pool_counts() from Supabase once per session", async () => {
    const cells = [{ decade: 1980, genre_ids: ["g1"], song_count: 3 }];
    supabaseMocks.rpc.mockResolvedValueOnce({ data: cells, error: null });
    const [a, b] = await Promise.all([loadSongPool(), loadSongPool()]);
    expect(a).toEqual(cells);
    expect(b).toBe(a);
    expect(await loadSongPool()).toBe(a);
    expect(supabaseMocks.rpc).toHaveBeenCalledTimes(1);
    expect(supabaseMocks.rpc).toHaveBeenCalledWith("song_pool_counts");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("loadSongPool resolves null on an error or a throw, and tries again next time", async () => {
    // e.g. PGRST202 before migration 052 is on the database.
    supabaseMocks.rpc.mockResolvedValueOnce({
      data: null,
      error: { message: "Could not find the function", code: "PGRST202" },
    });
    expect(await loadSongPool()).toBeNull();
    supabaseMocks.rpc.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    expect(await loadSongPool()).toBeNull();
    supabaseMocks.rpc.mockResolvedValueOnce({ data: [], error: null });
    expect(await loadSongPool()).toEqual([]);
    expect(supabaseMocks.rpc).toHaveBeenCalledTimes(3);
  });

  it("joinTeam POSTs name to the right URL", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(201, {
        id: "t1",
        game_code: "ABCDEF",
        name: "Alice",
        score: 0,
        joined_at: "2026-05-05T12:00:00Z",
      }),
    );
    const team = await joinTeam("ABCDEF", "Alice");
    expect(team.id).toBe("t1");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8000/games/ABCDEF/teams");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ name: "Alice" });
  });

  it("rejoinTeam POSTs the token to /rejoin without auth headers", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        id: "t1",
        game_code: "ABCDEF",
        name: "Alice",
        score: 37,
        joined_at: "2026-05-05T12:00:00Z",
      }),
    );
    const team = await rejoinTeam("ABCDEF", "33333333-3333-3333-3333-333333333333");
    expect(team.score).toBe(37);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8000/games/ABCDEF/rejoin");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      token: "33333333-3333-3333-3333-333333333333",
    });
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Manager-Token"]).toBeUndefined();
  });

  it("createGame sends the test-run header only when asked", async () => {
    const created = {
      game_code: "ABCDEF",
      status: "waiting",
      selected_genres: [],
      selected_decades: [],
      started_at: "2026-05-05T12:00:00Z",
      expires_at: "2026-05-05T16:00:00Z",
      manager_token: "11111111-1111-1111-1111-111111111111",
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(201, created));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, created));
    await createGame({ selected_genres: ["g1"], selected_decades: [] }, { testRun: true });
    await createGame({ selected_genres: ["g1"], selected_decades: [] });
    const header = (i: number) =>
      ((fetchMock.mock.calls[i] as [string, RequestInit])[1].headers as Record<string, string>)[
        "X-Sound-Clash-Test"
      ];
    expect(header(0)).toBe("1");
    expect(header(1)).toBeUndefined();
  });

  it("createGame sends the host's country in the address, and nothing when it is not known", async () => {
    const paths = () =>
      fetchMock.mock.calls.map(
        (c) => new URL(c[0] as string).pathname + new URL(c[0] as string).search,
      );
    const body = { selected_genres: ["g1"], selected_decades: [] };
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(201, {})));
    await createGame(body);
    vi.mocked(hostCountry).mockReturnValueOnce("DE");
    await createGame(body);
    expect(paths()).toEqual(["/games", "/games?country=DE"]);
    const [, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual(body);
  });

  it("createGame is unauthenticated and returns the manager token", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(201, {
        game_code: "ABCDEF",
        status: "waiting",
        selected_genres: [],
        selected_decades: [],
        started_at: "2026-05-05T12:00:00Z",
        expires_at: "2026-05-05T16:00:00Z",
        manager_token: "11111111-1111-1111-1111-111111111111",
      }),
    );
    const res = await createGame({ selected_genres: ["g1"], selected_decades: [] });
    expect(res.manager_token).toBe("11111111-1111-1111-1111-111111111111");
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Admin-Password"]).toBeUndefined();
    expect(headers["X-Manager-Token"]).toBeUndefined();
  });

  it("createGame sends a {setlist} body unchanged and returns the list's counts", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(201, {
        game_code: "ABCDEF",
        status: "waiting",
        selected_genres: [],
        selected_decades: [],
        started_at: "2026-05-05T12:00:00Z",
        expires_at: "2026-05-05T16:00:00Z",
        manager_token: "11111111-1111-1111-1111-111111111111",
        setlist: { list_songs: 3, same_artist_songs: 1 },
      }),
    );
    const res = await createGame({ setlist: { text: "Queen - A\nFrozen" } });
    expect(res.setlist).toEqual({ list_songs: 3, same_artist_songs: 1 });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8000/games");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ setlist: { text: "Queen - A\nFrozen" } });
  });

  it("createGame sends an {artists} body unchanged", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(201, {
        game_code: "ABCDEF",
        status: "waiting",
        selected_genres: [],
        selected_decades: [],
        started_at: "2026-05-05T12:00:00Z",
        expires_at: "2026-05-05T16:00:00Z",
        manager_token: "11111111-1111-1111-1111-111111111111",
        setlist: null,
      }),
    );
    const res = await createGame({ artists: { names: ["zed band", "נוב"] } });
    expect(res.game_code).toBe("ABCDEF");
    expect(res.setlist).toBeNull();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8000/games");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ artists: { names: ["zed band", "נוב"] } });
  });

  it("checkSetlist POSTs only {text} to /setlists/check, with the create timeout", async () => {
    const answer = {
      lines_total: 2,
      ready: [{ line: "Queen - A", title: "A", artist: "Queen", songs: 1 }],
      not_found: [{ line: "Nobody - B", reason: "not_in_catalog" }],
      list_songs: 1,
      same_artist_songs: 4,
      pool_size: 5,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(200, answer));
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const res = await checkSetlist("Queen - A\nNobody - B");
      expect(res).toEqual(answer);
      expect(timeout).toHaveBeenCalledWith(45000);
    } finally {
      timeout.mockRestore();
    }
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8000/setlists/check");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ text: "Queen - A\nNobody - B" });
    const headers = init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["X-Manager-Token"]).toBeUndefined();
    expect(headers["X-Sound-Clash-Test"]).toBeUndefined();
  });

  it("checkSetlist surfaces a refused list as an ApiError with the server's message", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, {
        error: "setlist_links_only",
        message: "These are links, not song names.",
      }),
    );
    await expect(checkSetlist("https://open.spotify.com/track/a")).rejects.toMatchObject({
      name: "ApiError",
      code: "setlist_links_only",
      message: "These are links, not song names.",
      status: 400,
    });
  });
});

// AbortSignal.timeout is missing before Chrome 103, Safari 16 and Firefox 100.
// The three timed POSTs must still send their request there, and still give up
// after 45 s with the same friendly, retryable error as on newer engines.
describe("api - timed requests on engines without AbortSignal.timeout", () => {
  const TEAM = {
    id: "t1",
    game_code: "ABCDEF",
    name: "Alice",
    score: 0,
    joined_at: "2026-05-05T12:00:00Z",
  };
  const CREATED = {
    game_code: "ABCDEF",
    status: "waiting",
    selected_genres: [],
    selected_decades: [],
    started_at: "2026-05-05T12:00:00Z",
    expires_at: "2026-05-05T16:00:00Z",
    manager_token: "11111111-1111-1111-1111-111111111111",
  };
  const CHECKED = {
    lines_total: 1,
    ready: [],
    not_found: [],
    list_songs: 0,
    same_artist_songs: 0,
    pool_size: 0,
  };
  const CALLS = [
    { name: "joinTeam", run: () => joinTeam("ABCDEF", "Alice"), answer: TEAM },
    {
      name: "createGame",
      run: () => createGame({ selected_genres: ["g1"], selected_decades: [] }),
      answer: CREATED,
    },
    { name: "checkSetlist", run: () => checkSetlist("Queen - A"), answer: CHECKED },
  ];
  // Chrome 98-102 reject the request with the abort reason (a TimeoutError);
  // older engines ignore the reason and reject with an AbortError.
  const TIMEOUT_CASES = CALLS.flatMap((call) => [
    { ...call, engine: "abort reason kept", oldEngine: false },
    { ...call, engine: "AbortError only", oldEngine: true },
  ]);

  let restoreTimeout: () => void = () => undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    restoreTimeout = removeAbortSignalTimeout();
  });

  afterEach(() => {
    restoreTimeout();
    vi.useRealTimers();
  });

  it.each(CALLS)(
    "$name sends its request with a live signal and leaves no timer behind",
    async ({ run, answer }) => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, answer));
      await expect(run()).resolves.toEqual(answer);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.signal?.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(CALLS)("$name clears its timer when the request fails early", async ({ run }) => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(run()).rejects.toThrow("Failed to fetch");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(TIMEOUT_CASES)(
    "$name gives up after 45 s with the friendly timeout error ($engine)",
    async ({ run, oldEngine }) => {
      fetchMock.mockImplementationOnce((_url: string, init: RequestInit) =>
        rejectOnAbort(init.signal, { oldEngine }),
      );
      let outcome: unknown = "pending";
      const settled = run().then(
        () => {
          outcome = "resolved";
        },
        (err: unknown) => {
          outcome = err;
        },
      );
      await vi.advanceTimersByTimeAsync(44_999);
      expect(outcome).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      await settled;
      expect(outcome).toBeInstanceOf(ApiError);
      expect(outcome).toMatchObject({
        code: "timeout",
        status: 0,
        message: "This is taking longer than usual. Please try again.",
      });
    },
  );
});

describe("api - manager-token routes", () => {
  const TOKEN = "22222222-2222-2222-2222-222222222222";

  // selectSong + endRound REST wrappers were removed when migration 022
  // moved the "Next round" flow to direct browser->Postgres RPC; see
  // frontend/src/hooks/useSelectNextSong.ts for the replacement.

  it("awardBonus posts to /bonus with the chosen team", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        team_id: "t9",
        points_awarded: 4,
        team_total_score: 14,
      }),
    );
    const res = await awardBonus("ABCDEF", TOKEN, { team_id: "t9" });
    expect(res.team_total_score).toBe(14);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8000/games/ABCDEF/bonus");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Manager-Token"]).toBe(TOKEN);
    expect(JSON.parse(init.body as string)).toEqual({ team_id: "t9" });
  });

  it("getTeamRejoinToken GETs the rejoin-token endpoint with the manager header", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        team_id: "t1",
        rejoin_token: "44444444-4444-4444-4444-444444444444",
      }),
    );
    const res = await getTeamRejoinToken("ABCDEF", "t1", TOKEN);
    expect(res.rejoin_token).toBe("44444444-4444-4444-4444-444444444444");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8000/games/ABCDEF/teams/t1/rejoin-token");
    expect(init.method).toBe("GET");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Manager-Token"]).toBe(TOKEN);
  });

  it("endGame returns parsed body", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        game_code: "ABCDEF",
        status: "ended",
        ended_at: "2026-05-05T13:00:00Z",
      }),
    );
    const res = await endGame("ABCDEF", TOKEN);
    expect(res.status).toBe("ended");
  });

  it("kickTeam handles 204 No Content with token header", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(kickTeam("ABCDEF", TOKEN, "t1")).resolves.toBeUndefined();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Manager-Token"]).toBe(TOKEN);
  });

  it("maps non-2xx body to ApiError", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(401, {
        error: "unauthorized",
        message: "manager token required",
      }),
    );
    await expect(endGame("ABCDEF", TOKEN)).rejects.toMatchObject({
      code: "unauthorized",
      status: 401,
    });
  });

  it("falls back when error body is missing", async () => {
    fetchMock.mockResolvedValueOnce(new Response("", { status: 500 }));
    await expect(endGame("ABCDEF", TOKEN)).rejects.toBeInstanceOf(ApiError);
  });
});

describe("api - admin-songs routes", () => {
  const PW = "letmein";
  const SONG = {
    id: "11111111-1111-1111-1111-111111111111",
    title: "Song",
    artist: "Artist",
    youtube_id: "abcdefghijk",
    start_time: 0,
    is_soundtrack: false,
    genres: [],
  };
  const PAYLOAD: SongWritePayload = {
    title: "Song",
    artist: "Artist",
    youtube_id: "abcdefghijk",
    start_time: 0,
    release_year: null,
    genre_ids: ["g1"],
  };

  it("listSongs sends the password header and serializes query params", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { items: [SONG], page: 2, per_page: 25, total: 1 }),
    );
    const res = await listSongs({ page: 2, per_page: 25, search: "foo", genre: "rock" }, PW);
    expect(res.total).toBe(1);
    expect(res.items[0]!.id).toBe(SONG.id);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8000/admin/songs?page=2&per_page=25&search=foo&genre=rock");
    expect(init.method).toBe("GET");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Admin-Password"]).toBe(PW);
  });

  it("listSongs omits empty params", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { items: [], page: 1, per_page: 50, total: 0 }),
    );
    await listSongs({}, PW);
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8000/admin/songs");
  });

  it("getSong sends the password header", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, SONG));
    const res = await getSong(SONG.id, PW);
    expect(res.title).toBe("Song");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`http://localhost:8000/admin/songs/${SONG.id}`);
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Admin-Password"]).toBe(PW);
  });

  it("createSong POSTs JSON with the password header", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, SONG));
    await createSong(PAYLOAD, PW);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8000/admin/songs");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Admin-Password"]).toBe(PW);
    expect(headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual(PAYLOAD);
  });

  it("updateSong PUTs JSON with the password header", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, SONG));
    await updateSong(SONG.id, PAYLOAD, PW);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`http://localhost:8000/admin/songs/${SONG.id}`);
    expect(init.method).toBe("PUT");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Admin-Password"]).toBe(PW);
  });

  it("deleteSong handles 204 with the password header", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(deleteSong(SONG.id, PW)).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`http://localhost:8000/admin/songs/${SONG.id}`);
    expect(init.method).toBe("DELETE");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Admin-Password"]).toBe(PW);
  });

  it("bulkImportSongs posts FormData and does not set Content-Type", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { inserted: 2, updated: 1, total: 3 }));
    const file = new File(["title,artist,youtube_id\n"], "songs.csv", { type: "text/csv" });
    const summary = await bulkImportSongs(file, PW);
    expect(summary).toEqual({ inserted: 2, updated: 1, total: 3 });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:8000/admin/songs/bulk-import");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Admin-Password"]).toBe(PW);
    expect(headers["Content-Type"]).toBeUndefined();
    expect(init.body).toBeInstanceOf(FormData);
  });

  it("admin endpoints surface 401 as ApiError", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(401, { error: "unauthorized", message: "admin authentication required" }),
    );
    await expect(listSongs({}, PW)).rejects.toMatchObject({
      code: "unauthorized",
      status: 401,
    });
  });
});
