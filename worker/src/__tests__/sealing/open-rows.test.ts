import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyNotFoundError } from "../../crypto/errors.ts";
import { sealText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { openRows } from "../../sealing/open-rows.ts";
import { resetOpenerReportsForTests } from "../../sealing/opener.ts";
import { FIXED_DEK, USER_A } from "../crypto/fakes.ts";

/**
 * openRows (GOO-1120): a query's rows with each sealed field opened from `<field>_enc`, or read as
 * its plaintext, and the `_enc` copies dropped.
 */

const NAME = { table: "parts", column: "name" } as const;
const TRIGGERS = { table: "parts", column: "triggers" } as const;

let keys: KeySet;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  resetOpenerReportsForTests();
});
afterEach(() => warn.mockRestore());

function deps(sets: KeySet[] = [keys]) {
  return {
    enabled: true,
    keysFor: async (userId: string, version: number) => {
      const found = sets.find((k) => k.userId === userId && k.version === version);
      if (!found) throw new KeyNotFoundError(version);
      return found;
    },
  };
}

describe("openRows", () => {
  it("opens text and json fields from their sealed copies and drops the _enc keys", async () => {
    const rows = [
      {
        id: "p1",
        name: "stale",
        name_enc: sealText(keys, NAME, "The Planner"),
        triggers: null,
        triggers_enc: sealText(keys, TRIGGERS, '["deadlines"]'),
      },
    ];

    const opened = await openRows(USER_A, rows, { name: NAME, triggers: TRIGGERS }, deps());

    expect(opened.rows).toEqual([{ id: "p1", name: "The Planner", triggers: ["deadlines"] }]);
    expect(opened.unreadable).toBe(0);
  });

  it("reads a field not sealed yet as its plaintext", async () => {
    const rows = [{ id: "p2", name: "The Critic", name_enc: null }];
    const opened = await openRows(USER_A, rows, { name: NAME }, deps());
    expect(opened.rows).toEqual([{ id: "p2", name: "The Critic" }]);
  });

  it("aliases: a result key reads the table column it names", async () => {
    const rows = [{ part_name: null, part_name_enc: sealText(keys, NAME, "The Guard") }];
    const opened = await openRows(USER_A, rows, { part_name: NAME }, deps());
    expect(opened.rows).toEqual([{ part_name: "The Guard" }]);
  });

  it("counts a sealed value with no keys and no plaintext as unreadable", async () => {
    const rows = [{ name: null, name_enc: sealText(keys, NAME, "The Planner") }];
    const opened = await openRows(USER_A, rows, { name: NAME }, deps([]));
    expect(opened.rows).toEqual([{ name: null }]);
    expect(opened.unreadable).toBe(1);
  });

  it("marks each row holding a sealed value that did not open, plaintext or not (GOO-1139)", async () => {
    const missing = KeySet.fromDek(FIXED_DEK, USER_A, 2);
    const rows = [
      { id: "a", name: "Quillon", name_enc: sealText(keys, NAME, "Marisol") },
      { id: "b", name: "Quillon", name_enc: sealText(missing, NAME, "Marisol") },
      { id: "c", name: "Robin", name_enc: null },
    ];
    const opened = await openRows(USER_A, rows, { name: NAME }, deps());
    expect(opened.rows.map((r) => r.name)).toEqual(["Marisol", "Quillon", "Robin"]);
    expect(opened.unopened).toEqual([false, true, false]);
    expect(opened.unreadable).toBe(0);
  });

  it("marks nothing with sealing off: that opener opens nothing on purpose", async () => {
    const rows = [{ name: "Quillon", name_enc: sealText(keys, NAME, "Marisol") }];
    const opened = await openRows(USER_A, rows, { name: NAME }, { enabled: false });
    expect(opened.rows).toEqual([{ name: "Quillon" }]);
    expect(opened.unopened).toEqual([false]);
  });

  it("does not mutate the rows it is given", async () => {
    const row = { name: "x", name_enc: null };
    await openRows(USER_A, [row], { name: NAME }, deps());
    expect(row).toEqual({ name: "x", name_enc: null });
  });

  it("returns no rows without loading keys", async () => {
    const keysFor = vi.fn();
    const opened = await openRows(USER_A, [], { name: NAME }, { enabled: true, keysFor });
    expect(opened.rows).toEqual([]);
    expect(keysFor).not.toHaveBeenCalled();
  });

  it("refuses a field that is not a sealed text or json column", async () => {
    await expect(openRows(USER_A, [], { x: { table: "parts", column: "canonical_name" } }, deps())).rejects.toThrow(
      /not a sealed text or json column/,
    );
    await expect(openRows(USER_A, [], { v: { table: "parts", column: "embedding_1024" } }, deps())).rejects.toThrow(
      /not a sealed text or json column/,
    );
  });

  it("reads a row without the _enc key as not sealed", async () => {
    const opened = await openRows(USER_A, [{ name: "x" }], { name: NAME }, deps());
    expect(opened.rows).toEqual([{ name: "x" }]);
  });
});
