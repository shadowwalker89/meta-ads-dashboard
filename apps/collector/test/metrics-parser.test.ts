import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseLocalizedNumber } from "../src/number-normalizer.js";
import { MetricsParser } from "../src/metrics-parser.js";
import { findFirstColumnIndex, parseCsv } from "../src/meta-ads-scraper.js";
import { formatReportingDate, parseReportingDate } from "@repo/shared";

test("parseLocalizedNumber: English thousands separator", () => {
  assert.equal(parseLocalizedNumber("1,234"), 1234);
});

test("parseLocalizedNumber: Persian thousands separator", () => {
  assert.equal(parseLocalizedNumber("۱٬۲۳۴"), 1234);
});

test("parseLocalizedNumber: English thousands + decimal", () => {
  assert.equal(parseLocalizedNumber("12,345.67"), 12345.67);
});

test("parseLocalizedNumber: Persian thousands + decimal", () => {
  assert.equal(parseLocalizedNumber("۱۲٬۳۴۵٫۶۷"), 12345.67);
});

test("parseLocalizedNumber: USD currency", () => {
  assert.equal(parseLocalizedNumber("$45.00"), 45);
});

test("parseLocalizedNumber: USD currency with thousands", () => {
  assert.equal(parseLocalizedNumber("$1,234.56"), 1234.56);
});

test("parseLocalizedNumber: European currency (comma decimal)", () => {
  assert.equal(parseLocalizedNumber("€45,00"), 45);
});

test("parseLocalizedNumber: European currency (dot thousands, comma decimal)", () => {
  assert.equal(parseLocalizedNumber("€1.234,56"), 1234.56);
});

test("parseLocalizedNumber: plain decimal, no currency", () => {
  assert.equal(parseLocalizedNumber("45.00"), 45);
});

test("parseLocalizedNumber: English percentage", () => {
  assert.equal(parseLocalizedNumber("12.3%"), 12.3);
});

test("parseLocalizedNumber: Persian percentage", () => {
  assert.equal(parseLocalizedNumber("۱۲٫۳٪"), 12.3);
});

test("parseLocalizedNumber: dash returns null", () => {
  assert.equal(parseLocalizedNumber("-"), null);
});

test("parseLocalizedNumber: N/A returns null", () => {
  assert.equal(parseLocalizedNumber("N/A"), null);
});

test("parseLocalizedNumber: empty string returns null", () => {
  assert.equal(parseLocalizedNumber(""), null);
});

test("MetricsParser: converts a full RawCampaignMetrics row", () => {
  const parser = new MetricsParser();
  const result = parser.parse({
    scrapedLabel: "Summer Sale",
    metaCampaignId: "123456789012",
    reportingFrom: "2026-08-01",
    reportingTo: "2026-08-31",
    impressions: "۱۲٬۳۴۵",
    clicks: "1,234",
    linkClicks: "987",
    spend: "$1,234.56",
    ctr: "12.3%",
    cpc: "$0.45",
    cpm: "€1234.56",
    reach: "-",
    frequency: "2.22",
    clicksAll: "1,500",
    uniqueClicks: "1,100",
    uniqueCtr: "10.1%",
    landingPageViews: "800",
    outboundClicks: "700",
    outboundCtr: "8.8%",
    leads: "45",
    messagesStarted: "12",
    messagesContacts: "10",
    results: "45",
    costPerResult: "$27.43",
    postReactions: "300",
    postComments: "25",
  });

  assert.equal(result.impressions, 12345);
  assert.equal(result.clicks, 1234);
  assert.equal(result.linkClicks, 987);
  assert.equal(result.spend, 1234.56);
  assert.equal(result.ctr, 12.3);
  assert.equal(result.cpc, 0.45);
  assert.equal(result.cpm, 1234.56);
  // "-" has no value → parseLocalizedNumber returns null →
  // MetricsParser coerces to 0 (Domain Model field is non-nullable).
  assert.equal(result.reach, 0);
  assert.equal(result.frequency, 2.22);
  assert.equal(result.clicksAll, 1500);
  assert.equal(result.uniqueClicks, 1100);
  assert.equal(result.uniqueCtr, 10.1);
  assert.equal(result.landingPageViews, 800);
  assert.equal(result.outboundClicks, 700);
  assert.equal(result.outboundCtr, 8.8);
  assert.equal(result.leads, 45);
  assert.equal(result.messagesStarted, 12);
  assert.equal(result.messagesContacts, 10);
  assert.equal(result.results, 45);
  assert.equal(result.costPerResult, 27.43);
  assert.equal(result.postReactions, 300);
  assert.equal(result.postComments, 25);

  // Boundary fields are preserved VERBATIM as raw strings — never
  // date-parsed, never inferred from capturedAt, even when present
  // (their serialization is unverified).
  assert.equal(result.metaCampaignId, "123456789012");
  assert.equal(result.reportingFrom, "2026-08-01");
  assert.equal(result.reportingTo, "2026-08-31");
});

