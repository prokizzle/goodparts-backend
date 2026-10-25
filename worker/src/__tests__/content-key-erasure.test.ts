import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLAIM_REKEY_MAX_SWEEPS,
  CLAIM_REKEY_BLOCKED_CODE,
  ClaimResealRefusedError,
  ClaimRekeyStalledError,
  isTransientKeyError,
  type KeyErasureDeps,
  rekeyClaim,
  shredContentKey,
} from "../content-key-erasure.ts";
import { AwsJsonError } from "../crypto/aws-json.ts";
import type { ClaimFoldResult } from "../sealing/claim-fold.ts";
import { SealingKeysUnavailableError } from "../sealing/opener.ts";
import type { ClaimResealResult } from "../sealing/claim-reseal.ts";
import { SEAL_CHUNK_ROWS, type UserSealResult } from "../sealing/sealer.ts";

const SOURCE = "a1035000-0000-4000-8000-000000000003";
const DESTINATION = "d1035000-0000-4000-8000-000000000002";
const CLAIM = { sourceId: SOURCE, destinationId: DESTINATION };

function sweep(overrides: Partial<UserSealResult> & { sealed?: number; failed?: string[] } = {}): UserSealResult {
  const { sealed = 0, failed = [], ...rest } = overrides;
  return {
    userId: DESTINATION,
    deleteBegun: false,
    busy: false,
    tables: sealed + failed.length > 0 ? [{ table: "entries", sealed, raced: 0, failed }] : [],
    ...rest,
  };
}

function resealed(overrides: Partial<ClaimResealResult> = {}): ClaimResealResult {
  return { resealed: 0, raced: 0, gone: 0, refused: [], deleteBegun: false, busy: false, complete: true, ...overrides };
}

function folded(overrides: Partial<ClaimFoldResult> = {}): ClaimFoldResult {
  return { complete: true, folded: { parts: 0, persons: 0, suggestions: 0 }, refused: [], deleteBegun: false, busy: false, ...overrides };
}

afterEach(() => vi.restoreAllMocks());

function deps(overrides: Partial<KeyErasureDeps> = {}): KeyErasureDeps & {
  shred: ReturnType<typeof vi.fn>;
  seal: ReturnType<typeof vi.fn>;
  claimRekey: ReturnType<typeof vi.fn>;
  rehash: ReturnType<typeof vi.fn>;
  reseal: ReturnType<typeof vi.fn>;
  snapshots: ReturnType<typeof vi.fn>;
  fold: ReturnType<typeof vi.fn>;
} {
  return {
    shred: vi.fn(async () => {}),
    seal: vi.fn(async () => sweep()),
    claimRekey: vi.fn(async () => "none"),
    rehash: vi.fn(async () => true),
    reseal: vi.fn(async () => resealed()),
    snapshots: vi.fn(async () => resealed()),
    fold: vi.fn(async () => folded()),
    ...overrides,
  } as never;
}

describe("shredContentKey", () => {
  it("tombstones the user's key", async () => {
    const d = deps();
    expect(await shredContentKey(SOURCE, d)).toBe("erased");
    expect(d.claimRekey).toHaveBeenCalledWith(SOURCE);
    expect(d.shred).toHaveBeenCalledWith(SOURCE);
  });

  it("waits while a claim still has to reseal what this user's key sealed", async () => {
    const d = deps({ claimRekey: vi.fn(async () => "open" as const) });
    expect(await shredContentKey(SOURCE, d)).toBe("skipped");
    expect(d.shred).not.toHaveBeenCalled();
  });

  it("keeps waiting while the claim's rekey is blocked past the attempts ceiling, and says so by code", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const d = deps({ claimRekey: vi.fn(async () => "blocked" as const) });
    expect(await shredContentKey(SOURCE, d)).toBe("skipped");
    expect(d.shred).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    const logged = error.mock.calls[0]?.join(" ") ?? "";
    expect(logged).toContain(CLAIM_REKEY_BLOCKED_CODE);
    expect(logged).not.toContain(SOURCE);
  });

  it("refuses a ref that is not a user id, without shredding anything", async () => {
    const d = deps();
    await expect(shredContentKey("not-a-uuid", d)).rejects.toThrow(/content_key ref/);
    expect(d.shred).not.toHaveBeenCalled();
  });

  it("lets a failed tombstone write throw, so the row is retried", async () => {
    const d = deps({ shred: vi.fn(async () => Promise.reject(new Error("ProvisionedThroughputExceeded"))) });
    await expect(shredContentKey(SOURCE, d)).rejects.toThrow();
  });
});

