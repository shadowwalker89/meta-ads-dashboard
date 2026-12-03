# Meta Ads Dashboard

A PWA reporting dashboard for a Meta Ads agency managing multiple clients across
different admins. Reports campaign performance to internal admins and external clients.

See `CLAUDE.md` for AI-assistant working rules, `PROJECT.md` for status/known issues,
and `docs/` for the domain model, operations runbooks and environment reference.

## Stack

- **Dashboard**: Next.js 15, React 19, TypeScript, Tailwind CSS v4, shadcn/ui
  (Radix primitives — see CLAUDE.md; do not switch to Base UI)
- **Collector**: Node.js + Playwright, driven by a loopback-only Browser Control
  service that owns human-created Meta sessions (no automated login)
- **Runtime database**: SQLite via `better-sqlite3` (`packages/database`), 15
  migrations (`001`–`015`). Supabase is used for **Authentication only**.
  A Postgres repository implementation and 8 migrations (`src/migrations-pg`,
  `001`–`008`) exist, but no checked-in configuration selects Postgres as the
  application database. See `docs/environment.md`.
- **Monorepo**: pnpm workspaces

## Structure

```
apps/
  dashboard/     Next.js app (mock auth in dev/test, Supabase Auth in production;
                 client KPI dashboard, pricing, admin panel)
  collector/     Scheduled collector + Browser Control service
packages/
  shared/        Domain types + storage-agnostic Repository interfaces
  database/      SQLite + Postgres implementations, migrations, seed
docs/
  domain-model.md                  Entity definitions, relationships, ownership
  supabase-auth-architecture.md    Auth boundary and real Supabase provider
  browser-control.md               Routes, security model, session lifecycle
  operations.md                    Runbooks (health, deploy, rebuild, backup)
  environment.md                   Variable names and purpose only
```

## Setup

```bash
pnpm install
```

### Database

```bash
cd packages/database
pnpm run migrate
pnpm run seed                    # 3 packages, 1 super admin, 3 admins, 10 clients
pnpm run create-test-ad-account  # one-off: creates 1 AdAccount for the 1st client
pnpm run test
```

`pnpm run demo-seed` creates a fully synthetic demo dataset (no real Meta
account or session needed). `pnpm run migrate:pg` runs the Postgres migrations,
but Postgres is not the runtime database in any checked-in configuration.

### Dashboard

```bash
cd apps/dashboard
pnpm dev
# → http://localhost:3000/login (mock auth in dev/test; pick a role)
```

Real production uses `AUTH_PROVIDER=supabase`. See
`docs/supabase-auth-architecture.md` and `docs/environment.md`.

### Collector

The Collector is **scheduled**, not normally run by hand. A systemd **user**
timer in `deploy/systemd/` (`meta-collector.timer`) triggers the oneshot
`meta-collector.service` on a polling cadence; each tick evaluates eligibility
and the package's collection frequency. See `docs/operations.md`.

A human must still create the Meta session once per Meta connection. In
production this is done through the Browser Control service and the Admin →
Meta Connections UI (`/dashboard/admin/meta-connections`); see
`docs/browser-control.md`. The legacy `pnpm run bootstrap-session` command
opens a visible browser and remains available for off-production development;
it is not the production browser path.

Required Ads Manager **Columns → Customize columns** setup (one-time, per ad
account — the CSV export depends on it):

- **Campaign name** (required; without it the exporter cannot identify rows)
- Impressions, Reach, Amount spent (USD)
- **Link clicks**
- **CTR (link click-through rate)**
- **CPC (cost per link click) (USD)**
- **Clicks (all)** (secondary KPI only — never used as the source of CTR/CPC)
- CPM (cost per 1,000 impressions) (USD)
- Cost per result / Cost per results
- Reporting starts, Reporting ends

`Campaign ID` is optional but lets campaigns be matched by their stable Meta id.
Link clicks are the standard: `clicks` and `linkClicks` both read the
"Link clicks" column, while "Clicks (all)" is stored separately as `clicksAll`.
When a link-rate column is missing or blank, CTR/CPC are derived from the stored
link counts — Meta's "(all)" rate columns are deliberately not substituted.

Set an AdAccount's real Meta account id from the Admin panel
(`/dashboard/admin/clients`). For a one-off manual collection run:

```bash
systemctl --user start meta-collector.service
# or, off-production only:
cd apps/collector && pnpm start
```

### Scope note

Iranian clients are explicitly out of scope for this project (Meta sanctions
compliance — see CLAUDE.md).
