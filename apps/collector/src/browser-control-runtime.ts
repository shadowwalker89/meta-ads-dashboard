import type { BrowserContext } from "playwright";
import type { ConnectionSessionStatus } from "./browser-session-manager.js";

/**
 * Browser Control Runtime — the persistent browser owner.
 *
 * The Collector (apps/collector/src/index.ts) is a ONE-SHOT batch process: it
 * builds a BrowserSessionManager, runs due collections, calls shutdown() in a
 * finally block and exits. That lifecycle can never own a human browser,
 * because the process it lives in is gone before anyone could look at one.
 *
 * This runtime is the missing seam. It is a long-lived OWNER: one
 * BrowserSessionManager, created once, that keeps per-connection human browser
 * sessions alive until an explicit close() or shutdown(). Nothing here decides
 * WHO may ask for a browser — the Dashboard remains the authentication and
 * authorization boundary — and nothing here speaks a protocol. It only owns
 * lifetimes.
 *
 * Dependency direction (the transport that comes later sits on top):
 *
 *   future authenticated transport (HTTP/WebSocket, out of scope)
 *              ↓
 *   BrowserControlRuntime.start / prepare / close / shutdown
 *              ↓
 *   BrowserSessionHost          (the narrow port, below)
 *              ↓
 *   BrowserSessionManager       (owns contexts + display manager)
 *              ↓
 *   Playwright / Xvfb / x11vnc / websockify
 *
 * The transport never needs to know about Playwright, Chromium launch
 * arguments, X11, VNC ports, websockify or process ids: it only ever sees a
 * connection id and a status. That isolation is what BrowserSessionHost buys.
 *
 * Retained BrowserSessionManager semantics — this runtime deliberately does
 * NOT reinvent them, it only makes them deterministic at the owner level:
 *
 *   - prepare(A) on an already-ready A REUSES the existing session and returns
 *     the same status; it never launches a second browser for A.
 *   - concurrent prepare(A) calls share one in-flight launch.
 *   - close(A) for an unknown, already-stopped or already-closed A is a
 *     NO-OP, not an error. A transport may retry or repeat a close freely.
 *   - a failed prepare releases the partially allocated display and browser
 *     context and leaves no active session (the session host does this; the
 *     runtime additionally forces a best-effort close so the owner can never
 *     keep a half-built session).
 *   - shutdown() is idempotent and closes the session host exactly once.
 *
 * Owner-level determinism this layer DOES add, because the host alone cannot
 * guarantee it:
 *
 *   - lifecycle calls before start() are rejected instead of implicitly
 *     creating a session host.
 *   - lifecycle calls after shutdown() are rejected, and shutdown() itself
 *     stays callable (and is a no-op), so SIGINT-then-SIGTERM is safe.
 *   - the host is dropped synchronously when shutdown() begins, so a
 *     concurrent prepare() during teardown is refused rather than racing a
 *     half-closed host.
 *
 * This phase deliberately does NOT do — all later phases, each reviewed on its
 * own: HTTP/WS endpoints, noVNC, authentication, bearer tokens, systemd unit
 * installation, scheduling, or anything about Meta scraping. See also
 * browser-control.ts, which is the separate in-process credential seam.
 */

/** Lifecycle state of the owner itself. */
export type BrowserControlRuntimeState = "created" | "running" | "stopped";

/**
 * The only thing the runtime needs from a session host. BrowserSessionManager
 * satisfies it structurally; a test — or a future remote implementation — can
 * satisfy it with a plain object. This is the seam that keeps Playwright out
 * of the transport layer, and it is why the runtime is unit-testable with no
 * Chromium, no X server, no x11vnc, no websockify and no open port.
 *
 * Every member already exists on BrowserSessionManager. This interface only
 * narrows the surface the owner depends on; it adds no behaviour and changes
 * no signature there.
 */
