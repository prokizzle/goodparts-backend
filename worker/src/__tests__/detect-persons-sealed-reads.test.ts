import { beforeEach, describe, expect, it, vi } from "vitest";
import { sealText } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { FIXED_DEK, USER_A } from "./crypto/fakes.ts";

/** Each query takes the next queued result. */
const h = vi.hoisted(() => ({ results: [] as unknown[][], queries: [] as string[] }));

vi.mock("../db.ts", () => ({
  sql: vi.fn(async (strings: TemplateStringsArray | unknown[]) => {
    if (!("raw" in strings)) return strings;
    h.queries.push(strings.join("?"));
    return h.results.shift() ?? [];
  }),
}));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import { loadKnownPersons } from "../stages/detect-persons.ts";

/**
 * Decision 031 step 9b (GOO-1120): the persons detect-persons seeds the model with (names and
 * former spellings) are read from their sealed copies.
 */

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const withKeys = { enabled: true, keysFor: async () => keys };
const seal = (column: string, value: string) => sealText(keys, { table: "persons", column }, value);

beforeEach(() => {
  h.results = [];
  h.queries = [];
});

describe("loadKnownPersons", () => {
  it("selects the sealed copies and returns the opened names and aliases", async () => {
    h.results = [
      [
        { name: "stale", name_enc: seal("name", "Sam Rivera"), name_aliases: [], name_aliases_enc: seal("name_aliases", '["Sammy"]') },
        { name: "Jo", name_enc: null, name_aliases: ["Joey"], name_aliases_enc: null },
      ],
    ];
    const known = await loadKnownPersons(USER_A, ["the critic"], withKeys);
    expect(h.queries[0]).toMatch(/p\.name_enc/);
    expect(h.queries[0]).toMatch(/p\.name_aliases_enc/);
    expect(known).toEqual([
      { name: "Sam Rivera", name_aliases: ["Sammy"] },
      { name: "Jo", name_aliases: ["Joey"] },
    ]);
  });

  it("drops a person whose name reads as nothing, and reads missing aliases as none", async () => {
    h.results = [
      [
        { name: null, name_enc: null, name_aliases: ["x"], name_aliases_enc: null },
        { name: "Ana", name_enc: null, name_aliases: null, name_aliases_enc: null },
      ],
    ];
    expect(await loadKnownPersons(USER_A, [], withKeys)).toEqual([{ name: "Ana", name_aliases: [] }]);
  });
});
