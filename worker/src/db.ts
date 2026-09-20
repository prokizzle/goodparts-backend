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
}

/**
 * pgmq's jsonb `message` may arrive parsed (object) or raw (string) depending on
 * the driver / pooler path — normalize both. Parse defensively: a JSON.parse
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
    };
    return {
      msgId: Number(r.msg_id),
      readCt: Number(r.read_ct),
      entryId: payload.entry_id ?? "",
      userId: payload.user_id ?? "",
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

export async function enqueue(queue: string, payload: Record<string, unknown>): Promise<void> {
  await sql`select pgmq.send(${queue}, ${JSON.stringify(payload)}::jsonb)`;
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
export async function userExists(userId: string): Promise<boolean> {
  const rows = await sql`select 1 from auth.users where id = ${userId} limit 1`;
  return rows.length > 0;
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
export async function getEntryAudio(
  entryId: string,
): Promise<{ audioPath: string | null; transcriptProviderId: string | null } | null> {
  const rows = await sql<{ audio_path: string | null; transcript_provider_id: string | null }[]>`
    select audio_path, transcript_provider_id from public.entries where id = ${entryId}
  `;
  return rows[0]
    ? { audioPath: rows[0].audio_path, transcriptProviderId: rows[0].transcript_provider_id }
    : null;
}

/** Partial update of an entry; always bumps updated_at via the table trigger. */
export async function updateEntry(entryId: string, patch: Record<string, unknown>): Promise<void> {
  await sql`update public.entries set ${sql(patch)} where id = ${entryId}`;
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
    await tx`select pgmq.send(${queue}, ${JSON.stringify(payload)}::jsonb)`;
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
export async function failEntryAndJob(
  entryId: string,
  entryError: string,
  jobError: string,
): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`
      update public.entries
         set status = 'failed', analysis_error = ${entryError}
       where id = ${entryId}
    `;
    await tx`
      update public.pipeline_jobs
         set status = 'failed', error = ${jobError}, updated_at = now()
       where entry_id = ${entryId}
    `;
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
 */
export async function claimJob(entryId: string): Promise<{ attempt: number } | null> {
  const rows = await sql<{ attempt: number }[]>`
    update public.pipeline_jobs
    set status = 'running', attempt = attempt + 1, updated_at = now()
    where entry_id = ${entryId} and status not in ('done', 'failed')
    returning attempt
  `;
  return rows[0] ?? null;
}

export async function setJobStage(entryId: string, stage: string): Promise<void> {
  await sql`update public.pipeline_jobs set stage = ${stage}, updated_at = now() where entry_id = ${entryId}`;
}

/**
 * Mark the job complete, and report whether THIS call is the one that did it (GOO-551).
 *
 * The guard is `status <> 'done'`, so a second completion of the same job writes nothing
 * and returns false. Everything processEntry does after this line — the trial charge, the
 * post-enrichment enqueue, the "your entry is ready" push, the Lock Screen card — is a
 * duplicate the user can see if it runs twice, so the caller stops on false.
 *
 * Not a lease, and deliberately not one: see {@link claimJob}'s comment and the header of
 * 20260916000001_trial_charge_once_per_entry.sql. Claiming stays permissive because
 * processTranscription depends on redelivery; only the COMPLETION is made once-only.
 */
export async function completeJob(entryId: string): Promise<boolean> {
  const rows = await sql`
    update public.pipeline_jobs
       set status = 'done', stage = 'enriched', updated_at = now()
     where entry_id = ${entryId} and status <> 'done'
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
export async function getJobStatus(entryId: string): Promise<string | null> {
  const rows = await sql<{ status: string }[]>`
    select status from public.pipeline_jobs where entry_id = ${entryId}
  `;
  return rows[0]?.status ?? null;
}

export async function failJob(entryId: string, error: string): Promise<void> {
  await sql`update public.pipeline_jobs set status = 'failed', error = ${error}, updated_at = now() where entry_id = ${entryId}`;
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
