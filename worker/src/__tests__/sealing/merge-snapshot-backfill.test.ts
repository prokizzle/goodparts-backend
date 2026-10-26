import { describe, expect, it } from "vitest";
import { blindIndex, nameBlindIndex } from "../../crypto/blind-index.ts";
import { KeyShreddedError } from "../../crypto/errors.ts";
import { open, sealVerified } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import type { KeySet } from "../../crypto/keyset.ts";
import {
  backfillMergeSnapshots,
  type MergeSnapshotUserResult,
  needsSeal,
  plaintextKeys,
  REFUSED,
  sealSnapshot,
  stripSnapshot,
} from "../../sealing/merge-snapshot-backfill.ts";
import { resealSnapshot } from "../../sealing/claim-snapshots.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";

/**
 * GOO-1036 blocker c: a merge snapshot taken in plaintext gets the nested sealed form a merge
 * writes today (`seal`), and only then loses its plaintext (`strip`), each value checked against
 * the plaintext it replaces. Synthetic names only.
 */

const USER = "0a103600-0000-4000-8000-0000000000a1";
const hex = (b: Uint8Array) => `\\x${Buffer.from(b).toString("hex")}`;
const bytes = (h: string) => Buffer.from(h.slice(2), "hex");
const utf8 = (s: string) => Buffer.from(s, "utf8");
const json = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8");

type Row = Record<string, unknown>;
type Snap = Record<string, Row | Row[]>;

async function keys(): Promise<{ current: KeySet; at: Map<number, KeySet | null> }> {
  const keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
  const current = await keyring.currentKeys(USER);
  return { current, at: new Map([[current.version, current]]) };
}

/** An old-shape snapshot: plaintext only, as a merge before dual-write took it. */
function oldShape(): { snapshot: Snap; plain: Map<string, Buffer> } {
  const snapshot: Snap = {
    primary: { id: "p1", name: "Synthetic Keeper", canonical_name: "synthetic_keeper", description: "a kept description", name_aliases: [] },
    secondary: { id: "p2", name: "Synthetic Second", canonical_name: "synthetic_second", name_aliases: ["The Second"] },
    entry_parts: [{ id: "ep1", part_id: "p2", name: "Synthetic Second", quote: "a synthetic quote", sentiment: -0.5 }],
    relationships: [{ id: "r1", source_part_id: "p1", target_part_id: "p2", evidence: "synthetic evidence" }],
    visits: ["v1"] as unknown as Row,
  };
  const plain = new Map<string, Buffer>([
    ["primary//name", utf8("Synthetic Keeper")],
    ["primary//description", utf8("a kept description")],
    ["primary//name_aliases", json([])],
    ["secondary//name", utf8("Synthetic Second")],
    ["secondary//name_aliases", json(["The Second"])],
    ["entry_parts/0/name", utf8("Synthetic Second")],
    ["entry_parts/0/quote", utf8("a synthetic quote")],
    ["entry_parts/0/sentiment", json(-0.5)],
    ["relationships/0/evidence", utf8("synthetic evidence")],
  ]);
  return { snapshot, plain };
}

const sealedOf = (result: ReturnType<typeof sealSnapshot>) => {
  if (!("snapshot" in result) || result.snapshot === null) throw new Error("expected a rewritten snapshot");
  return result.snapshot as Snap;
};

describe("plaintextKeys", () => {
  it("names each sealed column's plaintext twin, and canonical_name where a name index hangs off it", () => {
    expect(plaintextKeys("parts")).toEqual(expect.arrayContaining(["name", "description", "name_aliases", "canonical_name"]));
    expect(plaintextKeys("entry_parts")).toEqual(["name", "quote", "sentiment"]);
    expect(plaintextKeys("part_relationships")).toEqual(["evidence"]);
  });
});

