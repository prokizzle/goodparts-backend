import { describe, it, expect } from "vitest";
import { canonicalizeName } from "../crypto/canonicalize.ts";
import { decide, type RosterPerson } from "../names/reconcile-person/decide.ts";
import { echoSourcesOf } from "../names/reconcile-person/roster.ts";
import { mentionOf } from "../names/reconcile-person/v1.ts";
import { DECISION_VECTORS, rosterOf } from "./names/person-decision-vectors.ts";
import {
  parsePersonDetection,
  buildDetectUser,
  reconcileArgs,
  dropPartNamedSubjects,
  partNameKeys,
  type DetectedPerson,
} from "../stages/detect-persons.ts";

describe("buildDetectUser former spellings (GOO-346)", () => {
  it("renders the mapping on its own line, not inside the subject name", () => {
    const out = buildDetectUser("text", "none detected", ["Sarah"], ["Sara => Sarah"]);
    expect(out).toContain("FORMER SPELLINGS");
    expect(out).toContain("Sara => Sarah");
  });

  // The whole reason the mapping is a separate line. Rendering it as "Sarah (also: Sara)"
  // put the user message in conflict with the system prompt's "reuse the EXACT name" —
  // read literally the exact name IS the rendered string, so a compliant model returns
  // "Sarah (also: Sara)", which canonicalizes to something no row holds and mints a
  // duplicate. The reconcile redirect cannot rescue that: the canonical is novel.
  it("keeps the subject list free of parentheticals so the exact name is unambiguous", () => {
    const out = buildDetectUser("text", "none detected", ["Sarah"], ["Sara => Sarah"]);
    expect(out).toContain("a subject named or related differently is a new one): Sarah\n");
    expect(out).not.toContain("Sarah (also:");
  });

  it("omits the mapping line entirely when nothing has been renamed", () => {
    const out = buildDetectUser("text", "none detected", ["Mom", "Rex"]);
    expect(out).not.toContain("FORMER SPELLINGS");
  });
});

describe("buildDetectUser", () => {
  it("omits the known-subjects block when there are none", () => {
    const u = buildDetectUser("text", "The Critic", []);
    expect(u).not.toContain("KNOWN SUBJECTS");
    expect(u).toContain("DETECTED PARTS: The Critic");
  });
  it("includes known subjects so names get reused", () => {
    const u = buildDetectUser("text", "none detected", ["Mom", "Rex"]);
    // Asserts the contract, not the prose. The instruction gained an alias clause in
    // GOO-346 and will keep changing; what must hold is that the subjects are labelled and
    // the model is told to reuse the exact listed name (only on a clear identification, GOO-931).
    expect(u).toContain("KNOWN SUBJECTS");
    expect(u).toContain("return it exactly as listed");
    expect(u).toContain("Mom, Rex");
  });
});

