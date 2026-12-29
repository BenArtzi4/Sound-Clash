# Sound Clash: Tech Stack

The concrete services that constitute the system, why each was chosen over alternatives, and the free-tier limits relevant to operations.

For quota analysis (capacity in games/month), see `free-tier-budget.md`. For why this combination beats every-Python-on-one-host, see `realtime-design.md`.

## 1. Stack Summary

| Concern | Service | Free-tier scope |
|---|---|---|
| Backend runtime | Render (web service) | 750 hr/mo, 512 MB RAM, sleeps after 15min idle |
| Database + Realtime + RPC | Supabase | 500 MB Postgres, 200 concurrent peers, 2M Realtime msgs/mo |
| Frontend hosting | Cloudflare Pages | Unlimited bandwidth, 500 builds/mo |
| DNS | Namecheap BasicDNS | Free with the domain |
| CI/CD | GitHub Actions | Unlimited for public repos |
| Error tracking | Sentry | 5,000 errors/mo (errors only; tracing off) |
| Latency observability | Grafana Cloud (Faro + OTel) | ~50 GB traces + 50 GB logs/mo; Loki held 30 days of Faro events when measured on 2026-10-29 |
| Render keepalive | cron-job.org | 50 cron jobs |
| Domain | Namecheap (existing) | $12/yr (only paid item) |

## 2. Backend Runtime: Render

**FastAPI in a single Docker container deployed to Render's free web service tier.**

### Why Render

- **Free tier exists and is durable** (no credit-card requirement, no announced sunsetting).
- **GitHub integration**: link the repo, push to `main`, deploy fires automatically.
- **Single Dockerfile autodetect**: no platform-specific build config.
- **Custom domains + auto-managed Let's Encrypt**: `api.soundclash.org` works out of the box.
- **Health-check-aware deploys**: bad deploy doesn't take down a healthy service.
- **Acceptable cold start** for our use: the only cold-affected operation is game creation, not gameplay (see `realtime-design.md`).

### Why not Cloud Run

- Scale-to-zero with 2–5s cold starts is worse UX than Render's "wake on first request after sleep."
- GCP requires a credit card to enable the API even for free-tier usage.
- More complex IaC (Terraform / `gcloud`) for solo maintainer.

### Why not Fly.io

- Free tier requires credit card; the historical "free always-on machines" benefit has shrunk.
- Long-term free status is not guaranteed (Fly has tightened free-tier policy multiple times in 2024–2025).
- Fallback path if Render becomes unsuitable: Fly is well-suited for FastAPI; migrating is a Dockerfile move.

### Why not Oracle Always Free

- Genuinely free, always-on, generous resources.
- But: own VM, own SSL, own monitoring, own deployment pipeline. Significant ops burden for a solo maintainer.
- Reserved as the escape hatch if all managed-PaaS free tiers disappear.

### Configuration

- Service `sound-clash-eu` in **Frankfurt (EU Central)**, next to Supabase `eu-central-1`, on the Free plan. It moved from Oregon on 2026-11-22 (`when-to-upgrade.md` §4), which made backend calls from Israel about 4–7× faster.
- Environment variables live in the Render environment group `sound-clash-backend`, linked to the service (see `runbook.md` §3 for the full list).
- Render's Auto-Deploy is Off: the `deploy` job in `backend.yml` calls the deploy hook after the tests pass on `main`.
- Health check path: none is set on the service (checked 2026-11-22); `/health` exists and is what the keepalive and smoke tests call.
- Build command: autodetected from Dockerfile.
- Start command: autodetected (`uvicorn app.main:app --host 0.0.0.0 --port $PORT`).

## 3. Database, Realtime, RPC: Supabase

**Supabase is the entire backend data layer.** Postgres for storage, PostgREST for direct-from-browser RPC, Realtime for fan-out, pg_cron for the 4-hour TTL sweep.

### Why Supabase

