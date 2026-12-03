# PROJECT.md — Status Tracking

Last updated: 2026-12-03

For working rules and architectural constraints, see `CLAUDE.md`.
For the data model see `docs/domain-model.md`; for runbooks see `docs/operations.md`.

**Verification basis:** every statement below was checked against source and
tests in this worktree by static inspection. Anything that depends on live
infrastructure (deployed env values, a real Meta account, a real Postgres or
Supabase project) is explicitly marked *unverified*.

## Phase status

| Phase | Status |
|---|---|
| 1 — Collector + storage foundation | Complete in code |
| 2 — Real Dashboard (Admin/Client panels, Supabase Auth, feature surfaces) | Implemented in code; deployment config unverified |
| 3 — Meta Marketing API (replaces Playwright) | Not started |
| 4 — WhatsApp chatbot (separate future phase) | Deferred, not started, no Domain Model |

## Runtime architecture (verified in code)

- Production runtime database is **SQLite** (`packages/database`, 15 migrations
  `001`–`015`). `DATABASE_PROVIDER` defaults to `sqlite` and the checked-in
  collector env setup writes `DATABASE_PROVIDER=sqlite`.
- **Supabase is used for Authentication only.** The dashboard's
  `lib/auth/supabase.ts` uses `@supabase/ssr` email/password sign-in and cookie
  sessions; `lib/auth/supabase-admin.ts` uses the service-role key server-side
  for user provisioning.
- A Postgres implementation and 8 migrations (`src/migrations-pg`, `001`–`008`)
  exist and are wired as a *selectable* provider (`DATABASE_PROVIDER=supabase`),
  but no checked-in configuration selects it as the application database
  (`packages/database/src/provider.ts:84-181`, `apps/dashboard/lib/db.ts:93-129`).
  Whether any live deployment selected it is **unverified**.
- Migration numbering: SQLite `001`–`015`; Postgres `001`–`008` (verified by
  `test/migrations.test.ts` and `test/migrations-pg.test.ts`).
- The domain model has **13 entities** (see `docs/domain-model.md`), not the 10
  or 11 stated in older docs.

## Scheduling and collection (verified in code)

- The Collector is triggered by the systemd **user timer** `meta-collector.timer`
  (`OnBootSec=5min`, `OnUnitActiveSec=30min`, `AccuracySec=1min`,
  `Persistent=true`) in `deploy/systemd/`. The timer polls; the per-package
  frequency decides actual collection. The oneshot service deliberately is not
  enabled. Both a user-scope and a legacy system-scope installer exist.
- At startup the collector reconciles stale running jobs older than **15 minutes**
  (`apps/collector/src/index.ts:13-32`): they become `failed` with
  `errorMessage = "interrupted: the collector process ended before this job was
  completed"` and `finishedAt = now`. The wrapped `reconcileInterruptedJobs`
  function itself has no direct unit test; the underlying repository behaviour is
  tested in `packages/database/test/collector-job-repository.test.ts`.
- Eligibility, checked before the due-check (`collection-scheduler.ts:343-367`):
  1. AdAccount has `metaConnectionId`, otherwise skip `no_connection`.
  2. Connection row exists, otherwise skip `connection_missing`.
  3. `campaignReportingEnabled` is true, otherwise skip `reporting_stopped`.
  4. `isMetaConnectionReady(connection)` holds (not disconnected,
     `provisioningState === "connected"`, `lastVerifiedAt !== null`), otherwise
     skip `connection_not_ready`.
  Ineligibility is a deliberate skip, never a failed `CollectorJob`.
- Due-check: `collectionFrequency` is collections **per day**;
  `interval = 24h / frequency`; due when there is no previous
  `CollectorJob.startedAt` or `now - lastRunAt >= interval` (frequency
  normalizes to 1 for missing/invalid values).
- Skip reason codes: `no_connection`, `connection_missing`, `reporting_stopped`,
  `connection_not_ready`, `not_due`. Log lines:
  - `[Collector] reconciled <n> interrupted job(s)`
  - `[Collector] interrupted-job reconciliation failed; continuing with the scheduler: ...`
  - `[Scheduler] not collecting adAccountId=<id> reason=connection_not_ready state=<state> status=<status>`
  - `[Scheduler] collecting adAccountId=<id> (frequency=<n>/day, lastRunAt=<iso|never>)`
  - `[Scheduler] evaluated=<n> collected=<n> skipped=<n> skippedReasons={no_connection:...,connection_missing:...,reporting_stopped:...,connection_not_ready:...,not_due:...}`
- Browser Control details (routes, HMAC grants, session cap, idle reaper,
  recovery) are in `docs/browser-control.md`.

## Metrics (verified in code)

- **Link clicks are the standard.** "Link clicks" feeds both `clicks` and
  `linkClicks`; "Clicks (all)" is secondary and stored as `clicksAll`.
- CTR/CPC use the link-rate columns `CTR (link click-through rate)` and
  `CPC (cost per link click) (USD)`. The "(all)" rate aliases were removed.
  When a link-rate column is absent/blank, CTR/CPC are derived from the stored
  counts (`linkClicks / impressions * 100`, `spend / linkClicks`; zero denominator
  yields 0).
