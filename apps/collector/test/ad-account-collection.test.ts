/**
 * The extracted context-driven collection operation.
 *
 * The point of these tests is that they run the REAL `isSessionLoggedIn` and the
 * REAL `scrapeCampaignTable` — the actual production detector and the actual
 * production CSV export logic — against a hand-written fake Page. Nothing is
 * stubbed out inside the operation, so "authentication is checked before the
 * export" and "the scraper's rows come back unchanged" are proven by the real
 * code paths rather than asserted against a fake that could pass without them.
 *
 * No Chromium, no Xvfb, no listener, no network, no profile, no database: the
 * context is a small object literal and the only file read is the repository's
 * existing synthetic Meta-export fixture, which is passed in as if it were a
 * Playwright download.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "playwright";
import {
  collectAdAccountOnContext,
  type AdAccountCollectionTarget,
  type AdAccountCollectionOptions,
} from "../src/ad-account-collection.js";
import { scrapeCampaignTable } from "../src/meta-ads-scraper.js";

const TIMEOUT_MS = 90_000;
const META_AD_ACCOUNT_ID = "2001900877879672";
const CONNECTION_A = "be26b40d-c7f5-46c5-853a-886d44cf9c5c";
const AD_ACCOUNT_ID = "ad-account-1";

/** The repository's existing synthetic export fixture, used as a download. */
const FIXTURE_CSV = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "meta-campaign-export.csv"
);

const TARGET: AdAccountCollectionTarget = {
  id: AD_ACCOUNT_ID,
  metaAdAccountId: META_AD_ACCOUNT_ID,
  metaConnectionId: CONNECTION_A,
};

/**
 * A caller's report-URL builder together with the ids it was asked to build.
 *
 * Returning both keeps the observation local to whoever asks for it, so a test
 * can assert on URL construction without module-level mutable state that other
 * tests would have to know about or reset.
 */
function makeOptions() {
  const builtIds: string[] = [];
  const options: AdAccountCollectionOptions = {
    buildReportUrl: (metaAdAccountId: string) => {
      builtIds.push(metaAdAccountId);
      return `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${metaAdAccountId}`;
    },
    navigationTimeoutMs: TIMEOUT_MS,
  };
  return { options, builtIds };
}

/** Immutable options for the tests that are not asserting on URL construction. */
const OPTIONS: AdAccountCollectionOptions = makeOptions().options;

interface FakePageOptions {
  /** Whether the "Campaigns" indicator appears. Default: yes. */
  loggedIn?: boolean;
  /** Whether Meta's quick-export button is on the page. Default: yes. */
  exportPresent?: boolean;
  /** What the download resolves to. Default: the synthetic fixture. */
  downloadPath?: string | null;
  /** Make `goto` throw, as a network failure would. */
  failGoto?: boolean;
  /** Make `newPage` throw, as a closed context would. */
  failNewPage?: boolean;
  /** Make `close` throw, so the finally-block failure path can be observed. */
  failClose?: boolean;
}

/**
 * A Page that satisfies the real detector and the real scraper, recording an
 * ordered event log so ordering claims (authentication strictly before the
 * export) can be asserted rather than assumed.
 */
