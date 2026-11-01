import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { seal, sealText } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { encodeHalfvec } from "../vector-search.ts";
import { FIXED_DEK, USER_A } from "./crypto/fakes.ts";

vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import { sql } from "../db.ts";
import { loadNameKeys } from "../sealing/name-keys.ts";
import {
  loadDupParts,
  replaceOpenPartDisambiguations,
  withdrawIneligibleOpenPrompts,
} from "../stages/detect-duplicates.ts";
import {
  deleteOrphanGuardPrompts,
  loadDupPeople,
  replaceOpenPersonDisambiguations,
  type ConfirmedPersonPair,
  type LoadedDupPerson,
} from "../stages/detect-person-duplicates.ts";
import { ANALYZE_USER_LABEL_SOURCE, RELATIONSHIP_GUARD_SOURCE } from "../stages/types.ts";

/**
 * Decision 031 step 9b (GOO-1120): both duplicate stages read the opened values, never only the
 * plaintext columns: the parts and people they compare, and their cached vectors. Which questions
 * are theirs reads prompts.source (GOO-1031 PR2), never the sealed payload. Synthetic names only.
 */

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const withKeys = { enabled: true, keysFor: async () => keys };
/** The prompt writers' keys, off: they insert plaintext, as before goodparts-cje. */
const noPromptKeys = await loadNameKeys(USER_A, { enabled: false });
const text = (table: string, column: string, value: string) => sealText(keys, { table, column }, value);
const json = (table: string, column: string, value: unknown) => text(table, column, JSON.stringify(value));

interface Recorded {
  readonly queries: string[];
  readonly deleted: string[][];
}

/**
 * A postgres.js stand-in: a tagged call records its text and answers from `respond`; a plain call
 * (`tx(ids)`) is the list it was given, which a delete records.
 */
function fakeDb(respond: (query: string) => unknown[]): { db: any; rec: Recorded } {
  const rec: Recorded = { queries: [], deleted: [] };
  const db = (first: unknown, ...values: unknown[]) => {
    if (!Array.isArray(first) || !("raw" in (first as object))) return first;
    const query = (first as unknown as TemplateStringsArray).join("?");
    rec.queries.push(query);
    if (/^\s*delete\b/.test(query)) {
      const ids = values.find(Array.isArray);
      if (ids) rec.deleted.push(ids as string[]);
      return Promise.resolve([]);
    }
    return Promise.resolve(respond(query));
  };
  return { db, rec };
}

beforeEach(() => vi.clearAllMocks());

describe("loadDupParts", () => {
  const plainRow = {
    id: "p1",
    name: "plain name",
    canonical_name: "plain_name",
    role_category: "MANAGER",
    description: "plain description",
    frequency: 2,
    summary: null,
    name_aliases: ["plain alias"],
    beliefs: null,
    triggers: null,
    embedding: "[0.25,0.5]",
    embedding_hash: "h",
  };

  function install(row: Record<string, unknown>): string[] {
    const queries: string[] = [];
    (sql as unknown as Mock).mockImplementation((first: unknown) => {
      if (!Array.isArray(first)) return first;
      queries.push((first as unknown as TemplateStringsArray).join("?"));
      return Promise.resolve([row]);
    });
    return queries;
  }

  it("selects each sealed column's copy and returns the opened values", async () => {
    const queries = install({
      ...plainRow,
      name_enc: text("parts", "name", "sealed name"),
      description_enc: text("parts", "description", "sealed description"),
      name_aliases_enc: json("parts", "name_aliases", ["sealed alias"]),
      embedding_enc: seal(keys, { table: "parts", column: "embedding_1024" }, encodeHalfvec([0.75, -0.5])),
    });
    const [part] = await loadDupParts(USER_A, withKeys);
    for (const column of ["name", "description", "summary", "name_aliases", "beliefs", "triggers"]) {
      expect(queries[0]).toContain(`${column}_enc`);
    }
    expect(part).toMatchObject({
      name: "sealed name",
      description: "sealed description",
      name_aliases: ["sealed alias"],
      embedding: "[0.75,-0.5]",
      embedding_hash: "h",
    });
    expect(part).not.toHaveProperty("name_enc");
    expect(part).not.toHaveProperty("embedding_enc");
  });

  it("reads the plaintext while sealing is off, and for a vector that does not open", async () => {
    install({ ...plainRow, name_enc: text("parts", "name", "sealed name") });
    const [off] = await loadDupParts(USER_A, { enabled: false });
    expect(off).toMatchObject({ name: "plain name", embedding: "[0.25,0.5]" });

    install({ ...plainRow, embedding_enc: seal(keys, { table: "persons", column: "embedding_1024" }, encodeHalfvec([1])) });
    const [wrongColumn] = await loadDupParts(USER_A, withKeys);
    expect(wrongColumn?.embedding).toBe("[0.25,0.5]");
  });
});

