/**
 * Canonical representation of a reporting-window calendar date.
 * Meta's CSV export was first confirmed as `YYYY-MM-DD`, but a later
 * real export (2026-11) uses `MM/DD/YYYY` (month first, zero-padded).
 * Both are accepted; ambiguous slash dates are read month-first.
 *
 * Conventions:
 *  - at rest (SQLite) it is stored as the canonical `YYYY-MM-DD` TEXT,
 *    never a fabricated value;
 *  - in memory it is a `Date` at UTC midnight of that calendar day, so
 *    the same calendar date reads back identically regardless of the
 *    server timezone;
 *  - a missing bound is `null` — never inferred, never a substitute for
 *    `capturedAt`.
 *
 * Values that match neither confirmed format are treated as errors
 * (thrown), not guessed at or silently re-interpreted.
 */

const CANONICAL_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const META_DATE_PATTERN = /^(\d{2})\/(\d{2})\/(\d{4})$/;

/**
 * Parses a confirmed `YYYY-MM-DD` or Meta's `MM/DD/YYYY` reporting
 * date into a UTC-midnight `Date`. `null`/`undefined`/empty stay
 * `null`. A non-null value that is not a real calendar date in one of
 * those two formats throws instead of guessing.
 */
export function parseReportingDate(value: string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;

  let match = CANONICAL_DATE_PATTERN.exec(trimmed);
  let year: number;
  let month: number;
  let day: number;

  if (match) {
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  } else {
    match = META_DATE_PATTERN.exec(trimmed);
    if (!match) {
      throw new Error(
        `Invalid reporting date "${value}" — expected YYYY-MM-DD or MM/DD/YYYY`
      );
    }
    month = Number(match[1]);
    day = Number(match[2]);
    year = Number(match[3]);
  }

  const date = new Date(Date.UTC(year, month - 1, day));

  // Reject impossible calendar dates ("2025-13-01", "2026-02-30") that
  // the pattern alone would accept.
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`Invalid reporting date "${value}" — not a real calendar date`);
  }

  return date;
}

/**
 * Serializes a reporting `Date` back to the canonical `YYYY-MM-DD`
 * form, in UTC. `null`/`undefined` stay `null`.
 */
export function formatReportingDate(date: Date | null | undefined): string | null {
  if (date === null || date === undefined) return null;
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}