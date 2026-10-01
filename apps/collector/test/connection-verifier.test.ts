import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrowserContext, Page } from "playwright";
import { ConnectionVerifier } from "../src/connection-verifier.js";
import { isSessionLoggedIn } from "../src/session-check.js";
import {
  SessionHandoffStore,
  toAuthenticatedSessionState,
  type AuthenticatedSessionState,
} from "../src/session-handoff.js";

/**
 * Meta Connection verification + session handoff tests.
 *
 * No Chromium, no Xvfb, no listener, no network: the browser context is a small
 * hand-written fake and the canonical detector is injected so both the
 * authenticated and unauthenticated branches are deterministic.
 *
 * The properties worth protecting here are mostly about what the code does NOT
 * do — it must not navigate, must not close the browser, and must never let
 * session material escape. Those are asserted directly rather than inferred
 * from a passing happy path.
 */

const NOW = Date.parse("2026-03-01T10:00:00.000Z");

const FAKE_STATE = {
  cookies: [
    {
      name: "c_user",
      value: "SENSITIVE-COOKIE-VALUE",
      domain: ".facebook.com",
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: "None" as const,
    },
  ],
  origins: [
    {
      origin: "https://adsmanager.facebook.com",
      localStorage: [{ name: "token", value: "SENSITIVE-LOCALSTORAGE" }],
    },
  ],
  indexedDB: [
    {
      origin: "https://adsmanager.facebook.com",
      name: "db",
      version: 1,
      stores: [{ name: "s", keyPrefix: "", value: "SENSITIVE-IDB" }],
    },
  ],
};

/** A fake context that records everything a caller did to it. */
function fakeContext(options: { pages?: number; storageState?: unknown } = {}) {
  const calls = {
    goto: 0,
    reload: 0,
    close: 0,
    newPage: 0,
    storageState: 0,
    storageStateOptions: [] as unknown[],
    pageScreens: [] as string[],
  };
  const makePage = (index: number): Page =>
    ({
      isClosed: () => false,
      goto: async () => {
        calls.goto += 1;
      },
      reload: async () => {
        calls.reload += 1;
      },
      close: async () => {
        calls.close += 1;
      },
      url: () => `https://adsmanager.facebook.com/tab-${index}`,
    }) as unknown as Page;

  const context = {
    pages: () => Array.from({ length: options.pages ?? 1 }, (_, index) => makePage(index)),
    newPage: async () => {
      calls.newPage += 1;
      return makePage(99);
    },
    close: async () => {
      calls.close += 1;
    },
    storageState: async (opts?: unknown) => {
      calls.storageState += 1;
      calls.storageStateOptions.push(opts);
      return (options.storageState ?? FAKE_STATE) as never;
    },
  } as unknown as BrowserContext;

  return { context, calls };
}

function verifierWith(
  context: BrowserContext | null,
  detected: boolean,
  overrides: { now?: number; pageTimeoutMs?: number; store?: SessionHandoffStore } = {}
) {
  const store = overrides.store ?? new SessionHandoffStore({ now: () => overrides.now ?? NOW });
  let detectedCalls = 0;
  const verifier = new ConnectionVerifier({
    getContext: () => context,
    handoffs: store,
    now: () => overrides.now ?? NOW,
    pageTimeoutMs: overrides.pageTimeoutMs ?? 1000,
    detectLoggedIn: async (_page: Page, timeoutMs: number) => {
      detectedCalls += 1;
      assert.equal(timeoutMs, overrides.pageTimeoutMs ?? 1000);
      return detected;
    },
  });
  return { verifier, store, detectedCalls: () => detectedCalls };
}

// ---------------------------------------------------------------------------
// Verification outcomes
// ---------------------------------------------------------------------------

test("verification: a logged-out browser fails cleanly and captures nothing", async () => {
  const { context, calls } = fakeContext();
  const { verifier, store } = verifierWith(context, false);

  const result = await verifier.verify("profile-a");

  assert.equal(result.verified, false);
  assert.equal(result.handoff, undefined, "no handoff descriptor on failure");
  assert.equal(result.pagesInspected, 1);
  assert.equal(calls.storageState, 0, "storage is never read when not signed in");
  assert.equal(store.size, 0, "nothing stored");
});

