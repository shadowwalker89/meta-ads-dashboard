import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { BrowserContext } from "playwright";
import { BROWSER_CONTROL_GRANT_HEADER, BROWSER_CONTROL_ROUTES } from "@repo/shared";
import type { BrowserControlRuntime } from "./browser-control-runtime.js";
import type { BrowserControlService } from "./browser-control.js";
import type { BrowserControlAuthenticator } from "./browser-control-service-auth.js";
import type { BrowserControlConfig } from "./browser-control-config.js";
import type { ConnectionVerifier } from "./connection-verifier.js";
import type { SessionHandoffStore } from "./session-handoff.js";
import type { RemoteBrowserDisplayController } from "./remote-browser-display-manager.js";
import type { RawCampaignMetrics } from "./raw-campaign-metrics.js";
import {
  collectAdAccountOnContext,
  type AdAccountCollectionTarget,
} from "./ad-account-collection.js";
import { getCollectorConfig } from "./config.js";
import {
  silentBrowserControlLogger,
  type BrowserControlLogger,
} from "./browser-control-logging.js";
import {
  attachBrowserControlWebSocket,
  type BrowserControlWebSocketDeps,
  type BrowserControlWebSocketHandle,
} from "./browser-control-websocket.js";

export type { BrowserControlLogger } from "./browser-control-logging.js";

/**
 * The Browser Control HTTP transport.
 *
 * This is the loopback-only door the Dashboard knocks on. Everything about its
 * design is downstream of one fact: it is a separate process holding live
 * credentials and a footgun-adjacent ability to start browsers, so it must be
 * boring, small and unguessable from the outside.
 *
 * The rules it enforces, in order of importance:
 *
 *  1. LOOPBACK ONLY. The bind address is validated in browser-control-config.ts
 *     and this module never listens anywhere else.
 *  2. NO BACKEND PARAMETERS. There is no request field, header or query
 *     parameter for a host, port, display number, profile directory or
 *     websockify endpoint. The only input is a connection identity, and it is
 *     only honoured if it matches the signed grant's subject.
 *  3. CREDENTIALS IN THE BODY. The VNC password is returned in a JSON response
 *     body over the authenticated connection. It is never in a URL, never in a
 *     header, never logged and never persisted.
 *  4. NO SESSION FORWARDING. The Dashboard's own cookie is not accepted,
 *     forwarded or looked at. The signed grant is the only credential.
 *  5. BORING ERRORS. Failures return a status plus a fixed machine code. No
 *     filesystem path, process id, port, display number, password or secret is
 *     ever included — an error body is safe to return to a caller that failed
 *     authorization.
 *
 * Logging goes through an injected `BrowserControlLogger` and only ever
 * receives non-sensitive fields. The grant, the password and the signing secret
 * have no path into it.
 */

/** Status codes this service can return. Closed, and documented per route. */
export type BrowserControlHttpStatus = 400 | 401 | 403 | 404 | 409 | 500;

export interface BrowserControlServerDeps {
  readonly runtime: Pick<
    BrowserControlRuntime,
    "prepare" | "close" | "verifyConnection" | "collectFromConnection" | "getStatus"
  >;
  /**
   * Server-side verification. Optional so a deployment that does not need it
   * can omit it; when absent the /verify route reports that verification is
   * unavailable rather than pretending to succeed.
   */
  readonly verifier?: ConnectionVerifier;
  /**
   * Captured sessions, so a closed connection cannot leave a live handoff
   * behind. Optional: verification is the only thing that writes one.
   */
  readonly handoffs?: SessionHandoffStore;
  /**
   * The display manager, used ONLY by `/attach` to resolve and re-verify a
   * connection's loopback CDP endpoint.
   *
   * Optional so the viewer/verify/collect routes remain constructible without a
   * display stack in tests; when it is absent `/attach` answers 501 rather than
   * inventing an endpoint.
   */
  readonly displays?: RemoteBrowserDisplayController;
  /** The Phase 0 credential seam. The only source of the VNC password. */
  readonly credentials: Pick<BrowserControlService, "viewCredential">;
  readonly auth: BrowserControlAuthenticator;
  readonly config: Pick<BrowserControlConfig, "host" | "port">;
  readonly logger?: BrowserControlLogger;
  /** Max accepted request body. Small: the only body is a connection id. */
  readonly maxBodyBytes?: number;
/**
   * Ceiling on one /collect request. Defaults to 120s; overridable only by
   * the composition root (tests), never by a client.
   */
  readonly collectTimeoutMs?: number;
}

