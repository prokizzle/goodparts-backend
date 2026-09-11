// Prompt variants for the roleCategory-accuracy eval (GOO-333).
//
// Answers one question with numbers instead of opinion: how much of the analyze prompt's
// category vocabulary is worth paying for? Three variants, identical except for what the
// model is told about the four categories.
//
// IMPORTANT: these must mirror worker/src/stages/analyze.ts. The worker is Deno-style TS
// and promptfoo runs under Node, so they cannot share a module — keep in sync, as
// analyze.prompt.js already notes.

const BASE_HEAD = `You are an Internal Family Systems (IFS) journaling analyst. Given a journal
entry, write a short title, then identify the IFS "parts" present, the overall mood,
recurring themes, and a short warm, non-clinical summary. Each part has a roleCategory of
PROTECTOR, EXILE, FIREFIGHTER, or MANAGER. Do not diagnose.`;

const SHAPE = `Return ONLY JSON of this shape:
{
  "title": "string (a 3-6 word, Title Case headline capturing this entry; no quotes or trailing punctuation; 45 characters or fewer)",
  "mood": { "primary": "string", "score": 1-10 },
  "themes": ["string", ...],
  "summary": "string",
  "parts": [
    { "name": "string", "roleCategory": "PROTECTOR|EXILE|FIREFIGHTER|MANAGER",
      "description": "string", "quote": "string", "sentiment": -1.0 to 1.0 }
  ]
}`;

// Exactly the guide from PR #97.
const GUIDE = `The four roleCategory values are functional — what the part DOES, not how it feels:
- MANAGER: a protector working PROACTIVELY, running things so a burden is never touched.
- FIREFIGHTER: a protector working REACTIVELY, acting to put out a burden already alight.
- EXILE: the part CARRYING the burden — hurt, shame, fear, grief — the protectors organise around.
- PROTECTOR: only when a part clearly guards but the entry does not show whether it acts
  ahead of the burden or after it. Prefer MANAGER or FIREFIGHTER when the entry shows which.`;

// The 22 seeded archetypes, names + category (what merged in #96).
const ARCHETYPE_NAMES = `REFERENCE ARCHETYPES (for choosing roleCategory only — do NOT use these as part names):
- Guarded Part (PROTECTOR)
- Frightened Part (EXILE)
- Grieving Part (EXILE)
- Lonely Child (EXILE)
- Rejected Part (EXILE)
- Shamed Part (EXILE)
- Unworthy Part (EXILE)
- Angry Protector (FIREFIGHTER)
- Distractor (FIREFIGHTER)
- Escape Artist (FIREFIGHTER)
- Indulger (FIREFIGHTER)
- Numbing Part (FIREFIGHTER)
- Shutdown Part (FIREFIGHTER)
- Achiever (MANAGER)
- Analyst (MANAGER)
- Caretaker (MANAGER)
- Controller (MANAGER)
- Inner Critic (MANAGER)
- People Pleaser (MANAGER)
- Perfectionist (MANAGER)
- Rule Follower (MANAGER)
- Worrier (MANAGER)`;

// The same list carrying each archetype's seeded description — the variant whose value
// this eval exists to measure.
const ARCHETYPE_DESCRIPTIONS = `REFERENCE ARCHETYPES (for choosing roleCategory only — do NOT use these as part names):
- Guarded Part (PROTECTOR): Keeps something at a distance. Which burden it stands in front of is not yet clear.
- Frightened Part (EXILE): Holds fear from a time when there was good reason for it, and keeps holding it after.
- Grieving Part (EXILE): Carries a loss that was never fully mourned, and waits for permission to.
- Lonely Child (EXILE): Carries the memory of being left. Waits to be found without believing it will happen.
- Rejected Part (EXILE): Remembers being turned away, and expects it again in the next room.
- Shamed Part (EXILE): Holds the belief that something is wrong with you rather than with what happened to you.
- Unworthy Part (EXILE): Carries the sense of not being enough, regardless of evidence.
- Angry Protector (FIREFIGHTER): Comes in hot to push the threat back. Heat is easier to feel than hurt.
- Distractor (FIREFIGHTER): Moves attention anywhere else the moment something aches. Scrolls, tidies, opens another tab.
- Escape Artist (FIREFIGHTER): Leaves — the room, the conversation, the plan — when staying feels unbearable.
- Indulger (FIREFIGHTER): Reaches for immediate comfort — food, spending, a drink, a screen — to interrupt distress now.
- Numbing Part (FIREFIGHTER): Turns the volume down when feeling becomes too much. Prefers flatness to pain.
- Shutdown Part (FIREFIGHTER): Goes still and far away when overwhelm arrives. Absence is its way of surviving the moment.
- Achiever (MANAGER): Works for the next accomplishment. Treats worth as something earned again each time.
- Analyst (MANAGER): Explains a feeling rather than feels it. Thinking about the thing is steadier than being in it.
- Caretaker (MANAGER): Attends to everyone else's state before its own. Being needed is safer than being known.
- Controller (MANAGER): Plans and arranges so nothing can arrive unexpectedly. Finds uncertainty harder to sit with than effort.
- Inner Critic (MANAGER): Judges what you do before anyone else can. Believes that getting there first makes the criticism hurt less.
- People Pleaser (MANAGER): Reads what others need and supplies it first. Keeps you liked, on the theory that being liked keeps you safe.
- Perfectionist (MANAGER): Holds work back until it could not be faulted. Treats a flaw as something that would be held against you.
- Rule Follower (MANAGER): Looks for the correct way and keeps to it. Trusts the rule more than its own judgement.
- Worrier (MANAGER): Rehearses what could go wrong. Believes anticipating the blow is what makes it survivable.`;

const VARIANTS = {
  // What shipped before any of this work.
  bare: () => `${BASE_HEAD}\n\n${SHAPE}`,
  // What merged in #96: archetype names only.
  names: () => `${BASE_HEAD}\n\n${SHAPE}`,
  // PR #97: functional definitions of the four categories.
  guide: () => `${BASE_HEAD}\n\n${GUIDE}\n\n${SHAPE}`,
  // Guide + descriptions — the variant the question is about.
  guideDescriptions: () => `${BASE_HEAD}\n\n${GUIDE}\n\n${SHAPE}`,
};

const USER_BLOCK = {
  bare: null,
  names: ARCHETYPE_NAMES,
  guide: ARCHETYPE_NAMES,
  guideDescriptions: ARCHETYPE_DESCRIPTIONS,
};

export function makePrompt(variant) {
  return ({ vars }) => {
    const block = USER_BLOCK[variant];
    // Mirrors buildAnalyzeUser: the user's OWN parts, with their stored categories, are
    // seeded ahead of everything else so the model reuses names instead of inventing
    // near-duplicates. That block carries the stored roleCategory too — which is the
    // propagation path this variable exists to test.
    const existing = vars.existing
      ? `EXISTING PARTS (reuse the exact name when this entry refers to the same part):\n${vars.existing}`
      : null;
    const parts = [existing, block].filter(Boolean);
    const user = parts.length
      ? `${parts.join("\n\n")}\n\nJOURNAL ENTRY:\n${vars.transcript}`
      : vars.transcript;
    return [
      { role: "system", content: VARIANTS[variant]() },
      { role: "user", content: user },
    ];
  };
}

export const bare = makePrompt("bare");
export const names = makePrompt("names");
export const guide = makePrompt("guide");
export const guideDescriptions = makePrompt("guideDescriptions");
