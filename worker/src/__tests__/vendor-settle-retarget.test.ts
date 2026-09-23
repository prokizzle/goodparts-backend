import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * settleVendorSubmission filing a transcript under the account that owned the entry BEFORE
 * the network upload.
 *
 * `info.userId` is read in processTranscription before `submitTranscription`, and a large
 * upload is minutes long. `claim_anonymous_data` can commit inside that window: it re-owns
 * `entries` and `pipeline_jobs`, leaves `attempt` alone, deletes the anonymous source
 * account — and does NOT move `deletion_register` rows. The leased q_transcription message
 * cannot be replaced, so the run carries on with the stale uid.
 *
 * If that run then loses its generation (the withdrawal drain parks it, which releases the
 * job to 'pending' and lets the 20260920000014 trigger advance the number), the guarded
 * write is refused and this function is the ONLY thing that records the transcript
 * AssemblyAI is producing anyway. Filed under the deleted uid, the destination's confirming
 * pass cannot see it by either anchor — `d.user_id = w.user_id` names the dead account, and
 * the entry-anchored half needs an entry holding the provider id, which a refused write
 * guarantees there is not — so `record_withdrawal_effective(id, 0)` ASSERTS a clean
 * enforcement over a live vendor copy of the destination's audio.
 *
 * Two defects, pinned separately below: the uid was a pre-network guess, and this was the
 * one `deletion_register` writer in the module that took no account lock, so even the right
 * uid could land between the confirming pass's residue count and its stamp.
 */
const h = vi.hoisted(() => {
  const recorded: { text: string; args: unknown[] }[] = [];
  let respond: (text: string) => unknown[] = () => [];

  function tag(strings: TemplateStringsArray, ...args: unknown[]): Promise<unknown[]> {
    const text = strings.join(" ? ");
    recorded.push({ text, args });
    return Promise.resolve(respond(text));
  }
  (tag as unknown as { begin: unknown }).begin = async (cb: (tx: typeof tag) => Promise<unknown>) => {
    recorded.push({ text: "BEGIN", args: [] });
    try {
      return await cb(tag);
    } finally {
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
      respond = () => [];
    },
  };
});

vi.mock("../db.ts", () => ({ sql: h.sql }));

import { settleVendorSubmission, VENDOR_UPLOAD_KIND } from "../withdrawalGate.ts";

/** The anonymous account the take started under, and the uid registerVendorUpload wrote. */
const ANON = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
/** The account claim_anonymous_data moved the entry to mid-upload. */
const DEST = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const ENTRY = "11111111-1111-1111-1111-111111111111";
const UPLOAD = "https://cdn.assemblyai.com/upload/abc";

/** The unlocked guess. */
const GUESS = "public.entries where id";
/** The read taken under the lock, which is the one that decides. */
const UNDER_LOCK = "public.entries e where e.id";

function texts(): string[] {
  return h.recorded.map((q) => q.text);
}

function locks(): { text: string; args: unknown[] }[] {
  return h.recorded.filter((q) => q.text.includes("lock_account_for_write"));
}

function inserts(): { text: string; args: unknown[] }[] {
  return h.recorded.filter((q) => q.text.includes("insert into public.deletion_register"));
}

function deletes(): { text: string; args: unknown[] }[] {
  return h.recorded.filter((q) => q.text.includes("delete from public.deletion_register"));
}

/** An entry that has already been re-owned and will not move again. */
function settled(owner: string): (text: string) => unknown[] {
  return (text) => (text.includes(GUESS) || text.includes(UNDER_LOCK) ? [{ user_id: owner }] : []);
}

