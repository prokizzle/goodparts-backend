import { beforeEach, describe, expect, it, vi } from "vitest";
import { sealText } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { pgJsonTextArray } from "../names/reconcile-person/apply.ts";
import { SEALED_EMPTY_ARRAY_BYTES } from "../sealing/sealed-length.ts";
import { FIXED_DEK, USER_A } from "./crypto/fakes.ts";

/** Each query records its text and bound values, and returns no rows. */
const h = vi.hoisted(() => ({ queries: [] as { text: string; values: unknown[] }[] }));

vi.mock("../db.ts", () => ({
  sql: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    h.queries.push({ text: strings.join("?"), values });
    return [];
  }),
  updateEntry: vi.fn(),
  updateEntryForGeneration: vi.fn(),
}));

import { loadPartsRoster } from "../stages/parts-roster.ts";
import { loadPersonsRoster } from "../stages/persons-roster.ts";

/**
 * GOO-1130: the roster queries keep a superset by ciphertext length, never by content. A sealed
 * `[]` is exactly SEALED_EMPTY_ARRAY_BYTES long, and every non-empty list seals longer, so
 * `octet_length(name_aliases_enc) > SEALED_EMPTY_ARRAY_BYTES` drops only empty lists.
 */

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const SEALING_ON = { enabled: true, keysFor: async () => keys };
const SEALING_OFF = { enabled: false };
const PART_ALIASES = { table: "parts", column: "name_aliases" } as const;
const PERSON_ALIASES = { table: "persons", column: "name_aliases" } as const;

beforeEach(() => {
  h.queries = [];
});

describe("SEALED_EMPTY_ARRAY_BYTES", () => {
  it("is the length of a sealed [], in both encodings the sealer and the worker write", () => {
    expect(sealText(keys, PART_ALIASES, "[]").length).toBe(SEALED_EMPTY_ARRAY_BYTES);
    expect(sealText(keys, PERSON_ALIASES, pgJsonTextArray([])).length).toBe(SEALED_EMPTY_ARRAY_BYTES);
    expect(sealText(keys, PERSON_ALIASES, JSON.stringify([])).length).toBe(SEALED_EMPTY_ARRAY_BYTES);
  });

  it("is shorter than any sealed non-empty list, the shortest alias included", () => {
    for (const list of [[""], ["a"], ["Old Critic", "Older Critic"]]) {
      expect(sealText(keys, PART_ALIASES, pgJsonTextArray(list)).length).toBeGreaterThan(SEALED_EMPTY_ARRAY_BYTES);
      expect(sealText(keys, PART_ALIASES, JSON.stringify(list)).length).toBeGreaterThan(SEALED_EMPTY_ARRAY_BYTES);
    }
  });
});

describe("roster prefilter", () => {
  it("parts: keeps user-owned rows, unsealed aliases, sealed lists of any length but []'s and sealed-only fields", async () => {
    await loadPartsRoster(USER_A, SEALING_ON);
    const q = h.queries[0]!;
    // The leading flag is "sealing off": false here, so the length test applies.
    expect(q.values).toContain(false);
    expect(q.text).toMatch(/role_category_set_by = 'user' or description_set_by = 'user'/);
    expect(q.text).toMatch(/name_aliases_enc is null or octet_length\(name_aliases_enc\) <> \?/);
    expect(q.values).toContain(SEALED_EMPTY_ARRAY_BYTES);
    // A field written sealed-only is read, so opening it still taints the run (GOO-1130, Nick: B).
    expect(q.text).toMatch(/\(name is null and name_enc is not null\)/);
    expect(q.text).toMatch(/\(name_aliases is null and name_aliases_enc is not null\)/);
    expect(q.text).toMatch(/\(description is null and description_enc is not null\)/);
    // No content predicate: only null tests touch a plaintext column.
    expect(q.text).not.toMatch(/cardinality|left\(|name_aliases\s*(<>|=|!=)|description\s*(<>|=|!=)/);
  });

  it("persons: keeps unsealed aliases, sealed lists of any length but []'s and sealed-only fields", async () => {
    await loadPersonsRoster(USER_A, SEALING_ON);
    const q = h.queries[0]!;
    expect(q.values).toContain(false);
    expect(q.text).toMatch(/name_aliases_enc is null or octet_length\(name_aliases_enc\) <> \?/);
    expect(q.values).toContain(SEALED_EMPTY_ARRAY_BYTES);
    expect(q.text).toMatch(/\(name is null and name_enc is not null\)/);
    expect(q.text).toMatch(/\(name_aliases is null and name_aliases_enc is not null\)/);
    expect(q.text).not.toMatch(/cardinality|name_aliases\s*(<>|=|!=)/);
  });

  it("with sealing off, the plaintext decides, so the flag lets every row through", async () => {
    await loadPartsRoster(USER_A, SEALING_OFF);
    await loadPersonsRoster(USER_A, SEALING_OFF);
    for (const q of h.queries) {
      expect(q.text).toMatch(/and \(\?::boolean or /);
      expect(q.values).toContain(true);
    }
  });
});
