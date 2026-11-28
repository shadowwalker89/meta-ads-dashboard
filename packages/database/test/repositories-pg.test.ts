import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type { DashboardKpiKey, MetaConnectionAbortablePriorIntent } from "@repo/shared";
import {
  openPostgresDatabase,
  type PostgresDatabase,
} from "../src/client-pg.js";
import { runMigrations } from "../src/migrations/migrate.js";
import { runPostgresMigrations } from "../src/migrations-pg/migrate-pg.js";
import {
  PgAdminAssignmentRepository,
  PgDashboardPreferenceRepository,
  PgInsightSnapshotRepository,
  PgPricingRuleRepository,
  PgUserRepository,
  PgClientRepository,
  PgPackageRepository,
  PgAdAccountRepository,
  PgCampaignRepository,
  PgAuditLogRepository,
  PgCollectorJobRepository,
  PgCampaignAssignmentRepository,
  PgMetaConnectionRepository,
} from "../src/index.js";
import { SqliteMetaConnectionRepository } from "../src/repositories/meta-connection.repository.sqlite.js";
import {
  bigIntColumn,
  jsonbColumn,
  timestampColumn,
} from "../src/repositories/pg-row-convert.js";

// ---------------------------------------------------------------------------
// Conversion-layer unit checks — always run, never touch a database.
// ---------------------------------------------------------------------------

test("pg convert: BIGINT strings become exact numbers, unsafe values refuse", () => {
  assert.equal(bigIntColumn("42", "clicks"), 42);
  assert.equal(bigIntColumn(7, "clicks"), 7);
  // A cumulative Meta counter beyond INT4 but within safe-double range.
  assert.equal(bigIntColumn("5000000000", "impressions"), 5_000_000_000);
  assert.throws(() => bigIntColumn("9007199254740993", "impressions"), /MAX_SAFE_INTEGER/);
  assert.throws(() => bigIntColumn("abc", "impressions"), /non-numeric/);
});

test("pg convert: timestamps parse to valid Dates; JSONB tolerates parsed and text shapes", () => {
  const date = timestampColumn(new Date("2026-08-01T00:00:00Z"), "captured_at");
  assert.equal(date.toISOString(), "2026-08-01T00:00:00.000Z");
  assert.equal(timestampColumn("2026-08-01T00:00:00Z", "captured_at").toISOString(), "2026-08-01T00:00:00.000Z");
  assert.throws(() => timestampColumn("not-a-date", "captured_at"), /invalid timestamp/);

  const payload = { source: "demo" };
  assert.deepEqual(jsonbColumn<Record<string, unknown>>(payload), payload);
  assert.deepEqual(jsonbColumn<Record<string, unknown>>('{"source":"demo"}'), payload);
  assert.equal(jsonbColumn(null), null);
});

// ---------------------------------------------------------------------------
// abortBrowserOpen contract checks — UNGATED, and they never open a pool.
//
// These two tests use a RECORDING PostgresDatabase stub (the same shape as the
// collector's fakePostgres) plus an in-memory SQLite database. TEST_DATABASE_URL
// is neither read nor required, no connection is opened, and no PostgreSQL
// server is contacted — they pass with or without any database present.
//
// WHAT THIS PROVES: the SQL text this repository generates, the parameters it
// binds, and the control flow around the result — including what it does NOT
// call after a fenced write.
//
// WHAT THIS DOES NOT PROVE: that PostgreSQL accepts and executes that SQL as
// intended. Nothing here is evidence about live PostgreSQL behaviour; only the
// TEST_DATABASE_URL-gated tests above can establish that. Read a green run of
// this section as "the generated statement is what we think it is", never as
// "PostgreSQL ran it successfully".
// ---------------------------------------------------------------------------

interface RecordedStatement {
  text: string;
  values: readonly unknown[];
}

/**
 * Records every statement instead of executing it. `affectedRows` is what the
 * guard-detection branch will observe, so a fenced write (0) and a matching one
 * (1) can both be driven without a database.
 */
function recordingPostgres(
  affectedRows: number,
  row: Record<string, unknown> | null = null
): { db: PostgresDatabase; statements: RecordedStatement[]; selectCount: () => number } {
  const statements: RecordedStatement[] = [];
  let selects = 0;
  const db: PostgresDatabase = {
    pool: {} as PostgresDatabase["pool"],
    query: async () => [],
    queryOne: async (text: string) => {
      selects += 1;
      statements.push({ text, values: [] });
      return row as never;
    },
    execute: async (text: string, values: readonly unknown[] = []) => {
      statements.push({ text, values });
      return affectedRows;
    },
    close: async () => {},
  };
  return { db, statements, selectCount: () => selects };
}

/** A meta_connections row as node-postgres would deliver it. `browser_generation`
 *  is a STRING here on purpose: int8 arrives that way, so the mapping is
 *  exercised rather than bypassed by a convenient number. */
function metaConnectionRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "connection-1",
    name: "Recorded",
    identity_label: null,
    status: "unverified",
    provisioning_state: "draft",
    campaign_reporting_enabled: false,
    browser_intent: "never_opened",
    browser_generation: "2",
    created_by_user_id: null,
    profile_id: "profile-recorded",
    last_verified_at: null,
    created_at: new Date("2026-01-01T00:00:00.000Z"),
    updated_at: new Date("2026-01-02T00:00:00.000Z"),
    ...overrides,
  };
}

/** Collapses whitespace and unifies the two placeholder styles so the PG and
 *  SQLite statements can be compared as one string. */
function normalizeSql(text: string): string {
  return text.replace(/\$\d+/g, "?").replace(/\s+/g, " ").trim();
}

/** Records statements prepared against an in-memory SQLite database. Mirrors the
 *  helper of the same name in meta-connection-repository.test.ts; it is repeated
 *  rather than imported because importing a test file would register its tests
 *  a second time. */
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

