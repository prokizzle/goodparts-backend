import { config } from "../config.ts";
import { chat } from "../llm.ts";
import { updateEntry } from "../db.ts";
import { loadPersonsRoster, personsRosterBlock } from "./persons-roster.ts";
import type { Stage } from "./types.ts";

const SYSTEM = `You clean up raw voice-journal transcripts. Fix obvious speech-to-text
errors, punctuation, and capitalization. Do NOT change meaning, add content, summarize,
or remove anything the speaker said. Return only the cleaned transcript text.`;

/** GOO-454: name corrections ride the SYSTEM prompt — the user payload is the
 *  raw transcript, and mixing instructions into it risks the model echoing
 *  them into the cleaned text. Roster failures degrade to no corrections:
 *  a cleaned transcript with an old spelling beats a failed stage. */
async function buildCleanSystem(userId: string): Promise<string> {
  try {
    const roster = personsRosterBlock(await loadPersonsRoster(userId));
    return roster ? `${SYSTEM}

${roster}` : SYSTEM;
  } catch (e) {
    console.warn("persons roster unavailable; cleaning without name corrections", e);
    return SYSTEM;
  }
}

export const cleanupStage: Stage = {
  name: "cleaning",
  async run(ctx) {
    const cleaned = (
      await chat({
        model: config.models.cleanup,
        system: await buildCleanSystem(ctx.userId),
        user: ctx.transcript,
        temperature: 0.1,
        maxTokens: 4096,
      })
    ).trim();

    ctx.cleanedTranscript = cleaned.length > 0 ? cleaned : ctx.transcript;
    await updateEntry(ctx.entryId, { cleaned_transcript: ctx.cleanedTranscript });
  },
};
