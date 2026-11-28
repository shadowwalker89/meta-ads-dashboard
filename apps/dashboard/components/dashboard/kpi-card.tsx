import type { DashboardKpiKey } from "@repo/shared";
import { KpiCell } from "@/components/ui/kpi-strip";
import { statusWashClass, type StatusTone } from "@/components/ui/status-tone";
import { cn } from "@/lib/utils";
import { formatKpiValue, formatTrendDelta } from "@/lib/kpi-format";
import {
  getKpiDescription,
  getKpiLabel,
  DASHBOARD_STRINGS,
  type AppLanguage,
} from "@/lib/i18n/strings";

/**
 * Renders one KPI as a cell in the `KpiStrip`.
 *
 * `change` is the percentage change vs the previous period
 * (null = comparison unavailable/untrustworthy → "no comparison").
 *
 * POLARITY IS UNCHANGED AND STILL SIGN-BASED. `change >= 0` → up. This is the
 * pre-existing convention and Phase 6 does not touch it: whether a rise in
 * `cpc`/`cpm`/`costPerResult` is good or bad is an unresolved cross-layer
 * decision that lives in the KPI catalog, not in a presentation pass. The tone
 * below therefore continues to follow DIRECTION, exactly as before — only the
 * colour source changed, from a raw `emerald-*` Tailwind value to the approved
 * Ledger `--positive` / `--critical` washes.
 *
 * ── Phase 6: direction is now TEXT ──────────────────────────────────────
 *
 * The glyph stays a literal ▲/▼ because it remains the strongest visual
 * carrier, and it stays `aria-hidden` because it is now REDUNDANT rather than
 * load-bearing. Before Phase 6 the accessible text was "15% vs previous
 * period": direction was available only through a hidden glyph and a colour
 * wash, so a screen reader heard a magnitude with no sign and a colour-blind
 * user saw colour alone (WCAG 1.3.1 / 1.4.1).
 *
 * Direction is now also rendered as localized visible text, which fixes both
 * at once and needs no `aria-label` on a non-interactive wrapper. The
 * percentage goes through the shared formatter so Persian renders ۱۵% and
 * never Latin 15%.
 */
export function KpiCard({
  kpiKey,
  value,
  change,
  lang = "fa",
}: {
  kpiKey: DashboardKpiKey;
  value: number;
  change?: number | null;
  lang?: AppLanguage;
}) {
  const t = DASHBOARD_STRINGS[lang];

  // `undefined` means the caller supplied no comparison at all, which has
  // always rendered NO chip. `null` means the comparison exists but is
  // untrustworthy, which renders the "no comparison" state. That distinction
  // is preserved exactly.
  const direction: "up" | "down" | "na" | null =
    change === undefined ? null : change === null ? "na" : change >= 0 ? "up" : "down";
  // Rounded magnitude of the change, in the same 1-decimal form as before.
  // `direction` — not this value — decides what is rendered, so the fallback
  // below can never reach the screen; it only keeps the type non-nullable.
  const delta =
    change === undefined || change === null
      ? 0
      : Math.abs(Math.round(change * 10) / 10);

  // Tone follows DIRECTION (unchanged semantics), expressed with the approved
  // Ledger status washes instead of hard-coded emerald/destructive utilities.
  const tone: StatusTone =
    direction === "up" ? "positive" : direction === "down" ? "critical" : "neutral";

  return (
    <KpiCell
      label={getKpiLabel(kpiKey, lang)}
      value={formatKpiValue(kpiKey, value, lang)}
      hint={getKpiDescription(kpiKey, lang)}
      footer={
        direction === null ? undefined : (
          <span
            data-slot="kpi-trend"
            data-direction={direction}
            className={cn(
              // `max-w-full flex-wrap`: the direction words make the chip
              // wider than it was, so it wraps rather than overflowing or
              // clipping its own text when the cell is narrow.
              "mt-(--s-05) inline-flex w-fit max-w-full flex-wrap items-center gap-(--s-1) rounded-(--r-sm) px-(--s-2) py-(--s-05) text-t-2 font-medium text-ink",
              statusWashClass(tone)
            )}
          >
            {direction === "na" ? (
              <>
                {/* Decorative: the word below carries the meaning. */}
                <span aria-hidden="true">—</span>
                <span>{t.trendNoComparison}</span>
              </>
            ) : (
              <>
                {/* Decorative echo of the word that follows it. */}
                <span aria-hidden="true">{direction === "up" ? "▲" : "▼"}</span>
                <span>{formatTrendDelta(delta, lang)}</span>
                <span>{direction === "up" ? t.trendUp : t.trendDown}</span>
                <span className="text-ink-2">{t.trendVsPrevious}</span>
              </>
            )}
          </span>
        )
      }
    />
  );
}
