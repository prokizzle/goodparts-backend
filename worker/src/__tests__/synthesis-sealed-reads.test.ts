import { beforeEach, describe, expect, it, vi } from "vitest";
import { sealText } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { FIXED_DEK, USER_A } from "./crypto/fakes.ts";

const h = vi.hoisted(() => ({ rows: [] as unknown[], queries: [] as string[] }));

vi.mock("../db.ts", () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) => {
    h.queries.push(strings.join("?"));
    return h.rows;
  }),
}));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: (raw: string) => JSON.parse(raw) }));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import { sql } from "../db.ts";
import { loadMoodHistory } from "../stages/forecast.ts";
import { revalidateActiveInsights } from "../stages/insight-evidence.ts";
import { gateThresholds } from "../stages/insight-gate.ts";
import { loadEntry, loadLetter } from "../stages/reflect-entry.ts";
import {
  loadActiveInsightTitles,
  loadLatestEntry,
  loadNewestTakes,
  loadPerDayTakes,
  loadPromptParts,
  loadStoredMemory,
} from "../stages/synthesize-memory.ts";

/**
 * Decision 031 step 9b (GOO-1120): the synthesis stages' readers (forecast, insight-evidence,
 * reflect-entry, synthesize-memory) select each sealed column beside its plaintext and hand the
 * stage the opened value.
 */

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const withKeys = { enabled: true, keysFor: async () => keys };
const seal = (table: string, column: string, text: string) => sealText(keys, { table, column }, text);

beforeEach(() => {
  h.rows = [];
  h.queries = [];
});

describe("forecast", () => {
  it("loadMoodHistory opens mood, score and themes", async () => {
    const at = new Date("2026-10-02T14:00:00Z");
    h.rows = [{
      mood_primary: "stale", mood_primary_enc: seal("entries", "mood_primary", "content"),
      mood_score: "1", mood_score_enc: seal("entries", "mood_score", "8"),
      themes: ["stale"], themes_enc: seal("entries", "themes", '["rest"]'),
      created_at: at,
    }];
    const rows = await loadMoodHistory(USER_A, withKeys);
    expect(h.queries[0]).toMatch(/mood_primary_enc[\s\S]*mood_score_enc[\s\S]*themes_enc/);
    expect(rows).toEqual([{ mood_primary: "content", mood_score: 8, themes: ["rest"], created_at: at }]);
  });
});

describe("insight-evidence", () => {
  it("revalidateActiveInsights carries the opened title on a survivor", async () => {
    const days = ["2026-09-01", "2026-09-05", "2026-09-10", "2026-09-15", "2026-09-20", "2026-09-25"];
    const ids = days.map((_, i) => `e${i}`);
    const db = vi.fn(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      h.queries.push(text);
      if (text.includes("from public.insights i")) {
        return [{
          id: "i1", title: "stale", title_enc: seal("insights", "title", "Evenings run long"),
          priority: 3, created_at: "2026-09-26T00:00:00Z", carried_forward_at: null,
          read_at: "2026-09-26T00:00:00Z", entry_ids: ids,
        }];
      }
      return ids.map((id, i) => ({ id, day: days[i] }));
    });
    const { survivors } = await revalidateActiveInsights(db as unknown as typeof sql, USER_A, gateThresholds(6), null, withKeys);
    expect(h.queries[0]).toContain("i.title_enc");
    expect(survivors.map((s) => s.title)).toEqual(["Evenings run long"]);
  });
});

describe("synthesize-memory", () => {
  it("loadActiveInsightTitles opens each title", async () => {
    h.rows = [{ title: "stale", title_enc: seal("insights", "title", "Mornings feel lighter") }, { title: "Plain", title_enc: null }];
    expect(await loadActiveInsightTitles(sql, USER_A, withKeys)).toEqual(["Mornings feel lighter", "Plain"]);
    expect(h.queries[0]).toContain("title_enc");
  });

  it("loadStoredMemory opens the summary and arrays, and no longer reads key_insights", async () => {
    h.rows = [{
      summary: "stale", summary_enc: seal("memory", "summary", "You have been resting more."),
      recurring_themes: [], recurring_themes_enc: seal("memory", "recurring_themes", '["rest"]'),
      trigger_patterns: ["x"], trigger_patterns_enc: null,
    }];
    expect(await loadStoredMemory(USER_A, withKeys)).toEqual({
      summary: "You have been resting more.", recurring_themes: ["rest"], trigger_patterns: ["x"],
    });
    expect(h.queries[0]).not.toContain("key_insights");
  });

  it("loadPromptParts opens each part's name", async () => {
    h.rows = [{ id: "p1", name: "stale", name_enc: seal("parts", "name", "The Planner"), role_category: "MANAGER", frequency: 3 }];
    expect(await loadPromptParts(USER_A, withKeys)).toEqual([{ id: "p1", name: "The Planner", role_category: "MANAGER", frequency: 3 }]);
    expect(h.queries[0]).toContain("name_enc");
  });

  it("loadLatestEntry, loadNewestTakes and loadPerDayTakes open summary and themes", async () => {
    h.rows = [{
      id: "e1", summary: "stale", summary_enc: seal("entries", "summary", "You walked by the river."),
      themes: null, themes_enc: seal("entries", "themes", '["nature"]'), created_at: "2026-09-20", written_at: "2026-09-20",
    }];
    for (const load of [
      () => loadLatestEntry("e1", USER_A, withKeys),
      async () => (await loadNewestTakes(USER_A, "e0", withKeys))[0],
      async () => (await loadPerDayTakes(USER_A, "e0", withKeys))[0],
    ]) {
      const row = await load();
      expect(row?.summary).toBe("You walked by the river.");
      expect(row?.themes).toEqual(["nature"]);
      expect(row).not.toHaveProperty("summary_enc");
    }
    for (const query of h.queries) expect(query).toMatch(/summary_enc[\s\S]*themes_enc/);
  });
});

