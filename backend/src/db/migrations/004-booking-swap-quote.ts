import type { Migration } from "./types.js";

/**
 * Issue #257: store the quoted strict-receive path payment on the booking
 * (source asset, quoted path, send ceiling, missing USDC amount, expiry)
 * plus the built/submitted transaction binding.
 */
export const migration004BookingSwapQuote: Migration = {
  version: 4,
  name: "booking_swap_quote",
  async up(sqlite) {
    sqlite.exec(`
      ALTER TABLE bookings ADD COLUMN swap_source_asset TEXT;
      ALTER TABLE bookings ADD COLUMN swap_quoted_path TEXT;
      ALTER TABLE bookings ADD COLUMN swap_quoted_send_amount TEXT;
      ALTER TABLE bookings ADD COLUMN swap_max_send_amount TEXT;
      ALTER TABLE bookings ADD COLUMN swap_missing_amount TEXT;
      ALTER TABLE bookings ADD COLUMN swap_quote_expires_at INTEGER;
      ALTER TABLE bookings ADD COLUMN swap_built_hash TEXT;
      ALTER TABLE bookings ADD COLUMN swap_tx_hash TEXT;
      ALTER TABLE bookings ADD COLUMN swap_completed_at INTEGER;
    `);
  },
};
