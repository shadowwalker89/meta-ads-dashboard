import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrowserContext } from "playwright";
import {
  BrowserSessionManager,
  type BrowserSessionManagerDependencies,
} from "../src/browser-session-manager.js";

interface FakeContext {
  closeCalls: number;
  closeError: Error | null;
  newPageCalls: number;
  pageCloseCalls: number;
}

function fakeContext(): { context: BrowserContext; state: FakeContext } {
  const state: FakeContext = {
    closeCalls: 0,
    closeError: null,
    newPageCalls: 0,
    pageCloseCalls: 0,
  };
  const context = {
    // Enough of a page for a collection callback to open one and release it,
    // which is exactly the pattern the real operation uses.
    newPage: async () => {
      state.newPageCalls += 1;
      return { close: async () => { state.pageCloseCalls += 1; } };
    },
    close: async () => {
      state.closeCalls += 1;
      if (state.closeError) throw state.closeError;
    },
  } as unknown as BrowserContext;
  return { context, state };
}

function managerHarness(
  overrides: Partial<BrowserSessionManagerDependencies> = {}
) {
  const launched: Array<{
    profileDirectory: string;
    headless: boolean;
    args: string[] | undefined;
    fake: ReturnType<typeof fakeContext>;
  }> = [];
  const directories: string[] = [];
  const displayEvents: string[] = [];
  const dependencies: BrowserSessionManagerDependencies = {
    launchPersistentContext: async (profileDirectory, options) => {
      const fake = fakeContext();
      launched.push({
        profileDirectory,
        headless: options.headless,
        args: options.args,
        fake,
      });
      return fake.context;
    },
    remoteDisplays: {
      start: async (connectionId) => { displayEvents.push(`start:${connectionId}`); },
      getEnvironment: (connectionId) => ({ DISPLAY: connectionId === "connection-A" ? ":100" : ":101", XAUTHORITY: `/internal/${connectionId}` }),
      getWebSocketEndpoint: (connectionId) => ({ host: "127.0.0.1", port: connectionId === "connection-A" ? 7100 : 7101 }),
      getCdpEndpoint: (connectionId) => ({ host: "127.0.0.1", port: connectionId === "connection-A" ? 7200 : 7201 }),
      assertCdpEndpointLoopback: async () => undefined,
      getViewCredentials: (connectionId) => ({ vncPassword: `test-only-vnc-password-${connectionId}` }),
      close: async (connectionId) => { displayEvents.push(`close:${connectionId}`); },
      closeAll: async () => undefined,
    },
    ensureDirectory: (directory) => directories.push(directory),
    ...overrides,
  };
  const manager = new BrowserSessionManager("/collector/profiles", dependencies);
  return { manager, launched, directories, displayEvents };
}

test("connection sessions use isolated persistent directories under the configured root", async () => {
  const { manager, launched, directories } = managerHarness();

  assert.equal(await manager.prepare("connection-A", { mode: "human" }), "ready");
  assert.equal(await manager.prepare("connection-B", { mode: "human" }), "ready");

  assert.deepEqual(
    launched.map(({ profileDirectory }) => profileDirectory),
    [
      "/collector/profiles/connections/connection-A",
      "/collector/profiles/connections/connection-B",
    ]
  );
  assert.notEqual(launched[0].profileDirectory, launched[1].profileDirectory);
  assert.deepEqual(directories, launched.map(({ profileDirectory }) => profileDirectory));
  assert.equal(manager.getStatus("connection-A"), "ready");
  assert.equal(manager.getStatus("connection-B"), "ready");
});

test("connection identifiers reject traversal, separators, and filesystem paths", async () => {
  const { manager, launched, directories } = managerHarness();

  for (const id of ["../foo", "../../bar", "/foo", "C:\\foo", "nested/name", "nested\\name", "."]) {
    await assert.rejects(manager.prepare(id, { mode: "human" }), /Invalid connection profile identifier/);
    assert.throws(() => manager.getStatus(id), /Invalid connection profile identifier/);
  }

  assert.equal(launched.length, 0);
  assert.equal(directories.length, 0);
});

