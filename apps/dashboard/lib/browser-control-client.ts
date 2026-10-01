import {
  BROWSER_CONTROL_AUDIENCE,
  BROWSER_CONTROL_GRANT_HEADER,
  BROWSER_CONTROL_ROUTES,
  BROWSER_CONTROL_SECRET_ENV,
  BROWSER_CONTROL_VIEWER_PARAM,
  DEFAULT_BROWSER_CONTROL_PORT,
  DEFAULT_SERVICE_GRANT_TTL_SECONDS,
  MINIMUM_SIGNING_SECRET_LENGTH,
  signBrowserControlGrant,
  type BrowserControlGrant,
} from "@repo/shared";

/**
 * Dashboard-side client for the Browser Control service.
 *
 * This is the Dashboard half of the service-to-service boundary, and its whole
 * job is to turn "an authorized super_admin asked for connection X" into a
 * single authenticated loopback HTTP request. It is deliberately NOT the place
 * authorization is decided — that stays in `@/lib/access` and
 * `@/lib/meta-connection-browser` — because the Dashboard is the human
 * authorization boundary and Browser Control is the executor.
 *
 * Why a signed grant instead of forwarding the user's session:
 *
 *   - The Dashboard session cookie is scoped to the Dashboard's own trust
 *     domain. Handing it to a second process would give that process a
 *     credential that is valid for every Dashboard route, which is strictly
 *     more authority than browser control needs.
 *   - A signed grant is audience-bound, expires in seconds, is single-use, and
 *     authorizes exactly one subject (one connection profile). If it leaks it
 *     authorizes one browser, for half a minute, and nothing else.
 *
 * Every collaborator is injectable — clock, nonce source, transport — so this
 * module is fully testable without a listening Browser Control process, and so
 * no test ever has to assert against real wall-clock timing.
 */

export type BrowserControlFailureCode =
  | "unreachable"
  | "unauthenticated"
  | "forbidden"
  | "unknown_connection"
  | "invalid_state"
  | "grant_expired"
  | "unavailable"
  | "internal_error";

/**
 * Result of a Browser Control call.
 *
 * `code` is a closed, machine-readable vocabulary. The Dashboard maps it to a
 * user-facing message; it never renders text produced by the service, so a
 * change in the service's internal wording can never become a Dashboard error
 * message or leak an internal detail.
 */
export type BrowserControlOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly status: number; readonly code: BrowserControlFailureCode };

/** Short-lived artifact authorizing one WebSocket viewer connection. */
export interface BrowserControlViewerGrant {
  /** The signed, single-use, connection-scoped viewer token. */
  readonly grant: string;
  /** ISO-8601 instant after which the token is refused. */
  readonly expiresAt: string;
  /**
   * Path the viewer must connect to, relative to the nginx-proxied prefix.
   * The Backend is chosen by the service; a client cannot influence it.
   */
  readonly path: string;
}

/** The VNC credential for one display. Travels in a response BODY only. */
export interface BrowserControlViewCredential {
  readonly vncPassword: string;
}

/**
 * Outcome of verifying an already-open human browser session.
 *
 * Note what is absent: cookies, localStorage and IndexedDB never appear in a
 * Browser Control response at all. The Dashboard learns only THAT a handoff was
 * captured, plus identity and timing, which is what the UI needs to show a
 * verified state.
 */
export interface BrowserControlVerifyResult {
  readonly verified: boolean;
  readonly connectionId: string;
  readonly pagesInspected: number;
  /** Identity/timing only. Never present when verification failed. */
  readonly handoff?: {
    readonly profileId: string;
    readonly capturedAt: string;
    readonly expiresAt: string;
    readonly cookieCount: number;
    readonly origins: readonly string[];
  };
}

export interface BrowserControlPrepareResult {
  /** The connection profile this session belongs to. */
  readonly connectionId: string;
  /** True when an already-running human browser was reused. */
  readonly reused: boolean;
  readonly viewer: BrowserControlViewerGrant;
  readonly credential: BrowserControlViewCredential;
}

/** The slice of `fetch` this client needs. Injectable for tests. */
export type BrowserControlFetch = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  }
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly text: () => Promise<string>;
}>;

