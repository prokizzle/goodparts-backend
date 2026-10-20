import { afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { contentHash } from "../../crypto/blind-index.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { sql } from "../../db.ts";
import { partEmbedText, personEmbedText } from "../../embedding-cache.ts";
import { embeddingColumns } from "../../embedding-width.ts";
import { rehashClaimedEmbeddings } from "../../sealing/claim-rehash.ts";
import { FIXED_DEK } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1123, folded into GOO-1132: a claim re-owns the source's parts and persons with their
 * embedding_1024_hash still HMAC(source k_hash, text). Against the real tables, seal_guard
 * included: the hash survives the re-own, and the claim rekey's rehash moves it onto the
 * destination's key. Names here are synthetic.
 */

const HASH_COLUMN = embeddingColumns.hash;
const DEST_DEK = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);

describeDb("claim rekey: embedding hashes move to the destination's key", () => {
  let source: Fixture;
  let claimer: Fixture;
  let sourceKeys: KeySet;
  let destKeys: KeySet;
  const partId = randomUUID();
  const personId = randomUUID();
  const partText = partEmbedText({ name: "The Synthetic Planner", description: "keeps lists" });
  const personText = personEmbedText({ name: "Robin Example", relationship: "friend" });

  beforeEach(async () => {
    source = await seedUser();
    claimer = await seedUser();
    sourceKeys = KeySet.fromDek(FIXED_DEK, source.userId, 1);
    destKeys = KeySet.fromDek(DEST_DEK, claimer.userId, 1);
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, description, ${sql(HASH_COLUMN)})
      values (${partId}, ${source.userId}, 'The Synthetic Planner', 'the_synthetic_planner', 'MANAGER',
              'keeps lists', ${contentHash(sourceKeys, partText)})
    `;
    await sql`
      insert into public.persons (id, user_id, name, canonical_name, kind, relationship, ${sql(HASH_COLUMN)})
      values (${personId}, ${source.userId}, 'Robin Example', 'robin_example', 'person', 'friend',
              ${contentHash(sourceKeys, personText)})
    `;
    // What claim_anonymous_data does to the rows it does not fold: same rows, a new owner.
    await sql`update public.parts set user_id = ${claimer.userId} where id = ${partId}`;
    await sql`update public.persons set user_id = ${claimer.userId} where id = ${personId}`;
  });

  afterEach(async () => {
    await teardown(source);
    await teardown(claimer);
  });

  const hashOf = async (table: "parts" | "persons", id: string) =>
    (await sql`select ${sql(HASH_COLUMN)} as h from ${sql("public")}.${sql(table)} where id = ${id}`)[0]?.h as string | null;

  const deps = () => ({
    sourceKeys: async () => [sourceKeys],
    destinationKeys: async () => destKeys,
    openerDeps: { enabled: false },
  });

  it("keeps the source-keyed hash through the re-own, which is why the rekey must rewrite it", async () => {
    expect(await hashOf("parts", partId)).toBe(contentHash(sourceKeys, partText));
    expect(await hashOf("persons", personId)).toBe(contentHash(sourceKeys, personText));
  });

  it("rewrites both hashes under the destination's key", async () => {
    const result = await rehashClaimedEmbeddings(sql, source.userId, claimer.userId, Number.POSITIVE_INFINITY, deps());

    expect(result).toEqual({ parts: 1, persons: 1, complete: true, failed: [] });
    expect(await hashOf("parts", partId)).toBe(contentHash(destKeys, partText));
    expect(await hashOf("persons", personId)).toBe(contentHash(destKeys, personText));
  });

  it("is a no-op on a second run", async () => {
    await rehashClaimedEmbeddings(sql, source.userId, claimer.userId, Number.POSITIVE_INFINITY, deps());
    expect(await rehashClaimedEmbeddings(sql, source.userId, claimer.userId, Number.POSITIVE_INFINITY, deps())).toEqual({ parts: 0, persons: 0, complete: true, failed: [] });
  });
});
