import { config } from "../config.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import type { Stage } from "./types.ts";

const SYSTEM = `You are maintaining a reflection memory for a parts-based (Internal Family
Systems) journaling user. This summary should provide compassionate, consistent reflection
context over time. Be compassionate and insightful. Keep the summary under 200 words.
Return ONLY valid JSON of this shape:
{
  "summary": "Compassionate narrative of their journey so far",
  "keyInsights": ["insight1", ...],
  "activeParts": ["currently active part names"],
  "recurringThemes": ["theme1", ...],
  "triggerPatterns": ["pattern1", ...],
  "growthAreas": ["area1", ...]
}`;

export interface MemorySynthesis {
  summary: string;
  keyInsights: string[];
  activeParts: string[];
  recurringThemes: string[];
  triggerPatterns: string[];
  growthAreas: string[];
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => String(v)).filter((s) => s.length > 0) : [];
}

export function parseMemory(raw: string): MemorySynthesis {
  const obj = extractJsonObject(raw) as Record<string, unknown>;
  return {
    summary: String(obj.summary ?? ""),
    keyInsights: toStringArray(obj.keyInsights),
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

function buildPrompt(
  current: MemoryRow | null,
  parts: PartRow[],
  recent: RecentEntryRow[],
  latest: { summary: string | null; themes: string[] },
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

  return `CURRENT MEMORY:
${currentMemory}

THEIR PARTS SYSTEM (${parts.length} parts total):
${partsList}

RECENT ENTRIES:
${recentSummaries}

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

    const recent = await sql<RecentEntryRow[]>`
      select summary, themes
      from public.entries
      where user_id = ${ctx.userId} and status = 'enriched'
      order by created_at desc
      limit 10
    `;

    const latest = {
      summary: ctx.analysis?.summary ?? null,
      themes: ctx.analysis?.themes ?? [],
    };

    const raw = await chat({
      model: config.models.analyze,
      system: SYSTEM,
      user: buildPrompt(current, parts, recent, latest),
      temperature: 0.3,
      maxTokens: 1024,
      json: true,
    });

    const memory = parseMemory(raw);

    await sql`
      insert into public.memory
        (user_id, summary, key_insights, active_parts, recurring_themes, trigger_patterns, growth_areas, updated_at)
      values (
        ${ctx.userId},
        ${memory.summary},
        ${memory.keyInsights},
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
  },
};
