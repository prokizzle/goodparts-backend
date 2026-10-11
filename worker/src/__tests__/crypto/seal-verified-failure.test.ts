import { describe, expect, it, vi } from "vitest";

/**
 * sealVerified's refusal, which a correct AES-GCM never triggers: a decipher that returns other
 * bytes than were sealed (a library or memory fault) stands in for the fault the check exists for.
 */
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const createDecipheriv = ((...args: Parameters<typeof actual.createDecipheriv>) => {
    const real = actual.createDecipheriv(...args) as import("node:crypto").DecipherGCM;
    return {
      setAAD: (aad: Buffer) => real.setAAD(aad),
      setAuthTag: (tag: Buffer) => real.setAuthTag(tag),
      update: (data: Buffer) => {
        const out = real.update(data);
        if (out.length > 0) out[0] = (out[0] as number) ^ 0x01;
        return out;
      },
      final: () => real.final(),
    };
  }) as unknown as typeof actual.createDecipheriv;
  return { ...actual, default: { ...actual, createDecipheriv }, createDecipheriv };
});

const { FieldSealVerifyError } = await import("../../crypto/errors.ts");
const { sealVerified } = await import("../../crypto/field.ts");
const { KeySet } = await import("../../crypto/keyset.ts");
const { FIXED_DEK, USER_A } = await import("./fakes.ts");
const { SEALED_TABLES } = await import("../../sealing/columns.ts");
const { sealPendingRows } = await import("../../sealing/seal-values.ts");

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const utf8 = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));

describe("sealVerified when the round trip fails", () => {
  it("throws FieldSealVerifyError instead of returning the field", () => {
    expect(() => sealVerified(keys, { table: "entries", column: "transcript" }, utf8("synthetic"))).toThrow(
      FieldSealVerifyError,
    );
  });
});

describe("sealPendingRows when the round trip fails", () => {
  it("marks each row verify_failed and seals none of it, without throwing", () => {
    const rows = [
      { pk: "00000000-0000-4000-8000-0000000000e1", xmin: "1", bytes: { title: utf8("one"), body: null, detail_body: null } },
      { pk: "00000000-0000-4000-8000-0000000000e2", xmin: "1", bytes: { title: null, body: utf8("two"), detail_body: null } },
    ];
    const out = sealPendingRows(keys, SEALED_TABLES.insights, rows);
    expect(out).toEqual([
      { row: rows[0], failure: "verify_failed" },
      { row: rows[1], failure: "verify_failed" },
    ]);
  });

  it("still seals a row with no plaintext at all: nothing to verify", () => {
    const row = { pk: "00000000-0000-4000-8000-0000000000e3", xmin: "1", bytes: { title: null, body: null, detail_body: null } };
    const [out] = sealPendingRows(keys, SEALED_TABLES.insights, [row]);
    expect(out).toMatchObject({ row, values: { sealed: { title_enc: null, body_enc: null, detail_body_enc: null } } });
  });
});
