import { applyPartsRoster, loadPartsRoster, partsRosterBlock } from "./parts-roster.ts";
import { config } from "../config.ts";
import { SECOND_PERSON } from "./voice.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import { captureError } from "../sentry.ts";
import { stageFailureLevel, stageFailureTags } from "../stage-health.ts";
import { canonicalize, mapWithConcurrency } from "../util.ts";
import type { Stage, StageContext } from "./types.ts";

// GOO-459: register follows kind. Pets and places used to get the person
// prompt ("a person's role in the user's inner world") — a dog summarized as
// a person reads wrong on the mention card. One body per kind; the shared
// tail carries the voice and the JSON contract.
const SYSTEM_BODY: Record<"person" | "pet" | "place" | "situation", string> = {
  person: `You are an IFS-informed journaling assistant. Write a brief, warm summary about a
person's role in the user's inner world. Write 2-3 sentences capturing how this person tends to
show up in the journal, any emotional or parts-based patterns, and a compassionate framing.`,
  pet: `You are an IFS-informed journaling assistant. Write a brief, warm summary about what this
animal companion means to the user. Write 2-3 sentences capturing how they show up in the journal,
the feelings and parts that stir around them, and a compassionate framing.`,
  place: `You are an IFS-informed journaling assistant. Write a brief, warm summary about what this
place holds for the user. Write 2-3 sentences capturing when it appears in the journal, what tends
to stir there, and a compassionate framing.`,
  situation: `You are an IFS-informed journaling assistant. Write a brief, warm summary about what this
recurring situation stirs in the user. Write 2-3 sentences capturing when it comes up in the journal,
the feelings and parts that activate around it, and a compassionate framing.`,
};

/** System prompt for one subject; unknown kinds read as person (the enum's own
 *  default posture). Pure. */
export function buildSummarySystem(kind: string): string {
  const body = SYSTEM_BODY[kind as keyof typeof SYSTEM_BODY] ?? SYSTEM_BODY.person;
  return `${body} Keep it
personal and grounded in the data. Do not be speculative or overly clinical.

${SECOND_PERSON}

Return ONLY JSON of
this shape: { "summary": "2-3 sentence summary" }`;
}

// Mirror the Firestore backend: bound how many persons we summarize per entry and
// how many mention snippets we feed the model.
const MAX_PERSONS = 5;
const MAX_MENTIONS = 10;

interface PersonRow {
  id: string;
  name: string;
  kind: string;
  relationship: string | null;
  frequency: number;
}

interface MentionRow {
  context: string | null;
  triggered_parts: string[];
}

export interface SummaryPromptInput {
  subjectName: string;
  kind: string;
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
  // GOO-459: RELATIONSHIP is a person concept — for a pet or place the line
  // would always read "unspecified" and nudge the model back into the person
  // register; the KIND line replaces it there.
  const subjectLine =
    input.kind === "pet" || input.kind === "place" || input.kind === "situation"
      ? `KIND: ${input.kind}`
      : `RELATIONSHIP: ${input.relationship && input.relationship.trim().length > 0 ? input.relationship : "unspecified"}`;
  return [
    `SUBJECT: ${input.subjectName}`,
    subjectLine,
    `MENTION COUNT: ${input.frequency}`,
    "",
    "RECENT MENTIONS (newest first):",
    lines.join("\n"),
  ].join("\n");
}

/** Defensively coerce the LLM JSON into a summary string. Pure.
 *  Non-throwing, mirroring parsePartSummary: a malformed response means "no summary
 *  this time", never a failed stage — this parser used to sit on the terminal-on-failure
 *  entry path, where one unbalanced brace failed the whole entry. */
export function parsePersonSummary(raw: string): string {
  try {
    const obj = extractJsonObject(raw) as Record<string, unknown>;
    return String(obj.summary ?? "").trim();
  } catch {
    return ""; // malformed LLM output → no summary written
  }
}

/** Summarize + write a summary for one person mentioned in this entry. Extracted from
 *  the stage's loop body (unchanged) so it can be handed to mapWithConcurrency below. */
async function summarizeOnePersonUnguarded(person: PersonRow, roster: string | null): Promise<void> {
  const cn = canonicalize(person.name);
  if (!cn) return; // skip non-canonicalizable names (matches the Firestore backend)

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

  if (mentions.length === 0) return;

  const user = buildSummaryPrompt({
    subjectName: person.name,
    kind: person.kind,
    relationship: person.relationship,
    frequency: person.frequency > 0 ? person.frequency : mentions.length,
    mentions,
  });

  const raw = await chat({
    model: config.models.analyze,
    system: applyPartsRoster(buildSummarySystem(person.kind), roster),
    user,
    temperature: 0.4,
    maxTokens: 256,
    json: true,
  });

  const summary = parsePersonSummary(raw);
  if (!summary) return;

  await sql`
    update public.persons set summary = ${summary}, updated_at = now()
    where id = ${person.id}
  `;
}

