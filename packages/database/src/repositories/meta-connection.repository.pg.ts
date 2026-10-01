import { randomUUID } from "node:crypto";
import type {
  AdAccount,
  MetaConnection,
  MetaConnectionProvisioningState,
  MetaConnectionRepository,
  MetaConnectionStatus,
} from "@repo/shared";
import type { PostgresDatabase } from "../client-pg.js";
import { timestampColumn } from "./pg-row-convert.js";
import { PgAdAccountRepository } from "./ad-account.repository.pg.js";

interface MetaConnectionRow {
  id: string;
  name: string;
  identity_label: string | null;
  status: string;
  provisioning_state: string;
  campaign_reporting_enabled: boolean | null;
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
    await this.db.execute(
      `INSERT INTO meta_connections (
         id, name, identity_label, status, provisioning_state,
         campaign_reporting_enabled, created_by_user_id,
         profile_id, last_verified_at, created_at, updated_at
       ) VALUES ($1, $2, $3, 'unverified', 'draft', FALSE, $4, $5, NULL, $6, $6)`,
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
}
