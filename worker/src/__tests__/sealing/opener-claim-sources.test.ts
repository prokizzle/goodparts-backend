import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyNotFoundError } from "../../crypto/errors.ts";
import { sealText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { loadNameKeys, type NameKeyring, resetNameKeysReportsForTests } from "../../sealing/name-keys.ts";
import { openerFor, resetOpenerReportsForTests, SealingKeysUnavailableError } from "../../sealing/opener.ts";
import { preloadedOpenerDeps } from "../../sealing/preload.ts";
import { isTainted, withTaintScope } from "../../sealing/taint.ts";
import { FIXED_DEK, USER_A, USER_B } from "../crypto/fakes.ts";

/**
 * GOO-1158 (decision 031): between a claim and its rekey, a listed row holds sealed values under
 * its source's key (GOO-1154). The opener tries each listed claim source's key after the user's
 * own, so an in-sync claimed value opens to its plaintext and marks no taint; a divergent one
 * still marks, and a value no listed key sealed still does not open. USER_A is the claimer,
 * USER_B the claimed anonymous account. Synthetic text only.
 */

const SUMMARY = { table: "entries", column: "summary" } as const;
const OTHER = "c0ffee00-0000-4000-8000-000000001158";

let dest: KeySet;
let source: KeySet;
let stranger: KeySet;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  dest = KeySet.fromDek(FIXED_DEK, USER_A, 1);
  source = KeySet.fromDek(FIXED_DEK, USER_B, 1);
  stranger = KeySet.fromDek(FIXED_DEK, OTHER, 1);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  resetOpenerReportsForTests();
  resetNameKeysReportsForTests();
});
afterEach(() => warn.mockRestore());

function keysFor(sets: KeySet[]) {
  return async (userId: string, version: number) => {
    const found = sets.find((k) => k.userId === userId && k.version === version);
    if (!found) throw new KeyNotFoundError(version);
    return found;
  };
}

/** Read `sealed` against `plain` in a fresh taint scope: the value, and whether it marked. */
async function readIn(deps: Parameters<typeof openerFor>[2], sealed: Uint8Array, plain: string | null) {
  return withTaintScope(async () => {
    const opener = await openerFor(USER_A, [sealed], deps);
    return { value: opener.text(SUMMARY, sealed, plain), tainted: isTainted(), unopened: opener.unopened };
  });
}

describe("openerFor with listed claim sources", () => {
  it("opens an in-sync value under the source's key and marks no taint", async () => {
    const sealed = sealText(source, SUMMARY, "a synthetic summary");

    const read = await readIn({ enabled: true, keysFor: keysFor([dest, source]), claimSources: [USER_B] }, sealed, "a synthetic summary");

    expect(read).toEqual({ value: "a synthetic summary", tainted: false, unopened: 0 });
    expect(warn).not.toHaveBeenCalled();
  });

  it("still marks a value the source's key opens to something the plaintext does not hold", async () => {
    const sealed = sealText(source, SUMMARY, "a sealed-only summary");

    const read = await readIn({ enabled: true, keysFor: keysFor([dest, source]), claimSources: [USER_B] }, sealed, null);

    expect(read).toMatchObject({ value: "a sealed-only summary", tainted: true });
  });

  it("opens the destination's own values first, as before", async () => {
    const sealed = sealText(dest, SUMMARY, "the claimer's summary");

    const read = await readIn({ enabled: true, keysFor: keysFor([dest, source]), claimSources: [USER_B] }, sealed, "the claimer's summary");

    expect(read).toEqual({ value: "the claimer's summary", tainted: false, unopened: 0 });
  });

  it("never opens a value sealed by an account that is not a listed source", async () => {
    const sealed = sealText(stranger, SUMMARY, "a decoy");

    const read = await readIn(
      { enabled: true, keysFor: keysFor([dest, source, stranger]), claimSources: [USER_B] },
      sealed,
      "a plain summary",
    );

    expect(read).toEqual({ value: "a plain summary", tainted: true, unopened: 1 });
  });

  it("without the sources, the claimed value does not open and marks, as before this change", async () => {
    const sealed = sealText(source, SUMMARY, "a synthetic summary");

    const read = await readIn({ enabled: true, keysFor: keysFor([dest, source]) }, sealed, "a synthetic summary");

    expect(read).toEqual({ value: "a synthetic summary", tainted: true, unopened: 1 });
  });

  it("reads the sources itself when given a reader, and skips one with no key without throwing, even strict", async () => {
    const sealed = sealText(source, SUMMARY, "a synthetic summary");
    const readClaimSources = vi.fn(async () => [OTHER, USER_B]);

    const read = await readIn(
      { enabled: true, strictKeys: true, keysFor: keysFor([dest, source]), readClaimSources },
      sealed,
      "a synthetic summary",
    );

    expect(readClaimSources).toHaveBeenCalledWith(USER_A);
    expect(read).toEqual({ value: "a synthetic summary", tainted: false, unopened: 0 });
  });

  it("a failed read of the sources reads as none", async () => {
    const sealed = sealText(source, SUMMARY, "a synthetic summary");
    const readClaimSources = vi.fn(async () => {
      throw new Error("db down");
    });

    const read = await readIn({ enabled: true, keysFor: keysFor([dest, source]), readClaimSources }, sealed, "a synthetic summary");

    expect(read).toMatchObject({ value: "a synthetic summary", tainted: true });
  });
});

