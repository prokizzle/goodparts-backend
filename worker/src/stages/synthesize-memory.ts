import { DeleteBegunError } from "./entry-alive-fence.ts";
import { withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { SECOND_PERSON } from "./voice.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import { openRows } from "../sealing/open-rows.ts";
import type { OpenerDeps } from "../sealing/opener.ts";
import { loadPersonsRoster, personsRosterBlock } from "./persons-roster.ts";
import type { Stage, StageContext } from "./types.ts";
import { withTaintScope } from "../sealing/taint.ts";
import { retrieveSimilarEntries, type SimilarEntryRow } from "../retrieval.ts";
import { classifyDepth, depthReflectionInstruction, type DepthGatePart } from "./depthGate.ts";
import { CRISIS_REFLECTION_GUIDANCE, detectCrisisSignal } from "../crisisSignal.ts";
import { UNDATED_ENTRY, writtenDate } from "./writtenDate.ts";
import { loadSynthesisStats } from "./synthesis-stats.ts";
import {
  INSIGHT_GATE,
  cadenceDecision,
  cadenceLogLine,
  gateThresholds,
  passesEvidenceGate,
  type GateReason,
  type GateThresholds,
} from "./insight-gate.ts";
import { loadCitedDays } from "./insight-evidence.ts";
import type { InsightWrite } from "./insight-carry-forward.ts";
import { updateKeyInsightsOnly, upsertMemory, writeInsightTransaction } from "./insight-write.ts";

export const SYSTEM = `You are maintaining a reflection memory for a parts-based (Internal Family
Systems) journaling user. This summary should provide compassionate, consistent reflection
context over time. Be compassionate and insightful. Keep the summary under 200 words.

${SECOND_PERSON}

When REFLECTION MODE is not crisis, also surface 0-4 insights, each a pattern across entries,
written in that same second-person voice, for display in the app.

${CRISIS_REFLECTION_GUIDANCE}
Return ONLY valid JSON of this shape:
{
  "summary": "Compassionate narrative of the journey so far, addressed to the user as you",
  "insights": [
    { "type": "pattern|theme|growth|tender", "title": "short headline, 6 words or fewer",
      "body": "1-2 warm, non-clinical sentences for a card",
      "detail": "2-4 short paragraphs, under 180 words, adding useful context without repeating body",
      "priority": 1-5, "sourceEntries": [1, 2], "sourceParts": [1] }
  ],
  "activeParts": ["currently active part names"],
  "recurringThemes": ["theme1", ...],
  "triggerPatterns": ["pattern1", ...],
  "growthAreas": ["area1", ...]
}

"sourceEntries" and "sourceParts" cite the numbered entries and parts the insight actually
drew on. They are shown to the user as evidence, so cite only records the claim genuinely rests
on. Never cite an unlisted number.

When body or detail draws on a specific entry, cite it inline ONLY as (entry N), where N is that
entry's number in the numbered list, at the end of the clause it supports and before that
clause's punctuation: "the tightness came back before the review (entry 4)." Cite several
together as (entry 2; entry 5). An inline citation is never a date and never a title: the app
replaces each (entry N) with a link to that entry.

An insight is a pattern across entries, never a restatement of one entry. Each insight must meet
the evidence bar stated under HISTORY: enough cited entries, from enough different days, spanning
enough time, with no more than half of its citations from any one day. An insight that misses the
bar is discarded. Return fewer insights, or none, rather than stretch a pattern to reach it.

Entries are dated where their date is known. When the sentence itself needs to place an entry
in time, name its date in the prose or say "an earlier entry", never in parentheses, and
never with relative time such as "yesterday", "today" or "last week": insights stay on screen
for days, and two entries can be from the same day.`;

export interface GeneratedInsight {
  type: string;
  title: string;
  body: string;
  detailBody: string | null;
  priority: number;
  /** 1-based indices into every numbered entry shown in the prompt. */
  sourceEntries: number[];
  /** 1-based indices into the numbered parts shown in the prompt. */
  sourceParts: number[];
}

export interface MemorySynthesis {
  summary: string;
  insights: GeneratedInsight[];
  activeParts: string[];
  recurringThemes: string[];
  triggerPatterns: string[];
  growthAreas: string[];
}

// Icon + accent (app palette) per insight type, with a neutral fallback.
const INSIGHT_STYLE: Record<string, { icon: string; accent: string }> = {
  pattern: { icon: "🔄", accent: "#c4956a" },
  theme: { icon: "🍃", accent: "#5c6b5a" },
  growth: { icon: "🌱", accent: "#5c8a54" },
  tender: { icon: "💛", accent: "#a67a4f" },
};
const DEFAULT_INSIGHT_STYLE = { icon: "✨", accent: "#c4956a" };
const KNOWN_INSIGHT_TYPES = new Set(Object.keys(INSIGHT_STYLE));

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => String(v)).filter((s) => s.length > 0) : [];
}

// Coerce LLM-supplied priority to a safe integer in [1,5] (the column is integer;
// NaN/Infinity/out-of-range would otherwise throw on insert). Defaults to 3.
export function clampPriority(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 3;
  return Math.min(5, Math.max(1, Math.round(n)));
}

