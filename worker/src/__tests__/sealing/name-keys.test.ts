import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nameBlindIndex } from "../../crypto/blind-index.ts";
import { KeyNotFoundError, KeyShreddedError } from "../../crypto/errors.ts";
import { openText, sealText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { type NameKeyring, loadNameKeys, resetNameKeysReportsForTests } from "../../sealing/name-keys.ts";
import { openerFor, resetOpenerReportsForTests, SealingKeysUnavailableError } from "../../sealing/opener.ts";
import { FIXED_DEK, USER_A, USER_B } from "../crypto/fakes.ts";

/**
 * The keys a name write needs (GOO-1031, decision 031 step 10), loaded before the account lock:
 * blind indexes under every live version, sealing under the current one, and an opener that
 * never calls out.
 */

const NAME = { table: "parts", column: "name" } as const;
let v1: KeySet;
let v2: KeySet;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  v1 = KeySet.fromDek(FIXED_DEK, USER_A, 1);
  v2 = KeySet.fromDek(Buffer.alloc(32, 7), USER_A, 2);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  resetOpenerReportsForTests();
});
afterEach(() => warn.mockRestore());

function keyring(sets: KeySet[], current: KeySet | null = sets[0] ?? null) {
  const calls: string[] = [];
  const ring: NameKeyring = {
    currentKeys: async (userId) => {
      calls.push(`current:${userId}`);
      if (current === null || current.userId !== userId) throw new KeyNotFoundError(null);
      return current;
    },
    liveVersions: async (userId) => {
      calls.push(`live:${userId}`);
      return sets.filter((k) => k.userId === userId).map((k) => k.version).sort((a, b) => b - a);
    },
    keysFor: async (userId, version) => {
      calls.push(`keys:${userId}:${version}`);
      const found = sets.find((k) => k.userId === userId && k.version === version);
      if (!found) throw new KeyNotFoundError(version);
      return found;
    },
  };
  return { ring, calls };
}

