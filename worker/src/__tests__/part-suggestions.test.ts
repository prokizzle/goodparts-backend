import { describe, expect, it } from "vitest";
import {
  EXTRACTOR_VERSION,
  SUGGESTION_LIMITS,
  SUGGEST_ONLY_SOURCE_KINDS,
  isSuggestOnlySource,
  type PartSuggestionDraft,
  type StoredSuggestion,
} from "../part-suggestions/types.ts";
import { cleanList, cleanText, normalizeDraft } from "../part-suggestions/normalize.ts";
import { parseSuggestions } from "../part-suggestions/parse.ts";
import { matchExistingPart, mergeDraft, unionCapped } from "../part-suggestions/merge.ts";
import { SUGGEST_PARTS_SYSTEM, buildSuggestUser } from "../part-suggestions/prompt.ts";
import { OWN_EXPERIENCE_GUIDE, ROLE_CATEGORY_GUIDE } from "../stages/ifs-guides.ts";

/**
 * The pure part-suggestion module (GOO-785). No database, no model: what a model answer becomes,
 * and how one entry's candidates merge into the batch's. Synthetic fixtures only.
 */

function draft(over: Partial<PartSuggestionDraft> = {}): PartSuggestionDraft {
  return {
    name: "The Critic",
    canonicalName: "the_critic",
    roleCategory: "MANAGER",
    description: "keeps you working",
    triggers: ["deadlines"],
    beliefs: ["rest is lazy"],
    quote: "would not let me rest",
    confidence: 0.8,
    ...over,
  };
}

describe("suggest-only sources", () => {
  it("only journal_export is suggest-only today", () => {
    expect(SUGGEST_ONLY_SOURCE_KINDS).toEqual(["journal_export"]);
    expect(isSuggestOnlySource("journal_export")).toBe(true);
  });

  it("the generic seed classes, a take and a missing kind keep auto-creating parts", () => {
    for (const kind of ["chatgpt", "text", "file", "therapy_session", "", null, undefined]) {
      expect(isSuggestOnlySource(kind), String(kind)).toBe(false);
    }
  });

  it("carries a non-empty extractor version that fits the run's check", () => {
    expect(EXTRACTOR_VERSION.length).toBeGreaterThan(0);
    expect(EXTRACTOR_VERSION.length).toBeLessThanOrEqual(40);
  });

  it("the limits are the owner's: 0.6 and 5 per entry", () => {
    expect(SUGGESTION_LIMITS.minConfidence).toBe(0.6);
    expect(SUGGESTION_LIMITS.maxPerEntry).toBe(5);
  });
});

describe("cleanText", () => {
  it("collapses whitespace and trims", () => {
    expect(cleanText("  a \n\t b  ", 10)).toBe("a b");
  });

  it("is null for a non-string or a blank", () => {
    expect(cleanText(42, 10)).toBeNull();
    expect(cleanText(["a"], 10)).toBeNull();
    expect(cleanText("   ", 10)).toBeNull();
    expect(cleanText(undefined, 10)).toBeNull();
  });

  it("caps the length and trims what the cut leaves", () => {
    expect(cleanText("abcdef", 3)).toBe("abc");
    expect(cleanText("ab cdef", 3)).toBe("ab");
  });
});

describe("cleanList", () => {
  it("keeps strings only, cleaned, in order, first spelling of a repeat", () => {
    expect(cleanList(["deadlines", 3, " Deadlines ", null, "praise", ""], 8, 200)).toEqual(["deadlines", "praise"]);
  });

  it("is empty for anything but an array", () => {
    expect(cleanList("deadlines", 8, 200)).toEqual([]);
    expect(cleanList({ 0: "a" }, 8, 200)).toEqual([]);
    expect(cleanList(undefined, 8, 200)).toEqual([]);
  });

  it("caps items and characters", () => {
    expect(cleanList(["a", "b", "c"], 2, 200)).toEqual(["a", "b"]);
    expect(cleanList(["abcdef"], 2, 3)).toEqual(["abc"]);
  });
});

