import type { AdAccount, MetaConnectionRepository } from "@repo/shared";
import { InvalidProfileIdError } from "./collector-profile.js";
import type { CollectorProvider } from "./collector-provider.js";
import type { BrowserSessionManager } from "./browser-session-manager.js";
import type { RawCampaignMetrics } from "./raw-campaign-metrics.js";
import {
  createBrowserControlCollectClient,
  type BrowserControlCollectClient,
} from "./browser-control-collect-client.js";
import { collectAdAccountOnContext } from "./ad-account-collection.js";
import { getCollectorConfig } from "./config.js";

/**
 * Where a collection's browser comes from.
 *
 * Deliberately tiny and deliberately NOT expressed in Browser Control terms, so
 * `CollectorProvider` and `CollectorOrchestrator` never learn that a browser
 * service exists. Two implementations exist today:
 *
 *   - the Browser Control client (production): borrows the human's already
 *     authenticated persistent browser over CDP;
 *   - the legacy Collector-owned profile, used only when no client is configured.
 *
 * The caller of this interface — `PlaywrightCollector` — does not care which.
 */
export interface CollectorBrowserSource {
  /**
   * Borrow a browser context for this Meta connection, and hand back the exact
   * teardown for what was borrowed.
   *
   * `release()` must detach without ending the browser. Implementations are
   * required to be idempotent, because the caller releases in a `finally` and a
   * failure path may also release.
   */
  borrow(metaConnectionId: string): Promise<BorrowedBrowserContext>;
}

export interface BorrowedBrowserContext {
  readonly context: import("playwright").BrowserContext;
  release(): Promise<void>;
}

export interface PlaywrightCollectorDeps {
  /** Legacy Collector-owned profiles. Used only when `allowLegacyBrowser` is set. */
  sessionManager: BrowserSessionManager;
  /**
   * Browser Control. When present this is the ONLY browser the Collector uses:
   * no second Chromium is launched and no second Meta login is ever needed.
   */
  browserSource?: CollectorBrowserSource;
  /**
   * Opt in to the legacy Collector-owned browser profile.
   *
   * Defaults to FALSE, so the safe answer is also the default one: a Collector
   * with no browser source throws rather than quietly launching a second browser
   * that nobody signed in to. The legacy path needs its own Meta login per
   * connection, which is exactly the model this project moved away from, so it
   * must be requested deliberately — never inferred from missing configuration.
   *
   * Only development and the tests that exist to exercise that path set this.
   * See {@link resolveCollectorBrowserSource} for where the decision is made.
   */
  allowLegacyBrowser?: boolean;
  /** Injectable clock seam for tests; unused in production. */
  now?: () => number;
}

/**
 * Thrown when a collection is attempted with no way to reach an authenticated
 * browser.
 *
 * A configuration fault, not a Meta fault, and deliberately loud. The alternative
 * — falling back to a Collector-owned profile — would produce a *successful*
 * `CollectorJob` for an account whose browser has never been signed in, or worse,
 * launch a second Chromium and a second Meta session. Failing here reaches the
 * orchestrator's existing catch and is recorded as a failed `CollectorJob` with a
 * message naming the cause.
 */
export class BrowserControlRequiredError extends Error {
  constructor(detail: string) {
    super(
      `This Meta connection is served by Browser Control, which is not configured for this Collector run: ${detail}. ` +
        "Refusing to fall back to a Collector-owned browser, because that would need a separate Meta login " +
        "and would not be the browser an operator verified."
    );
    this.name = "BrowserControlRequiredError";
  }
}

/**
 * Thrown when one Meta connection already has a collection in flight.
 *
 * Distinct from every other collection failure on purpose: the account is not
 * broken, the browser is not broken, and the export did not fail — there is
 * simply already a collection using this one authenticated browser. Recording it
 * as a failed `CollectorJob` is honest (this job did not collect anything) while
 * the message tells an operator or a scheduler that a retry is pointless for a
 * moment and harmless afterwards.
 */
