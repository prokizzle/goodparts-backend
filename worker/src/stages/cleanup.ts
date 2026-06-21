import { config } from "../config.ts";
import { chat } from "../llm.ts";
import { updateEntry } from "../db.ts";
import type { Stage } from "./types.ts";

const SYSTEM = `You clean up raw voice-journal transcripts. Fix obvious speech-to-text
errors, punctuation, and capitalization. Do NOT change meaning, add content, summarize,
or remove anything the speaker said. Return only the cleaned transcript text.`;

export const cleanupStage: Stage = {
  name: "cleaning",
  async run(ctx) {
    const cleaned = (
      await chat({
        model: config.models.cleanup,
        system: SYSTEM,
        user: ctx.transcript,
        temperature: 0.1,
        maxTokens: 2048,
      })
    ).trim();

    ctx.cleanedTranscript = cleaned.length > 0 ? cleaned : ctx.transcript;
    await updateEntry(ctx.entryId, { cleaned_transcript: ctx.cleanedTranscript });
  },
};