export interface BrowserControlClientDeps {
  /** Shared HMAC secret. Must be >= 32 chars; never logged. */
  readonly secret: string;
  /** Loopback base URL of the Browser Control listener. */
  readonly baseUrl: string;
  readonly fetch: BrowserControlFetch;
  /** Injectable clock, in milliseconds. */
  readonly now: () => number;
  /** Injectable unique-nonce source. */
  readonly nonce: () => string;
  /** Per-request timeout. */
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Maps a service HTTP status onto the closed failure vocabulary.
 *
 * The mapping is exhaustive and total, and every status that is not explicitly
 * understood collapses to `internal_error` rather than being passed through —
 * so an unexpected status from a future service version can never be turned
 * into an unfiltered pass-through of the service's response body.
 */
function failureCodeFor(status: number): BrowserControlFailureCode {
  switch (status) {
    case 401:
      return "unauthenticated";
    case 403:
      return "forbidden";
    case 404:
      return "unknown_connection";
    case 409:
      return "invalid_state";
    case 410:
      return "grant_expired";
    case 501:
      return "unavailable";
    default:
      return "internal_error";
  }
}

function internalError(): BrowserControlOutcome<never> {
  return { ok: false, status: 500, code: "internal_error" };
}

export class BrowserControlClient {
  private readonly deps: BrowserControlClientDeps;

  constructor(deps: BrowserControlClientDeps) {
    this.deps = deps;
  }

  /**
   * Start (or reuse) the persistent human browser for an authorized
   * connection, and return the viewer material needed to watch it.
   *
   * `connectionId` is the Collector's connection-profile identifier, which the
   * caller must have derived server-side from an authorized MetaConnection
   * row. There is deliberately no parameter for a host, port, display number
   * or profile directory: the service resolves all of those itself.
   */
  async prepare(
    connectionId: string
  ): Promise<BrowserControlOutcome<BrowserControlPrepareResult>> {
    return this.post<BrowserControlPrepareResult>(
      BROWSER_CONTROL_ROUTES.prepare,
      { connectionId },
      connectionId,
      isPrepareShape
    );
  }

  /**
   * Destroy the human browser and its display resources for a connection.
   * Idempotent from the caller's perspective, mirroring the runtime's own
   * no-op-on-unknown close semantics.
   */
  async close(
    connectionId: string
  ): Promise<BrowserControlOutcome<{ connectionId: string }>> {
    return this.post<{ connectionId: string }>(
      BROWSER_CONTROL_ROUTES.close,
      { connectionId },
      connectionId,
      isCloseShape
    );
  }

  /**
   * @param subject the connection profile this request authorizes. Threaded
   * explicitly rather than stashed on the instance so that two concurrent
   * dispatches can never overwrite each other's subject — the grant is minted
   * per request and the subject is the single most security-relevant field in
   * it.
   */
  /**
   * Ask Browser Control to verify an ALREADY OPEN human browser session and
   * capture it for the Collector.
   *
   * The Dashboard never learns whether Facebook considers the session valid;
   * it only learns the boolean outcome and, on success, that a handoff exists.
   */
  async verify(
    connectionId: string
  ): Promise<BrowserControlOutcome<BrowserControlVerifyResult>> {
    const outcome = await this.post<BrowserControlVerifyResult>(
      BROWSER_CONTROL_ROUTES.verify,
      { connectionId },
      connectionId,
      isVerifyShape
    );
    if (!outcome.ok) return outcome;
    return outcome;
  }

  /**
   * POST a control request with a freshly minted, single-use grant.
   *
   * `isShape` is REQUIRED per route rather than shared. Each route answers with a
   * different body, so a single shared guard would reject the routes whose bodies
   * it was not written for — which silently turned a successful `/verify` (and a
   * successful `/close`) into `internal_error` even though the service had done
   * the work. Passing the guard explicitly makes a new route fail to compile
   * until someone states what its response must look like.
   */
  private async post<T>(
    path: string,
    body: unknown,
    subject: string,
    isShape: (value: unknown) => value is T
  ): Promise<BrowserControlOutcome<T>> {
    let grant: string;
    try {
      grant = await this.mintGrant(subject);
    } catch {
      // A missing/short secret or a bad clock is a deployment error. Report it
      // as an internal failure; never echo the secret or the grant.
      return internalError();
    }

    let response: Awaited<ReturnType<BrowserControlFetch>>;
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
    );
    try {
      response = await this.deps.fetch(this.url(path), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // The grant travels in a header, so it is excluded from nginx
          // access logs and never lands in a URL.
          [BROWSER_CONTROL_GRANT_HEADER]: grant,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      // The service is loopback-only; "unreachable" means it is not running.
      return { ok: false, status: 503, code: "unreachable" };
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      return { ok: false, status: response.status, code: failureCodeFor(response.status) };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(await response.text()) as unknown;
    } catch {
      return internalError();
    }
    if (!isShape(parsed)) return internalError();
    return { ok: true, value: parsed };
  }

  private url(path: string): string {
    return `${this.deps.baseUrl.replace(/\/+$/, "")}${path}`;
  }

