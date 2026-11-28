"use client";

import { ArrowDownRight, ArrowUpRight, Info } from "lucide-react";
import type { DashboardKpiKey } from "@repo/shared";
import { cn } from "@/lib/utils";
import { formatKpiValue, formatTrendDelta } from "@/lib/kpi-format";
import { useDashboardLang } from "@/components/layout/language-provider";
import { statusWashClass, type StatusTone } from "@/components/ui/status-tone";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  TooltipProvider,
} from "@/components/ui/tooltip";
import {
  getAdminKpiDescription,
  getAdminKpiTitle,
  tpl,
} from "@/lib/i18n/strings";

/**
 * One compact Admin KPI card.
 *
 * Deliberately different from the client-facing KPI card:
 *   - The KPI title is the official ENGLISH name in both fa and en
 *     (product decision — the Admin panel is not a translated copy of
 *     the client dashboard).
 *   - A small help button in the corner shows the short PERSIAN
 *     explanation from the shared KPI catalog (single source of truth)
 *     via an accessible Radix tooltip that works with hover, keyboard
 *     focus and touch tap/focus.
 *   - Compact, dense footprint for management workflows.
 *
 * ── Phase 6 ─────────────────────────────────────────────────────────────
 *
 * Two presentation-only fixes, applied here because the admin trend chip had
 * the same two defects as the client one:
 *
 *   1. The arrow was `aria-hidden` with no textual direction, so a screen
 *      reader heard "12% vs previous period" and a colour-blind user saw
 *      colour alone. Direction is now localized visible text; the arrow stays
 *      as a decorative echo.
 *   2. The chip hardcoded `emerald-500` / `destructive`. It now uses the
 *      shared `statusWashClass` vocabulary, so admin and client can never
 *      drift apart again.
 *
 * POLARITY IS UNCHANGED: `change >= 0` still means `up`, `up` still means
 * `positive` and `down` still means `critical`. Only the implementation of
 * that mapping changed, not the mapping.
 */
function AdminKpiCard({
  kpiKey,
  value,
  change,
}: {
  kpiKey: DashboardKpiKey;
  value: number;
  change?: number | null;
}) {
  const { lang, strings: t } = useDashboardLang();
  const title = getAdminKpiTitle(kpiKey);
  const description = getAdminKpiDescription(kpiKey);

  const hasTrend = change !== null && change !== undefined;
  const trend = hasTrend
    ? {
        value: Math.abs(Math.round(change * 10) / 10),
        direction: change >= 0 ? ("up" as const) : ("down" as const),
      }
    : null;

  // Same mapping as before, expressed in the shared tone vocabulary.
  const tone: StatusTone =
    trend === null ? "neutral" : trend.direction === "up" ? "positive" : "critical";

  return (
    <div className="flex min-w-0 flex-col gap-(--s-15) rounded-lg border border-border bg-card p-(--s-3) shadow-sm">
      <div className="flex items-start justify-between gap-(--s-2)">
        <span
          dir="ltr"
          className="truncate text-t-2 font-medium leading-4 text-muted-foreground"
        >
          {title}
        </span>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={tpl(t.adminKpiHelp, { kpi: title })}
              title={tpl(t.adminKpiHelp, { kpi: title })}
              className="-me-1 -mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Info className="size-3.5" aria-hidden="true" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" align="end">
            <span lang="fa">{description}</span>
          </TooltipContent>
        </Tooltip>
      </div>

      <span className="truncate text-t1 font-semibold text-foreground tabular-nums">
        {formatKpiValue(kpiKey, value, lang)}
      </span>

      {trend ? (
        <span
          data-slot="admin-kpi-trend"
          data-direction={trend.direction}
          className={cn(
            "inline-flex w-fit max-w-full flex-wrap items-center gap-(--s-1) rounded-full px-(--s-15) py-(--s-05) text-t-2 font-semibold text-ink",
            statusWashClass(tone)
          )}
        >
          {/* Decorative echo of the direction word that follows it. */}
          {trend.direction === "up" ? (
            <ArrowUpRight className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <ArrowDownRight className="size-3 shrink-0" aria-hidden="true" />
          )}
          <span>{formatTrendDelta(trend.value, lang)}</span>
          <span>{trend.direction === "up" ? t.trendUp : t.trendDown}</span>
          <span className="font-medium text-ink-2">· {t.trendVsPrevious}</span>
        </span>
      ) : (
        <span className="inline-flex w-fit items-center gap-(--s-1) text-t-2 text-muted-foreground">
          <span aria-hidden="true">—</span>
          <span>{t.trendNoComparison}</span>
        </span>
      )}
    </div>
  );
}

/**
 * Compact grid of Admin KPI cards. One provider wraps the grid so every
 * help tooltip shares a single Radix TooltipProvider.
 */
export function AdminKpiCards({
  kpis,
}: {
  kpis: { key: DashboardKpiKey; value: number; change?: number | null }[];
}) {
  return (
    <TooltipProvider>
      <div className="grid min-w-0 grid-cols-2 gap-(--s-3) lg:grid-cols-3 2xl:grid-cols-4">
        {kpis.map(({ key, value, change }) => (
          <AdminKpiCard
            key={key}
            kpiKey={key}
            value={value}
            change={change}
          />
        ))}
      </div>
    </TooltipProvider>
  );
}