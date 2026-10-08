import { describe, expect, it } from "vitest";
import {
  canonicalizeName,
  PG_NON_ASCII_LOWER,
  PG_WHITESPACE_CODE_POINTS,
  ROLE_SUFFIXES,
} from "../../crypto/canonicalize.ts";
import { canonicalize as utilCanonicalize } from "../../util.ts";
import { CANONICAL_VECTORS } from "./canonical-vectors.ts";

describe("canonicalizeName golden vectors (from public.canonicalize_part_name)", () => {
  it("has vectors", () => {
    expect(CANONICAL_VECTORS.length).toBeGreaterThan(30);
  });

  for (const vector of CANONICAL_VECTORS) {
    it(vector.label, () => {
      expect(canonicalizeName(vector.input)).toBe(vector.expected);
    });
  }

  it("treats undefined like SQL NULL", () => {
    expect(canonicalizeName(undefined)).toBe("");
  });
});

describe("canonicalizeName properties", () => {
  it("only ever returns [a-z0-9_] with no leading or trailing underscore", () => {
    for (const vector of CANONICAL_VECTORS) {
      expect(canonicalizeName(vector.input)).toMatch(/^(?:[a-z0-9]+(?:_[a-z0-9]+)*)?$/);
    }
  });

  it("is idempotent", () => {
    for (const vector of CANONICAL_VECTORS) {
      const once = canonicalizeName(vector.input);
      expect(canonicalizeName(once)).toBe(once);
    }
  });

  it("strips every role, in any ASCII case", () => {
    for (const role of ROLE_SUFFIXES) {
      expect(canonicalizeName(`Part (${role})`)).toBe("part");
      expect(canonicalizeName(`Part (${role.toLowerCase()})`)).toBe("part");
    }
  });

  it("treats each Postgres whitespace code point as \\s around a suffix", () => {
    for (const cp of PG_WHITESPACE_CODE_POINTS) {
      const ws = String.fromCodePoint(cp);
      expect(canonicalizeName(`A${ws}(SELF)${ws}B`), `U+${cp.toString(16)}`).toBe("ab");
    }
  });

  it("lowers exactly the non-ASCII characters whose Postgres lowercase is ASCII", () => {
    for (const [cp, lowered] of PG_NON_ASCII_LOWER) {
      const expected = lowered.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      expect(canonicalizeName(String.fromCodePoint(cp))).toBe(expected);
    }
  });
});

/**
 * `util.canonicalize` is what the worker computes canonical names with today. It is not
 * the same function as the SQL, and the blind indexes must follow the SQL (the data was
 * keyed by it). These pin the inputs where they differ, so whoever moves the worker's
 * reconcile callers onto blind indexes (decision 031 step 6) sees the gap rather than
 * assuming the two agree.
 */
describe("known divergences from util.canonicalize", () => {
  const divergent = new Set([
    "NEL around suffix (pg \\s, not js \\s)",
    "U+001C around suffix (pg \\s, not js \\s)",
    "U+001F around suffix",
    "BOM around suffix (js \\s, not pg \\s)",
    "nested 11 deep (pg stops after 10 passes)",
  ]);

  it("agrees with util.canonicalize on every other golden vector", () => {
    for (const vector of CANONICAL_VECTORS) {
      if (divergent.has(vector.label) || vector.input === null) continue;
      expect(utilCanonicalize(vector.input), vector.label).toBe(vector.expected);
    }
  });

  it("disagrees with util.canonicalize on exactly the listed vectors", () => {
    const disagreeing = CANONICAL_VECTORS.filter(
      (v) => v.input !== null && utilCanonicalize(v.input) !== v.expected,
    ).map((v) => v.label);
    expect(new Set(disagreeing)).toEqual(divergent);
  });
});
