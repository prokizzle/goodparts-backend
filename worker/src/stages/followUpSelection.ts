/** Bounded, deterministic rules for quote-back follow-up asks (GOO-757). */

export const FOLLOW_UP_MIN_ENTRIES = 3;
export const FOLLOW_UP_MIN_SPAN_DAYS = 14;
export const FOLLOW_UP_COOLDOWN_DAYS = 14;
export const FOLLOW_UP_QUOTE_MAX_CHARS = 180;

export interface FollowUpAppearance {
  entryId: string;
  transcript: string;
  anchor: string | null;
  createdAt: string;
}

export interface FollowUpSubject {
  kind: "part" | "person" | "situation";
  id: string;
  name: string;
  appearances: readonly FollowUpAppearance[];
  lastFollowUpAt: string | null;
  retired: boolean;
}

export interface FollowUpSelection {
  subject: { kind: FollowUpSubject["kind"]; id: string; name: string };
  quotedSnippet: string;
  sourceEntryId: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function validDate(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Returns the original transcript substring only when the proposed anchor occurs verbatim. */
export function transcriptQuote(transcript: string, anchor: string | null): string | null {
  const source = transcript.trim();
  const needle = anchor?.trim();
  if (!source || !needle) return null;
  const foldedSource = source.toLowerCase();
  const foldedNeedle = needle.toLowerCase();
  // Unicode lowercasing can expand a character (for example, dotted capital I); offsets would
  // no longer point into the original transcript, so fail closed for that uncommon spelling.
  if (foldedSource.length !== source.length || foldedNeedle.length !== needle.length) return null;
  const at = foldedSource.indexOf(foldedNeedle);
  if (at < 0) return null;
  let start = at;
  let end = Math.min(source.length, at + needle.length);
  while (start < end && /\s/.test(source[start] ?? "")) start += 1;
  while (end > start && /\s/.test(source[end - 1] ?? "")) end -= 1;
  if (end - start > FOLLOW_UP_QUOTE_MAX_CHARS) {
    end = start + FOLLOW_UP_QUOTE_MAX_CHARS;
    const boundary = source.lastIndexOf(" ", end);
    if (boundary > start + 40) end = boundary;
  }
  const quote = source.slice(start, end).trim();
  return quote.length >= 12 ? quote : null;
}

/** Pick the newest source quote only after history, span, and cooldown gates all pass. */
export function selectFollowUp(subject: FollowUpSubject, now: string): FollowUpSelection | null {
  const nowMs = validDate(now);
  if (nowMs === null || subject.retired || (subject.lastFollowUpAt && validDate(subject.lastFollowUpAt) === null)) return null;
  if (subject.lastFollowUpAt) {
    const lastMs = validDate(subject.lastFollowUpAt)!;
    if (nowMs - lastMs < FOLLOW_UP_COOLDOWN_DAYS * DAY_MS) return null;
  }

  const appearances = subject.appearances
    .map((appearance) => ({ appearance, at: validDate(appearance.createdAt) }))
    .filter((row): row is { appearance: FollowUpAppearance; at: number } => row.at !== null && row.at < nowMs)
    .sort((a, b) => b.at - a.at);
  const unique = new Map<string, (typeof appearances)[number]>();
  for (const row of appearances) if (!unique.has(row.appearance.entryId)) unique.set(row.appearance.entryId, row);
  const history = [...unique.values()];
  if (history.length < FOLLOW_UP_MIN_ENTRIES) return null;
  const oldest = history[history.length - 1];
  const newest = history[0];
  if (!oldest || !newest || newest.at - oldest.at < FOLLOW_UP_MIN_SPAN_DAYS * DAY_MS) return null;

  // A follow-up refers back to earlier writing, not the entry whose analysis raised this run.
  for (const row of history.filter((item) => nowMs - item.at >= FOLLOW_UP_MIN_SPAN_DAYS * DAY_MS)) {
    const quotedSnippet = transcriptQuote(row.appearance.transcript, row.appearance.anchor);
    if (quotedSnippet) {
      return {
        subject: { kind: subject.kind, id: subject.id, name: subject.name },
        quotedSnippet,
        sourceEntryId: row.appearance.entryId,
      };
    }
  }
  return null;
}
