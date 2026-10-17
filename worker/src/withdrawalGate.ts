import { sql } from "./db.ts";
import { oweResynthesis, reportOwedAtCap } from "./resynthesisOwed.ts";
import { isUuid, TRANSCRIPTION_TIMEOUT_CODE } from "./util.ts";

// The worker's half of processing_withdrawals (GOO-685). Gates read the same
// rows has_withdrawn_processing does — an active collection withdrawal, in force
// from requested_at — and the confirming pass is the only writer of effective_at,
// through record_withdrawal_effective so a reinstated episode cannot be stamped.
//
// Every read names app = 'goodparts' (GOO-836): withdrawals are per app, and the
// queues, entries and vendor transcripts this worker drains are GoodParts' alone.
// Another app's withdrawal neither stops a GoodParts entry nor is confirmed here —
// nothing in this worker measures that app's enforcement, so its effective_at stays
// null. Deploy only after migration 20261002000008 is live: the column is new.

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
         and app = 'goodparts'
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
 * How many unconfirmed erase attempts an `assemblyai_transcript` row gets before the
 * deletion drain stops retrying it. Must stay equal to `DELETION_MAX_ATTEMPTS` in
 * deletion-register.ts, which withdrawal-gate.test.ts pins.
 *
 * Duplicated rather than imported on purpose: deletion-register.ts pulls the AssemblyAI
 * and Storage clients in with it, and this module is imported by the webhook server and
 * by the transcription submit path, neither of which should acquire that graph to read a
 * gate.
 */
export const WITHDRAWAL_DELETION_CEILING = 10;

/**
 * The `deletion_register` kind for an AssemblyAI upload that no transcript addresses
 * (20260923000010).
 *
 * `assemblyai_transcript` cannot stand in for it. Its ref is a transcript id and the
 * deletion drain turns that into `DELETE /v2/transcript/{ref}`; handed an upload URL that
 * request 404s, and eraseTranscript treats a 404 as confirmation — so the row would be
 * stamped erased without anything having been erased. That is precisely the swallowed
 * success the register exists to prevent, so the upload gets its own kind.
 */
export const VENDOR_UPLOAD_KIND = "assemblyai_upload";

/**
 * Why an upload row is born at the attempts ceiling instead of at zero.
 *
 * AssemblyAI publishes no delete for a bare upload. The uploaded file is removed when the
 * transcript made from it is deleted, and otherwise only by the vendor's own retention —
 * so for an upload with NO transcript there is no request this worker can send that would
 * ever confirm erasure. A row at attempts 0 would be read by `readOutstandingDeletions` as
 * live work forever: it is oldest-first and kind-agnostic, so a handful of these would sit
 * at the head of every 25-row batch, be skipped by `eraseArtifact`'s unknown-kind branch
 * without burning an attempt, and starve the erasures that CAN succeed.
 *
 * At the ceiling the row is exactly what it is: outstanding, unerased, and something the
 * drain will never try again — the state 20260923000006 already has a meaning for. It
 * leaves the drain's work query, joins `countBlockedDeletions`, and is counted into
 * `unerased_vendor_copies` below, so the withdrawal record carries it instead of claiming
 * a clean enforcement over it.
 */
const VENDOR_UPLOAD_NO_RETRY =
  "assemblyai: no delete exists for an upload with no transcript; recorded as outstanding residue";

/**
 * How many times {@link registerVendorUpload} attempts its insert before giving up.
 *
 * Every failure this can actually see is transient. `reserveTranscriptionSubmission` runs
 * before the upload and answers `unknown` on a database error, so a wholly-down database
 * never reaches `/v2/upload` at all — what is left is a deadlock, a `lock_timeout` /
 * `statement_timeout`, a pooled connection dropped between the gate and this insert, or
 * pool exhaustion at `max: 5`. A second attempt moments later wins the first three
 * outright; against pool exhaustion it is the weakest of them, since a backoff-free retry
 * is the response least likely to find a free connection. It is still worth taking,
 * because the cost of not winning is permanent: the rejection aborts the
 * submission, the upload URL dies with the frame, and AssemblyAI keeps a copy of the
 * recording that no row, column or log line can ever name again.
 *
 * No backoff between the two. The conflicting transaction has already rolled back by the
 * time a deadlock victim is told about it, and this runs INSIDE the upload/create gap —
 * sleeping here holds an uploaded-but-unreferenced copy at the vendor for longer, which is
 * the state the whole path exists to shorten. The insert is
 * `on conflict (artifact_kind, artifact_ref) do nothing`, so repeating it is free.
 */
const VENDOR_UPLOAD_RECORD_ROUNDS = 2;

/**
 * Write down the vendor copy that `/v2/upload` just created, before the create request that
 * could lose the only other handle to it.
 *
 * `entryId` is the anchor that survives a change of owner. `userId` here is the owner
 * pipeline.ts read BEFORE the network upload, and `claim_anonymous_data` can re-own the entry
 * and DELETE that account while the upload is on the wire — without reattributing this table.
 * An upload row reachable only through that uid is invisible to the account that inherited
 * the entry: `d.user_id` names a deleted account, and the confirming pass's other anchor
 * matches `entries.transcript_provider_id`, which no entry ever sets to an upload URL. The
 * entry id is what still resolves afterwards, because a claim MOVES the entry rather than
 * destroying it (20260923000013).
 *
 * Throws rather than reporting: the caller is {@link submitTranscription}'s recorder hook,
 * and a rejection there aborts the submission. See the hook's call site for that trade.
 * The retry above is what keeps that abort rare; pipeline.ts catches the abort and tries
 * this once more before the run returns, because a later sweep cannot: a row is keyed on
 * `(artifact_kind, artifact_ref)` and AssemblyAI publishes no list-uploads endpoint, so
 * nothing can ENUMERATE what this run uploaded. The entry anchor does not change that — it
 * is written onto a row, and a sweep that cannot name the url has no row to anchor. An
 * unrecorded upload URL is unrecoverable the moment this run ends.
 */
