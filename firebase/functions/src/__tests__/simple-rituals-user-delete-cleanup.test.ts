import { getFirestore } from "firebase-admin/firestore";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deleteUserFirestoreNamespaces,
  handleDeletedUserCleanup,
  simpleRitualsCleanupDeletedUser,
} from "../simple-rituals-user-delete-cleanup";

describe("deleteUserFirestoreNamespaces", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("recursively deletes the entire users/{uid} Firestore subtree", async () => {
    const firestore = getFirestore();

    await deleteUserFirestoreNamespaces("alice");

    expect(firestore.doc).toHaveBeenCalledWith("users/alice");
    expect(firestore.recursiveDelete).toHaveBeenCalledWith({ path: "users/alice" });
  });
});

describe("handleDeletedUserCleanup", () => {
  it("cleans up the deleted user's Firestore data", async () => {
    const cleanup = vi.fn().mockResolvedValue(undefined);

    await handleDeletedUserCleanup({ uid: "alice" }, cleanup);

    expect(cleanup).toHaveBeenCalledWith("alice");
  });
});

describe("simpleRitualsCleanupDeletedUser", () => {
  it("passes the auth event uid into the cleanup path", async () => {
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const invokeTrigger = simpleRitualsCleanupDeletedUser as unknown as (
      event: { data: { uid: string } },
      injectedCleanup: (uid: string) => Promise<void>,
    ) => Promise<void>;

    await invokeTrigger({ data: { uid: "alice" } }, cleanup);

    expect(cleanup).toHaveBeenCalledWith("alice");
  });
});
