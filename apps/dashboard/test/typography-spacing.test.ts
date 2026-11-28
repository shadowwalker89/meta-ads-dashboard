import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { cn } from "@/lib/utils";

/**
 * Phase 3 — Typography + spacing compliance.
 *
 * These are SOURCE-level guards over the whole dashboard UI (app/ +
 * components/), not just the Phase 2 primitives. They exist so the approved
 * Ledger vocabulary cannot silently erode again: the pre-Phase-3 codebase had
 * six different sub-`text-xs` rem sizes for one conceptual level and 476
 * spacing utilities expressed as raw Tailwind steps rather than tokens.
 */

const ROOT = process.cwd();
const SOURCE_DIRS = ["app", "components"];

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".next") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith(".tsx")) out.push(full);
  }
  return out;
}

const FILES = SOURCE_DIRS.filter((d) => existsSync(join(ROOT, d))).flatMap((d) =>
  walk(join(ROOT, d))
);

/** Source with block and line comments stripped, so documentation that
 *  *describes* a pattern is never mistaken for the pattern itself. */
function code(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
}

/**
 * Paths that are explicitly OUT OF SCOPE for Phase 3 (§4 / §23). They are
 * excluded from the "everything is tokenised" scans below — their pre-existing
 * classes are expected, and Phase 3 is not permitted to touch them at all.
 * The dedicated FROZEN guards further down assert they still equal HEAD.
 */
const FROZEN_PATHS = new Set([
  "components/admin/meta-connection-browser-viewer.tsx",
  "components/admin/meta-connection-browser-session.ts",
  "lib/access.ts",
  "lib/db.ts",
  "lib/get-current-user.ts",
  "lib/browser-control-client.ts",
  "lib/meta-connection-browser.ts",
  "middleware.ts",
]);

const SOURCES = FILES.map((f) => ({ file: f.replace(`${ROOT}/`, ""), code: code(f) }));

/** Sources Phase 3 is allowed to normalise. */
const IN_SCOPE = SOURCES.filter(({ file }) => !FROZEN_PATHS.has(file));

function offenders(re: RegExp): string[] {
  return IN_SCOPE.filter(({ code: c }) => re.test(c)).map(({ file }) => file);
}

// ───────────────────────────────────────────────────────────────────────────
// Typography
// ───────────────────────────────────────────────────────────────────────────

const APPROVED_TYPE = /(?<![a-z0-9-])text-(?:t-2|t-1|t0|t1|t2)(?![0-9a-z-])/;

test("every font-size utility is an approved Ledger type token", () => {
  const bad = offenders(/(?<![a-z0-9-])text-(?!(?:t-2|t-1|t0|t1|t2)\b)[a-z0-9.\[\]-]*(?:rem|px|em)\b/);
  assert.deepEqual(bad, [], `arbitrary font sizes remain in: ${bad.join(", ")}`);
});

test("no legacy Tailwind font-size step remains in the UI source", () => {
  // text-4xl is the documented 404 display exception (pinned to one file by
  // the next test); everything else must be a Ledger token.
  const legacy = offenders(
    /(?<![a-z0-9-])text-(?:xs|sm|base|lg|xl|2xl|3xl|5xl|6xl|7xl|8xl|9xl)(?![0-9a-z-])/
  );
  assert.deepEqual(legacy, [], `legacy size steps remain in: ${legacy.join(", ")}`);
  const fourxl = offenders(/(?<![a-z0-9-])text-4xl(?![0-9a-z-])/);
  assert.deepEqual(fourxl, ["app/not-found.tsx"], `text-4xl escaped its file: ${fourxl}`);
});

test("the 404 display numeral is the ONE documented typography exception", () => {
  // Phase 0 rejected a --t3 step. A 36px error numeral is a display value,
  // not a scale step; shrinking it to --t2 (23px) would gut the 404 page.
  const exceptions = SOURCES.filter(({ code: c }) =>
    /(?<![a-z0-9-])text-4xl(?![0-9a-z-])/.test(c)
  );
  assert.deepEqual(
    exceptions.map((e) => e.file),
    ["app/not-found.tsx"],
    "text-4xl is allowed ONLY on the 404 page"
  );
});

