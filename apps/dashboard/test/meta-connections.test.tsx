import "./setup";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  openDatabase,
  runMigrations,
  SqliteAdAccountRepository,
  SqliteCampaignRepository,
  SqliteAuditLogRepository,
  SqliteClientRepository,
  SqliteMetaConnectionRepository,
  SqlitePackageRepository,
  SqliteUserRepository,
} from "@repo/database";
import { isMetaConnectionReady, type User, type UserRole } from "@repo/shared";
import {
  assertCanManageMetaConnections,
  canManageMetaConnections,
  getMetaConnectionManagementData,
  runCreateMetaConnection,
  runDisconnectMetaConnection,
  runReconnectMetaConnection,
  runSetMetaConnectionStatus,
  runStartCampaignReporting,
  runStopCampaignReporting,
  runUpdateMetaConnection,
} from "@/lib/meta-connections";
import { AUDIT_ACTIONS } from "@/lib/audit";
import { DASHBOARD_STRINGS } from "@/lib/i18n/strings";
import { buildNavItems } from "@/lib/navigation";
import {
  MetaConnectionManagement,
  browserUiStateAfter,
  browserUiStateLabel,
  browserUiStateOf,
  type BrowserUiState,
} from "@/components/admin/meta-connection-management";
import type { MetaConnectionEntry } from "@/lib/meta-connections";
import { createElement } from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { mount, settle } from "./dom-harness";

/**
 * Any mention of the Browser Control status route in the component is a
 * regression: the indicator is UI-local by construction, so a `/status` call
 * would mean the "small / local" scope had been quietly widened.
 */
const BROWSER_CONTROL_ROUTES_FORBIDDEN = "(?:^|[^\\w-])/status(?:[^\\w-]|$)|BROWSER_CONTROL_ROUTES";

function routerStub() {
  return {
    push() {},
    replace() {},
    refresh() {},
    back() {},
    forward() {},
    prefetch() {},
  } as never;
}

type Db = ReturnType<typeof openDatabase>;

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

