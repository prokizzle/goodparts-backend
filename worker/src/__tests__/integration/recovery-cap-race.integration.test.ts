import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { recordTranscriptionSubmission, sql, updateEntryForGeneration } from "../../db.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * The two entry writes that join `pipeline_jobs`, racing a recovery sweep's cap (GOO-769).
 *
 * At its cap each sweep fails the entry and its job in one statement and advances the job's
 * `attempt`, which stops every write guarded on the old generation that STARTS after the sweep
 * commits. A write that started before and waited on the entry row the cap had locked is
 * different. Under READ COMMITTED the waiter re-checks its WHERE against the entry row as the
 * sweep left it, but against the `pipeline_jobs` row it joined as that row was before the cap:
 * the joined row is not re-read. So `j.attempt = <the dead run's>` still matches, and without a
 * test on the entry's own status:
 *
 *   * recordTranscriptionSubmission cleared `audio_path` and installed a provider id on the failed
 *     entry, the worker then deleted the recording, and the webhook discarded the transcript
 *     because the entry was no longer awaiting it;
 *   * updateEntryForGeneration wrote a stage status over 'failed', leaving the entry in flight
 *     with its job failed, which no sweep matches and the app shows as still processing.
 *
 * Only two real sessions can show this, which is why it is here and not in the unit suite: one
 * holds the sweep's transaction open, the other runs the worker's statement into its lock.
 */
