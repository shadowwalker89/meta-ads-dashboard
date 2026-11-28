import { test } from "node:test";
import assert from "node:assert/strict";
import Database, { type Database as SqliteDatabase } from "better-sqlite3";
import { runMigrations } from "../src/migrations/migrate.js";
import {
  SqliteAdAccountRepository,
  SqliteClientRepository,
  SqliteCollectorJobRepository,
  SqlitePackageRepository,
} from "../src/repositories/index.js";

const THRESHOLD = new Date("2026-08-20T12:00:00.000Z");
const OLD_STARTED_AT = "2026-08-20T11:00:00.000Z";
const INTERRUPTED_MESSAGE =
  "interrupted: the collector process ended before this job was completed";

async function harness() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);

  const packages = new SqlitePackageRepository(db);
  const clients = new SqliteClientRepository(db);
  const adAccounts = new SqliteAdAccountRepository(db);

  const pkg = await packages.create({
    name: "Test",
    description: "Test package",
    code: "test",
    collectionFrequency: 1,
    maxAdAccounts: null,
    maxCampaigns: null,
    retentionDays: null,
    defaultVisibleKpis: [],
    features: { charts: false, dataExport: false, advancedReporting: false },
    pricingDefaults: {},
    metricThresholds: {},
  });
  const client = await clients.create({
    name: "Test Client",
    businessType: "E-commerce",
    contactEmail: "test-client@example.com",
    packageId: pkg.id,
    isActive: true,
  });
  const account = await adAccounts.create({
    clientId: client.id,
    name: "Test Account",
    status: "connected",
    source: "playwright",
    metaAdAccountId: null,
  });

  return { db, repo: new SqliteCollectorJobRepository(db), adAccountId: account.id };
}

function setStartedAt(db: SqliteDatabase, id: string, startedAt: string): void {
  db.prepare("UPDATE collector_jobs SET started_at = ? WHERE id = ?").run(
    startedAt,
    id
  );
}

test("failStaleRunning fails only stale running jobs and returns the affected count", async () => {
  const { db, repo, adAccountId } = await harness();
  const beforeCall = Date.now();

  const oldRunning = await repo.start(adAccountId, "playwright");
  const olderRunning = await repo.start(adAccountId, "playwright");
  const boundaryRunning = await repo.start(adAccountId, "playwright");
  const recentRunning = await repo.start(adAccountId, "playwright");
  const oldSuccess = await repo.start(adAccountId, "playwright");
  const oldFailed = await repo.start(adAccountId, "playwright");

  setStartedAt(db, oldRunning.id, OLD_STARTED_AT);
  setStartedAt(db, olderRunning.id, "2026-08-20T09:00:00.000Z");
  setStartedAt(db, boundaryRunning.id, THRESHOLD.toISOString());
  setStartedAt(db, recentRunning.id, "2026-08-20T12:05:00.000Z");

  await repo.complete(oldSuccess.id, "success");
  await repo.complete(oldFailed.id, "failed", "earlier failure");
  setStartedAt(db, oldSuccess.id, OLD_STARTED_AT);
  setStartedAt(db, oldFailed.id, OLD_STARTED_AT);

  const successFinishedAt = (await repo.findById(oldSuccess.id))?.finishedAt;
  const failedFinishedAt = (await repo.findById(oldFailed.id))?.finishedAt;

  assert.equal(await repo.failStaleRunning(THRESHOLD, INTERRUPTED_MESSAGE), 2);

  for (const stale of [oldRunning, olderRunning]) {
    const updated = await repo.findById(stale.id);
    assert.ok(updated);
    assert.equal(updated.status, "failed");
    assert.equal(updated.errorMessage, INTERRUPTED_MESSAGE);
    assert.ok(updated.finishedAt instanceof Date);
    assert.ok(updated.finishedAt!.getTime() >= beforeCall);
  }

  for (const untouched of [boundaryRunning, recentRunning]) {
    const unchanged = await repo.findById(untouched.id);
    assert.ok(unchanged);
    assert.equal(unchanged.status, "running");
    assert.equal(unchanged.finishedAt, null);
    assert.equal(unchanged.errorMessage, null);
  }

  const success = await repo.findById(oldSuccess.id);
  assert.ok(success);
  assert.equal(success.status, "success");
  assert.equal(success.errorMessage, null);
  assert.equal(success.finishedAt?.getTime(), successFinishedAt?.getTime());

  const failed = await repo.findById(oldFailed.id);
  assert.ok(failed);
  assert.equal(failed.status, "failed");
  assert.equal(failed.errorMessage, "earlier failure");
  assert.equal(failed.finishedAt?.getTime(), failedFinishedAt?.getTime());

  assert.equal(await repo.failStaleRunning(THRESHOLD, INTERRUPTED_MESSAGE), 0);
  db.close();
});
