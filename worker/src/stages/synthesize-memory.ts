import { config } from "../config.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import type { Stage } from "./types.ts";
import { retrieveSimilarEntries, type SimilarEntryRow } from "../retrieval.ts";

const SYSTEM = `You are maintaining a reflection memory for a parts-based (Internal Family
Systems) journaling user. This summary should provide compassionate, consistent reflection
context over time. Be compassionate and insightful. Keep the summary under 200 words.
Also surface 2-4 gentle, specific insights about their patterns for them to read in the app.
Return ONLY valid JSON of this shape:
{
  "summary": "Compassionate narrative of their journey so far",
  "insights": [
    { "type": "pattern|theme|growth|tender", "title": "short headline, 6 words or fewer",
      "body": "1-2 warm, non-clinical sentences", "priority": 1-5 }
  ],
  "activeParts": ["currently active part names"],
  "recurringThemes": ["theme1", ...],
  "triggerPatterns": ["pattern1", ...],
  "growthAreas": ["area1", ...]
}`;

export interface GeneratedInsight {
  type: string;
  title: string;
  body: string;
  priority: number;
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
      return {
        type: KNOWN_INSIGHT_TYPES.has(t) ? t : "pattern",
        title: String(i.title ?? "").trim(),
        body: String(i.body ?? "").trim(),
        priority: clampPriority(i.priority),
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

interface RecentEntryRow {
  summary: string | null;
  themes: string[];
}

/** Recent rows also carry `id`, so similarity retrieval can exclude what we already have. */
interface RecentEntryIdRow extends RecentEntryRow {
  id: string;
}

// Small on purpose: these are added to an LLM prompt that already carries 10 recent
// summaries and up to 50 parts, and the goal is a few genuine echoes rather than a
// second recency window's worth of context.
const SIMILAR_LIMIT = 5;

interface PartRow {
  name: string;
  role_category: string;
  frequency: number;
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
  recent: RecentEntryRow[],
  latest: { summary: string | null; themes: string[] },
  echoes: SimilarEntryRow[] = [],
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
      ? parts.map((p) => `- ${p.name} (${p.role_category}, seen ${p.frequency}x)`).join("\n")
      : "none yet";

  const recentSummaries =
    recent.length > 0
      ? recent
          .map((e) => {
            const themes = e.themes.length > 0 ? ` [themes: ${e.themes.join(", ")}]` : "";
            return `- ${e.summary ?? "(no summary)"}${themes}`;
          })
          .join("\n")
      : "none yet";

  const latestThemes = latest.themes.length > 0 ? latest.themes.join(", ") : "none";

  // Dated, and labelled as OLDER and non-consecutive, because the model must not read
  // them as the continuation of RECENT ENTRIES. They are deliberately out of sequence --
  // that is the entire signal ("this rhymes with something from months ago") and it would
  // become noise if presented as though it were part of the recent run.
  const echoLines = echoes
    .map((e) => {
      const date =
        e.created_at instanceof Date
          ? e.created_at.toISOString().slice(0, 10)
          : typeof e.created_at === "string"
            ? e.created_at.slice(0, 10)
            : "unknown date";
      const themes = e.themes && e.themes.length > 0 ? ` [themes: ${e.themes.join(", ")}]` : "";
      return `- (${date}) ${e.summary ?? "(no summary)"}${themes}`;
    })
    .join("\n");

  const echoSection =
    echoes.length > 0
      ? `\n\nEARLIER ENTRIES THAT ECHO THIS ONE (retrieved by meaning, NOT recent, not in order):\n${echoLines}`
      : "";

  return `CURRENT MEMORY:
${currentMemory}

THEIR PARTS SYSTEM (${parts.length} parts total):
${partsList}

RECENT ENTRIES:
${recentSummaries}${echoSection}

LATEST ENTRY:
- Summary: ${latest.summary ?? "(no summary)"}
- Themes: ${latestThemes}

Update the reflection memory.`;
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
      select name, role_category, frequency
      from public.parts
      where user_id = ${ctx.userId}
      order by frequency desc, last_seen desc nulls last
      limit 50
    `;

    const recent = await sql<RecentEntryIdRow[]>`
      select id, summary, themes
      from public.entries
      where user_id = ${ctx.userId} and status = 'enriched'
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

    const latest = {
      summary: ctx.analysis?.summary ?? null,
      themes: ctx.analysis?.themes ?? [],
    };

    const raw = await chat({
      model: config.models.analyze,
      system: SYSTEM,
      user: buildPrompt(current, parts, recent, latest, echoes),
      temperature: 0.3,
      maxTokens: 1024,
      json: true,
    });

    const memory = parseMemory(raw);
    // Nothing usable came back (malformed / empty LLM output) — keep the prior
    // memory + insights rather than overwriting them with blanks.
    if (!memory.summary && memory.insights.length === 0) return;

    // Write the memory record + replace surfaced insights in ONE transaction so
    // the two stay consistent. Insights are only replaced when this synthesis
    // produced some (an LLM that omits them doesn't wipe the existing set).
    await sql.begin(async (tx) => {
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
          await tx`
            insert into public.insights
              (user_id, type, title, body, icon, accent_color, priority, is_read)
            values (
              ${ctx.userId}, ${ins.type}, ${ins.title}, ${ins.body},
              ${style.icon}, ${style.accent}, ${ins.priority}, false
            )
          `;
        }
      }
    });
  },
};
