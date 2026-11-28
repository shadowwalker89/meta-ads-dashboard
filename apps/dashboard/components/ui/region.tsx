import * as React from "react";

import { cn } from "@/lib/utils";
import { statusRailClass, type StatusTone } from "@/components/ui/status-tone";

/**
 * Ledger `Region` — the single semantic grouping primitive.
 *
 * It replaces the fourteen hand-rolled card/panel wrappers found across the
 * admin surfaces in the Phase 0 audit. Structure in Ledger comes from
 * hairlines, not from floating boxes, so a Region is NOT a card by default:
 *
 *   variant="plain"    (default) no frame — grouping and rhythm only
 *   variant="surface"  1px rule + surface fill — the usual data container
 *   variant="sunken"   1px rule + sunken fill — nested inside a surface
 *
 * In-flow content carries NO shadow. `--elev-*` is reserved for overlays.
 *
 * `tone` adds a 2px inline-START status rail. The rail is a shape cue that
 * survives greyscale; the accompanying meaning must be stated in text
 * elsewhere (e.g. a `StatusChip`), because the rail itself is decorative.
 */
export type RegionVariant = "plain" | "surface" | "sunken";

const HEADING_TAG = { 2: "h2", 3: "h3", 4: "h4" } as const;

export type RegionHeadingLevel = keyof typeof HEADING_TAG;

export function Region({
  variant = "plain",
  tone,
  className,
  ...props
}: React.ComponentProps<"section"> & {
  variant?: RegionVariant;
  tone?: StatusTone;
}) {
  return (
    <section
      data-slot="region"
      data-variant={variant}
      data-tone={tone}
      className={cn(
        "flex min-w-0 flex-col gap-(--s-3)",
        variant === "surface" &&
          "rounded-(--r-md) border border-rule bg-surface p-(--s-5)",
        variant === "sunken" &&
          "rounded-(--r-md) border border-rule bg-sunken p-(--s-4)",
        tone && statusRailClass(tone),
        className
      )}
      {...props}
    />
  );
}

/**
 * The heading band for a Region.
 *
 * Heading LEVEL is chosen for document structure and the SIZE comes from the
 * same CSS regardless of level — this is deliberate. The Phase 0 audit found
 * five different recipes for one conceptual heading level, chosen by eye.
 */
export function RegionHeader({
  headingLevel = 2,
  id,
  title,
  description,
  actions,
  className,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  headingLevel?: RegionHeadingLevel;
  id?: string;
  title?: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  const Heading = HEADING_TAG[headingLevel];

  return (
    <div
      data-slot="region-header"
      className={cn(
        "flex flex-wrap items-start justify-between gap-x-(--s-4) gap-y-(--s-2) border-b border-rule pb-(--s-2)",
        className
      )}
      {...props}
    >
      <div className="flex min-w-0 flex-col gap-(--s-05)">
        {title ? (
          <Heading
            data-slot="region-header-title"
            id={id}
            className="text-t1 font-semibold text-ink"
          >
            {title}
          </Heading>
        ) : null}
        {description ? (
          <p
            data-slot="region-header-description"
            className="text-t-1 text-ink-2"
          >
            {description}
          </p>
        ) : null}
        {children}
      </div>
      {actions ? (
        <div
          data-slot="region-header-actions"
          className="flex shrink-0 flex-wrap items-center gap-(--s-2)"
        >
          {actions}
        </div>
      ) : null}
    </div>
  );
}