describe("loadNameKeys", () => {
  it("indexes a name under every live version, current first, and seals under the current one", async () => {
    const { ring } = keyring([v2, v1], v2);
    const keys = await loadNameKeys(USER_A, { enabled: true, keyring: ring });
    expect(keys.version).toBe(2);
    expect(keys.bidxs("parts.name", "The Planner")).toEqual([
      nameBlindIndex(v2, "parts.name", "The Planner"),
      nameBlindIndex(v1, "parts.name", "The Planner"),
    ]);
    expect(keys.bidx("parts.name", "The Planner")).toEqual(nameBlindIndex(v2, "parts.name", "The Planner"));
    const sealed = keys.sealText(NAME, "The Planner");
    expect(openText(v2, NAME, sealed!)).toBe("The Planner");
  });

  it("returns nothing to index or seal for a name that canonicalises to nothing, or a null value", async () => {
    const { ring } = keyring([v1]);
    const keys = await loadNameKeys(USER_A, { enabled: true, keyring: ring });
    expect(keys.bidxs("parts.name", " (MANAGER) ")).toEqual([]);
    expect(keys.bidx("parts.name", null)).toBeNull();
    expect(keys.sealText(NAME, null)).toBeNull();
  });

  it("serves an opener from the loaded keys only, so opening under the lock never calls out", async () => {
    const { ring, calls } = keyring([v1]);
    const keys = await loadNameKeys(USER_A, { enabled: true, keyring: ring });
    const sealed = keys.sealText(NAME, "The Critic")!;
    calls.length = 0;
    const opener = await openerFor(USER_A, [sealed], keys.openerDeps);
    expect(opener.text(NAME, sealed, null)).toBe("The Critic");
    expect(calls).toEqual([]);
  });

  it("a version it did not load falls back even for a strict read: a retry would not load it either (GOO-1139)", async () => {
    const { ring } = keyring([v1]);
    const keys = await loadNameKeys(USER_A, { enabled: true, keyring: ring });
    const unloaded = sealText(v2, NAME, "The Critic");
    const opener = await openerFor(USER_A, [unloaded], { ...keys.openerDeps, strictKeys: true });
    expect(opener.text(NAME, unloaded, "plain")).toBe("plain");
    expect(opener.unopened).toBe(1);
  });

  it("holds its own copies: the keyring zeroing its sets after the load does not reach them (GOO-1120 review)", async () => {
    const { ring, calls } = keyring([v1]);
    const keys = await loadNameKeys(USER_A, { enabled: true, keyring: ring });
    v1.destroy();
    calls.length = 0;
    const sealed = keys.sealText(NAME, "The Critic")!;
    expect(keys.bidx("parts.name", "The Critic")).not.toBeNull();
    const opener = await openerFor(USER_A, [sealed], keys.openerDeps);
    expect(opener.text(NAME, sealed, null)).toBe("The Critic");
    expect(calls).toEqual([]);
    keys.release();
  });

  it("release zeroes the copies; afterwards nothing is sealed, indexed or opened with them", async () => {
    const { ring } = keyring([v1]);
    const keys = await loadNameKeys(USER_A, { enabled: true, keyring: ring });
    const sealed = keys.sealText(NAME, "The Critic")!;
    keys.release();
    keys.release();
    expect(() => keys.sealText(NAME, "x")).toThrow();
    const opener = await openerFor(USER_A, [sealed], keys.openerDeps);
    expect(opener.text(NAME, sealed, "plaintext")).toBe("plaintext");
  });

  it("at(version) indexes and seals under any loaded version, for a row sealed under an older one (GOO-1145)", async () => {
    const { ring } = keyring([v2, v1], v2);
    const keys = await loadNameKeys(USER_A, { enabled: true, keyring: ring });
    const older = keys.at(1);
    expect(older?.version).toBe(1);
    expect(older?.bidx("parts.name", "The Planner")).toEqual(nameBlindIndex(v1, "parts.name", "The Planner"));
    const sealed = older?.sealText(NAME, "The Planner") as Buffer;
    expect(openText(v1, NAME, sealed)).toBe("The Planner");
    expect(older?.sealText(NAME, null)).toBeNull();
    expect(keys.at(3)).toBeNull();
    keys.release();
    expect(keys.at(1)).toBeNull();
  });

  it("at(version) has nothing while off or unavailable", async () => {
    expect((await loadNameKeys(USER_A, { enabled: false })).at(1)).toBeNull();
    const failing = await loadNameKeys(USER_A, { enabled: true, keyring: keyring([], null).ring });
    expect(failing.at(1)).toBeNull();
    resetNameKeysReportsForTests();
  });

  it("exposes why the keys could not load, and nothing when they loaded or are off", async () => {
    const shredded = new KeyShreddedError();
    const ring: NameKeyring = {
      ...keyring([]).ring,
      currentKeys: async () => {
        throw shredded;
      },
    };
    const failing = await loadNameKeys(USER_A, { enabled: true, keyring: ring });
    expect(failing.failure).toBe(shredded);
    expect(failing.version).toBeNull();
    const loaded = await loadNameKeys(USER_A, { enabled: true, keyring: keyring([v1]).ring });
    expect(loaded.failure).toBeUndefined();
    loaded.release();
    expect((await loadNameKeys(USER_A, { enabled: false })).failure).toBeUndefined();
    resetNameKeysReportsForTests();
  });

  it("forOwner keeps the keys for the same user, and turns them off for another", async () => {
    const { ring } = keyring([v1]);
    const keys = await loadNameKeys(USER_A, { enabled: true, keyring: ring });
    expect(keys.forOwner(USER_A)).toBe(keys);
    const other = keys.forOwner(USER_B);
    expect(other.version).toBeNull();
    expect(other.bidxs("parts.name", "The Planner")).toEqual([]);
    expect(other.sealText(NAME, "x")).toBeNull();
  });

  it("is off, with no AWS call, while sealing is off", async () => {
    const { ring, calls } = keyring([v1]);
    const keys = await loadNameKeys(USER_A, { enabled: false, keyring: ring });
    expect(keys.version).toBeNull();
    expect(keys.openerDeps.enabled).toBe(false);
    expect(calls).toEqual([]);
  });

  it("is off when the keys cannot be had, and says so by code only", async () => {
    const { ring } = keyring([], null);
    const keys = await loadNameKeys(USER_A, { enabled: true, keyring: ring });
    expect(keys.version).toBeNull();
    expect(keys.sealText(NAME, "The Planner")).toBeNull();
    const logged = warn.mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");
    expect(logged).toContain("KeyNotFoundError");
    expect(logged).not.toContain(USER_A);
  });

  describe("keys that could not be had are not off (GOO-1146)", () => {
    // The prompt was opened through the shared keyring, so reading the locked rows as their
    // plaintext would take the plaintext for what the prompt showed.
    const failingRing = (err: Error): NameKeyring => ({
      currentKeys: async () => {
        throw err;
      },
      liveVersions: async () => [],
      keysFor: async () => {
        throw err;
      },
    });

    it("a plain read still falls back to the plaintext", async () => {
      const keys = await loadNameKeys(USER_A, { enabled: true, keyring: failingRing(new Error("ETIMEDOUT")) });
      const sealed = sealText(v1, NAME, "The Critic");
      const opener = await openerFor(USER_A, [sealed], keys.openerDeps);
      expect(opener.text(NAME, sealed, "plain")).toBe("plain");
    });

    it("a strict read retries a failure that may pass", async () => {
      const keys = await loadNameKeys(USER_A, { enabled: true, keyring: failingRing(new Error("ETIMEDOUT")) });
      const sealed = sealText(v1, NAME, "The Critic");
      await expect(openerFor(USER_A, [sealed], { ...keys.openerDeps, strictKeys: true })).rejects.toBeInstanceOf(
        SealingKeysUnavailableError,
      );
    });

    it("a strict read fails closed on one that will not, counting the row unopened", async () => {
      const keys = await loadNameKeys(USER_A, { enabled: true, keyring: failingRing(new KeyNotFoundError(null)) });
      const sealed = sealText(v1, NAME, "The Critic");
      const opener = await openerFor(USER_A, [sealed], { ...keys.openerDeps, strictKeys: true });
      expect(opener.text(NAME, sealed, "plain")).toBe("plain");
      expect(opener.unopened).toBe(1);
    });

    it("another owner's keys are still off", async () => {
      const keys = await loadNameKeys(USER_A, { enabled: true, keyring: failingRing(new Error("ETIMEDOUT")) });
      expect(keys.forOwner(USER_B).openerDeps.enabled).toBe(false);
    });
  });
});
