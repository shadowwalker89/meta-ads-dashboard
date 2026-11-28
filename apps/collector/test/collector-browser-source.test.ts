/**
 * Which browser does a Collector run use, and what happens when Browser Control
 * is not configured?
 *
 * The rule under test: **production must use Browser Control, and missing or
 * invalid configuration fails closed.** The legacy Collector-owned profile must
 * never be selected implicitly, because it is a DIFFERENT browser with a
 * DIFFERENT Meta login — silently switching to it would either fail inside Meta
 * with an error that names none of the real cause, or collect from a browser no
 * operator ever verified through the Meta Connections UI.
 *
 * No Chromium, no service, no network, no database, no Meta.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrowserContext, Page } from "playwright";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PlaywrightCollector,
  BrowserControlRequiredError,
  browserControlSource,
  resolveCollectorBrowserSource,
  CollectionAlreadyInProgressError,
  type CollectorBrowserSource,
} from "../src/playwright-collector.js";
import { BrowserSessionManager } from "../src/browser-session-manager.js";
import type { AdAccount, MetaConnection, MetaConnectionRepository } from "@repo/shared";

const SECRET = "test-only-browser-control-signing-secret-value";
const NOW_MS = Date.UTC(2026, 9, 6, 12, 0, 0);
const CONNECTION_A = "c20669ba-cd72-4fd5-beb2-e93a7ecc66c8";
const PROFILE_A = "2518d448-41b0-4030-876e-0669ed4b0da7";

const VALID_ENV = {
  NODE_ENV: "production",
  BROWSER_CONTROL_SECRET: SECRET,
  BROWSER_CONTROL_HOST: "127.0.0.1",
  BROWSER_CONTROL_PORT: "7443",
} as Record<string, string>;

function adAccount(connectionId: string | null): AdAccount {
  return {
    id: "ad-account-1",
    clientId: "client-1",
    name: "Test account",
    status: "connected",
    source: "playwright",
    metaAdAccountId: "200190087787972",
    metaConnectionId: connectionId,
  } as AdAccount;
}

function metaConnection(id: string, profileId: string): MetaConnection {
  return { id, profileId } as MetaConnection;
}

function repoWith(row: MetaConnection | null): MetaConnectionRepository {
  return {
    async findById(id: string) {
      return row && row.id === id ? row : null;
    },
  } as unknown as MetaConnectionRepository;
}

const noopFetch: typeof fetch = async () => new Response("", { status: 409 });

/**
 * A legacy session manager that RECORDS any attempt to launch a Collector-owned
 * browser. Nothing here should ever be called in production.
 */
function trackingLegacySessionManager() {
  const calls: string[] = [];
  const manager = {
    getCollectorContext: async (id: string) => {
      calls.push(`getCollectorContext:${id}`);
      throw new Error("legacy Collector browser must never be launched");
    },
    shutdown: async () => undefined,
  } as unknown as BrowserSessionManager;
  return { manager, calls };
}

const FIXTURE_CSV = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "meta-campaign-export.csv"
);

/**
 * A browser source that records borrows and hands out a context backed by a page
 * complete enough for the REAL collection path to run.
 *
 * This matters: the point of these tests is WHICH browser is reached, so the
 * collection has to actually proceed far enough to be observable. The page
 * satisfies the real `isSessionLoggedIn` and the real `scrapeCampaignTable`
 * against the real export fixture.
 */
function recordingSource(
  attached: string[],
  options: { holdPage?: Promise<void> } = {}
): CollectorBrowserSource {
  const context = {
    newPage: async () => {
      const page = {
        goto: async (_url: string, opts?: { signal?: AbortSignal }) => {
          if (opts?.signal?.aborted) throw new Error("aborted");
          if (options.holdPage) await options.holdPage;
        },
        getByText: (text: string) => ({
          first: () => ({ waitFor: async () => void text }),
        }),
        getByRole: () => ({ first: () => ({ click: async () => void 0 }) }),
        locator: () => ({ count: async () => 1, first: () => ({ click: async () => void 0 }) }),
        waitForTimeout: async () => {},
        waitForEvent: async () => ({ path: async () => FIXTURE_CSV }),
        close: async () => {},
      } as unknown as Page;
      return page;
    },
    pages: () => [],
    close: async () => {
      throw new Error("borrowed context must never be closed");
    },
  } as unknown as BrowserContext;

  return {
    async borrow(metaConnectionId: string) {
      attached.push(metaConnectionId);
      return { context, release: async () => {} };
    },
  };
}

