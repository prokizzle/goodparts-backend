import { describe, it, expect } from "vitest";
import { parseAnalysis } from "../stages/analyze.ts";
import { canonicalize, stripRoleSuffix } from "../util.ts";
import { coerceRole } from "../stages/types.ts";

describe("parseAnalysis", () => {
  it("parses a full payload", () => {
    const r = parseAnalysis(
      '{"mood":{"primary":"anxious","score":4},"themes":["work","family"],"summary":"S","parts":[{"name":"The Manager","roleCategory":"MANAGER","quote":"q","sentiment":-0.2}]}',
    );
    expect(r.mood).toEqual({ primary: "anxious", score: 4 });
    expect(r.themes).toEqual(["work", "family"]);
    expect(r.summary).toBe("S");
    expect(r.parts).toHaveLength(1);
    expect(r.parts[0]?.roleCategory).toBe("MANAGER");
    expect(r.parts[0]?.sentiment).toBe(-0.2);
  });

  it("coerces an invalid role to UNKNOWN and filters empty names", () => {
    const r = parseAnalysis(
      '{"parts":[{"name":"X","roleCategory":"weird"},{"name":"","roleCategory":"EXILE"}]}',
    );
    expect(r.parts).toHaveLength(1);
    expect(r.parts[0]?.name).toBe("X");
    expect(r.parts[0]?.roleCategory).toBe("UNKNOWN");
  });

  it("defaults missing fields", () => {
    const r = parseAnalysis("{}");
    expect(r.mood.primary).toBe("unknown");
    expect(r.mood.score).toBe(5);
    expect(r.summary).toBe("");
    expect(r.themes).toEqual([]);
    expect(r.parts).toEqual([]);
  });
});

describe("canonicalize / stripRoleSuffix", () => {
  it("strips a role suffix", () => {
    expect(stripRoleSuffix("The Manager (MANAGER)")).toBe("The Manager");
  });
  it("canonicalizes a name", () => {
    expect(canonicalize("The Manager")).toBe("the_manager");
  });
  it("returns empty for non-canonicalizable names", () => {
    expect(canonicalize("(EXILE)")).toBe("");
    expect(canonicalize("!!!")).toBe("");
  });
});

describe("coerceRole", () => {
  it("accepts valid roles case-insensitively", () => {
    expect(coerceRole("protector")).toBe("PROTECTOR");
    expect(coerceRole("EXILE")).toBe("EXILE");
  });
  it("falls back to UNKNOWN", () => {
    expect(coerceRole("nonsense")).toBe("UNKNOWN");
    expect(coerceRole(undefined)).toBe("UNKNOWN");
  });
});
