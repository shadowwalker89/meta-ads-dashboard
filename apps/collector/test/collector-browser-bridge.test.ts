/**
 * The PRODUCTION collection path: borrow the human's authenticated browser from
 * Browser Control, collect on ONE page of it, detach.
 *
 * What is real here and what is not, deliberately:
 *
 *   REAL  — `PlaywrightCollector`, the per-connection guard, `collectAdAccountOnContext`,
 *           the real `scrapeCampaignTable` and the real export fixture, the real
 *           `MetricsParser`, and the real Browser Control client (transport,
 *           grant, identity mapping, loopback validation) driven against a fake HTTP
 *           transport.
 *   FAKE  — the `fetch` to Browser Control (returns a real /attach payload) and
 *           `connectOverCDP` (returns a fake browser with a fake context/page).
 *
 * That split is deliberate: the CDP lifecycle itself is validated separately
 * against a REAL headed Chromium (opt-in `cdp-smoke.test.ts`), while this suite
 * proves the Collector's side — that it borrows, collects, cleans up its own page,
 * detaches exactly once, and never closes the borrowed context or launches a
 * browser of its own.
 *
 * No Chromium, no Xvfb, no service, no database, no Meta.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, Page } from "playwright";
import {
  PlaywrightCollector,
  CollectionAlreadyInProgressError,
  browserControlSource,
  type CollectorBrowserSource,
} from "../src/playwright-collector.js";
import { BrowserSessionManager } from "../src/browser-session-manager.js";
import {
  BrowserControlCollectClient,
  BrowserControlAttachError,
} from "../src/browser-control-collect-client.js";
import type { AdAccount, MetaConnection, MetaConnectionRepository } from "@repo/shared";

const FIXTURE_CSV = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "meta-campaign-export.csv"
);
const SECRET = "test-only-browser-control-signing-secret-value";
const NOW_MS = Date.UTC(2026, 9, 6, 12, 0, 0);
const BASE_URL = "http://127.0.0.1:7443";

const CONNECTION_A = "c20669ba-cd72-4fd5-beb2-e93a7ecc66c8";
const PROFILE_A = "2518d448-41b0-4030-876e-0669ed4b0da7";
const CONNECTION_B = "496bf5c3-98df-4fa3-8e3b-cb713f01be7a";
const PROFILE_B = "90b4ed01-536b-439d-ba9e-3c8e9de9b0c0";

function adAccount(connectionId: string | null, overrides: Partial<AdAccount> = {}): AdAccount {
  return {
    id: "ad-account-1",
    clientId: "client-1",
    name: "Test account",
    status: "connected",
    source: "playwright",
    metaAdAccountId: "200190087787972",
    metaConnectionId: connectionId,
    ...overrides,
  } as AdAccount;
}

function metaConnection(id: string, profileId: string): MetaConnection {
  return {
    id,
    name: "Connection",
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

/**
 * The fake borrowed browser.
 *
 * `newContext()` and `context.close()` THROW — reaching either fails the test, which
 * is how "the Collector never ends the human's session" is enforced by
 * construction rather than by assertion alone.
 */
function fakeBrowser(
  options: { holdPage?: Promise<void>; exportPresent?: boolean; failGoto?: boolean } = {}
) {
  const calls: string[] = [];
  let released = false;

  const page = {
    // Mirrors real Playwright: honours the signal it is given, so an abort
    // during navigation rejects here instead of being silently ignored.
    goto: async (url: string, opts?: { signal?: AbortSignal }) => {
      calls.push("page:goto");
      if (options.failGoto) throw new Error("net::ERR_NAVIGATION_FAILED");
      if (opts?.signal?.aborted) throw new Error("aborted");
      if (options.holdPage) {
        await Promise.race([
          options.holdPage,
          new Promise((_r, reject) =>
            opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            })
          ),
        ]);
      }
      if (opts?.signal?.aborted) throw new Error("aborted");
    },
    getByText: (text: string) => ({
      first: () => ({ waitFor: async () => void text }),
    }),
    getByRole: () => ({
      first: () => ({ click: async () => void 0 }),
    }),
    // `exportPresent: false` models Meta's Quick-export control being absent,
    // which the real scraper treats as a FAILURE rather than an empty result.
    locator: () => ({
      count: async () => (options.exportPresent === false ? 0 : 1),
      first: () => ({ click: async () => void 0 }),
    }),
    waitForTimeout: async () => {},
    waitForEvent: async () => ({ path: async () => FIXTURE_CSV }),
    close: async () => {
      calls.push("page:close");
    },
  } as unknown as Page;

  const context = {
    newPage: async () => {
      calls.push("context:newPage");
      return page;
    },
    pages: () => [{} as Page],
    close: async () => {
      calls.push("context:close");
      throw new Error("closing the borrowed context would end the human's Meta session");
    },
  } as unknown as BrowserContext;

  const browser = {
    contexts: () => [context],
    newPage: () => {
      calls.push("browser:newPage");
      throw new Error("browser.newPage() must never be used on a borrowed browser");
    },
    newContext: () => {
      calls.push("browser:newContext");
      throw new Error("browser.newContext() would create an unauthenticated context");
    },
    close: async () => {
      calls.push("browser:close");
      released = true;
    },
  } as unknown as Browser;

  return {
    calls,
    browser,
    isReleased: () => released,
    contextPages: context.pages(),
  };
}

