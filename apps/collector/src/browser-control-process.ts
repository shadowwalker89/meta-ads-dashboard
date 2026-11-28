import { pathToFileURL } from "node:url";
import { BROWSER_CONTROL_ROUTES } from "@repo/shared";
import { BrowserSessionManager } from "./browser-session-manager.js";
import { BrowserControlRuntime } from "./browser-control-runtime.js";
import { BrowserControlService } from "./browser-control.js";
import { RemoteBrowserDisplayManager } from "./remote-browser-display-manager.js";
import { BrowserControlAuthenticator } from "./browser-control-service-auth.js";
import { BrowserControlHttpServer } from "./browser-control-http-server.js";
import { resolveBrowserControlConfig, type BrowserControlConfig } from "./browser-control-config.js";
import type { BrowserControlLogger } from "./browser-control-logging.js";
import { ConnectionVerifier } from "./connection-verifier.js";
import { SessionHandoffStore } from "./session-handoff.js";
import { BrowserSessionIdleReaper } from "./browser-session-idle-reaper.js";

/**
 * Browser Control process.
 *
 * The dedicated, long-lived PROCESS BOUNDARY that owns human browser sessions.
 * It is deliberately NOT apps/collector/src/index.ts, which is a one-shot batch
 * process and must stay that way: a browser owner cannot be a process that
 * exits as soon as its batch work is done.
 *
 * The process does four things, in this order:
 *
 *   1. builds the ONE long-lived BrowserSessionManager-backed runtime, sharing
 *      a single display manager with the credential seam,
 *   2. starts the runtime and binds the loopback HTTP/WebSocket listener,
 *   3. installs graceful shutdown, and
 *   4. stays alive until SIGINT/SIGTERM, then tears everything down and exits.
 *
 * A NOTE ON WHAT KEEPS THE PROCESS ALIVE
 *
 * The earlier revision of this file held the event loop open with a ref'd
 * interval timer, because there was no listener and a pending Promise alone
 * does not keep Node running. That workaround is GONE. The listening socket is
 * a real libuv handle, so the process is now held open by genuine work: an
 * established socket accepting connections. A keep-alive timer would now be
 * strictly worse than nothing — it would mask a listener that had silently
 * failed to bind, keeping a dead process looking healthy to systemd.
 *
 * This file is only the process shell. The runtime, the authenticator and the
 * HTTP server are the reusable seams, and none of them import this module.
 *
 * Nothing here decides WHO may ask for a browser. The Dashboard remains the
 * authentication and authorization boundary; this process only owns lifetimes
 * and serves a loopback-only transport.
 */

const DEFAULT_SHUTDOWN_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"];

/**
 * The slice of NodeJS.Process this file needs, so the signal wiring is
 * testable without sending real signals to the test runner.
 */
export interface ShutdownSignalSource {
  once(signal: NodeJS.Signals, listener: () => void): void;
  removeListener(signal: NodeJS.Signals, listener: () => void): void;
}

/**
 * Retained as a type for callers that injected a keep-alive in the previous
 * revision. It is no longer used by `waitForShutdownSignal`: a real listener
 * holds the event loop, and an artificial hold would hide a failed bind.
 */
export interface ProcessKeepAlive {
  hold(): void;
  release(): void;
}

export interface BrowserControlProcessOptions {
  /**
   * Shutdown target. Both halves are optional so the signal wiring can be
   * tested in isolation and the full stack can be torn down in production.
   */
  runtime?: Pick<BrowserControlRuntime, "shutdown">;
  /** The listener. Closed on shutdown so the port is released before exit. */
  listener?: Pick<BrowserControlHttpServer, "close">;
  /**
   * Runs exactly once on the first signal, after the listener is closed and
   * before the runtime is shut down. In a `finally` so it still runs when
   * closing the listener throws. Synchronous: teardown here must not be awaited.
   */
  onShutdown?: () => void;
  /** Defaults to SIGINT and SIGTERM. */
  signals?: readonly NodeJS.Signals[];
  /** Defaults to the real process. */
  source?: ShutdownSignalSource;
}

/**
 * Resolves once a shutdown signal has arrived AND teardown has finished.
 *
 * The first signal wins: later ones are ignored, so a second Ctrl-C cannot
 * start a second teardown. Every listener is detached before teardown begins,
 * so a repeated signal falls through to Node's default behaviour.
 *
 * Teardown order is deliberate — close the listener first, then the runtime.
 * Stopping accepting requests before tearing down displays means a shutdown
 * cannot admit a new browser that it is about to kill. `onShutdown`, when
 * supplied, sits between the two: it runs once after the listener stops
 * accepting and before displays are torn down.
 */
