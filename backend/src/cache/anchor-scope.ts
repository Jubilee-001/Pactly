import type { Db } from "../db/client.js";
import { getCacheStore, type CacheStore } from "./store.js";

/**
 * Every anchor-derived cache key starts with `anchor:<homeDomain>:` so a
 * change of `ANCHOR_HOME_DOMAIN` can never collide with old entries.
 */
export function anchorCacheKey(homeDomain: string, suffix: string): string {
  return `anchor:${homeDomain}:${suffix}`;
}

const activeDomainByDb = new WeakMap<object, string>();

/**
 * Ensures the cache rows for this database belong to the current home
 * domain. When the domain changes (within a process or after a restart),
 * every anchor-dependent key is invalidated before the new domain is used.
 */
export async function ensureAnchorCacheScope(
  db: Db,
  homeDomain: string,
): Promise<{ homeDomain: string; store: CacheStore }> {
  const store = getCacheStore(db);
  const previous = activeDomainByDb.get(db as object);
  if (previous !== homeDomain) {
    if (previous === undefined) {
      await store.deleteAnchorKeysOutsideDomain(`anchor:${homeDomain}:`);
    } else {
      await store.deletePrefix("anchor:");
    }
    activeDomainByDb.set(db as object, homeDomain);
  }
  return { homeDomain, store };
}

/** Invalidates every anchor-dependent key (used when the TOML signing key changes). */
export async function invalidateAnchorCache(db: Db): Promise<void> {
  const store = getCacheStore(db);
  await store.deletePrefix("anchor:");
}
