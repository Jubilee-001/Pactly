import type { Migration } from "./types.js";

/**
 * Issue #259: persistent stale-while-revalidate cache for anchor discovery
 * documents, limits and rates. Values are stored as JSON text so the store
 * does not need to know the shape of each cached document; timestamps are
 * epoch milliseconds.
 */
export const migration003CacheEntries: Migration = {
  version: 3,
  name: "cache_entries",
  async up(sqlite) {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS cache_entries (
        key TEXT NOT NULL PRIMARY KEY,
        value TEXT NOT NULL,
        fetched_at INTEGER NOT NULL,
        fresh_ttl_ms INTEGER NOT NULL,
        max_stale_ms INTEGER NOT NULL,
        failed_at INTEGER,
        updated_at INTEGER NOT NULL
      );
    `);
  },
};
