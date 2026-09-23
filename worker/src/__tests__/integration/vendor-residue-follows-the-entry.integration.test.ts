import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { sql } from "../../db.ts";
import {
  confirmEnforcedCollectionWithdrawals,
  registerVendorUpload,
  withholdCompletedTranscription,
} from "../../withdrawalGate.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * What the destination account can SEE after a claim, against the real schema.
 *
 * The unit suite can prove which predicate was sent. It cannot prove the thing that
 * actually decides a user's privacy claim: whether, once `claim_anonymous_data` has moved
 * the entries and deleted the anonymous account, the confirming pass's queries return the
 * register rows that came with them. Both failures here are silent — `effective_at` is
 * stamped, `unerased_vendor_copies` reads 0, and a recording AssemblyAI still holds is
 * reported as enforced away.
 *
 * `claim_anonymous_data` itself is not called (it needs a live JWT and a merge claim); its
 * two effects on these rows are reproduced directly, which is all this is about: the entry
 * is re-owned, `deletion_register` is NOT, and the source account is then deleted.
 */
describeDb("residue follows the entry across a claim (real database)", () => {
  let anon: Fixture;
  let dest: Fixture;
  let entryId: string;
  let uploadUrl: string;
  let transcriptId: string;

  /** The claim's effect on the two things that matter here. */
  async function claimEntryTo(destination: string): Promise<void> {
    await sql`update public.entries set user_id = ${destination} where id = ${entryId}`;
    // The source is deleted as the claim's last step, so its uid stops resolving. Every
    // deletion_register row written under it keeps naming it: the claim re-owns sixteen
    // tables and this is not one of them.
    await sql`delete from public.processing_withdrawals where user_id = ${anon.userId}`;
    await sql`delete from auth.users where id = ${anon.userId}`;
  }

  async function withdraw(userId: string): Promise<void> {
    await sql`
      insert into public.processing_withdrawals (user_id, scope, requested_by)
      values (${userId}, 'collection', 'account_holder')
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
    return {
      effective: row?.effective_at ?? null,
      residue: row?.unerased_vendor_copies ?? null,
    };
  }

  beforeEach(async () => {
    anon = await seedUser();
    dest = await seedUser();
    uploadUrl = `https://cdn.assemblyai.com/upload/${randomUUID()}`;
    transcriptId = `t_${randomUUID()}`;
    const rows = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status) values (${anon.userId}, 'received') returning id
    `;
    entryId = rows[0]!.id;
  });

  afterEach(async () => {
    await sql`delete from public.deletion_register where artifact_ref in (${uploadUrl}, ${transcriptId})`;
    await teardown(anon);
    await teardown(dest);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("counts an inherited upload copy into the destination's withdrawal record", async () => {
    // Written inside the /v2/upload -> /v2/transcript gap, under the owner this run read
    // BEFORE the upload. The create then never answered (a 5xx, a socket reset, a SIGTERM
    // during a revision swap), so no transcript id exists and this row is the only handle
    // anything will ever have on the copy.
    await registerVendorUpload(anon.userId, uploadUrl, entryId);
    await claimEntryTo(dest.userId);
    await withdraw(dest.userId);

    await confirmEnforcedCollectionWithdrawals();

    const episode = await episodeOf(dest.userId);
    expect(episode.effective).not.toBeNull();
    // On `d.user_id` alone this reads 0 — the row names an account that no longer exists,
    // and an upload URL is in no entry column for the provider-id anchor to match. A zero
    // here is not a missing number, it is record_withdrawal_effective ASSERTING that no
    // vendor copy outlived the withdrawal, over one that did.
    expect(episode.residue).toBe(1);

    const [row] = await sql<{ user_id: string; entry_id: string | null }[]>`
      select user_id, entry_id from public.deletion_register where artifact_ref = ${uploadUrl}
    `;
    // The count reached it WITHOUT the row being reattributed. Nothing repairs the uid — the
    // entry is the anchor, and it moved.
    expect(row!.user_id).toBe(anon.userId);
    expect(row!.entry_id).toBe(entryId);
  });

  it("does not report enforcement while an inherited transcript is still erasable", async () => {
    await sql`
      update public.entries
         set status = 'transcribing', transcript_provider_id = ${transcriptId}
       where id = ${entryId}
    `;
    await withdraw(anon.userId);

    // The late completion for a withdrawn account: the words are saved, the entry leaves the
    // vendor wait, and the transcript is handed to the deletion drain. transcript_provider_id
    // is cleared in the same transaction, which is what puts the row beyond the confirming
    // pass's provider-id anchor forever.
    expect(await withholdCompletedTranscription(entryId, anon.userId, transcriptId, "words")).toBe(
      "withheld",
    );
    await claimEntryTo(dest.userId);
    await withdraw(dest.userId);

    await confirmEnforcedCollectionWithdrawals();

    // Still unerased and still below the drain's ceiling, so this is live work, not residue.
    // Reporting the episode enforced over it would claim the vendor copy was resolved while
    // the drain has not yet been told it succeeded.
    expect((await episodeOf(dest.userId)).effective).toBeNull();
  });

  it("stamps clean once the drain confirms the inherited transcript is gone", async () => {
    await sql`
      update public.entries
         set status = 'transcribing', transcript_provider_id = ${transcriptId}
       where id = ${entryId}
    `;
    await withdraw(anon.userId);
    await withholdCompletedTranscription(entryId, anon.userId, transcriptId, "words");
    await claimEntryTo(dest.userId);
    await withdraw(dest.userId);

    // What the deletion drain writes on a CONFIRMED provider response.
    await sql`
      update public.deletion_register set erased_at = now() where artifact_ref = ${transcriptId}
    `;

    await confirmEnforcedCollectionWithdrawals();

    const episode = await episodeOf(dest.userId);
    // The new anchor must block only while there is something to block on. An anchor that
    // held the episode unenforceable after the copy was erased would be the dead-letter
    // deadlock 20260923000004 removed, reintroduced through the entry.
    expect(episode.effective).not.toBeNull();
    expect(episode.residue).toBe(0);
  });
});
