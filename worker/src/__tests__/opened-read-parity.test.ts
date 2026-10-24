import { beforeEach, describe, expect, it, vi } from "vitest";
import { sealText } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { FIXED_DEK, USER_A } from "./crypto/fakes.ts";

const h = vi.hoisted(() => ({ rows: [] as unknown[] }));

vi.mock("../db.ts", () => ({ sql: vi.fn(async () => h.rows) }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: (raw: string) => JSON.parse(raw) }));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import { loadMoodHistory, moodHistoryLine, moodScoreOf } from "../stages/forecast.ts";
import { letterNameWithheld, loadLetter, rosterKey } from "../stages/reflect-entry.ts";

/**
 * GOO-1131: opened reads that drifted from the SQL they replaced (GOO-1120), held to the old
 * results. Synthetic names only.
 */

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const withKeys = { enabled: true, keysFor: async () => keys };
const seal = (table: string, column: string, text: string) => sealText(keys, { table, column }, text);

beforeEach(() => {
  h.rows = [];
});

describe("forecast: mood_score is one number from either copy", () => {
  const at = new Date("2026-10-02T14:00:00Z");
  const row = (over: Record<string, unknown>) => ({
    mood_primary: "calm", mood_primary_enc: null, themes: ["rest"], themes_enc: null, created_at: at,
    mood_score: null, mood_score_enc: null, ...over,
  });

  it("reads a plaintext numeric string with trailing zeros as the number the sealed copy holds", async () => {
    h.rows = [
      row({ mood_score: "7.0" }),
      row({ mood_score: "1", mood_score_enc: seal("entries", "mood_score", "7") }),
    ];
    const rows = await loadMoodHistory(USER_A, withKeys);
    expect(rows.map((r) => r.mood_score)).toEqual([7, 7]);
    expect(rows.map(moodHistoryLine)).toEqual([
      "2026-10-02: calm (score: 7/10) — themes: rest",
      "2026-10-02: calm (score: 7/10) — themes: rest",
    ]);
  });

  it("keeps a missing score missing, and drops one that is not a number", () => {
    expect(moodScoreOf(null)).toBeNull();
    expect(moodScoreOf(undefined)).toBeNull();
    expect(moodScoreOf("not a score")).toBeNull();
    expect(moodScoreOf("6.50")).toBe(6.5);
    expect(moodScoreOf(4)).toBe(4);
  });
});

describe("reflect-entry: the typed-name key lowers as the database's ICU lower() does", () => {
  it("applies the final-sigma rule, as lower() does on the ICU provider", () => {
    // Prod (ICU, en-US): lower('Ο ΦΥΛΑΚΑΣ') = 'ο φυλακας', lower('İ') = 'i' + U+0307.
    expect(rosterKey("Ο ΦΥΛΑΚΑΣ")).toBe("ο φυλακας");
    expect(rosterKey("İ")).toBe("i\u0307");
    // btrim strips spaces only, as before.
    expect(rosterKey("  The Kid \t")).toBe("the kid \t");
  });

  const typedLetter = (typed: string, rosterName: string) => {
    const entry = {
      owner: USER_A, letter_kind: "to_part",
      letter_addressee_name: "stale", letter_addressee_name_enc: seal("entries", "letter_addressee_name", typed),
      part_name: null, part_role_category: null, part_consent: null, part_unresolved: false,
    };
    return [
      { ...entry, roster_name: "stale", roster_name_enc: seal("parts", "name", rosterName), roster_role_category: "EXILE", roster_consent: null },
    ];
  };

  it("matches a typed final capital sigma to the exile's roster name, so its name is withheld", async () => {
    h.rows = typedLetter("Ο ΦΥΛΑΚΑΣ", "ο φυλακας");
    const loaded = await loadLetter("e1", withKeys);
    expect(loaded).toMatchObject({ partRoleCategory: "EXILE", partConsent: null });
    expect(letterNameWithheld(loaded!, "exile_forward")).toBe(true);
    expect(letterNameWithheld(loaded!, "self_led")).toBe(true);
  });

  it("does not match a roster name that ends in a medial sigma, as lower() would not", async () => {
    h.rows = typedLetter("Ο ΦΥΛΑΚΑΣ", "ο φυλακασ");
    expect(await loadLetter("e1", withKeys)).toMatchObject({ partRoleCategory: null, partConsent: null });
  });
});
