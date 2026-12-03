"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { AdAccount } from "@repo/shared";
import { isMetaConnectionReady } from "@repo/shared";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useDashboardLang } from "@/components/layout/language-provider";
import { tpl, type DashboardStrings } from "@/lib/i18n/strings";
import { formatDateTime, formatNumber } from "@/lib/i18n/format";
import type { LastCollectionEntry, MetaConnectionEntry } from "@/lib/meta-connections";
import type { BrowserViewerTicket } from "@/lib/meta-connection-browser";
import { MetaConnectionBrowserViewer } from "@/components/admin/meta-connection-browser-viewer";
import {
  createMetaConnection,
  disconnectMetaConnection,
  openMetaConnectionBrowser,
  reconnectMetaConnection,
  setMetaConnectionAdAccount,
  startCampaignReporting,
  stopCampaignReporting,
  stopMetaConnectionBrowser,
  updateMetaConnection,
  verifyMetaConnectionBrowser,
} from "@/app/(dashboard)/admin/meta-connections/actions";

/**
 * Verification/readiness for display.
 *
 * This is a thin alias over the shared `isMetaConnectionReady()` so the badge
 * and the Collector's eligibility gate can never disagree about what "verified"
 * means. The reasoning about which fields carry which meaning lives in the
 * shared helper; nothing here re-derives it.
 */
function isConnectionVerified(connection: MetaConnectionEntry): boolean {
  return isMetaConnectionReady(connection);
}

function badgeLabel(connection: MetaConnectionEntry, t: DashboardStrings): string {
  if (connection.status === "disconnected") return t.metaConnectionsDisconnected;
  if (isConnectionVerified(connection)) return t.metaConnectionsVerified;
  if (connection.provisioningState === "awaiting_human_login") {
    return t.metaConnectionsAwaitingLogin;
  }
  return t.metaConnectionsUnverified;
}

function badgeTone(connection: MetaConnectionEntry): string {
  if (isConnectionVerified(connection)) return "bg-emerald-500/15 text-emerald-600";
  if (connection.status === "disconnected") return "bg-muted text-muted-foreground";
  return "bg-amber-500/15 text-amber-600";
}

/**
 * Campaign Reporting tone.
 *
 * Deliberately NOT derived from the verification badge. The two are different
 * concepts and the UI must never let one imply the other: "Running" means the
 * operator asked for collection, nothing more. Sharing a colour with the
 * verification badge would make "Running" read as "Verified", which is exactly
 * the confusion this independent state exists to remove.
 */
function reportingBadgeTone(enabled: boolean): string {
  return enabled
    ? "bg-sky-500/15 text-sky-600"
    : "bg-muted text-muted-foreground";
}

/**
 * What the UI last observed about a connection's browser.
 *
 * A THIRD, independent piece of state — like Campaign Reporting above, and for
 * the same reason: it answers a different question from connection readiness.
 * Readiness is durable and DB-backed ("was this profile verified"); this is
 * ephemeral and lives only in this component ("what did the last Open/Close
 * button on this page actually do").
 *
 * It is deliberately NEVER derived from `status`, `provisioningState`,
 * `lastVerifiedAt`, `browserIntent` or `browserGeneration`. `browserIntent` in
 * particular records what an operator ASKED for, not what is running, so it
 * would report "Closed" for a browser that had crashed. Nothing here reads it.
 *
 * `unknown` is the honest initial value: this screen has asked Browser Control
 * nothing, so it has no opinion. Inferring one from the DB would be a lie.
 */
export type BrowserUiState = "unknown" | "open" | "closed";

/**
 * Folds one browser action's outcome into the state shown to the operator.
 *
 * A FAILED action returns `previous` unchanged. The browser was neither opened
 * nor closed, so what the operator was last shown is still the most truthful
 * thing available — and an error must never imply a transition that did not
 * happen.
 *
 * Pure, so the "failure changes nothing" rule is testable without a DOM.
 */
export function browserUiStateAfter(
  previous: BrowserUiState,
  outcome: "opened" | "closed" | "failed"
): BrowserUiState {
  if (outcome === "failed") return previous;
  return outcome === "opened" ? "open" : "closed";
}

/**
 * The state recorded for one connection. A connection the operator has not
 * acted on in this session reads `unknown`.
 */
export function browserUiStateOf(
  states: Readonly<Record<string, BrowserUiState>>,
  connectionId: string
): BrowserUiState {
  return states[connectionId] ?? "unknown";
}

