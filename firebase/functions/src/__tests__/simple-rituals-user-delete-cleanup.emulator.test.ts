import * as fs from "node:fs";
import * as path from "node:path";
import {
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const describeWithFirestoreEmulator = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip;
const firestoreProjectId = process.env.GCLOUD_PROJECT || "demo-goodparts";

describeWithFirestoreEmulator("Simple Rituals deleted-user Firestore cleanup", () => {
  let testEnv: RulesTestEnvironment;
  let adminModule: typeof import("firebase-admin");
  let deleteUserFirestoreNamespaces: typeof import("../simple-rituals-user-delete-cleanup").deleteUserFirestoreNamespaces;

  beforeAll(async () => {
    vi.doUnmock("firebase-admin");
    vi.resetModules();
    adminModule = await import("firebase-admin");
    ({ deleteUserFirestoreNamespaces } = await import("../simple-rituals-user-delete-cleanup"));
    testEnv = await initializeTestEnvironment({
      projectId: firestoreProjectId,
      firestore: {
        rules: fs.readFileSync(path.resolve(process.cwd(), "../firestore.rules"), "utf8"),
      },
    });
  });

  afterEach(async () => {
    await testEnv.clearFirestore();
  });

  afterAll(async () => {
    await testEnv.cleanup();
  });

  it("removes the deleted user's client and server-only namespaces without touching other users", async () => {
    const aliceDocuments = [
      "users/alice/rituals/morning-1",
      "users/alice/completions/2026-09-21_morning",
      "users/alice/profile/data",
      "users/alice/installations/device-1",
      "users/alice/rateLimits/entries",
      "users/alice/rcWebhookEvents/evt_1",
      "users/alice/digests/2026-09-14",
      "users/alice/digest/meta",
      "users/alice/digest/meta/alerts/alert-1",
      "users/alice/digest/meta/summaries/2026-09-14",
      "users/alice/refinements/proposal-1",
      "users/alice/refinements/proposal-1/audit/step-1",
      "users/alice/kbRejections/merge_part-a_part-b",
    ];

    for (const documentPath of aliceDocuments) {
      await seedFirestore(documentPath, { seeded: true });
    }
    await seedFirestore("users/bob/rateLimits/entries", { seeded: true });
    await expect(documentExists("users/alice/rateLimits/entries")).resolves.toBe(true);
    await expect(documentExists("users/bob/rateLimits/entries")).resolves.toBe(true);

    await deleteUserFirestoreNamespaces("alice", adminModule.firestore());
    // Retries after a partially-observed deletion event must stay a no-op.
    await deleteUserFirestoreNamespaces("alice", adminModule.firestore());

    for (const documentPath of aliceDocuments) {
      await expect(documentExists(documentPath)).resolves.toBe(false);
    }
    await expect(documentExists("users/bob/rateLimits/entries")).resolves.toBe(true);
  });

  async function seedFirestore(documentPath: string, data: Record<string, unknown>) {
    await adminModule.firestore().doc(documentPath).set(data);
  }

  async function documentExists(documentPath: string) {
    return (await adminModule.firestore().doc(documentPath).get()).exists;
  }
});
