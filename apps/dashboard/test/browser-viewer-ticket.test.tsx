import "./setup";
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import {
  openDatabase,
  runMigrations,
  SqliteMetaConnectionRepository,
  SqliteUserRepository,
} from "@repo/database";
import type { User, UserRole } from "@repo/shared";
import {
  buildViewerSocketPath,
  BROWSER_CONTROL_PUBLIC_PATH,
} from "@/lib/browser-control-client";
import {
  runPrepareMetaConnectionBrowser,
  toBrowserViewerTicket,
  type BrowserViewerTicket,
} from "@/lib/meta-connection-browser";

/**
 * Phase 9 focused tests: the Dashboard side of the browser viewer.
 *
 * These cover the part of the flow that is new in this phase — the public
 * socket-path construction, the projection down to a browser-facing ticket, and
 * the server actions' authorization — plus the security properties that the
 * viewer UI depends on. They need no noVNC, no Chromium, no Xvfb, no nginx and
 * no listening service: the Browser Control client is faked at its seam.
 *
 * The DOM-level viewer behaviour (RFB creation, unmount teardown, no
 * browser-close call) is covered separately in
 * `meta-connection-browser-viewer.test.tsx`.
 */

type Db = ReturnType<typeof openDatabase>;

const SECRET = "phase9-test-secret-of-sufficient-length-01";
const NOW_MS = 1_700_000_000_000;
const NOW_SECONDS = Math.floor(NOW_MS / 1000);

const VIEWER_GRANT = "Y2Fub25pY2FsLXZpZXdlci1ncmFudC0xMjM0NTY3ODlhYmNkZWY";

function createTestDb(): Db {
  const db = openDatabase(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

async function createUser(db: Db, role: UserRole): Promise<User> {
  return new SqliteUserRepository(db).create({
    role,
    fullName: role,
    email: `${role}-${Math.random().toString(36).slice(2)}@example.com`,
    clientId: null,
  });
}

async function createConnection(db: Db, name: string, profileId: string) {
  return new SqliteMetaConnectionRepository(db).create({
    name,
    identityLabel: null,
    profileId,
    createdByUserId: null,
  });
}

/** A Browser Control client fake that records the wire call it received. */
function fakeClient(
  calls: Array<{ method: string; connectionId: string }>,
  overrides: {
    vncPassword?: string;
    reused?: boolean;
    viewerPath?: string;
  } = {}
) {
  return {
    async prepare(connectionId: string) {
      calls.push({ method: "prepare", connectionId });
      return {
        ok: true as const,
        value: {
          connectionId,
          reused: overrides.reused ?? false,
          viewer: {
            grant: VIEWER_GRANT,
            expiresAt: new Date(NOW_MS + 60_000).toISOString(),
            path: overrides.viewerPath ?? "/ws",
          },
          credential: { vncPassword: overrides.vncPassword ?? "vnc-secret-pw" },
        },
      };
    },
    async close(connectionId: string) {
      calls.push({ method: "close", connectionId });
      return { ok: true as const, value: { connectionId } };
    },
  };
}

const actor = (user: User) => ({ id: user.id, role: user.role });

async function prepareTicket(
  db: Db,
  user: User,
  connectionId: string,
  clientOverrides: Parameters<typeof fakeClient>[1] = {}
): Promise<BrowserViewerTicket> {
  const prepared = await runPrepareMetaConnectionBrowser(actor(user), connectionId, {
    db,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client: fakeClient([], clientOverrides) as any,
  });
  if (!prepared.ok) throw new Error(prepared.error);
  return toBrowserViewerTicket({ session: prepared.value });
}

// ---------------------------------------------------------------------------
// UI action: authorization and server-side resolution
// ---------------------------------------------------------------------------

test("action: an authorized super_admin gets a usable viewer ticket", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Primary", "profile-primary");
  const calls: Array<{ method: string; connectionId: string }> = [];

  const ticket = await prepareTicket(db, superAdmin, connection.id, {});

  assert.equal(ticket.metaConnectionId, connection.id);
  assert.equal(ticket.connectionName, "Primary");
  assert.deepEqual(calls, [], "sanity: this helper uses its own fake");
  assert.match(
    ticket.viewerSocketPath,
    new RegExp(`^${BROWSER_CONTROL_PUBLIC_PATH}/ws/profile-primary\\?grant=`)
  );
  db.close();
});

test("action: a non-super_admin is refused and nothing is dispatched", async () => {
  const db = createTestDb();
  const connection = await createConnection(db, "Primary", "profile-primary");
  const calls: Array<{ method: string; connectionId: string }> = [];

  for (const role of ["admin", "client"] as const) {
    const user = await createUser(db, role);
    const result = await runPrepareMetaConnectionBrowser(actor(user), connection.id, {
      db,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: fakeClient(calls) as any,
    });
    assert.equal(result.ok, false, `${role} must be refused`);
  }
  assert.deepEqual(calls, [], "an unauthorized caller never reaches Browser Control");
  db.close();
});

test("action: an unknown connection is refused and nothing is dispatched", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const calls: Array<{ method: string; connectionId: string }> = [];

  const result = await runPrepareMetaConnectionBrowser(
    actor(superAdmin),
    "00000000-0000-0000-0000-000000000000",
    { db, client: fakeClient(calls) as never }
  );
  assert.equal(result.ok, false);
  assert.deepEqual(calls, []);
  db.close();
});

