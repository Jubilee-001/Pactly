import { test } from "node:test";
import assert from "node:assert/strict";

import type { Sep12FieldMetadata } from "../api/types";
import {
  SEP12_BINARY_MAX_BYTES,
  SEP12_TEXT_MAX_LENGTH,
  collectSep12Submission,
  initialSep12Values,
  sep12FieldInputName,
  sep12FieldKind,
  sep12FieldLabel,
  sep12FieldToInput,
  validateSep12FieldValue,
} from "./sep12Fields.js";

const field = (overrides: Partial<Sep12FieldMetadata>): Sep12FieldMetadata => ({
  key: "field",
  name: "field",
  type: "string",
  ...overrides,
});

test("maps SEP-12 field metadata to text, date, choice, binary and unsupported inputs", () => {
  assert.equal(sep12FieldKind(field({ type: "string" })), "text");
  assert.equal(sep12FieldKind(field({ type: "date" })), "date");
  assert.equal(sep12FieldKind(field({ type: "string", choices: ["A", "B"] })), "choice");
  assert.equal(sep12FieldKind(field({ type: "binary" })), "binary");
  assert.equal(sep12FieldKind(field({ type: "number" })), "unsupported");

  assert.equal(sep12FieldToInput(field({ type: "string" })).inputType, "text");
  assert.equal(sep12FieldToInput(field({ type: "date" })).inputType, "date");
  const choice = sep12FieldToInput(field({ type: "string", choices: ["A", "B"] }));
  assert.equal(choice.inputType, "select");
  assert.deepEqual(choice.options, ["A", "B"]);
  const binary = sep12FieldToInput(field({ type: "binary" }));
  assert.equal(binary.inputType, "file");
  assert.equal(binary.maxBytes, SEP12_BINARY_MAX_BYTES);
  assert.equal(sep12FieldToInput(field({ type: "number" })).inputType, "unsupported");
});

test("labels use the anchor description or a readable field name, and input names are stable", () => {
  assert.equal(sep12FieldLabel(field({ key: "email", description: "Email address" })), "Email address");
  assert.equal(sep12FieldLabel(field({ key: "first_name", name: "first_name" })), "First name");
  assert.equal(sep12FieldLabel(field({ key: "idNumber", name: "idNumber" })), "Id number");
  assert.equal(sep12FieldInputName("first_name"), "sep12-first_name");
});

test("validates text length, dates, choices, binary size and unsupported types", () => {
  const text = field({ key: "name", description: "Full name", type: "string" });
  assert.equal(validateSep12FieldValue(text, "  Ada Lovelace "), undefined);
  assert.match(validateSep12FieldValue(text, "") ?? "", /Full name/);
  assert.match(validateSep12FieldValue(text, "x".repeat(SEP12_TEXT_MAX_LENGTH + 1)) ?? "", /500/);
  assert.match(validateSep12FieldValue(text, 42 as unknown as string) ?? "", /must be text/);

  const date = field({ key: "dob", description: "Date of birth", type: "date" });
  assert.equal(validateSep12FieldValue(date, "1990-02-28"), undefined);
  assert.ok(validateSep12FieldValue(date, "28/02/1990"));
  assert.ok(validateSep12FieldValue(date, "2023-02-30"));

  const choice = field({ key: "country", description: "Country", type: "string", choices: ["TR", "US"] });
  assert.equal(validateSep12FieldValue(choice, "TR"), undefined);
  assert.ok(validateSep12FieldValue(choice, "DE"));

  const binary = field({ key: "id_front", description: "ID front", type: "binary" });
  assert.equal(validateSep12FieldValue(binary, new File(["id"], "id.png", { type: "image/png" })), undefined);
  assert.ok(validateSep12FieldValue(binary, "not a file"));
  const tooBig = new File([new Uint8Array(SEP12_BINARY_MAX_BYTES + 1)], "big.bin");
  assert.match(validateSep12FieldValue(binary, tooBig) ?? "", /too large/);

  assert.ok(validateSep12FieldValue(field({ type: "number", description: "Score" }), "1"));
});

test("collects only filled fields and flags blank required or unsupported fields", () => {
  const fields: Sep12FieldMetadata[] = [
    field({ key: "email", name: "email", type: "string" }),
    field({ key: "city", name: "city", type: "string", optional: true }),
    field({ key: "document", name: "document", type: "binary" }),
  ];
  assert.deepEqual(initialSep12Values(fields), { email: "", city: "" });
  const file = new File(["doc"], "doc.pdf", { type: "application/pdf" });
  const collected = collectSep12Submission(fields, { email: " a@b.co ", city: "" }, { document: file });
  assert.deepEqual(collected.errors, []);
  assert.equal(collected.fields?.email, "a@b.co");
  assert.equal(collected.fields?.city, undefined);
  assert.equal(collected.fields?.document, file);

  const missingFile = collectSep12Submission(fields, { email: "a@b.co" }, {});
  assert.ok(missingFile.errors.some((message) => /document/i.test(message)));
  assert.equal(missingFile.fields, undefined);

  const unsupported = collectSep12Submission(
    [field({ key: "score", description: "Score", type: "number" })],
    { score: "10" },
    {},
  );
  assert.ok(unsupported.errors.some((message) => /completed here yet/.test(message)));
});
