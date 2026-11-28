import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * shadcn/Radix primitive, adapted to the Phase 0 "Ledger" token vocabulary.
 *
 * Deviations from the generated registry default, and why:
 *  - focus uses `ring-focus` (full opacity). The registry default is
 *    `ring-ring/50`, which measured 1.5:1 and failed WCAG 2.2 SC 1.4.11 /
 *    2.4.11. Phase 1 corrected the same defect on Button.
 *  - geometry comes from tokens (`--control-h`, `--r-sm`, `--s-3`,
 *    `--t-1`) instead of ad-hoc `h-8` / `rounded-lg` / `px-2.5` / `text-base`.
 *  - the control border is `--rule-strong`, which is the token that
 *    measures >= 3:1 against every surface in both themes.
 */
function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "h-(--control-h) w-full min-w-0 rounded-(--r-sm) border border-rule-strong bg-surface px-(--s-3) text-t-1 text-ink transition-colors outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-t-1 file:text-ink placeholder:text-ink-2 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-focus disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-sunken disabled:opacity-50 aria-invalid:border-critical aria-invalid:ring-2 aria-invalid:ring-critical",
        className
      )}
      {...props}
    />
  )
}

export { Input }