import { StrictMode } from "react";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtistPickStatus } from "../lib/types";

const artists = vi.hoisted(() => ({ fetchArtistPickStatus: vi.fn() }));
vi.mock("../lib/artists", () => artists);

import { useArtistPickStatus } from "./useArtistPickStatus";

// Made-up answers; the numbers are test data, not the game's rule.
const NONE: ArtistPickStatus = { ready: false, level: 0, levels: 6, minArtists: 3 };
const SOME: ArtistPickStatus = { ready: false, level: 2, levels: 6, minArtists: 3 };
const MORE: ArtistPickStatus = { ready: false, level: 4, levels: 6, minArtists: 3 };
const READY: ArtistPickStatus = { ready: true, level: 6, levels: 6, minArtists: 3 };

interface Question {
  keys: string[];
  resolve: (status: ArtistPickStatus) => void;
  reject: (err: unknown) => void;
}

let questions: Question[] = [];

function asked(i: number): Set<string> {
  return new Set(questions[i]!.keys);
}

type Keys = readonly string[] | null;

function renderStatus(keys: Keys, strict = false) {
  return renderHook(({ keys }: { keys: Keys }) => useArtistPickStatus(keys), {
    initialProps: { keys },
    wrapper: strict ? StrictMode : undefined,
  });
}

async function answer(i: number, status: ArtistPickStatus) {
  await act(async () => {
    questions[i]!.resolve(status);
  });
}

async function fail(i: number) {
  await act(async () => {
    questions[i]!.reject(new Error("network down"));
  });
}

