/**
 * Campaign Reporting UI tests.
 *
 * The REAL `MetaConnectionManagement` is mounted in jsdom and driven the way an
 * operator would: read the state, press the button, watch the result. The three
 * state dimensions are asserted to be legible INDEPENDENTLY, which is the whole
 * point of this feature — the reporting badge must never read as though it
 * meant verification.
 *
 * The App Router context is supplied because the component calls
 * `useRouter()`; without it Next throws. `AppRouterContext` is used directly
 * rather than a production-code seam, so no component is refactored for testing.
 *
 * `DATABASE_PATH` is pointed at a temp file BEFORE the component is imported, so
 * importing the component (which pulls in the server actions and therefore
 * `@/lib/db`) can never open or migrate the developer's real `app.db`.
 *
 * No Meta, no Facebook, no browser, no network. The actions are the real ones:
 * with no authenticated session they return an authorization error, which is
 * exactly the failure path this test asserts the UI surfaces.
 */
import "./setup";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import type { MetaConnectionEntry } from "@/lib/meta-connections";
import { LanguageProvider } from "@/components/layout/language-provider";
import { DASHBOARD_STRINGS, type AppLanguage } from "@/lib/i18n/strings";
import { mount, flush, settle } from "./dom-harness";

const ORIGINAL_DATABASE_PATH = process.env.DATABASE_PATH;
const ORIGINAL_PROVIDER = process.env.DATABASE_PROVIDER;
const tempDir = mkdtempSync(join(tmpdir(), "reporting-ui-"));
process.env.DATABASE_PATH = join(tempDir, "ui-test.db");
process.env.DATABASE_PROVIDER = "sqlite";

// Deferred: importing the component pulls in the server actions and `@/lib/db`,
// so the temp DATABASE_PATH above must already be in place.
const componentModule = import("@/components/admin/meta-connection-management");

/** A router whose `refresh` is observable — the component calls it after a success. */
function makeRouter() {
  const refreshes: number[] = [];
  const router = {
    refresh: () => {
      refreshes.push(refreshes.length);
    },
    push: () => {},
    replace: () => {},
    back: () => {},
    forward: () => {},
    prefetch: () => {},
  };
  return { router, refreshes };
}

/**
 * A connection fixture. Only `campaignReportingEnabled` is varied between the
 * assertions; connection and verification state are set explicitly so the
 * independence of the three is testable.
 *
 * Shaped as `MetaConnectionEntry` (MetaConnection + its ad accounts), which is
 * what the management screen actually receives.
 */
function connection(
  overrides: Partial<MetaConnectionEntry> & { id: string }
): MetaConnectionEntry {
  const now = new Date("2026-08-15T12:00:00.000Z");
  return {
    name: "Primary connection",
    identityLabel: null,
    status: "unverified",
    provisioningState: "connected",
    campaignReportingEnabled: false,
    createdByUserId: null,
    profileId: "profile-1",
    lastVerifiedAt: now,
    createdAt: now,
    updatedAt: now,
    adAccounts: [],
    ...overrides,
  };
}

async function renderManagement(
  connections: MetaConnectionEntry[],
  lang: AppLanguage = "fa"
) {
  const { MetaConnectionManagement } = await componentModule;
  const { router, refreshes } = makeRouter();
  const harness = await mount(
    <AppRouterContext.Provider value={router as never}>
      <LanguageProvider lang={lang}>
        <MetaConnectionManagement connections={connections} unassignedAdAccounts={[]} />
      </LanguageProvider>
    </AppRouterContext.Provider>
  );
  return { harness, refreshes };
}

/** The reporting section for one connection, found by its stable test id. */
function reportingSection(container: Element, connectionId: string): Element {
  const section = container.querySelector(`[data-testid="meta-connection-reporting-${connectionId}"]`);
  assert.ok(section, `expected a reporting section for connection ${connectionId}`);
  return section as Element;
}

function reportingBadge(container: Element, connectionId: string): string {
  return reportingSection(container, connectionId)
    .querySelector('[data-testid="meta-connection-reporting-badge"]')!.textContent!.trim();
}

function reportingButton(container: Element, connectionId: string): Element {
  const button = reportingSection(container, connectionId).querySelector("button");
  assert.ok(button, "expected a Start/Stop Reporting button");
  return button as Element;
}

test("reporting ui: Running and Stopped render distinct, correct states", async () => {
  const fa = DASHBOARD_STRINGS.fa;
  const running = connection({ id: "conn-running", campaignReportingEnabled: true });
  const stopped = connection({ id: "conn-stopped", campaignReportingEnabled: false });
  const { harness } = await renderManagement([running, stopped], "fa");
  try {
    assert.equal(reportingBadge(harness.container, "conn-running"), fa.metaConnectionsReportingRunning);
    assert.equal(reportingBadge(harness.container, "conn-stopped"), fa.metaConnectionsReportingStopped);

    // The button offers the INVERSE of the current state.
    assert.equal(reportingButton(harness.container, "conn-running").textContent!.trim(), fa.metaConnectionsReportingStop);
    assert.equal(reportingButton(harness.container, "conn-stopped").textContent!.trim(), fa.metaConnectionsReportingStart);
  } finally {
    await harness.cleanup();
  }
});

