import { describe, expect, it, vi } from "vitest";

// Mutable fake env + fake Faro/OTel, created at hoist time so the vi.mock
// factories (hoisted) and the test bodies share the same objects. We toggle
// envMock.VITE_FARO_URL + call _resetTelemetry()/initTelemetry() to flip the
// module between enabled and disabled — no module resets or env stubs needed.
// (The Faro SDK is dynamically imported by initTelemetry; vi.mock intercepts
// dynamic imports too, so the fakes still apply.)
const h = vi.hoisted(() => {
  const makeSpan = () => ({ setAttribute: vi.fn(), setStatus: vi.fn(), end: vi.fn() });
  const startSpan = vi.fn<
    (name: string, options?: { startTime?: number }) => ReturnType<typeof makeSpan>
  >(() => makeSpan());
  const tracer = { startSpan };
  const otel = {
    trace: { getTracer: vi.fn(() => tracer), setSpan: vi.fn((ctx: unknown) => ctx) },
    context: { active: vi.fn(() => ({})) },
  };
  const pushEvent = vi.fn();
  const pushLog = vi.fn();
  const setView = vi.fn();
  const faro = { api: { getOTEL: vi.fn(() => otel), pushEvent, pushLog, setView } };
  const initializeFaro = vi.fn(() => faro);
  const envMock: {
    VITE_SUPABASE_URL: string;
    VITE_SUPABASE_ANON_KEY: string;
    VITE_API_URL: string;
    VITE_SENTRY_DSN: string | undefined;
    VITE_FARO_URL: string | undefined;
  } = {
    VITE_SUPABASE_URL: "http://localhost:54321",
    VITE_SUPABASE_ANON_KEY: "anon-test",
    VITE_API_URL: "http://localhost:8000",
    VITE_SENTRY_DSN: undefined,
    VITE_FARO_URL: undefined,
  };
  return { makeSpan, startSpan, otel, pushEvent, pushLog, setView, faro, initializeFaro, envMock };
});

vi.mock("./env", () => ({ env: h.envMock }));
vi.mock("@grafana/faro-web-sdk", () => ({
  initializeFaro: h.initializeFaro,
  getWebInstrumentations: () => [],
  LogLevel: { INFO: "info", WARN: "warn", ERROR: "error" },
}));
vi.mock("@grafana/faro-web-tracing", () => ({
  TracingInstrumentation: class {},
}));

import * as tele from "./telemetry";

const FARO_URL = "https://faro-collector-test.grafana.net/collect/abc";

async function enable() {
  h.envMock.VITE_FARO_URL = FARO_URL;
  tele._resetTelemetry();
  await tele.initTelemetry();
}

async function disable() {
  h.envMock.VITE_FARO_URL = undefined;
  tele._resetTelemetry();
  await tele.initTelemetry();
}

// New spans created since index `i` (mock call history is never cleared, so we
// slice rather than reset — keeps the fake implementations intact).
function spansFrom(i: number) {
  return h.startSpan.mock.results.slice(i).map((r) => r.value);
}
function spanCount() {
  return h.startSpan.mock.results.length;
}

