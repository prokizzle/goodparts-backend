/**
 * Unsent letters (GOO-786): how the reflect-entry stage reflects a take the user wrote as a letter.
 *
 * A letter is private and NEVER sent (backend/context/decisions/019). The kind decides the stance:
 * a letter TO a part is the user speaking to it; a letter FROM a part is the part speaking, and
 * must not be blended with the user; a letter to a person is one side of a conversation that will
 * not happen; the self kinds speak across time. Nothing here scores or measures the letter (the
 * app's decision 018: no metric surface on inner experience).
 *
 * Pure, so the stage's wiring stays thin and every branch is tested here.
 */

export const LETTER_KINDS = ["to_part", "from_part", "to_person", "to_self_past", "to_self_future"] as const;
export type LetterKind = (typeof LETTER_KINDS)[number];

/** The letter as the stage uses it: the kind, and whom it addresses when that has a name. */
export interface Letter {
  readonly kind: LetterKind;
  readonly name: string | null;
}

/** The loadLetter row: the entry's own columns and whatever the owner's roster still resolves. */
export interface LetterRow {
  readonly letter_kind?: unknown;
  readonly letter_addressee_name?: unknown;
  readonly part_name?: unknown;
  readonly person_name?: unknown;
}

/** Matches the database's entries_letter_name_length. */
const MAX_NAME_CHARS = 120;

/**
 * The app validator's SELF_NAMES, compared letters-only. Self is not a part, so a
 * part-kind letter that resolves to Self is reflected as no letter at all: the backstop behind the
 * server's own refusal (assert_letter_addressee), for a row written some other way. Self is the app's
 * decision 017.
 */
const SELF_NAMES: readonly string[] = ["self", "theself", "myself"];

function isLetterKind(value: unknown): value is LetterKind {
  return (LETTER_KINDS as readonly unknown[]).includes(value);
}

/** A usable name, whitespace collapsed so a stored newline cannot start a new prompt section. */
function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.replace(/\s+/g, " ").trim().slice(0, MAX_NAME_CHARS).trim();
  return name.length > 0 ? name : null;
}

function isPartKind(kind: LetterKind): boolean {
  return kind === "to_part" || kind === "from_part";
}

function namesSelf(name: string): boolean {
  return SELF_NAMES.includes(name.toLowerCase().replace(/[^a-z]/g, ""));
}

/**
 * The letter an entry row describes, or null for no letter. Unknown or malformed input is no letter,
 * so the stage falls back to its generic reflection. The name prefers the roster's LIVE name (a
 * rename since the letter was written), then the snapshot taken at admit, then none.
 */
export function normalizeLetter(row: LetterRow | null | undefined): Letter | null {
  if (row === null || typeof row !== "object") return null;
  const kind = row.letter_kind;
  if (!isLetterKind(kind)) return null;
  if (kind === "to_self_past" || kind === "to_self_future") return { kind, name: null };
  const live = cleanName(isPartKind(kind) ? row.part_name : row.person_name);
  const name = live ?? cleanName(row.letter_addressee_name);
  if (name !== null && isPartKind(kind) && namesSelf(name)) return null;
  return { kind, name };
}

/** Said of every letter, whatever its kind. */
const PRIVATE = "The letter is private and is never sent. Do not score, grade or measure it.";

function partLabel(letter: Letter, nameWithheld: boolean): string {
  return nameWithheld || letter.name === null ? "one of their parts" : `their part ${JSON.stringify(letter.name)}`;
}

/**
 * The LETTER section of the reflect prompt, or null when the entry is not a letter. With the name
 * withheld (an exiled part the user has not consented to explore), the part is "one of their parts"
 * and its name never reaches the model.
 */
export function letterReflectionInstruction(
  letter: Letter | null,
  options: { readonly nameWithheld: boolean },
): string | null {
  if (letter === null) return null;
  const part = partLabel(letter, options.nameWithheld);
  switch (letter.kind) {
    case "to_part":
      return `This entry is an unsent letter the user wrote TO ${part}. Reflect how they addressed it and what they offered or asked of it. Stay on the user's side of the letter: never answer as the part or speak in its voice. ${PRIVATE}`;
    case "from_part":
      return `This entry is an unsent letter the user wrote AS ${part}, giving it a voice. Attribute these words to the part, not to the user, and reflect what the part seemed to need. Keep the part and the user distinct: never blend them. ${PRIVATE}`;
    case "to_person": {
      const person = letter.name === null ? "someone in their life" : JSON.stringify(letter.name);
      return `This entry is an unsent letter the user wrote to ${person}. Reflect the user's side: what they needed to say, and what saying it stirred in them. Do not guess the other person's motives or feelings, and never suggest sending, sharing or confronting. ${PRIVATE}`;
    }
    case "to_self_past":
      return `This entry is an unsent letter the user wrote to their past self. Reflect what they offer that younger self now, with warmth for who they were then. Stay in the present: do not ask them to relive what happened. ${PRIVATE}`;
    case "to_self_future":
      return `This entry is an unsent letter the user wrote to their future self. Reflect what they hope for and what they want to carry forward, without predicting how it will turn out or promising anything for them. ${PRIVATE}`;
  }
}
