import type { Database } from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { AdAccount, AdAccountRepository } from "@repo/shared";

interface AdAccountRow {
  id: string;
  client_id: string;
  name: string;
  status: string;
  source: string;
  meta_ad_account_id: string | null;
  meta_connection_id: string | null;
  created_at: string;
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
    createdAt: new Date(row.created_at),
  };
}

export class SqliteAdAccountRepository implements AdAccountRepository {
  constructor(private readonly db: Database) {}

  async findById(id: string): Promise<AdAccount | null> {
    const row = this.db.prepare("SELECT * FROM ad_accounts WHERE id = ?").get(id) as
      | AdAccountRow
      | undefined;
    return row ? toDomain(row) : null;
  }

  async findByClient(clientId: string): Promise<AdAccount[]> {
    const rows = this.db
      .prepare("SELECT * FROM ad_accounts WHERE client_id = ?")
      .all(clientId) as AdAccountRow[];
    return rows.map(toDomain);
  }

  async findByMetaConnection(metaConnectionId: string): Promise<AdAccount[]> {
    const rows = this.db
      .prepare("SELECT * FROM ad_accounts WHERE meta_connection_id = ?")
      .all(metaConnectionId) as AdAccountRow[];
    return rows.map(toDomain);
  }

  async findUnassigned(): Promise<AdAccount[]> {
    const rows = this.db
      .prepare("SELECT * FROM ad_accounts WHERE meta_connection_id IS NULL ORDER BY name, id")
      .all() as AdAccountRow[];
    return rows.map(toDomain);
  }

  async updateMetaConnection(
    id: string,
    metaConnectionId: string | null,
    expectedMetaConnectionId: string | null
  ): Promise<AdAccount> {
    const result = this.db.prepare(
      "UPDATE ad_accounts SET meta_connection_id = ? WHERE id = ? AND meta_connection_id IS ?"
    ).run(metaConnectionId, id, expectedMetaConnectionId);
    if (result.changes === 0) {
      const existing = await this.findById(id);
      if (!existing) throw new Error(`AdAccount not found: ${id}`);
      throw new Error("AdAccount connection changed concurrently");
    }
    const updated = await this.findById(id);
    if (!updated) throw new Error(`AdAccount not found: ${id}`);
    return updated;
  }

  async findByIds(ids: string[]): Promise<AdAccount[]> {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM ad_accounts WHERE id IN (${placeholders})`)
      .all(...ids) as AdAccountRow[];
    return rows.map(toDomain);
  }

  async create(
    adAccount: Omit<AdAccount, "id" | "createdAt" | "metaConnectionId"> & {
      metaConnectionId?: string | null;
    }
  ): Promise<AdAccount> {
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO ad_accounts (id, client_id, name, status, source, meta_ad_account_id, meta_connection_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        adAccount.clientId,
        adAccount.name,
        adAccount.status,
        adAccount.source,
        adAccount.metaAdAccountId,
        adAccount.metaConnectionId ?? null,
        createdAt
      );
    return {
      id,
      ...adAccount,
      metaConnectionId: adAccount.metaConnectionId ?? null,
      createdAt: new Date(createdAt),
    };
  }

  async updateStatus(id: string, status: AdAccount["status"]): Promise<AdAccount> {
    this.db.prepare("UPDATE ad_accounts SET status = ? WHERE id = ?").run(status, id);
    const updated = await this.findById(id);
    if (!updated) throw new Error(`AdAccount not found: ${id}`);
    return updated;
  }

  async updateSource(
    id: string,
    source: AdAccount["source"],
    metaAdAccountId: string | null
  ): Promise<AdAccount> {
    this.db
      .prepare("UPDATE ad_accounts SET source = ?, meta_ad_account_id = ? WHERE id = ?")
      .run(source, metaAdAccountId, id);
    const updated = await this.findById(id);
    if (!updated) throw new Error(`AdAccount not found: ${id}`);
    return updated;
  }
}
