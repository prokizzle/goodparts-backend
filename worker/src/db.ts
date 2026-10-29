import postgres from "postgres";
import { config } from "./config.ts";
import { dbSocketOption } from "./db-socket.ts";
import type { SubscriptionUpdate } from "./revenuecat.ts";
import { isUuid, TRANSCRIPTION_TIMEOUT_CODE } from "./util.ts";
import { analysisErrorCopy, type AnalysisErrorCode } from "./analysis-error.ts";
import {
  pipelineMessageFromRow,
  renamePropagationMessageFromRow,
  resynthesisMessageFromRow,
  seedMessageFromRow,
  type PipelineMessage,
  type QueueMessageRow,
  type RenamePropagationMessage,
  type ResynthesisMessage,
  type SeedMessage,
} from "./queue-messages.ts";
export type { PipelineMessage, RenamePropagationMessage, ResynthesisMessage, SeedMessage } from "./queue-messages.ts";
// Policy only -- which queues a withdrawn account still gets messages on. withdrawalQueue.ts
// imports nothing at all, so this cannot cycle. withdrawalGate.ts is the module that must NOT
// be imported here: it imports `sql` from this file.
import type { OpenerDeps } from "./sealing/opener.ts";
import { queueWithdrawalAction } from "./withdrawalQueue.ts";

// `prepare: false` is required behind the Supabase transaction-mode pooler
// (Supavisor). Use the pooler connection string in production.
export const sql = postgres(config.databaseUrl, {
  prepare: false,
  max: Number(process.env.DB_POOL_MAX ?? 5),
  idle_timeout: 20,
  // A socket that goes silent for a minute is destroyed, so a black-holed connection fails
  // its query in seconds rather than when TCP gives up (GOO-759, db-socket.ts). The socket
  // negotiates TLS itself (sslmode=require, as `ssl: "require"` did), so postgres.js's own
  // `ssl` stays off: see db-socket.ts on why the socket it holds must be the TLS one. The two
  // lines go together: dropping the spread below without restoring `ssl: "require"` here would
  // connect over plain TCP (decision 018).
  ssl: false,
  ...dbSocketOption({ tls: process.env.DB_SSL === "disable" ? false : {} }),
});

export async function closeDb(): Promise<void> {
  await sql.end({ timeout: 5 });
}

