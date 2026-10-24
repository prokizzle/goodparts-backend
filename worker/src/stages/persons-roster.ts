import { sql } from "../db.ts";
import type { OpenerDeps } from "../sealing/opener.ts";
import { isSealingEnabled } from "../sealing/enabled.ts";
import { openRows } from "../sealing/open-rows.ts";
import { SEALED_EMPTY_ARRAY_BYTES } from "../sealing/sealed-length.ts";

/** GOO-454: the forward half of rename propagation. GOO-372 backfills the
 *  app's prose when a person is renamed; this module stops NEW entries from
 *  re-introducing the replaced spelling. The transcriber writes whatever it
 *  hears ("Kora"), and without the roster the cleaning/analyze/synthesize
 *  prompts faithfully copy that spelling into cleaned transcripts, summaries
 *  and insights — undoing the rename one entry at a time. */

export interface RosterPerson {
  name: string;
  name_aliases: string[];
}

/** Most-mentioned people first; capped so a large roster cannot blow the
 *  prompt budget (40 x ~10 tokens is noise next to the transcript). */
export const ROSTER_CAP = 40;

/** Per-person alias cap. The row cap above bounds how many people are listed but not how
 *  long any one of them is: `name_aliases` gains an entry on every rename and merge and is
 *  never pruned, so a single much-renamed person could outweigh the other 39. Same bound,
 *  and same reason, as MAX_ALIASES in parts-roster.ts. */
export const ALIAS_CAP = 12;

/** The sealed text the roster reads (decision 031 step 9b, GOO-1120). */
const ROSTER_TEXT = {
  name: { table: "persons", column: "name" },
  name_aliases: { table: "persons", column: "name_aliases" },
} as const;

export async function loadPersonsRoster(userId: string, openerDeps: OpenerDeps = {}): Promise<RosterPerson[]> {
  // Aliased people only, BEFORE the cap — a user with many frequently
  // mentioned alias-less people must not push the renamed ones out of the
  // window (review catch on #138). The alias test and both caps read sealed
  // content, so they run on the opened rows, in the query's order (GOO-1120). The SQL
  // keeps a superset by length alone (GOO-1130): aliases not sealed yet, or a sealed list of
  // any length but a sealed `[]`'s (sealed-length.ts), so alias-less people are never read. A
  // malformed shorter copy still reaches the opener and its plaintext fallback. A row with
  // a field written sealed-only (plaintext null, sealed copy set) is read too: opening it is
  // what taints the run (sealing/taint.ts). With sealing off the plaintext decides, and every
  // row is read, as before.
  const sealedDecides = openerDeps.enabled ?? isSealingEnabled();
  const sealed = await sql<RosterPerson[]>`
    select name, name_enc, name_aliases, name_aliases_enc
    from public.persons
    where user_id = ${userId}
      and (${!sealedDecides}::boolean or name_aliases_enc is null or octet_length(name_aliases_enc) <> ${SEALED_EMPTY_ARRAY_BYTES}
           -- Both NOT NULL today, so never true yet; here for the day a migration relaxes them.
           or (name is null and name_enc is not null)
           or (name_aliases is null and name_aliases_enc is not null))
    order by frequency desc nulls last, created_at asc
  `;
  const { rows } = await openRows(userId, sealed, ROSTER_TEXT, openerDeps);
  return rows
    .filter((p) => Array.isArray(p.name_aliases) && p.name_aliases.length > 0)
    .slice(0, ROSTER_CAP)
    .map((p) => ({ ...p, name_aliases: (p.name_aliases as string[]).slice(0, ALIAS_CAP) }) as RosterPerson);
}

/** The prompt block. Only people with aliases are listed — a name with no
 *  replaced spellings gives the model nothing to correct, and shorter rosters
 *  keep the instruction sharp. Returns null when there is nothing to say. */
export function personsRosterBlock(persons: RosterPerson[]): string | null {
  // Names are user-controlled (the rename RPC only trims and length-bounds).
  // Control characters would break the block's line framing — a newline in a
  // name becomes a fake roster line, i.e. prompt injection (review catch on
  // #138). Collapse them to spaces rather than rejecting the person.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point (see above).
  const flatten = (value: string): string => value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  const withAliases = persons
    .map((p) => ({
      name: flatten(p.name),
      aliases: (p.name_aliases ?? [])
        .map(flatten)
        .filter((a) => a.length > 0 && a.toLowerCase() !== flatten(p.name).toLowerCase()),
    }))
    .filter((p) => p.name.length > 0 && p.aliases.length > 0);
  if (withAliases.length === 0) return null;
  const lines = withAliases.map((p) => `- ${p.name} (may be transcribed as: ${p.aliases.join(", ")})`);
  return `KNOWN PEOPLE — the user has corrected these names. Always write the current name in any text you produce, even when the transcript uses an older spelling. Never change what a name refers to, only its spelling:\n${lines.join("\n")}`;
}
