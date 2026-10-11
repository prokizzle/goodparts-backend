import { describe, expect, it } from "vitest";
import type { BackfillOptions, BackfillResult } from "../../sealing/backfill.ts";
import { type BackfillHttpDeps, backfillEncryptResponse } from "../../sealing/backfill-http.ts";

const U1 = "00000000-0000-4000-8000-0000000000a1";

const RESULT: BackfillResult = {
  users: 1,
  sealed: 4,
  raced: 0,
  failed: {},
  keyFailures: {},
  busy: 0,
  deleteBegun: 0,
  unfinished: 0,
  next: null,
};

function deps(enabled: boolean): BackfillHttpDeps & { runs: BackfillOptions[] } {
  const runs: BackfillOptions[] = [];
  return {
    runs,
    enabled,
    run: async (options) => {
      runs.push(options);
      return RESULT;
    },
    counts: async () => [
      { table: "entries", rows: 3, users: 2 },
      { table: "parts", rows: 1, users: 1 },
    ],
  };
}

describe("backfillEncryptResponse", () => {
  it("runs from the start with the default page when the body is empty", async () => {
    const d = deps(true);
    const res = await backfillEncryptResponse("", d);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual(RESULT);
    expect(d.runs).toEqual([{ after: null, users: 10 }]);
  });

  it("passes the cursor and page size through", async () => {
    const d = deps(true);
    await backfillEncryptResponse(JSON.stringify({ after: U1, users: 100 }), d);
    expect(d.runs).toEqual([{ after: U1, users: 100 }]);
  });

  it("refuses to seal while sealing is off, and says so", async () => {
    const d = deps(false);
    const res = await backfillEncryptResponse("{}", d);
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "sealing_disabled" });
    expect(d.runs).toEqual([]);
  });

  it("answers a dry run with pending counts per table, sealing off or on, and seals nothing", async () => {
    for (const enabled of [false, true]) {
      const d = deps(enabled);
      const res = await backfillEncryptResponse(JSON.stringify({ dry_run: true }), d);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        dryRun: true,
        pendingRows: 4,
        tables: [
          { table: "entries", rows: 3, users: 2 },
          { table: "parts", rows: 1, users: 1 },
        ],
      });
      expect(d.runs).toEqual([]);
    }
  });

  it.each([
    ["not json", "{"],
    ["not an object", "[]"],
    ["a cursor that is not a uuid", JSON.stringify({ after: "u1" })],
    ["a page of zero", JSON.stringify({ users: 0 })],
    ["a page over the cap", JSON.stringify({ users: 101 })],
    ["a fractional page", JSON.stringify({ users: 2.5 })],
    ["a dry run that is not a boolean", JSON.stringify({ dry_run: "yes" })],
    ["a key it does not know", JSON.stringify({ limit: 5 })],
  ])("refuses %s rather than guess", async (_name, body) => {
    const d = deps(true);
    const res = await backfillEncryptResponse(body, d);
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "bad_request" });
    expect(d.runs).toEqual([]);
  });
});