test("concurrent duplicate prepare calls share one browser context", async () => {
  let releaseLaunch: ((context: BrowserContext) => void) | undefined;
  const launched: ReturnType<typeof fakeContext>[] = [];
  const { manager } = managerHarness({
    launchPersistentContext: () =>
      new Promise<BrowserContext>((resolve) => {
        const fake = fakeContext();
        launched.push(fake);
        releaseLaunch = resolve;
      }),
  });

  const first = manager.prepare("connection-A", { mode: "human" });
  const second = manager.prepare("connection-A", { mode: "human" });
  while (launched.length === 0) await Promise.resolve();
  assert.equal(launched.length, 1);
  releaseLaunch?.(launched[0].context);
  assert.deepEqual(await Promise.all([first, second]), ["ready", "ready"]);
  assert.equal(launched.length, 1);
});

test("prepare arriving during close waits and does not create duplicate contexts", async () => {
  let releaseClose: (() => void) | undefined;
  let notifyCloseStarted: (() => void) | undefined;
  const closeStarted = new Promise<void>((resolve) => {
    notifyCloseStarted = resolve;
  });
  const launched: Array<ReturnType<typeof fakeContext>> = [];
  let launchCount = 0;
  const { manager } = managerHarness({
    launchPersistentContext: async () => {
      launchCount += 1;
      const fake = fakeContext();
      launched.push(fake);
      if (launchCount === 1) {
        Object.defineProperty(fake.context, "close", {
          value: () =>
            new Promise<void>((resolve) => {
              releaseClose = resolve;
              notifyCloseStarted?.();
            }),
        });
      }
      return fake.context;
    },
  });
  await manager.prepare("connection-A", { mode: "human" });
  const closing = manager.close("connection-A");
  await closeStarted;
  const preparing = manager.prepare("connection-A", { mode: "human" });
  releaseClose?.();
  await closing;

  assert.equal(await preparing, "ready");
  assert.equal(launchCount, 2);
  assert.equal(launched.length, 2);
});

test("closing one connection leaves other connections active", async () => {
  const { manager, launched } = managerHarness();
  await manager.prepare("connection-A", { mode: "human" });
  await manager.prepare("connection-B", { mode: "human" });

  await manager.close("connection-A");

  assert.equal(launched[0].fake.state.closeCalls, 1);
  assert.equal(launched[1].fake.state.closeCalls, 0);
  assert.equal(manager.getStatus("connection-A"), "stopped");
  assert.equal(manager.getStatus("connection-B"), "ready");
});

test("failed launch leaves no active session and allows a later retry", async () => {
  let attempts = 0;
  const { manager, launched } = managerHarness({
    launchPersistentContext: async (profileDirectory, options) => {
      attempts += 1;
      if (attempts === 1) throw new Error("launch failed");
      const fake = fakeContext();
      launched.push({
        profileDirectory,
        headless: options.headless,
        args: options.args,
        fake,
      });
      return fake.context;
    },
  });

  await assert.rejects(manager.prepare("connection-A", { mode: "human" }), /launch failed/);
  assert.equal(manager.getStatus("connection-A"), "failed");
  assert.equal(manager.getSession("connection-A"), null);
  assert.equal(await manager.prepare("connection-A", { mode: "human" }), "ready");
  assert.equal(launched.length, 1);
});

test("closeAll closes every session safely and clears the registry", async () => {
  const { manager, launched } = managerHarness();
  await manager.prepare("connection-A", { mode: "human" });
  await manager.prepare("connection-B", { mode: "human" });
  launched[0].fake.state.closeError = new Error("already closed");

  await assert.doesNotReject(manager.closeAll());

  assert.equal(launched[0].fake.state.closeCalls, 1);
  assert.equal(launched[1].fake.state.closeCalls, 1);
  assert.equal(manager.getStatus("connection-A"), "stopped");
  assert.equal(manager.getStatus("connection-B"), "stopped");
});

test("closing a connection preserves its persistent profile directory", async () => {
  const { manager, directories, launched } = managerHarness();
  await manager.prepare("connection-A", { mode: "human" });
  await manager.close("connection-A");

  assert.equal(launched[0].fake.state.closeCalls, 1);
  assert.deepEqual(directories, ["/collector/profiles/connections/connection-A"]);
});

