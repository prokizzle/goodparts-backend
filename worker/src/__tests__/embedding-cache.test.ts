import { describe, it, expect } from "vitest";
import {
  partEmbedText,
  personEmbedText,
  embedHash,
  parseVectorLiteral,
  lookupCached,
  planEmbeddings,
} from "../embedding-cache.ts";

const vec = (n: number, fill = 0.5) => Array.from({ length: n }, () => fill);
const literal = (v: number[]) => `[${v.join(",")}]`;

describe("embed text builders", () => {
  // These pin the exact strings the two stages sent BEFORE caching existed. If a builder
  // drifts, every stored hash silently misses and the cache degrades to the old
  // embed-everything behaviour without any test failing — so assert the format itself.
  it("part text is 'name. description', or bare name when there is no description", () => {
    expect(partEmbedText({ name: "The Critic", description: "harsh inner voice" }))
      .toBe("The Critic. harsh inner voice");
    expect(partEmbedText({ name: "The Critic", description: null })).toBe("The Critic");
    expect(partEmbedText({ name: "The Critic", description: "   " })).toBe("The Critic");
  });

  it("person text is 'name (relationship)', or bare name without one", () => {
    expect(personEmbedText({ name: "Sam", relationship: "brother" })).toBe("Sam (brother)");
    expect(personEmbedText({ name: "Sam", relationship: null })).toBe("Sam");
    expect(personEmbedText({ name: "Sam", relationship: "  " })).toBe("Sam");
  });
});

describe("embedHash", () => {
  it("is stable for the same text and differs for different text", () => {
    expect(embedHash("a")).toBe(embedHash("a"));
    expect(embedHash("a")).not.toBe(embedHash("b"));
  });

  it("changes when a description is edited but not when only frequency would change", () => {
    // The whole reason the cache key is the text and not updated_at: a mention bumps
    // frequency (and updated_at via trigger) without changing what we embed.
    const before = partEmbedText({ name: "The Critic", description: "harsh" });
    const after = partEmbedText({ name: "The Critic", description: "harsh and tired" });
    expect(embedHash(before)).not.toBe(embedHash(after));
    expect(embedHash(before)).toBe(embedHash(partEmbedText({ name: "The Critic", description: "harsh" })));
  });
});

describe("parseVectorLiteral", () => {
  it("round-trips a vector written in pgvector literal form", () => {
    const v = [0.1, -0.25, 1];
    expect(parseVectorLiteral(literal(v))).toEqual(v);
  });

  it("returns null rather than a partial vector for anything malformed", () => {
    // A half-parsed vector would silently distort every cosine it takes part in, which is
    // worse than re-embedding. Every one of these must degrade to a clean miss.
    expect(parseVectorLiteral(null)).toBeNull();
    expect(parseVectorLiteral("")).toBeNull();
    expect(parseVectorLiteral("0.1,0.2")).toBeNull();      // no brackets
    expect(parseVectorLiteral("[]")).toBeNull();           // empty
    expect(parseVectorLiteral("[0.1,oops,0.3]")).toBeNull();
    expect(parseVectorLiteral("[0.1,,0.3]")).toBeNull();
  });
});

describe("lookupCached", () => {
  const text = "The Critic. harsh";

  it("hits when the stored hash matches and the vector parses", () => {
    const v = vec(4);
    const r = lookupCached({ embedding: literal(v), embedding_hash: embedHash(text) }, text);
    expect(r.cached).toEqual(v);
    expect(r.hash).toBe(embedHash(text));
  });

  it("misses when the text changed since the vector was stored", () => {
    const r = lookupCached({ embedding: literal(vec(4)), embedding_hash: embedHash("old text") }, text);
    expect(r.cached).toBeNull();
  });

  it("misses on a corrupt vector even when the hash matches", () => {
    const r = lookupCached({ embedding: "[0.1,broken]", embedding_hash: embedHash(text) }, text);
    expect(r.cached).toBeNull();
  });

  it("misses on a never-embedded row", () => {
    expect(lookupCached({ embedding: null, embedding_hash: null }, text).cached).toBeNull();
  });
});

describe("planEmbeddings", () => {
  const rowFor = (name: string, cachedText?: string) => ({
    name,
    description: null as string | null,
    embedding: cachedText ? literal(vec(3)) : null,
    embedding_hash: cachedText ? embedHash(cachedText) : null,
  });
  const toText = (r: { name: string; description: string | null }) => partEmbedText(r);

  it("spends nothing when every row is already cached", () => {
    const items = ["a", "b", "c"].map((n) => rowFor(n, n));
    const plan = planEmbeddings(items, toText, 40);
    expect(plan.toEmbed).toHaveLength(0);
    expect(plan.skipped).toBe(0);
    expect(plan.cached.every((c) => c !== null)).toBe(true);
  });

  it("budgets MISSES, not batch size — a large warm directory keeps full quality", () => {
    // The behaviour this change exists for. Previously `parts.length > EMBED_CAP` meant a
    // 60-part user got NO embeddings at all, so the users with the most history got the
    // worst duplicate detection. Now 60 cached rows plus 2 new ones costs 2 calls.
    const items = [
      ...Array.from({ length: 60 }, (_, i) => rowFor(`cached${i}`, `cached${i}`)),
      rowFor("brand new"),
      rowFor("also new"),
    ];
    const plan = planEmbeddings(items, toText, 40);
    expect(plan.toEmbed.map((m) => m.item.name)).toEqual(["brand new", "also new"]);
    expect(plan.skipped).toBe(0);
    expect(plan.cached.filter((c) => c !== null)).toHaveLength(60);
  });

  it("degrades one row at a time when misses exceed the budget", () => {
    // Old behaviour dropped the entire batch to heuristic-only; now the overflow alone is
    // skipped and everything within budget still gets an embedding.
    const items = Array.from({ length: 50 }, (_, i) => rowFor(`new${i}`));
    const plan = planEmbeddings(items, toText, 40);
    expect(plan.toEmbed).toHaveLength(40);
    expect(plan.skipped).toBe(10);
  });

  it("carries each row's hash on the work item, aligned with its index", () => {
    const items = [rowFor("kept", "kept"), rowFor("fresh")];
    const plan = planEmbeddings(items, toText, 40);
    expect(plan.toEmbed).toHaveLength(1);
    const [work] = plan.toEmbed;
    expect(work?.index).toBe(1);
    expect(work?.hash).toBe(embedHash(partEmbedText({ name: "fresh", description: null })));
    expect(plan.hashes[1]).toBe(work?.hash);
  });
});