test("pg abortBrowserOpen: generated SQL matches SQLite statement for statement, and binds the guard in order", async () => {
  // PG first: the guard must require the id, the expected generation AND the
  // row still being operator_opened, with intent and generation written by the
  // same statement.
  const pg = recordingPostgres(1, metaConnectionRow());
  const pgRepo = new PgMetaConnectionRepository(pg.db);
  const aborted = await pgRepo.abortBrowserOpen("connection-1", 1, "operator_stopped");

  const writes = pg.statements.filter((s) => /^\s*UPDATE/i.test(s.text));
  assert.equal(writes.length, 1, "the whole abort is ONE statement");
  const [write] = writes;
  assert.match(write.text, /SET browser_intent = \$1/);
  assert.match(write.text, /browser_generation = browser_generation \+ 1/);
  assert.match(write.text, /WHERE id = \$2/);
  assert.match(write.text, /AND browser_generation = \$3/);
  assert.match(write.text, /AND browser_intent = 'operator_opened'/);
  assert.equal(
    write.values[0],
    "operator_stopped",
    "$1 is the restored prior intent"
  );
  assert.equal(write.values[1], "connection-1", "$2 is the expected row id");
  assert.equal(write.values[2], 1, "$3 is the expected generation");
  assert.ok(write.values[3] instanceof Date, "$4 is the updated_at stamp");
  assert.equal(aborted?.browserGeneration, 2, "the int8 generation is mapped back to a number");

  // Then SQLite, for real, on an in-memory database: the same statement must come
  // out. Two providers drifting here is exactly the failure this pins.
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  runMigrations(sqlite);
  const sqliteRepo = new SqliteMetaConnectionRepository(sqlite);
  const connection = await sqliteRepo.create({
    name: "Parity", identityLabel: null, profileId: "profile-parity",
  });
  const opened = await sqliteRepo.beginBrowserOpen(connection.id);
  const statements = captureSqliteStatements(sqlite);
  await sqliteRepo.abortBrowserOpen(connection.id, opened.browserGeneration, "operator_stopped");

  const sqliteUpdates = statements.filter((sql) => /^\s*UPDATE/i.test(sql));
  assert.equal(sqliteUpdates.length, 1, "SQLite also writes exactly once");
  assert.equal(
    normalizeSql(sqliteUpdates[0]),
    normalizeSql(write.text),
    "both providers must generate the identical conditional UPDATE"
  );
  sqlite.close();
});

test("pg abortBrowserOpen: a fenced write returns null without re-reading, and a matching write returns the row", async () => {
  // Fenced: zero affected rows. The method must NOT re-read the row, because
  // "fenced out" is not the same answer as "here is the row you wanted" and a
  // caller must be forced to re-read for itself.
  const fenced = recordingPostgres(0);
  const fencedRepo = new PgMetaConnectionRepository(fenced.db);
  assert.equal(
    await fencedRepo.abortBrowserOpen("connection-1", 7, "never_opened"),
    null,
    "zero affected rows is a refusal, never a retryable outcome"
  );
  assert.equal(
    fenced.selectCount(),
    0,
    "a refused abort must not issue a follow-up SELECT"
  );
  assert.equal(fenced.statements.length, 1, "the conditional UPDATE was the only statement");

  // Matching: one affected row, then a read that maps the new state.
  const matched = recordingPostgres(1, metaConnectionRow());
  const matchedRepo = new PgMetaConnectionRepository(matched.db);
  const row = await matchedRepo.abortBrowserOpen("connection-1", 1, "operator_stopped");
  assert.ok(row, "a matching write returns the updated row");
  assert.equal(row?.browserIntent, "never_opened");
  assert.equal(row?.browserGeneration, 2);
  assert.equal(matched.selectCount(), 1, "and exactly one read follows the write");
});

test("pg abortBrowserOpen: operator_opened is refused before any statement is issued", async () => {
  // No SQL may run for an illegal rollback target, on either provider: the point
  // of the check is that the write never reaches the database at all.
  const pg = recordingPostgres(1, metaConnectionRow());
  const repo = new PgMetaConnectionRepository(pg.db);

// Compile-time half: `operator_opened` is not assignable to the parameter. If the
  // type is ever widened back, this directive becomes unused and the typecheck
  // fails.
  await assert.rejects(
    () =>
      repo.abortBrowserOpen(
        "connection-1",
        1,
        // @ts-expect-error operator_opened must never be accepted as a rollback target
        "operator_opened"
      ),
    /priorIntent must be/
  );

  // And the same value arriving with the type checker bypassed entirely.
  const forged = "operator_opened" as unknown as MetaConnectionAbortablePriorIntent;
await assert.rejects(
    () => repo.abortBrowserOpen("connection-1", 1, forged),
    /priorIntent must be/
  );

  // A value outside the domain is refused identically — no coercion, no default.
  const nonsense = "operator_maybe" as unknown as MetaConnectionAbortablePriorIntent;
  await assert.rejects(
    () => repo.abortBrowserOpen("connection-1", 1, nonsense),
    /priorIntent must be/
  );

  assert.deepEqual(pg.statements, [], "not one statement was prepared or executed");
  assert.equal(pg.selectCount(), 0, "and no read either");
});

test("pg collector job: failStaleRunning binds every value and returns the affected count", async () => {
  const pg = recordingPostgres(3);
  const repo = new PgCollectorJobRepository(pg.db);
  const olderThan = new Date("2026-08-20T12:00:00.000Z");
  const message =
    "interrupted: the collector process ended before this job was completed";

  assert.equal(await repo.failStaleRunning(olderThan, message), 3);
  assert.equal(pg.statements.length, 1);
  assert.equal(pg.selectCount(), 0);

  const statement = pg.statements[0];
  assert.match(statement.text, /UPDATE collector_jobs/);
  assert.match(
    statement.text,
    /SET status = \$1, finished_at = \$2, error_message = \$3/
  );
  assert.match(statement.text, /WHERE status = \$4 AND started_at < \$5/);

  const values = statement.values;
  assert.equal(values.length, 5);
  assert.equal(values[0], "failed");
  assert.ok(values[1] instanceof Date);
  assert.equal(values[2], message);
  assert.equal(values[3], "running");
  assert.equal(values[4], olderThan);
});

// ---------------------------------------------------------------------------
// Repository integration checks — REQUIRE a disposable PostgreSQL database
// (TEST_DATABASE_URL). Skipped EXPLICITLY otherwise; never fake-passed.
// ---------------------------------------------------------------------------

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const pgTestOptions = TEST_DATABASE_URL
  ? ({ skip: false as const })
  : ({ skip: "TEST_DATABASE_URL not set — PostgreSQL integration skipped" });

async function freshMigratedDb(): Promise<PostgresDatabase> {
  const db = openPostgresDatabase({ connectionString: TEST_DATABASE_URL });
  // Drop/recreate on ONE dedicated connection so the reset is atomic and
  // every later pooled session observes a committed `public` schema.
  const client = await db.pool.connect();
  try {
    await client.query("DROP SCHEMA IF EXISTS public CASCADE");
    await client.query("CREATE SCHEMA public");
    await client.query("SET search_path TO public");
  } finally {
    client.release();
  }
  await runPostgresMigrations(db);
  return db;
}

interface SeedIds {
  packageId: string;
  clientId: string;
  adminUserId: string;
  adAccountId: string;
  campaignAId: string;
  campaignBId: string;
}

/** Parent-chain seeding via direct SQL: the Wave 2 repositories these
 *  tables belong to do not exist yet, so FK-valid rows are inserted
 *  directly. Production code paths remain untouched. */
