import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// GOO-1170: the entry-audio dead-object sweep, against a mocked database and Storage. The SQL's
// selection (no auth.users row, no entries row naming the object, quiet past the grace, limit in SQL)
// is pinned by text here and exercised against the real schema in
// integration/dead-prefix-sweep.integration.test.ts; the policy side is pgTAP
// (storage_session_live_test.sql).
const h = vi.hoisted(() => ({
  sql: vi.fn(),
  erase: vi.fn(),
  configured: vi.fn(() => true),
  captureError: vi.fn(),
}));

vi.mock("../db.ts", () => ({ sql: h.sql }));
vi.mock("../storage.ts", () => ({ eraseStorageObject: h.erase, isStorageConfigured: h.configured }));
vi.mock("../sentry.ts", () => ({ captureError: h.captureError }));

import {
  DEAD_PREFIX_GRACE_SECONDS,
  DEAD_PREFIX_OBJECTS_PER_PASS,
  DEAD_PREFIX_PASS_BUDGET_MS,
  DEAD_PREFIX_SWEEP_MS,
  isDeadPrefixSweepDryRun,
  readDeadObjects,
  resetDeadPrefixSweepForTests,
  SIGNED_UPLOAD_URL_TTL_SECONDS,
  sweepDeadPrefixes,
  sweepDeadPrefixesOnce,
} from "../dead-prefix-sweep.ts";

const DEAD_A = "d1170000-0000-0000-0000-00000000aaaa";
const DEAD_B = "d1170000-0000-0000-0000-00000000bbbb";
const NAMES = [`${DEAD_A}/one.wav`, `${DEAD_A}/two.wav`, `${DEAD_B}/three.wav`];
const ROWS = NAMES.map((name) => ({ name }));

/** The text and values of the one query the sweep sends. */
function sentQuery(): { text: string; values: unknown[] } {
  const [strings, ...values] = h.sql.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
  return { text: strings.join("?").replace(/\s+/g, " ").trim(), values };
}

function logged(): string {
  return [...vi.mocked(console.info).mock.calls, ...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.error).mock.calls]
    .flat()
    .map(String)
    .join("\n");
}

beforeEach(() => {
  resetDeadPrefixSweepForTests();
  h.sql.mockReset();
  h.erase.mockReset();
  h.captureError.mockReset();
  h.configured.mockReturnValue(true);
  h.sql.mockResolvedValue(ROWS);
  h.erase.mockResolvedValue(undefined);
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the grace, the budget and the dry-run switch", () => {
  it("waits out the signed upload URL's 2 h plus an hour before an object counts as quiet", () => {
    expect(SIGNED_UPLOAD_URL_TTL_SECONDS).toBe(7200);
    expect(DEAD_PREFIX_GRACE_SECONDS).toBe(3 * 3600);
  });

  it("bounds a pass by time as well as by count: 200 erases at their 15 s timeout would be 50 min", () => {
    expect(DEAD_PREFIX_OBJECTS_PER_PASS).toBe(200);
    expect(DEAD_PREFIX_PASS_BUDGET_MS).toBe(20_000);
  });

  it('is a dry run only when DEAD_PREFIX_SWEEP_DRY_RUN is exactly "true"', () => {
    expect(isDeadPrefixSweepDryRun({ DEAD_PREFIX_SWEEP_DRY_RUN: "true" })).toBe(true);
    expect(isDeadPrefixSweepDryRun({ DEAD_PREFIX_SWEEP_DRY_RUN: "TRUE" })).toBe(false);
    expect(isDeadPrefixSweepDryRun({ DEAD_PREFIX_SWEEP_DRY_RUN: "1" })).toBe(false);
    expect(isDeadPrefixSweepDryRun({})).toBe(false);
  });
});

describe("readDeadObjects", () => {
  it("selects per object: no auth.users row for the prefix, no entries row naming it, quiet past the grace", async () => {
    expect(await readDeadObjects()).toEqual(NAMES);
    const { text, values } = sentQuery();
    expect(text).toContain("from storage.objects o where o.bucket_id = 'entry-audio'");
    expect(text).toContain("not exists (select 1 from auth.users u where u.id = split_part(o.name, '/', 1)::uuid)");
    expect(text).toContain("not exists (select 1 from public.entries e where e.audio_object_key = o.name or e.audio_path = o.name)");
    expect(text).toContain("< now() - make_interval(secs => ?)");
    expect(values).toContain(DEAD_PREFIX_GRACE_SECONDS);
  });

  it("applies the object limit in SQL, oldest first", async () => {
    await readDeadObjects();
    const { text, values } = sentQuery();
    expect(text).toMatch(/order by greatest\(o\.created_at, coalesce\(o\.updated_at, o\.created_at\)\), o\.name limit \?$/);
    expect(values.at(-1)).toBe(DEAD_PREFIX_OBJECTS_PER_PASS);
    await readDeadObjects(60, 7);
    const [, ...second] = h.sql.mock.calls[1] as [TemplateStringsArray, ...unknown[]];
    expect(second).toContain(60);
    expect(second.at(-1)).toBe(7);
  });

  it("takes only a uuid first segment, so a stray top-level object is never read as a prefix", async () => {
    await readDeadObjects();
    const { text, values } = sentQuery();
    expect(text).toContain("split_part(o.name, '/', 1) ~* ?");
    const re = values.find((v) => typeof v === "string" && v.startsWith("^")) as string;
    expect(new RegExp(re, "i").test(DEAD_A)).toBe(true);
    expect(new RegExp(re, "i").test("no-prefix.wav")).toBe(false);
    expect(new RegExp(re, "i").test("..")).toBe(false);
  });
});

