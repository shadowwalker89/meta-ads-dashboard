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
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import type { LastCollectionEntry, MetaConnectionEntry } from "@/lib/meta-connections";
import { LanguageProvider } from "@/components/layout/language-provider";
import { DASHBOARD_STRINGS, type AppLanguage } from "@/lib/i18n/strings";
import { mount, flush, settle, act } from "./dom-harness";
import { isMetaConnectionReady, type AdAccount } from "@repo/shared";
import { tpl } from "@/lib/i18n/strings";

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
    // Spelled out explicitly, matching create() in SQL, so this fixture cannot
    // silently drift from the fail-closed browser-intent default.
    browserIntent: "never_opened",
    browserGeneration: 0,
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
  lang: AppLanguage = "fa",
  options: {
    lastCollections?: Readonly<Record<string, LastCollectionEntry>>;
    unassignedAdAccounts?: AdAccount[];
  } = {}
) {
  const { MetaConnectionManagement } = await componentModule;
  const { router, refreshes } = makeRouter();
  const harness = await mount(
    <AppRouterContext.Provider value={router as never}>
      <LanguageProvider lang={lang}>
        <MetaConnectionManagement
          connections={connections}
          unassignedAdAccounts={options.unassignedAdAccounts ?? []}
          lastCollections={options.lastCollections}
        />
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
// ---------------------------------------------------------------------------
// Disconnected connection UI
//
// `disconnected` is a one-way latch in the domain model, so the card must offer
// the way out (Reconnect) and must not offer a control that is guaranteed to
// fail server-side (Open Browser).
// ---------------------------------------------------------------------------

test("disconnected ui: renders Reconnect, hides Disconnect, and disables Open Browser", async () => {
  const { harness } = await renderManagement(
    [connection({ id: "down", status: "disconnected", campaignReportingEnabled: true })],
    "en"
  );
  try {
    const labels = [...harness.container.querySelectorAll("button")].map((b) =>
      b.textContent!.trim()
    );
    assert.ok(labels.includes(DASHBOARD_STRINGS.en.metaConnectionsReconnect), "Reconnect is offered");
    assert.ok(
      !labels.includes(DASHBOARD_STRINGS.en.metaConnectionsDisconnect),
      "Disconnect is not offered for an already-disconnected connection"
    );
    assert.ok(labels.includes(DASHBOARD_STRINGS.en.metaConnectionsEdit), "Edit is still available");

    const open = [...harness.container.querySelectorAll("button")].find(
      (b) => b.textContent!.trim() === DASHBOARD_STRINGS.en.browserViewerOpen
    ) as HTMLButtonElement | undefined;
    assert.ok(open, "the Open Browser control is still rendered");
    assert.equal(
      open!.disabled,
      true,
      "Open Browser must not be actionable — the server always refuses it while disconnected"
    );
  } finally {
    await harness.cleanup();
  }
});

test("disconnected ui: a non-disconnected connection keeps its existing actions enabled", async () => {
  const { harness } = await renderManagement(
    [connection({ id: "live", status: "unverified" })],
    "en"
  );
  try {
    const labels = [...harness.container.querySelectorAll("button")].map((b) =>
      b.textContent!.trim()
    );
    assert.ok(labels.includes(DASHBOARD_STRINGS.en.metaConnectionsDisconnect), "Disconnect is offered");
    assert.ok(labels.includes(DASHBOARD_STRINGS.en.metaConnectionsVerify), "Verify is offered");
    assert.ok(
      !labels.includes(DASHBOARD_STRINGS.en.metaConnectionsReconnect),
      "Reconnect is not offered for a live connection"
    );

    const open = [...harness.container.querySelectorAll("button")].find(
      (b) => b.textContent!.trim() === DASHBOARD_STRINGS.en.browserViewerOpen
    ) as HTMLButtonElement | undefined;
    assert.ok(open, "Open Browser is rendered");
    assert.equal(open!.disabled, false, "and remains enabled for a live connection");
  } finally {
    await harness.cleanup();
  }
});

test("disconnected ui: reconnect strings exist in both languages", async () => {
  for (const lang of ["fa", "en"] as const) {
    const t = DASHBOARD_STRINGS[lang];
    assert.ok(t.metaConnectionsReconnect.length > 0, `${lang} has a Reconnect label`);
    assert.ok(t.auditActionMetaConnectionReconnected.length > 0, `${lang} has a reconnect audit label`);
  }
  assert.notEqual(
    DASHBOARD_STRINGS.fa.metaConnectionsReconnect,
    DASHBOARD_STRINGS.en.metaConnectionsReconnect,
    "the label is actually translated, not duplicated"
  );
});

/**
 * Reconnect is lifecycle recovery, not verification.
 *
 * A reconnected connection is reactivated (`status` back to `unverified`) but
 * is deliberately parked in the human-login workflow state, so it must NOT render
 * as Verified/Ready. If the card ever showed it as verified here, the readiness
 * bug this guards would be visible in the UI.
 */
test("reconnected ui: a reactivated connection is not shown as verified before verification", async () => {
  // Exactly the post-Reconnect row: reactivated, awaiting human login, with the
  // historical verification timestamp still stored.
  const reconnected = connection({
    id: "revived",
    status: "unverified",
    provisioningState: "awaiting_human_login",
    lastVerifiedAt: new Date("2026-09-10T11:12:13.000Z"),
    campaignReportingEnabled: true,
  });

  const { harness } = await renderManagement([reconnected], "en");
  try {
    const text = harness.container.textContent ?? "";

    // Readiness must NOT be claimed.
    assert.ok(
      !text.includes(DASHBOARD_STRINGS.en.metaConnectionsVerified),
      "a reactivated connection is not labelled Verified"
    );

    // The existing workflow is offered again, which is the whole point.
    const labels = [...harness.container.querySelectorAll("button")].map((b) =>
      b.textContent!.trim()
    );
    assert.ok(
      labels.includes(DASHBOARD_STRINGS.en.metaConnectionsVerify),
      "Verify is available again after reconnect"
    );
    assert.ok(
      labels.includes(DASHBOARD_STRINGS.en.metaConnectionsDisconnect),
      "and so is Disconnect"
    );
    assert.ok(
      !labels.includes(DASHBOARD_STRINGS.en.metaConnectionsReconnect),
      "Reconnect is no longer offered — the connection is already reactivated"
    );

    const open = [...harness.container.querySelectorAll("button")].find(
      (b) => b.textContent!.trim() === DASHBOARD_STRINGS.en.browserViewerOpen
    ) as HTMLButtonElement | undefined;
    assert.ok(open, "Open Browser is rendered");
    assert.equal(
      open!.disabled,
      false,
      "the status guard no longer blocks it, so the human can sign in again"
    );
  } finally {
    await harness.cleanup();
  }
});

test("reconnected ui: the awaiting-login hint is shown, not the verified badge", async () => {
  const reconnected = connection({
    id: "revived-2",
    status: "unverified",
    provisioningState: "awaiting_human_login",
    lastVerifiedAt: null,
  });

  const { harness } = await renderManagement([reconnected], "fa");
  try {
    const text = harness.container.textContent ?? "";
    assert.ok(
      text.includes(DASHBOARD_STRINGS.fa.metaConnectionsAwaitingLogin),
      "the card reads as waiting for the Meta login"
    );
    assert.ok(
      !text.includes(DASHBOARD_STRINGS.fa.metaConnectionsVerified),
      "and not as verified"
    );
    // Campaign Reporting is untouched by a reconnect.
    assert.equal(
      reportingBadge(harness.container, "revived-2"),
      DASHBOARD_STRINGS.fa.metaConnectionsReportingStopped,
      "reporting state is independent of the lifecycle transition"
    );
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Inline action feedback + honest derived collection status
// ---------------------------------------------------------------------------

function adAccountFixture(id: string, metaConnectionId: string | null): AdAccount {
  const now = new Date("2026-08-15T12:00:00.000Z");
  return {
    id,
    clientId: "client-1",
    name: `Account ${id}`,
    status: "connected",
    source: "playwright",
    metaAdAccountId: null,
    metaConnectionId,
    createdAt: now,
  };
}

function inlineFeedback(container: Element, testId: string): string | null {
  return (
    container.querySelector(`[data-testid="${testId}"]`)?.textContent?.trim() ?? null
  );
}

function buttonWithLabel(container: Element, label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent!.trim() === label
  );
  assert.ok(button, `expected a button labelled "${label}"`);
  return button as HTMLButtonElement;
}

test("verify ui: a Verify failure is shown INLINE with a pending state, and persists", async () => {
  const t = DASHBOARD_STRINGS.en;
  const { harness, refreshes } = await renderManagement(
    [
      connection({
        id: "verify-fail",
        campaignReportingEnabled: true,
        provisioningState: "awaiting_human_login",
        lastVerifiedAt: null,
        adAccounts: [adAccountFixture("acc-1", "verify-fail")],
      }),
    ],
    "en"
  );
  try {
    const verify = buttonWithLabel(harness.container, t.metaConnectionsVerify);

    // The click commits a pending line BEFORE the server action settles.
    act(() => {
      verify.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(
      inlineFeedback(harness.container, "meta-connection-actions-feedback-verify-fail"),
      t.metaConnectionsVerifying,
      "the button's pending state is visible next to it"
    );

    await settle();
    // No session in this harness: the real action refuses, and its own message
    // must appear where the operator clicked — not in a distant global line.
    assert.equal(
      inlineFeedback(harness.container, "meta-connection-actions-feedback-verify-fail"),
      "ابتدا وارد شوید."
    );
    await settle(20);
    assert.equal(
      inlineFeedback(harness.container, "meta-connection-actions-feedback-verify-fail"),
      "ابتدا وارد شوید.",
      "the failure persists until the next action"
    );
    assert.equal(
      buttonWithLabel(harness.container, t.metaConnectionsVerify).disabled,
      false,
      "and the button is usable again"
    );
    assert.deepEqual(refreshes, [], "a failure must not claim fresh server state");
  } finally {
    await harness.cleanup();
  }
});

test("verify ui: every failing action on this screen has its own inline error line", async () => {
  const t = DASHBOARD_STRINGS.en;
  const originalConfirm = window.confirm;
  window.confirm = () => true;
  try {
    const live = connection({ id: "all-actions", campaignReportingEnabled: false });
    const down = connection({ id: "all-actions-down", status: "disconnected" });
    const { harness } = await renderManagement([live, down], "en", {
      unassignedAdAccounts: [adAccountFixture("unassigned-1", null)],
    });
    try {
      const cases: Array<[string, string]> = [
        [t.metaConnectionsReportingStart, "meta-connection-reporting-feedback-all-actions"],
        [t.browserViewerOpen, "meta-connection-browser-feedback-all-actions"],
        [t.browserViewerStop, "meta-connection-browser-feedback-all-actions"],
        [t.metaConnectionsDisconnect, "meta-connection-actions-feedback-all-actions"],
        [t.metaConnectionsVerify, "meta-connection-actions-feedback-all-actions"],
        [t.metaConnectionsReconnect, "meta-connection-actions-feedback-all-actions-down"],
        [t.metaConnectionsLinkAccount, "meta-connection-accounts-feedback-all-actions"],
      ];
      for (const [label, testId] of cases) {
        await flush(() => {
          buttonWithLabel(harness.container, label).dispatchEvent(
            new MouseEvent("click", { bubbles: true })
          );
        });
        await settle();
        assert.equal(
          inlineFeedback(harness.container, testId),
          "ابتدا وارد شوید.",
          `${label} surfaces its error next to its own control`
        );
      }
      // The create/save form is the remaining action that can fail.
      await flush(() => {
        buttonWithLabel(harness.container, t.metaConnectionsCreate).dispatchEvent(
          new MouseEvent("click", { bubbles: true })
        );
      });
      const nameInput = harness.container.querySelector(
        'input[placeholder="' + t.metaConnectionsNamePlaceholder + '"]'
      ) as HTMLInputElement;
      await flush(() => {
        nameInput.value = "New connection";
      });
      await flush(() => {
        buttonWithLabel(harness.container, t.metaConnectionsSave).dispatchEvent(
          new MouseEvent("click", { bubbles: true })
        );
      });
      await settle();
      assert.equal(
        inlineFeedback(harness.container, "meta-connection-form-feedback"),
        "ابتدا وارد شوید.",
        "Save surfaces its error in the form it belongs to"
      );
    } finally {
      await harness.cleanup();
    }
  } finally {
    window.confirm = originalConfirm;
  }
});

test("collection status ui: Running + not ready says No and explains the next action", async () => {
  const t = DASHBOARD_STRINGS.en;
  const { harness } = await renderManagement(
    [
      connection({
        id: "stale-running",
        campaignReportingEnabled: true,
        provisioningState: "awaiting_human_login",
        lastVerifiedAt: null,
        adAccounts: [adAccountFixture("acc-2", "stale-running")],
      }),
    ],
    "en"
  );
  try {
    const card = harness.container;
    assert.equal(
      inlineFeedback(card, "meta-connection-collecting-stale-running"),
      t.metaConnectionsCollectingNo
    );
    const collection = card.querySelector(
      '[data-testid="meta-connection-collection-stale-running"]'
    )!.textContent!;
    assert.ok(
      collection.includes(t.metaConnectionsNotCollectingWarning),
      "the warning spells out the next action"
    );
    assert.ok(collection.includes("Ads Manager Campaigns page"), "technical term kept in English");
    assert.ok(!collection.includes("Collecting automatically: Yes"));

    const readiness = card.querySelector(
      '[data-testid="meta-connection-readiness-stale-running"]'
    )!.textContent!;
    assert.ok(readiness.includes(t.metaConnectionsReadinessNotReady));
    assert.ok(
      readiness.includes(
        tpl(t.metaConnectionsNotReadyProvisioning, { state: "awaiting_human_login" })
      ),
      "the reason names the provisioning state"
    );
    assert.ok(
      !card.textContent!.includes("independent of the connection"),
      "the misleading wording is gone"
    );
  } finally {
    await harness.cleanup();
  }
});

test("collection status ui: ready + Running + linked account with a Meta id says Yes", async () => {
  const t = DASHBOARD_STRINGS.en;
  const { harness } = await renderManagement(
    [
      connection({
        id: "healthy",
        campaignReportingEnabled: true,
        provisioningState: "connected",
        lastVerifiedAt: new Date("2026-08-01T00:00:00.000Z"),
        adAccounts: [
          { ...adAccountFixture("acc-3", "healthy"), metaAdAccountId: "123456789" },
        ],
      }),
    ],
    "en",
    {
      lastCollections: {
        "acc-3": {
          adAccountId: "acc-3",
          status: "failed",
          startedAt: "2026-08-14T10:11:12.000Z",
        },
      },
    }
  );
  try {
    assert.equal(
      inlineFeedback(harness.container, "meta-connection-collecting-healthy"),
      t.metaConnectionsCollectingYes
    );
    const last = inlineFeedback(
      harness.container,
      "meta-connection-last-collection-healthy"
    )!;
    assert.ok(last.includes(t.metaConnectionsJobStatusFailed), "job status is shown");
    assert.ok(!last.includes(t.metaConnectionsLastCollectionNever));
    assert.ok(last.includes(t.metaConnectionsLastCollection));
  } finally {
    await harness.cleanup();
  }
});

test("collection status ui: Stopped stays No, and intent and readiness are separate", async () => {
  const t = DASHBOARD_STRINGS.en;
  const { harness } = await renderManagement(
    [
      connection({
        id: "stopped-ready",
        campaignReportingEnabled: false,
        provisioningState: "connected",
        lastVerifiedAt: new Date("2026-08-01T00:00:00.000Z"),
        adAccounts: [adAccountFixture("acc-4", "stopped-ready")],
      }),
    ],
    "en"
  );
  try {
    const collection = harness.container.querySelector(
      '[data-testid="meta-connection-collection-stopped-ready"]'
    )!.textContent!;
    assert.equal(reportingBadge(harness.container, "stopped-ready"), t.metaConnectionsReportingStopped);
    assert.ok(collection.includes(t.metaConnectionsCollectingNo));
    assert.ok(!collection.includes(t.metaConnectionsNotCollectingWarning));
    assert.ok(
      harness.container
        .querySelector('[data-testid="meta-connection-readiness-stopped-ready"]')!
        .textContent!.includes(t.metaConnectionsReadinessReady)
    );
    assert.ok(
      collection.includes(t.metaConnectionsLastCollectionNever),
      "no job means Never, not a guessed status"
    );
  } finally {
    await harness.cleanup();
  }
});

test("collection status ui: the Persian warning keeps Ads Manager in English", async () => {
  const t = DASHBOARD_STRINGS.fa;
  const { harness } = await renderManagement(
    [
      connection({
        id: "fa-stale",
        campaignReportingEnabled: true,
        provisioningState: "awaiting_human_login",
        lastVerifiedAt: null,
        adAccounts: [adAccountFixture("acc-5", "fa-stale")],
      }),
    ],
    "fa"
  );
  try {
    const collection = harness.container.querySelector(
      '[data-testid="meta-connection-collection-fa-stale"]'
    )!.textContent!;
    assert.ok(collection.includes(t.metaConnectionsNotCollectingWarning));
    assert.ok(collection.includes("Ads Manager"));
    assert.ok(collection.includes(t.metaConnectionsCollectingNo));
  } finally {
    await harness.cleanup();
  }
});

test("readiness reasons: plain words for each way a connection can be unready", async () => {
  const { notReadyReason } = await componentModule;
  const t = DASHBOARD_STRINGS.en;
  const now = new Date("2026-08-15T12:00:00.000Z");
  assert.equal(
    notReadyReason(connection({ id: "a", status: "disconnected" }), t),
    t.metaConnectionsNotReadyDisconnected
  );
  assert.equal(
    notReadyReason(
      connection({ id: "b", provisioningState: "awaiting_human_login" }),
      t
    ),
    tpl(t.metaConnectionsNotReadyProvisioning, { state: "awaiting_human_login" })
  );
  assert.equal(
    notReadyReason(
      connection({ id: "c", provisioningState: "connected", lastVerifiedAt: null }),
      t
    ),
    tpl(t.metaConnectionsNotReadyNeverVerified, { state: "connected" })
  );
  assert.ok(now instanceof Date);
});

test("readiness ui: the Ready label agrees with the shared helper for all four states", async () => {
  const t = DASHBOARD_STRINGS.en;
  const verifiedAt = new Date("2026-08-01T00:00:00.000Z");
  const cases: MetaConnectionEntry[] = [
    connection({
      id: "agreement-disconnected",
      status: "disconnected",
      provisioningState: "connected",
      lastVerifiedAt: verifiedAt,
    }),
    connection({
      id: "agreement-awaiting",
      status: "unverified",
      provisioningState: "awaiting_human_login",
      lastVerifiedAt: null,
    }),
    connection({
      id: "agreement-never-verified",
      status: "unverified",
      provisioningState: "connected",
      lastVerifiedAt: null,
    }),
    connection({
      id: "agreement-verified",
      status: "unverified",
      provisioningState: "connected",
      lastVerifiedAt: verifiedAt,
    }),
  ];
  const { harness } = await renderManagement(cases, "en");
  try {
    for (const c of cases) {
      const section = harness.container.querySelector(
        `[data-testid="meta-connection-readiness-${c.id}"]`
      )!;
      const label = section.querySelector("p")!.textContent!.trim();
      const expected = isMetaConnectionReady(c)
        ? t.metaConnectionsReadinessReady
        : t.metaConnectionsReadinessNotReady;
      assert.equal(
        label,
        `${t.metaConnectionsReadinessTitle}: ${expected}`,
        `${c.id}: UI readiness and the shared helper agree`
      );
    }
  } finally {
    await harness.cleanup();
  }
});

test("collection status ui: a linked account without a Meta id says No with a specific warning", async () => {
  for (const lang of ["en", "fa"] as const) {
    const t = DASHBOARD_STRINGS[lang];
    const id = `no-meta-id-${lang}`;
    const { harness } = await renderManagement(
      [
        connection({
          id,
          campaignReportingEnabled: true,
          provisioningState: "connected",
          lastVerifiedAt: new Date("2026-08-01T00:00:00.000Z"),
          adAccounts: [adAccountFixture(`account-${lang}`, id)],
        }),
      ],
      lang
    );
    try {
      assert.equal(
        inlineFeedback(harness.container, `meta-connection-collecting-${id}`),
        t.metaConnectionsCollectingNo
      );
      const collection = harness.container.querySelector(
        `[data-testid="meta-connection-collection-${id}"]`
      )!.textContent!;
      assert.ok(
        collection.includes(t.metaConnectionsNoMetaAccountIdWarning),
        `${lang}: the blocker is explained specifically`
      );
      assert.ok(collection.includes("Ads Manager"), "technical term stays in English");
      assert.ok(!collection.includes(t.metaConnectionsCollectingYes));
      assert.ok(!collection.includes(t.metaConnectionsNoLinkedAccountsWarning));
    } finally {
      await harness.cleanup();
    }
  }
});

test("optimistic overrides are cleared when the server hands over new connections", async () => {
  const { useConnectionOverrides } = await componentModule;
  let api: ReturnType<typeof useConnectionOverrides> | null = null;
  const first = [
    connection({ id: "override-reset", name: "Old server name", campaignReportingEnabled: false }),
  ];
  const second = [
    connection({ id: "override-reset", name: "New server name", campaignReportingEnabled: false }),
  ];

  function Probe({ connections }: { connections: MetaConnectionEntry[] }) {
    api = useConnectionOverrides(connections);
    const view = api.viewOf(connections[0]);
    return (
      <p data-testid="override-probe">
        {view.name}:{view.campaignReportingEnabled ? "Running" : "Stopped"}
      </p>
    );
  }

  const harness = await mount(<Probe connections={first} />);
  try {
    assert.equal(inlineFeedback(harness.container, "override-probe"), "Old server name:Stopped");
    await flush(() => {
      api!.override("override-reset", {
        name: "Optimistic name",
        campaignReportingEnabled: true,
      });
    });
    assert.equal(
      inlineFeedback(harness.container, "override-probe"),
      "Optimistic name:Running",
      "the override wins while the refresh is in flight"
    );
    await flush(() => harness.root.render(<Probe connections={second} />));
    assert.equal(
      inlineFeedback(harness.container, "override-probe"),
      "New server name:Stopped",
      "the new server value replaces the override"
    );
  } finally {
    await harness.cleanup();
  }
});

test("status helpers: feedback lookup and latest-job selection", async () => {
  const { feedbackFor, latestCollection } = await componentModule;
  assert.deepEqual(feedbackFor({}, "missing"), {
    pending: null,
    message: null,
    tone: null,
  });
  const success = {
    pending: null,
    message: "done",
    tone: "success" as const,
  };
  assert.equal(feedbackFor({ key: success }, "key"), success);

  const conn = connection({
    id: "multi",
    adAccounts: [
      adAccountFixture("old", "multi"),
      adAccountFixture("new", "multi"),
    ],
  });
  const picked = latestCollection(conn, {
    old: { adAccountId: "old", status: "failed", startedAt: "2026-08-10T00:00:00.000Z" },
    new: { adAccountId: "new", status: "success", startedAt: "2026-08-14T00:00:00.000Z" },
  });
  assert.equal(picked?.adAccountId, "new", "the most recent job wins across linked accounts");
});

test("management data: last collection comes from the existing job repository", async () => {
  const { openDatabase, runMigrations } = await import("@repo/database");
  const { getMetaConnectionManagementData } = await import("@/lib/meta-connections");
  const { getRepositories } = await import("@/lib/db");
  const db = openDatabase(":memory:");
  try {
    runMigrations(db);
    const repos = getRepositories(db);
    const pkg = await repos.packageRepository.create({
      name: "Plan", description: "Plan", code: "plan", collectionFrequency: 1,
      maxAdAccounts: null, maxCampaigns: null, retentionDays: null,
      defaultVisibleKpis: [],
      features: { charts: false, dataExport: false, advancedReporting: false },
      pricingDefaults: {}, metricThresholds: {},
    });
    const client = await repos.clientRepository.create({
      name: "Client", businessType: "E-commerce", contactEmail: "client@example.invalid",
      packageId: pkg.id, isActive: true,
    });
    const metaConnection = await repos.metaConnectionRepository.create({
      name: "Connection", identityLabel: null, profileId: randomUUID(),
    });
    const account = await repos.adAccountRepository.create({
      clientId: client.id, name: "Account", status: "connected", source: "playwright",
      metaAdAccountId: null, metaConnectionId: metaConnection.id,
    });
    const job = await repos.collectorJobRepository.start(account.id, "playwright");
    const completed = await repos.collectorJobRepository.complete(job.id, "failed", "boom");

    const data = await getMetaConnectionManagementData(db);
    assert.deepEqual(data.lastCollections[account.id], {
      adAccountId: account.id,
      status: "failed",
      startedAt: job.startedAt.toISOString(),
    });
    assert.equal(completed.status, "failed");
  } finally {
    db.close();
  }
});