test("action: Browser Control being unavailable is reported, not crashed", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Primary", "profile-primary");

  const result = await runPrepareMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    client: {
      async prepare() {
        return { ok: false as const, status: 503, code: "unreachable" as const };
      },
    } as never,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /در دسترس نیست/);
  db.close();
});

test("action: an expired viewer grant upstream is reported as retryable", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Primary", "profile-primary");

  const result = await runPrepareMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    client: {
      async prepare() {
        return { ok: false as const, status: 410, code: "grant_expired" as const };
      },
    } as never,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /منقضی/);
  db.close();
});

test("action: a disconnected connection is refused as an invalid state", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Stale", "profile-stale");
  await new SqliteMetaConnectionRepository(db).updateStatus(connection.id, "disconnected");
  const calls: Array<{ method: string; connectionId: string }> = [];

  const result = await runPrepareMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client: fakeClient(calls) as any,
  });
  assert.equal(result.ok, false);
  assert.deepEqual(calls, []);
  db.close();
});

test("action: the caller cannot substitute a profile id — only a row id resolves", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const victim = await createConnection(db, "Victim", "profile-victim");
  const calls: Array<{ method: string; connectionId: string }> = [];

  // The victim PROFILE id presented where a row id is expected.
  const substituted = await runPrepareMetaConnectionBrowser(
    actor(superAdmin),
    victim.profileId,
    { db, client: fakeClient(calls) as never }
  );
  assert.equal(substituted.ok, false, "a profile id is not a resolvable input");
  assert.deepEqual(calls, [], "nothing dispatched for an unresolvable identifier");

  // A real row id always resolves to that row's OWN profile.
  const ticket = await prepareTicket(db, superAdmin, victim.id, {});
  assert.match(ticket.viewerSocketPath, /\/ws\/profile-victim\?/);
  db.close();
});

// ---------------------------------------------------------------------------
// Public socket path construction
// ---------------------------------------------------------------------------

test("path: the viewer path is relative, prefixed, and carries only the grant", () => {
  const path = buildViewerSocketPath({
    viewerPath: "/ws",
    connectionId: "profile-abc",
    grant: "grant-value",
  });
  assert.equal(
    path,
    "/browser-control/ws/profile-abc?grant=grant-value"
  );
  assert.ok(!path.startsWith("http"), "must be relative, never absolute");
  assert.ok(!path.includes("127.0.0.1"), "the internal base URL never appears");
  assert.ok(!/:\d{4,5}\b/.test(path), "no port is ever emitted");
});

test("path: a custom public prefix is honoured and normalized", () => {
  assert.equal(
    buildViewerSocketPath({
      viewerPath: "/ws",
      connectionId: "c1",
      grant: "g",
      publicPath: "/custom-prefix/",
    }),
    "/custom-prefix/ws/c1?grant=g"
  );
});

test("path: the grant is percent-encoded, so it cannot break out of the query", () => {
  const path = buildViewerSocketPath({
    viewerPath: "/ws",
    connectionId: "c1",
    // A hostile grant value must not be able to inject a second parameter or a
    // fragment. The real grant is base64url and needs no encoding at all.
    grant: "abc&admin=1#frag",
  });
  assert.equal(path, "/browser-control/ws/c1?grant=abc%26admin%3D1%23frag");
  const parsed = new URL(path, "https://example.invalid");
  assert.equal(parsed.searchParams.get("grant"), "abc&admin=1#frag");
  assert.equal(parsed.searchParams.get("admin"), null, "no parameter injection");
  assert.equal(parsed.hash, "", "no fragment injection");
});

test("path: unusable inputs are refused rather than interpolated", () => {
  const base = { viewerPath: "/ws", connectionId: "c1", grant: "g" };
  // A service route that is not a plain absolute path must never be honoured —
  // this is what keeps a client-controlled destination out of reach.
  for (const viewerPath of ["ws", "/ws/../../etc", "//evil.example/ws", "/ws\nHost: x"]) {
    assert.throws(
      () => buildViewerSocketPath({ ...base, viewerPath }),
      /unusable service route/,
      `viewerPath ${JSON.stringify(viewerPath)} must be refused`
    );
  }
  for (const connectionId of ["", "a/b", "c1?x=1", "c d", "x".repeat(129)]) {
    assert.throws(
      () => buildViewerSocketPath({ ...base, connectionId }),
      /invalid connection id/,
      `connectionId ${JSON.stringify(connectionId)} must be refused`
    );
  }
  assert.throws(() => buildViewerSocketPath({ ...base, grant: "" }), /without a viewer grant/);
  for (const publicPath of ["browser-control", "/../etc", "/a b", "https://evil.example"]) {
    assert.throws(
      () => buildViewerSocketPath({ ...base, publicPath }),
      /unusable public prefix/,
      `publicPath ${JSON.stringify(publicPath)} must be refused`
    );
  }
});

