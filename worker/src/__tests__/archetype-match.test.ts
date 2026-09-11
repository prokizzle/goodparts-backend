import { describe, expect, it } from "vitest";

import {
  ARCHETYPE_SIMILARITY_FLOOR,
  formatArchetypeHint,
  passesFloor,
} from "../archetype-match.ts";

describe("passesFloor", () => {
  it("admits the similarities that were genuine matches when measured", () => {
    // Inner Critic→Inner Critic, People-Pleaser→People Pleaser, Caretaker→Caretaker,
    // Gatekeeper→Guarded Part, Caretaker→Caretaker. Every one a real correspondence.
    for (const s of [0.677, 0.645, 0.64, 0.563, 0.561]) {
      expect(passesFloor(s)).toBe(true);
    }
  });

  it("rejects the band where Caretaker was a generic attractor", () => {
    // Everything from 0.514 down matched "Caretaker" for anything vaguely tending or
    // watchful. A nearest neighbour ALWAYS exists; without the floor each of these would
    // be described to the model as a resemblance.
    for (const s of [0.514, 0.504, 0.496, 0.479, 0.464, 0.412, 0.242]) {
      expect(passesFloor(s)).toBe(false);
    }
  });

  it("admits exactly at the floor", () => {
    expect(passesFloor(ARCHETYPE_SIMILARITY_FLOOR)).toBe(true);
    expect(passesFloor(ARCHETYPE_SIMILARITY_FLOOR - 0.001)).toBe(false);
  });

  it("rejects a nonsense similarity rather than treating it as a match", () => {
    // Cosine is bounded to [-1, 1], so Infinity is not a very good match — it is a
    // broken read. It has to fail the floor, not sail over it, which is why the check is
    // Number.isFinite rather than a bare `>=`.
    expect(passesFloor(Number.NaN)).toBe(false);
    expect(passesFloor(Number.POSITIVE_INFINITY)).toBe(false);
    expect(passesFloor(-1)).toBe(false);
  });

  it("sits between the measured noise ceiling and the measured match floor", () => {
    // The property that survives re-tuning: whatever the number is, it must separate the
    // two populations the measurement found.
    expect(ARCHETYPE_SIMILARITY_FLOOR).toBeGreaterThan(0.514);
    expect(ARCHETYPE_SIMILARITY_FLOOR).toBeLessThanOrEqual(0.561);
  });
});

describe("formatArchetypeHint", () => {
  it("phrases the match as a resemblance, not an instruction", () => {
    // The prompt is separately told never to reuse the archetype's name. Phrasing it as
    // "resembles" rather than "is" or "should be called" is the other half of that.
    const hint = formatArchetypeHint({ name: "Inner Critic", roleCategory: "MANAGER", similarity: 0.68 });
    expect(hint).toBe('resembles the archetype "Inner Critic" (MANAGER)');
    expect(hint).not.toMatch(/rename|call it|should be/i);
  });

  it("carries the category, which is what the resemblance is evidence about", () => {
    expect(formatArchetypeHint({ name: "Escape Artist", roleCategory: "FIREFIGHTER", similarity: 0.6 }))
      .toContain("FIREFIGHTER");
  });

  it("does not leak the similarity number into the prompt", () => {
    // A score would invite the model to reason about the threshold rather than the part.
    expect(formatArchetypeHint({ name: "Worrier", roleCategory: "MANAGER", similarity: 0.6123 }))
      .not.toContain("0.6");
  });
});
