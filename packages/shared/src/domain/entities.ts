// Pure domain types — no storage-specific concerns, no ORM decorators,
// no SQL. Mirrors docs/domain-model.md.

import type { DashboardKpiKey } from "./kpi-catalog";
import type { PackagePricingDefaults } from "./pricing";

export type UserRole = "super_admin" | "admin" | "client";

export interface User {
  id: string;
  role: UserRole;
  fullName: string;
  email: string;
  authId?: string | null;
  clientId: string | null;
  isActive?: boolean;
  createdAt: Date;
}

export interface Client {
  id: string;
  name: string;
  businessType: string;
  contactEmail: string;
  packageId: string;
  /**
   * When the client was assigned to its current package. Set at client
   * creation and refreshed whenever packageId changes (reassignment).
   * Backfilled to created_at for legacy rows. This timestamp is the
   * lifecycle anchor for future package changes and package
   * pricing-default propagation.
   */
  packageAssignedAt: Date;
  isActive: boolean;
  createdAt: Date;
}

/**
 * Feature entitlements a package grants. Boolean per feature; the client
 * dashboard renders only what the package allows. These are stored as
 * package data (rows), never hard-coded tier logic.
 */
export interface PackageFeatures {
  charts: boolean;
  dataExport: boolean;
  advancedReporting: boolean;
}

export interface Package {
  id: string;
  name: string;
  description: string;
  /**
   * Stable machine key for the tier (e.g. "bronze", "silver", "gold").
   * Nullable only for backward compatibility with rows created before
   * the column existed; the seed and repository always write a
   * non-empty code. Unique when present.
   */
  code: string | null;
  /**
   * Collections per day the package entitles. Package-authoritative
   * (Bronze/Silver/Gold values are seed data, not code).
   */
  collectionFrequency: number;
  /** Max connected ad accounts; null = unlimited. Package-authoritative. */
  maxAdAccounts: number | null;
  /** Max tracked campaigns; null = unlimited. Package-authoritative. */
  maxCampaigns: number | null;
  /** Report-history retention in days; null = keep indefinitely. */
  retentionDays: number | null;
  /**
   * Default KPI set for a client with no explicit preference. Per-client
   * DashboardPreference still wins when present.
   */
  defaultVisibleKpis: DashboardKpiKey[];
  features: PackageFeatures;
  /**
   * Default pricing per pricable metric — the starting point that feeds
   * the client-scoped PricingRule foundation. Never the runtime truth.
   */
  pricingDefaults: PackagePricingDefaults;
  metricThresholds: Record<string, unknown>;
  createdAt: Date;
}

export interface AdminAssignment {
  id: string;
  adminUserId: string;
  clientId: string;
  assignedAt: Date;
}

export interface CampaignAssignment {
  id: string;
  campaignId: string;
  clientId: string;
  assignedAt: Date;
  assignedBy: string; // userId who created the assignment
  isActive: boolean;
}

export type AdAccountStatus = "connected" | "pending" | "error";
export type CollectorSource = "playwright" | "meta_api";

export type MetaConnectionStatus = "unverified" | "disconnected";
export type MetaConnectionProvisioningState =
  | "draft"
  | "provisioning"
  | "awaiting_human_login"
  | "verifying"
  | "connected"
  | "failed";

/**
 * Browser Intent — what a human operator has asked of the real browser attached
 * to this connection.
 *
 * This is INTENT, not state. `operator_opened` does NOT assert that a browser
 * process is running, that a window exists, or that anyone completed a login. It
 * records that the operator asked, which is the only thing this column can know.
 * Whether anything is actually running is a separate question answered from the
 * process, never from this field.
 *
 * The three values are deliberately distinct rather than a boolean:
 *
 *   never_opened     nobody has ever recorded a browser action. Asserts nothing
 *                    about a real browser, so a connection that genuinely has one
 *                    running still reads conservatively.
 *   operator_opened  the operator last asked for the browser to be open.
 *   operator_stopped the operator last asked for the browser to be stopped —
 *                    an explicit negative instruction.
 *
 * `never_opened` and `operator_stopped` must not be collapsed: "never asked" is
 * not the same claim as "explicitly told to stop", and merging them would erase
 * the fact that an operator once intervened. It is also what lets a failed
 * Open attempt restore a pre-existing `operator_stopped` honestly instead of
 * degrading it to "never asked".
 *
 * Independent of `status`, `provisioningState` and `campaignReportingEnabled`.
 * It answers a third question entirely: not "is this connected", not "is this
 * verified", not "should this collect" — but "what did a human want of the
 * browser".
 */
export type MetaConnectionBrowserIntent =
  | "never_opened"
  | "operator_opened"
  | "operator_stopped";

