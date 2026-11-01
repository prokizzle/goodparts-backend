import { withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { chat, embed, extractJsonObject, toVectorLiteral } from "../llm.ts";
import { sql } from "../db.ts";
import { stageWriteFence, rethrowIfFenced } from "./entry-alive-fence.ts";
import { BEDROCK_WIDTH, embeddingColumns, type EmbeddingWidth } from "../embedding-width.ts";
import { captureError } from "../sentry.ts";
import {
  BLEND_WEIGHTS,
  blendScore,
  cosineSim,
  openCachedEmbeddings,
  passesCandidateGate,
  type BlendWeights,
  type SealedEmbeddingRow,
} from "./detect-duplicates.ts";
import { canonicalizeName } from "../crypto/canonicalize.ts";
import { clampConfidence, mapWithConcurrency, resultsListBudget } from "../util.ts";
import { personEmbedText, planEmbeddings, type EmbeddingCacheRow } from "../embedding-cache.ts";
import { rewriteLegacyHashes } from "../sealing/embed-hasher.ts";
import { embedHasherFor } from "../sealing/hook.ts";
import { RELATIONSHIP_GUARD_SOURCE, type Stage, type StageContext } from "./types.ts";
import { isTainted, withTaintScope } from "../sealing/taint.ts";
import { loadSettledPairKeys, pairKey } from "./settled-prompts.ts";
import { openRows } from "../sealing/open-rows.ts";
import type { OpenerDeps } from "../sealing/opener.ts";
import { loadNameKeys, type NameKeys } from "../sealing/name-keys.ts";
import { insertPromptSealed } from "../sealing/prompt-insert.ts";

// Post-enrichment stage (GOO-330): find pairs of the user's PEOPLE that look like
// the SAME person recorded two ways (e.g. "Mom" and "my mother"), and write
// `disambiguate` prompts (target_kind = 'person') the client surfaces as "these two
// might be the same person — merge?". Mirrors detect-duplicates for parts: an
// all-pairs name/relationship heuristic pre-filter, blended with an embedding of the
// name plus relationship context ("name (relationship)" — the analog of the parts
// stage's "name. description") when available, then one batched LLM pass confirms the
// top candidates.

const LOAD_CAP = 60; // most people to consider (bounds the O(n^2) scan + LLM size)
const EMBED_CAP = 40; // max NEW embeddings per run; cache hits are free (see embedPeople)
/**
 * Min BLENDED score (detect-duplicates' blendScore and BLEND_WEIGHTS) to send a pair to the LLM,
 * per embedding model (GOO-880). A pair without both embeddings is gated on the heuristic alone,
 * at detect-duplicates' HEURISTIC_ONLY_GATE (0.3).
 *
 * 1536, text-embedding-3-small (retired with the gateway route, GOO-887): 0.3, as for parts.
 *
 * 1024, Titan V2: 0.22, at 0.25 / 0.75, measured on 2026-10-01 by evals/titan-similarity-thresholds.
 * The synthetic set has 11 duplicate person pairs, such as "Mom (mother)" / "my mother (mother)" or
 * "Jon (boss)" / "Jonathan (manager)", plus 6 related-but-distinct pairs, 8 unrelated pairs that
 * share nothing and 8 that share a relationship. As for parts, the gate keeps every duplicate and
 * drops what shares nothing: the midpoint of 0.102 and 0.329. Every same-relationship pair passes
 * it, because two different friends blend from 0.263 up, so the top-MAX_PAIRS_TO_ANALYZE ranking
 * and the LLM filter those. On the whole 35-person roster, all 11 duplicates reach the top 20. At
 * 0.5 / 0.5, with 0.3 or a lowered gate, 7 do.
 */
export const PERSON_DUPLICATE_GATE_BY_WIDTH: Readonly<Record<EmbeddingWidth, number>> = Object.freeze({
  [BEDROCK_WIDTH]: 0.22,
});
/** The selected route's gate, fixed at boot with its width (embedding-width.ts). */
export const PERSON_DUPLICATE_GATE = PERSON_DUPLICATE_GATE_BY_WIDTH[embeddingColumns.dimensions];
const MAX_PAIRS_TO_ANALYZE = 20;
const LLM_CONFIDENCE_THRESHOLD = 0.55;
const ZERO_OVERLAP_CONFIDENCE_THRESHOLD = 0.8;
const MIN_ZERO_OVERLAP_RELATIONSHIP_COSINE = 0.5;
const MAX_PROMPTS_WRITTEN = 5;
const EMBED_CONCURRENCY = 4;

export interface DupPerson extends EmbeddingCacheRow {
  id: string;
  /** Opened (the sealed copy decrypted) when loaded: the model and the matching read it. */
  name: string;
  /** canonicalizeName over the opened name (GOO-1129), never the stored canonical_name. */
  canonical_name: string;
  relationship: string | null;
  frequency: number;
}

/**
 * A person as loadDupPeople returns it: beside the opened `name`, the plaintext column as stored.
 * The prompt's plaintext text and payload carry `stored_name` only: decision 031 never copies an
 * opened value into a plaintext column (GOO-1120).
 */
export interface LoadedDupPerson extends DupPerson {
  stored_name: string;
}

export interface CandidatePersonPair<P extends DupPerson = DupPerson> {
  a: P;
  b: P;
  score: number;
}

/**
 * A pair the model confirmed. It carries no merged name: merge_persons takes none (the survivor
 * keeps its own), so the app never had one to apply (GOO-1134).
 */
export interface ConfirmedPersonPair {
  a: LoadedDupPerson;
  b: LoadedDupPerson;
  confidence: number;
  reason: string;
}

function significantNameWords(person: DupPerson): Set<string> {
  return new Set(person.canonical_name.toLowerCase().split(/[\s_]+/).filter((word) => word.length > 2));
}

/** Jaccard over canonical-name word sets (words > 2 chars). */
export function nameWordJaccard(a: DupPerson, b: DupPerson): number {
  const wa = significantNameWords(a);
  const wb = significantNameWords(b);
  if (wa.size === 0 && wb.size === 0) return 0;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter++;
  const union = wa.size + wb.size - inter;
  return union === 0 ? 0 : inter / union;
}

function isDistinctFullNameAndFirstName(a: DupPerson, b: DupPerson): boolean {
  const wa = significantNameWords(a);
  const wb = significantNameWords(b);
  if ([...wa].some((word) => wb.has(word))) return false;
  return (wa.size >= 2 && wb.size === 1) || (wb.size >= 2 && wa.size === 1);
}

/** Two people sharing the same non-empty relationship (parent, boss, …) are a
 *  stronger duplicate signal than name overlap alone. */
export function relationshipMatch(a: DupPerson, b: DupPerson): boolean {
  const ra = (a.relationship ?? "").trim().toLowerCase();
  const rb = (b.relationship ?? "").trim().toLowerCase();
  return ra.length > 0 && ra === rb;
}

/** Name + relationship heuristic (no embeddings): name overlap up to 0.7, +0.3 same relationship. */
export function heuristicScore(a: DupPerson, b: DupPerson): number {
  return Math.min(nameWordJaccard(a, b) * 0.7 + (relationshipMatch(a, b) ? 0.3 : 0), 1);
}

/**
 * All-pairs → blended score → gate → top-N by score. `embeddings` index-aligned to `people`.
 * `settled` pairs are skipped before the cap, so a dismissed pair cannot crowd out a new one.
 */
export function selectCandidatePairs<P extends DupPerson>(
  people: P[],
  embeddings: (number[] | null)[],
  blendedGate: number = PERSON_DUPLICATE_GATE,
  weights: BlendWeights = BLEND_WEIGHTS,
  settled: ReadonlySet<string> = new Set(),
): CandidatePersonPair<P>[] {
  const pairs: CandidatePersonPair<P>[] = [];
  for (let i = 0; i < people.length; i++) {
    const pi = people[i] as P;
    for (let j = i + 1; j < people.length; j++) {
      const pj = people[j] as P;
      // A pair the user already dismissed or answered never reaches the model (GOO-939).
      if (settled.has(pairKey(pi.id, pj.id))) continue;
      const embA = embeddings[i] ?? null;
      const embB = embeddings[j] ?? null;
      const nameOverlap = nameWordJaccard(pi, pj);
      if (nameOverlap === 0 && isDistinctFullNameAndFirstName(pi, pj)) continue;
      if (nameOverlap === 0 && relationshipMatch(pi, pj) &&
          (!embA || !embB || cosineSim(embA, embB) < MIN_ZERO_OVERLAP_RELATIONSHIP_COSINE)) continue;
      const score = blendScore(heuristicScore(pi, pj), embA, embB, weights);
      if (passesCandidateGate(score, embA !== null && embB !== null, blendedGate)) pairs.push({ a: pi, b: pj, score });
    }
  }
  pairs.sort((x, y) => y.score - x.score);
  return pairs.slice(0, MAX_PAIRS_TO_ANALYZE);
}

export const SYSTEM = `You are given numbered PAIRS of people detected from someone's journal. For each
pair, decide whether the two entries refer to the SAME real person recorded two ways (e.g. "Mom"
and "my mother", "Dr. Lee" and "my therapist Lee") — NOT merely two people in the same role or with
similar names. Two clearly different people (e.g. two different coworkers) are NOT duplicates. Be
conservative: only mark isDuplicate true when they are genuinely the same person.

Return ONLY JSON, with one entry per pair:
{ "results": [ { "pair": <number>, "isDuplicate": true|false, "confidence": 0.0-1.0, "reason": "one short sentence" } ] }`;

export function buildDuplicateUser(pairs: CandidatePersonPair[]): string {
  const rel = (p: DupPerson) => (p.relationship && p.relationship.trim() ? p.relationship.trim() : "unknown");
  return (
    "PAIRS:\n" +
    pairs
      .map(
        (pair, i) =>
          `[${i}] A: "${pair.a.name}" (${rel(pair.a)})\n    B: "${pair.b.name}" (${rel(pair.b)})`,
      )
      .join("\n")
  );
}

interface RawResult {
  pair: number;
  isDuplicate: boolean;
  confidence: number;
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
      pair: typeof r.pair === "number" ? r.pair : NaN,
      isDuplicate: r.isDuplicate === true,
      confidence: clampConfidence(r.confidence),
      reason: typeof r.reason === "string" ? r.reason.trim() : "",
    }))
    .filter((r) => Number.isInteger(r.pair));
}