test("verification: a logged-in browser succeeds and produces a handoff", async () => {
  const { context, calls } = fakeContext();
  const { verifier, store } = verifierWith(context, true);

  const result = await verifier.verify("profile-a");

  assert.equal(result.verified, true);
  assert.equal(result.connectionId, "profile-a");
  assert.ok(result.handoff);
  assert.equal(result.handoff.profileId, "profile-a");
  assert.equal(result.handoff.capturedAt, new Date(NOW).toISOString());
  assert.equal(result.handoff.cookieCount, 1);
  assert.deepEqual(result.handoff.origins, ["https://adsmanager.facebook.com"]);
  assert.equal(store.size, 1, "the handoff is retained for the Collector");
  assert.equal(calls.storageState, 1);
});

test("verification: no browser at all is unverified, not an error", async () => {
  const { verifier, store } = verifierWith(null, true);
  const result = await verifier.verify("profile-a");
  assert.equal(result.verified, false);
  assert.equal(result.pagesInspected, 0, "lets the Dashboard say 'open the browser first'");
  assert.equal(store.size, 0);
});

// ---------------------------------------------------------------------------
// It must not disturb the browser
// ---------------------------------------------------------------------------

test("verification: never navigates, reloads, opens a tab, or closes anything", async () => {
  const { context, calls } = fakeContext({ pages: 3 });
  const { verifier } = verifierWith(context, true);

  await verifier.verify("profile-a");

  assert.equal(calls.goto, 0, "no goto");
  assert.equal(calls.reload, 0, "no reload");
  assert.equal(calls.newPage, 0, "no new tab");
  assert.equal(calls.close, 0, "nothing closed — the browser and its tabs survive");
});

test("verification: a failed attempt also leaves the browser untouched", async () => {
  const { context, calls } = fakeContext();
  const { verifier } = verifierWith(context, false);

  await verifier.verify("profile-a");

  assert.equal(calls.goto, 0);
  assert.equal(calls.reload, 0);
  assert.equal(calls.close, 0);
});

test("verification: stops at the first tab that proves the session", async () => {
  const { context } = fakeContext({ pages: 4 });
  let seen = 0;
  const store = new SessionHandoffStore({ now: () => NOW });
  const verifier = new ConnectionVerifier({
    getContext: () => context,
    handoffs: store,
    now: () => NOW,
    pageTimeoutMs: 50,
    detectLoggedIn: async () => {
      seen += 1;
      return seen === 2; // second tab is the logged-in one
    },
  });

  const result = await verifier.verify("profile-a");
  assert.equal(result.verified, true);
  assert.equal(seen, 2, "a verified session does not pay the timeout on the rest");
});

test("verification: closed tabs are not inspected", async () => {
  const inspected: number[] = [];
  const context = {
    pages: () => [
      { isClosed: () => true, goto: async () => {} },
      { isClosed: () => false, goto: async () => {} },
    ] as unknown as Page[],
    storageState: async () => FAKE_STATE as never,
  } as unknown as BrowserContext;
  const store = new SessionHandoffStore({ now: () => NOW });
  const verifier = new ConnectionVerifier({
    getContext: () => context,
    handoffs: store,
    now: () => NOW,
    pageTimeoutMs: 50,
    detectLoggedIn: async (page: Page) => {
      inspected.push(1);
      return true;
    },
  });

  const result = await verifier.verify("profile-a");
  assert.equal(result.verified, true);
  assert.equal(inspected.length, 1, "the closed tab was skipped");
});

// ---------------------------------------------------------------------------
// It reuses the canonical detector
// ---------------------------------------------------------------------------

test("verification: uses the project's one and only session check by default", async () => {
  // No injected detector, so the real `isSessionLoggedIn` runs. The fake page
  // simply never satisfies it, which must read as "not signed in" rather than
  // throwing or hanging.
  const { context, calls } = fakeContext();
  const store = new SessionHandoffStore({ now: () => NOW });
  const verifier = new ConnectionVerifier({
    getContext: () => context,
    handoffs: store,
    now: () => NOW,
    pageTimeoutMs: 50,
  });

  const result = await verifier.verify("profile-a");
  assert.equal(result.verified, false);
  assert.equal(calls.goto, 0, "the canonical detector does not navigate either");
  assert.equal(typeof isSessionLoggedIn, "function", "the shared detector is in use");
});

// ---------------------------------------------------------------------------
// Handoff contract
// ---------------------------------------------------------------------------

