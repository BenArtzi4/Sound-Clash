import { createClient } from "@supabase/supabase-js";
import { env } from "./env";
import { REALTIME_HEARTBEAT_MS } from "./realtimeHealth";

export const supabase = createClient(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_ANON_KEY, {
  realtime: { params: { eventsPerSecond: 10 }, heartbeatIntervalMs: REALTIME_HEARTBEAT_MS },
  auth: { persistSession: false, autoRefreshToken: false },
});

export { REALTIME_HEARTBEAT_MS };
export type { RealtimeChannel } from "@supabase/supabase-js";
