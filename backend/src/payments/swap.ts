/**
 * Issue #257: covering a booking deposit's missing USDC by swapping another
 * asset the client already holds through Stellar's classic strict-receive
 * path payment -- a payment from the client's account to itself.
 *
 * Every amount this module exposes or accepts is an integer string in the
 * asset's smallest unit (7 decimals for Stellar classic assets). Horizon's
 * own decimal fields are converted with exact string/BigInt arithmetic at
 * the boundary; no floating point is ever used. The module never signs
 * anything: it builds an unsigned envelope the client signs, and the
 * service layer submits it through the same pipeline as a balance payment.
 */
import {
  Account,
  Asset,
  BASE_FEE,
  Horizon,
  Operation,
  Transaction,
  TransactionBuilder,
  rpc,
  type Horizon as HorizonTypes,
} from "@stellar/stellar-sdk";

import { config } from "../config.js";
import { defaultHorizonUrl } from "../anchor/trustline.js";
import type { UsdcAsset } from "../anchor/usdc.js";
import { PaymentUnavailableError } from "./errors.js";

const SMALLEST_UNIT_DECIMALS = 7;
const STROOPS_PER_UNIT = 10n ** BigInt(SMALLEST_UNIT_DECIMALS);
const MAX_INT64_STROOPS = 9223372036854775807n;
/** Stellar's base reserve is 0.5 XLM (5,000,000 stroops). */
export const BASE_RESERVE_STROOPS = 5_000_000n;
/** The unsigned path payment's own timeout -- same 5-minute rule as a balance payment. */
export const SWAP_TRANSACTION_TIMEOUT_SECONDS = 5 * 60;
/** Default path-payment slippage allowance, in basis points (1%). */
export const DEFAULT_SWAP_SLIPPAGE_BPS = 100;
/** Default lifetime of a quoted path payment, in seconds. */
export const DEFAULT_SWAP_QUOTE_TTL_SECONDS = 60;

export class NoSwapPathError extends Error {
  constructor(message = "No path can convert one of your assets into the missing USDC.") {
    super(message);
    this.name = "NoSwapPathError";
  }
}

export class SwapOptionNotFoundError extends Error {
  constructor(message = "That asset is not one of the swap options for this deposit.") {
    super(message);
    this.name = "SwapOptionNotFoundError";
  }
}

export class SwapQuoteExpiredError extends Error {
  constructor(message = "This swap quote has expired. Get a fresh quote before signing.") {
    super(message);
    this.name = "SwapQuoteExpiredError";
  }
}

export class SwapPathUnavailableError extends Error {
  constructor(message = "That swap path is no longer available. Get a fresh quote.") {
    super(message);
    this.name = "SwapPathUnavailableError";
  }
}

export class SwapXdrMismatchError extends Error {
  constructor(message = "This transaction doesn't match the swap quote Pactly built for this booking.") {
    super(message);
    this.name = "SwapXdrMismatchError";
  }
}

export interface SwapAssetRef {
  /** Horizon-style asset type: `native`, `credit_alphanum4` or `credit_alphanum12`. */
  type: string;
  /** `XLM` for native, otherwise the credit asset's code. */
  code: string;
  issuer?: string;
}

export interface SwapAccountBalance {
  balance?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  selling_liabilities?: string;
  buying_liabilities?: string;
}

/** The slice of Horizon's account response this module reads. */
export interface SwapHorizonAccount {
  balances: SwapAccountBalance[];
  subentry_count?: number;
  num_sponsoring?: number;
  num_sponsored?: number;
}

export interface HorizonPathRecord {
  source_asset_type: string;
  source_asset_code?: string;
  source_asset_issuer?: string;
  source_amount: string;
  destination_asset_type?: string;
  destination_asset_code?: string;
  destination_asset_issuer?: string;
  destination_amount?: string;
  path?: Array<{
    asset_type: string;
    asset_code?: string;
    asset_issuer?: string;
  }>;
}

export interface SwapPathSearchParams {
  sourceAccount: string;
  destinationAsset: { code: string; issuer: string };
  /** Integer smallest-unit string -- converted to Horizon's decimal only by the default seam. */
  destinationAmount: string;
}

