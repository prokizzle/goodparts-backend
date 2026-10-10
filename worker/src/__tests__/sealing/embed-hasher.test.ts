import { describe, expect, it, vi } from "vitest";
import { contentHash } from "../../crypto/blind-index.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { embedHash, legacyHasher, planEmbeddings } from "../../embedding-cache.ts";
import { keyedHasher, keylessHasher, rewriteLegacyHashes } from "../../sealing/embed-hasher.ts";
import { embedHasherFor } from "../../sealing/hook.ts";
import { FIXED_DEK, USER_A, USER_B } from "../crypto/fakes.ts";

vi.mock("../../sentry.ts", () => ({ captureError: vi.fn() }));

const keysA = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const keysB = KeySet.fromDek(FIXED_DEK, USER_B, 1);
const VEC = "[0.1,0.2]";
const text = (item: { t: string }) => item.t;

describe("keyed embedding hashes", () => {
  it("hash with HMAC(k_hash), not the guessable sha256, and differ per user", () => {
    const h = keyedHasher(keysA).hash("Synthetic Planner");
    expect(h).toBe(contentHash(keysA, "Synthetic Planner"));
    expect(h).not.toBe(embedHash("Synthetic Planner"));
    expect(h).not.toBe(keyedHasher(keysB).hash("Synthetic Planner"));
  });

  it("accept a keyed or a legacy hash of the same text, nothing else", () => {
    const hasher = keyedHasher(keysA);
    expect(hasher.matches(contentHash(keysA, "a"), "a")).toBe(true);
    expect(hasher.matches(embedHash("a"), "a")).toBe(true);
    expect(hasher.matches(embedHash("b"), "a")).toBe(false);
    expect(hasher.matches(contentHash(keysB, "a"), "a")).toBe(false);
    expect(hasher.matches(null, "a")).toBe(false);
  });

  it("reuse a legacy-hashed vector and list it for a rehash; a keyed hit needs none", () => {
    const items = [
      { t: "legacy", embedding: VEC, embedding_hash: embedHash("legacy") },
      { t: "keyed", embedding: VEC, embedding_hash: contentHash(keysA, "keyed") },
      { t: "stale", embedding: VEC, embedding_hash: embedHash("something else") },
    ];
    const plan = planEmbeddings(items, text, 10, 2, keyedHasher(keysA));
    expect(plan.cached).toEqual([[0.1, 0.2], [0.1, 0.2], null]);
    expect(plan.rehash.map((r) => [r.index, r.hash])).toEqual([[0, contentHash(keysA, "legacy")]]);
    expect(plan.toEmbed.map((m) => [m.index, m.hash])).toEqual([[2, contentHash(keysA, "stale")]]);
  });

  it("keyless: reuse a keyed-hash vector it cannot verify, and rewrite nothing", () => {
    const items = [
      { t: "keyed", embedding: VEC, embedding_hash: contentHash(keysA, "keyed") },
      { t: "fresh", embedding: null, embedding_hash: null },
    ];
    const plan = planEmbeddings(items, text, 10, 2, keylessHasher);
    expect(plan.cached).toEqual([[0.1, 0.2], null]);
    expect(plan.rehash).toEqual([]);
  });

  it("keyless: embed no miss, so no plaintext sha256 is stored; misses stay heuristic-only", () => {
    const items = [
      { t: "fresh", embedding: null, embedding_hash: null },
      { t: "unusable", embedding: "[not a vector]", embedding_hash: contentHash(keysA, "unusable") },
      { t: "keyed", embedding: VEC, embedding_hash: contentHash(keysA, "keyed") },
    ];
    const plan = planEmbeddings(items, text, 10, 2, keylessHasher);
    expect(plan.toEmbed).toEqual([]);
    expect(plan.skipped).toBe(2);
    expect(plan.cached).toEqual([null, null, [0.1, 0.2]]);
  });

  it("legacy: reads keyed hashes as misses (switching sealing off re-embeds, within the budget)", () => {
    const items = [{ t: "keyed", embedding: VEC, embedding_hash: contentHash(keysA, "keyed") }];
    expect(planEmbeddings(items, text, 10, 2, legacyHasher).cached).toEqual([null]);
  });

  it("leave the legacy plan exactly as it was", () => {
    const items = [{ t: "legacy", embedding: VEC, embedding_hash: embedHash("legacy") }];
    const plan = planEmbeddings(items, text, 10, 2);
    expect(plan.cached).toEqual([[0.1, 0.2]]);
    expect(plan.rehash).toEqual([]);
    expect(plan.hashes).toEqual([embedHash("legacy")]);
  });
});

describe("embedHasherFor", () => {
  it("is the legacy hasher while sealing is off", async () => {
    const keys = vi.fn();
    await expect(embedHasherFor(USER_A, { enabled: false, keys })).resolves.toBe(legacyHasher);
    expect(keys).not.toHaveBeenCalled();
  });

  it("is keyed while sealing is on", async () => {
    const hasher = await embedHasherFor(USER_A, { enabled: true, keys: async () => keysA });
    expect(hasher.hash("x")).toBe(contentHash(keysA, "x"));
  });

  it("falls back to the keyless hasher when the keys cannot be had", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const hasher = await embedHasherFor(USER_A, {
      enabled: true,
      keys: async () => {
        throw new Error("kms down");
      },
    });
    expect(hasher).toBe(keylessHasher);
  });
});

describe("rewriteLegacyHashes", () => {
  it("matches the hash it read, so a concurrent re-embed is not overwritten", async () => {
    const bound: unknown[] = [];
    // A postgres.js stand-in: called with a string it is an identifier, as a tag it runs.
    const db = (first: unknown, ...values: unknown[]) => {
      if (typeof first === "string") return { identifier: first };
      bound.push(...values);
      return Promise.resolve([1]);
    };
    const n = await rewriteLegacyHashes(db, "parts", "embedding_1024_hash", USER_A, [
      { item: { id: "p1", embedding_hash: "old" }, hash: "new" },
    ]);
    expect(n).toBe(1);
    // USER_A too: a row re-owned mid-stage must not get a hash under the old owner's k_hash.
    expect(bound).toEqual(expect.arrayContaining(["new", "p1", USER_A, "old"]));
  });
});
