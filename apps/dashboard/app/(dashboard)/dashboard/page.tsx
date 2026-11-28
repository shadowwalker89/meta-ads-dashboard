import {
  AlertTriangle,
  Clock,
  Inbox,
  SlidersHorizontal,
  UserRound,
} from "lucide-react";
import { requirePageAccess } from "@/lib/access";
import { getClientDashboardData } from "@/lib/client-dashboard-data";
import { getClientKpiConfiguration } from "@/lib/kpi-config";
import {
  DEFAULT_REPORTING_PERIOD,
  isReportingPeriod,
  reportingRangeForDays,
  type ReportingPeriod,
} from "@/lib/dashboard-period";
import { AccessError } from "@/lib/access";
import { KpiCards } from "@/components/dashboard/kpi-cards";
import { PeriodSelector } from "@/components/dashboard/period-selector";
import { CampaignPerformanceTable } from "@/components/dashboard/campaign-performance-table";
import { ChartSection } from "@/components/dashboard/chart-section";
import { AdvancedReportingSection } from "@/components/dashboard/advanced-reporting-section";
import { DataExportButton } from "@/components/dashboard/data-export-button";
import { Region, RegionHeader } from "@/components/ui/region";
import { StateBlock } from "@/components/ui/state-block";
import { getClientPackageFeatures } from "@/lib/package-features";
import { resolveChartableMetrics } from "@/lib/campaign-chart";
import { getDashboardLanguage } from "@/lib/i18n/language";
import { DASHBOARD_STRINGS, tpl } from "@/lib/i18n/strings";
import {
  formatDateTime,
  formatNumber,
  formatRange,
} from "@/lib/i18n/format";

/**
 * `?range=` arrives as a STRING, so it is normalized to the numeric
 * `ReportingPeriod` here. `isReportingPeriod` is a type GUARD — it
 * validates but does not convert — so passing the raw string through made
 * `current` a string like "90" while the selector compares it against the
 * NUMBER 90. Every non-default period therefore rendered with no active
 * chip. `Number()` before the guard keeps the guard as the authority on
 * what is allowed while guaranteeing a number downstream.
 */
