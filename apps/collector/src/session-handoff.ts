/**
 * Authenticated session handoff — the contract between Browser Control and the
 * Collector, and the in-memory store that holds it.
 *
 * WHY THIS EXISTS
 *
 * The human browser lives in `.collector-session/connections/<profileId>` and
 * the Collector in `.collector-session`. They are separate Chromium profiles by
 * design and must stay that way: Chromium takes an exclusive `SingletonLock` on
 * a persistent profile, and the human browser is long-lived, so the two can
 * never safely hold the same directory at once.
 *
 * That leaves exactly one supported way to move an authenticated session across:
 * Playwright's own `BrowserContext.storageState()`. It is a serialisable
 * snapshot of the web-facing state a context holds, and `newContext({
 * storageState })` is its documented inverse. No profile files are copied, no
 * directory is shared, and nothing is inferred about Chromium internals.
 *
 * WHAT IS TRANSFERRED, AND WHY EXACTLY THAT
 *
 * `storageState({ indexedDB: true })` — the maximum Playwright supports:
 *
 *   cookies    Meta's session is cookie-borne; this is the core of it.
 *   localStorage  Meta's Comet/Ads Manager UI keeps client-side state here.
 *   indexedDB     also captured, because 1.62 supports it on both export and
 *                 import, and auth-adjacent records are commonly kept there.
 *
 * NOT transferred, deliberately: the Chromium `Preferences`, GPU cache,
 * extension set, and device fingerprint. Playwright provides no supported way to
 * carry those between contexts, so this contract does not pretend to. If Meta
 * turns out to require them, that is a Stage 2 discovery, not something to
 * work around here.
 *
 * WHY IN MEMORY
 *
 * This artifact is full of live Facebook credentials. It is never written to
 * the database, never written to a file, never logged, and never returned over
 * HTTP to the Dashboard. It lives only in the Browser Control process, keyed by
 * connection, for a bounded window. If the process restarts, the handoff is
 * gone — which is the correct failure mode: the operator re-verifies, and
 * nothing stale or leaked survives.
 */

/**
 * The transferable snapshot. Structural, opaque to everything in this
 * repository except the code that moves it in and out of Playwright.
 */
export interface AuthenticatedSessionState {
  readonly cookies: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
    readonly domain: string;
    readonly path: string;
    readonly expires: number;
    readonly httpOnly: boolean;
    readonly secure: boolean;
    readonly sameSite: "Strict" | "Lax" | "None";
  }>;
  readonly origins: ReadonlyArray<{
    readonly origin: string;
    readonly localStorage: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  }>;
  readonly indexedDB: ReadonlyArray<{
    readonly origin: string;
    readonly name: string;
    readonly version: number;
    readonly stores: ReadonlyArray<{
      readonly name: string;
      readonly keyPrefix: string;
      readonly value: string;
    }>;
  }>;
}

/**
 * What a consumer (Stage 2) receives. Carries identity and timing, never the
 * material itself — the material is only obtainable by asking the owning
 * process in-process.
 */
export interface SessionHandoffDescriptor {
  /** The MetaConnection profile this session authenticates. */
  readonly profileId: string;
  /** When the handoff was captured. */
  readonly capturedAt: string;
  /** When the handoff stops being offered. */
  readonly expiresAt: string;
  /** Cookie count, for diagnostics. The cookies themselves are never exposed. */
  readonly cookieCount: number;
  /** Origins carrying localStorage/IndexedDB, again names only. */
  readonly origins: readonly string[];
}

interface StoredHandoff {
  readonly descriptor: SessionHandoffDescriptor;
  readonly state: AuthenticatedSessionState;
}

/**
 * How long a captured session stays available.
 *
 * Short on purpose. The window only has to span "operator verified, then the
 * scheduled Collector run happens". A day is generous for that and bounds how
 * long live credentials sit in memory. Re-verifying refreshes it.
 */
const DEFAULT_HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;

/** Cap on retained handoffs; oldest evicted first. */
const DEFAULT_MAX_HANDOFFS = 20;

export interface SessionHandoffStoreOptions {
  readonly ttlMs?: number;
  readonly maxHandoffs?: number;
  /** Injectable clock so expiry is testable. */
  readonly now?: () => number;
}

/**
 * Bounded, in-memory, TTL'd store of captured sessions, keyed by profile.
 *
 * Single-process by design: the human browser lives in the Browser Control
 * process, so that process is the only place a capture can legitimately happen.
 * There is no second node whose memory could diverge, which is exactly the
 * reasoning that makes an in-memory store sufficient here and would not be
 * sufficient for a distributed one.
 */
export class SessionHandoffStore {
  private readonly entries = new Map<string, StoredHandoff & { expiresAtMs: number }>();
  private readonly ttlMs: number;
  private readonly maxHandoffs: number;
  private readonly now: () => number;

