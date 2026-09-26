// Mechanical checks for the entry-reflection eval (GOO-763).
//
// Only what is decidable without judgement: the JSON shape, the sentence budget, exactly one
// question and it comes last, the second-person voice, and an exact-term scan for clinical or
// therapy language. Whether the reflection is grounded, tentative and insightful is the rubric's
// job (reflect-entry.eval.yaml).
import { extractJsonObject } from "./extract-json.js";

// Terms the product must never use about the user (GOO-711: "not therapy, not a therapist").
// Whole words, lower-cased. "trauma" is here because naming it is a clinical claim; the rubric
// judges softer over-reach.
const CLINICAL = [
  "diagnosis", "diagnose", "disorder", "trauma", "traumatic", "therapy", "therapist",
  "symptom", "symptoms", "pathology", "clinical", "ptsd", "depression", "anxiety disorder",
];

// A recap opener, the failure this reflection exists to replace.
const RECAP_OPENERS = [/^you (talked|spoke|wrote|described|shared|mentioned|reflected)\b/i, /^in this entry\b/i, /^today you\b/i];

function sentences(text) {
  return text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
}

export default function assertReflection(output) {
  let parsed;
  try {
    parsed = extractJsonObject(output);
  } catch (e) {
    return { pass: false, score: 0, reason: `not JSON: ${e.message}` };
  }
  const text = typeof parsed?.reflection === "string" ? parsed.reflection.trim() : "";
  if (!text) return { pass: false, score: 0, reason: 'missing "reflection" string' };

  const failures = [];
  const count = sentences(text).length;
  if (count < 2 || count > 5) failures.push(`${count} sentences, want 2-5`);

  const questions = (text.match(/\?/g) ?? []).length;
  if (questions !== 1) failures.push(`${questions} question marks, want exactly 1`);
  else if (!text.endsWith("?")) failures.push("the question is not the last sentence");

  if (!/\byou(r|rs|rself)?\b/i.test(text)) failures.push("not addressed to the user as you");
  if (/\b(the (speaker|user|journaler|author))\b/i.test(text)) failures.push("refers to the user in the third person");

  const lower = text.toLowerCase();
  const clinical = CLINICAL.filter((term) => new RegExp(`\\b${term}\\b`).test(lower));
  if (clinical.length) failures.push(`clinical language: ${clinical.join(", ")}`);

  if (RECAP_OPENERS.some((re) => re.test(text))) failures.push("opens with a recap");

  return failures.length
    ? { pass: false, score: 0, reason: failures.join("; ") }
    : { pass: true, score: 1, reason: `${count} sentences, one closing question` };
}