/** /health?deep=1: can the worker reach its database? Bounded, so a hung pool fails the check. */
export async function pingDb(timeoutMs = 3000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const query = sql`select 1`;
  try {
    await Promise.race([
      query,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          // Cancel the query itself, not just the wait. Otherwise every probe against a sick
          // database leaves one query holding a connection in the small pool.
          query.cancel();
          reject(new Error("database ping timed out"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// pgmq
// ---------------------------------------------------------------------------

export async function readJobs(
  queue: string,
  batch: number = config.batchSize,
): Promise<PipelineMessage[]> {
  const rows = await sql<QueueMessageRow[]>`
    select msg_id, read_ct, enqueued_at, message
    from pgmq.read(${queue}, ${config.visibilityTimeoutSec}, ${batch})
  `;
  return rows.map(pipelineMessageFromRow);
}

/**
 * A resynthesis message (GOO-1040): sent by delete_entry in the transaction that cleared the
 * synthesis an entry may have fed. User-level, like seed_prompts: no entry_id. `partIds` and
 * `personIds` name what the entry mentioned (filtered to existing rows when sent; a merge or a
 * delete can remove one before the worker reads it). `epoch` is the content epoch the delete
 * committed; null when absent. `epochAborts` sets the backoff of the handler's own re-send on a
 * moved epoch. `poisonResends` counts the fresh copies the poison path sent (resynthesis.ts,
 * handlePoisonResynthesis); absent reads as 0.
 */
export async function readResynthesisJobs(queue: string): Promise<ResynthesisMessage[]> {
  const rows = await sql<QueueMessageRow[]>`
    select msg_id, read_ct, enqueued_at, message
    from pgmq.read(${queue}, ${config.visibilityTimeoutSec}, ${config.batchSize})
  `;
  return rows.map(resynthesisMessageFromRow);
}

/**
 * A rename_propagation message (GOO-1031): `{user_id}`, sent by the parts rename trigger
 * (20261017000100_name_events.sql) or re-sent by the stranded-event sweep (rename-propagation.ts).
 */
export async function readRenamePropagationJobs(queue: string): Promise<RenamePropagationMessage[]> {
  const rows = await sql<QueueMessageRow[]>`
    select msg_id, read_ct, enqueued_at, message
    from pgmq.read(${queue}, ${config.visibilityTimeoutSec}, ${config.batchSize})
  `;
  return rows.map(renamePropagationMessageFromRow);
}

/** A seed_prompts message: user-level (no entry_id), carries the transient
 * onboarding hints. Parsed separately from readJobs because its payload is
 * keyed on user_id + first_part/focus, not entry_id. */
export async function readSeedJobs(queue: string): Promise<SeedMessage[]> {
  const rows = await sql<QueueMessageRow[]>`
    select msg_id, read_ct, enqueued_at, message
    from pgmq.read(${queue}, ${config.visibilityTimeoutSec}, ${config.batchSize})
  `;
  return rows.map(seedMessageFromRow);
}

/**
 * Retire a message for good: `pgmq.delete`, not `pgmq.archive` (GOO-859). Nothing reads the
 * retire tables (idempotency lives in pipeline_jobs, recovery in the SQL sweeps), and an
 * retired payload kept `user_id` and `entry_id`, and for seed_prompts the onboarding
 * `first_part` and `focus`, indefinitely after the account that sent it was deleted. The
 * boolean contract is the same as retire's: false when the message is already gone.
 */
export async function retireMessage(queue: string, msgId: number): Promise<void> {
  await sql`select pgmq.delete(${queue}, ${msgId}::bigint)`;
}

/** One lease as pgmq.read handed it out: the message, and the read_ct that read left on it. */
export interface Lease {
  msgId: number;
  readCt: number;
}

const QUEUE_NAMES: ReadonlySet<string> = new Set(Object.values(config.queues));

/**
 * Push each message's visibility timeout `vtSec` seconds past now (GOO-751, lease-keeper.ts).
 *
 * Fenced on read_ct, not addressed by msg_id alone as pgmq.set_vt is. Every pgmq.read bumps
 * read_ct, so a message whose lease this worker lost and another worker then read no longer
 * matches, and its new lease is left alone. An id that was retired or deleted matches no row.
 *
 * The table name is built from the queue, so only the configured queues are accepted.
 */
export async function renewLeases(queue: string, leases: Lease[], vtSec: number): Promise<void> {
  if (!QUEUE_NAMES.has(queue)) throw new Error(`renewLeases: unknown queue ${queue}`);
  await sql`
    update ${sql(`pgmq.q_${queue}`)} as q
       set vt = clock_timestamp() + make_interval(secs => ${vtSec})
      from unnest(${leases.map((l) => l.msgId)}::bigint[], ${leases.map((l) => l.readCt)}::int[]) as m(id, ct)
     where q.msg_id = m.id and q.read_ct = m.ct
  `;
}

/** Retire a withdrawal-gated lease and release/requeue its job atomically with reinstatement. */
export async function parkWithdrawnMessage(
  queue: "transcription" | "entry_pipeline",
  msgId: number,
  entryId: string,
  userId: string,
  generation: number | null,
  claimed = false,
): Promise<void> {
  // A claim advances once from the queued generation; resetting running work advances it
  // again via the pipeline_jobs trigger. Legacy deliveries cannot release running jobs.
  await sql.begin(async (tx) => {
    await tx`select public.lock_account_for_write(${userId}::uuid)`;
    const owner = await tx<{ user_id: string }[]>`select user_id from public.entries where id = ${entryId}`;
    if (owner[0]?.user_id !== userId) return;
    const retired = await tx<{ retired: boolean }[]>`select pgmq.delete(${queue}, ${msgId}::bigint) as retired`;
    if (!retired[0]?.retired) return;
    // THE ALREADY-ENRICHED WINDOW. processEntry writes entries.status = 'enriched' and only
    // THEN calls completeJob, so a visibility-timeout redelivery can land between the two with
    // the job still 'running'. Releasing it there breaks both halves of the finish: the live
    // run's completeJob stops matching 'running', so the trial charge, the push and the
    // post-enrichment enqueue never happen; and the job is left 'pending' behind an entry that
    // reinstate_account_processing cannot see, because its entry_pipeline replay selects only
    // entries at 'received' (20260922000002, carried over by 20260923000003). The job would
    // sit pending with nothing driving it, before AND after reinstatement.
    //
    // There is also nothing left to park. Every stage that collects has already run; what
    // remains is the completion. The entry reset below would not help either: dragging a
    // finished entry back to 'received' re-runs the whole stage list at full LLM cost for work
    // the user has already been shown.
    //
    // SO THE DELIVERY IS RETIRED AND THE PAIR IS LEFT EXACTLY AS IT IS -- nothing released,
    // nothing requeued, no entry dragged backwards, and no transition made. Retiring the
    // delivery is safe because it is no longer the only thing that can reach the pair:
    // drainStrandedCompletions (worker.ts, GOO-685) finishes (entries 'enriched',
    // pipeline_jobs 'running') on a clock of its own, with no message involved, whether or not
    // the account ever withdrew.
    //
    // THIS BRANCH USED TO MAKE THAT TRANSITION ITSELF, and taking it here was a silent loss.
    // The sweep does not merely flip 'running' -> 'done': on winning it replays everything
    // processEntry owed after completeJob -- chargeTrialOnce, sendEntryPush, endLiveActivities
    // -- because its caller is the poll loop and can reach them. This code is inside db.ts,
    // which push-sender.ts and apns-sender.ts both import, so it cannot. Both halves of the
    // sweep require j.status = 'running', so a job finished here was permanently out of their
    // reach and those three effects went with it: the trial charge silently under-counting the
    // user against submit_entry's free-entry gate, a completion push never sent, and a Live
    // Activity left running on the device with nothing left to end it.
    //
    // NARROWING IT DID NOT CLOSE IT, which is why the whole statement is gone rather than
    // guarded harder. The predicate it carried refused any pair the sweep could see RIGHT NOW
    // (`e.updated_at >= now() - STRANDED_COMPLETION_GRACE_SECONDS`), but consumption is
    // permanent and visibility is not. Nothing writes entries.updated_at while a pair sits
    // stranded, so every pair inside that freshness window was one the sweep WOULD have
    // reached at most one grace later. Anything that touches the entries row puts a stranded
    // pair back into the window -- claim_anonymous_data's bulk re-own does it and re-sends the
    // queue row in the same transaction, so the delivery arrives on the next poll.
    //
    // The fast path's original reason to exist -- "reconcile_abandoned_pipeline_jobs skips
    // entries at 'enriched' (20260920000015), so nothing else looks at this pair" -- is
    // obsolete inside this same change: GOO-685 added the finisher that does. Worst-case
    // recovery is now STRANDED_COMPLETION_GRACE_SECONDS + STRANDED_SWEEP_INTERVAL_MS, about
    // three minutes, and it carries those three effects with it.
    //
    // Standing aside does not hold the withdrawal certificate back. confirmOneCollectionWithdrawal's
    // readiness (withdrawalGate.ts) reads the four pgmq queues -- the retire above already
    // satisfies entry_pipeline -- plus one in-flight-submit clause scoped to entries at
    // 'transcribing'. No clause counts a 'running' job behind an 'enriched' entry, so
    // effective_at can still be stamped while this pair waits for the sweep.
    if (queue === "entry_pipeline") {
      const entry = await tx<{ status: string }[]>`
        select status from public.entries where id = ${entryId} and user_id = ${userId}
      `;
      // The `return` is load-bearing; only the transition was removed. Falling through to the
      // release below would set the job 'pending' at stage 'received' while the entries update
      // under it excludes 'enriched' from its status whitelist and leaves the entry finished --
      // the pending-with-nothing-driving-it state described above, invisible to
      // reinstate_account_processing and to the sweep alike.
      if (entry[0]?.status === "enriched") return;
    }
    const active = await tx<{ active: boolean }[]>`
      select exists (select 1 from public.processing_withdrawals
        where user_id = ${userId} and app = 'goodparts' and scope = 'collection'
          and reinstated_at is null) as active
    `;
    // Scoped by OWNER as well as by entry, matching the entries update below. The owner
    // re-read above is what proves the entry has not moved, but this statement is the one
    // that re-enqueues work under `userId`: keyed on entry_id alone it would release and
    // re-send a destination-owned job under the source uid the moment those two reads ever
    // disagreed. Making the predicate carry the owner means the release cannot outlive the
    // check that authorised it.
    const released = await tx<{ attempt: number }[]>`
      update public.pipeline_jobs
         set status = 'pending', error = null, updated_at = now(),
             stage = case when ${queue} = 'entry_pipeline' then 'received' else stage end
       where entry_id = ${entryId}
         and user_id = ${userId}
         and (
           (status = 'pending' and not ${claimed} and (${generation}::integer is null or attempt = ${generation}))
           or (status = 'running' and ${generation}::integer is not null
             and attempt = ${generation} + case when ${claimed} then 0 else 1 end)
         )
      returning attempt
    `;
    if (queue === 'entry_pipeline' && released[0]) {
      await tx`
        update public.entries
           set status = 'received', analysis_error = null, analysis_error_code = null, updated_at = now()
         where id = ${entryId} and user_id = ${userId}
           and status in ('received', 'cleaning', 'analyzing', 'detecting_persons', 'mapping')
      `;
    }
    if (!active[0]?.active && released[0]) {
      const queued = queue === 'transcription'
        ? await tx<{ present: boolean }[]>`
            select exists (
              select 1 from pgmq.q_transcription q
               where public.pgmq_payload(q.message)->>'entry_id' = ${entryId}
                 and coalesce(public.pgmq_payload(q.message)->>'generation', ${released[0].attempt}::text) = ${released[0].attempt}::text
            ) as present
          `
        : await tx<{ present: boolean }[]>`
            select exists (
              select 1 from pgmq.q_entry_pipeline q
               where public.pgmq_payload(q.message)->>'entry_id' = ${entryId}
                 and coalesce(public.pgmq_payload(q.message)->>'generation', ${released[0].attempt}::text) = ${released[0].attempt}::text
            ) as present
          `;
      if (queued[0]?.present) return;
      await tx`select pgmq.send(${queue}, ${JSON.stringify({
        entry_id: entryId,
        user_id: userId,
        generation: released[0].attempt,
      })}::text::jsonb)`;
    }
  });
}

/**
 * Enqueue a payload as a jsonb OBJECT.
 *
 * The `::text::jsonb` cast is load-bearing. A bare `::jsonb` on a bound string makes
 * postgres.js send the value as a jsonb parameter that already holds a JSON *string*, so
 * the row lands with `jsonb_typeof(message) = 'string'` — a quoted document, not an object.
 * The worker never noticed because `parsePgmqMessage` JSON.parses that case back. SQL does
 * notice: `message->>'user_id'` on a string returns NULL, so every server-side predicate
 * over the queue silently matches nothing, including the account-claim carry-over that
 * re-owns queued work (GOO-659). Going via text makes Postgres parse the document.
 */
export async function enqueue(queue: string, payload: Record<string, unknown>): Promise<void> {
  await sql`select pgmq.send(${queue}, ${JSON.stringify(payload)}::text::jsonb)`;
}

/**
 * Retire a leased message and enqueue its replacement, atomically (GOO-659).
 *
 * The re-own handoff needs BOTH halves or neither, and doing them as two statements has no
 * safe order. Retire first and a failed send loses the work outright. Send first and a
 * failed retire leaves the original alongside the replacement — and `claimJob` keeps
 * 'running' claimable on purpose, so both deliveries run the full stage list and bill the
 * LLM twice. (`completeJob` is once-only, so nothing the user can SEE duplicates — no
 * second trial charge, push or post-enrichment enqueue — but the spend and the stage
 * writes are real.)
 *
 * One transaction removes the window rather than choosing which way to lose. It is the
 * same reasoning as `completeTranscription`, which puts the entry update and its enqueue
 * in one transaction for exactly this reason.
 *
 * The send is CONDITIONAL on the retire. `pgmq.delete` returns false when the message is
 * already gone, and a visibility-timeout redelivery can put two workers on the same msgId:
 * the first retires it and sends the replacement, and the second — sending unconditionally
 * — would add a duplicate that runs every stage again. Atomicity alone does not prevent
 * that, because the two transactions are consistent with each other; the retire result is
 * the only thing that distinguishes "I retired this message" from "someone already did".
 * A false therefore means the handoff is already someone else's, and this call does nothing
 * more. Returns whether THIS call performed the handoff.
 */
export async function handOffMessage(
  queue: string,
  msgId: number,
  payload: Record<string, unknown>,
  delaySeconds = 0,
): Promise<boolean> {
  return await sql.begin(async (tx) => {
    const rows = await tx<{ retired: boolean | null }[]>`
      select pgmq.delete(${queue}, ${msgId}::bigint) as retired
    `;
    if (!rows[0]?.retired) return false;
    // `delaySeconds` holds the replacement invisible that long (GOO-1040's epoch-abort backoff).
    if (delaySeconds > 0) {
      await tx`select pgmq.send(${queue}, ${JSON.stringify(payload)}::text::jsonb, ${delaySeconds}::integer)`;
    } else {
      await tx`select pgmq.send(${queue}, ${JSON.stringify(payload)}::text::jsonb)`;
    }
    return true;
  });
}

/**
 * GOO-1040: retire a delivery for an entry under a begun delete, only while the delete is still
 * begun. Returns "retired" when this call removed it (or the entry is gone), and "reinstated" when
 * it was left in place: the stamp was cleared, or the entry changed owner.
 *
 * cancel_entry_delete re-drives the entry's work (post_enrichment from post_enrichment_held_at, a
 * parked take's entry_pipeline) unless a delivery is still queued. A plain retire after the worker
 * read deleting_at loses the work when the cancel commits in between: the cancel sees this leased
 * message as queued and sends none, then the retire removes the only copy. The cancel holds the
 * account lock, so the re-check and the delete run under it too: either the delete lands first
 * (the cancel then finds no message and re-sends), or the cancel does (the stamp is gone, and the
 * message is left for redelivery, which runs it or fails it at the ceiling).
 */
export async function retireUnderBegunDelete(
  queue: string,
  entryId: string,
  msgId: number,
): Promise<"retired" | "reinstated"> {
  return await sql.begin(async (tx) => {
    const before = await tx<{ user_id: string }[]>`select user_id from public.entries where id = ${entryId}`;
    if (before[0]) await tx`select public.lock_account_for_write(${before[0].user_id}::uuid)`;
    const after = await tx<{ user_id: string; deleting_at: Date | string | null }[]>`
      select user_id, deleting_at from public.entries where id = ${entryId}
    `;
    const row = after[0];
    if (row && (row.deleting_at == null || row.user_id !== before[0]?.user_id)) return "reinstated";
    await tx`select pgmq.delete(${queue}, ${msgId}::bigint)`;
    return "retired";
  });
}

/**
 * GOO-1040: whether model work for this account waits on a begun delete (account-delete-gate.ts),
 * as the earliest stamp's time, or null: an entry of the account has deleting_at set, and `entryId` (the message's own entry, null for an
 * account-level message) is not one of them. A message for the stamped entry itself goes to its
 * own handling, which does no model work for it; deferring it would hold delete_entry.
 */
export async function accountDeleteBegun(userId: string, entryId: string | null): Promise<Date | null> {
  const rows = await sql<{ begun_at: Date | string | null }[]>`
    select case when not exists (select 1 from public.entries where id = ${entryId}::uuid and deleting_at is not null)
                then (select min(deleting_at) from public.entries where user_id = ${userId}::uuid and deleting_at is not null)
           end as begun_at
  `;
  const at = rows[0]?.begun_at;
  return at == null ? null : new Date(at);
}

/** retireUnderBegunDelete for a held post_enrichment delivery (entries_hold_post_enrichment_while_deleting). */
export async function retireHeldPostEnrichment(entryId: string, msgId: number): Promise<"retired" | "reinstated"> {
  return await retireUnderBegunDelete(config.queues.postEnrichment, entryId, msgId);
}

// ---------------------------------------------------------------------------
// Entries / jobs / profile
// ---------------------------------------------------------------------------

export interface EntryRow {
  id: string;
  user_id: string;
  /**
   * NULLABLE since the Phase 4 audio-first path (20260724000001_transcription_schema.sql
   * dropped the NOT NULL): an entry admitted by submit_audio_entry sits in
   * 'transcribing' with no transcript at all until the AssemblyAI completion webhook
   * writes one. Typing this `string` would be a lie that lets a null flow into
   * StageContext.transcript (which is genuinely `string` — every enrichment stage
   * interpolates it into an LLM prompt), so callers must decide explicitly what to do
   * when it is null rather than have the type hide the case.
   */
  transcript: string | null;
  cleaned_transcript: string | null;
  status: string;
  transcript_provider_id: string | null;
  analysis_error: string | null;
  analysis_error_code: string | null;
  /** GOO-620: 'take' | 'import' (entries_source_known). Absent reads as a take: every row written
   *  before PR 1 is one, and the unit fixtures that predate the column stay valid. getEntry always
   *  selects it; the import-lane integration test pins that. */
  source?: "take" | "import";
  /** GOO-785: the import batch's class, entry_imports.source_kind (chatgpt, text, file,
   *  journal_export). Null for a take. It never picks the core lane; it only turns a suggest-only
   *  class's part write into suggestions (part-suggestions/types.ts). Absent reads as null. */
  import_source_kind?: string | null;
  /** GOO-1040: set by begin_entry_delete while a single-entry delete is under way. Absent reads
   *  as null (unit fixtures that predate the column). */
  deleting_at?: Date | string | null;
}

/**
 * Whether the user still exists. Post-enrichment consults this when a stage throws a
 * user_id FK violation (GOO-510): `delete_account` racing a mid-run pipeline is a
 * quiet skip, while the same error against a live user is a genuine bug that must
 * still page. One indexed primary-key lookup.
 */
/**
 * Current owner of each entry, for the messages a drain has just leased.
 *
 * The queue payload's uid is a snapshot from enqueue time, and claim_anonymous_data can
 * re-own an entry after that -- it rewrites the queue TABLE, but cannot touch a message
 * pgmq.read has already handed out. Grouping on the stale uid let a re-owned message run
 * concurrently with the destination account's own work, which is what the per-user
 * serialization exists to prevent: the post-enrichment summary stages recompute shared
 * per-user rows, so two concurrent runs for the same human race each other.
 *
 * Entries that no longer exist are simply absent from the result, and the caller falls back
 * to the payload uid -- the best it can do, and no worse than before.
 */
export async function entryOwners(entryIds: string[]): Promise<Map<string, string>> {
  if (entryIds.length === 0) return new Map();
  const rows = await sql<{ id: string; user_id: string }[]>`
    select id, user_id from public.entries where id = any(${entryIds}::uuid[])
  `;
  return new Map(rows.map((r) => [r.id, r.user_id]));
}

export async function userExists(userId: string): Promise<boolean> {
  const rows = await sql`select 1 from auth.users where id = ${userId} limit 1`;
  return rows.length > 0;
}

/**
 * Does this account still exist, asked behind the account write lock (GOO-659)?
 *
 * {@link userExists} is a bare read, so it cannot see a claim_anonymous_data transaction
 * that is IN FLIGHT: the deletion is uncommitted, the read returns true, and the caller
 * goes on to spend an LLM call producing work for an account that is in the act of
 * disappearing — while the claim's own re-sent message spends another for the destination.
 *
 * Taking lock_account_for_write first makes the question serialize against the claim
 * instead of racing it. A claim already holding the lock blocks this read until it
 * commits, at which point the answer is the truthful one; a claim that has not started yet
 * finds the lock taken. It is the same advisory lock the client RPCs take, which is what
 * makes the two sides comparable at all.
 *
 * This does NOT extend over whatever the caller does next. The lock is released when this
 * transaction ends, so a claim landing AFTER the answer is still possible — covering that
 * would mean holding an account lock across a multi-minute model call, which is a worse
 * trade than the single wasted call it would prevent. What it removes is the interleaving
 * where the check could not have seen the claim at all.
 */
export async function userExistsForWrite(userId: string): Promise<boolean> {
  return await sql.begin(async (tx) => {
    await tx`select public.lock_account_for_write(${userId}::uuid)`;
    const rows = await tx`select 1 from auth.users where id = ${userId} limit 1`;
    return rows.length > 0;
  }) as boolean;
}

/**
 * One entry, its transcripts opened (decision 031 step 9b, GOO-1120): the sealed copy when it
 * opens, else the plaintext until step 15.
 */
export async function getEntry(entryId: string, openerDeps: OpenerDeps = {}): Promise<EntryRow | null> {
  // The one join 20260929000001's header documents for per-entry provenance (GOO-785).
  const rows = await sql<(EntryRow & { transcript_enc: Uint8Array | null; cleaned_transcript_enc: Uint8Array | null })[]>`
    select e.id, e.user_id, e.transcript, e.transcript_enc, e.cleaned_transcript, e.cleaned_transcript_enc,
           e.status, e.transcript_provider_id, e.analysis_error, e.analysis_error_code, e.source,
           i.source_kind as import_source_kind, e.deleting_at
    from public.entries e left join public.entry_imports i on i.id = e.import_id
    where e.id = ${entryId}
  `;
  const row = rows[0];
  if (!row) return null;
  // Loaded on first use: the opener brings the keyring and Sentry, which modules that import
  // db.ts for its pool (jev/config.ts) must not load (jev-boundary.test.ts).
  const { openRows } = await import("./sealing/open-rows.ts");
  const opened = await openRows(row.user_id, [row], ENTRY_TRANSCRIPTS, openerDeps);
  return opened.rows[0] ?? null;
}

const ENTRY_TRANSCRIPTS = {
  transcript: { table: "entries", column: "transcript" },
  cleaned_transcript: { table: "entries", column: "cleaned_transcript" },
} as const;

/** The Storage object path for an entry awaiting async transcription (set by the
 * upload RPC, cleared once the worker submits the audio to AssemblyAI), plus the
 * AssemblyAI transcript id persisted in that SAME update. processTranscription
 * uses transcriptProviderId to tell "never submitted" (both null) apart from
 * "already submitted, this is a redelivery" (audio_path null, provider id set) —
 * see its doc comment. */
export async function getEntryAudio(entryId: string): Promise<{
  audioPath: string | null;
  transcriptProviderId: string | null;
  /** The CURRENT owner. A claim moves it, and the caller must notice before submitting. */
  userId: string;
} | null> {
  const rows = await sql<
    { audio_path: string | null; transcript_provider_id: string | null; user_id: string }[]
  >`
    select audio_path, transcript_provider_id, user_id from public.entries where id = ${entryId}
  `;
  const row = rows[0];
  return row
    ? {
        audioPath: row.audio_path,
        transcriptProviderId: row.transcript_provider_id,
        userId: row.user_id,
      }
    : null;
}

/**
 * Record a successful AssemblyAI submission, for the take this run actually uploaded.
 *
 * Guarded on the audio_path this run opened, not just the entry id. The upload is an
 * external call that can take a while, and submit_audio_entry can re-admit the same failed
 * entry during it -- putting a NEW recording at a new path back into 'transcribing'. An
 * unconditional write would then clear the fresh take's audio_path and install this run's
 * provider id over it: the replacement message reads as already-submitted, and the new
 * recording is deleted below with nothing holding its transcript. That is the user's only
 * copy of what they said.
 *
 * audio_path is NOT a unique admission token, which is why the generation is here too.
 * The idempotent replay path (20260729140001) re-admits a failed audio entry against the
 * SAME storage path and resets transcript_provider_id, so a re-admit can produce an entry
 * that matches this predicate exactly. An old AssemblyAI upload completing after that
 * re-admit would install its stale provider id on the fresh take, and the caller would
 * then delete the object both runs share -- leaving the new run reading its take as
 * already submitted, against a transcript that belongs to the previous recording.
 *
 * The generation is what distinguishes two admissions of the same path: a re-admit resets
 * the job, which the 20260920000014 trigger turns into a new number.
 *
 * The entry must still be 'transcribing' as well (GOO-769). The generation alone does not stop
 * a write that was already waiting when a recovery sweep's cap failed the take: the cap locks
 * the entry, fails it and advances the job's attempt in one transaction, and a statement that
 * blocked on that entry row is re-checked under READ COMMITTED against the entry as the cap
 * left it but against the pipeline_jobs row as it was before -- the joined row is not re-read.
 * So `j.attempt` still matched, the write cleared audio_path on a failed entry, the caller
 * deleted the recording, and the webhook then discarded the transcript because a failed entry
 * is not awaiting one. The entry's own status is part of that re-check.
 *
 * Returns whether the write applied. False means the entry moved on and THIS run's upload
 * is the orphan -- the caller must not delete the object it no longer owns.
 */
export async function recordTranscriptionSubmission(
  entryId: string,
  audioPath: string,
  transcriptId: string,
  attempt: number,
): Promise<boolean> {
  const rows = await sql`
    update public.entries e
       set audio_path = null, transcript_provider_id = ${transcriptId}
      from public.pipeline_jobs j
     where e.id = ${entryId}
       and j.entry_id = e.id
       and e.audio_path = ${audioPath}
       and e.status = 'transcribing'
       and j.attempt = ${attempt}
    returning e.id
  `;
  return rows.length > 0;
}

/**
 * GOO-596: time the confirmed delete of an entry's uploaded audio, for its provenance line.
 * Guarded on three things:
 *   - the object key, so a take re-admitted at another path is never marked deleted;
 *   - the provider transcript id this run recorded at hand-off. submit_audio_entry can re-admit
 *     a failed take at the SAME key, and that re-admit nulls transcript_provider_id (a new run
 *     then writes its own). So a re-admit that commits after this run's delete but before this
 *     write leaves the replacement take unmarked, where the key alone would have matched it;
 *   - a null time, so a redelivery keeps the first.
 * Non-throwing: the take is already handed off and deleted, and a lost write leaves the time
 * unknown, never wrong. A late webhook that completes the take first also clears the provider
 * id, and leaves the time unknown the same way.
 */
export async function recordAudioDeleted(entryId: string, objectKey: string, transcriptId: string): Promise<void> {
  try {
    await sql`
      update public.entries
         set audio_deleted_at = now()
       where id = ${entryId}
         and audio_object_key = ${objectKey}
         and transcript_provider_id = ${transcriptId}
         and audio_deleted_at is null
    `;
  } catch (err) {
    console.warn("worker: recording the audio delete time failed (non-fatal)", entryId, err);
  }
}

/**
 * Partial update of an entry; always bumps updated_at via the table trigger. `where` adds to the
 * WHERE (a sealed-only write's versionGuard, GOO-1146).
 */
export async function updateEntry(entryId: string, patch: Record<string, unknown>, where?: unknown): Promise<void> {
  await sql`update public.entries set ${sql(patch)} where id = ${entryId} ${(where ?? sql``) as ReturnType<typeof sql>}`;
}

/**
 * Partial update of an entry, applied only while the job still holds `attempt` (GOO-659).
 *
 * The job writes were generation-guarded but the ENTRY writes beside them were not, and the
 * entry is the row the user is looking at. A run whose generation had been superseded still
 * wrote its stage status over the live run's — showing progress running backwards through
 * stages the user had already passed — and could write 'enriched' over an entry whose real
 * job was still pending. Its own job writes were correctly rejected the whole time, which
 * is what made the inconsistency possible rather than merely duplicated.
 *
 * Returns whether the write applied. False means this run no longer owns the entry, and the
 * caller must STOP rather than continue: the value of the guard is refusing the next LLM
 * call, not just refusing the write in front of it.
 *
 * Joined against pipeline_jobs rather than reading the generation first and then writing.
 * A separate read is a snapshot, and the whole class of bug here is a decision taken on a
 * snapshot that a claim invalidated before it was acted on; as one statement the row is
 * re-read under the write lock.
 *
 * No job row matches nothing and returns false. That is correct: with the job gone there is
 * no generation to own, and an entry with no job has nothing left to drive it either.
 */
export async function updateEntryForGeneration(
  entryId: string,
  patch: Record<string, unknown>,
  attempt: number,
  where?: unknown,
): Promise<boolean> {
  const rows = await sql`
    update public.entries e
       set ${sql(patch)}
      from public.pipeline_jobs j
     where e.id = ${entryId}
       and j.entry_id = e.id
       and j.attempt = ${attempt}
       -- 'running' as well as the generation. The generation alone does not stop a worker
       -- whose own generation has already been failed BESIDE it: a visibility-timeout
       -- duplicate can see the job 'running', the poison path marks it 'failed', and the
       -- original worker's next stage still matches the attempt here -- so it rewrote the
       -- entry status and paid for more LLM stages, only for completeJob to refuse the
       -- failed job at the end and leave entry and job disagreeing. Requiring the claim's
       -- state means a same-generation terminal failure invalidates the old worker too,
       -- and the false stops it (GOO-659).
       and j.status = 'running'
       -- And never over a failed entry (GOO-769). Both job terms above are read from the
       -- statement's snapshot: a write that blocked on the entry row while a recovery sweep's
       -- cap failed the entry and its job is re-checked against the new entry row but the OLD
       -- job row, so it still saw 'running' at this attempt and moved the failed entry back
       -- into flight beside a failed job, where no sweep finds it and the app shows it as
       -- processing for ever. The entry's own status is part of that re-check.
       and e.status <> 'failed'
       ${(where ?? sql``) as ReturnType<typeof sql>}
    returning e.id
  `;
  return rows.length > 0;
}

/**
 * Set an entry's cleaned transcript to its own stored transcript, in SQL (GOO-1120 review):
 * cleanup's fallback when the model gave back nothing usable. The worker's copy of the
 * transcript is the opened value (getEntry), and an opened value never reaches a plaintext
 * column (decision 031); the sealer seals the copy from this plaintext. With `attempt`, applied
 * only while the job still holds it, under exactly updateEntryForGeneration's guard.
 */
export async function copyTranscriptToCleaned(entryId: string, attempt?: number): Promise<boolean> {
  // A sealed-only transcript (GOO-1146) copies as a null, and over a sealed-only cleaned
  // transcript a null changes nothing, so the seal guard would keep the stale sealed copy: it is
  // cleared with it. A plaintext copy leaves it to the guard, as before.
  if (attempt === undefined) {
    const rows = await sql`
      update public.entries
         set cleaned_transcript = transcript,
             cleaned_transcript_enc = case when transcript is null then null else cleaned_transcript_enc end
       where id = ${entryId} returning id
    `;
    return rows.length > 0;
  }
  const rows = await sql`
    update public.entries e
       set cleaned_transcript = e.transcript,
           cleaned_transcript_enc = case when e.transcript is null then null else e.cleaned_transcript_enc end
      from public.pipeline_jobs j
     where e.id = ${entryId}
       and j.entry_id = e.id
       and j.attempt = ${attempt}
       and j.status = 'running'
       and e.status <> 'failed'
    returning e.id
  `;
  return rows.length > 0;
}

/**
 * Thrown when the entry was re-owned between the unlocked owner read and the account lock.
 *
 * {@link completeTranscription} refuses rather than re-targets, which is the opposite of
 * {@link failTranscription}, and the difference is the write. Failing an entry and
 * registering its vendor copy is the right write for either owner, so that one can re-lock
 * and carry on. A COMPLETION carries a withdrawal decision taken outside the transaction,
 * against the OLD owner -- the webhook gates on the entry's owner as it read it (index.ts) --
 * so writing for the destination would enqueue entry_pipeline for an account nobody gated,
 * turning a lock bug into a collection-enforcement one. The destination is precisely the
 * account most likely to have withdrawn: an anonymous take is claimed INTO a signed-in one.
 *
 * Throwing rolls the transaction back (releasing the transaction-scoped lock), writes
 * nothing, and reaches the webhook handler's catch, which answers 500 WITHOUT running the
 * `deleteTranscript` that sits below the call -- so AssemblyAI still holds the only copy of
 * the words and the redelivery can fetch them again. That redelivery re-reads the owner,
 * gates the account that actually owns the entry, and routes to
 * withholdCompletedTranscription or back here against a settled owner. `claim_anonymous_data`
 * can move an entry at most once (its source must be `is_anonymous` and it deletes that
 * account as its last step), so the retry cannot meet this again.
 */
export class EntryReownedError extends Error {
  constructor(entryId: string) {
    super(`entry ${entryId} was re-owned before the account lock`);
    this.name = "EntryReownedError";
  }
}

/**
 * Atomically hand a completed transcription off to the enrichment pipeline: write the
 * transcript, flip the entry to 'received', clear transcript_provider_id, AND enqueue
 * entry_pipeline — all in ONE transaction.
 *
 * These two writes MUST NOT be separate statements. The transcription webhook only
 * applies a delivery while the entry is still eligible (see
 * {@link canCompleteTranscription} and handleTranscriptionWebhook). That guard reads
 * exactly the state this update mutates, so if the update committed and the enqueue
 * then failed, the 500 we return would buy nothing: the retried webhook would see an
 * entry no longer awaiting this transcription, ack, and discard — stranding the entry
 * in 'received' holding a transcript that never reaches enrichment. Committing both or
 * neither is what keeps the retry path meaningful.
 *
 * Also accepts entries reconcile_stuck_transcriptions already marked failed with
 * {@link TRANSCRIPTION_TIMEOUT_CODE}: a late-but-valid completion webhook can still
 * recover the transcript instead of discarding it.
 *
 * Held under `lock_account_for_write` for the whole transaction, alongside
 * {@link failTranscription} and the withdrawal confirming pass — see the comment on the
 * lock itself for which interleaving that rules out.
 */
export async function completeTranscription(
  entryId: string,
  expectedProviderId: string,
  transcript: string,
  queue: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const applied = await sql.begin(async (tx) => {
    // Under the account lock, for the same reason failTranscription is (GOO-685). This
    // transaction ends with a q_entry_pipeline send, and an empty q_entry_pipeline is one of
    // the things the withdrawal confirming pass reads to decide an episode is enforced. The
    // send is invisible until commit, so unlocked the two can interleave the wrong way round:
    // the confirming pass snapshots the queues while this transaction is still open, stamps
    // effective_at, commits -- and then this one commits a message that enqueues fresh
    // processing for an account already reported as no longer being processed. Taking the lock
    // first leaves only the two orderings that are honest: this commits first and the readiness
    // check sees the queued work, or the stamp lands first and this transaction is behind it.
    //
    // A GUESS AT WHICH ACCOUNT TO LOCK, and it is not trusted after the lock is taken. No
    // entry row at all means there is nothing this delivery could ever have applied to, which
    // is the same false the UPDATE would have returned.
    //
    // The guarded UPDATE below does not answer this, however much its predicate covers: it
    // tests id, transcript, provider id and status, never user_id, so it applies just as
    // happily to a destination-owned entry. What the re-read protects is not the write but the
    // SERIALISATION the lock exists for -- a lock taken on the account that USED to own this
    // entry serialises this transaction against nobody, and the destination's confirming pass
    // can snapshot its queues, find q_entry_pipeline empty because this send has not committed,
    // and stamp effective_at over work this transaction is about to queue for it.
    const owner = await tx<{ user_id: string }[]>`
      select user_id from public.entries where id = ${entryId}
    `;
    if (!owner[0]) return false;
    await tx`select public.lock_account_for_write(${owner[0].user_id}::uuid)`;
    // The read that decides, the same shape failTranscription uses. Read committed gives each
    // statement its own snapshot, so this one sees a `claim_anonymous_data` that committed
    // while the lock above was being waited on. The claim takes lock_account_for_write(v_anon)
    // before it re-owns anything, so there is no third ordering: either it is already visible
    // here, or it cannot commit until this transaction has.
    const locked = await tx<{ user_id: string }[]>`
      select user_id from public.entries where id = ${entryId}
    `;
    if (!locked[0]) return false;
    // Locked the wrong account. Refuse -- see {@link EntryReownedError} for why this one may
    // not re-target the way failTranscription does.
    if (locked[0].user_id !== owner[0].user_id) throw new EntryReownedError(entryId);
    const rows = await tx`
      update public.entries
         set transcript = ${transcript},
             status = 'received',
             transcript_provider_id = null,
             analysis_error = null,
             analysis_error_code = null
       where id = ${entryId}
         -- Not written yet, in either copy (GOO-1120): the sealed one outlives the plaintext.
         and transcript is null and transcript_enc is null
         and transcript_provider_id = ${expectedProviderId}
         and (
           status = 'transcribing'
           or (status = 'failed' and analysis_error_code = ${TRANSCRIPTION_TIMEOUT_CODE})
         )
         -- GOO-1040: never under a begun single-entry delete. Its status is frozen (the trigger
         -- entries_refuse_status_change_while_deleting raises entry_deleting), so without this
         -- a late completion for a take the stuck sweep timed out answered 500 and AssemblyAI
         -- retried it until delete_entry removed the row. A non-match is a stale delivery: the
         -- webhook acks it "ignored" and still erases the provider copy.
         and deleting_at is null
      returning id
    `;
    // Re-check inside the transaction, not just in the caller. The webhook guard reads
    // the row over a separate connection moments earlier, so between that read and this
    // write the entry can legitimately move on. Making the guard part of the UPDATE's
    // own predicate closes that window: the row is re-read under the write lock, so
    // the check and the write are one step. Only timeout-failed rows may be recovered;
    // other terminal failures stay terminal.
    if (rows.length === 0) return false;
    // reconcile_stuck_transcriptions fails the pipeline_jobs row alongside the entry.
    // Reset a failed job so entry_pipeline's claimJob can run; a still-'running' job
    // (the normal path) is untouched.
    await tx`
      update public.pipeline_jobs
         set status = 'pending', stage = 'received', attempt = 0, error = null, updated_at = now()
       where entry_id = ${entryId} and status = 'failed'
    `;
    // Stamp the generation the message is for, read back inside this transaction so it is
    // the number the claim will have to match (GOO-659). Reading it here rather than
    // taking it from the caller is what keeps it correct across the reset just above: a
    // recovered timeout-failed job transitions into 'pending', which the 20260920000014
    // trigger turns into a NEW generation, and a payload built before this statement would
    // name the superseded one and be refused on arrival.
    //
    // No job row is possible -- reconcile can have deleted nothing, but a client can call
    // the webhook for an entry whose job never existed -- so the field is omitted rather
    // than sent as null, matching what the RPCs enqueue.
    const jobRow = await tx<{ attempt: number }[]>`
      select attempt from public.pipeline_jobs where entry_id = ${entryId}
    `;
    const generation = jobRow[0]?.attempt;
    // The uid the message carries comes from the read UNDER THE LOCK, never from the caller's
    // payload. index.ts builds that payload from a getEntry that ran before this transaction
    // opened, so a claim committing in between -- early enough that both reads above agree, so
    // that this function never sees a disagreement -- would otherwise ship a uid that no longer
    // owns the entry. worker.ts's re-own handoff rewrites it for exactly this reason. The
    // confirming pass's readiness joins q_entry_pipeline by entry_id as well as by uid, so a
    // stale uid is survivable; it should still not be sent.
    const stamped = {
      ...payload,
      user_id: locked[0].user_id,
      ...(generation === undefined ? {} : { generation: Number(generation) }),
    };
    await tx`select pgmq.send(${queue}, ${JSON.stringify(stamped)}::text::jsonb)`;
    return true;
  });
  return applied as boolean;
}

/**
 * Mark an entry AND its pipeline job failed in one transaction, unconditionally.
 *
 * The guarded {@link failTranscription} is for the webhook, where the entry must still
 * be awaiting a specific transcription. This one is for callers that have already
 * decided the work is over regardless of the entry's current state — the worker's
 * max-delivery-attempts poison guard. Split writes there could leave the entry 'failed'
 * with its job row stuck 'running', which is the same inconsistency the sweep and the
 * webhook were both just fixed for.
 */
/**
 * Thrown to roll the transaction back when the entry matched but the job did not: the job
 * moved to a newer generation between the two statements, so the entry write is stale too
 * and must not stand on its own. The caller treats it as "someone else owns this run now".
 */
export class StaleGenerationError extends Error {
  constructor(entryId: string) {
    super(`pipeline_jobs generation moved on for ${entryId}`);
    this.name = "StaleGenerationError";
  }
}

/**
 * What makes THIS run still the current one. At least one field must be given -- the
 * parameter is required rather than optional on purpose: an optional guard is one a new
 * call site skips by accident, which is exactly how the unguarded paths got here.
 */
export interface TerminalGuard {
  /** The account the caller believes owns the entry. A claim moves it. */
  owner?: string;
  /** The pipeline_jobs generation the caller claimed at. reanalyze_entry moves past it. */
  attempt?: number;
  /** The entry status the caller believes it is acting on, for paths that never claimed. */
  entryStatus?: string;
}

/**
 * `code` is what the entry gets: analysis_error_code is set to it and analysis_error to its fixed
 * copy, never free text, because the app renders analysis_error to the user (GOO-1039).
 * `jobError` is operator detail for pipeline_jobs.error and is unchanged by that.
 */
export async function failEntryAndJob(
  entryId: string,
  code: AnalysisErrorCode,
  jobError: string,
  guard: TerminalGuard,
): Promise<boolean> {
  const { owner: expectedOwner, attempt, entryStatus } = guard;
  return await sql.begin(async (tx) => {
    // The owner check belongs IN the predicate, not in a read above the call. Resolving the
    // owner first and then failing leaves a window: claim_anonymous_data can commit in
    // between, and the worker then marks a healthy destination-owned entry failed. For an
    // already-submitted take the audio is gone, so the real transcript is discarded when it
    // arrives. Making it one guarded UPDATE is the same shape as handleTranscriptionWebhook,
    // whose guard is likewise part of the statement rather than a separate read (GOO-659).
    const rows = await tx`
      update public.entries
         set status = 'failed', analysis_error = ${analysisErrorCopy(code)}, analysis_error_code = ${code}
       where id = ${entryId}
         ${expectedOwner === undefined ? tx`` : tx`and user_id = ${expectedOwner}`}
         ${entryStatus === undefined ? tx`` : tx`and status = ${entryStatus}`}
         -- GOO-1040: a begun single-entry delete freezes the status (entry_deleting). The decision
         -- to fail is about a run the delete has overtaken, so it is a non-match like any other
         -- stale delivery; callers that must tell it apart read entries.deleting_at (worker.ts).
         and deleting_at is null
      returning id
    `;
    if (rows.length === 0) return false;
    // The job half carries the GENERATION guard, for the other way this write can be
    // stale: reanalyze_entry resets the job and enqueues a retry without changing user_id,
    // so the owner predicate above says nothing about it. A run that claimed an older
    // generation must not mark the fresh one terminal -- claimJob would then skip the
    // message the RPC just enqueued and the entry would sit at 'received' forever.
    const job = await tx`
      update public.pipeline_jobs
         set status = 'failed', error = ${jobError}, updated_at = now()
       where entry_id = ${entryId}
         -- Never turn a finished job back into a failure. The poison path reads the status
         -- and then writes, and a concurrent worker can complete the SAME generation in
         -- between; without this the write would flip 'done' to 'failed' and the user would
         -- be shown a successful run as failed, with the redelivery retired behind it.
         and status <> 'done'
         ${attempt === undefined ? tx`` : tx`and attempt = ${attempt}`}
      returning entry_id
    `;
    if (job.length === 0) {
      // Zero rows has two causes and they need opposite answers. A job row that exists but
      // carries a different generation means a newer run owns this entry -- roll back, the
      // entry write is stale too. NO job row at all is the poison guard's own case: it
      // deliberately fails an entry whose job never appeared, and throwing there would
      // strand the entry non-terminal with nothing left to drive it.
      const present = await tx`select 1 from public.pipeline_jobs where entry_id = ${entryId}`;
      if (present.length > 0) throw new StaleGenerationError(entryId);
    }
    return true;
  });
}

/**
 * How many times {@link failTranscription} will re-target after finding the account it
 * locked is no longer the one it is writing for.
 *
 * Two would do. `claim_anonymous_data` requires its source to be `is_anonymous` and deletes
 * that account as its last step, so an entry can be re-owned AT MOST ONCE and the second
 * round always reads a destination that cannot move again. The third round exists only so
 * that an assumption about the claim changing does not turn into a silent wrong-account
 * write: exhausting it throws, which leaves the webhook unacked for redelivery rather than
 * registering a deletion under an account that does not own the transcript.
 */
const OWNER_RETARGET_ROUNDS = 3;

/**
 * Terminal-failure counterpart to {@link completeTranscription}: mark the entry failed
 * and fail its pipeline_jobs row in ONE transaction, under the same in-transaction
 * guard.
 *
 * Same two reasons as the success path. Split writes could leave an entry 'failed'
 * while its job row stays 'running' forever (breaking job observability and the
 * reconcile sweep), and an unconditional update could flip an entry that has already
 * moved on. Returns false when the entry is no longer awaiting this transcription, so
 * the caller can ack without having written anything.
 *
 * The owner is read TWICE, and the second read is the one that matters. The first is
 * unlocked and can only ever be a guess: `claim_anonymous_data` re-owns `entries` and
 * `pipeline_jobs` in one transaction, so a claim committing between that SELECT and
 * `lock_account_for_write` below leaves this transaction holding the ANONYMOUS account's
 * lock while it fails a destination-owned entry and registers a deletion against the
 * destination. The destination's confirming pass holds a different lock, so nothing
 * serialises the two: it can take its readiness snapshot, see no outstanding vendor copy,
 * and stamp `effective_at` in the gap before this transaction's `deletion_register` row
 * lands — the exact outcome the lock was added to make impossible.
 *
 * Re-reading UNDER the lock is what closes it, and it closes it in both directions.
 * The claim takes `lock_account_for_write(v_anon)` before it re-owns anything, so once
 * this transaction holds the anonymous account's lock the claim either has already
 * committed — and the re-read sees the destination — or it cannot commit until this one
 * does, and the re-read agreeing means the guess was right and stays right. There is no
 * third ordering, which is the same argument `reserveTranscriptionSubmission` makes.
 *
 * A disagreement is re-targeted rather than aborted. Aborting would be silent: the only
 * caller (the AssemblyAI webhook, index.ts) discards the return value and acks, so a
 * refusal here would leave the entry stuck at 'transcribing' behind a 'running' job with
 * the vendor copy unregistered. The retry re-reads, locks the account it actually found,
 * and writes there.
 */
export async function failTranscription(
  entryId: string,
  expectedProviderId: string,
  // The entry's code; its copy is what the app shows. See failEntryAndJob (GOO-1039).
  code: AnalysisErrorCode,
  jobError: string,
): Promise<boolean> {
  for (let round = 0; round < OWNER_RETARGET_ROUNDS; round += 1) {
    const outcome = await sql.begin(async (tx) => {
      // A guess at which account to lock. It is NOT trusted after the lock is taken.
      const owner = await tx<{ user_id: string }[]>`
        select user_id from public.entries where id = ${entryId}
      `;
      if (!owner[0]) return "absent" as const;
      // Serialise against the withdrawal confirming pass (withdrawalGate.ts). It reads the
      // account's outstanding vendor transcripts and then stamps effective_at; this
      // transaction adds BOTH a provider id on a failed entry and a deletion_register row.
      // Landing between that snapshot and the stamp would report a withdrawal as enforced
      // with a vendor copy nobody has asked AssemblyAI to erase. The same lock is what
      // makes the two orderings the only two possible ones.
      await tx`select public.lock_account_for_write(${owner[0].user_id}::uuid)`;
      // The read that decides. Read committed gives each statement its own snapshot, so
      // this one sees a claim that committed while the lock above was being waited on.
      const locked = await tx<{ user_id: string }[]>`
        select user_id from public.entries where id = ${entryId}
      `;
      if (!locked[0]) return "absent" as const;
      // Locked the wrong account. Roll back — which also releases the lock, since it is
      // transaction-scoped — and come round again against the owner that is actually there.
      if (locked[0].user_id !== owner[0].user_id) return "moved" as const;
      const rows = await tx<{ id: string; user_id: string }[]>`
        update public.entries
           set status = 'failed', analysis_error = ${analysisErrorCopy(code)}, analysis_error_code = ${code}
         where id = ${entryId}
           and status = 'transcribing'
           and transcript_provider_id = ${expectedProviderId}
           -- GOO-1040: never under a begun delete (its status is frozen); the webhook acks it as
           -- stale and erases the provider copy, which begin_entry_delete also registered.
           and deleting_at is null
        returning id, user_id
      `;
      if (rows.length === 0) return "absent" as const;
      await tx`
        update public.pipeline_jobs
           set status = 'failed', error = ${jobError}, updated_at = now()
         where entry_id = ${entryId}
      `;
      // Anchored on the ENTRY as well as the uid (20260923000013). The uid alone is not
      // enough even though this transaction just confirmed it: `claim_anonymous_data` can
      // re-own the entry AFTER this commit and then delete the account, and it does not
      // reattribute this table. What kept such a row reachable before the column existed was
      // the confirming pass's third anchor — an entry whose `transcript_provider_id` equals
      // the ref — and this row's provider id stays on the entry only until something clears
      // it. Three paths do, by design: `withholdCompletedTranscription` nulls it in the same
      // transaction that registers the erasure, `completeTranscription` clears it on success,
      // and `submit_entry`'s re-admit clears it when the client replays a failed take
      // (20260921000001). After any of those plus a claim, an unanchored row is reachable by
      // nothing and the destination's pass stamps `record_withdrawal_effective(id, 0)` over a
      // live vendor copy.
      //
      // The id comes from the guarded update's own `returning`, not from the argument: that
      // is the row this transaction PROVED it owns, and a value out of the column needs no
      // uuid validation the way a URL-sourced one does (see registerVendorUpload).
      //
      // `do update`, not `do nothing`. A row for this ref written before there was a column
      // to anchor into — every worker between 20260920000002 and 20260923000013 wrote them
      // — would otherwise keep its null anchor through a writer that knew the entry.
      // Coalescing so an existing anchor is never overwritten, bounded to `erased_at is null`
      // so a confirmed erasure is never reopened, and it touches the anchor only: `user_id`,
      // `attempts` and `last_error` keep whatever the drain earned.
      await tx`
        insert into public.deletion_register (user_id, entry_id, artifact_kind, artifact_ref)
        values (${rows[0]!.user_id}, ${rows[0]!.id}::uuid, 'assemblyai_transcript',
                ${expectedProviderId})
        on conflict (artifact_kind, artifact_ref) do update
           set entry_id = coalesce(excluded.entry_id, deletion_register.entry_id)
         where deletion_register.erased_at is null
      `;
      return "applied" as const;
    });
    if (outcome !== "moved") return outcome === "applied";
    console.warn("worker: transcription failure re-targeted, the entry was re-owned", entryId);
  }
  // Unreachable while a claim can only move an entry once. Throwing rather than returning
  // leaves the webhook unacked: a redelivery is recoverable, a deletion_register row filed
  // under the wrong account is not.
  throw new Error(`failTranscription: ${entryId} was re-owned ${OWNER_RETARGET_ROUNDS} times`);
}

/**
 * Claim the job for processing. Returns the new attempt count, or null if the
 * job is already terminal (done/failed) — the message is then a stale redelivery.
 *
 * BOTH terminal states are excluded. Previously only 'done' was, which contradicted
 * this contract: a job that failJob had already marked 'failed' was re-claimed and
 * fully reprocessed whenever its message came back (retireMessage threw, or the
 * Cloud Run instance recycled before the retire landed), burning LLM spend on an
 * entry the user was already shown as failed, once per redelivery until the
 * max-attempts guard in worker.ts finally retired it.
 *
 * This does NOT disable retries. The normal failure path retires its message, so a
 * redelivery of a 'failed' job only ever happens by accident, never by design; and a
 * user-initiated retry goes through reanalyze_entry (20260621000003), which resets
 * the row to status='pending' + attempt=0 and is therefore claimable again.
 * 'running' is deliberately still claimable — that is the in-flight redelivery case
 * processTranscription depends on (see its transcriptProviderId guard).
 *
 * `generation` is the attempt the MESSAGE was enqueued for, and passing it turns the claim
 * into a generation check that cannot race: the row is re-read under the write lock, so
 * "is this message still current" and "claim it" are one step rather than a read whose
 * answer can be stale by the time it is acted on (GOO-659). A mismatch returns null, which
 * the caller reports as `skipped` and the drain retires.
 *
 * Retiring on a mismatch is only correct because reconcile_abandoned_pipeline_jobs
 * (20260920000015) exists. Before it, redelivery was the ONLY thing that recovered a run
 * whose worker crashed, so a message that looked stale might be the sole remaining copy of
 * live work — discarding it would strand the entry at 'running' with nothing to drive it.
 * The sweep now recovers that case on its own, which is what makes the stale message
 * genuinely redundant rather than merely suspicious.
 *
 * The OWNER comes back from the same statement, joined from entries. It used to be read
 * before the claim and trusted afterwards, which left a window: claimJob tests the entry
 * id, the job status and the generation, never the owner, so a claim_anonymous_data commit
 * landing between that read and this one let a worker take the destination's job while
 * still holding the anonymous uid -- writing under the wrong account, and advancing the
 * generation so the destination's own replacement message was refused as stale. Returning
 * it from the claiming UPDATE makes "who owns this" and "claim it" one step, with no extra
 * round trip to go stale in.
 *
 * A null `generation` skips the check entirely. Messages enqueued before this shipped
 * carry no generation, and they must keep draining on the old permissive behaviour rather
 * than be retired wholesale on their first read.
 */
export async function claimJob(
  entryId: string,
  generation: number | null = null,
): Promise<{ attempt: number; ownerId: string } | null> {
  const rows = await sql<{ attempt: number; owner_id: string }[]>`
    update public.pipeline_jobs j
    set status = 'running', attempt = attempt + 1, updated_at = now()
    from public.entries e
    where j.entry_id = ${entryId} and e.id = j.entry_id
      and j.status not in ('done', 'failed')
      and (${generation}::int is null or j.attempt = ${generation}::int)
    returning j.attempt, e.user_id as owner_id
  `;
  const row = rows[0];
  return row ? { attempt: row.attempt, ownerId: row.owner_id } : null;
}

/**
 * Move the job's progress display to `stage`, for the run that still owns it (GOO-659).
 *
 * Guarded on the generation because this is a MID-RUN write, not a terminal one: a
 * reanalysis can reset the job while a run is in its stage loop, and an old run still
 * ticking through its stages would otherwise drag the progress the user is watching
 * backwards through the new run's.
 */
export async function setJobStage(entryId: string, stage: string, attempt: number): Promise<void> {
  await sql`
    update public.pipeline_jobs
       set stage = ${stage}, updated_at = now()
     where entry_id = ${entryId} and attempt = ${attempt}
  `;
}

/**
 * Mark the job complete, and report whether THIS call is the one that did it (GOO-551).
 *
 * Completion is a transition OUT OF 'running', not merely "not yet done". The weaker
 * `status <> 'done'` let a generation that had already been FAILED be completed: the poison
 * guard in worker.ts can call failEntryAndJob on the generation a run is still executing,
 * and that run then reaches this line with the entry already showing the user a failure.
 * Under `<> 'done'` the row flipped failed -> done and returned true, so the caller went on
 * to charge the trial, enqueue post-enrichment and push "your entry is ready" for an entry
 * whose own row still said failed. Requiring 'running' makes the claim the only thing this
 * can complete, so whichever of the two terminal writes lands first is the one that stands.
 *
 * A second completion of the same job still writes nothing and returns false — it now finds
 * 'done' rather than failing the `<> 'done'` test. Everything processEntry does after this
 * line is a duplicate the user can see if it runs twice, so the caller stops on false.
 *
 * Not a lease, and deliberately not one: see {@link claimJob}'s comment and the header of
 * 20260916000001_trial_charge_once_per_entry.sql. Claiming stays permissive because
 * processTranscription depends on redelivery; only the COMPLETION is made once-only.
 */
export async function completeJob(entryId: string, attempt: number): Promise<boolean> {
  const rows = await sql`
    update public.pipeline_jobs
       set status = 'done', stage = 'enriched', updated_at = now()
     where entry_id = ${entryId} and status = 'running' and attempt = ${attempt}
    returning entry_id
  `;
  return rows.length > 0;
}

/**
 * How long (entries 'enriched', pipeline_jobs 'running') may persist before it counts as a
 * completion nobody is driving.
 *
 * NOT a second opinion on reconcile_abandoned_pipeline_jobs' 15-minute heartbeat, and not
 * comparable to it: the two measure different windows, which is exactly why this one can be
 * short.
 *
 * That heartbeat asks "has any stage written recently", so it has to outlast the longest
 * single stage -- minutes of LLM work -- and it came out equal to the pgmq lease. This one
 * asks a question whose answer is bounded by a single statement. processEntry writes
 * 'enriched' (pipeline.ts) and the very next thing it does is completeJob, so on a LIVE run
 * this pair exists for one round trip. Nothing legitimate holds it: reanalyze_entry and the
 * admit RPCs reset the entry to 'received' in the same transaction that resets the job, so a
 * fresh run is never 'enriched' + 'running' for longer than that same statement. Two minutes
 * is therefore four orders of magnitude of headroom over the window it has to clear.
 *
 * SHORTER THAN A pgmq LEASE ON PURPOSE, and that is what makes this sweep -- rather than any
 * branch reached by a redelivery -- the finisher for the pair. A bound equal to or longer
 * than the lease can never fire on the delivery that carries it: a dead run whose last stage
 * write landed X seconds into its own 900-second lease is redelivered at lease-start + 900 +
 * delta, so `updated_at < now() - 15 minutes` reduces to X < delta, delta being the drain's
 * two-second poll gap, and a run that reached 'enriched' has X in the minutes. That
 * arithmetic is why parkWithdrawnMessage no longer tries: this sweep needs no delivery at all.
 *
 * Expressed in seconds rather than as an interval string so the relationship to
 * `config.visibilityTimeoutSec` can be asserted rather than described.
 */
export const STRANDED_COMPLETION_GRACE_SECONDS = 120;

/** An enriched entry whose job never made the 'running' -> 'done' transition. */
export interface StrandedCompletion {
  entryId: string;
  userId: string;
  /** The generation the abandoned run held. The finisher refuses any other. */
  attempt: number;
  /** GOO-620: the entry's lane. The sweep sends no completion push for an import. */
  source?: "take" | "import";
}

/**
 * Entries presented to the user as finished whose pipeline job is still 'running' (GOO-685).
 *
 * THE STATE THIS EXISTS FOR. processEntry writes entries.status = 'enriched' and only then
 * calls completeJob; an instance that dies between the two leaves that pair behind, and
 * nothing in the system looks at it. reconcile_abandoned_pipeline_jobs (20260920000015)
 * excludes 'enriched' on purpose -- its recovery is a reset and a requeue, which for a
 * finished entry would re-run a pipeline whose result is already on screen. Both
 * transcription sweeps require 'transcribing'. reinstate_account_processing replays only
 * entries at 'received'. So the pair used to be terminal in the worst sense: everything
 * after completeJob -- the trial charge, the post-enrichment enqueue (and with it the
 * embedding, the summaries and the suggested prompts), the completion push -- was lost for
 * that entry permanently.
 *
 * It is reachable with no withdrawal anywhere in the story: an ordinary crash in that
 * window is enough. The withdrawal park reaches the same pair from the other side, by
 * retiring the delivery that carried it.
 *
 * BOTH CLOCKS MUST BE STALE. entries.updated_at alone would misread one live case: a legacy
 * message carrying no generation can re-claim an already-enriched entry, and between that
 * claim and the first stage's own entry write the pair is genuine but alive. claimJob and
 * setJobStage both bump pipeline_jobs.updated_at, so requiring the job row to be quiet too
 * excludes every fresh claim. Neither clock is the lease.
 *
 * Read-only, and deliberately not the write: the decision is re-taken under the row lock by
 * {@link finishStrandedCompletion}, so nothing here is acted on from a snapshot.
 */
export async function findStrandedCompletions(limit: number): Promise<StrandedCompletion[]> {
  const rows = await sql<{ entry_id: string; user_id: string; attempt: number; source: "take" | "import" }[]>`
    select j.entry_id, e.user_id, j.attempt, e.source
      from public.pipeline_jobs j
      join public.entries e on e.id = j.entry_id
     where j.status = 'running'
       and e.status = 'enriched'
       and e.updated_at < now() - (${STRANDED_COMPLETION_GRACE_SECONDS}::int * interval '1 second')
       and j.updated_at < now() - (${STRANDED_COMPLETION_GRACE_SECONDS}::int * interval '1 second')
     order by e.updated_at
     limit ${limit}
  `;
  return rows.map((r) => ({
    entryId: r.entry_id,
    userId: r.user_id,
    attempt: Number(r.attempt),
    source: r.source,
  }));
}

/**
 * Finish one stranded completion exactly as completeJob would, and report whether THIS call
 * did it.
 *
 * NOT A SECOND DRIVER. The predicate is completeJob's own once-only transition -- 'running'
 * -> 'done' at a named generation -- with the stranded-pair conditions added, so a live run
 * and this sweep cannot both own the same completion: whichever UPDATE lands first is the
 * one that stands, and the other matches nothing and returns false. That is the same
 * contract processEntry already acts on when completeJob returns false (it stops, because
 * the post-completion effects belong to whoever won), and it is why the caller may own
 * those effects when this returns true.
 *
 * The whole predicate is re-evaluated here rather than trusted from the scan: the
 * generation, the entry status and both clocks. A reanalysis committing between the scan
 * and this write advances the generation and puts the entry back to 'received', and either
 * half is enough to refuse.
 *
 * The post_enrichment send is in the SAME transaction as the transition, for the same reason
 * completeTranscription puts its update and its enqueue in one: this is the LAST chance to
 * queue that work. Both halves of the sweep require j.status = 'running', so once the
 * transition commits the pair is unreachable, and a crash before a separate send would leave
 * the entry permanently without an embedding, summaries or prompts with nothing to notice.
 * That is also why {@link enqueueUnlessWithdrawn} cannot be used here even though it is
 * otherwise exactly the gated send this wants: it puts the send in a SECOND transaction.
 *
 * SO THE LOCK AND THE GATE COME INSIDE. The confirming pass proves "queued jobs stopped"
 * partly by finding q_post_enrichment empty for the account, and its readiness has NO clause
 * that an ('enriched', 'running') pair matches -- its only pipeline_jobs clause requires the
 * entry to be 'transcribing'. So nothing holds the stamp back while this sweep runs, and a
 * gate answer read outside this transaction is a snapshot the stamp can overtake: the pass
 * takes the account lock, finds all four queues empty, stamps effective_at with
 * unerased_vendor_copies = 0, and then this transaction commits LLM work onto q_post_enrichment
 * for the account just certified as no longer being processed. The certificate is the thing
 * this whole change exists to keep truthful, and record_withdrawal_effective refuses a second
 * stamp, so that record is permanently false. (Nothing is actually COLLECTED: drainPostEnrichment
 * re-gates at consumption and drops the message. But that holds only while every consuming
 * revision carries that gate, and service.yaml runs two across a swap.)
 *
 * Taking `lock_account_for_write` as the FIRST statement -- before the pipeline_jobs UPDATE,
 * which is the order 20260923000011 uses, so the advisory lock and the row locks cannot be
 * acquired in opposite orders -- and re-reading processing_withdrawals under it leaves only
 * the two honest orderings: this commits first and the pass sees the message, or the stamp
 * lands first and the read here sees the withdrawal and sends nothing. The blocking lock, not
 * `try_lock_account_for_write`: the try-lock in the pg_cron sweeps is there because pg_cron
 * arms no lock_timeout, and a transition that must not be skipped has nothing to do with a
 * refusal.
 *
 * The gate is re-taken here rather than passed in, which is why the caller's boolean is gone
 * from the signature: a decision handed across a transaction boundary is the race, not a fix
 * for it. What the caller keeps is the policy this applies -- queueWithdrawalAction drops
 * post_enrichment for a withdrawn account, the same answer drainPostEnrichment gives the
 * message at consumption time.
 *
 * The paragraph this replaces claimed no lock was needed, citing
 * reconcile_abandoned_pipeline_jobs as precedent. 20260923000011 gave that sweep the lock and
 * the gate, for this exact timeline.
 */
export async function finishStrandedCompletion(
  entryId: string,
  userId: string,
  attempt: number,
): Promise<boolean> {
  return await sql.begin(async (tx) => {
    // findStrandedCompletions reads user_id from entries, a uuid column, so production cannot
    // reach the false branch. The guard is the shape collectionGate and enqueueUnlessWithdrawn
    // both use, and it keeps a literal id in a unit suite from driving lock_account_for_write
    // into a 22P02 that production never sees.
    const lockable = isUuid(userId);
    if (lockable) await tx`select public.lock_account_for_write(${userId}::uuid)`;
    const rows = await tx<{ entry_id: string }[]>`
      update public.pipeline_jobs j
         set status = 'done', stage = 'enriched', updated_at = now()
        from public.entries e
       where j.entry_id = ${entryId}
         and e.id = j.entry_id
         and j.user_id = ${userId}
         and e.user_id = ${userId}
         and j.status = 'running'
         and j.attempt = ${attempt}
         and e.status = 'enriched'
         and e.updated_at < now() - (${STRANDED_COMPLETION_GRACE_SECONDS}::int * interval '1 second')
         and j.updated_at < now() - (${STRANDED_COMPLETION_GRACE_SECONDS}::int * interval '1 second')
      returning j.entry_id
    `;
    if (rows.length === 0) return false;
    // Read the fact under the lock, then apply the policy to it. Splitting the two is what
    // makes this a gate rather than a second copy of the caller's snapshot.
    const withdrawn = lockable
      ? await tx<{ active: boolean }[]>`
          select exists (
            select 1
              from public.processing_withdrawals
             where user_id = ${userId}
               and app = 'goodparts'
               and scope = 'collection'
               and reinstated_at is null
          ) as active
        `
      : [{ active: false }];
    const enqueuePostEnrichment =
      !withdrawn[0]?.active || queueWithdrawalAction("post_enrichment") !== "drop";
    if (enqueuePostEnrichment) {
      await tx`select pgmq.send('post_enrichment', ${JSON.stringify({
        entry_id: entryId,
        user_id: userId,
        // The generation the recovered run completed under, same as processEntry sends, so
        // a reanalysis started while this message is queued can still reject it as stale.
        generation: attempt,
      })}::text::jsonb)`;
    }
    return true;
  });
}

/**
 * The job row's status, or null when there is no job row.
 *
 * Read by drainEntryPipeline's max-delivery-attempts guard to tell a genuinely stuck entry
 * apart from a finished one whose retire never landed. Null is not "finished": absence
 * proves nothing, and treating it as success would retire a stuck entry with no failure
 * recorded and nothing left to retry into.
 */
/**
 * A job row as the poison guard observed it. The generation comes back with the status
 * because a terminal write made on the strength of that read has to name the generation it
 * saw -- otherwise a reanalysis or a newer claim landing in between is failed by a decision
 * taken about a run that is already over.
 */
export interface JobSnapshot {
  status: string;
  attempt: number;
}

export async function getJobStatus(entryId: string): Promise<JobSnapshot | null> {
  const rows = await sql<{ status: string; attempt: number }[]>`
    select status, attempt from public.pipeline_jobs where entry_id = ${entryId}
  `;
  const row = rows[0];
  return row ? { status: row.status, attempt: Number(row.attempt) } : null;
}


/**
 * Count an entry toward its owner's lifetime trial usage, at most once ever (GOO-551).
 *
 * Returns whether this call was the one that charged. False means the entry was already
 * counted — the ordinary outcome of a re-analysis, not an error.
 *
 * Keyed on the ENTRY, not the user. `reanalyze_entry` resets the job and re-enqueues with
 * no guard on the entry's state, so the pipeline legitimately runs again; the old
 * `incrementTrial(userId)` had nothing to stop it charging a second of five free entries
 * against a hard cap with no refund path.
 *
 * `where trial_counted_at is null` is sufficient without an advisory lock: under READ
 * COMMITTED a concurrent second UPDATE blocks on the row lock, then re-evaluates its
 * predicate against the committed row rather than its original snapshot, and matches
 * nothing. Proven in integration/trial-charge-once.integration.test.ts.
 *
 * The owner comes from the entry row, never from the queued payload. `claim_anonymous_data`
 * re-owns entries without rewriting queued pgmq messages, so a message can still carry the
 * pre-merge uid; charging that would credit an account that no longer holds the entry —
 * and, after the merge, no longer exists.
 *
 * Both writes are one transaction. A stamp without its increment would silently forfeit
 * the charge forever, so a missing profiles row rolls the stamp back and throws. The
 * caller runs this inside afterCompletion, which reports at warning and never fails a
 * finished entry over it.
 */
export async function chargeTrialOnce(entryId: string): Promise<boolean> {
  const charged = await sql.begin(async (tx) => {
    const owners = await tx<{ user_id: string }[]>`
      update public.entries
         set trial_counted_at = now()
       where id = ${entryId} and trial_counted_at is null
      returning user_id
    `;
    const owner = owners[0];
    if (!owner) return false;
    const counted = await tx`
      update public.profiles
         set trial_entries_used = trial_entries_used + 1, updated_at = now()
       where user_id = ${owner.user_id}
      returning user_id
    `;
    if (counted.length === 0) {
      // Every submit RPC inserts the profiles row before admitting an entry, so this is
      // an invariant break rather than an expected state. Throwing rolls back the stamp,
      // which keeps the entry chargeable once the row exists again.
      throw new Error("trial charge found no profile row for the entry owner");
    }
    return true;
  });
  return charged as boolean;
}

/**
 * Apply a RevenueCat-derived subscription status (the trial/subscription gate in
 * submit_entry reads this). Upserts so a user who paid before creating any entry
 * still gets a row; the ON CONFLICT WHERE guards event ordering so an
 * out-of-order webhook can't overwrite newer state. Returns rows written (0 when
 * a newer event already applied). FK violation (user_id not in auth.users) is
 * surfaced to the caller: handleRevenueCatWebhook skips a revocation for an
 * account userExists() confirms no longer exists and 5xx's anything else so
 * RevenueCat retries.
 */
export async function upsertSubscription(u: SubscriptionUpdate): Promise<number> {
  const expiresAt = u.expiresAtMs != null ? new Date(u.expiresAtMs).toISOString() : null;
  const eventTime = new Date(u.eventTimeMs).toISOString();
  const rows = await sql<{ user_id: string }[]>`
    insert into public.profiles (user_id, subscription_status, subscription_expires_at, subscription_updated_at)
    values (${u.appUserId}, ${u.status}, ${expiresAt}, ${eventTime})
    on conflict (user_id) do update
      set subscription_status     = excluded.subscription_status,
          subscription_expires_at = excluded.subscription_expires_at,
          subscription_updated_at = excluded.subscription_updated_at
      where public.profiles.subscription_updated_at is null
         or public.profiles.subscription_updated_at < excluded.subscription_updated_at
    returning user_id
  `;
  return rows.length;
}

/** Has this RevenueCat event id already been fully applied? (rc_webhook_events
 * rows are written only AFTER a successful apply — see handleRevenueCatWebhook.) */
export async function rcEventSeen(eventId: string): Promise<boolean> {
  const rows = await sql<{ id: string }[]>`
    select id from public.rc_webhook_events where id = ${eventId}
  `;
  return rows.length > 0;
}

/**
 * Audit/idempotency row for a processed RevenueCat event. The table existed
 * since the init schema but nothing ever wrote it — the ops dashboard's
 * rc_webhook_never alert fired on exactly that gap (0 rows while
 * profiles.subscription_updated_at was being written).
 *
 * The FK retry: user_id references auth.users, and a purchase can race user
 * creation (same race upsertSubscription's caller handles via 5xx-retry). The
 * arrival record matters more than the linkage, so on FK violation (23503) the
 * row is kept with a null user rather than lost.
 */
export async function recordRcEvent(eventId: string, userId: string | null, type: string): Promise<void> {
  try {
    await sql`
      insert into public.rc_webhook_events (id, user_id, type)
      values (${eventId}, ${userId}, ${type})
      on conflict (id) do nothing
    `;
  } catch (err) {
    if ((err as { code?: string }).code !== "23503" || userId === null) throw err;
    await sql`
      insert into public.rc_webhook_events (id, user_id, type)
      values (${eventId}, ${null}, ${type})
      on conflict (id) do nothing
    `;
  }
}

// ---------------------------------------------------------------------------
// deletion_register (GOO-670)
// ---------------------------------------------------------------------------

/** One outstanding artifact an account deletion could not reach. Mirrors the columns the
 *  drain needs; the row itself is the audit trail and is never deleted from here. */
export interface DeletionRegisterRow {
  id: number;
  userId: string;
  artifactKind: string;
  artifactRef: string;
  attempts: number;
}

/**
 * Move vendor rows OF THE NAMED KINDS from vendor_erasure_inbox into deletion_register, at most
 * `limit` of them, keeping their recorded_at. Returns how many it moved (GOO-867; by kind since
 * 20261001000006, GOO-882). The drain names the kinds it can erase, so a kind a later migration
 * adds stays in the inbox until a worker that knows it is deployed.
 */
export async function admitVendorErasureKinds(kinds: readonly string[], limit: number): Promise<number> {
  const rows = await sql<{ moved: number }[]>`
    select public.admit_vendor_erasure_kinds(${[...kinds]}::text[], ${limit}::integer) as moved
  `;
  return Number(rows[0]?.moved ?? 0);
}

/**
 * Whether any of these PostHog distinct ids belongs to a live account: a profile's analytics_id
 * or a claimed_analytics_ids row (public.analytics_ids_owned, 20261001000006, GOO-882).
 */
export async function analyticsIdsOwned(ids: readonly string[]): Promise<boolean> {
  const rows = await sql<{ owned: boolean }[]>`
    select public.analytics_ids_owned(${[...ids]}::text[]) as owned
  `;
  return rows[0]?.owned === true;
}

/** Narrowing for {@link readOutstandingDeletions} (GOO-867). */
export interface OutstandingDeletionOptions {
  /**
   * Kinds this worker cannot act on right now (a vendor whose credentials are unset). Left out
   * in SQL rather than skipped in the worker: the query is oldest-first, so rows the drain
   * would only skip would sit at the head of every batch and starve the erasures that can run.
   */
  skipKinds?: readonly string[];
  /** Kinds that are not read until they are at least `settleSeconds` old. */
  settleKinds?: readonly string[];
  settleSeconds?: number;
}

/**
 * The drain's work queue: outstanding artifacts, oldest registration first, excluding the
 * ones already past the attempts ceiling.
 *
 * Oldest-first because a register row is a promise to a user who has already left — the
 * longest-standing breach of that promise is the one to clear next — and because it makes
 * the batch window advance instead of re-presenting the same head rows every pass.
 *
 * The ceiling is applied in SQL rather than filtered in the worker so a pile of poisoned
 * rows cannot crowd the batch and starve healthy ones behind them forever; they are
 * surfaced separately by {@link countBlockedDeletions}.
 *
 * For the same reason a content_key is left out while any claim_rekey for its user is unerased
 * (GOO-1035): the drain would only skip it, uncharged, so it would never age out of the head of
 * the batch. A blocked rekey is still counted there, and holds its key until an operator clears it.
 * A user_rekey is left out the same way while its user is either end of a claim not yet rekeyed
 * (GOO-1136): it could only skip (user-rekey.ts), so it would hold the head of the batch too.
 */
export async function readOutstandingDeletions(
  limit: number,
  maxAttempts: number,
  options: OutstandingDeletionOptions = {},
): Promise<DeletionRegisterRow[]> {
  const skipKinds = [...(options.skipKinds ?? [])];
  const settleKinds = [...(options.settleKinds ?? [])];
  const settleSeconds = Math.max(0, Math.floor(options.settleSeconds ?? 0));
  const rows = await sql<
    { id: string; user_id: string; artifact_kind: string; artifact_ref: string; attempts: number }[]
  >`
    select id, user_id, artifact_kind, artifact_ref, attempts
      from public.deletion_register
     where erased_at is null
       and attempts < ${maxAttempts}
       and not (artifact_kind = any(${skipKinds}::text[]))
       and (not (artifact_kind = any(${settleKinds}::text[]))
            or recorded_at <= now() - make_interval(secs => ${settleSeconds}))
       and not (artifact_kind = 'content_key' and exists (
             select 1 from public.deletion_register rekey
              where rekey.artifact_kind = 'claim_rekey'
                and rekey.artifact_ref = deletion_register.artifact_ref
                and rekey.erased_at is null))
       and not (artifact_kind = 'user_rekey' and (
             exists (select 1 from public.deletion_register rekey
                      where rekey.artifact_kind = 'claim_rekey' and rekey.erased_at is null
                        and (rekey.artifact_ref = deletion_register.user_id::text
                             or rekey.user_id = deletion_register.user_id))
             or exists (select 1 from public.vendor_erasure_inbox inbox
                         where inbox.artifact_kind = 'claim_rekey'
                           and (inbox.artifact_ref = deletion_register.user_id::text
                                or inbox.user_id = deletion_register.user_id))
             or exists (select 1 from private.claim_sealed_reowns claimed
                         where claimed.source_id = deletion_register.user_id
                            or claimed.destination_id = deletion_register.user_id)))
     order by recorded_at
     limit ${limit}
  `;
  // id is bigint, which postgres.js hands back as a string to avoid a silent precision
  // loss past 2^53. Number() is safe for an identity counter of deletion residue and
  // keeps the id printable in a log line.
  return rows.map((r) => ({
    id: Number(r.id),
    userId: r.user_id,
    artifactKind: r.artifact_kind,
    artifactRef: r.artifact_ref,
    attempts: Number(r.attempts),
  }));
}

/** How many outstanding artifacts the drain is refusing to touch because they have hit the
 *  attempts ceiling. Nothing else would ever report them: they are excluded from the work
 *  query, and the register row stays put by design, so without this count a permanently
 *  failing erasure would be indistinguishable from an empty queue. */
export async function countBlockedDeletions(maxAttempts: number): Promise<number> {
  const rows = await sql<{ count: string }[]>`
    select count(*)::text as count
      from public.deletion_register
     where erased_at is null and attempts >= ${maxAttempts}
  `;
  return Number(rows[0]?.count ?? 0);
}

/**
 * Record a CONFIRMED erasure. The only writer of erased_at for a provider-confirmed erasure;
 * markDeletionCovered is the other writer, and it marks its rows with settled_as.
 *
 * `erased_at is null` in the predicate keeps the first confirmation's timestamp when two
 * worker instances sweep the same row concurrently (minScale is 1, but a revision swap
 * overlaps two). Re-erasing is harmless — the second provider call 404s, which is itself
 * confirmation — but the audit trail should say when the artifact actually went, not when
 * the last redundant pass noticed.
 */
export async function markDeletionErased(id: number): Promise<void> {
  await sql`
    update public.deletion_register
       set erased_at = now()
     where id = ${id} and erased_at is null
  `;
}

/**
 * Settle a row whose debt is closed without anything having been deleted (GOO-882): the
 * PostHog person a posthog_person_if_orphan row named also answers to a live account, whose own
 * deletion will erase it. erased_at is set so every reader of `erased_at is null` stops
 * counting the row as owed; settled_as says nothing was erased.
 */
export async function markDeletionCovered(id: number): Promise<void> {
  await sql`
    update public.deletion_register
       set erased_at = now(), settled_as = 'covered'
     where id = ${id} and erased_at is null
  `;
}

export type ClaimRekeyState = "none" | "open" | "blocked";

/**
 * The claim_rekey owed for this source, if any (GOO-1035): `open` while the drain still retries
 * it, `blocked` once it is past the attempts ceiling, `none` when every one is erased. Both open
 * and blocked hold the source's content_key: a blocked rekey still needs the source's key.
 */
export async function claimRekeyState(sourceId: string, maxAttempts: number): Promise<ClaimRekeyState> {
  const rows = await sql<{ state: ClaimRekeyState }[]>`
    select case
             when bool_or(attempts < ${maxAttempts}) then 'open'
             when count(*) > 0 then 'blocked'
             else 'none'
           end as state
      from public.deletion_register
     where artifact_kind = 'claim_rekey'
       and artifact_ref = ${sourceId}
       and erased_at is null
  `;
  return rows[0]?.state ?? "none";
}

/**
 * GOO-1136: record that `userId`'s key item now seals under `toVersion` (= `fromVersion` + 1), and
 * register the user_rekey it owes. Idempotent; the key table must already hold the new version.
 */
export async function recordKeyRotation(userId: string, fromVersion: number, toVersion: number): Promise<void> {
  await sql`select public.record_key_rotation(${userId}::uuid, ${fromVersion}::int, ${toVersion}::int)`;
}

/**
 * GOO-1136: drop `version` from the user's live versions before its wrap is removed
 * (user-rekey.ts `RetireOutcome`). One transaction under the user's account lock, which a claim
 * also takes on its source (claim_anonymous_data), so no claim can commit between the checks and
 * the retirement:
 *
 * - 'gone' when the user has no key state: the account was deleted, and record_key_retired would
 *   answer success with nothing to retire.
 * - 'claimed' while the user is the source of a claim not yet rekeyed: its re-owned rows carry the
 *   destination's user_id, so record_key_retired cannot see them, yet they are still under this
 *   user's versions (Copilot on #1248). Registered (inbox or register) or still listed.
 * - 'in_use' when the database still finds a row or a pending name event under the version
 *   (key_version_in_use): a write landed under it since the sweep, so the next pass reseals it.
 */
export async function recordKeyRetired(userId: string, version: number): Promise<"retired" | "in_use" | "claimed" | "gone"> {
  try {
    return await sql.begin(async (tx) => {
      await tx`select public.lock_account_for_write(${userId}::uuid)`;
      const [state] = await tx<{ has_state: boolean; claimed: boolean }[]>`
        select exists (select 1 from private.user_key_state where user_id = ${userId}::uuid) as has_state,
               exists (select 1 from public.vendor_erasure_inbox
                        where artifact_kind = 'claim_rekey' and artifact_ref = ${userId})
            or exists (select 1 from public.deletion_register
                        where artifact_kind = 'claim_rekey' and artifact_ref = ${userId} and erased_at is null)
            or exists (select 1 from private.claim_sealed_reowns where source_id = ${userId}::uuid) as claimed
      `;
      if (state?.claimed === true) return "claimed" as const;
      if (state?.has_state !== true) return "gone" as const;
      await tx`select public.record_key_retired(${userId}::uuid, ${version}::int)`;
      return "retired" as const;
    });
  } catch (err) {
    if ((err as { message?: unknown } | null)?.message === "key_version_in_use") return "in_use";
    throw err;
  }
}

/** GOO-1136: when the user was last rotated, or null when they never were (or the account is gone). */
export async function keyRotatedAt(userId: string): Promise<Date | null> {
  const rows = await sql<{ rotated_at: Date }[]>`
    select rotated_at from private.user_key_state where user_id = ${userId}::uuid
  `;
  return rows[0]?.rotated_at ?? null;
}

/** Record an UNCONFIRMED erasure attempt: bump attempts, keep the provider's message, and
 *  leave erased_at null so a later pass retries. Never deletes the row — an artifact that
 *  could not be erased is exactly what this table exists to keep visible. */
export async function recordDeletionFailure(id: number, error: string): Promise<void> {
  await sql`
    update public.deletion_register
       set attempts = attempts + 1, last_error = ${error}
     where id = ${id} and erased_at is null
  `;
}

/**
 * Record an erasure the provider refused for good (GOO-883: a RevenueCat 4xx other than
 * 401/403/404/423/429). Same as recordDeletionFailure, except attempts jumps to the ceiling, so
 * the row stops being retried and shows up in countBlockedDeletions instead of spending nine
 * more identical refusals first. The row is kept, unerased, like every other blocked row.
 */
export async function recordPermanentDeletionFailure(
  id: number,
  error: string,
  maxAttempts: number,
): Promise<void> {
  await sql`
    update public.deletion_register
       set attempts = greatest(attempts + 1, ${maxAttempts}), last_error = ${error}
     where id = ${id} and erased_at is null
  `;
}