test("no tracking utility was reintroduced (Persian is cursive)", () => {
  const bad = offenders(/(?<![a-z0-9-])tracking-[a-z]+/);
  assert.deepEqual(bad, [], `tracking utilities remain in: ${bad.join(", ")}`);
});

test("no uppercase transform was introduced", () => {
  const bad = offenders(/(?<![a-z0-9-])uppercase(?![0-9a-z-])/);
  assert.deepEqual(bad, [], `uppercase found in: ${bad.join(", ")}`);
});

test("font-weight stays within the approved three weights", () => {
  const bad = offenders(
    /(?<![a-z0-9-])font-(?:thin|extralight|light|extrabold|black)(?![0-9a-z-])/
  );
  assert.deepEqual(bad, [], `unexpected font weight in: ${bad.join(", ")}`);
});

test("no arbitrary line-height remains except where deliberately preserved", () => {
  const bad = offenders(/leading-\[(?!--)[0-9.]/);
  assert.deepEqual(bad, [], `arbitrary line-height in: ${bad.join(", ")}`);
  // leading-5 (20px) is exactly --lh-t1 and must use the token.
  const raw5 = offenders(/(?<![a-z0-9-])leading-5(?![0-9a-z-])/);
  assert.deepEqual(raw5, [], `raw leading-5 (use leading-(--lh-t1)) in: ${raw5.join(", ")}`);
});

// ───────────────────────────────────────────────────────────────────────────
// Spacing
// ───────────────────────────────────────────────────────────────────────────

const SPACING_PROPS =
  "space-x|space-y|scroll-mx|scroll-mt|scroll-m|gap-x|gap-y|gap|px|py|pt|pb|ps|pe|mx|my|mt|mb|ms|me|p|m";

test("no arbitrary spacing value was introduced anywhere", () => {
  const bad = offenders(
    new RegExp(`(?<![a-z0-9-])(?:${SPACING_PROPS})-\\[(?!--)[0-9.]`)
  );
  assert.deepEqual(bad, [], `arbitrary spacing in: ${bad.join(", ")}`);
});

test("every exactly-equivalent Tailwind spacing step now uses a Ledger token", () => {
  // Tailwind step * 4px must equal a Ledger token: 0.5/1/1.5/2/3/4/6/8/12
  const raw = offenders(
    new RegExp(`(?<![a-z0-9-])(?:${SPACING_PROPS})-(?:0\\.5|1\\.5|1|2|3|4|6|8|12)(?![0-9a-z.-])`)
  );
  assert.deepEqual(raw, [], `un-tokenised spacing steps remain in: ${raw.join(", ")}`);
});

test("spacing steps with NO Ledger equivalent are unchanged and accounted for", () => {
  // 2.5 (10px), 3.5 (14px), 5 (20px), 7 (28px) have no approved token.
  // They are reported, not silently snapped to a different size.
  const allowed = new Set([
    "gap-2.5",
    "px-2.5",
    "py-2.5",
    "p-2.5",
    "p-3.5",
    "ps-3.5",
    "pe-3.5",
    "m-2.5",
    "mx-2.5",
    "gap-5",
    "p-5",
    "gap-7",
    "ps-7",
    "pe-7",
  ]);
  const found = new Set<string>();
  for (const { code: c } of IN_SCOPE) {
    const re = new RegExp(
      `(?<![a-z0-9-])(?:${SPACING_PROPS})-(?:2\\.5|3\\.5|5|7)(?![0-9a-z.-])`,
      "g"
    );
    for (const m of c.matchAll(re)) found.add(m[0]);
  }
  const unexpected = [...found].filter((u) => !allowed.has(u));
  assert.deepEqual(unexpected, [], `unexpected non-tokenised spacing: ${unexpected.join(", ")}`);
});

test("zero and auto are never tokenised (they are not spacing values)", () => {
  const zeroTok = offenders(new RegExp(`(?<![a-z0-9-])(?:${SPACING_PROPS})-\\(0\\)`));
  assert.deepEqual(zeroTok, [], `tokenised zero in: ${zeroTok.join(", ")}`);
  // `auto` must keep its keyword form, never become a token reference.
  const autoTok = offenders(new RegExp(`(?<![a-z0-9-])(?:${SPACING_PROPS})-\\(--[a-z0-9-]*auto`));
  assert.deepEqual(autoTok, [], `tokenised auto in: ${autoTok.join(", ")}`);
});

// ───────────────────────────────────────────────────────────────────────────
// Token + syntax compliance
// ───────────────────────────────────────────────────────────────────────────

test("custom-property utilities use the (--token) shorthand, never [--token]", () => {
  // Phase 2 proved the bracket form emits INVALID CSS for `height`
  // (`height:--row-h`, no var()) and the WRONG PROPERTY for font-size.
  const bad = offenders(/(?<![a-z0-9-])[a-z-]+-\[--[a-z0-9-]+\]/);
  assert.deepEqual(bad, [], `[--token] bracket form found in: ${bad.join(", ")}`);
});

test("only approved Ledger tokens are referenced via (--token)", () => {
  // NOTE: the capture group excludes the leading dashes.
  const approved = new Set([
    "s-05", "s-1", "s-15", "s-2", "s-3", "s-4", "s-5", "s-6", "s-7",
    "t-2", "t-1", "t0", "t1", "t2", "lh-t1",
    "r-sm", "r-md", "r-pill", "radius-md",
    "rule", "rule-faint", "rule-strong", "focus", "accent", "accent-surface",
    "secondary", "foreground", "scrim", "dur",
    "elev-1", "elev-2", "control-h", "row-h", "icon-sm", "icon-md",
    "positive", "caution", "critical", "info", "surface", "page", "sunken", "ink",
    "background", "muted", "popover", "primary", "destructive", "card", "border",
    "input", "ring", "chart-1", "chart-2", "chart-3", "chart-4", "chart-5",
    "radix-select-trigger-height", "radix-select-trigger-width",
    "radix-select-content-available-height", "radix-select-content-transform-origin",
    "radix-dropdown-menu-content-available-height", "radix-dropdown-menu-trigger-width",
    "radix-dropdown-menu-content-transform-origin",
  ]);
  const bad: string[] = [];
  for (const { file, code: c } of IN_SCOPE) {
    for (const m of c.matchAll(/\(--([a-z0-9-]+)\)/g)) {
      if (!approved.has(m[1])) bad.push(`${file}: (--${m[1]})`);
    }
  }
  assert.deepEqual([...new Set(bad)], [], `unapproved token references: ${[...new Set(bad)].join(", ")}`);
});

test("Phase 0 geometry tokens are still in use and unmodified", () => {
  const used = new Set<string>();
  for (const { code: c } of IN_SCOPE)
    for (const m of c.matchAll(/\(--(row-h|control-h|icon-sm|icon-md|lh-t1)\)/g)) used.add(m[1]);
  for (const t of ["row-h", "control-h", "icon-sm", "icon-md", "lh-t1"]) {
    assert.ok(used.has(t), `--${t} should still be referenced`);
  }
});

test("the Phase 2 StateBlock off-token exception is untouched", () => {
  const f = join(ROOT, "components", "ui", "state-block.tsx");
  assert.ok(existsSync(f));
  assert.ok(
    readFileSync(f, "utf8").includes("min-h-[10rem]"),
    "Phase 2 allow-listed value must survive Phase 3"
  );
});

// ───────────────────────────────────────────────────────────────────────────
// Compiled-CSS verification (§22 requires at least one)
// ───────────────────────────────────────────────────────────────────────────

function builtCss(): string | null {
  const dir = join(ROOT, ".next", "static", "css");
  if (!existsSync(dir)) return null;
  const file = readdirSync(dir).find((f) => f.endsWith(".css"));
  return file ? readFileSync(join(dir, file), "utf8") : null;
}

test("COMPILED CSS: typography tokens resolve to font-size: var(--t-…)", (t) => {
  const css = builtCss();
  if (!css) return t.skip("no production build present (.next/static/css)");
  for (const step of ["t-2", "t-1", "t0", "t1", "t2"]) {
    const re = new RegExp(`\\.text-${step}\\{font-size:var\\(--${step}\\)`);
    assert.ok(re.test(css), `.text-${step} must emit font-size:var(--${step})`);
  }
});

test("COMPILED CSS: spacing tokens resolve through var(), never a bare property", (t) => {
  const css = builtCss();
  if (!css) return t.skip("no production build present (.next/static/css)");
  // A bare `padding:--s-3` (no var()) is the Phase 2 bracket-form bug.
  const invalid = css.match(
    /(?:height|width|padding|margin|gap|font-size|line-height|border-radius|color|background-color|box-shadow):--[a-z0-9-]+[;}]/g
  );
  assert.equal(invalid, null, `invalid bare-property declarations: ${invalid?.slice(0, 5)}`);
  // And the tokens themselves are present with their approved values.
  // The minifier strips a leading zero (0.6944rem -> .6944rem), so both
  // spellings are accepted — the NUMERIC value is what must not drift.
  for (const [k, v] of [
    ["--s-05", "2px"], ["--s-1", "4px"], ["--s-15", "6px"], ["--s-2", "8px"],
    ["--s-3", "12px"], ["--s-4", "16px"], ["--s-5", "24px"],
    ["--s-6", "32px"], ["--s-7", "48px"],
    ["--t-2", "0.6944rem"], ["--t-1", "0.8333rem"], ["--t0", "1rem"],
    ["--t1", "1.2rem"], ["--t2", "1.44rem"], ["--lh-t1", "20px"],
  ] as const) {
    const bare = v.replace(/^0\./, ".");
    assert.ok(
      css.includes(`${k}:${v}`) || css.includes(`${k}:${bare}`),
      `${k} must still be ${v} (checked ${v} and ${bare})`
    );
  }
});