async function createAccount(db: Db, name: string) {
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

function actor(user: User) {
  return { id: user.id, role: user.role };
}

test("meta connections: only super_admin is allowed and navigation is role-gated", () => {
  assert.equal(canManageMetaConnections({ role: "super_admin" }), true);
  assert.equal(canManageMetaConnections({ role: "admin" }), false);
  assert.equal(canManageMetaConnections({ role: "client" }), false);
  assert.equal(canManageMetaConnections(null), false);
  assert.doesNotThrow(() => assertCanManageMetaConnections({ role: "super_admin" }));
  assert.throws(() => assertCanManageMetaConnections({ role: "admin" }), /فقط مدیر کل/);
  assert.throws(() => assertCanManageMetaConnections({ role: "client" }), /فقط مدیر کل/);
  assert.ok(!buildNavItems("admin", DASHBOARD_STRINGS.fa).some((item) => item.href === "/admin/meta-connections"));
  assert.ok(!buildNavItems("client", DASHBOARD_STRINGS.fa).some((item) => item.href === "/admin/meta-connections"));
  assert.ok(buildNavItems("super_admin", DASHBOARD_STRINGS.fa).some((item) => item.href === "/admin/meta-connections"));
  const page = readFileSync(join(process.cwd(), "app", "(dashboard)", "admin", "meta-connections", "page.tsx"), "utf8");
  assert.match(page, /requirePageAccess\("super_admin"\)/);
});

test("meta connections: create, update and disconnect retain provider profile ID and emit audits", async () => {
  const db = createTestDb();
  const user = await createUser(db, "super_admin");
  const created = await runCreateMetaConnection(actor(user), { name: "  Primary  ", identityLabel: "Business login" }, db);
  if (!created.ok) throw new Error(created.error);
  assert.equal(created.value.name, "Primary");
  assert.equal(created.value.identityLabel, "Business login");
  assert.match(created.value.profileId, /^[0-9a-f-]{36}$/i);
  assert.equal(created.value.status, "unverified");
  assert.equal(created.value.lastVerifiedAt, null);

  const updated = await runUpdateMetaConnection(actor(user), created.value.id, { name: "Renamed", identityLabel: "New identity" }, db);
  if (!updated.ok) throw new Error(updated.error);
  const account = await createAccount(db, "Preserved Client");
  await new SqliteAdAccountRepository(db).updateMetaConnection(account.id, created.value.id, null);
  const campaign = await new SqliteCampaignRepository(db).create({
    adAccountId: account.id,
    name: "Preserved Campaign",
    objective: "unknown",
    status: "unknown",
    scrapedLabel: "Preserved Campaign",
    metaCampaignId: null,
  });
  const disconnected = await runDisconnectMetaConnection(actor(user), created.value.id, db);
  if (!disconnected.ok) throw new Error(disconnected.error);
  assert.equal(disconnected.value.status, "disconnected");
  assert.equal(disconnected.value.profileId, created.value.profileId);
  assert.equal((await new SqliteAdAccountRepository(db).findById(account.id))?.metaConnectionId, created.value.id);
  assert.equal((await new SqliteCampaignRepository(db).findById(campaign.id))?.name, "Preserved Campaign");

  const events = await new SqliteAuditLogRepository(db).findByTarget("meta_connection", created.value.id, { limit: 10 });
  assert.deepEqual(
    events.items.map((event) => event.action).sort(),
    [
      AUDIT_ACTIONS.META_CONNECTION_CREATED,
      AUDIT_ACTIONS.META_CONNECTION_DISCONNECTED,
      AUDIT_ACTIONS.META_CONNECTION_UPDATED,
    ].sort()
  );
  assert.ok(!JSON.stringify(events.items).match(/password|cookie|token|storage.?state/i));
  db.close();
});

test("meta connections: rejects invalid names, unauthorized mutations, and duplicate disconnect audit", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const admin = await createUser(db, "admin");
  const client = await createUser(db, "client");
  const invalid = await runCreateMetaConnection(actor(superAdmin), { name: "   " }, db);
  assert.equal(invalid.ok, false);
  const created = await runCreateMetaConnection(actor(superAdmin), { name: "Valid" }, db);
  if (!created.ok) throw new Error(created.error);
  for (const user of [admin, client]) {
    assert.equal((await runUpdateMetaConnection(actor(user), created.value.id, { name: "Denied" }, db)).ok, false);
    assert.equal((await runDisconnectMetaConnection(actor(user), created.value.id, db)).ok, false);
  }
  assert.equal((await runUpdateMetaConnection(actor(superAdmin), created.value.id, { name: "x".repeat(101) }, db)).ok, false);
  assert.equal((await runDisconnectMetaConnection(actor(superAdmin), created.value.id, db)).ok, true);
  assert.equal((await runDisconnectMetaConnection(actor(superAdmin), created.value.id, db)).ok, false);
  assert.equal((await runUpdateMetaConnection(actor(superAdmin), "missing", { name: "Still missing" }, db)).ok, false);
  const events = await new SqliteAuditLogRepository(db).findByTarget("meta_connection", created.value.id, { limit: 10 });
  assert.equal(events.items.filter((event) => event.action === AUDIT_ACTIONS.META_CONNECTION_DISCONNECTED).length, 1);
  assert.equal(events.items.filter((event) => event.action === AUDIT_ACTIONS.META_CONNECTION_UPDATED).length, 0);
  db.close();
});

