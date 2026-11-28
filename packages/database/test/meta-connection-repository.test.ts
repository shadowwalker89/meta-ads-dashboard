import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import type { MetaConnectionAbortablePriorIntent } from "@repo/shared";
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

/**
 * Records every statement better-sqlite3 is asked to prepare, so a test can
 * assert on the SQL TEXT the repository actually emits — in particular that a
 * refused call issues no UPDATE at all, rather than merely leaving the row
 * unchanged. Returns the array the statements are appended to; clear it after
 * any setup to isolate the call under test.
 */
function captureSqliteStatements(db: Database.Database): string[] {
  const statements: string[] = [];
  const original = db.prepare.bind(db);
  const patched = db as unknown as { prepare: Database.Database["prepare"] };
  patched.prepare = ((text: string) => {
    statements.push(text);
    return original(text);
  }) as unknown as Database.Database["prepare"];
  return statements;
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

// ---------------------------------------------------------------------------
// Browser intent + generation (migration 015)
//
// `browserIntent`/`browserGeneration` are a THIRD dimension, independent of both
// `status` (lifecycle) and `campaignReportingEnabled` (collection intent). The
// tests below pin three things the design rests on:
//
//   1. A connection that has never been touched reads fail-closed
//      (never_opened / generation 0).
//   2. Every transition writes intent AND generation in one statement, so the
//      counter always belongs to the intent stored beside it.
//   3. The ABA guard: a stale abort cannot overwrite a newer Stop or Open.
// ---------------------------------------------------------------------------

test("meta connection repository: a new connection has no browser intent and generation 0", async () => {
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);

  const connection = await repo.create({
    name: "Browser", identityLabel: null, profileId: "profile-browser",
  });

  // create() writes these explicitly rather than leaning on the column DEFAULT,
  // so a new connection's browser state never depends on a DDL clause.
  assert.equal(connection.browserIntent, "never_opened");
  assert.equal(connection.browserGeneration, 0);

  // And the same on a fresh read, proving the mapping round-trips rather than
  // being an artefact of the INSERT.
  const reread = await repo.findById(connection.id);
  assert.equal(reread?.browserIntent, "never_opened");
  assert.equal(reread?.browserGeneration, 0);
  assert.deepEqual(
    (await repo.listAll()).map((c) => [c.browserIntent, c.browserGeneration]),
    [["never_opened", 0]]
  );
  db.close();
});

test("meta connection repository: beginBrowserOpen/Stop move intent and generation together", async () => {
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Cycle", identityLabel: null, profileId: "profile-browser-cycle",
  });

  const opened = await repo.beginBrowserOpen(connection.id);
  assert.equal(opened.browserIntent, "operator_opened");
  assert.equal(opened.browserGeneration, 1, "the first transition advances the counter");

  const stopped = await repo.beginBrowserStop(connection.id);
  assert.equal(stopped.browserIntent, "operator_stopped");
  assert.equal(stopped.browserGeneration, 2);

  // And back again — the counter only ever increases.
  const reopened = await repo.beginBrowserOpen(connection.id);
  assert.equal(reopened.browserIntent, "operator_opened");
  assert.equal(reopened.browserGeneration, 3);
  db.close();
});

test("meta connection repository: a repeated Stop still advances the generation", async () => {
  // Load-bearing, not incidental. A repeated Stop is precisely what must
  // invalidate an in-flight Open; leaving the counter unchanged would let that
  // Open's author abort it and silently undo the operator's Stop.
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Repeat stop", identityLabel: null, profileId: "profile-repeat-stop",
  });

  const first = await repo.beginBrowserStop(connection.id);
  assert.equal(first.browserGeneration, 1);
  const second = await repo.beginBrowserStop(connection.id);
  assert.equal(
    second.browserGeneration,
    2,
    "Stop is value-idempotent but NOT generation-idempotent"
  );
  db.close();
});