- **Postgres** is the right database for a small, structured, transactional workload.
- **Realtime built-in**: row-level change events without standing up a separate broker. The single most-load-bearing decision in the architecture.
- **PostgREST**: lets the browser call Postgres RPCs directly. This is what makes <200ms buzzer possible without warm Python.
- **pg_cron available**: scheduled cleanup without an external cron service.
- **Free tier is genuine**: 500MB DB + 200 concurrent peers is comfortable for the expected scale.
- **Ops cost is zero**: managed backups, managed TLS, managed monitoring dashboards.

### Why not Neon (Postgres only)

- Neon is excellent for serverless Postgres, but **no Realtime**. We'd need to bolt on Pusher/Ably for fan-out, which costs money or has tighter quotas.

### Why not Firebase / Firestore

- Document database; bad fit for the relational game schema.
- Vendor lock-in to Google.
- No PL/pgSQL equivalent for the buzzer atomic claim.

### Why not self-hosted Postgres on Render

- Render free Postgres is 1GB but is **deleted after 90 days** unless upgraded. Disqualifying.

### Constraints worth knowing

- **Project pause**: free projects pause after 7 days of zero activity. A weekly cron (`SELECT 1`) prevents this. See `runbook.md`.
- **Single region per project**: pick at creation, can't move.
- **No PITR on free**: 1-day daily backup is the recovery floor.
- **No connection pooler on free** (PgBouncer is Pro-tier in Supabase). FastAPI uses `supabase-py`'s built-in HTTP client, which doesn't need a pooler; calls go through PostgREST, not directly to Postgres. Safe.

### Region choice

Pick the region closest to the primary user geography. For an Israel-based maintainer with EU and Israeli users, `eu-central-1` (Frankfurt) is the closest free-tier region. For US users, `us-east-1`. Decided at project-creation time; immovable later.

## 4. Frontend: Cloudflare Pages

**Static React + Vite SPA hosted on Cloudflare Pages.**

### Why Cloudflare Pages

- **Unlimited bandwidth** on free tier (Vercel free is 100 GB and has commercial-use friction).
- **500 builds/month** is generous; we'll use ~30.
- **Built-in PR preview deploys**: every PR gets a unique URL. Clean QA workflow.
- **Custom domain by plain CNAME**: `www` points at `sound-clash.pages.dev` from the registrar's DNS; no DNS migration needed.
- **Native Workers integration** if we ever need edge logic (we don't, in MVP).

### Why not Vercel

- Vercel is the obvious choice for React, but its free-tier bandwidth cap and commercial-use restrictions are tighter than we want for an audience-facing display screen. If a single tournament livestream takes off, we'd hit the cap.
- Vercel locks us to Next.js patterns we don't need (we're a vanilla Vite SPA).

### Why not Netlify

- Comparable to Vercel; same caveats.

### Why not GitHub Pages

- Static-only; can't set custom headers (CSP, etc.).
- Slower CDN globally vs. Cloudflare.

### Configuration

- Build command: `npm run build`.
- Output directory: `frontend/dist`.
- Environment variables (set in Cloudflare dashboard): `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_API_URL`.
- Custom domain: `www.soundclash.org` (CNAME to `sound-clash.pages.dev`). The apex is not attached to Pages; see §5.
- `_headers` file in repo defines CSP, security headers, and static-asset caching (immutable content-hashed `/assets/*`; see `security-rls.md` §7).

## 5. DNS: Namecheap

**`soundclash.org` uses Namecheap BasicDNS**, the registrar's own DNS.

Records:
- Apex `soundclash.org` → Namecheap URL Redirect. It answers **HTTP only**: a 301 to `https://www.soundclash.org` that drops the path. There is no HTTPS listener, so `https://soundclash.org` does not load; `www` is the canonical host (see `seo.md`).
- `www.soundclash.org` → CNAME to `sound-clash.pages.dev`
- `api.soundclash.org` → CNAME to Render (`<service>.onrender.com`)

The legacy AWS records (CloudFront distribution, ALB hostname) are deleted as part of Phase 7 cutover.

## 6. CI/CD: GitHub Actions

