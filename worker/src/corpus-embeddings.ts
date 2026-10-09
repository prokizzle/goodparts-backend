import { sql } from "./db.ts";
import { embeddingColumns } from "./embedding-width.ts";
import { embed, toVectorLiteral } from "./llm.ts";
import { captureError } from "./sentry.ts";
import { rethrowIfFenced } from "./stages/entry-alive-fence.ts";

/**
 * Fill in the embeddings for the shared IFS archetype corpus (GOO-333).
 *
 * `20260806000004_seed_parts_corpus.sql` seeds the archetypes as TEXT only, because a
 * migration has to be deterministic and offline and an embedding is neither — it is a
 * model call whose output depends on which model answered. So the vectors are filled
 * here, in the worker, which already holds its Bedrock credentials and `DATABASE_URL` and
 * already owns `embed()`.
 *
 * Runs as an admin backfill rather than automatically, following the shape
 * `backfillPartSummaries` already established: a fixed corpus needs embedding once, and
 * doing it on a schedule would re-spend on rows that have not changed.
 *
 * A row with a null embedding is INVISIBLE to a similarity search, not wrong — so a
 * partial run degrades coverage rather than correctness, and re-running picks up exactly
 * what is left.
 */

/**
 * The rows still needing a vector in the worker's one embedding column (embedding-width.ts:
 * embedding_1024). Kept in one place so the count and the fetch agree.
 */
function unembedded() {
  // Built per call, not at import: stage modules import this file, and their unit tests mock
  // `sql` with a tagged-template fake that a module-level identifier call would trip.
  return sql`user_id is null and source = 'corpus' and ${sql(embeddingColumns.vector)} is null`;
}

interface CorpusRow {
  id: string;
  name: string;
  description: string | null;
}

/**
 * The text an archetype is embedded from.
 *
 * Name AND description, because the names alone are near-synonyms in vector space —
 * "Inner Critic" and "Perfectionist" are far closer as bare labels than the behaviours
 * they describe are. The description is what carries the distinction a match depends on.
 *
 * Exported so the composition is testable without a model call; a change here changes
 * every stored vector's meaning, and silently, since nothing about the row looks
 * different afterwards.
 */
export function corpusEmbeddingText(name: string, description: string | null): string {
  return description ? `${name}. ${description}` : name;
}

/**
 * Embed up to `limit` unembedded archetypes. Returns what it wrote and what is left.
 *
 * Bounded and resumable on purpose: this is a network call per row, and a failure
 * halfway through must leave the rows it did finish embedded rather than rolling them
 * back. Each row commits on its own for the same reason.
 */
export async function backfillCorpusEmbeddings(
  limit: number,
): Promise<{ written: number; remaining: number; failed: number }> {
  // Sanitize — exported, and the caller is an HTTP handler reading `limit` from a JSON body.
  const n = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 25;

  const rows = await sql<CorpusRow[]>`
    select id, name, description
    from public.parts_knowledge_base
    where ${unembedded()}
    order by name
    limit ${n}
  `;

  let written = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const vector = await embed(corpusEmbeddingText(row.name, row.description));
      await sql`
        update public.parts_knowledge_base
           set ${sql(embeddingColumns.vector)} = ${toVectorLiteral(vector)}::extensions.halfvec
         where id = ${row.id}
      `;
      written++;
    } catch (err) {
      // Runs for no account, so the model gate never refuses it; held to the rule all the same.
      rethrowIfFenced(err);
      // One archetype that will not embed must not stop the other twenty. It stays null,
      // stays invisible to search, and is picked up by the next run.
      failed++;
      captureError(err, { flow: "backfillCorpusEmbeddings", corpusRowId: row.id });
    }
  }

  const rest = await sql<{ n: number }[]>`
    select count(*)::int as n from public.parts_knowledge_base where ${unembedded()}
  `;
  return { written, failed, remaining: rest[0]?.n ?? 0 };
}
