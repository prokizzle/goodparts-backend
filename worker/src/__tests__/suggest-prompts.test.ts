import { describe, it, expect } from "vitest";
import { parseSuggestions, buildSuggestUser, resolveSuggestions } from "../stages/suggest-prompts.ts";

describe("parseSuggestions", () => {
  it("parses prompts, dropping empty ref/text", () => {
    const r = parseSuggestions(
      JSON.stringify({
        prompts: [
          { ref: "p0", text: "Tell me more about The Critic." },
          { ref: "", text: "x" },
          { ref: "m1", text: "" },
        ],
      }),
    );
    expect(r).toEqual([{ ref: "p0", text: "Tell me more about The Critic." }]);
  });

  it("returns [] on bad input", () => {
    expect(parseSuggestions("nope")).toEqual([]);
    expect(parseSuggestions("{}")).toEqual([]);
  });

  it("skips non-object array items without throwing", () => {
    expect(parseSuggestions('{"prompts":[null,"x",{"ref":"p0","text":"ok"}]}')).toEqual([{ ref: "p0", text: "ok" }]);
  });
});

describe("buildSuggestUser", () => {
  it("lists parts + people with refs", () => {
    const u = buildSuggestUser(
      [{ id: "a", name: "The Critic", role_category: "MANAGER", description: null, summary: "watches for failure", frequency: 3 }],
      [{ id: "b", name: "Mom", relationship: "parent", summary: null }],
    );
    expect(u).toContain("[p0] The Critic (MANAGER, freq 3) — desc: (none) — summary: watches for failure");
    expect(u).toContain("[m0] Mom (parent) — summary: (none)");
  });

  it("shows (none) when empty", () => {
    const u = buildSuggestUser([], []);
    expect(u).toContain("PARTS:\n(none)");
    expect(u).toContain("PEOPLE:\n(none)");
  });
});

describe("resolveSuggestions", () => {
  const parts = [{ id: "pid0" }, { id: "pid1" }];
  const persons = [{ id: "mid0" }];

  it("maps p/m refs to ids + type", () => {
    expect(resolveSuggestions([{ ref: "p1", text: "A" }, { ref: "m0", text: "B" }], parts, persons)).toEqual([
      { type: "gap_fill", targetKind: "part", targetId: "pid1", text: "A" },
      { type: "enrich", targetKind: "person", targetId: "mid0", text: "B" },
    ]);
  });

  it("drops refs out of range or malformed", () => {
    expect(resolveSuggestions([{ ref: "p9", text: "A" }, { ref: "x1", text: "B" }], parts, persons)).toEqual([]);
  });
});
