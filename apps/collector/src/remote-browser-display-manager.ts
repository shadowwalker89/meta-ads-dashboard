import { randomBytes } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const CONNECTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const FIRST_DISPLAY = 100;
const LAST_DISPLAY = 199;
/**
 * Port bases. ONE base per purpose, and each base's span is exactly
 * `LAST_DISPLAY - FIRST_DISPLAY + 1` wide, so the display→port offset is shared
 * and the three ranges can never overlap.
 *
 * The layout is the important part, not the specific numbers:
 *
 *     displayNumber   100 … 199
 *     VNC port        6100 … 6199
 *     websockify port 7100 … 7199
 *     CDP port        7200 … 7299
 *
 * `assertPortRangesAreDisjoint()` enforces it at module load rather than
 * trusting a future edit to keep three hand-written literals consistent.
 *
 * The CDP range must also stay clear of the Browser Control HTTP listener
 * (7443 by default, `DEFAULT_BROWSER_CONTROL_PORT`) and of the PostgreSQL port
 * (5432) — both are asserted in the tests rather than here, because those are
 * configuration values this module deliberately does not read.
 */
const FIRST_VNC_PORT = 6100;
const FIRST_WEBSOCKET_PORT = 7100;
/**
 * Chrome DevTools Protocol, loopback only. This is the endpoint a collector
 * attaches to so it can reuse the human's already-authenticated browser instead
 * of launching and signing into a second one.
 *
 * It is a capability reference, not a credential: Chromium's CDP endpoint has
 * NO authentication of any kind, so whoever can reach this port owns the
 * browser completely — cookies included. It is therefore allocated here, beside
 * the other per-connection resources, verified loopback-only with the same
 * mechanism as VNC and websockify, and released with the display set. It is
 * never bound to a non-loopback address, never routed through nginx, and never
 * returned to the Dashboard.
 */
const FIRST_CDP_PORT = 7200;
const NOVNC_WEB_ROOT = "/usr/share/novnc";
const STARTUP_TIMEOUT_MS = 10_000;
const DISPLAY_SLOT_COUNT = LAST_DISPLAY - FIRST_DISPLAY + 1;

/**
 * Hard ceiling on simultaneously active Browser Control browser sessions.
 *
 * `DISPLAY_SLOT_COUNT` (100) is a PORT availability bound, not a memory one. It
 * says how many loopback port triples exist; it says nothing about what those
 * sessions cost. On this host each live session is a full Xvfb + fluxbox +
 * x11vnc + websockify stack around a multi-process Chromium, and the Chromium
 * dominates. Browser Control has been observed holding three such stacks at
 * once with the service at a ~2.4 GiB peak, on a host with ~3.7 GiB of RAM,
 * which is where the host-wide kernel OOM came from. A fourth stack was one
 * click away and nothing refused it.
 *
 * Two is therefore the deliberate answer, not a number derived from a
 * measurement: it is the largest number that keeps a second administrator from
 * being able to push the host into an OOM by opening one browser. Raising it is
 * a memory decision that must be re-checked against real host RAM, not a
 * refactor.
 *
 * Enforced HERE, at the allocation layer, because this is the last point before
 * any process is spawned: `startDisplay` is what creates Xvfb, fluxbox, x11vnc
 * and websockify, and the session manager launches Chromium only after this
 * returns. A rejection therefore never partially builds a browser stack.
 *
 * This counts BROWSER SESSIONS, one per display, and that is also exactly what a
 * Collector costs in memory: production collection attaches over CDP to a
 * browser that already exists (`/attach` reads `getCdpEndpoint`, it never calls
 * `start`), so a collector working inside session #1 consumes no additional
 * slot and no additional Chromium. `activeSessionCount` below is the whole
 * accounting.
 */
export const MAX_CONCURRENT_BROWSER_SESSIONS = 2;

/**
 * Refusal to create a session because the cap is already reached.
 *
 * A named error rather than a bare `Error` so callers and tests can identify
 * this specific refusal without matching on message text. It deliberately
 * introduces no new HTTP contract: the transport already maps every runtime
 * failure to `409 invalid_state`, which is what display exhaustion has always
 * returned, so a capacity refusal is indistinguishable at the API from any
 * other "the owner cannot accept work right now".
 */
export class BrowserSessionCapacityError extends Error {
  constructor(readonly limit: number) {
    super(
      `Browser Control session capacity reached: at most ${limit} browser sessions may be active at once`
    );
    this.name = "BrowserSessionCapacityError";
  }
}