test("human sessions are headed while normal collection remains headless", async () => {
  const { manager, launched, displayEvents } = managerHarness();

  await manager.prepare("connection-A", { mode: "human" });
  await manager.getContext();

  assert.deepEqual(launched.map(({ headless }) => headless), [false, true]);
  assert.deepEqual(displayEvents, ["start:connection-A"]);
});

test("closing one headed session closes only its isolated display", async () => {
  const { manager, displayEvents } = managerHarness();
  await manager.prepare("connection-A", { mode: "human" });
  await manager.prepare("connection-B", { mode: "human" });
  await manager.close("connection-A");

  assert.deepEqual(displayEvents, [
    "start:connection-A",
    "start:connection-B",
    "close:connection-A",
  ]);
  assert.equal(manager.getStatus("connection-B"), "ready");
});

test("headed browser launch failure releases its isolated display", async () => {
  const { manager, displayEvents } = managerHarness({
    launchConnectionContext: async () => { throw new Error("Chromium startup failed"); },
  });

  await assert.rejects(manager.prepare("connection-A", { mode: "human" }), /Chromium startup failed/);
  assert.deepEqual(displayEvents, ["start:connection-A", "close:connection-A"]);
  assert.equal(manager.getStatus("connection-A"), "failed");
});

// ---------------------------------------------------------------------------
// Start page for a newly created human browser session
// ---------------------------------------------------------------------------

/** Records start-page navigation without touching a real Playwright page. */
function navigationRecorder(failFor?: string) {
  const navigations: Array<{ connectionId: string; url: string }> = [];
  const navigate = async (connectionId: string, _context: BrowserContext, url: string) => {
    if (connectionId === failFor) throw new Error("net::ERR_TIMED_OUT");
    navigations.push({ connectionId, url });
  };
  return { navigations, navigate };
}

test("a newly created human session is pointed at Facebook", async () => {
  const recorder = navigationRecorder();
  const { manager } = managerHarness({ navigateConnectionContext: recorder.navigate });

  await manager.prepare("connection-A", { mode: "human" });

  assert.equal(recorder.navigations.length, 1);
  assert.equal(recorder.navigations[0].connectionId, "connection-A");
  assert.equal(recorder.navigations[0].url, "https://www.facebook.com/");
});

test("reusing an already-running session does not navigate it again", async () => {
  const recorder = navigationRecorder();
  const { manager } = managerHarness({ navigateConnectionContext: recorder.navigate });

  await manager.prepare("connection-A", { mode: "human" });
  // Reopening the viewer reuses the same browser. Navigating again would throw
  // away whatever page the operator had reached — including a half-filled login
  // form — so this must stay at exactly one navigation.
  assert.equal(await manager.prepare("connection-A", { mode: "human" }), "ready");
  assert.equal(await manager.prepare("connection-A", { mode: "human" }), "ready");

  assert.equal(recorder.navigations.length, 1, "reopened viewer must not re-navigate");
});

test("a session that was closed and recreated starts at Facebook again", async () => {
  const recorder = navigationRecorder();
  const { manager } = managerHarness({ navigateConnectionContext: recorder.navigate });

  await manager.prepare("connection-A", { mode: "human" });
  await manager.close("connection-A");
  assert.equal(manager.getStatus("connection-A"), "stopped");

  await manager.prepare("connection-A", { mode: "human" });

  assert.equal(recorder.navigations.length, 2, "a genuinely new browser starts at the start page");
  assert.equal(manager.getStatus("connection-A"), "ready");
});

test("concurrent prepares of one connection navigate only once", async () => {
  const recorder = navigationRecorder();
  const { manager } = managerHarness({ navigateConnectionContext: recorder.navigate });

  const results = await Promise.all([
    manager.prepare("connection-A", { mode: "human" }),
    manager.prepare("connection-A", { mode: "human" }),
    manager.prepare("connection-A", { mode: "human" }),
  ]);

  assert.deepEqual(results, ["ready", "ready", "ready"]);
  assert.equal(recorder.navigations.length, 1, "one browser, one navigation");
});

