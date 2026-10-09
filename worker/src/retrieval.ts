import { sql } from "./db.ts";
import { embeddingColumns } from "./embedding-width.ts";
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
  /** GOO-620: the date the writing belongs to, not when GoodParts admitted it: occurred_at for a
   *  dated import, created_at for a take, NULL for an undated import (017:45: never given a
   *  date). Every echo formatter already renders null as undated. Named created_at so GOO-763's
   *  reflect-entry.ts (#626) needs no change; rename once both have merged. */
  created_at: Date | string | null;
}

/** Optional filters on top of the owner, enriched and exclusion rules every caller gets. */
export interface SimilarEntryOptions {
  /** Only entries within this cosine distance of `embedding`, when given (GOO-1005's echoes). */
  maxDistance?: number | null;
  /** Only takes, never imports, when true (GOO-1005: imports are not insight evidence). */
  takesOnly?: boolean;
  /** Also admit an entry dated exactly at `before`, when true (GOO-1005: synthesize's echoes are
   *  "at least" similarMinAgeDays older). Off by default: reflect-entry's EARLIER ENTRIES stay strict. */
  beforeInclusive?: boolean;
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
  /** Only entries whose effective date is before this, when given (reflect-entry's EARLIER ENTRIES). */
  before: Date | null = null,
  options: SimilarEntryOptions = {},
): Promise<SimilarEntryRow[]> {
  if (embedding.length === 0 || limit <= 0) return [];
  const literal = toVectorLiteral(embedding);
  // The selected width's column (embedding-width.ts): an entry embedded only at the other width
  // is not a candidate, since its vector lives in another model's space.
  const column = embeddingColumns.vector;
  const maxDistance = options.maxDistance ?? null;
  const takesOnly = options.takesOnly === true;
  const beforeInclusive = options.beforeInclusive === true;
  // `not (id = any($ids))` rather than `not in (...)`: postgres.js binds the array as a
  // single parameter, and an EMPTY array is valid here — it serialises to '{}'::uuid[],
  // `id = any('{}')` is false, and the negation admits every row. An earlier version
  // substituted [""] as an empty sentinel, which is not a uuid and made the whole query
  // raise 22P02 whenever a caller passed no exclusions; the catch below then reported it
  // as "no similar entries". Pass the array through untouched.

  try {
    return await sql.begin(async (tx) => {
      await tx`set local hnsw.iterative_scan = strict_order`;
      const vector = tx(column);
      return tx<SimilarEntryRow[]>`
        select id, summary, themes,
               case when source = 'import' and occurred_at is null then null
                    else coalesce(occurred_at, created_at) end as created_at
          from public.entries
         where user_id = ${userId}
           and status = 'enriched'
           -- GOO-1040: an entry being deleted is never an echo or a synthesis input.
           and deleting_at is null
           and ${vector} is not null
           and summary is not null
           and not (id = any(${excludeIds}::uuid[]))
           -- The same written date as the SELECT: an undated import has none, so it is never
           -- counted as earlier than anything (null < x is null, and the row is left out).
           -- beforeInclusive admits the bound itself, by the same expression.
           and (${before}::timestamptz is null
                or (case when source = 'import' and occurred_at is null then null
                         else coalesce(occurred_at, created_at) end) < ${before}::timestamptz
                or (${beforeInclusive}::boolean and (case when source = 'import' and occurred_at is null then null
                         else coalesce(occurred_at, created_at) end) = ${before}::timestamptz))
           and (not ${takesOnly}::boolean or source = 'take')
           and (${maxDistance}::float8 is null
                or (${vector} <=> ${literal}::extensions.halfvec) <= ${maxDistance}::float8)
         order by ${vector} <=> ${literal}::extensions.halfvec
         limit ${limit}
      `;
    });
  } catch (err) {
    console.warn("retrieveSimilarEntries failed (non-fatal), continuing without similarity", err);
    return [];
  }
}
