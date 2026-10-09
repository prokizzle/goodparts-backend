import { describe, expect, it, vi } from "vitest";
import {
  assertContentEpoch,
  ContentEpochMovedError,
  DeleteBegunError,
  EPOCH_ABORT_BASE_DELAY_SECONDS,
  EPOCH_ABORT_MAX_DELAY_SECONDS,
  epochAbortDelaySeconds,
  entryStillOwned,
  isContentEpochMoved,
  readContentEpoch,
  stageWriteFence,
  startContentEpoch,
} from "../stages/entry-alive-fence.ts";

/** A tagged-template double that records each statement and answers the entry read with `rows`. */
function txDouble(rows: unknown) {
  const statements: string[] = [];
  const tx = vi.fn(async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    statements.push(text);
    return text.includes("from public.entries") ? rows : [];
  });
  return { tx, statements };
}

describe("entryStillOwned (GOO-835)", () => {
  it("takes the account lock before it reads the entry", async () => {
    const { tx, statements } = txDouble([{ "?column?": 1 }]);
    await entryStillOwned(tx, "entry", "owner");
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain("lock_account_for_write");
    expect(statements[1]).toContain("from public.entries");
    // Anchored on the owner too: an entry a claim re-owned is not this run's to write for.
    expect(statements[1]).toMatch(/where id = \?::uuid and user_id = \?::uuid/);
  });

  it("is true while the entry exists under the user", async () => {
    expect(await entryStillOwned(txDouble([{ "?column?": 1 }]).tx, "entry", "owner")).toBe(true);
  });

  it("is false once the entry is gone", async () => {
    expect(await entryStillOwned(txDouble([]).tx, "entry", "owner")).toBe(false);
  });

  it("is false when the read answers nothing usable", async () => {
    expect(await entryStillOwned(txDouble(undefined).tx, "entry", "owner")).toBe(false);
  });
});

/**
 * A double answering the profile read with `epoch` (or no row when undefined), the entry read with
 * `entryRows`, and every other statement with nothing.
 */
function epochDouble(epoch: number | undefined, entryRows: unknown = [{ "?column?": 1 }]) {
  const statements: string[] = [];
  const tx = vi.fn(async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    statements.push(text);
    if (text.includes("from public.profiles")) return epoch === undefined ? [] : [{ content_epoch: String(epoch) }];
    if (text.includes("from public.entries")) return entryRows;
    return [];
  });
  return { tx, statements };
}