export interface SwapHorizonDeps {
  /** Overrides Horizon's account load. */
  loadAccount?: (account: string) => Promise<SwapHorizonAccount>;
  /** Overrides Horizon's strict-receive path search (integer destination amount in). */
  findStrictReceivePaths?: (params: SwapPathSearchParams) => Promise<HorizonPathRecord[]>;
  /** Alias accepted by tests/older callers. */
  strictReceivePaths?: (params: SwapPathSearchParams) => Promise<HorizonPathRecord[]>;
  /** Alias accepted by tests/older callers. */
  searchPaths?: (params: SwapPathSearchParams) => Promise<HorizonPathRecord[]>;
  /** Overrides account loading for transaction building (sequence number). */
  getAccount?: (publicKey: string) => Promise<Account>;
  /** Overrides the path-payment submission seam. */
  sendTransaction?: (tx: Transaction) => Promise<rpc.Api.SendTransactionResponse>;
  waitForTransaction?: (hash: string) => Promise<rpc.Api.GetTransactionResponse>;
}

function defaultLoadHorizonAccount(account: string): Promise<SwapHorizonAccount> {
  return new Horizon.Server(defaultHorizonUrl()).loadAccount(account) as Promise<HorizonTypes.AccountResponse & SwapHorizonAccount>;
}

function defaultStrictReceivePaths(params: SwapPathSearchParams): Promise<HorizonPathRecord[]> {
  const server = new Horizon.Server(defaultHorizonUrl());
  const asset = new Asset(params.destinationAsset.code, params.destinationAsset.issuer);
  return server
    .strictReceivePaths(params.sourceAccount, asset, stroopsToDecimalString(params.destinationAmount))
    .call()
    .then((page) => page.records as unknown as HorizonPathRecord[]);
}

export function resolvePathSearch(
  deps: SwapHorizonDeps,
): (params: SwapPathSearchParams) => Promise<HorizonPathRecord[]> {
  return deps.findStrictReceivePaths ?? deps.strictReceivePaths ?? deps.searchPaths ?? defaultStrictReceivePaths;
}

export function resolveLoadAccount(deps: SwapHorizonDeps): (account: string) => Promise<SwapHorizonAccount> {
  return deps.loadAccount ?? defaultLoadHorizonAccount;
}

function defaultGetAccount(publicKey: string): Promise<Account> {
  return new rpc.Server(config.sorobanRpcUrl).getAccount(publicKey);
}

/**
 * Converts a decimal Stellar amount into an integer smallest-unit string.
 * `ceil` rounds an over-precise value up to the next stroop (used for quoted
 * send amounts so a ceiling never under-funds an operation).
 */
export function parseDecimalToStroops(value: string, options: { ceil?: boolean } = {}): bigint {
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    throw new TypeError(`amount must be a non-negative decimal string, got "${value}"`);
  }
  const [whole = "0", fraction = ""] = trimmed.split(".");
  const padded = fraction.padEnd(SMALLEST_UNIT_DECIMALS, "0");
  let stroops = BigInt(whole) * STROOPS_PER_UNIT + BigInt(padded.slice(0, SMALLEST_UNIT_DECIMALS) || "0");
  if (options.ceil && /[1-9]/.test(padded.slice(SMALLEST_UNIT_DECIMALS))) {
    stroops += 1n;
  }
  return stroops;
}

export function stroopsToDecimalString(stroops: string | bigint): string {
  const value = typeof stroops === "string" ? BigInt(stroops) : stroops;
  if (value < 0n) {
    throw new TypeError("amount must not be negative");
  }
  const whole = value / STROOPS_PER_UNIT;
  const fraction = (value % STROOPS_PER_UNIT).toString().padStart(SMALLEST_UNIT_DECIMALS, "0");
  return `${whole}.${fraction}`;
}

function positiveIntegerString(value: string, label: string): bigint {
  if (!/^\d+$/.test(value)) {
    throw new TypeError(`${label} must be a non-negative integer string, got "${value}"`);
  }
  const parsed = BigInt(value);
  if (parsed > MAX_INT64_STROOPS) {
    throw new TypeError(`${label} exceeds Stellar's int64 stroop maximum, got "${value}"`);
  }
  return parsed;
}

