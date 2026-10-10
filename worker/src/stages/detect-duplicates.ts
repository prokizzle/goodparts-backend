import { withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { chat, embed, extractJsonObject, toVectorLiteral } from "../llm.ts";
import { sql } from "../db.ts";
import { stageWriteFence, rethrowIfFenced } from "./entry-alive-fence.ts";
import { BEDROCK_WIDTH, embeddingColumns, type EmbeddingWidth } from "../embedding-width.ts";
import { captureError } from "../sentry.ts";
import { canonicalize, clampConfidence, mapWithConcurrency, resultsListBudget } from "../util.ts";
import { partEmbedText, planEmbeddings, type EmbeddingCacheRow } from "../embedding-cache.ts";
import { rewriteLegacyHashes } from "../sealing/embed-hasher.ts";
import { embedHasherFor } from "../sealing/hook.ts";
import { ANALYZE_USER_LABEL_SOURCE, type Stage } from "./types.ts";
import { mayBeMergeSuggested } from "./part-merge-eligibility.ts";
import { loadSettledPairKeys, pairKey } from "./settled-prompts.ts";

// Post-enrichment stage (Phase 2 of the prompt loop): find pairs of the user's
// parts that look like the SAME part named two ways, and write `disambiguate`
// prompts the client surfaces as "these two look like the same part — merge?".
//
// Ports the legacy Firebase findDuplicateParts: an all-pairs heuristic
// pre-filter (name-word overlap + role match), blended with embedding cosine
// when available (falling back to pure heuristic when an embedding is missing),
// then a single batched LLM pass confirms the top candidates. The Supabase
// `parts` row has no emotions/behaviors columns, so the heuristic uses name +
// role only and leans on the embedding (of name + description) for the semantic
// signal the legacy emotion/behavior Jaccard used to provide.

const LOAD_CAP = 60; // most parts to consider (bounds the O(n^2) scan + LLM size)
const EMBED_CAP = 40; // max NEW embeddings per run; cache hits are free (see embedParts)
/**
 * Min score to send a pair to the LLM when either part has no embedding: the name + role
 * heuristic alone, which no embedding model scales, so it is the same on both routes.
 */
export const HEURISTIC_ONLY_GATE = 0.3;
/**
 * Min BLENDED score (blendScore, at the width's BLEND_WEIGHTS) to send a pair to the LLM, per
 * embedding model (GOO-880), selected as recallEvidence.ts selects its ceiling. The cosine part
 * belongs to the model, so the gate does too.
 *
 * 1536, text-embedding-3-small (the retired gateway route's model, GOO-887; kept for the record):
 * 0.3, at 0.5 / 0.5. A pair sharing neither name words nor role must
 * reach a cosine of 0.6, near-paraphrase on that model, and a same-role pair a cosine of 0.3; the
 * LLM pass below does the precision work.
 *
 * 1024, Titan V2: 0.19, at 0.25 / 0.75, measured on 2026-10-01 by evals/titan-similarity-thresholds
 * (synthetic: 12 duplicate part pairs, 8 related-but-distinct, 10 unrelated sharing nothing, 12
 * unrelated sharing a role). This is NOT the 1536 rule re-applied, because on Titan no gate can
 * be: two different MANAGER parts blend as high as 0.28 and a duplicate as low as 0.246. The 1024
 * gate does only what a gate can there. It keeps every labelled duplicate and drops pairs that
 * share nothing (the midpoint of their top blend 0.14 and the duplicates' floor 0.246). It still
 * passes half of the same-role unrelated pairs, and the top-MAX_PAIRS_TO_ANALYZE ranking and the
 * LLM filter those. On the whole 32-part synthetic roster, 8 of the 12 duplicates reach the LLM's
 * top 20. At 0.5 / 0.5, with either 0.3 or a lowered gate, 7 do.
 */
export const PART_DUPLICATE_GATE_BY_WIDTH: Readonly<Record<EmbeddingWidth, number>> = Object.freeze({
  [BEDROCK_WIDTH]: 0.19,
});
/** The selected route's gate, fixed at boot with its width (embedding-width.ts). */
export const PART_DUPLICATE_GATE = PART_DUPLICATE_GATE_BY_WIDTH[embeddingColumns.dimensions];
const MAX_PAIRS_TO_ANALYZE = 20; // top-N candidates the LLM judges
export const LLM_CONFIDENCE_THRESHOLD = 0.55; // min LLM confidence to write a prompt
const MAX_PROMPTS_WRITTEN = 5; // don't flood the user with merge suggestions

export interface DupPart extends EmbeddingCacheRow {
  id: string;
  name: string;
  canonical_name: string;
  role_category: string;
  description: string | null;
  frequency: number;
  /** Read only by the crisis check (GOO-940); never sent to the model. */
  summary?: string | null;
  name_aliases?: string[] | null;
  beliefs?: string[] | null;
  triggers?: string[] | null;
}

export interface CandidatePair {
  a: DupPart;
  b: DupPart;
  score: number;
}

export interface ConfirmedPair {
  a: DupPart;
  b: DupPart;
  suggestedName: string;
  confidence: number;
  reason: string;
}

/** Jaccard over canonical-name word sets (words > 2 chars), like the legacy port. */
export function nameWordJaccard(a: DupPart, b: DupPart): number {
  const words = (p: DupPart) =>
    new Set(p.canonical_name.split(/[\s_]+/).filter((w) => w.length > 2));
  const wa = words(a);
  const wb = words(b);
  if (wa.size === 0 && wb.size === 0) return 0;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter++;
  const union = wa.size + wb.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function roleMatch(a: DupPart, b: DupPart): boolean {
  return a.role_category === b.role_category && a.role_category !== "UNKNOWN";
}

/** Name + role heuristic (no embeddings). name overlap up to 0.7, +0.3 same role. */
export function heuristicScore(a: DupPart, b: DupPart): number {
  return Math.min(nameWordJaccard(a, b) * 0.7 + (roleMatch(a, b) ? 0.3 : 0), 1);
}

export function cosineSim(a: number[], b: number[]): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Whether a pair's score clears the gate: `blendedGate` (the width's) when both sides have an
 * embedding, so the score is a blend, and HEURISTIC_ONLY_GATE when it is the heuristic alone.
 */
export function passesCandidateGate(
  score: number,
  embedded: boolean,
  blendedGate: number,
): boolean {
  return score >= (embedded ? blendedGate : HEURISTIC_ONLY_GATE);
}

/** How blendScore weighs the name + role heuristic against the embedding cosine. */
export interface BlendWeights {
  readonly heuristic: number;
  readonly embedding: number;
}

/**
 * The blend's weights per embedding model (GOO-880), keyed like the gates above. Both duplicate
 * stages blend with them.
 *
 * 1536, text-embedding-3-small (retired with the gateway route, GOO-887): 0.5 / 0.5, the legacy
 * port's equal footing.
 *
 * 1024, Titan V2: 0.25 heuristic / 0.75 cosine, measured by evals/titan-similarity-thresholds.
 * Titan's cosines are compressed (a duplicate part pair sits at a median of 0.34), so at equal
 * weight a shared role (+0.15) outweighs most of the semantic difference between a duplicate and
 * an unrelated pair: on the eval's synthetic rosters, two different "friend"s or two different
 * MANAGER parts outrank a name variant such as "Sara" / "Sarah (best friend)", and only 7 of 11
 * person duplicates and 7 of 12 part duplicates reach the top MAX_PAIRS_TO_ANALYZE the LLM sees.
 * 0.75 is the smallest cosine weight (0.05 steps from 0.5, up to 0.8) at which the two rosters
 * together keep the most duplicates there: 11 of 11 and 8 of 12.
 */
export const BLEND_WEIGHTS_BY_WIDTH: Readonly<Record<EmbeddingWidth, BlendWeights>> = Object.freeze({
  [BEDROCK_WIDTH]: Object.freeze({ heuristic: 0.25, embedding: 0.75 }),
});
/** The selected route's weights, fixed at boot with its width (embedding-width.ts). */
export const BLEND_WEIGHTS = BLEND_WEIGHTS_BY_WIDTH[embeddingColumns.dimensions];

/** Blend heuristic with embedding cosine; pure heuristic when either is missing. */
export function blendScore(
  heuristic: number,
  embA: number[] | null,
  embB: number[] | null,
  weights: BlendWeights = BLEND_WEIGHTS,
): number {
  if (!embA || !embB) return heuristic;
  return heuristic * weights.heuristic + cosineSim(embA, embB) * weights.embedding;
}

/**
 * All-pairs → blended score → gate → top-N by score. `embeddings` is index-aligned to `parts`.
 * `settled` pairs are skipped before the cap, so a dismissed pair cannot crowd out a new one.
 */
export function selectCandidatePairs(
  parts: DupPart[],
  embeddings: (number[] | null)[],
  blendedGate: number = PART_DUPLICATE_GATE,
  weights: BlendWeights = BLEND_WEIGHTS,
  settled: ReadonlySet<string> = new Set(),
  eligible: (a: DupPart, b: DupPart) => boolean = mayBeMergeSuggested,
): CandidatePair[] {
  const pairs: CandidatePair[] = [];
  for (let i = 0; i < parts.length; i++) {
    const pi = parts[i] as DupPart;
    for (let j = i + 1; j < parts.length; j++) {
      const pj = parts[j] as DupPart;
      // GOO-940: never across IFS roles, never a self-harm or suicidal part. Injectable only so
      // the GOO-880 gate replay can measure the embedding gate on its own.
      if (!eligible(pi, pj)) continue;
      // A pair the user already dismissed or answered never reaches the model (GOO-939).
      if (settled.has(pairKey(pi.id, pj.id))) continue;
      const embA = embeddings[i] ?? null;
      const embB = embeddings[j] ?? null;
      const score = blendScore(heuristicScore(pi, pj), embA, embB, weights);
      if (passesCandidateGate(score, embA !== null && embB !== null, blendedGate)) pairs.push({ a: pi, b: pj, score });
    }
  }
  pairs.sort((x, y) => y.score - x.score);
  return pairs.slice(0, MAX_PAIRS_TO_ANALYZE);
}

export const DUPLICATE_SYSTEM = `You are an IFS (Internal Family Systems) therapist's assistant. You are given
numbered PAIRS of inner parts detected from someone's journal. For each pair, decide whether the
two are likely the SAME part described in different ways — NOT merely related, adjacent, or
similar in theme. Two parts with different roles or clearly distinct functions are NOT duplicates.
Be conservative: only mark isDuplicate true when they are genuinely the same inner part.

Return ONLY JSON, with one entry per pair:
{ "results": [ { "pair": <number>, "isDuplicate": true|false, "confidence": 0.0-1.0, "suggestedName": "best name for the merged part", "reason": "one short sentence" } ] }`;

export function buildDuplicateUser(pairs: CandidatePair[]): string {
  const desc = (p: DupPart) => (p.description && p.description.trim() ? p.description.trim() : "(none)");
  return (
    "PAIRS:\n" +
    pairs
      .map(
        (pair, i) =>
          `[${i}] A: "${pair.a.name}" (${pair.a.role_category}) — desc: ${desc(pair.a)}\n` +
          `    B: "${pair.b.name}" (${pair.b.role_category}) — desc: ${desc(pair.b)}`,
      )
      .join("\n")
  );
}

interface RawResult {
  pair: number;
  isDuplicate: boolean;
  confidence: number;
  suggestedName: string;
  reason: string;
}

export function parseDuplicateResults(raw: string): RawResult[] {
  let obj: Record<string, unknown> = {};
  try {
    const parsed = extractJsonObject(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
  } catch {
    /* garbage LLM output → no confirmations (non-fatal stage) */
  }
  const arr = Array.isArray(obj.results) ? (obj.results as unknown[]) : [];
  return arr
    .filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null)
    .map((r) => ({
      // Strict checks: Number(null|"") === 0 would misattribute to pair 0, and
      // Boolean("false") === true would forge a duplicate. Default to NaN/false.
      pair: typeof r.pair === "number" ? r.pair : NaN,
      isDuplicate: r.isDuplicate === true,
      confidence: clampConfidence(r.confidence),
      suggestedName: typeof r.suggestedName === "string" ? r.suggestedName.trim() : "",
      reason: typeof r.reason === "string" ? r.reason.trim() : "",
    }))
    .filter((r) => Number.isInteger(r.pair));
}

/**
 * The model's suggested name for the merged part, or null when merge_parts would refuse it.
 *
 * The app passes payload.suggestedName to merge_parts as p_name, which raises
 * merged_name_collision when the name's canonical belongs to a third part and invalid_part_name
 * when it canonicalizes to ''. The app handles neither, so every tap on Merge would fail. Without
 * a suggestion the app keeps the primary's name, which cannot collide. Unreachable while payloads
 * were stored as strings, because the app dropped them (GOO-939).
 */
export function mergeableSuggestedName(
  pair: { a: { id: string }; b: { id: string }; suggestedName: string },
  roster: readonly { id: string; canonical_name: string }[],
): string | null {
  const canonical = canonicalize(pair.suggestedName);
  if (canonical === "") return null;
  const taken = roster.some((p) => p.canonical_name === canonical && p.id !== pair.a.id && p.id !== pair.b.id);
  return taken ? null : pair.suggestedName;
}

/**
 * Withdraw this stage's open merge questions that mayBeMergeSuggested now refuses (GOO-940): a
 * pair across IFS roles, or with a self-harm or suicidal part. Written before the rule existed,
 * or before a part's role or description changed, they would otherwise stay open until the stage
 * next confirmed something and replaced its slice. Deleted rather than dismissed: the user never
 * answered them, so they are not settled (decision 024), and the rule keeps them from coming
 * back. Analyze's user-label questions are not this stage's and are left alone. Runs on every
 * pass, including one that confirms nothing.
 */
export async function withdrawIneligibleOpenPrompts(db: any, userId: string): Promise<number> {
  type Side = { role_category: string; name: string; description: string | null; summary: string | null;
    name_aliases: string[] | null; beliefs: string[] | null; triggers: string[] | null };
  const rows: { id: string; a: Side; b: Side }[] = await db`
    select q.id,
           jsonb_build_object('role_category', a.role_category, 'name', a.name, 'description', a.description,
             'summary', a.summary, 'name_aliases', a.name_aliases, 'beliefs', a.beliefs, 'triggers', a.triggers) as a,
           jsonb_build_object('role_category', b.role_category, 'name', b.name, 'description', b.description,
             'summary', b.summary, 'name_aliases', b.name_aliases, 'beliefs', b.beliefs, 'triggers', b.triggers) as b
    from public.prompts q
    join public.parts a on a.id = q.target_id and a.user_id = q.user_id
    join public.parts b on b.id = q.target_id_2 and b.user_id = q.user_id
    where q.user_id = ${userId} and q.status = 'open' and q.type = 'disambiguate' and q.target_kind = 'part'
      and coalesce(q.payload->>'source', '') <> ${ANALYZE_USER_LABEL_SOURCE}
  `;
  const ineligible = rows.filter((r) => !mayBeMergeSuggested(r.a, r.b)).map((r) => r.id);
  if (ineligible.length === 0) return 0;
  await db`delete from public.prompts where id in ${db(ineligible)} and status = 'open'`;
  return ineligible.length;
}

/** Replace this stage's open slice of part disambiguate prompts with fresh confirmations. */
export async function replaceOpenPartDisambiguations(
  tx: any,
  userId: string,
  confirmed: ConfirmedPair[],
  entryId: string,
): Promise<void> {
  // Scoped to target_kind = 'part' so it never clobbers the person disambiguate
  // set (detect-person-duplicates owns that slice, GOO-330). Analyze's question about a part the
  // user named themselves (source 'analyze_user_label', GOO-928) is not this stage's to replace:
  // analyze runs earlier in the same pipeline, so deleting it would undo "ask instead of merge".
  await tx`
    delete from public.prompts
    where user_id = ${userId} and status = 'open' and type = 'disambiguate' and target_kind = 'part'
      and coalesce(payload->>'source', '') <> ${ANALYZE_USER_LABEL_SOURCE}
  `;
  // Every part, not the stage's top-60 load: a collision with an older part fails the merge too.
  const roster: { id: string; canonical_name: string }[] = await tx`
    select id, canonical_name from public.parts where user_id = ${userId}
  `;
  for (const c of confirmed) {
    const text = `"${c.a.name}" and "${c.b.name}" seem like the same part. Merge them?`;
    const suggestedName = mergeableSuggestedName(c, roster);
    const payload = JSON.stringify({
      ...(suggestedName === null ? {} : { suggestedName }),
      confidence: c.confidence,
      reason: c.reason,
      entryId,
    });
    // A pair analyze already asked about (in either order) stays a single question.
    await tx`
      insert into public.prompts (user_id, type, text, target_kind, target_id, target_id_2, payload, priority)
      select ${userId}::uuid, 'disambiguate', ${text}, 'part', ${c.a.id}::uuid, ${c.b.id}::uuid, ${payload}::text::jsonb, 4
      where not exists (
        select 1 from public.prompts
        where user_id = ${userId}::uuid and status in ('open', 'dismissed', 'answered')
          and type = 'disambiguate' and target_kind = 'part'
          and ((target_id = ${c.a.id}::uuid and target_id_2 = ${c.b.id}::uuid)
            or (target_id = ${c.b.id}::uuid and target_id_2 = ${c.a.id}::uuid))
      )
    `;
  }
}


/** Keep confirmed duplicates (conf >= threshold), highest-confidence first, capped. */
export function resolveConfirmed(results: RawResult[], pairs: CandidatePair[]): ConfirmedPair[] {
  const out: ConfirmedPair[] = [];
  for (const r of results) {
    if (!r.isDuplicate || r.confidence < LLM_CONFIDENCE_THRESHOLD) continue;
    const pair = pairs[r.pair];
    if (!pair) continue;
    out.push({
      a: pair.a,
      b: pair.b,
      suggestedName: r.suggestedName || pair.a.name,
      confidence: r.confidence,
      reason: r.reason,
    });
  }
  out.sort((x, y) => y.confidence - x.confidence);
  return out.slice(0, MAX_PROMPTS_WRITTEN);
}

const EMBED_CONCURRENCY = 4; // don't burst the AI Gateway with up to EMBED_CAP calls at once

/**
 * Resolve an embedding per part, reusing `parts.embedding` whenever the stored hash still
 * matches the text we would send.
 *
 * EMBED_CAP now bounds the number of MISSES, not the batch. Before caching existed this
 * stage embedded every part on every entry and simply gave up above the cap, so a user
 * with a large parts directory got the pure heuristic forever -- the people with the most
 * history got the worst duplicate detection. With vectors persisted, a warm cache costs
 * nothing and only new or edited parts spend budget.
 */
async function embedParts(parts: DupPart[], userId: string): Promise<(number[] | null)[]> {
  // Keyed while sealing is on (GOO-1027); no await between this and the plan, which hashes.
  const hasher = await embedHasherFor(userId);
  const plan = planEmbeddings(parts, partEmbedText, EMBED_CAP, embeddingColumns.dimensions, hasher);
  if (plan.rehash.length > 0) await rewriteLegacyHashes(sql, "parts", embeddingColumns.hash, userId, plan.rehash);
  if (plan.skipped > 0) {
    console.warn(`detect-duplicates: ${plan.skipped} part(s) not embedded (over the budget, or no keys), heuristic-only`);
  }
  if (plan.toEmbed.length === 0) return plan.cached;

  // Bounded concurrency: this is a background non-fatal stage, so favor gentle
  // load over latency — a burst of EMBED_CAP concurrent calls invites 429s.
  // mapWithConcurrency is a map: its RESULT is the output, so the callback returns the
  // vector and the scatter back to original positions happens here. An earlier version
  // discarded the return value and mutated plan.cached from inside the callback, which
  // worked but quietly used a map for its side effects.
  const embedded = await mapWithConcurrency(plan.toEmbed, EMBED_CONCURRENCY, async ({ index, item, text, hash }) => {
    try {
      const vector = await embed(text);
      // Persist for the next entry. Best-effort: a failed write only costs a re-embed
      // later, so it must not fail an already non-fatal stage.
      await sql`
        update public.parts
           set ${sql(embeddingColumns.vector)} = ${toVectorLiteral(vector)}::extensions.halfvec,
               ${sql(embeddingColumns.hash)} = ${hash}
         where id = ${item.id}
           -- GOO-1027: a keyed hash is under this user's k_hash; a row claim_anonymous_data
           -- moved to another account meanwhile must not get it.
           and user_id = ${userId}::uuid
           -- GOO-1040: only while the description it was embedded from is still the part's.
           -- delete_entry clears a model-written description with its embedding; a run that
           -- read it before the delete must not write the vector of the cleared text back.
           and description is not distinct from ${item.description}
      `.catch((err: unknown) => {
        captureError(err, { flow: "detectDuplicates.cacheWrite", part: item.id });
      });
      return { index, vector };
    } catch (err) {
      // GOO-1040: a begun delete aborts the stage; only a real failure degrades.
      rethrowIfFenced(err);
      // A single embedding failure just degrades that part to heuristic-only.
      captureError(err, { flow: "detectDuplicates.embed", part: item.id });
      return { index, vector: null };
    }
  });

  for (const { index, vector } of embedded) {
    if (vector) plan.cached[index] = vector;
  }
  return plan.cached;
}

export const detectDuplicatesStage: Stage = {
  name: "detecting_duplicates",
  async run(ctx) {
    // GOO-940: before any early return, so a run that confirms nothing still withdraws them.
    await withdrawIneligibleOpenPrompts(sql, ctx.userId);
    const parts = await sql<DupPart[]>`
      select id, name, canonical_name, role_category, description, frequency,
             summary, name_aliases, beliefs, triggers,
             ${sql(embeddingColumns.vector)} as embedding, ${sql(embeddingColumns.hash)} as embedding_hash
      from public.parts
      where user_id = ${ctx.userId}
      order by frequency desc, last_seen desc nulls last
      limit ${LOAD_CAP}
    `;
    if (parts.length < 2) return;

    const embeddings = await embedParts(parts, ctx.userId);
    const settled = await loadSettledPairKeys(sql, ctx.userId, "part");
    const candidates = selectCandidatePairs(parts, embeddings, PART_DUPLICATE_GATE, BLEND_WEIGHTS, settled);
    if (candidates.length === 0) return;

    const raw = await chat({
      model: config.models.analyze,
      system: await withPartsRoster(DUPLICATE_SYSTEM, ctx.userId),
      user: buildDuplicateUser(candidates),
      temperature: 0.1,
      // Derived from the pair cap above, not a fixed number: the reply carries one
      // object per pair, so the two must move together (GOO-351).
      maxTokens: resultsListBudget(MAX_PAIRS_TO_ANALYZE),
      json: true,
    });

    const confirmed = resolveConfirmed(parseDuplicateResults(raw), candidates);
    // Don't wipe the open set on a failed/empty pass — only replace when we have
    // fresh confirmations (matches suggest-prompts). Stale prompts whose parts
    // were merged/deleted are filtered client-side by missing target.
    if (confirmed.length === 0) return;

    // Replace this stage's open slice atomically (disambiguate only; leave other
    // prompt types and answered/dismissed history untouched).
    await sql.begin(async (tx) => {
      // GOO-835: the journal this run read may have been deleted during the model call.
      if (!(await stageWriteFence(tx, ctx))) return;
      await replaceOpenPartDisambiguations(tx, ctx.userId, confirmed, ctx.entryId);
    });
  },
};
