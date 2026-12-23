/**
 * `GET /rate`: the local-currency price of one USDC, so the frontend can
 * show every amount in TRY without ever naming USDC. Derived from the
 * anchor's own SEP-38 indicative price for exactly 1 USDC
 * (`fetchIndicativePrice({ amount: "10000000" })` -- 7 decimals), never a
 * hard-coded rate (NFR12); the currency is whatever the anchor advertises,
 * which for this anchor is TRY.
 *
 * Cached in the database (with an in-memory layer in front) for 60
 * seconds and served stale while a single refresh runs after that. When the
 * anchor is unreachable the last good rate is served with its original
 * `quotedAt`, so a caller can see it is stale; only with no good value ever
 * fetched does this throw {@link RateUnavailableError}.
 */
import { config } from "../config.js";
import { anchorCacheKey, ensureAnchorCacheScope } from "../cache/anchor-scope.js";
import { resetCacheStoresForTests, type CacheLookupStatus } from "../cache/store.js";
import { db as defaultDb, type Db } from "../db/client.js";
import { fetchIndicativePrice, type Sep38FetchLike } from "../anchor/sep38.js";

/** 1 USDC in smallest units (7 decimals). */
const ONE_USDC = "10000000";
export const RATE_CACHE_TTL_MS = 60_000;
export const RATE_CACHE_MAX_STALE_MS = 24 * 60 * 60 * 1000;

export class RateUnavailableError extends Error {
  constructor(message = "The exchange rate is unavailable right now.") {
    super(message);
    this.name = "RateUnavailableError";
  }
}

export interface TryRate {
  /** Local currency per 1 USDC, a plain decimal string (e.g. `"41.20"`). */
  rate: string;
  /** The anchor's advertised fiat currency -- `"TRY"`. */
  currency: string;
  decimals: number;
  /** Epoch seconds the underlying price was fetched at. */
  quotedAt: number;
}

export interface GetTryRateOptions {
  fetchImpl?: Sep38FetchLike;
  /** Epoch milliseconds -- defaults to `Date.now()`. */
  now?: () => number;
  /** Database whose cache table backs the rate; defaults to the app DB. */
  db?: Db;
  /** Skip fresh/stale hits and refresh now (not used by GET /rate). */
  forceRefresh?: boolean;
}

export interface TryRateCacheMeta {
  status: CacheLookupStatus;
  ageMs: number;
  fetchedAtMs: number;
  freshTtlMs: number;
  maxStaleMs: number;
  failedAtMs: number | null;
}

export interface TryRateResult {
  rate: TryRate;
  cache: TryRateCacheMeta;
}

function isValidTryRate(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<TryRate>;
  if (typeof candidate.rate !== "string") return false;
  const rate = candidate.rate.trim();
  if (!/^\d+(?:\.\d+)?$/.test(rate) || !(Number(rate) > 0)) return false;
  if (typeof candidate.currency !== "string" || candidate.currency.trim() === "") return false;
  if (
    typeof candidate.decimals !== "number" ||
    !Number.isInteger(candidate.decimals) ||
    candidate.decimals < 0 ||
    candidate.decimals > 7
  ) {
    return false;
  }
  if (typeof candidate.quotedAt !== "number" || !Number.isFinite(candidate.quotedAt) || candidate.quotedAt <= 0) {
    return false;
  }
  return true;
}

export async function getTryRateWithMeta(options: GetTryRateOptions = {}): Promise<TryRateResult> {
  const db = options.db ?? defaultDb;
  const { homeDomain, store } = await ensureAnchorCacheScope(db, config.anchorHomeDomain);
  const now = options.now ?? (() => Date.now());
  try {
    const result = await store.getOrFetch<TryRate>({
      key: anchorCacheKey(homeDomain, "rate"),
      freshTtlMs: RATE_CACHE_TTL_MS,
      maxStaleMs: RATE_CACHE_MAX_STALE_MS,
      now,
      forceRefresh: options.forceRefresh,
      validate: isValidTryRate,
      fetcher: async () => {
        const price = await fetchIndicativePrice(
          { amount: ONE_USDC },
          { fetchImpl: options.fetchImpl, now: options.now, db, bypassPriceCache: true },
        );
        return {
          rate: price.fiat.amount,
          currency: price.fiat.currency,
          decimals: price.fiat.decimals,
          quotedAt: price.quotedAt,
        };
      },
    });
    return {
      rate: result.value,
      cache: {
        status: result.status,
        ageMs: result.ageMs,
        fetchedAtMs: result.fetchedAt,
        freshTtlMs: result.freshTtlMs,
        maxStaleMs: result.maxStaleMs,
        failedAtMs: result.failedAt,
      },
    };
  } catch (error) {
    throw new RateUnavailableError(
      `Could not fetch the exchange rate: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function getTryRate(options: GetTryRateOptions = {}): Promise<TryRate> {
  return (await getTryRateWithMeta(options)).rate;
}

/** Test-only: clears the cached rate (both memory and database) so each test starts fresh. */
export function resetRateCacheForTests(): void {
  resetCacheStoresForTests([{ suffix: ":rate" }]);
}

/** Exposed for cache tests that assert the anchor home domain invalidation scope. */
export const RATE_CACHE_KEY_SUFFIX = "rate";

export function currentRateCacheKey(homeDomain: string = config.anchorHomeDomain): string {
  return anchorCacheKey(homeDomain, RATE_CACHE_KEY_SUFFIX);
}