export class CollectionAlreadyInProgressError extends Error {
  readonly metaConnectionId: string;

  constructor(metaConnectionId: string) {
    super(
      `A collection is already running for Meta connection ${metaConnectionId}. ` +
        "One authenticated browser cannot serve two collections at once."
    );
    this.name = "CollectionAlreadyInProgressError";
    this.metaConnectionId = metaConnectionId;
  }
}

/**
 * Collects from Meta through a browser it BORROWS.
 *
 * NO AUTOMATED LOGIN, EVER. Signing in is a human action performed once through
 * the dashboard's Meta Connections UI; this stage only ever reads a session that
 * is already signed in. It does not import, capture, replay or persist any
 * session state, and there is no code path here that could.
 *
 * THE PRODUCTION PATH
 *
 * With a `browserSource` configured, the Collector no longer launches a browser of
 * its own. It asks Browser Control — which owns the single persistent,
 * human-signed-in browser for that Meta connection — for a way to reach it, and
 * then does all of the Meta work itself:
 *
 *     MetaConnection -> profileId -> POST /attach -> connectOverCDP
 *                    -> contexts()[0] (borrowed) -> one owned page
 *                    -> Quick Export -> rows -> detach
 *
 * `MetricsParser`, CSV parsing, campaign discovery, `CollectorJob` and
 * `InsightSnapshot` all stay where they are: in this process, downstream of here.
 * The browser service performs no Meta scraping whatsoever.
 *
 * The legacy Collector-owned profile remains as a fallback for a Collector run
 * with no Browser Control configured, and is not used in production.
 */
