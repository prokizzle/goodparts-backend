import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { onUserDeleted } from "firebase-functions/v2/identity";

if (getApps().length === 0) {
  initializeApp();
}

interface DeletedUserEventData {
  uid: string;
}

/**
 * Remove everything under users/{uid}, including paths the owning client can
 * read but cannot delete, plus the server-only namespaces the client cannot
 * read or write through Firestore rules.
 */
export async function deleteUserFirestoreNamespaces(
  uid: string,
  firestore = getFirestore(),
): Promise<void> {
  await firestore.recursiveDelete(firestore.doc(`users/${uid}`));
}

export async function handleDeletedUserCleanup(
  user: DeletedUserEventData,
  cleanup: (uid: string) => Promise<void> = deleteUserFirestoreNamespaces,
): Promise<void> {
  if (!user.uid) {
    throw new Error("Deleted user cleanup event is missing a uid");
  }
  await cleanup(user.uid);
}

export async function runDeletedUserCleanupTrigger(
  event: { data: DeletedUserEventData },
  cleanup: (uid: string) => Promise<void> = deleteUserFirestoreNamespaces,
): Promise<void> {
  await handleDeletedUserCleanup(event.data, cleanup);
}

export const simpleRitualsCleanupDeletedUser = onUserDeleted(
  {
    // Account deletion already runs in the app, but Firestore rules rightly keep
    // server-only namespaces closed to clients. The auth-delete trigger finishes
    // the job after deleteUser succeeds, for every provider and every old build.
    // recursiveDelete is idempotent, so a transient failure must retry rather than
    // permanently acknowledging the auth-delete event with data still behind.
    region: "us-central1",
    timeoutSeconds: 540,
    maxInstances: 5,
    retry: true,
  },
  runDeletedUserCleanupTrigger,
);
