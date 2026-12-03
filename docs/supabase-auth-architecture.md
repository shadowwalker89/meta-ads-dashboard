# Supabase Auth Architecture

Status: **implemented in code**, not a stub. The auth boundary isolates the
provider, so switching dev/test from mock to Supabase requires no dashboard
changes. The live deployment configuration and a real Supabase project are
**unverified** from this repository.

## The core rule

The dashboard must never know whether authentication comes from the mock
provider or from Supabase. Everything below `apps/dashboard/lib/auth/`
is the only place that knows.

```
Supabase Auth identity                    mock cookie (dev/test only)
         │                                        │
         ▼                                        ▼
AuthProvider.getSession() ──► AuthIdentity { id, provider }
         │
         ▼
AuthUserMapper.findByAuthId(authId) ──► application User (SQLite runtime today,
                                         Postgres implementation exists)
         │
         ▼
access.ts  (the single authorization boundary — unchanged)
```

Role, client relationship and admin assignments always come from the
application `User` row, never from the auth provider or the cookie. An identity
with no matching `User` row throws in `resolveCurrentUser()`
(`lib/auth/index.ts`) — it never becomes anonymous authorization.

## Provider selection (`lib/auth/config.ts`)

Pure function `resolveAuthProviderName(env)`, imported by edge middleware:

| `NODE_ENV` | `AUTH_PROVIDER` | `ALLOW_MOCK_IN_PRODUCTION` | Result |
|---|---|---|---|
| production | `supabase` | any | `supabase` |
| production | `mock` | `true` | `mock` (explicit demo-only opt-in; insecure) |
| production | unset / `mock` | unset | **throws** — no silent fallback |
| dev/test | unset | any | `mock` |
| dev/test | `mock` / `supabase` | any | as given |
| any | anything else | any | **throws** |

The demo override exists for a SQLite VPS demo; it must not be enabled in a
real production deployment. Database provider selection (`DATABASE_PROVIDER`) is
independent of auth provider selection.

## Mock provider (`lib/auth/mock.ts`, `lib/mock-auth.ts`)

Dev/test only. The `mock-session` cookie holds only `{ userId }` — no role, no
clientId. `signIn` validates the email against the application User repository,
so only seeded accounts can log in. `parseMockSession` rejects cookies with
extra claims. The session store is injectable.

## Supabase provider (`lib/auth/supabase.ts`) — real implementation

- Uses `createServerClient` from `@supabase/ssr`, with cookie `getAll`/`setAll`
  backed by `next/headers` `cookies()`. Cookies are Supabase-managed; token
  refresh errors on cookie writes are swallowed.
- Constructor and client factory validate `SUPABASE_URL` and
  `SUPABASE_ANON_KEY` and throw if either is missing.
- `signIn` calls `supabase.auth.signInWithPassword`, requires a password, throws
  on SDK error or missing user, and returns an identity
  `{ id: data.user.id, email?, provider: "supabase" }`.
- `getSession` calls `supabase.auth.getUser()` and returns `null` on
  error/no user. `signOut` calls `supabase.auth.signOut()` and throws on error.
- `SupabaseAuthUserMapper` maps by `users.findByAuthId(authId)` first. On a miss
  it may fall back to `findByNormalizedEmail(normalizedEmail)`;
  `persistEmailLink` (false by default) controls whether the authId is written
  back. So mapping is authId-primary with an email bridge, not authId-only.
- Email/password only: no OAuth/PKCE, OTP or magic-link flow is implemented.
- Only the anon key belongs in this browser-safe boundary. The service-role key
  is server-only.

### Admin client (`lib/auth/supabase-admin.ts`)

Uses `createClient` from `@supabase/supabase-js` with `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY`, `autoRefreshToken: false`, `persistSession: false`.
It exposes `createUser`, `deleteUser`, `getUserById`, `updateUserById` and is
called by `lib/user-provisioning.ts` and `lib/user-lifecycle.ts`. It is never
imported into client code. `SUPABASE_SERVICE_ROLE_KEY` is not listed in
`.env.example`.

## Middleware (`middleware.ts`, `lib/auth/supabase-middleware.ts`)

- Resolves the provider via the pure config function; unparseable config fails
  open at the edge (`access.ts` fails closed). Matcher is `/dashboard/:path*`.
- Mock mode: `NextResponse.next()` — no redirect here; the dashboard layout
  performs the unauthenticated redirect.
- Supabase mode: builds a request-scoped server client, writes refreshed cookies
  to both request and response, and calls `await supabase.auth.getUser()` to
  trigger refresh. It does not redirect.
- Whether a real expired token is refreshed against a live Supabase project is
  **unverified** (tests use a fake client).

## Tenant relationship / RLS

```
Auth user.id ──► application User ──► role / clientId / admin assignments
                                           │
                                           ▼
                         accessibleClientIds(): the rule RLS should encode
```

No RLS policies exist in `packages/database/src/migrations-pg` (001-008), and
Postgres is not the live application database in any checked-in configuration.
Adding RLS is required before any Postgres deployment. The current `client-pg.ts`
opens a direct session-mode connection string, which would bypass RLS if it
were introduced without changing that path.

## Dynamic rendering (required)

Auth-scoped routes resolve a request cookie and provider config, so they must
not be statically prerendered. The following declare
`export const dynamic = "force-dynamic"`: `app/page.tsx`, `app/login/page.tsx`,
and `app/(dashboard)/layout.tsx` (covers all dashboard pages).

## Environment (names only; see `docs/environment.md`)

`AUTH_PROVIDER`, `ALLOW_MOCK_IN_PRODUCTION`, `SUPABASE_URL`,
`SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`. No values are recorded here.

## Still not implemented / unverified

- OAuth/PKCE/OTP flows, a browser-side session helper, and RLS policies.
- Any Supabase Postgres data swap: the data layer remains SQLite at runtime.
- Live project state, deployed env values, and real token refresh behaviour.
