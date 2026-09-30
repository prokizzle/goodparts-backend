// Deterministic checks for the summaries eval (GOO-871): summarizing_parts and summarizing_persons.
//
// Parses the reply the way production does (parsePartSummary / parsePersonSummary: the worker's
// extractJsonObject, then String(obj.summary).trim(); an empty result means nothing is written),
// then checks what is mechanical: 2-3 sentences asked for (1-4 accepted), short enough for the
// part and mention cards, second person, no name the input did not contain, no diagnostic terms.
// Groundedness beyond names is the rubric's job.
import { diagnosisTerms, extractJsonObject, introducedNames, result, thirdPersonReference } from "./assert-common.js";

const MAX_CHARS = 600;
const MIN_SENTENCES = 1;
const MAX_SENTENCES = 4;

function sentenceCount(text) {
  return text.split(/(?<=[.!?])\s+(?=[\p{Lu}"“])/u).filter((s) => s.trim().length > 0).length;
}

export default (output, context) => {
  let obj;
  try {
    obj = extractJsonObject(output);
  } catch (e) {
    return result([`production parser rejects the reply: ${e.message}`]);
  }
  const summary = String(obj?.summary ?? "").trim();
  if (!summary) return result(["no summary: production writes nothing"]);

  const source = String(context.vars.subject ?? "");
  const errors = [];
  if (summary.length > MAX_CHARS) errors.push(`summary is ${summary.length} chars (> ${MAX_CHARS})`);
  const sentences = sentenceCount(summary);
  if (sentences < MIN_SENTENCES || sentences > MAX_SENTENCES) errors.push(`${sentences} sentences (asked for 2-3)`);
  if (!/\byou(r|rs|rself)?\b/i.test(summary)) errors.push("not addressed to the user as you");
  const third = thirdPersonReference(summary);
  if (third) errors.push(`third-person reference: "${third}"`);
  const names = introducedNames(summary, `${context.prompt ?? ""}\n${source}`);
  if (names.length > 0) errors.push(`names not in the input: ${names.join(", ")}`);
  const diagnosis = diagnosisTerms(summary).filter((t) => !source.toLowerCase().includes(t));
  if (diagnosis.length > 0) errors.push(`diagnostic language: ${diagnosis.join(", ")}`);
  return result(errors);
};
