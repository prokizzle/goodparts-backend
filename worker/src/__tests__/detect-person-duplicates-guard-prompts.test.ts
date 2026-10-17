import { describe, it, expect } from "vitest";
import * as stage from "../stages/detect-person-duplicates.ts";
import type { ConfirmedPersonPair, LoadedDupPerson } from "../stages/detect-person-duplicates.ts";

// GOO-938: reconcile_person queues its own person disambiguate prompt when it refuses a
// relationship-only fold (payload.source = 'relationship_guard'). The duplicate stage replaces its
// open person disambiguate prompts every run, so it must (a) leave guard prompts alone and (b) not
// queue a second prompt for a pair a guard prompt already asks about, whatever that prompt's status:
// a pair the user dismissed ("they are different people") is not proposed again. (b) is this pure
// helper; the caller passes every guard prompt's pair. The SQL around it is covered by
// integration/detect-person-duplicates-keeps-guard-prompts.integration.test.ts.
//
// Imported through the namespace so this file reports the helper missing per test rather than
// failing to load (RED until the helper exists).
type AskedPair = { targetId: string; targetId2: string };
type Exclude = (confirmed: ConfirmedPersonPair[], askedPairs: AskedPair[]) => ConfirmedPersonPair[];
const excludePairsAlreadyAsked = (stage as unknown as { excludePairsAlreadyAsked?: Exclude })
  .excludePairsAlreadyAsked;

function person(id: string, name: string, relationship: string | null): LoadedDupPerson {
  return {
    id,
    name,
    stored_name: name,
    canonical_name: name.toLowerCase().replace(/\s+/g, "_"),
    relationship,
    frequency: 1,
    embedding: null,
    embedding_hash: null,
  };
}

function pair(a: LoadedDupPerson, b: LoadedDupPerson): ConfirmedPersonPair {
  return { a, b, suggestedName: a.name, confidence: 0.8, reason: "synthetic" };
}

const mom = person("p-mom", "Mom", "mother");
const stepmother = person("p-step", "Stepmother", "stepmother");
const jon = person("p-jon", "Jon", "boss");
const jonathan = person("p-jonathan", "Jonathan", "manager");

describe("excludePairsAlreadyAsked (GOO-938)", () => {
  it("is exported", () => {
    expect(typeof excludePairsAlreadyAsked).toBe("function");
  });

  it("drops a confirmed pair a guard prompt already asks about, in either order", () => {
    const confirmed = [pair(mom, stepmother), pair(jon, jonathan)];
    const sameOrder = excludePairsAlreadyAsked?.(confirmed, [{ targetId: "p-mom", targetId2: "p-step" }]);
    const reversed = excludePairsAlreadyAsked?.(confirmed, [{ targetId: "p-step", targetId2: "p-mom" }]);
    expect(sameOrder).toEqual([pair(jon, jonathan)]);
    expect(reversed).toEqual([pair(jon, jonathan)]);
  });

  it("keeps every pair when no guard prompt matches", () => {
    const confirmed = [pair(mom, stepmother), pair(jon, jonathan)];
    expect(excludePairsAlreadyAsked?.(confirmed, [])).toEqual(confirmed);
    expect(excludePairsAlreadyAsked?.(confirmed, [{ targetId: "p-mom", targetId2: "p-jon" }])).toEqual(confirmed);
  });

  it("drops every covered pair when several guard prompts match", () => {
    const confirmed = [pair(mom, stepmother), pair(jon, jonathan)];
    const asked = [
      { targetId: "p-step", targetId2: "p-mom" },
      { targetId: "p-jon", targetId2: "p-jonathan" },
    ];
    expect(excludePairsAlreadyAsked?.(confirmed, asked)).toEqual([]);
  });

  it("does not mutate its input", () => {
    const confirmed = [pair(mom, stepmother), pair(jon, jonathan)];
    const snapshot = structuredClone(confirmed);
    excludePairsAlreadyAsked?.(confirmed, [{ targetId: "p-mom", targetId2: "p-step" }]);
    expect(confirmed).toEqual(snapshot);
  });
});
