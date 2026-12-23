/**
 * Issue #257: HTTP routes for covering a booking deposit's missing USDC with
 * a strict-receive path payment.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Keypair, rpc } from "@stellar/stellar-sdk";

import { createApp } from "../src/app.js";
import { issuePactlyJwt } from "../src/auth/challenge.js";
import { issueMoneyAssertionToken } from "../src/auth/assertion.js";
import { replaceFutureSlots } from "../src/db/availabilitySlots.js";
import { holdSlot } from "../src/services/booking.js";
import { closeDatabase, openTestDatabase, seedProviderProfile } from "./helpers.js";

const FAKE_USDC = { code: "USDC", issuer: Keypair.random().publicKey(), contractId: "CUSDCFAKE00000000000000000000000000000000000000000" };
const getAccountStub = async (publicKey: string) => new Account(publicKey, "0");
const CLIENT_ACCOUNT = {
  subentry_count: 0,
  num_sponsoring: 0,
  num_sponsored: 0,
  balances: [
    { asset_type: "native", balance: "100.0000000", selling_liabilities: "0.0000000" },
    { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: FAKE_USDC.issuer, balance: "0.4000000" },
  ],
};
const PATH_RECORD = {
  source_asset_type: "native",
  source_amount: "6.0000000",
  destination_asset_type: "credit_alphanum4",
  destination_asset_code: "USDC",
  destination_asset_issuer: FAKE_USDC.issuer,
  destination_amount: "0.6000000",
  path: [],
};

async function authHeader(walletAddress: string, withAssertion = false): Promise<Record<string, string>> {
  const token = await issuePactlyJwt(walletAddress);
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  if (withAssertion) headers["x-pactly-assertion"] = await issueMoneyAssertionToken(walletAddress);
  return headers;
}

async function seedHeldBooking(result: Awaited<ReturnType<typeof openTestDatabase>>) {
  const clientWalletAddress = Keypair.random().publicKey();
  const providerWalletAddress = Keypair.random().publicKey();
  const providerProfileId = await seedProviderProfile(result, {
    isApproved: true,
    walletAddress: providerWalletAddress,
    priceAmount: "50000000",
    depositRateBps: 2000,
  });
  const slotStartsAt = Math.floor(Date.now() / 1000) + 3600;
  await replaceFutureSlots(result.db, providerProfileId, [slotStartsAt]);
  const hold = await holdSlot(
    result.db,
    { providerProfileId, clientWalletAddress, slotStartsAt },
    { resolveUsdcAsset: async () => FAKE_USDC },
  );
  return { bookingId: hold.bookingId, clientWalletAddress };
}

test("GET /bookings/:id/deposit/swap lists options for the booking's client and 404s others", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedHeldBooking(result);
    const app = createApp(result.db, {
      swapDeps: {
        resolveUsdcAsset: async () => FAKE_USDC,
        loadAccount: async () => CLIENT_ACCOUNT,
        findStrictReceivePaths: async () => [PATH_RECORD],
      },
    });
    const response = await app.request(`/bookings/${bookingId}/deposit/swap`, {
      headers: await authHeader(clientWalletAddress),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { missingAmount: string; options: Array<{ sourceAsset: { code: string }; maxSendAmount?: string }> };
    assert.equal(body.missingAmount, "6000000");
    assert.equal(body.options.length, 1);
    assert.equal(body.options[0]!.sourceAsset.code, "XLM");

    const stranger = await app.request(`/bookings/${bookingId}/deposit/swap`, {
      headers: await authHeader(Keypair.random().publicKey()),
    });
    assert.equal(stranger.status, 404);
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/deposit/swap/pay requires a fresh passkey assertion and stores the quote", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedHeldBooking(result);
    const app = createApp(result.db, {
      swapDeps: {
        resolveUsdcAsset: async () => FAKE_USDC,
        loadAccount: async () => CLIENT_ACCOUNT,
        findStrictReceivePaths: async () => [PATH_RECORD],
        getAccount: getAccountStub,
      },
    });
    const noAssertion = await app.request(`/bookings/${bookingId}/deposit/swap/pay`, {
      method: "POST",
      headers: await authHeader(clientWalletAddress),
    });
    assert.equal(noAssertion.status, 403);
    assert.equal(((await noAssertion.json()) as { code: string }).code, "ASSERTION_REQUIRED");

    const headers = await authHeader(clientWalletAddress, true);
    const response = await app.request(`/bookings/${bookingId}/deposit/swap/pay`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sourceAsset: "native" }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      unsignedXdr: string;
      missingAmount: string;
      maxSendAmount: string;
      quotedSendAmount: string;
      expiresAt: number;
      path: unknown[];
    };
    assert.ok(body.unsignedXdr.length > 0);
    assert.equal(body.missingAmount, "6000000");
    assert.equal(body.quotedSendAmount, "60000000");
    assert.equal(body.maxSendAmount, "60600000");
    assert.ok(body.expiresAt > Math.floor(Date.now() / 1000));

    const viewResponse = await app.request(`/bookings/${bookingId}`, { headers: await authHeader(clientWalletAddress) });
    const view = (await viewResponse.json()) as {
      swapQuote: { maxSendAmount: string; quotedSendAmount: string; expiresAt: number } | null;
    };
    assert.equal(view.swapQuote?.maxSendAmount, "60600000");
    assert.equal(view.swapQuote?.quotedSendAmount, "60000000");
  } finally {
    closeDatabase(result);
  }
});

test("POST /bookings/:id/deposit/swap/submit relays a valid quote and rejects a stale path with requote", async () => {
  const result = openTestDatabase();
  try {
    const { bookingId, clientWalletAddress } = await seedHeldBooking(result);
    let pathRecords = [PATH_RECORD];
    let sendCalls = 0;
    const app = createApp(result.db, {
      swapDeps: {
        resolveUsdcAsset: async () => FAKE_USDC,
        loadAccount: async () => CLIENT_ACCOUNT,
        findStrictReceivePaths: async () => pathRecords,
        getAccount: getAccountStub,
        sendTransaction: async () => {
          sendCalls += 1;
          return { status: "PENDING", hash: "swapcafe" } as rpc.Api.SendTransactionResponse;
        },
        waitForTransaction: async () => ({ status: rpc.Api.GetTransactionStatus.SUCCESS }) as rpc.Api.GetTransactionResponse,
      },
    });
    const headers = await authHeader(clientWalletAddress, true);
    const pay = await app.request(`/bookings/${bookingId}/deposit/swap/pay`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sourceAsset: "native" }),
    });
    const built = (await pay.json()) as { unsignedXdr: string };

    // Path disappears after the build: submit refuses without relaying.
    pathRecords = [];
    const stale = await app.request(`/bookings/${bookingId}/deposit/swap/submit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ signedXdr: built.unsignedXdr }),
    });
    assert.equal(stale.status, 409);
    const staleBody = (await stale.json()) as { code: string; requote: boolean };
    assert.equal(staleBody.code, "SWAP_PATH_UNAVAILABLE");
    assert.equal(staleBody.requote, true);
    assert.equal(sendCalls, 0);

    // Rebuild with the path back and submit.
    pathRecords = [PATH_RECORD];
    const payAgain = await app.request(`/bookings/${bookingId}/deposit/swap/pay`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sourceAsset: "native" }),
    });
    const rebuilt = (await payAgain.json()) as { unsignedXdr: string; expiresAt: number };
    const submitted = await app.request(`/bookings/${bookingId}/deposit/swap/submit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ signedXdr: rebuilt.unsignedXdr }),
    });
    assert.equal(submitted.status, 200);
    assert.equal(((await submitted.json()) as { txHash: string }).txHash, "swapcafe");
    assert.equal(sendCalls, 1);

    const viewResponse = await app.request(`/bookings/${bookingId}`, { headers });
    const view = (await viewResponse.json()) as { swapQuote: { txHash: string | null } | null };
    assert.equal(view.swapQuote?.txHash, "swapcafe");
  } finally {
    closeDatabase(result);
  }
});