test("each connection is navigated independently", async () => {
  const recorder = navigationRecorder();
  const { manager } = managerHarness({ navigateConnectionContext: recorder.navigate });

  await manager.prepare("connection-A", { mode: "human" });
  await manager.prepare("connection-B", { mode: "human" });

  assert.deepEqual(
    recorder.navigations.map((entry) => entry.connectionId),
    ["connection-A", "connection-B"]
  );
});

test("a failed start page load leaves the browser ready and usable", async () => {
  const recorder = navigationRecorder("connection-A");
  const { manager } = managerHarness({ navigateConnectionContext: recorder.navigate });

  // A blocked or slow page must not be reported as a broken browser: the
  // operator can always reach the address bar and type the URL themselves.
  assert.equal(await manager.prepare("connection-A", { mode: "human" }), "ready");
  assert.equal(manager.getStatus("connection-A"), "ready");
  assert.equal(manager.getSession("connection-A") !== null, true);
});

test("a start page failure is retried on the next recreated session", async () => {
  let attempt = 0;
  const navigations: string[] = [];
  const { manager } = managerHarness({
    navigateConnectionContext: async (connectionId, _context, url) => {
      attempt += 1;
      if (attempt === 1) throw new Error("net::ERR_TIMED_OUT");
      navigations.push(url);
    },
  });

  await manager.prepare("connection-A", { mode: "human" });
  await manager.close("connection-A");
  await manager.prepare("connection-A", { mode: "human" });

  assert.deepEqual(navigations, ["https://www.facebook.com/"]);
});

test("the start URL is overridable without touching the navigation seam", async () => {
  const recorder = navigationRecorder();
  const { manager } = managerHarness({
    navigateConnectionContext: recorder.navigate,
    connectionStartUrl: "https://www.facebook.com/login/",
  });

  await manager.prepare("connection-A", { mode: "human" });
  assert.equal(recorder.navigations[0].url, "https://www.facebook.com/login/");
});

test("the default navigation reuses the context's existing first tab", async () => {
  // Exercises the real default implementation (the one production uses) against
  // a minimal fake context, proving it navigates an EXISTING tab rather than
  // opening a second one, and that it does not wait for a full page load.
  const gotos: Array<{ url: string; waitUntil?: string }> = [];
  const newPageCalls = { count: 0 };
  const existingPage = {
    goto: async (url: string, options?: { waitUntil?: string }) => {
      gotos.push({ url, ...(options?.waitUntil ? { waitUntil: options.waitUntil } : {}) });
    },
  };
  const context = {
    pages: () => [existingPage],
    newPage: async () => {
      newPageCalls.count += 1;
      return existingPage;
    },
  } as unknown as BrowserContext;

  // No navigateConnectionContext override: this is the production path.
  const manager = new BrowserSessionManager("/collector/profiles", {
    launchConnectionContext: async () => context,
    remoteDisplays: {
      start: async () => undefined,
      getEnvironment: () => ({ DISPLAY: ":100", XAUTHORITY: "/internal/x" }),
      getWebSocketEndpoint: () => ({ host: "127.0.0.1", port: 7100 }),
      getCdpEndpoint: () => ({ host: "127.0.0.1", port: 7200 }),
      assertCdpEndpointLoopback: async () => undefined,
      getViewCredentials: () => ({ vncPassword: "test-only" }),
      close: async () => undefined,
      closeAll: async () => undefined,
    },
    ensureDirectory: () => undefined,
  });

  assert.equal(await manager.prepare("connection-A", { mode: "human" }), "ready");

  assert.deepEqual(gotos, [
    { url: "https://www.facebook.com/", waitUntil: "domcontentloaded" },
  ]);
  assert.equal(newPageCalls.count, 0, "must not open a second tab");
});

