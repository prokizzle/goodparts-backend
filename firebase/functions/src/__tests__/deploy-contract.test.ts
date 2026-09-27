import { describe, expect, it, vi } from "vitest";

// The shared setup swaps onRequest and defineSecret for pass-throughs. This file needs
// the real SDK, because the endpoint it builds is what `firebase deploy` reads.
vi.unmock("firebase-functions/v2/https");
vi.unmock("firebase-functions/v2/identity");
vi.unmock("firebase-functions/params");

import * as codebase from "../index";

// Simple Rituals build 24 POSTs to
// https://us-central1-goodparts-prod.cloudfunctions.net/simpleRitualsAppleRevoke, and no
// over-the-air update can change that URL. A different export name or region deploys a
// function the shipped app never calls, and its Apple-account deletion fails. The same
// codebase also carries the auth-delete cleanup trigger that clears the whole users/{uid}
// Firestore subtree after deleteUser succeeds.
describe("the deploy contract with shipped Simple Rituals builds", () => {
  it("exports the revoke endpoint and the deleted-user cleanup trigger", () => {
    expect(Object.keys(codebase).sort()).toEqual([
      "simpleRitualsAppleRevoke",
      "simpleRitualsCleanupDeletedUser",
    ]);
  });

  it("deploys it as an HTTPS function in us-central1", () => {
    const endpoint = codebase.simpleRitualsAppleRevoke.__endpoint;

    expect(endpoint.platform).toBe("gcfv2");
    expect(endpoint.region).toEqual(["us-central1"]);
    // onRequest with no invoker override, which the CLI deploys as publicly invokable:
    // the app sends a Firebase ID token, not Google credentials. Not an onCall trigger,
    // whose protocol the app does not speak.
    expect(endpoint.httpsTrigger).toEqual({});
    expect(endpoint).not.toHaveProperty("callableTrigger");
  });

  it("binds the three Sign in with Apple secrets and caps instances", () => {
    const endpoint = codebase.simpleRitualsAppleRevoke.__endpoint;

    expect(endpoint.secretEnvironmentVariables).toEqual([
      { key: "SIMPLE_RITUALS_APPLE_TEAM_ID" },
      { key: "SIMPLE_RITUALS_APPLE_KEY_ID" },
      { key: "SIMPLE_RITUALS_APPLE_PRIVATE_KEY" },
    ]);
    expect(endpoint.maxInstances).toBe(5);
  });

  it("deploys deleted-user cleanup as an auth trigger in us-central1", () => {
    const endpoint = codebase.simpleRitualsCleanupDeletedUser.__endpoint;

    expect(endpoint.platform).toBe("gcfv2");
    expect(endpoint.region).toEqual(["us-central1"]);
    expect(endpoint.eventTrigger).toMatchObject({
      eventType: "google.firebase.auth.user.v2.deleted",
      retry: true,
      region: "global",
    });
    expect(endpoint.timeoutSeconds).toBe(540);
    expect(endpoint.maxInstances).toBe(5);
    expect(endpoint).not.toHaveProperty("httpsTrigger");
  });
});
