import { applyPartsRoster, loadPartsRoster, partsRosterBlock, withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { SECOND_PERSON } from "./voice.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import type { Stage } from "./types.ts";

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

interface PartRow {
  id: string;
  user_id: string;
  name: string;
  role_category: string;
  description: string | null;
  frequency: number;
}

interface AppearanceRow {
  quote: string | null;
  // numeric columns come back as strings from postgres.js — coerce on read.
  sentiment: string | number | null;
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
 * per-entry stage and the one-off backfill.
 */
export async function summarizeOnePart(part: PartRow, roster?: string | null): Promise<boolean> {
  const appRows = await sql<AppearanceRow[]>`
    select ep.quote, ep.sentiment
    from public.entry_parts ep
    where ep.part_id = ${part.id} and ep.quote is not null
    order by ep.created_at desc
    limit ${MAX_APPEARANCES}
  `;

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
  if (!summary) return false;

  await sql`update public.parts set summary = ${summary}, updated_at = now() where id = ${part.id}`;
  return true;
}

// A part is backfillable if it lacks a summary but has something to synthesize from.
const BACKFILLABLE = sql`
  p.summary is null
  and (p.description is not null
       or exists (select 1 from public.entry_parts ep where ep.part_id = p.id and ep.quote is not null))
`;

/**
 * One-off backfill: summarize up to `limit` parts (any user) that have no summary
 * yet. Idempotent — already-summarized parts are skipped. Returns how many were
 * written this batch and how many backfillable parts remain (loop until written 0).
 */
export async function backfillPartSummaries(limit: number): Promise<{ written: number; remaining: number }> {
  // Sanitize — this is exported; keep the batch a sane bounded integer.
  const n = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 25;
  const parts = await sql<PartRow[]>`
    select p.id, p.user_id, p.name, p.role_category, p.description, p.frequency
    from public.parts p
    where ${BACKFILLABLE}
    order by p.frequency desc
    limit ${n}
  `;

  let written = 0;
  for (const part of parts) {
    if (await summarizeOnePart(part)) written++;
  }

  const rem = await sql<{ n: number }[]>`select count(*)::int as n from public.parts p where ${BACKFILLABLE}`;
  return { written, remaining: rem[0]?.n ?? 0 };
}

export const summarizePartsStage: Stage = {
  name: "summarizing_parts",
  async run(ctx) {
    // Parts surfaced in THIS entry, joined to the parts catalog row.
    const parts = await sql<PartRow[]>`
      select distinct p.id, p.user_id, p.name, p.role_category, p.description, p.frequency
      from public.entry_parts ep
      join public.parts p on p.id = ep.part_id and p.user_id = ${ctx.userId}
      where ep.entry_id = ${ctx.entryId} and ep.user_id = ${ctx.userId}
        and ep.part_id is not null
      order by p.frequency desc
      limit ${MAX_PARTS}
    `;

    // One read for the whole stage, from the ENTRY's owner rather than from a row reached
    // through the join above (review catch on #482). Deriving the roster's tenant from
    // joined data made a mismatched entry_parts.part_id enough to put one user's
    // corrections into another user's prompt; the predicates above now make that row
    // unreachable, and taking the user from ctx means the roster does not depend on them
    // being right.
    const roster = partsRosterBlock(await loadPartsRoster(ctx.userId));

    for (const part of parts) {
      await summarizeOnePart(part, roster);
    }
  },
};