/**
 * The 1-based source indices an insight claims to rest on, keeping only what can actually
 * be resolved: positive integers, deduped, in first-seen order.
 *
 * Strict on purpose. These become the entries shown to the user as "this is where that
 * came from", so a malformed or invented citation must degrade to no evidence rather than
 * to the wrong evidence — pointing a user at an entry that had nothing to do with the
 * claim is worse than showing them nothing.
 */
export function parseSourceEntries(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<number>();
  for (const v of value) {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1) continue;
    seen.add(v);
  }
  return [...seen];
}

/**
 * Source indices → ids, dropping any index the prompt never showed.
 *
 * The out-of-range drop is the hallucination guard: the model can only cite what
 * `buildPrompt` numbered, so an index past the end of the source list is invention and is
 * discarded rather than clamped onto a neighbouring entry.
 */
function resolveSourceIds(indices: number[], sources: ReadonlyArray<{ id: string }>): string[] {
  const ids = new Set<string>();
  for (const i of indices) {
    const source = sources[i - 1];
    if (source) ids.add(source.id);
  }
  return [...ids];
}

export function resolveSourceEntryIds(indices: number[], entries: ReadonlyArray<SimilarEntryRow>): string[] {
  return resolveSourceIds(indices, entries);
}

export function resolveSourcePartIds(indices: number[], parts: { id: string }[]): string[] {
  return resolveSourceIds(indices, parts);
}

/** One of an insight's verified evidence entries and its UTC day (loadCitedDays's key). */
export interface CitedDay {
  id: string;
  day: string;
}

const CITATION_PART = String.raw`entry\s*#?\s*\d+|\d{4}-\d{2}-\d{2}`;
/** A parenthesized citation group, "(entry 3)", "(2026-10-08)" or "(entry 3; 2026-10-08)",
 *  with the horizontal whitespace around it (so a dropped group can take a space with it), or a
 *  prose-form "entry 3". */
const INLINE_CITATION = new RegExp(
  String.raw`([ \t]*)\(\s*((?:${CITATION_PART})(?:\s*[;,]\s*(?:${CITATION_PART}))*)\s*\)([ \t]*)|\bentry\s*#?\s*(\d+)\b`,
  "gi",
);
const ORDINAL_PART = /^entry\s*#?\s*(\d+)$/i;

/** One part of a citation group: a token, the part as written (an unresolved ordinal), or null
 *  (a date that does not resolve to exactly one entry, dropped). */
function resolveCitationPart(part: string, entries: ReadonlyArray<{ id: string }>, cited: ReadonlyArray<CitedDay>): string | null {
  const ordinal = ORDINAL_PART.exec(part);
  if (ordinal) {
    const entry = entries[Number(ordinal[1]) - 1];
    return entry ? `[entry:${entry.id}]` : part;
  }
  const onDay = cited.filter((c) => c.day === part);
  return onDay.length === 1 ? `[entry:${onDay[0]!.id}]` : null;
}

/** GOO-455: the model cites entries inline as "(entry 3)" using the PROMPT's
 *  numbering — which only this stage can resolve (the client's evidence array
 *  is the cited subset, not the prompt list). Rewrite resolvable citations to
 *  stable id-carrying tokens the client can render as links. An out-of-range
 *  ordinal stays as written — same never-wrong-evidence rule as resolveSourceIds:
 *  degraded prose beats a link to an entry that had nothing to do with the claim.
 *
 *  Prose-form citations tokenize too ("In entry 11, you described…" — found live
 *  on 2026-08-17): the system prompt asks for the parenthesized form, but the
 *  model does not always comply, and a raw prompt ordinal is meaningless to the
 *  user (they have never seen entries numbered). `entry\s*#?\s*N` covers
 *  "entry 3", "Entry 3" and "entry #3"; the token this function writes is never
 *  re-matched ("entry:" has no ordinal after a word boundary).
 *
 *  GOO-1010, the token contract with the app (insightRefs.ts):
 *  - A parenthesized citation KEEPS its parentheses: "(entry 3)" -> "([entry:<uuid>])". The app
 *    consumes parentheses that wrap a token group and draws them once, so the sentence reads
 *    "…you felt it again (Morning walk)." with no doubled "((…))".
 *  - A group stays in one parenthesis, parts joined by "; ": "(entry 1, entry 3)" ->
 *    "([entry:a]; [entry:c])", which the app shows as "(A; B)". Repeated parts are deduped.
 *  - A prose citation ("In entry 2, you…") is a noun in the sentence, so its token is bare. Rows
 *    stored before GOO-1010 also hold bare tokens where "(entry N)" lost its parentheses, so the
 *    app tells the two apart by position: a bare token after a preposition or at the start of a
 *    sentence stays bare ("In Morning walk, you…"); anywhere else it is drawn in parentheses.
 *  - Since GOO-1005 the model also cites dates, "(2026-10-08)". A date resolves only against
 *    `cited`, the insight's own gate-verified evidence with its UTC day (the gate's key,
 *    coalesce(occurred_at, created_at)), and only when exactly one of them is on that day. An
 *    ambiguous or unmatched date is dropped; a group with nothing left is removed with the space
 *    before it, so no double space or space before punctuation remains. A bare date outside a
 *    citation parenthesis is prose and is left alone. */
