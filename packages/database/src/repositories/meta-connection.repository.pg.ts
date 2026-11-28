import { randomUUID } from "node:crypto";
import type {
  AdAccount,
  MetaConnection,
  MetaConnectionAbortablePriorIntent,
  MetaConnectionBrowserIntent,
  MetaConnectionProvisioningState,
  MetaConnectionRepository,
  MetaConnectionStatus,
} from "@repo/shared";
import type { PostgresDatabase } from "../client-pg.js";
import { bigIntColumn, timestampColumn } from "./pg-row-convert.js";
import { PgAdAccountRepository } from "./ad-account.repository.pg.js";

interface MetaConnectionRow {
  id: string;
  name: string;
  identity_label: string | null;
  status: string;
  provisioning_state: string;
  campaign_reporting_enabled: boolean | null;
  browser_intent: string;
  browser_generation: unknown;
  created_by_user_id: string | null;
  profile_id: string;
  last_verified_at: unknown;
  created_at: unknown;
  updated_at: unknown;
}

function nullableTimestampColumn(value: unknown, column: string): Date | null {
  return value === null || value === undefined
    ? null
    : timestampColumn(value, column);
}

/**
 * Postgres returns a native BOOLEAN here, so the value passes through — but
 * the COALESCE is not decoration. It exists so that a row written before
 * migration 007 existed, or by any path that left the column NULL, still
 * surfaces as `false` (Stopped) rather than as `null` leaking into the domain
 * type. That is the same fail-closed reading the SQLite provider applies in
 * `toReportingEnabled`, which is what keeps the two providers semantically
 * identical.
 */
function toReportingEnabled(value: boolean | null): boolean {
  return value === true;
}

/**
 * The column is CHECK-constrained to exactly these three, so an unrecognised
 * value can only come from a corrupt or hand-edited row. It THROWS rather than
 * being coerced into a plausible default: a browser-intent read must never
 * quietly invent operator intent that was never recorded, least of all
 * `never_opened` ("nobody has touched this browser"), which is the fail-closed
 * default and therefore the most dangerous value to fabricate.
 *
 * Identical behaviour to the SQLite provider's equivalent, so a bad row is loud
 * on either storage engine rather than silently tolerated on one of them.
 */
function toBrowserIntent(value: string): MetaConnectionBrowserIntent {
  if (
    value === "never_opened" ||
    value === "operator_opened" ||
    value === "operator_stopped"
  ) {
    return value;
  }
  throw new Error(`meta_connections.browser_intent has an unexpected value: '${value}'`);
}

/**
 * `browser_generation` is BIGINT on this provider, and node-postgres delivers
 * int8 as a STRING (the driver never returns a JS number for bigint — see the
 * header comment in pg-row-convert.ts).
 *
 * bigIntColumn() is the existing guarded conversion for exactly this wire
 * format, and it is used rather than a bare Number() because a generation that
 * silently rounds would be the ABA guard failing quietly — the precise failure
 * this column exists to make impossible. Values past Number.MAX_SAFE_INTEGER are
 * refused rather than truncated.
 *
 * SQLite needs no equivalent step: its INTEGER arrives as a JS number.
 */
function toBrowserGeneration(value: unknown): number {
  return bigIntColumn(value, "meta_connections.browser_generation");
}

/**
 * Runtime gate on the rollback target of `abortBrowserOpen`.
 *
 * The parameter is typed as `MetaConnectionAbortablePriorIntent`, but a type
 * annotation is erased at runtime and does not validate a value that arrived
 * from JSON, an API request body, `JSON.parse`, or a cast. So the invariant is
 * re-checked here, and it THROWS — it does not coerce, default, or skip the
 * write. `operator_opened` describes the very Open being undone, so it is not a
 * state any pre-Open row can have held, and letting it through would turn the
 * ABA guard into a way to forge operator intent.
 *
 * Throwing (rather than returning null) keeps the failure loud for a
 * programming error, instead of reporting the same "fenced out" answer a stale
 * generation produces — which a caller might retry.
 *
 * Identical behaviour to the SQLite provider's equivalent, so the two providers
 * refuse the same inputs.
 */
