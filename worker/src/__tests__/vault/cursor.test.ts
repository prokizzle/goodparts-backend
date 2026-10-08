import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor, MAX_CURSOR_CHARS } from "../../vault/cursor.ts";
import { VaultHttpError } from "../../vault/errors.ts";

const ID = "2222abcd-2222-4222-8222-22222222beef";
const TS = "2026-10-08T11:59:59.123456+00:00";

function refused(fn: () => unknown): VaultHttpError {
  try {
    fn();
  } catch (err) {
    if (err instanceof VaultHttpError) return err;
    throw err;
  }
  throw new Error("expected a VaultHttpError");
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

describe("cursors", () => {
  it("accepts well-formed cursors built by hand, as a client would echo them", () => {
    expect(decodeCursor("created", b64({ k: "c", c: TS, i: ID }))).toEqual({ c: TS, i: ID });
    expect(decodeCursor("frequency", b64({ k: "f", f: 0, i: ID }))).toEqual({ f: 0, i: ID });
    expect(decodeCursor("prompt", b64({ k: "p", p: -2, c: "2026-10-08T11:59:59Z", i: ID }))).toEqual({
      p: -2,
      c: "2026-10-08T11:59:59Z",
      i: ID,
    });
  });

  it("round-trips each kind", () => {
    const created = { c: TS, i: ID };
    expect(decodeCursor("created", encodeCursor("created", created))).toEqual(created);
    const frequency = { f: 12, i: ID };
    expect(decodeCursor("frequency", encodeCursor("frequency", frequency))).toEqual(frequency);
    const prompt = { p: 4, c: TS, i: ID };
    expect(decodeCursor("prompt", encodeCursor("prompt", prompt))).toEqual(prompt);
  });

  it("is opaque base64url", () => {
    expect(encodeCursor("created", { c: TS, i: ID })).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("refuses a cursor minted for another kind", () => {
    const parts = encodeCursor("frequency", { f: 1, i: ID });
    expect(refused(() => decodeCursor("created", parts)).status).toBe(400);
  });

  it.each([
    ["not base64url", "created", "!!!"],
    ["not JSON", "created", Buffer.from("nope").toString("base64url")],
    ["an array", "created", b64(["c", TS, ID])],
    ["a non-uuid id", "created", b64({ k: "c", c: TS, i: "x" })],
    ["an uppercase id", "created", b64({ k: "c", c: TS, i: ID.toUpperCase() })],
    ["a filter injection in the timestamp", "created", b64({ k: "c", c: `${TS}),id.neq.(x`, i: ID })],
    ["a quote in the timestamp", "created", b64({ k: "c", c: '2026-10-08T00:00:00"', i: ID })],
    ["a date-only timestamp", "created", b64({ k: "c", c: "2026-10-08", i: ID })],
    ["an extra field", "created", b64({ k: "c", c: TS, i: ID, x: 1 })],
    ["a missing field", "created", b64({ k: "c", c: TS })],
    ["a negative frequency", "frequency", b64({ k: "f", f: -1, i: ID })],
    ["a fractional frequency", "frequency", b64({ k: "f", f: 1.5, i: ID })],
    ["a string frequency", "frequency", b64({ k: "f", f: "1", i: ID })],
    ["a huge frequency", "frequency", b64({ k: "f", f: 2 ** 53, i: ID })],
    ["a fractional priority", "prompt", b64({ k: "p", p: 1.5, c: TS, i: ID })],
    ["an empty string", "created", ""],
  ] as const)("refuses %s with 400 invalid_request", (_label, kind, raw) => {
    const err = refused(() => decodeCursor(kind, raw));
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid_request");
  });

  it("refuses an over-long cursor before decoding it", () => {
    expect(refused(() => decodeCursor("created", "A".repeat(MAX_CURSOR_CHARS + 1))).status).toBe(400);
  });
});
