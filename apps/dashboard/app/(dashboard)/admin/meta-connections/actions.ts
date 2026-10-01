"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/access";
import {
  runCreateMetaConnection,
  runDisconnectMetaConnection,
  runReconnectMetaConnection,
  runSetMetaConnectionStatus,
  runStartCampaignReporting,
  runStopCampaignReporting,
  runUpdateMetaConnection,
} from "@/lib/meta-connections";
import {
  runCloseMetaConnectionBrowser,
  runPrepareMetaConnectionBrowser,
  runVerifyMetaConnectionBrowser,
  toBrowserViewerTicket,
} from "@/lib/meta-connection-browser";
import type { ActionResult } from "@/lib/meta-connections";
import type {
  BrowserViewerTicket,
  MetaConnectionVerification,
} from "@/lib/meta-connection-browser";

const PAGE = "/admin/meta-connections";

async function currentUser() {
  return requireUser().catch(() => null);
}

export async function createMetaConnection(input: { name: unknown; identityLabel?: unknown }): Promise<ActionResult<{ id: string }>> {
  const user = await currentUser();
  if (!user) return { ok: false, error: "ابتدا وارد شوید." };
  const result = await runCreateMetaConnection(user, input);
  if (result.ok) revalidatePath(PAGE);
  return result.ok ? { ok: true, value: { id: result.value.id } } : result;
}

export async function updateMetaConnection(
  id: string,
  input: { name: unknown; identityLabel?: unknown }
): Promise<ActionResult<{ id: string }>> {
  const user = await currentUser();
  if (!user) return { ok: false, error: "ابتدا وارد شوید." };
  const result = await runUpdateMetaConnection(user, id, input);
  if (result.ok) revalidatePath(PAGE);
  return result.ok ? { ok: true, value: { id: result.value.id } } : result;
}

export async function disconnectMetaConnection(id: string): Promise<ActionResult<{ id: string }>> {
  const user = await currentUser();
  if (!user) return { ok: false, error: "ابتدا وارد شوید." };
  const result = await runDisconnectMetaConnection(user, id);
  if (result.ok) revalidatePath(PAGE);
  return result.ok ? { ok: true, value: { id: result.value.id } } : result;
}

export async function setMetaConnectionAdAccount(
  connectionId: string,
  adAccountId: string,
  action: "link" | "unlink"
): Promise<ActionResult<{ id: string }>> {
  const user = await currentUser();
  if (!user) return { ok: false, error: "ابتدا وارد شوید." };
  const result = await runSetMetaConnectionStatus(user, connectionId, adAccountId, action);
  if (result.ok) revalidatePath(PAGE);
  return result.ok ? { ok: true, value: { id: result.value.id } } : result;
}

/**
 * Prepare (or reuse) the persistent human browser for a connection and return
 * the ticket a client-side viewer needs.
 *
 * The authorization decision is NOT made here. It is made by
 * `runPrepareMetaConnectionBrowser`, which composes the existing
 * `requireUser()` and `assertCanManageMetaConnections()` boundaries and
 * resolves the profileId server-side. This action adds only the two things
 * that are genuinely a UI concern: the current-user gate (following the
 * convention every other action in this file uses) and the projection down to
 * the browser-facing ticket.
 *
 * Note what leaves the server: a relative public socket path, a single-use
 * viewer grant, and the ephemeral RFB password. The service secret, the
 * loopback `127.0.0.1:7443` base URL and every internal host/port stay here.
 */
export async function openMetaConnectionBrowser(
  id: string
): Promise<ActionResult<BrowserViewerTicket>> {
  const user = await currentUser();
  if (!user) return { ok: false, error: "ابتدا وارد شوید." };

  const result = await runPrepareMetaConnectionBrowser(user, id);
  if (!result.ok) return result;

  try {
    return { ok: true, value: toBrowserViewerTicket({ session: result.value }) };
  } catch {
    // The only way this throws is an unusable service route or connection id,
    // i.e. a Browser Control contract mismatch. Report it as an internal
    // failure; never echo the offending value.
    return { ok: false, error: "خطای غیرمنتظره در آماده‌سازی نمایشگر مرورگر رخ داد." };
  }
}

