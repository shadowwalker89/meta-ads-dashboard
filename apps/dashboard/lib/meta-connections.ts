import { randomUUID } from "node:crypto";
import type { AdAccount, CollectorJobStatus, MetaConnection, User } from "@repo/shared";
import { getAuditService } from "@/lib/audit";
import { getDatabase, getRepositories } from "@/lib/db";

type Db = ReturnType<typeof getDatabase>;
export type ActionResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface MetaConnectionEntry extends MetaConnection {
  adAccounts: AdAccount[];
}

/**
 * A client-safe projection of the latest CollectorJob for one linked ad
 * account. Dates cross the server boundary as ISO strings; no new repository
 * method is needed — `findLatestForAdAccount` already exists.
 */
export interface LastCollectionEntry {
  readonly adAccountId: string;
  readonly status: CollectorJobStatus;
  readonly startedAt: string;
}

export function canManageMetaConnections(user: Pick<User, "role"> | null): boolean {
  return user?.role === "super_admin";
}

export function assertCanManageMetaConnections(user: Pick<User, "role">): void {
  if (!canManageMetaConnections(user)) {
    throw new Error("فقط مدیر کل می‌تواند اتصال‌های متا را مدیریت کند.");
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "خطای ناشناخته رخ داد.";
}

function validatedMetadata(input: { name: unknown; identityLabel?: unknown }): {
  name: string;
  identityLabel: string | null;
} {
  if (typeof input.name !== "string") throw new Error("نام اتصال الزامی است.");
  const name = input.name.trim();
  if (name.length < 1 || name.length > 100) {
    throw new Error("نام اتصال باید بین ۱ تا ۱۰۰ نویسه باشد.");
  }
  if (input.identityLabel !== undefined && input.identityLabel !== null && typeof input.identityLabel !== "string") {
    throw new Error("شناسه ورود نامعتبر است.");
  }
  const identityLabel = typeof input.identityLabel === "string" ? input.identityLabel.trim() : "";
  if (identityLabel.length > 254) throw new Error("شناسه ورود بیش از حد طولانی است.");
  return { name, identityLabel: identityLabel || null };
}

export async function getMetaConnectionManagementData(db?: Db): Promise<{
  connections: MetaConnectionEntry[];
  unassignedAdAccounts: AdAccount[];
  lastCollections: Record<string, LastCollectionEntry>;
}> {
  const { metaConnectionRepository, adAccountRepository, collectorJobRepository } =
    getRepositories(db);
  const connections = await metaConnectionRepository.listAll();
  const entries = await Promise.all(
    connections.map(async (connection) => ({
      ...connection,
      adAccounts: await metaConnectionRepository.findAdAccounts(connection.id),
    }))
  );

  // Read-only diagnosis for the management screen: one existing query per
  // linked ad account. No client names or campaign data leave the server.
  const lastCollections: Record<string, LastCollectionEntry> = {};
  for (const entry of entries) {
    for (const account of entry.adAccounts) {
      const job = await collectorJobRepository.findLatestForAdAccount(account.id);
      if (!job) continue;
      lastCollections[account.id] = {
        adAccountId: account.id,
        status: job.status,
        startedAt: job.startedAt.toISOString(),
      };
    }
  }

  return {
    connections: entries,
    unassignedAdAccounts: await adAccountRepository.findUnassigned(),
    lastCollections,
  };
}

export async function runCreateMetaConnection(
  user: Pick<User, "role" | "id">,
  input: { name: unknown; identityLabel?: unknown },
  db?: Db
): Promise<ActionResult<MetaConnection>> {
  try {
    assertCanManageMetaConnections(user);
    const metadata = validatedMetadata(input);
    const created = await getRepositories(db).metaConnectionRepository.create({
      ...metadata,
      profileId: randomUUID(),
      createdByUserId: user.id,
    });
    await getAuditService(db).recordMetaConnectionCreated(user, created);
    return { ok: true, value: created };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export async function runUpdateMetaConnection(
  user: Pick<User, "role" | "id">,
  id: string,
  input: { name: unknown; identityLabel?: unknown },
  db?: Db
): Promise<ActionResult<MetaConnection>> {
  try {
    assertCanManageMetaConnections(user);
    const metadata = validatedMetadata(input);
    const { metaConnectionRepository } = getRepositories(db);
    const previous = await metaConnectionRepository.findById(id);
    if (!previous) throw new Error("اتصال متا پیدا نشد.");
    const updated = await metaConnectionRepository.updateMetadata(id, metadata);
    await getAuditService(db).recordMetaConnectionUpdated(user, updated, previous.name);
    return { ok: true, value: updated };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export async function runDisconnectMetaConnection(
  user: Pick<User, "role" | "id">,
  id: string,
  db?: Db
): Promise<ActionResult<MetaConnection>> {
  try {
    assertCanManageMetaConnections(user);
    const { metaConnectionRepository } = getRepositories(db);
    const existing = await metaConnectionRepository.findById(id);
    if (!existing) throw new Error("اتصال متا پیدا نشد.");
    if (existing.status === "disconnected") {
      throw new Error("این اتصال از قبل قطع شده است.");
    }
    const updated = await metaConnectionRepository.updateStatus(id, "disconnected");
    await getAuditService(db).recordMetaConnectionDisconnected(user, updated);
    return { ok: true, value: updated };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export async function runSetMetaConnectionStatus(
  user: Pick<User, "role" | "id">,
  connectionId: string,
  adAccountId: string,
  status: "link" | "unlink",
  db?: Db
): Promise<ActionResult<{ id: string; metaConnectionId: string | null }>> {
  try {
    assertCanManageMetaConnections(user);
    const { metaConnectionRepository, adAccountRepository } = getRepositories(db);
    const connection = await metaConnectionRepository.findById(connectionId);
    if (!connection) throw new Error("اتصال متا پیدا نشد.");
    if (connection.status !== "unverified") {
      throw new Error("اتصال قطع‌شده قابل تغییر نیست.");
    }
    const account = await adAccountRepository.findById(adAccountId);
    if (!account) throw new Error("اکانت تبلیغاتی پیدا نشد.");
    if (status === "link" && account.metaConnectionId !== null) {
      throw new Error("این اکانت تبلیغاتی از قبل به یک اتصال اختصاص دارد.");
    }
    if (status === "unlink" && account.metaConnectionId !== connectionId) {
      throw new Error("این اکانت تبلیغاتی به این اتصال وابسته نیست.");
    }
    const updated = await adAccountRepository.updateMetaConnection(
      account.id,
      status === "link" ? connectionId : null,
      account.metaConnectionId
    );
    await getAuditService(db).recordMetaConnectionAdAccountChanged(
      user,
      connection.id,
      account.id,
      status === "link"
    );
    return {
      ok: true,
      value: { id: updated.id, metaConnectionId: updated.metaConnectionId },
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

// ---------------------------------------------------------------------------
// Campaign Reporting Start/Stop
//
// An independent operational switch for automated campaign collection. It is
// deliberately NOT bundled with connection health or verification:
//
//   - it never logs in, verifies, reconnects, disconnects, or opens/closes a
//     browser;
//   - it never touches a session, a handoff or any credential;
//   - it never alters a Package or a CampaignAssignment;
//   - it does not change `status`, `provisioningState` or `lastVerifiedAt`,
//     because `updateCampaignReporting` is the single writer of its own field
//     and the repository enforces that.
//
// Reporting is INTENT. A connection may legitimately be Running while
// disconnected or unverified; the Collector then finds nothing eligible until
// the prerequisites are genuinely met. Nothing here hides that behind a derived
// value, so the operator always sees what they actually set.
// ---------------------------------------------------------------------------

/**
 * Shared body for Start/Stop. The two public operations below differ only in
 * the target value and the audit event, so the authorization, resolution and
 * write logic lives here once and cannot drift between them.
 *
 * The audit event is written ONLY after the state update has succeeded, and
 * only when the stored value actually changed. An unauthorized caller, an
 * unknown connection, or a double-submit therefore never produces a success
 * audit entry — the existing convention across this file.
 */
async function runSetCampaignReporting(
  user: Pick<User, "role" | "id">,
  id: string,
  enabled: boolean,
  record: (
    actor: Pick<User, "role" | "id">,
    connection: Pick<MetaConnection, "id" | "name">
  ) => Promise<void>,
  db?: Db
): Promise<ActionResult<MetaConnection>> {
  try {
    assertCanManageMetaConnections(user);
    const { metaConnectionRepository } = getRepositories(db);
    const existing = await metaConnectionRepository.findById(id);
    if (!existing) throw new Error("اتصال متا پیدا نشد.");

    // Idempotent no-op: nothing changed, so nothing is audited. This keeps the
    // audit log a record of real state transitions rather than of button presses.
    if (existing.campaignReportingEnabled === enabled) {
      return { ok: true, value: existing };
    }

    const updated = await metaConnectionRepository.updateCampaignReporting(id, enabled);
    await record(user, updated);
    return { ok: true, value: updated };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

/** Start Campaign Reporting for a Meta connection (Super Admin only). */
export async function runStartCampaignReporting(
  user: Pick<User, "role" | "id">,
  id: string,
  db?: Db
): Promise<ActionResult<MetaConnection>> {
  return runSetCampaignReporting(
    user,
    id,
    true,
    (actor, connection) => getAuditService(db).recordMetaConnectionReportingStarted(actor, connection),
    db
  );
}

/** Stop Campaign Reporting for a Meta connection (Super Admin only). */
export async function runStopCampaignReporting(
  user: Pick<User, "role" | "id">,
  id: string,
  db?: Db
): Promise<ActionResult<MetaConnection>> {
  return runSetCampaignReporting(
    user,
    id,
    false,
    (actor, connection) => getAuditService(db).recordMetaConnectionReportingStopped(actor, connection),
    db
  );
}

/**
 * Reconnect a torn-down Meta connection.
 *
 * Disconnect is a one-way lifecycle reversal: `status` goes from `unverified`
 * to `disconnected` and nothing else moves. This is the way back, and it is
 * deliberately the narrowest possible transition — `status` back to the same
 * value a freshly created connection gets.
 *
 * WHAT THIS DOES NOT TOUCH, and why that matters:
 *
 *   provisioningState      preserved — it still describes how far the human
 *                           login got, which a reconnect does not undo.
 *   lastVerifiedAt         preserved — it records when verification last proved
 *                           good, and re-proving is not this action's job.
 *   profileId              preserved — the browser profile survives, so the
 *                           existing Meta login is still there to be reused.
 *   campaignReportingEnabled preserved — operator intent is independent of
 *                           connectivity and must not be silently rewritten.
 *
 * Reconnect is a LIFECYCLE RECOVERY, not a verification. It must therefore land
 * the connection in the human-login workflow state, never in a ready one.
 *
 * It writes TWO fields, because a single one is not enough:
 *
 *   status             disconnected -> unverified
 *   provisioningState  whatever it was -> awaiting_human_login
 *
 * The second write is the important one. Readiness is derived as
 *
 *     status !== "disconnected" && provisioningState === "connected"
 *     && lastVerifiedAt !== null
 *
 * so flipping `status` alone would leave a connection that was verified before
 * it was torn down looking operationally ready again — no human signed in
 * since. Moving `provisioningState` off `connected` is what actually makes the
 * connection not-ready, and it hands the connection to the existing human
 * verification flow, which is what will later set `connected` and stamp a fresh
 * `lastVerifiedAt`.
 *
 * WHAT THIS DOES NOT TOUCH:
 *
 *   lastVerifiedAt         PRESERVED — it is a historical record of when
 *                           verification last proved good, not proof that the
 *                           current session is good. `updateProvisioningState`
 *                           uses COALESCE, so omitting the argument leaves it
 *                           exactly as it was. Clearing it would lose real
 *                           information about the connection's history.
 *   profileId              preserved — the browser profile survives, so an
 *                           existing Meta login can still be reused.
 *   campaignReportingEnabled preserved — operator intent is independent of
 *                           connectivity and must not be silently rewritten.
 *   createdByUserId        preserved — reconnecting does not reassign authorship.
 *
 * So reconnecting does NOT verify, does NOT open a browser, and does NOT start
 * reporting. It only makes the existing Verify / Open Browser actions available.
 *
 * ORDER IS DELIBERATE. The provisioning write goes FIRST because it is the one
 * that removes readiness. If the process dies between the two writes:
 *
 *   provisioning-first  status is still "disconnected", so readiness stays
 *                       false and the connection is merely unreachable.
 *   status-first        status would be "unverified" with provisioningState
 *                       still "connected" — i.e. READY, with no human login.
 *
 * The two calls are not atomic: the repository interface has no transaction
 * primitive and this module has no transaction convention, so this is the
 * strongest guarantee the current architecture allows. The ordering above means
 * every intermediate state is fail-safe rather than fail-open.
 *
 * IDEMPOTENCE follows the existing convention used by Campaign Reporting
 * Start/Stop: a connection that is not disconnected is a successful no-op with
 * no audit entry, so the trail records real transitions rather than clicks. A
 * failed or unauthorized call records nothing.
 */
export async function runReconnectMetaConnection(
  user: Pick<User, "role" | "id">,
  id: string,
  db?: Db
): Promise<ActionResult<MetaConnection>> {
  try {
    assertCanManageMetaConnections(user);
    const { metaConnectionRepository } = getRepositories(db);
    const existing = await metaConnectionRepository.findById(id);
    if (!existing) throw new Error("اتصال متا پیدا نشد.");

    if (existing.status !== "disconnected") {
      return { ok: true, value: existing };
    }

    // (1) Readiness-removing write first. No timestamp argument, so the
    //     historical `lastVerifiedAt` survives via COALESCE.
    await metaConnectionRepository.updateProvisioningState(
      id,
      "awaiting_human_login"
    );
    // (2) Lifecycle write second: reactivate the connection.
    const updated = await metaConnectionRepository.updateStatus(id, "unverified");

    await getAuditService(db).recordMetaConnectionReconnected(user, updated);
    return { ok: true, value: updated };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}
