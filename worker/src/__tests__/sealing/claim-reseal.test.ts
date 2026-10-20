import { describe, expect, it } from "vitest";
import { blindIndex } from "../../crypto/blind-index.ts";
import { openText, sealText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { resealRow } from "../../sealing/claim-reseal.ts";
import { SEALED_TABLES } from "../../sealing/columns.ts";
import { FIXED_DEK, USER_A, USER_B } from "../crypto/fakes.ts";

/**
 * GOO-1154: one claimed row, resealed whole under the destination's key. A column with plaintext
 * is sealed from it; a sealed-only column (plaintext null) is opened under the source's key version
 * its header names; anything that does not open is refused by column, and nothing is sealed.
 * Synthetic values only.
 */

const SOURCE = USER_A;
const DESTINATION = USER_B;
const OTHER_DEK = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);
const parts = SEALED_TABLES.parts;
const text = (s: string) => Buffer.from(s, "utf8");

function sources(): { v1: KeySet; map: Map<number, KeySet | null> } {
  const v1 = KeySet.fromDek(FIXED_DEK, SOURCE, 1);
  return { v1, map: new Map([[1, v1]]) };
}

function partRow(over: { bytes?: Record<string, Uint8Array | null>; sealed?: Record<string, Uint8Array | null> } = {}) {
  const nulls = Object.fromEntries(Object.keys(parts.columns).map((c) => [c, null]));
  return {
    pk: "00000000-0000-4000-8000-000000000001",
    xmin: "1",
    bytes: { ...nulls, name: text("Synthetic Keeper"), ...over.bytes },
    sealed: { ...nulls, ...over.sealed },
    canonicalName: "synthetic_keeper",
    nameAliases: null,
  };
}

describe("resealRow", () => {
  it("opens a sealed-only value under the source's key and seals the whole row under the destination's", () => {
    const { v1, map } = sources();
    const destination = KeySet.fromDek(OTHER_DEK, DESTINATION, 1);
    const row = partRow({
      sealed: {
        name: sealText(v1, { table: "parts", column: "name" }, "Synthetic Keeper"),
        description: sealText(v1, { table: "parts", column: "description" }, "a hidden description"),
      },
    });

    const rebuilt = resealRow(parts, row, map, destination);

    if (!("values" in rebuilt)) throw new Error("refused");
    const { sealed, nameBidx, keyVersion } = rebuilt.values;
    expect(openText(destination, { table: "parts", column: "description" }, sealed.description_enc!)).toBe("a hidden description");
    expect(openText(destination, { table: "parts", column: "name" }, sealed.name_enc!)).toBe("Synthetic Keeper");
    expect(nameBidx).toEqual(blindIndex(destination, "parts.name", "synthetic_keeper"));
    expect(keyVersion).toBe(1);
    expect(sealed.summary_enc).toBeNull();
  });

  it("opens a value the destination's key sealed (a write after the claim) under the destination's key", () => {
    const { map } = sources();
    const destination = KeySet.fromDek(OTHER_DEK, DESTINATION, 1);
    const row = partRow({ sealed: { summary: sealText(destination, { table: "parts", column: "summary" }, "the claimer's answer") } });

    const rebuilt = resealRow(parts, row, map, destination, new Map([[1, destination]]));

    if (!("values" in rebuilt)) throw new Error("refused");
    expect(rebuilt.opened).toEqual([{ column: "summary", by: "destination" }]);
    expect(openText(destination, { table: "parts", column: "summary" }, rebuilt.values.sealed.summary_enc!)).toBe("the claimer's answer");
  });

  it("never opens a value under the destination's key that the destination did not seal for that column", () => {
    const { v1, map } = sources();
    const destination = KeySet.fromDek(OTHER_DEK, DESTINATION, 1);
    const atDest = new Map([[1, destination]]);
    const tampered = sealText(v1, { table: "parts", column: "summary" }, "a hidden summary");
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    const otherColumn = sealText(destination, { table: "parts", column: "description" }, "elsewhere");
    const otherOwner = sealText(KeySet.fromDek(OTHER_DEK, USER_A, 1), { table: "parts", column: "summary" }, "same DEK, other owner");

    for (const sealed of [tampered, otherColumn, otherOwner]) {
      expect(resealRow(parts, partRow({ sealed: { summary: sealed } }), map, destination, atDest)).toEqual({ refused: ["summary"] });
    }
  });

  it("seals a column with plaintext from the plaintext, so it needs no source key", () => {
    const destination = KeySet.fromDek(OTHER_DEK, DESTINATION, 1);
    const row = partRow({ bytes: { description: text("plain words") }, sealed: { description: Buffer.from([1, 0, 9]) } });

    const rebuilt = resealRow(parts, row, new Map(), destination);

    if (!("values" in rebuilt)) throw new Error("refused");
    expect(openText(destination, { table: "parts", column: "description" }, rebuilt.values.sealed.description_enc!)).toBe("plain words");
  });

  it("refuses, by column, a sealed-only value that was tampered with", () => {
    const { v1, map } = sources();
    const tampered = sealText(v1, { table: "parts", column: "description" }, "a hidden description");
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;

    expect(resealRow(parts, partRow({ sealed: { description: tampered } }), map, KeySet.fromDek(OTHER_DEK, DESTINATION, 1))).toEqual({
      refused: ["description"],
    });
  });

  it("refuses one whose key version the source no longer has", () => {
    const { v1 } = sources();
    const sealed = sealText(v1, { table: "parts", column: "summary" }, "a hidden summary");

    expect(resealRow(parts, partRow({ sealed: { summary: sealed } }), new Map([[1, null]]), KeySet.fromDek(OTHER_DEK, DESTINATION, 1))).toEqual({
      refused: ["summary"],
    });
    expect(resealRow(parts, partRow({ sealed: { summary: sealed } }), new Map(), KeySet.fromDek(OTHER_DEK, DESTINATION, 1))).toEqual({
      refused: ["summary"],
    });
  });

  it("refuses one sealed under another column's context", () => {
    const { v1, map } = sources();
    const elsewhere = sealText(v1, { table: "parts", column: "summary" }, "a hidden summary");

    expect(resealRow(parts, partRow({ sealed: { description: elsewhere } }), map, KeySet.fromDek(OTHER_DEK, DESTINATION, 1))).toEqual({
      refused: ["description"],
    });
  });
});
