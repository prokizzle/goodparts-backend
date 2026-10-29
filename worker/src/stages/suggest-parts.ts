import { config } from "../config.ts";
import { detectCrisisSignal } from "../crisisSignal.ts";
import { sql } from "../db.ts";
import { chat } from "../llm.ts";
import { matchExistingPart, mergeDraft } from "../part-suggestions/merge.ts";
import { parseSuggestions } from "../part-suggestions/parse.ts";
import { SUGGEST_PARTS_SYSTEM, buildSuggestUser } from "../part-suggestions/prompt.ts";
import {
  EXTRACTOR_VERSION,
  PART_LIST_CAP,
  isSuggestOnlySource,
  type KnownPart,
  type PartSuggestionDraft,
  SUGGESTION_LIMITS,
  type StoredSuggestion,
  type SuggestionOutcome,
  type SuggestionRole,
} from "../part-suggestions/types.ts";
import { writeUnderEntryOwner } from "./entry-owner-lock.ts";
import type { Stage, StageContext } from "./types.ts";
import { rethrowIfFenced } from "./entry-alive-fence.ts";
import { verifyAndRepair } from "../sealing/dual-verify.ts";
import { loadNameKeys, type NameKeys, type NameKeysDeps } from "../sealing/name-keys.ts";
import { openRows } from "../sealing/open-rows.ts";
import { type OpenerDeps, openerFor, SealingKeysUnavailableError } from "../sealing/opener.ts";
import { sealedOnlyColumns, versionGuard, withheldWhileTainted } from "../sealing/sealed-only.ts";
import { isTainted } from "../sealing/taint.ts";
import { unionCappedText } from "../names/union-capped.ts";
import { canonicalizeName } from "../crypto/canonicalize.ts";
import { type EchoSource, loadPartEchoSources, writtenNameFor } from "../names/echo.ts";

/**
 * suggest-parts (GOO-785, decision 020): the post-enrichment stage that turns a suggest-only
 * import's entry into part SUGGESTIONS, never parts.
 *
 * It runs only in SUGGEST_ONLY_IMPORT_POST_ENRICHMENT_STAGES (pipeline.ts), after analyze has
 * written the entry's title, mood, themes and summary and skipped its part write. The contract:
 *   * No path creates a part. confirm_part_suggestion does, when the user says yes. The one
 *     write to `parts` and `entry_parts` here follows that yes: an entry that names a suggestion
 *     the user already confirmed while the batch was still running is linked to the confirmed
 *     part, as confirm would have linked it had the entry been settled first.
 *   * Every path it controls settles the entry in part_suggestion_run_entries — suggested, empty,
 *     unparseable, crisis, skipped or failed — so the batch's derived state leaves 'pending'. A
 *     model failure is settled as failed rather than thrown. A throw from the stage's own reads
 *     or write is settled as failed in a separate transaction, then rethrown. Post-enrichment
 *     retires its message either way, and an unsettled entry would leave the batch pending for
 *     good.
 *   * The ledger row is the idempotency key. A redelivery that finds it makes no model call; one
 *     that loses the race to a concurrent delivery finds it under the lock and writes nothing.
 *     A 'failed' row is the exception: the text was never read, so a later delivery of the entry
 *     (a redelivery, a recovery sweep, a reanalysis) runs again and replaces it.
 *   * Writes go through writeUnderEntryOwner (the account lock, and the owner re-read under it, so
 *     a claim that lands during the model call re-targets them instead of writing under a deleted
 *     uid), fenced on the delivery's generation the way reflect-entry fences its write.
 */
export const SUGGEST_PARTS_STAGE_NAME = "suggesting_parts";

/** How many of the user's part names the model sees, as analyze's seed does. */
const PROMPT_PART_NAMES = 40;
/** How many parts a suggestion is matched against for "adds to X". */
const MATCH_PARTS = 500;

interface ImportBatch {
  importId: string;
  sourceKind: string;
  entryCount: number;
}

interface Settlement {
  outcome: SuggestionOutcome;
  drafts: PartSuggestionDraft[];
  /** The parts the prompt could show, opened beside stored, for the echo check (GOO-1146). */
  promptParts?: readonly EchoSource[];
}

interface SuggestionRow {
  id: string;
  status: string;
  name: string;
  canonical_name: string;
  role_category: SuggestionRole;
  description: string | null;
  triggers: string[];
  beliefs: string[];
  confidence: number;
  evidence: { entry_id: string; quote: string | null }[];
  existing_part_id: string | null;
  resolved_part_id: string | null;
}