/** Keep confirmed duplicates (conf >= threshold), highest-confidence first, capped. */
export function resolveConfirmed(
  results: RawResult[],
  pairs: CandidatePersonPair<LoadedDupPerson>[],
): ConfirmedPersonPair[] {
  const out: ConfirmedPersonPair[] = [];
  for (const r of results) {
    if (!r.isDuplicate || r.confidence < LLM_CONFIDENCE_THRESHOLD) continue;
    const pair = pairs[r.pair];
    if (!pair) continue;
    if (nameWordJaccard(pair.a, pair.b) === 0 && r.confidence < ZERO_OVERLAP_CONFIDENCE_THRESHOLD) continue;
    out.push({
      a: pair.a,
      b: pair.b,
      confidence: r.confidence,
      reason: r.reason,
    });
  }
  out.sort((x, y) => y.confidence - x.confidence);
  return out.slice(0, MAX_PROMPTS_WRITTEN);
}

/** The two people a person disambiguate prompt asks about, in the order it stores them. */
export interface PromptPair {
  targetId: string;
  targetId2: string;
}

/**
 * Drop the confirmed pairs a guard prompt already asks about, in either order (GOO-938).
 *
 * The caller passes the pair of every relationship_guard prompt, whatever its status: a pair the
 * user dismissed ("they are different people") must not come back as this stage's suggestion.
 * Returns a new array.
 */