const DEFAULT_MAX_BODY_BYTES = 4 * 1024;

/** Stable, non-revealing error codes returned in the body. */
const ERROR_CODES = {
  malformedRequest: "malformed_request",
  unauthenticated: "unauthenticated",
  forbidden: "forbidden",
  unknownConnection: "unknown_connection",
  invalidState: "invalid_state",
  internal: "internal_error",
  notFound: "not_found",
  methodNotAllowed: "method_not_allowed",
  /**
   * /collect only. Distinct from `invalidState`, which reports that the OWNER
   * cannot accept work at all: these three report that this particular
   * collection could not run, and are separated so an operator can tell "open
   * the browser first" from "another run is already going" from "the export
   * itself broke".
   */
  sessionNotReady: "session_not_ready",
  collectionInProgress: "collection_in_progress",
  collectionFailed: "collection_failed",
} as const;

const MAX_CONNECTION_ID_LENGTH = 128;
const CONNECTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Digits only, which is the shape of every Meta ad account id (`act=` query
 * parameter). Deliberately digits-only rather than a permissive
 * alphanumeric/URL-safe class: this value is concatenated into a report URL, so
 * the narrowest pattern that still admits every real id is the safest one. It
 * is validated here, server-side, and is never used for anything except that URL
 * template — it selects no browser, no display and no profile directory.
 */
const META_AD_ACCOUNT_ID_PATTERN = /^[0-9]{1,32}$/;
const MAX_META_AD_ACCOUNT_ID_LENGTH = 32;

/**
 * Default ceiling on one collection, covering navigation, the login check, the
 * Quick Export download and the CSV parse.
 *
 * The navigation budget alone defaults to 90s (`COLLECTOR_NAVIGATION_TIMEOUT_MS`
 * — Meta's Comet UI is heavy on a small VPS), so this is that budget plus
 * headroom for the export itself rather than an independent guess.
 *
 * This is a ceiling on how long the HTTP REQUEST is allowed to occupy the
 * listener, not a cancellation: the collection itself runs inside
 * `collectAdAccountOnContext`, which owns its page and closes it in its own
 * `finally`. When this deadline fires first the response is already sent, and
 * that inner `finally` still closes the collector page as soon as the underlying
 * work settles. The human's own pages are never involved either way.
 *
 * Overridable per server only so a test can assert the deadline without waiting
 * two minutes for it. It is never client-controlled: there is no request field
 * that reaches it.
 */
const DEFAULT_COLLECT_TIMEOUT_MS = 120_000;

/**
 * Sentinel rejection for the collection deadline.
 *
 * A unique Symbol, not an Error subclass, so the timeout is recognised by
 * IDENTITY (`error === COLLECT_TIMEOUT`) and can never be confused with a real
 * failure that happens to mention timing. It carries no message precisely
 * because nothing may read one: the caller maps it to a fixed code and the
 * response never echoes it.
 */
const COLLECT_TIMEOUT = Symbol("collect_timeout");

export class BrowserControlHttpServer {
  private readonly deps: BrowserControlServerDeps;
  private readonly logger: BrowserControlLogger;
  private readonly server: Server;
  private listening = false;

  /**
   * Connection ids with a collection in flight.
   *
   * Scoped per connection rather than globally: two different connections are
   * two different browsers and genuinely can run at once, and nothing in the
   * collection is shared between them. What must never happen is a SECOND
   * collection against the SAME context — they would race over one Ads Manager
   * tab and one export download, and the loser's rows would be whatever it last
   * managed to read. A Set keyed by the grant-authorized connection id makes
   * that a clean 409 instead of a silent data race.
   *
   * Entries are always released in a `finally`, so a failed or timed-out
   * collection cannot wedge a connection permanently.
   */
  private readonly activeCollections = new Set<string>();

  /**
   * The recorder installed by `setActivityRecorder`, so the routes can report
   * genuine use without holding a reference to the reaper at construction.
   */
  private onActivity: ((connectionId: string) => void) | undefined;

  /**
   * Connections with a collection in flight right now.
   *
   * Read-only, for the idle reaper — which must not close a browser a
   * collection is using. Exposed as an accessor rather than by handing the set
   * out, so the reaper cannot mutate it or keep a reference that could outlive
   * this server.
   *
   * Scope is exactly this set's own semantics: the claim is released when the
   * /collect REQUEST ends, which for the timeout path can be while the inner
   * collection still runs. Absence therefore does not prove the browser is
   * quiescent — which is why /attach, the route production collection actually
   * uses, also records activity.
   */
  hasActiveCollection(connectionId: string): boolean {
    return this.activeCollections.has(connectionId);
  }