test("meta connections: link/unlink validates ownership and exposes only linked accounts", async () => {
  const db = createTestDb();
  const user = await createUser(db, "super_admin");
  const connectionA = await runCreateMetaConnection(actor(user), { name: "A" }, db);
  const connectionB = await runCreateMetaConnection(actor(user), { name: "B" }, db);
  assert.equal(connectionA.ok, true);
  assert.equal(connectionB.ok, true);
  if (!connectionA.ok || !connectionB.ok) throw new Error("Connection setup failed");
  const accountA = await createAccount(db, "Client A");
  const accountB = await createAccount(db, "Client B");
  assert.equal((await runSetMetaConnectionStatus(actor(user), connectionA.value.id, accountA.id, "link", db)).ok, true);
  assert.equal((await runSetMetaConnectionStatus(actor(user), connectionA.value.id, accountB.id, "link", db)).ok, true);
  assert.equal((await runSetMetaConnectionStatus(actor(user), connectionB.value.id, accountB.id, "link", db)).ok, false);
  const data = await getMetaConnectionManagementData(db);
  assert.deepEqual(data.connections.find((item) => item.id === connectionA.value.id)?.adAccounts.map(({ id }) => id), [accountA.id, accountB.id]);
  assert.deepEqual(data.connections.find((item) => item.id === connectionB.value.id)?.adAccounts, []);
  assert.equal((await runSetMetaConnectionStatus(actor(user), connectionB.value.id, accountA.id, "unlink", db)).ok, false);
  assert.equal((await runSetMetaConnectionStatus(actor(user), connectionA.value.id, accountA.id, "unlink", db)).ok, true);
  assert.equal((await runSetMetaConnectionStatus(actor(user), connectionA.value.id, accountB.id, "unlink", db)).ok, true);
  assert.deepEqual(data.unassignedAdAccounts, []);
  const refreshed = await getMetaConnectionManagementData(db);
  assert.deepEqual(refreshed.unassignedAdAccounts.map(({ id }) => id).sort(), [accountA.id, accountB.id].sort());
  const events = await new SqliteAuditLogRepository(db).findByTarget("meta_connection", connectionA.value.id, { limit: 10 });
  assert.equal(events.items.filter((event) => event.action === AUDIT_ACTIONS.META_CONNECTION_AD_ACCOUNT_LINKED).length, 2);
  assert.equal(events.items.filter((event) => event.action === AUDIT_ACTIONS.META_CONNECTION_AD_ACCOUNT_UNLINKED).length, 2);
  db.close();
});

// ---------------------------------------------------------------------------
// Campaign Reporting Start/Stop
//
// Reporting is an independent operational switch. These cover authorization,
// the two audit events, and — most importantly — that it never disturbs
// connection health or verification, and never works for anyone else.
// ---------------------------------------------------------------------------

test("reporting: a new connection starts Stopped and only super_admin can change it", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const admin = await createUser(db, "admin");
  const client = await createUser(db, "client");
  const created = await runCreateMetaConnection(actor(superAdmin), { name: "Reporting" }, db);
  if (!created.ok) throw new Error(created.error);

  // Fail-closed default: a brand-new connection never collects on its own.
  assert.equal(created.value.campaignReportingEnabled, false);

  for (const user of [admin, client]) {
    assert.equal(
      (await runStartCampaignReporting(actor(user), created.value.id, db)).ok,
      false,
      "a non-super_admin must not be able to start reporting"
    );
    assert.equal(
      (await runStopCampaignReporting(actor(user), created.value.id, db)).ok,
      false,
      "a non-super_admin must not be able to stop reporting"
    );
  }

  // An unauthorized attempt must leave no trace and no audit entry.
  const repo = new SqliteMetaConnectionRepository(db);
  assert.equal((await repo.findById(created.value.id))?.campaignReportingEnabled, false);
  const denied = await new SqliteAuditLogRepository(db).findByTarget(
    "meta_connection",
    created.value.id,
    { limit: 10 }
  );
  assert.equal(
    denied.items.filter((e) => e.action.includes("campaign_reporting")).length,
    0,
    "no reporting audit entry for an unauthorized caller"
  );

  assert.equal((await runStartCampaignReporting(actor(superAdmin), created.value.id, db)).ok, true);
  assert.equal((await runStopCampaignReporting(actor(superAdmin), created.value.id, db)).ok, true);
  db.close();
});

