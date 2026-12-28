import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { readReceipt } from "../index.ts";
import type { ReceiptFieldName, ReceiptLlmClient } from "../types.ts";
import { IMAGES } from "./fake-llm.ts";
import {
  type LabelField,
  type ReceiptLabel,
  flipIsReceipt,
  hallucinate,
  misread,
  only,
  oracleLlm,
} from "./oracle-llm.ts";

const present = (raw: string, value: string): LabelField => ({
  state: "present",
  raw,
  value,
});
const absent: LabelField = { state: "absent", raw: null, value: null };
const illegible: LabelField = { state: "illegible", raw: null, value: null };

function label(
  id: string,
  isReceipt: boolean,
  fields: Partial<Record<ReceiptFieldName, LabelField>> = {},
): ReceiptLabel {
  return {
    file: `images/${id}.jpg`,
    id,
    split: "dev",
    doc_type: isReceipt ? "cupom_nao_fiscal" : "orcamento",
    tags: [],
    is_receipt: isReceipt,
    fields: {
      merchant: fields.merchant ?? absent,
      receipt_date: fields.receipt_date ?? absent,
      subtotal: fields.subtotal ?? absent,
      tax: fields.tax ?? absent,
      tip: fields.tip ?? absent,
      total: fields.total ?? absent,
    },
  };
}

const cupom = label("001", true, {
  merchant: present("PADARIA BOM PAO", "PADARIA BOM PAO"),
  receipt_date: present("05.11.2025", "2025-11-05"),
  subtotal: present("1.234,50", "1234.50"),
  tip: illegible,
  total: present("R$ 1.234,50", "1234.50"),
});
const orcamento = label("002", false);

const entries = [
  { image: IMAGES.jpeg, label: cupom },
  { image: IMAGES.png, label: orcamento },
];

const read = (llm: ReceiptLlmClient, image: Uint8Array) =>
  readReceipt({ image, fileName: "ignored.jpg", llm });

describe("oracleLlm", () => {
  test("a receipt normalizes to the label's values", async () => {
    const result = await read(await oracleLlm(entries), IMAGES.jpeg);

    assert.equal(result.status, "success");
    assert.equal(result.model, "oracle");
    assert.deepEqual(result.receipt, {
      merchant: "PADARIA BOM PAO",
      receipt_date: "2025-11-05",
      subtotal: "1234.50",
      tax: null,
      tip: null,
      total: "1234.50",
      currency: "BRL",
    });
    assert.deepEqual(result.raw_output.tip, { value: null, state: "illegible" });
  });

  test("a non-receipt returns not_a_receipt", async () => {
    const result = await read(await oracleLlm(entries), IMAGES.png);
    assert.equal(result.status, "not_a_receipt");
  });

  test("matches images by bytes, not by file name", async () => {
    const copy = new Uint8Array(IMAGES.jpeg);
    const result = await read(await oracleLlm(entries), copy);
    assert.equal(result.receipt?.merchant, "PADARIA BOM PAO");
  });

  test("rejects an image with no label", async () => {
    await assert.rejects(read(await oracleLlm(entries), IMAGES.gif), /no label/);
  });

  test("throws for two labels with the same image", async () => {
    await assert.rejects(
      oracleLlm([
        { image: IMAGES.jpeg, label: cupom },
        { image: IMAGES.jpeg, label: orcamento },
      ]),
      /001 and 002/,
    );
  });

  test("uses the given model name", async () => {
    const result = await read(
      await oracleLlm(entries, { model: "oracle-v2" }),
      IMAGES.jpeg,
    );
    assert.equal(result.model, "oracle-v2");
  });
});

describe("oracle mutations", () => {
  test("flipIsReceipt inverts the gate", async () => {
    const llm = await oracleLlm(entries, { mutate: flipIsReceipt });
    assert.equal((await read(llm, IMAGES.jpeg)).status, "not_a_receipt");
    assert.equal((await read(llm, IMAGES.png)).status, "success");
  });

  test("misread changes only a present field", async () => {
    const total = await read(
      await oracleLlm(entries, { mutate: misread("total", "99,90") }),
      IMAGES.jpeg,
    );
    assert.equal(total.receipt?.total, "99.90");

    const tax = await read(
      await oracleLlm(entries, { mutate: misread("tax", "1,00") }),
      IMAGES.jpeg,
    );
    assert.equal(tax.receipt?.tax, null);
  });

  test("hallucinate fills only an absent field", async () => {
    const tax = await read(
      await oracleLlm(entries, { mutate: hallucinate("tax", "5,00") }),
      IMAGES.jpeg,
    );
    assert.equal(tax.receipt?.tax, "5.00");

    const tip = await read(
      await oracleLlm(entries, { mutate: hallucinate("tip", "5,00") }),
      IMAGES.jpeg,
    );
    assert.equal(tip.receipt?.tip, null);
  });

  test("a mutation can make the client reject", async () => {
    const llm = await oracleLlm(entries, {
      mutate: () => {
        throw new Error("gave up");
      },
    });
    await assert.rejects(read(llm, IMAGES.jpeg), /gave up/);
  });

  test("only limits a mutation to some labels", async () => {
    const llm = await oracleLlm(entries, {
      mutate: only((l) => l.id === "002", flipIsReceipt),
    });
    assert.equal((await read(llm, IMAGES.jpeg)).status, "success");
    assert.equal((await read(llm, IMAGES.png)).status, "success");
  });
});
