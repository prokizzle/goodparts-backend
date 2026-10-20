import { describe, expect, it } from "vitest";
import { blindIndex, nameBlindIndex } from "../../crypto/blind-index.ts";
import { open, openText, readKeyVersion } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { SEALED_TABLES } from "../../sealing/columns.ts";
import { type PlainRow, sealPendingRows, sealRowValues } from "../../sealing/seal-values.ts";
import { KeySetDestroyedError } from "../../crypto/errors.ts";
import { FIXED_DEK, USER_A } from "../crypto/fakes.ts";

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const keysV2 = KeySet.fromDek(FIXED_DEK, USER_A, 2);
const utf8 = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));

function partRow(overrides: Partial<PlainRow> = {}): PlainRow {
  return {
    pk: "00000000-0000-4000-8000-0000000000c1",
    xmin: "1",
    bytes: {
      name: utf8("Synthetic Planner"),
      name_aliases: utf8('["The List Keeper", "list keeper", "(PROTECTOR)"]'),
      description: utf8("keeps lists"),
      summary: null,
      triggers: utf8("[]"),
      beliefs: utf8('["order is safety"]'),
      embedding_1024: new Uint8Array([0, 3, 0, 0, 0x3c, 0x00, 0xc0, 0x00, 0x38, 0x00]),
    },
    canonicalName: "synthetic_planner",
    nameAliases: ["The List Keeper", "list keeper", "(PROTECTOR)"],
    ...overrides,
  };
}

describe("sealPendingRows", () => {
  it("seals each row in order, every value opening to its plaintext", () => {
    const a = partRow();
    const b = partRow({ pk: "00000000-0000-4000-8000-0000000000c2", bytes: { ...partRow().bytes, name: utf8("Synthetic Critic") } });
    const out = sealPendingRows(keys, SEALED_TABLES.parts, [a, b]);
    expect(out.map((o) => o.row)).toEqual([a, b]);
    const second = out[1] as { values: { sealed: Record<string, Buffer | null> } };
    expect(openText(keys, { table: "parts", column: "name" }, second.values.sealed.name_enc as Buffer)).toBe("Synthetic Critic");
  });

  it("seals each row under the keys picked for it", () => {
    const a = partRow();
    const b = partRow({ pk: "00000000-0000-4000-8000-0000000000c2", keyVersion: 2 });
    const out = sealPendingRows((row) => (row.keyVersion === 2 ? keysV2 : keys), SEALED_TABLES.parts, [a, b]);
    const [first, second] = out as { values: { sealed: Record<string, Buffer | null>; keyVersion: number } }[];
    expect(first?.values.keyVersion).toBe(1);
    expect(second?.values.keyVersion).toBe(2);
    expect(readKeyVersion(second?.values.sealed.name_enc as Buffer)).toBe(2);
  });

  it("lets an error other than a failed round trip through: the chunk cannot seal without keys", () => {
    const evicted = KeySet.fromDek(FIXED_DEK, USER_A, 1);
    evicted.destroy();
    expect(() => sealPendingRows(evicted, SEALED_TABLES.parts, [partRow()])).toThrow(KeySetDestroyedError);
  });
});

