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
const FIRST_VNC_PORT = 6100;
const FIRST_WEBSOCKET_PORT = 7100;
const NOVNC_WEB_ROOT = "/usr/share/novnc";
const STARTUP_TIMEOUT_MS = 10_000;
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
  getViewCredentials(connectionId: string): RemoteBrowserViewCredentials;
  close(connectionId: string): Promise<void>;
  closeAll(): Promise<void>;
}

export interface RemoteBrowserDisplayManagerDependencies {
  isDisplayInUse?: (displayNumber: number) => boolean;
  startDisplay?: (
    displayNumber: number,
    vncPort: number,
    websocketPort: number
  ) => Promise<DisplayProcessSet>;
  stopDisplay?: (resources: DisplayProcessSet) => Promise<void>;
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

  constructor(dependencies: RemoteBrowserDisplayManagerDependencies = {}) {
    this.isDisplayInUse = dependencies.isDisplayInUse ?? displayExists;
    this.startDisplay = dependencies.startDisplay ?? startIsolatedDisplay;
    this.stopDisplay = dependencies.stopDisplay ?? stopIsolatedDisplay;
  }

  async start(connectionId: string): Promise<void> {
    validateConnectionId(connectionId);
    if (this.sessions.has(connectionId) || this.reserved.has(connectionId)) {
      throw new Error("Remote browser display is already allocated");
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
        const portOffset = displayNumber - FIRST_DISPLAY;
        const vncPort = FIRST_VNC_PORT + portOffset;
        const websocketPort = FIRST_WEBSOCKET_PORT + portOffset;
        try {
          const resources = await this.startDisplay(displayNumber, vncPort, websocketPort);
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
  websocketPort: number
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

async function assertLoopbackOnlyListener(port: number, service: "VNC" | "WebSocket bridge"): Promise<void> {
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
