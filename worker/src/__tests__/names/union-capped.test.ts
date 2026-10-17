import { describe, expect, it } from "vitest";
import { unionCappedText } from "../../names/union-capped.ts";

/**
 * names/union-capped.ts against public.union_capped_text's rules. The parity with the real SQL
 * function over a corpus is step10-suggest.integration.test.ts; these pin each rule on its own.
 */
describe("unionCappedText", () => {
  it("keeps order, drops blanks, and keeps the first spelling of a case-insensitive repeat", () => {
    expect(unionCappedText(["a", "B", ""], ["b", " c ", "A", "d"], 3)).toEqual(["a", "B", "c"]);
  });

  it("trims spaces only, as btrim does: a tab or a no-break space stays", () => {
    expect(unionCappedText(["\tx", "x ", "  x  "], [], 16)).toEqual(["\tx", "x ", "x"]);
    expect(unionCappedText(["\t", "　", "   "], [], 16)).toEqual(["\t", "　"]);
  });

  it("drops nulls, and reads a null list as empty", () => {
    expect(unionCappedText(null, [null, "a", null], 16)).toEqual(["a"]);
    expect(unionCappedText(["a"], null, 16)).toEqual(["a"]);
  });

  it("caps at the limit, reading null or a negative cap as zero", () => {
    const many = Array.from({ length: 20 }, (_, i) => `item ${i}`);
    expect(unionCappedText(many, [], 16)).toEqual(many.slice(0, 16));
    expect(unionCappedText(["a"], [], null)).toEqual([]);
    expect(unionCappedText(["a"], [], -1)).toEqual([]);
  });

  it("lowers with full case mapping, final sigma included", () => {
    // ΣΑΣ lowers to σας; ΣΑΣ written with a final ς lowercase is the same key.
    expect(unionCappedText(["ΣΑΣ"], ["σας", "ÄRGER", "ärger"], 16)).toEqual(["ΣΑΣ", "ÄRGER"]);
  });

  it("does not change the lists it is given", () => {
    const base = ["a"];
    const add = ["b"];
    unionCappedText(base, add, 16);
    expect(base).toEqual(["a"]);
    expect(add).toEqual(["b"]);
  });
});
