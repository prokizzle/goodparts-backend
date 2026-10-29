import { describe, expect, it } from "vitest";
import { KeyNotFoundError, KeyRotationConflictError, KeyShreddedError } from "../../crypto/errors.ts";
import { openText, sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { FakeKeyStore, FakeKms, USER_A } from "./fakes.ts";

/**
 * GOO-1136: a rotation adds a version and makes it current; a retirement removes an old wrap. Two
 * key versions throughout. Synthetic ids and values only.
 */

const CTX = { table: "entries", column: "transcript" };

function setup() {
  const kms = new FakeKms();
  const store = new FakeKeyStore();
  return { kms, store, keyring: new Keyring({ kms, store }) };
}

describe("Keyring.rotate", () => {
  it("adds version 2 as current and keeps version 1 open", async () => {
    const { keyring, kms, store } = setup();
    const v1 = await keyring.currentKeys(USER_A);
    const sealed = sealText(v1, CTX, "a synthetic take");

    await expect(keyring.rotate(USER_A, 1)).resolves.toBe(2);

    expect(store.records.get(USER_A)?.currentVersion).toBe(2);
    expect((await keyring.currentKeys(USER_A)).version).toBe(2);
    expect(await keyring.liveVersions(USER_A)).toEqual([2, 1]);
    expect(openText(await keyring.keysFor(USER_A, 1), CTX, sealed)).toBe("a synthetic take");
    // The new DEK's plaintext is never used: it is zeroed, and callers unwrap the stored blob.
    expect(kms.issuedPlaintexts.at(-1)?.every((b) => b === 0)).toBe(true);
  });

  it("is safe to run again for the same version: no second write", async () => {
    const { keyring, store } = setup();
    await keyring.currentKeys(USER_A);
    await keyring.rotate(USER_A, 1);
    await expect(keyring.rotate(USER_A, 1)).resolves.toBe(2);
    expect(store.addVersionCalls).toBe(1);
  });

  it("refuses a rotation from a version the record is not on", async () => {
    const { keyring } = setup();
    await keyring.currentKeys(USER_A);
    await keyring.rotate(USER_A, 1);
    await keyring.rotate(USER_A, 2);
    await expect(keyring.rotate(USER_A, 1)).rejects.toBeInstanceOf(KeyRotationConflictError);
  });

  it("refuses when another rotation wins between the read and the write", async () => {
    const { keyring, store } = setup();
    await keyring.currentKeys(USER_A);
    const add = store.addVersion.bind(store);
    store.addVersion = async (userId, from, to, wrapped) => {
      // Another writer moves the record on first, with its own wrap for 2, then to 3.
      await add(userId, from, to, wrapped);
      await add(userId, to, to + 1, wrapped);
      return false;
    };
    await expect(keyring.rotate(USER_A, 1)).rejects.toBeInstanceOf(KeyRotationConflictError);
  });

  it("never creates a user's first key, and never rotates a tombstone", async () => {
    const { keyring, store, kms } = setup();
    await expect(keyring.rotate(USER_A, 1)).rejects.toBeInstanceOf(KeyNotFoundError);
    expect(kms.generateCalls).toBe(0);
    await store.markDeleted(USER_A);
    await expect(keyring.rotate(USER_A, 1)).rejects.toBeInstanceOf(KeyShreddedError);
    expect(kms.generateCalls).toBe(0);
  });
});

describe("Keyring.retire", () => {
  it("removes the old wrap, and the old version stops opening", async () => {
    const { keyring, store } = setup();
    await keyring.currentKeys(USER_A);
    await keyring.keysFor(USER_A, 1);
    await keyring.rotate(USER_A, 1);

    await keyring.retire(USER_A, 1);

    expect(store.records.get(USER_A)?.wrappedDeks.has(1)).toBe(false);
    expect(await keyring.liveVersions(USER_A)).toEqual([2]);
    await expect(keyring.keysFor(USER_A, 1)).rejects.toBeInstanceOf(KeyNotFoundError);
  });

  it("refuses the current version and changes nothing", async () => {
    const { keyring, store } = setup();
    await keyring.currentKeys(USER_A);
    await keyring.rotate(USER_A, 1);
    await expect(keyring.retire(USER_A, 2)).rejects.toBeInstanceOf(KeyRotationConflictError);
    expect(store.records.get(USER_A)?.wrappedDeks.has(2)).toBe(true);
  });

  it("refuses on a tombstone", async () => {
    const { keyring, store } = setup();
    await keyring.currentKeys(USER_A);
    await keyring.rotate(USER_A, 1);
    await store.markDeleted(USER_A);
    await expect(keyring.retire(USER_A, 1)).rejects.toBeInstanceOf(KeyShreddedError);
  });
});

describe("Keyring.refresh", () => {
  it("sees another process's rotation only after refresh", async () => {
    const kms = new FakeKms();
    const store = new FakeKeyStore();
    const here = new Keyring({ kms, store });
    const there = new Keyring({ kms, store });
    await here.currentKeys(USER_A);
    expect(await here.liveVersions(USER_A)).toEqual([1]);
    await there.rotate(USER_A, 1);

    expect((await here.currentKeys(USER_A)).version).toBe(1);
    expect(await here.liveVersions(USER_A)).toEqual([1]);

    here.refresh(USER_A);
    expect((await here.currentKeys(USER_A)).version).toBe(2);
    expect(await here.liveVersions(USER_A)).toEqual([2, 1]);
  });
});
