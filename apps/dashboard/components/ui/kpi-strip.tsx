import type * as React from "react";

import { cn } from "@/lib/utils";
import { StatusChip } from "@/components/ui/status-chip";
import type { StatusTone } from "@/components/ui/status-tone";

/**
 * Ledger `KpiStrip` — the KPI row, presented as ONE ruled surface rather
 * than N floating cards.
 *
 * This is the highest-impact structural change in the design: the Phase 0
 * audit measured the current KPI cards at 110px tall each with a 122px pitch,
 * on a four-column grid that left an orphan hole when seven KPIs were shown.
 *
 * ── Phase 6: why the column count is no longer `auto-fit` ────────────────
 *
 * `repeat(auto-fit, minmax(11rem, 1fr))` was replaced because it produced two
 * measured defects (Phase 5 review, Chromium, 11 cells):
 *
 *   1. The final row was left ragged with a large unused tail — 7 columns and
 *      a 4-cell last row at a 1424px frame left 634px (45%) of the strip
 *      empty. `auto-fit` does not widen the surviving cells, so the tail was
 *      simply dead space inside a ruled frame.
 *   2. The cell divider used `[&+li]`, which is ROW-BLIND: it matches every
 *      cell that has any preceding sibling, including the first cell of each
 *      wrapped row. That painted a hairline flush against the frame's own
 *      edge — on every breakpoint, and on EVERY cell in the single-column
 *      mobile layout.
 *
 * Layout is now a deterministic, server-rendered column ladder: the caller
 * resolves a count from the number of cells and passes it as intent, so the
 * result needs no JavaScript measurement, no viewport listener and no
 * hydration.
 *
 * The ladder is width-banded because the KPI count is not fixed (`visibleKpis`
 * can be 1 to 22) and the longest default label measures 148.8px, which does
 * not survive a 7-up strip at 1440px:
 *
 *   <  640px → 1 column  (no dividers at all: every cell starts a row)
 *   ≥  640px → up to 3 columns
 *   ≥ 1024px → up to 4 columns
 *   ≥ 1280px → `columns`  (the resolved count, ceiling 6)
 *
 * A narrower band never receives MORE columns than the widest band, and never
 * more than its own width ceiling.
 *
 * Divider hierarchy uses `--rule-faint` between cells inside `--rule-strong`
 * at the frame.
 *
 * PRESENTATION ONLY. This component does NOT:
 *   - compute a delta
 *   - decide whether a rise is good or bad (KPI polarity is an unresolved
 *     cross-layer decision and is deliberately absent)
 *   - format a number
 *   - know any KPI definition
 *   - fetch anything
 *
 * `columns` is LAYOUT INTENT: "this many columns on the widest band". The
 * narrower bands are a width constraint derived from it, never from business
 * data. The caller supplies a ready-to-display value and, optionally, a
 * ready-made `trend` node. `KpiTrend` exists so the chip treatment is shared,
 * but it takes the tone as an argument — the primitive will never guess it.
 */

/** Widest-band column ceiling. 6 cells at 1280px is still ≥213px per cell. */
export const KPI_COLUMN_CEILING = 6;

/** Column count used when the caller expresses no layout intent. */
export const DEFAULT_KPI_COLUMNS = 4;

/**
 * Picks the column count that leaves the fewest empty cell slots in the FINAL
 * row, preferring more columns (fewer rows) when two counts tie.
 *
 * The KPI count is not fixed and 11 is prime, so no column count divides it
 * evenly — "no empty slots at all" is not achievable and is not the goal.
 * Minimising the empty tail is: it is the quantity that was measured broken.
 *
 * Candidates start at 3 (never 1 or 2 on a multi-column band — a 2-column
 * strip of 22 KPIs would be 11 rows tall) and stop at the ceiling.
 *
 *     count 11, ceiling 6 → 3:1 empty, 4:1, 5:4, 6:1 → 6 columns (6 + 5)
 *     count 22, ceiling 6 → 3:2, 4:2, 5:3, 6:2 → 6 columns (6+6+6+4)
 *     count  8, ceiling 6 → 3:1, 4:0, 5:2, 6:4 → 4 columns (4 + 4)
 *
 * PURE ARITHMETIC on a cell count. It knows nothing about metrics.
 */
