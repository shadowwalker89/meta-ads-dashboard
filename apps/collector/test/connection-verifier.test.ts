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
 * Meta Connection verification tests.
 *
 * No Chromium, no Xvfb, no listener, no network: the browser context is a small
 * hand-written fake and the canonical detector is injected so both the
 * authenticated and unauthenticated branches are deterministic.
 *
 * Verification is now an inspection only — it never captures session state — so
 * the properties worth protecting here are mostly about what the code does NOT
 * do: it must not navigate, must not close the browser, and must never read the
 * session's cookies/localStorage/IndexedDB out of the context or write anything
 * into the handoff store. Those are asserted directly, as zero call counts,
 * rather than inferred from a passing happy path. A test that merely caught a
 * throw from a hostile `storageState` would not be evidence of that, so the
 * fake counts invocations instead.
 *
 * The `SessionHandoffStore` and `toAuthenticatedSessionState` tests at the
 * bottom use synthetic data directly and are deliberately independent of the
 * verifier: the store is retained, so its own contract still needs coverage.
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
function fakeContext(options: { pages?: number; storageStateThrows?: boolean } = {}) {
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
    // Throwing is what a real Playwright call would do if capture were still
    // reachable; the invocation counter is the assertion that it is not.
    storageState: async (opts?: unknown) => {
      calls.storageState += 1;
      calls.storageStateOptions.push(opts);
      if (options.storageStateThrows) {
        throw new Error("storageState must never be called");
      }
      return FAKE_STATE as never;
    },
  } as unknown as BrowserContext;

  return { context, calls };
}

/**
 * A real `SessionHandoffStore` with an instance-local counter around `put`.
 *
 * Nothing global is patched, so these counters cannot leak into other tests or
 * into the store's own behaviour.
 */
function countedStore(inner: SessionHandoffStore = new SessionHandoffStore({ now: () => NOW })) {
  let puts = 0;
  const put = inner.put.bind(inner);
  const store = {
    put(profileId: string, state: AuthenticatedSessionState, capturedAt: Date) {
      puts += 1;
      return put(profileId, state, capturedAt);
    },
    take: (profileId: string) => inner.take(profileId),
    describe: (profileId: string) => inner.describe(profileId),
    delete: (profileId: string) => inner.delete(profileId),
    clear: () => inner.clear(),
    get size(): number {
      return inner.size;
    },
  } as unknown as SessionHandoffStore;
  return { store, putCalls: () => puts, inner };
}

function verifierWith(
  context: BrowserContext | null,
  detected: boolean,
  overrides: { now?: number; pageTimeoutMs?: number; store?: SessionHandoffStore } = {}
) {
  const counted = countedStore(
    overrides.store ?? new SessionHandoffStore({ now: () => overrides.now ?? NOW })
  );
  let detectedCalls = 0;
  const verifier = new ConnectionVerifier({
    getContext: () => context,
    handoffs: counted.store,
    now: () => overrides.now ?? NOW,
    pageTimeoutMs: overrides.pageTimeoutMs ?? 1000,
    detectLoggedIn: async (_page: Page, timeoutMs: number) => {
      detectedCalls += 1;
      assert.equal(timeoutMs, overrides.pageTimeoutMs ?? 1000);
      return detected;
    },
  });
  return { verifier, store: counted.inner, putCalls: counted.putCalls, detectedCalls: () => detectedCalls };
}

// ---------------------------------------------------------------------------
// Verification outcomes
// ---------------------------------------------------------------------------

test("verification: a logged-out browser fails cleanly and captures nothing", async () => {
  const { context, calls } = fakeContext();
  const { verifier, store, putCalls } = verifierWith(context, false);

  const result = await verifier.verify("profile-a");

  assert.equal(result.verified, false);
  assert.equal(result.handoff, undefined, "no handoff descriptor on failure");
  assert.equal(result.pagesInspected, 1);
  assert.equal(calls.storageState, 0, "storage is never read when not signed in");
  assert.equal(putCalls(), 0, "a failed attempt writes nothing");
  assert.equal(store.size, 0, "nothing stored");
});

