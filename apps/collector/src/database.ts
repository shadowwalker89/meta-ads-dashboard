import {
  createRepositories,
  openDatabase,
  openPostgresDatabase,
  resolveDatabaseProvider,
  runMigrations,
  runPostgresMigrations,
  type DatabaseProviderEnv,
  type DatabaseProviderName,
  type PostgresDatabase,
  type RepositoryBundle,
  type StorageHandle,
} from "@repo/database";

type SqliteDatabase = ReturnType<typeof openDatabase>;

export interface CollectorStorage {
  provider: DatabaseProviderName;
  repositories: RepositoryBundle;
  close: () => Promise<void>;
}

export interface CollectorStorageDependencies {
  openSqlite: () => SqliteDatabase;
  runSqliteMigrations: (db: SqliteDatabase) => void;
  openPostgres: () => PostgresDatabase;
  /**
   * `Promise<unknown>`, not `Promise<void>` and not `PostgresMigrationResult`.
   *
   * The real `runPostgresMigrations` returns `PostgresMigrationResult`, so a
   * `Promise<void>` annotation here is a claim the default dependency does not
   * satisfy and TypeScript rejects it. Pinning the exact result type instead
   * would compile but is wrong in the other direction: this is a
   * dependency-injection seam whose return value the caller DISCARDS, so
   * requiring every test fake to fabricate an applied/skipped report would be
   * noise in every test that does not care about migrations. `unknown` states
   * the actual contract — "run the migrations, the result is not consumed" —
   * and accepts both the real function and a bare stub.
   */
  runPostgresMigrations: (db: PostgresDatabase) => Promise<unknown>;
  createRepositories: (
    handle: StorageHandle,
    env: DatabaseProviderEnv
  ) => RepositoryBundle;
}

const defaultDependencies: CollectorStorageDependencies = {
  openSqlite: openDatabase,
  runSqliteMigrations: runMigrations,
  openPostgres: openPostgresDatabase,
  runPostgresMigrations,
  createRepositories,
};

export async function openCollectorStorage(
  env: DatabaseProviderEnv = process.env,
  dependencies: CollectorStorageDependencies = defaultDependencies
): Promise<CollectorStorage> {
  const provider = resolveDatabaseProvider(env);
  let handle: StorageHandle | undefined;

  try {
    if (provider === "sqlite") {
      const db = dependencies.openSqlite();
      handle = db;
      dependencies.runSqliteMigrations(db);
    } else {
      const pg = dependencies.openPostgres();
      handle = pg;
      await dependencies.runPostgresMigrations(pg);
    }

    if (!handle) {
      throw new Error("Collector storage handle was not initialized.");
    }

    const repositories = dependencies.createRepositories(handle, env);
    let closed = false;

    return {
      provider,
      repositories,
      close: async () => {
        if (closed || !handle) return;
        closed = true;
        if (provider === "sqlite") {
          handle.close();
        } else {
          await handle.close();
        }
      },
    };
  } catch (error) {
    if (handle) {
      if (provider === "sqlite") {
        handle.close();
      } else {
        await handle.close();
      }
    }
    throw error;
  }
}
