import type Database from "better-sqlite3";

/** One numbered, transactional schema change. `up` runs inside a SQLite
 * transaction together with the `schema_migrations` bookkeeping insert, so
 * a throw rolls the whole migration back to the prior version. */
export interface Migration {
  readonly version: number;
  readonly name: string;
  up(sqlite: Database.Database): void;
}