export interface BrowserSessionHost {
  prepare(
    connectionId: string,
    options: { mode: "human" }
  ): Promise<ConnectionSessionStatus>;
  getStatus(connectionId: string): ConnectionSessionStatus;
  close(connectionId: string): Promise<void>;
  closeAll(): Promise<void>;
  shutdown(): Promise<void>;
  /**
   * Runs a verification callback against the live context for one connection.
   *
   * Added for Meta Connection verification, and shaped to keep the boundary this
   * file exists to protect. The host does NOT expose a `Page` or a
   * `BrowserContext`: it exposes a single, purpose-named operation that hands
   * the context to a server-side callback and returns whatever that callback
   * chooses to return.
   *
   * Why that indirection instead of a plain `getContext`:
   *
   *   - The callback is a fixed piece of server code (the verifier). It is not
   *     supplied by an HTTP request, a query parameter, or the Dashboard, so
   *     there is no path from a caller to "run arbitrary code against the
   *     browser".
   *   - The result type is chosen by the verifier and is a plain data shape
   *     with no session material, so nothing sensitive can be returned by
   *     accident and none can reach the transport.
   *   - Transports still never see a Playwright type: they call
   *     `runtime.verifyConnection(...)`, not this.
   *
   * Contract: the callback must not close the context, must not navigate, and
   * must not outlive the call. It is awaited synchronously.
   */
  verifyConnection?<T>(
    connectionId: string,
    inspect: (context: BrowserContext) => Promise<T>
  ): Promise<T>;
  /**
   * Runs a server-side collection against the live, human-signed-in context for
   * one connection.
   *
   * Same narrow-port shape as `verifyConnection`, and for the same reason: the
   * host does not expose a `Page` or a `BrowserContext` to a transport. It
   * exposes one purpose-named operation that lends the context to fixed server
   * code and gets back plain data.
   *
   * The callback contract is deliberately STRICTER here than for verification,
   * because collection writes to the browser where verification only reads. A
   * `run` callback:
   *
   *   - MAY call `context.newPage()`,
   *   - MUST close every page it creates in a `finally` block,
   *   - MUST NOT close the context — it is borrowed from the human, not owned,
   *   - MUST NOT navigate or interact with pages that already existed,
   *   - MUST NOT outlive the call.
   *
   * Optional for the same reason `verifyConnection` is: a host that cannot
   * collect must say so rather than pretend, and the runtime turns its absence
   * into a clear error instead of a silent no-op.
   */
  collectFromConnection?<T>(
    connectionId: string,
    run: (context: BrowserContext) => Promise<T>
  ): Promise<T>;
}

export interface BrowserControlRuntimeDeps {
  /**
   * Creates the one long-lived session host. Called exactly once, from
   * start(); a factory (rather than an instance) is what lets the runtime own
   * the host's lifetime and lets tests inject a fake.
   */
  createSessionHost: () => BrowserSessionHost;
}

/** Read-only result of a successful prepare(). */
export interface BrowserControlSession {
  readonly connectionId: string;
  readonly status: ConnectionSessionStatus;
  /**
   * True when the session already existed and was reused, so a transport can
   * tell "I started a browser" from "that browser was already running".
   */
  readonly reused: boolean;
}

const STOPPED_MESSAGE = "Browser control runtime has shut down";

export class BrowserControlRuntime {
  private host: BrowserSessionHost | null = null;
  private state: BrowserControlRuntimeState = "created";
  private readonly active = new Set<string>();
  private shutdownPromise: Promise<void> | null = null;

  constructor(private readonly deps: BrowserControlRuntimeDeps) {}

  get runtimeState(): BrowserControlRuntimeState {
    return this.state;
  }

  /** Connection ids this owner currently holds a ready session for. */
  get activeConnectionIds(): readonly string[] {
    return [...this.active];
  }

  /**
   * Become the owner: create the one long-lived session host and accept
   * lifecycle work.
   *
   * Idempotent: calling it again returns without creating a second host, so a
   * process entrypoint may call it defensively. After shutdown() it throws —
   * a stopped owner never silently restarts, because its display resources
   * are already gone.
   */
  async start(): Promise<void> {
    if (this.shutdownPromise) throw new Error(STOPPED_MESSAGE);
    if (this.host) return;
    this.host = this.deps.createSessionHost();
    this.state = "running";
  }

  /**
   * Create (or reuse) the persistent human browser session for a connection,
   * and KEEP IT ALIVE. This is the core difference from the Collector
   * lifecycle, where the session dies with the process.
   *
   * The session stays up until close(connectionId) or shutdown(). The runtime
   * never closes a session on this caller's behalf.
   *
   * Errors from the host propagate unchanged (invalid connection identifier,
   * launch failure, display allocation failure) so a later transport can map
   * them without this layer inventing new vocabulary.
   */
  async prepare(connectionId: string): Promise<BrowserControlSession> {
    const host = this.requireHost("prepare");
    const reused = host.getStatus(connectionId) === "ready";
    try {
      const status = await host.prepare(connectionId, { mode: "human" });
      if (status === "ready") this.active.add(connectionId);
      else this.active.delete(connectionId);
      return Object.freeze({ connectionId, status, reused });
    } catch (error) {
      await this.releaseFailedPrepare(connectionId, host);
      throw error;
    }
  }

