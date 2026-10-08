import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * failTranscription locking the account it GUESSED rather than the one it writes for.
 *
 * The owner was read before `lock_account_for_write` and then trusted. `claim_anonymous_data`
 * re-owns `entries` and `pipeline_jobs` in one transaction, so a claim committing in that gap
 * left this transaction holding the ANONYMOUS account's advisory lock while it failed a
 * destination-owned entry and filed a `deletion_register` row against the destination.
 *
 * The destination's confirming pass holds a different key, so the lock serialised nothing:
 * it could take its readiness snapshot, find no outstanding vendor copy, and stamp
 * `effective_at` in the window before this transaction's register row landed — a withdrawal
 * reported as enforced over a transcript nobody had asked AssemblyAI to erase. That is the
 * precise outcome the lock was added for, and the pre-lock read was the hole in it.
 *
 * The fix re-reads the owner UNDER the lock and re-targets on a disagreement. These pin the
 * re-read, the re-target, and which account the writes finally land under.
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
  (tag as unknown as { end: unknown }).end = async () => {};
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

vi.mock("postgres", () => ({ default: () => h.sql }));

import { failTranscription } from "../db.ts";

const ANON = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const DEST = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const ENTRY = "11111111-1111-1111-1111-111111111111";

/**
 * Both owner reads are the same statement. What distinguishes them is position: the one
 * that decides runs after `lock_account_for_write`. Matching on a text difference instead
 * would make production SQL carry a shape whose only purpose is to be recognised here.
 */
const OWNER_READ = "select user_id from public.entries where id";

/** Index of the nth owner read in the recorded sequence, or -1. */
function ownerReadIndex(n: number): number {
  const hits: number[] = [];
  texts().forEach((t, i) => {
    if (t.includes(OWNER_READ)) hits.push(i);
  });
  return hits[n] ?? -1;
}

function texts(): string[] {
  return h.recorded.map((q) => q.text);
}

function locks(): { text: string; args: unknown[] }[] {
  return h.recorded.filter((q) => q.text.includes("lock_account_for_write"));
}

beforeEach(() => {
  h.reset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("failTranscription re-reads the owner under the lock", () => {
  it("re-reads after locking rather than trusting the pre-lock owner", async () => {
    h.setResponder((text) => {
      if (text.includes(OWNER_READ)) return [{ user_id: ANON }];
      if (text.includes("update public.entries")) return [{ id: ENTRY, user_id: ANON }];
      return [];
    });

    expect(await failTranscription(ENTRY, "t_9", "transcription_failed", "job gave up")).toBe(true);

    const lock = texts().findIndex((t) => t.includes("lock_account_for_write"));
    const confirm = ownerReadIndex(1);
    const write = texts().findIndex((t) => t.includes("update public.entries"));

    // Without this read the lock is taken on a guess and never checked against reality.
    expect(confirm).toBeGreaterThanOrEqual(0);
    expect(lock).toBeLessThan(confirm);
    expect(confirm).toBeLessThan(write);
  });

  it("re-targets onto the account the claim moved the entry to", async () => {
    // Round one reads the anonymous owner, and the claim commits while the lock is being
    // waited on — so the read under the lock disagrees. Round two reads the destination,
    // which cannot move again: claim_anonymous_data requires an anonymous source and
    // deletes it, so an entry is re-owned at most once.
    let guesses = 0;
    h.setResponder((text) => {
      if (text.includes(OWNER_READ)) {
        guesses += 1;
        return [{ user_id: guesses === 1 ? ANON : DEST }];
      }
      if (text.includes(OWNER_READ)) return [{ user_id: DEST }];
      if (text.includes("update public.entries")) return [{ id: ENTRY, user_id: DEST }];
      return [];
    });

    expect(await failTranscription(ENTRY, "t_9", "transcription_failed", "job gave up")).toBe(true);

    // Two transactions: the first locked the wrong account and rolled back without writing.
    expect(locks()).toHaveLength(2);
    expect(locks()[0]!.args).toContain(ANON);
    expect(locks()[1]!.args).toContain(DEST);

    // Nothing was written under the anonymous lock. Previously the single transaction held
    // that lock and wrote the destination's rows through it.
    const firstCommit = texts().indexOf("COMMIT");
    const write = texts().findIndex((t) => t.includes("update public.entries"));
    expect(write).toBeGreaterThan(firstCommit);
  });

  it("registers the deletion under the lock that actually covers it", async () => {
    let guesses = 0;
    h.setResponder((text) => {
      if (text.includes(OWNER_READ)) {
        guesses += 1;
        return [{ user_id: guesses === 1 ? ANON : DEST }];
      }
      if (text.includes(OWNER_READ)) return [{ user_id: DEST }];
      if (text.includes("update public.entries")) return [{ id: ENTRY, user_id: DEST }];
      return [];
    });

    await failTranscription(ENTRY, "t_9", "transcription_failed", "job gave up");

    const register = h.recorded.find((q) => q.text.includes("insert into public.deletion_register"))!;
    // The register row names the destination, and now so does the lock held while it is
    // written — which is what makes confirmEnforcedCollectionWithdrawals wait for it.
    expect(register.args).toContain(DEST);
    const lastLock = locks().at(-1)!;
    expect(lastLock.args).toContain(DEST);
    expect(lastLock.args).not.toContain(ANON);
  });

  it("still writes nothing for an entry that no longer exists", async () => {
    h.setResponder(() => []);

    expect(await failTranscription(ENTRY, "t_9", "transcription_failed", "job gave up")).toBe(false);

    expect(texts().some((t) => t.includes("update public.entries"))).toBe(false);
  });

  it("refuses rather than writing under an owner that will not settle", async () => {
    // Not a state a claim can produce — it can only move an entry once. Pinned because the
    // failure mode of assuming that wrongly is a deletion_register row filed under an
    // account that does not own the transcript, which nothing downstream would ever notice.
    let guesses = 0;
    h.setResponder((text) => {
      if (text.includes(OWNER_READ)) {
        guesses += 1;
        return [{ user_id: guesses % 2 === 1 ? ANON : DEST }];
      }
      if (text.includes(OWNER_READ)) return [{ user_id: guesses % 2 === 1 ? DEST : ANON }];
      if (text.includes("update public.entries")) return [{ id: ENTRY, user_id: DEST }];
      return [];
    });

    await expect(failTranscription(ENTRY, "t_9", "transcription_failed", "job gave up")).rejects.toThrow(
      /re-owned/,
    );
    expect(texts().some((t) => t.includes("update public.entries"))).toBe(false);
  });
});
