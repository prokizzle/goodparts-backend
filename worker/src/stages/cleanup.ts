import { withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { chat } from "../llm.ts";
import { updateEntry, updateEntryForGeneration } from "../db.ts";
import { loadPersonsRoster, personsRosterBlock } from "./persons-roster.ts";
import type { Stage } from "./types.ts";

export const SYSTEM = `You clean up raw voice-journal transcripts. Fix obvious speech-to-text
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
        system: await withPartsRoster(await buildCleanSystem(ctx.userId), ctx.userId),
        user: ctx.transcript,
        temperature: 0.1,
        maxTokens: 4096,
      })
    ).trim();

    ctx.cleanedTranscript = cleaned.length > 0 ? cleaned : ctx.transcript;
    // Conditioned on the generation when this run has one. A superseded run committing
    // its cleaned transcript after the replacement started leaves the entry's content
    // decided by completion order, even though the status writes beside it are guarded
    // (GOO-659). A false simply skips the write -- processEntry's next boundary check
    // stops the run.
    if (ctx.attempt === undefined) {
      await updateEntry(ctx.entryId, { cleaned_transcript: ctx.cleanedTranscript });
    } else {
      await updateEntryForGeneration(
        ctx.entryId,
        { cleaned_transcript: ctx.cleanedTranscript },
        ctx.attempt,
      );
    }
  },
};