export function tokenizeEntryRefs(
  text: string,
  entries: ReadonlyArray<{ id: string }>,
  cited: ReadonlyArray<CitedDay> = [],
): string {
  return text.replace(
    INLINE_CITATION,
    (
      match: string,
      lead: string | undefined,
      group: string | undefined,
      trail: string | undefined,
      proseOrd: string | undefined,
      offset: number,
    ) => {
      if (group === undefined) {
        const entry = entries[Number(proseOrd) - 1];
        return entry ? `[entry:${entry.id}]` : match;
      }
      const parts = group.split(/\s*[;,]\s*/).map((part) => resolveCitationPart(part, entries, cited));
      const kept = [...new Set(parts.filter((part): part is string => part !== null))];
      if (kept.length > 0) return `${lead}(${kept.join("; ")})${trail}`;
      // Dropped: mid-line it takes the space before it ("rested (date)." -> "rested."); at the
      // start of a line, the space after it ("(date) You" -> "You").
      const atLineStart = offset === 0 || text[offset - 1] === "\n";
      return atLineStart ? "" : (trail ?? "");
    },
  );
}
/** A parsed reply, with where each surviving insight sat in the model's raw `insights` array. */
export interface ParsedReply {
  memory: MemorySynthesis;
  /** 1-based raw-reply position of each `memory.insights` entry, in the same order. */
  replyIndices: number[];
  /** How many proposals the raw reply's `insights` array held, malformed ones included. */
  proposed: number;
}

export function parseMemory(raw: string): MemorySynthesis {
  return parseMemoryReply(raw).memory;
}