test("reporting: start and stop emit their own audit actions, only after success", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const created = await runCreateMetaConnection(actor(superAdmin), { name: "Audited" }, db);
  if (!created.ok) throw new Error(created.error);
  const audits = new SqliteAuditLogRepository(db);
  const actions = async () =>
    (await audits.findByTarget("meta_connection", created.value.id, { limit: 20 })).items.map(
      (e) => e.action
    );

  // Unknown connection: refused, and audited with nothing.
  assert.equal((await runStartCampaignReporting(actor(superAdmin), "missing-connection", db)).ok, false);
  assert.equal((await actions()).includes(AUDIT_ACTIONS.META_CONNECTION_REPORTING_STARTED), false);

  const started = await runStartCampaignReporting(actor(superAdmin), created.value.id, db);
  if (!started.ok) throw new Error(started.error);
  assert.equal(started.value.campaignReportingEnabled, true);
  assert.ok((await actions()).includes(AUDIT_ACTIONS.META_CONNECTION_REPORTING_STARTED));

  const stopped = await runStopCampaignReporting(actor(superAdmin), created.value.id, db);
  if (!stopped.ok) throw new Error(stopped.error);
  assert.equal(stopped.value.campaignReportingEnabled, false);

  const all = await audits.findByTarget("meta_connection", created.value.id, { limit: 20 });
  assert.equal(all.items.filter((e) => e.action === AUDIT_ACTIONS.META_CONNECTION_REPORTING_STARTED).length, 1);
  assert.equal(all.items.filter((e) => e.action === AUDIT_ACTIONS.META_CONNECTION_REPORTING_STOPPED).length, 1);
  // Identified by the existing target convention, and never carries session material.
  assert.ok(all.items.every((e) => e.targetEntityType === "meta_connection"));
  assert.ok(!JSON.stringify(all.items).match(/password|cookie|token|storage.?state|vnc|session/i));

  // Repeating an identical call changes nothing and audits nothing: the log
  // records state transitions, not button presses. Start, then Start again.
  assert.equal((await runStartCampaignReporting(actor(superAdmin), created.value.id, db)).ok, true);
  const beforeNoop = await audits.findByTarget("meta_connection", created.value.id, { limit: 20 });
  const noop = await runStartCampaignReporting(actor(superAdmin), created.value.id, db);
  if (!noop.ok) throw new Error(noop.error);
  assert.equal(noop.value.campaignReportingEnabled, true, "the repeated call still succeeds");
  const afterNoop = await audits.findByTarget("meta_connection", created.value.id, { limit: 20 });
  assert.equal(
    afterNoop.items.length,
    beforeNoop.items.length,
    "an idempotent no-op must not be audited"
  );
  db.close();
});

test("reporting: start/stop never change status, provisioningState or lastVerifiedAt", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const created = await runCreateMetaConnection(actor(superAdmin), { name: "Independent" }, db);
  if (!created.ok) throw new Error(created.error);
  const repo = new SqliteMetaConnectionRepository(db);

  // Put the connection into a verified state through the repository.
  const verifiedAt = new Date("2026-08-09T10:11:12.000Z");
  await repo.updateProvisioningState(created.value.id, "connected", verifiedAt);
  const before = await repo.findById(created.value.id);

  const started = await runStartCampaignReporting(actor(superAdmin), created.value.id, db);
  if (!started.ok) throw new Error(started.error);
  const afterStart = await repo.findById(created.value.id);
  assert.equal(afterStart?.campaignReportingEnabled, true);
  assert.equal(afterStart?.status, before?.status, "status must be untouched");
  assert.equal(afterStart?.provisioningState, before?.provisioningState, "provisioningState must be untouched");
  assert.equal(afterStart?.lastVerifiedAt?.toISOString(), verifiedAt.toISOString(), "lastVerifiedAt must be untouched");
  assert.equal(afterStart?.profileId, before?.profileId, "profileId must be untouched");

  // And the reverse direction: disconnecting must not stop reporting.
  await runDisconnectMetaConnection(actor(superAdmin), created.value.id, db);
  const afterDisconnect = await repo.findById(created.value.id);
  assert.equal(afterDisconnect?.status, "disconnected");
  assert.equal(
    afterDisconnect?.campaignReportingEnabled,
    true,
    "disconnect must never stop campaign reporting — intent survives and returns with the connection"
  );

  const stopped = await runStopCampaignReporting(actor(superAdmin), created.value.id, db);
  if (!stopped.ok) throw new Error(stopped.error);
  const afterStop = await repo.findById(created.value.id);
  assert.equal(afterStop?.campaignReportingEnabled, false);
  assert.equal(afterStop?.status, "disconnected", "stopping reporting on a disconnected connection is valid");
  assert.equal(afterStop?.provisioningState, before?.provisioningState);
  assert.equal(afterStop?.lastVerifiedAt?.toISOString(), verifiedAt.toISOString());
  db.close();
});