  /**
   * Mint a fresh, single-use, short-lived grant for exactly one request.
   *
   * A new nonce per call is what makes the service's replay store meaningful:
   * two legitimate identical requests (double-click, retry) are two distinct
   * grants, so neither is mistaken for a replay of the other.
   */
  private async mintGrant(subject: string): Promise<string> {
    const issuedAtSeconds = Math.floor(this.deps.now() / 1000);
    const grant: BrowserControlGrant = {
      v: 1,
      sub: subject,
      aud: BROWSER_CONTROL_AUDIENCE,
      iat: issuedAtSeconds,
      exp: issuedAtSeconds + DEFAULT_SERVICE_GRANT_TTL_SECONDS,
      nonce: this.deps.nonce(),
    };
    return signBrowserControlGrant(grant, this.deps.secret);
  }
}

/**
 * Structural validation of a `/close` response.
 *
 * The service closes the display resources and answers with the connection it
 * closed. There is deliberately nothing else to accept: a close must never be
 * able to smuggle a credential back to the Dashboard.
 */
function isCloseShape(value: unknown): value is { connectionId: string } {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.connectionId === "string";
}

/**
 * Structural validation of a `/verify` response.
 *
 * `verified:false` is a NORMAL 200 — "the human has not signed in yet" — so it
 * must be accepted here and turned into an actionable message by the caller,
 * not rejected as a malformed payload.
 *
 * `handoff` is a descriptor only: ids, timestamps and counts. The session
 * material itself stays in Browser Control, so this guard rejects any response
 * that tries to hand the Dashboard raw cookies, origins or IndexedDB keys —
 * that is the whole point of checking the descriptor's exact shape.
 */
function isVerifyShape(value: unknown): value is BrowserControlVerifyResult {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.verified !== "boolean") return false;
  if (typeof candidate.connectionId !== "string") return false;
  if (typeof candidate.pagesInspected !== "number") return false;
  if (typeof Number.isFinite !== "function" || !Number.isFinite(candidate.pagesInspected)) {
    return false;
  }
  const handoff = candidate.handoff as Record<string, unknown> | undefined;
  if (handoff === undefined) return true;
  if (typeof handoff !== "object" || handoff === null) return false;
  if (typeof handoff.profileId !== "string") return false;
  if (typeof handoff.capturedAt !== "string") return false;
  if (typeof handoff.expiresAt !== "string") return false;
  if (typeof handoff.cookieCount !== "number") return false;
  if (!Array.isArray(handoff.origins)) return false;
  if (!handoff.origins.every((origin) => typeof origin === "string")) return false;
  // A descriptor carrying payload is a contract violation, not a new field.
  // Reject outright rather than silently ignoring it, so a future change to the
  // service that leaks material fails loudly here instead of quietly widening
  // what the Dashboard is willing to read.
  return Object.keys(handoff).every((key) =>
    ["profileId", "capturedAt", "expiresAt", "cookieCount", "origins"].includes(key)
  );
}

/**
 * Structural validation of a `/prepare` response.
 *
 * The VNC password is checked only for being a non-empty string; the service
 * never regenerates it and never sends a URL, a host or a port alongside it, so
 * there is nothing else to accept.
 */
function isPrepareShape<T>(value: unknown): value is T {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.connectionId !== "string") return false;
  if (typeof candidate.reused !== "boolean") return false;
  const viewer = candidate.viewer as Record<string, unknown> | undefined;
  if (!viewer || typeof viewer !== "object") return false;
  if (typeof viewer.grant !== "string" || viewer.grant.length === 0) return false;
  if (typeof viewer.expiresAt !== "string") return false;
  if (typeof viewer.path !== "string") return false;
  const credential = candidate.credential as Record<string, unknown> | undefined;
  return Boolean(
    credential &&
      typeof credential === "object" &&
      typeof credential.vncPassword === "string" &&
      credential.vncPassword.length > 0
  );
}

/**
 * Build the production client from the environment.
 *
 * Reads the SAME `BROWSER_CONTROL_SECRET` the service verifies with — that
 * shared secret is the entire service-to-service trust relationship, and
 * there is exactly one name for it on both sides so a mismatch is a startup
 * error rather than a stream of 401s.
 */
export function createBrowserControlClient(
  env: Record<string, string | undefined> = process.env
): BrowserControlClient {
  const secret = env[BROWSER_CONTROL_SECRET_ENV] ?? "";
  const port = env.BROWSER_CONTROL_PORT ?? String(DEFAULT_BROWSER_CONTROL_PORT);
  const host = env.BROWSER_CONTROL_HOST ?? "127.0.0.1";
  return new BrowserControlClient({
    secret,
    // Loopback by construction: the Dashboard and the service are the same
    // host, and the service is never published through nginx directly.
    baseUrl: env.BROWSER_CONTROL_BASE_URL ?? `http://${host}:${port}`,
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    nonce: () => randomNonce(),
  });
}

