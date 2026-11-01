import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { embeddingColumns } from "../../embedding-width.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import { sealUser } from "../../sealing/sealer.ts";
import {
  loadDupParts,
  loadPartCanonicals,
  replaceOpenPartDisambiguations,
  writeCachedEmbedding,
  type DupPart,
  type LoadedDupPart,
} from "../../stages/detect-duplicates.ts";
import { upsertRelationships } from "../../stages/map-relationships.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";
import { loadNameKeys } from "../../sealing/name-keys.ts";

/**
 * Decision 031 step 10, PR 1 (parts), against the real seal guard:
 *
 * - GOO-1128: embedParts' cache write is fenced on the sealed description the run read. A changed
 *   description (rule A nulls its `_enc`) or a reseal blocks the write, and a row read unsealed is
 *   skipped.
 * - GOO-1129: the parts sites match on opened names. As in sealed-reads-9b.integration.test.ts, a
 *   name's `_enc` is rewritten under `app.seal_only` to text its plaintext does not hold, so a site
 *   that matches it read the sealed copy. Synthetic names only.
 */

describeDb("step 10 parts: the cache fence and the opened-name matches (real database)", () => {
  let fx: Fixture;
  let keyring: Keyring;

  const withKeys = () => ({ enabled: true, keysFor: (id: string, v: number) => keyring.keysFor(id, v) });
  const vector = () => Array.from({ length: embeddingColumns.dimensions }, (_, i) => (i === 0 ? 1 : 0));

  /** Rewrite one row's sealed copy of `column` to `text`, leaving the plaintext as it was. */
  async function sealOnly(table: SealedTableName, column: string, id: string, text: string): Promise<void> {
    const keys = await keyring.currentKeys(fx.userId);
    const sealed = sealText(keys, { table, column }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${sealed} where id = ${id} and user_id = ${fx.userId}`;
    });
  }

  async function insertPart(name: string, description: string | null = null): Promise<string> {
    const id = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, description)
      values (${id}, ${fx.userId}, ${name}, public.canonicalize_part_name(${name}), 'MANAGER', 1, ${description})
    `;
    return id;
  }

  const cachedVector = async (id: string) =>
    (await sql`select ${sql(embeddingColumns.vector)} as v from public.parts where id = ${id}`)[0]?.v ?? null;

  const read = async (id: string): Promise<DupPart> => (await loadDupParts(fx.userId, withKeys())).find((p) => p.id === id)!;

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
  });

  afterEach(async () => {
    await sql`delete from public.prompts where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  it("writes the vector while the sealed description is the one the run read (control)", async () => {
    const id = await insertPart("Plain Planner", "keeps the lists");
    await sealUser(sql, keyring, fx.userId);
    const part = await read(id);
    expect(part.description_enc).toBeInstanceOf(Uint8Array);

    expect(await writeCachedEmbedding(sql, fx.userId, part, vector(), "h")).toBe(true);
    expect(await cachedVector(id)).not.toBeNull();
  });

  it("blocks the write once the description changed after the read", async () => {
    const id = await insertPart("Plain Planner", "keeps the lists");
    await sealUser(sql, keyring, fx.userId);
    const part = await read(id);

    await sql`update public.parts set description = 'keeps other lists' where id = ${id}`;
    const [after] = await sql`select description_enc from public.parts where id = ${id}`;
    expect(after?.description_enc).toBeNull();

    await writeCachedEmbedding(sql, fx.userId, part, vector(), "h");
    expect(await cachedVector(id)).toBeNull();
  });

  it("blocks the write once the description was cleared and resealed after the read", async () => {
    const id = await insertPart("Plain Planner", "keeps the lists");
    await sealUser(sql, keyring, fx.userId);
    const part = await read(id);

    await sql`update public.parts set description = null where id = ${id}`;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "description", id, "keeps the lists");

    await writeCachedEmbedding(sql, fx.userId, part, vector(), "h");
    expect(await cachedVector(id)).toBeNull();
  });

  it("skips the write for a row read before it was sealed", async () => {
    const id = await insertPart("Plain Planner", "keeps the lists");
    const part = await read(id);
    expect(part.description_enc).toBeNull();

    expect(await writeCachedEmbedding(sql, fx.userId, part, vector(), "h")).toBe(false);
    expect(await cachedVector(id)).toBeNull();
  });

  it("loadDupParts and loadPartCanonicals canonicalize the opened name", async () => {
    const id = await insertPart("Plain Planner");
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", id, "The Sealed Keeper (MANAGER)");

    expect((await read(id)).canonical_name).toBe("the_sealed_keeper");
    expect(await loadPartCanonicals(sql, fx.userId, withKeys())).toEqual([{ id, canonical_name: "the_sealed_keeper" }]);
    expect(await loadPartCanonicals(sql, fx.userId, { enabled: false })).toEqual([{ id, canonical_name: "plain_planner" }]);
  });

  it("map-relationships resolves the parts by their opened names", async () => {
    const source = await insertPart("Plain Alpha");
    const target = await insertPart("Plain Beta");
    const decoy = await insertPart("The Watcher");
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", source, "The Watcher");
    await sealOnly("parts", "name", target, "The Mender");
    await sealOnly("parts", "name", decoy, "Plain Gamma");

    const rels = [{ sourceName: "the watcher", targetName: "The Mender", type: "protective", strength: 0.7 }];
    await sql.begin((tx) => upsertRelationships(tx, fx.userId, randomUUID(), rels, withKeys()));

    const edges = await sql`select source_part_id, target_part_id from public.part_relationships where user_id = ${fx.userId}`;
    expect(edges).toEqual([{ source_part_id: source, target_part_id: target }]);
  });

  it("the merge-name collision check reads the third part's opened name", async () => {
    const a = await insertPart("The Planner");
    const b = await insertPart("The Organizer");
    const c = await insertPart("Plain Gamma");
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", c, "The Keeper");
    const pair = (id: string, name: string) => ({ id, name, stored_name: name }) as LoadedDupPart;
    const confirmed = [{ a: pair(a, "The Planner"), b: pair(b, "The Organizer"), suggestedName: "the keeper", confidence: 0.9, reason: "same" }];

    const keys = await loadNameKeys(fx.userId, { enabled: true, keyring });
    try {
      await sql.begin((tx) => replaceOpenPartDisambiguations(tx, fx.userId, confirmed, randomUUID(), withKeys(), keys));
    } finally {
      keys.release();
    }
    const [prompt] = await sql`select payload from public.prompts where user_id = ${fx.userId} and type = 'disambiguate'`;
    expect(prompt?.payload).not.toHaveProperty("suggestedName");
  });
});