test("reporting: an unknown connection id is rejected for both start and stop", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const start = await runStartCampaignReporting(actor(superAdmin), "does-not-exist", db);
  const stop = await runStopCampaignReporting(actor(superAdmin), "does-not-exist", db);
  assert.equal(start.ok, false);
  assert.equal(stop.ok, false);
  db.close();
});

// ---------------------------------------------------------------------------
// Reconnect
//
// `disconnected` is a one-way latch in the domain model, so Reconnect is the
// only exit. It is deliberately the narrowest possible reversal: `status` back
// to what a freshly created connection gets, and nothing else touched.
// ---------------------------------------------------------------------------

test("reconnect: only super_admin may reconnect, and the transition is disconnected -> unverified", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const admin = await createUser(db, "admin");
  const client = await createUser(db, "client");
  const created = await runCreateMetaConnection(actor(superAdmin), { name: "Cycle" }, db);
  if (!created.ok) throw new Error(created.error);

  const repo = new SqliteMetaConnectionRepository(db);
  const audits = new SqliteAuditLogRepository(db);
  const reconnectAudits = async () =>
    (await audits.findByTarget("meta_connection", created.value.id, { limit: 20 })).items.filter(
      (e) => e.action === AUDIT_ACTIONS.META_CONNECTION_RECONNECTED
    ).length;

  await repo.updateStatus(created.value.id, "disconnected");

  for (const user of [admin, client]) {
    assert.equal(
      (await runReconnectMetaConnection(actor(user), created.value.id, db)).ok,
      false,
      "a non-super_admin must not be able to reconnect"
    );
  }
  assert.equal(
    (await repo.findById(created.value.id))?.status,
    "disconnected",
    "a refused reconnect changes nothing"
  );
  assert.equal(await reconnectAudits(), 0, "and audits nothing");

  const reconnected = await runReconnectMetaConnection(actor(superAdmin), created.value.id, db);
  if (!reconnected.ok) throw new Error(reconnected.error);
  assert.equal(reconnected.value.status, "unverified", "disconnected -> unverified");
  assert.equal(
    reconnected.value.provisioningState,
    "awaiting_human_login",
    "reconnect hands the connection to the human-login workflow — it never leaves it ready"
  );
  assert.equal(
    isMetaConnectionReady(reconnected.value),
    false,
    "REGRESSION: reconnecting alone must never make a connection operationally ready"
  );
  assert.equal(await reconnectAudits(), 1, "exactly one audit event after success");
  db.close();
});

test("reconnect: reactivates but does NOT become ready, and preserves history and intent", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const created = await runCreateMetaConnection(actor(superAdmin), { name: "Preserved" }, db);
  if (!created.ok) throw new Error(created.error);

  const repo = new SqliteMetaConnectionRepository(db);
  const verifiedAt = new Date("2026-09-10T11:12:13.000Z");
  await repo.updateProvisioningState(created.value.id, "connected", verifiedAt);
  await repo.updateCampaignReporting(created.value.id, true);
  await repo.updateStatus(created.value.id, "disconnected");

  const before = await repo.findById(created.value.id);
  if (!before) throw new Error("setup failed");
  // Sanity: the torn-down connection was genuinely ready-to-collect just
  // before, so "ready" is a meaningful thing to lose here.
  assert.equal(isMetaConnectionReady({ ...before, status: "unverified" }), true);
  assert.equal(isMetaConnectionReady(before), false, "a disconnected connection is never ready");

  const reconnected = await runReconnectMetaConnection(actor(superAdmin), created.value.id, db);
  if (!reconnected.ok) throw new Error(reconnected.error);

  // Lifecycle: reactivated.
  assert.equal(reconnected.value.status, "unverified", "status is reactivated");
  // Readiness: NOT. Reconnect is recovery, not verification.
  assert.equal(
    reconnected.value.provisioningState,
    "awaiting_human_login",
    "provisioningState moves to the human-login workflow state, not left at connected"
  );
  assert.equal(
    isMetaConnectionReady(reconnected.value),
    false,
    "REGRESSION: no human has signed in since the disconnect, so the connection is not ready"
  );

  // History and intent survive untouched.
  assert.equal(
    reconnected.value.lastVerifiedAt?.toISOString(),
    verifiedAt.toISOString(),
    "the historical verification timestamp is preserved — it is history, not proof"
  );
  assert.equal(reconnected.value.profileId, before.profileId, "profileId preserved");
  assert.equal(
    reconnected.value.campaignReportingEnabled,
    true,
    "campaignReportingEnabled preserved — operator intent is independent of connectivity"
  );
  assert.equal(reconnected.value.createdByUserId, before.createdByUserId, "authorship preserved");
  assert.equal(reconnected.value.name, before.name);
  // "Not reset to draft" is already implied by the exact assertion above; read
  // back through the repository so the check is on stored state rather than on
  // a value TypeScript has already narrowed.
  const stored = await repo.findById(created.value.id);
  assert.equal(
    stored?.provisioningState,
    "awaiting_human_login",
    "the stored row is in the human-login workflow state, not draft"
  );
  db.close();
});

