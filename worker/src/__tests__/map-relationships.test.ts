import { describe, it, expect } from "vitest";
import { parseRelationships } from "../stages/map-relationships.ts";

describe("parseRelationships", () => {
  it("parses a full valid payload", () => {
    const r = parseRelationships(
      '{"relationships":[{"sourceName":"The Manager","targetName":"The Critic","type":"protective","strength":0.8,"evidence":"co-occur often"}]}',
    );
    expect(r.relationships).toHaveLength(1);
    expect(r.relationships[0]).toEqual({
      sourceName: "The Manager",
      targetName: "The Critic",
      type: "protective",
      strength: 0.8,
      evidence: "co-occur often",
    });
  });

  it("rejects self-relations by canonical name", () => {
    const r = parseRelationships(
      '{"relationships":[{"sourceName":"The Manager","targetName":"the manager!","type":"polarized","strength":0.5}]}',
    );
    expect(r.relationships).toEqual([]);
  });

  it("drops relationships with an invalid type", () => {
    const r = parseRelationships(
      '{"relationships":[{"sourceName":"A","targetName":"B","type":"related","strength":0.5}]}',
    );
    expect(r.relationships).toEqual([]);
  });

  it("accepts every valid type", () => {
    for (const type of ["protective", "triggering", "blended", "supportive", "polarized"]) {
      const r = parseRelationships(
        `{"relationships":[{"sourceName":"A","targetName":"B","type":"${type}","strength":0.3}]}`,
      );
      expect(r.relationships).toHaveLength(1);
      expect(r.relationships[0]?.type).toBe(type);
    }
  });

  it("skips entries missing source or target names", () => {
    const r = parseRelationships(
      '{"relationships":[{"sourceName":"","targetName":"B","type":"blended","strength":0.5},{"sourceName":"A","targetName":"","type":"blended","strength":0.5}]}',
    );
    expect(r.relationships).toEqual([]);
  });

  it("defaults strength to 0.5 when missing or non-numeric", () => {
    const r = parseRelationships(
      '{"relationships":[{"sourceName":"A","targetName":"B","type":"supportive","strength":"oops"}]}',
    );
    expect(r.relationships).toHaveLength(1);
    expect(r.relationships[0]?.strength).toBe(0.5);
  });

  it("omits evidence when blank or absent", () => {
    const r = parseRelationships(
      '{"relationships":[{"sourceName":"A","targetName":"B","type":"triggering","strength":0.9,"evidence":"  "}]}',
    );
    expect(r.relationships).toHaveLength(1);
    expect(r.relationships[0]?.evidence).toBeUndefined();
  });

  it("returns an empty list for a missing or non-array relationships field", () => {
    expect(parseRelationships("{}").relationships).toEqual([]);
    expect(parseRelationships('{"relationships":"nope"}').relationships).toEqual([]);
  });

  it("ignores non-object array members", () => {
    const r = parseRelationships(
      '{"relationships":[null,"x",{"sourceName":"A","targetName":"B","type":"polarized","strength":0.4}]}',
    );
    expect(r.relationships).toHaveLength(1);
    expect(r.relationships[0]?.sourceName).toBe("A");
  });

  it("extracts JSON from a fenced/prose-wrapped response", () => {
    const r = parseRelationships(
      'Here you go:\n```json\n{"relationships":[{"sourceName":"A","targetName":"B","type":"blended","strength":0.7}]}\n```',
    );
    expect(r.relationships).toHaveLength(1);
  });
});