describe("parsePersonDetection", () => {
  it("parses a full payload", () => {
    const r = parsePersonDetection(
      '{"persons":[{"name":"my boss Sarah","relationship":"boss","valence":-0.6,"context":"stressful meeting","triggeredParts":["The Manager","The Critic"]}]}',
    );
    expect(r.persons).toHaveLength(1);
    expect(r.persons[0]?.name).toBe("my boss Sarah");
    expect(r.persons[0]?.relationship).toBe("boss");
    expect(r.persons[0]?.valence).toBe(-0.6);
    expect(r.persons[0]?.context).toBe("stressful meeting");
    expect(r.persons[0]?.triggeredParts).toEqual(["The Manager", "The Critic"]);
  });

  it("preserves pet/place kinds and defaults a missing kind to person (GOO-328)", () => {
    const r = parsePersonDetection(
      '{"persons":[{"name":"Rex","kind":"pet"},{"name":"the lake house","kind":"place"},{"name":"Mom"}]}',
    );
    expect(r.persons.map((p) => p.kind)).toEqual(["pet", "place", "person"]);
  });

  it("clamps an unknown or non-string kind to person (GOO-328)", () => {
    const r = parsePersonDetection(
      '{"persons":[{"name":"Acme Corp","kind":"organization"},{"name":"X","kind":42}]}',
    );
    expect(r.persons.map((p) => p.kind)).toEqual(["person", "person"]);
  });

  it("normalizes kind casing and whitespace instead of downgrading (GOO-328)", () => {
    const r = parsePersonDetection(
      '{"persons":[{"name":"Rex","kind":"Pet"},{"name":"the office","kind":" PLACE "},{"name":"Mom","kind":"Person"}]}',
    );
    expect(r.persons.map((p) => p.kind)).toEqual(["pet", "place", "person"]);
  });

  it("preserves the situation kind, casing/whitespace tolerant (GOO-461)", () => {
    const r = parsePersonDetection(
      '{"persons":[{"name":"the standup","kind":"situation"},{"name":"Sunday dinner","kind":" Situation "}]}',
    );
    expect(r.persons.map((p) => p.kind)).toEqual(["situation", "situation"]);
  });

  it("clamps valence into [-1, 1] and nulls a missing or non-numeric value", () => {
    const r = parsePersonDetection(
      '{"persons":[{"name":"A","valence":2.5},{"name":"B","valence":-9},{"name":"C","valence":"warm"},{"name":"D"}]}',
    );
    expect(r.persons.map((p) => p.valence)).toEqual([1, -1, null, null]);
  });

  it("filters entries with empty name and trims", () => {
    const r = parsePersonDetection(
      '{"persons":[{"name":"  Mom  ","relationship":"parent"},{"name":"","relationship":"friend"},{"name":"   "}]}',
    );
    expect(r.persons).toHaveLength(1);
    expect(r.persons[0]?.name).toBe("Mom");
  });

  it("allows empty triggeredParts and defaults missing fields", () => {
    const r = parsePersonDetection('{"persons":[{"name":"therapist"}]}');
    expect(r.persons).toHaveLength(1);
    expect(r.persons[0]?.relationship).toBe("");
    expect(r.persons[0]?.valence).toBeNull();
    expect(r.persons[0]?.context).toBe("");
    expect(r.persons[0]?.triggeredParts).toEqual([]);
  });

  it("coerces non-array triggeredParts to empty and filters empty strings", () => {
    const r = parsePersonDetection(
      '{"persons":[{"name":"Dad","triggeredParts":"nope"},{"name":"Sis","triggeredParts":["A",""]}]}',
    );
    expect(r.persons[0]?.triggeredParts).toEqual([]);
    expect(r.persons[1]?.triggeredParts).toEqual(["A"]);
  });

  it("returns empty persons for missing or non-array field", () => {
    expect(parsePersonDetection("{}").persons).toEqual([]);
    expect(parsePersonDetection('{"persons":"x"}').persons).toEqual([]);
  });

  it("extracts JSON from a fenced block", () => {
    const r = parsePersonDetection('```json\n{"persons":[{"name":"Alex"}]}\n```');
    expect(r.persons[0]?.name).toBe("Alex");
  });

  it("parses per-field confidences and clamps them into [0, 1] (GOO-329)", () => {
    const r = parsePersonDetection(
      '{"persons":[{"name":"Rex","kind":"pet","kindConfidence":0.9,"relationshipConfidence":0.2},{"name":"A","kindConfidence":1.7,"relationshipConfidence":-0.4}]}',
    );
    expect(r.persons.map((p) => p.kindConfidence)).toEqual([0.9, 1]);
    expect(r.persons.map((p) => p.relationshipConfidence)).toEqual([0.2, 0]);
  });

  it("defaults a missing or non-numeric confidence to 0 — fail safe, never retypes (GOO-329)", () => {
    const r = parsePersonDetection(
      '{"persons":[{"name":"Mom"},{"name":"B","kindConfidence":"high","relationshipConfidence":null}]}',
    );
    expect(r.persons.map((p) => p.kindConfidence)).toEqual([0, 0]);
    expect(r.persons.map((p) => p.relationshipConfidence)).toEqual([0, 0]);
  });
});

describe("reconcileArgs", () => {
  it("maps a detection to reconcile_person params — '' relationship becomes null (GOO-329)", () => {
    const args = reconcileArgs("u-1", "e-1", {
      name: " Rex ",
      relationship: "",
      kind: "pet",
      valence: 0.5,
      kindConfidence: 0.9,
      relationshipConfidence: 0,
      context: "walked the dog",
      triggeredParts: ["The Caretaker"],
    });
    expect(args).toEqual({
      userId: "u-1",
      entryId: "e-1",
      name: "Rex",
      plainName: "Rex",
      kind: "pet",
      relationship: null,
      valence: 0.5,
      kindConfidence: 0.9,
      relationshipConfidence: 0,
      context: "walked the dog",
      triggeredParts: ["The Caretaker"],
      plainTriggeredParts: ["The Caretaker"],
    });
  });

  it("passes a non-empty relationship through and nulls an empty context", () => {
    const args = reconcileArgs("u-1", "e-1", {
      name: "Sarah",
      relationship: "boss",
      kind: "person",
      valence: null,
      kindConfidence: 0.3,
      relationshipConfidence: 0.8,
      context: "",
      triggeredParts: [],
    });
    expect(args?.relationship).toBe("boss");
    expect(args?.context).toBeNull();
    expect(args?.valence).toBeNull();
  });
});

