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
  handOffMessage: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
}));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import { loadLatestTake, loadParts, loadPersons } from "../resynthesis.ts";

/**
 * Decision 031 step 9b (GOO-1120): the resynthesis loaders select each sealed column beside its
 * plaintext and hand the steps the opened value.
 */

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const withKeys = { enabled: true, keysFor: async () => keys };
const ID = "11111111-1111-1111-1111-111111111111";

beforeEach(() => {
  h.rows = [];
  h.queries = [];
});

describe("resynthesis loaders open sealed text", () => {
  it("loadLatestTake opens the transcripts and summary", async () => {
    h.rows = [
      {
        id: "e1",
        transcript: "stale",
        transcript_enc: sealText(keys, { table: "entries", column: "transcript" }, "sealed take"),
        cleaned_transcript: "stale cleaned",
        cleaned_transcript_enc: sealText(keys, { table: "entries", column: "cleaned_transcript" }, "sealed cleaned"),
        summary: null,
        summary_enc: null,
      },
    ];
    const take = await loadLatestTake(USER_A, withKeys);
    expect(h.queries[0]).toMatch(/transcript_enc/);
    expect(h.queries[0]).toMatch(/cleaned_transcript_enc/);
    expect(h.queries[0]).toMatch(/summary_enc/);
    expect(take).toEqual({ id: "e1", transcript: "sealed take", cleaned_transcript: "sealed cleaned", summary: null });
  });

  it("loadLatestTake checks the opened text for a crisis signal, not the stale plaintext", async () => {
    const enc = (column: string, text: string) => sealText(keys, { table: "entries", column }, text);
    h.rows = [
      // The newest take is calm in its plaintext and carries the signal only in its sealed copy.
      { id: "c", transcript: "a calm walk", transcript_enc: enc("transcript", "I want to die"), cleaned_transcript: null, cleaned_transcript_enc: null, summary: null, summary_enc: null },
      { id: "x", transcript: "an older take", transcript_enc: null, cleaned_transcript: null, cleaned_transcript_enc: null, summary: "a walk", summary_enc: null },
    ];
    expect((await loadLatestTake(USER_A, withKeys))?.id).toBe("x");
  });

  it("loadLatestTake reads the plaintext while sealing is off", async () => {
    h.rows = [{ id: "e1", transcript: "plain take", cleaned_transcript: null, summary: null }];
    expect((await loadLatestTake(USER_A))?.transcript).toBe("plain take");
  });

  it("loadParts opens the name and description", async () => {
    h.rows = [
      {
        id: ID,
        user_id: USER_A,
        name: "stale",
        name_enc: sealText(keys, { table: "parts", column: "name" }, "The Planner"),
        role_category: "MANAGER",
        description: null,
        description_enc: sealText(keys, { table: "parts", column: "description" }, "plans ahead"),
        frequency: 2,
      },
    ];
    const [part] = await loadParts(USER_A, [ID], withKeys);
    expect(h.queries[0]).toMatch(/name_enc/);
    expect(h.queries[0]).toMatch(/description_enc/);
    expect(part).toEqual({ id: ID, user_id: USER_A, name: "The Planner", role_category: "MANAGER", description: "plans ahead", frequency: 2 });
  });

  it("loadPersons opens the name and relationship", async () => {
    h.rows = [
      {
        id: ID,
        name: "stale",
        name_enc: sealText(keys, { table: "persons", column: "name" }, "Sam"),
        kind: "person",
        relationship: "stale",
        relationship_enc: sealText(keys, { table: "persons", column: "relationship" }, "sibling"),
        frequency: 1,
      },
    ];
    const [person] = await loadPersons(USER_A, [ID], withKeys);
    expect(h.queries[0]).toMatch(/relationship_enc/);
    expect(person).toEqual({ id: ID, name: "Sam", kind: "person", relationship: "sibling", frequency: 1 });
  });

  it("asks nothing for no ids", async () => {
    expect(await loadParts(USER_A, [])).toEqual([]);
    expect(await loadPersons(USER_A, [])).toEqual([]);
    expect(h.queries).toEqual([]);
  });
});