// ---------------------------------------------------------------------------
// PRODUCTION: Browser Control configured -> Browser Control source
// ---------------------------------------------------------------------------

test("production: a complete Browser Control configuration selects Browser Control", () => {
  const resolved = resolveCollectorBrowserSource({
    metaConnectionRepository: repoWith(metaConnection(CONNECTION_A, PROFILE_A)),
    fetch: noopFetch,
    env: VALID_ENV,
  });

  assert.ok(resolved.browserSource, "a browser source was selected");
  assert.equal(
    resolved.allowLegacyBrowser,
    false,
    "and the legacy path is explicitly closed, not merely unused"
  );
});

test("production: a configured run attaches via Browser Control and never touches the legacy manager", async () => {
  const legacy = trackingLegacySessionManager();
  const attachRequests: { url: string; connectionId: unknown; hasGrant: boolean }[] = [];

  const resolved = resolveCollectorBrowserSource({
    metaConnectionRepository: repoWith(metaConnection(CONNECTION_A, PROFILE_A)),
    fetch: (async (input, init) => {
      attachRequests.push({
        url: String(input),
        connectionId: (JSON.parse(String(init?.body ?? "{}")) as { connectionId: string })
          .connectionId,
        hasGrant: typeof (init?.headers as Record<string, string> | undefined)?.[
          "x-browser-control-grant"
        ] === "string",
      });
      // The endpoint is refused because no Chromium is listening in a unit test;
      // that is fine — the assertion is about WHICH browser was reached.
      return new Response("", { status: 409 });
    }) as typeof fetch,
    env: VALID_ENV,
  });

  const collector = new PlaywrightCollector({
    sessionManager: legacy.manager,
    browserSource: resolved.browserSource,
    allowLegacyBrowser: resolved.allowLegacyBrowser,
  });

  // The attach is refused; the collection therefore fails. That is the point:
  // it fails THROUGH Browser Control rather than by opening a second browser.
  await assert.rejects(collector.collect(adAccount(CONNECTION_A)));

  assert.equal(attachRequests.length, 1, "exactly one /attach was attempted");
  assert.equal(attachRequests[0].url, "http://127.0.0.1:7443/attach");
  assert.equal(
    attachRequests[0].connectionId,
    PROFILE_A,
    "the grant subject is the profileId, resolved from the Meta connection row"
  );
  assert.ok(attachRequests[0].hasGrant, "and it is grant-authenticated");
  assert.deepEqual(
    legacy.calls,
    [],
    "CRITICAL: the legacy Collector browser was never launched"
  );
  assert.deepEqual(collector.activeConnectionIds, [], "and the connection is unlocked");
});

// ---------------------------------------------------------------------------
// PRODUCTION: missing / incomplete -> FAIL CLOSED
// ---------------------------------------------------------------------------

const incompleteEnvs: { label: string; env: Record<string, string> }[] = [
  {
    label: "BROWSER_CONTROL_SECRET absent",
    env: { NODE_ENV: "production", BROWSER_CONTROL_HOST: "127.0.0.1", BROWSER_CONTROL_PORT: "7443" },
  },
  {
    label: "BROWSER_CONTROL_SECRET empty",
    env: { ...VALID_ENV, BROWSER_CONTROL_SECRET: "" },
  },
  {
    label: "BROWSER_CONTROL_SECRET too short",
    env: { ...VALID_ENV, BROWSER_CONTROL_SECRET: "too-short" },
  },
  {
    label: "BROWSER_CONTROL_HOST not loopback",
    env: { ...VALID_ENV, BROWSER_CONTROL_HOST: "10.0.0.5" },
  },
  {
    label: "BROWSER_CONTROL_PORT not a number",
    env: { ...VALID_ENV, BROWSER_CONTROL_PORT: "not-a-port" },
  },
  {
    label: "BROWSER_CONTROL_PORT out of range",
    env: { ...VALID_ENV, BROWSER_CONTROL_PORT: "70000" },
  },
];

