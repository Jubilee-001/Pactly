import type { Migration } from "./types.js";
import { baselineMigration } from "./001-baseline.js";
import { passkeyRateLimitMigration } from "./002-passkey-rate-limit.js";
import { migration003CacheEntries } from "./003-cache-entries.js";
import { migration004BookingSwapQuote } from "./004-booking-swap-quote.js";
import { migration005Sep12KycStatus } from "./005-sep12-kyc-status.js";
import { migration006WalletLoginAndPasskeyColumns } from "./006-wallet-login-and-passkey-columns.js";
import { BASELINE_INDEXES } from "./001-baseline-schema.js";

/** Every migration, in ascending version order. Add new migrations here. */
export const MIGRATIONS: readonly Migration[] = [
  baselineMigration,
  passkeyRateLimitMigration,
  migration003CacheEntries,
  migration004BookingSwapQuote,
  migration005Sep12KycStatus,
  migration006WalletLoginAndPasskeyColumns,
];

export const LATEST_SCHEMA_VERSION: number = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

/** The baseline secondary indexes, kept as `{name, sql}` for query-plan
 * tests and the query benchmark. */
export const INDEXES: ReadonlyArray<{ name: string; sql: string }> = BASELINE_INDEXES.map((statement) => {
  const match = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+([^\s]+)\s+(ON\s+.*)$/i.exec(statement);
  return { name: match?.[1] ?? "", sql: match?.[2] ?? statement };
});
