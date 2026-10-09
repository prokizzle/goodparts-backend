import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

/**
 * GOO-1040 (c): a take under a begun single-entry delete never reaches AssemblyAI.
 *
 * begin_entry_delete refuses a running job and the claim trigger refuses a stamped one, so the
 * stamp can only meet a run that is already past its claim in a race this suite stages directly:
 * the stamp commits right after claimJob returns. From there reserveTranscriptionSubmission is the
 * last line before the upload. The AssemblyAI client and Storage are mocked, and fetch is stubbed,
 * so the assertion is on the provider calls themselves, not on the reservation's answer.
 */

/** Set per test: runs after the real claimJob has committed, before processTranscription goes on. */
let afterClaim: ((entryId: string) => Promise<void>) | null = null;

vi.mock("../../db.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../db.ts")>();
  return {
    ...actual,
    claimJob: async (entryId: string, generation: number | null = null) => {
      const claim = await actual.claimJob(entryId, generation);
      if (claim && afterClaim) await afterClaim(entryId);
      return claim;
    },
  };
});
vi.mock("../../assemblyai.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../assemblyai.ts")>()),
  submitTranscription: vi.fn(async () => "t_submit_guard"),
}));
vi.mock("../../storage.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../storage.ts")>()),
  openAudioStream: vi.fn(async () => ({
    body: new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1]));
        c.close();
      },
    }),
    contentLength: 1,
  })),
  deleteAudio: vi.fn(async () => {}),
}));

import { sql } from "../../db.ts";
import { submitTranscription } from "../../assemblyai.ts";
import { deleteAudio, openAudioStream } from "../../storage.ts";
import { processTranscription } from "../../pipeline.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/** A take waiting for its submit: audio stored, no provider id, job pending at generation 1. */
async function seedTake(uid: string): Promise<{ id: string; path: string }> {
  const id = randomUUID();
  const path = `${uid}/${id}.wav`;
  await sql`
    insert into public.entries (id, user_id, status, source, audio_path, audio_object_key)
    values (${id}, ${uid}, 'transcribing', 'take', ${path}, ${path})
  `;
  await sql`
    insert into public.pipeline_jobs (entry_id, user_id, status, stage, attempt)
    values (${id}, ${uid}, 'pending', 'transcribing', 1)
  `;
  return { id, path };
}

/** What begin_entry_delete leaves on the row, without its refusal of a running job. */
async function stamp(entryId: string): Promise<void> {
  await sql`update public.entries set deleting_at = clock_timestamp() where id = ${entryId}`;
}

afterAll(async () => {
  await sql.end({ timeout: 5 });
});

describeDb("processTranscription under a begun single-entry delete (real database)", () => {
  let fx: Fixture;
  const fetchSpy = vi.fn(async (..._args: unknown[]) => new Response("unexpected", { status: 500 }));

  beforeEach(async () => {
    fx = await seedUser();
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchSpy);
    afterClaim = null;
  });

  afterEach(async () => {
    afterClaim = null;
    vi.unstubAllGlobals();
    await sql`delete from public.deletion_register where user_id = ${fx.userId}`;
    await sql`delete from public.entries where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  it("(c) never opens, uploads or submits the audio of a take stamped after its claim", async () => {
    const { id, path } = await seedTake(fx.userId);
    afterClaim = stamp;

    const result = await processTranscription(id, fx.userId, 1, null);

    expect(submitTranscription).not.toHaveBeenCalled();
    expect(openAudioStream).not.toHaveBeenCalled();
    expect(deleteAudio).not.toHaveBeenCalled();
    // Stale, so the drain retires the message; the sweep releases the job for delete_entry.
    expect(result.status).toBe("skipped");
    // Nothing left the process for AssemblyAI either, by any route.
    expect(fetchSpy.mock.calls.filter(([url]) => String(url).includes("assemblyai"))).toEqual([]);
    const [row] = await sql<{ audio_path: string | null; provider: string | null }[]>`
      select audio_path, transcript_provider_id as provider from public.entries where id = ${id}
    `;
    expect(row).toEqual({ audio_path: path, provider: null });
  });

  it("(c) the same take without the stamp is submitted (control)", async () => {
    const { id } = await seedTake(fx.userId);

    await processTranscription(id, fx.userId, 1, null);

    expect(openAudioStream).toHaveBeenCalledTimes(1);
    expect(submitTranscription).toHaveBeenCalledTimes(1);
  });
});
