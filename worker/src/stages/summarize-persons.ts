import { config } from "../config.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import { canonicalize } from "../util.ts";
import type { Stage } from "./types.ts";

const SYSTEM = `You are an IFS-informed journaling assistant. Write a brief, warm summary about a
person's role in the user's inner world. Write 2-3 sentences capturing how this person tends to
show up in the journal, any emotional or parts-based patterns, and a compassionate framing. Keep it
personal and grounded in the data. Do not be speculative or overly clinical. Return ONLY JSON of
this shape: { "summary": "2-3 sentence summary" }`;

// Mirror the Firestore backend: bound how many persons we summarize per entry and
// how many mention snippets we feed the model.
const MAX_PERSONS = 5;
const MAX_MENTIONS = 10;

interface PersonRow {
  id: string;
  name: string;
  relationship: string | null;
  frequency: number;
}

interface MentionRow {
  context: string | null;
  triggered_parts: string[];
}

export interface SummaryPromptInput {
  personName: string;
  relationship: string | null;
  frequency: number;
  mentions: { context: string; triggeredParts: string[] }[];
}

/** Build the user-message prompt for one person. Pure (no DB/network). */
export function buildSummaryPrompt(input: SummaryPromptInput): string {
  const lines = input.mentions.map((m, i) => {
    const parts = m.triggeredParts.length > 0 ? ` [parts: ${m.triggeredParts.join(", ")}]` : "";
    return `${i + 1}. "${m.context}"${parts}`;
  });
  return [
    `PERSON: ${input.personName}`,
    `RELATIONSHIP: ${input.relationship && input.relationship.trim().length > 0 ? input.relationship : "unspecified"}`,
    `MENTION COUNT: ${input.frequency}`,
    "",
    "RECENT MENTIONS (newest first):",
    lines.join("\n"),
  ].join("\n");
}

/** Defensively coerce the LLM JSON into a summary string. Pure. */
export function parsePersonSummary(raw: string): string {
  const obj = extractJsonObject(raw) as Record<string, unknown>;
  return String(obj.summary ?? "").trim();
}

export const summarizePersonsStage: Stage = {
  name: "detecting_persons",
  async run(ctx) {
    // Persons mentioned in THIS entry, joined to the persons catalog row.
    const persons = await sql<PersonRow[]>`
      select distinct p.id, p.name, p.relationship, p.frequency
      from public.entry_persons ep
      join public.persons p on p.id = ep.person_id
      where ep.entry_id = ${ctx.entryId} and ep.person_id is not null
      limit ${MAX_PERSONS}
    `;

    for (const person of persons) {
      const cn = canonicalize(person.name);
      if (!cn) continue; // skip non-canonicalizable names (matches the Firestore backend)

      // Recent mention contexts for this person across all of the user's entries.
      const mentionRows = await sql<MentionRow[]>`
        select ep.context, ep.triggered_parts
        from public.entry_persons ep
        where ep.person_id = ${person.id} and ep.context is not null
        order by ep.created_at desc
        limit ${MAX_MENTIONS}
      `;

      const mentions = mentionRows
        .filter((m) => m.context && m.context.trim().length > 0)
        .map((m) => ({
          context: String(m.context),
          triggeredParts: Array.isArray(m.triggered_parts) ? m.triggered_parts : [],
        }));

      if (mentions.length === 0) continue;

      const user = buildSummaryPrompt({
        personName: person.name,
        relationship: person.relationship,
        frequency: person.frequency > 0 ? person.frequency : mentions.length,
        mentions,
      });

      const raw = await chat({
        model: config.models.analyze,
        system: SYSTEM,
        user,
        temperature: 0.4,
        maxTokens: 256,
        json: true,
      });

      const summary = parsePersonSummary(raw);
      if (!summary) continue;

      await sql`
        update public.persons set summary = ${summary}, updated_at = now()
        where id = ${person.id}
      `;
    }
  },
};
