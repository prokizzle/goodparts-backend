import { applyPartsRoster } from "./parts-roster.ts";
import type { NameKeys } from "../sealing/name-keys.ts";
import { config } from "../config.ts";
import { SECOND_PERSON } from "./voice.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import { cleanList, cleanText } from "../part-suggestions/normalize.ts";
import { PART_LIST_CAP, SUGGESTION_LIMITS } from "../part-suggestions/types.ts";
import { writeFenced, type WriteFenceContext } from "./fenced-write.ts";
import { openRows } from "../sealing/open-rows.ts";
import type { OpenerDeps } from "../sealing/opener.ts";
import { type EchoSource, writtenDescriptionFor } from "../names/echo.ts";
import { planProseWrite, ProseWriteWithheldError, sealedOnlyColumns, versionGuard } from "../sealing/sealed-only.ts";

/**
 * GOO-1040 (decision 032, design amendment 2): write again what delete_entry cleared on a part the
 * deleted entry mentioned, from the entries that are left.
 *
 * delete_entry clears a part's description only when description_model_written_at proves the model
 * wrote it, and clears its triggers and beliefs (only ever model-extracted). The resynthesis
 * handler calls this for each part it names; nothing else re-derives them, since analyze writes a
 * description only for the parts of the entry it is analysing.
 *
 * What is written, and only while it is still empty:
 *  - the description, when it is null and still the model's (description_set_by = 'model'): a user
 *    who wrote one since keeps it. The worker writes without app.part_corrections, so the
 *    provenance trigger stamps description_model_written_at and a later delete can clear it again;
 *  - triggers and beliefs, only on a part a confirmed part suggestion made or linked to (the one
 *    source of those lists): a part that never had lists does not gain any here.
 * Never from an entry being deleted (deleting_at set); a deleted entry's quotes cascaded with it.
 *
 * "Empty" includes the sealed copies (GOO-1026 expand): a field whose plaintext is empty but whose
 * *_enc is not is left alone. Writing its plaintext would make the seal guard's rule A null that
 * sealed copy, and delete_entry's scrub nulls both, so a cleared field has neither. The worker
 * never writes key_version, so seal_guard_partial_reseal (rule C) cannot fire here.
 */

export const REDERIVE_SYSTEM = `You are an IFS-informed journaling assistant. From the quotes given, describe one of the
user's internal "parts": in ONE short sentence, how it shows up; what sets it off, in a few words
each; and what it seems to believe, in the user's own register. Ground every item in the quotes and
omit what they do not show; don't be speculative or clinical. ${SECOND_PERSON}

Return ONLY JSON of this shape: { "description": "one sentence", "triggers": ["string"], "beliefs": ["string"] }`;

/** How many of the part's newest surviving appearances the model reads. */
export const REDERIVE_APPEARANCES = 6;

export interface RederivePart {
  id: string;
  name: string;
  role_category: string;
  description: string | null;
  description_set_by: string | null;
  triggers: string[] | null;
  beliefs: string[] | null;
  /** A confirmed part suggestion made or linked to this part, so its lists are model-extracted. */
  has_suggestion_lists: boolean;
  /** description_enc is set: the description is not empty, whatever its plaintext. */
  description_sealed?: boolean;
  /** triggers_enc or beliefs_enc is set: the lists are not empty, whatever their plaintext. */
  lists_sealed?: boolean;
}

export interface RederivedProfile {
  /** The reply was a JSON object. An unparsed reply (truncated, non-JSON) is never "nothing shown". */
  parsed: boolean;
  description: string | null;
  /** The model's whole description, when `description` is its cut: what the echo check reads (GOO-1146). */
  modelDescription?: string;
  triggers: string[];
  beliefs: string[];
}

/**
 * The model's reply gave nothing usable for a field the part needs (truncated or non-JSON output,
 * or JSON with an empty description where a description is needed). Nothing else re-derives a
 * cleared description, triggers or beliefs, so this throws instead of answering "nothing to write":
 * the resynthesis handler records the part as failed and re-sends it (RESYNTHESIS_STEP_RETRIES),
 * as MemoryRebuildUnusableError does for the memory. Content-free.
 */
export class PartRebuildUnusableError extends Error {
  constructor() {
    super("part rebuild after an entry delete got no usable reply; the cleared fields stay due");
    this.name = "PartRebuildUnusableError";
  }
}