test("MetricsParser: parseCsvRow maps a real Meta export row", () => {
  const parser = new MetricsParser();
  const result = parser.parseCsvRow({
    "Campaign name": "Iraq Lead Campaign",
    "Campaign ID": "987654321012345",
    Delivery: "Active",
    Results: "150",
    "Amount spent": "500",
    Impressions: "100000",
    Reach: "45000",
    Frequency: "2.22",
    "Link clicks": "2500",
    "Clicks (all)": "3000",
    "Unique clicks": "2600",
    "CTR (all)": "3",
    "Unique CTR": "2.6",
    "CPC (cost per link click)": "0.2",
    CPM: "5",
    "Landing page views": "1800",
    "Outbound clicks": "1700",
    "Outbound CTR": "1.7",
    Leads: "150",
    "Cost per result": "3.33",
    "Post reactions": "2000",
    "Post comments": "340",
  });

  assert.equal(result.scrapedLabel, "Iraq Lead Campaign");
  assert.equal(result.metaCampaignId, "987654321012345");
  assert.equal(result.impressions, 100000);
  assert.equal(result.reach, 45000);
  assert.equal(result.frequency, 2.22);
  assert.equal(result.spend, 500);
  assert.equal(result.clicks, 2500);
  assert.equal(result.clicksAll, 3000);
  assert.equal(result.linkClicks, 2500);
  assert.equal(result.uniqueClicks, 2600);
  // "CTR (all)" is ignored: with no link-rate column, ctr/cpc are derived
  // from the stored counts (2500 / 100000 * 100, 500 / 2500).
  assert.equal(result.ctr, 2.5);
  assert.equal(result.uniqueCtr, 2.6);
  assert.equal(result.cpc, 0.2);
  assert.equal(result.cpm, 5);
  assert.equal(result.landingPageViews, 1800);
  assert.equal(result.outboundClicks, 1700);
  assert.equal(result.outboundCtr, 1.7);
  assert.equal(result.leads, 150);
  assert.equal(result.results, 150);
  assert.equal(result.costPerResult, 3.33);
  assert.equal(result.postReactions, 2000);
  assert.equal(result.postComments, 340);
  // No messaging columns in the export → normalized to 0.
  assert.equal(result.messagesStarted, 0);
  assert.equal(result.messagesContacts, 0);
});

test("MetricsParser: parseCsvRow normalizes header case/space/punctuation", () => {
  const parser = new MetricsParser();
  const result = parser.parseCsvRow({
    "  CAMPAIGN name ": "Normalized Header",
    "amount spent (usd)": "25",
    "  CTR (LINK click-through rate)  ": "4.5%",
    "Link  Clicks": "50",
    Clicks: "60",
  });

  assert.equal(result.scrapedLabel, "Normalized Header");
  assert.equal(result.spend, 25);
  assert.equal(result.ctr, 4.5);
  assert.equal(result.clicks, 50);
  assert.equal(result.linkClicks, 50);
  assert.equal(result.clicksAll, 60);
});

test("MetricsParser: parseCsvRow with only a subset of columns", () => {
  const parser = new MetricsParser();
  const result = parser.parseCsvRow({
    "Campaign name": "Partial Row",
    Impressions: "1,000",
  });

  assert.equal(result.scrapedLabel, "Partial Row");
  assert.equal(result.impressions, 1000);
  assert.equal(result.spend, 0);
  assert.equal(result.clicks, 0);
});