export async function registerVendorUpload(
  userId: string,
  uploadUrl: string,
  entryId: string | null = null,
): Promise<void> {
  // Validated, not trusted. The id reaches this function from the callback URL's query
  // string (assemblyai.ts), and a malformed value would raise 22P02 on a uuid column and
  // cost the WHOLE row — the one loss this path cannot take, because an unrecorded upload
  // can never be named again. A bad anchor degrades to no anchor, never to no row.
  const anchor = entryId !== null && isUuid(entryId) ? entryId : null;
  for (let round = 0; round < VENDOR_UPLOAD_RECORD_ROUNDS; round += 1) {
    try {
      await sql`
        insert into public.deletion_register (user_id, entry_id, artifact_kind, artifact_ref,
                                              attempts, last_error)
        values (${userId}, ${anchor}::uuid, ${VENDOR_UPLOAD_KIND}, ${uploadUrl},
                ${WITHDRAWAL_DELETION_CEILING}, ${VENDOR_UPLOAD_NO_RETRY})
        on conflict (artifact_kind, artifact_ref) do nothing
      `;
      return;
    } catch (err) {
      if (round === VENDOR_UPLOAD_RECORD_ROUNDS - 1) throw err;
      console.warn("worker: vendor upload record failed, retrying inside the gap", uploadUrl, err);
    }
  }
}

/**
 * How many times {@link settleVendorSubmission} re-targets after finding the account it
 * locked is no longer the one the entry belongs to.
 *
 * The same bound, for the same reason, as `failTranscription`'s own constant in db.ts:
 * `claim_anonymous_data` requires an `is_anonymous` source and deletes it as its last step,
 * so an entry can be re-owned AT MOST ONCE and the second round always reads a destination
 * that cannot move again. The third exists so that an assumption about the claim turning out
 * wrong does not become a silent wrong-account write.
 *
 * Kept local rather than imported: db.ts pulls the whole postgres client and every pipeline
 * query in with it, and this module is imported by the webhook server and the submit path
 * precisely so neither has to acquire that graph to read a gate.
 */
const OWNER_RETARGET_ROUNDS = 3;

/**
 * Close out the submission the create request just answered, in one transaction.
 *
 * Two independent things happen here, and both are about keeping a handle on audio that is
 * already at the vendor:
 *
 *   * `recordedOnEntry === false` means `recordTranscriptionSubmission` refused — the job's
 *     generation moved under this run (a park flipping the job to `pending`, a reanalysis,
 *     the recovery sweep), so `entries.transcript_provider_id` does NOT hold this id and
 *     never will. AssemblyAI still transcribes the whole recording. Nothing referenced that
 *     transcript, so nothing erased it and no readiness clause could see it. Registering it
 *     as an ordinary `assemblyai_transcript` puts it back in reach of the deletion drain,
 *     which is the one actor that can make it go away.
 *   * the upload row is dropped either way. It was a stand-in for a handle we did not have
 *     yet, and the transcript id is that handle: AssemblyAI deletes the uploaded file
 *     together with the transcript made from it, so the transcript — on the entry, or in
 *     the register by the branch above — now covers the same bytes. Leaving the row would
 *     report permanent residue for every healthy submission.
 *
 * THIS FUNCTION DELIBERATELY USES TWO DIFFERENT ACCOUNTS, and conflating them is the bug it
 * was rewritten to close. `registeredUnder` is the owner pipeline.ts read BEFORE the network
 * upload; it is the uid `registerVendorUpload` actually wrote, so it is the only key that
 * matches the upload row, and the delete below stays on it. It is NOT necessarily the owner
 * now: `claim_anonymous_data` can re-own the entry and its job mid-upload, leave `attempt`
 * alone, and delete the anonymous source account — and it does not move `deletion_register`
 * rows, so nothing repairs a row written under the uid it just deleted. Register the
 * transcript there and the DESTINATION's confirming pass cannot see it by its uid, nor by the
 * provider id: `d.user_id = w.user_id` names the dead uid, and that anchor needs an entry
 * holding the provider id, which `recordedOnEntry === false` says there is not. The pass
 * then stamps `record_withdrawal_effective(id, 0)` — asserting a clean enforcement — over a
 * live vendor copy of the destination's audio. The row's `entry_id` (20260923000013) is a
 * third route to it, and it is why this write is now belt AND braces rather than the only
 * thing standing between the destination and a false clean stamp — but it does not excuse
 * filing under a deleted account, because an entry that is later deleted outright leaves the
 * uid as the row's last handle.
 *
 * So the owner is read TWICE and only the second read counts, exactly as `failTranscription`
 * does it (db.ts). The first is unlocked and can only be a guess; the claim takes
 * `lock_account_for_write(v_anon)` before it re-owns anything, so once this transaction
 * holds that lock the claim has either already committed — and the re-read sees the
 * destination — or it cannot commit until this one does, and the re-read agreeing means the
 * guess stays right. There is no third ordering.
 *
 * Holding that lock across the whole transaction is also what closes the second half of the
 * defect. Every other `deletion_register` writer in this file takes it; this one did not, so
 * even with the right uid the insert could land between `confirmOneCollectionWithdrawal`'s
 * residue count and its `record_withdrawal_effective` — invisible to that pass under read
 * committed, and stamped over.
 *
 * Exhaustion does NOT throw, unlike `failTranscription`'s. That one's caller leaves the
 * webhook unacked so a redelivery retries it; this one runs inside pipeline.ts's
 * `afterCompletion`, which swallows a throw into a Sentry warning and then deletes the
 * audio — so throwing would lose the register row AND the source recording with nothing left
 * to retry into. The last round writes under the freshest owner it has instead.
 *
 * Best-effort at the call site, NOT here: a throw between `recordTranscriptionSubmission`
 * and `deleteAudio` would strand the Storage object (audio_path is already null, so the
 * redelivery takes the already-submitted early return and never deletes it). Losing this
 * write over-reports residue by one, which is the safe direction and self-correcting the
 * next time the drain confirms.
 *
 * @param entryId The entry whose owner decides where the transcript row is filed, and which
 *   is written onto that row as the anchor a later claim cannot invalidate.
 * @param registeredUnder The owner read before the upload — the key the upload row carries.
 */
