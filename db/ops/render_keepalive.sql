-- Second keepalive for the Render backend: Postgres itself pings /health.
--
-- Render's free service sleeps after 15 minutes without a request. The first
-- pinger is cron-job.org (every 10 minutes, on the 0s). Render's edge refused it
-- for hours on 2026-12-21 and the job then switched itself off, so this one runs
-- on the 5s, from another network. Either pinger alone keeps the service awake.
--
-- NOT a migration on purpose: CI and local stacks run every migration, and they
-- must not ping production. Run it by hand, on production only:
--   supabase db query --linked -f "C:/abs/path/db/ops/render_keepalive.sql"
-- Safe to run again: cron.schedule() replaces the job that has the same name.
--
-- Check it:  SELECT status_code, error_msg, created FROM net._http_response
--             ORDER BY created DESC LIMIT 5;       (pg_net keeps about 6 hours)
-- Stop it:   SELECT cron.unschedule('render-keepalive');

CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;

-- 60 s timeout: a sleeping service needs about 20 s to answer (pg_net's default
-- is 5 s). The request runs in pg_net's own worker, so no game query waits.
SELECT cron.schedule(
  'render-keepalive',
  '5-59/10 * * * *',
  $$SELECT net.http_get(url := 'https://api.soundclash.org/health', timeout_milliseconds := 60000)$$
);