export function resolveKpiColumnCount(
  count: number,
  ceiling: number = KPI_COLUMN_CEILING
): number {
  const total = Math.max(1, Math.floor(count));
  if (total <= 1) return 1;
  // Never more columns than cells.
  if (total <= 3) return total;

  const max = Math.min(Math.floor(ceiling), total);
  const min = Math.min(3, max);

  let best = min;
  let bestEmptySlots = Number.POSITIVE_INFINITY;
  for (let candidate = min; candidate <= max; candidate += 1) {
    const emptySlots = (candidate - (total % candidate)) % candidate;
    // `<=` makes a tie fall to the LARGER candidate: fewer rows.
    if (emptySlots <= bestEmptySlots) {
      bestEmptySlots = emptySlots;
      best = candidate;
    }
  }
  return best;
}

/**
 * Position-aware divider ladder.
 *
 * A divider belongs BETWEEN two cells of the same row. It must therefore be
 * switched off on every cell that STARTS a row, which is exactly
 * `:nth-child(Nn+1)` for an N-column band.
 *
 * Every entry is scoped to its OWN band (`sm:max-lg:`, `lg:max-xl:`, or
 * unbounded at the widest band) so a band's reset never leaks into the next
 * one — that leak is exactly the bug the row-blind `[&+li]` selector had, where
 * a 4-column reset kept zeroing the divider on cells 4, 7, 10 …
 *
 * Class strings are written out literally on purpose: Tailwind extracts them
 * from source, so a computed `grid-cols-${n}` or `nth-child(${n}n+1)` would
 * emit no CSS at all. These maps are the whole reason the ladder is a map and
 * not a template string.
 */

/** Band → column count → utility. */
const BAND_COLUMN_CLASS: Record<string, Record<number, string>> = {
  sm: { 1: "sm:grid-cols-1", 2: "sm:grid-cols-2", 3: "sm:grid-cols-3" },
  lg: {
    1: "lg:grid-cols-1",
    2: "lg:grid-cols-2",
    3: "lg:grid-cols-3",
    4: "lg:grid-cols-4",
  },
  xl: {
    1: "xl:grid-cols-1",
    2: "xl:grid-cols-2",
    3: "xl:grid-cols-3",
    4: "xl:grid-cols-4",
    5: "xl:grid-cols-5",
    6: "xl:grid-cols-6",
  },
};

/** Band → the most columns that band may use, whatever the widest band wants. */
const BAND_COLUMN_CEILING = { sm: 3, lg: 4 } as const;

/** Band → rules that turn the cell divider ON, scoped to that band. */
const BAND_DIVIDER_ON: Record<string, string> = {
  sm: "sm:max-lg:[&>li+li]:border-s sm:max-lg:[&>li+li]:border-s-rule-faint",
  lg: "lg:max-xl:[&>li+li]:border-s lg:max-xl:[&>li+li]:border-s-rule-faint",
  xl: "xl:[&>li+li]:border-s xl:[&>li+li]:border-s-rule-faint",
};

/** Band → rules for a band that resolved to a single column: no divider at all. */
const BAND_DIVIDER_OFF: Record<string, string> = {
  sm: "sm:max-lg:[&>li+li]:border-s-0",
  lg: "lg:max-xl:[&>li+li]:border-s-0",
  xl: "xl:[&>li+li]:border-s-0",
};

/** Band → its column count → remove the divider from every row-leading cell. */
const BAND_ROW_START_OFF: Record<string, Record<number, string>> = {
  sm: {
    2: "sm:max-lg:[&>li:nth-child(2n+1)]:border-s-0",
    3: "sm:max-lg:[&>li:nth-child(3n+1)]:border-s-0",
  },
  lg: {
    2: "lg:max-xl:[&>li:nth-child(2n+1)]:border-s-0",
    3: "lg:max-xl:[&>li:nth-child(3n+1)]:border-s-0",
    4: "lg:max-xl:[&>li:nth-child(4n+1)]:border-s-0",
  },
  xl: {
    2: "xl:[&>li:nth-child(2n+1)]:border-s-0",
    3: "xl:[&>li:nth-child(3n+1)]:border-s-0",
    4: "xl:[&>li:nth-child(4n+1)]:border-s-0",
    5: "xl:[&>li:nth-child(5n+1)]:border-s-0",
    6: "xl:[&>li:nth-child(6n+1)]:border-s-0",
  },
};

