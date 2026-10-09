// Re-checking the evidence the app selected (GOO-788), in either of the two request modes.
//
// INLINE (GOO-1033, decision 031 step 12): the app sends each record's text, and
// verifyInlineEvidence applies the same reader rules to it with no I/O at all, so this function
// needs no content-column read once those columns are encrypted. Its one read, GOO-1040's
// deleteBegun, selects entries ids alone. Every id is still the app's own selection, and the
// app's answer gate rejects any cite outside the ids it sent.
//
// LEGACY (ids only; shipped OTA bundles send it until GOO-1036 removes this path): verifyEvidence
// reads each record from its table, as below. Every content-table read is marked
// `// GOO-1036: remove`.
//
// The app's keyword selection is authoritative for WHICH records back an answer: its answer gate
// rejects any cite outside the ids it sent. The server's job is to confirm each id belongs to the
// caller, is of the kind claimed, and passes GOO-789's reader contract, then to compose from the
// survivors only. An id that fails is dropped without comment; too few surviving entries is thin.
//
// Every read of user data goes through the USER client (anon key plus the caller's JWT), so RLS
// scopes it to the caller, and each query also names the uid. The service-role client reads only
// entry_imports, which the app has no grant for (decision 031), and it names the uid too.
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  type InlineEvidenceItem,
  isRecallProvenance,
  mentionRecallKind,
  RECALL_MIN_ENTRY_EVIDENCE,
  type RecallEvidenceClaim,
  type RecallKind,
} from './contract.ts';

/** One verified record, as the model sees it. Text fields only; no dates, no counts. */
export interface RecallRecord {
  id: string;
  kind: RecallKind;
  summary?: string;
  name?: string;
  themes?: string[];
}

export type VerifiedEvidence =
  | { ok: true; records: RecallRecord[]; entryIds: Set<string>; withheldNames: string[] }
  | { ok: false; reason: 'thin' | 'lookup_failed' };

interface EntryRow {
  id: string;
  summary: string | null;
  themes: string[] | null;
  source: string | null;
  import_id: string | null;
}

interface ImportRow {
  id: string;
  source_kind: string | null;
}

interface PartRow {
  id: string;
  name: string;
  role_category: string | null;
  summary: string | null;
}

interface PersonRow {
  id: string;
  name: string;
  kind: string | null;
}

class LookupFailed extends Error {}

function rows<T>(result: { data: unknown; error: unknown }): T[] {
  if (result.error) throw new LookupFailed();
  return Array.isArray(result.data) ? (result.data as T[]) : [];
}

function idsOf(claims: readonly RecallEvidenceClaim[], kinds: readonly RecallKind[]): string[] {
  return claims.filter((claim) => kinds.includes(claim.kind)).map((claim) => claim.id);
}

async function readEntries(
  user: SupabaseClient,
  admin: SupabaseClient,
  uid: string,
  ids: string[],
): Promise<Map<string, RecallRecord>> {
  const entries = rows<EntryRow>(
    // GOO-1036: remove
    await user
      .from('entries')
      .select('id, summary, themes, source, import_id')
      .eq('user_id', uid)
      .in('id', ids)
      .eq('status', 'enriched')
      // GOO-1040: an entry under a begun delete is on its way out; its summary goes to no model.
      .is('deleting_at', null)
      .not('summary', 'is', null),
  );
  const importIds = [...new Set(entries.map((e) => e.import_id).filter((id): id is string => !!id))];
  const kinds = new Map<string, string | null>();
  if (importIds.length > 0) {
    const imports = rows<ImportRow>(
      // GOO-1036: remove
      await admin.from('entry_imports').select('id, source_kind').eq('user_id', uid).in('id', importIds),
    );
    for (const row of imports) kinds.set(row.id, row.source_kind);
  }
  const out = new Map<string, RecallRecord>();
  for (const entry of entries) {
    // The worker reader's `coalesce(i.source_kind, e.source)`: an import with no entry_imports
    // row falls back to the entry's own source.
    const provenance = (entry.import_id ? kinds.get(entry.import_id) : null) ?? entry.source;
    if (!isRecallProvenance(provenance) || typeof entry.summary !== 'string') continue;
    if (entry.summary.trim() === '') continue;
    out.set(entry.id, {
      id: entry.id,
      kind: 'entry',
      summary: entry.summary,
      themes: Array.isArray(entry.themes) ? entry.themes.filter((t) => typeof t === 'string') : [],
    });
  }
  return out;
}

