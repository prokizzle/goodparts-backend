import { sql } from "./db.ts";
import { isUuid, TRANSCRIPTION_TIMEOUT_CODE } from "./util.ts";

// The worker's half of processing_withdrawals (GOO-685). Gates read the same
// rows has_withdrawn_processing does — an active collection withdrawal, in force
// from requested_at — and the confirming pass is the only writer of effective_at,
// through record_withdrawal_effective so a reinstated episode cannot be stamped.

export type CollectionGate = "proceed" | "stop" | "unknown";

/**
 * `unknown` means the lookup itself failed. Callers must leave the message
 * leased: treating a database blip as "not withdrawn" would keep collecting,
 * and treating it as "withdrawn" would park a healthy take.
 */
export async function collectionGate(userId: string): Promise<CollectionGate> {
  if (!isUuid(userId)) return "proceed";
  try {
    const rows = await sql<{ user_id: string }[]>`
      select user_id
        from public.processing_withdrawals
       where user_id = ${userId}
         and scope = 'collection'
         and reinstated_at is null
       limit 1
    `;
    // A test double returns undefined. Production postgres.js returns an array,
    // including an empty one, so only a non-array is "no rows".
    if (!Array.isArray(rows)) return "proceed";
    return rows.length > 0 ? "stop" : "proceed";
  } catch (err) {
    console.warn("worker: withdrawal lookup failed", userId, err);
    return "unknown";
  }
}

/**
 * A parked take is not a live lease. `running` is also what processTranscription
 * holds between claimJob and the AssemblyAI upload, and reinstatement must not
 * enqueue a second message for that lease. The drain calls this only once it
 * has decided not to submit, so the job it releases is the one this message owned.
 */
export async function releaseParkedTranscriptionJob(entryId: string): Promise<void> {
  await sql`
    update public.pipeline_jobs
       set status = 'pending', error = null, updated_at = now()
     where entry_id = ${entryId}
       and status = 'running'
  `;
}

export type WithholdOutcome = "withheld" | "lifted" | "stale" | "moved";

/**
 * Save the transcript and take the entry off the vendor wait without enqueueing
 * entry_pipeline, or report that the withdrawal was lifted under the account lock.
 *
 * The lock is what makes this atomic with reinstatement. A gate read from a
 * moment earlier is a snapshot: if the user reinstates after that read, writing
 * `received`/pending here and not enqueueing strands the take, because
 * reinstate already ran and will not run again for this episode.
 *
 * `lifted` means the caller must enqueue, the same as a completion that was
 * never withdrawn. `stale` means the entry was no longer awaiting this transcript.
 * The entry update, the job reset, and the erasure registration are one
 * transaction: a retry must not see `received` with the provider id already
 * cleared and then ack the webhook as a stale delivery.
 *
 * The predicate matches completeTranscription, including a timeout-failed entry.
 * A late completion for that row is the user's only copy of the words.
 */
export async function withholdCompletedTranscription(
  entryId: string,
  userId: string,
  transcriptId: string,
  text: string,
): Promise<WithholdOutcome> {
  const outcome = await sql.begin(async (tx) => {
    await tx`select public.lock_account_for_write(${userId}::uuid)`;
    const owner = await tx<{ user_id: string }[]>`
      select user_id from public.entries where id = ${entryId}
    `;
    // claim_anonymous_data can move the row after the webhook's getEntry.
    // Withholding the source account would clear the provider id and leave the
    // destination with no entry_pipeline message.
    if (!owner[0] || owner[0].user_id !== userId) return "moved" as const;
    const active = await tx<{ withdrawn: boolean }[]>`
      select exists (
        select 1
          from public.processing_withdrawals
         where user_id = ${userId}
           and scope = 'collection'
           and reinstated_at is null
      ) as withdrawn
    `;
    if (!active[0]?.withdrawn) return "lifted" as const;
    const rows = await tx<{ id: string }[]>`
      update public.entries
         set transcript = ${text},
             status = 'received',
             transcript_provider_id = null,
             analysis_error = null,
             analysis_error_code = null
       where id = ${entryId}
         and transcript is null
         and transcript_provider_id = ${transcriptId}
         and (
           status = 'transcribing'
           or (status = 'failed' and analysis_error_code = ${TRANSCRIPTION_TIMEOUT_CODE})
         )
      returning id
    `;
    if (rows.length === 0) return "stale" as const;
    await tx`
      update public.pipeline_jobs
         set status = 'pending', stage = 'received', attempt = 0, error = null, updated_at = now()
       where entry_id = ${entryId} and status = 'failed'
    `;
    await tx`
      update public.pipeline_jobs
         set status = 'pending', error = null, updated_at = now()
       where entry_id = ${entryId}
         and status <> 'done'
         and status <> 'failed'
         and status <> 'pending'
    `;
    await tx`
      insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
      values (${userId}, 'assemblyai_transcript', ${transcriptId})
      on conflict (artifact_kind, artifact_ref) do nothing
    `;
    return "withheld" as const;
  });
  return outcome ?? "stale";
}

/**
 * Stamp effective_at on collection withdrawals whose queues are empty and whose
 * in-flight vendor transcripts are already on the deletion register.
 *
 * Not counted as poll work. A row that is not ready simply stays unenforced
 * until a later pass; record_withdrawal_effective refuses a reinstated episode.
 */
export async function confirmEnforcedCollectionWithdrawals(): Promise<number> {
  const ready = await sql<{ id: string }[]>`
    select w.id
      from public.processing_withdrawals w
     where w.scope = 'collection'
       and w.reinstated_at is null
       and w.effective_at is null
       and not exists (
         select 1 from pgmq.q_transcription q
          where public.pgmq_payload(q.message)->>'user_id' = w.user_id::text
             or exists (
               select 1 from public.entries e
                where e.user_id = w.user_id
                  and e.id::text = public.pgmq_payload(q.message)->>'entry_id'
             )
       )
       and not exists (
         select 1 from pgmq.q_entry_pipeline q
          where public.pgmq_payload(q.message)->>'user_id' = w.user_id::text
             or exists (
               select 1 from public.entries e
                where e.user_id = w.user_id
                  and e.id::text = public.pgmq_payload(q.message)->>'entry_id'
             )
       )
       and not exists (
         select 1 from pgmq.q_post_enrichment q
          where public.pgmq_payload(q.message)->>'user_id' = w.user_id::text
             or exists (
               select 1 from public.entries e
                where e.user_id = w.user_id
                  and e.id::text = public.pgmq_payload(q.message)->>'entry_id'
             )
       )
       and not exists (
         select 1 from pgmq.q_seed_prompts q
          where public.pgmq_payload(q.message)->>'user_id' = w.user_id::text
       )
       and not exists (
         select 1
           from public.entries e
          where e.user_id = w.user_id
            and e.transcript_provider_id is not null
            and (
              e.status = 'transcribing'
              or (e.status = 'failed' and e.analysis_error_code = ${TRANSCRIPTION_TIMEOUT_CODE})
            )
            and not exists (
              select 1
                from public.deletion_register d
               where d.artifact_kind = 'assemblyai_transcript'
                 and d.artifact_ref = e.transcript_provider_id
                 and d.erased_at is not null
            )
       )
  `;
  if (!Array.isArray(ready) || ready.length === 0) return 0;
  let confirmed = 0;
  for (const row of ready) {
    const updated = await sql<{ ok: boolean }[]>`
      select public.record_withdrawal_effective(${row.id}::bigint) as ok
    `;
    if (Array.isArray(updated) && updated[0]?.ok) confirmed += 1;
  }
  return confirmed;
}
