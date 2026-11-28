import type { Page } from "playwright";
import { readFileSync } from "node:fs";
import type { RawCampaignMetrics } from "./raw-campaign-metrics.js";
import { CampaignExportUnavailableError } from "./campaign-export-error.js";
import { raceWithAbort, throwIfAborted } from "./abortable.js";

// Meta's own internal instrumentation hook (found directly in the
// real page HTML, Sprint 5 troubleshooting 2026-08-08) -- not a
// generated atomic CSS class, much less likely to change on a
// routine deploy.
const EXPORT_BUTTON_SELECTOR = '[data-surface="/am/table/tool_bar/lib:quick-export-button"]';

/**
 * Meta's literal single-cell content for "this account and date range have
 * nothing to report". Confirmed directly against a real export (Sprint 5
 * troubleshooting, 2026-08-08/09).
 *
 * A named constant because it is now load-bearing in two places — the
 * whole-file check before the header is interpreted, and the in-loop guard — and
 * a typo in either would silently convert "empty account" into "failed
 * collection", which is the exact confusion this module exists to remove.
 */
const NO_DATA_SENTINEL = "No data available.";

// Exact column headers confirmed from a real exported CSV
// (2026-08-08, link-rate headers re-confirmed 2026-11), after enabling
// Link clicks, CTR (link click-through rate), CPC (cost per link click)
// (USD), Clicks (all), CPM, and Reach in Meta's "Customize columns" view.
// Copied verbatim -- not guessed. If Meta renames a column, this map
// is the one place to fix it.
// LINK clicks are the standard: `ctr`/`cpc` read the link-rate columns,
// never the "(all)" ones. `clicksAll` is kept only as a secondary KPI.
const COLUMN_LABELS = {
  scrapedLabel: "Campaign name",
  /**
   * Meta's own "Campaign ID" column. Read when the account's Customize columns
   * setup includes it, so a campaign can be matched by its stable Meta id
   * rather than by its current name. Absent on accounts that do not export it,
   * in which case `metaCampaignId` stays null and the collector falls back to
   * label matching.
   */
  metaCampaignId: "Campaign ID",
  impressions: "Impressions",
  clicks: "Link clicks",
  linkClicks: "Link clicks",
  clicksAll: "Clicks (all)",
  spend: "Amount spent (USD)",
  ctr: "CTR (link click-through rate)",
  cpc: "CPC (cost per link click) (USD)",
  cpm: "CPM (cost per 1,000 impressions) (USD)",
  reach: "Reach",
  frequency: "Frequency",
  uniqueClicks: "Unique clicks",
  uniqueCtr: "Unique CTR (all)",
  landingPageViews: "Landing page views",
  outboundClicks: "Outbound clicks",
  outboundCtr: "Outbound CTR",
  leads: "Leads",
  messagesStarted: "Messaging conversations started",
  messagesContacts: "Messaging conversations",
  results: "Results",
  costPerResult: "Cost per result",
  postReactions: "Post reactions",
  postComments: "Post comments",
  // Header names CONFIRMED from a real export (Phase 2B audit,
  // 2026-08-17); the VALUES' date format is still unverified, so these
  // are carried as opaque raw strings and never date-parsed. Missing
  // columns normalize to null.
  reportingFrom: "Reporting starts",
  reportingTo: "Reporting ends",
} as const;

// A real export (2026-11) uses the plural "Cost per results"; older
// exports use the singular. Both are accepted, in this order.
const COST_PER_RESULT_LABELS = ["Cost per results", "Cost per result"] as const;

export function findFirstColumnIndex(
  header: readonly string[],
  labels: readonly string[]
): number {
  for (const label of labels) {
    const index = header.indexOf(label);
    if (index !== -1) return index;
  }
  return -1;
}

/**
 * Minimal RFC4180-ish CSV parser (quoted fields, escaped "" quotes,
 * commas inside quotes). No dependency added for this -- Meta's
 * export is a simple, single-sheet CSV and this is a handful of
 * lines.
 */
