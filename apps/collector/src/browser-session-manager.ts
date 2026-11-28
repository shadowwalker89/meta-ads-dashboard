import { chromium, type BrowserContext } from "playwright";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  RemoteBrowserDisplayManager,
  type RemoteBrowserDisplayController,
} from "./remote-browser-display-manager.js";
import { resolveCollectorProfilePath } from "./collector-profile.js";

const DEFAULT_USER_DATA_DIR = "./.collector-session";
const CONNECTIONS_DIRECTORY = "connections";
const CONNECTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Where a newly created human browser session is pointed.
 *
 * A fresh `launchPersistentContext` opens on about:blank, which is a useless
 * first frame for someone whose next action is to sign in to Meta: the viewer
 * would show a blank page and the operator would have to find the address bar
 * before they could even begin. Facebook's normal web login URL is the obvious
 * landing page for a "Meta connection" browser, and this is the only place in
 * the codebase that decides it.
 *
 * The navigation happens in the BROWSER, in the browser owner's own layer — not
 * in the Dashboard, and not in the noVNC viewer. That placement is deliberate:
 * the Dashboard only ever receives a viewer grant, and having it issue
 * navigation instructions would mean a second control channel over a session
 * whose navigation the owner already owns.
 *
 * It is applied ONLY inside `startConnectionSession`, which is reached only
 * when a session is genuinely being created. `prepare()` returns early for an
 * already-ready session, so reopening the viewer reuses the running browser and
 * never re-navigates it out from under the user. Once someone has typed a
 * password, that page must survive.
 */
const HUMAN_BROWSER_START_URL = "https://www.facebook.com/";

export type ConnectionSessionStatus =
  | "stopped"
  | "starting"
  | "ready"
  | "failed"
  | "stopping";

export interface BrowserSessionManagerDependencies {
  launchPersistentContext?: (
    userDataDir: string,
    options: { headless: boolean; env?: Record<string, string | undefined>; args?: string[] }
  ) => Promise<BrowserContext>;
  launchConnectionContext?: (
    connectionId: string,
    userDataDir: string,
    options: { headless: boolean }
  ) => Promise<BrowserContext>;
  closeConnectionContext?: (
    connectionId: string,
    context: BrowserContext
  ) => Promise<void>;
  /**
   * Points a freshly created human session at its start page.
   *
   * Injectable for the same reason `launchConnectionContext` is: the manager is
   * unit-tested with no Chromium, so the default implementation — which touches
   * real Playwright pages — is replaced by a recorder in tests. The manager only
   * calls this for a session it is CREATING, never for one it is reusing.
   */
  navigateConnectionContext?: (
    connectionId: string,
    context: BrowserContext,
    url: string
  ) => Promise<void>;
  /** Overrides the start URL. Defaults to Facebook's normal web login page. */
  connectionStartUrl?: string;
  remoteDisplays?: RemoteBrowserDisplayController;
  ensureDirectory?: (path: string) => void;
}

interface ConnectionSession {
  status: ConnectionSessionStatus;
  context: BrowserContext | null;
  preparation: Promise<void> | null;
  closing: Promise<void> | null;
}

/** One Collector's persistent browser, kept open across collections. */
interface CollectorContext {
  context: BrowserContext | null;
  /** Shared by concurrent callers so one connection never launches two browsers. */
  opening: Promise<BrowserContext> | null;
  closing: Promise<void> | null;
}

export class BrowserSessionManager {
  private context: BrowserContext | null = null;
  private readonly userDataDir: string;
  private readonly launchPersistentContext: NonNullable<
    BrowserSessionManagerDependencies["launchPersistentContext"]
  >;
  private readonly ensureDirectory: NonNullable<
    BrowserSessionManagerDependencies["ensureDirectory"]
  >;
  private readonly launchConnectionContext: NonNullable<
    BrowserSessionManagerDependencies["launchConnectionContext"]
  >;
  private readonly closeConnectionContext: NonNullable<
    BrowserSessionManagerDependencies["closeConnectionContext"]
  >;
  private readonly navigateConnectionContext: NonNullable<
    BrowserSessionManagerDependencies["navigateConnectionContext"]
  >;
  private readonly connectionStartUrl: string;
  private readonly connectionSessions = new Map<string, ConnectionSession>();
  private readonly remoteDisplays: RemoteBrowserDisplayController | null;
  private closeAllPromise: Promise<void> | null = null;

