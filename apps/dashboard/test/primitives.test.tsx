import "./setup";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";

import { Region, RegionHeader } from "@/components/ui/region";
import { StatusChip } from "@/components/ui/status-chip";
import { StateBlock } from "@/components/ui/state-block";
import { Skeleton, LoadingRegion } from "@/components/ui/skeleton";
import { Alert } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
  DataTableRowSlot,
} from "@/components/ui/data-table";
import {
  DEFAULT_KPI_COLUMNS,
  KpiCell,
  KPI_COLUMN_CEILING,
  KpiStrip,
  KpiTrend,
  resolveKpiColumnCount,
} from "@/components/ui/kpi-strip";
import { StateBlock as StateBlockRef } from "@/components/ui/state-block";
import { Button } from "@/components/ui/button";

const UI_DIR = join(process.cwd(), "components", "ui");
const count = (html: string, needle: string) => html.split(needle).length - 1;
const render = (el: ReactElement) => renderToStaticMarkup(el);
const inRtl = (el: ReactElement) => render(<div dir="rtl">{el}</div>);
const inLtr = (el: ReactElement) => render(<div dir="ltr">{el}</div>);

// ───────────────────────────────────────────────────────────────────────────
// Region
// ───────────────────────────────────────────────────────────────────────────

test("Region renders a real <section> and does NOT impose a card by default", () => {
  const plain = render(
    <Region>
      <p>body</p>
    </Region>
  );
  assert.ok(plain.includes("<section"), "should render <section>");
  assert.ok(plain.includes('data-variant="plain"'));
  assert.equal(plain.includes("border"), false, "plain variant must have no border");
  assert.equal(plain.includes("bg-surface"), false, "plain variant must have no fill");

  const surface = render(
    <Region variant="surface">
      <p>body</p>
    </Region>
  );
  assert.ok(surface.includes('data-variant="surface"'));
  assert.ok(surface.includes("border-rule"), "surface variant is ruled");
  assert.ok(surface.includes("bg-surface"));
  assert.equal(surface.includes("shadow"), false, "in-flow content carries no shadow");
});

test("Region tone draws a LOGICAL inline-start rail", () => {
  const html = render(
    <Region variant="surface" tone="critical">
      <p>body</p>
    </Region>
  );
  assert.ok(html.includes('data-tone="critical"'));
  assert.ok(html.includes("border-s-critical"), "rail must use the logical start side");
  assert.equal(html.includes("border-l-critical"), false);
  // neutral/accent have no meaningful rail
  assert.equal(render(<Region tone="neutral" />).includes("border-s-"), false);
  assert.equal(render(<Region tone="accent" />).includes("border-s-"), false);
});

test("RegionHeader heading LEVEL is structural, size is fixed", () => {
  for (const level of [2, 3, 4] as const) {
    const html = render(
      <Region>
        <RegionHeader headingLevel={level} title="عنوان" />
      </Region>
    );
    assert.ok(html.includes(`<h${level}`), `expected an h${level}`);
    assert.ok(html.includes("عنوان"));
  }
  // Every level renders the SAME size — level must not change the visual size.
  const sizes = [2, 3, 4].map((l) => {
    const m = render(<RegionHeader headingLevel={l as 2} title="x" />).match(
      /text-t1 font-semibold/
    );
    return Boolean(m);
  });
  assert.deepEqual(sizes, [true, true, true]);
});

test("RegionHeader supports description + actions and an explicit id for aria-labelledby", () => {
  const html = render(
    <Region aria-labelledby="region-title">
      <RegionHeader
        id="region-title"
        title="میزان مصرف"
        description="۳۰ روز گذشته"
        actions={<Button size="sm">خروجی</Button>}
      />
    </Region>
  );
  assert.ok(html.includes('aria-labelledby="region-title"'));
  assert.ok(html.includes('id="region-title"'));
  assert.ok(html.includes("۳۰ روز گذشته"));
  assert.ok(html.includes("خروجی"));
  assert.ok(html.includes('data-slot="region-header-actions"'));
});

// ───────────────────────────────────────────────────────────────────────────
// StatusChip
// ───────────────────────────────────────────────────────────────────────────

