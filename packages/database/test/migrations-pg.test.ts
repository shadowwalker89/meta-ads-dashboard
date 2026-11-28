import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openPostgresDatabase,
  type PostgresDatabase,
} from "../src/client-pg.js";
import {
  listPostgresMigrationFiles,
  runPostgresMigrations,
} from "../src/migrations-pg/migrate-pg.js";
import { bigIntColumn } from "../src/repositories/pg-row-convert.js";

// ---------------------------------------------------------------------------
// Unit-level checks — always run, never touch a database.
// ---------------------------------------------------------------------------

const EXPECTED_TABLES = [
  "packages",
  "clients",
  "users",
  "admin_assignments",
  "ad_accounts",
  "campaigns",
  "insight_snapshots",
  "dashboard_preferences",
  "audit_logs",
  "collector_jobs",
  "pricing_rules",
  "campaign_assignments",
  "meta_connections",
];

test("pg migrations: discovery is deterministic (*.sql, filename order)", () => {
  assert.deepEqual(listPostgresMigrationFiles(), [
    "001_init_pg.sql",
    "002_add_campaign_assignments_pg.sql",
    "003_add_auth_id_to_users_pg.sql",
    "004_add_user_active_pg.sql",
    "005_add_meta_connections_pg.sql",
    "006_meta_connection_provisioning_pg.sql",
    "007_add_meta_connection_reporting_pg.sql",
    "008_add_meta_connection_browser_intent_pg.sql",
  ]);
});

test("pg baseline: defines every current table with approved PG types", () => {
  const sql001 = readFileSync(
    join(process.cwd(), "src", "migrations-pg", "001_init_pg.sql"),
    "utf-8"
  );
  const sql002 = readFileSync(
    join(process.cwd(), "src", "migrations-pg", "002_add_campaign_assignments_pg.sql"),
    "utf-8"
  );
  const sql003 = readFileSync(
    join(process.cwd(), "src", "migrations-pg", "003_add_auth_id_to_users_pg.sql"),
    "utf-8"
  );
  const sql004 = readFileSync(
    join(process.cwd(), "src", "migrations-pg", "004_add_user_active_pg.sql"),
    "utf-8"
  );
  const sql005 = readFileSync(
    join(process.cwd(), "src", "migrations-pg", "005_add_meta_connections_pg.sql"),
    "utf-8"
  );
  const sql006 = readFileSync(
    join(process.cwd(), "src", "migrations-pg", "006_meta_connection_provisioning_pg.sql"),
    "utf-8"
  );
  const sql007 = readFileSync(
    join(process.cwd(), "src", "migrations-pg", "007_add_meta_connection_reporting_pg.sql"),
    "utf-8"
  );
  const sql008 = readFileSync(
    join(process.cwd(), "src", "migrations-pg", "008_add_meta_connection_browser_intent_pg.sql"),
    "utf-8"
  );
  const combinedSql = sql001 + "\n" + sql002 + "\n" + sql003 + "\n" + sql004 + "\n" + sql005 + "\n" + sql006 + "\n" + sql007 + "\n" + sql008;

  for (const table of EXPECTED_TABLES) {
    assert.match(combinedSql, new RegExp(`CREATE TABLE ${table} \\(`));
  }

  // Approved type mapping spot checks.
  assert.match(combinedSql, /impressions\s+BIGINT NOT NULL/);
  assert.match(combinedSql, /spend\s+DOUBLE PRECISION NOT NULL/);
  assert.match(combinedSql, /is_active\s+BOOLEAN NOT NULL DEFAULT true/);
  assert.match(combinedSql, /created_at\s+TIMESTAMPTZ NOT NULL/);
  assert.match(combinedSql, /id\s+UUID PRIMARY KEY/);
  assert.match(combinedSql, /features\s+JSONB NOT NULL DEFAULT '\{\}'/);
  // Reporting dates deliberately stay canonical YYYY-MM-DD TEXT.
  assert.match(combinedSql, /reporting_from\s+TEXT,/);

  // Enum CHECK constraints survive verbatim.
  assert.match(combinedSql, /role IN \('super_admin', 'admin', 'client'\)/);
  assert.match(combinedSql, /metric IN \('spend', 'cpc', 'cpm', 'costPerResult'\)/);
});

// ---------------------------------------------------------------------------
// Integration checks — REQUIRE a disposable PostgreSQL database.
//
// Set TEST_DATABASE_URL to an EMPTY, THROWAWAY database you are willing
// to have wiped (these tests drop/recreate its public schema). For a
// local non-TLS PostgreSQL set PGSSLMODE=disable; Supabase targets work
// with the default TLS handling. Without TEST_DATABASE_URL these tests
// SKIP EXPLICITLY — they never pretend to pass.
// ---------------------------------------------------------------------------

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const pgTestOptions = TEST_DATABASE_URL
  ? { skip: false as const }
  : { skip: "TEST_DATABASE_URL not set — PostgreSQL integration skipped" };

