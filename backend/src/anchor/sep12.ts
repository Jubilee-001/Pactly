/**
 * SEP-12 customer client for the anchor (issue #258). Returns the customer's
 * status, the field metadata the anchor still requires and any fields already
 * provided. Submission validates every value locally (text/date/choice and
 * binary size/type), sends multipart form data to the anchor, and never logs
 * or stores field values. Pactly persists only the resulting status and
 * timestamp through its service layer.
 */
import { config } from "../config.js";
import type { Db } from "../db/client.js";
import {
  AnchorAuthRequiredError,
  AnchorKycError,
  AnchorUnavailableError,
  Sep12CustomerNotFoundError,
  Sep12FieldTooLargeError,
  Sep12ValidationError,
} from "./errors.js";
import {
  anchorReasonFromResponse,
  defaultAnchorFetch,
  tryReadJson,
  type AnchorFetchLike,
} from "./http.js";
import { discoverAnchorSepEndpoints } from "./stellar-toml.js";

export const SEP12_TEXT_MAX_LENGTH = 500;
export const SEP12_BINARY_MAX_BYTES = 5 * 1024 * 1024;

export type Sep12CustomerStatus = "ACCEPTED" | "PROCESSING" | "NEEDS_INFO" | "REJECTED" | "UNKNOWN";

export interface Sep12FieldMetadata {
  key: string;
  name: string;
  /** The anchor's raw type ("string", "binary", "date", or an unsupported value). */
  type: string;
  description?: string;
  choices?: string[];
  optional?: boolean;
}

export interface Sep12ProvidedField {
  key: string;
  name: string;
  type?: string;
  status?: string;
  message?: string;
  description?: string;
}

export interface Sep12CustomerInfo {
  status: Sep12CustomerStatus;
  rawStatus?: string;
  fields: Sep12FieldMetadata[];
  fieldMap: Record<string, Sep12FieldMetadata>;
  providedFields: Sep12ProvidedField[];
  providedFieldMap: Record<string, Sep12ProvidedField>;
  message?: string;
}

export interface Sep12Options {
  fetchImpl?: AnchorFetchLike;
  homeDomain?: string;
  db?: Db;
  now?: () => number;
  forceRefresh?: boolean;
}

export interface Sep12CustomerParams {
  token: string;
  account: string;
  customerId?: string;
}

export interface Sep12BinaryUpload {
  bytes: Uint8Array;
  filename?: string;
  contentType?: string;
}

export type Sep12FieldValue = string | Uint8Array | ArrayBuffer | Blob | Sep12BinaryUpload;