export async function settleVendorSubmission(
  entryId: string,
  registeredUnder: string,
  uploadUrl: string | null,
  transcriptId: string,
  recordedOnEntry: boolean,
): Promise<void> {
  // The entry took the provider id at this run's own generation, so there is no register
  // row to attribute and nothing for the confirming pass to race: readiness reaches that
  // transcript through `public.entries` (the entry-anchored clause), not through a uid.
  // No owner read and no lock, so the healthy path stays one statement.
  if (recordedOnEntry) {
    if (uploadUrl === null) return;
    // Scoped by owner as well as by ref. An upload URL is unique per upload, so the two
    // predicates cannot disagree in practice — but the transcript insert on the other
    // branch is `on conflict do nothing`, and the failure mode of getting that wrong is
    // deleting another account's outstanding erasure obligation, which is not a risk worth
    // the saved column. `registeredUnder`, never the re-read owner: re-pointing this at a
    // destination makes it match nothing, and the orphan it leaves is born at
    // WITHDRAWAL_DELETION_CEILING with VENDOR_UPLOAD_NO_RETRY — the drain never retries it,
    // `eraseArtifact` has no branch for the kind, and the residue count would reach it only
    // by `d.user_id` — which is the deleted uid — since the orphan left behind is a row this
    // run never wrote and so never anchored to the entry. It would sit outstanding forever.
    await sql`
      delete from public.deletion_register
       where user_id = ${registeredUnder}
         and artifact_kind = ${VENDOR_UPLOAD_KIND}
         and artifact_ref = ${uploadUrl}
    `;
    return;
  }

  // The anchor that outlives every uid in this function. Both of the inserts below file a
  // transcript nothing on the entry points at — `recordedOnEntry === false` is exactly the
  // case where `entries.transcript_provider_id` does not and will not hold this id — so the
  // re-read owner is their only other handle, and a second claim, or an exhausted re-target,
  // makes even that one a guess. See 20260923000013.
  const anchor = isUuid(entryId) ? entryId : null;
  for (let round = 0; round < OWNER_RETARGET_ROUNDS; round += 1) {
    const lastRound = round === OWNER_RETARGET_ROUNDS - 1;
    const outcome = await sql.begin(async (tx) => {
      // A guess at which account to lock. It is NOT trusted after the lock is taken.
      const guessRows = await tx<{ user_id: string }[]>`
        select user_id from public.entries where id = ${entryId}
      `;
      const guessed = Array.isArray(guessRows) ? guessRows[0]?.user_id : undefined;
      // No entry left to read an owner from (the user deleted it, or the whole account
      // went). The pre-upload uid is then the best key there is, and the transcript still
      // has to be erasable.
      const lockOn = guessed ?? registeredUnder;
      if (isUuid(lockOn)) await tx`select public.lock_account_for_write(${lockOn}::uuid)`;
      // The read that decides. Read committed gives each statement its own snapshot, so
      // this one sees a claim that committed while the lock above was being waited on.
      const lockedRows = await tx<{ user_id: string }[]>`
        select e.user_id from public.entries e where e.id = ${entryId}
      `;
      const confirmed = Array.isArray(lockedRows) ? lockedRows[0]?.user_id : undefined;
      if (confirmed !== undefined && confirmed !== lockOn) {
        // Locked the wrong account. Leave this round without writing and come round
        // again against the owner that is actually there. The advisory lock is
        // transaction-scoped, so it is released either way — returning from the callback
        // commits an empty transaction rather than rolling one back, which is the same
        // thing here only because nothing was written. On the LAST round the row is written anyway, under the owner rather than
        // under the lock: a row naming the right account with a narrow serialisation gap is
        // recoverable (the confirming pass re-counts every sweep), a lost row is not.
        if (!lastRound) return "moved" as const;
        console.warn(
          "worker: vendor settle exhausted its re-targets, filing under the re-read owner",
          entryId,
          confirmed,
        );
      }
      const owner = confirmed ?? guessed ?? registeredUnder;
      if (confirmed === undefined) {
        await tx`
          insert into public.deletion_register (user_id, entry_id, artifact_kind, artifact_ref)
          values (${owner}, ${anchor}::uuid, 'assemblyai_transcript', ${transcriptId})
          on conflict (artifact_kind, artifact_ref) do nothing
        `;
      } else {
        // `do update`, not `do nothing`, and only on the branch where an entry actually
        // confirmed the owner under the lock. A row for this ref can already exist from a
        // writer that ran before the claim (the confirming pass's own backfill,
        // `withholdCompletedTranscription`, an earlier delivery), carrying the uid the
        // claim has since orphaned. `do nothing` would leave that stale attribution in
        // place and the destination's pass would still be unable to see it. Bounded to
        // `erased_at is null` so a confirmed erasure is never reopened, and it touches
        // user_id only — `attempts` and `last_error` keep whatever the drain earned.
        await tx`
          insert into public.deletion_register (user_id, entry_id, artifact_kind, artifact_ref)
          values (${owner}, ${anchor}::uuid, 'assemblyai_transcript', ${transcriptId})
          on conflict (artifact_kind, artifact_ref) do update
             set user_id = excluded.user_id,
                 entry_id = coalesce(excluded.entry_id, deletion_register.entry_id)
           where deletion_register.erased_at is null
        `;
      }
      if (uploadUrl !== null) {
        // Still `registeredUnder`, deliberately — see the sibling delete above for why the
        // two uids in this transaction must not be collapsed into one.
        await tx`
          delete from public.deletion_register
           where user_id = ${registeredUnder}
             and artifact_kind = ${VENDOR_UPLOAD_KIND}
             and artifact_ref = ${uploadUrl}
        `;
      }
      return "settled" as const;
    });
    if (outcome !== "moved") return;
    console.warn("worker: vendor settle re-targeted, the entry was re-owned mid-upload", entryId);
  }
}

