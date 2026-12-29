import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/funnel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/funnel")>()),
  trackSetlistGameCreated: vi.fn(),
  trackArtistGameCreated: vi.fn(),
}));

// Pick artists' two reads (migration 062); the search and the limits are real.
vi.mock("../lib/artists", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/artists")>()),
  loadPickableArtists: vi.fn(),
  fetchArtistPickStatus: vi.fn(),
}));

vi.mock("../lib/preloadError", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/preloadError")>();
  return { ...actual, prefetchQuietly: vi.fn(actual.prefetchQuietly) };
});

vi.mock("../lib/hostCountry", () => ({ loadHostCountry: vi.fn(() => Promise.resolve(null)) }));
vi.mock("../lib/api", () => ({
  ApiError: class ApiError extends Error {
    code: string;
    status: number;
    details: unknown;
    constructor(code: string, message: string, status: number) {
      super(message);
      this.code = code;
      this.status = status;
      this.details = undefined;
    }
  },
  listGenres: vi.fn(),
  getCachedGenres: vi.fn(() => null),
  createGame: vi.fn(),
  checkSetlist: vi.fn(),
  getHealth: vi.fn(() => Promise.resolve({ status: "ok", version: "test", supabase: "ok" })),
  // song_pool_counts() (mig 052). Default: not available, as on a database
  // without the migration; the count tests below give it cells.
  loadSongPool: vi.fn(() => Promise.resolve(null)),
}));

import {
  ApiError,
  checkSetlist,
  createGame,
  getCachedGenres,
  getHealth,
  listGenres,
  loadSongPool,
} from "../lib/api";
import { ToastProvider } from "../context/ToastContext";
import { fetchArtistPickStatus, loadPickableArtists } from "../lib/artists";
import { trackArtistGameCreated, trackSetlistGameCreated } from "../lib/funnel";
import { loadHostCountry } from "../lib/hostCountry";
import { getManagerToken } from "../lib/managerToken";
import { prefetchQuietly } from "../lib/preloadError";
import type {
  ArtistPickStatus,
  CreateGameResponse,
  PickableArtist,
  SetlistCheckResponse,
} from "../lib/types";
import { FIRE_TV_AGENT, setUserAgent } from "../test/userAgent";
import { ManagerCreateGamePage } from "./ManagerCreateGamePage";

beforeEach(() => {
  window.localStorage.clear();
  vi.mocked(listGenres).mockReset();
  vi.mocked(createGame).mockReset();
  vi.mocked(checkSetlist).mockReset();
  vi.mocked(trackSetlistGameCreated).mockClear();
  vi.mocked(trackArtistGameCreated).mockClear();
  vi.mocked(getHealth).mockClear();
  vi.mocked(loadSongPool).mockReset();
  vi.mocked(loadSongPool).mockResolvedValue(null);
  vi.mocked(loadPickableArtists).mockReset();
  vi.mocked(fetchArtistPickStatus).mockReset();
});

afterEach(() => {
  window.localStorage.clear();
});

// The address bar, so a test can see where a tab change or a redirect went.
function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="location">{pathname + search}</output>;
}

