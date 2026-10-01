/**
 * Browser Control service grant — the shared, signed authorization artifact
 * that lets the Dashboard authenticate to the separate Browser Control process
 * without handing over a user session.
 *
 * Why this lives in @repo/shared and not in either app: the Dashboard MINTS
 * grants and Browser Control VERIFIES them. Two independent copies of HMAC
 * canonicalization would be a real security hazard (a mismatch in field order
 * is a silent interoperability bug that only shows up in production), so the
 * wire format has exactly one definition and both sides import it.
 *
 * It is deliberately runtime-agnostic — Web Crypto only, no `node:crypto`, no
 * `Buffer` — so the same code is valid in the Next.js server bundle, at the
 * Edge runtime, and inside the Collector's plain Node process. It also means
 * this module can never pull a Node-only import into a client bundle.
 *
 * Security properties, and where each one comes from:
 *
 *   - authenticated / tamper-evident: the token is
 *     `base64url(canonical) + "." + base64url(HMAC-SHA256(secret, canonical))`.
 *     Any edit to the payload invalidates the signature. The signature is
 *     checked with `crypto.subtle.verify`, which is constant-time — we never
 *     hand-compare two signature strings ourselves.
 *   - scoped: `aud` must equal the expected audience, so a Dashboard grant can
 *     never be replayed as a viewer grant or vice versa.
 *   - short-lived: `exp` is mandatory and enforced, and a configurable maximum
 *     lifetime is enforced on TOP of that so that even a holder of the signing
 *     secret cannot mint a grant that stays valid for a year.
 *   - clock-skew bounded: `iat` must not be in the future beyond the allowed
 *     skew, which stops a forged-and-resigned token from being back-dated into
 *     a long window by a client with a fast clock.
 *   - single-use: `nonce` is carried in the token and handed back to the caller
 *     so the service can enforce replay rejection with its own replay store
 *     (Browser Control is a single process, so an in-memory store is the
 *     correct size of solution — no Redis, no new datastore).
 *
 * What this module deliberately does NOT do:
 *
 *   - It does not check the nonce store. Verification is pure and stateless;
 *     replay is a property of a *sequence* of tokens, which only the service
 *     that consumes them can own. See `replay-store.ts`.
 *   - It never touches a VNC password, a display number, a port, a host or a
 *     filesystem path. The grant authorizes ONE subject (a connection profile)
 *     and says nothing about where that profile's display lives.
 *   - It does not mint grants for itself. `signBrowserControlGrant` is the only
 *     minting entry point and the Dashboard is the only caller.
 */

export const BROWSER_CONTROL_GRANT_VERSION = 1;

/** Audience of a Dashboard -> Browser Control service grant. */
export const BROWSER_CONTROL_AUDIENCE = "browser-control";

/**
 * Audience of a viewer grant minted BY Browser Control and presented by a
 * browser to the WebSocket route. Distinct from the service audience so a
 * stolen viewer grant can never be escalated into a service grant.
 */
export const BROWSER_CONTROL_VIEWER_AUDIENCE = "browser-control-viewer";

/**
 * Shortest accepted signing secret, in characters. Enforced so a
 * misconfigured (empty, truncated, or "changeme") deployment fails loudly at
 * the point of use instead of silently producing forgeable grants.
 */
export const MINIMUM_SIGNING_SECRET_LENGTH = 32;

/** Claims carried by a grant. Field order here is the canonical wire order. */
export interface BrowserControlGrant {
  /** Format version. Only version 1 is understood. */
  readonly v: number;
  /** Subject: the connection/profile identity this grant authorizes. */
  readonly sub: string;
  /** Audience: what this grant may be presented to. */
  readonly aud: string;
  /** Issued-at, seconds since the Unix epoch. */
  readonly iat: number;
  /** Expiry, seconds since the Unix epoch. */
  readonly exp: number;
  /** Unique request identifier, for single-use enforcement. */
  readonly nonce: string;
}

/**
 * Why a grant was rejected. Deliberately coarse: the reason codes are safe to
 * surface as an HTTP status, and they carry no detail an attacker could use to
 * distinguish "signature is wrong" from "this specific nonce was replayed" in
 * a way that helps them forge a token.
 */
export type BrowserControlGrantFailure =
  | "malformed"
  | "bad_signature"
  | "wrong_audience"
  | "expired"
  | "issued_in_future"
  | "lifetime_too_long";

export type BrowserControlGrantVerification =
  | { readonly ok: true; readonly grant: BrowserControlGrant }
  | { readonly ok: false; readonly reason: BrowserControlGrantFailure };

