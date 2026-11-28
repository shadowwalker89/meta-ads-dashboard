import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import type {
  AdAccount,
  MetaConnection,
  MetaConnectionAbortablePriorIntent,
  MetaConnectionBrowserIntent,
  MetaConnectionProvisioningState,
  MetaConnectionRepository,
  MetaConnectionStatus,
} from "@repo/shared";
import { SqliteAdAccountRepository } from "./ad-account.repository.sqlite.js";

interface MetaConnectionRow {
  id: string;
  name: string;
  identity_label: string | null;
  status: string;
  provisioning_state: string;
  campaign_reporting_enabled: number;
  browser_intent: string;
  browser_generation: number;
  created_by_user_id: string | null;
  profile_id: string;
  last_verified_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * SQLite stores booleans as INTEGER 0/1. Converted here, once, so every
 * consumer of the repository sees a real `boolean` and no caller has to know
 * which provider it is talking to.
 *
 * `Number(...) === 1` rather than a truthiness test: a corrupt non-zero value
 * must read as Stopped (fail-closed) instead of silently meaning Running.
 * The column is NOT NULL with a CHECK-free INTEGER type, so 2 or -1 are
 * representable in principle and this is where they are contained.
 */
function toReportingEnabled(value: number): boolean {
  return Number(value) === 1;
}

/**
 * The column is CHECK-constrained to exactly these three, so a value outside the
 * set can only come from a corrupt file or a hand-edited row. Rather than
 * silently coerce it into something plausible — which would let a damaged row
 * masquerade as a legitimate `never_opened`, i.e. as "the operator has never
 * touched this browser" — an unrecognised value throws. A browser-intent read
 * must never quietly invent operator intent that was not recorded.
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
 * SQLite delivers INTEGER as a JS number, so no string parsing is needed (that
 * is a PostgreSQL BIGINT concern, handled by bigIntColumn() there).
 *
 * `Number.isSafeInteger` is still checked rather than assumed: the CHECK
 * constraint rules out negatives and the column default rules out NULL, but a
 * value beyond 2^53 would silently lose precision as a generation — and a
 * generation that silently rounds is precisely the ABA guard failing quietly.
 */
function toBrowserGeneration(value: number): number {
  const generation = Number(value);
  if (!Number.isSafeInteger(generation)) {
    throw new Error(
      `meta_connections.browser_generation is not a safe integer: '${String(value)}'`
    );
  }
  return generation;
}

/**
 * Runtime gate on the rollback target of `abortBrowserOpen`.
 *
 * The parameter is typed as `MetaConnectionAbortablePriorIntent`, but a type
 * annotation is erased at runtime and does not validate a value that arrived
 * from JSON, an API request body, `JSON.parse`, or a cast. So the invariant is
 * re-checked here, and it THROWS — it does not coerce, default, or skip the
 * write. A rejected rollback target must never reach SQL: the whole purpose of
 * this method is to restore a state that genuinely preceded an Open, and
 * `operator_opened` is exactly the state it must never be able to write.
 *
 * Throwing (rather than returning null) keeps the failure loud and immediate
 * for a programming error, instead of silently reporting the same "fenced out"
 * answer a stale generation produces — a caller retrying that answer would be
 * retrying an unsafe write.
 *
 * Identical behaviour to the PostgreSQL provider's equivalent, so the two
 * providers refuse the same inputs.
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
    lastVerifiedAt: row.last_verified_at ? new Date(row.last_verified_at) : null,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

export class SqliteMetaConnectionRepository implements MetaConnectionRepository {
  constructor(private readonly db: Database) {}

  async findById(id: string): Promise<MetaConnection | null> {
    const row = this.db
      .prepare("SELECT * FROM meta_connections WHERE id = ?")
      .get(id) as MetaConnectionRow | undefined;
    return row ? toDomain(row) : null;
  }

  /**
   * `profile_id` carries a UNIQUE constraint (migration 012), so at most one
   * row can match and a LIMIT is not needed for correctness — it is there to
   * make that guarantee explicit at the query rather than implicit.
   */
  async findByProfileId(profileId: string): Promise<MetaConnection | null> {
    const row = this.db
      .prepare("SELECT * FROM meta_connections WHERE profile_id = ? LIMIT 1")
      .get(profileId) as MetaConnectionRow | undefined;
    return row ? toDomain(row) : null;
  }

  async listAll(): Promise<MetaConnection[]> {
    const rows = this.db
      .prepare("SELECT * FROM meta_connections ORDER BY created_at DESC, id")
      .all() as MetaConnectionRow[];
    return rows.map(toDomain);
  }

  async findAdAccounts(id: string): Promise<AdAccount[]> {
    return new SqliteAdAccountRepository(this.db).findByMetaConnection(id);
  }

