import "./setup";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  openDatabase,
  runMigrations,
  SqliteMetaConnectionRepository,
  SqliteUserRepository,
  SqliteAuditLogRepository,
} from "@repo/database";
import type { User, UserRole } from "@repo/shared";
import {
  runPrepareMetaConnectionBrowser,
  runVerifyMetaConnectionBrowser,
} from "@/lib/meta-connection-browser";
import { AUDIT_ACTIONS } from "@/lib/audit";
import type { BrowserControlClient } from "@/lib/browser-control-client";

/**
 * Meta Connection verification tests (Dashboard side).
 *
 * Covers the authorization chain, the server-side profileId resolution, the
 * provisioning state transitions, and the fact that nothing session-shaped is
 * ever part of what the Dashboard receives.
 *
 * Browser Control is faked at the client seam, so no listener, Chromium, Xvfb
 * or network is involved.
 */

type Db = ReturnType<typeof openDatabase>;

const NOW = Date.parse("2026-04-01T12:00:00.000Z");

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

async function createConnection(db: Db, name: string, profileId: string) {
  return new SqliteMetaConnectionRepository(db).create({
    name,
    identityLabel: null,
    profileId,
    createdByUserId: null,
  });
}

const HANDOFF = {
  profileId: "profile-a",
  capturedAt: new Date(NOW).toISOString(),
  expiresAt: new Date(NOW + 3_600_000).toISOString(),
  cookieCount: 11,
  origins: ["https://adsmanager.facebook.com"],
};

/** A client fake whose verify outcome is chosen per test. */
function fakeClient(
  seen: string[],
  outcome:
    | { kind: "verified" }
    | { kind: "notVerified"; pagesInspected: number }
    | { kind: "error"; code: Parameters<typeof Object>[0] extends never ? never : string; status: number }
) {
  return {
    async prepare(connectionId: string) {
      seen.push(`prepare:${connectionId}`);
      return {
        ok: true as const,
        value: {
          connectionId,
          reused: false,
          viewer: {
            grant: "viewer-grant",
            expiresAt: new Date(NOW + 60_000).toISOString(),
            path: "/ws",
          },
          credential: { vncPassword: "pw" },
        },
      };
    },
    async close(connectionId: string) {
      seen.push(`close:${connectionId}`);
      return { ok: true as const, value: { connectionId } };
    },
    async verify(connectionId: string) {
      seen.push(`verify:${connectionId}`);
      if (outcome.kind === "error") {
        return { ok: false as const, status: outcome.status, code: outcome.code };
      }
      if (outcome.kind === "notVerified") {
        return {
          ok: true as const,
          value: {
            verified: false,
            connectionId,
            pagesInspected: outcome.pagesInspected,
          },
        };
      }
      return {
        ok: true as const,
        value: { verified: true, connectionId, pagesInspected: 1, handoff: HANDOFF },
      };
    },
  } as unknown as BrowserControlClient;
}

const actor = (user: User) => ({ id: user.id, role: user.role });

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

test("verify: only super_admin may verify, and nothing is dispatched for anyone else", async () => {
  const db = createTestDb();
  const connection = await createConnection(db, "A", "profile-a");
  const seen: string[] = [];

  for (const role of ["admin", "client"] as const) {
    const user = await createUser(db, role);
    const result = await runVerifyMetaConnectionBrowser(actor(user), connection.id, {
      db,
      client: fakeClient(seen, { kind: "verified" }),
    });
    assert.equal(result.ok, false, `${role} must be refused`);
  }
  assert.deepEqual(seen, [], "an unauthorized caller never reaches Browser Control");
  db.close();
});

test("verify: an unknown connection is refused without dispatch", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const seen: string[] = [];

  const result = await runVerifyMetaConnectionBrowser(
    actor(superAdmin),
    "00000000-0000-0000-0000-000000000000",
    { db, client: fakeClient(seen, { kind: "verified" }) }
  );
  assert.equal(result.ok, false);
  assert.deepEqual(seen, []);
  db.close();
});

test("verify: a disconnected connection is refused", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "A", "profile-a");
  await new SqliteMetaConnectionRepository(db).updateStatus(connection.id, "disconnected");
  const seen: string[] = [];

  const result = await runVerifyMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    client: fakeClient(seen, { kind: "verified" }),
  });
  assert.equal(result.ok, false);
  assert.deepEqual(seen, []);
  db.close();
});

test("verify: the profileId is always the row's own, never caller-supplied", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const victim = await createConnection(db, "Victim", "profile-victim");
  await createConnection(db, "Other", "profile-other");
  const seen: string[] = [];

  // A profile id presented where a ROW id is expected resolves to nothing.
  const substituted = await runVerifyMetaConnectionBrowser(
    actor(superAdmin),
    victim.profileId,
    { db, client: fakeClient(seen, { kind: "verified" }) }
  );
  assert.equal(substituted.ok, false, "a profile id is not a resolvable input");
  assert.deepEqual(seen, [], "nothing dispatched");

  // A real row id dispatches with that row's profile and no other.
  const ok = await runVerifyMetaConnectionBrowser(actor(superAdmin), victim.id, {
    db,
    client: fakeClient(seen, { kind: "verified" }),
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(seen, ["verify:profile-victim"]);
  db.close();
});

// ---------------------------------------------------------------------------
// Outcomes and state transitions
// ---------------------------------------------------------------------------

test("verify: success records connected + lastVerifiedAt and returns no session material", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "A", "profile-a");
  const repo = new SqliteMetaConnectionRepository(db);

  const result = await runVerifyMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    client: fakeClient([], { kind: "verified" }),
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.verified, true);
  assert.equal(result.value.handoffCaptured, true);
  assert.equal(result.value.provisioningState, "connected");
  assert.ok(Date.parse(result.value.lastVerifiedAt ?? ""));

  // The status column keeps its lifecycle meaning.
  const stored = await repo.findById(connection.id);
  assert.equal(stored?.provisioningState, "connected");
  assert.equal(stored?.status, "unverified", "status is not rewritten by verification");
  assert.ok(stored?.lastVerifiedAt);

  // Nothing session-shaped is part of what the UI receives.
  const serialized = JSON.stringify(result.value);
  assert.ok(!/cookie|token|password|localStorage|indexedDB/i.test(serialized), serialized);
  db.close();
});