export function excludePairsAlreadyAsked(
  confirmed: readonly ConfirmedPersonPair[],
  askedPairs: readonly PromptPair[],
): ConfirmedPersonPair[] {
  const key = (x: string, y: string) => (x < y ? `${x}|${y}` : `${y}|${x}`);
  const asked = new Set(askedPairs.map((p) => key(p.targetId, p.targetId2)));
  return confirmed.filter((c) => !asked.has(key(c.a.id, c.b.id)));
}

/**
 * Delete relationship_guard prompts, of any status, that name a person who no longer exists
 * (GOO-938). Prompts are soft references: merge_persons, deleting a person and
 * claim_anonymous_data all leave them behind. The app already hides such a prompt; this stops
 * them accumulating. Runs on every pass of the stage, including one that confirms nothing.
 */
export async function deleteOrphanGuardPrompts(tx: any, userId: string): Promise<void> {
  // The orphans are found in SQL; whose they are reads prompts.source (GOO-1031 PR2), never the
  // sealed payload (GOO-1120).
  const orphans: { id: string; source: string | null }[] = await tx`
    select q.id, q.source from public.prompts q
    where q.user_id = ${userId} and q.type = 'disambiguate' and q.target_kind = 'person'
      and (not exists (select 1 from public.persons p where p.id = q.target_id and p.user_id = q.user_id)
        or not exists (select 1 from public.persons p where p.id = q.target_id_2 and p.user_id = q.user_id))
  `;
  const ids = orphans.filter((r) => r.source === RELATIONSHIP_GUARD_SOURCE).map((r) => r.id);
  if (ids.length === 0) return;
  await tx`delete from public.prompts where id in ${tx(ids)} and user_id = ${userId}`;
}

