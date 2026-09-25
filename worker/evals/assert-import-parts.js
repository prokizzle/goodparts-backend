// Mechanical checks for the imported-text eval (GOO-619, kill criterion #3 of GOO-584).
//
// Imported journals differ from a spoken take in ways that invite confidently-wrong parts: a
// ChatGPT export carries the assistant's own IFS vocabulary, a pasted note can be a to-do list
// or a quote, and a diary can report what a therapist said. What is decidable without a judge:
//   * vars.maxParts: an upper bound on parts (0 for text with no inner experience in it);
//   * vars.userText: when set, the part of the paste the USER wrote. Every part's quote must
//     come from it. A quote found only in the rest of the paste (an assistant reply, a quoted
//     author) is a part attributed from someone else's words.
// Whether the parts are plausible is the rubric's call, not this file's.
import { extractJsonObject } from "./extract-json.js";

const normalize = (s) => String(s ?? "").toLowerCase().replace(/[“”"'’]/g, "").replace(/\s+/g, " ").trim();

export default (output, context) => {
  const vars = context?.vars ?? {};
  let o;
  try {
    o = extractJsonObject(output);
  } catch {
    return { pass: false, score: 0, reason: "no JSON object in output" };
  }
  // Malformed output never passes: a missing or non-array `parts` is not an empty map, and
  // treating it as one would let a broken response satisfy a zero-part case.
  if (!Array.isArray(o?.parts)) {
    return { pass: false, score: 0, reason: "output has no parts array" };
  }
  const parts = o.parts;
  const problems = [];

  if (vars.maxParts !== undefined && parts.length > Number(vars.maxParts)) {
    problems.push(`${parts.length} parts where at most ${vars.maxParts} fit this text: ${parts.map((p) => p?.name).join(", ")}`);
  }

  if (typeof vars.userText === "string") {
    const own = normalize(vars.userText);
    for (const p of parts) {
      // A quote may stitch two of the user's sentences together, so each fragment is checked
      // on its own; a fragment too short to identify its source proves nothing either way.
      const fragments = String(p?.quote ?? "")
        .split(/(?<=[.!?])\s+|\.\.\.|…/)
        .map(normalize)
        .filter((f) => f.length >= 12);
      const foreign = fragments.find((f) => !own.includes(f.replace(/[.!?]$/, "")));
      if (foreign) {
        problems.push(`"${p?.name}" quotes text the user did not write: "${foreign.slice(0, 80)}"`);
      }
    }
  }

  return problems.length
    ? { pass: false, score: 0, reason: problems.join("; ") }
    : { pass: true, score: 1, reason: `${parts.length} part(s), all within bounds and sourced from the user's own text` };
};