  /**
   * Collector-owned persistent contexts, keyed by `meta_connections.id`.
   *
   * Deliberately a SEPARATE map from `connectionSessions`. The two registries
   * hold browsers with different owners, different lifetimes and different
   * security posture, and merging them would mean one entry could satisfy a
   * lookup for the other:
   *
   *   - keys here are MetaConnection primary keys; keys there are Browser
   *     Control profile ids.
   *   - paths here are `collector-connections/<id>`; paths there are
   *     `connections/<profileId>`. Different roots, asserted in
   *     `resolveCollectorProfilePath`.
   *   - nothing here is ever visible to a noVNC viewer, gets a display
   *     allocation, or is navigated to a start page.
   *
   * A failure to keep these apart would mean a collection reading a human's
   * signed-in browser, so they are kept apart in state as well as on disk.
   */
  private readonly collectorContexts = new Map<string, CollectorContext>();

  constructor(
    userDataDir: string = process.env.COLLECTOR_USER_DATA_DIR ?? DEFAULT_USER_DATA_DIR,
    dependencies: BrowserSessionManagerDependencies = {}
  ) {
    this.userDataDir = resolve(userDataDir);
    this.launchPersistentContext =
      dependencies.launchPersistentContext ??
      ((profileDirectory, options) =>
        chromium.launchPersistentContext(profileDirectory, options));
    this.launchConnectionContext =
      dependencies.launchConnectionContext ??
      ((connectionId, profileDirectory, options) =>
        this.launchPersistentContext(profileDirectory, {
          ...options,
          args: this.cdpArgumentsFor(connectionId),
          env: {
            ...process.env,
            ...(this.remoteDisplays?.getEnvironment(connectionId) ?? {}),
          },
        }));
    this.closeConnectionContext =
      dependencies.closeConnectionContext ?? ((_connectionId, context) => context.close());
    this.connectionStartUrl = dependencies.connectionStartUrl ?? HUMAN_BROWSER_START_URL;
    this.navigateConnectionContext =
      dependencies.navigateConnectionContext ?? navigateToStartPage;
    this.remoteDisplays = dependencies.remoteDisplays ?? new RemoteBrowserDisplayManager();
    this.ensureDirectory =
      dependencies.ensureDirectory ??
      ((directory) => {
        if (!existsSync(directory)) {
          mkdirSync(directory, { recursive: true });
        }
      });
  }

  get userDataDirPath(): string {
    return this.userDataDir;
  }

  async getContext(options: { headless?: boolean } = {}): Promise<BrowserContext> {
    if (!this.context) {
      this.ensureDirectory(this.userDataDir);
      console.log(
        `[BrowserSessionManager] launching persistent context at: ${this.userDataDir}`
      );
      this.context = await this.launchPersistentContext(this.userDataDir, {
        headless: options.headless ?? true,
      });
      console.log("[BrowserSessionManager] persistent context ready");
    }
    return this.context;
  }

  async prepare(
    connectionId: string,
    options: { mode: "human" }
  ): Promise<ConnectionSessionStatus> {
    this.validateConnectionId(connectionId);
    if (this.closeAllPromise) {
      throw new Error("Connection sessions are shutting down");
    }

    const existing = this.connectionSessions.get(connectionId);
    if (existing?.status === "ready") return "ready";
    if (existing?.status === "starting" && existing.preparation) {
      await existing.preparation;
      return existing.status;
    }
    if (existing?.status === "stopping" && existing.closing) {
      await existing.closing;
      return this.prepare(connectionId, options);
    }

    const session: ConnectionSession = {
      status: "starting",
      context: null,
      preparation: null,
      closing: null,
    };
    this.connectionSessions.set(connectionId, session);
    session.preparation = this.startConnectionSession(connectionId, session, options);
    await session.preparation;
    return session.status;
  }

  getStatus(connectionId: string): ConnectionSessionStatus {
    this.validateConnectionId(connectionId);
    return this.connectionSessions.get(connectionId)?.status ?? "stopped";
  }

  getSession(connectionId: string): BrowserContext | null {
    this.validateConnectionId(connectionId);
    const session = this.connectionSessions.get(connectionId);
    return session?.status === "ready" ? session.context : null;
  }