/** Drops everything, then applies the baseline from scratch. */
async function resetAndMigrate(): Promise<PostgresDatabase> {
  const db = openPostgresDatabase({ connectionString: TEST_DATABASE_URL });
  await db.execute("DROP SCHEMA IF EXISTS public CASCADE");
  await db.execute("CREATE SCHEMA public");
  const result = await runPostgresMigrations(db);
  assert.deepEqual(result.applied, [
    "001_init_pg.sql",
    "002_add_campaign_assignments_pg.sql",
    "003_add_auth_id_to_users_pg.sql",
    "004_add_user_active_pg.sql",
    "005_add_meta_connections_pg.sql",
    "006_meta_connection_provisioning_pg.sql",
    "007_add_meta_connection_reporting_pg.sql",
    "008_add_meta_connection_browser_intent_pg.sql",
  ]);
  assert.deepEqual(result.skipped, []);
  return db;
}

test(
  "pg migrations: fresh database reaches the full final schema with a recorded ledger",
  pgTestOptions,
  async () => {
    const db = await resetAndMigrate();
    try {
      const ledger = await db.query<{ name: string }>(
        "SELECT name FROM _migrations ORDER BY name"
      );
      assert.deepEqual(ledger.map((r) => r.name), [
        "001_init_pg.sql",
        "002_add_campaign_assignments_pg.sql",
        "003_add_auth_id_to_users_pg.sql",
        "004_add_user_active_pg.sql",
        "005_add_meta_connections_pg.sql",
        "006_meta_connection_provisioning_pg.sql",
        "007_add_meta_connection_reporting_pg.sql",
        "008_add_meta_connection_browser_intent_pg.sql",
      ]);

      for (const table of [...EXPECTED_TABLES, "_migrations"]) {
        const row = await db.queryOne<{ reg: string | null }>(
          "SELECT to_regclass($1)::text AS reg",
          [`public.${table}`]
        );
        assert.ok(row?.reg && (row.reg === table || row.reg === `public.${table}`), `missing table ${table}`);
      }
    } finally {
      await db.close();
    }
  }
);

test(
  "pg migrations: re-running is idempotent (skips, no duplicates)",
  pgTestOptions,
  async () => {
    const db = await resetAndMigrate();
    try {
      const before = await db.query<{ name: string }>(
        "SELECT name FROM _migrations"
      );
      const result = await runPostgresMigrations(db);
      assert.deepEqual(result.applied, []);
      assert.deepEqual(result.skipped, [
        "001_init_pg.sql",
        "002_add_campaign_assignments_pg.sql",
        "003_add_auth_id_to_users_pg.sql",
        "004_add_user_active_pg.sql",
        "005_add_meta_connections_pg.sql",
        "006_meta_connection_provisioning_pg.sql",
        "007_add_meta_connection_reporting_pg.sql",
        "008_add_meta_connection_browser_intent_pg.sql",
      ]);

      const after = await db.query<{ name: string }>(
        "SELECT name FROM _migrations"
      );
      assert.equal(after.length, before.length);

      const objectCount = await db.queryOne<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','i')"
      );
      const objectCountAgain = await db.queryOne<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','i')"
      );
      assert.equal(objectCount?.count, objectCountAgain?.count);
    } finally {
      await db.close();
    }
  }
);

