import { applyPartsRoster, loadPartsRoster, partsRosterBlock } from "./parts-roster.ts";
import { config } from "../config.ts";
import { SECOND_PERSON } from "./voice.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import { captureError } from "../sentry.ts";
import { stageFailureLevel, stageFailureTags } from "../stage-health.ts";
import { canonicalize, mapWithConcurrency } from "../util.ts";
import { writeFenced, type WriteFenceContext } from "./fenced-write.ts";
import type { Stage, StageContext } from "./types.ts";
import { planProseWrite, sealedOnlyColumns, versionGuard } from "../sealing/sealed-only.ts";
import { withTaintScope } from "../sealing/taint.ts";
import { rethrowIfFenced } from "./entry-alive-fence.ts";
import { openRows } from "../sealing/open-rows.ts";
import type { OpenerDeps } from "../sealing/opener.ts";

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

export interface PersonRow {
  id: string;
  name: string;
  kind: string;
  relationship: string | null;
  frequency: number;
}

interface MentionRow {
  context: string | null;
  context_enc: Uint8Array | null;
  triggered_parts: string[];
  triggered_parts_enc: Uint8Array | null;
}

const MENTION_FIELDS = {
  context: { table: "entry_persons", column: "context" },
  triggered_parts: { table: "entry_persons", column: "triggered_parts" },
} as const;

const PERSON_FIELDS = {
  name: { table: "persons", column: "name" },
  relationship: { table: "persons", column: "relationship" },
} as const;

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

/**
 * GOO-1040: a resynthesis person rebuild got a reply with no usable summary for a person that still
 * has mentions. Thrown under `requireSummary`, so the person is re-sent, as PartRebuildUnusableError
 * re-sends a part. Content-free.
 */
export class PersonRebuildUnusableError extends Error {
  constructor() {
    super("person summary rebuild after an entry delete got no usable reply; the person is re-sent");
    this.name = "PersonRebuildUnusableError";
  }
}

/** Options for summarizePersons. */
export interface SummarizePersonsOptions {
  /** The resynthesis: a person with mentions whose reply has no usable summary is failed, not skipped. */
  requireSummary?: boolean;
  /** How the sealed mentions are opened (GOO-1120); tests inject keys. */
  openerDeps?: OpenerDeps;
}

/** A person's new summary, ready to write. */
interface PersonSummary {
  personId: string;
  summary: string;
}

/** Build the summary for one person mentioned in this entry, or null when there is none to
 *  write. Extracted from the stage's loop body so it can be handed to mapWithConcurrency below.
 *  It writes nothing: summarizePersons writes every summary in one fenced transaction. */
