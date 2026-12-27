# Sound Clash: Runbook

How to operate the live system. This is for the on-call human (probably you): what to do, in what order, when something breaks or needs to change.

For *what's being built next*, see `planning/README.md`. For *quotas*, see `free-tier-budget.md`. This doc is for *day 2+ operations*.

## 0. Where Things Live (single source of truth)

| What | Where | URL / Path |
|---|---|---|
| User-facing app | Cloudflare Pages | https://soundclash.org |
| API | Render | https://api.soundclash.org |
| Database | Supabase | https://app.supabase.com → project `Sound-Clash` |
| DNS | Cloudflare | https://dash.cloudflare.com → `soundclash.org` |
| Source code | GitHub | https://github.com/BenArtzi4/Sound-Clash |
| Error tracking | Sentry | https://gba-2o.sentry.io → projects `sound-clash-frontend`, `sound-clash-backend` |
| Keepalive | cron-job.org + Supabase `pg_cron` | https://console.cron-job.org, `db/ops/render_keepalive.sql` |

Bookmark these as a folder.

## 1. Deploy a New Version

### 1.1 Backend (FastAPI on Render)

The pipeline:
```
git push origin main
   ↓
GitHub Actions (.github/workflows/backend.yml)
   ↓ (on green)
Render deploy hook fires
   ↓
Render builds Docker image, deploys, health-checks
   ↓
New version live at api.soundclash.org
```

**Render's own Auto-Deploy must stay Off** (service `sound-clash-eu` → Settings → Build & Deploy). With "On Commit", Render deploys every push at once, before the tests on `main` have finished, and the hook then deploys the same commit again.

Manually trigger from Render dashboard if needed: Service → "Manual Deploy" → "Deploy latest commit."

### 1.2 Frontend (Cloudflare Pages)

Pages auto-deploys on `main` push. The workflow runs `vitest`, builds, and uploads via `wrangler pages deploy`.

Preview deploys: every PR gets a unique URL (`<branch>.sound-clash.pages.dev`). Test there before merging.

**Deploying during a live game is safe** (as of F-P0-3 / Phase 4 T4.0). A deploy
replaces the content-hashed `/assets/*` chunks, so a browser that loaded the app
before the deploy holds stale chunk URLs; when it navigates to a lazy route the
dynamic import fails. The app now handles this: `frontend/src/lib/preloadError.ts`
listens for Vite's `vite:preloadError` and auto-reloads to pull the fresh
`index.html` + new hashes. A reload BUDGET persisted in `sessionStorage` (one
auto-reload per incident, reset after a 5-min window so later deploys still
recover) makes it loop-proof even if a reload can't fix it (broken deploy /
offline) or `sessionStorage` is unavailable — in those cases it stops
auto-reloading and the app-level `ErrorBoundary`
(`frontend/src/components/ErrorBoundary.tsx`) shows a manual "Reload" backstop.
Players auto-recover on their next navigation — no blank screens. (There is
still one exception: an anon-key/URL rotation, §3.3, changes config that a
running session can't pick up without a refresh.)

The same recovery runs when a page's files fail for another reason (a short
network failure, or the browser cancelling the downloads of a page it is
leaving): no deploy is needed for it. Two rules since December 2026:

- **One reload per failure.** Vite reports every failed file of a page with its
  own event (a page has several stylesheets). The first starts the reload; the
  others are part of the same failure and start nothing for 10 s
  (`RELOAD_PENDING_MS`). No event is cancelled, because Vite would then render
  the page without its stylesheets. The import rejects instead, and the
  `ErrorBoundary` keeps the loading screen up for that time instead of showing
  "Something went wrong" and reporting to Sentry. If the page is still there
  after 10 s, the error is shown and reported.
- **The host console, once open, never reloads by itself** (`holdAutoReload`,
  taken while `ManagerConsolePage` is mounted). It plays the song, and the
  analytics files that load a moment after the page use the same Vite loader. A
  console file that fails while the console is still opening gives the one
  normal reload. The hold ends when the next page has loaded, so a page opened
  straight from the console whose files fail shows the Reload button.

