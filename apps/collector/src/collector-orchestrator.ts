import type {
  AdAccount,
  AdAccountRepository,
  Campaign,
  CampaignRepository,
  ClientRepository,
  CollectorJobRepository,
  InsightSnapshotRepository,
} from "@repo/shared";
import { parseReportingDate } from "@repo/shared";
import type { CollectorProvider } from "./collector-provider.js";
import type { MetricsParser, ParsedCampaignMetrics } from "./metrics-parser.js";

/**
 * The business rule a write path must satisfy before creating a
 * resource. Implemented by SqlitePackageEnforcement (which reads limits
 * from the Package entity, never from package code strings). Kept as an
 * interface here so the orchestrator stays decoupled from storage.
 */
export interface PackageLimitEnforcer {
  assertCanCreateCampaign(clientId: string): Promise<void>;
}

export interface CollectorOrchestratorDeps {
  clientRepository: ClientRepository;
  adAccountRepository: AdAccountRepository;
  campaignRepository: CampaignRepository;
  collectorJobRepository: CollectorJobRepository;
  insightSnapshotRepository: InsightSnapshotRepository;
  collectorProvider: CollectorProvider;
  metricsParser: MetricsParser;
  /** Enforces Package.maxCampaigns before a NEW campaign is created. */
  packageEnforcement: PackageLimitEnforcer;
}

/**
 * Coordinates one full collection pass. Contains NO scraping logic
 * and NO SQL — it only calls CollectorProvider.collect(), and for
 * each raw row: finds-or-creates the matching Campaign, converts the
 * raw metrics through MetricsParser, and saves the result.
 */
export class CollectorOrchestrator {
  constructor(private readonly deps: CollectorOrchestratorDeps) {}