for (const { label, env } of incompleteEnvs) {
  test(`production: ${label} fails closed`, () => {
    assert.throws(
      () =>
        resolveCollectorBrowserSource({
          metaConnectionRepository: repoWith(metaConnection(CONNECTION_A, PROFILE_A)),
          fetch: noopFetch,
          env,
        }),
      (error: unknown) => {
        assert.ok(
          error instanceof BrowserControlRequiredError,
          `expected a fail-closed configuration error, got ${String(error)}`
        );
        return true;
      },
      "production must refuse to run rather than fall back"
    );
  });
}

test("production: a fail-closed refusal never yields a browser source at all", () => {
  // The strongest form of "fail closed": the resolver does not return a value
  // whose missing source could be mistaken for permission to use the legacy path.
  let result: unknown;
  assert.throws(() => {
    result = resolveCollectorBrowserSource({
      metaConnectionRepository: repoWith(metaConnection(CONNECTION_A, PROFILE_A)),
      fetch: noopFetch,
      env: { NODE_ENV: "production" },
    });
  }, BrowserControlRequiredError);
  assert.equal(result, undefined, "nothing was produced");
});

// ---------------------------------------------------------------------------
// PRODUCTION: attach failure stays a real collection failure
// ---------------------------------------------------------------------------

test("production: an attach failure is a collection failure and never reaches the legacy browser", async () => {
  const legacy = trackingLegacySessionManager();
  const resolved = resolveCollectorBrowserSource({
    metaConnectionRepository: repoWith(metaConnection(CONNECTION_A, PROFILE_A)),
    // /attach refuses: no browser open for this connection.
    fetch: async () => new Response("", { status: 409 }),
    env: VALID_ENV,
  });

  const collector = new PlaywrightCollector({
    sessionManager: legacy.manager,
    browserSource: resolved.browserSource,
    allowLegacyBrowser: resolved.allowLegacyBrowser,
  });

  await assert.rejects(collector.collect(adAccount(CONNECTION_A)), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.notEqual(
      error.name,
      "BrowserControlRequiredError",
      "the cause is the attach, not missing configuration"
    );
    return true;
  });

  assert.deepEqual(
    legacy.calls,
    [],
    "CRITICAL: an attach failure must NOT fall back to a Collector-owned browser"
  );
  assert.deepEqual(collector.activeConnectionIds, [], "and the connection is unlocked");
});

// ---------------------------------------------------------------------------
// Off-production compatibility
// ---------------------------------------------------------------------------

test("development: an unconfigured run may still use the legacy browser, explicitly", () => {
  const resolved = resolveCollectorBrowserSource({
    metaConnectionRepository: repoWith(metaConnection(CONNECTION_A, PROFILE_A)),
    fetch: noopFetch,
    env: { NODE_ENV: "development" },
  });

  assert.equal(resolved.browserSource, undefined, "no Browser Control configured");
  assert.equal(
    resolved.allowLegacyBrowser,
    true,
    "development may opt in — and must do so explicitly, not by omission"
  );
});

test("development: a configured run still prefers Browser Control over legacy", () => {
  const resolved = resolveCollectorBrowserSource({
    metaConnectionRepository: repoWith(metaConnection(CONNECTION_A, PROFILE_A)),
    fetch: noopFetch,
    env: { NODE_ENV: "development", ...VALID_ENV },
  });

  assert.ok(resolved.browserSource, "Browser Control wins when it is available");
  assert.equal(resolved.allowLegacyBrowser, false);
});

test("development: the legacy path works when explicitly allowed", async () => {
  const legacy = trackingLegacySessionManager();
  const collector = new PlaywrightCollector({
    sessionManager: legacy.manager,
    allowLegacyBrowser: true,
  });

  await collector.collect(adAccount(CONNECTION_A)).catch(() => undefined);

  assert.deepEqual(
    legacy.calls,
    [`getCollectorContext:${CONNECTION_A}`],
    "the legacy browser was reached, because it was explicitly allowed"
  );
});

