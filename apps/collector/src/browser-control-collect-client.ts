import { chromium, type Browser, type BrowserContext } from "playwright";
import {
  BROWSER_CONTROL_AUDIENCE,
  BROWSER_CONTROL_GRANT_HEADER,
  BROWSER_CONTROL_ROUTES,
  BROWSER_CONTROL_SECRET_ENV,
  DEFAULT_BROWSER_CONTROL_PORT,
  DEFAULT_SERVICE_GRANT_TTL_SECONDS,
  MINIMUM_SIGNING_SECRET_LENGTH,
  signBrowserControlGrant,
  type BrowserControlGrant,
  type MetaConnectionRepository,
} from "@repo/shared";

/**
 * The Collector's side of the Browser Control bridge.
 *
 * WHAT THIS SOLVES
 *
 * Collecting from Meta requires a browser that is signed in. Previously that
 * meant the Collector launched its OWN persistent profile per Meta connection and
 * a human had to sign into each of them — a second login for the same person,
 * per connection, forever. Browser Control already solves the sign-in problem:
 * a super admin opens the connection's browser, logs in once through the
 * dashboard's viewer, and Browser Control keeps that browser alive.
 *
 * So the Collector stops owning a browser. It asks Browser Control — which owns
 * this one — for a way to reach it, attaches over the loopback DevTools endpoint,
 * opens ONE page of its own, exports, parses, persists, and detaches. The human's
 * session and every tab they have open are untouched throughout.
 *
 * THE OWNERSHIP RULE, IN ONE PLACE
 *
 * This file is the only place in the Collector that touches an attached
 * browser. It may connect, read the context, open nothing of its own, and detach.
 * It must NEVER call `browser.newContext()` or `context.close()`. Either would
 * destroy the human's authenticated Meta session plus every tab they have open —
 * catastrophic for a scheduled, unattended job. A dedicated test asserts neither
 * appears here.
 *
 * `browser.close()` IS used, and it is the detach: on a `connectOverCDP`
 * attachment it tears down this client's transport without terminating Chromium.
 * That was measured on this exact Playwright against a real headed browser over
 * three independent runs — same PID and identical DevTools browser id afterwards —
 * not inferred. See the "WHY `browser.close()` IS THE DETACH" comment below.
 *
 * WHY THE GRANT IS MINTED HERE
 *
 * The shared signing secret already exists on both sides and this does not create
 * a second one, a second audience, or a second token format. The grant subject is
 * the connection's `profileId`, so Browser Control can check that the caller is
 * authorised for that exact connection and that the body's connectionId agrees
 * with the signed subject. Reusing the existing audience keeps service and viewer
 * grants mutually non-replayable, which is the property that makes the current
 * model safe.
 *
 * WHY profileId AND NOT MetaConnection.id
 *
 * Browser Control keys its own browser registry by `MetaConnection.profileId`,
 * and it must never learn what a MetaConnection row id is — that would pull the
 * product's domain identity into the browser service. The translation therefore
 * happens here, once, through the normal repository interface:
 *
 *     AdAccount.metaConnectionId -> MetaConnectionRepository.findById()
 *                               -> MetaConnection.profileId -> grant subject
 *
 * Nothing is hard-coded, no raw SQL is involved, and the Dashboard's UI is
 * untouched: "Open Browser / Verify" remains the only human bootstrap.
 */

/** Loopback host, as a literal type: a caller cannot be handed a routable address. */
const LOOPBACK = "127.0.0.1" as const;

/** Mirrors the Dashboard client's per-request timeout. */
const DEFAULT_ATTACH_TIMEOUT_MS = 15_000;

/**
 * Budget for opening a browser session.
 *
 * Longer than the attach budget on purpose, and for a structural reason rather
 * than a hopeful one: `/prepare` does not answer until the session is `ready`,
 * which means a display stack has been spawned and Chromium has launched, loaded
 * its persistent profile and bound its CDP port. 15s is an answer-in-a-hint
 * budget; this is a launch budget.
 *
 * Not configurable. It is a property of how long this machine takes to start a
 * browser, not an operator preference, and adding a knob would only create a way
 * to make unattended collection fail.
 */
const DEFAULT_PREPARE_TIMEOUT_MS = 60_000;

