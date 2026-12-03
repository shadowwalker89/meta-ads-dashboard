import type {
  AdAccount,
  AdAccountRepository,
  ClientRepository,
  CollectorJobRepository,
  MetaConnection,
  MetaConnectionRepository,
  PackageRepository,
} from "@repo/shared";
import { isCollectionDue, isMetaConnectionReady, normalizeCollectionFrequency } from "@repo/shared";
import type { CollectorOrchestrator } from "./collector-orchestrator.js";

/**
 * Collection Scheduler.
 *
 * The production-oriented scheduling foundation. It decides WHICH ad
 * accounts are due for collection and invokes the orchestrator only for
 * those — it never contains Meta collection logic itself and never
 * replaces CollectorOrchestrator. The flow it drives:
 *
 *   external trigger (cron / Task Scheduler / GH Actions / Docker)
 *              ↓
 *   CollectionScheduler.findDueAdAccounts() / runDueCollections()
 *              ↓
 *   CollectorOrchestrator.collectForAdAccount()   (due accounts only)
 *              ↓
 *   CollectorJob + InsightSnapshot (via repositories)
 *
 * The scheduler is a plain callable service — NOT a background process
 * — so any external mechanism can invoke it. No cron is built here.
 *
 * Per-ad-account decision: CollectorJob history is recorded per ad
 * account, so due-checks are per ad account. Each account's client
 * resolves to its Package (collectionFrequency), and the latest job's
 * startedAt is the last-run marker.
 *
 * ELIGIBILITY COMES FIRST, FREQUENCY SECOND
 *
 * Before any of that, an ad account must be ELIGIBLE at all. Eligibility needs
 * three things: the structural prerequisite that the account is actually linked
 * to a Meta connection, the operator's Campaign Reporting intent
 * (`MetaConnection.campaignReportingEnabled`, migration 014), and that
 * connection being operationally ready (`isMetaConnectionReady`).
 *
 * A gate that does not pass is a SKIP, never an error. It must not throw, must
 * not start a CollectorJob (so no `failed` row accumulates on every timer tick),
 * must not call the orchestrator, and therefore can never open a browser
 * context or touch a session. A deliberate Stop is skipped quietly on every
 * tick, but a Running connection that is not ready is logged ONCE per account
 * per run: that is the actionable case where nothing is collected.
 *
 * Skips now carry a reason code, and each run reports counts per reason. This
 * is diagnosis only: the eligibility CONDITIONS below are unchanged, as are
 * the frequency and due-ness checks. No client names or campaign data are ever
 * logged — only ad account ids and reason codes.
 *
 * The three concerns stay separate and are never collapsed:
 *
 *   1. eligibility  -- a Meta connection link, Campaign Reporting intent AND
 *                     connection readiness
 *   2. frequency    -- Package.collectionFrequency, unchanged by this gate
 *   3. due-ness     -- isCollectionDue(), unchanged by this gate
 *
 * Reporting intent (`campaignReportingEnabled`) and connection readiness
 * (`isMetaConnectionReady`) are two SEPARATE conditions and both are required.
 * Neither implies the other, and conflating them would be wrong in both
 * directions:
 *
 *   - Checking only reporting is fail-OPEN: a connection that was disconnected
 *     or never verified would still launch a browser and reach Meta on every
 *     due cycle, because nothing downstream re-checks readiness — the provider
 *     receives only an AdAccount and never sees a MetaConnection.
 *   - Deriving one from the other is fail-CLOSED but wrong: it would silently
 *     rewrite the operator's stated intent whenever a connection was
 *     disconnected or re-verified, so Start would not survive a Disconnect.
 *
 * So intent is stored and readiness is evaluated, and the gate requires both.
 *
 * The check is read-only: this method never writes to a MetaConnection, so
 * stopping or starting reporting can never mutate connection health,
 * verification or provisioning.
 */

export interface CollectionSchedulerDeps {
  clientRepository: ClientRepository;
  adAccountRepository: AdAccountRepository;
  packageRepository: PackageRepository;
  collectorJobRepository: CollectorJobRepository;
  /**
   * Read ONLY, to resolve each ad account's Meta Connection and consult its
   * Campaign Reporting intent. The scheduler never writes to a connection.
   */
  metaConnectionRepository: MetaConnectionRepository;
  /** The orchestrator performs the actual collection (due accounts only). */
  orchestrator: CollectorOrchestrator;
}

/** One ad account judged due, with the settings used to decide. */
export interface DueAdAccount {
  adAccount: AdAccount;
  /** Effective runs/day used (normalized; 1 for missing/invalid). */
  collectionFrequency: number;
  /** Time of the account's latest CollectorJob, or null if never run. */
  lastRunAt: Date | null;
}

