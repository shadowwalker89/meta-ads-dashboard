import type {
  AdAccount,
  MetaConnection,
  MetaConnectionBrowserIntent,
  MetaConnectionProvisioningState,
  MetaConnectionStatus,
} from "../entities";

/**
 * The ONLY intents `abortBrowserOpen` may roll back to.
 *
 * `Extract` rather than a hand-written union, so this cannot drift away from
 * `MetaConnectionBrowserIntent` if that type ever changes.
 *
 * `operator_opened` is deliberately excluded. An abort compensates for an Open
 * that FAILED — so the intent it restores is, by definition, whatever was in
 * force BEFORE that Open, and at that moment the browser cannot have been
 * `operator_opened` by the Open being undone. Accepting it would allow a caller
 * to pass an intent that no pre-Open state could ever have held, turning the
 * ABA guard into a way to forge operator intent: a "rollback" that leaves the
 * row claiming the operator asked for the browser to be open.
 */
export type MetaConnectionAbortablePriorIntent = Extract<
  MetaConnectionBrowserIntent,
  "never_opened" | "operator_stopped"
>;

export interface MetaConnectionRepository {
  findById(id: string): Promise<MetaConnection | null>;
  /**
   * Look a connection up by its Meta profile id.
   *
   * The reverse of `findById`, for callers that hold a profile rather than a row
   * id. `profile_id` is UNIQUE in both providers, so this returns at most one
   * row — the same value `listAll().find(...)` would produce, but without
   * loading the whole table.
   *
   * Returns null for an unknown profile, which is a normal outcome and not an
   * error: a profile can legitimately have no connection provisioned yet.
   */
  findByProfileId(profileId: string): Promise<MetaConnection | null>;
  listAll(): Promise<MetaConnection[]>;
  findAdAccounts(id: string): Promise<AdAccount[]>;
  create(
    input: Pick<MetaConnection, "name" | "identityLabel" | "profileId"> & {
      createdByUserId?: MetaConnection["createdByUserId"];
    }
  ): Promise<MetaConnection>;
  updateMetadata(id: string, input: Pick<MetaConnection, "name" | "identityLabel">): Promise<MetaConnection>;
  updateStatus(id: string, status: MetaConnectionStatus): Promise<MetaConnection>;
  /**
   * Campaign Reporting Start/Stop — the ONLY writer of
   * `campaignReportingEnabled`.
   *
   * Field-ownership discipline, matching `updateStatus` and
   * `updateProvisioningState`: this method changes `campaign_reporting_enabled`
   * (and `updated_at`) and nothing else. It never touches `status`,
   * `provisioningState`, `lastVerifiedAt`, `profileId` or `createdByUserId`.
   *
   * Conversely `updateStatus` and `updateProvisioningState` must leave this
   * field alone, so the three concerns cannot drift into one another.
   *
   * Idempotent: writing the value it already holds is a successful no-op.
   */
  updateCampaignReporting(id: string, enabled: boolean): Promise<MetaConnection>;
  updateProvisioningState(
    id: string,
    state: MetaConnectionProvisioningState,
    lastVerifiedAt?: Date | null
  ): Promise<MetaConnection>;

  // -------------------------------------------------------------------------
  // Browser intent (unwired at this gate)
  //
  // These four methods are the ONLY writers of `browserIntent` and
  // `browserGeneration`. Nothing calls them yet; they exist so the storage
  // contract is fixed and tested before a consumer is built on it.
  //
  // Rules 1 and 2 hold for all four and are enforced by the SQL rather than by
  // the caller's discipline. Rule 3 constrains the abort only:
  //
  //   1. INTENT AND GENERATION MOVE TOGETHER. Every transition writes both
  //      columns in ONE statement, so no reader can ever observe a generation
  //      that disagrees with the intent it was supposed to fence. A read-then-
  //      write from the caller would reintroduce exactly that window.
  //
  //      That rule applies to the ABORT too, so every write to `browser_intent`
  //      — including the conditional compensation — advances the generation. It
  //      is what makes the epoch genuinely closed once the abort lands, rather
  //      than leaving a second holder of the same generation able to write again.
  //
  //   2. THEY TOUCH NOTHING ELSE. The SET lists below never name `status`,
  //      `provisioning_state`, `campaign_reporting_enabled`, `last_verified_at`,
  //      `profile_id` or `created_by_user_id`, so speaking about the browser
  //      can never move connection health, verification, or collection intent.
  //
  //   3. THE ABORT ONLY EVER UNWINDS AN OPEN. Its conditional UPDATE additionally
  //      requires the row to still be `operator_opened`, so a compensation can
  //      never land on top of a Stop or a newer Open.
  // -------------------------------------------------------------------------

