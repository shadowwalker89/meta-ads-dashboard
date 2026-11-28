import "./setup";
import { test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { middleware } from "@/middleware";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  openDatabase,
  runMigrations,
  SqliteAdminAssignmentRepository,
  SqliteClientRepository,
  SqlitePackageRepository,
  SqliteUserRepository,
} from "@repo/database";
import type { Package, User } from "@repo/shared";
import { resolveCurrentUser } from "@/lib/auth";
import { authenticateActiveUser } from "@/lib/auth/login";
import { resolveAuthProviderName } from "@/lib/auth/config";
import {
  MockAuthProvider,
  MockAuthUserMapper,
  createMockAuthProvider,
} from "@/lib/auth/mock";
import {
  SupabaseAuthProvider,
  SupabaseAuthUserMapper,
} from "@/lib/auth/supabase";
import {
  parseMockSession,
  serializeMockSession,
  type MockSessionStore,
} from "@/lib/mock-auth";
import {
  accessibleClientIds,
  requireClientAccess,
  requireUser,
} from "@/lib/access";
import { loginFailureMessage } from "@/lib/auth/login";

type Db = ReturnType<typeof openDatabase>;

const APP_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");

class InMemoryStore implements MockSessionStore {
  private value: { userId: string } | null = null;
  async get() {
    return this.value;
  }
  async set(payload: { userId: string }) {
    this.value = payload;
  }
  async delete() {
    this.value = null;
  }
}

class FakeUsers {
  constructor(private readonly users: User[]) {}
  async findByEmail(email: string): Promise<User | null> {
    return this.users.find((user) => user.email === email) ?? null;
  }
  async findByNormalizedEmail(email: string): Promise<User | null> {
    const normalized = email.trim().toLowerCase();
    return (
      this.users.find((user) => user.email.trim().toLowerCase() === normalized) ??
      null
    );
  }
}

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: "u-1",
    role: "client",
    fullName: "User",
    email: "user@example.com",
    clientId: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