/**
 * What a gated enqueue did. `stopped` means the account had withdrawn under the lock and
 * nothing was sent. `gone` means the message's entry, or for a payload with no entry the
 * account itself, no longer exists under that owner, so nothing was sent (GOO-859).
 */
export type GatedEnqueue = "enqueued" | "stopped" | "gone";

/**
 * Send a queue message only while the account has not withdrawn, under the account lock.
 *
 * The unlocked `enqueue` cannot be used for a queue the confirming pass reads as evidence.
 * `confirmOneCollectionWithdrawal` proves "queued jobs stopped" by finding q_post_enrichment
 * empty for the account, and processEntry's own gate read is minutes old by the time the
 * completion enqueues — the stages sit in between. So the stamp and the send can interleave
 * either way round, and one of the two orders writes `effective_at` and then puts a message
 * for that account on the very queue the stamp said was empty.
 *
 * Taking `lock_account_for_write` — the lock the confirming pass holds across its whole
 * readiness snapshot — serialises them. Either this transaction commits first and the pass
 * sees the message, or the pass commits first and the existence check here sees the
 * withdrawal and sends nothing. There is no third ordering.
 *
 * Throws on a database failure, the same as the bare enqueue it replaces: the caller is
 * already inside `afterCompletion`, which reports it without failing a finished entry.
 * A non-uuid owner cannot be locked and never reaches the withdrawal table; it is sent
 * unlocked, exactly as {@link collectionGate} lets it proceed.
 */
export async function enqueueUnlessWithdrawn(
  queue: string,
  userId: string,
  payload: Record<string, unknown>,
): Promise<GatedEnqueue> {
  // ::text::jsonb, not ::jsonb — see db.ts's enqueue for why a bare cast lands a quoted
  // document that every server-side predicate over the queue silently fails to match.
  const body = JSON.stringify(payload);
  if (!isUuid(userId)) {
    await sql`select pgmq.send(${queue}, ${body}::text::jsonb)`;
    return "enqueued";
  }
  const outcome = await sql.begin(async (tx) => {
    await tx`select public.lock_account_for_write(${userId}::uuid)`;
    const active = await tx<{ withdrawn: boolean }[]>`
      select exists (
        select 1
          from public.processing_withdrawals
         where user_id = ${userId}
           and app = 'goodparts'
           and scope = 'collection'
           and reinstated_at is null
      ) as withdrawn
    `;
    if (active[0]?.withdrawn) return "stopped" as const;
    // GOO-859: an account deletion purges every queue row naming the account, under this same
    // lock, before its cascade. A run that finished just before the deletion would otherwise
    // send a message naming the deleted uid AFTER that purge commits, and the message would
    // outlive the account. Under the lock the send lands either before the purge, which then
    // removes it, or after the cascade, when this check sees the entry gone.
    const entryId = typeof payload.entry_id === "string" && isUuid(payload.entry_id) ? payload.entry_id : null;
    const present = entryId
      ? await tx<{ present: boolean }[]>`
          select exists (select 1 from public.entries where id = ${entryId} and user_id = ${userId}) as present
        `
      : await tx<{ present: boolean }[]>`select exists (select 1 from auth.users where id = ${userId}) as present`;
    if (!present[0]?.present) return "gone" as const;
    await tx`select pgmq.send(${queue}, ${body}::text::jsonb)`;
    return "enqueued" as const;
  });
  return outcome ?? "enqueued";
}

/**
 * The outcome of reserving the AssemblyAI submit for one claimed take.
 *
 * `stop` and `unknown` mean the same to the caller as the equivalent {@link CollectionGate}
 * answers. `stale` means the job moved to a NEWER GENERATION under this run, so the message
 * it holds is no longer the one driving the take and something else already is. `moved`
 * means the generation is untouched and the OWNER changed: the take is alive, at this run's
 * generation, on another account.
 *
 * The two were one answer, and collapsing them cost the take. `stale` makes the drain
 * retire the leased message, which is right for a supersession — a reanalysis or the
 * recovery sweep enqueues a replacement, and `reconcile_abandoned_pipeline_jobs` covers the
 * rest. It is wrong for a claim. `claim_anonymous_data` re-owns `pipeline_jobs` and then
 * deletes-and-re-sends the queue rows that name the anonymous uid (20260920000010), and a
 * row `pgmq.read` has already leased is the one thing that rewrite cannot reach — the
 * migration says so in its own comment. So for a claim the retired message is not
 * redundant, it is the ONLY driver for work that legitimately moved, and the take is left
 * at 'transcribing' with its audio still in Storage and nothing pointing at it.
 */
export type SubmissionReservation = "reserved" | "stop" | "stale" | "moved" | "unknown";

