import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/supabase", async () => {
  const mod = await import("../test/supabaseMock");
  return { supabase: mod.supabaseMock };
});

import { _resetServerTime } from "../hooks/useServerTime";
import type { ActiveGame, Team } from "../lib/types";
import { SONG_LOADING_SHOW_DELAY_MS } from "../lib/songLoading";
import {
  fireBroadcast,
  fireGame,
  fireSubscribed,
  fireTeam,
  makeActiveGame,
  makePayload,
  makeRound,
  makeTeam,
  resetSupabaseMock,
  setHydrate,
  setSongFetch,
  setSongFetchFailures,
  supabaseMock,
} from "../test/supabaseMock";
import { DisplayPage } from "./DisplayPage";

beforeEach(() => {
  resetSupabaseMock();
  _resetServerTime();
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/display" element={<DisplayPage />} />
        <Route path="/display/:gameCode" element={<DisplayPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("DisplayPage entry", () => {
  it("shows the small wordmark above the entry heading", () => {
    renderAt("/display");
    expect(screen.getByText("Sound Clash")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: /^display$/i })).toBeInTheDocument();
  });

  it("offers Cancel back to Home, like Host and Join", () => {
    renderAt("/display");
    expect(screen.getByRole("link", { name: /^cancel$/i })).toHaveAttribute("href", "/");
  });

  it("shows the entry form without a code", () => {
    renderAt("/display");
    expect(screen.getByPlaceholderText(/ABCDEF/i)).toBeInTheDocument();
  });

  it("disables Open until the code is valid", () => {
    renderAt("/display");
    const open = screen.getByRole("button", { name: /open/i });
    expect(open).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText(/ABCDEF/i), {
      target: { value: "abcdef" },
    });
    expect(open).toBeEnabled();
  });

  it("navigates to the board on submit", async () => {
    setHydrate({
      game: makeActiveGame({ status: "playing" }),
      teams: [makeTeam({ id: "t1", name: "Alice", score: 7 })],
      rounds: [],
    });
    renderAt("/display");
    fireEvent.change(screen.getByPlaceholderText(/ABCDEF/i), {
      target: { value: "ABCDEF" },
    });
    fireEvent.click(screen.getByRole("button", { name: /open/i }));
    await act(async () => {
      await fireSubscribed();
    });
    await waitFor(() => expect(screen.getByText("Alice")).toBeInTheDocument());
  });
});