function renderPage(entry = "/manager/create") {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <ToastProvider>
        <Routes>
          <Route path="/" element={<div>home page</div>} />
          <Route path="/manager/create/:source?" element={<ManagerCreateGamePage />} />
          <Route path="/manager/game/:gameCode" element={<div>game console</div>} />
        </Routes>
        <Where />
      </ToastProvider>
    </MemoryRouter>,
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("ManagerCreateGamePage", () => {
  it("shows the small wordmark above the heading", async () => {
    vi.mocked(listGenres).mockResolvedValueOnce([]);
    renderPage();
    await waitFor(() => screen.getByRole("heading", { level: 1, name: /host a game/i }));
    expect(screen.getByText("Sound Clash")).toBeInTheDocument();
  });

  // YouTube API Services Developer Policies III.A.2: the host agrees to the
  // privacy policy before creating a game.
  it("says creating a game means agreeing to the Terms and the Privacy policy", async () => {
    vi.mocked(listGenres).mockResolvedValueOnce([]);
    renderPage();
    const note = await screen.findByTestId("agree-note");
    expect(note).toHaveTextContent(
      "By creating a game you agree to the Terms and the Privacy policy.",
    );
    // In the (sticky) action bar with Create game, so it is on screen with it.
    expect(note.parentElement).toContainElement(
      screen.getByRole("button", { name: /create game/i }),
    );
  });

  it("shows no TV browser notice on a phone or computer", async () => {
    vi.mocked(listGenres).mockResolvedValueOnce([]);
    renderPage();
    await screen.findByTestId("agree-note");
    expect(screen.queryByTestId("tv-notice")).toBeNull();
  });

  it("shows the TV browser notice right above Cancel and Create on a TV browser", async () => {
    const restoreAgent = setUserAgent(FIRE_TV_AGENT);
    try {
      vi.mocked(listGenres).mockResolvedValueOnce([]);
      renderPage();
      const notice = await screen.findByTestId("tv-notice");
      expect(notice).toHaveTextContent(/host from your phone or laptop/);
      // Not in the sticky bar (it must not cover a phone-size screen), but
      // the element right before it, so it sits next to Create game.
      const create = screen.getByRole("button", { name: /create game/i });
      expect(notice).not.toContainElement(create);
      expect(notice.nextElementSibling).toContainElement(create);
    } finally {
      restoreAgent();
    }
  });

  it("loads genres and disables submit until at least one is selected", async () => {
    vi.mocked(listGenres).mockResolvedValueOnce([
      { id: "g1", name: "Rock", slug: "rock" },
      { id: "g2", name: "Pop", slug: "pop" },
    ]);
    renderPage();
    await waitFor(() => screen.getByText("Rock"));
    const submit = screen.getByRole("button", { name: /create game/i });
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/rock/i));
    expect(submit).toBeEnabled();
  });

  it("scrolls a keyboard-focused genre clear of the sticky actions", async () => {
    vi.mocked(listGenres).mockResolvedValueOnce([{ id: "g1", name: "Rock", slug: "rock" }]);
    renderPage();
    const rock = await screen.findByRole("checkbox", { name: "Rock" });
    const actions = screen.getByRole("button", { name: "Create game" }).parentElement!;
    actions.style.position = "sticky";
    const matches = rock.matches.bind(rock);
    vi.spyOn(rock, "matches").mockImplementation(
      (selector) => selector === ":focus-visible" || matches(selector),
    );
    const rockBounds = vi.spyOn(rock, "getBoundingClientRect");
    rockBounds.mockReturnValue(new window.DOMRect(16, 377, 156, 56));
    vi.spyOn(actions, "getBoundingClientRect").mockReturnValue(
      new window.DOMRect(16, 404, 343, 144),
    );
    const scroll = vi.spyOn(window, "scrollBy").mockImplementation(() => {});
    try {
      rock.focus();
      expect(rock).toHaveFocus();
      expect(scroll).toHaveBeenCalledWith({ top: 33, behavior: "instant" });

      scroll.mockClear();
      rockBounds.mockReturnValue(new window.DOMRect(16, 344, 156, 56));
      fireEvent.focusIn(rock);
      expect(scroll).not.toHaveBeenCalled();
    } finally {
      scroll.mockRestore();
    }
  });

  it("marks the game as a test run when the page was opened with ?test=1", async () => {
    vi.mocked(listGenres).mockResolvedValueOnce([{ id: "g1", name: "Rock", slug: "rock" }]);
    vi.mocked(createGame).mockResolvedValueOnce({
      game_code: "TTTTTT",
      status: "waiting",
      selected_genres: ["g1"],
      selected_decades: [],
      started_at: "2026-05-05T12:00:00Z",
      expires_at: "2026-05-05T16:00:00Z",
      manager_token: "test-token",
    });
    renderPage("/manager/create?test=1");
    await waitFor(() => screen.getByText("Rock"));
    fireEvent.click(screen.getByLabelText(/rock/i));
    fireEvent.click(screen.getByRole("button", { name: /create game/i }));
    await waitFor(() => expect(createGame).toHaveBeenCalled());
    expect(vi.mocked(createGame).mock.calls[0]?.[1]).toEqual({ testRun: true });
  });

  it("reads the host's country when it opens, so Create has it", async () => {
    vi.mocked(listGenres).mockResolvedValueOnce([]);
    vi.mocked(loadHostCountry).mockClear();
    renderPage();
    await waitFor(() => expect(loadHostCountry).toHaveBeenCalledTimes(1));
  });

  it("creates the game, stores the manager token, and navigates", async () => {
    vi.mocked(listGenres).mockResolvedValueOnce([{ id: "g1", name: "Rock", slug: "rock" }]);
    vi.mocked(createGame).mockResolvedValueOnce({
      game_code: "ZZZZZZ",
      status: "waiting",
      selected_genres: ["g1"],
      selected_decades: [],
      started_at: "2026-05-05T12:00:00Z",
      expires_at: "2026-05-05T16:00:00Z",
      manager_token: "abc-token-123",
    });
    renderPage();
    await waitFor(() => screen.getByText("Rock"));
    fireEvent.click(screen.getByLabelText(/rock/i));
    fireEvent.click(screen.getByRole("button", { name: /create game/i }));
    // The navigation now awaits the destination chunk's import (the route
    // transition must not animate to the Suspense fallback). Under vitest that
    // is a real module-graph evaluation, which exceeds waitFor's 1 s default on
    // a loaded worker even though the page prefetches it on mount.
    await waitFor(() => expect(screen.getByText("game console")).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(createGame).toHaveBeenCalledWith(
      { selected_genres: ["g1"], selected_decades: [] },
      { testRun: false },
    );
    expect(getManagerToken("ZZZZZZ")).toBe("abc-token-123");
  });

  it("sends selected decades in the create payload; a decade alone needs a genre", async () => {
    vi.mocked(listGenres).mockResolvedValueOnce([{ id: "g1", name: "Rock", slug: "rock" }]);
    vi.mocked(createGame).mockResolvedValueOnce({
      game_code: "ZZZZZZ",
      status: "waiting",
      selected_genres: ["g1"],
      selected_decades: [1980],
      started_at: "2026-05-05T12:00:00Z",
      expires_at: "2026-05-05T16:00:00Z",
      manager_token: "abc-token-123",
    });
    renderPage();
    await waitFor(() => screen.getByText("Rock"));
    const submit = screen.getByRole("button", { name: /create game/i });

    // Decades are optional: picking one without a genre keeps submit disabled.
    fireEvent.click(screen.getByLabelText(/80s/i));
    expect(submit).toBeDisabled();

    fireEvent.click(screen.getByLabelText(/rock/i));
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    await waitFor(() => expect(createGame).toHaveBeenCalled());
    expect(createGame).toHaveBeenCalledWith(
      { selected_genres: ["g1"], selected_decades: [1980] },
      { testRun: false },
    );
  });

  // Regression for the decade-pill tap flash fix (Task 3): the toggle logic
  // itself is correct — the flash was purely a CSS sticky-hover artifact — so
  // these lock the on/off/on state machine and the decade↔genre independence
  // that the CSS change must not disturb. The CSS isn't unit-testable in jsdom.
  it("toggles a decade on/off/on cleanly", async () => {
    vi.mocked(listGenres).mockResolvedValueOnce([{ id: "g1", name: "Rock", slug: "rock" }]);
    renderPage();
    await waitFor(() => screen.getByText("Rock"));

    const eighties = screen.getByLabelText(/^80s$/i);
    expect(eighties).not.toBeChecked();
    fireEvent.click(eighties);
    expect(eighties).toBeChecked();
    fireEvent.click(eighties);
    expect(eighties).not.toBeChecked();
    fireEvent.click(eighties);
    expect(eighties).toBeChecked();
  });

  it("keeps decade and genre selection independent", async () => {
    vi.mocked(listGenres).mockResolvedValueOnce([
      { id: "g1", name: "Rock", slug: "rock" },
      { id: "g2", name: "Pop", slug: "pop" },
    ]);
    renderPage();
    await waitFor(() => screen.getByText("Rock"));

    const rock = screen.getByLabelText(/rock/i);
    const eighties = screen.getByLabelText(/^80s$/i);
    fireEvent.click(rock);
    fireEvent.click(eighties);
    expect(rock).toBeChecked();
    expect(eighties).toBeChecked();

    // Toggling the decade off leaves the genre selected, and vice-versa.
    fireEvent.click(eighties);
    expect(eighties).not.toBeChecked();
    expect(rock).toBeChecked();

    fireEvent.click(rock);
    expect(rock).not.toBeChecked();

    // Re-selecting the decade doesn't resurrect the genre — no cross-talk.
    fireEvent.click(eighties);
    expect(eighties).toBeChecked();
    expect(rock).not.toBeChecked();
    expect(screen.getByLabelText(/^pop$/i)).not.toBeChecked();
  });

  it("shows the error message when createGame fails", async () => {
    vi.mocked(listGenres).mockResolvedValueOnce([{ id: "g1", name: "Rock", slug: "rock" }]);
    vi.mocked(createGame).mockRejectedValueOnce(new Error("boom"));
    renderPage();
    await waitFor(() => screen.getByText("Rock"));
    fireEvent.click(screen.getByLabelText(/rock/i));
    fireEvent.click(screen.getByRole("button", { name: /create game/i }));
    await waitFor(() => expect(screen.getByText(/boom/i)).toBeInTheDocument());
  });

  describe("presets (X-Presets)", () => {
    const CATALOG = [
      { id: "g-rock", name: "Rock", slug: "rock" },
      { id: "g-pop", name: "Pop", slug: "pop" },
      { id: "g-ipop", name: "Israeli Pop", slug: "israeli-pop" },
      { id: "g-st", name: "Soundtracks", slug: "soundtracks" },
    ];

    it("one-tap preset selects its genres and decades and enables submit", async () => {
      vi.mocked(listGenres).mockResolvedValueOnce(CATALOG);
      vi.mocked(createGame).mockResolvedValueOnce({
        game_code: "ZZZZZZ",
        status: "waiting",
        selected_genres: ["g-ipop", "g-pop"],
        selected_decades: [2010, 2020],
        started_at: "2026-05-05T12:00:00Z",
        expires_at: "2026-05-05T16:00:00Z",
        manager_token: "abc-token-123",
      });
      renderPage();
      await waitFor(() => screen.getByText("Rock"));

      const submit = screen.getByRole("button", { name: /create game/i });
      expect(submit).toBeDisabled();

      // Hot Now = mizrahit + israeli-pop + pop + hip-hop + israeli-rap + israeli-rock-pop,
      // scoped to 2010s + 2020s. Against this 4-genre catalog it resolves to the
      // two present slugs (pop + israeli-pop); the rest are silently skipped.
      fireEvent.click(screen.getByRole("button", { name: /hot now/i }));

      // Pop + Israeli Pop on, Rock + Soundtracks off; 2010s + 2020s decades on.
      expect(screen.getByLabelText(/^pop$/i)).toBeChecked();
      expect(screen.getByLabelText(/israeli pop/i)).toBeChecked();
      expect(screen.getByLabelText(/rock/i)).not.toBeChecked();
      expect(screen.getByLabelText(/^2010s$/i)).toBeChecked();
      expect(screen.getByLabelText(/^2020s$/i)).toBeChecked();
      expect(submit).toBeEnabled();

      fireEvent.click(submit);
      await waitFor(() => expect(createGame).toHaveBeenCalled());
      expect(createGame).toHaveBeenCalledWith(
        { selected_genres: ["g-ipop", "g-pop"], selected_decades: [2010, 2020] },
        { testRun: false },
      );
    });

    it("the Everything preset selects every loaded genre and no decade", async () => {
      vi.mocked(listGenres).mockResolvedValueOnce(CATALOG);
      renderPage();
      await waitFor(() => screen.getByText("Rock"));

      fireEvent.click(screen.getByRole("button", { name: /^everything$/i }));

      for (const g of CATALOG) expect(screen.getByLabelText(g.name)).toBeChecked();
      expect(screen.getByLabelText(/^80s$/i)).not.toBeChecked();
    });

    it("skips preset slugs absent from the catalog (graceful degradation)", async () => {
      // Movie Night = soundtracks + israeli-soundtracks, but the catalog here has
      // only 'soundtracks', so the preset resolves to just that one genre.
      vi.mocked(listGenres).mockResolvedValueOnce(CATALOG);
      renderPage();
      await waitFor(() => screen.getByText("Rock"));

      fireEvent.click(screen.getByRole("button", { name: /movie night/i }));

      expect(screen.getByLabelText(/soundtracks/i)).toBeChecked();
      expect(screen.getByLabelText(/rock/i)).not.toBeChecked();
      expect(screen.getByRole("button", { name: /create game/i })).toBeEnabled();
    });

    it("marks the applied preset active and clears it when the selection changes", async () => {
      vi.mocked(listGenres).mockResolvedValueOnce(CATALOG);
      renderPage();
      await waitFor(() => screen.getByText("Rock"));

      const everything = screen.getByRole("button", { name: /^everything$/i });
      expect(everything).toHaveAttribute("aria-pressed", "false");

      fireEvent.click(everything);
      expect(everything).toHaveAttribute("aria-pressed", "true");

      // Editing the chips breaks the exact match, so the preset de-highlights.
      fireEvent.click(screen.getByLabelText(/rock/i));
      expect(everything).toHaveAttribute("aria-pressed", "false");
    });
  });

  describe("Any year (the default decade choice)", () => {
    it("starts on Any year with no decade picked, and creates with no decade", async () => {
      vi.mocked(listGenres).mockResolvedValueOnce([{ id: "g1", name: "Rock", slug: "rock" }]);
      vi.mocked(createGame).mockReturnValueOnce(new Promise(() => {}));
      renderPage();
      await waitFor(() => screen.getByText("Rock"));

      expect(screen.getByLabelText(/^any year$/i)).toBeChecked();
      for (const d of ["60s", "70s", "80s", "90s", "2000s", "2010s", "2020s"]) {
        expect(screen.getByLabelText(new RegExp(`^${d}$`))).not.toBeChecked();
      }
      fireEvent.click(screen.getByLabelText(/rock/i));
      fireEvent.click(screen.getByRole("button", { name: /create game/i }));
      await waitFor(() => expect(createGame).toHaveBeenCalled());
      expect(createGame).toHaveBeenCalledWith(
        { selected_genres: ["g1"], selected_decades: [] },
        { testRun: false },
      );
    });

    it("turns off when a decade is picked, clears the decades when ticked, and comes back with the last decade off", async () => {
      vi.mocked(listGenres).mockResolvedValueOnce([{ id: "g1", name: "Rock", slug: "rock" }]);
      renderPage();
      await waitFor(() => screen.getByText("Rock"));
      const anyYear = screen.getByLabelText(/^any year$/i);
      const eighties = screen.getByLabelText(/^80s$/i);
      const nineties = screen.getByLabelText(/^90s$/i);

      fireEvent.click(eighties);
      fireEvent.click(nineties);
      expect(anyYear).not.toBeChecked();

      // Ticking Any year drops every decade.
      fireEvent.click(anyYear);
      expect(anyYear).toBeChecked();
      expect(eighties).not.toBeChecked();
      expect(nineties).not.toBeChecked();

      // Ticking it again keeps it on: there is always a year choice.
      fireEvent.click(anyYear);
      expect(anyYear).toBeChecked();

      // Turning the only decade off again means any year.
      fireEvent.click(eighties);
      expect(anyYear).not.toBeChecked();
      fireEvent.click(eighties);
      expect(anyYear).toBeChecked();
    });

    it("follows the presets: off for Hot Now's decades, on for Everything", async () => {
      vi.mocked(listGenres).mockResolvedValueOnce([
        { id: "g-pop", name: "Pop", slug: "pop" },
        { id: "g-rock", name: "Rock", slug: "rock" },
      ]);
      renderPage();
      await waitFor(() => screen.getByText("Rock"));
      const anyYear = screen.getByLabelText(/^any year$/i);

      fireEvent.click(screen.getByRole("button", { name: /hot now/i }));
      expect(anyYear).not.toBeChecked();
      fireEvent.click(screen.getByRole("button", { name: /^everything$/i }));
      expect(anyYear).toBeChecked();
    });
  });

  describe("the mix's warnings (issue #375)", () => {
    const CATALOG = [
      { id: "g-hh", name: "Hip-Hop", slug: "hip-hop" },
      { id: "g-pop", name: "Pop", slug: "pop" },
      { id: "g-rock", name: "Rock", slug: "rock" },
    ];
    // Rock: 300 songs in the 80s, 2 in the 90s. Pop: 40 in the 90s, 1 with an
    // unknown year. One Rock + Pop duet from the 80s. Hip-Hop: 3 in the 2000s
    // and nothing before.
    const POOL = [
      { decade: 1980, genre_ids: ["g-rock"], song_count: 300 },
      { decade: 1990, genre_ids: ["g-rock"], song_count: 2 },
      { decade: 1990, genre_ids: ["g-pop"], song_count: 40 },
      { decade: null, genre_ids: ["g-pop"], song_count: 1 },
      { decade: 1980, genre_ids: ["g-pop", "g-rock"], song_count: 1 },
      { decade: 2000, genre_ids: ["g-hh"], song_count: 3 },
    ];

    async function renderWithPool() {
      vi.mocked(listGenres).mockResolvedValueOnce(CATALOG);
      vi.mocked(loadSongPool).mockResolvedValue(POOL);
      renderPage();
      await waitFor(() => screen.getByText("Rock"));
      return screen.getByTestId("mix-count");
    }

    it("says to pick a genre until a genre is picked", async () => {
      const line = await renderWithPool();
      await waitFor(() => expect(loadSongPool).toHaveBeenCalled());
      expect(line).toHaveTextContent(/^Pick at least one genre to start\.$/);
      expect(line).toHaveAttribute("role", "status");
    });

    // The bar shows no song count (the maintainer, 2026-11-28): a mix big
    // enough for a game leaves the line empty, still mounted as a status.
    it("follows the mix live as genres and decades change, with no number", async () => {
      const line = await renderWithPool();

      // Hip-Hop alone: 3 songs.
      fireEvent.click(screen.getByLabelText(/^hip-hop$/i));
      await waitFor(() => expect(line).toHaveTextContent(/^Only a few songs in this mix\.$/));
      expect(line.className).toMatch(/mixSmall/);

      // The 80s: no Hip-Hop song left.
      fireEvent.click(screen.getByLabelText(/^80s$/i));
      expect(line).toHaveTextContent(/^No songs in this mix\. Try more genres or years\.$/);
      expect(line.className).toMatch(/mixEmpty/);

      // Rock's 80s songs: a whole game, so the line says nothing.
      fireEvent.click(screen.getByLabelText(/^rock$/i));
      expect(line).toHaveTextContent(/^$/);
      expect(line).toHaveAttribute("role", "status");
      expect(line.className).not.toMatch(/mixSmall|mixEmpty/);

      fireEvent.click(screen.getByLabelText(/^any year$/i));
      expect(line).toHaveTextContent(/^$/);
      expect(screen.getByRole("button", { name: /create game/i })).toBeEnabled();
    });

    it("blocks Create on an empty mix and says why, until the mix has songs", async () => {
      const line = await renderWithPool();

      fireEvent.click(screen.getByLabelText(/^hip-hop$/i));
      fireEvent.click(screen.getByLabelText(/^80s$/i));
      await waitFor(() => expect(line).toHaveTextContent(/no songs in this mix/i));
      const submit = screen.getByRole("button", { name: /create game/i });
      expect(submit).toBeDisabled();
      fireEvent.click(submit);
      expect(createGame).not.toHaveBeenCalled();

      // Adding a genre with 80s songs fixes it.
      fireEvent.click(screen.getByLabelText(/^rock$/i));
      expect(line).toHaveTextContent(/^$/);
      expect(submit).toBeEnabled();
    });

    it("warns when a mix is too small for a whole game", async () => {
      const line = await renderWithPool();
      fireEvent.click(screen.getByLabelText(/^hip-hop$/i));
      await waitFor(() => expect(line).toHaveTextContent(/^Only a few songs in this mix\.$/));
      expect(screen.getByRole("button", { name: /create game/i })).toBeEnabled();
    });

    it("warns of nothing and blocks nothing when the counts can't load", async () => {
      vi.mocked(listGenres).mockResolvedValueOnce(CATALOG);
      renderPage();
      await waitFor(() => screen.getByText("Rock"));
      await waitFor(() => expect(loadSongPool).toHaveBeenCalled());
      fireEvent.click(screen.getByLabelText(/^hip-hop$/i));
      fireEvent.click(screen.getByLabelText(/^80s$/i));
      expect(screen.getByTestId("mix-count")).toHaveTextContent("");
      expect(screen.getByRole("button", { name: /create game/i })).toBeEnabled();
    });
  });

  it("Cancel returns to home", async () => {
    vi.mocked(listGenres).mockResolvedValueOnce([]);
    renderPage();
    await waitFor(() => screen.getByRole("link", { name: /cancel/i }));
    fireEvent.click(screen.getByRole("link", { name: /cancel/i }));
    await waitFor(() => expect(screen.getByText("home page")).toBeInTheDocument());
  });

  it("pre-warms the backend on mount", async () => {
    vi.mocked(listGenres).mockResolvedValueOnce([]);
    renderPage();
    await waitFor(() => expect(getHealth).toHaveBeenCalledTimes(1));
  });

  it("shows a spinner and swaps to the loading-songs label after a slow pending create", async () => {
    vi.mocked(listGenres).mockResolvedValueOnce([{ id: "g1", name: "Rock", slug: "rock" }]);
    // A create that never settles, so the slow-pending timer can fire.
    vi.mocked(createGame).mockReturnValueOnce(new Promise(() => {}));
    renderPage();
    await waitFor(() => screen.getByText("Rock"));
    fireEvent.click(screen.getByLabelText(/rock/i));

    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole("button", { name: /create game/i }));
      // Phase 1: spinner + "Creating game…".
      expect(screen.getByTestId("submit-spinner")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /creating game/i })).toBeInTheDocument();

      // Phase 2 (>2.5s): the label swaps to "Loading songs…", spinner stays.
      act(() => {
        vi.advanceTimersByTime(2500);
      });
      expect(screen.getByRole("button", { name: /loading songs/i })).toBeInTheDocument();
      expect(screen.getByTestId("submit-spinner")).toBeInTheDocument();
      // No server/infrastructure wording anywhere.
      expect(screen.queryByText(/waking the server/i)).not.toBeInTheDocument();

      // Phase 3 (>30s): a calm, non-error reassurance line appears below the form.
      act(() => {
        vi.advanceTimersByTime(30000);
      });
      expect(screen.getByText(/still loading — hang tight/i)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

// Task 10b: the switch between Genres and My own list (one route,
// /manager/create/:source?), and a game created from a pasted list.
describe("ManagerCreateGamePage tabs", () => {
  const ROCK = { id: "g1", name: "Rock", slug: "rock" };
  // Made-up names only. The text is sent exactly as pasted.
  const LIST = "  Moonfish - Glass Harbor\nVelvet Otters\n\nPaper Lanterns - Slow Rain  ";
  const CHECKED: SetlistCheckResponse = {
    lines_total: 3,
    ready: [
      { line: "Moonfish - Glass Harbor", title: "Glass Harbor", artist: "Moonfish", songs: 1 },
      { line: "Velvet Otters", title: null, artist: "Velvet Otters", songs: 3 },
    ],
    not_found: [{ line: "Paper Lanterns - Slow Rain", reason: "not_in_catalog" }],
    list_songs: 4,
    same_artist_songs: 57,
    pool_size: 61,
  };
  const GAME: CreateGameResponse = {
    game_code: "LLLLLL",
    status: "waiting",
    selected_genres: [],
    selected_decades: [],
    started_at: "2026-11-27T12:00:00Z",
    expires_at: "2026-11-27T16:00:00Z",
    manager_token: "list-token",
    setlist: { list_songs: 5, same_artist_songs: 50 },
  };

  function createButton() {
    return screen.getByRole("button", { name: /create game/i });
  }

  // Opens My own list from the switch and waits for its lazy panel.
  async function openList() {
    fireEvent.click(screen.getByTestId("music-source-list"));
    return screen.findByTestId("setlist-input");
  }

  async function pasteAndCheck(answer: SetlistCheckResponse = CHECKED) {
    const input = await screen.findByTestId("setlist-input");
    fireEvent.change(input, { target: { value: LIST } });
    vi.mocked(checkSetlist).mockResolvedValueOnce(answer);
    fireEvent.click(screen.getByTestId("setlist-check"));
    await screen.findByTestId("setlist-result");
  }

  it("opens Genres at /manager/create and My own list at /manager/create/list", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    const { unmount } = renderPage("/manager/create");
    await screen.findByText("Rock");
    expect(screen.getByTestId("music-source-genres")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Release decade")).toBeInTheDocument();
    expect(screen.queryByTestId("setlist-input")).not.toBeInTheDocument();
    unmount();

    renderPage("/manager/create/list");
    expect(await screen.findByTestId("setlist-input")).toBeInTheDocument();
    expect(screen.getByTestId("music-source-list")).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByText("Release decade")).not.toBeInTheDocument();
    expect(screen.getByTestId("music-source-panel")).toHaveAttribute("role", "tabpanel");
  });

  it.each([
    { source: "list", control: "setlist-input" },
    { source: "artists", control: "artist-search" },
  ])(
    "defers genre requests from /manager/create/$source and reuses the results",
    async ({ source, control }) => {
      vi.mocked(listGenres).mockResolvedValue([ROCK]);
      vi.mocked(loadSongPool).mockResolvedValue([
        { decade: 1980, genre_ids: ["g1"], song_count: 3 },
      ]);
      vi.mocked(loadPickableArtists).mockResolvedValue([]);
      vi.mocked(fetchArtistPickStatus).mockResolvedValue({
        ready: false,
        level: 0,
        levels: 4,
        minArtists: 5,
      });
      renderPage(`/manager/create/${source}`);
      await screen.findByTestId(control);
      expect(getHealth).toHaveBeenCalledTimes(1);
      expect(
        [listGenres, loadSongPool].map((request) => vi.mocked(request).mock.calls.length),
      ).toEqual([0, 0]);

      fireEvent.click(screen.getByTestId("music-source-genres"));
      fireEvent.click(await screen.findByLabelText("Rock"));
      fireEvent.click(screen.getByLabelText("80s"));
      expect(await screen.findByText("Only a few songs in this mix.")).toBeInTheDocument();
      expect(listGenres).toHaveBeenCalledTimes(1);
      expect(loadSongPool).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByTestId(`music-source-${source}`));
      await screen.findByTestId(control);
      fireEvent.click(screen.getByTestId("music-source-genres"));
      expect(await screen.findByLabelText("Rock")).toBeChecked();
      expect(screen.getByLabelText("80s")).toBeChecked();
      expect(screen.getByText("Only a few songs in this mix.")).toBeInTheDocument();
      expect(listGenres).toHaveBeenCalledTimes(1);
      expect(loadSongPool).toHaveBeenCalledTimes(1);
      expect(getHealth).toHaveBeenCalledTimes(1);
    },
  );

  it("makes one of each genre request on direct entry to /manager/create", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    vi.mocked(loadSongPool).mockResolvedValue([{ decade: 1980, genre_ids: ["g1"], song_count: 3 }]);
    renderPage();
    fireEvent.click(await screen.findByLabelText("Rock"));
    expect(await screen.findByText("Only a few songs in this mix.")).toBeInTheDocument();
    expect(listGenres).toHaveBeenCalledTimes(1);
    expect(loadSongPool).toHaveBeenCalledTimes(1);
  });

  it.each(["names", "counts"] as const)(
    "keeps genre load failures for %s in Genres and retries only the failed read",
    async (failedRead) => {
      const names = deferred<Awaited<ReturnType<typeof listGenres>>>();
      const counts = deferred<Awaited<ReturnType<typeof loadSongPool>>>();
      const pool = [{ decade: 1980, genre_ids: ["g1"], song_count: 3 }];
      vi.mocked(listGenres).mockReturnValueOnce(names.promise).mockResolvedValue([ROCK]);
      vi.mocked(loadSongPool).mockReturnValueOnce(counts.promise).mockResolvedValue(pool);
      renderPage("/manager/create/list");
      await pasteAndCheck();
      expect(createButton()).toBeEnabled();

      fireEvent.click(screen.getByTestId("music-source-genres"));
      await openList();
      await act(async () => {
        if (failedRead === "names") {
          names.reject(new Error("offline"));
          counts.resolve(pool);
        } else {
          names.resolve([ROCK]);
          counts.resolve(null);
        }
      });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByRole("region", { name: "Notifications" })).not.toBeInTheDocument();
      expect(screen.getByTestId("setlist-input")).toHaveValue(LIST);
      expect(screen.getByTestId("setlist-result")).toBeInTheDocument();
      expect(createButton()).toBeEnabled();

      fireEvent.click(screen.getByTestId("music-source-genres"));
      expect(await screen.findByRole("alert")).toHaveTextContent(/could not load/i);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      fireEvent.click(await screen.findByLabelText("Rock"));
      expect(await screen.findByText("Only a few songs in this mix.")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(listGenres).toHaveBeenCalledTimes(failedRead === "names" ? 2 : 1);
      expect(loadSongPool).toHaveBeenCalledTimes(failedRead === "counts" ? 2 : 1);
    },
  );

  it("goes to /manager/create for an unknown tab", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    renderPage("/manager/create/nope?test=1");
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(/^\/manager\/create\?test=1$/),
    );
    expect(await screen.findByText("Rock")).toBeInTheDocument();
    expect(screen.getByTestId("music-source-genres")).toHaveAttribute("aria-selected", "true");
  });

  it("keeps the picked genres and the pasted text when the tab changes", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    renderPage();
    await screen.findByText("Rock");
    fireEvent.click(screen.getByLabelText(/^rock$/i));
    fireEvent.click(screen.getByLabelText(/^80s$/i));

    await openList();
    expect(screen.getByTestId("location")).toHaveTextContent(/^\/manager\/create\/list$/);
    await pasteAndCheck();

    fireEvent.click(screen.getByTestId("music-source-genres"));
    expect(await screen.findByLabelText(/^rock$/i)).toBeChecked();
    expect(screen.getByLabelText(/^80s$/i)).toBeChecked();
    expect(createButton()).toBeEnabled();

    const input = await openList();
    expect(input).toHaveValue(LIST);
    expect(screen.getByTestId("setlist-result")).toBeInTheDocument();
    expect(createButton()).toBeEnabled();
  });

  it("shows the fixed line under the title", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    renderPage();
    const title = await screen.findByRole("heading", { level: 1, name: /host a game/i });
    const header = title.parentElement as HTMLElement;
    expect(header).toHaveTextContent("Choose how to pick the songs");
    expect(header).not.toHaveTextContent(/pick at least one genre/i);
    // The same line on every tab.
    await openList();
    expect(header).toHaveTextContent("Choose how to pick the songs");
  });

  it("puts the instruction in the bottom bar", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    vi.mocked(loadSongPool).mockResolvedValue([
      { decade: 1980, genre_ids: ["g1"], song_count: 30 },
    ]);
    renderPage();
    await screen.findByText("Rock");
    const bar = screen.getByTestId("mix-count");
    expect(bar).toHaveTextContent(/^Pick at least one genre to start\.$/);
    // 30 songs make a game: the Genres line says nothing (no song count).
    fireEvent.click(screen.getByLabelText(/^rock$/i));
    await waitFor(() => expect(bar).toHaveTextContent(/^$/));

    const input = await openList();
    expect(bar).toHaveTextContent(/^Paste your songs to start\.$/);
    // Links or comments are no song lines: still nothing to check.
    fireEvent.change(input, { target: { value: "# my party\nhttps://open.spotify.com/track/x" } });
    expect(bar).toHaveTextContent(/^Paste your songs to start\.$/);
    fireEvent.change(input, { target: { value: LIST } });
    expect(bar).toHaveTextContent(/^Check your list to see the songs$/);

    let answer: (value: SetlistCheckResponse) => void = () => undefined;
    vi.mocked(checkSetlist).mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    fireEvent.click(screen.getByTestId("setlist-check"));
    expect(bar).toHaveTextContent(/^Checking your list…$/);
    await act(async () => answer(CHECKED));
    expect(bar).toHaveTextContent(/^61 songs in this game$/);

    // The genre tab's line is as the host left it: empty again.
    fireEvent.click(screen.getByTestId("music-source-genres"));
    await screen.findByText("Rock");
    await waitFor(() => expect(bar).toHaveTextContent(/^$/));
  });

  it("warns in the bottom bar when the list makes a small game", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    renderPage("/manager/create/list");
    await pasteAndCheck({ ...CHECKED, pool_size: 3 });
    const bar = screen.getByTestId("mix-count");
    expect(bar).toHaveTextContent("Only 3 songs in this game, enough for 3 rounds.");
    expect(bar.className).toMatch(/mixSmall/);
  });

  it("does not animate the first content", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    renderPage();
    await screen.findByText("Rock");
    const first = screen.getByTestId("music-source-panel");
    expect(first).toHaveAttribute("data-first");

    // A later content enters from the side of its tab: a new element (keyed
    // by the tab), with no data-first.
    await openList();
    const list = screen.getByTestId("music-source-panel");
    expect(list).not.toBe(first);
    expect(list).not.toHaveAttribute("data-first");
    expect(list).toHaveAttribute("data-dir", "fwd");

    fireEvent.click(screen.getByTestId("music-source-genres"));
    await screen.findByText("Rock");
    const genres = screen.getByTestId("music-source-panel");
    expect(genres).not.toHaveAttribute("data-first");
    expect(genres).toHaveAttribute("data-dir", "back");
  });

  it("creates a game from the list", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    vi.mocked(createGame).mockResolvedValueOnce(GAME);
    renderPage("/manager/create/list?test=1");
    await pasteAndCheck();
    fireEvent.click(createButton());
    await waitFor(() => expect(screen.getByText("game console")).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(createGame).toHaveBeenCalledWith({ setlist: { text: LIST } }, { testRun: true });
    expect(getManagerToken("LLLLLL")).toBe("list-token");
    // The create answer's numbers: 5 from the list, 55 in the game.
    expect(trackSetlistGameCreated).toHaveBeenCalledWith(5, 55);
    expect(screen.getByText("Game LLLLLL created")).toBeInTheDocument();
  });

  it("counts a list game from its check when the answer has no list numbers", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    vi.mocked(createGame).mockResolvedValueOnce({ ...GAME, setlist: null });
    renderPage("/manager/create/list");
    await pasteAndCheck();
    fireEvent.click(createButton());
    await waitFor(() => expect(trackSetlistGameCreated).toHaveBeenCalledWith(4, 61));
  });

  it("keeps Create disabled until the check has songs", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    renderPage("/manager/create/list");
    const input = await screen.findByTestId("setlist-input");
    expect(createButton()).toBeDisabled();
    fireEvent.change(input, { target: { value: LIST } });
    expect(createButton()).toBeDisabled();

    // No song of the list can play: the game would have nothing to play.
    vi.mocked(checkSetlist).mockResolvedValueOnce({
      ...CHECKED,
      ready: [],
      list_songs: 0,
      same_artist_songs: 0,
      pool_size: 0,
    });
    fireEvent.click(screen.getByTestId("setlist-check"));
    await screen.findByTestId("setlist-result");
    expect(screen.getByTestId("mix-count")).toHaveTextContent(
      "None of the songs in your list can play.",
    );
    expect(createButton()).toBeDisabled();
    fireEvent.click(createButton());
    expect(createGame).not.toHaveBeenCalled();

    // The answer is for this text, so Check is off until the host edits it.
    const check = screen.getByTestId("setlist-check");
    expect(check).toBeDisabled();
    fireEvent.change(input, { target: { value: `${LIST}\nMoonfish` } });
    expect(check).toBeEnabled();

    // Checked again with songs: Create stays off while the check runs, then
    // turns on.
    let answer: (value: SetlistCheckResponse) => void = () => undefined;
    vi.mocked(checkSetlist).mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    fireEvent.click(check);
    expect(createButton()).toBeDisabled();
    await act(async () => answer(CHECKED));
    expect(createButton()).toBeEnabled();
    expect(check).toBeDisabled();
  });

  it("turns Create off again when the list is edited after a check", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    renderPage("/manager/create/list");
    await pasteAndCheck();
    expect(createButton()).toBeEnabled();
    fireEvent.change(screen.getByTestId("setlist-input"), {
      target: { value: `${LIST}\nMoonfish` },
    });
    expect(createButton()).toBeDisabled();
    expect(screen.getByTestId("mix-count")).toHaveTextContent(/^Check your list to see the songs$/);
  });

  it("keeps a newer checked list when an earlier Create is refused", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    const create = deferred<CreateGameResponse>();
    vi.mocked(createGame).mockReturnValueOnce(create.promise);
    renderPage("/manager/create/list");
    await pasteAndCheck();
    fireEvent.click(createButton());

    const newer = "Velvet Otters - Neon Tide";
    const input = screen.getByTestId("setlist-input");
    fireEvent.change(input, { target: { value: newer } });
    vi.mocked(checkSetlist).mockResolvedValueOnce({ ...CHECKED, pool_size: 31 });
    fireEvent.click(screen.getByTestId("setlist-check"));
    await screen.findByTestId("setlist-result");
    const bar = screen.getByTestId("mix-count");
    expect(bar).toHaveTextContent("31 songs in this game");

    const message = "List A can no longer play.";
    await act(async () => create.reject(new ApiError("setlist_empty", message, 400)));
    expect(input).toHaveValue(newer);
    expect(bar).toHaveTextContent("31 songs in this game");
    expect(createButton()).toBeEnabled();
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    expect(checkSetlist).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])(
    "rechecks an unchanged list after visiting another tab (returned before refusal: %s)",
    async (returned) => {
      vi.mocked(listGenres).mockResolvedValue([ROCK]);
      const request = deferred<CreateGameResponse>();
      vi.mocked(createGame).mockReturnValueOnce(request.promise);
      renderPage("/manager/create/list");
      await pasteAndCheck();
      fireEvent.click(createButton());

      fireEvent.click(screen.getByTestId("music-source-genres"));
      await screen.findByLabelText(/^rock$/i);
      if (returned) await openList();
      const message = "List A can no longer play.";
      const recheck = deferred<SetlistCheckResponse>();
      vi.mocked(checkSetlist).mockReturnValueOnce(recheck.promise);
      await act(async () => request.reject(new ApiError("setlist_empty", message, 400)));
      expect(checkSetlist).toHaveBeenCalledTimes(2);
      expect(checkSetlist).toHaveBeenLastCalledWith(LIST);
      if (returned) {
        expect(await screen.findByText(message)).toBeInTheDocument();
      } else {
        expect(screen.queryByText(message)).not.toBeInTheDocument();
        await openList();
      }
      expect(screen.getByTestId("setlist-input")).toHaveValue(LIST);
      expect(screen.queryByTestId("setlist-result")).not.toBeInTheDocument();
      expect(createButton()).toBeDisabled();
      await act(async () => recheck.resolve({ ...CHECKED, pool_size: 0 }));
      expect(createButton()).toBeDisabled();
    },
  );

  it("keeps Home when Create succeeds after Cancel", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    const create = deferred<CreateGameResponse>();
    vi.mocked(createGame).mockReturnValueOnce(create.promise);
    renderPage("/manager/create/list");
    await pasteAndCheck();
    fireEvent.click(createButton());
    fireEvent.click(screen.getByRole("link", { name: "Cancel" }));
    expect(await screen.findByText("home page")).toBeInTheDocument();

    await act(async () => {
      create.resolve(GAME);
      await import("./ManagerConsolePage");
    });
    expect(screen.getByTestId("location")).toHaveTextContent(/^\/$/);
    expect(getManagerToken("LLLLLL")).toBeNull();
    expect(trackSetlistGameCreated).not.toHaveBeenCalled();
    expect(screen.queryByText("Game LLLLLL created")).not.toBeInTheDocument();
  });

  it("rechecks the same list when the server refuses it on Create", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    const message = "None of the songs in your list can play.";
    vi.mocked(createGame).mockRejectedValueOnce(new ApiError("setlist_empty", message, 400));
    renderPage("/manager/create/list");
    await pasteAndCheck();
    expect(screen.getByTestId("setlist-check")).toBeDisabled();
    const recheck = deferred<SetlistCheckResponse>();
    vi.mocked(checkSetlist).mockReturnValueOnce(recheck.promise);
    fireEvent.click(createButton());
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(vi.mocked(checkSetlist).mock.calls).toEqual([[LIST], [LIST]]);
    const bar = screen.getByTestId("mix-count");
    expect(bar).toHaveTextContent(/^Checking your list…$/);
    expect(screen.queryByTestId("setlist-result")).not.toBeInTheDocument();
    expect(screen.getByTestId("setlist-input")).toHaveValue(LIST);
    expect(createButton()).toBeDisabled();
    expect(screen.getByTestId("setlist-check")).toBeDisabled();

    await act(async () => recheck.reject(new Error("Check failed")));
    expect(await screen.findByText("Check failed")).toBeInTheDocument();
    expect(createButton()).toBeDisabled();
    expect(screen.getByTestId("setlist-check")).toBeEnabled();
    vi.mocked(checkSetlist).mockResolvedValueOnce(CHECKED);
    fireEvent.click(screen.getByTestId("setlist-check"));
    expect(checkSetlist).toHaveBeenLastCalledWith(LIST);
    await waitFor(() => expect(createButton()).toBeEnabled());
  });

  it.each([
    ["rate_limited", "Too many requests. Wait a minute and try again.", 429],
    ["internal_error", "Something went wrong.", 500],
  ])("keeps the check when a create fails with %s", async (code, message, status) => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    vi.mocked(createGame).mockRejectedValueOnce(new ApiError(code, message, status));
    renderPage("/manager/create/list");
    await pasteAndCheck();
    fireEvent.click(createButton());
    expect(await screen.findByText(message)).toBeInTheDocument();
    // The list was not the problem: the host can press Create again.
    expect(screen.getByTestId("mix-count")).toHaveTextContent(/^61 songs in this game$/);
    expect(screen.getByTestId("setlist-result")).toBeInTheDocument();
    await waitFor(() => expect(createButton()).toBeEnabled());
    expect(trackSetlistGameCreated).not.toHaveBeenCalled();
  });

  it("fetches the code of My own list and Pick artists when the page is idle", async () => {
    const idle = vi.fn<(run: () => void) => number>(() => 7);
    const cancel = vi.fn();
    vi.stubGlobal("requestIdleCallback", idle);
    vi.stubGlobal("cancelIdleCallback", cancel);
    vi.mocked(prefetchQuietly).mockClear();
    try {
      vi.mocked(listGenres).mockResolvedValue([ROCK]);
      const { unmount } = renderPage();
      await screen.findByText("Rock");
      expect(idle).toHaveBeenCalledTimes(1);
      expect(prefetchQuietly).not.toHaveBeenCalled();

      act(() => idle.mock.calls[0]?.[0]());
      expect(prefetchQuietly).toHaveBeenCalledTimes(2);
      const [list, artists] = vi.mocked(prefetchQuietly).mock.calls.map(([load]) => load);
      await expect(list?.()).resolves.toHaveProperty("SetlistPanel");
      // One chunk for the panel and its part of the bottom bar.
      await expect(artists?.()).resolves.toHaveProperty("ArtistPanel");
      await expect(artists?.()).resolves.toHaveProperty("ArtistReadyLine");
      // Only the code: the names are read when the tab opens.
      expect(loadPickableArtists).not.toHaveBeenCalled();

      unmount();
      expect(cancel).toHaveBeenCalledWith(7);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// Pick artists: the third tab. Made-up names only. Nothing on the tab is a
// song count or a number of names: its numbers count the artists ticked.
describe("ManagerCreateGamePage Pick artists", () => {
  const ROCK = { id: "g1", name: "Rock", slug: "rock" };
  const ARTISTS: PickableArtist[] = Array.from({ length: 12 }, (_, i) => ({
    key: `fake artist ${i + 1}`,
    name: `Fake Artist ${i + 1}`,
    kind: "en",
    aliases: [],
  }));
  // Test data for the rule: at least 5 artists, 4 levels.
  const MIN = 5;
  const LEVELS = 4;
  const GAME: CreateGameResponse = {
    game_code: "AAAAAA",
    status: "waiting",
    selected_genres: [],
    selected_decades: [],
    started_at: "2026-11-28T12:00:00Z",
    expires_at: "2026-11-28T16:00:00Z",
    manager_token: "artist-token",
    setlist: null,
  };

  // What artist_pick_status answers when `readyAt` artists make a game.
  let readyAt = MIN;
  function statusFor(keys: readonly string[]): ArtistPickStatus {
    const n = new Set(keys).size;
    const ready = n >= readyAt;
    const level = ready
      ? LEVELS
      : n === 0
        ? 0
        : Math.min(LEVELS - 1, Math.ceil((LEVELS * n) / readyAt));
    return { ready, level, levels: LEVELS, minArtists: MIN };
  }

  beforeEach(() => {
    readyAt = MIN;
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    vi.mocked(loadPickableArtists).mockResolvedValue(ARTISTS);
    vi.mocked(fetchArtistPickStatus).mockImplementation((keys) => Promise.resolve(statusFor(keys)));
  });

  // Holds each status question until the test answers it.
  function holdAnswers() {
    const held: Array<() => void> = [];
    vi.mocked(fetchArtistPickStatus).mockImplementation(
      (keys) =>
        new Promise((resolve) => {
          held.push(() => resolve(statusFor(keys)));
        }),
    );
    return {
      async answer() {
        await waitFor(() => expect(held.length).toBeGreaterThan(0));
        await act(async () => held.shift()?.());
      },
    };
  }

  const bar = () => screen.getByTestId("mix-count");
  const sign = () => screen.getByTestId("ready-sign");
  const lit = () => sign().querySelectorAll('[data-lit="true"]').length;
  const createButton = () => screen.getByRole("button", { name: /create game/i });

  // Ticks Fake Artist `from` and the next ones, `count` in all.
  function tick(count: number, from = 1) {
    for (let i = from; i < from + count; i++) {
      fireEvent.click(screen.getByLabelText(`Fake Artist ${i}`));
    }
  }

  async function openArtists(entry = "/manager/create/artists") {
    renderPage(entry);
    await screen.findByLabelText("Fake Artist 1");
  }

  it("opens Pick artists at /manager/create/artists", async () => {
    await openArtists();
    expect(screen.getByTestId("music-source-artists")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("music-source-panel")).toHaveAttribute(
      "aria-labelledby",
      "music-source-panel-artists",
    );
    expect(screen.getByTestId("artist-search")).toBeInTheDocument();
    expect(screen.getAllByTestId("artist-tile")).toHaveLength(12);
    expect(screen.queryByText("Release decade")).not.toBeInTheDocument();
    expect(screen.queryByTestId("setlist-input")).not.toBeInTheDocument();
    await waitFor(() => expect(bar()).toHaveTextContent(/^Pick at least 5 artists to start\.$/));
    expect(createButton()).toBeDisabled();
  });

  it("reads the names and the status only once the tab has opened", async () => {
    renderPage();
    await screen.findByText("Rock");
    fireEvent.click(screen.getByTestId("music-source-list"));
    await screen.findByTestId("setlist-input");
    expect(loadPickableArtists).not.toHaveBeenCalled();
    expect(fetchArtistPickStatus).not.toHaveBeenCalled();
    expect(screen.queryByTestId("ready-sign")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("music-source-artists"));
    await screen.findByLabelText("Fake Artist 1");
    expect(loadPickableArtists).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(fetchArtistPickStatus).toHaveBeenCalledWith([]));
    expect(await screen.findByTestId("ready-sign")).toBeInTheDocument();

    // Away and back: the names are read once, and the sign is only on the tab.
    fireEvent.click(screen.getByTestId("music-source-genres"));
    await screen.findByText("Rock");
    expect(screen.queryByTestId("ready-sign")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("music-source-artists"));
    await screen.findByLabelText("Fake Artist 1");
    expect(loadPickableArtists).toHaveBeenCalledTimes(1);
    expect(fetchArtistPickStatus).toHaveBeenCalledTimes(1);
  });

  it("keeps the chosen artists when the tab changes", async () => {
    await openArtists();
    tick(2);
    fireEvent.click(screen.getByTestId("music-source-genres"));
    await screen.findByText("Rock");
    fireEvent.click(screen.getByTestId("music-source-list"));
    await screen.findByTestId("setlist-input");

    fireEvent.click(screen.getByTestId("music-source-artists"));
    expect(await screen.findByLabelText("Fake Artist 1")).toBeChecked();
    expect(screen.getByLabelText("Fake Artist 2")).toBeChecked();
    expect(screen.getByLabelText("Fake Artist 3")).not.toBeChecked();
    // The newest first.
    const chips = within(screen.getByTestId("artist-chosen")).getAllByRole("button");
    expect(chips.map((chip) => chip.getAttribute("aria-label"))).toEqual([
      "Remove Fake Artist 2",
      "Remove Fake Artist 1",
    ]);
    await waitFor(() => expect(bar()).toHaveTextContent(/^2 artists · pick at least 5$/));
  });

  it("shows each line of the bottom bar for its state", async () => {
    readyAt = 6;
    let giveNames: (list: PickableArtist[]) => void = () => undefined;
    vi.mocked(loadPickableArtists).mockReturnValue(
      new Promise((resolve) => {
        giveNames = resolve;
      }),
    );
    renderPage("/manager/create/artists");

    // The names are not in yet: the sign with no bar lit, and no words.
    await waitFor(() => expect(fetchArtistPickStatus).toHaveBeenCalledWith([]));
    await screen.findByTestId("ready-sign");
    expect(bar()).toHaveTextContent(/^$/);
    expect(sign()).toHaveAttribute("data-ready", "false");
    expect(lit()).toBe(0);

    await act(async () => giveNames(ARTISTS));
    await waitFor(() => expect(bar()).toHaveTextContent(/^Pick at least 5 artists to start\.$/));
    expect(lit()).toBe(0);

    tick(1);
    expect(bar()).toHaveTextContent(/^Checking artists…$/);
    await waitFor(() => expect(bar()).toHaveTextContent(/^1 artist · pick at least 5$/));
    await waitFor(() => expect(lit()).toBe(1));

    tick(2, 2);
    await waitFor(() => expect(bar()).toHaveTextContent(/^3 artists · pick at least 5$/));

    // Enough artists, but the newest answer is for fewer: no verdict yet.
    tick(2, 4);
    expect(bar()).toHaveTextContent(/^Checking artists…$/);
    await waitFor(() => expect(bar()).toHaveTextContent(/^5 artists · add more$/));
    expect(sign()).toHaveAttribute("data-ready", "false");
    expect(lit()).toBe(3);
    expect(screen.queryByTestId("ready-hint")).not.toBeInTheDocument();
    expect(createButton()).toBeDisabled();

    tick(1, 6);
    expect(bar()).toHaveTextContent(/^Checking artists…$/);
    await waitFor(() => expect(sign()).toHaveAttribute("data-ready", "true"));
    expect(bar()).toHaveTextContent("6 artists · Game ready");
    const ready = within(bar()).getByText("Game ready");
    expect(ready.tagName.toLowerCase()).toBe("b");
    expect(ready.className).toMatch(/gameReady/);
    expect(lit()).toBe(4);
    expect(screen.getByTestId("ready-hint")).toHaveTextContent(
      /^You can add more\. We recommend 10 or more\.$/,
    );
    expect(createButton()).toBeEnabled();

    // The status call fails.
    vi.mocked(fetchArtistPickStatus).mockRejectedValue(new Error("offline"));
    fireEvent.click(screen.getByLabelText("Fake Artist 6"));
    await waitFor(() => expect(bar()).toHaveTextContent(/Could not check artists\./));
    expect(sign()).toHaveAttribute("data-ready", "false");
    expect(lit()).toBe(3);
    expect(screen.queryByTestId("ready-hint")).not.toBeInTheDocument();
    expect(createButton()).toBeDisabled();
  });

  it("says so when the first status call fails, and recovers on a later tick", async () => {
    vi.mocked(fetchArtistPickStatus).mockRejectedValueOnce(new Error("offline"));
    await openArtists();
    await waitFor(() => expect(bar()).toHaveTextContent(/Could not check artists\./));
    expect(sign()).toHaveAttribute("data-ready", "false");
    expect(lit()).toBe(0);
    expect(createButton()).toBeDisabled();

    tick(5);
    await waitFor(() => expect(sign()).toHaveAttribute("data-ready", "true"));
    expect(bar()).toHaveTextContent("5 artists · Game ready");
    expect(createButton()).toBeEnabled();
  });

  it("retries a failed readiness check without changing the artists", async () => {
    await openArtists();
    const first = deferred<ArtistPickStatus>();
    vi.mocked(fetchArtistPickStatus).mockReturnValueOnce(first.promise);
    tick(5);
    const keys = ARTISTS.slice(0, 5).map((artist) => artist.key);
    await waitFor(() => expect(fetchArtistPickStatus).toHaveBeenLastCalledWith(keys));
    await act(async () => first.reject(new Error("offline")));
    expect(createButton()).toBeDisabled();

    const retry = deferred<ArtistPickStatus>();
    vi.mocked(fetchArtistPickStatus).mockReturnValueOnce(retry.promise);
    const retryButton = screen.getByRole("button", { name: "Retry artist check" });
    retryButton.focus();
    await userEvent.keyboard("{Enter}");
    expect(within(bar()).getByText("Checking artists…")).toHaveFocus();
    expect(screen.getByLabelText("Fake Artist 5")).toBeChecked();
    expect(bar()).toHaveTextContent("Checking artists");
    expect(createButton()).toBeDisabled();
    await waitFor(() =>
      expect(vi.mocked(fetchArtistPickStatus).mock.calls.slice(-2)).toEqual([[keys], [keys]]),
    );
    await act(async () => retry.resolve(statusFor(keys)));
    expect(sign()).toHaveAttribute("data-ready", "true");
    expect(createButton()).toBeEnabled();
  });

  it("hides the second line at 10 artists", async () => {
    await openArtists();
    tick(9);
    await waitFor(() => expect(screen.getByTestId("ready-hint")).toBeInTheDocument());
    expect(bar()).toHaveTextContent("9 artists · Game ready");

    tick(1, 10);
    await waitFor(() => expect(bar()).toHaveTextContent(/^10 artists · Game ready$/));
    expect(screen.queryByTestId("ready-hint")).not.toBeInTheDocument();
    expect(sign()).toHaveAttribute("data-ready", "true");
  });

  it("keeps Create off until the newest status is ready", async () => {
    const status = holdAnswers();
    await openArtists();
    await status.answer();
    await waitFor(() => expect(bar()).toHaveTextContent(/^Pick at least 5 artists to start\.$/));

    tick(5);
    expect(createButton()).toBeDisabled();
    await status.answer();
    await waitFor(() => expect(createButton()).toBeEnabled());
    expect(bar()).toHaveTextContent("5 artists · Game ready");

    tick(1, 6);
    expect(bar()).toHaveTextContent("Checking artists");
    expect(bar()).not.toHaveTextContent("Game ready");
    expect(sign()).toHaveAttribute("data-ready", "false");
    expect(createButton()).toBeDisabled();
    await status.answer();
    await waitFor(() => expect(createButton()).toBeEnabled());

    // One less: a ready answer for more artists says nothing about fewer, so
    // the bars are not green until the answer.
    fireEvent.click(screen.getByLabelText("Fake Artist 6"));
    expect(bar()).toHaveTextContent(/^Checking artists…$/);
    expect(sign()).toHaveAttribute("data-ready", "false");
    expect(lit()).toBe(3);
    expect(createButton()).toBeDisabled();
    fireEvent.click(createButton());
    expect(createGame).not.toHaveBeenCalled();
    await status.answer();
    await waitFor(() => expect(sign()).toHaveAttribute("data-ready", "true"));
    expect(createButton()).toBeEnabled();
  });

  it("creates a game from the chosen artists", async () => {
    vi.mocked(createGame).mockResolvedValueOnce(GAME);
    await openArtists("/manager/create/artists?test=1");
    tick(5);
    await waitFor(() => expect(createButton()).toBeEnabled());
    fireEvent.click(createButton());
    await waitFor(() => expect(screen.getByText("game console")).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(createGame).toHaveBeenCalledWith(
      { artists: { names: ARTISTS.slice(0, 5).map((a) => a.key) } },
      { testRun: true },
    );
    expect(getManagerToken("AAAAAA")).toBe("artist-token");
    expect(trackArtistGameCreated).toHaveBeenCalledWith(5);
    expect(trackSetlistGameCreated).not.toHaveBeenCalled();
    expect(screen.getByText("Game AAAAAA created")).toBeInTheDocument();
  });

  it("keeps the ticks and rechecks the same artists after a readiness refusal", async () => {
    const message = "Pick more artists to start.";
    const create = deferred<CreateGameResponse>();
    vi.mocked(createGame).mockReturnValueOnce(create.promise);
    await openArtists();
    tick(5);
    await waitFor(() => expect(createButton()).toBeEnabled());

    const recheck = deferred<ArtistPickStatus>();
    vi.mocked(fetchArtistPickStatus).mockReturnValueOnce(recheck.promise);
    fireEvent.click(createButton());
    await act(async () => create.reject(new ApiError("artists_not_enough", message, 400)));
    expect(await screen.findByText(message)).toBeInTheDocument();
    for (const artist of ARTISTS.slice(0, 5)) {
      expect(screen.getByLabelText(artist.name)).toBeChecked();
    }
    expect(bar()).toHaveTextContent("Checking artists");
    expect(sign()).toHaveAttribute("data-ready", "false");
    expect(createButton()).toBeDisabled();
    const keys = ARTISTS.slice(0, 5).map((artist) => artist.key);
    await waitFor(() =>
      expect(vi.mocked(fetchArtistPickStatus).mock.calls.slice(-2)).toEqual([[keys], [keys]]),
    );
    await act(async () => recheck.resolve({ ...statusFor(keys), ready: false, level: 3 }));
    expect(bar()).toHaveTextContent("5 artists · add more");
    expect(createButton()).toBeDisabled();
  });

  it("keeps a newer ready artist selection when its earlier Create is refused", async () => {
    const create = deferred<CreateGameResponse>();
    vi.mocked(createGame).mockReturnValueOnce(create.promise);
    await openArtists();
    tick(5);
    await waitFor(() => expect(createButton()).toBeEnabled());
    fireEvent.click(createButton());

    tick(1, 6);
    await waitFor(() => expect(bar()).toHaveTextContent("6 artists · Game ready"));
    const asked = vi.mocked(fetchArtistPickStatus).mock.calls.length;
    const message = "The earlier artist selection is too small.";
    await act(async () => create.reject(new ApiError("artists_not_enough", message, 400)));
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Fake Artist 6")).toBeChecked();
    expect(bar()).toHaveTextContent("6 artists · Game ready");
    expect(createButton()).toBeEnabled();
    expect(fetchArtistPickStatus).toHaveBeenCalledTimes(asked);
  });

  it("keeps artist readiness after a generic Create failure", async () => {
    const message = "Something went wrong.";
    vi.mocked(createGame).mockRejectedValueOnce(new ApiError("internal_error", message, 500));
    await openArtists();
    tick(5);
    await waitFor(() => expect(createButton()).toBeEnabled());
    const asked = vi.mocked(fetchArtistPickStatus).mock.calls.length;

    fireEvent.click(createButton());
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByLabelText("Fake Artist 5")).toBeChecked();
    expect(sign()).toHaveAttribute("data-ready", "true");
    expect(createButton()).toBeEnabled();
    expect(fetchArtistPickStatus).toHaveBeenCalledTimes(asked);
  });

  it("says when the names could not load, and reads them again on Try again", async () => {
    vi.mocked(loadPickableArtists)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(ARTISTS);
    renderPage("/manager/create/artists");
    const failed = await screen.findByTestId("artist-load-failed");
    expect(failed).toHaveTextContent("Could not load the artists.");
    // Said to a screen reader too, as soon as it shows.
    expect(failed).toHaveAttribute("role", "alert");
    expect(screen.queryByTestId("artist-search")).not.toBeInTheDocument();
    expect(createButton()).toBeDisabled();

    const retry = screen.getByTestId("artist-retry");
    expect(retry).toHaveTextContent(/^Try again$/);
    fireEvent.click(retry);
    expect(await screen.findByLabelText("Fake Artist 1")).toBeInTheDocument();
    expect(loadPickableArtists).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("artist-load-failed")).not.toBeInTheDocument();
  });

  // Chromium and Firefox submit a form on Enter in a checkbox or a radio, so
  // a stray Enter on a tile or a chip would create a game once Create is on.
  it("creates no game on Enter in a tile, a chip or the search box", async () => {
    const user = userEvent.setup();
    await openArtists();
    tick(5);
    await waitFor(() => expect(createButton()).toBeEnabled());

    // Focused, not ticked: Create stays on.
    act(() => screen.getByLabelText("Fake Artist 6").focus());
    await user.keyboard("{Enter}");
    expect(createButton()).toBeEnabled();
    act(() => screen.getByTestId("artist-filter-en").querySelector("input")?.focus());
    await user.keyboard("{Enter}");
    await user.type(screen.getByTestId("artist-search"), "Fake{Enter}");
    expect(createButton()).toBeEnabled();
    expect(createGame).not.toHaveBeenCalled();

    // Create game still creates.
    vi.mocked(createGame).mockRejectedValueOnce(new Error("boom"));
    await user.click(createButton());
    expect(createGame).toHaveBeenCalledTimes(1);
  });

  it("offers My own list, with the address's query, when a search finds nothing", async () => {
    await openArtists("/manager/create/artists?test=1");
    fireEvent.change(screen.getByTestId("artist-search"), { target: { value: "Qwxyz" } });
    const link = screen.getByRole("link", { name: "My own list" });
    expect(link).toHaveAttribute("href", "/manager/create/list?test=1");
    link.focus();
    await userEvent.keyboard("{Enter}");
    expect(await screen.findByTestId("setlist-input")).toHaveFocus();
    expect(screen.getByTestId("location")).toHaveTextContent(/^\/manager\/create\/list\?test=1$/);
  });

  it("shows no song count anywhere on the tab", async () => {
    // Every text and every attribute value that reads like "12 songs".
    const counts = () => {
      const found = [document.body.textContent ?? ""];
      for (const el of document.body.querySelectorAll("*")) {
        for (const attr of el.attributes) found.push(attr.value);
      }
      return found.filter((text) => /\d+\s*songs?/i.test(text));
    };
    await openArtists();
    await waitFor(() => expect(bar()).toHaveTextContent(/^Pick at least/));
    expect(counts()).toEqual([]);
    tick(3);
    expect(counts()).toEqual([]);
    tick(3, 4);
    await waitFor(() => expect(sign()).toHaveAttribute("data-ready", "true"));
    expect(counts()).toEqual([]);
  });
});

// Task 10c: on a phone Quick start's row is wider than the screen, so a fade
// and an arrow show on each side that has more mixes. jsdom has no layout, so
// the row's sizes are stubbed.
describe("ManagerCreateGamePage Quick start row", () => {
  const ROCK = { id: "g1", name: "Rock", slug: "rock" };

  // The row of mixes, with a stubbed width, content width and scroll offset.
  async function stubRow(clientWidth: number, scrollWidth: number) {
    const row = (await screen.findByRole("button", { name: /^everything$/i }))
      .parentElement as HTMLElement;
    let left = 0;
    Object.defineProperty(row, "clientWidth", { configurable: true, get: () => clientWidth });
    Object.defineProperty(row, "scrollWidth", { configurable: true, get: () => scrollWidth });
    Object.defineProperty(row, "scrollLeft", {
      configurable: true,
      get: () => left,
      set: (v: number) => {
        left = v;
      },
    });
    const scrollBy = vi.fn();
    row.scrollBy = scrollBy as unknown as HTMLElement["scrollBy"];
    const scrollTo = (x: number) => {
      left = x;
      fireEvent.scroll(row);
    };
    return { row, wrap: row.parentElement as HTMLElement, scrollBy, scrollTo };
  }

  it("says how many mixes Quick start has", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    renderPage();
    expect(await screen.findByTestId("quick-start-count")).toHaveTextContent(/^6 mixes$/);
  });

  it("shows no fade and no arrow when the row fits", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    renderPage();
    const { wrap, scrollTo } = await stubRow(700, 700);
    scrollTo(0);
    expect(wrap).not.toHaveAttribute("data-start");
    expect(wrap).not.toHaveAttribute("data-end");
    expect(screen.queryByTestId("quick-start-prev")).not.toBeInTheDocument();
    expect(screen.queryByTestId("quick-start-next")).not.toBeInTheDocument();
  });

  it("shows a fade and an arrow on each side that has more mixes", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    renderPage();
    const { wrap, scrollTo } = await stubRow(288, 700);

    scrollTo(0);
    expect(wrap).toHaveAttribute("data-start", "false");
    expect(wrap).toHaveAttribute("data-end", "true");
    expect(screen.getByTestId("quick-start-next")).toHaveAccessibleName("More mixes");
    expect(screen.getByTestId("quick-start-prev")).toHaveAccessibleName("Previous mixes");

    // The left side shows only after the row has moved.
    scrollTo(200);
    expect(wrap).toHaveAttribute("data-start", "true");
    expect(wrap).toHaveAttribute("data-end", "true");

    // At the end (a few px short still counts: subpixel widths).
    scrollTo(700 - 288 - 2);
    expect(wrap).toHaveAttribute("data-start", "true");
    expect(wrap).toHaveAttribute("data-end", "false");
  });

  it("moves the row by 70% of its width when an arrow is tapped", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    renderPage();
    const { scrollBy, scrollTo } = await stubRow(300, 900);
    scrollTo(300);

    fireEvent.click(screen.getByTestId("quick-start-next"));
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 210 });
    fireEvent.click(screen.getByTestId("quick-start-prev"));
    expect(scrollBy).toHaveBeenLastCalledWith({ left: -210 });
  });

  it("puts Previous before the row and More after it, as on screen", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    renderPage();
    const { row, scrollTo } = await stubRow(300, 900);
    scrollTo(300);
    const prev = screen.getByTestId("quick-start-prev");
    const next = screen.getByTestId("quick-start-next");
    expect(prev.compareDocumentPosition(row) & prev.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row.compareDocumentPosition(next) & row.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // A pressed arrow hides when the row reaches its end; the focus goes to the
  // other arrow, so a keyboard host does not lose it, and the page stays put.
  it("gives the focus to the other arrow when the row reaches an end", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    renderPage();
    const { scrollTo } = await stubRow(300, 900);
    scrollTo(300);
    const prev = screen.getByTestId("quick-start-prev");
    const next = screen.getByTestId("quick-start-next");
    const prevFocus = vi.spyOn(prev, "focus");
    const nextFocus = vi.spyOn(next, "focus");

    next.focus();
    scrollTo(450);
    expect(next).toHaveFocus();
    scrollTo(600);
    expect(prev).toHaveFocus();
    expect(prevFocus).toHaveBeenLastCalledWith({ preventScroll: true });

    scrollTo(0);
    expect(next).toHaveFocus();
    expect(nextFocus).toHaveBeenLastCalledWith({ preventScroll: true });
  });

  it("leaves the focus alone when no arrow has it", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    renderPage();
    const { scrollTo } = await stubRow(300, 900);
    scrollTo(300);
    const mix = screen.getByRole("button", { name: /^everything$/i });
    mix.focus();
    scrollTo(0);
    expect(mix).toHaveFocus();
    scrollTo(600);
    expect(mix).toHaveFocus();
  });

  it("does not move the row when a mix is tapped", async () => {
    vi.mocked(listGenres).mockResolvedValue([ROCK]);
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      renderPage();
      const { row, scrollBy, scrollTo } = await stubRow(288, 700);
      scrollTo(150);
      const mix = screen.getByRole("button", { name: /^80s & 90s$/i });
      fireEvent.click(mix);
      expect(mix).toHaveAttribute("aria-pressed", "true");
      expect(row.scrollLeft).toBe(150);
      expect(scrollBy).not.toHaveBeenCalled();
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
      else delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
    }
  });
});

// Home fetches the genre list on landing, so arriving from it the create page
// can draw the real tiles on its first frame: screen changes are instant, and
// a frame of placeholder tiles read as a flicker (10-touch-and-route-motion.md).
describe("ManagerCreateGamePage genres from Home's fetch", () => {
  it("renders cached genres on the first frame, with no placeholder tiles", () => {
    const rock = { id: "g1", name: "Rock", slug: "rock" };
    vi.mocked(getCachedGenres).mockReturnValueOnce([rock]);
    vi.mocked(listGenres).mockResolvedValueOnce([rock]);
    render(
      <MemoryRouter>
        <ToastProvider>
          <ManagerCreateGamePage />
        </ToastProvider>
      </MemoryRouter>,
    );
    expect(screen.getByLabelText(/^rock$/i)).toBeInTheDocument();
  });
});