/**
 * Fail fast at import time if the port bases could ever produce a collision.
 *
 * A collision here would mean two services fighting over one port: a collector
 * attaching to the wrong connection's browser, or a failed launch that looks
 * like an authentication problem. Both are far too expensive to discover in
 * production, and the check costs nothing.
 */
function assertPortRangesAreDisjoint(): void {
  const bases: ReadonlyArray<readonly [string, number]> = [
    ["vnc", FIRST_VNC_PORT],
    ["websockify", FIRST_WEBSOCKET_PORT],
    ["cdp", FIRST_CDP_PORT],
  ];
  for (const [aName, aBase] of bases) {
    for (const [bName, bBase] of bases) {
      if (aName >= bName) continue;
      const aEnd = aBase + DISPLAY_SLOT_COUNT - 1;
      const bEnd = bBase + DISPLAY_SLOT_COUNT - 1;
      if (aBase <= bEnd && bBase <= aEnd) {
        throw new Error(
          `Browser Control port ranges overlap: ${aName} ${aBase}-${aEnd} and ${bName} ${bBase}-${bEnd}`
        );
      }
    }
  }
}
assertPortRangesAreDisjoint();
const processErrors = new WeakMap<ChildProcess, Error>();
const activeProcessGroups = new Set<number>();
process.once("exit", () => {
  for (const processGroupId of activeProcessGroups) {
    try {
      process.kill(-processGroupId, "SIGTERM");
    } catch {
      continue;
    }
  }
});

interface DisplayProcessSet {
  connectionId: string;
  displayNumber: number;
  vncPort: number;
  websocketPort: number;
  cdpPort: number;
  authDirectory: string;
  vncPassword: string;
  processes: ChildProcess[];
}

/**
 * Per-connection VNC credential for trusted server-side callers.
 *
 * Deliberately narrow: it carries the RFB password and nothing else — no
 * display number, no XAUTHORITY path, no VNC port, no process list. Serving it
 * to a remote viewer is the responsibility of the caller, not of this seam.
 */
export interface RemoteBrowserViewCredentials {
  readonly vncPassword: string;
}

export interface RemoteBrowserDisplayController {
  start(connectionId: string): Promise<void>;
  getEnvironment(connectionId: string): { DISPLAY: string; XAUTHORITY: string };
  getWebSocketEndpoint(connectionId: string): { host: "127.0.0.1"; port: number };
  /**
   * The loopback CDP endpoint for this connection's Chromium.
   *
   * Loopback is structural, not a default: `host` is the literal type
   * `"127.0.0.1"`, so a caller cannot be handed a routable address even by
   * accident, and the listener is verified loopback-only at start-up.
   */
  getCdpEndpoint(connectionId: string): { host: "127.0.0.1"; port: number };
  /**
   * Verify the connection's CDP port really is listening on loopback only.
   *
   * Separate from `start()` because Chromium — not this module — creates that
   * listener, so it does not exist yet when the display set is started. The
   * session manager calls this immediately after launching the browser, so a
   * Chromium that ignored the loopback default and bound a routable address is
   * caught before the endpoint is ever disclosed by `/attach`.
   */
  assertCdpEndpointLoopback(connectionId: string): Promise<void>;
  getViewCredentials(connectionId: string): RemoteBrowserViewCredentials;
  close(connectionId: string): Promise<void>;
  closeAll(): Promise<void>;
}

export interface RemoteBrowserDisplayManagerDependencies {
  isDisplayInUse?: (displayNumber: number) => boolean;
  startDisplay?: (
    displayNumber: number,
    vncPort: number,
    websocketPort: number,
    cdpPort: number
  ) => Promise<DisplayProcessSet>;
  stopDisplay?: (resources: DisplayProcessSet) => Promise<void>;
  /**
   * Verifies that a port is listening on loopback only.
   *
   * Injectable because the default implementation shells out to `ss`, and a unit
   * test must be able to assert that the CDP check HAPPENS, on the right port,
   * without a live Chromium to listen on. The default is the real check.
   */
  assertLoopbackListener?: (port: number, service: "VNC" | "WebSocket bridge" | "CDP") => Promise<void>;
}

