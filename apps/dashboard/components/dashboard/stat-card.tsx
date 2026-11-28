import * as React from "react"
import { HelpCircle } from "lucide-react"
import { cn } from "@/lib/utils"
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "@/components/ui/tooltip"

export interface StatCardTrend {
  /**
   * Signed or unsigned numeric value, e.g. 12.4 for "+12.4%".
   * Direction is derived from `direction`, not from the sign of this number,
   * so callers can pass either a raw delta or an already-formatted magnitude.
   */
  value: number
  direction: "up" | "down"
  /**
   * Optional label shown after the value, e.g. "نسبت به ماه قبل".
   */
  label?: string
}

export interface StatCardProps extends React.ComponentProps<"div"> {
  /** عنوان اصلی متریک، مثلا "Impressions" */
  title: string
  /** مقدار اصلی، از قبل فرمت‌شده توسط caller (عدد یا رشته) */
  value: string | number
  /** توضیح تکمیلی زیر مقدار اصلی */
  description?: string
  /** متن راهنمای کوتاه نمایش داده‌شده در تولتیپ */
  helpText?: string
  /** برچسب دسترسی برای دکمه راهنما */
  helpAriaLabel?: string
  /** روند مثبت/منفی نسبت به دوره قبل */
  trend?: StatCardTrend
  /** مقایسه با دوره قبل در دسترس/قابل اعتماد نیست → «—» به‌جای روند */
  trendNa?: boolean
  /** آیکون اختیاری (برای استفاده آینده) */
  icon?: React.ReactNode
}

const TREND_CLASSES = {
  up: "bg-emerald-500/10 text-emerald-600 dark:bg-emerald-400/10 dark:text-emerald-400",
  down: "bg-destructive/10 text-destructive",
  na: "bg-muted text-muted-foreground",
} as const

/**
 * کارت فشرده نمایش یک KPI منفرد (Impressions، Reach، Spend و ...).
 * کاملا presentational است: هیچ داده‌ای fetch نمی‌کند و هیچ mock دیفالتی
 * ندارد؛ تمام مقادیر از طریق props تزریق می‌شوند. آیکون به‌صورت عمدی خنثی
 * (muted) رندر می‌شود تا فضای رنگی آرام بماند — فقط روند مثبت/منفی رنگ
 * معنایی دارد.
 */
function StatCard({
  title,
  value,
  description,
  helpText,
  helpAriaLabel,
  trend,
  trendNa,
  icon,
  className,
  ...props
}: StatCardProps) {
  return (
    <div
      data-slot="stat-card"
      className={cn(
        "flex min-w-0 flex-col gap-(--s-15) rounded-lg border border-border bg-card p-3.5 text-card-foreground shadow-sm",
        className
      )}
      {...props}
    >
      <div className="flex items-center justify-between gap-(--s-2)">
        <span className="flex items-center gap-(--s-1) truncate text-t-2 font-medium leading-4 text-muted-foreground">
          {title}
          {helpText ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label={helpAriaLabel ?? title}
                  className="inline-flex shrink-0 items-center justify-center rounded-full text-muted-foreground/60 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:text-foreground"
                >
                  <HelpCircle className="size-3.5" aria-hidden="true" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top" className="max-w-48 text-center leading-relaxed">
                {helpText}
              </TooltipContent>
            </Tooltip>
          ) : null}
        </span>
        {icon ? (
          <span
            data-slot="stat-card-icon"
            className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground [&_svg]:size-3.5"
          >
            {icon}
          </span>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-x-(--s-15) gap-y-(--s-05)">
        <span className="text-t1 font-semibold text-foreground tabular-nums">
          {value}
        </span>
        {trend ? (
          <span
            data-slot="stat-card-trend"
            data-direction={trend.direction}
            className={cn(
              "inline-flex items-center gap-(--s-1) rounded-full px-(--s-15) py-(--s-05) text-t-2 font-semibold",
              TREND_CLASSES[trend.direction]
            )}
          >
            <span aria-hidden="true">
              {trend.direction === "up" ? "▲" : "▼"}
            </span>
            {trend.value}%
          </span>
        ) : trendNa ? (
          <span
            data-slot="stat-card-trend"
            data-direction="na"
            className={cn(
              "inline-flex items-center rounded-full px-(--s-15) py-(--s-05) text-t-2 font-medium",
              TREND_CLASSES.na
            )}
          >
            —
          </span>
        ) : null}
      </div>

      {description || trend?.label ? (
        <span className="truncate text-t-2 leading-4 text-muted-foreground">
          {description}
          {description && trend?.label ? " · " : null}
          {trend?.label}
        </span>
      ) : null}
    </div>
  )
}

export { StatCard }