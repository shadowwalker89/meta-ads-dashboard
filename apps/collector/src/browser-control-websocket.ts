import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { BROWSER_CONTROL_ROUTES, BROWSER_CONTROL_VIEWER_PARAM } from "@repo/shared";
import type { RemoteBrowserDisplayController } from "./remote-browser-display-manager.js";
import type { BrowserControlAuthenticator } from "./browser-control-service-auth.js";
import {
  silentBrowserControlLogger,
  type BrowserControlLogger,
} from "./browser-control-logging.js";

/**
 * The noVNC WebSocket transport.
 *
 * Browser Control is not a VNC server and never pretends to be one. For each
 * connection, `RemoteBrowserDisplayManager` already runs a private websockify
 * that bridges to a private x11vnc. This module is the narrow, authenticated
 * doorway to those existing bridges — it does not implement RFB, does not
 * manage displays, and does not own browser lifetimes.
 *
 * THE CENTRAL SECURITY PROPERTY
 *
 * The client chooses WHICH connection to watch. It never chooses WHERE that
 * connection's backend is.
 *
 *   request path        -> which connection (validated + grant-scoped)
 *   server side         -> getWebSocketEndpoint(connectionId) -> host + port
 *
 * There is no `?host=`, no `?port=`, no `?target=`, no path parameter that
 * looks like an address, and no header that influences the destination. The
 * endpoint comes from the display manager, whose `getWebSocketEndpoint` return
 * type pins `host` to the literal `"127.0.0.1"` — so a client-controlled
 * destination is not merely rejected, it is unrepresentable. That is why this
 * can never become an open WebSocket proxy.
 *
 * A SECOND STRUCTURAL PROPERTY
 *
 * The dependencies below deliberately do NOT include the browser runtime. The
 * type system therefore makes it impossible for this file to destroy a session,
 * which is what guarantees the required lifecycle: closing the noVNC tab, losing
 * the network, or navigating away tears down the VIEWER connection and nothing
 * else. The human browser keeps running until an authorized `close`, or until
 * the owning process shuts down. There is no code path here that could do
 * otherwise, so there is no such code path to get wrong.
 *
 * The viewer grant is single-use and connection-scoped, so the token in the URL
 * authorizes exactly one upgrade of exactly one connection.
 */

/** Only what this transport is allowed to know about a display. */
export interface BrowserControlDisplayResolver {
  getWebSocketEndpoint(connectionId: string): { host: "127.0.0.1"; port: number };
}

export interface BrowserControlWebSocketDeps {
  /** Server-side backend resolution. Never a client-supplied value. */
  readonly displays: BrowserControlDisplayResolver;
  readonly auth: BrowserControlAuthenticator;
  readonly logger?: BrowserControlLogger;
  /**
   * Path prefix to match before the connection id, for deployments that mount
   * the route under nginx without stripping it. Defaults to "" because nginx
   * is configured with a trailing-slash proxy_pass, which strips the prefix.
   */
  readonly pathPrefix?: string;
  /**
   * Records viewer use of a connection so the idle reaper does not close a
   * browser somebody is looking at or driving.
   *
   * Called on upgrade and on every relayed message in either direction, so it
   * reflects interaction rather than mere presence: an operator who left the
   * noVNC tab open and stopped touching it stops refreshing the idle clock.
   *
   * Optional, and it changes nothing else about this module. The reaper is not a
   * dependency here — this file still cannot close a session, by design.
   */
  readonly onActivity?: (connectionId: string) => void;
}

const CONNECTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Sub-protocols requested of websockify, in the viewer's preference order. */
const UPSTREAM_PROTOCOLS = ["binary", "base64"];

/** Refuse to hold an authorized-but-hung upgrade open indefinitely. */
const UPSTREAM_CONNECT_TIMEOUT_MS = 5_000;

export interface BrowserControlWebSocketHandle {
  /** Detach the upgrade listener. Used by the process on shutdown. */
  close(): void;
}

/**
 * Attach the viewer route to an existing HTTP server.
 *
 * Uses the server's `upgrade` event rather than mounting a second listener, so
 * browser control owns exactly one port and the control API and the viewer
 * share a single loopback binding.
 */
