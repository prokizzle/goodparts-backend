import { describe, expect, it, vi } from "vitest";
import { rotateUserKey } from "../key-rotation.ts";
import {
  parseUserRekey,
  rekeyUser,
  USER_REKEY_RETIRE_AFTER_MS,
  type UserRekeyDeps,
  UserRekeyDatabaseError,
  UserRekeyDuplicateError,
  UserRekeyNotRotatedError,
  UserRekeyRefError,
  UserRekeyRefusedError,
} from "../user-rekey.ts";

/**
 * GOO-1136: the user rekey's order of steps, what each answer does to the row, and the rotation
 * that registers it. The reseals themselves are pinned against the database in
 * integration/user-rekey.integration.test.ts. Synthetic ids only.
 */

const USER = "00000000-0000-4000-8000-0000000000c1";
const NOW = 10_000_000_000;
const ROTATED_LONG_AGO = new Date(NOW - USER_REKEY_RETIRE_AFTER_MS - 1);

const done = { resealed: 0, raced: 0, refused: [], deleteBegun: false, busy: false, complete: true };

function deps(over: Partial<UserRekeyDeps> = {}): UserRekeyDeps {
  return {
    versions: vi.fn(async () => ({ current: 2, live: [2, 1] })),
    rows: vi.fn(async () => ({ ...done, duplicates: [] })),
    names: vi.fn(async () => ({ resealed: 0, raced: 0, refused: false, complete: true })),
    snapshots: vi.fn(async () => done),
    rehash: vi.fn(async () => true),
    rotatedAt: vi.fn(async () => ROTATED_LONG_AGO),
    claimSources: vi.fn(async () => []),
    recordRetired: vi.fn(async () => "retired" as const),
    retireWrap: vi.fn(async () => {}),
    now: () => NOW,
    ...over,
  };
}

const job = { userId: USER, fromVersion: 1 };

describe("rekeyUser", () => {
  it("reseals rows, names and snapshots, rehashes, then retires the database's version before the wrap", async () => {
    const order: string[] = [];
    const d = deps({
      rows: vi.fn(async () => {
        order.push("rows");
        return { ...done, duplicates: [] };
      }),
      names: vi.fn(async () => {
        order.push("names");
        return { resealed: 0, raced: 0, refused: false, complete: true };
      }),
      snapshots: vi.fn(async () => {
        order.push("snapshots");
        return done;
      }),
      rehash: vi.fn(async () => {
        order.push("rehash");
        return true;
      }),
      recordRetired: vi.fn(async () => {
        order.push("recordRetired");
        return "retired" as const;
      }),
      retireWrap: vi.fn(async () => {
        order.push("retireWrap");
      }),
    });
    await expect(rekeyUser(job, d)).resolves.toBe("erased");
    expect(order).toEqual(["rows", "names", "snapshots", "rehash", "recordRetired", "retireWrap"]);
    expect(d.rows).toHaveBeenCalledWith(USER, 2, Number.POSITIVE_INFINITY);
    expect(d.retireWrap).toHaveBeenCalledWith(USER, 1);
  });

  it("inside the cache lifetime reseals rows and renames only: snapshots and the rehash wait", async () => {
    const d = deps({ rotatedAt: vi.fn(async () => new Date(NOW - 1)) });
    await expect(rekeyUser(job, d)).resolves.toBe("skipped");
    expect(d.rows).toHaveBeenCalled();
    expect(d.names).toHaveBeenCalled();
    expect(d.snapshots).not.toHaveBeenCalled();
    expect(d.rehash).not.toHaveBeenCalled();
  });

  it("is erased at once for a shredded key: the account's rows went with it", async () => {
    const d = deps({ versions: vi.fn(async () => "shredded" as const) });
    await expect(rekeyUser(job, d)).resolves.toBe("erased");
    expect(d.rows).not.toHaveBeenCalled();
    expect(d.retireWrap).not.toHaveBeenCalled();
  });

  it("is erased at once when the version is already retired", async () => {
    const d = deps({ versions: vi.fn(async () => ({ current: 2, live: [2] })) });
    await expect(rekeyUser(job, d)).resolves.toBe("erased");
    expect(d.rows).not.toHaveBeenCalled();
  });

  it("throws when the key table is not past the version: the rotation's first step is missing", async () => {
    const d = deps({ versions: vi.fn(async () => ({ current: 1, live: [1] })) });
    await expect(rekeyUser(job, d)).rejects.toBeInstanceOf(UserRekeyNotRotatedError);
  });

  it("throws on a duplicate across versions, by table, and retires nothing", async () => {
    const d = deps({ rows: vi.fn(async () => ({ ...done, duplicates: ["parts"] })) });
    await expect(rekeyUser(job, d)).rejects.toThrow(UserRekeyDuplicateError);
    await expect(rekeyUser(job, d)).rejects.toThrow("(parts)");
    expect(d.recordRetired).not.toHaveBeenCalled();
  });

  it.each([
    ["a row", { rows: vi.fn(async () => ({ ...done, duplicates: [], refused: [{ table: "entries", column: "summary" }] })) }],
    ["a name event", { names: vi.fn(async () => ({ resealed: 0, raced: 0, refused: true, complete: true })) }],
    ["a snapshot", { snapshots: vi.fn(async () => ({ ...done, refused: [{ table: "parts", column: "name" }] })) }],
  ])("throws when %s does not open under its own version", async (_label, over) => {
    const d = deps(over as Partial<UserRekeyDeps>);
    await expect(rekeyUser(job, d)).rejects.toBeInstanceOf(UserRekeyRefusedError);
    expect(d.retireWrap).not.toHaveBeenCalled();
  });

  it.each([
    ["rows raced", { rows: vi.fn(async () => ({ ...done, duplicates: [], complete: false })) }],
    ["a delete begun", { rows: vi.fn(async () => ({ ...done, duplicates: [], deleteBegun: true })) }],
    ["the user's own write holding the lock", { rows: vi.fn(async () => ({ ...done, duplicates: [], busy: true })) }],
    ["name events raced", { names: vi.fn(async () => ({ resealed: 0, raced: 1, refused: false, complete: false })) }],
    ["snapshots raced", { snapshots: vi.fn(async () => ({ ...done, complete: false })) }],
    ["the rehash out of time", { rehash: vi.fn(async () => false) }],
    ["a rotation inside the cache lifetime", { rotatedAt: vi.fn(async () => new Date(NOW - USER_REKEY_RETIRE_AFTER_MS + 1)) }],
    ["a straggler under the old version", { recordRetired: vi.fn(async () => "in_use" as const) }],
    ["a claim from this user not yet rekeyed", { recordRetired: vi.fn(async () => "claimed" as const) }],
  ])("is skipped, uncharged, with %s", async (_label, over) => {
    const d = deps(over as Partial<UserRekeyDeps>);
    await expect(rekeyUser(job, d)).resolves.toBe("skipped");
    expect(d.retireWrap).not.toHaveBeenCalled();
  });

  it("waits, uncharged and untouched, while a claim into this user is outstanding", async () => {
    const d = deps({ claimSources: vi.fn(async () => ["00000000-0000-4000-8000-0000000000c2"]) });
    await expect(rekeyUser(job, d)).resolves.toBe("skipped");
    expect(d.snapshots).not.toHaveBeenCalled();
    expect(d.rehash).not.toHaveBeenCalled();
    expect(d.recordRetired).not.toHaveBeenCalled();
    expect(d.retireWrap).not.toHaveBeenCalled();
  });

  it.each([
    ["no key state when it starts: the account was deleted", { rotatedAt: vi.fn(async () => null) }],
    ["the key state gone by retirement", { recordRetired: vi.fn(async () => "gone" as const) }],
  ])("is covered by the account's content_key, with the wrap left to it, for %s", async (_label, over) => {
    const d = deps(over as Partial<UserRekeyDeps>);
    await expect(rekeyUser(job, d)).resolves.toBe("covered");
    expect(d.retireWrap).not.toHaveBeenCalled();
  });

  it("strips a database error to its SQLSTATE before the drain logs it", async () => {
    const pgError = Object.assign(new Error("new row for relation \"parts\" violates check constraint"), {
      code: "23514",
      severity_local: "ERROR",
      detail: "Failing row contains (Synthetic Part, 00000000-0000-4000-8000-0000000000c1).",
    });
    const d = deps({ rows: vi.fn(async () => Promise.reject(pgError)) });
    const err = await rekeyUser(job, d).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserRekeyDatabaseError);
    expect(err).toMatchObject({ code: "23514", severity_local: "ERROR", message: "user_rekey: database error 23514" });
    expect(JSON.stringify(err)).not.toContain("Synthetic Part");
    expect(Object.keys(err as object)).not.toContain("detail");
  });

  it("passes an error with no SQLSTATE through unchanged", async () => {
    const closed = Object.assign(new Error("write CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" });
    const d = deps({ rows: vi.fn(async () => Promise.reject(closed)) });
    await expect(rekeyUser(job, d)).rejects.toBe(closed);
  });

  it("does nothing once the pass's deadline has passed", async () => {
    const d = deps();
    await expect(rekeyUser(job, d, NOW)).resolves.toBe("skipped");
    expect(d.versions).not.toHaveBeenCalled();
  });
});

