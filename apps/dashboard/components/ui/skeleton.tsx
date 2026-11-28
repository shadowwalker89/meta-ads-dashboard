import type * as React from "react";
import { cn } from "@/lib/utils";
import { statusWashClass, type StatusTone } from "@/components/ui/status-tone";

/**
 * Ledger `Skeleton` — a minimal loading placeholder, plus the semantic
 * wrapper that announces it.
 *
 * Deliberately ONE primitive. The Phase 0 audit found a hand-built skeleton
 * of ~14 divs with four different `bg-muted/*` opacities; a family of
 * decorative variants would recreate that problem.
 *
 * Split of responsibility:
 *   - `Skeleton`      — a visual box. `aria-hidden`, because announcing N
 *                      placeholders individually is pure chatter.
 *   - `LoadingRegion` — the container. Owns `aria-busy` and the single
 *                      status message, so callers do not repeat it.
 *
 * The pulse uses Tailwind's `animate-pulse`, which the Phase 0
 * `prefers-reduced-motion` block collapses to 0.01ms for users who ask.
 * Nothing else animates.
 *
 * RTL-neutral: a placeholder has no direction of its own.
 */
export function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      aria-hidden="true"
      className={cn("animate-pulse rounded-(--r-sm) bg-sunken", className)}
      {...props}
    />
  );
}

/**
 * Wraps one or more `Skeleton`s and carries the accessible loading state.
 *
 * `label` becomes a visually-hidden status message. Because the live region
 * is rendered together with its text on first paint, this announces on
 * insertion only when the content subsequently changes — which is the
 * behaviour we want, and the reason the label is provided up front.
 */
export function LoadingRegion({
  label,
  className,
  children,
  ...props
}: React.ComponentProps<"div"> & { label: string }) {
  return (
    <div
      data-slot="loading-region"
      aria-busy="true"
      aria-live="polite"
      className={cn("flex min-w-0 flex-col gap-(--s-2)", className)}
      {...props}
    >
      <span className="sr-only">{label}</span>
      {children}
    </div>
  );
}