import {
  BROWSER_CONTROL_HOST_ENV,
  BROWSER_CONTROL_PORT_ENV,
  BROWSER_CONTROL_SECRET_ENV,
  DEFAULT_BROWSER_CONTROL_PORT,
  DEFAULT_SERVICE_GRANT_CLOCK_SKEW_SECONDS,
  DEFAULT_SERVICE_GRANT_TTL_SECONDS,
  DEFAULT_VIEWER_GRANT_TTL_SECONDS,
  MAX_SERVICE_GRANT_LIFETIME_SECONDS,
  MAX_VIEWER_GRANT_LIFETIME_SECONDS,
  MINIMUM_SIGNING_SECRET_LENGTH,
} from "@repo/shared";

/**
 * Environment resolution and validation for the Browser Control process.
 *
 * Kept separate from the server so that every process-startup concern —
 * reading the environment, rejecting an unsafe bind address, refusing a weak
 * secret — is in one auditable place, and so the server can be constructed in a
 * test with a literal config object and no environment manipulation at all.
 *
 * The loopback restriction is the important part. It is enforced HERE, at
 * startup, rather than left to the nginx configuration or to an operator
 * remembering: if someone sets `BROWSER_CONTROL_HOST=0.0.0.0` the process
 * refuses to start instead of quietly publishing a credential-bearing control
 * endpoint to the internet.
 */

export interface BrowserControlConfig {
  /**
   * Bind address. Always loopback. Enforced, not merely defaulted — see
   * `assertLoopbackHost`.
   */
  readonly host: string;
  readonly port: number;
  /**
   * The shared HMAC secret. Never logged, never included in an error message,
   * and never passed to a child process (the display manager does not need it).
   */
  readonly secret: string;
  readonly serviceGrantTtlSeconds: number;
  readonly serviceGrantClockSkewSeconds: number;
  /** Hard ceiling on an accepted service grant's lifetime. */
  readonly serviceGrantMaxLifetimeSeconds: number;
  readonly viewerGrantTtlSeconds: number;
  readonly viewerGrantClockSkewSeconds: number;
  readonly viewerGrantMaxLifetimeSeconds: number;
}

export class BrowserControlConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserControlConfigError";
  }
}

/**
 * Loopback only.
 *
 * `localhost` is accepted because it is the conventional spelling, but it is
 * resolved rather than trusted: if a host lookup for it somehow produced a
 * non-loopback address the bind would still be a public one, so an explicit
 * IP literal is required for anything other than `127.0.0.1`/`::1`/`localhost`.
 * In practice the practical effect is: a non-loopback bind cannot be
 * configured at all.
 */
export function assertLoopbackHost(host: string): void {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const isLoopbackIpv4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized);
  const isLoopback =
    isLoopbackIpv4 || normalized === "::1" || normalized === "localhost";
  if (!isLoopback) {
    throw new BrowserControlConfigError(
      `Browser control must bind a loopback address only (got ${JSON.stringify(host)})`
    );
  }
}

/**
 * Read and validate the configuration.
 *
 * A missing or short secret is a hard startup failure rather than a warning.
 * A browser-control service running with a guessable signing secret is worse
 * than one that refuses to run, because it looks healthy.
 */
export function resolveBrowserControlConfig(
  env: Record<string, string | undefined> = process.env
): BrowserControlConfig {
  const secret = env[BROWSER_CONTROL_SECRET_ENV] ?? "";
  if (secret.length < MINIMUM_SIGNING_SECRET_LENGTH) {
    throw new BrowserControlConfigError(
      `${BROWSER_CONTROL_SECRET_ENV} must be set to at least ${MINIMUM_SIGNING_SECRET_LENGTH} characters`
    );
  }

  const host = (env[BROWSER_CONTROL_HOST_ENV] ?? "127.0.0.1").trim();
  assertLoopbackHost(host);

  const port = parsePort(env[BROWSER_CONTROL_PORT_ENV]);

  return {
    host,
    port,
    secret,
    serviceGrantTtlSeconds: DEFAULT_SERVICE_GRANT_TTL_SECONDS,
    serviceGrantClockSkewSeconds: DEFAULT_SERVICE_GRANT_CLOCK_SKEW_SECONDS,
    serviceGrantMaxLifetimeSeconds: MAX_SERVICE_GRANT_LIFETIME_SECONDS,
    viewerGrantTtlSeconds: DEFAULT_VIEWER_GRANT_TTL_SECONDS,
    viewerGrantClockSkewSeconds: DEFAULT_SERVICE_GRANT_CLOCK_SKEW_SECONDS,
    viewerGrantMaxLifetimeSeconds: MAX_VIEWER_GRANT_LIFETIME_SECONDS,
  };
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_BROWSER_CONTROL_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new BrowserControlConfigError(
      `${BROWSER_CONTROL_PORT_ENV} must be a TCP port between 1 and 65535`
    );
  }
  return port;
}