test("meta connection repository: abortBrowserOpen restores the prior intent, advances the epoch, and refuses a replay", async () => {
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Abort", identityLabel: null, profileId: "profile-abort",
  });

  const opened = await repo.beginBrowserOpen(connection.id);
  const aborted = await repo.abortBrowserOpen(
    connection.id,
    opened.browserGeneration,
    "never_opened"
  );

  assert.ok(aborted, "a current-generation abort must apply");
  assert.equal(aborted.browserIntent, "never_opened", "the prior intent is restored");
  assert.equal(
    aborted.browserGeneration,
    2,
    "the abort itself advances the generation, closing the epoch"
  );

  // The restored state is what is actually PERSISTED, not merely what the call
  // handed back.
  const persisted = await repo.findById(connection.id);
  assert.equal(persisted?.browserIntent, "never_opened");
  assert.equal(persisted?.browserGeneration, 2);

  // Replaying the same expected generation cannot succeed a second time: the
  // abort moved the row off that generation, so the guard no longer matches.
  assert.equal(
    await repo.abortBrowserOpen(connection.id, opened.browserGeneration, "never_opened"),
    null,
    "the old expected generation must not succeed twice"
  );
  assert.equal(
    (await repo.findById(connection.id))?.browserGeneration,
    2,
    "a refused replay must not move anything at all"
  );
  db.close();
});

test("meta connection repository: a definitively failed Open PRESERVES an explicit operator_stopped", async () => {
  // The reason abortBrowserOpen takes the prior intent as an argument. Restoring
  // a hard-coded 'never_opened' would flatten "the operator told me to stop"
  // into "the operator has never touched this browser", losing the fact they
  // intervened — the one thing operator_stopped exists to record.
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Preserve", identityLabel: null, profileId: "profile-preserve",
  });

  const priorIntent = "operator_stopped" as const;
  await repo.beginBrowserStop(connection.id);

  const opened = await repo.beginBrowserOpen(connection.id);
  assert.equal(opened.browserIntent, "operator_opened", "the Open does take effect");

  const aborted = await repo.abortBrowserOpen(connection.id, opened.browserGeneration, priorIntent);
  assert.ok(aborted);
  assert.equal(
    aborted.browserIntent,
    "operator_stopped",
    "a failed Open must not erase the operator's earlier Stop"
  );
  assert.notEqual(
    aborted.browserIntent,
    "never_opened",
    "the explicit Stop is not degraded to 'never asked'"
  );
  // Stop -> Open -> abort is three transitions, so the abort lands on generation
  // 3. It advances the generation here too: the epoch is closed on every path,
  // not only the never_opened one.
  assert.equal(
    aborted.browserGeneration,
    3,
    "restoring operator_stopped also advances the generation"
  );
  assert.equal((await repo.findById(connection.id))?.browserIntent, "operator_stopped");
  db.close();
});

test("meta connection repository: a matching generation is still refused unless the row is operator_opened", async () => {
  // The generation alone cannot express "is this still the Open I am aborting",
  // because intent strings repeat. So the guard also requires the row to still be
  // `operator_opened`. Without it, either of these would land:
  //   - a compensation against a live Stop (rolled back to never_opened), and
  //   - a compensation against a row that never had an Open at all.
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const stopped = await repo.create({
    name: "Live stop", identityLabel: null, profileId: "profile-live-stop",
  });
  const untouched = await repo.create({
    name: "Never opened", identityLabel: null, profileId: "profile-never-opened",
  });

  const stoppedRow = await repo.beginBrowserStop(stopped.id);
  assert.equal(stoppedRow.browserIntent, "operator_stopped");
  assert.equal(
    await repo.abortBrowserOpen(stopped.id, stoppedRow.browserGeneration, "never_opened"),
    null,
    "an exact generation match must not be enough on a stopped row"
  );
  const afterStop = await repo.findById(stopped.id);
  assert.equal(afterStop?.browserIntent, "operator_stopped", "the live Stop survives");
  assert.equal(afterStop?.browserGeneration, 1, "and the refused abort moved nothing");

  // Generation 0 with never_opened: there is no Open to unwind, so there is
  // nothing to compensate, and the same predicate refuses it.
  assert.equal(
    await repo.abortBrowserOpen(untouched.id, untouched.browserGeneration, "never_opened"),
    null,
    "a row that never had an Open is equally fenced"
  );
  assert.equal((await repo.findById(untouched.id))?.browserIntent, "never_opened");
  assert.equal((await repo.findById(untouched.id))?.browserGeneration, 0);
  db.close();
});

