import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyNotFoundError } from "../../crypto/errors.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { preflightEchoKeys } from "../../sealing/key-preflight.ts";
import { resetOpenerReportsForTests, SealingKeysUnavailableError } from "../../sealing/opener.ts";
import { FIXED_DEK, USER_A } from "../crypto/fakes.ts";

/**
 * GOO-1139 review: an entry's echo checks open the parts and persons strictly. The keys they need
 * are loaded before the first paid stage, so an outage hands the entry off before any model call
 * rather than after the cleanup and analyze calls it would repeat.
 */

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  resetOpenerReportsForTests();
});
afterEach(() => warn.mockRestore());

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);

describe("preflightEchoKeys", () => {
  it("loads each key version the user's parts and persons are sealed under", async () => {
    const keysFor = vi.fn(async () => keys);
    const readVersions = vi.fn(async () => [1, 2]);
    await preflightEchoKeys(USER_A, { enabled: true, keysFor, readVersions });
    expect(readVersions).toHaveBeenCalledWith(USER_A, ["parts", "persons"]);
    expect(keysFor.mock.calls).toEqual([
      [USER_A, 1],
      [USER_A, 2],
    ]);
  });

  it("needs no key for a user with nothing sealed", async () => {
    const keysFor = vi.fn(async () => keys);
    await preflightEchoKeys(USER_A, { enabled: true, keysFor, readVersions: async () => [] });
    expect(keysFor).not.toHaveBeenCalled();
  });

  it("throws for a failure that may pass, by code only", async () => {
    const keysFor = async () => {
      throw new Error("connect ETIMEDOUT kms.example");
    };
    const thrown = await preflightEchoKeys(USER_A, { enabled: true, keysFor, readVersions: async () => [1] }).catch(
      (e: unknown) => e,
    );
    expect(thrown).toBeInstanceOf(SealingKeysUnavailableError);
    expect((thrown as Error).message).not.toMatch(/ETIMEDOUT|kms\.example/);
  });

  it("lets a key that is gone for good through: the echo check fails closed on it", async () => {
    const keysFor = async () => {
      throw new KeyNotFoundError(1);
    };
    await expect(preflightEchoKeys(USER_A, { enabled: true, keysFor, readVersions: async () => [1] })).resolves.toBeUndefined();
  });

  it("does nothing with sealing off", async () => {
    const readVersions = vi.fn(async () => [1]);
    await preflightEchoKeys(USER_A, { enabled: false, readVersions });
    expect(readVersions).not.toHaveBeenCalled();
  });
});