describe("the content epoch fence (GOO-1040)", () => {
  it("reads a missing profile, and an unusable answer, as epoch 0", async () => {
    expect(await readContentEpoch(epochDouble(undefined).tx, "u")).toBe(0);
    expect(await readContentEpoch(vi.fn(async () => undefined), "u")).toBe(0);
    expect(await readContentEpoch(epochDouble(7).tx, "u")).toBe(7);
  });

  it("starts a run with the epoch it read, for the account it read it for", async () => {
    expect(await startContentEpoch(epochDouble(4).tx, "acct")).toEqual({ userId: "acct", value: 4 });
  });

  it("passes while the epoch holds, and when the caller never read one", async () => {
    await expect(assertContentEpoch(epochDouble(3).tx, { userId: "u", value: 3 })).resolves.toBeUndefined();
    const { tx, statements } = epochDouble(9);
    await expect(assertContentEpoch(tx, undefined)).resolves.toBeUndefined();
    expect(statements).toHaveLength(0);
  });

  it("throws ContentEpochMovedError, naming both values, once a delete moved it", async () => {
    const err = await assertContentEpoch(epochDouble(5).tx, { userId: "u", value: 4 }).catch((e: unknown) => e);
    expect(isContentEpochMoved(err)).toBe(true);
    expect(err).toBeInstanceOf(ContentEpochMovedError);
    expect((err as ContentEpochMovedError).readEpoch).toBe(4);
    expect((err as ContentEpochMovedError).currentEpoch).toBe(5);
    // Content-free: it can reach pipeline_jobs.error, which an operator reads.
    expect((err as Error).message).toBe("content epoch moved from 4 to 5");
  });

  it("entryStillOwned re-reads the epoch after the lock and before the entry, and writes nothing once it moved", async () => {
    const { tx, statements } = epochDouble(2);
    await expect(entryStillOwned(tx, "entry", "owner", { userId: "owner", value: 1 })).rejects.toBeInstanceOf(
      ContentEpochMovedError,
    );
    expect(statements[0]).toContain("lock_account_for_write");
    expect(statements[1]).toContain("from public.profiles");
    expect(statements).toHaveLength(2);
  });

  it("entryStillOwned with a held epoch still answers on the entry", async () => {
    expect(await entryStillOwned(epochDouble(1).tx, "e", "o", { userId: "o", value: 1 })).toBe(true);
    expect(await entryStillOwned(epochDouble(1, []).tx, "e", "o", { userId: "o", value: 1 })).toBe(false);
  });

  it("an account-scoped fence takes the lock, then the epoch, and never reads an entry", async () => {
    const { tx, statements } = epochDouble(6);
    expect(await stageWriteFence(tx, { entryId: "", userId: "u", contentEpoch: { userId: "u", value: 6 }, accountScoped: true })).toBe(true);
    expect(statements[0]).toContain("lock_account_for_write");
    expect(statements[1]).toContain("from public.profiles");
    // No entry row is read: the only entries clause is the account-wide begun-delete check.
    expect(statements.some((s) => /from public\.entries where id/.test(s))).toBe(false);
    await expect(
      stageWriteFence(epochDouble(7).tx, { entryId: "", userId: "u", contentEpoch: { userId: "u", value: 6 }, accountScoped: true }),
    ).rejects.toBeInstanceOf(ContentEpochMovedError);
  });

  it("an account-scoped fence without an epoch refuses rather than writing unfenced", async () => {
    await expect(stageWriteFence(epochDouble(0).tx, { entryId: "", userId: "u", accountScoped: true })).rejects.toThrow(
      /needs the epoch/,
    );
  });

  /** As epochDouble, with the fence's begun-delete answer on the profile read. */
  function begunDouble(epoch: number, deleteBegun: boolean) {
    const statements: string[] = [];
    const tx = vi.fn(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      statements.push(text);
      if (text.includes("from public.profiles")) return [{ content_epoch: String(epoch), delete_begun: deleteBegun }];
      if (text.includes("from public.entries")) return [{ "?column?": 1 }];
      return [];
    });
    return { tx, statements };
  }

  it("refuses a write under any begun delete on the account, though the epoch held (option b)", async () => {
    // begin_entry_delete moves no epoch: a run that passed the gate before the begin is caught here.
    const { tx, statements } = begunDouble(3, true);
    const err = await assertContentEpoch(tx, { userId: "u", value: 3 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeleteBegunError);
    // A moved epoch to every runner that already re-sends or re-enqueues on one: never a write.
    expect(isContentEpochMoved(err)).toBe(true);
    expect((err as Error).message).toBe("a delete was begun on the account during the run");
    // One read, under the lock the caller holds: the epoch and the stamp together.
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/deleting_at is not null/);
  });

  it("a begun delete wins over a moved epoch, so the entry pipeline never re-runs a stage under it", async () => {
    const err = await assertContentEpoch(begunDouble(9, true).tx, { userId: "u", value: 3 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeleteBegunError);
  });

  it("passes with no begun delete, and a fence with no epoch reads neither", async () => {
    await expect(assertContentEpoch(begunDouble(3, false).tx, { userId: "u", value: 3 })).resolves.toBeUndefined();
    const { tx, statements } = begunDouble(3, true);
    await expect(assertContentEpoch(tx, undefined)).resolves.toBeUndefined();
    expect(statements).toHaveLength(0);
  });

  it("entryStillOwned and the account-scoped fence both refuse under a begun delete", async () => {
    await expect(entryStillOwned(begunDouble(1, true).tx, "e", "o", { userId: "o", value: 1 })).rejects.toBeInstanceOf(
      DeleteBegunError,
    );
    await expect(
      stageWriteFence(begunDouble(6, true).tx, { entryId: "", userId: "u", contentEpoch: { userId: "u", value: 6 }, accountScoped: true }),
    ).rejects.toBeInstanceOf(DeleteBegunError);
  });

  it("backs a re-send off by doubling from the base, capped, and treats a junk count as none", () => {
    expect(epochAbortDelaySeconds(0)).toBe(EPOCH_ABORT_BASE_DELAY_SECONDS);
    expect(epochAbortDelaySeconds(1)).toBe(EPOCH_ABORT_BASE_DELAY_SECONDS * 2);
    expect(epochAbortDelaySeconds(2)).toBe(EPOCH_ABORT_BASE_DELAY_SECONDS * 4);
    expect(epochAbortDelaySeconds(10_000)).toBe(EPOCH_ABORT_MAX_DELAY_SECONDS);
    expect(epochAbortDelaySeconds(-1)).toBe(EPOCH_ABORT_BASE_DELAY_SECONDS);
    expect(epochAbortDelaySeconds(Number.NaN)).toBe(EPOCH_ABORT_BASE_DELAY_SECONDS);
    // Short enough that a delete burst does not hold an entry's own derivations for long.
    expect(EPOCH_ABORT_MAX_DELAY_SECONDS).toBeLessThanOrEqual(600);
  });
});
