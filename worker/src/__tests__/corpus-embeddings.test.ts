import { describe, expect, it } from "vitest";
import { corpusEmbeddingText } from "../corpus-embeddings.ts";

describe("corpusEmbeddingText", () => {
  it("embeds the description, not just the label", () => {
    // The names alone are near-synonyms in vector space — "Inner Critic" and
    // "Perfectionist" sit far closer as bare labels than the behaviours they describe
    // do. The description carries the distinction a match depends on.
    const text = corpusEmbeddingText(
      "Inner Critic",
      "Judges what you do before anyone else can.",
    );
    expect(text).toContain("Inner Critic");
    expect(text).toContain("Judges what you do");
  });

  it("falls back to the name when an archetype has no description", () => {
    // A name-only vector is weaker than a described one but still findable; refusing to
    // embed would make the row permanently invisible instead of merely less precise.
    expect(corpusEmbeddingText("Guarded Part", null)).toBe("Guarded Part");
    expect(corpusEmbeddingText("Guarded Part", "")).toBe("Guarded Part");
  });

  it("produces different text for different archetypes", () => {
    // Guards the case where a refactor accidentally embeds a constant.
    const a = corpusEmbeddingText("Worrier", "Rehearses what could go wrong.");
    const b = corpusEmbeddingText("Achiever", "Works for the next accomplishment.");
    expect(a).not.toBe(b);
  });

  it("is stable, because the stored vector cannot be diffed against it", () => {
    // Nothing about a row looks different after this changes, so a silent change here
    // would leave old and new vectors mixed in one index with no way to tell which is
    // which. Pinned deliberately.
    expect(corpusEmbeddingText("Numbing Part", "Turns the volume down.")).toBe(
      "Numbing Part. Turns the volume down.",
    );
  });
});
