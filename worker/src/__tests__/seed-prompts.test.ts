import { describe, it, expect } from "vitest";
import { parseSeedPrompts, buildSeedUser, SEED_SYSTEM, SEED_EXAMPLES } from "../stages/seed-prompts.ts";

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

// GOO-1115: the server seed follows the rules of the app's approved pool (Nick, 2026-10-15).
describe("SEED_SYSTEM", () => {
  const flat = SEED_SYSTEM.replace(/\s+/g, " ");

  it("never names the archetype or labels it", () => {
    expect(flat).toContain("NEVER name the archetype or use any label for it");
    expect(flat).toContain('"inner critic"');
  });

  it("keeps to the present tense, with no origins or past", () => {
    expect(flat).toContain("stay in the present tense");
    for (const phrase of ['"growing up"', '"who taught you"', '"back then"']) expect(flat).toContain(phrase);
  });

  it("asks what a pattern does for the user, never what it fears or guards against", () => {
    expect(flat).toContain("ask what a pattern does FOR the user, never what it fears, protects them from or guards against");
  });

  it("invites no secrets and anchors in a concrete everyday moment", () => {
    expect(flat).toContain("never invite the user to disclose a secret");
    expect(flat).toContain("anchor in a concrete everyday moment");
  });

  it("asks one second-person question of at most 14 words", () => {
    expect(flat).toContain('ONE open question, a single sentence of at most 14 words, in the second person ("you")');
    expect(flat).not.toContain("first person");
  });

  it("keeps the Withdrawer present-tense and resource-led", () => {
    expect(flat).toContain("If the ARCHETYPE is The Withdrawer, stay present-tense and resource-led");
  });

  it("shows 3 to 4 examples, each verbatim from the approved pool and within the rules", () => {
    expect(SEED_EXAMPLES.length).toBeGreaterThanOrEqual(3);
    expect(SEED_EXAMPLES.length).toBeLessThanOrEqual(4);
    for (const example of SEED_EXAMPLES) {
      expect(SEED_SYSTEM).toContain(`- ${example}`);
      expect(example.split(/\s+/).length).toBeLessThanOrEqual(14);
      expect(example.endsWith("?")).toBe(true);
      expect(example).toMatch(/\byou(r)?\b/i);
    }
    expect(SEED_EXAMPLES).toEqual([
      "What's usually going on right before you get hard on yourself?",
      "What does keeping everyone happy do for you?",
      "What does a quiet hour on your own give you?",
      "What usually happens just before you slip into an old routine?",
    ]);
  });
});
