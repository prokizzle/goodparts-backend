import { describe, expect, it } from "vitest";
import { DEFAULT_BATCH_SIZE, MAX_BATCH_SIZE, REEMBED_TARGETS, parseBatchSize, parseTargets } from "../reembed.ts";

/** The CLI's argument parsing (scripts/reembed-1024.ts); the database behaviour is in reembed.integration.test.ts. */
describe("parseTargets", () => {
  it("defaults to every target, entries first", () => {
    expect(parseTargets(undefined)).toEqual(["entries", "corpus", "parts", "persons"]);
    expect(parseTargets("  ")).toEqual([...REEMBED_TARGETS]);
  });

  it("takes a comma list, trimmed and de-duplicated", () => {
    expect(parseTargets("corpus, entries,corpus")).toEqual(["corpus", "entries"]);
  });

  it("refuses a target it does not know rather than skip it", () => {
    expect(() => parseTargets("entries,insights")).toThrow(/unknown target\(s\) insights/);
  });
});

describe("parseBatchSize", () => {
  it("defaults, and accepts 1 through the maximum", () => {
    expect(parseBatchSize(undefined)).toBe(DEFAULT_BATCH_SIZE);
    expect(parseBatchSize("1")).toBe(1);
    expect(parseBatchSize(String(MAX_BATCH_SIZE))).toBe(MAX_BATCH_SIZE);
  });

  it.each(["0", "-3", "2.5", "abc", "", String(MAX_BATCH_SIZE + 1)])("refuses %p", (raw) => {
    expect(() => parseBatchSize(raw)).toThrow(/--batch must be an integer/);
  });
});
