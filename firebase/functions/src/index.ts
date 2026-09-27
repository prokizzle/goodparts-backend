// The simplerituals codebase deploys two account-deletion functions: the shipped app's
// revoke endpoint and the auth-delete Firestore cleanup trigger. Export names are the
// deployed function ids: see README.md before adding, renaming or removing one here.
export { simpleRitualsAppleRevoke } from "./simple-rituals-apple-revoke";
export { simpleRitualsCleanupDeletedUser } from "./simple-rituals-user-delete-cleanup";
