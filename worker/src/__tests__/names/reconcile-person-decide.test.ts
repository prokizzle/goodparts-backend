import { describe, expect, it } from "vitest";
import { canonicalizeName } from "../../crypto/canonicalize.ts";
import {
  decide,
  expectedWrite,
  type PersonMention,
  type RosterPerson,
  trimmedRelationship,
} from "../../names/reconcile-person/decide.ts";
import { DECISION_VECTORS, mentionOf, rosterOf } from "./person-decision-vectors.ts";

/**
 * decide() against reconcile_person's own decisions: every call the two pgTAP guard suites make
 * (person-decision-vectors.json), then the kind and alias-redirect rows of the decision table,
 * which those suites do not reach (person-only mentions), written out by hand from the live body.
 */

const outcome = (d: ReturnType<typeof decide>) => ({
  targetId: d.target?.id ?? null,
  holdRel: d.holdRel,
  guardFromId: d.guardFrom?.id ?? null,
  derived: d.derived,
  classHit: d.classHit,
});

describe("decide() makes reconcile_person's decision on every pgTAP guard call", () => {
  it("has the suites' calls, every decision shape among them", () => {
    expect(DECISION_VECTORS.length).toBeGreaterThan(100);
    const shapes = new Set(DECISION_VECTORS.map((v) => JSON.stringify([v.decision.targetId !== null, v.decision.holdRel, v.decision.derived, v.decision.classHit])));
    expect(shapes.size).toBeGreaterThanOrEqual(8);
  });

  it.each(DECISION_VECTORS.map((v, i) => [i, v] as const))("call %i", (_i, v) => {
    expect(outcome(decide(rosterOf(v), mentionOf(v)))).toEqual(v.decision);
  });
});

let seq = 0;
function person(name: string, over: Partial<RosterPerson> = {}): RosterPerson {
  seq += 1;
  const opened = {
    id: over.id ?? `r${seq}`,
    name,
    canonical: canonicalizeName(name),
    aliases: [] as readonly string[],
    relationship: null,
    relationshipSetBy: "model",
    kind: "person" as const,
    frequency: 1,
    lastMentionedUs: 1_000n,
    updatedAt: "2026-10-17 00:00:00+00",
    ...over,
  };
  // In sync unless a test says otherwise: the stored plaintext is what opens (GOO-1139).
  return { storedName: opened.name, storedAliases: opened.aliases, ...opened };
}

const mention = (name: string, over: Partial<PersonMention> = {}): PersonMention => ({
  name,
  kind: "person",
  relationship: null,
  kindConfidence: 0.9,
  relationshipConfidence: 0.9,
  ...over,
});