describe("normalizeDraft", () => {
  it("normalises every field", () => {
    expect(
      normalizeDraft({
        name: "  The Critic (MANAGER) ",
        roleCategory: "manager",
        description: " keeps  you working ",
        triggers: ["deadlines", "deadlines"],
        beliefs: ["rest is lazy"],
        quote: " would not let me rest ",
        confidence: 0.8,
      }),
    ).toEqual(draft());
  });

  it("drops an item that is not an object", () => {
    expect(normalizeDraft(null)).toBeNull();
    expect(normalizeDraft("The Critic")).toBeNull();
    expect(normalizeDraft(["The Critic"])).toBeNull();
  });

  it("drops a nameless or non-canonical name", () => {
    expect(normalizeDraft({ name: "" , confidence: 1 })).toBeNull();
    expect(normalizeDraft({ name: "!!!", confidence: 1 })).toBeNull();
    expect(normalizeDraft({ name: "(EXILE)", confidence: 1 })).toBeNull();
    expect(normalizeDraft({ confidence: 1 })).toBeNull();
  });

  it("never suggests Self: Self is not a part", () => {
    expect(normalizeDraft({ name: "Self", confidence: 1 })).toBeNull();
    expect(normalizeDraft({ name: " self (SELF)", confidence: 1 })).toBeNull();
  });

  it("an unknown role becomes UNKNOWN, missing fields become null or empty, bad confidence 0", () => {
    expect(normalizeDraft({ name: "Worrier", roleCategory: "wizard", confidence: "high" })).toEqual({
      name: "Worrier",
      canonicalName: "worrier",
      roleCategory: "UNKNOWN",
      description: null,
      triggers: [],
      beliefs: [],
      quote: null,
      confidence: 0,
    });
  });

  it("clamps confidence and caps the name before canonicalising it", () => {
    const long = "A".repeat(80);
    const out = normalizeDraft({ name: long, confidence: 3 });
    expect(out?.name).toHaveLength(SUGGESTION_LIMITS.maxNameChars);
    expect(out?.canonicalName).toBe("a".repeat(SUGGESTION_LIMITS.maxNameChars));
    expect(out?.confidence).toBe(1);
  });
});