test("verification: an authenticated session verifies without capturing anything", async () => {
  const { context, calls } = fakeContext({ pages: 3 });
  const { verifier, store, putCalls } = verifierWith(context, true);

  const result = await verifier.verify("profile-a");

  assert.equal(result.verified, true, "verification itself is unchanged");
  assert.equal(result.connectionId, "profile-a");
  assert.equal(result.pagesInspected, 3, "every open tab is still counted");
  assert.equal(result.handoff, undefined, "no handoff descriptor on success any more");
  assert.equal(calls.storageState, 0, "storageState is never read, success or failure");
  assert.deepEqual(calls.storageStateOptions, [], "not even IndexedDB capture is requested");
  assert.equal(putCalls(), 0, "the handoff store is never written");
  assert.equal(store.size, 0, "an initially empty store stays empty");
});

test("verification: a context whose storageState throws still verifies", async () => {
  const { context, calls } = fakeContext({ storageStateThrows: true });
  const { verifier, store, putCalls } = verifierWith(context, true);

  const result = await verifier.verify("profile-a");

  assert.equal(result.verified, true, "capture is not on the success path at all");
  assert.equal(result.pagesInspected, 1);
  assert.equal(result.handoff, undefined);
  assert.equal(
    calls.storageState,
    0,
    "zero invocations — surviving a throw is not the proof, the counter is"
  );
  assert.equal(putCalls(), 0);
  assert.equal(store.size, 0);
});

test("verification: the result never carries session material", async () => {
  const { context } = fakeContext();
  const { verifier } = verifierWith(context, true);

  const result = await verifier.verify("profile-a");

  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes("SENSITIVE-COOKIE-VALUE"), "no cookie value");
  assert.ok(!serialized.includes("SENSITIVE-LOCALSTORAGE"), "no localStorage value");
  assert.ok(!serialized.includes("SENSITIVE-IDB"), "no IndexedDB value");
  // Nor any of the descriptor's shape, which only ever existed because of capture.
  assert.ok(!serialized.includes("cookieCount"));
  assert.ok(!serialized.includes("adsmanager.facebook.com"));
});

test("verification: no browser at all is unverified, not an error", async () => {
  const { verifier, store, putCalls } = verifierWith(null, true);
  const result = await verifier.verify("profile-a");
  assert.equal(result.verified, false);
  assert.equal(result.pagesInspected, 0, "lets the Dashboard say 'open the browser first'");
  assert.equal(result.handoff, undefined);
  assert.equal(putCalls(), 0, "no browser means no capture attempt and no store write");
  assert.equal(store.size, 0);
});

// ---------------------------------------------------------------------------
// It must not disturb the browser
// ---------------------------------------------------------------------------

test("verification: never navigates, reloads, opens a tab, or closes anything", async () => {
  const { context, calls } = fakeContext({ pages: 3 });
  const { verifier, putCalls } = verifierWith(context, true);

  await verifier.verify("profile-a");

  assert.equal(calls.goto, 0, "no goto");
  assert.equal(calls.reload, 0, "no reload");
  assert.equal(calls.newPage, 0, "no new tab");
  assert.equal(calls.close, 0, "nothing closed — the browser and its tabs survive");
  assert.equal(calls.storageState, 0, "and the session is never read out of it");
  assert.equal(putCalls(), 0);
});

test("verification: a failed attempt also leaves the browser untouched", async () => {
  const { context, calls } = fakeContext();
  const { verifier, putCalls } = verifierWith(context, false);

  await verifier.verify("profile-a");

  assert.equal(calls.goto, 0);
  assert.equal(calls.reload, 0);
  assert.equal(calls.close, 0);
  assert.equal(calls.newPage, 0);
  assert.equal(calls.storageState, 0);
  assert.equal(putCalls(), 0);
});

