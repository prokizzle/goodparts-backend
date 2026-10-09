import { beforeEach, describe, expect, it, vi } from "vitest";

// One `sql` double that answers the four reads writeUnderEntryOwner makes: the entry's owner,
// the account lock, the content epoch, and the generation fence.
const h = vi.hoisted(() => ({
  owner: "dest" as string | undefined,
  epochs: {} as Record<string, number>,
  holds: true,
  epochReadFor: [] as string[],
}));
vi.mock("../db.ts", () => {
  const sql: any = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    // First: the fence's epoch read also names entries (its begun-delete check, GOO-1040).
    if (text.includes("content_epoch")) {
      const uid = String(values[0]);
      h.epochReadFor.push(uid);
      return uid in h.epochs ? [{ content_epoch: h.epochs[uid] }] : [];
    }
    if (text.includes("from public.entries")) return h.owner === undefined ? [] : [{ user_id: h.owner }];
    if (text.includes("from public.pipeline_jobs")) return h.holds ? [{ "?column?": 1 }] : [];
    return [];
  });
  sql.begin = async (body: (tx: unknown) => Promise<unknown>) => body(sql);
  return { sql };
});

import { ContentEpochMovedError } from "../stages/entry-alive-fence.ts";
import { writeUnderEntryOwner } from "../stages/entry-owner-lock.ts";

beforeEach(() => {
  h.owner = "dest";
  h.epochs = { dest: 4, anon: 1 };
  h.holds = true;
  h.epochReadFor = [];
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("writeUnderEntryOwner's epoch check (GOO-1040)", () => {
  it("writes when the epoch was read for the account whose lock it holds and has not moved", async () => {
    const write = vi.fn(async () => {});
    await writeUnderEntryOwner("e1", "dest", 1, write, { userId: "dest", value: 4 });
    expect(write).toHaveBeenCalledWith(expect.anything(), "dest");
  });

  it("treats a claim that moved the entry to another account as a moved epoch, and writes nothing", async () => {
    // The run read the anonymous account's epoch; the entry now belongs to the destination. The
    // destination's deletes never move the anonymous epoch, so checking it would pass blind.
    const write = vi.fn(async () => {});
    await expect(writeUnderEntryOwner("e1", "anon", 1, write, { userId: "anon", value: 1 })).rejects.toBeInstanceOf(
      ContentEpochMovedError,
    );
    expect(write).not.toHaveBeenCalled();
    // Never one account's epoch under another account's lock.
    expect(h.epochReadFor).not.toContain("anon");
  });

  it("still throws when the source account is gone and its epoch would read 0", async () => {
    h.epochs = { dest: 0 };
    const write = vi.fn(async () => {});
    await expect(writeUnderEntryOwner("e1", "anon", 1, write, { userId: "anon", value: 0 })).rejects.toBeInstanceOf(
      ContentEpochMovedError,
    );
    expect(write).not.toHaveBeenCalled();
  });

  it("a superseded generation writes nothing and does not throw, even with the epoch moved", async () => {
    // The run is over either way; throwing would only make the runner pay for the stage again.
    h.holds = false;
    const write = vi.fn(async () => {});
    await expect(writeUnderEntryOwner("e1", "dest", 1, write, { userId: "dest", value: 3 })).resolves.toBeUndefined();
    expect(write).not.toHaveBeenCalled();
  });

  it("with the entry gone, checks the epoch of the account it guessed and locked", async () => {
    h.owner = undefined;
    const write = vi.fn(async () => {});
    await writeUnderEntryOwner("e1", "dest", undefined, write, { userId: "dest", value: 4 });
    expect(write).toHaveBeenCalledWith(expect.anything(), "dest");
  });
});