/** The grant travels in a header, never a query string. */
const GRANT_HEADER = BROWSER_CONTROL_GRANT_HEADER;

/** Environment variable naming the Browser Control listener. */
const BROWSER_CONTROL_BASE_URL_ENV = "BROWSER_CONTROL_BASE_URL";

export interface BrowserControlCollectClientDeps {
  metaConnectionRepository: MetaConnectionRepository;
  /** The shared signing secret. Read from the server-side environment only. */
  secret: string;
  /** Browser Control base URL, e.g. `http://127.0.0.1:7443`. */
  baseUrl: string;
  fetch: typeof fetch;
  /** Injectable for tests. Defaults to a `connectOverCDP` to the endpoint. */
  connect?: (endpointUrl: string) => Promise<Browser>;
  now?: () => number;
  nonce?: () => string;
  timeoutMs?: number;
  /**
   * Budget for opening a browser session. Injectable only so a test can assert
   * the deadline without waiting for a real Chromium launch; production uses the
   * constant above.
   */
  prepareTimeoutMs?: number;
}

/**
 * Why an attach could not happen, in terms the Collector can act on.
 *
 * `unreachable` is deliberately distinct from `invalid_state`: the first means
 * Browser Control is not running (an operator problem, worth retrying), the second
 * means no human has opened this connection's browser (needs a human, and must NOT
 * be retried on a timer or it will fail forever).
 */
export type AttachFailure =
  | "unreachable"
  | "unauthenticated"
  | "forbidden"
  | "invalid_state"
  | "unavailable"
  | "malformed_response"
  | "configuration"
  | "unknown_connection"
  | "no_persistent_context";

export class BrowserControlAttachError extends Error {
  readonly reason: AttachFailure;
  /** Whether an unattended retry could plausibly succeed without intervention. */
  readonly retryable: boolean;
  /**
   * The stable error code Browser Control returned, when it returned one.
   *
   * Carried so a caller can act on a SPECIFIC refusal instead of guessing from
   * a status code. `/attach` reports "no browser session is running for this
   * connection" as `409 session_not_ready`, which is materially different from
   * every other 409 and is the one condition this client may act on by opening
   * the browser itself.
   *
   * This is the service's own protocol vocabulary, read from the response body —
   * not a message match. `null` when the failure was transport-level or the
   * body carried no code.
   */
  readonly code: string | null;

  constructor(reason: AttachFailure, detail: string, code: string | null = null) {
    super(detail);
    this.name = "BrowserControlAttachError";
    this.reason = reason;
    this.retryable = reason === "unreachable";
    this.code = code;
  }
}

/**
 * The one `/attach` refusal this client may act on by itself.
 *
 * `/attach` answers `409 session_not_ready` when the connection has no running
 * browser session (`browser-control-http-server.ts`). That is the state the idle
 * reaper leaves behind, and it is recoverable without a human: the profile on
 * disk is intact, so the session can simply be opened again.
 *
 * Every other refusal must still surface. In particular `/attach` uses the SAME
 * 409 status for a display whose CDP endpoint is not reachable, and a general
 * `invalid_state`; both are left alone here on purpose, because opening a
 * browser would not fix either and would turn a clear failure into a slow one.
 */
const ATTACH_NO_SESSION_CODE = "session_not_ready";

/**
 * A borrowed browser: the context to use, and the one teardown that is allowed.
 *
 * Deliberately NOT a bare `BrowserContext`. Handing out the raw context would
 * invite a caller to close it, and closing the borrowed context is precisely the
 * catastrophe this module exists to prevent. The only way to release this handle
 * is `release()`, which detaches the CLIENT and never the browser.
 */
export interface AttachedBrowserSession {
  readonly connectionId: string;
  readonly profileId: string;
  readonly context: BrowserContext;
  /**
   * Detach the Playwright client, leaving Chromium and the human's session
   * running. Idempotent.
   */
  release(): Promise<void>;
}

