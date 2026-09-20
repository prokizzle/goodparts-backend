import postgres from "postgres";
import { config } from "./config.ts";
import type { SubscriptionUpdate } from "./revenuecat.ts";
import { TRANSCRIPTION_TIMEOUT_CODE } from "./util.ts";

// `prepare: false` is required behind the Supabase transaction-mode pooler
// (Supavisor). Use the pooler connection string in production.
export const sql = postgres(config.databaseUrl, {
  prepare: false,
  ssl: process.env.DB_SSL === "disable" ? false : "require",
  max: Number(process.env.DB_POOL_MAX ?? 5),
  idle_timeout: 20,
});

export async function closeDb(): Promise<void> {
  await sql.end({ timeout: 5 });
}

// ---------------------------------------------------------------------------
// pgmq
// ---------------------------------------------------------------------------

export interface PipelineMessage {
  msgId: number;
  readCt: number;
  entryId: string;
  userId: string;
  /** The job generation this message was enqueued for; null when it carries none. */
  generation: number | null;
}

/**
 * pgmq's jsonb `message` may arrive parsed (object) or raw (string) — normalize both.
 *
 * The string case was long assumed to be a driver or pooler quirk. It is not: `enqueue`
 * used to bind the payload as `$1::jsonb`, which stores a jsonb STRING, and this function
 * quietly parsed it back so the worker never saw a problem. SQL did — see `enqueue`. The
 * cast is fixed, but rows queued before that ships still hold the old shape, so this stays.
 *
 * Parse defensively: a JSON.parse
 * throw on a malformed string payload would abort the entire drain before any
 * message is archived, turning one poison message into an endless-redelivery loop
 * that blocks the queue. A bad payload becomes {} instead (its fields default,
 * and the empty user_id/entry_id makes the handler a no-op).
 */
