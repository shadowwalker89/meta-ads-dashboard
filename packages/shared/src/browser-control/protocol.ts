/**
 * The Browser Control wire protocol — constants shared by the Dashboard (the
 * client) and Browser Control (the server).
 *
 * These live in @repo/shared for the same reason `grant.ts` does: the two
 * processes are separate deployables and must not disagree about a header name
 * or a path. A mismatch would surface as an opaque 401/404 in production
 * rather than as a compile error, so the strings are defined once here instead
 * of being repeated as literals on both sides.
 */

/**
 * Request header carrying the short-lived service grant on Dashboard ->
 * Browser Control calls.
 *
 * A HEADER, not a query parameter, and not a cookie — on purpose:
 *
 *   - query strings land verbatim in nginx access logs and browser history,
 *   - the Dashboard session cookie must never reach the Browser Control
 *     process at all (it is a different trust domain with its own secret),
 *   - headers are excluded from access logging by default.
 */
export const BROWSER_CONTROL_GRANT_HEADER = "x-browser-control-grant";

/**
 * Query parameter carrying the short-lived VIEWER grant on the WebSocket
 * upgrade.
 *
 * A WebSocket handshake cannot carry custom headers from a browser — the
 * `WebSocket` constructor exposes no header option — so the token has to ride
 * in the URL. That is acceptable only because this token is a purpose-built,
 * single-use, connection-scoped artifact and NOT the VNC password; the RFB
 * password never appears in a URL. nginx is additionally configured to log
 * this route without the query string.
 */
export const BROWSER_CONTROL_VIEWER_PARAM = "grant";

/**
 * Routes served by the Browser Control listener, relative to whatever prefix
 * nginx proxies. The `proxy_pass` trailing slash strips the public prefix
 * before the request arrives here.
 *
 * Note what is NOT here: there is no route that accepts a host, a port, a
 * display number or a profile directory from a client. Every backend is
 * resolved server-side from an authorized connection id.
 */
export const BROWSER_CONTROL_ROUTES = {
  /** Start (or reuse) the human browser for an authorized connection. */
  prepare: "/prepare",
  /** Destroy the human browser and display resources for a connection. */
  close: "/close",
  /**
   * Verify an ALREADY OPEN human browser session and capture it for the
   * Collector. Loopback-only like every other control route.
   */
  verify: "/verify",
  /**
   * Collect one ad account's campaign metrics using the connection's ALREADY
   * OPEN, human-authenticated browser session.
   *
   * The Collector never owns a browser: it asks Browser Control to run the
   * collection on a NEW page inside the context a human already signed in to, so
   * one manual Meta login is sufficient for unattended collection. The human's
   * own pages are never navigated and never closed — only the page this route
   * opens. Loopback-only and grant-protected like every other control route.
   */
  collect: "/collect",
  /**
   * Hand an authorized caller the loopback endpoint of this connection's
   * ALREADY OPEN browser, so a separate Collector process can drive a page on it
   * instead of launching and signing into a second browser.
   *
   * This is the seam that keeps ownership where it belongs. Browser Control owns
   * the browser, its display and its lifetime; the Collector owns the page it
   * opens, the export, the parsing and the persistence. Nothing about Meta, ad
   * accounts, campaigns or metrics crosses this boundary — the body carries a
   * connection id and nothing else.
   *
   * The endpoint is a capability reference, not a credential, but Chromium's
   * DevTools endpoint has no authentication of its own, so it is disclosed ONLY
   * to a caller holding a service grant whose subject is this connection, and
   * never to the Dashboard. The caller must `disconnect()` rather than `close()`
   * when finished: closing would destroy the human's session.
   */
  attach: "/attach",
  /** Liveness/readiness probe. Reveals no connection data. */
  status: "/status",
  /** WebSocket upgrade for the noVNC viewer. */
  websocket: "/ws",
} as const;

/** Service grant lifetime. Short: one request, immediately used. */
export const DEFAULT_SERVICE_GRANT_TTL_SECONDS = 30;

/** Clock skew tolerated on service grants, in seconds. */
export const DEFAULT_SERVICE_GRANT_CLOCK_SKEW_SECONDS = 5;

/**
 * Hard ceiling on a service grant's lifetime, enforced by the verifier.
 * Defence in depth: even a leaked signing secret cannot mint a long-lived
 * grant while this is set.
 */
export const MAX_SERVICE_GRANT_LIFETIME_SECONDS = 60;

/**
 * Viewer grant lifetime. This is the window in which a noVNC client must open
 * its WebSocket, so it is short but not instantaneous.
 */
export const DEFAULT_VIEWER_GRANT_TTL_SECONDS = 60;

/** Clock skew tolerated on viewer grants, in seconds. */
export const DEFAULT_VIEWER_GRANT_CLOCK_SKEW_SECONDS = 5;

/**
 * Viewer grants are strictly SINGLE USE: the nonce is burned the first time the
 * WebSocket upgrade accepts it. Re-presenting the same token to open a second
 * viewer connection fails.
 */
export const MAX_VIEWER_GRANT_LIFETIME_SECONDS = 120;

/** Environment variable holding the shared signing secret. */
export const BROWSER_CONTROL_SECRET_ENV = "BROWSER_CONTROL_SECRET";

/** Environment variable selecting the listener address. Loopback by default. */
export const BROWSER_CONTROL_HOST_ENV = "BROWSER_CONTROL_HOST";

/** Environment variable selecting the listener port. */
export const BROWSER_CONTROL_PORT_ENV = "BROWSER_CONTROL_PORT";

/** Default listener port. Loopback-bound, so the number is not exposed. */
export const DEFAULT_BROWSER_CONTROL_PORT = 7443;