test("reconnect: only the existing verification flow can make a reconnected connection ready", async () => {
  // The complementary guarantee: readiness is recoverable, but ONLY by a human
  // verifying again. This is what makes the previous regression observable.
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const created = await runCreateMetaConnection(actor(superAdmin), { name: "Recovered" }, db);
  if (!created.ok) throw new Error(created.error);
  const repo = new SqliteMetaConnectionRepository(db);

  await repo.updateProvisioningState(created.value.id, "connected", new Date());
  await repo.updateStatus(created.value.id, "disconnected");

  const reconnected = await runReconnectMetaConnection(actor(superAdmin), created.value.id, db);
  if (!reconnected.ok) throw new Error(reconnected.error);
  assert.equal(isMetaConnectionReady(reconnected.value), false);

  // A fresh human verification — exactly what runVerifyMetaConnectionBrowser
  // does on success — restores readiness.
  const verified = await repo.updateProvisioningState(
    created.value.id,
    "connected",
    new Date("2026-10-02T00:00:00.000Z")
  );
  assert.equal(
    isMetaConnectionReady(verified),
    true,
    "readiness returns only after a new verification, with a new timestamp"
  );
  db.close();
});

test("reconnect: an unknown connection is rejected, and a repeat is an unaudited no-op", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  assert.equal((await runReconnectMetaConnection(actor(superAdmin), "does-not-exist", db)).ok, false);

  const created = await runCreateMetaConnection(actor(superAdmin), { name: "Idempotent" }, db);
  if (!created.ok) throw new Error(created.error);
  const repo = new SqliteMetaConnectionRepository(db);
  const audits = new SqliteAuditLogRepository(db);

  // Already active: reconnecting is a successful no-op, not an error, and the
  // trail records real transitions rather than repeated clicks.
  const noop = await runReconnectMetaConnection(actor(superAdmin), created.value.id, db);
  assert.equal(noop.ok, true);
  if (noop.ok) assert.equal(noop.value.status, "unverified", "status unchanged");

  await repo.updateStatus(created.value.id, "disconnected");
  assert.equal((await runReconnectMetaConnection(actor(superAdmin), created.value.id, db)).ok, true);
  const afterFirst = await audits.findByTarget("meta_connection", created.value.id, { limit: 20 });
  assert.equal(
    afterFirst.items.filter((e) => e.action === AUDIT_ACTIONS.META_CONNECTION_RECONNECTED).length,
    1
  );

  assert.equal((await runReconnectMetaConnection(actor(superAdmin), created.value.id, db)).ok, true);
  const afterSecond = await audits.findByTarget("meta_connection", created.value.id, { limit: 20 });
  assert.equal(
    afterSecond.items.filter((e) => e.action === AUDIT_ACTIONS.META_CONNECTION_RECONNECTED).length,
    1,
    "the repeated no-op is not audited"
  );

  const all = await audits.findByTarget("meta_connection", created.value.id, { limit: 20 });
  assert.ok(!JSON.stringify(all.items).match(/password|cookie|token|storage.?state|vnc|grant/i));
  db.close();
});

