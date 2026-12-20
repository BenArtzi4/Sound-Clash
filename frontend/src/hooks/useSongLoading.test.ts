import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SONG_LOADING_FAIL_OPEN_MS,
  SONG_LOADING_SHOW_DELAY_MS,
  type SongSignal,
} from "../lib/songLoading";
import { useSongLoading } from "./useSongLoading";

interface Props {
  signal: SongSignal | null;
  roundNumber: number | undefined;
  playing: boolean;
  locked: boolean;
}

function setup(initial: Props) {
  return renderHook((p: Props) => useSongLoading(p.signal, p), { initialProps: initial });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});

afterEach(() => {
  vi.useRealTimers();
});

const loadingNow = (round: number): SongSignal => ({
  event: "song_loading",
  round,
  at: Date.now(),
});

describe("useSongLoading", () => {
  it("shows after the show delay and hides on the fail-open timer", () => {
    const { result } = setup({
      signal: loadingNow(1),
      roundNumber: 1,
      playing: true,
      locked: false,
    });
    expect(result.current).toBe(false);
    act(() => void vi.advanceTimersByTime(SONG_LOADING_SHOW_DELAY_MS));
    expect(result.current).toBe(true);
    act(() => void vi.advanceTimersByTime(SONG_LOADING_FAIL_OPEN_MS - SONG_LOADING_SHOW_DELAY_MS));
    expect(result.current).toBe(false);
  });

  it("hides on song_playing for the round", () => {
    const props = { signal: loadingNow(1), roundNumber: 1, playing: true, locked: false };
    const { result, rerender } = setup(props);
    act(() => void vi.advanceTimersByTime(SONG_LOADING_SHOW_DELAY_MS));
    expect(result.current).toBe(true);
    rerender({ ...props, signal: { event: "song_playing", round: 1, at: Date.now() } });
    expect(result.current).toBe(false);
  });

  it("hides for good once a buzz lands, even after the lock clears", () => {
    const props = { signal: loadingNow(2), roundNumber: 2, playing: true, locked: false };
    const { result, rerender } = setup(props);
    act(() => void vi.advanceTimersByTime(SONG_LOADING_SHOW_DELAY_MS));
    expect(result.current).toBe(true);
    rerender({ ...props, locked: true });
    expect(result.current).toBe(false);
    rerender({ ...props, locked: false });
    expect(result.current).toBe(false);
  });

  it("a buzz during the show delay keeps it from ever showing", () => {
    const props = { signal: loadingNow(2), roundNumber: 2, playing: true, locked: false };
    const { result, rerender } = setup(props);
    rerender({ ...props, locked: true });
    rerender({ ...props, locked: false });
    act(() => void vi.advanceTimersByTime(SONG_LOADING_SHOW_DELAY_MS));
    expect(result.current).toBe(false);
  });

  it("shows again for the next round's song_loading after a buzz", () => {
    const props = { signal: loadingNow(2), roundNumber: 2, playing: true, locked: true };
    const { result, rerender } = setup(props);
    rerender({ ...props, locked: false, roundNumber: 3, signal: loadingNow(3) });
    act(() => void vi.advanceTimersByTime(SONG_LOADING_SHOW_DELAY_MS));
    expect(result.current).toBe(true);
  });

  it("hides on a new round", () => {
    const props = { signal: loadingNow(1), roundNumber: 1, playing: true, locked: false };
    const { result, rerender } = setup(props);
    act(() => void vi.advanceTimersByTime(SONG_LOADING_SHOW_DELAY_MS));
    expect(result.current).toBe(true);
    rerender({ ...props, roundNumber: 2 });
    expect(result.current).toBe(false);
  });

  it("shows nothing with no signal at all (an old host)", () => {
    const { result } = setup({ signal: null, roundNumber: 1, playing: true, locked: false });
    act(() => void vi.advanceTimersByTime(30_000));
    expect(result.current).toBe(false);
  });

  it("ignores a song_loading for a round that never arrives", () => {
    const { result } = setup({
      signal: loadingNow(5),
      roundNumber: 4,
      playing: true,
      locked: false,
    });
    act(() => void vi.advanceTimersByTime(SONG_LOADING_FAIL_OPEN_MS + 1000));
    expect(result.current).toBe(false);
  });

  it("leaves no timer running after unmount", () => {
    const { unmount } = setup({
      signal: loadingNow(1),
      roundNumber: 1,
      playing: true,
      locked: false,
    });
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