interface PartRow {
  id: string;
  name: string;
  canonical_name: string;
  name_aliases: string[];
}

/** The sealed fields each read opens (GOO-1120). Suggestions are opened under the entry's owner. */
const PART_NAMES = {
  name: { table: "parts", column: "name" },
  name_aliases: { table: "parts", column: "name_aliases" },
} as const;

/** The confirmed part linkToConfirmed reads: its name, and the lists it unions into. */
const CONFIRMED_PART_FIELDS = {
  name: { table: "parts", column: "name" },
  triggers: { table: "parts", column: "triggers" },
  beliefs: { table: "parts", column: "beliefs" },
} as const;

const CONFIRMED_LISTS = {
  triggers: CONFIRMED_PART_FIELDS.triggers,
  beliefs: CONFIRMED_PART_FIELDS.beliefs,
} as const;

/** The sealed values reconcile_part_v2 takes and returns, and the copy entry_parts gets. */
const PART_NAME_FIELD = { table: "parts", column: "name" } as const;
const ENTRY_PART_NAME_FIELD = { table: "entry_parts", column: "name" } as const;
/** The list a part created here would take, sealed (goodparts-b7f): only when the part was deleted meanwhile. */
const PART_ALIASES_FIELD = { table: "parts", column: "name_aliases" } as const;
const ENTRY_PART_QUOTE_FIELD = { table: "entry_parts", column: "quote" } as const;
const PART_TRIGGERS_FIELD = { table: "parts", column: "triggers" } as const;
const PART_BELIEFS_FIELD = { table: "parts", column: "beliefs" } as const;

interface ConfirmedPart {
  id: string;
  /** Opened, for the blind index and the sealed copies. */
  name: string;
  /** The stored plaintext, for reconcile_part_v2's plaintext arm. */
  plain_name: string;
  role_category: SuggestionRole;
  key_version: number | null;
  /** Opened. Null only when sealed-only and not opened, or empty in both copies (GOO-1146 B2b). */
  triggers: string[] | null;
  beliefs: string[] | null;
}

/** A name's blind indexes, under every live key version, as hex for a text[] bind. */
function bidxHexes(keys: NameKeys, name: string): string[] {
  return keys.bidxs("parts.name", name).map((b) => b.toString("hex"));
}

async function loadBatch(entryId: string): Promise<ImportBatch | null> {
  const rows = await sql<{ import_id: string; source_kind: string; entry_count: number }[]>`
    select i.id as import_id, i.source_kind, i.entry_count
      from public.entries e join public.entry_imports i on i.id = e.import_id
     where e.id = ${entryId}
  `;
  const row = rows[0];
  return row ? { importId: row.import_id, sourceKind: row.source_kind, entryCount: row.entry_count } : null;
}

/** Unlocked pre-check, only to save a model call. The locked write asks again. */
async function loadRunState(importId: string, entryId: string): Promise<{ settled: boolean; dismissed: boolean }> {
  const rows = await sql<{ settled: boolean; dismissed: boolean }[]>`
    select r.dismissed_at is not null as dismissed,
           exists (select 1 from public.part_suggestion_run_entries x
                    where x.run_id = r.id and x.entry_id = ${entryId} and x.outcome <> 'failed') as settled
      from public.part_suggestion_runs r where r.import_id = ${importId}
  `;
  return rows[0] ?? { settled: false, dismissed: false };
}

async function loadParts(db: any, userId: string, limit: number, openerDeps: OpenerDeps): Promise<PartRow[]> {
  const rows: (PartRow & { name_enc: Uint8Array | null; name_aliases_enc: Uint8Array | null })[] = await db`
    select id, name, name_enc, canonical_name, name_aliases, name_aliases_enc
      from public.parts where user_id = ${userId}
     order by frequency desc, last_seen desc nulls last
     limit ${limit}
  `;
  return (await openRows(userId, rows, PART_NAMES, openerDeps)).rows;
}

/**
 * Context only: a failure means asking without the names, never a failed stage. The names are
 * opened, so every part is first read opened beside its stored plaintext (echo.ts), before the
 * names: a suggestion that echoes one is written as the part's stored name (GOO-1146). Should
 * that read fail (keys unavailable included), the prompt goes without names, so it shows none.
 */
