/**
 * Issue #258: SEP-12 customer status/field metadata, validation and multipart
 * submission. Every anchor request is faked -- nothing reaches the network
 * and nothing here logs field values.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import type { AnchorFetchLike } from "../src/anchor/http.js";
import {
  AnchorAuthRequiredError,
  AnchorKycError,
  Sep12FieldTooLargeError,
  Sep12ValidationError,
} from "../src/anchor/errors.js";
import {
  SEP12_BINARY_MAX_BYTES,
  SEP12_TEXT_MAX_LENGTH,
  ensureSep12Approved,
  ensureSep12Customer,
  getSep12Customer,
  hasOutstandingSep12Fields,
  parseSep12Customer,
  submitSep12CustomerFields,
} from "../src/anchor/sep12.js";
import { closeDatabase, openTestDatabase } from "./helpers.js";

const HOME = "sep12-test.example";
const KYC_SERVER = `https://${HOME}/sep12`;

interface State {
  getResponse?: { status: number; body: unknown };
  putResponse?: { status: number; body: unknown };
  putBody?: unknown;
  getCalls: number;
  putCalls: number;
  lastGetHeaders?: Record<string, string>;
  lastPutHeaders?: Record<string, string>;
}

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function fakeAnchor(state: State): AnchorFetchLike {
  const toml = `WEB_AUTH_ENDPOINT="https://${HOME}/auth"\nKYC_SERVER="${KYC_SERVER}"\nSIGNING_KEY="${"G".repeat(56)}"\n`;
  return async (url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/.well-known/stellar.toml")) {
      return { ok: true, status: 200, json: async () => ({}), text: async () => toml };
    }
    if (parsed.pathname === "/sep12/customer") {
      if (init?.method === "PUT") {
        state.putCalls += 1;
        state.lastPutHeaders = init.headers;
        state.putBody = init.body;
        const response = state.putResponse ?? { status: 200, body: { status: "ACCEPTED" } };
        return jsonResponse(response.status, response.body);
      }
      state.getCalls += 1;
      state.lastGetHeaders = init?.headers;
      const response = state.getResponse ?? { status: 200, body: { status: "ACCEPTED" } };
      return jsonResponse(response.status, response.body);
    }
    throw new Error(`unexpected anchor URL ${url}`);
  };
}

test("parses customer status, required field metadata and already-provided fields", () => {
  const info = parseSep12Customer({
    status: "NEEDS_INFO",
    message: "Please provide your details",
    fields: {
      email: { type: "string", description: "Email address" },
      birth_date: { type: "date", description: "Date of birth" },
      country: { type: "string", description: "Country", choices: ["TR", "US"], optional: true },
      id_document: { type: "binary", description: "ID document" },
    },
    provided_fields: {
      phone: { type: "string", description: "Phone", status: "ACCEPTED" },
      address: { type: "string", status: "PROCESSING", message: "Checking" },
    },
  });
  assert.equal(info.status, "NEEDS_INFO");
  assert.equal(info.message, "Please provide your details");
  assert.equal(info.fields.length, 4);
  assert.equal(info.fieldMap.email?.type, "string");
  assert.equal(info.fieldMap.country?.choices?.[0], "TR");
  assert.equal(info.fieldMap.country?.optional, true);
  assert.equal(info.fieldMap.id_document?.type, "binary");
  assert.equal(info.providedFieldMap.phone?.status, "ACCEPTED");
  assert.equal(info.providedFieldMap.address?.message, "Checking");
  assert.equal(hasOutstandingSep12Fields(info), true);
  assert.equal(hasOutstandingSep12Fields(parseSep12Customer({ status: "ACCEPTED" })), false);
  // "needs information" spelling and post-approval statuses normalize.
  assert.equal(parseSep12Customer({ status: "needs information" }).status, "NEEDS_INFO");
  assert.equal(parseSep12Customer({ status: "processing" }).status, "PROCESSING");
  assert.equal(parseSep12Customer({ status: "REJECTED" }).status, "REJECTED");
});

test("getSep12Customer fetches with the anchor bearer token and surfaces 401 as auth required", async () => {
  const result = openTestDatabase();
  try {
    const state: State = { getCalls: 0, putCalls: 0 };
    state.getResponse = {
      status: 200,
      body: {
        status: "NEEDS_INFO",
        fields: { email: { type: "string", description: "Email" } },
      },
    };
    const fetchImpl = fakeAnchor(state);
    const info = await getSep12Customer(
      { token: "anchor-jwt", account: "GCLIENT" },
      { fetchImpl, homeDomain: HOME, db: result.db },
    );
    assert.equal(info.status, "NEEDS_INFO");
    assert.equal(info.fields[0]?.key, "email");
    assert.equal(state.getCalls, 1);
    assert.equal(state.lastGetHeaders?.authorization, "Bearer anchor-jwt");

    state.getResponse = { status: 401, body: { error: "expired token" } };
    await assert.rejects(
      () => getSep12Customer({ token: "old", account: "GCLIENT" }, { fetchImpl, homeDomain: HOME, db: result.db }),
      AnchorAuthRequiredError,
    );
  } finally {
    closeDatabase(result);
  }
});

test("ensureSep12Customer creates a missing customer with the minimal account PUT and keeps ACCEPTED behavior", async () => {
  const result = openTestDatabase();
  try {
    const state: State = { getCalls: 0, putCalls: 0 };
    state.getResponse = { status: 404, body: { error: "not found" } };
    state.putResponse = { status: 200, body: { status: "ACCEPTED" } };
    const fetchImpl = fakeAnchor(state);
    const info = await ensureSep12Customer(
      { token: "jwt", account: "GCLIENT" },
      { fetchImpl, homeDomain: HOME, db: result.db },
    );
    assert.equal(info.status, "ACCEPTED");
    assert.equal(state.putCalls, 1);
    assert.equal(state.putBody, JSON.stringify({ account: "GCLIENT" }));
    await assert.doesNotReject(() =>
      ensureSep12Approved({ token: "jwt", account: "GCLIENT" }, { fetchImpl, homeDomain: HOME, db: result.db }),
    );
  } finally {
    closeDatabase(result);
  }
});

test("post-approval new fields are never treated as approved", async () => {
  const result = openTestDatabase();
  try {
    const state: State = { getCalls: 0, putCalls: 0 };
    state.getResponse = {
      status: 200,
      body: { status: "ACCEPTED", fields: { proof_of_address: { type: "binary" } } },
    };
    const fetchImpl = fakeAnchor(state);
    const info = await getSep12Customer(
      { token: "jwt", account: "GCLIENT" },
      { fetchImpl, homeDomain: HOME, db: result.db },
    );
    assert.equal(info.status, "ACCEPTED");
    assert.equal(hasOutstandingSep12Fields(info), true);
    await assert.rejects(
      () => ensureSep12Approved({ token: "jwt", account: "GCLIENT" }, { fetchImpl, homeDomain: HOME, db: result.db }),
      AnchorKycError,
    );
  } finally {
    closeDatabase(result);
  }
});

test("submission validates text length/type, dates, choices, unknown fields/types and binary size before calling the anchor", async () => {
  const result = openTestDatabase();
  try {
    const state: State = { getCalls: 0, putCalls: 0 };
    state.getResponse = {
      status: 200,
      body: {
        status: "NEEDS_INFO",
        fields: {
          email: { type: "string", description: "Email" },
          birth_date: { type: "date", description: "Birth date" },
          country: { type: "string", description: "Country", choices: ["TR", "US"] },
          id_document: { type: "binary", description: "ID" },
          score: { type: "number", description: "Score" },
        },
      },
    };
    const fetchImpl = fakeAnchor(state);
    const options = { fetchImpl, homeDomain: HOME, db: result.db };
    const attempt = (fields: Record<string, string | Uint8Array | Blob>) =>
      submitSep12CustomerFields({ token: "jwt", account: "GCLIENT", fields }, options);

    await assert.rejects(() => attempt({ email: "x".repeat(SEP12_TEXT_MAX_LENGTH + 1) }), Sep12ValidationError);
    await assert.rejects(() => attempt({ email: 42 as unknown as string }), Sep12ValidationError);
    await assert.rejects(() => attempt({ birth_date: "1990/01/01" }), Sep12ValidationError);
    await assert.rejects(() => attempt({ birth_date: "2023-02-30" }), Sep12ValidationError);
    await assert.rejects(() => attempt({ country: "DE" }), Sep12ValidationError);
    await assert.rejects(() => attempt({ unknown_field: "value" }), Sep12ValidationError);
    await assert.rejects(() => attempt({ email: "" }), Sep12ValidationError);
    await assert.rejects(() => attempt({ id_document: "not-a-file" }), Sep12ValidationError);
    await assert.rejects(
      () => attempt({ id_document: new Blob([new Uint8Array(SEP12_BINARY_MAX_BYTES + 1)]) }),
      Sep12FieldTooLargeError,
    );
    await assert.rejects(() => attempt({ score: "10" }), Sep12ValidationError);
    assert.equal(state.putCalls, 0, "no invalid submission reaches the anchor");

    await assert.rejects(
      () => attempt({ email: "user@example.com" }),
      (error: unknown) => error instanceof Sep12ValidationError && error.issues.some((issue) => issue.field === "score"),
    );
    assert.equal(state.putCalls, 0);
  } finally {
    closeDatabase(result);
  }
});

test("sends text, date, choice and binary fields as multipart form data to the anchor", async () => {
  const result = openTestDatabase();
  try {
    const state: State = { getCalls: 0, putCalls: 0 };
    state.getResponse = {
      status: 200,
      body: {
        status: "NEEDS_INFO",
        fields: {
          email: { type: "string", description: "Email" },
          birth_date: { type: "date", description: "Birth date" },
          country: { type: "string", description: "Country", choices: ["TR", "US"] },
          id_document: { type: "binary", description: "ID" },
        },
      },
    };
    state.putResponse = { status: 200, body: { status: "ACCEPTED" } };
    const fetchImpl = fakeAnchor(state);
    const info = await submitSep12CustomerFields(
      {
        token: "jwt",
        account: "GCLIENT",
        fields: {
          email: "  user@example.com ",
          birth_date: "1990-02-28",
          country: "TR",
          id_document: { bytes: new Uint8Array([1, 2, 3]), filename: "id.png", contentType: "image/png" },
        },
      },
      { fetchImpl, homeDomain: HOME, db: result.db },
    );
    assert.equal(info.status, "ACCEPTED");
    assert.equal(state.putCalls, 1);
    assert.equal(state.lastPutHeaders?.authorization, "Bearer jwt");
    assert.equal(state.lastPutHeaders?.["content-type"], undefined, "browser/fetch sets the multipart boundary");
    const form = state.putBody as FormData;
    assert.ok(form instanceof FormData);
    assert.equal(form.get("account"), "GCLIENT");
    assert.equal(form.get("email"), "user@example.com");
    assert.equal(form.get("birth_date"), "1990-02-28");
    assert.equal(form.get("country"), "TR");
    const file = form.get("id_document") as File;
    assert.equal(file.name, "id.png");
    assert.equal(file.type, "image/png");
    assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [1, 2, 3]);
  } finally {
    closeDatabase(result);
  }
});

test("a submission for an already-accepted customer with no new requested fields is refused", async () => {
  const result = openTestDatabase();
  try {
    const state: State = { getCalls: 0, putCalls: 0 };
    state.getResponse = { status: 200, body: { status: "ACCEPTED" } };
    const fetchImpl = fakeAnchor(state);
    await assert.rejects(
      () =>
        submitSep12CustomerFields(
          { token: "jwt", account: "GCLIENT", fields: { email: "user@example.com" } },
          { fetchImpl, homeDomain: HOME, db: result.db },
        ),
      Sep12ValidationError,
    );
    assert.equal(state.putCalls, 0);
  } finally {
    closeDatabase(result);
  }
});
