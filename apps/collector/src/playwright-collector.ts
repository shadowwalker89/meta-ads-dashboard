import type { Page } from "playwright";
import type { AdAccount } from "@repo/shared";
import { InvalidProfileIdError } from "./collector-profile.js";
import type { CollectorProvider } from "./collector-provider.js";
import type { BrowserSessionManager } from "./browser-session-manager.js";
import type { RawCampaignMetrics } from "./raw-campaign-metrics.js";
import { getCollectorConfig } from "./config.js";
import { isSessionLoggedIn } from "./session-check.js";
import { scrapeCampaignTable } from "./meta-ads-scraper.js";

/**
 * Real browser lifecycle with a persistent, reused session. Still NO
 * automated login — if the session isn't already logged in (via the
 * headful bootstrap script), this fails loudly (throws) instead of
 * guessing selectors or attempting a login.
 *
 * Throws rather than returning an empty array when the session isn't
 * logged in: returning [] would look identical to "zero campaigns on
 * an otherwise fine account" and CollectorJob would get marked
 * "success" even though nothing actually worked. Throwing lets
 * CollectorOrchestrator's existing try/catch mark the job "failed"
 * with a real error message, which is what actually happened.
 */
export class PlaywrightCollector implements CollectorProvider {
  constructor(private readonly sessionManager: BrowserSessionManager) {}

  /**
   * Collect one AdAccount using the persistent Collector browser belonging to
   * its Meta connection.
   *
   * THE CONNECTION IS THE UNIT OF IDENTITY. `adAccount.metaConnectionId` is read
   * from the database row and is the only thing that selects a profile: the
   * numeric `metaAdAccountId` builds the URL and never influences which browser
   * is used, and no profile path is ever accepted from a caller. Two accounts
   * on the same connection share one profile by design; two connections never
   * can.
   *
   * An ad account with no Meta connection cannot be collected. This throws
   * rather than falling back to the shared `getContext()` profile: that fallback
   * is exactly the cross-connection leak this stage removes, and an explicit
   * failure surfaces in `CollectorJob.status` instead.
   */
  async collect(adAccount: AdAccount): Promise<RawCampaignMetrics[]> {
    console.log("[Collector] starting...");

    if (!adAccount.metaConnectionId) {
      throw new Error(
        `AdAccount ${adAccount.id} is not linked to a Meta connection — the Collector cannot choose an isolated browser profile for it. Link it in the Admin panel first.`
      );
    }

    if (!adAccount.metaAdAccountId) {
      throw new Error(
        `AdAccount ${adAccount.id} has no metaAdAccountId set — cannot build a Meta Ads Manager URL. Set it via AdAccountRepository.updateSource() first.`
      );
    }

    const config = getCollectorConfig();
    const context = await this.getContextFor(adAccount);
    const targetUrl = config.adAccountReportUrl(adAccount.metaAdAccountId);

    let page: Page | null = null;
    try {
      page = await context.newPage();
      console.log(`[Collector] opening Ad Account: ${adAccount.id} → ${targetUrl}`);
      // domcontentloaded rather than the default "load": Meta's Comet
      // UI keeps background requests/websockets going indefinitely,
      // so "load" may never fire even though the page is usable.
      await page.goto(targetUrl, {
        waitUntil: "domcontentloaded",
        timeout: config.navigationTimeoutMs,
      });

      const loggedIn = await isSessionLoggedIn(page, config.navigationTimeoutMs);
      if (!loggedIn) {
        // Reported, never handled. Signing in is a human action performed in a
        // browser this profile owns; this stage does not import, capture or
        // replay any session, so there is nothing here to attempt.
        throw new Error(
          `Collector profile for Meta connection ${adAccount.metaConnectionId} is not signed in. ` +
            "Authentication is not performed by the Collector — a human must sign in through this connection's browser."
        );
      }

      const rows = await scrapeCampaignTable(page, config.navigationTimeoutMs);
      console.log(`[Collector] campaign rows found: ${rows.length}`);
      return rows;
    } finally {
      if (page) {
        await page.close();
      }
      console.log(`[Collector] finished for adAccountId=${adAccount.id}`);
    }
  }

  /**
   * Open the persistent Collector browser for this ad account's connection.
   *
   * Split out so the identity→profile decision is one auditable line. The guard
   * is repeated rather than assumed because the caller type permits `null`:
   * TypeScript narrows a property read as stable, but an earlier `await` above
   * means `adAccount` could in principle have been mutated in between, and a null
   * reaching here would resolve an undefined profile directory.
   */
  private async getContextFor(adAccount: AdAccount) {
    const metaConnectionId = adAccount.metaConnectionId;
    if (!metaConnectionId) {
      throw new Error(
        `AdAccount ${adAccount.id} lost its Meta connection link before the browser could be opened.`
      );
    }

    try {
      return await this.sessionManager.getCollectorContext(metaConnectionId);
    } catch (error) {
      if (error instanceof InvalidProfileIdError) {
        throw new Error(
          `AdAccount ${adAccount.id} references an unusable Meta connection identifier.`,
          { cause: error }
        );
      }
      throw error;
    }
  }
}
