/**
 * Bounded in-memory replay store for single-use grant nonces.
 *
 * A nonce is only meaningful against a *sequence* of grants, so the component
 * that consumes grants owns the store — the pure codec in `grant.ts` cannot do
 * it, and neither can the Dashboard (it mints, it does not accept).
 *
 * Sizing the store to the architecture is the whole design decision here.
 * Browser Control is a SINGLE process: one runtime, one set of human browser
 * sessions, no replication. An in-memory set is therefore exactly as strong as
 * a shared store would be — there is no second node whose memory could diverge.
 * Introducing Redis to protect a loopback-only control endpoint that a human
 * administrator calls a handful of times a day would be the textbook definition
 * of overengineering, and would add an operational dependency the project does
 * not otherwise have.
 *
 * Two properties make a bounded in-memory set safe to use for replay defence:
 *
 *   - CAPACITY. Entries are evicted oldest-first once the ceiling is reached, so
 *     a flood of nonces cannot grow the heap without bound. This is the one
 *     real weakening versus an unbounded set: evicting a still-unexpired nonce
 *     could in principle let that specific grant be presented twice. With a
 *     ceiling far above the request rate and entries only swept after
 *     `ttlMs`, that is not reachable in practice, and bounding memory is the
 *     requirement that actually matters for a long-lived process.
 *   - TTL. Entries older than the grant's own lifetime are useless for replay
 *     detection and are swept, so the set tracks live grants rather than all
 *     grants ever issued. `ttlMs` is therefore set to slightly MORE than the
 *     grant lifetime, never less.
 */

/** ~10 minutes at 100 nonces/second; far above any realistic admin rate. */
const DEFAULT_MAX_ENTRIES = 5_000;

/** Default entry lifetime. Must exceed the grant's `exp` horizon. */
const DEFAULT_TTL_MS = 5 * 60_000;

/** Lower bound on how often expired entries are swept. */
const DEFAULT_SWEEP_INTERVAL_MS = 10_000;

export interface NonceReplayStoreOptions {
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly sweepIntervalMs?: number;
}

export class NonceReplayStore {
  private readonly entries = new Map<string, number>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly sweepIntervalMs: number;
  private lastSweepAt = Number.NEGATIVE_INFINITY;

  constructor(options: NonceReplayStoreOptions = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  }

  /** Number of nonces currently retained. Exposed for tests and metrics. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Record a nonce as consumed.
   *
   * Returns true when the nonce was NOT previously seen, meaning the grant may
   * proceed. Returns false when it has already been used, meaning the grant is
   * a replay and must be rejected. Checked-and-inserted in one step so two
   * concurrent presentations of the same grant cannot both succeed.
   */
  remember(nonce: string, now: number): boolean {
    this.sweepIfDue(now);

    const existingExpiry = this.entries.get(nonce);
    if (existingExpiry !== undefined && existingExpiry > now) return false;

    this.entries.set(nonce, now + this.ttlMs);
    this.evictIfOverCapacity();
    return true;
  }

  /** Test/operational helper: forget everything. */
  clear(): void {
    this.entries.clear();
    this.lastSweepAt = Number.NEGATIVE_INFINITY;
  }

  private sweepIfDue(now: number): void {
    if (now - this.lastSweepAt < this.sweepIntervalMs) return;
    this.lastSweepAt = now;
    for (const [nonce, expiresAt] of this.entries) {
      if (expiresAt <= now) this.entries.delete(nonce);
    }
  }

  /**
   * Oldest-first eviction. `Map` preserves insertion order, so the first keys
   * are the oldest — the same order they were added, since a re-remembered
   * nonce keeps its original position.
   */
  private evictIfOverCapacity(): void {
    if (this.entries.size <= this.maxEntries) return;
    const excess = this.entries.size - this.maxEntries;
    let removed = 0;
    for (const nonce of this.entries.keys()) {
      this.entries.delete(nonce);
      removed += 1;
      if (removed >= excess) break;
    }
  }
}