/**
 * Guarded wrapper handed to mapWithConcurrency: never rejects.
 *
 * mapWithConcurrency (util.ts) runs `limit` workers, each pulling the next item off a
 * shared cursor in a `while` loop — it has no cancellation. If one worker's call
 * rejects, that worker's `Promise.all` slot rejects immediately, but the OTHER workers
 * that are mid-`await` on their own call keep running: nothing stops them, and nothing
 * awaits them either. Concretely, with 5 persons at concurrency 4: if person 2's chat()
 * rejects, the stage's `await mapWithConcurrency(...)` throws right away while up to 3
 * other workers are still awaiting their own chat()/sql call for a different person —
 * those calls keep executing in the background, unawaited.
 *
 * Those strays outlive more than just this function call. processPostEnrichment's
 * `runOne` catches the rejection at the stage boundary and moves on to the concurrent
 * batch phase (embed/summarize-persons is the serial head — see pipeline.ts), so the
 * batch's 6 stages, including summarize-parts, can start running while a stray
 * summarize-persons write for THIS entry is still in flight. Worse, because
 * post_enrichment messages for one user are processed serially
 * (processGroupSerially/groupByUserId in worker.ts), the same user's NEXT entry's
 * post-enrichment can begin — and run its own summarize-persons — while a straggler
 * from THIS entry is still writing persons.summary. That silently voids both the
 * head/tail ordering guarantee within one entry and the per-user serial-ordering
 * guarantee across entries, for a write nothing downstream expects to race.
 *
 * Catching per person instead keeps every worker in-band: mapWithConcurrency's
 * Promise.all only resolves once every worker has genuinely finished, so nothing can
 * run past the stage boundary unawaited. It also means one person's failure (a flaky
 * chat() call, a malformed LLM response) does not cost the other persons in this
 * entry their summaries.
 */
async function summarizeOnePerson(person: PersonRow, ctx: StageContext, roster: string | null): Promise<void> {
  try {
    await summarizeOnePersonUnguarded(person, roster);
  } catch (err) {
    console.warn("worker: summarize-persons failed for person", person.id, err);
    captureError(
      err,
      {
        ...stageFailureTags(err, "summarizing_persons"),
        personId: person.id,
        entryId: ctx.entryId,
        userId: ctx.userId,
      },
      stageFailureLevel(err),
    );
  }
}

export const summarizePersonsStage: Stage = {
  // Was "detecting_persons" — a leftover from when this ran inside the entry pipeline,
  // where stage names double as entries.status values and no summarizing_persons status
  // existed. Post-enrichment names feed only llm_calls.stage and logs, so this can
  // finally say what it is; person-summary LLM spend stops being attributed to
  // detection.
  name: "summarizing_persons",
  async run(ctx) {
    // Persons mentioned in THIS entry, joined to the persons catalog row.
    const persons = await sql<PersonRow[]>`
      select distinct p.id, p.name, p.kind, p.relationship, p.frequency
      from public.entry_persons ep
      join public.persons p on p.id = ep.person_id and p.user_id = ${ctx.userId}
      where ep.entry_id = ${ctx.entryId} and ep.user_id = ${ctx.userId}
        and ep.person_id is not null
      limit ${MAX_PERSONS}
    `;

    // Bounded, not serial: the per-person summaries are independent (each reads its own
    // mentions, writes its own persons row). 4 matches detect-duplicates'
    // EMBED_CONCURRENCY — gentle on the provider, ~Nx faster on multi-person entries.
    // summarizeOnePerson never rejects (see its doc comment) — mapWithConcurrency
    // cannot cancel an in-flight worker, so a rejection here would let up to 3 others
    // keep running past this await, unawaited.
    // Loaded ONCE, and outside the per-person guard below (review catch on #482). The
    // guard exists for transient per-person failures; a roster read is neither. Inside it,
    // a database error would be logged and swallowed, and every remaining person would be
    // summarized as though the user had never corrected anything — the exact silent
    // reversion withPartsRoster's fail-closed contract exists to prevent. Out here the
    // throw reaches processPostEnrichment's stage boundary, which is where "corrections
    // unavailable" belongs. One read per stage rather than one per person is a side
    // benefit, not the reason.
    const roster = partsRosterBlock(await loadPartsRoster(ctx.userId));

    await mapWithConcurrency(persons, 4, (person) => summarizeOnePerson(person, ctx, roster));
  },
};