test("meta connection repository: operator_opened is refused as a rollback target before any SQL runs", async () => {
  // `operator_opened` describes the Open being undone, so no pre-Open row can
  // ever have held it. Accepting it would let a caller "restore" an intent that
  // never existed, turning the compensation into a way to forge operator intent.
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Bad prior intent", identityLabel: null, profileId: "profile-bad-prior-intent",
  });
  const opened = await repo.beginBrowserOpen(connection.id);

  // Compile-time half. If the parameter type is ever widened back to the full
  // intent union, this directive becomes unused and the typecheck FAILS — which
  // is the point of writing it here rather than only asserting at runtime.
  await assert.rejects(
    () =>
      repo.abortBrowserOpen(
        connection.id,
        opened.browserGeneration,
        // @ts-expect-error operator_opened must never be accepted as a rollback target
        "operator_opened"
      ),
    /priorIntent must be 'never_opened' or 'operator_stopped'/
  );

  // Runtime half. A TypeScript union is erased before the value ever reaches
  // this package: JSON, a request body, or a cast all arrive unchecked, so the
  // invariant is enforced again here rather than trusted.
  const forged = "operator_opened" as unknown as MetaConnectionAbortablePriorIntent;
  await assert.rejects(
    () => repo.abortBrowserOpen(connection.id, opened.browserGeneration, forged),
    /priorIntent must be 'never_opened' or 'operator_stopped'/
  );

  // A value outside the domain entirely is refused the same way — no coercion,
  // no defaulting, and no falling back to a permitted intent.
  const nonsense = "operator_maybe" as unknown as MetaConnectionAbortablePriorIntent;
  await assert.rejects(
    () => repo.abortBrowserOpen(connection.id, opened.browserGeneration, nonsense),
    /priorIntent must be 'never_opened' or 'operator_stopped'/
  );

  const after = await repo.findById(connection.id);
  assert.equal(after?.browserIntent, "operator_opened", "the row is untouched");
  assert.equal(after?.browserGeneration, opened.browserGeneration);

  // And the strongest form of "no UPDATE": not one write statement was even
  // prepared, so this cannot be a write that happened to be rolled back.
  const statements = captureSqliteStatements(db);
  await assert.rejects(
    () => repo.abortBrowserOpen(connection.id, opened.browserGeneration, forged),
    /priorIntent must be/
  );
  assert.deepEqual(
    statements.filter((sql) => /^\s*UPDATE/i.test(sql)),
    [],
    "a refused rollback target must not reach SQL"
  );
  db.close();
});

test("meta connection repository: the abort UPDATE carries all three guard conditions in one statement", async () => {
  // Pins the SQL text itself, because the guarantee is enforced there: expected
  // id, expected generation, AND current intent `operator_opened` — with intent
  // and generation still written together, never as two statements.
  const db = createTestDb();
  const statements = captureSqliteStatements(db);
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "SQL shape", identityLabel: null, profileId: "profile-sql-shape",
  });
  const opened = await repo.beginBrowserOpen(connection.id);
  statements.length = 0;

  await repo.abortBrowserOpen(connection.id, opened.browserGeneration, "operator_stopped");

  const updates = statements.filter((sql) => /^\s*UPDATE/i.test(sql));
  assert.equal(updates.length, 1, "the whole transition is ONE statement");
  const [sql] = updates;
  assert.match(sql, /SET browser_intent = \?/);
  assert.match(
    sql,
    /browser_generation = browser_generation \+ 1/,
    "the generation is advanced by the same statement"
  );
  assert.match(sql, /WHERE id = \?/);
  assert.match(sql, /AND browser_generation = \?/);
  assert.match(
    sql,
    /AND browser_intent = 'operator_opened'/,
    "the intent predicate is what makes it an abort and not a rollback"
  );
  db.close();
});

test("meta connection repository: ABA — a stale abort cannot overwrite a newer Stop", async () => {
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "ABA stop", identityLabel: null, profileId: "profile-aba-stop",
  });

  // Open begins at generation 1. This attempt then stalls.
  const opened = await repo.beginBrowserOpen(connection.id);
  assert.equal(opened.browserGeneration, 1);

  // The operator presses Stop while the Open attempt is still in flight.
  const stopped = await repo.beginBrowserStop(connection.id);
  assert.equal(stopped.browserGeneration, 2);

  // The stalled Open now fails and tries to restore its pre-Open intent. It MUST
  // be fenced out, or it would silently undo the operator's Stop.
  const stale = await repo.abortBrowserOpen(connection.id, opened.browserGeneration, "never_opened");
  assert.equal(stale, null, "a stale abort must not apply");

  const after = await repo.findById(connection.id);
  assert.equal(after?.browserIntent, "operator_stopped", "the operator's Stop survives the stale abort");
  assert.equal(after?.browserGeneration, 2, "the fenced abort must not move the generation either");
  db.close();
});