test("the default navigation opens a page when the context has none", async () => {
  // Defensive: a context with zero tabs must still end up showing something
  // rather than leaving the viewer on a blank frame.
  const newPageCalls = { count: 0 };
  const context = {
    pages: () => [],
    newPage: async () => {
      newPageCalls.count += 1;
      return { goto: async () => undefined };
    },
  } as unknown as BrowserContext;

  const manager = new BrowserSessionManager("/collector/profiles", {
    launchConnectionContext: async () => context,
    remoteDisplays: {
      start: async () => undefined,
      getEnvironment: () => ({ DISPLAY: ":100", XAUTHORITY: "/internal/x" }),
      getWebSocketEndpoint: () => ({ host: "127.0.0.1", port: 7100 }),
      getCdpEndpoint: (connectionId: string) => ({ host: "127.0.0.1", port: 7200, path: connectionId }),
      assertCdpEndpointLoopback: async () => undefined,
      getViewCredentials: () => ({ vncPassword: "test-only" }),
      close: async () => undefined,
      closeAll: async () => undefined,
    },
    ensureDirectory: () => undefined,
  });

  assert.equal(await manager.prepare("connection-A", { mode: "human" }), "ready");
  assert.equal(newPageCalls.count, 1, "opens a tab only when the context has none");
});

// ---------------------------------------------------------------------------
// collectFromConnection — borrowing the human's authenticated context
// ---------------------------------------------------------------------------

test("collectFromConnection lends the ready session's context to the callback", async () => {
  const { manager, launched } = managerHarness();
  assert.equal(await manager.prepare("connection-A", { mode: "human" }), "ready");

  const seen: BrowserContext[] = [];
  const result = await manager.collectFromConnection("connection-A", async (context) => {
    seen.push(context);
    return ["row"];
  });

  assert.deepEqual(result, ["row"]);
  assert.equal(seen.length, 1);
  assert.equal(
    seen[0],
    launched[0].fake.context,
    "the callback must receive the very context the human signed in to"
  );
  assert.deepEqual(launched.length, 1, "collection must never launch a second browser");
});

test("collectFromConnection returns whatever the callback returns", async () => {
  const { manager } = managerHarness();
  await manager.prepare("connection-A", { mode: "human" });

  const rows = await manager.collectFromConnection("connection-A", async () => [
    { scrapedLabel: "Campaign A" },
  ]);
  assert.deepEqual(rows, [{ scrapedLabel: "Campaign A" }]);

  const empty = await manager.collectFromConnection("connection-A", async () => []);
  assert.deepEqual(empty, []);
});

test("collectFromConnection throws rather than returning empty for an unknown connection", async () => {
  const { manager } = managerHarness();
  await assert.rejects(
    () => manager.collectFromConnection("connection-A", async () => []),
    /No active browser session/,
    "[] would be indistinguishable from a genuinely empty account"
  );
});

test("collectFromConnection throws once the session is closed", async () => {
  const { manager } = managerHarness();
  await manager.prepare("connection-A", { mode: "human" });
  assert.equal(manager.getStatus("connection-A"), "ready");

  await manager.close("connection-A");
  assert.equal(manager.getStatus("connection-A"), "stopped");

  await assert.rejects(
    () => manager.collectFromConnection("connection-A", async () => []),
    /No active browser session/
  );
});

test("collectFromConnection propagates a collection failure to the caller", async () => {
  const { manager } = managerHarness();
  await manager.prepare("connection-A", { mode: "human" });

  await assert.rejects(
    () =>
      manager.collectFromConnection("connection-A", async () => {
        throw new Error("export timed out");
      }),
    /export timed out/
  );
  assert.equal(
    manager.getStatus("connection-A"),
    "ready",
    "a failed collection must not disturb the human's session"
  );
});

test("collectFromConnection validates the connection identifier", async () => {
  const { manager } = managerHarness();
  for (const bad of ["../escape", "a/b", ""]) {
    // Rejects rather than throws: the method is async, and the guard it relies
    // on (`getSession` -> `validateConnectionId`) runs inside that promise.
    await assert.rejects(
      () => manager.collectFromConnection(bad, async () => []),
      /Invalid connection profile identifier/,
      `must reject ${JSON.stringify(bad)}`
    );
  }
});