describe("telemetry (disabled — VITE_FARO_URL unset)", () => {
  it("never initializes Faro and reports disabled", async () => {
    h.initializeFaro.mockClear();
    await disable();
    expect(tele.isEnabled()).toBe(false);
    expect(h.initializeFaro).not.toHaveBeenCalled();
  });

  it("tracedRpc passes the resolved value through unchanged", async () => {
    await disable();
    const value = { data: [1], error: null };
    await expect(
      tele.tracedRpc("buzz_in", { game_code: "ABC" }, () => Promise.resolve(value)),
    ).resolves.toBe(value);
  });

  it("tracedRpc rejects with the same error (non-blocking contract)", async () => {
    await disable();
    const err = new Error("boom");
    await expect(tele.tracedRpc("buzz_in", {}, () => Promise.reject(err))).rejects.toBe(err);
  });

  it("tracedFetch passes the response through unchanged", async () => {
    await disable();
    const res = new Response("ok", { status: 200 });
    await expect(tele.tracedFetch("POST", "POST /games", () => Promise.resolve(res))).resolves.toBe(
      res,
    );
  });

  it("all span/log helpers are no-throw no-ops", async () => {
    await disable();
    const before = spanCount();
    expect(() => {
      const song = tele.startSongStart({ game_code: "ABC" });
      song.rpcDone({ roundNumber: 1, songId: "s1", youtubeId: "yt" });
      song.loadIssued();
      song.playing("statechange");
      song.fail("x");
      tele.markBuzzStart("ABC", "team1", 2);
      tele.resolveBuzzE2E("team1", new Date().toISOString());
      tele.failBuzz("team1");
      tele.markScoreStart("ABC", "r1", "title");
      tele.resolveScoreE2E(
        { id: "r1", title_claimed_by: "team", artist_claimed_by: null, ended_at: null },
        new Date().toISOString(),
      );
      tele.failScore("r1", "title");
      tele.recordFanout("game", new Date().toISOString());
      const pi = tele.startPlayerInit();
      pi.apiLoaded(true);
      pi.ready();
      tele.log("error", "msg", { k: "v" });
    }).not.toThrow();
    expect(spanCount()).toBe(before);
  });
});