async function loadPartNames(
  userId: string,
  openerDeps: OpenerDeps,
): Promise<{ names: string[]; echoes: readonly EchoSource[] }> {
  try {
    // Before and after the names' own read, so a name sealed anew between the reads is in the
    // second: settlement may have only these to check against (currentPartEchoes).
    const before = await loadPartEchoSources(sql, userId, openerDeps);
    const names = (await loadParts(sql, userId, PROMPT_PART_NAMES, openerDeps)).map((p) => p.name);
    return { names, echoes: [...before, ...(await loadPartEchoSources(sql, userId, openerDeps))] };
  } catch (e) {
    console.warn("suggest-parts: part names unavailable; asking without them", e);
    return { names: [], echoes: [] };
  }
}

async function extract(ctx: StageContext, batch: ImportBatch, openerDeps: OpenerDeps): Promise<Settlement> {
  const text = ctx.cleanedTranscript ?? ctx.transcript;
  const prompt = await loadPartNames(ctx.userId, openerDeps);
  let raw: string;
  try {
    raw = await chat({
      model: config.models.analyze,
      system: SUGGEST_PARTS_SYSTEM,
      user: buildSuggestUser(text, prompt.names),
      temperature: 0.3,
      maxTokens: 2048,
      json: true,
    });
  } catch (e) {
    // GOO-1040: a begun delete is an abort, not a failed read; settleAfterThrow handles it.
    rethrowIfFenced(e);
    // Not 'unparseable': the text was never read. 'failed' says so, and lets a later delivery
    // of the entry try again.
    console.warn("suggest-parts: model call failed; settling the entry as failed", {
      code: "part_suggestions_model_failed",
      entryId: ctx.entryId,
      importId: batch.importId,
      error: e instanceof Error ? e.message : String(e),
    });
    return { outcome: "failed", drafts: [] };
  }
  const parsed = parseSuggestions(raw);
  if (parsed.kind === "unparseable") {
    // The visible no-op: nothing is written but the ledger row, which the batch state reads.
    console.warn("suggest-parts: unparseable answer; nothing written", {
      code: "part_suggestions_unparseable",
      reason: parsed.reason,
      entryId: ctx.entryId,
      importId: batch.importId,
    });
    return { outcome: "unparseable", drafts: [] };
  }
  return parsed.kind === "empty"
    ? { outcome: "empty", drafts: [] }
    : { outcome: "suggested", drafts: parsed.drafts, promptParts: prompt.echoes };
}

/**
 * A tainted draft with its prose left out (GOO-1155, decision 031): the description, the lists and
 * the quote are model output from a prompt that showed opened part names. The name went through the
 * echo check (GOO-1146); the role and confidence are no text. Withheld rather than sealed-only:
 * confirm_part_suggestion copies the suggestion's description, lists and quotes into the part and
 * its entry_parts in SQL, which cannot carry a sealed copy into another column (the AAD binds it),
 * and the app's suggestion card reads the plaintext. The card shows a suggestion with no
 * description or quote; it never reads the lists.
 */
function withoutProse(draft: PartSuggestionDraft): PartSuggestionDraft {
  return { ...draft, description: null, triggers: [], beliefs: [], quote: null };
}

function toStored(row: SuggestionRow): StoredSuggestion {
  return {
    name: row.name,
    canonicalName: row.canonical_name,
    roleCategory: row.role_category,
    description: row.description,
    triggers: row.triggers,
    beliefs: row.beliefs,
    evidence: row.evidence.map((e) => ({ entryId: e.entry_id, quote: e.quote ?? null })),
    confidence: Number(row.confidence),
    existingPartId: row.existing_part_id,
  };
}

/**
 * The evidence column's JSON. Bound as `::text::jsonb`, never a bare `::jsonb`: postgres.js sends
 * a string bound to a jsonb parameter as a JSON string, which would store a jsonb string rather
 * than the array (and fail part_suggestions' evidence check). Same as the harness's
 * importEntriesAs and db.ts's enqueue.
 */
function evidenceJson(s: StoredSuggestion): string {
  return JSON.stringify(s.evidence.map((e) => ({ entry_id: e.entryId, quote: e.quote })));
}

/**
 * The entries the evidence quotes: part_suggestions.evidence_entry_ids, the id link an entry delete
 * finds the suggestion by once the evidence is sealed-only (GOO-1036). While the plaintext evidence
 * exists the fill trigger derives the same list; written here for the writes that will have none.
 */
function evidenceEntryIds(s: StoredSuggestion): string[] {
  return [...new Set(s.evidence.map((e) => e.entryId))].sort();
}