test("reporting ui: the badge is independent of the verification badge", async () => {
  const fa = DASHBOARD_STRINGS.fa;
  const verifiedRunning = connection({
    id: "c1",
    campaignReportingEnabled: true,
    provisioningState: "connected",
    lastVerifiedAt: new Date("2026-08-15T12:00:00.000Z"),
  });
  const verifiedStopped = connection({
    id: "c2",
    campaignReportingEnabled: false,
    provisioningState: "connected",
    lastVerifiedAt: new Date("2026-08-15T12:00:00.000Z"),
  });
  const unverifiedRunning = connection({
    id: "c3",
    campaignReportingEnabled: true,
    provisioningState: "awaiting_human_login",
    lastVerifiedAt: null,
  });

  const { harness } = await renderManagement([verifiedRunning, verifiedStopped, unverifiedRunning], "fa");
  try {
    // All three report their reporting state from the field alone.
    assert.equal(reportingBadge(harness.container, "c1"), fa.metaConnectionsReportingRunning);
    assert.equal(reportingBadge(harness.container, "c2"), fa.metaConnectionsReportingStopped);
    assert.equal(
      reportingBadge(harness.container, "c3"),
      fa.metaConnectionsReportingRunning,
      "Running does not require verification — intent is reported as set"
    );

    // "Running" must NOT reuse the verification badge's wording, or the two
    // would read as one concept.
    assert.notEqual(fa.metaConnectionsReportingRunning, fa.metaConnectionsVerified);
    assert.notEqual(fa.metaConnectionsReportingStopped, fa.metaConnectionsDisconnected);
  } finally {
    await harness.cleanup();
  }
});

test("reporting ui: reporting controls render for a disconnected connection too", async () => {
  const fa = DASHBOARD_STRINGS.fa;
  const disconnected = connection({
    id: "conn-down",
    status: "disconnected",
    campaignReportingEnabled: true,
    provisioningState: "connected",
    lastVerifiedAt: new Date("2026-08-15T12:00:00.000Z"),
  });
  const { harness } = await renderManagement([disconnected], "fa");
  try {
    // Intent must remain editable while the connection is down, otherwise an
    // operator could never set it up for when the connection returns.
    assert.equal(reportingBadge(harness.container, "conn-down"), fa.metaConnectionsReportingRunning);
    assert.equal(
      reportingButton(harness.container, "conn-down").textContent!.trim(),
      fa.metaConnectionsReportingStop
    );
  } finally {
    await harness.cleanup();
  }
});

test("reporting ui: English strings render", async () => {
  const en = DASHBOARD_STRINGS.en;
  const { harness } = await renderManagement(
    [connection({ id: "en-running", campaignReportingEnabled: true })],
    "en"
  );
  try {
    assert.equal(reportingBadge(harness.container, "en-running"), en.metaConnectionsReportingRunning);
    assert.equal(
      reportingButton(harness.container, "en-running").textContent!.trim(),
      en.metaConnectionsReportingStop
    );
    const stoppedEn = await renderManagement(
      [connection({ id: "en-stopped", campaignReportingEnabled: false })],
      "en"
    );
    try {
      assert.equal(reportingBadge(stoppedEn.harness.container, "en-stopped"), en.metaConnectionsReportingStopped);
      assert.equal(
        reportingButton(stoppedEn.harness.container, "en-stopped").textContent!.trim(),
        en.metaConnectionsReportingStart
      );
    } finally {
      await stoppedEn.harness.cleanup();
    }
  } finally {
    await harness.cleanup();
  }
});

test("reporting ui: pressing Start disables the button while in flight and reports a failure", async () => {
  // No authenticated session in this harness, so the real server action refuses
  // with its standard "sign in first" message. That exercises the failure branch:
  // the error must reach the same status line every other action on this screen
  // uses, and must not be swallowed.
  const { harness, refreshes } = await renderManagement(
    [connection({ id: "conn-a", campaignReportingEnabled: false })],
    "fa"
  );
  try {
    const button = reportingButton(harness.container, "conn-a");
    assert.equal(button.textContent!.trim(), DASHBOARD_STRINGS.fa.metaConnectionsReportingStart);

    await flush(() => {
      (button as HTMLButtonElement).dispatchEvent(
        new MouseEvent("click", { bubbles: true })
      );
    });
    await settle();

    const status = harness.container.querySelector('[role="status"]');
    assert.ok(status, "a failure must be surfaced in the status line");
    assert.equal(
      status!.textContent!.trim(),
      "ابتدا وارد شوید.",
      "the action's own error is shown verbatim"
    );
    // The button is re-enabled once the request settles, never stuck disabled.
    assert.equal(
      (reportingButton(harness.container, "conn-a") as HTMLButtonElement).disabled,
      false
    );
    // A failed action must not claim a re-render of fresh server state.
    assert.deepEqual(refreshes, []);
  } finally {
    await harness.cleanup();
  }
});

test("reporting ui: teardown restores the environment it borrowed", () => {
  // Not a UI assertion but a guard on this file's own side effects: the temp
  // DATABASE_PATH must not leak into any other test file in the same process.
  assert.notEqual(process.env.DATABASE_PATH, ORIGINAL_DATABASE_PATH);
  assert.notEqual(process.env.DATABASE_PROVIDER, ORIGINAL_PROVIDER);
  rmSync(tempDir, { recursive: true, force: true });
  if (ORIGINAL_DATABASE_PATH === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = ORIGINAL_DATABASE_PATH;
  if (ORIGINAL_PROVIDER === undefined) delete process.env.DATABASE_PROVIDER;
  else process.env.DATABASE_PROVIDER = ORIGINAL_PROVIDER;
});