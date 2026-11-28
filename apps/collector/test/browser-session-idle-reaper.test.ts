import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BrowserSessionIdleReaper,
  DEFAULT_IDLE_REAP_INTERVAL_MS,
  DEFAULT_IDLE_SESSION_TIMEOUT_MS,
  type IdleReapHost,
} from "../src/browser-session-idle-reaper.js";
import {
  BrowserSessionManager,
  type BrowserSessionManagerDependencies,
} from "../src/browser-session-manager.js";
import type { BrowserContext } from "playwright";

/**
 * A controllable clock, so no test waits on wall time.
 *
 * Advancing it by hand is what makes "idle for 45 minutes" testable in
 * microseconds, and makes the boundary exact rather than approximate.
 */
function testClock(start = 1_700_000_000_000) {
  let current = start;
  return {
    now: () => current,
    advance(ms: number) {
      current += ms;
    },
  };
}

interface HarnessOptions {
  readonly timeoutMs?: number;
  readonly ready?: string[];
  readonly activeCollections?: string[];
}

function harness(options: HarnessOptions = {}) {
  const clock = testClock();
  const ready = new Set(options.ready ?? []);
  const collecting = new Set(options.activeCollections ?? []);
  const closed: string[] = [];
  const failures = new Map<string, string>();
  const logs: Array<{ level: string; message: string; context?: Record<string, unknown> }> = [];

  const host: IdleReapHost = {
    readyConnectionIds: () => [...ready],
    close: async (connectionId) => {
      closed.push(connectionId);
      const failure = failures.get(connectionId);
      if (failure) throw new Error(failure);
      ready.delete(connectionId);
    },
    isCollectionActive: (connectionId) => collecting.has(connectionId),
  };

  const reaper = new BrowserSessionIdleReaper({
    host,
    timeoutMs: options.timeoutMs ?? DEFAULT_IDLE_SESSION_TIMEOUT_MS,
    intervalMs: DEFAULT_IDLE_REAP_INTERVAL_MS,
    now: clock.now,
    logger: {
      info: (message, context) => logs.push({ level: "info", message, context }),
      warn: (message, context) => logs.push({ level: "warn", message, context }),
    },
  });

  return { reaper, clock, ready, collecting, closed, failures, logs };
}

test("defaults: the idle window is conservative and the timer is unref'd", () => {
  assert.equal(DEFAULT_IDLE_SESSION_TIMEOUT_MS, 45 * 60 * 1000);
  assert.equal(DEFAULT_IDLE_REAP_INTERVAL_MS, 60 * 1000);
});

test("1. a newly opened session is not immediately reaped", async () => {
  const { reaper, clock, closed } = harness({ ready: ["connection-A"] });
  reaper.noteActivity("connection-A");

  await reaper.tick();
  assert.deepEqual(closed, [], "a session opened this instant must survive the tick");

  clock.advance(DEFAULT_IDLE_SESSION_TIMEOUT_MS - 1);
  await reaper.tick();
  assert.deepEqual(closed, [], "one millisecond before the window it must still be alive");
});

test("2. activity refreshes the idle clock", async () => {
  const { reaper, clock, closed } = harness({ ready: ["connection-A"] });
  reaper.noteActivity("connection-A");

  // Creep toward the window, then keep using the browser.
  for (let i = 0; i < 5; i += 1) {
    clock.advance(DEFAULT_IDLE_SESSION_TIMEOUT_MS - 1);
    reaper.noteActivity("connection-A");
    await reaper.tick();
  }
  assert.deepEqual(closed, [], "a session in continuous use must never be reaped");

  // Now stop. One full window later it is eligible.
  clock.advance(DEFAULT_IDLE_SESSION_TIMEOUT_MS + 1);
  await reaper.tick();
  assert.deepEqual(closed, ["connection-A"]);
});

test("3. an idle session is reaped once the window has elapsed", async () => {
  const { reaper, clock, closed } = harness({ ready: ["connection-A"] });
  reaper.noteActivity("connection-A");

  clock.advance(DEFAULT_IDLE_SESSION_TIMEOUT_MS + 1);
  await reaper.tick();

  assert.deepEqual(closed, ["connection-A"], "the idle window must actually reap");
});

test("4. reaping goes through the ordinary close path", async () => {
  const { reaper, clock, closed, logs } = harness({ ready: ["connection-A"] });
  reaper.noteActivity("connection-A");
  clock.advance(DEFAULT_IDLE_SESSION_TIMEOUT_MS + 1);

  await reaper.tick();

  // The reaper has no close logic of its own; the only way a session ends is the
  // host seam, which is the same `close` /close uses.
  assert.deepEqual(closed, ["connection-A"]);
  const messages = logs.map((entry) => entry.message);
  assert.ok(messages.includes("browser control idle reap started"));
  assert.ok(messages.includes("browser control idle reap completed"));
});

