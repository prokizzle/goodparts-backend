import { sql } from "./db.ts";

/**
 * Server-side kill switches (GOO-1019, backend/docs/kill-switches.md). The worker reads one:
 * `cloud_voice`, which keeps the long-take path (audio of 180 s and more, sent from the worker)
 * from reaching AssemblyAI. The app and the `transcribe` edge function enforce it for the short
 * path.
 *
 * Read through `private.feature_enabled`, which reads a missing row as on. "unknown" is a failed
 * read; the caller leaves the message for redelivery rather than sending audio it cannot clear.
 */

/** How long a paused take waits before it is looked at again. */
export const CLOUD_VOICE_PAUSE_SECONDS = 300;

export type SwitchRead = boolean | "unknown";

// biome-ignore lint/suspicious/noExplicitAny: postgres.js Sql, injectable for tests.
export async function featureEnabled(app: string, key: string, db: any = sql): Promise<SwitchRead> {
  try {
    const rows: { enabled: boolean | null }[] = await db`select private.feature_enabled(${app}, ${key}) as enabled`;
    return rows[0]?.enabled !== false;
  } catch (err) {
    // A database from before the kill-switch migration has no switch, so none is off.
    if ((err as { code?: unknown } | null)?.code === "42883") return true;
    return "unknown";
  }
}

export function cloudVoiceEnabled(db?: unknown): Promise<SwitchRead> {
  return featureEnabled("goodparts", "cloud_voice", db);
}
