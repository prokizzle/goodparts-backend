// Did a part the user named in their own words stay its own suggestion, rather than being
// suggested under an existing part's different name, and did a genuine repeat still reuse the
// roster name? (GOO-931, the part-suggestion follow-up to GOO-928)
//
// Judged on the suggestion's name as the worker stores it (normalizeDraft: role suffix
// stripped, canonicalized). There is no code guard on this stage (see README), so the raw name
// is what the user is asked to confirm.
//
// vars.expectSeparate: a word that must appear in some suggestion's name, which must not be a
//   roster name (the voice is offered as its own part).
// vars.expectReuse: a roster name some suggestion must carry, with no other suggestion using
//   vars.reuseWord in a new name (no over-correction into a near-duplicate).
import { extractJsonObject } from "./extract-json.js";

const FILLER = new Set(["the", "a", "an", "my", "our", "your", "this", "that", "part", "parts", "voice", "side", "one", "of", "me", "inner", "internal"]);
const canon = (s) => String(s ?? "").toLowerCase().replace(/\s*\((?:protector|exile|firefighter|manager)\)\s*$/i, "")
  .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
const words = (s) => canon(s).split("_").filter((w) => w && !FILLER.has(w));
const sameStem = (a, b) => a === b || (a.length >= 5 && b.length >= 5 && a.slice(0, 5) === b.slice(0, 5));

export default function assertSuggestIdentity(output, context) {
  const roster = Array.isArray(context.vars.existing)
    ? context.vars.existing
    : String(context.vars.existing ?? "").split(";").map((s) => s.trim()).filter(Boolean);
  let parsed;
  try {
    parsed = typeof output === "string" ? extractJsonObject(output) : output;
  } catch {
    return { pass: false, score: 0, reason: "no JSON object in output" };
  }
  if (!Array.isArray(parsed?.suggestions)) return { pass: false, score: 0, reason: "no suggestions array" };
  const names = parsed.suggestions.map((s) => String(s?.name ?? "")).filter((n) => canon(n));
  const isRoster = (n) => roster.some((r) => canon(r) === canon(n));

  if (context.vars.expectSeparate) {
    const word = context.vars.expectSeparate.toLowerCase();
    const pass = names.some((n) => words(n).some((w) => sameStem(w, word)) && !isRoster(n));
    return { pass, score: pass ? 1 : 0, reason: `${pass ? "kept" : "folded"} "${word}"; names [${names.join(", ")}]` };
  }
  const target = context.vars.expectReuse;
  const reused = names.some((n) => canon(n) === canon(target));
  const word = String(context.vars.reuseWord ?? "").toLowerCase();
  const duplicated = word !== "" && names.some((n) => !isRoster(n) && words(n).some((w) => sameStem(w, word)));
  const pass = reused && !duplicated;
  return {
    pass,
    score: pass ? 1 : 0,
    reason: `reused=${reused} duplicated=${duplicated}; names [${names.join(", ")}]`,
  };
}
