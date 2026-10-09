import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

/**
 * GOO-1040 (b): a completed AssemblyAI webhook that races begin_entry_delete is acked 200 "ignored".
 *
 * The handler's first read (getEntry) can predate the stamp, so canCompleteTranscription passes and
 * the write itself meets the frozen row: entries_refuse_status_change_while_deleting raises
 * entry_deleting on the status change. completeTranscription and withholdCompletedTranscription
 * must read the stamp as a non-match, or the handler answers 500 and AssemblyAI retries the
 * delivery until delete_entry removes the row. This suite stages that race against the real
 * database by handing the handler a pre-stamp snapshot; only the provider client is mocked.
 */

/** When set, getEntry answers as the row stood before begin_entry_delete committed. */
let preStampSnapshot = false;

vi.mock("../../db.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../db.ts")>();
  return {
    ...actual,
    getEntry: async (entryId: string) => {
      const row = await actual.getEntry(entryId);
      return row && preStampSnapshot ? { ...row, deleting_at: null } : row;
    },
  };
});
vi.mock("../../assemblyai.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../assemblyai.ts")>()),
  fetchTranscriptText: vi.fn(async () => "late words"),
  deleteTranscript: vi.fn(async () => {}),
}));

import { config } from "../../config.ts";
import { sql } from "../../db.ts";
import { deleteTranscript, WEBHOOK_AUTH_HEADER } from "../../assemblyai.ts";
import { handleTranscriptionWebhook } from "../../index.ts";
import { beginEntryDeleteAs } from "./entry-delete-harness.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

function webhook(entryId: string, transcriptId: string): IncomingMessage {
  const stream = new Readable({ read() {} }) as unknown as IncomingMessage;
  Object.assign(stream, {
    headers: { [WEBHOOK_AUTH_HEADER]: config.transcriptionWebhookSecret },
    url: `/webhooks/transcription?entry_id=${entryId}`,
  });
  (stream as unknown as Readable).push(Buffer.from(JSON.stringify({ transcript_id: transcriptId, status: "completed" })));
  (stream as unknown as Readable).push(null);
  return stream;
}

function response(): { res: ServerResponse; status: () => number | undefined; body: () => string | undefined } {
  let status: number | undefined;
  let body: string | undefined;
  const res = {
    headersSent: false,
    writableEnded: false,
    on: vi.fn(),
    writeHead: vi.fn((s: number) => {
      status = s;
    }),
    end: vi.fn((b?: string) => {
      body = b;
    }),
  } as unknown as ServerResponse;
  return { res, status: () => status, body: () => body };
}

/** A take the stuck sweep timed out, still holding its provider id: what a late completion recovers. */
async function seedTimedOutTake(uid: string, provider: string): Promise<string> {
  const id = randomUUID();
  await sql`
    insert into public.entries (id, user_id, status, source, transcript_provider_id, analysis_error_code, analysis_error)
    values (${id}, ${uid}, 'failed', 'take', ${provider}, 'transcription_timeout',
            private.analysis_error_copy('transcription_timeout'))
  `;
  await sql`
    insert into public.pipeline_jobs (entry_id, user_id, status, stage, attempt)
    values (${id}, ${uid}, 'failed', 'transcribing', 1)
  `;
  return id;
}

afterAll(async () => {
  await sql.end({ timeout: 5 });
});

describeDb("a completed webhook racing begin_entry_delete (real database)", () => {
  let fx: Fixture;

  beforeEach(async () => {
    fx = await seedUser();
    vi.clearAllMocks();
    preStampSnapshot = false;
  });

  afterEach(async () => {
    preStampSnapshot = false;
    await sql`delete from public.processing_withdrawals where user_id = ${fx.userId}`;
    await sql`delete from public.deletion_register where user_id = ${fx.userId}`;
    await sql`delete from public.entries where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  it("(b) completeTranscription meets the stamp: 200 ignored, nothing written or enqueued, provider copy erased", async () => {
    const provider = `t_${randomUUID()}`;
    const id = await seedTimedOutTake(fx.userId, provider);
    await beginEntryDeleteAs(fx.userId, id);
    preStampSnapshot = true;

    const { res, status, body } = response();
    await handleTranscriptionWebhook(webhook(id, provider), res);

    expect(status()).toBe(200);
    expect(body()).toBe("ignored");
    expect(deleteTranscript).toHaveBeenCalledWith(provider);
    const [row] = await sql<{ status: string; transcript: string | null }[]>`
      select status::text, transcript from public.entries where id = ${id}
    `;
    expect(row).toEqual({ status: "failed", transcript: null });
    const queued = await sql`
      select 1 from pgmq.q_entry_pipeline where public.pgmq_payload(message)->>'entry_id' = ${id}
    `;
    expect(queued).toHaveLength(0);
  });

  it("(b) withholdCompletedTranscription meets the stamp for a withdrawn account: 200 ignored", async () => {
    const provider = `t_${randomUUID()}`;
    const id = await seedTimedOutTake(fx.userId, provider);
    await beginEntryDeleteAs(fx.userId, id);
    await sql`
      insert into public.processing_withdrawals (user_id, scope, requested_by)
      values (${fx.userId}, 'collection', 'account_holder')
    `;
    preStampSnapshot = true;

    const { res, status, body } = response();
    await handleTranscriptionWebhook(webhook(id, provider), res);

    expect(status()).toBe(200);
    expect(body()).toBe("ignored");
    expect(deleteTranscript).toHaveBeenCalledWith(provider);
    const [row] = await sql<{ transcript: string | null }[]>`select transcript from public.entries where id = ${id}`;
    expect(row!.transcript).toBeNull();
  });

  it("(b) the same late completion without a delete is applied (control)", async () => {
    const provider = `t_${randomUUID()}`;
    const id = await seedTimedOutTake(fx.userId, provider);

    const { res, status, body } = response();
    await handleTranscriptionWebhook(webhook(id, provider), res);

    expect(status()).toBe(200);
    expect(body()).toBe(JSON.stringify({ ok: true }));
    const [row] = await sql<{ status: string }[]>`select status::text from public.entries where id = ${id}`;
    expect(row!.status).toBe("received");
  });
});