describe("telemetry (enabled)", () => {
  it("initializes Faro once and reports enabled (idempotent)", async () => {
    h.envMock.VITE_FARO_URL = FARO_URL;
    tele._resetTelemetry();
    const before = h.initializeFaro.mock.calls.length;
    await tele.initTelemetry();
    await tele.initTelemetry();
    expect(h.initializeFaro.mock.calls.length - before).toBe(1);
    expect(tele.isEnabled()).toBe(true);
  });

  it("tracedRpc starts a span, returns the value, and ends the span", async () => {
    await enable();
    const i = spanCount();
    const value = { data: 1, error: null };
    const out = await tele.tracedRpc("award_attempt", { game_code: "ABC" }, () =>
      Promise.resolve(value),
    );
    expect(out).toBe(value);
    const span = spansFrom(i)[0];
    expect(span.setAttribute).toHaveBeenCalledWith("rpc.name", "award_attempt");
    expect(span.setStatus).not.toHaveBeenCalled();
    expect(span.end).toHaveBeenCalledTimes(1);
  });

  it("tracedRpc marks the span errored when the result carries an error", async () => {
    await enable();
    const i = spanCount();
    await tele.tracedRpc("buzz_in", {}, () => Promise.resolve({ error: { message: "nope" } }));
    const span = spansFrom(i)[0];
    expect(span.setStatus).toHaveBeenCalledWith({ code: 2 });
    expect(span.end).toHaveBeenCalled();
  });

  it("tracedRpc ends the span and rethrows on rejection", async () => {
    await enable();
    const i = spanCount();
    const err = new Error("io");
    await expect(tele.tracedRpc("buzz_in", {}, () => Promise.reject(err))).rejects.toBe(err);
    const span = spansFrom(i)[0];
    expect(span.setStatus).toHaveBeenCalledWith({ code: 2 });
    expect(span.end).toHaveBeenCalled();
  });

  it("tracedFetch records status and flags non-2xx", async () => {
    await enable();
    const i = spanCount();
    await tele.tracedFetch("POST", "POST /games/:code/bonus", () =>
      Promise.resolve(new Response("err", { status: 500 })),
    );
    const span = spansFrom(i)[0];
    expect(span.setAttribute).toHaveBeenCalledWith("http.status_code", 500);
    expect(span.setStatus).toHaveBeenCalledWith({ code: 2 });
  });

  it("emits the RPC-to-load span only when the deferred load is issued", async () => {
    await enable();
    const i = spanCount();
    const clock = vi.spyOn(performance, "now");
    try {
      clock.mockReturnValue(100);
      const song = tele.startSongStart({ game_code: "ABC", pick_path: "fallback" });
      clock.mockReturnValue(250);
      song.rpcDone({ roundNumber: 3, songId: "s1", youtubeId: "yt" });
      expect(spansFrom(i)).toHaveLength(2);
      expect(spansFrom(i)[1].end).toHaveBeenCalledWith(performance.timeOrigin + 250);

      clock.mockReturnValue(420);
      song.loadIssued();
      const [parent, rpc, wait, player] = spansFrom(i);
      expect(h.startSpan.mock.calls.slice(i).map(([name]) => name)).toEqual([
        tele.SPAN_OPS.songStart,
        tele.SPAN_OPS.songClickToRpc,
        tele.SPAN_OPS.songRpcToLoad,
        tele.SPAN_OPS.songLoadToPlaying,
      ]);
      expect(h.startSpan.mock.calls[i + 2]?.[1]).toEqual({
        startTime: performance.timeOrigin + 250,
      });
      expect(wait.end).toHaveBeenCalledWith(performance.timeOrigin + 420);
      expect(h.startSpan.mock.calls[i + 3]?.[1]).toEqual({
        startTime: performance.timeOrigin + 420,
      });

      clock.mockReturnValue(650);
      song.playing("poll");
      expect(player.end).toHaveBeenCalledWith(performance.timeOrigin + 650);
      expect(parent.end).toHaveBeenCalledWith(performance.timeOrigin + 650);
      expect(parent.setAttribute).toHaveBeenCalledWith("click_to_playing_ms", 550);
      song.playing("statechange");
      for (const span of [parent, rpc, wait, player]) expect(span.end).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("closes a fallback that times out before it issues any load", async () => {
    await enable();
    const i = spanCount();
    const song = tele.startSongStart({ game_code: "ABC", pick_path: "fallback" });
    song.rpcDone({ roundNumber: 3 });
    song.playing("timeout");
    song.loadIssued();
    const [parent, rpc] = spansFrom(i);
    expect(spansFrom(i)).toHaveLength(2);
    expect(parent.setAttribute).toHaveBeenCalledWith("playing_detection", "timeout");
    expect(parent.setStatus).toHaveBeenCalledWith({ code: 2 });
    expect(parent.end).toHaveBeenCalledTimes(1);
    expect(rpc.end).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "measures overlapping peek and RPC stages when the player finishes first = %s",
    async (playerFirst) => {
      await enable();
      const i = spanCount();
      const clock = vi.spyOn(performance, "now");
      try {
        clock.mockReturnValue(100);
        const song = tele.startSongStart({ game_code: "ABC", pick_path: "peek" });
        clock.mockReturnValue(110);
        song.loadIssued();
        const [parent, rpc, player] = spansFrom(i);
        expect(rpc.end).not.toHaveBeenCalled();
        if (playerFirst) {
          clock.mockReturnValue(150);
          song.playing("statechange");
          expect(player.end).toHaveBeenCalledWith(performance.timeOrigin + 150);
          expect(parent.end).not.toHaveBeenCalled();
          clock.mockReturnValue(300);
          song.rpcDone({ roundNumber: 3, songId: "s1" });
          expect(rpc.end).toHaveBeenCalledWith(performance.timeOrigin + 300);
        } else {
          clock.mockReturnValue(130);
          song.rpcDone({ roundNumber: 3, songId: "s1" });
          expect(rpc.end).toHaveBeenCalledWith(performance.timeOrigin + 130);
          expect(player.end).not.toHaveBeenCalled();
          clock.mockReturnValue(150);
          song.playing("statechange");
        }
        expect(spansFrom(i)).toHaveLength(3);
        expect(parent.setAttribute).toHaveBeenCalledWith("pick_path", "peek");
        expect(parent.setAttribute).toHaveBeenCalledWith("click_to_playing_ms", 50);
        expect(parent.setAttribute).toHaveBeenCalledWith("round_number", 3);
        expect(player.end).toHaveBeenCalledWith(performance.timeOrigin + 150);
        expect(parent.end).toHaveBeenCalledWith(performance.timeOrigin + 150);
        for (const span of spansFrom(i)) expect(span.end).toHaveBeenCalledTimes(1);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each(["timeout", "error"] as const)(
    "records player %s and keeps the RPC completion",
    async (outcome) => {
      await enable();
      const i = spanCount();
      const song = tele.startSongStart({ game_code: "ABC", pick_path: "peek" });
      song.loadIssued();
      song.playing(outcome);
      const [parent, rpc, player] = spansFrom(i);
      expect(parent.setStatus).toHaveBeenCalledWith({ code: 2 });
      expect(parent.end).not.toHaveBeenCalled();
      expect(player.setStatus).toHaveBeenCalledWith({ code: 2 });
      expect(player.end).toHaveBeenCalledTimes(1);
      song.rpcDone({ roundNumber: 3, songId: "s1" });
      expect(rpc.end).toHaveBeenCalledTimes(1);
      if (outcome === "timeout") {
        // A timed-out load keeps the span open for its late outcome.
        expect(parent.end).not.toHaveBeenCalled();
        song.playing("statechange");
      }
      expect(parent.end).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    "handles RPC failure when playback already started = %s",
    async (played) => {
      await enable();
      const i = spanCount();
      const song = tele.startSongStart({ game_code: "ABC", pick_path: "peek" });
      song.loadIssued();
      if (played) song.playing("statechange");
      song.fail("stale_round");

      const [parent, rpc, player] = spansFrom(i);
      expect(spansFrom(i)).toHaveLength(3);
      expect(parent.setAttribute).toHaveBeenCalledWith("error_reason", "stale_round");
      expect(parent.setStatus).toHaveBeenCalledWith({ code: 2 });
      expect(rpc.setStatus).toHaveBeenCalledWith({ code: 2 });
      if (played) expect(player.setStatus).not.toHaveBeenCalled();
      else expect(player.setStatus).toHaveBeenCalledWith({ code: 2 });

      song.rpcDone({ roundNumber: 3 });
      song.playing("statechange");
      for (const span of [parent, rpc, player]) expect(span.end).toHaveBeenCalledTimes(1);
    },
  );

  describe("after the 8 s timeout (the late watch)", () => {
    it("records late_playing_ms and the loaded fraction, and still ends at the timeout", async () => {
      await enable();
      const i = spanCount();
      const clock = vi.spyOn(performance, "now");
      try {
        clock.mockReturnValue(100);
        const song = tele.startSongStart({ game_code: "ABC", pick_path: "peek" });
        clock.mockReturnValue(110);
        song.loadIssued();
        clock.mockReturnValue(300);
        song.rpcDone({ roundNumber: 3, songId: "s1" });
        clock.mockReturnValue(8110);
        song.playing("timeout", { loadedFraction: 0.25 });
        const parent = spansFrom(i)[0];
        expect(parent.setAttribute).toHaveBeenCalledWith("playing_detection", "timeout");
        expect(parent.setAttribute).toHaveBeenCalledWith("loaded_fraction", 0.25);
        expect(parent.end).not.toHaveBeenCalled();

        clock.mockReturnValue(12100);
        song.playing("statechange");
        expect(parent.setAttribute).toHaveBeenCalledWith("late_playing_ms", 12000);
        expect(parent.setAttribute).toHaveBeenCalledWith("late_outcome", "playing");
        expect(parent.setAttribute).not.toHaveBeenCalledWith(
          "click_to_playing_ms",
          expect.anything(),
        );
        expect(parent.end).toHaveBeenCalledExactlyOnceWith(performance.timeOrigin + 8110);
        song.playing("poll");
        expect(parent.end).toHaveBeenCalledTimes(1);
      } finally {
        clock.mockRestore();
      }
    });

    it.each([
      ["a player error", "error"],
      ["the next round", "superseded"],
    ] as const)(
      "ends on %s with that late_outcome and no new error reason",
      async (_n, outcome) => {
        await enable();
        const i = spanCount();
        const song = tele.startSongStart({ game_code: "ABC", pick_path: "peek" });
        song.loadIssued();
        song.rpcDone({ roundNumber: 3 });
        song.playing("timeout");
        const parent = spansFrom(i)[0];
        if (outcome === "error") song.playing("error");
        else song.fail("superseded");
        expect(parent.setAttribute).toHaveBeenCalledWith("late_outcome", outcome);
        expect(parent.setAttribute).not.toHaveBeenCalledWith("error_reason", "superseded");
        expect(parent.end).toHaveBeenCalledTimes(1);
      },
    );

    it("gives up SONG_LATE_WATCH_MS after the timeout", async () => {
      vi.useFakeTimers();
      try {
        await enable();
        const i = spanCount();
        const song = tele.startSongStart({ game_code: "ABC", pick_path: "peek" });
        song.loadIssued();
        song.rpcDone({ roundNumber: 3 });
        song.playing("timeout");
        const parent = spansFrom(i)[0];
        vi.advanceTimersByTime(tele.SONG_LATE_WATCH_MS - 1);
        expect(parent.end).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(parent.setAttribute).toHaveBeenCalledWith("late_outcome", "none");
        expect(parent.end).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("ends when the page is hidden for good, so the span is not lost", async () => {
      await enable();
      const i = spanCount();
      const song = tele.startSongStart({ game_code: "ABC", pick_path: "peek" });
      song.loadIssued();
      song.rpcDone({ roundNumber: 3 });
      song.playing("timeout");
      const parent = spansFrom(i)[0];
      window.dispatchEvent(new Event("pagehide"));
      expect(parent.setAttribute).toHaveBeenCalledWith("late_outcome", "pagehide");
      expect(parent.end).toHaveBeenCalledTimes(1);
    });

    it("waits for a late RPC before it ends", async () => {
      await enable();
      const i = spanCount();
      const song = tele.startSongStart({ game_code: "ABC", pick_path: "peek" });
      song.loadIssued();
      song.playing("timeout");
      song.playing("statechange");
      const parent = spansFrom(i)[0];
      expect(parent.end).not.toHaveBeenCalled();
      song.rpcDone({ roundNumber: 3 });
      expect(parent.end).toHaveBeenCalledTimes(1);
    });
  });

  describe("what a load was (start point, previous state) and its nudges", () => {
    it("records the start point and the state the load was issued over", async () => {
      await enable();
      const i = spanCount();
      const song = tele.startSongStart({ game_code: "ABC", pick_path: "peek" });
      song.loadIssued({ startSeconds: 41, prevState: 2 });
      const parent = spansFrom(i)[0];
      expect(parent.setAttribute).toHaveBeenCalledWith("start_seconds", 41);
      expect(parent.setAttribute).toHaveBeenCalledWith("prev_state", 2);
    });

    it("records a start point of 0, and leaves out a state the player could not give", async () => {
      await enable();
      const i = spanCount();
      const song = tele.startSongStart({ game_code: "ABC", pick_path: "peek" });
      song.loadIssued({ startSeconds: 0, prevState: null });
      const parent = spansFrom(i)[0];
      expect(parent.setAttribute).toHaveBeenCalledWith("start_seconds", 0);
      expect(parent.setAttribute).not.toHaveBeenCalledWith("prev_state", expect.anything());
    });

    it("counts the nudges of a stuck start, and says nothing when there were none", async () => {
      await enable();
      const i = spanCount();
      const nudged = tele.startSongStart({ game_code: "ABC", pick_path: "peek" });
      nudged.loadIssued({ startSeconds: 41, prevState: 1 });
      nudged.rpcDone({ roundNumber: 3 });
      nudged.nudged();
      nudged.nudged();
      nudged.playing("statechange");
      expect(spansFrom(i)[0].setAttribute).toHaveBeenCalledWith("nudges", 2);

      const j = spanCount();
      const healthy = tele.startSongStart({ game_code: "ABC", pick_path: "peek" });
      healthy.loadIssued({ startSeconds: 41, prevState: 1 });
      healthy.rpcDone({ roundNumber: 4 });
      healthy.playing("statechange");
      expect(spansFrom(j)[0].setAttribute).not.toHaveBeenCalledWith("nudges", expect.anything());
    });
  });

  describe("buzz_before_playing", () => {
    it("is false when the song plays before any buzz", async () => {
      await enable();
      const i = spanCount();
      const song = tele.startSongStart({ game_code: "ABC", pick_path: "peek" });
      song.loadIssued();
      song.rpcDone({ roundNumber: 3 });
      song.playing("statechange");
      song.buzzed();
      expect(spansFrom(i)[0].setAttribute).toHaveBeenCalledWith("buzz_before_playing", false);
      expect(spansFrom(i)[0].setAttribute).not.toHaveBeenCalledWith("buzz_before_playing", true);
    });

    it("is true when a buzz held the load before PLAYING", async () => {
      await enable();
      const i = spanCount();
      const song = tele.startSongStart({ game_code: "ABC", pick_path: "peek" });
      song.loadIssued();
      song.rpcDone({ roundNumber: 3 });
      song.buzzed();
      song.playing("statechange");
      expect(spansFrom(i)[0].setAttribute).toHaveBeenCalledWith("buzz_before_playing", true);
    });

    it("counts a buzz during the late watch", async () => {
      await enable();
      const i = spanCount();
      const song = tele.startSongStart({ game_code: "ABC", pick_path: "peek" });
      song.loadIssued();
      song.rpcDone({ roundNumber: 3 });
      song.playing("timeout");
      song.buzzed();
      song.playing("statechange");
      expect(spansFrom(i)[0].setAttribute).toHaveBeenCalledWith("buzz_before_playing", true);
    });
  });

  it("startSongStart records the preloaded flag on the parent span", async () => {
    await enable();
    const i = spanCount();
    const song = tele.startSongStart({ game_code: "ABC" });
    song.rpcDone({ roundNumber: 2, songId: "s1", youtubeId: "yt", preloaded: true });
    song.loadIssued();
    song.playing("statechange");
    // The parent span is the first one startSongStart opened.
    const parent = spansFrom(i)[0];
    expect(parent.setAttribute).toHaveBeenCalledWith("preloaded", true);
  });

  it("startSongStart.fail errors the span", async () => {
    await enable();
    const i = spanCount();
    const song = tele.startSongStart({ game_code: "ABC" });
    song.fail("rpc_failed");
    const span = spansFrom(i)[0];
    expect(span.setStatus).toHaveBeenCalledWith({ code: 2 });
    expect(span.end).toHaveBeenCalled();
  });

  it("buzz e2e: mark then resolve ends the span with an outcome", async () => {
    await enable();
    const i = spanCount();
    tele.markBuzzStart("ABC", "team1", 1);
    const span = spansFrom(i)[0];
    tele.resolveBuzzE2E("team1", new Date().toISOString());
    expect(span.setAttribute).toHaveBeenCalledWith("outcome", "won");
    expect(span.end).toHaveBeenCalled();
  });

  it("buzz e2e: a losing team is marked lost_race", async () => {
    await enable();
    const i = spanCount();
    tele.markBuzzStart("ABC", "team1", 1);
    const span = spansFrom(i)[0];
    tele.resolveBuzzE2E("team2", new Date().toISOString());
    expect(span.setAttribute).toHaveBeenCalledWith("outcome", "lost_race");
  });

  it("buzz e2e: failBuzz closes an open span as errored", async () => {
    await enable();
    const i = spanCount();
    tele.markBuzzStart("ABC", "team1");
    const span = spansFrom(i)[0];
    tele.failBuzz("team1");
    expect(span.setStatus).toHaveBeenCalledWith({ code: 2 });
    expect(span.end).toHaveBeenCalled();
  });

  it("score e2e: mark then resolve ends the matching span only", async () => {
    await enable();
    const i = spanCount();
    tele.markScoreStart("ABC", "r1", "title");
    tele.markScoreStart("ABC", "r1", "artist");
    const [title, artist] = spansFrom(i);
    const row = { id: "r1", title_claimed_by: "team", artist_claimed_by: null, ended_at: null };
    tele.resolveScoreE2E(row, new Date().toISOString());
    expect(title.end).toHaveBeenCalledOnce();
    expect(artist.end).not.toHaveBeenCalled();
    tele.resolveScoreE2E({ ...row, artist_claimed_by: "team" }, new Date().toISOString());
    expect(artist.end).toHaveBeenCalledOnce();
  });

  it("keeps a soundtrack span open until both claims reach the same team", async () => {
    await enable();
    const i = spanCount();
    tele.markScoreStart("ABC", "r1", "soundtrack");
    const span = spansFrom(i)[0];
    const row = { id: "r1", title_claimed_by: "team", artist_claimed_by: null, ended_at: null };
    const ts = new Date().toISOString();
    tele.resolveScoreE2E(row, ts);
    expect(span.end).not.toHaveBeenCalled();
    tele.resolveScoreE2E({ ...row, artist_claimed_by: "team" }, ts);
    expect(span.end).toHaveBeenCalledOnce();
  });

  it("score e2e: failScore closes an open span as errored", async () => {
    await enable();
    const i = spanCount();
    tele.markScoreStart("ABC", "r1", "artist");
    const span = spansFrom(i)[0];
    tele.failScore("r1", "artist");
    expect(span.setStatus).toHaveBeenCalledWith({ code: 2 });
    expect(span.end).toHaveBeenCalled();
  });

  it("recordFanout pushes an event; log pushes a log", async () => {
    await enable();
    tele.recordFanout("round", new Date().toISOString());
    expect(h.pushEvent).toHaveBeenLastCalledWith(
      "realtime_fanout",
      expect.objectContaining({ event_type: "round" }),
    );
    tele.log("warn", "hello", { a: "b" });
    expect(h.pushLog).toHaveBeenLastCalledWith(["hello"], { level: "warn", context: { a: "b" } });
  });

  it("startPlayerInit runs api_load → player_ready and ends the spans", async () => {
    await enable();
    const i = spanCount();
    const pi = tele.startPlayerInit();
    pi.apiLoaded(false);
    pi.ready();
    const spans = spansFrom(i);
    expect(spans.length).toBeGreaterThan(0);
    for (const s of spans) expect(s.end).toHaveBeenCalled();
  });

  it("recovers (stays disabled) when initializeFaro throws", async () => {
    h.initializeFaro.mockImplementationOnce(() => {
      throw new Error("init failed");
    });
    h.envMock.VITE_FARO_URL = FARO_URL;
    tele._resetTelemetry();
    await tele.initTelemetry();
    expect(tele.isEnabled()).toBe(false);
  });
});

describe("telemetry product events (the visitor funnel)", () => {
  it("queues events fired before Faro loads and flushes them in order on init", async () => {
    h.envMock.VITE_FARO_URL = FARO_URL;
    tele._resetTelemetry();
    h.pushEvent.mockClear();
    tele.trackEvent("landing", { view: "/", ref: "producthunt", empty: undefined });
    tele.trackEvent("cta", { id: "home_host" });
    expect(h.pushEvent).not.toHaveBeenCalled();

    await tele.initTelemetry();
    expect(h.pushEvent.mock.calls).toEqual([
      ["landing", { view: "/", ref: "producthunt" }],
      ["cta", { id: "home_host" }],
    ]);
  });

  it("pushes straight through once Faro is up, with every value as a string", async () => {
    await enable();
    h.pushEvent.mockClear();
    tele.trackEvent("game_created", { genres_count: 3, returning: true });
    expect(h.pushEvent).toHaveBeenCalledWith("game_created", {
      genres_count: "3",
      returning: "true",
    });
  });

  it("holds nothing when telemetry is off", async () => {
    await disable();
    h.pushEvent.mockClear();
    tele.trackEvent("landing", { view: "/" });
    h.envMock.VITE_FARO_URL = FARO_URL;
    await tele.initTelemetry();
    expect(h.pushEvent).not.toHaveBeenCalled();
  });

  it("tags later events with the view and sends one view event per route change", async () => {
    await enable();
    h.pushEvent.mockClear();
    h.setView.mockClear();
    tele.trackView("/manager/create");
    tele.trackView("/manager/create");
    tele.trackView("/manager/game/*");
    expect(h.setView.mock.calls).toEqual([
      [{ name: "/manager/create" }],
      [{ name: "/manager/game/*" }],
    ]);
    expect(h.pushEvent.mock.calls).toEqual([
      ["view", { view: "/manager/create" }],
      ["view", { view: "/manager/game/*" }],
    ]);
  });

  it("sets the view reached before Faro loaded once it does", async () => {
    h.envMock.VITE_FARO_URL = FARO_URL;
    tele._resetTelemetry();
    h.setView.mockClear();
    tele.trackView("/join/*");
    await tele.initTelemetry();
    expect(h.setView).toHaveBeenCalledWith({ name: "/join/*" });
  });
});