/** Why an ad account was not collected this run. */
export type CollectionSkipReason =
  | "no_connection"
  | "connection_missing"
  | "reporting_stopped"
  | "connection_not_ready"
  | "not_due";

/** Reasons produced by the eligibility gate; `not_due` comes from the frequency check. */
export type EligibilitySkipReason = Exclude<CollectionSkipReason, "not_due">;

/** A failed eligibility check. `null` means eligible. */
export type EligibilitySkip =
  | { readonly code: Exclude<EligibilitySkipReason, "connection_not_ready"> }
  | {
      readonly code: "connection_not_ready";
      readonly provisioningState: MetaConnection["provisioningState"];
      readonly status: MetaConnection["status"];
    };

export interface SchedulerRunResult {
  /** Total ad accounts evaluated across all clients. */
  evaluated: number;
  /** Ad accounts collection was actually invoked for. */
  collected: number;
  /**
   * Ad accounts evaluated but not collected — either not due, or not eligible.
   * Unchanged: this still merges both kinds of skip. Use `skippedReasons` for
   * the per-reason breakdown.
   */
  skipped: number;
  /**
   * Additive diagnostic detail. Optional so existing callers that construct or
   * read only `{ evaluated, collected, skipped }` remain valid.
   */
  skippedReasons?: Readonly<Record<CollectionSkipReason, number>>;
}

const SKIP_REASON_ORDER: readonly CollectionSkipReason[] = [
  "no_connection",
  "connection_missing",
  "reporting_stopped",
  "connection_not_ready",
  "not_due",
];

function emptySkipReasons(): Record<CollectionSkipReason, number> {
  return {
    no_connection: 0,
    connection_missing: 0,
    reporting_stopped: 0,
    connection_not_ready: 0,
    not_due: 0,
  };
}

function formatSkipReasons(counts: Readonly<Record<CollectionSkipReason, number>>): string {
  return `{${SKIP_REASON_ORDER.map((reason) => `${reason}:${counts[reason]}`).join(",")}}`;
}

export class CollectionScheduler {
  constructor(private readonly deps: CollectionSchedulerDeps) {}

  /**
   * All ad accounts that are due right now. Pure "what is due" —
   * does not start any collection, so it is safe for reports/tests.
   */
  async findDueAdAccounts(now: Date = new Date()): Promise<DueAdAccount[]> {
    const { due } = await this.evaluate(now);
    return due;
  }

  /**
   * The entry point an external scheduler calls: evaluates every ad
   * account and invokes collection for exactly the due ones.
   */
  async runDueCollections(now: Date = new Date()): Promise<SchedulerRunResult> {
    const { due, evaluated, skippedReasons, notReadyAdAccountIds } = await this.evaluate(now);

    // ONE line per actionable skip: reporting is Running but the connection is
    // not ready, so the scheduler collected nothing. Deliberate Stops stay quiet.
    for (const { id, state, status } of notReadyAdAccountIds) {
      console.warn(
        `[Scheduler] not collecting adAccountId=${id} reason=connection_not_ready ` +
          `state=${state} status=${status}`
      );
    }

    for (const entry of due) {
      console.log(
        `[Scheduler] collecting adAccountId=${entry.adAccount.id} ` +
          `(frequency=${entry.collectionFrequency}/day, lastRunAt=${entry.lastRunAt?.toISOString() ?? "never"})`
      );
      await this.deps.orchestrator.collectForAdAccount(entry.adAccount);
    }

    // Unchanged derivation: everything evaluated that was not collected. This
    // covers both reasons not to collect — not eligible (reporting stopped, no
    // connection) and eligible but not yet due — which is exactly what the
    // counter has always meant. The breakdown is additive diagnosis only.
    console.log(
      `[Scheduler] evaluated=${evaluated} collected=${due.length} ` +
        `skipped=${evaluated - due.length} skippedReasons=${formatSkipReasons(skippedReasons)}`
    );
    return {
      evaluated,
      collected: due.length,
      skipped: evaluated - due.length,
      skippedReasons,
    };
  }