describe("loadDupPeople", () => {
  it("opens name, relationship and the cached vector", async () => {
    const queries: string[] = [];
    (sql as unknown as Mock).mockImplementation((first: unknown) => {
      if (!Array.isArray(first)) return first;
      queries.push((first as unknown as TemplateStringsArray).join("?"));
      return Promise.resolve([
        {
          id: "x1",
          name: "plain",
          name_enc: text("persons", "name", "Avery Lane (EXILE)"),
          relationship: "plain relationship",
          relationship_enc: text("persons", "relationship", "sibling"),
          frequency: 1,
          embedding: null,
          embedding_enc: seal(keys, { table: "persons", column: "embedding_1024" }, encodeHalfvec([0.5])),
          embedding_hash: null,
        },
      ]);
    });
    const [person] = await loadDupPeople(USER_A, withKeys);
    expect(queries[0]).toContain("name_enc");
    expect(queries[0]).toContain("relationship_enc");
    // GOO-1129: the canonical the matching reads is the opened name's, as canonicalize_part_name
    // gives it; the stored canonical_name is not read at all.
    expect(queries[0]).not.toContain("canonical_name");
    expect(person).toMatchObject({ name: "Avery Lane (EXILE)", canonical_name: "avery_lane", relationship: "sibling", embedding: "[0.5]" });
  });
});

describe("withdrawIneligibleOpenPrompts", () => {
  const side = (prefix: "a" | "b", name: string) => ({
    [`${prefix}_role_category`]: "MANAGER",
    [`${prefix}_name`]: name,
    [`${prefix}_description`]: null,
    [`${prefix}_summary`]: null,
    [`${prefix}_name_aliases`]: null,
    [`${prefix}_beliefs`]: null,
    [`${prefix}_triggers`]: null,
  });

  it("judges the opened part text, and whose prompt it is by prompts.source", async () => {
    const rows = [
      // Plaintext benign; the sealed name is crisis-adjacent, so the pair is withdrawn.
      { id: "q1", source: null, ...side("a", "The Planner"), ...side("b", "The Organizer"),
        b_name_enc: text("parts", "name", "The Self-Harm Urge") },
      // The same, but analyze asked it: not this stage's to withdraw.
      { id: "q2", source: ANALYZE_USER_LABEL_SOURCE, ...side("a", "The Planner"), ...side("b", "The Organizer"),
        b_name_enc: text("parts", "name", "The Self-Harm Urge") },
      { id: "q3", source: null, ...side("a", "The Planner"), ...side("b", "The Organizer") },
    ];
    const { db, rec } = fakeDb(() => rows);
    expect(await withdrawIneligibleOpenPrompts(db, USER_A, withKeys)).toBe(1);
    expect(rec.queries[0]).toContain("a.name_enc as a_name_enc");
    expect(rec.queries[0]).toContain("q.source");
    expect(rec.queries[0]).not.toContain("payload");
    expect(rec.deleted).toEqual([["q1"]]);
  });
});

describe("replaceOpenPartDisambiguations", () => {
  it("deletes the open prompts whose source is not analyze's in one statement, opening no payload", async () => {
    const values: unknown[][] = [];
    const { db: inner, rec } = fakeDb(() => []);
    const db = (first: unknown, ...rest: unknown[]) => {
      if (Array.isArray(first) && "raw" in (first as object)) values.push(rest);
      return inner(first, ...rest);
    };
    await replaceOpenPartDisambiguations(db, USER_A, [], "e1", withKeys, noPromptKeys);
    // GOO-1131: no read of the open set before the delete, so nothing can land in between.
    expect(rec.queries[0]).toMatch(/^\s*delete from public\.prompts/);
    expect(rec.queries[0]).toContain("target_kind = 'part'");
    expect(rec.queries[0]).toContain("source is distinct from ?");
    expect(values[0]).toContain(ANALYZE_USER_LABEL_SOURCE);
    expect(rec.queries.some((q) => /select id, source from public\.prompts/.test(q))).toBe(false);
    expect(rec.queries.join(" ")).not.toContain("payload_enc");
  });
});

describe("person prompts", () => {
  const person = (id: string, name: string): LoadedDupPerson =>
    ({ id, name, stored_name: name, canonical_name: name.toLowerCase(), relationship: null, frequency: 1, embedding: null, embedding_hash: null });
  it("deleteOrphanGuardPrompts deletes only orphans whose source is the guard's", async () => {
    const { db, rec } = fakeDb(() => [
      { id: "guard", source: RELATIONSHIP_GUARD_SOURCE },
      { id: "other", source: null },
    ]);
    await deleteOrphanGuardPrompts(db, USER_A);
    expect(rec.queries[0]).toContain("q.source");
    expect(rec.queries[0]).not.toContain("payload");
    expect(rec.deleted).toEqual([["guard"]]);
  });

  it("replaceOpenPersonDisambiguations keeps guard prompts by source and does not ask their pair again", async () => {
    const { db, rec } = fakeDb((q) =>
      q.includes("source\n") || q.includes(", source")
        ? [
            { id: "guard", status: "dismissed", targetId: "x1", targetId2: "x2", source: RELATIONSHIP_GUARD_SOURCE },
            { id: "open-guard", status: "open", targetId: "x3", targetId2: "x4", source: RELATIONSHIP_GUARD_SOURCE },
            { id: "mine", status: "open", targetId: "x5", targetId2: "x6", source: null },
          ]
        : [],
    );
    const confirmed: ConfirmedPersonPair[] = [
      { a: person("x2", "Avery"), b: person("x1", "Ave"), confidence: 0.9, reason: "synthetic" },
      { a: person("x7", "Blake"), b: person("x8", "Blake B"), confidence: 0.9, reason: "synthetic" },
    ];
    await replaceOpenPersonDisambiguations(db, USER_A, confirmed, "e1", noPromptKeys);
    expect(rec.deleted).toEqual([["mine"]]);
    const inserts = rec.queries.filter((q) => q.includes("insert into public.prompts"));
    expect(inserts).toHaveLength(1);
  });
});
