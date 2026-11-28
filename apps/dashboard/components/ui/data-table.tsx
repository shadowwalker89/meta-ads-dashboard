import * as React from "react";

import { cn } from "@/lib/utils";
import { DirectionalIcon } from "@/components/ui/directional-icon";

/**
 * Ledger `DataTable` — one semantic table shell for the whole product.
 *
 * It replaces the four hand-rolled `<table>` implementations the Phase 0
 * audit found, which between them carried three cell-padding conventions and
 * two header-alignment conventions.
 *
 * PRESENTATION ONLY. There is no sorting, pagination, filtering, column
 * resizing, virtualisation or data fetching here. Where a column is
 * sortable, `DataTableHead` renders a *presentational* sort glyph only —
 * it never fabricates a `<button>` with no behaviour. Wiring the sort control
 * is the caller's job.
 *
 * Accessibility:
 *   - a real `<table>` with `<thead>` / `<tbody>` / `<th scope>` / `<td>`
 *   - `caption` renders a real `<caption>` (pass your own `className` if you
 *     want it visually hidden rather than visible)
 *   - `sort` maps to `aria-sort`, which assistive technology announces
 *   - `align="end"` maps to the LOGICAL `text-end`, so figures align to the
 *     reading-end edge in both Persian and English. Never `text-right`.
 *   - numeric cells are expected to wrap their glyph run in
 *     `<bdi>` + the `.num` utility; the primitive deliberately does not set
 *     `direction` on the cell, because `text-align: end` resolves against the
 *     element's OWN direction and would push figures to the opposite edge
 *     from their own header.
 *
 * Responsiveness: horizontal overflow is contained in the table's own frame
 * so a wide table never breaks the page.
 */

export function DataTable({
  caption,
  className,
  containerClassName,
  children,
  ...props
}: React.ComponentProps<"table"> & {
  /** Rendered as a real `<caption>`. */
  caption?: React.ReactNode;
  /** Classes for the overflow frame that contains the table. */
  containerClassName?: string;
}) {
  return (
    <div
      data-slot="data-table-frame"
      className={cn(
        "min-w-0 overflow-x-auto rounded-(--r-md) border border-rule-strong bg-surface",
        containerClassName
      )}
    >
      <table
        data-slot="data-table"
        className={cn(
          "w-full border-separate border-spacing-0 text-t-1 text-ink",
          className
        )}
        {...props}
      >
        {caption ? (
          <caption
            data-slot="data-table-caption"
            className="caption-side:top px-(--s-3) pb-(--s-2) text-start text-t-1 text-ink-2"
          >
            {caption}
          </caption>
        ) : null}
        {children}
      </table>
    </div>
  );
}

export function DataTableHeader({
  className,
  ...props
}: React.ComponentProps<"thead">) {
  return <thead data-slot="data-table-header" className={cn(className)} {...props} />;
}

export function DataTableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return <tbody data-slot="data-table-body" className={cn(className)} {...props} />;
}

export function DataTableFooter({
  className,
  ...props
}: React.ComponentProps<"tfoot">) {
  return <tfoot data-slot="data-table-footer" className={cn(className)} {...props} />;
}

/** Header row. `bg-sunken` band + a `--rule-strong` underline. */
export function DataTableRow({
  className,
  ...props
}: React.ComponentProps<"tr">) {
  return (
    <tr
      data-slot="data-table-row"
      className={cn("border-b border-rule", className)}
      {...props}
    />
  );
}

export type DataTableAlign = "start" | "end" | "center";

/** React's `aria-sort` takes the spec's long-form keywords, not "asc"/"desc". */
const ARIA_SORT = {
  asc: "ascending",
  desc: "descending",
  none: "none",
} as const;

export function DataTableHead({
  textAlign = "start",
  sort,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"th">, "align"> & {
  textAlign?: DataTableAlign;
  /**
   * Presentational sort state. Renders an `aria-hidden` glyph and sets
   * `aria-sort`; it does NOT create an interactive control.
   */
  sort?: "asc" | "desc" | "none";
}) {
  return (
    <th
      data-slot="data-table-head"
      data-align={textAlign}
      scope={props.scope ?? "col"}
      aria-sort={sort ? ARIA_SORT[sort] : undefined}
      className={cn(
        "bg-sunken px-(--s-3) py-(--s-2) text-t-2 font-medium text-ink-2",
        textAlign === "start" && "text-start",
        textAlign === "end" && "text-end",
        textAlign === "center" && "text-center",
        className
      )}
      {...props}
    >
      <span className="inline-flex items-center gap-(--s-1)">
        {children}
        {sort === "asc" || sort === "desc" ? (
          <DirectionalIcon
            name={sort === "asc" ? "sortAsc" : "sortDesc"}
            className="size-(--icon-sm) shrink-0 text-ink-2"
          />
        ) : null}
      </span>
    </th>
  );
}

export function DataTableCell({
  textAlign = "start",
  className,
  ...props
}: Omit<React.ComponentProps<"td">, "align"> & {
  textAlign?: DataTableAlign;
}) {
  return (
    <td
      data-slot="data-table-cell"
      data-align={textAlign}
      className={cn(
        "h-(--row-h) px-(--s-3) py-(--s-2) text-t-1",
        textAlign === "start" && "text-start",
        textAlign === "end" && "text-end tabular-nums",
        textAlign === "center" && "text-center",
        className
      )}
      {...props}
    />
  );
}

/**
 * A full-width placeholder row, so an empty or loading table stays a VALID
 * table (a `<StateBlock>` cannot legally sit directly inside `<tbody>`).
 * Drop a `StateBlock` or a `LoadingRegion` in here.
 */
export function DataTableRowSlot({
  colSpan,
  className,
  children,
  ...props
}: React.ComponentProps<"tr"> & { colSpan: number }) {
  return (
    <tr data-slot="data-table-row-slot" className={cn("border-b-0", className)} {...props}>
      <td colSpan={colSpan} className="p-0">
        {children}
      </td>
    </tr>
  );
}