Reading Sentry issue SOUND-CLASH-FRONTEND-3 ("Unable to preload CSS ..."): the
build tells the case, not the file. On a build from before this rule it can be
the double report it removes. On a later build it is a real failure: the reload
did not help or did not come within 10 s, `sessionStorage` is blocked, or the
page was opened from the host console. The name is only the first file that
failed; Vite skips files it already asked for, so it need not be the page's
first stylesheet.

### 1.3 Database migrations

Migrations are NOT auto-applied. Apply only the new file, from a checkout linked to the production project (`supabase link`), with an absolute path:

```
supabase db query --linked -f "C:/abs/path/db/migrations/<NNN>_<name>.sql"
```

The `db-migrate` workflow replays every migration instead. The end state is the same, but older versions of functions and grants are live while it runs, so do not use it on production during normal work.

**Connection-string gotcha**: the `SUPABASE_DATABASE_URL` secret for each environment must use Supabase's **Session pooler** URL, not the **Direct connection** URL. GitHub Actions runners have no IPv6 connectivity, and direct connections to `db.<ref>.supabase.co:5432` are IPv6-only on the free tier. The pooler URL looks like `postgresql://postgres.<ref>:[password]@aws-0-<region>.pooler.supabase.com:5432/postgres` and is IPv4-reachable. Find it in: Supabase project → Project Settings → Database → Connection string → choose **Session pooler**.

**Order of operations for a deploy that includes a migration**:
1. Open a PR with the backend code and the new migration file, and wait for green CI.
2. Apply the migration to production **before** merging. It must work with the code that is live now (add first, remove later).
3. Verify it (check `cron.job_run_details` if it touched cron), then run `bash ./tests/smoke/post_deploy.sh https://api.soundclash.org`.
4. Merge. The tests run on `main`, and the deploy hook fires when they pass.
5. A migration that removes something the old code uses goes last, after the new code is live.

This avoids the race where new backend code expects schema that isn't there yet.

## 2. Rollback

### 2.1 Backend rollback

Render dashboard → Service → "Deploys" tab → previous green deploy → "Rollback to this deploy". Effect is immediate (~30 seconds).

If you can't reach Render, you can `git revert` the bad commit and push; the next deploy will roll forward to the reverted state.

### 2.2 Frontend rollback

Cloudflare Pages dashboard → project → "Deployments" → previous deployment → "Rollback to this deployment". Or `git revert` and push.

### 2.3 Database rollback

Postgres migrations are forward-only by design. To revert:

- **Soft revert** (most common): write a new migration that reverses the change. Apply it.
- **Hard revert** (data corruption only): restore from Supabase backup. Free tier has 1 day of backups; Pro has more.

Supabase free tier does NOT have point-in-time recovery. For prod-impacting incidents, accept that the last full backup is your floor.

## 3. Secret Rotation

Secrets are stored in three places. Rotating means updating all three (if shared) or just the relevant one.

**Render: edit the environment group, not the service.** Since 2026-11-22 the backend service `sound-clash-eu` (Frankfurt) has no variables of its own: it reads all of them from the environment group `sound-clash-backend` (Render dashboard → Environment Groups → `sound-clash-backend` → Edit). Saving the group redeploys every linked service. The old Oregon service `Sound-Clash` is suspended (kept only for rollback) and holds its own copies from before the move; it does not serve `api.soundclash.org`.

### 3.1 `ADMIN_PASSWORD`

1. Generate new password (>=16 chars, random).
2. Update GitHub repo secret `ADMIN_PASSWORD`.
3. Update Render env var `ADMIN_PASSWORD` (Environment Groups → `sound-clash-backend` → Edit). Triggers a redeploy.
4. Tell the host(s) the new password (out-of-band, e.g., in person).

The frontend does NOT have this secret; users enter it via the admin login form.