describe("sweepDeadPrefixesOnce", () => {
  it("erases every selected object through the Storage API and counts them, prefixes included", async () => {
    const result = await sweepDeadPrefixesOnce({ dryRun: false });
    expect(h.erase.mock.calls.map((c) => c[0])).toEqual(NAMES);
    expect(result).toEqual({ dryRun: false, prefixes: 2, objects: 3, erased: 3, failed: 0, deferred: 0 });
  });

  it("a dry run counts the same and erases nothing", async () => {
    const result = await sweepDeadPrefixesOnce({ dryRun: true });
    expect(h.erase).not.toHaveBeenCalled();
    expect(result).toEqual({ dryRun: true, prefixes: 2, objects: 3, erased: 0, failed: 0, deferred: 0 });
  });

  it("an erase that fails is counted, reported by code only, and does not stop the rest", async () => {
    h.erase.mockImplementation(async (name: string) => {
      if (name === `${DEAD_A}/two.wav`) throw Object.assign(new Error(`cannot remove ${name}`), { code: "42501" });
    });
    const result = await sweepDeadPrefixesOnce({ dryRun: false });
    expect(result).toEqual({ dryRun: false, prefixes: 2, objects: 3, erased: 2, failed: 1, deferred: 0 });
    expect(h.captureError).toHaveBeenCalledTimes(1);
    const [err, tags] = h.captureError.mock.calls[0] as [Error, Record<string, string>];
    expect(err.message).toBe("dead-prefix sweep erase: Error:42501");
    expect(tags).toEqual({ flow: "sweepDeadPrefixes", code: "Error:42501" });
    expect(logged()).not.toContain(DEAD_A);
    expect(logged()).not.toContain("two.wav");
  });

  it("stops starting erases once the pass budget is spent and defers the rest, by count only", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    // Each erase takes a 15 s timeout's worth of wall clock: the second one crosses the budget.
    h.erase.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 15_000);
    });
    const result = await sweepDeadPrefixesOnce({ dryRun: false });
    expect(h.erase).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ dryRun: false, prefixes: 2, objects: 3, erased: 2, failed: 0, deferred: 1 });
    const line = JSON.parse(String(vi.mocked(console.warn).mock.calls[0]?.[0]));
    expect(line).toEqual({ severity: "WARNING", message: "dead-prefix sweep: pass budget spent, rest deferred to the next pass", deferred: 1 });
    expect(logged()).not.toContain(DEAD_B);
  });
});

describe("sweepDeadPrefixes (the poll loop's call)", () => {
  it("runs once a DEAD_PREFIX_SWEEP_MS and logs codes and counts only", async () => {
    const env = { DEAD_PREFIX_SWEEP_DRY_RUN: undefined };
    expect(await sweepDeadPrefixes(1_000, env)).toBe(3);
    expect(await sweepDeadPrefixes(1_000 + DEAD_PREFIX_SWEEP_MS - 1, env)).toBe(0);
    expect(h.sql).toHaveBeenCalledTimes(1);
    expect(await sweepDeadPrefixes(1_000 + DEAD_PREFIX_SWEEP_MS, env)).toBe(3);
    expect(h.sql).toHaveBeenCalledTimes(2);
    const line = JSON.parse(String(vi.mocked(console.info).mock.calls[0]?.[0]));
    expect(line).toEqual({
      severity: "INFO",
      message: "dead-prefix sweep",
      code: "dead_prefix_sweep",
      dryRun: false,
      prefixes: 2,
      objects: 3,
      erased: 3,
      failed: 0,
      deferred: 0,
    });
    expect(logged()).not.toContain(DEAD_A);
    expect(logged()).not.toContain(DEAD_B);
  });

  it("reads the dry-run switch from the environment and erases nothing under it", async () => {
    expect(await sweepDeadPrefixes(1_000, { DEAD_PREFIX_SWEEP_DRY_RUN: "true" })).toBe(0);
    expect(h.erase).not.toHaveBeenCalled();
    const line = JSON.parse(String(vi.mocked(console.info).mock.calls[0]?.[0]));
    expect(line).toMatchObject({ code: "dead_prefix_sweep", dryRun: true, prefixes: 2, objects: 3, erased: 0 });
  });

  it("is silent on a pass that selected nothing", async () => {
    h.sql.mockResolvedValue([]);
    expect(await sweepDeadPrefixes(1_000, {})).toBe(0);
    expect(console.info).not.toHaveBeenCalled();
  });

  it("never throws: a failed read is logged by code, reported, and retried next sweep", async () => {
    h.sql.mockRejectedValue(Object.assign(new Error("relation storage.objects does not exist"), { code: "42P01" }));
    expect(await sweepDeadPrefixes(1_000, {})).toBe(0);
    expect(h.captureError).toHaveBeenCalledWith(expect.any(Error), { flow: "sweepDeadPrefixes", code: "Error:42P01" });
    expect(logged()).toContain("Error:42P01");
    expect(logged()).not.toContain("does not exist");
    h.sql.mockResolvedValue(ROWS);
    expect(await sweepDeadPrefixes(1_000 + DEAD_PREFIX_SWEEP_MS, {})).toBe(3);
  });

  it("skips, warning once per process, on a worker without Storage credentials", async () => {
    h.configured.mockReturnValue(false);
    expect(await sweepDeadPrefixes(1_000, {})).toBe(0);
    expect(await sweepDeadPrefixes(1_000 + DEAD_PREFIX_SWEEP_MS, {})).toBe(0);
    expect(h.sql).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});