export interface MetaConnection {
  id: string;
  name: string;
  identityLabel: string | null;
  /**
   * Lifecycle only: is this connection active or torn down? This is NOT a
   * verification signal and NOT an operational switch. `unverified` is the
   * ordinary initial value for every connection, so it says nothing about
   * whether anyone has signed in.
   */
  status: MetaConnectionStatus;
  provisioningState: MetaConnectionProvisioningState;
  /**
   * Campaign Reporting: the operator's explicit Start/Stop intent for
   * automated campaign collection on this connection.
   *
   * This is INTENT, NOT CAPABILITY, and it is deliberately independent of
   * every other field on this entity. It does NOT mean connected, verified,
   * healthy, currently collecting, or that a browser session exists. A
   * connection can legitimately be `true` while disconnected or unverified —
   * the intent is remembered and collection is separately prevented by
   * whatever prerequisites are unmet.
   *
   * Actual collection eligibility is the conjunction of this flag with the
   * connection/account prerequisites AND the schedule being due. Those are
   * three separate questions and are never collapsed into this one field.
   *
   * Fail-closed: false means Stopped. Only `updateCampaignReporting` may
   * write it — verification and (dis)connection must never change it.
   */
  campaignReportingEnabled: boolean;
  /**
   * Browser Intent: what the operator asked of this connection's real browser.
   *
   * Unwired at this gate — stored, mapped and tested, but read by nothing. See
   * `MetaConnectionBrowserIntent` for why it is three values and why it records
   * intent rather than observed state.
   *
   * Fail-closed: a row that has never been touched reads `never_opened`, which
   * asserts nothing about a real browser. Only the browser-intent repository
   * methods may write it.
   */
  browserIntent: MetaConnectionBrowserIntent;
  /**
   * Monotonic counter incremented in the SAME statement as every browser-intent
   * transition, so intent and generation can never be observed disagreeing.
   *
   * Its purpose is ABA fencing: a writer that observed generation N must not be
   * able to apply after the row has moved to N+1, so a slow, late-arriving result
   * from an Open attempt cannot overwrite a newer Stop or Open. Always a
   * nonnegative safe integer.
   */
  browserGeneration: number;
  createdByUserId: string | null;
  profileId: string;
  lastVerifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AdAccount {
  id: string;
  clientId: string;
  name: string;
  status: AdAccountStatus;
  source: CollectorSource;
  metaAdAccountId: string | null;
  metaConnectionId: string | null;
  createdAt: Date;
}

export interface Campaign {
  id: string;
  adAccountId: string;
  name: string;
  objective: string;
  status: string;
  scrapedLabel: string | null;
  metaCampaignId: string | null;
  createdAt: Date;
}

export interface InsightSnapshot {
  id: string;
  campaignId: string;
  capturedAt: Date;
  /**
   * The reporting window Meta supplied for this snapshot's cumulative
   * values, as calendar dates (UTC midnight). Null when the export did
   * not provide bounds — never inferred from `capturedAt`, and
   * `capturedAt` is never a substitute for either boundary.
   */
  reportingFrom: Date | null;
  reportingTo: Date | null;
  impressions: number;
  clicks: number;
  /**
   * Meta reports "Clicks (all)" (any click on the ad) and "Link clicks"
   * (only clicks that navigate somewhere) as two distinct, both-meaningful
   * metrics -- not one superseding the other. `clicks` maps to "Link
   * clicks"; `linkClicks` also maps to "Link clicks"; `clicksAll` maps to
   * "Clicks (all)". `clicks` and `linkClicks` share the same Meta column
   * by design: the dashboard KPI named "کلیک" represents link clicks, and
   * `clicksAll` is exposed separately. Confirmed 2026-08-15.
   */
  linkClicks: number;
  spend: number;
  ctr: number;
  cpc: number;
  cpm: number;
  reach: number;
  /**
   * Extended Meta Ads metric set (added 2026-08-14). Stored in their own
   * columns with a DEFAULT of 0, so snapshots created before these fields
   * existed read back as 0 — never undefined. `clicksAll` maps to Meta's
   * "Clicks (all)" column.
   */
  frequency: number;
  clicksAll: number;
  uniqueClicks: number;
  uniqueCtr: number;
  landingPageViews: number;
  outboundClicks: number;
  outboundCtr: number;
  leads: number;
  messagesStarted: number;
  messagesContacts: number;
  results: number;
  costPerResult: number;
  postReactions: number;
  postComments: number;
  rawPayload: Record<string, unknown> | null;
}

export interface DashboardPreference {
  id: string;
  userId: string | null;
  clientId: string | null;
  visibleMetrics: DashboardKpiKey[];
  theme: "light" | "dark" | "system";
  updatedAt: Date;
}

export interface AuditLog {
  id: string;
  actorUserId: string;
  action: string;
  targetEntityType: string;
  targetEntityId: string;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
}

export type CollectorJobStatus = "running" | "success" | "failed";

export interface CollectorJob {
  id: string;
  adAccountId: string;
  source: CollectorSource;
  status: CollectorJobStatus;
  startedAt: Date;
  finishedAt: Date | null;
  errorMessage: string | null;
}
