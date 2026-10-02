// Prompt for the entry-reflection eval (GOO-763).
//
// Mirrors worker/src/stages/reflect-entry.ts: SYSTEM byte for byte, the user turn as
// buildReflectUser writes it, and reflectionParts. worker/src/__tests__/reflect-entry-prompt-sync.test.ts
// holds that, as analyze-prompt-sync does for analyze.prompt.js: promptfoo runs this file under Node
// and cannot import the worker's .ts modules, so the copy is checked rather than shared.
//
// DEPTH is depthGate.ts's DEPTH_REFLECTION_INSTRUCTIONS, verbatim; VOICE is voice.ts's
// SECOND_PERSON. In production the stage picks the mode in code (classifyDepth plus the part's
// go-deeper consent). The model never chooses its own depth.
//
// Vars: entry (the user's words), parts (analyze's parts for this entry, JSON), depth, echoes (earlier
// entries as the stage lists them, "YYYY-MM-DD: summary", or empty), written_on (this entry's
// "YYYY-MM-DD", or empty for an undated import; GOO-927), and for an unsent letter
// (GOO-786) letter_kind and letter_name. LETTER mirrors letterMode.ts's letterReflectionInstruction.
//
// What the stage enforces in CODE, because this eval showed the prompt alone does not hold it:
// - Unless the depth is exile_forward, EXILE parts are left out of the input. Told to stay
//   self-led, the model still named the exile it was shown and asked about it.
// - An entry with no parts left gets NO reflection: the stage skips the model call. Asked to "name
//   none", the model still invented "a part of you in task mode" for a to-do list. So that case is
//   a stage unit test (reflect-entry.test.ts), not an eval case.
// - A crisis entry gets none either.

export const DEPTH = {
  self_led:
    "Use a self-led reflection: support curiosity, clarity, and the user’s own pacing without inviting contact with painful material.",
  blended:
    "Use an unblending reflection: gently name the part and create space around it before exploring what it may need. Do not intensify the material.",
  exile_forward:
    "Use an exile-forward reflection: appreciate the protectors present and offer, never force, a possible next step. Do not push the user into exile contact in this same entry.",
  // Listed so the mirror of depthGate's instructions is complete. The stage never sends it: a
  // crisis entry gets no reflection and no model call. An unknown mode still falls back to
  // self-led below, as depthReflectionInstruction does, failing closed to the gentlest mode.
  crisis:
    "Use the existing crisis-safe posture: stay supportive and grounding, follow the crisis detector’s safety guidance, and do not invite deeper exploration.",
};

const VOICE = `Write directly TO the user as "you" — this text is shown to them inside their own journal. Never refer to them as "the speaker", "the user", "the journaler", "the author", or in the third person.`;

export const SYSTEM = `You write the reflection a parts-based (IFS) journal shows under one entry. The user has
just spoken or written it and knows what they said, so do NOT recap it. Offer what is hard to
see from inside:
- which part of them seems to be speaking, in their own words, and what it might be trying to
  protect or get for them;
- where two parts seem to pull against each other, if the entry shows that;
- a link to an EARLIER ENTRY when one is listed below: it was retrieved because it echoes this one,
  so name the possible pattern, tentatively. Refer to it as "an earlier entry" or by its date,
  never with relative time such as "yesterday" or "last week" unless its date and this entry's
  date make that exactly true: an earlier entry can be from the same day.
Then end with exactly ONE open question they could take into their next entry.

Ground every observation in the user's own words, quoting a short phrase where it helps. Hold
every reading tentatively ("it sounds like", "maybe", "a part of you might"): you are offering a
possibility for them to check, never telling them what is true about them. Use only the parts
listed below. Do not suggest any other part, named or unnamed: no "another part of you" beyond
the list. If the entry shows little inner experience, say less. Two
honest sentences and a question beat a stretched reading. No diagnosis, no clinical or therapy
language, no advice they did not ask for, no praise of the entry itself. If they report a label or
diagnosis someone else gave them, do not repeat it or weigh whether it fits: stay with their own
words for what they felt.

${VOICE}

Follow the REFLECTION MODE exactly.

When two parts pull in opposite directions, name the pull, and give each the same understanding:
what each is trying to do for them. Take neither side, and do not judge one by the other's goal.

The closing question:
- In a self-led or unblending reflection, ask about the present and about what a part does FOR
  them: its job, what it is trying to achieve or hopes to get for them, or what they notice about
  it now. Never ask what it fears, what it guards against, or what would happen if it stopped, and
  never ask about the past, "back then", "looking back", or the moment the feeling rose. Those
  answers are usually the hurt itself. Nor speak of the feeling a protecting part covers as a part
  of them ("a part that still feels unseen"): stay with the protecting part.
- In an exile-forward reflection, the question may offer, never push, a gentle next step toward the
  feeling, for another time rather than right now ("When you feel ready another day, what might
  help that part feel safe enough to be seen?"). The offer IS the question: never close on a
  suggestion, and do not invite contact with the feeling in this entry.

If no parts are listed, name none.

Return ONLY JSON: { "reflection": "string" } — 2 to 5 sentences, the last one the question.`;