async function seedParents(db: PostgresDatabase): Promise<SeedIds> {
  const ids: SeedIds = {
    packageId: randomUUID(),
    clientId: randomUUID(),
    adminUserId: randomUUID(),
    adAccountId: randomUUID(),
    campaignAId: randomUUID(),
    campaignBId: randomUUID(),
  };
  const now = new Date();
  await db.execute(
    `INSERT INTO packages (id, name, description, metric_thresholds, created_at,
       collection_frequency, default_visible_kpis, features, pricing_defaults)
     VALUES ($1, 'PG Test Pkg', 'seed', '{}', $2, 1, '[]', '{}', '{}')`,
    [ids.packageId, now]
  );
  await db.execute(
    `INSERT INTO clients (id, name, business_type, contact_email, package_id, is_active, created_at)
     VALUES ($1, 'PG Test Client', 'seed', 'seed@example.com', $2, true, $3)`,
    [ids.clientId, ids.packageId, now]
  );
  await db.execute(
    `INSERT INTO users (id, role, full_name, email, created_at)
     VALUES ($1, 'admin', 'PG Admin', $2, $3)`,
    [ids.adminUserId, `admin-${ids.adminUserId}@example.com`, now]
  );
  await db.execute(
    `INSERT INTO ad_accounts (id, client_id, name, status, source, created_at)
     VALUES ($1, $2, 'PG AdAccount', 'connected', 'playwright', $3)`,
    [ids.adAccountId, ids.clientId, now]
  );
  for (const [campaignId, label] of [
    [ids.campaignAId, "A"],
    [ids.campaignBId, "B"],
  ] as const) {
    await db.execute(
      `INSERT INTO campaigns (id, ad_account_id, name, objective, status, created_at)
       VALUES ($1, $2, $3, 'OUTREACH', 'ACTIVE', $4)`,
      [campaignId, ids.adAccountId, `Campaign ${label}`, now]
    );
  }
  return ids;
}

test(
  "pg meta connections: repository metadata and linked-account filtering",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const ids = await seedParents(db);
      const connections = new PgMetaConnectionRepository(db);
      const accounts = new PgAdAccountRepository(db);
      const connection = await connections.create({
        name: "PG Profile",
        identityLabel: "Business login",
        profileId: randomUUID(),
      });
      assert.equal(connection.identityLabel, "Business login");
      assert.equal(connection.lastVerifiedAt, null);
      await accounts.updateMetaConnection(ids.adAccountId, connection.id, null);
      assert.deepEqual((await connections.findAdAccounts(connection.id)).map(({ id }) => id), [ids.adAccountId]);
      const changed = await connections.updateMetadata(connection.id, {
        name: "Renamed PG Profile",
        identityLabel: null,
      });
      assert.equal(changed.name, "Renamed PG Profile");
      assert.equal(changed.identityLabel, null);
    } finally {
      await db.close();
    }
  }
);

test(
  "pg meta connections: campaign reporting parity with the SQLite provider",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const connections = new PgMetaConnectionRepository(db);
      const connection = await connections.create({
        name: "PG Reporting",
        identityLabel: null,
        profileId: randomUUID(),
      });

      // Fail-closed on create, identical to SQLite.
      assert.equal(connection.campaignReportingEnabled, false);
      assert.equal(
        (await connections.findById(connection.id))?.campaignReportingEnabled,
        false
      );

      // Round-trip and idempotency.
      assert.equal(
        (await connections.updateCampaignReporting(connection.id, true)).campaignReportingEnabled,
        true
      );
      assert.equal(
        (await connections.updateCampaignReporting(connection.id, true)).campaignReportingEnabled,
        true
      );
      assert.equal(
        (await connections.updateCampaignReporting(connection.id, false)).campaignReportingEnabled,
        false
      );

      // Non-interference: reporting writes nothing else.
      const verifiedAt = new Date("2026-06-07T08:09:10.000Z");
      await connections.updateProvisioningState(connection.id, "connected", verifiedAt);
      const started = await connections.updateCampaignReporting(connection.id, true);
      assert.equal(started.status, "unverified", "status untouched by reporting");
      assert.equal(started.provisioningState, "connected", "provisioningState untouched by reporting");
      assert.equal(
        started.lastVerifiedAt?.toISOString(),
        verifiedAt.toISOString(),
        "lastVerifiedAt untouched by reporting"
      );

      // And the reverse direction: status/provisioning never move reporting.
      const disconnected = await connections.updateStatus(connection.id, "disconnected");
      assert.equal(
        disconnected.campaignReportingEnabled,
        true,
        "disconnect must not stop reporting on PG either"
      );
      const reopened = await connections.updateProvisioningState(connection.id, "awaiting_human_login");
      assert.equal(
        reopened.campaignReportingEnabled,
        true,
        "verification transitions must not stop reporting on PG either"
      );
    } finally {
      await db.close();
    }
  }
);

