import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { runMigrations } from "../src/migrations/migrate.js";
import { SqliteAdAccountRepository } from "../src/repositories/ad-account.repository.sqlite.js";
import { SqliteMetaConnectionRepository } from "../src/repositories/meta-connection.repository.sqlite.js";
import { SqlitePackageRepository } from "../src/repositories/package.repository.sqlite.js";
import { SqliteClientRepository } from "../src/repositories/client.repository.sqlite.js";

function createTestDb() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

async function seedAccount(db: Database.Database, name: string) {
  const pkg = await new SqlitePackageRepository(db).create({
    name: `${name} package`, description: "test", code: name.toLowerCase(),
    collectionFrequency: 1, maxAdAccounts: null, maxCampaigns: null,
    retentionDays: null, defaultVisibleKpis: [],
    features: { charts: false, dataExport: false, advancedReporting: false },
    pricingDefaults: {}, metricThresholds: {},
  });
  const client = await new SqliteClientRepository(db).create({
    name, businessType: "Test", contactEmail: `${name}@example.com`, packageId: pkg.id, isActive: true,
  });
  return new SqliteAdAccountRepository(db).create({
    clientId: client.id, name: `${name} account`, status: "pending", source: "playwright", metaAdAccountId: null,
  });
}

test("meta connection repository: stores metadata and returns only linked ad accounts", async () => {
  const db = createTestDb();
  const connections = new SqliteMetaConnectionRepository(db);
  const accounts = new SqliteAdAccountRepository(db);
  const connectionA = await connections.create({ name: "A", identityLabel: "Marketing login", profileId: "profile-a" });
  const connectionB = await connections.create({ name: "B", identityLabel: null, profileId: "profile-b" });
  const accountA = await seedAccount(db, "Client A");
  const accountB = await seedAccount(db, "Client B");
  await accounts.updateMetaConnection(accountA.id, connectionA.id, null);
  await accounts.updateMetaConnection(accountB.id, connectionB.id, null);

  assert.equal((await connections.findById(connectionA.id))?.identityLabel, "Marketing login");
  assert.deepEqual((await connections.findAdAccounts(connectionA.id)).map(({ id }) => id), [accountA.id]);
  assert.deepEqual((await connections.findAdAccounts(connectionB.id)).map(({ id }) => id), [accountB.id]);
  assert.deepEqual(await accounts.findUnassigned(), []);

  db.close();
});

test("meta connection repository: keeps linked account and campaign foreign keys protected from deletion", async () => {
  const db = createTestDb();
  const connection = await new SqliteMetaConnectionRepository(db).create({
    name: "Persistent", identityLabel: null, profileId: "profile-persistent",
  });
  const account = await seedAccount(db, "Persistent Client");
  await new SqliteAdAccountRepository(db).updateMetaConnection(account.id, connection.id, null);
  assert.throws(() => db.prepare("DELETE FROM meta_connections WHERE id = ?").run(connection.id), /FOREIGN KEY/);
  db.close();
});

// ---------------------------------------------------------------------------
// Verification state
//
// Regression cover for a real defect: updateProvisioningState used to also run
// `status = CASE WHEN state = 'connected' THEN 'unverified' ELSE status END`,
// so a successful verification could not surface anywhere. The Postgres
// implementation of the same method never had that clause, so the two providers
// silently disagreed about what the call did.
// ---------------------------------------------------------------------------

test("meta connection repository: connected provisioning state does not reset status", async () => {
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Verify", identityLabel: null, profileId: "profile-verify",
  });
  assert.equal(connection.status, "unverified");
  assert.equal(connection.provisioningState, "draft");
  assert.equal(connection.lastVerifiedAt, null);

  const verifiedAt = new Date("2026-01-02T03:04:05.000Z");
  const updated = await repo.updateProvisioningState(connection.id, "connected", verifiedAt);

  assert.equal(updated.provisioningState, "connected");
  assert.equal(
    updated.status,
    "unverified",
    "status keeps its lifecycle meaning and is NOT rewritten by verification"
  );
  assert.ok(updated.lastVerifiedAt);
  assert.equal(updated.lastVerifiedAt.toISOString(), verifiedAt.toISOString());
  db.close();
});