describe("DisplayPage board", () => {
  it("renders waiting banner before the game starts", async () => {
    setHydrate({
      game: makeActiveGame({ status: "waiting" }),
      teams: [],
      rounds: [],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    expect(screen.getByText(/waiting for the host/i)).toBeInTheDocument();
  });

  it("renders the round banner during play", async () => {
    setHydrate({
      game: makeActiveGame({ status: "playing", round_number: 2 }),
      teams: [makeTeam()],
      rounds: [],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    expect(screen.getByText(/round 2$/i)).toBeInTheDocument();
  });

  it("renders the buzzed banner when a team locks", async () => {
    setHydrate({
      game: makeActiveGame({
        status: "playing",
        buzzed_team_id: "t1",
      }),
      teams: [makeTeam({ id: "t1", name: "Alice" })],
      rounds: [],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    expect(screen.getByText(/Alice buzzed in/i)).toBeInTheDocument();
  });

  it("renders the post-buzz countdown when the game is locked with a locked_at", async () => {
    // serverTimeNow is offset-anchored to the first commit_timestamp it sees;
    // making locked_at recent ensures the countdown sits inside (0, 10] sec.
    const lockedAt = new Date(Date.now() - 2_000).toISOString();
    setHydrate({
      game: makeActiveGame({
        status: "playing",
        buzzed_team_id: "t1",
        locked_at: lockedAt,
      }),
      teams: [makeTeam({ id: "t1", name: "Alice" })],
      rounds: [],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    const timer = screen.getByRole("timer", { name: /time remaining/i });
    const value = parseInt((timer.textContent ?? "").replace(/\D/g, ""), 10);
    expect(value).toBeGreaterThanOrEqual(0);
    expect(value).toBeLessThanOrEqual(10);
  });

  it("does not render the countdown when no team has buzzed yet", async () => {
    setHydrate({
      game: makeActiveGame({ status: "playing", buzzed_team_id: null, locked_at: null }),
      teams: [makeTeam({ id: "t1", name: "Alice" })],
      rounds: [],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    expect(screen.queryByRole("timer")).not.toBeInTheDocument();
  });

  it("renders the end-screen splash when the game is over", async () => {
    setHydrate({
      game: makeActiveGame({ status: "ended" }),
      teams: [makeTeam({ id: "t1", name: "Alice", score: 12 })],
      rounds: [],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    expect(screen.getByText(/final results/i)).toBeInTheDocument();
    expect(screen.getByText(/winner/i)).toBeInTheDocument();
    // Alice appears on the podium and in the full scoreboard row.
    expect(screen.getAllByText("Alice").length).toBeGreaterThan(0);
  });

  it("renders an empty-board hint when no teams have joined", async () => {
    setHydrate({
      game: makeActiveGame({ status: "waiting" }),
      teams: [],
      rounds: [],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    expect(screen.getByText(/waiting for teams/i)).toBeInTheDocument();
  });

  it("gives the join QR half the frame before the game starts", async () => {
    setHydrate({
      game: makeActiveGame({ status: "waiting" }),
      teams: [makeTeam({ id: "t1", name: "Alice", score: 0 })],
      rounds: [],
    });
    const { container } = renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    expect(container.querySelector("main")).toHaveAttribute("data-phase", "waiting");
    const panel = screen.getByText("Scan to join").parentElement?.parentElement;
    expect(panel?.className).toMatch(/_fill_/);
  });

  it("puts the join QR back in the narrow sidebar once the game starts", async () => {
    setHydrate({
      game: makeActiveGame({ status: "playing", round_number: 1 }),
      teams: [makeTeam({ id: "t1", name: "Alice", score: 0 })],
      rounds: [],
    });
    const { container } = renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    expect(container.querySelector("main")).toHaveAttribute("data-phase", "playing");
    const panel = screen.getByText("Scan to join").parentElement?.parentElement;
    expect(panel?.className).toMatch(/_panel_/);
    expect(panel?.className).not.toMatch(/_fill_/);
  });

  describe("on a phone frame", () => {
    const tv = { width: window.innerWidth, height: window.innerHeight };
    function setFrame(width: number, height: number) {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
    }
    afterEach(() => setFrame(tv.width, tv.height));

    it("cuts the join panel to the QR and code during a game", async () => {
      setFrame(390, 844);
      setHydrate({
        game: makeActiveGame({ status: "playing", round_number: 1 }),
        teams: [makeTeam({ id: "t1", name: "Alice", score: 0 })],
        rounds: [],
      });
      renderAt("/display/ABCDEF");
      await act(async () => {
        await fireSubscribed();
      });
      const panel = screen.getByText("Scan to join").parentElement?.parentElement;
      expect(panel?.className).toMatch(/_compact_/);
      // The CSS sizes the QR from this: smaller than the TV's 140+ on a phone.
      const frame = panel?.firstElementChild as HTMLElement;
      expect(frame.style.getPropertyValue("--qr-frame-size")).toBe("92px");
    });

    it("keeps the full join panel before the game starts", async () => {
      setFrame(390, 844);
      setHydrate({
        game: makeActiveGame({ status: "waiting" }),
        teams: [makeTeam({ id: "t1", name: "Alice", score: 0 })],
        rounds: [],
      });
      renderAt("/display/ABCDEF");
      await act(async () => {
        await fireSubscribed();
      });
      const panel = screen.getByText("Scan to join").parentElement?.parentElement;
      expect(panel?.className).not.toMatch(/_compact_/);
      const frame = panel?.firstElementChild as HTMLElement;
      expect(frame.style.getPropertyValue("--qr-frame-size")).toBe("140px");
    });

    it("follows the frame when the phone turns sideways", async () => {
      setFrame(390, 844);
      setHydrate({
        game: makeActiveGame({ status: "playing", round_number: 1 }),
        teams: [makeTeam({ id: "t1", name: "Alice", score: 0 })],
        rounds: [],
      });
      renderAt("/display/ABCDEF");
      await act(async () => {
        await fireSubscribed();
      });
      act(() => {
        setFrame(844, 390);
        window.dispatchEvent(new Event("resize"));
      });
      const panel = screen.getByText("Scan to join").parentElement?.parentElement;
      expect(panel?.className).toMatch(/_compact_/);
      const frame = panel?.firstElementChild as HTMLElement;
      expect(frame.style.getPropertyValue("--qr-frame-size")).toBe("64px");
    });
  });

  it("keeps the full join panel on a TV during a game", async () => {
    setHydrate({
      game: makeActiveGame({ status: "playing", round_number: 1 }),
      teams: [makeTeam({ id: "t1", name: "Alice", score: 0 })],
      rounds: [],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    const panel = screen.getByText("Scan to join").parentElement?.parentElement;
    expect(panel?.className).not.toMatch(/_compact_/);
  });

  it("carries the turn-sideways tip before the game starts, not during it", async () => {
    setHydrate({
      game: makeActiveGame({ status: "waiting" }),
      teams: [],
      rounds: [],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    expect(screen.getByTestId("display-rotate-tip")).toHaveTextContent(/turn your phone sideways/i);

    await act(async () => {
      fireGame(
        makePayload<ActiveGame>("active_games", "UPDATE", {
          new: makeActiveGame({ status: "playing", round_number: 1 }),
        }),
      );
    });
    expect(screen.queryByTestId("display-rotate-tip")).not.toBeInTheDocument();
  });

  describe("full screen", () => {
    afterEach(() => {
      Reflect.deleteProperty(document, "fullscreenEnabled");
      Reflect.deleteProperty(document, "fullscreenElement");
      Reflect.deleteProperty(document.documentElement, "requestFullscreen");
    });

    it("offers a full-screen button where the browser allows it, gone once full screen", async () => {
      const request = vi.fn(() => Promise.resolve());
      Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: true });
      Object.defineProperty(document.documentElement, "requestFullscreen", {
        configurable: true,
        value: request,
      });
      setHydrate({ game: makeActiveGame({ status: "waiting" }), teams: [], rounds: [] });
      renderAt("/display/ABCDEF");
      await act(async () => {
        await fireSubscribed();
      });
      fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
      expect(request).toHaveBeenCalledTimes(1);

      act(() => {
        Object.defineProperty(document, "fullscreenElement", {
          configurable: true,
          value: document.documentElement,
        });
        document.dispatchEvent(new Event("fullscreenchange"));
      });
      expect(screen.queryByRole("button", { name: "Full screen" })).not.toBeInTheDocument();
    });

    it("renders no button where the page can't go full screen (iPhone Safari)", async () => {
      setHydrate({ game: makeActiveGame({ status: "waiting" }), teams: [], rounds: [] });
      renderAt("/display/ABCDEF");
      await act(async () => {
        await fireSubscribed();
      });
      expect(screen.queryByRole("button", { name: "Full screen" })).not.toBeInTheDocument();
    });
  });

  it("keeps the screen awake while the board is open", async () => {
    const release = vi.fn(() => Promise.resolve());
    const request = vi.fn(() => Promise.resolve({ release, addEventListener: vi.fn() }));
    Object.defineProperty(navigator, "wakeLock", { configurable: true, value: { request } });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    try {
      setHydrate({ game: makeActiveGame({ status: "waiting" }), teams: [], rounds: [] });
      const { unmount } = renderAt("/display/ABCDEF");
      await act(async () => {
        await fireSubscribed();
      });
      expect(request).toHaveBeenCalledWith("screen");
      unmount();
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(navigator, "wakeLock");
      Reflect.deleteProperty(document, "visibilityState");
    }
  });

  it("fits the final screen to the frame", async () => {
    setHydrate({
      game: makeActiveGame({ status: "ended" }),
      teams: [makeTeam({ id: "t1", name: "Alice", score: 12 })],
      rounds: [],
    });
    const { container } = renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    const end = container.querySelector("[data-fit]");
    expect(end).not.toBeNull();
    expect(end?.parentElement?.className).toMatch(/_endFrame_/);
    expect(container.querySelector("main")?.className).toMatch(/_shellEnd_/);
  });

  it("shows the new total immediately alongside the +N pill when motion is enabled", async () => {
    const alice = makeTeam({ id: "t1", name: "Alice", score: 0 });
    setHydrate({
      game: makeActiveGame({ status: "playing", round_number: 1 }),
      teams: [alice],
      rounds: [],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    expect(screen.queryByTestId("point-change")).not.toBeInTheDocument();

    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("requestAnimationFrame", () => 1);
    act(() => {
      fireTeam(makePayload("game_teams", "UPDATE", { new: { ...alice, score: 10 } }));
    });
    expect(within(screen.getByRole("listitem")).getByText("10")).toBeInTheDocument();
    const pill = await screen.findByTestId("point-change");
    expect(pill).toHaveTextContent("Alice");
    expect(pill).toHaveTextContent("+10");
  });

  it("pops a -N pill when a team's score goes down (wrong buzz)", async () => {
    const bravo = makeTeam({ id: "t2", name: "Bravo", score: 5 });
    setHydrate({
      game: makeActiveGame({ status: "playing", round_number: 1 }),
      teams: [bravo],
      rounds: [],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });

    act(() => {
      fireTeam(makePayload("game_teams", "UPDATE", { new: { ...bravo, score: 2 } }));
    });
    const pill = await screen.findByTestId("point-change");
    expect(pill).toHaveTextContent("Bravo");
    expect(pill).toHaveTextContent("-3");
  });

  it("masks song title and artist while no token is claimed", async () => {
    setSongFetch({
      id: "song-1",
      title: "Careless Whisper",
      artist: "George Michael",
      youtube_id: "izGwDsrQ1eQ",
    });
    setHydrate({
      game: makeActiveGame({ status: "playing", current_round_id: "round-1" }),
      teams: [makeTeam({ id: "t1", name: "Alpha" })],
      rounds: [
        makeRound({
          id: "round-1",
          song_id: "song-1",
          title_claimed_by: null,
          artist_claimed_by: null,
        }),
      ],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    const titleRow = await screen.findByTestId("display-reveal-title");
    const artistRow = await screen.findByTestId("display-reveal-artist");
    expect(titleRow).toHaveAttribute("data-revealed", "false");
    expect(artistRow).toHaveAttribute("data-revealed", "false");
  });

  it("reveals the song title once the title token is claimed", async () => {
    setSongFetch({
      id: "song-1",
      title: "Careless Whisper",
      artist: "George Michael",
      youtube_id: "izGwDsrQ1eQ",
    });
    setHydrate({
      game: makeActiveGame({ status: "playing", current_round_id: "round-1" }),
      teams: [makeTeam({ id: "t1", name: "Alpha" })],
      rounds: [
        makeRound({
          id: "round-1",
          song_id: "song-1",
          title_claimed_by: "t1",
          artist_claimed_by: null,
        }),
      ],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    await waitFor(() =>
      expect(screen.getByTestId("display-reveal-title")).toHaveTextContent("Careless Whisper"),
    );
    expect(screen.getByTestId("display-reveal-title")).toHaveAttribute("data-revealed", "true");
    expect(screen.getByTestId("display-reveal-artist")).toHaveAttribute("data-revealed", "false");
    // A normal round: no Soundtrack sign, and the answer card keeps its plain look.
    expect(screen.queryByTestId("soundtrack-badge")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Song reveal").className).not.toMatch(/revealPanelSoundtrack/);
    // The song comes from the game-scoped RPC (mig 053), for this game's code.
    expect(supabaseMock.rpc).toHaveBeenCalledWith("round_song", {
      p_game_code: "ABCDEF",
      p_song_id: "song-1",
    });
  });

  it("retries a failed song-metadata fetch so the reveal recovers within the round", async () => {
    // F-P1-7: a transient failure on the per-round songs fetch used to blank
    // the reveal for the whole round because the effect never re-ran. The
    // bounded backoff retry must recover it without any state change.
    vi.useFakeTimers();
    try {
      setSongFetch({
        id: "song-1",
        title: "Careless Whisper",
        artist: "George Michael",
        youtube_id: "izGwDsrQ1eQ",
      });
      setSongFetchFailures(1);
      setHydrate({
        game: makeActiveGame({ status: "playing", current_round_id: "round-1" }),
        teams: [makeTeam({ id: "t1", name: "Alpha" })],
        rounds: [
          makeRound({
            id: "round-1",
            song_id: "song-1",
            title_claimed_by: "t1",
            artist_claimed_by: null,
          }),
        ],
      });
      renderAt("/display/ABCDEF");
      await act(async () => {
        await fireSubscribed();
      });
      // The first attempt failed, so the claimed title is still masked.
      expect(screen.getByTestId("display-reveal-title")).toHaveAttribute("data-revealed", "false");
      // The first backoff retry (500ms) lands and fills the reveal.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(screen.getByTestId("display-reveal-title")).toHaveTextContent("Careless Whisper");
      expect(screen.getByTestId("display-reveal-title")).toHaveAttribute("data-revealed", "true");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reveals the film name (artist), not the song title, on a soundtrack round", async () => {
    setSongFetch({
      id: "song-1",
      title: "He's a Pirate",
      artist: "Pirates of the Caribbean",
      youtube_id: "izGwDsrQ1eQ",
      is_soundtrack: true,
    });
    setHydrate({
      game: makeActiveGame({ status: "playing", current_round_id: "round-1" }),
      teams: [makeTeam({ id: "t1", name: "Alpha" })],
      rounds: [
        makeRound({
          id: "round-1",
          song_id: "song-1",
          title_claimed_by: "t1",
          artist_claimed_by: "t1",
        }),
      ],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    // The single 🎬 reveal row shows the film name (artist); there is no
    // separate artist row, and the song title is never shown on the display.
    await waitFor(() =>
      expect(screen.getByTestId("display-reveal-title")).toHaveTextContent(
        "Pirates of the Caribbean",
      ),
    );
    expect(screen.queryByTestId("display-reveal-artist")).not.toBeInTheDocument();
    expect(screen.queryByText("He's a Pirate")).not.toBeInTheDocument();
    // The Soundtrack sign is the answer card's own heading (big, for the room),
    // not a separate pill above the card, and the card takes the orange look.
    const card = screen.getByLabelText("Song reveal");
    const badge = within(card).getByTestId("soundtrack-badge");
    expect(badge.className).toMatch(/heading/);
    expect(card.firstElementChild?.contains(badge)).toBe(true);
    expect(card.className).toMatch(/revealPanelSoundtrack/);
    expect(screen.getAllByTestId("soundtrack-badge")).toHaveLength(1);
  });
});

describe("DisplayPage Song loading…", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function playingRound(round: number) {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const game = makeActiveGame({
      status: "playing",
      round_number: round,
      current_round_id: `r${round}`,
    });
    setHydrate({
      game,
      teams: [makeTeam({ id: "t1", name: "Alice" })],
      rounds: [makeRound({ id: `r${round}`, round_number: round })],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    await screen.findByText(`Round ${round}`);
    return game;
  }

  async function wait(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  it("shows in the round's timer slot after song_loading and hides on song_playing", async () => {
    await playingRound(4);
    act(() => fireBroadcast("song_loading", { round_number: 4 }));
    await wait(SONG_LOADING_SHOW_DELAY_MS);
    const line = screen.getByTestId("display-song-loading");
    expect(line).toHaveTextContent("Song loading…");
    expect(line.parentElement?.className).toMatch(/_timerSlot_/);
    act(() => fireBroadcast("song_playing", { round_number: 4 }));
    expect(line).toHaveTextContent("");
  });

  it("gives the slot back to the answer countdown when a team buzzes", async () => {
    const game = await playingRound(4);
    act(() => fireBroadcast("song_loading", { round_number: 4 }));
    await wait(SONG_LOADING_SHOW_DELAY_MS);
    expect(screen.getByTestId("display-song-loading")).toHaveTextContent("Song loading…");
    const locked: ActiveGame = {
      ...game,
      buzzed_team_id: "t1",
      buzz_attempt_id: 1,
      locked_at: new Date().toISOString(),
    };
    act(() => fireGame(makePayload("active_games", "UPDATE", { new: locked, old: game })));
    expect(screen.queryByTestId("display-song-loading")).toBeNull();
    expect(screen.getByRole("timer", { name: /time remaining/i })).toBeInTheDocument();
  });

  it("shows nothing for another round or with no signal", async () => {
    await playingRound(4);
    await wait(SONG_LOADING_SHOW_DELAY_MS);
    expect(screen.getByTestId("display-song-loading")).toHaveTextContent("");
    act(() => fireBroadcast("song_loading", { round_number: 5 }));
    await wait(SONG_LOADING_SHOW_DELAY_MS);
    expect(screen.getByTestId("display-song-loading")).toHaveTextContent("");
  });
});

describe("DisplayPage scoreboard layout", () => {
  function makeTeams(specs: Array<{ name: string; score: number }>) {
    return specs.map((s, i) =>
      makeTeam({
        id: `t${i + 1}`,
        name: s.name,
        score: s.score,
        joined_at: `2026-05-05T12:00:${String(i).padStart(2, "0")}.000Z`,
      }),
    );
  }

  async function renderBoard(teams: ReturnType<typeof makeTeams>) {
    setHydrate({
      game: makeActiveGame({ status: "playing", round_number: 1 }),
      teams,
      rounds: [],
    });
    const utils = renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    return utils;
  }

  it("keeps a small board in one normal-density column", async () => {
    const { container } = await renderBoard(
      makeTeams([
        { name: "Aa", score: 30 },
        { name: "Bb", score: 20 },
        { name: "Cc", score: 0 },
      ]),
    );
    expect(container.querySelector("main")).toHaveAttribute("data-density", "normal");
    expect((container.querySelector("ol") as HTMLElement).style.getPropertyValue("--rows")).toBe(
      "3",
    );
  });

  it("caps the board at the top 5 teams and stays a single normal-density column", async () => {
    const { container } = await renderBoard(
      makeTeams(Array.from({ length: 12 }, (_, i) => ({ name: `T${i + 1}`, score: 100 - i }))),
    );
    // Issue #179: only the top 5 render, so the board never leaves a single
    // "normal"-density column no matter how many teams joined.
    const rows = container.querySelectorAll("li[data-team-id]");
    expect(rows).toHaveLength(5);
    expect(container.querySelector("main")).toHaveAttribute("data-density", "normal");
    expect((container.querySelector("ol") as HTMLElement).style.getPropertyValue("--rows")).toBe(
      "5",
    );
    // The five shown are the five highest scorers, in order.
    const names = [...rows].map((r) => r.querySelector("span:nth-child(2)")?.textContent);
    expect(names).toEqual(["T1", "T2", "T3", "T4", "T5"]);
  });

  it("gives tied teams the same dense rank (matches the final screen)", async () => {
    const { container } = await renderBoard(
      makeTeams([
        { name: "Aa", score: 30 }, // rank 1
        { name: "Bb", score: 20 }, // rank 2
        { name: "Cc", score: 20 }, // rank 2 (tied on score)
        { name: "Dd", score: 10 }, // rank 3 (dense: next distinct score is +1)
      ]),
    );
    const rows = [...container.querySelectorAll("li[data-team-id]")];
    // Dense ranking: tied teams share a place and the next score is +1, so the
    // board reads 1,2,2,3 — the same numbering the EndScreen uses, so ranks
    // don't visibly renumber the instant the game ends.
    expect(rows.map((r) => r.getAttribute("data-rank"))).toEqual(["1", "2", "2", "3"]);
    expect(rows.map((r) => r.querySelector("span:first-child")?.textContent)).toEqual([
      "1",
      "2",
      "2",
      "3",
    ]);
  });

  it("shows a '+N more teams' hint when more than 5 teams are playing", async () => {
    await renderBoard(
      makeTeams(Array.from({ length: 8 }, (_, i) => ({ name: `T${i + 1}`, score: 100 - i }))),
    );
    // 8 teams -> 3 are off the board.
    expect(screen.getByTestId("more-teams")).toHaveTextContent("+3 more teams playing");
  });

  it("uses the singular 'team' in the hint when exactly one team is off the board", async () => {
    await renderBoard(
      makeTeams(Array.from({ length: 6 }, (_, i) => ({ name: `T${i + 1}`, score: 100 - i }))),
    );
    expect(screen.getByTestId("more-teams")).toHaveTextContent("+1 more team playing");
  });

  it("omits the more-teams hint at exactly 5 teams", async () => {
    await renderBoard(
      makeTeams(Array.from({ length: 5 }, (_, i) => ({ name: `T${i + 1}`, score: 100 - i }))),
    );
    expect(screen.queryByTestId("more-teams")).not.toBeInTheDocument();
    expect(screen.getByText("T5")).toBeInTheDocument();
  });

  it("orders teams by score so the podium is the top three scorers", async () => {
    const { container } = await renderBoard(
      makeTeams([
        { name: "Low", score: 5 },
        { name: "High", score: 40 },
        { name: "Mid", score: 20 },
        { name: "Zero", score: 0 },
      ]),
    );
    const names = [...container.querySelectorAll("li[data-team-id] span:first-child + span")].map(
      (el) => el.textContent,
    );
    expect(names).toEqual(["High", "Mid", "Low", "Zero"]);
  });
});

// T4.11 / I-FinalBoard: the display keeps a readable final scoreboard under the
// "gone" banner instead of collapsing to a bare line the moment the game rows
// are deleted (End game or the expiry sweep).
describe("DisplayPage final board (I-FinalBoard)", () => {
  it("keeps the final scoreboard under the gone banner after the game row is deleted", async () => {
    setHydrate({
      game: makeActiveGame({ status: "playing", round_number: 3 }),
      teams: [
        makeTeam({ id: "t1", name: "Alice", score: 12 }),
        makeTeam({ id: "t2", name: "Bob", score: 5 }),
      ],
      rounds: [],
    });
    const { container } = renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    await waitFor(() => expect(screen.getByText("Alice")).toBeInTheDocument());

    act(() => {
      fireGame(makePayload<ActiveGame>("active_games", "DELETE", { old: { game_code: "ABCDEF" } }));
    });

    expect(screen.getByText(/game has ended or expired/i)).toBeInTheDocument();
    expect(screen.getByText(/final results/i)).toBeInTheDocument();
    expect(screen.getAllByText("Alice").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Bob").length).toBeGreaterThan(0);
    // The podium under the banner still fits the frame.
    expect(container.querySelector("[data-fit]")).not.toBeNull();
  });

  it("shows only the banner when the display opened onto an already-swept game", async () => {
    setHydrate({ game: null, teams: [], rounds: [] });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    await waitFor(() => expect(screen.getByText(/game has ended or expired/i)).toBeInTheDocument());
    expect(screen.queryByText(/final results/i)).not.toBeInTheDocument();
  });

  it("keeps every team on the podium while the post-end sweep deletes team rows", async () => {
    setHydrate({
      game: makeActiveGame({ status: "ended" }),
      teams: [
        makeTeam({ id: "t1", name: "Alice", score: 12 }),
        makeTeam({ id: "t2", name: "Bob", score: 5 }),
      ],
      rounds: [],
    });
    renderAt("/display/ABCDEF");
    await act(async () => {
      await fireSubscribed();
    });
    expect(screen.getByText(/final results/i)).toBeInTheDocument();
    expect(screen.getAllByText("Bob").length).toBeGreaterThan(0);

    // The sweep begins pruning team rows before the game row. The live board
    // would lose Bob; the snapshot keeps the full podium.
    act(() => {
      fireTeam(makePayload<Team>("game_teams", "DELETE", { old: { id: "t2" } }));
    });
    expect(screen.getAllByText("Bob").length).toBeGreaterThan(0);
  });
});
