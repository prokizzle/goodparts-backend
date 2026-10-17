import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
import { KeyNotFoundError } from "../crypto/errors.ts";
import { sealText } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { sql } from "../db.ts";
import { resetOpenerReportsForTests } from "../sealing/opener.ts";
import { CATEGORY_PROMPTS, categoryGapIntent } from "../stages/roleCategoryGap.ts";
import {
  buildCategoryGapPrompt,
  buildQuoteBackPrompt,
  foldQuoteBackHistory,
  payloadString,
  readAskedPrompts,
  readSuggestRecords,
  storedQuote,
} from "../stages/suggest-prompts.ts";
import { FIXED_DEK, USER_A } from "./crypto/fakes.ts";

/**
 * suggest-prompts' sealed reads (decision 031 step 9b, GOO-1120): every query selects the sealed
 * copy beside the plaintext, and what the stage uses is the opened value. The stale plaintext in
 * each fixture is what a reader that skipped the opener would return.
 */

const sqlMock = sql as unknown as Mock;
const queries = () => sqlMock.mock.calls.map((call) => (call[0] as string[]).join("?"));

let keys: KeySet;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  resetOpenerReportsForTests();
  sqlMock.mockReset();
});
afterEach(() => warn.mockRestore());

const deps = () => ({
  enabled: true,
  keysFor: async (userId: string, version: number) => {
    if (userId !== keys.userId || version !== keys.version) throw new KeyNotFoundError(version);
    return keys;
  },
});

const seal = (table: string, column: string, text: string) => sealText(keys, { table, column }, text);

/** Answer the stage's queries in order. */
function answer(...results: unknown[][]): void {
  for (const rows of results) sqlMock.mockResolvedValueOnce(rows);
}

describe("payloadString", () => {
  it("reads a string field of an object payload, as payload->>key did", () => {
    expect(payloadString({ source: "quote_back" }, "source")).toBe("quote_back");
  });

  it("is null for anything payload->>key could not have matched", () => {
    expect(payloadString(null, "kind")).toBeNull();
    expect(payloadString(["kind"], "0")).toBeNull();
    expect(payloadString("role_category_gap", "kind")).toBeNull();
    expect(payloadString({ kind: 1 }, "kind")).toBeNull();
    expect(payloadString({}, "kind")).toBeNull();
  });
});

describe("foldQuoteBackHistory", () => {
  it("keeps the newest quote-back per subject and whether any was dismissed", () => {
    const history = foldQuoteBackHistory([
      { target_kind: "part", target_id: "a", updated_at: "2026-09-01T00:00:00Z", status: "answered", source: "quote_back" },
      { target_kind: "part", target_id: "a", updated_at: new Date("2026-10-01T00:00:00Z"), status: "dismissed", source: "quote_back" },
      { target_kind: "part", target_id: "a", updated_at: "2026-10-10T00:00:00Z", status: "answered", source: null },
      { target_kind: "person", target_id: "b", updated_at: "2026-08-01T00:00:00Z", status: "open", source: "quote_back" },
    ]);
    expect(history.get("part:a")).toEqual({
      target_kind: "part",
      target_id: "a",
      last_follow_up_at: "2026-10-01T00:00:00.000Z",
      retired: true,
    });
    expect(history.get("person:b")?.retired).toBe(false);
    expect(history.size).toBe(2);
  });
});

