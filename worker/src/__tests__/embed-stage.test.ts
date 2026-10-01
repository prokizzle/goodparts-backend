import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

/**
 * embedStage's fallback for an input the model rejects as too long (GOO-620).
 *
 * An import may be 20,000 characters, which in a dense script is past the embedding model's input
 * limit (Titan V2: 8,192 tokens or 50,000 characters, reported as context_length_exceeded by
 * llm/bedrock.ts; the retired gateway answered with a 400 and no error code). Embed is an
 * import's only post-enrichment stage, and an entry without a vector is invisible to search and
 * to echoes, so the stage embeds the opening instead of nothing. Only that case changes: a 400 on
 * an input already within the budget, a 400 that names another reason, and every other failure
 * still fail the stage as before.
 */
vi.mock("../db.ts", () => ({ sql: vi.fn(async () => []) }));
vi.mock("../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../llm.ts")>()),
  embed: vi.fn(),
}));

import { sql } from "../db.ts";
import { embed, TransientLlmError } from "../llm.ts";
import { clampUtf8, EMBED_FALLBACK_BYTES, embedStage } from "../stages/embed.ts";
import type { StageContext } from "../stages/types.ts";

const VECTOR = [0.25, 0.5, 0.75];
/** text-embedding-3-small's input limit, in tokens (config.ts's default embedding model). */
const EMBED_MODEL_TOKEN_LIMIT = 8_191;

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");
/** A lone surrogate is what splitting a character between UTF-16 code units leaves behind. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const ctx = (transcript: string): StageContext => ({
  entryId: "11111111-1111-1111-1111-111111111111",
  userId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  transcript,
  cleanedTranscript: null,
});

/**
 * What http-port.ts throws for a permanent embed failure: the status and the provider's
 * whitelisted error code ride on the error. The code defaults to the over-long-input one; null
 * is a body with no usable code.
 */
const rejected = (status: number, code: string | null = "context_length_exceeded"): Error =>
  Object.assign(new Error(`Bedrock embed ${status}: code=${code ?? "none"}`), {
    status,
    ...(code === null ? {} : { code }),
  });

// Through `unknown`, as synthesize-memory-stage.test.ts does: vi.mocked over postgres.js's Sql
// type is too deep for the compiler (TS2589).
const sqlMock = sql as unknown as Mock;

/** The UPDATE that writes the vector, if one ran. */
function vectorWrites(): unknown[][] {
  // Array.isArray: the stage also calls sql(name) for its column identifiers (embedding-width.ts).
  return sqlMock.mock.calls.filter((c) => Array.isArray(c[0]) && (c[0] as string[]).join("?").includes("update public.entries"));
}

beforeEach(() => {
  vi.mocked(embed).mockReset();
  sqlMock.mockClear();
});

