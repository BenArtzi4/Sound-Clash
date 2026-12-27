import { createClient } from "@supabase/supabase-js";
import { env } from "./env";

// How often realtime-js checks that its socket is alive. It sends a heartbeat
// this long after the last answer and waits this long again for the reply, so
// a socket that died without closing (no close frame, no error: a phone on a
// poor link, a home router that dropped the connection) is noticed between one
// and two intervals later. The library's default is 25 s, i.e. 25-50 s of a
// page that says "subscribed" and hears nothing. In the week to 27 December
// 2026 that was behind 9 of 13 stuck-buzzer warnings, and one host could not
// see a real buzz for 20 s. At 10 s the dead socket is found in 10-20 s and
// rejoined about 3 s later. Not shorter: the library's join timeout is also
// 10 s, so this asks no more of a slow link than joining already does.
// Heartbeats are not billed Realtime messages (database changes, Broadcast and
// Presence are). The same option also sets realtime-js's idle disconnect
// (2 x this) for a client with no channels, which a new channel cancels.
export const REALTIME_HEARTBEAT_MS = 10_000;

export const supabase = createClient(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_ANON_KEY, {
  realtime: { params: { eventsPerSecond: 10 }, heartbeatIntervalMs: REALTIME_HEARTBEAT_MS },
  auth: { persistSession: false, autoRefreshToken: false },
});

export type { RealtimeChannel } from "@supabase/supabase-js";