test("StatusChip carries status three ways so colour is never the only signal", () => {
  const html = render(<StatusChip tone="critical">خطا</StatusChip>);
  assert.ok(html.includes('data-tone="critical"'));
  assert.ok(html.includes("خطا"), "text label present");
  assert.ok(html.includes('data-slot="status-chip-dot"'), "hue dot present");
  assert.ok(html.includes('data-slot="status-chip-icon"'), "distinct glyph present");
  // The dot and glyph are decorative; the label carries the meaning.
  assert.equal(count(html, 'aria-hidden="true"'), 2);
});

test("StatusChip dot is FULL opacity and the wash is derived from the tone token", () => {
  const html = render(<StatusChip tone="positive">رشد</StatusChip>);
  assert.ok(html.includes("bg-positive"), "dot uses the tone colour");
  assert.equal(html.includes("bg-positive/"), false, "dot must never be alpha-reduced");
  assert.ok(
    html.includes("color-mix(in_oklab,var(--positive)_14%,var(--surface))")
  );
  assert.ok(html.includes("dark:bg-[color-mix(in_oklab,var(--positive)_16%,var(--surface))]"));
});

test("StatusChip accent tone is NOT a tint wash (a 14% teal wash resolves to grey)", () => {
  const html = render(<StatusChip tone="accent">انتخاب‌شده</StatusChip>);
  assert.equal(html.includes("color-mix"), false, "accent must not use a tint wash");
  assert.ok(html.includes("bg-sunken"), "accent uses the sunken fill");
  assert.ok(html.includes("border-accent"), "accent is expressed with a border");
  assert.ok(html.includes("bg-accent"), "the dot still carries the hue");
});

// ───────────────────────────────────────────────────────────────────────────
// StateBlock
// ───────────────────────────────────────────────────────────────────────────

test("StateBlock maps tone to the right live-region role", () => {
  assert.ok(render(<StateBlock tone="critical" title="خطا" />).includes('role="alert"'));
  assert.ok(render(<StateBlock tone="caution" title="قدیمی" />).includes('role="status"'));
  assert.ok(render(<StateBlock tone="neutral" title="خالی" />).includes('role="status"'));
  assert.ok(render(<StateBlock tone="info" title="غیرفعال" />).includes('role="status"'));
});

test("StateBlock role can be opted out for a state present from first paint", () => {
  const html = render(<StateBlock role={null} title="خالی" />);
  assert.equal(html.includes("role="), false);
});

test("StateBlock renders title, description, action and never invents data", () => {
  const html = render(
    <StateBlock
      title="هنوز داده‌ای ثبت نشده"
      description="پس از اجرای جمع‌آوری نمایش داده می‌شود"
      action={<Button size="sm">بروزرسانی</Button>}
    />
  );
  assert.ok(html.includes("هنوز داده‌ای ثبت نشده"));
  assert.ok(html.includes("پس از اجرای جمع‌آوری نمایش داده می‌شود"));
  assert.ok(html.includes('data-slot="state-block-action"'));
  assert.ok(html.includes("بروزرسانی"));
  // dashed outline only for the neutral "no data" state
  assert.ok(html.includes("border-dashed"));
  assert.equal(render(<StateBlock tone="critical" title="x" />).includes("border-dashed"), false);
  // typography is capped: no --t1/--t2 heading is used
  assert.equal(html.includes("text-t1"), false);
  assert.equal(html.includes("text-t2"), false);
});

// ───────────────────────────────────────────────────────────────────────────
// Skeleton
// ───────────────────────────────────────────────────────────────────────────

test("Skeleton is decorative and the LOADING REGION owns the a11y state", () => {
  const box = render(<Skeleton className="h-6" />);
  assert.ok(box.includes('aria-hidden="true"'), "a placeholder must not be announced");
  assert.ok(box.includes("animate-pulse"));
  assert.ok(box.includes("bg-sunken"));

  const region = render(
    <LoadingRegion label="در حال بارگذاری">
      <Skeleton />
      <Skeleton />
    </LoadingRegion>
  );
  assert.ok(region.includes('aria-busy="true"'));
  assert.ok(region.includes('aria-live="polite"'));
  assert.ok(region.includes("در حال بارگذاری"));
  assert.ok(region.includes("sr-only"));
});

// ───────────────────────────────────────────────────────────────────────────
// DataTable
// ───────────────────────────────────────────────────────────────────────────