**Three workflows + one manual-dispatch.**

| Workflow | Trigger | Runs |
|---|---|---|
| `backend.yml` | PR + push to main | ruff, mypy, pytest; on main: Render deploy hook |
| `frontend.yml` | PR + push to main | eslint, tsc, vitest, build; on main: `wrangler pages deploy` |
| `e2e.yml` | PR (label-gated) + push to main | Playwright against preview Supabase project |
| `db-migrate.yml` | manual dispatch only | Apply SQL migrations to chosen environment |

### Why public repo

GitHub Actions is **unlimited minutes for public repos**, 2,000/mo for private. The codebase has no proprietary IP; public is the right call. Saves CI worry forever.

### Why not GitLab / CircleCI

- GitHub Actions is bundled with the repo host; one less service to manage.
- Integrations with Render, Cloudflare, Sentry are all first-class.

## 7. Error Tracking: Sentry

**Frontend and backend report to two projects in the `gba-2o` organization: `sound-clash-frontend` and `sound-clash-backend`.**

### Why Sentry

- 5,000 errors/mo on free tier; enough at expected volume.
- 10,000 performance events/mo; enough to instrument the buzzer hot path.
- First-class integrations for FastAPI and React.
- Source-map upload for readable browser stack traces.

### What we instrument

| Layer | What's tracked |
|---|---|
| Frontend (browser) | Unhandled errors and promise rejections; render crashes caught by the app-level `ErrorBoundary`, sent with `reportError()` from `lib/sentry.ts` with the component stack |
| Backend (FastAPI) | Unhandled exceptions, and ERROR-level log lines (sentry-sdk's logging integration) such as `internal domain error` |

Sentry is **errors only** (`tracesSampleRate: 0` / `traces_sample_rate=0.0`).
Latency tracing lives in Grafana Cloud — see §7.5. Frontend events carry the
build mode as `environment`.

Until December 2026 the boundary only wrote to the console, so render crashes
reached Faro but never Sentry, and the frontend project showed no event in 90
days (its client reports show the SDK loading and sending). On startup the
backend now writes `sentry: on` or `sentry: off (SENTRY_DSN_BACKEND is not
set)` to the Render log through uvicorn's logger, so a quiet backend project
can be told apart from a missing DSN.

### What we DON'T send

- Game codes (low sensitivity but they're spammy in the dashboard)
- Team names (user-supplied; could be inappropriate). There is no `beforeSend` hook: events carry only the error, its stack and the page URL, which holds the game code on game pages.
- Admin passwords (scrubbed by header filters)
- PII (none collected anyway)

## 7.5 Latency Observability: Grafana Cloud + OpenTelemetry

**Logs + distributed traces for "how long did X take?" — separate from Sentry
(errors).** Chosen for a much larger free tier (~50 GB traces/logs vs Sentry's
10k spans) and because it's OpenTelemetry-native (no vendor lock-in). Queryable
by the maintainer in Grafana Explore and by Claude via the Grafana MCP.

### Data flow

- **Frontend → Grafana Faro Web SDK → Faro collector → Tempo (traces) + Loki (logs).**
  Faro is Grafana's OTel-based RUM SDK; its collector endpoint is browser-safe
  (app-key in the URL), so no write credential ships in the bundle. Auto fetch/XHR
  instrumentation is **disabled** — we trace manually (`frontend/src/lib/telemetry.ts`)
  so nothing ever injects a `traceparent` header into a cross-origin Supabase RPC
  (which would CORS-break the <200 ms buzzer path).
- **Backend → OpenTelemetry Python → Grafana Cloud OTLP gateway (server-side
  token) → Tempo/Loki** (`backend/app/middleware/otel.py`; FastAPI + httpx
  auto-instrumentation). Off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set.

### What we measure (custom spans)

| Span (`op`) | Window |
|---|---|
| `game.song_start` (+ children) | `click_to_playing_ms` measures the Next round tap to audio. The parent uses the playback timestamp even when the round RPC settles later. Child spans measure the RPC and YouTube startup independently, with an RPC-to-load span only when the load follows the RPC. Since 2026-12-20: `buzz_before_playing` (a team buzzed before the song played, which holds the load paused); on an 8 s timeout, `loaded_fraction` (how much of the video had arrived), and the span keeps watching for up to 30 s for the real start: `late_outcome` (`playing`, `error`, `superseded` by the next round, `pagehide`, `none`) and `late_playing_ms` (tap to the late PLAYING). The span still ends at the timeout's time; only its export waits. Since 2026-12-27: `start_seconds` (the song's start point) and `prev_state` (the YouTube state the load was issued over: 1 playing, 2 paused, 3 buffering, 5 cued, -1 unstarted), and `nudges` when the load sat stuck with media loaded and was nudged (the `yt_stuck_start` log has each nudge; see `docs/rpc-functions.md`, Starts stuck with media loaded). The host's Play song / Retry playback / Play from start taps log `host_recovery_tap` (`game_code`, `button`: `blocked` / `stalled` / `from-start`). |
| `game.buzz.e2e` | pointerdown → buzz lock observed in Realtime (won/lost_race) |
| `game.score.e2e` | scoring click → `game_rounds` UPDATE observed in Realtime |
| `db.rpc` | each Supabase PostgREST RPC round-trip (`rpc.name` attribute) |
| `http.client` | each REST call to FastAPI (id-normalized route) |
| `game.player_init` | YouTube IFrame API load → player ready |
| `realtime_fanout` (event) | Postgres commit → client receipt, per table |

### Product events (the visitor funnel)

`frontend/src/lib/funnel.ts`, sent through `trackEvent` / `trackView` in
`telemetry.ts`. They can fire before Faro has loaded, so they wait in a short
queue (50 events at most, nothing at all when Faro is off) and flush in order on
init.

| Event | When | Data |
|---|---|---|
| `landing` | once per page load, before the app renders | `view` (route template), `ref_host` (referrer hostname, empty when direct or same-site), `ref`, `src` (`qr` from the Display QR's `?qr` flag; `host-qr` / `host-share` from the host console's invite, which sets `?src=`), `utm_source` / `utm_medium` / `utm_campaign` / `utm_content` |
| `view` | every route change (also sets Faro's view, so later events carry `view_name`) | `view`: `/`, `/join/*`, `/manager/game/*`, a landing-page path, or `/other` |
| `cta` | a click that moves a visitor along | `id`: `home_host` / `home_play` / `home_display` / `home_howto`, `home_video_play` (Home's how-to-play video started), `landing_host` / `landing_join`, `setlist_share` / `setlist_play_all` / `setlist_save`, and the host console's invite: `invite_qr_enlarge` (lobby QR tapped), `invite_open` (in-game Invite button), `invite_share` (share sheet, phones) / `invite_copy` (Copy link, laptops), `invite_whatsapp` |
| `team_joined` | a team joined through the form | `source`: `qr` (the Display's QR), `host-qr` (the QR on the host console), `host-share` (a link the host shared or copied), `link` (another `/join/<CODE>` link), `typed` |
| `game_created` | `POST /games` succeeded | a genre game: `genres_count`, `decades_count`, `returning` (this browser created a game before, either kind; `localStorage` key `sound-clash:hosted-before`). A game from a pasted list: `source` (`list`), `list_songs` (the songs the list names), `pool_size` (with the same-artist songs), `returning`. A game from picked artists: `source` (`artists`), `artists_count` (the artists ticked; no song count), `returning` |

Host notice log line (Loki, through `log` in `telemetry.ts`): `host_tv_browser`
(info) when the TV browser notice is shown to a host (`lib/tvBrowser.ts`,
`components/TvBrowserNotice.tsx`; TV hosts were 4.5 % of song starts but 42 %
of the starts over 3 s from 20 Nov to 20 Dec 2026). Context: `page` (`create`
for the Host page, `console`) and, on the console, `game_code`. Compare
`game.song_start` for those games before and after to see whether hosts move
to a phone.

Privacy: the referrer's hostname only, tags cut to short plain tokens, route
templates instead of game codes, no names. `captureLanding` takes `ref`, `src`,
`qr` and `utm_*` off the address bar after reading them, so copied links stay
clean; every other parameter and the `#rt=` / `#mt=` fragments are kept.

The hot path is browser→Supabase direct, so the signal is almost entirely
client-side. Sampling is per-game (`SAMPLE_RATE` in `telemetry.ts`); Grafana's
free tier has ample headroom. Credentials + rotation: `runbook.md` §3.6.

## 8. Render Keepalive: cron-job.org + Supabase pg_cron

**cron-job.org and Supabase `pg_cron` each ping `https://api.soundclash.org/health` every 10 minutes, 5 minutes apart**, to defeat Render's 15-minute idle sleep.

### Why this approach

- Free, no signup friction.
- Truly external (running this from GitHub Actions schedules would burn minutes and is the wrong tool).
- Two networks: Render's edge refused cron-job.org for hours on 2026-12-21, and one pinger is enough to keep the service awake.

### Failure mode

If both break, Render sleeps and the first request waits about 20 s. `render-keepalive.yml` turns the cron-job.org job back on when it switches itself off (`free-tier-budget.md` §2.7).

### Alternative considered

- Run the keepalive in a GitHub Actions cron schedule. Burns 5 minutes per ping × 96 pings/day = 480 min/day = 14,400 min/month. Way over the 2,000-min free tier. Disqualified.

## 9. Local Development: Supabase CLI

**`supabase start` spins up the entire data layer in Docker** for local dev.

Includes:
- Local Postgres (port 54322)
- Local PostgREST (54321)
- Local Realtime (54321)
- Local Studio UI (54323)

This is the same software as production, just local. Migrations applied identically. See `local-development.md` for the workflow.

## 10. Decision Matrix Summary

For each tier, the alternative considered and the reason for the choice:

| Tier | Chosen | Runner-up | Decisive factor |
|---|---|---|---|
| Backend host | Render | Fly.io | Long-term free-tier durability |
| Database | Supabase | Neon | Realtime built in |
| Realtime | Supabase | Pusher | 200 peers > Pusher's 100; bundled |
| Frontend host | Cloudflare Pages | Vercel | Unlimited bandwidth |
| DNS | Namecheap | Cloudflare | Already the registrar's DNS |
| CI/CD | GitHub Actions | GitLab CI | Bundled with repo host |
| Errors | Sentry | LogRocket | Wider FastAPI/React support |
| Keepalive | cron-job.org | GitHub Actions schedule | Doesn't burn CI minutes |

## 11. Anti-Stack: Things We Explicitly Don't Use

- **Redis / ElastiCache**: Realtime + Postgres do the work; nothing to cache.
- **DynamoDB**: was used in legacy AWS for ephemeral state; replaced by Postgres rows + pg_cron.
- **AWS S3 / Cloudflare R2 / any object storage**: songs are YouTube IDs; no audio files.
- **Kafka / RabbitMQ / message broker**: fan-out is Realtime; no queueing.
- **Kubernetes / ECS**: single FastAPI container on Render is enough.
- **Terraform / Pulumi / CDK**: managed services; clicking a few dashboards once is faster than IaC for this scope. Reconsider if the stack grows.
- **Prometheus / Grafana**: Render and Supabase dashboards cover what's needed; Sentry handles errors. No need for a separate metrics stack.
- **NGINX / HAProxy**: Render and Cloudflare terminate TLS; no reverse-proxy layer needed.
- **Background workers (Celery / RQ)**: no async work that doesn't fit a Postgres function or pg_cron.

The smallest stack that solves the problem is the one we want. Each entry above is a service we'd **add** if a real need appears, not one we removed for fashion.

## 12. Total Annual Cost

See `free-tier-budget.md` for the breakdown. Bottom line: **$12/year** (domain) at expected usage, scaling to ~$300/year only if Realtime peers force a Supabase Pro upgrade.
