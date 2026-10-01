import type {
  AdAccount,
  AuditLogRepository,
  CampaignAssignment,
  Client,
  DashboardKpiKey,
  MetaConnection,
  Package,
  PricingRule,
  User,
} from "@repo/shared";
import { getDatabase, getRepositories } from "@/lib/db";

/**
 * Server-only. The single audit write path for financially and
 * security-relevant admin actions (package management, package
 * assignment, pricing configuration, KPI configuration).
 *
 * Storage-agnostic: this service speaks only to the AuditLogRepository
 * interface, never to a storage engine. The default wiring builds the
 * existing SQLite implementation on the shared database handle; a
 * future Supabase implementation can be swapped in without touching
 * any action code.
 *
 * Recording rules:
 *   - Every entry identifies the actor (user id), the action, the
 *     target (type + id) and a timestamp (server-generated). Metadata
 *     carries only the minimal structured context needed to understand
 *     the change — never secrets, session cookies, tokens, emails, or
 *     raw Meta snapshots/payloads.
 *   - Entries are append-only: the repository contract offers no
 *     update or delete path, and this service never mutates existing
 *     rows.
 *   - Callers record ONLY after the underlying operation succeeded, so
 *     a failed operation never produces a success audit entry.
 */

export const AUDIT_ACTIONS = {
  PACKAGE_ASSIGNED: "package.assigned",
  PACKAGE_CREATED: "package.created",
  PACKAGE_UPDATED: "package.updated",
  PRICING_RULE_CREATED: "pricing_rule.created",
  KPI_CONFIG_CHANGED: "kpi_config.changed",
  CLIENT_CREATED: "client.created",
  CLIENT_UPDATED: "client.updated",
  CLIENT_DEACTIVATED: "client.deactivated",
  AD_ACCOUNT_CREATED: "ad_account.created",
  AD_ACCOUNT_SOURCE_UPDATED: "ad_account.source_updated",
  AD_ACCOUNT_STATUS_UPDATED: "ad_account.status_updated",
  META_CONNECTION_CREATED: "meta_connection.created",
  META_CONNECTION_UPDATED: "meta_connection.updated",
  META_CONNECTION_DISCONNECTED: "meta_connection.disconnected",
  META_CONNECTION_RECONNECTED: "meta_connection.reconnected",
  META_CONNECTION_VERIFIED: "meta_connection.verified",
  META_CONNECTION_AD_ACCOUNT_LINKED: "meta_connection.ad_account_linked",
  META_CONNECTION_AD_ACCOUNT_UNLINKED: "meta_connection.ad_account_unlinked",
  META_CONNECTION_REPORTING_STARTED: "meta_connection.campaign_reporting_started",
  META_CONNECTION_REPORTING_STOPPED: "meta_connection.campaign_reporting_stopped",
  CAMPAIGN_ASSIGNED: "campaign.assigned",
  CAMPAIGN_ASSIGNMENT_CHANGED: "campaign.assignment_changed",
  CAMPAIGN_ASSIGNMENT_DEACTIVATED: "campaign.assignment_deactivated",
  DATA_EXPORT_CREATED: "data_export.created",
  USER_CREATED: "user.created",
  USER_UPDATED: "user.updated",
  USER_ACTIVATED: "user.activated",
  USER_DEACTIVATED: "user.deactivated",
} as const;

export const AUDIT_TARGET_TYPES = {
  CLIENT: "client",
  PACKAGE: "package",
  AD_ACCOUNT: "ad_account",
  META_CONNECTION: "meta_connection",
  CAMPAIGN: "campaign",
  USER: "user",
} as const;

/** The acting user. Only identity fields are recorded — never secrets. */
export type AuditActor = Pick<User, "id" | "role">;

export type AuditMetadata = Record<string, unknown>;

export class AuditService {
  constructor(private readonly repo: AuditLogRepository) {}

  private async append(
    actor: AuditActor,
    action: string,
    targetEntityType: string,
    targetEntityId: string,
    metadata: AuditMetadata
  ): Promise<void> {
    await this.repo.append({
      actorUserId: actor.id,
      action,
      targetEntityType,
      targetEntityId,
      metadata: Object.keys(metadata).length > 0 ? metadata : null,
    });
  }