async function writeDraft(
  tx: any,
  owner: string,
  runId: string,
  batch: ImportBatch,
  entryId: string,
  draft: PartSuggestionDraft,
  existingPartId: string | null,
  keys: NameKeys,
): Promise<void> {
  // By the run's blind index (part_suggestions_run_name_bidx_key) or, until step 15 drops it, the
  // plaintext canonical name: rows the sealer has not reached have no index yet.
  const sealed: SuggestionRow[] = await tx`
    select id, status, name, name_enc, canonical_name, role_category, description, description_enc,
           triggers, triggers_enc, beliefs, beliefs_enc, confidence, evidence, evidence_enc,
           existing_part_id, resolved_part_id
      from public.part_suggestions where run_id = ${runId}
       and (canonical_name = ${draft.canonicalName}
            or name_bidx = any(array(select decode(h, 'hex') from unnest(${bidxHexes(keys, draft.name)}::text[]) h)))
     order by (canonical_name = ${draft.canonicalName}) desc
     limit 1
       for update
  `;
  // The plaintext columns below merge over the STORED PLAINTEXT only: decision 031 never derives
  // plaintext from a decrypted value (no-plaintext-derived-output). The plaintext change makes the
  // seal guard null the stale sealed copies, and the sealer redoes them from this plaintext. A
  // same-statement sealed merge belongs to the sealed write forms (GOO-1121), before step 15.
  const row: SuggestionRow | undefined = sealed[0];
  if (row?.status === "confirmed") return linkToConfirmed(tx, owner, entryId, row, draft, keys);
  // Dismissed: the user said no to this name, and a later entry does not reopen it.
  if (row && row.status !== "open") return;
  // A tainted draft adds the entry to the evidence and nothing of its prose; what earlier entries
  // wrote stays (GOO-1155).
  const written = withheldWhileTainted("suggest_parts") ? withoutProse(draft) : draft;
  const merged = mergeDraft(row ? toStored(row) : null, written, entryId, existingPartId);
  if (row) {
    await tx`
      update public.part_suggestions
         set role_category = ${merged.roleCategory}::public.role_category, description = ${merged.description},
             triggers = ${merged.triggers}::text[], beliefs = ${merged.beliefs}::text[],
             evidence = ${evidenceJson(merged)}::text::jsonb, evidence_entry_ids = ${evidenceEntryIds(merged)}::uuid[],
             confidence = ${merged.confidence}, existing_part_id = ${merged.existingPartId}
       where id = ${row.id} and user_id = ${owner}
    `;
    return;
  }
  await tx`
    insert into public.part_suggestions
      (user_id, run_id, source_kind, name, canonical_name, role_category, description, triggers, beliefs,
       evidence, evidence_entry_ids, confidence, existing_part_id)
    values (${owner}, ${runId}, ${batch.sourceKind}, ${merged.name}, ${merged.canonicalName},
            ${merged.roleCategory}::public.role_category, ${merged.description}, ${merged.triggers}::text[],
            ${merged.beliefs}::text[], ${evidenceJson(merged)}::text::jsonb, ${evidenceEntryIds(merged)}::uuid[],
            ${merged.confidence}, ${merged.existingPartId})
  `;
}

/**
 * reconcile_part_v2 for the confirmed part (decision 031 step 10, GOO-1031): its stored plaintext
 * name for the plaintext canonical arm, and the opened name's blind index under every live key
 * version for the sealed one, so either finds this part. The sealed half is null while `keys` is
 * off, which makes it reconcile_part. Its current role, too: the user confirmed a part, not this
 * entry's reading of its role. A tainted run's quote is written sealed-only (GOO-1155): its
 * plaintext null, its sealed copy alone, and neither without keys.
 */
async function reconcileConfirmed(
  tx: any,
  owner: string,
  entryId: string,
  part: ConfirmedPart,
  draft: PartSuggestionDraft,
  keys: NameKeys,
  tainted: boolean,
): Promise<{ entry_part_id: string; name_enc: Uint8Array | null } | undefined> {
  // A bytea[] binds as hex text, as the sealer binds alias_bidx.
  const bidxs = keys.bidxs("parts.name", part.name).map((b) => b.toString("hex"));
  const rows = await tx`
    select entry_part_id, name_enc from public.reconcile_part_v2(
      ${owner}::uuid, ${entryId}::uuid, ${part.plain_name}, ${part.role_category}::public.role_category,
      null, null, ${tainted ? null : draft.quote}, null,
      ${keys.version}::int, ${keys.bidx("parts.name", part.name)}::bytea,
      array(select decode(h, 'hex') from unnest(${bidxs}::text[]) h),
      ${keys.sealText(PART_NAME_FIELD, part.name)}::bytea, null,
      ${keys.sealText(ENTRY_PART_QUOTE_FIELD, draft.quote)}::bytea,
      ${keys.sealText(PART_ALIASES_FIELD, "[]")}::bytea
    )
  `;
  return rows[0];
}

