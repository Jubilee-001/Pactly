/**
 * Issue #259: database-backed stale-while-revalidate cache exercised with
 * an injected clock and fetcher. Covers fresh hits, stale hits with one
 * shared background refresh, blocking expired misses, shared in-flight
 * refreshes, failed refreshes keeping the stale value and recording the
 * failure time, invalid-value rejection, clock skew and invalidation.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { config } from "../src/config.js";
import { ensureAnchorCacheScope } from "../src/cache/anchor-scope.js";
import {
  clearCacheMemoryForTests,
  getCacheStore,
  getCachedValue,
  listCacheEntries,
  MAX_CLOCK_SKEW_MS,
  type SwrOptions,
} from "../src/cache/store.js";
import { discoverAnchorSepEndpoints } from "../src/anchor/stellar-toml.js";
import { closeDatabase, openTestDatabase } from "./helpers.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const TTL = 1_000;
const MAX_STALE = 5_000;

test("fresh cache hit returns the stored value without calling the fetcher", async () => {
  const opened = openTestDatabase();
  try {
    let now = 1_700_000_000_000;
    let calls = 0;
    const options: SwrOptions<string> = {
      db: opened.db,
      key: "test:fresh",
      freshTtlMs: TTL,
      maxStaleMs: MAX_STALE,
      now: () => now,
      fetcher: async () => {
        calls += 1;
        return "value-1";
      },
    };
    const first = await getCachedValue(options);
    assert.equal(first.status, "miss");
    assert.equal(first.value, "value-1");
    assert.equal(calls, 1);

    now += 500;
    const second = await getCachedValue(options);
    assert.equal(second.status, "fresh");
    assert.equal(second.value, "value-1");
    assert.equal(second.ageMs, 500);
    assert.equal(calls, 1);
  } finally {
    closeDatabase(opened);
  }
});

test("stale hit returns immediately and starts exactly one background refresh shared by callers", async () => {
  const opened = openTestDatabase();
  try {
    let now = 1_700_000_000_000;
    let calls = 0;
    const pending = deferred<string>();
    const options: SwrOptions<string> = {
      db: opened.db,
      key: "test:stale",
      freshTtlMs: TTL,
      maxStaleMs: MAX_STALE,
      now: () => now,
      fetcher: async () => {
        calls += 1;
        if (calls === 1) return "old";
        return pending.promise;
      },
    };
    assert.equal((await getCachedValue(options)).value, "old");

    now += TTL + 1;
    const [first, second] = await Promise.all([getCachedValue(options), getCachedValue(options)]);
    assert.equal(first.status, "stale");
    assert.equal(second.status, "stale");
    assert.equal(first.value, "old");
    assert.equal(second.value, "old");
    await flush();
    assert.equal(calls, 2, "only one background refresh for concurrent stale callers");

    pending.resolve("new");
    await flush();
    now += 10;
    const third = await getCachedValue(options);
    assert.equal(third.status, "fresh");
    assert.equal(third.value, "new");
    assert.equal(calls, 2);
  } finally {
    closeDatabase(opened);
  }
});

test("expired entry blocks on the refresh and returns the new value", async () => {
  const opened = openTestDatabase();
  try {
    let now = 1_700_000_000_000;
    let calls = 0;
    const options: SwrOptions<string> = {
      db: opened.db,
      key: "test:expired",
      freshTtlMs: TTL,
      maxStaleMs: MAX_STALE,
      now: () => now,
      fetcher: async () => {
        calls += 1;
        return `value-${calls}`;
      },
    };
    assert.equal((await getCachedValue(options)).value, "value-1");
    now += TTL + MAX_STALE + 1;
    const refreshed = await getCachedValue(options);
    assert.equal(refreshed.status, "refreshed");
    assert.equal(refreshed.value, "value-2");
    assert.equal(calls, 2);
  } finally {
    closeDatabase(opened);
  }
});

test("concurrent cold callers share one in-flight refresh per key", async () => {
  const opened = openTestDatabase();
  try {
    const pending = deferred<string>();
    let calls = 0;
    const options: SwrOptions<string> = {
      db: opened.db,
      key: "test:inflight",
      freshTtlMs: TTL,
      maxStaleMs: MAX_STALE,
      now: () => 1_700_000_000_000,
      fetcher: async () => {
        calls += 1;
        return pending.promise;
      },
    };
    const a = getCachedValue(options);
    const b = getCachedValue(options);
    await flush();
    assert.equal(calls, 1);
    pending.resolve("shared");
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.value, "shared");
    assert.equal(rb.value, "shared");
    assert.equal(calls, 1);
  } finally {
    closeDatabase(opened);
  }
});

test("a failed refresh keeps serving the stale value and records the failure time", async () => {
  const opened = openTestDatabase();
  try {
    let now = 1_700_000_000_000;
    let calls = 0;
    let fail = false;
    const options: SwrOptions<string> = {
      db: opened.db,
      key: "test:failed-refresh",
      freshTtlMs: TTL,
      maxStaleMs: MAX_STALE,
      now: () => now,
      fetcher: async () => {
        calls += 1;
        if (fail) throw new Error("anchor down");
        return "good";
      },
    };
    assert.equal((await getCachedValue(options)).value, "good");

    now += TTL + 10;
    const failedAt = now;
    fail = true;
    const stale = await getCachedValue(options);
    assert.equal(stale.status, "stale");
    assert.equal(stale.value, "good");
    assert.equal(calls, 2);
    await flush();

    const store = getCacheStore(opened.db);
    const row = await store.readRow("test:failed-refresh");
    assert.equal(row?.value, JSON.stringify("good"));
    assert.equal(row?.failedAt, failedAt);

    const entries = await listCacheEntries(opened.db);
    assert.ok(entries.some((entry) => entry.key === "test:failed-refresh" && entry.failedAt === failedAt));
  } finally {
    closeDatabase(opened);
  }
});

test("an invalid fetched value never replaces a good one", async () => {
  const opened = openTestDatabase();
  try {
    let now = 1_700_000_000_000;
    let candidate = "1.00";
    const options: SwrOptions<{ rate: string }> = {
      db: opened.db,
      key: "test:invalid-value",
      freshTtlMs: TTL,
      maxStaleMs: MAX_STALE,
      now: () => now,
      validate: (value) => {
        const rate = (value as { rate?: unknown })?.rate;
        return typeof rate === "string" && Number(rate) > 0;
      },
      fetcher: async () => ({ rate: candidate }),
    };
    assert.equal((await getCachedValue(options)).value.rate, "1.00");

    now += TTL + 10;
    candidate = "0.00";
    const stale = await getCachedValue(options);
    assert.equal(stale.status, "stale");
    assert.equal(stale.value.rate, "1.00");
    await flush();
    const row = await getCacheStore(opened.db).readRow("test:invalid-value");
    assert.deepEqual(JSON.parse(row!.value), { rate: "1.00" });
    assert.equal(row?.failedAt, now);
  } finally {
    closeDatabase(opened);
  }
});

test("the clock moving backwards does not keep a future timestamp fresh forever", async () => {
  const opened = openTestDatabase();
  try {
    let now = 1_700_000_000_000;
    let calls = 0;
    const options: SwrOptions<string> = {
      db: opened.db,
      key: "test:clock-skew",
      freshTtlMs: TTL,
      maxStaleMs: MAX_STALE,
      now: () => now,
      fetcher: async () => {
        calls += 1;
        return `value-${calls}`;
      },
    };
    await getCachedValue(options);
    // A small skew is clamped to age 0 (still fresh).
    now -= 500;
    const fresh = await getCachedValue(options);
    assert.equal(fresh.status, "fresh");
    assert.equal(fresh.ageMs, 0);
    assert.equal(calls, 1);

    // A large backward jump treats the entry as stale and refreshes it in
    // the background instead of trusting the future timestamp.
    now -= MAX_CLOCK_SKEW_MS * 2;
    const skewed = await getCachedValue(options);
    assert.equal(skewed.status, "stale");
    await flush();
    assert.equal(calls, 2);
  } finally {
    closeDatabase(opened);
  }
});

test("invalidation clears both the in-memory layer and the database rows", async () => {
  const opened = openTestDatabase();
  try {
    let calls = 0;
    const options: SwrOptions<string> = {
      db: opened.db,
      key: "scope:one",
      freshTtlMs: TTL,
      maxStaleMs: MAX_STALE,
      now: () => 1_700_000_000_000,
      fetcher: async () => {
        calls += 1;
        return `value-${calls}`;
      },
    };
    await getCachedValue(options);
    const store = getCacheStore(opened.db);
    await store.deletePrefix("scope:");
    assert.equal(await store.readRow("scope:one"), undefined);

    // A second "process" (new memory layer) sees an empty DB row too.
    clearCacheMemoryForTests();
    const after = await getCachedValue(options);
    assert.equal(after.status, "miss");
    assert.equal(after.value, "value-2");
    assert.equal(calls, 2);
  } finally {
    closeDatabase(opened);
  }
});

test("a changed TOML signing key invalidates dependent cache keys", async () => {
  const opened = openTestDatabase();
  const originalDomain = config.anchorHomeDomain;
  config.anchorHomeDomain = "anchor-a.example";
  try {
    const toml = (signingKey: string) => `
WEB_AUTH_ENDPOINT="https://anchor-a.example/auth"
SIGNING_KEY="${signingKey}"
ANCHOR_QUOTE_SERVER="https://anchor-a.example/sep38"

[[CURRENCIES]]
code="USDC"
issuer="GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"
`;
    const keyA = "GDKM7BQVFI7YFRKJZW7VP2QRTGGQBZIVIMSQ3EYKPXKN2ZFOZ6RA6OFY";
    const keyB = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    let body = toml(keyA);
    const fetchImpl = async () => ({ ok: true, status: 200, text: async () => body });

    await discoverAnchorSepEndpoints(config.anchorHomeDomain, fetchImpl, { db: opened.db });
    const store = getCacheStore(opened.db);
    const dependentKey = `anchor:${config.anchorHomeDomain}:rate`;
    await getCachedValue({
      db: opened.db,
      key: dependentKey,
      freshTtlMs: TTL,
      maxStaleMs: MAX_STALE,
      fetcher: async () => ({ rate: "41.20" }),
    });
    assert.ok(await store.readRow(dependentKey));

    body = toml(keyB);
    const updated = await discoverAnchorSepEndpoints(config.anchorHomeDomain, fetchImpl, {
      db: opened.db,
      forceRefresh: true,
    });
    assert.equal(updated.signingKey, keyB);
    assert.equal(await store.readRow(dependentKey), undefined, "dependent key invalidated");
    assert.ok(await store.readRow(`anchor:${config.anchorHomeDomain}:toml`), "new toml stored");
  } finally {
    config.anchorHomeDomain = originalDomain;
    closeDatabase(opened);
  }
});

test("a changed ANCHOR_HOME_DOMAIN invalidates every old anchor key", async () => {
  const opened = openTestDatabase();
  const originalDomain = config.anchorHomeDomain;
  try {
    config.anchorHomeDomain = "old-anchor.example";
    const first = await ensureAnchorCacheScope(opened.db, config.anchorHomeDomain);
    await getCachedValue({
      db: opened.db,
      key: `anchor:${config.anchorHomeDomain}:rate`,
      freshTtlMs: TTL,
      maxStaleMs: MAX_STALE,
      fetcher: async () => ({ rate: "41.20" }),
    });
    assert.ok((await first.store.readRow(`anchor:old-anchor.example:rate`)));

    config.anchorHomeDomain = "new-anchor.example";
    const second = await ensureAnchorCacheScope(opened.db, config.anchorHomeDomain);
    assert.equal(await second.store.readRow(`anchor:old-anchor.example:rate`), undefined);
  } finally {
    config.anchorHomeDomain = originalDomain;
    closeDatabase(opened);
  }
});
