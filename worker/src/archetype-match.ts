import { sql } from "./db.ts";
import { embeddingColumns } from "./embedding-width.ts";
import { toVectorLiteral } from "./llm.ts";

/**
 * Nearest archetype in the shared IFS corpus, for grounding a rename suggestion (GOO-363).
 *
 * ## What this is NOT for
 *
 * The original GOO-363 also proposed using this to fill `role_category`. That was dropped
 * after measuring: embedding all 22 MANAGER parts and taking cosine against the corpus,
 * only 2 had a firefighter as nearest archetype, at 0.464 and 0.412 — both *below* the
 * 0.479 median nearest-match, while genuine matches stood clear at 0.677, 0.645 and 0.640.
 * Any floor admitting the real matches rejects those two, so it would have reclassified
 * nothing. GOO-364's pass had already taken UNKNOWN to zero, removing the other use.
 *
 * What survives is grounding a SUGGESTION, which is a different job: not "correct this
 * stored value" but "this resembles a known archetype, so let the model see that while it
 * proposes a name the user may accept or ignore".
 */

/**
 * Minimum cosine similarity for a match to be worth mentioning.
 *
 * Set from the measurement above rather than guessed. On this corpus the five genuine
 * matches — Inner Critic→Inner Critic 0.677, People-Pleaser→People Pleaser 0.645,
 * Caretaker→Caretaker 0.640, Gatekeeper→Guarded Part 0.563, Caretaker→Caretaker 0.561 —
 * all sit at or above 0.56, and everything from 0.514 down is "Caretaker" acting as a
 * generic attractor for anything vaguely tending or watchful.
 *
 * 0.55 admits exactly the former and rejects the latter. The floor exists because a
 * nearest neighbour ALWAYS exists: without it every part gets its least-bad match, and a
 * part resembling nothing would be described to the model as resembling something.
 */
export const ARCHETYPE_SIMILARITY_FLOOR = 0.55;

export interface ArchetypeMatch {
  name: string;
  roleCategory: string;
  /** Cosine similarity in [0,1]; higher is closer. */
  similarity: number;
}

/** Whether a candidate match is close enough to be evidence rather than noise. */
export function passesFloor(similarity: number): boolean {
  return Number.isFinite(similarity) && similarity >= ARCHETYPE_SIMILARITY_FLOOR;
}

/**
 * How a match is described to the model.
 *
 * Deliberately phrased as a resemblance, not an instruction. The prompt is told
 * separately never to reuse the archetype's name — "The Pine Cone" is somebody's own word
 * for their part, and an archetype is context for a suggestion, never the suggestion.
 */
export function formatArchetypeHint(match: ArchetypeMatch): string {
  return `resembles the archetype "${match.name}" (${match.roleCategory})`;
}

interface MatchRow {
  name: string;
  role_category: string;
  // postgres.js returns a numeric expression as a string.
  similarity: string | number;
}

/**
 * The closest corpus archetype to `embedding`, or null when nothing clears the floor.
 *
 * Returns null rather than throwing on any failure: the caller is a best-effort
 * post-enrichment stage, and a rename suggestion without archetype context is exactly
 * what shipped before this — degrading to it is correct, and losing the whole stage over
 * a similarity lookup is not.
 *
 * `<=>` is cosine DISTANCE in pgvector, so similarity is 1 minus it.
 */
export async function nearestArchetype(embedding: number[]): Promise<ArchetypeMatch | null> {
  if (embedding.length === 0) return null;
  const literal = toVectorLiteral(embedding);
  try {
    const rows = await sql.begin(async (tx) => {
      await tx`set local hnsw.iterative_scan = strict_order`;
      // The selected width's column (embedding-width.ts); the corpus is embedded at both
      // widths by corpus-embeddings.ts / scripts/reembed-1024.ts.
      const vector = tx(embeddingColumns.vector);
      return tx<MatchRow[]>`
        select name,
               role_category::text as role_category,
               1 - (${vector} <=> ${literal}::extensions.halfvec) as similarity
          from public.parts_knowledge_base
         where user_id is null
           and source = 'corpus'
           and ${vector} is not null
         order by ${vector} <=> ${literal}::extensions.halfvec
         limit 1
      `;
    });
    const row = rows[0];
    if (!row) return null;
    const similarity = Number(row.similarity);
    if (!passesFloor(similarity)) return null;
    return { name: row.name, roleCategory: row.role_category, similarity };
  } catch (err) {
    console.warn("nearestArchetype failed (non-fatal), continuing without grounding", err);
    return null;
  }
}