/**
 * Stellar's minimum native balance requirement:
 * `(2 + subentries + sponsoring - sponsored) * base_reserve`.
 * Sponsored accounts can have fewer than one base reserve (or zero when
 * fully sponsored) -- clamped at zero, and a zero-XLM account never has
 * native balance to offer.
 */
export function minimumNativeReserveStroops(account: Pick<SwapHorizonAccount, "subentry_count" | "num_sponsoring" | "num_sponsored">): bigint {
  const subentries = BigInt(Math.max(0, Math.trunc(account.subentry_count ?? 0)));
  const sponsoring = BigInt(Math.max(0, Math.trunc(account.num_sponsoring ?? 0)));
  const sponsored = BigInt(Math.max(0, Math.trunc(account.num_sponsored ?? 0)));
  const units = 2n + subentries + sponsoring - sponsored;
  return units > 0n ? units * BASE_RESERVE_STROOPS : 0n;
}

export function assetTypeForCode(code: string): string {
  return code.length <= 4 ? "credit_alphanum4" : "credit_alphanum12";
}

export function assetKey(ref: { type?: string; code?: string; issuer?: string }): string {
  if (ref.type === "native" || (!ref.issuer && ref.code === "XLM")) return "native";
  return `${ref.code ?? ""}:${ref.issuer ?? ""}`;
}

export function assetRefFromHorizon(type: string, code?: string, issuer?: string): SwapAssetRef {
  if (type === "native") return { type: "native", code: "XLM" };
  return { type, code: code ?? "", issuer: issuer ?? "" };
}

export function assetRefFromKey(key: string): SwapAssetRef {
  if (key === "native") return { type: "native", code: "XLM" };
  const separator = key.indexOf(":");
  const code = separator >= 0 ? key.slice(0, separator) : key;
  const issuer = separator >= 0 ? key.slice(separator + 1) : "";
  return { type: assetTypeForCode(code), code, issuer };
}

export function assetFromRef(ref: SwapAssetRef): Asset {
  if (ref.type === "native") return Asset.native();
  return new Asset(ref.code, ref.issuer);
}

export interface SpendableBalance {
  asset: SwapAssetRef;
  available: string;
}

/**
 * The balances on an account that can actually be spent, in smallest units:
 * non-native balances subtract `selling_liabilities` (funds committed to
 * open offers), and the native balance additionally protects the account's
 * minimum reserve (sponsorship-aware, never negative).
 */
export function spendableAssetBalances(account: SwapHorizonAccount): SpendableBalance[] {
  const reserve = minimumNativeReserveStroops(account);
  const byAsset = new Map<string, bigint>();
  for (const line of account.balances) {
    let available: bigint;
    let ref: SwapAssetRef;
    try {
      const balance = parseDecimalToStroops(line.balance ?? "0");
      const sellingLiabilities = parseDecimalToStroops(line.selling_liabilities ?? "0");
      if (line.asset_type === "native") {
        ref = { type: "native", code: "XLM" };
        available = balance - sellingLiabilities - reserve;
      } else {
        if (!line.asset_code || !line.asset_issuer) continue;
        ref = { type: line.asset_type ?? assetTypeForCode(line.asset_code), code: line.asset_code, issuer: line.asset_issuer };
        available = balance - sellingLiabilities;
      }
    } catch {
      continue;
    }
    if (available <= 0n) continue;
    const key = assetKey(ref);
    byAsset.set(key, (byAsset.get(key) ?? 0n) + available);
  }
  return [...byAsset.entries()].map(([key, available]) => ({
    asset: assetRefFromKey(key),
    available: available.toString(),
  }));
}

export interface SwapOption {
  sourceAsset: SwapAssetRef;
  /** Alias for `sourceAsset` (convenient for list rendering). */
  asset: SwapAssetRef;
  /** Integer smallest-unit amount of the source asset needed for the quote. */
  neededAmount: string;
  /** Alias for `neededAmount`. */
  sourceAmount: string;
  /** Integer smallest-unit spendable balance of the source asset. */
  availableAmount: string;
  /** Intermediate assets between source and destination. */
  path: SwapAssetRef[];
  destinationAsset: { code: string; issuer: string };
  /** Integer smallest-unit missing USDC amount. */
  destinationAmount: string;
}