/**
 * Browser runtime tone.
 *
 * Deliberately NOT derived from the verification badge, for the same reason
 * `reportingBadgeTone` is not: `open`/`closed` says nothing about whether the
 * connection is verified. `closed` uses the muted neutral tone rather than a
 * warning colour precisely so a verified connection with a closed browser does
 * not read as broken — closing the browser is a normal, reversible operator
 * action, not a fault.
 */
function browserUiStateTone(state: BrowserUiState): string {
  if (state === "open") return "bg-emerald-500/15 text-emerald-600";
  if (state === "closed") return "bg-muted text-muted-foreground";
  return "bg-muted/60 text-muted-foreground";
}

/** Short badge text for one browser state. */
export function browserUiStateLabel(
  state: BrowserUiState,
  t: DashboardStrings
): string {
  if (state === "open") return t.metaConnectionsBrowserOpen;
  if (state === "closed") return t.metaConnectionsBrowserClosed;
  return t.metaConnectionsBrowserUnknown;
}

/**
 * Per-action feedback, keyed by the control that produced it (e.g.
 * `actions:<connectionId>`). The previous line stays visible until the NEXT
 * action on that same control completes, so a failure can never vanish just
 * because an unrelated button was pressed on another card.
 */
export interface ActionFeedback {
  readonly pending: string | null;
  readonly message: string | null;
  readonly tone: "success" | "error" | null;
}

const EMPTY_FEEDBACK: ActionFeedback = { pending: null, message: null, tone: null };

export function feedbackFor(
  states: Readonly<Record<string, ActionFeedback>>,
  key: string
): ActionFeedback {
  return states[key] ?? EMPTY_FEEDBACK;
}

function FeedbackLine({
  state,
  testId,
}: {
  state: ActionFeedback;
  testId: string;
}) {
  const text = state.pending ?? state.message;
  if (!text) return null;
  return (
    <p
      role="status"
      data-testid={testId}
      className={`text-t-1 ${state.tone === "error" ? "text-destructive" : "text-muted-foreground"}`}
    >
      {text}
    </p>
  );
}

/**
 * Plain-language explanation of WHY a connection is not ready. Called only
 * when the shared `isMetaConnectionReady()` has already said "not ready", so
 * it never becomes a second, drifting definition of readiness.
 */
export function notReadyReason(
  connection: MetaConnectionEntry,
  t: DashboardStrings
): string {
  if (connection.status === "disconnected") {
    return t.metaConnectionsNotReadyDisconnected;
  }
  if (connection.provisioningState !== "connected") {
    return tpl(t.metaConnectionsNotReadyProvisioning, {
      state: connection.provisioningState,
    });
  }
  return tpl(t.metaConnectionsNotReadyNeverVerified, {
    state: connection.provisioningState,
  });
}

/** Most recent known collection across a connection's linked ad accounts. */
export function latestCollection(
  connection: MetaConnectionEntry,
  lastCollections: Readonly<Record<string, LastCollectionEntry>>
): LastCollectionEntry | null {
  let latest: LastCollectionEntry | null = null;
  for (const account of connection.adAccounts) {
    const entry = lastCollections[account.id];
    if (!entry) continue;
    if (!latest || new Date(entry.startedAt) > new Date(latest.startedAt)) {
      latest = entry;
    }
  }
  return latest;
}

function collectionStatusLabel(status: LastCollectionEntry["status"], t: DashboardStrings): string {
  if (status === "success") return t.metaConnectionsJobStatusSuccess;
  if (status === "failed") return t.metaConnectionsJobStatusFailed;
  return t.metaConnectionsJobStatusRunning;
}

/**
 * Session-local projections of successful actions, and the rule for retiring
 * them. An override is allowed to win only until the server hands this screen
 * a new `connections` value; from that point on the server is authoritative,
 * so a refresh can never leave a stale optimistic claim on the card.
 */
export function useConnectionOverrides(connections: MetaConnectionEntry[]) {
  const [overrides, setOverrides] = useState<
    Record<string, Partial<MetaConnectionEntry>>
  >({});

  useEffect(() => {
    setOverrides({});
  }, [connections]);

  function override(id: string, patch: Partial<MetaConnectionEntry>) {
    setOverrides((current) => ({
      ...current,
      [id]: { ...(current[id] ?? {}), ...patch },
    }));
  }

  function viewOf(connection: MetaConnectionEntry): MetaConnectionEntry {
    return { ...connection, ...(overrides[connection.id] ?? {}) };
  }

  return { viewOf, override };
}