function createTestDb(): Db {
  const db = openDatabase(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

async function createPackage(db: Db, code = "gold"): Promise<Package> {
  return new SqlitePackageRepository(db).create({
    name: "Gold",
    description: "Gold plan",
    code,
    collectionFrequency: 1,
    maxAdAccounts: null,
    maxCampaigns: null,
    retentionDays: null,
    defaultVisibleKpis: [],
    features: { charts: false, dataExport: false, advancedReporting: false },
    pricingDefaults: {},
    metricThresholds: {},
  });
}

async function createClient(
  db: Db,
  packageId: string,
  name: string
): Promise<{ id: string }> {
  return new SqliteClientRepository(db).create({
    name,
    businessType: "General",
    contactEmail: `${name}@example.com`,
    packageId,
    isActive: true,
  });
}

function isForbidden(error: unknown): boolean {
  return (
    error instanceof Error &&
    "kind" in error &&
    (error as { kind?: string }).kind === "forbidden"
  );
}

test("auth-boundary: authenticated identity maps to the correct application User", async () => {
  const users = new FakeUsers([
    makeUser({
      id: "su-1",
      role: "super_admin",
      fullName: "Super Admin",
      email: "superadmin@example.com",
    }),
    makeUser({
      id: "cu-1",
      role: "client",
      fullName: "Client 1 User",
      email: "client1user@example.com",
      clientId: "c-1",
    }),
  ]);
  const store = new InMemoryStore();
  const provider = new MockAuthProvider({ store, users });
  const mapper = new MockAuthUserMapper(users);

  const session = await provider.signIn({ email: "superadmin@example.com" });
  assert.equal(session.identity.id, "superadmin@example.com");
  assert.equal(session.identity.provider, "mock");

  const user = await resolveCurrentUser({ provider, mapper });
  assert.ok(user);
  assert.equal(user.id, "su-1");
  assert.equal(user.role, "super_admin");
  assert.equal(user.fullName, "Super Admin");
});

test("auth-boundary: unknown identity is rejected at sign-in", async () => {
  const users = new FakeUsers([makeUser({ email: "known@example.com" })]);
  const provider = new MockAuthProvider({ store: new InMemoryStore(), users });

  await assert.rejects(
    () => provider.signIn({ email: "ghost@example.com" }),
    /Unknown user/
  );
  // A failed sign-in must not leave a session behind.
  assert.equal(await provider.getSession(), null);
});

test("auth-boundary: role comes from the application User, not the cookie", async () => {
  const admin = makeUser({
    id: "ad-1",
    role: "admin",
    email: "admin1@example.com",
  });
  const users = new FakeUsers([admin]);
  const store = new InMemoryStore();
  const provider = new MockAuthProvider({ store, users });
  const mapper = new MockAuthUserMapper(users);

  await provider.signIn({ email: "admin1@example.com" });

  // The cookie payload carries ONLY the identity handle — no role,
  // no clientId, nothing forgeable into authorization.
  const payload = await store.get();
  assert.deepEqual(payload, { userId: "admin1@example.com" });
  const serialized = serializeMockSession({ userId: "admin1@example.com" });
  assert.deepEqual(JSON.parse(serialized), { userId: "admin1@example.com" });
  assert.deepEqual(parseMockSession(serialized), {
    userId: "admin1@example.com",
  });
  // A tampered cookie smuggling extra claims is rejected as signed out.
  assert.equal(
    parseMockSession(
      JSON.stringify({ userId: "admin1@example.com", role: "super_admin" })
    ),
    null
  );
  assert.equal(parseMockSession("{not json"), null);

  const user = await resolveCurrentUser({ provider, mapper });
  assert.ok(user);
  assert.equal(user.role, "admin");
  assert.equal(user.id, "ad-1");
});

test("auth-boundary: client can access only their own client via access.ts", async () => {
  const db = createTestDb();
  const pkg = await createPackage(db);
  const c1 = await createClient(db, pkg.id, "Client One");
  const c2 = await createClient(db, pkg.id, "Client Two");
  await new SqliteUserRepository(db).create({
    role: "client",
    fullName: "Client 1 User",
    email: "client1user@example.com",
    clientId: c1.id,
  });
  const users = new SqliteUserRepository(db);
  const provider = new MockAuthProvider({
    store: new InMemoryStore(),
    users,
  });
  const mapper = new MockAuthUserMapper(users);
  await provider.signIn({ email: "client1user@example.com" });

  const user = await resolveCurrentUser({ provider, mapper });
  assert.ok(user);
  assert.equal(user.role, "client");

  await requireClientAccess(user, c1.id, db);
  assert.deepEqual(await accessibleClientIds(user, db), [c1.id]);
  await assert.rejects(
    () => requireClientAccess(user, c2.id, db),
    isForbidden
  );

  db.close();
});

test("auth-boundary: admin can access only assigned clients", async () => {
  const db = createTestDb();
  const pkg = await createPackage(db);
  const c1 = await createClient(db, pkg.id, "Client One");
  const c2 = await createClient(db, pkg.id, "Client Two");
  const adminRow = await new SqliteUserRepository(db).create({
    role: "admin",
    fullName: "Admin 1",
    email: "admin1@example.com",
    clientId: null,
  });
  await new SqliteAdminAssignmentRepository(db).assign(adminRow.id, c1.id);
  const users = new SqliteUserRepository(db);
  const provider = new MockAuthProvider({
    store: new InMemoryStore(),
    users,
  });
  const mapper = new MockAuthUserMapper(users);
  await provider.signIn({ email: "admin1@example.com" });

  const user = await resolveCurrentUser({ provider, mapper });
  assert.ok(user);
  assert.equal(user.role, "admin");

  await requireClientAccess(user, c1.id, db);
  assert.deepEqual(await accessibleClientIds(user, db), [c1.id]);
  await assert.rejects(
    () => requireClientAccess(user, c2.id, db),
    isForbidden
  );

  db.close();
});

test("auth-boundary: super_admin is unrestricted via access.ts", async () => {
  const db = createTestDb();
  const pkg = await createPackage(db);
  const c1 = await createClient(db, pkg.id, "Client One");
  const c2 = await createClient(db, pkg.id, "Client Two");
  await new SqliteUserRepository(db).create({
    role: "super_admin",
    fullName: "Super Admin",
    email: "superadmin@example.com",
    clientId: null,
  });
  const users = new SqliteUserRepository(db);
  const provider = new MockAuthProvider({
    store: new InMemoryStore(),
    users,
  });
  const mapper = new MockAuthUserMapper(users);
  await provider.signIn({ email: "superadmin@example.com" });

  const user = await resolveCurrentUser({ provider, mapper });
  assert.ok(user);
  assert.equal(user.role, "super_admin");

  await requireClientAccess(user, c1.id, db);
  await requireClientAccess(user, c2.id, db);
  const accessible = (await accessibleClientIds(user, db)).sort();
  assert.deepEqual(accessible, [c1.id, c2.id].sort());

  db.close();
});

test("auth-boundary: mock middleware does not require Supabase configuration", async () => {
  const originalEnv = { ...process.env };
  try {
    (process.env as Record<string, string>).NODE_ENV = "test";
    (process.env as Record<string, string>).AUTH_PROVIDER = "mock";
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;

    const request = new NextRequest("http://localhost/dashboard", {
      headers: { cookie: "mock-session=%7B%22userId%22%3A%22user%40example.com%22%7D" },
    });
    const response = await middleware(request);

    assert.notEqual(response.status, 307);
    assert.notEqual(response.headers.get("location"), "http://localhost/login");
  } finally {
    Object.assign(process.env, originalEnv);
  }
});

test("auth-boundary: unauthenticated mock dashboard request continues instead of redirecting", async () => {
  const originalEnv = { ...process.env };
  try {
    (process.env as Record<string, string>).NODE_ENV = "test";
    (process.env as Record<string, string>).AUTH_PROVIDER = "mock";

    const request = new NextRequest("https://crm.example.invalid/dashboard");
    const response = await middleware(request);

    // The middleware runtime cannot emit a relative Location, so the
    // login redirect is owned by the dashboard App Router layout.
    assert.notEqual(response.status, 307);
    assert.equal(response.headers.get("location"), null);
  } finally {
    Object.assign(process.env, originalEnv);
  }
});

test("auth-boundary: supabase misconfiguration continues instead of redirecting", async () => {
  const originalEnv = { ...process.env };
  try {
    (process.env as Record<string, string>).NODE_ENV = "test";
    (process.env as Record<string, string>).AUTH_PROVIDER = "supabase";
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;

    const request = new NextRequest("https://crm.example.invalid/dashboard");
    const response = await middleware(request);

    assert.notEqual(response.status, 307);
    assert.equal(response.headers.get("location"), null);
  } finally {
    Object.assign(process.env, originalEnv);
  }
});

test("auth-boundary: unauthenticated supabase request refreshes the session and continues", async () => {
  const originalEnv = { ...process.env };
  try {
    (process.env as Record<string, string>).NODE_ENV = "test";
    (process.env as Record<string, string>).AUTH_PROVIDER = "supabase";
    (process.env as Record<string, string>).SUPABASE_URL = "https://example.supabase.co";
    (process.env as Record<string, string>).SUPABASE_ANON_KEY = "test-anon-key";

    const request = new NextRequest("https://crm.example.invalid/dashboard");
    const response = await middleware(request);

    // No login redirect here: getUser() still runs (session refresh), and
    // the request continues to the dashboard layout, which fails closed.
    assert.notEqual(response.status, 307);
    assert.equal(response.headers.get("location"), null);
  } finally {
    Object.assign(process.env, originalEnv);
  }
});

test("auth-boundary: dashboard layout owns the unauthenticated redirect", async () => {
  const source = readFileSync(
    join(fileURLToPath(import.meta.url), "..", "..", "app", "(dashboard)", "layout.tsx"),
    "utf8"
  );

  assert.match(source, /if \(!user\) \{\s*redirect\("\/login"\);/);
});

test("auth-boundary: mock provider is the dev/test default", () => {
  assert.equal(resolveAuthProviderName({ NODE_ENV: "development" }), "mock");
  assert.equal(resolveAuthProviderName({ NODE_ENV: "test" }), "mock");
  assert.equal(resolveAuthProviderName({}), "mock");
  assert.equal(resolveAuthProviderName({ AUTH_PROVIDER: "mock" }), "mock");
  assert.throws(() => resolveAuthProviderName({ AUTH_PROVIDER: "bogus" }), /Unknown AUTH_PROVIDER/);
});

test("auth-boundary: production cannot silently fall back to mock", () => {
  // No AUTH_PROVIDER at all in production -> throw, never default to mock.
  assert.throws(() => resolveAuthProviderName({ NODE_ENV: "production" }));
  // Explicitly asking for mock in production -> throw.
  assert.throws(() =>
    resolveAuthProviderName({ NODE_ENV: "production", AUTH_PROVIDER: "mock" })
  );
  // Supabase is the only production-allowed provider.
  assert.equal(
    resolveAuthProviderName({
      NODE_ENV: "production",
      AUTH_PROVIDER: "supabase",
    }),
    "supabase"
  );
});

test("auth-boundary: Supabase provider requires configuration and password", async () => {
  assert.throws(
    () => new SupabaseAuthProvider({}),
    /SUPABASE_URL \/ SUPABASE_ANON_KEY/
  );
  const provider = new SupabaseAuthProvider({
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_ANON_KEY: "anon-key",
  });
  await assert.rejects(
    () => provider.signIn({ email: "a@b.com" }),
    /Password is required/
  );
});

test("auth-boundary: Supabase provider signs in, reads sessions, and signs out", async () => {
  const calls: string[] = [];
  const fakeClient = {
    auth: {
      async signInWithPassword(input: { email: string; password: string }) {
        calls.push(`signIn:${input.email}:${input.password}`);
        return { data: { user: { id: "supabase-user" } }, error: null };
      },
      async getUser() {
        calls.push("getUser");
        return { data: { user: { id: "supabase-user" } }, error: null };
      },
      async signOut() {
        calls.push("signOut");
        return { error: null };
      },
    },
  };
  const provider = new SupabaseAuthProvider(
    {
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_ANON_KEY: "anon-key",
    },
    async () => fakeClient
  );

  assert.deepEqual(
    await provider.signIn({ email: "user@example.com", password: "password" }),
    { identity: { id: "supabase-user", provider: "supabase" } }
  );
  assert.deepEqual(await provider.getSession(), {
    identity: { id: "supabase-user", provider: "supabase" },
  });
  await provider.signOut();
  assert.deepEqual(calls, [
    "signIn:user@example.com:password",
    "getUser",
    "signOut",
  ]);
});

test("auth-boundary: Supabase sign-in errors are rejected", async () => {
  const provider = new SupabaseAuthProvider(
    {
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_ANON_KEY: "anon-key",
    },
    async () => ({
      auth: {
        async signInWithPassword() {
          return {
            data: { user: null },
            error: { message: "Invalid login credentials" },
          };
        },
        async getUser() {
          return { data: { user: null }, error: null };
        },
        async signOut() {
          return { error: null };
        },
      },
    })
  );

  await assert.rejects(
    () => provider.signIn({ email: "user@example.com", password: "wrong" }),
    /Invalid login credentials/
  );
  assert.equal(await provider.getSession(), null);
});

test("auth-boundary: Supabase identity maps through auth_id", async () => {
  const user = makeUser({ id: "app-user", email: "user@example.com" });
  const mapper = new SupabaseAuthUserMapper({
    async findByAuthId(authId: string) {
      return authId === "supabase-user" ? user : null;
    },
    async findByNormalizedEmail() {
      return null;
    },
    async setAuthId() {
      return true;
    },
  });

  assert.equal(await mapper.findByAuthId("supabase-user"), user);
  assert.equal(await mapper.findByAuthId("orphan"), null);

  let linkedAuthId: string | null = null;
  const linkingMapper = new SupabaseAuthUserMapper(
    {
      async findByAuthId() {
        return null;
      },
      async findByNormalizedEmail(email: string) {
        return email.trim().toLowerCase() === user.email ? user : null;
      },
      async setAuthId(_id: string, authId: string | null) {
        linkedAuthId = authId;
        return true;
      },
    },
    { allowEmailFallback: true, persistEmailLink: true }
  );
  assert.equal(await linkingMapper.findByAuthId("new-supabase-user", user.email), user);
  assert.equal(linkedAuthId, "new-supabase-user");
});

test("auth-boundary: no auth session secret reaches client components", () => {
  const clientFiles = [
    "components/layout/sidebar.tsx",
    "components/layout/topbar.tsx",
    "components/layout/mobile-nav.tsx",
  ];
  for (const file of clientFiles) {
    const source = readFileSync(resolve(APP_DIR, file), "utf8");
    assert.ok(
      !/@\/lib\/(auth|mock-auth)/.test(source),
      `${file} must not import server-side auth code`
    );
    assert.ok(
      !/SUPABASE_ANON_KEY|SERVICE_ROLE|service-role|MOCK_SESSION_COOKIE/.test(
        source
      ),
      `${file} must not reference auth secrets or the session cookie`
    );
  }
});

test("auth-boundary: an orphaned identity is rejected, never authorized anonymously", async () => {
  const users = new FakeUsers([makeUser({ email: "known@example.com" })]);
  const store = new InMemoryStore();
  const provider = new MockAuthProvider({ store, users });
  const mapper = new MockAuthUserMapper(users);

  // Simulate a stale/foreign cookie whose identity has no User row.
  await store.set({ userId: "orphan@example.com" });

  await assert.rejects(
    () => resolveCurrentUser({ provider, mapper }),
    /no matching application User/
  );
});

test("auth-boundary: login permits active users and redirects through the existing success path", async () => {
  const user = makeUser({ email: "active@example.com", isActive: true });
  const users = new FakeUsers([user]);
  const store = new InMemoryStore();
  const provider = new MockAuthProvider({ store, users });
  const mapper = new MockAuthUserMapper(users);

  assert.equal(
    await authenticateActiveUser(provider, mapper, {
      email: "active@example.com",
    }),
    null
  );
  assert.equal((await provider.getSession())?.identity.id, "active@example.com");
  assert.equal((await mapper.findByAuthId("active@example.com"))?.id, user.id);
});

test("auth-boundary: inactive authenticated user is signed out and rejected at login", async () => {
  const users = new FakeUsers([
    makeUser({ email: "inactive@example.com", isActive: false }),
  ]);
  const provider = new MockAuthProvider({ store: new InMemoryStore(), users });
  const mapper = new MockAuthUserMapper(users);

  assert.equal(
    await authenticateActiveUser(provider, mapper, {
      email: "inactive@example.com",
    }),
    "inactive_account"
  );
  assert.equal(await provider.getSession(), null);
  assert.equal(
    loginFailureMessage("inactive_account", "en"),
    "Your account is inactive. Please contact an administrator."
  );
  assert.equal(
    loginFailureMessage("inactive_account", "fa"),
    "حساب کاربری شما غیرفعال است. لطفاً با مدیر سیستم تماس بگیرید."
  );
  await assert.rejects(() => requireUser(async () => null), {
    kind: "unauthenticated",
  });
});

test("auth-boundary: invalid credentials retain generic failure and no session", async () => {
  const users = new FakeUsers([makeUser({ email: "known@example.com" })]);
  const provider = new MockAuthProvider({ store: new InMemoryStore(), users });
  const mapper = new MockAuthUserMapper(users);

  assert.equal(
    await authenticateActiveUser(provider, mapper, {
      email: "unknown@example.com",
    }),
    "invalid_credentials"
  );
  assert.equal(await provider.getSession(), null);
  assert.equal(
    loginFailureMessage("invalid_credentials", "en"),
    "Email or password is incorrect."
  );
  assert.equal(
    loginFailureMessage("invalid_credentials", "fa"),
    "ایمیل یا رمز عبور نادرست است."
  );
});

test("auth-boundary: an inactive Application User is rejected at resolution, not silently returned", async () => {
  const users = new FakeUsers([
    makeUser({ email: "active@example.com", isActive: true }),
    makeUser({ email: "inactive@example.com", isActive: false }),
  ]);
  const store = new InMemoryStore();
  const provider = new MockAuthProvider({ store, users });
  const mapper = new MockAuthUserMapper(users);

  // Active user continues to resolve normally.
  await provider.signIn({ email: "active@example.com" });
  const activeUser = await resolveCurrentUser({ provider, mapper });
  assert.ok(activeUser);
  assert.equal(activeUser.email, "active@example.com");

  // Inactive user is rejected: resolveCurrentUser returns null, so
  // requireUser() throws AccessError("unauthenticated") and
  // requirePageAccess() redirects to /login. The existing access
  // boundary handles the null result without any new error type.
  await provider.signIn({ email: "inactive@example.com" });
  const inactiveUser = await resolveCurrentUser({ provider, mapper });
  assert.equal(inactiveUser, null);
});

test("auth-boundary: mock provider never opens SQLite in supabase mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "mock-auth-"));
  const dbPath = join(dir, "app.db");
  const originalPath = process.env.DATABASE_PATH;
  const originalProvider = process.env.DATABASE_PROVIDER;
  try {
    process.env.DATABASE_PATH = dbPath;
    process.env.DATABASE_PROVIDER = "supabase";

    // The default user repository now comes from the provider seam, so
    // construction resolves the provider instead of eagerly opening
    // SQLite. Without DATABASE_URL the PG handle refuses to open — the
    // important part is that SQLite is never touched first.
    assert.throws(
      () => createMockAuthProvider({ store: new InMemoryStore() }),
      (error: unknown) =>
        error instanceof Error && /DATABASE_URL/.test(error.message)
    );

    assert.equal(
      existsSync(dbPath),
      false,
      "SQLite database file must not be created by mock auth in supabase mode"
    );
  } finally {
    if (originalPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = originalPath;
    if (originalProvider === undefined) delete process.env.DATABASE_PROVIDER;
    else process.env.DATABASE_PROVIDER = originalProvider;
    rmSync(dir, { recursive: true, force: true });
  }
});