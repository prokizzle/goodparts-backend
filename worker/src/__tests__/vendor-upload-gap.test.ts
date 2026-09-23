import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The window between POST /v2/upload and POST /v2/transcript.
 *
 * AssemblyAI has the user's recording the moment the FIRST request returns. The id that
 * every withdrawal-enforcement predicate keys off — entries.transcript_provider_id — comes
 * from the SECOND. So for the length of that gap the database says the vendor holds nothing
 * while it holds everything, and a run that dies there (5xx, socket reset, SIGTERM during a
 * revision swap) leaves a copy no row anywhere can name: the confirming pass finds the
 * queues empty and certifies `unerased_vendor_copies = 0`, which 20260923000006 defines as
 * "No vendor copy outstanding".
 *
 * These pin the handle being written down inside the gap rather than after it.
 */
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => "" });
const fail = (status: number) => ({ ok: false, status, json: async () => ({}), text: async () => "" });

const h = vi.hoisted(() => {
  const recorded: { text: string; args: unknown[] }[] = [];
  let depth = 0;
  let respond: (text: string) => unknown[] = () => [];
  function tag(strings: TemplateStringsArray, ...args: unknown[]): Promise<unknown[]> {
    const text = strings.join(" ? ");
    recorded.push({ text: (depth > 0 ? "tx: " : "") + text, args });
    return Promise.resolve(respond(text));
  }
  (tag as unknown as { begin: unknown }).begin = async (cb: (tx: typeof tag) => Promise<unknown>) => {
    recorded.push({ text: "BEGIN", args: [] });
    depth += 1;
    try {
      return await cb(tag);
    } finally {
      depth -= 1;
      recorded.push({ text: "COMMIT", args: [] });
    }
  };
  return {
    recorded,
    sql: tag,
    setResponder(fn: (text: string) => unknown[]) {
      respond = fn;
    },
    reset() {
      recorded.length = 0;
      depth = 0;
      respond = () => [];
    },
  };
});

vi.mock("../db.ts", () => ({ sql: h.sql }));

import { submitTranscription } from "../assemblyai.ts";
import {
  VENDOR_UPLOAD_KIND,
  WITHDRAWAL_DELETION_CEILING,
  confirmEnforcedCollectionWithdrawals,
  registerVendorUpload,
  settleVendorSubmission,
} from "../withdrawalGate.ts";

const USER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const UPLOAD = "https://cdn.assemblyai.com/upload/abc";
// settleVendorSubmission re-reads the entry's owner under the account lock before it files
// the transcript, so it takes the entry id as well as the uid the upload row was written
// under. The two are different exactly when claim_anonymous_data lands mid-upload.
const ENTRY = "11111111-1111-1111-1111-111111111111";

beforeEach(() => h.reset());
afterEach(() => vi.unstubAllGlobals());

describe("submitTranscription records the vendor copy inside the gap", () => {
  it("awaits the recorder with the upload url BEFORE the create request goes out", async () => {
    const order: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      order.push(String(url).includes("/v2/upload") ? "upload" : "create");
      return String(url).includes("/v2/upload") ? ok({ upload_url: UPLOAD }) : ok({ id: "t_1" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const seen: string[] = [];

    const id = await submitTranscription(new Uint8Array([1]), "https://w/hook", "s", null, async (u) => {
      order.push("recorded");
      seen.push(u);
    });

    expect(id).toBe("t_1");
    // Recording after the create would be recording only the cases that did not need it:
    // the create is the request that loses the handle.
    expect(order).toEqual(["upload", "recorded", "create"]);
    expect(seen).toEqual([UPLOAD]);
  });

  it("does not create the transcript when the copy could not be recorded", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({ upload_url: UPLOAD }))
      .mockResolvedValueOnce(ok({ id: "t_1" }));
    vi.stubGlobal("fetch", fetchMock);

    // Fail-closed, deliberately. It costs a redelivery — and a redelivery re-uploads — but
    // the alternative is knowingly creating a transcript over audio we have just failed to
    // make erasable, which is the whole thing this path exists to prevent.
    await expect(
      submitTranscription(new Uint8Array([1]), "https://w/hook", "s", null, async () => {
        throw new Error("deadlock detected");
      }),
    ).rejects.toThrow("deadlock detected");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/v2/upload");
  });

  it("leaves the copy recorded when the create request is the thing that fails", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({ upload_url: UPLOAD }))
      .mockResolvedValueOnce(fail(503));
    vi.stubGlobal("fetch", fetchMock);
    const seen: string[] = [];

    await expect(
      submitTranscription(new Uint8Array([1]), "https://w/hook", "s", null, async (u) => {
        seen.push(u);
      }),
    ).rejects.toThrow("assemblyai create failed: 503");

    // THIS is the loss the finding describes: no id was ever returned, so without the
    // recorder there is no row, no column and no log line that names the copy again.
    expect(seen).toEqual([UPLOAD]);
  });
});

