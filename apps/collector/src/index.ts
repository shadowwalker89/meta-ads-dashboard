import type { CollectorJobRepository } from "@repo/shared";
import { PackageEnforcement } from "@repo/database";
import { openCollectorStorage } from "./database.js";
import { BrowserSessionManager } from "./browser-session-manager.js";
import {
  PlaywrightCollector,
  resolveCollectorBrowserSource,
} from "./playwright-collector.js";
import { MetricsParser } from "./metrics-parser.js";
import { CollectorOrchestrator } from "./collector-orchestrator.js";
import { CollectionScheduler } from "./collection-scheduler.js";

const STALE_RUNNING_JOB_THRESHOLD_MS = 15 * 60 * 1000;
const INTERRUPTED_JOB_ERROR_MESSAGE =
  "interrupted: the collector process ended before this job was completed";

async function reconcileInterruptedJobs(
  repository: CollectorJobRepository
): Promise<void> {
  try {
    const count = await repository.failStaleRunning(
      new Date(Date.now() - STALE_RUNNING_JOB_THRESHOLD_MS),
      INTERRUPTED_JOB_ERROR_MESSAGE
    );
    console.log(`[Collector] reconciled ${count} interrupted job(s)`);
  } catch (error) {
    console.warn(
      "[Collector] interrupted-job reconciliation failed; continuing with the scheduler:",
      error instanceof Error ? error.message : String(error)
    );
  }
}

async function main() {
  const storage = await openCollectorStorage();
  const { repositories: repos } = storage;

  // Every dependency is constructed here, once, and passed down
  // explicitly. Nothing is a module-level singleton — swapping
  // PlaywrightCollector for a future MetaApiCollector means changing
  // exactly these few lines, nothing else in the codebase.
  const sessionManager = new BrowserSessionManager();

  // THE PRODUCTION BROWSER PATH.
  //
  // Resolved in one place (resolveCollectorBrowserSource) rather than here, so the
  // policy is unit-tested and cannot drift. In production Browser Control is
  // REQUIRED: missing or invalid configuration throws at start-up rather than
  // falling back to a Collector-owned browser, because that fallback is a
  // different browser with a different Meta login — it would either fail deep
  // inside Meta with a misleading error, or collect from a browser no operator
  // verified. Off-production the legacy profile stays available for development
  // and for the tests that cover it.
  const { browserSource, allowLegacyBrowser } = resolveCollectorBrowserSource({
    metaConnectionRepository: repos.metaConnectionRepository,
    fetch: (input, init) => fetch(input, init),
  });

  const collectorProvider = new PlaywrightCollector({
    sessionManager,
    ...(browserSource ? { browserSource } : {}),
    allowLegacyBrowser,
  });
  const metricsParser = new MetricsParser();

  const packageEnforcement = new PackageEnforcement(
    repos.clientRepository,
    repos.packageRepository,
    repos.adAccountRepository,
    repos.campaignRepository
  );

  const orchestrator = new CollectorOrchestrator({
    clientRepository: repos.clientRepository,
    adAccountRepository: repos.adAccountRepository,
    campaignRepository: repos.campaignRepository,
    collectorJobRepository: repos.collectorJobRepository,
    insightSnapshotRepository: repos.insightSnapshotRepository,
    collectorProvider,
    metricsParser,
    packageEnforcement,
  });

  // The scheduler decides which ad accounts are ELIGIBLE (linked to a Meta
  // connection whose Campaign Reporting is Running) and then which of those are
  // due (per the client's package collectionFrequency + latest CollectorJob),
  // invoking the orchestrator for exactly those. Ineligibility is a silent skip,
  // never a failed job. It is a plain callable service, so an external
  // cron/Task Scheduler/GH Action can invoke the same path later without any
  // change here.
  const scheduler = new CollectionScheduler({
    clientRepository: repos.clientRepository,
    adAccountRepository: repos.adAccountRepository,
    packageRepository: repos.packageRepository,
    collectorJobRepository: repos.collectorJobRepository,
    // Read-only here: the scheduler consults each connection's reporting
    // intent and never writes to a MetaConnection.
    metaConnectionRepository: repos.metaConnectionRepository,
    orchestrator,
  });

  try {
    await reconcileInterruptedJobs(repos.collectorJobRepository);

    // runDueCollections logs its own actionable skips and the per-reason
    // summary, so an external trigger needs no second summary line here.
    await scheduler.runDueCollections();
  } finally {
    await sessionManager.shutdown();
    await storage.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
