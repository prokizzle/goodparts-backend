import { describe, expect, it } from "vitest";
import { decodeHalfvec, encodeHalfvec, halfRound } from "../halfvec.ts";
import { cosineDistance, decodeHalfvec as decodeHalfvecFromSearch, nearest } from "../vector-search.ts";

/**
 * In-memory vector search (decision 031 "Embeddings", GOO-1030). It replaces pgvector's `<=>`, so
 * these pin it to pgvector's own arithmetic: the binary send format, float16 rounding of the
 * query, and cosine distance with the same edge cases.
 */

describe("decodeHalfvec", () => {
  it("keeps the codec available from the original vector-search module", () => {
    expect(decodeHalfvecFromSearch).toBe(decodeHalfvec);
  });

  it("reads pgvector's send format: dim u16, unused u16, then big-endian binary16", () => {
    // [1, -2, 0.5]: 0x3c00, 0xc000, 0x3800.
    const bytes = Uint8Array.from([0x00, 0x03, 0x00, 0x00, 0x3c, 0x00, 0xc0, 0x00, 0x38, 0x00]);
    expect(Array.from(decodeHalfvec(bytes))).toEqual([1, -2, 0.5]);
  });

  it("decodes subnormals, zero signs and the largest finite half", () => {
    // 0x0001 is the smallest subnormal, 2^-24; 0x8000 is -0; 0x7bff is 65504.
    const bytes = Uint8Array.from([0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x80, 0x00, 0x7b, 0xff]);
    const [sub, negZero, max] = Array.from(decodeHalfvec(bytes));
    expect(sub).toBe(2 ** -24);
    expect(Object.is(negZero, -0)).toBe(true);
    expect(max).toBe(65504);
  });

  it("refuses a value whose length disagrees with its dimension", () => {
    expect(() => decodeHalfvec(Uint8Array.from([0x00, 0x02, 0x00, 0x00, 0x3c, 0x00]))).toThrow(/halfvec/);
    expect(() => decodeHalfvec(Uint8Array.from([0x00]))).toThrow(/halfvec/);
  });

  it("round-trips through encodeHalfvec", () => {
    const values = [0.1, -0.25, 0.333, 0, 1e-6];
    const decoded = decodeHalfvec(encodeHalfvec(values));
    expect(Array.from(decoded)).toEqual(values.map(halfRound));
  });
});

describe("halfRound", () => {
  it("rounds to the nearest binary16, ties to even, as pgvector's halfvec cast does", () => {
    expect(halfRound(1)).toBe(1);
    // 1 + 2^-11 is halfway between 1 and 1 + 2^-10: ties go to the even mantissa, 1.
    expect(halfRound(1 + 2 ** -11)).toBe(1);
    // 1 + 3 * 2^-11 is halfway between 1 + 2^-10 and 1 + 2^-9: ties go to the even one, 1 + 2^-9.
    expect(halfRound(1 + 3 * 2 ** -11)).toBe(1 + 2 ** -9);
    expect(halfRound(0.1)).toBeCloseTo(0.0999755859375, 12);
  });

  it("keeps NaN, infinities and overflow out of the finite range", () => {
    expect(Number.isNaN(halfRound(Number.NaN))).toBe(true);
    expect(halfRound(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(halfRound(70000)).toBe(Number.POSITIVE_INFINITY);
    expect(halfRound(-70000)).toBe(Number.NEGATIVE_INFINITY);
  });

  it("rounds into and below the subnormal range", () => {
    expect(halfRound(2 ** -24)).toBe(2 ** -24);
    expect(halfRound(2 ** -26)).toBe(0);
    expect(halfRound(3 * 2 ** -25)).toBe(2 ** -23);
  });
});

describe("cosineDistance", () => {
  it("is 0 for the same direction, 1 for orthogonal, 2 for opposite", () => {
    expect(cosineDistance([1, 0], Float32Array.from([2, 0]))).toBeCloseTo(0, 12);
    expect(cosineDistance([1, 0], Float32Array.from([0, 3]))).toBeCloseTo(1, 12);
    expect(cosineDistance([1, 0], Float32Array.from([-1, 0]))).toBeCloseTo(2, 12);
  });

  it("is NaN for a zero vector or a width mismatch, as pgvector refuses or returns NaN", () => {
    expect(Number.isNaN(cosineDistance([0, 0], Float32Array.from([1, 0])))).toBe(true);
    expect(Number.isNaN(cosineDistance([1, 0], Float32Array.from([1, 0, 0])))).toBe(true);
  });
});

describe("nearest", () => {
  const candidates = [
    { id: "far", vector: Float32Array.from([0, 1]) },
    { id: "near", vector: Float32Array.from([1, 0.1]) },
    { id: "nearest", vector: Float32Array.from([1, 0]) },
    { id: "zero", vector: Float32Array.from([0, 0]) },
    { id: "none", vector: null },
  ];

  it("orders by distance, closest first, and drops rows with no comparable vector", () => {
    const ranked = nearest([1, 0], candidates, { limit: 10 });
    expect(ranked.map((r) => r.item.id)).toEqual(["nearest", "near", "far"]);
    expect(ranked[0]!.distance).toBeCloseTo(0, 6);
  });

  it("keeps only rows within maxDistance when given", () => {
    const ranked = nearest([1, 0], candidates, { limit: 10, maxDistance: 0.5 });
    expect(ranked.map((r) => r.item.id)).toEqual(["nearest", "near"]);
  });

  it("returns at most limit rows", () => {
    expect(nearest([1, 0], candidates, { limit: 1 }).map((r) => r.item.id)).toEqual(["nearest"]);
    expect(nearest([1, 0], candidates, { limit: 0 })).toEqual([]);
  });

  it("rounds the query to binary16 first, as the halfvec cast did", () => {
    // 1 + 2^-11 rounds to 1, so this query is the same direction as [1, 1] exactly.
    const [only] = nearest([1 + 2 ** -11, 1], [{ vector: Float32Array.from([1, 1]) }], { limit: 1 });
    expect(only!.distance).toBe(0);
  });

  it("breaks distance ties by input order, so a result is stable", () => {
    const tied = [
      { id: "a", vector: Float32Array.from([0, 1]) },
      { id: "b", vector: Float32Array.from([0, 2]) },
    ];
    expect(nearest([1, 0], tied, { limit: 2 }).map((r) => r.item.id)).toEqual(["a", "b"]);
  });
});
