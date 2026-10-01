import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { BROWSER_CONTROL_GRANT_HEADER, BROWSER_CONTROL_ROUTES } from "@repo/shared";
import type { BrowserControlRuntime } from "./browser-control-runtime.js";
import type { BrowserControlService } from "./browser-control.js";
import type { BrowserControlAuthenticator } from "./browser-control-service-auth.js";
import type { BrowserControlConfig } from "./browser-control-config.js";
import type { ConnectionVerifier } from "./connection-verifier.js";
import type { SessionHandoffStore } from "./session-handoff.js";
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
  readonly runtime: Pick<BrowserControlRuntime, "prepare" | "close" | "verifyConnection">;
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
  /** The Phase 0 credential seam. The only source of the VNC password. */
  readonly credentials: Pick<BrowserControlService, "viewCredential">;
  readonly auth: BrowserControlAuthenticator;
  readonly config: Pick<BrowserControlConfig, "host" | "port">;
  readonly logger?: BrowserControlLogger;
  /** Max accepted request body. Small: the only body is a connection id. */
  readonly maxBodyBytes?: number;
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
} as const;

const MAX_CONNECTION_ID_LENGTH = 128;
const CONNECTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export class BrowserControlHttpServer {
  private readonly deps: BrowserControlServerDeps;
  private readonly logger: BrowserControlLogger;
  private readonly server: Server;
  private listening = false;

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
