import { describe, expect, it, vi } from "vitest";
import { KeyNotFoundError, KeyShreddedError } from "../../crypto/errors.ts";
import type { NameKeys } from "../../sealing/name-keys.ts";
import { VaultHttpError } from "../../vault/errors.ts";
import { refused } from "../../vault/refusals.ts";
import { KeysUnavailableError, readSealed, requireKeys, type SealOutcome, sealedWrite } from "../../vault/sealed-call.ts";

/**
 * goodparts-b7f (decision 031 step 15, P4): a vault write is sealed or refused. There is no
 * plaintext twin to fall back to: M1 revokes the twins' EXECUTE, and a plaintext write would
 * put content back beside the ciphertext. GOO-1169's rule stands: a shredded account is 410.
 */

const UID = "00000000-0000-4000-8000-0000000000a1";
const CALLER = { sub: UID, token: "token" };

function keysWith(failure: unknown, version: number | null = null): NameKeys & { released: () => boolean } {
  let released = false;
  const keys = {
    userId: UID,
    version,
    failure,
    bidxs: () => [],
    bidx: () => null,
    sealText: () => null,
    openerDeps: { enabled: false },
    at: (v: number) => (v === version ? ({ version } as never) : null),
    forOwner: () => keys,
    release: () => {
      released = true;
    },
    released: () => released,
  } as NameKeys & { released: () => boolean };
  return keys;
}

function run(keys: NameKeys, sealed = vi.fn(async () => "sealed")) {
  const log = vi.fn();
  const report = vi.fn();
  const deps = { loadKeys: async () => keys, log, report };
  return { result: sealedWrite(deps, "event", CALLER, sealed), sealed, log, report };
}

const failure = async (p: Promise<unknown>) => {
  const err = await p.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(VaultHttpError);
  return [(err as VaultHttpError).status, (err as VaultHttpError).code];
};

describe("sealedWrite", () => {
  it("refuses a shredded account with 410 gone and calls nothing", async () => {
    const keys = keysWith(new KeyShreddedError());
    const { result, sealed } = run(keys);
    expect(await failure(result)).toEqual([410, "gone"]);
    expect(sealed).not.toHaveBeenCalled();
    expect(keys.released()).toBe(true);
  });

  it("refuses with 503 when the keys cannot be had, logged and reported by code, never plaintext", async () => {
    const { result, sealed, log, report } = run(keysWith(new KeyNotFoundError(null)));
    expect(await failure(result)).toEqual([503, "upstream_unavailable"]);
    expect(sealed).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("event", { uid: UID, code: "keys_unavailable" });
    expect(report).toHaveBeenCalledWith("keys_unavailable");
  });

  it("refuses with 503 while sealing is off: the vault never writes plaintext", async () => {
    const { result, sealed } = run(keysWith(undefined));
    expect(await failure(result)).toEqual([503, "upstream_unavailable"]);
    expect(sealed).not.toHaveBeenCalled();
  });

  it("seals when the keys loaded, with nothing logged", async () => {
    const keys = keysWith(undefined, 1);
    const { result, log, report } = run(keys);
    await expect(result).resolves.toBe("sealed");
    expect(log).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    expect(keys.released()).toBe(true);
  });

  it("tries a stale refusal once more, then passes the second on, logged and reported", async () => {
    const sealed = vi.fn(async () => {
      throw refused("stale_key_version");
    });
    const { result, log, report } = run(keysWith(undefined, 1), sealed);
    expect(await failure(result)).toEqual([409, "stale_key_version"]);
    expect(sealed).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith("event", { uid: UID, code: "stale_key_version" });
    expect(report).toHaveBeenCalledWith("stale_key_version");
  });

  it("passes a bug-signal refusal on at once, reported", async () => {
    const sealed = vi.fn(async () => {
      throw refused("sealed_form_incomplete");
    });
    const { result, report } = run(keysWith(undefined, 1), sealed);
    expect((await failure(result))[1]).toBe("sealed_form_incomplete");
    expect(sealed).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith("sealed_form_incomplete");
  });

  it("passes any other refusal on unchanged, with nothing reported", async () => {
    const sealed = vi.fn(async () => {
      throw refused("part_not_found");
    });
    const { result, report } = run(keysWith(undefined, 1), sealed);
    expect(await failure(result)).toEqual([404, "part_not_found"]);
    expect(sealed).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });
});