function parsePgmqMessage(message: unknown): Record<string, unknown> {
  if (typeof message === "string") {
    try {
      const parsed = JSON.parse(message);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return (message ?? {}) as Record<string, unknown>;
}

export async function readJobs(
  queue: string,
  batch: number = config.batchSize,
): Promise<PipelineMessage[]> {
  const rows = await sql<{ msg_id: number; read_ct: number; message: unknown }[]>`
    select msg_id, read_ct, message
    from pgmq.read(${queue}, ${config.visibilityTimeoutSec}, ${batch})
  `;
  return rows.map((r) => {
    const payload = parsePgmqMessage(r.message) as {
      entry_id?: string;
      user_id?: string;
      generation?: number;
    };
    return {
      msgId: Number(r.msg_id),
      readCt: Number(r.read_ct),
      entryId: payload.entry_id ?? "",
      userId: payload.user_id ?? "",
      // Absent on anything queued before 20260920000015, and on the queues that do not
      // carry one. Null means "do not check", NOT generation zero -- zero is a real
      // generation a freshly inserted job holds, so coercing a missing field to it would
      // archive every legacy message whose job had since been claimed.
      generation: typeof payload.generation === "number" ? payload.generation : null,
    };
  });
}

/** A seed_prompts message: user-level (no entry_id), carries the transient
 * onboarding hints. Parsed separately from readJobs because its payload is
 * keyed on user_id + first_part/focus, not entry_id. */
export interface SeedMessage {
  msgId: number;
  readCt: number;
  userId: string;
  firstPart: string | null;
  focus: string | null;
}

export async function readSeedJobs(queue: string): Promise<SeedMessage[]> {
  const rows = await sql<{ msg_id: number; read_ct: number; message: unknown }[]>`
    select msg_id, read_ct, message
    from pgmq.read(${queue}, ${config.visibilityTimeoutSec}, ${config.batchSize})
  `;
  return rows.map((r) => {
    const payload = parsePgmqMessage(r.message) as {
      user_id?: string;
      first_part?: string | null;
      focus?: string | null;
    };
    return {
      msgId: Number(r.msg_id),
      readCt: Number(r.read_ct),
      userId: payload.user_id ?? "",
      firstPart: payload.first_part ?? null,
      focus: payload.focus ?? null,
    };
  });
}

export async function archiveMessage(queue: string, msgId: number): Promise<void> {
  await sql`select pgmq.archive(${queue}, ${msgId}::bigint)`;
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
 * safe order. Archive first and a failed send loses the work outright. Send first and a
 * failed archive leaves the original alongside the replacement — and `claimJob` keeps
 * 'running' claimable on purpose, so both deliveries run the full stage list and bill the
 * LLM twice. (`completeJob` is once-only, so nothing the user can SEE duplicates — no
 * second trial charge, push or post-enrichment enqueue — but the spend and the stage
 * writes are real.)
 *
 * One transaction removes the window rather than choosing which way to lose. It is the
 * same reasoning as `completeTranscription`, which puts the entry update and its enqueue
 * in one transaction for exactly this reason.
 *
 * The send is CONDITIONAL on the archive. `pgmq.archive` returns false when the message is
 * already gone, and a visibility-timeout redelivery can put two workers on the same msgId:
 * the first retires it and sends the replacement, and the second — sending unconditionally
 * — would add a duplicate that runs every stage again. Atomicity alone does not prevent
 * that, because the two transactions are consistent with each other; the archive result is
 * the only thing that distinguishes "I retired this message" from "someone already did".
 * A false therefore means the handoff is already someone else's, and this call does nothing
 * more. Returns whether THIS call performed the handoff.
 */
export async function handOffMessage(
  queue: string,
  msgId: number,
  payload: Record<string, unknown>,
): Promise<boolean> {
  return await sql.begin(async (tx) => {
    const rows = await tx<{ archived: boolean | null }[]>`
      select pgmq.archive(${queue}, ${msgId}::bigint) as archived
    `;
    if (!rows[0]?.archived) return false;
    await tx`select pgmq.send(${queue}, ${JSON.stringify(payload)}::text::jsonb)`;
    return true;
  });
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

export async function getEntry(entryId: string): Promise<EntryRow | null> {
  const rows = await sql<EntryRow[]>`
    select id, user_id, transcript, cleaned_transcript, status, transcript_provider_id,
           analysis_error, analysis_error_code
    from public.entries where id = ${entryId}
  `;
  return rows[0] ?? null;
}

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
       and j.attempt = ${attempt}
    returning e.id
  `;
  return rows.length > 0;
}

/** Partial update of an entry; always bumps updated_at via the table trigger. */
export async function updateEntry(entryId: string, patch: Record<string, unknown>): Promise<void> {
  await sql`update public.entries set ${sql(patch)} where id = ${entryId}`;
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
    returning e.id
  `;
  return rows.length > 0;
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
 */
export async function completeTranscription(
  entryId: string,
  expectedProviderId: string,
  transcript: string,
  queue: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const applied = await sql.begin(async (tx) => {
    const rows = await tx`
      update public.entries
         set transcript = ${transcript},
             status = 'received',
             transcript_provider_id = null,
             analysis_error = null,
             analysis_error_code = null
       where id = ${entryId}
         and transcript is null
         and transcript_provider_id = ${expectedProviderId}
         and (
           status = 'transcribing'
           or (status = 'failed' and analysis_error_code = ${TRANSCRIPTION_TIMEOUT_CODE})
         )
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
    const stamped =
      generation === undefined ? payload : { ...payload, generation: Number(generation) };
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

export async function failEntryAndJob(
  entryId: string,
  entryError: string,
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
         set status = 'failed', analysis_error = ${entryError}
       where id = ${entryId}
         ${expectedOwner === undefined ? tx`` : tx`and user_id = ${expectedOwner}`}
         ${entryStatus === undefined ? tx`` : tx`and status = ${entryStatus}`}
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
         -- be shown a successful run as failed, with the redelivery archived behind it.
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
 * Terminal-failure counterpart to {@link completeTranscription}: mark the entry failed
 * and fail its pipeline_jobs row in ONE transaction, under the same in-transaction
 * guard.
 *
 * Same two reasons as the success path. Split writes could leave an entry 'failed'
 * while its job row stays 'running' forever (breaking job observability and the
 * reconcile sweep), and an unconditional update could flip an entry that has already
 * moved on. Returns false when the entry is no longer awaiting this transcription, so
 * the caller can ack without having written anything.
 */
export async function failTranscription(
  entryId: string,
  expectedProviderId: string,
  entryError: string,
  jobError: string,
): Promise<boolean> {
  const applied = await sql.begin(async (tx) => {
    const rows = await tx`
      update public.entries
         set status = 'failed', analysis_error = ${entryError}
       where id = ${entryId}
         and status = 'transcribing'
         and transcript_provider_id = ${expectedProviderId}
      returning id
    `;
    if (rows.length === 0) return false;
    await tx`
      update public.pipeline_jobs
         set status = 'failed', error = ${jobError}, updated_at = now()
       where entry_id = ${entryId}
    `;
    return true;
  });
  return applied as boolean;
}

/**
 * Claim the job for processing. Returns the new attempt count, or null if the
 * job is already terminal (done/failed) — the message is then a stale redelivery.
 *
 * BOTH terminal states are excluded. Previously only 'done' was, which contradicted
 * this contract: a job that failJob had already marked 'failed' was re-claimed and
 * fully reprocessed whenever its message came back (archiveMessage threw, or the
 * Cloud Run instance recycled before the archive landed), burning LLM spend on an
 * entry the user was already shown as failed, once per redelivery until the
 * max-attempts guard in worker.ts finally archived it.
 *
 * This does NOT disable retries. The normal failure path archives its message, so a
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
 * the caller reports as `skipped` and the drain archives.
 *
 * Archiving on a mismatch is only correct because reconcile_abandoned_pipeline_jobs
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
 * than be archived wholesale on their first read.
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
 * The job row's status, or null when there is no job row.
 *
 * Read by drainEntryPipeline's max-delivery-attempts guard to tell a genuinely stuck entry
 * apart from a finished one whose archive never landed. Null is not "finished": absence
 * proves nothing, and treating it as success would archive a stuck entry with no failure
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
 * surfaced to the caller, which acks it so RevenueCat stops retrying.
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
 */
export async function readOutstandingDeletions(
  limit: number,
  maxAttempts: number,
): Promise<DeletionRegisterRow[]> {
  const rows = await sql<
    { id: string; user_id: string; artifact_kind: string; artifact_ref: string; attempts: number }[]
  >`
    select id, user_id, artifact_kind, artifact_ref, attempts
      from public.deletion_register
     where erased_at is null
       and attempts < ${maxAttempts}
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
 * Record a CONFIRMED erasure. The only writer of erased_at anywhere in the system.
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