describe("parseUserRekey", () => {
  it("reads '<user id>:<version>' for the row's own user", () => {
    expect(parseUserRekey(`${USER}:1`, USER)).toEqual({ userId: USER, fromVersion: 1 });
    expect(parseUserRekey(`${USER}:65535`, USER)).toEqual({ userId: USER, fromVersion: 65535 });
  });

  it.each([
    ["another user's ref", `00000000-0000-4000-8000-0000000000c2:1`],
    ["no version", USER],
    ["version 0", `${USER}:0`],
    ["a version out of range", `${USER}:65536`],
    ["a version that is not a number", `${USER}:v1`],
  ])("refuses %s", (_label, ref) => {
    expect(() => parseUserRekey(ref, USER)).toThrow(UserRekeyRefError);
  });
});

describe("rotateUserKey", () => {
  it("writes the key table first, then records the rotation", async () => {
    const order: string[] = [];
    const to = await rotateUserKey(USER, 1, {
      rotate: async (_id, from) => {
        order.push(`rotate:${from}`);
        return from + 1;
      },
      record: async (_id, from, next) => {
        order.push(`record:${from}->${next}`);
      },
    });
    expect(to).toBe(2);
    expect(order).toEqual(["rotate:1", "record:1->2"]);
  });

  it("records nothing when the key table refused", async () => {
    const record = vi.fn(async () => {});
    await expect(
      rotateUserKey(USER, 1, {
        rotate: async () => {
          throw new Error("conflict");
        },
        record,
      }),
    ).rejects.toThrow("conflict");
    expect(record).not.toHaveBeenCalled();
  });

  it.each([
    ["a user id that is not one", "synthetic", 1],
    ["version 0", USER, 0],
    ["the last version", USER, 65535],
  ])("refuses %s", async (_label, id, from) => {
    await expect(rotateUserKey(id as string, from as number, { rotate: vi.fn(), record: vi.fn() })).rejects.toThrow();
  });
});