describe("needsSeal", () => {
  it("is true for plaintext with no sealed copy, or a name with no index, and false once both are there", () => {
    expect(needsSeal("part_relationships", { evidence: "x" })).toBe(true);
    expect(needsSeal("part_relationships", { evidence: "x", evidence_enc: "\\x00" })).toBe(false);
    expect(needsSeal("part_relationships", { evidence: null })).toBe(false);
    expect(needsSeal("parts", { canonical_name: "a", name_bidx: null })).toBe(true);
    expect(needsSeal("parts", { canonical_name: "", name_bidx: null })).toBe(false);
    expect(needsSeal("parts", { name_aliases: ["a"], name_aliases_enc: "\\x00" })).toBe(true);
    expect(needsSeal("parts", { name_aliases: ["a"], name_aliases_enc: "\\x00", alias_bidx: null })).toBe(false);
  });
});

describe("sealSnapshot", () => {
  it("seals every nested row under the current key, as a merge writes it today, and keeps the plaintext", async () => {
    const k = await keys();
    const { snapshot, plain } = oldShape();

    const out = sealedOf(sealSnapshot(snapshot, plain, k));

    const primary = out.primary as Row;
    const secondary = out.secondary as Row;
    const ep = (out.entry_parts as Row[])[0]!;
    const rel = (out.relationships as Row[])[0]!;
    expect(open(k.current, { table: "parts", column: "name" }, bytes(primary.name_enc as string)).toString()).toBe("Synthetic Keeper");
    expect(open(k.current, { table: "parts", column: "description" }, bytes(primary.description_enc as string)).toString()).toBe(
      "a kept description",
    );
    expect(primary.summary_enc).toBeNull();
    expect(primary.key_version).toBe(k.current.version);
    expect(bytes(secondary.name_bidx as string)).toEqual(blindIndex(k.current, "parts.name", "synthetic_second"));
    expect((secondary.alias_bidx as string[]).length).toBe(1);
    expect(open(k.current, { table: "entry_parts", column: "sentiment" }, bytes(ep.sentiment_enc as string)).toString()).toBe("-0.5");
    expect(open(k.current, { table: "part_relationships", column: "evidence" }, bytes(rel.evidence_enc as string)).toString()).toBe(
      "synthetic evidence",
    );
    expect(primary.name).toBe("Synthetic Keeper");
    expect(out.visits).toEqual(["v1"]);
    expect(snapshot.primary).not.toHaveProperty("name_enc");
  });

  it("leaves a snapshot that is already sealed alone", async () => {
    const k = await keys();
    const { snapshot, plain } = oldShape();
    const once = sealedOf(sealSnapshot(snapshot, plain, k));

    expect(sealSnapshot(once, plain, k)).toEqual({ snapshot: null });
  });

  it("reseals a sealed-only value beside plaintext that needs sealing, and refuses one it cannot open", async () => {
    const k = await keys();
    const sealedOnly = hex(sealVerified(k.current, { table: "parts", column: "description" }, utf8("sealed only")));
    const plain = new Map([["primary//name", utf8("Synthetic Keeper")]]);
    const snapshot: Snap = { primary: { id: "p1", name: "Synthetic Keeper", description: null, description_enc: sealedOnly } };

    const primary = sealedOf(sealSnapshot(snapshot, plain, k)).primary as Row;
    expect(open(k.current, { table: "parts", column: "description" }, bytes(primary.description_enc as string)).toString()).toBe(
      "sealed only",
    );
    expect(primary.description_enc).not.toBe(sealedOnly);

    const other = await new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() }).currentKeys(USER);
    const foreign = hex(sealVerified(other, { table: "parts", column: "description" }, utf8("someone else's")));
    const unopenable: Snap = { primary: { id: "p1", name: "Synthetic Keeper", description: null, description_enc: foreign } };
    expect(sealSnapshot(unopenable, plain, { current: k.current, at: new Map() })).toEqual({ refused: REFUSED.nestedUnopenable });
  });

  it("refuses plaintext Postgres did not render rather than sealing a guess", async () => {
    const k = await keys();
    expect(sealSnapshot({ relationships: [{ id: "r1", evidence: "x" }] }, new Map(), k)).toEqual({ refused: REFUSED.noBytes });
  });

  it("refuses a malformed nested sealed value on a row it must seal", async () => {
    const k = await keys();
    const bad: Snap = { primary: { id: "p1", name: "x", summary: null, summary_enc: "not sealed" } };
    expect(sealSnapshot(bad, new Map([["primary//name", utf8("x")]]), k)).toEqual({ refused: REFUSED.nestedUnopenable });
  });
});

