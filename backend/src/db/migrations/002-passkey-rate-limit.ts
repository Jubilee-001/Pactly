import type { Migration } from "./types.js";

/**
 * Version 2: the passkey credential rate-limit columns that `schema.ts`
 * already declared but the old hand-written DDL never added to existing
 * databases. Fresh and existing databases both run this migration once.
 */
export const passkeyRateLimitMigration: Migration = {
  version: 2,
  name: "passkey_rate_limit_columns",
  up(sqlite) {
    const columns = new Set(
      (sqlite.prepare("PRAGMA table_info(passkey_credentials)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!columns.has("failed_attempts")) {
      sqlite.exec("ALTER TABLE passkey_credentials ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.has("failures_reset_at")) {
      sqlite.exec("ALTER TABLE passkey_credentials ADD COLUMN failures_reset_at INTEGER");
    }
  },
};
