import "./setup";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  REPORTING_TIME_ZONE,
  formatDate,
  formatDateTime,
  formatNumber,
  formatRange,
} from "@/lib/i18n/format";
import { formatRuleEffectiveDate } from "@/lib/pricing-format";

/**
 * Presentation-timezone contract for the dashboard.
 *
 * Storage and the domain stay UTC; every formatted timestamp is rendered
 * in one named reporting zone. These tests are deliberately written so
 * they pass identically on a UTC runner, a Tehran runner and anywhere
 * else: they never mutate `process.env.TZ`, and they assert on the
 * rendered result rather than on the ambient machine offset.
 */

/** Fixed instants; Tehran is UTC+03:30 year-round (no DST in 2026). */
const EVENING_UTC = new Date("2026-10-07T19:32:10.721Z"); // 23:02:10 Tehran
const BEFORE_TEHRAN_MIDNIGHT = new Date("2026-10-07T20:29:59.000Z"); // 23:59:59 Tehran, Oct 7
const AFTER_TEHRAN_MIDNIGHT = new Date("2026-10-07T20:30:00.000Z"); // 00:00:00 Tehran, Oct 8

test("REPORTING_TIME_ZONE is the named zone, not a numeric offset", () => {
  assert.equal(REPORTING_TIME_ZONE, "Asia/Tehran");
  // A hardcoded offset would break the moment Iran's rules change.
  assert.ok(!/^[+-]?\d/.test(REPORTING_TIME_ZONE));
  // The platform's tz database resolves it, so the offset is derived.
  assert.equal(
    new Intl.DateTimeFormat("en-US", { timeZone: REPORTING_TIME_ZONE })
      .resolvedOptions()
      .timeZone,
    "Asia/Tehran"
  );
});

test("formatDateTime renders the UTC instant as Tehran local time", () => {
  const en = formatDateTime("en", EVENING_UTC);
  assert.ok(en.includes("11:02 PM"), `expected 23:02 Tehran in ${en}`);
  // Same instant in UTC is 19:32 — this assertion is what fails if the
  // explicit timezone is ever dropped and the ambient default returns.
  assert.ok(!en.includes("07:32 PM"), `rendered as UTC: ${en}`);
});

test("formatDateTime renders Tehran local time in Persian", () => {
  const fa = formatDateTime("fa", EVENING_UTC);
  assert.ok(fa.includes("۲۳:۰۲"), `expected ۲۳:۰۲ in ${fa}`);
  assert.ok(!fa.includes("۱۹:۳۲"), `rendered as UTC: ${fa}`);
});

test("calendar date flips exactly at Tehran midnight", () => {
  const before = formatDate("en", BEFORE_TEHRAN_MIDNIGHT);
  const after = formatDate("en", AFTER_TEHRAN_MIDNIGHT);
  assert.equal(before, "October 7, 2026");
  assert.equal(after, "October 8, 2026");
  assert.notEqual(before, after);

  // Both instants are still Oct 7 in UTC, so this pair only differs
  // once the Tehran calendar day is applied.
  assert.equal(
    new Date(BEFORE_TEHRAN_MIDNIGHT).getUTCDate(),
    new Date(AFTER_TEHRAN_MIDNIGHT).getUTCDate()
  );
});

test("date-only rendering follows the Tehran calendar day", () => {
  assert.equal(formatDate("en", BEFORE_TEHRAN_MIDNIGHT), "October 7, 2026");
  assert.equal(formatDate("en", AFTER_TEHRAN_MIDNIGHT), "October 8, 2026");
  assert.equal(formatDate("fa", EVENING_UTC), "۱۵ مهر ۱۴۰۵");
});

test("formatRange renders both bounds through the same timezone", () => {
  const range = formatRange("en", {
    from: BEFORE_TEHRAN_MIDNIGHT,
    to: AFTER_TEHRAN_MIDNIGHT,
  });
  assert.equal(range, "From October 7, 2026 to October 8, 2026");
});

test("pricing dates share the dashboard reporting timezone", () => {
  // Same instant, same zone, same result as the shared formatter — the
  // pricing surfaces must never drift from the rest of the dashboard.
  assert.equal(
    formatRuleEffectiveDate(EVENING_UTC),
    formatDate("fa", EVENING_UTC)
  );
});

test("number formatting is unaffected by the timezone change", () => {
  assert.equal(formatNumber("fa", 1234), "۱٬۲۳۴");
  assert.equal(formatNumber("en", 1234), "1,234");
});