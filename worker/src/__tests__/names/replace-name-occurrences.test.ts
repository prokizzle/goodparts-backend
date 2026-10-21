import { describe, expect, it } from "vitest";
import { caseVariants, isWordChar, replaceNameOccurrences } from "../../names/replace-name-occurrences.ts";
import { REPLACE_NAME_VECTORS } from "./replace-name-vectors.ts";

describe("replaceNameOccurrences", () => {
  it.each(REPLACE_NAME_VECTORS.map((v) => [v.label, v] as const))("matches Postgres: %s", (_, v) => {
    expect(replaceNameOccurrences(v.hay, v.old, v.neu)).toBe(v.expected);
  });

  it("pairs a character only with its simple lower and upper case", () => {
    expect(caseVariants("s")).toEqual(["s", "S"]);
    expect(caseVariants("ß")).toEqual(["ß"]);
    expect(caseVariants("İ")).toEqual(["İ"]);
    expect(caseVariants("ı")).toEqual(["ı", "I"]);
    expect(caseVariants("1")).toEqual(["1"]);
  });

  it("counts letters, decimal digits and underscore as word characters", () => {
    expect(["a", "é", "内", "7", "_"].every(isWordChar)).toBe(true);
    expect([" ", "'", "-", "🌱", "Ⅰ"].some(isWordChar)).toBe(false);
  });
});
