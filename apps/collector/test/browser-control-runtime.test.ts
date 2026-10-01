import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrowserContext } from "playwright";
import {
  BrowserControlRuntime,
  type BrowserSessionHost,
} from "../src/browser-control-runtime.js";
import { BrowserSessionManager } from "../src/browser-session-manager.js";

/**
 * Unit tests for the persistent browser owner.
 *
 * Nothing here starts Chromium, Xvfb, x11vnc or websockify, and nothing binds
 * a port. Two levels are covered:
 *
 *   - most tests drive the runtime through the BrowserSessionHost port with a
 *     hand-written fake host, so the runtime's own lifetime rules are the only
 *     thing under test;
 *   - the final test drives the SAME runtime with the real BrowserSessionManager
 *     wired to fake launchers, which proves the real manager structurally
 *     satisfies the port and that the seam fits the existing implementation.
 */

interface FakeHost {
  host: BrowserSessionHost;
  created: number;
  prepared: string[];
  closed: string[];
  shutdownCalls: number;
  closeAllCalls: number;
  failNextPrepare: Error | null;
  failShutdown: Error | null;
  failClose: Error | null;
  statuses: Map<string, string>;
}

function fakeHost(): FakeHost {
  const state: FakeHost = {
    host: null as unknown as BrowserSessionHost,
    created: 0,
    prepared: [],
    closed: [],
    shutdownCalls: 0,
    closeAllCalls: 0,
    failNextPrepare: null,
    failShutdown: null,
    failClose: null,
    statuses: new Map(),
  };

  state.host = {
    prepare: async (connectionId, options) => {
      state.prepared.push(`${connectionId}:${options.mode}`);
      if (state.failNextPrepare) {
        const error = state.failNextPrepare;
        state.failNextPrepare = null;
        state.statuses.set(connectionId, "failed");
        throw error;
      }
      state.statuses.set(connectionId, "ready");
      return "ready";
    },
    getStatus: (connectionId) => (state.statuses.get(connectionId) ?? "stopped") as never,
    close: async (connectionId) => {
      state.closed.push(connectionId);
      if (state.failClose) throw state.failClose;
      state.statuses.set(connectionId, "stopped");
    },
    closeAll: async () => {
      state.closeAllCalls += 1;
    },
    shutdown: async () => {
      state.shutdownCalls += 1;
      if (state.failShutdown) throw state.failShutdown;
    },
  };

  return state;
}

function runtimeHarness() {
  const fake = fakeHost();
  const runtime = new BrowserControlRuntime({
    createSessionHost: () => {
      fake.created += 1;
      return fake.host;
    },
  });
  return { runtime, fake };
}

test("1. start() creates exactly one long-lived session host and accepts work", async () => {
  const { runtime, fake } = runtimeHarness();

  assert.equal(runtime.runtimeState, "created");
  assert.equal(fake.created, 0, "no host exists before start()");

  await runtime.start();

  assert.equal(runtime.runtimeState, "running");
  assert.equal(fake.created, 1);
  assert.deepEqual(runtime.activeConnectionIds, []);

  // Idempotent: a second start() must not orphan a first host.
  await runtime.start();
  assert.equal(fake.created, 1);
});

test("1b. lifecycle calls before start() are refused instead of implicitly owning anything", async () => {
  const { runtime, fake } = runtimeHarness();

  await assert.rejects(runtime.prepare("connection-a"), /has not been started/);
  await assert.rejects(runtime.close("connection-a"), /has not been started/);
  assert.equal(fake.created, 0);
  assert.deepEqual(fake.prepared, []);
  assert.deepEqual(fake.closed, []);
});

test("2. prepare retains the session instead of closing it when it returns", async () => {
  const { runtime, fake } = runtimeHarness();
  await runtime.start();

  const session = await runtime.prepare("connection-a");

  assert.equal(session.connectionId, "connection-a");
  assert.equal(session.status, "ready");
  assert.equal(session.reused, false);
  assert.deepEqual(fake.prepared, ["connection-a:human"], "must prepare a human session");
  assert.deepEqual(
    fake.closed,
    [],
    "the core difference from the Collector lifecycle: nothing is closed on the way out"
  );
  assert.deepEqual(fake.closeAllCalls, 0, "no implicit closeAll after prepare");
  assert.deepEqual([...runtime.activeConnectionIds], ["connection-a"]);

  // Still alive on a later tick, with no intervening lifecycle call.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(fake.closed, []);
  assert.deepEqual([...runtime.activeConnectionIds], ["connection-a"]);
});

test("3. multiple connections keep independent lifecycle state", async () => {
  const { runtime, fake } = runtimeHarness();
  await runtime.start();

  await runtime.prepare("connection-a");
  await runtime.prepare("connection-b");

  assert.deepEqual(fake.prepared, ["connection-a:human", "connection-b:human"]);
  assert.deepEqual([...runtime.activeConnectionIds].sort(), ["connection-a", "connection-b"]);

  // Reusing a ready connection is preserved, not rejected and not re-launched.
  const again = await runtime.prepare("connection-a");
  assert.equal(again.status, "ready");
  assert.equal(again.reused, true);
  assert.equal(fake.prepared.length, 3, "reuse is recorded once, never a second launch");
  assert.equal(again.reused, (await runtime.prepare("connection-b")).reused);
});

test("4. close(connection-a) closes only connection A and leaves B active", async () => {
  const { runtime, fake } = runtimeHarness();
  await runtime.start();
  await runtime.prepare("connection-a");
  await runtime.prepare("connection-b");

  await runtime.close("connection-a");

  assert.deepEqual(fake.closed, ["connection-a"]);
  assert.deepEqual([...runtime.activeConnectionIds], ["connection-b"]);
  assert.equal(fake.statuses.get("connection-b"), "ready");

  // Repeated close is a no-op, not an error (host semantics, preserved).
  await runtime.close("connection-a");
  assert.deepEqual(fake.closed, ["connection-a", "connection-a"]);
  assert.deepEqual([...runtime.activeConnectionIds], ["connection-b"]);
});

