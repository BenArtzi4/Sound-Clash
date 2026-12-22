# Sound Clash: Free-Tier Budget

This is the early-warning system. It quantifies how many games you can run per month before hitting any free-tier ceiling, and which numbers to watch.

The design target is **comfortably free for 50–100 games per month**. Beyond that, this doc tells you what to upgrade and when.

> **Measured usage and the current upgrade decision live in [when-to-upgrade.md](when-to-upgrade.md)** (2026-11-22: 60–120 games per week, still about 16% of the binding limit, pay nothing yet). The per-game estimates below are design-time guesses; where the two files disagree, trust the measured one.

## 1. Per-Game Resource Estimate

A typical Sound Clash game has these characteristics (used as the unit of capacity throughout this doc):

| Property | Estimate |
|---|---|
| Duration | 30 minutes |
| Teams | 4 |
| Spectator displays | 1 |
| Manager | 1 |
| Total concurrent clients | 6 |
| Rounds | 10 |
| Buzz events | ~10 (one per round) |
| Round-state UPDATEs | ~30 (start, buzz lock, award, ...) |
| Team list UPDATEs | ~5 (joins) |
| Realtime messages per game | ~250 |
| FastAPI requests per game | ~30 (create, joins, song picks, awards, end) |

These numbers are pessimistic; real-world will be lower. Round up for safety.

## 2. Service-by-Service Quota Analysis

### 2.1 Supabase (free tier)

| Resource | Limit | Per-game use | Capacity (games/mo) | Notes |
|---|---|---|---|---|
| Postgres storage | 500 MB | ~5 KB (rounds + teams + game row) | n/a (cleared in 4h) | songs catalog ~5–20 MB indefinitely |
| Egress (database, API and Realtime together) | 5 GB / mo | not measured; read the Usage page | see [when-to-upgrade.md](when-to-upgrade.md) | The old ~50 KB/game guess left out Realtime payloads |
| Realtime concurrent peers | 200 | 6 | **33 games in parallel** | Hard cap; affects max simultaneous games |
| Realtime messages | 2,000,000 / mo | 250 | **8,000 games/mo** | Comfortable |
| Auth users | 50,000 | 0 | n/a | Not used in MVP |
| Storage | 1 GB | 0 | n/a | Not used (YouTube only) |
| Bandwidth | 5 GB | minimal | n/a | |
| Edge function invocations | 500k / mo | 0 | n/a | Not used in MVP |

**Binding constraint**: 200 concurrent peers = max **33 simultaneous games**. Anything beyond that needs Supabase Pro ($25/mo, 500 peers).

**Soft constraint**: 2M messages/mo = ~8,000 games. Realistically you'll hit the 200-peer ceiling first.

**Project pause policy**: Supabase pauses free projects after 7 days of inactivity. Mitigation: a tiny GitHub Action that hits a SELECT once a week (not strictly necessary if you actually run games).

### 2.2 Render (free web service)

| Resource | Limit | Notes |
|---|---|---|
| Service hours | 750 / mo | Single service uses ~720 (24/7): below cap |
| RAM | 512 MB | FastAPI + supabase-py easily fits |
| Build minutes | included | |
| Bandwidth | 100 GB / mo | ~30 KB per game request × 30 reqs × 8000 games ≈ 7 GB; safe |
| Idle sleep | 15 min idle → sleep | Acceptable: FastAPI is off the buzzer hot path |
| Cold start | ~30 s wake | Felt only on game creation after long idle |

**Binding constraint**: cold-start UX. The first game-creation request after a >15min idle period stalls ~30s. Mitigation: two independent pingers call `/health`, cron-job.org and Supabase `pg_cron`, and `.github/workflows/render-keepalive.yml` turns the cron-job.org job back on if it switches itself off. See §2.7.

### 2.3 Cloudflare Pages

| Resource | Limit | Notes |
|---|---|---|
| Bandwidth | unlimited | Best-in-class for static sites |
| Builds | 500 / mo | A merge to `main` consumes 1; we'll be far under |
| Concurrent builds | 1 | Builds queue but don't fail |
| Custom domains | 100 | We use 1 |
| File count per deployment | 20,000 | Vite builds well under this |
| Active preview deployments | unlimited | One per open PR; see below |

