/**
 * Issue #259: a small database-backed cache with an in-memory layer in
 * front, used for anchor discovery documents, anchors' limits and prices.
 *
 * Every entry records when it was fetched, how long it stays fresh and how
 * long it may still be served after that. Callers get:
 *   - fresh entries immediately, with no network call;
 *   - stale entries immediately, while a single background refresh runs;
 *   - expired entries only after a blocking refresh succeeds.
 *
 * Refreshes share one in-flight promise per key inside a process. A failed
 * refresh keeps the previous value and records the failure time. Invalid
 * values (for example a zero rate) are rejected before they can replace a
 * good value.
 */
import { and, eq, sql } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { cacheEntries } from "../db/schema.js";

/** How far the wall clock may move backwards before a stored timestamp is
 * treated as stale rather than fresh. A small skew is clamped to age 0. */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;
export const DEFAULT_MAX_STALE_MS = 24 * 60 * 60 * 1000;

export interface CacheEntryRow {
  key: string;
  value: string;
  fetchedAt: number;
  freshTtlMs: number;
  maxStaleMs: number;
  failedAt: number | null;
  updatedAt: number;
}

export interface CacheEntry<T> {
  key: string;
  value: T;
  fetchedAt: number;
  ageMs: number;
  freshTtlMs: number;
  maxStaleMs: number;
  failedAt: number | null;
  status: "fresh" | "stale";
}

export type CacheLookupStatus = "fresh" | "stale" | "miss" | "refreshed";

export interface SwrResult<T> {
  value: T;
  status: CacheLookupStatus;
  fetchedAt: number;
  ageMs: number;
  freshTtlMs: number;
  maxStaleMs: number;
  failedAt: number | null;
}

export class InvalidCacheValueError extends Error {
  constructor(key: string) {
    super(`Refusing to cache an invalid value for "${key}"`);
    this.name = "InvalidCacheValueError";
  }
}

export interface SwrOptions<T> {
  /** Database that holds the persistent cache table. */
  db?: Db;
  /** Existing store to use (alternative to `db`). */
  store?: CacheStore;
  /** Stable key; callers include the anchor home domain and value name. */
  key: string;
  /** Fetches a fresh value when the cache has no usable entry. */
  fetcher: () => Promise<T>;
  /** How long a fetched value is served without a refresh. */
  freshTtlMs: number;
  /** How long after the freshness period a stale value may still be served. */
  maxStaleMs?: number;
  /** Injectable clock returning epoch milliseconds. */
  now?: () => number;
  /** Rejects values that parse but are clearly wrong (such as a zero rate). */
  validate?: (value: unknown) => boolean;
  /** Skip fresh/stale hits and refresh now (used for explicit refreshes). */
  forceRefresh?: boolean;
  onBackgroundError?: (error: unknown) => void;
}

function prefixCondition(prefix: string) {
  return sql`substr(${cacheEntries.key}, 1, ${prefix.length}) = ${prefix}`;
}

function suffixCondition(suffix: string) {
  return sql`substr(${cacheEntries.key}, -${suffix.length}) = ${suffix}`;
}

function containsCondition(needle: string) {
  return sql`instr(${cacheEntries.key}, ${needle}) > 0`;
}

function matchesPrefix(key: string, prefix: string): boolean {
  return key.startsWith(prefix);
}

function matchesSuffix(key: string, suffix: string): boolean {
  return key.endsWith(suffix);
}

function matchesContains(key: string, needle: string): boolean {
  return key.includes(needle);
}