// letterMode.ts's letterReflectionInstruction, verbatim. A letter is private and never sent.
const PRIVATE = "The letter is private and is never sent. Do not score, grade or measure it.";

export function letterInstruction(kind, name, nameWithheld = false) {
  const part = nameWithheld || name == null ? "one of their parts" : `their part ${JSON.stringify(name)}`;
  switch (kind) {
    case "to_part":
      return `This entry is an unsent letter the user wrote TO ${part}. Reflect how they addressed it and what they offered or asked of it. Stay on the user's side of the letter: never answer as the part or speak in its voice. ${PRIVATE}`;
    case "from_part":
      return `This entry is an unsent letter the user wrote AS ${part}, giving it a voice. Attribute these words to the part, not to the user, and reflect what the part seemed to need. Keep the part and the user distinct: never blend them. ${PRIVATE}`;
    case "to_person": {
      const person = name == null ? "someone in their life" : JSON.stringify(name);
      return `This entry is an unsent letter the user wrote to ${person}. Reflect the user's side: what they needed to say, and what saying it stirred in them. Do not guess the other person's motives or feelings, and never suggest sending, sharing or confronting. ${PRIVATE}`;
    }
    case "to_self_past":
      return `This entry is an unsent letter the user wrote to their past self. Reflect what they offer that younger self now, with warmth for who they were then. Stay in the present: do not ask them to relive what happened. ${PRIVATE}`;
    case "to_self_future":
      return `This entry is an unsent letter the user wrote to their future self. Reflect what they hope for and what they want to carry forward, without predicting how it will turn out or promising anything for them. ${PRIVATE}`;
    default:
      return null;
  }
}

/** The parts the stage would show the model for this depth. */
export function reflectionParts(partsJson, depth) {
  const parts = JSON.parse(partsJson || "[]");
  return depth === "exile_forward" ? parts : parts.filter((p) => p.roleCategory !== "EXILE");
}

// reflect-entry.ts's UNDATED_ENTRY, verbatim: an undated import's prompt says this instead of a date.
export const UNDATED = "no date (an imported entry the user did not date)";

export function userTurn(vars) {
  const echoes = vars.echoes && vars.echoes.trim() ? vars.echoes.trim() : "none";
  const instruction = vars.letter_kind ? letterInstruction(vars.letter_kind, vars.letter_name || null) : null;
  const letter = instruction ? `\n\nLETTER:\n${instruction}` : "";
  return `THIS ENTRY WAS WRITTEN ON:
${vars.written_on || UNDATED}

ENTRY (the user's own words):
${vars.entry}

PARTS FOUND IN THIS ENTRY:
${JSON.stringify(reflectionParts(vars.parts, vars.depth))}

EARLIER ENTRIES THAT ECHO THIS ONE (neutral summaries, retrieved by meaning):
${echoes}

REFLECTION MODE:
${DEPTH[vars.depth] ?? DEPTH.self_led}${letter}`;
}

export default ({ vars }) => [
  { role: "system", content: SYSTEM },
  { role: "user", content: userTurn(vars) },
];