describe("preloadedOpenerDeps with listed claim sources", () => {
  it("copies the sources' keys at the probed versions before the lock, and zeroes them on release", async () => {
    const sealed = sealText(source, SUMMARY, "a synthetic summary");
    const deps = await preloadedOpenerDeps(USER_A, ["entries"], { enabled: true, keysFor: keysFor([dest, source]) }, async () => [1], async () => [
      USER_B,
    ]);

    expect(deps.claimSources).toEqual([USER_B]);
    const read = await readIn(deps, sealed, "a synthetic summary");
    expect(read).toEqual({ value: "a synthetic summary", tainted: false, unopened: 0 });
    // The copies, not the keyring's sets.
    deps.release();
    expect(source.destroyed).toBe(false);
    await expect(deps.keysFor!(USER_B, 1)).rejects.toThrow();
  });

  it("takes no sources when keysFor is injected and no reader is", async () => {
    const deps = await preloadedOpenerDeps(USER_A, ["entries"], { enabled: true, keysFor: keysFor([dest]) }, async () => [1]);

    expect(deps.claimSources).toEqual([]);
    deps.release();
  });
});

describe("loadNameKeys with listed claim sources", () => {
  const ring = (sets: KeySet[]): NameKeyring => ({
    currentKeys: async (userId) => sets.find((k) => k.userId === userId)!,
    liveVersions: async (userId) => sets.filter((k) => k.userId === userId).map((k) => k.version),
    keysFor: keysFor(sets),
  });

  it("serves copies of the sources' live keys to its opener, zeroed on release", async () => {
    const sealed = sealText(source, SUMMARY, "a synthetic summary");
    const keys = await loadNameKeys(USER_A, { enabled: true, keyring: ring([dest, source]), readClaimSources: async () => [USER_B] });

    const read = await readIn(keys.openerDeps, sealed, "a synthetic summary");

    expect(read).toEqual({ value: "a synthetic summary", tainted: false, unopened: 0 });
    // New values still seal under the claimer's own current key.
    expect(keys.version).toBe(1);
    keys.release();
    expect(source.destroyed).toBe(false);
    await expect(keys.openerDeps.keysFor!(USER_B, 1)).rejects.toThrow();
  });

  it("leaves out a source whose keys cannot be had", async () => {
    const keys = await loadNameKeys(USER_A, { enabled: true, keyring: ring([dest]), readClaimSources: async () => [USER_B] });

    expect(keys.version).toBe(1);
    expect(keys.openerDeps.claimSources).toEqual([USER_B]);
    await expect(keys.openerDeps.keysFor!(USER_B, 1)).rejects.toThrow();
    keys.release();
  });
});

