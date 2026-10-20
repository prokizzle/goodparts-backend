import type { sql } from "../db.ts";
import type { NameKeys } from "../sealing/name-keys.ts";
import { sealedOnlyColumns } from "../sealing/sealed-only.ts";
import type { CarryForwardPlan } from "./insight-gate.ts";

type Db = typeof sql;

/** One passing insight, ready to store: prose tokenized, style resolved, evidence verified. */
export interface InsightWrite {
  type: string;
  title: string;
  body: string;
  detailBody: string | null;
  icon: string;
  accent: string;
  priority: number;
  /** Verified citations: every one is this user's enriched take (the gate counted only these). */
  evidenceIds: string[];
  partIds: string[];
}

/**
 * GOO-1007: the titles the write leaves active, for memory.key_insights: the stored passing insights
 * in the model's order (a refreshed row under its new title), then the untouched survivors in their
 * read order (newest first). Expired and skipped insights are not named.
 *
 * GOO-1120: a kept survivor is named by its stored plaintext title (`storedTitle`), never by the
 * opened one the plan was matched on: key_insights is a plaintext column, and decision 031 never
 * copies an opened value into one. A stored passing insight's title is this run's model output.
 */
export function activeTitlesAfter(
  plan: CarryForwardPlan,
  survivors: ReadonlyArray<{ readonly id: string; readonly storedTitle: string }>,
  passing: ReadonlyArray<{ title: string }>,
): string[] {
  const stored = new Set([...plan.update.map((u) => u.passingIndex), ...plan.insert]);
  const keep = new Set(plan.keep);
  return [
    ...passing.filter((_, i) => stored.has(i)).map((p) => p.title),
    ...survivors.filter((s) => keep.has(s.id)).map((s) => s.storedTitle),
  ];
}

/**
 * GOO-1007: applies a matchCarryForward plan inside the synthesize write transaction, after the
 * per-user advisory lock. `writes[i]` is the passing insight at plan index i.
 *
 *  - update: the row keeps id, created_at, is_read and expires_at; every model-written column is
 *    refreshed and carried_forward_at = now(). The transaction holds the account lock
 *    (lock_account_for_write, from the entry fence) that every part rename and merge takes before
 *    its expire_insights_naming, so no rename expires a refreshed or kept row in between;
 *    key_insights (computed from the plan) names the active set as committed. A rename that
 *    commits after this one can still expire a named row, and key_insights names it until the
 *    next run. As a second guard, only a row still active is refreshed; otherwise the passing
 *    insight is inserted as a new row under the same title. Evidence is replaced INSERT FIRST, then the citations no longer made are deleted: migration 20261008000020's AFTER DELETE trigger
 *    re-checks the floor over what remains, and deleting first would drop the row below it for a
 *    statement and expire it. insight_parts has no trigger and is replaced outright.
 *  - insert: a new row, unread, stamped carried_forward_at = now() (so the stamp always means
 *    "when a run last wrote this content"); the deferred commit-time floor check still applies.
 *  - expire: expires_at = now(), only rows still active, never a delete. now() is later than the
 *    synthesized_at this run stamps (its stats read, GOO-1006), but a plan is applied only when an
 *    insight passed and it always leaves that insight active, so the cadence's insights_expired
 *    override (0 active AND an expiry after synthesized_at) cannot fire on these expiries.
 */
export async function applyCarryForward(
  db: Db,
  userId: string,
  plan: CarryForwardPlan,
  writes: ReadonlyArray<InsightWrite>,
  sealed: NameKeys | null = null,
): Promise<void> {
  for (const { activeId, passingIndex } of plan.update) {
    await refreshInsight(db, userId, activeId, writes[passingIndex]!, sealed);
  }
  for (const index of plan.insert) {
    await insertInsight(db, userId, writes[index]!, sealed);
  }
  await expireInsights(db, userId, plan.expire.map((e) => e.id));
}

/**
 * Sets expires_at = now() on the given rows that are still active; never a delete. Used by
 * applyCarryForward and by the zero-pass run's duplicate-title expiry (writeInsightTransaction).
 */
export async function expireInsights(db: Db, userId: string, ids: ReadonlyArray<string>): Promise<void> {
  if (ids.length === 0) return;
  await db`
    update public.insights set expires_at = now()
     where user_id = ${userId} and id = any(${ids as string[]}::uuid[])
       and (expires_at is null or expires_at > now())
  `;
}

const ENTRY_TOKEN = /\[entry:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]/gi;

/**
 * The entries an insight's prose cites, from its [entry:<id>] tokens (synthesize-memory's). Only a
 * token that is a uuid counts: a malformed one the model wrote would fail the uuid[] cast and roll
 * the whole synthesis back.
 */
