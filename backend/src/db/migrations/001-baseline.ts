import type { Migration } from "./types.js";
import { BASELINE_INDEXES, BASELINE_TABLES } from "./001-baseline-schema.js";

function columnName(definition: string): string {
  return definition.split(/\s+/)[0] ?? "";
}

/** `ALTER TABLE ADD COLUMN` cannot add PRIMARY KEY, UNIQUE or a REFERENCES
 * clause to an existing table; legacy columns added after the initial table
 * existed are plain nullable/defaulted columns. */
function alterDefinition(definition: string): string {
  return definition
    .replace(/\s+PRIMARY KEY\b/gi, "")
    .replace(/\s+UNIQUE\b/gi, "")
    .replace(/\s+REFERENCES\s+\S+\s*\([^)]*\)/gi, "");
}

/**
 * Version 1: the baseline schema that pre-versioning databases were built
 * with. Fresh databases execute this once. A database that already has all
 * of these tables (created by the old idempotent migration list) is stamped
 * with version 1 by the runner instead of executing this DDL again.
 *
 * Partial pre-baseline fixtures (old tests that create a few tables before
 * calling `runMigrations`) still go through `up`: CREATE TABLE IF NOT EXISTS
 * fills in missing tables and ALTER TABLE adds the columns those old tables
 * lack, without dropping or rewriting existing rows.
 */
export const baselineMigration: Migration = {
  version: 1,
  name: "baseline",
  up(sqlite) {
    for (const table of BASELINE_TABLES) {
      const definitions = [...table.columns, ...table.constraints];
      sqlite.exec(`CREATE TABLE IF NOT EXISTS ${table.name} (\n    ${definitions.join(",\n    ")}\n  )`);
      const existingColumns = new Set(
        (sqlite.prepare(`PRAGMA table_info(${table.name})`).all() as Array<{ name: string }>).map((column) => column.name),
      );
      for (const column of table.columns) {
        if (existingColumns.has(columnName(column))) continue;
        sqlite.exec(`ALTER TABLE ${table.name} ADD COLUMN ${alterDefinition(column)}`);
      }
    }
    for (const indexSql of BASELINE_INDEXES) {
      sqlite.exec(indexSql.replace(/^CREATE (UNIQUE )?INDEX /i, "CREATE $1INDEX IF NOT EXISTS "));
    }
  },
};
