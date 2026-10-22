import { describe, expect, it, vi } from "vitest";
import { KeyNotFoundError, KeyShreddedError } from "../../crypto/errors.ts";
import type { NameKeys } from "../../sealing/name-keys.ts";
import { VaultHttpError } from "../../vault/errors.ts";
import { sealedOrPlain } from "../../vault/sealed-call.ts";

/**
 * GOO-1169: a write whose keys failed because the account was crypto-shredded is refused with
 * 410 `gone`, never sent to the plaintext twin. Any other key failure still falls back, as before.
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
    at: () => null,
    forOwner: () => keys,
    release: () => {
      released = true;
    },
    released: () => released,
  } as NameKeys & { released: () => boolean };
  return keys;
}

function run(keys: NameKeys) {
  const plain = vi.fn(async () => "plain");
  const sealed = vi.fn(async () => "sealed");
  const deps = { loadKeys: async () => keys, log: vi.fn(), report: vi.fn() };
  return { result: sealedOrPlain(deps, "event", CALLER, sealed, plain), plain, sealed };
}

describe("sealedOrPlain on a shredded account", () => {
  it("refuses 410 gone and never calls the plaintext twin", async () => {
    const keys = keysWith(new KeyShreddedError());
    const { result, plain, sealed } = run(keys);
    const err = await result.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VaultHttpError);
    expect([(err as VaultHttpError).status, (err as VaultHttpError).code]).toEqual([410, "gone"]);
    expect(plain).not.toHaveBeenCalled();
    expect(sealed).not.toHaveBeenCalled();
    expect(keys.released()).toBe(true);
  });

  it("still falls back to the plaintext twin for keys that are only unavailable", async () => {
    const { result, plain } = run(keysWith(new KeyNotFoundError(null)));
    await expect(result).resolves.toBe("plain");
    expect(plain).toHaveBeenCalledOnce();
  });

  it("still writes plaintext while sealing is off", async () => {
    const { result, plain } = run(keysWith(undefined));
    await expect(result).resolves.toBe("plain");
    expect(plain).toHaveBeenCalledOnce();
  });

  it("seals when the keys loaded", async () => {
    const { result, plain } = run(keysWith(undefined, 1));
    await expect(result).resolves.toBe("sealed");
    expect(plain).not.toHaveBeenCalled();
  });
});