export class RemoteBrowserDisplayManager {
  private readonly sessions = new Map<string, DisplayProcessSet>();
  private readonly reserved = new Set<string>();
  private readonly reservedDisplays = new Set<number>();
  private readonly isDisplayInUse: NonNullable<
    RemoteBrowserDisplayManagerDependencies["isDisplayInUse"]
  >;
  private readonly startDisplay: NonNullable<
    RemoteBrowserDisplayManagerDependencies["startDisplay"]
  >;
  private readonly stopDisplay: NonNullable<
    RemoteBrowserDisplayManagerDependencies["stopDisplay"]
  >;
  private readonly assertLoopbackListener: NonNullable<
    RemoteBrowserDisplayManagerDependencies["assertLoopbackListener"]
  >;

  constructor(dependencies: RemoteBrowserDisplayManagerDependencies = {}) {
    this.isDisplayInUse = dependencies.isDisplayInUse ?? displayExists;
    this.startDisplay = dependencies.startDisplay ?? startIsolatedDisplay;
    this.stopDisplay = dependencies.stopDisplay ?? stopIsolatedDisplay;
    this.assertLoopbackListener = dependencies.assertLoopbackListener ?? assertLoopbackOnlyListener;
  }

  /**
   * Sessions that are consuming a browser/display stack right now.
   *
   * `sessions` are allocated and not yet closed; `reserved` are starts that are
   * mid-flight. Both count, because both are on the way to owning a stack, and a
   * "starting" session already holds its display slot (`reservedDisplays`) — it
   * only has not yet finished spawning into it.
   *
   * `stopping` is counted too, and correctly so: `close()` removes the entry
   * only after `stopDisplay` has actually torn the processes down, so a session
   * being closed still counts for the whole time its Xvfb/x11vnc/websockify are
   * still alive. `stopped` and `failed` sessions are gone from both collections
   * and no longer count.
   *
   * No collector attachment appears in this count, by construction: `/attach`
   * reads an existing session's CDP endpoint through `getCdpEndpoint` and never
   * calls `start`, so a Collector working inside a human's browser costs no
   * extra slot and no extra Chromium.
   */
  private activeSessionCount(): number {
    return this.sessions.size + this.reserved.size;
  }

  async start(connectionId: string): Promise<void> {
    validateConnectionId(connectionId);
    if (this.sessions.has(connectionId) || this.reserved.has(connectionId)) {
      throw new Error("Remote browser display is already allocated");
    }
    // Capacity is checked BEFORE this connection is reserved, so the count below
    // never includes it, and before any `startDisplay` call, so a refused
    // request spawns no process at all.
    //
    // The check and the reservation are adjacent synchronous statements with no
    // `await` between them, which is what makes two near-simultaneous `/prepare`
    // requests safe on a single event loop: the second one cannot observe a
    // stale count, because the first one's reservation is already visible by
    // the time control returns to the loop. No lock is needed for this, and
    // adding one would only hide the invariant.
    if (this.activeSessionCount() >= MAX_CONCURRENT_BROWSER_SESSIONS) {
      throw new BrowserSessionCapacityError(MAX_CONCURRENT_BROWSER_SESSIONS);
    }

    this.reserved.add(connectionId);
    try {
      for (let displayNumber = FIRST_DISPLAY; displayNumber <= LAST_DISPLAY; displayNumber += 1) {
        if (
          this.isDisplayInUse(displayNumber) ||
          this.isDisplayReserved(displayNumber) ||
          this.reservedDisplays.has(displayNumber)
        ) continue;
        this.reservedDisplays.add(displayNumber);
        // One offset, three disjoint ports, all derived from the same display
        // slot. Deriving rather than searching means a connection's ports are a
        // pure function of its display, so /attach can be answered without any
        // further lookup ambiguity and a re-prepare of the same connection always
        // lands on the same ports.
        const portOffset = displayNumber - FIRST_DISPLAY;
        const vncPort = FIRST_VNC_PORT + portOffset;
        const websocketPort = FIRST_WEBSOCKET_PORT + portOffset;
        const cdpPort = FIRST_CDP_PORT + portOffset;
        try {
          const resources = await this.startDisplay(
            displayNumber,
            vncPort,
            websocketPort,
            cdpPort
          );
          resources.connectionId = connectionId;
          this.sessions.set(connectionId, resources);
          return;
        } finally {
          this.reservedDisplays.delete(displayNumber);
        }
      }
      throw new Error("No isolated browser display is available");
    } finally {
      this.reserved.delete(connectionId);
    }
  }

  getEnvironment(connectionId: string): { DISPLAY: string; XAUTHORITY: string } {
    validateConnectionId(connectionId);
    const resources = this.sessions.get(connectionId);
    if (!resources) throw new Error("Remote browser display is not active");
    return {
      DISPLAY: `:${resources.displayNumber}`,
      XAUTHORITY: join(resources.authDirectory, "Xauthority"),
    };
  }