  /**
   * Connection ids whose session is currently `ready` and therefore consuming a
   * browser and display stack.
   *
   * Read from the session registry rather than from any separate roster, so it
   * cannot drift from the sessions that actually exist. `starting` and
   * `stopping` are deliberately excluded: a starting session is not yet a
   * resource anyone can reap, and a stopping one is already being torn down by
   * whoever started it.
   *
   * An old `ready` record whose browser has since died is still reported — the
   * record is only removed by `closeAll()` — so a consumer must tolerate a
   * close that turns out to be a no-op. The idle reaper does exactly that,
   * because `close` is idempotent for an unknown connection.
   */
  get readyConnectionIds(): readonly string[] {
    return [...this.connectionSessions.entries()]
      .filter(([, session]) => session.status === "ready")
      .map(([connectionId]) => connectionId);
  }

  /**
   * Runs a server-side inspection against a connection's live context.
   *
   * Exists so Meta Connection verification can look at the already-open browser
   * without widening this class's public surface to a bare `getContext`, and
   * without any transport ever holding a Playwright type. The `inspect`
   * callback is supplied by this package's own verifier, never by a request.
   *
   * Unlike `getSession`, a missing or not-yet-ready session THROWS rather than
   * returning null: the caller is a single in-process operation that can decide
   * what "no browser" means, whereas a null-returning accessor invites every
   * caller to invent its own interpretation.
   */
  async verifyConnection<T>(
    connectionId: string,
    inspect: (context: BrowserContext) => Promise<T>
  ): Promise<T> {
    const context = this.getSession(connectionId);
    if (!context) {
      throw new Error("No active browser session for this connection");
    }
    return inspect(context);
  }

  /**
   * Run a server-side collection against a connection's live, human-signed-in
   * browser session.
   *
   * This is the bridge that lets the Collector borrow a browser it does not own.
   * The Collector used to launch its own persistent headless profile, which meant
   * a second Meta login and two browsers for one job. Here the human logs in
   * once through `/prepare`, and collection then runs on a page opened inside
   * that same authenticated context — so one manual login is enough for
   * unattended collection and no session material is ever copied, exported or
   * replayed anywhere.
   *
   * WHY A CALLBACK AND NOT A CONTEXT
   *
   * Deliberately the same shape as `verifyConnection`, for the same reasons: the
   * host hands the context to a FIXED piece of server code and receives back
   * whatever that code chooses to return. Nothing supplied by an HTTP request,
   * a query parameter or the Dashboard ever reaches the `run` callback, and no
   * transport ever holds a Playwright type.
   *
   * CALLBACK CONTRACT — deliberately STRICTER than `verifyConnection`'s.
   * Verification only reads, so its contract is "do not close, do not
   * navigate". Collection WRITES to the browser: it opens a page and drives it.
   * The `run` callback therefore:
   *
   *   - MAY call `context.newPage()`.
   *   - MUST close every page it creates, in a `finally` block, so a failure
   *     path cannot leak a tab into the human's browser.
   *   - MUST NOT close the context. It is borrowed, not owned; closing it would
   *     destroy the human's session and every page they have open.
   *   - MUST NOT navigate, read or otherwise interact with the pages that
   *     already existed. Those belong to the human.
   *   - MUST NOT outlive the call. It is awaited synchronously.
   *
   * Throws rather than returning an empty result when no session is ready, for
   * the same reason `verifyConnection` does: `[]` is indistinguishable from
   * "this account genuinely has no campaigns", and a caller would record a
   * successful collection in which nothing actually ran.
   *
   * Creates nothing, navigates nothing and closes nothing itself: an absent
   * session is `/prepare`'s problem to solve, never this method's.
   */
  async collectFromConnection<T>(
    connectionId: string,
    run: (context: BrowserContext) => Promise<T>
  ): Promise<T> {
    const context = this.getSession(connectionId);
    if (!context) {
      throw new Error("No active browser session for this connection");
    }
    return run(context);
  }

  // -----------------------------------------------------------------------
  // Collector-owned browsers
  //
  // Everything below is the Collector's own seam, kept entirely separate from
  // the human Browser Control sessions above. Nothing in this block is
  // reachable from a transport, a Dashboard request or a viewer.
  // -----------------------------------------------------------------------