test("verify: not signed in returns to awaiting_human_login and keeps the old timestamp", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "A", "profile-a");
  const repo = new SqliteMetaConnectionRepository(db);
  const verifiedAt = new Date("2026-01-01T00:00:00.000Z");
  await repo.updateProvisioningState(connection.id, "connected", verifiedAt);

  const result = await runVerifyMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    client: fakeClient([], { kind: "notVerified", pagesInspected: 2 }),
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.error, /ورود|متا/, "an actionable message, not a raw error");
  }
  const stored = await repo.findById(connection.id);
  assert.equal(stored?.provisioningState, "awaiting_human_login", "never 'failed' for this");
  assert.equal(
    stored?.lastVerifiedAt?.toISOString(),
    verifiedAt.toISOString(),
    "a previous good verification is not erased by a failed attempt"
  );
  db.close();
});

test("verify: no browser open is distinguishable and reported as such", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "A", "profile-a");
  const repo = new SqliteMetaConnectionRepository(db);

  const result = await runVerifyMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    client: fakeClient([], { kind: "notVerified", pagesInspected: 0 }),
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /مرورگر/, "says to open the browser first");
  assert.equal((await repo.findById(connection.id))?.provisioningState, "awaiting_human_login");
  db.close();
});

test("verify: a transport failure returns to awaiting_human_login", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "A", "profile-a");
  const repo = new SqliteMetaConnectionRepository(db);

  const result = await runVerifyMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    client: fakeClient([], { kind: "error", code: "unreachable", status: 503 }),
  });
  assert.equal(result.ok, false);
  assert.equal((await repo.findById(connection.id))?.provisioningState, "awaiting_human_login");
  db.close();
});

test("verify: 'verifying' is never left behind on any path", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "A", "profile-a");
  const repo = new SqliteMetaConnectionRepository(db);

  for (const [outcome, expectedState] of [
    [{ kind: "verified" } as const, "connected"],
    [{ kind: "notVerified", pagesInspected: 1 } as const, "awaiting_human_login"],
    [{ kind: "error", code: "unreachable", status: 503 } as const, "awaiting_human_login"],
  ] as const) {
    const result = await runVerifyMetaConnectionBrowser(actor(superAdmin), connection.id, {
      db,
      client: fakeClient([], outcome),
    });
    const stored = await repo.findById(connection.id);
    assert.equal(
      stored?.provisioningState,
      expectedState,
      `outcome ${outcome.kind} must settle, never linger in "verifying"`
    );
    if (outcome.kind === "verified") assert.equal(result.ok, true);
    else assert.equal(result.ok, false);
  }
  db.close();
});

// ---------------------------------------------------------------------------
// Opening the browser
// ---------------------------------------------------------------------------

test("prepare: opening a browser marks awaiting_human_login", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "A", "profile-a");
  const repo = new SqliteMetaConnectionRepository(db);

  const result = await runPrepareMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    client: fakeClient([], { kind: "verified" }),
  });
  assert.equal(result.ok, true);
  assert.equal((await repo.findById(connection.id))?.provisioningState, "awaiting_human_login");
  db.close();
});

test("prepare: reopening an already-verified browser does NOT walk it back", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "A", "profile-a");
  const repo = new SqliteMetaConnectionRepository(db);
  await repo.updateProvisioningState(connection.id, "connected", new Date());

  const result = await runPrepareMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    client: fakeClient([], { kind: "verified" }),
  });
  assert.equal(result.ok, true);
  assert.equal(
    (await repo.findById(connection.id))?.provisioningState,
    "connected",
    "reopening the viewer must not make a verified connection look unverified again"
  );
  db.close();
});

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

test("verify: success is audited without any session material", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "A", "profile-a");

  await runVerifyMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    client: fakeClient([], { kind: "verified" }),
  });

  const events = await new SqliteAuditLogRepository(db).findByTarget(
    "meta_connection",
    connection.id,
    { limit: 10 }
  );
  const verified = events.items.filter(
    (event) => event.action === AUDIT_ACTIONS.META_CONNECTION_VERIFIED
  );
  assert.equal(verified.length, 1, "exactly one verification event");

  const payload = JSON.stringify(verified[0]);
  assert.ok(!/cookie|token|password|session|localStorage|indexedDB/i.test(payload), payload);
  assert.ok(payload.includes("verifiedAt"));
  db.close();
});

test("verify: a failed attempt is not audited as verified", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "A", "profile-a");

  await runVerifyMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    client: fakeClient([], { kind: "notVerified", pagesInspected: 1 }),
  });

  const events = await new SqliteAuditLogRepository(db).findByTarget(
    "meta_connection",
    connection.id,
    { limit: 10 }
  );
  assert.equal(
    events.items.filter((e) => e.action === AUDIT_ACTIONS.META_CONNECTION_VERIFIED).length,
    0
  );
  db.close();
});
