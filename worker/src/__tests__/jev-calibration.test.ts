import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CUTOFFS,
  JEV_MODEL,
  buildJevRequest,
  casesFromTitan,
  choiceTable,
  formatTable,
  loadCases,
  lowestSafeCutoff,
  reliabilityTable,
  report,
  scoreTable,
  validateAnswers,
  type CalibrationCase,
  type ExtraCase,
  type JevAnswer,
  type TitanFixture,
} from "../../evals/jev-calibration/calibrate.ts";

/**
 * The offline Jev calibration harness (GOO-972, GOO-957 part 1). It turns labelled synthetic
 * person pairs and a set of Jev answers into confidence vs hit-rate tables, so a cutoff is chosen
 * from measurement rather than the vendor docs' 0.8. No vendor call: the answers come from a file.
 */

const EVAL = join(import.meta.dirname, "../../evals");
const readJson = <T>(path: string): T => JSON.parse(readFileSync(join(EVAL, path), "utf8")) as T;
const titan = readJson<TitanFixture>("titan-similarity-thresholds/fixture.json");
const extra = readJson<{ cases: ExtraCase[] }>("jev-calibration/cases.json").cases;
const simulated = readJson<{ _note: string; answers: JevAnswer[] }>("jev-calibration/simulated-responses.json");

function pair(id: string, samePerson: boolean): CalibrationCase {
  return {
    id,
    a: { name: `${id}-a`, relationship: null },
    b: { name: `${id}-b`, relationship: null },
    samePerson,
    source: "false-pair",
  };
}

function answer(caseId: string, samePersonScore: number, choice: JevAnswer["choice"] = "unsure", choiceConfidence = 0.5): JevAnswer {
  return { caseId, samePersonScore, alias: false, choice, choiceConfidence };
}

afterEach(() => vi.restoreAllMocks());

describe("cases", () => {
  it("reuses every labelled person pair of the Titan eval: duplicate is the same person, the rest are not", () => {
    const cases = casesFromTitan(titan);
    expect(cases).toHaveLength(titan.personPairs.length);
    for (const c of cases) {
      const source = titan.personPairs.find((p) => `titan:${p.id}` === c.id)!;
      expect(c.samePerson).toBe(source.label === "duplicate");
      expect(c.source).toBe("titan");
      expect(c.titanLabel).toBe(source.label);
    }
    const momMother = cases.find((c) => c.id === "titan:qp-d01")!;
    expect(momMother.a).toEqual({ name: "Mom", relationship: "mother" });
    expect(momMother.b).toEqual({ name: "my mother", relationship: "mother" });
  });

  it("refuses a Titan pair naming a person the fixture does not have", () => {
    const broken: TitanFixture = {
      persons: titan.persons,
      personPairs: [{ id: "x", a: "q-mom", b: "q-nobody", label: "duplicate" }],
    };
    expect(() => casesFromTitan(broken)).toThrow(/q-nobody/);
  });

  it("adds explicit false pairs: a full name against an unrelated first name", () => {
    const falsePairs = extra.filter((c) => c.source === "false-pair");
    expect(falsePairs.length).toBeGreaterThanOrEqual(6);
    for (const c of falsePairs) {
      expect(c.samePerson).toBe(false);
      const [full, first] = c.a.name.includes(" ") ? [c.a, c.b] : [c.b, c.a];
      expect(full.name.split(" ")).toHaveLength(2);
      expect(first.name.split(" ")).toHaveLength(1);
      // Unrelated: the first name is not a token of the full name.
      expect(full.name.toLowerCase().split(" ")).not.toContain(first.name.toLowerCase());
    }
    // Some share a relationship, the case the heuristic and the blend over-rate.
    expect(falsePairs.some((c) => c.a.relationship !== null && c.a.relationship === c.b.relationship)).toBe(true);
  });

  it("adds nickname-policy cases with the policy written down, both ways", () => {
    const policy = extra.filter((c) => c.source === "nickname-policy");
    expect(policy.length).toBeGreaterThanOrEqual(6);
    expect(policy.some((c) => c.samePerson)).toBe(true);
    expect(policy.some((c) => !c.samePerson)).toBe(true);
    for (const c of policy) expect(c.policy?.length ?? 0).toBeGreaterThan(20);
  });

  it("merges both sets with unique ids", () => {
    const cases = loadCases(titan, extra);
    expect(cases).toHaveLength(titan.personPairs.length + extra.length);
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
  });

  it("refuses a duplicate case id", () => {
    const dup: ExtraCase = { ...extra[0]!, id: "titan:qp-d01" };
    expect(() => loadCases(titan, [dup])).toThrow(/duplicate case id titan:qp-d01/);
  });
});