  async recordPackageAssigned(
    actor: AuditActor,
    clientId: string,
    previousPackageId: string | null,
    packageId: string
  ): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.PACKAGE_ASSIGNED,
      AUDIT_TARGET_TYPES.CLIENT,
      clientId,
      {
        previousPackageId,
        packageId,
      }
    );
  }

  async recordPackageCreated(
    actor: AuditActor,
    pkg: Pick<Package, "id" | "name" | "code">
  ): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.PACKAGE_CREATED,
      AUDIT_TARGET_TYPES.PACKAGE,
      pkg.id,
      {
        name: pkg.name,
        code: pkg.code,
      }
    );
  }

  async recordPackageUpdated(
    actor: AuditActor,
    packageId: string,
    pkg: Pick<Package, "name" | "code">
  ): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.PACKAGE_UPDATED,
      AUDIT_TARGET_TYPES.PACKAGE,
      packageId,
      {
        name: pkg.name,
        code: pkg.code,
      }
    );
  }

  async recordPricingRuleCreated(actor: AuditActor, rule: PricingRule): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.PRICING_RULE_CREATED,
      AUDIT_TARGET_TYPES.CLIENT,
      rule.clientId,
      {
        ruleId: rule.id,
        metric: rule.metric,
        percentageMarkup: rule.percentageMarkup,
        fixedMarkup: rule.fixedMarkup,
        minimumCustomerValue: rule.minimumCustomerValue,
        effectiveFrom: rule.effectiveFrom.toISOString(),
      }
    );
  }

  async recordKpiConfigChanged(
    actor: AuditActor,
    clientId: string,
    visibleMetrics: DashboardKpiKey[],
    previousVisibleMetrics: DashboardKpiKey[]
  ): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.KPI_CONFIG_CHANGED,
      AUDIT_TARGET_TYPES.CLIENT,
      clientId,
      {
        visibleMetrics,
        previousVisibleMetrics,
      }
    );
  }

  async recordClientCreated(
    actor: AuditActor,
    client: Pick<Client, "id" | "name" | "packageId">
  ): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.CLIENT_CREATED,
      AUDIT_TARGET_TYPES.CLIENT,
      client.id,
      {
        name: client.name,
        packageId: client.packageId,
      }
    );
  }

  async recordClientUpdated(actor: AuditActor, client: Client, previous: Client): Promise<void> {
    await this.append(actor, AUDIT_ACTIONS.CLIENT_UPDATED, AUDIT_TARGET_TYPES.CLIENT, client.id, {
      name: client.name,
      previousName: previous.name,
      isActive: client.isActive,
      previousIsActive: previous.isActive,
    });
  }

  async recordClientDeactivated(
    actor: AuditActor,
    client: Pick<Client, "id" | "name">
  ): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.CLIENT_DEACTIVATED,
      AUDIT_TARGET_TYPES.CLIENT,
      client.id,
      {
        name: client.name,
      }
    );
  }

  async recordAdAccountCreated(
    actor: AuditActor,
    adAccount: Pick<AdAccount, "id" | "clientId" | "name" | "source">
  ): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.AD_ACCOUNT_CREATED,
      AUDIT_TARGET_TYPES.AD_ACCOUNT,
      adAccount.id,
      {
        clientId: adAccount.clientId,
        name: adAccount.name,
        source: adAccount.source,
      }
    );
  }

  async recordAdAccountSourceUpdated(
    actor: AuditActor,
    adAccount: Pick<AdAccount, "id" | "clientId" | "name">,
    previous: {
      source: AdAccount["source"];
      metaAdAccountId: string | null;
    }
  ): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.AD_ACCOUNT_SOURCE_UPDATED,
      AUDIT_TARGET_TYPES.AD_ACCOUNT,
      adAccount.id,
      {
        clientId: adAccount.clientId,
        name: adAccount.name,
        previousSource: previous.source,
        previousMetaAdAccountId: previous.metaAdAccountId,
      }
    );
  }

  async recordMetaConnectionCreated(
    actor: AuditActor,
    connection: Pick<MetaConnection, "id" | "name">
  ): Promise<void> {
    await this.append(actor, AUDIT_ACTIONS.META_CONNECTION_CREATED, AUDIT_TARGET_TYPES.META_CONNECTION, connection.id, {
      name: connection.name,
    });
  }

  async recordMetaConnectionUpdated(
    actor: AuditActor,
    connection: Pick<MetaConnection, "id" | "name">,
    previousName: string
  ): Promise<void> {
    await this.append(actor, AUDIT_ACTIONS.META_CONNECTION_UPDATED, AUDIT_TARGET_TYPES.META_CONNECTION, connection.id, {
      name: connection.name,
      previousName,
    });
  }

  async recordMetaConnectionDisconnected(
    actor: AuditActor,
    connection: Pick<MetaConnection, "id" | "name">
  ): Promise<void> {
    await this.append(actor, AUDIT_ACTIONS.META_CONNECTION_DISCONNECTED, AUDIT_TARGET_TYPES.META_CONNECTION, connection.id, {
      name: connection.name,
    });
  }

  /**
   * Records a Meta Connection reconnect.
   *
   * The counterpart to `recordMetaConnectionDisconnected`, and deliberately a
   * separate action rather than an `updated`: an operator reconnecting a
   * connection they previously tore down is a distinct decision that has to be
   * visible in the trail afterwards.
   *
   * Records only the transition. No credential, VNC password, grant, cookie or
   * session material is involved — none has a parameter through which it could
   * be passed.
   */
  async recordMetaConnectionReconnected(
    actor: AuditActor,
    connection: Pick<MetaConnection, "id" | "name">
  ): Promise<void> {
    await this.append(actor, AUDIT_ACTIONS.META_CONNECTION_RECONNECTED, AUDIT_TARGET_TYPES.META_CONNECTION, connection.id, {
      name: connection.name,
    });
  }

