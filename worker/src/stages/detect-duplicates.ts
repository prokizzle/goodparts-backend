import { config } from "../config.ts";
import { chat, embed, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import { captureError } from "../sentry.ts";
import type { Stage } from "./types.ts";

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
const EMBED_CAP = 40; // above this, skip embeddings (cost guard) → pure heuristic
const HEURISTIC_THRESHOLD = 0.3; // min blended score to send a pair to the LLM
const MAX_PAIRS_TO_ANALYZE = 20; // top-N candidates the LLM judges
const LLM_CONFIDENCE_THRESHOLD = 0.55; // min LLM confidence to write a prompt
const MAX_PROMPTS_WRITTEN = 5; // don't flood the user with merge suggestions

export interface DupPart {
  id: string;
  name: string;
  canonical_name: string;
  role_category: string;
  description: string | null;
  frequency: number;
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

/** Blend heuristic with embedding cosine; pure heuristic when either is missing. */
export function blendScore(
  heuristic: number,
  embA: number[] | null,
  embB: number[] | null,
): number {
  if (!embA || !embB) return heuristic;
  return heuristic * 0.5 + cosineSim(embA, embB) * 0.5;
}

/** All-pairs → blended score → threshold → top-N by score. `embeddings` is index-aligned to `parts`. */
export function selectCandidatePairs(
  parts: DupPart[],
  embeddings: (number[] | null)[],
): CandidatePair[] {
  const pairs: CandidatePair[] = [];
  for (let i = 0; i < parts.length; i++) {
    const pi = parts[i] as DupPart;
    for (let j = i + 1; j < parts.length; j++) {
      const pj = parts[j] as DupPart;
      const score = blendScore(heuristicScore(pi, pj), embeddings[i] ?? null, embeddings[j] ?? null);
      if (score >= HEURISTIC_THRESHOLD) pairs.push({ a: pi, b: pj, score });
    }
  }
  pairs.sort((x, y) => y.score - x.score);
  return pairs.slice(0, MAX_PAIRS_TO_ANALYZE);
}

const SYSTEM = `You are an IFS (Internal Family Systems) therapist's assistant. You are given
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
      confidence: typeof r.confidence === "number" ? r.confidence : 0,
      suggestedName: typeof r.suggestedName === "string" ? r.suggestedName.trim() : "",
      reason: typeof r.reason === "string" ? r.reason.trim() : "",
    }))
    .filter((r) => Number.isInteger(r.pair));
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

const EMBED_CONCURRENCY = 4; // don't burst OpenRouter with up to EMBED_CAP calls at once

/** Map with a bounded worker pool, preserving input order. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as T);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

async function embedParts(parts: DupPart[]): Promise<(number[] | null)[]> {
  // Above the cap the O(n) embed calls aren't worth it — fall back to the pure
  // name/role heuristic (blendScore treats null embeddings that way).
  if (parts.length > EMBED_CAP) return parts.map(() => null);
  // Bounded concurrency: this is a background non-fatal stage, so favor gentle
  // load over latency — a burst of EMBED_CAP concurrent calls invites 429s.
  return mapWithConcurrency(parts, EMBED_CONCURRENCY, async (p) => {
    const text = p.description && p.description.trim() ? `${p.name}. ${p.description.trim()}` : p.name;
    try {
      return await embed(text);
    } catch (err) {
      // A single embedding failure just degrades that part to heuristic-only.
      captureError(err, { flow: "detectDuplicates.embed", part: p.id });
      return null;
    }
  });
}

export const detectDuplicatesStage: Stage = {
  name: "detecting_duplicates",
  async run(ctx) {
    const parts = await sql<DupPart[]>`
      select id, name, canonical_name, role_category, description, frequency
      from public.parts
      where user_id = ${ctx.userId}
      order by frequency desc, last_seen desc nulls last
      limit ${LOAD_CAP}
    `;
    if (parts.length < 2) return;

    const embeddings = await embedParts(parts);
    const candidates = selectCandidatePairs(parts, embeddings);
    if (candidates.length === 0) return;

    const raw = await chat({
      model: config.models.analyze,
      system: SYSTEM,
      user: buildDuplicateUser(candidates),
      temperature: 0.1,
      maxTokens: 700,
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
      await tx`delete from public.prompts where user_id = ${ctx.userId} and status = 'open' and type = 'disambiguate'`;
      for (const c of confirmed) {
        const text = `"${c.a.name}" and "${c.b.name}" seem like the same part. Merge them?`;
        const payload = JSON.stringify({
          suggestedName: c.suggestedName,
          confidence: c.confidence,
          reason: c.reason,
        });
        await tx`
          insert into public.prompts (user_id, type, text, target_kind, target_id, target_id_2, payload, priority)
          values (${ctx.userId}, 'disambiguate', ${text}, 'part', ${c.a.id}, ${c.b.id}, ${payload}::jsonb, 4)
        `;
      }
    });
  },
};
