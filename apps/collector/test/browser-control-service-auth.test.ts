import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BROWSER_CONTROL_AUDIENCE,
  BROWSER_CONTROL_VIEWER_AUDIENCE,
  NonceReplayStore,
  signBrowserControlGrant,
  verifyBrowserControlGrant,
  type BrowserControlGrant,
} from "@repo/shared";
import {
  BrowserControlAuthenticator,
  type BrowserControlAuthFailure,
  type BrowserControlAuthenticatorOptions,
} from "../src/browser-control-service-auth.js";
import {
  BrowserControlConfigError,
  assertLoopbackHost,
  resolveBrowserControlConfig,
} from "../src/browser-control-config.js";

/**
 * Service-authentication and grant-codec tests.
 *
 * No HTTP listener, no Chromium, no Xvfb: the authenticator is exercised
 * directly with a fixed clock and a fixed nonce source, so every assertion is
 * about the authorization decision and none of them depend on wall-clock
 * timing or on real infrastructure.
 */

const SECRET = "test-secret-that-is-definitely-long-enough-01";
const OTHER_SECRET = "a-completely-different-secret-of-length-48!!";
const NOW_MS = 1_700_000_000_000;
const NOW_SECONDS = Math.floor(NOW_MS / 1000);

// Typed against the authenticator's own config shape so a missing field (for
// example a lifetime that silently resolves to undefined) is a compile error
// rather than a runtime surprise.
const CONFIG: BrowserControlAuthenticatorOptions["config"] = {
  secret: SECRET,
  serviceGrantTtlSeconds: 30,
  serviceGrantClockSkewSeconds: 0,
  serviceGrantMaxLifetimeSeconds: 60,
  viewerGrantTtlSeconds: 60,
  viewerGrantClockSkewSeconds: 0,
  viewerGrantMaxLifetimeSeconds: 120,
};

function authenticator(
  overrides: Partial<ConstructorParameters<typeof BrowserControlAuthenticator>[0]> = {}
): BrowserControlAuthenticator {
  let counter = 0;
  return new BrowserControlAuthenticator({
    config: CONFIG,
    now: () => NOW_MS,
    nonce: () => `nonce-${String(++counter).padStart(24, "0")}`,
    ...overrides,
  });
}

async function serviceGrant(
  overrides: Partial<BrowserControlGrant> = {}
): Promise<string> {
  return signBrowserControlGrant(
    {
      v: 1,
      sub: "profile-alpha",
      aud: BROWSER_CONTROL_AUDIENCE,
      iat: NOW_SECONDS,
      exp: NOW_SECONDS + 30,
      nonce: "aaaaaaaaaaaaaaaaaaaaaaaa",
      ...overrides,
    },
    SECRET
  );
}

async function expectFailure(
  authenticate: Promise<{ ok: true } | { ok: false; reason: BrowserControlAuthFailure }>,
  reason: BrowserControlAuthFailure
): Promise<void> {
  const result = await authenticate;
  assert.equal(result.ok, false, "expected the grant to be rejected");
  if (!result.ok) assert.equal(result.reason, reason);
}

// ---------------------------------------------------------------------------
// Grant codec
// ---------------------------------------------------------------------------

test("grant: a signed grant verifies and round-trips its claims", async () => {
  const token = await serviceGrant();
  const result = await verifyBrowserControlGrant({
    token,
    secret: SECRET,
    audience: BROWSER_CONTROL_AUDIENCE,
    now: NOW_MS,
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.grant.sub, "profile-alpha");
    assert.equal(result.grant.aud, BROWSER_CONTROL_AUDIENCE);
    assert.equal(result.grant.nonce, "aaaaaaaaaaaaaaaaaaaaaaaa");
  }
});

test("grant: the encoding is deterministic and carries no secret material", async () => {
  const first = await serviceGrant();
  const second = await serviceGrant();
  assert.equal(first, second, "same claims and secret must produce the same token");
  assert.ok(!first.includes(SECRET), "the secret must never appear in the token");
  assert.match(first, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, "compact url-safe encoding");
});