test("meta connection repository: ABA — a stale abort cannot overwrite a newer Open", async () => {
  // The harder half of ABA: the intent STRING is identical before and after
  // (operator_opened -> operator_opened), so comparing intent alone would let the
  // stale write through. Only the generation distinguishes the two epochs.
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "ABA open", identityLabel: null, profileId: "profile-aba-open",
  });

  const firstOpen = await repo.beginBrowserOpen(connection.id);
  assert.equal(firstOpen.browserIntent, "operator_opened");
  assert.equal(firstOpen.browserGeneration, 1);

  // A second Open supersedes it — same intent string, newer epoch.
  const secondOpen = await repo.beginBrowserOpen(connection.id);
  assert.equal(secondOpen.browserIntent, "operator_opened", "the intent string really is unchanged");
  assert.equal(secondOpen.browserGeneration, 2);

  const stale = await repo.abortBrowserOpen(
    connection.id,
    firstOpen.browserGeneration,
    "never_opened"
  );
  assert.equal(stale, null, "matching intent is not enough; the stale epoch must be fenced");

  const after = await repo.findById(connection.id);
  assert.equal(after?.browserIntent, "operator_opened", "the newer Open survives");
  assert.equal(after?.browserGeneration, 2);
  db.close();
});

test("meta connection repository: an abort cannot be replayed against a closed epoch", async () => {
  // Because the abort advances the generation, a second caller holding the same
  // observed generation cannot write again after the first has landed.
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Replay", identityLabel: null, profileId: "profile-replay",
  });

  const opened = await repo.beginBrowserOpen(connection.id);
  const first = await repo.abortBrowserOpen(connection.id, opened.browserGeneration, "never_opened");
  assert.ok(first);

  const replay = await repo.abortBrowserOpen(connection.id, opened.browserGeneration, "never_opened");
  assert.equal(replay, null, "the epoch is closed once the abort has landed");

  const after = await repo.findById(connection.id);
  assert.equal(after?.browserGeneration, 2, "the replay must not inflate the counter");
  db.close();
});

test("meta connection repository: browser transitions touch nothing else", async () => {
  // The SET lists name only browser_intent/browser_generation, so no health,
  // verification or collection field can be moved by speaking about the browser.
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Independent", identityLabel: null, profileId: "profile-browser-independent",
  });

  const verifiedAt = new Date("2026-09-08T07:06:05.000Z");
  await repo.updateProvisioningState(connection.id, "connected", verifiedAt);
  await repo.updateCampaignReporting(connection.id, true);

  const before = await repo.findById(connection.id);
  assert.ok(before, "the pre-Open row is readable");
  // updated_at has millisecond resolution, so a transition inside the same tick
  // would be indistinguishable from "not written". Stepping the clock makes the
  // comparison below a real one instead of a comparison of a value with itself.
  await new Promise((resolve) => setTimeout(resolve, 2));
  const opened = await repo.beginBrowserOpen(connection.id);

  assert.equal(opened.browserIntent, "operator_opened", "the one thing that must change");
  assert.equal(opened.status, "unverified", "status untouched");
  assert.equal(opened.provisioningState, "connected", "provisioningState untouched");
  assert.equal(
    opened.campaignReportingEnabled,
    true,
    "browser intent must not stop collection, or start it"
  );
  assert.equal(
    opened.lastVerifiedAt?.toISOString(),
    verifiedAt.toISOString(),
    "lastVerifiedAt untouched"
  );
  assert.equal(opened.profileId, connection.profileId, "profileId untouched");
  assert.equal(opened.createdByUserId, null, "createdByUserId untouched");

  // updated_at IS owned by the browser transition — it moved — while every field
  // asserted above did not. The before/after pair is what makes that meaningful.
  assert.ok(
    opened.updatedAt.getTime() > before.updatedAt.getTime(),
    "updated_at advances across a browser transition"
  );
  assert.equal(
    opened.updatedAt.toISOString(),
    (await repo.findById(connection.id))?.updatedAt.toISOString(),
    "and the value returned is the one actually persisted"
  );

  // And the reverse: verification and (dis)connection never move browser state.
  const disconnected = await repo.updateStatus(connection.id, "disconnected");
  assert.equal(
    disconnected.browserIntent,
    "operator_opened",
    "disconnect must not alter browser intent"
  );
  assert.equal(disconnected.browserGeneration, 1, "and must not move the generation");

  const back = await repo.updateProvisioningState(connection.id, "awaiting_human_login");
  assert.equal(back.browserIntent, "operator_opened", "verification must not alter browser intent");
  assert.equal(back.browserGeneration, 1);
  db.close();
});