export function parseMemoryReply(raw: string): ParsedReply {
  let obj: Record<string, unknown> = {};
  try {
    const parsed = extractJsonObject(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
  } catch {
    /* malformed LLM output → empty synthesis: no reflection is stored, but the stage
       still records the cadence stamp */
  }
  const rawInsights = Array.isArray(obj.insights) ? (obj.insights as unknown[]) : [];
  const parsed = rawInsights
    .map((i, position) => ({ insight: parseInsight(i), index: position + 1 }))
    .filter((p): p is { insight: GeneratedInsight; index: number } => p.insight !== null);
  return {
    memory: {
      summary: String(obj.summary ?? ""),
      insights: parsed.map((p) => p.insight),
      activeParts: toStringArray(obj.activeParts),
      recurringThemes: toStringArray(obj.recurringThemes),
      triggerPatterns: toStringArray(obj.triggerPatterns),
      growthAreas: toStringArray(obj.growthAreas),
    },
    replyIndices: parsed.map((p) => p.index),
    proposed: rawInsights.length,
  };
}

/** One raw proposal as an insight, or null when it is not an object or lacks a title or body. */
function parseInsight(value: unknown): GeneratedInsight | null {
  if (typeof value !== "object" || value === null) return null;
  const i = value as Record<string, unknown>;
  const t = String(i.type ?? "pattern").toLowerCase();
  const detail = typeof i.detail === "string" ? i.detail.trim() : "";
  const insight = {
    type: KNOWN_INSIGHT_TYPES.has(t) ? t : "pattern",
    title: String(i.title ?? "").trim(),
    body: String(i.body ?? "").trim(),
    detailBody: detail || null,
    priority: clampPriority(i.priority),
    sourceEntries: parseSourceEntries(i.sourceEntries),
    sourceParts: parseSourceEntries(i.sourceParts),
  };
  return insight.title.length > 0 && insight.body.length > 0 ? insight : null;
}

export interface InsightSourceEntry extends SimilarEntryRow {
  id: string;
  summary: string | null;
  themes: string[] | null;
  created_at: Date | string | null;
}

/**
 * GOO-1005: the entries the model may cite, LATEST excluded, shaped to INSIGHT_GATE.pool.
 *
 * The old pool (the 10 newest takes plus 5 echoes) could all come from one afternoon, so the
 * model had nothing to build a cross-day pattern from. Now: the newest takes, then one take per
 * earlier active day (newest day first), then echoes by meaning, deduped in that order and capped
 * so the prompt numbers at most `maxPool` entries with LATEST. `perDay` is the newest take of each
 * day; a day whose newest take is already in `newest` is simply skipped, so the sample spreads
 * across days instead of reaching back into the same ones.
 */
export function shapeInsightPool<R extends { id: string }, E extends { id: string }>(
  latestId: string,
  newest: ReadonlyArray<R>,
  perDay: ReadonlyArray<R>,
  echoes: ReadonlyArray<E> = [],
): { recent: R[]; echoes: E[] } {
  const { pool } = INSIGHT_GATE;
  const seen = new Set<string>([latestId]);
  const pick = <T extends { id: string }>(rows: ReadonlyArray<T>, max: number): T[] => {
    const out: T[] = [];
    for (const row of rows) {
      if (out.length >= max) break;
      if (!row.id || seen.has(row.id)) continue;
      seen.add(row.id);
      out.push(row);
    }
    return out;
  };
  const recent = [...pick(newest, pool.newestTakes), ...pick(perDay, pool.perDayMax)];
  return { recent, echoes: pick(echoes, echoRoom(recent.length)) };
}

/** How many echoes still fit: the pool cap, less LATEST and the recent entries, at most similarMax. */
export function echoRoom(recentCount: number): number {
  const { pool } = INSIGHT_GATE;
  return Math.max(0, Math.min(pool.similarMax, pool.maxPool - 1 - recentCount));
}

interface PartRow {
  id: string;
  name: string;
  role_category: string;
  frequency: number;
}

export function buildInsightSourceEntries(
  latest: InsightSourceEntry,
  recent: InsightSourceEntry[],
  echoes: SimilarEntryRow[],
): InsightSourceEntry[] {
  const seen = new Set<string>();
  return [latest, ...recent, ...echoes].filter((entry): entry is InsightSourceEntry => {
    if (!entry.id || seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
}

interface MemoryRow {
  summary: string | null;
  key_insights: string[];
  recurring_themes: string[];
  trigger_patterns: string[];
}

/** The user's enriched takes, for the HISTORY line and the gate's N. Days are UTC "YYYY-MM-DD". */
export interface InsightHistory {
  takeCount: number;
  firstDay: string | null;
  lastDay: string | null;
}

function historySection(history: InsightHistory | null): string {
  if (!history) return "";
  const t = gateThresholds(history.takeCount);
  const n = history.takeCount;
  const { pool } = INSIGHT_GATE;
  const span = history.firstDay && history.lastDay ? `, written ${history.firstDay} to ${history.lastDay}` : "";
  const share = t.maxShareOneDay === 0.5 ? "half" : `${Math.round(t.maxShareOneDay * 100)}%`;
  const bar =
    `cite at least ${t.minEntries} entries, from at least ${t.minDistinctDays} different days, spanning at least ` +
    `${t.minSpanDays} days from the oldest cited entry to the newest, with no more than ${share} from any one day`;
  return `HISTORY:
- ${n} journal ${n === 1 ? "entry" : "entries"}${span}.
- RECENT ENTRIES holds the newest entries, then one entry from each of up to ${pool.perDayMax} earlier days in the last ${pool.perDayDays} days.
- Evidence bar for each insight: ${bar}.

`;
}

export function buildPrompt(
  current: MemoryRow | null,
  parts: PartRow[],
  recent: InsightSourceEntry[],
  latest: InsightSourceEntry,
  echoes: SimilarEntryRow[] = [],
  personsRoster: string | null = null,
  depthInstruction: string = depthReflectionInstruction("self_led"),
  history: InsightHistory | null = null,
): string {
  const currentMemory = current
    ? JSON.stringify({
        summary: current.summary,
        keyInsights: current.key_insights,
        recurringThemes: current.recurring_themes,
        triggerPatterns: current.trigger_patterns,
      })
    : "No prior memory — this is early in their journey.";

  const partsList =
    parts.length > 0
      ? parts.map((p, index) => `[part ${index + 1}] ${p.name} (${p.role_category}, seen ${p.frequency}x)`).join("\n")
      : "none yet";

  const sourceEntries = buildInsightSourceEntries(latest, recent, echoes);
  const sourceNumber = new Map(sourceEntries.map((entry, index) => [entry.id, index + 1]));

  const recentSummaries =
    recent.length > 0
      ? recent
          .map((e) => {
            const themes = e.themes && e.themes.length > 0 ? ` [themes: ${e.themes.join(", ")}]` : "";
            const date = writtenDate(e.created_at);
            return `[entry ${sourceNumber.get(e.id)}] ${date ? `(${date}) ` : ""}${e.summary ?? "(no summary)"}${themes}`;
          })
          .join("\n")
      : "none yet";

  const latestThemes = latest.themes && latest.themes.length > 0 ? latest.themes.join(", ") : "none";

  // Dated, and labelled as OLDER and non-consecutive, because the model must not read
  // them as the continuation of RECENT ENTRIES. They are deliberately out of sequence --
  // that is the entire signal ("this rhymes with something from months ago") and it would
  // become noise if presented as though it were part of the recent run.
  // Numbered in the shared entry list so an insight can cite any supplied entry.
  const echoLines = echoes
    .map((e) => {
      const date = writtenDate(e.created_at) ?? "unknown date";
      const themes = e.themes && e.themes.length > 0 ? ` [themes: ${e.themes.join(", ")}]` : "";
      return `[entry ${sourceNumber.get(e.id)}] (${date}) ${e.summary ?? "(no summary)"}${themes}`;
    })
    .join("\n");

  const echoSection =
    echoes.length > 0
      ? `\n\nEARLIER ENTRIES THAT ECHO THIS ONE (retrieved by meaning, NOT recent, not in order):\n${echoLines}`
      : "";

  // GOO-454: insights are user-facing prose; without the roster they copy
  // whatever spelling the source summaries carried.
  const rosterSection = personsRoster ? `\n\n${personsRoster}` : "";

  return `CURRENT MEMORY:
${currentMemory}

THEIR PARTS SYSTEM (${parts.length} parts total):
${partsList}

${historySection(history)}RECENT ENTRIES:
${recentSummaries}${echoSection}

LATEST ENTRY:
- [entry ${sourceNumber.get(latest.id)}] Summary: ${latest.summary ?? "(no summary)"}
- Written: ${writtenDate(latest.created_at) ?? UNDATED_ENTRY}
- Themes: ${latestThemes}${rosterSection}

REFLECTION MODE:
${depthInstruction}

Update the reflection memory.`;
}

/** An insight that passed the gate, with the verified entry ids it may store as evidence. */
export interface GatedInsight extends GeneratedInsight {
  evidenceIds: string[];
}

/** `malformed`: a proposal parseMemory filtered out (not an object, or no title or body). */
export type GateDropReason = GateReason | "over_limit" | "malformed";

export interface GateOutcome {
  kept: GatedInsight[];
  /** `index` is the proposal's 1-based position in the model's raw reply, ascending. */
  dropped: { index: number; reasons: GateDropReason[] }[];
}

/** Where the parsed insights sat in the raw reply; see ParsedReply. */
export interface ReplyPositions {
  indices: ReadonlyArray<number>;
  proposed: number;
}

/**
 * GOO-1005: which insights may be stored. `citedDays` maps every cited id that public.entries holds
 * as this user's enriched take to its UTC day; an id missing from it (an import, another user's
 * entry, a deleted one) is neither counted nor stored. The first `maxInsights` that pass are kept.
 */
export function gateInsights(
  insights: ReadonlyArray<GeneratedInsight>,
  sourceEntries: ReadonlyArray<SimilarEntryRow>,
  citedDays: ReadonlyMap<string, string>,
  thresholds: GateThresholds,
  reply: ReplyPositions = { indices: insights.map((_, i) => i + 1), proposed: insights.length },
): GateOutcome {
  const kept: GatedInsight[] = [];
  const dropped: GateOutcome["dropped"] = [];
  insights.forEach((insight, i) => {
    const index = reply.indices[i] ?? i + 1;
    const evidenceIds = resolveSourceEntryIds(insight.sourceEntries, sourceEntries).filter((id) => citedDays.has(id));
    const verdict = passesEvidenceGate(
      evidenceIds.map((id) => ({ id, day: citedDays.get(id)! })),
      thresholds,
    );
    if (!verdict.ok) dropped.push({ index, reasons: verdict.reasons });
    else if (kept.length >= INSIGHT_GATE.maxInsights) dropped.push({ index, reasons: ["over_limit"] });
    else kept.push({ ...insight, evidenceIds });
  });
  const parsed = new Set(reply.indices);
  for (let index = 1; index <= reply.proposed; index++) {
    if (!parsed.has(index)) dropped.push({ index, reasons: ["malformed"] });
  }
  return { kept, dropped: dropped.sort((a, b) => a.index - b.index) };
}

/**
 * The gate's verdict as one structured log line. Content-free on purpose: counts, reason codes and
 * reply positions only, never a title, a body, an id or the account. GOO-971's worker_job_runs row
 * has no column that could carry it without a schema change, so it goes to the log.
 */
export function gateLogLine(outcome: GateOutcome, takeCount: number, thresholds: GateThresholds): string {
  const reasonCounts: Partial<Record<GateDropReason, number>> = {};
  for (const { reasons } of outcome.dropped) {
    for (const reason of reasons) reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
  }
  return JSON.stringify({
    event: "insight_gate",
    takeCount,
    minEntries: thresholds.minEntries,
    proposed: outcome.kept.length + outcome.dropped.length,
    kept: outcome.kept.length,
    reasonCounts,
    dropped: outcome.dropped,
  });
}

interface LatestRow {
  summary: string | null;
  themes: string[] | null;
  written_at: Date | string | null;
  /** GOO-1040: set while a single-entry delete of this entry is under way. */
  deleting_at?: Date | string | null;
}

/**
 * GOO-1005: titles of the user's active insights (expires_at null or in the future, the app's
 * read). memory.key_insights must name only insights that passed the gate, but migration
 * 20261008000020 and its trigger expire insights without touching key_insights, so the stored
 * array can name expired, ungated insights. The prompt reads this instead of the stored array; a
 * keep-on-fail write uses revalidateActiveInsights, which also re-applies the full gate.
 *
 * GOO-1040: no run starts while a delete is begun on the account (account-delete-gate.ts), and one
 * that a begin overtakes cannot write (DeleteBegunError), so no insight is filtered here per entry.
 */
export async function loadActiveInsightTitles(db: typeof sql, userId: string, openerDeps: OpenerDeps = {}): Promise<string[]> {
  const rows = await db<{ title: string; title_enc: Uint8Array | null }[]>`
    select title, title_enc
      from public.insights where user_id = ${userId} and (expires_at is null or expires_at > now())
     order by created_at desc, priority desc
  `;
  // A title that did not open and has no plaintext (GOO-1146 B3) is no title to show the model.
  return (await openRows(userId, rows, SEALED.insightTitle, openerDeps)).rows
    .map((r) => r.title)
    .filter((title): title is string => typeof title === "string");
}

/**
 * The sealed columns synthesis reads (decision 031 step 9b, GOO-1120). Each query selects
 * `<key>_enc` beside `<key>`, and openRows opens it, the plaintext the fallback until step 15.
 */
const SEALED = {
  insightTitle: { title: { table: "insights", column: "title" } },
  memory: {
    summary: { table: "memory", column: "summary" },
    recurring_themes: { table: "memory", column: "recurring_themes" },
    trigger_patterns: { table: "memory", column: "trigger_patterns" },
  },
  partName: { name: { table: "parts", column: "name" } },
  entry: {
    summary: { table: "entries", column: "summary" },
    themes: { table: "entries", column: "themes" },
  },
} as const;

type Sealed<R, F> = R & Record<`${keyof F & string}_enc`, Uint8Array | null>;

/**
 * The stored memory, without key_insights: the prompt names the active insights' titles instead
 * (loadActiveInsightTitles), so the stored array is never read.
 */
export async function loadStoredMemory(
  userId: string,
  openerDeps: OpenerDeps = {},
): Promise<Omit<MemoryRow, "key_insights"> | null> {
  const rows = await sql<Sealed<Omit<MemoryRow, "key_insights">, typeof SEALED.memory>[]>`
    select summary, summary_enc, recurring_themes, recurring_themes_enc, trigger_patterns, trigger_patterns_enc
    from public.memory where user_id = ${userId}
  `;
  return (await openRows(userId, rows, SEALED.memory, openerDeps)).rows[0] ?? null;
}

/** The user's parts as the prompt lists them, most seen first. */
export async function loadPromptParts(userId: string, openerDeps: OpenerDeps = {}): Promise<PartRow[]> {
  const rows = await sql<Sealed<PartRow, typeof SEALED.partName>[]>`
    select id, name, name_enc, role_category, frequency
    from public.parts
    where user_id = ${userId}
    order by frequency desc, last_seen desc nulls last
    limit 50
  `;
  return (await openRows(userId, rows, SEALED.partName, openerDeps)).rows;
}

/**
 * The entry this run is for, owner-scoped (an entry a claim moved to another account yields
 * nothing rather than crossing owner scopes into this user's prompt, Copilot on #795).
 * GOO-927: its written date by retrieval.ts's expression, so the model dates it as it dates the
 * echoes; an undated import stays undated. GOO-1005: its summary and themes too, because
 * post-enrichment builds its StageContext without `analysis` (pipeline.ts), and LATEST used to
 * reach the model as "(no summary)" with no themes: the newest entry was invisible.
 * GOO-1040: deleting_at too. A delete begun on this take after the run passed the gate (the
 * resynthesis handler picks its latest take minutes before this stage runs) aborts it as a
 * begun delete: nothing goes to the model, and the runner re-sends rather than counting a failure.
 */
export async function loadLatestEntry(
  entryId: string,
  userId: string,
  openerDeps: OpenerDeps = {},
): Promise<LatestRow | undefined> {
  const rows = await sql<Sealed<LatestRow, typeof SEALED.entry>[]>`
    select summary, summary_enc, themes, themes_enc, deleting_at,
           case when source = 'import' and occurred_at is null then null
                else coalesce(occurred_at, created_at) end as written_at
    from public.entries where id = ${entryId} and user_id = ${userId}
  `;
  return (await openRows(userId, rows, SEALED.entry, openerDeps)).rows[0];
}

/**
 * GOO-620: takes only. Recency is by created_at, so an import here would be presented as recent
 * writing (017:28-30). GOO-1005: imports are not insight evidence at all, so no part of the pool
 * reads them.
 */
export async function loadNewestTakes(
  userId: string,
  entryId: string,
  openerDeps: OpenerDeps = {},
): Promise<InsightSourceEntry[]> {
  const rows = await sql<Sealed<InsightSourceEntry, typeof SEALED.entry>[]>`
    select id, summary, summary_enc, themes, themes_enc, created_at
    from public.entries
    where user_id = ${userId} and status = 'enriched' and source = 'take' and id <> ${entryId} and deleting_at is null
    order by created_at desc
    limit ${INSIGHT_GATE.pool.newestTakes}
  `;
  return (await openRows(userId, rows, SEALED.entry, openerDeps)).rows;
}

/**
 * GOO-1005: one take per active day, newest day first, so the model sees the user's spread of
 * days and not one afternoon. Over-fetched by newestTakes because a day whose newest take is
 * already in `newest` is skipped by shapeInsightPool.
 */
export async function loadPerDayTakes(
  userId: string,
  entryId: string,
  openerDeps: OpenerDeps = {},
): Promise<InsightSourceEntry[]> {
  const { pool } = INSIGHT_GATE;
  const rows = await sql<Sealed<InsightSourceEntry, typeof SEALED.entry>[]>`
    select id, summary, summary_enc, themes, themes_enc, written as created_at
    from (
      select distinct on (day) id, summary, summary_enc, themes, themes_enc, written, day
      from (
        select id, summary, summary_enc, themes, themes_enc, coalesce(occurred_at, created_at) as written,
               (coalesce(occurred_at, created_at) at time zone 'UTC')::date as day
        from public.entries
        where user_id = ${userId} and status = 'enriched' and source = 'take' and id <> ${entryId} and deleting_at is null
          and coalesce(occurred_at, created_at) >= now() - make_interval(days => ${pool.perDayDays})
      ) takes
      order by day desc, written desc
    ) per_day
    order by day desc
    limit ${pool.perDayMax + pool.newestTakes}
  `;
  return (await openRows(userId, rows, SEALED.entry, openerDeps)).rows;
}

/** GOO-454: roster failures degrade to no name corrections, never a failed stage. */
async function loadRosterSafe(userId: string): Promise<string | null> {
  try {
    return personsRosterBlock(await loadPersonsRoster(userId));
  } catch (e) {
    console.warn("persons roster unavailable; synthesizing without name corrections", e);
    return null;
  }
}

/**
 * GOO-1040: a content_removed run (memory.stale_since after the last run) got a reply with nothing
 * usable. Nothing was recorded, so the memory delete_entry cleared is still due. Content-free.
 */
export class MemoryRebuildUnusableError extends Error {
  constructor() {
    super("memory rebuild after an entry delete got no usable reply; the memory stays due");
    this.name = "MemoryRebuildUnusableError";
  }
}

export const synthesizeMemoryStage: Stage = {
  name: "synthesizing",
  // Its own taint scope inside the run's (GOO-1146 B3).
  run: (ctx) => withTaintScope(() => runSynthesizeMemory(ctx)),
};

async function runSynthesizeMemory(ctx: StageContext): Promise<void> {
  // GOO-1006: synthesis runs on a cadence, not on every upload. One stats read comes first, and
  // a run that is not due returns here, before every other query and before the model call.
  // Crisis entries need nothing from this stage: a crisis run's reply is discarded and nothing
  // is written either way (below), and the safety behaviour lives in analyze and reflect-entry.
  // Two workers can still both find a user due in the same moment; the per-user lock below
  // serialises their writes, the stamp keeps the newer run's (synthesized_at, count) pair whole
  // (stampSynthesisRun), and the cost is one extra model call.
  const stats = await loadSynthesisStats(sql, ctx.userId);
  const cadence = cadenceDecision(stats, new Date());
  if (cadence.outcome !== "due") {
    console.info(cadenceLogLine(cadence, stats, ctx.userId));
    return;
  }
  const history: InsightHistory = { takeCount: stats.takeCount, firstDay: stats.firstDay, lastDay: stats.lastDay };

  const stored = await loadStoredMemory(ctx.userId);
  // GOO-1005: the model is told only the titles of insights still active, never ones expired.
  const current = stored ? { ...stored, key_insights: await loadActiveInsightTitles(sql, ctx.userId) } : null;

  const parts = await loadPromptParts(ctx.userId);

  let entryParts: DepthGatePart[] = [];
  try {
    entryParts = await sql<DepthGatePart[]>`
      select ep.role_category as "roleCategory", ep.stance, c.status as consent
      from public.entry_parts ep
      left join public.part_depth_consents c
        on c.user_id = ep.user_id and c.part_id = ep.part_id
      where ep.entry_id = ${ctx.entryId} and ep.user_id = ${ctx.userId}
    `;
  } catch (error) {
    console.warn("depth consent unavailable; using self-led reflection", error);
    entryParts = await sql<DepthGatePart[]>`
      select role_category as "roleCategory", stance
      from public.entry_parts
      where entry_id = ${ctx.entryId} and user_id = ${ctx.userId}
    `;
  }
  // The entry this run is for: see loadLatestEntry.
  const latestRow = await loadLatestEntry(ctx.entryId, ctx.userId);
  // A resynthesis rebuild (account-scoped, content_removed) that skips is not done: delete_entry
  // left the memory blank and the run is its only rebuild. It throws instead, recording nothing,
  // so the handler re-sends it and the next run picks another latest take (resynthesis.ts).
  const rebuildOnly = ctx.accountScoped === true && cadence.reason === "content_removed";
  if (latestRow?.deleting_at != null) throw new DeleteBegunError(ctx.userId, 0);
  const entrySummary = ctx.analysis?.summary ?? latestRow?.summary ?? null;
  const crisisDetected = detectCrisisSignal([
    ctx.cleanedTranscript,
    ctx.transcript,
    entrySummary,
  ]).detected;
  // Nothing is written on crisis (below), so such a rebuild would retire with the memory blank.
  // The handler passes over crisis takes for its latest; this is the case where none was left.
  if (crisisDetected && rebuildOnly) throw new MemoryRebuildUnusableError();
  const depthVerdict = classifyDepth({
    text: ctx.cleanedTranscript ?? ctx.transcript,
    parts: entryParts,
    crisisDetected,
  });

  const thresholds = gateThresholds(history.takeCount);
  const { pool } = INSIGHT_GATE;

  const newest = await loadNewestTakes(ctx.userId, ctx.entryId);
  const perDay = await loadPerDayTakes(ctx.userId, ctx.entryId);
  const { recent } = shapeInsightPool(ctx.entryId, newest, perDay);

  // Hybrid retrieval: older entries closest in meaning, for a pattern that last surfaced outside
  // the sampled days. GOO-1005: only takes written at least similarMinAgeDays before this entry,
  // and only within similarMaxDistance, so an echo is genuinely older and genuinely similar.
  // Excludes the pool's ids so the model never sees the same summary twice and mistakes a
  // duplicate for a repetition.
  const latestWritten = latestRow?.written_at ? new Date(latestRow.written_at) : new Date();
  const echoesBefore = new Date(latestWritten.getTime() - pool.similarMinAgeDays * 86_400_000);
  const retrieved = ctx.embedding
    ? await retrieveSimilarEntries(
        ctx.userId,
        ctx.embedding,
        [ctx.entryId, ...recent.map((r) => r.id)],
        echoRoom(recent.length),
        echoesBefore,
        { maxDistance: pool.similarMaxDistance, takesOnly: true, beforeInclusive: true },
      )
    : [];
  const { echoes } = shapeInsightPool(ctx.entryId, newest, perDay, retrieved);

  const latest = {
    id: ctx.entryId,
    summary: ctx.analysis?.summary ?? latestRow?.summary ?? null,
    themes: ctx.analysis?.themes ?? latestRow?.themes ?? [],
    created_at: latestRow?.written_at ?? null,
  };
  const sourceEntries = buildInsightSourceEntries(latest, recent, echoes);

  // The prompt is fully built before the ran line: withPartsRoster fails closed, and a run that
  // throws there must not log ran without ever calling the model.
  const system = await withPartsRoster(SYSTEM, ctx.userId);
  const user = buildPrompt(
    current,
    parts,
    recent,
    latest,
    echoes,
    await loadRosterSafe(ctx.userId),
    depthReflectionInstruction(depthVerdict),
    history,
  );
  // GOO-1006 review: the matching outcome=ran line, one per run that calls the model, with
  // nothing that can throw between it and chat(). A run can write several public.llm_calls rows
  // (retries, truncation bumps) or none, so match ran lines to distinct entry_id values there,
  // not to raw row counts (see cadenceLogLine).
  console.info(cadenceLogLine(cadence, stats, ctx.userId));
  const raw = await chat({
    model: config.models.synthesize,
    system,
    user,
    temperature: 0.3,
    maxTokens: 2500,
    json: true,
  });

  const { memory, replyIndices, proposed } = parseMemoryReply(raw);
  // Crisis entries must not rewrite the user's long-term reflection memory. The prompt
  // still receives the safe mode so the model output remains safe if this path is traced.
  // GOO-1006: the one run that reaches the model without bumping synthesized_at: "nothing is
  // written on crisis" stays literal, and the next upload finds the account due as before.
  if (crisisDetected) return;

  // GOO-1005: only insights that pass the evidence gate are stored. Dates come from
  // public.entries, never from the prompt or the model. Logged on every non-crisis run that
  // reaches chat(), even when the reply proposed nothing or every proposal was malformed, so
  // the rate is measurable. Cadence and eligibility skips return before chat(), with no gate line
  // (their insight_cadence line says why).
  const citedIds = [
    ...new Set(memory.insights.flatMap((ins) => resolveSourceEntryIds(ins.sourceEntries, sourceEntries))),
  ];
  const citedDays = await loadCitedDays(sql, ctx.userId, citedIds);
  const gate = gateInsights(memory.insights, sourceEntries, citedDays, thresholds, { indices: replyIndices, proposed });
  console.info(gateLogLine(gate, history.takeCount, thresholds));
  const kept = gate.kept;
  // Nothing usable came back (malformed / empty LLM output): keep the prior memory and insights
  // rather than overwriting them with blanks. The active set is still re-validated, in the same
  // transaction every non-crisis reply writes in, and only memory.key_insights follows it.
  // GOO-1006: writeInsightTransaction records the cadence stamp after its lock, on both paths.
  //
  // GOO-1040: not on a content_removed run. delete_entry cleared the memory, so there is none to
  // keep, and stamping synthesized_at past stale_since would end the rebuild with the memory
  // blank until the ordinary cadence comes round. After a cancel_entry_delete the old text is
  // still there and stays: the run is simply due again. The run records nothing and throws, so the
  // resynthesis handler re-sends it, and any later run still finds the account due.
  // A content_removed reply with no summary is unusable whatever insights it kept when the cleared
  // memory has no text to fall back on: upsertMemory would keep it blank, and the stamp would end
  // the rebuild. With text still stored (after a cancel), kept insights are written as usual.
  const rebuilding = cadence.reason === "content_removed";
  if (!memory.summary && (kept.length === 0 || (rebuilding && !current?.summary))) {
    await writeInsightTransaction(ctx, rebuilding ? null : stats, [], thresholds, (tx, keyInsights, sealed) =>
      updateKeyInsightsOnly(tx, ctx.userId, keyInsights, sealed),
    );
    if (rebuilding) throw new MemoryRebuildUnusableError();
    return;
  }

  // GOO-1007: writeInsightTransaction carries the passing insights forward (refresh in place,
  // insert, expire); this callback writes only the memory row. GOO-1010: each write's citations
  // are resolved here, against its own verified evidence, so a refreshed row and an inserted one
  // store the same tokenized prose.
  const writes = kept.map((ins) => toInsightWrite(ins, sourceEntries, parts, citedDays));
  await writeInsightTransaction(ctx, stats, writes, thresholds, (tx, keyInsights, sealed) =>
    upsertMemory(tx, ctx.userId, memory, keyInsights, sealed),
  );
}

/**
 * A passing insight as stored: prose tokenized against the prompt numbering, style by type.
 * GOO-1010: a "(YYYY-MM-DD)" citation resolves only against this insight's own verified evidence,
 * whether the write refreshes an active row or inserts a new one (GOO-1007).
 */
function toInsightWrite(
  ins: GatedInsight,
  sourceEntries: InsightSourceEntry[],
  parts: PartRow[],
  citedDays: ReadonlyMap<string, string>,
): InsightWrite {
  const style = INSIGHT_STYLE[ins.type] ?? DEFAULT_INSIGHT_STYLE;
  const cited = ins.evidenceIds.map((id) => ({ id, day: citedDays.get(id)! }));
  return {
    type: ins.type,
    title: ins.title,
    body: tokenizeEntryRefs(ins.body, sourceEntries, cited),
    detailBody: ins.detailBody === null ? null : tokenizeEntryRefs(ins.detailBody, sourceEntries, cited),
    icon: style.icon,
    accent: style.accent,
    priority: ins.priority,
    // Only the verified citations the gate counted: every one is this user's enriched take.
    evidenceIds: ins.evidenceIds,
    partIds: resolveSourcePartIds(ins.sourceParts, parts),
  };
}
