import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  BrowserSessionCapacityError,
  MAX_CONCURRENT_BROWSER_SESSIONS,
  RemoteBrowserDisplayManager,
} from "../src/remote-browser-display-manager.js";
import type { ChildProcess } from "node:child_process";

interface FakeDisplay {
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
    startDisplay: async (displayNumber, vncPort, _websocketPort, cdpPort) => {
      const display: FakeDisplay = {
        connectionId: "",
        displayNumber,
        vncPort,
        websocketPort: 7100 + displayNumber - 100,
        cdpPort,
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
    startDisplay: async (displayNumber, vncPort, _websocketPort, cdpPort) => {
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
        cdpPort,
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

// ---------------------------------------------------------------------------
// CDP endpoint allocation
//
// The collector attaches to the human's browser over CDP instead of launching
// and signing into a second one. These tests pin the properties that make that
// safe: one deterministic port per connection, provably disjoint from every
// other service this process starts, and always loopback.
// ---------------------------------------------------------------------------

test("cdp: one deterministic loopback endpoint per connection, derived from its display", async () => {
  const { manager, started } = createManager();
  await Promise.all([manager.start("connection-A"), manager.start("connection-B")]);

  assert.equal(started[0].cdpPort, 7200);
  assert.equal(started[1].cdpPort, 7201);

  const a = manager.getCdpEndpoint("connection-A");
  const b = manager.getCdpEndpoint("connection-B");

  assert.equal(a.host, "127.0.0.1", "the host is loopback by construction, never configurable");
  assert.equal(b.host, "127.0.0.1");
  assert.notEqual(a.port, b.port, "two open connections never share a CDP port");
  assert.equal(a.port, started[0].cdpPort);
  assert.equal(b.port, started[1].cdpPort);

  // Same input, same answer: the port is a pure function of the display slot, so
  // a re-prepare of one connection can never land on another's browser.
  assert.deepEqual(manager.getCdpEndpoint("connection-A"), a);

  assert.throws(
    () => manager.getCdpEndpoint("../connection-A"),
    /Invalid connection profile identifier/,
    "the id is validated like every other accessor, so it cannot reach the registry under another key"
  );
});

test("cdp: no CDP port can collide with VNC, websockify, Browser Control 7443 or Postgres 5432", async () => {
  const { manager, started } = createManager();
  // Two sessions at a time — the concurrency ceiling, which has its own tests —
  // across several rounds, so the allocator still hands out many distinct slots.
  // Uniqueness is asserted only among sessions that are LIVE AT THE SAME TIME:
  // a slot freed by close() is legitimately re-derived for the next session, so
  // "never handed out twice" across sequential sessions would be the wrong
  // assertion anyway.
  const live: Array<{ display: FakeDisplay; cdp: number }> = [];
  for (let round = 0; round < 3; round += 1) {
    const ids = [`connection-${round}-A`, `connection-${round}-B`];
    await Promise.all(ids.map((id) => manager.start(id)));
    for (const id of ids) {
      const display = displayFor(started, id);
      live.push({ display, cdp: manager.getCdpEndpoint(id).port });
    }
    const concurrentlyLive = live.slice(-ids.length).map((entry) => entry.cdp);
    assert.equal(
      new Set(concurrentlyLive).size,
      concurrentlyLive.length,
      `cdp ports ${concurrentlyLive.join(",")} must be distinct while both sessions are live`
    );
    await Promise.all(ids.map((id) => manager.close(id)));
  }

  const seen = new Set<number>();
  for (const { display, cdp } of live) {

    assert.ok(
      cdp >= 7200 && cdp <= 7299,
      `cdp port ${cdp} must stay inside its own 7200-7299 range`
    );
    assert.notEqual(cdp, display.vncPort, `cdp ${cdp} must not equal vnc ${display.vncPort}`);
    assert.notEqual(
      cdp,
      display.websocketPort,
      `cdp ${cdp} must not equal websockify ${display.websocketPort}`
    );
    assert.notEqual(cdp, 7443, "cdp must never land on the Browser Control HTTP listener");
    assert.notEqual(cdp, 5432, "cdp must never land on the local Postgres port");
    // Whole-range assertions, not just the sampled slots.
    assert.ok(!(cdp >= 6100 && cdp <= 6199), `cdp ${cdp} inside the VNC range`);
    assert.ok(!(cdp >= 7100 && cdp <= 7199), `cdp ${cdp} inside the websockify range`);

    // Across the whole run the allocator must have used several different slots,
    // otherwise the per-round uniqueness assertion above proved nothing.
    seen.add(cdp);
  }
  assert.ok(seen.size >= 2, `expected several distinct cdp ports, saw ${seen.size}`);
});

test("cdp: the endpoint disappears with its display and never leaks to another connection", async () => {
  const { manager, started, stopped } = createManager();
  await manager.start("connection-A");
  await manager.start("connection-B");

  const aPort = manager.getCdpEndpoint("connection-A").port;

  await manager.close("connection-A");

  assert.equal(stopped.length, 1, "the display set is released with the connection");
  assert.throws(
    () => manager.getCdpEndpoint("connection-A"),
    /not active/,
    "a stopped connection has no endpoint — /attach cannot hand out a dead browser"
  );

  assert.equal(
    manager.getCdpEndpoint("connection-B").port,
    started[1].cdpPort,
    "closing A leaves B's endpoint untouched"
  );
  assert.notEqual(manager.getCdpEndpoint("connection-B").port, aPort);

  await manager.closeAll();
  assert.throws(() => manager.getCdpEndpoint("connection-B"), /not active/);
});

test("cdp: the loopback assertion runs against the connection's own port", async () => {
  // The default check shells out to `ss`, so it is injected here: what matters
  // is that the verification HAPPENS and names the right port, not that a real
  // Chromium is listening.
  const checked: { port: number; service: string }[] = [];
  const manager = new RemoteBrowserDisplayManager({
    isDisplayInUse: () => false,
    startDisplay: async (displayNumber, vncPort, websocketPort, cdpPort) => ({
      connectionId: "",
      displayNumber,
      vncPort,
      websocketPort,
      cdpPort,
      authDirectory: "/internal/display-auth",
      vncPassword: "test-only",
      processes: [],
    }),
    stopDisplay: async () => undefined,
    assertLoopbackListener: async (port, service) => {
      checked.push({ port, service });
    },
  });

  await manager.start("connection-A");
  await manager.assertCdpEndpointLoopback("connection-A");

  assert.deepEqual(checked, [{ port: 7200, service: "CDP" }]);

  await assert.rejects(
    manager.assertCdpEndpointLoopback("connection-B"),
    /not active/,
    "verification refuses to bless a port for a connection with no display"
  );
  assert.equal(checked.length, 1, "and no second check was performed");
});

test("cdp: a routable CDP listener is refused", async () => {
  // The whole point of the assertion: if Chromium ever bound 0.0.0.0 instead of
  // loopback, attaching would expose a live authenticated Meta session to the
  // network. That must fail the attach, not be logged and ignored.
  const manager = new RemoteBrowserDisplayManager({
    isDisplayInUse: () => false,
    startDisplay: async (displayNumber, vncPort, websocketPort, cdpPort) => ({
      connectionId: "",
      displayNumber,
      vncPort,
      websocketPort,
      cdpPort,
      authDirectory: "/internal/display-auth",
      vncPassword: "test-only",
      processes: [],
    }),
    stopDisplay: async () => undefined,
    assertLoopbackListener: async () => {
      throw new Error("CDP must listen on loopback only");
    },
  });

  await manager.start("connection-A");
  await assert.rejects(
    manager.assertCdpEndpointLoopback("connection-A"),
    /loopback only/,
    "a non-loopback CDP listener fails the attach instead of being disclosed"
  );
});

/**
 * Concurrent-session cap.
 *
 * Every assertion below runs against a `startDisplay` recorder, so "no resource
 * was spawned" is proven by the absence of a recorded spawn rather than by an
 * assertion about a thrown message alone.
 */
test("capacity: the first session is allowed", async () => {
  const { manager, started } = createManager();

  await manager.start("connection-A");

  assert.equal(started.length, 1);
  assert.equal(manager.getEnvironment("connection-A").DISPLAY, ":100");
});

test("capacity: the second simultaneous session is allowed", async () => {
  const { manager, started } = createManager();

  await Promise.all([manager.start("connection-A"), manager.start("connection-B")]);

  assert.equal(started.length, 2);
  assert.equal(manager.getEnvironment("connection-A").DISPLAY, ":100");
  assert.equal(manager.getEnvironment("connection-B").DISPLAY, ":101");
});

test("capacity: a third session is rejected and spawns no display at all", async () => {
  const { manager, started, stopped } = createManager();
  await manager.start("connection-A");
  await manager.start("connection-B");
  const spawnedBefore = started.length;

  await assert.rejects(
    manager.start("connection-C"),
    BrowserSessionCapacityError,
    "the third session must be refused by the capacity error, not a generic failure"
  );

  assert.equal(
    started.length,
    spawnedBefore,
    "a refused session must not spawn Xvfb/x11vnc/websockify/Chromium resources"
  );
  assert.deepEqual(stopped, [], "a refused session must not need tearing down either");
  assert.throws(
    () => manager.getEnvironment("connection-C"),
    /not active/,
    "the refused session owns no display"
  );
  assert.equal(
    manager.getEnvironment("connection-A").DISPLAY,
    ":100",
    "existing sessions are untouched by the refusal"
  );
  assert.equal(manager.getEnvironment("connection-B").DISPLAY, ":101");
});

test("capacity: two simultaneous starts cannot both slip past the cap", async () => {
  const { manager, started } = createManager();

  const results = await Promise.allSettled([
    manager.start("connection-A"),
    manager.start("connection-B"),
    manager.start("connection-C"),
  ]);

  const fulfilled = results.filter((result) => result.status === "fulfilled");
  const rejected = results.filter((result) => result.status === "rejected");
  assert.equal(fulfilled.length, 2, "exactly two concurrent starts may succeed");
  assert.equal(rejected.length, 1, "the third concurrent start must be refused");
  assert.ok(
    rejected[0].status === "rejected" &&
      rejected[0].reason instanceof BrowserSessionCapacityError,
    "the refusal is the capacity error, so it is not an unrelated launch failure"
  );
  assert.equal(started.length, 2, "only the two allowed sessions spawned anything");
});

test("capacity: closing a session releases its slot for a new one", async () => {
  const { manager, started } = createManager();
  await manager.start("connection-A");
  await manager.start("connection-B");
  await assert.rejects(manager.start("connection-C"), BrowserSessionCapacityError);

  await manager.close("connection-A");

  await manager.start("connection-C");

  assert.equal(started.length, 3, "the freed slot was used by the new session");
  assert.throws(
    () => manager.getEnvironment("connection-A"),
    /not active/,
    "the closed session no longer holds resources"
  );
  assert.equal(manager.getEnvironment("connection-C").DISPLAY, ":100");
});

test("capacity: a session being closed still counts until its resources are gone", async () => {
  // Held in an object so TypeScript does not narrow the field to `never` from
  // the initializer alone; it is only ever assigned inside the callback below.
  const teardown: { release: (() => void) | null } = { release: null };
  const stopped: FakeDisplay[] = [];
  const manager = new RemoteBrowserDisplayManager({
    isDisplayInUse: () => false,
    startDisplay: async (displayNumber, vncPort, _websocketPort, cdpPort) => {
      const display: FakeDisplay = {
        connectionId: "",
        displayNumber,
        vncPort,
        websocketPort: 7100 + displayNumber - 100,
        cdpPort,
        authDirectory: "/internal/display-auth",
        vncPassword: `test-only-vnc-password-${displayNumber}`,
        processes: [],
      };
      return display;
    },
    // Models the real `close()` ordering: the session is only removed from the
    // registry AFTER the display processes are actually down.
    stopDisplay: async (display) => {
      stopped.push(display);
      await new Promise<void>((resolve) => {
        teardown.release = resolve;
      });
    },
  });
  await manager.start("connection-A");
  await manager.start("connection-B");

  const closing = manager.close("connection-A");
  await assert.rejects(
    manager.start("connection-C"),
    BrowserSessionCapacityError,
    "a session that is still tearing down must keep counting against the cap"
  );

  teardown.release?.();
  await closing;

  await manager.start("connection-C");
  assert.equal(stopped.length, 1, "only the closed session was torn down");
});

test("capacity: a failed session creation releases its reserved slot", async () => {
  let attempts = 0;
  const manager = new RemoteBrowserDisplayManager({
    isDisplayInUse: () => false,
    startDisplay: async (displayNumber, vncPort, _websocketPort, cdpPort) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("Xvfb failed to start");
      }
      return {
        connectionId: "",
        displayNumber,
        vncPort,
        websocketPort: 7100 + displayNumber - 100,
        cdpPort,
        authDirectory: "/internal/display-auth",
        vncPassword: `test-only-vnc-password-${displayNumber}`,
        processes: [],
      };
    },
    stopDisplay: async () => undefined,
  });

  await assert.rejects(manager.start("connection-A"), /Xvfb failed to start/);

  // The failed attempt must not have consumed a permanent slot.
  await manager.start("connection-A");
  await manager.start("connection-B");
  await assert.rejects(
    manager.start("connection-C"),
    BrowserSessionCapacityError,
    "after the failure the cap is still exactly two, not one"
  );
});

test("capacity: a collector CDP attachment costs no session slot", async () => {
  const { manager, started } = createManager();
  await manager.start("connection-A");

  // Production collection attaches over CDP to a browser that already exists.
  // `/attach` resolves through getCdpEndpoint, which is a pure read: it must not
  // allocate a display, spawn a process, or consume capacity.
  for (let i = 0; i < 5; i += 1) {
    assert.deepEqual(manager.getCdpEndpoint("connection-A"), {
      host: "127.0.0.1",
      port: started[0].cdpPort,
    });
  }
  assert.equal(started.length, 1, "repeated attaches spawn nothing");

  // The cap still has room for a second real browser alongside the attachment.
  await manager.start("connection-B");
  await assert.rejects(manager.start("connection-C"), BrowserSessionCapacityError);
});
