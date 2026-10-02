import { withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { SECOND_PERSON } from "./voice.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import { entryStillOwned } from "./entry-alive-fence.ts";
import { loadPersonsRoster, personsRosterBlock } from "./persons-roster.ts";
import type { Stage } from "./types.ts";
import { retrieveSimilarEntries, type SimilarEntryRow } from "../retrieval.ts";
import { classifyDepth, depthReflectionInstruction, type DepthGatePart } from "./depthGate.ts";
import { CRISIS_REFLECTION_GUIDANCE, detectCrisisSignal } from "../crisisSignal.ts";
import { UNDATED_ENTRY, writtenDate } from "./writtenDate.ts";

export const SYSTEM = `You are maintaining a reflection memory for a parts-based (Internal Family
Systems) journaling user. This summary should provide compassionate, consistent reflection
context over time. Be compassionate and insightful. Keep the summary under 200 words.

${SECOND_PERSON}

When REFLECTION MODE is not crisis, also surface 2-4 gentle, specific insights about the
user's patterns, written in that same second-person voice, for display in the app.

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
drew on. When body or detail references a specific entry inline, cite it as (entry N) with
the same numbering. They are shown to the user as evidence, so cite only records the claim genuinely
rests on. Omit them, or use [], when there is no source. Never cite an unlisted number.

Entries are dated where their date is known. Refer to an entry by its date or as "an earlier
entry", never with relative time such as "yesterday", "today" or "last week": insights stay on
screen for days, and two entries can be from the same day.`;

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
function resolveSourceIds(indices: number[], sources: { id: string }[]): string[] {
  const ids = new Set<string>();
  for (const i of indices) {
    const source = sources[i - 1];
    if (source) ids.add(source.id);
  }
  return [...ids];
}

export function resolveSourceEntryIds(indices: number[], entries: SimilarEntryRow[]): string[] {
  return resolveSourceIds(indices, entries);
}

export function resolveSourcePartIds(indices: number[], parts: { id: string }[]): string[] {
  return resolveSourceIds(indices, parts);
}

/** GOO-455: the model cites entries inline as "(entry 3)" using the PROMPT's
 *  numbering — which only this stage can resolve (the client's evidence array
 *  is the cited subset, not the prompt list). Rewrite resolvable citations to
 *  stable id-carrying tokens the client can render as links:
 *  "(entry 3)" -> "[entry:<uuid>]". An out-of-range ordinal stays as written —
 *  same never-wrong-evidence rule as resolveSourceIds: degraded prose beats a
 *  link to an entry that had nothing to do with the claim.
 *
 *  Prose-form citations tokenize too ("In entry 11, you described…" — found live
 *  on 2026-08-17): the system prompt asks for the parenthesized form, but the
 *  model does not always comply, and a raw prompt ordinal is meaningless to the
 *  user (they have never seen entries numbered). `entry\s*#?\s*N` covers
 *  "entry 3", "Entry 3" and "entry #3"; the token this function writes is never
 *  re-matched ("entry:" has no ordinal after a word boundary). When the
 *  parenthesized form resolves, the parentheses are consumed with it. */
export function tokenizeEntryRefs(text: string, entries: { id: string }[]): string {
  return text.replace(
    /\((?:entry\s*#?\s*(\d+))\)|\bentry\s*#?\s*(\d+)\b/gi,
    (match, parenOrd: string | undefined, proseOrd: string | undefined) => {
      const ordinal = parenOrd ?? proseOrd;
      if (!ordinal) return match;
      const entry = entries[Number(ordinal) - 1];
      return entry ? `[entry:${entry.id}]` : match;
    },
  );
}

export function parseMemory(raw: string): MemorySynthesis {
  let obj: Record<string, unknown> = {};
  try {
    const parsed = extractJsonObject(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
  } catch {
    /* malformed LLM output → empty synthesis (the stage then skips) */
  }
  const rawInsights = Array.isArray(obj.insights) ? (obj.insights as unknown[]) : [];
  const insights: GeneratedInsight[] = rawInsights
    .filter((i): i is Record<string, unknown> => typeof i === "object" && i !== null)
    .map((i) => {
      const t = String(i.type ?? "pattern").toLowerCase();
      const detail = typeof i.detail === "string" ? i.detail.trim() : "";
      return {
        type: KNOWN_INSIGHT_TYPES.has(t) ? t : "pattern",
        title: String(i.title ?? "").trim(),
        body: String(i.body ?? "").trim(),
        detailBody: detail || null,
        priority: clampPriority(i.priority),
        sourceEntries: parseSourceEntries(i.sourceEntries),
        sourceParts: parseSourceEntries(i.sourceParts),
      };
    })
    .filter((i) => i.title.length > 0 && i.body.length > 0);
  return {
    summary: String(obj.summary ?? ""),
    insights,
    activeParts: toStringArray(obj.activeParts),
    recurringThemes: toStringArray(obj.recurringThemes),
    triggerPatterns: toStringArray(obj.triggerPatterns),
    growthAreas: toStringArray(obj.growthAreas),
  };
}

export interface InsightSourceEntry extends SimilarEntryRow {
  id: string;
  summary: string | null;
  themes: string[] | null;
  created_at: Date | string | null;
}

// Small on purpose: these are added to an LLM prompt that already carries 10 recent
// summaries and up to 50 parts, and the goal is a few genuine echoes rather than a
// second recency window's worth of context.
const SIMILAR_LIMIT = 5;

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

export function buildPrompt(
  current: MemoryRow | null,
  parts: PartRow[],
  recent: InsightSourceEntry[],
  latest: InsightSourceEntry,
  echoes: SimilarEntryRow[] = [],
  personsRoster: string | null = null,
  depthInstruction: string = depthReflectionInstruction("self_led"),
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

RECENT ENTRIES:
${recentSummaries}${echoSection}

LATEST ENTRY:
- [entry ${sourceNumber.get(latest.id)}] Summary: ${latest.summary ?? "(no summary)"}
- Written: ${writtenDate(latest.created_at) ?? UNDATED_ENTRY}
- Themes: ${latestThemes}${rosterSection}

REFLECTION MODE:
${depthInstruction}

Update the reflection memory.`;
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

export const synthesizeMemoryStage: Stage = {
  name: "synthesizing",
  async run(ctx) {
    const currentRows = await sql<MemoryRow[]>`
      select summary, key_insights, recurring_themes, trigger_patterns
      from public.memory where user_id = ${ctx.userId}
    `;
    const current = currentRows[0] ?? null;

    const parts = await sql<PartRow[]>`
      select id, name, role_category, frequency
      from public.parts
      where user_id = ${ctx.userId}
      order by frequency desc, last_seen desc nulls last
      limit 50
    `;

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
    const entrySummary = ctx.analysis?.summary ?? (await sql<{ summary: string | null }[]>`
      select summary from public.entries where id = ${ctx.entryId} and user_id = ${ctx.userId}
    `)[0]?.summary;
    const crisisDetected = detectCrisisSignal([
      ctx.cleanedTranscript,
      ctx.transcript,
      entrySummary,
    ]).detected;
    const depthVerdict = classifyDepth({
      text: ctx.cleanedTranscript ?? ctx.transcript,
      parts: entryParts,
      crisisDetected,
    });

    // GOO-620: takes only. Recency is by created_at, so an import here would be presented as recent
    // writing (017:28-30); imports reach memory through the dated echoes below instead.
    const recent = await sql<InsightSourceEntry[]>`
      select id, summary, themes, created_at
      from public.entries
      where user_id = ${ctx.userId} and status = 'enriched' and source = 'take' and id <> ${ctx.entryId}
      order by created_at desc
      limit 10
    `;

    // Hybrid retrieval: keep the recent window AND add older entries closest in meaning.
    // Recency is not dropped — a memory needs to know what is happening now — but on its
    // own it cannot see a pattern that last surfaced outside the last ten entries, which
    // is exactly what "recurring themes" and "trigger patterns" are supposed to capture.
    // Excludes the recent ids and this entry so the model never sees the same summary
    // twice and mistakes a duplicate for a repetition.
    const echoes = ctx.embedding
      ? await retrieveSimilarEntries(
          ctx.userId,
          ctx.embedding,
          [ctx.entryId, ...recent.map((r) => r.id)],
          SIMILAR_LIMIT,
        )
      : [];

    // GOO-927: this entry's own written date, by retrieval.ts's expression, so the model dates it
    // as it dates the echoes. An undated import stays undated. Owner-scoped like the reads around
    // it: an entry a claim has moved to another account yields no date rather than crossing owner
    // scopes into this user's prompt (Copilot on #795).
    const [written] = await sql<{ written_at: Date | string | null }[]>`
      select case when source = 'import' and occurred_at is null then null
                  else coalesce(occurred_at, created_at) end as written_at
      from public.entries where id = ${ctx.entryId} and user_id = ${ctx.userId}
    `;
    const latest = {
      id: ctx.entryId,
      summary: ctx.analysis?.summary ?? null,
      themes: ctx.analysis?.themes ?? [],
      created_at: written?.written_at ?? null,
    };
    const sourceEntries = buildInsightSourceEntries(latest, recent, echoes);

    const raw = await chat({
      model: config.models.synthesize,
      system: await withPartsRoster(SYSTEM, ctx.userId),
      user: buildPrompt(
        current,
        parts,
        recent,
        latest,
        echoes,
        await loadRosterSafe(ctx.userId),
        depthReflectionInstruction(depthVerdict),
      ),
      temperature: 0.3,
      maxTokens: 2500,
      json: true,
    });

    const memory = parseMemory(raw);
    // Crisis entries must not rewrite the user's long-term reflection memory. The prompt
    // still receives the safe mode so the model output remains safe if this path is traced.
    if (crisisDetected) return;
    // Nothing usable came back (malformed / empty LLM output) — keep the prior
    // memory + insights rather than overwriting them with blanks.
    if (!memory.summary && memory.insights.length === 0) return;

    // Write the memory record + replace surfaced insights in ONE transaction so
    // the two stay consistent. Insights are only replaced when this synthesis
    // produced some (an LLM that omits them doesn't wipe the existing set).
    await sql.begin(async (tx) => {
      // GOO-835: the journal this run read may have been deleted during the model call.
      if (!(await entryStillOwned(tx, ctx.entryId, ctx.userId))) return;
      await tx`
        insert into public.memory
          (user_id, summary, key_insights, active_parts, recurring_themes, trigger_patterns, growth_areas, updated_at)
        values (
          ${ctx.userId},
          ${memory.summary || current?.summary || ""},
          ${memory.insights.length > 0 ? memory.insights.map((i) => i.title) : (current?.key_insights ?? [])},
          ${memory.activeParts},
          ${memory.recurringThemes},
          ${memory.triggerPatterns},
          ${memory.growthAreas},
          now()
        )
        on conflict (user_id) do update
          set summary          = excluded.summary,
              key_insights     = excluded.key_insights,
              active_parts     = excluded.active_parts,
              recurring_themes = excluded.recurring_themes,
              trigger_patterns = excluded.trigger_patterns,
              growth_areas     = excluded.growth_areas,
              updated_at       = now()
      `;

      if (memory.insights.length > 0) {
        await tx`delete from public.insights where user_id = ${ctx.userId}`;
        for (const ins of memory.insights) {
          const style = INSIGHT_STYLE[ins.type] ?? DEFAULT_INSIGHT_STYLE;
          const [inserted] = await tx<{ id: string }[]>`
            insert into public.insights
              (user_id, type, title, body, detail_body, icon, accent_color, priority, is_read)
            values (
              ${ctx.userId}, ${ins.type}, ${ins.title},
              ${tokenizeEntryRefs(ins.body, sourceEntries)},
              ${ins.detailBody === null ? null : tokenizeEntryRefs(ins.detailBody, sourceEntries)},
              ${style.icon}, ${style.accent}, ${ins.priority}, false
            )
            returning id
          `;

          // Store only cited, resolvable records. An invented number degrades to no
          // evidence rather than a false receipt for a claim it did not support.
          const evidenceIds = resolveSourceEntryIds(ins.sourceEntries, sourceEntries);
          if (inserted && evidenceIds.length > 0) {
            await tx`
              insert into public.insight_entries (insight_id, entry_id, user_id)
              select ${inserted.id}::uuid, e, ${ctx.userId}::uuid
                from unnest(${evidenceIds}::uuid[]) as e
            `;
          }

          const partIds = resolveSourcePartIds(ins.sourceParts, parts);
          if (inserted && partIds.length > 0) {
            await tx`
              insert into public.insight_parts (insight_id, part_id)
              select ${inserted.id}::uuid, p
                from unnest(${partIds}::uuid[]) as p
            `;
          }
        }
      }
    });
  },
};