async function summarizeOnePersonUnguarded(
  person: PersonRow,
  ownerId: string,
  roster: string | null,
  { requireSummary = false, openerDeps = {} }: SummarizePersonsOptions,
): Promise<PersonSummary | null> {
  const cn = canonicalize(person.name);
  if (!cn) return null; // skip non-canonicalizable names (matches the Firestore backend)

  // Recent mention contexts for this person across all of the user's entries. GOO-1040: never
  // from an entry being deleted (deleting_at set); a deleted one's mentions cascaded with it.
  const sealedRows = await sql<MentionRow[]>`
    select ep.context, ep.triggered_parts, ep.context_enc, ep.triggered_parts_enc
    from public.entry_persons ep
    join public.entries e on e.id = ep.entry_id and e.deleting_at is null
    where ep.person_id = ${person.id} and (ep.context is not null or ep.context_enc is not null)
    order by ep.created_at desc
    limit ${MAX_MENTIONS}
  `;
  const mentionRows = (await openRows(ownerId, sealedRows, MENTION_FIELDS, openerDeps)).rows;

  const mentions = mentionRows
    .filter((m) => m.context && m.context.trim().length > 0)
    .map((m) => ({
      context: String(m.context),
      triggeredParts: Array.isArray(m.triggered_parts) ? m.triggered_parts : [],
    }));

  if (mentions.length === 0) return null;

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
  if (summary) return { personId: person.id, summary };
  // A person with no surviving mention returned above: there is nothing to rebuild from.
  if (requireSummary) throw new PersonRebuildUnusableError();
  return null;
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
async function summarizeOnePerson(
  person: PersonRow,
  ctx: WriteFenceContext,
  roster: string | null,
  options: SummarizePersonsOptions,
): Promise<PersonSummary | null | typeof PERSON_FAILED> {
  try {
    // The person's mentions are its owner's, the account the run belongs to.
    return await summarizeOnePersonUnguarded(person, ctx.userId, roster, options);
  } catch (err) {
    // GOO-1040: a begun delete or a moved epoch aborts the run; it is not this person's failure.
    rethrowIfFenced(err);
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
    return PERSON_FAILED;
  }
}

/** A person whose summary could not be built (reported above), told apart from one with nothing to write. */
const PERSON_FAILED = Symbol("person summary failed");

export const summarizePersonsStage: Stage = {
  // Was "detecting_persons" — a leftover from when this ran inside the entry pipeline,
  // where stage names double as entries.status values and no summarizing_persons status
  // existed. Post-enrichment names feed only llm_calls.stage and logs, so this can
  // finally say what it is; person-summary LLM spend stops being attributed to
  // detection.
  name: "summarizing_persons",
  // Its own taint scope inside the run's (GOO-1146): every read below counts for the write.
  run: (ctx) => withTaintScope(() => runSummarizePersons(ctx)),
};

async function runSummarizePersons(ctx: StageContext): Promise<void> {
  // Persons mentioned in THIS entry, joined to the persons catalog row.
  const persons = await loadEntryPersons(ctx.userId, ctx.entryId);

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

  await summarizePersons(persons, roster, ctx);
}

/** Persons mentioned in this entry, joined to the persons catalog row, opened (GOO-1120). */
export async function loadEntryPersons(userId: string, entryId: string, openerDeps: OpenerDeps = {}): Promise<PersonRow[]> {
  const rows = await sql<(PersonRow & { name_enc: Uint8Array | null; relationship_enc: Uint8Array | null })[]>`
    select distinct p.id, p.name, p.name_enc, p.kind, p.relationship, p.relationship_enc, p.frequency
    from public.entry_persons ep
    join public.persons p on p.id = ep.person_id and p.user_id = ${userId}
    where ep.entry_id = ${entryId} and ep.user_id = ${userId}
      and ep.person_id is not null
    limit ${MAX_PERSONS}
  `;
  return (await openRows(userId, rows, PERSON_FIELDS, openerDeps)).rows;
}

/**
 * Summarize each person, bounded at 4 in flight, and never reject until every one has settled.
 * Shared by the stage and the resynthesis handler.
 *
 * GOO-1040: the model calls fan out; the writes do not. Every summary is written in ONE fenced
 * transaction after the map (writeFenced: the account lock, then the epoch re-read). One fenced
 * transaction per person would hold up to four pooled connections queued on the same account lock
 * while a delete holds it, starving the lease renewals and other users' drains of the pool. One
 * transaction also makes a moved epoch all-or-nothing for the stage: it throws
 * ContentEpochMovedError with no summary written, and the runner re-enqueues or re-sends the run.
 *
 * `requireSummary` (the resynthesis): a person with mentions whose reply has no usable summary is
 * returned as failed (PersonRebuildUnusableError, reported), so the summary delete_entry cleared is
 * re-sent rather than left empty until a later entry mentions the person. Post-enrichment leaves it
 * off: there a missing summary waits for the next entry, as before.
 */
export async function summarizePersons(
  persons: PersonRow[],
  roster: string | null,
  fence: WriteFenceContext,
  options: SummarizePersonsOptions = {},
): Promise<string[]> {
  const built = await mapWithConcurrency(persons, 4, (person) => summarizeOnePerson(person, fence, roster, options));
  // The ids whose model call failed: the resynthesis handler re-sends them (GOO-1040). The stage
  // ignores them, as before; the next entry that mentions the person summarizes it again.
  const failed = persons.filter((_, i) => built[i] === PERSON_FAILED).map((p) => p.id);
  const summaries = built.filter((s): s is PersonSummary => s !== null && s !== PERSON_FAILED);
  if (summaries.length === 0) return failed;
  // Sealed-only when a prompt could have shown what the plaintext does not hold (GOO-1146): one
  // plan for every summary, as their prompts share the roster.
  const plan = await planProseWrite(fence.userId, "summarize_persons");
  // Withheld (tainted, keys unavailable): under requireSummary the resynthesis re-sends them.
  if (plan.mode === "withhold") return options.requireSummary ? [...failed, ...summaries.map((s) => s.personId)] : failed;
  try {
    await writeFenced(fence, async (db) => {
      for (const { personId, summary } of summaries) {
        if (plan.mode === "plain") {
          await db`
            update public.persons set summary = ${summary}, updated_at = now()
            where id = ${personId}
          `;
        } else {
          await db`
            update public.persons set ${db(sealedOnlyColumns(plan.keys, "persons", { summary }))}, updated_at = now()
            where id = ${personId} ${versionGuard(db, fence.userId, plan.keys.version as number)}
          `;
        }
      }
    });
  } finally {
    if (plan.mode === "sealed") plan.release();
  }
  return failed;
}
