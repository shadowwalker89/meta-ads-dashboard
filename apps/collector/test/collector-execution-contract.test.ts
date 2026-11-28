/**
 * The Collector execution contract: MetaConnection -> collector profile ->
 * persistent context.
 *
 * These tests drive the REAL PlaywrightCollector against the REAL
 * BrowserSessionManager, with only the browser launch faked. That combination is
 * the point: proving the wiring means proving the class that performs the
 * collection is the one that chooses the profile, not a helper that nothing
 * calls.
 *
 * No Facebook, no network. The fake context exposes a `newPage()` whose `goto`
 * throws a sentinel, which the assertions catch. Nothing here navigates to Meta,
 * reads a session, or contacts any external host.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrowserContext } from "playwright";
import type { AdAccount } from "@repo/shared";
import { BrowserSessionManager } from "../src/browser-session-manager.js";
import { PlaywrightCollector } from "../src/playwright-collector.js";

const ROOT = "/collector/profiles";
const CONNECTION_A = "be26b40d-c7f5-46c5-853a-886d44cf9c5c";
const CONNECTION_B = "c03d3152-b7cd-4f8c-9d52-b32aa0b6dda6";

/**
 * Thrown by the fake page's `goto`. Reaching it proves the collector began
 * navigating; the message is checked so a test can assert which URL was built
 * without the navigation itself ever succeeding.
 */
const NAVIGATION_ATTEMPTED = "collector-navigation-attempted";

function harness() {
  const launched: Array<{ profileDirectory: string; headless: boolean }> = [];
  const visitedUrls: string[] = [];
  const closedPages: number[] = [];

  const manager = new BrowserSessionManager(ROOT, {
    launchPersistentContext: async (profileDirectory, options) => {
      launched.push({ profileDirectory, headless: options.headless });
      return {
        newPage: async () => ({
          goto: async (url: string) => {
            visitedUrls.push(url);
            throw new Error(NAVIGATION_ATTEMPTED);
          },
          close: async () => {
            closedPages.push(visitedUrls.length);
          },
        }),
        close: async () => undefined,
      } as unknown as BrowserContext;
    },
    remoteDisplays: {
      start: async () => undefined,
      getEnvironment: () => ({ DISPLAY: ":99", XAUTHORITY: "/dev/null" }),
      getWebSocketEndpoint: (connectionId) => ({ host: "127.0.0.1", port: 7000, path: connectionId }),
      getCdpEndpoint: (connectionId) => ({ host: "127.0.0.1", port: 7200, path: connectionId }),
      assertCdpEndpointLoopback: async () => undefined,
      getViewCredentials: (connectionId) => ({ vncPassword: `test-only-${connectionId}` }),
      close: async () => undefined,
      closeAll: async () => undefined,
    },
    ensureDirectory: () => undefined,
  });

  // This suite exists to exercise the LEGACY Collector-owned profile — the only
  // path that launches a browser itself — so it opts in EXPLICITLY.
  //
  // The opt-in is deliberate and required: the Collector no longer infers the
  // legacy path from absent configuration, because in production that inference
  // would launch a second, differently-signed-in browser. Anything wanting that
  // path must now say so. The production Browser Control path is covered by
  // collector-browser-bridge.test.ts, and the fail-closed policy by
  // collector-browser-source.test.ts.
  return {
    manager,
    collector: new PlaywrightCollector({
      sessionManager: manager,
      allowLegacyBrowser: true,
    }),
    launched,
    visitedUrls,
    closedPages,
  };
}

function adAccount(overrides: Partial<AdAccount> = {}): AdAccount {
  return {
    id: "ad-account-1",
    clientId: "client-1",
    name: "Account One",
    status: "connected",
    source: "playwright",
    metaAdAccountId: "2001900877879672",
    metaConnectionId: CONNECTION_A,
    createdAt: new Date("2026-08-15T12:00:00.000Z"),
    ...overrides,
  };
}

/**
 * Run a collection that is expected to reach navigation, and confirm it stopped
 * exactly there — never at a login, never against Meta.
 */
async function collectUntilNavigation(collector: PlaywrightCollector, account: AdAccount) {
  await assert.rejects(
    collector.collect(account),
    (error: unknown) =>
      error instanceof Error && error.message.includes(NAVIGATION_ATTEMPTED),
    "collection must stop at the faked navigation"
  );
}