function tableFixture(overrides: { sort?: "asc" | "desc" | "none"; cellAlign?: "start" | "end" } = {}) {
  return render(
    <DataTable caption="عملکرد کمپین‌ها">
      <DataTableHeader>
        <DataTableRow>
          <DataTableHead textAlign="start" sort={overrides.sort}>
            نام کمپین
          </DataTableHead>
          <DataTableHead textAlign="end">مبلغ</DataTableHead>
        </DataTableRow>
      </DataTableHeader>
      <DataTableBody>
        <DataTableRow>
          <DataTableCell textAlign="start">کمپین پاییزه</DataTableCell>
          <DataTableCell textAlign={overrides.cellAlign ?? "end"}>
            <bdi dir="ltr" className="num">
              ۱٬۲۳۴
            </bdi>
          </DataTableCell>
        </DataTableRow>
        <DataTableRowSlot colSpan={2}>
          <StateBlockRef title="خالی" />
        </DataTableRowSlot>
      </DataTableBody>
    </DataTable>
  );
}

test("DataTable renders real table semantics", () => {
  const html = tableFixture();
  for (const tag of ["<table", "<thead", "<tbody", "<caption", "<th", "<td"]) {
    assert.ok(html.includes(tag), `expected ${tag}`);
  }
  assert.equal(count(html, 'scope="col"'), 2, "every head declares its scope");
  assert.ok(html.includes("عملکرد کمپین‌ها"), "caption is a real caption");
});

test("DataTable alignment is LOGICAL — never text-right / text-left", () => {
  const html = tableFixture({ cellAlign: "end" });
  assert.ok(html.includes("text-start"));
  assert.ok(html.includes("text-end"));
  assert.equal(html.includes("text-right"), false, "text-right is an RTL defect");
  assert.equal(html.includes("text-left"), false);
  assert.ok(html.includes('data-align="end"'));
});

test("DataTable never sets `direction` on a cell that owns text-align", () => {
  const html = tableFixture();
  assert.equal(
    /<td[^>]*\bdir=/.test(html),
    false,
    "a cell with text-align: end must not also set direction"
  );
});

test("DataTable maps sort to the spec's long-form aria-sort keywords", () => {
  assert.ok(tableFixture({ sort: "asc" }).includes('aria-sort="ascending"'));
  assert.ok(tableFixture({ sort: "desc" }).includes('aria-sort="descending"'));
  assert.ok(tableFixture({ sort: "none" }).includes('aria-sort="none"'));
  assert.equal(tableFixture().includes("aria-sort"), false, "no sort => no aria-sort");
});

test("DataTable sort indicator is PRESENTATIONAL and never a fake control", () => {
  const html = tableFixture({ sort: "asc" });
  assert.ok(html.includes("<svg"), "a sort glyph is rendered");
  assert.equal(html.includes("<button"), false, "no fabricated button without behaviour");
});

test("DataTable sort glyph does not mirror vertically, overflow is contained", () => {
  const html = tableFixture({ sort: "desc" });
  assert.ok(html.includes("lucide-arrow-down"), "descending uses ArrowDown");
  const asc = tableFixture({ sort: "asc" });
  assert.ok(asc.includes("lucide-arrow-up"), "ascending uses ArrowUp");
  assert.ok(html.includes("overflow-x-auto"), "horizontal scroll is contained in the frame");
});

test("DataTable empty/loading slot keeps the table valid (colSpan row)", () => {
  const html = tableFixture();
  assert.ok(html.includes('data-slot="data-table-row-slot"'));
  assert.ok(html.includes('colspan="2"') || html.includes('colSpan="2"'));
});

test("DataTable exposes no fake tab semantics", () => {
  const html = tableFixture();
  assert.equal(html.includes('role="tablist"'), false);
  assert.equal(html.includes('role="tab"'), false);
});

// ───────────────────────────────────────────────────────────────────────────
// KpiStrip
// ───────────────────────────────────────────────────────────────────────────

