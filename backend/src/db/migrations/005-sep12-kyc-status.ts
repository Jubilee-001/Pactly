import type { Migration } from "./types.js";

/**
 * Issue #258: persist only the SEP-12 customer status and when it changed
 * on bookings/deposits and cash-outs. Field values and uploads are never
 * stored in the database.
 */
export const migration005Sep12KycStatus: Migration = {
  version: 5,
  name: "sep12_kyc_status",
  async up(sqlite) {
    sqlite.exec(`
      ALTER TABLE bookings ADD COLUMN kyc_status TEXT;
      ALTER TABLE bookings ADD COLUMN kyc_status_updated_at INTEGER;
      ALTER TABLE cash_outs ADD COLUMN kyc_status TEXT;
      ALTER TABLE cash_outs ADD COLUMN kyc_status_updated_at INTEGER;
    `);
  },
};
