import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

/**
 * The Ledger typography steps are CUSTOM Tailwind theme keys (`--text-t-2`
 * … `--text-t2` in globals.css), not entries in tailwind-merge's built-in
 * scale. Left unregistered, tailwind-merge cannot tell that `text-t-1` is a
 * FONT SIZE, so it files it under `text-color` — and then silently DROPS it
 * the moment another `text-*` class is merged in:
 *
 *   twMerge("text-t-1 font-medium", "text-secondary-foreground")
 *     -> "font-medium text-secondary-foreground"        // text-t-1 gone
 *   twMerge("text-sm font-medium",     "text-secondary-foreground")
 *     -> "text-sm font-medium text-secondary-foreground" // both survive
 *
 * That is a silent typography failure: the component renders, the token is
 * still in the source, and the browser shows the wrong size. Registering the
 * steps explicitly keeps font-size and text-color in separate conflict groups.
 */
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [{ text: ["t-2", "t-1", "t0", "t1", "t2"] }],
    },
  },
})

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}