export interface SwapOptionsResult {
  missingAmount: string;
  destinationAsset: { code: string; issuer: string };
  options: SwapOption[];
}

function normalizePath(path: HorizonPathRecord["path"]): SwapAssetRef[] {
  if (!Array.isArray(path)) return [];
  const normalized: SwapAssetRef[] = [];
  for (const entry of path) {
    if (!entry || typeof entry.asset_type !== "string") continue;
    if (entry.asset_type !== "native" && (!entry.asset_code || !entry.asset_issuer)) {
      throw new NoSwapPathError("The swap path contains an incomplete asset.");
    }
    normalized.push(assetRefFromHorizon(entry.asset_type, entry.asset_code, entry.asset_issuer));
  }
  return normalized;
}

/**
 * Turns Horizon strict-receive records into one option per spendable source
 * asset, keeping the cheapest quoted path for each asset and discarding any
 * path that needs more than the account can actually spend (after offers and
 * the native reserve).
 */
export function selectSwapOptions(params: {
  account: SwapHorizonAccount;
  usdc: Pick<UsdcAsset, "code" | "issuer">;
  missingAmount: string;
  records: HorizonPathRecord[];
}): SwapOption[] {
  const missing = BigInt(params.missingAmount);
  if (missing <= 0n) return [];
  const destinationKey = assetKey({ type: assetTypeForCode(params.usdc.code), code: params.usdc.code, issuer: params.usdc.issuer });
  const spendable = new Map(
    spendableAssetBalances(params.account).map((entry) => [assetKey(entry.asset), BigInt(entry.available)]),
  );

  const bestBySource = new Map<
    string,
    { needed: bigint; available: bigint; asset: SwapAssetRef; path: SwapAssetRef[] }
  >();

  for (const record of params.records) {
    let sourceAsset: SwapAssetRef;
    try {
      sourceAsset = assetRefFromHorizon(
        record.source_asset_type,
        record.source_asset_code,
        record.source_asset_issuer,
      );
    } catch {
      continue;
    }
    if (record.source_asset_type !== "native" && (!record.source_asset_code || !record.source_asset_issuer)) {
      continue;
    }
    if (
      record.destination_asset_type !== undefined &&
      record.destination_asset_type !== "native"
    ) {
      if (
        record.destination_asset_code !== params.usdc.code ||
        record.destination_asset_issuer !== params.usdc.issuer
      ) {
        continue;
      }
    }
    const sourceKey = assetKey(sourceAsset);
    if (sourceKey === destinationKey) continue;
    const available = spendable.get(sourceKey);
    if (available === undefined || available <= 0n) continue;

    let needed: bigint;
    try {
      needed = parseDecimalToStroops(record.source_amount, { ceil: true });
    } catch {
      continue;
    }
    if (needed <= 0n || needed > available) continue;
    let path: SwapAssetRef[];
    try {
      path = normalizePath(record.path);
    } catch {
      continue;
    }
    const existing = bestBySource.get(sourceKey);
    if (!existing || needed < existing.needed) {
      bestBySource.set(sourceKey, { needed, available, asset: sourceAsset, path });
    }
  }

  return [...bestBySource.values()]
    .sort((a, b) => assetKey(a.asset).localeCompare(assetKey(b.asset)))
    .map((entry) => ({
      sourceAsset: entry.asset,
      asset: entry.asset,
      neededAmount: entry.needed.toString(),
      sourceAmount: entry.needed.toString(),
      availableAmount: entry.available.toString(),
      path: entry.path,
      destinationAsset: { code: params.usdc.code, issuer: params.usdc.issuer },
      destinationAmount: missing.toString(),
    }));
}

export function maxSendAmountForQuote(
  sourceAmount: string,
  slippageBps: number,
  availableAmount?: string,
): string {
  const amount = BigInt(sourceAmount);
  if (!Number.isInteger(slippageBps) || slippageBps < 0) {
    throw new TypeError(`slippageBps must be a non-negative integer, got ${slippageBps}`);
  }
  const ceil = (amount * (10_000n + BigInt(slippageBps)) + 9_999n) / 10_000n;
  if (availableAmount !== undefined) {
    const available = BigInt(availableAmount);
    const capped = ceil > available ? available : ceil;
    return (capped < amount ? amount : capped).toString();
  }
  return ceil.toString();
}