beforeEach(() => {
  h.reset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("settleVendorSubmission re-reads the owner under the lock", () => {
  it("files the transcript under the account the claim moved the entry to", async () => {
    // Round one guesses the anonymous owner and the claim commits while the lock is being
    // waited on, so the read under the lock disagrees. Round two reads the destination,
    // which cannot move again: claim_anonymous_data requires an anonymous source and deletes
    // it, so an entry is re-owned at most once.
    let guesses = 0;
    h.setResponder((text) => {
      if (text.includes(GUESS)) {
        guesses += 1;
        return [{ user_id: guesses === 1 ? ANON : DEST }];
      }
      if (text.includes(UNDER_LOCK)) return [{ user_id: DEST }];
      return [];
    });

    await settleVendorSubmission(ENTRY, ANON, UPLOAD, "t_orphan", false);

    // The whole finding: the row used to name the pre-upload uid, which by now is a deleted
    // account that no confirming pass looks at.
    expect(inserts()).toHaveLength(1);
    expect(inserts()[0]!.args).toEqual([DEST, ENTRY, "t_orphan"]);
    expect(inserts()[0]!.text).toContain("'assemblyai_transcript'");
  });

  it("re-targets rather than writing through the lock it took on a guess", async () => {
    let guesses = 0;
    h.setResponder((text) => {
      if (text.includes(GUESS)) {
        guesses += 1;
        return [{ user_id: guesses === 1 ? ANON : DEST }];
      }
      if (text.includes(UNDER_LOCK)) return [{ user_id: DEST }];
      return [];
    });

    await settleVendorSubmission(ENTRY, ANON, UPLOAD, "t_orphan", false);

    // Two transactions: the first locked the wrong account and rolled back without writing.
    expect(locks()).toHaveLength(2);
    expect(locks()[0]!.args).toContain(ANON);
    expect(locks()[1]!.args).toContain(DEST);
    const firstCommit = texts().indexOf("COMMIT");
    const insert = texts().findIndex((t) => t.includes("insert into public.deletion_register"));
    expect(insert).toBeGreaterThan(firstCommit);
  });

  it("holds the owner's account lock across the register write", async () => {
    // The second defect, independent of the claim: this was the only deletion_register
    // writer in the module that took no lock (enqueueUnlessWithdrawn, the reservation,
    // withholdCompletedTranscription and the confirming pass all do). Without it the insert
    // can commit between confirmOneCollectionWithdrawal's residue count and its
    // record_withdrawal_effective, invisible to that pass under read committed.
    h.setResponder(settled(DEST));

    await settleVendorSubmission(ENTRY, DEST, UPLOAD, "t_orphan", false);

    const lock = texts().findIndex((t) => t.includes("lock_account_for_write"));
    const confirm = texts().findIndex((t) => t.includes(UNDER_LOCK));
    const insert = texts().findIndex((t) => t.includes("insert into public.deletion_register"));
    const commit = texts().indexOf("COMMIT");
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(locks()[0]!.args).toContain(DEST);
    // Lock, then the read that decides, then the write — all before the commit.
    expect(lock).toBeLessThan(confirm);
    expect(confirm).toBeLessThan(insert);
    expect(insert).toBeLessThan(commit);
  });

  it("keeps the upload-row delete on the uid registerVendorUpload actually wrote", async () => {
    // The trap that makes the obvious fix wrong. Re-pointing this delete at the re-read
    // owner makes it match nothing, and the orphan it leaves is born at the deletion ceiling
    // with VENDOR_UPLOAD_NO_RETRY: the drain never retries it, eraseArtifact has no branch
    // for the kind, and the residue count reaches it only through `d.user_id` — which would
    // be the deleted uid — or through `deletion_register.entry_id`, which THIS run's upload
    // row carries but the orphan under the wrong uid is not the row that carries it. It
    // would stay outstanding forever.
    h.setResponder(settled(DEST));

    await settleVendorSubmission(ENTRY, ANON, UPLOAD, "t_orphan", false);

    expect(deletes()).toHaveLength(1);
    expect(deletes()[0]!.args).toContain(ANON);
    expect(deletes()[0]!.args).toContain(UPLOAD);
    expect(deletes()[0]!.args).toContain(VENDOR_UPLOAD_KIND);
    expect(deletes()[0]!.args).not.toContain(DEST);
    // And the two uids really are different in the same transaction, which is the point.
    expect(inserts()[0]!.args).toEqual([DEST, ENTRY, "t_orphan"]);
  });

  it("re-attributes a row an earlier writer filed under the account the claim orphaned", async () => {
    // A row for this ref can already exist — the confirming pass's own backfill,
    // withholdCompletedTranscription, an earlier delivery — carrying the pre-claim uid.
    // `do nothing` would leave that stale attribution in place and the destination's pass
    // still could not see it. Bounded to erased_at is null so a confirmed erasure is never
    // reopened, and it touches user_id only, so the drain keeps its attempts and last_error.
    h.setResponder(settled(DEST));

    await settleVendorSubmission(ENTRY, ANON, UPLOAD, "t_orphan", false);

    expect(inserts()[0]!.text).toContain("do update");
    expect(inserts()[0]!.text).toContain("set user_id = excluded.user_id");
    expect(inserts()[0]!.text).toContain("deletion_register.erased_at is null");
  });

  it("files under the pre-upload uid, without re-attributing, when the entry is gone", async () => {
    // Nothing to re-read an owner from (the entry was deleted). The pre-upload uid is then
    // the best key there is and the transcript still has to be erasable — but there is no
    // confirmed owner to justify overwriting an existing row's attribution.
    h.setResponder(() => []);

    await settleVendorSubmission(ENTRY, ANON, UPLOAD, "t_orphan", false);

    expect(inserts()).toHaveLength(1);
    expect(inserts()[0]!.args).toEqual([ANON, ENTRY, "t_orphan"]);
    expect(inserts()[0]!.text).toContain("do nothing");
  });

  it("writes the row rather than throwing when the owner will not settle", async () => {
    // Not a state a claim can produce — it can only move an entry once. failTranscription
    // throws here because its caller leaves the webhook unacked for redelivery; this call
    // site is inside pipeline.ts's afterCompletion, which swallows a throw into a Sentry
    // warning and then deletes the audio. Throwing would lose the register row AND the
    // source recording, with nothing left to retry into.
    let guesses = 0;
    h.setResponder((text) => {
      if (text.includes(GUESS)) {
        guesses += 1;
        return [{ user_id: guesses % 2 === 1 ? ANON : DEST }];
      }
      if (text.includes(UNDER_LOCK)) return [{ user_id: guesses % 2 === 1 ? DEST : ANON }];
      return [];
    });

    await expect(settleVendorSubmission(ENTRY, ANON, UPLOAD, "t_orphan", false)).resolves.toBeUndefined();

    expect(locks()).toHaveLength(3);
    // The last round files under the owner it re-read, not under the account it locked: a
    // row naming the right account with a narrow serialisation gap is recoverable, a lost
    // row is not.
    expect(inserts()).toHaveLength(1);
    expect(inserts()[0]!.args).toEqual([DEST, ENTRY, "t_orphan"]);
  });

  it("leaves the healthy path a single statement", async () => {
    // recordedOnEntry means the entry took the provider id at this run's own generation, so
    // there is no register row to attribute and readiness reaches that transcript through
    // public.entries rather than through a uid. Reading an owner and taking the account lock
    // on every successful transcription would buy nothing.
    h.setResponder(settled(DEST));

    await settleVendorSubmission(ENTRY, ANON, UPLOAD, "t_live", true);

    expect(locks()).toHaveLength(0);
    expect(inserts()).toHaveLength(0);
    expect(texts().some((t) => t.includes(GUESS) || t.includes(UNDER_LOCK))).toBe(false);
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0]!.args).toContain(ANON);
  });
});
