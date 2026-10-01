import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../client-pg.js";
import type { AdAccount, AdAccountRepository } from "@repo/shared";
import { timestampColumn } from "./pg-row-convert.js";

interface AdAccountRow {
  id: string;
  client_id: string;
  name: string;
  status: string;
  source: string;
  meta_ad_account_id: string | null;
  meta_connection_id: string | null;
  created_at: unknown;
}

function toDomain(row: AdAccountRow): AdAccount {
  return {
    id: row.id,
    clientId: row.client_id,
    name: row.name,
    status: row.status as AdAccount["status"],
    source: row.source as AdAccount["source"],
    metaAdAccountId: row.meta_ad_account_id,
    metaConnectionId: row.meta_connection_id,
    createdAt: timestampColumn(row.created_at, "created_at"),
  };
}

export class PgAdAccountRepository implements AdAccountRepository {
  constructor(private readonly db: PostgresDatabase) {}

  async findById(id: string): Promise<AdAccount | null> {
    const row = await this.db.queryOne<AdAccountRow>(
      "SELECT * FROM ad_accounts WHERE id = $1",
      [id]
    );
    return row ? toDomain(row) : null;
  }

  async findByIds(ids: string[]): Promise<AdAccount[]> {
    if (ids.length === 0) return [];
    const placeholders = ids.map((_, index) => `$${index + 1}`).join(", ");
    const rows = await this.db.query<AdAccountRow>(
      `SELECT * FROM ad_accounts WHERE id IN (${placeholders})`,
      ids
    );
    return rows.map(toDomain);
  }

  async findByClient(clientId: string): Promise<AdAccount[]> {
    const rows = await this.db.query<AdAccountRow>(
      "SELECT * FROM ad_accounts WHERE client_id = $1",
      [clientId]
    );
    return rows.map(toDomain);
  }

  async findByMetaConnection(metaConnectionId: string): Promise<AdAccount[]> {
    const rows = await this.db.query<AdAccountRow>(
      "SELECT * FROM ad_accounts WHERE meta_connection_id = $1",
      [metaConnectionId]
    );
    return rows.map(toDomain);
  }

  async findUnassigned(): Promise<AdAccount[]> {
    const rows = await this.db.query<AdAccountRow>(
      "SELECT * FROM ad_accounts WHERE meta_connection_id IS NULL ORDER BY name, id"
    );
    return rows.map(toDomain);
  }

  async updateMetaConnection(
    id: string,
    metaConnectionId: string | null,
    expectedMetaConnectionId: string | null
  ): Promise<AdAccount> {
    const changed = await this.db.execute(
      "UPDATE ad_accounts SET meta_connection_id = $1 WHERE id = $2 AND meta_connection_id IS NOT DISTINCT FROM $3",
      [metaConnectionId, id, expectedMetaConnectionId]
    );
    if (changed === 0) {
      const existing = await this.findById(id);
      if (!existing) throw new Error(`AdAccount not found: ${id}`);
      throw new Error("AdAccount connection changed concurrently");
    }
    const updated = await this.findById(id);
    if (!updated) throw new Error(`AdAccount not found: ${id}`);
    return updated;
  }

  async create(
    adAccount: Omit<AdAccount, "id" | "createdAt" | "metaConnectionId"> & {
      metaConnectionId?: string | null;
    }
  ): Promise<AdAccount> {
    const id = randomUUID();
    const createdAt = new Date();
    await this.db.execute(
      `INSERT INTO ad_accounts
         (id, client_id, name, status, source, meta_ad_account_id, meta_connection_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        adAccount.clientId,
        adAccount.name,
        adAccount.status,
        adAccount.source,
        adAccount.metaAdAccountId,
        adAccount.metaConnectionId ?? null,
        createdAt,
      ]
    );
    return {
      id,
      ...adAccount,
      metaConnectionId: adAccount.metaConnectionId ?? null,
      createdAt,
    };
  }

  async updateStatus(id: string, status: AdAccount["status"]): Promise<AdAccount> {
    await this.db.execute("UPDATE ad_accounts SET status = $1 WHERE id = $2", [
      status,
      id,
    ]);
    const updated = await this.findById(id);
    if (!updated) throw new Error(`AdAccount not found: ${id}`);
    return updated;
  }

  async updateSource(
    id: string,
    source: AdAccount["source"],
    metaAdAccountId: string | null
  ): Promise<AdAccount> {
    await this.db.execute(
      "UPDATE ad_accounts SET source = $1, meta_ad_account_id = $2 WHERE id = $3",
      [source, metaAdAccountId, id]
    );
    const updated = await this.findById(id);
    if (!updated) throw new Error(`AdAccount not found: ${id}`);
    return updated;
  }
}