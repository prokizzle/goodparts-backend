import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The park tearing down a live mid-upload run's in-flight marker.
 *
 * Two consumers are normal (service.yaml: maxScale is per REVISION, and a revision swap
 * overlaps two), and the 900s visibility timeout is shorter than a large upload. So:
 * revision A reserves the submit under the account lock and starts streaming; the VT
 * expires; revision B re-reads the message, sees transcript_provider_id null, and parks it.
 * parkWithdrawnMessage releases the job to 'pending' — and the 20260920000014 trigger
 * advances the generation as it does so.
 *
 * Two consequences, and both are pinned here:
 *
 *   * the readiness clause that exists to see an in-flight submit required
 *     `j.status = 'running'`, which the park had just stopped being true, so the same pass
 *     stamped effective_at with zero outstanding copies while the audio was on the wire.
 *     The 45-minute freshness bound was never the problem — the park re-stamps updated_at.
 *   * revision A then finishes: AssemblyAI transcribes the whole recording, and
 *     recordTranscriptionSubmission's `j.attempt = ${attempt}` guard refuses the write
 *     against the advanced generation. The transcript id existed only in that run's
 *     memory, so nothing could erase it and no readiness clause could see it.
 */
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

import { confirmEnforcedCollectionWithdrawals, settleVendorSubmission } from "../withdrawalGate.ts";

const USER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
// The entry the settle re-reads the owner from; see vendor-settle-retarget.test.ts for why
// the pre-upload uid alone is not enough to decide which account the row belongs to.
const ENTRY = "11111111-1111-1111-1111-111111111111";

beforeEach(() => h.reset());

describe("the readiness clause survives the park", () => {
  it("treats a job the park released to 'pending' as a submit that may still be in flight", async () => {
    h.setResponder((text) => {
      if (text.includes("order by w.requested_at")) return [{ id: "7", user_id: USER }];
      if (text.includes("select w.effective_at")) return [{ effective_at: null }];
      if (text.includes("pgmq.q_transcription")) return [{ id: "7" }];
      if (text.includes("count(*)::int as n")) return [{ n: 0 }];
      if (text.includes("record_withdrawal_effective")) return [{ ok: true }];
      return [];
    });

    await confirmEnforcedCollectionWithdrawals();

    const ready = h.recorded.find((q) => q.text.includes("pgmq.q_transcription"))!;
    // The park is what moves the job out of 'running'. A clause that only recognises
    // 'running' therefore goes blind at exactly the moment the withdrawal drain acts, which
    // is the one moment it is meant to cover.
    expect(ready.text).toContain("j.status in ('running', 'pending')");
    expect(ready.text).not.toContain("j.status = 'running'");
    // The rest of the clause is unchanged, including the bound that stops a dead worker
    // holding an episode unenforceable forever.
    expect(ready.text).toContain("e.status = 'transcribing'");
    expect(ready.text).toContain("e.transcript_provider_id is null");
    expect(ready.text).toContain("e.audio_path is not null");
    expect(ready.text).toContain("j.updated_at > now() - interval '45 minutes'");
  });
});

describe("the submit path keeps hold of a transcript its generation lost", () => {
  it("registers the transcript for erasure when the guarded write is refused", async () => {
    // settleVendorSubmission with recordedOnEntry = false: the generation moved (the park
    // advanced it), so entries.transcript_provider_id does NOT hold this id and never will.
    // AssemblyAI transcribed the recording anyway.
    await settleVendorSubmission(ENTRY, USER, null, "t_orphan", false);

    const insert = h.recorded.find((q) => q.text.includes("insert into public.deletion_register"));
    expect(insert).toBeDefined();
    // An ordinary transcript row, not an upload row: this one the deletion drain CAN erase,
    // which is the only way the copy ever goes away.
    expect(insert!.text).toContain("'assemblyai_transcript'");
    // The entry anchor sits between the owner and the id: after a claim the owner can name
    // an account that no longer exists, and the entry is what still resolves (20260923000013).
    expect(insert!.args).toEqual([USER, ENTRY, "t_orphan"]);
  });

  it("registers nothing when the entry did take the provider id", async () => {
    await settleVendorSubmission(ENTRY, USER, null, "t_live", true);

    // The entry holds the handle, the webhook is coming, and the drain must not delete a
    // live user's transcript before it has been fetched.
    expect(h.recorded.some((q) => q.text.includes("insert into public.deletion_register"))).toBe(false);
  });
});