export function waitForShutdownSignal(
  options: BrowserControlProcessOptions
): Promise<void> {
  const source = options.source ?? process;
  const signals = options.signals ?? DEFAULT_SHUTDOWN_SIGNALS;

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const attached: Array<{ signal: NodeJS.Signals; listener: () => void }> = [];

    const detach = (): void => {
      for (const { signal, listener } of attached) {
        source.removeListener(signal, listener);
      }
      attached.length = 0;
    };

    const finish = async (): Promise<void> => {
      if (settled) return;
      settled = true;
      detach();
      try {
        try {
          if (options.listener) await options.listener.close();
        } finally {
          // `settled` already guards a second signal from re-entering finish,
          // so this hook fires at most once even if close() throws.
          options.onShutdown?.();
        }
        if (options.runtime) await options.runtime.shutdown();
        resolve();
      } catch (error) {
        reject(error);
      }
    };

    for (const signal of signals) {
      // Guard matters if a source ever invokes a listener synchronously on
      // registration: we must not keep attaching after teardown began.
      if (settled) break;
      const listener = (): void => {
        void finish();
      };
      attached.push({ signal, listener });
      source.once(signal, listener);
    }
  });
}

/**
 * Everything the process owns, wired together.
 *
 * The one subtle point is that the runtime and the credential seam are given
 * the SAME RemoteBrowserDisplayManager instance. They must be: the runtime
 * starts a display through the manager that BrowserSessionManager owns, and
 * `viewCredential` reads the VNC password for that same display. Two manager
 * instances would mean a credential seam with an empty map — a silent
 * "display is not active" at exactly the moment the Dashboard needs the
 * password.
 */
export interface BrowserControlStack {
  readonly runtime: BrowserControlRuntime;
  readonly credentials: BrowserControlService;
  readonly displays: RemoteBrowserDisplayManager;
  /**
   * The one session host, exposed so verification can be bound to the SAME
   * manager the runtime drives. Constructing a second one here would leave the
   * verifier looking at a host that never has any sessions.
   */
  readonly host: BrowserSessionManager;
}

/**
 * The verifier and the in-memory handoff store that back Meta Connection
 * verification.
 *
 * Both live here, in the one process that owns the human browser, because that
 * is the only place a capture can legitimately happen. Neither is exported: the
 * handoff store holds live Facebook credentials, so it is reachable only from
 * this module's own wiring and from Stage 2's in-process consumer.
 */
export interface BrowserControlVerification {
  readonly verifier: ConnectionVerifier;
  readonly handoffs: SessionHandoffStore;
}

/**
 * Builds the production runtime: one real, long-lived BrowserSessionManager
 * over one real display manager.
 *
 * Retained with its original zero-argument signature — the process test relies
 * on it constructing an owner that is not started and has launched nothing.
 */
export function createBrowserControlRuntime(): BrowserControlRuntime {
  const { runtime } = createBrowserControlStack();
  return runtime;
}

export function createBrowserControlStack(): BrowserControlStack {
  const displays = new RemoteBrowserDisplayManager();
  const sessionManagerHost = new BrowserSessionManager(
    process.env.COLLECTOR_USER_DATA_DIR,
    { remoteDisplays: displays }
  );
  return {
    displays,
    host: sessionManagerHost,
    runtime: new BrowserControlRuntime({
      // The SAME host instance backs both the runtime and the verifier, so
      // verification always inspects the browser the runtime owns rather than
      // a second session that could be launched independently.
      createSessionHost: () => sessionManagerHost,
    }),
    credentials: new BrowserControlService({ displays }),
  };
}

/**
 * Build the verification half: the handoff store plus a verifier bound to the
 * same session host the runtime uses.
 */
export function createBrowserControlVerification(
  host: BrowserSessionManager
): BrowserControlVerification {
  const handoffs = new SessionHandoffStore();
  return {
    handoffs,
    verifier: new ConnectionVerifier({
      getContext: (connectionId) => host.getSession(connectionId),
      handoffs,
    }),
  };
}

/**
 * Everything that must happen in a fixed order between "started" and "stopped".
 *
 * Injected so the ordering can be verified with fakes: no listener, no display
 * and no real signal are needed to prove that the reaper stays alive until
 * shutdown. The production caller supplies the real objects and the default
 * console logger.
 */
export interface BrowserControlLifecycleDeps {
  readonly runtime: Pick<BrowserControlRuntime, "start" | "shutdown">;
  readonly listener: Pick<BrowserControlHttpServer, "listen" | "close">;
  readonly reaper: Pick<BrowserSessionIdleReaper, "start" | "stop">;
  readonly handoffs: { clear(): void };
  readonly viewer: { close(): void };
  /** Defaults to console.log. */
  readonly log?: (line: string) => void;
  /** Defaults to the real process. */
  readonly source?: ShutdownSignalSource;
  /** Defaults to SIGINT and SIGTERM. */
  readonly signals?: readonly NodeJS.Signals[];
}

