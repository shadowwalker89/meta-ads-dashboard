/**
 * The one error type that separates "Meta had nothing to report" from "the
 * export automation did not work".
 *
 * WHY THIS EXISTS
 *
 * `scrapeCampaignTable` used to answer `[]` for both of those situations, and
 * `[]` is indistinguishable from a genuinely empty ad account. The orchestrator
 * treats an empty row list as a successful collection with nothing to record,
 * so a broken export — a missing Quick-export control, a download that never
 * produced a file, a CSV whose header no longer matches the account's
 * "Customize columns" setup — was persisted as a green `CollectorJob` with zero
 * InsightSnapshots. That is silent data loss wearing a success badge, and it is
 * the single most expensive failure this pipeline can have: it is invisible
 * until a client notices their report has been quietly empty for weeks.
 *
 * So the two outcomes now have different types:
 *
 *   - genuinely nothing to report  -> `[]`, a normal result, `success`
 *     (Meta prints a literal "No data available." row for this)
 *   - the export did not work      -> `CampaignExportUnavailableError`, a throw,
 *     which the orchestrator's existing catch records as `failed` with this
 *     message
 *
 * Nothing else in the pipeline needs to change to get the correct behaviour: the
 * orchestrator already marks a thrown error as a failed job.
 *
 * WHY A REASON AND NOT JUST A MESSAGE
 *
 * An operator seeing `CollectorJob = failed` needs to know which of three very
 * different things to fix, and they are not the same amount of work:
 *
 *   - `export_control_unavailable` — Meta changed its Ads Manager DOM, or the
 *     account cannot reach Ads Manager at all. A selector problem.
 *   - `download_not_produced`      — the export started but no file arrived.
 *     Usually a permissions or quota issue on the Meta side.
 *   - `campaign_column_missing`    — the account's "Customize columns" setup
 *     drifted, so the CSV no longer carries "Campaign name". An operator fix,
 *     not a code fix.
 *
 * The reason is carried as data so it can be logged and asserted on, without
 * anyone having to pattern-match English prose.
 */

export type CampaignExportFailureReason =
  /** Meta's Quick-export control was not present on the report page. */
  | "export_control_unavailable"
  /** An export was requested but no readable download file was produced. */
  | "download_not_produced"
  /** The download arrived but did not contain a usable campaign table. */
  | "csv_structurally_invalid"
  /** The CSV parsed, but the campaign-name column this scraper needs is absent. */
  | "campaign_column_missing";

/**
 * Thrown when the Quick Export could not be completed for a reason that is
 * about the automation, not about the data.
 *
 * `retryable` is deliberately conservative and currently `false` for every
 * reason: none of these is fixed by waiting, and a scheduler that retried them
 * on a timer would only produce a growing pile of identical failed jobs. It is
 * carried as data so a future supervised retry policy has something to decide
 * on rather than having to parse the message.
 */
export class CampaignExportUnavailableError extends Error {
  readonly reason: CampaignExportFailureReason;
  readonly retryable: boolean;

  constructor(reason: CampaignExportFailureReason, detail: string) {
    super(`Campaign export unavailable (${reason}): ${detail}`);
    this.name = "CampaignExportUnavailableError";
    this.reason = reason;
    this.retryable = false;
  }
}

/** Narrowing helper, so callers do not have to instanceof-check by hand. */
export function isCampaignExportUnavailable(
  error: unknown
): error is CampaignExportUnavailableError {
  return error instanceof CampaignExportUnavailableError;
}