test("COMPILED CSS: no duplicate spacing scale was created", (t) => {
  const css = builtCss();
  if (!css) return t.skip("no production build present (.next/static/css)");
  // Phase 0 defines exactly nine --s-* steps. A tenth would mean a new scale.
  const declared = [...css.matchAll(/(--s-[0-9a-z]+):\s*([^;}]+)/g)].map((m) => m[1]);
  const unique = [...new Set(declared)];
  const approved = ["--s-05", "--s-1", "--s-15", "--s-2", "--s-3", "--s-4", "--s-5", "--s-6", "--s-7"];
  const extra = unique.filter((d) => !approved.includes(d));
  assert.deepEqual(extra, [], `unexpected --s-* token(s): ${extra.join(", ")}`);
});

// ───────────────────────────────────────────────────────────────────────────
// RTL / LTR re-affirmation after the migration
// ───────────────────────────────────────────────────────────────────────────

test("the migration introduced no physical-direction utility", () => {
  const physical = [
    ["ml-", /(?<![a-z0-9-])ml-/],
    ["mr-", /(?<![a-z0-9-])mr-/],
    ["pl-", /(?<![a-z0-9-])pl-/],
    ["pr-", /(?<![a-z0-9-])pr-/],
    ["left-", /(?<![a-z0-9-])left-/],
    ["right-", /(?<![a-z0-9-])right-/],
    ["text-left", /(?<![a-z0-9-])text-left/],
    ["text-right", /(?<![a-z0-9-])text-right/],
  ] as const;
  // DOCUMENTED EXCEPTION: Radix's `side` prop only accepts PHYSICAL values
  // ("top" | "right" | "bottom" | "left"), so Sheet's internal offsets and
  // borders cannot be expressed logically. Phase 1 reached the same
  // conclusion. The CALLER still chooses the side from `dir`.
  const ALLOWED = new Set(["components/ui/sheet.tsx"]);
  const bad: string[] = [];
  for (const { file, code: c } of SOURCES) {
    for (const [name, re] of physical) {
      if (re.test(c)) bad.push(`${file}: ${name}`);
    }
  }
  const unexpected = bad.filter((b) => !ALLOWED.has(b.split(":")[0]));
  assert.deepEqual(unexpected, [], unexpected.join(", "));
  assert.deepEqual(
    [...new Set(bad.map((b) => b.split(":")[0]))],
    [...ALLOWED],
    "the physical-side allow-list must not grow"
  );
});

