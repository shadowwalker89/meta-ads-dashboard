import type { MetaConnection, User } from "@repo/shared";
import { assertCanManageMetaConnections } from "@/lib/meta-connections";
import type { ActionResult } from "@/lib/meta-connections";
import { getRepositories } from "@/lib/db";
import { getAuditService } from "@/lib/audit";
import type { getDatabase } from "@/lib/db";
import {
  buildViewerSocketPath,
  createBrowserControlClient,
  type BrowserControlClient,
  type BrowserControlFailureCode,
  type BrowserControlPrepareResult,
} from "@/lib/browser-control-client";

/**
 * The Dashboard -> Browser Control dispatch seam.
 *
 * This module is the ONLY place the Dashboard asks the Browser Control process
 * to do anything, and it is intentionally the smallest thing that can be
 * correct. The authorization decision is NOT made here — it is composed from
 * the two boundaries that already exist:
 *
 *   requireUser()                    who is asking   (@/lib/access)
 *   assertCanManageMetaConnections() what they may do (@/lib/meta-connections)
 *
 * and is not re-implemented, weakened or duplicated. Adding a second
 * authorization system here would be the single worst outcome available, so
 * this file deliberately contains no role logic of its own.
 *
 * The security-critical property of the whole flow is this:
 *
 *   the caller supplies a MetaConnection ROW id, never a profile id.
 *
 * The profile id that the Collector uses as its connection key is read from
 * that row here, server-side, immediately before dispatch. A caller therefore
 * cannot ask for an arbitrary browser profile: they can only ask for one they
 * are already permitted to manage, by the identifier the Dashboard itself
 * issued. Even a hand-crafted server-action call with a substituted profile id
 * resolves to nothing, because `profileId` is not an accepted input anywhere in
 * this module.
 */

type Db = ReturnType<typeof getDatabase>;

/** Why a dispatch did not happen. Closed set, mapped to Persian for the UI. */
export type BrowserControlDispatchFailure =
  | "unauthenticated"
  | "forbidden"
  | "unknown_connection"
  | "invalid_state"
  | "grant_expired"
  | "unreachable"
  | "unavailable"
  | "internal_error";

/**
 * Human-facing Persian messages, kept in one place so the failure vocabulary
 * and its wording cannot drift apart. Phase 9 renders these; nothing in this
 * phase renders UI.
 */
const FAILURE_MESSAGES: Record<BrowserControlDispatchFailure, string> = {
  unauthenticated: "ابتدا وارد شوید.",
  forbidden: "شما اجازه‌ی مدیریت این اتصال متا را ندارید.",
  unknown_connection: "اتصال متا پیدا نشد.",
  invalid_state: "اتصال متا در وضعیت مناسبی برای باز کردن مرورگر نیست.",
  grant_expired: "درخواست منقضی شده است. دوباره تلاش کنید.",
  unreachable: "سرویس کنترل مرورگر در دسترس نیست.",
  unavailable: "تأیید اتصال در این استقرار در دسترس نیست.",
  internal_error: "خطای غیرمنتظره در سرویس کنترل مرورگر رخ داد.",
};

/**
 * Verification has its OWN user-facing messages rather than reusing the
 * dispatch ones, because "not signed in yet" is the single most likely outcome
 * and deserves an actionable sentence instead of a generic error.
 */
const VERIFY_MESSAGES = {
  notSignedIn: "نشست متا هنوز وارد نشده است. صفحه‌ی Ads Manager را در همان مرورگر باز کنید و دوباره تأیید کنید.",
  noBrowser: "ابتدا مرورگر این اتصال را باز کنید.",
  unavailable: "تأیید اتصال در این استقرار در دسترس نیست.",
} as const;

const GRANT_EXPIRED_CODE: BrowserControlFailureCode = "grant_expired";

export interface PrepareMetaConnectionBrowserDeps {
  /** Injectable so tests never need a real service or a real listener. */
  readonly client?: BrowserControlClient;
  readonly db?: Db;
}

/**
 * Everything a client-side viewer needs, and nothing else.
 *
 * This is the browser-facing shape and it is deliberately narrow. Note what is
 * absent: the Browser Control service secret, the loopback `127.0.0.1:7443`
 * base URL, any websockify or VNC host or port, any display number, any
 * filesystem path. The viewer reaches its backend through the single public
 * `viewerSocketPath`, and Browser Control decides server-side which bridge that
 * path means.
 *
 * `vncPassword` is here only because the RFB handshake needs it and there is no
 * way to complete that handshake without it. It is ephemeral runtime state:
 * never persisted, never logged, never rendered, never placed in a URL.
 */
