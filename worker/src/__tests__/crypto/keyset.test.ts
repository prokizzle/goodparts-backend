import { describe, expect, it } from "vitest";
import { CryptoInputError, KeySetDestroyedError } from "../../crypto/errors.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { MAX_KEY_VERSION } from "../../crypto/validate.ts";
import { FIXED_DEK, USER_A, USER_B } from "./fakes.ts";

describe("KeySet", () => {
  it("derives three distinct 32-byte sub-keys", () => {
    const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
    const all = [keys.encKey, keys.bidxKey, keys.hashKey];
    for (const key of all) expect(key.length).toBe(32);
    expect(new Set(all.map((k) => k.toString("hex"))).size).toBe(3);
    expect(keys.userId).toBe(USER_A);
    expect(keys.version).toBe(1);
    expect(keys.destroyed).toBe(false);
  });

  it("binds sub-keys to the user and the version", () => {
    const a1 = KeySet.fromDek(FIXED_DEK, USER_A, 1).encKey.toString("hex");
    const b1 = KeySet.fromDek(FIXED_DEK, USER_B, 1).encKey.toString("hex");
    const a2 = KeySet.fromDek(FIXED_DEK, USER_A, 2).encKey.toString("hex");
    expect(new Set([a1, b1, a2]).size).toBe(3);
  });

  it("accepts the full u16 version range", () => {
    expect(KeySet.fromDek(FIXED_DEK, USER_A, MAX_KEY_VERSION).version).toBe(0xffff);
  });

  it("refuses a DEK that is not 32 bytes", () => {
    expect(() => KeySet.fromDek(new Uint8Array(16), USER_A, 1)).toThrow(CryptoInputError);
    expect(() => KeySet.fromDek(new Uint8Array(33), USER_A, 1)).toThrow(CryptoInputError);
  });

  it("refuses user ids that are not lowercase uuids", () => {
    for (const bad of ["", "not-a-uuid", USER_A.toUpperCase(), `${USER_A} `, `${USER_A}|x`]) {
      expect(() => KeySet.fromDek(FIXED_DEK, bad, 1)).toThrow(CryptoInputError);
    }
  });

  it("refuses versions outside 1..65535", () => {
    for (const bad of [0, -1, 2.5, 0x10000]) {
      expect(() => KeySet.fromDek(FIXED_DEK, USER_A, bad)).toThrow(CryptoInputError);
    }
  });

  it("zeroes every sub-key on destroy and refuses further use", () => {
    const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
    const held = [keys.encKey, keys.bidxKey, keys.hashKey];
    keys.destroy();
    keys.destroy();
    expect(keys.destroyed).toBe(true);
    for (const buf of held) expect(buf.every((b) => b === 0)).toBe(true);
    expect(() => keys.encKey).toThrow(KeySetDestroyedError);
    expect(() => keys.bidxKey).toThrow(KeySetDestroyedError);
    expect(() => keys.hashKey).toThrow(KeySetDestroyedError);
  });

  it("does not modify the DEK it was given", () => {
    const dek = Uint8Array.from(FIXED_DEK);
    KeySet.fromDek(dek, USER_A, 1);
    expect(Buffer.from(dek).equals(Buffer.from(FIXED_DEK))).toBe(true);
  });
});

describe("clone (GOO-1120 review)", () => {
  it("copies the sub-keys, so destroying either leaves the other working", () => {
    const original = KeySet.fromDek(Buffer.alloc(32, 3), "11111111-1111-4111-8111-111111111111", 1);
    const copy = original.clone();
    expect(copy.encKey.equals(original.encKey)).toBe(true);
    expect(copy.version).toBe(1);
    original.destroy();
    expect(copy.destroyed).toBe(false);
    expect(copy.encKey.some((b) => b !== 0)).toBe(true);
    copy.destroy();
    expect(() => copy.bidxKey).toThrow();
  });

  it("refuses to clone a destroyed set", () => {
    const original = KeySet.fromDek(Buffer.alloc(32, 3), "11111111-1111-4111-8111-111111111111", 1);
    original.destroy();
    expect(() => original.clone()).toThrow();
  });
});