describe("reflect-entry", () => {
  it("loadEntry opens the part's name, quote and description under the owner", async () => {
    h.rows = [{
      owner: USER_A, written_at: null,
      name: "stale", name_enc: seal("entry_parts", "name", "The Joker"),
      roleCategory: "PROTECTOR", stance: "observing",
      description: "stale", description_enc: seal("parts", "description", "Keeps it light"),
      quote: null, quote_enc: seal("entry_parts", "quote", "I kept joking"),
      consent: null,
    }];
    const loaded = await loadEntry("e1", withKeys);
    expect(loaded?.parts).toEqual([{
      name: "The Joker", roleCategory: "PROTECTOR", stance: "observing", description: "Keeps it light",
      quote: "I kept joking", consent: null,
    }]);
  });

  it("keeps an entry_parts row whose name is sealed only", async () => {
    h.rows = [{ owner: USER_A, written_at: null, name: null, name_enc: seal("entry_parts", "name", "The Joker"), roleCategory: "PROTECTOR" }];
    expect((await loadEntry("e1", withKeys))?.parts.map((p) => p.name)).toEqual(["The Joker"]);
  });

  it("loadLetter opens the addressee and the resolved part's name and description", async () => {
    h.rows = [{
      owner: USER_A, letter_kind: "to_part",
      letter_addressee_name: "stale", letter_addressee_name_enc: seal("entries", "letter_addressee_name", "The Critic"),
      part_name: "stale", part_name_enc: seal("parts", "name", "The Critic"),
      part_description: null, part_description_enc: seal("parts", "description", "Keeps my standards up"),
      part_role_category: "MANAGER", part_consent: null, part_unresolved: false,
    }];
    const loaded = await loadLetter("e1", withKeys);
    expect(loaded?.letter).toEqual({ kind: "to_part", name: "The Critic" });
    expect(loaded?.rosterPart).toMatchObject({ name: "The Critic", roleCategory: "MANAGER", description: "Keeps my standards up" });
  });

  it("loadLetter matches a typed part name to the roster in memory, an unconsented exile first", async () => {
    const entry = {
      owner: USER_A, letter_kind: "to_part",
      letter_addressee_name: "stale", letter_addressee_name_enc: seal("entries", "letter_addressee_name", "  the kid "),
      part_name: null, part_role_category: null, part_consent: null, part_unresolved: false,
    };
    h.rows = [
      { ...entry, roster_name: "stale", roster_name_enc: seal("parts", "name", "The Planner"), roster_role_category: "MANAGER", roster_consent: null },
      { ...entry, roster_name: "stale", roster_name_enc: seal("parts", "name", "The Kid"), roster_role_category: "EXILE", roster_consent: "granted" },
      { ...entry, roster_name: "stale", roster_name_enc: seal("parts", "name", "the Kid"), roster_role_category: "EXILE", roster_consent: null },
      { ...entry, roster_name: "stale", roster_name_enc: seal("parts", "name", "The Kid"), roster_role_category: "PROTECTOR", roster_consent: null },
    ];
    const loaded = await loadLetter("e1", withKeys);
    expect(h.queries[0]).not.toMatch(/lower\(btrim/);
    expect(loaded).toMatchObject({ partRoleCategory: "EXILE", partConsent: null, partUnresolved: false, rosterPart: null });
  });

  it("loadLetter finds no match when the typed name is not on the roster", async () => {
    h.rows = [{
      owner: USER_A, letter_kind: "from_part", letter_addressee_name: "Nobody", part_unresolved: false,
      roster_name: "The Kid", roster_role_category: "EXILE", roster_consent: null,
    }];
    expect(await loadLetter("e1", withKeys)).toMatchObject({ partRoleCategory: null, partConsent: null });
  });
});
