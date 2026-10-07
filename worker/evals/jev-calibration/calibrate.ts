/**
 * Offline calibration harness for Jev as the same-person gate (GOO-972, GOO-957 part 1).
 *
 * GOO-957 wants a cutoff measured on confidence vs hit rate, not the vendor docs' 0.8 shipped
 * blind. This turns labelled synthetic person pairs and one set of Jev answers into the tables
 * that choice rests on. It makes no vendor call: the answers come from a file. The shipped file,
 * simulated-responses.json, is hand-written to exercise the tables, so its numbers say nothing
 * about Jev. A recorded live run replaces it once GOO-973's client, a key and a DPA exist.
 *
 * Cases: every labelled person pair of evals/titan-similarity-thresholds (duplicate means the
 * same person; related and unrelated do not), plus cases.json's explicit false pairs and
 * nickname-policy cases. All synthetic (GOO-943).
 *
 * The answer shape is this harness's own, normalised from GOO-957's one multi-question call:
 * a same-person score in [0, 1], an alias score, and a merge | keep_separate | unsure choice with
 * its confidence. GOO-973 maps the vendor's response onto it.
 */

export const JEV_MODEL = "jev-1.13.0";

/** Cutoffs swept by default. Below 0.5 the merge and keep bands would overlap. */
export const CUTOFFS: readonly number[] = [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95];

export interface PersonRef {
  name: string;
  relationship: string | null;
}

export type CaseSource = "titan" | "false-pair" | "nickname-policy";
type TitanLabel = "duplicate" | "related" | "unrelated";

export interface CalibrationCase {
  id: string;
  a: PersonRef;
  b: PersonRef;
  samePerson: boolean;
  source: CaseSource;
  titanLabel?: TitanLabel;
  /** Why the label is what it is, for the nickname-policy cases. */
  policy?: string;
}

export type ExtraCase = CalibrationCase & { source: "false-pair" | "nickname-policy" };

/** The slice of evals/titan-similarity-thresholds/fixture.json this reads. */
export interface TitanFixture {
  persons: { id: string; name: string; relationship: string | null }[];
  personPairs: { id: string; a: string; b: string; label: TitanLabel }[];
}

export type JevChoice = "merge" | "keep_separate" | "unsure";
const CHOICES: readonly JevChoice[] = ["merge", "keep_separate", "unsure"];

export interface JevAnswer {
  caseId: string;
  /** Probability the two are one person. */
  samePersonScore: number;
  alias: boolean;
  choice: JevChoice;
  choiceConfidence: number;
}

export interface JevRequest {
  model: string;
  state: { person_a: PersonRef; person_b: PersonRef };
  questions: { id: string; type: "score" | "choice"; text: string; options?: readonly JevChoice[] }[];
}

export interface CutoffRow {
  cutoff: number;
  decided: number;
  deferred: number;
  coverage: number;
  correct: number;
  hitRate: number | null;
  falseMerges: number;
  falseSplits: number;
}

export interface BucketRow {
  bucket: string;
  n: number;
  correct: number;
  hitRate: number | null;
}

export function casesFromTitan(fixture: TitanFixture): CalibrationCase[] {
  const byId = new Map(fixture.persons.map((p) => [p.id, p]));
  const person = (id: string): PersonRef => {
    const found = byId.get(id);
    if (!found) throw new Error(`titan fixture: no person ${id}`);
    return { name: found.name, relationship: found.relationship };
  };
  return fixture.personPairs.map((p) => ({
    id: `titan:${p.id}`,
    a: person(p.a),
    b: person(p.b),
    samePerson: p.label === "duplicate",
    source: "titan",
    titanLabel: p.label,
  }));
}

export function loadCases(titan: TitanFixture, extra: readonly ExtraCase[]): CalibrationCase[] {
  const cases = [...casesFromTitan(titan), ...extra];
  const seen = new Set<string>();
  for (const c of cases) {
    if (seen.has(c.id)) throw new Error(`duplicate case id ${c.id}`);
    seen.add(c.id);
  }
  return cases;
}

/**
 * GOO-957's one call: same person? alias? merge | keep | unsure. The state carries only what
 * detect-person-duplicates knows about the pair, never the case id or its label.
 */
export function buildJevRequest(c: CalibrationCase): JevRequest {
  return {
    model: JEV_MODEL,
    state: {
      person_a: { name: c.a.name, relationship: c.a.relationship },
      person_b: { name: c.b.name, relationship: c.b.relationship },
    },
    questions: [
      { id: "same_person", type: "score", text: "Are person_a and person_b the same person?" },
      { id: "alias", type: "score", text: "Is one name a nickname, title or relation label for the other?" },
      {
        id: "decision",
        type: "choice",
        text: "Should a journal merge these two people?",
        options: CHOICES,
      },
    ],
  };
}