describe("readSuggestRecords", () => {
  it("selects each sealed field's copy and hands the model the opened values", async () => {
    answer(
      [
        {
          id: "p1",
          name: "stale part",
          name_enc: seal("parts", "name", "The Planner"),
          role_category: "MANAGER",
          description: null,
          description_enc: seal("parts", "description", "keeps lists"),
          summary: "stale summary",
          summary_enc: null,
          frequency: 3,
        },
      ],
      [
        {
          id: "m1",
          name: "stale person",
          name_enc: seal("persons", "name", "Robin"),
          relationship: "stale",
          relationship_enc: seal("persons", "relationship", "friend"),
          summary: null,
          summary_enc: null,
        },
      ],
    );

    const { parts, persons } = await readSuggestRecords(USER_A, deps());

    expect(parts).toEqual([
      { id: "p1", name: "The Planner", role_category: "MANAGER", description: "keeps lists", summary: "stale summary", frequency: 3 },
    ]);
    expect(persons).toEqual([{ id: "m1", name: "Robin", relationship: "friend", summary: null }]);
    const [partQuery, personQuery] = queries();
    for (const col of ["name_enc", "description_enc", "summary_enc"]) expect(partQuery).toContain(col);
    for (const col of ["name_enc", "relationship_enc", "summary_enc"]) expect(personQuery).toContain(col);
  });

  it("reads the plaintext while sealing is off, and stubs without _enc keys still work", async () => {
    answer([{ id: "p1", name: "The Critic", role_category: "MANAGER", description: null, summary: null, frequency: 1 }], []);
    const { parts } = await readSuggestRecords(USER_A, { enabled: false });
    expect(parts[0]?.name).toBe("The Critic");
  });

  it("leaves out a record whose name did not open", async () => {
    answer(
      [{ id: "p1", name: null, name_enc: sealText(KeySet.fromDek(FIXED_DEK, USER_A, 2), { table: "parts", column: "name" }, "x"), role_category: "MANAGER", description: null, summary: null, frequency: 1 }],
      [],
    );
    expect((await readSuggestRecords(USER_A, deps())).parts).toEqual([]);
  });
});

describe("readAskedPrompts", () => {
  it("returns the opened question text", async () => {
    answer([{ text: "stale question", text_enc: seal("prompts", "text", "What does the planner fear?") }]);
    expect(await readAskedPrompts(USER_A, deps())).toEqual(["What does the planner fear?"]);
    expect(queries()[0]).toContain("text_enc");
  });
});

describe("buildCategoryGapPrompt", () => {
  it("matches the sealed payload's kind in memory and skips the sealed questions already asked", async () => {
    answer(
      [{ role_category: "MANAGER", n: 6 }],
      [
        {
          text: "stale",
          text_enc: seal("prompts", "text", CATEGORY_PROMPTS.EXILE[0]!),
          payload: null,
          payload_enc: seal("prompts", "payload", JSON.stringify(categoryGapIntent("EXILE"))),
        },
        // A quote-back is not category history, whatever its text.
        { text: CATEGORY_PROMPTS.EXILE[1], text_enc: null, payload: { source: "quote_back" }, payload_enc: null },
      ],
    );

    const gap = await buildCategoryGapPrompt(USER_A, deps());

    // Six managers and nothing else: EXILE is the first empty category.
    expect(gap?.intent).toEqual(categoryGapIntent("EXILE"));
    expect(gap?.text).toBe(CATEGORY_PROMPTS.EXILE[1]);
    const gapQuery = queries()[1]!;
    expect(gapQuery).toContain("payload_enc");
    expect(gapQuery).toContain("text_enc");
    expect(gapQuery).not.toContain("->>");
  });
});

