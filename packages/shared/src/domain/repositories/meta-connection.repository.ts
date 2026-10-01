import type {
  AdAccount,
  MetaConnection,
  MetaConnectionProvisioningState,
  MetaConnectionStatus,
} from "../entities";

export interface MetaConnectionRepository {
  findById(id: string): Promise<MetaConnection | null>;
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
}