describe("parseSuggestions", () => {
  const good = JSON.stringify({
    suggestions: [
      { name: "The Critic", roleCategory: "MANAGER", description: "keeps you working", triggers: ["deadlines"],
        beliefs: ["rest is lazy"], quote: "would not let me rest", confidence: 0.8 },
    ],
  });

  it("reads a bare JSON answer", () => {
    expect(parseSuggestions(good)).toEqual({ kind: "ok", drafts: [draft()] });
  });

  it("reads a fenced answer with prose around it", () => {
    expect(parseSuggestions("Here you go:\n```json\n" + good + "\n```")).toEqual({ kind: "ok", drafts: [draft()] });
  });

  it("no JSON at all is unparseable", () => {
    expect(parseSuggestions("I could not find any parts.")).toEqual({ kind: "unparseable", reason: "no_json" });
  });

  it("truncated JSON is unparseable", () => {
    expect(parseSuggestions('{"suggestions": [{"name": "The Cri')).toEqual({ kind: "unparseable", reason: "no_json" });
  });

  it("a JSON value that is not an object is unparseable", () => {
    expect(parseSuggestions("[1, 2]")).toEqual({ kind: "unparseable", reason: "not_object" });
    expect(parseSuggestions("null")).toEqual({ kind: "unparseable", reason: "not_object" });
  });

  it("an object without a suggestions array is unparseable", () => {
    expect(parseSuggestions('{"parts": []}')).toEqual({ kind: "unparseable", reason: "no_suggestions_array" });
    expect(parseSuggestions('{"suggestions": "none"}')).toEqual({ kind: "unparseable", reason: "no_suggestions_array" });
  });

  it("a readable answer with no suggestion is empty, not unparseable", () => {
    expect(parseSuggestions('{"suggestions": []}')).toEqual({ kind: "empty" });
  });

  it("a readable answer whose every suggestion is dropped is empty", () => {
    expect(
      parseSuggestions(JSON.stringify({ suggestions: [{ name: "Self", confidence: 1 }, { name: "Maybe", confidence: 0.59 }] })),
    ).toEqual({ kind: "empty" });
  });

  it("keeps confidence at the threshold and drops below it", () => {
    const out = parseSuggestions(
      JSON.stringify({ suggestions: [{ name: "Edge", confidence: 0.6 }, { name: "Under", confidence: 0.5999 }] }),
    );
    expect(out.kind === "ok" && out.drafts.map((d) => d.name)).toEqual(["Edge"]);
  });

  it("merges a repeated name within one answer, keeping the most confident", () => {
    const out = parseSuggestions(
      JSON.stringify({
        suggestions: [
          { name: "The Critic", confidence: 0.7, triggers: ["deadlines"] },
          { name: "the critic!", confidence: 0.9, triggers: ["praise"] },
        ],
      }),
    );
    expect(out.kind).toBe("ok");
    if (out.kind !== "ok") return;
    expect(out.drafts).toHaveLength(1);
    expect(out.drafts[0]?.confidence).toBe(0.9);
    expect(out.drafts[0]?.name).toBe("the critic!");
  });

  it("a less confident repeat keeps the first draft's fields and adds its lists", () => {
    const out = parseSuggestions(
      JSON.stringify({
        suggestions: [
          { name: "The Critic", confidence: 0.9, beliefs: ["rest is lazy"] },
          { name: "THE CRITIC", confidence: 0.7, beliefs: ["slow is failing"] },
        ],
      }),
    );
    expect(out.kind === "ok" && out.drafts).toEqual([
      expect.objectContaining({ name: "The Critic", confidence: 0.9, beliefs: ["rest is lazy", "slow is failing"] }),
    ]);
  });

  it("keeps at most five per entry, most confident first", () => {
    const suggestions = [0.61, 0.9, 0.7, 0.8, 0.65, 0.95, 0.62].map((confidence, i) => ({ name: `Part ${i}`, confidence }));
    const out = parseSuggestions(JSON.stringify({ suggestions }));
    expect(out.kind === "ok" && out.drafts.map((d) => d.confidence)).toEqual([0.95, 0.9, 0.8, 0.7, 0.65]);
  });

  it("skips a malformed item without losing the rest", () => {
    const out = parseSuggestions(JSON.stringify({ suggestions: [42, "x", null, { name: "Worrier", confidence: 0.7 }] }));
    expect(out.kind === "ok" && out.drafts.map((d) => d.name)).toEqual(["Worrier"]);
  });
});

describe("unionCapped", () => {
  it("keeps the first spelling, drops case-insensitive repeats and blanks, in order, capped", () => {
    expect(unionCapped(["a", "B", ""], ["b", " c ", "A", "d"], 3)).toEqual(["a", "B", "c"]);
  });

  it("never mutates its inputs", () => {
    const base = ["a"];
    const add = ["b"];
    unionCapped(base, add, 5);
    expect(base).toEqual(["a"]);
    expect(add).toEqual(["b"]);
  });
});

describe("matchExistingPart", () => {
  const parts = [
    { id: "p-alias", canonicalName: "the_planner", aliases: ["The Critic"] },
    { id: "p-critic", canonicalName: "the_critic", aliases: [] },
    { id: "p-org", canonicalName: "planner_part", aliases: ["The Organizer"] },
  ];

  it("a canonical name wins over an alias", () => {
    expect(matchExistingPart("the_critic", parts)).toBe("p-critic");
  });

  it("an alias matches when no canonical name does", () => {
    expect(matchExistingPart("the_organizer", parts)).toBe("p-org");
  });

  it("no match is null", () => {
    expect(matchExistingPart("the_dreamer", parts)).toBeNull();
    expect(matchExistingPart("the_dreamer", [])).toBeNull();
  });
});

