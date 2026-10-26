import { describe, expect, it } from "vitest";
import { caseVariants, isWordChar, renamePersonOccurrences, replaceNameOccurrences } from "../../names/replace-name-occurrences.ts";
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

/**
 * A person rename's own rule (GOO-1144 PR3b, Copilot P1 on #1212): prose that already reads the new
 * name is left as it is. The drain renames later than SQL did, so post-enrichment or resynthesis can
 * write the new name first; renaming "Kim" inside "Kim Lee" would make "Kim Lee Lee". Synthetic names.
 */
describe("renamePersonOccurrences", () => {
  it("renames the old name, as replaceNameOccurrences does, where the new name is not already there", () => {
    expect(renamePersonOccurrences("Kim called, then kim left", "Kim", "Kim Lee")).toBe("Kim Lee called, then Kim Lee left");
    expect(renamePersonOccurrences("Lunch with Ondine", "Ondine", "Marlow")).toBe("Lunch with Marlow");
  });

  it("leaves an occurrence of the new name alone when the new name starts with the old one", () => {
    expect(renamePersonOccurrences("Kim Lee called; Kim waved", "Kim", "Kim Lee")).toBe("Kim Lee called; Kim Lee waved");
    expect(renamePersonOccurrences("KIM LEE called", "Kim", "Kim Lee")).toBe("KIM LEE called");
  });

  it("and when it ends with the old one", () => {
    expect(renamePersonOccurrences("Lee Kim called; Kim waved", "Kim", "Lee Kim")).toBe("Lee Kim called; Lee Kim waved");
  });

  it("and when the old name sits inside it", () => {
    expect(renamePersonOccurrences("Ana Kim Lee and Kim", "Kim", "Ana Kim Lee")).toBe("Ana Kim Lee and Ana Kim Lee");
  });

  it("keeps replaceNameOccurrences' nulls and blanks", () => {
    expect(renamePersonOccurrences(null, "Kim", "Kim Lee")).toBeNull();
    expect(renamePersonOccurrences("Kim", null, "Kim Lee")).toBe("Kim");
    expect(renamePersonOccurrences("Kim", "  ", "Kim Lee")).toBe("Kim");
  });
});

describe("renamePersonOccurrences, a case-only rename", () => {
  it("rewrites every occurrence, as replaceNameOccurrences does: none of them is the new name yet", () => {
    expect(renamePersonOccurrences("synthetic ondine and SYNTHETIC ONDINE", "synthetic ondine", "Synthetic Ondine")).toBe(
      "Synthetic Ondine and Synthetic Ondine",
    );
  });
});

describe("renamePersonOccurrences, a new name shorter than the old one (#1213)", () => {
  it("renames the whole old name where the new one is its prefix: the longer match wins", () => {
    expect(renamePersonOccurrences("Synthetic Kim Lee called; Synthetic Kim waved", "Synthetic Kim Lee", "Synthetic Kim")).toBe(
      "Synthetic Kim called; Synthetic Kim waved",
    );
  });

  it("and where the new one is its suffix", () => {
    expect(renamePersonOccurrences("Ana Kim called", "Ana Kim", "Kim")).toBe("Kim called");
  });
});

describe("renamePersonOccurrences, later names kept (#1213)", () => {
  it("keeps text that already reads a later name of the person, as well as this rename's own", () => {
    // Kim -> Marlow -> Kim Lee: prose written as "Synthetic Kim Lee" is the person's current name.
    expect(renamePersonOccurrences("Synthetic Kim Lee called", "Synthetic Kim", "Synthetic Marlow", ["Synthetic Kim Lee"])).toBe(
      "Synthetic Kim Lee called",
    );
    expect(renamePersonOccurrences("Synthetic Kim called", "Synthetic Kim", "Synthetic Marlow", ["Synthetic Kim Lee"])).toBe(
      "Synthetic Marlow called",
    );
  });

  it("does not keep a later name that is the old one again, in any case", () => {
    // Kim -> Marlow -> kim: the old name is renamed now, and back by the later step.
    expect(renamePersonOccurrences("Kim called", "Kim", "Marlow", ["kim"])).toBe("Marlow called");
  });
});