/**
 * Reserve the irreversible half of a transcription submit.
 *
 * A bare existence read cannot make the comment above its call site true: the withdrawal
 * can commit in the gap between the read and the upload, and the audio then reaches
 * AssemblyAI after the account asked us to stop. There is no way to hold a lock across a
 * network upload, so this closes the race from the other side — it makes the in-flight
 * submit VISIBLE to the enforcing pass rather than pretending the gap does not exist.
 *
 * One transaction, holding `lock_account_for_write` — the same lock
 * `withdraw_account_processing` takes before it inserts. So a withdrawal either commits
 * BEFORE this transaction, and the existence check here sees it and stops the submit, or
 * it commits AFTER, and by then this run has re-stamped its claimed job's `updated_at`.
 * A job that is `running` on an entry still `transcribing` with no provider id and its
 * audio still addressable is exactly "a submit may be in flight", and
 * {@link confirmEnforcedCollectionWithdrawals} refuses to stamp `effective_at` while one
 * is outstanding. The withdrawal therefore cannot be reported as enforced until the
 * submission has resolved and its transcript has been erased at the vendor.
 *
 * The freshness bound on that state is `recover_unsubmitted_transcriptions`' own 45
 * minutes (20260920000018): past it the run is presumed dead and the sweep resets the
 * job, so a crashed worker cannot hold a withdrawal unenforceable forever.
 *
 * A non-uuid owner cannot be locked and never reaches the withdrawal table; it is left to
 * the caller exactly as {@link collectionGate} leaves it.
 */
export async function reserveTranscriptionSubmission(
  entryId: string,
  userId: string,
  attempt: number,
): Promise<SubmissionReservation> {
  if (!isUuid(userId)) return "reserved";
  try {
    const outcome = await sql.begin(async (tx) => {
      await tx`select public.lock_account_for_write(${userId}::uuid)`;
      const active = await tx<{ withdrawn: boolean }[]>`
        select exists (
          select 1
            from public.processing_withdrawals
           where user_id = ${userId}
             and app = 'goodparts'
             and scope = 'collection'
             and reinstated_at is null
        ) as withdrawn
      `;
      if (active[0]?.withdrawn) return "stop" as const;
      // GOO-1040: a take under a begun single-entry delete is never sent to the provider. The
      // claim trigger keeps the worker from claiming its job once the stamp has committed, and
      // begin_entry_delete refuses a running job, so this is the last line: the audio is about
      // to be removed and its entry deleted, and a submit would put a fresh copy at AssemblyAI.
      // Stale, so the drain retires the message; the recovery sweep releases the job to
      // 'pending' for delete_entry or for cancel_entry_delete to re-drive.
      const deleting = await tx<{ deleting: boolean }[]>`
        select deleting_at is not null as deleting from public.entries where id = ${entryId}
      `;
      if (deleting[0]?.deleting) return "stale" as const;
      // The reservation itself. Guarded on the generation this run claimed at, so a
      // reanalysis or the recovery sweep that reset the job in between is not re-stamped
      // as though this run still owned it.
      const held = await tx<{ entry_id: string }[]>`
        update public.pipeline_jobs
           set updated_at = now()
         where entry_id = ${entryId}
           and user_id = ${userId}
           and status = 'running'
           and attempt = ${attempt}
        returning entry_id
      `;
      if (Array.isArray(held) && held.length > 0) return "reserved" as const;
      // Zero rows has three causes and they do not deserve the same answer. Read the row
      // back and say which one it was.
      const current = await tx<{ user_id: string; attempt: number; status: string }[]>`
        select j.user_id, j.attempt, j.status
          from public.pipeline_jobs j
         where j.entry_id = ${entryId}
      `;
      const job = Array.isArray(current) ? current[0] : undefined;
      if (!job) return "stale" as const;
      // The GENERATION is tested first, and it wins over the owner. A generation that
      // advanced means a reset happened — a reanalysis, a park, the recovery sweep — and
      // every one of those enqueues its own replacement; a claim landing afterwards finds
      // that replacement PENDING and re-sends it under the destination uid, because only a
      // leased row is out of the rewrite's reach. So a superseded message is genuinely
      // redundant whether or not the account also changed, and retiring it is right.
      if (Number(job.attempt) !== attempt || job.status !== "running") return "stale" as const;
      // Same generation, different account: this run's message is still the take's only
      // driver and it now names the wrong owner. The caller hands it over.
      if (job.user_id !== userId) return "moved" as const;
      return "stale" as const;
    });
    return outcome ?? "stale";
  } catch (err) {
    // Same reasoning as collectionGate's: a failed read must not be answered as
    // "not withdrawn", and must not park a healthy take either.
    console.warn("worker: submission reservation failed", entryId, err);
    return "unknown";
  }
}

