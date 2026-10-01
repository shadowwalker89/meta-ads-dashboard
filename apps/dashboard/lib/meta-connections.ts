import { randomUUID } from "node:crypto";
import type { AdAccount, MetaConnection, User } from "@repo/shared";
import { getAuditService } from "@/lib/audit";
import { getDatabase, getRepositories } from "@/lib/db";

type Db = ReturnType<typeof getDatabase>;
export type ActionResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface MetaConnectionEntry extends MetaConnection {
  adAccounts: AdAccount[];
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
}> {
  const { metaConnectionRepository, adAccountRepository } = getRepositories(db);
  const connections = await metaConnectionRepository.listAll();
  const entries = await Promise.all(
    connections.map(async (connection) => ({
      ...connection,
      adAccounts: await metaConnectionRepository.findAdAccounts(connection.id),
    }))
  );
  return {
    connections: entries,
    unassignedAdAccounts: await adAccountRepository.findUnassigned(),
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
