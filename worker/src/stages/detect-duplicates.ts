import { withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { chat, embed, extractJsonObject, toVectorLiteral } from "../llm.ts";
import { sql } from "../db.ts";
import { stageWriteFence, rethrowIfFenced } from "./entry-alive-fence.ts";
import { BEDROCK_WIDTH, embeddingColumns, type EmbeddingWidth } from "../embedding-width.ts";
import { captureError } from "../sentry.ts";
import { clampConfidence, mapWithConcurrency, resultsListBudget } from "../util.ts";
import { canonicalizeName } from "../crypto/canonicalize.ts";
import { partEmbedText, planEmbeddings, type EmbeddingCacheRow } from "../embedding-cache.ts";
import { rewriteLegacyHashes } from "../sealing/embed-hasher.ts";
import { embedHasherFor } from "../sealing/hook.ts";
import { ANALYZE_USER_LABEL_SOURCE, type Stage, type StageContext } from "./types.ts";
import { isTainted, withTaintScope } from "../sealing/taint.ts";
import { mayBeMergeSuggested } from "./part-merge-eligibility.ts";
import { loadSettledPairKeys, pairKey } from "./settled-prompts.ts";
import type { FieldContext } from "../crypto/field.ts";
import { preloadedOpenerDeps } from "../sealing/preload.ts";
import { loadNameKeys, type NameKeys } from "../sealing/name-keys.ts";
import { insertPromptSealed } from "../sealing/prompt-insert.ts";
import { openRows, type SealedFields } from "../sealing/open-rows.ts";
import { type OpenerDeps, openerFor } from "../sealing/opener.ts";
import { type EchoSource, loadPartEchoSources, writtenNameFor } from "../names/echo.ts";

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
  /** Opened (the sealed copy decrypted) when loaded: the model and the matching read it. */
  name: string;
  /** canonicalizeName over the opened name (GOO-1129), not the stored column step 15 drops. */
  canonical_name: string;
  role_category: string;
  description: string | null;
  /** The sealed description as this run read it: the cache write's fence (GOO-1128). */
  description_enc?: Uint8Array | null;
  frequency: number;
  /** Read only by the crisis check (GOO-940); never sent to the model. */
  summary?: string | null;
  name_aliases?: string[] | null;
  beliefs?: string[] | null;
  triggers?: string[] | null;
}

/**
 * A part as loadDupParts returns it: beside the opened `name`, the plaintext column as stored. The
 * prompt's plaintext text and payload carry `stored_name` only: decision 031 never copies an
 * opened value into a plaintext column (GOO-1120).
 */
export interface LoadedDupPart extends DupPart {
  stored_name: string;
}

export interface CandidatePair<P extends DupPart = DupPart> {
  a: P;
  b: P;
  score: number;
}