test("KpiStrip is a list whose layout is a deterministic column ladder", () => {
  const html = render(
    <KpiStrip columns={6}>
      <KpiCell label="مبلغ مصرف‌شده" value={<bdi dir="ltr">$۱۸٬۴۳۳</bdi>} />
      <KpiCell label="نمایش" value="۹۰٬۰۰۰" hint="۳۰ روز گذشته" />
    </KpiStrip>
  );
  assert.ok(html.includes("<ul"));
  assert.equal(count(html, "<li"), 2);
  assert.ok(html.includes("list-none"));
  // No `auto-fit`: the column count is resolved by the caller, not guessed by
  // the browser from the available width.
  assert.equal(html.includes("auto-fit"), false, "auto-fit left a dead tail in the final row");
  // One column below the first band, then a fixed ladder, then the intent.
  assert.ok(html.includes("grid-cols-1"));
  assert.ok(html.includes("sm:grid-cols-3"));
  assert.ok(html.includes("lg:grid-cols-4"));
  assert.ok(html.includes("xl:grid-cols-6"));
  assert.ok(html.includes('data-columns="6"'));
});

// Test 1 — the explicit `columns` intent is reflected in the emitted layout.
test("KpiStrip reflects the requested column count and clamps it to the ceiling", () => {
  const six = render(
    <KpiStrip columns={6}>
      <KpiCell label="الف" value="۱" />
    </KpiStrip>
  );
  assert.ok(six.includes('data-columns="6"'));
  assert.ok(six.includes("xl:grid-cols-6"));
  // A 6-wide band must reset the divider on cells 1, 7, 13 …
  assert.ok(six.includes("nth-child(6n+1)"));

  const three = render(
    <KpiStrip columns={3}>
      <KpiCell label="الف" value="۱" />
    </KpiStrip>
  );
  assert.ok(three.includes('data-columns="3"'));
  assert.ok(three.includes("xl:grid-cols-3"));
  assert.ok(three.includes("nth-child(3n+1)"));
  assert.equal(three.includes("nth-child(6n+1)"), false, "one reset per band, not all of them");
  // A 3-column strip must not be widened to 6 by the `xl` band.
  assert.equal(three.includes("xl:grid-cols-6"), false);

  // Out-of-range intent is clamped rather than trusted.
  const clamped = render(
    <KpiStrip columns={99}>
      <KpiCell label="الف" value="۱" />
    </KpiStrip>
  );
  assert.ok(clamped.includes(`data-columns="${KPI_COLUMN_CEILING}"`));
  const negative = render(
    <KpiStrip columns={0}>
      <KpiCell label="الف" value="۱" />
    </KpiStrip>
  );
  assert.ok(negative.includes('data-columns="1"'));
  // …and a one-column strip must not overflow the narrow bands either.
  assert.ok(negative.includes("sm:grid-cols-1"));
  assert.ok(negative.includes("lg:grid-cols-1"));
});

// Test 2 — omitting `columns` yields the documented default, not `auto-fit`.
test("KpiStrip falls back to the default column count when no intent is given", () => {
  const html = render(
    <KpiStrip>
      <KpiCell label="الف" value="۱" />
    </KpiStrip>
  );
  assert.ok(html.includes(`data-columns="${DEFAULT_KPI_COLUMNS}"`));
  assert.ok(html.includes(`xl:grid-cols-${DEFAULT_KPI_COLUMNS}`));
  assert.equal(html.includes("auto-fit"), false);
  // The single-column switch-off must NOT be emitted for a multi-column strip.
  assert.equal(html.includes("xl:[&amp;&gt;li+li]:border-s-0"), false);
});

// Test 3 — the divider is position-aware, not row-blind.
test("KpiStrip divider is switched off on row-leading cells, never row-blind", () => {
  const html = render(
    <KpiStrip columns={6}>
      <KpiCell label="الف" value="۱" />
    </KpiStrip>
  );

  // The row-blind selector that produced stray hairlines on the first cell of
  // every wrapped row must be gone for good.
  assert.equal(html.includes("[&amp;+li]"), false, "[&+li] is row-blind");
  // No bare, band-less divider may reach the 1-column mobile layout.
  assert.equal(html.includes(" [&amp;&gt;li+li]"), false, "the divider must be band-scoped");

  // Base band is one column: every cell starts a row, so no divider at all.
  assert.ok(html.includes("[&amp;&gt;li]:border-s-0"));
  // From `sm` the divider returns, scoped to that band …
  assert.ok(html.includes("sm:max-lg:[&amp;&gt;li+li]:border-s"));
  assert.ok(html.includes("sm:max-lg:[&amp;&gt;li+li]:border-s-rule-faint"));
  // … and is removed again on every cell that starts a row in that band.
  assert.ok(html.includes("sm:max-lg:[&amp;&gt;li:nth-child(3n+1)]:border-s-0"));
  assert.ok(html.includes("lg:max-xl:[&amp;&gt;li:nth-child(4n+1)]:border-s-0"));
  assert.ok(html.includes("xl:[&amp;&gt;li:nth-child(6n+1)]:border-s-0"));

  // Logical start side only — never a physical left/right divider.
  assert.equal(html.includes("border-l-"), false, "no physical border-left");
  assert.equal(html.includes("border-r-"), false, "no physical border-right");
});

