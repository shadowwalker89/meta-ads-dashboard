import { test } from "node:test";
import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { runMigrations } from "../src/migrations/migrate.js";

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "src",
  "migrations"
);

const ALL_FILES = [
  "001_init.sql",
  "002_add_link_clicks.sql",
  "003_add_client_id_to_users.sql",
  "004_expand_insight_metrics.sql",
  "005_pricing_rules.sql",
  "006_add_package_settings.sql",
  "007_add_package_assigned_at.sql",
  "008_add_snapshot_reporting_window.sql",
  "009_add_campaign_assignments.sql",
  "010_add_auth_id_to_users.sql",
  "011_add_user_active.sql",
  "012_add_meta_connections.sql",
  "013_meta_connection_provisioning.sql",
  "014_add_meta_connection_reporting.sql",
  "015_add_meta_connection_browser_intent.sql",
];

function createTestDb() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  return db;
}

test("fresh database applies every migration in order and records them", () => {
  const db = createTestDb();
  runMigrations(db);

  const applied = (
    db
      .prepare("SELECT name FROM _migrations ORDER BY name")
      .all() as { name: string }[]
  ).map((row) => row.name);
  assert.deepEqual(applied, ALL_FILES);

  const pricingTable = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pricing_rules'"
    )
    .get();
  assert.ok(pricingTable, "pricing_rules table should exist after 005");

  const packageColumns = (
    db.prepare("PRAGMA table_info(packages)").all() as { name: string }[]
  ).map((column) => column.name);
  assert.ok(packageColumns.includes("code"), "packages.code should exist after 006");

  const clientColumns = (
    db.prepare("PRAGMA table_info(clients)").all() as { name: string }[]
  ).map((column) => column.name);
  assert.ok(
    clientColumns.includes("package_assigned_at"),
    "clients.package_assigned_at should exist after 007"
  );

  const snapshotColumns = (
    db.prepare("PRAGMA table_info(insight_snapshots)").all() as {
      name: string;
      notnull: number;
    }[]
  ).map((column) => ({ name: column.name, notnull: column.notnull }));
  const reportingFrom = snapshotColumns.find((c) => c.name === "reporting_from");
  const reportingTo = snapshotColumns.find((c) => c.name === "reporting_to");
  assert.ok(reportingFrom, "insight_snapshots.reporting_from should exist after 008");
  assert.ok(reportingTo, "insight_snapshots.reporting_to should exist after 008");
  assert.equal(reportingFrom.notnull, 0, "reporting_from must stay nullable");
  assert.equal(reportingTo.notnull, 0, "reporting_to must stay nullable");

  const userColumns = (
    db.prepare("PRAGMA table_info(users)").all() as {
      name: string;
      notnull: number;
      dflt_value: string | null;
    }[]
  );
  assert.ok(userColumns.some((column) => column.name === "auth_id"), "users.auth_id should exist after 010");
  const isActive = userColumns.find((column) => column.name === "is_active");
  assert.ok(isActive, "users.is_active should exist after 011");
  assert.equal(isActive.notnull, 1, "users.is_active should be required");
  assert.equal(isActive.dflt_value, "1", "users.is_active should default to active");

  const connectionColumns = (
    db.prepare("PRAGMA table_info(meta_connections)").all() as {
      name: string;
      notnull: number;
      dflt_value: string | null;
    }[]
  );
  assert.ok(connectionColumns.some((column) => column.name === "profile_id"));
  assert.ok(connectionColumns.some((column) => column.name === "identity_label"));
  const reportingColumn = connectionColumns.find(
    (column) => column.name === "campaign_reporting_enabled"
  );
  assert.ok(reportingColumn, "meta_connections.campaign_reporting_enabled should exist after 014");
  assert.equal(reportingColumn.notnull, 1, "campaign_reporting_enabled must be NOT NULL");
  assert.equal(reportingColumn.dflt_value, "0", "campaign_reporting_enabled must default to Stopped");
  const browserIntentColumn = connectionColumns.find(
    (column) => column.name === "browser_intent"
  );
  assert.ok(browserIntentColumn, "meta_connections.browser_intent should exist after 015");
  assert.equal(browserIntentColumn.notnull, 1, "browser_intent must be NOT NULL");
  assert.equal(
    browserIntentColumn.dflt_value,
    "'never_opened'",
    "browser_intent must default to never_opened (fail-closed)"
  );
  const browserGenerationColumn = connectionColumns.find(
    (column) => column.name === "browser_generation"
  );
  assert.ok(browserGenerationColumn, "meta_connections.browser_generation should exist after 015");
  assert.equal(browserGenerationColumn.notnull, 1, "browser_generation must be NOT NULL");
  assert.equal(browserGenerationColumn.dflt_value, "0", "browser_generation must default to 0");
  const adAccountColumns = (
    db.prepare("PRAGMA table_info(ad_accounts)").all() as { name: string }[]
  ).map((column) => column.name);
  assert.ok(adAccountColumns.includes("meta_connection_id"));

  db.close();
});

