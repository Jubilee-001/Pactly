import type Database from "better-sqlite3";

import type { Migration } from "./types.js";
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from "./registry.js";
import { BASELINE_INDEXES, BASELINE_TABLES } from "./001-baseline-schema.js";

export const SCHEMA_MIGRATIONS_TABLE = "schema_migrations";

/** The database was written by a newer build than this one. Startup must
 * refuse rather than run against a schema it does not understand. */
export class SchemaVersionError extends Error {
  readonly databaseVersion: number;
  readonly supportedVersion: number;

  constructor(databaseVersion: number, supportedVersion: number) {
    super(
      `Database schema version ${databaseVersion} is newer than this build supports (${supportedVersion}). ` +
        "Refusing to start against a newer database.",
    );
    this.name = "SchemaVersionError";
    this.databaseVersion = databaseVersion;
    this.supportedVersion = supportedVersion;
  }
}

export class MigrationError extends Error {
  readonly version: number;
  readonly migrationName: string;

  constructor(migration: Migration, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Migration ${migration.version} (${migration.name}) failed and was rolled back: ${detail}`);
    this.name = "MigrationError";
    this.version = migration.version;
    this.migrationName = migration.name;
    (this as Error & { cause?: unknown }).cause = cause;
  }
}

export interface RunMigrationsOptions {
  /** Test hook: override the registry with a custom migration list. */
  migrations?: readonly Migration[];
  /** Injectable clock for deterministic applied_at values in tests. */
  now?: () => number;
}

function ensureMigrationsTable(sqlite: Database.Database): void {
  sqlite.exec(`CREATE TABLE IF NOT EXISTS ${SCHEMA_MIGRATIONS_TABLE} (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  )`);
}

function readAppliedVersions(sqlite: Database.Database): number[] {
  const table = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(SCHEMA_MIGRATIONS_TABLE);
  if (!table) return [];
  const rows = sqlite.prepare(`SELECT version FROM ${SCHEMA_MIGRATIONS_TABLE} ORDER BY version`).all() as Array<{
    version: number;
  }>;
  return rows.map((row) => row.version);
}

/** Current applied schema version without running anything (0 when the DB
 * has never been migrated by the versioned runner). */
export function getSchemaVersion(sqlite: Database.Database): number {
  const versions = readAppliedVersions(sqlite);
  return versions.length === 0 ? 0 : Math.max(...versions);
}

function validateRegistry(migrations: readonly Migration[]): void {
  let expected = 1;
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version !== expected) {
      throw new Error(
        `Migrations must be numbered contiguously from 1 (expected ${expected}, got ${migration.version} for ${migration.name})`,
      );
    }
    expected += 1;
  }
}

function baselineIndexName(sql: string): string {
  const match = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+([^\s]+)/i.exec(sql);
  return match?.[1] ?? "";
}

function baselineTablesExist(sqlite: Database.Database): boolean {
  const names = new Set(
    (
      sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name),
  );
  if (!BASELINE_TABLES.every((table) => names.has(table.name))) return false;
  const indexes = new Set(
    (
      sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name),
  );
  return BASELINE_INDEXES.every((sql) => indexes.has(baselineIndexName(sql)));
}

function insertApplied(sqlite: Database.Database, migration: Migration, appliedAt: number): void {
  sqlite
    .prepare(`INSERT INTO ${SCHEMA_MIGRATIONS_TABLE} (version, name, applied_at) VALUES (?, ?, ?)`)
    .run(migration.version, migration.name, appliedAt);
}

/**
 * Applies every pending migration in version order. Each migration runs in
 * its own `BEGIN IMMEDIATE` transaction together with its
 * `schema_migrations` row, so:
 *
 * - a failing migration rolls back both its DDL/DML and its version row,
 *   leaving the previously committed version current;
 * - concurrent opens of the same file serialize on the write lock; the
 *   loser re-reads the applied versions inside its transaction and skips
 *   already-applied work;
 * - a database already carrying the baseline schema but no version table is
 *   stamped with version 1 without re-running baseline DDL;
 * - a database whose recorded version is newer than this build refuses to
 *   open.
 */
export function runMigrations(sqlite: Database.Database, options: RunMigrationsOptions = {}): number {
  const migrations = [...(options.migrations ?? MIGRATIONS)].sort((a, b) => a.version - b.version);
  const now = options.now ?? (() => Date.now());
  validateRegistry(migrations);
  const latest = migrations[migrations.length - 1]?.version ?? 0;

  sqlite.pragma("busy_timeout = 5000");

  const initialize = sqlite.transaction(() => {
    ensureMigrationsTable(sqlite);
    const applied = new Set(readAppliedVersions(sqlite));
    const maxApplied = applied.size === 0 ? 0 : Math.max(...applied);
    if (maxApplied > latest) {
      throw new SchemaVersionError(maxApplied, latest);
    }
    const baseline = migrations[0];
    if (
      applied.size === 0 &&
      baseline &&
      baseline.version === 1 &&
      baseline.name === "baseline" &&
      baselineTablesExist(sqlite)
    ) {
      insertApplied(sqlite, baseline, now());
      sqlite.pragma("user_version = 1");
    }
  });
  initialize.immediate();

  for (const migration of migrations) {
    const applyOne = sqlite.transaction(() => {
      const applied = new Set(readAppliedVersions(sqlite));
      if (applied.has(migration.version)) return;
      for (const earlier of migrations) {
        if (earlier.version < migration.version && !applied.has(earlier.version)) {
          throw new MigrationError(migration, new Error(`migration ${earlier.version} is not applied`));
        }
      }
      migration.up(sqlite);
      insertApplied(sqlite, migration, now());
      sqlite.pragma(`user_version = ${migration.version}`);
    });
    try {
      applyOne.immediate();
    } catch (error) {
      if (error instanceof MigrationError) throw error;
      if (error instanceof SchemaVersionError) throw error;
      throw new MigrationError(migration, error);
    }
  }

  return latest;
}

export { LATEST_SCHEMA_VERSION };