// ---------------------------------------------------------------------------
// The required source-level safety assertion
// ---------------------------------------------------------------------------

test("SAFETY: a Collector with no browser source cannot reach the legacy browser by default", async () => {
  // `allowLegacyBrowser` omitted. This is the default shape of the class, so this
  // is what any future caller that forgets to pass a source gets — and it must
  // fail rather than quietly launch a second browser.
  const legacy = trackingLegacySessionManager();
  const collector = new PlaywrightCollector({ sessionManager: legacy.manager });

  await assert.rejects(
    collector.collect(adAccount(CONNECTION_A)),
    (error: unknown) => {
      assert.ok(error instanceof BrowserControlRequiredError);
      assert.match(error.message, /Refusing to fall back/);
      return true;
    }
  );

  assert.deepEqual(
    legacy.calls,
    [],
    "getCollectorContext(...) was never called — the invariant this whole change exists for"
  );
});

test("SAFETY: the legacy browser is unreachable unless a caller asks for it", async () => {
  // Source-level, so the guarantee outlives any individual test double: the
  // only place `getCollectorContext` may be called is behind an explicit
  // `allowLegacyBrowser` check, and no production wiring sets it.
  const { readFile } = await import("node:fs/promises");
  const { dirname, resolve: resolvePath } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const here = dirname(fileURLToPath(import.meta.url));

  const collector = await readFile(
    resolvePath(here, "../src/playwright-collector.ts"),
    "utf8"
  );
  const entrypoint = await readFile(resolvePath(here, "../src/index.ts"), "utf8");

  // Exactly one call site for the legacy browser.
  const legacyCalls = collector.match(/getCollectorContext\(/g) ?? [];
  assert.equal(legacyCalls.length, 1, "the legacy browser has exactly one call site");

  // It must be guarded by the opt-in, on every path.
  const guardIndex = collector.indexOf("if (!this.deps.allowLegacyBrowser)");
  const callIndex = collector.indexOf("this.deps.sessionManager.getCollectorContext(");
  assert.ok(guardIndex > 0, "an explicit allowLegacyBrowser guard exists");
  assert.ok(
    guardIndex < callIndex,
    "and the guard comes BEFORE the legacy call, so no path reaches it unasked"
  );

  // Production wiring must never enable it: the entrypoint delegates the
  // decision to resolveCollectorBrowserSource and must not hardcode a true.
  assert.ok(
    !/allowLegacyBrowser:\s*true/.test(entrypoint),
    "the entrypoint must never pass allowLegacyBrowser: true"
  );
  assert.ok(
    entrypoint.includes("resolveCollectorBrowserSource"),
    "the entrypoint delegates the browser decision to the single policy"
  );

  // And there must be no remaining silent fallback: no `?? legacy` style default.
  assert.ok(
    !/browserSource\s*\?\?\s*legacy/.test(collector),
    "the legacy source must never be a default value"
  );
});

test("SAFETY: the connection guard is unaffected by the source choice", async () => {
  // Regression guard on the concurrency work: whichever browser is in use, one
  // connection still serialises.
  const attached: string[] = [];
  const legacy = trackingLegacySessionManager();

  let unblock!: () => void;
  const held = new Promise<void>((r) => {
    unblock = r;
  });

  const collector = new PlaywrightCollector({
    sessionManager: legacy.manager,
    browserSource: recordingSource(attached, { holdPage: held }),
    allowLegacyBrowser: true,
  });

  const first = collector.collect(adAccount(CONNECTION_A));
  await new Promise((r) => setTimeout(r, 20));

  await assert.rejects(
    collector.collect(adAccount(CONNECTION_A)),
    CollectionAlreadyInProgressError
  );

  unblock();
  await first.catch(() => undefined);
  assert.deepEqual(collector.activeConnectionIds, []);
  void NOW_MS;
});