function assertAbortablePriorIntent(priorIntent: MetaConnectionAbortablePriorIntent): void {
  if (priorIntent === "never_opened" || priorIntent === "operator_stopped") return;
  throw new Error(
    `abortBrowserOpen priorIntent must be 'never_opened' or 'operator_stopped', got: '${String(priorIntent)}'`
  );
}

function toDomain(row: MetaConnectionRow): MetaConnection {
  return {
    id: row.id,
    name: row.name,
    identityLabel: row.identity_label,
    status: row.status as MetaConnectionStatus,
    provisioningState: row.provisioning_state as MetaConnectionProvisioningState,
    campaignReportingEnabled: toReportingEnabled(row.campaign_reporting_enabled),
    browserIntent: toBrowserIntent(row.browser_intent),
    browserGeneration: toBrowserGeneration(row.browser_generation),
    createdByUserId: row.created_by_user_id,
    profileId: row.profile_id,
    lastVerifiedAt: nullableTimestampColumn(row.last_verified_at, "last_verified_at"),
    createdAt: timestampColumn(row.created_at, "created_at"),
    updatedAt: timestampColumn(row.updated_at, "updated_at"),
  };
}

export class PgMetaConnectionRepository implements MetaConnectionRepository {
  constructor(private readonly db: PostgresDatabase) {}

  async findById(id: string): Promise<MetaConnection | null> {
    const row = await this.db.queryOne<MetaConnectionRow>(
      "SELECT * FROM meta_connections WHERE id = $1",
      [id]
    );
    return row ? toDomain(row) : null;
  }

  /**
   * `profile_id` carries a UNIQUE constraint (migration 005), so at most one row
   * can match and LIMIT 1 is not required for correctness — it is stated anyway
   * so the guarantee is visible in the query rather than assumed. Mirrors the
   * SQLite implementation exactly.
   */
  async findByProfileId(profileId: string): Promise<MetaConnection | null> {
    const row = await this.db.queryOne<MetaConnectionRow>(
      "SELECT * FROM meta_connections WHERE profile_id = $1 LIMIT 1",
      [profileId]
    );
    return row ? toDomain(row) : null;
  }

  async listAll(): Promise<MetaConnection[]> {
    const rows = await this.db.query<MetaConnectionRow>(
      "SELECT * FROM meta_connections ORDER BY created_at DESC, id"
    );
    return rows.map(toDomain);
  }

  async findAdAccounts(id: string): Promise<AdAccount[]> {
    return new PgAdAccountRepository(this.db).findByMetaConnection(id);
  }

  async create(
    input: Pick<MetaConnection, "name" | "identityLabel" | "profileId"> & {
      createdByUserId?: MetaConnection["createdByUserId"];
    }
  ): Promise<MetaConnection> {
    const id = randomUUID();
    const now = new Date();
    // `campaign_reporting_enabled` is written EXPLICITLY as FALSE rather than
    // left to the column default, so a newly inserted row never depends on a
    // provider DEFAULT clause. Mirrors the SQLite implementation exactly.
    //
    // `browser_intent` / `browser_generation` are spelled out for the same
    // reason, so the two providers agree by construction rather than by both
    // happening to apply an identical DEFAULT.
    await this.db.execute(
      `INSERT INTO meta_connections (
         id, name, identity_label, status, provisioning_state,
         campaign_reporting_enabled, browser_intent, browser_generation,
         created_by_user_id, profile_id, last_verified_at, created_at, updated_at
       ) VALUES ($1, $2, $3, 'unverified', 'draft', FALSE, 'never_opened', 0, $4, $5, NULL, $6, $6)`,
      [id, input.name, input.identityLabel, input.createdByUserId ?? null, input.profileId, now]
    );
    const created = await this.findById(id);
    if (!created) throw new Error(`MetaConnection not found after create: ${id}`);
    return created;
  }

