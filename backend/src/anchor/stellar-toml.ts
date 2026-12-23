/**
 * Fetches and parses `ANCHOR_HOME_DOMAIN`'s `stellar.toml` for the SEP
 * endpoints this story (and later ones) need -- never the USDC currency
 * `scripts/src/toml.ts` resolves; different data, same discovery discipline
 * (AD-10). Re-derives that module's shape (pure parsing, a thin injectable
 * `fetch` seam defaulting to the real network call) rather than importing
 * it: `backend` and `scripts` are separate npm workspaces.
 *
 * Every endpoint returned here comes only from the fetched body -- nothing
 * is ever hard-coded, and the story's own manual check (`git grep` for a
 * literal SEP-10 URL) is exactly what this module exists to make pass.
 */
import { parse } from "smol-toml";

import { anchorCacheKey, ensureAnchorCacheScope } from "../cache/anchor-scope.js";
import { db as defaultDb, type Db } from "../db/client.js";
import { AnchorDiscoveryError } from "./errors.js";

const STELLAR_TOML_PATH = "/.well-known/stellar.toml";
// A host that accepts the connection and never answers must not hang the
// caller forever with no output and no exit.
const REQUEST_TIMEOUT_MS = 10_000;

/** Minimal shape this module needs from `fetch`, so a test can stub it
 * without touching the network -- same shape as `scripts/src/anchor.ts`'s
 * `FetchLike`. */
export type FetchLike = (url: string) => Promise<Pick<Response, "ok" | "status" | "text">>;

function defaultFetch(url: string): Promise<Pick<Response, "ok" | "status" | "text">> {
  return fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

/** Fetches `homeDomain`'s `stellar.toml` body. Throws
 * {@link AnchorDiscoveryError}, naming the domain, on any network failure
 * or non-OK response -- nothing proceeds to parsing, let alone the anchor's
 * SEP-10 exchange, past this point. */
export async function fetchAnchorToml(homeDomain: string, fetchImpl: FetchLike = defaultFetch): Promise<string> {
  const url = `https://${homeDomain}${STELLAR_TOML_PATH}`;
  let response: Pick<Response, "ok" | "status" | "text">;
  try {
    response = await fetchImpl(url);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorDiscoveryError(`Could not reach ${homeDomain} (${url}): ${reason}`);
  }
  if (!response.ok) {
    throw new AnchorDiscoveryError(`${homeDomain} returned HTTP ${response.status} for ${url}`);
  }
  return response.text();
}

/** The anchor's SEP endpoints, exactly as declared in its `stellar.toml` --
 * `webAuthEndpoint` and `signingKey` are required (this story's own SEP-10
 * exchange cannot proceed without them); the rest are optional because
 * later stories, not this one, are the first to need them. */
export interface AnchorSepEndpoints {
  /** SEP-10's own endpoint. */
  webAuthEndpoint: string;
  /** The anchor's signing key, used to confirm a SEP-10 challenge really
   * came from this anchor before this backend ever signs one. */
  signingKey: string;
  /** SEP-6, read here (not called) so Story 2.3/2.4 do not have to
   * re-parse `stellar.toml` themselves. */
  transferServer?: string;
  /** SEP-12. */
  kycServer?: string;
  /** SEP-38. */
  quoteServer?: string;
  /** `[[CURRENCIES]]` entries used by the anchor, including display precision. */
  currencies: Array<{ code?: string; issuer?: string; displayDecimals?: number }>;
}

function requireField(toml: Record<string, unknown>, key: string, homeDomain: string): string {
  const value = toml[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new AnchorDiscoveryError(`${homeDomain}'s stellar.toml is missing required field "${key}"`);
  }
  return value.trim();
}

/** Same as {@link requireField}, plus: the URL must declare `https:` --
 * refused before it is ever used to request a challenge from or submit a
 * signed one to, since a `stellar.toml` served over HTTPS declaring a
 * plain-`http:` `WEB_AUTH_ENDPOINT` cannot be trusted to reach the anchor
 * it claims to. */
function requireHttpsUrlField(toml: Record<string, unknown>, key: string, homeDomain: string): string {
  const value = requireField(toml, key, homeDomain);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AnchorDiscoveryError(`${homeDomain}'s stellar.toml field "${key}" is not a valid URL: "${value}"`);
  }
  if (url.protocol !== "https:") {
    throw new AnchorDiscoveryError(`${homeDomain}'s stellar.toml field "${key}" must be an https: URL, got "${value}"`);
  }
  return value;
}