export interface BrowserViewerTicket {
  readonly metaConnectionId: string;
  /** Human label for the viewer header. */
  readonly connectionName: string;
  /**
   * RELATIVE public path for the viewer WebSocket, including the single-use
   * viewer grant as its query parameter. Resolved against the page origin by
   * the browser, so the public host and scheme are never a server decision.
   */
  readonly viewerSocketPath: string;
  /** Ephemeral RFB credential. In-memory only, for the life of this viewer. */
  readonly vncPassword: string;
  /** True when an already-running human browser was reused. */
  readonly reused: boolean;
  /** ISO instant after which the viewer grant is refused. */
  readonly viewerExpiresAt: string;
}

export interface PreparedBrowserSession {
  readonly metaConnectionId: string;
  /**
   * Display name of the connection, carried from the row this function already
   * read. Present so the viewer header does not need a second repository
   * lookup — resolution of a connection happens exactly once, here.
   */
  readonly connectionName: string;
  /** The Collector-side connection profile. Server-derived, never client input. */
  readonly profileId: string;
  readonly reused: boolean;
  /**
   * Short-lived, single-use, connection-scoped token the noVNC client must
   * present on the WebSocket. NOT the VNC password, and not usable against any
   * other connection.
   */
  readonly viewerGrant: string;
  readonly viewerExpiresAt: string;
  /** Path the viewer connects to, relative to the nginx-proxied prefix. */
  readonly viewerPath: string;
  /**
   * The RFB password for the isolated display. Returned to the caller's server
   * context only, so the next phase can hand it to the browser over the
   * authenticated Dashboard session. It is never placed in a URL, a query
   * parameter, an nginx config value, a process argument or a log line.
   */
  readonly vncPassword: string;
}

/**
 * Prepare (or reuse) the human browser for a MetaConnection, after the caller
 * has been authenticated and authorized.
 *
 * Flow, in order and without shortcuts:
 *
 *   requireUser()                       -> the caller is signed in
 *   assertCanManageMetaConnections()    -> the caller may manage Meta connections
 *   metaConnectionRepository.findById() -> the connection exists
 *   connection.profileId               -> server-derived collector identity
 *   BrowserControlClient.prepare()      -> signed, single-use dispatch
 */
export async function runPrepareMetaConnectionBrowser(
  user: Pick<User, "role">,
  metaConnectionId: string,
  deps: PrepareMetaConnectionBrowserDeps = {}
): Promise<ActionResult<PreparedBrowserSession>> {
  try {
    // Existing authorization boundary — reused, never re-implemented.
    assertCanManageMetaConnections(user);

    if (typeof metaConnectionId !== "string" || metaConnectionId.length === 0) {
      return { ok: false, error: FAILURE_MESSAGES.unknown_connection };
    }

    const { metaConnectionRepository } = getRepositories(deps.db);
    const connection = await metaConnectionRepository.findById(metaConnectionId);
    if (!connection) {
      return { ok: false, error: FAILURE_MESSAGES.unknown_connection };
    }

    // A disconnected connection has no Meta session to drive. Refusing here
    // keeps a dead profile from starting a display that could only ever show a
    // login wall.
    if (connection.status === "disconnected") {
      return { ok: false, error: FAILURE_MESSAGES.invalid_state };
    }

    const client = deps.client ?? createBrowserControlClient();
    const outcome = await client.prepare(connection.profileId);
    if (!outcome.ok) {
      return { ok: false, error: messageFor(outcome.code) };
    }

    // Opening a browser moves the connection into "waiting for a human to sign
    // in", but only while it has not already been verified: re-opening the
    // viewer for an already-verified connection must not walk it back to
    // awaiting_human_login and make the Dashboard look unverified again.
    const { metaConnectionRepository: repo } = getRepositories(deps.db);
    if (connection.provisioningState !== "connected") {
      await repo
        .updateProvisioningState(connection.id, "awaiting_human_login")
        .catch(() => undefined);
    }

    return {
      ok: true,
      value: toPreparedSession(connection.id, connection.name, outcome.value),
    };
  } catch (error) {
    // assertCanManageMetaConnections throws for a non-super_admin. Surface it
    // as a stable authorization failure rather than leaking the thrown text.
    if (error instanceof Error && /فقط مدیر کل/.test(error.message)) {
      return { ok: false, error: FAILURE_MESSAGES.forbidden };
    }
    return { ok: false, error: FAILURE_MESSAGES.internal_error };
  }
}

/**
 * Close the human browser for a MetaConnection.
 *
 * Same authorization and same server-side profile resolution as prepare. Close
 * is idempotent in the runtime, so a repeat is a no-op rather than an error.
 */
