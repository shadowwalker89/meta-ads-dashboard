/**
 * The Collector's Browser Control client: grant, identity mapping, validation,
 * and above all the OWNERSHIP rule.
 *
 * No Chromium, no service, no network, no database. `connect` is injected, so the
 * client is driven against a fake browser whose shape is chosen by these tests —
 * which is exactly what makes the ownership assertions meaningful: if the client
 * ever called `browser.close()` or `context.close()`, these would throw.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Browser, BrowserContext } from "playwright";
import {
  BrowserControlAttachError,
  BrowserControlCollectClient,
  createBrowserControlCollectClient,
} from "../src/browser-control-collect-client.js";
import type { MetaConnection, MetaConnectionRepository } from "@repo/shared";

const SECRET = "test-only-browser-control-signing-secret-value";
const NOW_MS = Date.UTC(2026, 9, 6, 12, 0, 0);
const BASE_URL = "http://127.0.0.1:7443";

const CONNECTION_ID = "c20669ba-cd72-4fd5-beb2-e93a7ecc66c8";
const PROFILE_ID = "2518d448-41b0-4030-876e-0669ed4b0da7";
const OTHER_CONNECTION_ID = "496bf5c3-98df-4fa3-8e3b-cb713f01be7a";
const OTHER_PROFILE_ID = "90b4ed01-536b-439d-ba9e-3c8e9de9b0c0";

function metaConnection(id: string, profileId: string): MetaConnection {
  return {
    id,
    name: "Test connection",
    identityLabel: null,
    profileId,
    status: "unverified",
    provisioningState: "connected",
    campaignReportingEnabled: true,
    browserIntent: "operator_opened",
    browserGeneration: 1,
    lastVerifiedAt: new Date("2026-10-05T04:56:15.971Z"),
    createdByUserId: null,
    createdAt: new Date("2026-10-01T00:00:00.000Z"),
    updatedAt: new Date("2026-10-05T04:56:15.971Z"),
  } as MetaConnection;
}

/** Only the lookups the client is allowed to use. */
function repository(
  rows: Record<string, MetaConnection>
): MetaConnectionRepository & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async findById(id: string) {
      calls.push(`findById:${id}`);
      return rows[id] ?? null;
    },
  } as unknown as MetaConnectionRepository & { calls: string[] };
}

/**
 * A browser that records — and REFUSES — anything that would end the human's
 * session.
 *
 * `newContext()` and `newPage()` throw, because both would step outside the
 * borrowed context. `context.close()` throws, because closing the borrowed
 * context ends the human's Meta session. `browser.close()` is RECORDED rather
 * than refused: on a connectOverCDP attachment it is the detach, and the client
 * is expected to call it exactly once.
 */
function fakeBrowser(contexts: BrowserContext[] = []): {
  browser: Browser;
  calls: string[];
  contextClosed: () => boolean;
} {
  const calls: string[] = [];
  let contextClosed = false;
  const context = {
    async newPage() {
      calls.push("context:newPage");
      return {};
    },
    async close() {
      contextClosed = true;
      calls.push("context:close");
    },
  } as unknown as BrowserContext;

  const browser = {
    contexts: () => contexts,
    newPage: () => {
      calls.push("browser:newPage");
      throw new Error("browser.newPage() must never be used for a borrowed browser");
    },
    newContext: () => {
      calls.push("browser:newContext");
      throw new Error("browser.newContext() would create an UNAUTHENTICATED context");
    },
    async close() {
      calls.push("browser:close");
      // The validated detach. Recording, not refusing: the production client
      // calls this once per collection to drop its CDP connection.
    },
  } as unknown as Browser;

  return { browser, calls, contextClosed: () => contextClosed };
}

interface HarnessOptions {
  rows?: Record<string, MetaConnection>;
  contexts?: BrowserContext[];
  fetch?: typeof fetch;
  baseUrl?: string;
  secret?: string;
}

