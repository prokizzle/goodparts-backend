import type { sql } from "../db.ts";
import { openRows } from "../sealing/open-rows.ts";
import type { OpenerDeps } from "../sealing/opener.ts";
import { passesEvidenceGate, type ActiveInsight, type GateThresholds } from "./insight-gate.ts";

type Db = typeof sql;

/**
 * GOO-1005: the UTC day of every cited id that is this user's enriched take. The gate's only source
 * of dates: what the prompt showed, or what the model claimed, is never trusted for this. An id
 * missing from the result (an import, another user's entry, a deleted one) is neither counted nor
 * stored.
 *
 * GOO-1040: `includeDeleting` decides whether an entry under a begun delete (deleting_at set)
 * counts. A new insight never cites one (the default, synthesize-memory's gate). Re-validating an
 * existing insight does count it: begin_entry_delete can still be cancelled, and an insight
 * expired meanwhile is never carried forward again, so dropping the entry here would lose the
 * insight to a delete the user never finished. delete_entry removes every insight that cites the
 * entry it deletes, so a finished delete needs nothing from this check.
 */
export async function loadCitedDays(
  db: Db,
  userId: string,
  ids: string[],
  { includeDeleting = false }: { includeDeleting?: boolean } = {},
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db<{ id: string; day: string }[]>`
    select id, to_char((coalesce(occurred_at, created_at) at time zone 'UTC')::date, 'YYYY-MM-DD') as day
      from public.entries
     where user_id = ${userId} and status = 'enriched' and source = 'take'
       and (${includeDeleting}::boolean or deleting_at is null)
       and id = any(${ids}::uuid[])
  `;
  return new Map(rows.map((r) => [String(r.id), r.day]));
}

interface ActiveInsightRow {
  id: string;
  title: string;
  title_enc: Uint8Array | null;
  entry_ids: string[] | null;
  priority: number | null;
  created_at: Date | string;
  carried_forward_at: Date | string | null;
  read_at: Date | string;
}

/**
 * A survivor of the re-check. `title` is the opened title (the sealed copy, or the plaintext while
 * none opens): every decision (matching, dedupe, the carry-forward plan) reads it. `storedTitle` is
 * the plaintext column as stored, and is the only title a plaintext write may copy
 * (memory.key_insights): decision 031 never derives plaintext from an opened value (GOO-1120).
 */
export interface RevalidatedInsight extends ActiveInsight {
  storedTitle: string;
}

/** The active set after the re-check, and the transaction's clock (now()) it was read at. */
export interface RevalidatedInsights {
  survivors: RevalidatedInsight[];
  /** The database's now(): staleness compares against it, so the plan and the expiry agree. */
  now: Date;
}

const INSIGHT_TITLE = { title: { table: "insights", column: "title" } } as const;

const newestDay = (days: string[]): string | null => (days.length === 0 ? null : days.reduce((a, b) => (b > a ? b : a)));

/**
 * GOO-1005 keep-on-fail: re-checks the user's ACTIVE insights against the full evidence gate,
 * expires every one that fails, and returns the survivors for key_insights. GOO-1007: every write
 * that stores a reflection runs this, not only keep-on-fail, because unmatched active insights are
 * no longer deleted by the next passing run; the survivors (with their evidence, their created_at
 * and last carry-forward, and their newest cited day) are what matchCarryForward pairs against.
 *
 * The SQL backstop only enforces the looser `INSIGHT_GATE.backstop` floor, so an insight an old
 * worker wrote between the migration and the redeploy could pass it and then survive forever.
 * Run inside the write transaction, after the account lock (entryStillOwned's
 * lock_account_for_write) and the per-user insights lock, so no concurrent run can insert between
 * this read and the expiry, and no part rename or merge can expire a survivor the caller's
 * key_insights then names: see the comment in the body.
 * Expires, never deletes: the row and its evidence stay for audit. Already-expired insights are
 * neither read nor touched, so an insight expired for any reason (a part rename, the floor) can
 * never be carried forward again. Survivors keep the read's order: newest created_at first, then
 * highest priority.
 *
 * GOO-1006: `expiredAt` dates the expiry instead of now(). The synthesize stage passes its stats
 * read instant when its cadence stamp recorded that instant, so an expiry this run made is not
 * "after the last run" and does not fire the insights_expired override on the next upload; it
 * passes null (now()) when a newer run's stamp was kept. Either way an expiry is never dated before
 * the insight's created_at: an insight a later-read run wrote cannot have expired before it existed.
 *
 * GOO-1120: the titles are read with their sealed copies and opened (`openerDeps` for tests).
 * Each survivor also carries its stored plaintext title (`storedTitle`), for key_insights.
 */