export function MetaConnectionManagement({
  connections,
  unassignedAdAccounts,
  lastCollections = {},
}: {
  connections: MetaConnectionEntry[];
  unassignedAdAccounts: AdAccount[];
  lastCollections?: Readonly<Record<string, LastCollectionEntry>>;
}) {
  const { strings: t, lang } = useDashboardLang();
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [identityLabel, setIdentityLabel] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /**
   * Inline feedback per control, never one global line at the top of the page:
   * an operator pressing Verify on the last card must see the server's error
   * RIGHT THERE, without scrolling or guessing which card it belonged to.
   */
  const [feedback, setFeedback] = useState<Record<string, ActionFeedback>>({});
  /**
   * The open viewer's ticket, or null when no viewer is open.
   *
   * Holding the ticket — and with it the ephemeral VNC password — in component
   * state only is the whole credential story: it lives in memory for exactly as
   * long as the viewer is open, and setting this back to null on close discards
   * it. It is never persisted, never written to storage, never logged and never
   * rendered.
   */
  const [viewer, setViewer] = useState<BrowserViewerTicket | null>(null);
  const [viewerBusyId, setViewerBusyId] = useState<string | null>(null);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  /**
   * Connection whose reporting switch is mid-flight. Tracked per id rather than
   * as one global boolean so one card's pending request never disables another
   * card's controls.
   */
  const [reportingBusyId, setReportingBusyId] = useState<string | null>(null);
  /**
   * Per-connection browser runtime, as observed through this screen's own
   * Open/Close actions. Keyed by id like `reportingBusyId` so one card's
   * pending request never overwrites another card's state.
   *
   * Intentionally component-local and never persisted: it records what the
   * operator last did HERE, not an authoritative fact about a browser that
   * lives in another process. A reload resets it to `unknown`, which is the
   * correct answer for "this screen has not asked yet".
   */
  const [browserStates, setBrowserStates] = useState<
    Record<string, BrowserUiState>
  >({});
  const { viewOf, override: overrideConnection } = useConnectionOverrides(connections);
  const editing = connections.find((connection) => connection.id === editingId);

  function beginAction(key: string, pending: string) {
    setFeedback((current) => ({
      ...current,
      [key]: { pending, message: null, tone: null },
    }));
  }

  function succeedAction(key: string, message: string) {
    setFeedback((current) => ({
      ...current,
      [key]: { pending: null, message, tone: "success" },
    }));
  }

  /** Every failure of every action goes through here — no silent branches. */
  function failAction(key: string, error: string | undefined, fallback: string) {
    setFeedback((current) => ({
      ...current,
      [key]: { pending: null, message: error || fallback, tone: "error" },
    }));
  }

  /** Fold one browser action's outcome into the local runtime state. */
  function recordBrowserOutcome(
    connectionId: string,
    outcome: "opened" | "closed" | "failed"
  ) {
    setBrowserStates((current) => {
      const previous = browserUiStateOf(current, connectionId);
      const next = browserUiStateAfter(previous, outcome);
      if (next === previous) return current;
      return { ...current, [connectionId]: next };
    });
  }

  async function saveName() {
    setBusy(true);
    beginAction("form", t.metaConnectionsWorking);
    const result = creating
      ? await createMetaConnection({ name, identityLabel })
      : editing
        ? await updateMetaConnection(editing.id, { name, identityLabel })
        : { ok: false as const, error: t.metaConnectionsError };
    setBusy(false);
    if (result.ok) {
      setCreating(false);
      setEditingId(null);
      setName("");
      setIdentityLabel("");
      succeedAction("form", t.metaConnectionsSaved);
      router.refresh();
    } else {
      failAction("form", result.error, t.metaConnectionsInvalidName);
    }
  }

  async function disconnect(connection: MetaConnectionEntry) {
    if (!window.confirm(t.metaConnectionsConfirmDisconnect)) return;
    setBusy(true);
    const key = `actions:${connection.id}`;
    beginAction(key, t.metaConnectionsWorking);
    const result = await disconnectMetaConnection(connection.id);
    setBusy(false);
    if (result.ok) {
      overrideConnection(connection.id, { status: "disconnected" });
      succeedAction(key, t.metaConnectionsDisconnected);
      window.location.reload();
    } else {
      failAction(key, result.error, t.metaConnectionsError);
    }
  }

  /**
   * Reconnect a torn-down connection back to `unverified`.
   *
   * No confirmation and no page reload: it is the exact inverse of Disconnect,
   * it destroys nothing, and a reload would discard every other card's UI
   * state for no reason. Its result is shown inline on this card's action row.
   */
  async function reconnect(connection: MetaConnectionEntry) {
    setBusy(true);
    const key = `actions:${connection.id}`;
    beginAction(key, t.metaConnectionsWorking);
    const result = await reconnectMetaConnection(connection.id);
    setBusy(false);
    if (result.ok) {
      // Reconnect reactivates the row but deliberately parks it back in the
      // human-login workflow state; never claim readiness from it.
      overrideConnection(connection.id, {
        status: "unverified",
        provisioningState: "awaiting_human_login",
      });
      succeedAction(key, t.metaConnectionsSaved);
      router.refresh();
    } else {
      failAction(key, result.error, t.metaConnectionsError);
    }
  }

  /**
   * Start or Stop Campaign Reporting for one connection.
   *
   * Touches exactly one field and nothing else — no login, no verification, no
   * browser lifecycle, no Package, no campaign assignment. That is why it does
   * NOT confirm with the operator and does NOT reload the page: it is not a
   * destructive or session-affecting action, and a full reload would discard
   * the other cards' UI state for no reason.
   *
   * Its result is shown inline in this card's reporting section, immediately
   * beside the button that was pressed.
   */
  async function toggleReporting(connection: MetaConnectionEntry) {
    const start = !viewOf(connection).campaignReportingEnabled;
    const key = `reporting:${connection.id}`;
    setReportingBusyId(connection.id);
    beginAction(key, t.metaConnectionsWorking);
    const result = start
      ? await startCampaignReporting(connection.id)
      : await stopCampaignReporting(connection.id);
    setReportingBusyId(null);
    if (result.ok) {
      overrideConnection(connection.id, { campaignReportingEnabled: start });
      succeedAction(key, t.metaConnectionsSaved);
      router.refresh();
    } else {
      failAction(key, result.error, t.metaConnectionsReportingFailed);
    }
  }

  async function changeAccount(
    connection: MetaConnectionEntry,
    adAccountId: string,
    action: "link" | "unlink"
  ) {
    setBusy(true);
    const key = `accounts:${connection.id}`;
    beginAction(key, t.metaConnectionsWorking);
    const result = await setMetaConnectionAdAccount(connection.id, adAccountId, action);
    setBusy(false);
    if (result.ok) {
      const current = viewOf(connection).adAccounts;
      overrideConnection(connection.id, {
        adAccounts:
          action === "unlink"
            ? current.filter((account) => account.id !== adAccountId)
            : [
                ...current,
                ...unassignedAdAccounts.filter((account) => account.id === adAccountId),
              ],
      });
      succeedAction(key, t.metaConnectionsSaved);
      window.location.reload();
    } else {
      failAction(key, result.error, t.metaConnectionsError);
    }
  }

  /**
   * Prepare (or reuse) the human browser and open the viewer.
   *
   * Authorization, MetaConnection resolution and profileId derivation all
   * happen server-side inside the action; this handler only orchestrates UI
   * state. Both outcomes appear inline in this card's browser section.
   */
  async function openBrowser(connection: MetaConnectionEntry) {
    const key = `browser:${connection.id}`;
    setViewerBusyId(connection.id);
    beginAction(key, t.browserViewerPreparing);
    const result = await openMetaConnectionBrowser(connection.id);
    setViewerBusyId(null);
    if (result.ok) {
      // The action reported the browser is open. Recorded here, in the UI only
      // — readiness is untouched, because a browser being open says nothing
      // about whether this connection is verified.
      recordBrowserOutcome(connection.id, "opened");
      succeedAction(key, result.value.reused ? t.browserViewerReused : t.browserViewerPrepared);
      setViewer(result.value);
    } else {
      // No state change: nothing was opened, so the last shown state stands.
      recordBrowserOutcome(connection.id, "failed");
      failAction(key, result.error, t.browserViewerUnavailable);
    }
  }

  /**
   * Close the VIEWER only.
   *
   * Drops the ticket (and with it the ephemeral password) and dismisses the
   * panel. The browser keeps running on the Browser Control side, so reopening
   * reuses the same session.
   */
  function closeViewer() {
    setViewer(null);
  }

  /**
   * Stop the BROWSER, as a distinct and explicitly confirmed action.
   *
   * Never reachable from closing the viewer. This is the only path from the UI
   * to the backend's existing `close` operation.
   */
  async function stopBrowser(connection: MetaConnectionEntry) {
    if (!window.confirm(t.browserViewerStopConfirm)) return;
    setBusy(true);
    const key = `browser:${connection.id}`;
    beginAction(key, t.metaConnectionsWorking);
    const result = await stopMetaConnectionBrowser(connection.id);
    setBusy(false);
    if (result.ok) {
      succeedAction(key, t.browserViewerStopped);
      // A viewer for a stopped browser can no longer show anything useful.
      setViewer((current) =>
        current?.metaConnectionId === connection.id ? null : current
      );
      // The browser really is closed now, so the runtime indicator may say so.
      // Readiness is deliberately left alone: a verified connection stays
      // verified with a closed browser, and must keep collecting.
      recordBrowserOutcome(connection.id, "closed");
      router.refresh();
    } else {
      // Nothing was closed, so the indicator must not claim it was.
      recordBrowserOutcome(connection.id, "failed");
      failAction(key, result.error, t.metaConnectionsError);
    }
  }

  /**
   * Verify the already-running human browser session.
   *
   * The browser does NOT need to be open in the UI and is never navigated: the
   * server action inspects the tabs that are already open in that connection's
   * browser. A failure leaves the browser untouched so the operator can sign in
   * and press the button again.
   */
  async function verify(connection: MetaConnectionEntry) {
    const key = `actions:${connection.id}`;
    setVerifyingId(connection.id);
    beginAction(key, t.metaConnectionsVerifying);
    const result = await verifyMetaConnectionBrowser(connection.id);
    setVerifyingId(null);
    if (result.ok) {
      // The server's result updates this card immediately; `refresh()` merely
      // confirms it later. No session material is kept here — only readiness
      // fields and a timestamp.
      overrideConnection(connection.id, {
        provisioningState: result.value.provisioningState,
        lastVerifiedAt: result.value.lastVerifiedAt
          ? new Date(result.value.lastVerifiedAt)
          : null,
      });
      succeedAction(
        key,
        result.value.handoffCaptured
          ? t.metaConnectionsVerifyHandoffSuccess
          : t.metaConnectionsVerifySuccess
      );
      router.refresh();
    } else {
      // Every failure has a line NEXT TO THE BUTTON, with a translated
      // fallback so an empty server message can never mean "nothing happened".
      failAction(key, result.error, t.metaConnectionsError);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center justify-between gap-(--s-3)">
        <p className="text-t-1 text-muted-foreground">{t.metaConnectionsSubtitle}</p>
        <Button onClick={() => { setName(""); setIdentityLabel(""); setCreating(true); setEditingId(null); }}>
          {t.metaConnectionsCreate}
        </Button>
      </div>

      {(creating || editing) && (
        <section className="flex flex-col gap-(--s-3) rounded-lg border bg-card p-(--s-4)">
          <h2 className="font-semibold">{creating ? t.metaConnectionsCreateTitle : t.metaConnectionsEdit}</h2>
          <label className="flex flex-col gap-(--s-1) text-t-1">
            {t.metaConnectionsName}
            <input
              value={name}
              maxLength={100}
              onChange={(event) => setName(event.target.value)}
              placeholder={t.metaConnectionsNamePlaceholder}
              className="h-9 rounded-md border border-border bg-background px-(--s-3)"
            />
          </label>
          <label className="flex flex-col gap-(--s-1) text-t-1">
            {t.metaConnectionsIdentity}
            <input
              value={identityLabel}
              maxLength={254}
              onChange={(event) => setIdentityLabel(event.target.value)}
              placeholder={t.metaConnectionsIdentityPlaceholder}
              className="h-9 rounded-md border border-border bg-background px-(--s-3)"
            />
          </label>
          <div className="flex gap-(--s-2)">
            <Button disabled={busy} onClick={saveName}>{t.metaConnectionsSave}</Button>
            <Button variant="outline" disabled={busy} onClick={() => { setCreating(false); setEditingId(null); }}>
              {t.metaConnectionsCancel}
            </Button>
          </div>
          <FeedbackLine state={feedbackFor(feedback, "form")} testId="meta-connection-form-feedback" />
        </section>
      )}

      {connections.length === 0 ? (
        <div className="flex h-40 items-center justify-center rounded-lg border border-dashed bg-muted/40 text-t-1 text-muted-foreground">
          {t.metaConnectionsEmpty}
        </div>
      ) : (
        <div className="grid gap-(--s-4) lg:grid-cols-2">
          {connections.map((connection) => {
            const view = viewOf(connection);
            const ready = isConnectionVerified(view);
            const hasMetaAccountId = view.adAccounts.some(
              (account) => Boolean(account.metaAdAccountId)
            );
            const collecting = view.campaignReportingEnabled && ready && hasMetaAccountId;
            const lastJob = latestCollection(view, lastCollections);
            return (
            <article key={connection.id} className="flex flex-col gap-(--s-4) rounded-lg border bg-card p-(--s-4)">
              <div className="flex items-start justify-between gap-(--s-3)">
                <div className="flex min-w-0 flex-col gap-(--s-1)">
                  <h2 className="font-semibold">{view.name}</h2>
                  {view.identityLabel && <span className="text-t-1 text-muted-foreground">{view.identityLabel}</span>}
                  <span className="text-t-2 text-muted-foreground" dir="ltr">{view.profileId}</span>
                </div>
                <span className={`shrink-0 rounded-full px-(--s-2) py-(--s-05) text-t-2 font-medium ${badgeTone(view)}`}>
                  {badgeLabel(view, t)}
                </span>
              </div>
              <p className="text-t-1 text-muted-foreground">
                {t.metaConnectionsLastVerified}: {view.lastVerifiedAt ? formatDateTime(lang, view.lastVerifiedAt) : t.metaConnectionsNeverVerified}
              </p>
              {/*
                Connection readiness is DERIVED with the shared helper, never
                stored or inferred from the reporting switch. It says WHY it is
                not ready so "Running" can no longer masquerade as "collecting".
              */}
              <section
                className="flex flex-col gap-(--s-1)"
                data-testid={`meta-connection-readiness-${view.id}`}
              >
                <p className="text-t-1 text-muted-foreground">
                  {t.metaConnectionsReadinessTitle}: {ready ? t.metaConnectionsReadinessReady : t.metaConnectionsReadinessNotReady}
                </p>
                {!ready && (
                  <p className="text-t-2 text-muted-foreground">{notReadyReason(view, t)}</p>
                )}
              </section>
              {/*
                Browser runtime — a THIRD, independent indicator.

                Rendered as its own labelled section for the same reason Campaign
                Reporting is, and placed before it so the operator reads top to
                bottom: connection state, verification, browser, collection
                intent. The labels, not the colours, tell them apart.

                It reports only what the Open/Close buttons on THIS page last
                did. It is not an authoritative claim that a browser process is
                running: this screen asks Browser Control nothing, so `unknown`
                is the honest starting value and stays correct across a reload.

                It never feeds readiness in either direction. A verified
                connection stays verified with a closed browser, and a closed
                browser never blocks Campaign Reporting.
              */}
              <section
                className="flex flex-col gap-(--s-2) rounded-md border bg-muted/30 p-(--s-3)"
                data-testid={`meta-connection-browser-${connection.id}`}
              >
                <div className="flex items-center justify-between gap-(--s-2)">
                  <h3 className="text-t-1 font-medium">{t.metaConnectionsBrowserTitle}</h3>
                  <span
                    className={`shrink-0 rounded-full px-(--s-2) py-(--s-05) text-t-2 font-medium ${browserUiStateTone(browserUiStateOf(browserStates, connection.id))}`}
                    data-testid="meta-connection-browser-badge"
                  >
                    {browserUiStateLabel(browserUiStateOf(browserStates, connection.id), t)}
                  </span>
                </div>
                <p className="text-t-2 text-muted-foreground">{t.metaConnectionsBrowserHint}</p>
                <FeedbackLine
                  state={feedbackFor(feedback, `browser:${view.id}`)}
                  testId={`meta-connection-browser-feedback-${view.id}`}
                />
              </section>
              {/*
                Campaign Reporting — a THIRD, independent indicator.

                Rendered as its own labelled section rather than folded into the
                badge row above, because it answers a different question from
                connection state and verification. Reading top to bottom the
                operator sees: connection state, verification, then collection
                intent — and the labels, not the colours, tell them apart.

                 Deliberately available for a disconnected connection too:
                 reporting is intent, so an operator must still be able to set it
                 while a connection is down and have it honoured later.
               */}
              <section
                className="flex flex-col gap-(--s-2) rounded-md border bg-muted/30 p-(--s-3)"
                data-testid={`meta-connection-reporting-${view.id}`}
              >
                <div className="flex items-center justify-between gap-(--s-2)">
                  <h3 className="text-t-1 font-medium">{t.metaConnectionsReportingTitle}</h3>
                  <span
                    className={`shrink-0 rounded-full px-(--s-2) py-(--s-05) text-t-2 font-medium ${reportingBadgeTone(view.campaignReportingEnabled)}`}
                    data-testid="meta-connection-reporting-badge"
                  >
                    {view.campaignReportingEnabled
                      ? t.metaConnectionsReportingRunning
                      : t.metaConnectionsReportingStopped}
                  </span>
                </div>
                <p className="text-t-2 text-muted-foreground">{t.metaConnectionsReportingHint}</p>
                <Button
                  variant="outline"
                  size="sm"
                  className="self-start"
                  disabled={reportingBusyId !== null}
                  onClick={() => toggleReporting(connection)}
                >
                  {view.campaignReportingEnabled
                    ? t.metaConnectionsReportingStop
                    : t.metaConnectionsReportingStart}
                </Button>
                <FeedbackLine
                  state={feedbackFor(feedback, `reporting:${view.id}`)}
                  testId={`meta-connection-reporting-feedback-${view.id}`}
                />
              </section>
              {/*
                The honest answer to "is anything actually being collected?".
                This is DERIVED from intent AND readiness AND a linked ad
                account with a Meta account id — a linked account without that
                id makes the Collector fail — and is deliberately shown
                separately from the intent badge.
              */}
              <section
                className="flex flex-col gap-(--s-2) rounded-md border bg-muted/30 p-(--s-3)"
                data-testid={`meta-connection-collection-${view.id}`}
              >
                <h3 className="text-t-1 font-medium">{t.metaConnectionsCollectionTitle}</h3>
                <p
                  className="text-t-1 text-muted-foreground"
                  data-testid={`meta-connection-collecting-${view.id}`}
                >
                  {collecting ? t.metaConnectionsCollectingYes : t.metaConnectionsCollectingNo}
                </p>
                {view.campaignReportingEnabled && !ready && (
                  <p className="text-t-2 text-destructive">{t.metaConnectionsNotCollectingWarning}</p>
                )}
                {view.campaignReportingEnabled && ready && view.adAccounts.length === 0 && (
                  <p className="text-t-2 text-muted-foreground">{t.metaConnectionsNoLinkedAccountsWarning}</p>
                )}
                {view.campaignReportingEnabled && ready && view.adAccounts.length > 0 && !hasMetaAccountId && (
                  <p className="text-t-2 text-destructive">{t.metaConnectionsNoMetaAccountIdWarning}</p>
                )}
                <p
                  className="text-t-2 text-muted-foreground"
                  data-testid={`meta-connection-last-collection-${view.id}`}
                >
                  {lastJob
                    ? tpl(t.metaConnectionsLastCollectionAt, {
                        label: t.metaConnectionsLastCollection,
                        status: collectionStatusLabel(lastJob.status, t),
                        time: formatDateTime(lang, new Date(lastJob.startedAt)),
                      })
                    : `${t.metaConnectionsLastCollection}: ${t.metaConnectionsLastCollectionNever}`}
                </p>
              </section>
              <section className="flex flex-col gap-(--s-2)">
                <h3 className="text-t-1 font-medium">
                  {t.metaConnectionsAdAccounts} ({formatNumber(lang, view.adAccounts.length)})
                </h3>
                {view.adAccounts.length > 0 ? (
                  <ul className="flex flex-col gap-(--s-2)">
                    {view.adAccounts.map((account) => (
                      <li key={account.id} className="flex items-center justify-between gap-(--s-2) rounded-md bg-muted/40 px-(--s-3) py-(--s-2) text-t-1">
                        <span>{account.name}{account.metaAdAccountId ? ` · ${account.metaAdAccountId}` : ""}</span>
                        {view.status === "unverified" && (
                          <Button variant="outline" size="sm" disabled={busy} onClick={() => changeAccount(connection, account.id, "unlink")}>
                            {t.metaConnectionsUnlinkAccount}
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : <p className="text-t-1 text-muted-foreground">—</p>}
                {view.status === "unverified" && unassignedAdAccounts.length > 0 && (
                  <div className="flex gap-(--s-2)">
                    <select id={`meta-account-${view.id}`} className="h-9 min-w-0 flex-1 rounded-md border border-border bg-background px-(--s-3) text-t-1">
                      {unassignedAdAccounts.map((account) => (
                        <option key={account.id} value={account.id}>
                          {account.name}{account.metaAdAccountId ? ` · ${account.metaAdAccountId}` : ""}
                        </option>
                      ))}
                    </select>
                    <Button variant="outline" disabled={busy} onClick={() => {
                      const select = document.getElementById(`meta-account-${view.id}`) as HTMLSelectElement | null;
                      if (select?.value) changeAccount(connection, select.value, "link");
                    }}>
                      {t.metaConnectionsLinkAccount}
                    </Button>
                  </div>
                )}
                {view.status === "unverified" && unassignedAdAccounts.length === 0 && view.adAccounts.length === 0 && (
                  <p className="text-t-1 text-muted-foreground">{t.metaConnectionsNoUnassignedAccounts}</p>
                )}
                <FeedbackLine
                  state={feedbackFor(feedback, `accounts:${view.id}`)}
                  testId={`meta-connection-accounts-feedback-${view.id}`}
                />
              </section>
              <div className="mt-auto flex flex-col gap-(--s-2)">
                <div className="flex flex-wrap gap-(--s-2)">
                  {/*
                    A disconnected connection has no usable Meta session, and the
                    server refuses to open a browser for one
                    (`meta-connection-browser.ts`). Leaving Open Browser enabled
                    would be a control that always fails, so it is disabled and
                    explains why rather than silently doing nothing. Everything
                    else about this card is unchanged.
                  */}
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy || viewerBusyId !== null || view.status === "disconnected"}
                    title={view.status === "disconnected" ? t.metaConnectionsVerifyingHint : undefined}
                    onClick={() => openBrowser(connection)}
                  >
                    {viewerBusyId === connection.id ? t.browserViewerPreparing : t.browserViewerOpen}
                  </Button>
                  <Button variant="outline" size="sm" disabled={busy} onClick={() => { setCreating(false); setEditingId(connection.id); setName(view.name); setIdentityLabel(view.identityLabel ?? ""); }}>
                    {t.metaConnectionsEdit}
                  </Button>
                  {view.status === "unverified" && (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy || verifyingId !== null}
                        onClick={() => verify(connection)}
                      >
                        {verifyingId === connection.id ? t.metaConnectionsVerifying : t.metaConnectionsVerify}
                      </Button>
                      <Button variant="outline" size="sm" disabled={busy} onClick={() => stopBrowser(connection)}>
                        {t.browserViewerStop}
                      </Button>
                      <Button variant="outline" size="sm" disabled={busy} className="text-destructive hover:text-destructive" onClick={() => disconnect(connection)}>
                        {t.metaConnectionsDisconnect}
                      </Button>
                    </>
                  )}
                  {/*
                    Reconnect is the only way out of `disconnected`, which is a
                    one-way latch in the domain model. It reactivates the row
                    (`status` back to `unverified`) AND moves `provisioningState`
                    to `awaiting_human_login` — deliberately, so a reactivated
                    connection is never treated as verified again without a human
                    doing it. The verification timestamp, browser profile and
                    Campaign Reporting intent are all left exactly as they were.
                  */}
                  {view.status === "disconnected" && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => reconnect(connection)}
                    >
                      {t.metaConnectionsReconnect}
                    </Button>
                  )}
                </div>
                {/* Inline, per-card result — the fix for the invisible Verify error. */}
                <FeedbackLine
                  state={feedbackFor(feedback, `actions:${view.id}`)}
                  testId={`meta-connection-actions-feedback-${view.id}`}
                />
              </div>
            </article>
            );
          })}
        </div>
      )}

      {/*
        The viewer lives in a sheet so it inherits the dashboard's own modal
        conventions (Radix, same design tokens, same overlay and Escape
        behaviour) rather than introducing a second container primitive. It is a
        controlled component with no SheetTrigger: the trigger is the "Open
        browser" button on the card, and opening the viewer is an async server
        round-trip a trigger cannot express.

        SIZING. The base SheetContent is `data-[side=left]:w-3/4
        data-[side=left]:sm:max-w-sm` — about 380px on a desktop, far too small to
        type a Meta password into. These classes widen it to nearly the full
        viewport so the 8:5 viewport gets real screen real estate, while the
        sheet keeps its full height, focus trap and backdrop.

        The `!` suffixes are required, not decorative. tailwind-merge does not
        recognise `data-[side=left]:` as a known variant, so it cannot tell that
        these conflict with the component's own width rules — both sets survive
        into the class list and the cascade picks the winner, which was the
        narrow base rule. Marking the override important makes the intent
        explicit and stops this silently regressing if the sheet is restyled.
      */}
      <Sheet
        open={viewer !== null}
        onOpenChange={(open) => { if (!open) closeViewer(); }}
      >
        <SheetContent side="left" className="w-full sm:max-w-5xl">
          <SheetHeader>
            <SheetTitle>{t.browserViewerOpenTitle}</SheetTitle>
            <SheetDescription>{t.browserViewerFocusHint}</SheetDescription>
          </SheetHeader>
          {viewer && (
            <div className="flex min-h-0 flex-1 flex-col px-(--s-4) pb-(--s-4)">
              <MetaConnectionBrowserViewer ticket={viewer} onClose={closeViewer} />
            </div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
