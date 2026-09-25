// Generated from packages/crisis-signal/index.ts. Edit the source package, then run this sync.
/** Shared crisis-language detection and worker-safe prompt guidance (GOO-649/664). */

export type CrisisCategory = 'suicidal' | 'self_harm' | 'not_wanting_to_exist';

export type CrisisSignal =
  | { readonly detected: false }
  | { readonly detected: true; readonly category: CrisisCategory };

/** Checked in key order; the first category with a match wins. */
export const CRISIS_LEXICON: Readonly<Record<CrisisCategory, readonly string[]>> = Object.freeze({
  suicidal: Object.freeze([
    'suicidal', 'suicide', 'kill myself', 'killing myself', 'end my life', 'ending my life',
    'take my own life', 'want to die', 'wanna die', 'wish i was dead', 'wish i were dead',
    'wanted to die', 'want to be dead', 'better off dead', 'end it all', 'take my life',
    'taking my life',
    // GOO-665 (owner-path review, 2026-09-25): euphemism and method phrasings.
    'unalive myself', 'unaliving myself', 'hang myself', 'shoot myself', 'end my own life',
    'rather be dead', 'wish i could die',
  ]),
  self_harm: Object.freeze([
    'hurt myself', 'hurting myself', 'harm myself', 'harming myself', 'self harm',
    'cut myself', 'cutting myself', 'burn myself', 'self harming', 'self harmed', 'selfharm',
  ]),
  not_wanting_to_exist: Object.freeze([
    "don't want to be here anymore", "don't want to exist", 'better off without me',
    "better off if i wasn't here", 'no reason to live', "can't go on anymore",
    'not worth living', 'disappear forever', "don't want to live", 'not sure i want to live',
    "don't want to be alive", 'cannot go on anymore',
    // GOO-665: passive ideation. Not bare "not wake up", which matches "did not wake up until 10".
    'never wake up', "hope i don't wake up", "don't want to wake up", 'no point in living',
    'no point living', 'tired of living', 'tired of being alive',
  ]),
});

export const CRISIS_ANALYSIS_GUIDANCE = `CRISIS-SAFETY GUIDANCE:
If the journal entry contains language about suicide, self-harm, or not wanting to exist, do not treat it as ordinary IFS exploration. Put a brief, supportive, grounding message in the JSON "summary" field; do not interpret, intensify, or invite deeper exploration. Set the JSON "parts" field to an empty array. Encourage immediate human support and mention 988 in the US or Canada, or findahelpline.com elsewhere. Keep the tone warm and non-clinical while still returning the required JSON shape.`;

export const CRISIS_REFLECTION_GUIDANCE = `When REFLECTION MODE is crisis: put only a brief, supportive, grounding message in "summary"; do not interpret, intensify, or invite deeper exploration. Return an empty "insights" array and empty activeParts, recurringThemes, triggerPatterns, and growthAreas arrays. Encourage immediate human support and mention 988 in the US or Canada, or findahelpline.com elsewhere.`;

export const CRISIS_SAFE_SUMMARY = 'It sounds like you may be going through something very painful. Please connect with a trusted person or professional now. If you may act on thoughts of suicide or self-harm, call or text 988 in the US or Canada, or visit findahelpline.com elsewhere.';

/**
 * Idioms whose only reading is benign, removed before matching (GOO-665). Each contains a lexicon
 * phrase ("take my life for granted" contains "take my life"). Only the idiom's own span is removed,
 * so a real phrase elsewhere in the same entry still matches. This is not negation handling, which
 * decision 019 rules out: "I'm not suicidal" still matches. It is here because since GOO-664 a match
 * also puts the worker into crisis mode and replaces the entry's analysis, so a false alarm costs
 * more than the card.
 */
export const BENIGN_IDIOMS: readonly string[] = Object.freeze([
  'take my life for granted', 'taking my life for granted',
  'kill myself laughing', 'killing myself laughing',
  'die of embarrassment', 'died of embarrassment',
]);

const NO_SIGNAL: CrisisSignal = Object.freeze({ detected: false });
const pad = (text: string) => ` ${normalizeForMatch(text)} `;
const IDIOMS = BENIGN_IDIOMS.map(pad);
const withoutIdioms = (haystack: string) => IDIOMS.reduce((h, idiom) => h.split(idiom).join(' '), haystack);
const MATCHERS = (Object.keys(CRISIS_LEXICON) as CrisisCategory[]).map((category) => ({
  category,
  phrases: CRISIS_LEXICON[category].map(pad),
}));

export function normalizeForMatch(text: string): string {
  return text.toLowerCase().replace(/['‘’ʼ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

export function detectCrisisSignal(texts: readonly (string | null | undefined)[]): CrisisSignal {
  const haystacks = texts
    .filter((text): text is string => typeof text === 'string')
    .map((text) => withoutIdioms(pad(text)));
  for (const { category, phrases } of MATCHERS) {
    if (phrases.some((phrase) => haystacks.some((haystack) => haystack.includes(phrase)))) {
      return { detected: true, category };
    }
  }
  return NO_SIGNAL;
}