### 3.2 `SUPABASE_SERVICE_ROLE_KEY`

This one is sensitive; it bypasses RLS. Rotate if leaked.

1. Supabase dashboard → Settings → API → "Reset service role key". (This invalidates all sessions using the old key.)
2. Update GitHub repo secret `SUPABASE_SERVICE_ROLE_KEY`.
3. Update Render env var `SUPABASE_SERVICE_ROLE_KEY` (Environment Groups → `sound-clash-backend` → Edit). Triggers redeploy.
4. Verify by hitting an admin endpoint.

### 3.3 `SUPABASE_ANON_KEY` and `SUPABASE_URL`

The anon key is shipped to the browser; it's not really a secret, but rotating it invalidates open browser sessions.

1. Supabase dashboard → Settings → API → "Reset anon key".
2. Update GitHub repo secrets and Render env vars.
3. Update Cloudflare Pages env vars (`VITE_SUPABASE_ANON_KEY`, `VITE_SUPABASE_URL`).
4. Trigger frontend redeploy. Active games will need to refresh.

### 3.4 `RENDER_DEPLOY_HOOK`

1. Render dashboard → Service → Settings → "Deploy Hook" → "Regenerate".
2. Update GitHub repo secret `RENDER_DEPLOY_HOOK`.

### 3.5 Cloudflare API token

1. Cloudflare dashboard → "My Profile" → API Tokens → revoke + create new.
2. Update GitHub repo secret `CF_API_TOKEN`.

### 3.6 Grafana Cloud (latency observability)

Three distinct credentials, all from one free Grafana Cloud stack. See
`tech-stack.md` §7.5 for the architecture.

| Credential | Where it lives | Public? | Rotate |
|---|---|---|---|
| Faro collector URL (`VITE_FARO_URL`) | Cloudflare Pages env + `frontend/.env.production` | Yes — app-key in the URL, ships in the browser bundle | Grafana → Frontend Observability → app → regenerate; redeploy frontend |
| OTLP write token (`OTEL_EXPORTER_OTLP_HEADERS`) | Render env vars only | No — server-side write credential | Grafana → Access Policies → rotate token; update Render `OTEL_EXPORTER_OTLP_*`; redeploy backend |
| Service-account token (Grafana MCP / queries) | Local only (Claude Code MCP config, `claude mcp add-json`) | No — read-only | Grafana → Administration → Service accounts → rotate |

The Faro URL is browser-safe **by design** (like the Supabase anon key); the
OTLP write token must **never** appear in the frontend bundle. Render OTel env
vars: `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`,
`OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`, `OTEL_SERVICE_NAME=sound-clash-backend`.
Tracing is OFF until `OTEL_EXPORTER_OTLP_ENDPOINT` is set.

## 4. Common Issues

### 4.1 "Buzzer is slow"

Symptoms: lock event takes >500ms; users complain.

Triage:
1. Check Sentry: are `buzz_in` performance entries spiking? Is it client-side (RTT) or server-side (Postgres)?
2. Check Supabase dashboard → Database → Query Performance: is `buzz_in` slow?
3. Check Realtime tab: any peer count or message lag warnings?
4. Try the buzzer yourself from a known-fast network. Compare.

Common causes:
- Supabase region far from users (deal: pick region matching geography at project creation; not movable without migration).
- Network congestion (transient; wait it out).
- Postgres CPU saturation (free tier). Restart project if available; consider Pro upgrade.

### 4.2 "Game won't start" (cold-start)

Symptoms: manager presses "Create game", waits 30+ seconds, then it works.

Cause: Render free tier sleeping after 15min idle. First request wakes it.

Mitigation already in place: cron-job.org and Supabase each ping `/health` every 10 min (`free-tier-budget.md` §2.7).

If this is happening, check:
1. cron-job.org dashboard → is the keepalive job running? Last execution time?
2. Render dashboard → service status → is it asleep?

If keepalive is broken, fix it. If keepalive is running but service still sleeps, Render may have changed free-tier policy; investigate.

