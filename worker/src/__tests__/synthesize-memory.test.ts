import { describe, it, expect } from "vitest";
import { parseMemory, clampPriority } from "../stages/synthesize-memory.ts";

describe("clampPriority", () => {
  it("keeps valid priorities, rounding", () => {
    expect(clampPriority(3)).toBe(3);
    expect(clampPriority(2.4)).toBe(2);
  });
  it("clamps out-of-range to [1,5]", () => {
    expect(clampPriority(0)).toBe(1);
    expect(clampPriority(99)).toBe(5);
  });
  it("defaults non-finite / non-numeric to 3", () => {
    expect(clampPriority(NaN)).toBe(3);
    expect(clampPriority(Infinity)).toBe(3);
    expect(clampPriority("x")).toBe(3);
    expect(clampPriority(undefined)).toBe(3);
  });
});

describe("parseMemory", () => {
  it("parses a full payload", () => {
    const r = parseMemory(
      JSON.stringify({
        summary: "A compassionate journey.",
        insights: [
          { type: "Pattern", title: "Work stress returns", body: "It surfaces often.", priority: 4 },
          { type: "growth", title: "Naming needs", body: "You're getting clearer.", priority: 2 },
        ],
        activeParts: ["The Manager", "The Exile"],
        recurringThemes: ["work", "family"],
        triggerPatterns: ["criticism"],
        growthAreas: ["self-compassion"],
      }),
    );
    expect(r.summary).toBe("A compassionate journey.");
    expect(r.insights).toHaveLength(2);
    expect(r.insights[0]).toEqual({
      type: "pattern", // lowercased
      title: "Work stress returns",
      body: "It surfaces often.",
      priority: 4,
    });
    expect(r.activeParts).toEqual(["The Manager", "The Exile"]);
    expect(r.recurringThemes).toEqual(["work", "family"]);
    expect(r.triggerPatterns).toEqual(["criticism"]);
    expect(r.growthAreas).toEqual(["self-compassion"]);
  });

  it("defaults all fields when empty object", () => {
    const r = parseMemory("{}");
    expect(r.summary).toBe("");
    expect(r.insights).toEqual([]);
    expect(r.activeParts).toEqual([]);
    expect(r.recurringThemes).toEqual([]);
    expect(r.triggerPatterns).toEqual([]);
    expect(r.growthAreas).toEqual([]);
  });

  it("returns an empty synthesis on malformed JSON instead of throwing", () => {
    const r = parseMemory("not json at all");
    expect(r.summary).toBe("");
    expect(r.insights).toEqual([]);
  });

  it("skips non-object insight items without throwing", () => {
    const r = parseMemory('{"insights":[null,"x",{"type":"theme","title":"t","body":"b"}]}');
    expect(r.insights).toEqual([{ type: "theme", title: "t", body: "b", priority: 3 }]);
  });

  it("allows empty arrays for first-run/sparse memory", () => {
    const r = parseMemory(
      '{"summary":"Early days.","insights":[],"activeParts":[],"recurringThemes":[],"triggerPatterns":[],"growthAreas":[]}',
    );
    expect(r.summary).toBe("Early days.");
    expect(r.activeParts).toEqual([]);
  });

  it("lowercases insight type, defaults priority, drops insights missing title or body", () => {
    const r = parseMemory(
      JSON.stringify({
        insights: [
          { type: "THEME", title: "Has both", body: "title and body" },
          { type: "growth", title: "", body: "no title" },
          { type: "growth", title: "no body", body: "" },
        ],
      }),
    );
    expect(r.insights).toHaveLength(1);
    expect(r.insights[0].type).toBe("theme");
    expect(r.insights[0].priority).toBe(3);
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
