import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../db.ts", () => ({ sql: { begin: vi.fn() } }));
import { sql } from "../db.ts";
import {
  RECALL_EMBEDDING_DIM,
  RECALL_EVIDENCE_LIMIT,
  RECALL_MAX_DISTANCE,
  RECALL_MAX_DISTANCE_BY_WIDTH,
  RECALL_MIN_EVIDENCE_ROWS,
  RECALL_TITAN_MAX_DISTANCE,
  RECALL_PROVENANCE,
  isRecallProvenance,
  readRecallEvidence,
} from "../recallEvidence.ts";
import { seal, sealText } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { encodeHalfvec } from "../vector-search.ts";
import { FIXED_DEK } from "./crypto/fakes.ts";

/**
 * readRecallEvidence without a database (GOO-789). The SQL itself is covered by
 * recall-evidence.integration.test.ts; these pin the paths that must never come back as
 * `ok: true` with no rows: bad input, a failed lookup, a withdrawn account.
 */

const begin = sql.begin as unknown as Mock;

const USER = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const vector = (value = 0.01): number[] => new Array<number>(RECALL_EMBEDDING_DIM).fill(value);

/**
 * A fake transaction: each tagged-template call resolves to the next queued result. A plain
 * string is postgres.js's identifier helper (the embedding column, embedding-width.ts); it is
 * recorded in `identifiers` and consumes no result.
 */
