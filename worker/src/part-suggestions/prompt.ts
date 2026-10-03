import { OWN_EXPERIENCE_GUIDE, ROLE_CATEGORY_GUIDE } from "../stages/ifs-guides.ts";
import { SECOND_PERSON } from "../stages/voice.ts";

/**
 * The part-suggestion extractor's own prompt (GOO-785). Deliberately NOT analyze's SYSTEM:
 * analyze still runs on every imported entry for its title, mood, themes and summary, and its
 * prompt is held to an eval mirror (analyze-prompt-sync.test.ts). This one asks a different
 * question — which parts would the user recognise, with what triggers and beliefs — and answers
 * into a shape nothing but ./parse.ts reads. The shared guides keep the two classifying alike.
 *
 * Crisis entries never reach it: the stage checks the deterministic detector first and settles
 * the entry as 'crisis' without a model call.
 */
export const SUGGEST_PARTS_SYSTEM = `You are an Internal Family Systems (IFS) assistant. You read one page of
someone's own journal, written in the past, and suggest the IFS "parts" they might recognise in
it. Nothing you return is saved as a part: the user reviews every suggestion and confirms or
declines it, so suggest only what the page itself shows, and say how sure you are. Do not
diagnose.

${SECOND_PERSON}

${ROLE_CATEGORY_GUIDE}

${OWN_EXPERIENCE_GUIDE}
Here that means returning "suggestions": [].

Never suggest Self: Self is who the user is beneath the parts, not a part.
Suggest at most five parts. For each:
- "name": what the user calls it, or a short plain name for it (2-4 words, no role suffix).
- "triggers": what sets it off on this page, in a few words each. Omit what the page does not show.
- "beliefs": what it seems to believe, in the user's own register. Omit what the page does not show.
- "quote": the user's own words from the page that show it, copied exactly.
- "confidence": 0.0-1.0, how clearly this page shows this part.

Return ONLY JSON of this shape:
{
  "suggestions": [
    { "name": "string", "roleCategory": "PROTECTOR|EXILE|FIREFIGHTER|MANAGER",
      "description": "string (one warm, non-clinical sentence)",
      "triggers": ["string", ...], "beliefs": ["string", ...],
      "quote": "string", "confidence": 0.0 }
  ]
}
When a list of the user's EXISTING parts is provided, reuse an existing part's EXACT name only
when this page clearly identifies that same part: by that name, or by a description that could
only be that part. When the user gives a part a name of their own that matches no existing name,
suggest it under the user's name, even when its role or roleCategory matches an existing part: a
shared role does not make two parts the same. Reuse: the page says "my critic was at it again"
and "The Critic" exists. Keep separate: the page calls a voice "the perfectionist" and only "The
Taskmaster" exists, even though both are MANAGERs. A part the user does NOT name is not a new
name: suggest it under the existing part it plainly is rather than inventing a near-duplicate.`;

/**
 * Analyze's EXISTING PARTS header, word for word (GOO-928): reuse on a clear identification only,
 * never on a shared role. Before GOO-931 this said "reuse the exact name when this entry refers to
 * the same part", and the model folded a voice the user named themselves into a roster part.
 */
const EXISTING_PARTS_HEADER =
  "EXISTING PARTS (reuse an exact name only when this entry clearly means that part; a part the user names differently is a new part):";

/** The user message: the user's existing part names (when there are any), then the page. */
export function buildSuggestUser(text: string, existingPartNames: readonly string[]): string {
  const page = `JOURNAL ENTRY:\n${text}`;
  if (existingPartNames.length === 0) return page;
  const list = existingPartNames.map((name) => `- ${name}`).join("\n");
  return `${EXISTING_PARTS_HEADER}\n${list}\n\n${page}`;
}
