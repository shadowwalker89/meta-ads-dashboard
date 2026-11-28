import * as React from "react";
import {
  CircleAlert,
  Info,
  Inbox,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { statusWashClass, type StatusTone } from "@/components/ui/status-tone";

/**
 * Ledger `StateBlock` — one component for every "there is nothing here (or
 * something went wrong)" presentation.
 *
 * It replaces the eighteen parallel empty-state implementations found in the
 * Phase 0 audit (eleven of them byte-identical dashed boxes) and the one
 * `DashboardEmptyState` that only the client dashboard used.
 *
 * Presentation only. It never fetches, never invents data, and never
 * implements retry — `action` is whatever the caller passes in.
 *
 * Typography is deliberately capped at `--t0`. The Phase 0 audit found the
 * largest heading on the dashboard would otherwise belong to the emptiest
 * state; `--t1` (19.2px) is already reserved for a KPI value.
 *
 * Live region: `tone="critical"` defaults to `role="alert"` so a failure is
 * announced; the other tones default to `role="status"`. Pass `role={null}`
 * for a state that is present from first paint and must not announce.
 */
export type StateBlockTone = Extract<
  StatusTone,
  "neutral" | "critical" | "caution" | "info"
>;

const TONE_ICON: Record<StateBlockTone, LucideIcon> = {
  neutral: Inbox,
  critical: CircleAlert,
  caution: TriangleAlert,
  info: Info,
};

export function StateBlock({
  tone = "neutral",
  icon,
  title,
  description,
  action,
  role,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"div">, "role"> & {
  tone?: StateBlockTone;
  /** Overrides the tone's default glyph. */
  icon?: LucideIcon;
  title?: React.ReactNode;
  description?: React.ReactNode;
  /** A caller-supplied node, e.g. a retry `Button`. Never a data fetch. */
  action?: React.ReactNode;
  /** Pass `null` for a static state that must not announce. */
  role?: React.AriaRole | null;
}) {
  const Icon = icon ?? TONE_ICON[tone];
  const resolvedRole: React.AriaRole | undefined =
    role === undefined ? (tone === "critical" ? "alert" : "status") : role ?? undefined;

  return (
    <div
      data-slot="state-block"
      data-tone={tone}
      role={resolvedRole}
      className={cn(
        "flex min-h-[10rem] flex-col items-center justify-center gap-(--s-2) rounded-(--r-sm) p-(--s-5) text-center",
        tone === "neutral" ? "border border-dashed border-rule" : statusWashClass(tone),
        className
      )}
      {...props}
    >
      <Icon className="size-(--icon-md) text-ink-2" aria-hidden="true" />
      {title ? (
        <p
          data-slot="state-block-title"
          className="text-t0 font-medium text-ink"
        >
          {title}
        </p>
      ) : null}
      {description ? (
        <p
          data-slot="state-block-description"
          className="max-w-[46ch] text-t-1 text-ink-2"
        >
          {description}
        </p>
      ) : null}
      {children}
      {action ? (
        <div data-slot="state-block-action" className="pt-(--s-1)">
          {action}
        </div>
      ) : null}
    </div>
  );
}