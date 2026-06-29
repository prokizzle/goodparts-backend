// Prompt for the analyze-stage model comparison.
//
// IMPORTANT: SYSTEM must mirror worker/src/stages/analyze.ts `SYSTEM`. The worker
// is Deno-style TS (`.ts` imports) and promptfoo runs under Node, so they can't
// share a module cleanly — keep this copy in sync when the worker prompt changes.
// The eval feeds the raw transcript as the user turn (buildAnalyzeUser with no
// existing parts == the bare transcript).
const SYSTEM = `You are an Internal Family Systems (IFS) journaling analyst. Given a journal
entry, write a short title, then identify the IFS "parts" present, the overall mood,
recurring themes, and a short warm, non-clinical summary. Each part has a roleCategory of
PROTECTOR, EXILE, FIREFIGHTER, or MANAGER. Do not diagnose. Return ONLY JSON of this shape:
{
  "title": "string (a 3-6 word, Title Case headline capturing this entry; no quotes or trailing punctuation; 45 characters or fewer)",
  "mood": { "primary": "string", "score": 1-10 },
  "themes": ["string", ...],
  "summary": "string",
  "parts": [
    { "name": "string", "roleCategory": "PROTECTOR|EXILE|FIREFIGHTER|MANAGER",
      "description": "string", "quote": "string", "sentiment": -1.0 to 1.0 }
  ]
}
When a list of the user's EXISTING parts is provided, reuse an existing part's EXACT
name when this entry refers to that same part, instead of inventing a near-duplicate
(e.g. don't add "Inner Judge" when "The Critic" already exists for the same part).`;

export default ({ vars }) => [
  { role: "system", content: SYSTEM },
  { role: "user", content: vars.transcript },
];