test(
  "pg migrations: constraints, foreign keys and indexes match SQLite semantics",
  pgTestOptions,
  async () => {
    const db = await resetAndMigrate();
    try {
      // Foreign keys: exact per-table counts mirror the SQLite graph.
      const fkExpectations: Record<string, number> = {
        users: 1,
        clients: 1,
        admin_assignments: 2,
        ad_accounts: 2,
        campaigns: 1,
        insight_snapshots: 1,
        dashboard_preferences: 2,
        audit_logs: 1,
        collector_jobs: 1,
        pricing_rules: 1,
        meta_connections: 0,
      };
      for (const [table, expected] of Object.entries(fkExpectations)) {
        const row = await db.queryOne<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'f'",
          [`public.${table}`]
        );
        assert.equal(
          row?.count,
          String(expected),
          `FK count mismatch on ${table}`
        );
      }

      // UNIQUE constraints (email, assignment pair) plus CHECK enums.
      const uniqueEmail = await db.queryOne<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM pg_constraint WHERE conrelid = 'public.users'::regclass AND contype = 'u'"
      );
      assert.equal(uniqueEmail?.count, "1");
      const uniqueAssignment = await db.queryOne<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM pg_constraint WHERE conrelid = 'public.admin_assignments'::regclass AND contype = 'u'"
      );
      assert.equal(uniqueAssignment?.count, "1");

      const checkExpectations: Record<string, number> = {
        users: 1,
        ad_accounts: 2,
        collector_jobs: 2,
        pricing_rules: 2,
      };
      for (const [table, expected] of Object.entries(checkExpectations)) {
        const row = await db.queryOne<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'c'",
          [`public.${table}`]
        );
        assert.equal(
          row?.count,
          String(expected),
          `CHECK count mismatch on ${table}`
        );
      }

      // Indexes recreated from SQLite, including the unique package code.
      const indexNames = [
        "idx_packages_code",
        "idx_clients_package_id",
        "idx_admin_assignments_admin",
        "idx_admin_assignments_client",
        "idx_ad_accounts_client_id",
        "idx_ad_accounts_meta_connection_id",
        "idx_campaigns_ad_account_id",
        "idx_insight_snapshots_campaign_id",
        "idx_insight_snapshots_captured_at",
        "idx_audit_logs_actor",
        "idx_audit_logs_target",
        "idx_collector_jobs_ad_account_id",
        "idx_pricing_rules_client",
      ];
      for (const indexName of indexNames) {
        const row = await db.queryOne<{ reg: string | null }>(
          "SELECT to_regclass($1)::text AS reg",
          [`public.${indexName}`]
        );
        assert.ok(row?.reg, `missing index ${indexName}`);
      }
      const codeIndexIsUnique = await db.queryOne<{ indisunique: boolean }>(
        "SELECT i.indisunique FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'idx_packages_code'"
      );
      assert.equal(codeIndexIsUnique?.indisunique, true);
    } finally {
      await db.close();
    }
  }
);

test(
  "pg migrations: representative columns use the approved types",
  pgTestOptions,
  async () => {
    const db = await resetAndMigrate();
    try {
      const typeExpectations: Array<[string, string, string]> = [
        ["insight_snapshots", "impressions", "bigint"],
        ["insight_snapshots", "spend", "double precision"],
        ["clients", "is_active", "boolean"],
        ["users", "is_active", "boolean"],
        ["users", "created_at", "timestamp with time zone"],
        ["users", "id", "uuid"],
        ["packages", "features", "jsonb"],
        ["users", "auth_id", "uuid"],
        ["insight_snapshots", "reporting_from", "text"],
        ["meta_connections", "profile_id", "uuid"],
        ["meta_connections", "last_verified_at", "timestamp with time zone"],
        // Campaign Reporting: native BOOLEAN on PG, mirroring the SQLite
        // INTEGER 0/1, so both providers expose the same domain value.
        ["meta_connections", "campaign_reporting_enabled", "boolean"],
      ];
      for (const [table, column, expected] of typeExpectations) {
        const row = await db.queryOne<{ data_type: string }>(
          "SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2",
          [table, column]
        );
        assert.equal(
          row?.data_type,
          expected,
          `${table}.${column} should be ${expected}`
        );
      }
    } finally {
      await db.close();
    }
  }
);

test(
  "pg migrations: campaign reporting is NOT NULL and defaults to Stopped",
  pgTestOptions,
  async () => {
    const db = await resetAndMigrate();
    try {
      const column = await db.queryOne<{ is_nullable: string; column_default: string | null }>(
        `SELECT is_nullable, column_default
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'meta_connections'
           AND column_name = 'campaign_reporting_enabled'`
      );
      assert.equal(column?.is_nullable, "NO", "campaign_reporting_enabled must be NOT NULL");
      assert.match(
        column?.column_default ?? "",
        /false/i,
        "campaign_reporting_enabled must default to FALSE (fail-closed)"
      );

      // A row inserted without naming the column must read back as Stopped —
      // the PG counterpart of the SQLite fail-closed assertion.
      const id = "00000000-0000-4000-8000-000000000014";
      await db.execute(
        `INSERT INTO meta_connections (id, name, status, provisioning_state, profile_id, created_at, updated_at)
         VALUES ($1, 'Default reporting', 'unverified', 'draft', $2, now(), now())`,
        [id, "00000000-0000-4000-8000-0000000000f1"]
      );
      const row = await db.queryOne<{ campaign_reporting_enabled: boolean | null }>(
        "SELECT campaign_reporting_enabled FROM meta_connections WHERE id = $1",
        [id]
      );
      assert.equal(
        row?.campaign_reporting_enabled,
        false,
        "a new connection must be Stopped without an explicit write"
      );
    } finally {
      await db.close();
    }
  }
);