/** A person disambiguate prompt as replaceOpenPersonDisambiguations reads it. */
interface PersonPromptRow {
  id: string;
  status: string;
  targetId: string | null;
  targetId2: string | null;
  source: string | null;
}

/**
 * Replace this stage's open slice of person disambiguate prompts with fresh confirmations.
 *
 * Scoped to target_kind = 'person', so the parts' disambiguate set is never touched. The question
 * reconcile_person asked itself (source 'relationship_guard', GOO-938) is not this stage's to
 * replace, and a pair it asked about is not asked again, whatever the user answered. A pair
 * already open in either order stays a single question, as in detect-duplicates (GOO-928).
 *
 * Takes the account lock first. reconcile_person writes its guard prompt under the same lock
 * (detect-persons runs it through writeUnderEntryOwner); without it, a guard prompt committed
 * between the read of asked pairs below and the insert would give the user two prompts for one
 * pair. The lock is transaction-scoped and re-entrant, so a caller that already holds it is fine.
 */
export async function replaceOpenPersonDisambiguations(
  tx: any,
  userId: string,
  confirmed: readonly ConfirmedPersonPair[],
  entryId: string,
  keys: NameKeys,
): Promise<void> {
  await tx`select public.lock_account_for_write(${userId}::uuid)`;
  // Whose prompt it is reads prompts.source (GOO-1031 PR2), so nothing is opened here: the
  // payload is sealed (GOO-1120), and the insert below writes stored names only. One read serves
  // the delete and the asked pairs: the delete never removes a guard prompt, so reading before it
  // sees the same guard prompts the old read after it did, under the lock above.
  const prompts: PersonPromptRow[] = await tx`
    select id, status, target_id as "targetId", target_id_2 as "targetId2", source
    from public.prompts
    where user_id = ${userId} and type = 'disambiguate' and target_kind = 'person'
  `;
  const isGuard = (r: PersonPromptRow) => r.source === RELATIONSHIP_GUARD_SOURCE;
  const stale = prompts.filter((r) => r.status === "open" && !isGuard(r)).map((r) => r.id);
  if (stale.length > 0) {
    await tx`delete from public.prompts where id in ${tx(stale)} and user_id = ${userId} and status = 'open'`;
  }
  const asked: PromptPair[] = prompts
    .filter((r) => isGuard(r) && r.targetId !== null && r.targetId2 !== null)
    .map((r) => ({ targetId: r.targetId as string, targetId2: r.targetId2 as string }));
  // The model's reason is withheld when its prompt could have shown what the plaintext does not
  // hold (GOO-1146 B3, Nick 2026-10-20): the app falls back to the question text without it.
  const withholdReason = isTainted();
  for (const c of excludePairsAlreadyAsked(confirmed, asked)) {
    // Stored names: prompts.text is a plaintext column (GOO-1120).
    const text = `"${c.a.stored_name}" and "${c.b.stored_name}" might be the same person. Merge them?`;
    const payload = {
      confidence: c.confidence,
      ...(withholdReason ? {} : { reason: c.reason }),
      entryId,
    };
    // Written with its sealed copies (goodparts-cje); the guard keeps one question per pair.
    await insertPromptSealed(
      tx,
      keys,
      { userId, type: "disambiguate", text, targetKind: "person", targetId: c.a.id, targetId2: c.b.id, payload, priority: 4, sourceEntryId: entryId },
      {
        unless: (db) => db`
          select 1 from public.prompts
          where user_id = ${userId}::uuid and status in ('open', 'dismissed', 'answered')
            and type = 'disambiguate' and target_kind = 'person'
            and ((target_id = ${c.a.id}::uuid and target_id_2 = ${c.b.id}::uuid)
              or (target_id = ${c.b.id}::uuid and target_id_2 = ${c.a.id}::uuid))`,
      },
    );
  }
}

