import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CryptoInputError, FieldOpenError, KeySetDestroyedError } from "../../crypto/errors.ts";
import {
  buildAad,
  type FieldContext,
  HEADER_BYTES,
  MIN_FIELD_BYTES,
  open,
  openText,
  readKeyVersion,
  seal,
  sealText,
} from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { FIXED_DEK, USER_A, USER_B } from "./fakes.ts";

const TRANSCRIPT: FieldContext = { table: "entries", column: "transcript" };
const SUMMARY: FieldContext = { table: "entries", column: "summary" };
const TEXT = "A synthetic entry about a synthetic day. Ünïcödé ✓ 🌱";

function keysFor(userId = USER_A, version = 1, dek: Uint8Array = FIXED_DEK): KeySet {
  return KeySet.fromDek(dek, userId, version);
}

function expectOpenError(fn: () => unknown, reason: FieldOpenError["reason"]): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(FieldOpenError);
  expect((caught as FieldOpenError).reason).toBe(reason);
  // Never leaks OpenSSL's text or any bytes.
  expect((caught as Error).message).toBe(`crypto: field could not be opened (${reason})`);
}

describe("seal/open round trip", () => {
  const keys = keysFor();

  it("round-trips text", () => {
    const field = sealText(keys, TRANSCRIPT, TEXT);
    expect(openText(keys, TRANSCRIPT, field)).toBe(TEXT);
  });

  it("round-trips bytes, including empty", () => {
    const bytes = randomBytes(2048);
    expect(open(keys, TRANSCRIPT, seal(keys, TRANSCRIPT, bytes)).equals(bytes)).toBe(true);
    const empty = seal(keys, TRANSCRIPT, new Uint8Array(0));
    expect(empty.length).toBe(MIN_FIELD_BYTES);
    expect(open(keys, TRANSCRIPT, empty).length).toBe(0);
  });

  it("writes the header: format 0x01, key version u16 big-endian, then a 12-byte nonce", () => {
    const v = keysFor(USER_A, 0x0102);
    const field = sealText(v, TRANSCRIPT, "x");
    expect(field[0]).toBe(0x01);
    expect(field.readUInt16BE(1)).toBe(0x0102);
    expect(field.length).toBe(HEADER_BYTES + 1 + 16);
    expect(readKeyVersion(field)).toBe(0x0102);
    expect(openText(v, TRANSCRIPT, field)).toBe("x");
  });

  it("uses a fresh nonce per seal", () => {
    const a = sealText(keys, TRANSCRIPT, TEXT);
    const b = sealText(keys, TRANSCRIPT, TEXT);
    expect(a.subarray(3, HEADER_BYTES).equals(b.subarray(3, HEADER_BYTES))).toBe(false);
    expect(a.equals(b)).toBe(false);
  });

  it("opens a field that is a view into a larger buffer", () => {
    const field = sealText(keys, TRANSCRIPT, TEXT);
    const backing = Buffer.concat([Buffer.from("prefix"), field, Buffer.from("suffix")]);
    const view = new Uint8Array(backing.buffer, backing.byteOffset + 6, field.length);
    expect(openText(keys, TRANSCRIPT, view)).toBe(TEXT);
  });
});

describe("open refuses", () => {
  const keys = keysFor();
  const field = sealText(keys, TRANSCRIPT, TEXT);

  it("any single flipped bit, anywhere after the format byte and version", () => {
    for (let i = 3; i < field.length; i++) {
      const tampered = Buffer.from(field);
      tampered[i] = (tampered[i] as number) ^ 0x01;
      expectOpenError(() => open(keys, TRANSCRIPT, tampered), "auth_failed");
    }
  });

  it("a different column (wrong AAD)", () => {
    expectOpenError(() => open(keys, SUMMARY, field), "auth_failed");
  });

  it("a different table (wrong AAD)", () => {
    expectOpenError(() => open(keys, { table: "parts", column: "transcript" }, field), "auth_failed");
  });

  it("another user's keys, even with the same DEK bytes (AAD and sub-keys bind the user)", () => {
    expectOpenError(() => open(keysFor(USER_B), TRANSCRIPT, field), "auth_failed");
  });

  it("another user's keys with their own DEK", () => {
    expectOpenError(() => open(keysFor(USER_B, 1, randomBytes(32)), TRANSCRIPT, field), "auth_failed");
  });

  it("the same user and version under a different DEK", () => {
    expectOpenError(() => open(keysFor(USER_A, 1, randomBytes(32)), TRANSCRIPT, field), "auth_failed");
  });

  it("keys of another version", () => {
    expectOpenError(() => open(keysFor(USER_A, 2), TRANSCRIPT, field), "key_version_mismatch");
  });

  it("a header rewritten to another version, opened with that version's keys", () => {
    const rewritten = Buffer.from(field);
    rewritten.writeUInt16BE(2, 1);
    expectOpenError(() => open(keysFor(USER_A, 2), TRANSCRIPT, rewritten), "auth_failed");
  });

  it("truncation: every length below header + tag", () => {
    for (let len = 0; len < MIN_FIELD_BYTES; len++) {
      expectOpenError(() => open(keys, TRANSCRIPT, field.subarray(0, len)), "truncated");
    }
  });

  it("truncation that still leaves header + tag bytes", () => {
    expectOpenError(() => open(keys, TRANSCRIPT, field.subarray(0, field.length - 1)), "auth_failed");
    expectOpenError(() => open(keys, TRANSCRIPT, field.subarray(0, MIN_FIELD_BYTES)), "auth_failed");
  });

  it("an unknown format byte", () => {
    for (const format of [0x00, 0x02, 0xff]) {
      const other = Buffer.from(field);
      other[0] = format;
      expectOpenError(() => open(keys, TRANSCRIPT, other), "unknown_format");
    }
  });

  it("key version 0 in the header", () => {
    const zero = Buffer.from(field);
    zero.writeUInt16BE(0, 1);
    expectOpenError(() => readKeyVersion(zero), "unknown_format");
  });

  it("an appended byte", () => {
    expectOpenError(() => open(keys, TRANSCRIPT, Buffer.concat([field, Buffer.from([0])])), "auth_failed");
  });
});

describe("input validation", () => {
  const keys = keysFor();

  it("refuses table and column names that could make two AADs collide", () => {
    for (const bad of ["", "Entries", "en|tries", "en.tries", "1entries", "x".repeat(64), "entrées"]) {
      expect(() => sealText(keys, { table: bad, column: "transcript" }, "x")).toThrow(CryptoInputError);
      expect(() => sealText(keys, { table: "entries", column: bad }, "x")).toThrow(CryptoInputError);
    }
  });

  it("refuses out-of-range key versions in the AAD", () => {
    for (const bad of [0, -1, 1.5, 0x10000, Number.NaN]) {
      expect(() => buildAad(TRANSCRIPT, USER_A, bad)).toThrow(CryptoInputError);
    }
  });

  it("refuses a destroyed key set instead of sealing under zeros", () => {
    const doomed = keysFor();
    const field = sealText(doomed, TRANSCRIPT, "x");
    doomed.destroy();
    expect(() => sealText(doomed, TRANSCRIPT, "x")).toThrow(KeySetDestroyedError);
    expect(() => openText(doomed, TRANSCRIPT, field)).toThrow(KeySetDestroyedError);
  });
});
