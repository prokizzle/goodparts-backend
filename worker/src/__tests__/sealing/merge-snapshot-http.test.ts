import { describe, expect, it } from "vitest";
import type { MergeSnapshotBackfillResult, MergeSnapshotMode } from "../../sealing/merge-snapshot-backfill.ts";
import { type MergeSnapshotHttpDeps, mergeSnapshotBackfillResponse } from "../../sealing/merge-snapshot-http.ts";

const U1 = "00000000-0000-4000-8000-0000000000a1";

const RESULT: MergeSnapshotBackfillResult = {
  mode: "seal",
  users: 1,
  rewritten: 2,
  raced: 0,
  refused: {},
  keyFailures: {},
  busy: 0,
  deleteBegun: 0,
  claimPending: 0,
  next: null,
};

type Run = { mode: MergeSnapshotMode; after: string | null; users: number };

function deps(enabled: boolean, stripEnabled = true): MergeSnapshotHttpDeps & { runs: Run[] } {
  const runs: Run[] = [];
  return {
    runs,
    enabled,
    stripEnabled,
    run: async (options) => {
      runs.push(options);
      return RESULT;
    },
    counts: async () => ({ rows: 14, needSeal: 12, holdPlaintext: 14, users: 1 }),
  };
}

describe("mergeSnapshotBackfillResponse", () => {
  it("answers a dry run with counts, whether or not sealing is on, and runs nothing", async () => {
    const d = deps(false);
    const res = await mergeSnapshotBackfillResponse(JSON.stringify({ dry_run: true }), d);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ dryRun: true, rows: 14, needSeal: 12, holdPlaintext: 14, users: 1 });
    expect(d.runs).toEqual([]);
  });

  it("runs a mode with the default page, or the cursor and page given", async () => {
    const d = deps(true);
    expect((await mergeSnapshotBackfillResponse(JSON.stringify({ mode: "seal" }), d)).status).toBe(200);
    await mergeSnapshotBackfillResponse(JSON.stringify({ mode: "strip", after: U1, users: 100 }), d);
    expect(d.runs).toEqual([
      { mode: "seal", after: null, users: 10 },
      { mode: "strip", after: U1, users: 100 },
    ]);
  });

  it("refuses strip until MERGE_SNAPSHOT_STRIP_ENABLED is set, and still runs seal and the dry run", async () => {
    const d = deps(true, false);
    const res = await mergeSnapshotBackfillResponse(JSON.stringify({ mode: "strip" }), d);
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "strip_disabled" });
    expect((await mergeSnapshotBackfillResponse(JSON.stringify({ mode: "seal" }), d)).status).toBe(200);
    expect((await mergeSnapshotBackfillResponse(JSON.stringify({ dry_run: true }), d)).status).toBe(200);
    expect(d.runs).toEqual([{ mode: "seal", after: null, users: 10 }]);
  });

  it("refuses a live call while sealing is off", async () => {
    const res = await mergeSnapshotBackfillResponse(JSON.stringify({ mode: "seal" }), deps(false));
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "sealing_disabled" });
  });

  it.each([
    ["an empty body", ""],
    ["not JSON", "{"],
    ["an array", "[]"],
    ["no mode", "{}"],
    ["an unknown mode", JSON.stringify({ mode: "both" })],
    ["an unknown key", JSON.stringify({ mode: "seal", force: true })],
    ["a dry run with other keys", JSON.stringify({ dry_run: true, mode: "seal" })],
    ["a non-boolean dry run", JSON.stringify({ dry_run: "yes" })],
    ["a bad cursor", JSON.stringify({ mode: "seal", after: "u1" })],
    ["a page of 0", JSON.stringify({ mode: "seal", users: 0 })],
    ["a page over the cap", JSON.stringify({ mode: "seal", users: 101 })],
  ])("refuses %s", async (_label, body) => {
    const d = deps(true);
    expect((await mergeSnapshotBackfillResponse(body, d)).status).toBe(400);
    expect(d.runs).toEqual([]);
  });
});
