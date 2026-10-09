import { sql } from "./db.ts";
import { BEDROCK_WIDTH, embeddingColumns, isEmbeddingOfWidth, type EmbeddingWidth } from "./embedding-width.ts";
import { toVectorLiteral } from "./llm.ts";
import { isUuid } from "./util.ts";

/**
 * The evidence read for grounded recall (GOO-789, under GOO-650): a user's own completed entries,
 * nearest in meaning to a question, as a TAGGED result.
 *
 * retrieveSimilarEntries (retrieval.ts) returns [] on any failure, which is right for the
 * best-effort pipeline stages that use it and wrong for recall: an answer composed from [] after
 * a failed lookup reads as "your journal holds nothing about this", a confident claim built on an
 * error. So this reader never returns an empty result for a failure. Bad input is
 * `invalid_input`, a withdrawn account is `withdrawn`, and anything thrown is `lookup_failed`.
 *
 * Nearest is not the same as related: without a floor, any user with twenty entries gets twenty
 * rows back for a question none of them touch. So a row counts only within RECALL_MAX_DISTANCE
 * of the question, and fewer than RECALL_MIN_EVIDENCE_ROWS such rows is `thin`, a refusal the
 * app shows as thin (never as a failure, never as an answer). `ok: true` always holds at least
 * that many related rows, each with its distance.
 *
 * It has no caller. The recall answer path (the recall-answer edge function, GOO-788) does NOT
 * call or port it: the app selects evidence by keyword and the function re-checks those ids
 * (evidence.ts), applying this reader's status and provenance rules by id. RECALL_MAX_DISTANCE is
 * not applied on that path; the keyword gate decides relatedness (app decision 031). This stays
 * as the reference for a vector-selected path, should one be built; it must not reuse the app's
 * `invalid_question` mapping for its own `invalid_input`.
 *
 * Only these rows count:
 *   - completed entries (`status = 'enriched'`, GOO-650's reading of decision 002: no live or
 *     partial take);
 *   - with a summary and an embedding;
 *   - whose provenance is on RECALL_PROVENANCE. An unknown class is dropped, in SQL and again
 *     here, so a future import class (therapy notes, say) stays out until it is allowed.
 * Confirmed parts only are recall's business elsewhere; this reads entries alone.
 *
 * Nothing is logged but the user id and the error's code and message: never the question's
 * vector, a summary, or the query's bound parameters (app decision 029).
 */

/** Where an entry's words came from: a take, an older import with no entry_imports row, or its class. */
export const RECALL_PROVENANCE = ["take", "import", "chatgpt", "text", "file", "journal_export"] as const;
export type RecallProvenance = (typeof RECALL_PROVENANCE)[number];

/** Most rows one read returns, whatever the caller asks for. */
export const RECALL_EVIDENCE_LIMIT = 20;

/**
 * Titan V2's ceiling: 0.8, a similarity floor of 0.20, measured on 2026-10-01 by
 * evals/recall-threshold (synthetic: 5 personas, 50 entries, 25 answerable questions, 15 near
 * misses, 15 unrelated questions asked of every persona; README.md there has the method). Titan's
 * scale is low: labelled-relevant pairs sit at a median similarity of 0.30 (p05 0.14), same-persona
 * pairs that are not relevant at a p95 of 0.17, and no unrelated question has a second match above
 * 0.126. The floor is 0.03 above the higher of those two bounds. At it every unrelated question and
 * every near miss is thin, and 72% of answerable questions are answered at 0.89 precision. It
 * equals the 1536 number by measurement, not by porting: 0.13 is the loosest floor that keeps
 * every unrelated question thin, but it answers half the near misses from rows about something
 * else, the confident wrong answer this reader exists to refuse.
 */
export const RECALL_TITAN_MAX_DISTANCE = 0.8;

/**
 * Farthest cosine distance (`<=>`, 1 minus similarity) a row may sit from the question, per
 * embedding model (GOO-874). An absolute floor depends on the model's similarity distribution, so
 * each width carries its own number and none is ported from the other.
 *
 * 1536, text-embedding-3-small (retired with the gateway route, GOO-887): 0.8, a similarity of
 * 0.2. That model put unrelated short texts below 0.2 and related ones well above it.
 *
 * 1024, Titan Text Embeddings V2 (normalize: true): RECALL_TITAN_MAX_DISTANCE, measured.
 *
 * Tighten either, never loosen one without a test that shows an unrelated query stays thin
 * (recall-threshold.integration.test.ts holds that test for 1024).
 */
export const RECALL_MAX_DISTANCE_BY_WIDTH: Readonly<Record<EmbeddingWidth, number>> = Object.freeze({
  [BEDROCK_WIDTH]: RECALL_TITAN_MAX_DISTANCE,
});

/** The selected route's ceiling, fixed at boot with its width (embedding-width.ts). */
export const RECALL_MAX_DISTANCE = RECALL_MAX_DISTANCE_BY_WIDTH[embeddingColumns.dimensions];

/** Related rows needed for `ok: true`; the app's RECALL_MIN_ENTRY_EVIDENCE (groundedRecall.ts). */
export const RECALL_MIN_EVIDENCE_ROWS = 2;