interface HarnessOptions {
  connections?: Record<string, MetaConnection>;
  /** Per-connection fake browsers. */
  browsers?: Record<string, ReturnType<typeof fakeBrowser>>;
  /** Make the transport fail for these connections. */
  attachFailsFor?: string[];
  holdPage?: Promise<void>;
  detachFails?: boolean;
}

function harness(options: HarnessOptions = {}) {
  const connections =
    options.connections ?? {
      [CONNECTION_A]: metaConnection(CONNECTION_A, PROFILE_A),
      [CONNECTION_B]: metaConnection(CONNECTION_B, PROFILE_B),
    };
  const browsers = options.browsers ?? {};
  const requests: { connectionId: unknown; url: string; hasGrant: boolean }[] = [];

  const repo = {
    async findById(id: string) {
      return connections[id] ?? null;
    },
  } as unknown as MetaConnectionRepository;

  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { connectionId: string };
    const headers = (init?.headers ?? {}) as Record<string, string>;
    requests.push({
      connectionId: body.connectionId,
      url: String(_input),
      hasGrant: typeof headers["x-browser-control-grant"] === "string",
    });

    if (options.attachFailsFor?.includes(body.connectionId)) {
      return new Response("", { status: 409 });
    }

    const port = body.connectionId === PROFILE_A ? 7200 : 7201;
    return new Response(
      JSON.stringify({ connectionId: body.connectionId, endpoint: { host: "127.0.0.1", port } }),
      { status: 200 }
    );
  };

  const connected: string[] = [];
  const client = new BrowserControlCollectClient({
    metaConnectionRepository: repo,
    secret: SECRET,
    baseUrl: BASE_URL,
    fetch: fetchImpl,
    connect: async (endpointUrl) => {
      connected.push(endpointUrl);
      // One fake browser per distinct endpoint, so a second collection of the same
      // connection reuses the same borrow target (as the real browser would).
      const port = endpointUrl.split(":").pop();
      const key = port === "7200" ? PROFILE_A : PROFILE_B;
      browsers[key] = browsers[key] ?? fakeBrowser({ holdPage: options.holdPage });
      if (options.detachFails) {
        return {
          ...browsers[key].browser,
          close: async () => {
            throw new Error("transport closed unexpectedly");
          },
        } as unknown as Browser;
      }
      return browsers[key].browser;
    },
    now: () => NOW_MS,
    nonce: () => "n".repeat(24),
  });

  // The legacy session manager is still required by the constructor but MUST NOT
  // be reached when a browserSource is supplied. These spies fail the test if hit.
  let legacyLaunched = 0;
  const sessionManager = {
    getCollectorContext: async () => {
      legacyLaunched += 1;
      throw new Error("the legacy Collector browser must not be used when Browser Control is configured");
    },
    shutdown: async () => undefined,
  } as unknown as BrowserSessionManager;

  const source: CollectorBrowserSource = browserControlSource(client);
  const collector = new PlaywrightCollector({
    sessionManager,
    browserSource: source,
  });

  return { collector, client, requests, connected, browsers, legacy: () => legacyLaunched };
}

// ---------------------------------------------------------------------------
// The production path, end to end
// ---------------------------------------------------------------------------

