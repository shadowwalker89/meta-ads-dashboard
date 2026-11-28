import * as React from "react";
import {
  CircleAlert,
  CircleCheck,
  Info,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { statusWashClass, type StatusTone } from "@/components/ui/status-tone";

/**
 * Ledger `Alert` — a non-modal, in-flow message.
 *
 * It replaces the bare feedback paragraphs the audit found scattered
 * through the admin forms: nine `<p className="text-t-1 text-destructive">`
 * and eight `text-emerald-600`, none of which had live-region semantics.
 *
 * Role follows severity: `info` / `positive` are `role="status"` (polite,
 * non-interrupting); `caution` / `critical` are `role="alert"` (assertive).
 *
 * The 3px inline-START rail is the severity cue; the icon and the text carry
 * the same information independently, so severity is never colour-only.
 */
export type AlertTone = Extract<
  StatusTone,
  "info" | "positive" | "caution" | "critical"
>;

const TONE_ICON: Record<AlertTone, LucideIcon> = {
  info: Info,
  positive: CircleCheck,
  caution: TriangleAlert,
  critical: CircleAlert,
};

const ALERTIVE_TONES: readonly AlertTone[] = ["caution", "critical"];

export function Alert({
  tone = "info",
  title,
  icon,
  action,
  role,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"div">, "title" | "role"> & {
  tone?: AlertTone;
  title?: React.ReactNode;
  icon?: LucideIcon;
  action?: React.ReactNode;
  role?: React.AriaRole | null;
}) {
  const Icon = icon ?? TONE_ICON[tone];
  const resolvedRole: React.AriaRole | undefined =
    role === undefined ? (ALERTIVE_TONES.includes(tone) ? "alert" : "status") : role ?? undefined;

  return (
    <div
      data-slot="alert"
      data-tone={tone}
      role={resolvedRole}
      className={cn(
        "flex flex-wrap items-start gap-(--s-2) rounded-(--r-sm) border border-rule border-s-[3px] p-(--s-2) text-t-1 text-ink",
        tone === "info" && "border-s-info",
        tone === "positive" && "border-s-positive",
        tone === "caution" && "border-s-caution",
        tone === "critical" && "border-s-critical",
        statusWashClass(tone),
        className
      )}
      {...props}
    >
      <Icon
        data-slot="alert-icon"
        aria-hidden="true"
        className="mt-(--s-05) size-(--icon-sm) shrink-0 text-ink-2"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-(--s-05)">
        {title ? (
          <p data-slot="alert-title" className="font-medium text-ink">
            {title}
          </p>
        ) : null}
        {children ? (
          <div data-slot="alert-body" className="text-ink-2">
            {children}
          </div>
        ) : null}
      </div>
      {action ? (
        <div
          data-slot="alert-action"
          className="flex shrink-0 items-center gap-(--s-2)"
        >
          {action}
        </div>
      ) : null}
    </div>
  );
}