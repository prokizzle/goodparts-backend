import { embed, toVectorLiteral } from "../llm.ts";
import { sql } from "../db.ts";
import { embeddingColumns } from "../embedding-width.ts";
import type { Stage } from "./types.ts";

/** A byte-level BPE token covers at least one UTF-8 byte, so this many bytes stays under
 *  text-embedding-3-small's 8,191-token input limit in any script. */
export const EMBED_FALLBACK_BYTES = 8_000;

/** The OpenAI-compatible error code for an input past the model's limit. */
const INPUT_TOO_LONG_CODE = "context_length_exceeded";

/** The longest prefix of `text` within `maxBytes` of UTF-8, never splitting a code point. */
export function clampUtf8(text: string, maxBytes: number): string {
  let used = 0;
  let end = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (used + size > maxBytes) break;
    used += size;
    end += char.length;
  }
  return text.slice(0, end);
}

/**
 * One embedding for an entry's text, retrying on its opening when the model refuses the whole as
 * too long. Shared by embedStage and the 1024 backfill (reembed.ts), so a backfilled vector is
 * computed exactly as the stage would compute it.
 */
export async function embedEntryText(
  text: string,
  embedFn: (input: string) => Promise<number[]> = embed,
): Promise<number[]> {
  try {
    return await embedFn(text);
  } catch (err) {
    // GOO-620: an import may be 20,000 characters, which in a dense script is past the model's
    // input limit. Embed the opening instead of nothing: this is an import's only
    // post-enrichment stage, and an entry without a vector is invisible to search and to
    // echoes. Takes change only in the case that used to fail outright.
    // The live gateway answers an over-long input with a 400 and no error code (the GOO-620
    // smoke import, 2026-09-26: `type=AI_APICallError`), so a 400 without a code counts, as
    // does the OpenAI-compatible context_length_exceeded. A 400 that names another reason
    // would be refused again, so it is not retried.
    const rejection = err as { status?: unknown; code?: unknown } | null;
    const tooLong =
      rejection?.status === 400 && (rejection.code === undefined || rejection.code === INPUT_TOO_LONG_CODE);
    if (!tooLong || Buffer.byteLength(text, "utf8") <= EMBED_FALLBACK_BYTES) throw err;
    return embedFn(clampUtf8(text, EMBED_FALLBACK_BYTES));
  }
}

export const embedStage: Stage = {
  name: "embedding",
  async run(ctx) {
    const text = (ctx.cleanedTranscript ?? ctx.transcript).trim();
    // Best-effort: nothing to embed for an empty transcript.
    if (text.length === 0) return;

    const vector = await embedEntryText(text);
    // Hand the vector to the stages that run after this one (synthesize-memory retrieves
    // semantically similar past entries with it) so they need no second embed call.
    ctx.embedding = vector;
    const literal = toVectorLiteral(vector);

    // The selected width's column (embedding-width.ts). A gateway write also nulls the 1024
    // sibling: the text may have changed, and the 1024 backfill finds work only by null.
    const { vector: column, staleOnEntryWrite: stale } = embeddingColumns;
    await sql`
      update public.entries
      set ${sql(column)} = ${literal}::extensions.halfvec,
          embedded_at = now()
          ${stale ? sql`, ${sql(stale)} = null` : sql``}
      where id = ${ctx.entryId}
    `;
  },
};
