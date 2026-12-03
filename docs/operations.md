# Operations runbooks

Scope: facts verified from `deploy/systemd/`, package scripts and source in this
repository. Anything requiring live infrastructure is marked **unverified**.
No real ids, emails, hostnames or secrets appear here.

## Health check

- **Browser Control**: `GET /status` on the loopback listener returns HTTP 200
  with `{"status":"ok"}` (liveness only; reveals no connection data). Startup
  logs `[BrowserControl] listening on ...` and clean shutdown logs
  `[BrowserControl] stopped`. Other routes require a grant and are not probes.
- **Collector**: check the user timer and the last oneshot run:
  `systemctl --user list-timers meta-collector.timer`,
  `systemctl --user is-active meta-collector.timer`,
  `journalctl --user -u meta-collector.service -f`.
  Look for `[Collector] reconciled ...`, `[Scheduler] evaluated=...`, and any
  `[Scheduler] ... reason=...` warning. An ineligible skip is normal.
- **Dashboard**: there is no designed health endpoint in the repository. `GET /`
  redirects to `/dashboard` or `/login` and can be used as a crude liveness
  check only. `GET /api/dashboard/export` is an auth-protected CSV download,
  not a health probe. Whether an external health check exists is **unverified**.

## Deploying Collector changes

The user-scope installer is `deploy/systemd/setup-collector-user.sh`. It must be
run as the deployment user; it requires linger, copies the two units into the
user unit directory, validates them with `systemd-analyze --user verify`, reloads
the user manager, and enables/starts only the **timer**. It deliberately does
not touch Browser Control and does not run a collection. The legacy
`setup-collector.sh` installs the same units at system scope — two management
planes coexist; which one is used on a given host is **unverified**.

After changing collector code:

1. Review the env file (name only; never print its values) — the unit requires
   it and fails loudly if absent. Secret handling is by file redirection only,
   never argv or shell echo.
2. Apply the units and reload the user manager via the installer above.
3. Check `systemctl --user list-timers meta-collector.timer` and the journal.
4. If a run is needed immediately (deliberate, one-off):
   `systemctl --user start meta-collector.service`.
5. To stop scheduling: `systemctl --user stop meta-collector.timer`; to disable:
   `systemctl --user disable meta-collector.timer`.

Every run first fails stale `running` jobs older than 15 minutes, so a crashed
run cannot stay "running" forever.

Browser Control is a separate long-running unit (`meta-browser-control.service`).
There is **no installer script and no explicit restart command for it in this
repository**; changing its code requires a host-specific procedure that is
**unverified** here. Its unit uses a Node loader directly, loopback bind,
graceful SIGTERM teardown and `Restart=on-failure`.

## Deploying dashboard changes

Build/test commands in the repository:

```bash
pnpm install
pnpm lint                       # pnpm --recursive lint
pnpm build                      # pnpm --recursive build
pnpm --filter dashboard test
pnpm --filter dashboard dev
```

Production guard: with `NODE_ENV=production`, `AUTH_PROVIDER` must be `supabase`
unless the explicit demo override is set. Failed config throws on startup; edge
middleware fails open while `access.ts` fails closed. Database migrations run
from the dashboard layout and export route at request time (SQLite) or via
`prepareDatabase()` (Postgres branch).

**No dashboard deploy script, systemd unit, container config, or hosting config
exists in this repository** (`apps/dashboard/README.md` is generic template
boilerplate). How the dashboard is deployed or served in production is
**unverified**.

## Dashboard rebuild with rollback

Grounded steps only:

1. From a known-good checkout, run `pnpm install`, `pnpm --filter dashboard test`,
   `pnpm --filter dashboard build`. The build output is ignored by git.
2. Start/serve with `pnpm --filter dashboard start` (`next start`).
3. Rollback consists of rebuilding from a previously known-good commit/tag and
   re-serving that build, then re-running lint/tests.

The process manager, publish mechanism, build output location, nginx/TLS config
and any version-switching mechanism are **not in the repository** and therefore
**unverified**; do not assume a specific hosting platform.

## Backup

There is no backup script, schedule, destination or restore drill in the
repository. The only in-repo mention of "backup" is a comment about file
permissions.

Grounded facts: the SQLite database location is resolved from the workspace
root (default under `packages/database/data/app.db`) or `DATABASE_PATH`; SQLite
runs in WAL mode, so `-wal` and `-shm` sidecar files exist and are gitignored.

A safe, minimal procedure derived from those facts:

1. Pause writers first (`systemctl --user stop meta-collector.timer`, and avoid
   dashboard writes while copying).
2. Copy the database file **together with** its `-wal` and `-shm` sidecars, or
   use an external SQLite backup tool (not provided in this repo).
3. Store the copy outside the repository; never include env files or secrets.
4. Restoring and verifying a backup is **unverified** — no in-repo procedure
   exists. Do not claim a backup is good without a restore test.

## Data/schema commands

```bash
cd packages/database
pnpm run migrate
pnpm run seed
pnpm run demo-seed          # synthetic demo data only; --reset rebuilds it
pnpm run migrate:pg         # Postgres migrations (not the runtime database)
```

`demo-seed --reset` deletes only demo rows; non-demo rows are not touched.
