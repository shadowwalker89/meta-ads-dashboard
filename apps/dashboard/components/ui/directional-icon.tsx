"use client";

import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight } from "lucide-react";
import { useDashboardLang } from "@/components/layout/language-provider";

export type DirectionalIconName = "back" | "forward" | "sortAsc" | "sortDesc";

/**
 * Direction-aware glyph map.
 *
 * `back` / `forward` mirror between RTL and LTR: the chevron that points
 * "back" points right in Persian (reading right-to-left) and left in
 * English. `sortAsc` / `sortDesc` are deliberately NOT mirrored — sorting
 * is a vertical axis in both scripts, so flipping them would be wrong.
 *
 * The glyph itself is always decorative: it sits next to visible text or
 * inside a control that carries its own accessible name, so it is hidden
 * from assistive technology here rather than read out as "chevron right".
 */
const GLYPHS = {
  back: { rtl: ChevronRight, ltr: ChevronLeft },
  forward: { rtl: ChevronLeft, ltr: ChevronRight },
} as const;

/**
 * Renders a direction-aware icon driven by the single document direction
 * source (`<html dir>`), read here through the dashboard language context.
 *
 * Use this instead of importing a chevron/arrow directly anywhere the glyph
 * encodes "back" or "forward". It exists so direction is decided in ONE
 * place rather than being re-guessed per component.
 *
 * Non-directional icons (check, close, search, status glyphs…) must keep
 * using lucide-react directly — do not wrap icons that do not encode a
 * reading direction.
 */
export function DirectionalIcon({
  name,
  className,
}: {
  name: DirectionalIconName;
  className?: string;
}) {
  const { dir } = useDashboardLang();

  const Glyph =
    name === "sortAsc"
      ? ArrowUp
      : name === "sortDesc"
        ? ArrowDown
        : GLYPHS[name][dir];

  return <Glyph className={className} aria-hidden="true" />;
}