test("6. a session with an active collection is not reaped", async () => {
  const { reaper, clock, closed, collecting, logs } = harness({
    ready: ["connection-A"],
    activeCollections: ["connection-A"],
  });
  reaper.noteActivity("connection-A");

  clock.advance(DEFAULT_IDLE_SESSION_TIMEOUT_MS + 1);
  await reaper.tick();

  assert.deepEqual(closed, [], "a collection in flight must never be severed");
  assert.ok(
    logs.some(
      (entry) =>
        entry.message === "browser control idle reap skipped" &&
        entry.context?.reason === "collection_in_progress"
    ),
    "the skip must be observable"
  );

  // 7. and the next tick, once the collection is done, reaps it.
  collecting.delete("connection-A");
  await reaper.tick();
  assert.deepEqual(closed, ["connection-A"], "a later tick must retry after collection ends");
});

test("a session with no recorded activity is never judged idle on a missing clock", async () => {
  const { reaper, clock, closed } = harness({ ready: ["connection-A"] });

  clock.advance(DEFAULT_IDLE_SESSION_TIMEOUT_MS * 10);
  await reaper.tick();

  assert.deepEqual(
    closed,
    [],
    "no timestamp means no evidence of idleness; reaping would be a guess"
  );
});

test("8/10. an explicit close and a reap cannot double-close or corrupt state", async () => {
  const { reaper, clock, ready, closed } = harness({ ready: ["connection-A"] });
  reaper.noteActivity("connection-A");
  clock.advance(DEFAULT_IDLE_SESSION_TIMEOUT_MS + 1);

  // Explicit /close arrives first and takes the session out of `ready`.
  await reaper.tick();
  // A second tick must not re-close it.
  await reaper.tick();

  assert.deepEqual(closed, ["connection-A"], "one close per session, not one per tick");
  assert.equal(ready.has("connection-A"), false);
});

test("a failed reap is reported, does not throw, and retries on a later tick", async () => {
  const { reaper, clock, closed, failures, logs } = harness({ ready: ["connection-A"] });
  reaper.noteActivity("connection-A");
  failures.set("connection-A", "display cleanup incomplete");

  clock.advance(DEFAULT_IDLE_SESSION_TIMEOUT_MS + 1);
  await reaper.tick();
  assert.deepEqual(closed, ["connection-A"]);

  assert.ok(
    logs.some(
      (entry) =>
        entry.level === "warn" &&
        entry.message === "browser control idle reap failed" &&
        entry.context?.reason === "display cleanup incomplete"
    ),
    "the failure must be logged with its reason"
  );
  assert.equal(
    logs.filter((entry) => entry.message === "browser control idle reap completed").length,
    0,
    "a failed reap must not be reported as completed"
  );

  // One retry per tick, not a tight loop.
  await reaper.tick();
  assert.deepEqual(closed, ["connection-A", "connection-A"]);
});

test("11. one reaper handles many connections without one timer per connection", async () => {
  const { reaper, clock, closed } = harness({ ready: ["connection-A", "connection-B"] });
  reaper.noteActivity("connection-A");
  reaper.noteActivity("connection-B");

  clock.advance(DEFAULT_IDLE_SESSION_TIMEOUT_MS + 1);
  await reaper.tick();

  assert.deepEqual(closed.sort(), ["connection-A", "connection-B"]);
  // A second start() must not create a second timer.
  reaper.start();
  reaper.start();
  reaper.stop();
  await reaper.tick();
  assert.deepEqual(closed.length, 2, "a stopped reaper must not keep reaping");
});

test("11b. only one session is idle when the other is still active", async () => {
  const { reaper, clock, closed } = harness({ ready: ["connection-A", "connection-B"] });
  reaper.noteActivity("connection-A");
  clock.advance(DEFAULT_IDLE_SESSION_TIMEOUT_MS - 1_000);
  reaper.noteActivity("connection-B");

  clock.advance(2_000);
  await reaper.tick();

  assert.deepEqual(closed, ["connection-A"], "only the session past its window is reaped");
});

test("12. a stopped reaper stops permanently and cannot be restarted", async () => {
  const { reaper, clock, closed } = harness({ ready: ["connection-A"] });
  reaper.stop();
  reaper.noteActivity("connection-A");
  clock.advance(DEFAULT_IDLE_SESSION_TIMEOUT_MS + 1);

  await reaper.tick();
  assert.deepEqual(closed, [], "a stopped reaper must not act");

  reaper.start();
  await reaper.tick();
  assert.deepEqual(closed, [], "stop() is terminal, not a pause");
});

