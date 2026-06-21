import { describe, it, expect } from "vitest";
import { parseMemory } from "../stages/synthesize-memory.ts";

describe("parseMemory", () => {
  it("parses a full payload", () => {
    const r = parseMemory(
      JSON.stringify({
        summary: "A compassionate journey.",
        keyInsights: ["i1", "i2"],
        activeParts: ["The Manager", "The Exile"],
        recurringThemes: ["work", "family"],
        triggerPatterns: ["criticism"],
        growthAreas: ["self-compassion"],
      }),
    );
    expect(r.summary).toBe("A compassionate journey.");
    expect(r.keyInsights).toEqual(["i1", "i2"]);
    expect(r.activeParts).toEqual(["The Manager", "The Exile"]);
    expect(r.recurringThemes).toEqual(["work", "family"]);
    expect(r.triggerPatterns).toEqual(["criticism"]);
    expect(r.growthAreas).toEqual(["self-compassion"]);
  });

  it("defaults all fields when empty object", () => {
    const r = parseMemory("{}");
    expect(r.summary).toBe("");
    expect(r.keyInsights).toEqual([]);
    expect(r.activeParts).toEqual([]);
    expect(r.recurringThemes).toEqual([]);
    expect(r.triggerPatterns).toEqual([]);
    expect(r.growthAreas).toEqual([]);
  });

  it("allows empty arrays for first-run/sparse memory", () => {
    const r = parseMemory(
      '{"summary":"Early days.","keyInsights":[],"activeParts":[],"recurringThemes":[],"triggerPatterns":[],"growthAreas":[]}',
    );
    expect(r.summary).toBe("Early days.");
    expect(r.activeParts).toEqual([]);
  });

  it("coerces non-string array members to strings and drops empties", () => {
    const r = parseMemory('{"summary":"S","activeParts":["A",1,"",true]}');
    expect(r.activeParts).toEqual(["A", "1", "true"]);
  });

  it("treats a non-array activeParts as empty (always an array of strings)", () => {
    const r = parseMemory('{"summary":"S","activeParts":"not-an-array"}');
    expect(r.activeParts).toEqual([]);
    expect(Array.isArray(r.activeParts)).toBe(true);
  });

  it("extracts JSON from a fenced/noisy response", () => {
    const r = parseMemory('```json\n{"summary":"Fenced"}\n```');
    expect(r.summary).toBe("Fenced");
  });
});
