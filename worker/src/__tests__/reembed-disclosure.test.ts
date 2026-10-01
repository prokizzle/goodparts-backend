import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { undisclosedReembedTargets } from "../reembed-disclosure.ts";

const inventoryWith = (data: string) => ({
  services: [
    { name: "Vercel", data: "transcripts, people, part descriptions", purpose: "" },
    { name: "Amazon Web Services (Amazon Bedrock, US East)", data, purpose: "Run AI models." },
  ],
});

const WIDENED =
  "Search phrases; whole journal entry transcripts, part names and descriptions, and the names " +
  "and relationships of people you mention, embedded for search.";

describe("undisclosedReembedTargets", () => {
  it("refuses every user-data target while the Bedrock entry names only the edge-function traffic", () => {
    const today = inventoryWith(
      "Search phrases from the ChatGPT connector; part quotes used to suggest part names; recall " +
        "questions you ask and the journal excerpts used to answer them.",
    );
    expect(undisclosedReembedTargets(today, ["entries", "corpus", "parts", "persons"])).toEqual([
      "entries",
      "parts",
      "persons",
    ]);
  });

  it("allows every target once the Bedrock entry covers transcripts, part descriptions and people", () => {
    expect(undisclosedReembedTargets(inventoryWith(WIDENED), ["entries", "corpus", "parts", "persons"])).toEqual([]);
  });

  it("never gates the shared corpus, which holds no user data", () => {
    expect(undisclosedReembedTargets({ services: [] }, ["corpus"])).toEqual([]);
  });

  it("checks only the targets asked for", () => {
    const entriesOnly = inventoryWith("Whole journal entry transcripts.");
    expect(undisclosedReembedTargets(entriesOnly, ["entries"])).toEqual([]);
    expect(undisclosedReembedTargets(entriesOnly, ["entries", "persons"])).toEqual(["persons"]);
  });

  it("does not let another recipient's entry stand in for Bedrock's", () => {
    const noBedrock = { services: [{ name: "Vercel", data: WIDENED, purpose: "" }] };
    expect(undisclosedReembedTargets(noBedrock, ["entries"])).toEqual(["entries"]);
  });

  it.each([
    ["entries", "Journal entry transcripts."],
    ["entries", "Whole transcripts."],
    ["entries", "Whole journal entries."],
    ["parts", "Part names."],
    ["parts", "Part descriptions."],
    ["persons", "The names of people you mention."],
    ["persons", "The relationships of people you mention."],
    ["persons", "Names and relationships."],
  ] as const)("requires the complete description: %s is not covered by %j", (target, data) => {
    expect(undisclosedReembedTargets(inventoryWith(data), [target])).toEqual([target]);
  });

  it("does not let one item's words complete another target's description", () => {
    // "names" belongs to the parts item, "relationships" and "people" to the next one.
    const split = inventoryWith("Part names and descriptions, the relationships of people you mention.");
    expect(undisclosedReembedTargets(split, ["parts", "persons"])).toEqual(["persons"]);
  });

  it.each([
    "We never send whole journal transcripts, part names and descriptions, or the names and relationships of people.",
    "Not whole journal transcripts, part names and descriptions, or the names and relationships of people.",
    "Search phrases, except whole journal transcripts, part names and descriptions, and the names and relationships of people.",
    "No whole journal transcripts, part names and descriptions, or names and relationships of people are sent.",
    "Whole journal transcripts, part names and descriptions, and the names and relationships of people aren't sent.",
  ])("a negated sentence discloses nothing: %j", (data) => {
    expect(undisclosedReembedTargets(inventoryWith(data), ["entries", "parts", "persons"])).toEqual([
      "entries",
      "parts",
      "persons",
    ]);
  });

  it("a negation in one sentence does not cancel an affirmative one beside it", () => {
    const mixed = inventoryWith(`${WIDENED} Nothing else is sent; we never send audio.`);
    expect(undisclosedReembedTargets(mixed, ["entries", "parts", "persons"])).toEqual([]);
  });

  it("does not read the purpose's training disclaimer as negating the data field", () => {
    const inventory = {
      services: [
        {
          name: "Amazon Web Services (Amazon Bedrock, US East)",
          data: WIDENED,
          purpose: "AWS states that Amazon Bedrock does not use prompts or outputs to train models.",
        },
      ],
    };
    expect(undisclosedReembedTargets(inventory, ["entries", "parts", "persons"])).toEqual([]);
  });

  it("treats a malformed inventory as disclosing nothing", () => {
    expect(undisclosedReembedTargets(null, ["entries"])).toEqual(["entries"]);
    expect(undisclosedReembedTargets({ services: "x" }, ["parts"])).toEqual(["parts"]);
    expect(undisclosedReembedTargets({ services: [{ name: "Amazon Bedrock", data: 7 }] }, ["persons"])).toEqual([
      "persons",
    ]);
  });
});

describe("the published inventory (apps/goodparts-web/src/lib/subprocessors.json)", () => {
  // GOO-885: the backfill's --confirm reads this same file. Every user-data target has to pass
  // against the real inventory, not only against the fixtures above.
  const published: unknown = JSON.parse(
    readFileSync(new URL("../../../../apps/goodparts-web/src/lib/subprocessors.json", import.meta.url), "utf8"),
  );

  it("names every target the 1024 backfill sends to Amazon Bedrock", () => {
    expect(undisclosedReembedTargets(published, ["entries", "corpus", "parts", "persons"])).toEqual([]);
  });
});