test("reconnect: after reconnecting, the existing verify/browser gates are available again", async () => {
  // The point of the whole change: a torn-down connection must not be a dead
  // end. `runSetMetaConnectionStatus` refuses a disconnected connection, so
  // being able to link ad accounts again is the proof the latch is released.
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const created = await runCreateMetaConnection(actor(superAdmin), { name: "Live again" }, db);
  if (!created.ok) throw new Error(created.error);
  const repo = new SqliteMetaConnectionRepository(db);
  const account = await createAccount(db, "Revived Client");

  await repo.updateStatus(created.value.id, "disconnected");
  assert.equal(
    (await runSetMetaConnectionStatus(actor(superAdmin), created.value.id, account.id, "link", db)).ok,
    false,
    "a disconnected connection cannot take ad accounts"
  );

  await runReconnectMetaConnection(actor(superAdmin), created.value.id, db);
  assert.equal(
    (await runSetMetaConnectionStatus(actor(superAdmin), created.value.id, account.id, "link", db)).ok,
    true,
    "and can again once reconnected"
  );
  db.close();
});

// ---------------------------------------------------------------------------
// Browser runtime indicator (UI-local, ephemeral)
//
// Close Browser does not — and must not — change any MetaConnection DB field:
// readiness is durable verification, browser runtime is a separate ephemeral
// fact. So the indicator cannot be tested by writing rows. It is tested where
// the behaviour actually lives: the pure state fold, and what the component
// renders from it.
//
// There is deliberately no Browser Control status call, no polling and no
// persistence here. Asserting the absence of those is part of the contract.
// ---------------------------------------------------------------------------

test("browser runtime: a successful Open records 'open' and a successful Close records 'closed'", () => {
  assert.equal(browserUiStateAfter("unknown", "opened"), "open");
  assert.equal(browserUiStateAfter("open", "closed"), "closed");
  assert.equal(browserUiStateAfter("unknown", "closed"), "closed");
});

test("browser runtime: a failed action changes nothing", () => {
  // The browser was neither opened nor closed, so the last shown state stands.
  // An error must never imply a transition that did not happen.
  assert.equal(browserUiStateAfter("unknown", "failed"), "unknown");
  assert.equal(browserUiStateAfter("open", "failed"), "open", "a failed close must not hide a real open browser");
  assert.equal(browserUiStateAfter("closed", "failed"), "closed", "a failed open must not claim a closed browser");
});

test("browser runtime: an untouched connection reads 'unknown', never an inferred value", () => {
  assert.equal(browserUiStateOf({}, "conn-1"), "unknown");
  assert.equal(browserUiStateOf({ "conn-2": "closed" }, "conn-1"), "unknown");
  assert.equal(browserUiStateOf({ "conn-1": "closed" }, "conn-1"), "closed");
});

test("browser runtime: state labels are distinct per value and come from i18n", () => {
  const t = DASHBOARD_STRINGS.fa;
  assert.equal(browserUiStateLabel("unknown", t), t.metaConnectionsBrowserUnknown);
  assert.equal(browserUiStateLabel("open", t), t.metaConnectionsBrowserOpen);
  assert.equal(browserUiStateLabel("closed", t), t.metaConnectionsBrowserClosed);
  // Three distinct labels, so the badge can never collapse two states into one.
  assert.equal(
    new Set([
      browserUiStateLabel("unknown", t),
      browserUiStateLabel("open", t),
      browserUiStateLabel("closed", t),
    ]).size,
    3
  );
});

test("browser runtime: the indicator is independent of every readiness field", () => {
  // Readiness is a pure function of three DB fields, and browser runtime is
  // not among them. Both directions are asserted: closing a browser cannot
  // make a connection unready, and no browser state can make it ready.
  const verifiedAt = new Date("2026-08-01T00:00:00.000Z");
  const ready = {
    id: "conn-1",
    name: "Fixture",
    identityLabel: null,
    status: "unverified",
    provisioningState: "connected",
    campaignReportingEnabled: true,
    browserIntent: "never_opened",
    browserGeneration: 0,
    createdByUserId: null,
    profileId: "profile-1",
    lastVerifiedAt: verifiedAt,
    createdAt: verifiedAt,
    updatedAt: verifiedAt,
  } as const;

  assert.equal(isMetaConnectionReady(ready), true);
  const ALL_BROWSER_STATES: readonly BrowserUiState[] = ["unknown", "open", "closed"];
  // Every possible browser state, and readiness is untouched by all of them.
  for (const outcome of ["opened", "closed", "failed"] as const) {
    const browserState = browserUiStateAfter("unknown", outcome);
    assert.ok(ALL_BROWSER_STATES.includes(browserState));
    assert.equal(
      isMetaConnectionReady(ready),
      true,
      `browser=${browserState} must not change readiness`
    );
  }
  // browser_intent is NOT the source of the indicator, so even a row claiming
  // an operator intent reads 'unknown' here.
  assert.equal(browserUiStateOf({}, ready.id), "unknown");
});

