import type { LucideIcon } from "lucide-react";

/**
 * Operational summary strip for the Admin Overview. Renders compact
 * count chips (clients / ad accounts / packages / campaigns) from data
 * the server already loaded — purely presentational, no data reads.
 */
export function AdminSummaryStrip({
  items,
}: {
  items: { label: string; value: string; icon?: LucideIcon }[];
}) {
  return (
    <div className="grid min-w-0 grid-cols-2 gap-(--s-3) sm:grid-cols-4">
      {items.map(({ label, value, icon: Icon }) => (
        <div
          key={label}
          className="flex min-w-0 flex-col gap-(--s-1) rounded-lg border border-border bg-card p-(--s-3) shadow-sm"
        >
          <span className="flex items-center gap-(--s-15) text-t-2 font-medium text-muted-foreground">
            {Icon ? <Icon className="size-3.5 shrink-0" aria-hidden="true" /> : null}
            <span className="truncate">{label}</span>
          </span>
          <span className="truncate text-t1 font-semibold tabular-nums">
            {value}
          </span>
        </div>
      ))}
    </div>
  );
}