describe("stripSnapshot", () => {
  it("removes every plaintext content key once the sealed copies open to it, and keeps ids and indexes", async () => {
    const k = await keys();
    const { snapshot, plain } = oldShape();
    const sealed = sealedOf(sealSnapshot(snapshot, plain, k));

    const out = sealedOf(stripSnapshot(sealed, plain, k));

    const primary = out.primary as Row;
    for (const key of plaintextKeys("parts")) expect(primary).not.toHaveProperty(key);
    expect(primary.id).toBe("p1");
    expect(primary.name_enc).toBeTruthy();
    expect(primary.name_bidx).toBeTruthy();
    expect((out.entry_parts as Row[])[0]).not.toHaveProperty("quote");
    expect((out.entry_parts as Row[])[0]!.part_id).toBe("p2");
    expect((out.relationships as Row[])[0]).not.toHaveProperty("evidence");
    expect(stripSnapshot(out, plain, k)).toEqual({ snapshot: null });
  });

  it("refuses a snapshot that is not sealed yet", async () => {
    const k = await keys();
    const { snapshot, plain } = oldShape();
    expect(stripSnapshot(snapshot, plain, k)).toEqual({ refused: REFUSED.notSealed });
  });

  it("refuses when a sealed copy opens to something other than the plaintext beside it", async () => {
    const k = await keys();
    const { snapshot, plain } = oldShape();
    const sealed = sealedOf(sealSnapshot(snapshot, plain, k));
    (sealed.relationships as Row[])[0]!.evidence = "changed since";
    const changed = new Map(plain).set("relationships/0/evidence", utf8("changed since"));

    expect(stripSnapshot(sealed, changed, k)).toEqual({ refused: REFUSED.notSealed });
  });
});

describe("the writes as nested changes (review of #1210)", () => {
  it("seal adds only sealed values, indexes and key_version per nested row, never a plaintext key", async () => {
    const k = await keys();
    const { snapshot, plain } = oldShape();
    const result = sealSnapshot(snapshot, plain, k);
    if (!("ops" in result)) throw new Error("expected ops");
    expect(result.ops.map((o) => o.path)).toEqual([["primary"], ["secondary"], ["entry_parts", "0"], ["relationships", "0"]]);
    for (const op of result.ops) {
      expect(op.remove).toEqual([]);
      for (const key of Object.keys(op.set)) {
        expect(key === "key_version" || key === "name_bidx" || key === "alias_bidx" || key.endsWith("_enc")).toBe(true);
      }
    }
    expect(result.jsonChecks).toEqual([]);
  });

  it("strip removes exactly the plaintext keys per nested row", async () => {
    const k = await keys();
    const { snapshot, plain } = oldShape();
    const result = stripSnapshot(sealedOf(sealSnapshot(snapshot, plain, k)), plain, k);
    if (!("ops" in result)) throw new Error("expected ops");
    expect(result.ops[0]!.path).toEqual(["primary"]);
    expect(result.ops[0]!.set).toEqual({});
    expect([...result.ops[0]!.remove].sort()).toEqual(["canonical_name", "description", "name", "name_aliases"]);
    expect(result.ops[2]).toEqual({ path: ["entry_parts", "0"], set: {}, remove: ["name", "quote", "sentiment"] });
  });

  it("strip defers a json value encoded another way to a jsonb comparison, instead of refusing it", async () => {
    const k = await keys();
    const { snapshot, plain } = oldShape();
    // The vault seals aliases compactly; Postgres renders jsonb with a space after each comma.
    const spaced = new Map(plain).set("secondary//name_aliases", utf8('["The Second", "Another"]'));
    (snapshot.secondary as Row).name_aliases = ["The Second", "Another"];
    const sealed = sealedOf(sealSnapshot(snapshot, new Map(plain).set("secondary//name_aliases", json(["The Second", "Another"])), k));

    const result = stripSnapshot(sealed, spaced, k);
    if (!("jsonChecks" in result)) throw new Error("expected json checks");
    expect(result.jsonChecks).toEqual([{ opened: '["The Second","Another"]', rendered: '["The Second", "Another"]' }]);
  });

  it("strip refuses a part whose stored canonical name the claim rekey could not reproduce from its name", async () => {
    const k = await keys();
    const { snapshot, plain } = oldShape();
    const sealed = sealedOf(sealSnapshot(snapshot, plain, k));
    (sealed.primary as Row).canonical_name = "a_corrected_canonical";
    expect(stripSnapshot(sealed, plain, k)).toEqual({ refused: REFUSED.canonicalMismatch });
  });
});

