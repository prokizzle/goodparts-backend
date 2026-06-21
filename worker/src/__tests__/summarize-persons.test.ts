import { describe, it, expect } from "vitest";
import { buildSummaryPrompt, parsePersonSummary } from "../stages/summarize-persons.ts";

describe("parsePersonSummary", () => {
  it("extracts the summary string", () => {
    expect(parsePersonSummary('{"summary":"They are a steady presence."}')).toBe(
      "They are a steady presence.",
    );
  });

  it("trims whitespace", () => {
    expect(parsePersonSummary('{"summary":"  padded  "}')).toBe("padded");
  });

  it("returns empty string when summary is missing", () => {
    expect(parsePersonSummary("{}")).toBe("");
  });

  it("coerces a non-string summary", () => {
    expect(parsePersonSummary('{"summary":42}')).toBe("42");
  });

  it("handles fenced JSON", () => {
    expect(parsePersonSummary('```json\n{"summary":"fenced"}\n```')).toBe("fenced");
  });
});

describe("buildSummaryPrompt", () => {
  it("renders persons, relationship, count, and numbered mentions with parts", () => {
    const prompt = buildSummaryPrompt({
      personName: "Mom",
      relationship: "mother",
      frequency: 3,
      mentions: [
        { context: "She called about dinner.", triggeredParts: ["The Pleaser", "The Critic"] },
        { context: "We argued.", triggeredParts: [] },
      ],
    });
    expect(prompt).toContain("PERSON: Mom");
    expect(prompt).toContain("RELATIONSHIP: mother");
    expect(prompt).toContain("MENTION COUNT: 3");
    expect(prompt).toContain('1. "She called about dinner." [parts: The Pleaser, The Critic]');
    expect(prompt).toContain('2. "We argued."');
    expect(prompt).not.toContain("2. \"We argued.\" [parts:");
  });

  it("falls back to 'unspecified' for a missing or blank relationship", () => {
    expect(
      buildSummaryPrompt({ personName: "X", relationship: null, frequency: 1, mentions: [] }),
    ).toContain("RELATIONSHIP: unspecified");
    expect(
      buildSummaryPrompt({ personName: "X", relationship: "   ", frequency: 1, mentions: [] }),
    ).toContain("RELATIONSHIP: unspecified");
  });
});