async function wait(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

// Mounted with the first keys and answered, so later changes are debounced.
async function answered(keys: readonly string[], status: ArtistPickStatus) {
  const view = renderStatus([]);
  await answer(0, NONE);
  if (keys.length > 0) {
    view.rerender({ keys });
    await wait(150);
    await answer(questions.length - 1, status);
  }
  return view;
}

beforeEach(() => {
  vi.useFakeTimers();
  questions = [];
  artists.fetchArtistPickStatus.mockReset();
  artists.fetchArtistPickStatus.mockImplementation(
    (keys: readonly string[]) =>
      new Promise<ArtistPickStatus>((resolve, reject) => {
        questions.push({ keys: [...keys], resolve, reject });
      }),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useArtistPickStatus", () => {
  it("makes no call while the keys are null", async () => {
    const { result } = renderStatus(null);
    await wait(1000);
    expect(questions).toHaveLength(0);
    expect(result.current).toMatchObject({
      status: null,
      pending: false,
      failed: false,
      ready: false,
    });
  });

  it("asks at once for the first keys, also after null", async () => {
    const { result, rerender } = renderStatus(null);
    rerender({ keys: [] });
    expect(questions).toHaveLength(1);
    expect(asked(0)).toEqual(new Set());
    expect(result.current).toMatchObject({
      status: null,
      pending: true,
      failed: false,
      ready: false,
    });
    await answer(0, NONE);
    expect(result.current).toMatchObject({
      status: NONE,
      pending: false,
      failed: false,
      ready: false,
    });
  });

  it("asks once, 150 ms after the last of three quick changes", async () => {
    const { rerender } = await answered([], NONE);
    rerender({ keys: ["zed"] });
    await wait(100);
    rerender({ keys: ["zed", "salt"] });
    await wait(100);
    rerender({ keys: ["zed", "salt", "lamp"] });
    await wait(149);
    expect(questions).toHaveLength(1);
    await wait(1);
    expect(questions).toHaveLength(2);
    expect(asked(1)).toEqual(new Set(["zed", "salt", "lamp"]));
  });

  it("is pending from a change until its answer", async () => {
    const { result, rerender } = await answered([], NONE);
    rerender({ keys: ["zed"] });
    expect(result.current.pending).toBe(true);
    expect(result.current.status).toEqual(NONE);
    await wait(150);
    expect(result.current.pending).toBe(true);
    await answer(1, SOME);
    expect(result.current).toMatchObject({
      status: SOME,
      pending: false,
      failed: false,
      ready: false,
    });
  });

  it("drops an answer that is older than the last question", async () => {
    const { result, rerender } = await answered(["zed"], SOME);
    rerender({ keys: ["zed", "salt"] });
    await wait(150);
    rerender({ keys: ["zed", "salt", "lamp"] });
    await wait(150);
    expect(questions).toHaveLength(4);
    await answer(2, MORE);
    expect(result.current.status).toEqual(SOME);
    expect(result.current.pending).toBe(true);
    await answer(3, READY);
    expect(result.current).toMatchObject({
      status: READY,
      pending: false,
      failed: false,
      ready: true,
    });
  });

  it("asks again for A after changing away while its first request is in flight", async () => {
    const { result, rerender } = await answered([], NONE);
    rerender({ keys: ["zed"] });
    await wait(150);
    rerender({ keys: ["salt"] });
    rerender({ keys: ["zed"] });
    await wait(150);
    expect(questions).toHaveLength(3);
    expect(asked(1)).toEqual(asked(2));
    await answer(2, SOME);
    await answer(1, READY);
    expect(result.current.status).toEqual(SOME);
    expect(result.current.pending).toBe(false);
  });

  it("drops an old answer that lands after the newest one", async () => {
    const { result, rerender } = await answered(["zed"], SOME);
    rerender({ keys: ["zed", "salt"] });
    await wait(150);
    rerender({ keys: ["zed", "salt", "lamp"] });
    await wait(150);
    await answer(3, READY);
    await answer(2, MORE);
    expect(result.current).toMatchObject({
      status: READY,
      pending: false,
      failed: false,
      ready: true,
    });
  });

  it("keeps the last status and sets failed when the call fails", async () => {
    const { result, rerender } = await answered(["zed"], SOME);
    rerender({ keys: ["zed", "salt"] });
    await wait(150);
    await fail(2);
    expect(result.current).toMatchObject({
      status: SOME,
      pending: false,
      failed: true,
      ready: false,
    });
  });

  it("clears failed on the next change and asks again", async () => {
    const { result, rerender } = await answered(["zed"], SOME);
    rerender({ keys: ["zed", "salt"] });
    await wait(150);
    await fail(2);
    rerender({ keys: ["zed", "salt", "lamp"] });
    expect(result.current.failed).toBe(false);
    expect(result.current.pending).toBe(true);
    await wait(150);
    expect(questions).toHaveLength(4);
    await answer(3, MORE);
    expect(result.current).toMatchObject({
      status: MORE,
      pending: false,
      failed: false,
      ready: false,
    });
  });

  it("clears readiness while adding or removing a key after a ready answer", async () => {
    const { result, rerender } = await answered(["zed", "salt"], READY);
    rerender({ keys: ["zed", "salt", "lamp"] });
    expect(result.current.ready).toBe(false);
    expect(result.current.pending).toBe(true);
    rerender({ keys: ["zed"] });
    expect(result.current.ready).toBe(false);
  });

  it("stays unready while pending after a not-ready answer", async () => {
    const { result, rerender } = await answered(["zed"], SOME);
    rerender({ keys: ["zed", "salt"] });
    expect(result.current.pending).toBe(true);
    expect(result.current.ready).toBe(false);
  });

  it("checks again after returning to a previously answered set", async () => {
    const { result, rerender } = await answered(["zed"], SOME);
    rerender({ keys: ["zed", "salt"] });
    await wait(100);
    rerender({ keys: ["zed"] });
    expect(result.current.pending).toBe(true);
    await wait(150);
    expect(questions).toHaveLength(3);
    expect(asked(2)).toEqual(new Set(["zed"]));
    await answer(2, MORE);
    expect(result.current).toMatchObject({
      status: MORE,
      pending: false,
      failed: false,
      ready: false,
    });
  });

  it("drops a call in flight for other keys once the keys are back", async () => {
    const { result, rerender } = await answered(["zed"], SOME);
    rerender({ keys: ["zed", "salt"] });
    await wait(150);
    rerender({ keys: ["zed"] });
    await answer(2, READY);
    expect(result.current).toMatchObject({ status: SOME, pending: true, ready: false });
    await wait(150);
    expect(questions).toHaveLength(4);
    await answer(3, SOME);
    expect(result.current).toMatchObject({
      status: SOME,
      pending: false,
      failed: false,
      ready: false,
    });
  });

  it("makes no new call for a new array with the same members", async () => {
    const { result, rerender } = await answered(["zed", "salt"], SOME);
    rerender({ keys: ["salt", "zed"] });
    rerender({ keys: ["zed", "salt", "zed"] });
    expect(result.current.pending).toBe(false);
    await wait(1000);
    expect(questions).toHaveLength(2);
    expect(result.current).toMatchObject({
      status: SOME,
      pending: false,
      failed: false,
      ready: false,
    });
  });

  it("asks once under StrictMode and never shows an old answer", async () => {
    const { result, rerender } = renderStatus([], true);
    expect(questions).toHaveLength(1);
    await answer(0, NONE);
    expect(result.current.status).toEqual(NONE);
    rerender({ keys: ["zed"] });
    await wait(150);
    rerender({ keys: ["zed", "salt"] });
    await wait(150);
    expect(questions).toHaveLength(3);
    await answer(2, MORE);
    await answer(1, SOME);
    expect(result.current).toMatchObject({
      status: MORE,
      pending: false,
      failed: false,
      ready: false,
    });
  });

  it("stops asking and ignores late answers after unmount", async () => {
    const { result, rerender, unmount } = await answered([], NONE);
    rerender({ keys: ["zed"] });
    await wait(150);
    rerender({ keys: ["zed", "salt"] });
    const shown = result.current;
    unmount();
    await wait(1000);
    expect(questions).toHaveLength(2);
    await answer(1, READY);
    expect(result.current).toBe(shown);
  });
});
