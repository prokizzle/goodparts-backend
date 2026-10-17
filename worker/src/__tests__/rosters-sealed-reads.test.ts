import { beforeEach, describe, expect, it, vi } from "vitest";
import { sealText } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { FIXED_DEK, USER_A } from "./crypto/fakes.ts";

/** Each query takes the next queued result; `sql(ids)` (a fragment, not a template) takes none. */
const h = vi.hoisted(() => ({ results: [] as unknown[][], queries: [] as string[] }));

vi.mock("../db.ts", () => ({
  sql: vi.fn(async (strings: TemplateStringsArray | unknown[]) => {
    if (!("raw" in strings)) return strings;
    h.queries.push(strings.join("?"));
    return h.results.shift() ?? [];
  }),
  updateEntry: vi.fn(),
  updateEntryForGeneration: vi.fn(),
}));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import { loadExistingParts, loadPromptContext } from "../stages/analyze.ts";
import { loadRecentQuotes, loadRenameParts } from "../stages/detect-rename-candidates.ts";
import { candidatePartNames } from "../stages/map-relationships.ts";
import { loadPartsRoster, MAX_ALIASES, MAX_DESCRIPTION_CHARS, MAX_ROSTER_PARTS } from "../stages/parts-roster.ts";
import { ALIAS_CAP, loadPersonsRoster, ROSTER_CAP } from "../stages/persons-roster.ts";

/**
 * Decision 031 step 9b (GOO-1120): the roster and analysis-context readers select each sealed
 * column beside its plaintext and use the opened value. The roster filters and caps that read
 * content (alias count, alias slice, description length) run on the opened rows.
 */

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const withKeys = { enabled: true, keysFor: async () => keys };
const seal = (table: string, column: string, value: string) => sealText(keys, { table, column }, value);
const sealJson = (table: string, column: string, value: unknown) => seal(table, column, JSON.stringify(value));

beforeEach(() => {
  h.results = [];
  h.queries = [];
});

describe("parts roster", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    name: "stale",
    name_enc: null,
    name_aliases: [],
    name_aliases_enc: null,
    role_category: "MANAGER",
    role_category_set_by: "model",
    description: null,
    description_enc: null,
    description_set_by: "model",
    ...over,
  });

  it("selects the sealed copies and filters on the opened aliases", async () => {
    h.results = [
      [
        // Sealed aliases hold a name the stale plaintext does not: kept, with the opened name.
        row({
          name_enc: seal("parts", "name", "Calm Planner"),
          name_aliases_enc: sealJson("parts", "name_aliases", ["Old Critic"]),
        }),
        // Plaintext says aliased, the sealed copy says not: the sealed copy decides.
        row({ name: "Gone", name_aliases: ["x"], name_aliases_enc: sealJson("parts", "name_aliases", []) }),
        // User-owned description, opened.
        row({
          name: "Keeper",
          description_enc: seal("parts", "description", "sealed description"),
          description_set_by: "user",
        }),
      ],
    ];
    const roster = await loadPartsRoster(USER_A, withKeys);
    expect(h.queries[0]).toMatch(/name_enc/);
    expect(h.queries[0]).toMatch(/name_aliases_enc/);
    expect(h.queries[0]).toMatch(/description_enc/);
    expect(h.queries[0]).not.toMatch(/cardinality|left\(/);
    expect(roster.cappedByRowLimit).toBe(false);
    expect(roster.parts).toEqual([
      { name: "Calm Planner", name_aliases: ["Old Critic"], role_category: "MANAGER", role_category_set_by: "model", description: null, description_set_by: "model" },
      { name: "Keeper", name_aliases: [], role_category: "MANAGER", role_category_set_by: "model", description: "sealed description", description_set_by: "user" },
    ]);
  });

  it("caps aliases and the description in code points, as left() and the array slice did", async () => {
    const aliases = Array.from({ length: MAX_ALIASES + 3 }, (_, i) => `alias ${i}`);
    const description = "é".repeat(MAX_DESCRIPTION_CHARS - 1) + "🙂🙂";
    h.results = [[row({ name_aliases: aliases, description, description_set_by: "user" })]];
    const [part] = (await loadPartsRoster(USER_A)).parts;
    expect(part?.name_aliases).toEqual(aliases.slice(0, MAX_ALIASES));
    expect(Array.from(part?.description ?? "")).toHaveLength(MAX_DESCRIPTION_CHARS);
    expect(part?.description?.endsWith("é🙂")).toBe(true);
  });

  it("applies the row cap after the filter and reports it", async () => {
    const rows = Array.from({ length: MAX_ROSTER_PARTS + 5 }, (_, i) =>
      row({ name: `p${i}`, name_aliases: i % 2 === 0 ? ["a"] : [] }),
    );
    h.results = [rows];
    const roster = await loadPartsRoster(USER_A);
    expect(roster.cappedByRowLimit).toBe(false);
    expect(roster.parts.every((p) => p.name_aliases.length > 0)).toBe(true);

    h.results = [Array.from({ length: MAX_ROSTER_PARTS + 5 }, (_, i) => row({ name: `p${i}`, name_aliases: ["a"] }))];
    const capped = await loadPartsRoster(USER_A);
    expect(capped.cappedByRowLimit).toBe(true);
    expect(capped.parts).toHaveLength(MAX_ROSTER_PARTS);
  });
});