describe("rekeyClaim", () => {
  it("reseals the claim's merge snapshots after its rows and before the sweeps, under the pass's deadline (GOO-1132)", async () => {
    const order: string[] = [];
    const step = <T,>(name: string, result: T) =>
      vi.fn(async (): Promise<T> => {
        order.push(name);
        return result;
      });
    const d = deps({ reseal: step("reseal", resealed()), snapshots: step("snapshots", resealed({ resealed: 1 })), seal: step("seal", sweep()) });
    const deadline = Date.now() + 60_000;
    expect(await rekeyClaim(CLAIM, d, deadline)).toBe("erased");
    expect(d.snapshots).toHaveBeenCalledWith(SOURCE, DESTINATION, deadline);
    expect(order).toEqual(["reseal", "snapshots", "seal"]);
  });

  it("folds a claim the worker owes a fold before resealing anything, under the pass's deadline (GOO-1132)", async () => {
    const order: string[] = [];
    const step = <T,>(name: string, result: T) =>
      vi.fn(async (): Promise<T> => {
        order.push(name);
        return result;
      });
    const d = deps({
      fold: step("fold", folded({ folded: { parts: 1, persons: 1, suggestions: 0 } })),
      reseal: step("reseal", resealed()),
      snapshots: step("snapshots", resealed()),
    });
    const deadline = Date.now() + 60_000;
    expect(await rekeyClaim(CLAIM, d, deadline)).toBe("erased");
    expect(d.fold).toHaveBeenCalledWith(SOURCE, DESTINATION, deadline);
    expect(order).toEqual(["fold", "reseal", "snapshots"]);
  });

  it("stays outstanding while the fold is unfinished, and is charged when its values do not open", async () => {
    const waiting = deps({ fold: vi.fn(async () => folded({ complete: false, busy: true })) });
    expect(await rekeyClaim(CLAIM, waiting)).toBe("skipped");
    expect(waiting.reseal).not.toHaveBeenCalled();
    const refusing = deps({ fold: vi.fn(async () => folded({ complete: false, refused: [{ table: "parts", column: "fold" }] })) });
    await expect(rekeyClaim(CLAIM, refusing)).rejects.toThrow("parts.fold");
    expect(refusing.reseal).not.toHaveBeenCalled();
  });

  it("does not read the snapshots while claimed rows are still unresealed: they could still be captured", async () => {
    const d = deps({ reseal: vi.fn(async () => resealed({ complete: false })) });
    expect(await rekeyClaim(CLAIM, d)).toBe("skipped");
    expect(d.snapshots).not.toHaveBeenCalled();
  });

  it("stays outstanding when the snapshots are not finished, and is charged when one does not open", async () => {
    const unfinished = deps({ snapshots: vi.fn(async () => resealed({ busy: true, complete: false })) });
    expect(await rekeyClaim(CLAIM, unfinished)).toBe("skipped");
    expect(unfinished.seal).not.toHaveBeenCalled();
    const refusing = deps({ snapshots: vi.fn(async () => resealed({ refused: [{ table: "parts", column: "name" }] })) });
    await expect(rekeyClaim(CLAIM, refusing)).rejects.toThrow("parts.name");
    expect(refusing.rehash).not.toHaveBeenCalled();
  });

  it("reseals the rows the claim moved with sealed values first, under the pass's deadline (GOO-1154)", async () => {
    const order: string[] = [];
    const d = deps({
      reseal: vi.fn(async () => {
        order.push("reseal");
        return resealed({ resealed: 3 });
      }),
      seal: vi.fn(async () => {
        order.push("seal");
        return sweep();
      }),
    });
    const deadline = Date.now() + 60_000;
    expect(await rekeyClaim(CLAIM, d, deadline)).toBe("erased");
    expect(d.reseal).toHaveBeenCalledWith(SOURCE, DESTINATION, deadline);
    expect(order).toEqual(["reseal", "seal"]);
  });

  it.each([
    ["an entry delete has begun", { deleteBegun: true, complete: false }],
    ["the destination's own write held a lock", { busy: true, complete: false }],
    ["rows raced or the pass ran out", { complete: false }],
  ])("stays outstanding, uncharged, when the reseal is not finished: %s", async (_, partial) => {
    const d = deps({ reseal: vi.fn(async () => resealed(partial)) });
    expect(await rekeyClaim(CLAIM, d)).toBe("skipped");
    expect(d.seal).not.toHaveBeenCalled();
    expect(d.rehash).not.toHaveBeenCalled();
  });

  it("is charged, and never finishes, while a sealed value does not open: the source's key stays", async () => {
    const d = deps({ reseal: vi.fn(async () => resealed({ refused: [{ table: "parts", column: "description" }] })) });
    await expect(rekeyClaim(CLAIM, d)).rejects.toBeInstanceOf(ClaimResealRefusedError);
    await expect(rekeyClaim(CLAIM, d)).rejects.toThrow("parts.description");
    expect(d.rehash).not.toHaveBeenCalled();
    expect(isTransientKeyError(new ClaimResealRefusedError([{ table: "parts", column: "description" }]))).toBe(false);
    // A key that could not load for a reason that may pass pauses the rekey uncharged (GOO-1132).
    expect(isTransientKeyError(new SealingKeysUnavailableError("ThrottlingException"))).toBe(true);
  });

  it("is done when the destination has nothing pending", async () => {
    const d = deps();
    expect(await rekeyClaim(CLAIM, d)).toBe("erased");
    expect(d.seal).toHaveBeenCalledTimes(1);
    expect(d.seal).toHaveBeenCalledWith(DESTINATION, Number.POSITIVE_INFINITY);
  });

  it("sweeps until nothing is pending", async () => {
    const seal = vi
      .fn()
      .mockResolvedValueOnce(sweep({ sealed: 200 }))
      .mockResolvedValueOnce(sweep({ sealed: 40 }))
      .mockResolvedValueOnce(sweep());
    const d = deps({ seal });
    expect(await rekeyClaim(CLAIM, d)).toBe("erased");
    expect(seal).toHaveBeenCalledTimes(3);
  });

  it("stops after its sweep budget while still making progress, and is retried next pass", async () => {
    const d = deps({ seal: vi.fn(async () => sweep({ sealed: 200 })) });
    expect(await rekeyClaim(CLAIM, d)).toBe("skipped");
    expect(d.seal).toHaveBeenCalledTimes(CLAIM_REKEY_MAX_SWEEPS);
  });

  it.each([
    ["an entry delete has begun", { deleteBegun: true }],
    ["the destination's own write held a lock", { busy: true }],
  ])("waits when %s", async (_label, result) => {
    const d = deps({ seal: vi.fn(async () => sweep(result)) });
    expect(await rekeyClaim(CLAIM, d)).toBe("skipped");
  });

  it("completes, uncharged, when the only rows left are ones the sealer refuses on every sweep", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const seal = vi
      .fn()
      .mockResolvedValueOnce(sweep({ sealed: 12, failed: ["verify_failed"] }))
      .mockResolvedValueOnce(sweep({ failed: ["verify_failed"] }));
    const d = deps({ seal });
    expect(await rekeyClaim(CLAIM, d)).toBe("erased");
    expect(seal).toHaveBeenCalledTimes(2);
    const logged = warn.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain("verify_failed");
    expect(logged).not.toContain(DESTINATION);
  });

  it("throws when a table's refusals fill a whole chunk, since rows behind them were never read", async () => {
    const failed = Array.from({ length: SEAL_CHUNK_ROWS }, () => "23514");
    const d = deps({ seal: vi.fn(async () => sweep({ failed })) });
    await expect(rekeyClaim(CLAIM, d)).rejects.toBeInstanceOf(ClaimRekeyStalledError);
  });

  it("throws when a sweep reads nothing at all while rows stay pending", async () => {
    const d = deps({
      seal: vi.fn(async () => ({ ...sweep(), tables: [{ table: "entries", sealed: 0, raced: 0, failed: [] }] })),
    });
    await expect(rekeyClaim(CLAIM, d)).rejects.toBeInstanceOf(ClaimRekeyStalledError);
  });

  it("stops before a sweep once the pass deadline has passed, uncharged, leaving the rekey outstanding", async () => {
    const d = deps();
    expect(await rekeyClaim(CLAIM, d, Date.now() - 1)).toBe("skipped");
    expect(d.seal).not.toHaveBeenCalled();
  });

  it("hands the deadline to each sweep, and stops when a sweep runs out of time mid-way", async () => {
    const seal = vi
      .fn()
      .mockResolvedValueOnce(sweep({ sealed: 200 }))
      .mockResolvedValueOnce({ ...sweep({ sealed: 25 }), outOfTime: true });
    const d = deps({ seal });
    const deadline = Date.now() + 60_000;
    expect(await rekeyClaim(CLAIM, d, deadline)).toBe("skipped");
    expect(seal).toHaveBeenCalledTimes(2);
    expect(seal).toHaveBeenNthCalledWith(1, DESTINATION, deadline);
  });

  // GOO-1123 (folded into GOO-1132): the re-owned rows' embedding_1024_hash is HMAC(source
  // k_hash); the rekey rewrites it under the destination's key once the rows are sealed.
  it("rehashes the claimed embeddings once the rekey is done, from the source to the destination", async () => {
    const d = deps({ seal: vi.fn().mockResolvedValueOnce(sweep({ sealed: 30 })).mockResolvedValueOnce(sweep()) });
    expect(await rekeyClaim(CLAIM, d)).toBe("erased");
    expect(d.rehash).toHaveBeenCalledTimes(1);
    expect(d.rehash).toHaveBeenCalledWith(SOURCE, DESTINATION, Number.POSITIVE_INFINITY);
    expect(d.seal.mock.invocationCallOrder.at(-1)!).toBeLessThan(d.rehash.mock.invocationCallOrder[0]!);
  });

  it("rehashes when only refused rows are left, too", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = deps({ seal: vi.fn(async () => sweep({ failed: ["verify_failed"] })) });
    expect(await rekeyClaim(CLAIM, d)).toBe("erased");
    expect(d.rehash).toHaveBeenCalledTimes(1);
  });

  it("does not rehash a rekey that is not done yet", async () => {
    const d = deps({ seal: vi.fn(async () => sweep({ busy: true })) });
    expect(await rekeyClaim(CLAIM, d)).toBe("skipped");
    expect(d.rehash).not.toHaveBeenCalled();
  });

  it("hands the pass's deadline to the rehash, and stays outstanding when it runs out of time", async () => {
    const deadline = Date.now() + 60_000;
    const d = deps({ rehash: vi.fn(async () => false) });
    expect(await rekeyClaim(CLAIM, d, deadline)).toBe("skipped");
    expect(d.rehash).toHaveBeenCalledWith(SOURCE, DESTINATION, deadline);
  });

  it("does not start the rehash once the last sweep has used up the pass", async () => {
    const deadline = Date.now() + 60_000;
    const seal = vi.fn(async () => {
      vi.spyOn(Date, "now").mockReturnValue(deadline);
      return sweep();
    });
    const d = deps({ seal });
    expect(await rekeyClaim(CLAIM, d, deadline)).toBe("skipped");
    expect(d.rehash).not.toHaveBeenCalled();
  });

  it("refuses a source that is not a user id", async () => {
    const d = deps();
    await expect(rekeyClaim({ sourceId: "nope", destinationId: DESTINATION }, d)).rejects.toThrow(/claim_rekey ref/);
    expect(d.seal).not.toHaveBeenCalled();
  });

  it("refuses a destination that is not a user id", async () => {
    const d = deps();
    await expect(rekeyClaim({ sourceId: SOURCE, destinationId: "nope" }, d)).rejects.toThrow(/claim_rekey user/);
    expect(d.seal).not.toHaveBeenCalled();
  });

  it.each([
    [new AwsJsonError("kms", "Decrypt", 400, "ThrottlingException"), true],
    [new AwsJsonError("dynamodb", "UpdateItem", 400, "ProvisionedThroughputExceededException"), true],
    [new AwsJsonError("kms", "Decrypt", 500, "KMSInternalException"), true],
    [new AwsJsonError("dynamodb", "GetItem", 503, null), true],
    [new AwsJsonError("kms", "Decrypt", 429, null), true],
    [Object.assign(new Error("aborted"), { name: "TimeoutError" }), true],
    [Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }), true],
    [Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }), true],
    [Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }), true],
    [new AwsJsonError("kms", "Decrypt", 400, "AccessDeniedException"), false],
    [new AwsJsonError("dynamodb", "UpdateItem", 400, "ValidationException"), false],
    [new ClaimRekeyStalledError(), false],
    [new Error("content_key ref is not a user id"), false],
  ])("isTransientKeyError(%o) is %s", (err, transient) => {
    expect(isTransientKeyError(err)).toBe(transient);
  });

  it("names no user or value in its stall error", () => {
    expect(new ClaimRekeyStalledError().message).not.toMatch(/[0-9a-f]{8}-/);
  });
});
