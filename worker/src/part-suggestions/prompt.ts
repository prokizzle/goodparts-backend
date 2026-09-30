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
When a list of the user's EXISTING parts is provided, reuse an existing part's EXACT name when
this page shows that same part, instead of inventing a near-duplicate.`;

/** The user message: the user's existing part names (when there are any), then the page. */
export function buildSuggestUser(text: string, existingPartNames: readonly string[]): string {
  const page = `JOURNAL ENTRY:\n${text}`;
  if (existingPartNames.length === 0) return page;
  const list = existingPartNames.map((name) => `- ${name}`).join("\n");
  return `EXISTING PARTS (reuse the exact name when this entry refers to the same part):\n${list}\n\n${page}`;
}
