import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { SECOND_PERSON } from "../stages/voice.ts";

// GOO-462 guard: every stage whose output the user READS interpolates the
// shared second-person block; the two exclusions are deliberate. A prompt
// edit that drops the interpolation fails here, not on someone's phone as
// "the speaker feels...".

const USER_FACING = [
  "analyze",
  "summarize-parts",
  "summarize-persons",
  "forecast",
  "synthesize-memory",
  "suggest-prompts",
  // Onboarding seed questions are user-visible too (review catch on #140).
  "seed-prompts",
];

const EXCLUDED = [
  // Rewrites the user's own spoken words — first person as spoken.
  "cleanup",
  // Internal JSON for machines; "the speaker" is the honest register there.
  "detect-persons",
  "detect-duplicates",
  "detect-person-duplicates",
  "detect-rename-candidates",
];

describe("second-person voice interpolation", () => {
  it.each(USER_FACING)("%s interpolates SECOND_PERSON into its prompt", (stage) => {
    const source = readFileSync(new URL(`../stages/${stage}.ts`, import.meta.url), "utf8");
    expect(source).toContain('from "./voice.ts"');
    expect(source).toContain("${SECOND_PERSON}");
  });

  it.each(USER_FACING)("%s keeps its JSON-only constraint AFTER the voice block", (stage) => {
    // LLMs weight later instructions more heavily; the structured-output
    // demand stays last (review catch on #140).
    const source = readFileSync(new URL(`../stages/${stage}.ts`, import.meta.url), "utf8");
    const voice = source.indexOf("${SECOND_PERSON}");
    const json = source.indexOf("Return ONLY", voice);
    if (source.includes("Return ONLY")) expect(json).toBeGreaterThan(voice);
  });

  it.each(EXCLUDED)("%s stays out on purpose", (stage) => {
    const source = readFileSync(new URL(`../stages/${stage}.ts`, import.meta.url), "utf8");
    expect(source).not.toContain("SECOND_PERSON");
  });

  it("the block bans every third-person register the app has produced", () => {
    for (const banned of ["the speaker", "the user", "the journaler", "third person"]) {
      expect(SECOND_PERSON).toContain(banned);
    }
    expect(SECOND_PERSON).toContain('as "you"');
  });
});
