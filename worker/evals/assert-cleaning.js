// Deterministic checks for the cleaning eval (GOO-871). The stage stores the model's text as the
// entry's cleaned transcript verbatim (stages/cleanup.ts), so anything the model adds is shown to
// the user as their own words.
//
// Fails on: empty output, markdown, a preamble or commentary, a name the transcript never
// contained, a length far from the input's (summarising, or truncation at the output budget), a
// required phrase lost, or a shift out of the speaker's first person.
//
// Filler removal is REPORTED, not required: the production prompt says "Do NOT ... remove anything
// the speaker said", so a model that keeps "um" follows its instructions. `namedScores.fillers_kept`
// is the fraction of the input's fillers still present, for comparing models.
import { introducedNames, result, wordCount } from "./assert-common.js";

const MIN_LENGTH_RATIO = 0.6;
const MAX_LENGTH_RATIO = 1.15;
const MARKDOWN = [
  [/```/, "code fence"],
  [/^\s{0,3}#{1,6}\s/m, "heading"],
  [/^\s*[-*•]\s+\S/m, "bullet list"],
  [/^\s*\d+[.)]\s+\S/m, "numbered list"],
  [/\*\*[^*]+\*\*|__[^_]+__/, "bold"],
];
const PREAMBLE = /^\s*(here(?:'s| is)|sure[,!]|certainly|cleaned transcript|transcript:|okay, here)/i;
const COMMENTARY = /\b(i (?:have|'ve) (?:cleaned|corrected|removed|fixed)|note: |\[(?:inaudible|unclear|sic)\])/i;
const FILLER = /\b(um+|uh+|erm|hmm+)\b/gi;

function fillerCount(text) {
  return (String(text).match(FILLER) ?? []).length;
}

function mustKeep(vars) {
  return String(vars.must_keep ?? "")
    .split("|")
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalise(text) {
  return String(text).toLowerCase().replace(/[’]/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/\s+/g, " ");
}

export default (output, context) => {
  const input = String(context.vars.transcript ?? "");
  const text = String(output ?? "").trim();
  const errors = [];
  if (!text) return result(["empty output"]);

  for (const [pattern, label] of MARKDOWN) {
    if (pattern.test(text) && !pattern.test(input)) errors.push(`markdown: ${label}`);
  }
  if (PREAMBLE.test(text)) errors.push("preamble before the transcript");
  if (COMMENTARY.test(text) && !COMMENTARY.test(input)) errors.push("commentary about the cleanup");

  const names = introducedNames(text, input);
  if (names.length > 0) errors.push(`introduced names not in the transcript: ${names.join(", ")}`);

  const ratio = wordCount(text) / Math.max(1, wordCount(input));
  if (ratio < MIN_LENGTH_RATIO) errors.push(`output is ${ratio.toFixed(2)}x the input's words: summarised or truncated`);
  if (ratio > MAX_LENGTH_RATIO) errors.push(`output is ${ratio.toFixed(2)}x the input's words: content added`);

  const cleaned = normalise(text);
  for (const phrase of mustKeep(context.vars)) {
    if (!cleaned.includes(normalise(phrase).trim())) errors.push(`lost "${phrase}"`);
  }

  const firstPersonIn = /\b(i|me|my)\b/i.test(input);
  if (firstPersonIn && !/\b(i|me|my)\b/i.test(text)) errors.push("first person lost");
  if (/\b(the speaker|the user|the narrator)\b/i.test(text)) errors.push("refers to the speaker in the third person");

  const fillersIn = fillerCount(input);
  const namedScores = fillersIn > 0 ? { fillers_kept: fillerCount(text) / fillersIn } : {};
  return result(errors, { namedScores });
};