### 4.3 "Realtime updates aren't arriving"

Symptoms: a team buzzes; the manager doesn't see it.

Triage:
1. Check Supabase dashboard → Realtime tab → connection count and message rate. If 0, Realtime is broken.
2. Check the affected client's browser DevTools → Network → WS tab. Is the WebSocket open?
3. Check console for `supabase-js` errors.
4. Refresh the page; does it work after?

Common causes:
- WebSocket blocked by firewall (corporate networks, schools). Mitigation: educate user, offer mobile hotspot.
- Subscription filter mismatch. Verify `filter: 'game_code=eq.XXXXXX'` is correct.
- Quota exhausted (peers > 200). Check Supabase Realtime tab; if at limit, peers are being rejected. Upgrade to Pro.

### 4.4 "Catalog admin password rejected"

Symptoms: requests to `/admin/songs/*` return 401. (Game hosting is open and does not use this password; see §4.4b for token issues.)

Triage:
1. Verify Render env var `ADMIN_PASSWORD` (Service → Environment).
2. Check that the request is sending the `X-Admin-Password` header (DevTools → Network → request headers, or `curl -H 'X-Admin-Password: ...'`).
3. Verify it matches what Render expects (typo? leading/trailing whitespace?).

Mitigation: rotate password (§3.1).

### 4.4b "I'm the host but the manager console says I'm not"

Symptoms: visiting `/manager/game/<code>` shows "You're not the host of this game."

Cause: the per-game manager token isn't in the browser's localStorage under `game:<code>:manager-token`. Most likely the host opened the URL in a different browser / incognito / device than the one that ran `POST /games`. Tokens leave the host's device only via the console's own backup host link.

Triage:
1. Have the original host re-open the page in the browser they used to create the game. The token survives a hard refresh.
2. If the host grabbed the console's **Backup host link** (the collapsed disclosure under the console header — QR + copyable `/manager/game/<code>#mt=<token>` URL) onto another device or a note beforehand, opening that link re-authenticates any browser: the console adopts the token from the URL fragment into localStorage and scrubs it from the address bar (T4.10). Note the link is only consumed on a device with **no** stored token for that game — an already-stored credential wins (anti-clobber). In the vanishingly rare case a device holds a *stale wrong* token under the same code, clear the site's localStorage first, then open the link.
3. If the original browser is gone **and** no backup link was saved, there is no self-service recovery: tokens are not stored server-side as anything but the row itself. Either create a new game, or —
4. If you are debugging and have service-role access, read the token from the secrets table: `SELECT manager_token FROM game_secrets WHERE game_code = '<code>';` (migration 034 moved it off `active_games`), then hand the host `https://www.soundclash.org/manager/game/<code>#mt=<token>` to open. Debug-only escape hatch, not a normal flow.

### 4.5 "Game expired mid-session"

Symptoms: marathon session crosses 4-hour mark; game vanishes.

Cause: `expires_at` is stamped at creation (+4h) and the hourly pg_cron sweep deletes anything past it.

Mitigation: as of migration 039 the manager console warns in the last ~20 minutes and offers **Keep playing +1h** (the token-gated `extend_game` RPC; repeatable). If the game already vanished, the extension window was missed — create a new game. If the banner's extend fails, check that PostgREST is reachable and that migration 039 is applied (`SELECT proname FROM pg_proc WHERE proname = 'extend_game';` should return one row).

### 4.6 "Songs catalog data lost"

Symptoms: `SELECT count(*) FROM songs` is 0 or much smaller than expected.

Triage:
1. Check Supabase backup tab. Restore from latest snapshot.
2. If no usable backup, restore from the encrypted weekly catalog backup: decrypt it into `db/backups/` and run `db/backups/restore.sql` (§6 has the commands; `catalog-backup.yml` keeps 90 days of weekly copies).
3. Investigate: did someone accidentally drop the table? Check `pg_audit` if enabled.

Songs are durable; they should never be deleted en masse. Loss is an incident.

