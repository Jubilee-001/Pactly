/**
 * Issue #257: strict-receive path-payment swaps for a booking deposit.
 * Every Horizon path search/account load, account sequence read and submit
 * seam is injected, so nothing here reaches the network.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Account,
  Asset,
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
  rpc,
  type Horizon,
} from "@stellar/stellar-sdk";

import {
  BASE_RESERVE_STROOPS,
  NoSwapPathError,
  SwapPathUnavailableError,
  SwapQuoteExpiredError,
  assertSwapTransactionEnvelope,
  assetKey,
  buildSwapPathPaymentTransaction,
  listConvertibleAssets,
  maxSendAmountForQuote,
  minimumNativeReserveStroops,
  parseDecimalToStroops,
  selectSwapOptions,
  spendableAssetBalances,
  stroopsToDecimalString,
  type HorizonPathRecord,
  type SwapHorizonAccount,
} from "../src/payments/swap.js";
import {
  buildBookingSwapPayment,
  getBookingSwapOptions,
  lockDeposit,
  submitBookingSwapPayment,
} from "../src/services/booking.js";
import { getBookingById } from "../src/db/bookings.js";
import { closeDatabase, openTestDatabase, seedBooking, seedProviderProfile, USDC_READY_WALLET_DEPS } from "./helpers.js";
import type { EscrowAdapter } from "../src/escrow/interface.js";

const USDC = { code: "USDC", issuer: Keypair.random().publicKey(), contractId: "CUSDCFAKE" };
const USDC_DEPS = { resolveUsdcAsset: async () => USDC };
const EUR_ISSUER = Keypair.random().publicKey();
const EUR = { type: "credit_alphanum4", code: "EUR", issuer: EUR_ISSUER };
const EUR_KEY = `EUR:${EUR_ISSUER}`;
const XLM = 10_000_000n; // one XLM in stroops

function account(partial: Partial<SwapHorizonAccount> = {}): SwapHorizonAccount {
  return {
    subentry_count: 0,
    num_sponsoring: 0,
    num_sponsored: 0,
    balances: [
      { asset_type: "native", balance: "100.0000000", selling_liabilities: "0.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC.issuer, balance: "4.0000000" },
    ],
    ...partial,
  };
}

function pathRecord(overrides: Partial<HorizonPathRecord> = {}): HorizonPathRecord {
  return {
    source_asset_type: "native",
    source_amount: "6.0000000",
    destination_asset_type: "credit_alphanum4",
    destination_asset_code: "USDC",
    destination_asset_issuer: USDC.issuer,
    destination_amount: "6.0000000",
    path: [{ asset_type: "credit_alphanum4", asset_code: "EUR", asset_issuer: EUR_ISSUER }],
    ...overrides,
  };
}

test("integer smallest-unit conversions stay exact, including low-decimal and over-precise quotes", () => {
  assert.equal(parseDecimalToStroops("12.3"), 123_000_000n);
  assert.equal(parseDecimalToStroops("0.0000001"), 1n);
  assert.equal(parseDecimalToStroops("0.00000019", { ceil: true }), 2n);
  assert.equal(stroopsToDecimalString(123_000_000n), "12.3000000");
  assert.equal(stroopsToDecimalString("1"), "0.0000001");
  assert.throws(() => parseDecimalToStroops("not-a-number"), TypeError);
});

test("minimum native reserve accounts for subentries and sponsorship, including zero-XLM sponsored accounts", () => {
  assert.equal(minimumNativeReserveStroops({}), 2n * BASE_RESERVE_STROOPS);
  assert.equal(minimumNativeReserveStroops({ subentry_count: 2 }), 4n * BASE_RESERVE_STROOPS);
  assert.equal(minimumNativeReserveStroops({ num_sponsoring: 1, num_sponsored: 0 }), 3n * BASE_RESERVE_STROOPS);
  assert.equal(minimumNativeReserveStroops({ num_sponsored: 2 }), 0n);
  assert.equal(minimumNativeReserveStroops({ num_sponsored: 5 }), 0n);

  const sponsoredZero = account({
    balances: [
      { asset_type: "native", balance: "0.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC.issuer, balance: "1.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "EUR", asset_issuer: EUR_ISSUER, balance: "5.0000000" },
    ],
    num_sponsored: 2,
  });
  const spendable = spendableAssetBalances(sponsoredZero);
  assert.equal(spendable.some((entry) => assetKey(entry.asset) === "native"), false, "zero-XLM account offers no native balance");
  assert.equal(spendable.find((entry) => assetKey(entry.asset) === EUR_KEY)?.available, "50,000,000".replace(/,/g, ""));
});

test("offers and the native reserve are excluded from spendable balances", () => {
  const nativeAccount = account({
    subentry_count: 1,
    balances: [
      { asset_type: "native", balance: "10.0000000", selling_liabilities: "2.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "EUR", asset_issuer: EUR_ISSUER, balance: "100.0000000", selling_liabilities: "80.0000000" },
    ],
  });
  // 10 - 2 - (2 + 1) * 0.5 = 6.5 XLM
  assert.equal(minimumNativeReserveStroops(nativeAccount), 15_000_000n);
  const spendable = spendableAssetBalances(nativeAccount);
  assert.equal(spendable.find((entry) => assetKey(entry.asset) === "native")?.available, "65000000");
  assert.equal(spendable.find((entry) => assetKey(entry.asset) === EUR_KEY)?.available, "200000000");

  // A path needing 25 EUR is impossible because 80 EUR is tied up in offers.
  const options = selectSwapOptions({
    account: nativeAccount,
    usdc: USDC,
    missingAmount: "6000000",
    records: [
      pathRecord({
        source_asset_type: "credit_alphanum4",
        source_asset_code: "EUR",
        source_asset_issuer: EUR_ISSUER,
        source_amount: "25.0000000",
      }),
      pathRecord({
        source_asset_type: "native",
        source_amount: "6.0000000",
      }),
    ],
  });
  assert.equal(options.length, 1);
  assert.equal(assetKey(options[0]!.sourceAsset), "native");
});

test("selects the cheapest path per source asset and keeps the quoted intermediate path", () => {
  const holder = account({
    balances: [
      { asset_type: "native", balance: "100.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "EUR", asset_issuer: EUR_ISSUER, balance: "100.0000000" },
    ],
  });
  const options = selectSwapOptions({
    account: holder,
    usdc: USDC,
    missingAmount: "6000000",
    records: [
      pathRecord({ source_amount: "8.0000000" }),
      pathRecord({ source_amount: "7.2500000" }),
      pathRecord({
        source_asset_type: "credit_alphanum4",
        source_asset_code: "EUR",
        source_asset_issuer: EUR_ISSUER,
        source_amount: "5.5",
        path: [],
      }),
      pathRecord({
        source_asset_type: "credit_alphanum4",
        source_asset_code: "EUR",
        source_asset_issuer: EUR_ISSUER,
        source_amount: "6.0",
        path: [],
      }),
    ],
  });
  assert.equal(options.length, 2);
  const nativeOption = options.find((entry) => assetKey(entry.sourceAsset) === "native")!;
  assert.equal(nativeOption.neededAmount, "72500000");
  assert.equal(nativeOption.path.length, 1);
  assert.equal(assetKey(nativeOption.path[0]!), EUR_KEY);
  const eurOption = options.find((entry) => assetKey(entry.sourceAsset) === EUR_KEY)!;
  assert.equal(eurOption.neededAmount, "55000000");
});

test("slippage ceiling rounds up in smallest units and never exceeds the spendable balance", () => {
  assert.equal(maxSendAmountForQuote("100000001", 100), "101000002");
  assert.equal(maxSendAmountForQuote("100000000", 0), "100000000");
  assert.equal(maxSendAmountForQuote("60000000", 100, "60500000"), "60500000");
  assert.throws(() => maxSendAmountForQuote("1", -1), TypeError);
});

test("listConvertibleAssets takes the missing USDC amount from the spendable USDC balance", async () => {
  let searched: { sourceAccount: string; destinationAmount: string } | undefined;
  const result = await listConvertibleAssets({
    account: Keypair.random().publicKey(),
    usdc: USDC,
    depositAmount: "100000000",
    deps: {
      loadAccount: async () => account(),
      findStrictReceivePaths: async (params) => {
        searched = params;
        return [pathRecord()];
      },
    },
  });
  assert.equal(result.missingAmount, "60000000");
  assert.equal(searched?.destinationAmount, "60000000", "path search receives the integer smallest-unit amount");
  assert.equal(result.options.length, 1);
  assert.equal(result.options[0]!.neededAmount, "60000000");
});

test("listConvertibleAssets reports no options when Horizon has no path", async () => {
  const result = await listConvertibleAssets({
    account: Keypair.random().publicKey(),
    usdc: USDC,
    depositAmount: "100000000",
    deps: {
      loadAccount: async () => account(),
      findStrictReceivePaths: async () => [],
    },
  });
  assert.equal(result.missingAmount, "60000000");
  assert.deepEqual(result.options, []);
});

test("buildSwapPathPaymentTransaction creates exactly one strict-receive operation from the client to itself", async () => {
  const client = Keypair.random();
  const built = await buildSwapPathPaymentTransaction(
    {
      sourceAddress: client.publicKey(),
      destinationAddress: client.publicKey(),
      sourceAsset: { type: "native", code: "XLM" },
      destinationAsset: { code: USDC.code, issuer: USDC.issuer },
      destinationAmount: "60000000",
      sendMaxAmount: "60600000",
      path: [EUR],
    },
    { getAccount: async (publicKey) => new Account(publicKey, "0") },
  );
  const tx = TransactionBuilder.fromXDR(built.unsignedXdr, "Test SDF Network ; September 2015") as Transaction;
  assert.equal(tx.operations.length, 1);
  const op = tx.operations[0] as {
    type: string;
    destination: string;
    sendAsset: Asset;
    destAsset: Asset;
    sendMax: string;
    destAmount: string;
    path: Asset[];
  };
  assert.equal(op.type, "pathPaymentStrictReceive");
  assert.equal(tx.source, client.publicKey());
  assert.equal(op.destination, client.publicKey());
  assert.equal(op.sendAsset.isNative(), true);
  assert.equal(op.sendMax, "6.0600000");
  assert.equal(op.destAsset.code, "USDC");
  assert.equal(op.destAsset.issuer, USDC.issuer);
  assert.equal(op.destAmount, "6.0000000");
  assert.equal(op.path.length, 1);
  assert.equal(op.path[0]!.code, "EUR");
  assert.doesNotThrow(() => assertSwapTransactionEnvelope(built.unsignedXdr, client.publicKey()));
});

test("booking swap service builds, stores and submits a quote, then allows the normal lock", async () => {
  const result = openTestDatabase();
  try {
    const client = Keypair.random();
    const provider = Keypair.random();
    const providerProfileId = await seedProviderProfile(result, { walletAddress: provider.publicKey() });
    const bookingId = await seedBooking(result, {
      providerProfileId,
      clientWalletAddress: client.publicKey(),
      depositAmount: "100000000",
      tokenAddress: "CFAKEUSDC000000000000000000000000000000000000000",
    });
    const now = 1_700_000_000;
    const records: HorizonPathRecord[] = [pathRecord()];
    const deps = {
      ...USDC_DEPS,
      now,
      loadAccount: async () => account(),
      findStrictReceivePaths: async () => records,
      getAccount: async (publicKey: string) => new Account(publicKey, "0"),
    };

    const listed = await getBookingSwapOptions(result.db, bookingId, client.publicKey(), deps);
    assert.equal(listed.missingAmount, "60000000");
    assert.equal(listed.options[0]!.neededAmount, "60000000");

    const built = await buildBookingSwapPayment(
      result.db,
      bookingId,
      client.publicKey(),
      { sourceAsset: "native", slippageBps: 100 },
      deps,
    );
    assert.equal(built.maxSendAmount, "60600000");
    assert.equal(built.expiresAt, now + 60);
    const row = await getBookingById(result.db, bookingId);
    assert.equal(row?.swapSourceAsset, "native");
    assert.equal(row?.swapMaxSendAmount, "60600000");
    assert.equal(row?.swapQuoteExpiresAt, now + 60);
    assert.ok(row?.swapBuiltHash);

    const signed = TransactionBuilder.fromXDR(built.unsignedXdr, "Test SDF Network ; September 2015") as Transaction;
    signed.sign(client);
    const submitted = await submitBookingSwapPayment(result.db, bookingId, client.publicKey(), signed.toXDR(), {
      ...deps,
      sendTransaction: async () => ({ status: "PENDING", hash: "swap-tx-hash" }) as rpc.Api.SendTransactionResponse,
      waitForTransaction: async () => ({ status: rpc.Api.GetTransactionStatus.SUCCESS }) as rpc.Api.GetTransactionResponse,
    });
    assert.equal(submitted.txHash, "swap-tx-hash");
    const completed = await getBookingById(result.db, bookingId);
    assert.equal(completed?.swapTxHash, "swap-tx-hash");
    assert.equal(completed?.swapBuiltHash, null);

    // The normal lock now sees the swap covering the missing USDC.
    let deployed = false;
    const adapter: EscrowAdapter = {
      deploy: async () => {
        deployed = true;
        return {
          contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
          unsignedXdr: "deploy-xdr",
          txHash: "a".repeat(64),
        };
      },
      fund: async () => { throw new Error("unused"); },
      complete: async () => { throw new Error("unused"); },
      approve: async () => { throw new Error("unused"); },
      release: async () => { throw new Error("unused"); },
      startDispute: async () => { throw new Error("unused"); },
      resolveDispute: async () => { throw new Error("unused"); },
      submit: async () => { throw new Error("unused"); },
    };
    const lock = await lockDeposit(result.db, bookingId, adapter, {
      usdcTrustline: USDC_READY_WALLET_DEPS,
    });
    assert.equal(deployed, true);
    assert.equal(lock.contractId, "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM");
  } finally {
    closeDatabase(result);
  }
});

test("a stale or expired path at submission fails before submitting and clears the built hash", async () => {
  const result = openTestDatabase();
  try {
    const client = Keypair.random();
    const providerProfileId = await seedProviderProfile(result);
    const bookingId = await seedBooking(result, {
      providerProfileId,
      clientWalletAddress: client.publicKey(),
      depositAmount: "100000000",
    });
    const now = 1_700_000_000;
    let pathRecords: HorizonPathRecord[] = [pathRecord()];
    let sendCalls = 0;
    const deps = {
      ...USDC_DEPS,
      now,
      loadAccount: async () => account(),
      findStrictReceivePaths: async () => pathRecords,
      getAccount: async (publicKey: string) => new Account(publicKey, "0"),
      sendTransaction: async () => {
        sendCalls += 1;
        return { status: "PENDING", hash: "should-not-send" } as rpc.Api.SendTransactionResponse;
      },
      waitForTransaction: async () => ({ status: rpc.Api.GetTransactionStatus.SUCCESS }) as rpc.Api.GetTransactionResponse,
    };
    const built = await buildBookingSwapPayment(result.db, bookingId, client.publicKey(), { sourceAsset: "native" }, deps);
    const signed = TransactionBuilder.fromXDR(built.unsignedXdr, "Test SDF Network ; September 2015") as Transaction;
    signed.sign(client);

    // The path disappeared (or got worse than the stored ceiling).
    pathRecords = [];
    await assert.rejects(
      () => submitBookingSwapPayment(result.db, bookingId, client.publicKey(), signed.toXDR(), deps),
      SwapPathUnavailableError,
    );
    assert.equal(sendCalls, 0, "no transaction is relayed when the path is stale");
    assert.equal((await getBookingById(result.db, bookingId))?.swapBuiltHash, null);

    // Rebuild and let the quote expire.
    pathRecords = [pathRecord()];
    const rebuilt = await buildBookingSwapPayment(result.db, bookingId, client.publicKey(), { sourceAsset: "native" }, deps);
    const signedAgain = TransactionBuilder.fromXDR(rebuilt.unsignedXdr, "Test SDF Network ; September 2015") as Transaction;
    signedAgain.sign(client);
    await assert.rejects(
      () =>
        submitBookingSwapPayment(result.db, bookingId, client.publicKey(), signedAgain.toXDR(), {
          ...deps,
          now: rebuilt.expiresAt + 1,
        }),
      SwapQuoteExpiredError,
    );
    assert.equal(sendCalls, 0);
  } finally {
    closeDatabase(result);
  }
});

test("buildBookingSwapPayment throws NoSwapPathError when no path exists", async () => {
  const result = openTestDatabase();
  try {
    const client = Keypair.random();
    const providerProfileId = await seedProviderProfile(result);
    const bookingId = await seedBooking(result, {
      providerProfileId,
      clientWalletAddress: client.publicKey(),
      depositAmount: "100000000",
    });
    await assert.rejects(
      () =>
        buildBookingSwapPayment(
          result.db,
          bookingId,
          client.publicKey(),
          { sourceAsset: "native" },
          {
            ...USDC_DEPS,
            now: 1_700_000_000,
            loadAccount: async () => account(),
            findStrictReceivePaths: async () => [],
            getAccount: async (publicKey: string) => new Account(publicKey, "0"),
          },
        ),
      NoSwapPathError,
    );
  } finally {
    closeDatabase(result);
  }
});