export function attachBrowserControlWebSocket(
  server: Server,
  deps: BrowserControlWebSocketDeps
): BrowserControlWebSocketHandle {
  const logger = deps.logger ?? silentBrowserControlLogger();
  const onActivity = deps.onActivity;
  const prefix = deps.pathPrefix ?? "";
  const wss = new WebSocketServer({ noServer: true });

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    void handleUpgrade(request, socket, head);
  };
  server.on("upgrade", onUpgrade);

  async function handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): Promise<void> {
    // NOTE: the socket is deliberately NOT paused here. The http server has
    // already detached its parser, so with no 'data' listener attached the
    // stream stays paused on its own and any bytes the client sends while the
    // upstream connection is being established are buffered rather than lost.
    // Calling pause() explicitly looks equivalent but is not: ws attaches its
    // reader without resuming, so an explicitly paused socket silently stops
    // delivering frames after the handshake completes.

    const connectionId = matchConnectionId(request.url, prefix);
    if (connectionId === null) {
      rejectUpgrade(socket, 404, "not_found");
      return;
    }

    const grant = readViewerGrant(request.url);
    const authorized = await deps.auth.authenticateViewer(grant, connectionId);
    if (!authorized.ok) {
      // 401 for every rejection. The reason is logged as a code only; the
      // token is never logged, and the response body says nothing that would
      // help an attacker distinguish causes.
      logger.warn("browser control viewer refused", { reason: authorized.reason });
      rejectUpgrade(socket, 401, "unauthenticated");
      return;
    }

    // Server-side backend resolution. The only source of a destination.
    let endpoint: { host: "127.0.0.1"; port: number };
    try {
      endpoint = deps.displays.getWebSocketEndpoint(connectionId);
    } catch {
      rejectUpgrade(socket, 404, "unknown_connection");
      return;
    }

    const upstream = await connectUpstream(endpoint, request, socket);
    if (upstream === null) {
      rejectUpgrade(socket, 502, "backend_unavailable");
      return;
    }

    wss.handleUpgrade(request, socket, head, (viewer) => {
      // The viewer is connected and authorized: that is itself activity, so a
      // session cannot be reaped out from under an operator who just opened it,
      // even before they have moved the mouse.
      onActivity?.(connectionId);
      relay(viewer, upstream, connectionId, logger, deps.onActivity);
    });
  }

  function connectUpstream(
    endpoint: { host: "127.0.0.1"; port: number },
    request: IncomingMessage,
    socket: Duplex
  ): Promise<WebSocket | null> {
    return new Promise((resolve) => {
      let settled = false;
      // The viewer asked for a sub-protocol; websockify may select one from
      // the supported set. Asking for the supported set and letting websockify
      // choose, then mirroring its answer, keeps the viewer and the bridge
      // speaking the same dialect.
      const offered = readRequestedProtocols(request);
      const protocols = offered.filter((protocol) => UPSTREAM_PROTOCOLS.includes(protocol));
      const candidates = protocols.length > 0 ? protocols : UPSTREAM_PROTOCOLS;

      const upstream = new WebSocket(
        `ws://${endpoint.host}:${endpoint.port}/websockify`,
        candidates
      );
      upstream.binaryType = "nodebuffer";

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        upstream.terminate();
        resolve(null);
      }, UPSTREAM_CONNECT_TIMEOUT_MS);

      upstream.once("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(upstream);
      });

      upstream.once("error", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null);
      });

      // Nothing is listening, or the display was closed underneath us.
      socket.once("close", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        upstream.terminate();
        resolve(null);
      });
    });
  }

  return {
    close(): void {
      server.removeListener("upgrade", onUpgrade);
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}

/**
 * Extract the connection id from the upgrade path.
 *
 * The path is the ONLY client-supplied routing input, and it identifies a
 * connection — not a network location. It is validated against the same
 * connection-id alphabet the rest of the system uses, so it cannot smuggle a
 * port, a host or any path syntax.
 */
function matchConnectionId(requestUrl: string | undefined, prefix: string): string | null {
  if (!requestUrl) return null;
  let pathname: string;
  try {
    pathname = new URL(requestUrl, "http://browser-control.invalid").pathname;
  } catch {
    return null;
  }
  if (!pathname.startsWith(prefix)) return null;

  const withoutPrefix = pathname.slice(prefix.length);
  const marker = `${BROWSER_CONTROL_ROUTES.websocket}/`;
  if (!withoutPrefix.startsWith(marker)) return null;

  const connectionId = withoutPrefix.slice(marker.length);
  if (!CONNECTION_ID_PATTERN.test(connectionId)) return null;
  return connectionId;
}

/** Read the viewer grant. A token is never accepted from anywhere else. */
function readViewerGrant(requestUrl: string | undefined): string | undefined {
  if (!requestUrl) return undefined;
  try {
    return (
      new URL(requestUrl, "http://browser-control.invalid").searchParams.get(
        BROWSER_CONTROL_VIEWER_PARAM
      ) ?? undefined
    );
  } catch {
    return undefined;
  }
}

function readRequestedProtocols(request: IncomingMessage): string[] {
  const header = request.headers["sec-websocket-protocol"];
  if (typeof header !== "string") return [];
  return header
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

/**
 * Pump bytes in both directions until either side goes away.
 *
 * The viewer and the bridge are peers, not a request/response pair, so the
 * relay is symmetric and purely mechanical. Each direction is torn down when
 * its own side ends, and neither path touches the browser session — see the
 * module note on why the runtime is not a dependency here.
 */
function relay(
  viewer: WebSocket,
  upstream: WebSocket,
  connectionId: string,
  logger: NonNullable<BrowserControlWebSocketDeps["logger"]>,
  onActivity: ((connectionId: string) => void) | undefined
): void {
  const teardownUpstream = (): void => {
    if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
      upstream.close();
    }
  };
  const teardownViewer = (): void => {
    if (viewer.readyState === WebSocket.OPEN || viewer.readyState === WebSocket.CONNECTING) {
      viewer.close();
    }
  };

  // Interaction, not presence. Both directions count: a mouse move produces a
  // viewer→upstream frame, and a page that repaints on its own produces
  // upstream→viewer traffic. Together they approximate "somebody is using this
  // browser" far better than the socket being open does.
  viewer.on("message", (data: RawData, isBinary: boolean) => {
    onActivity?.(connectionId);
    if (upstream.readyState === WebSocket.OPEN) upstream.send(data as Buffer, { binary: isBinary });
  });
  upstream.on("message", (data: RawData, isBinary: boolean) => {
    onActivity?.(connectionId);
    if (viewer.readyState === WebSocket.OPEN) viewer.send(data as Buffer, { binary: isBinary });
  });

  viewer.on("close", () => {
    // Viewer gone. The browser session and its display keep running.
    logger.info("browser control viewer disconnected");
    teardownUpstream();
  });
  viewer.on("error", teardownUpstream);

  upstream.on("close", teardownViewer);
  upstream.on("error", () => {
    logger.warn("browser control viewer backend closed");
    teardownViewer();
  });
}

/**
 * Refuse an upgrade at the HTTP layer.
 *
 * A 101 that then dies is worse for a client than a clean status: noVNC cannot
 * distinguish "denied" from "broken". A real HTTP response is written and the
 * socket destroyed, with a fixed body and no internal detail.
 */
function rejectUpgrade(socket: Duplex, status: number, code: string): void {
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  const body = JSON.stringify({ error: { code } });
  socket.write(
    `HTTP/1.1 ${status} ${statusText(status)}\r\n` +
      "content-type: application/json; charset=utf-8\r\n" +
      `content-length: ${Buffer.byteLength(body)}\r\n` +
      "cache-control: no-store\r\n" +
      "connection: close\r\n" +
      "\r\n" +
      body
  );
  socket.destroy();
}

function statusText(status: number): string {
  switch (status) {
    case 401:
      return "Unauthorized";
    case 404:
      return "Not Found";
    case 502:
      return "Bad Gateway";
    default:
      return "Error";
  }
}
