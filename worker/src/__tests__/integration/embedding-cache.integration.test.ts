import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { sql } from "../../db.ts";
import { toVectorLiteral } from "../../llm.ts";
import { embedHash, parseVectorLiteral, partEmbedText } from "../../embedding-cache.ts";
import { embeddingColumns } from "../../embedding-width.ts";
import { axisVector, describeDb, seedUser, teardown, VECTOR_COLUMN, VECTOR_DIM, type Fixture } from "./harness.ts";

/** The cache-key column paired with VECTOR_COLUMN at this run's width. */
const HASH_COLUMN = embeddingColumns.hash;

/**
 * The entity embedding cache, round-tripped through Postgres.
 *
 * The cache is a two-sided contract that no unit test spans. `toVectorLiteral` formats a
 * vector on the way in, Postgres stores it as `extensions.halfvec(<width>)` (GOO-874: 1536 or 1024, per route), and
 * `parseVectorLiteral` reads whatever comes back out. Both halves are unit-tested against
 * each other's ASSUMED format; only the database says whether that format is what it
 * actually emits.
 *
 * The consequence of a mismatch is quiet. `parseVectorLiteral` returns null for anything
 * malformed, and null is a cache miss, so the cache would simply never hit — the entity
 * embeddings would be recomputed on every entry and the only symptom would be an
 * AI Gateway bill that grew with usage rather than with new entities.
 *
 * halfvec is also lossy: it stores 16-bit floats, so a value that survives the trip is not
 * necessarily the value that went in. These assert the round-trip to that precision
 * rather than to exact equality, which is the real contract.
 */

let fx: Fixture;
let partId: string;

async function seedPart(name: string, description: string | null): Promise<string> {
  const id = randomUUID();
  await sql`
    insert into public.parts (id, user_id, name, canonical_name, role_category, description, frequency, created_at, updated_at)
    values (${id}, ${fx.userId}, ${name}, ${name.toLowerCase().replace(/\s+/g, "_")},
            'MANAGER', ${description}, 1, now(), now())
  `;
  return id;
}

describeDb("entity embedding cache (real database)", () => {
  beforeAll(async () => {
    fx = await seedUser();
  });
  afterAll(async () => {
    await teardown(fx);
  });
  afterEach(async () => {
    await sql`delete from public.parts where user_id = ${fx.userId}`;
  });

  // The write in detect-duplicates.ts, then the read in its loader. If the literal Postgres
  // returns is not the shape parseVectorLiteral expects, this is where it shows.
  it("round-trips a cached vector through halfvec and back into numbers", async () => {
    partId = await seedPart("The Critic", "harsh inner voice");
    const vector = axisVector(7);
    const hash = embedHash(partEmbedText({ name: "The Critic", description: "harsh inner voice" }));

    await sql`
      update public.parts
         set ${sql(VECTOR_COLUMN)} = ${toVectorLiteral(vector)}::extensions.halfvec,
             ${sql(HASH_COLUMN)} = ${hash}
       where id = ${partId}
    `;

    const [row] = await sql<{ embedding: string | null; embedding_hash: string | null }[]>`
      select ${sql(VECTOR_COLUMN)}::text as embedding, ${sql(HASH_COLUMN)} as embedding_hash from public.parts where id = ${partId}
    `;

    expect(row.embedding_hash).toBe(hash);
    const parsed = parseVectorLiteral(row.embedding);
    expect(parsed).not.toBeNull();
    expect(parsed).toHaveLength(VECTOR_DIM);
    expect(parsed![7]).toBeCloseTo(1, 5);
    expect(parsed![0]).toBeCloseTo(0, 5);
  });

  // halfvec is 16-bit. A fractional value must still survive well enough to compare
  // meaningfully, since these vectors exist only to be cosine-compared.
  it("preserves fractional components to half precision", async () => {
    partId = await seedPart("The Planner", null);
    const vector = new Array<number>(VECTOR_DIM).fill(0);
    vector[0] = 0.5;
    vector[1] = 0.25;
    vector[2] = -0.125;

    await sql`
      update public.parts
         set ${sql(VECTOR_COLUMN)} = ${toVectorLiteral(vector)}::extensions.halfvec
       where id = ${partId}
    `;
    const [row] = await sql<{ embedding: string | null }[]>`
      select ${sql(VECTOR_COLUMN)}::text as embedding from public.parts where id = ${partId}
    `;

    const parsed = parseVectorLiteral(row.embedding);
    expect(parsed![0]).toBeCloseTo(0.5, 3);
    expect(parsed![1]).toBeCloseTo(0.25, 3);
    expect(parsed![2]).toBeCloseTo(-0.125, 3);
  });

  // A part that has never been embedded reads back null, which the cache treats as a miss.
  it("reads an unset embedding as null rather than an empty vector", async () => {
    partId = await seedPart("The Firefighter", null);
    const [row] = await sql<{ embedding: string | null; embedding_hash: string | null }[]>`
      select ${sql(VECTOR_COLUMN)}::text as embedding, ${sql(HASH_COLUMN)} as embedding_hash from public.parts where id = ${partId}
    `;
    expect(row.embedding).toBeNull();
    expect(row.embedding_hash).toBeNull();
    expect(parseVectorLiteral(row.embedding)).toBeNull();
  });

  // The column lock from GOO-334 and 20260730000001 applies to `authenticated`, not to the
  // worker's service role. Asserting the worker can still write these guards against a
  // future tightening that would silently disable the cache — a failed write is swallowed
  // by design (`.catch` reports and continues), so it would only show up as cost.
  it("is writable by the worker's role despite the client-facing column lock", async () => {
    partId = await seedPart("The Exile", null);
    await expect(
      sql`
        update public.parts
           set ${sql(HASH_COLUMN)} = ${embedHash("anything")}
         where id = ${partId}
      `,
    ).resolves.toBeDefined();
  });
});
