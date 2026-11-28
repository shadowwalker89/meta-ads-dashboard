"use client";

import { useState } from "react";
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
import type { DashboardStrings } from "@/lib/i18n/strings";
import { formatDateTime, formatNumber } from "@/lib/i18n/format";
import type { MetaConnectionEntry } from "@/lib/meta-connections";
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

export function MetaConnectionManagement({
  connections,
  unassignedAdAccounts,
}: {
  connections: MetaConnectionEntry[];
  unassignedAdAccounts: AdAccount[];
}) {
  const { strings: t, lang } = useDashboardLang();
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [identityLabel, setIdentityLabel] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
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
  const editing = connections.find((connection) => connection.id === editingId);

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
    setFeedback(null);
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
      setFeedback(t.metaConnectionsSaved);
      router.refresh();
    } else {
      setFeedback(result.error || t.metaConnectionsInvalidName);
    }
  }

  async function disconnect(connection: MetaConnectionEntry) {
    if (!window.confirm(t.metaConnectionsConfirmDisconnect)) return;
    setBusy(true);
    const result = await disconnectMetaConnection(connection.id);
    setBusy(false);
    setFeedback(result.ok ? t.metaConnectionsDisconnected : result.error);
    if (result.ok) window.location.reload();
  }

  /**
   * Reconnect a torn-down connection back to `unverified`.
   *
   * No confirmation and no page reload: it is the exact inverse of Disconnect,
   * it destroys nothing, and a reload would discard every other card's UI
   * state for no reason. Failures surface on the same status line as the rest of
   * the screen.
   */
  async function reconnect(connection: MetaConnectionEntry) {
    setBusy(true);
    const result = await reconnectMetaConnection(connection.id);
    setBusy(false);
    setFeedback(result.ok ? t.metaConnectionsSaved : result.error || t.metaConnectionsError);
    if (result.ok) router.refresh();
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
   * Failures surface through the same `role="status"` feedback line the rest of
   * the screen uses; this codebase has no toast system.
   */
  async function toggleReporting(connection: MetaConnectionEntry) {
    const start = !connection.campaignReportingEnabled;
    setReportingBusyId(connection.id);
    setFeedback(null);
    const result = start
      ? await startCampaignReporting(connection.id)
      : await stopCampaignReporting(connection.id);
    setReportingBusyId(null);
    setFeedback(result.ok ? t.metaConnectionsSaved : result.error || t.metaConnectionsReportingFailed);
    if (result.ok) router.refresh();
  }

  async function changeAccount(connectionId: string, adAccountId: string, action: "link" | "unlink") {
    setBusy(true);
    const result = await setMetaConnectionAdAccount(connectionId, adAccountId, action);
    setBusy(false);
    setFeedback(result.ok ? t.metaConnectionsSaved : result.error);
    if (result.ok) window.location.reload();
  }

  /**
   * Prepare (or reuse) the human browser and open the viewer.
   *
   * Authorization, MetaConnection resolution and profileId derivation all
   * happen server-side inside the action; this handler only orchestrates UI
   * state. A failure is surfaced through the same `role="status"` feedback line
   * the rest of the screen uses — there is no toast system in this codebase.
   */
  async function openBrowser(connection: MetaConnectionEntry) {
    setViewerBusyId(connection.id);
    setFeedback(null);
    const result = await openMetaConnectionBrowser(connection.id);
    setViewerBusyId(null);
    if (result.ok) {
      // The action reported the browser is open. Recorded here, in the UI only
      // — readiness is untouched, because a browser being open says nothing
      // about whether this connection is verified.
      recordBrowserOutcome(connection.id, "opened");
      setViewer(result.value);
    } else {
      // No state change: nothing was opened, so the last shown state stands.
      recordBrowserOutcome(connection.id, "failed");
      setFeedback(result.error || t.browserViewerUnavailable);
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
    const result = await stopMetaConnectionBrowser(connection.id);
    setBusy(false);
    setFeedback(result.ok ? t.browserViewerStopped : result.error);
    if (result.ok) {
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
    setVerifyingId(connection.id);
    setFeedback(null);
    const result = await verifyMetaConnectionBrowser(connection.id);
    setVerifyingId(null);
    if (result.ok) {
      setFeedback(
        result.value.handoffCaptured
          ? t.metaConnectionsVerified
          : t.metaConnectionsVerified
      );
      router.refresh();
    } else {
      setFeedback(result.error);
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
        </section>
      )}

      {feedback && <p role="status" className="text-t-1 text-muted-foreground">{feedback}</p>}

      {connections.length === 0 ? (
        <div className="flex h-40 items-center justify-center rounded-lg border border-dashed bg-muted/40 text-t-1 text-muted-foreground">
          {t.metaConnectionsEmpty}
        </div>
      ) : (
        <div className="grid gap-(--s-4) lg:grid-cols-2">
          {connections.map((connection) => (
            <article key={connection.id} className="flex flex-col gap-(--s-4) rounded-lg border bg-card p-(--s-4)">
              <div className="flex items-start justify-between gap-(--s-3)">
                <div className="flex min-w-0 flex-col gap-(--s-1)">
                  <h2 className="font-semibold">{connection.name}</h2>
                  {connection.identityLabel && <span className="text-t-1 text-muted-foreground">{connection.identityLabel}</span>}
                  <span className="text-t-2 text-muted-foreground" dir="ltr">{connection.profileId}</span>
                </div>
                <span className={`shrink-0 rounded-full px-(--s-2) py-(--s-05) text-t-2 font-medium ${badgeTone(connection)}`}>
                  {badgeLabel(connection, t)}
                </span>
              </div>
              <p className="text-t-1 text-muted-foreground">
                {t.metaConnectionsLastVerified}: {connection.lastVerifiedAt ? formatDateTime(lang, connection.lastVerifiedAt) : t.metaConnectionsNeverVerified}
              </p>
              {connection.status === "unverified" && !isConnectionVerified(connection) && (
                <p className="text-t-2 text-muted-foreground">{t.metaConnectionsVerifyingHint}</p>
              )}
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
                data-testid={`meta-connection-reporting-${connection.id}`}
              >
                <div className="flex items-center justify-between gap-(--s-2)">
                  <h3 className="text-t-1 font-medium">{t.metaConnectionsReportingTitle}</h3>
                  <span
                    className={`shrink-0 rounded-full px-(--s-2) py-(--s-05) text-t-2 font-medium ${reportingBadgeTone(connection.campaignReportingEnabled)}`}
                    data-testid="meta-connection-reporting-badge"
                  >
                    {connection.campaignReportingEnabled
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
                  {connection.campaignReportingEnabled
                    ? t.metaConnectionsReportingStop
                    : t.metaConnectionsReportingStart}
                </Button>
              </section>
              <section className="flex flex-col gap-(--s-2)">
                <h3 className="text-t-1 font-medium">
                  {t.metaConnectionsAdAccounts} ({formatNumber(lang, connection.adAccounts.length)})
                </h3>
                {connection.adAccounts.length > 0 ? (
                  <ul className="flex flex-col gap-(--s-2)">
                    {connection.adAccounts.map((account) => (
                      <li key={account.id} className="flex items-center justify-between gap-(--s-2) rounded-md bg-muted/40 px-(--s-3) py-(--s-2) text-t-1">
                        <span>{account.name}{account.metaAdAccountId ? ` · ${account.metaAdAccountId}` : ""}</span>
                        {connection.status === "unverified" && (
                          <Button variant="outline" size="sm" disabled={busy} onClick={() => changeAccount(connection.id, account.id, "unlink")}>
                            {t.metaConnectionsUnlinkAccount}
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : <p className="text-t-1 text-muted-foreground">—</p>}
                {connection.status === "unverified" && unassignedAdAccounts.length > 0 && (
                  <div className="flex gap-(--s-2)">
                    <select id={`meta-account-${connection.id}`} className="h-9 min-w-0 flex-1 rounded-md border border-border bg-background px-(--s-3) text-t-1">
                      {unassignedAdAccounts.map((account) => (
                        <option key={account.id} value={account.id}>
                          {account.name}{account.metaAdAccountId ? ` · ${account.metaAdAccountId}` : ""}
                        </option>
                      ))}
                    </select>
                    <Button variant="outline" disabled={busy} onClick={() => {
                      const select = document.getElementById(`meta-account-${connection.id}`) as HTMLSelectElement | null;
                      if (select?.value) changeAccount(connection.id, select.value, "link");
                    }}>
                      {t.metaConnectionsLinkAccount}
                    </Button>
                  </div>
                )}
                {connection.status === "unverified" && unassignedAdAccounts.length === 0 && connection.adAccounts.length === 0 && (
                  <p className="text-t-1 text-muted-foreground">{t.metaConnectionsNoUnassignedAccounts}</p>
                )}
              </section>
              <div className="mt-auto flex flex-wrap gap-(--s-2)">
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
                  disabled={busy || viewerBusyId !== null || connection.status === "disconnected"}
                  title={connection.status === "disconnected" ? t.metaConnectionsVerifyingHint : undefined}
                  onClick={() => openBrowser(connection)}
                >
                  {viewerBusyId === connection.id ? t.browserViewerPreparing : t.browserViewerOpen}
                </Button>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => { setCreating(false); setEditingId(connection.id); setName(connection.name); setIdentityLabel(connection.identityLabel ?? ""); }}>
                  {t.metaConnectionsEdit}
                </Button>
                {connection.status === "unverified" && (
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
                {connection.status === "disconnected" && (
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
            </article>
          ))}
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
