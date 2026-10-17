import { describe, expect, it } from "vitest";
import { pgBtrim, pgCharLength, pgWordCount } from "../../vault/pg-text.ts";

// Code points, not literals or escapes: invisible characters do not survive editing.
const cp = (...points: number[]) => String.fromCodePoint(...points);
const NBSP = cp(0xa0);

describe("pgBtrim", () => {
  it("defaults to btrim(s): spaces only, never tabs or newlines", () => {
    expect(pgBtrim("  key  ")).toBe("key");
    expect(pgBtrim("\t key \n")).toBe("\t key \n");
    expect(pgBtrim("   ")).toBe("");
  });

  it("trims any of the given characters from both ends", () => {
    expect(pgBtrim(" \t\r\nkey\n\r\t ", " \t\r\n")).toBe("key");
    expect(pgBtrim(`\vkey${NBSP}`, " \t\r\n")).toBe(`\vkey${NBSP}`);
  });
});

describe("pgCharLength", () => {
  it("counts code points: an astral character is one, not two UTF-16 units", () => {
    expect("😀".length).toBe(2);
    expect(pgCharLength("😀")).toBe(1);
    expect(pgCharLength("a😀é")).toBe(3);
  });
});

describe("pgWordCount", () => {
  // Every expectation below was measured with count(regexp_matches(s, '\S+', 'g')) on PG 17,
  // database ctype en_US.UTF-8.
  it("counts runs of non-space", () => {
    expect(pgWordCount("one two three four five six")).toBe(6);
    expect(pgWordCount("  one\t\ttwo\r\nthree  ")).toBe(3);
    expect(pgWordCount("")).toBe(0);
    expect(pgWordCount(" \t\n")).toBe(0);
  });

  it("splits on the ASCII spaces, including \\v and \\f, and on U+001C-U+001F and U+0085", () => {
    expect(pgWordCount("a\vb\fc d e")).toBe(5);
    expect(pgWordCount(`a${cp(0x1c)}b c d e`)).toBe(5);
    expect(pgWordCount(`a${cp(0x85)}b`)).toBe(2);
    expect(pgWordCount(`a${cp(0x1d)}b${cp(0x1e)}c${cp(0x1f)}d e`)).toBe(5);
  });

  it("splits on NBSP and the other Unicode space separators, as Postgres does", () => {
    expect(pgWordCount(["a", "b", "c", "d", "e"].join(NBSP))).toBe(5);
    for (const sep of [0x1680, 0x2000, 0x2003, 0x2007, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000]) {
      expect(pgWordCount(`a${cp(sep)}b`)).toBe(2);
    }
  });

  it("does not split on a zero-width space or U+FEFF (JavaScript's \\s would split on U+FEFF)", () => {
    expect(pgWordCount(`a${cp(0x200b)}b`)).toBe(1);
    expect(pgWordCount(`a${cp(0xfeff)}b`)).toBe(1);
  });

  it("counts astral words once each", () => {
    expect(pgWordCount("😀 😀😀 😀")).toBe(3);
  });
});