/**
 * WHY `browser.close()` IS THE DETACH, AND WHY THAT IS SAFE
 *
 * Playwright 1.62.1 has no `Browser.disconnect()` — `disconnect` exists only as
 * the name of the `'disconnected'` EVENT — so `close()` is the only teardown on
 * a handle obtained from `connectOverCDP`.
 *
 * An earlier reading of Playwright's bundle suggested `close()` would relay a
 * DevTools `Browser.close` command and terminate the browser. **That inference
 * was wrong, and it was wrong in the safe direction being abandoned**: it caused
 * this client to refuse to release at all. It was corrected by measurement, not
 * by more reading.
 *
 * Empirically validated on this exact Playwright (1.62.1) against a REAL headed
 * Chromium on a real Xvfb display, three independent runs, owner launching with
 * `launchPersistentContext` + `--remote-debugging-address=127.0.0.1` +
 * `--remote-debugging-port` — i.e. the same topology Browser Control uses:
 *
 *   - a child process attached with `connectOverCDP`, borrowed `contexts()[0]`,
 *     opened exactly one page, closed only that page, then called
 *     `browser.close()` and exited NATURALLY with code 0;
 *   - Chromium survived every time — SAME PID, and an IDENTICAL
 *     `webSocketDebuggerUrl` browser id before and after, which rules out both a
 *     kill and a silent restart;
 *   - the owner's own page still served its marker afterwards;
 *   - a SECOND independent `connectOverCDP` attachment succeeded, saw exactly one
 *     context, read the owner's page, and created and navigated a new page — then
 *     detached the same way, with Chromium still alive.
 *
 * The reason the inference failed: `attemptToGraceouslyCloseBrowser` relays a
 * `Browser.close` to a Playwright *server* process. A CDP attachment has no such
 * server to relay to, so only the local transport is torn down.
 *
 * So `browser.close()` is the detach. It is also the only teardown that lets the
 * one-shot Collector exit naturally: without it the CDP WebSocket keeps the
 * libuv loop referenced (measured: three live `Socket` handles, process still
 * alive 10s after its work finished), and the process would have to be killed
 * rather than exiting on its own.
 *
 * WHAT REMAINS ABSOLUTE
 *
 * `browser.newContext()` and `context.close()` are still forbidden, and a
 * dedicated test asserts this file contains neither. Closing the borrowed
 * context would end the human's authenticated session and every tab they have
 * open. Only the Collector-owned page is ever closed, and that happens in
 * `collectAdAccountOnContext`'s own `finally`.
 */