test("011 introduces users.is_active after the original schema migrations", () => {
  const dir = mkdtempSync(join(tmpdir(), "migrate-user-active-"));
  const db = createTestDb();
  // Selected BY NAME rather than by index from the end. Index-based
  // selection silently retargets whenever a migration is appended, which is
  // exactly the failure mode that lets a new migration go unapplied here.
  const fileNamed = (name: string) => ALL_FILES[ALL_FILES.indexOf(name)];
  const stage = (name: string) => {
    copyFileSync(join(MIGRATIONS_DIR, name), join(dir, name));
    runMigrations(db, dir);
  };
  try {
    for (const file of ALL_FILES.slice(0, ALL_FILES.indexOf("011_add_user_active.sql"))) {
      copyFileSync(join(MIGRATIONS_DIR, file), join(dir, file));
    }

    runMigrations(db, dir);
    const before = (
      db.prepare("PRAGMA table_info(users)").all() as { name: string }[]
    ).map((column) => column.name);
    assert.ok(!before.includes("is_active"), "baseline and migrations through 010 must not define users.is_active");

    stage(fileNamed("011_add_user_active.sql"));

    const after = (
      db.prepare("PRAGMA table_info(users)").all() as { name: string }[]
    ).map((column) => column.name);
    assert.ok(after.includes("is_active"), "011 must add users.is_active");
    stage(fileNamed("012_add_meta_connections.sql"));
    stage(fileNamed("013_meta_connection_provisioning.sql"));
    stage(fileNamed("014_add_meta_connection_reporting.sql"));
    stage(fileNamed("015_add_meta_connection_browser_intent.sql"));
    const applied = (
      db.prepare("SELECT name FROM _migrations ORDER BY name").all() as { name: string }[]
    ).map((row) => row.name);
    assert.deepEqual(applied, ALL_FILES);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("014 adds a fail-closed campaign reporting switch to existing Meta connections", () => {
  const dir = mkdtempSync(join(tmpdir(), "migrate-reporting-"));
  const db = createTestDb();
  try {
    // A database that already has real connections but has never seen 014.
    for (const file of ALL_FILES.slice(0, ALL_FILES.indexOf("014_add_meta_connection_reporting.sql"))) {
      copyFileSync(join(MIGRATIONS_DIR, file), join(dir, file));
    }
    runMigrations(db, dir);

    // The pre-014 schema genuinely lacks the column — asserted before the
    // migration runs, so this proves 014 is what introduces it.
    const before = (
      db.prepare("PRAGMA table_info(meta_connections)").all() as { name: string }[]
    ).map((column) => column.name);
    assert.ok(
      !before.includes("campaign_reporting_enabled"),
      "migrations through 013 must not define campaign_reporting_enabled"
    );

    db.prepare(
      `INSERT INTO meta_connections (id, name, status, profile_id, created_at, updated_at)
       VALUES ('conn-1', 'Existing connection', 'unverified', 'profile-1', ?, ?)`
    ).run("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");

    // Now apply 014 to a database that already holds a real connection row.
    copyFileSync(
      join(MIGRATIONS_DIR, "014_add_meta_connection_reporting.sql"),
      join(dir, "014_add_meta_connection_reporting.sql")
    );
    runMigrations(db, dir);

    const column = (
      db.prepare("PRAGMA table_info(meta_connections)").all() as {
        name: string;
        notnull: number;
        dflt_value: string | null;
      }[]
    ).find((c) => c.name === "campaign_reporting_enabled");

    assert.ok(column, "meta_connections.campaign_reporting_enabled should exist after 014");
    assert.equal(column.notnull, 1, "campaign_reporting_enabled must be NOT NULL");
    assert.equal(column.dflt_value, "0", "campaign_reporting_enabled must default to Stopped");

    // The migration itself must move the pre-existing row to Stopped —
    // applying a migration must never start collecting on its own.
    const row = db
      .prepare("SELECT campaign_reporting_enabled FROM meta_connections WHERE id = ?")
      .get("conn-1") as { campaign_reporting_enabled: number };
    assert.equal(
      Number(row.campaign_reporting_enabled),
      0,
      "an existing connection must read back as Stopped (fail-closed)"
    );

    // Re-running is safe and must not disturb the already-migrated value.
    db.prepare("UPDATE meta_connections SET campaign_reporting_enabled = 1 WHERE id = ?").run("conn-1");
    runMigrations(db, dir);
    const after = db
      .prepare("SELECT campaign_reporting_enabled FROM meta_connections WHERE id = ?")
      .get("conn-1") as { campaign_reporting_enabled: number };
    assert.equal(Number(after.campaign_reporting_enabled), 1, "re-running 014 must not reset reporting state");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("015 adds fail-closed browser intent columns to existing Meta connections", () => {
  const dir = mkdtempSync(join(tmpdir(), "migrate-browser-intent-"));
  const db = createTestDb();
  try {
    // A database that already holds a real connection but has never seen 015.
    for (const file of ALL_FILES.slice(0, ALL_FILES.indexOf("015_add_meta_connection_browser_intent.sql"))) {
      copyFileSync(join(MIGRATIONS_DIR, file), join(dir, file));
    }
    runMigrations(db, dir);

    // Asserted BEFORE the migration runs, so this proves 015 is what adds them
    // rather than merely finding them already present.
    const before = (
      db.prepare("PRAGMA table_info(meta_connections)").all() as { name: string }[]
    ).map((column) => column.name);
    assert.ok(!before.includes("browser_intent"), "migrations through 014 must not define browser_intent");
    assert.ok(!before.includes("browser_generation"), "migrations through 014 must not define browser_generation");

    db.prepare(
      `INSERT INTO meta_connections (id, name, status, profile_id, created_at, updated_at)
       VALUES ('conn-1', 'Existing connection', 'unverified', 'profile-1', ?, ?)`
    ).run("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");

    copyFileSync(
      join(MIGRATIONS_DIR, "015_add_meta_connection_browser_intent.sql"),
      join(dir, "015_add_meta_connection_browser_intent.sql")
    );
    runMigrations(db, dir);

    const columns = db
      .prepare("PRAGMA table_info(meta_connections)")
      .all() as { name: string; notnull: number; dflt_value: string | null }[];
    const intent = columns.find((c) => c.name === "browser_intent");
    const generation = columns.find((c) => c.name === "browser_generation");

    assert.ok(intent, "meta_connections.browser_intent should exist after 015");
    assert.equal(intent.notnull, 1, "browser_intent must be NOT NULL");
    assert.equal(intent.dflt_value, "'never_opened'", "browser_intent must default to never_opened");
    assert.ok(generation, "meta_connections.browser_generation should exist after 015");
    assert.equal(generation.notnull, 1, "browser_generation must be NOT NULL");
    assert.equal(generation.dflt_value, "0", "browser_generation must default to 0");

    // The migration must not invent operator intent on a pre-existing row:
    // it reads back as never_opened / 0, which asserts nothing about a real
    // browser in either direction.
    const row = db
      .prepare("SELECT browser_intent, browser_generation FROM meta_connections WHERE id = ?")
      .get("conn-1") as { browser_intent: string; browser_generation: number };
    assert.equal(row.browser_intent, "never_opened", "an existing connection must default to never_opened");
    assert.equal(Number(row.browser_generation), 0, "an existing connection must default to generation 0");

    // The CHECK really is enforced, not merely documented in a comment.
    assert.throws(
      () =>
        db
          .prepare("UPDATE meta_connections SET browser_intent = 'operator_confused' WHERE id = ?")
          .run("conn-1"),
      /CHECK constraint failed/
    );
    assert.throws(
      () =>
        db.prepare("UPDATE meta_connections SET browser_generation = -1 WHERE id = ?").run("conn-1"),
      /CHECK constraint failed/
    );

    // Re-running must not reset a state that has since been written.
    db.prepare(
      "UPDATE meta_connections SET browser_intent = 'operator_stopped', browser_generation = 7 WHERE id = ?"
    ).run("conn-1");
    runMigrations(db, dir);
    const after = db
      .prepare("SELECT browser_intent, browser_generation FROM meta_connections WHERE id = ?")
      .get("conn-1") as { browser_intent: string; browser_generation: number };
    assert.equal(after.browser_intent, "operator_stopped", "re-running 015 must not reset browser intent");
    assert.equal(Number(after.browser_generation), 7, "re-running 015 must not reset the generation");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("005/006/007/008 re-run safely against a database that already contains their schema", () => {
  const db = createTestDb();
  runMigrations(db);

  // Seed data that must survive the re-run.
  db.prepare(
    `INSERT INTO packages (id, name, description, created_at)
     VALUES (?, ?, ?, ?)`
  ).run("pkg-1", "Gold", "Gold plan", "2026-08-01T00:00:00.000Z");
  db.prepare(
    `INSERT INTO clients (id, name, business_type, contact_email, package_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    "client-1",
    "Test Client",
    "E-commerce",
    "client@example.com",
    "pkg-1",
    "2026-08-01T00:00:00.000Z"
  );

  // Simulate "schema already present but migrations not recorded":
  // forget that 005/006/007/008 were ever applied.
  db.prepare(
    "DELETE FROM _migrations WHERE name IN ('005_pricing_rules.sql', '006_add_package_settings.sql', '007_add_package_assigned_at.sql', '008_add_snapshot_reporting_window.sql')"
  ).run();

  assert.doesNotThrow(() => runMigrations(db));

  const applied = (
    db
      .prepare("SELECT name FROM _migrations ORDER BY name")
      .all() as { name: string }[]
  ).map((row) => row.name);
  assert.deepEqual(applied, ALL_FILES, "all migrations recorded after re-run");

  // Existing data must be preserved, and the idempotent backfills
  // must still apply where NULL (code derived from name, assignment
  // time backfilled to creation time).
  const pkg = db
    .prepare("SELECT name, code FROM packages WHERE id = ?")
    .get("pkg-1") as { name: string; code: string };
  assert.equal(pkg.name, "Gold");
  assert.equal(pkg.code, "gold");

  const client = db
    .prepare("SELECT name, package_assigned_at FROM clients WHERE id = ?")
    .get("client-1") as { name: string; package_assigned_at: string };
  assert.equal(client.name, "Test Client");
  assert.equal(client.package_assigned_at, "2026-08-01T00:00:00.000Z");

  db.close();
});

test("a failing migration rolls back completely and is not recorded", () => {
  const dir = mkdtempSync(join(tmpdir(), "migrate-"));
  try {
    for (const file of readdirSync(MIGRATIONS_DIR)) {
      if (file.endsWith(".sql")) {
        copyFileSync(join(MIGRATIONS_DIR, file), join(dir, file));
      }
    }

    // Sorts last. Its first statement succeeds, its second is invalid —
    // the transaction must roll the first statement back too.
    writeFileSync(
      join(dir, "999_broken.sql"),
      "CREATE TABLE broken_probe (id TEXT PRIMARY KEY);\nTHIS IS NOT VALID SQL;\n"
    );

    const db = createTestDb();
    assert.throws(() => runMigrations(db, dir));

    const applied = (
      db.prepare("SELECT name FROM _migrations").all() as { name: string }[]
    ).map((row) => row.name);
    assert.ok(
      !applied.includes("999_broken.sql"),
      "broken migration must not be recorded"
    );
    assert.ok(
      applied.includes("001_init.sql"),
      "prior migrations must still be recorded"
    );

    const probe = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'broken_probe'"
      )
      .get();
    assert.equal(probe, undefined, "first statement of failed migration rolled back");

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rerunning after a recoverable failure succeeds", () => {
  const dir = mkdtempSync(join(tmpdir(), "migrate-"));
  try {
    for (const file of readdirSync(MIGRATIONS_DIR)) {
      if (file.endsWith(".sql")) {
        copyFileSync(join(MIGRATIONS_DIR, file), join(dir, file));
      }
    }
    writeFileSync(join(dir, "999_broken.sql"), "THIS IS NOT VALID SQL;\n");

    const db = createTestDb();
    assert.throws(() => runMigrations(db, dir));

    // Fix the failure (drop the broken migration), then re-run.
    rmSync(join(dir, "999_broken.sql"));
    assert.doesNotThrow(() => runMigrations(db, dir));

    const applied = (
      db
        .prepare("SELECT name FROM _migrations ORDER BY name")
        .all() as { name: string }[]
    ).map((row) => row.name);
    assert.deepEqual(applied, ALL_FILES);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});