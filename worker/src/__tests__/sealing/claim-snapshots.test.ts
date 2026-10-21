import { describe, expect, it } from "vitest";
import { open, sealVerified } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import type { KeySet } from "../../crypto/keyset.ts";
import { resealSnapshot } from "../../sealing/claim-snapshots.ts";
import { SEALED_TABLES } from "../../sealing/columns.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";

/**
 * GOO-1132 (review of #1133): one snapshot rebuilt. The nested values may sit under any claim
 * source still outstanding for the destination, not only the one whose rekey is running; a value
 * that is not a sealed field at all is refused, never read as absent.
 */
describe("resealSnapshot", () => {
  const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const [col1, col2] = Object.keys(SEALED_TABLES.parts.columns) as [string, string];
  const hex = (b: Uint8Array) => `\\x${Buffer.from(b).toString("hex")}`;

  async function keysOf(): Promise<{ a: KeySet; b: KeySet; d: KeySet; at: (k: KeySet) => Map<number, KeySet> }> {
    const keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    const a = await keyring.currentKeys(A);
    const b = await keyring.currentKeys(B);
    const d = await keyring.currentKeys(D);
    return { a, b, d, at: (k) => new Map([[k.version, k]]) };
  }

  it("opens a value under a second outstanding source and reseals it under the destination", async () => {
    const { a, b, d, at } = await keysOf();
    const snapshot = { primary: { id: "p1", [`${col1}_enc`]: hex(sealVerified(b, { table: "parts", column: col1 }, Buffer.from("under B"))) } };

    const rebuilt = resealSnapshot(snapshot, [at(a), at(b)], at(d), d);

    expect("snapshot" in rebuilt && rebuilt.snapshot).not.toBeNull();
    const out = ("snapshot" in rebuilt ? rebuilt.snapshot : null) as Record<string, Record<string, string>> | null;
    const sealed = Buffer.from(out!.primary[`${col1}_enc`]!.slice(2), "hex");
    expect(open(d, { table: "parts", column: col1 }, sealed).toString()).toBe("under B");
  });

  it("refuses a value under a source the pass was not given", async () => {
    const { a, b, d, at } = await keysOf();
    const snapshot = { primary: { id: "p1", [`${col1}_enc`]: hex(sealVerified(b, { table: "parts", column: col1 }, Buffer.from("under B"))) } };

    expect(resealSnapshot(snapshot, [at(a)], at(d), d)).toEqual({ refused: [{ table: "parts", column: col1 }] });
  });

  it("refuses a malformed field beside a value under the source's key, by table and column", async () => {
    const { a, d, at } = await keysOf();
    const snapshot = {
      primary: {
        id: "p1",
        [`${col1}_enc`]: hex(sealVerified(a, { table: "parts", column: col1 }, Buffer.from("under A"))),
        [`${col2}_enc`]: "not a sealed field",
      },
    };

    expect(resealSnapshot(snapshot, [at(a)], at(d), d)).toEqual({ refused: [{ table: "parts", column: col2 }] });
  });

  it("reads an absent or null field as absent", async () => {
    const { a, d, at } = await keysOf();
    const snapshot = {
      primary: { id: "p1", [`${col1}_enc`]: hex(sealVerified(a, { table: "parts", column: col1 }, Buffer.from("under A"))), [`${col2}_enc`]: null },
    };

    const rebuilt = resealSnapshot(snapshot, [at(a)], at(d), d);

    expect("snapshot" in rebuilt).toBe(true);
    const out = ("snapshot" in rebuilt ? rebuilt.snapshot : null) as Record<string, Record<string, unknown>> | null;
    expect(out!.primary[`${col2}_enc`]).toBeNull();
  });
});
