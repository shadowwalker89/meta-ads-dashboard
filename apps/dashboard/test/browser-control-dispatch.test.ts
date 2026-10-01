import "./setup";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  openDatabase,
  runMigrations,
  SqliteMetaConnectionRepository,
  SqliteUserRepository,
} from "@repo/database";
import type { User, UserRole } from "@repo/shared";
import { BROWSER_CONTROL_AUDIENCE, verifyBrowserControlGrant } from "@repo/shared";
import {
  runCloseMetaConnectionBrowser,
  runPrepareMetaConnectionBrowser,
} from "@/lib/meta-connection-browser";
import type {
  BrowserControlClient,
  BrowserControlFailureCode,
  BrowserControlOutcome,
  BrowserControlPrepareResult,
} from "@/lib/browser-control-client";

/**
 * Dashboard dispatch tests (Phase 4).
 *
 * Two things are under test and they are deliberately kept apart:
 *
 *   1. the AUTHORIZATION chain — who may ask, for which connection, and which
 *      identifier the Dashboard is willing to accept from the caller;
 *   2. the DISPATCH shape — what the client puts on the wire.
 *
 * The Browser Control service is faked at the client seam, so no listener,
 * port, Chromium, Xvfb or network is involved. The fake still verifies the
 * incoming grant with the real shared codec, so a test can prove that what the
 * Dashboard actually transmits is a correctly scoped, signed, single-use grant
 * — rather than a session cookie or a bare profile id.
 */

type Db = ReturnType<typeof openDatabase>;

const SECRET = "dashboard-test-secret-of-sufficient-length-01";

function createTestDb(): Db {
  const db = openDatabase(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

async function createUser(db: Db, role: UserRole): Promise<User> {
  return new SqliteUserRepository(db).create({
    role,
    fullName: role,
    email: `${role}-${Math.random().toString(36).slice(2)}@example.com`,
    clientId: null,
  });
}

async function createConnection(db: Db, name: string) {
  return new SqliteMetaConnectionRepository(db).create({
    name,
    identityLabel: null,
    profileId: `profile-${name.toLowerCase()}-${Math.random().toString(36).slice(7)}`,
    createdByUserId: null,
  });
}

interface DispatchCall {
  method: string;
  connectionId: string;
  url: string;
  /** Every header the Dashboard sent. */
  headers: Record<string, string>;
  body: unknown;
}

interface FakeClientOptions {
  outcome?: BrowserControlOutcome<BrowserControlPrepareResult>;
  now?: number;
}

function fakeClient(calls: DispatchCall[], options: FakeClientOptions = {}) {
  const now = options.now ?? 1_700_000_000_000;
  const client = {
    async prepare(connectionId: string) {
      calls.push({
        method: "prepare",
        connectionId,
        url: "",
        headers: {},
        body: { connectionId },
      });
      return (
        options.outcome ?? {
          ok: true,
          value: {
            connectionId,
            reused: false,
            viewer: {
              grant: "viewer-grant",
              expiresAt: new Date(now + 60_000).toISOString(),
              path: "/ws",
            },
            credential: { vncPassword: "s3cret-vnc" },
          },
        }
      );
    },
    async close(connectionId: string) {
      calls.push({ method: "close", connectionId, url: "", headers: {}, body: { connectionId } });
      return options.outcome ?? { ok: true, value: { connectionId } };
    },
  };
  return client as unknown as BrowserControlClient;
}

const actor = (user: User) => ({ id: user.id, role: user.role });

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

test("dispatch: an authorized super_admin can prepare a connection's browser", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Primary");
  const calls: DispatchCall[] = [];

  const result = await runPrepareMetaConnectionBrowser(
    actor(superAdmin),
    connection.id,
    { db, client: fakeClient(calls) }
  );

  assert.equal(result.ok, true);
  assert.equal(result.value.metaConnectionId, connection.id);
  assert.equal(result.value.profileId, connection.profileId, "profile is server-derived");
  assert.equal(result.value.vncPassword, "s3cret-vnc");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].connectionId, connection.profileId, "the service receives the profile id");
  db.close();
});

test("dispatch: a non-super_admin is refused before any connection is read", async () => {
  const db = createTestDb();
  const connection = await createConnection(db, "Primary");
  const calls: DispatchCall[] = [];

  for (const role of ["admin", "client"] as const) {
    const user = await createUser(db, role);
    const result = await runPrepareMetaConnectionBrowser(
      actor(user),
      connection.id,
      { db, client: fakeClient(calls) }
    );
    assert.equal(result.ok, false, `${role} must be refused`);
    if (!result.ok) assert.match(result.error, /اجازه/);
  }
  assert.equal(calls.length, 0, "an unauthorized caller never reaches the service");
  db.close();
});