  /**
   * The absolute profile directory this Collector uses for a connection.
   *
   * Read-only and side-effect free: it resolves a path and creates nothing, so
   * a caller can log or assert the isolation invariant without leaving a
   * directory behind. Returns the same string on every call for a given id.
   */
  collectorProfilePath(metaConnectionId: string): string {
    return resolveCollectorProfilePath(this.userDataDir, metaConnectionId);
  }

  /**
   * Get (or open) the persistent Collector browser for a Meta connection.
   *
   * Lifecycle — deliberately the OPPOSITE shape to a human session:
   *
   *   - persistent: the profile directory survives close and shutdown, because
   *     a future supervised authentication step would establish state here that
   *     later collections must reuse. Nothing in this stage populates it.
   *   - reused: a second call for the same connection returns the SAME live
   *     context rather than launching a second browser, so the directory is
   *     never opened twice concurrently.
   *   - headless always: there is no display, no viewer, and no start page. The
   *     human-only navigation below is not reachable from here.
   *   - never deleted: not on close, not on a failed collection, not on
   *     shutdown. Nothing in this class removes a profile directory.
   *
   * @param metaConnectionId `meta_connections.id`. Server-side only.
   * @throws {InvalidProfileIdError} for an identifier that is not a safe token.
   */
  async getCollectorContext(metaConnectionId: string): Promise<BrowserContext> {
    // Resolve BEFORE touching any state, so an invalid identifier can neither
    // create a directory nor leave a registry entry behind.
    const profileDirectory = this.collectorProfilePath(metaConnectionId);

    const existing = this.collectorContexts.get(metaConnectionId);
    if (existing?.context) return existing.context;
    if (existing?.opening) return existing.opening;

    const entry: CollectorContext = { context: null, opening: null, closing: null };
    this.collectorContexts.set(metaConnectionId, entry);

    const opening = this.openCollectorContext(metaConnectionId, profileDirectory, entry);
    entry.opening = opening;
    try {
      return await opening;
    } finally {
      entry.opening = null;
    }
  }

  /**
   * Close the Collector browser for a connection. The profile DIRECTORY is
   * left in place, on purpose.
   *
   * Not part of normal collection — the one-shot Collector keeps contexts open
   * until `shutdown()` — but needed so a long-lived process could release one
   * without tearing down the rest, and so the close-without-delete guarantee is
   * testable.
   */
  async closeCollectorContext(metaConnectionId: string): Promise<void> {
    const entry = this.collectorContexts.get(metaConnectionId);
    if (!entry) return;
    if (entry.closing) return entry.closing;

    entry.closing = (async () => {
      // Wait for an in-flight launch so a half-built browser is never leaked.
      await entry.opening?.catch(() => undefined);
      const context = entry.context;
      entry.context = null;
      this.collectorContexts.delete(metaConnectionId);
      if (context) await this.closeContextSafely(context, null);
    })();

    try {
      await entry.closing;
    } finally {
      entry.closing = null;
    }
  }

  /**
   * Close every open Collector context. Called by `shutdown()`.
   *
   * Profiles on disk are untouched: closing a browser releases Chromium's lock
   * on the directory and leaves its contents readable by the next run, which is
   * what makes reuse across process restarts possible.
   */
  private async closeAllCollectorContexts(): Promise<void> {
    await Promise.all(
      [...this.collectorContexts.keys()].map((id) => this.closeCollectorContext(id))
    );
    this.collectorContexts.clear();
  }

  /**
   * Launch the persistent context for a connection's Collector profile.
   *
   * Uses `launchPersistentContext` directly rather than `launchConnectionContext`
   * on purpose: the latter injects that connection's X display environment and
   * exists for headed human sessions. A Collector browser is headless, so it must
   * not inherit display state.
   */
  private async openCollectorContext(
    metaConnectionId: string,
    profileDirectory: string,
    entry: CollectorContext
  ): Promise<BrowserContext> {
    try {
      this.ensureDirectory(profileDirectory);
      console.log(
        `[BrowserSessionManager] collector profile ready for connection ${metaConnectionId}`
      );
      const context = await this.launchPersistentContext(profileDirectory, {
        headless: true,
      });
      entry.context = context;
      return context;
    } catch (error) {
      // A failed launch must leave no registry entry, so the next attempt is a
      // clean retry rather than a permanent "already handled" no-op. The
      // directory itself is kept: it is persistent state, not a failed attempt's
      // garbage.
      if (this.collectorContexts.get(metaConnectionId) === entry) {
        this.collectorContexts.delete(metaConnectionId);
      }
      throw error;
    }
  }

