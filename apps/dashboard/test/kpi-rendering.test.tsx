import "./setup";
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import type { DashboardKpiKey } from "@repo/shared";
import { DEFAULT_VISIBLE_KPIS } from "@repo/shared";
import { KpiCards } from "@/components/dashboard/kpi-cards";
import { PeriodSelector } from "@/components/dashboard/period-selector";
import { CampaignPerformanceTable } from "@/components/dashboard/campaign-performance-table";

function emptyValues(keys: DashboardKpiKey[]): Record<DashboardKpiKey, number> {
  const values = {} as Record<DashboardKpiKey, number>;
  for (const key of keys) values[key] = 0;
  return values;
}

test("dashboard renders only the configured KPI cards", () => {
  const visible = ["spend", "ctr"] as DashboardKpiKey[];
  const html = renderToStaticMarkup(
    <KpiCards visibleKpis={visible} values={emptyValues(visible)} />
  );

  // Configured KPI labels are rendered...
  assert.ok(html.includes("هزینه تبلیغات"));
  assert.ok(html.includes("نرخ کلیک (CTR)"));
  // ...and KPIs that were NOT configured are absent.
  assert.ok(!html.includes("نمایش‌ها"));
  assert.ok(!html.includes("کلیک روی لینک"));
});

test("dashboard renders the default KPI set by default", () => {
  const visible = [...DEFAULT_VISIBLE_KPIS] as DashboardKpiKey[];
  const html = renderToStaticMarkup(
    <KpiCards visibleKpis={visible} values={emptyValues(visible)} />
  );

  for (const key of DEFAULT_VISIBLE_KPIS) {
    // Every default key's label must appear; "هزینه تبلیغات" is spend's label.
    assert.ok(html.includes("هزینه تبلیغات"), `missing spend card`);
    assert.ok(html.includes("نمایش‌ها"), `missing impressions card`);
    assert.ok(html.includes("کلیک‌ها"), `missing clicks card`);
    assert.ok(html.includes("کلیک روی لینک"), `missing linkClicks card`);
    assert.ok(html.includes("نرخ کلیک (CTR)"), `missing ctr card`);
    assert.ok(html.includes("هزینه به ازای کلیک (CPC)"), `missing cpc card`);
    assert.ok(html.includes("هزینه به ازای هزار نمایش (CPM)"), `missing cpm card`);
    break;
  }
});

test("campaign table renders only the configured KPI columns", () => {
  const visible = ["spend", "ctr"] as DashboardKpiKey[];
  const campaigns = [
    {
      campaignId: "c1",
      campaignName: "Campaign One",
      adAccountId: "a1",
      adAccountName: "Main Account",
      capturedAt: new Date("2026-01-01T00:00:00.000Z"),
      values: emptyValues(visible),
    },
  ];

  const html = renderToStaticMarkup(
    <CampaignPerformanceTable campaigns={campaigns} visibleKpis={visible} />
  );

  // Identity columns are always present.
  assert.ok(html.includes("نام کمپین"));
  assert.ok(html.includes("اکانت تبلیغاتی"));
  assert.ok(html.includes("Campaign One"));
  assert.ok(html.includes("Main Account"));

  // Only configured metric columns render.
  assert.ok(html.includes("هزینه تبلیغات"));
  assert.ok(html.includes("نرخ کلیک (CTR)"));
  assert.ok(!html.includes("نمایش‌ها"));
  assert.ok(!html.includes("کلیک روی لینک"));
  assert.ok(!html.includes("هزینه به ازای کلیک (CPC)"));
});

test("period selector renders the 7/30/90 whitelist and marks the active period", () => {
  const html = renderToStaticMarkup(<PeriodSelector current={30} />);

  assert.ok(html.includes("/dashboard?range=7"));
  assert.ok(html.includes("/dashboard?range=30"));
  assert.ok(html.includes("/dashboard?range=90"));
  assert.ok(html.includes("۷ روز"));
  assert.ok(html.includes("۳۰ روز"));
  assert.ok(html.includes("۹۰ روز"));

  // The period switcher is navigation (links to /dashboard?range=…), not a
  // tab panel, so the selected period is marked with aria-current="page"
  // rather than aria-selected. Exactly one link is current.
  const activeCount = html.split('aria-current="page"').length - 1;
  assert.equal(activeCount, 1);

  // It must NOT expose tab semantics: there is no tabpanel to move to.
  assert.equal(html.includes('role="tablist"'), false);
  assert.equal(html.includes('role="tab"'), false);
});