/**
 * Parts, minus every EXILE whatever its consent. Depth consent (GOO-711) covers exile-forward
 * reflection; reusing it to admit an exile into recall would stretch reviewed consent copy.
 */
async function readParts(user: SupabaseClient, uid: string, ids: string[]): Promise<Map<string, RecallRecord>> {
  const out = new Map<string, RecallRecord>();
  if (ids.length === 0) return out;
  const parts = rows<PartRow>(
    // GOO-1036: remove
    await user.from('parts').select('id, name, role_category, summary').eq('user_id', uid).in('id', ids),
  );
  for (const part of parts) {
    if (isExile(part.role_category)) continue;
    const summary = typeof part.summary === 'string' && part.summary.trim() ? part.summary : undefined;
    out.set(part.id, { id: part.id, kind: 'part', name: part.name, ...(summary ? { summary } : {}) });
  }
  return out;
}

/**
 * The names of the caller's EXILE parts, which no answer may carry (checkComposedAnswer). Read
 * whole and filtered here, in any letter case, as readParts filters: a user has few parts.
 */
async function readWithheldNames(user: SupabaseClient, uid: string): Promise<string[]> {
  const parts = rows<Pick<PartRow, 'name' | 'role_category'>>(
    // GOO-1036: remove
    await user.from('parts').select('name, role_category').eq('user_id', uid),
  );
  return parts
    .filter((part) => isExile(part.role_category) && typeof part.name === 'string')
    .map((part) => part.name);
}

/** Mentions live in `persons`, whose `kind` is a mention_kind; mapped as the app maps it. */
async function readMentions(user: SupabaseClient, uid: string, ids: string[]): Promise<Map<string, RecallRecord>> {
  const out = new Map<string, RecallRecord>();
  if (ids.length === 0) return out;
  const persons = rows<PersonRow>(
    // GOO-1036: remove
    await user.from('persons').select('id, name, kind').eq('user_id', uid).in('id', ids),
  );
  for (const person of persons) {
    out.set(person.id, { id: person.id, kind: mentionRecallKind(person.kind), name: person.name });
  }
  return out;
}

/**
 * GOO-1040 (decision 032, option b): whether a single-entry delete is begun on the caller's account
 * (any entry with deleting_at set). Every record here is model-derived text (summaries, themes), and
 * which records a doomed entry fed is not readable from here (delete_entry's entry_part_unlinks has
 * no client grant), so while one is begun nothing is sent: the answer is thin, as for no usable
 * evidence, and the worker does no model work for the account either. An id-only read, so the
 * inline path still reads no content column.
 */
async function deleteBegun(user: SupabaseClient, uid: string): Promise<boolean> {
  const result = await user.from('entries').select('id').eq('user_id', uid).not('deleting_at', 'is', null);
  return rows<{ id: string }>(result).length > 0;
}

/** Whether a part's role category withholds it: EXILE, in any letter case. */
function isExile(roleCategory: string | null | undefined): boolean {
  return (roleCategory ?? '').toUpperCase() === 'EXILE';
}

