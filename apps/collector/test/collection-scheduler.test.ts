import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { openDatabase, runMigrations } from "@repo/database";
import {
  SqliteAdAccountRepository,
  SqliteCampaignRepository,
  SqliteClientRepository,
  SqliteCollectorJobRepository,
  SqliteInsightSnapshotRepository,
  SqliteMetaConnectionRepository,
  SqlitePackageEnforcement,
  SqlitePackageRepository,
  SqlitePricingRuleRepository,
} from "@repo/database";
import {
  applyPricingRule,
  selectApplicablePricingRule,
  type AdAccount,
  type Package,
} from "@repo/shared";
import { CollectionScheduler } from "../src/collection-scheduler.js";
import { CollectorOrchestrator } from "../src/collector-orchestrator.js";
import { MetricsParser } from "../src/metrics-parser.js";
import type { CollectorProvider } from "../src/collector-provider.js";
import type { RawCampaignMetrics } from "../src/raw-campaign-metrics.js";

const REF = new Date("2026-08-15T12:00:00.000Z");
const HOUR_MS = 60 * 60 * 1000;

/**
 * A fixed "last proven good" timestamp for fixtures that need a VERIFIED
 * connection. Fixed rather than `new Date()` so assertions are deterministic.
 * Its VALUE is irrelevant to eligibility — only its being non-null is — and it
 * is well before REF so it can never be confused with a fresh collection.
 */
const VERIFIED_AT = new Date("2026-08-01T00:00:00.000Z");

function iso(hoursAgo: number): string {
  return new Date(REF.getTime() - hoursAgo * HOUR_MS).toISOString();
}

class StubCollectorProvider implements CollectorProvider {
  calledFor: string[] = [];
  /** Rows returned on the next collect(). Reassignable per run. */
  rows: RawCampaignMetrics[];
  /**
   * When set, collect() throws this instead of returning rows. Models a broken
   * export so the orchestrator's failure path can be observed without
   * pretending the failure came from the scheduler.
   */
  error: Error | undefined;

  constructor(rows: RawCampaignMetrics[] = []) {
    this.rows = rows;
  }

  async collect(adAccount: AdAccount): Promise<RawCampaignMetrics[]> {
    this.calledFor.push(adAccount.id);
    if (this.error) throw this.error;
    return this.rows;
  }
}

function rawRow(
  scrapedLabel: string,
  overrides: Partial<RawCampaignMetrics> = {}
): RawCampaignMetrics {
  return {
    scrapedLabel,
    metaCampaignId: null,
    reportingFrom: null,
    reportingTo: null,
    impressions: "1,000",
    clicks: "200",
    linkClicks: "200",
    spend: "50.00",
    ctr: "5",
    cpc: "0.25",
    cpm: "50",
    reach: "800",
    frequency: "1.25",
    clicksAll: "300",
    uniqueClicks: "150",
    uniqueCtr: "4",
    landingPageViews: "120",
    outboundClicks: "100",
    outboundCtr: "3",
    leads: "10",
    messagesStarted: "2",
    messagesContacts: "1",
    results: "10",
    costPerResult: "5.00",
    postReactions: "40",
    postComments: "5",
    ...overrides,
  };
}

async function harness(rows: RawCampaignMetrics[] = []) {
  const db = openDatabase(":memory:");
  runMigrations(db);

  const clientRepository = new SqliteClientRepository(db);
  const adAccountRepository = new SqliteAdAccountRepository(db);
  const campaignRepository = new SqliteCampaignRepository(db);
  const packageRepository = new SqlitePackageRepository(db);
  const collectorJobRepository = new SqliteCollectorJobRepository(db);
  const insightSnapshotRepository = new SqliteInsightSnapshotRepository(db);
  const metaConnectionRepository = new SqliteMetaConnectionRepository(db);

  const provider = new StubCollectorProvider(rows);
  const orchestrator = new CollectorOrchestrator({
    clientRepository,
    adAccountRepository,
    campaignRepository,
    collectorJobRepository,
    insightSnapshotRepository,
    collectorProvider: provider,
    metricsParser: new MetricsParser(),
    packageEnforcement: new SqlitePackageEnforcement(db),
  });

  /**
   * The eligible baseline that `seedAdAccount` links to by default: a connection
   * that is CONNECTED + VERIFIED with Campaign Reporting RUNNING.
   *
   * Both conditions are required for eligibility, so this fixture must satisfy
   * both for the pre-existing frequency/due-ness tests to keep testing what they
   * always tested. A merely-linked, merely-intent connection is NOT eligible,
   * so leaving the connection at its freshly-created state (`unverified` /
   * `draft` / `lastVerifiedAt: null`) would have silently degraded every one of
   * those tests into "ineligible account is skipped" tests.
   *
   * Note `status` stays `"unverified"`. That value does NOT mean "unverified" —
   * it is the lifecycle enum's ordinary *active* value, and the only value that
   * means torn down is `"disconnected"`. Verification lives in
   * `provisioningState` + `lastVerifiedAt`.
   *
   * Tests that are ABOUT eligibility seed or mutate their own connections.
   */
  const defaultConnection = await metaConnectionRepository.create({
    name: "Default reporting connection",
    identityLabel: null,
    profileId: randomUUID(),
  });
  await metaConnectionRepository.updateProvisioningState(
    defaultConnection.id,
    "connected",
    VERIFIED_AT
  );
  await metaConnectionRepository.updateCampaignReporting(defaultConnection.id, true);
  defaultMetaConnectionId = defaultConnection.id;

  const scheduler = new CollectionScheduler({
    clientRepository,
    adAccountRepository,
    packageRepository,
    collectorJobRepository,
    metaConnectionRepository,
    orchestrator,
  });

  return {
    db,
    scheduler,
    provider,
    clientRepository,
    adAccountRepository,
    campaignRepository,
    packageRepository,
    collectorJobRepository,
    insightSnapshotRepository,
    metaConnectionRepository,
    defaultConnection,
  };
}

async function seedPackage(
  packageRepository: SqlitePackageRepository,
  overrides: Partial<Omit<Package, "id" | "createdAt">> = {}
) {
  return packageRepository.create({
    name: "Test Plan",
    description: "Test plan",
    code: "test",
    collectionFrequency: 1,
    maxAdAccounts: null,
    maxCampaigns: null,
    retentionDays: null,
    defaultVisibleKpis: [],
    features: { charts: false, dataExport: false, advancedReporting: false },
    pricingDefaults: {},
    metricThresholds: {},
    ...overrides,
  });
}