test(
  "pg meta connections: browser intent parity with the SQLite provider",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const connections = new PgMetaConnectionRepository(db);
      const profileId = randomUUID();
      const connection = await connections.create({
        name: "PG Browser",
        identityLabel: null,
        profileId,
      });

      // Fail-closed on create, identical to SQLite.
      assert.equal(connection.browserIntent, "never_opened");
      assert.equal(connection.browserGeneration, 0);

      // findByProfileId must map the new columns on this path too, and must be
      // the single-winner lookup the UNIQUE constraint promises.
      const byProfile = await connections.findByProfileId(profileId);
      assert.equal(byProfile?.id, connection.id);
      assert.equal(byProfile?.browserIntent, "never_opened");
      assert.equal(byProfile?.browserGeneration, 0);
      assert.equal(await connections.findByProfileId(randomUUID()), null);

      // Intent and generation move together.
      const opened = await connections.beginBrowserOpen(connection.id);
      assert.equal(opened.browserIntent, "operator_opened");
      assert.equal(opened.browserGeneration, 1);
      const stopped = await connections.beginBrowserStop(connection.id);
      assert.equal(stopped.browserIntent, "operator_stopped");
      assert.equal(stopped.browserGeneration, 2);

      // A repeated Stop still advances the counter — the PG twin of the
      // SQLite test, because the ABA guard depends on it here too.
      const repeatedStop = await connections.beginBrowserStop(connection.id);
      assert.equal(repeatedStop.browserGeneration, 3);

      // A definitive failure restores the PRIOR intent, preserving an explicit
      // operator_stopped rather than flattening it to never_opened.
      const reopened = await connections.beginBrowserOpen(connection.id);
      assert.equal(reopened.browserIntent, "operator_opened");
      const aborted = await connections.abortBrowserOpen(
        connection.id,
        reopened.browserGeneration,
        "operator_stopped"
      );
      assert.ok(aborted, "a current-generation abort must apply on PG");
      assert.equal(aborted.browserIntent, "operator_stopped", "PG must preserve the prior Stop too");
      assert.equal(aborted.browserGeneration, 5, "the abort advances the epoch on PG as well");

      // ABA: a stale abort must not overwrite a newer Stop or Open.
      const staleOpen = await connections.beginBrowserOpen(connection.id);
      assert.equal(staleOpen.browserGeneration, 6);
      await connections.beginBrowserStop(connection.id); // -> 7
      const fenced = await connections.abortBrowserOpen(
        connection.id,
        staleOpen.browserGeneration,
        "never_opened"
      );
      assert.equal(fenced, null, "a stale abort must be fenced out on PG");
      const afterFence = await connections.findById(connection.id);
      assert.equal(afterFence?.browserIntent, "operator_stopped", "the newer Stop survives");
      assert.equal(afterFence?.browserGeneration, 7, "the fenced abort moved nothing");

      // The generation is not the only guard. Here it matches EXACTLY, and the
      // write is still refused because the row is `operator_stopped` — there is
      // no Open left to unwind. PG must refuse this for the same reason SQLite
      // does, not merely by the accident of a generation mismatch.
      assert.equal(
        await connections.abortBrowserOpen(connection.id, 7, "never_opened"),
        null,
        "a matching generation on a stopped row must still be refused on PG"
      );
      assert.equal(
        (await connections.findById(connection.id))?.browserIntent,
        "operator_stopped",
        "the live Stop survives the refused abort"
      );
      assert.equal((await connections.findById(connection.id))?.browserGeneration, 7);

      // BIGINT precision: the generation must round-trip through the int8
      // wire format (node-postgres returns it as a STRING) exactly, and a value
      // beyond INT4 must survive rather than being truncated or lost.
      await db.execute(
        "UPDATE meta_connections SET browser_generation = $1 WHERE id = $2",
        [5_000_000_000, connection.id]
      );
      const big = await connections.findById(connection.id);
      assert.equal(
        big?.browserGeneration,
        5_000_000_000,
        "a generation beyond INT4 must survive the BIGINT round-trip exactly"
      );
      assert.equal(
        typeof big?.browserGeneration,
        "number",
        "and must be converted to a JS number, not handed back as a string"
      );

      // The conditional guard is evaluated numerically, not lexicographically:
      // an abort using the exact large generation applies, a stale one does not.
      // An Open is taken first so the intent predicate is satisfied — otherwise
      // this would be refused for the wrong reason and would prove nothing
      // about BIGINT comparison.
      const bigOpen = await connections.beginBrowserOpen(connection.id); // -> 5_000_000_001
      assert.equal(bigOpen.browserGeneration, 5_000_000_001);
      const bigAbort = await connections.abortBrowserOpen(
        connection.id,
        bigOpen.browserGeneration,
        "never_opened"
      );
      assert.ok(bigAbort, "the exact large generation must match");
      assert.equal(bigAbort.browserGeneration, 5_000_000_002);
      // Re-Open so the intent predicate holds again, isolating the stale
      // generation as the single reason the next abort is refused.
      await connections.beginBrowserOpen(connection.id); // -> 5_000_000_003
      assert.equal(
        await connections.abortBrowserOpen(connection.id, 5_000_000_001, "never_opened"),
        null,
        "the stale large generation must be rejected"
      );

      // Non-interference, matching the SQLite assertions.
      await connections.beginBrowserOpen(connection.id);
      await connections.updateProvisioningState(connection.id, "connected", new Date());
      await connections.updateCampaignReporting(connection.id, true);
      const before = await connections.findById(connection.id);
      const after = await connections.beginBrowserStop(connection.id);
      assert.equal(after.status, "unverified", "browser writes must not move status");
      assert.equal(after.provisioningState, "connected", "or provisioningState");
      assert.equal(
        after.campaignReportingEnabled,
        true,
        "browser intent must not stop collection on PG either"
      );
      assert.ok(before?.lastVerifiedAt, "verification timestamp still present");
      assert.equal(
        after.lastVerifiedAt?.toISOString(),
        before?.lastVerifiedAt?.toISOString(),
        "lastVerifiedAt untouched by browser writes"
      );

      // operator_opened is not a legal rollback target on PG either, and it must
      // be refused by the runtime guard before any statement is issued.
      await assert.rejects(
        () =>
          connections.abortBrowserOpen(
            connection.id,
            after.browserGeneration,
            "operator_opened" as unknown as MetaConnectionAbortablePriorIntent
          ),
        /priorIntent must be/
      );
    } finally {
      await db.close();
    }
  }
);

function snapshotFor(campaignId: string, capturedAt: Date, impressions: number) {
  return {
    campaignId,
    capturedAt,
    reportingFrom: null,
    reportingTo: null,
    impressions,
    clicks: 100,
    linkClicks: 90,
    spend: 50.5,
    ctr: 2,
    cpc: 0.5,
    cpm: 1.1,
    reach: 8000,
    frequency: 1.25,
    clicksAll: 110,
    uniqueClicks: 80,
    uniqueCtr: 1,
    landingPageViews: 70,
    outboundClicks: 60,
    outboundCtr: 0.75,
    leads: 5,
    messagesStarted: 2,
    messagesContacts: 1,
    results: 20,
    costPerResult: 2.5,
    postReactions: 30,
    postComments: 4,
    rawPayload: null,
  };
}

test(
  "pg snapshots: append + latest-per-campaign + TIMESTAMPTZ/BIGINT fidelity",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const ids = await seedParents(db);
      const repo = new PgInsightSnapshotRepository(db);

      const capturedAt = new Date("2026-08-15T12:00:00.000Z");
      const appended = await repo.append({
        ...snapshotFor(ids.campaignAId, capturedAt, 5_000_000_000),
        rawPayload: { source: "pg-contract-test", nested: { ok: true } },
      });
      assert.match(appended.id, /^[0-9a-f-]{36}$/);
      // Older reading must never win the "latest" race.
      await repo.append(snapshotFor(ids.campaignAId, new Date(capturedAt.getTime() - 86_400_000), 1));

      const latest = await repo.findLatestForCampaign(ids.campaignAId);
      assert.ok(latest);
      assert.equal(latest.id, appended.id);
      // TIMESTAMPTZ preserves the instant exactly.
      assert.equal(latest.capturedAt.getTime(), capturedAt.getTime());
      // BIGINT > INT4 arrives as an exact JavaScript number.
      assert.equal(latest.impressions, 5_000_000_000);
      // NULL stays NULL; JSONB round-trips as a plain object.
      assert.equal(latest.reportingFrom, null);
      assert.deepEqual(latest.rawPayload, {
        source: "pg-contract-test",
        nested: { ok: true },
      });
    } finally {
      await db.close();
    }
  }
);