describe("requireKeys", () => {
  it("gives the keys at the first row version named, else the current one", () => {
    const keys = keysWith(undefined, 2);
    expect(requireKeys(keys, null, undefined).version).toBe(2);
    expect(requireKeys(keys, 2).version).toBe(2);
  });

  it("refuses 503 when the row's version is not held: no plaintext stands in for it", async () => {
    const keys = keysWith(undefined, 2);
    expect(await failure(Promise.reject(tryCatch(() => requireKeys(keys, 1))))).toEqual([503, "upstream_unavailable"]);
  });
});

function tryCatch(fn: () => unknown): unknown {
  try {
    return fn();
  } catch (err) {
    return err;
  }
}

describe("readSealed (goodparts-b7f)", () => {
  const complete = (rows: string[]) => rows.includes("needed");
  const sealed = (over: Partial<SealOutcome> = {}): SealOutcome => ({
    busy: false,
    deleteBegun: false,
    tables: [{ raced: 0, failed: [] }],
    ...over,
  });

  it("returns the first read when it is complete, without sealing", async () => {
    const seal = vi.fn(async () => sealed());
    const read = vi.fn(async () => ["needed"]);
    await expect(readSealed(seal, "u", read, complete)).resolves.toEqual(["needed"]);
    expect(seal).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("returns the first read when there is no sealer", async () => {
    const read = vi.fn(async () => [] as string[]);
    await expect(readSealed(undefined, "u", read, complete)).resolves.toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("seals the caller's rows once and reads again when a row is missing", async () => {
    const seal = vi.fn(async () => sealed());
    const read = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(["needed"]);
    await expect(readSealed(seal, "u", read, complete)).resolves.toEqual(["needed"]);
    expect(seal).toHaveBeenCalledWith("u");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("leaves a row still missing after a full seal to the caller", async () => {
    const read = vi.fn(async () => [] as string[]);
    await expect(readSealed(async () => sealed(), "u", read, complete)).resolves.toEqual([]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("is 503 keys_unavailable when the seal fails, keeping the cause", async () => {
    const cause = new Error("kms refused");
    const err = await readSealed(async () => Promise.reject(cause), "u", async () => [] as string[], complete).catch((e) => e);
    expect(err).toBeInstanceOf(KeysUnavailableError);
    expect(err).toMatchObject({ status: 503, code: "upstream_unavailable", cause });
  });

  it("is 410 gone when the account was crypto-shredded", async () => {
    const err = await readSealed(async () => Promise.reject(new KeyShreddedError()), "u", async () => [] as string[], complete).catch((e) => e);
    expect(err).toMatchObject({ status: 410, code: "gone" });
  });

  it("is a plain 503 when the caller's own write held the lock, so nothing was sealed", async () => {
    const read = vi.fn(async () => [] as string[]);
    const err = await readSealed(async () => sealed({ busy: true }), "u", read, complete).catch((e) => e);
    expect(err).toBeInstanceOf(VaultHttpError);
    expect(err).not.toBeInstanceOf(KeysUnavailableError);
    expect(err).toMatchObject({ status: 503, code: "upstream_unavailable" });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["ran out of time", { outOfTime: true }],
    ["raced a write", { tables: [{ raced: 1, failed: [] }] }],
    ["failed a row", { tables: [{ raced: 0, failed: ["parts:1"] }] }],
    ["found the account being deleted", { deleteBegun: true }],
  ] as const)("is 503, not a missing row, when the seal %s and the row is still missing", async (_, over) => {
    const read = vi.fn(async () => [] as string[]);
    const err = await readSealed(async () => sealed(over as Partial<SealOutcome>), "u", read, complete).catch((e) => e);
    expect(err).toBeInstanceOf(VaultHttpError);
    expect(err).not.toBeInstanceOf(KeysUnavailableError);
    expect(err).toMatchObject({ status: 503, code: "upstream_unavailable" });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("returns the second read when it is complete, even after a seal that stopped short", async () => {
    const read = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(["needed"]);
    await expect(readSealed(async () => sealed({ outOfTime: true }), "u", read, complete)).resolves.toEqual(["needed"]);
  });
});
