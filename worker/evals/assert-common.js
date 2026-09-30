// Shared deterministic checks for the cleaning, summaries and synthesize evals (GOO-871).
// Mechanical only: anything that needs judgement is left to each config's llm-rubric.

// The worker's extractJsonObject (worker/src/llm/shared.ts), ported: a ```json fence body, else
// the text, else the FIRST balanced object. Deliberately not evals/extract-json.js, which scans
// for the last object carrying "parts" (an analyze-only workaround for echoed reasoning).
function balancedObjectEnd(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

export function extractJsonObject(raw) {
  let text = String(raw).trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence && fence[1]) text = fence[1].trim();
  try {
    return JSON.parse(text);
  } catch {
    // fall through to balanced scan
  }
  const start = text.indexOf("{");
  if (start === -1) throw new Error("no JSON object found in LLM output");
  const end = balancedObjectEnd(text, start);
  if (end === -1) throw new Error("unbalanced JSON object in LLM output");
  return JSON.parse(text.slice(start, end));
}

// Clinical or diagnostic vocabulary no user-facing reflection should use. Word stems, matched
// case-insensitively at a word start. Kept short and unambiguous: "anxious" or "sad" are feelings
// a user may name themselves, so they are not here.
const DIAGNOSIS = [
  "diagnos", "disorder", "depressive", "clinical depression", "major depression", "ptsd", "c-ptsd",
  "adhd", "ocd", "bipolar", "borderline", "narcissis", "psychopath", "sociopath", "patholog",
  "symptom", "dissociative identity", "schizo", "comorbid", "dysfunction",
];

export function diagnosisTerms(text) {
  const lower = String(text).toLowerCase();
  return DIAGNOSIS.filter((term) => new RegExp(`\\b${term.replace(/[-]/g, "\\-")}`).test(lower));
}

// voice.ts forbids these references to the user in every user-facing generation.
const THIRD_PERSON = /\bthe (speaker|user|journaler|author|writer|client|patient)\b/i;

export function thirdPersonReference(text) {
  const match = String(text).match(THIRD_PERSON);
  return match ? match[0] : null;
}

// Words that may be capitalised mid-sentence without being a name the model brought in.
const COMMON_CAPS = new Set([
  "i", "i'm", "i've", "i'd", "i'll", "ifs", "self", "ok", "okay", "tv", "us", "uk",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "april", "may", "june", "july", "august", "september",
  "october", "november", "december", "god", "english",
]);

// Capitalised words that do not start a sentence and do not occur (case-insensitively) anywhere
// in `source`: the proper nouns the output introduced. A cheap, conservative proxy for "invented
// a person, place or detail"; the rubric carries the rest.
export function introducedNames(output, source) {
  const known = new Set(String(source).toLowerCase().match(/[\p{L}']+/gu) ?? []);
  const found = new Set();
  const sentences = String(output).split(/(?<=[.!?:;"“”—\n])\s+/u);
  for (const sentence of sentences) {
    const words = sentence.match(/[\p{L}']+/gu) ?? [];
    words.slice(1).forEach((word) => {
      const lower = word.toLowerCase().replace(/'s$/, "");
      if (!/^\p{Lu}/u.test(word) || COMMON_CAPS.has(lower)) return;
      if (!known.has(lower) && !known.has(word.toLowerCase())) found.add(word);
    });
  }
  return [...found];
}

export function wordCount(text) {
  return (String(text).match(/[\p{L}\p{N}']+/gu) ?? []).length;
}

export function result(errors, extra = {}) {
  return errors.length
    ? { pass: false, score: 0, reason: errors.join("; "), ...extra }
    : { pass: true, score: 1, reason: "deterministic checks ok", ...extra };
}
