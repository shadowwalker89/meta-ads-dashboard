import { LoadingRegion, Skeleton } from "@/components/ui/skeleton";
import { getDashboardLanguage } from "@/lib/i18n/language";
import { DASHBOARD_STRINGS } from "@/lib/i18n/strings";

/**
 * Loading state for the dashboard route (shown by Next.js during
 * navigation).
 *
 * It mirrors the REAL composition block-for-block — context band, hero
 * readout panel, two supporting bands, the leader chart panel, then the
 * detail table — so the transition does not shift layout when the data
 * arrives. A generic spinner or a single grey rectangle would collapse the
 * whole page and then re-expand it.
 *
 * Built from `Skeleton` / `LoadingRegion`, which means ONE placeholder fill
 * (`--sunken`) and `aria-busy` + a single polite status message, so the
 * loading state is announced rather than silent to assistive technology.
 */
export default async function DashboardLoading() {
  const lang = await getDashboardLanguage();
  const t = DASHBOARD_STRINGS[lang];

  return (
    <div className="flex flex-col gap-(--s-5)">
      <LoadingRegion label={t.dashboardTitle}>
        <div className="flex flex-col gap-(--s-3)">
          <Skeleton className="h-(--s-6) w-40" />
          <Skeleton className="h-(--s-3) w-72" />
        </div>
        <div className="flex flex-col gap-(--s-3) border-t border-rule-strong pt-(--s-3)">
          <div className="flex flex-wrap items-start justify-between gap-x-(--s-5) gap-y-(--s-3)">
            <div className="flex flex-col gap-(--s-2)">
              <Skeleton className="h-(--s-3) w-32" />
              <Skeleton className="h-(--s-4) w-48" />
            </div>
            <div className="flex flex-col items-start gap-(--s-2) md:items-end">
              <Skeleton className="h-(--s-3) w-24" />
              <Skeleton className="h-(--s-4) w-40" />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-(--s-2)">
            <Skeleton className="h-(--control-h) w-40" />
            <Skeleton className="h-(--control-h) w-32" />
          </div>
        </div>
      </LoadingRegion>

      {/* Hero readout panel. */}
      <div className="flex min-w-0 flex-col gap-(--s-2) rounded-(--r-md) border border-rule-strong bg-sunken p-(--s-4) ps-(--s-5)">
        <Skeleton className="h-(--s-3) w-28" />
        <Skeleton className="h-(--s-6) w-52" />
        <Skeleton className="h-(--s-3) w-40" />
      </div>

      {/* Two supporting bands. */}
      <div className="flex min-w-0 flex-col">
        {[0, 1].map((band) => (
          <div
            key={band}
            className={
              band > 0
                ? "flex flex-col gap-(--s-2) border-t border-rule-strong py-(--s-3)"
                : "flex flex-col gap-(--s-2) py-(--s-3)"
            }
          >
            <Skeleton className="h-(--s-3) w-24" />
            <div className="grid grid-cols-2 gap-y-(--s-3) sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
              {Array.from({ length: band === 0 ? 6 : 4 }).map((_, index) => (
                <div key={index} className="flex flex-col gap-(--s-1) ps-(--s-3)">
                  <Skeleton className="h-(--s-2) w-20" />
                  <Skeleton className="h-(--s-4) w-16" />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      {/* Chart: leader readout + ranked rows. */}
      <div className="flex flex-col gap-(--s-4) rounded-(--r-md) border border-rule bg-surface p-(--s-5)">
        <div className="flex flex-wrap items-start justify-between gap-x-(--s-4) gap-y-(--s-2) border-b border-rule pb-(--s-2)">
          <div className="flex flex-col gap-(--s-1)">
            <Skeleton className="h-(--s-3) w-36" />
            <Skeleton className="h-(--s-3) w-72" />
          </div>
          <Skeleton className="h-(--s-5) w-28" />
        </div>
        <Skeleton className="h-(--control-h) w-56" />
        <div className="flex flex-col gap-(--s-3) rounded-(--r-md) border border-rule-strong bg-sunken p-(--s-4)">
          <Skeleton className="h-(--s-2) w-40" />
          <Skeleton className="h-(--s-6) w-36" />
          <Skeleton className="h-(--s-3) w-full" />
        </div>
        <div className="flex flex-col">
          {Array.from({ length: 4 }).map((_, index) => (
            <div
              key={index}
              className="flex items-center gap-(--s-3) border-b border-rule-faint py-(--s-2) last:border-b-0"
            >
              <Skeleton className="h-(--s-2) w-5" />
              <Skeleton className="h-(--s-3) flex-1" />
              <Skeleton className="h-(--s-2) w-14" />
              <Skeleton className="h-(--s-3) w-16" />
            </div>
          ))}
        </div>
      </div>

      {/* Detail table. */}
      <div className="flex flex-col gap-(--s-3)">
        <div className="flex flex-col gap-(--s-1) border-b border-rule pb-(--s-2)">
          <Skeleton className="h-(--s-3) w-40" />
          <Skeleton className="h-(--s-3) w-72" />
        </div>
        <div className="overflow-hidden rounded-(--r-md) border border-rule-strong bg-surface">
          <Skeleton className="h-(--row-h)" />
          {Array.from({ length: 6 }).map((_, index) => (
            <Skeleton key={index} className="h-(--row-h) border-t border-rule" />
          ))}
        </div>
      </div>
    </div>
  );
}