export function parseCsv(content: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < content.length; i++) {
    const char = content[i];

    if (inQuotes) {
      if (char === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && content[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }

  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

/**
 * Switches the table view to "All ads" before exporting. Without
 * this, Meta defaults to a filtered view (e.g. "Active ads") that
 * excludes draft/paused campaigns -- confirmed directly (Sprint 5
 * troubleshooting, 2026-08-09): the export came back "No data
 * available." even though a real draft campaign existed, until this
 * tab was selected. Best-effort: if the tab isn't found (e.g. Meta
 * changes this UI, or a different view is already active), this logs
 * a warning and continues rather than failing the whole job over a
 * view-switch that may not even be necessary in that case.
 */
async function switchToAllAdsView(
  page: Page,
  signal?: AbortSignal
): Promise<void> {
  try {
    await page
      .getByRole("link", { name: "All ads", exact: true })
      .first()
      .click({ timeout: 15_000, signal });
    console.log('[Collector] switched to "All ads" view');
    // `page.waitForTimeout` takes no signal in Playwright 1.62, so the pause is
    // raced against the signal rather than replaced with a local timer: the real
    // call is kept, so production behaviour is unchanged, but a timed-out
    // collection is not parked here for two more seconds before it can release
    // its connection slot.
    await raceWithAbort(page.waitForTimeout(2000), signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    console.warn(
      '[Collector] could not find/click the "All ads" tab — continuing with whatever view is currently active'
    );
  }
}

/**
 * Clicks Meta's "Quick export" button, waits for the real file download, and
 * parses it into RawCampaignMetrics rows.
 *
 * Requires the ad account's Campaigns view to already have the columns in
 * COLUMN_LABELS enabled via "Customize columns" (a one-time, per-account setup
 * step). An OPTIONAL column that is absent leaves that field empty/null, which
 * MetricsParser normalises. The ONE structural requirement is the campaign-name
 * column: without it there is no campaign identity at all, so a missing one is a
 * failure rather than an empty result — see `CampaignExportUnavailableError`.
 *
 * EMPTY IS NOT FAILURE, AND FAILURE IS NOT EMPTY
 *
 * The single legitimate empty outcome is Meta's literal "No data available."
 * row, which is skipped and yields `[]`. Everything else that stops the export
 * from completing — a missing Quick-export control, a download that produced no
 * file, a CSV with no rows, a header without the campaign-name column — throws
 * `CampaignExportUnavailableError` so the orchestrator records a failed
 * `CollectorJob`. Returning `[]` for those was silent data loss reported as
 * success; the distinction is the whole reason that error type exists.
 *
 * WHAT IS LOGGED
 *
 * Shape only: byte count, parsed row count, header names, and how many rows
 * became campaigns. Never the CSV body, never per-campaign values. An export
 * contains client campaign names and spend, so this file's stdout lands in the
 * systemd journal; a full dump there is a client-data disclosure, and a
 * diagnostic that was explicitly marked temporary outlived its purpose.
 */
export async function scrapeCampaignTable(
  page: Page,
  downloadTimeoutMs = 90_000,
  signal?: AbortSignal
): Promise<RawCampaignMetrics[]> {
  throwIfAborted(signal);
  await switchToAllAdsView(page, signal);

  const exportButton = page.locator(EXPORT_BUTTON_SELECTOR);

  if ((await exportButton.count()) === 0) {
    throw new CampaignExportUnavailableError(
      "export_control_unavailable",
      "Meta's Quick export control was not present on the ad account report page. " +
        "Either Ads Manager did not load (not signed in, or a Meta-side error page) " +
        "or Meta changed this UI and the selector needs re-verifying against the real DOM."
    );
  }

  // Registered BEFORE the click, exactly as before: the download can arrive
  // before the click's promise resolves, and a listener attached afterwards
  // would miss the only event that matters.
  const downloadPromise = page.waitForEvent("download", {
    timeout: downloadTimeoutMs,
    signal,
  });
  // Observe the rejection from the moment the promise exists. If the click
  // below throws (page/context closed, abort, ...), control leaves this function
  // before `await downloadPromise` can attach a handler — and a download wait
  // that rejects afterwards would be an unhandled rejection that kills Node
  // before the orchestrator can mark the job failed. The late rejection is
  // swallowed here; a download failure that does reach the await still throws.
  downloadPromise.catch(() => undefined);
  await exportButton.first().click({ signal });
  console.log("[Collector] export requested, waiting for file...");

  const download = await downloadPromise;
  const filePath = await download.path();

  if (!filePath) {
    throw new CampaignExportUnavailableError(
      "download_not_produced",
      "Meta reported an export download but Playwright could not read a file from it. " +
        "Usually an account permission or export-quota problem on Meta's side."
    );
  }

  const csvContent = readFileSync(filePath, "utf-8");
  const rows = parseCsv(csvContent);

  // Shape only — see the "WHAT IS LOGGED" note above.
  const headerNames = rows.length > 0 ? rows[0] : [];
  console.log(
    `[Collector] export received: bytes=${Buffer.byteLength(csvContent, "utf8")} ` +
      `parsedRows=${rows.length} columns=${headerNames.length}`
  );
  if (headerNames.length > 0) {
    console.log(`[Collector] export columns: ${headerNames.join(", ")}`);
  }

  if (rows.length === 0) {
    throw new CampaignExportUnavailableError(
      "csv_structurally_invalid",
      `The downloaded export contained no parsable rows (${Buffer.byteLength(
        csvContent,
        "utf8"
      )} bytes). Meta does not produce an empty file for an account with no data — it produces a single "No data available." row — so this is a broken export, not an empty account.`
    );
  }

  // Meta's "nothing to report" file is a SINGLE cell and has NO header row at
  // all. It therefore has to be recognised here, before any header is
  // interpreted — the campaign-name column check below would otherwise read this
  // legitimate empty result as a CSV that is missing its columns, and report a
  // successful empty collection as a broken export. This is the one and only
  // legitimate empty outcome, and it stays `success`.
  if (rows.length === 1 && rows[0].length === 1 && rows[0][0] === NO_DATA_SENTINEL) {
    console.log("[Collector] Meta reported no data for this account and date range");
    return [];
  }

  const header = rows[0];
  const columnIndex = (label: string) => header.indexOf(label);

  const indices = {
    scrapedLabel: columnIndex(COLUMN_LABELS.scrapedLabel),
    metaCampaignId: columnIndex(COLUMN_LABELS.metaCampaignId),
    impressions: columnIndex(COLUMN_LABELS.impressions),
    clicks: columnIndex(COLUMN_LABELS.clicks),
    linkClicks: columnIndex(COLUMN_LABELS.linkClicks),
    clicksAll: columnIndex(COLUMN_LABELS.clicksAll),
    spend: columnIndex(COLUMN_LABELS.spend),
    ctr: columnIndex(COLUMN_LABELS.ctr),
    cpc: columnIndex(COLUMN_LABELS.cpc),
    cpm: columnIndex(COLUMN_LABELS.cpm),
    reach: columnIndex(COLUMN_LABELS.reach),
    frequency: columnIndex(COLUMN_LABELS.frequency),
    uniqueClicks: columnIndex(COLUMN_LABELS.uniqueClicks),
    uniqueCtr: columnIndex(COLUMN_LABELS.uniqueCtr),
    landingPageViews: columnIndex(COLUMN_LABELS.landingPageViews),
    outboundClicks: columnIndex(COLUMN_LABELS.outboundClicks),
    outboundCtr: columnIndex(COLUMN_LABELS.outboundCtr),
    leads: columnIndex(COLUMN_LABELS.leads),
    messagesStarted: columnIndex(COLUMN_LABELS.messagesStarted),
    messagesContacts: columnIndex(COLUMN_LABELS.messagesContacts),
    results: columnIndex(COLUMN_LABELS.results),
    costPerResult: findFirstColumnIndex(header, COST_PER_RESULT_LABELS),
    postReactions: columnIndex(COLUMN_LABELS.postReactions),
    postComments: columnIndex(COLUMN_LABELS.postComments),
    reportingFrom: columnIndex(COLUMN_LABELS.reportingFrom),
    reportingTo: columnIndex(COLUMN_LABELS.reportingTo),
  };

  if (indices.scrapedLabel === -1) {
    // The one structural requirement. Without a campaign name there is no
    // campaign to attach an InsightSnapshot to, so continuing would record a
    // successful collection that stored nothing.
    const present = header.join(", ");
    throw new CampaignExportUnavailableError(
      "campaign_column_missing",
      `The export CSV has no "${COLUMN_LABELS.scrapedLabel}" column (present: ${present}). ` +
        "This is an operator fix, not a code fix: add the column to this ad account's " +
        '"Customize columns" setup in Ads Manager.'
    );
  }

  const results: RawCampaignMetrics[] = [];
  let rowsWithoutLabel = 0;

  for (const row of rows.slice(1)) {
    // Meta prints a literal "No data available." single-column row
    // when the account/date-range has nothing to report -- not an
    // error, just genuinely empty. This is the ONLY legitimate empty
    // result, and it stays a successful collection with nothing to record.
    // The whole-file case is handled before the header is read (the file
    // has no header); this guard covers it appearing as a data row.
    if (row.length === 1 && row[0] === NO_DATA_SENTINEL) {
      continue;
    }

    const scrapedLabel = row[indices.scrapedLabel];
    // A single unlabelled row among labelled ones is tolerated so one bad row
    // cannot discard a whole export, but it is counted: a run that quietly drops
    // rows is exactly the kind of thing this logging exists to make visible.
    if (!scrapedLabel) {
      rowsWithoutLabel += 1;
      continue;
    }

    const field = (index: number) => (index >= 0 ? (row[index] ?? "") : "");
    // Like field(), but null when the column is missing entirely (an
    // absent optional column reads as null, an empty present column as
    // "" — the parser normalizes both to null).
    const fieldOrNull = (index: number) => (index >= 0 ? (row[index] ?? "") : null);

    results.push({
      scrapedLabel,
      // Meta's stable "Campaign ID", when this account exports it. It is the
      // campaign's real identity and is what lets a RENAME reuse the existing
      // Campaign row instead of forking it; accounts that do not export the
      // column leave this null and fall back to label matching.
      //
      // Only ever the raw string as exported — normalisation of Meta's ids is
      // MetricsParser's job, not this layer's.
      metaCampaignId: fieldOrNull(indices.metaCampaignId),
      reportingFrom: fieldOrNull(indices.reportingFrom),
      reportingTo: fieldOrNull(indices.reportingTo),
      impressions: field(indices.impressions),
      clicks: field(indices.clicks),
      linkClicks: field(indices.linkClicks),
      clicksAll: field(indices.clicksAll),
      spend: field(indices.spend),
      ctr: field(indices.ctr),
      cpc: field(indices.cpc),
      cpm: field(indices.cpm),
      reach: field(indices.reach),
      frequency: field(indices.frequency),
      uniqueClicks: field(indices.uniqueClicks),
      uniqueCtr: field(indices.uniqueCtr),
      landingPageViews: field(indices.landingPageViews),
      outboundClicks: field(indices.outboundClicks),
      outboundCtr: field(indices.outboundCtr),
      leads: field(indices.leads),
      messagesStarted: field(indices.messagesStarted),
      messagesContacts: field(indices.messagesContacts),
      results: field(indices.results),
      costPerResult: field(indices.costPerResult),
      postReactions: field(indices.postReactions),
      postComments: field(indices.postComments),
    });
  }

  // Counts and a yes/no only — never a campaign name or a metric value.
  console.log(
    `[Collector] parsed campaign rows=${results.length}` +
      (rowsWithoutLabel > 0 ? ` skippedRowsWithoutName=${rowsWithoutLabel}` : "") +
      ` metaCampaignIdColumn=${indices.metaCampaignId === -1 ? "absent" : "present"}`
  );

  return results;
}
