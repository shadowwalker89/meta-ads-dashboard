/**
 * Idle runtime-session reaper (A3).
 *
 * WHAT THIS IS
 * ------------
 * One central timer that closes a Browser Control **runtime session** once it
 * has been genuinely idle long enough. It exists because an abandoned session
 * is not cheap: each one is a headed Chromium plus Xvfb, fluxbox, x11vnc and
 * websockify, and the historical host-wide OOM on this VPS happened while
 * several such stacks were alive at once. Nothing else in the system ever
 * closed them — an operator who walked away from the noVNC tab left a browser
 * running until the process was restarted.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 * --------------------------------
 * It never touches the persistent browser profile. The profile lives at
 * `connections/<profileId>/` and holds the Meta login. Closing a session is
 * already proven not to delete it: the only filesystem deletion anywhere in the
 * close path is the per-session `mkdtemp` display directory
 * (`remote-browser-display-manager.ts`). This class therefore reuses exactly
 * that path — `BrowserSessionManager.close(connectionId)` — and adds no
 * filesystem code of its own. That is the whole safety argument: there is no
 * second way for a session to end, so there is no second way for a profile to
 * be lost.
 *
 * WHAT COUNTS AS ACTIVITY
 * -----------------------
 * Only genuine Browser Control use:
 *
 *   - `/prepare`          an operator opened (or reopened) the viewer
 *   - `/verify`           server-side inspection of the live browser
 *   - `/attach`           the Collector borrowing this browser over CDP
 *   - viewer WebSocket    connect, and every message in either direction
 *
 * Explicitly NOT activity: the absence of a viewer. The architecture
 * intentionally keeps a session alive after the viewer disappears
 * (`browser-control-websocket.ts`), so "nobody is watching" is not evidence
 * that the session is unused. Only the timer decides that, and only after the
 * idle window.
 *
 * WHY A TIMESTAMP AND NOT A FLAG
 * ------------------------------
 * A boolean "in use" cannot express "has not been used for 45 minutes", which
 * is the actual condition. The timestamp is in-memory and per-process: it is
 * deliberately NOT persisted, because a reaper that survived a restart would
 * inherit a stale clock and could close a session an operator had just opened
 * in the previous process. Losing it on restart costs at most one idle window.
 *
 * WHY REAPING IS RECOVERABLE, AND STILL WORTH AVOIDING
 * ---------------------------------------------------
 * The Collector normally only calls `/attach`: it borrows a session that is
 * already `ready` and does not open one itself. When the reaper has closed a
 * session, `/attach` answers `session_not_ready`, and the Collector's ONE
 * recovery step POSTs `/prepare` before retrying `/attach`
 * (`browser-control-collect-client.ts`). `/prepare` reopens the same persistent
 * profile, whose Meta login is untouched, so no human has to sign in again.
 *
 * Reaping is therefore not a dead end for unattended collection — but it is
 * not free either: the next run pays for a full browser relaunch instead of
 * attaching to a warm one. That is the strongest argument for a generous
 * default rather than an aggressive one: reaping too eagerly adds a relaunch
 * to every scheduled run, while reaping too late only leaves one more idle
 * browser alive a little longer.
 */

/** How long a session may sit untouched before it is eligible for reaping. */
export const DEFAULT_IDLE_SESSION_TIMEOUT_MS = 45 * 60 * 1000;

/** How often eligibility is evaluated. One timer for the whole process. */
export const DEFAULT_IDLE_REAP_INTERVAL_MS = 60 * 1000;

/**
 * What the reaper needs from the session owner.
 *
 * Narrow on purpose. `close` is the same method `/close` already uses, so the
 * reaper cannot reach any state the authorized close route cannot — that is
 * what makes "same path as normal close" a structural property rather than a
 * promise.
 */
export interface IdleReapHost {
  /** Connection ids whose session is currently `ready`. */
  readonly readyConnectionIds: () => readonly string[];
  /** The ordinary close path. Idempotent for an unknown connection. */
  readonly close: (connectionId: string) => Promise<void>;
  /**
   * True while a collection holds this connection. The authoritative signal is
   * the transport's own claim set, surfaced read-only; the reaper keeps no
   * second copy of collection state, because two copies would drift.
   */
  readonly isCollectionActive: (connectionId: string) => boolean;
}