  /**
   * Inspect a connection's live browser context for verification, via the
   * narrow host seam described on `BrowserSessionHost.verifyConnection`.
   *
   * Used only by the server-side verifier. No transport, and certainly no
   * Dashboard-supplied value, ever reaches the `inspect` callback.
   */
  async verifyConnection<T>(
    connectionId: string,
    inspect: (context: BrowserContext) => Promise<T>
  ): Promise<T> {
    const host = this.requireHost("verifyConnection");
    if (!host.verifyConnection) {
      throw new Error("This browser session host cannot verify connections");
    }
    return host.verifyConnection(connectionId, inspect);
  }

  /**
   * Collect campaign metrics using a connection's live human browser session,
   * via the narrow host seam described on `BrowserSessionHost`.
   *
   * This is what makes ONE manual Meta login sufficient for unattended
   * collection: the Collector asks the owner of the signed-in browser to run the
   * work, instead of launching a second browser and asking a human to sign in
   * again. The `run` callback is this package's own collection code, fixed at
   * the call site — never a Dashboard value and never request-derived.
   */
  async collectFromConnection<T>(
    connectionId: string,
    run: (context: BrowserContext) => Promise<T>
  ): Promise<T> {
    const host = this.requireHost("collectFromConnection");
    if (!host.collectFromConnection) {
      throw new Error("This browser session host cannot collect connections");
    }
    return host.collectFromConnection(connectionId, run);
  }

  /**
   * Current session status for one connection, for a transport that needs to
   * explain WHY an operation cannot proceed.
   *
   * Read-only and side-effect free: it never prepares, closes or otherwise
   * changes a session, so it is safe to call on any path, including from an
   * error handler. Used by /collect to tell "no browser is open" apart from
   * "the export itself failed" — a distinction an operator has to act on
   * differently.
   */
  getStatus(connectionId: string): ConnectionSessionStatus {
    return this.requireHost("getStatus").getStatus(connectionId);
  }

  /**
   * Close exactly one connection's browser and display resources, leaving
   * every other connection untouched. Unknown or already-closed connections
   * are a no-op (host semantics, deliberately preserved).
   */
  async close(connectionId: string): Promise<void> {
    const host = this.requireHost("close");
    this.active.delete(connectionId);
    await host.close(connectionId);
  }

  /**
   * Stop accepting work, then tear everything down in one step: every human
   * session and its Xvfb/x11vnc/websockify processes, then the host itself
   * (which also closes any default collecting context). Idempotent, and safe
   * to call concurrently — the host is shut down exactly once.
   *
   * A failing host shutdown is reported to the caller, but the owner is
   * marked stopped and its tracked connections cleared either way, so a
   * teardown error can never leave a half-live owner behind.
   */
  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    const host = this.host;
    this.state = "stopped";
    this.host = null;
    this.shutdownPromise = (async () => {
      try {
        if (host) await host.shutdown();
      } finally {
        this.active.clear();
      }
    })();
    return this.shutdownPromise;
  }

  private requireHost(operation: string): BrowserSessionHost {
    if (this.host) return this.host;
    throw new Error(
      this.state === "stopped"
        ? STOPPED_MESSAGE
        : `Browser control runtime has not been started (cannot ${operation})`
    );
  }

  /**
   * Best-effort release after a failed prepare. The session host already
   * cleans up its own partial launch, and close() on a failed session is a
   * no-op, so this is a belt-and-braces guarantee that the owner never keeps
   * a half-built session or a stray display. Errors are swallowed on purpose:
   * the caller must still see the ORIGINAL prepare failure, not a cleanup
   * failure on top of it.
   */
  private async releaseFailedPrepare(
    connectionId: string,
    host: BrowserSessionHost
  ): Promise<void> {
    this.active.delete(connectionId);
    try {
      await host.close(connectionId);
    } catch {
      return;
    }
  }
}