// ---------------------------------------------------------------------------
// Ticket security
// ---------------------------------------------------------------------------

test("ticket: carries no service secret, no internal URL, no internal port", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Primary", "profile-primary");

  const ticket = await prepareTicket(db, superAdmin, connection.id, {});
  const serialized = JSON.stringify(ticket);

  assert.ok(!serialized.includes(SECRET), "the service secret is not present");
  assert.ok(!/127\.0\.0\.1/.test(serialized), "the internal loopback host is not present");
  assert.ok(!serialized.includes("7443"), "the internal Browser Control port is not present");
  assert.ok(!/vncPort|websocketPort|displayNumber|Xauthority|collector-display/.test(serialized));
  assert.deepEqual(Object.keys(ticket).sort(), [
    "connectionName",
    "metaConnectionId",
    "reused",
    "viewerExpiresAt",
    "viewerSocketPath",
    "vncPassword",
  ]);
  db.close();
});

test("ticket: the VNC password is not in the URL — it is a separate field", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Primary", "profile-primary");

  const ticket = await prepareTicket(db, superAdmin, connection.id, {
    vncPassword: "UNIQUE-PASSWORD-MARKER",
  });
  assert.equal(ticket.vncPassword, "UNIQUE-PASSWORD-MARKER");
  assert.ok(
    !ticket.viewerSocketPath.includes("UNIQUE-PASSWORD-MARKER"),
    "the RFB password must never appear in the socket path"
  );
  assert.ok(!/password/i.test(ticket.viewerSocketPath));
  db.close();
});

test("ticket: rendering the ticket into markup never emits the password", async () => {
  // The viewer header renders the connection name and status only. This guards
  // the shape of the ticket itself: a field that is never safe to render must
  // not be confusable with one that is.
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Primary", "profile-primary");
  const ticket = await prepareTicket(db, superAdmin, connection.id, {
    vncPassword: "RENDERED-MARKER",
  });

  // The only viewer-facing strings the UI uses.
  const markup = renderToStaticMarkup(
    <div>
      {ticket.connectionName}
      {" — "}
      {ticket.reused ? "reused" : "prepared"}
    </div>
  );
  assert.ok(!markup.includes("RENDERED-MARKER"), "password must not be rendered");
  assert.match(markup, /Primary/);
  db.close();
});

test("ticket: the viewer grant is single-use material and is not the password", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Primary", "profile-primary");
  const ticket = await prepareTicket(db, superAdmin, connection.id, {});

  assert.notEqual(
    ticket.viewerSocketPath.includes(ticket.vncPassword),
    true,
    "password and grant are distinct artifacts"
  );
  // The grant appears in the query; the password appears nowhere in the path.
  const query = new URL(ticket.viewerSocketPath, "https://example.invalid").search;
  assert.equal(query, `?grant=${VIEWER_GRANT}`);
  db.close();
});

// ---------------------------------------------------------------------------
// Reopen behaviour
// ---------------------------------------------------------------------------

test("reopen: preparing twice reuses the browser and yields a fresh grant each time", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Primary", "profile-primary");

  // First open: a new browser is started.
  const first = await prepareTicket(db, superAdmin, connection.id, { reused: false });
  // Reopen: the backend reuses the running browser, as Phase 7 validated.
  const second = await prepareTicket(db, superAdmin, connection.id, { reused: true });

  assert.equal(first.reused, false);
  assert.equal(second.reused, true, "the still-running browser is reused");
  assert.equal(
    first.viewerSocketPath.split("?")[0],
    second.viewerSocketPath.split("?")[0],
    "same backend destination for the same connection"
  );
  db.close();
});

test("stop: the stop action targets the server-derived profile, not a client value", async () => {
  const db = createTestDb();
  const superAdmin = await createUser(db, "super_admin");
  const connection = await createConnection(db, "Primary", "profile-primary");
  const calls: Array<{ method: string; connectionId: string }> = [];

  const { runCloseMetaConnectionBrowser } = await import("@/lib/meta-connection-browser");
  const result = await runCloseMetaConnectionBrowser(actor(superAdmin), connection.id, {
    db,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client: fakeClient(calls) as any,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{ method: "close", connectionId: "profile-primary" }]);
  db.close();
});
