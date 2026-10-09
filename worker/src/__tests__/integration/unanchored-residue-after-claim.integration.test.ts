import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { failTranscription, sql } from "../../db.ts";
import {
  WITHDRAWAL_DELETION_CEILING,
  confirmEnforcedCollectionWithdrawals,
  withholdCompletedTranscription,
} from "../../withdrawalGate.ts";
import { deleteUser, describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * A register row with NO entry anchor, against the real schema and the real predicate.
 *
 * `vendor-residue-follows-the-entry.integration.test.ts` covers the rows this PR's writers
 * anchor. These cover the two that reach the confirming pass unanchored, where the only
 * thing standing between the destination and a false clean stamp is the pass's third
 * anchor — an entry whose `transcript_provider_id` equals the row's ref. That anchor is
 * not durable: three separate paths null the column by design, and after a claim the
 * register-anchored half names an account that no longer exists.
 *
 * `claim_anonymous_data` is reproduced rather than called (it needs a live JWT and a merge
 * claim): the entry is re-owned, `deletion_register` is not, and the source account goes.
 * Withdrawals of consent follow the claim as 20261001000003 carries them (GOO-829): a
 * same-scope pair folds into the destination's row at the earlier request, any other active
 * anonymous episode is re-created on the destination under a new id, reinstated history moves
 * in place, and every active destination episode loses its stamp so the pass re-measures.
 */
describeDb("residue with no entry anchor (real database)", () => {
  let anon: Fixture;
  let dest: Fixture;
  let entryId: string;
  let transcriptId: string;

  async function claimEntryTo(destination: string): Promise<void> {
    await sql`update public.entries set user_id = ${destination} where id = ${entryId}`;
    await sql`
      update public.processing_withdrawals t
         set requested_at = least(t.requested_at, a.requested_at)
        from public.processing_withdrawals a
       where t.user_id = ${destination} and t.reinstated_at is null
         and a.user_id = ${anon.userId} and a.reinstated_at is null and a.scope = t.scope
    `;
    await sql`
      insert into public.processing_withdrawals (user_id, scope, requested_at, requested_by, note)
      select ${destination}, a.scope, a.requested_at, a.requested_by, a.note
        from public.processing_withdrawals a
       where a.user_id = ${anon.userId} and a.reinstated_at is null
         and not exists (select 1 from public.processing_withdrawals t
                          where t.user_id = ${destination} and t.scope = a.scope
                            and t.reinstated_at is null)
    `;
    await sql`
      delete from public.processing_withdrawals
       where user_id = ${anon.userId} and reinstated_at is null
    `;
    await sql`
      update public.processing_withdrawals set user_id = ${destination}
       where user_id = ${anon.userId}
    `;
    await sql`
      update public.processing_withdrawals
         set effective_at = null, unerased_vendor_copies = null
       where user_id = ${destination} and reinstated_at is null
    `;
    await deleteUser(anon.userId);
  }

  async function withdraw(userId: string): Promise<void> {
    await sql`
      insert into public.processing_withdrawals (user_id, scope, requested_by)
      values (${userId}, 'collection', 'account_holder')
    `;
  }

  /** What the drain leaves behind once it has spent every attempt without a confirmation. */
  async function spendTheDrainsAttempts(): Promise<void> {
    await sql`
      update public.deletion_register
         set attempts = ${WITHDRAWAL_DELETION_CEILING},
             last_error = 'assemblyai: 500'
       where artifact_ref = ${transcriptId}
    `;
  }

  async function episodeOf(userId: string): Promise<{ effective: Date | null; residue: number | null }> {
    const [row] = await sql<{ effective_at: Date | null; unerased_vendor_copies: number | null }[]>`
      select effective_at, unerased_vendor_copies
        from public.processing_withdrawals
       where user_id = ${userId} and scope = 'collection'
       order by requested_at desc
       limit 1
    `;
    return { effective: row?.effective_at ?? null, residue: row?.unerased_vendor_copies ?? null };
  }

  async function registerRow(): Promise<{ user_id: string; entry_id: string | null }> {
    const [row] = await sql<{ user_id: string; entry_id: string | null }[]>`
      select user_id, entry_id from public.deletion_register where artifact_ref = ${transcriptId}
    `;
    return row!;
  }

  beforeEach(async () => {
    anon = await seedUser();
    dest = await seedUser();
    transcriptId = `t_${randomUUID()}`;
    const rows = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status, transcript_provider_id)
      values (${anon.userId}, 'transcribing', ${transcriptId})
      returning id
    `;
    entryId = rows[0]!.id;
  });

  afterEach(async () => {
    await sql`delete from public.deletion_register where artifact_ref = ${transcriptId}`;
    await teardown(anon);
    await teardown(dest);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("counts a failed transcript the entry has stopped naming", async () => {
    // The AssemblyAI 'error' callback. The entry keeps its provider id, so for as long as
    // it does the confirming pass can still reach this row that way.
    expect(await failTranscription(entryId, transcriptId, "transcription_failed", "assemblyai status: error")).toBe(
      true,
    );

    // `submit_entry`'s re-admit path, which is what the client does when the user retries a
    // failed take against the same audio object: status back to 'transcribing',
    // `transcript_provider_id = null` (20260921000001). The provider-id anchor is now gone,
    // and the vendor still holds the transcript the drain could not delete.
    await sql`
      update public.entries
         set status = 'transcribing', transcript_provider_id = null, analysis_error = null,
             analysis_error_code = null
       where id = ${entryId}
    `;
    await claimEntryTo(dest.userId);
    await withdraw(dest.userId);
    await spendTheDrainsAttempts();

    await confirmEnforcedCollectionWithdrawals();

    const episode = await episodeOf(dest.userId);
    expect(episode.effective).not.toBeNull();
    // Zero here is not a missing number. `record_withdrawal_effective(id, 0)` ASSERTS that
    // nothing outlived the withdrawal, over a recording AssemblyAI still holds and nothing
    // can name: the row's uid is a deleted account and its ref matches no entry column.
    expect(episode.residue).toBe(1);
    expect((await registerRow()).entry_id).toBe(entryId);
  });

  it("anchors a row an older worker filed, at the moment the withhold spends its last anchor", async () => {
    // A row with no `entry_id`: every worker deployed between 20260920000002 and this
    // change wrote them, and the column cannot be recovered from the ref alone once the
    // entry stops naming it.
    await sql`
      insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
      values (${anon.userId}, 'assemblyai_transcript', ${transcriptId})
    `;
    await withdraw(anon.userId);

    // The late completion for a withdrawn account. It nulls transcript_provider_id in the
    // same transaction, so this is the LAST moment the row can be anchored at all.
    expect(await withholdCompletedTranscription(entryId, anon.userId, transcriptId, "words")).toBe(
      "withheld",
    );
    expect((await registerRow()).entry_id).toBe(entryId);

    // The anonymous account's withdrawal follows the claim (GOO-829), so the destination is
    // withdrawn by the carried episode rather than by a request of its own.
    await claimEntryTo(dest.userId);
    expect(await episodeOf(dest.userId)).toEqual({ effective: null, residue: null });
    await spendTheDrainsAttempts();

    await confirmEnforcedCollectionWithdrawals();

    const episode = await episodeOf(dest.userId);
    expect(episode.effective).not.toBeNull();
    expect(episode.residue).toBe(1);
  });
});
