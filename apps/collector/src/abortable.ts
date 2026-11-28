/**
 * Cancellation helpers.
 *
 * Playwright 1.62 accepts an `AbortSignal` on `page.goto`, `locator.click` and
 * `page.waitForEvent` (verified against the installed type definitions), so the
 * real work of a collection can be cancelled properly. Two small gaps need
 * closing before cancellation is complete, and both live here rather than being
 * open-coded at each call site.
 *
 * WHAT THIS IS NOT
 *
 * Cancellation here always means "stop waiting and let the caller's `finally`
 * release what this operation created". It never means closing a
 * `BrowserContext` — the human's authenticated context is borrowed, not owned,
 * and tearing it down to cancel a collection would destroy a signed-in Meta
 * session plus every tab the operator has open. That invariant is why every
 * caller still owns its own `finally { await page.close() }`.
 */

/** Thrown by the helpers here so callers can recognise an abort. */
export class CollectionAbortedError extends Error {
  constructor() {
    super("Collection was aborted");
    this.name = "CollectionAbortedError";
  }
}

/** Whether `signal` is present and already aborted. */
export function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Reject as soon as `signal` aborts, or immediately if it already has.
 *
 * Every call that wants to be cancellable has to await this alongside its real
 * work, because a signal that has already fired is otherwise invisible: a plain
 * `await someWork()` after `controller.abort()` would run to completion.
 */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (isAborted(signal)) throw new CollectionAbortedError();
}

/**
 * A `setTimeout` that wakes early — and throws — when the signal aborts.
 *
 * Only for code that owns its own timer. Prefer `raceWithAbort` around a real
 * Playwright call: see its note on fidelity.
 */
export function abortableDelay(
  ms: number,
  signal: AbortSignal | undefined
): Promise<void> {
  if (isAborted(signal)) return Promise.reject(new CollectionAbortedError());

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    function onAbort() {
      clearTimeout(timer);
      reject(new CollectionAbortedError());
    }

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Await `work`, but reject as soon as `signal` aborts.
 *
 * Used where the operation is a real Playwright call that has no `signal`
 * option of its own — `page.waitForTimeout` is the one in this codebase.
 * Racing keeps the real call rather than replacing it with an equivalent local
 * timer, because the production behaviour of a genuine `page.waitForTimeout`
 * and the fidelity of whatever a caller passes in should not depend on whether
 * the caller happened to supply a signal.
 *
 * With no signal this returns `work` unchanged, so an uncancellable caller
 * behaves exactly as it did before cancellation existed.
 *
 * The underlying work is NOT cancelled — `Promise.race` cannot do that, which
 * is precisely why this is only used for a bounded settle-wait and never for
 * the export itself.
 */
export function raceWithAbort<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    // Do not leave `work` unhandled if it later rejects on its own.
    work.catch(() => undefined);
    return Promise.reject(new CollectionAbortedError());
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new CollectionAbortedError());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}
