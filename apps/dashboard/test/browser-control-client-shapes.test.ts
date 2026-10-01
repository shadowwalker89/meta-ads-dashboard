/**
 * Per-route response validation for the Browser Control client.
 *
 * Regression cover for a bug that only showed up against the real service: the
 * shared POST helper validated EVERY response with the `/prepare` shape, so a
 * perfectly good `/verify` body (`verified: true`) and a perfectly good `/close`
 * body were both discarded and reported as `internal_error` — while the service
 * log showed the work succeeding. Every test here feeds the client a body the
 * service actually sends, so a future shared guard cannot creep back in.
 */
import "./setup";
import { test } from "node:test";
import assert from "node:assert/strict";

import { BrowserControlClient } from "@/lib/browser-control-client";

const SECRET = "dashboard-test-secret-of-sufficient-length-01";
const NOW = 1_700_000_000_000;
const PROFILE = "be26b40d-c7f5-46c5-853a-886d44cf9c5c";

/** A client whose stubbed fetch always answers 200 with `body`. */
function clientAnswering(body: unknown): BrowserControlClient {
  return new BrowserControlClient({
    secret: SECRET,
    baseUrl: "http://127.0.0.1:7443",
    fetch: () =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify(body)),
      }),
    now: () => NOW,
    nonce: () => "n".repeat(24),
  });
}

/** The exact body the service sends for a successful verification. */
const VERIFY_OK_BODY = {
  verified: true,
  connectionId: PROFILE,
  pagesInspected: 1,
  handoff: {
    profileId: PROFILE,
    capturedAt: "2026-09-30T22:44:07.226Z",
    expiresAt: "2026-10-01T22:44:07.226Z",
    cookieCount: 19,
    origins: ["https://adsmanager.facebook.com", "https://www.facebook.com"],
  },
};

// ---------------------------------------------------------------------------
// /verify
// ---------------------------------------------------------------------------

test("shapes: a successful /verify body is accepted, not mistaken for malformed", async () => {
  const outcome = await clientAnswering(VERIFY_OK_BODY).verify(PROFILE);
  assert.equal(outcome.ok, true, "a valid verify response must not become internal_error");
  if (!outcome.ok) return;
  assert.equal(outcome.value.verified, true);
  assert.equal(outcome.value.pagesInspected, 1);
  assert.equal(outcome.value.handoff?.cookieCount, 19);
});

test("shapes: verified:false is a normal outcome, not a rejected payload", async () => {
  const outcome = await clientAnswering({
    verified: false,
    connectionId: PROFILE,
    pagesInspected: 0,
  }).verify(PROFILE);
  assert.equal(outcome.ok, true, "not-signed-in must come back as a result the UI can explain");
  if (!outcome.ok) return;
  assert.equal(outcome.value.verified, false);
  assert.equal(outcome.value.pagesInspected, 0);
  assert.equal(outcome.value.handoff, undefined);
});

test("shapes: /verify rejects a non-boolean verified", async () => {
  const outcome = await clientAnswering({ ...VERIFY_OK_BODY, verified: "true" }).verify(PROFILE);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.code, "internal_error");
});

test("shapes: /verify rejects a missing or non-numeric pagesInspected", async () => {
  for (const pagesInspected of [undefined, "1", null, Number.NaN]) {
    const body: Record<string, unknown> = { ...VERIFY_OK_BODY };
    if (pagesInspected === undefined) delete body.pagesInspected;
    else body.pagesInspected = pagesInspected;
    const outcome = await clientAnswering(body).verify(PROFILE);
    assert.equal(outcome.ok, false, `pagesInspected=${String(pagesInspected)} must be rejected`);
  }
});

test("shapes: /verify accepts a handoff-less verified:true", async () => {
  const outcome = await clientAnswering({
    verified: true,
    connectionId: PROFILE,
    pagesInspected: 1,
  }).verify(PROFILE);
  assert.equal(outcome.ok, true);
  if (outcome.ok) assert.equal(outcome.value.handoff, undefined);
});

// ---------------------------------------------------------------------------
// The descriptor must stay a descriptor
// ---------------------------------------------------------------------------

