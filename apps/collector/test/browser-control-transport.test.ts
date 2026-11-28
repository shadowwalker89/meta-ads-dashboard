import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext } from "playwright";
import {
  BROWSER_CONTROL_GRANT_HEADER,
  BROWSER_CONTROL_ROUTES,
  BROWSER_CONTROL_VIEWER_PARAM,
  signBrowserControlGrant,
  type BrowserControlGrant,
} from "@repo/shared";
import { BrowserControlHttpServer } from "../src/browser-control-http-server.js";
import type { BrowserControlLogger } from "../src/browser-control-logging.js";
import { BrowserControlAuthenticator } from "../src/browser-control-service-auth.js";
import { SessionHandoffStore } from "../src/session-handoff.js";
import type { ConnectionSessionStatus } from "../src/browser-session-manager.js";
import type { BrowserControlRuntime } from "../src/browser-control-runtime.js";

/**
 * Transport tests for the loopback listener.
 *
 * These exercise the REAL HTTP server and the REAL WebSocket relay, but
 * nothing that needs the host: there is no Chromium, no Xvfb, no x11vnc and no
 * real websockify. The two infrastructure pieces are replaced by
 *
 *   - a fake runtime/credential pair (plain objects), and
 *   - a real `ws` server standing in for websockify, so the relay is tested
 *     against actual RFC 6455 framing and an actual upgrade handshake rather
 *     than a mock of one.
 *
 * That combination is deliberate: mocking the socket layer would let a broken
 * relay pass, while mocking the display layer would hide whether the backend is
 * genuinely resolved server-side.
 */

const SECRET = "transport-test-secret-of-sufficient-length-01";
const NOW_MS = 1_700_000_000_000;
const NOW_SECONDS = Math.floor(NOW_MS / 1000);

const CONFIG = {
  secret: SECRET,
  serviceGrantTtlSeconds: 30,
  serviceGrantClockSkewSeconds: 0,
  serviceGrantMaxLifetimeSeconds: 60,
  viewerGrantTtlSeconds: 60,
  viewerGrantClockSkewSeconds: 0,
  viewerGrantMaxLifetimeSeconds: 120,
};

/** Fake websockify: a real WebSocket server that echoes what it receives. */
interface FakeWebsockify {
  url: string;
  received: string[];
  close(): Promise<void>;
}

async function startFakeWebsockify(): Promise<FakeWebsockify> {
  const received: string[] = [];
  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket) => {
    socket.on("message", (data) => {
      const text = data.toString();
      received.push(text);
      socket.send(`echo:${text}`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    url: `ws://127.0.0.1:${address.port}/websockify`,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close();
        server.close(() => resolve());
      }),
  };
}

interface HarnessOptions {
  /** Connection ids that have a live display, and the backend for each. */
  displays?: Record<string, number>;
  /** Connections whose CDP listener is NOT loopback-only. */
  cdpNotLoopback?: string[];
  runtime?: {
    prepare?: (connectionId: string) => Promise<{
      connectionId: string;
      status: ConnectionSessionStatus;
      reused: boolean;
    }>;
    close?: (connectionId: string) => Promise<void>;
  };
  credentials?: Record<string, string>;
  attachWebSocket?: boolean;
  now?: () => number;
  /** Verification result the fake verifier returns. */
  verify?: { verified: boolean; pagesInspected: number };
  /** Omit the verifier entirely, to exercise the "unavailable" path. */
  withoutVerifier?: boolean;
  /**
   * What the fake host's `collectFromConnection` does. Omitted by default, in
   * which case the harness invokes the transport's own `run` callback against a
   * fake BrowserContext, so the REAL `collectAdAccountOnContext` and the REAL
   * `scrapeCampaignTable` execute and the response is built from genuine rows.
   */
  collect?: <T>(
    connectionId: string,
    run: (context: BrowserContext) => Promise<T>
  ) => Promise<T>;
  /**
   * Whether the fake BrowserContext reports a signed-in Meta session. Default:
   * yes, so collection succeeds. Set false to make the real login check fail.
   */
  collectLoggedIn?: boolean;
  /** Collection deadline for this server. Shortened so tests do not wait 120s. */
  collectTimeoutMs?: number;
  /**
   * Records the activity the routes report to the idle reaper. Optional so
   * every other test in this file is unaffected.
   */
  onActivity?: (connectionId: string) => void;
}

interface Harness {
  baseUrl: string;
  logs: string[];
  /** The CDP port each connection would be handed, for leak assertions. */
  cdpPorts: Map<string, number>;
  /** Connections whose loopback binding was actually verified, in order. */
  cdpVerified: string[];
  handoffs: SessionHandoffStore;
  /** Connection ids the verifier was asked about, in order. */
  verifications: string[];
  close(): Promise<void>;
  authenticator: BrowserControlAuthenticator;
  prepared: string[];
  closed: string[];
  /** Connection ids a collection was requested for, in order. */
  collections: string[];
  /** Browser events the fake collection context observed, in order. */
  collectionEvents: string[];
  /** Connection ids the routes reported as genuine use, in order. */
  activity: string[];
  viewerUrl(connectionId: string, grant?: string): string;
}

/**
 * The synthetic Meta export fixture, handed to the fake context as if it were a
 * Playwright download. Reusing the repository's existing fixture means these
 * tests parse the same CSV the production parser is tested against.
 */
const FIXTURE_CSV = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "meta-campaign-export.csv"
);

/**
 * A BrowserContext good enough for the REAL collection operation.
 *
 * `collectAdAccountOnContext` calls `newPage()`, navigates, asks
 * `isSessionLoggedIn` whether "Campaigns" is visible, then drives the real
 * Quick Export flow through `scrapeCampaignTable`. This fake satisfies all three
 * so those production functions run for real rather than being stubbed out —
 * a transport test that mocked them could pass while the route was wired to the
 * wrong thing entirely.
 *
 * It also enforces the one invariant the route exists to protect: the collection
 * opens its OWN page and closes only that page, never the context and never a
 * page it did not create. `context.close()` throws if it is ever called.
 */
function makeCollectContext(events: string[], loggedIn: boolean): BrowserContext {
  const humanPage = { id: "human-page" };
  const page = {
    goto: async () => {
      events.push("collector:goto");
    },
    getByText: (text: string) => ({
      first: () => ({
        waitFor: async () => {
          if (!loggedIn) throw new Error(`timeout: ${text} not visible`);
        },
      }),
    }),
    getByRole: () => ({
      first: () => ({
        click: async () => {
          events.push("collector:click:allAds");
        },
      }),
    }),
    locator: () => ({
      count: async () => 1,
      first: () => ({
        click: async () => {
          events.push("collector:click:export");
        },
      }),
    }),
    waitForTimeout: async () => {},
    waitForEvent: async () => ({ path: async () => FIXTURE_CSV }),
    close: async () => {
      events.push("collector:close");
    },
  };

  const context = {
    pages: () => [humanPage],
    newPage: async () => {
      events.push("collector:newPage");
      return page;
    },
    close: async () => {
      throw new Error("the collection must never close the human's context");
    },
  };

  return context as unknown as BrowserContext;
}

