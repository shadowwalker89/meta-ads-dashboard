/**
 * Logging seam for the Browser Control process.
 *
 * Its own tiny module for one reason: both the HTTP server and the WebSocket
 * transport need it, and putting it in either would make them import each
 * other. Keeping it here means the transport depends on the logger and the
 * display resolver, not on the HTTP layer.
 *
 * The field type is deliberately narrow — strings, numbers and booleans only.
 * There is no way to pass a Buffer, an Error, a request or a token through
 * `fields`, so "do not log the grant, do not log the VNC password" is enforced
 * by the type rather than by discipline at each call site.
 */

export type BrowserControlLogValue = string | number | boolean;

export interface BrowserControlLogger {
  info(message: string, fields?: Record<string, BrowserControlLogValue>): void;
  warn(message: string, fields?: Record<string, BrowserControlLogValue>): void;
  error(message: string, fields?: Record<string, BrowserControlLogValue>): void;
}

/** Default: no output. Used when no logger is injected (tests, embedding). */
export function silentBrowserControlLogger(): BrowserControlLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}