test("verification: stops at the first tab that proves the session", async () => {
  const { context } = fakeContext({ pages: 4 });
  let seen = 0;
  const counted = countedStore(new SessionHandoffStore({ now: () => NOW }));
  const verifier = new ConnectionVerifier({
    getContext: () => context,
    handoffs: counted.store,
    now: () => NOW,
    pageTimeoutMs: 50,
    detectLoggedIn: async () => {
      seen += 1;
      return seen === 2; // second tab is the logged-in one
    },
  });

  const result = await verifier.verify("profile-a");
  assert.equal(result.verified, true);
  assert.equal(result.pagesInspected, 4);
  assert.equal(result.handoff, undefined);
  assert.equal(seen, 2, "a verified session does not pay the timeout on the rest");
  assert.equal(counted.putCalls(), 0);
  assert.equal(counted.inner.size, 0);
});

test("verification: closed tabs are not inspected", async () => {
  const inspected: number[] = [];
  const context = {
    pages: () => [
      { isClosed: () => true, goto: async () => {} },
      { isClosed: () => false, goto: async () => {} },
    ] as unknown as Page[],
    storageState: async () => {
      throw new Error("storageState must never be called");
    },
  } as unknown as BrowserContext;
  const counted = countedStore(new SessionHandoffStore({ now: () => NOW }));
  const verifier = new ConnectionVerifier({
    getContext: () => context,
    handoffs: counted.store,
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
  assert.equal(counted.putCalls(), 0);
});

// ---------------------------------------------------------------------------
// It reuses the canonical detector
// ---------------------------------------------------------------------------

test("verification: uses the project's one and only session check by default", async () => {
  // No injected detector, so the real `isSessionLoggedIn` runs. The fake page
  // simply never satisfies it, which must read as "not signed in" rather than
  // throwing or hanging.
  const { context, calls } = fakeContext();
  const counted = countedStore(new SessionHandoffStore({ now: () => NOW }));
  const verifier = new ConnectionVerifier({
    getContext: () => context,
    handoffs: counted.store,
    now: () => NOW,
    pageTimeoutMs: 50,
  });

  const result = await verifier.verify("profile-a");
  assert.equal(result.verified, false);
  assert.equal(calls.goto, 0, "the canonical detector does not navigate either");
  assert.equal(calls.storageState, 0);
  assert.equal(counted.putCalls(), 0);
  assert.equal(typeof isSessionLoggedIn, "function", "the shared detector is in use");
});

// ---------------------------------------------------------------------------
// SessionHandoffStore — retained, and tested against synthetic data only
//
// These no longer describe anything the verifier does; they keep the store's
// own contract honest while it is still wired in and still needs cleanup.
// ---------------------------------------------------------------------------

test("handoff: the store still carries cookies, localStorage and IndexedDB together", () => {
  const counted = countedStore(new SessionHandoffStore({ now: () => NOW }));
  counted.store.put("profile-a", toAuthenticatedSessionState(FAKE_STATE), new Date(NOW));
  assert.equal(counted.putCalls(), 1);

  const state = counted.inner.take("profile-a");
  assert.ok(state);
  assert.equal(state.cookies[0].value, "SENSITIVE-COOKIE-VALUE");
  assert.equal(state.origins[0].localStorage[0].value, "SENSITIVE-LOCALSTORAGE");
  assert.equal(state.indexedDB[0].stores[0].value, "SENSITIVE-IDB");
});

test("handoff: tolerates a Playwright build that omits IndexedDB", () => {
  const { inner } = countedStore(new SessionHandoffStore({ now: () => NOW }));
  inner.put("profile-a", toAuthenticatedSessionState({ cookies: [], origins: [] }), new Date(NOW));
  assert.deepEqual(inner.take("profile-a")?.indexedDB, [], "degrades instead of throwing");
});

test("handoff: the descriptor never carries session material", () => {
  const { inner } = countedStore(new SessionHandoffStore({ now: () => NOW }));
  const descriptor = inner.put(
    "profile-a",
    toAuthenticatedSessionState(FAKE_STATE),
    new Date(NOW)
  );

  const serialized = JSON.stringify(descriptor);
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