export class PlaywrightCollector implements CollectorProvider {
  /**
   * Meta connections with a collection currently in flight.
   *
   * The guard spans the WHOLE lifecycle — borrow, collect, detach — rather than
   * any single await, because the scarce resource is the one authenticated
   * browser: two collections driving pages inside the same persistent context
   * would interleave their CSV exports and could read each other's downloads.
   *
   * Keyed by `metaConnectionId`, so unrelated connections run fully in parallel;
   * this is deliberately not a global lock. An in-process `Set` is the right size
   * for this because the Collector is a one-shot batch process: it cannot have two
   * concurrent collections in different processes anyway, and the scheduler
   * already collects sequentially per ad account.
   */
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: PlaywrightCollectorDeps) {}

  /**
   * Collect one AdAccount.
   *
   * THE CONNECTION IS THE UNIT OF IDENTITY. `adAccount.metaConnectionId` is read
   * from the database row and is the only thing that selects a browser: the
   * numeric `metaAdAccountId` builds the URL and never influences which browser
   * is used, and no profile path or endpoint is ever accepted from a caller. Two
   * accounts on the same connection share one browser by design; two connections
   * never can.
   *
   * An ad account with no Meta connection cannot be collected. This throws
   * rather than falling back to a shared profile: that fallback is exactly the
   * cross-connection leak this stage exists to prevent, and an explicit failure
   * surfaces in `CollectorJob.status`.
   */
  async collect(
    adAccount: AdAccount,
    options: { signal?: AbortSignal } = {}
  ): Promise<RawCampaignMetrics[]> {
    console.log("[Collector] starting...");

    if (!adAccount.metaConnectionId) {
      throw new Error(
        `AdAccount ${adAccount.id} is not linked to a Meta connection — the Collector cannot choose an isolated browser profile for it. Link it in the Admin panel first.`
      );
    }

    if (!adAccount.metaAdAccountId) {
      throw new Error(
        `AdAccount ${adAccount.id} has no metaAdAccountId set — cannot build a Meta Ads Manager URL. Set it via AdAccountRepository.updateSource() first.`
      );
    }

    // Claim the connection BEFORE borrowing anything, so two collections cannot
    // both pass the check and then race for the same browser.
    const metaConnectionId = adAccount.metaConnectionId;
    if (this.inFlight.has(metaConnectionId)) {
      throw new CollectionAlreadyInProgressError(metaConnectionId);
    }
    this.inFlight.add(metaConnectionId);

    let borrowed: BorrowedBrowserContext | undefined;
    try {
      borrowed = await this.borrowBrowser(metaConnectionId);
      return await this.collectOnContext(borrowed.context, adAccount, options.signal);
    } finally {
      // Detach first, then release the claim — in that order, so the connection is
      // never handed to the next collection while this one's client is still
      // attached. Both steps are in `finally`, so a failed borrow, a failed
      // export, an abort and a failed detach all release the claim.
      if (borrowed) {
        try {
          await borrowed.release();
        } catch (error) {
          // A detach failure must not fail a collection that already succeeded, and
          // must not leave the connection locked: the claim is released below
          // regardless. Logged with no endpoint, because it is a capability.
          console.error(
            `[Collector] could not detach the browser client for connection ${metaConnectionId}:`,
            error instanceof Error ? error.message : "unknown error"
          );
        }
      }
      this.inFlight.delete(metaConnectionId);
    }
  }

  /** Connections with a collection in flight right now. Read-only, for tests/diagnostics. */
  get activeConnectionIds(): readonly string[] {
    return [...this.inFlight];
  }

  /**
   * Borrow a context: from Browser Control in production, from the legacy
   * Collector-owned profile when no client is configured.
   */
  private async borrowBrowser(
    metaConnectionId: string
  ): Promise<BorrowedBrowserContext> {
    const source = this.deps.browserSource;
    if (source) return source.borrow(metaConnectionId);

    // No source. The ONLY way past this is an explicit opt-in, never a silent
    // fallback: a missing Browser Control configuration is a deployment fault, and
    // responding to it by launching a second browser would hide that fault behind
    // a collection that either fails confusingly or, worse, reports success
    // against an account nobody signed in.
    if (!this.deps.allowLegacyBrowser) {
      throw new BrowserControlRequiredError(
        "no Browser Control browser source was provided to the Collector"
      );
    }

    console.warn(
      "[Collector] using the LEGACY Collector-owned browser profile. This is not the production path: " +
        "it launches a separate browser and requires a separate Meta login per connection."
    );
    const context = await this.getLegacyCollectorContext(metaConnectionId);
    return {
      context,
      // The Collector owns this browser outright, so there is nothing to detach.
      release: async () => undefined,
    };
  }

  /**
   * The one Collector-owned page, on whichever context was borrowed, then
   * detached. Unchanged in behaviour: open a page, load the account report,
   * confirm the session is authenticated, export the CSV, close the page — and
   * close ONLY that page, in the operation's own `finally`.
   */
  private async collectOnContext(
    context: import("playwright").BrowserContext,
    adAccount: AdAccount,
    signal?: AbortSignal
  ): Promise<RawCampaignMetrics[]> {
    const config = getCollectorConfig();
    // The page-level operation is context-driven and knows nothing about where the
    // context came from, so it stays exactly one shared implementation.
    return collectAdAccountOnContext(
      context,
      {
        id: adAccount.id,
        metaAdAccountId: adAccount.metaAdAccountId as string,
        metaConnectionId: adAccount.metaConnectionId as string,
      },
      {
        buildReportUrl: config.adAccountReportUrl,
        navigationTimeoutMs: config.navigationTimeoutMs,
        ...(signal ? { signal } : {}),
      }
    );
  }

  /**
   * The LEGACY Collector-owned persistent profile.
   *
   * Retained only for a Collector run with no Browser Control configured. Split
   * out so the identity→profile decision stays one auditable place, and so the
   * production path above cannot reach it. The guard is repeated rather than
   * assumed because the caller type permits `null`: TypeScript narrows a property
   * read as stable, but an earlier `await` means `adAccount` could in principle
   * have been mutated in between, and a null reaching here would resolve an
   * undefined profile directory.
   */
  private async getLegacyCollectorContext(
    metaConnectionId: string | null | undefined
  ): Promise<import("playwright").BrowserContext> {
    if (!metaConnectionId) {
      throw new Error(
        `AdAccount lost its Meta connection link before the browser could be opened.`
      );
    }

    try {
      return await this.deps.sessionManager.getCollectorContext(metaConnectionId);
    } catch (error) {
      if (error instanceof InvalidProfileIdError) {
        throw new Error(
          `AdAccount references an unusable Meta connection identifier.`,
          { cause: error }
        );
      }
      throw error;
    }
  }
}

