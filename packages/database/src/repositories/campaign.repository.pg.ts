import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../client-pg.js";
import type { Campaign, CampaignRepository } from "@repo/shared";
import { timestampColumn } from "./pg-row-convert.js";

interface CampaignRow {
  id: string;
  ad_account_id: string;
  name: string;
  objective: string;
  status: string;
  scraped_label: string | null;
  meta_campaign_id: string | null;
  created_at: unknown;
}

function toDomain(row: CampaignRow): Campaign {
  return {
    id: row.id,
    adAccountId: row.ad_account_id,
    name: row.name,
    objective: row.objective,
    status: row.status,
    scrapedLabel: row.scraped_label,
    metaCampaignId: row.meta_campaign_id,
    createdAt: timestampColumn(row.created_at, "created_at"),
  };
}

export class PgCampaignRepository implements CampaignRepository {
  constructor(private readonly db: PostgresDatabase) {}

  async findById(id: string): Promise<Campaign | null> {
    const row = await this.db.queryOne<CampaignRow>(
      "SELECT * FROM campaigns WHERE id = $1",
      [id]
    );
    return row ? toDomain(row) : null;
  }

  async findByAdAccount(adAccountId: string): Promise<Campaign[]> {
    const rows = await this.db.query<CampaignRow>(
      "SELECT * FROM campaigns WHERE ad_account_id = $1",
      [adAccountId]
    );
    return rows.map(toDomain);
  }

  async findByAdAccountAndLabel(
    adAccountId: string,
    scrapedLabel: string
  ): Promise<Campaign | null> {
    const row = await this.db.queryOne<CampaignRow>(
      "SELECT * FROM campaigns WHERE ad_account_id = $1 AND scraped_label = $2",
      [adAccountId, scrapedLabel]
    );
    return row ? toDomain(row) : null;
  }

  async findByAdAccountAndMetaCampaignId(
    adAccountId: string,
    metaCampaignId: string
  ): Promise<Campaign | null> {
    // An empty or whitespace id must never reach the query: it would match a
    // row whose meta_campaign_id is NULL/'' rather than finding nothing, which
    // is precisely the false identity match this method exists to prevent.
    if (metaCampaignId.trim() === "") return null;

    const row = await this.db.queryOne<CampaignRow>(
      "SELECT * FROM campaigns WHERE ad_account_id = $1 AND meta_campaign_id = $2 LIMIT 1",
      [adAccountId, metaCampaignId]
    );
    return row ? toDomain(row) : null;
  }

  async findByIds(ids: string[]): Promise<Campaign[]> {
    if (ids.length === 0) return [];
    const placeholders = ids.map((_, index) => `$${index + 1}`).join(", ");
    const rows = await this.db.query<CampaignRow>(
      `SELECT * FROM campaigns WHERE id IN (${placeholders})`,
      ids
    );
    return rows.map(toDomain);
  }

  async findByClient(clientId: string): Promise<Campaign[]> {
    // Campaigns visible to this client:
    // 1. Owned via AdAccount, unless there is an active assignment to a different client.
    // 2. Explicitly assigned to this client (active).
    const rows = await this.db.query<CampaignRow>(
      `SELECT c.* FROM campaigns c
       JOIN ad_accounts a ON c.ad_account_id = a.id
       LEFT JOIN campaign_assignments ca ON c.id = ca.campaign_id AND ca.is_active = true
       WHERE a.client_id = $1 AND (ca.client_id IS NULL OR ca.client_id = $1)
       UNION
       SELECT c.* FROM campaigns c
       JOIN campaign_assignments ca ON c.id = ca.campaign_id
       WHERE ca.client_id = $1 AND ca.is_active = true`,
      [clientId]
    );
    return rows.map(toDomain);
  }

  async create(campaign: Omit<Campaign, "id" | "createdAt">): Promise<Campaign> {
    const id = randomUUID();
    const createdAt = new Date();
    await this.db.execute(
      `INSERT INTO campaigns
         (id, ad_account_id, name, objective, status, scraped_label, meta_campaign_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        campaign.adAccountId,
        campaign.name,
        campaign.objective,
        campaign.status,
        campaign.scrapedLabel,
        campaign.metaCampaignId,
        createdAt,
      ]
    );
    return { id, ...campaign, createdAt };
  }

  async update(
    id: string,
    changes: Partial<Omit<Campaign, "id" | "createdAt">>
  ): Promise<Campaign> {
    const existing = await this.findById(id);
    if (!existing) {
      throw new Error(`Campaign not found: ${id}`);
    }
    const merged: Campaign = { ...existing, ...changes };
    await this.db.execute(
      `UPDATE campaigns
       SET name = $1, objective = $2, status = $3, scraped_label = $4, meta_campaign_id = $5
       WHERE id = $6`,
      [
        merged.name,
        merged.objective,
        merged.status,
        merged.scrapedLabel,
        merged.metaCampaignId,
        id,
      ]
    );
    return merged;
  }
}