/**
 * The Meta Connection `seedAdAccount` links to unless a test says otherwise.
 * Reset by every `harness()` call, so the per-test in-memory databases stay
 * independent.
 */
let defaultMetaConnectionId: string | null = null;

async function seedClient(
  clientRepository: SqliteClientRepository,
  packageId: string,
  name: string
) {
  return clientRepository.create({
    name,
    businessType: "E-commerce",
    contactEmail: "client@example.com",
    packageId,
    isActive: true,
  });
}

/**
 * Seeds an ad account linked to an eligible connection by default, because an
 * unlinked account is now skipped before the due-check and could not exercise
 * any frequency behaviour. Pass `null` explicitly to model an unlinked account.
 */
async function seedAdAccount(
  adAccountRepository: SqliteAdAccountRepository,
  clientId: string,
  name: string,
  metaConnectionId: string | null = defaultMetaConnectionId
) {
  return adAccountRepository.create({
    clientId,
    name,
    status: "connected",
    source: "playwright",
    metaAdAccountId: null,
    metaConnectionId,
  });
}

function insertJob(
  db: ReturnType<typeof openDatabase>,
  adAccountId: string,
  startedAtIso: string,
  status: "success" | "failed" | "running" = "success"
) {
  db.prepare(
    `INSERT INTO collector_jobs (id, ad_account_id, source, status, started_at, finished_at)
     VALUES (?, ?, 'playwright', ?, ?, ?)`
  ).run(randomUUID(), adAccountId, status, startedAtIso, startedAtIso);
}

// --- Test 1: no previous job → due -------------------------------------

test("scheduler: an account with no previous job is due", async () => {
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  const due = await h.scheduler.findDueAdAccounts(REF);
  assert.equal(due.length, 1);
  assert.equal(due[0].adAccount.id, account.id);
  assert.equal(due[0].lastRunAt, null);

  h.db.close();
});

// --- Test 2: previous job older than interval → due --------------------

test("scheduler: a job older than the interval is due", async () => {
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");
  insertJob(h.db, account.id, iso(25)); // 25h ago > 24h interval

  const due = await h.scheduler.findDueAdAccounts(REF);
  assert.equal(due.length, 1);
  assert.equal(due[0].adAccount.id, account.id);
  assert.equal(due[0].collectionFrequency, 1);

  h.db.close();
});

// --- Test 3: previous job exactly at interval → due --------------------

test("scheduler: a job exactly at the interval boundary is due", async () => {
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");
  insertJob(h.db, account.id, iso(24)); // exactly 24h

  const due = await h.scheduler.findDueAdAccounts(REF);
  assert.equal(due.length, 1);

  h.db.close();
});

// --- Test 4: previous job newer than interval → not due ----------------

test("scheduler: a job newer than the interval is not due", async () => {
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");
  insertJob(h.db, account.id, iso(23)); // 23h ago < 24h interval

  const due = await h.scheduler.findDueAdAccounts(REF);
  assert.equal(due.length, 0);

  h.db.close();
});

// --- Test 5: different package frequencies → different intervals --------

test("scheduler: different package frequencies produce different due intervals", async () => {
  const h = await harness();
  const dailyPkg = await seedPackage(h.packageRepository, {
    name: "Daily",
    code: "daily",
    collectionFrequency: 1,
  });
  const twoHourPkg = await seedPackage(h.packageRepository, {
    name: "TwoHour",
    code: "twohour",
    collectionFrequency: 12,
  });

  const clientDaily = await seedClient(h.clientRepository, dailyPkg.id, "Client Daily");
  const clientFast = await seedClient(h.clientRepository, twoHourPkg.id, "Client Fast");

  const accountDaily = await seedAdAccount(h.adAccountRepository, clientDaily.id, "Daily Acct");
  const accountFast = await seedAdAccount(h.adAccountRepository, clientFast.id, "Fast Acct");

  // Both ran 2 hours ago. At 2h the freq-12 account (interval 2h) is
  // due; the freq-1 account (interval 24h) is not.
  insertJob(h.db, accountDaily.id, iso(2));
  insertJob(h.db, accountFast.id, iso(2));

  const due = await h.scheduler.findDueAdAccounts(REF);
  assert.equal(due.length, 1);
  assert.equal(due[0].adAccount.id, accountFast.id);
  assert.equal(due[0].collectionFrequency, 12);

  h.db.close();
});

// --- Test 6: multiple ad accounts evaluated independently --------------

test("scheduler: multiple ad accounts are evaluated independently", async () => {
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const dueAccount = await seedAdAccount(h.adAccountRepository, client.id, "Due");
  const freshAccount = await seedAdAccount(h.adAccountRepository, client.id, "Fresh");

  insertJob(h.db, dueAccount.id, iso(25)); // due
  insertJob(h.db, freshAccount.id, iso(1)); // not due

  const due = await h.scheduler.findDueAdAccounts(REF);
  assert.equal(due.length, 1);
  assert.equal(due[0].adAccount.id, dueAccount.id);

  h.db.close();
});

// --- Test 7: missing/invalid frequency falls back safely ---------------