/** Divider rules for one band, given that band's resolved column count. */
function dividerForBand(band: string, columns: number): string {
  return columns >= 2
    ? `${BAND_DIVIDER_ON[band]} ${BAND_ROW_START_OFF[band][columns]}`
    : BAND_DIVIDER_OFF[band];
}

export function KpiStrip({
  columns,
  className,
  ...props
}: React.ComponentProps<"ul"> & {
  /**
   * Column count for the widest band. Layout intent only. Clamped to
   * 1…`KPI_COLUMN_CEILING`. Omit it and `DEFAULT_KPI_COLUMNS` is used.
   */
  columns?: number;
}) {
  const widest = Math.min(
    KPI_COLUMN_CEILING,
    Math.max(1, Math.round(columns ?? DEFAULT_KPI_COLUMNS))
  );

  // A narrower band never gets MORE columns than the widest band (that would
  // overflow), and never more than its own width ceiling.
  const bands = {
    sm: Math.min(widest, BAND_COLUMN_CEILING.sm),
    lg: Math.min(widest, BAND_COLUMN_CEILING.lg),
    xl: widest,
  };

  return (
    <ul
      data-slot="kpi-strip"
      data-columns={widest}
      className={cn(
        "grid min-w-0 list-none grid-cols-1 overflow-hidden rounded-(--r-md) border border-rule-strong bg-surface",

        // Column ladder — see the note at the top of this file.
        BAND_COLUMN_CLASS.sm[bands.sm],
        BAND_COLUMN_CLASS.lg[bands.lg],
        BAND_COLUMN_CLASS.xl[bands.xl],

        // ── Divider ──────────────────────────────────────────────────────
        // Off in the 1-column base band, where every cell starts a row.
        // `border-s` is the LOGICAL start side, so this is RTL/LTR symmetric.
        "[&>li]:border-s-0",
        dividerForBand("sm", bands.sm),
        dividerForBand("lg", bands.lg),
        dividerForBand("xl", bands.xl),

        className
      )}
      {...props}
    />
  );
}

export function KpiStripItem({ className, ...props }: React.ComponentProps<"li">) {
  return (
    <li
      data-slot="kpi-strip-item"
      // The divider lives on `KpiStrip` now, not here: deciding whether a cell
      // starts a row requires knowing the band column count, which only the
      // strip knows. See ROW_START_DIVIDER_OFF above.
      className={cn("flex min-w-0 flex-col gap-(--s-1) p-(--s-3)", className)}
      {...props}
    />
  );
}

/**
 * One metric. `value` must already be formatted by the caller — including
 * any `<bdi>` wrapper the number needs.
 */
export function KpiCell({
  label,
  value,
  hint,
  footer,
  className,
  ...props
}: Omit<React.ComponentProps<"li">, "value"> & {
  label: React.ReactNode;
  value: React.ReactNode;
  hint?: React.ReactNode;
  /** Free slot under the value, e.g. a `KpiTrend` or a `StatusChip`. */
  footer?: React.ReactNode;
}) {
  return (
    <KpiStripItem className={className} {...props}>
      <span
        data-slot="kpi-label"
        className="truncate text-t-2 font-medium text-ink-2"
      >
        {label}
      </span>
      <span
        data-slot="kpi-value"
        className="truncate text-t1 font-semibold text-ink tabular-nums"
      >
        {value}
      </span>
      {hint ? (
        <span data-slot="kpi-hint" className="truncate text-t-2 text-ink-2">
          {hint}
        </span>
      ) : null}
      {footer}
    </KpiStripItem>
  );
}

/**
 * A delta chip. The caller supplies BOTH the text and the tone.
 *
 * `tone` is mandatory on purpose: choosing "is this rise good?" is KPI
 * polarity, which is an open cross-layer decision living in
 * `packages/shared/src/domain/kpi-catalog.ts`. This primitive refuses to
 * infer it from the sign of a number.
 */
export function KpiTrend({
  tone,
  className,
  ...props
}: React.ComponentProps<typeof StatusChip> & { tone: StatusTone }) {
  return <StatusChip tone={tone} className={cn("mt-(--s-05)", className)} {...props} />;
}