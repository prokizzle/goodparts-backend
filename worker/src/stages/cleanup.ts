import { withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { chat } from "../llm.ts";
import { LlmTruncationError } from "../llm/shared.ts";
import { captureError } from "../sentry.ts";
import { copyTranscriptToCleaned, updateEntry, updateEntryForGeneration } from "../db.ts";
import { loadPersonsRoster, personsRosterBlock } from "./persons-roster.ts";
import type { Stage, StageContext } from "./types.ts";
import { sql } from "../db.ts";
import { versionGuard, writeProseAnswer } from "../sealing/sealed-only.ts";
import { withTaintScope } from "../sealing/taint.ts";
import { rethrowIfFenced } from "./entry-alive-fence.ts";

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

/**
 * GOO-888: a cleaned transcript cut off by the model's output cap, even after the engine's
 * truncation ladder. Bedrock's cleanup model (Qwen3 Next) stops at 8K output tokens where the
 * retired gateway route's ladder reached 16K, so a long entry (roughly 40 minutes of speech and up) can hit it.
 * Cleanup only fixes punctuation and transcription slips, so the raw transcript is a sound
 * stand-in: every later stage already reads `cleanedTranscript ?? transcript`. Failing the
 * entry instead would lose its analysis over a cosmetic pass.
 *
 * Recorded as a structured warning and a Sentry warning with counts, ids and the model only.
 * The truncation message is built for pipeline_jobs.error and carries no content either.
 */
function reportTruncationFallback(ctx: { entryId: string; transcript: string }, model: string, err: Error): void {
  console.warn(
    JSON.stringify({
      severity: "WARNING",
      message: "cleanup truncated; using the raw transcript",
      stage: "cleaning",
      entry_id: ctx.entryId,
      model,
      transcript_chars: ctx.transcript.length,
      detail: err.message,
    }),
  );
  captureError(
    new Error(`cleanup truncated at the model's output cap; fell back to the raw transcript (${model})`),
    { stage: "cleaning", model },
    "warning",
    ["cleanup-truncation-fallback", model],
  );
}

/** The cleaned transcript, or null when the model could not finish it (see above). */
async function cleanTranscript(ctx: { entryId: string; userId: string; transcript: string }): Promise<string | null> {
  const model = config.models.cleanup;
  try {
    return (
      await chat({
        model,
        system: await withPartsRoster(await buildCleanSystem(ctx.userId), ctx.userId),
        user: ctx.transcript,
        temperature: 0.1,
        maxTokens: 4096,
      })
    ).trim();
  } catch (err) {
    rethrowIfFenced(err);
    if (!(err instanceof LlmTruncationError)) throw err;
    reportTruncationFallback(ctx, model, err);
    return null;
  }
}

export const cleanupStage: Stage = {
  name: "cleaning",
  // Its own taint scope inside the run's (GOO-1146).
  run: (ctx) => withTaintScope(() => runCleanup(ctx)),
};

async function runCleanup(ctx: StageContext): Promise<void> {
  const cleaned = (await cleanTranscript(ctx)) ?? "";

  ctx.cleanedTranscript = cleaned.length > 0 ? cleaned : ctx.transcript;
  // Conditioned on the generation when this run has one. A superseded run committing
  // its cleaned transcript after the replacement started leaves the entry's content
  // decided by completion order, even though the status writes beside it are guarded
  // (GOO-659). A false simply skips the write -- processEntry's next boundary check
  // stops the run.
  if (cleaned.length === 0) {
    // Nothing usable from the model: the stored transcript, copied in SQL. ctx.transcript is
    // the opened value, which never reaches a plaintext column (decision 031).
    await copyTranscriptToCleaned(ctx.entryId, ctx.attempt);
  } else {
    // The model's text: sealed-only when the prompt could have shown what the plaintext does
    // not hold (GOO-1146), and not written when those keys cannot be had.
    const attempt = ctx.attempt;
    await writeProseAnswer(ctx.userId, "cleanup", "entries", { cleaned_transcript: ctx.cleanedTranscript }, {
      plain: async () => {
        if (attempt === undefined) await updateEntry(ctx.entryId, { cleaned_transcript: ctx.cleanedTranscript });
        else await updateEntryForGeneration(ctx.entryId, { cleaned_transcript: ctx.cleanedTranscript }, attempt);
      },
      sealed: async (set, version) => {
        if (attempt === undefined) await updateEntry(ctx.entryId, { ...set }, versionGuard(sql, ctx.userId, version));
        // That statement joins pipeline_jobs, which has a user_id too: the guard names the entry.
        else await updateEntryForGeneration(ctx.entryId, { ...set }, attempt, versionGuard(sql, ctx.userId, version, "e"));
      },
    });
  }
}