function fakeTx(results: unknown[][]): {
  tx: Mock;
  calls: { text: string; values: unknown[] }[];
  identifiers: string[];
} {
  const calls: { text: string; values: unknown[] }[] = [];
  const identifiers: string[] = [];
  const queue = [...results];
  const tx = vi.fn((strings: TemplateStringsArray | string, ...values: unknown[]) => {
    if (typeof strings === "string") {
      identifiers.push(strings);
      return { identifier: strings };
    }
    calls.push({ text: strings.join("$"), values });
    return Promise.resolve(queue.shift() ?? []);
  });
  return { tx, calls, identifiers };
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  begin.mockReset();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

describe("RECALL_PROVENANCE", () => {
  it("allows the user's own words and nothing else", () => {
    expect(RECALL_PROVENANCE).toEqual(["take", "import", "chatgpt", "text", "file", "journal_export"]);
  });

  it.each(["take", "import", "chatgpt", "text", "file", "journal_export"])("admits %s", (kind) => {
    expect(isRecallProvenance(kind)).toBe(true);
  });

  // entry_imports.source_kind's CHECK refuses an unknown class, so the integration suite cannot
  // seed one. A future class (therapy notes, say) must be dropped until someone allows it here.
  it.each(["therapy_notes", "therapy_transcript", "", "TAKE", null, undefined, 3])("drops %p", (kind) => {
    expect(isRecallProvenance(kind)).toBe(false);
  });
});

describe("RECALL_MAX_DISTANCE per embedding width (GOO-874)", () => {
  it("carries the measured Titan value for 1024 only: the 1536 row went with the gateway (GOO-887)", () => {
    expect(RECALL_MAX_DISTANCE_BY_WIDTH).toEqual({ 1024: RECALL_TITAN_MAX_DISTANCE });
    // Measured by evals/recall-threshold (results.json: floor 0.2). Moving it means re-running
    // that eval and recall-threshold.integration.test.ts, not editing this number alone.
    expect(RECALL_TITAN_MAX_DISTANCE).toBe(0.8);
    const measured = JSON.parse(
      readFileSync(join(import.meta.dirname, "../../evals/recall-threshold/results.json"), "utf8"),
    ) as { maxDistance: number; dimensions: number };
    expect(measured).toMatchObject({ dimensions: 1024, maxDistance: RECALL_TITAN_MAX_DISTANCE });
  });

  it("runs on Titan's width and ceiling", () => {
    expect(RECALL_EMBEDDING_DIM).toBe(1024);
    expect(RECALL_MAX_DISTANCE).toBe(RECALL_MAX_DISTANCE_BY_WIDTH[1024]);
  });

  it("refuses a 1536-wide question (the retired gateway's width) without querying", async () => {
    await expect(readRecallEvidence(USER, new Array<number>(1536).fill(0.01), 5)).resolves.toEqual({
      ok: false,
      reason: "invalid_input",
    });
    expect(begin).not.toHaveBeenCalled();
  });
});

describe("readRecallEvidence input", () => {
  it.each([
    ["a user id that is not a uuid", "user-1", vector(), 5],
    ["an empty embedding", USER, [], 5],
    ["an embedding of the wrong width", USER, [0.1, 0.2], 5],
    ["an embedding with NaN", USER, [...vector().slice(1), Number.NaN], 5],
    ["an embedding with Infinity", USER, [Number.POSITIVE_INFINITY, ...vector().slice(1)], 5],
    ["a limit of zero", USER, vector(), 0],
    ["a negative limit", USER, vector(), -1],
    ["a fractional limit", USER, vector(), 1.5],
    ["a NaN limit", USER, vector(), Number.NaN],
  ])("refuses %s without querying", async (_label, userId, embedding, limit) => {
    await expect(readRecallEvidence(userId as string, embedding as number[], limit as number)).resolves.toEqual({
      ok: false,
      reason: "invalid_input",
    });
    expect(begin).not.toHaveBeenCalled();
  });
});

describe("readRecallEvidence lookup", () => {
  it("reports a failed lookup, never an empty result, and logs no query parameters", async () => {
    const error = Object.assign(new Error("canceling statement due to lock timeout"), {
      code: "55P03",
      parameters: ["[0.01,0.01]", "secret summary"],
      query: "select ...",
    });
    begin.mockRejectedValueOnce(error);

    await expect(readRecallEvidence(USER, vector(), 5)).resolves.toEqual({ ok: false, reason: "lookup_failed" });

    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls[0]);
    expect(logged).toContain(USER);
    expect(logged).toContain("55P03");
    expect(logged).toContain("lock timeout");
    expect(logged).not.toContain("secret summary");
    expect(logged).not.toContain("0.01");
    expect(logged).not.toContain("select");
  });

  it("reports a failed lookup when something that is not an Error is thrown", async () => {
    begin.mockRejectedValueOnce("socket closed");
    await expect(readRecallEvidence(USER, vector(), 5)).resolves.toEqual({ ok: false, reason: "lookup_failed" });
    expect(JSON.stringify(warn.mock.calls[0])).toContain("socket closed");
  });

  it("reports a withdrawn account and never reads its entries", async () => {
    const { tx, calls } = fakeTx([[], [], [{ user_id: USER }]]);
    begin.mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx));

    await expect(readRecallEvidence(USER, vector(), 5)).resolves.toEqual({ ok: false, reason: "withdrawn" });

    expect(calls.map((c) => c.text).join("\n")).toContain("processing_withdrawals");
    expect(calls.some((c) => c.text.includes("public.entries"))).toBe(false);
  });

  it("sets its timeouts, caps the limit, and drops an unknown provenance", async () => {
    const rows = [
      candidate("a", "one", "take", 0.2),
      candidate("b", "two", "therapy_notes", 0.3),
      candidate("c", "three", "journal_export", 0.4, ["x"]),
    ];
    const { tx, calls, identifiers } = fakeTx([[], [], [], rows]);
    begin.mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx));

    const read = await readRecallEvidence(USER, vector(), 500, PLAIN_ONLY);
    // The worker's one column (GOO-874, GOO-887): never the legacy 1536 one.
    expect(identifiers).toEqual(["e.embedding_1024", "e.embedding_1024_enc"]);

    expect(read.ok).toBe(true);
    const kept = read.ok ? read.rows : [];
    expect(kept.map((r) => [r.id, r.summary, r.themes, r.provenance])).toEqual([
      ["a", "one", null, "take"],
      ["c", "three", ["x"], "journal_export"],
    ]);
    expect(kept[0]!.distance).toBeCloseTo(0.2, 2);
    expect(kept[1]!.distance).toBeCloseTo(0.4, 2);
    const text = calls.map((c) => c.text).join("\n");
    expect(text).toContain("lock_timeout = '2s'");
    expect(text).toContain("statement_timeout = '5s'");
    expect(text).toContain("status = 'enriched'");
    const entryQuery = calls[calls.length - 1]!;
    expect(entryQuery.values).toContainEqual([...RECALL_PROVENANCE]);
    expect(warn).not.toHaveBeenCalled();
  });

  // GOO-1030: the question's vector is never a query parameter; ranking runs in the worker.
  it("binds no question vector and no distance", async () => {
    const { tx, calls } = fakeTx([[], [], [], []]);
    begin.mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx));

    await readRecallEvidence(USER, vector(0.0123), 5, PLAIN_ONLY);

    const text = calls.map((c) => c.text).join("\n");
    expect(text).not.toContain("<=>");
    expect(JSON.stringify(calls.map((c) => c.values))).not.toContain("0.0123");
    expect(calls[calls.length - 1]!.values).not.toContain(RECALL_MAX_DISTANCE);
  });

  it("caps the rows at RECALL_EVIDENCE_LIMIT, nearest first", async () => {
    const rows = Array.from({ length: RECALL_EVIDENCE_LIMIT + 5 }, (_, i) =>
      candidate(`r${i}`, `s${i}`, "take", 0.7 - i * 0.02),
    );
    const { tx } = fakeTx([[], [], [], rows]);
    begin.mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx));

    const read = await readRecallEvidence(USER, vector(), 500, PLAIN_ONLY);
    const ids = read.ok ? read.rows.map((r) => r.id) : [];
    expect(ids).toHaveLength(RECALL_EVIDENCE_LIMIT);
    expect(ids[0]).toBe(`r${RECALL_EVIDENCE_LIMIT + 4}`);
  });

  it("keeps a smaller limit as given", async () => {
    const rows = [candidate("a", "one", "take", 0.1), candidate("b", "two", "take", 0.5), candidate("c", "three", "take", 0.6)];
    const { tx } = fakeTx([[], [], [], rows]);
    begin.mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx));

    const read = await readRecallEvidence(USER, vector(), 2, PLAIN_ONLY);
    expect(read.ok ? read.rows.map((r) => r.id) : read).toEqual(["a", "b"]);
  });

  it("returns fewer related rows than the minimum as thin, not as a result or a failure", async () => {
    expect(RECALL_MIN_EVIDENCE_ROWS).toBe(2);
    const { tx } = fakeTx([[], [], [], [candidate("a", "one", "take", 0.1)]]);
    begin.mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx));

    await expect(readRecallEvidence(USER, vector(), 5, PLAIN_ONLY)).resolves.toEqual({ ok: false, reason: "thin" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not count rows beyond the distance ceiling, or with no usable vector, toward the minimum", async () => {
    const rows = [
      candidate("a", "near", "take", 0.3),
      candidate("b", "far", "take", RECALL_MAX_DISTANCE + 0.05),
      { ...candidate("c", "zero", "take", 0.1), vector: encodeHalfvec(new Array<number>(RECALL_EMBEDDING_DIM).fill(0)) },
    ];
    const { tx } = fakeTx([[], [], [], rows]);
    begin.mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx));

    await expect(readRecallEvidence(USER, vector(), 5, PLAIN_ONLY)).resolves.toEqual({ ok: false, reason: "thin" });
  });

  it("opens sealed rows with the owner's keys", async () => {
    const keys = KeySet.fromDek(FIXED_DEK, USER, 1);
    const rows = [sealedCandidate(keys, "a", "one", 0.1), sealedCandidate(keys, "b", "two", 0.2)];
    const { tx } = fakeTx([[], [], [], rows]);
    begin.mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx));

    const read = await readRecallEvidence(USER, vector(), 5, { enabled: true, keysFor: async () => keys });
    expect(read.ok ? read.rows.map((r) => [r.id, r.summary, r.themes]) : read).toEqual([
      ["a", "one", ["sealed"]],
      ["b", "two", ["sealed"]],
    ]);
  });

  it("is a failed lookup, never thin, when sealed rows cannot be opened and have no plaintext", async () => {
    const keys = KeySet.fromDek(FIXED_DEK, USER, 1);
    const rows = [sealedCandidate(keys, "a", "one", 0.1), sealedCandidate(keys, "b", "two", 0.2)];
    const { tx } = fakeTx([[], [], [], rows]);
    begin.mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx));

    const unavailable = { enabled: true, keysFor: async () => Promise.reject(new Error("AccessDenied")) };
    await expect(readRecallEvidence(USER, vector(), 5, unavailable)).resolves.toEqual({
      ok: false,
      reason: "lookup_failed",
    });
  });
});