  constructor(options: SessionHandoffStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_HANDOFF_TTL_MS;
    this.maxHandoffs = options.maxHandoffs ?? DEFAULT_MAX_HANDOFFS;
    this.now = options.now ?? (() => Date.now());
  }

  /** Captured handoffs currently retained, for diagnostics and tests. */
  get size(): number {
    this.sweep();
    return this.entries.size;
  }

  /**
   * Record a freshly captured session for a profile, replacing any previous
   * one. Returns the descriptor a consumer can be told about — never the state.
   */
  put(
    profileId: string,
    state: AuthenticatedSessionState,
    capturedAt: Date
  ): SessionHandoffDescriptor {
    this.sweep();
    const expiresAtMs = capturedAt.getTime() + this.ttlMs;
    const descriptor: SessionHandoffDescriptor = Object.freeze({
      profileId,
      capturedAt: capturedAt.toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      cookieCount: state.cookies.length,
      origins: Object.freeze([
        ...new Set([
          ...state.origins.map((entry) => entry.origin),
          ...state.indexedDB.map((entry) => entry.origin),
        ]),
      ].sort()),
    });
    // Delete first so a refresh moves the key to the newest position, keeping
    // Map's insertion order usable as a recency order.
    this.entries.delete(profileId);
    this.entries.set(profileId, {
      descriptor,
      state,
      expiresAtMs,
    });
    this.evictIfOverCapacity();
    return descriptor;
  }

  /** Identity/timing view of a live handoff, or null when absent or expired. */
  describe(profileId: string): SessionHandoffDescriptor | null {
    this.sweep();
    return this.entries.get(profileId)?.descriptor ?? null;
  }

  /**
   * The transferable state, for an in-process consumer (Stage 2).
   *
   * Returns null rather than a stale snapshot when the entry has expired, so a
   * consumer can never act on a session that has aged out.
   */
  take(profileId: string): AuthenticatedSessionState | null {
    this.sweep();
    return this.entries.get(profileId)?.state ?? null;
  }

  /** Forget one profile's handoff, e.g. when its connection is stopped. */
  delete(profileId: string): void {
    this.entries.delete(profileId);
  }

  clear(): void {
    this.entries.clear();
  }

  private sweep(): void {
    const nowMs = this.now();
    for (const [profileId, entry] of this.entries) {
      if (entry.expiresAtMs <= nowMs) this.entries.delete(profileId);
    }
  }

  private evictIfOverCapacity(): void {
    while (this.entries.size > this.maxHandoffs) {
      const oldest = this.entries.keys().next();
      if (oldest.done) return;
      this.entries.delete(oldest.value);
    }
  }
}

/**
 * Playwright's result for `storageState({ indexedDB: true })`.
 *
 * Declared here rather than inferred because the bundled 1.62 `.d.ts` accepts
 * the `indexedDB` option but omits the field from the RETURN type — the
 * declaration only covers `cookies` and `origins`. The runtime does return it
 * (and `Browser.newContext` accepts it back on import), so `indexedDB` is
 * modelled as optional here and treated as "may be present". This is the single
 * place that bridges that gap; if a future Playwright stops returning it, the
 * field simply arrives undefined and the handoff degrades to cookies plus
 * localStorage rather than throwing.
 */
interface RawStorageState {
  readonly cookies?: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
    readonly domain: string;
    readonly path: string;
    readonly expires: number;
    readonly httpOnly: boolean;
    readonly secure: boolean;
    readonly sameSite: "Strict" | "Lax" | "None";
  }>;
  readonly origins?: ReadonlyArray<{
    readonly origin: string;
    readonly localStorage?: ReadonlyArray<{
      readonly name: string;
      readonly value: string;
    }>;
  }>;
  readonly indexedDB?: ReadonlyArray<{
    readonly origin: string;
    readonly name: string;
    readonly version: number;
    readonly stores?: ReadonlyArray<{
      readonly name: string;
      readonly keyPrefix: string;
      readonly value: string;
    }>;
  }>;
}

/**
 * Convert Playwright's `storageState()` result into the contract shape.
 *
 * Isolated in one function so the only place that knows Playwright's runtime
 * shape is a single, easily audited spot. Anything unexpected is dropped rather
 * than passed through, so a Playwright upgrade cannot widen what this contract
 * carries.
 */
export function toAuthenticatedSessionState(raw: RawStorageState): AuthenticatedSessionState {
  return {
    cookies: (raw.cookies ?? []).map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      expires: cookie.expires,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      sameSite: cookie.sameSite,
    })),
    origins: (raw.origins ?? []).map((origin) => ({
      origin: origin.origin,
      localStorage: (origin.localStorage ?? []).map((entry) => ({
        name: entry.name,
        value: entry.value,
      })),
    })),
    indexedDB: (raw.indexedDB ?? []).map((database) => ({
      origin: database.origin,
      name: database.name,
      version: database.version,
      stores: (database.stores ?? []).map((store) => ({
        name: store.name,
        keyPrefix: store.keyPrefix,
        value: store.value,
      })),
    })),
  };
}
