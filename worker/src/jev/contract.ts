/**
 * The pinned Jev contract (GOO-973, GOO-957): one multi-question call that asks whether two
 * journal people are the same person, whether one name is an alias of the other, and whether a
 * journal should merge them.
 *
 * The request shape, JevAnswer and buildJevRequest moved here from the GOO-972 calibration
 * harness (evals/jev-calibration/calibrate.ts), which now imports them back. They live under
 * src/ because the build's rootDir is src: the client cannot import from evals/.
 *
 * ASSUMED, not vendor-sourced: the repo holds no Jev API reference. The response shape that
 * parseJevResponse accepts mirrors the request (one answer per question id) and must be checked
 * against the vendor's jev-1.13.0 reference before any live call (GOO-997). Pure: no fetch, no
 * env, no database, so the eval can import it without a worker config.
 */

export const JEV_MODEL = "jev-1.13.0";

export interface PersonRef {
  name: string;
  relationship: string | null;
}

/** The two people a call asks about. Extra fields a caller's person carries are never sent. */
export interface JevPair {
  a: PersonRef;
  b: PersonRef;
}

export type JevChoice = "merge" | "keep_separate" | "unsure";
export const JEV_CHOICES: readonly JevChoice[] = ["merge", "keep_separate", "unsure"];

/** The calibration harness's normalised answer shape (GOO-972). The client fills every field
 * but `caseId`, which only an eval case has. */
export interface JevAnswer {
  caseId: string;
  /** Probability the two are one person. */
  samePersonScore: number;
  alias: boolean;
  choice: JevChoice;
  choiceConfidence: number;
}

/** What one live call answers: a JevAnswer without the eval's case id. */
export type JevVerdict = Omit<JevAnswer, "caseId">;

export interface JevRequest {
  model: string;
  state: { person_a: PersonRef; person_b: PersonRef };
  questions: { id: string; type: "score" | "choice"; text: string; options?: readonly JevChoice[] }[];
}

/**
 * The request asks `alias` as a score but JevAnswer.alias is a boolean (GOO-972's shape). An alias
 * score at or above this is an alias. 0.5 is the plain midpoint, not a calibrated cutoff: the
 * calibration (GOO-957) measures the same-person score and the choice, not this field.
 */
export const JEV_ALIAS_THRESHOLD = 0.5;

/**
 * GOO-957's one call: same person? alias? merge | keep | unsure. The state carries only what
 * detect-person-duplicates knows about the pair (name and relationship), never an id, a case
 * label or anything else the caller's objects hold.
 */
export function buildJevRequest(pair: JevPair): JevRequest {
  return {
    model: JEV_MODEL,
    state: {
      person_a: { name: pair.a.name, relationship: pair.a.relationship },
      person_b: { name: pair.b.name, relationship: pair.b.relationship },
    },
    questions: [
      { id: "same_person", type: "score", text: "Are person_a and person_b the same person?" },
      { id: "alias", type: "score", text: "Is one name a nickname, title or relation label for the other?" },
      {
        id: "decision",
        type: "choice",
        text: "Should a journal merge these two people?",
        options: JEV_CHOICES,
      },
    ],
  };
}

/**
 * A response that broke the pinned contract. Its message is fixed text naming the field, never
 * a value from the body: the body answers about journal people.
 */
export class JevContractError extends Error {
  constructor(message: string) {
    super(`jev ${JEV_MODEL} contract: ${message}`);
    this.name = "JevContractError";
  }
}

export function inUnit(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const QUESTION_IDS = ["same_person", "alias", "decision"] as const;
type QuestionId = (typeof QUESTION_IDS)[number];

function answersById(body: Record<string, unknown>): Map<QuestionId, Record<string, unknown>> {
  if (!Array.isArray(body.answers)) throw new JevContractError("answers is not an array");
  const byId = new Map<QuestionId, Record<string, unknown>>();
  for (const answer of body.answers) {
    if (!isRecord(answer)) throw new JevContractError("an answer is not an object");
    const id = QUESTION_IDS.find((q) => q === answer.id);
    if (!id) throw new JevContractError("an answer has an unknown question id");
    if (byId.has(id)) throw new JevContractError(`two answers for ${id}`);
    byId.set(id, answer);
  }
  for (const id of QUESTION_IDS) if (!byId.has(id)) throw new JevContractError(`no answer for ${id}`);
  return byId;
}

function unitField(answer: Record<string, unknown> | undefined, field: string, label: string): number {
  const value = answer?.[field];
  if (!inUnit(value)) throw new JevContractError(`${label} is not a number in [0, 1]`);
  return value;
}

/**
 * Check an untrusted response body against the pinned contract and map it onto JevAnswer's
 * fields. Throws JevContractError on any deviation, including a different model version.
 */
export function parseJevResponse(body: unknown): JevVerdict {
  if (!isRecord(body)) throw new JevContractError("response is not an object");
  if (body.model !== JEV_MODEL) throw new JevContractError("response model is not the pinned version");
  const byId = answersById(body);
  const decision = byId.get("decision");
  const choice = JEV_CHOICES.find((c) => c === decision?.choice);
  if (!choice) throw new JevContractError(`decision.choice is not one of ${JEV_CHOICES.join(", ")}`);
  return {
    samePersonScore: unitField(byId.get("same_person"), "score", "same_person.score"),
    alias: unitField(byId.get("alias"), "score", "alias.score") >= JEV_ALIAS_THRESHOLD,
    choice,
    choiceConfidence: unitField(decision, "confidence", "decision.confidence"),
  };
}