function makeFakePage(options: FakePageOptions, events: string[], label: string) {
  const calls = {
    gotoUrls: [] as string[],
    gotoOptions: [] as unknown[],
    close: 0,
    exportButtonLookups: 0,
    exportClicks: 0,
    downloadWaits: [] as number[],
    loginWaits: [] as number[],
    allAdsClicks: 0,
  };

  const page = {
    goto: async (url: string, opts?: unknown) => {
      events.push(`${label}:goto`);
      calls.gotoUrls.push(url);
      calls.gotoOptions.push(opts);
      if (options.failGoto) throw new Error("net::ERR_NAVIGATION_FAILED");
    },
    getByText: (text: string) => {
      events.push(`${label}:getByText:${text}`);
      return {
        first: () => ({
          waitFor: async (waitOpts: { state: string; timeout: number }) => {
            events.push(`${label}:waitFor:${text}`);
            calls.loginWaits.push(waitOpts.timeout);
            if (options.loggedIn === false) {
              // Exactly what Playwright raises when the element never appears;
              // the real detector turns this into `false`.
              throw new Error(`timeout: ${text} not visible`);
            }
          },
        }),
      };
    },
    getByRole: (_role: string, roleOpts: { name: string }) => {
      events.push(`${label}:getByRole:${roleOpts.name}`);
      return {
        first: () => ({
          click: async () => {
            events.push(`${label}:click:${roleOpts.name}`);
            calls.allAdsClicks += 1;
          },
        }),
      };
    },
    waitForTimeout: async (ms: number) => {
      events.push(`${label}:waitForTimeout:${ms}`);
    },
    locator: (selector: string) => {
      events.push(`${label}:locator:${selector}`);
      calls.exportButtonLookups += 1;
      return {
        count: async () => (options.exportPresent === false ? 0 : 1),
        first: () => ({
          click: async () => {
            events.push(`${label}:click:export`);
            calls.exportClicks += 1;
          },
        }),
      };
    },
    waitForEvent: async (event: string, eventOpts: { timeout: number }) => {
      events.push(`${label}:waitForEvent:${event}`);
      calls.downloadWaits.push(eventOpts.timeout);
      return { path: async () => ("downloadPath" in options ? options.downloadPath : FIXTURE_CSV) };
    },
    close: async () => {
      events.push(`${label}:close`);
      calls.close += 1;
      if (options.failClose) throw new Error("page close failed");
    },
  } as unknown as Page;

  return { page, calls };
}

type FakePage = ReturnType<typeof makeFakePage>;

/** A context that hands out brand-new pages and records what was asked of it. */
function makeFakeContext(events: string[], options: FakePageOptions = {}) {
  const created: FakePage[] = [];
  const calls = { newPage: 0, pagesListed: 0, close: 0 };
  const context = {
    newPage: async () => {
      calls.newPage += 1;
      if (options.failNewPage) throw new Error("Target page, context or browser has been closed");
      const fake = makeFakePage(options, events, `page${calls.newPage}`);
      created.push(fake);
      return fake.page;
    },
    pages: () => {
      calls.pagesListed += 1;
      return [];
    },
    close: async () => {
      calls.close += 1;
    },
  } as unknown as BrowserContext;
  return { context, calls, created };
}

function setup(options: FakePageOptions = {}) {
  const events: string[] = [];
  // Tabs that were already open before the operation ran. The operation is never
  // handed these, and proving it never reaches for them is the point.
  const preExisting = [
    makeFakePage({}, events, "preExisting1"),
    makeFakePage({}, events, "preExisting2"),
  ];
  const fake = makeFakeContext(events, options);
  return { ...fake, events, preExisting };
}

const indexOf = (events: string[], needle: string) => events.findIndex((e) => e.includes(needle));

// ---------------------------------------------------------------------------
// Report URL and navigation
// ---------------------------------------------------------------------------

test("collection: builds the report URL from the Meta account id and navigates with the configured options", async () => {
  const { context, created } = setup();
  const { options, builtIds } = makeOptions();

  await collectAdAccountOnContext(context, TARGET, options);

  assert.deepEqual(
    builtIds,
    [META_AD_ACCOUNT_ID],
    "the URL is built from the Meta account id, which is never an identity"
  );
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].calls.gotoUrls, [
    `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${META_AD_ACCOUNT_ID}`,
  ]);
  assert.deepEqual(
    created[0].calls.gotoOptions,
    [{ waitUntil: "domcontentloaded", timeout: TIMEOUT_MS }],
    "domcontentloaded and the one navigation budget, exactly as before"
  );
});

test("collection: one budget is used for navigation, the login check and the download", async () => {
  const { context, created } = setup();

  await collectAdAccountOnContext(context, TARGET, OPTIONS);

  assert.deepEqual(created[0].calls.loginWaits, [TIMEOUT_MS]);
  assert.deepEqual(created[0].calls.downloadWaits, [TIMEOUT_MS]);
});

// ---------------------------------------------------------------------------
// Authentication gates the export
// ---------------------------------------------------------------------------

test("collection: checks authentication before attempting the report export", async () => {
  const { context, created, events } = setup();

  await collectAdAccountOnContext(context, TARGET, OPTIONS);

  const checkedLogin = indexOf(events, "waitFor:Campaigns");
  const lookedForExportButton = indexOf(events, "locator:");
  assert.ok(checkedLogin >= 0, "the login check ran");
  assert.ok(lookedForExportButton > checkedLogin, "the export was only attempted afterwards");
  assert.equal(created[0].calls.exportClicks, 1);
});

