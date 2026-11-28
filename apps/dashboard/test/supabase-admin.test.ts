import "./setup";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createSupabaseAdminClient,
  SupabaseAdminConfigurationError,
} from "@/lib/auth/supabase-admin";

// Fake values only. These tests never contact Supabase: every case either
// fails closed during configuration, or constructs a client that is
// inspected structurally without issuing an Admin API call.
const FAKE_URL = "https://example.supabase.co";
const FAKE_SECRET = "test-server-secret";

test("supabase-admin: missing SUPABASE_URL fails closed", () => {
  assert.throws(
    () => createSupabaseAdminClient({ SUPABASE_SERVICE_ROLE_KEY: FAKE_SECRET }),
    (error: unknown) => error instanceof SupabaseAdminConfigurationError
  );
});

test("supabase-admin: missing SUPABASE_SERVICE_ROLE_KEY fails closed", () => {
  assert.throws(
    () => createSupabaseAdminClient({ SUPABASE_URL: FAKE_URL }),
    (error: unknown) => error instanceof SupabaseAdminConfigurationError
  );
});

test("supabase-admin: a completely absent server environment fails closed", () => {
  assert.throws(
    () => createSupabaseAdminClient({}),
    (error: unknown) => error instanceof SupabaseAdminConfigurationError
  );
});

test("supabase-admin: an empty string counts as missing, never as configured", () => {
  for (const env of [
    { SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: FAKE_SECRET },
    { SUPABASE_URL: FAKE_URL, SUPABASE_SERVICE_ROLE_KEY: "" },
  ]) {
    assert.throws(
      () => createSupabaseAdminClient(env),
      (error: unknown) => error instanceof SupabaseAdminConfigurationError,
      "an empty value must not be treated as a configured credential"
    );
  }
});

test("supabase-admin: the configuration error carries the configuration_error code", () => {
  try {
    createSupabaseAdminClient({ SUPABASE_URL: FAKE_URL });
    assert.fail("expected createSupabaseAdminClient to throw");
  } catch (error) {
    assert.ok(error instanceof SupabaseAdminConfigurationError);
    assert.equal(error.code, "configuration_error");
  }
});

test("supabase-admin: both variables present constructs an admin-capable client", () => {
  const client = createSupabaseAdminClient({
    SUPABASE_URL: FAKE_URL,
    SUPABASE_SERVICE_ROLE_KEY: FAKE_SECRET,
  });

  // Structural assertion only — no Admin API call is made here.
  assert.ok(client.auth, "admin client must expose an auth surface");
  assert.equal(typeof client.auth.admin.createUser, "function");
  assert.equal(typeof client.auth.admin.deleteUser, "function");
  assert.equal(typeof client.auth.admin.getUserById, "function");
  assert.equal(typeof client.auth.admin.updateUserById, "function");
});