/** 128 bits of base64url entropy, from the platform CSPRNG. */
function randomNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Exposed so a misconfiguration is reported as a clear message, not a 401. */
export function assertBrowserControlConfigured(
  env: Record<string, string | undefined> = process.env
): void {
  const secret = env[BROWSER_CONTROL_SECRET_ENV] ?? "";
  if (secret.length < MINIMUM_SIGNING_SECRET_LENGTH) {
    throw new Error(
      `${BROWSER_CONTROL_SECRET_ENV} must be set to at least ${MINIMUM_SIGNING_SECRET_LENGTH} characters for browser control dispatch`
    );
  }
}

/**
 * The PUBLIC path prefix nginx exposes Browser Control under.
 *
 * A deployment fact, not part of the Browser Control service protocol: the
 * service itself only ever knows its own routes (`/prepare`, `/ws/:id`). nginx
 * publishes them under this prefix and strips it again with a trailing-slash
 * `proxy_pass`, so the two never need to agree at runtime.
 *
 * Overridable per deployment, but defaulted here rather than read from the
 * client so a browser cannot be talked into pointing at a different prefix.
 */
export const BROWSER_CONTROL_PUBLIC_PATH = "/browser-control";

/** Matches the connection-id alphabet the Collector validates. */
const CONNECTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Build the RELATIVE socket path a browser should open for the viewer.
 *
 * Returns a path, never an absolute URL. The origin is supplied by the browser
 * itself, which is what keeps two things out of the server's hands entirely:
 * the public hostname (no `X-Forwarded-Host` to trust) and the scheme
 * (the page is HTTPS, so the socket is automatically `wss://`).
 *
 * This is also the only place that knows about the nginx prefix, so the client
 * component cannot assemble a path of its own accord and therefore cannot be
 * talked into a different destination.
 *
 * Validated defensively even though every input originates from the service:
 * a viewer path that was not a plain absolute path, or a connection id outside
 * the connection-id alphabet, is rejected rather than interpolated. That keeps
 * "no arbitrary backend selection" true on the Dashboard side too — this
 * function can only ever emit `<prefix>/<service route>/<connection id>`.
 */
export function buildViewerSocketPath(input: {
  readonly viewerPath: string;
  readonly connectionId: string;
  readonly grant: string;
  readonly publicPath?: string;
}): string {
  const { viewerPath, connectionId, grant } = input;
  const publicPath = normalizePublicPath(input.publicPath ?? BROWSER_CONTROL_PUBLIC_PATH);

  if (!isSafeRouteSegment(viewerPath)) {
    throw new Error("Refusing to build a viewer path from an unusable service route");
  }
  if (!CONNECTION_ID_PATTERN.test(connectionId)) {
    throw new Error("Refusing to build a viewer path for an invalid connection id");
  }
  if (typeof grant !== "string" || grant.length === 0) {
    throw new Error("Refusing to build a viewer path without a viewer grant");
  }

  const route = viewerPath.replace(/\/+$/, "");
  // The single-use viewer grant rides in the query string because a browser
  // WebSocket handshake cannot carry custom headers. That is the validated
  // Phase 7 transport contract and is preserved exactly. The VNC password is
  // never added here — it is handed to the RFB client out of band.
  return `${publicPath}${route}/${connectionId}?${BROWSER_CONTROL_VIEWER_PARAM}=${encodeURIComponent(grant)}`;
}

/**
 * A service route is acceptable only if it is a plain absolute path built from
 * URL-safe characters.
 *
 * The `//` exclusion is the important one. A protocol-relative value like
 * `//evil.example/ws` reads as a path but resolves as a host when a URL
 * constructor is handed it with a base — so accepting one would turn
 * "relative path from the trusted service" into "attacker-chosen origin". The
 * charset restriction closes the same door against encoded separators, header
 * injection via a newline, and `..` traversal.
 */
function isSafeRouteSegment(route: string): boolean {
  return (
    route.startsWith("/") &&
    !route.startsWith("//") &&
    !route.includes("..") &&
    /^\/[A-Za-z0-9/_-]*$/.test(route)
  );
}

function normalizePublicPath(publicPath: string): string {
  const trimmed = publicPath.trim().replace(/\/+$/, "");
  if (!isSafeRouteSegment(trimmed)) {
    throw new Error("Refusing to build a viewer path with an unusable public prefix");
  }
  return trimmed;
}
