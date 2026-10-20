import { ProseWriteWithheldError, versionGuard, writeProseAnswer } from "../sealing/sealed-only.ts";
import { withTaintScope } from "../sealing/taint.ts";
import { applyPartsRoster, loadPartsRoster, partsRosterBlock, withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { SECOND_PERSON } from "./voice.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import { isContentEpochMoved, startContentEpoch } from "./entry-alive-fence.ts";
import { writeFenced, type WriteFenceContext } from "./fenced-write.ts";
import { PartRebuildUnusableError } from "./rederive-part-profile.ts";
import type { Stage, StageContext } from "./types.ts";
import { openRows } from "../sealing/open-rows.ts";
import type { OpenerDeps } from "../sealing/opener.ts";

// Cumulative part profile. analyze.ts overwrites parts.description with the
// latest entry's take; this stage synthesizes parts.summary from the part's
// appearances ACROSS all entries, so the part view reflects the whole history.

export const SYSTEM = `You are an IFS-informed journaling assistant. Write a brief, warm profile of one of
the user's internal "parts", synthesizing how it has shown up ACROSS their journaling so far — not
just the latest entry. Write 2-3 sentences capturing its role, what tends to activate it, the
feelings around it, and a compassionate framing. Ground it in the data; don't be speculative or
clinical. ${SECOND_PERSON}

Return ONLY JSON of this shape: { "summary": "2-3 sentence cumulative profile" }`;

const MAX_PARTS = 5;
const MAX_APPEARANCES = 12;

export interface PartRow {
  id: string;
  user_id: string;
  name: string;
  role_category: string;
  description: string | null;
  frequency: number;
}

interface AppearanceRow {
  quote: string | null;
  quote_enc: Uint8Array | null;
  // numeric columns come back as strings from postgres.js — coerce on read. A sealed one opens
  // as its JSON number.
  sentiment: string | number | null;
  sentiment_enc: Uint8Array | null;
}

/** A PartRow as selected, with the sealed copies its fields open from (GOO-1120). */
type SealedPartRow = PartRow & { name_enc: Uint8Array | null; description_enc: Uint8Array | null };

const PART_FIELDS = {
  name: { table: "parts", column: "name" },
  description: { table: "parts", column: "description" },
} as const;

const APPEARANCE_FIELDS = {
  quote: { table: "entry_parts", column: "quote" },
  sentiment: { table: "entry_parts", column: "sentiment" },
} as const;

/** The parts with their names and descriptions opened, under their owner's keys. */
async function openParts(userId: string, rows: readonly SealedPartRow[], openerDeps: OpenerDeps): Promise<PartRow[]> {
  return (await openRows(userId, rows, PART_FIELDS, openerDeps)).rows;
}

function toNumOrNull(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export interface PartSummaryInput {
  partName: string;
  roleCategory: string;
  frequency: number;
  description: string | null;
  appearances: { quote: string; sentiment: number | null }[];
}

/** Build the user-message prompt for one part. Pure (no DB/network). */
export function buildPartSummaryPrompt(input: PartSummaryInput): string {
  const lines = input.appearances.map((a, i) => {
    const s = typeof a.sentiment === "number" ? ` [sentiment: ${a.sentiment}]` : "";
    return `${i + 1}. "${a.quote}"${s}`;
  });
  return [
    `PART: ${input.partName}`,
    `ROLE: ${input.roleCategory}`,
    `TIMES SEEN: ${input.frequency}`,
    input.description ? `LATEST NOTE: ${input.description}` : "",
    "",
    "APPEARANCES ACROSS ENTRIES (newest first):",
    lines.length > 0 ? lines.join("\n") : "(no quoted appearances)",
  ]
    .filter((l) => l.length > 0)
    .join("\n");
}

/** Defensively coerce the LLM JSON into a summary string. Pure. */
export function parsePartSummary(raw: string): string {
  try {
    const obj = extractJsonObject(raw) as Record<string, unknown>;
    return String(obj.summary ?? "").trim();
  } catch {
    return ""; // malformed LLM output → no summary written
  }
}

/**
 * Synthesize + write a cumulative summary for one part from its appearances
 * across all entries. Returns true if a summary was written. Shared by the
 * per-entry stage, the one-off backfill and the resynthesis.
 *
 * `requireSummary` (the resynthesis, GOO-1040): a reply with no usable summary throws
 * PartRebuildUnusableError instead of returning false, so the summary delete_entry cleared is
 * re-sent rather than left empty until some later entry names the part.
 */
export async function summarizeOnePart(
  part: PartRow,
  roster?: string | null,
  fence?: WriteFenceContext,
  { requireSummary = false, openerDeps = {} }: { requireSummary?: boolean; openerDeps?: OpenerDeps } = {},
): Promise<boolean> {
  // GOO-1040: never from an entry being deleted (deleting_at set). A deleted entry's
  // appearances are gone with it (entry_parts cascades), so the join keeps only the live ones.
  const sealedRows = await sql<AppearanceRow[]>`
    select ep.quote, ep.quote_enc, ep.sentiment, ep.sentiment_enc
    from public.entry_parts ep
    join public.entries e on e.id = ep.entry_id and e.deleting_at is null
    where ep.part_id = ${part.id} and (ep.quote is not null or ep.quote_enc is not null)
    order by ep.created_at desc
    limit ${MAX_APPEARANCES}
  `;
  const appRows = (await openRows(part.user_id, sealedRows, APPEARANCE_FIELDS, openerDeps)).rows;

  const appearances = appRows
    .filter((a) => a.quote && a.quote.trim().length > 0)
    .map((a) => ({
      quote: String(a.quote),
      sentiment: toNumOrNull(a.sentiment),
    }));

  // Need something to synthesize from — quotes or at least the latest note.
  if (appearances.length === 0 && !part.description) return false;

  const user = buildPartSummaryPrompt({
    partName: part.name,
    roleCategory: part.role_category,
    frequency: part.frequency > 0 ? part.frequency : appearances.length,
    description: part.description,
    appearances,
  });

  const raw = await chat({
    model: config.models.analyze,
    // `roster === undefined` means the caller did not load one (the backfill), so load it
    // here from the PART's own owner. The stage passes its already-loaded block, including
    // an explicit null for "this user has no corrections" -- which must not be mistaken for
    // "not supplied" and re-read per part.
    system: roster === undefined ? await withPartsRoster(SYSTEM, part.user_id) : applyPartsRoster(SYSTEM, roster),
    user,
    temperature: 0.4,
    maxTokens: 256,
    json: true,
  });

  const summary = parsePartSummary(raw);
  if (!summary) {
    if (requireSummary) throw new PartRebuildUnusableError();
    return false;
  }

  // Sealed-only when the prompt could have shown what the plaintext does not hold (GOO-1146).
  const written = await writeProseAnswer(part.user_id, "summarize_parts", "parts", { summary }, {
    plain: () =>
      writeFenced(fence, async (db) => {
        await db`update public.parts set summary = ${summary}, updated_at = now() where id = ${part.id}`;
      }),
    sealed: (set, version) =>
      writeFenced(fence, async (db) => {
        await db`update public.parts set ${db(set)}, updated_at = now()
                  where id = ${part.id} ${versionGuard(db, part.user_id, version)}`;
      }),
  });
  // Withheld (tainted, keys unavailable): the resynthesis must re-send it, not count it as done.
  if (written === undefined && requireSummary) throw new ProseWriteWithheldError("summarize_parts");
  return written ?? false;
}

// A part is backfillable if it lacks a summary but has something to synthesize from. A quote
// from an entry under a begun delete is not something (GOO-1040): summarizeOnePart skips it. Nor
// is any part of an account with a begun delete: no model work runs for it until the delete is
// finished or cancelled (account-delete-gate.ts), and the write fence refuses one begun mid-call.
// Each test counts the sealed copy (GOO-1120): a field is there when either copy is.
const BACKFILLABLE = sql`
  p.summary is null and p.summary_enc is null
  and not exists (select 1 from public.entries d where d.user_id = p.user_id and d.deleting_at is not null)
  and ((p.description is not null or p.description_enc is not null)
       or exists (select 1 from public.entry_parts ep
                    join public.entries e on e.id = ep.entry_id and e.deleting_at is null
                   where ep.part_id = p.id and (ep.quote is not null or ep.quote_enc is not null)))
`;

/**
 * One backfilled part, fenced on its account's content epoch (GOO-1040).
 *
 * BACKFILLABLE selects exactly the parts delete_entry leaves without a summary, so an unfenced
 * write could put back a summary built from the deleted entry's quote: read before the delete,
 * written after it cleared the summary, with nothing left to clear it again. The write is
 * account-scoped (the backfill has no triggering entry). A moved epoch skips this part; the
 * resynthesis the delete queued rebuilds it.
 *
 * The epoch is read FIRST, then the part row itself, then (in summarizeOnePart) its quotes, so
 * every input is read under the epoch the write checks. The batch's row is only the part's id:
 * the batch is read before minutes of one-at-a-time model calls, and a delete in that time can
 * clear this part's model-written description (its LATEST NOTE) or let resynthesis write its
 * summary. A stale row would pass the fence, since nothing moved after the epoch was read. A part
 * that no longer qualifies is skipped.
 */
function backfillOnePart(partId: string, userId: string, openerDeps: OpenerDeps): Promise<boolean> {
  // A taint scope per part, so one account's reads never taint another's write (GOO-1146).
  return withTaintScope(() => backfillOnePartInScope(partId, userId, openerDeps));
}

async function backfillOnePartInScope(partId: string, userId: string, openerDeps: OpenerDeps): Promise<boolean> {
  const contentEpoch = await startContentEpoch(sql, userId);
  const rows = await sql<SealedPartRow[]>`
    select p.id, p.user_id, p.name, p.name_enc, p.role_category, p.description, p.description_enc, p.frequency
    from public.parts p
    where p.id = ${partId} and p.user_id = ${userId} and ${BACKFILLABLE}
  `;
  const [part] = await openParts(userId, rows, openerDeps);
  if (part === undefined) return false;
  try {
    return await summarizeOnePart(
      part,
      undefined,
      { entryId: "", userId: part.user_id, contentEpoch, accountScoped: true },
      { openerDeps },
    );
  } catch (err) {
    if (!isContentEpochMoved(err)) throw err;
    console.warn("backfill: content epoch moved during a part summary, skipped", part.id);
    return false;
  }
}

/**
 * One-off backfill: summarize up to `limit` parts (any user) that have no summary
 * yet. Idempotent — already-summarized parts are skipped. Returns how many were
 * written this batch and how many backfillable parts remain (loop until written 0).
 */
export async function backfillPartSummaries(
  limit: number,
  openerDeps: OpenerDeps = {},
): Promise<{ written: number; remaining: number }> {
  // Sanitize — this is exported; keep the batch a sane bounded integer.
  const n = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 25;
  const parts = await sql<{ id: string; user_id: string }[]>`
    select p.id, p.user_id
    from public.parts p
    where ${BACKFILLABLE}
    order by p.frequency desc
    limit ${n}
  `;

  let written = 0;
  for (const part of parts) {
    if (await backfillOnePart(part.id, part.user_id, openerDeps)) written++;
  }

  const rem = await sql<{ n: number }[]>`select count(*)::int as n from public.parts p where ${BACKFILLABLE}`;
  return { written, remaining: rem[0]?.n ?? 0 };
}

/** Parts surfaced in this entry, joined to the parts catalog row, opened (GOO-1120). */
export async function loadEntryParts(userId: string, entryId: string, openerDeps: OpenerDeps = {}): Promise<PartRow[]> {
  const rows = await sql<SealedPartRow[]>`
    select distinct p.id, p.user_id, p.name, p.name_enc, p.role_category, p.description, p.description_enc, p.frequency
    from public.entry_parts ep
    join public.parts p on p.id = ep.part_id and p.user_id = ${userId}
    where ep.entry_id = ${entryId} and ep.user_id = ${userId}
      and ep.part_id is not null
    order by p.frequency desc
    limit ${MAX_PARTS}
  `;
  return openParts(userId, rows, openerDeps);
}

export const summarizePartsStage: Stage = {
  name: "summarizing_parts",
  run: (ctx) => withTaintScope(() => runSummarizeParts(ctx)),
};

async function runSummarizeParts(ctx: StageContext): Promise<void> {
  // Parts surfaced in THIS entry, joined to the parts catalog row.
  const parts = await loadEntryParts(ctx.userId, ctx.entryId);

  // One read for the whole stage, from the ENTRY's owner rather than from a row reached
  // through the join above (review catch on #482). Deriving the roster's tenant from
  // joined data made a mismatched entry_parts.part_id enough to put one user's
  // corrections into another user's prompt; the predicates above now make that row
  // unreachable, and taking the user from ctx means the roster does not depend on them
  // being right.
  const roster = partsRosterBlock(await loadPartsRoster(ctx.userId));

  for (const part of parts) {
    await summarizeOnePart(part, roster, ctx);
  }
}