test("5. shutdown() closes every active connection and the underlying host", async () => {
  const { runtime, fake } = runtimeHarness();
  await runtime.start();
  await runtime.prepare("connection-a");
  await runtime.prepare("connection-b");

  await runtime.shutdown();

  assert.equal(fake.shutdownCalls, 1, "the host is shut down, which releases sessions and displays");
  assert.equal(runtime.runtimeState, "stopped");
  assert.deepEqual([...runtime.activeConnectionIds], [], "no session is left tracked");
  assert.equal(fake.created, 1, "no replacement host is created");
});

test("6. repeated shutdown does not fail and does not tear down twice", async () => {
  const { runtime, fake } = runtimeHarness();
  await runtime.start();
  await runtime.prepare("connection-a");

  await runtime.shutdown();
  await assert.doesNotReject(runtime.shutdown());
  await assert.doesNotReject(runtime.shutdown());

  assert.equal(fake.shutdownCalls, 1, "exactly one teardown, however many callers ask");
  assert.equal(runtime.runtimeState, "stopped");

  // A stopped owner refuses new work and never silently restarts.
  await assert.rejects(runtime.prepare("connection-a"), /has shut down/);
  await assert.rejects(runtime.close("connection-a"), /has shut down/);
  await assert.rejects(runtime.start(), /has shut down/);
  assert.equal(fake.prepared.length, 1, "no work is accepted after shutdown");
});

test("6b. concurrent shutdowns share one teardown", async () => {
  const { runtime, fake } = runtimeHarness();
  await runtime.start();
  await runtime.prepare("connection-a");

  await Promise.all([runtime.shutdown(), runtime.shutdown(), runtime.shutdown()]);

  assert.equal(fake.shutdownCalls, 1);
});

test("7. a failed prepare leaves no tracked session and no retained resources", async () => {
  const { runtime, fake } = runtimeHarness();
  await runtime.start();
  fake.failNextPrepare = new Error("Chromium startup failed");

  await assert.rejects(runtime.prepare("connection-a"), /Chromium startup failed/);

  assert.deepEqual([...runtime.activeConnectionIds], [], "a failed connection is never tracked");
  assert.deepEqual(
    fake.closed,
    ["connection-a"],
    "the runtime forces a release so no half-built session can be kept"
  );

  // A later prepare can still succeed for the same id.
  assert.equal((await runtime.prepare("connection-a")).status, "ready");
  assert.deepEqual([...runtime.activeConnectionIds], ["connection-a"]);
});

test("7b. a failure while releasing a failed prepare still reports the original error", async () => {
  const { runtime, fake } = runtimeHarness();
  await runtime.start();
  fake.failNextPrepare = new Error("original failure");
  fake.failClose = new Error("cleanup failure");

  await assert.rejects(runtime.prepare("connection-a"), /original failure/);
  assert.deepEqual([...runtime.activeConnectionIds], []);
});

test("a failing host shutdown surfaces the error but still stops the owner", async () => {
  const { runtime, fake } = runtimeHarness();
  await runtime.start();
  await runtime.prepare("connection-a");
  fake.failShutdown = new Error("display cleanup was incomplete");

  await assert.rejects(runtime.shutdown(), /display cleanup was incomplete/);

  assert.equal(runtime.runtimeState, "stopped", "the owner never stays half-live after a teardown error");
  assert.deepEqual([...runtime.activeConnectionIds], []);

  // The failed teardown is memoized, not retried: a second shutdown replays the
  // same rejection instead of tearing the host down twice.
  await assert.rejects(runtime.shutdown(), /display cleanup was incomplete/);
  assert.equal(fake.shutdownCalls, 1, "a failed teardown is never retried");
});

test("the real BrowserSessionManager satisfies the port and is driven through the runtime", async () => {
  const launched: Array<{ profileDirectory: string; headless: boolean }> = [];
  const displayEvents: string[] = [];
  const manager = new BrowserSessionManager("/collector/profiles", {
    launchPersistentContext: async (profileDirectory, options) => {
      launched.push({ profileDirectory, headless: options.headless });
      return { close: async () => undefined } as unknown as BrowserContext;
    },
    remoteDisplays: {
      start: async (connectionId) => { displayEvents.push(`start:${connectionId}`); },
      getEnvironment: () => ({ DISPLAY: ":100", XAUTHORITY: "/internal/Xauthority" }),
      getWebSocketEndpoint: () => ({ host: "127.0.0.1", port: 7100 }),
      getViewCredentials: () => ({ vncPassword: "test-only-vnc-password" }),
      close: async (connectionId) => { displayEvents.push(`close:${connectionId}`); },
      closeAll: async () => undefined,
    },
    ensureDirectory: () => undefined,
  });

  // The port is structural: this line stops compiling if the runtime ever needs
  // more of the manager than the manager provides.
  const host: BrowserSessionHost = manager;
  const runtime = new BrowserControlRuntime({ createSessionHost: () => host });

  await runtime.start();
  const session = await runtime.prepare("connection-a");
  assert.equal(session.status, "ready");
  assert.deepEqual(launched, [
    { profileDirectory: "/collector/profiles/connections/connection-a", headless: false },
  ]);

  await runtime.shutdown();
  assert.equal(manager.getStatus("connection-a"), "stopped");
  assert.deepEqual(displayEvents, ["start:connection-a", "close:connection-a"]);
});
