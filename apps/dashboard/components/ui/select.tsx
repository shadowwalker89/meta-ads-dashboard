"use client"

import * as React from "react"
import { Select as SelectPrimitive } from "radix-ui"
import { ChevronDownIcon, ChevronUpIcon, CheckIcon } from "lucide-react"

import { cn } from "@/lib/utils"

/**
 * shadcn/Radix primitive, adapted to the Phase 0 "Ledger" token vocabulary.
 *
 * Deviations from the generated registry default, and why:
 *  - every physical side utility was converted to its logical equivalent
 *    (`pr-*` -> `pe-*`, `pl-*` -> `ps-*`, `right-2` -> `end-2`), so the
 *    control mirrors correctly in Persian RTL.
 *  - focus uses `ring-focus` (full opacity). The registry default
 *    `ring-ring/50` measured 1.5:1 and failed WCAG 2.2 SC 1.4.11 / 2.4.11.
 *  - height / padding / radius / type come from `--control-h`, `--s-*`,
 *    `--r-sm`, `--t-1`; the overlay uses the approved `--elev-1`.
 *  - `focus:bg-accent` was written as `focus:bg-sunken`. `--accent` is the
 *    Ledger BRAND token; shadcn's `--accent` is a hover SURFACE and is
 *    aliased to `--accent-surface`. Both resolve to `--sunken` today, but
 *    spelling `--sunken` keeps a future brand change from silently
 *    repainting every hover state.
 */
function Select({ ...props }: React.ComponentProps<typeof SelectPrimitive.Root>) {
  return <SelectPrimitive.Root data-slot="select" {...props} />
}

function SelectGroup({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Group>) {
  return (
    <SelectPrimitive.Group
      data-slot="select-group"
      className={cn("scroll-my-1 p-(--s-1)", className)}
      {...props}
    />
  )
}

function SelectValue({ ...props }: React.ComponentProps<typeof SelectPrimitive.Value>) {
  return <SelectPrimitive.Value data-slot="select-value" {...props} />
}

function SelectTrigger({
  className,
  size = "default",
  children,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Trigger> & {
  size?: "sm" | "default"
}) {
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      data-size={size}
      className={cn(
        "flex w-fit items-center justify-between gap-(--s-2) rounded-(--r-sm) border border-rule-strong bg-surface pe-(--s-2) ps-(--s-3) text-t-1 whitespace-nowrap text-ink transition-colors outline-none select-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-critical aria-invalid:ring-2 aria-invalid:ring-critical data-placeholder:text-ink-2 data-[size=default]:h-(--control-h) data-[size=sm]:h-(--s-7) *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-(--s-2)",
        className
      )}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon asChild>
        <ChevronDownIcon
          className="pointer-events-none size-(--icon-sm) text-ink-2"
          aria-hidden="true"
        />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  )
}

function SelectContent({
  className,
  children,
  position = "item-aligned",
  align = "center",
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Content>) {
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        data-slot="select-content"
        data-align-trigger={position === "item-aligned"}
        className={cn(
          "relative z-50 max-h-(--radix-select-content-available-height) min-w-(--radix-select-trigger-width) origin-(--radix-select-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-(--r-md) bg-overlay text-t-1 text-ink shadow-(--elev-1) duration-(--dur) data-[align-trigger=true]:animate-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          className
        )}
        position={position}
        align={align}
        {...props}
      >
        <SelectScrollUpButton />
        <SelectPrimitive.Viewport
          data-position={position}
          className="data-[position=popper]:h-(--radix-select-trigger-height) data-[position=popper]:w-full data-[position=popper]:min-w-(--radix-select-trigger-width)"
        >
          {children}
        </SelectPrimitive.Viewport>
        <SelectScrollDownButton />
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  )
}

function SelectLabel({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Label>) {
  return (
    <SelectPrimitive.Label
      data-slot="select-label"
      className={cn("px-(--s-3) py-(--s-1) text-t-2 text-ink-2", className)}
      {...props}
    />
  )
}

function SelectItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      className={cn(
        "relative flex w-full cursor-default items-center gap-(--s-2) rounded-(--r-sm) py-(--s-1) pe-(--s-6) ps-(--s-3) text-t-1 text-ink outline-hidden select-none focus:bg-sunken focus:text-ink data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-(--icon-sm) *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-(--s-2)",
        className
      )}
      {...props}
    >
      <span className="pointer-events-none absolute end-(--s-3) flex size-(--icon-sm) items-center justify-center">
        <SelectPrimitive.ItemIndicator>
          <CheckIcon className="pointer-events-none" aria-hidden="true" />
        </SelectPrimitive.ItemIndicator>
      </span>
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
    </SelectPrimitive.Item>
  )
}

function SelectSeparator({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Separator>) {
  return (
    <SelectPrimitive.Separator
      data-slot="select-separator"
      className={cn("pointer-events-none -mx-1 my-(--s-1) h-px bg-rule", className)}
      {...props}
    />
  )
}

function SelectScrollUpButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollUpButton>) {
  return (
    <SelectPrimitive.ScrollUpButton
      data-slot="select-scroll-up-button"
      className={cn(
        "z-10 flex cursor-default items-center justify-center bg-overlay py-(--s-1) [&_svg:not([class*='size-'])]:size-(--icon-sm)",
        className
      )}
      {...props}
    >
      {/* Vertical affordance — deliberately NOT direction-mirrored. */}
      <ChevronUpIcon aria-hidden="true" />
    </SelectPrimitive.ScrollUpButton>
  )
}

function SelectScrollDownButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollDownButton>) {
  return (
    <SelectPrimitive.ScrollDownButton
      data-slot="select-scroll-down-button"
      className={cn(
        "z-10 flex cursor-default items-center justify-center bg-overlay py-(--s-1) [&_svg:not([class*='size-'])]:size-(--icon-sm)",
        className
      )}
      {...props}
    >
      {/* Vertical affordance — deliberately NOT direction-mirrored. */}
      <ChevronDownIcon aria-hidden="true" />
    </SelectPrimitive.ScrollDownButton>
  )
}

export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
}