/**
   * Records a successful Meta Connection verification.
   *
   * Deliberately records only non-sensitive facts — that it happened, which
   * connection, and when. No cookies, tokens, session material or handoff
   * contents are passed in, and there is no parameter through which they could
   * be: the caller supplies a connection and a timestamp.
   */
  async recordMetaConnectionVerified(
    actor: AuditActor,
    connection: Pick<MetaConnection, "id" | "name">,
    verifiedAt: Date
  ): Promise<void> {
    await this.append(actor, AUDIT_ACTIONS.META_CONNECTION_VERIFIED, AUDIT_TARGET_TYPES.META_CONNECTION, connection.id, {
      name: connection.name,
      verifiedAt: verifiedAt.toISOString(),
    });
  }

  async recordMetaConnectionAdAccountChanged(
    actor: AuditActor,
    connectionId: string,
    adAccountId: string,
    linked: boolean
  ): Promise<void> {
    await this.append(
      actor,
      linked ? AUDIT_ACTIONS.META_CONNECTION_AD_ACCOUNT_LINKED : AUDIT_ACTIONS.META_CONNECTION_AD_ACCOUNT_UNLINKED,
      AUDIT_TARGET_TYPES.META_CONNECTION,
      connectionId,
      { adAccountId }
    );
  }

  /**
   * Records a Campaign Reporting Start.
   *
   * Two explicit actions rather than one `updated`, because Start and Stop are
   * opposite operational intents that an operator must be able to distinguish
   * after the fact — the same reason verification is not folded into `updated`.
   *
   * Carries only the connection's identity and name. No browser credential,
   * session material, cookie or token has any parameter through which it could
   * be passed, because this records an intent flag, not a session event.
   */
  async recordMetaConnectionReportingStarted(
    actor: AuditActor,
    connection: Pick<MetaConnection, "id" | "name">
  ): Promise<void> {
    await this.append(actor, AUDIT_ACTIONS.META_CONNECTION_REPORTING_STARTED, AUDIT_TARGET_TYPES.META_CONNECTION, connection.id, {
      name: connection.name,
    });
  }

  /** Records a Campaign Reporting Stop. Counterpart to the record above. */
  async recordMetaConnectionReportingStopped(
    actor: AuditActor,
    connection: Pick<MetaConnection, "id" | "name">
  ): Promise<void> {
    await this.append(actor, AUDIT_ACTIONS.META_CONNECTION_REPORTING_STOPPED, AUDIT_TARGET_TYPES.META_CONNECTION, connection.id, {
      name: connection.name,
    });
  }

  async recordAdAccountStatusUpdated(
    actor: AuditActor,
    adAccount: Pick<AdAccount, "id" | "clientId" | "name">,
    previousStatus: AdAccount["status"]
  ): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.AD_ACCOUNT_STATUS_UPDATED,
      AUDIT_TARGET_TYPES.AD_ACCOUNT,
      adAccount.id,
      {
        clientId: adAccount.clientId,
        name: adAccount.name,
        previousStatus,
      }
    );
  }

  async recordCampaignAssigned(
    actor: AuditActor,
    assignment: Pick<CampaignAssignment, "campaignId" | "clientId">
  ): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.CAMPAIGN_ASSIGNED,
      AUDIT_TARGET_TYPES.CAMPAIGN,
      assignment.campaignId,
      {
        clientId: assignment.clientId,
      }
    );
  }

  async recordCampaignAssignmentChanged(
    actor: AuditActor,
    previous: Pick<CampaignAssignment, "campaignId" | "clientId">,
    next: Pick<CampaignAssignment, "clientId">
  ): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.CAMPAIGN_ASSIGNMENT_CHANGED,
      AUDIT_TARGET_TYPES.CAMPAIGN,
      previous.campaignId,
      {
        previousClientId: previous.clientId,
        clientId: next.clientId,
      }
    );
  }

  async recordCampaignAssignmentDeactivated(
    actor: AuditActor,
    assignment: Pick<CampaignAssignment, "campaignId" | "clientId">
  ): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.CAMPAIGN_ASSIGNMENT_DEACTIVATED,
      AUDIT_TARGET_TYPES.CAMPAIGN,
      assignment.campaignId,
      {
        clientId: assignment.clientId,
      }
    );
  }

  async recordDataExport(
    actor: AuditActor,
    clientId: string,
    metadata: {
      rangeDays: number;
      rowCount: number;
    }
  ): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.DATA_EXPORT_CREATED,
      AUDIT_TARGET_TYPES.CLIENT,
      clientId,
      {
        rangeDays: metadata.rangeDays,
        rowCount: metadata.rowCount,
      }
    );
  }

  async recordUserCreated(
    actor: AuditActor,
    user: Pick<User, "id" | "role" | "clientId">
  ): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.USER_CREATED,
      AUDIT_TARGET_TYPES.USER,
      user.id,
      {
        role: user.role,
        clientId: user.clientId,
      }
    );
  }

  async recordUserUpdated(
    actor: AuditActor,
    user: Pick<User, "id" | "role" | "clientId">,
    changes: Record<string, unknown>
  ): Promise<void> {
    await this.append(
      actor,
      AUDIT_ACTIONS.USER_UPDATED,
      AUDIT_TARGET_TYPES.USER,
      user.id,
      {
        role: user.role,
        clientId: user.clientId,
        changes,
      }
    );
  }

  async recordUserStatusChanged(
    actor: AuditActor,
    user: Pick<User, "id" | "role" | "clientId">,
    isActive: boolean
  ): Promise<void> {
    await this.append(
      actor,
      isActive ? AUDIT_ACTIONS.USER_ACTIVATED : AUDIT_ACTIONS.USER_DEACTIVATED,
      AUDIT_TARGET_TYPES.USER,
      user.id,
      {
        role: user.role,
        clientId: user.clientId,
        isActive,
      }
    );
  }
}

/**
 * Provider-neutral wiring: builds the audit service from the storage
 * provider seam, so it works under both SQLite and Supabase. Prefer this
 * in new code; `repositoryAuditService` remains for existing call sites and
 * tests that pass an explicit SQLite handle.
 */
export function getAuditService(
  db?: ReturnType<typeof getDatabase>
): AuditService {
  return new AuditService(getRepositories(db).auditLogRepository);
}

/**
 * Explicit-handle wiring, kept for injected/test SQLite handles.
 * Prefer `getAuditService()` for provider-neutral call sites.
 */
export function repositoryAuditService(db: ReturnType<typeof getDatabase>): AuditService {
  return new AuditService(getRepositories(db).auditLogRepository);
}