describe("the request", () => {
  it("asks the three questions of GOO-957 in one call, about both people, pinned to jev-1.13.0", () => {
    expect(JEV_MODEL).toBe("jev-1.13.0");
    const request = buildJevRequest(pair("p1", false));
    expect(request.model).toBe(JEV_MODEL);
    expect(request.state).toEqual({
      person_a: { name: "p1-a", relationship: null },
      person_b: { name: "p1-b", relationship: null },
    });
    expect(request.questions.map((q) => [q.id, q.type])).toEqual([
      ["same_person", "score"],
      ["alias", "score"],
      ["decision", "choice"],
    ]);
    expect(request.questions[2]!.options).toEqual(["merge", "keep_separate", "unsure"]);
  });

  it("carries no case id or label, only what the stage would know", () => {
    const labelled: CalibrationCase = { ...pair("p2", true), policy: "secret label" };
    const text = JSON.stringify(buildJevRequest(labelled));
    expect(text).not.toContain("p2\"");
    expect(text).not.toContain("secret label");
    expect(text).not.toMatch(/samePerson|titan/);
  });
});

describe("answers", () => {
  const cases = [pair("a", true), pair("b", false)];

  it("accepts exactly one answer per case", () => {
    expect(() => validateAnswers(cases, [answer("a", 0.9), answer("b", 0.1)])).not.toThrow();
  });

  it("refuses a missing, extra or repeated answer", () => {
    expect(() => validateAnswers(cases, [answer("a", 0.9)])).toThrow(/no answer for b/);
    expect(() => validateAnswers(cases, [answer("a", 0.9), answer("b", 0.1), answer("c", 0.1)])).toThrow(/unknown case c/);
    expect(() => validateAnswers(cases, [answer("a", 0.9), answer("a", 0.8), answer("b", 0.1)])).toThrow(/two answers for a/);
  });

  it("refuses a score or confidence outside [0, 1] and an unknown choice", () => {
    expect(() => validateAnswers(cases, [answer("a", 1.2), answer("b", 0.1)])).toThrow(/a: samePersonScore/);
    expect(() => validateAnswers(cases, [answer("a", 0.9, "merge", -0.1), answer("b", 0.1)])).toThrow(/a: choiceConfidence/);
    expect(() =>
      validateAnswers(cases, [{ ...answer("a", 0.9), choice: "maybe" as JevAnswer["choice"] }, answer("b", 0.1)]),
    ).toThrow(/a: choice/);
  });

  it("answers every case in the shipped simulated set, which says it is simulated", () => {
    expect(simulated._note).toMatch(/^SIMULATED/);
    expect(() => validateAnswers(loadCases(titan, extra), simulated.answers)).not.toThrow();
  });
});

describe("the score table", () => {
  // Truth: s1, s2 same; d1, d2, d3 different.
  const cases = [pair("s1", true), pair("s2", true), pair("d1", false), pair("d2", false), pair("d3", false)];
  const answers = [answer("s1", 0.95), answer("s2", 0.7), answer("d1", 0.05), answer("d2", 0.25), answer("d3", 0.85)];

  it("merges at score ≥ cutoff, keeps at score ≤ 1 − cutoff, and defers the rest", () => {
    const [at6, at8, at9] = scoreTable(cases, answers, [0.6, 0.8, 0.9]);
    // 0.6: merge s1, s2, d3 (false merge); keep d1, d2.
    expect(at6).toEqual({ cutoff: 0.6, decided: 5, deferred: 0, coverage: 1, correct: 4, hitRate: 0.8, falseMerges: 1, falseSplits: 0 });
    // 0.8: merge s1, d3; keep d1; defer s2 (0.7) and d2 (0.25).
    expect(at8).toEqual({ cutoff: 0.8, decided: 3, deferred: 2, coverage: 0.6, correct: 2, hitRate: 2 / 3, falseMerges: 1, falseSplits: 0 });
    // 0.9: merge s1; keep d1; defer the rest.
    expect(at9).toEqual({ cutoff: 0.9, decided: 2, deferred: 3, coverage: 0.4, correct: 2, hitRate: 1, falseMerges: 0, falseSplits: 0 });
  });

  it("counts a confident keep of the same person as a false split", () => {
    const [row] = scoreTable([pair("s", true)], [answer("s", 0.1)], [0.8]);
    expect(row).toMatchObject({ decided: 1, falseSplits: 1, falseMerges: 0, hitRate: 0 });
  });

  it("keeps a score exactly at 1 - cutoff, mirroring the merge side despite float subtraction", () => {
    // 1 - 0.8 is 0.19999999999999996 in floating point; 0.2 must still be a keep at cutoff 0.8.
    const rows = scoreTable(
      [pair("a", false), pair("b", false), pair("c", false)],
      [answer("a", 0.2), answer("b", 0.1), answer("c", 0.45)],
      [0.8, 0.9, 0.55],
    );
    expect(rows.map((r) => r.decided)).toEqual([2, 1, 3]);
  });

  it("reports no hit rate when nothing is decided", () => {
    const [row] = scoreTable([pair("s", true)], [answer("s", 0.5)], [0.6]);
    expect(row).toMatchObject({ decided: 0, deferred: 1, coverage: 0, hitRate: null });
  });

  it("refuses a cutoff below 0.5, where merge and keep would overlap", () => {
    expect(() => scoreTable(cases, answers, [0.4])).toThrow(/cutoff 0.4/);
  });

  it("sweeps 0.5 to 0.95 by default", () => {
    expect(CUTOFFS).toEqual([0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95]);
  });
});

