import { describe, it, expect } from "vitest";
import { parseSeedPrompts, buildSeedUser } from "../stages/seed-prompts.ts";

describe("parseSeedPrompts", () => {
  it("parses a string array, trimming and dropping empties", () => {
    const r = parseSeedPrompts(
      JSON.stringify({
        prompts: ["  What feels heavy today?  ", "", "What are you hoping to notice?"],
      }),
    );
    expect(r).toEqual(["What feels heavy today?", "What are you hoping to notice?"]);
  });

  it("tolerates { text } objects alongside strings", () => {
    const r = parseSeedPrompts(
      JSON.stringify({
        prompts: [{ text: "Where do you feel most yourself?" }, "What pulls at you lately?"],
      }),
    );
    expect(r).toEqual(["Where do you feel most yourself?", "What pulls at you lately?"]);
  });

  it("returns [] on bad input", () => {
    expect(parseSeedPrompts("nope")).toEqual([]);
    expect(parseSeedPrompts("{}")).toEqual([]);
    expect(parseSeedPrompts(JSON.stringify({ prompts: "not-an-array" }))).toEqual([]);
  });

  it("skips non-string / non-text array items without throwing", () => {
    expect(parseSeedPrompts('{"prompts":[null,42,{"nope":"x"},"ok"]}')).toEqual(["ok"]);
  });

  it("extracts from fenced / trailing-prose JSON", () => {
    expect(parseSeedPrompts('```json\n{"prompts":["A gentle start?"]}\n``` thanks!')).toEqual([
      "A gentle start?",
    ]);
  });
});

describe("buildSeedUser", () => {
  it("renders both hints", () => {
    expect(buildSeedUser("The Inner Critic", "Stress")).toBe(
      "ARCHETYPE: The Inner Critic\nFOCUS: Stress",
    );
  });

  it("shows (none) for null / blank hints", () => {
    expect(buildSeedUser(null, null)).toBe("ARCHETYPE: (none)\nFOCUS: (none)");
    expect(buildSeedUser("   ", "Relationships")).toBe("ARCHETYPE: (none)\nFOCUS: Relationships");
  });

  it("trims surrounding whitespace on hints", () => {
    expect(buildSeedUser("  The Protector  ", "  Habits  ")).toBe(
      "ARCHETYPE: The Protector\nFOCUS: Habits",
    );
  });
});