/** The selected route's embedding width; a question vector of any other width is invalid input. */
export const RECALL_EMBEDDING_DIM: EmbeddingWidth = embeddingColumns.dimensions;

export interface RecallEvidenceRow {
  id: string;
  summary: string;
  themes: string[] | null;
  provenance: RecallProvenance;
  /** The date the writing belongs to; null for an undated import, as in retrieval.ts. */
  written_at: Date | string | null;
  /** Cosine distance from the question, at most RECALL_MAX_DISTANCE. */
  distance: number;
}

export type RecallEvidenceRead =
  | { ok: true; rows: RecallEvidenceRow[] }
  | { ok: false; reason: "thin" | "invalid_input" | "withdrawn" | "lookup_failed" };

const INVALID_INPUT: RecallEvidenceRead = Object.freeze({ ok: false, reason: "invalid_input" });
const WITHDRAWN: RecallEvidenceRead = Object.freeze({ ok: false, reason: "withdrawn" });
const LOOKUP_FAILED: RecallEvidenceRead = Object.freeze({ ok: false, reason: "lookup_failed" });
const THIN: RecallEvidenceRead = Object.freeze({ ok: false, reason: "thin" });

const PROVENANCE: ReadonlySet<unknown> = new Set(RECALL_PROVENANCE);

export function isRecallProvenance(value: unknown): value is RecallProvenance {
  return PROVENANCE.has(value);
}

function isValidInput(userId: string, embedding: readonly number[], limit: number): boolean {
  if (!isUuid(userId)) return false;
  if (!Number.isInteger(limit) || limit < 1) return false;
  return isEmbeddingOfWidth(embedding, RECALL_EMBEDDING_DIM);
}

/** A distance as a number; NaN for anything that is not one (Number(null) would be 0). */
function readDistance(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return Number.NaN;
}

/** Related rows of a known provenance, or `thin` when too few are left. */
function related(rows: readonly RecallEvidenceRow[]): RecallEvidenceRead {
  const kept = rows
    .map((row) => ({ ...row, distance: readDistance(row.distance) }))
    .filter((row) => isRecallProvenance(row.provenance))
    .filter((row) => Number.isFinite(row.distance) && row.distance <= RECALL_MAX_DISTANCE);
  return kept.length < RECALL_MIN_EVIDENCE_ROWS ? THIN : { ok: true, rows: kept };
}

/** The error's code and message only: a postgres.js error also carries the query and its parameters. */
function describeError(err: unknown): { code?: unknown; message: string } {
  if (err instanceof Error) return { code: (err as { code?: unknown }).code, message: err.message };
  return { message: String(err) };
}

export async function readRecallEvidence(
  userId: string,
  embedding: number[],
  limit: number,
): Promise<RecallEvidenceRead> {
  if (!isValidInput(userId, embedding, limit)) return INVALID_INPUT;
  const literal = toVectorLiteral(embedding);
  const capped = Math.min(limit, RECALL_EVIDENCE_LIMIT);
  const provenance = [...RECALL_PROVENANCE];

  try {
    return (await sql.begin(async (tx) => {
      // A user is waiting on this read, so a lock or a slow plan fails fast and visibly.
      await tx`set local lock_timeout = '2s'`;
      await tx`set local statement_timeout = '5s'`;
      // See retrieval.ts: a filtered HNSW scan may otherwise under-return quietly.
      await tx`set local hnsw.iterative_scan = strict_order`;

      // The same predicate as collectionGate (withdrawalGate.ts).
      const withdrawn = await tx`
        select user_id
          from public.processing_withdrawals
         where user_id = ${userId}
           and app = 'goodparts'
           and scope = 'collection'
           and reinstated_at is null
         limit 1
      `;
      if (withdrawn.length > 0) return WITHDRAWN;

      // The selected width's column (embedding-width.ts). An entry embedded only at the other
      // width is left out, never compared across models.
      const vector = tx(`e.${embeddingColumns.vector}`);
      const rows = await tx<RecallEvidenceRow[]>`
        select e.id, e.summary, e.themes,
               coalesce(i.source_kind, e.source) as provenance,
               case when e.source = 'import' and e.occurred_at is null then null
                    else coalesce(e.occurred_at, e.created_at) end as written_at,
               (${vector} <=> ${literal}::extensions.halfvec) as distance
          from public.entries e
          left join public.entry_imports i on i.id = e.import_id
         where e.user_id = ${userId}
           and e.status = 'enriched'
           -- GOO-1040: an entry under a begun delete is never recall evidence.
           and e.deleting_at is null
           and ${vector} is not null
           and e.summary is not null
           and coalesce(i.source_kind, e.source) = any(${provenance}::text[])
           and (${vector} <=> ${literal}::extensions.halfvec) <= ${RECALL_MAX_DISTANCE}
         order by ${vector} <=> ${literal}::extensions.halfvec
         limit ${capped}
      `;
      return related(rows);
    })) as RecallEvidenceRead;
  } catch (err) {
    console.warn("readRecallEvidence failed", userId, describeError(err));
    return LOOKUP_FAILED;
  }
}
