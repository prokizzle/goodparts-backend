import { describe, expect, it, vi } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import {
  type LoadedDupPart,
  replaceOpenPartDisambiguations,
  resolveConfirmed as resolveConfirmedParts,
} from "../stages/detect-duplicates.ts";
import {
  type LoadedDupPerson,
  replaceOpenPersonDisambiguations,
  resolveConfirmed as resolveConfirmedPeople,
} from "../stages/detect-person-duplicates.ts";
import { type LoadedRenamePart, replaceOpenRenamePrompts } from "../stages/detect-rename-candidates.ts";

/**
 * Decision 031 (GOO-1120): the duplicate and rename stages read OPENED names for the model and the
 * matching, but the prompts they write are plaintext columns, so the text and the payload carry
 * the STORED names only. Each fixture's opened name is a decoy its stored name does not hold.
 * Synthetic names only.
 */

const DECOY = "Decoyed";
const off = { enabled: false };

/** A transaction handle recording each query's text and values; every query returns no rows. */
function fakeTx() {
  const calls: { query: string; values: unknown[] }[] = [];
  const tx = (strings: TemplateStringsArray | unknown[], ...values: unknown[]) => {
    if (!("raw" in strings)) return strings;
    calls.push({ query: strings.join("?"), values });
    return Promise.resolve([]);
  };
  const inserts = () => calls.filter((c) => c.query.includes("insert into public.prompts"));
  return { tx, inserts };
}

const part = (id: string, stored: string): LoadedDupPart => ({
  id,
  name: `${DECOY} ${stored}`,
  stored_name: stored,
  canonical_name: stored.toLowerCase().replace(/\s+/g, "_"),
  role_category: "MANAGER",
  description: null,
  frequency: 1,
  embedding: null,
  embedding_hash: null,
});

const person = (id: string, stored: string): LoadedDupPerson => ({
  id,
  name: `${DECOY} ${stored}`,
  stored_name: stored,
  canonical_name: stored.toLowerCase().replace(/\s+/g, "_"),
  relationship: "friend",
  frequency: 1,
  embedding: null,
  embedding_hash: null,
});

const confirmedNoName = [{ pair: 0, isDuplicate: true, confidence: 0.9, suggestedName: "", reason: "same" }];

describe("detect-duplicates", () => {
  it("falls back to the first part's stored name when the model proposes none", () => {
    const [c] = resolveConfirmedParts(confirmedNoName, [{ a: part("a", "Plain Planner"), b: part("b", "Plain Voice"), score: 1 }]);
    expect(c?.suggestedName).toBe("Plain Planner");
  });

  it("keeps the model's own suggested name: model output, not a copied value", () => {
    const [c] = resolveConfirmedParts(
      [{ ...confirmedNoName[0]!, suggestedName: "The Organizer" }],
      [{ a: part("a", "Plain Planner"), b: part("b", "Plain Voice"), score: 1 }],
    );
    expect(c?.suggestedName).toBe("The Organizer");
  });

  it("writes the merge question from the stored names", async () => {
    const { tx, inserts } = fakeTx();
    const a = part("a", "Plain Planner");
    const b = part("b", "Plain Voice");
    await replaceOpenPartDisambiguations(tx, "user", [{ a, b, suggestedName: "Plain Planner", confidence: 0.9, reason: "same" }], "entry", off);

    const [insert] = inserts();
    expect(insert?.values[1]).toBe('"Plain Planner" and "Plain Voice" seem like the same part. Merge them?');
    expect(JSON.stringify(insert?.values)).not.toContain(DECOY);
  });
});

describe("detect-person-duplicates", () => {
  it("carries no merged name, opened or stored (GOO-1134)", () => {
    const [c] = resolveConfirmedPeople(confirmedNoName, [
      { a: person("a", "Plain Avery"), b: person("b", "Plain Avery Stone"), score: 1 },
    ]);
    expect(c).not.toHaveProperty("suggestedName");
  });

  it("writes the merge question from the stored names", async () => {
    const { tx, inserts } = fakeTx();
    const a = person("a", "Plain Avery");
    const b = person("b", "Plain Avery Stone");
    await replaceOpenPersonDisambiguations(tx, "user", [{ a, b, confidence: 0.9, reason: "same" }], "entry");

    const [insert] = inserts();
    expect(insert?.values[1]).toBe('"Plain Avery" and "Plain Avery Stone" might be the same person. Merge them?');
    expect(JSON.stringify(insert?.values)).not.toContain(DECOY);
    expect(JSON.stringify(insert?.values)).not.toContain("suggestedName");
  });
});

describe("detect-rename-candidates", () => {
  it("names the part in the rename question by its stored name", async () => {
    const { tx, inserts } = fakeTx();
    const p: LoadedRenamePart = {
      id: "p",
      name: `${DECOY} Voice`,
      stored_name: "Voice",
      canonical_name: "voice",
      role_category: "MANAGER",
      description: null,
    };
    await replaceOpenRenamePrompts(
      tx,
      "user",
      [{ part: p, suggestedName: "The List Keeper", suggestedCanonical: "the_list_keeper", confidence: 0.9, reason: "lists" }],
      "entry",
    );

    const [insert] = inserts();
    expect(insert?.values[1]).toBe('Your part "Voice" could use a clearer name. Does "The List Keeper" fit — or what would you call it?');
    expect(JSON.stringify(insert?.values)).not.toContain(DECOY);
  });
});