test(
  "pg migrations: browser intent is NOT NULL, fail-closed, and BIGINT with a nonnegative floor",
  pgTestOptions,
  async () => {
    const db = await resetAndMigrate();
    try {
      const columns = await db.query<{
        column_name: string;
        data_type: string;
        is_nullable: string;
        column_default: string | null;
      }>(
        `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'meta_connections'
           AND column_name IN ('browser_intent', 'browser_generation')`
      );
      const intent = columns.find((c) => c.column_name === "browser_intent");
      const generation = columns.find((c) => c.column_name === "browser_generation");

      assert.ok(intent, "browser_intent must exist after 008");
      assert.equal(intent.is_nullable, "NO", "browser_intent must be NOT NULL");
      assert.match(
        intent.column_default ?? "",
        /never_opened/,
        "browser_intent must default to never_opened (fail-closed)"
      );
      assert.ok(generation, "browser_generation must exist after 008");
      assert.equal(generation.is_nullable, "NO", "browser_generation must be NOT NULL");
      // BIGINT, not INTEGER: this is the deliberate provider difference from
      // SQLite, and node-postgres therefore returns it as a STRING, which is why
      // the repository converts it via bigIntColumn().
      assert.equal(generation.data_type, "bigint", "browser_generation must be BIGINT");
      assert.match(
        generation.column_default ?? "",
        /0/,
        "browser_generation must default to 0"
      );

      // A row inserted without naming either column reads back fail-closed —
      // and the generation arrives as the string node-postgres produces for
      // int8, which is exactly the wire shape the repository must handle.
      const id = "00000000-0000-4000-8000-000000000008";
      await db.execute(
        `INSERT INTO meta_connections (id, name, status, provisioning_state, profile_id, created_at, updated_at)
         VALUES ($1, 'Default browser intent', 'unverified', 'draft', $2, now(), now())`,
        [id, "00000000-0000-4000-8000-0000000000f8"]
      );
      const row = await db.queryOne<{ browser_intent: string; browser_generation: unknown }>(
        "SELECT browser_intent, browser_generation FROM meta_connections WHERE id = $1",
        [id]
      );
      assert.equal(row?.browser_intent, "never_opened", "a new connection must be never_opened");
      assert.equal(
        bigIntColumn(row?.browser_generation, "browser_generation"),
        0,
        "a new connection must start at generation 0 without an explicit write"
      );

      // Both CHECKs are real constraints, not documentation.
      await assert.rejects(
        () =>
          db.execute("UPDATE meta_connections SET browser_intent = 'nonsense' WHERE id = $1", [id]),
        /browser_intent/
      );
      await assert.rejects(
        () => db.execute("UPDATE meta_connections SET browser_generation = -1 WHERE id = $1", [id]),
        /browser_generation/
      );
    } finally {
      await db.close();
    }
  }
);

test(
  "pg migrations: a failing migration rolls back and is NOT recorded",
  pgTestOptions,
  async () => {
    const db = await resetAndMigrate();
    try {
      const badDir = mkdtempSync(join(tmpdir(), "pg-migration-bad-"));
      try {
        writeFileSync(
          join(badDir, "001_init_pg.sql"),
          readFileSync(join(process.cwd(), "src", "migrations-pg", "001_init_pg.sql"))
        );
        writeFileSync(
          join(badDir, "002_broken.sql"),
          "THIS IS NOT VALID SQL;"
        );

        await assert.rejects(
          () => runPostgresMigrations(db, badDir),
          /002_broken\.sql/
        );

        // The failed migration must not appear in the ledger...
        const ledger = await db.query<{ name: string }>(
          "SELECT name FROM _migrations"
        );
        assert.deepEqual(ledger.map((r) => r.name), [
          "001_init_pg.sql",
          "002_add_campaign_assignments_pg.sql",
          "003_add_auth_id_to_users_pg.sql",
          "004_add_user_active_pg.sql",
          "005_add_meta_connections_pg.sql",
          "006_meta_connection_provisioning_pg.sql",
          "007_add_meta_connection_reporting_pg.sql",
          "008_add_meta_connection_browser_intent_pg.sql",
        ]);
        // ...and its partial work must be rolled back (no junk table).
        const junk = await db.queryOne<{ reg: string | null }>(
          "SELECT to_regclass($1)::text AS reg",
          ["public.broken_table"]
        );
        assert.equal(junk?.reg, null);
      } finally {
        rmSync(badDir, { recursive: true, force: true });
      }
    } finally {
      await db.close();
    }
  }
);
