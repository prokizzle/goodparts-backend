import { embed, toVectorLiteral } from "../llm.ts";
import { sql } from "../db.ts";
import type { Stage } from "./types.ts";

export const embedStage: Stage = {
  name: "embedding",
  async run(ctx) {
    const text = (ctx.cleanedTranscript ?? ctx.transcript).trim();
    // Best-effort: nothing to embed for an empty transcript.
    if (text.length === 0) return;

    const vector = await embed(text);
    const literal = toVectorLiteral(vector);

    await sql`
      update public.entries
      set embedding   = ${literal}::extensions.halfvec(1536),
          embedded_at = now()
      where id = ${ctx.entryId}
    `;
  },
};
