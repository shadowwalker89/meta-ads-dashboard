/**
 * Shared semantic status vocabulary for the Ledger primitives.
 *
 * This exists so `StatusChip`, `Alert`, `StateBlock` and `Region` cannot
 * drift into four parallel tone maps — the exact duplication the Phase 0
 * audit found in the admin surfaces (six separate status-tone objects).
 *
 * The tone union is CLOSED and exported as a runtime array so it can be
 * validated. There is deliberately no way to pass a raw colour: intent is
 * expressed as a semantic tone, never as a hex value.
 *
 * Contrast (verified numerically in the Phase 0 design report, reference
 * surface = `--surface`):
 *   wash text  = `--ink` on the wash  -> 13.3:1 light / 11.6-12.4:1 dark
 *   hue dot    = full-opacity tone    -> 4.22-6.93:1 on the wash
 * Two consequences are baked in below:
 *   1. The dot is NEVER reduced in opacity (at 70% it fails 3:1 in light).
 *   2. `accent` gets NO tint wash: `color-mix(in oklab, teal 14%, white)`
 *      resolves to a neutral grey and destroys the hue, so the selected
 *      state is expressed as a sunken fill plus an accent border instead.
 */

export const STATUS_TONES = [
  "neutral",
  "positive",
  "caution",
  "critical",
  "info",
  "accent",
] as const;

export type StatusTone = (typeof STATUS_TONES)[number];

export function isStatusTone(value: unknown): value is StatusTone {
  return (
    typeof value === "string" &&
    (STATUS_TONES as readonly string[]).includes(value)
  );
}

/** Background for a status surface: the tone washed into `--surface`. */
const TONE_WASH: Record<StatusTone, string> = {
  neutral: "bg-sunken",
  positive:
    "bg-[color-mix(in_oklab,var(--positive)_14%,var(--surface))] dark:bg-[color-mix(in_oklab,var(--positive)_16%,var(--surface))]",
  caution:
    "bg-[color-mix(in_oklab,var(--caution)_14%,var(--surface))] dark:bg-[color-mix(in_oklab,var(--caution)_16%,var(--surface))]",
  critical:
    "bg-[color-mix(in_oklab,var(--critical)_14%,var(--surface))] dark:bg-[color-mix(in_oklab,var(--critical)_16%,var(--surface))]",
  info: "bg-[color-mix(in_oklab,var(--info)_14%,var(--surface))] dark:bg-[color-mix(in_oklab,var(--info)_16%,var(--surface))]",
  accent: "bg-sunken",
};

/** The hue dot. Always full opacity — see the note at the top of this file. */
const TONE_DOT: Record<StatusTone, string> = {
  neutral: "bg-ink-2",
  positive: "bg-positive",
  caution: "bg-caution",
  critical: "bg-critical",
  info: "bg-info",
  accent: "bg-accent",
};

/** Extra classes the `accent` tone needs (a tint wash would read as grey). */
const TONE_EXTRA: Partial<Record<StatusTone, string>> = {
  accent: "border border-accent",
};

export function statusWashClass(tone: StatusTone): string {
  return `${TONE_WASH[tone]} ${TONE_EXTRA[tone] ?? ""}`.trim();
}

export function statusDotClass(tone: StatusTone): string {
  return TONE_DOT[tone];
}

/**
 * Inline-start status rail for a region. Only the tones that mean
 * "look at this" get one; `neutral` and `accent` return nothing so a
 * caller cannot render a meaningless rail.
 */
export function statusRailClass(tone: StatusTone): string | undefined {
  switch (tone) {
    case "critical":
      return "border-s-2 border-s-critical";
    case "caution":
      return "border-s-2 border-s-caution";
    case "info":
      return "border-s-2 border-s-info";
    default:
      return undefined;
  }
}