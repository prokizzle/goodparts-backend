import { describe, it, expect } from "vitest";
import { parsePersonDetection, buildDetectUser } from "../stages/detect-persons.ts";

describe("buildDetectUser", () => {
  it("omits the known-people block when there are none", () => {
    const u = buildDetectUser("text", "The Critic", []);
    expect(u).not.toContain("KNOWN PEOPLE");
    expect(u).toContain("DETECTED PARTS: The Critic");
  });
  it("includes known people so names get reused", () => {
    const u = buildDetectUser("text", "none detected", ["Mom", "Sarah"]);
    expect(u).toContain("KNOWN PEOPLE (reuse the exact name when referring to the same person): Mom, Sarah");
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
});
