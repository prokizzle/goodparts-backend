import { canonicalizeName } from "../../crypto/canonicalize.ts";
import type { EchoSource } from "../echo.ts";
import { openRows } from "../../sealing/open-rows.ts";
import type { OpenerDeps } from "../../sealing/opener.ts";
import type { MentionKind } from "../../stages/detect-persons.ts";
import type { RosterPerson } from "./decide.ts";
import type { Tx } from "./v1.ts";

/**
 * The owner's persons as decide() reads them (GOO-1031 PR2): every row, read on the transaction
 * that holds the account lock, its name, aliases and relationship opened with keys loaded before
 * the lock (so nothing here calls out), and its canonical name computed over the opened name
 * (GOO-1129), never read from canonical_name. updated_at comes back as Postgres prints it and
 * last_mentioned in microseconds, so the CAS and the SQL order lose no precision.
 */

const PERSON_NAMES = {
  name: { table: "persons", column: "name" },
  name_aliases: { table: "persons", column: "name_aliases" },
} as const;

const PERSON_RELATIONSHIP = {
  relationship: { table: "persons", column: "relationship" },
} as const;

interface PersonRow {
  id: string;
  name: string | null;
  name_enc: Uint8Array | null;
  name_aliases: string[] | null;
  name_aliases_enc: Uint8Array | null;
  relationship: string | null;
  relationship_enc: Uint8Array | null;
  relationship_set_by: string | null;
  kind: MentionKind;
  frequency: number;
  last_mentioned_us: string | null;
  updated_at: string;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

async function opened(owner: string, rows: readonly PersonRow[], openerDeps: OpenerDeps): Promise<RosterPerson[]> {
  // Opened apart: `unopened` is about the names alone (GOO-1139). A relationship that does not
  // open says nothing about what KNOWN SUBJECTS showed of a name that did. The names open strictly,
  // as every echo source does: a key that may come back throws rather than mark the row unopened
  // and drop each new name (GOO-1146).
  const { rows: open, unopened } = await openRows(owner, rows, PERSON_NAMES, { ...openerDeps, strictKeys: true });
  const { rows: relationships } = await openRows(owner, rows, PERSON_RELATIONSHIP, openerDeps);
  return open.map((r, i) => {
    const relationship = relationships[i]?.relationship;
    const name = typeof r.name === "string" ? r.name : "";
    const aliases = strings(r.name_aliases);
    // The plaintext beside the opened value, for the echo check (GOO-1139).
    const stored = rows[i];
    return {
      id: r.id,
      name,
      canonical: canonicalizeName(name),
      aliases,
      storedName: stored?.name ?? "",
      storedAliases: strings(stored?.name_aliases),
      unopened: unopened[i] === true,
      relationship: typeof relationship === "string" ? relationship : null,
      relationshipSetBy: r.relationship_set_by,
      kind: r.kind,
      frequency: Number(r.frequency),
      lastMentionedUs: r.last_mentioned_us === null ? null : BigInt(r.last_mentioned_us),
      updatedAt: r.updated_at,
    };
  });
}

/** Every person of `owner`, in id order (decide() breaks SQL's ties in roster order). */
export async function loadPersonRoster(tx: Tx, owner: string, openerDeps: OpenerDeps): Promise<RosterPerson[]> {
  const rows: PersonRow[] = await tx`
    select id, name, name_enc, name_aliases, name_aliases_enc, relationship, relationship_enc,
           relationship_set_by, kind, frequency,
           (extract(epoch from last_mentioned) * 1000000)::bigint::text as last_mentioned_us,
           updated_at::text as updated_at
      from public.persons
     where user_id = ${owner}::uuid
     order by id
  `;
  return Array.isArray(rows) ? await opened(owner, rows, openerDeps) : [];
}

/** One person of `owner`, as the roster holds it, or null when it is not there. */
export async function loadPersonRow(tx: Tx, owner: string, id: string, openerDeps: OpenerDeps): Promise<RosterPerson | null> {
  const rows: PersonRow[] = await tx`
    select id, name, name_enc, name_aliases, name_aliases_enc, relationship, relationship_enc,
           relationship_set_by, kind, frequency,
           (extract(epoch from last_mentioned) * 1000000)::bigint::text as last_mentioned_us,
           updated_at::text as updated_at
      from public.persons
     where user_id = ${owner}::uuid and id = ${id}::uuid
  `;
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return (await opened(owner, rows, openerDeps))[0] ?? null;
}

/** The roster with `row` in place of its old self, or added at the end. A new array. */
export function withPersonRow(roster: readonly RosterPerson[], row: RosterPerson | null): RosterPerson[] {
  if (row === null) return [...roster];
  return roster.some((p) => p.id === row.id) ? roster.map((p) => (p.id === row.id ? row : p)) : [...roster, row];
}

/**
 * The roster as names/echo.ts reads it: what the model was shown (KNOWN SUBJECTS is opened from
 * these rows) beside what the plaintext holds (GOO-1139).
 */
export function echoSourcesOf(roster: readonly RosterPerson[]): EchoSource[] {
  return roster.map((p) => ({
    openedName: p.name,
    openedAliases: p.aliases,
    storedName: p.storedName,
    storedAliases: p.storedAliases,
    unopened: p.unopened,
  }));
}