test(
  "pg snapshots: range filtering, pagination and campaign isolation",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const ids = await seedParents(db);
      const repo = new PgInsightSnapshotRepository(db);

      for (const day of [1, 2, 3]) {
        await repo.append(
          snapshotFor(ids.campaignAId, new Date(`2026-08-0${day}T00:00:00Z`), day * 100)
        );
      }

      const page1 = await repo.findRangeForCampaign(
        ids.campaignAId,
        new Date("2026-08-01T00:00:00Z"),
        new Date("2026-08-31T23:59:59Z"),
        { limit: 2 }
      );
      assert.equal(page1.items.length, 2);
      assert.equal(page1.items[0].impressions, 100); // ascending captured_at
      assert.equal(page1.nextCursor, "2");

      const page2 = await repo.findRangeForCampaign(
        ids.campaignAId,
        new Date("2026-08-01T00:00:00Z"),
        new Date("2026-08-31T23:59:59Z"),
        { limit: 2, cursor: page1.nextCursor! }
      );
      assert.equal(page2.items.length, 1);
      assert.equal(page2.items[0].impressions, 300);
      assert.equal(page2.nextCursor, null);

      // Outside the window -> nothing.
      const outside = await repo.findRangeForCampaign(
        ids.campaignAId,
        new Date("2027-01-01T00:00:00Z"),
        new Date("2027-01-31T00:00:00Z"),
        { limit: 10 }
      );
      assert.equal(outside.items.length, 0);

      // Latest per campaign across TWO campaigns, ordered by campaignId.
      await repo.append(snapshotFor(ids.campaignBId, new Date("2026-08-05T00:00:00Z"), 999));
      const latestBoth = await repo.findLatestForCampaigns(
        [ids.campaignBId, ids.campaignAId],
        new Date("2026-08-01T00:00:00Z"),
        new Date("2026-08-31T23:59:59Z")
      );
      assert.deepEqual(
        latestBoth.map((s) => s.campaignId),
        [ids.campaignAId, ids.campaignBId]
      );
      assert.equal(latestBoth[0].impressions, 300);
      assert.equal(latestBoth[1].impressions, 999);

      // Empty campaign list short-circuits to [] without invalid SQL.
      assert.deepEqual(
        await repo.findLatestForCampaigns([], new Date(), new Date()),
        []
      );
    } finally {
      await db.close();
    }
  }
);

test(
  "pg pricing rules: creation, ordering, effective dating, nullable components",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const ids = await seedParents(db);
      const repo = new PgPricingRuleRepository(db);

      assert.rejects(
        () =>
          repo.create({
            clientId: ids.clientId,
            metric: "spend",
            percentageMarkup: null,
            fixedMarkup: null,
            minimumCustomerValue: null,
            effectiveFrom: new Date("2026-01-01T00:00:00Z"),
          }),
        /at least one pricing component/
      );

      const older = await repo.create({
        clientId: ids.clientId,
        metric: "cpm",
        percentageMarkup: 0.1,
        fixedMarkup: null,
        minimumCustomerValue: null,
        effectiveFrom: new Date("2026-01-01T00:00:00Z"),
      });
      const newer = await repo.create({
        clientId: ids.clientId,
        metric: "cpm",
        percentageMarkup: null,
        fixedMarkup: 2.5,
        minimumCustomerValue: 10,
        effectiveFrom: new Date("2026-02-01T00:00:00Z"),
      });
      assert.notEqual(older.id, newer.id);

      const all = await repo.findByClient(ids.clientId);
      assert.deepEqual(
        all.map((r) => r.effectiveFrom.toISOString()),
        ["2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z"]
      );
      // Nullable DOUBLE PRECISION components survive as null.
      assert.equal(all[1].percentageMarkup, null);
      assert.equal(all[1].fixedMarkup, 2.5);
      assert.equal(all[1].minimumCustomerValue, 10);

      // Effective dating: before the first rule -> null; between rules ->
      // older applies; after the second -> newest wins.
      assert.equal(
        await repo.findApplicable(ids.clientId, "cpm", new Date("2025-12-31T00:00:00Z")),
        null
      );
      assert.equal(
        (
          await repo.findApplicable(ids.clientId, "cpm", new Date("2026-01-15T00:00:00Z"))
        )?.id,
        older.id
      );
      assert.equal(
        (
          await repo.findApplicable(ids.clientId, "cpm", new Date("2026-03-01T00:00:00Z"))
        )?.id,
        newer.id
      );
      // A metric with no rules at all is null, not an error.
      assert.equal(await repo.findApplicable(ids.clientId, "spend", new Date()), null);
    } finally {
      await db.close();
    }
  }
);

test(
  "pg dashboard preferences: JSONB round-trip, sanitization and find-then-write update",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const ids = await seedParents(db);
      const repo = new PgDashboardPreferenceRepository(db);

      assert.equal(await repo.findForClient(ids.clientId), null);
      assert.equal(await repo.findForUser(ids.adminUserId), null);

      // Invalid keys are sanitized away exactly like the SQLite path.
      // The cast mirrors the real boundary: the dashboard passes RAW
      // user-selected keys; sanitizeDashboardKpiKeys drops the junk.
      const saved = await repo.save({
        userId: null,
        clientId: ids.clientId,
        visibleMetrics: ["spend", "not-a-kpi", "ctr"] as DashboardKpiKey[],
        theme: "dark",
      });
      assert.deepEqual(saved.visibleMetrics, ["spend", "ctr"]);

      const reloaded = await repo.findForClient(ids.clientId);
      assert.ok(reloaded);
      assert.equal(reloaded.id, saved.id);
      assert.deepEqual(reloaded.visibleMetrics, ["spend", "ctr"]);
      assert.equal(reloaded.theme, "dark");

      // Find-then-write updates the SAME row (no ON CONFLICT insert).
      const updated = await repo.save({
        userId: null,
        clientId: ids.clientId,
        visibleMetrics: ["clicks"],
        theme: "system",
      });
      assert.equal(updated.id, saved.id);
      assert.ok(updated.updatedAt.getTime() >= saved.updatedAt.getTime());
      assert.deepEqual(
        (await repo.findForClient(ids.clientId))?.visibleMetrics,
        ["clicks"]
      );

      // The user-keyed path stores a SEPARATE row and never disturbs
      // the client preference.
      const userPref = await repo.save({
        userId: ids.adminUserId,
        clientId: null,
        visibleMetrics: ["reach", "frequency", "bogus"] as DashboardKpiKey[],
        theme: "light",
      });
      assert.deepEqual(userPref.visibleMetrics, ["reach", "frequency"]);
      assert.equal((await repo.findForUser(ids.adminUserId))?.id, userPref.id);
      assert.equal((await repo.findForClient(ids.clientId))?.id, saved.id);
    } finally {
      await db.close();
    }
  }
);

test(
  "pg admin assignments: assign/find/unassign and loud unique-pair violation",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const ids = await seedParents(db);
      const repo = new PgAdminAssignmentRepository(db);

      const assigned = await repo.assign(ids.adminUserId, ids.clientId);
      assert.match(assigned.id, /^[0-9a-f-]{36}$/);
      assert.ok(assigned.assignedAt instanceof Date);

      assert.equal((await repo.findByAdmin(ids.adminUserId)).length, 1);
      assert.equal((await repo.findByClient(ids.clientId)).length, 1);

      // Duplicate pair violates UNIQUE (admin_user_id, client_id) and
      // surfaces RAW — never silently swallowed.
      await assert.rejects(() => repo.assign(ids.adminUserId, ids.clientId));

      await repo.unassign(ids.adminUserId, ids.clientId);
      const remaining = await repo.findByAdmin(ids.adminUserId);
      assert.equal(remaining.length, 0);
    } finally {
      await db.close();
    }
  }
);

