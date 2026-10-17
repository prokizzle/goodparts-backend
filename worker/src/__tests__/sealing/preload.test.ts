import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyNotFoundError } from "../../crypto/errors.ts";
import { sealText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { openerFor, resetOpenerReportsForTests } from "../../sealing/opener.ts";
import { type KeyVersionReader, preloadedOpenerDeps } from "../../sealing/preload.ts";
import { FIXED_DEK, USER_A, USER_B } from "../crypto/fakes.ts";

/**
 * Keys for a locked transaction (GOO-1120 review): loaded before the lock, so no read inside it
 * waits on DynamoDB or KMS.
 */

const TITLE = { table: "insights", column: "title" } as const;
let keysV1: KeySet;
let keysV2: KeySet;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  keysV1 = KeySet.fromDek(FIXED_DEK, USER_A, 1);
  keysV2 = KeySet.fromDek(FIXED_DEK, USER_A, 2);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  resetOpenerReportsForTests();
});
afterEach(() => warn.mockRestore());

function versions(found: number[]): { read: KeyVersionReader; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    read: async (_userId, tables) => {
      calls.push([...tables]);
      return found;
    },
  };
}

function keyStore(sets: KeySet[]) {
  const calls: [string, number][] = [];
  return {
    calls,
    keysFor: async (userId: string, version: number) => {
      calls.push([userId, version]);
      const found = sets.find((k) => k.userId === userId && k.version === version);
      if (!found) throw new KeyNotFoundError(version);
      return found;
    },
  };
}

describe("preloadedOpenerDeps", () => {
  it("loads every key version the tables hold, before it returns", async () => {
    const { read, calls: probes } = versions([1, 2]);
    const store = keyStore([keysV1, keysV2]);
    await preloadedOpenerDeps(USER_A, ["insights", "prompts"], { enabled: true, keysFor: store.keysFor }, read);
    expect(probes).toEqual([["insights", "prompts"]]);
    expect(store.calls).toEqual([
      [USER_A, 1],
      [USER_A, 2],
    ]);
  });

  it("serves only the preloaded keys, so an opener built from them never calls out", async () => {
    const store = keyStore([keysV1]);
    const deps = await preloadedOpenerDeps(USER_A, ["insights"], { enabled: true, keysFor: store.keysFor }, versions([1]).read);
    store.calls.length = 0;

    const sealed = sealText(keysV1, TITLE, "a synthetic title");
    const opener = await openerFor(USER_A, [sealed], deps);
    expect(opener.text(TITLE, sealed, "stale")).toBe("a synthetic title");
    expect(store.calls).toEqual([]);
  });

  it("holds its own copy of the keys: the keyring evicting (zeroing) its set mid-transaction does not reach it", async () => {
    const store = keyStore([keysV1]);
    const deps = await preloadedOpenerDeps(USER_A, ["insights"], { enabled: true, keysFor: store.keysFor }, versions([1]).read);
    // The keyring's LRU destroys an evicted KeySet; another job's load can do that under our lock.
    keysV1.destroy();
    store.calls.length = 0;

    const sealed = sealText(KeySet.fromDek(FIXED_DEK, USER_A, 1), TITLE, "a synthetic title");
    const opener = await openerFor(USER_A, [sealed], deps);
    expect(opener.text(TITLE, sealed, "stale")).toBe("a synthetic title");
    expect(opener.unreadable).toBe(0);
    expect(store.calls).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    deps.release();
  });

  it("release zeroes the copies, after which nothing opens with them", async () => {
    const store = keyStore([keysV1]);
    const deps = await preloadedOpenerDeps(USER_A, ["insights"], { enabled: true, keysFor: store.keysFor }, versions([1]).read);
    deps.release();
    deps.release();
    const sealed = sealText(keysV1, TITLE, "a synthetic title");
    const opener = await openerFor(USER_A, [sealed], deps);
    expect(opener.text(TITLE, sealed, "plaintext")).toBe("plaintext");
  });

  it("refuses a version or user it did not preload: the read falls back to its plaintext", async () => {
    const store = keyStore([keysV1, keysV2]);
    const deps = await preloadedOpenerDeps(USER_A, ["insights"], { enabled: true, keysFor: store.keysFor }, versions([1]).read);
    store.calls.length = 0;

    const newer = sealText(keysV2, TITLE, "sealed after the probe");
    const opener = await openerFor(USER_A, [newer], deps);
    expect(opener.text(TITLE, newer, "plaintext")).toBe("plaintext");
    await expect(deps.keysFor!(USER_B, 1)).rejects.toThrow();
    expect(store.calls).toEqual([]);
  });

  it("leaves out a key that cannot be had, and still returns", async () => {
    const store = keyStore([]);
    const deps = await preloadedOpenerDeps(USER_A, ["insights"], { enabled: true, keysFor: store.keysFor }, versions([1]).read);
    await expect(deps.keysFor!(USER_A, 1)).rejects.toThrow();
  });

  it("reads nothing and loads nothing while sealing is off", async () => {
    const { read, calls: probes } = versions([1]);
    const store = keyStore([keysV1]);
    const deps = await preloadedOpenerDeps(USER_A, ["insights"], { enabled: false, keysFor: store.keysFor }, read);
    expect(deps.enabled).toBe(false);
    expect(probes).toEqual([]);
    expect(store.calls).toEqual([]);
  });
});
