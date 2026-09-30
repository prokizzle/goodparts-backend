/**
 * The IFS guides shared by every prompt that names parts: analyze's SYSTEM (./analyze.ts, which
 * re-exports them) and the part-suggestion prompt (../part-suggestions/prompt.ts, GOO-785).
 * Kept free of I/O imports so a pure module can use them. Moved here verbatim; analyze's SYSTEM
 * string is unchanged, which analyze-prompt-sync.test.ts holds to its eval mirror.
 */

// The four categories, stated by FUNCTION rather than left to the model's own reading of
// IFS. Exported so a test can pin them.
//
// This is where the misclassification came from. The prompt named the four categories and
// never said what separates them, so the model fell back on whatever it associates with
// the words — and "protective" collapsed into MANAGER/PROTECTOR. In production that shows
// as 17 managers, 5 protectors and exactly ONE firefighter across 32 parts — and that one
// firefighter describes a carried hurt rather than a reaction to it, so the category is
// effectively unused.
//
// The discriminator in IFS is timing, not content: a manager works ahead of the burden, a
// firefighter after it is already alight. Four lines of definition generalise to every
// part, which matters because only 5 of those 32 parts share a name with an archetype.
// The other 27 are the user's own coinages — the kind of private, particular name a
// name-to-category list cannot speak to at all.
//
// In SYSTEM rather than the user message on purpose: it is identical for every entry, so
// it stays cacheable and costs nothing per analysis.
export const ROLE_CATEGORY_GUIDE = `The four roleCategory values are functional — what the part DOES, not how it feels:
- MANAGER: a protector working PROACTIVELY, running things so a burden is never touched.
- FIREFIGHTER: a protector working REACTIVELY, acting to put out a burden already alight.
- EXILE: the part CARRYING the burden — hurt, shame, fear, grief — the protectors organise around.
- PROTECTOR: only when a part clearly guards but the entry does not show whether it acts
  ahead of the burden or after it. Prefer MANAGER or FIREFIGHTER when the entry shows which.`;

// Whose inner experience a part may come from (GOO-619). Without it the analyzer invented parts
// from text holding none (a pasted poem, a to-do list) and sometimes adopted an AI assistant's or a
// therapist's labels as the user's own: 18-20/30 on the imported-text eval, 29/30 with this rule,
// and no systematic loss on ordinary spoken takes: four of five eval cases kept their part counts,
// and a calm "walk" entry went from parts in 1 of 3 runs to none (worker/evals/import-quality.eval.yaml).
export const OWN_EXPERIENCE_GUIDE = `Parts come ONLY from the user's own inner experience as they describe it. Return "parts": []
when the entry shows none: a list, logistics, a quoted poem or passage, or text about someone
else. Never take a part from someone else's words: an AI assistant's reply, a therapist's or
anyone's label the user reports, or a quoted author. When the entry mixes the user's words with
someone else's, use only the user's.`;
