/**
 * Renames as SQL made them before the propagation switch (GOO-1144 PR3b), for the suites that hold
 * the drain's applied branch. Since the switch every writer logs its event unapplied and propagates
 * nothing; events logged before it, still in the log at deploy, were applied in the statement. These
 * play that: the rename runs through today's writer, then its event is marked applied and the SQL
 * the writer used to call runs in the same transaction. Synthetic names only.
 *
 * The writers' real output is held by pgTAP (name_propagation_switch_test.sql) and the async branch
 * by name-events-async.integration.test.ts.
 */
import type { Sql, TransactionSql } from "postgres";

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql, called the same way.
type Db = Sql<any> | TransactionSql<any>;

async function newestEventId(db: Db): Promise<string> {
  const [row] = await db<{ id: string }[]>`select coalesce(max(id), 0)::text as id from private.name_events`;
  return row!.id;
}

/** Mark the events `entityId` logged after `since` applied; true when there was one. */
async function markApplied(db: Db, entityId: string, since: string): Promise<boolean> {
  const marked = await db`
    update private.name_events set applied_sync = true
     where id > ${since}::bigint and entity_id = ${entityId}::uuid and not applied_sync
    returning id
  `;
  return marked.length > 0;
}

/** rename_person as it ran before the switch: the plaintext prose renamed, the event applied. */
export async function renamePersonBeforeTheSwitch(db: Db, personId: string, to: string): Promise<void> {
  const [before] = await db<{ user_id: string; name: string | null }[]>`
    select user_id::text as user_id, name from public.persons where id = ${personId}::uuid
  `;
  const since = await newestEventId(db);
  await db`select * from public.rename_person(${personId}::uuid, ${to})`;
  if (!(await markApplied(db, personId, since)) || !before?.name) return;
  const [after] = await db<{ name: string }[]>`select name from public.persons where id = ${personId}::uuid`;
  await db`select public.propagate_person_rename(${before.user_id}::uuid, ${personId}::uuid, ${before.name}, ${after!.name})`;
}

/** A part rename as it ran before the switch: the insights naming the old name expired, the event applied. */
export async function renamePartBeforeTheSwitch(db: Db, partId: string, to: string): Promise<void> {
  const [before] = await db<{ user_id: string; name: string }[]>`
    select user_id::text as user_id, name from public.parts where id = ${partId}::uuid
  `;
  const since = await newestEventId(db);
  await db`update public.parts set name = ${to} where id = ${partId}::uuid`;
  if (!(await markApplied(db, partId, since))) return;
  await db`select public.expire_insights_naming(${before!.user_id}::uuid, ${before!.name})`;
}
