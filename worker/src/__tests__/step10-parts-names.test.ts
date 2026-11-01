import { beforeEach, describe, expect, it, vi } from "vitest";
import { sealText } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { FIXED_DEK, USER_A } from "./crypto/fakes.ts";

/** Each query takes the next queued result; `sql(x)` (a fragment, not a template) takes none. */
const h = vi.hoisted(() => ({ results: [] as unknown[][], queries: [] as { text: string; values: unknown[] }[] }));

vi.mock("../db.ts", () => ({
  sql: vi.fn(async (strings: TemplateStringsArray | unknown, ...values: unknown[]) => {
    if (!Array.isArray(strings) || !("raw" in strings)) return strings;
    h.queries.push({ text: strings.join("?"), values });
    return h.results.shift() ?? [];
  }),
}));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import { sql } from "../db.ts";
import {
  loadDupParts,
  loadPartCanonicals,
  replaceOpenPartDisambiguations,
  writeCachedEmbedding,
  type ConfirmedPair,
  type LoadedDupPart,
} from "../stages/detect-duplicates.ts";
import { loadRenameParts } from "../stages/detect-rename-candidates.ts";
import { loadNameKeys } from "../sealing/name-keys.ts";
import { partIdsByCanonical, upsertRelationships } from "../stages/map-relationships.ts";

/**
 * Decision 031 step 10, PR 1 (parts): GOO-1128's cache-write fence on the sealed description, and
 * GOO-1129's name matches over opened names, in memory, where SQL matched the stored
 * canonical_name. Synthetic names only.
 */

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const withKeys = { enabled: true, keysFor: async () => keys };
const off = { enabled: false };
/** The prompt writer's keys, off: it inserts plaintext, as before goodparts-cje. */
const noPromptKeys = await loadNameKeys(USER_A, { enabled: false });
const sealName = (value: string) => sealText(keys, { table: "parts", column: "name" }, value);

const db = sql as unknown as (...args: unknown[]) => Promise<unknown[]>;
const texts = () => h.queries.map((q) => q.text);

beforeEach(() => {
  h.results = [];
  h.queries = [];
});

describe("writeCachedEmbedding (GOO-1128)", () => {
  it("fences the write on the sealed description the run read, with no plaintext predicate", async () => {
    const readEnc = Buffer.from([1, 2, 3]);
    expect(await writeCachedEmbedding(db, USER_A, { id: "p1", description: "opened", description_enc: readEnc }, [0.5], "hash")).toBe(true);
    expect(h.queries).toHaveLength(1);
    const [write] = h.queries;
    expect(write!.text).toMatch(/\band description_enc = \?/);
    expect(write!.text).not.toMatch(/\bdescription\s+is\b|\bdescription\s*=/);
    expect(write!.values).toContain(readEnc);
    expect(write!.values).toContain(USER_A);
  });

  it("skips the write for a row whose description was not sealed when read", async () => {
    expect(await writeCachedEmbedding(db, USER_A, { id: "p1", description: "pending", description_enc: null }, [0.5], "hash")).toBe(false);
    expect(h.queries).toHaveLength(0);
  });

  it("fences a part with no description on both copies being null, so name-only parts keep a cached vector", async () => {
    // The sealer seals nothing for a null plaintext, so description_enc stays null for good.
    expect(await writeCachedEmbedding(db, USER_A, { id: "p1", description: null, description_enc: null }, [0.5], "hash")).toBe(true);
    const [write] = h.queries;
    expect(write!.text).toMatch(/\band description is null and description_enc is null\b/);
    expect(write!.values).toContain(USER_A);
  });
});

describe("loadDupParts (GOO-1128, GOO-1129)", () => {
  const row = {
    id: "p1",
    name: "Plain Planner",
    role_category: "MANAGER",
    description: "plain",
    description_enc: Buffer.from([9, 9]),
    frequency: 1,
    summary: null,
    name_aliases: null,
    beliefs: null,
    triggers: null,
    embedding: null,
    embedding_hash: null,
  };

  it("canonicalizes the opened name, keeps the sealed description read, and selects no canonical_name", async () => {
    h.results = [[{ ...row, name_enc: sealName("Sealed Organizer (MANAGER)"), description_enc: null }]];
    const [sealed] = await loadDupParts(USER_A, withKeys);
    expect(sealed).toMatchObject({ name: "Sealed Organizer (MANAGER)", canonical_name: "sealed_organizer" });
    expect(sealed?.description_enc).toBeNull();
    expect(texts()[0]).not.toContain("canonical_name");

    h.results = [[{ ...row, name_enc: null }]];
    const [plain] = await loadDupParts(USER_A, off);
    expect(plain).toMatchObject({ name: "Plain Planner", canonical_name: "plain_planner" });
    expect(plain?.description_enc).toEqual(Buffer.from([9, 9]));
  });
});