export async function revalidateActiveInsights(
  db: Db,
  userId: string,
  thresholds: GateThresholds,
  expiredAt: string | null = null,
  openerDeps: OpenerDeps = {},
): Promise<RevalidatedInsights> {
  // GOO-1007: no row lock is needed. The only other writer of a user's insights outside this
  // transaction is expire_insights_naming, reached through the parts rename and delete triggers,
  // and every path that renames or deletes a part (rename_part, merge_parts, undo_merge,
  // claim_anonymous_data, delete_app_data, delete_account) takes lock_account_for_write(uid)
  // first. The writer holds that same lock from its entry fence (entryStillOwned) to commit, so a
  // rename either commits before this read or waits for this transaction's commit: key_insights
  // names the active set as committed. Clients hold no UPDATE or DELETE on public.parts. A row
  // lock here would add nothing on those paths, and only widen the lock set.
  const read = await db<ActiveInsightRow[]>`
    select i.id, i.title, i.title_enc, i.priority, i.created_at, i.carried_forward_at, now() as read_at,
           coalesce(array_agg(ie.entry_id::text) filter (where ie.entry_id is not null), '{}') as entry_ids
      from public.insights i left join public.insight_entries ie on ie.insight_id = i.id
     where i.user_id = ${userId} and (i.expires_at is null or i.expires_at > now())
     group by i.id
     order by i.created_at desc, i.priority desc
  `;
  if (read.length === 0) return { survivors: [], now: new Date() };
  const { rows: active } = await openRows(userId, read, INSIGHT_TITLE, openerDeps);

  const cited = [...new Set(active.flatMap((row) => row.entry_ids ?? []))];
  // An entry under a begun delete still counts: see loadCitedDays.
  const days = await loadCitedDays(db, userId, cited, { includeDeleting: true });
  const survivors: RevalidatedInsight[] = [];
  const failing: string[] = [];
  // openRows keeps the read's order, so read[i] is the stored row active[i] was opened from.
  for (const [i, row] of active.entries()) {
    // A title that did not open and has no plaintext (a sealed-only one with sealing off or its key
    // unloadable; GOO-1146 B3) cannot be matched or named: it is left as it is, out of the plan.
    if (typeof row.title !== "string") continue;
    const evidence = (row.entry_ids ?? []).filter((id) => days.has(id)).map((id) => ({ id, day: days.get(id)! }));
    if (!passesEvidenceGate(evidence, thresholds).ok) {
      failing.push(String(row.id));
      continue;
    }
    survivors.push({
      id: String(row.id),
      title: row.title,
      storedTitle: read[i]!.title,
      entryIds: row.entry_ids ?? [],
      priority: row.priority ?? 0,
      createdAt: new Date(row.created_at),
      carriedForwardAt: row.carried_forward_at === null ? null : new Date(row.carried_forward_at),
      newestEvidenceDay: newestDay(evidence.map((e) => e.day)),
    });
  }

  if (failing.length > 0) {
    await db`
      update public.insights set expires_at = greatest(coalesce(${expiredAt}::text::timestamptz, now()), created_at)
       where user_id = ${userId} and id = any(${failing}::uuid[])
         and (expires_at is null or expires_at > now())
    `;
  }
  return { survivors, now: new Date(active[0]!.read_at) };
}