describe("embedStage", () => {
  it("embeds the whole text when the model accepts it", async () => {
    vi.mocked(embed).mockResolvedValue(VECTOR);
    const run = ctx("  the whole entry, as written  ");

    await embedStage.run(run);

    expect(embed).toHaveBeenCalledTimes(1);
    expect(embed).toHaveBeenCalledWith("the whole entry, as written");
    expect(run.embedding).toEqual(VECTOR);
    expect(vectorWrites()).toHaveLength(1);
  });

  it("retries once with a clamped opening when the model rejects a long input with 400", async () => {
    // 20,000 CJK characters: 60,000 bytes of UTF-8, far past the fallback budget.
    const text = "心".repeat(20_000);
    vi.mocked(embed).mockRejectedValueOnce(rejected(400)).mockResolvedValueOnce(VECTOR);
    const run = ctx(text);

    await embedStage.run(run);

    expect(embed).toHaveBeenCalledTimes(2);
    expect(vi.mocked(embed).mock.calls[0]![0]).toBe(text);
    const opening = vi.mocked(embed).mock.calls[1]![0];
    expect(bytes(opening)).toBeLessThanOrEqual(EMBED_FALLBACK_BYTES);
    expect(opening.length).toBeGreaterThan(0);
    expect(text.startsWith(opening)).toBe(true);
    expect(run.embedding).toEqual(VECTOR);
    expect(vectorWrites()).toHaveLength(1);
  });

  it("measures the budget in UTF-8 bytes, not UTF-16 code units", async () => {
    // 4,000 CJK characters: a string length of 4,000, within the budget, but 12,000 bytes of
    // UTF-8, past it. This is the dense-script case the fallback exists for.
    const text = "心".repeat(4_000);
    expect(text.length).toBeLessThanOrEqual(EMBED_FALLBACK_BYTES);
    expect(bytes(text)).toBeGreaterThan(EMBED_FALLBACK_BYTES);
    vi.mocked(embed).mockRejectedValueOnce(rejected(400)).mockResolvedValueOnce(VECTOR);
    const run = ctx(text);

    await embedStage.run(run);

    expect(embed).toHaveBeenCalledTimes(2);
    const opening = vi.mocked(embed).mock.calls[1]![0];
    expect(bytes(opening)).toBeLessThanOrEqual(EMBED_FALLBACK_BYTES);
    expect(text.startsWith(opening)).toBe(true);
    expect(run.embedding).toEqual(VECTOR);
    expect(vectorWrites()).toHaveLength(1);
  });

  it("keeps the budget within the model's token limit", () => {
    // A byte-level BPE token covers at least one UTF-8 byte, so a budget of N bytes is at most
    // N tokens. Raise it past the limit and the clamped retry can be rejected as well, leaving
    // the entry with no vector.
    expect(EMBED_FALLBACK_BYTES).toBeLessThanOrEqual(EMBED_MODEL_TOKEN_LIMIT);
  });

  it("fails the stage when the clamped retry is rejected too", async () => {
    const second = rejected(400);
    vi.mocked(embed).mockRejectedValueOnce(rejected(400)).mockRejectedValueOnce(second);

    await expect(embedStage.run(ctx("x".repeat(EMBED_FALLBACK_BYTES + 1)))).rejects.toBe(second);

    expect(embed).toHaveBeenCalledTimes(2);
    expect(vectorWrites()).toHaveLength(0);
  });

  it("retries a 400 with no error code, which is how the retired gateway answered an over-long input", async () => {
    // Captured by the GOO-620 smoke import (2026-09-26): a 58,215-byte CJK entry was refused with
    // `AI Gateway embed 400: type=AI_APICallError` and no code, so a code-only gate never fired.
    const text = "心".repeat(20_000);
    vi.mocked(embed).mockRejectedValueOnce(rejected(400, null)).mockResolvedValueOnce(VECTOR);
    const run = ctx(text);

    await embedStage.run(run);

    expect(embed).toHaveBeenCalledTimes(2);
    const opening = vi.mocked(embed).mock.calls[1]![0];
    expect(bytes(opening)).toBeLessThanOrEqual(EMBED_FALLBACK_BYTES);
    expect(text.startsWith(opening)).toBe(true);
    expect(run.embedding).toEqual(VECTOR);
    expect(vectorWrites()).toHaveLength(1);
  });

  it("does not retry a 400 on input already within the budget", async () => {
    const err = rejected(400);
    vi.mocked(embed).mockRejectedValue(err);

    // Exactly at the budget: clamping would send the same text again.
    await expect(embedStage.run(ctx("x".repeat(EMBED_FALLBACK_BYTES)))).rejects.toBe(err);

    expect(embed).toHaveBeenCalledTimes(1);
    expect(vectorWrites()).toHaveLength(0);
  });

  it.each([
    ["a 401", () => rejected(401)],
    // A long entry can be refused for reasons other than its length; sending its opening would
    // be refused the same way.
    ["a 400 for another reason", () => rejected(400, "content_policy_violation")],
    ["a transient error", () => new TransientLlmError("AI Gateway embed 503")],
  ])("does not retry %s", async (_label, makeError) => {
    const err = makeError();
    vi.mocked(embed).mockRejectedValue(err);

    await expect(embedStage.run(ctx("x".repeat(EMBED_FALLBACK_BYTES * 3)))).rejects.toBe(err);

    expect(embed).toHaveBeenCalledTimes(1);
    expect(vectorWrites()).toHaveLength(0);
  });
});

describe("clampUtf8", () => {
  it("clampUtf8 never splits a character", () => {
    const cases = [
      "心".repeat(5_000), // 3 bytes each
      "😀".repeat(5_000), // 4 bytes, a surrogate pair in UTF-16
      "a心😀é".repeat(2_000), // mixed widths, so the budget lands mid-character at every offset
    ];
    for (const text of cases) {
      for (const budget of [EMBED_FALLBACK_BYTES, EMBED_FALLBACK_BYTES - 1, EMBED_FALLBACK_BYTES - 2, 7]) {
        const out = clampUtf8(text, budget);
        expect(bytes(out)).toBeLessThanOrEqual(budget);
        // The longest prefix: one more code point would not fit. Every case is longer than every
        // budget, so a next code point exists; asserting that first makes a raised budget fail
        // here, by name, rather than as a RangeError from fromCodePoint(undefined).
        expect(out.length).toBeLessThan(text.length);
        const next = String.fromCodePoint(text.codePointAt(out.length)!);
        expect(bytes(out) + bytes(next)).toBeGreaterThan(budget);
        expect(text.startsWith(out)).toBe(true);
        expect(LONE_SURROGATE.test(out)).toBe(false);
        expect(Buffer.from(out, "utf8").toString("utf8")).toBe(out);
      }
    }
  });

  it("returns text within the budget unchanged", () => {
    expect(clampUtf8("short enough", EMBED_FALLBACK_BYTES)).toBe("short enough");
    expect(clampUtf8("", EMBED_FALLBACK_BYTES)).toBe("");
  });
});