describe("mergeDraft", () => {
  it("a first sighting becomes a suggestion with this entry as its evidence", () => {
    expect(mergeDraft(null, draft(), "e1", "p1")).toEqual({
      name: "The Critic",
      canonicalName: "the_critic",
      roleCategory: "MANAGER",
      description: "keeps you working",
      triggers: ["deadlines"],
      beliefs: ["rest is lazy"],
      evidence: [{ entryId: "e1", quote: "would not let me rest" }],
      confidence: 0.8,
      existingPartId: "p1",
    });
  });

  it("a later entry unions the lists, appends evidence, and keeps the highest confidence", () => {
    const first = mergeDraft(null, draft({ roleCategory: "UNKNOWN", description: null }), "e1", null);
    const merged = mergeDraft(
      first,
      draft({ triggers: ["Deadlines", "praise"], beliefs: ["rest is lazy", "slow is failing"], confidence: 0.7, quote: null }),
      "e2",
      "p9",
    );
    expect(merged).toEqual({
      ...first,
      roleCategory: "MANAGER",
      description: "keeps you working",
      triggers: ["deadlines", "praise"],
      beliefs: ["rest is lazy", "slow is failing"],
      evidence: [
        { entryId: "e1", quote: "would not let me rest" },
        { entryId: "e2", quote: null },
      ],
      confidence: 0.8,
      existingPartId: "p9",
    });
  });

  it("keeps the first name, role and description it saw", () => {
    const first = mergeDraft(null, draft(), "e1", "p1");
    const merged = mergeDraft(first, draft({ name: "the critic", roleCategory: "EXILE", description: "other" }), "e2", "p2");
    expect(merged.name).toBe("The Critic");
    expect(merged.roleCategory).toBe("MANAGER");
    expect(merged.description).toBe("keeps you working");
    expect(merged.existingPartId).toBe("p1");
    expect(merged.confidence).toBe(0.8);
  });

  it("a redelivery of the same entry does not duplicate its evidence", () => {
    const first = mergeDraft(null, draft(), "e1", null);
    expect(mergeDraft(first, draft(), "e1", null).evidence).toEqual(first.evidence);
  });

  it("caps evidence and the lists", () => {
    let s: StoredSuggestion | null = null;
    for (let i = 0; i < SUGGESTION_LIMITS.maxEvidence + 3; i += 1) {
      s = mergeDraft(s, draft({ triggers: [`t${i}`] }), `e${i}`, null);
    }
    expect(s?.evidence).toHaveLength(SUGGESTION_LIMITS.maxEvidence);
    expect(s?.triggers).toHaveLength(SUGGESTION_LIMITS.maxListItems);
  });

  it("never mutates the suggestion it was given", () => {
    const first = mergeDraft(null, draft(), "e1", null);
    const snapshot = structuredClone(first);
    mergeDraft(first, draft({ triggers: ["praise"] }), "e2", null);
    expect(first).toEqual(snapshot);
  });
});

describe("the suggestion prompt", () => {
  it("is its own prompt, built from the shared guides, and asks for the suggestion shape", () => {
    expect(SUGGEST_PARTS_SYSTEM).toContain(ROLE_CATEGORY_GUIDE);
    expect(SUGGEST_PARTS_SYSTEM).toContain(OWN_EXPERIENCE_GUIDE);
    for (const key of ['"suggestions"', '"triggers"', '"beliefs"', '"confidence"', '"quote"']) {
      expect(SUGGEST_PARTS_SYSTEM).toContain(key);
    }
    expect(SUGGEST_PARTS_SYSTEM).toMatch(/never suggest Self/i);
  });

  it("frames the entry, with the user's existing parts when there are any", () => {
    expect(buildSuggestUser("an entry", [])).toBe("JOURNAL ENTRY:\nan entry");
    expect(buildSuggestUser("an entry", ["The Critic", "The Dreamer"])).toBe(
      "EXISTING PARTS (reuse an exact name only when this entry clearly means that part; a part the user names differently is a new part):\n- The Critic\n- The Dreamer\n\nJOURNAL ENTRY:\nan entry",
    );
  });
});
