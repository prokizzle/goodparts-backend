import * as fs from "fs";
import * as path from "path";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  buildInsightFixture,
  buildMalformedInsightFixture,
  buildPartialInsightFixture,
} from "./fixtures/insights";

// `npm test` runs without an emulator and skips this suite. `npm run test:rules` sets
// RULES_EMULATOR_REQUIRED, so there a missing emulator fails the run instead. A skipped
// suite used to pass the previous backend repository's CI while testing nothing (finding F3 in
// apps/simplerituals/docs/security/firestore-rules-audit.md).
if (process.env.RULES_EMULATOR_REQUIRED === "1" && !process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error(
    "test:rules needs the Firestore emulator. Run it through `firebase emulators:exec --only firestore` " +
      "with a demo- project (see backend/firebase/README.md).",
  );
}

const describeWithFirestoreEmulator = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip;
// A demo- project exists only inside the emulator. emulators:exec sets GCLOUD_PROJECT.
const firestoreProjectId = process.env.GCLOUD_PROJECT || "demo-goodparts";

describeWithFirestoreEmulator("firestore security rules", () => {
  let testEnv: RulesTestEnvironment;

  beforeAll(async () => {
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

  it("limits user-scoped documents to their owning user", async () => {
    const aliceDb = testEnv.authenticatedContext("alice").firestore();
    const bobDb = testEnv.authenticatedContext("bob").firestore();
    const anonDb = testEnv.unauthenticatedContext().firestore();

    await assertSucceeds(aliceDb.doc("users/alice/profile/data").set({ displayName: "Alice" }));
    await assertSucceeds(aliceDb.doc("users/alice/profile/data").get());

    await assertFails(bobDb.doc("users/alice/profile/data").get());
    await assertFails(anonDb.doc("users/alice/profile/data").get());
  });

  it("keeps ritual and completion documents scoped to the owning user", async () => {
    await seedFirestore("users/alice/rituals/morning-1", {
      id: "morning-1",
      timeOfDay: "morning",
      position: 0,
    });
    await seedFirestore("users/alice/completions/2026-09-21_morning", {
      dateId: "2026-09-21",
      timeOfDay: "morning",
      completedIds: ["morning-1"],
    });

    const aliceDb = testEnv.authenticatedContext("alice").firestore();
    const bobDb = testEnv.authenticatedContext("bob").firestore();
    const anonDb = testEnv.unauthenticatedContext().firestore();

    // The owning user can read, write and delete their own rituals and completions.
    await assertSucceeds(aliceDb.doc("users/alice/rituals/morning-1").get());
    await assertSucceeds(
      aliceDb
        .doc("users/alice/rituals/morning-1")
        .set({ id: "morning-1", timeOfDay: "morning", position: 0 }),
    );
    await assertSucceeds(aliceDb.doc("users/alice/rituals/morning-1").delete());
    await assertSucceeds(aliceDb.doc("users/alice/completions/2026-09-21_morning").get());
    await assertSucceeds(
      aliceDb.doc("users/alice/completions/2026-09-21_morning").set({
        dateId: "2026-09-21",
        timeOfDay: "morning",
        completedIds: ["morning-1"],
      }),
    );

    // Another signed-in user and an unauthenticated client cannot touch them.
    await assertFails(bobDb.doc("users/alice/rituals/morning-1").get());
    await assertFails(bobDb.doc("users/alice/rituals/morning-1").set({ id: "x" }));
    await assertFails(bobDb.doc("users/alice/completions/2026-09-21_morning").get());
    await assertFails(anonDb.doc("users/alice/rituals/morning-1").get());
    await assertFails(anonDb.doc("users/alice/completions/2026-09-21_morning").get());
  });

  it("blocks clients from setting server-managed profile billing fields", async () => {
    const aliceDb = testEnv.authenticatedContext("alice").firestore();

    // Cannot self-grant a subscription or write a trial counter on create.
    await assertFails(aliceDb.doc("users/alice/profile/data").set({ subscriptionStatus: "active" }));
    await assertFails(aliceDb.doc("users/alice/profile/data").set({ trialEntriesUsed: 0 }));

    // With a server-written profile in place, the client may edit its own fields
    // but cannot change the billing fields in place. Delete followed by create can
    // still clear them: see the next case.
    await seedFirestore("users/alice/profile/data", {
      notificationsEnabled: true,
      subscriptionStatus: "expired",
      trialEntriesUsed: 5,
    });

    await assertSucceeds(aliceDb.doc("users/alice/profile/data").update({ notificationsEnabled: false }));
    await assertFails(aliceDb.doc("users/alice/profile/data").update({ subscriptionStatus: "active" }));
    await assertFails(aliceDb.doc("users/alice/profile/data").update({ trialEntriesUsed: 0 }));
    await assertFails(
      aliceDb.doc("users/alice/profile/data").update({ notificationsEnabled: true, trialEntriesUsed: 0 }),
    );
  });

  it("lets the owner reset the server-managed profile fields by deleting and re-creating the profile", async () => {
    // Account deletion needs profile owner-delete, and create only refuses server-only
    // keys that are present. Together they let the owner drop a trial counter and a
    // subscription status. They cannot grant a subscription this way. This case pins
    // that behavior, so the rules are never again described as a paywall or cost-cap
    // gate, and so nothing that enforces trialEntriesUsed comes back on that premise.
    await seedFirestore("users/alice/profile/data", {
      notificationsEnabled: true,
      subscriptionStatus: "expired",
      trialEntriesUsed: 5,
    });

    const aliceDb = testEnv.authenticatedContext("alice").firestore();
    const aliceProfile = aliceDb.doc("users/alice/profile/data");

    await assertSucceeds(aliceProfile.delete());
    await assertSucceeds(aliceProfile.set({ notificationsEnabled: true }));

    expect(await readWithRulesDisabled("users/alice/profile/data")).toEqual({ notificationsEnabled: true });

    // Re-creating it with a granted status or a chosen counter is still refused.
    await assertSucceeds(aliceProfile.delete());
    await assertFails(aliceProfile.set({ subscriptionStatus: "active" }));
    await assertFails(aliceProfile.set({ trialEntriesUsed: 0 }));
  });

  it("keeps rate limits and webhook dedupe server-only", async () => {
    await seedFirestore("users/alice/rateLimits/entries", { count: 3 });
    await seedFirestore("users/alice/rcWebhookEvents/evt_1", { type: "RENEWAL" });

    const aliceDb = testEnv.authenticatedContext("alice").firestore();

    await assertFails(aliceDb.doc("users/alice/rateLimits/entries").get());
    await assertFails(aliceDb.doc("users/alice/rateLimits/entries").set({ count: 0 }));
    await assertFails(aliceDb.doc("users/alice/rateLimits/entries").delete());
    await assertFails(aliceDb.doc("users/alice/rcWebhookEvents/evt_1").get());
    await assertFails(aliceDb.doc("users/alice/rcWebhookEvents/evt_2").set({ type: "x" }));

    // Nested documents under those collections are the same namespace. The
    // deep matcher must not open a side door around the server-only rules.
    await assertFails(aliceDb.doc("users/alice/rateLimits/entries/nested/child").get());
    await assertFails(aliceDb.doc("users/alice/rateLimits/entries/nested/child").set({ count: 0 }));
    await assertFails(aliceDb.doc("users/alice/rcWebhookEvents/evt_1/nested/child").set({ type: "x" }));
  });

  it("lets the owner delete their profile during account deletion", async () => {
    await seedFirestore("users/alice/profile/data", {
      notificationsEnabled: true,
      subscriptionStatus: "expired",
      trialEntriesUsed: 5,
    });

    const aliceDb = testEnv.authenticatedContext("alice").firestore();
    const bobDb = testEnv.authenticatedContext("bob").firestore();

    await assertFails(bobDb.doc("users/alice/profile/data").delete());
    await assertSucceeds(aliceDb.doc("users/alice/profile/data").delete());
  });

  it("lets the owner, and only the owner, sweep what Simple Rituals account deletion deletes", async () => {
    // Simple Rituals deletes an account from the client: it enumerates these four
    // collections (SUBCOLLECTIONS in apps/simplerituals/src/firebase/dataReset.ts),
    // deletes every document, and only then deletes the auth user. One refused delete
    // stops the sweep with the account half-deleted.
    const sweptSubcollections = ["rituals", "completions", "profile", "installations"];
    const swept = [
      "users/alice/rituals/morning-1",
      "users/alice/completions/2026-09-21_morning",
      "users/alice/profile/data",
      "users/alice/installations/device-1",
    ];
    for (const documentPath of swept) {
      await seedFirestore(documentPath, { seeded: true });
    }
    await seedFirestore("users/alice/rcWebhookEvents/evt_1", { type: "RENEWAL" });
    await seedFirestore("users/alice/rateLimits/entries", { count: 3 });

    const aliceDb = testEnv.authenticatedContext("alice").firestore();
    const bobDb = testEnv.authenticatedContext("bob").firestore();
    const anonDb = testEnv.unauthenticatedContext().firestore();

    // Nobody else can list or delete them.
    for (const subcollection of sweptSubcollections) {
      await assertFails(bobDb.collection(`users/alice/${subcollection}`).get());
      await assertFails(anonDb.collection(`users/alice/${subcollection}`).get());
    }
    for (const documentPath of swept) {
      await assertFails(bobDb.doc(documentPath).delete());
      await assertFails(anonDb.doc(documentPath).delete());
    }

    // The owner sweeps the way the client does: list each collection (getDocs), then
    // delete every document the list returned (deleteDoc). A rules edit that narrowed
    // read to get would refuse the list, after the Apple grant was already revoked.
    const deleted: string[] = [];
    for (const subcollection of sweptSubcollections) {
      const snapshot = await assertSucceeds(aliceDb.collection(`users/alice/${subcollection}`).get());
      for (const listed of snapshot.docs) {
        await assertSucceeds(aliceDb.doc(`users/alice/${subcollection}/${listed.id}`).delete());
        deleted.push(`users/alice/${subcollection}/${listed.id}`);
      }
    }
    expect(deleted).toEqual(swept);

    for (const subcollection of sweptSubcollections) {
      expect(await countWithRulesDisabled(`users/alice/${subcollection}`)).toBe(0);
    }

    // The server-only namespaces stay closed to every client, the owner included.
    await assertFails(aliceDb.doc("users/alice/rcWebhookEvents/evt_1").delete());
    await assertFails(aliceDb.doc("users/alice/rateLimits/entries").delete());
  });

  it("lets users read insights and only toggle isRead", async () => {
    await seedFirestore("users/alice/insights/weekly", buildInsightFixture());

    const aliceDb = testEnv.authenticatedContext("alice").firestore();
    const bobDb = testEnv.authenticatedContext("bob").firestore();

    await assertSucceeds(aliceDb.doc("users/alice/insights/weekly").get());
    await assertSucceeds(aliceDb.doc("users/alice/insights/weekly").update({ isRead: true }));

    await assertFails(aliceDb.doc("users/alice/insights/weekly").update({ title: "Changed" }));
    await assertFails(aliceDb.doc("users/alice/insights/new").set({ isRead: true }));
    await assertFails(bobDb.doc("users/alice/insights/weekly").update({ isRead: false }));
  });

  it("keeps insight lifecycle and payload server-owned", async () => {
    await seedFirestore("users/alice/insights/weekly", buildInsightFixture());

    const aliceDb = testEnv.authenticatedContext("alice").firestore();
    const aliceInsight = aliceDb.doc("users/alice/insights/weekly");

    await expectPermissionDenied(aliceInsight.update({ isRead: "true" }));
    await expectPermissionDenied(aliceInsight.update({ isRead: null }));
    await expectPermissionDenied(aliceInsight.update({ isRead: 123 }));
    await expectPermissionDenied(aliceInsight.update({ isRead: true, priority: 5 }));
    await expectPermissionDenied(aliceInsight.update({ isRead: true, priority: "high" }));
    await expectPermissionDenied(aliceInsight.delete());
    await expectPermissionDenied(aliceDb.doc("users/alice/insights/new").set(buildInsightFixture()));
    await expectPermissionDenied(
      aliceDb.doc("users/alice/insights/partial").set(buildPartialInsightFixture()),
    );
    await expectPermissionDenied(
      aliceDb.doc("users/alice/insights/malformed").set(buildMalformedInsightFixture()),
    );
  });

  it("allows authenticated reads but not client writes to shared content", async () => {
    await seedFirestore("meditations/grounding", { title: "Grounding" });

    const aliceDb = testEnv.authenticatedContext("alice").firestore();
    const anonDb = testEnv.unauthenticatedContext().firestore();

    await assertSucceeds(aliceDb.doc("meditations/grounding").get());

    await assertFails(anonDb.doc("meditations/grounding").get());
    await assertFails(aliceDb.doc("meditations/grounding").set({ title: "Changed" }));
  });

  it("keeps partsKnowledgeBase server-only", async () => {
    await seedFirestore("partsKnowledgeBase/kb-1", { text: "server corpus" });

    const aliceDb = testEnv.authenticatedContext("alice").firestore();

    await assertFails(aliceDb.doc("partsKnowledgeBase/kb-1").get());
    await assertFails(aliceDb.doc("partsKnowledgeBase/kb-2").set({ text: "client write" }));
  });

  it("keeps nested parts and persons scoped to the owning user", async () => {
    await seedFirestore("users/alice/entries/entry-1/parts/part-1", {
      partId: "part-1",
      name: "Inner Critic",
      createdAt: new Date("2026-05-24T12:00:00Z"),
    });
    await seedFirestore("users/alice/entries/entry-1/persons/person-1", {
      personId: "person-1",
      name: "Mom",
      createdAt: new Date("2026-05-24T12:00:00Z"),
    });

    const aliceDb = testEnv.authenticatedContext("alice").firestore();
    const bobDb = testEnv.authenticatedContext("bob").firestore();
    const anonDb = testEnv.unauthenticatedContext().firestore();

    await assertSucceeds(aliceDb.doc("users/alice/entries/entry-1/parts/part-1").get());
    await assertSucceeds(aliceDb.doc("users/alice/entries/entry-1/persons/person-1").get());

    await assertFails(bobDb.doc("users/alice/entries/entry-1/parts/part-1").get());
    await assertFails(bobDb.doc("users/alice/entries/entry-1/persons/person-1").get());
    await assertFails(bobDb.doc("users/alice/entries/entry-1/parts/bob-write").set({ partId: "part-2" }));
    await assertFails(bobDb.doc("users/alice/entries/entry-1/persons/bob-write").set({ personId: "person-2" }));

    await assertFails(anonDb.doc("users/alice/entries/entry-1/parts/part-1").get());
    await assertFails(anonDb.doc("users/alice/entries/entry-1/persons/person-1").get());
  });

  it("does not authorize client collection group reads for parts or persons", async () => {
    await seedFirestore("users/alice/entries/entry-1/parts/part-1", {
      partId: "part-1",
      name: "Inner Critic",
      createdAt: new Date("2026-05-24T12:00:00Z"),
    });
    await seedFirestore("users/alice/entries/entry-1/persons/person-1", {
      personId: "person-1",
      name: "Mom",
      createdAt: new Date("2026-05-24T12:00:00Z"),
    });

    const aliceDb = testEnv.authenticatedContext("alice").firestore();

    await expectPermissionDenied(aliceDb.collectionGroup("parts").where("partId", "==", "part-1").get());
    await expectPermissionDenied(aliceDb.collectionGroup("persons").where("personId", "==", "person-1").get());
  });

  it("keeps server-generated digests owner-readable and client-unwritable", async () => {
    // digests/{weekId} (weekly-digest) and digest/meta/{alerts,summaries}
    // (digest-paths) are Admin SDK output. A client write there would forge a
    // generated insight, so the generic user matchers must not reach them.
    await seedFirestore("users/alice/digests/2026-09-14", {
      entriesCount: 4,
      moodTrend: "declining",
      summary: "A steady week.",
    });
    await seedFirestore("users/alice/digest/meta", { lastRunAt: new Date("2026-09-14T09:00:00Z") });
    await seedFirestore("users/alice/digest/meta/alerts/alert-1", { kind: "moodDrop" });
    await seedFirestore("users/alice/digest/meta/summaries/2026-09-14", { text: "Summary." });

    const aliceDb = testEnv.authenticatedContext("alice").firestore();
    const bobDb = testEnv.authenticatedContext("bob").firestore();
    const anonDb = testEnv.unauthenticatedContext().firestore();

    // The owner reads their own digests.
    await assertSucceeds(aliceDb.doc("users/alice/digests/2026-09-14").get());
    await assertSucceeds(aliceDb.doc("users/alice/digest/meta").get());
    await assertSucceeds(aliceDb.doc("users/alice/digest/meta/alerts/alert-1").get());
    await assertSucceeds(aliceDb.doc("users/alice/digest/meta/summaries/2026-09-14").get());

    // The owner cannot write, update or delete any of them.
    await expectPermissionDenied(
      aliceDb.doc("users/alice/digests/2026-09-14").set({ moodTrend: "improving" }),
    );
    await expectPermissionDenied(
      aliceDb.doc("users/alice/digests/2026-09-21").set({ summary: "Forged." }),
    );
    await expectPermissionDenied(
      aliceDb.doc("users/alice/digests/2026-09-14").update({ moodTrend: "improving" }),
    );
    await expectPermissionDenied(aliceDb.doc("users/alice/digests/2026-09-14").delete());
    await expectPermissionDenied(aliceDb.doc("users/alice/digest/meta").set({ lastRunAt: null }));
    await expectPermissionDenied(
      aliceDb.doc("users/alice/digest/meta/alerts/alert-2").set({ kind: "forged" }),
    );
    await expectPermissionDenied(
      aliceDb.doc("users/alice/digest/meta/summaries/2026-09-14").update({ text: "Forged." }),
    );
    await expectPermissionDenied(aliceDb.doc("users/alice/digest/meta/alerts/alert-1").delete());

    // Other users and anonymous clients see nothing at all.
    await assertFails(bobDb.doc("users/alice/digests/2026-09-14").get());
    await assertFails(bobDb.doc("users/alice/digest/meta/alerts/alert-1").get());
    await assertFails(anonDb.doc("users/alice/digests/2026-09-14").get());
    await assertFails(anonDb.doc("users/alice/digest/meta/summaries/2026-09-14").get());
  });

  it("keeps refinement proposals owner-readable and client-unwritable", async () => {
    // refine-entry-parts writes users/{uid}/refinements/{proposalId} with the
    // Admin SDK, and confirmRefinementProposal treats a pending doc there as a
    // trusted model-generated proposal: it merges/reclassifies parts and writes
    // the server-only partsKnowledgeBase from it. A client write would forge
    // that proposal, so the generic user matchers must not reach the path.
    await seedFirestore("users/alice/refinements/proposal-1", {
      type: "merge",
      status: "pending",
      sourcePartId: "part-a",
      targetPartId: "part-b",
    });
    await seedFirestore("users/alice/refinements/proposal-1/audit/step-1", { at: "created" });

    const aliceDb = testEnv.authenticatedContext("alice").firestore();
    const bobDb = testEnv.authenticatedContext("bob").firestore();
    const anonDb = testEnv.unauthenticatedContext().firestore();

    // The owner may read their own proposals (the app surfaces them).
    await assertSucceeds(aliceDb.doc("users/alice/refinements/proposal-1").get());
    await assertSucceeds(aliceDb.doc("users/alice/refinements/proposal-1/audit/step-1").get());

    // The owner cannot forge, advance or delete one — that is the callable's job.
    await expectPermissionDenied(
      aliceDb.doc("users/alice/refinements/forged").set({
        type: "merge",
        status: "pending",
        sourcePartId: "part-a",
        targetPartId: "part-b",
      }),
    );
    await expectPermissionDenied(
      aliceDb.doc("users/alice/refinements/proposal-1").update({ status: "accepted" }),
    );
    await expectPermissionDenied(aliceDb.doc("users/alice/refinements/proposal-1").delete());
    await expectPermissionDenied(
      aliceDb.doc("users/alice/refinements/proposal-1/audit/step-2").set({ at: "forged" }),
    );

    // Other users and anonymous clients see nothing at all.
    await assertFails(bobDb.doc("users/alice/refinements/proposal-1").get());
    await assertFails(anonDb.doc("users/alice/refinements/proposal-1").get());
  });

  it("keeps the knowledge-base rejection ledger server-only", async () => {
    // kbRejections suppresses re-proposing a dismissed merge/reclassification.
    // No client reads or writes it; a client write would silence or re-enable
    // proposals behind the callable's back.
    await seedFirestore("users/alice/kbRejections/merge_part-a_part-b", {
      rejectedAt: new Date("2026-09-14T09:00:00Z"),
    });

    const aliceDb = testEnv.authenticatedContext("alice").firestore();
    const anonDb = testEnv.unauthenticatedContext().firestore();

    await expectPermissionDenied(
      aliceDb.doc("users/alice/kbRejections/merge_part-a_part-b").get(),
    );
    await expectPermissionDenied(
      aliceDb.doc("users/alice/kbRejections/merge_part-a_part-b").delete(),
    );
    await expectPermissionDenied(
      aliceDb.doc("users/alice/kbRejections/forged").set({ rejectedAt: null }),
    );
    await assertFails(anonDb.doc("users/alice/kbRejections/merge_part-a_part-b").get());
  });

  async function seedFirestore(documentPath: string, data: Record<string, unknown>) {
    await testEnv.withSecurityRulesDisabled(async context => {
      await context.firestore().doc(documentPath).set(data);
    });
  }

  // withSecurityRulesDisabled resolves to void, so the value leaves through a local.
  async function readWithRulesDisabled(documentPath: string) {
    let data: Record<string, unknown> | undefined;
    await testEnv.withSecurityRulesDisabled(async context => {
      data = (await context.firestore().doc(documentPath).get()).data();
    });
    return data;
  }

  async function countWithRulesDisabled(collectionPath: string) {
    let size = -1;
    await testEnv.withSecurityRulesDisabled(async context => {
      size = (await context.firestore().collection(collectionPath).get()).size;
    });
    return size;
  }

  async function expectPermissionDenied(operation: Promise<unknown>) {
    await expect(operation).rejects.toMatchObject({ code: "permission-denied" });
  }
});
