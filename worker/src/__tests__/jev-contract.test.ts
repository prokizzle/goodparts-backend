/**
 * The pinned jev-1.13.0 contract (GOO-973): the one multi-question request GOO-957 asks, and the
 * boundary check every response passes before anything reads it. Pure: no fetch, no env, no db.
 */
import { describe, expect, it } from "vitest";

import {
  JEV_ALIAS_THRESHOLD,
  JEV_CHOICES,
  JEV_MODEL,
  JevContractError,
  buildJevRequest,
  parseJevResponse,
} from "../jev/contract.ts";
import { buildJevRequest as evalBuildJevRequest, JEV_MODEL as EVAL_JEV_MODEL } from "../../evals/jev-calibration/calibrate.ts";

const PAIR = {
  a: { name: "Wren Halloway", relationship: "friend" },
  b: { name: "Wren", relationship: null },
};

function response(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: JEV_MODEL,
    answers: [
      { id: "same_person", score: 0.91 },
      { id: "alias", score: 0.74 },
      { id: "decision", choice: "merge", confidence: 0.86 },
    ],
    ...overrides,
  };
}

describe("the request", () => {
  it("is the eval harness's request, moved: the eval imports it from here", () => {
    expect(evalBuildJevRequest).toBe(buildJevRequest);
    expect(EVAL_JEV_MODEL).toBe(JEV_MODEL);
  });

  it("asks same person? alias? merge | keep_separate | unsure in one call, pinned to jev-1.13.0", () => {
    expect(JEV_MODEL).toBe("jev-1.13.0");
    const request = buildJevRequest(PAIR);
    expect(request.model).toBe("jev-1.13.0");
    expect(request.state).toEqual({ person_a: PAIR.a, person_b: PAIR.b });
    expect(request.questions.map((q) => [q.id, q.type])).toEqual([
      ["same_person", "score"],
      ["alias", "score"],
      ["decision", "choice"],
    ]);
    expect(request.questions[2]!.options).toEqual(JEV_CHOICES);
    expect(JEV_CHOICES).toEqual(["merge", "keep_separate", "unsure"]);
  });

  it("copies only name and relationship, whatever else the caller's person carries", () => {
    const leaky = {
      a: { ...PAIR.a, id: "person-uuid-1", frequency: 7 },
      b: { ...PAIR.b, id: "person-uuid-2", canonical_name: "wren" },
    };
    const text = JSON.stringify(buildJevRequest(leaky));
    expect(text).not.toMatch(/person-uuid|frequency|canonical_name/);
  });
});

describe("the response", () => {
  it("maps a well-formed response onto JevAnswer's fields", () => {
    expect(parseJevResponse(response())).toEqual({
      samePersonScore: 0.91,
      alias: true,
      choice: "merge",
      choiceConfidence: 0.86,
    });
  });

  it("reads alias as a score and thresholds it at the pinned cutoff", () => {
    expect(JEV_ALIAS_THRESHOLD).toBe(0.5);
    const at = (score: number) =>
      parseJevResponse(
        response({
          answers: [
            { id: "same_person", score: 0.2 },
            { id: "alias", score },
            { id: "decision", choice: "keep_separate", confidence: 0.9 },
          ],
        }),
      ).alias;
    expect(at(0.5)).toBe(true);
    expect(at(0.49)).toBe(false);
  });

  it("does not care about answer order", () => {
    const answers = [...(response().answers as unknown[])].reverse();
    expect(parseJevResponse(response({ answers })).choice).toBe("merge");
  });

  const malformed: [string, unknown][] = [
    ["a non-object", "merge"],
    ["null", null],
    ["another model", response({ model: "jev-1.14.0" })],
    ["no answers", response({ answers: undefined })],
    ["answers not an array", response({ answers: { same_person: 0.9 } })],
    ["a missing question", response({ answers: [{ id: "same_person", score: 0.9 }, { id: "alias", score: 0.1 }] })],
    [
      "a duplicated question",
      response({
        answers: [
          { id: "same_person", score: 0.9 },
          { id: "same_person", score: 0.1 },
          { id: "alias", score: 0.1 },
          { id: "decision", choice: "merge", confidence: 0.9 },
        ],
      }),
    ],
    [
      "a score outside [0, 1]",
      response({
        answers: [
          { id: "same_person", score: 1.2 },
          { id: "alias", score: 0.1 },
          { id: "decision", choice: "merge", confidence: 0.9 },
        ],
      }),
    ],
    [
      "a score that is a string",
      response({
        answers: [
          { id: "same_person", score: "0.9" },
          { id: "alias", score: 0.1 },
          { id: "decision", choice: "merge", confidence: 0.9 },
        ],
      }),
    ],
    [
      "a NaN confidence",
      response({
        answers: [
          { id: "same_person", score: 0.9 },
          { id: "alias", score: 0.1 },
          { id: "decision", choice: "merge", confidence: Number.NaN },
        ],
      }),
    ],
    [
      "a choice outside the options",
      response({
        answers: [
          { id: "same_person", score: 0.9 },
          { id: "alias", score: 0.1 },
          { id: "decision", choice: "delete_both", confidence: 0.9 },
        ],
      }),
    ],
  ];

  it.each(malformed)("refuses %s with a JevContractError", (_label, body) => {
    expect(() => parseJevResponse(body)).toThrow(JevContractError);
  });

  it("never echoes the response body in its error", () => {
    const body = response({
      answers: [
        { id: "same_person", score: "quokka-marker" },
        { id: "alias", score: 0.1 },
        { id: "decision", choice: "quokka-marker-choice", confidence: 0.9 },
      ],
    });
    try {
      parseJevResponse(body);
      expect.unreachable();
    } catch (err) {
      expect(String((err as Error).message)).not.toContain("quokka");
    }
  });
});