  async runForAllClients(): Promise<void> {
    let cursor: string | undefined = undefined;

    do {
      const page = await this.deps.clientRepository.list({ limit: 50, cursor });

      for (const client of page.items) {
        const adAccounts = await this.deps.adAccountRepository.findByClient(client.id);

        for (const adAccount of adAccounts) {
          await this.collectForAdAccount(adAccount);
        }
      }

      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }

  async collectForAdAccount(adAccount: AdAccount): Promise<void> {
    const job = await this.deps.collectorJobRepository.start(adAccount.id, "playwright");
    console.log(`[Collector] job ${job.id} started for adAccountId=${adAccount.id}`);

    try {
      const rawRows = await this.deps.collectorProvider.collect(adAccount);

      for (const raw of rawRows) {
        // Parse BEFORE discovery: `metaCampaignId` is normalised by the parser
        // (trimmed, empty markers collapsed to null), and that normalised value
        // is the campaign's stable identity. Matching on the raw string instead
        // would let " 1200123 " and "1200123" be treated as two campaigns.
        const parsed = this.deps.metricsParser.parse(raw);
        const campaign = await this.discoverCampaign(adAccount, parsed);

        // The reporting-window strings are validated to the confirmed
        // YYYY-MM-DD / MM/DD/YYYY formats (parseReportingDate throws on
        // anything else, failing the job loudly) and persisted as
        // UTC-midnight dates. Null stays null — never inferred from
        // capturedAt.
        //
        // `metaCampaignId` and `scrapedLabel` are deliberately NOT spread into
        // the snapshot: they identify the Campaign row, which was already
        // resolved above. Carrying them again here would create a second,
        // redundant identity for the same fact. `rawPayload` IS stored — it is
        // the verbatim export row, kept as an audit trail for the numbers.
        const {
          scrapedLabel: _scrapedLabel,
          metaCampaignId: _metaCampaignId,
          reportingFrom: rawReportingFrom,
          reportingTo: rawReportingTo,
          ...metrics
        } = parsed;
        await this.deps.insightSnapshotRepository.append({
          campaignId: campaign.id,
          capturedAt: new Date(),
          reportingFrom: parseReportingDate(rawReportingFrom),
          reportingTo: parseReportingDate(rawReportingTo),
          ...metrics,
        });
        console.log(`[Collector] snapshot saved: campaignId=${campaign.id}`);
      }

      await this.deps.collectorJobRepository.complete(job.id, "success");
      console.log(`[Collector] job ${job.id} completed successfully`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.deps.collectorJobRepository.complete(job.id, "failed", message);
      console.error(`[Collector] job ${job.id} failed: ${message}`);
    }
  }

/**
 * Resolve the `Campaign` row a raw export row belongs to, creating it only when
 * nothing matches.
 *
 * IDENTITY IS THE META CAMPAIGN ID WHEN THERE IS ONE
 *
 * A campaign's name is a display value an operator edits in Ads Manager. When
 * the export carries Meta's "Campaign ID", that id is the identity, and a rename
 * must reuse the existing row: matching on the name instead forked a campaign
 * into a second row on every rename, stranding the original's InsightSnapshots
 * and consuming a second `Package.maxCampaigns` slot for one real campaign.
 *
 * `scrapedLabel` remains the fallback for exports without the id column, and it
 * is always used as the campaign's NAME — it is never treated as the identity
 * when an id is available.
 *
 * `name` is not overwritten on a match: the existing row keeps the name it was
 * first discovered with, so a rename does not rewrite history either. Only the
 * raw scraped label stays a record of what the export actually said.
 *
 * Package enforcement runs only on the CREATE branch: discovering an existing
 * campaign consumes no new slot, so an at-limit client can still collect the
 * campaigns it already has. A new campaign beyond the limit throws, which
 * surfaces as CollectorJob.status = "failed".
 */
private async discoverCampaign(
    adAccount: AdAccount,
    parsed: ParsedCampaignMetrics
  ): Promise<Campaign> {
    const scrapedLabel = parsed.scrapedLabel;
    const metaCampaignId = parsed.metaCampaignId;

    // Preferred: stable Meta identity.
    if (metaCampaignId) {
      const byMetaId = await this.deps.campaignRepository.findByAdAccountAndMetaCampaignId(
        adAccount.id,
        metaCampaignId
      );
      if (byMetaId) {
        console.log(
          `[Collector] campaign matched by Meta id: id=${byMetaId.id} label="${scrapedLabel}"`
        );
        return byMetaId;
      }
    }

    // Label fallback, for exports with no Campaign ID column and for campaigns first
    // discovered before an id was recorded.
    //
    // It refuses to adopt a name match that contradicts a Meta id we DO have:
    // if this row carries id X and the name match carries id Y, those are two
    // different campaigns that happen to share the current name — two Meta
    // campaigns an operator renamed to the same text, say — and merging them
    // would be the exact failure the Meta id exists to prevent. Falling through
    // to `create()` is correct there.
    //
    // Every other label match is adopted, including when THIS row has no id and
    // the match does (the export simply omits the column) and when neither has
    // one (the pre-existing legacy path).
    const byLabel = await this.deps.campaignRepository.findByAdAccountAndLabel(
      adAccount.id,
      scrapedLabel
    );

    const contradictsId =
      metaCampaignId !== null && byLabel?.metaCampaignId != null && byLabel.metaCampaignId !== metaCampaignId;

    if (byLabel && !contradictsId) {
      console.log(
        `[Collector] campaign discovered: ${scrapedLabel} (existing label match, id=${byLabel.id})`
      );
      return byLabel;
    }

    await this.deps.packageEnforcement.assertCanCreateCampaign(adAccount.clientId);

    const created = await this.deps.campaignRepository.create({
      adAccountId: adAccount.id,
      name: scrapedLabel,
      objective: "unknown",
      status: "unknown",
      scrapedLabel,
      // Persisted only when the export actually supplied one; a name-matched
      // legacy campaign keeps its null rather than being rewritten here.
      metaCampaignId,
    });
    console.log(
      `[Collector] campaign discovered: ${scrapedLabel} (new, id=${created.id}${
        metaCampaignId ? ", metaCampaignId recorded" : ", no Meta id in export"
      })`
    );
    return created;
  }
}
