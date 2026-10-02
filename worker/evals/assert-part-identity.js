// Did a part the user named in their own words stay separate from an existing part with a
// different name, and did a genuine reuse still reuse? (GOO-928)
//
// Judged on the name the WORKER would reconcile, not the raw `name`: analyze's upsertParts
// replaces a roster name with the user's `userLabel` when the label is not a form of that name
// (labelOverridesRosterName, stages/analyze.ts). That rule is ported below, so a model that
// still answers with the roster name but reports the user's label passes, which is exactly
// what production would store.
//
// vars.expectSeparate: a word that must appear in some part's effective name, which must not
//   be a roster name (the critic stays its own part).
// vars.expectReuse: a roster name some part must resolve to, with no other part carrying
//   vars.reuseWord as a new name (no over-correction into a duplicate).
import { extractJsonObject } from "./extract-json.js";

// Ported from analyze.ts (LABEL_FILLER, CLAUSE_WORDS, stem, sameNameWords, resolveLabelName).
const DETERMINERS = new Set(["the", "a", "an", "my", "our", "your", "this", "that", "his", "her", "their"]);
const FILLER = new Set([...DETERMINERS, "part", "parts", "voice", "side", "one", "of", "me", "inner", "internal"]);
const CLAUSE = new Set([
  "who", "which", "that", "when", "where", "while", "because", "if",
  "is", "was", "were", "are", "am", "be", "been", "being", "it", "i", "you", "we", "they",
  "keep", "keeps", "kept", "get", "gets", "got", "make", "makes", "made",
  "want", "wants", "wanted", "say", "says", "said", "tell", "tells", "told",
]);
const SUFFIXES = ["ical", "ists", "isms", "ness", "ings", "ers", "ors", "ing", "ist", "ism", "ic", "al", "er", "or", "ed", "ly"];
const canon = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
const words = (s) => canon(s).split("_").filter((w) => w && !FILLER.has(w));

function nameLike(label) {
  const tokens = canon(label).split("_").filter(Boolean);
  return !tokens.some((t, i) => CLAUSE.has(t) && !(i === 0 && DETERMINERS.has(t))) && words(label).length <= 3;
}

function stem(word) {
  let w = word;
  if (w.length > 4 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  const suffix = SUFFIXES.find((s) => w.endsWith(s) && w.length - s.length >= 3);
  if (suffix) w = w.slice(0, -suffix.length);
  const last = w.length - 1;
  if (last > 3 && w[last] === w[last - 1] && !"aeiou".includes(w[last])) w = w.slice(0, -1);
  return w;
}
const sameStem = (a, b) => a === b || stem(a) === stem(b);
const within = (inner, outer) => inner.every((w) => outer.some((o) => sameStem(w, o)));
function sameNameWords(a, b) {
  if (a.length === 0 || b.length === 0) return true;
  if (within(a, b) || within(b, a)) return true;
  return sameStem(a[a.length - 1], b[b.length - 1]);
}

function effectiveName(part, rosterNames) {
  const name = String(part?.name ?? "");
  const label = typeof part?.userLabel === "string" ? part.userLabel.trim() : "";
  if (!label || !nameLike(label) || !rosterNames.some((r) => canon(r) === canon(name))) return name;
  const lw = words(label);
  if (lw.length === 0 || sameNameWords(lw, words(name))) return name;
  const others = rosterNames.filter((r) => canon(r) !== canon(name));
  const hit = others.find((r) => sameNameWords(lw, words(r)));
  return hit ?? `The ${lw.join(" ")}`;
}

export default function assertPartIdentity(output, context) {
  const roster = (context.vars.existing ?? []).map((p) => p.name);
  let parsed;
  try {
    parsed = typeof output === "string" ? extractJsonObject(output) : output;
  } catch {
    return { pass: false, score: 0, reason: "no JSON object in output" };
  }
  const parts = Array.isArray(parsed?.parts) ? parsed.parts : [];
  const names = parts.map((p) => effectiveName(p, roster));
  const isRoster = (n) => roster.some((r) => canon(r) === canon(n));

  if (context.vars.expectSeparate) {
    const word = context.vars.expectSeparate.toLowerCase();
    const pass = names.some((n) => words(n).includes(word) && !isRoster(n));
    return {
      pass,
      score: pass ? 1 : 0,
      reason: `${pass ? "kept" : "folded"} "${word}"; effective names [${names.join(", ")}]`,
    };
  }
  const target = context.vars.expectReuse;
  const reused = names.some((n) => canon(n) === canon(target));
  const word = String(context.vars.reuseWord ?? "").toLowerCase();
  const duplicated = word && names.some((n) => !isRoster(n) && words(n).some((w) => sameStem(w, word)));
  const pass = reused && !duplicated;
  return {
    pass,
    score: pass ? 1 : 0,
    reason: `reused=${reused} duplicated=${Boolean(duplicated)}; effective names [${names.join(", ")}]`,
  };
}
