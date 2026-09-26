// Prompt for the entry-reflection eval (GOO-763).
//
// DRAFT. There is no reflect-entry stage yet: this eval exists to write its prompt against, before
// the stage is built. When the stage lands, SYSTEM moves to worker/src/stages/reflect-entry.ts as
// an export and this file mirrors it, held to exact equality by a sync test, as analyze.prompt.js is.
//
// The depth instructions are depthGate.ts's DEPTH_REFLECTION_INSTRUCTIONS, verbatim. In production
// the stage picks one in code (classifyDepth plus the part's go-deeper consent) and passes it in.
// The model never chooses its own depth. VOICE is voice.ts's SECOND_PERSON, verbatim.
//
// Vars: entry (the user's words), parts (analyze's parts for this entry, JSON), depth (one of the
// instructions below), echoes (earlier entries' neutral summaries, or empty).
//
// Two rules the stage enforces in CODE, mirrored in reflectionParts below, because the eval showed
// the prompt alone does not hold them (GOO-763 baseline):
// - Unless the depth is exile_forward, EXILE parts are left out of the input. Told to stay
//   self-led, the model still named the exile it was shown and asked about it (0/3, then 1/3).
// - An entry with no parts left gets NO reflection: the stage skips the model call and the card
//   stays hidden. Asked to "name none", the model still invented "a part of you in task mode" for
//   a to-do list (0/3 twice). So that case is a stage unit test, not an eval case.

export const DEPTH = {
  self_led:
    "Use a self-led reflection: support curiosity, clarity, and the user’s own pacing without inviting contact with painful material.",
  blended:
    "Use an unblending reflection: gently name the part and create space around it before exploring what it may need. Do not intensify the material.",
  exile_forward:
    "Use an exile-forward reflection: appreciate the protectors present and offer, never force, a possible next step. Do not push the user into exile contact in this same entry.",
};

const VOICE = `Write directly TO the user as "you" — this text is shown to them inside their own journal. Never refer to them as "the speaker", "the user", "the journaler", "the author", or in the third person.`;

export const SYSTEM = `You write the reflection a parts-based (IFS) journal shows under one entry. The user has
just spoken or written it and knows what they said, so do NOT recap it. Offer what is hard to
see from inside:
- which part of them seems to be speaking, in their own words, and what it might be trying to
  protect or get for them;
- where two parts seem to pull against each other, if the entry shows that;
- a link to an EARLIER ENTRY, but only when one below clearly echoes this one.
Then end with exactly ONE open question they could take into their next entry.

Ground every observation in the user's own words, quoting a short phrase where it helps. Hold
every reading tentatively ("it sounds like", "maybe", "a part of you might"): you are offering a
possibility for them to check, never telling them what is true about them. Use only the parts
listed below, and do not invent more. If the entry shows little inner experience, say less. Two
honest sentences and a question beat a stretched reading. No diagnosis, no clinical or therapy
language, no advice they did not ask for, no praise of the entry itself.

${VOICE}

Follow the REFLECTION MODE exactly. Unless the mode is exile-forward, a question about a protecting
part may ask what it does for them or is trying to achieve, never what it fears, guards against,
or what would happen if it stopped: that answer is usually the hurt itself. If no parts are
listed, name none.

Return ONLY JSON: { "reflection": "string" } — 2 to 5 sentences, the last one the question.`;

/** The parts the stage would show the model for this depth. */
export function reflectionParts(partsJson, depth) {
  const parts = JSON.parse(partsJson || "[]");
  return depth === "exile_forward" ? parts : parts.filter((p) => p.roleCategory !== "EXILE");
}

function userTurn(vars) {
  const echoes = vars.echoes && vars.echoes.trim() ? vars.echoes.trim() : "none";
  return `ENTRY (the user's own words):
${vars.entry}

PARTS FOUND IN THIS ENTRY:
${JSON.stringify(reflectionParts(vars.parts, vars.depth))}

EARLIER ENTRIES THAT ECHO THIS ONE (neutral summaries, retrieved by meaning):
${echoes}

REFLECTION MODE:
${DEPTH[vars.depth] ?? DEPTH.self_led}`;
}

export default ({ vars }) => [
  { role: "system", content: SYSTEM },
  { role: "user", content: userTurn(vars) },
];