describe("buildQuoteBackPrompt", () => {
  const day = 24 * 60 * 60 * 1000;
  const SEALED_TRANSCRIPT = "Every Sunday night the planner rewrites the whole week before I can rest.";
  const SEALED_ANCHOR = "the planner rewrites the whole week";
  const STORED_TRANSCRIPT = "On Sundays the list keeps growing until midnight.";
  const STORED_ANCHOR = "the list keeps growing";
  const parts = [{ id: "p1", name: "The Planner", role_category: "MANAGER", description: null, summary: null, frequency: 3 }];

  /** An appearance whose sealed copies differ from its stored plaintext, as a decoy does. */
  const appearance = (entryId: string, ageDays: number, stored: { transcript: string | null; anchor: string | null }) => ({
    subjectId: "p1",
    subjectKind: "part",
    subjectName: "stale name",
    subjectName_enc: seal("parts", "name", "The Planner"),
    entryId,
    transcript: stored.transcript,
    transcript_enc: seal("entries", "transcript", SEALED_TRANSCRIPT),
    anchor: stored.anchor,
    anchor_enc: seal("entry_parts", "quote", SEALED_ANCHOR),
    createdAt: new Date(Date.now() - ageDays * day).toISOString(),
  });

  it("selects on the opened values and quotes the stored plaintext, never the opened copy", async () => {
    const stored = { transcript: STORED_TRANSCRIPT, anchor: STORED_ANCHOR };
    answer([appearance("e1", 40, stored), appearance("e2", 30, stored), appearance("e3", 20, stored)], [], []);

    const selection = await buildQuoteBackPrompt(USER_A, parts, "e-current", deps());

    expect(selection?.subject).toEqual({ kind: "part", id: "p1", name: "The Planner" });
    // Decision 031: prompts.payload is plaintext, so its snippet comes from the stored plaintext.
    expect(selection?.quotedSnippet).toBe(STORED_ANCHOR);
    expect(JSON.stringify(selection)).not.toContain("rewrites");
    const [partQuery, personQuery, historyQuery] = queries();
    for (const q of [partQuery, personQuery]) {
      expect(q).toContain("transcript_enc is not null");
      expect(q).toContain(`"subjectName_enc"`);
    }
    expect(partQuery).toContain("quote_enc");
    expect(personQuery).toContain("context_enc");
    // Quote-back history is picked by prompts.source (GOO-1031 PR2): no payload is read or opened.
    expect(historyQuery).toContain("source = ");
    expect(historyQuery).not.toContain("payload");
  });

  it("writes no quote-back when the chosen appearance is sealed-only, rather than quote the opened text", async () => {
    const none = { transcript: null, anchor: null };
    answer([appearance("e1", 40, none), appearance("e2", 30, none), appearance("e3", 20, none)], [], []);
    expect(await buildQuoteBackPrompt(USER_A, parts, "e-current", deps())).toBeNull();
  });

  it("writes no quote-back when the stored anchor is not in the stored transcript", async () => {
    const stale = { transcript: "stale transcript that does not hold the anchor", anchor: "stale anchor" };
    answer([appearance("e1", 40, stale), appearance("e2", 30, stale), appearance("e3", 20, stale)], [], []);
    expect(await buildQuoteBackPrompt(USER_A, parts, "e-current", deps())).toBeNull();
  });

  it("quotes the same snippet as before while sealing is off", async () => {
    const plain = (entryId: string, ageDays: number) => ({
      ...appearance(entryId, ageDays, { transcript: SEALED_TRANSCRIPT, anchor: SEALED_ANCHOR }),
      subjectName: "The Planner",
      subjectName_enc: null,
      transcript_enc: null,
      anchor_enc: null,
    });
    answer([plain("e1", 40), plain("e2", 30), plain("e3", 20)], [], []);
    const selection = await buildQuoteBackPrompt(USER_A, parts, "e-current", { enabled: false });
    expect(selection?.quotedSnippet).toBe(SEALED_ANCHOR);
    expect(selection?.sourceEntryId).toBe("e3");
  });
});

describe("storedQuote", () => {
  it("is transcriptQuote over the stored plaintext", () => {
    expect(storedQuote({ transcript: "On Sundays the list keeps growing.", anchor: "THE LIST keeps growing" })).toBe(
      "the list keeps growing",
    );
  });

  it("is null when either value is not stored as plaintext", () => {
    expect(storedQuote({ transcript: null, anchor: "the list keeps growing" })).toBeNull();
    expect(storedQuote({ transcript: "On Sundays the list keeps growing.", anchor: null })).toBeNull();
  });

  it("is null when the stored transcript carries a crisis signal", () => {
    expect(storedQuote({ transcript: "the list keeps growing and I want to kill myself", anchor: "the list keeps growing" })).toBeNull();
  });
});
