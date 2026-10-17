import { beforeEach, describe, expect, it, vi } from "vitest";
import { sealText } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { FIXED_DEK, USER_A } from "./crypto/fakes.ts";

const h = vi.hoisted(() => ({
  statements: [] as string[],
  respond: (_text: string): unknown[] => [],
}));
vi.mock("../db.ts", () => {
  const sql = vi.fn(async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    h.statements.push(text);
    return h.respond(text);
  });
  return { sql: Object.assign(sql, { begin: async (fn: (tx: unknown) => unknown) => fn(sql) }) };
});
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import { chat } from "../llm.ts";
import { rederivePartProfile } from "../stages/rederive-part-profile.ts";
import { loadEntryParts, summarizeOnePart } from "../stages/summarize-parts.ts";
import { loadEntryPersons, summarizePersons } from "../stages/summarize-persons.ts";

/**
 * Decision 031 step 9b (GOO-1120): the part and person profile stages build their prompts from the
 * opened values, never only the plaintext columns. Each fixture's plaintext is stale, so a prompt
 * that shows the sealed text read the sealed copy.
 */

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const withKeys = { enabled: true, keysFor: async () => keys };
const seal = (table: string, column: string, text: string) => sealText(keys, { table, column }, text);
const fence = { entryId: "e1", userId: USER_A };

const statement = (fragment: string) => h.statements.find((s) => s.includes(fragment)) ?? "";
const prompt = () => vi.mocked(chat).mock.calls[0]?.[0].user ?? "";

beforeEach(() => {
  vi.clearAllMocks();
  h.statements = [];
  h.respond = () => [];
  vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "steady", description: "shows up", triggers: [], beliefs: [] }));
});

describe("summarize-parts", () => {
  it("summarizes from the opened quotes and sentiments", async () => {
    h.respond = (text) =>
      text.includes("from public.entry_parts ep")
        ? [
            { quote: "stale", quote_enc: seal("entry_parts", "quote", "sealed quote"), sentiment: "0.1",
              sentiment_enc: seal("entry_parts", "sentiment", "-0.5") },
            { quote: "plain quote", quote_enc: null, sentiment: null, sentiment_enc: null },
          ]
        : [];
    const part = { id: "p1", user_id: USER_A, name: "Critic", role_category: "MANAGER", description: null, frequency: 2 };
    expect(await summarizeOnePart(part, null, undefined, { openerDeps: withKeys })).toBe(true);

    const read = statement("from public.entry_parts ep");
    expect(read).toContain("ep.quote_enc");
    expect(read).toContain("ep.sentiment_enc");
    expect(read).toContain("(ep.quote is not null or ep.quote_enc is not null)");
    expect(prompt()).toContain('1. "sealed quote" [sentiment: -0.5]');
    expect(prompt()).toContain('2. "plain quote"');
    expect(prompt()).not.toContain("stale");
  });

  it("loads the entry's parts with their names and descriptions opened", async () => {
    h.respond = (text) =>
      text.includes("from public.entry_parts ep")
        ? [{ id: "p1", user_id: USER_A, name: "stale", name_enc: seal("parts", "name", "The Critic"), role_category: "MANAGER",
             description: "stale", description_enc: seal("parts", "description", "sealed note"), frequency: 1 }]
        : [];
    const parts = await loadEntryParts(USER_A, "e1", withKeys);
    expect(parts).toEqual([
      { id: "p1", user_id: USER_A, name: "The Critic", role_category: "MANAGER", description: "sealed note", frequency: 1 },
    ]);
    expect(statement("from public.entry_parts ep")).toContain("p.name_enc");
    expect(statement("from public.entry_parts ep")).toContain("p.description_enc");
  });
});

describe("summarize-persons", () => {
  it("summarizes from the opened mention contexts and triggered parts", async () => {
    h.respond = (text) =>
      text.includes("from public.entry_persons ep")
        ? [{ context: "stale", context_enc: seal("entry_persons", "context", "sealed context"), triggered_parts: [],
             triggered_parts_enc: seal("entry_persons", "triggered_parts", '["The Critic"]') }]
        : [];
    const persons = [{ id: "x1", name: "Sam", kind: "person", relationship: null, frequency: 1 }];
    expect(await summarizePersons(persons, null, fence, { openerDeps: withKeys })).toEqual([]);

    const read = statement("from public.entry_persons ep");
    expect(read).toContain("ep.context_enc");
    expect(read).toContain("ep.triggered_parts_enc");
    expect(read).toContain("(ep.context is not null or ep.context_enc is not null)");
    expect(prompt()).toContain('1. "sealed context" [parts: The Critic]');
  });

  it("loads the entry's persons with their names and relationships opened", async () => {
    h.respond = (text) =>
      text.includes("distinct p.id")
        ? [{ id: "x1", name: "stale", name_enc: seal("persons", "name", "Sam"), kind: "person", relationship: null,
             relationship_enc: seal("persons", "relationship", "sibling"), frequency: 1 }]
        : [];
    expect(await loadEntryPersons(USER_A, "e1", withKeys)).toEqual([
      { id: "x1", name: "Sam", kind: "person", relationship: "sibling", frequency: 1 },
    ]);
    expect(statement("distinct p.id")).toContain("p.relationship_enc");
  });
});

describe("rederive-part-profile", () => {
  it("re-derives from the opened quotes", async () => {
    h.respond = (text) =>
      text.includes("from public.entry_parts ep")
        ? [{ quote: "stale", quote_enc: seal("entry_parts", "quote", "sealed quote") }]
        : text.includes("update public.parts") ? [{ "?column?": 1 }] : [];
    const part = { id: "p1", name: "Critic", role_category: "MANAGER", description: null, description_set_by: "model",
      triggers: null, beliefs: null, has_suggestion_lists: false };
    expect(await rederivePartProfile(part, null, fence, withKeys)).toBe(true);
    expect(prompt()).toContain('1. "sealed quote"');
    expect(prompt()).not.toContain("stale");
  });
});