test("MetricsParser: parses the real fixture CSV end-to-end", () => {
  const csvPath = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "meta-campaign-export.csv");
  const rows = parseCsv(readFileSync(csvPath, "utf-8"));
  assert.ok(rows.length >= 2, "fixture CSV should have a header + at least one row");

  const header = rows[0];
  const dataRow = rows[1];
  const rowObject: Record<string, string> = {};
  for (let i = 0; i < header.length; i++) {
    rowObject[header[i]] = dataRow[i] ?? "";
  }

  const parser = new MetricsParser();
  const result = parser.parseCsvRow(rowObject);

  assert.equal(result.scrapedLabel, "Iraq Lead Campaign");
  assert.equal(result.metaCampaignId, "987654321012345");
  assert.equal(result.impressions, 100000);
  assert.equal(result.reach, 45000);
  assert.equal(result.frequency, 2.22);
  assert.equal(result.spend, 500);
  assert.equal(result.clicks, 2500);
  assert.equal(result.clicksAll, 3000);
  assert.equal(result.leads, 150);
  assert.equal(result.landingPageViews, 1800);

  // The fixture has NO "Reporting starts"/"Reporting ends" columns → the
  // parser must leave them null, and must NOT infer any date bounds.
  assert.equal(result.reportingFrom, null);
  assert.equal(result.reportingTo, null);
});

test("MetricsParser: empty reporting-window cells normalize to null, never inferred", () => {
  const parser = new MetricsParser();

  // Columns present in the CSV but empty ("-", "" are the real-world
  // "no value" markers) → null, and nothing is derived from capturedAt.
  const emptyCells = parser.parseCsvRow({
    "Campaign name": "No Window",
    "Reporting starts": "",
    "Reporting ends": "-",
  });
  assert.equal(emptyCells.reportingFrom, null);
  assert.equal(emptyCells.reportingTo, null);

  // Absent columns entirely → same result via the parse() entry point.
  const absent = parser.parse({
    scrapedLabel: "No Window",
    metaCampaignId: null,
    reportingFrom: null,
    reportingTo: null,
    impressions: "0",
    clicks: "0",
    linkClicks: "0",
    spend: "0",
    ctr: "0",
    cpc: "0",
    cpm: "0",
    reach: "0",
    frequency: "0",
    clicksAll: "0",
    uniqueClicks: "0",
    uniqueCtr: "0",
    landingPageViews: "0",
    outboundClicks: "0",
    outboundCtr: "0",
    leads: "0",
    messagesStarted: "0",
    messagesContacts: "0",
    results: "0",
    costPerResult: "0",
    postReactions: "0",
    postComments: "0",
  });
  assert.equal(absent.reportingFrom, null);
  assert.equal(absent.reportingTo, null);
  assert.equal(absent.metaCampaignId, null);
});

test("parseLocalizedNumber strict mode: 1-8 fractional digits stay decimals", () => {
  const cases = [
    ["0.1", 0.1],
    ["0.12", 0.12],
    ["0.123", 0.123],
    ["0.1234", 0.1234],
    ["0.12345", 0.12345],
    ["0.123456", 0.123456],
    ["0.1234567", 0.1234567],
    ["0.12345678", 0.12345678],
    ["0.01597", 0.01597],
    ["2.416156", 2.416156],
  ] as const;
  for (const [raw, expected] of cases) {
    assert.equal(parseLocalizedNumber(raw, { strict: true }), expected, raw);
  }
});

test("parseLocalizedNumber strict mode: comma is thousands, dot is decimal", () => {
  assert.equal(parseLocalizedNumber("1,234.56", { strict: true }), 1234.56);
  assert.equal(parseLocalizedNumber("1,234", { strict: true }), 1234);
  assert.equal(parseLocalizedNumber("45,00", { strict: true }), 4500);
});

test("parseLocalizedNumber strict mode: negative values", () => {
  assert.equal(parseLocalizedNumber("-0.01597", { strict: true }), -0.01597);
  assert.equal(parseLocalizedNumber("-1,234.56", { strict: true }), -1234.56);
});

test("parseLocalizedNumber strict mode: Persian/Arabic-Indic digits still normalize", () => {
  assert.equal(parseLocalizedNumber("۱٬۲۳۴٫۵۶", { strict: true }), 1234.56);
  assert.equal(parseLocalizedNumber("٠٫٠١٥٩٧", { strict: true }), 0.01597);
});

