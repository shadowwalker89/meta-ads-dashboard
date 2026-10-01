import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { RemoteBrowserDisplayManager } from "../src/remote-browser-display-manager.js";
import type { ChildProcess } from "node:child_process";

interface FakeDisplay {
  connectionId: string;
  displayNumber: number;
  vncPort: number;
  websocketPort: number;
  authDirectory: string;
  vncPassword: string;
  processes: ChildProcess[];
}

/**
 * Assertions never compare or print raw passwords. A non-reversible digest
 * keeps assertion failures free of credential material while still detecting
 * any mismatch.
 */
function fingerprint(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

function createManager() {
  const started: FakeDisplay[] = [];
  const stopped: FakeDisplay[] = [];
  const manager = new RemoteBrowserDisplayManager({
    isDisplayInUse: () => false,
    startDisplay: async (displayNumber, vncPort) => {
      const display: FakeDisplay = {
        connectionId: "",
        displayNumber,
        vncPort,
        websocketPort: 7100 + displayNumber - 100,
        authDirectory: "/internal/display-auth",
        vncPassword: `test-only-vnc-password-${displayNumber}`,
        processes: [],
      };
      started.push(display);
      return display;
    },
    stopDisplay: async (display) => {
      stopped.push(display);
    },
  });
  return { manager, started, stopped };
}

function displayFor(started: FakeDisplay[], connectionId: string): FakeDisplay {
  const display = started.find((entry) => entry.connectionId === connectionId);
  if (!display) throw new Error(`no fake display recorded for ${connectionId}`);
  return display;
}

test("each connection receives distinct deterministic localhost VNC and WebSocket endpoints", async () => {
  const { manager, started } = createManager();
  await Promise.all([manager.start("connection-A"), manager.start("connection-B")]);

  assert.ok(started.every(({ displayNumber }) => displayNumber >= 100 && displayNumber <= 199));
  assert.equal(started[0].displayNumber, 100);
  assert.equal(started[1].displayNumber, 101);
  assert.equal(started[0].vncPort, 6100);
  assert.equal(started[1].vncPort, 6101);
  assert.equal(started[0].websocketPort, 7100);
  assert.equal(started[1].websocketPort, 7101);
  assert.notEqual(started[0].displayNumber, started[1].displayNumber);
  assert.notEqual(started[0].vncPort, started[1].vncPort);
  assert.notEqual(started[0].websocketPort, started[1].websocketPort);
  assert.deepEqual(manager.getWebSocketEndpoint("connection-A"), {
    host: "127.0.0.1",
    port: started.find(({ connectionId }) => connectionId === "connection-A")?.websocketPort,
  });
  assert.deepEqual(manager.getVncEndpoint("connection-A"), {
    host: "127.0.0.1",
    port: started.find(({ connectionId }) => connectionId === "connection-A")?.vncPort,
  });
  assert.deepEqual(manager.getEnvironment("connection-A"), {
    DISPLAY: `:${started.find(({ connectionId }) => connectionId === "connection-A")?.displayNumber}`,
    XAUTHORITY: "/internal/display-auth/Xauthority",
  });
  assert.throws(() => manager.getEnvironment("../connection-A"), /Invalid connection profile identifier/);
});

test("stopping connection A leaves connection B active", async () => {
  const { manager, started, stopped } = createManager();
  await manager.start("connection-A");
  await manager.start("connection-B");
  await manager.close("connection-A");

  assert.equal(stopped.length, 1);
  assert.equal(stopped[0].connectionId, "connection-A");
  assert.equal(manager.getEnvironment("connection-B").DISPLAY, `:${started[1].displayNumber}`);
  assert.equal(manager.getWebSocketEndpoint("connection-B").port, started[1].websocketPort);
});

test("failed partial startup does not leak its reserved display", async () => {
  const started: number[] = [];
  let attempts = 0;
  const manager = new RemoteBrowserDisplayManager({
    isDisplayInUse: () => false,
    startDisplay: async (displayNumber, vncPort) => {
      attempts += 1;
      if (attempts === 1) {
        started.push(displayNumber);
        throw new Error("VNC startup failed after allocating display");
      }
      return {
        connectionId: "",
        displayNumber,
        vncPort,
        websocketPort: 7100 + displayNumber - 100,
        authDirectory: "/internal/display-auth",
        vncPassword: `test-only-vnc-password-${displayNumber}`,
        processes: [],
      };
    },
    stopDisplay: async () => undefined,
  });

  await assert.rejects(manager.start("connection-A"), /VNC startup failed/);
  await manager.start("connection-B");
  assert.equal(manager.getEnvironment("connection-B").DISPLAY, `:${started[0]}`);
});

test("session lookups reject filesystem paths and expose only the local display", async () => {
  const { manager, started } = createManager();
  await manager.start("connection-A");

  assert.throws(() => manager.getEnvironment("/home/collector/profile"), /Invalid connection profile identifier/);
  assert.equal(manager.getEnvironment("connection-A").DISPLAY, `:${started[0].displayNumber}`);
  assert.equal(manager.getEnvironment("connection-A").XAUTHORITY.endsWith("/Xauthority"), true);
  assert.deepEqual(manager.getWebSocketEndpoint("connection-A"), {
    host: "127.0.0.1",
    port: started[0].websocketPort,
  });
});

test("an active connection returns only its own VNC password", async () => {
  const { manager, started } = createManager();
  await manager.start("connection-A");

  const credentials = manager.getViewCredentials("connection-A");
  assert.ok(
    fingerprint(credentials.vncPassword) === fingerprint(displayFor(started, "connection-A").vncPassword),
    "connection A must receive the password stored for connection A"
  );
});

test("view credentials are isolated per connection and never leak display details", async () => {
  const { manager, started } = createManager();
  await Promise.all([manager.start("connection-A"), manager.start("connection-B")]);

  const credentialsA = manager.getViewCredentials("connection-A");
  const credentialsB = manager.getViewCredentials("connection-B");
  assert.ok(
    fingerprint(credentialsA.vncPassword) !== fingerprint(credentialsB.vncPassword),
    "connection A and connection B must not share a VNC password"
  );
  assert.ok(
    fingerprint(credentialsB.vncPassword) === fingerprint(displayFor(started, "connection-B").vncPassword),
    "connection B must receive the password stored for connection B"
  );

  // The credential API carries the password and nothing else: no host, no port,
  // no DISPLAY, no XAUTHORITY, no passwdfile path.
  assert.deepEqual(Object.keys(credentialsA), ["vncPassword"]);
  assert.throws(
    () => {
      (credentialsA as { vncPassword: string }).vncPassword = "tampered";
    },
    TypeError
  );
});

test("view credentials reject unknown, malformed and closed connections", async () => {
  const { manager } = createManager();
  assert.throws(() => manager.getViewCredentials("connection-A"), /Remote browser display is not active/);

  await manager.start("connection-A");
  assert.throws(
    () => manager.getViewCredentials("/home/collector/profile"),
    /Invalid connection profile identifier/
  );
  assert.throws(() => manager.getViewCredentials("connection-Z"), /Remote browser display is not active/);

  await manager.close("connection-A");
  assert.throws(() => manager.getViewCredentials("connection-A"), /Remote browser display is not active/);

  await manager.start("connection-B");
  await manager.closeAll();
  assert.throws(() => manager.getViewCredentials("connection-B"), /Remote browser display is not active/);
});