function resolveReportingPeriod(value: unknown): ReportingPeriod {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_REPORTING_PERIOD;
  }
  const candidate = typeof value === "string" ? Number(value) : value;
  return isReportingPeriod(candidate) ? candidate : DEFAULT_REPORTING_PERIOD;
}

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  const user = await requirePageAccess();
  const lang = await getDashboardLanguage();
  const t = DASHBOARD_STRINGS[lang];
  const clientId = user.clientId ?? null;

  // `range` arrives from request input and is NEVER trusted: it is
  // validated against the 7/30/90 whitelist and falls back safely.
  const { range: rawRange } = await searchParams;
  const period = resolveReportingPeriod(rawRange);
  const range = reportingRangeForDays(period);

  // clientId is derived from the authenticated user (never from request
  // input); the read service re-verifies it through the access boundary
  // (requireClientAccess) regardless, so the scoping rule lives in one
  // place and is enforced even for future callers that pass raw input.
  let data:
    | Awaited<ReturnType<typeof getClientDashboardData>>
    | null = null;
  let loadError = false;
  if (clientId) {
    try {
      data = await getClientDashboardData(user, clientId, undefined, range);
    } catch (error) {
      if (error instanceof AccessError) throw error;
      loadError = true;
    }
  }

  const visibleKpis = clientId ? await getClientKpiConfiguration(clientId) : [];

  // Feature surfaces are resolved server-side from the authenticated
  // user's Package entitlements — never from request input. This call
  // re-verifies access through the same boundary (requireClientAccess)
  // used by the data read above, so an unauthorized caller cannot see
  // or enable any feature surface.
  const features = clientId ? await getClientPackageFeatures(user, clientId) : null;

  // Chart metrics are the supported comparison metrics the client is
  // actually allowed to see — never a superset of the resolved KPI
  // visibility. The chart surface itself is gated on the package
  // `charts` flag below.
  const chartMetrics = resolveChartableMetrics(visibleKpis);

  // Honest "as of" indicator: the most recent data collection time among
  // the campaigns shown in this window (null when there is no data).
  const lastCapturedAt =
    data && data.campaigns.length > 0
      ? data.campaigns.reduce(
          (latest, campaign) =>
            campaign.capturedAt > latest ? campaign.capturedAt : latest,
          data.campaigns[0].capturedAt
        )
      : null;

  return (
    <div className="flex min-w-0 flex-col gap-(--s-5)">
      {/*
        LEVEL 1 — PAGE CONTEXT.

        Deliberately NOT a card and not a hero block: the shell already
        provides the chrome frame, so the page title sits directly on the
        page canvas and the DATA below sits in surfaces. That is what
        produces the hierarchy — context recedes, data leads.

        The title, the reporting window and the "as of" capture time are one
        ruled band because they are one fact ("this window, as of this
        moment"), and the controls live on the same band as the label they
        belong to. The window is expressed as a solid accent rail, the
        strongest accent on the page, so the reporting period is never
        ambiguous — a report about the wrong window is worse than no report.
      */}
      <div className="flex min-w-0 flex-col gap-(--s-4)">
        <div className="flex min-w-0 flex-col gap-(--s-3)">
          <h1 className="text-t2 font-semibold text-ink">{t.dashboardTitle}</h1>
          <p className="text-t-1 text-ink-2">{t.dashboardSubtitle}</p>
        </div>

        {clientId ? (
          <div className="flex min-w-0 flex-col gap-(--s-3) border-t border-rule-strong pt-(--s-3)">
            <div className="flex flex-wrap items-start justify-between gap-x-(--s-5) gap-y-(--s-3)">
              {/*
                The reporting window is stated as text FIRST, then the
                control that changes it. Reading the value before touching
                the control is what prevents reporting on the wrong window.
              */}
              <div className="flex min-w-0 flex-col gap-(--s-1)">
                <span className="text-t-2 font-medium text-ink-2">
                  {t.reportingRangeLabel}
                </span>
                {data ? (
                  <span className="inline-flex items-center gap-(--s-2)">
                    <span
                      data-slot="window-rail"
                      aria-hidden="true"
                      className="h-(--s-4) w-0.5 shrink-0 rounded-(--r-pill) bg-brand"
                    />
                    <span className="text-t1 font-semibold tabular-nums text-ink">
                      {formatRange(lang, data.period.range)}
                    </span>
                  </span>
                ) : null}
              </div>

              {lastCapturedAt ? (
                <div className="flex min-w-0 flex-col items-start gap-(--s-1) md:items-end">
                  <span className="text-t-2 font-medium text-ink-2">
                    {t.lastUpdate}
                  </span>
                  <span className="inline-flex items-center gap-(--s-15) text-t-1 tabular-nums text-ink">
                    <Clock className="size-(--icon-sm) text-ink-2" aria-hidden="true" />
                    <bdi>{formatDateTime(lang, lastCapturedAt)}</bdi>
                  </span>
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-(--s-2)">
              <PeriodSelector current={period} lang={lang} />
              {features?.dataExport ? <DataExportButton period={period} /> : null}
            </div>
          </div>
        ) : null}
      </div>

      {/* LEVEL 2 — PRIMARY KPIs. One ruled strip; see KpiCards. */}
      {loadError ? (
        <StateBlock
          tone="critical"
          icon={AlertTriangle}
          title={t.errorLoadingData}
        />
      ) : data === null ? (
        <StateBlock icon={UserRound} title={t.noClientAccount} />
      ) : visibleKpis.length === 0 ? (
        <StateBlock
          icon={SlidersHorizontal}
          title={t.noKpisActive}
          description={t.noKpisActiveHint}
        />
      ) : data.snapshotCount === 0 ? (
        <StateBlock
          icon={Inbox}
          title={t.noDataRecorded}
          description={t.noDataRecordedHint}
        />
      ) : (
        <KpiCards
          visibleKpis={visibleKpis}
          values={data.values}
          changes={data.period.change}
          lang={lang}
        />
      )}

      {/* LEVEL 3 — TREND / ANALYTICAL CONTENT. Moved directly under the KPI
          strip: the trend belongs to the headline numbers, and the campaign
          table is the detailed layer that follows. No data, query, or
          aggregation changed — only the order the sections are composed in. */}
      {features?.charts ? (
        <ChartSection
          campaigns={data?.campaigns ?? []}
          availableMetrics={chartMetrics}
          period={period}
        />
      ) : null}

      {/*
        LEVEL 4 — DETAILED DATA. The table brings its own frame, so this
        section stays unframed and the header band does the separating. The
        ad-account label moved INTO the campaign cell, so the header names
        only what is still its own column.
      */}
      <Region variant="plain">
        <RegionHeader
          headingLevel={2}
          title={t.campaignTableTitle}
          description={tpl(t.campaignTableDescription, {
            period: formatNumber(lang, period),
          })}
        />
        <CampaignPerformanceTable
          campaigns={data?.campaigns ?? []}
          visibleKpis={visibleKpis}
          lang={lang}
        />
      </Region>

      {features?.advancedReporting ? (
        <AdvancedReportingSection lang={lang} />
      ) : null}
    </div>
  );
}