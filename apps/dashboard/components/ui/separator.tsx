"use client"

import * as React from "react"
import { Separator as SeparatorPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

/**
 * shadcn/Radix primitive, adapted to the Phase 0 "Ledger" token vocabulary.
 *
 * `decorative` defaults to true (as the registry default does) so a purely
 * visual rule is removed from the accessibility tree. Pass
 * `decorative={false}` when the separator genuinely carries meaning, and
 * Radix then exposes it as a `separator` role.
 */
function Separator({
  className,
  orientation = "horizontal",
  decorative = true,
  ...props
}: React.ComponentProps<typeof SeparatorPrimitive.Root>) {
  return (
    <SeparatorPrimitive.Root
      data-slot="separator"
      decorative={decorative}
      orientation={orientation}
      className={cn(
        "shrink-0 bg-rule data-horizontal:h-px data-horizontal:w-full data-vertical:w-px data-vertical:self-stretch",
        className
      )}
      {...props}
    />
  )
}

export { Separator }