/**
 * Stop the human browser and release its display resources.
 *
 * This is the ONLY action that ends a browser session, and it is deliberately
 * separate from closing the viewer. Closing the viewer only disconnects noVNC;
 * the browser keeps running so reopening it reuses the same session, including
 * whatever Meta login state it holds.
 *
 * The backend operation already existed (Phase 4 `runCloseMetaConnectionBrowser`
 * over the Phase 6 `POST /close` route). This surfaces it; it does not add an
 * endpoint.
 */
export async function stopMetaConnectionBrowser(
  id: string
): Promise<ActionResult<{ id: string }>> {
  const user = await currentUser();
  if (!user) return { ok: false, error: "ابتدا وارد شوید." };
  const result = await runCloseMetaConnectionBrowser(user, id);
  return result.ok ? { ok: true, value: { id: result.value.metaConnectionId } } : result;
}

/**
 * Verify an already-open human browser session for a MetaConnection.
 *
 * Same security shape as every other action here: authenticated via
 * `requireUser()`, then authorized by `assertCanManageMetaConnections()`
 * inside the shared seam, and the connection resolved from a DB row id so the
 * `profileId` handed to Browser Control is always server-derived.
 *
 * Returns only what the UI needs to render a state. The captured session stays
 * in the Browser Control process; no cookie, token or other session material
 * is part of this action's return value, and none passes through the browser.
 */
export async function verifyMetaConnectionBrowser(
  id: string
): Promise<ActionResult<MetaConnectionVerification>> {
  const user = await currentUser();
  if (!user) return { ok: false, error: "ابتدا وارد شوید." };
  const result = await runVerifyMetaConnectionBrowser(user, id);
  if (result.ok) revalidatePath(PAGE);
  return result;
}

/**
 * Campaign Reporting Start/Stop.
 *
 * Same security shape as every other action in this file: authenticated via
 * `requireUser()`, then authorized by `assertCanManageMetaConnections()` inside
 * the shared seam, and the connection resolved from a DB row id. Nothing here
 * verifies, reconnects, opens or closes a browser, or touches a session — these
 * actions move exactly one field and emit one audit event.
 *
 * Kept as two named actions rather than one `set(id, enabled)` so the server
 * action surface matches the operator's two distinct intentions, and so a
 * future change to what Start means cannot silently apply to Stop.
 */
export async function startCampaignReporting(id: string): Promise<ActionResult<{ id: string }>> {
  const user = await currentUser();
  if (!user) return { ok: false, error: "ابتدا وارد شوید." };
  const result = await runStartCampaignReporting(user, id);
  if (result.ok) revalidatePath(PAGE);
  return result.ok ? { ok: true, value: { id: result.value.id } } : result;
}

export async function stopCampaignReporting(id: string): Promise<ActionResult<{ id: string }>> {
  const user = await currentUser();
  if (!user) return { ok: false, error: "ابتدا وارد شوید." };
  const result = await runStopCampaignReporting(user, id);
  if (result.ok) revalidatePath(PAGE);
  return result.ok ? { ok: true, value: { id: result.value.id } } : result;
}

/**
 * Reconnect a torn-down Meta connection.
 *
 * Same authorization shape as every other action here: authenticated via
 * `requireUser()`, authorized by `assertCanManageMetaConnections()` inside the
 * shared seam, connection resolved from a DB row id. It moves the lifecycle
 * fields only (`status` and `provisioningState`) and emits one audit event — it
 * does not verify, open or close a browser, touch a session, or change Campaign
 * Reporting.
 */
export async function reconnectMetaConnection(id: string): Promise<ActionResult<{ id: string }>> {
  const user = await currentUser();
  if (!user) return { ok: false, error: "ابتدا وارد شوید." };
  const result = await runReconnectMetaConnection(user, id);
  if (result.ok) revalidatePath(PAGE);
  return result.ok ? { ok: true, value: { id: result.value.id } } : result;
}