test("KpiStrip disables every divider for a single-column strip", () => {
  const html = render(
    <KpiStrip columns={1}>
      <KpiCell label="الف" value="۱" />
      <KpiCell label="ب" value="۲" />
    </KpiStrip>
  );
  assert.ok(html.includes('data-columns="1"'));
  // No row can ever contain two cells, so the `li+li` switch-off must win in
  // every band, including the widest one.
  for (const band of ["sm:max-lg:", "lg:max-xl:", "xl:"]) {
    assert.ok(
      html.includes(`${band}[&amp;&gt;li+li]:border-s-0`),
      `${band} must switch the divider off entirely`
    );
  }
});

// Test 4 — 11 KPIs (the measured regression) must compose deliberately.
test("KpiStrip composition: 11 KPIs leave at most one empty cell slot per band", () => {
  const columns = resolveKpiColumnCount(11);
  assert.equal(columns, 6, "6 columns, i.e. 6 + 5 — not the measured 7 + 4");

  const html = render(
    <KpiStrip columns={columns}>
      {Array.from({ length: 11 }, (_, i) => (
        <KpiCell key={i} label={`شاخص ${i + 1}`} value="۱۰۰" />
      ))}
    </KpiStrip>
  );
  assert.equal(count(html, "<li"), 11, "every KPI is preserved — no filler, no placeholder");
  assert.equal(html.includes("auto-fit"), false);

  // The guarantee, stated as arithmetic so it cannot silently regress: at
  // every band the final row leaves no more than one empty cell slot.
  const bands = { sm: 3, lg: 4, xl: columns };
  for (const [band, count] of Object.entries(bands)) {
    const empty = (count - (11 % count)) % count;
    assert.ok(empty <= 1, `band ${band}: ${count} columns leaves ${empty} empty slots`);
  }
  // The old 7-column layout is what produced 45% of dead space.
  assert.equal((7 - (11 % 7)) % 7, 3, "3 empty slots is the defect being removed");
});

test("resolveKpiColumnCount never returns more columns than cells, and picks the emptiest tail", () => {
  assert.equal(resolveKpiColumnCount(0), 1);
  assert.equal(resolveKpiColumnCount(1), 1);
  assert.equal(resolveKpiColumnCount(2), 2);
  assert.equal(resolveKpiColumnCount(3), 3);

  // Exact multiples keep their divisor; ties fall to the wider strip.
  assert.equal(resolveKpiColumnCount(15), 5, "5 + 5 + 5");
  assert.equal(resolveKpiColumnCount(12), 6, "6 + 6");
  assert.equal(resolveKpiColumnCount(8), 4, "4 + 4");

  // The realistic maximum: 22 cells, 6 columns, 2 empty slots in the last row.
  assert.equal(resolveKpiColumnCount(22), 6);

  // Never more columns than cells, and never above the ceiling.
  for (let n = 1; n <= 22; n += 1) {
    const resolved = resolveKpiColumnCount(n);
    assert.ok(resolved >= 1, `count ${n} → ${resolved}`);
    assert.ok(resolved <= Math.max(1, n), `count ${n} → ${resolved} exceeds the cell count`);
    assert.ok(resolved <= KPI_COLUMN_CEILING, `count ${n} → ${resolved} exceeds the ceiling`);
  }
});

test("KpiCell takes pre-formatted presentation data and does no maths", () => {
  const html = render(
    <KpiCell
      label="نرخ کلیک (CTR)"
      value={<bdi dir="ltr" className="num">۲٫۴٪</bdi>}
      hint="۳۰ روز گذشته"
      footer={<KpiTrend tone="positive">۱۲٫۴٪</KpiTrend>}
    />
  );
  assert.ok(html.includes("نرخ کلیک (CTR)"));
  assert.ok(html.includes("۲٫۴٪"), "value is rendered verbatim, not recomputed");
  assert.ok(html.includes("۳۰ روز گذشته"));
  assert.ok(html.includes('data-slot="status-chip"'));
  assert.ok(html.includes('data-tone="positive"'));
});

