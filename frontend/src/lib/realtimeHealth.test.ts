import { afterEach, describe, expect, it } from "vitest";
import { realtimeErrorReason, trackPageLifecycle } from "./realtimeHealth";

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
});
