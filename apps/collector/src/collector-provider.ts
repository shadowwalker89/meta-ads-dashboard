import type { AdAccount } from "@repo/shared";
import type { RawCampaignMetrics } from "./raw-campaign-metrics.js";

/**
 * Anything that can collect data for one AdAccount implements this.
 * Takes the full AdAccount (not just its internal id) because a real
 * Collector needs `metaAdAccountId` to build the Meta Ads Manager URL
 * — the internal UUID means nothing to Meta. A future MetaApiCollector
 * implements the exact same interface, so CollectorOrchestrator never
 * needs to change.
 */
export interface CollectorProvider {
  /**
   * @param options `signal` lets a caller abandon the collection. It is optional
   * and provider-agnostic on purpose: cancelling work is a general capability, not
   * a browser-service concept, so nothing here implies how the browser is
   * obtained. An implementation must stop its own work and release whatever it
   * borrowed, but must never end a browser it does not own.
   */
  collect(adAccount: AdAccount, options?: { signal?: AbortSignal }): Promise<RawCampaignMetrics[]>;
}
