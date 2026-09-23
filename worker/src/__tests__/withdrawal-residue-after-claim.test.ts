import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The residue count going blind at a claim.
 *
 * `deletion_register` deliberately outlives the anonymous auth user it was written for
 * (20260920000002), and `claim_anonymous_data` does not reattribute it — it re-owns sixteen
 * tables and this is not one of them. So a transcript that failed under the anonymous uid,
 * spent its `attempts` ceiling, and was then re-owned leaves a register row still recording
 * the anonymous account while the ENTRY carrying that provider id belongs to the destination.
 *
 * The readiness clause that waives such a row is anchored on the entry
 * (`public.entries e where e.user_id = w.user_id`), so the destination's episode becomes
 * ready over it. The count that qualifies the stamp was anchored on `d.user_id` alone, so it
 * could not see the same row — and `record_withdrawal_effective(id, 0)` ASSERTS a clean
 * enforcement, which is exactly what 20260923000006 added the column to stop happening. The
 * withdrawal record then names no residue it in fact carries.
 *
 * The two anchors have to agree, and these pin that they do.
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

import {
  confirmEnforcedCollectionWithdrawals,
  VENDOR_UPLOAD_KIND,
  WITHDRAWAL_DELETION_CEILING,
} from "../withdrawalGate.ts";

const DEST = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const COUNT = "count(*)::int as n";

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

function countQuery(): { text: string; args: unknown[] } {
  return h.recorded.find((q) => q.text.includes(COUNT))!;
}

beforeEach(() => {
  h.reset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("the residue count follows the entry's current owner too", () => {
  it("counts a register row whose recorded owner the claim left behind", async () => {
    readyEpisode(0);

    await confirmEnforcedCollectionWithdrawals();

    const q = countQuery();
    // The register row still names the anonymous uid. Reaching it needs the entry that
    // carries the provider id, which IS the destination's after the claim.
    expect(q.text).toContain("from public.entries e");
    expect(q.text).toContain("e.transcript_provider_id = d.artifact_ref");
    expect(q.text).toContain("e.user_id =");
    // The account is named twice: once as the row's recorded owner, once as the entry's
    // current owner. On the register-anchored form alone it appeared once.
    expect(q.args.filter((a) => a === DEST)).toHaveLength(2);
  });

  it("keeps the register-anchored half, which is the only way to see an upload row", async () => {
    readyEpisode(0);

    await confirmEnforcedCollectionWithdrawals();

    const q = countQuery();
    // An assemblyai_upload's ref is an upload URL and no entry ever holds one, so dropping
    // d.user_id in favour of the entry anchor would make permanent upload residue invisible.
    expect(q.text).toContain("d.user_id =");
    expect(q.text).toContain("or d.artifact_kind =");
    expect(q.args).toContain(VENDOR_UPLOAD_KIND);
    // The entry anchor is scoped to transcripts for the same reason: an upload ref could
    // never match transcript_provider_id, and the predicate should say so.
    expect(q.text).toContain("d.artifact_kind = 'assemblyai_transcript'");
  });

  it("keeps the ceiling bound: a live transcript row blocks rather than being counted", async () => {
    readyEpisode(0);

    await confirmEnforcedCollectionWithdrawals();

    const q = countQuery();
    expect(q.text).toContain("d.erased_at is null");
    expect(q.text).toContain("d.attempts >=");
    expect(q.args).toContain(WITHDRAWAL_DELETION_CEILING);
  });

  it("records the number it measured on the withdrawal row", async () => {
    readyEpisode(1);

    expect(await confirmEnforcedCollectionWithdrawals()).toBe(1);

    const stamp = h.recorded.find((q) => q.text.includes("record_withdrawal_effective"))!;
    // Asserted, never defaulted: a clean confirmation and an unmeasured one stay
    // distinguishable forever, and this episode is not the clean one.
    expect(stamp.args).toEqual(["7", 1]);
  });
});
