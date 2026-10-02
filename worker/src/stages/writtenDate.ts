/**
 * When an entry was written, as the prompts show it (GOO-927). Every prompt that dates one entry
 * dates the others the same way, so a model comparing them compares like with like: without the
 * current entry's date beside its echoes' dates, it guessed, and an entry written three minutes
 * earlier became "your entry from yesterday".
 */

/** What a prompt says for an entry with no written date (an undated import), instead of a date. */
export const UNDATED_ENTRY = "no date (an imported entry the user did not date)";

/**
 * The calendar date ("YYYY-MM-DD") of a written-at value as the database returns it, or null when
 * there is none: an undated import's written date is null, never its import time (decision 017).
 */
export function writtenDate(when: Date | string | null | undefined): string | null {
  if (when instanceof Date) return when.toISOString().slice(0, 10);
  return typeof when === "string" && when.length >= 10 ? when.slice(0, 10) : null;
}
