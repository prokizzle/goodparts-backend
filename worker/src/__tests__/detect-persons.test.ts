import { describe, it, expect } from "vitest";
import { parsePersonDetection, buildDetectUser, reconcileArgs } from "../stages/detect-persons.ts";

describe("buildDetectUser", () => {
  it("omits the known-subjects block when there are none", () => {
    const u = buildDetectUser("text", "The Critic", []);
    expect(u).not.toContain("KNOWN SUBJECTS");
    expect(u).toContain("DETECTED PARTS: The Critic");
  });
  it("includes known subjects so names get reused", () => {
    const u = buildDetectUser("text", "none detected", ["Mom", "Rex"]);
    expect(u).toContain("KNOWN SUBJECTS (reuse the exact name when referring to the same one): Mom, Rex");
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
      kind: "pet",
      relationship: null,
      valence: 0.5,
      kindConfidence: 0.9,
      relationshipConfidence: 0,
      context: "walked the dog",
      triggeredParts: ["The Caretaker"],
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
    expect(args.relationship).toBe("boss");
    expect(args.context).toBeNull();
    expect(args.valence).toBeNull();
  });
});
