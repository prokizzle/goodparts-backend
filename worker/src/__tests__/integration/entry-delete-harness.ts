import { expect } from "vitest";
import { sql } from "../../db.ts";

/**
 * GOO-1040 fixtures shared by the worker's single-entry delete suites: a GoodParts session for the
 * delete RPCs, the app's begin-then-delete sequence, and a journal whose oldest take X is the one
 * deleted while a run for the newest, Y, is in flight.
 */

/** Run `body` as `uid`'s GoodParts session: what auth.uid(), require_app and the caller check read. */
export async function asGoodPartsUser<T>(uid: string, body: (tx: any) => Promise<T>): Promise<T> {
  const claims = JSON.stringify({ sub: uid, role: "authenticated", app: "goodparts" });
  const headers = JSON.stringify({ "x-goodparts-expected-uid": uid });
  return (await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${claims}, true)`;
    await tx`select set_config('request.headers', ${headers}, true)`;
    await tx`set local role authenticated`;
    return body(tx);
  })) as T;
}

type RpcAnswer = Record<string, unknown>;

/** One delete RPC's jsonb answer, called as `uid`. */
async function deleteRpcAs(
  uid: string,
  rpc: "begin_entry_delete" | "cancel_entry_delete" | "delete_entry",
  entryId: string,
): Promise<RpcAnswer> {
  if (rpc === "begin_entry_delete") return beginAs(uid, entryId);
  const rows = await asGoodPartsUser<{ a: RpcAnswer }[]>(
    uid,
    (tx) => tx`select ${tx(`public.${rpc}`)}(${entryId}::uuid) as a`,
  );
  return rows[0]!.a;
}

/**
 * begin_entry_delete as `uid`. PR 1 ships it with no client grant until PR 3 (decision 032,
 * rollout), so the grant is made and revoked inside this one transaction, as the pgTAP suites do:
 * nothing outside it ever sees the grant, and the stamp begin writes still commits.
 */
async function beginAs(uid: string, entryId: string, beforeCommit?: () => Promise<void>): Promise<RpcAnswer> {
  const claims = JSON.stringify({ sub: uid, role: "authenticated", app: "goodparts" });
  const headers = JSON.stringify({ "x-goodparts-expected-uid": uid });
  const rows = (await sql.begin(async (tx) => {
    await tx`grant execute on function public.begin_entry_delete(uuid) to authenticated`;
    await tx`select set_config('request.jwt.claims', ${claims}, true)`;
    await tx`select set_config('request.headers', ${headers}, true)`;
    await tx`set local role authenticated`;
    const answer = await tx`select public.begin_entry_delete(${entryId}::uuid) as a`;
    await beforeCommit?.();
    await tx`reset role`;
    await tx`revoke execute on function public.begin_entry_delete(uuid) from authenticated`;
    return answer;
  })) as unknown as { a: RpcAnswer }[];
  return rows[0]!.a;
}

/** The app's two calls: begin (commits the stamp), then the delete. */
export async function deleteEntryAs(uid: string, entryId: string): Promise<RpcAnswer> {
  expect((await deleteRpcAs(uid, "begin_entry_delete", entryId)).outcome).toBe("begun");
  return deleteRpcAs(uid, "delete_entry", entryId);
}

export const DOOMED_QUOTE = "the doomed quote only X ever said";

export interface DeleteJournal {
  latest: string;
  doomed: string;
  partId: string;
  personId: string;
}

/**
 * Six enriched takes (Y is the newest) spread over 15 days, which makes the account eligible for
 * synthesis and gives the forecast its five, plus X, older still. One part and one person are
 * mentioned by X and by Y.
 */
export async function seedDeleteJournal(uid: string): Promise<DeleteJournal> {
  const rows = await sql<{ id: string }[]>`
    insert into public.entries (user_id, status, source, transcript, summary, mood_primary, mood_score, themes, created_at)
    select ${uid}, 'enriched', 'take', 'a take ' || g, 'summary ' || g, 'calm', 0.2, array['work'],
           now() - make_interval(days => ((7 - g) * 3)::int)
      from generate_series(1, 7) g
    returning id, created_at
  `;
  const doomed = rows[0]!.id;
  const latest = rows.at(-1)!.id;
  const [part] = await sql<{ id: string }[]>`
    insert into public.parts (user_id, name, canonical_name, role_category, frequency)
    values (${uid}, 'The Critic', 'the_critic', 'MANAGER', 2) returning id
  `;
  const [person] = await sql<{ id: string }[]>`
    insert into public.persons (user_id, name, canonical_name, kind, frequency)
    values (${uid}, 'Sam', public.canonicalize_part_name('Sam'), 'person', 2) returning id
  `;
  for (const [entry, quote] of [
    [doomed, DOOMED_QUOTE],
    [latest, "a quote Y said"],
  ] as const) {
    await sql`
      insert into public.entry_parts (entry_id, user_id, part_id, name, role_category, quote)
      values (${entry}, ${uid}, ${part!.id}, 'The Critic', 'MANAGER', ${quote})
    `;
    await sql`
      insert into public.entry_persons (entry_id, user_id, person_id, name, context)
      values (${entry}, ${uid}, ${person!.id}, 'Sam', ${quote})
    `;
  }
  return { latest, doomed, partId: part!.id, personId: person!.id };
}


/** begin_entry_delete alone: the row stays, stamped with deleting_at. */
export async function beginEntryDeleteAs(uid: string, entryId: string): Promise<void> {
  expect((await deleteRpcAs(uid, "begin_entry_delete", entryId)).outcome).toBe("begun");
}

/**
 * begin_entry_delete as `uid`, held open: the stamp is written and the account lock taken, and the
 * transaction commits only after `beforeCommit` resolves. For a race against an uncommitted begin.
 */
export async function beginEntryDeleteHeldAs(uid: string, entryId: string, beforeCommit: () => Promise<void>): Promise<void> {
  expect((await beginAs(uid, entryId, beforeCommit)).outcome).toBe("begun");
}

/** cancel_entry_delete: clears the stamp, and for an entry synthesis reads, queues a resynthesis. */
export async function cancelEntryDeleteAs(uid: string, entryId: string): Promise<void> {
  expect((await deleteRpcAs(uid, "cancel_entry_delete", entryId)).outcome).toBe("cancelled");
}
