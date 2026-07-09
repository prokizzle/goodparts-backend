import { config } from "../config.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import { canonicalize } from "../util.ts";
import type { Stage } from "./types.ts";

export interface DetectedPerson {
  name: string;
  relationship: string;
  /** How the speaker feels toward this person in this entry: -1 (tense) .. 1 (warm),
   *  null when it can't be inferred (GOO-331). */
  valence: number | null;
  context: string;
  triggeredParts: string[];
}

const SYSTEM = `You analyze a journal entry for mentions of specific people (by name, role, or
relationship). For each person identify:
- name: their name or role label (e.g., "Mom", "my boss Sarah", "therapist")
- relationship: their relationship to the speaker (parent, boss, partner, friend, therapist, coworker, etc.)
- valence: how the speaker feels toward this person in THIS entry, from -1 (tense, hurt, resentful) to 1 (warm, safe, loving), 0 for neutral or mixed. Use null if there isn't enough to tell.
- context: brief description of how they were mentioned
- triggeredParts: which IFS parts from the provided list seem to activate around this person (may be empty)

When a list of KNOWN PEOPLE is provided, reuse an existing person's EXACT name when
this entry refers to that same person, instead of a new variant (e.g. reuse "Mom"
rather than adding "my mother").
If NO specific people are mentioned, return { "persons": [] }.
Return ONLY valid JSON of this shape:
{ "persons": [{ "name": "string", "relationship": "string", "valence": number|null, "context": "string", "triggeredParts": ["string"] }] }`;

/** Build the detect-persons user message, seeding known people (dupe prevention). */
export function buildDetectUser(text: string, detectedParts: string, knownPeople: string[]): string {
  const known = knownPeople.length > 0 ? `KNOWN PEOPLE (reuse the exact name when referring to the same person): ${knownPeople.join(", ")}\n\n` : "";
  return `DETECTED PARTS: ${detectedParts}\n\n${known}JOURNAL ENTRY:\n"""\n${text}\n"""`;
}

export function parsePersonDetection(raw: string): { persons: DetectedPerson[] } {
  const obj = extractJsonObject(raw) as Record<string, unknown>;
  const rawPersons = Array.isArray(obj.persons) ? (obj.persons as Record<string, unknown>[]) : [];

  const persons: DetectedPerson[] = rawPersons
    .map((p) => ({
      name: String(p.name ?? "").trim(),
      relationship: String(p.relationship ?? "").trim(),
      // Reject non-finite (NaN/Infinity) and clamp into [-1, 1]; null when absent.
      valence:
        typeof p.valence === "number" && Number.isFinite(p.valence)
          ? Math.max(-1, Math.min(1, p.valence))
          : null,
      context: String(p.context ?? "").trim(),
      triggeredParts: Array.isArray(p.triggeredParts)
        ? (p.triggeredParts as unknown[]).map(String).filter((s) => s.length > 0)
        : [],
    }))
    .filter((p) => p.name.length > 0);

  return { persons };
}

async function upsertPersons(
  userId: string,
  entryId: string,
  persons: DetectedPerson[],
): Promise<void> {
  for (const p of persons) {
    const name = p.name.trim();
    const cn = canonicalize(name);
    if (!cn) continue; // skip non-canonicalizable names (matches the Firestore backend)

    const relationship = p.relationship.length > 0 ? p.relationship : null;

    const rows = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, relationship, valence, frequency, first_mentioned, last_mentioned)
      values (${userId}, ${name}, ${cn}, ${relationship}, ${p.valence}, 1, now(), now())
      on conflict (user_id, canonical_name) do update
        set frequency      = public.persons.frequency + 1,
            last_mentioned = now(),
            relationship   = coalesce(excluded.relationship, public.persons.relationship),
            -- Latest inferred feeling wins; keep the prior value when this entry
            -- didn't yield one (GOO-331).
            valence        = coalesce(excluded.valence, public.persons.valence),
            updated_at     = now()
      returning id
    `;
    const personId = rows[0]?.id ?? null;

    await sql`
      insert into public.entry_persons (entry_id, person_id, user_id, name, context, triggered_parts)
      values (${entryId}, ${personId}, ${userId}, ${name}, ${p.context.length > 0 ? p.context : null}, ${p.triggeredParts})
    `;
  }
}

export const detectPersonsStage: Stage = {
  name: "detecting_persons",
  async run(ctx) {
    const text = ctx.cleanedTranscript ?? ctx.transcript;
    const partNames = ctx.analysis?.parts.map((p) => p.name).filter((n) => n.length > 0) ?? [];
    const detectedParts = partNames.length > 0 ? partNames.join(", ") : "none detected";

    const known = await sql<{ name: string }[]>`
      select name from public.persons
      where user_id = ${ctx.userId}
      order by frequency desc, last_mentioned desc nulls last
      limit 40
    `;

    const raw = await chat({
      model: config.models.analyze,
      system: SYSTEM,
      user: buildDetectUser(text, detectedParts, known.map((p) => p.name)),
      temperature: 0.2,
      maxTokens: 1024,
      json: true,
    });

    const { persons } = parsePersonDetection(raw);
    if (persons.length === 0) return;

    await upsertPersons(ctx.userId, ctx.entryId, persons);
  },
};