test("bridge: MetaConnection -> profileId -> /attach -> borrow one page -> detach", async () => {
  const h = harness();
  const fb = h.browsers[PROFILE_A] ?? undefined;

  const rows = await h.collector.collect(adAccount(CONNECTION_A));

  // The human's browser was reached via its PROFILE id, never the row id.
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].connectionId, PROFILE_A, "grant subject/body is the profileId");
  assert.ok(!JSON.stringify(h.requests[0]).includes(CONNECTION_A), "the row id never goes over the wire");
  assert.equal(h.requests[0].url, `${BASE_URL}/attach`);
  assert.ok(h.requests[0].hasGrant, "the request is grant-authenticated");
  assert.deepEqual(h.connected, [`http://127.0.0.1:7200`], "attached to that connection's own port");

  // The collection really ran: real scraper over the real fixture.
  assert.equal(rows.length, 1);
  assert.equal(rows[0].scrapedLabel, "Iraq Lead Campaign");
  assert.equal(
    rows[0].metaCampaignId,
    "987654321012345",
    "the Meta campaign id survives the whole path"
  );

  // Lifecycle.
  const browser = h.browsers[PROFILE_A]!;
  assert.deepEqual(
    browser.calls.filter((c) => c === "context:newPage").length,
    1,
    "exactly one Collector-owned page"
  );
  assert.equal(
    browser.calls.filter((c) => c === "page:close").length,
    1,
    "and exactly that page was closed"
  );
  assert.equal(
    browser.calls.filter((c) => c === "browser:close").length,
    1,
    "detached exactly once"
  );
  assert.ok(!browser.calls.includes("browser:newContext"), "never newContext()");
  assert.ok(!browser.calls.includes("context:close"), "NEVER closes the borrowed context");
  assert.ok(!browser.calls.includes("browser:newPage"), "never browser.newPage()");
  assert.equal(h.legacy(), 0, "no Collector-owned browser was launched");
  assert.ok(browser.isReleased(), "the CDP client was detached");
  assert.deepEqual(h.collector.activeConnectionIds, [], "and the connection is unlocked");
  void fb;
});

test("bridge: the borrowed context survives the collection and the detach", async () => {
  const h = harness();
  await h.collector.collect(adAccount(CONNECTION_A));
  const browser = h.browsers[PROFILE_A]!;
  // One page we opened and closed; the human's own pages were never listed.
  assert.deepEqual(browser.contextPages.length, 1);
  assert.ok(!browser.calls.includes("context:close"));
});

test("bridge: an attach failure is a collection failure, not an empty success", async () => {
  const h = harness({ attachFailsFor: [PROFILE_A] });

  await assert.rejects(h.collector.collect(adAccount(CONNECTION_A)), (error: unknown) => {
    assert.ok(error instanceof BrowserControlAttachError);
    assert.equal(error.reason, "invalid_state", "409 -> no open browser for this connection");
    assert.equal(error.retryable, false, "a human must open the browser; retrying will not help");
    return true;
  });

  assert.equal(h.legacy(), 0, "no fallback to a second browser");
  assert.deepEqual(h.collector.activeConnectionIds, [], "the connection is not left locked");
});

test("bridge: an ad account with no Meta connection still fails loudly", async () => {
  const h = harness();
  await assert.rejects(
    h.collector.collect(adAccount(null)),
    /not linked to a Meta connection/
  );
  assert.equal(h.requests.length, 0, "no attach was attempted");
});

// ---------------------------------------------------------------------------
// Concurrency: one authenticated browser, one collection
// ---------------------------------------------------------------------------

test("concurrency: one connection cannot run two collections at once", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  const h = harness({ holdPage: held });

  const first = h.collector.collect(adAccount(CONNECTION_A));
  // Wait until the first collection is genuinely inside the browser.
  await new Promise((r) => setTimeout(r, 50));

  await assert.rejects(h.collector.collect(adAccount(CONNECTION_A)), (error: unknown) => {
    assert.ok(error instanceof CollectionAlreadyInProgressError);
    assert.equal(error.metaConnectionId, CONNECTION_A);
    return true;
  });

  assert.deepEqual(
    h.collector.activeConnectionIds,
    [CONNECTION_A],
    "the first collection still holds the connection"
  );

  release();
  const rows = await first;
  assert.equal(rows.length, 1, "the first collection completed normally");
  assert.deepEqual(h.collector.activeConnectionIds, []);
});

test("concurrency: different connections run independently and in parallel", async () => {
  const h = harness();

  const [a, b] = await Promise.all([
    h.collector.collect(adAccount(CONNECTION_A)),
    h.collector.collect(adAccount(CONNECTION_B)),
  ]);

  assert.equal(a.length, 1);
  assert.equal(b.length, 1);
  // Each reached its OWN browser, on its own port.
  assert.deepEqual(
    h.connected.sort(),
    ["http://127.0.0.1:7200", "http://127.0.0.1:7201"],
    "no global serialisation: both ran, each on its own connection's endpoint"
  );
  const browserA = h.browsers[PROFILE_A]!;
  const browserB = h.browsers[PROFILE_B]!;
  assert.equal(browserA.calls.filter((c) => c === "browser:close").length, 1);
  assert.equal(browserB.calls.filter((c) => c === "browser:close").length, 1);
});