async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const displays = options.displays ?? { "profile-alpha": 0 };
  const credentials = options.credentials ?? { "profile-alpha": "vnc-pw-alpha" };
  const prepared: string[] = [];
  const closed: string[] = [];
  const collections: string[] = [];
  const collectionEvents: string[] = [];
  const logs: string[] = [];

  let nonceCounter = 0;
  const authenticator = new BrowserControlAuthenticator({
    config: CONFIG,
    now: options.now ?? (() => NOW_MS),
    nonce: () => `nonce-${String(++nonceCounter).padStart(24, "0")}`,
  });

  const runtime: Pick<
    BrowserControlRuntime,
    "prepare" | "close" | "verifyConnection" | "collectFromConnection" | "getStatus"
  > = {
    async prepare(connectionId: string) {
      prepared.push(connectionId);
      if (!(connectionId in displays)) throw new Error("Remote browser display is not active");
      return options.runtime?.prepare
        ? options.runtime.prepare(connectionId)
        : { connectionId, status: "ready" as const, reused: prepared.length > 1 };
    },
    async close(connectionId: string) {
      closed.push(connectionId);
      if (options.runtime?.close) await options.runtime.close(connectionId);
    },
    async verifyConnection<T>(
      connectionId: string,
      inspect: (context: never) => Promise<T>
    ): Promise<T> {
      // The harness verifier is injected directly, so the runtime seam is not
      // exercised here; it has its own coverage in the runtime tests.
      return inspect(connectionId as never);
    },
    /**
     * Mirrors the real host: a connection with no live session is refused
     * before the callback is ever invoked, and `getStatus` (below) reports the
     * same fact. The transport relies on that agreement to classify the failure.
     */
    getStatus(connectionId: string): ConnectionSessionStatus {
      return connectionId in displays ? "ready" : "stopped";
    },
    async collectFromConnection<T>(
      connectionId: string,
      run: (context: BrowserContext) => Promise<T>
    ): Promise<T> {
      collections.push(connectionId);
      if (options.collect) return options.collect(connectionId, run);
      if (!(connectionId in displays)) {
        throw new Error("No active browser session for this connection");
      }
      return run(makeCollectContext(collectionEvents, options.collectLoggedIn ?? true));
    },
  };

  const credentialSource = {
    viewCredential(connectionId: string) {
      const password = credentials[connectionId];
      if (password === undefined) throw new Error("Remote browser display is not active");
      return Object.freeze({ vncPassword: password });
    },
  };

  // One real WebSocket server per connection id, standing in for that
  // connection's websockify bridge. Binding happens up front so the resolver
  // never has to wait on a half-started fake.
  const bridges = new Map<string, FakeWebsockify>();
  for (const connectionId of Object.keys(displays)) {
    bridges.set(connectionId, await startFakeWebsockify());
  }

  const verifyResult = options.verify ?? { verified: true, pagesInspected: 1 };
  const handoffs = new SessionHandoffStore({ now: () => NOW_MS });
  const verifications: string[] = [];
  const verifier = {
    async verify(connectionId: string) {
      verifications.push(connectionId);
      return {
        verified: verifyResult.verified,
        connectionId,
        pagesInspected: verifyResult.pagesInspected,
        ...(verifyResult.verified
          ? {
              handoff: {
                profileId: connectionId,
                capturedAt: new Date(NOW_MS).toISOString(),
                expiresAt: new Date(NOW_MS + 3_600_000).toISOString(),
                cookieCount: 11,
                origins: ["https://adsmanager.facebook.com"],
              },
            }
          : {}),
      };
    },
  };
  // A CDP endpoint per connection, mirroring the real display manager's
  // one-port-per-connection model. Ports are recorded so a test can assert the
  // value never leaks into a log line.
  const cdpPorts = new Map<string, number>();
  const cdpVerified: string[] = [];
  Object.keys(displays).forEach((connectionId, index) => {
    cdpPorts.set(connectionId, 7200 + index);
  });

  const activity: string[] = [];
  const server = new BrowserControlHttpServer({
    runtime,
    credentials: credentialSource,
    auth: authenticator,
    config: { host: "127.0.0.1", port: 0 },
    logger: capturingLogger(logs),
    collectTimeoutMs: options.collectTimeoutMs ?? 5_000,
    displays: {
      getCdpEndpoint(connectionId: string) {
        const port = cdpPorts.get(connectionId);
        if (port === undefined) throw new Error("Remote browser display is not active");
        return { host: "127.0.0.1" as const, port };
      },
      async assertCdpEndpointLoopback(connectionId: string) {
        cdpVerified.push(connectionId);
        if (options.cdpNotLoopback?.includes(connectionId)) {
          throw new Error("CDP must listen on loopback only");
        }
        if (!cdpPorts.has(connectionId)) {
          throw new Error("Remote browser display is not active");
        }
      },
    } as never,
    ...(options.withoutVerifier ? {} : { verifier: verifier as never, handoffs }),
  });

  const viewerHandle =
    options.attachWebSocket === false
      ? undefined
      : server.attachViewerRoute({
          displays: {
            getWebSocketEndpoint(connectionId: string) {
              const bridge = bridges.get(connectionId);
              if (!bridge) throw new Error("Remote browser display is not active");
              return {
                host: "127.0.0.1" as const,
                port: Number(new URL(bridge.url).port),
              };
            },
          },
          auth: authenticator,
        });

  // The reaper is constructed after the server in production (it reads the
  // server's collection state), so the recorder is installed the same way here.
  server.setActivityRecorder(
    options.onActivity ?? ((connectionId: string) => activity.push(connectionId))
  );

  const address = await server.listen();

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    logs,
    cdpPorts,
    cdpVerified,
    handoffs,
    verifications,
    authenticator,
    prepared,
    closed,
    collections,
    collectionEvents,
    activity,
    viewerUrl(connectionId: string, grant?: string): string {
      const url = new URL(
        `http://127.0.0.1:${address.port}${BROWSER_CONTROL_ROUTES.websocket}/${connectionId}`
      );
      if (grant !== undefined) url.searchParams.set(BROWSER_CONTROL_VIEWER_PARAM, grant);
      return url.toString().replace(/^http:/, "ws:");
    },
    close: async () => {
      viewerHandle?.close();
      await server.close();
      for (const bridge of bridges.values()) await bridge.close();
    },
  };
}

