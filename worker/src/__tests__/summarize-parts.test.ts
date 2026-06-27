import { describe, it, expect } from "vitest";
import { buildPartSummaryPrompt, parsePartSummary } from "../stages/summarize-parts.ts";

describe("buildPartSummaryPrompt", () => {
  it("includes role, count, latest note, and numbered appearances with sentiment", () => {
    const u = buildPartSummaryPrompt({
      partName: "The Critic",
      roleCategory: "MANAGER",
      frequency: 3,
      description: "harsh inner voice",
      appearances: [
        { quote: "you're not enough", sentiment: -0.8 },
        { quote: "do more", sentiment: null },
      ],
    });
    expect(u).toContain("PART: The Critic");
    expect(u).toContain("ROLE: MANAGER");
    expect(u).toContain("TIMES SEEN: 3");
    expect(u).toContain("LATEST NOTE: harsh inner voice");
    expect(u).toContain('1. "you\'re not enough" [sentiment: -0.8]');
    expect(u).toContain('2. "do more"');
    expect(u).not.toContain('2. "do more" [sentiment');
  });

  it("omits the latest-note line when there's no description and notes no quotes", () => {
    const u = buildPartSummaryPrompt({
      partName: "X",
      roleCategory: "EXILE",
      frequency: 1,
      description: null,
      appearances: [],
    });
    expect(u).not.toContain("LATEST NOTE");
    expect(u).toContain("(no quoted appearances)");
  });
});

describe("parsePartSummary", () => {
  it("extracts + trims the summary", () => {
    expect(parsePartSummary('{"summary":" A cumulative profile. "}')).toBe("A cumulative profile.");
  });
  it("returns empty string when missing", () => {
    expect(parsePartSummary("{}")).toBe("");
  });
  it("returns empty string on malformed JSON instead of throwing", () => {
    expect(parsePartSummary("not json")).toBe("");
  });
});