  getVncEndpoint(connectionId: string): { host: "127.0.0.1"; port: number } {
    validateConnectionId(connectionId);
    const resources = this.sessions.get(connectionId);
    if (!resources) throw new Error("Remote browser display is not active");
    return { host: "127.0.0.1", port: resources.vncPort };
  }

  getWebSocketEndpoint(connectionId: string): { host: "127.0.0.1"; port: number } {
    validateConnectionId(connectionId);
    const resources = this.sessions.get(connectionId);
    if (!resources) throw new Error("Remote browser display is not active");
    return { host: "127.0.0.1", port: resources.websocketPort };
  }

  /**
   * The CDP endpoint for a connection's Chromium, or an error when there is no
   * display.
   *
   * Deliberately absent from the `/prepare` response and from anything the
   * Dashboard can read. It is disclosed only through the grant-authorised
   * `/attach` route, to a caller that has already proven it may act on this
   * connection.
   */
  getCdpEndpoint(connectionId: string): { host: "127.0.0.1"; port: number } {
    validateConnectionId(connectionId);
    const resources = this.sessions.get(connectionId);
    if (!resources) throw new Error("Remote browser display is not active");
    return { host: "127.0.0.1", port: resources.cdpPort };
  }

  async assertCdpEndpointLoopback(connectionId: string): Promise<void> {
    validateConnectionId(connectionId);
    const resources = this.sessions.get(connectionId);
    if (!resources) throw new Error("Remote browser display is not active");
    await this.assertLoopbackListener(resources.cdpPort, "CDP");
  }

  getViewCredentials(connectionId: string): RemoteBrowserViewCredentials {
    validateConnectionId(connectionId);
    const resources = this.sessions.get(connectionId);
    if (!resources) throw new Error("Remote browser display is not active");
    return Object.freeze({ vncPassword: resources.vncPassword });
  }

  async close(connectionId: string): Promise<void> {
    validateConnectionId(connectionId);
    const resources = this.sessions.get(connectionId);
    if (!resources) return;
    await this.stopDisplay(resources);
    this.sessions.delete(connectionId);
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((connectionId) => this.close(connectionId)));
  }

  private isDisplayReserved(displayNumber: number): boolean {
    return [...this.sessions.values()].some((session) => session.displayNumber === displayNumber);
  }
}

function validateConnectionId(connectionId: string): void {
  if (!CONNECTION_ID_PATTERN.test(connectionId)) {
    throw new Error("Invalid connection profile identifier");
  }
}

function displayExists(displayNumber: number): boolean {
  return (
    existsSync(`/tmp/.X${displayNumber}-lock`) ||
    existsSync(`/tmp/.X11-unix/X${displayNumber}`)
  );
}

async function startIsolatedDisplay(
  displayNumber: number,
  vncPort: number,
  websocketPort: number,
  cdpPort: number
): Promise<DisplayProcessSet> {
  const authDirectory = await mkdtemp(join(tmpdir(), `collector-display-${displayNumber}-`));
  const xauthorityPath = join(authDirectory, "Xauthority");
  const vncPasswordPath = join(authDirectory, "vnc-password");
  const cookie = randomBytes(16).toString("hex");
  const vncPassword = randomBytes(6).toString("base64url").slice(0, 8);
  const display = `:${displayNumber}`;
  const processes: ChildProcess[] = [];
  const resources: DisplayProcessSet = {
    connectionId: "",
    displayNumber,
    vncPort,
    websocketPort,
    cdpPort,
    authDirectory,
    vncPassword,
    processes,
  };

  try {
    await writeFile(vncPasswordPath, `${vncPassword}\n`, { mode: 0o600, flag: "wx" });
    await runXauth(xauthorityPath, display, cookie);
    const environment = { ...process.env, DISPLAY: display, XAUTHORITY: xauthorityPath };

    processes.push(startProcess("Xvfb", [display, "-screen", "0", "1280x800x24", "-nolisten", "tcp", "-auth", xauthorityPath], environment));
    await waitUntilReady(processes[0], () => canAuthenticateToDisplay(display, environment));

    processes.push(startProcess("fluxbox", [], environment));
    await assertProcessAlive(processes[1], 250);

    processes.push(
      startProcess(
        "x11vnc",
        ["-display", display, "-localhost", "-rfbport", String(vncPort), "-forever", "-shared", "-passwdfile", vncPasswordPath, "-auth", xauthorityPath],
        environment
      )
    );
    await waitUntilReady(processes[2], () => canConnectToLoopbackPort(vncPort));
    // NOTE: VNC/websockify checks below run inside the module-level
    // startIsolatedDisplay, which cannot see this instance's injected assertion.
    // They keep using the real check; only the CDP path is instance-scoped
    // because it is verified after Chromium has launched.
    await assertLoopbackOnlyListener(vncPort, "VNC");

    processes.push(
      startProcess(
        "websockify",
        ["--web", NOVNC_WEB_ROOT, "127.0.0.1:" + websocketPort, "127.0.0.1:" + vncPort],
        environment
      )
    );
    await waitUntilReady(processes[3], () => canConnectToLoopbackPort(websocketPort));
    await assertLoopbackOnlyListener(websocketPort, "WebSocket bridge");
    return resources;
  } catch (error) {
    await stopIsolatedDisplay(resources);
    throw error;
  }
}