  async create(
    input: Pick<MetaConnection, "name" | "identityLabel" | "profileId"> & {
      createdByUserId?: MetaConnection["createdByUserId"];
    }
  ): Promise<MetaConnection> {
    const id = randomUUID();
    const now = new Date().toISOString();
    // `campaign_reporting_enabled` is written EXPLICITLY as 0 rather than left
    // to the column default, for the same reason `status` and
    // `provisioning_state` are spelled out above: a newly inserted row's state
    // must not depend on which provider's DEFAULT clause happens to apply. New
    // connections are always Stopped until an operator presses Start.
    //
    // `browser_intent` and `browser_generation` follow the same rule and are
    // written explicitly here too — 'never_opened' and 0. A brand-new connection
    // therefore agrees with the migration defaults on both providers while no
    // longer depending on them.
    this.db.prepare(
      `INSERT INTO meta_connections (
         id, name, identity_label, status, provisioning_state,
         campaign_reporting_enabled, browser_intent, browser_generation,
         created_by_user_id,
         profile_id, last_verified_at, created_at, updated_at
       ) VALUES (?, ?, ?, 'unverified', 'draft', 0, 'never_opened', 0, ?, ?, NULL, ?, ?)`
    ).run(id, input.name, input.identityLabel, input.createdByUserId ?? null, input.profileId, now, now);
    const created = await this.findById(id);
    if (!created) throw new Error(`MetaConnection not found after create: ${id}`);
    return created;
  }

  async updateMetadata(
    id: string,
    input: Pick<MetaConnection, "name" | "identityLabel">
  ): Promise<MetaConnection> {
    this.db.prepare(
      "UPDATE meta_connections SET name = ?, identity_label = ?, updated_at = ? WHERE id = ?"
    ).run(input.name, input.identityLabel, new Date().toISOString(), id);
    const updated = await this.findById(id);
    if (!updated) throw new Error(`MetaConnection not found: ${id}`);
    return updated;
  }

  async updateStatus(id: string, status: MetaConnectionStatus): Promise<MetaConnection> {
    this.db.prepare(
      "UPDATE meta_connections SET status = ?, updated_at = ? WHERE id = ?"
    ).run(status, new Date().toISOString(), id);
    const updated = await this.findById(id);
    if (!updated) throw new Error(`MetaConnection not found: ${id}`);
    return updated;
  }