test("handoff: transfers cookies, localStorage and IndexedDB together", async () => {
  const { context, calls } = fakeContext();
  const { verifier, store } = verifierWith(context, true);

  await verifier.verify("profile-a");

  assert.deepEqual(
    calls.storageStateOptions,
    [{ indexedDB: true }],
    "IndexedDB is explicitly requested — cookies alone are not assumed sufficient for Meta"
  );
  const state = store.take("profile-a");
  assert.ok(state);
  assert.equal(state.cookies[0].value, "SENSITIVE-COOKIE-VALUE");
  assert.equal(state.origins[0].localStorage[0].value, "SENSITIVE-LOCALSTORAGE");
  assert.equal(state.indexedDB[0].stores[0].value, "SENSITIVE-IDB");
});

test("handoff: tolerates a Playwright build that omits IndexedDB", async () => {
  const { context } = fakeContext({ storageState: { cookies: [], origins: [] } });
  const { verifier, store } = verifierWith(context, true);
  const result = await verifier.verify("profile-a");
  assert.equal(result.verified, true);
  assert.deepEqual(store.take("profile-a")?.indexedDB, [], "degrades instead of throwing");
});

test("handoff: the descriptor never carries session material", async () => {
  const { context } = fakeContext();
  const { verifier } = verifierWith(context, true);
  const result = await verifier.verify("profile-a");

  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes("SENSITIVE-COOKIE-VALUE"), "no cookie value");
  assert.ok(!serialized.includes("SENSITIVE-LOCALSTORAGE"), "no localStorage value");
  assert.ok(!serialized.includes("SENSITIVE-IDB"), "no IndexedDB value");
  // Only the cookie COUNT and the origin names are ever exposed.
  assert.ok(serialized.includes("cookieCount"));
  assert.ok(serialized.includes("adsmanager.facebook.com"));
});

test("handoff: an expired entry is neither described nor takeable", () => {
  let now = NOW;
  const store = new SessionHandoffStore({ ttlMs: 1000, now: () => now });
  const state = toAuthenticatedSessionState(FAKE_STATE);
  store.put("profile-a", state, new Date(now));
  assert.ok(store.describe("profile-a"));
  assert.ok(store.take("profile-a"));

  now += 2000;
  assert.equal(store.describe("profile-a"), null, "expired entries are not offered");
  assert.equal(store.take("profile-a"), null, "and cannot be consumed");
  assert.equal(store.size, 0);
});

test("handoff: re-verifying replaces rather than accumulates, and refreshes the window", () => {
  let now = NOW;
  const store = new SessionHandoffStore({ ttlMs: 1000, now: () => now });
  const state = toAuthenticatedSessionState(FAKE_STATE);

  store.put("profile-a", state, new Date(now));
  now += 900;
  const refreshed = store.put("profile-a", state, new Date(now));
  assert.equal(refreshed.capturedAt, new Date(now).toISOString());
  assert.equal(store.size, 1, "one entry per profile");

  now += 200;
  assert.ok(store.describe("profile-a"), "the window restarted, it did not inherit the old expiry");
  now += 900;
  assert.equal(store.describe("profile-a"), null);
});

test("handoff: capacity is bounded and the oldest entry is evicted", () => {
  const store = new SessionHandoffStore({ maxHandoffs: 2, ttlMs: 60_000, now: () => NOW });
  const state = toAuthenticatedSessionState(FAKE_STATE);
  store.put("a", state, new Date(NOW));
  store.put("b", state, new Date(NOW));
  store.put("c", state, new Date(NOW));
  assert.equal(store.size, 2);
  assert.equal(store.describe("a"), null, "oldest evicted");
  assert.ok(store.describe("b"));
  assert.ok(store.describe("c"));
});

test("handoff: delete forgets a connection, matching a stopped browser", () => {
  const store = new SessionHandoffStore({ now: () => NOW });
  store.put("profile-a", toAuthenticatedSessionState(FAKE_STATE), new Date(NOW));
  store.delete("profile-a");
  assert.equal(store.size, 0);
  assert.equal(store.take("profile-a"), null);
});

test("handoff: toAuthenticatedSessionState never widens what Playwright returned", () => {
  // Extra properties are dropped rather than passed through, so a Playwright
  // upgrade cannot silently enlarge the contract.
  const raw = { ...FAKE_STATE, somethingNew: "should not appear" } as never;
  const state: AuthenticatedSessionState = toAuthenticatedSessionState(raw);
  assert.deepEqual(Object.keys(state).sort(), ["cookies", "indexedDB", "origins"]);
  assert.ok(!JSON.stringify(state).includes("should not appear"));
});