### 4.7 "Possible song-catalogue harvesting" issue

`catalogue-harvest-scan.yml` runs daily (and on dispatch, with a `dry_run` input) and reads `game_history` for the last 26 hours. It opens one `catalogue-harvest` issue, or comments on the open one, when a non-test game had at most one team and 80+ rounds, any game had 350+ rounds, or games with at most one team added up to 300+ rounds. Real rooms don't do this: no-team games stop by about 50 rounds and one-team games by about 20. A script that walks `select_next_song` to copy the songs does.

Triage:
1. Look the games up (`/recent-games`, or `game_history` by `game_code`): team count, round count, host browser in Tempo (`Headless` means a script).
2. Our own harness games are `is_test` and never appear. An untagged one of ours: tag it with `mark_game_test` and close the issue.
3. A stranger's script: nothing was changed automatically. Tell the maintainer; options are a per-game round pace limit or blocking the source.

## 5. Incident Response

### Severity classes

| Class | Definition | Response time |
|---|---|---|
| **SEV1** | App unreachable for all users; data loss; security breach | Immediate; drop other work |
| **SEV2** | Major feature broken (buzzer not working); some users affected | Within 1 hour |
| **SEV3** | Minor degradation; workaround exists | Same day |
| **SEV4** | Nuisance; cosmetic | Backlog |

### Response playbook

1. **Acknowledge**: receive the alert; confirm you're investigating (e.g., reply to the email).
2. **Assess**: check the dashboards in §0. Identify which service is impacted.
3. **Contain**: if user-impacting, take the bandage step:
   - Frontend issue? Roll back (§2.2).
   - Backend issue? Roll back (§2.1).
   - Supabase issue? You can't roll back a managed service; check Supabase status page (https://status.supabase.com) and post a status to users.
4. **Diagnose**: find the root cause via logs.
5. **Fix**: write a fix, test, deploy.
6. **Postmortem**: for SEV1/SEV2, write a 1-page postmortem in `docs/postmortems/YYYY-MM-DD-<title>.md`. Sections: timeline, impact, root cause, what fixed it, what we'll do to prevent it.

## 6. Backups & Disaster Recovery

### What's backed up

| Data | Backup mechanism | Retention |
|---|---|---|
| Every durable table: the song catalog (`songs`, `genres`, `song_genres`), catalog support (`artist_aliases`, `song_demand`, `artist_whole_names`, `rejected_songs`) and the game archive (`game_history`, `game_history_teams`, `game_history_songs`) | (1) weekly deterministic CSV dump, encrypted with `CATALOG_BACKUP_PASSPHRASE` and stored as a workflow artifact by `.github/workflows/catalog-backup.yml`; (2) Supabase daily backup (free tier) | (1) 90 days (about 13 weekly copies); (2) 1 day |
| Active game data | Not backed up (ephemeral) | n/a |
| Source code | GitHub | indefinite |
| Configuration (env vars, secrets) | Manually documented in 1Password / Bitwarden / wherever | indefinite |

### Recovery scenarios

| Scenario | Recovery |
|---|---|
| Bad migration drops a column | Restore from Supabase backup (lose <1 day of data). |
| Bad code deletes all songs | Decrypt the newest catalog backup into `db/backups/` (below), then `psql "$SUPABASE_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/backups/restore.sql` (run from repo root; idempotent, refills deletions). Or restore from the Supabase daily backup. |
| Render service deleted | Re-create from Dockerfile + env vars. ~10 min. |
| Cloudflare Pages project deleted | Re-create, link to GitHub repo. Auto-deploys latest main. ~10 min. |
| Supabase project deleted | Re-create. Apply all migrations from `db/migrations/`, decrypt the newest catalog backup (below), then `db/backups/restore.sql` to reload the catalog. ~1 hour. |
| Domain expires | Re-register; update DNS. |

