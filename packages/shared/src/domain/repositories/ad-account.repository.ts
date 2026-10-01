import type { AdAccount } from "../entities";

export interface AdAccountRepository {
  findById(id: string): Promise<AdAccount | null>;
  findByIds(ids: string[]): Promise<AdAccount[]>;
  findByClient(clientId: string): Promise<AdAccount[]>;
  findByMetaConnection(metaConnectionId: string): Promise<AdAccount[]>;
  findUnassigned(): Promise<AdAccount[]>;
  updateMetaConnection(
    id: string,
    metaConnectionId: string | null,
    expectedMetaConnectionId: string | null
  ): Promise<AdAccount>;
  create(
    adAccount: Omit<AdAccount, "id" | "createdAt" | "metaConnectionId"> & {
      metaConnectionId?: string | null;
    }
  ): Promise<AdAccount>;
  updateStatus(id: string, status: AdAccount["status"]): Promise<AdAccount>;
  updateSource(
    id: string,
    source: AdAccount["source"],
    metaAdAccountId: string | null
  ): Promise<AdAccount>;
}