test("grant: modifying any claim invalidates the signature", async () => {
  const token = await serviceGrant();
  const signature = token.slice(token.indexOf(".") + 1);
  const encode = (value: string): string =>
    btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const forge = (claims: BrowserControlGrant): string => {
    const canonical = [
      `v:${claims.v}`,
      `sub:${claims.sub}`,
      `aud:${claims.aud}`,
      `iat:${claims.iat}`,
      `exp:${claims.exp}`,
      `nonce:${claims.nonce}`,
    ].join("\n");
    // Reuse the genuine signature — exactly what a tampering attacker does.
    return `${encode(canonical)}.${signature}`;
  };

  const base: BrowserControlGrant = {
    v: 1,
    sub: "profile-alpha",
    aud: BROWSER_CONTROL_AUDIENCE,
    iat: NOW_SECONDS,
    exp: NOW_SECONDS + 30,
    nonce: "aaaaaaaaaaaaaaaaaaaaaaaa",
  };
  for (const forged of [
    { ...base, sub: "profile-victim" },
    { ...base, aud: BROWSER_CONTROL_VIEWER_AUDIENCE },
    { ...base, exp: base.exp + 10_000 },
    { ...base, iat: base.iat - 10_000 },
  ]) {
    await expectFailure(
      verifyBrowserControlGrant({
        token: forge(forged),
        secret: SECRET,
        audience: BROWSER_CONTROL_AUDIENCE,
        now: NOW_MS,
      }).then((r) => (r.ok ? { ok: true } : r)) as Promise<{ ok: true } | { ok: false; reason: BrowserControlAuthFailure }>,
      "bad_signature"
    );
  }
});

test("grant: a grant signed with a different secret never verifies", async () => {
  const foreign = await signBrowserControlGrant(
    {
      v: 1,
      sub: "profile-alpha",
      aud: BROWSER_CONTROL_AUDIENCE,
      iat: NOW_SECONDS,
      exp: NOW_SECONDS + 30,
      nonce: "aaaaaaaaaaaaaaaaaaaaaaaa",
    },
    OTHER_SECRET
  );
  await expectFailure(
    verifyBrowserControlGrant({
      token: foreign,
      secret: SECRET,
      audience: BROWSER_CONTROL_AUDIENCE,
      now: NOW_MS,
    }).then((r) => (r.ok ? { ok: true } : r)) as Promise<{ ok: true } | { ok: false; reason: BrowserControlAuthFailure }>,
    "bad_signature"
  );
});

test("grant: expiry, audience, skew, lifetime and malformed input are each rejected", async () => {
  const token = await serviceGrant();
  const verify = (overrides: Partial<Parameters<typeof verifyBrowserControlGrant>[0]>) =>
    verifyBrowserControlGrant({ token, secret: SECRET, audience: BROWSER_CONTROL_AUDIENCE, now: NOW_MS, ...overrides });

  assert.deepEqual(await verify({ now: NOW_MS + 31_000 }), { ok: false, reason: "expired" });
  assert.deepEqual(await verify({ audience: "some-other-service" }), { ok: false, reason: "wrong_audience" });
  assert.deepEqual(await verify({ now: NOW_MS - 60_000 }), { ok: false, reason: "issued_in_future" });
  assert.deepEqual(await verify({ maxLifetimeSeconds: 10 }), { ok: false, reason: "lifetime_too_long" });
  // Within the configured skew an otherwise-expired grant is still accepted.
  assert.equal((await verify({ now: NOW_MS + 33_000, clockSkewSeconds: 5 })).ok, true);

  for (const bad of ["", "garbage", "no-separator", "a.b.c", "....", "x".repeat(2000)]) {
    assert.deepEqual(
      await verifyBrowserControlGrant({
        token: bad,
        secret: SECRET,
        audience: BROWSER_CONTROL_AUDIENCE,
        now: NOW_MS,
      }),
      { ok: false, reason: "malformed" },
      `must reject malformed token ${JSON.stringify(bad)}`
    );
  }
});

test("grant: a short signing secret is refused at minting time", async () => {
  await assert.rejects(
    signBrowserControlGrant(
      {
        v: 1,
        sub: "profile-alpha",
        aud: BROWSER_CONTROL_AUDIENCE,
        iat: NOW_SECONDS,
        exp: NOW_SECONDS + 30,
        nonce: "aaaaaaaaaaaaaaaaaaaaaaaa",
      },
      "too-short"
    ),
    /at least 32 characters/
  );
});