**No binding constraint** at any realistic usage.

#### Per-PR preview deployments

`frontend.yml` deploys every frontend PR to `https://pr-<N>.sound-clash.pages.dev`, and `preview-teardown.yml` deletes it once the PR closes. **This costs nothing**, which is the whole reason it is structured this way:

- Cloudflare's free plan documents an *unlimited* number of active preview deployments, so an open PR backlog has no cost.
- We build in GitHub Actions and push with `wrangler pages deploy` (a Direct Upload) rather than letting Cloudflare build from Git. Cloudflare's docs do not state whether a Direct Upload counts against the 500-builds/month quota; either way this repo's deploy rate is an order of magnitude below that cap.
- The repo is public, so the extra Actions minutes are unmetered (§2.5).

Previews point at the **production** API and Supabase project, so no second database is provisioned and nothing is billed per-environment. What that trades away is isolation: a preview game writes real rows into `active_games` / `game_teams` / `game_rounds`. Those are swept by `pg_cron` 4 hours after creation, game creation is already unauthenticated in production, and the durable catalog needs `X-Admin-Password`, so the blast radius is a handful of self-deleting rows.

Two things deliberately *not* done, because they are the parts that cost money:

- **Per-PR backend.** Render Preview Environments require a **Pro workspace plan** ($19+/user/month) and bill preview services at normal rates. Not worth it: frontend changes outnumber backend changes in this repo by well over an order of magnitude, and a preview frontend against the real API covers them.
- **Per-PR database.** Supabase branching requires a paid plan. A second *free* project would be $0 but pauses after 7 days idle and has to be kept migrated in lockstep — the same drift that killed the old preview project (see the 2026-05-07 entry in `.claude/rules/lessons-learned.md`).

### 2.4 Cloudflare DNS

Free, no quotas relevant to this project.

### 2.5 GitHub Actions

| Resource | Limit (public repo) | Limit (private) | Notes |
|---|---|---|---|
| Minutes | unlimited | 2,000 / mo | Public repo recommended for unlimited CI |
| Storage (artifacts/cache) | 500 MB | 500 MB | Tests don't store much |
| Concurrent jobs | 20 | 20 | |

**Recommendation**: keep the new `Sound-Clash` repo public. Saves CI worry.

### 2.6 Sentry (free tier: error tracking)

| Resource | Limit | Notes |
|---|---|---|
| Errors | 5,000 / mo | At 1% error rate per game request × 30 reqs × 8000 games = 2400/mo; safe at expected volume |
| Performance events | 10,000 / mo | Sample buzzer transactions at 100% during MVP; throttle later |
| Replays | 50 / mo | Use sparingly for debugging |
| Team members | 1 | Solo maintainer |

### 2.7 Render keepalive (two pingers + a check that repairs the first + a UI fallback)

| Resource | Limit | Notes |
|---|---|---|
| cron-job.org — cron jobs | 50 | Use 1 (jobId 7569155, account benartzi4@gmail.com) |
| cron-job.org — min interval | 1 minute | We use **10 min** (`minutes:[0,10,20,30,40,50]`, Asia/Jerusalem) |
| GitHub Actions — minutes | unlimited (public repo) | `render-keepalive.yml`, `*/10 * * * *` (nominal) + manual dispatch |

The Render dyno sleeps after 15 min idle, so it stays warm as long as a ping
lands inside each 15-min window. Two independent pingers do that, and either one
is enough:

1. **cron-job.org** (jobId 7569155) hits `GET /health` every 10 minutes, on the 0s.
   Render's own edge sometimes refuses its requests (HTTP 403 / 503 or "Bad
   Gateway"; they never reach the app log), and cron-job.org **switches the job off
   after many failures in a row**. That happened on **2026-06-23** (unnoticed for 23
   days) and on **2026-12-21** (after 26 failures; 18 cold starts that day, and three
   visitors waited 17-18 s). It e-mails when it switches the job off.
