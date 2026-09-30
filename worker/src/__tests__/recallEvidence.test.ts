import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../db.ts", () => ({ sql: { begin: vi.fn() } }));
import { sql } from "../db.ts";
import {
  RECALL_EMBEDDING_DIM,
  RECALL_EVIDENCE_LIMIT,
  RECALL_MAX_DISTANCE,
  RECALL_MIN_EVIDENCE_ROWS,
  RECALL_PROVENANCE,
  isRecallProvenance,
  readRecallEvidence,
} from "../recallEvidence.ts";

/**
 * readRecallEvidence without a database (GOO-789). The SQL itself is covered by
 * recall-evidence.integration.test.ts; these pin the paths that must never come back as
 * `ok: true` with no rows: bad input, a failed lookup, a withdrawn account.
 */

const begin = sql.begin as unknown as Mock;

const USER = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const vector = (value = 0.01): number[] => new Array<number>(RECALL_EMBEDDING_DIM).fill(value);

/** A fake transaction: each tagged-template call resolves to the next queued result. */
function fakeTx(results: unknown[][]): { tx: Mock; calls: { text: string; values: unknown[] }[] } {
  const calls: { text: string; values: unknown[] }[] = [];
  const queue = [...results];
  const tx = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ text: strings.join("$"), values });
    return Promise.resolve(queue.shift() ?? []);
  });
  return { tx, calls };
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
    const { tx, calls } = fakeTx([[], [], [], [{ user_id: USER }]]);
    begin.mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx));

    await expect(readRecallEvidence(USER, vector(), 5)).resolves.toEqual({ ok: false, reason: "withdrawn" });

    expect(calls.map((c) => c.text).join("\n")).toContain("processing_withdrawals");
    expect(calls.some((c) => c.text.includes("public.entries"))).toBe(false);
  });

  it("sets its timeouts and scan mode, caps the limit, and drops an unknown provenance", async () => {
    const rows = [
      { id: "a", summary: "one", themes: null, provenance: "take", written_at: null, distance: 0.2 },
      { id: "b", summary: "two", themes: [], provenance: "therapy_notes", written_at: null, distance: 0.3 },
      { id: "c", summary: "three", themes: ["x"], provenance: "journal_export", written_at: null, distance: "0.4" },
    ];
    const { tx, calls } = fakeTx([[], [], [], [], rows]);
    begin.mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx));

    const read = await readRecallEvidence(USER, vector(), 500);

    expect(read).toEqual({ ok: true, rows: [rows[0], { ...rows[2], distance: 0.4 }] });
    const text = calls.map((c) => c.text).join("\n");
    expect(text).toContain("lock_timeout = '2s'");
    expect(text).toContain("statement_timeout = '5s'");
    expect(text).toContain("hnsw.iterative_scan = strict_order");
    expect(text).toContain("status = 'enriched'");
    const entryQuery = calls[calls.length - 1];
    expect(entryQuery.values).toContain(RECALL_EVIDENCE_LIMIT);
    expect(entryQuery.values).toContain(RECALL_MAX_DISTANCE);
    expect(entryQuery.values).toContainEqual([...RECALL_PROVENANCE]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps a smaller limit as given", async () => {
    const rows = [
      { id: "a", summary: "one", themes: null, provenance: "take", written_at: null, distance: 0.1 },
      { id: "b", summary: "two", themes: null, provenance: "take", written_at: null, distance: 0.5 },
    ];
    const { tx, calls } = fakeTx([[], [], [], [], rows]);
    begin.mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx));

    await expect(readRecallEvidence(USER, vector(), 3)).resolves.toEqual({ ok: true, rows });
    expect(calls[calls.length - 1].values).toContain(3);
  });

  it("returns fewer related rows than the minimum as thin, not as a result or a failure", async () => {
    expect(RECALL_MIN_EVIDENCE_ROWS).toBe(2);
    const row = { id: "a", summary: "one", themes: null, provenance: "take", written_at: null, distance: 0.1 };
    const { tx } = fakeTx([[], [], [], [], [row]]);
    begin.mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx));

    await expect(readRecallEvidence(USER, vector(), 5)).resolves.toEqual({ ok: false, reason: "thin" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not count rows beyond the distance floor, or with no readable distance, toward the minimum", async () => {
    const rows = [
      { id: "a", summary: "near", themes: null, provenance: "take", written_at: null, distance: 0.3 },
      { id: "b", summary: "far", themes: null, provenance: "take", written_at: null, distance: RECALL_MAX_DISTANCE + 0.01 },
      { id: "c", summary: "unreadable", themes: null, provenance: "take", written_at: null, distance: null },
    ];
    const { tx } = fakeTx([[], [], [], [], rows]);
    begin.mockImplementationOnce((fn: (t: unknown) => unknown) => fn(tx));

    await expect(readRecallEvidence(USER, vector(), 5)).resolves.toEqual({ ok: false, reason: "thin" });
  });
});