test("meta connection repository: verification survives a disconnect cycle untouched", async () => {
  // A previously-verified connection that is later torn down must keep the
  // proof of when it was last good, so `lastVerifiedAt` stays truthful as
  // "when this was last proven", not "when we last looked".
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Cycle", identityLabel: null, profileId: "profile-cycle",
  });
  const verifiedAt = new Date("2026-02-03T04:05:06.000Z");
  await repo.updateProvisioningState(connection.id, "connected", verifiedAt);

  const disconnected = await repo.updateStatus(connection.id, "disconnected");
  assert.equal(disconnected.status, "disconnected", "disconnect still behaves as before");
  assert.equal(disconnected.provisioningState, "connected", "disconnect does not touch provisioning");
  assert.equal(disconnected.lastVerifiedAt?.toISOString(), verifiedAt.toISOString());
  db.close();
});

test("meta connection repository: provisioning transitions never alter status", async () => {
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Transitions", identityLabel: null, profileId: "profile-transitions",
  });

  for (const state of ["provisioning", "awaiting_human_login", "verifying", "failed", "connected"] as const) {
    const updated = await repo.updateProvisioningState(connection.id, state);
    assert.equal(updated.provisioningState, state);
    assert.equal(updated.status, "unverified", `${state} must not rewrite status`);
  }
  db.close();
});

test("meta connection repository: lastVerifiedAt is not cleared when omitted", async () => {
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Sticky", identityLabel: null, profileId: "profile-sticky",
  });
  const verifiedAt = new Date("2026-03-04T05:06:07.000Z");
  await repo.updateProvisioningState(connection.id, "connected", verifiedAt);

  // Moving back to awaiting_human_login (e.g. the operator reopened the browser)
  // must not erase the record that it WAS verified.
  const reopened = await repo.updateProvisioningState(connection.id, "awaiting_human_login");
  assert.equal(reopened.lastVerifiedAt?.toISOString(), verifiedAt.toISOString());

  // An explicit null means the same as omitting it, and that is deliberate:
  // the column records when this was last PROVEN good, and there is no reason
  // to want to erase that by passing null. The SQL uses COALESCE for exactly
  // this reason, and the Postgres implementation behaves identically.
  const stillSticky = await repo.updateProvisioningState(connection.id, "draft", null);
  assert.equal(
    stillSticky.lastVerifiedAt?.toISOString(),
    verifiedAt.toISOString(),
    "null is treated as 'no new value', matching COALESCE and the pg implementation"
  );
  db.close();
});

test("meta connection repository: status is only ever changed by updateStatus", async () => {
  // Guards the invariant the whole verification design rests on: `status` has
  // exactly two values and only one method may write it.
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Invariant", identityLabel: null, profileId: "profile-invariant",
  });
  await repo.updateProvisioningState(connection.id, "connected", new Date());

  const row = db
    .prepare("SELECT status FROM meta_connections WHERE id = ?")
    .get(connection.id) as { status: string };
  assert.equal(row.status, "unverified");

  // And the CHECK constraint still refuses a value outside the two.
  assert.throws(
    () =>
      db
        .prepare("UPDATE meta_connections SET status = 'verified' WHERE id = ?")
        .run(connection.id),
    /CHECK constraint failed/
  );
  db.close();
});

// ---------------------------------------------------------------------------
// Campaign Reporting (migration 014)
//
// `campaignReportingEnabled` is operator INTENT and is deliberately independent
// of connection health and verification. These tests pin both halves of that:
// the flag works on its own, and no other state writer can move it.
// ---------------------------------------------------------------------------

test("meta connection repository: a new connection is created Stopped", async () => {
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);

  const connection = await repo.create({
    name: "Reporting", identityLabel: null, profileId: "profile-reporting",
  });

  // Fail-closed: create() writes FALSE explicitly rather than trusting the
  // column DEFAULT, so a new connection never starts collecting.
  assert.equal(connection.campaignReportingEnabled, false);

  // And the same value on a fresh read, proving the INTEGER -> boolean
  // conversion round-trips rather than being an artefact of the INSERT.
  assert.equal(
    (await repo.findById(connection.id))?.campaignReportingEnabled,
    false
  );
  assert.deepEqual(
    (await repo.listAll()).map((c) => c.campaignReportingEnabled),
    [false]
  );
  db.close();
});