/** One inline item as the record the model sees, or undefined when a reader rule drops it. */
function inlineRecord(item: InlineEvidenceItem): RecallRecord | undefined {
  if (item.kind === 'entry') {
    if (!isRecallProvenance(item.provenance) || item.summary.trim() === '') return undefined;
    return { id: item.id, kind: 'entry', summary: item.summary, themes: item.themes ?? [] };
  }
  if (item.kind === 'part') {
    if (isExile(item.roleCategory)) return undefined;
    const summary = typeof item.summary === 'string' && item.summary.trim() ? item.summary : undefined;
    return { id: item.id, kind: 'part', name: item.name, ...(summary ? { summary } : {}) };
  }
  return { id: item.id, kind: item.kind, name: item.name };
}

/**
 * The inline evidence that survives, in the order it was sent, with the same rules and the same
 * record shape as verifyEvidence: an entry needs a recall provenance and a non-blank summary, an
 * EXILE part is dropped and its name joins the withheld names, and too few surviving entries is
 * thin. Pure: it reads nothing.
 */
export function verifyInlineEvidence(
  items: readonly InlineEvidenceItem[],
  requestWithheldNames: readonly string[],
): VerifiedEvidence {
  const exileNames = items
    .filter((item) => item.kind === 'part' && isExile(item.roleCategory))
    .map((item) => (item as { name: string }).name);
  const records = items.map(inlineRecord).filter((record): record is RecallRecord => record !== undefined);
  const entryIds = new Set(records.filter((r) => r.kind === 'entry').map((r) => r.id));
  if (entryIds.size < RECALL_MIN_ENTRY_EVIDENCE) return { ok: false, reason: 'thin' };
  return { ok: true, records, entryIds, withheldNames: [...requestWithheldNames, ...exileNames] };
}

/**
 * The inline evidence that survives, after GOO-1040's id-only read of the caller's begun deletes: a
 * copy cached on a device before the delete began must not reach the model. A failed read is
 * lookup_failed, as on the legacy path.
 */
export async function verifyInlineEvidenceLive(
  user: SupabaseClient,
  uid: string,
  items: readonly InlineEvidenceItem[],
  requestWithheldNames: readonly string[],
): Promise<VerifiedEvidence> {
  try {
    if (await deleteBegun(user, uid)) return { ok: false, reason: 'thin' };
  } catch (error) {
    if (error instanceof LookupFailed) return { ok: false, reason: 'lookup_failed' };
    throw error;
  }
  return verifyInlineEvidence(items, requestWithheldNames);
}

/**
 * The claimed evidence that survives, in the order it was claimed. Each id is looked up only in
 * the table for its claimed kind, and a record whose actual kind differs is dropped, so a spoofed
 * kind never reaches the model.
 */
// GOO-1036: remove (the legacy, ids-only path)
export async function verifyEvidence(
  user: SupabaseClient,
  admin: SupabaseClient,
  uid: string,
  claims: readonly RecallEvidenceClaim[],
): Promise<VerifiedEvidence> {
  try {
    // GOO-1040: before any content read. Under a begun delete nothing is sent (deleteBegun).
    if (await deleteBegun(user, uid)) return { ok: false, reason: 'thin' };
    const [entries, parts, mentions, withheldNames] = await Promise.all([
      readEntries(user, admin, uid, idsOf(claims, ['entry'])),
      readParts(user, uid, idsOf(claims, ['part'])),
      readMentions(user, uid, idsOf(claims, ['person', 'situation'])),
      readWithheldNames(user, uid),
    ]);
    const found = (claim: RecallEvidenceClaim): RecallRecord | undefined => {
      const record = claim.kind === 'entry'
        ? entries.get(claim.id)
        : claim.kind === 'part'
        ? parts.get(claim.id)
        : mentions.get(claim.id);
      return record && record.kind === claim.kind ? record : undefined;
    };
    const records = claims.map(found).filter((record): record is RecallRecord => record !== undefined);
    const entryIds = new Set(records.filter((r) => r.kind === 'entry').map((r) => r.id));
    if (entryIds.size < RECALL_MIN_ENTRY_EVIDENCE) return { ok: false, reason: 'thin' };
    return { ok: true, records, entryIds, withheldNames };
  } catch {
    return { ok: false, reason: 'lookup_failed' };
  }
}
