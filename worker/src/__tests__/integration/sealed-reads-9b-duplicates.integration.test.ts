import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { seal, sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { parseVectorLiteral } from "../../embedding-cache.ts";
import { embeddingColumns } from "../../embedding-width.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import { sealUser } from "../../sealing/sealer.ts";
import {
  loadDupParts,
  replaceOpenPartDisambiguations,
  withdrawIneligibleOpenPrompts,
} from "../../stages/detect-duplicates.ts";
import {
  deleteOrphanGuardPrompts,
  loadDupPeople,
  replaceOpenPersonDisambiguations,
} from "../../stages/detect-person-duplicates.ts";
import { ANALYZE_USER_LABEL_SOURCE, RELATIONSHIP_GUARD_SOURCE } from "../../stages/types.ts";
import { encodeHalfvec, halfRound } from "../../vector-search.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";
import { loadNameKeys } from "../../sealing/name-keys.ts";

/**
 * Decision 031 step 9b (GOO-1120): the duplicate stages open what the sealer wrote: the parts and
 * people they compare, and the cached vectors. Which questions are theirs reads prompts.source
 * (GOO-1031 PR2), which the fill trigger sets from the payload as written: a sealed payload that
 * says otherwise no longer decides.
 *
 * As in sealed-reads-9b.integration.test.ts, a value's `_enc` is rewritten under `app.seal_only`
 * to a value its plaintext column does not hold, so a reader that returns it read the sealed copy.
 * Synthetic names only.
 */

describeDb("sealed reads (9b): the duplicate stages open sealed values", () => {
  let fx: Fixture;
  let keyring: Keyring;

  const withKeys = () => ({ enabled: true, keysFor: (id: string, v: number) => keyring.keysFor(id, v) });
  const off = { enabled: false };

  /** Rewrite one row's sealed copy of `column` to `bytes` (sealed here), leaving the plaintext. */
  async function sealOnlyBytes(table: SealedTableName, column: string, id: string, bytes: Uint8Array): Promise<void> {
    const keys = await keyring.currentKeys(fx.userId);
    const sealed = seal(keys, { table, column }, bytes);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${sealed} where id = ${id} and user_id = ${fx.userId}`;
    });
  }

  /** Rewrite one row's sealed copy of `column` to `text`, leaving the plaintext as it was. */
  async function sealOnly(table: SealedTableName, column: string, id: string, text: string): Promise<void> {
    const keys = await keyring.currentKeys(fx.userId);
    const sealed = sealText(keys, { table, column }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${sealed} where id = ${id} and user_id = ${fx.userId}`;
    });
  }

  const vectorOf = (seed: number) =>
    Array.from({ length: embeddingColumns.dimensions }, (_, i) => halfRound(((i % 7) + seed) / 16));

  async function insertPart(name: string, role = "MANAGER"): Promise<string> {
    const id = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, created_at, updated_at)
      values (${id}, ${fx.userId}, ${name}, public.canonicalize_part_name(${name}), ${role}, 1, now(), now())
    `;
    return id;
  }

  async function insertPerson(name: string, relationship: string | null = null): Promise<string> {
    const id = randomUUID();
    await sql`
      insert into public.persons (id, user_id, name, canonical_name, relationship, kind, frequency)
      values (${id}, ${fx.userId}, ${name}, public.canonicalize_part_name(${name}), ${relationship}, 'person', 1)
    `;
    return id;
  }

  async function insertPrompt(kind: "part" | "person", a: string, b: string, payload: object, status = "open") {
    const id = randomUUID();
    await sql`
      insert into public.prompts (id, user_id, type, text, target_kind, target_id, target_id_2, payload, priority, status)
      values (${id}, ${fx.userId}, 'disambiguate', 'synthetic', ${kind}, ${a}, ${b},
              ${JSON.stringify(payload)}::text::jsonb, 4, ${status})
    `;
    return id;
  }

  const promptExists = async (id: string) =>
    (await sql`select 1 from public.prompts where id = ${id}`).length === 1;

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
  });

  afterEach(async () => {
    await teardown(fx);
  });

  it("loadDupParts opens the part's text and its cached vector", async () => {
    const id = await insertPart("Plain Planner");
    await insertPart("Plain Organizer");
    await sql`
      update public.parts
         set description = 'plain description',
             ${sql(embeddingColumns.vector)} = ${`[${vectorOf(0).join(",")}]`}::extensions.halfvec
       where id = ${id}
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", id, "Sealed Planner");
    await sealOnly("parts", "description", id, "sealed description");
    await sealOnlyBytes("parts", embeddingColumns.vector, id, encodeHalfvec(vectorOf(3)));

    const sealedRead = (await loadDupParts(fx.userId, withKeys())).find((p) => p.id === id);
    expect(sealedRead).toMatchObject({ name: "Sealed Planner", description: "sealed description" });
    expect(parseVectorLiteral(sealedRead?.embedding ?? null)).toEqual(vectorOf(3));
    expect(sealedRead).not.toHaveProperty("name_enc");

    const plainRead = (await loadDupParts(fx.userId, off)).find((p) => p.id === id);
    expect(plainRead).toMatchObject({ name: "Plain Planner", description: "plain description" });
    expect(parseVectorLiteral(plainRead?.embedding ?? null)).toEqual(vectorOf(0));
  });

  it("withdrawIneligibleOpenPrompts judges the opened part text", async () => {
    const a = await insertPart("The Planner");
    const b = await insertPart("The Organizer");
    const q = await insertPrompt("part", a, b, { confidence: 0.7 });
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "description", b, "wants to hurt myself when the plan fails");

    expect(await withdrawIneligibleOpenPrompts(sql, fx.userId, off)).toBe(0);
    expect(await promptExists(q)).toBe(true);
    expect(await withdrawIneligibleOpenPrompts(sql, fx.userId, withKeys())).toBe(1);
    expect(await promptExists(q)).toBe(false);
  });

  it("replaceOpenPartDisambiguations goes by prompts.source, not the sealed payload", async () => {
    const a = await insertPart("The Planner");
    const b = await insertPart("The Organizer");
    const c = await insertPart("The Archivist");
    const analyze = await insertPrompt("part", a, b, { source: ANALYZE_USER_LABEL_SOURCE });
    const mine = await insertPrompt("part", a, c, { confidence: 0.7 });
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("prompts", "payload", analyze, JSON.stringify({ confidence: 0.7 }));
    await sealOnly("prompts", "payload", mine, JSON.stringify({ source: ANALYZE_USER_LABEL_SOURCE }));

    const keys = await loadNameKeys(fx.userId, { enabled: true, keyring });
    try {
      await sql.begin((tx) => replaceOpenPartDisambiguations(tx, fx.userId, [], randomUUID(), withKeys(), keys));
    } finally {
      keys.release();
    }
    expect(await promptExists(analyze)).toBe(true);
    expect(await promptExists(mine)).toBe(false);
  });

  it("loadDupPeople opens name and relationship", async () => {
    const id = await insertPerson("Plain Avery", "plain relationship");
    await insertPerson("Plain Blake");
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("persons", "name", id, "Sealed Avery");
    await sealOnly("persons", "relationship", id, "sibling");

    expect((await loadDupPeople(fx.userId, withKeys())).find((p) => p.id === id)).toMatchObject({
      name: "Sealed Avery",
      relationship: "sibling",
    });
    expect((await loadDupPeople(fx.userId, off)).find((p) => p.id === id)).toMatchObject({
      name: "Plain Avery",
      relationship: "plain relationship",
    });
  });

  it("deleteOrphanGuardPrompts goes by prompts.source, not the sealed payload", async () => {
    const a = await insertPerson("Avery");
    const guard = await insertPrompt("person", a, randomUUID(), { source: RELATIONSHIP_GUARD_SOURCE });
    const other = await insertPrompt("person", randomUUID(), a, { confidence: 0.7 });
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("prompts", "payload", guard, JSON.stringify({ confidence: 0.7 }));
    await sealOnly("prompts", "payload", other, JSON.stringify({ source: RELATIONSHIP_GUARD_SOURCE }));

    await deleteOrphanGuardPrompts(sql, fx.userId);
    expect(await promptExists(guard)).toBe(false);
    expect(await promptExists(other)).toBe(true);
  });

  it("replaceOpenPersonDisambiguations goes by prompts.source, not the sealed payload", async () => {
    const a = await insertPerson("Avery");
    const b = await insertPerson("Blake");
    const c = await insertPerson("Casey");
    const guard = await insertPrompt("person", a, b, { source: RELATIONSHIP_GUARD_SOURCE });
    const mine = await insertPrompt("person", a, c, { confidence: 0.7 });
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("prompts", "payload", guard, JSON.stringify({ confidence: 0.7 }));
    await sealOnly("prompts", "payload", mine, JSON.stringify({ source: RELATIONSHIP_GUARD_SOURCE }));

    const keys = await loadNameKeys(fx.userId, { enabled: true, keyring });
    try {
      await sql.begin((tx) => replaceOpenPersonDisambiguations(tx, fx.userId, [], randomUUID(), keys));
    } finally {
      keys.release();
    }
    expect(await promptExists(guard)).toBe(true);
    expect(await promptExists(mine)).toBe(false);
  });
});
