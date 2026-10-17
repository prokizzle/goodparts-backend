import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
vi.mock("../stages/parts-roster.ts", () => ({
  withPartsRoster: vi.fn(async (system: string) => system),
}));
vi.mock("../sealing/name-keys.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sealing/name-keys.ts")>();
  return { ...actual, loadNameKeys: vi.fn(actual.loadNameKeys) };
});

import { sql } from "../db.ts";
import { chat } from "../llm.ts";
import { loadNameKeys } from "../sealing/name-keys.ts";
import { detectPersonsStage } from "../stages/detect-persons.ts";
import type { StageContext } from "../stages/types.ts";

/**
 * GOO-1031 PR2: detect-persons loads the name keys before the account lock and releases them
 * after, reads the persons roster under the lock, and writes through v1 reconcile_person in
 * shadow mode (the default) or reconcile_person_sealed in apply mode. Synthetic names only.
 */

const sqlMock = sql as unknown as Mock;
const loadMock = loadNameKeys as unknown as Mock;
let order: string[];
let release: Mock;

const ctx = (over: Partial<StageContext> = {}): StageContext => ({
  entryId: "entry",
  userId: "owner",
  attempt: 1,
  transcript: "Synthetic entry: Ondine called.",
  cleanedTranscript: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  order = [];
  release = vi.fn();
  vi.mocked(chat).mockResolvedValue(JSON.stringify({ persons: [{ name: "Ondine", kind: "person" }] }));
  loadMock.mockImplementation(async (userId: string) => {
    order.push("keys");
    const actual = await vi.importActual<typeof import("../sealing/name-keys.ts")>("../sealing/name-keys.ts");
    const keys = await actual.loadNameKeys(userId, { enabled: false });
    return { ...keys, forOwner: () => keys, release: () => { order.push("release"); release(); } };
  });
  sqlMock.mockImplementation((strings: unknown) => {
    const query = (strings as string[]).join("?");
    if (query.includes("lock_account_for_write")) order.push("lock");
    if (query.includes("relationship_set_by, kind, frequency") && !query.includes("and id =")) order.push("roster");
    if (query.includes("select user_id from public.entries")) return Promise.resolve([{ user_id: "owner" }]) as never;
    if (query.includes("public.pipeline_jobs")) return Promise.resolve([{ ok: 1 }]) as never;
    if (query.includes("reconcile_person_sealed(")) {
      order.push("sealed");
      return Promise.resolve([{ status: "applied", person_id: "p", old_kind: "person", new_kind: "person", retyped: false }]) as never;
    }
    if (query.includes("reconcile_person(")) {
      order.push("v1");
      return Promise.resolve([{ person_id: "p", old_kind: "person", new_kind: "person", retyped: false }]) as never;
    }
    return Promise.resolve([]) as never;
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("detect-persons' reconcile mode", () => {
  it("loads the keys once, before the lock, reads the roster under it, and releases them after", async () => {
    await detectPersonsStage.run(ctx());

    expect(loadMock).toHaveBeenCalledTimes(1);
    expect(loadMock).toHaveBeenCalledWith("owner");
    expect(order).toEqual(["keys", "lock", "roster", "v1", "release"]);
  });

  it("releases the keys when the write throws", async () => {
    const fail = sqlMock.getMockImplementation()!;
    sqlMock.mockImplementation((strings: unknown, ...values: unknown[]) => {
      if ((strings as string[]).join("?").includes("reconcile_person(")) return Promise.reject(new Error("boom")) as never;
      return fail(strings, ...values);
    });

    await expect(detectPersonsStage.run(ctx())).rejects.toThrow("boom");
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("loads no keys when the model found no one", async () => {
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ persons: [] }));

    await detectPersonsStage.run(ctx());

    expect(loadMock).not.toHaveBeenCalled();
  });

  it("shadow (the default) writes through v1 only", async () => {
    await detectPersonsStage.run(ctx());

    expect(order).toContain("v1");
    expect(order).not.toContain("sealed");
  });

  it("apply writes through reconcile_person_sealed, and v1 not at all when it applies", async () => {
    vi.stubEnv("PERSON_RECONCILE_MODE", "apply");

    await detectPersonsStage.run(ctx());

    expect(order).toEqual(["keys", "lock", "roster", "sealed", "release"]);
  });
});
