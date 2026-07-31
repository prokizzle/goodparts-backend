import { sql } from "./db.ts";
import { toVectorLiteral } from "./llm.ts";

/**
 * Retrieval by meaning over a user's own entries — the read side the schema anticipated.
 *
 * `20260621000001_init_schema.sql:79` documents the intended shape above the HNSW index:
 *
 *   Filtered ANN: WHERE user_id = $1 ORDER BY embedding <=> $2
 *   (set hnsw.iterative_scan = strict_order)
 *
 * This is that query. It exists because recency is a poor proxy for relevance in a
 * journal: a dynamic that last surfaced three months ago is invisible to a
 * `order by created_at desc limit 10` window, and surfacing exactly those recurrences is
 * the product's whole point.
 */

export interface SimilarEntryRow {
  id: string;
  summary: string | null;
  themes: string[] | null;
  created_at: Date | string | null;
}

/**
 * Entries closest in meaning to `embedding`, excluding ids the caller already has.
 *
 * On `hnsw.iterative_scan`: for realistic per-user volumes the planner filters on
 * user_id with the B-tree and exact-sorts the (small) remainder, which is both correct
 * and free of ANN recall loss. But if it ever does choose the HNSW index, a filtered ANN
 * scan can return FEWER than `limit` rows — it exhausts its candidate list post-filter —
 * and quietly under-returning is the failure the schema comment was warning about. The
 * GUC costs one transaction and removes that whole class of surprise, so it is set rather
 * than assumed unnecessary.
 *
 * Returns [] rather than throwing on any failure: every caller is a best-effort stage and
 * degrades to its non-similarity behaviour.
 */
export async function retrieveSimilarEntries(
  userId: string,
  embedding: number[],
  excludeIds: string[],
  limit: number,
): Promise<SimilarEntryRow[]> {
  if (embedding.length === 0 || limit <= 0) return [];
  const literal = toVectorLiteral(embedding);
  // `not (id = any($ids))` rather than `not in (...)`: postgres.js binds the array as a
  // single parameter, and an EMPTY array is valid here — it serialises to '{}'::uuid[],
  // `id = any('{}')` is false, and the negation admits every row. An earlier version
  // substituted [""] as an empty sentinel, which is not a uuid and made the whole query
  // raise 22P02 whenever a caller passed no exclusions; the catch below then reported it
  // as "no similar entries". Pass the array through untouched.

  try {
    return await sql.begin(async (tx) => {
      await tx`set local hnsw.iterative_scan = strict_order`;
      return tx<SimilarEntryRow[]>`
        select id, summary, themes, created_at
          from public.entries
         where user_id = ${userId}
           and status = 'enriched'
           and embedding is not null
           and summary is not null
           and not (id = any(${excludeIds}::uuid[]))
         order by embedding <=> ${literal}::extensions.halfvec(1536)
         limit ${limit}
      `;
    });
  } catch (err) {
    console.warn("retrieveSimilarEntries failed (non-fatal), continuing without similarity", err);
    return [];
  }
}