  async updateMetadata(
    id: string,
    input: Pick<MetaConnection, "name" | "identityLabel">
  ): Promise<MetaConnection> {
    await this.db.execute(
      "UPDATE meta_connections SET name = $1, identity_label = $2, updated_at = $3 WHERE id = $4",
      [input.name, input.identityLabel, new Date(), id]
    );
    const updated = await this.findById(id);
    if (!updated) throw new Error(`MetaConnection not found: ${id}`);
    return updated;
  }

  async updateStatus(id: string, status: MetaConnectionStatus): Promise<MetaConnection> {
    await this.db.execute(
      "UPDATE meta_connections SET status = $1, updated_at = $2 WHERE id = $3",
      [status, new Date(), id]
    );
    const updated = await this.findById(id);
    if (!updated) throw new Error(`MetaConnection not found: ${id}`);
    return updated;
  }

  /**
   * Campaign Reporting Start/Stop.
   *
   * The only writer of `campaign_reporting_enabled`. The SET list names that
   * one column and nothing else, so `status`, `provisioning_state`,
   * `last_verified_at`, `profile_id` and `created_by_user_id` are structurally
   * unable to change here — which is what keeps Campaign Reporting independent
   * of verification and disconnection, on this provider exactly as on SQLite.
   * Idempotent, like its SQLite twin.
   */
  async updateCampaignReporting(id: string, enabled: boolean): Promise<MetaConnection> {
    await this.db.execute(
      `UPDATE meta_connections
       SET campaign_reporting_enabled = $1, updated_at = $2
       WHERE id = $3`,
      [enabled, new Date(), id]
    );
    const updated = await this.findById(id);
    if (!updated) throw new Error(`MetaConnection not found: ${id}`);
    return updated;
  }

  async updateProvisioningState(
    id: string,
    state: MetaConnectionProvisioningState,
    lastVerifiedAt?: Date | null
  ): Promise<MetaConnection> {
    const verifiedAt = lastVerifiedAt === undefined ? null : lastVerifiedAt;
    await this.db.execute(
      `UPDATE meta_connections
       SET provisioning_state = $1,
           last_verified_at = COALESCE($2, last_verified_at),
           updated_at = $3
       WHERE id = $4`,
      [state, verifiedAt, new Date(), id]
    );
    const updated = await this.findById(id);
    if (!updated) throw new Error(`MetaConnection not found: ${id}`);
    return updated;
  }

  // -------------------------------------------------------------------------
  // Browser intent + generation (unwired — nothing calls these yet)
  //
  // Single-writer discipline for `browser_intent` / `browser_generation`, as for
  // `status` and `campaign_reporting_enabled` above.
  //
  // ONE statement per transition, exactly as on SQLite. Splitting intent from
  // generation would re-open the window the counter exists to close: a reader
  // could see an intent paired with a generation never committed alongside it,
  // and the ABA guard would then fence the wrong epoch.
  // ---------------------------------------------------------------------------

  /**
   * Operator asked for the browser to be OPEN.
   *
   * `browser_generation + 1` is computed by PostgreSQL from the CURRENT row,
   * never from a value read beforehand, so the increment cannot be clobbered by
   * a concurrent write — which is the whole reason this is not a read-modify-
   * write in TypeScript.
   *
   * $1 is the BIGINT increment. PostgreSQL resolves `bigint + integer` to bigint
   * and `$1` is sent as an exact numeric literal, so no value passes through a
   * JS float on the way in. The counter starts at 0 and increments by 1, so this
   * is far inside the exact-integer range at every realistic value.
   */
  async beginBrowserOpen(id: string): Promise<MetaConnection> {
    await this.db.execute(
      `UPDATE meta_connections
       SET browser_intent = 'operator_opened',
           browser_generation = browser_generation + 1,
           updated_at = $1
       WHERE id = $2`,
      [new Date(), id]
    );
    const updated = await this.findById(id);
    if (!updated) throw new Error(`MetaConnection not found: ${id}`);
    return updated;
  }

