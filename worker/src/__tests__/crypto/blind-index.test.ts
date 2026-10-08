import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BLIND_INDEX_BYTES, blindIndex, contentHash, nameBlindIndex } from "../../crypto/blind-index.ts";
import { CryptoInputError, KeySetDestroyedError } from "../../crypto/errors.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { FIXED_DEK, USER_A, USER_B } from "./fakes.ts";

const keysA = KeySet.fromDek(FIXED_DEK, USER_A, 1);

describe("blindIndex", () => {
  it("is HMAC-SHA256(k_bidx, goodparts|bidx|<domain>|<value>) truncated to 16 bytes", () => {
    const expected = createHmac("sha256", keysA.bidxKey)
      .update("goodparts|bidx|parts.name|the_critic")
      .digest()
      .subarray(0, 16);
    const index = blindIndex(keysA, "parts.name", "the_critic");
    expect(index.length).toBe(BLIND_INDEX_BYTES);
    expect(index.equals(expected)).toBe(true);
  });

  it("is deterministic for one user, version and domain", () => {
    expect(blindIndex(keysA, "parts.name", "x").equals(blindIndex(keysA, "parts.name", "x"))).toBe(true);
  });

  it("differs across users, versions, domains and values", () => {
    const seen = new Set(
      [
        blindIndex(keysA, "parts.name", "x"),
        blindIndex(KeySet.fromDek(FIXED_DEK, USER_B, 1), "parts.name", "x"),
        blindIndex(KeySet.fromDek(FIXED_DEK, USER_A, 2), "parts.name", "x"),
        blindIndex(keysA, "persons.name", "x"),
        blindIndex(keysA, "parts.name", "y"),
      ].map((b) => b.toString("hex")),
    );
    expect(seen.size).toBe(5);
  });

  it("refuses a domain that is not <table>.<column>", () => {
    for (const bad of ["parts", "parts.name.x", "Parts.name", "parts.", ".name", "parts|x.name"]) {
      expect(() => blindIndex(keysA, bad, "x")).toThrow(CryptoInputError);
    }
  });

  it("refuses a destroyed key set", () => {
    const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
    keys.destroy();
    expect(() => blindIndex(keys, "parts.name", "x")).toThrow(KeySetDestroyedError);
  });
});

describe("nameBlindIndex", () => {
  it("indexes the SQL canonical form, so spellings that canonicalise together match", () => {
    const a = nameBlindIndex(keysA, "parts.name", "The Critic (PROTECTOR)");
    const b = nameBlindIndex(keysA, "parts.name", "  the critic ");
    expect(a).not.toBeNull();
    expect(a?.equals(b as Buffer)).toBe(true);
    expect(a?.equals(blindIndex(keysA, "parts.name", "the_critic"))).toBe(true);
  });

  it("returns null for names that canonicalise to empty", () => {
    expect(nameBlindIndex(keysA, "parts.name", "")).toBeNull();
    expect(nameBlindIndex(keysA, "parts.name", null)).toBeNull();
    expect(nameBlindIndex(keysA, "parts.name", undefined)).toBeNull();
    expect(nameBlindIndex(keysA, "parts.name", "(SELF)")).toBeNull();
    expect(nameBlindIndex(keysA, "parts.name", "Ωμέγα")).toBeNull();
  });
});

describe("contentHash", () => {
  it("is HMAC-SHA256(k_hash, text) as lowercase hex", () => {
    const expected = createHmac("sha256", keysA.hashKey).update("some text").digest("hex");
    expect(contentHash(keysA, "some text")).toBe(expected);
    expect(contentHash(keysA, "some text")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is per user, unlike the plain SHA-256 it replaces", () => {
    expect(contentHash(keysA, "t")).not.toBe(contentHash(KeySet.fromDek(FIXED_DEK, USER_B, 1), "t"));
  });
});
