// Hard shape + anchoring check for the suggest-prompts eval.
//
// Deliberately split from the llm-rubric: this file only asserts what is decidable
// mechanically — JSON shape, ref format, one sentence, and an exact-match scan for the
// placeholder phrases actually observed failing in production. Whether a prompt is
// *meaningfully* anchored is a judgement call and belongs to the rubric, as does
// brevity: word count is deliberately NOT asserted here (see the note at the check
// itself for the measurements behind that).
//
// The placeholder list is intentionally SHORT and exact. A broader lexical rule was
// considered and rejected: the app's own good history contains "What would you want to
// say to the part of you that's hardest on yourself?", which any naive
// demonstrative+generic-noun regex flags as a false positive. That is also why this
// check lives in the eval and NOT in the worker — silently dropping good prompts in
// production is worse than the bug it would catch.

// Built as determiner × head rather than hand-listed: an earlier hand-written list
// covered "that/this feeling" but only "that sensation" and "that experience", so the
// "this" variants slipped through. Generating the cross product makes that asymmetry
// structurally impossible — add a head noun and both determiners are covered.
const DETERMINERS = ["that", "this"];
// Semantically EMPTY heads only. A noun belongs here when "<determiner> <noun>" tells
// the reader nothing about which experience is meant. "voice" is deliberately absent:
// "that watchful voice" is a good anchored prompt from the app's own history.
const EMPTY_HEADS = ["feeling", "pressure", "thing", "sensation", "experience"];
const PLACEHOLDERS = DETERMINERS.flatMap((d) => EMPTY_HEADS.map((h) => `${d} ${h}`));

// A placeholder only counts when nothing QUALIFIES it. "that feeling of dread" and
// "that pressure to perform" name a specific experience and are legitimately anchored;
// only a bare "that feeling" points at nothing. So the match is suppressed when the head
// is immediately followed by a qualifier that supplies the missing content.
//
// Note a plain word-boundary regex does NOT solve this: /\bthat feeling\b/ still matches
// inside "that feeling of dread", because "feeling" ends at a boundary before " of".
// The negative lookahead is what distinguishes them.
// Each of these can carry the anchor: "that feeling of dread", "that pressure to
// perform", "that feeling in my chest", "that feeling around Mom".
const QUALIFIERS = [
  "of", "about", "that", "when", "where", "which",
  "in", "from", "to", "for", "around", "with",
];
const placeholderRe = (phrase) =>
  new RegExp(`\\b${phrase}\\b(?!\\s+(?:${QUALIFIERS.join("|")})\\b)`, "i");

export default (output) => {
  let parsed;
  try {
    parsed = typeof output === "string" ? JSON.parse(output) : output;
  } catch {
    return { pass: false, score: 0, reason: "output is not valid JSON" };
  }

  const prompts = parsed?.prompts;
  if (!Array.isArray(prompts) || prompts.length === 0) {
    return { pass: false, score: 0, reason: "prompts must be a non-empty array" };
  }
  if (prompts.length > 4) {
    return { pass: false, score: 0, reason: `at most 4 prompts, got ${prompts.length}` };
  }

  const failures = [];
  for (const p of prompts) {
    const ref = String(p?.ref ?? "");
    const text = String(p?.text ?? "").trim();

    // resolveSuggestions drops anything that doesn't match /^([pm])(\d+)$/ — a bad ref
    // means the prompt is silently discarded rather than shown.
    if (!/^[pm]\d+$/.test(ref)) failures.push(`bad ref "${ref}"`);
    if (!text) {
      failures.push(`empty text for ref "${ref}"`);
      continue;
    }

    // NOTE: the SYSTEM prompt asks for "at most 12 words", but that is NOT asserted
    // here. Measured against real production output, prompts we consider good routinely
    // exceed it — "If that critical voice had a tone, what would it sound like today?"
    // is 13 words and "What would you want to say to the part of you that's hardest on
    // yourself?" is 15. Making it a hard assert would fail exactly the output this eval
    // exists to protect. Brevity is a judgement call; it belongs to the rubric.

    // One sentence: EXACTLY one terminal mark, at the end. Zero is a failure too —
    // these are questions rendered on a card, and every prompt in real output ends in
    // "?", so an unterminated fragment is malformed rather than merely terse.
    const terminals = (text.match(/[.?!]/g) ?? []).length;
    if (terminals !== 1 || !/[.?!]$/.test(text)) {
      failures.push(`"${text}" is not a single terminated sentence`);
    }

    const hit = PLACEHOLDERS.find((ph) => placeholderRe(ph).test(text));
    if (hit) failures.push(`"${text}" uses the unanchored placeholder "${hit}"`);
  }

  return failures.length === 0
    ? { pass: true, score: 1, reason: "all prompts well-formed and free of placeholders" }
    : { pass: false, score: 0, reason: failures.join("; ") };
};