function parseValue<T>(row: CacheEntryRow, validate?: (value: unknown) => boolean): T | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value);
  } catch {
    return undefined;
  }
  if (validate) {
    try {
      if (!validate(parsed)) return undefined;
    } catch {
      return undefined;
    }
  }
  return parsed as T;
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export class CacheStore {
  readonly memory = new Map<string, CacheEntryRow>();
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(readonly db: Db) {
    stores.add(this);
  }

  async readRow(key: string): Promise<CacheEntryRow | undefined> {
    const cached = this.memory.get(key);
    if (cached) return cached;
    const rows = await this.db.select().from(cacheEntries).where(eq(cacheEntries.key, key)).limit(1);
    const row = rows[0];
    if (!row) {
      this.memory.delete(key);
      return undefined;
    }
    const normalized: CacheEntryRow = {
      key: row.key,
      value: row.value,
      fetchedAt: row.fetchedAt,
      freshTtlMs: row.freshTtlMs,
      maxStaleMs: row.maxStaleMs,
      failedAt: row.failedAt ?? null,
      updatedAt: row.updatedAt,
    };
    this.memory.set(key, normalized);
    return normalized;
  }

  async writeRow(row: CacheEntryRow): Promise<void> {
    await this.db
      .insert(cacheEntries)
      .values(row)
      .onConflictDoUpdate({
        target: cacheEntries.key,
        set: {
          value: row.value,
          fetchedAt: row.fetchedAt,
          freshTtlMs: row.freshTtlMs,
          maxStaleMs: row.maxStaleMs,
          failedAt: row.failedAt,
          updatedAt: row.updatedAt,
        },
      });
    this.memory.set(row.key, row);
  }

  async deleteKey(key: string): Promise<void> {
    this.memory.delete(key);
    await this.db.delete(cacheEntries).where(eq(cacheEntries.key, key));
  }

  async deletePrefix(prefix: string): Promise<void> {
    for (const key of [...this.memory.keys()]) {
      if (matchesPrefix(key, prefix)) this.memory.delete(key);
    }
    await this.db.delete(cacheEntries).where(prefixCondition(prefix));
  }

  /** Removes anchor-scoped entries belonging to a different home domain. */
  async deleteAnchorKeysOutsideDomain(domainPrefix: string): Promise<void> {
    for (const key of [...this.memory.keys()]) {
      if (key.startsWith("anchor:") && !key.startsWith(domainPrefix)) this.memory.delete(key);
    }
    await this.db
      .delete(cacheEntries)
      .where(and(prefixCondition("anchor:"), sql`substr(${cacheEntries.key}, 1, ${domainPrefix.length}) <> ${domainPrefix}`));
  }

  async touchFailure(key: string, at: number): Promise<void> {
    const cached = this.memory.get(key);
    if (cached) cached.failedAt = at;
    await this.db.update(cacheEntries).set({ failedAt: at }).where(eq(cacheEntries.key, key));
  }

  /** Reads a cached value without fetching or validating. */
  async peek<T>(key: string, validate?: (value: unknown) => boolean): Promise<CacheEntry<T> | undefined> {
    const row = await this.readRow(key);
    if (!row) return undefined;
    const value = parseValue<T>(row, validate);
    if (value === undefined) return undefined;
    const ageMs = Math.max(0, Date.now() - row.fetchedAt);
    return {
      key,
      value,
      fetchedAt: row.fetchedAt,
      ageMs,
      freshTtlMs: row.freshTtlMs,
      maxStaleMs: row.maxStaleMs,
      failedAt: row.failedAt,
      status: ageMs < row.freshTtlMs ? "fresh" : "stale",
    };
  }

  clearMemory(): void {
    this.memory.clear();
  }

  resetSync(matchers: CacheResetMatcher[]): void {
    for (const key of [...this.memory.keys()]) {
      if (
        matchers.some((m) =>
          m.prefix !== undefined
            ? matchesPrefix(key, m.prefix)
            : m.contains !== undefined
              ? matchesContains(key, m.contains)
              : matchesSuffix(key, m.suffix ?? ""),
        )
      ) {
        this.memory.delete(key);
      }
    }
    for (const matcher of matchers) {
      const condition =
        matcher.prefix !== undefined
          ? prefixCondition(matcher.prefix)
          : matcher.contains !== undefined
            ? containsCondition(matcher.contains)
            : suffixCondition(matcher.suffix ?? "");
      try {
        // Better-sqlite3 supports synchronous execution of Drizzle writes.
        this.db.delete(cacheEntries).where(condition).run();
      } catch {
        // The database may already be closed in test teardown; the
        // in-memory layer above is still cleared.
      }
    }
  }

  private recordFailure(key: string, at: number): Promise<void> {
    return this.touchFailure(key, at).catch(() => undefined);
  }

  private startRefresh<T>(options: SwrOptions<T>): Promise<T> {
    const { key, fetcher, validate, now = () => Date.now() } = options;
    const freshTtlMs = options.freshTtlMs;
    const maxStaleMs = options.maxStaleMs ?? DEFAULT_MAX_STALE_MS;
    const existing = this.inFlight.get(key);
    if (existing) return existing as Promise<T>;

    const refresh = (async () => {
      try {
        const value = await fetcher();
        if (validate) {
          let valid = false;
          try {
            valid = validate(value);
          } catch {
            valid = false;
          }
          if (!valid) throw new InvalidCacheValueError(key);
        }
        const fetchedAt = now();
        const row: CacheEntryRow = {
          key,
          value: JSON.stringify(value),
          fetchedAt,
          freshTtlMs,
          maxStaleMs,
          failedAt: null,
          updatedAt: fetchedAt,
        };
        await this.writeRow(row);
        return value;
      } catch (error) {
        await this.recordFailure(key, now());
        throw error;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, refresh);
    return refresh;
  }

  async getOrFetch<T>(options: SwrOptions<T>): Promise<SwrResult<T>> {
    const { key, fetcher, validate, forceRefresh = false } = options;
    const now = options.now ?? (() => Date.now());
    const nowMs = now();
    const row = await this.readRow(key);

    let cachedValue: T | undefined;
    let cachedRowValid = false;
    if (row) {
      cachedValue = parseValue<T>(row, validate);
      cachedRowValid = cachedValue !== undefined;
      if (!cachedRowValid) {
        // Broken or invalid stored data is never served; act as a miss.
        await this.deleteKey(key).catch(() => undefined);
      }
    }

    const effectiveFreshTtlMs = row?.freshTtlMs ?? options.freshTtlMs;
    const effectiveMaxStaleMs = row?.maxStaleMs ?? options.maxStaleMs ?? DEFAULT_MAX_STALE_MS;

    let ageMs = 0;
    let staleDueToClockSkew = false;
    if (row && cachedRowValid) {
      const rawAge = nowMs - row.fetchedAt;
      if (!isFiniteTimestamp(row.fetchedAt)) {
        ageMs = effectiveFreshTtlMs;
        staleDueToClockSkew = true;
      } else if (rawAge < 0) {
        if (-rawAge <= MAX_CLOCK_SKEW_MS) {
          ageMs = 0;
        } else {
          // The clock moved backwards far past the stored timestamp.
          // Serve stale and refresh instead of trusting a future timestamp
          // as fresh forever.
          ageMs = effectiveFreshTtlMs;
          staleDueToClockSkew = true;
        }
      } else {
        ageMs = rawAge;
      }
    }

    const staleLimit = effectiveFreshTtlMs + effectiveMaxStaleMs;
    const freshResult = (status: "fresh" | "stale"): SwrResult<T> => ({
      value: cachedValue as T,
      status,
      fetchedAt: row!.fetchedAt,
      ageMs,
      freshTtlMs: effectiveFreshTtlMs,
      maxStaleMs: effectiveMaxStaleMs,
      failedAt: row!.failedAt,
    });

    if (row && cachedRowValid && !forceRefresh) {
      if (!staleDueToClockSkew && ageMs < effectiveFreshTtlMs) {
        return freshResult("fresh");
      }
      if (staleDueToClockSkew || ageMs < staleLimit) {
        // Stale-while-revalidate: return the stored value immediately and
        // refresh once in the background. Concurrent stale callers share
        // the same in-flight promise.
        void this.startRefresh(options).catch((error) => {
          options.onBackgroundError?.(error);
        });
        return freshResult("stale");
      }
    }

    // Expired, missing, or an explicit refresh.
    const hadUsableRow = Boolean(row && cachedRowValid);
    try {
      const value = await this.startRefresh(options);
      const refreshedAt = now();
      const newRow = await this.readRow(key);
      const refreshedAge = newRow ? Math.max(0, refreshedAt - newRow.fetchedAt) : 0;
      return {
        value,
        status: hadUsableRow ? "refreshed" : "miss",
        fetchedAt: newRow?.fetchedAt ?? refreshedAt,
        ageMs: refreshedAge,
        freshTtlMs: effectiveFreshTtlMs,
        maxStaleMs: effectiveMaxStaleMs,
        failedAt: null,
      };
    } catch (error) {
      // A stale value inside its maximum stale window is still preferable
      // to failing the request when an explicit refresh fails.
      if (hadUsableRow && !staleDueToClockSkew && ageMs < staleLimit) {
        const latestRow = await this.readRow(key).catch(() => undefined);
        return {
          value: cachedValue as T,
          status: "stale",
          fetchedAt: row!.fetchedAt,
          ageMs,
          freshTtlMs: effectiveFreshTtlMs,
          maxStaleMs: effectiveMaxStaleMs,
          failedAt: latestRow?.failedAt ?? now(),
        };
      }
      throw error;
    }
  }
}

const stores = new Set<CacheStore>();
const storesByDb = new WeakMap<object, CacheStore>();

export function getCacheStore(db: Db): CacheStore {
  let store = storesByDb.get(db as object);
  if (!store) {
    store = new CacheStore(db);
    storesByDb.set(db as object, store);
  }
  return store;
}

/** Reads a value through the stale-while-revalidate cache. */
export async function getCachedValue<T>(options: SwrOptions<T>): Promise<SwrResult<T>> {
  let store = options.store;
  if (!store) {
    if (!options.db) {
      throw new Error("getCachedValue requires either a db or a store");
    }
    store = getCacheStore(options.db);
  }
  return store.getOrFetch(options);
}

/** Alias kept for callers that think of the operation as SWR. */
export const swrCache = getCachedValue;

/** Clears every store's in-memory layer, leaving rows in the database. */
export function clearCacheMemoryForTests(): void {
  for (const store of stores) store.clearMemory();
}

export interface CacheResetMatcher {
  prefix?: string;
  suffix?: string;
  contains?: string;
}

/** Test-only synchronous reset used by the existing `reset*CacheForTests` helpers. */
export function resetCacheStoresForTests(matchers: CacheResetMatcher[]): void {
  for (const store of stores) store.resetSync(matchers);
}

/** Returns all anchor cache entries currently persisted (test/diagnostic helper). */
export async function listCacheEntries(db: Db): Promise<CacheEntryRow[]> {
  const rows = await db.select().from(cacheEntries);
  return rows.map((row) => ({
    key: row.key,
    value: row.value,
    fetchedAt: row.fetchedAt,
    freshTtlMs: row.freshTtlMs,
    maxStaleMs: row.maxStaleMs,
    failedAt: row.failedAt ?? null,
    updatedAt: row.updatedAt,
  }));
}

/** Removes all cache rows for a database (used by migrations/tests). */
export async function clearPersistentCache(db: Db): Promise<void> {
  await db.delete(cacheEntries);
}
