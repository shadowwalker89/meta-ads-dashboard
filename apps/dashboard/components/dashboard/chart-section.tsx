"use client";

import { useId, useState } from "react";
import { cn } from "@/lib/utils";
import type { DashboardKpiKey } from "@repo/shared";
import type { ClientCampaignKpi } from "@/lib/client-kpis";
import type { ReportingPeriod } from "@/lib/dashboard-period";
import { formatKpiValue } from "@/lib/kpi-format";
import {
  CHART_METRICS,
  buildCampaignChartRows,
  getChartMetricLabel,
  barWidthPercent,
} from "@/lib/campaign-chart";
import { useDashboardLang } from "@/components/layout/language-provider";
import { Region, RegionHeader } from "@/components/ui/region";
import { StateBlock } from "@/components/ui/state-block";
import { periodLabel, tpl } from "@/lib/i18n/strings";

/**
 * Campaign comparison — a RANKED CONCENTRATION readout.
 *
 * ── What changed and why ─────────────────────────────────────────────────
 * The previous chart drew each campaign's raw value as a bar scaled to the
 * largest campaign. That answers "how big is the biggest one" and nothing
 * else: every bar is measured against a different implicit zero, the reader
 * has to do the division, and a 40%-concentrated account looks identical to a
 * perfectly even one.
 *
 * This version keeps the SAME honest data contract — each row is a campaign's
 * latest cumulative reading inside the selected window, values arrive priced
 * from the authorized dashboard read, nothing is fetched, re-priced or
 * fabricated — and changes only the READING:
 *
 *   1. the leader is called out separately, at display scale, because
 *      "one campaign is most of my spend" is the single most useful fact on
 *      the page;
 *   2. every row carries its SHARE OF TOTAL, so concentration is legible
 *      without arithmetic;
 *   3. the bar is scaled against the total, not against the maximum, so bar
 *      length and share are the same quantity and the rank is trustworthy.
 *
 * A share scale would make a flat 5×20% account look identical to a
 * 50/40/10 one at a glance; the share label is what carries the difference,
 * so both are present.
 *
 * Semantics: the metric switcher swaps which single series is DRAWN — it has
 * no tabpanel and no `aria-controls` target, so it stays a toggle-button
 * group (`role="group"` + `aria-pressed`), never a tablist.
 */