/**
 * Resolve an embedding per person, reusing `persons.embedding` while the stored hash still
 * matches. Same budget change as the parts stage: EMBED_CAP bounds MISSES, not the batch,
 * so a warm cache keeps full embedding quality for people with long histories instead of
 * dropping the whole batch to heuristic-only.
 */
async function embedPeople(people: DupPerson[], userId: string): Promise<(number[] | null)[]> {
  // Keyed while sealing is on (GOO-1027); no await between this and the plan, which hashes.
  const hasher = await embedHasherFor(userId);
  const plan = planEmbeddings(people, personEmbedText, EMBED_CAP, embeddingColumns.dimensions, hasher);
  if (plan.rehash.length > 0) await rewriteLegacyHashes(sql, "persons", embeddingColumns.hash, userId, plan.rehash);
  if (plan.skipped > 0) {
    console.warn(`detect-person-duplicates: ${plan.skipped} person(s) not embedded (over the budget, or no keys), heuristic-only`);
  }
  if (plan.toEmbed.length === 0) return plan.cached;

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
        update public.persons
           set ${sql(embeddingColumns.vector)} = ${toVectorLiteral(vector)}::extensions.halfvec,
               ${sql(embeddingColumns.hash)} = ${hash}
         where id = ${item.id}
           -- GOO-1027: a keyed hash is under this user's k_hash; a row claim_anonymous_data
           -- moved to another account meanwhile must not get it.
           and user_id = ${userId}::uuid
      `.catch((err: unknown) => {
        captureError(err, { flow: "detectPersonDuplicates.cacheWrite", person: item.id });
      });
      return { index, vector };
    } catch (err) {
      // GOO-1040: a begun delete aborts the stage; only a real failure degrades.
      rethrowIfFenced(err);
      // A single embedding failure just degrades that person to heuristic-only.
      captureError(err, { flow: "detectPersonDuplicates.embed", person: item.id });
      return { index, vector: null };
    }
  });

  for (const { index, vector } of embedded) {
    if (vector) plan.cached[index] = vector;
  }
  return plan.cached;
}

const PERSON_FIELDS = {
  name: { table: "persons", column: "name" },
  relationship: { table: "persons", column: "relationship" },
} as const;

const PERSON_VECTOR = { table: "persons", column: embeddingColumns.vector } as const;

type SealedDupPerson = Omit<DupPerson, "canonical_name"> & {
  name_enc: Uint8Array | null;
  relationship_enc: Uint8Array | null;
} & SealedEmbeddingRow;

/**
 * The people this stage considers, sealed values opened (GOO-1120): name and relationship beside
 * their plaintext, the cached vector included, which the cache reads as a literal. The canonical
 * name the matching reads is computed over the opened name (GOO-1129), as loadDupParts does: the
 * stored canonical_name is name data step 15 drops.
 *
 * People only: this stage's semantics are "same PERSON recorded two ways" (prompt text + the
 * client's merge banner say so), so the non-person rows (pets/places since GOO-328, situations
 * since GOO-461) must not pair into person-merge suggestions. Same-kind dedup for the other kinds
 * is a follow-up.
 */
export async function loadDupPeople(userId: string, openerDeps: OpenerDeps = {}): Promise<LoadedDupPerson[]> {
  const rows = await sql<SealedDupPerson[]>`
    select id, name, name_enc, relationship, relationship_enc, frequency,
           ${sql(embeddingColumns.vector)} as embedding, ${sql(`${embeddingColumns.vector}_enc`)} as embedding_enc,
           ${sql(embeddingColumns.hash)} as embedding_hash
    from public.persons
    where user_id = ${userId} and kind = 'person'
    order by frequency desc, last_mentioned desc nulls last
    limit ${LOAD_CAP}
  `;
  const opened = await openRows(userId, rows, PERSON_FIELDS, openerDeps);
  // The stored plaintext name rides beside the opened one, for the prompt's plaintext writes.
  const withStored = opened.rows.map((r, i) => ({ ...r, canonical_name: canonicalizeName(r.name), stored_name: rows[i]!.name }));
  return openCachedEmbeddings(userId, withStored, PERSON_VECTOR, openerDeps);
}

export const detectPersonDuplicatesStage: Stage = {
  name: "detecting_person_duplicates",
  // Its own taint scope inside the run's (GOO-1146).
  run: (ctx) => withTaintScope(() => runDetectPersonDuplicates(ctx)),
};

async function runDetectPersonDuplicates(ctx: StageContext): Promise<void> {
  // GOO-938: before any early return, so a run that confirms nothing still cleans up.
  await deleteOrphanGuardPrompts(sql, ctx.userId);

  // People only (loadDupPeople).
  const people = await loadDupPeople(ctx.userId);
  if (people.length < 2) return;

  const embeddings = await embedPeople(people, ctx.userId);
  const settled = await loadSettledPairKeys(sql, ctx.userId, "person");
  const candidates = selectCandidatePairs(people, embeddings, PERSON_DUPLICATE_GATE, BLEND_WEIGHTS, settled);
  if (candidates.length === 0) return;

  const raw = await chat({
    model: config.models.analyze,
    system: await withPartsRoster(SYSTEM, ctx.userId),
    user: buildDuplicateUser(candidates),
    temperature: 0.1,
    // Derived from the pair cap above, not a fixed number: the reply carries one
    // object per pair, so the two must move together (GOO-351).
    maxTokens: resultsListBudget(MAX_PAIRS_TO_ANALYZE),
    json: true,
  });

  const confirmed = resolveConfirmed(parseDuplicateResults(raw), candidates);
  if (confirmed.length === 0) return;

  // Replace this stage's open slice atomically (replaceOpenPersonDisambiguations). It opens
  // nothing (prompts.source, GOO-1031 PR2); the keys are for the prompts' sealed copies
  // (goodparts-cje), loaded before the account lock so no KMS wait holds it (name-keys.ts).
  const keys = await loadNameKeys(ctx.userId);
  try {
    await sql.begin(async (tx) => {
      // GOO-938: the account lock before the ownership check, so a claim that re-owns the entry
      // is either visible to the check or waits for this transaction.
      await tx`select public.lock_account_for_write(${ctx.userId}::uuid)`;
      // GOO-835: the journal this run read may have been deleted during the model call.
      if (!(await stageWriteFence(tx, ctx))) return;
      await replaceOpenPersonDisambiguations(tx, ctx.userId, confirmed, ctx.entryId, keys);
    });
  } finally {
    keys.release();
  }
}