describe("a source key that fails for a reason that may pass", () => {
  const timeout = () => new Error("connect ETIMEDOUT");
  /** keysFor over `sets`, except USER_B's `downVersion`, which fails as a network fault does. */
  const sourceDown =
    (sets: KeySet[], downVersion = 1) =>
    async (userId: string, version: number) => {
      if (userId === USER_B && version === downVersion) throw timeout();
      return keysFor(sets)(userId, version);
    };
  const PLAIN = "a synthetic summary";

  it("openerFor: a strict read throws, as it does for the user's own key", async () => {
    const sealed = sealText(source, SUMMARY, PLAIN);
    await expect(
      readIn({ enabled: true, strictKeys: true, keysFor: sourceDown([dest]), claimSources: [USER_B] }, sealed, PLAIN),
    ).rejects.toBeInstanceOf(SealingKeysUnavailableError);
  });

  it("openerFor: a lax read falls back and marks, as before", async () => {
    const sealed = sealText(source, SUMMARY, PLAIN);
    const read = await readIn({ enabled: true, keysFor: sourceDown([dest]), claimSources: [USER_B] }, sealed, PLAIN);
    expect(read).toEqual({ value: PLAIN, tainted: true, unopened: 1 });
  });

  it("openerFor: a strict read throws when the sources themselves cannot be read", async () => {
    const sealed = sealText(source, SUMMARY, PLAIN);
    const readClaimSources = async () => {
      throw timeout();
    };
    await expect(
      readIn({ enabled: true, strictKeys: true, keysFor: keysFor([dest, source]), readClaimSources }, sealed, PLAIN),
    ).rejects.toBeInstanceOf(SealingKeysUnavailableError);
  });

  it("loadNameKeys: one version's failure leaves the others to load, and reaches a strict read of its values", async () => {
    const sourceV2 = KeySet.fromDek(FIXED_DEK, USER_B, 2);
    const ring: NameKeyring = {
      currentKeys: async () => dest,
      liveVersions: async (userId) => (userId === USER_B ? [2, 1] : [1]),
      keysFor: sourceDown([dest, source, sourceV2], 2),
    };
    const keys = await loadNameKeys(USER_A, { enabled: true, keyring: ring, readClaimSources: async () => [USER_B] });
    try {
      const underV1 = sealText(source, SUMMARY, PLAIN);
      expect(await readIn(keys.openerDeps, underV1, PLAIN)).toEqual({ value: PLAIN, tainted: false, unopened: 0 });
      const underV2 = sealText(sourceV2, SUMMARY, PLAIN);
      await expect(readIn({ ...keys.openerDeps, strictKeys: true }, underV2, PLAIN)).rejects.toBeInstanceOf(
        SealingKeysUnavailableError,
      );
    } finally {
      keys.release();
    }
  });

  it("preloadedOpenerDeps: the failure reaches a strict read; a lax one falls back and marks", async () => {
    const deps = await preloadedOpenerDeps(USER_A, ["entries"], { enabled: true, keysFor: sourceDown([dest]) }, async () => [1], async () => [
      USER_B,
    ]);
    try {
      const sealed = sealText(source, SUMMARY, PLAIN);
      await expect(readIn({ ...deps, strictKeys: true }, sealed, PLAIN)).rejects.toBeInstanceOf(SealingKeysUnavailableError);
      expect(await readIn(deps, sealed, PLAIN)).toEqual({ value: PLAIN, tainted: true, unopened: 1 });
    } finally {
      deps.release();
    }
  });

  it("preloadedOpenerDeps: a source with no key at a version still falls back, strict or not", async () => {
    const deps = await preloadedOpenerDeps(USER_A, ["entries"], { enabled: true, keysFor: keysFor([dest]) }, async () => [1], async () => [
      USER_B,
    ]);
    try {
      const sealed = sealText(source, SUMMARY, PLAIN);
      expect(await readIn({ ...deps, strictKeys: true }, sealed, PLAIN)).toEqual({ value: PLAIN, tainted: true, unopened: 1 });
    } finally {
      deps.release();
    }
  });
});