export interface VerifyBrowserControlGrantOptions {
  /** The presented token, exactly as received. */
  readonly token: string;
  /** Shared secret. Must satisfy MINIMUM_SIGNING_SECRET_LENGTH. */
  readonly secret: string;
  /** The audience this call site accepts. */
  readonly audience: string;
  /** Current time in milliseconds. Injected so expiry is testable. */
  readonly now: number;
  /** Accepted clock skew in seconds, applied to both `iat` and `exp`. */
  readonly clockSkewSeconds?: number;
  /**
   * Upper bound on the granted lifetime, in seconds, checked AFTER the
   * signature is verified. Defence in depth against a leaked signing secret
   * being used to mint an effectively permanent grant.
   */
  readonly maxLifetimeSeconds?: number;
}

/**
 * Prefix binding the signature to this format. Without it, a signature over
 * some other canonical string that happened to share the encoding could be
 * replayed here. Cheap, and it makes the scheme non-generic.
 */
const SIGNING_CONTEXT = "browser-control-grant-v1";

/**
 * Subjects are deliberately restricted to an ASCII, URL-safe, connection-id
 * shaped alphabet. This is the identifier space the Collector already validates
 * for browser sessions, and constraining it means the canonical string is pure
 * ASCII — so base64url encoding needs no UTF-8 handling and can use the
 * runtime-agnostic `btoa`/`atob`.
 */
const SUBJECT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Nonces are opaque but length-bounded so a caller cannot pad the token. */
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

const AUDIENCE_PATTERN = /^[a-z0-9-]{1,64}$/;

const MAX_TOKEN_LENGTH = 1024;

function assertUsableSecret(secret: string): void {
  if (secret.length < MINIMUM_SIGNING_SECRET_LENGTH) {
    throw new Error(
      `Browser control signing secret must be at least ${MINIMUM_SIGNING_SECRET_LENGTH} characters`
    );
  }
}

function base64UrlEncode(value: string): string {
  return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): string {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  return atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, "="));
}

/**
 * Decode base64url, treating any failure as "this is not a valid token".
 * `atob` throws on malformed input; an untrusted string must never be able to
 * throw out of the parser.
 */
function safeBase64UrlDecode(value: string): string {
  try {
    return base64UrlDecode(value);
  } catch {
    return "";
  }
}

/**
 * The canonical, deterministic serialization that is both carried in the token
 * and signed.
 *
 * Newline-joined `key:value` fields, always in this order, always all present.
 * Newline is not in the allowed alphabet of any field, so the encoding is
 * unambiguous — there is no way to craft two different grants that serialize
 * identically, and no dependence on JSON key ordering.
 */
