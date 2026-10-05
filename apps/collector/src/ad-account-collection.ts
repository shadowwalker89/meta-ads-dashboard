import type { BrowserContext, Page } from "playwright";
import type { RawCampaignMetrics } from "./raw-campaign-metrics.js";
import { isSessionLoggedIn } from "./session-check.js";
import { scrapeCampaignTable } from "./meta-ads-scraper.js";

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
}

/**
 * Collect one ad account's campaign rows using the supplied context.
 *
 * Throws rather than returning an empty array when the session is not signed
 * in: `[]` would be indistinguishable from "this account genuinely has no
 * campaigns" and `CollectorJob` would be recorded as a success in which nothing
 * actually worked. Throwing lets the orchestrator's existing catch mark the job
 * failed with a message that says what really happened.
 *
 * The page is closed in `finally`, so it is released on success, on an
 * authentication failure, and on a navigation, download or close error alike.
 */
export async function collectAdAccountOnContext(
  context: BrowserContext,
  adAccount: AdAccountCollectionTarget,
  options: AdAccountCollectionOptions
): Promise<RawCampaignMetrics[]> {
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

    const rows = await scrapeCampaignTable(page, options.navigationTimeoutMs);
    console.log(`[Collector] campaign rows found: ${rows.length}`);
    return rows;
  } finally {
    if (page) {
      await page.close();
    }
    console.log(`[Collector] finished for adAccountId=${adAccount.id}`);
  }
}
