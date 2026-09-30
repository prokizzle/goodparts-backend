import { describe, expect, it } from "vitest";
import { LETTER_KINDS, letterReflectionInstruction, normalizeLetter, type Letter } from "../stages/letterMode.ts";

// GOO-786: an unsent letter is reflected by its kind. Pure helpers, so every branch lives here.

describe("normalizeLetter", () => {
  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a string", "to_part"],
    ["no kind", {}],
    ["a null kind (not a letter)", { letter_kind: null, letter_addressee_name: "X" }],
    ["an unknown kind", { letter_kind: "to_mars", letter_addressee_name: "X" }],
    ["a kind of the wrong type", { letter_kind: 3 }],
  ])("is no letter for %s", (_why, row) => {
    expect(normalizeLetter(row as never)).toBeNull();
  });

  it("knows exactly the five kinds", () => {
    expect(LETTER_KINDS).toEqual(["to_part", "from_part", "to_person", "to_self_past", "to_self_future"]);
  });

  it("prefers the part's live roster name over the admit-time snapshot", () => {
    expect(normalizeLetter({ letter_kind: "to_part", letter_addressee_name: "The Carer", part_name: "The Caretaker" }))
      .toEqual({ kind: "to_part", name: "The Caretaker" });
  });

  it("falls back to the snapshot when the part no longer resolves", () => {
    expect(normalizeLetter({ letter_kind: "from_part", letter_addressee_name: "The Carer", part_name: null }))
      .toEqual({ kind: "from_part", name: "The Carer" });
  });

  it("uses the person's live name for a person letter, not a part name", () => {
    expect(normalizeLetter({ letter_kind: "to_person", letter_addressee_name: "Dan", part_name: "X", person_name: "Dana" }))
      .toEqual({ kind: "to_person", name: "Dana" });
    expect(normalizeLetter({ letter_kind: "to_person", letter_addressee_name: "Sam", person_name: "  " }))
      .toEqual({ kind: "to_person", name: "Sam" });
  });

  it("has no name when neither the roster nor the snapshot gives one", () => {
    expect(normalizeLetter({ letter_kind: "to_person", letter_addressee_name: 42 })).toEqual({ kind: "to_person", name: null });
  });

  it("collapses whitespace and caps a name at 120 characters", () => {
    expect(normalizeLetter({ letter_kind: "to_person", letter_addressee_name: "  Aunt\n\nRuth  " }))
      .toEqual({ kind: "to_person", name: "Aunt Ruth" });
    expect(normalizeLetter({ letter_kind: "to_person", letter_addressee_name: "n".repeat(200) })?.name).toHaveLength(120);
  });

  it("gives the self kinds no name, whatever the row carries", () => {
    expect(normalizeLetter({ letter_kind: "to_self_past", letter_addressee_name: "Me", part_name: "P" }))
      .toEqual({ kind: "to_self_past", name: null });
    expect(normalizeLetter({ letter_kind: "to_self_future" })).toEqual({ kind: "to_self_future", name: null });
  });

  // Self is not a part (app decision 017): the worker's backstop behind the server's own refusal.
  it.each(["Self", " Myself. ", "The Self", '"self"'])("is no letter for a part letter to %j", (name) => {
    expect(normalizeLetter({ letter_kind: "to_part", letter_addressee_name: name })).toBeNull();
    expect(normalizeLetter({ letter_kind: "from_part", part_name: name })).toBeNull();
  });

  it("keeps a part whose name merely contains Self, and a person named Self", () => {
    expect(normalizeLetter({ letter_kind: "to_part", letter_addressee_name: "Self-Critic" }))
      .toEqual({ kind: "to_part", name: "Self-Critic" });
    expect(normalizeLetter({ letter_kind: "to_person", letter_addressee_name: "Self" }))
      .toEqual({ kind: "to_person", name: "Self" });
  });
});

describe("letterReflectionInstruction", () => {
  const shown = { nameWithheld: false };
  const toPart: Letter = { kind: "to_part", name: "The Caretaker" };
  const fromPart: Letter = { kind: "from_part", name: "The Caretaker" };

  it("is null for no letter", () => {
    expect(letterReflectionInstruction(null, shown)).toBeNull();
  });

  it("gives every kind its own instruction", () => {
    const texts = LETTER_KINDS.map((kind) => letterReflectionInstruction({ kind, name: "Dana" }, shown));
    expect(new Set(texts).size).toBe(LETTER_KINDS.length);
  });

  it("stays on the user's side of a letter TO a part", () => {
    const text = letterReflectionInstruction(toPart, shown);
    expect(text).toContain('TO their part "The Caretaker"');
    expect(text).toContain("never answer as the part");
  });

  it("gives the part the words of a letter FROM it, never blended with the user", () => {
    const text = letterReflectionInstruction(fromPart, shown);
    expect(text).toContain('AS their part "The Caretaker"');
    expect(text).toContain("Attribute these words to the part");
    expect(text).toContain("never blend them");
  });

  it("withholds the part's name when told to", () => {
    for (const letter of [toPart, fromPart]) {
      const text = letterReflectionInstruction(letter, { nameWithheld: true });
      expect(text).toContain("one of their parts");
      expect(text).not.toContain("Caretaker");
    }
  });

  it("speaks of one of their parts when a part letter has no name", () => {
    expect(letterReflectionInstruction({ kind: "to_part", name: null }, shown)).toContain("TO one of their parts");
  });

  it("never suggests sending a letter to a person, or guessing their motives", () => {
    const text = letterReflectionInstruction({ kind: "to_person", name: "Dana" }, shown);
    expect(text).toContain('to "Dana"');
    expect(text).toContain("never suggest sending, sharing or confronting");
    expect(text).toContain("Do not guess the other person's motives");
    expect(letterReflectionInstruction({ kind: "to_person", name: null }, shown)).toContain("to someone in their life");
  });

  it("escapes a name so it cannot close its own quotation", () => {
    expect(letterReflectionInstruction({ kind: "to_person", name: 'Al "the boss"' }, shown)).toContain('to "Al \\"the boss\\""');
  });

  it("speaks across time for the self kinds", () => {
    expect(letterReflectionInstruction({ kind: "to_self_past", name: null }, shown)).toContain("their past self");
    expect(letterReflectionInstruction({ kind: "to_self_future", name: null }, shown)).toContain("their future self");
  });

  it("says, for every kind, that nothing is sent or scored", () => {
    for (const kind of LETTER_KINDS) {
      const text = letterReflectionInstruction({ kind, name: "Dana" }, shown);
      expect(text).toContain("The letter is private and is never sent.");
      expect(text).toContain("Do not score, grade or measure it.");
    }
  });
});