describe("decide(): kinds, scope and the alias redirect (reconcile_person's decision table)", () => {
  it("S0: a name that canonicalizes to nothing is skipped", () => {
    expect(decide([], mention("  ()  ")).empty).toBe(true);
    expect(decide([], mention("Quillon")).empty).toBe(false);
  });

  it("row 1: the exact kind wins over the generic person row at one canonical", () => {
    const pet = person("Biscuit", { kind: "pet", id: "pet" });
    const generic = person("Biscuit", { id: "generic", frequency: 9 });
    expect(decide([generic, pet], mention("Biscuit", { kind: "pet" })).target?.id).toBe("pet");
  });

  it("row 3a: an unconfident pet mention lands on the person row and is not retyped", () => {
    const generic = person("Biscuit", { id: "generic" });
    const d = decide([generic], mention("Biscuit", { kind: "pet", kindConfidence: 0.5 }));
    expect(d.target?.id).toBe("generic");
    expect(expectedWrite(d, mention("Biscuit", { kind: "pet", kindConfidence: 0.5 }))).toMatchObject({ kind: "person", retyped: false });
    expect(expectedWrite(d, mention("Biscuit", { kind: "pet" }))).toMatchObject({ kind: "pet", retyped: true });
  });

  it("GOO-461: retyping into situation needs 0.85", () => {
    const d = decide([person("The Move", { id: "m" })], mention("The Move", { kind: "situation", kindConfidence: 0.8 }));
    expect(expectedWrite(d, mention("The Move", { kind: "situation", kindConfidence: 0.8 })).kind).toBe("person");
    expect(expectedWrite(d, mention("The Move", { kind: "situation", kindConfidence: 0.85 })).kind).toBe("situation");
  });

  it("row 3c: a confident person mention against a pet row creates; an unconfident one lands", () => {
    const pet = person("Biscuit", { kind: "pet", id: "pet" });
    expect(decide([pet], mention("Biscuit")).target).toBeNull();
    expect(decide([pet], mention("Biscuit", { kindConfidence: 0.6 })).target?.id).toBe("pet");
  });

  it("GOO-346: an alias redirects to its holder, the busiest first, only within the kind when confident", () => {
    const quiet = person("Quillon Vale", { id: "quiet", aliases: ["Quill"], frequency: 1 });
    const busy = person("Quillon Ash", { id: "busy", aliases: ["Quill"], frequency: 4 });
    const pet = person("Rex", { id: "pet", kind: "pet", aliases: ["Quill"], frequency: 9 });
    const d = decide([quiet, pet, busy], mention("Quill"));
    expect(d.target?.id).toBe("busy");
    expect(d.resolvedName).toBe("Quillon Ash");
    expect(d.writtenName).toBe("Quill");
    expect(decide([quiet, pet, busy], mention("Quill", { kindConfidence: 0.2 })).target?.id).toBe("pet");
  });

  it("an outright holder of the kind beats an alias; another kind's outright holder does not when confident", () => {
    const holder = person("Quill", { id: "holder" });
    const aliased = person("Quillon", { id: "aliased", aliases: ["Quill"], frequency: 5 });
    expect(decide([aliased, holder], mention("Quill")).target?.id).toBe("holder");
    const petHolder = person("Quill", { id: "petHolder", kind: "pet" });
    expect(decide([petHolder, aliased], mention("Quill")).target?.id).toBe("aliased");
  });

  it("ties on frequency go to the latest mention, nulls last", () => {
    const old = person("Quillon", { id: "old", lastMentionedUs: 5n, aliases: ["Q"] });
    const none = person("Quillon B", { id: "none", lastMentionedUs: null, aliases: ["Q"] });
    const recent = person("Quillon C", { id: "recent", lastMentionedUs: 9n, aliases: ["Q"] });
    expect(decide([none, old, recent], mention("Q")).target?.id).toBe("recent");
    // Nulls last, whichever order the roster lists them in.
    expect(decide([none, old], mention("Q")).target?.id).toBe("old");
    expect(decide([old, none], mention("Q")).target?.id).toBe("old");
  });

  it("canonical names come from canonicalizeName, not util.canonicalize (Q2(a) exact parity)", () => {
    // NEL is whitespace to Postgres: "(SELF)" strips, as canonicalize_part_name strips it.
    const row = person("Quillon", { id: "q" });
    expect(decide([row], mention("Quillon\u0085(SELF)")).target?.id).toBe("q");
  });

  it("expectedWrite keeps a user-owned relationship, fills an empty one, holds on a fold, overwrites when confident", () => {
    // Unclassed labels, so the guard stays out of it.
    const owned = person("Quillon", { relationship: "neighbour", relationshipSetBy: "user" });
    const m = mention("Quillon", { relationship: "teammate" });
    expect(expectedWrite(decide([owned], m), m).relationship).toBe("neighbour");
    const empty = person("Quillon");
    expect(expectedWrite(decide([empty], m), m).relationship).toBe("teammate");
    const labelled = person("Quillon", { relationship: "neighbour" });
    expect(expectedWrite(decide([labelled], m), m).relationship).toBe("teammate");
    const low = mention("Quillon", { relationship: "teammate", relationshipConfidence: 0.5 });
    expect(expectedWrite(decide([labelled], low), low).relationship).toBe("neighbour");
    expect(expectedWrite(decide([], m), m)).toEqual({ relationship: "teammate", kind: "person", retyped: false });
    // A fold through a merged alias keeps the stored label (GOO-938's hold_rel).
    const merged = person("Mom", { relationship: "mother", aliases: ["Stepmother"] });
    const step = mention("Mom", { relationship: "stepmother" });
    const fold = decide([merged], step);
    expect(fold.holdRel).toBe(true);
    expect(expectedWrite(fold, step).relationship).toBe("mother");
  });

  it("trims the relationship as SQL's trim does: spaces only", () => {
    expect(trimmedRelationship("  boss ")).toBe("boss");
    expect(trimmedRelationship("   ")).toBeNull();
    expect(trimmedRelationship("\tboss")).toBe("\tboss");
  });
});
