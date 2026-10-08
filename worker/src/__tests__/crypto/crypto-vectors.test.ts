import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { blindIndex, contentHash } from "../../crypto/blind-index.ts";
import { buildAad, open } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { FIXED_DEK, USER_A } from "./fakes.ts";

/**
 * Frozen vectors. Every sealed value and blind index in the database depends on these
 * bytes; if one of these tests fails, the change breaks existing data, not just a test.
 */

/** RFC 5869 HKDF-SHA256 for one 32-byte block, written out independently of node's hkdf. */
function rfc5869(ikm: Uint8Array, info: string): string {
  const prk = createHmac("sha256", Buffer.alloc(32)).update(ikm).digest();
  return createHmac("sha256", prk).update(Buffer.concat([Buffer.from(info, "utf8"), Buffer.from([1])])).digest("hex");
}

const ENC = "5bb4f1336fc8f7b1ab05d6003398600719c09d7a7e89225ae2a002a8cf389da2";
const BIDX = "6617f945c54ec08ddae0ce25012c2658908f0c57ac726119996754b3615536a5";
const HASH = "aacbf1b139c8cdbf629421e95d64626f9cc21a44a3b7654214a69bc8d8b33cf9";

describe("frozen crypto vectors", () => {
  const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);

  it("derives sub-keys with HKDF-SHA256, empty salt, info goodparts|<label>|<user>|v<n>", () => {
    expect(keys.encKey.toString("hex")).toBe(ENC);
    expect(keys.bidxKey.toString("hex")).toBe(BIDX);
    expect(keys.hashKey.toString("hex")).toBe(HASH);
    expect(rfc5869(FIXED_DEK, `goodparts|k_enc|${USER_A}|v1`)).toBe(ENC);
    expect(rfc5869(FIXED_DEK, `goodparts|k_bidx|${USER_A}|v1`)).toBe(BIDX);
    expect(rfc5869(FIXED_DEK, `goodparts|k_hash|${USER_A}|v1`)).toBe(HASH);
  });

  it("spells the AAD exactly as decision 031 does", () => {
    expect(buildAad({ table: "entries", column: "transcript" }, USER_A, 1).toString("utf8")).toBe(
      `goodparts|entries.transcript|${USER_A}|v1`,
    );
  });

  it("opens a field sealed with nonce 0102..0c: 0x01 | 0x0001 | nonce | ct | tag", () => {
    const field = Buffer.from(
      "0100010102030405060708090a0b0cff647c445a602ad1d1ab0e55d7c1df41370a31e007dc4be56634d6719fbbfeb98fafb0eb",
      "hex",
    );
    expect(field.subarray(0, 3).toString("hex")).toBe("010001");
    expect(field.subarray(3, 15).toString("hex")).toBe("0102030405060708090a0b0c");
    expect(field.length).toBe(15 + "synthetic transcript".length + 16);
    expect(open(keys, { table: "entries", column: "transcript" }, field).toString("utf8")).toBe(
      "synthetic transcript",
    );
  });

  it("pins a blind index and a content hash", () => {
    expect(blindIndex(keys, "parts.name", "the_critic").toString("hex")).toBe("c561a01287b73956f16dd4c38bb27c5e");
    expect(contentHash(keys, "synthetic transcript")).toBe(
      "57cf9ee5eb4c4cfafb562a98e8d7c14aaef1d5dc9458bb363651d398771c7e03",
    );
  });
});