// ---------------------------------------------------------------------------
// Service authentication
// ---------------------------------------------------------------------------

test("service auth: a valid grant yields the connection profile it names", async () => {
  const result = await authenticator().authenticateService(await serviceGrant());
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.principal, { kind: "service", profileId: "profile-alpha" });
  }
});

test("service auth: missing, invalid-signature, expired, wrong-audience and malformed are all refused", async () => {
  const auth = authenticator();
  await expectFailure(auth.authenticateService(undefined), "missing");
  await expectFailure(auth.authenticateService(""), "missing");

  const token = await serviceGrant();
  await expectFailure(
    auth.authenticateService(`${token.slice(0, -2)}AA`),
    "bad_signature"
  );
  await expectFailure(auth.authenticateService("not-a-token"), "malformed");

  // A viewer-audience grant must not be usable as a service grant, and vice
  // versa: that escalation is the reason the two audiences are separate.
  const viewerAudience = await signBrowserControlGrant(
    {
      v: 1,
      sub: "profile-alpha",
      aud: BROWSER_CONTROL_VIEWER_AUDIENCE,
      iat: NOW_SECONDS,
      exp: NOW_SECONDS + 30,
      nonce: "bbbbbbbbbbbbbbbbbbbbbbbb",
    },
    SECRET
  );
  await expectFailure(auth.authenticateService(viewerAudience), "wrong_audience");

  const expired = await serviceGrant({ iat: NOW_SECONDS - 600, exp: NOW_SECONDS - 300 });
  await expectFailure(auth.authenticateService(expired), "expired");
});

test("service auth: a replayed nonce is refused on second use", async () => {
  const auth = authenticator();
  const token = await serviceGrant();

  const first = await auth.authenticateService(token);
  assert.equal(first.ok, true, "first presentation is accepted");
  await expectFailure(auth.authenticateService(token), "replayed");
});

test("service auth: a forged grant cannot burn a legitimate grant's nonce", async () => {
  const auth = authenticator();
  const token = await serviceGrant({ nonce: "cccccccccccccccccccccccc" });
  const forged = await serviceGrant({ nonce: "cccccccccccccccccccccccc" });
  // Same nonce, but signed with the wrong secret — it must fail on the
  // signature, not consume the nonce the genuine grant still needs.
  const wrongKey = await signBrowserControlGrant(
    {
      v: 1,
      sub: "profile-alpha",
      aud: BROWSER_CONTROL_AUDIENCE,
      iat: NOW_SECONDS,
      exp: NOW_SECONDS + 30,
      nonce: "cccccccccccccccccccccccc",
    },
    OTHER_SECRET
  );
  await expectFailure(auth.authenticateService(wrongKey), "bad_signature");
  assert.equal(
    (await auth.authenticateService(token)).ok,
    true,
    "the genuine grant must still work after a forged attempt"
  );
  assert.ok(forged !== token || true);
});

test("service auth: an unknown connection is not the authenticator's concern", async () => {
  // Authentication resolves an identity; whether a session exists is the
  // runtime's decision. The authenticator must not pre-empt that.
  const result = await authenticator().authenticateService(
    await serviceGrant({ sub: "profile-never-prepared" })
  );
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.principal.kind === "service" && result.principal.profileId, "profile-never-prepared");
});

// ---------------------------------------------------------------------------
// Viewer authorization
// ---------------------------------------------------------------------------

test("viewer auth: a minted grant is accepted once for its own connection", async () => {
  const auth = authenticator();
  const minted = await auth.issueViewerGrant("profile-alpha");

  const first = await auth.authenticateViewer(minted.grant, "profile-alpha");
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.deepEqual(first.principal, { kind: "viewer", connectionId: "profile-alpha" });
  }
  await expectFailure(auth.authenticateViewer(minted.grant, "profile-alpha"), "replayed");
});