export async function runCloseMetaConnectionBrowser(
  user: Pick<User, "role">,
  metaConnectionId: string,
  deps: PrepareMetaConnectionBrowserDeps = {}
): Promise<ActionResult<{ metaConnectionId: string }>> {
  try {
    assertCanManageMetaConnections(user);

    const { metaConnectionRepository } = getRepositories(deps.db);
    const connection = await metaConnectionRepository.findById(metaConnectionId);
    if (!connection) {
      return { ok: false, error: FAILURE_MESSAGES.unknown_connection };
    }

    const client = deps.client ?? createBrowserControlClient();
    const outcome = await client.close(connection.profileId);
    if (!outcome.ok) {
      return { ok: false, error: messageFor(outcome.code) };
    }
    return { ok: true, value: { metaConnectionId: connection.id } };
  } catch (error) {
    if (error instanceof Error && /فقط مدیر کل/.test(error.message)) {
      return { ok: false, error: FAILURE_MESSAGES.forbidden };
    }
    return { ok: false, error: FAILURE_MESSAGES.internal_error };
  }
}

/**
 * Map the service's machine-readable failure onto the localized message.
 *
 * `grant_expired` is special-cased so that a grant that raced an expiry during
 * a double-submit is reported as "try again" rather than as a hard failure —
 * the caller is authorized, only the short-lived artifact was too old.
 */
function messageFor(code: BrowserControlFailureCode): string {
  return FAILURE_MESSAGES[
    code === GRANT_EXPIRED_CODE ? "grant_expired" : (code as BrowserControlDispatchFailure)
  ];
}

function toPreparedSession(
  metaConnectionId: string,
  connectionName: string,
  prepared: BrowserControlPrepareResult
): PreparedBrowserSession {
  return Object.freeze({
    metaConnectionId,
    connectionName,
    profileId: prepared.connectionId,
    reused: prepared.reused,
    viewerGrant: prepared.viewer.grant,
    viewerExpiresAt: prepared.viewer.expiresAt,
    viewerPath: prepared.viewer.path,
    vncPassword: prepared.credential.vncPassword,
  });
}

/**
 * Project a prepared session down to what a client-side viewer is allowed to
 * see, and build the public socket path in the process.
 *
 * Doing the path construction HERE, on the server, is the point: the client
 * component receives a finished relative path and never learns the nginx
 * prefix, the service's internal route, the loopback base URL, or how the two
 * relate. There is consequently nothing in the client for an attacker to
 * redirect — no base URL to override, no prefix to edit, no host or port to
 * supply.
 */
export function toBrowserViewerTicket(input: {
  readonly session: PreparedBrowserSession;
  readonly publicPath?: string;
}): BrowserViewerTicket {
  return Object.freeze({
    metaConnectionId: input.session.metaConnectionId,
    connectionName: input.session.connectionName,
    viewerSocketPath: buildViewerSocketPath({
      viewerPath: input.session.viewerPath,
      connectionId: input.session.profileId,
      grant: input.session.viewerGrant,
      ...(input.publicPath === undefined ? {} : { publicPath: input.publicPath }),
    }),
    vncPassword: input.session.vncPassword,
    reused: input.session.reused,
    viewerExpiresAt: input.session.viewerExpiresAt,
  });
}

/**
 * What the Dashboard is told after a verification attempt.
 *
 * No session material of any kind: only whether the session is live, and the
 * identity/timing of the handoff that Browser Control captured. Cookies,
 * localStorage and IndexedDB never leave the Browser Control process.
 */
export interface MetaConnectionVerification {
  readonly metaConnectionId: string;
  readonly connectionName: string;
  /** True when the open browser session is authenticated. */
  readonly verified: boolean;
  /** True when a handoff was captured (and therefore is `verified`). */
  readonly handoffCaptured: boolean;
  /** When the session was last verified, or null if never. */
  readonly lastVerifiedAt: string | null;
  /** Provisioning state after the attempt. */
  readonly provisioningState: MetaConnection["provisioningState"];
}

/**
 * Verify an already-running human browser session for a MetaConnection.
 *
 * The operator flow this supports: open the browser, sign in to Meta, come
 * back, press Verify. The browser does NOT need to be reopened and the
 * verification does not navigate it — Browser Control inspects the tabs that
 * are already open, so an in-progress login is never interrupted.
 *
 * State transitions (the reason `verifying` is written and then immediately
 * superseded, rather than left behind on a slow or failed attempt):
 *
 *   no browser running        -> stays as-is; nothing is written
 *   press Verify              -> "verifying"
 *   authenticated             -> "connected" + lastVerifiedAt = now
 *   not authenticated         -> "awaiting_human_login", lastVerifiedAt UNCHANGED
 *
 * "Not signed in yet" is a normal outcome and deliberately never maps to
 * "failed", which is reserved for genuine operational faults. And a failed
 * attempt must not erase a previous good `lastVerifiedAt` — the honest reading
 * of that column is "when this was last proven good", not "when we last looked".
 */