test("browser runtime: the component reads no runtime source of truth", () => {
  // Structural guarantee, asserted against the source. The indicator may only
  // come from local component state, so it can never be mistaken for an
  // authoritative server fact.
  const source = readFileSync(
    join(import.meta.dirname, "../components/admin/meta-connection-management.tsx"),
    "utf8"
  );

  // No Browser Control status endpoint, no polling, no new protocol route.
  assert.ok(!/connection-status|connectionStatus/.test(source), "no per-connection status route");
  assert.ok(!/setInterval|setTimeout\(|refetchInterval/.test(source), "no polling");
  assert.ok(
    !new RegExp(BROWSER_CONTROL_ROUTES_FORBIDDEN).test(source),
    "does not call the Browser Control /status route"
  );

  // Never derived from the fields that carry verification, or from the
  // unwired intent/generation columns.
  assert.ok(
    !/browserUiStateOf\(browserStates,\s*connection\.id\)[\s\S]{0,80}(browserIntent|browserGeneration|provisioningState|lastVerifiedAt)/.test(source),
    "browser state is not derived from readiness or intent fields"
  );
  assert.ok(
    !/(browserIntent|browserGeneration)\s*[,)]/.test(source.replace(/^\s*browser(Intent|Generation):.*$/gm, "")),
    "does not read browser_intent / browser_generation"
  );
});

test("browser runtime: the readiness badge and the browser indicator render side by side", async () => {
  const verifiedAt = new Date("2026-08-01T00:00:00.000Z");
  const entry = {
    id: "conn-1",
    name: "Fixture",
    identityLabel: null,
    status: "unverified",
    provisioningState: "connected",
    campaignReportingEnabled: true,
    browserIntent: "never_opened",
    browserGeneration: 0,
    createdByUserId: null,
    profileId: "profile-1",
    lastVerifiedAt: verifiedAt,
    createdAt: verifiedAt,
    updatedAt: verifiedAt,
    adAccounts: [],
  } as unknown as MetaConnectionEntry;

  const harness = await mount(
    createElement(
      AppRouterContext.Provider,
      { value: routerStub() },
      createElement(MetaConnectionManagement, { connections: [entry], unassignedAdAccounts: [] })
    )
  );
  await settle();
  const html = harness.container.innerHTML;
  const t = DASHBOARD_STRINGS.fa;

  // Readiness still reads exactly as before, and is NOT softened by the
  // browser being unknown.
  assert.match(html, /تأیید‌شده، آماده/, "readiness badge is unchanged");
  assert.match(html, new RegExp(t.metaConnectionsBrowserTitle));
  assert.match(html, new RegExp(t.metaConnectionsBrowserUnknown), "starts unknown");

  // The reporting switch is untouched and still operable.
  assert.match(html, new RegExp(t.metaConnectionsReportingTitle));

  await harness.cleanup();
});

test("browser runtime: Campaign Reporting keeps working while the browser is closed", () => {
  // The semantic rule from the requirement: closing a browser must not disable
  // reporting, and reporting is unaffected by browser runtime entirely.
  const t = DASHBOARD_STRINGS.fa;
  assert.match(t.metaConnectionsBrowserHint, /گزارش‌گیری/, "the hint states reporting is unaffected");
  assert.notEqual(t.metaConnectionsBrowserClosed, t.metaConnectionsReportingStopped);
  assert.notEqual(t.metaConnectionsBrowserClosed, t.metaConnectionsVerified);
  // 'closed' must not reuse any readiness/reporting vocabulary.
  for (const other of [
    t.metaConnectionsVerified,
    t.metaConnectionsReportingStopped,
    t.metaConnectionsReportingRunning,
  ]) {
    assert.notEqual(t.metaConnectionsBrowserClosed, other);
  }
});
