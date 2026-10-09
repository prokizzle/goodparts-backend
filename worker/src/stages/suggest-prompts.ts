import { withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { SECOND_PERSON } from "./voice.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import { stageWriteFence } from "./entry-alive-fence.ts";
import { detectCrisisSignal } from "../crisisSignal.ts";
import { selectFollowUp, type FollowUpAppearance, type FollowUpSubject } from "./followUpSelection.ts";
import type { Stage } from "./types.ts";
import {
  CATEGORY_GAP_PRIORITY,
  categoryGapIntent,
  pickCategoryPrompt,
  underRepresentedCategory,
  type RoleCategory,
} from "./roleCategoryGap.ts";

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

You may also be given ALREADY ASKED — questions this user has already answered or dismissed.
Never repeat one, and do not reword one into the same question. They have answered it; asking
again reads as not having listened. If a record's only obvious question is already on that
list, pick a different record or ask about a different facet of the same one.

${SECOND_PERSON}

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

interface FollowUpAppearanceRow extends FollowUpAppearance {
  subjectId: string;
  subjectKind: "part" | "person" | "situation";
  subjectName: string;
}

interface FollowUpHistoryRow {
  target_kind: string;
  target_id: string;
  last_follow_up_at: string;
  retired: boolean;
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

/**
 * How many previously-asked questions to show the model.
 *
 * Bounded because this list grows forever while the parts and people it has to be weighed
 * against do not. Left unbounded it would eventually dominate the context and crowd out the
 * records the stage exists to read. Newest first, on the assumption that a question asked
 * last week is likelier to be regenerated than one from six months ago.
 */
const MAX_ASKED = 40;

/**
 * Normalise a prompt for comparison.
 *
 * Case, whitespace runs, and punctuation ANYWHERE in the string are all noise for "is this the
 * same question". Punctuation is stripped throughout rather than only at the end because the
 * differences that actually show up are internal: a straight apostrophe against a curly one in
 * "Teddy's", or a comma the model dropped mid-sentence. Both curly forms are in the class for
 * that reason — an LLM re-emitting a question is as likely to typeset it differently as to
 * word it differently.
 *
 * Deliberately not clever beyond that. This is the deterministic backstop for near-exact
 * repeats; the ALREADY ASKED block in the system prompt is what covers genuine rephrasings.
 */
export function normalizePromptText(text: string): string {
  return text
    .toLowerCase()
    // Punctuation BEFORE whitespace, and the order is load-bearing. Removing a space-
    // surrounded token — "hope , then" — leaves two adjacent spaces behind, so collapsing
    // first means the collapse happens before the spaces it was meant to collapse exist.
    // "What, exactly, do you hope?" and "What , exactly , do you hope ?" are the same
    // question and normalised to different strings.
    .replace(/[.?!,;:'"’“”]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Drop suggestions the user has already answered or dismissed.
 *
 * Belt and braces with the ALREADY ASKED block in the system prompt. That block is what
 * catches a reworded repeat, which no string comparison will; this is what catches the model
 * simply not complying, which is not a thing to leave to chance on a stage that runs after
 * every entry.
 */
export function dropAlreadyAsked<T extends { text: string }>(suggestions: T[], asked: string[]): T[] {
  const seen = new Set(asked.map(normalizePromptText));
  return suggestions.filter((s) => !seen.has(normalizePromptText(s.text)));
}

export function buildSuggestUser(parts: PartRow[], persons: PersonRow[], asked: string[] = []): string {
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
  const base = `PARTS:\n${pl}\n\nPEOPLE:\n${ml}`;
  // Omitted entirely when empty rather than sent as "(none)": an empty ALREADY ASKED heading
  // invites the model to treat the section as decorative, and on a first run there is
  // genuinely nothing to say.
  if (asked.length === 0) return base;
  return `${base}\n\nALREADY ASKED — do not repeat or reword these:\n${asked.map((t) => `- ${t}`).join("\n")}`;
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
    // shouldn't consume the non-person rows (pets/places since GOO-328, situations
    // since GOO-461); kind-aware prompts for those are a follow-up.
    const persons = await sql<PersonRow[]>`
      select id, name, relationship, summary from public.persons
      where user_id = ${ctx.userId} and kind = 'person'
      order by frequency desc, last_mentioned desc nulls last limit 40
    `;

    // Questions this user has already dealt with (GOO-374). The stage deliberately preserves
    // answered/dismissed rows when it replaces the open set — but until now nothing read
    // them, so the same inputs regenerated the same question after every entry. Answering a
    // prompt produced an entry, the entry triggered this stage, and this stage re-asked it.
    // Restricted to the two types this stage owns, matching the delete below. The other types
    // are a different kind of question entirely — disambiguate asks "which Sara?", rename asks
    // "is this part still called that?" — and this stage will never regenerate one, so they
    // are pure noise. Left unfiltered they would also eat the MAX_ASKED budget and push out
    // the enrich/gap_fill history that is the whole point of the list.
    const askedRows = await sql<{ text: string }[]>`
      select text from public.prompts
       where user_id = ${ctx.userId}
         and status in ('answered', 'dismissed')
         and type in ('enrich', 'gap_fill')
       order by updated_at desc
       limit ${MAX_ASKED}
    `;
    const asked = askedRows.map((r) => r.text);

    const raw = parts.length === 0 && persons.length === 0 ? null : await chat({
      model: config.models.analyze,
      system: await withPartsRoster(SYSTEM, ctx.userId),
      user: buildSuggestUser(parts, persons, asked),
      temperature: 0.5,
      maxTokens: 800,
      json: true,
    });

    const resolved = raw === null
      ? []
      : dropAlreadyAsked(resolveSuggestions(parseSuggestions(raw), parts, persons), asked);

    const followUp = await buildQuoteBackPrompt(ctx.userId, parts, ctx.entryId);

    // A category the user has no parts in cannot be asked about by the block above: every
    // question there is anchored in a record that exists, and this one has none. Counted
    // across ALL the user's parts, not the 40 read for the LLM — a gap is a fact about the
    // whole distribution, and the limit above is a context budget, not a sample (GOO-373).
    const gapPrompt = parts.length === 0 && persons.length === 0
      ? null
      : await buildCategoryGapPrompt(ctx.userId);

    // Don't wipe the existing open set on a failed/empty generation — only
    // replace when we actually have new prompts to write. A targeted prompt counts:
    // if the LLM returned nothing but a gap exists, that prompt is still worth writing.
    if (resolved.length === 0 && !gapPrompt && !followUp) return;

    // Replace the open soft-prompt set this stage owns (keep answered/dismissed
    // history and any Phase-2 disambiguate/rename prompts untouched). Atomic so a
    // mid-insert failure can't wipe the open set without replacing it.
    await sql.begin(async (tx) => {
      // GOO-835: the journal this run read may have been deleted during the model call.
      if (!(await stageWriteFence(tx, ctx))) return;
      await tx`delete from public.prompts where user_id = ${ctx.userId} and status = 'open' and type in ('enrich', 'gap_fill')`;
      for (const r of resolved) {
        await tx`
          insert into public.prompts (user_id, type, text, target_kind, target_id, priority)
          values (${ctx.userId}, ${r.type}, ${r.text}, ${r.targetKind}, ${r.targetId}, 3)
        `;
      }
      if (gapPrompt) await insertCategoryGapPrompt(tx, ctx.userId, gapPrompt);
      if (followUp) {
        await tx`
          insert into public.prompts (user_id, type, text, target_kind, target_id, payload, priority)
          values (
            ${ctx.userId}, 'reflect', 'What feels different about this now?',
            ${followUp.subject.kind === "part" ? "part" : "person"}, ${followUp.subject.id},
            ${JSON.stringify({
              source: "quote_back",
              subject: { kind: followUp.subject.kind, id: followUp.subject.id },
              quoted_snippet: followUp.quotedSnippet,
              source_entry_id: followUp.sourceEntryId,
            })}::text::jsonb,
            4
          )
        `;
      }
    });
  },
};

/**
 * Build at most one quote-back from the user's own, settled writing. The database joins are
 * owner-scoped at every edge; letters/imports are excluded in SQL, and the crisis detector plus
 * transcriptQuote verification below fail closed before any quote is stored in prompts.payload.
 */
async function buildQuoteBackPrompt(
  userId: string,
  parts: readonly PartRow[],
  currentEntryId: string,
): Promise<ReturnType<typeof selectFollowUp>> {
  const partIds = parts.map((part) => part.id);
  const partRows = partIds.length === 0 ? [] : await sql<FollowUpAppearanceRow[]>`
    with appearances as (
      select p.id as "subjectId", 'part' as "subjectKind", p.name as "subjectName",
             e.id as "entryId", e.transcript, ep.quote as anchor, e.created_at as "createdAt",
             row_number() over (partition by p.id order by e.created_at desc) as recent_rank,
             row_number() over (partition by p.id order by e.created_at asc) as oldest_rank
        from public.entry_parts ep
        join public.entries e on e.id = ep.entry_id and e.user_id = ep.user_id
        join public.parts p on p.id = ep.part_id and p.user_id = ep.user_id
       where ep.user_id = ${userId} and e.user_id = ${userId} and p.user_id = ${userId}
         and ep.part_id = any(${partIds}::uuid[]) and e.id <> ${currentEntryId}::uuid
         and e.status = 'enriched' and e.letter_kind is null and e.import_id is null
         and e.deleting_at is null
         and e.transcript is not null and ep.quote is not null
    )
    select "subjectId", "subjectKind", "subjectName", "entryId", transcript, anchor, "createdAt"
      from appearances where recent_rank <= 2 or oldest_rank = 1
  `;
  const personRows = await sql<FollowUpAppearanceRow[]>`
    with selected_subjects as (
      select id from public.persons where user_id = ${userId} and kind in ('person', 'situation')
       order by frequency desc, last_mentioned desc nulls last limit 40
    ), appearances as (
      select p.id as "subjectId", p.kind as "subjectKind", p.name as "subjectName",
             e.id as "entryId", e.transcript, ep.context as anchor, e.created_at as "createdAt",
             row_number() over (partition by p.id order by e.created_at desc) as recent_rank,
             row_number() over (partition by p.id order by e.created_at asc) as oldest_rank
        from public.entry_persons ep
        join public.entries e on e.id = ep.entry_id and e.user_id = ep.user_id
        join public.persons p on p.id = ep.person_id and p.user_id = ep.user_id
        join selected_subjects selected on selected.id = p.id
       where ep.user_id = ${userId} and e.user_id = ${userId} and p.user_id = ${userId}
         and e.id <> ${currentEntryId}::uuid and e.status = 'enriched'
         and e.letter_kind is null and e.import_id is null
         and e.deleting_at is null
         and e.transcript is not null and ep.context is not null
    )
    select "subjectId", "subjectKind", "subjectName", "entryId", transcript, anchor, "createdAt"
      from appearances where recent_rank <= 2 or oldest_rank = 1
  `;
  const rows = [...partRows, ...personRows].filter((row) =>
    !detectCrisisSignal([row.transcript]).detected,
  );
  if (rows.length === 0) return null;

  const targetKey = (row: Pick<FollowUpAppearanceRow, "subjectKind" | "subjectId">) =>
    `${row.subjectKind === "part" ? "part" : "person"}:${row.subjectId}`;
  const subjectKeys = [...new Set(rows.map(targetKey))];
  const historyRows = await sql<FollowUpHistoryRow[]>`
    select target_kind, target_id, max(updated_at)::text as last_follow_up_at,
           bool_or(status = 'dismissed') as retired
      from public.prompts
     where user_id = ${userId} and payload->>'source' = 'quote_back'
       and target_id is not null and (target_kind || ':' || target_id::text) = any(${subjectKeys})
     group by target_kind, target_id
  `;
  const history = new Map(historyRows.map((row) => [`${row.target_kind}:${row.target_id}`, row]));
  const grouped = new Map<string, FollowUpAppearanceRow[]>();
  for (const row of rows) {
    const key = targetKey(row);
    grouped.set(key, [...(grouped.get(key) ?? []), row]);
  }

  for (const [key, appearances] of grouped) {
    const first = appearances[0];
    if (!first) continue;
    const prior = history.get(key);
    const subject: FollowUpSubject = {
      kind: first.subjectKind,
      id: first.subjectId,
      name: first.subjectName,
      appearances: appearances.map(({ entryId, transcript, anchor, createdAt }) => ({
        entryId,
        transcript,
        anchor,
        createdAt,
      })),
      lastFollowUpAt: prior?.last_follow_up_at ?? null,
      retired: prior?.retired ?? false,
    };
    const selection = selectFollowUp(subject, new Date().toISOString());
    if (selection) return selection;
  }
  return null;
}

/**
 * Write the category-gap prompt. No target: the point is that no part of this category exists
 * to point at. The intent rides `payload`, which the client never renders — naming the category
 * to the user would lead the witness and corrupt the evidence this is gathering.
 */
export async function insertCategoryGapPrompt(
  tx: any,
  userId: string,
  gapPrompt: { text: string; intent: ReturnType<typeof categoryGapIntent> },
): Promise<void> {
  await tx`
    insert into public.prompts (user_id, type, text, target_kind, target_id, payload, priority)
    values (${userId}, 'gap_fill', ${gapPrompt.text}, null, null,
            ${JSON.stringify(gapPrompt.intent)}::text::jsonb, ${CATEGORY_GAP_PRIORITY})
  `;
}

/**
 * The one targeted prompt to write this run, or null.
 *
 * Split out of the stage body so the stage reads as "generate, then top up", and because
 * the two halves fail independently: a category gap is worth asking about even when the
 * LLM call returned nothing usable.
 *
 * `gap_fill` rather than a new enum value, which is a compromise worth naming. The type is
 * already what `resolveSuggestions` assigns to every part-targeted prompt, so it does not
 * mean "category gap" — what distinguishes this row is `target_id is null` plus the
 * payload intent. A dedicated value would be self-describing, but `alter type ... add
 * value` cannot be used in the same transaction that adds it, which makes it a two-migration
 * change for a discriminator the payload already carries. Revisit if a second kind of
 * targetless prompt ever appears.
 *
 * Reads its OWN asked-history rather than reusing the stage's `asked` list. That list is
 * capped at MAX_ASKED because it is an LLM context budget — it exists to stop a
 * forever-growing history crowding the records out of the prompt. Reusing it as the repeat
 * guard here silently inherited that cap: past 40 answered enrich/gap_fill prompts, the
 * earliest fall out of the window, and a category question the user already answered would
 * be offered again as though it were new.
 *
 * The right bound is none. These rows are identified by their payload intent and there are
 * at most a few dozen ever — six questions per category, four categories — so an unbounded
 * query is cheap and is the only version that actually holds the "never ask twice"
 * property the pool exists for.
 */
export async function buildCategoryGapPrompt(
  userId: string,
): Promise<{ text: string; intent: ReturnType<typeof categoryGapIntent> } | null> {
  const rows = await sql<{ role_category: string; n: number }[]>`
    select role_category, count(*)::int as n from public.parts
    where user_id = ${userId}
    group by role_category
  `;
  const counts: Partial<Record<RoleCategory, number>> = {};
  for (const r of rows) counts[r.role_category as RoleCategory] = r.n;

  const category = underRepresentedCategory(counts);
  if (!category) return null;

  // Unbounded and scoped by payload intent: every category question this user has ever
  // answered or dismissed, not the newest N of a shared list. Rows written before this
  // feature have a null payload and are excluded by the ->> comparison.
  //
  // Deliberately NOT also filtered by roleCategory. The property being protected is "never
  // show the user a sentence they have already answered", which is about the text, not
  // about why it was asked. Narrowing to the current category would let the same sentence
  // return under a different heading if it ever appeared in two pools — worse for the user
  // than the redundant rows this reads. CATEGORY_PROMPTS is asserted globally unique for
  // the same reason, so in practice the two behave identically and only diverge if that
  // invariant is ever broken; this is the side to be on when it is.
  const askedGapRows = await sql<{ text: string }[]>`
    select text from public.prompts
     where user_id = ${userId}
       and status in ('answered', 'dismissed')
       and payload->>'kind' = 'role_category_gap'
  `;

  const text = pickCategoryPrompt(category, askedGapRows.map((r) => r.text), normalizePromptText);
  if (!text) return null;

  return { text, intent: categoryGapIntent(category) };
}
