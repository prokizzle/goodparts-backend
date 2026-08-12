import { describe, expect, it } from "vitest";
import { canonicalize, clampConfidence, isUuid, mapWithConcurrency, stripRoleSuffix, canCompleteTranscription, resultsListBudget, TOKENS_PER_RESULT, TRANSCRIPTION_TIMEOUT_CODE } from "../util.ts";

describe("stripRoleSuffix", () => {
  it("strips a trailing role suffix", () => {
    expect(stripRoleSuffix("The Critic (MANAGER)")).toBe("The Critic");
  });
  it("strips repeated/nested role suffixes", () => {
    expect(stripRoleSuffix("Helper (EXILE) (PROTECTOR)")).toBe("Helper");
  });
  it("leaves a name with no role suffix untouched", () => {
    expect(stripRoleSuffix("Inner Child")).toBe("Inner Child");
  });
});

describe("canonicalize", () => {
  it("lowercases and underscores non-alphanumerics", () => {
    expect(canonicalize("The Critic!")).toBe("the_critic");
  });
  it("returns empty for a non-canonicalizable name", () => {
    expect(canonicalize("!!!")).toBe("");
  });
});

describe("mapWithConcurrency", () => {
  it("maps every item, preserving input order", async () => {
    const out = await mapWithConcurrency([1, 2, 3, 4], 2, async (n) => n * 10);
    expect(out).toEqual([10, 20, 30, 40]);
  });

  it("returns an empty array for empty input", async () => {
    let called = 0;
    const out = await mapWithConcurrency<number, number>([], 4, async (n) => {
      called++;
      return n;
    });
    expect(out).toEqual([]);
    expect(called).toBe(0);
  });

  it("bounds in-flight work to the limit", async () => {
    let inFlight = 0;
    let peak = 0;
    await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      inFlight--;
      return n;
    });
    expect(peak).toBeLessThanOrEqual(2);
  });

  it("clamps a zero limit to a single sequential worker (no uninitialized slots)", async () => {
    const out = await mapWithConcurrency([1, 2, 3], 0, async (n) => n + 1);
    expect(out).toEqual([2, 3, 4]);
  });

  it("clamps a negative limit instead of throwing RangeError", async () => {
    const out = await mapWithConcurrency([1, 2], -5, async (n) => n * 2);
    expect(out).toEqual([2, 4]);
  });

  it("clamps a NaN limit to a single worker (no uninitialized slots)", async () => {
    const out = await mapWithConcurrency([1, 2, 3], Number.NaN, async (n) => n + 1);
    expect(out).toEqual([2, 3, 4]);
  });

  it("treats Infinity as one worker per item", async () => {
    const out = await mapWithConcurrency([1, 2, 3], Infinity, async (n) => n * 3);
    expect(out).toEqual([3, 6, 9]);
  });
});

describe("clampConfidence", () => {
  it("passes a value already in range through unchanged", () => {
    expect(clampConfidence(0.72)).toBe(0.72);
  });
  it("clamps above 1 down to 1 and below 0 up to 0", () => {
    expect(clampConfidence(1.5)).toBe(1);
    expect(clampConfidence(-0.3)).toBe(0);
  });
  it("maps NaN, ±Infinity, and non-numbers to 0", () => {
    expect(clampConfidence(Number.NaN)).toBe(0);
    expect(clampConfidence(Infinity)).toBe(0);
    expect(clampConfidence(-Infinity)).toBe(0);
    expect(clampConfidence("0.9")).toBe(0);
    expect(clampConfidence(null)).toBe(0);
    expect(clampConfidence(undefined)).toBe(0);
  });
});

