import { describe, expect, it } from "vitest";

import {
  buildReclassifyPrompt,
  CATEGORIES,
  decideReclassification,
  MIN_CONFIDENCE,
  parseVerdict,
  type Verdict,
} from "../reclassify-parts.ts";
import { ROLE_CATEGORY_GUIDE } from "../stages/analyze.ts";

const verdict = (over: Partial<Verdict> = {}): Verdict => ({
  category: "MANAGER",
  confidence: 0.9,
  reason: "runs ahead of the feeling",
  ...over,
});

describe("buildReclassifyPrompt", () => {
  it("never mentions the stored category — the whole point of the pass", () => {
    // Feeding the stored label back is the propagation this exists to break. If it
    // appeared here the model would read it, agree, and the pass would launder 32 wrong
    // answers into 32 freshly-confirmed wrong answers.
    const prompt = buildReclassifyPrompt({
      name: "The People-Pleaser",
      description: "Smooths things over before anyone is upset.",
      summary: "Steps in early to keep the peace.",
      quotes: ["I said yes before I even thought about it."],
    });
    for (const category of [...CATEGORIES, "UNKNOWN"]) {
      expect(prompt).not.toContain(category);
    }
    expect(prompt).not.toMatch(/role[_ ]?category/i);
  });

  it("carries the evidence the classification is supposed to rest on", () => {
    const prompt = buildReclassifyPrompt({
      name: "The Raw Wound",
      description: "Carries old hurt.",
      summary: "Holds grief from childhood.",
      quotes: ["it still aches when I think about it"],
    });
    expect(prompt).toContain("The Raw Wound");
    expect(prompt).toContain("Carries old hurt.");
    expect(prompt).toContain("Holds grief from childhood.");
    expect(prompt).toContain("it still aches when I think about it");
  });

  it("survives a part with no quotes rather than emitting an empty section", () => {
    // 5 of the 32 production parts have no quoted appearance.
    const prompt = buildReclassifyPrompt({ name: "X", description: "d", summary: null, quotes: [] });
    expect(prompt).toContain("(no quoted appearances)");
  });

  it("drops blank quotes instead of numbering them", () => {
    const prompt = buildReclassifyPrompt({ name: "X", description: null, summary: null, quotes: ["  ", "real"] });
    expect(prompt).toContain('1. "real"');
    expect(prompt).not.toContain('2.');
  });

  it("caps the evidence so one very frequent part cannot blow the context", () => {
    const quotes = Array.from({ length: 40 }, (_, i) => `quote ${i}`);
    const prompt = buildReclassifyPrompt({ name: "X", description: null, summary: null, quotes });
    expect(prompt).toContain('12. "quote 11"');
    expect(prompt).not.toContain('13. "quote 12"');
  });

  it("omits absent fields rather than printing empty labels", () => {
    const prompt = buildReclassifyPrompt({ name: "X", description: null, summary: null, quotes: [] });
    expect(prompt).not.toContain("PROFILE:");
    expect(prompt).not.toContain("LATEST NOTE:");
  });
});

describe("the system prompt reuses the shipped definitions", () => {
  it("shares ROLE_CATEGORY_GUIDE with analyze.ts rather than restating it", () => {
    // Two copies would drift, and this pass would then classify by different rules than
    // the pipeline it is correcting toward.
    expect(ROLE_CATEGORY_GUIDE).toContain("PROACTIVELY");
    expect(ROLE_CATEGORY_GUIDE).toContain("REACTIVELY");
    expect(ROLE_CATEGORY_GUIDE).toContain("CARRYING");
  });
});

describe("parseVerdict", () => {
  it("reads a well-formed answer", () => {
    const v = parseVerdict('{"roleCategory":"EXILE","confidence":0.82,"reason":"carries the hurt"}');
    expect(v).toEqual({ category: "EXILE", confidence: 0.82, reason: "carries the hurt" });
  });

  it("rejects UNKNOWN as an answer, though the column can store it", () => {
    // The Flawed One sits at UNKNOWN today; the pass must move it to a real category or
    // leave it, never re-affirm UNKNOWN.
    expect(parseVerdict('{"roleCategory":"UNKNOWN","confidence":0.9}').category).toBeNull();
  });

  it("rejects a category outside the four", () => {
    expect(parseVerdict('{"roleCategory":"MANAGERIAL","confidence":0.9}').category).toBeNull();
    expect(parseVerdict('{"roleCategory":"manager","confidence":0.9}').category).toBeNull();
  });

  it("treats an unparseable confidence as none, not as certainty", () => {
    // Defaulting high here would let a malformed response overwrite real data.
    expect(parseVerdict('{"roleCategory":"EXILE"}').confidence).toBe(0);
    expect(parseVerdict('{"roleCategory":"EXILE","confidence":"very"}').confidence).toBe(0);
  });

  it("clamps confidence into range", () => {
    expect(parseVerdict('{"roleCategory":"EXILE","confidence":5}').confidence).toBe(1);
    expect(parseVerdict('{"roleCategory":"EXILE","confidence":-2}').confidence).toBe(0);
  });

  it("does not throw on junk", () => {
    for (const junk of ["", "not json", "[]", "null", "{"]) {
      expect(parseVerdict(junk)).toEqual({ category: null, confidence: 0, reason: "" });
    }
  });

  it("bounds the reason so a runaway response cannot bloat the result payload", () => {
    const v = parseVerdict(JSON.stringify({ roleCategory: "EXILE", confidence: 0.9, reason: "x".repeat(1000) }));
    expect(v.reason.length).toBe(300);
  });
});

describe("decideReclassification", () => {
  it("changes when the model is confident and disagrees", () => {
    const d = decideReclassification("PROTECTOR", verdict({ category: "MANAGER", confidence: 0.9 }));
    expect(d).toMatchObject({ change: true, to: "MANAGER" });
  });

  it("leaves a category alone when the model merely agrees", () => {
    // No write, so `updated_at` is not churned for 30-odd rows that were already right.
    expect(decideReclassification("MANAGER", verdict({ category: "MANAGER" })).change).toBe(false);
  });

  it("leaves it alone below the confidence bar", () => {
    // A wrong correction is worse than the wrong label already there, because it looks
    // freshly considered.
    const d = decideReclassification("PROTECTOR", verdict({ category: "MANAGER", confidence: MIN_CONFIDENCE - 0.01 }));
    expect(d.change).toBe(false);
    expect(d.why).toContain("low confidence");
  });

  it("changes exactly at the bar", () => {
    expect(decideReclassification("PROTECTOR", verdict({ confidence: MIN_CONFIDENCE })).change).toBe(true);
  });

  it("leaves it alone on an unparseable verdict", () => {
    expect(decideReclassification("PROTECTOR", verdict({ category: null, confidence: 1 })).change).toBe(false);
  });

  it("can move a part off UNKNOWN", () => {
    // The one production part sitting at UNKNOWN is the case this must be able to fix.
    expect(decideReclassification("UNKNOWN", verdict({ category: "EXILE", confidence: 0.95 })))
      .toMatchObject({ change: true, to: "EXILE" });
  });

  it("keeps a bar high enough to be a real filter", () => {
    expect(MIN_CONFIDENCE).toBeGreaterThanOrEqual(0.7);
    expect(MIN_CONFIDENCE).toBeLessThan(1);
  });

  it("carries a reason forward, falling back rather than emitting an empty one", () => {
    expect(decideReclassification("PROTECTOR", verdict({ reason: "" })).why).toBe("reclassified");
    expect(decideReclassification("PROTECTOR", verdict({ reason: "acts first" })).why).toBe("acts first");
  });
});