/** Defensively coerce the model's JSON. Pure. */
export function parseRederivedProfile(raw: string): RederivedProfile {
  const unparsed: RederivedProfile = { parsed: false, description: null, triggers: [], beliefs: [] };
  let value: unknown;
  try {
    value = extractJsonObject(raw);
  } catch {
    return unparsed;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return unparsed;
  const obj = value as Record<string, unknown>;
  const listCap = Math.min(SUGGESTION_LIMITS.maxListItems, PART_LIST_CAP);
  const description = cleanText(obj.description, SUGGESTION_LIMITS.maxDescriptionChars);
  const whole = cleanText(obj.description, Number.MAX_SAFE_INTEGER);
  return {
    parsed: true,
    description,
    ...(whole !== null && whole !== description ? { modelDescription: whole } : {}),
    triggers: cleanList(obj.triggers, listCap, SUGGESTION_LIMITS.maxItemChars),
    beliefs: cleanList(obj.beliefs, listCap, SUGGESTION_LIMITS.maxItemChars),
  };
}

/** Which of the part's fields are cleared and the worker's to fill. Pure. */
export function rederiveNeeds(part: RederivePart): { description: boolean; lists: boolean } {
  const empty = (list: string[] | null) => list === null || list.length === 0;
  return {
    description: part.description === null && part.description_set_by === "model" && !part.description_sealed,
    lists: part.has_suggestion_lists && empty(part.triggers) && empty(part.beliefs) && !part.lists_sealed,
  };
}

const PART_PROFILE = {
  name: { table: "parts", column: "name" },
  description: { table: "parts", column: "description" },
  triggers: { table: "parts", column: "triggers" },
  beliefs: { table: "parts", column: "beliefs" },
} as const;

const APPEARANCE_QUOTE = { quote: { table: "entry_parts", column: "quote" } } as const;

type SealedProfileRow = Omit<RederivePart, "description_sealed" | "lists_sealed"> & {
  name_enc: Uint8Array | null;
  description_enc: Uint8Array | null;
  triggers_enc: Uint8Array | null;
  beliefs_enc: Uint8Array | null;
};

/** The parts the resynthesis names, scoped to the account. Ids that no longer exist are absent.
 *  Their sealed fields are opened (GOO-1120); "sealed" is whether the sealed copy is there. */
export async function loadRederiveParts(
  userId: string,
  partIds: readonly string[],
  openerDeps: OpenerDeps = {},
): Promise<RederivePart[]> {
  if (partIds.length === 0) return [];
  const rows = await sql<SealedProfileRow[]>`
    select p.id, p.name, p.name_enc, p.role_category, p.description, p.description_enc, p.description_set_by,
           p.triggers, p.triggers_enc, p.beliefs, p.beliefs_enc,
           exists (select 1 from public.part_suggestions s
                    where s.user_id = p.user_id and s.status = 'confirmed'
                      and (s.resolved_part_id = p.id or s.existing_part_id = p.id)) as has_suggestion_lists
      from public.parts p
     where p.user_id = ${userId} and p.id = any(${[...partIds]}::uuid[])
  `;
  const opened = await openRows(userId, rows, PART_PROFILE, openerDeps);
  return opened.rows.map((part, i) => ({
    ...part,
    description_sealed: rows[i]?.description_enc != null,
    lists_sealed: rows[i]?.triggers_enc != null || rows[i]?.beliefs_enc != null,
  }));
}

/** Lists that are empty, sealed copies included: no sealed copy, and no plaintext items. */
interface LockedLists {
  triggers: string[] | null;
  triggers_enc: Uint8Array | null;
  beliefs: string[] | null;
  beliefs_enc: Uint8Array | null;
}

function listsEmpty(row: LockedLists): boolean {
  const empty = (list: string[] | null) => list === null || list.length === 0;
  return row.triggers_enc == null && row.beliefs_enc == null && empty(row.triggers) && empty(row.beliefs);
}

/**
 * Re-derive the cleared fields of one part. Returns whether anything was written. A moved epoch
 * throws ContentEpochMovedError out of the fenced write (fenced-write.ts).
 *
 * "Nothing to derive" returns false: no cleared field, no surviving quote, or a write predicate
 * that matched no row because the user wrote the field during the model call. A reply that gives
 * nothing for a needed field throws PartRebuildUnusableError, after writing whatever it did give.
 * A reply that did not parse is unusable whatever the part needs. A needed description is always
 * expected (one sentence). Empty lists in a parsed reply are a usable answer, whether or not a
 * description is also needed, since the prompt tells the model to omit what the quotes do not show:
 * a part that needs only its lists and gets none back returns false and is not re-sent.
 *
 * `echoes` are the parts the roster block could show, opened beside stored, read before it
 * (GOO-1146, names/echo.ts): a description that copies an opened one is written as that part's
 * stored description. One no stored description may stand for is written as nothing, and is not
 * an unusable reply either: asked again, the model would copy it again.
 */
/**
 * What parts.description may take for the reply (GOO-1146): checked as the model wrote it, whole,
 * since the parser's cut of a copied description matches no form the roster showed. A copy is
 * written as its part's stored description, or as nothing; new prose is written as parsed.
 */
function writtenDescription(parsed: string, whole: string | undefined, echoes: readonly EchoSource[]): string | null {
  const model = whole ?? parsed;
  const written = writtenDescriptionFor("rederive_part_profile", model, echoes);
  if (written === undefined) return null;
  if (written !== model) return written;
  return whole === undefined ? parsed : (writtenDescriptionFor("rederive_part_profile", parsed, echoes) ?? null);
}

/**
 * The lists' sealed-only SET (GOO-1146 B2b). An empty list says nothing, so it is written as the
 * empty plaintext list with no sealed copy: sealed as '[]', the SQL that moves lists would read it
 * as a sealed-only list to keep (merge_parts, confirm_part_suggestion, the system edges' filter).
 */
function sealedLists(keys: NameKeys, triggers: string[], beliefs: string[]): Record<string, unknown> {
  const lists = { triggers, beliefs };
  const filled = Object.fromEntries(Object.entries(lists).filter(([, list]) => list.length > 0));
  const set: Record<string, unknown> = { ...sealedOnlyColumns(keys, "parts", filled) };
  for (const [column, list] of Object.entries(lists)) {
    if (list.length === 0) Object.assign(set, { [column]: [], [`${column}_enc`]: null });
  }
  return set;
}

export async function rederivePartProfile(
  part: RederivePart,
  roster: string | null,
  fence: WriteFenceContext,
  openerDeps: OpenerDeps = {},
  echoes: readonly EchoSource[] = [],
): Promise<boolean> {
  const needs = rederiveNeeds(part);
  if (!needs.description && !needs.lists) return false;
  const rows = await sql<{ quote: string | null; quote_enc: Uint8Array | null }[]>`
    select ep.quote, ep.quote_enc
      from public.entry_parts ep
      join public.entries e on e.id = ep.entry_id and e.deleting_at is null
     where ep.part_id = ${part.id} and (ep.quote is not null or ep.quote_enc is not null)
     order by ep.created_at desc
     limit ${REDERIVE_APPEARANCES}
  `;
  // The part's appearances are its owner's, the account the fence names.
  const opened = await openRows(fence.userId, rows, APPEARANCE_QUOTE, openerDeps);
  const quotes = opened.rows.map((r) => String(r.quote ?? "").trim()).filter((q) => q.length > 0);
  if (quotes.length === 0) return false;

  const raw = await chat({
    model: config.models.analyze,
    system: applyPartsRoster(REDERIVE_SYSTEM, roster),
    user: [
      `PART: ${part.name}`,
      `ROLE: ${part.role_category}`,
      "",
      "MOST RECENT APPEARANCES (newest first):",
      ...quotes.map((q, i) => `${i + 1}. "${q}"`),
    ].join("\n"),
    temperature: 0.4,
    maxTokens: 400,
    json: true,
  });
  const profile = parseRederivedProfile(raw);
  const modelDescription = needs.description ? profile.description : null;
  const description = modelDescription === null ? null : writtenDescription(modelDescription, profile.modelDescription, echoes);
  const withheld = modelDescription !== null && description === null;
  const lists = needs.lists && (profile.triggers.length > 0 || profile.beliefs.length > 0);
  if (!profile.parsed) throw new PartRebuildUnusableError();
  if (needs.description && description === null && !lists && !withheld) throw new PartRebuildUnusableError();
  if (description === null && !lists) return false;
  // Sealed-only when the prompt could have shown what the plaintext does not hold (GOO-1146 B2b):
  // the description and lists with their plaintext null, under the part's key version. Withheld
  // for want of keys, it is a failure the resynthesis re-sends: a description delete_entry cleared
  // must not stay empty.
  const plan = await planProseWrite(fence.userId, "rederive_part_profile");
  if (plan.mode === "withhold") throw new ProseWriteWithheldError("rederive_part_profile");
  const sealed = plan.mode === "sealed" ? plan.keys : null;

  let written = false;
  try {
    await writeFenced(fence, async (db) => {
      if (description !== null) {
        // Re-checked in the predicate: the user may have written one during the model call.
        const updated =
          sealed === null
            ? await db`
          update public.parts
             set description = ${description}, updated_at = now()
           where id = ${part.id} and description is null and description_enc is null
             and description_set_by = 'model'
          returning 1
        `
            : await db`
          update public.parts
             set ${db(sealedOnlyColumns(sealed, "parts", { description }))}, updated_at = now()
           where id = ${part.id} and description is null and description_enc is null
             and description_set_by = 'model' ${versionGuard(db, fence.userId, sealed.version as number)}
          returning 1
        `;
        written ||= Array.isArray(updated) && updated.length > 0;
      }
      if (lists) {
        // Re-checked under the row lock: the user may have written them during the model call. The
        // emptiness test runs here rather than in the update's predicate, so no content predicate
        // reads the plaintext lists (GOO-1120); a sealed copy is never empty, as above.
        const [current] = await db`
          select triggers, triggers_enc, beliefs, beliefs_enc from public.parts where id = ${part.id} for update
        `;
        if (current !== undefined && listsEmpty(current)) {
          const updated =
            sealed === null
              ? await db`
            update public.parts
               set triggers = ${profile.triggers}::text[], beliefs = ${profile.beliefs}::text[], updated_at = now()
             where id = ${part.id}
            returning 1
          `
              : await db`
            update public.parts
               set ${db(sealedLists(sealed, profile.triggers, profile.beliefs))}, updated_at = now()
             where id = ${part.id} ${versionGuard(db, fence.userId, sealed.version as number)}
            returning 1
          `;
          written ||= Array.isArray(updated) && updated.length > 0;
        }
      }
    });
  } finally {
    if (plan.mode === "sealed") plan.release();
  }
  if (needs.description && description === null && !withheld) throw new PartRebuildUnusableError();
  return written;
}