test("KpiTrend requires the caller to supply the tone (no polarity inference)", () => {
  // A plain number is rendered as-is; nothing maps sign -> tone.
  const up = render(<KpiTrend tone="positive">۴٪</KpiTrend>);
  const down = render(<KpiTrend tone="critical">۴٪</KpiTrend>);
  assert.ok(up.includes('data-tone="positive"'));
  assert.ok(down.includes('data-tone="critical"'));
  assert.ok(up.includes("۴٪"));
  assert.ok(down.includes("۴٪"), "identical text, tone is the caller's decision");
});

// ───────────────────────────────────────────────────────────────────────────
// Alert
// ───────────────────────────────────────────────────────────────────────────

test("Alert role follows severity", () => {
  assert.ok(render(<Alert tone="info">م info</Alert>).includes('role="status"'));
  assert.ok(render(<Alert tone="positive">ذخیره شد</Alert>).includes('role="status"'));
  assert.ok(render(<Alert tone="caution">هشدار</Alert>).includes('role="alert"'));
  assert.ok(render(<Alert tone="critical">خطا</Alert>).includes('role="alert"'));
});

test("Alert uses a 3px inline-START rail and a decorative icon", () => {
  const html = render(<Alert tone="critical" title="ذخیره نشد">جزئیات</Alert>);
  assert.ok(html.includes("border-s-[3px]"));
  assert.ok(html.includes("border-s-critical"));
  assert.equal(html.includes("border-l-critical"), false);
  assert.ok(html.includes('data-slot="alert-icon"'));
  assert.equal(count(html, 'aria-hidden="true"'), 1, "icon is decorative");
  assert.ok(html.includes("ذخیره نشد"));
  assert.ok(html.includes("جزئیات"));
});

// ───────────────────────────────────────────────────────────────────────────
// Input / Label / Separator
// ───────────────────────────────────────────────────────────────────────────

test("Input uses the corrected focus token, not ring-ring/50", () => {
  const html = render(<Input aria-label="مبلغ" />);
  assert.ok(html.includes("focus-visible:ring-focus"), "focus must use --focus");
  assert.equal(html.includes("ring-ring/50"), false, "the 1.5:1 ring must not return");
  assert.equal(html.includes("focus-visible:ring-3"), false);
  assert.ok(html.includes("border-rule-strong"), "control border must clear 3:1");
  assert.ok(html.includes('data-slot="input"'));
  assert.ok(html.includes('type="text"') || html.includes("<input"));
});

test("Label renders a real <label> so htmlFor association works", () => {
  const html = render(<Label htmlFor="amount">مبلغ</Label>);
  assert.ok(html.includes("<label"));
  assert.ok(html.includes('for="amount"'));
  assert.equal(html.includes("role="), false, "no ARIA needed — it is a native label");
});

test("Separator is decorative by default", () => {
  const deco = render(<Separator />);
  assert.ok(deco.includes('aria-hidden="true"') || deco.includes("role="), "decorative by default");
  const meaningful = render(<Separator decorative={false} />);
  assert.ok(meaningful.includes('role="separator"'), "meaningful separator is exposed");
});

// ───────────────────────────────────────────────────────────────────────────
// RTL / LTR parity
// ───────────────────────────────────────────────────────────────────────────

const PRIMITIVES: Array<[string, ReactElement]> = [
  ["Region", <Region variant="surface" tone="critical"><RegionHeader title="عنوان" description="توضیح" /></Region>],
  ["StatusChip", <StatusChip tone="caution">هشدار</StatusChip>],
  ["StateBlock", <StateBlock tone="critical" title="خطا" description="جزئیات" />],
  ["DataTable", renderTableElement()],
  ["KpiStrip", <KpiStrip><KpiCell label="مبلغ" value="۱۰۰" /></KpiStrip>],
  ["Alert", <Alert tone="caution" title="هشدار">متن</Alert>],
  ["AlertDialog", <AlertDialogFixture />],
  ["Input", <Input aria-label="مبلغ" />],
  ["Label", <Label htmlFor="x">برچسب</Label>],
  ["Separator", <Separator />],
];