export async function startBrowserControlLifecycle(
  deps: BrowserControlLifecycleDeps
): Promise<void> {
  const log = deps.log ?? console.log;

  await deps.runtime.start();
  const address = await deps.listener.listen();
  deps.reaper.start();

  // Safe to print: the bind address is loopback and the port number is not a
  // secret. No secret, grant or credential is ever logged by this process.
  log(
    `[BrowserControl] listening on ${address.address}:${address.port} — ` +
      `routes: ${BROWSER_CONTROL_ROUTES.prepare}, ${BROWSER_CONTROL_ROUTES.close}, ` +
      `${BROWSER_CONTROL_ROUTES.status}, ${BROWSER_CONTROL_ROUTES.verify}, ` +
      `${BROWSER_CONTROL_ROUTES.collect}, ` +
      `${BROWSER_CONTROL_ROUTES.attach}, ` +
      `${BROWSER_CONTROL_ROUTES.websocket}/:connectionId`
  );

  // Stop the reaper BEFORE the runtime is torn down, so nothing can start
  // closing a session while shutdown is closing them all anyway. It is safe
  // here because `waitForShutdownSignal` closes the listener first, so no new
  // session can arrive while the reaper is being stopped.
  await waitForShutdownSignal({
    runtime: deps.runtime,
    listener: deps.listener,
    onShutdown: () => deps.reaper.stop(),
    source: deps.source,
    signals: deps.signals,
  });

  // Captured sessions are credentials; none outlive the process that owns the
  // browser they came from.
  deps.handoffs.clear();
  deps.viewer.close();
  log("[BrowserControl] stopped");
}

async function main(): Promise<void> {
  const config: BrowserControlConfig = resolveBrowserControlConfig();
  const { runtime, credentials, displays, host } = createBrowserControlStack();

  // Bound to the SAME host the runtime owns, so verification reads the live
  // browser rather than a session that was never launched.
  const { verifier, handoffs } = createBrowserControlVerification(host);

  const auth = new BrowserControlAuthenticator({ config });
  const server = new BrowserControlHttpServer({
    runtime,
    credentials,
    verifier,
    handoffs,
    auth,
    config,
    // Only `/attach` uses this, to resolve and re-verify a connection's loopback
    // CDP endpoint. It is deliberately not given to the viewer route, and no
    // endpoint from it is ever returned to the Dashboard.
    displays,
    logger: consoleLogger("browser-control"),
  });
  // ONE reaper for the whole process, built here so it can close over the
  // server it needs for collection state. Started after the listener is bound,
  // stopped before the runtime is torn down.
  //
  // It closes idle sessions through the same `close` the authorized /close route
  // uses, so it can never end a session — or reach the persistent browser
  // profile — by some other route.
  const reaper = new BrowserSessionIdleReaper({
    host: {
      readyConnectionIds: () => host.readyConnectionIds,
      close: (connectionId) => host.close(connectionId),
      // The transport's own claim set, read-only. The reaper keeps no second
      // copy of collection state, because two copies would drift.
      isCollectionActive: (connectionId) => server.hasActiveCollection(connectionId),
    },
    logger: consoleLogger("browser-control"),
  });
  server.setActivityRecorder((connectionId) => reaper.noteActivity(connectionId));

  // The viewer route shares the control listener: one port, one loopback bind.
  const viewer = server.attachViewerRoute({
    displays,
    auth,
    logger: consoleLogger("browser-control"),
    onActivity: (connectionId) => reaper.noteActivity(connectionId),
  });

  await startBrowserControlLifecycle({
    runtime,
    listener: server,
    reaper,
    handoffs,
    viewer,
  });
}

/**
 * Operational logging.
 *
 * Without this the service runs silently, and a refused request or a failed
 * launch would leave no trace for an operator — which for a control endpoint
 * holding live credentials is not acceptable.
 *
 * The fields are constrained by `BrowserControlLogger` to string/number/boolean,
 * and the call sites only ever pass reason codes, statuses and counters. A
 * grant, a VNC password and the signing secret have no route into a log line:
 * nothing in this process ever passes one, and nothing here stringifies a
 * request, a body or a token.
 */
function consoleLogger(tag: string): BrowserControlLogger {
  const emit =
    (level: "info" | "warn" | "error") =>
    (message: string, fields?: Record<string, string | number | boolean>): void => {
      const suffix = fields ? ` ${JSON.stringify(fields)}` : "";
      const line = `[${tag}] ${level} ${message}${suffix}`;
      if (level === "error") console.error(line);
      else if (level === "warn") console.warn(line);
      else console.log(line);
    };
  return { info: emit("info"), warn: emit("warn"), error: emit("error") };
}

// Run only when launched directly, so tests may import this module without
// starting a real browser owner. The package is ESM ("type": "module"), so the
// script path in argv[1] is compared against this module's own URL.
const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