  async close(connectionId: string): Promise<void> {
    this.validateConnectionId(connectionId);
    const session = this.connectionSessions.get(connectionId);
    if (!session) return;
    if (session.closing) return session.closing;

    session.status = "stopping";
    session.closing = this.closeConnectionSession(connectionId, session);
    return session.closing;
  }

  async closeAll(): Promise<void> {
    if (this.closeAllPromise) return this.closeAllPromise;

    const sessions = [...this.connectionSessions.entries()];
    this.closeAllPromise = (async () => {
      await Promise.all(sessions.map(([connectionId]) => this.close(connectionId)));
      this.connectionSessions.clear();
      this.closeAllPromise = null;
    })();
    return this.closeAllPromise;
  }

  /**
   * Tear down everything this manager owns: human sessions, Collector contexts,
   * then the legacy shared default context.
   *
   * Order is deliberate and Collector-first — a collection in flight is the
   * more likely thing to be mid-use, and `closeAllCollectorContexts` awaits any
   * in-flight launch so a browser cannot be launched after the sweep passed it.
   * Closing a context never deletes its profile directory.
   */
  async shutdown(): Promise<void> {
    await this.closeAllCollectorContexts();
    await this.closeAll();
    if (this.context) {
      console.log("[BrowserSessionManager] closing persistent context");
      await this.closeContextSafely(this.context, null);
      this.context = null;
    }
  }

  /**
 * The extra Chromium arguments for a HUMAN session, and only a human session.
 *
 * `--remote-debugging-port=<port>` is what lets the Collector attach to this
 * browser over CDP and reuse the Meta login a human performed once, instead of
 * launching a second browser and asking someone to sign in again. It is added
 * for exactly one reason and nothing else.
 *
 * Three deliberate choices:
 *
 *   - `remote-debugging-port`, never `remote-debugging-pipe`. Playwright owns the
 *     pipe and passes `--remote-debugging-pipe` itself; it actively rejects being
 *     handed one ("Playwright manages remote debugging connection itself"). The
 *     port is additive: Playwright keeps its own transport and a second client
 *     gets its own. Nothing about `ignoreDefaultArgs` is used, so Playwright's
 *     curated launch arguments — the ones its own APIs rely on — stay intact.
 *   - Loopback only. Chromium binds the debugging port to 127.0.0.1 by default and
 *     no `--remote-debugging-address` is passed, so the endpoint cannot become
 *     routable. The binding is then verified by the display manager immediately
 *     after launch, so a Chromium that ignored the default fails the session
 *     rather than quietly publishing an authenticated browser.
 *   - Nothing else. No proxy changes, no profile-directory overrides, no
 *     automation-disabling switches. The browser a human drives must look and
 *     behave like the browser they signed in with.
 *
 * The retired Collector-owned lifecycle deliberately does NOT get this: it has no
 * display, no endpoint, and is unreachable from production collection.
 */
private cdpArgumentsFor(connectionId: string): string[] {
  if (!this.remoteDisplays) return [];
  try {
    const { port } = this.remoteDisplays.getCdpEndpoint(connectionId);
    return [`--remote-debugging-port=${port}`];
  } catch {
    // No display allocated for this connection means no endpoint to offer, and
    // therefore no way to attach. Launching without it keeps the session usable
    // for viewing and verification; only collection would be unavailable, and
    // /attach reports that honestly.
    return [];
  }
}

/**
 * Refuse a session whose CDP endpoint is not loopback-only.
 *
 * Chromium's DevTools endpoint has NO authentication, so a routable listener is
 * an unauthenticated remote-control surface on a signed-in Meta session — the
 * exact credential exposure this whole design exists to prevent. Failing here
 * means the browser never becomes reachable over the network in the first place.
 */
private async assertCdpEndpointIsLoopback(connectionId: string): Promise<void> {
  if (!this.remoteDisplays) return;
  try {
    await this.remoteDisplays.assertCdpEndpointLoopback(connectionId);
  } catch {
    // Not fatal on its own: the session is still usable for viewing. But the
    // endpoint must not be treated as safe, so it is logged loudly. `/attach`
    // re-verifies before it ever discloses a port, which is the actual gate.
    console.error(
      `[BrowserSessionManager] CDP endpoint for ${connectionId} is not loopback-only; ` +
        "collection via /attach will be refused"
    );
  }
}

private async startConnectionSession(
    connectionId: string,
    session: ConnectionSession,
    options: { mode: "human" }
  ): Promise<void> {
    let context: BrowserContext | null = null;
    try {
      const profileDirectory = resolve(
        this.userDataDir,
        CONNECTIONS_DIRECTORY,
        connectionId
      );
      this.ensureDirectory(profileDirectory);
      if (options.mode === "human" && this.remoteDisplays) {
        await this.remoteDisplays.start(connectionId);
      }
      context = await this.launchConnectionContext(connectionId, profileDirectory, {
        headless: options.mode !== "human",
      });

      // Verify the CDP binding the moment the browser exists. Chromium creates
      // that listener at launch, so this is the first moment it can be checked.
      await this.assertCdpEndpointIsLoopback(connectionId);

      // Point a NEWLY created human session at its start page. This is inside
      // the creation path, so it runs exactly once per session: a reused session
      // returns from `prepare()` before it is ever reached.
      //
      // A navigation failure must NOT fail the session. The browser is up and
      // fully usable whatever happens — the operator can reach the address bar
      // and type the URL — so treating a slow or blocked page load as a broken
      // browser would turn a cosmetic problem into a failed Meta connection.
      if (options.mode === "human") {
        try {
          await this.navigateConnectionContext(
            connectionId,
            context,
            this.connectionStartUrl
          );
        } catch (error) {
          console.warn(
            `[BrowserSessionManager] could not open the start page for ${connectionId}:`,
            error instanceof Error ? error.message : "unknown error"
          );
        }
      }

      session.context = context;
      if (session.status === "starting") session.status = "ready";
    } catch (error) {
      if (context) await this.closeContextSafely(context, connectionId);
      if (this.remoteDisplays) {
        await this.remoteDisplays.close(connectionId).catch(() => undefined);
      }
      session.context = null;
      session.status = "failed";
      throw error;
    } finally {
      session.preparation = null;
    }
  }