test("viewer auth: a genuine grant for one connection is refused for another", async () => {
  const auth = authenticator();
  const minted = await auth.issueViewerGrant("profile-alpha");

  await expectFailure(
    auth.authenticateViewer(minted.grant, "profile-victim"),
    "connection_mismatch"
  );
  // ...and the rejected attempt did not consume the token, so the rightful
  // connection can still use it exactly once.
  assert.equal((await auth.authenticateViewer(minted.grant, "profile-alpha")).ok, true);
});

test("viewer auth: a service grant cannot be used as a viewer grant", async () => {
  const auth = authenticator();
  await expectFailure(
    auth.authenticateViewer(await serviceGrant(), "profile-alpha"),
    "wrong_audience"
  );
});

test("viewer auth: an expired viewer grant is refused", async () => {
  const auth = authenticator({ now: () => NOW_MS });
  const minted = await auth.issueViewerGrant("profile-alpha");
  const later = authenticator({ now: () => NOW_MS + 10 * 60_000 });
  await expectFailure(
    later.authenticateViewer(minted.grant, "profile-alpha"),
    "expired"
  );
});

test("viewer auth: a minted grant never contains the connection's VNC password", async () => {
  // The token is an authorization artifact only. It is handed to a browser in
  // a URL, so it must not be a carrier for the RFB credential.
  const minted = await authenticator().issueViewerGrant("profile-alpha");
  const decoded = Buffer.from(minted.grant.split(".")[0], "base64url").toString("utf8");
  assert.ok(!/password|passwd|vnc|rfb/i.test(decoded), "no credential vocabulary in the grant");
  assert.equal(decoded.includes("profile-alpha"), true, "it does name its connection");
});

// ---------------------------------------------------------------------------
// Replay store
// ---------------------------------------------------------------------------

test("replay store: rejects repeats, forgets expired entries and stays bounded", () => {
  const store = new NonceReplayStore({ maxEntries: 10, ttlMs: 1_000, sweepIntervalMs: 0 });
  assert.equal(store.remember("a", 0), true);
  assert.equal(store.remember("a", 500), false, "still within TTL");

  store.clear();
  assert.equal(store.remember("a", 0), true);
  assert.equal(store.remember("a", 2_000), true, "expired entries may be reused");

  const bounded = new NonceReplayStore({ maxEntries: 5, ttlMs: 60_000, sweepIntervalMs: 0 });
  for (let index = 0; index < 500; index += 1) {
    bounded.remember(`nonce-${index}`, 0);
  }
  assert.equal(bounded.size, 5, "capacity ceiling is enforced");
});

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

test("config: only a loopback bind address is accepted", () => {
  for (const host of ["127.0.0.1", "127.0.0.53", "::1", "[::1]", "localhost", "LOCALHOST"]) {
    assert.doesNotThrow(() => assertLoopbackHost(host), `${host} is loopback`);
  }
  for (const host of ["0.0.0.0", "10.0.0.5", "example.com", "192.168.1.10", "::"]) {
    assert.throws(() => assertLoopbackHost(host), BrowserControlConfigError, `${host} must be refused`);
  }
});

test("config: a missing or short secret, or a bad port, refuses startup", () => {
  const base = { [ "BROWSER_CONTROL_SECRET" ]: SECRET };
  assert.equal(resolveBrowserControlConfig(base).host, "127.0.0.1");
  assert.equal(resolveBrowserControlConfig(base).port, 7443);
  assert.equal(
    resolveBrowserControlConfig({ ...base, BROWSER_CONTROL_PORT: "9999" }).port,
    9999
  );
  assert.throws(() => resolveBrowserControlConfig({}), /BROWSER_CONTROL_SECRET/);
  assert.throws(
    () => resolveBrowserControlConfig({ BROWSER_CONTROL_SECRET: "short" }),
    /at least 32 characters/
  );
  assert.throws(
    () => resolveBrowserControlConfig({ ...base, BROWSER_CONTROL_HOST: "0.0.0.0" }),
    /loopback/
  );
  for (const port of ["0", "70000", "abc"]) {
    assert.throws(
      () => resolveBrowserControlConfig({ ...base, BROWSER_CONTROL_PORT: port }),
      /TCP port/
    );
  }
});
