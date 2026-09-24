import { describe, expect, it, vi } from "vitest";

// The shared setup swaps onRequest and defineSecret for pass-throughs. This file needs
// the real SDK, because the endpoint it builds is what `firebase deploy` reads.
vi.unmock("firebase-functions/v2/https");
vi.unmock("firebase-functions/params");

import * as codebase from "../index";

// Simple Rituals build 24 POSTs to
// https://us-central1-goodparts-prod.cloudfunctions.net/simpleRitualsAppleRevoke, and no
// over-the-air update can change that URL. A different export name or region deploys a
// function the shipped app never calls, and its Apple-account deletion fails.
describe("the deploy contract with shipped Simple Rituals builds", () => {
  it("exports exactly one function, named simpleRitualsAppleRevoke", () => {
    expect(Object.keys(codebase)).toEqual(["simpleRitualsAppleRevoke"]);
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
});
