import { describe, expect, it } from "vitest";
import {
  mergedPartAliases,
  mergedPersonAliases,
  normalizeEditName,
  normalizeMergeDescription,
  normalizeMergeSummary,
  personMergeRelationshipAliases,
  renamedAliases,
} from "../../vault/name-forms.ts";

/**
 * The vault's copies of the SQL the sealed name edits run on plaintext (GOO-1145 PR4c). The RPC
 * compares the alias list the vault sealed with the one it wrote (stale_aliases), so a drift here
 * costs a retry and the plaintext fallback, never a wrong sealed value. Synthetic names only.
 */

describe("normalizeEditName", () => {
  it("is btrim(left(coalesce(name, ''), 200))", () => {
    expect(normalizeEditName("  Plain Rowan  ")).toBe("Plain Rowan");
    expect(normalizeEditName(null)).toBe("");
    expect(normalizeEditName(`${"a".repeat(199)}  b`)).toBe("a".repeat(199));
  });
});

describe("merge inputs", () => {
  it("a description is nullif(btrim(left(d, 2000)), '')", () => {
    expect(normalizeMergeDescription("  some text ")).toBe("some text");
    expect(normalizeMergeDescription("   ")).toBeNull();
    expect(normalizeMergeDescription(null)).toBeNull();
    expect(normalizeMergeDescription("x".repeat(2001))).toBe("x".repeat(2000));
  });

  it("a summary is nullif(btrim(left(s, 4000)), '')", () => {
    expect(normalizeMergeSummary(" a summary ")).toBe("a summary");
    expect(normalizeMergeSummary("")).toBeNull();
    expect(normalizeMergeSummary("y".repeat(4001))).toBe("y".repeat(4000));
  });
});

describe("renamedAliases (rename_part, rename_person)", () => {
  it("keeps the aliases as they are, order and spellings too, when the canonical does not change", () => {
    const aliases = ["Zed Alias", "Old One", "old one"];
    expect(renamedAliases({ name: "plain rowan", canonicalName: "plain_rowan", aliases }, "plain_rowan")).toEqual(aliases);
  });

  it("adds the old name, drops what canonicalizes to the new name, keeps the collation-first spelling", () => {
    expect(
      renamedAliases(
        { name: "Plain Rowan", canonicalName: "plain_rowan", aliases: ["Plain Sorrel", "plain sorrel", "Plain Tansy"] },
        "plain_tansy",
      ),
    ).toEqual(["Plain Rowan", "plain sorrel"]);
  });

  it("keeps an alias that canonicalizes to nothing, as SQL does", () => {
    expect(renamedAliases({ name: "Plain Rowan", canonicalName: "plain_rowan", aliases: ["!!"] }, "plain_umber")).toEqual([
      "!!",
      "Plain Rowan",
    ]);
  });
});

describe("mergedPartAliases (merge_parts)", () => {
  it("is both names and both alias lists, less the merged canonical, one spelling per canonical", () => {
    expect(
      mergedPartAliases(
        { name: "Plain Aster", aliases: ["Plain Vale"] },
        { name: "Plain Basil", aliases: ["plain vale", "Plain Aster"] },
        "plain_aster_merged",
      ),
    ).toEqual(["Plain Aster", "Plain Basil", "plain vale"]);
    expect(
      mergedPartAliases({ name: "Plain Aster", aliases: [] }, { name: "Plain Basil", aliases: [] }, "plain_aster"),
    ).toEqual(["Plain Basil"]);
  });
});

describe("mergedPersonAliases (merge_persons)", () => {
  it("is both alias lists and the secondary's name, exact-distinct, less the primary's name", () => {
    expect(
      mergedPersonAliases(
        { name: "Plain Juniper", aliases: ["Plain Wren"], relationship: null },
        { name: "Plain Kestrel", aliases: ["Plain Wren", "", "Plain Juniper"], relationship: null },
      ).sort(),
    ).toEqual(["Plain Kestrel", "Plain Wren"]);
  });

  it("adds each one's qualified name when two named people's relationships conflict", () => {
    const merged = mergedPersonAliases(
      { name: "Plain Sam", aliases: [], relationship: "friend" },
      { name: "Plain Sam Two", aliases: [], relationship: "coworker" },
    );
    expect(merged.sort()).toEqual(["Plain Sam (friend)", "Plain Sam Two", "Plain Sam Two (coworker)"].sort());
  });
});

describe("personMergeRelationshipAliases", () => {
  it("is empty without two relationships, or when they do not conflict", () => {
    expect(personMergeRelationshipAliases("Plain Sam", null, "Plain Sam Two", "friend")).toEqual([]);
    expect(personMergeRelationshipAliases("Plain Sam", "friend", "Plain Sam Two", "friend")).toEqual([]);
  });

  it("skips a name that is itself a relationship word", () => {
    expect(personMergeRelationshipAliases("Mom", "friend", "Plain Sam", "coworker")).toEqual(["Plain Sam (coworker)"]);
  });
});
