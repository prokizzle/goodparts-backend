import { describe, expect, it } from "vitest";
import {
  composePlaintextPropagation,
  type PlainScope,
  type PlainValue,
  plainRowVersionsOf,
  planPlaintextPropagation,
  transitionApplies,
} from "../../names/propagate-person-rename.ts";

/**
 * The pure half of the person-rename port (GOO-1144 PR3). propagate-person-rename-parity
 * .integration.test.ts holds it to Postgres; these pin the branches SQL takes. Synthetic names only.
 */

const v = (table: PlainValue["table"], column: string, rowId: string, value: string | null): PlainValue => ({ table, column, rowId, value });

function scope(over: Partial<PlainScope> = {}): PlainScope {
  return {
    mentions: [v("entry_persons", "name", "m1", "Ondine")],
    personSummary: v("persons", "summary", "p1", "Ondine called"),
    prompts: [],
    entryValues: [v("entries", "title", "e1", "Lunch with Ondine"), v("entries", "summary", "e1", null)],
    partValues: [v("parts", "description", "t1", "Plans for Ondine")],
    hasEntries: true,
    hasParts: true,
    rows: [],
    ...over,
  };
}

const written = (s: PlainScope, transitions: { from: string; to: string }[]) =>
  planPlaintextPropagation(s, transitions).map((r) => `${r.table}.${r.column}.${r.rowId}=${r.next}`);

describe("planPlaintextPropagation", () => {
  it("sets the mention outright and renames the prose in reach, leaving a null null", () => {
    expect(written(scope(), [{ from: "Ondine", to: "Marlow" }])).toEqual([
      "entry_persons.name.m1=Marlow",
      "persons.summary.p1=Marlow called",
      "entries.title.e1=Lunch with Marlow",
      "parts.description.t1=Plans for Marlow",
    ]);
  });

  it("applies a chain in order, and sets the mention to the last name", () => {
    expect(written(scope(), [{ from: "Ondine", to: "Marlow" }, { from: "Marlow", to: "Juno" }])).toContain(
      "entry_persons.name.m1=Juno",
    );
  });

  it("does nothing for a rename SQL skips: equal names, or a spaces-only old name", () => {
    expect(written(scope(), [{ from: "Ondine", to: "Ondine" }])).toEqual([]);
    expect(written(scope(), [{ from: "  ", to: "Marlow" }])).toEqual([]);
    expect(transitionApplies({ from: "ondine", to: "Ondine" })).toBe(true);
  });

  it("stops at the entries and at the parts as SQL's early returns do", () => {
    const noEntries = written(scope({ hasEntries: false }), [{ from: "Ondine", to: "Marlow" }]);
    expect(noEntries).toEqual(["entry_persons.name.m1=Marlow", "persons.summary.p1=Marlow called"]);
    const noParts = written(scope({ hasParts: false }), [{ from: "Ondine", to: "Marlow" }]);
    expect(noParts).not.toContain("parts.description.t1=Plans for Marlow");
  });

  // SQL's two statements rewrite such a prompt twice ("Kai Ren Ren"); the drain keeps text already
  // reading the new name, so the second pass leaves it (GOO-1144 PR3b).
  it("passes a prompt aimed at the person and at a linked part twice, without renaming it twice", () => {
    const prompt = { value: v("prompts", "text", "q1", "Kai and Kai"), atPerson: true, atPart: true };
    const plan = planPlaintextPropagation(
      scope({ mentions: [], personSummary: null, entryValues: [], partValues: [], prompts: [prompt] }),
      [{ from: "Kai", to: "Kai Ren" }],
    );
    expect(plan.map((r) => r.next)).toEqual(["Kai Ren and Kai Ren"]);
  });

  it("leaves a part-aimed prompt alone when the person's entries link no part", () => {
    const prompt = { value: v("prompts", "text", "q1", "Ask Ondine"), atPerson: false, atPart: true };
    expect(planPlaintextPropagation(scope({ hasParts: false, prompts: [prompt] }), [{ from: "Ondine", to: "Marlow" }]).map((r) => r.rowId)).not.toContain("q1");
  });
});

describe("planPlaintextPropagation, a chain over prose that already reads a later name (#1213)", () => {
  it("keeps prose already reading the person's last name through every step of the chain", () => {
    const s = scope({ mentions: [], personSummary: v("persons", "summary", "p1", "Synthetic Kim Lee called"), entryValues: [], partValues: [] });
    const plan = planPlaintextPropagation(s, [
      { from: "Synthetic Kim", to: "Synthetic Marlow" },
      { from: "Synthetic Marlow", to: "Synthetic Kim Lee" },
    ]);
    expect(plan).toEqual([]);
  });

  it("and keeps the current name, beyond the batch's last destination", () => {
    const s = scope({ mentions: [], personSummary: v("persons", "summary", "p1", "Synthetic Kim Lee called"), entryValues: [], partValues: [] });
    expect(planPlaintextPropagation(s, [{ from: "Synthetic Kim", to: "Synthetic Marlow" }], "Synthetic Kim Lee")).toEqual([]);
  });
});

describe("composePlaintextPropagation", () => {
  it("composes two people's renames over one cell in event order, into one write from the first value", () => {
    const shared = v("entries", "summary", "e9", "Ondine met Thessaly");
    const a = scope({ mentions: [], personSummary: null, partValues: [], entryValues: [shared] });
    const b = scope({ mentions: [], personSummary: null, partValues: [], entryValues: [shared] });
    const rewrites = composePlaintextPropagation([
      { scope: a, transition: { from: "Ondine", to: "Marlow" } },
      { scope: b, transition: { from: "Thessaly", to: "Juniper" } },
    ]);
    expect(rewrites).toEqual([{ ...shared, next: "Marlow met Juniper" }]);
  });

  it("keeps the first value read for a cell two scopes read differently", () => {
    const first = v("entries", "title", "e9", "Ondine");
    const later = v("entries", "title", "e9", "Ondine again");
    const rewrites = composePlaintextPropagation([
      { scope: scope({ mentions: [], personSummary: null, partValues: [], entryValues: [first] }), transition: { from: "Ondine", to: "Marlow" } },
      { scope: scope({ mentions: [], personSummary: null, partValues: [], entryValues: [later] }), transition: { from: "Marlow", to: "Rook" } },
    ]);
    expect(rewrites).toEqual([{ ...first, next: "Rook" }]);
  });
});

describe("plainRowVersionsOf", () => {
  it("keeps every row once, at the first version seen, extra rows first", () => {
    const rows = plainRowVersionsOf(
      [
        scope({ rows: [{ table: "entries", rowId: "e1", xmin: "10" }, { table: "persons", rowId: "p1", xmin: "5" }] }),
        scope({ rows: [{ table: "entries", rowId: "e1", xmin: "11" }] }),
      ],
      [{ table: "persons", rowId: "p1", xmin: "4" }],
    );
    expect(rows).toEqual([
      { table: "persons", rowId: "p1", xmin: "4" },
      { table: "entries", rowId: "e1", xmin: "10" },
    ]);
  });
});
