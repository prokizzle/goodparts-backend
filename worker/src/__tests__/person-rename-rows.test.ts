import { describe, expect, it } from "vitest";
import { rowVersionsOf } from "../person-rename-sealed.ts";

/**
 * GOO-1132 (review of #1131): the rows a rename plan read, by version. A person row is read twice,
 * its name first and its sealed-only summary later; the version kept is the FIRST, so a change
 * between the two reads shows as moved when the write checks.
 */
describe("rowVersionsOf", () => {
  const value = (table: "persons" | "entries" | "parts", rowId: string, xmin: string) => ({
    table,
    column: "summary",
    rowId,
    xmin,
    keyVersion: 1,
    sealed: new Uint8Array(0),
  });

  it("keeps the person row's first version when its summary read saw a later one", () => {
    const rows = rowVersionsOf([["p1", { name: null, nameEnc: null, personXmin: "10", values: [value("persons", "p1", "12")] }]]);
    expect(rows).toEqual([{ table: "persons", rowId: "p1", xmin: "10" }]);
  });

  it("lists each other row once, by the version it was read at", () => {
    const rows = rowVersionsOf([
      ["p1", { name: null, nameEnc: null, personXmin: "10", values: [value("entries", "e1", "20"), value("parts", "a1", "30")] }],
      ["p2", { name: null, nameEnc: null, personXmin: "11", values: [value("entries", "e1", "20")] }],
    ]);
    expect(rows).toEqual([
      { table: "persons", rowId: "p1", xmin: "10" },
      { table: "entries", rowId: "e1", xmin: "20" },
      { table: "parts", rowId: "a1", xmin: "30" },
      { table: "persons", rowId: "p2", xmin: "11" },
    ]);
  });
});