test("shapes: a handoff descriptor carrying raw session material is rejected", async () => {
  // The whole point of the descriptor is that cookies, origins and IndexedDB keys
  // stay inside Browser Control. A response that grows payload fields is a
  // contract violation and must fail loudly rather than widen what the Dashboard
  // is willing to read.
  const leaky = {
    ...VERIFY_OK_BODY,
    handoff: {
      ...VERIFY_OK_BODY.handoff,
      cookies: [{ name: "c_user_id", value: "secret-value" }],
    },
  };
  const outcome = await clientAnswering(leaky).verify(PROFILE);
  assert.equal(outcome.ok, false, "a descriptor with payload must not be accepted");
  if (!outcome.ok) assert.equal(outcome.code, "internal_error");
});

test("shapes: a handoff descriptor with malformed inner fields is rejected", async () => {
  const broken = [
    { ...VERIFY_OK_BODY.handoff, profileId: 42 },
    { ...VERIFY_OK_BODY.handoff, capturedAt: 1 },
    { ...VERIFY_OK_BODY.handoff, cookieCount: "19" },
    { ...VERIFY_OK_BODY.handoff, origins: "https://adsmanager.facebook.com" },
    { ...VERIFY_OK_BODY.handoff, origins: ["ok", 7] },
  ];
  for (const handoff of broken) {
    const outcome = await clientAnswering({ ...VERIFY_OK_BODY, handoff }).verify(PROFILE);
    assert.equal(outcome.ok, false, `descriptor ${JSON.stringify(handoff)} must be rejected`);
  }
});

test("shapes: a null handoff is rejected, but an absent one is fine", async () => {
  const nulled = await clientAnswering({ ...VERIFY_OK_BODY, handoff: null }).verify(PROFILE);
  assert.equal(nulled.ok, false);
  const absent = await clientAnswering({
    verified: true,
    connectionId: PROFILE,
    pagesInspected: 1,
  }).verify(PROFILE);
  assert.equal(absent.ok, true);
});

// ---------------------------------------------------------------------------
// /close — previously validated against the /prepare shape and so always failed
// ---------------------------------------------------------------------------

test("shapes: a /close body is accepted on its own terms, not /prepare's", async () => {
  const outcome = await clientAnswering({ connectionId: PROFILE }).close(PROFILE);
  assert.equal(outcome.ok, true, "close must not require a viewer grant or credential");
  if (outcome.ok) assert.equal(outcome.value.connectionId, PROFILE);
});

test("shapes: /close still rejects a body with no connection id", async () => {
  const outcome = await clientAnswering({ closed: true }).close(PROFILE);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.code, "internal_error");
});

// ---------------------------------------------------------------------------
// Guards must stay route-specific
// ---------------------------------------------------------------------------

test("shapes: the /prepare shape still rejects a body missing viewer and credential", async () => {
  // Guards must not have been loosened into "any object with a connectionId".
  const outcome = await clientAnswering({ connectionId: PROFILE, reused: false }).prepare(PROFILE);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.code, "internal_error");
});

test("shapes: a /prepare body is still fully accepted", async () => {
  const outcome = await clientAnswering({
    connectionId: PROFILE,
    reused: true,
    viewer: { grant: "v", expiresAt: "2026-09-30T23:00:00.000Z", path: "/ws/x" },
    credential: { vncPassword: "pw" },
  }).prepare(PROFILE);
  assert.equal(outcome.ok, true);
});

test("shapes: /verify's required fields are not satisfied by a /close body", async () => {
  // The asymmetry is intentional and worth pinning: `/verify` demands the fields
  // it acts on (`verified`, `pagesInspected`), so a close body cannot stand in
  // for it. `/close` reads only `connectionId` and returns nothing sensitive, so
  // it does not need to be equally strict about extra keys.
  const closeOnVerify = await clientAnswering({ connectionId: PROFILE }).verify(PROFILE);
  assert.equal(closeOnVerify.ok, false, "a close body is not a valid verify body");

  const verifyOnClose = await clientAnswering(VERIFY_OK_BODY).close(PROFILE);
  assert.equal(verifyOnClose.ok, true, "close only needs a connection id, and ignores the rest");
});

test("shapes: a non-JSON response is reported as an internal error, not thrown", async () => {
  const client = new BrowserControlClient({
    secret: SECRET,
    baseUrl: "http://127.0.0.1:7443",
    fetch: () =>
      Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve("<html>oops</html>") }),
    now: () => NOW,
    nonce: () => "n".repeat(24),
  });
  const outcome = await client.verify(PROFILE);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.code, "internal_error");
});