  /**
   * Operator asked for the browser to be STOPPED.
   *
   * Advances the generation even when the intent is ALREADY
   * `operator_stopped`, and that is load-bearing rather than incidental: a
   * repeated Stop is what invalidates an in-flight Open. Leaving the counter
   * unchanged would let that Open's author abort it and clobber the newer Stop —
   * the exact ABA hazard this column exists to prevent.
   */
  async beginBrowserStop(id: string): Promise<MetaConnection> {
    await this.db.execute(
      `UPDATE meta_connections
       SET browser_intent = 'operator_stopped',
           browser_generation = browser_generation + 1,
           updated_at = $1
       WHERE id = $2`,
      [new Date(), id]
    );
    const updated = await this.findById(id);
    if (!updated) throw new Error(`MetaConnection not found: ${id}`);
    return updated;
  }

  /**
   * A failed Open aborts, restoring the intent that held BEFORE it started.
   *
   * THE CONDITION IS THE POINT, and it is three conditions, not one:
   * `WHERE id = $2 AND browser_generation = $3 AND browser_intent =
   * 'operator_opened'`.
   *
   * The id and generation together are the ABA guard: if the operator has since
   * pressed Stop (or started a newer Open) the generation has moved, zero rows
   * match, `execute` returns 0, and the newer decision survives. An
   * unconditional write would silently roll back a Stop the operator pressed
   * after this Open began.
   *
   * The intent predicate is the half the generation cannot cover. Intent strings
   * repeat — `operator_opened -> operator_opened` is a legal ABA pair that looks
   * identical on both sides — so a generation match alone is not proof that the
   * row still holds the Open this abort is compensating for. Requiring
   * `operator_opened` makes the method mean what it says: it may only ever
   * unwind an Open, never land on a Stop or on a newer Open. Zero affected rows
   * from this predicate takes the same branch as a generation mismatch, and is
   * likewise NOT permission to retry — the caller must re-read.
   *
   * `execute()` reports the affected-row count, which is how the guard is
   * detected — identical in meaning to better-sqlite3's `result.changes` on the
   * SQLite side, so both providers take the same branch on a fenced write.
   *
   * `priorIntent` is supplied rather than derived: the repository cannot know
   * what the intent was before the Open. Passing the caller's observed value is
   * what PRESERVES an explicit `operator_stopped` — a failed Open unwinds to
   * "the operator wants this stopped", never to "never opened". Only
   * `never_opened` and `operator_stopped` are accepted;
   * `assertAbortablePriorIntent` enforces that before any SQL is issued.
   *
   * The generation advances on success too, closing the epoch rather than
   * leaving it open for a second holder of the same generation: a replay
   * carrying the same `observedGeneration` cannot succeed. Intent and generation
   * are still written by this single statement, never as two.
   *
   * The comparison is BIGINT = BIGINT: `$3` is bound as an exact numeric, so the
   * guard is evaluated in PostgreSQL's integer domain and never against a
   * rounded JS double.
   */
  async abortBrowserOpen(
    id: string,
    observedGeneration: number,
    priorIntent: MetaConnectionAbortablePriorIntent
  ): Promise<MetaConnection | null> {
    // Before the guard, deliberately: a refused rollback target must not reach
    // the database at all.
    assertAbortablePriorIntent(priorIntent);
    const affected = await this.db.execute(
      `UPDATE meta_connections
       SET browser_intent = $1,
           browser_generation = browser_generation + 1,
           updated_at = $4
       WHERE id = $2
         AND browser_generation = $3
         AND browser_intent = 'operator_opened'`,
      [priorIntent, id, observedGeneration, new Date()]
    );
    // Zero affected rows means the row is gone, a newer Stop/Open superseded this
    // attempt, or the row no longer holds the Open being undone. The caller is
    // deliberately not told which: all of them mean the same thing to it — "you
    // were fenced out, re-read before acting".
    if (affected === 0) return null;
    return this.findById(id);
  }
}