describe("reconcileArgs' plainName (GOO-1139)", () => {
  const detection = (name: string, over: Partial<DetectedPerson> = {}): DetectedPerson => ({
    name,
    relationship: "",
    kind: "person",
    valence: null,
    kindConfidence: 0.9,
    relationshipConfidence: 0,
    context: "",
    triggeredParts: [],
    ...over,
  });

  /** One person, opened as `name`/`aliases`; the stored plaintext the same unless `over` says not. */
  const person = (name: string, aliases: string[] = [], over: Partial<RosterPerson> = {}): RosterPerson => ({
    id: "r1",
    name,
    canonical: canonicalizeName(name),
    aliases,
    storedName: name,
    storedAliases: aliases,
    relationship: null,
    relationshipSetBy: "model",
    kind: "person",
    frequency: 1,
    lastMentionedUs: 1n,
    updatedAt: "t0",
    ...over,
  });

  it("is the mention itself on every in-sync roster of the decision vectors, so shadow sees today's input", () => {
    expect(DECISION_VECTORS.length).toBeGreaterThan(100);
    for (const v of DECISION_VECTORS) {
      const a = reconcileArgs("u", "e", detection(v.mention.name, { kind: v.mention.kind }), echoSourcesOf(rosterOf(v)));
      expect(a).not.toBeNull();
      expect(a!.plainName).toBe(a!.name);
    }
  });

  it("is the mention when it differs from a known name only by case (in sync)", () => {
    expect(reconcileArgs("u", "e", detection("QUILLON"), echoSourcesOf([person("Quillon")]))?.plainName).toBe("QUILLON");
  });

  it("is the stored name when the mention echoes a decoy's opened name; decide() still targets the decoy", () => {
    const decoy = person("Marisol", [], { storedName: "Quillon" });
    const a = reconcileArgs("u", "e", detection("marisol"), echoSourcesOf([decoy]));
    expect(a?.name).toBe("marisol");
    expect(a?.plainName).toBe("Quillon");
    expect(decide([decoy], mentionOf(a!)).target?.id).toBe(decoy.id);
  });

  it("is the stored name for an echo of a decoy's opened alias", () => {
    const decoy = person("Quillon", ["Marisol"], { storedAliases: [] });
    expect(reconcileArgs("u", "e", detection("Marisol"), echoSourcesOf([decoy]))?.plainName).toBe("Quillon");
  });

  it("is null, and the mention skipped, when the echoed row stores no name", () => {
    const decoy = person("Marisol", [], { storedName: "" });
    expect(reconcileArgs("u", "e", detection("Marisol"), echoSourcesOf([decoy]))).toBeNull();
  });
});

describe("dropPartNamedSubjects (GOO-976)", () => {
  const subject = (over: Partial<DetectedPerson>): DetectedPerson => ({
    name: "x",
    relationship: "",
    kind: "person",
    valence: null,
    kindConfidence: 0.3,
    relationshipConfidence: 0,
    context: "",
    triggeredParts: [],
    ...over,
  });

  it("canonicalizes part names the way parts.canonical_name does, role suffix and all", () => {
    expect([...partNameKeys(["The Critic (PROTECTOR)", "  ", "the_planner", "The Planner"])]).toEqual([
      "the_critic",
      "the_planner",
    ]);
  });

  it("drops a match on any kind and keeps the rest in order", () => {
    const keys = partNameKeys(["The Critic", "The Spiral"]);
    const out = dropPartNamedSubjects(
      [subject({ name: "Mom" }), subject({ name: "the critic" }), subject({ name: "The Spiral", kind: "situation" })],
      keys,
    );
    expect(out.kept.map((p) => p.name)).toEqual(["Mom"]);
    expect(out.dropped).toBe(2);
  });

  it("exempts an explicit relationship at confidence >= 0.8 and nothing weaker", () => {
    const keys = partNameKeys(["Juniper"]);
    const out = dropPartNamedSubjects(
      [
        subject({ name: "Juniper", relationship: "friend", relationshipConfidence: 0.8 }),
        subject({ name: "Juniper", relationship: "friend", relationshipConfidence: 0.5 }),
        subject({ name: "Juniper", relationship: "", relationshipConfidence: 1 }),
      ],
      keys,
    );
    expect(out.kept).toHaveLength(1);
    expect(out.kept[0]?.relationshipConfidence).toBe(0.8);
    expect(out.dropped).toBe(2);
  });

  it("returns the input untouched when there are no part names", () => {
    const persons = [subject({ name: "Mom" })];
    expect(dropPartNamedSubjects(persons, new Set())).toEqual({ kept: persons, dropped: 0 });
  });
});
