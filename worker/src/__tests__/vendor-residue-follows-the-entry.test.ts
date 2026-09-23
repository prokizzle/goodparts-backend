import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Residue that has to arrive wherever the ENTRY arrives.
 *
 * `deletion_register` outlives the account it was written for on purpose (20260920000002),
 * and `claim_anonymous_data` re-owns sixteen tables without touching it before deleting the
 * anonymous source. So `d.user_id` can name a uid that no longer exists, and the confirming
 * pass's other anchor — an entry whose `transcript_provider_id` equals the row's ref — is
 * blind to two whole classes of row:
 *
 *   * an `assemblyai_upload`, whose ref is an upload URL that no entry column ever holds;
 *   * a transcript registered by `withholdCompletedTranscription`, which nulls
 *     `transcript_provider_id` in the same transaction that writes the row.
 *
 * The destination inherits the entry and cannot see the vendor copy that came with it;
 * `record_withdrawal_effective(id, 0)` then asserts a clean enforcement over it. These pin
 * the third anchor — `deletion_register.entry_id` (20260923000013) — being written by every
 * writer that knows an entry, and being read by both halves of the confirming pass.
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

import { VendorUploadUnrecordedError, submitTranscription } from "../assemblyai.ts";
import {
  VENDOR_UPLOAD_KIND,
  confirmEnforcedCollectionWithdrawals,
  registerVendorUpload,
  settleVendorSubmission,
  withholdCompletedTranscription,
} from "../withdrawalGate.ts";

/** The anonymous account the take started under — the uid every pre-upload read returns. */
const ANON = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
/** The account the claim moved the entry to. */
const DEST = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const ENTRY = "11111111-1111-1111-1111-111111111111";
const UPLOAD = "https://cdn.assemblyai.com/upload/abc";
const COUNT = "count(*)::int as n";

const find = (needle: string) => h.recorded.find((q) => q.text.includes(needle));

beforeEach(() => {
  h.reset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

describe("registerVendorUpload anchors the upload row to its entry", () => {
  it("writes entry_id alongside the uid the pre-upload read produced", async () => {
    await registerVendorUpload(ANON, UPLOAD, ENTRY);

    const insert = find("insert into public.deletion_register")!;
    expect(insert).toBeDefined();
    // The uid stays — it is what settleVendorSubmission's delete keys on, and it is the only
    // anchor for a row whose entry is later deleted outright.
    expect(insert.args).toContain(ANON);
    // The anchor that survives the claim. Without it this row's ONLY reachable owner is a uid
    // claim_anonymous_data has deleted, and the destination's residue count reads zero.
    expect(insert.text).toContain("entry_id");
    expect(insert.args).toContain(ENTRY);
  });

  it("still records the copy when the caller has no entry to name", async () => {
    await registerVendorUpload(ANON, UPLOAD);

    const insert = find("insert into public.deletion_register")!;
    // A missing anchor must never cost the row. An unrecorded upload is unrecoverable —
    // AssemblyAI publishes no list-uploads endpoint — so "no entry id" degrades to exactly
    // the behaviour this row already had, and never to no row at all.
    expect(insert.args).toContain(UPLOAD);
    expect(insert.args).toContain(null);
  });

  it("refuses a non-uuid anchor rather than writing it", async () => {
    // The entry id reaches this function from a URL query string (see assemblyai.ts), which
    // is not a trusted uuid. A malformed value would raise 22P02 on a uuid column and cost
    // the whole row — the one loss this path cannot afford.
    await registerVendorUpload(ANON, UPLOAD, "not-a-uuid");

    const insert = find("insert into public.deletion_register")!;
    expect(insert.args).toContain(null);
    expect(insert.args).not.toContain("not-a-uuid");
  });
});

describe("withholdCompletedTranscription anchors the erasure it registers", () => {
  it("names the entry, which is the only anchor that survives its own provider-id clear", async () => {
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) return [{ user_id: ANON }];
      if (text.includes("as withdrawn")) return [{ withdrawn: true }];
      if (text.includes("update public.entries")) return [{ id: ENTRY }];
      return [];
    });

    expect(await withholdCompletedTranscription(ENTRY, ANON, "t_held", "words")).toBe("withheld");

    const insert = h.recorded.find(
      (q) => q.text.includes("insert into public.deletion_register") && q.args.includes("t_held"),
    )!;
    expect(insert).toBeDefined();
    // This transaction sets transcript_provider_id = null, so the confirming pass's
    // entry-anchored half — which matches on that column — can never reach this row again.
    // The entry id is what is left.
    expect(insert.text).toContain("entry_id");
    expect(insert.args).toContain(ENTRY);
  });
});

describe("settleVendorSubmission anchors the transcript it files", () => {
  it("carries the entry id onto the orphaned-transcript row", async () => {
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) return [{ user_id: DEST }];
      if (text.includes("select e.user_id from public.entries")) return [{ user_id: DEST }];
      return [];
    });

    await settleVendorSubmission(ENTRY, ANON, UPLOAD, "t_orphan", false);

    const insert = h.recorded.find((q) => q.text.includes("'assemblyai_transcript'"))!;
    expect(insert).toBeDefined();
    expect(insert.text).toContain("entry_id");
    expect(insert.args).toContain(ENTRY);
  });
});

