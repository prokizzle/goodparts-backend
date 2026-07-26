import { config } from "../config.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import type { Stage } from "./types.ts";

// Post-enrichment stage: scan the user's parts + people for thin/sparse records
// and emit a few gentle "say more" prompts (Phase 1 of the prompt loop, GOO-291).
// The answers flow back through analyze/summarize, strengthening those records.

const SYSTEM = `You help a parts-based (IFS) journaling app by suggesting a few gentle
journaling prompts that draw out new detail. You are given the user's PARTS and PEOPLE,
each with a ref id. Choose up to 4 that would most benefit from clarification — favor
records that are thin (no/short description or summary) or rarely revisited.

For each, write ONE short, open question — a single sentence, at most 12 words — that:
- ANCHORS the question in that record's OWN specifics — the situation it shows up in, the
  felt quality, or what it does — taken from its description/summary, so the user can tell
  which part of themselves is being asked about WITHOUT it being named or labelled (for a
  person you may use their name, but never the part's name or its IFS label);
- NEVER substitutes a bare pointer for that anchor. The prompt is shown ALONE on a card,
  with no part name beside it, so "that feeling" / "that pressure" / "this thing" / a bare
  "it" refer to nothing the user can see. A descriptive phrase is not a label — reach for
  the concrete detail instead of a placeholder:
    BAD:  "What does that feeling want you to know about it?"
    BAD:  "When you feel that pressure, what are you afraid might happen next?"
    GOOD: "When the meeting replays at 2am, what does that voice say?"
    GOOD: "What might soften if that watchful voice took a quiet break?"
- is genuinely open: it must NOT presuppose what the part is, why it acts, or how the user
  feels. Do not lead the user or ask them to confirm the system's existing read;
- invites the user to speak freely, so their answer reveals new detail.

One sentence only — never add a reason, explanation, or follow-up clause. No preamble, no clinical terms. Direct address or first person. Keep it brief.
Return ONLY JSON: { "prompts": [{ "ref": "p1" | "m0", "text": "string" }] }`;

interface PartRow {
  id: string;
  name: string;
  role_category: string;
  description: string | null;
  summary: string | null;
  frequency: number;
}
interface PersonRow {
  id: string;
  name: string;
  relationship: string | null;
  summary: string | null;
}

export interface SuggestedPrompt {
  ref: string;
  text: string;
}

export interface ResolvedPrompt {
  type: "gap_fill" | "enrich";
  targetKind: "part" | "person";
  targetId: string;
  text: string;
}

export function parseSuggestions(raw: string): SuggestedPrompt[] {
  let obj: Record<string, unknown> = {};
  try {
    const parsed = extractJsonObject(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
  } catch {
    /* garbage LLM output → no prompts (non-fatal stage) */
  }
  const arr = Array.isArray(obj.prompts) ? (obj.prompts as unknown[]) : [];
  return arr
    .filter((p): p is Record<string, unknown> => typeof p === "object" && p !== null)
    .map((p) => ({ ref: String(p.ref ?? "").trim(), text: String(p.text ?? "").trim() }))
    .filter((p) => p.ref.length > 0 && p.text.length > 0);
}

export function buildSuggestUser(parts: PartRow[], persons: PersonRow[]): string {
  const pl =
    parts
      .map(
        (p, i) =>
          `[p${i}] ${p.name} (${p.role_category}, freq ${p.frequency}) — desc: ${p.description ?? "(none)"} — summary: ${p.summary ?? "(none)"}`,
      )
      .join("\n") || "(none)";
  const ml =
    persons.map((m, i) => `[m${i}] ${m.name} (${m.relationship ?? "unknown"}) — summary: ${m.summary ?? "(none)"}`).join("\n") ||
    "(none)";
  return `PARTS:\n${pl}\n\nPEOPLE:\n${ml}`;
}

/** Resolve LLM refs (p<idx>/m<idx>) back to concrete part/person ids + type. */
export function resolveSuggestions(
  suggestions: SuggestedPrompt[],
  parts: { id: string }[],
  persons: { id: string }[],
): ResolvedPrompt[] {
  const out: ResolvedPrompt[] = [];
  for (const s of suggestions) {
    const m = /^([pm])(\d+)$/.exec(s.ref);
    if (!m) continue;
    const idx = Number(m[2]);
    if (m[1] === "p") {
      const t = parts[idx];
      if (t) out.push({ type: "gap_fill", targetKind: "part", targetId: t.id, text: s.text });
    } else {
      const t = persons[idx];
      if (t) out.push({ type: "enrich", targetKind: "person", targetId: t.id, text: s.text });
    }
  }
  return out;
}

export const suggestPromptsStage: Stage = {
  name: "suggesting_prompts",
  async run(ctx) {
    const parts = await sql<PartRow[]>`
      select id, name, role_category, description, summary, frequency from public.parts
      where user_id = ${ctx.userId}
      order by frequency desc, last_seen desc nulls last limit 40
    `;
    // People only: the PEOPLE prompt section (and its person-phrased questions)
    // shouldn't consume the pet/place rows GOO-328 added; kind-aware prompts for
    // those are a follow-up.
    const persons = await sql<PersonRow[]>`
      select id, name, relationship, summary from public.persons
      where user_id = ${ctx.userId} and kind = 'person'
      order by frequency desc, last_mentioned desc nulls last limit 40
    `;
    if (parts.length === 0 && persons.length === 0) return;

    const raw = await chat({
      model: config.models.analyze,
      system: SYSTEM,
      user: buildSuggestUser(parts, persons),
      temperature: 0.5,
      maxTokens: 800,
      json: true,
    });

    const resolved = resolveSuggestions(parseSuggestions(raw), parts, persons);

    // Don't wipe the existing open set on a failed/empty generation — only
    // replace when we actually have new prompts to write.
    if (resolved.length === 0) return;

    // Replace the open soft-prompt set this stage owns (keep answered/dismissed
    // history and any Phase-2 disambiguate/rename prompts untouched). Atomic so a
    // mid-insert failure can't wipe the open set without replacing it.
    await sql.begin(async (tx) => {
      await tx`delete from public.prompts where user_id = ${ctx.userId} and status = 'open' and type in ('enrich', 'gap_fill')`;
      for (const r of resolved) {
        await tx`
          insert into public.prompts (user_id, type, text, target_kind, target_id, priority)
          values (${ctx.userId}, ${r.type}, ${r.text}, ${r.targetKind}, ${r.targetId}, 3)
        `;
      }
    });
  },
};