/**
 * A parked take is not a live lease. `running` is also what processTranscription
 * holds between claimJob and the AssemblyAI upload, and reinstatement must not
 * enqueue a second message for that lease. The drain calls this only once it
 * has decided not to submit, so the job it releases is the one this message owned.
 */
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
           and app = 'goodparts'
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
         -- Not written yet, in either copy (GOO-1120): the sealed one outlives the plaintext.
         and transcript is null and transcript_enc is null
         and transcript_provider_id = ${transcriptId}
         and (
           status = 'transcribing'
           or (status = 'failed' and analysis_error_code = ${TRANSCRIPTION_TIMEOUT_CODE})
         )
         -- GOO-1040: as completeTranscription. A begun delete freezes the status, so a late
         -- completion is stale: the webhook acks it and erases the provider copy.
         and deleting_at is null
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
    // Anchored on the entry, and this row NEEDS it more than any other. The update above
    // sets transcript_provider_id = null in this same transaction, so the confirming pass's
    // entry-anchored clause — which matches an entry's provider id against the row's ref —
    // can never reach this row again. `d.user_id` is then its only handle, and
    // claim_anonymous_data can delete that account while leaving the entry with the
    // destination: the inheriting account would find neither anchor. See 20260923000013.
    //
    // `do update`, not `do nothing`, and this is the one writer where that is not a
    // formality. A row for this ref can already exist — the confirming pass's own backfill
    // files one for any failed entry still carrying a provider id, and every worker deployed
    // between 20260920000002 and 20260923000013 filed it with no `entry_id` at all. A
    // `do nothing` would leave that row unanchored, and this transaction then nulls
    // transcript_provider_id: the provider-id fallback that was keeping it reachable is spent
    // in the same statement, so THIS is the last moment the trade can be made. Afterwards the
    // row stands on `d.user_id` alone, which a claim can delete.
    //
    // `user_id` is re-attributed for the same reason settleVendorSubmission re-attributes its
    // own confirmed branch: this transaction has already refused to act unless
    // `entries.user_id` equals `userId` under lock_account_for_write, so a different uid on
    // the existing row is a stale attribution a claim orphaned — and the uid is the row's
    // last handle once the entry is deleted outright. The anchor coalesces rather than
    // overwrites, and `attempts` / `last_error` keep whatever the drain earned.
    await tx`
      insert into public.deletion_register (user_id, entry_id, artifact_kind, artifact_ref)
      values (${userId}, ${isUuid(entryId) ? entryId : null}::uuid, 'assemblyai_transcript', ${transcriptId})
      on conflict (artifact_kind, artifact_ref) do update
         set user_id = excluded.user_id,
             entry_id = coalesce(excluded.entry_id, deletion_register.entry_id)
       where deletion_register.erased_at is null
    `;
    return "withheld" as const;
  });
  return outcome ?? "stale";
}

/**
 * Stamp effective_at on collection withdrawals whose queues are empty and whose
 * in-flight vendor transcripts are already accounted for.
 *
 * Not counted as poll work. A row that is not ready simply stays unenforced
 * until a later pass; record_withdrawal_effective refuses a reinstated episode.
 *
 * One account at a time, and every read and write for that account inside ONE
 * transaction holding lock_account_for_write. That is not tidiness: the backfill, the
 * readiness snapshot and the stamp have to be a single serialized step against every
 * other party that can change the answer between them — reinstate_account_processing,
 * failTranscription and reconcile_stuck_transcriptions all take the same lock. Without
 * it a transcription failed after the readiness query commits its new provider id and
 * deletion row AFTER the snapshot, and the withdrawal is stamped enforced while a vendor
 * copy is still outstanding.
 */
export async function confirmEnforcedCollectionWithdrawals(): Promise<number> {
  // Every ACTIVE collection withdrawal, not only the unenforced ones: the backfill below
  // still has to register a transcript that timed out after an episode was confirmed.
  // Only an episode with effective_at still null goes on to the readiness check.
  const episodes = await sql<{ id: string; user_id: string }[]>`
    select w.id, w.user_id
      from public.processing_withdrawals w
     where w.app = 'goodparts'
       and w.scope = 'collection'
       and w.reinstated_at is null
     order by w.requested_at
  `;
  if (!Array.isArray(episodes) || episodes.length === 0) return 0;
  let confirmed = 0;
  for (const episode of episodes) {
    if (await confirmOneCollectionWithdrawal(episode.id, episode.user_id)) confirmed += 1;
  }
  return confirmed;
}

