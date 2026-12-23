import type { Migration } from "./types.js";

function hasColumn(sqlite: Parameters<Migration["up"]>[0], table: string, column: string): boolean {
  const columns = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return columns.some((entry) => entry.name === column);
}

/**
 * Version 6: wallet-login rate-limit table and the wallet-contract binding
 * columns added for on-chain passkey verification.
 */
export const migration006WalletLoginAndPasskeyColumns: Migration = {
  version: 6,
  name: "wallet_login_and_passkey_columns",
  up(sqlite) {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS wallet_login_failures (
      bucket TEXT NOT NULL PRIMARY KEY,
      count INTEGER NOT NULL,
      blocked_until INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`);
    if (!hasColumn(sqlite, "passkey_credentials", "wallet_contract")) {
      sqlite.exec("ALTER TABLE passkey_credentials ADD COLUMN wallet_contract TEXT");
    }
    if (!hasColumn(sqlite, "webauthn_challenges", "wallet_contract")) {
      sqlite.exec("ALTER TABLE webauthn_challenges ADD COLUMN wallet_contract TEXT");
    }
    if (!hasColumn(sqlite, "webauthn_challenges", "credential_id")) {
      sqlite.exec("ALTER TABLE webauthn_challenges ADD COLUMN credential_id TEXT");
    }
  },
};