describe("persons roster", () => {
  it("selects the sealed copies, filters on the opened aliases, and caps both", async () => {
    h.results = [
      [
        { name: "stale", name_enc: seal("persons", "name", "Cora"), name_aliases: [], name_aliases_enc: sealJson("persons", "name_aliases", ["Kora"]) },
        { name: "Mara", name_enc: null, name_aliases: ["x"], name_aliases_enc: sealJson("persons", "name_aliases", []) },
        ...Array.from({ length: ROSTER_CAP + 2 }, (_, i) => ({
          name: `P${i}`,
          name_aliases: Array.from({ length: ALIAS_CAP + 1 }, (_, j) => `a${j}`),
        })),
      ],
    ];
    const roster = await loadPersonsRoster(USER_A, withKeys);
    expect(h.queries[0]).toMatch(/name_enc/);
    expect(h.queries[0]).toMatch(/name_aliases_enc/);
    expect(h.queries[0]).not.toMatch(/cardinality|limit/);
    expect(roster).toHaveLength(ROSTER_CAP);
    expect(roster[0]).toEqual({ name: "Cora", name_aliases: ["Kora"] });
    expect(roster.some((p) => p.name === "Mara")).toBe(false);
    expect(roster[1]?.name_aliases).toHaveLength(ALIAS_CAP);
  });
});

describe("analyze context", () => {
  it("loadExistingParts opens the names and aliases", async () => {
    h.results = [
      [
        {
          id: "p1",
          name: "stale",
          name_enc: seal("parts", "name", "The Planner"),
          role_category: "MANAGER",
          name_aliases: [],
          name_aliases_enc: sealJson("parts", "name_aliases", ["Planner"]),
        },
      ],
    ];
    const parts = await loadExistingParts(USER_A, false, withKeys);
    expect(h.queries[0]).toMatch(/name_enc/);
    expect(h.queries[0]).toMatch(/name_aliases_enc/);
    // The opened name for the prompt and the matching; the stored plaintext beside it for the
    // plaintext writes (GOO-1120).
    expect(parts).toEqual([
      { id: "p1", name: "The Planner", stored_name: "stale", role_category: "MANAGER", name_aliases: ["Planner"] },
    ]);
  });

  it("loadPromptContext opens the prompt text and the target's name", async () => {
    h.results = [
      [{ text: "stale", text_enc: seal("prompts", "text", "How is the planner?"), target_kind: "part", target_id: "p1" }],
      [{ name: "stale", name_enc: seal("parts", "name", "The Planner") }],
    ];
    const context = await loadPromptContext("e1", USER_A, withKeys);
    expect(h.queries[0]).toMatch(/p\.text_enc/);
    expect(h.queries[1]).toMatch(/name_enc/);
    expect(context).toContain('"How is the planner?"');
    expect(context).toContain('"The Planner"');
    expect(context).not.toContain("stale");
  });

  it("loadPromptContext opens a person target's name", async () => {
    h.results = [
      [{ text: "Tell me about them", target_kind: "person", target_id: "q1" }],
      [{ name: "stale", name_enc: seal("persons", "name", "Cora") }],
    ];
    const context = await loadPromptContext("e1", USER_A, withKeys);
    expect(h.queries[1]).toMatch(/from public\.persons/);
    expect(context).toContain('"Cora"');
  });

  it("loadPromptContext reads the plaintext while sealing is off", async () => {
    h.results = [[{ text: "plain prompt", target_kind: null, target_id: null }]];
    expect(await loadPromptContext("e1", USER_A)).toBe('The user recorded this in response to the prompt: "plain prompt"');
  });
});

describe("map-relationships candidates", () => {
  it("opens the part names when the analysis has none", async () => {
    h.results = [[{ name: "stale", name_enc: seal("parts", "name", "Sealed One") }, { name: "Two", name_enc: null }, { name: "  " }]];
    expect(await candidatePartNames(USER_A, undefined, withKeys)).toEqual(["Sealed One", "Two"]);
    expect(h.queries[0]).toMatch(/name_enc/);
  });
});

describe("detect-rename-candidates loaders", () => {
  it("loadRenameParts opens the name and description", async () => {
    h.results = [
      [
        {
          id: "p1",
          name: "stale",
          name_enc: seal("parts", "name", "Part 1"),
          canonical_name: "part_1",
          role_category: "MANAGER",
          description: null,
          description_enc: seal("parts", "description", "keeps lists"),
        },
      ],
    ];
    const [part] = await loadRenameParts(USER_A, withKeys);
    expect(h.queries[0]).toMatch(/name_enc/);
    expect(h.queries[0]).toMatch(/description_enc/);
    expect(part).toEqual({
      id: "p1",
      name: "Part 1",
      stored_name: "stale",
      canonical_name: "part_1",
      role_category: "MANAGER",
      description: "keeps lists",
    });
  });

  it("loadRecentQuotes opens the quotes and admits a sealed-only quote", async () => {
    h.results = [[{ part_id: "p1", quote: null, quote_enc: seal("entry_parts", "quote", "I need a plan") }]];
    expect(await loadRecentQuotes(USER_A, ["p1"], withKeys)).toEqual([{ part_id: "p1", quote: "I need a plan" }]);
    expect(h.queries[0]).toMatch(/\(ep\.quote is not null or ep\.quote_enc is not null\)/);
  });
});
