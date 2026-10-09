import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ epoch: 3, statements: [] as string[], entry: [{ "?column?": 1 }] as unknown[] }));
vi.mock("../db.ts", () => {
  const sql = vi.fn(async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    h.statements.push(text);
    if (text.includes("content_epoch")) return [{ content_epoch: h.epoch }];
    if (text.includes("from public.entries")) return h.entry;
    return [];
  });
  return { sql: Object.assign(sql, { begin: async (fn: (tx: unknown) => unknown) => fn(sql) }) };
});

import { ContentEpochMovedError } from "../stages/entry-alive-fence.ts";
import { writeFenced } from "../stages/fenced-write.ts";

beforeEach(() => {
  h.epoch = 3;
  h.statements = [];
  h.entry = [{ "?column?": 1 }];
});

const epoch = { userId: "u", value: 3 };

describe("writeFenced (GOO-1040)", () => {
  it("writes bare for a caller with no epoch (the admin backfill)", async () => {
    const write = vi.fn(async () => {});
    expect(await writeFenced(undefined, write)).toBe(true);
    expect(await writeFenced({ entryId: "e", userId: "u" }, write)).toBe(true);
    expect(write).toHaveBeenCalledTimes(2);
    expect(h.statements).toEqual([]);
  });

  it("takes the lock and re-reads the epoch before the write", async () => {
    const write = vi.fn(async (db: any) => {
      await db`update public.parts set summary = 's'`;
    });
    expect(await writeFenced({ entryId: "e", userId: "u", contentEpoch: epoch }, write)).toBe(true);
    expect(h.statements[0]).toContain("lock_account_for_write");
    expect(h.statements[1]).toContain("content_epoch");
    expect(h.statements.at(-1)).toContain("update public.parts");
  });

  it("throws and writes nothing once the epoch moved", async () => {
    h.epoch = 4;
    const write = vi.fn(async () => {});
    await expect(writeFenced({ entryId: "e", userId: "u", contentEpoch: epoch }, write)).rejects.toBeInstanceOf(
      ContentEpochMovedError,
    );
    expect(write).not.toHaveBeenCalled();
  });

  it("skips the write when the run's entry is gone (GOO-835), and fences an account-scoped run without one", async () => {
    h.entry = [];
    const write = vi.fn(async () => {});
    expect(await writeFenced({ entryId: "e", userId: "u", contentEpoch: epoch }, write)).toBe(false);
    expect(await writeFenced({ entryId: "", userId: "u", contentEpoch: epoch, accountScoped: true }, write)).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