export interface SubmitSep12FieldsParams {
  token: string;
  account: string;
  customerId?: string;
  fields: Record<string, Sep12FieldValue>;
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function normalizeStatus(raw: unknown): { status: Sep12CustomerStatus; rawStatus?: string } {
  if (typeof raw !== "string") return { status: "UNKNOWN" };
  const rawStatus = raw.trim();
  const key = rawStatus.toUpperCase().replace(/[\s-]+/g, "_");
  if (key === "ACCEPTED") return { status: "ACCEPTED", rawStatus };
  if (key === "PROCESSING") return { status: "PROCESSING", rawStatus };
  if (key === "NEEDS_INFO" || key === "NEEDS_INFORMATION") return { status: "NEEDS_INFO", rawStatus };
  if (key === "REJECTED") return { status: "REJECTED", rawStatus };
  return { status: "UNKNOWN", rawStatus };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function parseFieldMetadata(key: string, raw: unknown): Sep12FieldMetadata {
  const entry = asRecord(raw) ?? {};
  const rawType = typeof entry.type === "string" && entry.type.trim() !== "" ? entry.type.trim().toLowerCase() : "string";
  const description =
    typeof entry.description === "string" && entry.description.trim() !== "" ? entry.description.trim() : undefined;
  const choices = Array.isArray(entry.choices)
    ? entry.choices.filter((choice): choice is string => typeof choice === "string")
    : undefined;
  return {
    key,
    name: key,
    type: rawType,
    ...(description ? { description } : {}),
    ...(choices && choices.length > 0 ? { choices } : {}),
    ...(entry.optional === true ? { optional: true } : {}),
  };
}

function parseProvidedField(key: string, raw: unknown): Sep12ProvidedField {
  const entry = asRecord(raw) ?? {};
  const description =
    typeof entry.description === "string" && entry.description.trim() !== "" ? entry.description.trim() : undefined;
  return {
    key,
    name: key,
    ...(typeof entry.type === "string" ? { type: entry.type } : {}),
    ...(typeof entry.status === "string" ? { status: entry.status.toUpperCase() } : {}),
    ...(typeof entry.message === "string" && entry.message.trim() !== "" ? { message: entry.message.trim() } : {}),
    ...(description ? { description } : {}),
  };
}

export function parseSep12Customer(body: unknown): Sep12CustomerInfo {
  const root = asRecord(body) ?? {};
  const { status, rawStatus } = normalizeStatus(root.status);
  const rawFields = asRecord(root.fields) ?? {};
  const fields = Object.entries(rawFields).map(([key, value]) => parseFieldMetadata(key, value));
  const fieldMap = Object.fromEntries(fields.map((field) => [field.key, field]));
  const rawProvided = asRecord(root.provided_fields) ?? {};
  const providedFields = Object.entries(rawProvided).map(([key, value]) => parseProvidedField(key, value));
  const providedFieldMap = Object.fromEntries(providedFields.map((field) => [field.key, field]));
  const message =
    typeof root.message === "string" && root.message.trim() !== ""
      ? root.message.trim()
      : typeof root.error === "string" && root.error.trim() !== ""
        ? root.error.trim()
        : undefined;
  return {
    status,
    ...(rawStatus ? { rawStatus } : {}),
    fields,
    fieldMap,
    providedFields,
    providedFieldMap,
    ...(message ? { message } : {}),
  };
}

/** True when the anchor still asks for any field metadata, even if its status
 * says ACCEPTED (post-approval new fields put the flow back into collection). */
export function hasOutstandingSep12Fields(info: Sep12CustomerInfo): boolean {
  return info.fields.length > 0;
}

async function resolveKycServer(options: Sep12Options, fetchImpl: AnchorFetchLike): Promise<string> {
  const homeDomain = options.homeDomain ?? config.anchorHomeDomain;
  let endpoints;
  try {
    endpoints = await discoverAnchorSepEndpoints(homeDomain, fetchImpl, {
      db: options.db,
      now: options.now,
      forceRefresh: options.forceRefresh,
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(`Could not resolve ${homeDomain}'s SEP-12 support: ${reason}`);
  }
  if (!endpoints.kycServer) {
    throw new AnchorUnavailableError(`${homeDomain}'s stellar.toml does not declare KYC_SERVER`);
  }
  return endpoints.kycServer.replace(/\/$/, "");
}

function customerUrl(kycServer: string, account: string, customerId?: string): string {
  const url = new URL(`${kycServer}/customer`);
  url.searchParams.set("account", account);
  if (customerId) url.searchParams.set("customer_id", customerId);
  return url.toString();
}

async function readCustomer(
  kycServer: string,
  params: { account: string; customerId?: string; token: string },
  fetchImpl: AnchorFetchLike,
  homeDomain: string,
): Promise<{ response: Pick<Response, "ok" | "status" | "json" | "text">; body: unknown }> {
  let response: Pick<Response, "ok" | "status" | "json" | "text">;
  try {
    response = await fetchImpl(customerUrl(kycServer, params.account, params.customerId), {
      method: "GET",
      headers: bearer(params.token),
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(`Could not reach ${homeDomain}'s SEP-12 endpoint: ${reason}`);
  }
  return { response, body: await tryReadJson(response) };
}

function assertKycResponseStatus(
  response: Pick<Response, "ok" | "status" | "json" | "text">,
  body: unknown,
  homeDomain: string,
): void {
  if (response.status === 401 || response.status === 403) {
    throw new AnchorAuthRequiredError("Sign in with the anchor to continue.");
  }
  if (response.status === 404) {
    throw new Sep12CustomerNotFoundError();
  }
  if (!response.ok) {
    const reason =
      (typeof (asRecord(body)?.error) === "string" ? String(asRecord(body)?.error) : undefined) ??
      (typeof (asRecord(body)?.message) === "string" ? String(asRecord(body)?.message) : undefined);
    throw new AnchorKycError(
      `${homeDomain} refused SEP-12 (HTTP ${response.status})${reason ? `: ${reason}` : ""}`,
    );
  }
}

/** Gets the anchor's current SEP-12 customer record: status, required field
 * metadata and already-provided field statuses. */
export async function getSep12Customer(
  params: Sep12CustomerParams,
  options: Sep12Options = {},
): Promise<Sep12CustomerInfo> {
  const fetchImpl = options.fetchImpl ?? defaultAnchorFetch;
  const homeDomain = options.homeDomain ?? config.anchorHomeDomain;
  const kycServer = await resolveKycServer(options, fetchImpl);
  const { response, body } = await readCustomer(
    kycServer,
    { account: params.account, customerId: params.customerId, token: params.token },
    fetchImpl,
    homeDomain,
  );
  assertKycResponseStatus(response, body, homeDomain);
  return parseSep12Customer(body);
}

/** Ensures a customer row exists by sending the SEP-12 minimal `{ account }`
 * PUT when the anchor has no record yet (the sandbox auto-approves it). */
export async function ensureSep12Customer(
  params: Sep12CustomerParams,
  options: Sep12Options = {},
): Promise<Sep12CustomerInfo> {
  try {
    return await getSep12Customer(params, options);
  } catch (error) {
    if (!(error instanceof Sep12CustomerNotFoundError)) throw error;
  }
  const fetchImpl = options.fetchImpl ?? defaultAnchorFetch;
  const homeDomain = options.homeDomain ?? config.anchorHomeDomain;
  const kycServer = await resolveKycServer(options, fetchImpl);
  let putResponse: Pick<Response, "ok" | "status" | "json" | "text">;
  try {
    putResponse = await fetchImpl(`${kycServer}/customer`, {
      method: "PUT",
      headers: { ...bearer(params.token), "content-type": "application/json" },
      body: JSON.stringify({ account: params.account }),
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(`Could not reach ${homeDomain}'s SEP-12 endpoint: ${reason}`);
  }
  if (putResponse.status === 401 || putResponse.status === 403) {
    throw new AnchorAuthRequiredError("Sign in with the anchor to continue.");
  }
  if (!putResponse.ok) {
    const reason = await anchorReasonFromResponse(putResponse);
    throw new AnchorKycError(
      `${homeDomain} refused SEP-12 (HTTP ${putResponse.status})${reason ? `: ${reason}` : ""}`,
    );
  }
  const putBody = await tryReadJson(putResponse);
  const parsedPut = parseSep12Customer(putBody);
  if (asRecord(putBody)?.status !== undefined) return parsedPut;
  return getSep12Customer(params, options);
}

function fieldKind(field: Sep12FieldMetadata): "text" | "date" | "choice" | "binary" {
  if (field.choices && field.choices.length > 0) return "choice";
  if (field.type === "string" || field.type === "text") return "text";
  if (field.type === "date") return "date";
  if (field.type === "binary") return "binary";
  throw new Sep12ValidationError(
    [{ field: field.key, message: `The field "${field.name}" asks for an unsupported type.` }],
    field.key,
  );
}

function isBlobLike(value: unknown): value is Blob {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Blob).arrayBuffer === "function" &&
    typeof (value as Blob).size === "number"
  );
}

type NormalizedBinary = { bytes: Uint8Array; filename?: string; contentType?: string };

async function normalizeBinaryValue(value: Sep12FieldValue, field: string): Promise<NormalizedBinary> {
  if (typeof value === "string") {
    throw new Sep12ValidationError([{ field, message: "Upload a file for this field." }], field);
  }
  if (value instanceof Uint8Array) {
    return { bytes: value };
  }
  if (value instanceof ArrayBuffer) {
    return { bytes: new Uint8Array(value) };
  }
  if (isBlobLike(value)) {
    if (value.size > SEP12_BINARY_MAX_BYTES) {
      throw new Sep12FieldTooLargeError(field, SEP12_BINARY_MAX_BYTES);
    }
    return {
      bytes: new Uint8Array(await value.arrayBuffer()),
      filename: (value as File).name || undefined,
      contentType: value.type || undefined,
    };
  }
  if (typeof value === "object" && value !== null && "bytes" in value) {
    const upload = value as Sep12BinaryUpload;
    if (!(upload.bytes instanceof Uint8Array)) {
      throw new Sep12ValidationError([{ field, message: "Upload a file for this field." }], field);
    }
    return { bytes: upload.bytes, filename: upload.filename, contentType: upload.contentType };
  }
  throw new Sep12ValidationError([{ field, message: "Upload a file for this field." }], field);
}

async function validateFieldValues(
  info: Sep12CustomerInfo,
  fields: Record<string, Sep12FieldValue>,
): Promise<Record<string, string | NormalizedBinary>> {
  const entries = Object.entries(fields);
  if (entries.length === 0) {
    throw new Sep12ValidationError([{ field: "fields", message: "Enter the information requested." }]);
  }
  // Post-approval: if the customer is already accepted and no new fields were
  // requested, refuse new values rather than silently overwriting identity data.
  if (info.status === "ACCEPTED" && info.fields.length === 0) {
    throw new Sep12ValidationError([
      { field: "fields", message: "The anchor already approved this identity; no further fields are requested." },
    ]);
  }
  const normalized: Record<string, string | NormalizedBinary> = {};
  const issues: Array<{ field: string; message: string }> = [];
  // Unknown metadata types block the whole form: the anchor is asking for a
  // kind of value this flow cannot collect correctly.
  for (const meta of info.fields) {
    if (meta.optional) continue;
    try {
      fieldKind(meta);
    } catch (error) {
      if (error instanceof Sep12ValidationError) issues.push(...error.issues);
      else throw error;
    }
  }
  for (const [key, rawValue] of entries) {
    const meta = info.fieldMap[key];
    if (!meta) {
      issues.push({ field: key, message: `Unknown identity field "${key}".` });
      continue;
    }
    let kind: "text" | "date" | "choice" | "binary";
    try {
      kind = fieldKind(meta);
    } catch (error) {
      if (error instanceof Sep12ValidationError) {
        issues.push(...error.issues);
        continue;
      }
      throw error;
    }
    if (kind === "binary") {
      let upload: NormalizedBinary;
      try {
        upload = await normalizeBinaryValue(rawValue, key);
      } catch (error) {
        if (error instanceof Sep12FieldTooLargeError) throw error;
        if (error instanceof Sep12ValidationError) {
          issues.push(...error.issues);
          continue;
        }
        throw error;
      }
      if (upload.bytes.byteLength === 0) {
        issues.push({ field: key, message: "Choose a non-empty file." });
        continue;
      }
      if (upload.bytes.byteLength > SEP12_BINARY_MAX_BYTES) {
        throw new Sep12FieldTooLargeError(key, SEP12_BINARY_MAX_BYTES);
      }
      normalized[key] = upload;
      continue;
    }
    if (typeof rawValue !== "string") {
      issues.push({ field: key, message: `"${meta.name}" must be text.` });
      continue;
    }
    const value = rawValue.trim();
    if (value.length === 0) {
      if (meta.optional) continue;
      issues.push({ field: key, message: `Enter ${meta.name}.` });
      continue;
    }
    if (kind === "text") {
      if (value.length > SEP12_TEXT_MAX_LENGTH) {
        issues.push({ field: key, message: `"${meta.name}" must be ${SEP12_TEXT_MAX_LENGTH} characters or less.` });
        continue;
      }
      normalized[key] = value;
    } else if (kind === "date") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        issues.push({ field: key, message: `"${meta.name}" must be a date in YYYY-MM-DD form.` });
        continue;
      }
      const [year, month, day] = value.split("-").map(Number) as [number, number, number];
      const date = new Date(Date.UTC(year, month - 1, day));
      if (
        date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day
      ) {
        issues.push({ field: key, message: `"${meta.name}" is not a real date.` });
        continue;
      }
      normalized[key] = value;
    } else {
      if (!meta.choices || !meta.choices.includes(value)) {
        issues.push({ field: key, message: `Choose one of the listed options for "${meta.name}".` });
        continue;
      }
      normalized[key] = value;
    }
  }
  if (issues.length > 0) throw new Sep12ValidationError(issues);
  return normalized;
}

/** Validates and submits SEP-12 customer fields as multipart form data.
 * Binary values are size-limited before being handed to the anchor; values
 * are never logged or persisted here. */
export async function submitSep12CustomerFields(
  params: SubmitSep12FieldsParams,
  options: Sep12Options = {},
): Promise<Sep12CustomerInfo> {
  const fetchImpl = options.fetchImpl ?? defaultAnchorFetch;
  const homeDomain = options.homeDomain ?? config.anchorHomeDomain;
  const kycServer = await resolveKycServer(options, fetchImpl);
  let info: Sep12CustomerInfo;
  try {
    info = await getSep12Customer(
      { token: params.token, account: params.account, customerId: params.customerId },
      options,
    );
  } catch (error) {
    if (error instanceof Sep12CustomerNotFoundError) {
      info = {
        status: "NEEDS_INFO",
        fields: [],
        fieldMap: {},
        providedFields: [],
        providedFieldMap: {},
      };
    } else {
      throw error;
    }
  }
  const normalized = await validateFieldValues(info, params.fields);
  const form = new FormData();
  form.set("account", params.account);
  if (params.customerId) form.set("customer_id", params.customerId);
  for (const [key, value] of Object.entries(normalized)) {
    if (typeof value === "string") {
      form.set(key, value);
    } else {
      const blob = new Blob([Buffer.from(value.bytes)], { type: value.contentType ?? "application/octet-stream" });
      form.set(key, blob, value.filename ?? key);
    }
  }

  let putResponse: Pick<Response, "ok" | "status" | "json" | "text">;
  try {
    putResponse = await fetchImpl(`${kycServer}/customer`, {
      method: "PUT",
      headers: bearer(params.token),
      body: form,
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new AnchorUnavailableError(`Could not reach ${homeDomain}'s SEP-12 endpoint: ${reason}`);
  }
  if (putResponse.status === 401 || putResponse.status === 403) {
    throw new AnchorAuthRequiredError("Sign in with the anchor to continue.");
  }
  if (!putResponse.ok) {
    const reason = await anchorReasonFromResponse(putResponse);
    throw new AnchorKycError(
      `${homeDomain} refused SEP-12 (HTTP ${putResponse.status})${reason ? `: ${reason}` : ""}`,
    );
  }
  const putBody = await tryReadJson(putResponse);
  if (asRecord(putBody)?.status !== undefined) return parseSep12Customer(putBody);
  return getSep12Customer(
    { token: params.token, account: params.account, customerId: params.customerId },
    options,
  );
}

/**
 * Story 2.4 compatibility wrapper: waits for ACCEPTED and throws
 * {@link AnchorKycError} when the anchor still wants fields or refuses the
 * wallet. New code uses {@link getSep12Customer}/{@link submitSep12CustomerFields}
 * to collect those fields instead of refusing.
 */
export interface EnsureSep12ApprovedParams {
  token: string;
  account: string;
  customerId?: string;
}

export interface EnsureSep12ApprovedOptions extends Sep12Options {}

export async function ensureSep12Approved(
  params: EnsureSep12ApprovedParams,
  options: EnsureSep12ApprovedOptions = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? defaultAnchorFetch;
  const homeDomain = options.homeDomain ?? config.anchorHomeDomain;
  const info = await ensureSep12Customer(params, { ...options, fetchImpl, homeDomain });
  if (info.status === "ACCEPTED" && info.fields.length === 0) {
    return;
  }
  // Post-approval new fields: the anchor accepted before but now asks for
  // more information -- treat it as needing information, never as approved.
  if (info.status === "NEEDS_INFO" || (info.status === "ACCEPTED" && info.fields.length > 0)) {
    throw new AnchorKycError(
      `${homeDomain} needs extra identity information this flow does not collect. Pay with a wallet holding USDC instead.`,
    );
  }
  throw new AnchorKycError(
    `${homeDomain} did not approve this wallet for a local-currency transfer${info.status ? ` (status ${info.status})` : ""}.`,
  );
}