/**
 * entry_parts.name's sealed copy. SQL copied the stored part name into the plaintext; it cannot
 * copy name_enc, whose AAD binds the column, so the worker reseals the opened part name. Skipped
 * when the part's name is not sealed, and for a row already sealed or under another key version;
 * the sealer covers what this skips.
 */
async function sealEntryPartName(
  tx: any,
  owner: string,
  linked: { entry_part_id: string; name_enc: Uint8Array | null },
  keys: NameKeys,
): Promise<void> {
  if (linked.name_enc === null || keys.version === null) return;
  // Resealing under another column is no prompt read: it never marks the taint scope (GOO-1146).
  const opener = await openerFor(owner, [linked.name_enc], { ...keys.openerDeps, taints: false });
  const sealed = keys.sealText(ENTRY_PART_NAME_FIELD, opener.text(PART_NAME_FIELD, linked.name_enc, null));
  if (sealed === null) return;
  await tx`
    update public.entry_parts set name_enc = ${sealed}::bytea, key_version = ${keys.version}::int
     where id = ${linked.entry_part_id}::uuid and user_id = ${owner}::uuid and name_enc is null
       and (key_version is null or key_version = ${keys.version}::int)
  `;
}

/**
 * The entry's triggers and beliefs join the part's (GOO-1127). SQL unions the plaintext lists
 * with union_capped_text; in the same statement the worker writes the sealed copies, its exact
 * twin (names/union-capped.ts) over the opened stored lists, so the two stay one value. Only
 * under the part's own key version: otherwise the plaintext is written alone, rule A takes down
 * the stale copies and the sealer reseals the row. Then the two are compared, and a sealed copy
 * that disagrees is nulled for the sealer (sealing/dual-verify.ts).
 *
 * A sealed-only list (GOO-1146 B2b: plaintext null, sealed copy set) keeps its plaintext null; the
 * union goes to its sealed copy alone, and not at all off the part's key version. SQL's union over
 * the null would otherwise be the draft alone, and rule A would delete the sealed copy.
 *
 * In a tainted run the draft's lists are model output from a prompt that showed opened names, so
 * they go to the sealed copies alone (unionListsSealedOnly, GOO-1155).
 */
async function unionLists(
  tx: any,
  owner: string,
  part: ConfirmedPart,
  draft: PartSuggestionDraft,
  keys: NameKeys,
): Promise<void> {
  if (isTainted()) return unionListsSealedOnly(tx, owner, part, draft, keys);
  const sealable = keys.version !== null && part.key_version === keys.version;
  const sealList = (field: typeof PART_TRIGGERS_FIELD | typeof PART_BELIEFS_FIELD, base: string[], add: string[]) =>
    sealable ? keys.sealText(field, JSON.stringify(unionCappedText(base, add, PART_LIST_CAP))) : null;
  const triggersEnc = sealList(PART_TRIGGERS_FIELD, part.triggers ?? [], draft.triggers);
  const beliefsEnc = sealList(PART_BELIEFS_FIELD, part.beliefs ?? [], draft.beliefs);
  await tx`
    update public.parts
       set triggers = case when triggers is null and triggers_enc is not null then null
                           else public.union_capped_text(triggers, ${draft.triggers}::text[], ${PART_LIST_CAP}) end,
           beliefs = case when beliefs is null and beliefs_enc is not null then null
                          else public.union_capped_text(beliefs, ${draft.beliefs}::text[], ${PART_LIST_CAP}) end,
           triggers_enc = case when key_version = ${keys.version}::int
                               then coalesce(${triggersEnc}::bytea, triggers_enc) else triggers_enc end,
           beliefs_enc = case when key_version = ${keys.version}::int
                              then coalesce(${beliefsEnc}::bytea, beliefs_enc) else beliefs_enc end,
           updated_at = now()
     where id = ${part.id} and user_id = ${owner}
  `;
  if (sealable) await verifyAndRepair(tx, owner, "parts", part.id, ["triggers", "beliefs"], keys.openerDeps);
}

/**
 * A tainted run's union (GOO-1155): each list the draft adds an item to is written sealed-only, its
 * plaintext null and its sealed copy the union over the opened list, under the part's key version or
 * onto a part under none (rule C), as the other prose sites write (sealing/sealed-only.ts). A list
 * the draft adds nothing to is left as it is, in plaintext if it was. Without keys, or on a part
 * under another version, nothing is written (`tainted_withheld:suggest_parts_lists`): the draft's
 * lists are left, as a sealed-only list that did not open is.
 */
