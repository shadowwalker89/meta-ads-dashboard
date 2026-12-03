# Browser Control

Browser Control is a loopback-only service owned by the Collector deployment. It
owns the human-created Meta browser sessions; the Collector never logs in and
never owns a browser. Source: `apps/collector/src/browser-control-*.ts`,
`packages/shared/src/browser-control/`.

## Routes

HTTP (all paths in `packages/shared/src/browser-control/protocol.ts`):

| Path | Method | Purpose |
|---|---|---|
| `/status` | GET | Liveness/readiness probe; returns `{"status":"ok"}`; no auth, no connection data |
| `/prepare` | POST | Start (or reuse) the human browser for a connection; returns viewer grant + VNC password |
| `/close` | POST | Destroy the connection's browser and display resources |
| `/verify` | POST | Verify an already open human session (no cookies harvested) |
| `/collect` | POST | Collect one ad account's metrics in a new page of the already signed-in context |
| `/attach` | POST | Hand an authorized caller the loopback CDP endpoint for an already open session |
| `/ws/:connectionId?grant=<token>` | WS | noVNC viewer upgrade; single-use viewer grant in the query string |

There is no `/health` route — use `/status`. JSON routes require the
`x-browser-control-grant` header. No route accepts a host, port, display number or
profile directory from a client; every backend is resolved server-side from an
authorized connection id.

The service binds loopback only (`BROWSER_CONTROL_HOST` defaults to `127.0.0.1`,
`BROWSER_CONTROL_PORT` defaults to `7443`). `assertLoopbackHost` refuses any
non-loopback address at config time, and the listener binds the validated host
explicitly. It is never published through nginx.

## Grants (HMAC)

- Shared secret: `BROWSER_CONTROL_SECRET`, minimum 32 characters; missing/short
  secret is a hard startup failure. The same name is read by the Dashboard and
  the Collector client. No value is stored in the repository or passed on a
  command line.
- Token format: `base64url(canonical) + "." + base64url(HMAC-SHA256(secret, canonical))`
  with signing context `browser-control-grant-v1`; verified with constant-time
  `crypto.subtle.verify`. Canonical fields: `v, sub, aud, iat, exp, nonce`.
- Service grants: 30 s TTL, 5 s skew, 60 s hard lifetime. Viewer grants: 60 s
  TTL, 5 s skew, 120 s hard lifetime.
- `aud` separates service from viewer grants. Nonces are burned on first use by
  separate in-memory replay stores, so grants are single-use. The VNC password
  is never placed in a URL.

## Session cap and idle reaper

- `MAX_CONCURRENT_BROWSER_SESSIONS = 2`
  (`apps/collector/src/remote-browser-display-manager.ts`). A third start is
  refused with `BrowserSessionCapacityError` (surfaced as `409 invalid_state`);
  the slot is released on close or failed creation. A Collector CDP attach costs
  no slot.
- Idle reaper: after **45 minutes** of inactivity a session is eligible; one
  timer evaluates every **60 seconds** (`browser-session-idle-reaper.ts`). It
  skips sessions with an active collection and closes others through the same
  path `/close` uses.
- The reaper is started after the listener binds and stopped before the runtime
  is torn down (`browser-control-process.ts:259-296`). A lifecycle regression
  test asserts it is still alive before shutdown. This fixes an earlier bug
  where an eager stop left it inactive.

## `/attach → /prepare → /attach` recovery

If the idle reaper closed a session, `/attach` answers `session_not_ready`. The
Collector then POSTs `/prepare` once to reopen the same persistent profile and
retries `/attach` (`browser-control-collect-client.ts`). The `/prepare` response
body is deliberately discarded; a test asserts the exact request sequence
`["/attach", "/prepare", "/attach"]` with identical bodies.

## Verification requires the Ads Manager Campaigns page

`/verify` inspects tabs that are already open in the connection's browser and
uses the project's single `isSessionLoggedIn()` detector: a visible exact-text
"Campaigns" element (the Ads Manager sidebar indicator is a `<div>`, not a
link). A tab sitting on a generic Meta page will not verify. Verification does
not check an exact URL, reads no cookies/localStorage/IndexedDB, writes no
handoff data, and never closes the operator's tabs. A connection must be opened
and human-logged-in through the Admin → Meta Connections UI before verification
can succeed.

## Hard rules

- Never automate Meta login: no email/password filling, 2FA, OTP, CAPTCHA bypass.
- No cookies, tokens or Playwright storage state are stored by the application.
- Iranian clients are out of scope (Meta sanctions compliance).
- No real ids, emails, hostnames or secrets belong in documentation.