describe("a claim rekey of a stripped snapshot (review of #1210)", () => {
  it("derives the blind indexes from the opened name and aliases, so a restored part keeps them", async () => {
    const source = await keys();
    const { snapshot, plain } = oldShape();
    const stripped = sealedOf(stripSnapshot(sealedOf(sealSnapshot(snapshot, plain, source)), plain, source));
    const destinationRing = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    const destination = await destinationRing.currentKeys("0a103600-0000-4000-8000-0000000000b2");

    const out = resealSnapshot(stripped, [source.at], new Map([[destination.version, destination]]), destination);
    if (!("snapshot" in out) || out.snapshot === null) throw new Error("expected a resealed snapshot");
    const secondary = (out.snapshot as Snap).secondary as Row;

    expect(secondary.name_bidx).toBe(hex(blindIndex(destination, "parts.name", "synthetic_second")));
    expect(secondary.alias_bidx).toEqual([hex(nameBlindIndex(destination, "parts.name", "The Second")!)]);
    expect(secondary).not.toHaveProperty("canonical_name");
    expect(open(destination, { table: "parts", column: "name" }, bytes(secondary.name_enc as string)).toString("utf8")).toBe(
      "Synthetic Second",
    );
  });
});

describe("backfillMergeSnapshots", () => {
  const ok = (over: Partial<MergeSnapshotUserResult> = {}): MergeSnapshotUserResult => ({
    rewritten: 1,
    raced: 0,
    refused: {},
    busy: false,
    deleteBegun: false,
    claimPending: false,
    ...over,
  });

  it("sums a page, counts key failures by code, and returns the cursor only when the page was full", async () => {
    const result = await backfillMergeSnapshots(
      { mode: "seal", after: null, users: 3 },
      {
        pendingUsers: async () => ["u1", "u2", "u3"],
        run: async (userId) => {
          if (userId === "u2") throw new KeyShreddedError();
          return userId === "u3" ? ok({ refused: { [REFUSED.encMismatch]: 1 }, busy: true, claimPending: true }) : ok();
        },
      },
    );

    expect(result).toEqual({
      mode: "seal",
      users: 3,
      rewritten: 2,
      raced: 0,
      refused: { [REFUSED.encMismatch]: 1 },
      keyFailures: { KeyShreddedError: 1 },
      busy: 1,
      deleteBegun: 0,
      claimPending: 1,
      next: "u3",
    });
  });

  it("ends the walk on a short page, and lets any other failure through", async () => {
    const short = await backfillMergeSnapshots(
      { mode: "strip", after: "u0", users: 5 },
      { pendingUsers: async () => ["u1"], run: async () => ok({ deleteBegun: true, raced: 2 }) },
    );
    expect(short).toMatchObject({ mode: "strip", users: 1, raced: 2, deleteBegun: 1, next: null });

    await expect(
      backfillMergeSnapshots(
        { mode: "seal", after: null, users: 1 },
        {
          pendingUsers: async () => ["u1"],
          run: async () => {
            throw new Error("boom");
          },
        },
      ),
    ).rejects.toThrow("boom");
  });
});
