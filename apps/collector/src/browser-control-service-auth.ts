import {
  BROWSER_CONTROL_AUDIENCE,
  BROWSER_CONTROL_VIEWER_AUDIENCE,
  NonceReplayStore,
  signBrowserControlGrant,
  verifyBrowserControlGrant,
  type BrowserControlGrant,
} from "@repo/shared";
import type { BrowserControlConfig } from "./browser-control-config.js";

/**
 * Authentication for the Browser Control listener.
 *
 * Browser Control is a SEPARATE PROCESS with its own trust domain. It has no
 * access to the Dashboard's session, no user database and no notion of a role,
 * and it must not be given one. So the Dashboard proves authorization by
 * presenting a short-lived, audience-bound, single-use signed grant, and this
 * module is the only thing that accepts one.
 *
 * Two grant kinds are handled, and they are deliberately different artifacts
 * with different audiences, so that neither can be replayed as the other:
 *
 *   SERVICE grant  Dashboard -> Browser Control, audience "browser-control".
 *                   Authorizes ONE connection profile for the lifetime of one
 *                   HTTP request. Single use via the nonce replay store.
 *
 *   VIEWER grant   Browser -> Browser Control, audience
 *                   "browser-control-viewer". Authorizes ONE WebSocket viewer
 *                   for ONE connection. Minted by this service (never by the
 *                   Dashboard) and single use.
 *
 * The split is the reason a leaked viewer token cannot be used to prepare
 * other connections, and a leaked service grant cannot be used to watch a
 * display: the audiences are checked before anything else, and the subjects
 * must match the connection the route is actually serving.
 *
 * Secret handling: the secret is read from the environment by
 * `browser-control-config.ts` and is never logged, never returned, never
 * included in an error message and never written to disk. Neither the grant
 * itself nor the VNC password is ever logged — failures are reported as
 * reason codes only.
 */

/** Which authorized principal a verified grant represents. */
export type BrowserControlPrincipal =
  | { readonly kind: "service"; readonly profileId: string }
  | { readonly kind: "viewer"; readonly connectionId: string };

export type BrowserControlAuthFailure =
  | "missing"
  | "malformed"
  | "bad_signature"
  | "wrong_audience"
  | "expired"
  | "issued_in_future"
  | "lifetime_too_long"
  | "replayed"
  | "connection_mismatch";

export type BrowserControlAuthResult =
  | { readonly ok: true; readonly principal: BrowserControlPrincipal }
  | { readonly ok: false; readonly reason: BrowserControlAuthFailure };

/**
 * The two route-facing result types are deliberately NARROWER than the union:
 * a service route can only ever obtain a service profile id, and a viewer
 * route only a viewer connection id. Widening these to `BrowserControlAuthResult`
 * would force every call site to narrow by hand, and would let a viewer
 * connection id be read off a service result by accident.
 */
export type BrowserControlServiceAuthResult =
  | {
      readonly ok: true;
      readonly principal: Extract<BrowserControlPrincipal, { kind: "service" }>;
    }
  | { readonly ok: false; readonly reason: BrowserControlAuthFailure };

export type BrowserControlViewerAuthResult =
  | {
      readonly ok: true;
      readonly principal: Extract<BrowserControlPrincipal, { kind: "viewer" }>;
    }
  | { readonly ok: false; readonly reason: BrowserControlAuthFailure };

export interface BrowserControlAuthenticatorOptions {
  readonly config: Pick<
    BrowserControlConfig,
    | "secret"
    | "serviceGrantTtlSeconds"
    | "serviceGrantClockSkewSeconds"
    | "serviceGrantMaxLifetimeSeconds"
    | "viewerGrantTtlSeconds"
    | "viewerGrantClockSkewSeconds"
    | "viewerGrantMaxLifetimeSeconds"
  >;
  /** Injectable clock. Every expiry decision routes through it. */
  readonly now?: () => number;
  /** Injectable nonce source for minted viewer grants. */
  readonly nonce?: () => string;
  /**
   * Separate replay stores per audience, so a service grant's nonce can never
   * collide with — or be mistaken for — a viewer grant's.
   */
  readonly serviceNonces?: NonceReplayStore;
  readonly viewerNonces?: NonceReplayStore;
}

export class BrowserControlAuthenticator {
  private readonly config: BrowserControlAuthenticatorOptions["config"];
  private readonly now: () => number;
  private readonly nonce: () => string;
  private readonly serviceNonces: NonceReplayStore;
  private readonly viewerNonces: NonceReplayStore;

  constructor(options: BrowserControlAuthenticatorOptions) {
    this.config = options.config;
    this.now = options.now ?? (() => Date.now());
    this.nonce = options.nonce ?? defaultNonce;
    // A grant's nonce must outlive the grant, or a replay could be accepted
    // after the nonce was swept. Both stores are sized from the maximum
    // accepted lifetime, so an entry is always retained at least as long as the
    // token it protects.
    this.serviceNonces =
      options.serviceNonces ??
      new NonceReplayStore({ ttlMs: this.config.serviceGrantMaxLifetimeSeconds * 1000 * 2 });
    this.viewerNonces =
      options.viewerNonces ??
      new NonceReplayStore({ ttlMs: this.config.viewerGrantMaxLifetimeSeconds * 1000 * 2 });
  }

