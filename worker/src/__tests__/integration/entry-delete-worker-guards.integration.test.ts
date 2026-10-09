import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  claimJob,
  completeTranscription,
  failEntryAndJob,
  failTranscription,
  retireHeldPostEnrichment,
  retireUnderBegunDelete,
  sql,
} from "../../db.ts";
import { drainDeletionRegister } from "../../deletion-register.ts";
import { createFailureStreak } from "../../db-transient.ts";
import { reserveTranscriptionSubmission, withholdCompletedTranscription } from "../../withdrawalGate.ts";
import { beginEntryDeleteAs, cancelEntryDeleteAs } from "./entry-delete-harness.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-1040: worker writes that hold no claim, against an entry under a begun single-entry delete.
 *
 * begin_entry_delete stamps entries.deleting_at, and from then on the trigger
 * entries_refuse_status_change_while_deleting raises entry_deleting (P0001) on any status change.
 * Each worker path that writes a status must read the stamp as a stale delivery: answer "not
 * applied" without throwing, so its message or webhook is retired or acked instead of looping.
 */

async function seedEntry(
  uid: string,
  fields: { status: string; providerId?: string | null; code?: string | null; transcript?: string | null },
): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    insert into public.entries (user_id, status, source, transcript, transcript_provider_id, analysis_error_code, analysis_error)
    values (${uid}, ${fields.status}, 'take', ${fields.transcript ?? null}, ${fields.providerId ?? null}, ${fields.code ?? null},
            private.analysis_error_copy(${fields.code ?? null}))
    returning id
  `;
  return row!.id;
}

async function seedJob(entryId: string, uid: string, status: string, attempt = 1): Promise<void> {
  await sql`
    insert into public.pipeline_jobs (entry_id, user_id, status, stage, attempt)
    values (${entryId}, ${uid}, ${status}, 'received', ${attempt})
    on conflict (entry_id) do update set status = excluded.status, attempt = excluded.attempt
  `;
}

/** Stamp deleting_at as begin_entry_delete does, for shapes begin itself would refuse (a running job). */
async function stamp(entryId: string): Promise<void> {
  await sql`update public.entries set deleting_at = clock_timestamp() where id = ${entryId}`;
}

const statusOf = async (id: string): Promise<string> =>
  (await sql<{ status: string }[]>`select status from public.entries where id = ${id}`)[0]!.status;

afterAll(async () => {
  await sql.end({ timeout: 5 });
});

describeDb("worker writes under a begun single-entry delete (real database)", () => {
  let fx: Fixture;

  beforeEach(async () => {
    fx = await seedUser();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await sql`delete from public.processing_withdrawals where user_id = ${fx.userId}`;
    await sql`delete from public.deletion_register where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  it("(a) failEntryAndJob answers false, does not throw, and leaves the stamped entry and its job as they were", async () => {
    const id = await seedEntry(fx.userId, { status: "transcribing" });
    await seedJob(id, fx.userId, "pending");
    await stamp(id);
    await expect(
      failEntryAndJob(id, "audio_missing", "audio_path missing", { owner: fx.userId, entryStatus: "transcribing" }),
    ).resolves.toBe(false);
    expect(await statusOf(id)).toBe("transcribing");
    const [job] = await sql<{ status: string }[]>`select status from public.pipeline_jobs where entry_id = ${id}`;
    expect(job!.status).toBe("pending");
  });

  it("(a) without the stamp the same call still fails the entry (control)", async () => {
    const id = await seedEntry(fx.userId, { status: "transcribing" });
    await seedJob(id, fx.userId, "pending");
    await expect(
      failEntryAndJob(id, "audio_missing", "audio_path missing", { owner: fx.userId, entryStatus: "transcribing" }),
    ).resolves.toBe(true);
    expect(await statusOf(id)).toBe("failed");
  });

  it("(b) a late completion for a timed-out take under a begun delete is not applied, and nothing is enqueued", async () => {
    const provider = `t_${randomUUID()}`;
    const id = await seedEntry(fx.userId, { status: "failed", providerId: provider, code: "transcription_timeout" });
    await seedJob(id, fx.userId, "failed");
    await beginEntryDeleteAs(fx.userId, id);
    await expect(
      completeTranscription(id, provider, "words", "entry_pipeline", { entry_id: id, user_id: fx.userId }),
    ).resolves.toBe(false);
    expect(await statusOf(id)).toBe("failed");
    const queued = await sql`
      select 1 from pgmq.q_entry_pipeline where public.pgmq_payload(message)->>'entry_id' = ${id}
    `;
    expect(queued).toHaveLength(0);
    // begin registered the provider transcript, so the drain erases it whatever the webhook did.
    const reg = await sql`
      select 1 from public.deletion_register where entry_id = ${id} and artifact_kind = 'assemblyai_transcript'
    `;
    expect(reg).toHaveLength(1);
  });

  it("(b) withholdCompletedTranscription answers stale, not entry_deleting, for a withdrawn account", async () => {
    const provider = `t_${randomUUID()}`;
    const id = await seedEntry(fx.userId, { status: "failed", providerId: provider, code: "transcription_timeout" });
    await seedJob(id, fx.userId, "failed");
    await beginEntryDeleteAs(fx.userId, id);
    await sql`
      insert into public.processing_withdrawals (user_id, scope, requested_by)
      values (${fx.userId}, 'collection', 'account_holder')
    `;
    await expect(withholdCompletedTranscription(id, fx.userId, provider, "words")).resolves.toBe("stale");
    expect(await statusOf(id)).toBe("failed");
  });

  it("(b) failTranscription leaves a stamped take alone instead of raising", async () => {
    const provider = `t_${randomUUID()}`;
    const id = await seedEntry(fx.userId, { status: "transcribing", providerId: provider });
    await seedJob(id, fx.userId, "running");
    await stamp(id);
    await expect(failTranscription(id, provider, "transcription_failed", "assemblyai status: error")).resolves.toBe(false);
    expect(await statusOf(id)).toBe("transcribing");
  });

  it("(c) reserveTranscriptionSubmission never reserves a stamped take for the provider", async () => {
    const id = await seedEntry(fx.userId, { status: "transcribing" });
    await seedJob(id, fx.userId, "running", 3);
    await stamp(id);
    await expect(reserveTranscriptionSubmission(id, fx.userId, 3)).resolves.toBe("stale");
  });

  it("(c) the same reservation succeeds without the stamp (control)", async () => {
    const id = await seedEntry(fx.userId, { status: "transcribing" });
    await seedJob(id, fx.userId, "running", 3);
    await expect(reserveTranscriptionSubmission(id, fx.userId, 3)).resolves.toBe("reserved");
  });

  it("(d) claimJob gets no row for a take under a begun delete, and the job stays pending at its generation", async () => {
    const id = await seedEntry(fx.userId, { status: "received", transcript: "words" });
    await seedJob(id, fx.userId, "pending", 2);
    await stamp(id);
    await expect(claimJob(id, 2)).resolves.toBeNull();
    const [job] = await sql<{ status: string; attempt: number }[]>`
      select status, attempt from public.pipeline_jobs where entry_id = ${id}
    `;
    expect(job).toEqual({ status: "pending", attempt: 2 });
  });

  /** post_enrichment messages queued for `entryId`. */
  const postEnrichmentFor = async (entryId: string): Promise<{ msg_id: number }[]> =>
    sql<{ msg_id: number }[]>`
      select msg_id from pgmq.q_post_enrichment where public.pgmq_payload(message)->>'entry_id' = ${entryId}
    `;

  /** An enriched take with its job done, begun, then the late post_enrichment send (held). */
  async function heldSend(): Promise<{ entryId: string; msgId: number }> {
    const entryId = await seedEntry(fx.userId, { status: "enriched", transcript: "words" });
    await seedJob(entryId, fx.userId, "done");
    await beginEntryDeleteAs(fx.userId, entryId);
    const [sent] = await sql<{ id: number }[]>`
      select pgmq.send('post_enrichment', ${JSON.stringify({ entry_id: entryId, user_id: fx.userId, generation: 1 })}::text::jsonb) as id
    `;
    const [held] = await sql<{ at: Date | null }[]>`select post_enrichment_held_at as at from public.entries where id = ${entryId}`;
    expect(held!.at).not.toBeNull();
    return { entryId, msgId: Number(sent!.id) };
  }

  it("(e) a held post_enrichment is retired under the lock, and the cancel then re-sends it", async () => {
    const { entryId, msgId } = await heldSend();
    expect(await retireHeldPostEnrichment(entryId, msgId)).toBe("retired");
    expect(await postEnrichmentFor(entryId)).toHaveLength(0);
    await cancelEntryDeleteAs(fx.userId, entryId);
    expect(await postEnrichmentFor(entryId)).toHaveLength(1);
  });

  it("(e) a cancel that committed first leaves the delivery queued: it is the only copy", async () => {
    const { entryId, msgId } = await heldSend();
    // The cancel counts the leased delivery as queued and sends none.
    await cancelEntryDeleteAs(fx.userId, entryId);
    expect(await postEnrichmentFor(entryId)).toHaveLength(1);
    expect(await retireHeldPostEnrichment(entryId, msgId)).toBe("reinstated");
    expect((await postEnrichmentFor(entryId)).map((r) => Number(r.msg_id))).toEqual([msgId]);
  });

  /** entry_pipeline messages queued for `entryId`. */
  const entryPipelineFor = async (entryId: string): Promise<{ msg_id: number }[]> =>
    sql<{ msg_id: number }[]>`
      select msg_id from pgmq.q_entry_pipeline where public.pgmq_payload(message)->>'entry_id' = ${entryId}
    `;

  /**
   * A 'received' take a collection withdrawal parked, under a begun delete, the withdrawal since
   * lifted (its reinstatement skips a take under a begun delete), and its leased delivery.
   */
  async function parkedTake(): Promise<{ entryId: string; msgId: number }> {
    const entryId = await seedEntry(fx.userId, { status: "received", transcript: "words" });
    await seedJob(entryId, fx.userId, "pending");
    await sql`
      insert into public.processing_withdrawals (user_id, scope, requested_by)
      values (${fx.userId}, 'collection', 'account_holder')
    `;
    await beginEntryDeleteAs(fx.userId, entryId);
    await sql`delete from public.processing_withdrawals where user_id = ${fx.userId}`;
    const [sent] = await sql<{ id: number }[]>`
      select pgmq.send('entry_pipeline', ${JSON.stringify({ entry_id: entryId, user_id: fx.userId, generation: 1 })}::text::jsonb) as id
    `;
    return { entryId, msgId: Number(sent!.id) };
  }

  it("(f) a poison-age entry_pipeline delivery is retired under the lock, and the cancel then re-drives the take", async () => {
    const { entryId, msgId } = await parkedTake();
    expect(await retireUnderBegunDelete("entry_pipeline", entryId, msgId)).toBe("retired");
    expect(await entryPipelineFor(entryId)).toHaveLength(0);
    await cancelEntryDeleteAs(fx.userId, entryId);
    expect(await entryPipelineFor(entryId)).toHaveLength(1);
  });

  it("(f) a cancel that committed first leaves the poison-age delivery queued: it is the take's only copy", async () => {
    const { entryId, msgId } = await parkedTake();
    await cancelEntryDeleteAs(fx.userId, entryId);
    expect((await entryPipelineFor(entryId)).map((r) => Number(r.msg_id))).toEqual([msgId]);
    expect(await retireUnderBegunDelete("entry_pipeline", entryId, msgId)).toBe("reinstated");
    expect((await entryPipelineFor(entryId)).map((r) => Number(r.msg_id))).toEqual([msgId]);
  });

  it("drain: re-sent provider DELETE is idempotent and recorded where entry_delete_provider_statuses reads it", async () => {
    const provider = `t_${randomUUID()}`;
    const id = await seedEntry(fx.userId, { status: "failed", providerId: provider, code: "transcription_failed" });
    await beginEntryDeleteAs(fx.userId, id);
    const before = await sql<{ s: Record<string, { status: string }> }[]>`
      select private.entry_delete_provider_statuses(${fx.userId}::uuid, ${id}::uuid, false, null) as s
    `;
    expect(before[0]!.s.provider_transcript?.status).toBe("requested_unconfirmed");
    // AssemblyAI already erased it (the webhook did, or an earlier pass): the re-sent DELETE 404s.
    const fetchMock = vi.fn(async () => new Response("not found", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    await drainDeletionRegister(createFailureStreak());
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining(`/v2/transcript/${provider}`), expect.anything());
    const after = await sql<{ s: Record<string, { status: string }> }[]>`
      select private.entry_delete_provider_statuses(${fx.userId}::uuid, ${id}::uuid, false, null) as s
    `;
    expect(after[0]!.s.provider_transcript?.status).toBe("removed");
  });

  it("drain: a provider that answers 'already deleted' with a 400 counts as erased too", async () => {
    const provider = `t_${randomUUID()}`;
    const id = await seedEntry(fx.userId, { status: "failed", providerId: provider, code: "transcription_failed" });
    await beginEntryDeleteAs(fx.userId, id);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "Transcript has already been deleted" }), { status: 400 })),
    );
    await drainDeletionRegister(createFailureStreak());
    const [row] = await sql<{ erased: boolean; attempts: number }[]>`
      select erased_at is not null as erased, attempts from public.deletion_register
       where entry_id = ${id} and artifact_kind = 'assemblyai_transcript'
    `;
    expect(row).toEqual({ erased: true, attempts: 0 });
  });
});
