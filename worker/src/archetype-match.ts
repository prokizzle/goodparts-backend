import { sql } from "./db.ts";
import { BEDROCK_WIDTH, embeddingColumns, type EmbeddingWidth } from "./embedding-width.ts";
import { decodeHalfvec, nearest } from "./vector-search.ts";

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

/*
 * The floor on text-embedding-3-small (1536), the retired gateway route's model (GOO-887), kept
 * here as the record the Titan floor below was derived from: 0.55.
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

/**
 * Titan V2's floor: 0.38, measured on 2026-10-01 by evals/titan-similarity-thresholds (synthetic,
 * against the 22-row corpus; README.md there has the method). The probes that matter are shaped
 * like what detect-rename-candidates actually grounds, parts passing isRenameCandidate: 22 generic
 * names ("Part 4", "Manager", "Voice") described doing what one archetype does, and 20 resembling
 * none (a bare "Protector" or "Exile", "Part 3" with a content-free or off-topic description).
 * Titan's scale is low: a right nearest archetype sits at a median of 0.36. And a generic name
 * resembling nothing still lands near an archetype sharing its role word: "Protector. A part that
 * appeared in today's entry." finds Guarded Part at 0.349, bare "Protector" Angry Protector at
 * 0.311. The 1536 rule above, reapplied: the floor sits 0.03 above that resembles-nothing band.
 * At it, 8 of the 22 rename-shaped positives get the right hint and none gets a wrong one; 0.33,
 * set first on distinct names alone, would have described a contentless "Protector" as resembling
 * Guarded Part. Ported unchanged, 0.55 keeps none of the 22.
 */
export const ARCHETYPE_TITAN_SIMILARITY_FLOOR = 0.38;

/**
 * The floor per embedding model (GOO-880), as recallEvidence.ts keys its ceiling: a cosine floor
 * belongs to the model whose similarities it was measured on, so each width carries its own and
 * neither is ported from the other.
 */
export const ARCHETYPE_SIMILARITY_FLOOR_BY_WIDTH: Readonly<Record<EmbeddingWidth, number>> = Object.freeze({
  [BEDROCK_WIDTH]: ARCHETYPE_TITAN_SIMILARITY_FLOOR,
});

/** The selected route's floor, fixed at boot with its width (embedding-width.ts). */
export const ARCHETYPE_SIMILARITY_FLOOR = ARCHETYPE_SIMILARITY_FLOOR_BY_WIDTH[embeddingColumns.dimensions];

export interface ArchetypeMatch {
  name: string;
  roleCategory: string;
  /** Cosine similarity in [0,1]; higher is closer. */
  similarity: number;
}

/**
 * Whether a candidate match is close enough to be evidence rather than noise. `floor` defaults to
 * the selected route's; tests pass a width's own to check its decisions.
 */
export function passesFloor(similarity: number, floor: number = ARCHETYPE_SIMILARITY_FLOOR): boolean {
  return Number.isFinite(similarity) && similarity >= floor;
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

interface CorpusRow {
  name: string;
  role_category: string;
  /** `halfvec_send` of the corpus row's embedding. */
  vector: Uint8Array;
}

/**
 * The closest corpus archetype to `embedding`, or null when nothing clears the floor.
 *
 * Returns null rather than throwing on any failure: the caller is a best-effort
 * post-enrichment stage, and a rename suggestion without archetype context is exactly
 * what shipped before this — degrading to it is correct, and losing the whole stage over
 * a similarity lookup is not.
 *
 * The corpus is shared, non-user text and stays plaintext (decision 031 "Embeddings"), but
 * `embedding` is a user part's vector, which must not reach Postgres as a `<=>` literal. So the
 * corpus's ~22 rows are read and ranked here (GOO-1030), by the cosine distance `<=>` computed;
 * similarity is 1 minus it.
 */
export async function nearestArchetype(embedding: number[]): Promise<ArchetypeMatch | null> {
  if (embedding.length === 0) return null;
  try {
    // The selected width's column (embedding-width.ts); the corpus is embedded at that
    // width by corpus-embeddings.ts.
    const vector = sql(embeddingColumns.vector);
    const rows = await sql<CorpusRow[]>`
      select name,
             role_category::text as role_category,
             extensions.halfvec_send(${vector}) as vector
        from public.parts_knowledge_base
       where user_id is null
         and source = 'corpus'
         and ${vector} is not null
    `;
    const candidates = rows.map((row) => ({ row, vector: decodeHalfvec(row.vector) }));
    const [best] = nearest(embedding, candidates, { limit: 1 });
    if (!best) return null;
    const similarity = 1 - best.distance;
    if (!passesFloor(similarity)) return null;
    return { name: best.item.row.name, roleCategory: best.item.row.role_category, similarity };
  } catch (err) {
    console.warn("nearestArchetype failed (non-fatal), continuing without grounding", err);
    return null;
  }
}