/** A ready episode for DEST whose residue count answers `n`. */
function readyEpisode(n: number) {
  h.setResponder((text) => {
    if (text.includes("order by w.requested_at")) return [{ id: "7", user_id: DEST }];
    if (text.includes("select w.effective_at")) return [{ effective_at: null }];
    if (text.includes("pgmq.q_transcription")) return [{ id: "7" }];
    if (text.includes(COUNT)) return [{ n }];
    if (text.includes("record_withdrawal_effective")) return [{ ok: true }];
    return [];
  });
}

describe("the confirming pass reads the entry anchor", () => {
  it("counts residue of ANY kind through the entry the account inherited", async () => {
    readyEpisode(0);

    await confirmEnforcedCollectionWithdrawals();

    const q = find(COUNT)!;
    // Kind-agnostic, unlike the provider-id anchor beside it: an upload URL could never equal
    // transcript_provider_id, so the upload half of the count had no entry anchor at all.
    expect(q.text).toContain("e.id = d.entry_id");
    // And the pre-existing anchors both stay: the register-anchored half is what sees a row
    // whose entry has been deleted outright, the provider-id half is what sees a row written
    // before 20260923000013 had a column to anchor into.
    expect(q.text).toContain("d.user_id =");
    expect(q.text).toContain("e.transcript_provider_id = d.artifact_ref");
    expect(q.args).toContain(VENDOR_UPLOAD_KIND);
    // Still exactly two mentions of the account: the row's recorded owner and the entry's
    // current owner. A third would mean the two anchors had been split into separate scans.
    expect(q.args.filter((a) => a === DEST)).toHaveLength(2);
  });

  it("blocks the stamp on a live transcript the account inherited", async () => {
    readyEpisode(0);

    await confirmEnforcedCollectionWithdrawals();

    const ready = find("pgmq.q_transcription")!;
    // The clause that refuses to stamp while a transcript is still erasable was anchored on
    // d.user_id alone. A withheld transcript registered under the anonymous uid and then
    // claimed is exactly the row it could not see — and unlike the residue count, being blind
    // here means the episode is reported enforced while the drain is still working.
    expect(ready.text).toContain("d.entry_id");
    expect(ready.text).toContain("d.attempts < ");
  });
});

describe("the recorder hook is told which entry the upload belongs to", () => {
  it("passes the entry id the callback URL already names", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      String(url).includes("/v2/upload") ? ok({ upload_url: UPLOAD }) : ok({ id: "t_1" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const seen: [string, string | null][] = [];

    await submitTranscription(
      new Uint8Array([1]),
      `https://w/webhooks/transcription?entry_id=${ENTRY}`,
      "s",
      null,
      async (u, e) => {
        seen.push([u, e]);
      },
    );

    // The webhook URL is the system's own statement of which entry this transcript belongs
    // to — AssemblyAI calls back with it and the webhook handler reads the same parameter —
    // so the upload row and the callback cannot disagree about the entry.
    expect(seen).toEqual([[UPLOAD, ENTRY]]);
  });

  it("passes null rather than guessing when the callback URL names no entry", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      String(url).includes("/v2/upload") ? ok({ upload_url: UPLOAD }) : ok({ id: "t_1" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const seen: (string | null)[] = [];

    await submitTranscription(new Uint8Array([1]), "https://w/hook", "s", null, async (_u, e) => {
      seen.push(e);
    });

    expect(seen).toEqual([null]);
  });

  it("carries the entry id out on the abort, beside the url", async () => {
    const fetchMock = vi.fn(async () => ok({ upload_url: UPLOAD }));
    vi.stubGlobal("fetch", fetchMock);

    const err = await submitTranscription(
      new Uint8Array([1]),
      `https://w/webhooks/transcription?entry_id=${ENTRY}`,
      "s",
      null,
      async () => {
        throw new Error("deadlock detected");
      },
    ).catch((e: unknown) => e);

    // The caller's one chance to re-record this copy is before the run returns, and the
    // retry has to be able to write the anchor too — otherwise the recovery path files the
    // row in exactly the unreachable shape this migration exists to end.
    expect(err).toBeInstanceOf(VendorUploadUnrecordedError);
    expect((err as VendorUploadUnrecordedError).uploadUrl).toBe(UPLOAD);
    expect((err as VendorUploadUnrecordedError).entryId).toBe(ENTRY);
  });

  it("still aborts the submission when the recorder rejects", async () => {
    const fetchMock = vi.fn(async () => ok({ upload_url: UPLOAD }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      submitTranscription(new Uint8Array([1]), "https://w/hook", "s", null, async () => {
        throw new Error("deadlock detected");
      }),
    ).rejects.toThrow("deadlock detected");

    // Fail-closed is unchanged: the create request never goes out over audio we have just
    // failed to make erasable.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("leaves the create failure's own error alone", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({ upload_url: UPLOAD }))
      .mockResolvedValueOnce(fail(503));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      submitTranscription(new Uint8Array([1]), `https://w/hook?entry_id=${ENTRY}`, "s", null, async () => {}),
    ).rejects.toThrow("assemblyai create failed: 503");
  });
});
