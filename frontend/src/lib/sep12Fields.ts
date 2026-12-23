/**
 * Issue #258: maps the anchor's SEP-12 field metadata to the right form
 * input and validates values client-side before the multipart upload.
 * Mirrors the backend's validation (text length, date shape, choices and
 * binary size). Field values are never persisted by Pactly.
 */
import type { Sep12FieldMetadata } from "../api/types";

export const SEP12_TEXT_MAX_LENGTH = 500;
export const SEP12_BINARY_MAX_BYTES = 5 * 1024 * 1024;

export type Sep12InputKind = "text" | "date" | "choice" | "binary" | "unsupported";

export interface Sep12InputDescriptor {
  kind: Sep12InputKind;
  inputType: "text" | "date" | "select" | "file" | "unsupported";
  multiple: false;
  maxLength?: number;
  maxBytes?: number;
  options?: string[];
}

export function sep12FieldKind(field: Pick<Sep12FieldMetadata, "type" | "choices">): Sep12InputKind {
  if (field.choices && field.choices.length > 0) return "choice";
  const type = field.type.toLowerCase();
  if (type === "string" || type === "text") return "text";
  if (type === "date") return "date";
  if (type === "binary") return "binary";
  return "unsupported";
}

export function sep12FieldToInput(field: Pick<Sep12FieldMetadata, "type" | "choices">): Sep12InputDescriptor {
  const kind = sep12FieldKind(field);
  switch (kind) {
    case "text":
      return { kind, inputType: "text", multiple: false, maxLength: SEP12_TEXT_MAX_LENGTH };
    case "date":
      return { kind, inputType: "date", multiple: false };
    case "choice":
      return { kind, inputType: "select", multiple: false, options: field.choices ?? [] };
    case "binary":
      return { kind, inputType: "file", multiple: false, maxBytes: SEP12_BINARY_MAX_BYTES };
    default:
      return { kind: "unsupported", inputType: "unsupported", multiple: false };
  }
}

export function sep12FieldLabel(field: Pick<Sep12FieldMetadata, "key" | "name" | "description">): string {
  if (field.description && field.description.trim() !== "") return field.description.trim();
  const raw = field.name || field.key;
  const spaced = raw
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : "Information";
}

export function sep12FieldInputName(key: string): string {
  return `sep12-${key}`;
}

export function isSep12ValueBlank(value: string | File | null | undefined): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  return value.size === 0;
}

export function validateSep12FieldValue(
  field: Sep12FieldMetadata,
  value: string | File | null | undefined,
): string | undefined {
  const label = sep12FieldLabel(field);
  if (isSep12ValueBlank(value)) {
    return field.optional ? undefined : `Enter ${label}.`;
  }
  switch (sep12FieldKind(field)) {
    case "unsupported":
      return `"${label}" can't be completed here yet.`;
    case "text": {
      if (typeof value !== "string") return `"${label}" must be text.`;
      const trimmed = value.trim();
      if (trimmed.length > SEP12_TEXT_MAX_LENGTH) {
        return `"${label}" must be ${SEP12_TEXT_MAX_LENGTH} characters or less.`;
      }
      return undefined;
    }
    case "date": {
      if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
        return `"${label}" must be a date in YYYY-MM-DD form.`;
      }
      const [year, month, day] = value.trim().split("-").map(Number) as [number, number, number];
      const date = new Date(Date.UTC(year, month - 1, day));
      if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
        return `"${label}" is not a real date.`;
      }
      return undefined;
    }
    case "choice": {
      if (typeof value !== "string") return `Choose one option for "${label}".`;
      if (!(field.choices ?? []).includes(value.trim())) {
        return `Choose one of the listed options for "${label}".`;
      }
      return undefined;
    }
    case "binary": {
      if (typeof value === "string" || value === null || value === undefined) return `Choose a file for "${label}".`;
      if (value.size > SEP12_BINARY_MAX_BYTES) {
        return `That file is too large. Choose a file smaller than ${Math.floor(SEP12_BINARY_MAX_BYTES / (1024 * 1024))} MB.`;
      }
      return undefined;
    }
  }
}

export function initialSep12Values(fields: Sep12FieldMetadata[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of fields) {
    if (sep12FieldKind(field) !== "binary") values[field.key] = "";
  }
  return values;
}

export function collectSep12Submission(
  fields: Sep12FieldMetadata[],
  values: Record<string, string>,
  files: Record<string, File | undefined>,
): { fields?: Record<string, string | File>; errors: string[] } {
  const submission: Record<string, string | File> = {};
  const errors: string[] = [];
  for (const field of fields) {
    const kind = sep12FieldKind(field);
    if (kind === "unsupported") {
      errors.push(validateSep12FieldValue(field, "x") ?? `"${sep12FieldLabel(field)}" can't be completed here yet.`);
      continue;
    }
    const value = kind === "binary" ? files[field.key] : values[field.key];
    const error = validateSep12FieldValue(field, value);
    if (error) {
      errors.push(error);
      continue;
    }
    if (value === undefined || isSep12ValueBlank(value)) continue;
    submission[field.key] = kind === "binary" ? (value as File) : typeof value === "string" ? value.trim() : value;
  }
  if (errors.length > 0) return { errors };
  if (Object.keys(submission).length === 0) {
    return { errors: ["Enter the information requested."] };
  }
  return { fields: submission, errors };
}