  /**
   * Verify a Dashboard service grant and return the connection profile it
   * authorizes.
   *
   * The subject is returned to the caller, which MUST then use it as the
   * connection for the operation. A grant for connection A can never drive
   * connection B, because the subject is the only thing the routes accept and
   * it is never compared against anything the client supplied afterwards.
   */
  async authenticateService(
    presented: string | undefined
  ): Promise<BrowserControlServiceAuthResult> {
    const grant = await this.verify(
      presented,
      BROWSER_CONTROL_AUDIENCE,
      this.config.serviceGrantClockSkewSeconds,
      this.config.serviceGrantMaxLifetimeSeconds
    );
    if (!grant.ok) return grant;

    // Single use. Burned only AFTER the signature, audience and expiry have all
    // been accepted, so an attacker cannot invalidate a legitimate in-flight
    // grant by presenting a forged one carrying the same nonce.
    if (!this.serviceNonces.remember(grant.grant.nonce, this.now())) {
      return { ok: false, reason: "replayed" };
    }
    return {
      ok: true,
      principal: { kind: "service", profileId: grant.grant.sub },
    };
  }

  /**
   * Verify a viewer grant presented on the WebSocket upgrade.
   *
   * `expectedConnectionId` is supplied by the route from the URL path, never
   * from the token alone. Requiring the two to agree is what stops a valid
   * viewer token for connection A from being presented to watch connection B,
   * even if the token itself is genuine and unexpired.
   */
  async authenticateViewer(
    presented: string | undefined,
    expectedConnectionId: string
  ): Promise<BrowserControlViewerAuthResult> {
    const grant = await this.verify(
      presented,
      BROWSER_CONTROL_VIEWER_AUDIENCE,
      this.config.viewerGrantClockSkewSeconds,
      this.config.viewerGrantMaxLifetimeSeconds
    );
    if (!grant.ok) return grant;

    if (grant.grant.sub !== expectedConnectionId) {
      return { ok: false, reason: "connection_mismatch" };
    }
    // Strictly single use: the first upgrade that accepts this token consumes
    // it, so a leaked URL cannot be replayed to open a second viewer session.
    if (!this.viewerNonces.remember(grant.grant.nonce, this.now())) {
      return { ok: false, reason: "replayed" };
    }
    return {
      ok: true,
      principal: { kind: "viewer", connectionId: grant.grant.sub },
    };
  }

  /**
   * Mint a viewer grant for a connection. Called only after a successful
   * service-authorized prepare, so only a connection the Dashboard was
   * authorized to open can ever produce one.
   *
   * The token carries the connection identity and nothing else. In particular
   * it does NOT carry the VNC password: the password is returned in the
   * `/prepare` response body, and the viewer token only authorizes the
   * WebSocket stream.
   */
  async issueViewerGrant(connectionId: string): Promise<{
    grant: string;
    expiresAt: string;
  }> {
    const issuedAtSeconds = Math.floor(this.now() / 1000);
    const expiresAtSeconds = issuedAtSeconds + this.config.viewerGrantTtlSeconds;
    const claims: BrowserControlGrant = {
      v: 1,
      sub: connectionId,
      aud: BROWSER_CONTROL_VIEWER_AUDIENCE,
      iat: issuedAtSeconds,
      exp: expiresAtSeconds,
      nonce: this.nonce(),
    };
    const token = await signBrowserControlGrant(claims, this.config.secret);
    return {
      grant: token,
      expiresAt: new Date(expiresAtSeconds * 1000).toISOString(),
    };
  }

  /**
   * Single verification funnel, so the "verify signature before touching any
   * claim" ordering is guaranteed identically for both audiences rather than
   * being re-derived per call site.
   */
  private async verify(
    presented: string | undefined,
    audience: string,
    clockSkewSeconds: number,
    maxLifetimeSeconds: number
  ): Promise<
    | { readonly ok: true; readonly grant: BrowserControlGrant }
    | { readonly ok: false; readonly reason: BrowserControlAuthFailure }
  > {
    if (typeof presented !== "string" || presented.length === 0) {
      return { ok: false, reason: "missing" };
    }
    const result = await verifyBrowserControlGrant({
      token: presented,
      secret: this.config.secret,
      audience,
      now: this.now(),
      clockSkewSeconds,
      maxLifetimeSeconds,
    });
    return result.ok
      ? { ok: true, grant: result.grant }
      : { ok: false, reason: result.reason };
  }
}

/** 128 bits of base64url entropy from the platform CSPRNG. */
function defaultNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
