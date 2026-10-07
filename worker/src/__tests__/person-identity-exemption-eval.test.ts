// GOO-976 review: the guard keeps a part-named subject only on the model's own
// relationshipConfidence (PART_NAME_EXEMPTION_CONFIDENCE), so the eval has to measure that number
// on the production model for a real namesake. Unit tests mock it at exactly 0.8 and prove only
// the operator. This file holds the eval's assertion and cases to the guard's threshold.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { PART_NAME_EXEMPTION_CONFIDENCE } from "../stages/detect-persons.ts";

type Assertion = (output: unknown, context: { vars: Record<string, unknown> }) => { pass: boolean; reason: string };
interface AssertModule {
  default: Assertion;
  EXEMPTION_CONFIDENCE: number;
}

const evalsUrl = (file: string): URL => new URL(`../../evals/${file}`, import.meta.url);
const load = async (): Promise<AssertModule> =>
  (await import(evalsUrl("assert-person-identity.js").href)) as AssertModule;

const output = (persons: Record<string, unknown>[]): string => JSON.stringify({ persons });
const vars = { expectExemptPerson: "Juniper", known: "Mom", detectedParts: "Juniper, The Critic" };

describe("the eval's namesake assertion (expectExemptPerson)", () => {
  test("uses the guard's own threshold", async () => {
    const { EXEMPTION_CONFIDENCE } = await load();
    expect(EXEMPTION_CONFIDENCE).toBe(PART_NAME_EXEMPTION_CONFIDENCE);
  });

  test("passes when the namesake comes back as a person with a relationship at the threshold", async () => {
    const { default: assert } = await load();
    const result = assert(
      output([{ name: "Juniper", kind: "person", relationship: "coworker", relationshipConfidence: 0.8 }]),
      { vars },
    );
    expect(result.pass).toBe(true);
  });

  test.each([
    ["below the threshold", { name: "Juniper", kind: "person", relationship: "coworker", relationshipConfidence: 0.79 }],
    ["an empty relationship", { name: "Juniper", kind: "person", relationship: "", relationshipConfidence: 0.95 }],
    ["a missing confidence", { name: "Juniper", kind: "person", relationship: "coworker" }],
    ["a non-person kind", { name: "Juniper", kind: "situation", relationship: "coworker", relationshipConfidence: 0.9 }],
    ["a different name", { name: "June", kind: "person", relationship: "coworker", relationshipConfidence: 0.9 }],
  ])("fails on %s, which the guard would drop", async (_label, person) => {
    const { default: assert } = await load();
    const result = assert(output([person]), { vars });
    expect(result.pass).toBe(false);
    expect(result.reason).toContain("Juniper");
  });

  test("matches the name case-insensitively, as canonicalize does", async () => {
    const { default: assert } = await load();
    const result = assert(
      output([{ name: "juniper", kind: "person", relationship: "coworker", relationshipConfidence: 0.85 }]),
      { vars },
    );
    expect(result.pass).toBe(true);
  });
});

describe("person-identity.eval.yaml measures real namesakes of parts", () => {
  const yaml = readFileSync(evalsUrl("person-identity.eval.yaml"), "utf8");
  const cases = yaml.split(/\n  - description: /).slice(1);
  const namesakeCases = cases.filter((c) => /\n      expectExemptPerson: /.test(c));

  test("has at least two namesake cases", () => {
    expect(namesakeCases.length).toBeGreaterThanOrEqual(2);
  });

  test("each names the person in its DETECTED PARTS, joined as production joins them", () => {
    for (const c of namesakeCases) {
      const name = /expectExemptPerson: (.+)/.exec(c)![1]!.trim().replace(/^"|"$/g, "");
      const parts = /detectedParts: "(.+)"/.exec(c)![1]!.split(", ");
      expect(parts).toContain(name);
      expect(parts.join(", ")).not.toContain(";");
    }
  });
});