/** The only shape `/attach` is allowed to answer with. */
function isAttachShape(
  value: unknown
): value is { connectionId: string; endpoint: { host: string; port: number } } {
  if (typeof value !== "object" || value === null) return false;
  const body = value as Record<string, unknown>;
  if (typeof body.connectionId !== "string") return false;
  const endpoint = body.endpoint;
  if (typeof endpoint !== "object" || endpoint === null) return false;
  const { host, port } = endpoint as Record<string, unknown>;
  // The host must be loopback. Anything else is refused by the CLIENT too, not
  // only by the service: a compromised or misconfigured service must not be able
  // to walk the Collector onto a routable debugging port.
  return host === LOOPBACK && typeof port === "number" && Number.isInteger(port) && port > 0;
}

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export class BrowserControlCollectClient {
  constructor(private readonly deps: BrowserControlCollectClientDeps) {}

  /**
   * Attach to the human browser for one Meta connection.
   *
   * Order matters and is deliberate:
   *
   *   1. resolve `metaConnectionId` -> `profileId` through the repository, so the
   *      id never travels anywhere it is not needed;
   *   2. mint a short-lived, single-use grant for that profile;
   *   3. POST `/attach` and structurally validate the answer;
   *   4. connect over CDP and require exactly the one persistent context.
   *
   * WHY STEP 3 MAY REPEAT ONCE
   * --------------------------
   * `/attach` is deliberately the smallest possible capability: it hands out the
   * CDP endpoint of a browser that is ALREADY OPEN and refuses with
   * `session_not_ready` when none is. It does not, and must not, create one —
   * that is a human's decision in the Dashboard, because it costs a full browser
   * and a display stack.
   *
   * The idle reaper changes that balance. A browser closed for being idle has its
   * PERSISTENT profile intact — that is the whole point of the separation — so
   * reopening it is a mechanical act that needs no human and no second login.
   * Without a way to reopen it, every reaped session would turn the next
   * scheduled collection into a failure.
   *
   * So exactly one condition is acted on: `/attach` answering
   * `session_not_ready`. That is the service's own code for "no browser is
   * running for this connection", and it is the only 409 that reopening fixes.
   * Every other failure — unreachable, 401, 403, a CDP endpoint that will not
   * resolve, a capacity refusal, a malformed response — surfaces unchanged.
   *
   * ONE retry, never a loop: the second attach is not re-checked for
   * `session_not_ready`, so a browser that will not stay open cannot spin here.
   *
   * `/prepare` is idempotent for a session that is already ready (it returns
   * `reused: true` without relaunching), so this is safe even under a race with a
   * human opening the browser at the same moment.
   */
  async attach(metaConnectionId: string): Promise<AttachedBrowserSession> {
    const connection = await this.deps.metaConnectionRepository.findById(metaConnectionId);
    if (!connection) {
      throw new BrowserControlAttachError(
        "unknown_connection",
        `Meta connection ${metaConnectionId} does not exist`
      );
    }

    const profileId = connection.profileId;
    let endpoint: string;
    try {
      endpoint = await this.requestAttach(profileId);
    } catch (error) {
      if (!isMissingSession(error)) throw error;
      await this.ensureSession(profileId);
      // Exactly one more attempt. Its outcome — success or failure — is the
      // final answer, and is never examined for `session_not_ready` again.
      endpoint = await this.requestAttach(profileId);
    }
    const browser = await this.connect(endpoint);

    return this.buildSession(connection.id, profileId, browser);
  }

  /**
   * Open the connection's persistent browser session, and report only whether it
   * worked.
   *
   * Deliberately returns nothing: `/prepare` answers with a viewer grant and the
   * VNC password, which exist for the Dashboard's noVNC viewer. The Collector has
   * no viewer, must not hold a remote-display credential it has no use for, and
   * must not let either value reach a log line, an error message or a
   * CollectorJob. The response body is therefore read and discarded; nothing
   * from it is parsed, stored, or returned.
   *
   * The persistent profile is not touched by this: it is the same
   * `connections/<profileId>/` the browser already had, reopened by Chromium.
   * A Meta login that Meta itself has invalidated will not come back from this,
   * and the collection will fail later on the login check, which is the correct
   * place for that to surface.
   *
   * The longer timeout is required and not merely generous: this request blocks
   * until Chromium has launched and the session is ready, which the 15s attach
   * budget does not allow for. No new configuration is introduced for it — this
   * is a compile-time constant like the attach timeout beside it.
   */
  private async ensureSession(profileId: string): Promise<void> {
    const grant = await this.mintGrant(profileId);

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.deps.prepareTimeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS
    );

    let response: Response;
    try {
      response = await this.deps.fetch(
        `${this.deps.baseUrl.replace(/\/+$/, "")}${BROWSER_CONTROL_ROUTES.prepare}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [GRANT_HEADER]: grant,
          },
          // Exactly one field, and it is the SAME profileId this client already
          // resolved for `/attach`. No new identity path is introduced.
          body: JSON.stringify({ connectionId: profileId }),
          signal: controller.signal,
        }
      );
    } catch {
      throw new BrowserControlAttachError(
        "unreachable",
        "Browser Control did not respond while opening this connection's browser"
      );
    } finally {
      clearTimeout(timer);
    }

    // Read once and DISCARD on success: the 200 body carries the viewer grant
    // and the VNC password, which must not be parsed, stored, returned or
    // logged by a client that has no viewer. On failure the same text is read
    // for its error code — a body can only be consumed once, so it is read
    // exactly once here and never assigned to anything.
    const raw = await response.text().catch(() => "");

    if (!response.ok) {
      throw new BrowserControlAttachError(
        failureFor(response.status),
        `Browser Control could not open this connection's browser (status ${response.status})`,
        errorCodeFrom(raw)
      );
    }
  }

  /**
   * Validate and unwrap the attached browser into a borrowable session.
   *
   * Split out so the context-count and ownership invariants are asserted in one
   * place, and so the tests can drive them without a live service.
   */
  private buildSession(
    metaConnectionId: string,
    profileId: string,
    browser: Browser
  ): AttachedBrowserSession {
    let released = false;
    return {
      connectionId: metaConnectionId,
      profileId,
      // `contexts()[0]` is the browser's DEFAULT context, which for a
      // launchPersistentContext browser is the human's own persistent, signed-in
      // profile. It is borrowed.
      context: requireExactlyOneContext(browser, metaConnectionId),
      /**
       * Detach: close this Playwright client's connection to the browser.
       *
       * On a `connectOverCDP` attachment this does NOT terminate Chromium — the
       * same PID and the same DevTools browser id were observed after it, across
       * repeated headed runs. See the module comment for the measurements.
       *
       * Idempotent, and swallow-free: a detach failure is reported, but the
       * caller is already done with the browser, and the connection must not be
       * left locked by a throw from here. The connection-level lock is released
       * by the collector's own `finally`, independently of this call.
       *
       * What is deliberately NOT here, and must never be added:
       * `browser.newContext()` (would create a fresh, unauthenticated context)
       * and `context.close()` (would end the human's session and every open tab).
       * The Collector-owned page is closed by the collection operation itself.
       */
      release: async () => {
        if (released) return;
        released = true;
        await browser.close();
      },
    };
  }

  private async requestAttach(profileId: string): Promise<string> {
    const grant = await this.mintGrant(profileId);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.deps.timeoutMs ?? DEFAULT_ATTACH_TIMEOUT_MS);

    let response: Response;
    try {
      response = await this.deps.fetch(`${this.deps.baseUrl.replace(/\/+$/, "")}${BROWSER_CONTROL_ROUTES.attach}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [GRANT_HEADER]: grant,
        },
        // Exactly one field. The service refuses anything else, and sending
        // anything else here would be a contract violation worth failing on.
        body: JSON.stringify({ connectionId: profileId }),
        signal: controller.signal,
      });
    } catch {
      // Loopback-only service: "unreachable" means it is not running.
      throw new BrowserControlAttachError(
        "unreachable",
        "Browser Control did not respond — the service is not running or not reachable on loopback"
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      // Read once, for the stable error CODE only — never echoed into the
      // message, which is recorded on a CollectorJob and shown to an operator.
      const code = errorCodeFrom(await response.text().catch(() => ""));
      throw new BrowserControlAttachError(
        failureFor(response.status),
        `Browser Control refused the attach with status ${response.status}`,
        code
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(await response.text()) as unknown;
    } catch {
      throw new BrowserControlAttachError(
        "malformed_response",
        "Browser Control returned a body that is not JSON"
      );
    }

    if (!isAttachShape(parsed)) {
      // Covers a non-loopback host, so a misconfigured service cannot steer the
      // Collector onto a routable debugging port.
      throw new BrowserControlAttachError(
        "malformed_response",
        "Browser Control returned an attach response this client will not act on"
      );
    }
    if (parsed.connectionId !== profileId) {
      throw new BrowserControlAttachError(
        "malformed_response",
        "Browser Control returned an endpoint for a different connection than the one requested"
      );
    }

    return `http://${parsed.endpoint.host}:${parsed.endpoint.port}`;
  }

  private async connect(endpointUrl: string): Promise<Browser> {
    try {
      return this.deps.connect
        ? await this.deps.connect(endpointUrl)
        : await chromium.connectOverCDP(endpointUrl);
    } catch {
      // Deliberately does NOT include the endpoint in the message: the URL is a
      // capability reference and CollectorJob messages are operator-visible.
      throw new BrowserControlAttachError(
        "invalid_state",
        "Could not attach to the connection's browser over the DevTools endpoint"
      );
    }
  }

  /**
   * A fresh, single-use, short-lived grant for exactly one request.
   *
   * A new nonce per call is what makes the service's replay store meaningful: two
   * legitimate identical requests are two distinct grants, so neither looks like
   * a replay of the other.
   */
  private async mintGrant(subject: string): Promise<string> {
    const issuedAtSeconds = Math.floor((this.deps.now ?? Date.now)() / 1000);
    const grant: BrowserControlGrant = {
      v: 1,
      sub: subject,
      aud: BROWSER_CONTROL_AUDIENCE,
      iat: issuedAtSeconds,
      exp: issuedAtSeconds + DEFAULT_SERVICE_GRANT_TTL_SECONDS,
      nonce: (this.deps.nonce ?? randomNonce)(),
    };
    return signBrowserControlGrant(grant, this.deps.secret);
  }
}

