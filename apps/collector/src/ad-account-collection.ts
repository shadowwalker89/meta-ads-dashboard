import type { BrowserContext, Page } from "playwright";
import type { RawCampaignMetrics } from "./raw-campaign-metrics.js";
import { isSessionLoggedIn } from "./session-check.js";
import { scrapeCampaignTable } from "./meta-ads-scraper.js";
import { throwIfAborted } from "./abortable.js";

/**
 * One ad account's browser collection operation, extracted from
 * `PlaywrightCollector` so that it is a property of a CONTEXT rather than of a
 * particular way of obtaining one.
 *
 * WHY THIS IS SEPARATED
 *
 * The operation itself — open one page, load the account's report, confirm the
 * session is authenticated, export the CSV, close that page — never needed to
 * know which browser it was given or where that browser's profile lives. Only
 * the choice of context did, and that choice belongs to the caller. Keeping the
 * two apart means the caller's identity rules (which connection, which profile,
 * which owner) stay in one auditable place instead of being spread across a
 * method that also drives the page.
 *
 * This is a CODE-ORGANIZATION change only. The sequence, the timeouts, the
 * error messages and the cleanup are the ones `PlaywrightCollector` already had,
 * moved verbatim.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *
 * It does not choose or open a context (no session manager, no profile
 * resolution), it does not sign in, it does not import/capture/replay any
 * session state, and it does not close the context or anything the caller
 * already had open. It creates exactly one page, owns that page, and closes
 * that page.
 *
 * It also does not care WHERE the context came from, which is what makes it
 * usable from both callers: the legacy Collector-owned persistent profile, and
 * a CDP attachment to the human browser that Browser Control owns. The
 * collection operation is identical either way; only the caller's choice of
 * context differs.
 */

/**
 * The account identity this operation needs, already validated by the caller.
 *
 * Deliberately narrower than the `AdAccount` entity: both fields are plain
 * strings here because the caller's guards have already refused a null
 * connection id and a missing Meta account id. Narrowing them at the type
 * level keeps the one auditable identity check in the caller, where it belongs.
 */
export interface AdAccountCollectionTarget {
  /** Internal ad account id. Used only for log correlation. */
  readonly id: string;
  /** Meta's numeric account id. Builds the report URL. Never an identity. */
  readonly metaAdAccountId: string;
  /** Connection the account belongs to. Appears in the failure message only. */
  readonly metaConnectionId: string;
}

export interface AdAccountCollectionOptions {
  /**
   * The caller's report-URL builder, so this module reads no configuration and
   * cannot become a second source of configuration defaults.
   */
  readonly buildReportUrl: (metaAdAccountId: string) => string;
  /** One budget, used for navigation, the login check and the CSV download. */
  readonly navigationTimeoutMs: number;
  /**
   * Optional cancellation.
   *
   * Threaded into the Playwright calls that accept a signal in Playwright
   * 1.62 (`goto`, `locator.click`, `waitForEvent`) and into the one deliberate
   * pause, which has no signal support and uses the abortable helper instead.
   *
   * Aborting makes this function reject. It does NOT close the context, and it
   * must never be made to: the context is borrowed from a human's signed-in
   * browser, and closing it would destroy their Meta session and every tab
   * they have open. Cancellation is "stop working and release the page you
   * made", nothing more — the `finally` below is the whole teardown.
   */
  readonly signal?: AbortSignal;
}

/**
 * Collect one ad account's campaign rows using the supplied context.
 *
 * Throws rather than returning an empty array when the session is not signed
 * in, and when the Quick Export itself could not be completed. `[]` is reserved
 * for exactly one situation — Meta's "No data available." row — because `[]`
 * means "this account genuinely has nothing to report" and is recorded as a
 * successful collection with nothing stored. A broken export must not look
 * like that, so it surfaces as a throw and the orchestrator's existing catch
 * marks the job failed with a message that says what actually happened.
 *
 * The page is closed in `finally`, so it is released on success, on an
 * authentication failure, on an abort, and on a navigation, download or close
 * error alike.
 */
export async function collectAdAccountOnContext(
  context: BrowserContext,
  adAccount: AdAccountCollectionTarget,
  options: AdAccountCollectionOptions
): Promise<RawCampaignMetrics[]> {
  // A signal that already fired must be visible here, not only inside the
  // Playwright calls: an abort that arrives between scheduling and the first
  // await would otherwise start a browser page for work nobody is waiting for.
  throwIfAborted(options.signal);

  const targetUrl = options.buildReportUrl(adAccount.metaAdAccountId);

  let page: Page | null = null;
  try {
    page = await context.newPage();
    console.log(`[Collector] opening Ad Account: ${adAccount.id} → ${targetUrl}`);
    // domcontentloaded rather than the default "load": Meta's Comet
    // UI keeps background requests/websockets going indefinitely,
    // so "load" may never fire even though the page is usable.
    await page.goto(targetUrl, {
      waitUntil: "domcontentloaded",
      timeout: options.navigationTimeoutMs,
      signal: options.signal,
    });

    const loggedIn = await isSessionLoggedIn(page, options.navigationTimeoutMs);
    if (!loggedIn) {
      // Reported, never handled. Signing in is a human action performed in a
      // browser this profile owns; this stage does not import, capture or
      // replay any session, so there is nothing here to attempt.
      throw new Error(
        `Collector profile for Meta connection ${adAccount.metaConnectionId} is not signed in. ` +
          "Authentication is not performed by the Collector — a human must sign in through this connection's browser."
      );
    }

    const rows = await scrapeCampaignTable(
      page,
      options.navigationTimeoutMs,
      options.signal
    );
    console.log(`[Collector] campaign rows found: ${rows.length}`);
    return rows;
  } finally {
    // The ONLY teardown this operation performs. It closes the page it created
    // and nothing else — not the context, not any page the human already had.
    if (page) {
      await page.close();
    }
    console.log(`[Collector] finished for adAccountId=${adAccount.id}`);
  }
}
