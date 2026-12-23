/**
 * Compatibility facade for the versioned migration runner under
 * `./migrations/`. New migrations live as numbered files in that directory;
 * this module keeps existing `./migrations.js` imports working.
 */
export * from "./migrations/index.js";