2. **Supabase `pg_cron` + `pg_net`**, job `render-keepalive`, on the 5s of every 10
   minutes, from another network. It lives in `db/ops/render_keepalive.sql`, not in a
   migration, so CI and local stacks never ping production. After a database restore,
   run that file again. Its last answers:
   `SELECT status_code, error_msg, created FROM net._http_response ORDER BY created DESC LIMIT 5;`

**GitHub Actions `render-keepalive.yml` watches the first pinger.** GitHub drops most
of its `*/10` schedule (runs land hours apart), so it is not a keepalive. Each run
pings `/health`, then reads the cron-job.org job: if it is off, the run turns it back
on and records it in one issue with the label `keepalive`. A green ping step says
nothing about the job, because that ping wakes the server itself. The check needs the
repo secret `CRONJOB_API_KEY`. The manual `workflow_dispatch` is the "warm it now"
button.

On top of those, the frontend `useKeepBackendWarm` hook (manager console only,
while a game is `waiting`/`playing`) is a deliberate **visibility-aware fallback**
(T-KeepWarm decision, Phase 3): it pings `/health` on mount, on
`visibilitychange → visible`, and every 10 min. The mount + on-visible pings cover
the two cases a cron cannot: a host who deep-links straight into
`/manager/game/<code>`, and a phone whose background timers were frozen while
asleep and returns to a possibly-cold dyno right at Bonus/End. `/health` is
unlimited + unauthenticated (§6), so the handful of extra GETs per game is free.

**If "sometimes slow" ever returns:** (a) cron-job.org:
`curl -H "Authorization: Bearer $CRONJOB_API_KEY" https://api.cron-job.org/jobs`
for `enabled`/`lastStatus` (1=OK, 4=HTTP error), and `/jobs/7569155/history` for the
recent runs. (b) Supabase: the `net._http_response` query above. (c) A manual
`workflow_dispatch` run answers "is the backend reachable right now".

### 2.8 Domain (paid; not free)

`soundclash.org` registration ~$10–15 / yr. The only non-free cost.

## 3. Monthly Budget Summary

If you run **100 games per month**:

| Service | Usage | % of Quota | Status |
|---|---|---|---|
| Supabase Realtime peers | 6 concurrent | 3% | comfortable |
| Supabase Realtime msgs | 25,000 | 1.25% | comfortable |
| Supabase egress | 5 MB | 0.25% | comfortable |
| Render hours | 720 | 96% | by design (always-on) |
| Render bandwidth | 90 MB | 0.09% | comfortable |
| Cloudflare Pages | <1 build/day | <5% | comfortable |
| GitHub Actions (public) | unlimited | n/a | n/a |
| Sentry errors | <30 | <1% | comfortable |

**Total monthly cost: $0** (excluding the domain).

If you run **1,000 games per month**:

| Service | Usage | % of Quota | Status |
|---|---|---|---|
| Supabase Realtime peers | 6 concurrent (worst-case if many sequential) | up to 200 if parallel | watch |
| Supabase Realtime msgs | 250,000 | 12.5% | comfortable |
| Supabase egress | 50 MB | 2.5% | comfortable |
| Render hours | 720 | 96% | unchanged |
| Render bandwidth | 900 MB | 0.9% | comfortable |
| Sentry errors | ~300 | 6% | comfortable |

Still $0/month. The constraint kicks in only with **simultaneous games** (concurrent peers), not total volume.

## 4. Alert Thresholds

Configure these alerts:

### Supabase (dashboard email alerts)
- Realtime peers > 150 (75% of cap) → warn
- Realtime peers > 180 (90%) → critical
- Realtime messages > 1.5M / mo (75%) → warn
- DB egress > 1.5 GB / mo (75%) → warn
- DB size > 400 MB (80%) → warn

### Render (dashboard alerts)
- Service unhealthy (5xx rate > 5% over 5min) → critical
- Memory > 450 MB (88%) → warn
- Build failures → critical