test("scheduler: missing or invalid frequency falls back to 1/day", async () => {
  const h = await harness();

  // Invalid stored frequency (0) bypassing repo validation, as corrupt
  // or legacy data might carry it.
  h.db
    .prepare(
      `INSERT INTO packages (id, name, description, collection_frequency, created_at)
       VALUES (?, ?, ?, 0, ?)`
    )
    .run("invalid-freq-pkg", "Broken Plan", "frequency 0", REF.toISOString());
  const clientInvalid = await seedClient(h.clientRepository, "invalid-freq-pkg", "Client Invalid");
  const accountInvalidFresh = await seedAdAccount(h.adAccountRepository, clientInvalid.id, "Invalid Fresh");

  // Dangling package reference (package deleted but client kept).
  const validPkg = await seedPackage(h.packageRepository, { name: "Gone", code: "gone" });
  const clientDangling = await seedClient(h.clientRepository, validPkg.id, "Client Dangling");
  const accountDanglingFresh = await seedAdAccount(h.adAccountRepository, clientDangling.id, "Dangling Fresh");
  h.db.pragma("foreign_keys = OFF");
  h.db.prepare("DELETE FROM packages WHERE id = ?").run(validPkg.id);
  h.db.pragma("foreign_keys = ON");

  // Default is 1/day → not due at 23h, due at exactly 24h.
  insertJob(h.db, accountInvalidFresh.id, iso(23));
  insertJob(h.db, accountDanglingFresh.id, iso(23));
  assert.equal((await h.scheduler.findDueAdAccounts(REF)).length, 0);

  // A second set of accounts whose only job is exactly at the 24h
  // boundary → both fallbacks judge them due.
  const accountInvalidDue = await seedAdAccount(h.adAccountRepository, clientInvalid.id, "Invalid Due");
  const accountDanglingDue = await seedAdAccount(h.adAccountRepository, clientDangling.id, "Dangling Due");
  insertJob(h.db, accountInvalidDue.id, iso(24));
  insertJob(h.db, accountDanglingDue.id, iso(24));
  const due = await h.scheduler.findDueAdAccounts(REF);
  assert.equal(due.length, 2);
  for (const entry of due) {
    assert.equal(entry.collectionFrequency, 1);
  }

  h.db.close();
});

// --- Test 8: collection invoked only for due accounts ------------------

test("scheduler: invokes collection only for due accounts", async () => {
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const dueAccount = await seedAdAccount(h.adAccountRepository, client.id, "Due");
  const freshAccount = await seedAdAccount(h.adAccountRepository, client.id, "Fresh");

  insertJob(h.db, freshAccount.id, iso(1)); // not due

  const result = await h.scheduler.runDueCollections(REF);
  assert.equal(result.evaluated, 2);
  assert.equal(result.collected, 1);
  assert.equal(result.skipped, 1);

  assert.deepEqual(h.provider.calledFor, [dueAccount.id]);

  // Due account now has exactly one (new) job; fresh account still has
  // only its original job.
  const dueLatest = await h.collectorJobRepository.findLatestForAdAccount(dueAccount.id);
  assert.ok(dueLatest);
  assert.equal(dueLatest.status, "success");

  const freshJobs = h.db
    .prepare("SELECT COUNT(*) AS n FROM collector_jobs WHERE ad_account_id = ?")
    .get(freshAccount.id) as { n: number };
  assert.equal(freshJobs.n, 1);

  h.db.close();
});

// --- Test 9: no collection for accounts that are not due ---------------

test("scheduler: does not invoke collection for accounts that are not due", async () => {
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");
  insertJob(h.db, account.id, iso(1)); // not due

  const result = await h.scheduler.runDueCollections(REF);
  assert.equal(result.evaluated, 1);
  assert.equal(result.collected, 0);
  assert.equal(result.skipped, 1);
  assert.deepEqual(h.provider.calledFor, []);

  const latest = await h.collectorJobRepository.findLatestForAdAccount(account.id);
  assert.equal(latest?.status, "success");
  assert.equal(latest?.startedAt.getTime(), new Date(iso(1)).getTime());

  h.db.close();
});

// --- Test 10: campaign-limit enforcement still works -------------------