async function unionListsSealedOnly(
  tx: any,
  owner: string,
  part: ConfirmedPart,
  draft: PartSuggestionDraft,
  keys: NameKeys,
): Promise<void> {
  const grown: Record<string, string[]> = {};
  for (const column of ["triggers", "beliefs"] as const) {
    const base = unionCappedText(part[column] ?? [], [], PART_LIST_CAP);
    const union = unionCappedText(base, draft[column], PART_LIST_CAP);
    if (union.length > base.length) grown[column] = union;
  }
  if (Object.keys(grown).length === 0) return;
  const version = keys.version;
  if (version === null || (part.key_version !== null && part.key_version !== version)) {
    withheldWhileTainted("suggest_parts_lists");
    return;
  }
  await tx`
    update public.parts set ${tx(sealedOnlyColumns(keys, "parts", grown))}, updated_at = now()
     where id = ${part.id} ${versionGuard(tx, owner, version)}
  `;
}

/**
 * The user confirmed this name while the batch was still running, and a later entry names it
 * too. The user has already agreed to the part, so the entry is linked to it the way confirm
 * links its evidence: through reconcile_part_v2, so frequency, first_seen and last_seen take this
 * entry's date. Its lists join the part's and its quote joins the suggestion's evidence.
 * Nothing happens when the part has been deleted since, or when this entry is already linked. In a
 * tainted run the quote and lists are sealed-only, and the evidence takes no quote (GOO-1155).
 */
async function linkToConfirmed(
  tx: any,
  owner: string,
  entryId: string,
  row: SuggestionRow,
  draft: PartSuggestionDraft,
  keys: NameKeys,
): Promise<void> {
  if (row.resolved_part_id === null) return;
  type Sealed = { name_enc: Uint8Array | null; triggers_enc: Uint8Array | null; beliefs_enc: Uint8Array | null };
  const parts: (ConfirmedPart & Sealed)[] = await tx`
    select id, name, name as plain_name, name_enc, role_category, key_version, triggers, triggers_enc, beliefs, beliefs_enc
      from public.parts where id = ${row.resolved_part_id} and user_id = ${owner}
  `;
  const opened = await openRows(owner, parts, CONFIRMED_PART_FIELDS, keys.openerDeps);
  const part = opened.rows[0];
  if (!part) return;
  // A sealed-only list that did not open would be resealed as the draft alone: then the lists are
  // left. Only the lists' own open counts, read alone (no taint mark: the read above made it), so a
  // name that did not open does not stop them; nor does a list with a plaintext copy, which the
  // union reads as before.
  const raw = parts[0]!;
  const sealedOnlyList = (raw.triggers === null && raw.triggers_enc !== null) || (raw.beliefs === null && raw.beliefs_enc !== null);
  const listsOpened =
    !sealedOnlyList ||
    (await openRows(owner, parts, CONFIRMED_LISTS, { ...keys.openerDeps, taints: false })).unopened[0] !== true;
  const linked = await tx`
    select 1 from public.entry_parts where entry_id = ${entryId} and part_id = ${part.id}
  `;
  if (linked.length > 0) return;
  // After every read of the part: one that showed what its plaintext does not hold counts too.
  const tainted = isTainted();
  const reconciled = await reconcileConfirmed(tx, owner, entryId, part, draft, keys, tainted);
  if (reconciled) await sealEntryPartName(tx, owner, reconciled, keys);
  if (listsOpened) await unionLists(tx, owner, part, draft, keys);
  const merged = mergeDraft(toStored(row), tainted ? withoutProse(draft) : draft, entryId, row.existing_part_id);
  await tx`
    update public.part_suggestions
       set evidence = ${evidenceJson(merged)}::text::jsonb, evidence_entry_ids = ${evidenceEntryIds(merged)}::uuid[]
     where id = ${row.id} and user_id = ${owner}
  `;
}

/**
 * The name part_suggestions may take for a draft (GOO-1146), or null to skip it. Checked as the
 * model wrote it, whole: the parser's 60-character cut of a copied opened name matches no form of
 * it. An echo becomes the part's stored name, skipped when that is past the column's 60
 * characters (the CHECK would roll back every suggestion of the entry, and a cut would be no
 * part's name). New output is written as parsed.
 */