  /**
   * Install the activity recorder after construction.
   *
   * A setter rather than a constructor argument because the reaper is built
   * after this server (it needs this server for collection state), and a
   * self-referencing dependency is clearer resolved here than threaded through
   * the composition root as a cycle. Set once at startup; every later call
   * simply replaces the recorder.
   */
  setActivityRecorder(record: ((connectionId: string) => void) | undefined): void {
    this.onActivity = record;
  }

  constructor(deps: BrowserControlServerDeps) {
    this.deps = deps;
    this.logger = deps.logger ?? silentBrowserControlLogger();
    this.server = createServer((request, response) => {
      void this.handle(request, response);
    });
  }

  /**
   * Serve the noVNC viewer route on THIS listener.
   *
   * Deliberately a method rather than a separate server: the control API and
   * the viewer must share one loopback binding, one port and one process, and
   * giving the transport its own listener would create a second, separately
   * configurable exposure point to reason about. It also keeps the underlying
   * `http.Server` private, so nothing outside this class can add routes.
   */
  attachViewerRoute(
    deps: BrowserControlWebSocketDeps
  ): BrowserControlWebSocketHandle {
    return attachBrowserControlWebSocket(this.server, {
      ...deps,
      logger: deps.logger ?? this.logger,
    });
  }

  /** Bound address, or null before listen(). Never a public address. */
  get address(): AddressInfo | null {
    const address = this.server.address();
    return address !== null && typeof address !== "string" ? address : null;
  }

