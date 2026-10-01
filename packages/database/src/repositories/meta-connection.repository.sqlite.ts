import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import type {
  AdAccount,
  MetaConnection,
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

function toDomain(row: MetaConnectionRow): MetaConnection {
  return {
    id: row.id,
    name: row.name,
    identityLabel: row.identity_label,
    status: row.status as MetaConnectionStatus,
    provisioningState: row.provisioning_state as MetaConnectionProvisioningState,
    campaignReportingEnabled: toReportingEnabled(row.campaign_reporting_enabled),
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
    this.db.prepare(
      `INSERT INTO meta_connections (
         id, name, identity_label, status, provisioning_state,
         campaign_reporting_enabled, created_by_user_id,
         profile_id, last_verified_at, created_at, updated_at
       ) VALUES (?, ?, ?, 'unverified', 'draft', 0, ?, ?, NULL, ?, ?)`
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
}