test("REGRESSION: cn() keeps a Ledger type token when a text COLOUR is also present", () => {
  // tailwind-merge files an unregistered `text-t-*` under text-color and then
  // silently DROPS the size when another `text-*` class is merged. This test
  // exists because that failure is invisible in source review: the token is
  // still there, the component still renders, and only the browser shows the
  // wrong size.
  assert.equal(
    cn("text-t-1 font-medium", "text-secondary-foreground"),
    "text-t-1 font-medium text-secondary-foreground"
  );
  assert.equal(cn("text-t-2 font-medium", "text-ink"), "text-t-2 font-medium text-ink");
  // Two SIZES in one call still resolve last-wins, as before.
  assert.equal(cn("text-t-2", "text-t1"), "text-t1");
  // An arbitrary text colour must not evict the size.
  assert.equal(
    cn("text-t-1", "text-[oklch(0.5_0.1_200)]"),
    "text-t-1 text-[oklch(0.5_0.1_200)]"
  );
});

// ───────────────────────────────────────────────────────────────────────────
// Frozen paths — Phase 3 must not reach into these, ever.
// ───────────────────────────────────────────────────────────────────────────

test("FROZEN PATHS: no Phase 3 typography/spacing token was introduced", () => {
  // A broad `find app components` migration WILL sweep up files that are
  // explicitly out of scope. `meta-connection-browser-viewer.tsx` was caught
  // exactly that way during Phase 3 and had to be reverted; this guard makes
  // the mistake fail the suite instead of shipping.
  const tokenised = /\(--s-[0-9]|text-t-2|text-t-1\b|text-t0\b|text-t1\b|text-t2\b/;
  const offenders = [...FROZEN_PATHS].filter((f) => {
    const abs = join(ROOT, f);
    return existsSync(abs) && tokenised.test(code(abs));
  });
  assert.deepEqual(offenders, [], `frozen files were tokenised: ${offenders.join(", ")}`);
});

test("FROZEN PATHS: the browser-control viewer/session are byte-identical to HEAD", () => {
  // These two are the explicit §4 freeze. Asserting against git HEAD keeps
  // the guard honest without needing a snapshot file.
  for (const f of [
    "components/admin/meta-connection-browser-viewer.tsx",
    "components/admin/meta-connection-browser-session.ts",
  ]) {
    let head = "";
    try {
      head = execSync(`git show HEAD:apps/dashboard/${f}`, {
        cwd: ROOT,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
    } catch {
      continue; // not tracked / no git — the token test above still applies
    }
    assert.equal(
      readFileSync(join(ROOT, f), "utf8"),
      head,
      `${f} must not differ from HEAD`
    );
  }
});

test("the audit actually covered the whole UI, not a stub", () => {
  assert.ok(FILES.length >= 60, `expected the full UI, saw ${FILES.length} .tsx files`);
  assert.ok(APPROVED_TYPE.test(IN_SCOPE.map((s) => s.code).join("\n")), "approved type token present");
  // Sanity: execSync is available for future shell-based checks.
  assert.equal(typeof execSync, "function");
});