test(
  "pg campaign assignments: active uniqueness, deactivate, client scoping",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const ids = await seedParents(db);
      const repo = new PgCampaignAssignmentRepository(db);

      assert.equal(await repo.findActiveByCampaign(ids.campaignAId), null);
      assert.deepEqual(await repo.findActiveByClient(ids.clientId), []);

      const active = await repo.create({
        campaignId: ids.campaignAId,
        clientId: ids.clientId,
        assignedAt: new Date("2026-08-01T00:00:00Z"),
        assignedBy: ids.adminUserId,
        isActive: true,
      });
      assert.match(active.id, /^[0-9a-f-]{36}$/);

      const found = await repo.findActiveByCampaign(ids.campaignAId);
      assert.ok(found);
      assert.equal(found.id, active.id);
      assert.equal(found.clientId, ids.clientId);
      // TIMESTAMPTZ preserves the instant exactly.
      assert.equal(found.assignedAt.toISOString(), "2026-08-01T00:00:00.000Z");
      // BOOLEAN is delivered as a real boolean.
      assert.equal(found.isActive, true);

      assert.equal((await repo.findActiveByClient(ids.clientId)).length, 1);
      assert.deepEqual(await repo.findActiveByClient(randomUUID()), []);

      // A second ACTIVE assignment for the same campaign violates the
      // partial unique index and surfaces RAW — never silently swallowed.
      await assert.rejects(() =>
        repo.create({
          campaignId: ids.campaignAId,
          clientId: ids.clientId,
          assignedAt: new Date(),
          assignedBy: ids.adminUserId,
          isActive: true,
        })
      );

      // Deactivate, then a fresh active assignment succeeds.
      await repo.deactivate(active.id);
      assert.equal(await repo.findActiveByCampaign(ids.campaignAId), null);

      const second = await repo.create({
        campaignId: ids.campaignAId,
        clientId: ids.clientId,
        assignedAt: new Date("2026-09-01T00:00:00Z"),
        assignedBy: ids.adminUserId,
        isActive: true,
      });
      assert.equal(second.isActive, true);
      assert.equal((await repo.findActiveByCampaign(ids.campaignAId))?.id, second.id);
    } finally {
      await db.close();
    }
  }
);

test(
  "pg driver facts relied on by the conversion layer: BOOLEAN is native",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const ids = await seedParents(db);
      // clients.is_active was seeded as `true` via parameter — pg must
      // deliver a REAL boolean back (the BOOLEAN mapping contract).
      const row = await db.queryOne<{ is_active: boolean }>(
        "SELECT is_active FROM clients WHERE id = $1",
        [ids.clientId]
      );
      assert.equal(typeof row?.is_active, "boolean");
      assert.equal(row?.is_active, true);
    } finally {
      await db.close();
    }
  }
);

// ---------------------------------------------------------------------------
// Wave 2 — User, Client, Package, AdAccount, Campaign, AuditLog, CollectorJob
// ---------------------------------------------------------------------------

test(
  "pg user: create, findById, findByEmail, update",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const repo = new PgUserRepository(db);

      const created = await repo.create({
        role: "admin",
        fullName: "PG Admin User",
        email: `pgadmin-${randomUUID()}@example.com`,
        clientId: null,
      });
      assert.match(created.id, /^[0-9a-f-]{36}$/);
      assert.ok(created.createdAt instanceof Date);
      assert.equal(created.clientId, null);

      const byId = await repo.findById(created.id);
      assert.ok(byId);
      assert.equal(byId.fullName, "PG Admin User");
      assert.equal(byId.role, "admin");

      const byEmail = await repo.findByEmail(created.email);
      assert.ok(byEmail);
      assert.equal(byEmail.id, created.id);

      const updated = await repo.update(created.id, { fullName: "Updated Admin" });
      assert.equal(updated.fullName, "Updated Admin");
      assert.equal(updated.id, created.id);

      assert.equal(await repo.findById(randomUUID()), null);
      assert.equal(await repo.findByEmail("no-such@example.com"), null);

      await assert.rejects(
        () => repo.update(randomUUID(), { fullName: "Ghost" }),
        /User not found/
      );
    } finally {
      await db.close();
    }
  }
);

test(
  "pg client: create, findById, findByIds, list pagination, update package reassignment, deactivate",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const ids = await seedParents(db);
      const repo = new PgClientRepository(db);

      // findById for the seeded client
      const found = await repo.findById(ids.clientId);
      assert.ok(found);
      assert.equal(found.id, ids.clientId);
      assert.equal(found.isActive, true);
      assert.ok(found.createdAt instanceof Date);
      // packageAssignedAt falls back to created_at for seed row (no package_assigned_at set)
      assert.ok(found.packageAssignedAt instanceof Date);

      // create a second package + second client
      const pkg2Id = randomUUID();
      await db.execute(
        `INSERT INTO packages (id, name, description, metric_thresholds, created_at,
           collection_frequency, default_visible_kpis, features, pricing_defaults)
         VALUES ($1, 'Pkg2', 'd', '{}', $2, 1, '[]', '{}', '{}')`,
        [pkg2Id, new Date()]
      );
      const c2 = await repo.create({
        name: "Second Client",
        businessType: "retail",
        contactEmail: `c2-${randomUUID()}@example.com`,
        packageId: ids.packageId,
        isActive: true,
      });
      assert.match(c2.id, /^[0-9a-f-]{36}$/);
      assert.ok(c2.packageAssignedAt instanceof Date);

      // findByIds
      const both = await repo.findByIds([ids.clientId, c2.id]);
      assert.equal(both.length, 2);
      assert.deepEqual(
        both.map((c) => c.id).sort(),
        [ids.clientId, c2.id].sort()
      );
      assert.deepEqual(await repo.findByIds([]), []);

      // list
      const page1 = await repo.list({ limit: 1 });
      assert.equal(page1.items.length, 1);
      assert.ok(page1.nextCursor !== null);
      const page2 = await repo.list({ limit: 10, cursor: page1.nextCursor! });
      assert.ok(page2.items.length >= 1);

      // update — package reassignment refreshes packageAssignedAt
      const before = c2.packageAssignedAt.getTime();
      const reassigned = await repo.update(c2.id, { packageId: pkg2Id });
      assert.equal(reassigned.packageId, pkg2Id);
      assert.ok(reassigned.packageAssignedAt.getTime() >= before);

      // non-package update preserves packageAssignedAt
      const nameOnly = await repo.update(c2.id, { name: "Renamed Client" });
      assert.equal(nameOnly.name, "Renamed Client");
      assert.equal(
        nameOnly.packageAssignedAt.getTime(),
        reassigned.packageAssignedAt.getTime()
      );

      // deactivate
      await repo.deactivate(c2.id);
      const deactivated = await repo.findById(c2.id);
      assert.equal(deactivated?.isActive, false);

      await assert.rejects(
        () => repo.update(randomUUID(), { name: "Ghost" }),
        /Client not found/
      );
    } finally {
      await db.close();
    }
  }
);