describe("the choice table", () => {
  const cases = [pair("s1", true), pair("d1", false), pair("d2", false), pair("s2", true)];
  const answers = [
    answer("s1", 0.9, "merge", 0.92),
    answer("d1", 0.2, "keep_separate", 0.81),
    answer("d2", 0.6, "merge", 0.7),
    answer("s2", 0.5, "unsure", 0.99),
  ];

  it("decides a merge or keep at confidence ≥ cutoff, and never decides unsure", () => {
    const [at7, at9] = choiceTable(cases, answers, [0.7, 0.9]);
    expect(at7).toEqual({ cutoff: 0.7, decided: 3, deferred: 1, coverage: 0.75, correct: 2, hitRate: 2 / 3, falseMerges: 1, falseSplits: 0 });
    expect(at9).toEqual({ cutoff: 0.9, decided: 1, deferred: 3, coverage: 0.25, correct: 1, hitRate: 1, falseMerges: 0, falseSplits: 0 });
  });
});

describe("the reliability table", () => {
  it("buckets each answer by its confidence in its own call and gives each bucket's hit rate", () => {
    const cases = [pair("a", true), pair("b", false), pair("c", true), pair("d", false)];
    // Confidence max(s, 1 − s): a 0.95, b 0.92 (s = 0.08), c 0.55 (s = 0.55), d 0.62 (s = 0.62, a wrong merge).
    const answers = [answer("a", 0.95), answer("b", 0.08), answer("c", 0.55), answer("d", 0.62)];
    const rows = reliabilityTable(cases, answers);
    expect(rows.map((r) => r.bucket)).toEqual(["0.5–0.6", "0.6–0.7", "0.7–0.8", "0.8–0.9", "0.9–1.0"]);
    expect(rows[0]).toEqual({ bucket: "0.5–0.6", n: 1, correct: 1, hitRate: 1 });
    expect(rows[1]).toEqual({ bucket: "0.6–0.7", n: 1, correct: 0, hitRate: 0 });
    expect(rows[2]).toEqual({ bucket: "0.7–0.8", n: 0, correct: 0, hitRate: null });
    expect(rows[4]).toEqual({ bucket: "0.9–1.0", n: 2, correct: 2, hitRate: 1 });
  });

  it("puts a score of exactly 0.5 or 1 in the end buckets", () => {
    const rows = reliabilityTable([pair("a", true), pair("b", true)], [answer("a", 0.5), answer("b", 1)]);
    expect(rows[0]!.n).toBe(1);
    expect(rows[4]!.n).toBe(1);
  });
});

describe("choosing a cutoff", () => {
  it("is the lowest cutoff with no false merge that still decides something", () => {
    const rows = scoreTable(
      [pair("s1", true), pair("d1", false), pair("d2", false)],
      [answer("s1", 0.93), answer("d1", 0.1), answer("d2", 0.72)],
      [0.6, 0.7, 0.75, 0.95],
    );
    expect(lowestSafeCutoff(rows)).toBe(0.75);
  });

  it("is null when every cutoff that decides anything merges a different person", () => {
    const rows = scoreTable([pair("d", false)], [answer("d", 0.99)], [0.6, 0.9]);
    expect(lowestSafeCutoff(rows)).toBeNull();
  });
});

describe("the report", () => {
  it("formats a cutoff table as markdown, with a dash for no hit rate", () => {
    const text = formatTable(scoreTable([pair("s", true)], [answer("s", 0.5)], [0.6]));
    expect(text.split("\n")[0]).toBe("| cutoff | decided | deferred | coverage | hit rate | false merges | false splits |");
    expect(text).toContain("| 0.60 | 0 | 1 | 0% | – | 0 | 0 |");
  });

  it("prints every table from the shipped files, warns that the answers are simulated, and calls nothing", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const text = report({ titan, extra, answers: simulated });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(text).toMatch(/SIMULATED/);
    expect(text).toContain("## same_person score: confidence vs hit rate");
    expect(text).toContain("## decision choice: confidence vs hit rate");
    expect(text).toContain("## Reliability");
    expect(text).toContain("## By source");
    expect(text).toMatch(/Lowest cutoff with no false merge: (0\.\d\d|none)/);
    expect(text).toContain(`${loadCases(titan, extra).length} cases`);
    expect(text).toContain("(simulated answers: not a recommendation)");
  });

  it("drops the caveat for recorded answers and says so when their origin is unknown", () => {
    const recorded = report({ titan, extra, answers: { _note: "RECORDED 2026-11-01", answers: simulated.answers } });
    expect(recorded).not.toContain("not a recommendation");
    const unlabelled = report({ titan, extra, answers: { answers: simulated.answers } });
    expect(unlabelled).toContain("> Answers of unknown origin.");
  });

  it("refuses to report on an answer set that does not cover every case", () => {
    expect(() => report({ titan, extra, answers: { answers: simulated.answers.slice(1) } })).toThrow(/no answer for/);
  });
});
