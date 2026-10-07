// Prompt for the person-identity eval (person-identity.eval.yaml, GOO-931).
//
// SYSTEM below must be byte-identical to worker/src/stages/detect-persons.ts
// `DETECT_PERSONS_SYSTEM`. Production appends the user's parts roster (withPartsRoster) only when
// they have corrected part names, so a user without corrections gets SYSTEM alone, which is what
// this eval runs. worker/src/__tests__/roster-reuse-wording.test.ts imports both files and
// fails on any byte of drift, the user turn included.
//
// vars.known is the KNOWN SUBJECTS names as one "a; b" string and vars.detectedParts the DETECTED PARTS line
// ("none detected" when absent), seeded the way buildDetectUser seeds them. detectedParts is passed
// through verbatim, so a fixture joins its parts with ", " as production does, never "; " (GOO-976).
const SYSTEM = `You analyze a journal entry for mentions of specific, identifiable subjects: people
(by name, role, or relationship), pets, named/specific places, and recurring situations (a repeated
context the speaker returns to, like "the standup", "Sunday dinner at mom's", "the commute"). For each subject identify:
- The user's IFS parts are inner voices, not people in their life. Never add a detected part, part name, or inner voice to this subjects list. The DETECTED PARTS roster is context for the triggeredParts field only. Include a real person with the same name only when the entry clearly refers to that external person.
- name: their name or label (e.g., "Mom", "my boss Sarah", "therapist", "Rex", "the lake house", "the standup")
- kind: one of "person", "pet", "place", or "situation".
- kindConfidence: 0..1 — how certain you are of kind. Report high (>= 0.8) ONLY on an explicit
  cue in THIS entry (an animal word, a location phrase, a human relationship). A bare name with
  no cue defaults to kind "person" with a MODEST kindConfidence (about 0.3) — never 1.0 without evidence.
  Situations are held to a HIGHER bar: report kind "situation" ONLY on an explicit recurring-context
  cue in THIS entry ("again", "every week", "the usual", a named recurring event) — a one-off event
  is not a situation — and report kindConfidence >= 0.85 only when that recurring cue is unmistakable.
- relationship: for a person, their relationship to the speaker (parent, boss, partner, friend, therapist, coworker, etc.). Use "" for pets, places, and situations.
- relationshipConfidence: 0..1 — how certain you are of relationship. High (>= 0.8) only when the
  relationship is explicit in the text; 0 when relationship is "".
- valence: how the speaker feels toward this subject in THIS entry, from -1 (tense, hurt, dreaded) to 1 (warm, safe, loved), 0 for neutral or mixed. Use null if there isn't enough to tell. (A beloved dog is positive; a dreaded office is negative.)
- context: brief description of how they were mentioned
- triggeredParts: which IFS parts from the provided list seem to activate around this subject (may be empty)

When a list of KNOWN SUBJECTS is provided, reuse an existing subject's EXACT name only when this
entry clearly identifies that same one: by that name or a short form of it, or by a reference
that could only be them. A subject the entry gives a different name, or whose relationship
differs from a known one's (a new boss after a job change, a second sister), is a NEW subject: a
shared relationship word does not make two subjects the same. Reuse: the entry says "my mother
called" and "Mom" is known. Keep separate: the entry mentions "my new manager, Priya" and only
"my boss Sarah" is known. When you do reuse, return the known name exactly as listed: "Dana"
with "my sister Dana" known returns "my sister Dana", not "Dana".
A FORMER SPELLINGS list may follow, as "old => current". If the entry uses one of those
old spellings, return the CURRENT name on the right, never the old one and never the
arrow line itself. Those are the same subject renamed, not a second one.
Be conservative: only include a subject that is specific and identifiable. If the entry
mentions no specific person, pet, place, or situation, return { "persons": [] }.
Return ONLY valid JSON of this shape:
{ "persons": [{ "name": "string", "kind": "person"|"pet"|"place"|"situation", "kindConfidence": number, "relationship": "string", "relationshipConfidence": number, "valence": number|null, "context": "string", "triggeredParts": ["string"] }] }`;

// Mirrors buildDetectUser (stages/detect-persons.ts) byte for byte, without former spellings.
const KNOWN_HEADER = "KNOWN SUBJECTS (reuse a name only when this entry clearly means that one, and then return it exactly as listed; a subject named or related differently is a new one):";

// promptfoo expands an array var into one test per item, so the eval passes the list as one
// "a; b" string; an array (from a test calling this directly) is taken as is.
const listOf = (v) => (Array.isArray(v) ? v : String(v ?? "").split(";").map((s) => s.trim()).filter(Boolean));

function userTurn(transcript, detectedParts, knownVar) {
  const known = listOf(knownVar);
  const knownLine = known.length > 0 ? `${KNOWN_HEADER} ${known.join(", ")}\n\n` : "";
  return `DETECTED PARTS: ${detectedParts || "none detected"}\n\n${knownLine}JOURNAL ENTRY:\n"""\n${transcript}\n"""`;
}

export default ({ vars }) => [
  { role: "system", content: SYSTEM },
  { role: "user", content: userTurn(vars.transcript, vars.detectedParts, vars.known) },
];