  /**
   * Campaign Reporting Start/Stop.
   *
   * The only writer of `campaign_reporting_enabled`, mirroring how
   * `updateStatus` is the only writer of `status`. Three properties follow
   * directly from the SET list containing that one column and nothing else:
   *
   *   - `status`, `provisioning_state` and `last_verified_at` are NOT named in
   *     the UPDATE, so verification and (dis)connection can never move the
   *     operator's reporting intent.
   *   - `profile_id` and `created_by_user_id` are likewise untouched.
   *   - Idempotent: writing the value already stored is a successful no-op,
   *     not an error, so a double-submit is harmless.
   *
   * `updated_at` moves because this is a real operator action worth ordering,
   * matching every other write in this class.
   */
  async updateCampaignReporting(id: string, enabled: boolean): Promise<MetaConnection> {
    this.db
      .prepare(
        `UPDATE meta_connections
         SET campaign_reporting_enabled = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(enabled ? 1 : 0, new Date().toISOString(), id);
    const updated = await this.findById(id);
    if (!updated) throw new Error(`MetaConnection not found: ${id}`);
    return updated;
  }

  async updateProvisioningState(
    id: string,
    state: MetaConnectionProvisioningState,
    lastVerifiedAt?: Date | null
  ): Promise<MetaConnection> {
    const verifiedAt = lastVerifiedAt === undefined
      ? undefined
      : lastVerifiedAt?.toISOString() ?? null;
    // `status` is deliberately NOT touched here.
    //
    // It previously carried a `CASE WHEN state = 'connected' THEN 'unverified'`
    // reset, which meant a successful verification could never surface anywhere
    // in the UI — and which the Postgres implementation of this same method
    // never had, so the two providers silently disagreed about what the call
    // did. Verification state lives in `provisioning_state` + `last_verified_at`;
    // `status` keeps its single existing meaning, active vs disconnected, and
    // only `updateStatus` may change it.
    this.db.prepare(
      `UPDATE meta_connections
       SET provisioning_state = ?,
           last_verified_at = COALESCE(?, last_verified_at),
           updated_at = ?
       WHERE id = ?`
    ).run(state, verifiedAt ?? null, new Date().toISOString(), id);
    const updated = await this.findById(id);
    if (!updated) throw new Error(`MetaConnection not found: ${id}`);
    return updated;
  }

  // -------------------------------------------------------------------------
  // Browser intent + generation
  //
  // Single-writer discipline for `browser_intent` / `browser_generation`, as for
  // `status` and `campaign_reporting_enabled` above.
  //
  // ONE statement per transition, deliberately. These methods are what close the
  // ABA window, and a caller that observes `browser_generation` must be able to
  // trust that it belongs to the intent sitting beside it. Splitting the two
  // writes would re-open exactly the window the counter was added to close.
  //
  // Unwired: nothing calls these yet.
  // -------------------------------------------------------------------------

  /**
   * Operator asked for the browser to be OPEN.
   *
   * `browser_generation + 1` is evaluated by the database from the CURRENT row,
   * never from a value read beforehand, so the increment cannot be clobbered by
   * a concurrent write the way `SET browser_generation = ? + 1` could.
   */
  async beginBrowserOpen(id: string): Promise<MetaConnection> {
    this.db
      .prepare(
        `UPDATE meta_connections
         SET browser_intent = 'operator_opened',
             browser_generation = browser_generation + 1,
             updated_at = ?
         WHERE id = ?`
      )
      .run(new Date().toISOString(), id);
    const updated = await this.findById(id);
    if (!updated) throw new Error(`MetaConnection not found: ${id}`);
    return updated;
  }

  /**
   * Operator asked for the browser to be STOPPED.
   *
   * Advances the generation even when the intent is ALREADY `operator_stopped`,
   * and that is load-bearing rather than incidental: a repeated Stop is what
   * invalidates an in-flight Open. Leaving the counter unchanged would let that
   * Open's author abort it and clobber the newer Stop — the exact ABA hazard
   * this column exists to prevent. It is why `updateCampaignReporting`, which is
   * deliberately idempotent, is the wrong model to copy here.
   */
  async beginBrowserStop(id: string): Promise<MetaConnection> {
    this.db
      .prepare(
        `UPDATE meta_connections
         SET browser_intent = 'operator_stopped',
             browser_generation = browser_generation + 1,
             updated_at = ?
         WHERE id = ?`
      )
      .run(new Date().toISOString(), id);
    const updated = await this.findById(id);
    if (!updated) throw new Error(`MetaConnection not found: ${id}`);
    return updated;
  }

  /**
   * A failed Open aborts, restoring the intent that held BEFORE it started.
   *
   * THE CONDITION IS THE POINT, and it is three conditions, not one:
   * `WHERE id = ? AND browser_generation = ? AND browser_intent =
   * 'operator_opened'`.
   *
   * The id and generation together are the ABA guard: if the operator has since
   * pressed Stop (or started a newer Open) the generation has moved, zero rows
   * match, and the newer decision survives. An unconditional write here would
   * silently roll back a Stop that the operator pressed after this Open began.
   *
   * The intent predicate is the half the generation cannot cover. Intent strings
   * repeat — `operator_opened -> operator_opened` is a legal ABA pair that looks
   * identical on both sides — so a generation match alone is not proof that the
   * row still holds the Open this abort is compensating for. Requiring
   * `operator_opened` makes the method mean what it says: it may only ever
   * unwind an Open, never land on a Stop or on a newer Open. Zero affected rows
   * from this predicate is the same refusal as a generation mismatch, and is
   * likewise NOT permission to retry — the caller must re-read.
   *
   * `priorIntent` is supplied rather than derived: the repository cannot know
   * what the intent was before the Open. Passing the caller's observed value is
   * what PRESERVES an explicit `operator_stopped` — a failed Open unwinds to
   * "the operator wants this stopped", never to "never opened". Without this the
   * operator's earlier instruction would be erased by a later failure. Only
   * `never_opened` and `operator_stopped` are accepted;
   * `assertAbortablePriorIntent` enforces that before any SQL is prepared.
   *
   * The generation advances on success too, closing the epoch: once the abort is
   * recorded, no other holder of the same generation can write against this row,
   * so a replay carrying the same `observedGeneration` cannot succeed. Intent and
   * generation are still written by this single statement, never as two.
   *
   * Returns null when the row is absent OR when the guard did not match. Both
   * mean the same thing to a caller — "you were fenced out, re-read before
   * deciding anything" — so they are deliberately not distinguished.
   */
  async abortBrowserOpen(
    id: string,
    observedGeneration: number,
    priorIntent: MetaConnectionAbortablePriorIntent
  ): Promise<MetaConnection | null> {
    // Before the guard, deliberately: a refused rollback target must not reach
    // the database at all.
    assertAbortablePriorIntent(priorIntent);
    const result = this.db
      .prepare(
        `UPDATE meta_connections
         SET browser_intent = ?,
             browser_generation = browser_generation + 1,
             updated_at = ?
         WHERE id = ?
           AND browser_generation = ?
           AND browser_intent = 'operator_opened'`
      )
      .run(priorIntent, new Date().toISOString(), id, observedGeneration);
    if (result.changes === 0) return null;
    return this.findById(id);
  }
}
