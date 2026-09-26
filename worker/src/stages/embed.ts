import { embed, toVectorLiteral } from "../llm.ts";
import { sql } from "../db.ts";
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

export const embedStage: Stage = {
  name: "embedding",
  async run(ctx) {
    const text = (ctx.cleanedTranscript ?? ctx.transcript).trim();
    // Best-effort: nothing to embed for an empty transcript.
    if (text.length === 0) return;

    let vector: number[];
    try {
      vector = await embed(text);
    } catch (err) {
      // GOO-620: an import may be 20,000 characters, which in a dense script is past the model's
      // input limit (a 400, context_length_exceeded; llm.test.ts models the gateway's body).
      // Embed the opening instead of nothing: this is an import's only post-enrichment stage, and
      // an entry without a vector is invisible to search and to echoes. Takes change only in the
      // case that used to fail outright. Only that code: a long entry refused for any other
      // reason would be refused again, and a 400 with no code is not known to be about length.
      const rejection = err as { status?: unknown; code?: unknown } | null;
      const tooLong = rejection?.status === 400 && rejection.code === INPUT_TOO_LONG_CODE;
      if (!tooLong || Buffer.byteLength(text, "utf8") <= EMBED_FALLBACK_BYTES) throw err;
      vector = await embed(clampUtf8(text, EMBED_FALLBACK_BYTES));
    }
    // Hand the vector to the stages that run after this one (synthesize-memory retrieves
    // semantically similar past entries with it) so they need no second embed call.
    ctx.embedding = vector;
    const literal = toVectorLiteral(vector);

    await sql`
      update public.entries
      set embedding   = ${literal}::extensions.halfvec(1536),
          embedded_at = now()
      where id = ${ctx.entryId}
    `;
  },
};