test("parseLocalizedNumber strict mode: empty markers stay null", () => {
  for (const raw of ["", "-", "—", "–", "n/a", "N/A", null, undefined]) {
    assert.equal(parseLocalizedNumber(raw, { strict: true }), null, String(raw));
  }
});

test("parseLocalizedNumber default mode is unchanged", () => {
  assert.equal(parseLocalizedNumber("€1.234,56"), 1234.56);
  assert.equal(parseLocalizedNumber("€45,00"), 45);
  assert.equal(parseLocalizedNumber("12.3%"), 12.3);
});

test("MetricsParser: machine-generated Meta export row keeps full decimal precision", () => {
  const csvPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "fixtures",
    "meta-export-machine-decimals.csv"
  );
  const rows = parseCsv(readFileSync(csvPath, "utf-8"));
  assert.equal(rows[0].length, 31, "fixture header should have all 31 columns");

  const header = rows[0];
  const dataRow = rows[1];
  const rowObject: Record<string, string> = {};
  for (let i = 0; i < header.length; i++) {
    rowObject[header[i]] = dataRow[i] ?? "";
  }
  assert.equal(rowObject["Cost per results"], "0.17833333");

  const result = new MetricsParser().parseCsvRow(rowObject);

  assert.equal(result.scrapedLabel, "Fixture Campaign A");
  assert.equal(result.metaCampaignId, "120253000000000001");
  assert.equal(result.impressions, 2773);
  assert.equal(result.reach, 2638);
  assert.equal(result.clicks, 37);
  assert.equal(result.linkClicks, 37);
  assert.equal(result.clicksAll, 67);
  assert.equal(result.spend, 1.07);
  assert.equal(result.results, 6);
  assert.equal(result.costPerResult, 0.17833333);
  // The real export carries BOTH "(all)" and link-based CTR/CPC columns.
  // LINK clicks are the standard, so ctr/cpc must read the link columns —
  // never the "(all)" ones, even though those appear earlier in the header.
  assert.equal(result.ctr, 1.334295);
  assert.equal(result.cpc, 0.028919);
  assert.equal(result.cpm, 0.385864);
  assert.equal(result.frequency, 1.051175);
  assert.equal(formatReportingDate(parseReportingDate(result.reportingFrom)), "2026-10-29");
  assert.equal(formatReportingDate(parseReportingDate(result.reportingTo)), "2026-11-27");

  assert.equal(result.rawPayload.ctr, "1.334295");
  assert.equal(result.rawPayload.costPerResult, "0.17833333");
  assert.equal(result.rawPayload.reportingFrom, "10/29/2026");
});

test("MetricsParser: derives link CTR/CPC from counts when link columns are missing", () => {
  const parser = new MetricsParser();

  // No "CTR (link click-through rate)" / "CPC (cost per link click) (USD)"
  // columns here. The "(all)" columns MUST be ignored, not used as a
  // silent substitute: ctr/cpc are derived from the stored link counts.
  const result = parser.parseCsvRow({
    "Campaign name": "Derived Link Rates",
    Impressions: "100000",
    "Link clicks": "2500",
    "Clicks (all)": "3000",
    "Amount spent (USD)": "500",
    "CTR (all)": "3",
    "CPC (all) (USD)": "0.5",
  });

  assert.equal(result.ctr, (2500 / 100000) * 100);
  assert.equal(result.cpc, 500 / 2500);
  assert.equal(result.clicksAll, 3000);

  // Zero denominators yield 0 rather than NaN/Infinity.
  const noDelivery = parser.parseCsvRow({
    "Campaign name": "No Delivery",
    Impressions: "0",
    "Link clicks": "0",
    "Amount spent (USD)": "0",
  });
  assert.equal(noDelivery.ctr, 0);
  assert.equal(noDelivery.cpc, 0);
});

test("scraper: Cost per results and Cost per result both resolve", () => {
  const plural = ["Cost per results", "Impressions"];
  const singular = ["Cost per result", "Impressions"];
  const labels = ["Cost per results", "Cost per result"];

  assert.equal(findFirstColumnIndex(plural, labels), 0);
  assert.equal(findFirstColumnIndex(singular, labels), 0);
  assert.equal(findFirstColumnIndex(["Reach"], labels), -1);
});