describe("loadPartCanonicals (GOO-1129)", () => {
  it("returns every part's canonical over its opened name, oldest first", async () => {
    h.results = [
      [
        { id: "a", name: "Plain Alpha", name_enc: sealName("The Sealed One") },
        { id: "b", name: "Plain Beta", name_enc: null },
      ],
    ];
    expect(await loadPartCanonicals(db, USER_A, withKeys)).toEqual([
      { id: "a", canonical_name: "the_sealed_one" },
      { id: "b", canonical_name: "plain_beta" },
    ]);
    expect(texts()[0]).toMatch(/select id, name, name_enc from public\.parts where user_id = \? order by created_at, id/);
  });
});

describe("replaceOpenPartDisambiguations: the merge-name collision check (GOO-1129)", () => {
  const part = (id: string, name: string) => ({ id, name, stored_name: name }) as LoadedDupPart;
  const pair: ConfirmedPair = {
    a: part("a", "The Planner"),
    b: part("b", "The Organizer"),
    suggestedName: "The Keeper",
    confidence: 0.9,
    reason: "same",
  };
  const payloadOf = () => {
    const insert = h.queries.find((q) => q.text.includes("insert into public.prompts"))!;
    return JSON.parse(insert.values.find((v) => typeof v === "string" && v.startsWith("{")) as string);
  };

  it("drops a suggested name a third part's opened name already holds", async () => {
    h.results = [[], [{ id: "c", name: "Plain Gamma", name_enc: sealName("the keeper") }]];
    await replaceOpenPartDisambiguations(db, USER_A, [pair], "e1", withKeys, noPromptKeys);
    expect(payloadOf()).not.toHaveProperty("suggestedName");
  });

  it("keeps it when only the stale plaintext held it", async () => {
    h.results = [[], [{ id: "c", name: "The Keeper", name_enc: sealName("Plain Gamma") }]];
    await replaceOpenPartDisambiguations(db, USER_A, [pair], "e1", withKeys, noPromptKeys);
    expect(payloadOf()).toMatchObject({ suggestedName: "The Keeper" });
  });
});

describe("map-relationships resolves part ids over opened names (GOO-1129)", () => {
  it("keys each canonical to its oldest part and skips the uncanonicalizable", () => {
    const ids = partIdsByCanonical([
      { id: "old", canonical_name: "critic" },
      { id: "new", canonical_name: "critic" },
      { id: "blank", canonical_name: "" },
    ]);
    expect([...ids]).toEqual([["critic", "old"]]);
  });

  it("reads the roster once and inserts by the ids its opened names give", async () => {
    h.results = [
      [
        { id: "manager", name: "Plain One", name_enc: sealName("The Manager") },
        { id: "critic", name: "The Critic", name_enc: null },
        { id: "decoy", name: "The Manager", name_enc: sealName("Someone Else") },
      ],
      [{ id: "rel" }],
    ];
    const rels = [
      { sourceName: "the manager", targetName: "The Critic (PROTECTOR)", type: "protective", strength: 0.8 },
      { sourceName: "The Manager", targetName: "Nobody", type: "protective", strength: 0.5 },
    ];
    await upsertRelationships(db, USER_A, "e1", rels, withKeys);

    expect(texts().filter((t) => t.includes("from public.parts"))).toHaveLength(1);
    expect(texts().some((t) => t.includes("canonical_name"))).toBe(false);
    const inserts = h.queries.filter((q) => q.text.includes("insert into public.part_relationships"));
    expect(inserts).toHaveLength(1);
    expect(inserts[0]!.values.slice(0, 3)).toEqual([USER_A, "manager", "critic"]);
  });
});

describe("loadRenameParts (GOO-1129)", () => {
  it("canonicalizes the opened name and selects no canonical_name", async () => {
    h.results = [
      [
        {
          id: "p1",
          name: "The Inner Critic",
          name_enc: sealName("Part 2"),
          role_category: "MANAGER",
          description: null,
          description_enc: null,
        },
      ],
    ];
    const [part] = await loadRenameParts(USER_A, withKeys);
    expect(part).toMatchObject({ name: "Part 2", canonical_name: "part_2" });
    expect(texts()[0]).not.toContain("canonical_name");
  });
});
