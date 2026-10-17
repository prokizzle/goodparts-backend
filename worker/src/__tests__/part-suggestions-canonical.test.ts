import { describe, expect, it, vi } from "vitest";

vi.mock("../crypto/canonicalize.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../crypto/canonicalize.ts")>();
  return { ...actual, canonicalizeName: vi.fn(actual.canonicalizeName) };
});

import { canonicalizeName } from "../crypto/canonicalize.ts";
import { matchExistingPart } from "../part-suggestions/merge.ts";
import { normalizeDraft } from "../part-suggestions/normalize.ts";

/**
 * GOO-1129: a suggestion's canonical_name is canonicalize_part_name's exact port
 * (crypto/canonicalize.ts), not util.canonicalize, so the blind index the sealer derives from it
 * agrees with the part's; and it is matched against parts' aliases with the same port.
 */
describe("suggestion canonical names (GOO-1129)", () => {
  it("normalizeDraft canonicalizes with the SQL-parity port", () => {
    vi.mocked(canonicalizeName).mockClear();
    expect(normalizeDraft({ name: "The Inner  Critic (MANAGER)" })?.canonicalName).toBe("the_inner_critic");
    expect(vi.mocked(canonicalizeName)).toHaveBeenCalledWith("The Inner Critic");
  });

  it("matchExistingPart canonicalizes aliases with the same port", () => {
    vi.mocked(canonicalizeName).mockClear();
    const parts = [{ id: "p-1", canonicalName: "the_planner", aliases: ["Inner Critic"] }];
    expect(matchExistingPart("inner_critic", parts)).toBe("p-1");
    expect(vi.mocked(canonicalizeName)).toHaveBeenCalledWith("Inner Critic");
  });
});