test(
  "pg package: create with validation, findById, findByCode, listAll, update",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const repo = new PgPackageRepository(db);
      // The seeded package supplies the second row that the listAll
      // assertion below expects; this test otherwise seeds nothing.
      await seedParents(db);

      // validation: missing code rejects
      await assert.rejects(
        () =>
          repo.create({
            name: "Bad",
            description: "d",
            code: null,
            collectionFrequency: 1,
            maxAdAccounts: null,
            maxCampaigns: null,
            retentionDays: null,
            defaultVisibleKpis: [],
            features: { charts: false, dataExport: false, advancedReporting: false },
            pricingDefaults: {},
            metricThresholds: {},
          }),
        /non-empty code/
      );

      const pkg = await repo.create({
        name: "Gold",
        description: "Gold plan",
        code: `gold-${randomUUID()}`,
        collectionFrequency: 12,
        maxAdAccounts: 5,
        maxCampaigns: 20,
        retentionDays: 90,
        defaultVisibleKpis: ["spend", "ctr"],
        features: { charts: true, dataExport: true, advancedReporting: false },
        pricingDefaults: {},
        metricThresholds: { ctr: 2.5 },
      });
      assert.match(pkg.id, /^[0-9a-f-]{36}$/);
      assert.ok(pkg.createdAt instanceof Date);
      // BIGINT nullable limits survive as exact numbers
      assert.equal(pkg.maxAdAccounts, 5);
      assert.equal(pkg.maxCampaigns, 20);
      assert.equal(pkg.retentionDays, 90);
      // JSONB round-trips
      assert.deepEqual(pkg.defaultVisibleKpis, ["spend", "ctr"]);
      assert.equal(pkg.features.charts, true);
      assert.deepEqual(pkg.metricThresholds, { ctr: 2.5 });

      // findById
      const byId = await repo.findById(pkg.id);
      assert.ok(byId);
      assert.equal(byId.collectionFrequency, 12);

      // findByCode
      const byCode = await repo.findByCode(pkg.code!);
      assert.equal(byCode?.id, pkg.id);
      assert.equal(await repo.findByCode("no-such-code"), null);

      // listAll ordering
      const all = await repo.listAll();
      assert.ok(all.length >= 2); // seeded package + new one
      assert.ok(all.every((p) => p.createdAt instanceof Date));

      // update
      const updated = await repo.update(pkg.id, {
        name: "Gold Plus",
        maxAdAccounts: null,
        features: { charts: true, dataExport: true, advancedReporting: true },
      });
      assert.equal(updated.name, "Gold Plus");
      assert.equal(updated.maxAdAccounts, null);
      assert.equal(updated.features.advancedReporting, true);

      await assert.rejects(
        () => repo.update(randomUUID(), { name: "Ghost" }),
        /Package not found/
      );
    } finally {
      await db.close();
    }
  }
);

test(
  "pg ad account: create, findById, findByClient, updateStatus, updateSource",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const ids = await seedParents(db);
      const repo = new PgAdAccountRepository(db);

      const created = await repo.create({
        clientId: ids.clientId,
        name: "Wave2 AdAccount",
        status: "pending",
        source: "playwright",
        metaAdAccountId: null,
      });
      assert.match(created.id, /^[0-9a-f-]{36}$/);
      assert.ok(created.createdAt instanceof Date);
      assert.equal(created.metaAdAccountId, null);

      const byId = await repo.findById(created.id);
      assert.ok(byId);
      assert.equal(byId.status, "pending");

      // findByClient includes both seeded and new
      const allForClient = await repo.findByClient(ids.clientId);
      assert.ok(allForClient.length >= 2);
      assert.ok(allForClient.some((a) => a.id === created.id));

      // findByIds preserves the requested set; an empty list short-circuits
      const byIds = await repo.findByIds([ids.adAccountId, created.id]);
      assert.equal(byIds.length, 2);
      assert.deepEqual(
        byIds.map((a) => a.id).sort(),
        [ids.adAccountId, created.id].sort()
      );
      assert.deepEqual(await repo.findByIds([]), []);

      // updateStatus
      const statusUpdated = await repo.updateStatus(created.id, "connected");
      assert.equal(statusUpdated.status, "connected");

      // updateSource with metaAdAccountId
      const srcUpdated = await repo.updateSource(created.id, "meta_api", "act_123456");
      assert.equal(srcUpdated.source, "meta_api");
      assert.equal(srcUpdated.metaAdAccountId, "act_123456");

      // clear metaAdAccountId
      const cleared = await repo.updateSource(created.id, "playwright", null);
      assert.equal(cleared.metaAdAccountId, null);

      await assert.rejects(
        () => repo.updateStatus(randomUUID(), "connected"),
        /AdAccount not found/
      );
    } finally {
      await db.close();
    }
  }
);