test("kpi cards render positive, negative, and unavailable period changes", () => {
  const values = emptyValues(["spend", "impressions"]);

  const positive = renderToStaticMarkup(
    <KpiCards
      visibleKpis={["spend"]}
      values={values}
      changes={{ spend: 15 } as Record<DashboardKpiKey, number | null>}
    />
  );
  assert.ok(positive.includes("▲"), "the visual glyph is kept");
  // Persian digits — the raw `{delta}%` that used to render "15%" is gone.
  assert.ok(positive.includes("۱۵%"));
  assert.equal(positive.includes(">15%"), false, "never Latin digits in a fa card");
  assert.ok(positive.includes("نسبت به دوره قبل"));
  // Direction is TEXT, not only glyph + colour.
  assert.ok(positive.includes("افزایش"));
  assert.equal(positive.includes("کاهش"), false);

  const negative = renderToStaticMarkup(
    <KpiCards
      visibleKpis={["spend"]}
      values={values}
      changes={{ spend: -12.34 } as Record<DashboardKpiKey, number | null>}
    />
  );
  assert.ok(negative.includes("▼"));
  assert.ok(negative.includes("۱۲٫۳%"), "rounding to 1 decimal is unchanged, digits are localized");
  assert.ok(negative.includes("کاهش"));
  assert.equal(negative.includes("افزایش"), false);

  // null → comparison unavailable/untrustworthy → a MEANINGFUL state, never a
  // trend arrow and never a bare em dash.
  const na = renderToStaticMarkup(
    <KpiCards
      visibleKpis={["spend", "impressions"]}
      values={values}
      changes={{ spend: null } as Record<DashboardKpiKey, number | null>}
    />
  );
  assert.ok(na.includes("بدون مقایسه"), "the no-comparison state says so");
  assert.ok(na.includes("—"), "the em dash is kept as the visual mark");
  assert.equal(na.includes("▲"), false);
  assert.equal(na.includes("▼"), false);
});

test("kpi trend direction is available as text in English", () => {
  const values = emptyValues(["spend"]);

  const up = renderToStaticMarkup(
    <KpiCards
      visibleKpis={["spend"]}
      values={values}
      changes={{ spend: 15 } as Record<DashboardKpiKey, number | null>}
      lang="en"
    />
  );
  assert.ok(up.includes("15%"));
  assert.ok(up.includes("up"));
  assert.ok(up.includes("vs previous period"));

  const down = renderToStaticMarkup(
    <KpiCards
      visibleKpis={["spend"]}
      values={values}
      changes={{ spend: -12.34 } as Record<DashboardKpiKey, number | null>}
      lang="en"
    />
  );
  assert.ok(down.includes("12.3%"));
  assert.ok(down.includes("down"));

  const na = renderToStaticMarkup(
    <KpiCards
      visibleKpis={["spend"]}
      values={values}
      changes={{ spend: null } as Record<DashboardKpiKey, number | null>}
      lang="en"
    />
  );
  assert.ok(na.includes("no comparison"));
  assert.equal(na.includes("Persian"), false);
});

test("kpi trend glyph stays decorative and no aria-label is used on the chip", () => {
  const html = renderToStaticMarkup(
    <KpiCards
      visibleKpis={["spend"]}
      values={emptyValues(["spend"])}
      changes={{ spend: 15 } as Record<DashboardKpiKey, number | null>}
    />
  );
  // The glyph is an echo of the word next to it, so it must stay hidden.
  const glyph = html.slice(html.indexOf("▲") - 200, html.indexOf("▲"));
  assert.ok(glyph.includes('aria-hidden="true"'), "▲ must remain aria-hidden");
  // Direction must NOT depend on an aria-label: those are unreliable on a
  // non-interactive wrapper and hide the visible text from some readers.
  assert.equal(html.includes('aria-label='), false, "no aria-label on the trend chip");
  // data-direction is a styling/debug hook, not an ARIA state — that is fine
  // only because the direction is ALSO present as text.
  assert.ok(html.includes('data-direction="up"'));
});

test("kpi polarity is untouched: direction still follows the sign of the change", () => {
  const values = emptyValues(["cpc"]);

  // A rising cost-per-click is still reported as "up" with a positive tone.
  // Phase 6 deliberately does not decide whether that is good.
  const risingCost = renderToStaticMarkup(
    <KpiCards
      visibleKpis={["cpc"]}
      values={values}
      changes={{ cpc: 8 } as Record<DashboardKpiKey, number | null>}
    />
  );
  assert.ok(risingCost.includes('data-direction="up"'));
  assert.ok(risingCost.includes("افزایش"));
  assert.ok(risingCost.includes("bg-"), "a tone wash is still applied");
  assert.equal(risingCost.includes("کاهش"), false);

  // And a falling one still reports "down".
  const fallingCost = renderToStaticMarkup(
    <KpiCards
      visibleKpis={["cpc"]}
      values={values}
      changes={{ cpc: -8 } as Record<DashboardKpiKey, number | null>}
    />
  );
  assert.ok(fallingCost.includes('data-direction="down"'));
  assert.ok(fallingCost.includes("کاهش"));
});