  /**
   * Evaluates every ad account of every client against the shared
   * due-check domain logic (isCollectionDue). The latest CollectorJob's
   * startedAt is the last-run marker REGARDLESS of job status:
   *
   *   - a running job that started within the interval is "not due",
   *     so two overlapping scheduler invocations never start a second
   *     collection for the same account (in-flight guard);
   *   - a stale "running" job (older than the interval, e.g. after a
   *     crash that never completed) is due again, so a permanently
   *     stuck status can never block the account forever.
   *
   * No migration/locking is needed: collector_jobs already carries the
   * data this relies on. The only residual window is two invocations
   * reading at the exact same millisecond before either starts a job —
   * acceptable for the first foundation; hardening it would be a unique
   * partial index on running jobs (future work, deliberately not
   * over-engineered here).
   */
  private async evaluate(now: Date): Promise<{
    due: DueAdAccount[];
    evaluated: number;
    skippedReasons: Record<CollectionSkipReason, number>;
    notReadyAdAccountIds: Array<{
      id: string;
      state: MetaConnection["provisioningState"];
      status: MetaConnection["status"];
    }>;
  }> {
    const due: DueAdAccount[] = [];
    const skippedReasons = emptySkipReasons();
    const notReadyAdAccountIds: Array<{
      id: string;
      state: MetaConnection["provisioningState"];
      status: MetaConnection["status"];
    }> = [];
    let evaluated = 0;
    let cursor: string | undefined;

    do {
      const page = await this.deps.clientRepository.list({ limit: 50, cursor });

      for (const client of page.items) {
        const collectionFrequency = await this.resolveCollectionFrequency(
          client.packageId
        );
        const adAccounts = await this.deps.adAccountRepository.findByClient(client.id);

        for (const adAccount of adAccounts) {
          evaluated += 1;

          // ---- ELIGIBILITY GATE ------------------------------------------
          // Runs BEFORE the due-check, and is a skip rather than a failure.
          // Everything below this line is the pre-existing frequency logic,
          // untouched.
          const skip = await this.isEligible(adAccount);
          if (skip !== null) {
            skippedReasons[skip.code] += 1;
            if (skip.code === "connection_not_ready") {
              notReadyAdAccountIds.push({
                id: adAccount.id,
                state: skip.provisioningState,
                status: skip.status,
              });
            }
            continue;
          }
          // ----------------------------------------------------------------

          const lastJob =
            await this.deps.collectorJobRepository.findLatestForAdAccount(adAccount.id);
          const lastRunAt = lastJob?.startedAt ?? null;

          if (
            isCollectionDue({
              collectionFrequency,
              lastRunAt,
              now,
            })
          ) {
            due.push({ adAccount, collectionFrequency, lastRunAt });
          } else {
            skippedReasons.not_due += 1;
          }
        }
      }

      cursor = page.nextCursor ?? undefined;
    } while (cursor);

    return { due, evaluated, skippedReasons, notReadyAdAccountIds };
  }

  /**
   * Whether this ad account may be collected at all right now.
   *
   * Three conditions, in order. Each is a distinct question and none of them is
   * about frequency or due-ness:
   *
   *   1. The account must be linked to a Meta connection. An unlinked account
   *      has no isolated Collector profile to run under. It is deliberately NOT
   *      routed into a connection lookup, so there is never a null-keyed lookup
   *      and never a fallback to a shared profile.
   *
   *   2. That connection's Campaign Reporting must be Running
   *      (`campaignReportingEnabled`) — the operator's explicit intent.
   *
   *   3. That connection must be operationally READY
   *      (`isMetaConnectionReady`), i.e. not disconnected, provisioned to
   *      `connected`, and verified at least once.
   *
   * Conditions 2 and 3 are deliberately independent. Condition 3 is what stops
   * this gate from being fail-open: nothing downstream re-checks readiness, so
   * a Running-but-unready connection would otherwise reach Meta on every due
   * cycle. Readiness is evaluated, never stored onto the intent — which is why
   * Start survives a Disconnect and resumes on its own once the connection is
   * usable again.
   *
   * A missing connection row is treated as ineligible, which is fail-closed.
   *
   * Returns `null` when eligible, otherwise a reason code describing WHICH of
   * the conditions failed. The conditions and their order are unchanged — only
   * the return value is richer, so the run can be diagnosed without guessing.
   */
  private async isEligible(adAccount: AdAccount): Promise<EligibilitySkip | null> {
    const metaConnectionId = adAccount.metaConnectionId;
    if (!metaConnectionId) {
      return { code: "no_connection" };
    }

    const connection = await this.deps.metaConnectionRepository.findById(metaConnectionId);
    if (!connection) {
      return { code: "connection_missing" };
    }

    if (!connection.campaignReportingEnabled) {
      return { code: "reporting_stopped" };
    }

    if (!isMetaConnectionReady(connection)) {
      return {
        code: "connection_not_ready",
        provisioningState: connection.provisioningState,
        status: connection.status,
      };
    }

    return null;
  }

  /**
   * Package settings are the single source of truth for frequency. A
   * missing package or a non-positive/invalid value falls back to the
   * conservative default (1 run/day) via the existing shared helper.
   */
  private async resolveCollectionFrequency(packageId: string): Promise<number> {
    const pkg = await this.deps.packageRepository.findById(packageId);
    return normalizeCollectionFrequency(pkg?.collectionFrequency);
  }
}