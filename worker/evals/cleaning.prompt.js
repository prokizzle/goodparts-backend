// Prompt for the cleaning-stage eval (GOO-871).
//
// Mirrors worker/src/stages/cleanup.ts: SYSTEM byte for byte, and the user turn is the raw
// transcript itself, as the stage sends it. worker/src/__tests__/stage-eval-prompt-sync.test.ts
// holds that: promptfoo runs this file under Node and cannot import the worker's .ts modules
// (they pull in the database and LLM clients), so the copy is checked rather than shared.
//
// Production appends the user's persons and parts rosters (name corrections) to SYSTEM when
// the user has any. The eval runs without them, which is a user with no corrections: the
// roster helpers return SYSTEM unchanged in that case.
//
// Var: transcript (SYNTHETIC raw speech-to-text output; never real journal text).
export const SYSTEM = `You clean up raw voice-journal transcripts. Fix obvious speech-to-text
errors, punctuation, and capitalization. Do NOT change meaning, add content, summarize,
or remove anything the speaker said. Return only the cleaned transcript text.`;

export default ({ vars }) => [
  { role: "system", content: SYSTEM },
  { role: "user", content: vars.transcript },
];