async function runXauth(path: string, display: string, cookie: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("xauth", ["-f", path, "-q"], { stdio: ["pipe", "ignore", "ignore"] });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error("Could not initialize isolated display authorization"));
    });
    child.stdin?.end(`add ${display} . ${cookie}\nexit\n`);
  });
}

function startProcess(command: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(command, args, {
    env,
    stdio: ["ignore", "ignore", "ignore"],
    detached: process.platform !== "win32",
  });
  if (child.pid) activeProcessGroups.add(child.pid);
  child.once("error", (error) => processErrors.set(child, error));
  child.once("exit", () => {
    if (child.pid) activeProcessGroups.delete(child.pid);
  });
  return child;
}

async function assertProcessAlive(child: ChildProcess, timeoutMs: number): Promise<void> {
  await delay(timeoutMs);
  if (processErrors.has(child) || child.exitCode !== null || child.signalCode !== null || child.killed) {
    throw new Error("Isolated browser display process exited during startup");
  }
}

async function waitUntilReady(
  child: ChildProcess,
  isReady: () => boolean | Promise<boolean>
): Promise<void> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (processErrors.has(child) || child.exitCode !== null || child.signalCode !== null || child.killed) {
      throw new Error("Isolated browser display process exited during startup");
    }
    if (await isReady()) return;
    await delay(50);
  }
  throw new Error("Isolated browser display did not become ready");
}

async function assertLoopbackOnlyListener(
  port: number,
  service: "VNC" | "WebSocket bridge" | "CDP"
): Promise<void> {
  const result = spawnSync("ss", ["-lntH"], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Could not verify isolated ${service} listener binding`);
  const listeners = result.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[3])
    .filter((address): address is string => Boolean(address && address.endsWith(`:${port}`)));
  if (
    listeners.length === 0 ||
    !listeners.every((address) => address.startsWith("127.0.0.1:") || address.startsWith("[::1]:"))
  ) {
    throw new Error(`Isolated ${service} must listen on loopback only`);
  }
}

async function canAuthenticateToDisplay(
  display: string,
  environment: NodeJS.ProcessEnv
): Promise<boolean> {
  const result = spawnSync("xdpyinfo", ["-display", display], {
    env: environment,
    stdio: "ignore",
  });
  return result.status === 0;
}

async function canConnectToLoopbackPort(port: number): Promise<boolean> {
  const { createConnection } = await import("node:net");
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function stopIsolatedDisplay(resources: DisplayProcessSet): Promise<void> {
  let cleanupFailed = false;
  for (const child of [...resources.processes].reverse()) {
    try {
      await stopProcess(child);
    } catch {
      cleanupFailed = true;
    }
  }
  try {
    await rm(resources.authDirectory, { recursive: true, force: true });
  } catch {
    cleanupFailed = true;
  }
  if (cleanupFailed) throw new Error("Isolated browser display cleanup was incomplete");
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const processGroupId = child.pid;
  const signalGroup = (signal: NodeJS.Signals) => {
    if (!processGroupId || process.platform === "win32") {
      child.kill(signal);
      return;
    }
    process.kill(-processGroupId, signal);
  };
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  signalGroup("SIGTERM");
  const didExit = await Promise.race([exited.then(() => true), delay(2_000).then(() => false)]);
  if (!didExit) {
    signalGroup("SIGKILL");
    const killed = await Promise.race([exited.then(() => true), delay(2_000).then(() => false)]);
    if (!killed) throw new Error("Isolated browser process group did not stop");
  }
}