function writtenSuggestionName(draft: PartSuggestionDraft, echoes: readonly EchoSource[]): string | null {
  const model = draft.modelName ?? draft.name;
  const written = writtenNameFor("suggest_parts", model, echoes);
  if (written === null) return null;
  if (written !== model) return fitsSuggestionName(written);
  if (draft.modelName === undefined) return draft.name;
  // The cut itself may land on an opened name: checked too, and its stored name bounded the same.
  const cut = writtenNameFor("suggest_parts", draft.name, echoes);
  return cut === null || cut === draft.name ? cut : fitsSuggestionName(cut);
}

/** A stored name part_suggestions.name can hold (char_length, as its CHECK counts), else null. */
function fitsSuggestionName(name: string): string | null {
  return [...name].length <= SUGGESTION_LIMITS.maxNameChars ? name : null;
}

/**
 * The owner's parts as they stand, for the echo check, or none when the keys fail for now. The
 * prompt's own read (Settlement.promptParts) already holds every part the model could be shown,
 * opened beside stored, so the check still covers what it saw. Throwing instead would lose the
 * entry's suggestions for good: post-enrichment retires its message whatever the stage did.
 */
// biome-ignore lint/suspicious/noExplicitAny: postgres.js' transaction has no exported type.
async function currentPartEchoes(tx: any, owner: string, keys: NameKeys): Promise<EchoSource[]> {
  try {
    return await loadPartEchoSources(tx, owner, keys.openerDeps);
  } catch (e) {
    if (!(e instanceof SealingKeysUnavailableError)) throw e;
    return [];
  }
}

async function settle(
  ctx: StageContext,
  batch: ImportBatch,
  settlement: Settlement,
  nameKeysDeps: NameKeysDeps = {},
): Promise<void> {
  const generation = ctx.deliveryGeneration ?? null;
  // GOO-1120, GOO-1031: the parts and suggestions read below are sealed, and a confirmed part's
  // link writes sealed values. The keys load here, before the account lock, so no DynamoDB/KMS
  // wait holds it (sealing/name-keys.ts). Should a claim have moved the entry meanwhile, the new
  // owner's values fall back to their plaintext and nothing is sealed (NameKeys.forOwner).
  const userKeys = await loadNameKeys(ctx.userId, nameKeysDeps);
  try {
    await writeUnderEntryOwner(ctx.entryId, ctx.userId, undefined, async (tx, owner) => {
      const keys = userKeys.forOwner(owner);
      // A reanalysis that started meanwhile owns the entry now; its own delivery settles it.
      if (generation !== null) {
        const newer = await tx`
          select 1 from public.pipeline_jobs where entry_id = ${ctx.entryId} and attempt <> ${generation}::int
        `;
        if (newer.length > 0) return;
      }
      await tx`
        insert into public.part_suggestion_runs (user_id, source_kind, import_id, entry_count, extractor_version)
        values (${owner}, ${batch.sourceKind}, ${batch.importId}, ${batch.entryCount}, ${EXTRACTOR_VERSION})
        on conflict (import_id) do nothing
      `;
      const runs: { id: string; dismissed: boolean }[] = await tx`
        select id, dismissed_at is not null as dismissed from public.part_suggestion_runs where import_id = ${batch.importId}
      `;
      const run = runs[0];
      if (!run) return;
      // Settled already, unless as 'failed': that entry's text was never read, so this delivery
      // replaces the row below.
      const done = await tx`
        select 1 from public.part_suggestion_run_entries
         where run_id = ${run.id} and entry_id = ${ctx.entryId} and outcome <> 'failed'
      `;
      if (done.length > 0) return;

      // Dismissed while the model was answering: the user has closed the batch, so take nothing.
      const outcome: SuggestionOutcome = run.dismissed && settlement.outcome === "suggested" ? "skipped" : settlement.outcome;
      if (outcome === "suggested") {
        // Matched under the owner re-read above, not ctx.userId: a claim during the model call
        // moved the parts with the entry.
        const parts: KnownPart[] = (await loadParts(tx, owner, MATCH_PARTS, keys.openerDeps)).map((p) => ({
          id: p.id,
          // Over the opened name, with the SQL-parity canonicalizer (GOO-1129): the stored
          // canonical_name is dropped at step 15.
          canonicalName: canonicalizeName(p.name),
          aliases: p.name_aliases ?? [],
        }));
        // The parts as they stand, then what the prompt could show (GOO-1146): a name echoing an
        // opened one is written as that part's stored name, and its canonical is the stored
        // name's, so a later echo finds the same row. The part is matched over the opened name.
        const echoes = [...(await currentPartEchoes(tx, owner, keys)), ...(settlement.promptParts ?? [])];
        for (const draft of settlement.drafts) {
          const name = writtenSuggestionName(draft, echoes);
          if (name === null) continue;
          const canonicalName = canonicalizeName(name);
          if (canonicalName === "") continue;
          // Over the opened name the model gave, whole, first; then the stored one it maps to,
          // which is what the match roster holds when its keys failed and it read the plaintext.
          const modelCanonical = canonicalizeName(draft.modelName ?? draft.name);
          const existingPartId = matchExistingPart(modelCanonical, parts) ?? matchExistingPart(canonicalName, parts);
          await writeDraft(tx, owner, run.id, batch, ctx.entryId, { ...draft, name, canonicalName }, existingPartId, keys);
        }
      }
      await tx`
        insert into public.part_suggestion_run_entries (run_id, entry_id, user_id, outcome)
        values (${run.id}, ${ctx.entryId}, ${owner}, ${outcome})
        on conflict (run_id, entry_id) do update
          set outcome = excluded.outcome, created_at = now()
          where part_suggestion_run_entries.outcome = 'failed'
      `;
    }, ctx.contentEpoch);
  } finally {
    userKeys.release();
  }
}