export async function runVerifyMetaConnectionBrowser(
  // `id` as well as `role`: the audit actor is typed as Pick<User, "id" | "role">,
  // matching every other Meta Connection operation.
  user: Pick<User, "id" | "role">,
  metaConnectionId: string,
  deps: PrepareMetaConnectionBrowserDeps = {}
): Promise<ActionResult<MetaConnectionVerification>> {
  try {
    // Same existing boundary as every other Meta Connection operation.
    assertCanManageMetaConnections(user);
    if (typeof metaConnectionId !== "string" || metaConnectionId.length === 0) {
      return { ok: false, error: FAILURE_MESSAGES.unknown_connection };
    }

    const { metaConnectionRepository } = getRepositories(deps.db);
    const connection = await metaConnectionRepository.findById(metaConnectionId);
    if (!connection) {
      return { ok: false, error: FAILURE_MESSAGES.unknown_connection };
    }
    if (connection.status === "disconnected") {
      return { ok: false, error: FAILURE_MESSAGES.invalid_state };
    }

    // profileId comes from the row, never from the caller.
    const profileId = connection.profileId;
    const client = deps.client ?? createBrowserControlClient();

    await metaConnectionRepository
      .updateProvisioningState(metaConnectionId, "verifying")
      .catch(() => undefined);

    const outcome = await client.verify(profileId);

    if (!outcome.ok) {
      // An operational failure. Return to awaiting_human_login and leave any
      // previous verification timestamp intact.
      await metaConnectionRepository
        .updateProvisioningState(metaConnectionId, "awaiting_human_login")
        .catch(() => undefined);
      return {
        ok: false,
        error:
          outcome.code === "unavailable"
            ? VERIFY_MESSAGES.unavailable
            : messageFor(outcome.code),
      };
    }

    if (!outcome.value.verified) {
      // No browser is open at all, versus an open browser that is not signed
      // in. Distinguishable, because "open the browser first" is more useful
      // than "sign in first" when there is no browser.
      if (outcome.value.pagesInspected === 0) {
        await metaConnectionRepository
          .updateProvisioningState(metaConnectionId, "awaiting_human_login")
          .catch(() => undefined);
        return { ok: false, error: VERIFY_MESSAGES.noBrowser };
      }
      await metaConnectionRepository
        .updateProvisioningState(metaConnectionId, "awaiting_human_login")
        .catch(() => undefined);
      return { ok: false, error: VERIFY_MESSAGES.notSignedIn };
    }

    // Authenticated. Record the proof and the capture. `lastVerifiedAt` is
    // stamped here — server-side, from the server clock — never accepted from
    // the client and never taken from Browser Control.
    const verifiedAt = new Date();
    const updated = await metaConnectionRepository.updateProvisioningState(
      metaConnectionId,
      "connected",
      verifiedAt
    );

    // Best-effort, matching every other Meta Connection action: a failed audit
    // write must not turn a successful verification into a failure. The payload
    // is the connection and a timestamp — never session material.
    await getAuditService(deps.db)
      .recordMetaConnectionVerified(user, updated, verifiedAt)
      .catch(() => undefined);

    return {
      ok: true,
      value: {
        metaConnectionId: updated.id,
        connectionName: updated.name,
        verified: true,
        handoffCaptured: Boolean(outcome.value.handoff),
        lastVerifiedAt: (updated.lastVerifiedAt ?? verifiedAt).toISOString(),
        provisioningState: updated.provisioningState,
      },
    };
  } catch (error) {
    // An authorization failure is an EXPECTED outcome, so it is reported without
    // being logged as a fault.
    if (error instanceof Error && /فقط مدیر کل/.test(error.message)) {
      return { ok: false, error: FAILURE_MESSAGES.forbidden };
    }
    // Anything else is a genuine fault, so it is logged before being reported as
    // a generic failure. Without this the action was a black hole: the service log
    // said verification succeeded, the UI said internal_error, and nothing
    // anywhere recorded why. Only the error's name and message are logged —
    // never the grant, the descriptor, or any session material, none of which
    // can appear in these failures.
    console.error("[meta-connection] verification failed unexpectedly", {
      metaConnectionId,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });
    return { ok: false, error: FAILURE_MESSAGES.internal_error };
  }
}