test(
  "pg campaign: create, findById, findByAdAccount, findByAdAccountAndLabel, update",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const ids = await seedParents(db);
      const repo = new PgCampaignRepository(db);

      const created = await repo.create({
        adAccountId: ids.adAccountId,
        name: "Wave2 Campaign",
        objective: "REACH",
        status: "ACTIVE",
        scrapedLabel: "wave2-label",
        metaCampaignId: null,
      });
      assert.match(created.id, /^[0-9a-f-]{36}$/);
      assert.ok(created.createdAt instanceof Date);

      const byId = await repo.findById(created.id);
      assert.ok(byId);
      assert.equal(byId.scrapedLabel, "wave2-label");
      assert.equal(byId.metaCampaignId, null);

      // findByAdAccount includes seeded + new campaigns
      const all = await repo.findByAdAccount(ids.adAccountId);
      assert.ok(all.length >= 3); // 2 seeded + 1 new
      assert.ok(all.some((c) => c.id === created.id));

      // findByAdAccountAndLabel
      const byLabel = await repo.findByAdAccountAndLabel(ids.adAccountId, "wave2-label");
      assert.equal(byLabel?.id, created.id);
      assert.equal(
        await repo.findByAdAccountAndLabel(ids.adAccountId, "no-such-label"),
        null
      );

      // findByAdAccountAndMetaCampaignId — provider parity with SQLite.
      const META_ID = "1200123456789012";
      const withMetaId = await repo.create({
        adAccountId: ids.adAccountId,
        name: "Renamed Later",
        objective: "REACH",
        status: "ACTIVE",
        scrapedLabel: "original-label",
        metaCampaignId: META_ID,
      });
      assert.equal(
        (await repo.findByAdAccountAndMetaCampaignId(ids.adAccountId, META_ID))?.id,
        withMetaId.id
      );
      await repo.update(withMetaId.id, { name: "Renamed Later" });
      assert.equal(
        (
          await repo.findByAdAccountAndMetaCampaignId(ids.adAccountId, META_ID)
        )?.id,
        withMetaId.id,
        "a rename resolves to the same campaign row"
      );
      assert.equal(
        await repo.findByAdAccountAndMetaCampaignId(ids.adAccountId, "9999999999999999"),
        null
      );
      // A blank id must never match a row whose id is NULL — that would merge
      // every id-less campaign into one.
      for (const blank of ["", "   "]) {
        assert.equal(
          await repo.findByAdAccountAndMetaCampaignId(ids.adAccountId, blank),
          null
        );
      }

      // findByIds preserves the requested set; an empty list short-circuits
      const byIds = await repo.findByIds([ids.campaignAId, created.id]);
      assert.equal(byIds.length, 2);
      assert.deepEqual(await repo.findByIds([]), []);

      // findByClient ownership: every campaign is visible through its
      // AdAccount while no active assignment exists.
      const ownedByClient = await repo.findByClient(ids.clientId);
      assert.deepEqual(
        ownedByClient.map((c) => c.id).sort(),
        [ids.campaignAId, ids.campaignBId, created.id].sort()
      );

      // An active assignment to a DIFFERENT client overrides AdAccount
      // ownership: the campaign leaves the old client's list and appears
      // in the new client's list.
      const otherClientId = randomUUID();
      await db.execute(
        `INSERT INTO clients (id, name, business_type, contact_email, package_id, is_active, created_at)
         VALUES ($1, 'Other Client', 'seed', $2, $3, true, $4)`,
        [otherClientId, `other-${randomUUID()}@example.com`, ids.packageId, new Date()]
      );
      await db.execute(
        `INSERT INTO campaign_assignments
           (id, campaign_id, client_id, assigned_at, assigned_by, is_active)
         VALUES ($1, $2, $3, $4, $5, true)`,
        [randomUUID(), ids.campaignAId, otherClientId, new Date(), ids.adminUserId]
      );
      const afterAssign = await repo.findByClient(ids.clientId);
      assert.ok(!afterAssign.some((c) => c.id === ids.campaignAId));
      assert.ok(afterAssign.some((c) => c.id === ids.campaignBId));
      const otherOwned = await repo.findByClient(otherClientId);
      assert.deepEqual(otherOwned.map((c) => c.id), [ids.campaignAId]);

      // update
      const updated = await repo.update(created.id, {
        name: "Wave2 Renamed",
        status: "PAUSED",
        metaCampaignId: "meta-123",
      });
      assert.equal(updated.name, "Wave2 Renamed");
      assert.equal(updated.status, "PAUSED");
      assert.equal(updated.metaCampaignId, "meta-123");
      // unchanged fields preserved
      assert.equal(updated.scrapedLabel, "wave2-label");

      await assert.rejects(
        () => repo.update(randomUUID(), { name: "Ghost" }),
        /Campaign not found/
      );
    } finally {
      await db.close();
    }
  }
);

test(
  "pg audit log: append, findByTarget pagination, findByActor pagination, JSONB metadata",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const ids = await seedParents(db);
      const repo = new PgAuditLogRepository(db);

      // append with metadata
      const entry = await repo.append({
        actorUserId: ids.adminUserId,
        action: "package.assigned",
        targetEntityType: "client",
        targetEntityId: ids.clientId,
        metadata: { packageId: "pkg-123", previousPackageId: null },
      });
      assert.match(entry.id, /^[0-9a-f-]{36}$/);
      assert.ok(entry.createdAt instanceof Date);
      assert.deepEqual(entry.metadata, {
        packageId: "pkg-123",
        previousPackageId: null,
      });

      // append with null metadata
      const noMeta = await repo.append({
        actorUserId: ids.adminUserId,
        action: "client.deactivated",
        targetEntityType: "client",
        targetEntityId: ids.clientId,
        metadata: null,
      });
      assert.equal(noMeta.metadata, null);

      // append a third entry for pagination testing
      await repo.append({
        actorUserId: ids.adminUserId,
        action: "ad_account.created",
        targetEntityType: "ad_account",
        targetEntityId: ids.adAccountId,
        metadata: null,
      });

      // findByTarget: two entries for the client, newest first
      const targetPage1 = await repo.findByTarget("client", ids.clientId, { limit: 1 });
      assert.equal(targetPage1.items.length, 1);
      assert.ok(targetPage1.nextCursor !== null);
      const targetPage2 = await repo.findByTarget("client", ids.clientId, {
        limit: 10,
        cursor: targetPage1.nextCursor!,
      });
      assert.equal(targetPage2.items.length, 1);
      assert.equal(targetPage2.nextCursor, null);
      // DESC order: most recent first
      assert.ok(
        targetPage1.items[0].createdAt.getTime() >=
          targetPage2.items[0].createdAt.getTime()
      );

      // findByActor: all three entries for adminUserId
      const actorPage = await repo.findByActor(ids.adminUserId, { limit: 10 });
      assert.equal(actorPage.items.length, 3);
      assert.equal(actorPage.nextCursor, null);

      // isolation: different target type returns nothing
      const empty = await repo.findByTarget("package", ids.clientId, { limit: 10 });
      assert.equal(empty.items.length, 0);
    } finally {
      await db.close();
    }
  }
);

test(
  "pg collector job: start, findById, findLatestForAdAccount, complete success/failure",
  pgTestOptions,
  async () => {
    const db = await freshMigratedDb();
    try {
      const ids = await seedParents(db);
      const repo = new PgCollectorJobRepository(db);

      assert.equal(await repo.findLatestForAdAccount(ids.adAccountId), null);

      const job = await repo.start(ids.adAccountId, "playwright");
      assert.match(job.id, /^[0-9a-f-]{36}$/);
      assert.equal(job.status, "running");
      assert.equal(job.finishedAt, null);
      assert.equal(job.errorMessage, null);
      assert.ok(job.startedAt instanceof Date);

      const byId = await repo.findById(job.id);
      assert.ok(byId);
      assert.equal(byId.status, "running");

      // complete successfully
      const done = await repo.complete(job.id, "success");
      assert.equal(done.status, "success");
      assert.ok(done.finishedAt instanceof Date);
      assert.equal(done.errorMessage, null);

      // second job for the same ad account
      const job2 = await repo.start(ids.adAccountId, "playwright");
      const failed = await repo.complete(job2.id, "failed", "network timeout");
      assert.equal(failed.status, "failed");
      assert.equal(failed.errorMessage, "network timeout");

      // findLatestForAdAccount returns the most recent (job2)
      const latest = await repo.findLatestForAdAccount(ids.adAccountId);
      assert.ok(latest);
      assert.equal(latest.id, job2.id);

      await assert.rejects(
        () => repo.complete(randomUUID(), "success"),
        /CollectorJob not found/
      );
    } finally {
      await db.close();
    }
  }
);
