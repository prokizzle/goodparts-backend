import { describe, expect, it } from "vitest";
import { FieldSealVerifyError } from "../../crypto/errors.ts";
import { open, seal, sealVerified, verifySealed } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { FIXED_DEK, USER_A, USER_B } from "./fakes.ts";

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const ctx = { table: "entries", column: "transcript" } as const;
const plain = new Uint8Array(Buffer.from("a synthetic take about lists", "utf8"));

describe("verifySealed", () => {
  it("is true for a field that opens to exactly the plaintext", () => {
    expect(verifySealed(keys, ctx, seal(keys, ctx, plain), plain)).toBe(true);
  });

  it("is false for other plaintext, a tampered byte, another column or another user", () => {
    const field = seal(keys, ctx, plain);
    expect(verifySealed(keys, ctx, field, new Uint8Array(Buffer.from("a synthetic take about list", "utf8")))).toBe(false);
    const tampered = Buffer.from(field);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] as number) ^ 0x01;
    expect(verifySealed(keys, ctx, tampered, plain)).toBe(false);
    expect(verifySealed(keys, { table: "entries", column: "summary" }, field, plain)).toBe(false);
    expect(verifySealed(KeySet.fromDek(FIXED_DEK, USER_B, 1), ctx, field, plain)).toBe(false);
  });

  it("is false for a field that is not one at all", () => {
    expect(verifySealed(keys, ctx, new Uint8Array([1, 2, 3]), plain)).toBe(false);
  });
});

describe("sealVerified", () => {
  it("returns a field that opens to the plaintext, with a fresh nonce each time", () => {
    const a = sealVerified(keys, ctx, plain);
    const b = sealVerified(keys, ctx, plain);
    expect(open(keys, ctx, a)).toEqual(Buffer.from(plain));
    expect(a.equals(b)).toBe(false);
  });

  it("seals the empty value", () => {
    expect(open(keys, ctx, sealVerified(keys, ctx, new Uint8Array()))).toEqual(Buffer.alloc(0));
  });

  it("names the column, never the value, when the round trip fails", () => {
    const err = new FieldSealVerifyError(ctx);
    expect(err.message).toBe("crypto: sealed value did not open to its plaintext (entries.transcript)");
    expect(err.name).toBe("FieldSealVerifyError");
  });
});