test("collection: an unauthenticated session rejects instead of returning an empty success", async () => {
  const { context, created, events } = setup({ loggedIn: false });

  await assert.rejects(
    () => collectAdAccountOnContext(context, TARGET, OPTIONS),
    (error: Error) => {
      assert.match(error.message, /is not signed in/);
      assert.match(error.message, new RegExp(CONNECTION_A));
      assert.match(error.message, /a human must sign in/);
      return true;
    }
  );

  assert.equal(created[0].calls.exportButtonLookups, 0, "the export was never attempted");
  assert.equal(created[0].calls.exportClicks, 0);
  assert.ok(indexOf(events, "locator:") === -1, "no export step at all, so [] is impossible");
  assert.ok(indexOf(events, "waitForEvent:") === -1, "no download was ever awaited");
});

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

test("collection: returns the scraper's rows unchanged", async () => {
  const { context, created } = setup();

  const result = await collectAdAccountOnContext(context, TARGET, OPTIONS);

  // The reference is the real scraper, on an identical fake page. Equality with
  // it is a stronger claim than any hand-written expectation.
  const reference = await scrapeCampaignTable(
    makeFakePage({}, [], "reference").page,
    TIMEOUT_MS
  );

  assert.deepEqual(result, reference);
  assert.equal(result.length, 1);
  assert.equal(result[0].scrapedLabel, "Iraq Lead Campaign");
  assert.equal(result[0].impressions, "100000");
  assert.deepEqual(result[0], reference[0]);
});

test("collection: an account with no campaigns yields the scraper's empty result without inventing rows", async () => {
  // The real scraper's "no export button" path returns []. The operation must
  // pass that through rather than treating it as its own outcome.
  const { context } = setup({ exportPresent: false });

  const result = await collectAdAccountOnContext(context, TARGET, OPTIONS);

  assert.deepEqual(result, []);
});

// ---------------------------------------------------------------------------
// Page ownership and cleanup
// ---------------------------------------------------------------------------

test("collection: closes exactly the page it created, and not the context", async () => {
  const { context, calls, created } = setup();

  await collectAdAccountOnContext(context, TARGET, OPTIONS);

  assert.equal(created.length, 1, "one page opened");
  assert.equal(created[0].calls.close, 1, "and that page was closed");
  assert.equal(calls.close, 0, "the context is owned by the caller and left open");
});

test("collection: a navigation failure still closes the page it created", async () => {
  const { context, calls, created } = setup({ failGoto: true });

  await assert.rejects(
    () => collectAdAccountOnContext(context, TARGET, OPTIONS),
    /ERR_NAVIGATION_FAILED/
  );

  assert.equal(created[0].calls.close, 1, "the page is released in finally, not leaked");
  assert.equal(calls.close, 0);
});

test("collection: a context that cannot open a page reports the failure and closes nothing", async () => {
  const { context, calls, created } = setup({ failNewPage: true });

  await assert.rejects(
    () => collectAdAccountOnContext(context, TARGET, OPTIONS),
    /Target page, context or browser has been closed/
  );

  assert.equal(created.length, 0, "no page ever existed");
  assert.equal(calls.close, 0);
});

test("collection: a failure to close the page still surfaces", async () => {
  // Pre-existing behavior: `page.close()` runs inside `finally`, so its error
  // replaces whatever was in flight. Pinned rather than changed.
  const { context } = setup({ failClose: true });

  await assert.rejects(
    () => collectAdAccountOnContext(context, TARGET, OPTIONS),
    /page close failed/
  );
});

test("collection: never navigates, closes or enumerates the pages that were already open", async () => {
  const { context, calls, preExisting, events } = setup();

  await collectAdAccountOnContext(context, TARGET, OPTIONS);

  assert.equal(calls.pagesListed, 0, "existing tabs are never enumerated");
  for (const [index, fake] of preExisting.entries()) {
    assert.equal(fake.calls.gotoUrls.length, 0, `pre-existing page ${index + 1} was not navigated`);
    assert.equal(fake.calls.close, 0, `pre-existing page ${index + 1} was not closed`);
    assert.equal(fake.calls.exportClicks, 0);
  }
  assert.equal(
    events.filter((e) => e.startsWith("preExisting")).length,
    0,
    "no pre-existing page was touched at all"
  );
});
