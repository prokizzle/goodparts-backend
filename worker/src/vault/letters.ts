/**
 * The letter addressee check, ported from `public.assert_letter_addressee`
 * (migration 20260930000001_entry_letter_addressee.sql; decision 031, step 11).
 *
 * Once the addressee name is ciphertext, Postgres cannot trim, count or compare it, so the vault
 * runs the same checks, in the same order and with the same codes, on the plaintext it holds.
 * The ids arrive already validated; ownership is a read of the caller's own rows under RLS
 * (`AddresseeLookup`), made only where the SQL reads a table.
 *
 * Returns the name the entry snapshots: the roster name when an id was given, else the name
 * typed; null for the self kinds. The result always satisfies `entries_letter_shape` and
 * `entries_letter_name_length`.
 */
import { pgBtrim, pgCharLength, pgLeft, pgNullifBlank } from "./pg-text.ts";
import { refused } from "./refusals.ts";

export const LETTER_KINDS = ["to_part", "from_part", "to_person", "to_self_past", "to_self_future"] as const;
export type LetterKind = (typeof LETTER_KINDS)[number];
export const LETTER_NAME_MAX_CHARS = 120;

export interface LetterAddresseeInput {
  readonly kind: unknown; // unvalidated
  readonly partId: string | null; // already a validated lowercase uuid, or null
  readonly personId: string | null; // already a validated lowercase uuid, or null
  readonly name: string | null; // raw, untrimmed
}

/** The caller's rows, read under RLS. Each returns the stored name exactly as stored (untrimmed), or null when no row: for persons only rows with kind = 'person'. */
export interface AddresseeLookup {
  partName(partId: string): Promise<string | null>;
  personName(personId: string): Promise<string | null>;
}

const SELF_NAMES: ReadonlySet<string> = new Set(["self", "theself", "myself"]);

function isLetterKind(value: unknown): value is LetterKind {
  return typeof value === "string" && (LETTER_KINDS as readonly string[]).includes(value);
}

/**
 * `regexp_replace(lower(v), '[^a-z]', '', 'g') in ('self','theself','myself')`.
 * JS `toLowerCase` and Postgres `lower` differ on a few non-ASCII letters, but the only ones whose
 * JS lowercase contains a-z are U+0130 (to "i" + U+0307) and U+212A Kelvin (to "k"); Postgres
 * lowers both to "i" and "k" too, and neither letter is in any Self name. Checked over every code
 * point. ASCII outcomes are identical under any locale.
 */
function isSelfName(value: string): boolean {
  return SELF_NAMES.has(value.toLowerCase().replace(/[^a-z]/g, ""));
}

/** `left(btrim(stored), 120)`; null or '' means no row the caller may address. */
function snapshotOf(stored: string | null): string | null {
  if (stored === null) return null;
  const name = pgLeft(pgBtrim(stored), LETTER_NAME_MAX_CHARS);
  return name === "" ? null : name;
}

/** assert_letter_addressee: the addressee name the entry snapshots, or null for self letters. Throws refused(code). */
export async function assertLetterAddressee(
  input: LetterAddresseeInput,
  lookup: AddresseeLookup,
): Promise<string | null> {
  const { kind, partId, personId, name } = input;
  if (!isLetterKind(kind)) throw refused("letter_kind_unknown");

  // A blank name is no name, and a name is a label, not a letter body.
  const typed = pgNullifBlank(name);
  if ((name !== null && typed === null) || (typed !== null && pgCharLength(typed) > LETTER_NAME_MAX_CHARS)) {
    throw refused("letter_addressee_invalid");
  }

  if (kind === "to_self_past" || kind === "to_self_future") {
    if (partId !== null || personId !== null || name !== null) throw refused("letter_addressee_invalid");
    return null;
  }

  if (kind === "to_part" || kind === "from_part") {
    if (personId !== null || (partId === null) === (typed === null)) throw refused("letter_addressee_invalid");
    if (partId === null) {
      if (isSelfName(typed as string)) throw refused("letter_self_is_not_a_part");
      return typed;
    }
    const stored = snapshotOf(await lookup.partName(partId));
    if (stored === null) throw refused("letter_part_not_owned");
    // Nothing in the parts table stops a row being named Self, so the roster name gets the same backstop.
    if (isSelfName(stored)) throw refused("letter_self_is_not_a_part");
    return stored;
  }

  // to_person
  if (partId !== null || (personId === null) === (typed === null)) throw refused("letter_addressee_invalid");
  if (personId === null) return typed;
  // A pet or place row is refused with the same code as someone else's row.
  const stored = snapshotOf(await lookup.personName(personId));
  if (stored === null) throw refused("letter_person_not_owned");
  return stored;
}