export function ChartSection({
  campaigns,
  availableMetrics,
  period,
}: {
  campaigns: ClientCampaignKpi[];
  availableMetrics: DashboardKpiKey[];
  period: ReportingPeriod;
}) {
  const { lang, strings: t } = useDashboardLang();
  const [selectedMetric, setSelectedMetric] = useState<DashboardKpiKey>(
    availableMetrics[0] ?? CHART_METRICS[0]
  );
  const captionId = useId();

  const rows = buildCampaignChartRows(campaigns, selectedMetric);
  const totalValue = rows.reduce((sum, row) => sum + row.value, 0);
  const leader = rows[0];
  const leaderShare =
    leader && totalValue > 0 ? (leader.value / totalValue) * 100 : null;

  /**
   * CONCENTRATION — the fewest leading campaigns that reach 80% of the
   * total, walking the descending rows. This is pure arithmetic over the
   * SAME priced rows the list renders: no fetch, no re-pricing, no
   * fabricated series.
   *
   * It is the fact the ranked list cannot state on its own. The list answers
   * "how big is each campaign"; this answers "how few campaigns are most of
   * it" — which is the question an advertiser actually asks before raising
   * or shifting budget.
   */
  const CONCENTRATION_TARGET = 80;
  let cumulative = 0;
  let concentrationCount = 0;
  for (const row of rows) {
    cumulative += row.value;
    concentrationCount += 1;
    if (totalValue > 0 && cumulative / totalValue >= CONCENTRATION_TARGET / 100) break;
  }
  const concentrationShare =
    totalValue > 0 && concentrationCount > 0
      ? Math.min(100, (cumulative / totalValue) * 100)
      : null;

  const metricLabel = getChartMetricLabel(selectedMetric, lang);

  return (
    <Region variant="surface">
      <div data-slot="chart-section" className="flex min-w-0 flex-col gap-(--s-4)">
        <RegionHeader
          headingLevel={2}
          title={t.chartTitle}
          description={tpl(t.chartDescription, {
            period: periodLabel(period, lang),
          })}
          actions={
            rows.length > 0 ? (
              <div className="flex flex-col items-end gap-(--s-05)">
                <span className="text-t-2 text-ink-2">
                  {tpl(t.chartTotalLabel, { metric: metricLabel })}
                </span>
                <span className="text-t1 font-semibold tabular-nums text-ink">
                  {formatKpiValue(selectedMetric, totalValue, lang)}
                </span>
              </div>
            ) : null
          }
        />

        {availableMetrics.length === 0 ? (
          <StateBlock description={t.chartNoMetric} role={null} />
        ) : campaigns.length === 0 ? (
          <StateBlock description={t.chartNoData} />
        ) : (
          <>
            {/* Metric switcher: the segmented control the period selector
                also uses, so the two read as siblings. */}
            <div
              role="group"
              aria-label={t.chartMetricAria}
              className="inline-flex w-fit max-w-full items-center gap-(--s-1) overflow-x-auto rounded-(--r-md) border border-rule bg-sunken p-(--s-1)"
            >
              {availableMetrics.map((metric) => {
                const active = metric === selectedMetric;
                return (
                  <button
                    key={metric}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSelectedMetric(metric)}
                    className={cn(
                      "shrink-0 rounded-(--r-sm) px-(--s-3) py-(--s-1) text-t-2 font-medium transition-colors",
                      active
                        ? "bg-surface text-ink shadow-(--elev-1)"
                        : "text-ink-2 hover:text-ink"
                    )}
                  >
                    {getChartMetricLabel(metric, lang)}
                  </button>
                );
              })}
            </div>

            {/*
              THE FOCAL POINT. The leader gets its own readout: label at
              micro size, value at display size, share stated in words. It is
              the one number on the page that gets --t2, which is why the
              rest of the chart can stay quiet.
            */}
            {leader && totalValue > 0 ? (
              <figure
                data-slot="chart-leader"
                aria-labelledby={captionId}
                className="flex min-w-0 flex-col gap-(--s-3) rounded-(--r-md) border border-rule-strong bg-sunken p-(--s-4)"
              >
                {/*
                  The leader NAME is promoted because it identifies what the
                  concentration figure below is about. Its VALUE is NOT
                  repeated here — the ranked list prints it, and printing it
                  twice is what made this callout redundant.
                */}
                <figcaption
                  id={captionId}
                  className="flex min-w-0 flex-col gap-(--s-05)"
                >
                  <span className="text-t-2 text-ink-2">{t.chartLeaderShare}</span>
                  <span className="text-t-2 font-semibold tabular-nums text-ink">
                    {formatShare(leaderShare, lang)}
                  </span>
                  <span className="truncate text-t-2 font-medium text-brand">
                    {leader.label}
                  </span>
                </figcaption>

                {/* Concentration bar: leader vs everything else, one rule. */}
                <div
                  data-slot="chart-share"
                  className="flex h-(--s-3) w-full min-w-0 overflow-hidden rounded-(--r-sm) bg-sunken"
                  role="img"
                  aria-label={tpl(t.chartBarsAriaLabel, { metric: metricLabel })}
                >
                  <div
                    className="h-full bg-brand"
                    style={{ width: `${leaderShare ?? 0}%` }}
                  />
                  <div className="h-full flex-1 bg-rule" />
                </div>

                {/*
                  The concentration sentence: "top N campaigns = X% of total".
                  This is the NEW information the ranked list cannot state.
                */}
                {concentrationShare !== null ? (
                  <p
                    data-slot="chart-concentration"
                    className="text-t-2 text-ink-2"
                  >
                    {tpl(t.chartConcentration, {
                      count: formatCount(concentrationCount, lang),
                      share: formatShare(concentrationShare, lang),
                      metric: metricLabel,
                    })}
                  </p>
                ) : null}
              </figure>
            ) : null}

            {/* Ranked remainder. The leader row is not repeated here. */}
            <ol
              data-slot="chart-bars"
              className="flex min-w-0 flex-col"
              aria-label={tpl(t.chartBarsAriaLabel, { metric: metricLabel })}
            >
              {rows.map((row, index) => {
                const share = totalValue > 0 ? (row.value / totalValue) * 100 : 0;
                return (
                  <li
                    key={row.label}
                    className="flex items-center gap-(--s-3) border-b border-rule-faint py-(--s-2) last:border-b-0"
                  >
                    <span className="num w-5 shrink-0 text-t-2 tabular-nums text-ink-2">
                      {index + 1}
                    </span>
                    <span
                      className="min-w-0 flex-1 truncate text-t-1 text-ink"
                      title={row.label}
                    >
                      {row.label}
                    </span>
                    <div className="h-(--s-2) w-[22%] min-w-12 shrink-0 overflow-hidden rounded-(--r-sm) bg-sunken">
                      <div
                        className="h-full rounded-(--r-sm) bg-brand"
                        style={{ width: `${barWidthPercent(row.value, leader?.value ?? 0)}%` }}
                      />
                    </div>
                    {/*
                      The share column is omitted for the LEADER only: the
                      concentration readout above already states it, and
                      printing it twice is redundancy, not emphasis. Every
                      other row keeps its share, so the column stays aligned.
                    */}
                    {index > 0 ? (
                      <span className="w-14 shrink-0 text-end text-t-2 tabular-nums text-ink-2">
                        <bdi className="num">{formatShare(share, lang)}</bdi>
                      </span>
                    ) : null}
                    <span className="w-20 shrink-0 text-end text-t-1 font-semibold tabular-nums text-ink">
                      <bdi className="num">
                        {formatKpiValue(selectedMetric, row.value, lang)}
                      </bdi>
                    </span>
                  </li>
                );
              })}
            </ol>
          </>
        )}
      </div>
    </Region>
  );
}

/** Localized integer count (campaign count in the concentration sentence). */
function formatCount(count: number, lang: "fa" | "en"): string {
  const numerals = String(count);
  return lang === "fa"
    ? numerals.replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)])
    : numerals;
}

/** Share-of-total, always with a visible % so the scale is never implied. */
function formatShare(share: number | null, lang: "fa" | "en"): string {
  if (share === null) return "—";
  const rounded = Math.round(share * 10) / 10;
  const numerals =
    lang === "fa"
      ? String(rounded).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)])
      : String(rounded);
  return `${numerals}%`;
}