Rebuild the application from source and recover the private catalog from an encrypted backup. `artist_aliases` supports the custom-setlist matcher, and `artist_whole_names` preserves curated band credits in Pick artists. `.github/workflows/catalog-backup.yml` dumps the ten tables weekly from one database snapshot, encrypts the CSVs with GPG and AES-256, and stores the encrypted archive as a workflow artifact for 90 days. The maintainer keeps `CATALOG_BACKUP_PASSPHRASE` in the prod environment secrets and outside GitHub. Keep decrypted CSVs local to `db/backups/`, where Git ignores them. The workflow summary shows row counts and checksums for the original five tables. The other five stay private. A new durable table must be added to the workflow and to `restore.sql`; `tests/db/test_catalog_restore.py` fails until it is.

**Restore the catalog** from the repo root after applying the migrations to the intended target. Use a confirmed disposable database for restore drills. Start with an empty set of CSVs in `db/backups/` so the restore reads files from a single archive. Git Bash includes `gpg`.

```bash
gh run list --workflow=catalog-backup.yml --status success --limit 3
gh run download <run-id> --dir db/backups/
set -o pipefail
gpg --decrypt db/backups/catalog-backup-YYYY-MM-DD/catalog-YYYY-MM-DD.tar.gz.gpg | tar -xz -C db/backups/
```

After extraction succeeds, use the options for the CSVs in that archive.

| Archive contents | Extra `psql` options |
|---|---|
| `genres.csv`, `songs.csv`, `song_genres.csv` only | `-v skip_setlist_tables=1` |
| Catalog CSVs plus `artist_aliases.csv` and `song_demand.csv` | `-v skip_artist_whole_names=1` |
| Six CSVs, including `artist_whole_names.csv` (archives before 2026-12-22) | `-v skip_history_tables=1` |
| All ten CSVs, including `rejected_songs.csv` and the three `game_history*.csv` | None |

```bash
psql "$SUPABASE_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/backups/restore.sql
```

The restore inserts missing keys in one transaction and preserves existing rows. After a drill with a current archive, compare private table counts against the expected restore and confirm a restored whole credit appears as one artist in Pick artists.

`restore.sql` inserts only the columns that can take a value: `songs.artist_keys` is a generated column (migration 049), and Postgres computes it again from the restored `artist`. Before 2026-11-24 the script inserted every column, so a restore stopped at `songs` with `cannot insert a non-DEFAULT value into column "artist_keys"` and restored nothing.

Keep an occasional decrypted-or-encrypted copy outside GitHub (for example with the secrets DR backup), because artifacts expire after 90 days and live in the same GitHub account. (A legacy `s3://soundclash-songs-data/songs.csv` fallback was referenced here previously; that bucket was deleted in the 2026-05-07 AWS teardown and is gone.)

## 7. Routine Maintenance

| Cadence | Task |
|---|---|
| Weekly | Glance at Sentry dashboard for new error trends |
| Weekly | Glance at Supabase Realtime peers/msgs charts |
| Weekly | Glance that `catalog-backup.yml` ran green (a red run means no fresh catalog backup that week) |
| Monthly | Review free-tier utilization (`free-tier-budget.md` thresholds) |
| Monthly | Review Render bandwidth + service hours |
| Monthly | Update dependencies (Dependabot PRs): merge if green |
| Quarterly | Test rollback procedure (§2) on staging; actually do it |
| Quarterly | Test backup restore (§6): download and decrypt the newest catalog artifact, run `db/backups/restore.sql` against a scratch/preview DB and confirm catalog row counts |
| Annually | Rotate `ADMIN_PASSWORD` (§3.1) |
| Annually | Rotate Supabase service-role key (§3.2) |

## 8. Emergency Contacts

- **You**: see your password manager (intentionally not in public docs)
- **Supabase support** (free tier): community Discord + GitHub issues; no SLA
- **Render support**: support@render.com (no free-tier SLA)
- **Cloudflare**: dashboard support tab

For critical production issues on free tiers, expect community-grade support response (hours to days). Plan for self-service recovery.