describe("sealRowValues", () => {
  it("seals every column of the table, and only those, under the row's table and column", () => {
    const out = sealRowValues(keys, SEALED_TABLES.parts, partRow());
    expect(Object.keys(out.sealed).sort()).toEqual(
      Object.keys(SEALED_TABLES.parts.columns)
        .map((c) => `${c}_enc`)
        .sort(),
    );
    expect(openText(keys, { table: "parts", column: "name" }, out.sealed.name_enc as Buffer)).toBe("Synthetic Planner");
    expect(openText(keys, { table: "parts", column: "triggers" }, out.sealed.triggers_enc as Buffer)).toBe("[]");
    // The AAD binds the column: a value opened as another column fails.
    expect(() => openText(keys, { table: "parts", column: "description" }, out.sealed.name_enc as Buffer)).toThrow();
  });

  it("seals the halfvec bytes exactly as read", () => {
    const row = partRow();
    const out = sealRowValues(keys, SEALED_TABLES.parts, row);
    const opened = open(keys, { table: "parts", column: "embedding_1024" }, out.sealed.embedding_1024_enc as Buffer);
    expect([...opened]).toEqual([...(row.bytes.embedding_1024 as Uint8Array)]);
  });

  it("leaves a sealed-only column's sealed copy alone: no _enc for it at all (GOO-1146)", () => {
    const row = partRow({ bytes: { ...partRow().bytes, description: null }, sealedOnly: ["description"] });
    const out = sealRowValues(keys, SEALED_TABLES.parts, row);
    expect("description_enc" in out.sealed).toBe(false);
    expect(openText(keys, { table: "parts", column: "name" }, out.sealed.name_enc as Buffer)).toBe("Synthetic Planner");
    expect(out.sealed.summary_enc).toBeNull();
  });

  it("leaves a null plaintext null: _enc IS NULL means not sealed", () => {
    const out = sealRowValues(keys, SEALED_TABLES.parts, partRow());
    expect(out.sealed.summary_enc).toBeNull();
  });

  it("seals an empty string, which is not null", () => {
    const out = sealRowValues(keys, SEALED_TABLES.insights, {
      pk: "p",
      xmin: "1",
      bytes: { title: utf8(""), body: utf8("b"), detail_body: null },
    });
    expect(openText(keys, { table: "insights", column: "title" }, out.sealed.title_enc as Buffer)).toBe("");
  });

  it("names the key version it sealed under, in the row and in every header", () => {
    const out = sealRowValues(keysV2, SEALED_TABLES.parts, partRow());
    expect(out.keyVersion).toBe(2);
    for (const value of Object.values(out.sealed)) if (value) expect(readKeyVersion(value)).toBe(2);
  });

  it("indexes the stored canonical name, not a recomputation of the name", () => {
    const out = sealRowValues(keys, SEALED_TABLES.parts, partRow({ canonicalName: "stored_key" }));
    expect(out.nameBidx).toEqual(blindIndex(keys, "parts.name", "stored_key"));
  });

  it("gives no name index for an empty or missing canonical name", () => {
    expect(sealRowValues(keys, SEALED_TABLES.parts, partRow({ canonicalName: "" })).nameBidx).toBeNull();
    expect(sealRowValues(keys, SEALED_TABLES.parts, partRow({ canonicalName: null })).nameBidx).toBeNull();
  });

  it("indexes aliases canonicalized, deduplicated, skipping ones that canonicalize to nothing", () => {
    const out = sealRowValues(keys, SEALED_TABLES.parts, partRow());
    // "The List Keeper" and "list keeper" differ in canonical form ("the_list_keeper" vs
    // "list_keeper"); "(PROTECTOR)" canonicalizes to '' and is skipped.
    expect(out.aliasBidx).toEqual([
      nameBlindIndex(keys, "parts.name", "The List Keeper"),
      nameBlindIndex(keys, "parts.name", "list keeper"),
    ]);
    const dup = sealRowValues(keys, SEALED_TABLES.parts, partRow({ nameAliases: ["List Keeper", "list  keeper!"] }));
    expect(dup.aliasBidx).toHaveLength(1);
  });

  it("gives an empty alias index for no aliases, and none for null aliases", () => {
    expect(sealRowValues(keys, SEALED_TABLES.parts, partRow({ nameAliases: [] })).aliasBidx).toEqual([]);
    expect(sealRowValues(keys, SEALED_TABLES.parts, partRow({ nameAliases: null })).aliasBidx).toBeNull();
  });

  it("indexes persons in the persons domain and suggestions in the parts domain, without aliases", () => {
    const person = sealRowValues(keys, SEALED_TABLES.persons, {
      pk: "p",
      xmin: "1",
      bytes: {},
      canonicalName: "sam",
      nameAliases: [],
    });
    expect(person.nameBidx).toEqual(blindIndex(keys, "persons.name", "sam"));
    const suggestion = sealRowValues(keys, SEALED_TABLES.part_suggestions, {
      pk: "s",
      xmin: "1",
      bytes: {},
      canonicalName: "sam",
    });
    expect(suggestion.nameBidx).toEqual(blindIndex(keys, "parts.name", "sam"));
    expect(suggestion.aliasBidx).toBeUndefined();
  });

  it("gives tables without a name index no blind index fields", () => {
    const out = sealRowValues(keys, SEALED_TABLES.prompts, { pk: "p", xmin: "1", bytes: { text: utf8("q"), payload: null } });
    expect(out.nameBidx).toBeUndefined();
    expect(out.aliasBidx).toBeUndefined();
  });

  it("refuses keys that a cache eviction zeroed, rather than sealing under zeros", () => {
    const doomed = KeySet.fromDek(FIXED_DEK, USER_A, 1);
    doomed.destroy();
    expect(() => sealRowValues(doomed, SEALED_TABLES.prompts, { pk: "p", xmin: "1", bytes: { text: utf8("q") } })).toThrow();
  });
});