describe("registerVendorUpload", () => {
  it("writes an assemblyai_upload row at the drain's ceiling", async () => {
    await registerVendorUpload(USER, UPLOAD);

    const insert = h.recorded.find((q) => q.text.includes("insert into public.deletion_register"));
    expect(insert).toBeDefined();
    // Its own kind: an upload URL handed to the drain as an 'assemblyai_transcript' becomes
    // DELETE /v2/transcript/<url>, which 404s, and eraseTranscript reads a 404 as
    // confirmation — the row would be stamped erased having erased nothing.
    expect(insert!.args).toContain(VENDOR_UPLOAD_KIND);
    expect(insert!.args).toContain(UPLOAD);
    // Born at the ceiling: AssemblyAI publishes no delete for an upload with no transcript,
    // so a row at attempts 0 would sit at the head of readOutstandingDeletions' oldest-first,
    // kind-agnostic batch forever and starve the erasures that can succeed.
    expect(insert!.args).toContain(WITHDRAWAL_DELETION_CEILING);
    expect(insert!.text).toContain("on conflict (artifact_kind, artifact_ref) do nothing");
  });
});

describe("settleVendorSubmission", () => {
  it("retires the upload row once the transcript id supersedes it", async () => {
    await settleVendorSubmission(ENTRY, USER, UPLOAD, "t_1", true);

    const del = h.recorded.find((q) => q.text.includes("delete from public.deletion_register"));
    expect(del).toBeDefined();
    expect(del!.args).toContain(UPLOAD);
    // AssemblyAI removes the uploaded file together with the transcript made from it, so
    // the id on the entry now covers the same bytes. Leaving the row would report permanent
    // residue for every healthy submission.
    expect(h.recorded.some((q) => q.text.includes("'assemblyai_transcript'"))).toBe(false);
  });

  it("does both writes in one transaction", async () => {
    await settleVendorSubmission(ENTRY, USER, UPLOAD, "t_1", false);

    const seq = h.recorded.map((q) => q.text);
    const begin = seq.indexOf("BEGIN");
    const commit = seq.indexOf("COMMIT");
    const insert = seq.findIndex((t) => t.includes("'assemblyai_transcript'"));
    const del = seq.findIndex((t) => t.includes("delete from public.deletion_register"));
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(insert).toBeGreaterThan(begin);
    expect(del).toBeGreaterThan(insert);
    expect(del).toBeLessThan(commit);
  });
});

describe("the confirming pass counts an upload it cannot erase", () => {
  it("counts assemblyai_upload rows unconditionally rather than blocking on them", async () => {
    h.setResponder((text) => {
      if (text.includes("order by w.requested_at")) return [{ id: "7", user_id: USER }];
      if (text.includes("select w.effective_at")) return [{ effective_at: null }];
      if (text.includes("pgmq.q_transcription")) return [{ id: "7" }];
      if (text.includes("count(*)::int as n")) return [{ n: 2 }];
      if (text.includes("record_withdrawal_effective")) return [{ ok: true }];
      return [];
    });

    expect(await confirmEnforcedCollectionWithdrawals()).toBe(1);

    const count = h.recorded.find((q) => q.text.includes("count(*)::int as n"))!;
    // Unconditional, NOT gated on the attempts ceiling the transcript kind uses. A
    // transcript below the ceiling is still live work and blocks the stamp; an upload is
    // never live work, because no request this worker can send erases it. Blocking would
    // hold the episode unenforceable forever over something no retry can clear.
    expect(count.text).toContain("or d.artifact_kind = ");
    expect(count.args).toContain(VENDOR_UPLOAD_KIND);
    // And the number reaches the row rather than only a log line (20260923000006).
    const stamp = h.recorded.find((q) => q.text.includes("record_withdrawal_effective"))!;
    expect(stamp.args).toEqual(["7", 2]);
  });
});
