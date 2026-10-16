import { sql } from "./db.ts";
import { embeddingColumns } from "./embedding-width.ts";
import { type ContentOpener, type OpenerDeps, openerFor } from "./sealing/opener.ts";
import { nearest } from "./vector-search.ts";

/**
 * Retrieval by meaning over a user's own entries — the read side the schema anticipated.
 *
 * `20260621000001_init_schema.sql:79` documents the intended shape above the HNSW index:
 *
 *   Filtered ANN: WHERE user_id = $1 ORDER BY embedding <=> $2
 *   (set hnsw.iterative_scan = strict_order)
 *
 * That was this query until decision 031 sealed user embeddings (GOO-1030). It exists because
 * recency is a poor proxy for relevance in a journal: a dynamic that last surfaced three months
 * ago is invisible to a `order by created_at desc limit 10` window, and surfacing exactly those
 * recurrences is the product's whole point.
 *
 * Now Postgres filters and the worker ranks: the query selects every candidate's sealed vector,
 * summary and themes (with the plaintext copies, until the contract step drops them), the opener
 * opens them, and vector-search.ts ranks by pgvector's own cosine distance. The query vector never
 * leaves the worker.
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

/** One candidate as the query returns it: sealed values beside their plaintext copies. */
interface CandidateRow {
  id: string;
  summary: string | null;
  summary_enc: Uint8Array | null;
  themes: string[] | null;
  themes_enc: Uint8Array | null;
  vector: Uint8Array | null;
  vector_enc: Uint8Array | null;
  created_at: Date | string | null;
}

const SUMMARY = { table: "entries", column: "summary" } as const;
const THEMES = { table: "entries", column: "themes" } as const;
const VECTOR = { table: "entries", column: embeddingColumns.vector } as const;

/** Themes as a list of strings, or null for anything else a sealed json value might hold. */
function asThemes(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((t) => typeof t === "string") ? value : null;
}

/**
 * The `limit` nearest candidates with a readable summary. Vectors are opened for every candidate,
 * summaries and themes only for the rows returned, walking down the ranking past any row whose
 * summary does not read (the query's old `summary is not null`).
 */
function rankCandidates(
  opener: ContentOpener,
  rows: readonly CandidateRow[],
  embedding: number[],
  limit: number,
  maxDistance: number | null,
): SimilarEntryRow[] {
  const candidates = rows.map((row) => ({ row, vector: opener.vector(VECTOR, row.vector_enc, row.vector) }));
  const out: SimilarEntryRow[] = [];
  for (const { item } of nearest(embedding, candidates, { limit: candidates.length, maxDistance })) {
    if (out.length >= limit) break;
    const { row } = item;
    const summary = opener.text(SUMMARY, row.summary_enc, row.summary);
    if (summary === null) continue;
    const themes = asThemes(opener.json<unknown>(THEMES, row.themes_enc, row.themes));
    out.push({ id: row.id, summary, themes, created_at: row.created_at });
  }
  return out;
}

/**
 * Entries closest in meaning to `embedding`, excluding ids the caller already has.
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
  openerDeps: OpenerDeps = {},
): Promise<SimilarEntryRow[]> {
  if (embedding.length === 0 || limit <= 0) return [];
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
    const vector = sql(column);
    const vectorEnc = sql(`${column}_enc`);
    const rows = await sql<CandidateRow[]>`
      select id, summary, summary_enc, themes, themes_enc,
             extensions.halfvec_send(${vector}) as vector,
             ${vectorEnc} as vector_enc,
             case when source = 'import' and occurred_at is null then null
                  else coalesce(occurred_at, created_at) end as created_at
        from public.entries
       where user_id = ${userId}
         and status = 'enriched'
         -- GOO-1040: an entry being deleted is never an echo or a synthesis input.
         and deleting_at is null
         and (${vector} is not null or ${vectorEnc} is not null)
         and (summary is not null or summary_enc is not null)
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
    `;
    if (rows.length === 0) return [];
    const opener = await openerFor(
      userId,
      rows.flatMap((r) => [r.vector_enc, r.summary_enc, r.themes_enc]),
      openerDeps,
    );
    // No await from here: the opener's keys are only good until the next one (opener.ts).
    return rankCandidates(opener, rows, embedding, limit, maxDistance);
  } catch (err) {
    console.warn("retrieveSimilarEntries failed (non-fatal), continuing without similarity", err);
    return [];
  }
}