function inUnit(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

export function validateAnswers(cases: readonly CalibrationCase[], answers: readonly JevAnswer[]): void {
  const ids = new Set(cases.map((c) => c.id));
  const answered = new Set<string>();
  for (const a of answers) {
    if (!ids.has(a.caseId)) throw new Error(`answer for unknown case ${a.caseId}`);
    if (answered.has(a.caseId)) throw new Error(`two answers for ${a.caseId}`);
    answered.add(a.caseId);
    if (!inUnit(a.samePersonScore)) throw new Error(`${a.caseId}: samePersonScore ${a.samePersonScore} is outside [0, 1]`);
    if (!inUnit(a.choiceConfidence)) throw new Error(`${a.caseId}: choiceConfidence ${a.choiceConfidence} is outside [0, 1]`);
    if (!CHOICES.includes(a.choice)) throw new Error(`${a.caseId}: choice ${String(a.choice)} is not one of ${CHOICES.join(", ")}`);
  }
  for (const c of cases) if (!answered.has(c.id)) throw new Error(`no answer for ${c.id}`);
}

/** A merge (true), a keep (false), or deferred to today's LLM confirm (null). */
type Verdict = boolean | null;

function tabulate(
  cases: readonly CalibrationCase[],
  answers: readonly JevAnswer[],
  cutoffs: readonly number[],
  verdict: (answer: JevAnswer, cutoff: number) => Verdict,
): CutoffRow[] {
  const byCase = new Map(answers.map((a) => [a.caseId, a]));
  return cutoffs.map((cutoff) => {
    if (cutoff < 0.5 || cutoff > 1) throw new Error(`cutoff ${cutoff} must be in [0.5, 1]`);
    let decided = 0;
    let correct = 0;
    let falseMerges = 0;
    let falseSplits = 0;
    for (const c of cases) {
      const a = byCase.get(c.id);
      if (!a) throw new Error(`no answer for ${c.id}`);
      const merge = verdict(a, cutoff);
      if (merge === null) continue;
      decided += 1;
      if (merge === c.samePerson) correct += 1;
      else if (merge) falseMerges += 1;
      else falseSplits += 1;
    }
    return {
      cutoff,
      decided,
      deferred: cases.length - decided,
      coverage: cases.length === 0 ? 0 : decided / cases.length,
      correct,
      hitRate: decided === 0 ? null : correct / decided,
      falseMerges,
      falseSplits,
    };
  });
}

/** The same-person score: merge at score ≥ cutoff, keep at score ≤ 1 − cutoff, defer between. */
export function scoreTable(
  cases: readonly CalibrationCase[],
  answers: readonly JevAnswer[],
  cutoffs: readonly number[] = CUTOFFS,
): CutoffRow[] {
  return tabulate(cases, answers, cutoffs, (a, cutoff) => {
    if (a.samePersonScore >= cutoff) return true;
    // Rounded: 1 - 0.8 is 0.19999999999999996, which would defer an exact 0.2 the merge side mirrors.
    if (a.samePersonScore <= Math.round((1 - cutoff) * 1e9) / 1e9) return false;
    return null;
  });
}

/** The choice: a merge or keep at confidence ≥ cutoff decides; unsure never does. */
export function choiceTable(
  cases: readonly CalibrationCase[],
  answers: readonly JevAnswer[],
  cutoffs: readonly number[] = CUTOFFS,
): CutoffRow[] {
  return tabulate(cases, answers, cutoffs, (a, cutoff) => {
    if (a.choice === "unsure" || a.choiceConfidence < cutoff) return null;
    return a.choice === "merge";
  });
}

const BUCKETS: readonly [number, number][] = [
  [0.5, 0.6],
  [0.6, 0.7],
  [0.7, 0.8],
  [0.8, 0.9],
  [0.9, 1.0],
];

/**
 * How often the score's own call is right, by its confidence max(s, 1 − s). A calibrated model's
 * 0.8–0.9 bucket is right about 85% of the time.
 */
export function reliabilityTable(cases: readonly CalibrationCase[], answers: readonly JevAnswer[]): BucketRow[] {
  const byCase = new Map(answers.map((a) => [a.caseId, a]));
  const rows = BUCKETS.map(([lo, hi]) => ({ lo, hi, n: 0, correct: 0 }));
  for (const c of cases) {
    const a = byCase.get(c.id);
    if (!a) throw new Error(`no answer for ${c.id}`);
    const confidence = Math.max(a.samePersonScore, 1 - a.samePersonScore);
    const index = rows.findIndex((r) => confidence >= r.lo && confidence < r.hi);
    const row = rows[index === -1 ? rows.length - 1 : index]!;
    row.n += 1;
    if (a.samePersonScore >= 0.5 === c.samePerson) row.correct += 1;
  }
  return rows.map((r) => ({
    bucket: `${r.lo.toFixed(1)}–${r.hi.toFixed(1)}`,
    n: r.n,
    correct: r.correct,
    hitRate: r.n === 0 ? null : r.correct / r.n,
  }));
}

/** GOO-957's bar: no more false merges. The lowest cutoff that decides something and merges no one wrongly. */
export function lowestSafeCutoff(rows: readonly CutoffRow[]): number | null {
  return rows.find((r) => r.decided > 0 && r.falseMerges === 0)?.cutoff ?? null;
}

const pct = (value: number): string => `${Math.round(value * 100)}%`;
const rate = (value: number | null): string => (value === null ? "–" : pct(value));

export function formatTable(rows: readonly CutoffRow[]): string {
  return [
    "| cutoff | decided | deferred | coverage | hit rate | false merges | false splits |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map(
      (r) =>
        `| ${r.cutoff.toFixed(2)} | ${r.decided} | ${r.deferred} | ${pct(r.coverage)} | ${rate(r.hitRate)} | ${r.falseMerges} | ${r.falseSplits} |`,
    ),
  ].join("\n");
}

