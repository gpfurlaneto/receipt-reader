// Oracle LLM: a fake client that answers each image with the output its
// label expects. Used to validate the eval runner without calling an API.
// Not part of the published package (excluded from the build).

import { sha256Hex } from "../hash.ts";
import type {
  FieldState,
  ReceiptFieldName,
  ReceiptLlmClient,
  ReceiptModelOutput,
} from "../types.ts";

/** One labeled field, as in data/examples/labels.jsonl. */
export interface LabelField {
  state: FieldState;
  /** Text as printed. Null unless the state is present. */
  raw: string | null;
  /** Normalized value expected in `receipt`. Null unless present. */
  value: string | null;
}

/** One line of data/examples/labels.jsonl. */
export interface ReceiptLabel {
  file: string;
  id: string;
  split: "dev" | "test";
  doc_type: string;
  tags: string[];
  is_receipt: boolean;
  fields: Record<ReceiptFieldName, LabelField>;
}

export interface OracleEntry {
  image: Uint8Array;
  label: ReceiptLabel;
}

/**
 * Changes the perfect answer for one image, to check that the eval catches
 * the error. Throw to make the client reject for that image.
 */
export type OracleMutation = (
  output: ReceiptModelOutput,
  label: ReceiptLabel,
) => ReceiptModelOutput;

export interface OracleOptions {
  model?: string;
  mutate?: OracleMutation;
}

/** The model output a perfect reader would return for this label. */
export function labelToOutput(label: ReceiptLabel): ReceiptModelOutput {
  const field = (name: ReceiptFieldName) => ({
    value: label.fields[name].raw,
    state: label.fields[name].state,
  });
  return {
    is_receipt: label.is_receipt,
    merchant: field("merchant"),
    receipt_date: field("receipt_date"),
    subtotal: field("subtotal"),
    tax: field("tax"),
    tip: field("tip"),
    total: field("total"),
  };
}

/**
 * Fake client that answers each image with its label's expected output.
 * Images are matched by SHA-256, because the client never receives the file
 * name. Rejects for an image with no label; throws if two labels share an
 * image.
 */
export async function oracleLlm(
  entries: OracleEntry[],
  options: OracleOptions = {},
): Promise<ReceiptLlmClient> {
  const { model = "oracle", mutate = (output) => output } = options;
  const labels = await indexByHash(entries);
  return {
    async extract(request) {
      const hash = await sha256Hex(request.image);
      const label = labels.get(hash);
      if (!label) throw new Error(`Oracle has no label for image ${hash}.`);
      return { output: mutate(labelToOutput(label), label), model };
    },
  };
}

async function indexByHash(
  entries: OracleEntry[],
): Promise<Map<string, ReceiptLabel>> {
  const labels = new Map<string, ReceiptLabel>();
  for (const { image, label } of entries) {
    const hash = await sha256Hex(image);
    const other = labels.get(hash);
    if (other) {
      throw new Error(`Labels ${other.id} and ${label.id} share the same image.`);
    }
    labels.set(hash, label);
  }
  return labels;
}

// Mutations for the eval's own tests. Each one breaks a single metric.

/** Answers is_receipt wrong: breaks the gate's precision and recall. */
export const flipIsReceipt: OracleMutation = (output) => ({
  ...output,
  is_receipt: !output.is_receipt,
});

/** Reads a present field as different text: breaks field accuracy. */
export function misread(
  name: ReceiptFieldName,
  value: string,
): OracleMutation {
  return (output) =>
    output[name].state === "present"
      ? { ...output, [name]: { value, state: "present" } }
      : output;
}

/** Invents a value for an absent field: breaks the hallucination metric. */
export function hallucinate(
  name: ReceiptFieldName,
  value: string,
): OracleMutation {
  return (output) =>
    output[name].state === "absent"
      ? { ...output, [name]: { value, state: "present" } }
      : output;
}

/** Applies `mutation` only to the labels where `when` is true. */
export function only(
  when: (label: ReceiptLabel) => boolean,
  mutation: OracleMutation,
): OracleMutation {
  return (output, label) => (when(label) ? mutation(output, label) : output);
}