### Sentry
- New issue (any error) → email
- Error rate > 1% of `buzz_in` calls → critical
- Performance: `buzz_in` p95 > 250ms over 1 hour → warn

### Cloudflare Pages
- Build failure → email

## 5. Scale-Out Triggers

The live triggers, with measured numbers and a monthly check, are in [when-to-upgrade.md](when-to-upgrade.md) §3. The table below is the original design-time list.

Upgrade only when you actually hit a ceiling. Order of likely upgrade:

| Trigger | Upgrade | Cost / mo | What it gives |
|---|---|---|---|
| Realtime peers approach 200 cap | **Supabase Pro** | $25 | 500 concurrent peers, 5M msgs, daily backups, point-in-time recovery, 8GB DB |
| Cold-start UX hurts game-day flow | **Render Starter** | $7 | No idle sleep; 512MB → 1GB optional |
| Sentry errors > 5k/mo | **Sentry Team** | $26 | 50k errors |
| Want multi-region | **Migrate FastAPI to Fly.io** | $0–$5 | Multi-region machines |
| Want multi-tenant managers | **Supabase Auth + Pro** | $25 | OAuth providers + Pro storage limits |

If you ever ship publicly and run 1000+ concurrent games, the bottleneck is Supabase peers; Pro is the answer. Until then, free is genuinely free.

## 6. What Costs Money If You're Not Careful

Listed for awareness; none of these are in the current design, but they're easy mistakes to make later:

- **Sending audio via Realtime.** Don't. Audio is YouTube-embedded; messages are JSON state changes only. A single audio packet would blow the message budget.
- **Subscribing to entire tables instead of filtered rows.** Always include `filter: 'game_code=eq.XXXXXX'` on `postgres_changes` subscriptions, otherwise every client receives every game's events → quota exhaustion.
- **Polling instead of subscribing.** A team page polling `/games/{code}/state` every second = 86,400 requests / day per team. Don't do it.
- **Logging Realtime payloads at INFO level on the server.** Log volumes climb fast. Use DEBUG, sample, or skip.
- **Running database migrations from CI on every push.** Run them on manual dispatch only.
- **AWS resources still up after migration.** Verify AWS Cost Explorer = $0 forecast post-cutover. CloudFront is the most likely lingering cost.
- **NAT Gateway anywhere.** $32/month minimum on AWS. The new design has no AWS; but if you ever go back, never put a service behind a NAT.

## 7. Cost Comparison vs. Current Architecture

| Architecture | Idle/mo | 100 games/mo | 1000 games/mo |
|---|---|---|---|
| Current AWS always-on | ~$105 | ~$105 | ~$110 |
| Current AWS on-demand (deploy/destroy) | ~$0.02 | ~$1.50 | ~$15 |
| **New free-tier (this design)** | **$0** | **$0** | **$0** |
| New + Supabase Pro (when needed) | $25 | $25 | $25 |

The design saves $1,200+/year vs. always-on AWS, with significantly better UX (no deploy ritual, no 15min wait between sessions).

## 8. Annual Total Cost of Ownership (TCO)

Year 1 estimate at expected usage:

| Item | Cost |
|---|---|
| `soundclash.org` domain renewal | $12 |
| Supabase free tier | $0 |
| Render free tier | $0 |
| Cloudflare Pages | $0 |
| GitHub | $0 |
| Sentry | $0 |
| cron-job.org | $0 |
| **Total** | **$12 / year** |

If volume forces upgrades, year 2+ would be ~$300/year (Supabase Pro). Compare with current AWS always-on at ~$1,260/year.

## 9. Capacity Planning Worksheet

Use this when planning a launch (e.g., a tournament with many parallel games):

```
1. Number of simultaneous games: ___
2. Multiply by 6 (typical clients per game): ___ concurrent peers
3. Compare to 200 (free tier limit): ____% utilization

If > 80%, schedule games sequentially OR upgrade to Pro.
```

For example, 30 simultaneous games = 180 concurrent peers = 90% utilization → cutting it close; upgrade.
