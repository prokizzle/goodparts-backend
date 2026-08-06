// Did the analysis assign the category the entry unambiguously depicts? (GOO-333)
//
// Deliberately generous: PASSES if ANY detected part carries the expected category. A
// real entry contains several parts, and demanding an exact set would measure detection
// rather than classification, which is not the question.
//
// The bar it does hold: the expected category must appear at all. That is exactly what
// production says is failing — 1 FIREFIGHTER across 32 parts, and that one is an exile.
import { extractJsonObject } from "./extract-json.js";

export default function assertRoleCategory(output, context) {
  const expected = context.vars.expectedCategory;
  let parsed;
  try {
    // EXTRACT, do not parse. Production does the same, because this model prefixes its
    // answer ("Thinking: {...}"). Parsing raw would fail every variant identically and
    // make the comparison measure preamble habits instead of classification.
    parsed = typeof output === "string" ? extractJsonObject(output) : output;
  } catch {
    return { pass: false, score: 0, reason: "no JSON object in output" };
  }
  const parts = Array.isArray(parsed?.parts) ? parsed.parts : [];
  if (parts.length === 0) {
    return { pass: false, score: 0, reason: "no parts detected at all" };
  }
  const found = parts.map((p) => String(p?.roleCategory ?? "?"));
  const pass = found.includes(expected);
  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass
      ? `found ${expected}`
      : `expected ${expected}, got [${found.join(", ")}]`,
  };
}