test("meta connection repository: browser intent survives verification and disconnection", async () => {
  // Same property `campaignReportingEnabled` was given: an explicit operator
  // instruction is remembered across unrelated operational events.
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Survives", identityLabel: null, profileId: "profile-browser-survives",
  });

  const stopped = await repo.beginBrowserStop(connection.id);
  assert.equal(stopped.browserIntent, "operator_stopped");

  const verifiedAt = new Date("2026-09-09T08:07:06.000Z");
  const verified = await repo.updateProvisioningState(connection.id, "connected", verifiedAt);
  assert.equal(verified.browserIntent, "operator_stopped", "verification must not modify browser intent");

  const disconnected = await repo.updateStatus(connection.id, "disconnected");
  assert.equal(disconnected.browserIntent, "operator_stopped", "disconnect must not modify it either");
  assert.equal(disconnected.browserGeneration, 1, "and must not move the generation");
  db.close();
});

test("meta connection repository: findByProfileId round-trips, is unique, and tolerates unknown profiles", async () => {
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "By profile", identityLabel: "Marketing", profileId: "profile-lookup",
  });

  const found = await repo.findByProfileId("profile-lookup");
  assert.equal(found?.id, connection.id);
  assert.equal(found?.browserIntent, "never_opened", "the same mapping is used on this path");
  assert.equal(found?.browserGeneration, 0);

  // It tracks writes made through the browser-intent methods.
  await repo.beginBrowserOpen(connection.id);
  assert.equal((await repo.findByProfileId("profile-lookup"))?.browserIntent, "operator_opened");

  // An unknown profile is a normal outcome, not an error.
  assert.equal(await repo.findByProfileId("profile-that-does-not-exist"), null);

  // profile_id is UNIQUE, so a second connection cannot shadow the first.
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO meta_connections (id, name, status, profile_id, created_at, updated_at)
           VALUES ('dup', 'Duplicate', 'unverified', 'profile-lookup', ?, ?)`
        )
        .run("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"),
    /UNIQUE constraint failed/
  );
  db.close();
});

test("meta connection repository: a corrupt browser intent is refused, never coerced", async () => {
  // The mapper throws rather than defaulting. Coercing an unknown value to
  // 'never_opened' would fabricate operator intent that was never recorded, and
  // 'never_opened' is the fail-closed default — the most dangerous value to
  // invent.
  const db = createTestDb();
  const repo = new SqliteMetaConnectionRepository(db);
  const connection = await repo.create({
    name: "Corrupt", identityLabel: null, profileId: "profile-corrupt",
  });

  // A CHECK-protected column cannot be corrupted through SQL, so the damage is
  // simulated the way a hand-edited or externally-restored file would do it.
  db.prepare("DROP TABLE meta_connections").run();
  db.prepare(
    `CREATE TABLE meta_connections (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       identity_label TEXT,
       status TEXT NOT NULL CHECK (status IN ('unverified', 'disconnected')),
       provisioning_state TEXT NOT NULL DEFAULT 'draft',
       campaign_reporting_enabled INTEGER NOT NULL DEFAULT 0,
       browser_intent TEXT NOT NULL DEFAULT 'never_opened',
       browser_generation INTEGER NOT NULL DEFAULT 0,
       created_by_user_id TEXT,
       profile_id TEXT NOT NULL UNIQUE,
       last_verified_at TEXT,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`
  ).run();
  db.prepare(
    `INSERT INTO meta_connections (id, name, status, browser_intent, profile_id, created_at, updated_at)
     VALUES (?, 'Corrupt', 'unverified', 'operator_maybe', ?, ?, ?)`
  ).run(connection.id, "profile-corrupt", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");

  await assert.rejects(
    () => repo.findById(connection.id),
    /browser_intent has an unexpected value/
  );
  db.close();
});
