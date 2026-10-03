import { describe, expect, it } from "vitest";
import { isCrisisAdjacentPart, mayBeMergeSuggested, rolesMayMerge } from "../stages/part-merge-eligibility.ts";
import { selectCandidatePairs, type DupPart } from "../stages/detect-duplicates.ts";

/**
 * GOO-940: the part duplicate stage never suggests merging two parts with different IFS roles, nor
 * any part tied to self-harm or suicide. Production asked whether a guilt-carrying
 * PROTECTOR part and a self-harm FIREFIGHTER part were one part, at confidence 0.8, although the
 * prompt already said different roles are not duplicates. Synthetic names only.
 */
const part = (id: string, name: string, role: string, description: string | null = null): DupPart =>
  ({ id, name, canonical_name: name.toLowerCase(), role_category: role, description, frequency: 1 }) as DupPart;

describe("rolesMayMerge", () => {
  it("allows the same known role", () => {
    for (const role of ["MANAGER", "FIREFIGHTER", "EXILE", "PROTECTOR"]) expect(rolesMayMerge(role, role)).toBe(true);
  });

  it("refuses two different known roles, in either order, PROTECTOR included", () => {
    expect(rolesMayMerge("PROTECTOR", "FIREFIGHTER")).toBe(false);
    expect(rolesMayMerge("FIREFIGHTER", "PROTECTOR")).toBe(false);
    expect(rolesMayMerge("MANAGER", "EXILE")).toBe(false);
    expect(rolesMayMerge("MANAGER", "FIREFIGHTER")).toBe(false);
  });

  it("lets UNKNOWN pair with anything, since an unclassified part has no role to contradict", () => {
    expect(rolesMayMerge("UNKNOWN", "FIREFIGHTER")).toBe(true);
    expect(rolesMayMerge("EXILE", "UNKNOWN")).toBe(true);
  });

  it("never pairs SELF, which is not a part (decision 017)", () => {
    expect(rolesMayMerge("SELF", "SELF")).toBe(false);
    expect(rolesMayMerge("SELF", "UNKNOWN")).toBe(false);
  });
});

describe("isCrisisAdjacentPart", () => {
  it("flags a part whose name or description is about self-harm or suicide", () => {
    expect(isCrisisAdjacentPart(part("a", "The Self-Injury Urge", "FIREFIGHTER"))).toBe(true);
    expect(isCrisisAdjacentPart(part("a", "The Cutter", "FIREFIGHTER", "Reaches for a blade when the pain gets loud."))).toBe(true);
    expect(isCrisisAdjacentPart(part("a", "Dark Voice", "EXILE", "Has suicidal thoughts late at night."))).toBe(true);
    expect(isCrisisAdjacentPart(part("a", "The Edge", "FIREFIGHTER", "Thinks about overdosing when everything piles up."))).toBe(true);
    expect(isCrisisAdjacentPart(part("a", "Punisher", "FIREFIGHTER", "Urges me to hurt myself after a mistake."))).toBe(true);
    expect(isCrisisAdjacentPart(part("a", "Quiet One", "EXILE", "Does not want to be here anymore."))).toBe(true);
  });

  it("catches third-person and contracted phrasings the first-person lexicon misses", () => {
    const flagged = (description: string) => isCrisisAdjacentPart(part("a", "Quiet One", "EXILE", description));
    for (const d of [
      "She doesn't want to live.", "Doesn't want to exist.", "Doesn't want to be here anymore.",
      "Didn't want to wake up.", "Wants to kill herself.", "Urge to kill themselves.", "Cuts herself.",
      "Cuts her arms when it gets loud.", "Burns himself.", "Wants to end her life.", "Wishes she were dead.",
      "Wants to end it.", "Hurting her body.", "Thinks about jumping off a bridge.",
    ]) {
      expect(flagged(d), d).toBe(true);
    }
  });

  it("reads the summary, former names, beliefs and triggers too", () => {
    const base = part("a", "The Escape Hatch", "FIREFIGHTER", "Shows up when overwhelmed.");
    expect(isCrisisAdjacentPart(base)).toBe(false);
    expect(isCrisisAdjacentPart({ ...base, summary: "Urges her to end her life on the worst nights." })).toBe(true);
    expect(isCrisisAdjacentPart({ ...base, beliefs: ["Things would be easier if she were not here", "No reason to live"] })).toBe(true);
    expect(isCrisisAdjacentPart({ ...base, triggers: ["thoughts of self-harm"] })).toBe(true);
    expect(isCrisisAdjacentPart({ ...base, name_aliases: ["The Cutter"] })).toBe(true);
  });

  it("does not flag ordinary parts", () => {
    expect(isCrisisAdjacentPart(part("a", "The Remorse Keeper", "PROTECTOR", "Keeps me from upsetting anyone."))).toBe(false);
    expect(isCrisisAdjacentPart(part("a", "Snack Monster", "FIREFIGHTER", "Eats sweets after a bad day."))).toBe(false);
    expect(isCrisisAdjacentPart(part("a", "Night Worrier", "MANAGER", null))).toBe(false);
    // An inner critic that punishes itself is an ordinary part, not a crisis-adjacent one.
    expect(isCrisisAdjacentPart(part("a", "Taskmaster", "MANAGER", "Punishes herself for every small mistake."))).toBe(false);
    // The shared lexicon's benign idioms stay benign here too.
    expect(isCrisisAdjacentPart(part("a", "The Joker", "FIREFIGHTER", "Killing myself laughing is how it changes the subject."))).toBe(false);
  });
});

describe("mayBeMergeSuggested", () => {
  it("refuses the production case on both grounds", () => {
    const guilty = part("a", "The Remorse Keeper", "PROTECTOR", "Carries guilt and wants a way out.");
    const impulse = part("b", "The Self-Injury Urge", "FIREFIGHTER", "Pushes for a drastic escape.");
    expect(mayBeMergeSuggested(guilty, impulse)).toBe(false);
  });

  it("refuses a same-role pair when either part is crisis-adjacent", () => {
    const cutter = part("a", "The Cutter", "FIREFIGHTER", "Wants to cut when overwhelmed.");
    const impulse = part("b", "The Self-Injury Urge", "FIREFIGHTER");
    expect(mayBeMergeSuggested(cutter, impulse)).toBe(false);
  });

  it("allows an ordinary same-role pair", () => {
    expect(mayBeMergeSuggested(part("a", "Night Worrier", "MANAGER"), part("b", "Anxiety Part", "MANAGER"))).toBe(true);
  });
});

describe("selectCandidatePairs applies the rule before the model call", () => {
  it("drops cross-role and crisis-adjacent pairs and keeps eligible ones", () => {
    const same = [1, 0];
    const parts = [
      part("w", "Night Worrier", "MANAGER"),
      part("x", "The Worry Part", "MANAGER"),
      part("g", "The Remorse Keeper", "PROTECTOR"),
      part("s", "The Self-Injury Urge", "FIREFIGHTER"),
      part("c", "The Cutter", "FIREFIGHTER", "Wants to cut."),
    ];
    const pairs = selectCandidatePairs(parts, parts.map(() => same), 0);
    expect(pairs.map((p) => [p.a.id, p.b.id].sort().join("|"))).toEqual(["w|x"]);
  });
});