/**
 * The stage threw after it knew its batch: a lock timeout, a dropped connection, a failed insert.
 * post-enrichment retires the message anyway, so an entry left unsettled here would hold its
 * batch at 'pending' for good. Settle it as 'failed' in a fresh transaction (the failed one rolled
 * back, so no draft of it survives), then let the original error go on to post-enrichment's log.
 * If this write fails too, the database is unreachable and the batch stays pending, which the view
 * documents.
 */
async function settleAfterThrow(ctx: StageContext, batch: ImportBatch, err: unknown): Promise<never> {
  console.warn("suggest-parts: stage failed; settling the entry as failed", {
    code: "part_suggestions_stage_failed",
    entryId: ctx.entryId,
    importId: batch.importId,
    error: err instanceof Error ? err.message : String(err),
  });
  try {
    // GOO-1040: unfenced on the epoch. A 'failed' settlement writes no derived text, and it is
    // what a later delivery may replace; fencing it would leave the batch pending when the
    // original error was a moved epoch (that run is re-enqueued and settles the entry again).
    await settle({ ...ctx, contentEpoch: undefined }, batch, { outcome: "failed", drafts: [] });
  } catch (settleErr) {
    console.warn("suggest-parts: could not settle the failed entry; its batch stays pending", {
      code: "part_suggestions_settle_failed",
      entryId: ctx.entryId,
      importId: batch.importId,
      error: settleErr instanceof Error ? settleErr.message : String(settleErr),
    });
  }
  throw err;
}

async function runForBatch(
  ctx: StageContext,
  batch: ImportBatch,
  openerDeps: OpenerDeps,
  nameKeysDeps: NameKeysDeps,
): Promise<void> {
  const state = await loadRunState(batch.importId, ctx.entryId);
  if (state.settled) return;
  if (state.dismissed) return settle(ctx, batch, { outcome: "skipped", drafts: [] });
  // Decided from the text, before any model call, as analyze and reflect-entry decide it.
  if (detectCrisisSignal([ctx.transcript, ctx.cleanedTranscript]).detected) {
    return settle(ctx, batch, { outcome: "crisis", drafts: [] });
  }
  await settle(ctx, batch, await extract(ctx, batch, openerDeps), nameKeysDeps);
}

/**
 * The stage's body. For tests: `openerDeps` opens the unlocked prompt read (GOO-1120), and
 * `nameKeysDeps` loads the keys the locked write opens and seals with (GOO-1031); without them it
 * follows `openerDeps.enabled` with the shared keyring.
 */
export async function runSuggestParts(
  ctx: StageContext,
  openerDeps: OpenerDeps = {},
  nameKeysDeps: NameKeysDeps = { enabled: openerDeps.enabled },
): Promise<void> {
  if (!isSuggestOnlySource(ctx.importSourceKind)) return;
  const batch = await loadBatch(ctx.entryId);
  // The batch's own class decides, not the context's copy of it.
  if (batch === null || !isSuggestOnlySource(batch.sourceKind)) return;
  try {
    await runForBatch(ctx, batch, openerDeps, nameKeysDeps);
  } catch (err) {
    await settleAfterThrow(ctx, batch, err);
  }
}

export const suggestPartsStage: Stage = {
  name: SUGGEST_PARTS_STAGE_NAME,
  run: (ctx) => runSuggestParts(ctx),
};
