import { describe, expect, it } from "vitest";
import { KeyShreddedError } from "../../crypto/errors.ts";
import { openText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { sealCarries } from "../../sealing/claim-fold.ts";
import type { PartCarry } from "../../sealing/claim-fold-maps.ts";
import { SealingKeysUnavailableError } from "../../sealing/opener.ts";
import { FIXED_DEK } from "../crypto/fakes.ts";

/**
 * The claim fold's carry seal (GOO-1132, review of #1196): each target is sealed under its own key
 * version, and a key set that a later load evicts is never used after it.
 */

const DESTINATION = "d1132000-0000-4000-8000-000000000001";
const T1 = "7a113200-0000-4000-8000-000000000001";
const T2 = "7a113200-0000-4000-8000-000000000002";

const carry = (targetId: string, description: string): PartCarry => ({
  targetId,
  aliases: ["Synthetic Alias"],
  description: { value: description, sealedOnly: false },
  triggers: { value: ["deadlines"], sealedOnly: false },
  beliefs: { value: [], sealedOnly: false },
});

/** A keyring whose cache holds one key set: each load evicts, and zeroes, the one before it. */
function oneEntryKeyring() {
  let held: KeySet | null = null;
  const load = (version: number) => {
    held?.destroy();
    held = KeySet.fromDek(FIXED_DEK.map((b) => b ^ version), DESTINATION, version);
    return held;
  };
  return {
    currentKeys: async () => load(2),
    keysFor: async (_userId: string, version: number) => load(version),
  };
}

const hexBytes = (h: unknown) => Buffer.from(String(h), "hex");

describe("sealCarries", () => {
  it("seals two targets of different key versions through a one-entry key cache", async () => {
    const versions = new Map<string, number | null>([[T1, 1], [T2, 2]]);

    const sealed = await sealCarries(oneEntryKeyring(), DESTINATION, [carry(T1, "first"), carry(T2, "second")], versions);

    expect(sealed.map((c) => [c.target_id, c.key_version])).toEqual([[T1, 1], [T2, 2]]);
    const v1 = KeySet.fromDek(FIXED_DEK.map((b) => b ^ 1), DESTINATION, 1);
    const v2 = KeySet.fromDek(FIXED_DEK.map((b) => b ^ 2), DESTINATION, 2);
    expect(openText(v1, { table: "parts", column: "description" }, hexBytes(sealed[0]!.description_enc))).toBe("first");
    expect(openText(v2, { table: "parts", column: "description" }, hexBytes(sealed[1]!.description_enc))).toBe("second");
  });

  it("seals a target never sealed under the destination's current keys", async () => {
    const sealed = await sealCarries(oneEntryKeyring(), DESTINATION, [carry(T1, "fresh")], new Map([[T1, null]]));
    expect(sealed[0]!.key_version).toBe(2);
  });

  it("turns a key that may load next pass into SealingKeysUnavailableError", async () => {
    const keyring = {
      currentKeys: async () => {
        throw new TypeError("fetch failed");
      },
      keysFor: async () => {
        throw new TypeError("fetch failed");
      },
    };
    await expect(sealCarries(keyring, DESTINATION, [carry(T1, "x")], new Map([[T1, 1]]))).rejects.toBeInstanceOf(
      SealingKeysUnavailableError,
    );
  });

  it("lets a key that is gone for good through as itself", async () => {
    const keyring = {
      currentKeys: async () => {
        throw new KeyShreddedError();
      },
      keysFor: async () => {
        throw new KeyShreddedError();
      },
    };
    await expect(sealCarries(keyring, DESTINATION, [carry(T1, "x")], new Map([[T1, null]]))).rejects.toBeInstanceOf(
      KeyShreddedError,
    );
  });
});
