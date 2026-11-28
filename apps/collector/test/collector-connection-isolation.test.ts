/**
 * Collector profile isolation, as exercised through the real BrowserSessionManager.
 *
 * The resolver's own tests are in collector-profile.test.ts. These cover what
 * happens when a Meta connection is actually used: which directory is handed to
 * Playwright, whether that directory is reused, and whether the human
 * Browser Control profiles stay untouched.
 *
 * No Chromium, no network, no Facebook. The fake launcher records the directory
 * it was given, which is the only thing under test — a real browser could not
 * distinguish a correct profile path from an incorrect one any more sharply than
 * a string comparison does.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrowserContext } from "playwright";
import {
  BrowserSessionManager,
  type BrowserSessionManagerDependencies,
} from "../src/browser-session-manager.js";
import { InvalidProfileIdError } from "../src/collector-profile.js";

const ROOT = "/collector/profiles";
const CONNECTION_A = "be26b40d-c7f5-46c5-853a-886d44cf9c5c";
const CONNECTION_B = "c03d3152-b7cd-4f8c-9d52-b32aa0b6dda6";

interface FakeContext {
  closeCalls: number;
}

function harness(overrides: Partial<BrowserSessionManagerDependencies> = {}) {
  const launched: Array<{ profileDirectory: string; headless: boolean }> = [];
  const created: Array<{ context: BrowserContext; state: FakeContext }> = [];
  const directories: string[] = [];
  const displayEvents: string[] = [];
  const navigations: string[] = [];

  const dependencies: BrowserSessionManagerDependencies = {
    launchPersistentContext: async (profileDirectory, options) => {
      launched.push({ profileDirectory, headless: options.headless });
      const state: FakeContext = { closeCalls: 0 };
      const context = {
        close: async () => {
          state.closeCalls += 1;
        },
      } as unknown as BrowserContext;
      created.push({ context, state });
      return context;
    },
    remoteDisplays: {
      start: async (connectionId) => {
        displayEvents.push(`start:${connectionId}`);
      },
      getEnvironment: () => ({ DISPLAY: ":99", XAUTHORITY: "/dev/null" }),
      getWebSocketEndpoint: (connectionId) => ({ host: "127.0.0.1", port: 7000, path: connectionId }),
      getCdpEndpoint: (connectionId) => ({ host: "127.0.0.1", port: 7200, path: connectionId }),
      assertCdpEndpointLoopback: async () => undefined,
      getViewCredentials: (connectionId) => ({ vncPassword: `test-only-${connectionId}` }),
      close: async (connectionId) => {
        displayEvents.push(`close:${connectionId}`);
      },
      closeAll: async () => undefined,
    },
    navigateConnectionContext: async (connectionId, _context, url) => {
      navigations.push(`${connectionId}:${url}`);
    },
    ensureDirectory: (directory) => directories.push(directory),
    ...overrides,
  };

  const manager = new BrowserSessionManager(ROOT, dependencies);
  return { manager, launched, created, directories, displayEvents, navigations };
}

// ---------------------------------------------------------------------------
// Phase 2 / 3: the Collector namespace
// ---------------------------------------------------------------------------

test("collector: a connection resolves into the collector-connections namespace", async () => {
  const { manager, launched, directories } = harness();

  await manager.getCollectorContext(CONNECTION_A);

  assert.deepEqual(launched, [
    { profileDirectory: `${ROOT}/collector-connections/${CONNECTION_A}`, headless: true },
  ]);
  assert.deepEqual(directories, launched.map(({ profileDirectory }) => profileDirectory));
});

test("collector: resolving a path creates nothing on disk", () => {
  const { manager, launched, directories } = harness();

  const path = manager.collectorProfilePath(CONNECTION_A);

  assert.equal(path, `${ROOT}/collector-connections/${CONNECTION_A}`);
  assert.equal(launched.length, 0);
  assert.equal(directories.length, 0);
});

test("collector: an invalid identifier is rejected before any state is touched", async () => {
  const { manager, launched, directories } = harness();

  for (const id of ["../escape", "/etc", "nested/name", "nested\\name", "..", ".", ""]) {
    await assert.rejects(
      manager.getCollectorContext(id),
      InvalidProfileIdError,
      `identifier ${JSON.stringify(id)} must be rejected`
    );
    assert.throws(() => manager.collectorProfilePath(id), InvalidProfileIdError);
  }

  assert.equal(launched.length, 0);
  assert.equal(directories.length, 0);
});

// ---------------------------------------------------------------------------
// Phase 7: multi-connection isolation
// ---------------------------------------------------------------------------

test("collector: two connections never share a persistent profile", async () => {
  const { manager, launched } = harness();

  await manager.getCollectorContext(CONNECTION_A);
  await manager.getCollectorContext(CONNECTION_B);

  assert.deepEqual(launched.map(({ profileDirectory }) => profileDirectory), [
    `${ROOT}/collector-connections/${CONNECTION_A}`,
    `${ROOT}/collector-connections/${CONNECTION_B}`,
  ]);
  assert.notEqual(launched[0].profileDirectory, launched[1].profileDirectory);
});

test("collector: opening A does not touch B's profile directory", async () => {
  const { manager, directories } = harness();

  await manager.getCollectorContext(CONNECTION_A);

  assert.ok(!directories.some((directory) => directory.includes(CONNECTION_B)));
  assert.equal(manager.collectorProfilePath(CONNECTION_B), `${ROOT}/collector-connections/${CONNECTION_B}`);
});

test("collector: a collector profile is never the human profile for the same id", async () => {
  const { manager, launched, directories } = harness();

  await manager.getCollectorContext(CONNECTION_A);
  await manager.prepare(CONNECTION_A, { mode: "human" });

  assert.deepEqual(launched.map(({ profileDirectory }) => profileDirectory), [
    `${ROOT}/collector-connections/${CONNECTION_A}`,
    `${ROOT}/connections/${CONNECTION_A}`,
  ]);
  assert.notEqual(directories[0], directories[1]);
});

test("collector: collector browsers are headless and allocate no display", async () => {
  const { manager, launched, displayEvents, navigations } = harness();

  await manager.getCollectorContext(CONNECTION_A);
  await manager.getCollectorContext(CONNECTION_B);

  assert.deepEqual(launched.map(({ headless }) => headless), [true, true]);
  assert.deepEqual(displayEvents, [], "a collector browser must not take a human display");
  assert.deepEqual(navigations, [], "a collector browser must not be navigated at start-up");
});

// ---------------------------------------------------------------------------
// Phase 5: persistence and reuse
// ---------------------------------------------------------------------------

test("collector: the same connection reuses one context across collections", async () => {
  const { manager, launched } = harness();

  const first = await manager.getCollectorContext(CONNECTION_A);
  const second = await manager.getCollectorContext(CONNECTION_A);
  const third = await manager.getCollectorContext(CONNECTION_A);

  assert.equal(first, second);
  assert.equal(second, third);
  assert.equal(launched.length, 1, "run #2 must not recreate the profile");
});

test("collector: concurrent calls for one connection launch a single browser", async () => {
  let launchCount = 0;
  let release: ((context: BrowserContext) => void) | undefined;
  const { manager } = harness({
    launchPersistentContext: () => {
      launchCount += 1;
      return new Promise<BrowserContext>((resolve) => {
        release = resolve;
      });
    },
  });

  const calls = [
    manager.getCollectorContext(CONNECTION_A),
    manager.getCollectorContext(CONNECTION_A),
  ];
  while (!release) await Promise.resolve();

  // Both callers are parked on the SAME in-flight launch: exactly one browser
  // was requested, so the profile directory is never opened twice.
  assert.equal(launchCount, 1);

  const context = { close: async () => undefined } as unknown as BrowserContext;
  release(context);
  const [a, b] = await Promise.all(calls);
  assert.equal(a, b);
  assert.equal(launchCount, 1);
});

// ---------------------------------------------------------------------------
// Phase 6: lifecycle
// ---------------------------------------------------------------------------

test("collector: shutdown closes every open collector context", async () => {
  const { manager, created } = harness();

  await manager.getCollectorContext(CONNECTION_A);
  await manager.getCollectorContext(CONNECTION_B);
  await manager.shutdown();

  assert.deepEqual(created.map(({ state }) => state.closeCalls), [1, 1]);
});

test("collector: closing preserves the profile directory for the next run", async () => {
  const { manager, directories, created } = harness();

  await manager.getCollectorContext(CONNECTION_A);
  await manager.closeCollectorContext(CONNECTION_A);

  assert.deepEqual(created.map(({ state }) => state.closeCalls), [1]);
  assert.deepEqual(directories, [`${ROOT}/collector-connections/${CONNECTION_A}`]);
  assert.equal(
    manager.collectorProfilePath(CONNECTION_A),
    `${ROOT}/collector-connections/${CONNECTION_A}`,
    "the path must still resolve after close"
  );
});

test("collector: a closed connection can be reopened on the same profile", async () => {
  const { manager, launched } = harness();

  await manager.getCollectorContext(CONNECTION_A);
  await manager.closeCollectorContext(CONNECTION_A);
  await manager.getCollectorContext(CONNECTION_A);

  assert.deepEqual(
    launched.map(({ profileDirectory }) => profileDirectory),
    [`${ROOT}/collector-connections/${CONNECTION_A}`, `${ROOT}/collector-connections/${CONNECTION_A}`],
    "run #1 and run #2 must share one directory"
  );
});

test("collector: shutdown preserves profiles and does not delete the human session map", async () => {
  const { manager, created, displayEvents } = harness();

  await manager.prepare("human-A", { mode: "human" });
  await manager.getCollectorContext(CONNECTION_A);
  await manager.shutdown();

  assert.equal(created.length, 2);
  assert.deepEqual(created.map(({ state }) => state.closeCalls), [1, 1]);
  assert.deepEqual(displayEvents, ["start:human-A", "close:human-A"]);
  assert.equal(manager.getStatus("human-A"), "stopped");
  assert.equal(manager.collectorProfilePath(CONNECTION_A), `${ROOT}/collector-connections/${CONNECTION_A}`);
});

test("collector: closing one connection leaves the other running", async () => {
  const { manager, created } = harness();

  await manager.getCollectorContext(CONNECTION_A);
  await manager.getCollectorContext(CONNECTION_B);
  await manager.closeCollectorContext(CONNECTION_A);

  assert.equal(created[0].state.closeCalls, 1);
  assert.equal(created[1].state.closeCalls, 0);

  const reused = await manager.getCollectorContext(CONNECTION_B);
  assert.equal(reused, created[1].context);
});

test("collector: a failed launch leaves no context and allows a clean retry", async () => {
  let attempt = 0;
  const { manager, launched } = harness({
    launchPersistentContext: async (profileDirectory) => {
      launched.push({ profileDirectory, headless: true });
      attempt += 1;
      if (attempt === 1) throw new Error("Chromium startup failed");
      return { close: async () => undefined } as unknown as BrowserContext;
    },
  });

  await assert.rejects(manager.getCollectorContext(CONNECTION_A), /Chromium startup failed/);
  await manager.getCollectorContext(CONNECTION_A);

  assert.equal(launched.length, 2);
  assert.deepEqual(
    launched.map(({ profileDirectory }) => profileDirectory),
    [`${ROOT}/collector-connections/${CONNECTION_A}`, `${ROOT}/collector-connections/${CONNECTION_A}`],
    "a retry must reuse the same profile, not create a new one"
  );
});

test("collector: shutdown closes a context whose launch is still in flight", async () => {
  let release: ((context: BrowserContext) => void) | undefined;
  const { manager } = harness({
    launchPersistentContext: () =>
      new Promise<BrowserContext>((resolve) => {
        release = resolve;
      }),
  });

  const opening = manager.getCollectorContext(CONNECTION_A);
  while (!release) await Promise.resolve();

  let closeCalls = 0;
  const context = {
    close: async () => {
      closeCalls += 1;
    },
  } as unknown as BrowserContext;

  // Teardown begins while the browser is still launching. The browser then
  // appears. shutdown() must not complete before it is closed, or a real
  // Chromium would be left running after the process believed it had exited.
  const shutdown = manager.shutdown();
  release(context);
  await opening;
  await shutdown;

  assert.equal(closeCalls, 1);
});
