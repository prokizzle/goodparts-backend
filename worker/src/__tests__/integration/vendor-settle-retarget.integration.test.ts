import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { sql } from "../../db.ts";
import { VENDOR_UPLOAD_KIND, registerVendorUpload, settleVendorSubmission } from "../../withdrawalGate.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * settleVendorSubmission against the real table, across a mid-upload re-own.
 *
 * The unit suite mocks `sql` and can only prove which text was sent and with which
 * arguments. What it structurally cannot prove is the half that has to agree with a schema
 * written elsewhere: that the transcript row actually lands under the account the entry
 * moved to, that the upload row keyed on the OTHER uid is the one that goes away, and that
 * `on conflict ... do update` really re-attributes a row an earlier writer filed under the
 * account the claim orphaned. Each of those is a silent failure — the register fills with
 * rows nobody's confirming pass looks at, and `record_withdrawal_effective(id, 0)` goes on
 * asserting a clean enforcement over a vendor copy that is still live.
 *
 * `claim_anonymous_data` is not called here; its effect on the two rows that matter is
 * reproduced directly. The claim re-owns `entries` and `pipeline_jobs` and deletes the
 * source account, and it does NOT touch `deletion_register` — which is the whole reason
 * the pre-upload uid cannot be trusted.
 */
describeDb("settleVendorSubmission across a mid-upload claim (real database)", () => {
  let source: Fixture;
  let dest: Fixture;
  let entryId: string;
  let uploadUrl: string;
  let transcriptId: string;

  async function registerRows(): Promise<{ kind: string; ref: string; userId: string }[]> {
    const rows = await sql<{ artifact_kind: string; artifact_ref: string; user_id: string }[]>`
      select artifact_kind, artifact_ref, user_id
        from public.deletion_register
       where artifact_ref in (${uploadUrl}, ${transcriptId})
       order by artifact_kind
    `;
    return rows.map((r) => ({ kind: r.artifact_kind, ref: r.artifact_ref, userId: r.user_id }));
  }

  beforeEach(async () => {
    source = await seedUser();
    dest = await seedUser();
    uploadUrl = `https://cdn.assemblyai.com/upload/${randomUUID()}`;
    transcriptId = `t_${randomUUID()}`;
    const rows = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status)
      values (${source.userId}, 'transcribing')
      returning id
    `;
    entryId = rows[0]!.id;
    // What the recorder hook writes inside the /v2/upload -> /v2/transcript gap, under the
    // owner this run read BEFORE the upload.
    await registerVendorUpload(source.userId, uploadUrl);
  });

  afterEach(async () => {
    await sql`delete from public.deletion_register where artifact_ref in (${uploadUrl}, ${transcriptId})`;
    await teardown(source);
    await teardown(dest);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("files the transcript under the account the entry moved to, and retires the upload row", async () => {
    // The claim's effect: the entry is re-owned, the register is not.
    await sql`update public.entries set user_id = ${dest.userId} where id = ${entryId}`;

    // recordedOnEntry = false: the run lost its generation (a park released the job to
    // 'pending' and the 20260920000014 trigger advanced it), so no entry holds this
    // provider id and never will. AssemblyAI transcribes the recording regardless.
    await settleVendorSubmission(entryId, source.userId, uploadUrl, transcriptId, false);

    // The destination's confirming pass finds this row by `d.user_id = w.user_id`. Under
    // the pre-upload uid it would be invisible to BOTH of that pass's anchors: the
    // register-anchored clause names the wrong account, and the entry-anchored half needs an
    // entry holding the provider id, which a refused write guarantees there is not.
    expect(await registerRows()).toEqual([
      { kind: "assemblyai_transcript", ref: transcriptId, userId: dest.userId },
    ]);
  });

  it("re-attributes a row an earlier writer filed under the orphaned account", async () => {
    // A row for this ref can already exist from before the claim — the confirming pass's own
    // backfill, withholdCompletedTranscription, an earlier delivery. `do nothing` would
    // leave it naming the account the claim is about to delete.
    await sql`
      insert into public.deletion_register (user_id, artifact_kind, artifact_ref, attempts, last_error)
      values (${source.userId}, 'assemblyai_transcript', ${transcriptId}, 4, 'earlier failure')
    `;
    await sql`update public.entries set user_id = ${dest.userId} where id = ${entryId}`;

    await settleVendorSubmission(entryId, source.userId, uploadUrl, transcriptId, false);

    const [row] = await sql<{ user_id: string; attempts: number; last_error: string | null }[]>`
      select user_id, attempts, last_error
        from public.deletion_register
       where artifact_kind = 'assemblyai_transcript' and artifact_ref = ${transcriptId}
    `;
    expect(row!.user_id).toBe(dest.userId);
    // user_id ONLY. The drain's own bookkeeping is not this function's to reset.
    expect(Number(row!.attempts)).toBe(4);
    expect(row!.last_error).toBe("earlier failure");
  });

  it("never reopens a row a pass has already confirmed erased", async () => {
    await sql`
      insert into public.deletion_register (user_id, artifact_kind, artifact_ref, erased_at)
      values (${source.userId}, 'assemblyai_transcript', ${transcriptId}, now())
    `;
    await sql`update public.entries set user_id = ${dest.userId} where id = ${entryId}`;

    await settleVendorSubmission(entryId, source.userId, uploadUrl, transcriptId, false);

    const [row] = await sql<{ user_id: string; erased_at: string | null }[]>`
      select user_id, erased_at
        from public.deletion_register
       where artifact_kind = 'assemblyai_transcript' and artifact_ref = ${transcriptId}
    `;
    // The `where erased_at is null` bound on the conflict action. Re-pointing a confirmed
    // erasure at another account would resurrect residue that is genuinely gone.
    expect(row!.erased_at).not.toBeNull();
    expect(row!.user_id).toBe(source.userId);
  });

  it("retires the upload row on the healthy path too, without touching an owner", async () => {
    await settleVendorSubmission(entryId, source.userId, uploadUrl, transcriptId, true);

    // The entry took the provider id, so the transcript covers the same bytes — AssemblyAI
    // deletes the uploaded file together with the transcript made from it. Leaving the row
    // would report permanent residue for every healthy submission.
    expect(await registerRows()).toEqual([]);
  });

  it("leaves another account's upload row alone", async () => {
    // The delete is scoped by owner as well as by ref. An upload URL is unique per upload,
    // so the two predicates cannot disagree in practice — but the cost of getting it wrong
    // is deleting somebody else's outstanding erasure obligation.
    await sql`
      update public.deletion_register
         set user_id = ${dest.userId}
       where artifact_kind = ${VENDOR_UPLOAD_KIND} and artifact_ref = ${uploadUrl}
    `;

    await settleVendorSubmission(entryId, source.userId, uploadUrl, transcriptId, true);

    expect(await registerRows()).toEqual([
      { kind: VENDOR_UPLOAD_KIND, ref: uploadUrl, userId: dest.userId },
    ]);
  });
});
