import type * as React from "react";
import {
  Circle,
  CircleAlert,
  CircleCheck,
  Info,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";

import { cn } from "@/lib/utils";
import {
  statusDotClass,
  statusWashClass,
  type StatusTone,
} from "@/components/ui/status-tone";

// Re-exported so consumers get the tone union from the component they use.
export type { StatusTone };

/**
 * Ledger `StatusChip` — the single status carrier for the whole product.
 *
 * It replaces the seven ad-hoc badge shapes and six duplicated status-tone
 * maps found in the admin surfaces during the Phase 0 audit.
 *
 * Accessibility: the tone is carried THREE ways — a hue dot, a distinct
 * glyph, and the visible text — so meaning never depends on colour alone
 * (WCAG 1.4.1). The dot and glyph are `aria-hidden`; the text IS the
 * accessible name.
 *
 * RTL: the dot and glyph are laid out with flex in reading order, so they
 * lead in Persian and trail correctly. Nothing is absolutely positioned and
 * no physical property is used.
 */
const TONE_ICON: Record<StatusTone, LucideIcon> = {
  neutral: Circle,
  positive: CircleCheck,
  caution: TriangleAlert,
  critical: CircleAlert,
  info: Info,
  accent: CircleCheck,
};

export function StatusChip({
  tone = "neutral",
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"span">, "children"> & {
  /** Semantic status. Closed union — no arbitrary colours are accepted. */
  tone?: StatusTone;
  children: React.ReactNode;
}) {
  const Icon = TONE_ICON[tone];

  return (
    <span
      data-slot="status-chip"
      data-tone={tone}
      className={cn(
        "inline-flex w-fit max-w-full items-center gap-(--s-1) rounded-(--r-sm) px-(--s-2) py-(--s-05) text-t-2 font-medium text-ink",
        statusWashClass(tone),
        className
      )}
      {...props}
    >
      <span
        data-slot="status-chip-dot"
        aria-hidden="true"
        className={cn(
          "size-1.5 shrink-0 rounded-(--r-pill)",
          statusDotClass(tone)
        )}
      />
      <Icon
        data-slot="status-chip-icon"
        aria-hidden="true"
        className="size-(--icon-sm) shrink-0 text-ink-2"
      />
      <span data-slot="status-chip-label" className="truncate">
        {children}
      </span>
    </span>
  );
}