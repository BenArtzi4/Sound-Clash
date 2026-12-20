import { describe, expect, it } from "vitest";
import {
  SONG_LOADING_FAIL_OPEN_MS,
  SONG_LOADING_SHOW_DELAY_MS,
  readSongSignal,
  songLoadingState,
  type SongSignal,
} from "./songLoading";

const T0 = 1_000_000;
const loading = (round: number, at = T0): SongSignal => ({ event: "song_loading", round, at });
const playing = (round: number, at = T0): SongSignal => ({ event: "song_playing", round, at });
const live = { roundNumber: 3, playing: true, locked: false, dismissed: false };

describe("readSongSignal", () => {
  it("reads both events with a round number", () => {
    expect(readSongSignal("song_loading", { round_number: 3 }, T0)).toEqual(loading(3));
    expect(readSongSignal("song_playing", { round_number: 3 }, T0)).toEqual(playing(3));
  });

  it.each([
    ["an unknown event", "song_done", { round_number: 3 }],
    ["no payload", "song_loading", undefined],
    ["a missing round", "song_loading", {}],
    ["a string round", "song_loading", { round_number: "3" }],
    ["a fractional round", "song_loading", { round_number: 2.5 }],
    ["round 0", "song_loading", { round_number: 0 }],
    ["a negative round", "song_loading", { round_number: -1 }],
    ["an absurd round", "song_loading", { round_number: 1e9 }],
  ])("ignores %s", (_name, event, payload) => {
    expect(readSongSignal(event, payload, T0)).toBeNull();
  });
});

describe("songLoadingState", () => {
  const shownAt = T0 + SONG_LOADING_SHOW_DELAY_MS;

  it("shows nothing without a signal (an old host bundle sends none)", () => {
    expect(songLoadingState(null, live, T0 + 5000)).toEqual({ visible: false, recheckAt: null });
  });

  it("shows only after 2 s of waiting (the maintainer's pick, 20 Dec 2026)", () => {
    expect(SONG_LOADING_SHOW_DELAY_MS).toBe(2_000);
    expect(songLoadingState(loading(3), live, T0 + 1_500).visible).toBe(false);
    expect(songLoadingState(loading(3), live, T0 + 1_999).visible).toBe(false);
    expect(songLoadingState(loading(3), live, T0 + 2_000).visible).toBe(true);
  });

  it("waits out the show delay first, so fast starts do not flash it", () => {
    expect(songLoadingState(loading(3), live, T0 + 200)).toEqual({
      visible: false,
      recheckAt: shownAt,
    });
  });

  it("shows between song_loading and the fail-open timer for the current round", () => {
    expect(songLoadingState(loading(3), live, shownAt)).toEqual({
      visible: true,
      recheckAt: T0 + SONG_LOADING_FAIL_OPEN_MS,
    });
  });

  it("hides on the fail-open timer when song_playing never comes", () => {
    expect(songLoadingState(loading(3), live, T0 + SONG_LOADING_FAIL_OPEN_MS)).toEqual({
      visible: false,
      recheckAt: null,
    });
  });

  it("hides on song_playing for the round", () => {
    expect(songLoadingState(playing(3), live, shownAt)).toEqual({
      visible: false,
      recheckAt: null,
    });
  });

  it("ignores song_loading for another round", () => {
    expect(songLoadingState(loading(4), live, shownAt).visible).toBe(false);
    expect(songLoadingState(loading(2), live, shownAt).visible).toBe(false);
  });

  it("hides on a new round", () => {
    const next = { ...live, roundNumber: 4 };
    expect(songLoadingState(loading(3), next, shownAt)).toEqual({
      visible: false,
      recheckAt: null,
    });
  });

  it("shows once the round arrives after its song_loading", () => {
    const before = { ...live, roundNumber: 2 };
    expect(songLoadingState(loading(3), before, shownAt).visible).toBe(false);
    expect(songLoadingState(loading(3), live, shownAt).visible).toBe(true);
  });

  it("hides while a team holds the buzz", () => {
    expect(songLoadingState(loading(3), { ...live, locked: true }, shownAt)).toEqual({
      visible: false,
      recheckAt: null,
    });
  });

  it("stays hidden once a buzz dismissed it, even after the lock clears", () => {
    expect(songLoadingState(loading(3), { ...live, dismissed: true }, shownAt)).toEqual({
      visible: false,
      recheckAt: null,
    });
  });

  it("hides when the game is not playing", () => {
    expect(songLoadingState(loading(3), { ...live, playing: false }, shownAt).visible).toBe(false);
  });

  it("hides when the round is unknown", () => {
    expect(songLoadingState(loading(3), { ...live, roundNumber: undefined }, shownAt).visible).toBe(
      false,
    );
  });

  it("treats a clock that reads before the signal as still in the show delay", () => {
    expect(songLoadingState(loading(3), live, T0 - 30_000)).toEqual({
      visible: false,
      recheckAt: shownAt,
    });
  });
});
