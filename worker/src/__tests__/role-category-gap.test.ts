import { describe, expect, it } from "vitest";
import {
  CATEGORY_GAP_PRIORITY,
  CATEGORY_PROMPTS,
  MIN_PARTS_FOR_GAP,
  NEAR_ZERO,
  ROLE_CATEGORIES,
  categoryGapIntent,
  pickCategoryPrompt,
  underRepresentedCategory,
  type RoleCategory,
} from "../stages/roleCategoryGap.ts";
import { normalizePromptText } from "../stages/suggest-prompts.ts";

describe("underRepresentedCategory", () => {
  // The distribution that motivated the ticket.
  it("targets the category production has never once recorded", () => {
    expect(underRepresentedCategory({ MANAGER: 22, EXILE: 12, PROTECTOR: 1, FIREFIGHTER: 0 })).toBe("FIREFIGHTER");
  });

  it("treats a missing key as zero", () => {
    expect(underRepresentedCategory({ MANAGER: 22, EXILE: 12, PROTECTOR: 4 })).toBe("FIREFIGHTER");
  });

  // A single instance is as likely to be a misclassification as a real record — the
  // production PROTECTOR count of 1 is exactly that case.
  it("counts one as near-zero", () => {
    expect(underRepresentedCategory({ MANAGER: 22, EXILE: 12, PROTECTOR: 1, FIREFIGHTER: 5 })).toBe("PROTECTOR");
  });

  it("says nothing when every category is represented", () => {
    expect(underRepresentedCategory({ MANAGER: 5, EXILE: 4, PROTECTOR: 3, FIREFIGHTER: 2 })).toBeNull();
  });

  // The judgement the ticket is most explicit about: do not chase a flat distribution.
  it("does not target a category that is merely far below the others", () => {
    expect(underRepresentedCategory({ MANAGER: 40, EXILE: 30, PROTECTOR: 20, FIREFIGHTER: 2 })).toBeNull();
  });

  // With a handful of parts, an absence is a small sample rather than a gap. Asking then
  // would be the system inventing a hole in someone who has barely started.
  it("stays silent below the minimum part count, even at zero", () => {
    expect(underRepresentedCategory({ MANAGER: 3, EXILE: 1 })).toBeNull();
    expect(underRepresentedCategory({})).toBeNull();
  });

  it("engages exactly at the threshold", () => {
    const counts = { MANAGER: MIN_PARTS_FOR_GAP - 1, EXILE: 1 };
    expect(underRepresentedCategory(counts)).toBe("PROTECTOR");
  });

  // Two targeted prompts would turn the carousel into an interrogation about everything
  // the user has not said. The cap is enforced here so no consumer has to remember it.
  it("returns at most one category even when several are empty", () => {
    const result = underRepresentedCategory({ MANAGER: 8 });
    expect(ROLE_CATEGORIES).toContain(result as RoleCategory);
  });

  it("breaks ties in a stable order, so a regenerated set does not flap", () => {
    const counts = { MANAGER: 8 };
    expect(underRepresentedCategory(counts)).toBe(underRepresentedCategory(counts));
    expect(underRepresentedCategory(counts)).toBe("EXILE");
  });

  it("ignores categories outside the four, so UNKNOWN cannot be targeted", () => {
    const counts = { MANAGER: 4, EXILE: 4, PROTECTOR: 4, FIREFIGHTER: 4, UNKNOWN: 0 } as Record<string, number>;
    expect(underRepresentedCategory(counts as Partial<Record<RoleCategory, number>>)).toBeNull();
  });
});

