import { afterEach, describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { realtimeErrorReason, socketTransport, trackPageLifecycle } from "./realtimeHealth";

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (hidden ? "hidden" : "visible"),
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

afterEach(() => setHidden(false));

describe("realtimeErrorReason", () => {
  it("uses the message realtime-js puts on the error", () => {
    expect(realtimeErrorReason(new Error("socket closed: 1006"), "CHANNEL_ERROR")).toBe(
      "socket closed: 1006",
    );
    expect(realtimeErrorReason("heartbeat timeout", "CHANNEL_ERROR")).toBe("heartbeat timeout");
    expect(realtimeErrorReason({ message: "Unauthorized" }, "CHANNEL_ERROR")).toBe("Unauthorized");
  });

  it("falls back to the status when there is no error", () => {
    expect(realtimeErrorReason(undefined, "CLOSED")).toBe("channel closed");
    expect(realtimeErrorReason(undefined, "TIMED_OUT")).toBe("join timed out");
    expect(realtimeErrorReason(new Error("  "), "CHANNEL_ERROR")).toBe("channel error");
    expect(realtimeErrorReason({ message: 42 }, "SOMETHING")).toBe("unknown");
  });

  it("cuts a long server reply", () => {
    const reason = realtimeErrorReason(new Error("x".repeat(400)), "CHANNEL_ERROR");
    expect(reason).toHaveLength(160);
    expect(reason.endsWith("…")).toBe(true);
  });
});

describe("trackPageLifecycle", () => {
  it("reports a visible page that never left", () => {
    let t = 1_000;
    const page = trackPageLifecycle(() => t);
    t = 5_000;
    expect(page.snapshot()).toEqual({
      visibility: "visible",
      hidden_ms: "0",
      online: String(navigator.onLine),
    });
    expect(page.resumedAt()).toBe(0);
    page.dispose();
  });

  it("measures a hidden spell, now and just after the page returns", () => {
    let t = 1_000;
    const page = trackPageLifecycle(() => t);
    setHidden(true);
    t = 31_000;
    expect(page.snapshot()).toMatchObject({ visibility: "hidden", hidden_ms: "30000" });

    setHidden(false);
    expect(page.resumedAt()).toBe(31_000);
    t = 40_000;
    expect(page.snapshot()).toMatchObject({ visibility: "visible", hidden_ms: "30000" });
    // Long after the return the drop has nothing to do with the hide.
    t = 60_000;
    expect(page.snapshot().hidden_ms).toBe("0");
    page.dispose();
  });

  it("counts from mount when the page starts hidden, and stops listening on dispose", () => {
    setHidden(true);
    let t = 2_000;
    const page = trackPageLifecycle(() => t);
    t = 7_000;
    expect(page.snapshot().hidden_ms).toBe("5000");
    page.dispose();
    setHidden(false);
    expect(page.resumedAt()).toBe(0);
  });

  // Production, December 2026: 97 % of the drops had the page in the
  // background or just back from it. The log must tell those from a page that
  // lost its channel while somebody was looking at it.
  describe("dropSnapshot", () => {
    it("calls a drop on a page that never left a foreground drop", () => {
      let t = 1_000;
      const page = trackPageLifecycle(() => t);
      t = 90_000;
      expect(page.dropSnapshot()).toEqual({
        ...page.snapshot(),
        cause: "foreground",
        since_resume_ms: "never",
      });
      page.dispose();
    });

    it("calls a drop on a hidden page a background drop", () => {
      let t = 1_000;
      const page = trackPageLifecycle(() => t);
      setHidden(true);
      t = 6_000;
      expect(page.dropSnapshot()).toMatchObject({
        cause: "background",
        since_resume_ms: "never",
        hidden_ms: "5000",
      });
      page.dispose();
    });

    it("still blames the hide when two 10 s heartbeats were needed to notice", () => {
      let t = 1_000;
      const page = trackPageLifecycle(() => t);
      setHidden(true);
      t = 61_000;
      setHidden(false);
      t = 61_050;
      expect(page.dropSnapshot()).toMatchObject({ cause: "resume", since_resume_ms: "50" });
      // The latest a heartbeat can report a socket that died in the background.
      t = 81_000;
      expect(page.dropSnapshot()).toMatchObject({ cause: "resume", since_resume_ms: "20000" });
      t = 85_999;
      expect(page.dropSnapshot().cause).toBe("resume");
      t = 86_000;
      expect(page.dropSnapshot()).toMatchObject({ cause: "foreground", since_resume_ms: "25000" });
      page.dispose();
    });
  });

  it("adds up only the time the page was on screen", () => {
    let t = 1_000;
    const page = trackPageLifecycle(() => t);
    t = 3_000;
    expect(page.visibleMs()).toBe(2_000);
    setHidden(true);
    t = 33_000;
    expect(page.visibleMs()).toBe(2_000);
    setHidden(false);
    t = 34_000;
    expect(page.visibleMs()).toBe(3_000);
    setHidden(true);
    t = 40_000;
    setHidden(false);
    t = 40_500;
    expect(page.visibleMs()).toBe(3_500);
    page.dispose();
  });
});

describe("socketTransport", () => {
  const realtime = (socket: unknown) => ({ socketAdapter: { getSocket: () => socket } });

  it("names the state of the transport object the library still holds", () => {
    const names = [0, 1, 2, 3, 9].map(
      (readyState) =>
        socketTransport(realtime({ conn: { readyState }, closeWasClean: false })).conn,
    );
    expect(names).toEqual(["connecting", "open", "closing", "closed", "unknown"]);
  });

  it("says when there is no transport object, and whether the close was clean", () => {
    expect(socketTransport(realtime({ conn: null, closeWasClean: true }))).toEqual({
      conn: "none",
      clean_close: "true",
    });
    expect(socketTransport(realtime({ conn: undefined, closeWasClean: false }))).toEqual({
      conn: "none",
      clean_close: "false",
    });
  });

  it("answers unknown, and never throws, when the library's internals are not there", () => {
    const unknown = { conn: "unknown", clean_close: "unknown" };
    const throwing = {
      get socketAdapter(): never {
        throw new Error("gone");
      },
    };
    for (const value of [undefined, null, {}, { socketAdapter: {} }, realtime(null), throwing]) {
      expect(socketTransport(value)).toEqual(unknown);
    }
    // A socket without the two fields is not "no transport": we cannot tell.
    expect(socketTransport(realtime({}))).toEqual(unknown);
  });

  // Fails when an upgrade of realtime-js moves the internals this reads.
  it("can read the installed realtime-js", () => {
    const client = createClient("http://localhost:54321", "anon-key");
    expect(socketTransport(client.realtime)).toEqual({ conn: "none", clean_close: "true" });
  });
});