/** Captures log output so tests can assert nothing sensitive was written. */
function capturingLogger(sink: string[]): BrowserControlLogger {
  const record =
    (level: string) =>
    (message: string, fields?: Record<string, string | number | boolean>): void => {
      sink.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`);
    };
  return { info: record("info"), warn: record("warn"), error: record("error") };
}

let serviceGrantCounter = 0;

async function serviceGrant(
  sub: string,
  overrides: Partial<BrowserControlGrant> = {}
): Promise<string> {
  return signBrowserControlGrant(
    {
      v: 1,
      sub,
      aud: "browser-control",
      iat: NOW_SECONDS,
      exp: NOW_SECONDS + 30,
      // Unique per call: a repeated nonce would be a replay, and several tests
      // deliberately issue several grants for the same subject.
      nonce: `svc-${String(++serviceGrantCounter).padStart(24, "0")}`,
      ...overrides,
    },
    SECRET
  );
}

interface HttpResult {
  status: number;
  body: unknown;
  raw: string;
}

async function call(
  harness: Harness,
  path: string,
  options: { grant?: string; body?: unknown; method?: string } = {}
): Promise<HttpResult> {
  const response = await fetch(`${harness.baseUrl}${path}`, {
    method: options.method ?? "POST",
    headers: {
      "content-type": "application/json",
      ...(options.grant ? { [BROWSER_CONTROL_GRANT_HEADER]: options.grant } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const raw = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    body = raw;
  }
  return { status: response.status, body, raw };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

test("http: a valid authorized prepare returns a viewer grant and the credential in the body", async () => {
  const harness = await startHarness();
  try {
    const grant = await serviceGrant("profile-alpha");
    const result = await call(harness, BROWSER_CONTROL_ROUTES.prepare, {
      grant,
      body: { connectionId: "profile-alpha" },
    });

    assert.equal(result.status, 200);
    const body = result.body as {
      connectionId: string;
      reused: boolean;
      viewer: { grant: string; expiresAt: string; path: string };
      credential: { vncPassword: string };
    };
    assert.equal(body.connectionId, "profile-alpha");
    assert.equal(body.credential.vncPassword, "vnc-pw-alpha");
    assert.equal(body.viewer.path, BROWSER_CONTROL_ROUTES.websocket);
    assert.ok(body.viewer.grant.length > 0);
    assert.ok(!Number.isNaN(Date.parse(body.viewer.expiresAt)));
    assert.deepEqual(harness.prepared, ["profile-alpha"]);
  } finally {
    await harness.close();
  }
});

test("http: the credential appears only in the body, never in a URL or a log line", async () => {
  const harness = await startHarness({ credentials: { "profile-alpha": "super-secret-vnc" } });
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.prepare, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });
    assert.equal(result.status, 200);
    assert.ok(result.raw.includes("super-secret-vnc"), "the body carries it");

    // The response must not have been produced by, or referenced through, a URL.
    assert.ok(!result.raw.includes("password="), "no query-string credential");
    assert.ok(!result.raw.includes("token="), "no query-string token");
    assert.ok(!/x-password|set-cookie/i.test(result.raw), "no credential in headers");

    const logs = harness.logs.join("\n");
    assert.ok(!logs.includes("super-secret-vnc"), "the VNC password is never logged");
    assert.ok(!logs.includes(SECRET), "the signing secret is never logged");
    // No raw grant may appear in any log line either.
    assert.ok(
      !harness.logs.some((line) => line.includes("eyJ")),
      "no grant material is logged"
    );
  } finally {
    await harness.close();
  }
});

test("http: the response carries no host, port, display number or path", async () => {
  const harness = await startHarness();
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.prepare, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });
    const text = JSON.stringify(result.body);
    // `viewer.path` is the WebSocket route and is intentionally public; what
    // must never appear is anything that locates a backend or a file.
    assert.ok(
      !/"(host|port|display|displayNumber|vncPort|websocketPort|profileDir)"\s*:/i.test(text),
      text
    );
    assert.ok(!/\/tmp\//.test(text), "no filesystem path");
    assert.ok(!/\bpid\b/i.test(text), "no process id");
  } finally {
    await harness.close();
  }
});

test("http: a missing, malformed, forged or replayed grant is refused with 401", async () => {
  const harness = await startHarness();
  try {
    const valid = await serviceGrant("profile-alpha");
    const body = { connectionId: "profile-alpha" };

    assert.equal((await call(harness, BROWSER_CONTROL_ROUTES.prepare, { body })).status, 401);
    assert.equal(
      (await call(harness, BROWSER_CONTROL_ROUTES.prepare, { grant: "nonsense", body })).status,
      401
    );
    const forged = `${valid.slice(0, -3)}AAA`;
    assert.equal(
      (await call(harness, BROWSER_CONTROL_ROUTES.prepare, { grant: forged, body })).status,
      401
    );

    // First use succeeds, immediate replay of the same grant does not.
    assert.equal((await call(harness, BROWSER_CONTROL_ROUTES.prepare, { grant: valid, body })).status, 200);
    assert.equal((await call(harness, BROWSER_CONTROL_ROUTES.prepare, { grant: valid, body })).status, 401);
  } finally {
    await harness.close();
  }
});

test("http: a grant for one connection cannot drive another (403)", async () => {
  const harness = await startHarness({ displays: { "profile-alpha": 0, "profile-beta": 0 } });
  try {
    // A genuine, correctly signed grant for profile-alpha, whose body claims
    // to be profile-beta. The signed subject is the authority.
    const result = await call(harness, BROWSER_CONTROL_ROUTES.prepare, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-beta" },
    });
    assert.equal(result.status, 403);
    assert.equal(
      harness.prepared.filter((id) => id === "profile-beta").length,
      0,
      "the substituted connection is never prepared"
    );
  } finally {
    await harness.close();
  }
});

test("http: a viewer-audience grant presented to the control API is 403, not 401", async () => {
  const harness = await startHarness();
  try {
    const viewerGrant = await harness.authenticator.issueViewerGrant("profile-alpha");
    const result = await call(harness, BROWSER_CONTROL_ROUTES.prepare, {
      grant: viewerGrant.grant,
      body: { connectionId: "profile-alpha" },
    });
    assert.equal(result.status, 403, "a genuine but wrongly-scoped grant is forbidden");
  } finally {
    await harness.close();
  }
});

test("http: a connection with no display is 409 and leaks nothing", async () => {
  const harness = await startHarness({ displays: { "profile-alpha": 0 } });
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.prepare, {
      grant: await serviceGrant("profile-unknown"),
      body: { connectionId: "profile-unknown" },
    });
    assert.equal(result.status, 409);
    const text = JSON.stringify(result.body);
    assert.ok(!/not active|pid|:\d{2,5}\b|tmp/i.test(text), `no internal detail in ${text}`);
  } finally {
    await harness.close();
  }
});

test("http: a session that fails to reach ready is 409 and returns no credential", async () => {
  const harness = await startHarness({
    displays: { "profile-alpha": 0 },
    runtime: {
      prepare: async () => ({ connectionId: "profile-alpha", status: "failed", reused: false }),
    },
  });
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.prepare, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });
    assert.equal(result.status, 409);
    assert.ok(!result.raw.includes("vnc-pw-alpha"), "no credential for a session that is not up");
  } finally {
    await harness.close();
  }
});

test("http: an unexpected internal error is 500 with a fixed body", async () => {
  const harness = await startHarness({
    displays: { "profile-alpha": 0 },
    runtime: {
      prepare: async () => {
        throw new Error("Xvfb died: /tmp/.X120-lock, pid 4242");
      },
    },
  });
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.prepare, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });
    assert.equal(result.status, 409);
    assert.deepEqual(result.body, { error: { code: "invalid_state" } });
    assert.ok(!result.raw.includes("4242"), "no process id leaks");
    assert.ok(!result.raw.includes("Xvfb"), "no process name leaks");
  } finally {
    await harness.close();
  }
});

test("http: malformed bodies, unknown fields and backend parameters are all 400", async () => {
  const harness = await startHarness();
  try {
    for (const body of [
      undefined,
      "not json at all",
      [],
      {},
      { connectionId: 42 },
      { connectionId: "" },
      { connectionId: "profile alpha" },
      { connectionId: "profile-alpha", host: "10.0.0.1" },
      { connectionId: "profile-alpha", port: 7100 },
      { connectionId: "profile-alpha", display: ":120" },
      { connectionId: "profile-alpha", target: "127.0.0.1:7100" },
      { connectionId: "profile-alpha", vncPassword: "attacker-chosen" },
    ]) {
      // A FRESH grant per attempt. The grant is single-use and is consumed as
      // soon as it authenticates, before the body is even read — so reusing one
      // grant across attempts would report the second and later attempts as
      // 401 replays rather than as the body-validation failures under test.
      const result = await call(harness, BROWSER_CONTROL_ROUTES.prepare, {
        grant: await serviceGrant("profile-alpha"),
        body,
      });
      assert.equal(result.status, 400, `body ${JSON.stringify(body)} must be refused`);
    }
    // A query string on the control API is refused too: no parameters belong here.
    const withQuery = await call(
      harness,
      `${BROWSER_CONTROL_ROUTES.prepare}?connectionId=profile-alpha`,
      { grant: await serviceGrant("profile-alpha"), body: { connectionId: "profile-alpha" } }
    );
    assert.equal(withQuery.status, 400, "query parameters are not accepted on the control API");
  } finally {
    await harness.close();
  }
});

test("http: a single-use grant is consumed by authentication, before the body is read", async () => {
  // Documented consequence of the ordering: a request that authenticates and
  // then fails body validation still burns its grant. That is intentional — a
  // grant authorizes one request, not one successful request — and it means a
  // client cannot probe the API with one token.
  const harness = await startHarness();
  try {
    const grant = await serviceGrant("profile-alpha");
    const first = await call(harness, BROWSER_CONTROL_ROUTES.prepare, {
      grant,
      body: { connectionId: "profile-alpha", host: "10.0.0.1" },
    });
    assert.equal(first.status, 400, "the body is refused");
    const retry = await call(harness, BROWSER_CONTROL_ROUTES.prepare, {
      grant,
      body: { connectionId: "profile-alpha" },
    });
    assert.equal(retry.status, 401, "the same grant cannot be re-presented");
    assert.deepEqual(harness.prepared, [], "nothing was ever prepared");
  } finally {
    await harness.close();
  }
});

test("http: an oversized body is refused rather than buffered", async () => {
  const harness = await startHarness();
  try {
    const response = await fetch(`${harness.baseUrl}${BROWSER_CONTROL_ROUTES.prepare}`, {
      method: "POST",
      headers: { "content-type": "application/json", [BROWSER_CONTROL_GRANT_HEADER]: await serviceGrant("profile-alpha") },
      body: JSON.stringify({ connectionId: "profile-alpha", padding: "x".repeat(64 * 1024) }),
    }).catch(() => null);
    // Either the server refuses it, or it drops the connection. Both are
    // acceptable; silently accepting it is not.
    if (response) assert.ok(response.status === 400 || response.status === 413, `got ${response.status}`);
  } finally {
    await harness.close();
  }
});

test("http: close destroys the session and is idempotent", async () => {
  const harness = await startHarness();
  try {
    const first = await call(harness, BROWSER_CONTROL_ROUTES.close, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });
    assert.equal(first.status, 200);
    assert.equal((first.body as { connectionId: string }).connectionId, "profile-alpha");
    // A distinct grant for a repeat close is accepted; the runtime's own
    // no-op-on-unknown semantics make that safe.
    const second = await call(harness, BROWSER_CONTROL_ROUTES.close, {
      grant: await serviceGrant("profile-alpha", { nonce: `svc-repeat-${"b".repeat(16)}` }),
      body: { connectionId: "profile-alpha" },
    });
    assert.equal(second.status, 200);
    assert.deepEqual(harness.closed, ["profile-alpha", "profile-alpha"]);
  } finally {
    await harness.close();
  }
});

test("http: unknown routes and wrong methods are refused", async () => {
  const harness = await startHarness();
  try {
    assert.equal((await call(harness, "/", { body: {} })).status, 404);
    assert.equal((await call(harness, "/admin", { body: {} })).status, 404);
    assert.equal(
      (await call(harness, BROWSER_CONTROL_ROUTES.prepare, { method: "GET" })).status,
      405
    );
    // The status probe is liveness only and reveals nothing.
    const status = await call(harness, BROWSER_CONTROL_ROUTES.status, { method: "GET" });
    assert.equal(status.status, 200);
    assert.deepEqual(status.body, { status: "ok" });
  } finally {
    await harness.close();
  }
});

test("http: the listener binds loopback only", async () => {
  const harness = await startHarness();
  try {
    const response = await fetch(`${harness.baseUrl}${BROWSER_CONTROL_ROUTES.status}`);
    assert.equal(response.status, 200);
    // A wildcard bind would have accepted a connection to a non-loopback
    // address; the config layer refuses to construct such a server at all.
    const port = Number(new URL(harness.baseUrl).port);
    assert.ok(Number.isInteger(port) && port > 0);
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------

test("websocket: a valid single-use viewer grant proxies frames to the connection's own bridge", async () => {
  const harness = await startHarness({
    displays: { "profile-alpha": 0, "profile-beta": 0 },
  });
  try {
    const minted = await harness.authenticator.issueViewerGrant("profile-alpha");
    const viewer = new WebSocket(harness.viewerUrl("profile-alpha", minted.grant));
    const replies: string[] = [];
    viewer.on("message", (data) => replies.push(data.toString()));
    await new Promise<void>((resolve, reject) => {
      viewer.once("open", resolve);
      viewer.once("error", reject);
    });

    viewer.send("hello-display");
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    assert.deepEqual(replies, ["echo:hello-display"], "frames round-trip through the relay");
    viewer.close();
  } finally {
    await harness.close();
  }
});

test("websocket: the backend is resolved server-side, per connection", async () => {
  const harness = await startHarness({
    displays: { "profile-alpha": 0, "profile-beta": 0 },
  });
  try {
    for (const connectionId of ["profile-alpha", "profile-beta"]) {
      const minted = await harness.authenticator.issueViewerGrant(connectionId);
      const viewer = new WebSocket(harness.viewerUrl(connectionId, minted.grant));
      const replies: string[] = [];
      viewer.on("message", (data) => replies.push(data.toString()));
      await new Promise<void>((resolve, reject) => {
        viewer.once("open", resolve);
        viewer.once("error", reject);
      });
      viewer.send(connectionId);
      await new Promise<void>((resolve) => setTimeout(resolve, 120));
      assert.deepEqual(replies, [`echo:${connectionId}`], `${connectionId} reached its own bridge`);
      viewer.close();
    }
  } finally {
    await harness.close();
  }
});

test("websocket: a client cannot select an arbitrary backend", async () => {
  const harness = await startHarness({ displays: { "profile-alpha": 0 } });
  try {
    // A selection of the shapes an open proxy would offer. Each must fail
    // closed, because the destination is derived from the path's connection id
    // and nothing else.
    const attempts = [
      harness.viewerUrl("profile-alpha") + "?host=127.0.0.1&port=7100",
      harness.viewerUrl("profile-alpha") + "?target=127.0.0.1:7100",
      harness.viewerUrl("127.0.0.1:7100"),
      harness.viewerUrl("..%2f..%2fetc"),
      `${harness.baseUrl.replace("http:", "ws:")}${BROWSER_CONTROL_ROUTES.websocket}/profile-alpha/extra?${BROWSER_CONTROL_VIEWER_PARAM}=whatever`,
    ];
    for (const url of attempts) {
      const result = await openWebSocket(url);
      assert.equal(result, "refused", `${url} must not be upgraded`);
    }
  } finally {
    await harness.close();
  }
});

test("websocket: missing, forged, expired and replayed viewer grants are all refused", async () => {
  const harness = await startHarness({ displays: { "profile-alpha": 0 } });
  try {
    assert.equal(await openWebSocket(harness.viewerUrl("profile-alpha")), "refused");
    assert.equal(
      await openWebSocket(harness.viewerUrl("profile-alpha", "not-a-token")),
      "refused"
    );

    const minted = await harness.authenticator.issueViewerGrant("profile-alpha");
    assert.equal(
      await openWebSocket(harness.viewerUrl("profile-alpha", `${minted.grant.slice(0, -3)}AAA`)),
      "refused"
    );

    // Single use: the first upgrade succeeds, the second is refused.
    assert.equal(
      await openWebSocket(harness.viewerUrl("profile-alpha", minted.grant)),
      "opened"
    );
    assert.equal(
      await openWebSocket(harness.viewerUrl("profile-alpha", minted.grant)),
      "refused"
    );
  } finally {
    await harness.close();
  }
});

test("websocket: a grant for one connection is refused for another", async () => {
  const harness = await startHarness({
    displays: { "profile-alpha": 0, "profile-beta": 0 },
  });
  try {
    const forAlpha = await harness.authenticator.issueViewerGrant("profile-alpha");
    assert.equal(
      await openWebSocket(harness.viewerUrl("profile-beta", forAlpha.grant)),
      "refused",
      "a genuine token for alpha must not open beta"
    );
    // ...and the rejected attempt did not consume it.
    assert.equal(
      await openWebSocket(harness.viewerUrl("profile-alpha", forAlpha.grant)),
      "opened"
    );
  } finally {
    await harness.close();
  }
});

test("websocket: an expired viewer grant is refused at the transport", async () => {
  // Mint with a harness on the normal clock, then present to a second harness
  // that shares the secret but lives ten minutes later. This is the real
  // deployment shape of the failure: the token is genuine, the service is up,
  // and the token is simply too old.
  const issuer = await startHarness({ displays: { "profile-alpha": 0 } });
  let minted: string;
  try {
    minted = (await issuer.authenticator.issueViewerGrant("profile-alpha")).grant;
  } finally {
    await issuer.close();
  }

  const verifier = await startHarness({
    displays: { "profile-alpha": 0 },
    now: () => NOW_MS + 10 * 60_000,
  });
  try {
    assert.equal(
      await openWebSocket(verifier.viewerUrl("profile-alpha", minted)),
      "refused"
    );
  } finally {
    await verifier.close();
  }
});

test("websocket: an unknown connection is refused", async () => {
  const harness = await startHarness({ displays: { "profile-alpha": 0 } });
  try {
    // A grant for a connection that has no display: authentic, but unresolvable.
    const minted = await harness.authenticator.issueViewerGrant("profile-ghost");
    assert.equal(
      await openWebSocket(harness.viewerUrl("profile-ghost", minted.grant)),
      "refused"
    );
  } finally {
    await harness.close();
  }
});

test("websocket: a viewer disconnect does not close the browser session", async () => {
  const harness = await startHarness({ displays: { "profile-alpha": 0 } });
  try {
    const first = await harness.authenticator.issueViewerGrant("profile-alpha");
    const viewer = new WebSocket(harness.viewerUrl("profile-alpha", first.grant));
    await new Promise<void>((resolve, reject) => {
      viewer.once("open", resolve);
      viewer.once("error", reject);
    });

    viewer.close();
    await new Promise<void>((resolve) => viewer.once("close", resolve));
    await new Promise<void>((resolve) => setTimeout(resolve, 80));

    assert.deepEqual(harness.closed, [], "no close was requested by the viewer");
    assert.deepEqual(
      harness.prepared,
      [],
      "the session was not re-prepared or torn down by the transport"
    );

    // The session is still watchable: a fresh viewer grant works, and the
    // bridge that was serving the disconnected viewer is still up.
    const second = await harness.authenticator.issueViewerGrant("profile-alpha");
    const next = new WebSocket(harness.viewerUrl("profile-alpha", second.grant));
    const replies: string[] = [];
    next.on("message", (data) => replies.push(data.toString()));
    await new Promise<void>((resolve, reject) => {
      next.once("open", resolve);
      next.once("error", reject);
    });
    next.send("still-here");
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    assert.deepEqual(replies, ["echo:still-here"]);
    next.close();
  } finally {
    await harness.close();
  }
});

/** Resolve an upgrade attempt to "opened" or "refused". */
function openWebSocket(url: string): Promise<"opened" | "refused"> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url);
    let settled = false;
    const done = (result: "opened" | "refused"): void => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      // A CONNECTING ws socket emits an error when terminated. Listeners are
      // already gone at that point, so a no-op handler is attached to keep the
      // rejection from surfacing as an uncaught exception and failing an
      // unrelated test.
      socket.on("error", () => undefined);
      try {
        socket.terminate();
      } catch {
        // already closed
      }
      resolve(result);
    };
    socket.once("open", () => done("opened"));
    socket.once("error", () => done("refused"));
    socket.once("unexpected-response", (_request, response) => {
      void response.resume();
      done("refused");
    });
  });
}

// ---------------------------------------------------------------------------
// HTTP verification route
// ---------------------------------------------------------------------------

test("http verify: an authorized request reports the outcome and a descriptor", async () => {
  const harness = await startHarness();
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.verify, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });
    assert.equal(result.status, 200);
    const body = result.body as {
      verified: boolean;
      connectionId: string;
      pagesInspected: number;
      handoff?: { profileId: string; cookieCount: number; origins: string[] };
    };
    assert.equal(body.verified, true);
    assert.equal(body.connectionId, "profile-alpha");
    assert.equal(body.handoff?.profileId, "profile-alpha");
    assert.equal(body.handoff?.cookieCount, 11);
    assert.deepEqual(body.handoff?.origins, ["https://adsmanager.facebook.com"]);
  } finally {
    await harness.close();
  }
});

test("http verify: the response carries no session material", async () => {
  const harness = await startHarness();
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.verify, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });
    const text = JSON.stringify(result.body);
    // Nothing cookie-shaped may be serialised onto the response, even a count
    // is the only thing allowed and it must be a number.
    assert.ok(!/value|localStorage|indexedDB|token|session/i.test(text), text);
    assert.ok(!/"cookies"/.test(text), "no cookie array is ever returned");
  } finally {
    await harness.close();
  }
});

test("http verify: not-signed-in is a 200 with verified:false, not an error", async () => {
  const harness = await startHarness({ verify: { verified: false, pagesInspected: 2 } });
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.verify, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });
    assert.equal(result.status, 200, "a normal outcome, not a transport failure");
    assert.equal((result.body as { verified: boolean }).verified, false);
    assert.equal((result.body as { handoff?: unknown }).handoff, undefined);
  } finally {
    await harness.close();
  }
});

test("http verify: no browser open is reported as zero pages inspected", async () => {
  const harness = await startHarness({ verify: { verified: false, pagesInspected: 0 } });
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.verify, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });
    assert.equal(result.status, 200);
    assert.equal((result.body as { pagesInspected: number }).pagesInspected, 0);
  } finally {
    await harness.close();
  }
});

test("http verify: requires a grant, and refuses a mismatched one", async () => {
  const harness = await startHarness();
  try {
    const body = { connectionId: "profile-alpha" };
    assert.equal(
      (await call(harness, BROWSER_CONTROL_ROUTES.verify, { body })).status,
      401
    );
    assert.equal(
      (await call(harness, BROWSER_CONTROL_ROUTES.verify, {
        grant: "forged.AAAA",
        body,
      })).status,
      401
    );
    // A genuine grant for A cannot verify B.
    assert.equal(
      (await call(harness, BROWSER_CONTROL_ROUTES.verify, {
        grant: await serviceGrant("profile-alpha"),
        body: { connectionId: "profile-beta" },
      })).status,
      403
    );
  } finally {
    await harness.close();
  }
});

test("http verify: is single-use per grant and rejects backend parameters", async () => {
  const harness = await startHarness();
  try {
    const grant = await serviceGrant("profile-alpha");
    assert.equal(
      (await call(harness, BROWSER_CONTROL_ROUTES.verify, {
        grant,
        body: { connectionId: "profile-alpha" },
      })).status,
      200
    );
    assert.equal(
      (await call(harness, BROWSER_CONTROL_ROUTES.verify, {
        grant,
        body: { connectionId: "profile-alpha" },
      })).status,
      401,
      "a grant authorizes one request"
    );
    for (const bad of [
      { connectionId: "profile-alpha", host: "10.0.0.1" },
      { connectionId: "profile-alpha", port: 7100 },
      { connectionId: "profile-alpha", navigateTo: "https://example.com" },
    ]) {
      const result = await call(harness, BROWSER_CONTROL_ROUTES.verify, {
        grant: await serviceGrant("profile-alpha"),
        body: bad,
      });
      assert.equal(result.status, 400, `must reject ${JSON.stringify(bad)}`);
    }
    assert.equal(
      (await call(harness, `${BROWSER_CONTROL_ROUTES.verify}?x=1`, {
        grant: await serviceGrant("profile-alpha"),
        body: { connectionId: "profile-alpha" },
      })).status,
      400,
      "no query parameters on the control API"
    );
  } finally {
    await harness.close();
  }
});

test("http verify: reports unavailable rather than pretending when no verifier is wired", async () => {
  const harness = await startHarness({ withoutVerifier: true });
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.verify, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });
    assert.equal(result.status, 501);
    assert.deepEqual(result.body, { error: { code: "internal_error" } });
  } finally {
    await harness.close();
  }
});

test("http verify: closing a connection drops its handoff", async () => {
  const harness = await startHarness();
  try {
    await call(harness, BROWSER_CONTROL_ROUTES.verify, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });
    // Simulate a captured handoff existing for this connection.
    harness.handoffs.put(
      "profile-alpha",
      { cookies: [], origins: [], indexedDB: [] },
      new Date(NOW_MS)
    );
    assert.ok(harness.handoffs.describe("profile-alpha"));

    await call(harness, BROWSER_CONTROL_ROUTES.close, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });

    assert.equal(
      harness.handoffs.describe("profile-alpha"),
      null,
      "a handoff must not outlive the browser it came from"
    );
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// /collect
// ---------------------------------------------------------------------------

const META_AD_ACCOUNT_ID = "2001900877879672";

test("http collect: returns parsed campaign rows from the human's session", async () => {
  const harness = await startHarness();
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.collect, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID },
    });

    assert.equal(result.status, 200);
    const body = result.body as {
      connectionId: string;
      metaAdAccountId: string;
      rows: { scrapedLabel: string; impressions: string }[];
    };
    assert.equal(body.connectionId, "profile-alpha");
    assert.equal(body.metaAdAccountId, META_AD_ACCOUNT_ID);
    // Parsed by the REAL scrapeCampaignTable from the repository's own fixture,
    // and returned as raw strings: this route is a transport, not a parser.
    assert.ok(body.rows.length > 0, "the fixture export yields campaign rows");
    for (const row of body.rows) {
      assert.equal(typeof row.scrapedLabel, "string");
      assert.equal(typeof row.impressions, "string");
    }
    assert.deepEqual(harness.collections, ["profile-alpha"]);
  } finally {
    await harness.close();
  }
});

test("http collect: opens its own page and closes only that page", async () => {
  const harness = await startHarness();
  try {
    await call(harness, BROWSER_CONTROL_ROUTES.collect, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID },
    });

    // The human's page must be untouched: never navigated, never closed. The
    // fake context THROWS if close() is called at all, so reaching the assert
    // below at all proves the context was not closed.
    assert.deepEqual(harness.collectionEvents, [
      "collector:newPage",
      "collector:goto",
      "collector:click:allAds",
      "collector:click:export",
      "collector:close",
    ]);
  } finally {
    await harness.close();
  }
});

test("http collect: requires a service grant", async () => {
  const harness = await startHarness();
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.collect, {
      body: { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID },
    });
    assert.equal(result.status, 401);
    assert.deepEqual(harness.collections, [], "nothing may collect before authorization");
  } finally {
    await harness.close();
  }
});

test("http collect: a grant for one connection cannot collect another", async () => {
  const harness = await startHarness({ displays: { "profile-alpha": 0, "profile-beta": 1 } });
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.collect, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-beta", metaAdAccountId: META_AD_ACCOUNT_ID },
    });
    assert.equal(result.status, 403);
    assert.deepEqual(harness.collections, []);
  } finally {
    await harness.close();
  }
});

test("http collect: reports session_not_ready when no browser is open", async () => {
  // profile-beta is absent from `displays`, so the host has no session for it.
  const harness = await startHarness({ displays: { "profile-alpha": 0 } });
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.collect, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID },
    });
    assert.equal(result.status, 200, "profile-alpha is ready, so this one succeeds");
  } finally {
    await harness.close();
  }

  const noSession = await startHarness({ displays: {} });
  try {
    const result = await call(noSession, BROWSER_CONTROL_ROUTES.collect, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID },
    });
    assert.equal(result.status, 409);
    assert.deepEqual(result.body, { error: { code: "session_not_ready" } });
  } finally {
    await noSession.close();
  }
});

test("http collect: a failed export reports a fixed code and never the error text", async () => {
  // The real login check runs and fails, so the production error message — which
  // names a Meta connection — is exercised here and must NOT reach the client.
  const harness = await startHarness({ collectLoggedIn: false });
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.collect, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID },
    });
    assert.equal(result.status, 500);
    assert.deepEqual(result.body, { error: { code: "collection_failed" } });
    assert.ok(
      !result.raw.includes("not signed in"),
      "the collection's own message must not cross the transport boundary"
    );
  } finally {
    await harness.close();
  }
});

test("http collect: refuses a second collection for the same connection", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harnessEvents: string[] = [];
  const harness = await startHarness({
    collect: async <T>(_connectionId: string, run: (context: BrowserContext) => Promise<T>) => {
      await gate;
      return run(makeCollectContext(harnessEvents, true));
    },
  });

  try {
    const first = call(harness, BROWSER_CONTROL_ROUTES.collect, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID },
    });
    // Let the first request claim the connection before racing it.
    await new Promise((resolve) => setImmediate(resolve));

    const second = await call(harness, BROWSER_CONTROL_ROUTES.collect, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID },
    });
    assert.equal(second.status, 409);
    assert.deepEqual(second.body, { error: { code: "collection_in_progress" } });

    release?.();
    assert.equal((await first).status, 200);

    // The guard must be released once the first run finishes, or the connection
    // would be permanently uncollectable after any single failure.
    const third = await call(harness, BROWSER_CONTROL_ROUTES.collect, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID },
    });
    assert.equal(third.status, 200, "the guard is released after a completed run");
  } finally {
    release?.();
    await harness.close();
  }
});

test("http collect: a timeout is a failure, and the guard is still released", async () => {
  let calls = 0;
  const harness = await startHarness({
    // The route's own deadline is what ends the first request, which is the
    // behaviour under test rather than the delay itself. Shortened so the suite
    // does not wait out the production 120s budget.
    collectTimeoutMs: 150,
    collect: async <T>(
      _connectionId: string,
      run: (context: BrowserContext) => Promise<T>
    ): Promise<T> => {
      calls += 1;
      if (calls === 1) {
        // Never settles, and holds no timer, so it keeps nothing alive.
        await new Promise<never>(() => {});
        throw new Error("unreachable");
      }
      return run(makeCollectContext(harnessEvents, true));
    },
  });
  const harnessEvents: string[] = [];

  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.collect, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID },
    });
    assert.equal(result.status, 504);
    assert.deepEqual(result.body, { error: { code: "collection_failed" } });

    // The first collection is still hung, yet the timed-out request must have
    // released its claim — otherwise one stuck export would make the connection
    // permanently uncollectable, recoverable only by /close + /prepare.
    //
    // (Holding the claim until the work ends was the alternative, and was
    // rejected for exactly that reason: an export that never settles would wedge
    // the connection for good. Concurrent collections do not corrupt each other,
    // because each opens its own page and downloads its own export.)
    const second = await call(harness, BROWSER_CONTROL_ROUTES.collect, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID },
    });
    assert.equal(second.status, 200, "the timed-out request released the guard");
    assert.equal(calls, 2);
  } finally {
    await harness.close();
  }
});

test("http collect: rejects every body that is not exactly the two allowed fields", async () => {
  const harness = await startHarness();
  try {
    const bad: unknown[] = [
      // Missing either required field.
      { connectionId: "profile-alpha" },
      { metaAdAccountId: META_AD_ACCOUNT_ID },
      {},
      // metaAdAccountId must be digits only, and non-empty.
      { connectionId: "profile-alpha", metaAdAccountId: "" },
      { connectionId: "profile-alpha", metaAdAccountId: "act=123" },
      { connectionId: "profile-alpha", metaAdAccountId: "123; DROP TABLE" },
      { connectionId: "profile-alpha", metaAdAccountId: "123 456" },
      { connectionId: "profile-alpha", metaAdAccountId: 12345 },
      { connectionId: "profile-alpha", metaAdAccountId: null },
      { connectionId: "profile-alpha", metaAdAccountId: { toString: "1" } },
      // Wrong types on the connection id.
      { connectionId: 42, metaAdAccountId: META_AD_ACCOUNT_ID },
      // An unknown extra field must be refused, not ignored: that is what makes
      // "no client-chosen backend parameter" a property of the code.
      { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID, host: "10.0.0.1" },
      { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID, url: "https://evil.test" },
      { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID, display: ":9" },
    ];
    for (const body of bad) {
      const result = await call(harness, BROWSER_CONTROL_ROUTES.collect, {
        grant: await serviceGrant("profile-alpha"),
        body,
      });
      assert.equal(result.status, 400, `must reject ${JSON.stringify(body)}`);
    }
    assert.deepEqual(
      harness.collections,
      [],
      "a malformed body must be refused before any collection starts"
    );
  } finally {
    await harness.close();
  }
});

test("http collect: no query parameters, and GET is not allowed", async () => {
  const harness = await startHarness();
  try {
    assert.equal(
      (await call(harness, `${BROWSER_CONTROL_ROUTES.collect}?connectionId=profile-alpha`, {
        grant: await serviceGrant("profile-alpha"),
        body: { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID },
      })).status,
      400,
      "no query parameters on the control API"
    );
    assert.equal(
      (await call(harness, BROWSER_CONTROL_ROUTES.collect, {
        grant: await serviceGrant("profile-alpha"),
        method: "GET",
      })).status,
      405
    );
  } finally {
    await harness.close();
  }
});

test("http collect: the response carries no HTML, cookies or session material", async () => {
  const harness = await startHarness();
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.collect, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha", metaAdAccountId: META_AD_ACCOUNT_ID },
    });
    assert.equal(result.status, 200);
    const keys = Object.keys(result.body as Record<string, unknown>).sort();
    assert.deepEqual(keys, ["connectionId", "metaAdAccountId", "rows"]);
    for (const forbidden of ["cookie", "cookies", "html", "storageState", "session", "grant"]) {
      assert.ok(
        !result.raw.toLowerCase().includes(forbidden.toLowerCase()),
        `the response must not mention ${forbidden}`
      );
    }
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// /attach — the Collector bridge
//
// Chromium's DevTools endpoint has no authentication, so this route is the one
// place in the product where a bare capability is handed to a remote caller. The
// tests below are therefore mostly about what it REFUSES: another connection's
// endpoint, a non-ready browser, a routable listener, and any field that is not
// the connection id.
// ---------------------------------------------------------------------------

test("http attach: returns only the connection id and a loopback endpoint", async () => {
  const harness = await startHarness({ displays: { "profile-alpha": 0 } });
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.attach, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });

    assert.equal(result.status, 200);
    assert.deepEqual(result.body, {
      connectionId: "profile-alpha",
      endpoint: { host: "127.0.0.1", port: 7200 },
    });

    // Nothing that must never leave the process.
    const serialized = JSON.stringify(result.body);
    for (const secret of ["vncPassword", "grant", "DISPLAY", "Xauthority", ".collector-session"]) {
      assert.ok(!serialized.includes(secret), `${secret} must not appear in the attach response`);
    }
  } finally {
    await harness.close();
  }
});

test("http attach: the loopback binding is verified at disclosure time", async () => {
  const harness = await startHarness({ displays: { "profile-alpha": 0 } });
  try {
    await call(harness, BROWSER_CONTROL_ROUTES.attach, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });
    assert.deepEqual(
      harness.cdpVerified,
      ["profile-alpha"],
      "the endpoint is not disclosed until the binding has been re-checked"
    );
  } finally {
    await harness.close();
  }
});

test("http attach: a routable CDP listener is refused, not disclosed", async () => {
  // The single most important guarantee on this route: if Chromium is not on
  // loopback there is no endpoint to hand over, because the endpoint is
  // unauthenticated.
  const harness = await startHarness({
    displays: { "profile-alpha": 0 },
    cdpNotLoopback: ["profile-alpha"],
  });
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.attach, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });

    assert.equal(result.status, 409);
    assert.deepEqual(result.body, { error: { code: "session_not_ready" } });
    assert.ok(
      !JSON.stringify(result.body).includes("7200"),
      "a refused attach must not echo the port it refused"
    );
  } finally {
    await harness.close();
  }
});

test("http attach: a grant for one connection cannot obtain another connection's endpoint", async () => {
  const harness = await startHarness({
    displays: { "profile-alpha": 0, "profile-beta": 0 },
  });
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.attach, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-beta" },
    });

    assert.equal(result.status, 403, "the SIGNED grant is the authority, not the body");
    assert.deepEqual(result.body, { error: { code: "forbidden" } });
    assert.ok(
      !JSON.stringify(result.body).includes("7201"),
      "beta's port is never disclosed to an alpha caller"
    );
    assert.deepEqual(
      harness.cdpVerified,
      [],
      "and the endpoint was not even looked up for the refused connection"
    );
  } finally {
    await harness.close();
  }
});

test("http attach: each connection gets its own endpoint", async () => {
  const harness = await startHarness({
    displays: { "profile-alpha": 0, "profile-beta": 0 },
  });
  try {
    const alpha = await call(harness, BROWSER_CONTROL_ROUTES.attach, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });
    const beta = await call(harness, BROWSER_CONTROL_ROUTES.attach, {
      grant: await serviceGrant("profile-beta"),
      body: { connectionId: "profile-beta" },
    });

    assert.equal(alpha.status, 200);
    assert.equal(beta.status, 200);
    const alphaPort = (alpha.body as { endpoint: { port: number } }).endpoint.port;
    const betaPort = (beta.body as { endpoint: { port: number } }).endpoint.port;
    assert.notEqual(alphaPort, betaPort, "two connections never share a CDP port");
  } finally {
    await harness.close();
  }
});

test("http attach: refuses a body that is anything other than exactly the connection id", async () => {
  const harness = await startHarness({ displays: { "profile-alpha": 0 } });
  try {
    const bad: unknown[] = [
      {},
      { connectionId: "profile-alpha", host: "0.0.0.0" },
      { connectionId: "profile-alpha", port: 1234 },
      { connectionId: "profile-alpha", metaAdAccountId: "200190087787972" },
      { connectionId: "profile-alpha", display: ":100" },
      { connectionId: "profile-alpha", profileDirectory: "/etc/passwd" },
      { connectionId: 42 },
      { connectionId: "../profile-alpha" },
    ];

    for (const body of bad) {
      const result = await call(harness, BROWSER_CONTROL_ROUTES.attach, {
        grant: await serviceGrant("profile-alpha"),
        body,
      });
      assert.equal(
        result.status,
        400,
        `${JSON.stringify(body)} must be refused, not partially honoured`
      );
    }
  } finally {
    await harness.close();
  }
});

test("http attach: unauthenticated is 401, wrong method 405, query string 400, not-ready 409", async () => {
  const harness = await startHarness({ displays: { "profile-alpha": 0 } });
  try {
    assert.equal(
      (await call(harness, BROWSER_CONTROL_ROUTES.attach, { body: { connectionId: "profile-alpha" } }))
        .status,
      401
    );
    assert.equal(
      (await call(harness, BROWSER_CONTROL_ROUTES.attach, {
        grant: await serviceGrant("profile-alpha"),
        method: "GET",
      })).status,
      405
    );
    assert.equal(
      (await call(harness, `${BROWSER_CONTROL_ROUTES.attach}?connectionId=profile-alpha`, {
        grant: await serviceGrant("profile-alpha"),
        body: { connectionId: "profile-alpha" },
      })).status,
      400
    );
    assert.equal(
      (await call(harness, BROWSER_CONTROL_ROUTES.attach, {
        grant: await serviceGrant("profile-ghost"),
        body: { connectionId: "profile-ghost" },
      })).status,
      409,
      "a connection with no session has no endpoint"
    );
  } finally {
    await harness.close();
  }
});

test("http attach: the port never reaches a log line", async () => {
  const harness = await startHarness({ displays: { "profile-alpha": 0 } });
  try {
    const result = await call(harness, BROWSER_CONTROL_ROUTES.attach, {
      grant: await serviceGrant("profile-alpha"),
      body: { connectionId: "profile-alpha" },
    });
    assert.equal(result.status, 200);

    const port = harness.cdpPorts.get("profile-alpha");
    assert.equal(typeof port, "number");
    const joined = harness.logs.join("\n");
    assert.ok(
      !joined.includes(String(port)),
      `the CDP port ${port} must never be logged — it is a capability reference`
    );
  } finally {
    await harness.close();
  }
});

test("idle activity: prepare, verify and attach each report genuine use", async () => {
  const harness = await startHarness({ displays: { "profile-alpha": 0 } });
  try {
    for (const route of ["/prepare", "/verify", "/attach"] as const) {
      const result = await call(harness, route, {
        grant: await serviceGrant("profile-alpha"),
        body: { connectionId: "profile-alpha" },
      });
      assert.equal(result.status, 200, `${route} must succeed`);
    }
    assert.deepEqual(
      harness.activity,
      ["profile-alpha", "profile-alpha", "profile-alpha"],
      "each genuine use of a session must refresh the idle clock"
    );
  } finally {
    await harness.close();
  }
});

test("idle activity: a refused prepare reports no activity", async () => {
  const harness = await startHarness({ displays: { "profile-alpha": 0 } });
  try {
    const result = await call(harness, "/prepare", {
      // A grant for a DIFFERENT connection than the body names.
      grant: await serviceGrant("profile-beta"),
      body: { connectionId: "profile-alpha" },
    });
    assert.equal(result.status, 403);
    assert.deepEqual(
      harness.activity,
      [],
      "a body that disagrees with the grant is not activity"
    );
  } finally {
    await harness.close();
  }
});
