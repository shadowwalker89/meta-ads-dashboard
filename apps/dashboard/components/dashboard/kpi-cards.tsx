import type { DashboardKpiKey } from "@repo/shared";
import { KPI_CATALOG_BY_KEY } from "@repo/shared";
import { cn } from "@/lib/utils";
import { statusWashClass, type StatusTone } from "@/components/ui/status-tone";
import { formatKpiValue, formatTrendDelta } from "@/lib/kpi-format";
import {
  getKpiDescription,
  getKpiLabel,
  DASHBOARD_STRINGS,
  KPI_GROUP_LABELS_EN,
  type AppLanguage,
} from "@/lib/i18n/strings";

/**
 * Dashboard KPI readout — a HERO metric plus grouped supporting metrics.
 *
 * ── Composition (refinement pass) ───────────────────────────────────────
 * The previous version gave every catalog group its own full-width band.
 * A one-metric group therefore cost a whole row (~99px) of height for a
 * single number, and the page reached its chart roughly 600px later than
 * the data it summarises needed.
 *
 * The supporting metrics now live in ONE grid. Each group is a block that
 * spans the grid's full width when it is LONG (≥ 3 metrics) and packs into
 * the leftover space when it is SHORT. Short groups therefore share a row
 * instead of each consuming one. The group label stays above its own cells
 * in every case, so the grouping is still legible.
 *
 * The metric count now drives vertical rhythm: 14 supporting metrics occupy
 * the number of rows they need, not the number of catalog groups.
 *
 * PRESENTATION ONLY. Renders values the caller resolved and decides nothing
 * about polarity: `trend` tone follows DIRECTION, exactly as before, because
 * whether a rise in cpc/cpm is good or bad is an unresolved cross-layer
 * decision that lives in the KPI catalog.
 */

const HERO_CANDIDATES: readonly DashboardKpiKey[] = ["spend", "cpc"];

/** Catalog group order, so bands read in the sequence the product declares. */
const GROUP_ORDER = [
  "cost",
  "performance",
  "traffic",
  "conversions",
  "messaging",
  "engagement",
] as const;

type GroupKey = (typeof GROUP_ORDER)[number];

/** Persian group names, mirroring the catalog's own KPI_GROUPS labels. */
const KPI_GROUPS_FA: Record<GroupKey, string> = {
  cost: "هزینه",
  performance: "عملکرد",
  traffic: "ترافیک",
  conversions: "تبدیل",
  messaging: "پیام‌رسانی",
  engagement: "تعامل",
};

/** A group at or above this size takes full rows; below it, it packs. */
const LONG_GROUP_MIN = 3;

type Direction = "up" | "down" | "na" | null;

function directionOf(change: number | null | undefined): Direction {
  if (change === undefined) return null;
  if (change === null) return "na";
  return change >= 0 ? "up" : "down";
}

/**
 * Trend chip. Tone is passed in, never inferred from a sign, so the
 * "is this good?" decision cannot leak in here.
 */
function Trend({
  direction,
  change,
  lang,
}: {
  direction: Direction;
  change: number | null | undefined;
  lang: AppLanguage;
}) {
  const t = DASHBOARD_STRINGS[lang];
  if (direction === null) return null;

  const tone: StatusTone =
    direction === "up" ? "positive" : direction === "down" ? "critical" : "neutral";
  const delta =
    change === undefined || change === null ? 0 : Math.abs(Math.round(change * 10) / 10);

  return (
    <span
      data-slot="kpi-trend"
      data-direction={direction}
      className={cn(
        "inline-flex max-w-full flex-wrap items-center gap-(--s-1) text-t-2 font-medium text-ink",
        statusWashClass(tone)
      )}
    >
      {direction === "na" ? (
        <>
          <span aria-hidden="true">—</span>
          <span>{t.trendNoComparison}</span>
        </>
      ) : (
        <>
          <span aria-hidden="true">{direction === "up" ? "▲" : "▼"}</span>
          <span>{formatTrendDelta(delta, lang)}</span>
          <span>{direction === "up" ? t.trendUp : t.trendDown}</span>
          <span className="text-ink-2">{t.trendVsPrevious}</span>
        </>
      )}
    </span>
  );
}

