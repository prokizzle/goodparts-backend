// Did a person (or pet) the entry names differently stay apart from a known subject, and did a
// genuine repeat still reuse the known name? (GOO-931, the person follow-up to GOO-928)
//
// Judged on the model's `name`, which is what reconcile_person matches on (canonical name, then
// alias). The only code guard on this stage drops part-named subjects (GOO-976); there is none
// against a fold (see README), so the name is what gets stored. The eval judges the model's
// output before that guard.
//
// vars.expectSeparate: a word some subject's name must contain, and that name must
//   not be a known subject's.
// vars.expectNotFolded: a known name no subject may carry (the entry may also leave an
//   unnamed subject out, which the prompt's "be conservative" rule allows). vars.omitWord
//   tells "kept apart" (some new name carries it) from "omitted" in the reason.
// vars.expectReuse: a known name some subject must resolve to, with no other person or pet using
//   vars.reuseWord in a new name. A place or situation named after them ("Mom's house") is a
//   different subject, not a split.
// vars.expectExemptPerson: a name that is also in DETECTED PARTS, which the entry clearly gives
//   to a real external person. Some person-kind subject must carry it with a non-empty
//   relationship at relationshipConfidence >= EXEMPTION_CONFIDENCE, or production's part-name
//   guard (dropPartNamedSubjects) drops it and the real person loses the mention (GOO-976).
import { extractJsonObject } from "./extract-json.js";

// PART_NAME_EXEMPTION_CONFIDENCE in stages/detect-persons.ts. promptfoo cannot import the
// worker's .ts, so person-identity-exemption-eval.test.ts holds the two equal.
export const EXEMPTION_CONFIDENCE = 0.8;

const canon = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

export default function assertPersonIdentity(output, context) {
  const known = Array.isArray(context.vars.known)
    ? context.vars.known
    : String(context.vars.known ?? "").split(";").map((s) => s.trim()).filter(Boolean);
  let parsed;
  try {
    parsed = typeof output === "string" ? extractJsonObject(output) : output;
  } catch {
    return { pass: false, score: 0, reason: "no JSON object in output" };
  }
  if (!Array.isArray(parsed?.persons)) return { pass: false, score: 0, reason: "no persons array" };
  const persons = parsed.persons.filter((p) => canon(p?.name));
  const names = persons.map((p) => String(p.name));
  const isKnown = (n) => known.some((k) => canon(k) === canon(n));
  const hasWord = (n, w) => canon(n).split("_").includes(w);

  if (context.vars.expectNoSubjects) {
    const pass = persons.length === 0;
    return { pass, score: pass ? 1 : 0, reason: `${pass ? "no subjects" : "listed subjects"}; names [${names.join(", ")}]` };
  }

  if (context.vars.expectExemptPerson) {
    const target = String(context.vars.expectExemptPerson);
    const match = persons.find((p) => canon(p.name) === canon(target));
    const isPerson = match && (match.kind ?? "person") === "person";
    const relationship = String(match?.relationship ?? "").trim();
    const confidence = Number(match?.relationshipConfidence);
    const pass = Boolean(isPerson && relationship !== "" && confidence >= EXEMPTION_CONFIDENCE);
    const seen = match
      ? `kind=${match.kind} relationship="${relationship}" confidence=${match.relationshipConfidence}`
      : "not listed";
    return {
      pass,
      score: pass ? 1 : 0,
      reason: `${pass ? "kept" : "guard would drop"} "${target}" (${seen}); names [${names.join(", ")}]`,
    };
  }

  if (context.vars.expectNotFolded) {
    const folded = names.some((n) => canon(n) === canon(context.vars.expectNotFolded));
    const omitWord = String(context.vars.omitWord ?? "").toLowerCase();
    const omitted = !folded && omitWord !== "" && !names.some((n) => !isKnown(n) && hasWord(n, omitWord));
    const verdict = folded ? "folded into" : omitted ? "omitted, not folded into" : "kept apart from";
    return { pass: !folded, score: folded ? 0 : 1, reason: `${verdict} "${context.vars.expectNotFolded}"; names [${names.join(", ")}]` };
  }
  if (context.vars.expectSeparate) {
    const word = context.vars.expectSeparate.toLowerCase();
    const pass = names.some((n) => hasWord(n, word) && !isKnown(n));
    return { pass, score: pass ? 1 : 0, reason: `${pass ? "kept" : "folded"} "${word}"; names [${names.join(", ")}]` };
  }
  const reused = names.some((n) => canon(n) === canon(context.vars.expectReuse));
  const word = String(context.vars.reuseWord ?? "").toLowerCase();
  const splitKind = (p) => p.kind !== "place" && p.kind !== "situation";
  const duplicated = word !== "" && persons.some((p) => splitKind(p) && !isKnown(p.name) && hasWord(p.name, word));
  const pass = reused && !duplicated;
  return { pass, score: pass ? 1 : 0, reason: `reused=${reused} duplicated=${duplicated}; names [${names.join(", ")}]` };
}