  async listen(): Promise<AddressInfo> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.server.removeListener("error", onError);
        reject(error);
      };
      this.server.once("error", onError);
      // Explicitly loopback: the config layer has already refused any
      // non-loopback host, and this is the second, independent guarantee.
      this.server.listen(this.deps.config.port, this.deps.config.host, () => {
        this.server.removeListener("error", onError);
        resolve();
      });
    });
    this.listening = true;
    const address = this.address;
    if (!address) throw new Error("Browser control listener did not bind");
    this.logger.info("browser control listening", {
      host: address.address,
      port: address.port,
    });
    return address;
  }

  /** Stop accepting, drop keep-alive sockets, and release the port. */
  async close(): Promise<void> {
    if (!this.listening) return;
    this.listening = false;
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    try {
      await this.route(request, response);
    } catch (error) {
      // A thrown handler is an internal fault. Report a fixed code: the
      // message may contain a path, a port or an internal identifier, none of
      // which may cross this boundary.
      this.logger.error("browser control request failed", {
        reason: error instanceof Error ? error.name : "unknown",
      });
      sendJson(response, 500, { error: { code: ERROR_CODES.internal } });
    }
  }

  private async route(
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const url = new URL(request.url ?? "/", "http://browser-control.invalid");
    const path = url.pathname;

    if (path === BROWSER_CONTROL_ROUTES.status) {
      if (request.method !== "GET") {
        return sendJson(response, 405, { error: { code: ERROR_CODES.methodNotAllowed } });
      }
      // Liveness only. Reveals nothing about connections, displays or ports.
      return sendJson(response, 200, { status: "ok" });
    }

    if (path === BROWSER_CONTROL_ROUTES.prepare) {
      return this.handlePrepare(request, response, url);
    }
    if (path === BROWSER_CONTROL_ROUTES.close) {
      return this.handleClose(request, response, url);
    }
    if (path === BROWSER_CONTROL_ROUTES.verify) {
      return this.handleVerify(request, response, url);
    }
    if (path === BROWSER_CONTROL_ROUTES.collect) {
      return this.handleCollect(request, response, url);
    }
    if (path === BROWSER_CONTROL_ROUTES.attach) {
      return this.handleAttach(request, response, url);
    }
    return sendJson(response, 404, { error: { code: ERROR_CODES.notFound } });
  }

  private async handlePrepare(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL
  ): Promise<void> {
    if (request.method !== "POST") {
      return sendJson(response, 405, { error: { code: ERROR_CODES.methodNotAllowed } });
    }
    // No query string is read on this route, and its presence is an explicit
    // error rather than a silent ignore — a client that thinks it can pass
    // parameters here should be told no, loudly, in tests.
    if (url.search !== "") {
      return sendJson(response, 400, { error: { code: ERROR_CODES.malformedRequest } });
    }

    const authorized = await this.authenticate(request, response);
    if (!authorized) return;

    const body = await this.readJsonBody(request, response);
    if (!body) return;
    const connectionId = extractConnectionId(body);
    if (!connectionId) {
      return sendJson(response, 400, { error: { code: ERROR_CODES.malformedRequest } });
    }
    // The SIGNED GRANT is the authority. The body is a restatement of it and
    // must agree; a disagreement means a confused caller, and is refused
    // rather than resolved in favour of either value.
    if (connectionId !== authorized) {
      this.logger.warn("browser control prepare subject mismatch");
      return sendJson(response, 403, { error: { code: ERROR_CODES.forbidden } });
    }

    let session: { connectionId: string; status: string; reused: boolean };
    try {
      session = await this.deps.runtime.prepare(connectionId);
    } catch (error) {
      return this.failRuntime(response, error, "prepare");
    }
    if (session.status !== "ready") {
      return sendJson(response, 409, { error: { code: ERROR_CODES.invalidState } });
    }

    // Opening the browser IS activity. Recorded only after the session is known
    // ready, so a failed prepare never postpones a reap of a session that was
    // already idle.
    this.onActivity?.(connectionId);

    // Credential and viewer grant are read only AFTER the session is ready, so
    // a failed launch never returns a credential for a display that is not
    // there. The password comes from the Phase 0 seam, which is the single
    // source of truth — it is never regenerated and never read off disk.
    let credential: { vncPassword: string };
    try {
      credential = this.deps.credentials.viewCredential(connectionId);
    } catch (error) {
      return this.failRuntime(response, error, "credential");
    }

    const viewer = await this.deps.auth.issueViewerGrant(connectionId);
    this.logger.info("browser control prepared connection", {
      reused: session.reused,
    });
    return sendJson(response, 200, {
      connectionId: session.connectionId,
      reused: session.reused,
      viewer: {
        grant: viewer.grant,
        expiresAt: viewer.expiresAt,
        path: BROWSER_CONTROL_ROUTES.websocket,
      },
      credential,
    });
  }

  private async handleClose(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL
  ): Promise<void> {
    if (request.method !== "POST") {
      return sendJson(response, 405, { error: { code: ERROR_CODES.methodNotAllowed } });
    }
    if (url.search !== "") {
      return sendJson(response, 400, { error: { code: ERROR_CODES.malformedRequest } });
    }

    const authorized = await this.authenticate(request, response);
    if (!authorized) return;

    const body = await this.readJsonBody(request, response);
    if (!body) return;
    const connectionId = extractConnectionId(body);
    if (!connectionId || connectionId !== authorized) {
      return sendJson(response, 403, { error: { code: ERROR_CODES.forbidden } });
    }

    try {
      // Closes the browser and its display resources. This is the ONLY way a
      // viewer disconnect could ever end a session, and it is not: the
      // WebSocket route never calls it.
      await this.deps.runtime.close(connectionId);
      // The captured session described a browser that no longer exists, so it
      // must not remain offerable. Stage 2 therefore cannot act on a handoff
      // for a connection that has been stopped.
      this.deps.handoffs?.delete(connectionId);
    } catch (error) {
      return this.failRuntime(response, error, "close");
    }
    this.logger.info("browser control closed connection");
    return sendJson(response, 200, { connectionId });
  }

  /**
   * Verify an already-open human browser session for an authorized connection.
   *
   * The response carries the outcome and the handoff DESCRIPTOR — identity and
   * timestamps only. The captured cookies, localStorage and IndexedDB stay in
   * the Browser Control process and are never serialised onto this response,
   * so they cannot reach the Dashboard, its client bundle, or a log line. The
   * whole route is loopback-only, like every other control route.
   */
  private async handleVerify(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL
  ): Promise<void> {
    if (request.method !== "POST") {
      return sendJson(response, 405, { error: { code: ERROR_CODES.methodNotAllowed } });
    }
    if (url.search !== "") {
      return sendJson(response, 400, { error: { code: ERROR_CODES.malformedRequest } });
    }

    const authorized = await this.authenticate(request, response);
    if (!authorized) return;

    const body = await this.readJsonBody(request, response);
    if (!body) return;
    // Two distinct failures, matching /prepare: a body we cannot read is
    // malformed (400), whereas a well-formed body naming a different connection
    // than the grant authorizes is a refusal (403).
    const connectionId = extractConnectionId(body);
    if (!connectionId) {
      return sendJson(response, 400, { error: { code: ERROR_CODES.malformedRequest } });
    }
    if (connectionId !== authorized) {
      return sendJson(response, 403, { error: { code: ERROR_CODES.forbidden } });
    }

    const verifier = this.deps.verifier;
    if (!verifier) {
      return sendJson(response, 501, { error: { code: ERROR_CODES.internal } });
    }

    let result: Awaited<ReturnType<ConnectionVerifier["verify"]>>;
    try {
      result = await verifier.verify(connectionId);
    } catch (error) {
      return this.failRuntime(response, error, "verify");
    }

    // An unverified session is a normal, expected outcome, not a transport
    // error: 200 with verified:false. The Dashboard renders that as "not signed
    // in yet" and leaves the browser completely alone.
    //
    // Verifying means an operator or a server-side check is actively using this
    // browser, so it counts as activity for the idle reaper. A failed verify
    // does not: the attempt that threw never reached the browser.
    this.onActivity?.(connectionId);
    this.logger.info("browser control verified connection", {
      verified: result.verified,
      pagesInspected: result.pagesInspected,
    });
    return sendJson(response, 200, {
      verified: result.verified,
      connectionId: result.connectionId,
      pagesInspected: result.pagesInspected,
      ...(result.handoff ? { handoff: result.handoff } : {}),
    });
  }

  /**
   * Collect one ad account's campaign metrics using an ALREADY OPEN human
   * browser session for an authorized connection.
   *
   * This is the route that removes the Collector's own browser. Collection runs
   * on a page opened inside the context the human signed in to, so a single
   * manual Meta login serves both the viewer and unattended collection, and no
   * session material is ever copied out of Browser Control.
   *
   * What this route deliberately does NOT do:
   *
   *   - It does not accept a URL, host, port, display or profile directory. The
   *     report URL is built server-side from a hardcoded Ads Manager base and
   *     the validated `metaAdAccountId`, and the browser is resolved entirely
   *     from the grant-authorized connection id.
   *   - It does not navigate or touch the human's existing pages. The collection
   *     opens its OWN page (`collectAdAccountOnContext` calls `newPage()`) and
   *     closes only that page, in its own `finally`.
   *   - It does not close the context. The browser is borrowed for the duration
   *     of one call and the human keeps every tab they had.
   *   - It does not parse anything into domain numbers. The rows come back as
   *     `RawCampaignMetrics`, exactly as the Collector Provider contract
   *     defines them; turning raw UI strings into metrics is the orchestrator's
   *     job, not a transport's.
   *
   * The response carries campaign ROWS, never HTML, cookies or session state.
   * Failures return a fixed code and nothing else: `collectAdAccountOnContext`
   * throws messages containing a Meta connection id, and those must not cross
   * this boundary any more than a password would. The message is logged
   * server-side instead, where an operator can act on it.
   */
  /**
   * Hand an authorized caller the loopback CDP endpoint of an ALREADY OPEN
   * human browser.
   *
   * This route is deliberately the SMALLEST possible capability: the body is a
   * single `connectionId`, and the response is that id plus a loopback host and
   * port. Browser Control therefore learns nothing about ad accounts,
   * campaigns, metrics or dates — the collection itself happens in the caller's
   * process, on a page the caller opens and closes, in a context it borrows.
   *
   * WHY THE GRANT IS THE ONLY KEY
   *
   * Chromium's DevTools endpoint performs NO authentication of any kind, so the
   * port is effectively a bearer capability. Four things keep that contained,
   * and all four matter:
   *
   *   1. The grant's subject must equal the body's connectionId, or 403. This is
   *      checked BEFORE the endpoint is computed, so a caller can never obtain
   *      another connection's port by naming it.
   *   2. The session must be READY, so a port is never handed out for a browser
   *      that does not exist.
   *   3. The display manager re-verifies the listener is loopback-only at the
   *      moment of disclosure, so a Chromium that bound a routable address is
   *      refused rather than published.
   *   4. The port never appears in a log line and never reaches the Dashboard —
   *      there is no Dashboard caller of this route, and adding one would defeat
   *      the purpose.
   *
   * Errors use fixed codes only. Nothing here echoes an internal message, a
   * profile path or a port.
   */
  private async handleAttach(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL
  ): Promise<void> {
    if (request.method !== "POST") {
      return sendJson(response, 405, { error: { code: ERROR_CODES.methodNotAllowed } });
    }
    if (url.search !== "") {
      return sendJson(response, 400, { error: { code: ERROR_CODES.malformedRequest } });
    }

    const authorized = await this.authenticate(request, response);
    if (!authorized) return;

    const body = await this.readJsonBody(request, response);
    if (!body) return;
    // Exactly one field. A body carrying anything else is a client that has
    // misunderstood the contract, and is refused rather than partially honoured.
    const connectionId = extractAttachBody(body);
    if (!connectionId) {
      return sendJson(response, 400, { error: { code: ERROR_CODES.malformedRequest } });
    }
    if (connectionId !== authorized) {
      this.logger.warn("browser control attach subject mismatch");
      return sendJson(response, 403, { error: { code: ERROR_CODES.forbidden } });
    }

    // READY, not merely present: a port for a browser that is still launching
    // would hand the caller an endpoint that refuses connections.
    if (this.deps.runtime.getStatus(connectionId) !== "ready") {
      return sendJson(response, 409, { error: { code: ERROR_CODES.sessionNotReady } });
    }

    const displays = this.deps.displays;
    if (!displays) {
      return sendJson(response, 501, { error: { code: ERROR_CODES.internal } });
    }

    let endpoint: { host: "127.0.0.1"; port: number };
    try {
      // Re-verify the binding at disclosure time. This is the gate that makes an
      // unauthenticated endpoint safe to hand over: if Chromium is not on
      // loopback, there is no endpoint to give, and refusing here is what stops
      // a signed-in Meta session from being reachable off-host.
      await displays.assertCdpEndpointLoopback(connectionId);
      endpoint = displays.getCdpEndpoint(connectionId);
    } catch {
      // Reason code only — never the underlying message, which can name ports
      // and profile paths.
      this.logger.warn("browser control attach refused", { reason: "cdp_unavailable" });
      return sendJson(response, 409, { error: { code: ERROR_CODES.sessionNotReady } });
    }

    // Deliberately NOT logged: the port is a capability reference.
    //
    // An attach means a collector is about to drive this browser over CDP, so
    // it is activity. Usually the Collector only borrows a session an operator
    // opened. If the idle reaper closed it, `/attach` answers
    // `session_not_ready`; the Collector then POSTs `/prepare` once to reopen
    // the same persistent profile and retries `/attach`
    // (`browser-control-collect-client.ts`). `/prepare` records activity too,
    // once the session is ready, so both the borrow and the recovery path keep
    // the browser fresh.
    this.onActivity?.(connectionId);
    this.logger.info("browser control attach granted");
    return sendJson(response, 200, { connectionId, endpoint });
  }

  /**
   * @deprecated Temporary rollback infrastructure only.
   *
   * This route executes the collection INSIDE the Browser Control process and
   * returns raw rows to a caller that is not wired to anything. That inverts the
   * ownership model: Browser Control is a browser/session owner, and making it
   * the scraping and data layer is what put Meta concepts (metaAdAccountId),
   * CSV handling and the collection deadline inside a process whose job is to
   * hold one authenticated browser. `/attach` replaces it: the Collector drives
   * the browser itself and keeps parsing, orchestration and persistence in the
   * process that owns them.
   *
   * Kept — untouched and unexpanded — until the CDP bridge has been validated
   * end to end against a real campaign, so there is a way back. Delete it in the
   * same change that deletes the retired Collector browser lifecycle.
   */
  private async handleCollect(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL
  ): Promise<void> {
    if (request.method !== "POST") {
      return sendJson(response, 405, { error: { code: ERROR_CODES.methodNotAllowed } });
    }
    // No query string is read on this route. A collection is a POST with a
    // body; anything in the URL is a client that has misunderstood the
    // contract, and it is refused rather than ignored.
    if (url.search !== "") {
      return sendJson(response, 400, { error: { code: ERROR_CODES.malformedRequest } });
    }

    const authorized = await this.authenticate(request, response);
    if (!authorized) return;

    const body = await this.readJsonBody(request, response);
    if (!body) return;
    const parsed = extractCollectBody(body);
    if (!parsed) {
      return sendJson(response, 400, { error: { code: ERROR_CODES.malformedRequest } });
    }
    // As on /prepare and /verify, the SIGNED GRANT is the authority. A body
    // naming a different connection than the grant authorizes is a refusal,
    // never resolved in favour of either value.
    if (parsed.connectionId !== authorized) {
      this.logger.warn("browser control collect subject mismatch");
      return sendJson(response, 403, { error: { code: ERROR_CODES.forbidden } });
    }

    const { connectionId, metaAdAccountId } = parsed;

    // Claim the connection BEFORE any awaiting, so two concurrent requests for
    // the same context cannot both pass this check.
    if (this.activeCollections.has(connectionId)) {
      return sendJson(response, 409, {
        error: { code: ERROR_CODES.collectionInProgress },
      });
    }
    this.activeCollections.add(connectionId);

    let timer: NodeJS.Timeout | undefined;
    try {
      const config = getCollectorConfig();

      // The collection callback is fixed server-side code assembled right here.
      // Nothing in it comes from the request except the two already-validated
      // identifiers, and neither chooses a browser.
      const run = (context: BrowserContext): Promise<RawCampaignMetrics[]> => {
        const target: AdAccountCollectionTarget = {
          // Browser Control serves the CONNECTION, not the internal ad account
          // row it will later be stored against, so it has no internal id and
          // the profile directory is never named. Both fields are used for log
          // correlation and the report URL only. The connection id is taken
          // from the GRANT, never from the body, so a failure message can never
          // name a connection the caller was not authorized for.
          id: metaAdAccountId,
          metaAdAccountId,
          metaConnectionId: connectionId,
        };
        return collectAdAccountOnContext(context, target, {
          buildReportUrl: config.adAccountReportUrl,
          navigationTimeoutMs: config.navigationTimeoutMs,
        });
      };

      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(COLLECT_TIMEOUT),
          this.deps.collectTimeoutMs ?? DEFAULT_COLLECT_TIMEOUT_MS
        );
      });

      let rows: RawCampaignMetrics[];
      try {
        rows = await Promise.race([
          this.deps.runtime.collectFromConnection(connectionId, run),
          timeout,
        ]);
      } catch (error) {
        if (error === COLLECT_TIMEOUT) {
          this.logger.error("browser control collect timed out", { operation: "collect" });
          return sendJson(response, 504, {
            error: { code: ERROR_CODES.collectionFailed },
          });
        }
        // "No session" is classified by OBSERVABLE STATE, not by matching the
        // message the host threw. If the connection is not ready right now, then
        // whatever the failure was, it was a collection without a browser to run
        // in — and that is the one problem an operator can always fix by opening
        // the browser. Asking `getStatus` also closes the race the other way
        // round: a session that disappeared between prepare and collect reports
        // honestly instead of as a mysterious export failure.
        //
        // Deliberately NOT a substring match on the error, which is how internal
        // detail leaks (see failRuntime), and which would break silently the day
        // someone reworded the host's message.
        if (this.deps.runtime.getStatus(connectionId) !== "ready") {
          return sendJson(response, 409, {
            error: { code: ERROR_CODES.sessionNotReady },
          });
        }
        this.logger.error("browser control collect failed", {
          operation: "collect",
          reason: error instanceof Error ? error.name : "unknown",
        });
        return sendJson(response, 500, {
          error: { code: ERROR_CODES.collectionFailed },
        });
      }

      this.logger.info("browser control collected connection", { rows: rows.length });
      return sendJson(response, 200, {
        connectionId,
        metaAdAccountId,
        rows,
      });
    } finally {
      if (timer) clearTimeout(timer);
      // Released in `finally` on every path — success, refusal, timeout and
      // thrown handler alike — so a failed collection cannot leave a connection
      // permanently uncollectable.
      this.activeCollections.delete(connectionId);
    }
  }

  /**
   * Verify the service grant and return the connection it authorizes.
   *
   * Writes the response itself on failure and returns null, so every route
   * gets the "already answered" case for free and cannot accidentally
   * continue after a rejection.
   */
  private async authenticate(
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<string | null> {
    const presented = request.headers[BROWSER_CONTROL_GRANT_HEADER];
    const token = Array.isArray(presented) ? presented[0] : presented;
    const result = await this.deps.auth.authenticateService(token);
    if (result.ok) return result.principal.profileId;

    // A genuine grant for a different audience is authenticated but not
    // permitted here, so it is 403 rather than 401 — a meaningful distinction
    // that tells an operator "the secret is fine, the scope is wrong".
    const status: BrowserControlHttpStatus =
      result.reason === "wrong_audience" ? 403 : 401;
    // Logged as a reason code only. The grant itself is never logged.
    this.logger.warn("browser control request refused", {
      reason: result.reason,
      status,
    });
    sendJson(response, status, {
      error: {
        code:
          status === 403 ? ERROR_CODES.forbidden : ERROR_CODES.unauthenticated,
      },
    });
    return null;
  }

  /** Read and parse a bounded JSON body. Responds and returns null on failure. */
  private async readJsonBody(
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<Record<string, unknown> | null> {
    const limit = this.deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;

    for await (const chunk of request) {
      const buffer = chunk as Buffer;
      size += buffer.length;
      if (size > limit) {
        aborted = true;
        break;
      }
      chunks.push(buffer);
    }
    if (aborted) {
      request.destroy();
      sendJson(response, 400, { error: { code: ERROR_CODES.malformedRequest } });
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch {
      sendJson(response, 400, { error: { code: ERROR_CODES.malformedRequest } });
      return null;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      sendJson(response, 400, { error: { code: ERROR_CODES.malformedRequest } });
      return null;
    }
    return parsed as Record<string, unknown>;
  }

  /**
   * Map a runtime/display failure onto a status without echoing it.
   *
   * The runtime's own vocabulary is deliberately NOT mapped by message: a
   * substring match on an error string is how internal details leak. Instead
   * every failure becomes either "not found" (nothing is running for this
   * connection) or "invalid state" (the owner cannot accept work right now).
   */
  private failRuntime(
    response: ServerResponse,
    error: unknown,
    operation: string
  ): void {
    const name = error instanceof Error ? error.name : "unknown";
    this.logger.error("browser control operation failed", { operation, reason: name });
    sendJson(response, 409, { error: { code: ERROR_CODES.invalidState } });
  }
}

/**
 * Strict body validation.
 *
 * Unknown keys are REJECTED rather than ignored. That is the mechanism which
 * makes "no client-controlled backend" a property of the code rather than a
 * promise: adding `host`, `port` or `display` to a request is not something a
 * future change can do by accident, because this allowlist has to change
 * first — and doing so is a visible, reviewable edit.
 */
function extractConnectionId(body: Record<string, unknown>): string | null {
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "connectionId") return null;
  const value = body.connectionId;
  if (typeof value !== "string") return null;
  if (value.length > MAX_CONNECTION_ID_LENGTH) return null;
  return CONNECTION_ID_PATTERN.test(value) ? value : null;
}

/** A validated /collect request body. */
interface CollectBody {
  readonly connectionId: string;
  readonly metaAdAccountId: string;
}

/**
 * Strict validation for the /collect body, with the SAME discipline as
 * `extractConnectionId` and deliberately kept separate from it.
 *
 * A separate function rather than an extension, because `extractConnectionId` is
 * the validation for the two routes whose ONLY field is a connection id, and its
 * single-key allowlist is what makes "this route takes exactly one field"
 * checkable. Loosening it to also accept `metaAdAccountId` would quietly widen
 * /prepare and /close as well, and those routes have no business accepting an ad
 * account id at all. Two functions, each with its own visible allowlist, keeps
 * every route's accepted shape reviewable in one place.
 *
 * Unknown keys are REJECTED, for the same reason: it makes "this route accepts
 * no client-chosen backend parameter" a property of the code rather than a
 * promise. Adding `host`, `port`, `display` or `url` here would require editing
 * this function first, which makes it a visible, reviewable change.
 *
 * `metaAdAccountId` is digits-only and length-bounded. It selects nothing: it
 * cannot choose a browser, a display or a profile. Its single use is as the
 * `act=` parameter of a server-built Ads Manager URL, so the narrowest pattern
 * that still admits every real Meta account id is also the safest one.
 */
/**
 * The entire `/attach` request body: one connection id and nothing else.
 *
 * Strictly one key, so a caller cannot smuggle a host, port, display, profile
 * directory or ad-account id past a check that only inspects `connectionId`.
 */
function extractAttachBody(body: Record<string, unknown>): string | null {
  const keys = Object.keys(body);
  if (keys.length !== 1 || !keys.includes("connectionId")) return null;
  return extractConnectionId({ connectionId: body.connectionId });
}

function extractCollectBody(body: Record<string, unknown>): CollectBody | null {
  const keys = Object.keys(body);
  if (
    keys.length !== 2 ||
    !keys.includes("connectionId") ||
    !keys.includes("metaAdAccountId")
  ) {
    return null;
  }
  const connectionId = extractConnectionId({ connectionId: body.connectionId });
  if (!connectionId) return null;

  const metaAdAccountId = body.metaAdAccountId;
  if (typeof metaAdAccountId !== "string") return null;
  if (metaAdAccountId.length === 0) return null;
  if (metaAdAccountId.length > MAX_META_AD_ACCOUNT_ID_LENGTH) return null;
  if (!META_AD_ACCOUNT_ID_PATTERN.test(metaAdAccountId)) return null;

  return { connectionId, metaAdAccountId };
}

function sendJson(
  response: ServerResponse,
  status: number,
  payload: unknown
): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}