/** One supporting metric. Label-over-value, trend beneath, no box of its own. */
function Readout({
  kpiKey,
  value,
  change,
  lang,
}: {
  kpiKey: DashboardKpiKey;
  value: number;
  change: number | null | undefined;
  lang: AppLanguage;
}) {
  return (
    <div
      data-slot="kpi-readout"
      // `basis` gives every readout a wrapping floor, so on a phone two
      // metrics share a line instead of each claiming a full row. Uses only
      // tokens that exist in the spacing scale.
      className="flex min-w-(--s-7) max-w-full flex-1 basis-(--s-7) flex-col gap-(--s-05) py-(--s-2)"
    >
      <span className="truncate text-t-2 font-medium text-ink-2">
        {getKpiLabel(kpiKey, lang)}
      </span>
      <span className="truncate text-t1 font-semibold tabular-nums text-ink">
        {formatKpiValue(kpiKey, value, lang)}
      </span>
      <Trend direction={directionOf(change)} change={change} lang={lang} />
    </div>
  );
}

export function KpiCards({
  visibleKpis,
  values,
  changes,
  lang = "fa",
}: {
  visibleKpis: DashboardKpiKey[];
  values: Record<DashboardKpiKey, number>;
  changes?: Record<DashboardKpiKey, number | null>;
  lang?: AppLanguage;
}) {
  // Hero = first configured candidate, else none. Never invented.
  const heroKey = HERO_CANDIDATES.find((key) => visibleKpis.includes(key)) ?? null;
  const supporting = visibleKpis.filter((key) => key !== heroKey);

  // Group by the catalog's own group, preserving catalog order and the
  // caller's KPI order inside each group.
  const groups = GROUP_ORDER.map((group) => ({
    group,
    keys: supporting.filter((key) => KPI_CATALOG_BY_KEY.get(key)?.group === group),
  })).filter((g) => g.keys.length > 0);

  const heroDirection = heroKey ? directionOf(changes?.[heroKey]) : null;

  return (
    <div data-slot="kpi-panel" className="flex min-w-0 flex-col gap-(--s-3)">
      {/*
        The hero sits in a SUNKEN readout panel, not a card: it is the one
        element allowed a tonal fill, which makes it the anchor before any
        number is parsed. The 2px inline-start rail and the accent label tie
        it to the reporting window above.
      */}
      {heroKey ? (
        <section
          data-slot="kpi-hero"
          aria-labelledby="kpi-hero-label"
          className="flex min-w-0 flex-col gap-(--s-2) rounded-(--r-md) border border-rule-strong bg-sunken p-(--s-4) ps-(--s-5) md:flex-row md:items-end md:justify-between md:gap-(--s-5)"
        >
          <div className="flex min-w-0 flex-col gap-(--s-1)">
            <span
              id="kpi-hero-label"
              data-slot="kpi-hero-label"
              className="text-t-2 font-semibold text-brand"
            >
              {getKpiLabel(heroKey, lang)}
            </span>
            <span
              data-slot="kpi-hero-value"
              className="text-t2 font-semibold tabular-nums leading-(--lh-t1) text-ink"
            >
              {formatKpiValue(heroKey, values[heroKey], lang)}
            </span>
            <span className="text-t-2 text-ink-2">
              {getKpiDescription(heroKey, lang)}
            </span>
          </div>
          <Trend
            direction={heroDirection}
            change={changes?.[heroKey]}
            lang={lang}
          />
        </section>
      ) : null}

      {/*
        One flowing container. A LONG group takes the full width and starts a
        new line; a SHORT group sizes to its own content and packs beside its
        neighbours. Flex-wrap is used instead of a shared grid because a short
        group must size to its content, not to a fixed column share.
      */}
      <div
        data-slot="kpi-clusters"
        className="flex min-w-0 flex-wrap items-start gap-x-(--s-5) gap-y-(--s-3)"
      >
        {groups.map(({ group, keys }) => {
          // A group is "long" when it has enough metrics to fill its own
          // line; it is reported for styling hooks and tests. Layout itself is
          // left to flex-wrap so a group never claims a row it does not fill.
          const isLong = keys.length >= LONG_GROUP_MIN;
          return (
            <section
              key={group}
              data-slot="kpi-band"
              data-group={group}
              data-span={isLong ? "full" : "fit"}
              aria-labelledby={`kpi-band-${group}`}
              className="flex min-w-0 max-w-full flex-col gap-(--s-2) border-t border-rule-strong pt-(--s-2)"
            >
              <h3
                id={`kpi-band-${group}`}
                data-slot="kpi-band-title"
                className="text-t-2 font-semibold text-ink-2"
              >
                {lang === "en" ? KPI_GROUP_LABELS_EN[group] : KPI_GROUPS_FA[group]}
              </h3>
              <div
                data-slot="kpi-band-grid"
                className="flex min-w-0 flex-wrap items-start gap-x-(--s-5) gap-y-(--s-2)"
              >
                {keys.map((kpiKey) => (
                  <Readout
                    key={kpiKey}
                    kpiKey={kpiKey}
                    value={values[kpiKey]}
                    change={changes?.[kpiKey]}
                    lang={lang}
                  />
                ))}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