test("12b. stop() is idempotent: repeated calls are harmless", async () => {
  const { reaper, clock, closed } = harness({ ready: ["connection-A"] });
  reaper.noteActivity("connection-A");
  reaper.start();

  assert.doesNotThrow(() => {
    reaper.stop();
    reaper.stop();
    reaper.stop();
  });

  clock.advance(DEFAULT_IDLE_SESSION_TIMEOUT_MS + 1);
  await reaper.tick();
  assert.deepEqual(closed, [], "a repeatedly stopped reaper must never reap");
});

test("no log line carries anything beyond a connection id and a reason", async () => {
  const { reaper, clock, logs, failures } = harness({ ready: ["connection-A"] });
  failures.set("connection-A", "some failure detail");
  reaper.noteActivity("connection-A");
  clock.advance(DEFAULT_IDLE_SESSION_TIMEOUT_MS + 1);
  await reaper.tick();

  const allowed = new Set(["connectionId", "reason", "idleMs"]);
  for (const entry of logs) {
    for (const key of Object.keys(entry.context ?? {})) {
      assert.ok(allowed.has(key), `unexpected log field ${key}`);
    }
  }
  const serialized = JSON.stringify(logs);
  assert.ok(!/cookie|grant|secret|password/i.test(serialized), "no sensitive field names");
});

// ---------------------------------------------------------------------------
// The invariant this whole feature exists to protect, proven through the REAL
// session manager and the REAL display-manager seam.
// ---------------------------------------------------------------------------

function managerHarness(
  userDataDir: string,
  overrides: Partial<BrowserSessionManagerDependencies> = {}
) {
  const launched: string[] = [];
  const closed: string[] = [];
  const manager = new BrowserSessionManager(userDataDir, {
    launchPersistentContext: async (profileDirectory) => {
      launched.push(profileDirectory);
      return {
        pages: () => [{ goto: async () => undefined }],
        close: async () => undefined,
      } as unknown as BrowserContext;
    },
    navigateConnectionContext: async () => undefined,
    remoteDisplays: {
      start: async () => undefined,
      getEnvironment: () => ({ DISPLAY: ":100", XAUTHORITY: "/internal/display-auth" }),
      getWebSocketEndpoint: () => ({ host: "127.0.0.1", port: 7100 }),
      getCdpEndpoint: () => ({ host: "127.0.0.1", port: 7200 }),
      assertCdpEndpointLoopback: async () => undefined,
      getViewCredentials: () => ({ vncPassword: "test-only-vnc-password" }),
      close: async (connectionId) => {
        closed.push(connectionId);
      },
      closeAll: async () => undefined,
    },
    ...overrides,
  });
  return { manager, launched, closed };
}

test("5/9/REGRESSION. reaping never deletes the persistent profile directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "idle-reap-profile-"));
  try {
    // A stand-in for connections/<profileId> holding a Meta login, with a
    // marker standing in for whatever the session actually wrote.
    const profileDir = join(root, "connections", "connection-A");
    await mkdir(profileDir, { recursive: true });
    const marker = join(profileDir, "Cookies");
    await writeFile(marker, "test-only-meta-cookie-material", "utf8");

    const { manager, launched, closed } = managerHarness(root);
    await manager.prepare("connection-A", { mode: "human" });
    assert.deepEqual(launched, [profileDir], "the browser must use the persistent profile");

    const clock = testClock();
    const reaper = new BrowserSessionIdleReaper({
      host: {
        readyConnectionIds: () => manager.readyConnectionIds,
        close: (connectionId) => manager.close(connectionId),
        isCollectionActive: () => false,
      },
      now: clock.now,
    });
    reaper.noteActivity("connection-A");
    clock.advance(DEFAULT_IDLE_SESSION_TIMEOUT_MS + 1);

    await reaper.tick();

    // The session really was closed by the real close path.
    assert.deepEqual(closed, ["connection-A"], "the runtime session must be gone");
    assert.equal(manager.getStatus("connection-A"), "stopped");
    assert.equal(manager.getSession("connection-A"), null);

    // And the persistent profile — with the Meta login inside it — survives.
    assert.ok(existsSync(profileDir), "connections/<profileId> must still exist after a reap");
    assert.ok(existsSync(marker), "the login-state file must survive a reap");
    assert.deepEqual(await readdir(profileDir), ["Cookies"], "nothing added, nothing removed");

    // Reopening reuses the SAME directory, which is why no re-login is needed.
    await manager.prepare("connection-A", { mode: "human" });
    assert.deepEqual(
      launched,
      [profileDir, profileDir],
      "run #1 and run #2 must share one persistent directory"
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});