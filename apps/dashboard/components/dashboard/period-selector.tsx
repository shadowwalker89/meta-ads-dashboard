import Link from "next/link";
import { cn } from "@/lib/utils";
import {
  REPORTING_PERIODS,
  type ReportingPeriod,
} from "@/lib/dashboard-period";
import {
  DASHBOARD_STRINGS,
  periodLabel,
  type AppLanguage,
} from "@/lib/i18n/strings";

/**
 * Server-side reporting-period selector (7/30/90 days). Pure links with
 * the whitelisted period already validated by the page — this component
 * never reads or trusts query input itself. Uses the existing dashboard
 * design tokens (segmented control look, same as the rest of the UI).
 *
 * Semantics: these are LINKS that navigate, so this is navigation, not a
 * tab panel. The previous markup declared `role="tablist"`/`role="tab"`
 * with no `aria-controls` and no tabpanel, so assistive technology
 * announced "tab" and then found nothing to move to. `aria-current="page"`
 * is the correct affordance for the selected period.
 */
export function PeriodSelector({
  current,
  lang = "fa",
}: {
  current: ReportingPeriod;
  lang?: AppLanguage;
}) {
  const t = DASHBOARD_STRINGS[lang];
  return (
    <nav
      aria-label={t.periodAriaLabel}
      className="inline-flex max-w-full items-center gap-(--s-1) overflow-x-auto rounded-(--r-md) border border-rule bg-sunken p-(--s-1)"
    >
      {REPORTING_PERIODS.map((period) => {
        const active = period === current;
        return (
          <Link
            key={period}
            aria-current={active ? "page" : undefined}
            href={`/dashboard?range=${period}`}
            className={cn(
              "shrink-0 rounded-(--r-sm) px-(--s-3) py-(--s-1) text-t-2 font-medium transition-colors",
              // Same segmented-control treatment as the chart's metric
              // switcher, so the two controls read as siblings.
              active
                ? "bg-surface text-ink shadow-(--elev-1)"
                : "text-ink-2 hover:text-ink"
            )}
          >
            {periodLabel(period, lang)}
          </Link>
        );
      })}
    </nav>
  );
}