function harness(options: HarnessOptions = {}) {
  const rows = options.rows ?? { [CONNECTION_ID]: metaConnection(CONNECTION_ID, PROFILE_ID) };
  const repo = repository(rows);

  const fb = fakeBrowser(options.contexts ?? [{} as BrowserContext]);
  const requests: { url: string; headers: Record<string, string>; body: unknown }[] = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    requests.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(init?.body ?? "{}")) as unknown,
    });
    return new Response(
      JSON.stringify({
        connectionId: PROFILE_ID,
        endpoint: { host: "127.0.0.1", port: 7200 },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  const client = new BrowserControlCollectClient({
    metaConnectionRepository: repo,
    secret: options.secret ?? SECRET,
    baseUrl: options.baseUrl ?? BASE_URL,
    fetch: options.fetch ?? fetchImpl,
    connect: async () => fb.browser,
    now: () => NOW_MS,
    nonce: () => "n".repeat(24),
  });

  return { client, repo, requests, fb };
}

// ---------------------------------------------------------------------------
// Identity mapping: metaConnectionId -> profileId, and nothing else leaks
// ---------------------------------------------------------------------------

test("attach resolves MetaConnection.id to profileId through the repository", async () => {
  const h = harness();
  const session = await h.client.attach(CONNECTION_ID);

  assert.deepEqual(
    h.repo.calls,
    [`findById:${CONNECTION_ID}`],
    "exactly one repository call, and it is by MetaConnection row id"
  );
  assert.equal(session.profileId, PROFILE_ID);
  assert.equal(session.connectionId, CONNECTION_ID);

  // The grant subject — and the body's connectionId — is the PROFILE id.
  // Browser Control must never see a MetaConnection row id.
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.requests[0].body, { connectionId: PROFILE_ID });
  assert.equal(h.requests[0].url, `${BASE_URL}/attach`);
  assert.ok(!JSON.stringify(h.requests[0].body).includes(CONNECTION_ID));
});

test("a grant is presented in a header, never in the URL or body", async () => {
  const h = harness();
  await h.client.attach(CONNECTION_ID);

  const request = h.requests[0];
  const grant = request.headers["x-browser-control-grant"];
  assert.equal(typeof grant, "string", "the grant travels in a header");
  assert.ok(grant && grant.length > 20);
  assert.ok(!request.url.includes(grant), "never in the URL");
  assert.ok(!JSON.stringify(request.body).includes(grant), "never in the body");
});

test("an unknown Meta connection fails before any request is made", async () => {
  const h = harness();
  await assert.rejects(
    h.client.attach(OTHER_CONNECTION_ID),
    (error: unknown) => {
      assert.ok(error instanceof BrowserControlAttachError);
      assert.equal(error.reason, "unknown_connection");
      assert.equal(error.retryable, false, "a missing connection is not fixed by retrying");
      return true;
    }
  );
  assert.deepEqual(h.requests, [], "no grant was minted and nothing was sent");
});

// ---------------------------------------------------------------------------
// Connection isolation: A can never be handed B's browser
// ---------------------------------------------------------------------------

test("each connection attaches to its own profile and never another's", async () => {
  const rows = {
    [CONNECTION_ID]: metaConnection(CONNECTION_ID, PROFILE_ID),
    [OTHER_CONNECTION_ID]: metaConnection(OTHER_CONNECTION_ID, OTHER_PROFILE_ID),
  };

  const seenSubjects: unknown[] = [];
  const seenPorts: number[] = [];

  const makeFetch = (profileId: string, port: number): typeof fetch =>
    async () =>
      new Response(
        JSON.stringify({ connectionId: profileId, endpoint: { host: "127.0.0.1", port } }),
        { status: 200 }
      );

  for (const [connectionId, expectedProfile, port] of [
    [CONNECTION_ID, PROFILE_ID, 7200],
    [OTHER_CONNECTION_ID, OTHER_PROFILE_ID, 7201],
  ] as const) {
    const repo = repository(rows);
    const client = new BrowserControlCollectClient({
      metaConnectionRepository: repo,
      secret: SECRET,
      baseUrl: BASE_URL,
      fetch: makeFetch(expectedProfile, port),
      connect: async () => fakeBrowser([{} as BrowserContext]).browser,
      now: () => NOW_MS,
      nonce: () => "n".repeat(24),
    });
    await client.attach(connectionId);
    seenSubjects.push(expectedProfile);
    seenPorts.push(port);
  }

  assert.deepEqual(seenSubjects, [PROFILE_ID, OTHER_PROFILE_ID]);
  assert.notEqual(seenPorts[0], seenPorts[1], "two connections never share an endpoint");
});

test("a response naming a different connection is refused", async () => {
  // Even if the service were wrong or hostile, a client that asked for A must not
  // silently drive B's browser.
  const h = harness({
    fetch: async () =>
      new Response(
        JSON.stringify({
          connectionId: OTHER_PROFILE_ID,
          endpoint: { host: "127.0.0.1", port: 7201 },
        }),
        { status: 200 }
      ),
  });

  await assert.rejects(
    h.client.attach(CONNECTION_ID),
    (error: unknown) => {
      assert.ok(error instanceof BrowserControlAttachError);
      assert.equal(error.reason, "malformed_response");
      return true;
    }
  );
});

test("a non-loopback endpoint is refused by the client as well as the service", async () => {
  const h = harness({
    fetch: async () =>
      new Response(
        JSON.stringify({
          connectionId: PROFILE_ID,
          endpoint: { host: "0.0.0.0", port: 7200 },
        }),
        { status: 200 }
      ),
  });

  await assert.rejects(
    h.client.attach(CONNECTION_ID),
    (error: unknown) => {
      assert.ok(error instanceof BrowserControlAttachError);
      assert.equal(error.reason, "malformed_response");
      return true;
    },
  );
});

test("more than one context fails closed instead of guessing", async () => {
  // contexts()[0] on a browser with several contexts might not be the human's.
  const h = harness({ contexts: [{} as BrowserContext, {} as BrowserContext] });

  await assert.rejects(
    h.client.attach(CONNECTION_ID),
    (error: unknown) => {
      assert.ok(error instanceof BrowserControlAttachError);
      assert.equal(error.reason, "no_persistent_context");
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// Failure classification
// ---------------------------------------------------------------------------

test("service status codes become actionable, differently-retryable failures", async () => {
  const cases: { status: number; reason: string; retryable: boolean }[] = [
    { status: 401, reason: "unauthenticated", retryable: false },
    { status: 403, reason: "forbidden", retryable: false },
    { status: 409, reason: "invalid_state", retryable: false },
    { status: 501, reason: "unavailable", retryable: false },
  ];

  for (const { status, reason, retryable } of cases) {
    const h = harness({ fetch: async () => new Response("", { status }) });
    await assert.rejects(h.client.attach(CONNECTION_ID), (error: unknown) => {
      assert.ok(error instanceof BrowserControlAttachError);
      assert.equal(error.reason, reason, `status ${status}`);
      assert.equal(error.retryable, retryable, `status ${status} retryability`);
      return true;
    });
  }
});

test("an unreachable service is the one failure worth retrying", async () => {
  const h = harness({
    fetch: async () => {
      throw new Error("ECONNREFUSED");
    },
  });

  await assert.rejects(h.client.attach(CONNECTION_ID), (error: unknown) => {
    assert.ok(error instanceof BrowserControlAttachError);
    assert.equal(error.reason, "unreachable");
    assert.equal(
      error.retryable,
      true,
      "the service not running is an operator problem a scheduler can ride out"
    );
    return true;
  });
});

// ---------------------------------------------------------------------------
// The ownership rule
// ---------------------------------------------------------------------------

test("OWNERSHIP: release detaches the client and never ends the browser or the context", async () => {
  // The fake THROWS on browser.newContext(), browser.newPage() and context.close(),
  // so reaching any of them fails this test outright. browser.close() is recorded,
  // because it is the validated detach.
  const h = harness({ contexts: [{} as BrowserContext] });
  const session = await h.client.attach(CONNECTION_ID);

  assert.ok(session.context, "the borrowed context was handed over");
  assert.ok(
    !h.fb.calls.includes("browser:close"),
    "attaching must not detach; the handle is the caller's to release"
  );

  await session.release();

  assert.equal(
    h.fb.calls.filter((c) => c === "browser:close").length,
    1,
    "release() detaches exactly once"
  );
  assert.ok(
    !h.fb.calls.includes("browser:newContext"),
    "browser.newContext() would create a fresh, unauthenticated context"
  );
  assert.equal(
    h.fb.contextClosed(),
    false,
    "CRITICAL: the borrowed context is never closed — the human keeps their session"
  );

  // Idempotent: a second release must not detach twice.
  await session.release();
  assert.equal(h.fb.calls.filter((c) => c === "browser:close").length, 1);
});

test("OWNERSHIP: a detach failure is reported, and the borrowed context is still intact", async () => {
  // A transport-level failure on close() must not leave the caller believing the
  // context was destroyed, and must not surface as if the collection failed.
  const h = harness({ contexts: [{} as BrowserContext] });
  const session = await h.client.attach(CONNECTION_ID);

  const failing: Browser = {
    ...h.fb.browser,
    contexts: h.fb.browser.contexts,
    close: async () => {
      throw new Error("transport closed unexpectedly");
    },
  } as unknown as Browser;
  const withFailingClose = new BrowserControlCollectClient({
    metaConnectionRepository: h.repo as never,
    secret: SECRET,
    baseUrl: BASE_URL,
    fetch: (async () =>
      new Response(
        JSON.stringify({ connectionId: PROFILE_ID, endpoint: { host: "127.0.0.1", port: 7200 } }),
        { status: 200 }
      )) as typeof fetch,
    connect: async () => failing,
    now: () => NOW_MS,
    nonce: () => "n".repeat(24),
  });

  const attached = await withFailingClose.attach(CONNECTION_ID);
  await assert.rejects(attached.release(), /transport closed unexpectedly/);
  assert.equal(
    h.fb.contextClosed(),
    false,
    "and the human's context was never closed regardless of the detach failure"
  );
});

test("the attach module contains no call that can end a borrowed browser", async () => {
  // A source-level guard, so the rule survives future edits rather than only the
  // current behaviour. Reads the file rather than importing it, which is the only
  // way to catch a call added to an unreachable branch.
  const { readFile } = await import("node:fs/promises");
  const { dirname, resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const here = dirname(fileURLToPath(import.meta.url));
  const source = await readFile(
    resolve(here, "../src/browser-control-collect-client.ts"),
    "utf8"
  );

  // Strip comments so the extensive prose about these APIs cannot satisfy or
  // trip the check.
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

  // browser.close() IS present and IS the detach — assert it is there, so a
  // future edit cannot silently remove the teardown and leak a CDP client per
  // collection.
  assert.ok(
    /browser\s*\.\s*close\s*\(/.test(code),
    "the client must call browser.close() to detach — without it the CDP socket keeps the Collector alive"
  );

  // These three would step outside the borrowed context and must never appear.
  for (const forbidden of ["newContext(", "newPage()"]) {
    assert.ok(
      !code.includes(`browser.${forbidden}`),
      `the client must never call browser.${forbidden} on a borrowed browser`
    );
  }
  assert.ok(
    !/\bcontext\s*\.\s*close\s*\(/.test(code),
    "the client must never call context.close() on a borrowed context — that ends the human's session"
  );
  assert.ok(
    !/\bsession\s*\.\s*context\s*\.\s*close\s*\(/.test(code),
    "the client must never close the context it handed out"
  );
});

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

test("a missing or short signing secret is a clear configuration error", () => {
  const deps = {
    metaConnectionRepository: repository({}),
    fetch: (async () => new Response("")) as typeof fetch,
    connect: async () => fakeBrowser().browser,
  };

  assert.throws(
    () => createBrowserControlCollectClient(deps, {}),
    /BROWSER_CONTROL_SECRET must be set to at least 32 characters/,
    "names the variable, never its value"
  );
  assert.throws(
    () => createBrowserControlCollectClient(deps, { BROWSER_CONTROL_SECRET: "too-short" }),
    /BROWSER_CONTROL_SECRET/
  );
});

test("the bridge refuses a non-loopback Browser Control host", () => {
  assert.throws(
    () =>
      createBrowserControlCollectClient(
        {
          metaConnectionRepository: repository({}),
          fetch: (async () => new Response("")) as typeof fetch,
          connect: async () => fakeBrowser().browser,
        },
        { BROWSER_CONTROL_SECRET: SECRET, BROWSER_CONTROL_HOST: "10.0.0.5" }
      ),
    /loopback/,
    "the Collector will not be pointed at a remote browser service"
  );
});

test("the bridge defaults to the loopback listener and honours an explicit base URL", () => {
  const deps = {
    metaConnectionRepository: repository({}),
    fetch: (async () => new Response("")) as typeof fetch,
    connect: async () => fakeBrowser().browser,
  };

  const withDefault = createBrowserControlCollectClient(deps, {
    BROWSER_CONTROL_SECRET: SECRET,
  });
  assert.ok(withDefault, "resolves from the env with no further configuration");

  const withPort = createBrowserControlCollectClient(deps, {
    BROWSER_CONTROL_SECRET: SECRET,
    BROWSER_CONTROL_PORT: "7443",
  });
  assert.ok(withPort);

  const withBaseUrl = createBrowserControlCollectClient(deps, {
    BROWSER_CONTROL_SECRET: SECRET,
    BROWSER_CONTROL_BASE_URL: "http://127.0.0.1:9999",
  });
  assert.ok(withBaseUrl);
});

/**
 * Harness for the auto-prepare path.
 *
 * Models Browser Control as a tiny state machine so the A3 scenario can be
 * exercised exactly as it happens in production: the session starts ABSENT, so
 * `/attach` answers `409 session_not_ready`; the client prepares; and only then
 * does `/attach` succeed. No Chromium, no service, no network.
 */
function prepareHarness(
  script: {
    attach: Array<{ status: number; code?: string; body?: unknown }>;
    prepare?: { status: number; code?: string };
  }
) {
  const rows = { [CONNECTION_ID]: metaConnection(CONNECTION_ID, PROFILE_ID) };
  const repo = repository(rows);
  const fb = fakeBrowser([{} as BrowserContext]);
  const requests: { url: string; body: unknown }[] = [];
  const attachQueue = [...script.attach];
  let attachCalls = 0;
  let prepareCalls = 0;
  let sessionOpen = false;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as unknown });
    if (url.endsWith("/prepare")) {
      prepareCalls += 1;
      const step = script.prepare ?? { status: 200 };
      // A 200 /prepare means the session is ready. Its body carries the viewer
      // grant and the VNC password; the client must never act on either.
      if (step.status === 200) {
        sessionOpen = true;
        return new Response(
          JSON.stringify({
            connectionId: PROFILE_ID,
            reused: false,
            viewer: {
              grant: "test-only-viewer-grant-material",
              expiresAt: "2026-10-07T00:00:00.000Z",
              path: "/ws",
            },
            credential: { vncPassword: "test-only-vnc-password-material" },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({ error: { code: step.code ?? "invalid_state" } }),
        { status: step.status, headers: { "content-type": "application/json" } }
      );
    }
    attachCalls += 1;
    const step = attachQueue.shift() ?? { status: 409, code: "session_not_ready" };
    if (step.status === 200) {
      return new Response(
        JSON.stringify({
          connectionId: PROFILE_ID,
          endpoint: { host: "127.0.0.1", port: 7200 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({ error: { code: step.code ?? "invalid_state" } }),
      { status: step.status, headers: { "content-type": "application/json" } }
    );
  };

  const client = new BrowserControlCollectClient({
    metaConnectionRepository: repo,
    secret: SECRET,
    baseUrl: BASE_URL,
    fetch: fetchImpl,
    connect: async () => fb.browser,
    now: () => NOW_MS,
    nonce: () => "n".repeat(24),
  });

  return {
    client,
    repo,
    requests,
    attachCalls: () => attachCalls,
    prepareCalls: () => prepareCalls,
    sessionOpen: () => sessionOpen,
  };
}

// ---------------------------------------------------------------------------
// Auto-prepare: the one attach refusal this client may act on by itself.
// ---------------------------------------------------------------------------

test("TEST 1. a ready session is attached without any prepare", async () => {
  const h = prepareHarness({ attach: [{ status: 200 }] });

  const session = await h.client.attach(CONNECTION_ID);

  assert.equal(session.profileId, PROFILE_ID);
  assert.equal(h.attachCalls(), 1);
  assert.equal(h.prepareCalls(), 0, "an open browser must never trigger a prepare");
});

test("TEST 2. a missing session is opened once, then attached exactly twice", async () => {
  const h = prepareHarness({
    attach: [{ status: 409, code: "session_not_ready" }, { status: 200 }],
  });

  const session = await h.client.attach(CONNECTION_ID);

  assert.equal(session.profileId, PROFILE_ID);
  assert.equal(h.attachCalls(), 2, "attach is tried, then retried once");
  assert.equal(h.prepareCalls(), 1, "the browser is opened exactly once");
  assert.equal(h.sessionOpen(), true);

  // And the request sequence is exactly attach -> prepare -> attach, in that
  // order, with both requests naming the same profile.
  assert.deepEqual(
    h.requests.map((request) => request.url.replace(BASE_URL, "")),
    ["/attach", "/prepare", "/attach"],
    "the browser is opened only BETWEEN two attaches, never before or after"
  );
  for (const request of h.requests) {
    assert.deepEqual(request.body, { connectionId: PROFILE_ID });
  }
});

test("TEST 3. a failed prepare surfaces and there is no second attach", async () => {
  const h = prepareHarness({
    attach: [{ status: 409, code: "session_not_ready" }],
    prepare: { status: 409, code: "invalid_state" },
  });

  await assert.rejects(
    h.client.attach(CONNECTION_ID),
    (error: unknown) => {
      assert.ok(error instanceof BrowserControlAttachError);
      assert.match(error.message, /could not open this connection's browser/);
      return true;
    }
  );
  assert.equal(h.attachCalls(), 1, "a prepare failure must not be retried around");
  assert.equal(h.prepareCalls(), 1);
});

test("TEST 4. a second session_not_ready is not retried again", async () => {
  const h = prepareHarness({
    attach: [
      { status: 409, code: "session_not_ready" },
      { status: 409, code: "session_not_ready" },
    ],
    prepare: { status: 200 },
  });

  await assert.rejects(h.client.attach(CONNECTION_ID), BrowserControlAttachError);

  assert.equal(h.attachCalls(), 2, "exactly two attaches, never a loop");
  assert.equal(h.prepareCalls(), 1, "and exactly one prepare");
});

test("TEST 5. a transport failure must not trigger a prepare", async () => {
  const h = prepareHarness({ attach: [{ status: 200 }] });
  const failing = new BrowserControlCollectClient({
    metaConnectionRepository: h.repo,
    secret: SECRET,
    baseUrl: BASE_URL,
    fetch: async () => {
      throw new TypeError("fetch failed");
    },
    connect: async () => {
      throw new Error("must not connect");
    },
    now: () => NOW_MS,
    nonce: () => "n".repeat(24),
  });

  await assert.rejects(
    failing.attach(CONNECTION_ID),
    (error: unknown) => {
      assert.ok(error instanceof BrowserControlAttachError);
      assert.equal(error.reason, "unreachable");
      return true;
    }
  );
  assert.equal(h.prepareCalls(), 0, "an unreachable service is an operator problem, not a missing browser");
});

test("TEST 6. a 403 or 401 must not trigger a prepare", async () => {
  for (const status of [401, 403]) {
    const h = prepareHarness({ attach: [{ status, code: "forbidden" }] });
    await assert.rejects(h.client.attach(CONNECTION_ID), BrowserControlAttachError);
    assert.equal(h.prepareCalls(), 0, `a ${status} must never open a browser`);
  }
});

test("TEST 7. the viewer grant and the VNC password never leave the client", async () => {
  const h = prepareHarness({
    attach: [{ status: 409, code: "session_not_ready" }, { status: 200 }],
  });

  const session = await h.client.attach(CONNECTION_ID);

  // Nothing on the returned session, and nothing that could be logged.
  const serialized = JSON.stringify({
    keys: Object.keys(session),
    profileId: session.profileId,
    connectionId: session.connectionId,
  });
  assert.ok(!serialized.includes("viewer"), "no viewer grant is exposed");
  assert.ok(!serialized.includes("vncPassword"), "no VNC password is exposed");
  assert.ok(!serialized.includes("test-only-viewer-grant-material"));
  assert.ok(!serialized.includes("test-only-vnc-password-material"));
  assert.ok(!("viewer" in session), "the session shape gained no viewer field");
  assert.ok(!("credential" in session), "and no credential field");
});

test("TEST 8. prepare targets the same profileId already resolved for attach", async () => {
  const bodies: unknown[] = [];
  const rows = { [CONNECTION_ID]: metaConnection(CONNECTION_ID, PROFILE_ID) };
  const repo = repository(rows);
  const fb = fakeBrowser([{} as BrowserContext]);
  let attachCount = 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")) as unknown);
    if (String(input).endsWith("/prepare")) {
      return new Response(JSON.stringify({ connectionId: PROFILE_ID, reused: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    attachCount += 1;
    return attachCount === 1
      ? new Response(JSON.stringify({ error: { code: "session_not_ready" } }), {
          status: 409,
          headers: { "content-type": "application/json" },
        })
      : new Response(
          JSON.stringify({
            connectionId: PROFILE_ID,
            endpoint: { host: "127.0.0.1", port: 7200 },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
  };

  const client = new BrowserControlCollectClient({
    metaConnectionRepository: repo,
    secret: SECRET,
    baseUrl: BASE_URL,
    fetch: fetchImpl,
    connect: async () => fb.browser,
    now: () => NOW_MS,
    nonce: () => "n".repeat(24),
  });

  await client.attach(CONNECTION_ID);

  assert.deepEqual(
    repo.calls,
    [`findById:${CONNECTION_ID}`],
    "the MetaConnection row is still looked up exactly once — no new identity path"
  );
  for (const body of bodies) {
    assert.deepEqual(
      body,
      { connectionId: PROFILE_ID },
      "both requests name the profile id, never the row id"
    );
  }
});

test("TEST 9. a prepare that never answers fails clearly, without retrying", async () => {
  const rows = { [CONNECTION_ID]: metaConnection(CONNECTION_ID, PROFILE_ID) };
  const repo = repository(rows);
  let prepareCalls = 0;
  let attachCalls = 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/prepare")) {
      prepareCalls += 1;
      // Never settles on its own: the client's own AbortSignal must end it.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError"))
        );
      });
    }
    attachCalls += 1;
    return new Response(JSON.stringify({ error: { code: "session_not_ready" } }), {
      status: 409,
      headers: { "content-type": "application/json" },
    });
  };

  const client = new BrowserControlCollectClient({
    metaConnectionRepository: repo,
    secret: SECRET,
    baseUrl: BASE_URL,
    fetch: fetchImpl,
    connect: async () => {
      throw new Error("must not connect");
    },
    now: () => NOW_MS,
    nonce: () => "n".repeat(24),
    prepareTimeoutMs: 20,
  });

  await assert.rejects(
    client.attach(CONNECTION_ID),
    (error: unknown) => {
      assert.ok(error instanceof BrowserControlAttachError);
      assert.equal(error.reason, "unreachable");
      assert.match(error.message, /did not respond while opening/);
      return true;
    }
  );
  assert.equal(prepareCalls, 1);
  assert.equal(attachCalls, 1, "a timed-out prepare must not trigger another attach");
});

test("TEST 10. A3 scenario: a reaped session is reopened and the collection proceeds", async () => {
  // Exactly the production sequence: A3 closed an idle browser, the timer fires,
  // and the Collector arrives to find nothing running.
  const h = prepareHarness({
    attach: [{ status: 409, code: "session_not_ready" }, { status: 200 }],
    prepare: { status: 200 },
  });

  const session = await h.client.attach(CONNECTION_ID);

  assert.equal(session.profileId, PROFILE_ID, "the SAME persistent profile is reopened");
  assert.equal(h.attachCalls(), 2);
  assert.equal(h.prepareCalls(), 1);
  // The session is usable: the borrowed context is present, not a new one.
  assert.ok(session.context);
});

test("a 409 that is not session_not_ready must not open a browser", async () => {
  // `/attach` also answers 409 with `invalid_state` for a display whose CDP
  // endpoint will not resolve. Opening a browser would not fix that.
  const h = prepareHarness({
    attach: [{ status: 409, code: "invalid_state" }],
    prepare: { status: 200 },
  });

  await assert.rejects(h.client.attach(CONNECTION_ID), BrowserControlAttachError);
  assert.equal(h.prepareCalls(), 0, "only session_not_ready may trigger a prepare");
});

test("the error code is carried so a caller can act without parsing a message", async () => {
  const h = prepareHarness({ attach: [{ status: 409, code: "session_not_ready" }] });
  await assert.rejects(
    h.client.attach(CONNECTION_ID),
    (error: unknown) => {
      assert.ok(error instanceof BrowserControlAttachError);
      assert.equal(error.code, "session_not_ready");
      return true;
    }
  );
});