test("collectFromConnection never closes the context it lent", async () => {
  const { manager, launched } = managerHarness();
  await manager.prepare("connection-A", { mode: "human" });

  await manager.collectFromConnection("connection-A", async (context) => {
    // A real collection opens and closes its OWN page. Asserting here that the
    // context survives is the point: the human keeps every tab they had.
    const page = await context.newPage();
    await page.close();
    return [];
  });

  const state = launched[0].fake.state;
  assert.equal(state.newPageCalls, 1, "the callback opened its own page");
  assert.equal(state.pageCloseCalls, 1, "and closed exactly that page");
  assert.equal(state.closeCalls, 0, "the borrowed context must stay open");
  assert.equal(manager.getStatus("connection-A"), "ready");
});

// ---------------------------------------------------------------------------
// CDP launch arguments
//
// The collector reaches the human's authenticated browser over CDP. That is the
// whole reason these assertions exist: if the argument silently stopped being
// passed, every collection would fail at attach time with an error that looks
// like "no browser is open" and nothing would point at the cause.
// ---------------------------------------------------------------------------

test("human sessions launch with their own loopback CDP port, and the retired collector browser never does", async () => {
  const { manager, launched } = managerHarness();

  await manager.prepare("connection-A", { mode: "human" });
  await manager.prepare("connection-B", { mode: "human" });
  await manager.getCollectorContext("be26b40d-c7f5-46c5-853a-886d44cf9c5c");

  const humanA = launched[0];
  const humanB = launched[1];
  const collector = launched[2];

  // Per-connection, never shared.
  assert.deepEqual(humanA.args, ["--remote-debugging-port=7200"]);
  assert.deepEqual(humanB.args, ["--remote-debugging-port=7201"]);
  assert.notEqual(humanA.args?.[0], humanB.args?.[0]);

  // Playwright's managed pipe is never overridden or re-declared, and no
  // ignoreDefaultArgs is used anywhere.
  for (const entry of launched) {
    for (const arg of entry.args ?? []) {
      assert.ok(
        !arg.startsWith("--remote-debugging-pipe"),
        "Playwright owns the pipe and rejects being handed one"
      );
      assert.ok(
        !arg.startsWith("--user-data-dir"),
        "the profile directory is Playwright's to manage"
      );
    }
  }

  // The Collector-owned lifecycle has no display and therefore no endpoint.
  assert.equal(
    collector.args,
    undefined,
    "the retired per-connection collector browser is headless, displayless, and unreachable over CDP"
  );

  await manager.shutdown();
});

test("a human session still launches when no CDP endpoint is available", async () => {
  // A display exists (the session is viewable and verifiable) but the endpoint
  // does not — e.g. a display allocated by a build predating the CDP range. The
  // session must still come up; only collection is unavailable, and /attach
  // reports that rather than the browser failing to exist.
  const { manager, launched } = managerHarness({
    remoteDisplays: {
      start: async () => undefined,
      getEnvironment: () => ({ DISPLAY: ":100", XAUTHORITY: "/internal/x" }),
      getWebSocketEndpoint: () => ({ host: "127.0.0.1", port: 7100 }),
      getCdpEndpoint: () => {
        throw new Error("Remote browser display is not active");
      },
      assertCdpEndpointLoopback: async () => undefined,
      getViewCredentials: () => ({ vncPassword: "test-only" }),
      close: async () => undefined,
      closeAll: async () => undefined,
    },
  });

  await manager.prepare("connection-A", { mode: "human" });

  assert.equal(manager.getStatus("connection-A"), "ready", "the session is usable");
  assert.deepEqual(launched[0].args, [], "no display, no port, and no invented one");

  await manager.shutdown();
});

test("readyConnectionIds lists exactly the ready sessions", async () => {
  const { manager } = managerHarness();

  assert.deepEqual(manager.readyConnectionIds, [], "no sessions, no ids");

  await manager.prepare("connection-A", { mode: "human" });
  assert.deepEqual(manager.readyConnectionIds, ["connection-A"]);

  await manager.prepare("connection-B", { mode: "human" });
  assert.deepEqual(manager.readyConnectionIds, ["connection-A", "connection-B"]);

  // Closing removes it from the ready set, even though the registry entry
  // survives (the separate A5 concern).
  await manager.close("connection-A");
  assert.deepEqual(manager.readyConnectionIds, ["connection-B"]);
});
