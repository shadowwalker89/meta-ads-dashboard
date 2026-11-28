import { test } from "node:test";
import assert from "node:assert/strict";
import { isMetaConnectionReady, type MetaConnection } from "@repo/shared";

/**
 * Truth matrix for `isMetaConnectionReady`.
 *
 * Lives in the database package alongside `collection-due.test.ts`, which is the
 * existing home for tests of pure `@repo/shared` domain helpers — the shared
 * package itself has no test runner, and adding one for a single pure function
 * would be disproportionate.
 *
 * The matrix is the point: readiness is a three-clause condition, and each row
 * isolates one clause so a future edit that drops or reorders one is caught.
 */

const VERIFIED_AT = new Date("2026-08-01T00:00:00.000Z");
const CREATED_AT = new Date("2026-07-01T00:00:00.000Z");

function connection(overrides: Partial<MetaConnection>): MetaConnection {
  return {
    id: "conn-1",
    name: "Fixture",
    identityLabel: null,
    // The lifecycle enum's ordinary ACTIVE value. `"unverified"` does NOT mean
    // "not verified" — only `"disconnected"` does.
    status: "unverified",
    provisioningState: "draft",
    campaignReportingEnabled: false,
    // No operator browser action has been recorded. Spelled out explicitly (as
    // `create()` does in SQL) rather than left implicit, so this fixture cannot
    // silently drift from the fail-closed default the migration installs.
    browserIntent: "never_opened",
    browserGeneration: 0,
    createdByUserId: null,
    profileId: "profile-1",
    lastVerifiedAt: null,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

const MATRIX: Array<{
  name: string;
  input: Partial<MetaConnection>;
  expected: boolean;
}> = [
  {
    name: "active + connected + verified -> ready",
    input: { provisioningState: "connected", lastVerifiedAt: VERIFIED_AT },
    expected: true,
  },
  {
    name: "disconnected + connected + verified -> NOT ready (lifecycle clause)",
    input: { status: "disconnected", provisioningState: "connected", lastVerifiedAt: VERIFIED_AT },
    expected: false,
  },
  {
    name: "active + draft + never verified -> NOT ready (provisioning clause)",
    input: { provisioningState: "draft", lastVerifiedAt: null },
    expected: false,
  },
  {
    name: "active + awaiting_human_login + never verified -> NOT ready",
    input: { provisioningState: "awaiting_human_login", lastVerifiedAt: null },
    expected: false,
  },
  {
    name: "active + connected + never verified -> NOT ready (timestamp clause)",
    input: { provisioningState: "connected", lastVerifiedAt: null },
    expected: false,
  },
];

test("isMetaConnectionReady: truth matrix", () => {
  for (const row of MATRIX) {
    assert.equal(
      isMetaConnectionReady(connection(row.input)),
      row.expected,
      row.name
    );
  }
});

test("isMetaConnectionReady: campaignReportingEnabled does not affect readiness", () => {
  // Readiness and intent are independent dimensions. A connection is never
  // "more ready" for having been switched on, nor "less ready" for being off.
  const ready = { provisioningState: "connected", lastVerifiedAt: VERIFIED_AT } as const;
  assert.equal(isMetaConnectionReady(connection({ ...ready, campaignReportingEnabled: false })), true);
  assert.equal(isMetaConnectionReady(connection({ ...ready, campaignReportingEnabled: true })), true);

  const notReady = { provisioningState: "draft", lastVerifiedAt: null } as const;
  assert.equal(isMetaConnectionReady(connection({ ...notReady, campaignReportingEnabled: true })), false);
  assert.equal(isMetaConnectionReady(connection({ ...notReady, campaignReportingEnabled: false })), false);
});

test("isMetaConnectionReady: every provisioning state except 'connected' is not ready", () => {
  // Guards against a future provisioning state being treated as ready by
  // accident — `failed` in particular must never read as collectable.
  const states = [
    "draft",
    "provisioning",
    "awaiting_human_login",
    "verifying",
    "failed",
  ] as const;
  for (const provisioningState of states) {
    assert.equal(
      isMetaConnectionReady(connection({ provisioningState, lastVerifiedAt: VERIFIED_AT })),
      false,
      `${provisioningState} must not be ready even with a verification timestamp`
    );
    assert.equal(
      isMetaConnectionReady(connection({ provisioningState })),
      false,
      `${provisioningState} must not be ready`
    );
  }
});

test("isMetaConnectionReady: is pure — repeated calls cannot differ", () => {
  const ready = connection({ provisioningState: "connected", lastVerifiedAt: VERIFIED_AT });
  assert.equal(isMetaConnectionReady(ready), isMetaConnectionReady(ready));
  assert.equal(isMetaConnectionReady(ready), true);
  // It must not mutate the connection it inspects.
  assert.deepEqual(ready, connection({ provisioningState: "connected", lastVerifiedAt: VERIFIED_AT }));
});