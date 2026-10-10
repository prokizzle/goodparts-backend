import { afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { contentHash } from "../../crypto/blind-index.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { sql } from "../../db.ts";
import { embedHash, planEmbeddings } from "../../embedding-cache.ts";
import { embeddingColumns } from "../../embedding-width.ts";
import { keyedHasher, rewriteLegacyHashes } from "../../sealing/embed-hasher.ts";
import { FIXED_DEK } from "../crypto/fakes.ts";
import { axisVector, describeDb, type Fixture, seedUser, teardown, VECTOR_COLUMN } from "./harness.ts";

/**
 * GOO-1027: the duplicate stages rewrite a legacy sha256 cache hash as HMAC(k_hash, text) under
 * the key of the user the stage runs for. claim_anonymous_data can move the part to another
 * account between the plan and the write; the claimer's row must then keep its hash, never one
 * made with the anonymous user's key.
 */

const HASH_COLUMN = embeddingColumns.hash;
const TEXT = "Synthetic Planner";

describeDb("embedding hash rewrite vs a mid-stage re-own", () => {
  let source: Fixture;
  let claimer: Fixture;
  let partId: string;

  beforeEach(async () => {
    source = await seedUser();
    claimer = await seedUser();
    partId = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, ${sql(VECTOR_COLUMN)}, ${sql(HASH_COLUMN)})
      values (${partId}, ${source.userId}, ${TEXT}, 'synthetic_planner', 'MANAGER',
              ${`[${axisVector(2).join(",")}]`}::extensions.halfvec, ${embedHash(TEXT)})
    `;
  });

  afterEach(async () => {
    await teardown(source);
    await teardown(claimer);
  });

  async function planFor(userId: string) {
    const [row] = await sql<{ id: string; embedding: string | null; embedding_hash: string | null }[]>`
      select id, ${sql(VECTOR_COLUMN)}::text as embedding, ${sql(HASH_COLUMN)} as embedding_hash
        from public.parts where id = ${partId}
    `;
    const keys = KeySet.fromDek(FIXED_DEK, userId, 1);
    const plan = planEmbeddings([row as NonNullable<typeof row>], () => TEXT, 10, undefined, keyedHasher(keys));
    return { plan, keyed: contentHash(keys, TEXT) };
  }

  const storedHash = async () =>
    (await sql`select ${sql(HASH_COLUMN)} as h from public.parts where id = ${partId}`)[0]?.h as string | null;

  it("rewrites the legacy hash while the part is still the stage user's", async () => {
    const { plan, keyed } = await planFor(source.userId);
    expect(plan.rehash).toHaveLength(1);
    expect(await rewriteLegacyHashes(sql, "parts", HASH_COLUMN, source.userId, plan.rehash)).toBe(1);
    expect(await storedHash()).toBe(keyed);
  });

  it("leaves a part claimed by another account between the plan and the write alone", async () => {
    const { plan } = await planFor(source.userId);
    expect(plan.rehash).toHaveLength(1);
    // What claim_anonymous_data does to the part: same row, same hash, a new owner.
    await sql`update public.parts set user_id = ${claimer.userId} where id = ${partId}`;
    expect(await rewriteLegacyHashes(sql, "parts", HASH_COLUMN, source.userId, plan.rehash)).toBe(0);
    expect(await storedHash()).toBe(embedHash(TEXT));
  });
});