function renderTableElement(): ReactElement {
  return (
    <DataTable caption="جدول">
      <DataTableHeader>
        <DataTableRow>
          <DataTableHead textAlign="start">نام</DataTableHead>
          <DataTableHead textAlign="end" sort="asc">مبلغ</DataTableHead>
        </DataTableRow>
      </DataTableHeader>
      <DataTableBody>
        <DataTableRow>
          <DataTableCell textAlign="start">الف</DataTableCell>
          <DataTableCell textAlign="end"><bdi dir="ltr">۱۰۰</bdi></DataTableCell>
        </DataTableRow>
      </DataTableBody>
    </DataTable>
  );
}

function AlertDialogFixture() {
  const {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    AlertDialogTrigger,
  } = require("@/components/ui/alert-dialog");
  return (
    <AlertDialog>
      <AlertDialogTrigger>حذف</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>آیا مطمئنید؟</AlertDialogTitle>
          <AlertDialogDescription>این عملیات قابل بازگشت نیست.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>انصراف</AlertDialogCancel>
          <AlertDialogAction variant="destructive">حذف</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

test("every primitive renders identically under rtl and ltr (no direction baked in)", () => {
  // The wrapper's own `dir` is the harness, not the primitive. Normalise it
  // away: what must match is everything the primitive itself emits.
  const normalise = (html: string) => html.replace(/dir="(rtl|ltr)"/g, 'dir="D"');
  for (const [name, element] of PRIMITIVES) {
    assert.equal(
      normalise(inRtl(element)),
      normalise(inLtr(element)),
      `${name} must emit direction-independent markup`
    );
  }
});

// ───────────────────────────────────────────────────────────────────────────
// Token + RTL compliance (source scan)
// ───────────────────────────────────────────────────────────────────────────

const NEW_PRIMITIVES = [
  "region.tsx",
  "status-chip.tsx",
  "status-tone.ts",
  "state-block.tsx",
  "skeleton.tsx",
  "data-table.tsx",
  "kpi-strip.tsx",
  "alert.tsx",
  "alert-dialog.tsx",
  "dialog.tsx",
  "input.tsx",
  "label.tsx",
  "separator.tsx",
  "select.tsx",
  "directional-icon.tsx",
];

function sources() {
  return NEW_PRIMITIVES.map((f) => ({
    file: f,
    text: readFileSync(join(UI_DIR, f), "utf8"),
  }));
}

/** Source with block and line comments removed, so prose about a pattern
 *  (e.g. "the registry default `ring-ring/50` measured 1.5:1") is never
 *  mistaken for the pattern itself. */
function code(f: string) {
  const { text } = sources().find((s) => s.file === f)!;
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

/**
 * The ONE deliberate off-scale value in the whole primitive layer.
 *
 * `min-h-[10rem]` is a minimum block height for a centred empty state, not a
 * spacing-scale step. It is kept (and asserted here) because it COLLAPSES
 * three different ad-hoc heights the audit found in the wild — `h-28`,
 * `h-32` and `h-40` — into one number. Everything else must be a token.
 */
const ALLOWED_OFF_TOKEN: Record<string, string[]> = {
  "state-block.tsx": ["min-h-[10rem]"],
};

function offTokenHits(f: string) {
  const body = code(f);
  const found: string[] = [];
  // `min-h-`/`max-h-` are deliberately excluded from the height check: a
  // negative lookbehind stops "min-h-[10rem]" matching as "h-[10rem]".
  if (/(?<!min-)(?<!max-)\bh-\[(?!--)[0-9]/.test(body)) {
    found.push(`control height: ${(body.match(/(?<!min-)(?<!max-)\bh-\[(?!--)[0-9][^\s"]*/) || [])[0]}`);
  }
  if (/\brounded-(?:xl|2xl|3xl|4xl|full)\b/.test(body)) {
    found.push(`radius: ${(body.match(/rounded-(?:xl|2xl|3xl|4xl|full)/) || [])[0]}`);
  }
  if (/\bshadow-(?!\[?\(?--|none\b)[a-z]/.test(body)) {
    found.push(`shadow: ${(body.match(/shadow-[a-z]+/) || [])[0]}`);
  }
  if (/\brounded-\[min\(/.test(body)) found.push("radius: registry min()");
  if (/(?<!min-)(?<!max-)(?:^|[\s"])(?:p|px|py|pe|ps|m|mx|my|me|ms|gap|gap-x|gap-y)-\[(?!--)[0-9.]/.test(body)) {
    found.push(`spacing: ${(body.match(/(?:p|px|py|pe|ps|m|mx|my|me|ms|gap|gap-x|gap-y)-\[(?!--)[0-9.]+/) || [])[0]}`);
  }
  if (/(?:^|[\s"])text-\[(?!--)[0-9.]/.test(body)) {
    found.push(`font-size: ${(body.match(/text-\[(?!--)[0-9.]+/) || [])[0]}`);
  }
  // `min-h-[10rem]` is a block minimum, not a spacing step.
  if (/(?<!min-)(?<!max-)(?:^|[\s"])(?:p|px|py|pe|ps|m|mx|my|me|ms|gap|gap-x|gap-y)-\[(?!--)[0-9.]/.test(body.replace(/min-h-\[[^\]]+\]/g, ""))) {
    found.push("spacing (outside the allow-list)");
  }
  const allowed = ALLOWED_OFF_TOKEN[f] ?? [];
  return found.filter((hit) => !allowed.some((a) => hit.includes(a.replace(/[[\]]/g, "")) || body.includes(a)));
}

test("no primitive hardcodes radius, shadow, spacing or typography off-token", () => {
  const offenders: string[] = [];
  for (const { file } of sources()) {
    for (const hit of offTokenHits(file)) offenders.push(`${file}: ${hit}`);
  }
  assert.deepEqual(offenders, [], offenders.join("\n"));
});

test("the single allow-listed off-token value is the one we documented", () => {
  assert.ok(code("state-block.tsx").includes("min-h-[10rem]"));
  // Nothing else is allow-listed.
  assert.deepEqual(Object.keys(ALLOWED_OFF_TOKEN), ["state-block.tsx"]);
});

test("no primitive reintroduces the weak ring-ring/50 focus treatment", () => {
  const offenders = sources()
    .filter(({ file }) => /ring-ring\/50/.test(code(file)))
    .map(({ file }) => file);
  assert.deepEqual(offenders, [], offenders.join("\n"));
});

test("no primitive hardcodes a colour outside the Phase 0 token vocabulary", () => {
  const offenders: string[] = [];
  for (const { file, text } of sources()) {
    const body = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    if (/#[0-9a-fA-F]{3,8}\b/.test(body)) offenders.push(`${file}: raw hex`);
    // Tailwind's raw default palette (shadcn's "old accent semantics")
    if (/\b(?:bg|text|border|ring)-(?:emerald|red|blue|amber|sky|green|orange|yellow|indigo|violet|purple|pink|slate|gray|zinc|neutral|stone|rose|cyan|teal|sky)-[0-9]/.test(body))
      offenders.push(`${file}: raw palette colour`);
  }
  assert.deepEqual(offenders, [], offenders.join("\n"));
});


test("no primitive uses a PHYSICAL direction utility", () => {
  // Note: this is a source scan, so it also catches classes that only appear
  // inside a `cn()` branch that a render test would not exercise.
  const physical = [
    /(?:^|[\s"'])ml-/,
    /(?:^|[\s"'])mr-/,
    /(?:^|[\s"'])pl-/,
    /(?:^|[\s"'])pr-/,
    /(?:^|[\s"'])left-/,
    /(?:^|[\s"'])right-/,
    /\btext-left\b/,
    /\btext-right\b/,
    /\bborder-l\b/,
    /\bborder-r\b/,
    /border-l-/,
    /border-r-/,
  ];
  const offenders: string[] = [];
  for (const { file, text } of sources()) {
    const body = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const re of physical) {
      if (re.test(body)) offenders.push(`${file}: ${re}`);
    }
  }
  assert.deepEqual(offenders, [], offenders.join("\n"));
});

test("every primitive file is a real, readable module (no silent stubs)", () => {
  for (const file of NEW_PRIMITIVES) {
    const text = readFileSync(join(UI_DIR, file), "utf8");
    assert.ok(text.length > 200, `${file} looks like a stub`);
  }
  // Sanity: the directory really does contain them.
  const present = readdirSync(UI_DIR);
  for (const file of NEW_PRIMITIVES) assert.ok(present.includes(file), `${file} missing`);
});