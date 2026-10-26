import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AwsJsonError } from "../../crypto/aws-json.ts";
import { failureCode, isSealingEnabled, mergeSnapshotHttpDeps, resetSealingForTests, sealAfterWork } from "../../sealing/hook.ts";
import { isMergeSnapshotStripEnabled } from "../../sealing/enabled.ts";
import type { UserSealResult } from "../../sealing/sealer.ts";

vi.mock("../../sentry.ts", () => ({ captureError: vi.fn() }));
const { captureError } = await import("../../sentry.ts");

const USER = "00000000-0000-4000-8000-0000000000a1";
const ok = (sealed = 0): UserSealResult => ({
  userId: USER,
  deleteBegun: false,
  busy: false,
  tables: [{ table: "entries", sealed, raced: 0, failed: [] }],
});

beforeEach(() => {
  resetSealingForTests();
  vi.mocked(captureError).mockClear();
});
afterEach(() => vi.restoreAllMocks());

describe("isSealingEnabled", () => {
  it("is on only for exactly 'true'", () => {
    expect(isSealingEnabled({})).toBe(false);
    expect(isSealingEnabled({ CONTENT_SEALING_ENABLED: "1" })).toBe(false);
    expect(isSealingEnabled({ CONTENT_SEALING_ENABLED: "TRUE" })).toBe(false);
    expect(isSealingEnabled({ CONTENT_SEALING_ENABLED: "true" })).toBe(true);
  });
});

describe("isMergeSnapshotStripEnabled (GOO-1036)", () => {
  it("is on only for exactly 'true', absent is off, and the merge-snapshot route reads it", () => {
    expect(isMergeSnapshotStripEnabled({})).toBe(false);
    expect(isMergeSnapshotStripEnabled({ MERGE_SNAPSHOT_STRIP_ENABLED: "1" })).toBe(false);
    expect(isMergeSnapshotStripEnabled({ MERGE_SNAPSHOT_STRIP_ENABLED: "TRUE" })).toBe(false);
    expect(isMergeSnapshotStripEnabled({ MERGE_SNAPSHOT_STRIP_ENABLED: "true" })).toBe(true);
    expect(mergeSnapshotHttpDeps({ CONTENT_SEALING_ENABLED: "true" }).stripEnabled).toBe(false);
    expect(mergeSnapshotHttpDeps({ MERGE_SNAPSHOT_STRIP_ENABLED: "true" }).stripEnabled).toBe(true);
  });
});

describe("sealAfterWork", () => {
  it("does nothing while sealing is off", async () => {
    const seal = vi.fn(async () => ok());
    await sealAfterWork(USER, { enabled: false, seal });
    expect(seal).not.toHaveBeenCalled();
  });

  it("is off by default", async () => {
    const seal = vi.fn(async () => ok());
    vi.stubEnv("CONTENT_SEALING_ENABLED", "");
    await sealAfterWork(USER, { seal });
    expect(seal).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it("skips a missing or malformed user id", async () => {
    const seal = vi.fn(async () => ok());
    await sealAfterWork(undefined, { enabled: true, seal });
    await sealAfterWork("not-a-uuid", { enabled: true, seal });
    expect(seal).not.toHaveBeenCalled();
  });

  it("seals the user when on", async () => {
    const seal = vi.fn(async () => ok(3));
    vi.spyOn(console, "log").mockImplementation(() => {});
    await sealAfterWork(USER, { enabled: true, seal });
    expect(seal).toHaveBeenCalledWith(USER);
  });

  it("never throws, and reports a failure once, by code only", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const seal = vi.fn(async () => {
      throw new AwsJsonError("kms", "Decrypt", 400, "AccessDeniedException");
    });
    await expect(sealAfterWork(USER, { enabled: true, seal })).resolves.toBeUndefined();
    await expect(sealAfterWork(USER, { enabled: true, seal })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(captureError).toHaveBeenCalledTimes(1);
    const reported = vi.mocked(captureError).mock.calls[0]?.[0] as Error;
    expect(reported.message).toBe("sealing sweep failed: AwsJsonError:AccessDeniedException");
  });

  it("never passes a failure's message on: a Postgres error can quote a value", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = Object.assign(new Error('duplicate key value (name)=(Synthetic Secret Name)'), { code: "23505" });
    await sealAfterWork(USER, { enabled: true, seal: async () => Promise.reject(err) });
    const logged = JSON.stringify(warn.mock.calls) + JSON.stringify(vi.mocked(captureError).mock.calls.map((c) => (c[0] as Error).message));
    expect(logged).not.toContain("Synthetic Secret Name");
    expect(logged).toContain("Error:23505");
  });

  it("reports rows Postgres refused by SQLSTATE", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await sealAfterWork(USER, {
      enabled: true,
      seal: async () => ({ userId: USER, deleteBegun: false, busy: false, tables: [{ table: "parts", sealed: 1, raced: 0, failed: ["23505"] }] }),
    });
    expect(warn.mock.calls[0]?.[0]).toContain('"code":"23505"');
  });
});

describe("failureCode", () => {
  it("names the class and an AWS type, SQLSTATE or nothing", () => {
    expect(failureCode(new AwsJsonError("dynamodb", "GetItem", 500, null))).toBe("AwsJsonError:500");
    expect(failureCode(Object.assign(new Error("x"), { code: "40001" }))).toBe("Error:40001");
    expect(failureCode(Object.assign(new Error("x"), { code: "not a sqlstate" }))).toBe("Error");
    expect(failureCode("a string")).toBe("unknown");
  });
});
