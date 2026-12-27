import { describe, expect, it } from "vitest";
import { REALTIME_HEARTBEAT_MS, supabase } from "./supabase";

describe("supabase singleton", () => {
  it("constructs a client", () => {
    expect(supabase).toBeDefined();
    expect(typeof supabase.channel).toBe("function");
    expect(typeof supabase.from).toBe("function");
    expect(typeof supabase.rpc).toBe("function");
  });

  // realtime-js checks its socket with a heartbeat: it sends one this long
  // after the last answer and waits this long again for the reply. With its
  // default of 25 s, a socket that died without closing was only noticed
  // after 25-50 s (production, December 2026), and the game looked frozen.
  it("checks the Realtime socket every 10 seconds", () => {
    expect(REALTIME_HEARTBEAT_MS).toBe(10_000);
    expect(supabase.realtime.heartbeatIntervalMs).toBe(REALTIME_HEARTBEAT_MS);
  });

  it("returns the same instance across imports", async () => {
    const reimport = await import("./supabase");
    expect(reimport.supabase).toBe(supabase);
  });
});