test("scheduler: package campaign-limit enforcement still applies during collection", async () => {
  const h = await harness([rawRow("New Campaign")]);
  const pkg = await seedPackage(h.packageRepository, { maxCampaigns: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  // One existing campaign fills the client's single campaign slot.
  await h.campaignRepository.create({
    adAccountId: account.id,
    name: "Existing",
    objective: "unknown",
    status: "unknown",
    scrapedLabel: "Existing",
    metaCampaignId: null,
  });

  // Account is due (no job). Collection runs, but discovering the new
  // campaign hits the package limit → job is marked failed.
  const result = await h.scheduler.runDueCollections(REF);
  assert.equal(result.collected, 1);

  const latest = await h.collectorJobRepository.findLatestForAdAccount(account.id);
  assert.ok(latest);
  assert.equal(latest.status, "failed");
  assert.match(latest.errorMessage ?? "", /maximum number of campaigns \(1\)/);

  const campaigns = await h.campaignRepository.findByAdAccount(account.id);
  assert.equal(campaigns.length, 1);
  assert.equal(campaigns[0].name, "Existing");

  h.db.close();
});

// --- Test 11: scheduler does not modify raw InsightSnapshot values -----

test("scheduler: collected raw InsightSnapshot values are preserved", async () => {
  const h = await harness([rawRow("Summer Sale")]);
  const pkg = await seedPackage(h.packageRepository);
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  await h.scheduler.runDueCollections(REF);

  const campaigns = await h.campaignRepository.findByAdAccount(account.id);
  assert.equal(campaigns.length, 1);
  const snapshot = await h.insightSnapshotRepository.findLatestForCampaign(campaigns[0].id);
  assert.ok(snapshot);

  // Exact parser output — the scheduler never touched these values.
  assert.equal(snapshot.impressions, 1000);
  assert.equal(snapshot.clicks, 200);
  assert.equal(snapshot.linkClicks, 200);
  assert.equal(snapshot.spend, 50);
  assert.equal(snapshot.ctr, 5);
  assert.equal(snapshot.cpc, 0.25);
  assert.equal(snapshot.cpm, 50);
  assert.equal(snapshot.reach, 800);
  assert.equal(snapshot.costPerResult, 5);
  assert.equal(snapshot.rawPayload?.scrapedLabel, "Summer Sale");

  // Boundary fields are carried through rawPayload (groundwork for a
  // future migration) and the reporting-window fields are now persisted
  // as nullable InsightSnapshot columns — null here, never derived.
  assert.equal(snapshot.rawPayload?.reportingFrom, null);
  assert.equal(snapshot.rawPayload?.reportingTo, null);
  assert.equal(snapshot.rawPayload?.metaCampaignId, null);
  assert.equal(snapshot.reportingFrom, null);
  assert.equal(snapshot.reportingTo, null);
  assert.equal("reportingFrom" in snapshot, true);
  assert.equal("reportingTo" in snapshot, true);

  h.db.close();
});

// --- Test 12: pricing behavior remains unchanged -----------------------

test("scheduler: pricing rules and calculation remain unchanged", async () => {
  const h = await harness([rawRow("Summer Sale")]);
  const pkg = await seedPackage(h.packageRepository);
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  const pricing = new SqlitePricingRuleRepository(h.db);
  const rule = await pricing.create({
    clientId: client.id,
    metric: "cpc",
    percentageMarkup: null,
    fixedMarkup: 0.1,
    minimumCustomerValue: null,
    effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
  });

  await h.scheduler.runDueCollections(REF);

  // Scheduler created no extra rules and raw values are untouched.
  const rules = await pricing.findByClient(client.id);
  assert.equal(rules.length, 1);

  const campaigns = await h.campaignRepository.findByAdAccount(account.id);
  const snapshot = await h.insightSnapshotRepository.findLatestForCampaign(campaigns[0].id);
  assert.ok(snapshot);
  assert.equal(snapshot.cpc, 0.25);

  // The existing pricing calculation still yields the same customer
  // value for the raw value, unchanged by the scheduler run.
  const applicable = selectApplicablePricingRule(rules, client.id, "cpc", REF);
  assert.equal(applicable?.id, rule.id);
  assert.equal(applyPricingRule(applicable, snapshot.cpc), 0.35);

  h.db.close();
});

// --- Reporting-window persistence (Phase 2H) ----------------------------

test("reporting window: confirmed YYYY-MM-DD bounds survive collector → SQLite → domain", async () => {
  const h = await harness([
    rawRow("Iraq Lead Campaign", {
      reportingFrom: "2025-11-28",
      reportingTo: "2026-08-18",
    }),
  ]);
  const pkg = await seedPackage(h.packageRepository);
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  await h.scheduler.runDueCollections(REF);

  const campaigns = await h.campaignRepository.findByAdAccount(account.id);
  const snapshot = await h.insightSnapshotRepository.findLatestForCampaign(campaigns[0].id);
  assert.ok(snapshot);
  assert.equal(snapshot.reportingFrom?.toISOString(), "2025-11-28T00:00:00.000Z");
  assert.equal(snapshot.reportingTo?.toISOString(), "2026-08-18T00:00:00.000Z");

  // Critical invariant: capturedAt is the capture instant, never equal
  // to either reporting bound, and never a substitute for them.
  assert.notEqual(snapshot.capturedAt.toISOString(), snapshot.reportingFrom?.toISOString());
  assert.notEqual(snapshot.capturedAt.toISOString(), snapshot.reportingTo?.toISOString());
  assert.equal(snapshot.reportingFrom?.getTime() < snapshot.capturedAt.getTime(), true);

  h.db.close();
});

test("reporting window: missing bounds persist as NULL, never derived from capturedAt", async () => {
  const h = await harness([rawRow("No Bounds")]);
  const pkg = await seedPackage(h.packageRepository);
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  await h.scheduler.runDueCollections(REF);

  const campaigns = await h.campaignRepository.findByAdAccount(account.id);
  const snapshot = await h.insightSnapshotRepository.findLatestForCampaign(campaigns[0].id);
  assert.ok(snapshot);
  assert.equal(snapshot.reportingFrom, null);
  assert.equal(snapshot.reportingTo, null);
  assert.ok(snapshot.capturedAt instanceof Date, "capturedAt is still recorded");

  h.db.close();
});

test("reporting window: a partial bound is stored as-is, the missing side stays NULL", async () => {
  const h = await harness([
    rawRow("Partial Bounds", { reportingFrom: "2026-08-01", reportingTo: null }),
  ]);
  const pkg = await seedPackage(h.packageRepository);
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  await h.scheduler.runDueCollections(REF);

  const campaigns = await h.campaignRepository.findByAdAccount(account.id);
  const snapshot = await h.insightSnapshotRepository.findLatestForCampaign(campaigns[0].id);
  assert.ok(snapshot);
  assert.equal(snapshot.reportingFrom?.toISOString(), "2026-08-01T00:00:00.000Z");
  assert.equal(snapshot.reportingTo, null);

  h.db.close();
});

test("reporting window: a non-YYYY-MM-DD value fails the job loudly, never guessed", async () => {
  const h = await harness([
    rawRow("Bad Window", { reportingFrom: "2026/08/18", reportingTo: "2026-08-18" }),
  ]);
  const pkg = await seedPackage(h.packageRepository);
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  await h.scheduler.runDueCollections(REF);

  const latest = await h.collectorJobRepository.findLatestForAdAccount(account.id);
  assert.ok(latest);
  assert.equal(latest.status, "failed");
  assert.match(latest.errorMessage ?? "", /Invalid reporting date/);
  assert.match(latest.errorMessage ?? "", /2026\/08\/18/);

  h.db.close();
});
// ---------------------------------------------------------------------------
// Campaign Reporting eligibility gate
//
// Reporting is an OPERATOR SWITCH, not a failure condition. A stopped
// connection must be skipped silently: no provider call, no CollectorJob row,
// no browser context, and no mutation of the MetaConnection itself.
// ---------------------------------------------------------------------------

test("scheduler: reporting Stopped means the account is never due", async () => {
  const h = await harness();
  await h.metaConnectionRepository.updateCampaignReporting(h.defaultConnection.id, false);

  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  // No previous job, so frequency would otherwise make this due immediately.
  const due = await h.scheduler.findDueAdAccounts(REF);
  assert.equal(due.length, 0, "a stopped connection produces no due accounts");
  h.db.close();
});

test("scheduler: reporting Stopped never calls the collector and never creates a CollectorJob", async () => {
  const h = await harness();
  await h.metaConnectionRepository.updateCampaignReporting(h.defaultConnection.id, false);

  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  const result = await h.scheduler.runDueCollections(REF);

  assert.equal(result.evaluated, 1, "the account is still evaluated");
  assert.equal(result.collected, 0, "but nothing is collected");
  assert.equal(result.skipped, 1);
  assert.deepEqual(h.provider.calledFor, [], "the provider must never be reached");

  // Not even a `failed` job: a deliberate stop is not a fault to report.
  const jobs = h.db
    .prepare("SELECT COUNT(*) AS n FROM collector_jobs")
    .get() as { n: number };
  assert.equal(jobs.n, 0, "no CollectorJob row may be created for a stopped connection");
  assert.equal(await h.collectorJobRepository.findLatestForAdAccount(account.id), null);
  h.db.close();
});

test("scheduler: reporting Running leaves the existing due-check behaviour untouched", async () => {
  const h = await harness();
  // defaultConnection is already Running.
  assert.equal(h.defaultConnection.campaignReportingEnabled, false, "created Stopped");
  assert.equal(
    (await h.metaConnectionRepository.findById(h.defaultConnection.id))?.campaignReportingEnabled,
    true,
    "and started explicitly by the harness"
  );

  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const dueAccount = await seedAdAccount(h.adAccountRepository, client.id, "Due");
  const freshAccount = await seedAdAccount(h.adAccountRepository, client.id, "Fresh");
  insertJob(h.db, freshAccount.id, iso(1)); // not due

  const result = await h.scheduler.runDueCollections(REF);
  assert.equal(result.evaluated, 2);
  assert.equal(result.collected, 1);
  assert.equal(result.skipped, 1);
  assert.deepEqual(h.provider.calledFor, [dueAccount.id]);
  h.db.close();
});

test("scheduler: stopping then starting reporting restores collection without a restart", async () => {
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  await h.metaConnectionRepository.updateCampaignReporting(h.defaultConnection.id, false);
  assert.equal((await h.scheduler.runDueCollections(REF)).collected, 0);

  await h.metaConnectionRepository.updateCampaignReporting(h.defaultConnection.id, true);
  assert.equal((await h.scheduler.runDueCollections(REF)).collected, 1, "Start takes effect on the next run");
  h.db.close();
});

test("scheduler: an ad account with no Meta connection is skipped safely", async () => {
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Unlinked", null);

  assert.equal(account.metaConnectionId, null);

  const result = await h.scheduler.runDueCollections(REF);
  assert.equal(result.evaluated, 1);
  assert.equal(result.collected, 0);
  assert.equal(result.skipped, 1);
  assert.deepEqual(h.provider.calledFor, [], "an unlinked account must not reach the provider");

  const jobs = h.db.prepare("SELECT COUNT(*) AS n FROM collector_jobs").get() as { n: number };
  assert.equal(jobs.n, 0, "no job, and no cross-connection profile fallback");
  h.db.close();
});

test("scheduler: a connection that cannot be resolved is treated as ineligible", async () => {
  // Fail-closed on an unresolvable connection. Normally the FK makes this
  // unreachable — `ad_accounts.meta_connection_id` REFERENCES meta_connections(id),
  // asserted below — so the stub stands in for a row that vanished or was
  // created before the link existed. The gate must skip rather than collect
  // against a connection it cannot read.
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  await seedAdAccount(h.adAccountRepository, client.id, "Unresolvable");

  // The schema prevents the dangling reference in the first place.
  const accountId = (
    h.db.prepare("SELECT id FROM ad_accounts WHERE name = ?").get("Unresolvable") as {
      id: string;
    }
  ).id;
  assert.throws(
    () =>
      h.db
        .prepare("UPDATE ad_accounts SET meta_connection_id = ? WHERE id = ?")
        .run("00000000-0000-4000-8000-00000000dead", accountId),
    /FOREIGN KEY/,
    "the FK guarantees the reference cannot dangle"
  );

  // Now force the unresolvable path with a stub that resolves nothing.
  const scheduler = new CollectionScheduler({
    clientRepository: h.clientRepository,
    adAccountRepository: h.adAccountRepository,
    packageRepository: h.packageRepository,
    collectorJobRepository: h.collectorJobRepository,
    metaConnectionRepository: {
      findById: async () => null,
      listAll: async () => [],
      findAdAccounts: async () => [],
      create: async () => {
        throw new Error("not used");
      },
      updateMetadata: async () => {
        throw new Error("not used");
      },
      updateStatus: async () => {
        throw new Error("not used");
      },
      updateCampaignReporting: async () => {
        throw new Error("the scheduler must never write to a connection");
      },
      updateProvisioningState: async () => {
        throw new Error("not used");
      },
      // Browser intent is unwired at the data gate: the scheduler neither reads
      // nor writes it. Stubbed to throw so that any future attempt to consume it
      // from the scheduler fails loudly here instead of passing silently.
      findByProfileId: async () => {
        throw new Error("the scheduler must never look up connections by profile");
      },
      beginBrowserOpen: async () => {
        throw new Error("the scheduler must never write browser intent");
      },
      beginBrowserStop: async () => {
        throw new Error("the scheduler must never write browser intent");
      },
      abortBrowserOpen: async () => {
        throw new Error("the scheduler must never write browser intent");
      },
    },
    orchestrator: {
      collectForAdAccount: async () => {
        throw new Error("must never collect");
      },
    } as unknown as CollectorOrchestrator,
  });

  assert.equal((await scheduler.runDueCollections(REF)).collected, 0);
  assert.equal((await scheduler.runDueCollections(REF)).skipped, 1);
  h.db.close();
});

test("scheduler: one stopped connection does not affect another running connection", async () => {
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");

  // Both connections are READY, so the ONLY difference between them is the
  // Campaign Reporting intent. That isolates what this test is about; a
  // readiness difference here would confound it.
  const runningConnection = await h.metaConnectionRepository.create({
    name: "Running", identityLabel: null, profileId: randomUUID(),
  });
  await h.metaConnectionRepository.updateProvisioningState(
    runningConnection.id, "connected", VERIFIED_AT
  );
  await h.metaConnectionRepository.updateCampaignReporting(runningConnection.id, true);
  const stoppedConnection = await h.metaConnectionRepository.create({
    name: "Stopped", identityLabel: null, profileId: randomUUID(),
  });
  await h.metaConnectionRepository.updateProvisioningState(
    stoppedConnection.id, "connected", VERIFIED_AT
  );

  const runningAccount = await seedAdAccount(
    h.adAccountRepository, client.id, "Running account", runningConnection.id
  );
  const stoppedAccount = await seedAdAccount(
    h.adAccountRepository, client.id, "Stopped account", stoppedConnection.id
  );

  const result = await h.scheduler.runDueCollections(REF);
  assert.equal(result.evaluated, 2);
  assert.equal(result.collected, 1);
  assert.equal(result.skipped, 1);
  assert.deepEqual(h.provider.calledFor, [runningAccount.id], "only the running connection is collected");
  assert.ok(!h.provider.calledFor.includes(stoppedAccount.id));
  h.db.close();
});

test("scheduler: the eligibility gate never mutates MetaConnection state", async () => {
  const h = await harness();
  const verifiedAt = new Date("2026-07-08T09:10:11.000Z");
  await h.metaConnectionRepository.updateProvisioningState(h.defaultConnection.id, "connected", verifiedAt);
  await h.metaConnectionRepository.updateStatus(h.defaultConnection.id, "disconnected");
  // Stop reporting so the gate actually rejects the account below.
  await h.metaConnectionRepository.updateCampaignReporting(h.defaultConnection.id, false);

  // Read the full row before and after a skipped run.
  const read = () =>
    h.metaConnectionRepository.findById(h.defaultConnection.id).then((c) => ({
      status: c?.status,
      provisioningState: c?.provisioningState,
      lastVerifiedAt: c?.lastVerifiedAt?.toISOString() ?? null,
      campaignReportingEnabled: c?.campaignReportingEnabled,
    }));
  const before = await read();

  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  // Stopped (the default after create), so the run skips and exercises the gate.
  assert.equal(before.campaignReportingEnabled, false);
  assert.equal((await h.scheduler.runDueCollections(REF)).collected, 0);

  assert.deepEqual(await read(), before, "a skipped run must not write to the connection");

  // Starting reporting must likewise leave health and verification alone.
  await h.metaConnectionRepository.updateCampaignReporting(h.defaultConnection.id, true);
  const afterStart = await read();
  assert.equal(afterStart.campaignReportingEnabled, true);
  assert.equal(afterStart.status, before.status, "status unchanged by Start");
  assert.equal(afterStart.provisioningState, before.provisioningState, "provisioning unchanged by Start");
  assert.equal(afterStart.lastVerifiedAt, before.lastVerifiedAt, "lastVerifiedAt unchanged by Start");
  h.db.close();
});

// ---------------------------------------------------------------------------
// Connection readiness
//
// Eligibility requires BOTH Campaign Reporting intent AND connection
// readiness. Readiness is the pre-existing derived verification condition,
// shared with the Dashboard through isMetaConnectionReady() so the two can
// never disagree about what "verified" means.
//
// These tests pin the fail-CLOSED direction: reporting Running is necessary but
// not sufficient. Nothing downstream re-checks readiness — the provider receives
// only an AdAccount and never sees a MetaConnection — so if the gate allowed a
// not-ready connection through, a browser would be opened and Meta contacted on
// every due cycle.
// ---------------------------------------------------------------------------

/** Asserts an account was evaluated but completely untouched. */
function assertInert(h: { db: ReturnType<typeof openDatabase>; provider: StubCollectorProvider }, adAccountId: string) {
  assert.deepEqual(h.provider.calledFor, [], "the provider must never be reached");
  const jobs = h.db
    .prepare("SELECT COUNT(*) AS n FROM collector_jobs WHERE ad_account_id = ?")
    .get(adAccountId) as { n: number };
  assert.equal(jobs.n, 0, "no CollectorJob row may be created");
}

// --- Test A: disconnected + reporting Running -> NO collection -------------

test("scheduler: disconnected + reporting Running is ineligible, and intent survives", async () => {
  // The intent is deliberately left Running — Disconnect must never rewrite it.
  // Readiness is what blocks collection here.
  const h = await harness();
  await h.metaConnectionRepository.updateStatus(h.defaultConnection.id, "disconnected");

  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  const result = await h.scheduler.runDueCollections(REF);
  assert.equal(result.evaluated, 1, "still evaluated");
  assert.equal(result.collected, 0, "but never collected");
  assert.equal(result.skipped, 1);
  assertInert(h, account.id);

  const connection = await h.metaConnectionRepository.findById(h.defaultConnection.id);
  assert.equal(connection?.status, "disconnected");
  assert.equal(
    connection?.campaignReportingEnabled,
    true,
    "disconnect must not stop reporting — intent is stored, readiness is evaluated"
  );
  h.db.close();
});

// --- Test B: awaiting human login + reporting Running -> NO collection -----

test("scheduler: awaiting_human_login + reporting Running is ineligible", async () => {
  const h = await harness();
  await h.metaConnectionRepository.updateProvisioningState(
    h.defaultConnection.id, "awaiting_human_login"
  );

  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  const result = await h.scheduler.runDueCollections(REF);
  assert.equal(result.collected, 0);
  assert.equal(result.skipped, 1);
  assertInert(h, account.id);
  h.db.close();
});

// --- Test C: provisioning connected but never verified -> NO collection ----

test("scheduler: provisioningState connected with a null lastVerifiedAt is ineligible", async () => {
  // Isolates the third clause: everything else looks ready, so only the missing
  // verification timestamp can be the reason this is skipped.
  const h = await harness();
  h.db
    .prepare("UPDATE meta_connections SET last_verified_at = NULL WHERE id = ?")
    .run(h.defaultConnection.id);

  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  const connection = await h.metaConnectionRepository.findById(h.defaultConnection.id);
  assert.equal(connection?.provisioningState, "connected");
  assert.equal(connection?.lastVerifiedAt, null, "only the timestamp is missing");

  const result = await h.scheduler.runDueCollections(REF);
  assert.equal(result.collected, 0);
  assertInert(h, account.id);
  h.db.close();
});

// --- Test D: connected + verified + reporting Running -> YES ---------------

test("scheduler: connected + verified + reporting Running collects when due", async () => {
  const h = await harness([rawRow("Ready Campaign")]);
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  const connection = await h.metaConnectionRepository.findById(h.defaultConnection.id);
  assert.notEqual(connection?.status, "disconnected");
  assert.equal(connection?.provisioningState, "connected");
  assert.ok(connection?.lastVerifiedAt, "verified");
  assert.equal(connection?.campaignReportingEnabled, true);

  const result = await h.scheduler.runDueCollections(REF);
  assert.equal(result.collected, 1, "the readiness gate must not over-block");
  assert.deepEqual(h.provider.calledFor, [account.id], "the provider is called exactly once");

  const latest = await h.collectorJobRepository.findLatestForAdAccount(account.id);
  assert.equal(latest?.status, "success", "the existing collection path is intact");
  const campaigns = await h.campaignRepository.findByAdAccount(account.id);
  assert.deepEqual(campaigns.map((c) => c.name), ["Ready Campaign"]);
  h.db.close();
});

// --- Test E: connected + verified + reporting Stopped -> NO collection -----

test("scheduler: connected + verified + reporting Stopped is ineligible", async () => {
  const h = await harness();
  await h.metaConnectionRepository.updateCampaignReporting(h.defaultConnection.id, false);

  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  const result = await h.scheduler.runDueCollections(REF);
  assert.equal(result.collected, 0);
  assert.equal(result.skipped, 1);
  assertInert(h, account.id);
  h.db.close();
});

// --- Test F: reconnect restores eligibility without touching intent --------

test("scheduler: reconnecting restores eligibility without changing reporting state", async () => {
  // Proves intent is persistent stored state while readiness is evaluated per
  // run: the operator never has to press Start again after a reconnect.
  const h = await harness([rawRow("After Reconnect")]);
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  await h.metaConnectionRepository.updateStatus(h.defaultConnection.id, "disconnected");
  assert.equal((await h.scheduler.runDueCollections(REF)).collected, 0, "blocked while disconnected");

  // Bring the connection back WITHOUT touching campaignReportingEnabled.
  h.db
    .prepare("UPDATE meta_connections SET status = 'unverified' WHERE id = ?")
    .run(h.defaultConnection.id);
  const reconnected = await h.metaConnectionRepository.findById(h.defaultConnection.id);
  assert.equal(
    reconnected?.campaignReportingEnabled,
    true,
    "the operator's Start intent is still stored and was never rewritten"
  );

  assert.equal(
    (await h.scheduler.runDueCollections(REF)).collected,
    1,
    "eligible again on the next due evaluation, with no new Start"
  );
  assert.deepEqual(h.provider.calledFor, [account.id]);
  h.db.close();
});

// ---------------------------------------------------------------------------
// Campaign identity: the Meta campaign id is the identity, the name is display
// ---------------------------------------------------------------------------

test("campaign identity: a Meta campaign id reuses the row across a rename", async () => {
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Identity Client");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  const META_ID = "1200123456789012";

  // Run 1: the campaign is discovered under its original name.
  // NOTE: the orchestrator stamps jobs with the REAL clock, so the second run is
  // scheduled relative to real time. Using REF here would make run 2 permanently
  // "not due" (lastRunAt would be months in the future) and every assertion below
  // would pass vacuously without a second collection ever happening.
  const t0 = new Date();
  h.provider.rows = [rawRow("Spring Sale", { metaCampaignId: META_ID })];
  const firstRun = await h.scheduler.runDueCollections(t0);
  assert.equal(firstRun.collected, 1, "run 1 actually collected");
  assert.equal((await h.campaignRepository.findByAdAccount(account.id)).length, 1);

  // Run 2: Meta reports the SAME campaign under a NEW name.
  h.provider.rows = [rawRow("Autumn Sale", { metaCampaignId: META_ID })];
  const secondRun = await h.scheduler.runDueCollections(
    new Date(t0.getTime() + 26 * HOUR_MS)
  );
  assert.equal(secondRun.collected, 1, "run 2 actually collected — not vacuously skipped");

  const all = await h.campaignRepository.findByAdAccount(account.id);
  assert.equal(
    all.length,
    1,
    "a rename must NOT fork a second Campaign row — the Meta id is the identity"
  );
  assert.equal(all[0].metaCampaignId, META_ID);
  assert.equal(
    all[0].scrapedLabel,
    "Spring Sale",
    "the discovered row keeps the name it was first recorded with; history is not rewritten"
  );

  h.db.close();
});

test("campaign identity: two campaigns renamed into the same name stay distinct", async () => {
  // The inverse case, and the one that proves identity is not the label: two
  // different Meta campaigns an operator renamed to the same text must not
  // collapse into one row.
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Collision Client");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  h.provider.rows = [
    rawRow("Weekly Promo", { metaCampaignId: "1110001110001110" }),
    rawRow("Weekly Promo", { metaCampaignId: "2220002220002220" }),
  ];
  const run = await h.scheduler.runDueCollections(new Date());
  assert.equal(run.collected, 1, "the account really was collected");

  const all = await h.campaignRepository.findByAdAccount(account.id);
  assert.equal(all.length, 2, "distinct Meta ids are distinct campaigns");
  assert.deepEqual(
    all.map((c) => c.metaCampaignId).sort(),
    ["1110001110001110", "2220002220002220"]
  );

  h.db.close();
});

test("campaign identity: an export with no Meta id still falls back to the scraped label", async () => {
  // Accounts that do not export "Campaign ID" keep the previous behaviour, so
  // this change cannot orphan them.
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Legacy Client");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  const t0 = new Date();
  h.provider.rows = [rawRow("Legacy Campaign", { metaCampaignId: null })];
  assert.equal((await h.scheduler.runDueCollections(t0)).collected, 1);
  h.provider.rows = [rawRow("Legacy Campaign", { metaCampaignId: null })];
  const second = await h.scheduler.runDueCollections(
    new Date(t0.getTime() + 26 * HOUR_MS)
  );
  assert.equal(second.collected, 1, "run 2 actually collected");

  const all = await h.campaignRepository.findByAdAccount(account.id);
  assert.equal(all.length, 1, "the label lookup still reuses the row");
  assert.equal(all[0].metaCampaignId, null, "and no id is invented for it");

  h.db.close();
});

test("campaign identity: a scrape failure marks the job FAILED, and \"No data\" marks it SUCCESS", async () => {
  // The P0 distinction, asserted through the real orchestrator + real SQLite
  // CollectorJob repository rather than by inspecting a return value.
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Failure Semantics Client");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  // Automation failure: the provider throws.
  const t0 = new Date();
  h.provider.error = new Error("Campaign export unavailable (export_control_unavailable): nope");
  assert.equal((await h.scheduler.runDueCollections(t0)).collected, 1);

  const jobRows = () =>
    h.db
      .prepare(
        "SELECT status, error_message FROM collector_jobs WHERE ad_account_id = ? ORDER BY rowid ASC"
      )
      .all(account.id) as { status: string; error_message: string | null }[];

  assert.equal(jobRows()[0].status, "failed", "a broken export is a failed job");
  assert.match(jobRows()[0].error_message ?? "", /export_control_unavailable/);
  assert.deepEqual(
    await h.campaignRepository.findByAdAccount(account.id),
    [],
    "a failed export stores no campaigns and therefore no snapshots"
  );

  // Genuinely empty: no rows at all, no throw.
  h.provider.error = undefined;
  h.provider.rows = [];
  const second = await h.scheduler.runDueCollections(
    new Date(t0.getTime() + 26 * HOUR_MS)
  );
  assert.equal(second.collected, 1, "run 2 actually collected");

  const all = jobRows();
  assert.equal(all.length, 2, "both runs recorded a job");
  assert.equal(
    all[all.length - 1].status,
    "success",
    "\"No data available.\" must stay a successful collection"
  );

  h.db.close();
});

// ---------------------------------------------------------------------------
// Diagnosable skips (diagnosis ONLY — the eligibility gate above is unchanged)
// ---------------------------------------------------------------------------

function captureConsole() {
  const logs: string[] = [];
  const warnings: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  return {
    logs,
    warnings,
    restore() {
      console.log = originalLog;
      console.warn = originalWarn;
    },
  };
}

test("scheduler: skippedReasons counts every reason and warns only for Running-but-not-ready", async () => {
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client With A Long Name");

  // (1) Eligible + due, and (2) eligible but not yet due.
  await seedAdAccount(h.adAccountRepository, client.id, "Due account");
  const notDue = await seedAdAccount(h.adAccountRepository, client.id, "Not due account");
  insertJob(h.db, notDue.id, iso(1));

  // (3) Reporting Stopped: quiet, intentional.
  const stopped = await h.metaConnectionRepository.create({
    name: "Stopped connection", identityLabel: null, profileId: randomUUID(),
  });
  await h.metaConnectionRepository.updateProvisioningState(stopped.id, "connected", VERIFIED_AT);
  await seedAdAccount(h.adAccountRepository, client.id, "Stopped account", stopped.id);

  // (4) Reporting Running but awaiting human login after a reconnect: the
  // actionable case that silently collected nothing for 15 days.
  const notReady = await h.metaConnectionRepository.create({
    name: "Reconnected connection", identityLabel: null, profileId: randomUUID(),
  });
  await h.metaConnectionRepository.updateProvisioningState(notReady.id, "awaiting_human_login");
  await h.metaConnectionRepository.updateCampaignReporting(notReady.id, true);
  const notReadyAccount = await seedAdAccount(
    h.adAccountRepository, client.id, "Not ready account", notReady.id
  );

  // (5) No connection link at all.
  await seedAdAccount(h.adAccountRepository, client.id, "Unlinked account", null);

  const captured = captureConsole();
  try {
    const result = await h.scheduler.runDueCollections(REF);
    assert.equal(result.evaluated, 5);
    assert.equal(result.collected, 1);
    assert.equal(result.skipped, 4, "backward-compatible counter is unchanged");
    assert.deepEqual(result.skippedReasons, {
      no_connection: 1,
      connection_missing: 0,
      reporting_stopped: 1,
      connection_not_ready: 1,
      not_due: 1,
    });

    assert.deepEqual(
      captured.warnings,
      [
        `[Scheduler] not collecting adAccountId=${notReadyAccount.id} reason=connection_not_ready state=awaiting_human_login status=unverified`,
      ],
      "exactly ONE line per actionable account — no client names or campaign data"
    );
    const summary = captured.logs.find((line) => line.startsWith("[Scheduler] evaluated="));
    assert.ok(summary, "the summary line is still emitted");
    assert.equal(
      summary,
      "[Scheduler] evaluated=5 collected=1 skipped=4 " +
        "skippedReasons={no_connection:1,connection_missing:0,reporting_stopped:1,connection_not_ready:1,not_due:1}"
    );
    for (const line of [...captured.logs, ...captured.warnings]) {
      assert.ok(!line.includes("Client With A Long Name"), "no client names in scheduler logs");
      assert.ok(!line.includes("account"), "no account names/campaign data in scheduler logs");
    }
  } finally {
    captured.restore();
    h.db.close();
  }
});

test("scheduler: a missing connection row is counted as connection_missing without a warning", async () => {
  const h = await harness();
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  await seedAdAccount(h.adAccountRepository, client.id, "Orphan");

  // Fail-closed lookup stub: the FK normally prevents a dangling row, so this
  // stands in for a row that vanished between reads.
  const missingConnectionRepository = Object.create(
    h.metaConnectionRepository
  ) as typeof h.metaConnectionRepository;
  missingConnectionRepository.findById = async () => null;
  const scheduler = new CollectionScheduler({
    clientRepository: h.clientRepository,
    adAccountRepository: h.adAccountRepository,
    packageRepository: h.packageRepository,
    collectorJobRepository: h.collectorJobRepository,
    metaConnectionRepository: missingConnectionRepository,
    orchestrator: {
      collectForAdAccount: async () => {
        throw new Error("must never collect");
      },
    } as unknown as CollectorOrchestrator,
  });

  const captured = captureConsole();
  try {
    const result = await scheduler.runDueCollections(REF);
    assert.equal(result.collected, 0);
    assert.equal(result.skippedReasons?.connection_missing, 1);
    assert.deepEqual(captured.warnings, [], "only not-ready accounts get a warning");
  } finally {
    captured.restore();
    h.db.close();
  }
});

test("scheduler: a not-ready reason carries the connection's provisioningState and status", async () => {
  const h = await harness();
  await h.metaConnectionRepository.updateStatus(h.defaultConnection.id, "disconnected");
  const pkg = await seedPackage(h.packageRepository, { collectionFrequency: 1 });
  const client = await seedClient(h.clientRepository, pkg.id, "Client A");
  const account = await seedAdAccount(h.adAccountRepository, client.id, "Account 1");

  type EligibilityProbe = {
    isEligible(account: AdAccount): Promise<{
      code: string;
      provisioningState?: string;
      status?: string;
    } | null>;
  };
  const probe = h.scheduler as unknown as EligibilityProbe;
  assert.deepEqual(await probe.isEligible(account), {
    code: "connection_not_ready",
    provisioningState: "connected",
    status: "disconnected",
  });
  h.db.close();
});
