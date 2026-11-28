"use client"

import * as React from "react"
import { Label as LabelPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

/**
 * shadcn/Radix primitive, adapted to the Phase 0 "Ledger" token vocabulary.
 *
 * A real `<label>` underneath (Radix renders one), so `htmlFor` association,
 * click-to-focus and the accessible name all come from the platform rather
 * than from ARIA. Type size comes from `--t-1`.
 */
function Label({
  className,
  ...props
}: React.ComponentProps<typeof LabelPrimitive.Root>) {
  return (
    <LabelPrimitive.Root
      data-slot="label"
      className={cn(
        "flex items-center gap-(--s-2) text-t-1 leading-none font-medium text-ink select-none group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
}

export { Label }