test("contract: connection A collects through the collector profile for A", async () => {
  const { collector, launched } = harness();

  await collectUntilNavigation(collector, adAccount());

  assert.deepEqual(launched, [
    { profileDirectory: `${ROOT}/collector-connections/${CONNECTION_A}`, headless: true },
  ]);
});

test("contract: connection B collects through a different profile than A", async () => {
  const { collector, launched } = harness();

  await collectUntilNavigation(collector, adAccount());
  await collectUntilNavigation(
    collector,
    adAccount({ id: "ad-account-2", metaConnectionId: CONNECTION_B })
  );

  assert.deepEqual(launched.map(({ profileDirectory }) => profileDirectory), [
    `${ROOT}/collector-connections/${CONNECTION_A}`,
    `${ROOT}/collector-connections/${CONNECTION_B}`,
  ]);
});

test("contract: two ad accounts on one connection share that connection's profile", async () => {
  const { collector, launched } = harness();

  await collectUntilNavigation(collector, adAccount());
  await collectUntilNavigation(
    collector,
    adAccount({ id: "ad-account-2", metaAdAccountId: "9998887776665554" })
  );

  assert.equal(launched.length, 1, "same connection must reuse one profile");
  assert.equal(launched[0].profileDirectory, `${ROOT}/collector-connections/${CONNECTION_A}`);
});

test("contract: a collector never opens the shared legacy profile", async () => {
  const { collector, launched } = harness();

  await collectUntilNavigation(collector, adAccount());

  assert.ok(
    !launched.some(({ profileDirectory }) => profileDirectory === ROOT),
    "the shared getContext() profile must not be used for a connection's collection"
  );
});

test("contract: an ad account with no Meta connection is refused, not guessed", async () => {
  const { collector, launched, visitedUrls } = harness();

  await assert.rejects(
    collector.collect(adAccount({ metaConnectionId: null })),
    /not linked to a Meta connection/
  );

  assert.equal(launched.length, 0, "no browser may be launched without a connection identity");
  assert.deepEqual(visitedUrls, [], "nothing may be navigated");
});

test("contract: the collector never falls back to another connection's profile", async () => {
  const { collector, launched } = harness();

  await collectUntilNavigation(collector, adAccount({ metaConnectionId: CONNECTION_A }));

  assert.ok(
    !launched.some(({ profileDirectory }) => profileDirectory.includes(CONNECTION_B)),
    "collection for A must not touch B's profile"
  );
});

test("contract: the human Browser Control profile is never chosen for a collection", async () => {
  const { manager, collector, launched } = harness();

  await collectUntilNavigation(collector, adAccount({ metaConnectionId: CONNECTION_A }));
  await manager.prepare("human-profile", { mode: "human" });

  assert.deepEqual(launched.map(({ profileDirectory }) => profileDirectory), [
    `${ROOT}/collector-connections/${CONNECTION_A}`,
    `${ROOT}/connections/human-profile`,
  ]);
});

test("contract: an unusable connection identifier fails the collection, not the process", async () => {
  const { collector, launched, visitedUrls } = harness();

  await assert.rejects(
    collector.collect(adAccount({ metaConnectionId: "../../etc" })),
    /unusable Meta connection identifier/
  );

  assert.equal(launched.length, 0);
  assert.deepEqual(visitedUrls, []);
});

test("contract: the connection, not the numeric ad account id, selects the profile", async () => {
  const { collector, launched, visitedUrls } = harness();

  // Same connection, completely different Meta numeric account: the profile is
  // unchanged while the target URL differs. This is the property that stops
  // `metaAdAccountId` from ever becoming a filesystem identity.
  await collectUntilNavigation(collector, adAccount({ metaAdAccountId: "1111111111111111" }));
  await collectUntilNavigation(collector, adAccount({ metaAdAccountId: "2222222222222222" }));

  assert.equal(launched.length, 1);
  assert.ok(visitedUrls[0]?.includes("1111111111111111"));
  assert.ok(visitedUrls[1]?.includes("2222222222222222"));
});

test("contract: the page is closed after a collection, and the profile survives", async () => {
  const { manager, collector, closedPages } = harness();

  await collectUntilNavigation(collector, adAccount());
  await manager.shutdown();

  assert.equal(closedPages.length, 1, "the collector must not leave tabs open");
  assert.equal(
    manager.collectorProfilePath(CONNECTION_A),
    `${ROOT}/collector-connections/${CONNECTION_A}`,
    "shutting down must not remove the profile"
  );
});