export interface ConfirmedPair {
  a: LoadedDupPart;
  b: LoadedDupPart;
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
export function selectCandidatePairs<P extends DupPart>(
  parts: P[],
  embeddings: (number[] | null)[],
  blendedGate: number = PART_DUPLICATE_GATE,
  weights: BlendWeights = BLEND_WEIGHTS,
  settled: ReadonlySet<string> = new Set(),
  eligible: (a: DupPart, b: DupPart) => boolean = mayBeMergeSuggested,
): CandidatePair<P>[] {
  const pairs: CandidatePair<P>[] = [];
  for (let i = 0; i < parts.length; i++) {
    const pi = parts[i] as P;
    for (let j = i + 1; j < parts.length; j++) {
      const pj = parts[j] as P;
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
  const canonical = canonicalizeName(pair.suggestedName);
  if (canonical === "") return null;
  const taken = roster.some((p) => p.canonical_name === canonical && p.id !== pair.a.id && p.id !== pair.b.id);
  return taken ? null : pair.suggestedName;
}

/**
 * The suggestedName the payload carries, or null for none (GOO-1139, decision 031). The model is
 * shown opened names, the pair's and the roster block's, and may echo one; the payload is
 * plaintext (the app passes it to merge_parts, into parts.name), so an echo is written as the
 * echoed row's stored name. The collision check reads the model's own text; only the written
 * value is mapped. An echo of a row storing no name falls back as an empty suggestion does, and
 * so does one mapped to a third part's stored name (an alias echo), which merge_parts refuses.
 */
export function writtenSuggestedName(
  pair: { a: { id: string; stored_name: string }; b: { id: string; stored_name: string }; suggestedName: string },
  roster: readonly { id: string; canonical_name: string }[],
  sources: readonly EchoSource[],
): string | null {
  const mergeable = mergeableSuggestedName(pair, roster);
  if (mergeable === null) return null;
  const fallback = () => mergeableSuggestedName({ ...pair, suggestedName: pair.a.stored_name }, roster);
  const written = writtenNameFor("detect_duplicates", mergeable, sources);
  if (written === null) return fallback();
  if (written === mergeable) return written;
  const own = [pair.a.stored_name, pair.b.stored_name].map(canonicalizeName);
  return own.includes(canonicalizeName(written)) ? written : fallback();
}

/** A part's id and the canonical of its opened name. */
export interface PartCanonical {
  id: string;
  canonical_name: string;
}

const PART_NAME = { name: { table: "parts", column: "name" } } as const;

/**
 * Every one of the user's parts, its canonical computed over the opened name (GOO-1129): name
 * matches run in memory, because the stored canonical_name is name data step 15 drops. The
 * parity port (crypto/canonicalize.ts) gives what the column holds for the same name.
 */
export async function loadPartCanonicals(db: any, userId: string, openerDeps: OpenerDeps = {}): Promise<PartCanonical[]> {
  const rows: { id: string; name: string | null; name_enc: Uint8Array | null }[] = await db`
    select id, name, name_enc from public.parts where user_id = ${userId} order by created_at, id
  `;
  const { rows: opened } = await openRows(userId, rows, PART_NAME, openerDeps);
  return opened.map((r) => ({ id: r.id, canonical_name: canonicalizeName(r.name) }));
}

/** A prompt's sealed payload (decision 031, GOO-1120): opened, then matched in memory. */
export const PROMPT_PAYLOAD = { table: "prompts", column: "payload" } as const;

/** A row carrying a sealed vector beside the plaintext literal the embedding cache parses. */
export interface SealedEmbeddingRow extends EmbeddingCacheRow {
  embedding_enc?: Uint8Array | null;
}

/**
 * Each row's cached embedding read through the opener (GOO-1120): an opened `embedding_enc` comes
 * back as the bracketed literal the cache parses, and a row not sealed, or whose sealed vector does
 * not open, keeps its plaintext literal. Returns new rows without `embedding_enc`.
 */
export async function openCachedEmbeddings<R extends SealedEmbeddingRow>(
  userId: string,
  rows: readonly R[],
  ctx: FieldContext,
  deps: OpenerDeps = {},
): Promise<Omit<R, "embedding_enc">[]> {
  const sealed = rows.map((r) => (r.embedding_enc instanceof Uint8Array ? r.embedding_enc : null));
  const opener = await openerFor(userId, sealed, deps);
  // No await from here: the opener's keys are only good until the next one (opener.ts).
  return rows.map(({ embedding_enc: _enc, ...row }, i) => {
    const enc = sealed[i] ?? null;
    const vector = enc === null ? null : opener.vector(ctx, enc, null);
    return vector === null ? row : { ...row, embedding: `[${Array.from(vector).join(",")}]` };
  });
}

/** One side of a pair as withdrawIneligibleOpenPrompts selects it: `<side>_<column>`, sealed copies beside. */
const PART_SIDE_COLUMNS = ["name", "description", "summary", "name_aliases", "beliefs", "triggers"] as const;

function partSideFields(side: "a" | "b"): SealedFields {
  return Object.fromEntries(PART_SIDE_COLUMNS.map((column) => [`${side}_${column}`, { table: "parts", column }]));
}

const WITHDRAW_FIELDS: SealedFields = { ...partSideFields("a"), ...partSideFields("b") };

type EligibleSide = Parameters<typeof mayBeMergeSuggested>[0];

function sideOf(row: Readonly<Record<string, unknown>>, side: "a" | "b"): EligibleSide {
  const field = (column: string) => row[`${side}_${column}`] as never;
  return {
    role_category: field("role_category"),
    name: field("name"),
    description: field("description"),
    summary: field("summary"),
    name_aliases: field("name_aliases"),
    beliefs: field("beliefs"),
    triggers: field("triggers"),
  };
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
export async function withdrawIneligibleOpenPrompts(
  db: any,
  userId: string,
  openerDeps: OpenerDeps = {},
): Promise<number> {
  // Each side's sealed columns beside their plaintext (GOO-1120). Whose question it is reads the
  // prompt's source column (GOO-1031 PR2), not its sealed payload.
  const rows: ({ id: string } & Record<string, unknown>)[] = await db`
    select q.id, q.source,
           a.role_category as a_role_category, a.name as a_name, a.name_enc as a_name_enc,
           a.description as a_description, a.description_enc as a_description_enc,
           a.summary as a_summary, a.summary_enc as a_summary_enc,
           a.name_aliases as a_name_aliases, a.name_aliases_enc as a_name_aliases_enc,
           a.beliefs as a_beliefs, a.beliefs_enc as a_beliefs_enc,
           a.triggers as a_triggers, a.triggers_enc as a_triggers_enc,
           b.role_category as b_role_category, b.name as b_name, b.name_enc as b_name_enc,
           b.description as b_description, b.description_enc as b_description_enc,
           b.summary as b_summary, b.summary_enc as b_summary_enc,
           b.name_aliases as b_name_aliases, b.name_aliases_enc as b_name_aliases_enc,
           b.beliefs as b_beliefs, b.beliefs_enc as b_beliefs_enc,
           b.triggers as b_triggers, b.triggers_enc as b_triggers_enc
    from public.prompts q
    join public.parts a on a.id = q.target_id and a.user_id = q.user_id
    join public.parts b on b.id = q.target_id_2 and b.user_id = q.user_id
    where q.user_id = ${userId} and q.status = 'open' and q.type = 'disambiguate' and q.target_kind = 'part'
  `;
  const opened = (await openRows(userId, rows, WITHDRAW_FIELDS, openerDeps)).rows as Readonly<Record<string, unknown>>[];
  const ineligible = opened
    .filter((r) => r.source !== ANALYZE_USER_LABEL_SOURCE)
    .filter((r) => !mayBeMergeSuggested(sideOf(r, "a"), sideOf(r, "b")))
    .map((r) => r.id as string);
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
  /** Keys loaded before the caller's lock: preloadedOpenerDeps (GOO-1120). Required, so no
   *  caller can fall back to a key fetch under the account lock. */
  openerDeps: OpenerDeps,
  /** The keys for the prompts' sealed copies (goodparts-cje), loaded before the caller's lock. */
  keys: NameKeys,
  /** The prompt snapshot's parts, read before the model call (GOO-1139, echo.ts). */
  promptParts: readonly EchoSource[] = [],
): Promise<void> {
  // Scoped to target_kind = 'part' so it never clobbers the person disambiguate
  // set (detect-person-duplicates owns that slice, GOO-330). Analyze's question about a part the
  // user named themselves (source 'analyze_user_label', GOO-928) is not this stage's to replace:
  // analyze runs earlier in the same pipeline, so deleting it would undo "ask instead of merge".
  // Whose question it is reads prompts.source (GOO-1031 PR2): the payload is sealed (GOO-1120).
  // One statement, as before GOO-1120, so a prompt committed after a separate read could not
  // survive it whatever lock the caller holds (GOO-1131).
  await tx`
    delete from public.prompts
    where user_id = ${userId} and status = 'open' and type = 'disambiguate' and target_kind = 'part'
      and source is distinct from ${ANALYZE_USER_LABEL_SOURCE}
  `;
  // Every part, not the stage's top-60 load: a collision with an older part fails the merge too.
  const roster = await loadPartCanonicals(tx, userId, openerDeps);
  // Every part, aliases too: the roster block shows the model all of them (GOO-1139). Then the
  // prompt snapshot, which still holds a part deleted while the model answered (echo.ts).
  const echoSources = [...(await loadPartEchoSources(tx, userId, openerDeps)), ...promptParts];
  // The model's reason is withheld when its prompt could have shown what the plaintext does not
  // hold (GOO-1146 B3, Nick 2026-10-20): the app falls back to the question text without it.
  const withholdReason = isTainted();
  for (const c of confirmed) {
    // Stored names: prompts.text is a plaintext column (GOO-1120).
    const text = `"${c.a.stored_name}" and "${c.b.stored_name}" seem like the same part. Merge them?`;
    const suggestedName = writtenSuggestedName(c, roster, echoSources);
    const payload = {
      ...(suggestedName === null ? {} : { suggestedName }),
      confidence: c.confidence,
      ...(withholdReason ? {} : { reason: c.reason }),
      entryId,
    };
    // A pair analyze already asked about (in either order) stays a single question. Written with
    // its sealed copies (goodparts-cje).
    await insertPromptSealed(
      tx,
      keys,
      { userId, type: "disambiguate", text, targetKind: "part", targetId: c.a.id, targetId2: c.b.id, payload, priority: 4, sourceEntryId: entryId },
      {
        unless: (db) => db`
          select 1 from public.prompts
          where user_id = ${userId}::uuid and status in ('open', 'dismissed', 'answered')
            and type = 'disambiguate' and target_kind = 'part'
            and ((target_id = ${c.a.id}::uuid and target_id_2 = ${c.b.id}::uuid)
              or (target_id = ${c.b.id}::uuid and target_id_2 = ${c.a.id}::uuid))`,
      },
    );
  }
}


/**
 * Keep confirmed duplicates (conf >= threshold), highest-confidence first, capped. The model's
 * suggested name is model output; without one, the first part's STORED name, since the payload
 * is a plaintext column (GOO-1120).
 */
export function resolveConfirmed(results: RawResult[], pairs: CandidatePair<LoadedDupPart>[]): ConfirmedPair[] {
  const out: ConfirmedPair[] = [];
  for (const r of results) {
    if (!r.isDuplicate || r.confidence < LLM_CONFIDENCE_THRESHOLD) continue;
    const pair = pairs[r.pair];
    if (!pair) continue;
    out.push({
      a: pair.a,
      b: pair.b,
      suggestedName: r.suggestedName || pair.a.stored_name,
      confidence: r.confidence,
      reason: r.reason,
    });
  }
  out.sort((x, y) => y.confidence - x.confidence);
  return out.slice(0, MAX_PROMPTS_WRITTEN);
}

/**
 * Store a part's new vector for the next run, or skip it: false when skipped.
 *
 * The fence (GOO-1040, GOO-1128) is the sealed description the run read, compared as ciphertext,
 * so no plaintext is read. delete_entry clears a model-written description with its embedding,
 * and a run that read it before the delete must not write the vector of the cleared text back.
 * Any plaintext change, that clear included, nulls `description_enc` (seal guard rule A), and a
 * reseal draws a fresh nonce, so equality holds only while the description is the one embedded;
 * a rekey costs one re-embed. A run that read a null `description_enc` beside a description (a row
 * not sealed yet) has nothing to compare, so it keeps the vector in memory only. A part with no
 * description at all is fenced on both copies still being null: the sealer seals nothing for a null
 * plaintext, so its description_enc stays null for good, and a name-only part must still keep its
 * cached vector (an empty test, never a content comparison).
 */
export async function writeCachedEmbedding(
  db: any,
  userId: string,
  part: Pick<DupPart, "id" | "description" | "description_enc">,
  vector: number[],
  hash: string,
): Promise<boolean> {
  const fence = part.description_enc;
  const noDescription = (part.description ?? null) === null && !(fence instanceof Uint8Array);
  if (noDescription) {
    await db`
      update public.parts
         set ${db(embeddingColumns.vector)} = ${toVectorLiteral(vector)}::extensions.halfvec,
             ${db(embeddingColumns.hash)} = ${hash}
       where id = ${part.id}
         and user_id = ${userId}::uuid
         and description is null and description_enc is null
    `;
    return true;
  }
  if (!(fence instanceof Uint8Array)) return false;
  await db`
    update public.parts
       set ${db(embeddingColumns.vector)} = ${toVectorLiteral(vector)}::extensions.halfvec,
           ${db(embeddingColumns.hash)} = ${hash}
     where id = ${part.id}
       -- GOO-1027: a keyed hash is under this user's k_hash; a row claim_anonymous_data
       -- moved to another account meanwhile must not get it.
       and user_id = ${userId}::uuid
       and description_enc = ${fence}
  `;
  return true;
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
      await writeCachedEmbedding(sql, userId, item, vector, hash).catch((err: unknown) => {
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

const PART_FIELDS = {
  name: { table: "parts", column: "name" },
  description: { table: "parts", column: "description" },
  summary: { table: "parts", column: "summary" },
  name_aliases: { table: "parts", column: "name_aliases" },
  beliefs: { table: "parts", column: "beliefs" },
  triggers: { table: "parts", column: "triggers" },
} as const;

const PART_VECTOR = { table: "parts", column: embeddingColumns.vector } as const;

type SealedDupPart = Omit<DupPart, "canonical_name"> & {
  [K in `${keyof typeof PART_FIELDS}_enc`]: Uint8Array | null;
} & SealedEmbeddingRow;

/**
 * The parts this stage considers, sealed values opened (GOO-1120): each sealed column beside its
 * plaintext, the cached vector included, which the cache reads as a literal. The canonical is the
 * opened name's (GOO-1129), and the sealed description read stays on the part as the cache
 * write's fence (GOO-1128). The stored plaintext name rides beside the opened one, for the
 * prompt's plaintext text and payload.
 */
export async function loadDupParts(userId: string, openerDeps: OpenerDeps = {}): Promise<LoadedDupPart[]> {
  const rows = await sql<SealedDupPart[]>`
    select id, name, name_enc, role_category, description, description_enc, frequency,
           summary, summary_enc, name_aliases, name_aliases_enc, beliefs, beliefs_enc, triggers, triggers_enc,
           ${sql(embeddingColumns.vector)} as embedding, ${sql(`${embeddingColumns.vector}_enc`)} as embedding_enc,
           ${sql(embeddingColumns.hash)} as embedding_hash
    from public.parts
    where user_id = ${userId}
    order by frequency desc, last_seen desc nulls last
    limit ${LOAD_CAP}
  `;
  const opened = await openRows(userId, rows, PART_FIELDS, openerDeps);
  const parts = await openCachedEmbeddings(userId, opened.rows, PART_VECTOR, openerDeps);
  return parts.map((p, i) => ({
    ...p,
    canonical_name: canonicalizeName(p.name),
    description_enc: rows[i]?.description_enc ?? null,
    stored_name: rows[i]!.name,
  }));
}

export const detectDuplicatesStage: Stage = {
  name: "detecting_duplicates",
  // Its own taint scope inside the run's (GOO-1146).
  run: (ctx) => withTaintScope(() => runDetectDuplicates(ctx)),
};

async function runDetectDuplicates(ctx: StageContext): Promise<void> {
  // GOO-940: before any early return, so a run that confirms nothing still withdraws them.
  await withdrawIneligibleOpenPrompts(sql, ctx.userId);
  // The names the prompt can show, read before its reads (the pairs below, the roster block)
  // and kept across the model call for the echo check (GOO-1139, echo.ts).
  const promptParts = await loadPartEchoSources(sql, ctx.userId);
  const parts = await loadDupParts(ctx.userId);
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
  // GOO-1120: the merge-name collision check opens every part's name (GOO-1129); the keys load
  // before the fence's account lock, so no DynamoDB/KMS wait holds it (sealing/preload.ts).
  // Whose prompt is whose reads prompts.source, which opens nothing (GOO-1031 PR2).
  const promptKeys = await preloadedOpenerDeps(ctx.userId, ["parts"]);
  // And the keys for the prompts' sealed copies (goodparts-cje), before the same lock.
  const keys = await loadNameKeys(ctx.userId);
  try {
    await sql.begin(async (tx) => {
      // GOO-835: the journal this run read may have been deleted during the model call.
      if (!(await stageWriteFence(tx, ctx))) return;
      await replaceOpenPartDisambiguations(tx, ctx.userId, confirmed, ctx.entryId, promptKeys, keys, promptParts);
    });
  } finally {
    keys.release();
    promptKeys.release();
  }
}