/**
 * Require the borrowed browser to expose exactly one context, and hand back that
 * one.
 *
 * A persistent browser has a single default context; that is the human's session.
 * More than one would mean this is NOT the persistent browser we think it is, and
 * proceeding could put a collection on somebody else's context. Zero means the
 * browser closed underneath us. Both fail closed rather than guessing — and note
 * that `newContext()` is deliberately never called anywhere in this file: the
 * whole point is to reuse the existing context, not mint a fresh unauthenticated
 * one.
 */
function requireExactlyOneContext(browser: Browser, metaConnectionId: string): BrowserContext {
  const contexts = browser.contexts();
  if (contexts.length !== 1) {
    throw new BrowserControlAttachError(
      "no_persistent_context",
      `Expected exactly one persistent browser context for Meta connection ${metaConnectionId}, found ${contexts.length}`
    );
  }
  return contexts[0];
}

/**
 * True only for the one refusal this client is allowed to act on.
 *
 * Decided on the SERVICE'S OWN error code, never on a status code or a message.
 * `/attach` answers 409 for at least two materially different conditions, and
 * only one of them is fixed by opening the browser.
 */
function isMissingSession(error: unknown): boolean {
  return (
    error instanceof BrowserControlAttachError &&
    error.code === ATTACH_NO_SESSION_CODE
  );
}

