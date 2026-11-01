import { describe, expect, it } from "vitest";
import { SEALED_TABLES } from "../../sealing/columns.ts";
import { VAULT_SELECTS } from "../../vault/queries.ts";
import { M1_DEFERRED_COLUMNS, M1_REVOKED_COLUMNS, selectColumns } from "../../vault/select-columns.ts";

/**
 * goodparts-b7f (decision 031 step 15, P4): the vault reads only what M1 leaves `authenticated`.
 * M1 revokes every sealed plaintext column (SEALED_TABLES) and the three stored canonical names;
 * a select list that still named one would fail with 42501 the moment M1 ran, for every reader of
 * that route. So every select the vault sends PostgREST, embeds included, is parsed here and held
 * to the revoked set; the integration twin (vault-m1-grants.integration.test.ts) runs each against
 * a database under M1's grants.
 */

describe("selectColumns", () => {
  it("resolves plain columns to the root table", () => {
    expect(selectColumns("parts", "id,name_enc,key_version")).toEqual([
      { table: "parts", column: "id" },
      { table: "parts", column: "name_enc" },
      { table: "parts", column: "key_version" },
    ]);
  });

  it("resolves an embed by its relation, through an alias and a join hint, recursively", () => {
    expect(selectColumns("entries", "id,part_rows:entry_parts(quote_enc,parts(name_enc)),entries!inner(source)")).toEqual([
      { table: "entries", column: "id" },
      { table: "entry_parts", column: "quote_enc" },
      { table: "parts", column: "name_enc" },
      { table: "entries", column: "source" },
    ]);
  });

  it("refuses a list it cannot parse rather than passing it", () => {
    expect(() => selectColumns("parts", "id,name(")).toThrow();
    expect(() => selectColumns("parts", "id,,name")).toThrow();
  });
});

describe("M1_REVOKED_COLUMNS", () => {
  it("is every sealed plaintext column plus the stored canonical names", () => {
    const sealed = Object.values(SEALED_TABLES).flatMap((t) => Object.keys(t.columns).map((c) => `${t.table}.${c}`));
    const all = [...sealed, "parts.canonical_name", "persons.canonical_name", "part_suggestions.canonical_name"];
    expect([...M1_REVOKED_COLUMNS].sort()).toEqual(all.filter((c) => !M1_DEFERRED_COLUMNS.has(c)).sort());
    expect(M1_REVOKED_COLUMNS.size).toBe(55);
  });

  it("defers prompts.text until goodparts-fkq seals every prompt writer (goodparts-e6v)", () => {
    // The vault's /prompts select names it as the fallback for a row the sealer has not reached.
    expect([...M1_DEFERRED_COLUMNS]).toEqual(["prompts.text"]);
    expect(M1_REVOKED_COLUMNS.has("prompts.text")).toBe(false);
  });
});

describe("the vault's select lists under M1", () => {
  it("name no revoked column, in any embed", () => {
    const offenders = VAULT_SELECTS.flatMap(({ name, table, select }) =>
      selectColumns(table, select)
        .filter(({ table: t, column }) => M1_REVOKED_COLUMNS.has(`${t}.${column}`))
        .map(({ table: t, column }) => `${name}: ${t}.${column}`),
    );
    expect(offenders).toEqual([]);
  });

  it("still carry each content column's sealed sibling and the row's key_version", () => {
    for (const { name, table, select } of VAULT_SELECTS) {
      const columns = selectColumns(table, select);
      const encs = columns.filter((c) => c.column.endsWith("_enc"));
      for (const { table: t, column } of encs) {
        const plain = `${t}.${column.slice(0, -"_enc".length)}`;
        expect(M1_REVOKED_COLUMNS.has(plain) || M1_DEFERRED_COLUMNS.has(plain), `${name}: ${t}.${column}`).toBe(true);
        expect(columns.some((c) => c.table === t && c.column === "key_version"), `${name}: ${t}.key_version`).toBe(true);
      }
    }
  });
});