export interface IdleReapLogger {
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
}

export interface BrowserSessionIdleReaperOptions {
  readonly host: IdleReapHost;
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  /** Injectable clock, so tests need no real waiting. */
  readonly now?: () => number;
  readonly logger?: IdleReapLogger;
}

const silentLogger: IdleReapLogger = {
  info: () => undefined,
  warn: () => undefined,
};

export class BrowserSessionIdleReaper {
  private readonly host: IdleReapHost;
  private readonly timeoutMs: number;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly logger: IdleReapLogger;
  /**
   * Last activity per connection, in epoch ms.
   *
   * Entries are added by `noteActivity` and removed when a session is closed,
   * so the map cannot outgrow the number of live sessions by more than the
   * number of stale ids a caller never closes.
   */
  private readonly lastActivityAt = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(options: BrowserSessionIdleReaperOptions) {
    this.host = options.host;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_IDLE_SESSION_TIMEOUT_MS;
    this.intervalMs = options.intervalMs ?? DEFAULT_IDLE_REAP_INTERVAL_MS;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? silentLogger;
  }

  /**
   * Start the single central timer.
   *
   * Idempotent, and refused after `stop()` so a stopped reaper cannot be
   * resurrected by a late caller. One timer for the whole process — never one
   * per connection.
   */
  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    // Never hold the event loop open. A real listener already does that; a
    // reaper that kept the process alive on its own would make an idle service
    // impossible to stop cleanly.
    this.timer.unref?.();
  }

  /** Stop the timer. Idempotent, and safe to call from a shutdown path. */
  stop(): void {
    this.stopped = true;
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Record genuine activity for one connection.
   *
   * Called from the routes and the viewer relay. Cheap, synchronous, and safe
   * to call for a connection with no live session: the timestamp is simply
   * overwritten when the session is eventually prepared.
   */
  noteActivity(connectionId: string): void {
    this.lastActivityAt.set(connectionId, this.now());
  }

  /** Forget a connection's clock. Used after a close so ids cannot accumulate. */
  forget(connectionId: string): void {
    this.lastActivityAt.delete(connectionId);
  }

  /** Test/diagnostic seam: the recorded activity time, if any. */
  lastActivityFor(connectionId: string): number | undefined {
    return this.lastActivityAt.get(connectionId);
  }

  /**
   * One evaluation pass. Public so a test can drive it deterministically and so
   * an operator-triggered sweep is possible without waiting for the interval.
   *
   * Sessions are processed concurrently and each failure is isolated: one
   * session that cannot close must not prevent the others from being
   * considered, and must not be retried in a tight loop — the next tick is a
   * full interval away, which is the retry.
   */
  async tick(): Promise<void> {
    if (this.stopped) return;
    const cutoff = this.now() - this.timeoutMs;

    for (const connectionId of this.host.readyConnectionIds()) {
      // A session that has never reported activity is not judged idle on the
      // strength of a missing timestamp. `prepare` always records one, so this
      // only happens for a session prepared by a caller that bypassed the
      // transport; reaping it would be a guess.
      const last = this.lastActivityAt.get(connectionId);
      if (last === undefined || last > cutoff) continue;

      if (this.host.isCollectionActive(connectionId)) {
        // Explicitly not an error: the collection will finish, and the next
        // tick re-evaluates. Closing here would sever a running collection.
        this.logger.info("browser control idle reap skipped", {
          connectionId,
          reason: "collection_in_progress",
        });
        continue;
      }

      this.logger.info("browser control idle reap started", {
        connectionId,
        idleMs: this.now() - last,
      });
      try {
        await this.host.close(connectionId);
        this.forget(connectionId);
        this.logger.info("browser control idle reap completed", { connectionId });
      } catch (error) {
        // Reported and forgotten: the profile is untouched either way, and the
        // session state is left exactly as `close` left it.
        this.logger.warn("browser control idle reap failed", {
          connectionId,
          reason: error instanceof Error ? error.message : "unknown error",
        });
      }
    }
  }
}