describeDb("an entry write racing a recovery sweep's cap (real database)", () => {
  let fx: Fixture;

  beforeAll(async () => {
    fx = await seedUser();
  });
  afterEach(async () => {
    await sql`delete from public.entries where user_id = ${fx.userId}`;
  });
  afterAll(async () => {
    await teardown(fx);
  });

  /** A take at the cap whose run looks dead: 'running' at attempt 7, three recoveries spent. */
  async function seedAtCap(opts: {
    status: string;
    audioPath: string | null;
    staleMinutes: number;
  }): Promise<string> {
    const id = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, transcript, audio_path, audio_object_key)
      values (${id}, ${fx.userId}, ${opts.status}::public.entry_status,
              ${opts.audioPath === null ? "words already transcribed" : null},
              ${opts.audioPath}, ${opts.audioPath})
    `;
    // updated_at is set on INSERT as given: only UPDATE runs the trigger that stamps now().
    await sql`
      insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, recoveries, updated_at)
      values (${id}, ${fx.userId}, ${opts.audioPath === null ? "analyze" : "transcribing"}, 'running', 7, 3,
              now() - make_interval(mins => ${opts.staleMinutes}))
    `;
    return id;
  }

  /** Wait until some backend is blocked on a row lock while running `fragment`. */
  async function untilBlocked(fragment: string): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const rows = await sql<{ n: number }[]>`
        select count(*)::int as n from pg_stat_activity
         where wait_event_type = 'Lock' and datname = current_database()
           and position(${fragment} in query) > 0
      `;
      if (rows[0]!.n > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`no backend blocked on: ${fragment}`);
  }

  /**
   * Run `sweep` in a transaction and hold it open. Start `write` once the sweep has returned,
   * wait until the write is blocked on the sweep's row lock, then commit the sweep.
   */
  async function capWhileWriting<T>(
    sweep: "recover_unsubmitted_transcriptions" | "reconcile_abandoned_pipeline_jobs",
    write: () => Promise<T>,
    blockedOn: string,
  ): Promise<{ requeued: number; written: T }> {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let swept!: (n: number) => void;
    const sweptWith = new Promise<number>((r) => (swept = r));
    const tx = sql.begin(async (t) => {
      const rows = await t.unsafe<{ n: number }[]>(`select public.${sweep}() as n`);
      swept(Number(rows[0]!.n));
      await released;
    });
    const requeued = await sweptWith;
    const writing = write();
    await untilBlocked(blockedOn);
    release();
    await tx;
    return { requeued, written: await writing };
  }

  it("a submission waiting on the transcription cap does not record itself on the failed entry", async () => {
    const path = `${fx.userId}/race.wav`;
    const id = await seedAtCap({ status: "transcribing", audioPath: path, staleMinutes: 60 });

    const { requeued, written } = await capWhileWriting(
      "recover_unsubmitted_transcriptions",
      () => recordTranscriptionSubmission(id, path, "tid-race", 7),
      "set audio_path = null",
    );

    expect(requeued).toBe(0);
    // false is what keeps processTranscription from deleting the recording.
    expect(written).toBe(false);
    const [entry] = await sql<
      { status: string; code: string | null; audio_path: string | null; provider: string | null }[]
    >`
      select status::text, analysis_error_code as code, audio_path, transcript_provider_id as provider
        from public.entries where id = ${id}
    `;
    expect(entry).toEqual({
      status: "failed",
      code: "transcription_retries_exhausted",
      audio_path: path,
      provider: null,
    });
  });

  it("a stage write waiting on the pipeline cap does not move the failed entry back into flight", async () => {
    const id = await seedAtCap({ status: "analyzing", audioPath: null, staleMinutes: 30 });

    const { requeued, written } = await capWhileWriting(
      "reconcile_abandoned_pipeline_jobs",
      () => updateEntryForGeneration(id, { status: "mapping" }, 7),
      "update public.entries e",
    );

    expect(requeued).toBe(0);
    // false is what stops processEntry at this boundary.
    expect(written).toBe(false);
    const [row] = await sql<{ status: string; code: string | null; job: string; attempt: number }[]>`
      select e.status::text, e.analysis_error_code as code, j.status as job, j.attempt
        from public.entries e join public.pipeline_jobs j on j.entry_id = e.id
       where e.id = ${id}
    `;
    expect(row).toEqual({ status: "failed", code: "pipeline_retries_exhausted", job: "failed", attempt: 8 });
  });

  // The guards must not cost the normal path anything: with no sweep in the way, both writes
  // still land for the run that holds the generation.
  it("both writes still apply for the current run of a take in flight", async () => {
    const path = `${fx.userId}/live.wav`;
    const audio = await seedAtCap({ status: "transcribing", audioPath: path, staleMinutes: 0 });
    const text = await seedAtCap({ status: "analyzing", audioPath: null, staleMinutes: 0 });

    expect(await recordTranscriptionSubmission(audio, path, "tid-live", 7)).toBe(true);
    expect(await updateEntryForGeneration(text, { status: "mapping" }, 7)).toBe(true);

    const rows = await sql<{ id: string; status: string; audio_path: string | null; provider: string | null }[]>`
      select id, status::text, audio_path, transcript_provider_id as provider
        from public.entries where id in (${audio}, ${text})
    `;
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(audio)).toMatchObject({ status: "transcribing", audio_path: null, provider: "tid-live" });
    expect(byId.get(text)).toMatchObject({ status: "mapping" });
  });

  // And a failed entry is refused whatever the job says: the worker's own poison path fails
  // the entry without advancing the generation, and a run still holding it must not undo that.
  it("both writes refuse a failed entry even when the job still holds the run's generation", async () => {
    const path = `${fx.userId}/failed.wav`;
    const audio = await seedAtCap({ status: "failed", audioPath: path, staleMinutes: 0 });
    const text = await seedAtCap({ status: "failed", audioPath: null, staleMinutes: 0 });

    expect(await recordTranscriptionSubmission(audio, path, "tid-late", 7)).toBe(false);
    expect(await updateEntryForGeneration(text, { status: "mapping" }, 7)).toBe(false);

    const rows = await sql<{ status: string; audio_path: string | null }[]>`
      select status::text, audio_path from public.entries where id in (${audio}, ${text}) order by audio_path nulls last
    `;
    expect(rows).toEqual([
      { status: "failed", audio_path: path },
      { status: "failed", audio_path: null },
    ]);
  });
});