- CSV numbers use strict Meta parsing: `.` is always decimal, `,` always
  thousands; empty markers normalize to 0 in a snapshot.
- Reporting dates `MM/DD/YYYY` (and canonical `YYYY-MM-DD`) are parsed month-first
  to UTC midnight; `Cost per results` is accepted alongside `Cost per result`.

## What's implemented (in code)

- pnpm monorepo; Next.js 15 App Router, RTL/Persian, dark mode, shadcn/ui + Radix.
- Auth boundary (`lib/auth/`): mock provider for dev/test, real Supabase
  email/password provider with `@supabase/ssr` cookie sessions, middleware
  refresh, server-only admin client, and user provisioning/lifecycle services.
- Domain Model: 13 entities — User, Client, Package, AdminAssignment,
  CampaignAssignment, MetaConnection, AdAccount, Campaign, InsightSnapshot,
  DashboardPreference, AuditLog, CollectorJob, PricingRule.
- Storage-agnostic repository interfaces in `packages/shared`; SQLite and
  Postgres implementations in `packages/database`; migrations, seed and demo seed.
- Real Collector: persistent sessions via Browser Control, Meta Connection
  verification, scheduled eligibility/due checks, "Quick export" CSV-based
  collection, strict metrics parser, campaign discovery, stale-job reconciliation.
- Real Dashboard: client KPI dashboard with pricing, KPI configuration,
  reporting-period selector, and consumption of Package feature flags
  (`charts`, `dataExport`, `advancedReporting`); Admin panel for packages,
  pricing, KPI config, clients, ad accounts, Meta connections and users;
  audit trail.

## Known issues / open items

1. **"All ads" tab click warns** in `switchToAllAdsView()`
   (`apps/collector/src/meta-ads-scraper.ts:152-174`, warning text:
   `[Collector] could not find/click the "All ads" tab — continuing with whatever view is currently active`).
   It fails open and does not block the job. How often it fires in production is
   **unverified**; no test covers the catch path. The selector should be
   re-verified against real DOM evidence before it is relied on.
2. **No RLS in Postgres migrations.** None of the 8 `migrations-pg/*.sql` files
   contain `ENABLE ROW LEVEL SECURITY` or `CREATE POLICY`. Postgres is not the
   live application database in any checked-in configuration, so this is not an
   active exposure today; it must be addressed before switching to Postgres.
3. **Snapshots are cumulative**, never deltas. Reporting-window bounds are
   stored from the CSV and never inferred from `capturedAt`. The dashboard's
   period selector filters on `captured_at`, not on those bounds, and no test
   ties CSV reporting bounds to a dashboard period — **period semantics are
   unverified**.
4. **`clicks` and `linkClicks` are duplicate default KPIs.** Both are in
   `DEFAULT_VISIBLE_KPIS` and both read the same "Link clicks" column, so the
   default dashboard shows the same number twice under two labels.
5. **`resultIndicator` is not stored.** It appears only in a test CSV fixture;
   no entity field, parser alias, scraper label or migration stores it. Only
   `results` and `costPerResult` are persisted.
6. **Full pipeline unverified with real non-zero data.** Only exercised against
   a real logged-in session and a draft/zero-delivery campaign (correctly
   produced "No data available" without crashing).
7. **Collector test script references a missing file**
   (`test/b1-live-session-probe.test.ts` in `apps/collector/package.json:13`).
   Whether `pnpm test` currently passes is **unverified** in this worktree (no
   tests were run here).
8. **Two systemd installers coexist** (user-scope and legacy system-scope).
   Which one was used on the target host is **unverified**.
9. **Browser Control secrets/host state unverified.** Whether linger is enabled,
   the env file exists, or the timer is active on the deployed host cannot be
   checked from the repository.

Older issues that are now resolved in code: feature flags are consumed by the
dashboard; scheduling exists; Supabase Auth is implemented; the raw CSV is no
longer logged in full (only column names/shape).

## Pending work (priority order)

1. Validate the full Collector pipeline against a real spending campaign with
   non-zero metrics.
2. Verify the "All ads" tab selector against real DOM evidence.
3. Decide the duplicate `clicks`/`linkClicks` default KPI presentation.
4. Add RLS to the Postgres migrations before any Postgres deployment.
5. Clarify reporting-window semantics between stored bounds and dashboard periods.
6. (Separate phase) WhatsApp Business Cloud API chatbot — own Domain Model + plan.

## Verification commands

```bash
# Database
cd packages/database
pnpm run migrate
pnpm run seed
pnpm run demo-seed        # repeatable synthetic demo dataset; --reset rebuilds
pnpm run test

# Collector (see Known issue #7)
cd apps/collector
pnpm run test
pnpm run bootstrap-session   # one-time manual login, headful (off-production)

# Dashboard
cd apps/dashboard
pnpm test
pnpm build
```

No tests, builds or live commands were executed during this documentation update.
