# Environment variables

Names and purpose only — no values. Secrets are never committed; see `.env.example`
for placeholders and `docs/operations.md` for handling rules.

## Dashboard — authentication

| Name | Purpose | Required |
|---|---|---|
| `AUTH_PROVIDER` | Selects `mock` (dev/test) or `supabase` provider; must be `supabase` in real production | Yes in production |
| `ALLOW_MOCK_IN_PRODUCTION` | Demo-only opt-in that permits `mock` auth under `NODE_ENV=production`; must not be enabled in real production | No |
| `SUPABASE_URL` | Supabase Auth project URL (anon-key boundary) | If `AUTH_PROVIDER=supabase` |
| `SUPABASE_ANON_KEY` | Supabase anon/public key for `@supabase/ssr`; never the service-role key | If `AUTH_PROVIDER=supabase` |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-only Supabase Admin API key used for user provisioning; never sent to the browser | Only for admin provisioning with Supabase |

## Dashboard — storage

| Name | Purpose | Required |
|---|---|---|
| `DATABASE_PROVIDER` | Selects `sqlite` (default) or the selectable `supabase`/Postgres provider | No |
| `DATABASE_PATH` | Overrides the SQLite database file location | No |
| `DATABASE_URL` | Postgres session-mode connection string | Only if `DATABASE_PROVIDER=supabase` |
| `PGSSLMODE` | TLS opt-out for local Postgres testing | No |

## Browser Control, Collector and Dashboard bridge

| Name | Purpose | Required |
|---|---|---|
| `BROWSER_CONTROL_SECRET` | Shared HMAC-SHA256 signing secret for Dashboard ↔ Browser Control and Collector grants; minimum length enforced; same name read by all three components | Yes in production |
| `BROWSER_CONTROL_HOST` | Loopback bind address for the Browser Control listener; non-loopback values are refused | No (loopback default) |
| `BROWSER_CONTROL_PORT` | Browser Control listener port | No |
| `BROWSER_CONTROL_BASE_URL` | Optional override of the loopback base URL used by the bridge clients | No |

## Collector

| Name | Purpose | Required |
|---|---|---|
| `COLLECTOR_USER_DATA_DIR` | Persistent browser profile directory (legacy/off-production session path); never commit | No |
| `COLLECTOR_ADS_MANAGER_BASE_URL` | Meta Ads Manager campaigns base URL used by the collector | No |
| `COLLECTOR_NAVIGATION_TIMEOUT_MS` | Navigation timeout for slow Meta pages | No |
| `COLLECTOR_TARGET_BASE_URL` | Target URL used only by one-off debug scripts | No |

## Runtime / tooling

| Name | Purpose | Required |
|---|---|---|
| `NODE_ENV` | Production guards for auth and Collector browser source; set by the systemd units and build | Set by runtime |
| `HOME`, `PATH`, `COREPACK_ENABLE_DOWNLOAD_PROMPT` | Process/tooling environment set in the Browser Control systemd unit | Deployment-managed |
| `DISPLAY`, `XAUTHORITY` | Internal child display-process environment set by the display manager | Internal |

## Tests only

| Name | Purpose |
|---|---|
| `TEST_DATABASE_URL` | Enables Postgres integration tests (skipped when unset) |
| `COLLECTOR_CDP_SMOKE` | Opt-in for the CDP smoke test |
| `TZ` | Used by dashboard date-formatting tests |
