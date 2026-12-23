import { useState } from "react";

import type { Sep12FieldMetadata, Sep12KycInfo } from "../api/types";
import {
  collectSep12Submission,
  initialSep12Values,
  sep12FieldInputName,
  sep12FieldKind,
  sep12FieldLabel,
  sep12FieldToInput,
} from "../lib/sep12Fields";

export interface Sep12KycFormProps {
  fields: Sep12FieldMetadata[];
  kyc?: Pick<Sep12KycInfo, "status" | "message">;
  busy: boolean;
  onSubmit: (fields: Record<string, string | File>) => Promise<void>;
}

/**
 * Issue #258: generated form for the anchor's outstanding SEP-12 fields
 * (modeled on IntakeAnswersForm). Text, date, choice and binary uploads are
 * mapped from the anchor's metadata; values are sent straight to the anchor
 * and never stored by Pactly.
 */
export function Sep12KycForm({ fields, kyc, busy, onSubmit }: Sep12KycFormProps) {
  const [values, setValues] = useState<Record<string, string>>(() => initialSep12Values(fields));
  const [files, setFiles] = useState<Record<string, File | undefined>>({});
  const [error, setError] = useState<string | undefined>();

  async function handleSubmit(): Promise<void> {
    const collected = collectSep12Submission(fields, values, files);
    if (!collected.fields) {
      setError(collected.errors[0] ?? "Check the information you entered.");
      return;
    }
    setError(undefined);
    try {
      await onSubmit(collected.fields);
    } catch (submitError) {
      setError(submitError instanceof Error && submitError.message ? submitError.message : "Couldn't send those details. Try again.");
    }
  }

  return (
    <div className="booking-summary-note intake-answers" aria-label="Identity information">
      <b>{kyc?.status === "rejected" ? "CHECK YOUR INFORMATION" : "MORE INFORMATION NEEDED"}</b>
      <p>
        Your bank needs these details before the transfer can continue. They go straight to the bank and are not
        stored by Pactly.
      </p>
      {kyc?.status === "rejected" && (kyc.message || !fields.length) && (
        <p className="escrow-lane__notice escrow-lane__notice--alert" role="alert">
          {kyc.message ?? "Your details weren't accepted. Check them and try again."}
        </p>
      )}
      {fields.length > 0 ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
          {fields.map((field) => {
            const descriptor = sep12FieldToInput(field);
            const id = sep12FieldInputName(field.key);
            const label = sep12FieldLabel(field);
            const kind = sep12FieldKind(field);
            return (
              <label key={field.key} htmlFor={id} className="intake-answers__field">
                <span>
                  {label}
                  {field.optional ? " (optional)" : " (required)"}
                </span>
                {descriptor.inputType === "text" && (
                  <input
                    id={id}
                    name={field.key}
                    type="text"
                    value={values[field.key] ?? ""}
                    maxLength={descriptor.maxLength}
                    required={!field.optional}
                    disabled={busy}
                    onChange={(event) => setValues({ ...values, [field.key]: event.target.value })}
                  />
                )}
                {descriptor.inputType === "date" && (
                  <input
                    id={id}
                    name={field.key}
                    type="date"
                    value={values[field.key] ?? ""}
                    required={!field.optional}
                    disabled={busy}
                    onChange={(event) => setValues({ ...values, [field.key]: event.target.value })}
                  />
                )}
                {descriptor.inputType === "select" && (
                  <select
                    id={id}
                    name={field.key}
                    value={values[field.key] ?? ""}
                    required={!field.optional}
                    disabled={busy}
                    onChange={(event) => setValues({ ...values, [field.key]: event.target.value })}
                  >
                    <option value="">Choose…</option>
                    {(descriptor.options ?? []).map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                )}
                {descriptor.inputType === "file" && (
                  <input
                    id={id}
                    name={field.key}
                    type="file"
                    required={!field.optional}
                    disabled={busy}
                    onChange={(event) => setFiles({ ...files, [field.key]: event.target.files?.[0] })}
                  />
                )}
                {descriptor.inputType === "unsupported" && (
                  <p className="escrow-lane__notice escrow-lane__notice--alert">
                    This detail can't be completed here yet. Contact support.
                  </p>
                )}
              </label>
            );
          })}
          <button type="submit" className="button-primary" disabled={busy}>
            {busy ? "Sending…" : kindLabel(fields) ?? "Send details"}
          </button>
        </form>
      ) : null}
      {error && (
        <p className="escrow-lane__notice escrow-lane__notice--alert" role="alert" aria-live="polite">
          {error}
        </p>
      )}
    </div>
  );
}

function kindLabel(fields: Sep12FieldMetadata[]): string {
  if (fields.some((field) => sep12FieldKind(field) === "binary")) return "Send details";
  return "Continue";
}