/**
 * Adapts the Browser Control client to {@link CollectorBrowserSource}.
 *
 * A one-method adapter rather than making `PlaywrightCollector` know about grants,
 * endpoints and DevTools: the Collector sees "borrow a context for this Meta
 * connection", and the mapping `MetaConnection.id -> profileId -> /attach` stays
 * entirely inside the client.
 */
export function browserControlSource(
  client: BrowserControlCollectClient
): CollectorBrowserSource {
  return {
    async borrow(metaConnectionId: string): Promise<BorrowedBrowserContext> {
      const session = await client.attach(metaConnectionId);
      return {
        context: session.context,
        release: () => session.release(),
      };
    },
  };
}

export interface ResolvedCollectorBrowser {
  /** Present whenever Browser Control is usable. Absent only off-production. */
  readonly browserSource?: CollectorBrowserSource;
  /**
   * Whether the legacy Collector-owned profile may be used at all.
   *
   * True ONLY off-production and only when Browser Control is not configured. It
   * is never true in production, so no downstream caller can opt into it by
   * accident.
   */
  readonly allowLegacyBrowser: boolean;
}

/**
 * THE ONE PLACE the Collector decides which browser to use.
 *
 * Lives here, and not in the entrypoint, so the policy is unit-testable without
 * booting the process, and so there is exactly one implementation of it.
 *
 * The rule, in one sentence: **production must use Browser Control, and a missing
 * or invalid Browser Control configuration is a start-up failure rather than a
 * reason to launch a second browser.**
 *
 * Why that matters concretely. The legacy profile is a *different* browser with a
 * *different* Meta login. Silently switching to it would mean a scheduled run
 * either fails deep inside Meta with an authentication error that names none of
 * the real cause, or — if someone happened to have signed that profile in once —
 * collects from a browser no operator ever verified through the Meta Connections
 * UI. Neither is acceptable in production, so production fails closed.
 *
 * Off-production the legacy path stays available, because a developer working on
 * the Collector without a browser-control service still needs to run something,
 * and because tests exist specifically to exercise that code. It is never
 * automatic: it requires BOTH a non-production environment AND absent Browser
 * Control configuration.
 *
 * `NODE_ENV` is the existing, already-used distinction in this codebase (see
 * `apps/dashboard/lib/auth/config.ts` and `deploy/systemd/meta-collector.service`,
 * which sets `NODE_ENV=production`). No new configuration system is introduced.
 */
export function resolveCollectorBrowserSource(deps: {
  metaConnectionRepository: MetaConnectionRepository;
  fetch: typeof fetch;
  env?: Record<string, string | undefined>;
}): ResolvedCollectorBrowser {
  const env = deps.env ?? process.env;
  const isProduction = env.NODE_ENV === "production";

  try {
    const client = createBrowserControlCollectClient(
      {
        metaConnectionRepository: deps.metaConnectionRepository,
        fetch: deps.fetch,
      },
      env
    );
    return { browserSource: browserControlSource(client), allowLegacyBrowser: false };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);

    // Fail closed. The caller cannot observe "no source" here, so it can never
    // reach the legacy branch by omission.
    if (isProduction) {
      throw new BrowserControlRequiredError(detail);
    }

    // Off-production: usable, but only if the legacy path was allowed. The
    // warning names the real cause so the fallback is never silent.
    console.warn(
      `[Collector] Browser Control is not configured (${detail}). ` +
        "Falling back to the legacy Collector-owned browser profile — development only."
    );
    return { browserSource: undefined, allowLegacyBrowser: true };
  }
}