export function citedEntryIds(w: Pick<InsightWrite, "body" | "detailBody">): string[] {
  const ids = new Set<string>();
  for (const text of [w.body, w.detailBody ?? ""]) {
    for (const match of text.matchAll(ENTRY_TOKEN)) ids.add(match[1]!.toLowerCase());
  }
  return [...ids];
}

/**
 * A tainted run's prose columns (GOO-1146 B3): title, body and detail sealed-only, and the entries
 * the prose cites as ids, which entry deletes match in place of the body's tokens.
 */
function sealedProse(keys: NameKeys, w: InsightWrite): Record<string, unknown> {
  return {
    ...sealedOnlyColumns(keys, "insights", { title: w.title, body: w.body, detail_body: w.detailBody }),
    ref_entry_ids: citedEntryIds(w),
  };
}

async function refreshInsight(db: Db, userId: string, id: string, w: InsightWrite, sealed: NameKeys | null): Promise<void> {
  const refreshed =
    sealed === null
      ? await db<{ id: string }[]>`
    update public.insights set type = ${w.type}, title = ${w.title}, body = ${w.body},
           detail_body = ${w.detailBody}, icon = ${w.icon}, accent_color = ${w.accent},
           priority = ${w.priority}, carried_forward_at = now()
     where id = ${id} and user_id = ${userId}
       and (expires_at is null or expires_at > now())
    returning id
  `
      : await db<{ id: string }[]>`
    update public.insights set type = ${w.type}, ${db(sealedProse(sealed, w))}, icon = ${w.icon},
           accent_color = ${w.accent}, priority = ${w.priority}, carried_forward_at = now()
     where id = ${id} and user_id = ${userId}
       and (expires_at is null or expires_at > now())
       and (key_version is null or key_version = ${sealed.version as number}::int)
    returning id
  `;
  if (refreshed.length === 0) {
    await insertInsight(db, userId, w, sealed);
    return;
  }
  await db`
    insert into public.insight_entries (insight_id, entry_id, user_id)
    select ${id}::uuid, e, ${userId}::uuid
      from unnest(${w.evidenceIds}::uuid[]) as e
    on conflict (insight_id, entry_id) do nothing
  `;
  await db`
    delete from public.insight_entries
     where insight_id = ${id} and entry_id <> all(${w.evidenceIds}::uuid[])
  `;
  await db`delete from public.insight_parts where insight_id = ${id}`;
  await insertParts(db, id, w.partIds);
}

async function insertInsight(db: Db, userId: string, w: InsightWrite, sealed: NameKeys | null): Promise<void> {
  const [inserted] =
    sealed === null
      ? await db<{ id: string }[]>`
    insert into public.insights
      (user_id, type, title, body, detail_body, icon, accent_color, priority, is_read, carried_forward_at)
    values (
      ${userId}, ${w.type}, ${w.title}, ${w.body}, ${w.detailBody},
      ${w.icon}, ${w.accent}, ${w.priority}, false, now()
    )
    returning id
  `
      : await insertSealedInsight(db, userId, w, sealed);
  if (!inserted) return;
  if (w.evidenceIds.length > 0) {
    await db`
      insert into public.insight_entries (insight_id, entry_id, user_id)
      select ${inserted.id}::uuid, e, ${userId}::uuid
        from unnest(${w.evidenceIds}::uuid[]) as e
    `;
  }
  await insertParts(db, inserted.id, w.partIds);
}

/** The insert of a tainted run (GOO-1146 B3): title, body and detail sealed-only. */
async function insertSealedInsight(db: Db, userId: string, w: InsightWrite, keys: NameKeys): Promise<{ id: string }[]> {
  const p = sealedProse(keys, w);
  return db<{ id: string }[]>`
    insert into public.insights
      (user_id, type, title, body, detail_body, title_enc, body_enc, detail_body_enc, key_version, ref_entry_ids,
       icon, accent_color, priority, is_read, carried_forward_at)
    values (
      ${userId}, ${w.type}, null, null, null,
      ${p.title_enc as Buffer}::bytea, ${p.body_enc as Buffer}::bytea, ${p.detail_body_enc as Buffer | null}::bytea,
      ${p.key_version as number}::int, ${p.ref_entry_ids as string[]}::uuid[], ${w.icon}, ${w.accent}, ${w.priority},
      false, now()
    )
    returning id
  `;
}

async function insertParts(db: Db, insightId: string, partIds: string[]): Promise<void> {
  if (partIds.length === 0) return;
  await db`
    insert into public.insight_parts (insight_id, part_id)
    select ${insightId}::uuid, p
      from unnest(${partIds}::uuid[]) as p
  `;
}