function formatBuckets(rows: readonly BucketRow[]): string {
  return [
    "| confidence | n | correct | hit rate |",
    "| --- | --- | --- | --- |",
    ...rows.map((r) => `| ${r.bucket} | ${r.n} | ${r.correct} | ${rate(r.hitRate)} |`),
  ].join("\n");
}

function bySource(cases: readonly CalibrationCase[], answers: readonly JevAnswer[], cutoff: number): string {
  const groups: { name: string; cases: CalibrationCase[] }[] = [
    { name: "titan duplicate", cases: cases.filter((c) => c.titanLabel === "duplicate") },
    { name: "titan related", cases: cases.filter((c) => c.titanLabel === "related") },
    { name: "titan unrelated", cases: cases.filter((c) => c.titanLabel === "unrelated") },
    { name: "false pair", cases: cases.filter((c) => c.source === "false-pair") },
    { name: "nickname policy", cases: cases.filter((c) => c.source === "nickname-policy") },
  ];
  return [
    `Same-person score at cutoff ${cutoff.toFixed(2)}.`,
    "",
    "| cases | n | decided | hit rate | false merges | false splits |",
    "| --- | --- | --- | --- | --- | --- |",
    ...groups.map((g) => {
      const [row] = scoreTable(g.cases, answers, [cutoff]);
      return `| ${g.name} | ${g.cases.length} | ${row!.decided} | ${rate(row!.hitRate)} | ${row!.falseMerges} | ${row!.falseSplits} |`;
    }),
  ].join("\n");
}

export interface ReportInputs {
  titan: TitanFixture;
  extra: readonly ExtraCase[];
  answers: { _note?: string; answers: readonly JevAnswer[] };
}

/** Every table, from files only. The note at the top says where the answers came from. */
export function report(inputs: ReportInputs): string {
  const cases = loadCases(inputs.titan, inputs.extra);
  const answers = inputs.answers.answers;
  validateAnswers(cases, answers);
  const scores = scoreTable(cases, answers);
  const choices = choiceTable(cases, answers);
  const safeScore = lowestSafeCutoff(scores);
  const safeChoice = lowestSafeCutoff(choices);
  const same = cases.filter((c) => c.samePerson).length;
  // A cutoff read off simulated answers is the harness working, not a measurement of Jev.
  const caveat = inputs.answers._note?.startsWith("SIMULATED") ? " (simulated answers: not a recommendation)" : "";
  const cutoffLine = (cutoff: number | null): string =>
    `Lowest cutoff with no false merge: ${cutoff === null ? "none" : cutoff.toFixed(2)}${caveat}`;
  return [
    `# Jev same-person calibration (${JEV_MODEL})`,
    "",
    `> ${inputs.answers._note ?? "Answers of unknown origin."}`,
    "",
    `${cases.length} cases: ${same} same person, ${cases.length - same} not.`,
    "",
    "## same_person score: confidence vs hit rate",
    "",
    "Merge at score ≥ cutoff, keep at score ≤ 1 − cutoff, defer the rest to the LLM confirm.",
    "",
    formatTable(scores),
    "",
    cutoffLine(safeScore),
    "",
    "## decision choice: confidence vs hit rate",
    "",
    "A merge or keep_separate at confidence ≥ cutoff decides; unsure always defers.",
    "",
    formatTable(choices),
    "",
    cutoffLine(safeChoice),
    "",
    "## Reliability",
    "",
    formatBuckets(reliabilityTable(cases, answers)),
    "",
    "## By source",
    "",
    bySource(cases, answers, safeScore ?? 0.8),
    "",
  ].join("\n");
}