function optionalField(toml: Record<string, unknown>, key: string): string | undefined {
  const value = toml[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** Parses a fetched `stellar.toml` body into the SEP endpoints this backend
 * reads. Pure text-in, value-out -- no network call lives here, only the
 * decision of what the fetched body means (mirrors `scripts/src/toml.ts`'s
 * `resolveUsdcAsset`). */
export function parseSepEndpoints(tomlBody: string, homeDomain: string): AnchorSepEndpoints {
  let parsed: unknown;
  try {
    parsed = parse(tomlBody);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorDiscoveryError(`${homeDomain}'s stellar.toml is not valid TOML: ${reason}`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new AnchorDiscoveryError(`${homeDomain}'s stellar.toml did not parse to a table`);
  }
  const table = parsed as Record<string, unknown>;
  const rawCurrencies = table.CURRENCIES;
  const currencies: AnchorSepEndpoints["currencies"] = Array.isArray(rawCurrencies)
    ? rawCurrencies
        .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
        .map((entry) => ({
          code: typeof entry.code === "string" ? entry.code.trim() : undefined,
          issuer: typeof entry.issuer === "string" ? entry.issuer.trim() : undefined,
          displayDecimals:
            typeof entry.display_decimals === "number" && Number.isInteger(entry.display_decimals)
              ? entry.display_decimals
              : undefined,
        }))
    : [];
  return {
    webAuthEndpoint: requireHttpsUrlField(table, "WEB_AUTH_ENDPOINT", homeDomain),
    signingKey: requireField(table, "SIGNING_KEY", homeDomain),
    transferServer: optionalField(table, "TRANSFER_SERVER"),
    kycServer: optionalField(table, "KYC_SERVER"),
    quoteServer: optionalField(table, "ANCHOR_QUOTE_SERVER"),
    currencies,
  };
}

export const TOML_DISCOVERY_CACHE_TTL_MS = 5 * 60_000;
export const TOML_DISCOVERY_CACHE_MAX_STALE_MS = 24 * 60 * 60 * 1000;

export interface DiscoverAnchorSepEndpointsOptions {
  /** Database whose cache table backs the discovered endpoints. */
  db?: Db;
  /** Injectable clock returning epoch milliseconds. */
  now?: () => number;
  /** Bypasses (and, on success, refreshes) the cached endpoints. */
  forceRefresh?: boolean;
}

function isValidAnchorSepEndpoints(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const endpoints = value as Partial<AnchorSepEndpoints>;
  return (
    typeof endpoints.webAuthEndpoint === "string" &&
    endpoints.webAuthEndpoint.trim() !== "" &&
    typeof endpoints.signingKey === "string" &&
    endpoints.signingKey.trim() !== "" &&
    Array.isArray(endpoints.currencies)
  );
}

/** Fetches and parses `homeDomain`'s `stellar.toml` through the shared
 * database cache -- the entry point `../services/auth.ts` uses. */
export async function discoverAnchorSepEndpoints(
  homeDomain: string,
  fetchImpl: FetchLike = defaultFetch,
  options: DiscoverAnchorSepEndpointsOptions = {},
): Promise<AnchorSepEndpoints> {
  const db = options.db ?? defaultDb;
  const { store } = await ensureAnchorCacheScope(db, homeDomain);
  const key = anchorCacheKey(homeDomain, "toml");
  const previous = await store.peek<AnchorSepEndpoints>(key, isValidAnchorSepEndpoints);
  const result = await store.getOrFetch<AnchorSepEndpoints>({
    key,
    freshTtlMs: TOML_DISCOVERY_CACHE_TTL_MS,
    maxStaleMs: TOML_DISCOVERY_CACHE_MAX_STALE_MS,
    now: options.now,
    forceRefresh: options.forceRefresh,
    validate: isValidAnchorSepEndpoints,
    fetcher: async () => {
      const body = await fetchAnchorToml(homeDomain, fetchImpl);
      const parsed = parseSepEndpoints(body, homeDomain);
      if (previous?.value.signingKey && parsed.signingKey !== previous.value.signingKey) {
        // A changed signing key invalidates every value derived from the
        // old anchor identity. The new toml value is written after this
        // fetcher resolves.
        await store.deletePrefix("anchor:");
      }
      return parsed;
    },
  });
  return result.value;
}