/**
 * The stable error code from a refusal body, or null.
 *
 * Structure-checked rather than trusted: a body that is not the documented
 * shape yields null, which every caller treats as "unknown, do not act".
 */
function errorCodeFrom(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as { error?: { code?: unknown } };
    return typeof parsed.error?.code === "string" ? parsed.error.code : null;
  } catch {
    return null;
  }
}

function failureFor(status: number): AttachFailure {
  switch (status) {
    case 401:
      return "unauthenticated";
    case 403:
      return "forbidden";
    case 409:
      return "invalid_state";
    case 501:
      return "unavailable";
    default:
      return "malformed_response";
  }
}

/**
 * Resolve the Collector's bridge configuration from the environment.
 *
 * The signing secret is read HERE and only here, from the process environment.
 * It is never a command-line argument (which would show up in `ps` and in the
 * systemd unit), never logged, never returned to a caller, and never written to
 * the database.
 *
 * Validation produces a message naming the VARIABLE, never its value, so a
 * misconfigured deployment fails at start-up with something actionable instead of
 * turning into a stream of confusing 401s.
 */
export function createBrowserControlCollectClient(
  deps: Omit<BrowserControlCollectClientDeps, "secret" | "baseUrl">,
  env: Record<string, string | undefined> = process.env
): BrowserControlCollectClient {
  const secret = env[BROWSER_CONTROL_SECRET_ENV] ?? "";
  if (secret.length < MINIMUM_SIGNING_SECRET_LENGTH) {
    throw new Error(
      `${BROWSER_CONTROL_SECRET_ENV} must be set to at least ${MINIMUM_SIGNING_SECRET_LENGTH} characters ` +
        "for the Collector to attach to Browser Control"
    );
  }

  const host = env.BROWSER_CONTROL_HOST ?? LOOPBACK;
  if (host !== LOOPBACK && host !== "localhost" && host !== "::1") {
    throw new Error(
      "BROWSER_CONTROL_HOST must be a loopback address for the Collector's browser bridge"
    );
  }

  const port = env.BROWSER_CONTROL_PORT ?? String(DEFAULT_BROWSER_CONTROL_PORT);
  // Validated here rather than left to fail at request time. An unparseable or
  // out-of-range port would otherwise surface as an opaque "unreachable" on the
  // FIRST collection — i.e. as if Browser Control were down — when the real cause
  // is a typo in configuration. Failing at construction names the variable.
  const portNumber = Number(port);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65_535) {
    throw new Error(
      `BROWSER_CONTROL_PORT must be an integer between 1 and 65535 (got ${JSON.stringify(port)})`
    );
  }

  const baseUrl =
    env[BROWSER_CONTROL_BASE_URL_ENV] ?? `http://${host}:${portNumber.toString()}`;

  return new BrowserControlCollectClient({
    ...deps,
    secret,
    baseUrl,
    fetch: deps.fetch ?? ((input, init) => fetch(input, init)),
  });
}