describe("isUuid", () => {
  it("accepts a canonical uuid in either case", () => {
    expect(isUuid("00000000-0000-0000-0000-0000000000ff")).toBe(true);
    expect(isUuid("A0000000-0000-0000-0000-00000000000A")).toBe(true);
  });

  // Each of these would otherwise reach a uuid column and raise Postgres 22P02, which
  // both callers treat as retryable — an unarchived pgmq message in the drain loops, a
  // 500 that AssemblyAI retries in the webhook. None can ever become valid.
  it("rejects ids that could never name a row", () => {
    expect(isUuid("")).toBe(false); // readJobs' default for a missing entry_id
    expect(isUuid("not-a-uuid")).toBe(false);
    expect(isUuid("00000000-0000-0000-0000-0000000000")).toBe(false); // too short
    expect(isUuid("00000000-0000-0000-0000-0000000000fff")).toBe(false); // too long
    expect(isUuid("00000000000000000000000000000000")).toBe(false); // no hyphens
    expect(isUuid("0000000g-0000-0000-0000-0000000000ff")).toBe(false); // non-hex
    expect(isUuid(" 00000000-0000-0000-0000-0000000000ff")).toBe(false); // padded
  });
});

describe("canCompleteTranscription", () => {
  const base = {
    transcript: null,
    status: "transcribing",
    transcript_provider_id: "t_1",
    analysis_error_code: null,
  };

  it("accepts a transcribing entry with a matching provider id", () => {
    expect(canCompleteTranscription(base, "t_1")).toBe(true);
  });

  it("accepts a reconcile timeout failure with a matching provider id", () => {
    expect(
      canCompleteTranscription(
        {
          ...base,
          status: "failed",
          analysis_error_code: TRANSCRIPTION_TIMEOUT_CODE,
        },
        "t_1",
      ),
    ).toBe(true);
  });

  it("rejects other terminal failures, stale provider ids, and entries that already have a transcript", () => {
    expect(
      canCompleteTranscription(
        { ...base, status: "failed", analysis_error_code: "transcription_failed" },
        "t_1",
      ),
    ).toBe(false);
    expect(canCompleteTranscription({ ...base, transcript_provider_id: "t_2" }, "t_1")).toBe(false);
    expect(canCompleteTranscription({ ...base, transcript: "done" }, "t_1")).toBe(false);
  });

  /**
   * GOO-430. A failed entry with no code is not recoverable, whatever its sentence
   * says. Note that this test cannot even construct the case it is guarding against —
   * `TranscriptionCompletableEntry` no longer carries `analysis_error`, so there is no
   * way to hand this function the human sentence at all. That unrepresentability IS the
   * fix: the sentence is free to be reworded because nothing here can read it.
   */
  it("rejects a failed entry carrying no error code, regardless of its human message", () => {
    expect(canCompleteTranscription({ ...base, status: "failed" }, "t_1")).toBe(false);
    expect(
      canCompleteTranscription({ ...base, status: "failed", analysis_error_code: null }, "t_1"),
    ).toBe(false);
  });
});

describe("resultsListBudget", () => {
  // GOO-351: the three duplicate/rename stages cap the batch at 20 items and asked
  // for a flat 700 tokens. A full batch needs ~1000, so the reply was cut mid-JSON
  // and chat() threw "finish_reason=length", failing the stage.
  const BATCH_CAP = 20;

  it("fits a full 20-item batch, which 700 tokens never could", () => {
    const budget = resultsListBudget(BATCH_CAP);
    expect(budget).toBeGreaterThan(700);
    // Each result is ~50 tokens of keys, a name and a short sentence; the whole
    // batch must fit with room to spare rather than exactly.
    expect(budget).toBeGreaterThanOrEqual(BATCH_CAP * 50);
  });

  it("scales with the cap, so raising one raises the other", () => {
    const small = resultsListBudget(5);
    const large = resultsListBudget(10);
    expect(large - small).toBe(5 * TOKENS_PER_RESULT);
  });

  it("still allows room for the wrapper when no items are returned", () => {
    expect(resultsListBudget(0)).toBeGreaterThan(0);
  });

  it("accepts a per-result override for a differently shaped reply", () => {
    expect(resultsListBudget(10, 10)).toBeLessThan(resultsListBudget(10));
  });

  it("treats a negative cap as empty rather than shrinking the budget", () => {
    expect(resultsListBudget(-5)).toBe(resultsListBudget(0));
  });
});