describe("CATEGORY_PROMPTS", () => {
  it("covers every category", () => {
    for (const c of ROLE_CATEGORIES) expect(CATEGORY_PROMPTS[c].length).toBeGreaterThan(0);
  });

  // The absolute constraint: invite the behaviour, never name the category. Naming it
  // leads the witness, and the point is to find out whether the material is there.
  it("never names a role category or an IFS term", () => {
    const banned = [...ROLE_CATEGORIES.map((c) => c.toLowerCase()), "ifs", "internal family", "part of you", "your parts", "exile", "protector"];
    for (const c of ROLE_CATEGORIES) {
      for (const text of CATEGORY_PROMPTS[c]) {
        const lower = text.toLowerCase();
        for (const term of banned) expect(lower).not.toContain(term);
      }
    }
  });

  it("asks one short open question, never a statement or a stacked follow-up", () => {
    for (const c of ROLE_CATEGORIES) {
      for (const text of CATEGORY_PROMPTS[c]) {
        expect(text.endsWith("?")).toBe(true);
        expect(text.match(/\?/g)).toHaveLength(1);
        expect(text.split(/\s+/).length).toBeLessThanOrEqual(14);
      }
    }
  });

  it("has no duplicates within a category, which would waste a pool slot", () => {
    for (const c of ROLE_CATEGORIES) {
      expect(new Set(CATEGORY_PROMPTS[c]).size).toBe(CATEGORY_PROMPTS[c].length);
    }
  });

  // Load-bearing, not tidiness. buildCategoryGapPrompt reads a user's answered questions
  // WITHOUT filtering by category, so that a sentence they have already answered can never
  // return under a different heading. That is only equivalent to a per-category read while
  // no text appears in two pools — this is the assertion that keeps it so. Adding a
  // duplicate here would make the two readings diverge silently.
  it("has no text shared between categories", () => {
    const all = ROLE_CATEGORIES.flatMap((c) => [...CATEGORY_PROMPTS[c]]);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe("pickCategoryPrompt", () => {
  it("offers the first question when nothing has been asked", () => {
    expect(pickCategoryPrompt("FIREFIGHTER", [], normalizePromptText)).toBe(CATEGORY_PROMPTS.FIREFIGHTER[0]);
  });

  it("moves down the pool as questions are answered", () => {
    const asked = [CATEGORY_PROMPTS.FIREFIGHTER[0]];
    expect(pickCategoryPrompt("FIREFIGHTER", asked, normalizePromptText)).toBe(CATEGORY_PROMPTS.FIREFIGHTER[1]);
  });

  // Shares suggest-prompts' normaliser, so a repeat differing only in punctuation or case
  // is still a repeat — the same property that module documents for reworded LLM output.
  it("recognises a repeat that differs only in punctuation and case", () => {
    const asked = [CATEGORY_PROMPTS.FIREFIGHTER[0].toUpperCase().replace("?", "")];
    expect(pickCategoryPrompt("FIREFIGHTER", asked, normalizePromptText)).toBe(CATEGORY_PROMPTS.FIREFIGHTER[1]);
  });

  // Silence is the right answer. Someone who has declined every invitation to describe
  // reaching for something has answered; a seventh phrasing is not persistence.
  it("returns null once the pool is exhausted rather than repeating", () => {
    expect(pickCategoryPrompt("FIREFIGHTER", [...CATEGORY_PROMPTS.FIREFIGHTER], normalizePromptText)).toBeNull();
  });

  it("is unaffected by questions asked about a different category", () => {
    expect(pickCategoryPrompt("FIREFIGHTER", [...CATEGORY_PROMPTS.MANAGER], normalizePromptText)).toBe(
      CATEGORY_PROMPTS.FIREFIGHTER[0],
    );
  });
});

describe("categoryGapIntent", () => {
  it("records which category the recording was invited for", () => {
    expect(categoryGapIntent("FIREFIGHTER")).toEqual({ kind: "role_category_gap", roleCategory: "FIREFIGHTER" });
  });

  it("survives the jsonb round-trip the stage stores it through", () => {
    expect(JSON.parse(JSON.stringify(categoryGapIntent("PROTECTOR")))).toEqual(categoryGapIntent("PROTECTOR"));
  });
});

describe("CATEGORY_GAP_PRIORITY", () => {
  // The client orders `priority desc`, and suggest writes 3 while seed writes 2.
  it("outranks the routine prompts it has to lead", () => {
    expect(CATEGORY_GAP_PRIORITY).toBeGreaterThan(3);
  });
});

describe("NEAR_ZERO", () => {
  it("is one — zero and a single possibly-misclassified instance", () => {
    expect(NEAR_ZERO).toBe(1);
  });
});

describe("pickCategoryPrompt with a long history (GOO-373 review)", () => {
  // The regression Sentry caught. The stage's `asked` list is capped at MAX_ASKED = 40
  // because it is an LLM CONTEXT budget; reusing it as the repeat guard meant that past 40
  // answered prompts the earliest fell out of the window and a category question the user
  // had already answered came back as though it were new. The caller now reads its own
  // unbounded, payload-scoped history — this pins the property that fix has to preserve.
  it("never re-offers a question, however long the history", () => {
    const answered = [
      ...Array.from({ length: 200 }, (_, i) => `some unrelated question number ${i}?`),
      ...CATEGORY_PROMPTS.FIREFIGHTER.slice(0, 3),
    ];
    const picked = pickCategoryPrompt("FIREFIGHTER", answered, normalizePromptText);
    expect(picked).toBe(CATEGORY_PROMPTS.FIREFIGHTER[3]);
    expect(CATEGORY_PROMPTS.FIREFIGHTER.slice(0, 3)).not.toContain(picked);
  });

  it("goes silent rather than restarting the pool once every question is answered", () => {
    const answered = [
      ...Array.from({ length: 200 }, (_, i) => `unrelated ${i}?`),
      ...CATEGORY_PROMPTS.FIREFIGHTER,
    ];
    expect(pickCategoryPrompt("FIREFIGHTER", answered, normalizePromptText)).toBeNull();
  });
});