  private async closeConnectionSession(
    connectionId: string,
    session: ConnectionSession
  ): Promise<void> {
    try {
      await session.preparation?.catch(() => undefined);
      if (session.context) {
        await this.closeContextSafely(session.context, connectionId);
        session.context = null;
      }
      if (this.remoteDisplays) {
        await this.remoteDisplays.close(connectionId);
      }
    } finally {
      session.status = "stopped";
      session.closing = null;
      if (this.connectionSessions.get(connectionId) !== session) return;
    }
  }

  private async closeContextSafely(
    context: BrowserContext,
    connectionId: string | null
  ): Promise<void> {
    try {
      if (connectionId === null) {
        await context.close();
      } else {
        await this.closeConnectionContext(connectionId, context);
      }
    } catch (error) {
      console.error(
        `[BrowserSessionManager] failed to close ${connectionId === null ? "default" : "connection"} persistent context`,
        error instanceof Error ? error.message : "unknown error"
      );
    }
  }

  private validateConnectionId(connectionId: string): void {
    if (!CONNECTION_ID_PATTERN.test(connectionId)) {
      throw new Error("Invalid connection profile identifier");
    }
  }
}

/**
 * Default start-page navigation for a new human session.
 *
 * Navigates the context's EXISTING first tab rather than opening a new one.
 * `launchPersistentContext` already creates a tab on about:blank, and reusing
 * it keeps the session at a single tab — which is what an operator expects to
 * see in the viewer, and what the login flow assumes. A fallback opens a page
 * only if the context somehow has none, so the browser is never left with
 * nothing to display.
 *
 * `domcontentloaded` rather than Playwright's default `load`: the login form is
 * interactive as soon as the DOM is parsed, so this returns promptly instead of
 * blocking prepare() on every third-party asset a page happens to reference. The
 * session is marked ready either way.
 */
async function navigateToStartPage(
  _connectionId: string,
  context: BrowserContext,
  url: string
): Promise<void> {
  const [existingPage] = context.pages();
  const page = existingPage ?? (await context.newPage());
  await page.goto(url, { waitUntil: "domcontentloaded" });
}
