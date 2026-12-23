export type { Migration } from "./types.js";
export { MIGRATIONS, LATEST_SCHEMA_VERSION, INDEXES } from "./registry.js";
export {
  runMigrations,
  getSchemaVersion,
  MigrationError,
  SchemaVersionError,
  SCHEMA_MIGRATIONS_TABLE,
  type RunMigrationsOptions,
} from "./runner.js";