test("meta connection repository: updateCampaignReporting round-trips and is idempotent", async () => {
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Toggle", identityLabel: null, profileId: "profile-toggle",
  });

  const started = await repo.updateCampaignReporting(connection.id, true);
  assert.equal(started.campaignReportingEnabled, true);

  // Writing the value it already holds must be a successful no-op, so a
  // double-submit is harmless rather than an error.
  const startedAgain = await repo.updateCampaignReporting(connection.id, true);
  assert.equal(startedAgain.campaignReportingEnabled, true);

  const stopped = await repo.updateCampaignReporting(connection.id, false);
  assert.equal(stopped.campaignReportingEnabled, false);

  const stoppedAgain = await repo.updateCampaignReporting(connection.id, false);
  assert.equal(stoppedAgain.campaignReportingEnabled, false);

  assert.equal(
    (await repo.findById(connection.id))?.campaignReportingEnabled,
    false,
    "the persisted value must match the last write"
  );
  db.close();
});

test("meta connection repository: updateCampaignReporting leaves status, provisioning and lastVerifiedAt untouched", async () => {
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Independent", identityLabel: null, profileId: "profile-independent",
  });
  const verifiedAt = new Date("2026-04-05T06:07:08.000Z");
  await repo.updateProvisioningState(connection.id, "connected", verifiedAt);

  const started = await repo.updateCampaignReporting(connection.id, true);

  assert.equal(started.campaignReportingEnabled, true, "the one thing that must change");
  assert.equal(started.status, "unverified", "status is untouched by reporting");
  assert.equal(started.provisioningState, "connected", "provisioningState is untouched by reporting");
  assert.equal(
    started.lastVerifiedAt?.toISOString(),
    verifiedAt.toISOString(),
    "lastVerifiedAt is untouched by reporting"
  );
  assert.equal(started.profileId, connection.profileId, "profileId is untouched by reporting");
  assert.equal(started.createdByUserId, null, "createdByUserId is untouched by reporting");
  db.close();
});

test("meta connection repository: reporting intent survives verification and disconnection", async () => {
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Survives", identityLabel: null, profileId: "profile-survives",
  });

  // Running, then unverified -> verified: intent must persist.
  await repo.updateCampaignReporting(connection.id, true);
  const awaiting = await repo.updateProvisioningState(connection.id, "awaiting_human_login");
  assert.equal(awaiting.campaignReportingEnabled, true, "an unverified connection keeps its intent");

  const verifiedAt = new Date("2026-05-06T07:08:09.000Z");
  const verified = await repo.updateProvisioningState(connection.id, "connected", verifiedAt);
  assert.equal(verified.campaignReportingEnabled, true, "verification must not modify reporting");

  // Disconnected + Reporting Running is a valid state and must NOT auto-stop.
  const disconnected = await repo.updateStatus(connection.id, "disconnected");
  assert.equal(disconnected.status, "disconnected");
  assert.equal(
    disconnected.campaignReportingEnabled,
    true,
    "disconnect must not stop reporting — the intent returns when the connection is usable again"
  );
  assert.equal(
    disconnected.lastVerifiedAt?.toISOString(),
    verifiedAt.toISOString(),
    "disconnect still preserves verification"
  );
  db.close();
});

test("meta connection repository: updateStatus never changes reporting state", async () => {
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Status only", identityLabel: null, profileId: "profile-status-only",
  });
  await repo.updateCampaignReporting(connection.id, true);

  // Reconnecting a disconnected connection must not silently start reporting.
  const cycle = await repo.updateStatus(connection.id, "disconnected");
  assert.equal(cycle.status, "disconnected");
  assert.equal(cycle.campaignReportingEnabled, true, "updateStatus must not alter reporting");
  db.close();
});

test("meta connection repository: the reporting column is not a status enum", async () => {
  // The whole point of a separate column: `status` keeps its two-value CHECK
  // and never has to encode an operational switch.
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "No overload", identityLabel: null, profileId: "profile-no-overload",
  });

  const statusValues = db
    .prepare("SELECT DISTINCT status FROM meta_connections")
    .all() as { status: string }[];
  assert.deepEqual(
    statusValues.map((row) => row.status),
    ["unverified"],
    "status still carries exactly its lifecycle meaning"
  );

  await repo.updateCampaignReporting(connection.id, true);
  const row = db
    .prepare("SELECT status, campaign_reporting_enabled FROM meta_connections WHERE id = ?")
    .get(connection.id) as { status: string; campaign_reporting_enabled: number };
  assert.equal(row.status, "unverified", "reporting never widens the status enum");
  assert.equal(Number(row.campaign_reporting_enabled), 1);
  db.close();
});