test("concurrency: an export failure releases the lock", async () => {
  // Meta's Quick-export control is absent, so the scraper throws. This is the
  // P0 hardening: it must surface as a failure, never as a silent empty success.
  const fb = fakeBrowser({ exportPresent: false });
  const h = harness({ browsers: { [PROFILE_A]: fb } });

  await assert.rejects(
    h.collector.collect(adAccount(CONNECTION_A)),
    /export_control_unavailable/
  );

  assert.deepEqual(
    h.collector.activeConnectionIds,
    [],
    "a failed export must not leave the connection permanently locked"
  );
  assert.equal(fb.calls.filter((c) => c === "browser:close").length, 1, "and still detached");
  assert.ok(!fb.calls.includes("context:close"));
});

test("concurrency: an abort releases the lock and never closes the context", async () => {
  // Park the collection inside navigation so the abort provably lands mid-flight.
  let unblock!: () => void;
  const held = new Promise<void>((r) => {
    unblock = r;
  });
  const fb = fakeBrowser({ holdPage: held });
  const h = harness({ browsers: { [PROFILE_A]: fb } });
  const controller = new AbortController();

  const collecting = h.collector.collect(adAccount(CONNECTION_A), {
    signal: controller.signal,
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(
    h.collector.activeConnectionIds,
    [CONNECTION_A],
    "the collection really is in flight and holding the connection"
  );

  controller.abort();
  unblock();

  await assert.rejects(collecting, /aborted/);

  assert.deepEqual(h.collector.activeConnectionIds, [], "lock released on abort");
  assert.equal(
    fb.calls.filter((c) => c === "browser:close").length,
    1,
    "the CDP client detached on the abort path"
  );
  assert.ok(!fb.calls.includes("context:close"), "the borrowed context is untouched");
});

test("concurrency: a detach failure does not leave the connection locked", async () => {
  const h = harness({ detachFails: true });

  // The collection itself SUCCEEDS; only the detach fails.
  const rows = await h.collector.collect(adAccount(CONNECTION_A));
  assert.equal(rows.length, 1, "a detach failure must not fail a successful collection");

  assert.deepEqual(
    h.collector.activeConnectionIds,
    [],
    "and must not strand the connection as permanently locked"
  );
});

test("concurrency: an already-aborted signal never opens a page", async () => {
  const fb = fakeBrowser();
  const h = harness({ browsers: { [PROFILE_A]: fb } });
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    h.collector.collect(adAccount(CONNECTION_A), { signal: controller.signal })
  );

  assert.ok(
    !fb.calls.includes("context:newPage"),
    "no browser work is started for work nobody is waiting for"
  );
  assert.deepEqual(h.collector.activeConnectionIds, []);
});

// ---------------------------------------------------------------------------
// Connection isolation
// ---------------------------------------------------------------------------

test("isolation: connection A can never be handed connection B's browser", async () => {
  const h = harness();

  await h.collector.collect(adAccount(CONNECTION_A));
  await h.collector.collect(adAccount(CONNECTION_B));

  // Each request named only its own profile.
  assert.deepEqual(
    h.requests.map((r) => r.connectionId),
    [PROFILE_A, PROFILE_B]
  );
  // Each reached only its own endpoint.
  assert.deepEqual(h.connected, ["http://127.0.0.1:7200", "http://127.0.0.1:7201"]);

  // And each ran on a distinct browser object.
  assert.notEqual(h.browsers[PROFILE_A], h.browsers[PROFILE_B]);
  assert.equal(h.browsers[PROFILE_B]!.calls.filter((c) => c === "context:newPage").length, 1);
});

test("isolation: an unknown Meta connection never reaches the transport", async () => {
  const h = harness();
  await assert.rejects(
    h.collector.collect(adAccount("00000000-0000-0000-0000-000000000000")),
    (error: unknown) => {
      assert.ok(error instanceof BrowserControlAttachError);
      assert.equal(error.reason, "unknown_connection");
      return true;
    }
  );
  assert.equal(h.requests.length, 0, "no grant minted, nothing sent");
  assert.deepEqual(h.collector.activeConnectionIds, []);
});