function canonicalize(grant: BrowserControlGrant): string {
  return [
    `v:${grant.v}`,
    `sub:${grant.sub}`,
    `aud:${grant.aud}`,
    `iat:${grant.iat}`,
    `exp:${grant.exp}`,
    `nonce:${grant.nonce}`,
  ].join("\n");
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

function isValidClaimShape(grant: BrowserControlGrant): boolean {
  return (
    typeof grant === "object" &&
    grant !== null &&
    grant.v === BROWSER_CONTROL_GRANT_VERSION &&
    typeof grant.sub === "string" &&
    SUBJECT_PATTERN.test(grant.sub) &&
    typeof grant.aud === "string" &&
    AUDIENCE_PATTERN.test(grant.aud) &&
    Number.isSafeInteger(grant.iat) &&
    Number.isSafeInteger(grant.exp) &&
    typeof grant.nonce === "string" &&
    NONCE_PATTERN.test(grant.nonce)
  );
}

/**
 * Sign a grant, producing the compact token the Dashboard sends as a request
 * header. Throws on an unusable secret or an invalid claim, because a failure
 * to mint a grant is a deployment/configuration error that must not be
 * swallowed into a confusing 401 later.
 */
export async function signBrowserControlGrant(
  grant: BrowserControlGrant,
  secret: string
): Promise<string> {
  assertUsableSecret(secret);
  if (!isValidClaimShape(grant)) {
    throw new Error("Refusing to sign a malformed browser control grant");
  }
  const canonical = canonicalize(grant);
  const key = await importHmacKey(secret);
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${SIGNING_CONTEXT}\n${canonical}`)
  );
  return `${base64UrlEncode(canonical)}.${base64UrlEncode(bytesToBinary(signature))}`;
}

/**
 * Structurally decode a token WITHOUT verifying it.
 *
 * Exposed deliberately: the service needs the nonce only after the signature
 * has been accepted, and a pure parse keeps the "verify first, then act"
 * ordering enforceable by the caller rather than hidden inside this module.
 * The result must never be trusted for any authorization decision.
 */
export function parseBrowserControlGrant(token: string): BrowserControlGrant | null {
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    return null;
  }
  const separator = token.indexOf(".");
  if (separator <= 0 || separator === token.length - 1) return null;

  const payload = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]+$/.test(signature)) {
    return null;
  }

  const decoded = decodeCanonical(safeBase64UrlDecode(payload));
  if (!decoded) return null;

  // The numeric claims cross the wire as text; anything non-integral is a
  // tamper signal, not a value to coerce.
  const version = toSafeInteger(decoded.v);
  const issuedAt = toSafeInteger(decoded.iat);
  const expiresAt = toSafeInteger(decoded.exp);
  if (version === null || issuedAt === null || expiresAt === null) return null;

  const grant: BrowserControlGrant = {
    v: version,
    sub: decoded.sub ?? "",
    aud: decoded.aud ?? "",
    iat: issuedAt,
    exp: expiresAt,
    nonce: decoded.nonce ?? "",
  };
  return isValidClaimShape(grant) ? grant : null;
}

function toSafeInteger(raw: string | undefined): number | null {
  if (raw === undefined || !/^-?\d{1,15}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Invert `canonicalize`: `key:value` lines, always in the fixed field order,
 * with `:` impossible inside a value (the alphabet excludes it).
 */
function decodeCanonical(canonical: string): Record<string, string> | null {
  const lines = canonical.split("\n");
  if (lines.length !== 6) return null;
  const keys = ["v", "sub", "aud", "iat", "exp", "nonce"] as const;
  const decoded: Record<string, string> = {};
  for (let index = 0; index < keys.length; index += 1) {
    const prefix = `${keys[index]}:`;
    if (!lines[index].startsWith(prefix)) return null;
    decoded[keys[index]] = lines[index].slice(prefix.length);
  }
  return decoded;
}

function bytesToBinary(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return binary;
}

/**
 * Verify a presented grant.
 *
 * The check order is part of the contract, and is why `parse` is separate:
 *
 *   1. structural parse (no claims are trusted yet),
 *   2. SIGNATURE — before any claim is acted on,
 *   3. audience,
 *   4. expiry / not-before, with bounded clock skew,
 *   5. maximum lifetime.
 *
 * Only after all five does the caller learn anything about the grant, so an
 * unsigned or tampered token can never reach the replay store or the runtime.
 */
export async function verifyBrowserControlGrant(
  options: VerifyBrowserControlGrantOptions
): Promise<BrowserControlGrantVerification> {
  const grant = parseBrowserControlGrant(options.token);
  if (!grant) return { ok: false, reason: "malformed" };

  const signatureValid = await matchesSignature(
    options.token,
    options.secret,
    grant
  );
  if (!signatureValid) return { ok: false, reason: "bad_signature" };

  if (grant.aud !== options.audience) {
    return { ok: false, reason: "wrong_audience" };
  }

  const skewSeconds = options.clockSkewSeconds ?? 0;
  const nowSeconds = Math.floor(options.now / 1000);

  if (grant.iat > nowSeconds + skewSeconds) {
    return { ok: false, reason: "issued_in_future" };
  }
  if (grant.exp <= nowSeconds - skewSeconds) {
    return { ok: false, reason: "expired" };
  }
  if (
    options.maxLifetimeSeconds !== undefined &&
    grant.exp - grant.iat > options.maxLifetimeSeconds
  ) {
    return { ok: false, reason: "lifetime_too_long" };
  }
  return { ok: true, grant };
}

/**
 * Constant-time signature check: recompute the HMAC over the canonical claims
 * and ask Web Crypto to verify it, rather than string-comparing signatures.
 */
async function matchesSignature(
  token: string,
  secret: string,
  grant: BrowserControlGrant
): Promise<boolean> {
  if (secret.length < MINIMUM_SIGNING_SECRET_LENGTH) return false;

  const separator = token.indexOf(".");
  const presented = binaryToBytes(safeBase64UrlDecode(token.slice(separator + 1)));

  let key: CryptoKey;
  try {
    key = await importHmacKey(secret);
  } catch {
    return false;
  }
  const canonical = canonicalize(grant);
  return crypto.subtle.verify(
    "HMAC",
    key,
    presented,
    new TextEncoder().encode(`${SIGNING_CONTEXT}\n${canonical}`)
  );
}

function binaryToBytes(binary: string): ArrayBuffer {
  // Allocated over an explicit ArrayBuffer (not the default pooled backing
  // store) so the result is unambiguously a valid BufferSource for
  // crypto.subtle.verify under strict TS lib typing.
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}