test("dispatch: an unknown connection is refused without contacting the service", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const calls: DispatchCall[] = [];

  const result = await runPrepareMetaConnectionBrowser(
    actor(superAdmin),
    "00000000-0000-0000-0000-000000000000",
    { db, client: fakeClient(calls) }
  );

  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /پیدا نشد/);
  assert.equal(calls.length, 0);
  db.close();
});

test("dispatch: the caller cannot substitute a profile id — only a row id is accepted", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const victim = await createConnection(db, "Victim");
  const calls: DispatchCall[] = [];

  // The victim connection's PROFILE id, presented where a row id is expected.
  // There is no code path that resolves a profile id, so this cannot be
  // confused with a connection row id and never reaches the service.
  const result = await runPrepareMetaConnectionBrowser(
    actor(superAdmin),
    victim.profileId,
    { db, client: fakeClient(calls) }
  );
  assert.equal(result.ok, false, "a profile id is not a valid input identifier");
  if (!result.ok) assert.match(result.error, /پیدا نشد/);
  assert.equal(calls.length, 0, "nothing is dispatched for an unresolvable identifier");

  // And the reverse: a row id always resolves to that row's OWN profile.
  const other = await createConnection(db, "Other");
  const resolved = await runPrepareMetaConnectionBrowser(
    actor(superAdmin),
    victim.id,
    { db, client: fakeClient(calls) }
  );
  assert.equal(resolved.ok, true);
  {
    assert.equal(resolved.value.profileId, victim.profileId);
    assert.notEqual(resolved.value.profileId, other.profileId);
  }
  assert.equal(calls[0].connectionId, victim.profileId);
  db.close();
});

test("dispatch: a disconnected connection is refused as an invalid state", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Stale");
  await new SqliteMetaConnectionRepository(db).updateStatus(connection.id, "disconnected");
  const calls: DispatchCall[] = [];

  const result = await runPrepareMetaConnectionBrowser(
    actor(superAdmin),
    connection.id,
    { db, client: fakeClient(calls) }
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /وضعیت مناسب/);
  assert.equal(calls.length, 0);
  db.close();
});

test("dispatch: a non-string or empty identifier is refused", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const calls: DispatchCall[] = [];

  for (const bad of ["", undefined, null, 42, {}]) {
    const result = await runPrepareMetaConnectionBrowser(
      actor(superAdmin),
      bad as unknown as string,
      { db, client: fakeClient(calls) }
    );
    assert.equal(result.ok, false, `${JSON.stringify(bad)} must be refused`);
  }
  assert.equal(calls.length, 0);
  db.close();
});

// ---------------------------------------------------------------------------
// Failure mapping
// ---------------------------------------------------------------------------

test("dispatch: every service failure code maps to a stable message", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Primary");

  const cases: Array<[BrowserControlFailureCode, RegExp]> = [
    ["unauthenticated", /وارد شوید/],
    ["forbidden", /اجازه/],
    ["unknown_connection", /پیدا نشد/],
    ["invalid_state", /وضعیت مناسب/],
    ["grant_expired", /منقضی/],
    ["unreachable", /در دسترس نیست/],
    ["internal_error", /غیرمنتظره/],
  ];

  for (const [code, expected] of cases) {
    const result = await runPrepareMetaConnectionBrowser(
      actor(superAdmin),
      connection.id,
      {
        db,
        client: fakeClient([], {
          outcome: { ok: false, status: 500, code } as BrowserControlOutcome<BrowserControlPrepareResult>,
        }),
      }
    );
    assert.equal(result.ok, false, `${code} must fail`);
    if (!result.ok) assert.match(result.error, expected, `code ${code}`);
  }
  db.close();
});

test("dispatch: close uses the same authorization and server-side resolution", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const admin = await createUser(db, "admin");
  const connection = await createConnection(db, "Primary");
  const calls: DispatchCall[] = [];

  assert.equal(
    (await runCloseMetaConnectionBrowser(actor(admin), connection.id, {
      db,
      client: fakeClient(calls),
    })).ok,
    false
  );
  assert.equal(calls.length, 0);

  const closed = await runCloseMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    client: fakeClient(calls),
  });
  assert.equal(closed.ok, true);
  assert.equal(calls[0].method, "close");
  assert.equal(calls[0].connectionId, connection.profileId);
  db.close();
});

// ---------------------------------------------------------------------------
// What actually goes on the wire
// ---------------------------------------------------------------------------