  /**
   * Record that the operator asked for the browser to be OPEN.
   *
   * One statement: intent becomes `operator_opened` and the generation is
   * incremented in the same UPDATE. Not conditional — an Open is an
   * unconditional operator instruction, and any in-flight writer that observed
   * an older generation is fenced out by the increment itself.
   *
   * Not idempotent by intent, and that is deliberate: two presses of Open are
   * two epochs, and the second must supersede the first. The generation makes
   * that supersession detectable.
   */
  beginBrowserOpen(id: string): Promise<MetaConnection>;

  /**
   * Record that the operator asked for the browser to be STOPPED.
   *
   * One statement: intent becomes `operator_stopped` and the generation is
   * incremented in the same UPDATE. Also unconditional, so a Stop that arrives
   * late still wins over an older Open.
   */
  beginBrowserStop(id: string): Promise<MetaConnection>;

  /**
   * Undo a failed Open attempt, restoring the intent that was in force before
   * it began — CONDITIONALLY.
   *
   * This is the ABA guard. Consider: Open (gen 1) begins, the operator presses
   * Stop (gen 2), and then the first attempt finally fails and tries to report
   * "no browser after all". An unconditional write would silently overwrite the
   * operator's Stop with the pre-Open value. Requiring the caller to pass the
   * generation it observed makes that impossible: the row has moved to gen 2, the
   * guard does not match, and nothing is written.
   *
   * The same reasoning rules out relying on the generation alone, because the
   * intent string repeats: `operator_opened -> operator_opened` is a legal ABA
   * pair that a generation check cannot distinguish. So the write is gated on
   * THREE facts at once, all evaluated by the database in a single conditional
   * UPDATE: the expected row id, the expected browser generation, AND the row
   * still being `operator_opened`. A compensation may only ever unwind an Open;
   * it can never land on a Stop or on a newer Open.
   *
   * `priorIntent` is the intent observed BEFORE `beginBrowserOpen` — passed in by
   * the caller because the repository cannot reconstruct it. Restoring it is
   * what preserves a pre-existing `operator_stopped`: an Open that fails
   * definitively must not degrade "the operator told me to stop" into "never
   * opened".
   *
   * It is restricted to `MetaConnectionAbortablePriorIntent` —
   * `never_opened | operator_stopped` only. `operator_opened` is not a
   * meaningful rollback target: it describes the very Open being undone, so
   * accepting it would let a caller "restore" an intent no pre-Open state could
   * have held. Both implementations ALSO re-check this at runtime and throw
   * before issuing any SQL, because a TypeScript union does not validate a value
   * that arrives from JSON, an API body, or a cast.
   *
   * On success this writes BOTH columns in one statement: the prior intent is
   * restored AND the generation is incremented. The increment is load-bearing,
   * not bookkeeping — it closes the epoch. A replay that reuses the same
   * `observedGeneration` therefore CANNOT succeed: the row no longer carries that
   * generation, so the guard fails and the call returns null. There is no
   * idempotent second application, and no way to make a stale compensation
   * effective by repeating it.
   *
   * Returns null when the row is missing OR when any part of the guard did not
   * match — the caller cannot distinguish them, and must not: both mean "your
   * write was fenced out, re-read before deciding anything". A match writes the
   * prior intent and returns the updated row.
   */
  abortBrowserOpen(
    id: string,
    observedGeneration: number,
    priorIntent: MetaConnectionAbortablePriorIntent
  ): Promise<MetaConnection | null>;
}