async function confirmOneCollectionWithdrawal(id: string, userId: string): Promise<boolean> {
  let droppedResynthesis: { part_ids?: unknown; person_ids?: unknown }[] = [];
  let droppedOwedAtCap = false;
  const stamped = await sql.begin(async (tx) => {
    await tx`select public.lock_account_for_write(${userId}::uuid)`;

    // Re-read the episode UNDER the lock. The list above is a snapshot from before it,
    // and reinstate_account_processing takes this same lock — so without this re-read the
    // backfill below could register an erasure task for an account that has just been
    // restored, and the deletion drain would then delete a live user's transcript.
    const live = await tx<{ effective_at: string | null }[]>`
      select w.effective_at
        from public.processing_withdrawals w
       where w.id = ${id}::bigint
         and w.app = 'goodparts'
         and w.scope = 'collection'
         and w.reinstated_at is null
    `;
    if (!live[0]) return false;

    // A timeout can happen before the user withdraws; the provider id then remains on a
    // failed entry without a deletion task, and this withdrawal would never become effective.
    // Register failed transcripts only while collection is withdrawn so a late webhook can
    // still recover a timeout when the user has not withdrawn.
    //
    // The conflict path ANCHORS rather than doing nothing. This select already computes the
    // identification -- one entry, still failed, still naming the ref -- every pass, and a
    // `do nothing` threw it away each time, leaving 20260923000015's backfill as the only
    // heal an unanchored row would ever get. That backfill runs once; the worker and the
    // migrations deploy independently, so every failTranscription served by the previous
    // revision during that gap files a row nothing would anchor afterwards, and once the
    // provider id is cleared (withhold, complete, or a re-admit) the row is invisible to all
    // three of the count's anchors and the pass stamps unerased_vendor_copies = 0 over a live
    // vendor copy. Bounded by erased_at is null so a confirmed erasure is never reopened.
    await tx`
      insert into public.deletion_register (user_id, entry_id, artifact_kind, artifact_ref)
      select e.user_id, e.id, 'assemblyai_transcript', e.transcript_provider_id
        from public.entries e
       where e.user_id = ${userId}
         and e.status = 'failed'
         and e.transcript_provider_id is not null
      on conflict (artifact_kind, artifact_ref)
        do update set entry_id = coalesce(excluded.entry_id, deletion_register.entry_id)
        where deletion_register.erased_at is null
    `;

    if (live[0].effective_at !== null) return false;

    // GOO-1040: the drain drops every resynthesis for a withdrawn account (queueWithdrawalAction),
    // but only once it can read it, and a step-retry or epoch-abort re-send waits under a pgmq
    // delay of up to an hour (stepRetryDelaySeconds). The readiness check below sees that copy
    // and would hold the episode unconfirmed for the whole delay. A copy no delivery has read
    // (read_ct 0) is no work in flight, so it is dropped here, under the account lock, as the
    // drain would drop it. A leased copy (read_ct > 0) may be a run in progress and still holds
    // the episode until its drain retires it. pgmq.read locks rows it leases, so a lease racing
    // this delete either wins (read_ct is 1 when the delete re-checks the row) or skips it.
    const dropped = await tx<{ message: { part_ids?: unknown; person_ids?: unknown } }[]>`
      delete from pgmq.q_resynthesis q
       where q.read_ct = 0
         and public.pgmq_payload(q.message)->>'user_id' = ${userId}
      returning public.pgmq_payload(q.message) as message
    `;
    droppedResynthesis = Array.isArray(dropped) ? dropped.map((r) => r.message ?? {}) : [];
    // GOO-1048: owed to the account in this transaction, so the owed sweep re-sends them once the
    // withdrawal is lifted. The ids are filtered to well-formed uuids, as the drain reads them.
    if (droppedResynthesis.length > 0) {
      droppedOwedAtCap = await oweResynthesis(
        tx,
        userId,
        droppedResynthesis.flatMap((m) => uuidStrings(m.part_ids)),
        droppedResynthesis.flatMap((m) => uuidStrings(m.person_ids)),
      );
    }

    const ready = await tx<{ id: string }[]>`
      select w.id
        from public.processing_withdrawals w
       where w.id = ${id}::bigint
         and w.app = 'goodparts'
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
         -- GOO-1040: a queued resynthesis is LLM work for the account, like seed_prompts. Every
         -- copy no delivery has read was dropped above, delayed or not; what is left is leased,
         -- and its drain drops it (queueWithdrawalAction), so this clears on a later pass.
         and not exists (
           select 1 from pgmq.q_resynthesis q
            where public.pgmq_payload(q.message)->>'user_id' = w.user_id::text
         )
         -- The other half of reserveTranscriptionSubmission. A recently-touched job on an
         -- entry that is 'transcribing', has no provider id and still has its audio is a
         -- submit that may be in flight right now, reserved under this same lock before
         -- the withdrawal could commit. Stamping effective_at over it would report
         -- enforcement while an upload is on its way to AssemblyAI. Bounded by
         -- recover_unsubmitted_transcriptions' own 45 minutes so a dead worker cannot
         -- hold the episode unenforceable forever.
         --
         -- 'pending' AS WELL AS 'running', because the withdrawal drain itself is what
         -- takes the job out of 'running' while the upload is still on the wire. With two
         -- consumers — normal, per service.yaml: a revision swap overlaps two, and the
         -- 900s visibility timeout is shorter than a large upload — revision B re-reads a
         -- message revision A is still submitting under, sees transcript_provider_id null,
         -- and parks it. parkWithdrawnMessage releases the job to 'pending' (and the
         -- 20260920000014 trigger advances the generation), so the reservation revision A
         -- took under this lock is erased from the row: the freshness bound below still
         -- holds -- the park re-stamps updated_at -- but status = 'running' alone stopped
         -- matching, and the same pass then stamped effective_at with zero outstanding
         -- copies while the audio was mid-flight. The live submit does not care which
         -- status the row carries; neither should this.
         and not exists (
           select 1
             from public.pipeline_jobs j
             join public.entries e on e.id = j.entry_id
            where j.user_id = w.user_id
              and j.status in ('running', 'pending')
              and e.status = 'transcribing'
              and e.transcript_provider_id is null
              and e.audio_path is not null
              and j.updated_at > now() - interval '45 minutes'
         )
         -- Terminal, not erased. A deletion_register row that has spent its attempts
         -- ceiling is one the drain will never try again (deletion-register.ts excludes
         -- it from its work query and logs it every pass), so requiring erased_at here
         -- meant one dead-lettered vendor delete blocked the episode FOREVER — the
         -- withdrawal could never be reported enforced even though every other obligation
         -- was met. Readiness now treats such a row as resolved; the row itself stays
         -- outstanding with erased_at null, its attempts at the ceiling and its last_error
         -- intact, so the record still says the vendor copy was not erased, and raising
         -- the ceiling later resumes it.
         and not exists (
           select 1
             from public.entries e
            where e.user_id = w.user_id
              and e.transcript_provider_id is not null
              and not exists (
                select 1
                  from public.deletion_register d
                 where d.artifact_kind = 'assemblyai_transcript'
                   and d.artifact_ref = e.transcript_provider_id
                   and (d.erased_at is not null or d.attempts >= ${WITHDRAWAL_DELETION_CEILING})
              )
         )
         -- Ownership is asked BOTH ways here, for the same reason the residue count below
         -- asks it both ways -- and being blind here is the worse of the two. A row this
         -- clause cannot see is a transcript the drain is still actively erasing, and the
         -- episode is reported enforced while that work is in progress; the count below at
         -- least records a number. withholdCompletedTranscription writes exactly such a
         -- row and nulls the entry's provider id in the same transaction, so after a claim
         -- neither d.user_id (a deleted account) nor the provider-id anchor used elsewhere
         -- can reach it. The entry can (20260923000013).
         and not exists (
           select 1 from public.deletion_register d
            where d.artifact_kind = 'assemblyai_transcript'
              and d.erased_at is null
              and d.attempts < ${WITHDRAWAL_DELETION_CEILING}
              and (
                d.user_id = w.user_id
                or exists (
                  select 1
                    from public.entries e
                   where e.user_id = w.user_id
                     and e.id = d.entry_id
                )
              )
         )
    `;
    if (!Array.isArray(ready) || ready.length === 0) return false;

    // Counted before the stamp, inside the same transaction and under the same account lock,
    // so the number is of the same instant the stamp is. An episode confirmed with blocked
    // residue is a materially weaker claim than one with none, and effective_at alone cannot
    // tell them apart -- so the count goes ONTO THE ROW, not only into a log. A Cloud Run log
    // line expires; the withdrawal record is the evidence, and it has to carry its own
    // qualification (20260923000006).
    //
    // An `assemblyai_upload` row counts UNCONDITIONALLY, not past a ceiling. A transcript
    // row below the ceiling is still live work, so it blocks the stamp instead of being
    // counted; an upload row is never live work, because no request this worker can send
    // erases an upload that has no transcript (see VENDOR_UPLOAD_NO_RETRY). Blocking on it
    // would hold the episode unenforceable forever over something no retry can clear, so
    // it is what the residue count was added for: effective_at is stamped, and the row
    // says out loud that a vendor copy outlived it.
    //
    // OWNERSHIP IS COUNTED BOTH WAYS, and the second way is the one a claim needs.
    // `deletion_register` deliberately outlives the anonymous auth user it was written for
    // (20260920000002) and `claim_anonymous_data` does not reattribute it — it re-owns
    // sixteen tables and this is not one of them. So a transcript that failed under the
    // anonymous uid, spent its attempts, and was then re-owned leaves a register row still
    // recording the anonymous account while the ENTRY carrying that provider id belongs to
    // the destination. On `d.user_id` alone the destination's confirmation cannot see it,
    // and `record_withdrawal_effective(id, 0)` then ASSERTS a clean enforcement — the one
    // thing 20260923000006 added the column to stop it doing — over residue it holds.
    //
    // Counting it is what keeps the number consistent with what `effective_at` claims. The
    // readiness clause above that waives a ceiling-bound row is anchored on
    // `public.entries e where e.user_id = w.user_id`, not on the register's own uid: the
    // set effective_at is stamped OVER is the entry-anchored one, so the set the count
    // qualifies has to be the same. A row reachable either way is counted once.
    //
    // The register-anchored half stays, rather than being replaced by the entry-anchored
    // one. It is the last handle on a row whose entry was deleted outright — the anchor is a
    // SOFT reference precisely so an account deletion cannot cascade the residue record away
    // (20260923000013), which leaves the id dangling and the uid as the only thing left; and
    // for a row whose entry moved AWAY, over-reporting residue is the safe direction — the
    // same trade settleVendorSubmission already takes.
    //
    // THREE anchors, then, and the third is what an inherited entry needs. `d.entry_id` does
    // not care what kind the row is, which the provider-id anchor structurally cannot manage:
    // an `assemblyai_upload`'s ref is an upload URL no entry column holds, and
    // `withholdCompletedTranscription` nulls the provider id in the same transaction that
    // registers the erasure. Both of those are rows the destination inherits with the entry
    // and, without this, cannot see.
    const blocked = await tx<{ n: number }[]>`
      select count(*)::int as n
        from public.deletion_register d
       where d.erased_at is null
         and (
           (d.artifact_kind = 'assemblyai_transcript' and d.attempts >= ${WITHDRAWAL_DELETION_CEILING})
           or d.artifact_kind = ${VENDOR_UPLOAD_KIND}
         )
         and (
           d.user_id = ${userId}
           or exists (
             select 1
               from public.entries e
              where e.user_id = ${userId}
                and (
                  -- The anchor that does not care what kind the row is. An upload URL could
                  -- never equal a provider id, so before this column the upload half of the
                  -- count had no entry anchor at all and stood or fell on a uid a claim may
                  -- have deleted (20260923000013).
                  e.id = d.entry_id
                  -- Kept beside it for every row written before there was a column to
                  -- anchor into: those have entry_id null and this is their only entry-side
                  -- reach. Scoped to transcripts because an upload ref cannot match it.
                  or (
                    d.artifact_kind = 'assemblyai_transcript'
                    and e.transcript_provider_id = d.artifact_ref
                  )
                )
           )
         )
    `;
    const stuck = Number(blocked[0]?.n ?? 0);

    // Zero is ASSERTED here, never defaulted. The two-argument form records exactly what this
    // pass measured, and the column keeps null for "a worker that could not measure" -- so a
    // clean confirmation and an unmeasured one stay distinguishable forever.
    const updated = await tx<{ ok: boolean }[]>`
      select public.record_withdrawal_effective(${id}::bigint, ${stuck}::integer) as ok
    `;
    if (!Array.isArray(updated) || !updated[0]?.ok) return false;

    if (stuck > 0) {
      console.warn(
        "withdrawal-gate: collection withdrawal confirmed with vendor transcripts past the deletion ceiling",
        id,
        stuck,
        WITHDRAWAL_DELETION_CEILING,
      );
    }
    return true;
  });
  // After the commit: the owed row is what it made durable, whatever the readiness answer was.
  if (droppedOwedAtCap) reportOwedAtCap(userId);
  return stamped === true;
}

/** A payload's id list, well-formed uuids only (a malformed one would raise 22P02 in the upsert). */
function uuidStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && isUuid(v)) : [];
}