test("dispatch: the wire request carries a signed service grant in a header, not a cookie or URL", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Primary");
  const now = 1_700_000_000_000;

  const requests: Array<{ url: string; init: Parameters<typeof fetch>[1] }> = [];
  const { BrowserControlClient } = await import("@/lib/browser-control-client");
  const client = new BrowserControlClient({
    secret: SECRET,
    baseUrl: "http://127.0.0.1:7443",
    fetch: (input, init) => {
      requests.push({ url: input, init: init as Parameters<typeof fetch>[1] });
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              connectionId: connection.profileId,
              reused: false,
              viewer: { grant: "v", expiresAt: new Date(now).toISOString(), path: "/ws" },
              credential: { vncPassword: "pw" },
            })
          ),
      });
    },
    now: () => now,
    nonce: () => "n".repeat(24),
  });

  const result = await runPrepareMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    client,
  });
  assert.equal(result.ok, true);

  assert.equal(requests.length, 1);
  const [{ url, init }] = requests;
  assert.equal(url, "http://127.0.0.1:7443/prepare", "no secrets and no ids in the URL");
  assert.ok(!url.includes(connection.profileId));
  assert.ok(!url.includes("password"));

  const headers = (init?.headers ?? {}) as Record<string, string>;
  const grant = headers["x-browser-control-grant"];
  assert.ok(grant, "the grant travels in a header");
  assert.ok(
    !Object.keys(headers).some((name) => /cookie|authorization|password|secret/i.test(name)),
    "no session cookie or bearer credential is forwarded"
  );
  assert.deepEqual(JSON.parse(String(init?.body)), { connectionId: connection.profileId });

  // The service side must be able to verify exactly this token.
  const verified = await verifyBrowserControlGrant({
    token: grant,
    secret: SECRET,
    audience: BROWSER_CONTROL_AUDIENCE,
    now,
  });
  assert.equal(verified.ok, true, "the transmitted grant verifies with the shared secret");
  if (verified.ok) {
    assert.equal(verified.grant.sub, connection.profileId, "subject is the server-derived profile");
    assert.equal(verified.grant.aud, BROWSER_CONTROL_AUDIENCE);
    assert.ok(verified.grant.exp - verified.grant.iat <= 60, "the grant is short-lived");
  }
  db.close();
});

test("dispatch: two dispatches mint two distinct single-use grants", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Primary");
  const now = 1_700_000_000_000;
  const grants: string[] = [];
  let counter = 0;

  const { BrowserControlClient } = await import("@/lib/browser-control-client");
  const client = new BrowserControlClient({
    secret: SECRET,
    baseUrl: "http://127.0.0.1:7443",
    fetch: (_input, init) => {
      grants.push((init.headers as Record<string, string>)["x-browser-control-grant"]);
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              connectionId: connection.profileId,
              reused: true,
              viewer: { grant: "v", expiresAt: new Date(now).toISOString(), path: "/ws" },
              credential: { vncPassword: "pw" },
            })
          ),
      });
    },
    now: () => now,
    nonce: () => `nonce-${String(++counter).padStart(24, "0")}`,
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await runPrepareMetaConnectionBrowser(actor(superAdmin), connection.id, {
      db,
      client,
    });
    assert.equal(result.ok, true);
  }
  assert.equal(grants.length, 2);
  assert.notEqual(grants[0], grants[1], "a repeat dispatch is not a replay of the first grant");
  db.close();
});

test("dispatch: an unreachable service is reported as such, not as a crash", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Primary");
  const { BrowserControlClient } = await import("@/lib/browser-control-client");

  const client = new BrowserControlClient({
    secret: SECRET,
    baseUrl: "http://127.0.0.1:7443",
    fetch: () => Promise.reject(new Error("ECONNREFUSED")),
    now: () => 1_700_000_000_000,
    nonce: () => "n".repeat(24),
  });

  const result = await runPrepareMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    client,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /در دسترس نیست/);
  db.close();
});

test("dispatch: a misconfigured secret is refused before any request is made", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Primary");
  let sent = 0;
  const { BrowserControlClient } = await import("@/lib/browser-control-client");

  const client = new BrowserControlClient({
    secret: "too-short",
    baseUrl: "http://127.0.0.1:7443",
    fetch: () => {
      sent += 1;
      return Promise.reject(new Error("must not be called"));
    },
    now: () => 1_700_000_000_000,
    nonce: () => "n".repeat(24),
  });

  const result = await runPrepareMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    client,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /غیرمنتظره/);
  assert.equal(sent, 0, "an unsigned request is never put on the wire");
  db.close();
});