const PLAIN_ONLY = { enabled: false } as const;

/** A unit vector at `distance` (cosine) from the all-equal direction `vector()` points in. */
function vectorAt(distance: number): number[] {
  const similarity = 1 - distance;
  const across = Math.sqrt(Math.max(0, 1 - similarity * similarity));
  const unit = 1 / Math.sqrt(RECALL_EMBEDDING_DIM);
  // The alternating pattern sums to zero, so it is orthogonal to the all-equal direction.
  return Array.from({ length: RECALL_EMBEDDING_DIM }, (_, i) => unit * (similarity + across * (i % 2 === 0 ? 1 : -1)));
}

function candidate(id: string, summary: string, provenance: string, distance: number, themes: string[] | null = null) {
  return {
    id,
    summary,
    summary_enc: null,
    themes,
    themes_enc: null,
    provenance,
    written_at: null,
    vector: encodeHalfvec(vectorAt(distance)),
    vector_enc: null,
  };
}

function sealedCandidate(keys: KeySet, id: string, summary: string, distance: number) {
  return {
    ...candidate(id, "", "take", distance),
    summary: null,
    summary_enc: sealText(keys, { table: "entries", column: "summary" }, summary),
    themes_enc: sealText(keys, { table: "entries", column: "themes" }, '["sealed"]'),
    vector: null,
    vector_enc: seal(keys, { table: "entries", column: "embedding_1024" }, encodeHalfvec(vectorAt(distance))),
  };
}