/**
 * Reads the client's account balance and asks Horizon for strict-receive
 * paths into the missing USDC amount. Returns the missing amount (or `"0"`
 * when the client's spendable USDC already covers the deposit) and one
 * option per convertible spendable asset.
 */
export async function listConvertibleAssets(params: {
  account: string;
  usdc: Pick<UsdcAsset, "code" | "issuer">;
  depositAmount: string;
  deps?: SwapHorizonDeps;
}): Promise<SwapOptionsResult> {
  const deps = params.deps ?? {};
  let account: SwapHorizonAccount;
  try {
    account = await resolveLoadAccount(deps)(params.account);
  } catch (error) {
    throw new PaymentUnavailableError(
      `Could not read the account balances from Horizon: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const destinationKey = assetKey({
    type: assetTypeForCode(params.usdc.code),
    code: params.usdc.code,
    issuer: params.usdc.issuer,
  });
  const usdcSpendable =
    spendableAssetBalances(account).find((entry) => assetKey(entry.asset) === destinationKey)?.available ?? "0";
  const deposit = BigInt(params.depositAmount);
  const haveUsdc = BigInt(usdcSpendable);
  const missing = deposit > haveUsdc ? deposit - haveUsdc : 0n;
  if (missing <= 0n) {
    return {
      missingAmount: "0",
      destinationAsset: { code: params.usdc.code, issuer: params.usdc.issuer },
      options: [],
    };
  }

  let records: HorizonPathRecord[];
  try {
    const result = await resolvePathSearch(deps)({
      sourceAccount: params.account,
      destinationAsset: { code: params.usdc.code, issuer: params.usdc.issuer },
      destinationAmount: missing.toString(),
    });
    records = Array.isArray(result) ? result : ((result as { records?: HorizonPathRecord[] })?.records ?? []);
  } catch (error) {
    throw new PaymentUnavailableError(
      `Could not search the Stellar network for a swap path: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const options = selectSwapOptions({
    account,
    usdc: params.usdc,
    missingAmount: missing.toString(),
    records,
  });
  return {
    missingAmount: missing.toString(),
    destinationAsset: { code: params.usdc.code, issuer: params.usdc.issuer },
    options,
  };
}

export interface BuildSwapPathPaymentInput {
  /** Source and destination are the same client account (a path payment to self). */
  sourceAddress: string;
  destinationAddress?: string;
  sourceAsset: SwapAssetRef;
  destinationAsset: { code: string; issuer: string };
  /** Integer smallest-unit destination amount (the missing USDC). */
  destinationAmount: string;
  /** Integer smallest-unit maximum source amount (quoted amount + slippage). */
  sendMaxAmount: string;
  /** Intermediate assets (`path` only; excludes source and destination). */
  path: SwapAssetRef[];
}

export interface BuildSwapPathPaymentResult {
  unsignedXdr: string;
  txHash: string;
}

export async function buildSwapPathPaymentTransaction(
  input: BuildSwapPathPaymentInput,
  deps: Pick<SwapHorizonDeps, "getAccount"> = {},
): Promise<BuildSwapPathPaymentResult> {
  const getAccount = deps.getAccount ?? defaultGetAccount;
  const sourceAmount = positiveIntegerString(input.destinationAmount, "destinationAmount");
  const sendMax = positiveIntegerString(input.sendMaxAmount, "sendMaxAmount");
  if (sourceAmount <= 0n) throw new TypeError("destinationAmount must be greater than zero");
  if (sendMax <= 0n) throw new TypeError("sendMaxAmount must be greater than zero");
  const sourceAccount = await getAccount(input.sourceAddress);
  const sendAsset = assetFromRef(input.sourceAsset);
  const destAsset = new Asset(input.destinationAsset.code, input.destinationAsset.issuer);
  const path = input.path.map((entry) => assetFromRef(entry));
  const tx = new TransactionBuilder(sourceAccount, {
    fee: BASE_FEE,
    networkPassphrase: config.stellarNetworkPassphrase,
  })
    .addOperation(
      Operation.pathPaymentStrictReceive({
        sendAsset,
        sendMax: stroopsToDecimalString(sendMax),
        destination: input.destinationAddress ?? input.sourceAddress,
        destAsset,
        destAmount: stroopsToDecimalString(sourceAmount),
        path,
      }),
    )
    .setTimeout(SWAP_TRANSACTION_TIMEOUT_SECONDS)
    .build();
  return { unsignedXdr: tx.toXDR(), txHash: Buffer.from(tx.hash()).toString("hex").toLowerCase() };
}

export function decodeSwapHash(signedXdr: string): string {
  try {
    const parsed = TransactionBuilder.fromXDR(signedXdr, config.stellarNetworkPassphrase);
    return Buffer.from(parsed.hash()).toString("hex").toLowerCase();
  } catch {
    throw new SwapXdrMismatchError();
  }
}

/** Selects one option for the requested source asset, rejecting anything not currently offered. */
export function pickSwapOption(
  options: SwapOption[],
  selector: { sourceAsset?: string | { type?: string; code?: string; issuer?: string }; assetCode?: string; assetIssuer?: string } = {},
): SwapOption {
  if (options.length === 0) throw new NoSwapPathError();
  let key: string | undefined;
  if (typeof selector.sourceAsset === "string") {
    if (selector.sourceAsset === "native" || selector.sourceAsset === "XLM") key = "native";
    else key = selector.sourceAsset;
  } else if (selector.sourceAsset && typeof selector.sourceAsset === "object") {
    const ref = selector.sourceAsset;
    if (ref.type === "native" || (ref.code === "XLM" && !ref.issuer)) key = "native";
    else if (ref.code && ref.issuer) key = `${ref.code}:${ref.issuer}`;
  } else if (selector.assetCode) {
    if (selector.assetCode === "XLM" && !selector.assetIssuer) key = "native";
    else if (selector.assetIssuer) key = `${selector.assetCode}:${selector.assetIssuer}`;
  }
  if (key === undefined) {
    const first = options[0];
    if (!first) throw new NoSwapPathError();
    return first;
  }
  const match = options.find((option) => assetKey(option.sourceAsset) === key);
  if (!match) throw new SwapOptionNotFoundError();
  return match;
}

export interface SwapQuoteSnapshot {
  sourceAsset: string;
  path: string;
  quotedSendAmount: string;
  maxSendAmount: string;
  missingAmount: string;
  expiresAt: number;
  builtHash: string;
}

export function serializeSwapPath(path: SwapAssetRef[]): string {
  return JSON.stringify(path);
}

export function parseSwapPath(serialized: string | null | undefined): SwapAssetRef[] {
  if (!serialized) return [];
  try {
    const parsed: unknown = JSON.parse(serialized);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
      .map((entry) => ({
        type: typeof entry.type === "string" ? entry.type : "native",
        code: typeof entry.code === "string" ? entry.code : "XLM",
        issuer: typeof entry.issuer === "string" ? entry.issuer : undefined,
      }));
  } catch {
    return [];
  }
}

/** Validates that a signed swap envelope still has exactly one strict-receive op to the client itself. */
export function assertSwapTransactionEnvelope(signedXdr: string, clientAddress: string): Transaction {
  let parsed: Transaction | ReturnType<typeof TransactionBuilder.fromXDR>;
  try {
    parsed = TransactionBuilder.fromXDR(signedXdr, config.stellarNetworkPassphrase);
  } catch {
    throw new SwapXdrMismatchError();
  }
  if (!(parsed instanceof Transaction)) throw new SwapXdrMismatchError();
  const ops = parsed.operations;
  if (ops.length !== 1) throw new SwapXdrMismatchError();
  const op = ops[0] as { type?: string; destination?: string; source?: string };
  if (op.type !== "pathPaymentStrictReceive") throw new SwapXdrMismatchError();
  if (op.destination !== clientAddress) throw new SwapXdrMismatchError();
  if (parsed.source !== clientAddress) throw new SwapXdrMismatchError();
  if (op.source && op.source !== clientAddress) throw new SwapXdrMismatchError();
  return parsed;
}
