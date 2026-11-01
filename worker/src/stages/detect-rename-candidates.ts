import { withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { chat, embed, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import type { OpenerDeps } from "../sealing/opener.ts";
import { openRows } from "../sealing/open-rows.ts";
import { stageWriteFence, rethrowIfFenced } from "./entry-alive-fence.ts";
import { resultsListBudget } from "../util.ts";
import { canonicalizeName } from "../crypto/canonicalize.ts";
import { loadPartCanonicals } from "./detect-duplicates.ts";
import { type EchoSource, echoVerdict, loadPartEchoSources } from "../names/echo.ts";
import { corpusEmbeddingText } from "../corpus-embeddings.ts";
import { formatArchetypeHint, nearestArchetype, type ArchetypeMatch } from "../archetype-match.ts";
import type { Stage, StageContext } from "./types.ts";
import { isTainted, withTaintScope } from "../sealing/taint.ts";
import { loadSettledRenameTargets } from "./settled-prompts.ts";
import { loadNameKeys, type NameKeys } from "../sealing/name-keys.ts";
import { insertPromptSealed } from "../sealing/prompt-insert.ts";

// Post-enrichment stage (prompt loop): flag the user's parts whose NAME is
// generic/weak — a bare role suffix, a "Part N" placeholder, or a stock word —
// and write a `rename` prompt carrying an LLM-suggested better name. The client
// surfaces it on the Parts screen (never the record hero — see GOO-296 C) and,
// on answer, applies it via the existing rename_part RPC. A cheap structural
// gate picks candidates so the LLM only runs on parts that plausibly need
// renaming (mirrors detect-duplicates' heuristic-then-LLM shape).

const LOAD_CAP = 60; // most parts to scan (bounds the query + LLM size)
const MAX_CANDIDATES = 20; // most gated parts to send to the LLM
const QUOTES_PER_PART = 3; // recent quotes per candidate for LLM context
const LLM_CONFIDENCE_THRESHOLD = 0.6; // min confidence to write a rename prompt
const MAX_PROMPTS_WRITTEN = 5; // don't flood the user with rename nudges

// Canonical names too generic to be a meaningful part identity — a part called
// one of these almost always wants a more specific name. Compared against the
// part's canonical, computed over its opened name (GOO-1129).
export const GENERIC_CANONICALS = new Set<string>([
  "part",
  "voice",
  "feeling",
  "feelings",
  "emotion",
  "thing",
  "it",
  "self",
  "unknown",
  "protector",
  "exile",
  "firefighter",
  "manager",
  "me",
  "myself",
]);

const PART_N = /^part\s*\d+$/i; // "Part 1", "part2", "Part  3"

export interface RenamePart {
  id: string;
  /** Opened (the sealed copy decrypted) when loaded: the gate and the model read it. */
  name: string;
  /** canonicalizeName over the opened name (GOO-1129), not the stored column step 15 drops. */
  canonical_name: string;
  role_category: string;
  description: string | null;
}

/**
 * A part as loadRenameParts returns it: beside the opened `name`, the plaintext column as stored.
 * The prompt's plaintext text carries `stored_name` only: decision 031 never copies an opened
 * value into a plaintext column (GOO-1120).
 */
export interface LoadedRenamePart extends RenamePart {
  stored_name: string;
}

export interface ConfirmedRename {
  part: LoadedRenamePart;
  suggestedName: string;
  suggestedCanonical: string;
  confidence: number;
  reason: string;
}

/**
 * Structural gate: is this part's NAME generic/weak enough to propose a rename?
 * True when the name is role-suffix-only (canonicalizes to ""), a "Part N"
 * placeholder, or its canonical is a stock generic word. Cheap + deterministic —
 * the LLM makes the final call on the gated candidates.
 */
export function isRenameCandidate(part: RenamePart): boolean {
  const name = part.name.trim();
  if (canonicalizeName(name) === "") return true; // role-suffix-only / all-punctuation
  if (PART_N.test(name)) return true;
  return GENERIC_CANONICALS.has(part.canonical_name);
}

/** Filter to gated candidates, capped. */
export function selectRenameCandidates<P extends RenamePart>(parts: P[]): P[] {
  return parts.filter(isRenameCandidate).slice(0, MAX_CANDIDATES);
}

const SYSTEM = `You are an IFS (Internal Family Systems) therapist's assistant. You are given
numbered inner PARTS whose current names look generic or weak (e.g. "Part 1", a bare role, or a
stock word). For each, decide whether a clearer, more specific name would help — and if so, propose
one grounded in the part's description and quotes. A good IFS part name is short, evocative, and
specific (e.g. "The Inner Critic", "Little Caretaker"), never a role label alone.

Be conservative: set shouldRename false when the current name is actually fine or you cannot infer a
better one from the evidence. Never invent details not supported by the description/quotes.

A part may carry a note that it RESEMBLES a named archetype from a shared IFS reference set.
Treat that as evidence about what the part DOES — it is the strongest signal available for a
part whose own name says nothing. It is never the answer: do NOT propose the archetype's name,
or a near-copy of it. The user's own words for their part always win, and the suggestion must
still be specific to this part's description and quotes. A part with no such note simply
resembles nothing in the reference set, which is not a reason to rename it either way.

Return ONLY JSON, one entry per part:
{ "results": [ { "index": <number>, "shouldRename": true|false, "suggestedName": "…", "confidence": 0.0-1.0, "reason": "one short sentence" } ] }`;

export function buildRenameUser(
  candidates: RenamePart[],
  quotesByPart: Map<string, string[]>,
  /**
   * Nearest corpus archetype per part id, for the parts that had one above the similarity
   * floor (GOO-363). Absent for a part resembling nothing — deliberately, since a
   * least-bad match presented as a resemblance is worse than no resemblance at all.
   */
  archetypeByPart: Map<string, ArchetypeMatch> = new Map(),
): string {
  const desc = (p: RenamePart) =>
    p.description && p.description.trim() ? p.description.trim() : "(none)";
  const quotes = (p: RenamePart) => {
    const qs = quotesByPart.get(p.id) ?? [];
    return qs.length ? qs.map((q) => `"${q}"`).join("; ") : "(none)";
  };
  const archetype = (p: RenamePart) => {
    const match = archetypeByPart.get(p.id);
    return match ? ` — ${formatArchetypeHint(match)}` : "";
  };
  return (
    "PARTS:\n" +
    candidates
      .map(
        (p, i) =>
          `[${i}] name: "${p.name}" (${p.role_category}) — desc: ${desc(p)} — quotes: ${quotes(p)}${archetype(p)}`,
      )
      .join("\n")
  );
}

interface RawRename {
  index: number;
  shouldRename: boolean;
  suggestedName: string;
  confidence: number;
  reason: string;
}

export function parseRenameResults(raw: string): RawRename[] {
  let obj: Record<string, unknown> = {};
  try {
    const parsed = extractJsonObject(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
  } catch {
    /* garbage LLM output → no renames (non-fatal stage) */
  }
  const arr = Array.isArray(obj.results) ? (obj.results as unknown[]) : [];
  return arr
    .filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null)
    .map((r) => ({
      // Strict checks: Number(null|"") === 0 would misattribute to index 0, and
      // Boolean("false") === true would forge a rename. Default to NaN/false.
      index: typeof r.index === "number" ? r.index : NaN,
      shouldRename: r.shouldRename === true,
      suggestedName: typeof r.suggestedName === "string" ? r.suggestedName.trim() : "",
      confidence: typeof r.confidence === "number" ? r.confidence : 0,
      reason: typeof r.reason === "string" ? r.reason.trim() : "",
    }))
    .filter((r) => Number.isInteger(r.index));
}

/**
 * Keep confirmed renames: shouldRename, confidence >= threshold, and a
 * canonicalizable suggested name that differs from the current one and does NOT
 * collide with another existing part's canonical (a collision belongs to merge,
 * not rename — rename_part would signal it at apply time anyway). Highest
 * confidence first, capped. A suggestion echoing an opened name or alias that no stored value
 * holds is dropped too (GOO-1139): it is no new model output, and prompts.text is plaintext.
 */
export function resolveRenames(
  results: RawRename[],
  candidates: LoadedRenamePart[],
  existingCanonicals: Set<string>,
  echoSources: readonly EchoSource[] = [],
): ConfirmedRename[] {
  // Clone so a confirmed suggestion can be registered without mutating the caller's
  // set: two candidates must not both be renamed onto the SAME new canonical in one
  // batch (rename_part would signal a collision at apply time, but not emitting the
  // second prompt is more robust).
  const taken = new Set(existingCanonicals);
  const out: ConfirmedRename[] = [];
  // Process highest-confidence first so that when two candidates suggest the SAME
  // new name, the more confident one wins the in-batch dedup below (the LLM result
  // order is not guaranteed to be confidence-ranked).
  const ordered = [...results].sort((a, b) => b.confidence - a.confidence);
  for (const r of ordered) {
    if (!r.shouldRename || r.confidence < LLM_CONFIDENCE_THRESHOLD) continue;
    const part = candidates[r.index];
    if (!part) continue;
    const suggestedCanonical = canonicalizeName(r.suggestedName);
    if (suggestedCanonical === "") continue; // non-canonicalizable suggestion
    if (suggestedCanonical === part.canonical_name) continue; // no-op rename
    if (taken.has(suggestedCanonical)) continue; // collides with an existing OR earlier in-batch rename
    if (echoVerdict("detect_rename_candidates", r.suggestedName, echoSources).kind !== "free") continue; // an opened alias, or unverified
    taken.add(suggestedCanonical);
    out.push({
      part,
      suggestedName: r.suggestedName,
      suggestedCanonical,
      confidence: r.confidence,
      reason: r.reason,
    });
  }
  out.sort((x, y) => y.confidence - x.confidence);
  return out.slice(0, MAX_PROMPTS_WRITTEN);
}

/** Group recent non-empty quotes by part id (input order = newest first), capped per part. */
export function groupQuotes(
  rows: { part_id: string; quote: string | null }[],
  perPart: number,
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const row of rows) {
    const q = (row.quote ?? "").trim();
    if (!q) continue;
    const list = map.get(row.part_id) ?? [];
    if (list.length >= perPart) continue;
    list.push(q);
    map.set(row.part_id, list);
  }
  return map;
}

/** The sealed text this stage reads (decision 031 step 9b, GOO-1120). */
const PART_TEXT = {
  name: { table: "parts", column: "name" },
  description: { table: "parts", column: "description" },
} as const;
const QUOTE = { quote: { table: "entry_parts", column: "quote" } } as const;

/**
 * The user's most-seen parts, their text opened and canonical computed over the opened name, the
 * stored plaintext name beside the opened one. Exported for the tests.
 */
export async function loadRenameParts(userId: string, openerDeps: OpenerDeps = {}): Promise<LoadedRenamePart[]> {
  const sealed = await sql<Omit<RenamePart, "canonical_name">[]>`
    select id, name, name_enc, role_category, description, description_enc
    from public.parts
    where user_id = ${userId}
    order by frequency desc, last_seen desc nulls last
    limit ${LOAD_CAP}
  `;
  const { rows } = await openRows(userId, sealed, PART_TEXT, openerDeps);
  return rows.map((p, i) => ({ ...p, canonical_name: canonicalizeName(p.name), stored_name: sealed[i]!.name }));
}

/**
 * The most recent QUOTES_PER_PART quotes per candidate, newest first, opened. Exported for the
 * tests.
 *
 * Bounded in SQL to the most recent QUOTES_PER_PART quotes per candidate so a
 * long-lived user's entry_parts can't pull an unbounded result set per run.
 * GOO-1040: never from an entry under a begun delete (deleting_at), as every other
 * cross-entry read: the model's `reason` lands in a rename prompt keyed on THIS entry,
 * which delete_entry's prompt scrub does not reach.
 */
export async function loadRecentQuotes(
  userId: string,
  partIds: readonly string[],
  openerDeps: OpenerDeps = {},
): Promise<{ part_id: string; quote: string | null }[]> {
  const sealed = await sql<{ part_id: string; quote: string | null; quote_enc: Uint8Array | null }[]>`
    select part_id, quote, quote_enc from (
      select
        ep.part_id,
        ep.quote,
        ep.quote_enc,
        row_number() over (partition by ep.part_id order by ep.created_at desc) as rn
      from public.entry_parts ep
      join public.entries e on e.id = ep.entry_id and e.deleting_at is null
      where ep.user_id = ${userId}
        and ep.part_id in ${sql([...partIds])}
        and (ep.quote is not null or ep.quote_enc is not null)
    ) ranked
    where rn <= ${QUOTES_PER_PART}
  `;
  return (await openRows(userId, sealed, QUOTE, openerDeps)).rows;
}

export const detectRenameCandidatesStage: Stage = {
  name: "detecting_rename_candidates",
  // Its own taint scope inside the run's (GOO-1146).
  run: (ctx) => withTaintScope(() => runDetectRenameCandidates(ctx)),
};

async function runDetectRenameCandidates(ctx: StageContext): Promise<void> {
  // The names the prompt can show, read before its reads (the candidates below, the roster
  // block) and kept across the model call for the echo check (GOO-1139, echo.ts).
  const promptParts = await loadPartEchoSources(sql, ctx.userId);
  const parts = await loadRenameParts(ctx.userId);
  if (parts.length === 0) return;

  // A part whose rename suggestion the user already dismissed or answered is not sent (GOO-939).
  const settled = await loadSettledRenameTargets(sql, ctx.userId);
  const candidates = selectRenameCandidates(parts.filter((p) => !settled.has(p.id)));
  if (candidates.length === 0) return;

  const quotesByPart = groupQuotes(
    await loadRecentQuotes(ctx.userId, candidates.map((p) => p.id)),
    QUOTES_PER_PART,
  );

  // Ground each candidate in the shared archetype corpus, where one is close enough
  // (GOO-363). Sequential rather than parallel: this runs on at most MAX_CANDIDATES
  // parts in a post-enrichment stage nobody is waiting on, and a burst of embedding
  // calls is the kind of thing that earns a 429 for the whole worker.
  const archetypeByPart = new Map<string, ArchetypeMatch>();
  for (const part of candidates) {
    try {
      const vector = await embed(corpusEmbeddingText(part.name, part.description));
      const match = await nearestArchetype(vector);
      if (match) archetypeByPart.set(part.id, match);
    } catch (err) {
      // GOO-1040: a begun delete aborts the stage; only a real failure degrades.
      rethrowIfFenced(err);
      // One part losing its grounding is not worth failing the stage: the prompt
      // simply carries no resemblance for it, which is what shipped before this.
      console.warn("archetype grounding failed for one part (non-fatal)", err);
    }
  }

  const raw = await chat({
    model: config.models.analyze,
    system: await withPartsRoster(SYSTEM, ctx.userId),
    user: buildRenameUser(candidates, quotesByPart, archetypeByPart),
    temperature: 0.3,
    // Derived from the candidate cap above, not a fixed number: the reply carries
    // one object per candidate, so the two must move together (GOO-351).
    maxTokens: resultsListBudget(MAX_CANDIDATES),
    json: true,
  });

  // Build the collision set from ALL of the user's part canonicals, not just the
  // LOAD_CAP-limited `parts` scan — otherwise a suggestion could collide with an
  // older, low-frequency part beyond the cap and emit a rename that conflicts at
  // apply time. Over the opened names, in memory (GOO-1129).
  const existingCanonicals = new Set((await loadPartCanonicals(sql, ctx.userId)).map((r) => r.canonical_name));
  // Every part, aliases too: the roster block shows the model all of them (GOO-1139). Then the
  // prompt snapshot, which still holds a part deleted while the model answered (echo.ts).
  const echoSources = [...(await loadPartEchoSources(sql, ctx.userId)), ...promptParts];
  const confirmed = resolveRenames(parseRenameResults(raw), candidates, existingCanonicals, echoSources);
  // Don't wipe the open set on a failed/empty pass — only replace when we have
  // fresh confirmations (matches suggest-prompts / detect-duplicates).
  if (confirmed.length === 0) return;

  // Replace this stage's open slice atomically (rename only; leave other prompt
  // types + answered/dismissed history untouched). A stale prompt whose part was
  // renamed/deleted is filtered client-side by its missing target.
  // The keys for the prompts' sealed copies (goodparts-cje), loaded before the fence's account lock
  // so no KMS wait holds it (name-keys.ts).
  const keys = await loadNameKeys(ctx.userId);
  try {
    await sql.begin(async (tx) => {
      // GOO-835: the journal this run read may have been deleted during the model call.
      if (!(await stageWriteFence(tx, ctx))) return;
      await replaceOpenRenamePrompts(tx, ctx.userId, confirmed, ctx.entryId, keys);
    });
  } finally {
    keys.release();
  }
}

/** Replace this stage's open slice of rename prompts with fresh confirmations. */
export async function replaceOpenRenamePrompts(
  tx: any,
  userId: string,
  confirmed: readonly ConfirmedRename[],
  entryId: string,
  keys: NameKeys,
): Promise<void> {
  // A rename's suggested name sits in its text and payload, and the app shows no rename without
  // it: when the prompt could have shown what the plaintext does not hold, this run writes no
  // rename prompts at all, and the open ones stay (GOO-1146 B3, Nick 2026-10-20).
  if (isTainted()) return;
  await tx`delete from public.prompts where user_id = ${userId} and status = 'open' and type = 'rename'`;
  for (const c of confirmed) {
    // The part's STORED name: prompts.text is a plaintext column (GOO-1120). The suggestion is
    // model output.
    const text = `Your part "${c.part.stored_name}" could use a clearer name. Does "${c.suggestedName}" fit — or what would you call it?`;
    const payload = {
      suggestedName: c.suggestedName,
      confidence: c.confidence,
      reason: c.reason,
      entryId,
    };
    // A part whose rename suggestion the user already dismissed or answered is not asked again
    // (GOO-939); the stage also drops it before the model call. Written with its sealed copies
    // (goodparts-cje).
    await insertPromptSealed(
      tx,
      keys,
      { userId, type: "rename", text, targetKind: "part", targetId: c.part.id, payload, priority: 4, sourceEntryId: entryId },
      {
        unless: (db) => db`
          select 1 from public.prompts
          where user_id = ${userId}::uuid and type = 'rename' and target_kind = 'part'
            and target_id = ${c.part.id}::uuid and status in ('dismissed', 'answered')`,
      },
    );
  }
}
