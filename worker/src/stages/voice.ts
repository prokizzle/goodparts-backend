/** GOO-462: the voice every user-facing generation speaks in. The internal
 *  detection prompts legitimately say "the speaker" (their output is JSON for
 *  machines); the user-facing prompts inherited that register because nothing
 *  pinned the voice — summaries came out reading like a case file. Appended to
 *  every SYSTEM prompt whose output the user reads. Deliberately NOT in
 *  cleanup (it rewrites the user's own spoken words — first person as spoken)
 *  or the detect-* stages. voice.test.ts pins the interpolation per stage. */
export const SECOND_PERSON = `Write directly TO the user as "you" — this text is shown to them inside their own journal. Never refer to them as "the speaker", "the user", "the journaler", "the author", or in the third person.`;
