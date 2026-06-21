import { describe, it, expect } from "vitest";
import { extractJsonObject, toVectorLiteral } from "../llm.ts";

describe("extractJsonObject", () => {
  it("parses plain JSON", () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 });
  });
  it("strips markdown fences", () => {
    expect(extractJsonObject("```json\n{\"a\":2}\n```")).toEqual({ a: 2 });
  });
  it("extracts an embedded object with trailing prose", () => {
    expect(extractJsonObject('Here is the result: {"a":3} — done.')).toEqual({ a: 3 });
  });
  it("handles braces inside string values", () => {
    expect(extractJsonObject('{"note":"a}b{c"}')).toEqual({ note: "a}b{c" });
  });
  it("handles escaped quotes inside strings", () => {
    expect(extractJsonObject('prefix {"q":"say \\"hi\\" }"} suffix')).toEqual({ q: 'say "hi" }' });
  });
  it("throws when no object is present", () => {
    expect(() => extractJsonObject("no json here")).toThrow();
  });
});

describe("toVectorLiteral", () => {
  it("formats a pgvector literal", () => {
    expect(toVectorLiteral([0.1, 0.2, -0.3])).toBe("[0.1,0.2,-0.3]");
  });
});
